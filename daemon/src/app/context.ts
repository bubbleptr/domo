import type { Agent, Clock, Event, Host, Memory } from "@aoa-dev/sdk";
import type { SqliteStore } from "@aoa-dev/sdk";
import type { DomoConfig } from "../config.ts";
import type { Origin, TaskRecord } from "../domain/task.ts";
import type { Feed } from "../infra/feed.ts";
import type { Uploads } from "../infra/uploads.ts";
import type { Kv, ScheduleLedger, TaskLedger } from "../infra/tables.ts";
import type { DesktopAdapter } from "../channels/desktop.ts";
import type { RouterChannel } from "../channels/router.ts";
import type { WorkspaceGc } from "./workspace-gc.ts";
import type { Decisions } from "./decisions.ts";
import type { Canvas } from "./canvas.ts";
import type { projectRegistry } from "./projects.ts";

/** What every part of domod shares. Agents are filled in once registered. */
export type Ctx = {
  host: Host;
  store: SqliteStore;
  clock: Clock;
  timeZone: string;
  config: DomoConfig;
  ledger: TaskLedger;
  workspaceGc: WorkspaceGc;
  schedules: ScheduleLedger;
  kv: Kv;
  feed: Feed;
  uploads: Uploads;
  desktop: DesktopAdapter;
  router: RouterChannel;
  decisions: Decisions;
  memory: Memory;
  log: (line: string) => void;
  /** How long a silent idle turn waits before receiving one bounded auto-nudge. */
  stallNudgeMs: number;
  domo: Agent;
  /** Bound by the front inbox, never inferred from the active window or mutable task ownership. */
  projectId?: string;
  projectContext: ReturnType<typeof projectRegistry>["context"];
  canvasFor(projectId?: string): Canvas;
  /** Configured kitchen teammates (`config.teammates`). */
  coders: Agent[];
};

export function coderBusy(coder: Agent) {
  return coder.read.events({ status: "in_run" }).length > 0 || coder.read.events({ status: "pending" }).length > 0;
}

export const DEFAULT_STALL_NUDGE_MS = 15_000;
export const DOMO_INBOX = "domo";

export const stallKey = (taskId: string) => `stall:${taskId}`;
export const resumedAtKey = (taskId: string) => `resumed_at:${taskId}`;
export const queuedEventsKey = (taskId: string) => `queued_events:${taskId}`;
export const closePendingKey = (taskId: string) => `close_pending:${taskId}`;
export const deadAckKey = (taskId: string) => `dead_ack:${taskId}`;

/** The events of the run in flight on `sessionId`: what triggered the call being executed. */
export function batchOf(agent: Agent, sessionId: string): Event[] {
  return agent.read.events({ status: "in_run" }).filter((e) => e.resume === sessionId);
}

/** A batch speaks for the user only if every event in it is trusted. */
export const batchTrusted = (batch: Event[]) => batch.length > 0 && batch.every((e) => e.trusted);

export function originOf(batch: Event[]): Origin | null {
  for (const e of [...batch].reverse()) {
    const o = (e.payload as { origin?: Origin } | null)?.origin;
    if (o && typeof o.channel === "string") return o;
  }
  return null;
}

export function workerOf(ctx: Ctx, task: TaskRecord): Agent {
  if (task.worker === null) throw new Error(`Task ${task.id} has no assigned teammate yet (status: ${task.status}).`);
  const a = ctx.coders.find((c) => c.name === task.worker);
  if (!a) throw new Error(`Task ${task.id} names teammate ${task.worker}, which is not running.`);
  return a;
}

/** The task a teammate session serves, from its first thread (`task:…`). */
export function taskOfSession(ctx: Ctx, agent: Agent, sessionId: string): TaskRecord | null {
  const thread = agent.read.threads(sessionId)[0];
  return thread ? ctx.ledger.get(thread) : null;
}

export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
