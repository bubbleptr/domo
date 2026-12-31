import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentRuntime, AgentSpec, HarnessRuntime, RunInput, RunResult, ToolDef } from "@aoa-dev/sdk";
import { admitRun } from "./task-budget.ts";
import { teammateWorkspaceDir, type CoderRuntime } from "../config.ts";
import { isOpen } from "../domain/task.ts";
import { collectArtifacts, type ArtifactInput } from "./artifacts.ts";
import { withAttachments } from "./attachments.ts";
import { noticeTitle } from "./task-notice.ts";
import { Canvas } from "./canvas.ts";
import { closePendingKey, stallKey, taskOfSession, type Ctx } from "./context.ts";
import { confineWorkspace, protectHome } from "./protect.ts";

export { confineWorkspace, protectHome };

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });

function requireTask(ctx: Ctx, agentName: string, sessionId: string) {
  const agent = ctx.coders.find((a) => a.name === agentName)!;
  const task = taskOfSession(ctx, agent, sessionId);
  if (!task) throw new Error("This session serves no task.");
  return { agent, task };
}

/**
 * A teammate runtime that does nothing for a closed task. An aborted run's events return to the inbox and the
 * SDK has no way to drop them, so the run they get ends at once and the sync pass finishes closing the session.
 */
function whileOpen(ctx: Ctx, agentName: string, inner: AgentRuntime): AgentRuntime {
  const over = async (input: RunInput): Promise<RunResult | null> => {
    await ctx.workspaceGc.yieldToWork(agentName);
    const agent = ctx.coders.find((a) => a.name === agentName)!;
    const task = taskOfSession(ctx, agent, input.session.id);
    if (!task || (isOpen(task) && admitRun(ctx, task, input))) return null;
    if (task.status === "closed") ctx.kv.set(closePendingKey(task.id), true);
    return { end: { kind: "silent" } };
  };
  return inner.kind === "harness"
    ? { kind: "harness", run: async (input) => (await over(input)) ?? inner.run(input) }
    : { kind: "kernel", run: async (input) => (await over(input)) ?? inner.run(input) };
}

/**
 * Legacy workers (`coder-i` / `codex-i` or retired teammate names) absent from `teammates` that still own open
 * non-queued or close-pending tasks after an upgrade/restart, so they can finish draining cleanly.
 */
export function legacyDrainWorkers(
  ledger: Ctx["ledger"],
  teammates: readonly { name: string }[],
  kv?: Ctx["kv"],
): { name: string; runtime: CoderRuntime }[] {
  const active = new Set(teammates.map((t) => t.name));
  const seen = new Set<string>();
  const out: { name: string; runtime: CoderRuntime }[] = [];
  for (const t of ledger.list({ includeClosed: true })) {
    if (!t.worker || active.has(t.worker) || seen.has(t.worker)) continue;
    const pendingClose = kv?.get<boolean>(closePendingKey(t.id)) === true;
    if (!((isOpen(t) && t.status !== "queued") || pendingClose)) continue;
    seen.add(t.worker);
    out.push({ name: t.worker, runtime: /^codex-\d+$/.test(t.worker) ? "codex" : "pi" });
  }
  return out;
}

/**
 * Kitchen teammates from `config.teammates` plus any drain-only legacy workers still holding active/closing tasks:
 * every teammate runs as a coding `HarnessRuntime` (`pi` or `codex`) in its own persistent workspace.
 */
export function coderSpecs(
  ctx: Ctx,
  runtimes: { pi: (name: string) => HarnessRuntime; codex: (name: string) => HarnessRuntime },
  extra: readonly { name: string; runtime: CoderRuntime; description?: string; workspace?: string }[] = [],
): AgentSpec[] {
  return [...ctx.config.teammates, ...extra].map((tm) =>
    coderSpec(ctx, tm.name, tm.runtime === "codex" ? runtimes.codex(tm.name) : runtimes.pi(tm.name), tm.description, tm.workspace),
  );
}

