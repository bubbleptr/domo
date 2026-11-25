import { McpServer, ProtocolError, ProtocolErrorCode, type ServerContext, type Transport } from "@modelcontextprotocol/server";
import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import type { TaskInspection } from "../protocol.ts";
import type { DomodClient } from "./client.ts";
import { answerable, declaresFormElicitation, declaresTasks, TASKS_EXTENSION, taskOfHandle, Waits } from "./tasks.ts";

/** `wait_task`'s default and longest wait. Claude Code aborts a stdio tool call idle for 30 minutes. */
export const WAIT_DEFAULT_SEC = 300;
export const WAIT_MAX_SEC = 1500;
/** Re-reads the task this often while waiting, in case the event stream dropped. */
const RECHECK_MS = 15_000;

const ok = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const failed = (err: unknown) => ({ isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }] });

async function guarded(fn: () => Promise<unknown>) {
  try {
    return ok(await fn());
  } catch (err) {
    return failed(err);
  }
}

/**
 * Whether a task needs the caller now: it left the running states or waits on a question the caller can answer.
 * `awaiting_user` alone is not enough: right after an answer the ledger still says so until the next sync. `stalled`
 * is not a stop either: domod nudges a silent teammate once on its own, and the task may still deliver; only a stall that
 * outlasts that nudge (`needsFollowUp`) needs the caller.
 */
export function needsCaller(t: TaskInspection): boolean {
  if (t.status === "awaiting_user") return t.openDecisions.some((d) => d.chatSettles);
  if (t.needsFollowUp) return true;
  return t.status !== "queued" && t.status !== "active";
}

/**
 * Resolves when `taskId` needs the caller or `timeoutSec` passes, whichever comes first. The deadline and the caller's
 * cancellation reach every request, so a domod that holds its socket but never answers cannot outlast either.
 */
export async function waitTask(
  domod: DomodClient,
  taskId: string,
  timeoutSec: number,
  signal?: AbortSignal,
): Promise<{ outcome: "settled" | "timeout"; task: TaskInspection }> {
  const deadline = AbortSignal.timeout(timeoutSec * 1000);
  const stop = new AbortController();
  const all = AbortSignal.any([stop.signal, deadline, ...(signal ? [signal] : [])]);
  // An event that lands while a read is in flight must not be lost: it marks the state dirty for the next loop.
  let dirty = false;
  let wake = () => {};
  const poke = () => {
    dirty = true;
    wake();
  };
  all.addEventListener("abort", poke);
  let last: TaskInspection | null = null;
  try {
    // Subscribe before the first read, so a change between the two still wakes us.
    await domod.events(all, (e) => {
      if (e.type === "tasks" || e.type === "feed") poke();
    });
    for (;;) {
      dirty = false;
      last = await domod.task(taskId, all);
      if (needsCaller(last)) return { outcome: "settled", task: last };
      if (all.aborted) break;
      if (dirty) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, RECHECK_MS);
        wake = () => {
          clearTimeout(timer);
          wake = () => {};
          resolve();
        };
      });
      if (all.aborted) break;
    }
  } catch (err) {
    if (!all.aborted) throw err;
  } finally {
    stop.abort();
  }
  if (signal?.aborted) throw new Error("Cancelled.");
  if (last === null) throw new Error(`domod didn't answer within ${timeoutSec}s.`);
  return { outcome: "timeout", task: last };
}

const taskId = z.string().regex(/^task:[0-9a-f]{8}$/).describe("The task id, like task:3f9a01c2.");

