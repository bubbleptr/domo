import type { ServerContext } from "@modelcontextprotocol/server";
import type { TaskInspection } from "../protocol.ts";

/**
 * The MCP Tasks extension (2026-07-28, `io.modelcontextprotocol/tasks`) on `wait_task`: instead of blocking up to
 * `WAIT_MAX_SEC`, the call returns a task the client polls with `tasks/get` until the Domo task needs it. The MCP task
 * is the wait, not the Domo task: it completes with exactly what `wait_task` would have returned, cancelling it only
 * stops waiting, and the handle is derived from the Domo id so no state outlives a request.
 */
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** How often the client should poll. Teammates work for minutes; a few seconds of lag costs nothing. */
export const POLL_INTERVAL_MS = 5_000;

const HANDLE = /^wait:(task:[0-9a-f]{8})$/;

export const waitHandle = (taskId: string) => `wait:${taskId}`;

/** The Domo task id behind a handle from `waitHandle`, or null for anything else. */
export function taskOfHandle(handle: string): string | null {
  return HANDLE.exec(handle)?.[1] ?? null;
}

type ClientCapabilities = { extensions?: Record<string, unknown>; elicitation?: Record<string, unknown> };

/** The capabilities this request declares; a 2025-era request has no envelope and declares none. */
function declared(ctx: ServerContext): ClientCapabilities {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  return (envelope?.["io.modelcontextprotocol/clientCapabilities"] as ClientCapabilities | undefined) ?? {};
}

export const declaresTasks = (ctx: ServerContext) => declared(ctx).extensions?.[TASKS_EXTENSION] !== undefined;

const iso = (ms: number) => new Date(ms).toISOString();

function base(t: TaskInspection) {
  return {
    taskId: waitHandle(t.taskId),
    createdAt: iso(t.createdAt),
    lastUpdatedAt: iso(t.updatedAt),
    // A Domo task never expires: it persists until the user closes it, and so can its wait.
    ttlMs: null,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
}

function statusMessage(t: TaskInspection): string {
  if (t.status === "queued") return "Queued for a free teammate.";
  if (t.stalled) return `${t.worker} stopped without delivering; Domo nudges it once on its own.`;
  if (t.openDecisions.length > 0) return "Waiting for the user to approve a step in the Domo app.";
  return `${t.worker} is working.`;
}

/** The `tools/call` reply that starts the wait on a task that does not need the caller yet. */
export function createdTask(t: TaskInspection) {
  return { resultType: "task" as const, ...base(t), status: "working" as const, statusMessage: statusMessage(t) };
}

/**
 * `tasks/get` for a wait: `completed` with `result` once the task needs the caller, `working` until then.
 * `result` is the `wait_task` tool result, built by the caller from the inspection.
 */
export function waitState(t: TaskInspection, settled: boolean, result: () => Record<string, unknown>) {
  if (settled) return { ...base(t), status: "completed" as const, result: result() };
  return { ...base(t), status: "working" as const, statusMessage: statusMessage(t) };
}
