import { AwaitingApproval } from "@aoa-dev/sdk";
import { requireActiveProject } from "../infra/tables.ts";
import { pauseKey } from "./task-budget.ts";
import { isOpen, type Origin, type TaskId, type TaskRecord, type TaskVia } from "../domain/task.ts";
import type { Forwarded } from "./attachments.ts";
import { closePendingKey, coderBusy, queuedEventsKey, resumedAtKey, stallKey, workerOf, type Ctx } from "./context.ts";
import { ackDeadEvents, buildContinuePrompt, stallEscalated, taskIdleState } from "./stall.ts";
import { elapsedTime, noticeTitle } from "./task-notice.ts";

type QueuedEvent = { dedupeKey: string; payload: Record<string, unknown> };

/** The task id for a dispatch, derived from the call so a re-executed call finds the task it made. */
export function dispatchId(sessionId: string, callId: string): TaskId {
  const h = new Bun.CryptoHasher("sha256").update(`${sessionId}:${callId}`).digest("hex");
  return `task:${h.slice(0, 8)}`;
}

function enqueueTaskEvent(ctx: Ctx, taskId: string, ev: QueuedEvent): void {
  const key = queuedEventsKey(taskId);
  const list = ctx.kv.get<QueuedEvent[]>(key) ?? [];
  if (list.some((x) => x.dedupeKey === ev.dedupeKey)) return;
  ctx.kv.set(key, [...list, ev]);
}

/**
 * Assigns oldest `queued` tasks to free teammates. A teammate with a run in flight or pending inbox events
 * stays reserved; tasks pinned to a specific `worker` wait for that teammate without blocking unpinned tasks
 * from taking other free teammates.
 */
export function scheduleQueued(ctx: Ctx): void {
  const queued = ctx.ledger.list().filter((t) => t.status === "queued");
  if (queued.length === 0) return;

  const activeNames = new Set(ctx.config.teammates.map((t) => t.name));
  const pool = ctx.coders.filter((c) => activeNames.has(c.name));
  if (pool.length === 0) return;

  const openLoad = new Map(pool.map((c) => [c.name, 0]));
  for (const t of ctx.ledger.list()) {
    if (t.worker !== null && openLoad.has(t.worker)) openLoad.set(t.worker, openLoad.get(t.worker)! + 1);
  }

  const free = pool
    .map((coder, index) => ({ coder, index }))
    .filter(({ coder }) => !coderBusy(coder))
    .sort((a, b) => openLoad.get(a.coder.name)! - openLoad.get(b.coder.name)! || a.index - b.index);

  for (const task of queued) {
    if (free.length === 0) break;
    const chosenIndex = task.worker !== null ? free.findIndex(({ coder }) => coder.name === task.worker) : 0;
    if (chosenIndex === -1) continue;
    const { coder } = free.splice(chosenIndex, 1)[0]!;
    const key = queuedEventsKey(task.id);
    const events = ctx.kv.get<QueuedEvent[]>(key) ?? [];
    ctx.ledger.update(task.id, { status: "active", worker: coder.name });
    for (const ev of events) {
      coder.append({
        source: "agent_message",
        dedupeKey: ev.dedupeKey,
        thread: task.id,
        payload: ev.payload,
        trusted: true,
      });
    }
    ctx.kv.delete(key);
  }
}

export function requireOpen(ctx: Ctx, taskId: string): TaskRecord {
  const task = ctx.ledger.get(taskId);
  if (!task) throw new Error(`No task ${taskId}.`);
  if (!isOpen(task)) throw new Error(`Task ${taskId} is ${task.status}; dispatch a new one instead.`);
  return task;
}

