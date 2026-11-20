import type { Agent, RunRecord } from "@aoa-dev/sdk";
import type { TaskRecord } from "../domain/task.ts";
import { commitsAhead, head, isClean, repoBaseRef } from "../infra/git.ts";
import { candidateKey, prWatchKey, sessionTainted, stallKey, verifyThread, workerOf, type Ctx } from "./context.ts";

export const STALL_NUDGE_PREFIX = "stall-nudge:";

/** A run that was stopped on purpose (an interrupt, domod stopping) ends with one of these; it didn't fail. */
export const stoppedError = (error: string) => /^(interrupted|stopped):/.test(error);

export type IdleState =
  | { kind: "none" }
  | { kind: "retrying"; agent: Agent; thread: string }
  | {
      kind: "stalled";
      stage: "active" | "verifying";
      agent: Agent;
      thread: string;
      sessionId: string | null;
      lastRun: RunRecord | null;
      anchorEventId: string | null;
      canAutoNudge: boolean;
    };

type StallState = { turnKey: string; nudgedRunId?: string; escalated?: boolean };

/** True when any event on `sessionId` or `thread` reached `dead` (including `thread: null` approval answers). */
export function hasDeadEvent(agent: Agent, thread: string, sessionId: string | null): boolean {
  return (
    (sessionId !== null && agent.read.events({ sessionId, status: "dead" }).length > 0) ||
    agent.read.events({ thread, status: "dead" }).length > 0
  );
}

/**
 * Classifies an open `active` or `verifying` task when it is not running or waiting on a user decision:
 * either waiting out an SDK failure retry delay (`retrying`), or stranded with no live/pending work (`stalled`).
 */
export function taskIdleState(ctx: Ctx, task: TaskRecord): IdleState {
  if (task.status !== "active" && task.status !== "verifying") return { kind: "none" };
  let stage: "active" | "verifying";
  let agent: Agent | undefined;
  let thread: string;
  if (task.status === "active") {
    if (task.worker === null) return { kind: "none" };
    stage = "active";
    agent = ctx.coders.find((c) => c.name === task.worker);
    thread = task.id;
  } else {
    stage = "verifying";
    agent = ctx.verifier;
    thread = verifyThread(task.id);
  }
  if (!agent) return { kind: "none" };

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

  if (hasDeadEvent(agent, thread, sessionId)) {
    return { kind: "none" };
  }

  const lastRun = runs.at(-1) ?? null;
  const lastEvent = events.at(-1) ?? null;
  const anchorEvent = events.findLast((e) => !e.dedupeKey.startsWith(STALL_NUDGE_PREFIX)) ?? null;
  const pendingPrRework = stage === "active" && task.prUrl !== null && ctx.kv.get<{ pending?: unknown }>(prWatchKey(task.id))?.pending !== undefined;
  const canAutoNudge =
    !pendingPrRework &&
    lastRun !== null &&
    lastRun.endedAt !== null &&
    lastRun.error === null &&
    lastRun.end?.kind === "silent" &&
    lastEvent !== null &&
    lastEvent.status === "done" &&
    anchorEvent !== null;

  return {
    kind: "stalled",
    stage,
    agent,
    thread,
    sessionId,
    lastRun,
    anchorEventId: anchorEvent?.id ?? null,
    canAutoNudge,
  };
}

/** Builds a concrete continuation instruction based on the task's current stage and worktree state. */
export async function buildContinuePrompt(
  ctx: Ctx,
  task: TaskRecord,
  stage: "active" | "verifying",
  sessionId: string | null,
): Promise<string> {
  if (stage === "verifying") {
    return (
      "Your previous verification run ended without calling issue_receipt. " +
      "Finish checking the candidate commit (run_checks and check_command if needed) and call issue_receipt with 'verified' or 'rejected'."
    );
  }
  const coder = workerOf(ctx, task);
  if (!sessionId || coder.read.runs({ sessionId }).length === 0) {
    return (
      "Continue working on this task: inspect the repository, implement the requested changes, commit with the commit tool, " +
      "run run_repo_checks, and call submit_for_review — or call ask_user if you need clarification."
    );
  }
  const workdir = coder.read.session(sessionId)?.workdir ?? null;
  const repo = ctx.config.repos[task.repo];
  if (workdir && repo) {
    const clean = await isClean(workdir).catch(() => true);
    if (!clean) {
      return (
        "Your previous run ended without submitting the task. You have uncommitted changes in the worktree — " +
        "finish them, commit with the commit tool, run run_repo_checks, and call submit_for_review. " +
        "If you cannot proceed without the user, call ask_user."
      );
    }
    const ahead = await repoBaseRef(repo)
      .then((baseRef) => commitsAhead(workdir, baseRef))
      .catch(() => 0);
    const tip = await head(workdir).catch(() => null);
    if (ahead > 0 && (!task.prUrl || tip !== task.receipt?.commit)) {
      return (
        "Your previous run ended without submitting the task. You have committed changes on the branch — " +
        "run run_repo_checks and call submit_for_review to send them to the verifier. " +
        "If you cannot proceed without the user, call ask_user."
      );
    }
  }
  return (
    "Your previous run ended without calling submit_for_review or ask_user. " +
    "Finish the task, commit your changes, run run_repo_checks, and call submit_for_review — " +
    "or call ask_user if you need clarification or cannot proceed."
  );
}

