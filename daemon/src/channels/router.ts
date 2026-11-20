import type { Channel, OutMsg } from "@aoa-dev/sdk";
import type { Origin } from "../domain/task.ts";
import type { Kv } from "../infra/tables.ts";
import type { Feed } from "../infra/feed.ts";
import type { DecisionCard, FeedItem } from "../protocol.ts";

/** One way out to the user: the desktop, or an IM (spec §3.2). */
export interface Adapter {
  readonly channel: string;
  /** A message from domo, in Markdown. */
  message(text: string, origin: Origin): Promise<void>;
  /** A decision card to act on. */
  card(item: FeedItem, origin: Origin): Promise<void>;
  /** A notice outside the conversation, such as a task that finished on its own; only the desktop raises it. */
  notice?(title: string, body: string): void;
}

export const LAST_ORIGIN = "last_active_origin";
const DESKTOP: Origin = { channel: "desktop" };
export const msgOriginKey = (dedupeKey: string) => `msg_origin:${dedupeKey}`;

/**
 * The big outbox around the small ones: every message from domo lands in the feed, then goes to the adapter of the
 * origin it answers. The origin is the one recorded for the message when domo wrote it (its triggering batch), else
 * the one the user spoke from last.
 */
export class RouterChannel implements Channel {
  private readonly adapters = new Map<string, Adapter>();

  constructor(
    private readonly feed: Feed,
    private readonly kv: Kv,
    adapters: Adapter[],
    private readonly onDelivered?: (m: OutMsg) => Promise<void> | void,
  ) {
    for (const a of adapters) this.adapters.set(a.channel, a);
  }

  hasChannel(channel: string): boolean {
    return this.adapters.has(channel);
  }

  originFor(m: Pick<OutMsg, "dedupeKey">): Origin {
    const candidate = this.kv.get<Origin>(msgOriginKey(m.dedupeKey)) ?? this.kv.get<Origin>(LAST_ORIGIN);
    return candidate && this.adapters.has(candidate.channel) ? candidate : DESKTOP;
  }

  async deliver(m: OutMsg): Promise<void> {
    // Approval requests of domo's own never happen (its tools are all low risk); anything else is a message.
    const origin = this.originFor(m);
    const item = this.feed.add(`out:${m.id}`, "domo", m.body, { origin }) ?? this.feed.byKey(`out:${m.id}`)!;
    // Delivered again after a failure: the feed already has it, the adapter must take the repeat (I-OUT-2).
    await this.adapterFor(origin).message(item.body, origin);
    try {
      await this.onDelivered?.(m);
    } catch {
      // The message itself was delivered; a post-delivery hook error must not resend it.
    }
  }

  /** Puts a decision card in the feed and in front of the user where the work came from; once per key. */
  async card(key: string, body: string, data: DecisionCard, origin: Origin): Promise<FeedItem | null> {
    const item = this.feed.add(key, "decision", body, { data, origin });
    if (item) await this.adapterFor(origin).card(item, origin);
    return item;
  }

  /** Puts a notice in the feed and, the first time for `key`, raises it on the desktop. */
  notice(key: string, title: string, body: string): FeedItem | null {
    const item = this.feed.add(key, "notice", body);
    if (item) this.adapters.get("desktop")?.notice?.(title, body);
    return item;
  }

  private adapterFor(origin: Origin): Adapter {
    return this.adapters.get(origin.channel) ?? this.adapters.get("desktop")!;
  }
}
