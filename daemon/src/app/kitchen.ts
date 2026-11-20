import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, resolve } from "node:path";
import type { AgentRuntime, AgentSpec, Rule, RunResult, ToolDef } from "@aoa-dev/sdk";
import { codingRules, codingTools, outsideWorktree } from "@aoa-dev/sdk/tools/coding";
import { DEFAULTS, codexHomeOf, within, type CheckConfig, type CoderRuntime } from "../config.ts";
import { receiptDecisionId } from "../domain/decision.ts";
import { canVerify, isOpen, type CheckItem, type RecordedCheck, type VerificationReceipt } from "../domain/task.ts";
import { runShell } from "../infra/shell.ts";
import { formatPrBody } from "../infra/github.ts";
import { collectArtifacts } from "./artifacts.ts";
import {
  addDetachedWorktree,
  addWorktree,
  checkout,
  commitsAhead,
  diffStat,
  fetchBase,
  head,
  isClean,
  mergesCleanly,
  pushBranch,
  removeWorktree,
  repoBaseRef,
  revParse,
  sh,
  shHead,
  untracked,
  workingTree,
  changedPaths,
} from "../infra/git.ts";
import {
  VERIFIER_INBOX,
  candidateKey,
  errorText,
  mergeKey,
  prWatchKey,
  sessionTainted,
  taskOfSession,
  verifyThread,
  workerOf,
  type Ctx,
} from "./context.ts";
import { Canvas } from "./canvas.ts";
import { withAttachments } from "./attachments.ts";
import { withRepoInstructions } from "./repo-instructions.ts";
import { clearPendingReceipt, stagePendingReceipt } from "./pending-receipts.ts";
import { prAdmissionTool, withPrAdmission } from "./pr-watch.ts";

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });

/**
 * Nothing in the kitchen touches domo's home (database, socket, config, keys, memory), with no exception, nor domo's
 * own workspace: from there a coder could answer its own approvals, rewrite the ledger, or leave domo files to read.
 * Nor Codex's worker home, where an API-key login keeps the key.
 */