function escalateStall(ctx: Ctx, task: TaskRecord, stage: "active" | "verifying", turnKey: string, state: StallState): void {
  ctx.kv.set(stallKey(task.id), { ...state, escalated: true });
  const body =
    stage === "verifying"
      ? `${task.title} paused during verification without issuing a receipt. Click Continue on Tasks or tell Domo what to do next.`
      : `${task.title} paused without submitting for review. Click Continue on Tasks or tell Domo what to do next.`;
  ctx.router.notice(`stall:${task.id}:${turnKey}`, "Domo · task needs follow-up", body);
}

/**
 * Gives a silently stranded task at most one automatic nudge per latest non-nudge turn after `stallNudgeMs`.
 * If the nudged run also exits silently, escalates once to the user via notice without looping.
 */
export async function reconcileStalled(ctx: Ctx): Promise<number | null> {
  let earliestDue: number | null = null;
  const now = ctx.clock.now();
  for (const task of ctx.ledger.list()) {
    const idle = taskIdleState(ctx, task);
    if (idle.kind !== "stalled" || !idle.canAutoNudge || !idle.lastRun || !idle.anchorEventId) continue;

    const turnKey = `${idle.stage}:${idle.anchorEventId}`;
    const prev = ctx.kv.get<StallState>(stallKey(task.id));
    if (prev?.turnKey !== turnKey || !prev.nudgedRunId) {
      const due = idle.lastRun.endedAt! + ctx.stallNudgeMs;
      if (now < due) {
        earliestDue = earliestDue === null ? due : Math.min(earliestDue, due);
        continue;
      }
      if (idle.stage === "verifying" && !ctx.kv.get<string>(candidateKey(task.id))) {
        escalateStall(ctx, task, idle.stage, turnKey, { turnKey, nudgedRunId: idle.lastRun.id });
        continue;
      }
      const prompt = await buildContinuePrompt(ctx, task, idle.stage, idle.sessionId);
      // Re-check live state after inspecting git in case discard, append, or PR watch moved the task meanwhile.
      const fresh = ctx.ledger.get(task.id);
      if (!fresh || fresh.status !== idle.stage) continue;
      const freshIdle = taskIdleState(ctx, fresh);
      if (
        freshIdle.kind !== "stalled" ||
        !freshIdle.canAutoNudge ||
        freshIdle.anchorEventId !== idle.anchorEventId ||
        freshIdle.lastRun?.id !== idle.lastRun.id
      ) {
        continue;
      }

      const dedupeKey = `${STALL_NUDGE_PREFIX}${task.id}:${turnKey}`;
      if (freshIdle.stage === "active") {
        // Domo's fixed host reminder contains zero external text; session.tainted and task.trusted keep any taint intact.
        freshIdle.agent.append({
          source: "agent_message",
          dedupeKey,
          thread: task.id,
          payload: { type: "instruction", text: prompt },
          trusted: true,
        });
      } else {
        const commit = ctx.kv.get<string>(candidateKey(task.id));
        if (!commit) continue;
        const trusted = !(freshIdle.sessionId && sessionTainted(ctx.verifier, freshIdle.sessionId)) && fresh.trusted;
        ctx.verifier.append({
          source: "agent_message",
          dedupeKey,
          thread: verifyThread(task.id),
          payload: { type: "verify_nudge", taskId: task.id, commit, text: prompt },
          trusted,
        });
      }
      ctx.kv.set(stallKey(task.id), { turnKey, nudgedRunId: idle.lastRun.id });
      ctx.log(`stall-nudge (${task.id}, ${freshIdle.stage}): nudged ${freshIdle.agent.name}`);
    } else if (!prev.escalated && idle.lastRun.id !== prev.nudgedRunId) {
      escalateStall(ctx, task, idle.stage, turnKey, prev);
    }
  }
  return earliestDue;
}