function coderSpec(
  ctx: Ctx,
  name: string,
  runtime: HarnessRuntime,
  description?: string,
  workspace?: string,
): AgentSpec {
  const canvas = new Canvas(ctx);

  const submitForReview: ToolDef = {
    name: "submit_for_review",
    description:
      "Submit your current work for review (`in_review`). Provide a concise summary of what you built or found, " +
      "plus any output files or PNG screenshots in artifacts so Domo can surface them inline. Domo checks it against the task and either completes it or asks the user; either may send follow-up revisions. State plainly what you verified and anything left unfinished or assumed.",
    schema: obj(
      {
        summary: { type: "string", description: "What you completed and how you verified it." },
        artifacts: {
          type: "array",
          items: obj(
            {
              path: { type: "string", description: "Path to an output file or PNG screenshot (relative to workspace, ~/, or absolute)." },
              label: { type: "string", description: "Optional short label for the artifact." },
            },
            ["path"],
          ),
          description: "Output files or PNG screenshots to snapshot and attach to the review report.",
        },
      },
      ["summary"],
    ),
    risk: "low",
    idempotent: true,
    async execute(raw, c) {
      const a = raw as { summary: string; artifacts?: ArtifactInput[] };
      const summary = typeof a.summary === "string" ? a.summary.trim() : "";
      if (!summary) throw new Error("summary must be a non-empty string.");
      const { task } = requireTask(ctx, name, c.sessionId);
      if (!isOpen(task)) throw new Error(`Task ${task.id} is ${task.status}; cannot submit for review.`);
      const artifacts = a.artifacts?.length
        ? collectArtifacts(
            {
              home: ctx.config.home,
              workspacesDir: ctx.config.workspacesDir,
              taskId: task.id,
              workdir: c.workdir,
              now: ctx.clock.now(),
            },
            a.artifacts,
          )
        : [];
      ctx.ledger.update(task.id, { status: "in_review", summary, artifacts });
      ctx.kv.delete(stallKey(task.id));
      const reportKey = `report:${task.id}:${c.runId ?? c.sessionId}:${c.callId}`;
      if (task.via === "mcp") {
        // The MCP client that dispatched it is watching the ledger; waking domo would report it twice.
        ctx.router.notice(reportKey, "Domo · ready for review", `In review · ${noticeTitle(task.title)} · ${name}`, task.projectId);
        return { status: "in_review", summary, artifacts };
      }
      canvas.append({
        source: "agent_message",
        dedupeKey: reportKey,
        payload: {
          type: "task_report",
          taskId: task.id,
          ...(task.projectId ? { projectId: task.projectId } : {}),
          title: task.title,
          worker: name,
          status: "in_review",
          summary,
          artifacts,
          origin: task.origin,
        },
        trusted: true,
      });
      return { status: "in_review", summary, artifacts };
    },
  };

  const prepared = withAttachments(ctx, runtime);
  return {
    name,
    description: description?.trim() || "Works on tasks in its own persistent workspace.",
    inbox: name,
    runtime: whileOpen(ctx, name, prepared),
    approvals: { by: "answer" },
    debounceMs: ctx.config.debounceMs.coder,
    tools: (builtins) => [...builtins.filter((t) => t.name === "ask_user"), submitForReview],
    policy: {
      rules: [protectHome(ctx.config.home, ctx.config.workspacesDir), confineWorkspace()],
    },
    session: {
      async prepare(s) {
        const agent = ctx.coders.find((c) => c.name === name)!;
        const task = taskOfSession(ctx, agent, s.id);
        if (!task) throw new Error(`Session ${s.id} of ${name} serves no task.`);
        const dir = teammateWorkspaceDir(ctx.config.workspacesDir, { name, workspace });
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
        ctx.ledger.update(task.id, { sessionId: s.id });
        return { workdir: dir };
      },
    },
  } satisfies AgentSpec;
}

export const PI_CODER_PROMPT = `You operate strictly inside your own persistent workspace (your current working directory under <workspacesDir>/agents/) with network access and zero approval popups inside it.
- Prefer repos/<host>/<owner>/<repo>/checkout for sequential tasks. Clone once and verify the remote. When checkout is clean and no open task owns it, fetch and switch to your task branch directly there, even if a previous task left its branch checked out. The stable source path lets Cargo reuse build artifacts. Resume its branch on follow-up.
- Use worktrees/<taskSlug> only for concurrent work or to preserve another task's changes. Use the eight hex digits after task: as the directory name. domod reclaims linked worktrees after completion or discard when the teammate is idle. Keep scratch files in the repo's .tmp directory or remove them before submit_for_review.
- Keep build caches across tasks. For Cargo, configure target-dir = "target" under [build] in the repository slot's .cargo/config.toml (one level above checkout). Install dependencies, build, test, and produce outputs inside your workspace.
- Do not modify or escape outside your workspace, and never touch ~/.domo, <workspacesDir>/domo, or .codex-home.
- Verify your work before handing off, then call submit_for_review({ summary, artifacts }). Domo or the user decides when the task is complete and may send follow-up revisions, so say plainly what you verified and what is unfinished or assumed; whenever visual or file output helps the user (UI previews, charts, generated files), produce PNG screenshots or output files inside your workspace and include them in artifacts.
- Put any question for the user through the ask_user tool, and only when you cannot proceed without them.`;

export const CODER_PROMPT = PI_CODER_PROMPT;

export const CODEX_CODER_PROMPT = PI_CODER_PROMPT;
