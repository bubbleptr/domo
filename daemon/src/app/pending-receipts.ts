import type { DecisionCard } from "../domain/decision.ts";
import type { Origin, TaskId } from "../domain/task.ts";
import { errorText, type Ctx } from "./context.ts";

/** Maximum time a verified receipt waits for domo to speak before Sync raises it on its own. */
export const RECEIPT_FLUSH_TIMEOUT_MS = 8_000;

const PENDING_RECEIPT_PREFIX = "pending_receipt:";
const MSG_RECEIPTS_PREFIX = "msg_receipts:";

export const pendingReceiptKey = (taskId: string) => `${PENDING_RECEIPT_PREFIX}${taskId}`;
export const msgReceiptsKey = (msgDedupeKey: string) => `${MSG_RECEIPTS_PREFIX}${msgDedupeKey}`;

export type MsgReceiptLink = { taskId: string; reportKey: string };

export type PendingReceipt = {
  taskId: TaskId;
  reportKey: string;
  queuedAt: number;
  card: DecisionCard;
  body: string;
  origin: Origin;
};

/** Stages a verified receipt card in KV so it can be raised right after domo's report message. */
export function stagePendingReceipt(ctx: Ctx, pending: PendingReceipt): void {
  ctx.kv.set(pendingReceiptKey(pending.taskId), pending);
}

/** Removes any staged receipt for `taskId` (e.g. on rework, discard, merge, or replacement). */
export function clearPendingReceipt(ctx: Ctx, taskId: string): void {
  ctx.kv.delete(pendingReceiptKey(taskId));
}

/** Associates an outbound domo message key with the verified task reports in its triggering batch. */
export function linkMessageReceipts(ctx: Ctx, msgDedupeKey: string, links: MsgReceiptLink[]): void {
  if (links.length > 0) ctx.kv.set(msgReceiptsKey(msgDedupeKey), links);
}

function isCurrentPending(ctx: Ctx, pending: PendingReceipt): boolean {
  const task = ctx.ledger.get(pending.taskId);
  return (
    task !== null &&
    task.status === "ready_to_merge" &&
    pending.card.evidence.kind === "receipt" &&
    task.receipt?.commit === pending.card.evidence.receipt.commit
  );
}

/** Returns all currently valid staged receipt cards (so `list_decisions` sees them before delivery/timeout). */
export function listPendingReceipts(ctx: Ctx): DecisionCard[] {
  const cards: DecisionCard[] = [];
  for (const { key, value: p } of ctx.kv.prefix<PendingReceipt>(PENDING_RECEIPT_PREFIX)) {
    if (!isCurrentPending(ctx, p)) {
      ctx.kv.delete(key);
      continue;
    }
    cards.push(p.card);
  }
  return cards;
}

/** Finds a currently valid staged receipt by its `decisionId`. */
export function findPendingReceipt(ctx: Ctx, decisionId: string): PendingReceipt | null {
  for (const { key, value: p } of ctx.kv.prefix<PendingReceipt>(PENDING_RECEIPT_PREFIX)) {
    if (!isCurrentPending(ctx, p)) {
      ctx.kv.delete(key);
      continue;
    }
    if (p.card.id === decisionId) return p;
  }
  return null;
}

/**
 * Raises a staged receipt card if it is still current and matches `expectedReportKey` (when given).
 * Deletes the KV entry before awaiting so concurrent delivery/sync callers cannot raise it twice.
 */
export async function flushPendingReceipt(ctx: Ctx, taskId: string, expectedReportKey?: string): Promise<boolean> {
  const key = pendingReceiptKey(taskId);
  const pending = ctx.kv.get<PendingReceipt>(key);
  if (!pending) return false;
  if (expectedReportKey !== undefined && pending.reportKey !== expectedReportKey) return false;
  ctx.kv.delete(key);
  if (!isCurrentPending(ctx, pending)) return false;
  await ctx.decisions.raise({ card: pending.card, body: pending.body, origin: pending.origin });
  return true;
}

/**
 * Flushes any staged receipt cards linked to a domo message right after that message is delivered.
 * Isolates card-push failures per receipt so an adapter card error never causes the already-sent
 * message to be retried as failed.
 */
export async function flushReceiptsForMessage(ctx: Ctx, msgDedupeKey: string): Promise<void> {
  const key = msgReceiptsKey(msgDedupeKey);
  const links = ctx.kv.get<MsgReceiptLink[]>(key);
  if (!links) return;
  ctx.kv.delete(key);
  for (const { taskId, reportKey } of links) {
    try {
      await flushPendingReceipt(ctx, taskId, reportKey);
    } catch (err) {
      ctx.log(`flush receipt (${taskId}): ${errorText(err)}`);
    }
  }
}

/**
 * Fallback flush run by Sync: clears stale entries and raises receipts immediately if domo finished
 * silently/failed, or once `RECEIPT_FLUSH_TIMEOUT_MS` elapses. Returns the earliest next deadline, if any.
 */
export async function flushDuePendingReceipts(ctx: Ctx): Promise<number | null> {
  const entries = ctx.kv.prefix<PendingReceipt>(PENDING_RECEIPT_PREFIX);
  if (entries.length === 0) return null;

  const now = ctx.clock.now();
  const domoEvents = ctx.domo.read.events();
  const awaitingDelivery = new Set<string>();
  for (const m of ctx.domo.read.outbox()) {
    if (m.status !== "pending" && m.status !== "sending") continue;
    const links = ctx.kv.get<MsgReceiptLink[]>(msgReceiptsKey(m.dedupeKey));
    if (!links) continue;
    for (const link of links) awaitingDelivery.add(link.reportKey);
  }

  let nextDue: number | null = null;
  for (const { key, value: p } of entries) {
    if (!isCurrentPending(ctx, p)) {
      ctx.kv.delete(key);
      continue;
    }
    const dueAt = p.queuedAt + RECEIPT_FLUSH_TIMEOUT_MS;
    if (now >= dueAt) {
      try {
        await flushPendingReceipt(ctx, p.taskId, p.reportKey);
      } catch (err) {
        ctx.log(`flush receipt (${p.taskId}): ${errorText(err)}`);
      }
      continue;
    }
    const ev = domoEvents.find((e) => e.source === "agent_message" && e.dedupeKey === p.reportKey);
    const reportDoneOrFailed = !ev || ev.status === "done" || ev.status === "dead" || (ev.status === "pending" && ev.attempts > 0);
    if (reportDoneOrFailed && !awaitingDelivery.has(p.reportKey)) {
      try {
        await flushPendingReceipt(ctx, p.taskId, p.reportKey);
      } catch (err) {
        ctx.log(`flush receipt (${p.taskId}): ${errorText(err)}`);
      }
      continue;
    }
    nextDue = nextDue === null ? dueAt : Math.min(nextDue, dueAt);
  }
  return nextDue;
}
