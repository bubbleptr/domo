import type { Agent, Event, RunRecord } from "@aoa-dev/sdk";
import type { TaskRecord } from "../domain/task.ts";
import { deadAckKey, stallKey, type Ctx } from "./context.ts";

export const STALL_NUDGE_PREFIX = "stall-nudge:";

/** A run that was stopped on purpose (an interrupt, domod stopping) ends with one of these; it didn't fail. */
export const stoppedError = (error: string) => /^(interrupted|stopped):/.test(error);

export type IdleState =
  | { kind: "none" }
  | { kind: "retrying"; agent: Agent; thread: string }
  | {
      kind: "stalled";
      agent: Agent;
      thread: string;
      sessionId: string | null;
      lastRun: RunRecord | null;
      anchorEventId: string | null;
      canAutoNudge: boolean;
    };

type StallState = { turnKey: string; nudgedRunId?: string; escalated?: boolean };

function allDeadEvents(agent: Agent, thread: string, sessionId: string | null): Event[] {
  const bySession = sessionId !== null ? agent.read.events({ sessionId, status: "dead" }) : [];
  const seen = new Set(bySession.map((e) => e.id));
  const byThread = agent.read.events({ thread, status: "dead" }).filter((e) => !seen.has(e.id));
  return [...bySession, ...byThread];
}

/** Dead events on this task that have not yet been acknowledged by resuming the task via `append_task`. */
export function unackedDeadEvents(ctx: Ctx, agent: Agent, thread: string, sessionId: string | null, taskId: string): Event[] {
  const acked = new Set(ctx.kv.get<string[]>(deadAckKey(taskId)) ?? []);
  return allDeadEvents(agent, thread, sessionId).filter((e) => !acked.has(e.id));
}

/** Marks all currently dead events on `taskId` as acknowledged so resuming a dead task does not re-trigger `dead`. */
export function ackDeadEvents(ctx: Ctx, agent: Agent, thread: string, sessionId: string | null, taskId: string): void {
  const ids = allDeadEvents(agent, thread, sessionId).map((e) => e.id);
  if (ids.length > 0) ctx.kv.set(deadAckKey(taskId), ids);
}

/** True when any unacknowledged event on `sessionId` or `thread` reached `dead`. */
export function hasDeadEvent(ctx: Ctx, agent: Agent, thread: string, sessionId: string | null, taskId: string): boolean {
  return unackedDeadEvents(ctx, agent, thread, sessionId, taskId).length > 0;
}

/**
 * Classifies an open `active` task when it is not running or waiting on a user decision:
 * either waiting out an SDK failure retry delay (`retrying`), or stranded with no live/pending work (`stalled`).
 */
export function taskIdleState(ctx: Ctx, task: TaskRecord): IdleState {
  if (task.status !== "active" || task.worker === null) return { kind: "none" };
  const agent = ctx.coders.find((c) => c.name === task.worker);
  if (!agent) return { kind: "none" };

  const thread = task.id;
  const sessionId = agent.read.sessionFor(thread);
  const session = sessionId ? agent.read.session(sessionId) : null;
  if (session?.status === "paused" || session?.status === "closed") return { kind: "none" };
  if (sessionId !== null && agent.read.pending().some((p) => p.sessionId === sessionId)) return { kind: "none" };

  const bySession = sessionId ? agent.read.events({ sessionId }) : [];
  const seenIds = new Set(bySession.map((e) => e.id));
  const preSession = agent.read.events({ thread }).filter((e) => !seenIds.has(e.id));
  const events = [...preSession, ...bySession];
  if (events.length === 0) return { kind: "none" };

  const runs = sessionId ? agent.read.runs({ sessionId }) : [];
  if (runs.some((r) => r.endedAt === null) || events.some((e) => e.status === "in_run")) return { kind: "none" };

  const pending = events.filter((e) => e.status === "pending");
  if (pending.length > 0) {
    const now = ctx.clock.now();
    const lastEnded = runs.filter((r) => r.endedAt !== null).at(-1);
    const retrying = pending.some(
      (e) => e.attempts > 0 && (e.nextAttemptAt > now || (lastEnded?.error != null && !stoppedError(lastEnded.error))),
    );
    return retrying ? { kind: "retrying", agent, thread } : { kind: "none" };
  }

  if (hasDeadEvent(ctx, agent, thread, sessionId, task.id)) return { kind: "none" };

  const lastRun = runs.at(-1) ?? null;
  const lastEvent = events.at(-1) ?? null;
  const anchorEvent = events.findLast((e) => !e.dedupeKey.startsWith(STALL_NUDGE_PREFIX)) ?? null;
  const canAutoNudge =
    lastRun !== null &&
    lastRun.endedAt !== null &&
    lastRun.error === null &&
    lastRun.end?.kind === "silent" &&
    lastEvent !== null &&
    lastEvent.status === "done" &&
    anchorEvent !== null;

  return {
    kind: "stalled",
    agent,
    thread,
    sessionId,
    lastRun,
    anchorEventId: anchorEvent?.id ?? null,
    canAutoNudge,
  };
}

