import type { Event } from "@aoa-dev/sdk";
import { DOMO_INBOX, errorText, type Ctx } from "./context.ts";
import { AlreadyDecided, decisionKey, type DecisionAnswer, type DecisionCard, type DecisionHandler } from "../domain/decision.ts";
import type { Origin } from "../domain/task.ts";
import type { FeedItem } from "../protocol.ts";

const MAX_WAIT_MS = 8_000;
const FIRST_REPLY = "decision_first_reply";
type FirstReply = { runId: string; taskIds: (string | null)[]; messageId: string };
const taskOf = (e: Event) => (e.payload as { taskId?: string } | null)?.taskId ?? null;

type DecisionRequest = { card: DecisionCard; body: string; origin: Origin };
type Pending = { id: string; payload: string; event_id: string | null; message_id: string | null; due_at: number };

/**
 * Central registry and router for user decisions in the feed. Every ask (questions and any residual call decisions)
 * raises a `DecisionCard` and settles through `settle`.
 */
export class Decisions {
  private readonly byKind = new Map<string, DecisionHandler>();
  private readonly byId = new Map<string, DecisionHandler>();
  private readonly inFlight = new Set<string>();

  private cancelTimer: (() => void) | null = null;

  constructor(private readonly ctx: Pick<Ctx, "feed" | "router" | "store" | "kv" | "clock" | "log">) {}

  register(kind: string, handler: DecisionHandler): void {
    this.byKind.set(kind, handler);
  }