export function dispatch(
  ctx: Ctx,
  a: { id: TaskId; projectId?: string; title: string; instruction: string; worker?: string; attachments?: Forwarded[]; origin: Origin; via?: TaskVia },
): { taskId: TaskId; worker: string | null } {
  const requestedWorker = a.worker?.trim() || undefined;
  const existing = ctx.ledger.get(a.id);
  const project = !existing && a.projectId ? ctx.projectContext(a.projectId) : undefined;
  const instruction = existing ? ctx.ledger.projectInstruction(a.id) ?? a.instruction
    : project ? `${a.instruction}\n\n${project.text}` : a.instruction;
  const initialEvent: QueuedEvent = {
    dedupeKey: `dispatch:${a.id}`,
    payload: {
      type: "task",
      taskId: a.id,
      title: a.title,
      instruction,
      ...(a.attachments?.length ? { attachments: a.attachments } : {}),
    },
  };
  if (existing) {
    if (existing.projectId) requireActiveProject(ctx.store.db, existing.projectId);
    if (existing.status === "queued") {
      enqueueTaskEvent(ctx, a.id, initialEvent);
      scheduleQueued(ctx);
    } else if (existing.worker !== null) {
      workerOf(ctx, existing).append({
        source: "agent_message",
        dedupeKey: initialEvent.dedupeKey,
        thread: a.id,
        payload: initialEvent.payload,
        trusted: true,
      });
    }
    const latest = ctx.ledger.get(a.id)!;
    return { taskId: latest.id, worker: latest.worker };
  }
  const resolvedWorker = requestedWorker
    ? ctx.config.teammates.find((t) => t.name === requestedWorker) ??
      ctx.config.teammates.find((t) => t.name.toLowerCase() === requestedWorker.toLowerCase())
    : undefined;
  if (requestedWorker && !resolvedWorker) {
    throw new Error(`No teammate ${requestedWorker}; known: ${ctx.config.teammates.map((t) => t.name).join(", ") || "none"}.`);
  }
  const task = ctx.ledger.insert({
    id: a.id, projectId: a.projectId, constraintsStatus: project?.constraintsStatus, title: a.title,
    origin: a.origin, via: a.via ?? "domo", worker: resolvedWorker?.name ?? null, status: "queued",
  }, project ? instruction : undefined);
  enqueueTaskEvent(ctx, a.id, initialEvent);
  scheduleQueued(ctx);
  const assigned = ctx.ledger.get(task.id)!;
  const title = noticeTitle(assigned.title);
  const body = assigned.status === "active"
    ? `Dispatched · ${title} · ${assigned.worker}`
    : `Queued · ${title}${assigned.worker ? ` · waiting for ${assigned.worker}` : ""}`;
  ctx.feed.add(initialEvent.dedupeKey, "notice", body, { projectId: assigned.projectId });
  return { taskId: assigned.id, worker: assigned.worker };
}

function reopenTask(ctx: Ctx, taskId: string, status: "queued" | "active"): void {
  ctx.store.db.transaction(() => {
    const resumed = ctx.ledger.update(taskId, { status });
    ctx.kv.set(resumedAtKey(taskId), resumed.updatedAt);
    ctx.kv.delete(stallKey(taskId));
  })();
}

/**
 * Passes follow-up instructions to a task (queued, active, awaiting_user, or resumed from in_review/completed/dead).
 * Never appends as `user_message` so it cannot settle a deferred call. With `interrupt: true`, aborts any
 * in-flight run for that task so the next run picks up the new instruction right away.
 */