export function protectHome(home: string, workspacesDir: string): Rule {
  const closed = [resolve(home), join(resolve(workspacesDir), "domo"), codexHomeOf(workspacesDir)];
  const userHome = homedir();
  const forbidden = (p: string) => closed.some((d) => within(d, p));
  /** Paths named in free text (a shell command): every absolute or `~` path. */
  const named = (text: string) =>
    [...text.matchAll(/(?:~|\$HOME)?\/[^\s'"`;|&<>()]*/g)].map((m) => resolve(m[0].replace(/^(~|\$HOME)/, userHome)));
  return {
    name: "domo-home",
    match(call, c) {
      const args = (call.args ?? {}) as Record<string, unknown>;
      for (const [key, v] of Object.entries(args)) {
        if (typeof v !== "string") continue;
        const paths = named(v);
        if (key === "path" && c.workdir) paths.push(resolve(c.workdir, v.replace(/^~(?=\/|$)/, userHome)));
        if (paths.some(forbidden)) return "block";
      }
      return null;
    },
  };
}

function requireTask(ctx: Ctx, agentName: string, sessionId: string) {
  const agent = [...ctx.coders, ctx.verifier].find((a) => a.name === agentName)!;
  const task = taskOfSession(ctx, agent, sessionId);
  if (!task) throw new Error("This session serves no task.");
  return { agent, task, repo: ctx.config.repos[task.repo]! };
}

const hexOf = (taskId: string) => taskId.slice("task:".length);

/**
 * A kitchen runtime that does nothing for a task no longer open. An aborted run's events come back to the inbox and
 * the SDK has no way to drop them, so the run they get ends at once, and the session is left for the sync pass to
 * close (and its worktree to go).
 */
function whileOpen(ctx: Ctx, agentName: string, inner: AgentRuntime): AgentRuntime {
  const over = (sessionId: string): RunResult | null => {
    const agent = [...ctx.coders, ctx.verifier].find((a) => a.name === agentName)!;
    const task = taskOfSession(ctx, agent, sessionId);
    if (!task || isOpen(task)) return null;
    if (!task.closePending) ctx.ledger.update(task.id, { closePending: true });
    return { end: { kind: "silent" } };
  };
  return inner.kind === "harness"
    ? { kind: "harness", run: async (input) => over(input.session.id) ?? inner.run(input) }
    : { kind: "kernel", run: async (input) => over(input.session.id) ?? inner.run(input) };
}

/**
 * Legacy workers (`coder-i` / `codex-i` or retired teammate names) absent from `teammates` that still own open
 * non-queued or `closePending` tasks after an upgrade/restart, so they can finish draining and clean up worktrees.
 */
export function legacyDrainWorkers(
  ledger: Ctx["ledger"],
  teammates: readonly { name: string }[],
): { name: string; runtime: CoderRuntime }[] {
  const active = new Set(teammates.map((t) => t.name));
  const seen = new Set<string>();
  const out: { name: string; runtime: CoderRuntime }[] = [];
  for (const t of ledger.list({ includeClosed: true })) {
    if (!t.worker || active.has(t.worker) || seen.has(t.worker)) continue;
    if (!((isOpen(t) && t.status !== "queued") || t.closePending)) continue;
    seen.add(t.worker);
    out.push({ name: t.worker, runtime: /^codex-\d+$/.test(t.worker) ? "codex" : "pi" });
  }
  return out;
}

/**
 * Kitchen teammates from `config.teammates` plus any drain-only legacy workers still holding active/closing tasks:
 * each worker owns its own inbox and runs one task at a time on its configured runtime (`pi` or `codex`).
 */
export function coderSpecs(
  ctx: Ctx,
  runtimes: { pi: (name: string) => AgentRuntime; codex: (name: string) => AgentRuntime },
  extra: readonly { name: string; runtime: CoderRuntime; description?: string }[] = [],
): AgentSpec[] {
  return [...ctx.config.teammates, ...extra].map((tm) =>
    coderSpec(ctx, tm.name, tm.runtime === "codex" ? runtimes.codex(tm.name) : runtimes.pi(tm.name), tm.runtime, tm.description),
  );
}

function coderSpec(ctx: Ctx, name: string, runtime: AgentRuntime, pool: CoderRuntime, description?: string): AgentSpec {
  const commit: ToolDef = {
    name: "commit",
    description: "Stage everything in the worktree and commit it on the task's branch.",
    schema: obj({ message: { type: "string" } }, ["message"]),
    risk: "low",
    async execute(raw, c) {
      if (!c.workdir) throw new Error("No worktree.");
      await sh(["git", "add", "-A"], c.workdir);
      const r = await sh(["git", "commit", "--quiet", "-m", (raw as { message: string }).message], c.workdir);
      if (r.code !== 0) throw new Error(r.out.trim() || r.err.trim() || "nothing to commit");
      return { commit: await head(c.workdir) };
    },
  };
  const submit: ToolDef = {
    name: "submit_for_review",
    description:
      "When the change is committed and you have checked it yourself, hand the branch to the verifier. It runs the " +
      "repo's checks on your commit and either sends it to the user or back to you with what failed.",
    schema: obj({ summary: { type: "string", description: "What changed and how you checked it." } }, ["summary"]),
    risk: "low",
    async execute(raw, c) {
      const { task, repo } = requireTask(ctx, name, c.sessionId);
      if (!isOpen(task)) throw new Error(`Task ${task.id} is ${task.status}; nothing to submit.`);
      if (!c.workdir) throw new Error("No worktree.");
      if (!(await isClean(c.workdir))) throw new Error("Uncommitted changes in the worktree; commit them first.");
      const baseRef = await repoBaseRef(repo);
      if ((await commitsAhead(c.workdir, baseRef)) === 0) throw new Error(`No commits on ${task.branch} beyond ${baseRef}.`);
      const commit = await head(c.workdir);
      if (task.prUrl && task.receipt?.verdict === "verified" && task.receipt.commit === commit &&
          ctx.kv.get<{ pending?: unknown }>(prWatchKey(task.id))?.pending) {
        return { commit, unchanged: true };
      }
      ctx.kv.set(candidateKey(task.id), commit);
      ctx.ledger.update(task.id, { status: "verifying", receipt: null });
      ctx.verifier.append({
        source: "agent_message",
        dedupeKey: `verify:${task.id}:${commit}:${c.callId}`,
        thread: verifyThread(task.id),
        payload: { type: "verify", taskId: task.id, repo: task.repo, title: task.title, commit, summary: (raw as { summary: string }).summary },
        // Taint follows the work across the hop (A4).
        trusted: !sessionTainted(workerOf(ctx, task), c.sessionId),
      });
      return { commit, status: "verifying" };
    },
  };
  const runRepoChecks: ToolDef = {
    name: "run_repo_checks",
    description:
      "Run the repo's configured checks (the ones the verifier runs) in your worktree as it is now, committed or not, " +
      "and get each result with its output's last lines. Files they create are removed afterwards. No approval needed.",
    schema: obj({}, []),
    risk: "low",
    async execute(_raw, c) {
      const { repo } = requireTask(ctx, name, c.sessionId);
      if (!c.workdir) throw new Error("No worktree.");
      if (repo.checks.length === 0) return { checks: [], note: "The repo configures no checks; run its tests with bash." };
      const [tree, before] = [await workingTree(c.workdir), new Set(await untracked(c.workdir))];
      const checks: CheckItem[] = [];
      let removed: string[] = [];
      try {
        for (const check of repo.checks) checks.push((await execCheck(check, c.workdir, c.signal)).item);
      } finally {
        // A report or screenshot a check leaves would end up in the next commit, or keep submit_for_review refusing.
        removed = (await untracked(c.workdir)).filter((f) => !before.has(f));
        for (const f of removed) rmSync(join(c.workdir, f), { force: true });
      }
      // Tracked files a check rewrote (a formatter, snapshots) may also hold the coder's edits: named, not undone.
      const changed = (await changedPaths(c.workdir, tree, await workingTree(c.workdir))).filter((f) => !removed.includes(f));
      return { checks, removed, changed, ...(changed.length ? { note: "The checks changed these files; keep or revert them before you commit." } : {}) };
    },
  };
  // Codex reads the repo's AGENTS.md itself, and works with its own tools: of domo's, only what reaches domo.
  const codex = pool === "codex";
  const admission = prAdmissionTool(ctx);
  const prepared = withRepoInstructions(ctx, withAttachments(ctx, runtime), { files: codex ? ["CLAUDE.md"] : ["AGENTS.md", "CLAUDE.md"] });
  return {
    name,
    description: description?.trim() || "Implements a task in its own worktree.",
    inbox: name,
    runtime: whileOpen(ctx, name, withPrAdmission(ctx, prepared)),
    approvals: { by: "answer" },
    debounceMs: ctx.config.debounceMs.coder,
    tools: codex
      ? (builtins) => [...builtins.filter((t) => t.name === "ask_user"), commit, runRepoChecks, submit]
      : (builtins) => [...builtins, ...codingTools(), commit, runRepoChecks, submit, admission],
    policy: codex
      ? { rules: [protectHome(ctx.config.home, ctx.config.workspacesDir), outsideWorktree] }
      : {
          rules: [
            // The preview is text for the user to admit, including when it mentions a protected path.
            { name: "pr-admission", match: call => call.tool === admission.name ? "defer" : null },
            protectHome(ctx.config.home, ctx.config.workspacesDir), ...codingRules, outsideWorktree,
          ],
          ...(ctx.classify ? { classify: ctx.classify } : {}),
        },
    session: {
      async prepare(s) {
        const agent = ctx.coders.find((c) => c.name === name)!;
        const task = taskOfSession(ctx, agent, s.id);
        if (!task) throw new Error(`Session ${s.id} of ${name} serves no task.`);
        const repo = ctx.config.repos[task.repo]!;
        const dir = join(ctx.config.workspacesDir, "tasks", task.repo, hexOf(task.id));
        if (repo.delivery === "pr") await fetchBase(repo.path, repo.base).catch(() => {});
        await addWorktree(repo.path, dir, task.branch, await repoBaseRef(repo));
        ctx.ledger.update(task.id, { sessionId: s.id });
        return { workdir: dir };
      },
      async cleanup(s, workdir) {
        const task = taskOfSession(ctx, ctx.coders.find((c) => c.name === name)!, s.id);
        const repo = task ? ctx.config.repos[task.repo] : undefined;
        if (repo) await removeWorktree(repo.path, workdir);
      },
    },
  } satisfies AgentSpec;
}

/** How many touched files a receipt lists; it rides in every state snapshot. */
const DIFF_FILES_SHOWN = 50;

/** The longest a verifier may let one of its own commands run. */
const MAX_CHECK_TIMEOUT_MS = 30 * 60_000;

const seconds = (ms: number) => `${Number((ms / 1000).toFixed(1))} s`;

/**
 * Runs one check's command in `workdir`: passed on exit 0, its output's last lines as the summary. `timedOut` is
 * apart from `passed` so an expected failure can't turn a killed command into a pass.
 */
async function execCheck(check: CheckConfig, workdir: string, signal: AbortSignal): Promise<{ item: CheckItem; timedOut: boolean }> {
  const started = performance.now();
  const timeoutMs = check.timeoutMs ?? DEFAULTS.checkTimeoutMs;
  const r = await runShell(check.cmd, workdir, { timeoutMs, signal });
  const output = `${r.out}${r.err}`.trim().split("\n").slice(-12).join("\n");
  const summary = r.timedOut ? `timed out after ${seconds(timeoutMs)}\n${output}`.trim() : output || `exit ${r.code}`;
  const item = { name: check.name, passed: r.code === 0 && !r.timedOut, summary, durationMs: Math.round(performance.now() - started) };
  return { item, timedOut: r.timedOut };
}

async function runCheck(
  ctx: Ctx,
  at: { taskId: string; commit: string; workdir: string },
  check: CheckConfig,
  signal: AbortSignal,
): Promise<RecordedCheck> {
  const { item } = await execCheck(check, at.workdir, signal);
  if (!check.artifacts?.length) return item;
  const { artifacts, problem } = collectArtifacts({ home: ctx.config.home, ...at, check: check.name }, check.artifacts);
  if (problem) return { ...item, passed: false, summary: `${problem}\n${item.summary}`.trim() };
  return { ...item, artifacts };
}

type MergePreflight = { cleanMerge: boolean; base: string; baseCommit?: string };

function readPreflight(ctx: Ctx, taskId: string, commit: string, fallbackBase: string): MergePreflight | null {
  const raw = ctx.kv.get<MergePreflight | boolean>(mergeKey(taskId, commit));
  if (raw === null) return null;
  return typeof raw === "boolean" ? { cleanMerge: raw, base: fallbackBase } : raw;
}

/** The verifier's git_diff and git_show return at most this many characters; the rest is cut and flagged. */
const MAX_GIT_OUTPUT = 60_000;

/** A repo-relative path for git, refused when it is absolute, leaves the repo, or would read as an option. */
function repoPath(raw: string): string {
  const p = posix.normalize(raw);
  if (!raw || isAbsolute(raw) || p.startsWith("/") || p === ".." || p.startsWith("../") || p.startsWith("-") || p.startsWith("~")) {
    throw new Error(`${raw} is not a path inside the repo.`);
  }
  return p;
}

/** Git's stdout up to MAX_GIT_OUTPUT, the command killed once past it; `truncated` only when something was cut. */
async function gitHead(args: string[], cwd: string, failure: string) {
  const r = await shHead(["git", ...args], cwd, MAX_GIT_OUTPUT);
  if (r.code !== 0) throw new Error(failure.replace("$err", () => r.err.trim()));
  return r.truncated ? { text: r.out, truncated: true as const } : { text: r.out };
}

/** The verifier: reads the candidate, runs the repo's checks, and issues the receipt (spec §2). */
export function verifierSpec(ctx: Ctx, runtime: AgentRuntime): AgentSpec {
  const readOnly = codingTools().filter((t) => ["read", "grep", "find", "ls"].includes(t.name));
  const canvas = new Canvas(ctx);

  const runChecks: ToolDef = {
    name: "run_checks",
    description: "Check out the candidate commit and run the repo's configured checks, plus a clean-merge preflight against its base. Results are recorded for the receipt.",
    schema: obj({}, []),
    risk: "low",
    idempotent: true,
    async execute(_raw, c) {
      const { task, repo } = requireTask(ctx, VERIFIER_INBOX, c.sessionId);
      const commit = ctx.kv.get<string>(candidateKey(task.id));
      if (!commit || !c.workdir) throw new Error("Nothing to verify.");
      await checkout(c.workdir, commit);
      let base = repo.base;
      if (repo.delivery === "pr") {
        await fetchBase(repo.path, repo.base);
        base = `origin/${repo.base}`;
      }
      const baseCommit = await revParse(repo.path, base);
      const cleanMerge = await mergesCleanly(repo.path, baseCommit, commit);
      ctx.kv.set(mergeKey(task.id, commit), { cleanMerge, base, baseCommit } satisfies MergePreflight);
      const results: RecordedCheck[] = [];
      for (const check of repo.checks) {
        const item = await runCheck(ctx, { taskId: task.id, commit, workdir: c.workdir }, check, c.signal);
        ctx.ledger.recordCheck(task.id, commit, item);
        results.push(item);
      }
      return { commit, cleanMerge, base, checks: results };
    },
  };

  const checkCommand: ToolDef = {
    name: "check_command",
    description:
      "Run one more check of your own in the candidate's worktree and record it for the receipt, e.g. that a new test " +
      "fails without the fix (expect: fail), or a screenshot of the change (list the image files it writes in artifacts, " +
      "relative to the worktree; they go on the receipt). The user may be asked to approve the command.",
    schema: obj(
      {
        name: { type: "string" },
        cmd: { type: "string" },
        expect: { type: "string", enum: ["pass", "fail"] },
        artifacts: { type: "array", items: { type: "string" }, description: "Files the command writes, relative to the worktree." },
        timeoutMs: { type: "integer", description: `Kill it and fail the check after this long; default ${DEFAULTS.checkTimeoutMs}, at most ${MAX_CHECK_TIMEOUT_MS}.` },
      },
      ["name", "cmd"],
    ),
    risk: "medium",
    async execute(raw, c) {
      const a = raw as { name: string; cmd: string; expect?: "pass" | "fail"; artifacts?: string[]; timeoutMs?: number };
      const { task } = requireTask(ctx, VERIFIER_INBOX, c.sessionId);
      const commit = ctx.kv.get<string>(candidateKey(task.id));
      if (!commit || !c.workdir) throw new Error("Nothing to verify.");
      const want = a.expect ?? "pass";
      const timeoutMs = Math.min(a.timeoutMs ?? DEFAULTS.checkTimeoutMs, MAX_CHECK_TIMEOUT_MS);
      const { item: ran, timedOut } = await execCheck({ name: a.name, cmd: a.cmd, timeoutMs }, c.workdir, c.signal);
      // A killed command proved nothing, whichever outcome was expected.
      let result: RecordedCheck = { ...ran, passed: !timedOut && (want === "pass" ? ran.passed : !ran.passed) };
      // Artifacts after the expectation: a missing screenshot fails the check either way.
      if (a.artifacts?.length) {
        const { artifacts, problem } = collectArtifacts({ home: ctx.config.home, taskId: task.id, commit, check: a.name, workdir: c.workdir }, a.artifacts);
        result = problem ? { ...result, passed: false, summary: `${problem}\n${result.summary}`.trim() } : { ...result, artifacts };
      }
      ctx.ledger.recordCheck(task.id, commit, result);
      // Back to the candidate, whatever the command did to the worktree.
      await sh(["git", "checkout", "--quiet", "--force", "--detach", commit], c.workdir);
      return result;
    },
  };

  /** The candidate and the base commit it is compared with: run_checks' preflight base, else the repo's base ref as it is locally. */
  async function revisions(sessionId: string) {
    const { task, repo } = requireTask(ctx, VERIFIER_INBOX, sessionId);
    const commit = ctx.kv.get<string>(candidateKey(task.id));
    if (!commit) throw new Error("Nothing to verify.");
    const fallback = await repoBaseRef(repo);
    const base = readPreflight(ctx, task.id, commit, fallback)?.baseCommit ?? (await revParse(repo.path, fallback));
    return { repo, commit, base };
  }

  // Reading only, so no card: diffs and blobs straight from the object store, without textconv or external drivers.
  const gitDiff: ToolDef = {
    name: "git_diff",
    description:
      "Show the candidate's change: git diff from where it left the base to the candidate commit, optionally for one " +
      "repo-relative path. Call run_checks first so the base is the one it fetched. Read-only and not recorded on the receipt; " +
      "long output is cut (truncated: true): then diff one path at a time.",
    schema: obj({ path: { type: "string", description: "A file or directory relative to the repo root." } }, []),
    risk: "low",
    idempotent: true,
    async execute(raw, c) {
      const a = raw as { path?: string };
      const path = a.path === undefined ? undefined : repoPath(a.path);
      const { repo, commit, base } = await revisions(c.sessionId);
      const diff = await gitHead(
        ["diff", "--no-color", "--no-ext-diff", "--no-textconv", `${base}...${commit}`, "--", ...(path ? [`:(literal)${path}`] : [])],
        repo.path,
        "git diff failed: $err",
      );
      return { base, commit, ...diff };
    },
  };

  const gitShow: ToolDef = {
    name: "git_show",
    description:
      "Read one file as it is at the base (rev: base) or at the candidate commit (rev: candidate), by its repo-relative " +
      "path. Read-only and not recorded on the receipt; long output is cut (truncated: true): read the candidate's copy " +
      "with read in the worktree for the rest.",
    schema: obj({ rev: { type: "string", enum: ["base", "candidate"] }, path: { type: "string" } }, ["rev", "path"]),
    risk: "low",
    idempotent: true,
    async execute(raw, c) {
      const a = raw as { rev: "base" | "candidate"; path: string };
      const path = repoPath(a.path);
      const { repo, commit, base } = await revisions(c.sessionId);
      const at = a.rev === "base" ? base : commit;
      const blob = await gitHead(["cat-file", "blob", `${at}:${path}`], repo.path, `${path} is not a file at the ${a.rev} (${at.slice(0, 12)}).`);
      return { rev: a.rev, commit: at, path, ...blob };
    },
  };

  const issue: ToolDef = {
    name: "issue_receipt",
    description:
      "Issue the verification receipt for the candidate commit. 'verified' is only accepted when at least one check " +
      "was recorded, every recorded check passed, and it merges cleanly; otherwise 'rejected' sends it back to the coder with your summary of what to fix. " +
      "Screenshots and other files come from the checks' artifacts; they are attached for you.",
    schema: obj(
      {
        verdict: { type: "string", enum: ["verified", "rejected"] },
        summary: { type: "string", description: "One or two sentences for the user (verified) or the coder (rejected)." },
      },
      ["verdict", "summary"],
    ),
    risk: "low",
    idempotent: true,
    async execute(raw, c) {
      const a = raw as { verdict: "verified" | "rejected"; summary: string };
      const { task: asked, repo } = requireTask(ctx, VERIFIER_INBOX, c.sessionId);
      const commit = ctx.kv.get<string>(candidateKey(asked.id));
      if (!commit) throw new Error("Nothing to verify.");
      const preflight = readPreflight(ctx, asked.id, commit, repo.delivery === "pr" ? `origin/${repo.base}` : repo.base);
      if (!preflight) throw new Error("Call run_checks first.");
      // Before the status check, which then sees a Discard that landed while git ran.
      const diff = await diffStat(repo.path, preflight.baseCommit ?? preflight.base, commit, DIFF_FILES_SHOWN);
      const task = ctx.ledger.get(asked.id)!;
      if (task.status !== "verifying") return { stale: true, note: `Task is ${task.status}; this verification is no longer wanted.` };
      const { cleanMerge, base, baseCommit } = preflight;
      const recorded = ctx.ledger.checks(task.id, commit);
      const checks = recorded.map(({ artifacts: _, ...item }) => item);
      if (a.verdict === "verified" && !canVerify(cleanMerge, checks)) {
        // The repo configures no checks: the change may be fine, it just has nothing to show yet.
        if (cleanMerge && checks.length === 0) throw new Error("Cannot verify: no checks ran. Record one with check_command, then issue the receipt.");
        const failed = checks.filter((x) => !x.passed).map((x) => x.name);
        throw new Error(`Cannot verify: ${!cleanMerge ? "it does not merge cleanly" : `failed: ${failed.join(", ")}`}. Issue 'rejected'.`);
      }
      // Only what the checks produced: a path the model names could be any file on the machine.
      const artifacts = recorded.flatMap((x) => x.artifacts ?? []);
      const receipt: VerificationReceipt = {
        commit,
        cleanMerge,
        base,
        ...(baseCommit ? { baseCommit } : {}),
        diff,
        checks,
        artifacts,
        verdict: a.verdict,
        summary: a.summary,
      };
      const trusted = !sessionTainted(ctx.verifier, c.sessionId) && task.trusted;
      if (a.verdict === "verified") {
        let retry: string | undefined;
        let prUrl = task.prUrl;
        const existingPr = prUrl !== null;
        const autoOpen = repo.delivery === "pr" && repo.autoOpenPr !== false;
        if (trusted && (existingPr || autoOpen)) {
          const checkTip = async () => {
            if ((await revParse(repo.path, task.branch)) !== commit) {
              throw new Error(`Branch ${task.branch} moved past the verified commit ${commit.slice(0, 8)}; submit_for_review again.`);
            }
          };
          const stillVerifying = () => ctx.ledger.get(task.id)?.status === "verifying" && ctx.kv.get(candidateKey(task.id)) === commit;
          // Existing PRs require re-verification on branch drift. A first PR can fall back to manual delivery.
          if (existingPr) await checkTip();
          try {
            if (!existingPr) await checkTip();
            if (!stillVerifying()) return { stale: true };
            await pushBranch(repo.path, task.branch, existingPr);
            if (prUrl === null) {
              if (!stillVerifying()) return { stale: true };
              prUrl = await ctx.github.createPr({
                repoPath: repo.path, base: repo.base, head: task.branch, title: task.title, body: formatPrBody(task, receipt),
              });
            }
            const notice = existingPr ? `Pushed fix for ${task.title} to ${prUrl}.` : `Opened PR for ${task.title}: ${prUrl}`;
            // A discard or new instruction can arrive while GitHub is handling the request.
            if (!stillVerifying()) {
              ctx.ledger.update(task.id, { prUrl });
              ctx.feed.add(`pr-push:${task.id}:${commit}`, "notice", notice);
              return { stale: true, prUrl };
            }
            ctx.ledger.update(task.id, { status: "in_review", receipt, prUrl });
            clearPendingReceipt(ctx, task.id);
            ctx.decisions.resolveWhere((d) => d.kind === "receipt" && d.taskId === task.id);
            ctx.deferPrPoll?.(task.id);
            ctx.feed.add(`pr-push:${task.id}:${commit}`, "notice", notice);
            const action = existingPr ? "已把修复推送到" : "已自动开 PR";
            canvas.append({
              source: "agent_message",
              dedupeKey: `report:${task.id}:${commit}:pushed:${c.callId}`,
              payload: {
                type: "task_report", taskId: task.id, title: task.title, repo: task.repo,
                verdict: "verified", pushed: true, prUrl,
                summary: `${a.summary}\n\n${action} ${prUrl}，等你在 PR 上 review / 合并。`,
                origin: task.origin,
              },
              trusted,
            });
            return { verdict: a.verdict, commit, prUrl, pushed: true };
          } catch (err) {
            retry = existingPr
              ? `Could not push fix for ${task.title} to ${prUrl}. Click Push PR to retry.`
              : `Automatic PR delivery failed for ${task.title}. Click Open PR to retry.`;
            ctx.feed.add(`pr-push-err:${task.id}:${commit}`, "notice", `${retry}\n${errorText(err)}`);
            if (!stillVerifying() && ctx.ledger.get(task.id)?.status !== "in_review") return { stale: true };
          }
        }
        const summary = retry ? `${a.summary}\n\n${retry}` : a.summary;
        const decisionId = receiptDecisionId(task.id, commit);
        const approveLabel = existingPr ? "Push PR" : repo.delivery === "pr" ? "Open PR" : "Deliver";
        const reportKey = `report:${task.id}:${commit}:${c.callId}`;
        ctx.ledger.update(task.id, { status: "ready_to_merge", receipt, prUrl });
        clearPendingReceipt(ctx, task.id);
        ctx.decisions.resolveWhere((c) => c.kind === "receipt" && c.taskId === task.id);
        stagePendingReceipt(ctx, {
          taskId: task.id,
          reportKey,
          queuedAt: ctx.clock.now(),
          card: {
            id: decisionId,
            kind: "receipt",
            tag: "Verified",
            tone: "pass",
            subject: task.title,
            agent: "verifier",
            taskId: task.id,
            repo: task.repo,
            subtitle: `${task.repo} · ${task.branch} · ${commit.slice(0, 7)}`,
            offers: { approve: { label: approveLabel }, deny: { label: "Discard" }, reply: { label: "Send back…", submitLabel: "Send back", optional: true } },
            chatSettles: true,
            evidence: { kind: "receipt", branch: task.branch, receipt },
          },
          body: `${task.title}: ${summary}`,
          origin: task.origin,
        });
        canvas.append({
          source: "agent_message",
          dedupeKey: reportKey,
          payload: { type: "task_report", taskId: task.id, decisionId, title: task.title, repo: task.repo, verdict: "verified", summary, origin: task.origin },
          trusted,
        });
      } else {
        ctx.ledger.update(task.id, { status: "active", receipt });
        const failed = checks.filter((x) => !x.passed).map((x) => `${x.name}: ${x.summary}`);
        workerOf(ctx, task).append({
          source: "agent_message",
          dedupeKey: `rework:${task.id}:${commit}:${c.callId}`,
          thread: task.id,
          payload: { type: "rework", text: a.summary, cleanMerge, failed },
          trusted,
        });
      }
      return { verdict: a.verdict, commit };
    },
  };

  return {
    name: VERIFIER_INBOX,
    description: "Verifies a task's commit and issues its receipt.",
    inbox: VERIFIER_INBOX,
    runtime: whileOpen(ctx, VERIFIER_INBOX, withRepoInstructions(ctx, runtime, { files: ["AGENTS.md", "CLAUDE.md"] })),
    debounceMs: ctx.config.debounceMs.verifier,
    tools: (builtins) => [...builtins.filter((t) => t.name !== "ask_user"), ...readOnly, gitDiff, gitShow, runChecks, checkCommand, issue],
    policy: { rules: [protectHome(ctx.config.home, ctx.config.workspacesDir), outsideWorktree], ...(ctx.classify ? { classify: ctx.classify } : {}) },
    session: {
      async prepare(s) {
        const task = taskOfSession(ctx, ctx.verifier, s.id);
        if (!task) throw new Error(`Verifier session ${s.id} serves no task.`);
        const repo = ctx.config.repos[task.repo]!;
        const dir = join(ctx.config.workspacesDir, "verify", task.repo, hexOf(task.id));
        await addDetachedWorktree(repo.path, dir, ctx.kv.get<string>(candidateKey(task.id)) ?? (await repoBaseRef(repo)));
        return { workdir: dir };
      },
      async cleanup(s, workdir) {
        const task = taskOfSession(ctx, ctx.verifier, s.id);
        const repo = task ? ctx.config.repos[task.repo] : undefined;
        if (repo) await removeWorktree(repo.path, workdir);
      },
    },
  };
}

export const CODER_PROMPT = `You implement one task in your own git worktree. Work in small steps, commit with the commit tool, run the repo's checks with run_repo_checks (no approval needed; bash commands may wait for the user), then submit_for_review.
If the verifier sends the work back, fix what failed and submit again. Ask the user (ask_user) only when you cannot proceed without them.`;

/**
 * The Codex coder's developer instructions: CODER_PROMPT without pi's tools, and what Codex's sandbox changes. Codex
 * runs its own shell and edits; domo's tools are the only way to commit, check and submit, or to ask the user.
 */
export const CODEX_CODER_PROMPT = `You implement one task in your own git worktree. Work in small steps, commit with the commit tool, run the repo's checks with run_repo_checks, then submit_for_review.
If the verifier sends the work back, fix what failed and submit again.
Never run git commit or git add yourself: the repository's .git is outside your sandbox, so they fail. The commit tool stages and commits everything in the worktree.
Your sandbox can write only inside the worktree and has no network. When the task needs more, ask for additional permissions on the command that needs them: filesystem write access to the specific path, or network access. The user decides; a plain escalation without additional permissions is refused.
Put any question for the user through the ask_user tool, and only when you cannot proceed without them.`;

export const VERIFIER_PROMPT = `You verify one candidate commit. Call run_checks, then read the change if needed with git_diff (and git_show for a file at the base or the candidate), optionally add check_command proofs (e.g. the new test fails on the base), then issue_receipt.
check_command is only for proofs that go on the receipt: never use it to look at the change, and never write files outside the worktree.
If run_checks returned no checks (the repo configures none), you must record at least one with check_command, e.g. the repo's tests or build.
You cannot mark a commit verified unless every check passed and it merges cleanly; summarize what was proved in one or two sentences.`;
