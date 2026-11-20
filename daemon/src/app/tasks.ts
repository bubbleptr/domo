import { AwaitingApproval, type Agent } from "@aoa-dev/sdk";
import { MERGE_METHODS, type MergeMethod } from "../config.ts";
import { branchOf, isOpen, type Origin, type TaskId, type TaskRecord } from "../domain/task.ts";
import { commitsAhead, fetchBase, landMerge, MergeConflict, mergesCleanly, pushBranch, repoBaseRef, revParse } from "../infra/git.ts";
import { formatPrBody } from "../infra/github.ts";
import {
  candidateKey,
  errorText,
  prWatchKey,
  queuedEventsKey,
  sessionTainted,
  stallKey,
  taskOfSession,
  verifyThread,
  workerOf,
  type Ctx,
} from "./context.ts";
import type { Forwarded } from "./attachments.ts";
import { clearPendingReceipt } from "./pending-receipts.ts";
import { buildContinuePrompt, taskIdleState } from "./stall.ts";

type QueuedEvent = { dedupeKey: string; payload: Record<string, unknown>; trusted: boolean };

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
 * Assigns oldest `queued` tasks to free teammates. A teammate with a run in flight, pending inbox events, or a
 * non-question approval still inside its sticky hold window stays reserved so quick approvals resume on the same task
 * without another task jumping ahead on that teammate. Tasks pinned to a specific `worker` wait for that teammate
 * without blocking unpinned tasks from taking other free teammates. Returns when the earliest approval hold expires
 * if queued tasks are still waiting.
 */
export function scheduleQueued(ctx: Ctx): number | null {
  const queued = ctx.ledger.list().filter((t) => t.status === "queued");
  if (queued.length === 0) return null;

  const activeNames = new Set(ctx.config.teammates.map((t) => t.name));
  const pool = ctx.coders.filter((c) => activeNames.has(c.name));
  if (pool.length === 0) return null;

  const now = ctx.clock.now();
  let earliestHoldDue: number | null = null;
  const openLoad = new Map(pool.map((c) => [c.name, 0]));
  for (const t of ctx.ledger.list()) {
    if (t.worker !== null && openLoad.has(t.worker)) openLoad.set(t.worker, openLoad.get(t.worker)! + 1);
  }

  const free = pool
    .map((coder, index) => ({ coder, index }))
    .filter(({ coder }) => {
      if (coder.read.events({ status: "in_run" }).length > 0) return false;
      if (coder.read.events({ status: "pending" }).length > 0) return false;
      for (const p of coder.read.pending()) {
        if (p.kind === "question") continue;
        const t = taskOfSession(ctx, coder, p.sessionId);
        if (!t || !isOpen(t)) continue;
        const due = p.requestedAt + ctx.approvalHoldMs;
        if (now < due) {
          earliestHoldDue = earliestHoldDue === null ? due : Math.min(earliestHoldDue, due);
          return false;
        }
      }
      return true;
    })
    .sort((a, b) => openLoad.get(a.coder.name)! - openLoad.get(b.coder.name)! || a.index - b.index);

  let remaining = 0;
  for (const task of queued) {
    if (free.length === 0) {
      remaining++;
      continue;
    }
    const chosenIndex = task.worker !== null ? free.findIndex(({ coder }) => coder.name === task.worker) : 0;
    if (chosenIndex === -1) {
      remaining++;
      continue;
    }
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
        trusted: ev.trusted,
      });
    }
    ctx.kv.delete(key);
  }

  return remaining > 0 ? earliestHoldDue : null;
}

export function requireOpen(ctx: Ctx, taskId: string): TaskRecord {
  const task = ctx.ledger.get(taskId);
  if (!task) throw new Error(`No task ${taskId}.`);
  if (!isOpen(task)) throw new Error(`Task ${taskId} is ${task.status}; dispatch a new one instead.`);
  return task;
}