export async function appendTo(
  ctx: Ctx,
  a: { taskId: string; instruction: string; interrupt?: boolean; attachments?: Forwarded[]; key: string },
): Promise<{ queued: true; interrupted: boolean }> {
  let task = ctx.ledger.get(a.taskId);
  while (task?.status === "completed" && task.worker !== null) {
    const reclaiming = ctx.workspaceGc.yieldToWork(task.worker);
    if (!reclaiming) break;
    await reclaiming;
    task = ctx.ledger.get(a.taskId);
  }
  if (!task) throw new Error(`No task ${a.taskId}.`);
  if (task.projectId) requireActiveProject(ctx.store.db, task.projectId);
  if (task.status === "closed") throw new Error(`Task ${task.id} is closed; dispatch a new one instead.`);
  if (ctx.kv.get(pauseKey(task.id))) throw new Error(`Task ${task.id} reached its run limit; answer the budget card first.`);

  const payload = {
    type: "instruction",
    text: a.instruction,
    ...(a.attachments?.length ? { attachments: a.attachments } : {}),
  };

  if (task.status === "queued" || task.worker === null) {
    if (task.status === "in_review" || task.status === "completed" || task.status === "dead") {
      reopenTask(ctx, task.id, "queued");
    }
    enqueueTaskEvent(ctx, task.id, { dedupeKey: a.key, payload });
    scheduleQueued(ctx);
    return { queued: true, interrupted: false };
  }

  const coder = workerOf(ctx, task);
  if (task.status === "in_review" || task.status === "completed" || task.status === "dead") {
    if (task.status === "dead") {
      ackDeadEvents(ctx, coder, task.id, coder.read.sessionFor(task.id), task.id);
    }
    reopenTask(ctx, task.id, "active");
  }

  try {
    coder.append(
      {
        source: "agent_message",
        dedupeKey: a.key,
        thread: task.id,
        payload,
        trusted: true,
      },
      { refuseWhileAwaitingApproval: true },
    );
  } catch (err) {
    if (err instanceof AwaitingApproval) {
      throw new Error(`Task ${task.id} waits for the user's approval of a ${err.pending.tool} call; ask them to answer the card first.`);
    }
    throw err;
  }

  let interrupted = false;
  if (a.interrupt) {
    const sessionId = coder.read.sessionFor(task.id);
    if (sessionId !== null) interrupted = coder.abort(sessionId);
  }
  return { queued: true, interrupted };
}

export function inspect(ctx: Ctx, o: { taskId?: string; includeClosed?: boolean }) {
  const tasks = o.taskId ? [ctx.ledger.get(o.taskId)].filter((t) => t !== null) : ctx.ledger.list({ includeClosed: o.includeClosed ?? false });
  return tasks.map((t) => {
    const coder = t.worker === null ? undefined : ctx.coders.find((c) => c.name === t.worker);
    const sessionId = coder?.read.sessionFor(t.id) ?? null;
    const pending = coder?.read.pending().find((p) => p.sessionId === sessionId) ?? null;
    const runs = sessionId && coder ? coder.read.runs().filter((r) => r.sessionId === sessionId) : [];
    const last = runs.at(-1) ?? null;
    return {
      taskId: t.id,
      workItemId: t.workItemId,
      ...(t.projectId ? { projectId: t.projectId } : {}),
      title: t.title,
      status: t.status,
      worker: t.worker,
      summary: t.summary,
      artifacts: t.artifacts,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      runs: runs.length,
      running: coder?.read.events({ status: "in_run" }).some((e) => e.resume === sessionId) ?? false,
      waitingOn: pending ? { kind: pending.kind, tool: pending.tool } : null,
      openDecisions: ctx.decisions.open({ taskId: t.id }).map((d) => ({
        id: d.data.id,
        tag: d.data.tag,
        subject: d.data.subject,
        ...(d.data.tag === "Question" && d.data.evidence.kind === "generic" && d.data.evidence.summary ? { question: d.data.evidence.summary } : {}),
        offers: Object.keys(d.data.offers),
        chatSettles: d.data.chatSettles,
      })),
      stalled: taskIdleState(ctx, t).kind === "stalled",
      needsFollowUp: stallEscalated(ctx, t),
      lastRun: last ? { startedAt: last.startedAt, end: last.end, error: last.error } : null,
    };
  });
}

/** Closes the task's teammate session (preserving its workspace); if a run is in flight, marks pending retry. */
export async function closeTaskSessions(ctx: Ctx, task: TaskRecord): Promise<boolean> {
  const coder = task.worker === null ? undefined : ctx.coders.find((c) => c.name === task.worker);
  const sessionId = coder?.read.sessionFor(task.id) ?? task.sessionId;
  let busy = false;
  if (coder && sessionId !== null) {
    const session = coder.read.sessions().find((s) => s.id === sessionId);
    if (session && session.status !== "closed") {
      if ((await coder.closeSession(sessionId)) === "busy") busy = true;
    }
  }
  if (busy) ctx.kv.set(closePendingKey(task.id), true);
  else ctx.kv.delete(closePendingKey(task.id));
  return !busy;
}