  raise({ card, body, origin, handler }: DecisionRequest & { handler?: DecisionHandler }): FeedItem | null {
    if (this.get(card.id)) return null;
    const matches = (taskId: string | null) => !card.taskId || !taskId || taskId === card.taskId;
    const reply = this.ctx.kv.get<FirstReply>(FIRST_REPLY);
    const { event, messageId } = this.ctx.store.tx((t) => {
      const event = t.listEvents(DOMO_INBOX, { status: "in_run" }).find((e) => matches(taskOf(e)))
        ?? t.listPending(DOMO_INBOX).find((e) => e.attempts === 0 && matches(taskOf(e)));
      if (event) return { event, messageId: event.run === reply?.runId ? reply.messageId : null };
      // The worker may have ended before Sync discovers the call, with its first notify still in the outbox.
      const waiting = reply && reply.taskIds.some(matches) && t.listUndelivered(DOMO_INBOX).some(({ msg }) => msg.id === reply.messageId);
      return { event, messageId: waiting ? reply.messageId : null };
    });
    const added = this.ctx.store.db.query(`
      INSERT OR IGNORE INTO domo_pending_decisions (id, payload, event_id, message_id, due_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(card.id, JSON.stringify({ card, body, origin }), event?.id ?? null, messageId, this.ctx.clock.now() + MAX_WAIT_MS);
    if (!added.changes) return null;
    if (handler) this.byId.set(card.id, handler);
    this.flush();
    return this.get(card.id);
  }

  /** Bind a turn's first notify to its waiting cards, including cards raised later in the same batch. */
  noteReply(events: Event[], messageId: string): void {
    const runId = events[0]?.run;
    if (!runId || this.ctx.kv.get<FirstReply>(FIRST_REPLY)?.runId === runId) return;
    this.ctx.store.db.transaction(() => {
      this.ctx.kv.set(FIRST_REPLY, { runId, taskIds: events.map(taskOf), messageId } satisfies FirstReply);
      const bind = this.ctx.store.db.query("UPDATE domo_pending_decisions SET message_id = ? WHERE event_id = ? AND message_id IS NULL");
      for (const e of events) bind.run(messageId, e.id);
    })();
  }

  stop(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  /** Drain the ready FIFO prefix and arm the deadline for the first card still waiting. */
  flush(): void {
    this.stop();
    // Re-read the head after publishing: a synchronous feed subscriber may cancel another card.
    for (;;) {
      const p = this.ctx.store.db.query<Pending, []>("SELECT * FROM domo_pending_decisions ORDER BY rowid LIMIT 1").get();
      if (!p) return;
      const remaining = p.due_at - this.ctx.clock.now();
      if (remaining > 0 && this.waiting(p)) {
        this.cancelTimer = this.ctx.clock.setTimer(remaining, () => this.flush());
        return;
      }
      const { card, body, origin }: DecisionRequest = JSON.parse(p.payload);
      const item = this.ctx.feed.add(decisionKey(card.id), "decision", body, { data: card, origin });
      this.ctx.store.db.query("DELETE FROM domo_pending_decisions WHERE id = ?").run(p.id);
      if (item) void this.ctx.router.card(item, origin).catch((err) => this.ctx.log(`decision ${p.id}: ${errorText(err)}`));
    }
  }

  private waiting({ message_id, event_id }: Pending): boolean {
    if (message_id) return !this.ctx.feed.byKey(`out:${message_id}`);
    if (!event_id) return false;
    const event = this.ctx.store.tx((t) => t.getEvent(event_id));
    return event?.status === "in_run" || (event?.status === "pending" && event.attempts === 0);
  }

  get(id: string): (FeedItem & { data: DecisionCard }) | null {
    const item = this.ctx.feed.byKey(decisionKey(id));
    if (!item || item.kind !== "decision" || !item.data) return null;
    return item as FeedItem & { data: DecisionCard };
  }

  open(filter?: { kind?: string; taskId?: string }): (FeedItem & { key: string; data: DecisionCard })[] {
    return this.ctx.feed.open("decision").filter((item): item is FeedItem & { key: string; data: DecisionCard } => {
      if (!item.data) return false;
      if (filter?.kind !== undefined && item.data.kind !== filter.kind) return false;
      if (filter?.taskId !== undefined && item.data.taskId !== filter.taskId) return false;
      return true;
    });
  }

  resolve(id: string): boolean {
    this.byId.delete(id);
    const staged = this.ctx.store.db.query("DELETE FROM domo_pending_decisions WHERE id = ?").run(id);
    return this.ctx.feed.resolve(decisionKey(id)) || staged.changes > 0;
  }

  resolveWhere(pred: (card: DecisionCard) => boolean): void {
    for (const p of this.ctx.store.db.query<Pick<Pending, "payload">, []>("SELECT payload FROM domo_pending_decisions").all()) {
      const { card }: DecisionRequest = JSON.parse(p.payload);
      if (pred(card)) this.resolve(card.id);
    }
    for (const item of this.open()) {
      if (pred(item.data)) this.resolve(item.data.id);
    }
  }

  async settle(id: string, answer: DecisionAnswer, o: { via: string; fromChat?: boolean }): Promise<unknown> {
    if (this.inFlight.has(id)) throw new AlreadyDecided(`Decision ${id} is already being settled.`);
    const item = this.get(id);
    if (!item) throw new Error(`No decision ${id}.`);
    if (item.resolved) throw new AlreadyDecided(`Decision ${id} is already settled.`);

    const card = item.data;
    if (o.fromChat && !card.chatSettles) {
      throw new Error(`Decision ${id} cannot be settled through chat; answer it on its card.`);
    }
    const offer = card.offers[answer.outcome];
    if (!offer) throw new Error(`Decision ${id} does not offer ${answer.outcome}.`);
    if (answer.outcome === "reply" && !card.offers.reply!.optional && answer.text.trim() === "") {
      throw new Error("reply text is required");
    }

    const handler = this.byId.get(id) ?? this.byKind.get(card.kind);
    const fn = handler?.[answer.outcome] as ((card: DecisionCard, a: { text?: string; via: string }) => Promise<unknown> | unknown) | undefined;
    if (!fn) throw new Error(`No handler for decision ${id} (${card.kind}).`);

    this.inFlight.add(id);
    try {
      const result = await fn(
        card,
        answer.outcome === "reply" ? { text: answer.text, via: o.via } : { ...(answer.text !== undefined ? { text: answer.text } : {}), via: o.via },
      );
      this.resolve(id);
      return result ?? { ok: true };
    } finally {
      this.inFlight.delete(id);
    }
  }
}