/** Builds a concrete continuation instruction for a stalled teammate run. */
export function buildContinuePrompt(agent: Agent, sessionId: string | null): string {
  if (!sessionId || agent.read.runs({ sessionId }).length === 0) {
    return (
      "Continue working on this task in your workspace and call submit_for_review with your summary and any artifacts " +
      "— or call ask_user if you need clarification."
    );
  }
  return (
    "Your previous run ended without calling submit_for_review or ask_user. " +
    "Finish this round in your workspace and call submit_for_review with your summary and any output artifacts — " +
    "or call ask_user if you need clarification or cannot proceed."
  );
}

/** True when the task is stalled on the same turn Domo already nudged and escalated: only the user can move it now. */
export function stallEscalated(ctx: Ctx, task: TaskRecord): boolean {
  const idle = taskIdleState(ctx, task);
  if (idle.kind !== "stalled" || !idle.anchorEventId) return false;
  const prev = ctx.kv.get<StallState>(stallKey(task.id));
  return prev?.escalated === true && prev.turnKey === `active:${idle.anchorEventId}`;
}

function escalateStall(ctx: Ctx, task: TaskRecord, turnKey: string, state: StallState): void {
  ctx.kv.set(stallKey(task.id), { ...state, escalated: true });
  ctx.router.notice(
    `stall:${task.id}:${turnKey}`,
    "Domo · task needs follow-up",
    `${task.title} paused without completing the task. Click Continue on Tasks or tell Domo what to do next.`,
    task.projectId,
  );
}

/**
 * Gives a silently stranded task at most one automatic nudge per latest non-nudge turn after `stallNudgeMs`.
 * If the nudged run also exits silently, escalates once to the user via notice without looping.
 */
export function reconcileStalled(ctx: Ctx): number | null {
  let earliestDue: number | null = null;
  const now = ctx.clock.now();
  for (const task of ctx.ledger.list()) {
    const idle = taskIdleState(ctx, task);
    if (idle.kind !== "stalled" || !idle.canAutoNudge || !idle.lastRun || !idle.anchorEventId) continue;

    const turnKey = `active:${idle.anchorEventId}`;
    const prev = ctx.kv.get<StallState>(stallKey(task.id));
    if (prev?.turnKey !== turnKey || !prev.nudgedRunId) {
      const due = idle.lastRun.endedAt! + ctx.stallNudgeMs;
      if (now < due) {
        earliestDue = earliestDue === null ? due : Math.min(earliestDue, due);
        continue;
      }
      const prompt = buildContinuePrompt(idle.agent, idle.sessionId);
      const dedupeKey = `${STALL_NUDGE_PREFIX}${task.id}:${turnKey}`;
      idle.agent.append({
        source: "agent_message",
        dedupeKey,
        thread: task.id,
        payload: { type: "instruction", text: prompt },
        trusted: true,
      });
      ctx.kv.set(stallKey(task.id), { turnKey, nudgedRunId: idle.lastRun.id });
      ctx.log(`stall-nudge (${task.id}): nudged ${idle.agent.name}`);
    } else if (!prev.escalated && idle.lastRun.id !== prev.nudgedRunId) {
      escalateStall(ctx, task, turnKey, prev);
    }
  }
  return earliestDue;
}
