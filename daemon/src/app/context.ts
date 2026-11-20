import type { Agent, Clock, Event, Host, Memory, PolicyConfig } from "@aoa-dev/sdk";
import type { SqliteStore } from "@aoa-dev/sdk";
import type { DomoConfig } from "../config.ts";
import type { Origin, TaskRecord } from "../domain/task.ts";
import type { Feed } from "../infra/feed.ts";
import type { GitHubListPort, GitHubPrPort, GitHubReadPort } from "../infra/github.ts";
import type { Uploads } from "../infra/uploads.ts";
import type { Kv, ScheduleLedger, TaskLedger } from "../infra/tables.ts";
import type { DesktopAdapter } from "../channels/desktop.ts";
import type { RouterChannel } from "../channels/router.ts";
import type { Decisions } from "./decisions.ts";

/** What every part of domod shares. Agents are filled in once registered. */
export type Ctx = {
  host: Host;
  store: SqliteStore;
  clock: Clock;
  timeZone: string;
  config: DomoConfig;
  ledger: TaskLedger;
  schedules: ScheduleLedger;
  kv: Kv;
  feed: Feed;
  uploads: Uploads;
  github: GitHubPrPort;
  githubRead: GitHubReadPort;
  githubList: GitHubListPort;
  deferPrPoll?: (taskId: string) => void;
  desktop: DesktopAdapter;
  router: RouterChannel;
  decisions: Decisions;
  memory: Memory;
  log: (line: string) => void;
  /** How long a pending tool approval keeps a coder reserved before queued tasks may claim it. */
  approvalHoldMs: number;
  /** How long a silent idle turn waits before receiving one bounded auto-nudge. */
  stallNudgeMs: number;
  classify?: PolicyConfig["classify"];
  domo: Agent;
  /** Configured kitchen teammates (`config.teammates`). */
  coders: Agent[];
  verifier: Agent;
};

export const DEFAULT_APPROVAL_HOLD_MS = 2 * 60_000;
export const DEFAULT_STALL_NUDGE_MS = 15_000;
export const DOMO_INBOX = "domo";
export const VERIFIER_INBOX = "verifier";

export const verifyThread = (taskId: string) => `verify:${taskId}`;
export const candidateKey = (taskId: string) => `candidate:${taskId}`;
export const mergeKey = (taskId: string, commit: string) => `clean_merge:${taskId}:${commit}`;
export const prWatchKey = (taskId: string) => `pr_watch:${taskId}`;
export const stallKey = (taskId: string) => `stall:${taskId}`;
export const queuedEventsKey = (taskId: string) => `queued_events:${taskId}`;

/** The events of the run in flight on `sessionId`: what triggered the call being executed. */
export function batchOf(agent: Agent, sessionId: string): Event[] {
  return agent.read.events({ status: "in_run" }).filter((e) => e.resume === sessionId);
}

/** A batch speaks for the user only if every event in it does (spec §7.3: not the canvas's whole history). */
export const batchTrusted = (batch: Event[]) => batch.length > 0 && batch.every((e) => e.trusted);

export function originOf(batch: Event[]): Origin | null {
  for (const e of [...batch].reverse()) {
    const o = (e.payload as { origin?: Origin } | null)?.origin;
    if (o && typeof o.channel === "string") return o;
  }
  return null;
}

export const sessionTainted = (agent: Agent, sessionId: string) => agent.read.sessions().find((s) => s.id === sessionId)?.tainted ?? false;

export function workerOf(ctx: Ctx, task: TaskRecord): Agent {
  if (task.worker === null) throw new Error(`Task ${task.id} has no assigned coder yet (status: ${task.status}).`);
  const a = ctx.coders.find((c) => c.name === task.worker);
  if (!a) throw new Error(`Task ${task.id} names coder ${task.worker}, which is not running.`);
  return a;
}

/** The task a kitchen session serves, from its first thread (`task:…` or `verify:task:…`). */
export function taskOfSession(ctx: Ctx, agent: Agent, sessionId: string): TaskRecord | null {
  const thread = agent.read.threads(sessionId)[0];
  if (!thread) return null;
  const id = thread.startsWith("verify:") ? thread.slice("verify:".length) : thread;
  return ctx.ledger.get(id);
}

export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
