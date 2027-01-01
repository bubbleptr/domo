import type { Event, RunInput } from "@aoa-dev/sdk";
import { errorText, type Ctx } from "./context.ts";
import { AlreadyDecided, decisionKey, type DecisionAnswer, type DecisionCard, type DecisionHandler } from "../domain/decision.ts";
import type { Origin } from "../domain/task.ts";
import type { FeedItem } from "../protocol.ts";

const START_WAIT_MS = 8_000;
const DELIVERY_WAIT_MS = 8_000;
const FIRST_REPLY = "decision_first_reply";
type FrontRun = { runId: string; taskIds: Set<string>; reply: FirstReply | null };
type FirstReply = { runId: string; taskIds: (string | null)[]; messageId: string; dueAt?: number };
const taskOf = (e: Event) => (e.payload as { taskId?: string } | null)?.taskId ?? null;

type DecisionRequest = { card: DecisionCard; body: string; origin: Origin; projectId?: string };
type Stage =
  | { phase: "queued"; wait_for: string; due_at: number }   // inbox event
  | { phase: "active"; wait_for: string; due_at: null }     // run attempt
  | { phase: "delivery"; wait_for: string; due_at: number } // outbox message
  | { phase: "ready"; wait_for: null; due_at: null };
type Pending = Stage & { id: string; payload: string };
const READY = { phase: "ready", wait_for: null, due_at: null } as const;

/**
 * Central registry and router for user decisions in the feed. Every ask (questions and any residual call decisions)
 * raises a `DecisionCard` and settles through `settle`.
 */
export class Decisions {
  private readonly byKind = new Map<string, DecisionHandler>();
  private readonly byId = new Map<string, DecisionHandler>();
  private readonly inFlight = new Set<string>();

  private readonly inheritedClaims = new Set<string | null>();
  private readonly inboxes: string[] = [];
  private readonly live = new Map<string, FrontRun>();
  private deliveringBubble = false;
  private flushing = false;
  private rescan = false;
  private cancelTimer: (() => void) | null = null;

  constructor(private readonly ctx: Pick<Ctx, "feed" | "router" | "store" | "ledger" | "kv" | "clock" | "log">) {}

  watchInbox(inbox: string): void {
    this.inboxes.push(inbox);
    // A claim already on disk when the daemon opens the store belongs to an earlier process.
    for (const e of this.ctx.store.tx(t => t.listEvents(inbox, { status: "in_run" }))) this.inheritedClaims.add(e.run);
  }

  register(kind: string, handler: DecisionHandler): void {
    this.byKind.set(kind, handler);
  }

  raise({ card, body, origin, projectId, handler, runId }: DecisionRequest & { handler?: DecisionHandler; runId?: string }): FeedItem | null {
    if (this.get(card.id)) return null;
    const stage = this.stageFor(card, runId);
    const added = this.ctx.store.db.query(`
      INSERT INTO domo_pending_decisions (id, payload, phase, wait_for, due_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
    `).run(card.id, JSON.stringify({ card, body, origin, projectId }), stage.phase, stage.wait_for, stage.due_at);
    if (!added.changes) return null;
    if (handler) this.byId.set(card.id, handler);
    this.flush();
    return this.get(card.id);
  }

  /** Older databases stored just the most recent reply under this key. */
  private firstReplies(): FirstReply[] {
    const value = this.ctx.kv.get<FirstReply | FirstReply[]>(FIRST_REPLY);
    return Array.isArray(value) ? value : value ? [value] : [];
  }

  private stageFor(card: DecisionCard, runId?: string): Stage {
    const delivery = (r: FirstReply): Stage => ({
      phase: "delivery", wait_for: r.messageId, due_at: r.dueAt ?? this.ctx.clock.now() + DELIVERY_WAIT_MS,
    });
    const live = runId ? this.live.get(runId) : [...this.live.values()].find(r => !card.taskId || r.taskIds.has(card.taskId));
    if (live) {
      return live.reply ? delivery(live.reply) : { phase: "active", wait_for: live.runId, due_at: null };
    }
    return this.ctx.store.tx((t) => {
      if (!runId) {
        const matches = (e: Event) => !card.taskId || card.taskId === taskOf(e);
        // The SDK can claim the batch before calling the runtime (e.g. while preparing its session).
        const event = this.inboxes.flatMap(id => t.listEvents(id, { status: "in_run" })).find(e => !this.inheritedClaims.has(e.run) && matches(e))
          ?? this.inboxes.flatMap(id => t.listPending(id)).find(e => e.attempts === 0 && matches(e));
        if (event) return { phase: "queued", wait_for: event.id, due_at: this.ctx.clock.now() + START_WAIT_MS };
      }
      // Sync may discover a teammate call after another turn has already enqueued its own reply.
      const undelivered = new Set(this.inboxes.flatMap(id => t.listUndelivered(id)).map(({ msg }) => msg.id));
      const reply = this.firstReplies().findLast((r) => undelivered.has(r.messageId) &&
        (runId ? r.runId === runId : !card.taskId || r.taskIds.includes(card.taskId)));
      return reply ? delivery(reply) : READY;
    });
  }