export function dispatch(
  ctx: Ctx,
  a: { id: TaskId; repo: string; title: string; instruction: string; worker?: string; attachments?: Forwarded[]; origin: Origin; trusted: boolean },
): { taskId: TaskId; branch: string } {
  if (!ctx.config.repos[a.repo]) throw new Error(`No repo ${a.repo}; known: ${Object.keys(ctx.config.repos).join(", ") || "none"}.`);
  const requestedWorker = a.worker?.trim() || undefined;
  const initialEvent: QueuedEvent = {
    dedupeKey: `dispatch:${a.id}`,
    payload: { type: "task", taskId: a.id, repo: a.repo, title: a.title, instruction: a.instruction, ...(a.attachments?.length ? { attachments: a.attachments } : {}) },
    trusted: a.trusted,
  };
  const existing = ctx.ledger.get(a.id);
  if (existing) {
    if (existing.status === "queued") {
      enqueueTaskEvent(ctx, a.id, initialEvent);
      scheduleQueued(ctx);
    } else if (existing.worker !== null) {
      workerOf(ctx, existing).append({
        source: "agent_message",
        dedupeKey: initialEvent.dedupeKey,
        thread: a.id,
        payload: initialEvent.payload,
        trusted: a.trusted,
      });
    }
    return { taskId: existing.id, branch: existing.branch };
  }
  if (requestedWorker && !ctx.config.teammates.some((t) => t.name === requestedWorker)) {
    throw new Error(`No teammate ${requestedWorker}; known: ${ctx.config.teammates.map((t) => t.name).join(", ") || "none"}.`);
  }
  const task = ctx.ledger.insert({ id: a.id, repo: a.repo, title: a.title, origin: a.origin, worker: requestedWorker ?? null, trusted: a.trusted, branch: branchOf(a.id), status: "queued" });
  enqueueTaskEvent(ctx, a.id, initialEvent);
  scheduleQueued(ctx);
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
  const payload = { type: a.kind ?? "instruction", text: a.instruction, ...(a.attachments?.length ? { attachments: a.attachments } : {}) };
  if (task.status === "queued" || task.worker === null) {
    enqueueTaskEvent(ctx, task.id, { dedupeKey: a.key, payload, trusted: a.trusted });
    if (!a.trusted && task.trusted) ctx.ledger.update(task.id, { trusted: false });
    return { queued: true, interrupted: false };
  }
  const coder = workerOf(ctx, task);
  try {
    coder.append(
      {
        source: "agent_message",
        dedupeKey: a.key,
        thread: task.id,
        payload,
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
  // The verified commit (or PR under review) is no longer the latest instruction for this task.
  if (task.status === "ready_to_merge" || task.status === "verifying" || task.status === "in_review") {
    ctx.ledger.update(task.id, { status: "active" });
    clearPendingReceipt(ctx, task.id);
    ctx.decisions.resolveWhere((c) => c.kind === "receipt" && c.taskId === task.id);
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
      const coder = t.worker === null ? undefined : ctx.coders.find((c) => c.name === t.worker);
      const sessionId = coder?.read.sessionFor(t.id) ?? null;
      const pending = coder?.read.pending().find((p) => p.sessionId === sessionId) ?? null;
      const runs = sessionId && coder ? coder.read.runs().filter((r) => r.sessionId === sessionId) : [];
      const last = runs.at(-1) ?? null;
      const repo = ctx.config.repos[t.repo];
      let commits: number | null = null;
      if (repo && t.status !== "queued") commits = await commitsAhead(repo.path, await repoBaseRef(repo), t.branch).catch(() => null);
      return {
        taskId: t.id,
        repo: t.repo,
        title: t.title,
        status: t.status,
        worker: t.worker,
        branch: t.branch,
        prUrl: t.prUrl,
        commits,
        runs: runs.length,
        running: coder?.read.events({ status: "in_run" }).some((e) => e.resume === sessionId) ?? false,
        waitingOn: pending ? { kind: pending.kind, tool: pending.tool } : null,
        openDecisions: ctx.decisions.open({ taskId: t.id }).map((d) => ({
          id: d.data.id,
          tag: d.data.tag,
          subject: d.data.subject,
          offers: Object.keys(d.data.offers),
          chatSettles: d.data.chatSettles,
        })),
        stalled: taskIdleState(ctx, t).kind === "stalled",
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

/** Finalizes an `in_review` task once its PR has merged or closed on GitHub, closing sessions/worktrees and posting a notice. */
export async function closePrTask(ctx: Ctx, task: TaskRecord, status: "merged" | "closed", noticeKey: string, notice: string): Promise<boolean> {
  ctx.ledger.update(task.id, { status });
  clearPendingReceipt(ctx, task.id);
  ctx.decisions.resolveWhere((c) => c.kind === "receipt" && c.taskId === task.id);
  if (status === "closed") {
    for (const { agent, sessionId } of kitchenSessions(ctx, task)) agent.abort(sessionId);
  }
  const done = await closeTaskSessions(ctx, ctx.ledger.get(task.id)!);
  ctx.router.notice(noticeKey, status === "merged" ? "Domo · PR merged" : "Domo · PR closed", notice);
  return done;
}

export function pickMergeMethod(repo: string, allowed: readonly MergeMethod[] | undefined, configured?: MergeMethod): MergeMethod {
  if (configured && (!allowed || allowed.includes(configured))) return configured;
  if (!allowed?.length) throw new Error(`${repo}: 该仓库不允许任何合并方式 (allowed: []).`);
  if (configured) throw new Error(`${repo}: configured merge method ${configured} is disabled (allowed: ${allowed.join(", ")}).`);
  return MERGE_METHODS.find(method => allowed.includes(method))!;
}

/** Lands the open PR at the commit covered by the task's verified receipt. */
export async function mergePr(ctx: Ctx, taskId: string) {
  const task = requireOpen(ctx, taskId);
  const { prUrl, receipt } = task;
  if (task.status !== "in_review") throw new Error(`Task ${taskId} is ${task.status}; only in_review tasks can merge a PR.`);
  if (!prUrl) throw new Error(`Task ${taskId} has no PR URL.`);
  if (!/^https?:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+\/?$/.test(prUrl)) throw new Error(`Invalid PR URL for task ${taskId}.`);
  if (receipt?.verdict !== "verified") throw new Error(`Task ${taskId} has no verified receipt to merge.`);
  const repo = ctx.config.repos[task.repo]!;
  await fetchBase(repo.path, repo.base);
  const [tip, pr] = await Promise.all([revParse(repo.path, task.branch), ctx.github.viewPr(repo.path, prUrl)]);
  if (pr.state !== "OPEN") throw new Error(`PR ${prUrl} is ${pr.state}.`);
  if (tip !== receipt.commit || pr.headRefOid !== receipt.commit) {
    throw new Error(`Branch ${task.branch} or PR head differs from verified commit ${receipt.commit.slice(0, 8)}; verify again first.`);
  }
  const allowed = repo.mergeMethod ? undefined : await ctx.github.mergeMethods(repo.path).catch(err => {
    throw new Error(`${task.repo}: could not read allowed merge methods: ${errorText(err)}`);
  });
  const method = pickMergeMethod(task.repo, allowed, repo.mergeMethod);
  // PR feedback can send the task back to the coder while the fetch and view are in flight.
  const current = ctx.ledger.get(taskId);
  if (current?.status !== "in_review" || current.prUrl !== prUrl || current.receipt?.verdict !== "verified" || current.receipt.commit !== receipt.commit) {
    throw new Error(`Task ${taskId} changed while checking the PR; inspect the task again.`);
  }
  try {
    await ctx.github.mergePr({ repoPath: repo.path, prUrl, method, matchHeadCommit: receipt.commit });
  } catch (err) {
    // An explicit method skips discovery. On rejection, report GitHub's settings alongside its original error.
    const methods = allowed ?? await ctx.github.mergeMethods(repo.path).catch(() => undefined);
    throw new Error(`${task.repo}: ${method} (allowed: ${methods ? JSON.stringify(methods) : "unknown"}): ${errorText(err)}`);
  }
  const done = await closePrTask(ctx, task, "merged", `pr-merged:${task.id}`, `PR merged for ${task.title}.`);
  return { status: "merged", prUrl, ...(done ? {} : { closePending: true }) };
}

/**
 * Resumes a task stranded in `active` or `verifying` with no live run, pending batch, or open approval/question.
 */
export async function continueTask(
  ctx: Ctx,
  taskId: string,
  instruction?: string,
): Promise<{ status: "active" | "verifying"; queued: true }> {
  const task = requireOpen(ctx, taskId);
  if (task.status !== "active" && task.status !== "verifying") {
    throw new Error(`Task ${taskId} is ${task.status}; only paused active or verifying tasks can be continued.`);
  }
  const idle = taskIdleState(ctx, task);
  if (idle.kind !== "stalled") {
    throw new Error(`Task ${taskId} already has work running, queued, or waiting on a decision.`);
  }
  const custom = instruction?.trim();
  const text = custom || (await buildContinuePrompt(ctx, task, idle.stage, idle.sessionId));
  const fresh = ctx.ledger.get(taskId);
  if (!fresh || fresh.status !== idle.stage || taskIdleState(ctx, fresh).kind !== "stalled") {
    throw new Error(`Task ${taskId} changed state before continuing.`);
  }
  ctx.kv.delete(stallKey(task.id));
  if (idle.stage === "active") {
    const seen = ctx.kv.get<Record<string, unknown>>(prWatchKey(task.id));
    if (seen && "pending" in seen) {
      delete seen.pending;
      ctx.kv.set(prWatchKey(task.id), seen);
    }
    appendTo(ctx, {
      taskId: task.id,
      instruction: text,
      trusted: true,
      key: `continue:${task.id}:${crypto.randomUUID()}`,
      kind: "instruction",
    });
    return { status: "active", queued: true };
  }
  const commit = ctx.kv.get<string>(candidateKey(task.id));
  if (!commit) throw new Error(`Task ${taskId} has no candidate commit to verify.`);
  const coderSid = fresh.worker !== null ? workerOf(ctx, fresh).read.sessionFor(fresh.id) : null;
  const trusted =
    !(idle.sessionId && sessionTainted(ctx.verifier, idle.sessionId)) &&
    !(coderSid && sessionTainted(workerOf(ctx, fresh), coderSid)) &&
    fresh.trusted;
  ctx.verifier.append({
    source: "agent_message",
    dedupeKey: `continue-verify:${task.id}:${crypto.randomUUID()}`,
    thread: verifyThread(task.id),
    payload: { type: "verify", taskId: task.id, repo: task.repo, title: task.title, commit, summary: text },
    trusted,
  });
  return { status: "verifying", queued: true };
}

/**
 * Delivers a verified commit (merged locally via `landMerge` or pushed and opened as a GitHub PR), or discards the task.
 * Local merges and discards remove worktrees while keeping the branch; opening a PR leaves coder & worktree open until merge/close.
 */
export async function finish(
  ctx: Ctx,
  taskId: string,
  action: "merge" | "discard",
): Promise<{ status: string; merged?: string; prUrl?: string; note?: string; busy: boolean }> {
  const task = requireOpen(ctx, taskId);
  if (action === "merge") {
    const r = task.receipt;
    if (task.status !== "ready_to_merge" || !r || r.verdict !== "verified") throw new Error(`Task ${taskId} has no verified receipt to merge.`);
    const repo = ctx.config.repos[task.repo]!;
    const tip = await revParse(repo.path, task.branch);
    if (tip !== r.commit) throw new Error(`Branch ${task.branch} moved past the verified commit ${r.commit.slice(0, 8)}; verify again first.`);
    if (repo.delivery === "pr" || task.prUrl !== null) {
      await fetchBase(repo.path, repo.base);
      const remoteBase = await revParse(repo.path, `origin/${repo.base}`);
      if (!(await mergesCleanly(repo.path, remoteBase, r.commit))) {
        appendTo(ctx, {
          taskId: task.id,
          kind: "rework",
          trusted: task.trusted,
          key: `drift:${task.id}:${r.commit}:${remoteBase}`,
          instruction:
            `origin/${repo.base} has moved on, and your verified commit ${r.commit.slice(0, 8)} no longer merges into it cleanly. ` +
            `Run \`git fetch origin ${repo.base} && git rebase origin/${repo.base}\` in your worktree, resolve the conflicts, ` +
            "check the result, and submit_for_review again.",
        });
        const note = `${task.title} no longer merges cleanly into origin/${repo.base}; sent back to the coder to rebase.`;
        ctx.feed.add(`drift:${task.id}:${remoteBase}`, "notice", note);
        return { status: "active", note, busy: false };
      }
      await pushBranch(repo.path, task.branch, task.prUrl !== null);
      if (task.prUrl === null) {
        const prUrl = await ctx.github.createPr({
          repoPath: repo.path,
          base: repo.base,
          head: task.branch,
          title: task.title,
          body: formatPrBody(task, r),
        });
        ctx.ledger.update(task.id, { status: "in_review", prUrl });
        clearPendingReceipt(ctx, task.id);
        ctx.decisions.resolveWhere((c) => c.kind === "receipt" && c.taskId === task.id);
        ctx.deferPrPoll?.(task.id);
        const note = `Opened PR for ${task.title}: ${prUrl}`;
        ctx.feed.add(`finish:${task.id}:${r.commit}`, "notice", note);
        return { status: "in_review", prUrl, note, busy: false };
      }
      ctx.ledger.update(task.id, { status: "in_review" });
      clearPendingReceipt(ctx, task.id);
      ctx.decisions.resolveWhere((c) => c.kind === "receipt" && c.taskId === task.id);
      ctx.deferPrPoll?.(task.id);
      const note = `Pushed fix for ${task.title} to ${task.prUrl}.`;
      ctx.feed.add(`pr-push:${task.id}:${r.commit}`, "notice", note);
      return { status: "in_review", prUrl: task.prUrl, note, busy: false };
    }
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
    clearPendingReceipt(ctx, task.id);
    ctx.decisions.resolveWhere((c) => c.kind === "receipt" && c.taskId === task.id);
    const done = await closeTaskSessions(ctx, ctx.ledger.get(task.id)!);
    ctx.feed.add(`finish:${task.id}`, "notice", `Merged ${task.title} into ${repo.base} (${merged.slice(0, 8)}).`);
    return { status: "merged", merged, busy: !done };
  }
  ctx.ledger.update(task.id, { status: "closed" });
  ctx.kv.delete(queuedEventsKey(task.id));
  clearPendingReceipt(ctx, task.id);
  ctx.decisions.resolveWhere((c) => c.kind === "receipt" && c.taskId === task.id);
  // A run in flight stops now. Its events go back to the inbox, and the run they get finds the task closed (`whileOpen`).
  for (const { agent, sessionId } of kitchenSessions(ctx, task)) agent.abort(sessionId);
  const done = await closeTaskSessions(ctx, ctx.ledger.get(task.id)!);
  ctx.feed.add(`finish:${task.id}`, "notice", `Discarded ${task.title}; branch ${task.branch} is kept.`);
  return { status: "closed", busy: !done };
}
