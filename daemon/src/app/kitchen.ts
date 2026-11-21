import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRuntime, AgentSpec, RunResult, ToolDef } from "@aoa-dev/sdk";
import { codingTools } from "@aoa-dev/sdk/tools/coding";
import { createBashTool, type BashOperations, type BashToolInput } from "@earendil-works/pi-coding-agent";
import { codexHomeOf, configKeyNames, teammateWorkspaceDir, type CoderRuntime } from "../config.ts";
import { isOpen } from "../domain/task.ts";
import { collectArtifacts, type ArtifactInput } from "./artifacts.ts";
import { withAttachments } from "./attachments.ts";
import { Canvas } from "./canvas.ts";
import { closePendingKey, stallKey, taskOfSession, type Ctx } from "./context.ts";
import { confineWorkspace, protectHome } from "./protect.ts";
import { isProcessGroupAlive, nonLoginShell, readStreamChunks, sanitizedEnv, signalProcessGroup, wrapWithSandbox } from "./sandbox.ts";

export { confineWorkspace, protectHome };

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });
const STREAM_DRAIN_MS = 200;
const BASH_KILL_GRACE_MS = 2_000;

function sandboxedKitchenBashOperations(o: {
  denyDirs: readonly string[];
  allowWriteDirs: readonly string[];
  stripKeys: readonly string[];
}): BashOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      if (signal?.aborted) throw new Error("aborted");
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
        throw new Error(`Working directory does not exist: ${cwd}`);
      }
      const timeoutMs = timeout !== undefined && Number.isFinite(timeout) && timeout > 0 ? timeout * 1000 : undefined;
      const argv = wrapWithSandbox([...nonLoginShell(), command], {
        denyDirs: o.denyDirs,
        allowWriteDirs: o.allowWriteDirs,
      });
      const proc = Bun.spawn(argv, {
        cwd,
        detached: true,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: sanitizedEnv(o.stripKeys, env ?? process.env),
      });

      let timedOut = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      const terminate = () => {
        if (!proc.pid) return;
        signalProcessGroup(proc.pid, "SIGTERM");
        if (isProcessGroupAlive(proc.pid) && !killTimer) {
          killTimer = setTimeout(() => {
            killTimer = undefined;
            if (proc.pid && isProcessGroupAlive(proc.pid)) signalProcessGroup(proc.pid, "SIGKILL");
          }, BASH_KILL_GRACE_MS);
        }
      };
      const onAbort = () => terminate();
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== undefined) {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          terminate();
        }, timeoutMs);
      }

      const outPump = readStreamChunks(proc.stdout, (c) => onData(Buffer.from(c)));
      const errPump = readStreamChunks(proc.stderr, (c) => onData(Buffer.from(c)));
      try {
        const exitCode = await proc.exited;
        await Promise.race([Promise.allSettled([outPump, errPump]), Bun.sleep(STREAM_DRAIN_MS)]);
        if (signal?.aborted) throw new Error("aborted");
        if (timedOut) throw new Error(`timeout:${timeout}`);
        return { exitCode };
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (killTimer && (!proc.pid || !isProcessGroupAlive(proc.pid))) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
      }
    },
  };
}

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
  const over = (sessionId: string): RunResult | null => {
    const agent = ctx.coders.find((a) => a.name === agentName)!;
    const task = taskOfSession(ctx, agent, sessionId);
    if (!task || isOpen(task)) return null;
    if (task.status === "closed") ctx.kv.set(closePendingKey(task.id), true);
    return { end: { kind: "silent" } };
  };
  return inner.kind === "harness"
    ? { kind: "harness", run: async (input) => over(input.session.id) ?? inner.run(input) }
    : { kind: "kernel", run: async (input) => over(input.session.id) ?? inner.run(input) };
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
 * each teammate owns one inbox and one persistent workspace (`<workspacesDir>/agents/<workspace>/`).
 */
export function coderSpecs(
  ctx: Ctx,
  runtimes: { pi: (name: string) => AgentRuntime; codex: (name: string) => AgentRuntime },
  extra: readonly { name: string; runtime: CoderRuntime; description?: string; workspace?: string }[] = [],
): AgentSpec[] {
  return [...ctx.config.teammates, ...extra].map((tm) =>
    coderSpec(ctx, tm.name, tm.runtime === "codex" ? runtimes.codex(tm.name) : runtimes.pi(tm.name), tm.runtime, tm.description, tm.workspace),
  );
}