  runStarted({ runId, events }: Pick<RunInput, "runId" | "events">): void {
    this.live.set(runId, { runId, taskIds: new Set(events.map(taskOf).filter((id) => id !== null)), reply: null });
    const bind = this.ctx.store.db.query(`UPDATE domo_pending_decisions SET phase = 'active', wait_for = ?, due_at = NULL
      WHERE phase = 'queued' AND wait_for = ? AND due_at > ?`);
    this.ctx.store.db.transaction(() => {
      const now = this.ctx.clock.now();
      for (const event of events) bind.run(runId, event.id, now);
    })();
    this.flush();
  }

  runEnded(runId: string): void {
    this.live.delete(runId);
    this.flush();
  }

  /** A front turn can dispatch or resume a task absent from its triggering inbox batch. */
  noteTask(runId: string | undefined, taskId: string): void {
    const live = runId && this.live.get(runId);
    if (!live || live.taskIds.has(taskId)) return;
    live.taskIds.add(taskId);
    const reply = live.reply;
    if (reply) {
      reply.taskIds = [...live.taskIds];
      this.ctx.kv.set(FIRST_REPLY, this.firstReplies().map((r) => r.runId === runId ? reply : r));
    }
  }

  noteReply(runId: string | undefined, messageId: string): void {
    const live = runId && this.live.get(runId);
    if (!live || live.reply) return;
    const reply = { runId: live.runId, taskIds: [...live.taskIds], messageId, dueAt: this.ctx.clock.now() + DELIVERY_WAIT_MS } satisfies FirstReply;
    this.ctx.store.db.transaction(() => {
      const outstanding = this.firstReplies().filter((r) =>
        r.dueAt !== undefined && r.dueAt > this.ctx.clock.now() && !this.ctx.feed.byKey(`out:${r.messageId}`));
      this.ctx.kv.set(FIRST_REPLY, [...outstanding, reply]);
      this.ctx.store.db.query(`UPDATE domo_pending_decisions SET phase = 'delivery', wait_for = ?, due_at = ?
        WHERE phase = 'active' AND wait_for = ?`).run(messageId, reply.dueAt, runId);
    })();
    live.reply = reply;
    this.flush();
  }

  stop(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  /** Finish broadcasting the bubble to every subscriber before any nested raise can publish a card. */
  bubblePublished(): void {
    if (this.deliveringBubble) return;
    this.deliveringBubble = true;
    queueMicrotask(() => {
      this.deliveringBubble = false;
      this.flush();
    });
  }

  flush(): void {
    if (this.deliveringBubble) return;
    if (this.flushing) {
      this.rescan = true;
      return;
    }
    this.stop();
    this.flushing = true;
    try {
      let next: number;
      do {
        this.rescan = false;
        next = this.publishReady();
      } while (this.rescan);
      if (Number.isFinite(next)) {
        this.cancelTimer = this.ctx.clock.setTimer(Math.max(0, next - this.ctx.clock.now()), () => this.flush());
      }
    } finally {
      this.flushing = false;
    }
  }

  private publishReady(): number {
    const pending = this.ctx.store.db.query<Pending, []>("SELECT * FROM domo_pending_decisions ORDER BY rowid").all();
    const waiting = new Set<string>();
    let next = Infinity;
    for (const p of pending) {
      const group = p.phase + ":" + p.wait_for;
      if (waiting.has(group)) continue;
      const until = this.waitUntil(p);
      if (until !== null && until > this.ctx.clock.now()) {
        waiting.add(group);
        next = Math.min(next, until);
        continue;
      }
      const { card, body, origin, projectId }: DecisionRequest = JSON.parse(p.payload);
      const item = this.ctx.feed.add(decisionKey(card.id), "decision", body, {
        data: card, origin, projectId: card.taskId ? this.ctx.ledger.get(card.taskId)?.projectId : projectId,
      });
      this.ctx.store.db.query("DELETE FROM domo_pending_decisions WHERE id = ?").run(p.id);
      if (item) void this.ctx.router.card(item, origin).catch((err) => this.ctx.log(`decision ${card.id}: ${errorText(err)}`));
      // A synchronous feed subscriber changed the queue. Its nested flush waits for this emission to finish.
      if (this.rescan) break;
    }
    return next;
  }

  private waitUntil(p: Stage): number | null {
    switch (p.phase) {
      case "ready": return null;
      case "active": return this.live.has(p.wait_for) ? Infinity : null;
      case "delivery": return this.ctx.feed.byKey(`out:${p.wait_for}`) ? null : p.due_at;
      case "queued": {
        const event = this.ctx.store.tx((t) => t.getEvent(p.wait_for));
        if (event?.status === "in_run") return this.inheritedClaims.has(event.run) ? null : p.due_at;
        return event?.status === "pending" && event.attempts === 0 ? p.due_at : null;
      }
    }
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
    if (this.flushing && staged.changes) this.rescan = true;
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