/** The MCP server a user-driven client (such as Claude Code) uses to hand work to Domo's kitchen. */
export function mcpServer(domod: DomodClient): McpServer {
  const server = new McpServer(
    { name: "domo", version: "0.1.0" },
    {
      instructions:
        "Domo runs a kitchen of teammates (pi or codex agents) that each work in their own persistent workspace and deliver " +
        "a summary plus artifact files. Dispatch work with dispatch_task, then wait_task until it needs you, and read the " +
        "delivery (artifacts are local file paths you can open). When your client can show forms, a teammate's question goes " +
        "to the user during the wait; use answer_question only when a wait returns with a question still open. Send rework " +
        "with append_task. Only the user can accept (Complete) or discard a task, in the Domo app.",
    },
  );

  const waits = new Waits();
  // Questions the user declined (or whose form a client cancelled) on this connection: a wait completes with them instead
  // of asking again, and they stay open for answer_question or the Domo app. Losing this on reconnect only asks once more.
  const declined = new Set<string>();
  /** The open questions this request can put to the user as a form; none without form elicitation. */
  const toAsk = (t: TaskInspection, ctx: ServerContext) =>
    declaresFormElicitation(ctx) ? answerable(t).filter((d) => !declined.has(d.id)) : [];

  server.registerTool(
    "inspect_tasks",
    {
      description: "List Domo's teammates (names usable as dispatch_task's worker) and its tasks with status, summary, artifacts and open questions.",
      inputSchema: z.object({
        taskId: taskId.optional(),
        includeClosed: z.boolean().optional().describe("Also list completed, closed and dead tasks."),
      }),
    },
    ({ taskId: id, includeClosed }) =>
      guarded(async () => {
        if (id) return await domod.task(id);
        return await domod.tasks(includeClosed ?? false);
      }),
  );

  server.registerTool(
    "dispatch_task",
    {
      description:
        "Hand a piece of work to a Domo teammate. Describe the repository, paths and what to deliver in the instruction; " +
        "the teammate works in its own persistent workspace. Leave worker empty to take any free teammate.",
      inputSchema: z.object({
        title: z.string().min(1).describe("A short title for the task."),
        instruction: z.string().min(1).describe("What to do, where, and what to deliver."),
        worker: z.string().optional().describe("A teammate name from inspect_tasks."),
      }),
    },
    ({ title, instruction, worker }) => guarded(() => domod.dispatch({ title, instruction, ...(worker ? { worker } : {}) })),
  );

  server.registerTool(
    "append_task",
    {
      description:
        "Send a follow-up instruction or rework to a task, in the same session and workspace. Works on open tasks and resumes " +
        "in_review, completed and dead ones. interrupt: true stops the current run to take the new direction now.",
      inputSchema: z.object({
        taskId,
        instruction: z.string().min(1),
        interrupt: z.boolean().optional(),
      }),
    },
    ({ taskId: id, instruction, interrupt }) =>
      guarded(() => domod.append(id, { instruction, ...(interrupt !== undefined ? { interrupt } : {}) })),
  );

  server.registerTool(
    "wait_task",
    {
      description:
        "Wait until a task needs you: a teammate asks a question (awaiting_user), delivers (in_review), fails (dead), or is " +
        "closed or completed. Returns the task either way; outcome is timeout while it is still working, so call again to keep " +
        "waiting. stalled: true means the teammate stopped without delivering; Domo nudges it once on its own, and if that fails the wait " +
        "returns with needsFollowUp: true, so use append_task. " +
        "A client with MCP Tasks gets a task to poll instead, and timeoutSec does not apply.",
      inputSchema: z.object({
        taskId,
        timeoutSec: z.number().int().min(1).max(WAIT_MAX_SEC).optional().describe(`Seconds to wait; default ${WAIT_DEFAULT_SEC}.`),
      }),
    },
    async ({ taskId: id, timeoutSec }, ctx) => {
      if (!declaresTasks(ctx)) return guarded(() => waitTask(domod, id, timeoutSec ?? WAIT_DEFAULT_SEC, ctx.mcpReq.signal));
      let t: TaskInspection;
      try {
        t = await domod.task(id, ctx.mcpReq.signal);
      } catch (err) {
        return failed(err);
      }
      if (needsCaller(t) && toAsk(t, ctx).length === 0) return ok({ outcome: "settled", task: t });
      // A CreateTaskResult is not a CallToolResult; the SDK passes it through to the wire as it is.
      return waits.start(t) as unknown as ReturnType<typeof ok>;
    },
  );

  server.registerTool(
    "list_decisions",
    {
      description: "List teammates' open questions you can answer with answer_question.",
      inputSchema: z.object({}),
    },
    () =>
      guarded(async () => {
        const { tasks } = await domod.tasks();
        return {
          decisions: tasks.flatMap((t) =>
            t.openDecisions
              .filter((d) => d.chatSettles)
              .map((d) => ({ id: d.id, taskId: t.taskId, title: t.title, worker: t.worker, ...(d.question ? { question: d.question } : {}) })),
          ),
        };
      }),
  );

  server.registerTool(
    "answer_question",
    {
      description:
        "Answer a teammate's open question (from wait_task or list_decisions); the task resumes with your reply. " +
        "Approval cards cannot be answered here; the user handles those in the Domo app.",
      inputSchema: z.object({
        decisionId: z.string().min(1),
        text: z.string().min(1),
      }),
    },
    ({ decisionId, text }) => guarded(() => domod.answer(decisionId, { text })),
  );

  server.server.setRequestHandler("tasks/get", { params: z.object({ taskId: z.string() }) }, async ({ taskId: handle }, ctx) => {
    const t = await domod.task(domoTaskOf(handle), ctx.mcpReq.signal);
    return waits.state(handle, t, needsCaller(t), () => ok({ outcome: "settled", task: t }), toAsk(t, ctx));
  });
  // Answers go through the same gate as answer_question, and only for this task's open questions; anything else, an
  // Approval card's id included, is ignored as the Tasks extension asks for unknown keys.
  server.server.setRequestHandler(
    "tasks/update",
    { params: z.object({ taskId: z.string() }) },
    async ({ taskId: handle }, ctx) => {
      const t = await domod.task(domoTaskOf(handle), ctx.mcpReq.signal);
      const responses = (ctx.mcpReq.inputResponses ?? {}) as Record<string, { action?: string; content?: { answer?: unknown } }>;
      for (const d of answerable(t)) {
        const r = responses[d.id];
        if (!r) continue;
        const text = typeof r.content?.answer === "string" ? r.content.answer.trim() : "";
        if (r.action === "accept" && text) await domod.answer(d.id, { text });
        else declined.add(d.id);
      }
      return {};
    },
  );
  // Cancelling stops the wait only: the teammate keeps working, and only the user discards a task, in the Domo app. Its
  // open questions count as declined, so a client that cancels on a form (as headless ones do) is not asked again.
  server.server.setRequestHandler("tasks/cancel", { params: z.object({ taskId: z.string() }) }, async ({ taskId: handle }, ctx) => {
    const t = await domod.task(domoTaskOf(handle), ctx.mcpReq.signal);
    for (const d of answerable(t)) declined.add(d.id);
    waits.cancel(handle, t);
    return {};
  });
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  return server;
}

function domoTaskOf(handle: string): string {
  const id = taskOfHandle(handle);
  if (id === null) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `No task ${handle}.`);
  return id;
}

/**
 * Serves the MCP server on `transport` (stdio by default). The opening exchange picks the era per connection, so a
 * 2025-era client (an `initialize`) and a 2026-07-28 one (`server/discover`) both get the same tools.
 */
export function serveMcp(domod: DomodClient, transport?: Transport): StdioServerHandle {
  return serveStdio(() => mcpServer(domod), transport ? { transport } : {});
}
