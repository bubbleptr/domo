import { AwaitingApproval, type Agent } from "@aoa-dev/sdk";
import { branchOf, isOpen, type Origin, type TaskId, type TaskRecord } from "../domain/task.ts";
import { commitsAhead, landMerge, MergeConflict, revParse } from "../infra/git.ts";
import { poolOf, verifyThread, workerOf, type Ctx } from "./context.ts";
import type { Forwarded } from "./attachments.ts";

/** The task id for a dispatch, derived from the call so a re-executed call finds the task it made. */
export function dispatchId(sessionId: string, callId: string): TaskId {
  const h = new Bun.CryptoHasher("sha256").update(`${sessionId}:${callId}`).digest("hex");
  return `task:${h.slice(0, 8)}`;
}

/** The coder of the current runtime's pool with the fewest open tasks; the other pool's tasks count for neither. */
function pickWorker(ctx: Ctx): string {
  const load = new Map(ctx.coders.filter((c) => poolOf(c.name) === ctx.config.coderRuntime).map((c) => [c.name, 0]));
  for (const t of ctx.ledger.list()) if (load.has(t.worker)) load.set(t.worker, load.get(t.worker)! + 1);
  return [...load.entries()].sort((a, b) => a[1] - b[1])[0]![0];
}

export function requireOpen(ctx: Ctx, taskId: string): TaskRecord {
  const task = ctx.ledger.get(taskId);
  if (!task) throw new Error(`No task ${taskId}.`);
  if (!isOpen(task)) throw new Error(`Task ${taskId} is ${task.status}; dispatch a new one instead.`);
  return task;
}

export function dispatch(
  ctx: Ctx,
  a: { id: TaskId; repo: string; title: string; instruction: string; attachments?: Forwarded[]; origin: Origin; trusted: boolean },
): { taskId: TaskId; branch: string } {
  if (!ctx.config.repos[a.repo]) throw new Error(`No repo ${a.repo}; known: ${Object.keys(ctx.config.repos).join(", ") || "none"}.`);
  const existing = ctx.ledger.get(a.id);
  const task =
    existing ??
    ctx.ledger.insert({ id: a.id, repo: a.repo, title: a.title, origin: a.origin, worker: pickWorker(ctx), trusted: a.trusted, branch: branchOf(a.id), status: "active" });
  workerOf(ctx, task).append({
    source: "agent_message",
    dedupeKey: `dispatch:${a.id}`,
    thread: a.id,
    payload: { type: "task", taskId: a.id, repo: a.repo, title: a.title, instruction: a.instruction, ...(a.attachments?.length ? { attachments: a.attachments } : {}) },
    trusted: a.trusted,
  });
  return { taskId: task.id, branch: task.branch };
}

/**
 * More words for a task's coder. Never as a `user_message`: the kernel would read it as the answer to an approval the
 * session waits on. With `interrupt`, the run in flight is aborted after the instruction is queued, so the next run
 * takes both.
 */
export function appendTo(
  ctx: Ctx,
  a: { taskId: string; instruction: string; interrupt?: boolean; attachments?: Forwarded[]; trusted: boolean; key: string; kind?: "instruction" | "rework" },
): { queued: true; interrupted: boolean } {
  const task = requireOpen(ctx, a.taskId);
  const coder = workerOf(ctx, task);
  try {
    coder.append(
      {
        source: "agent_message",
        dedupeKey: a.key,
        thread: task.id,
        payload: { type: a.kind ?? "instruction", text: a.instruction, ...(a.attachments?.length ? { attachments: a.attachments } : {}) },
        trusted: a.trusted,
      },
      { refuseWhileAwaitingApproval: true },
    );
  } catch (err) {
    if (err instanceof AwaitingApproval) {
      throw new Error(`Task ${task.id} waits for the user's approval of a ${err.pending.tool} call; ask them to answer the card first.`);
    }
    throw err;
  }
  // The verified commit is no longer what the task is about.
  if (task.status === "ready_to_merge" || task.status === "verifying") {
    ctx.ledger.update(task.id, { status: "active" });
    ctx.feed.resolveReceipts(task.id);
  }
  let interrupted = false;
  if (a.interrupt) {
    const sessionId = coder.read.sessionFor(task.id);
    if (sessionId !== null) interrupted = coder.abort(sessionId);
  }
  return { queued: true, interrupted };
}

export async function inspect(ctx: Ctx, o: { taskId?: string; includeClosed?: boolean }) {
  const tasks = o.taskId ? [ctx.ledger.get(o.taskId)].filter((t) => t !== null) : ctx.ledger.list({ includeClosed: o.includeClosed ?? false });
  return Promise.all(
    tasks.map(async (t) => {
      const coder = ctx.coders.find((c) => c.name === t.worker);
      const sessionId = coder?.read.sessionFor(t.id) ?? null;
      const pending = coder?.read.pending().find((p) => p.sessionId === sessionId) ?? null;
      const runs = sessionId && coder ? coder.read.runs().filter((r) => r.sessionId === sessionId) : [];
      const last = runs.at(-1) ?? null;
      const repo = ctx.config.repos[t.repo];
      let commits: number | null = null;
      if (repo) commits = await commitsAhead(repo.path, repo.base, t.branch).catch(() => null);
      return {
        taskId: t.id,
        repo: t.repo,
        title: t.title,
        status: t.status,
        branch: t.branch,
        commits,
        runs: runs.length,
        running: coder?.read.events({ status: "in_run" }).some((e) => e.resume === sessionId) ?? false,
        waitingOn: pending ? { kind: pending.kind, tool: pending.tool } : null,
        lastRun: last ? { startedAt: last.startedAt, end: last.end, error: last.error } : null,
        receipt: t.receipt ? { verdict: t.receipt.verdict, summary: t.receipt.summary, commit: t.receipt.commit } : null,
      };
    }),
  );
}

