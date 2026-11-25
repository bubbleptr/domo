import { randomBytes } from "node:crypto";
import type { ServerContext } from "@modelcontextprotocol/server";
import type { TaskInspection } from "../protocol.ts";

/**
 * The MCP Tasks extension (2026-07-28, `io.modelcontextprotocol/tasks`) on `wait_task`: instead of blocking up to
 * `WAIT_MAX_SEC`, the call returns a task the client polls with `tasks/get` until the Domo task needs it. The MCP task
 * is the wait, not the Domo task: it completes with exactly what `wait_task` would have returned, and cancelling it only
 * stops waiting. Each wait gets its own handle naming the Domo task, so a poll after a reconnect still finds it.
 */
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** How often the client should poll. Teammates work for minutes; a few seconds of lag costs nothing. */
export const POLL_INTERVAL_MS = 5_000;

const HANDLE = /^wait:(task:[0-9a-f]{8}):[0-9a-f]{8}$/;

const newHandle = (taskId: string) => `wait:${taskId}:${randomBytes(4).toString("hex")}`;

/** The Domo task id behind a wait handle, or null for anything else. */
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

/** Form elicitation: a bare `elicitation: {}` means form, and so does one that names `form`. */
export function declaresFormElicitation(ctx: ServerContext): boolean {
  const e = declared(ctx).elicitation;
  return e !== undefined && (Object.keys(e).length === 0 || e.form !== undefined);
}

/** The teammate questions the caller may answer: never a `chatSettles: false` card such as an Approval (I-PRM-2). */
export const answerable = (t: TaskInspection) => t.openDecisions.filter((d) => d.chatSettles);

const iso = (ms: number) => new Date(ms).toISOString();

function base(handle: string, t: TaskInspection) {
  return {
    taskId: handle,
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
  if (t.openDecisions.some((d) => d.chatSettles)) return `${t.worker} asked a question.`;
  if (t.openDecisions.length > 0) return "Waiting for the user to approve a step in the Domo app.";
  return `${t.worker} is working.`;
}

type Ended = ReturnType<typeof ended>;

function ended(handle: string, t: TaskInspection, end: { status: "completed"; result: Record<string, unknown> } | { status: "cancelled" }) {
  return { ...base(handle, t), lastUpdatedAt: new Date().toISOString(), ...end };
}

/** One form per open question, keyed by its decision id, with a single required `answer`. */
function questionInputs(t: TaskInspection, questions: TaskInspection["openDecisions"]) {
  return Object.fromEntries(
    questions.map((d) => [
      d.id,
      {
        method: "elicitation/create" as const,
        params: {
          mode: "form" as const,
          message: `${t.worker ?? "A teammate"} asks about "${t.title}": ${d.question ?? d.subject}`,
          requestedSchema: { type: "object", properties: { answer: { type: "string", title: "Answer" } }, required: ["answer"] },
        },
      },
    ]),
  );
}

/**
 * The waits this connection started. A wait that ended keeps its end, as terminal states must not change: rework after
 * a delivery starts a new wait rather than reviving this one. Only an ended wait is kept; after a reconnect a handle
 * nobody remembers is read afresh from the Domo task.
 */
export class Waits {
  private readonly ends = new Map<string, Ended>();

  /** The `tools/call` reply that starts a wait on a task that does not need the caller yet. */
  start(t: TaskInspection) {
    return { resultType: "task" as const, ...base(newHandle(t.taskId), t), status: "working" as const, statusMessage: statusMessage(t) };
  }

  /**
   * `tasks/get`: `input_required` while a teammate's question can go to the user (`ask` holds the questions to ask),
   * `completed` with `result` once the task needs the caller otherwise, `working` until then. `result` is the
   * `wait_task` tool result, built by the caller from the inspection.
   */
  state(handle: string, t: TaskInspection, settled: boolean, result: () => Record<string, unknown>, ask: TaskInspection["openDecisions"] = []) {
    const end = this.ends.get(handle);
    if (end) return end;
    if (ask.length > 0) return { ...base(handle, t), status: "input_required" as const, inputRequests: questionInputs(t, ask) };
    if (!settled) return { ...base(handle, t), status: "working" as const, statusMessage: statusMessage(t) };
    const done = ended(handle, t, { status: "completed", result: result() });
    this.ends.set(handle, done);
    return done;
  }

  /** `tasks/cancel`: the wait ends as cancelled unless it already ended; the Domo task is untouched. */
  cancel(handle: string, t: TaskInspection): void {
    if (!this.ends.has(handle)) this.ends.set(handle, ended(handle, t, { status: "cancelled" }));
  }
}
