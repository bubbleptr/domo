import { AlreadyDecided, decisionKey, type DecisionAnswer, type DecisionCard, type DecisionHandler } from "../domain/decision.ts";
import type { Origin } from "../domain/task.ts";
import type { RouterChannel } from "../channels/router.ts";
import type { Feed } from "../infra/feed.ts";
import type { FeedItem } from "../protocol.ts";

/**
 * Central registry and router for user decisions in the feed. Every ask (tool approvals, coder questions,
 * verification receipts, and future domain asks) raises a `DecisionCard` and settles through `settle`.
 */
export class Decisions {
  private readonly byKind = new Map<string, DecisionHandler>();
  private readonly byId = new Map<string, DecisionHandler>();
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly feed: Feed,
    private readonly router: RouterChannel,
  ) {}

  register(kind: string, handler: DecisionHandler): void {
    this.byKind.set(kind, handler);
  }

  async raise(d: { card: DecisionCard; body: string; origin: Origin; handler?: DecisionHandler }): Promise<FeedItem | null> {
    const item = await this.router.card(decisionKey(d.card.id), d.body, d.card, d.origin);
    if (item && d.handler) this.byId.set(d.card.id, d.handler);
    return item;
  }

  get(id: string): (FeedItem & { data: DecisionCard }) | null {
    const item = this.feed.byKey(decisionKey(id));
    if (!item || item.kind !== "decision" || !item.data) return null;
    return item as FeedItem & { data: DecisionCard };
  }

  open(filter?: { kind?: string; taskId?: string }): (FeedItem & { key: string; data: DecisionCard })[] {
    return this.feed.open("decision").filter((item): item is FeedItem & { key: string; data: DecisionCard } => {
      if (!item.data) return false;
      if (filter?.kind !== undefined && item.data.kind !== filter.kind) return false;
      if (filter?.taskId !== undefined && item.data.taskId !== filter.taskId) return false;
      return true;
    });
  }

  resolve(id: string): boolean {
    this.byId.delete(id);
    return this.feed.resolve(decisionKey(id));
  }

  resolveWhere(pred: (card: DecisionCard) => boolean): void {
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