function coderSpec(
  ctx: Ctx,
  name: string,
  runtime: AgentRuntime,
  pool: CoderRuntime,
  description?: string,
  workspace?: string,
): AgentSpec {
  const canvas = new Canvas(ctx);

  const completeTask: ToolDef = {
    name: "complete_task",
    description:
      "Finish the task and report the result back to Domo. Provide a concise summary of what you built or found, " +
      "plus any output files or PNG screenshots in artifacts so Domo can surface them inline.",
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
          description: "Output files or PNG screenshots to snapshot and attach to the result.",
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
      if (!isOpen(task)) throw new Error(`Task ${task.id} is ${task.status}; cannot complete.`);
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
      ctx.ledger.update(task.id, { status: "completed", summary, artifacts });
      ctx.kv.delete(stallKey(task.id));
      canvas.append({
        source: "agent_message",
        dedupeKey: `report:${task.id}:${c.runId ?? c.sessionId}:${c.callId}`,
        payload: {
          type: "task_report",
          taskId: task.id,
          title: task.title,
          worker: name,
          summary,
          artifacts,
          origin: task.origin,
        },
        trusted: true,
      });
      return { status: "completed", summary, artifacts };
    },
  };

  const codex = pool === "codex";
  const prepared = withAttachments(ctx, runtime);
  return {
    name,
    description: description?.trim() || "Works on tasks in its own persistent workspace.",
    inbox: name,
    runtime: whileOpen(ctx, name, prepared),
    approvals: { by: "answer" },
    debounceMs: ctx.config.debounceMs.coder,
    tools: codex
      ? (builtins) => [...builtins.filter((t) => t.name === "ask_user"), completeTask]
      : (builtins) => [
          ...builtins.filter((t) => t.name === "ask_user"),
          ...codingTools().map((t): ToolDef =>
            t.name !== "bash"
              ? t
              : {
                  ...t,
                  async execute(args, c) {
                    if (c.workdir === null) {
                      throw new Error("bash needs a working directory, and this session has none");
                    }
                    const ops = sandboxedKitchenBashOperations({
                      denyDirs: [ctx.config.home, join(ctx.config.workspacesDir, "domo"), codexHomeOf(ctx.config.workspacesDir)],
                      allowWriteDirs: [c.workdir, tmpdir()],
                      stripKeys: configKeyNames(ctx.config),
                    });
                    return createBashTool(c.workdir, { operations: ops }).execute(c.callId, args as BashToolInput, c.signal);
                  },
                },
          ),
          completeTask,
        ],
    policy: {
      rules: [protectHome(ctx.config.home, ctx.config.workspacesDir), confineWorkspace()],
      ...(!codex ? { risk: { bash: "low" as const } } : {}),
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

export const CODER_PROMPT = `You operate strictly inside your own persistent workspace (your current working directory under <workspacesDir>/agents/) with network access and zero approval popups inside it.
- Clone repositories, install dependencies, build, test, and produce output files inside your workspace. Keep your workspace tidy across tasks.
- Do not access or modify files outside your workspace, and never touch ~/.domo, <workspacesDir>/domo, or .codex-home.
- Verify your work before finishing, then call complete_task({ summary, artifacts }). Whenever visual or file output helps the user (UI previews, charts, generated files), produce PNG screenshots or output files inside your workspace and include them in artifacts.
- Call ask_user only when you cannot proceed without the user.`;

/**
 * The Codex teammate's developer instructions: CODER_PROMPT without naming pi's coding tools, which Codex does not use.
 */
export const CODEX_CODER_PROMPT = `You operate strictly inside your own persistent workspace (your current working directory under <workspacesDir>/agents/) with network access and zero approval popups inside it.
- Clone repositories, install dependencies, build, test, and produce output files inside your workspace. Keep your workspace tidy across tasks.
- Do not modify or escape outside your workspace, and never touch ~/.domo, <workspacesDir>/domo, or .codex-home.
- Verify your work before finishing, then call complete_task({ summary, artifacts }). Whenever visual or file output helps the user (UI previews, charts, generated files), produce PNG screenshots or output files inside your workspace and include them in artifacts.
- Put any question for the user through the ask_user tool, and only when you cannot proceed without them.`;