/** Resumes a task stranded in `active` with no live run, pending batch, or open question. */
export async function continueTask(ctx: Ctx, taskId: string, instruction?: string): Promise<{ status: "active"; queued: true }> {
  const task = requireOpen(ctx, taskId);
  if (task.status !== "active") {
    throw new Error(`Task ${taskId} is ${task.status}; only paused active tasks can be continued.`);
  }
  const idle = taskIdleState(ctx, task);
  if (idle.kind !== "stalled") {
    throw new Error(`Task ${taskId} already has work running, queued, or waiting on a decision.`);
  }
  const custom = instruction?.trim();
  const text = custom || buildContinuePrompt(idle.agent, idle.sessionId);
  ctx.kv.delete(stallKey(task.id));
  await appendTo(ctx, {
    taskId: task.id,
    instruction: text,
    key: `continue:${task.id}:${crypto.randomUUID()}`,
  });
  return { status: "active", queued: true };
}

/**
 * Marks an `in_review` task as `completed` once the user accepts its delivered work. Preserves the
 * teammate session and persistent workspace so follow-up `append_task` requests can still resume it.
 */
export function completeTask(ctx: Ctx, taskId: string): { status: "completed" } {
  const worker = ctx.store.db.transaction(() => {
    const task = ctx.ledger.get(taskId);
    if (!task) throw new Error(`No task ${taskId}.`);
    if (task.status !== "in_review") {
      throw new Error(`Task ${taskId} is ${task.status}; only tasks in review can be completed.`);
    }
    const startedAt = ctx.kv.get<number>(resumedAtKey(task.id)) ?? task.createdAt;
    const done = ctx.ledger.update(task.id, { status: "completed" });
    ctx.kv.delete(resumedAtKey(task.id));
    ctx.kv.delete(stallKey(task.id));
    ctx.decisions.resolveWhere((c) => c.taskId === task.id);
    ctx.feed.add(`done:${task.id}:${crypto.randomUUID()}`, "notice", `Done · ${noticeTitle(task.title)} · ${elapsedTime(done.updatedAt - startedAt)}`, { projectId: task.projectId });
    return task.worker;
  })();
  ctx.workspaceGc.request(worker);
  return { status: "completed" };
}

/**
 * Stops and discards an open task: aborts any in-flight run, clears queued events, resolves open call
 * decisions for the task, closes its session, and preserves the teammate's persistent workspace.
 */
export async function discardTask(ctx: Ctx, taskId: string): Promise<{ status: "closed"; busy: boolean }> {
  const task = ctx.ledger.get(taskId);
  if (!task) throw new Error(`No task ${taskId}.`);
  if (task.projectId) requireActiveProject(ctx.store.db, task.projectId);
  if (task.status === "closed") throw new Error(`Task ${taskId} is already closed.`);
  ctx.ledger.update(task.id, { status: "closed" });
  ctx.kv.delete(pauseKey(task.id));
  ctx.kv.delete(queuedEventsKey(task.id));
  ctx.kv.delete(resumedAtKey(task.id));
  ctx.kv.delete(stallKey(task.id));
  ctx.decisions.resolveWhere((c) => c.taskId === task.id);

  const coder = task.worker === null ? undefined : ctx.coders.find((c) => c.name === task.worker);
  const sessionId = coder?.read.sessionFor(task.id) ?? task.sessionId;
  if (coder && sessionId !== null) coder.abort(sessionId);

  const done = await closeTaskSessions(ctx, ctx.ledger.get(task.id)!);
  ctx.feed.add(`finish:${task.id}`, "notice", `Discarded ${task.title}.`, { projectId: task.projectId });
  ctx.workspaceGc.request(task.worker);
  return { status: "closed", busy: !done };
}