/** The task's kitchen sessions that exist: its coder's and the verifier's. */
function kitchenSessions(ctx: Ctx, task: TaskRecord): { agent: Agent; sessionId: string }[] {
  const coder = ctx.coders.find((c) => c.name === task.worker);
  const pairs = [
    [coder, task.id],
    [ctx.verifier, verifyThread(task.id)],
  ] as const;
  return pairs.flatMap(([agent, thread]) => {
    const sessionId = agent?.read.sessionFor(thread) ?? null;
    return agent && sessionId !== null ? [{ agent, sessionId }] : [];
  });
}

/** Closes the task's kitchen sessions; one in use is retried later by the sync pass (spec §4.4). */
export async function closeTaskSessions(ctx: Ctx, task: TaskRecord): Promise<boolean> {
  let busy = false;
  for (const { agent, sessionId } of kitchenSessions(ctx, task)) {
    const session = agent.read.sessions().find((s) => s.id === sessionId);
    if (!session || session.status === "closed") continue;
    if ((await agent.closeSession(sessionId)) === "busy") busy = true;
  }
  // Written only on change, so a pass that finds the run still busy writes nothing.
  if (task.closePending !== busy) ctx.ledger.update(task.id, { closePending: busy });
  return !busy;
}

/**
 * Merges the verified commit (not whatever the branch points to now) into the base without disturbing the user's
 * checkout (`landMerge`), or discards the task. Either way the worktrees go; the branch stays.
 */
export async function finish(ctx: Ctx, taskId: string, action: "merge" | "discard"): Promise<{ status: string; merged?: string; note?: string; busy: boolean }> {
  const task = requireOpen(ctx, taskId);
  if (action === "merge") {
    const r = task.receipt;
    if (task.status !== "ready_to_merge" || !r || r.verdict !== "verified") throw new Error(`Task ${taskId} has no verified receipt to merge.`);
    const repo = ctx.config.repos[task.repo]!;
    const tip = await revParse(repo.path, task.branch);
    if (tip !== r.commit) throw new Error(`Branch ${task.branch} moved past the verified commit ${r.commit.slice(0, 8)}; verify again first.`);
    let merged: string;
    try {
      merged = await landMerge(repo.path, repo.base, r.commit, `domo: ${task.title} (${task.id})`);
    } catch (err) {
      if (!(err instanceof MergeConflict)) throw err;
      // The base moved on since the receipt. Catching up is the coder's work, and a fresh receipt follows.
      appendTo(ctx, {
        taskId: task.id,
        kind: "rework",
        trusted: task.trusted,
        key: `drift:${task.id}:${r.commit}:${err.base}`,
        instruction:
          `${repo.base} has moved on, and your verified commit ${r.commit.slice(0, 8)} no longer merges into it cleanly. ` +
          `Rebase ${task.branch} onto the current ${repo.base} (git rebase ${repo.base} in your worktree), resolve the conflicts, ` +
          "check the result, and submit_for_review again.",
      });
      const note = `${task.title} no longer merges cleanly into ${repo.base}; sent back to the coder to rebase.`;
      ctx.feed.add(`drift:${task.id}:${err.base}`, "notice", note);
      return { status: "active", note, busy: false };
    }
    ctx.ledger.update(task.id, { status: "merged" });
    ctx.feed.resolveReceipts(task.id);
    const done = await closeTaskSessions(ctx, ctx.ledger.get(task.id)!);
    ctx.feed.add(`finish:${task.id}`, "notice", `Merged ${task.title} into ${repo.base} (${merged.slice(0, 8)}).`);
    return { status: "merged", merged, busy: !done };
  }
  ctx.ledger.update(task.id, { status: "closed" });
  ctx.feed.resolveReceipts(task.id);
  // A run in flight stops now. Its events go back to the inbox, and the run they get finds the task closed (`whileOpen`).
  for (const { agent, sessionId } of kitchenSessions(ctx, task)) agent.abort(sessionId);
  const done = await closeTaskSessions(ctx, ctx.ledger.get(task.id)!);
  ctx.feed.add(`finish:${task.id}`, "notice", `Discarded ${task.title}; branch ${task.branch} is kept.`);
  return { status: "closed", busy: !done };
}

/** A typed answer to a coder's question. Approvals are never answered this way (I-PRM-2). */
export function replyQuestion(ctx: Ctx, taskId: string, text: string, via: string) {
  const task = requireOpen(ctx, taskId);
  const coder = workerOf(ctx, task);
  const sessionId = coder.read.sessionFor(task.id);
  const pending = coder.read.pending().find((p) => p.sessionId === sessionId);
  if (!pending) throw new Error(`Task ${taskId} is not waiting on anything.`);
  if (pending.kind !== "question") throw new Error(`Task ${taskId} waits on a ${pending.kind} for ${pending.tool}; only the user can answer that, on its card.`);
  coder.answer(pending.callId, { verdict: "approve", text, via });
  return { answered: pending.callId };
}
