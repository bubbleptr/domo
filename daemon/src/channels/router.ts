import type { Channel, OutMsg } from "@aoa-dev/sdk";
import type { Artifact, Origin } from "../domain/task.ts";
import type { Kv } from "../infra/tables.ts";
import type { Feed } from "../infra/feed.ts";
import type { FeedItem, ReportedTask } from "../protocol.ts";

/** One way out to the user: the desktop, or another adapter. */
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
export const msgProjectKey = (dedupeKey: string) => `msg_project:${dedupeKey}`;
export const msgArtifactsKey = (dedupeKey: string) => `msg_artifacts:${dedupeKey}`;
export const msgTasksKey = (dedupeKey: string) => `msg_tasks:${dedupeKey}`;

/**
 * The big outbox around the small ones: every message from domo lands in the feed (with any artifacts attached
 * from its batch), then goes to the adapter of the origin it answers.
 */
export class RouterChannel implements Channel {
  private readonly adapters = new Map<string, Adapter>();

  constructor(
    private readonly feed: Feed,
    private readonly kv: Kv,
    adapters: Adapter[],
  ) {
    for (const a of adapters) this.adapters.set(a.channel, a);
  }

  hasChannel(channel: string): boolean {
    return this.adapters.has(channel);
  }

  originsFor(m: Pick<OutMsg, "dedupeKey">): Origin[] {
    const stored = this.kv.get<Origin | Origin[]>(msgOriginKey(m.dedupeKey));
    const candidates = Array.isArray(stored) ? stored : stored ? [stored] : [this.kv.get<Origin>(LAST_ORIGIN) ?? DESKTOP];
    const seen = new Set<string>();
    const out: Origin[] = [];
    for (const c of candidates) {
      const resolved = c && this.adapters.has(c.channel) ? c : DESKTOP;
      const k = `${resolved.channel}:${resolved.replyTo ?? ""}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(resolved);
    }
    return out.length > 0 ? out : [DESKTOP];
  }

  originFor(m: Pick<OutMsg, "dedupeKey">): Origin {
    return this.originsFor(m)[0]!;
  }

  async deliver(m: OutMsg): Promise<void> {
    // Approval requests of domo's own never happen (its tools are all low risk); anything else is a message.
    const origins = this.originsFor(m);
    const primary = origins[0]!;
    const artifacts = this.kv.get<Artifact[]>(msgArtifactsKey(m.dedupeKey)) ?? undefined;
    const tasks = this.kv.get<ReportedTask[]>(msgTasksKey(m.dedupeKey)) ?? undefined;
    const item =
      this.feed.add(`out:${m.id}`, "domo", m.body, {
        origin: primary,
        projectId: this.kv.get<string>(msgProjectKey(m.dedupeKey)) ?? undefined,
        ...(artifacts?.length ? { artifacts } : {}),
        ...(tasks?.length ? { tasks } : {}),
      }) ?? this.feed.byKey(`out:${m.id}`)!;
    // Delivered again after a failure: deliver external channels before desktop so retries cannot double-notify desktop (I-OUT-2).
    const ordered = [...origins.filter((o) => o.channel !== "desktop"), ...origins.filter((o) => o.channel === "desktop")];
    for (const origin of ordered) {
      await this.adapterFor(origin).message(item.body, origin);
    }
  }

  async card(item: FeedItem, origin: Origin): Promise<void> {
    await this.adapterFor(origin).card(item, origin);
  }

  /** Puts a notice in the feed and, the first time for `key`, raises it on the desktop. */
  notice(key: string, title: string, body: string, projectId?: string): FeedItem | null {
    const item = this.feed.add(key, "notice", body, { projectId });
    if (item) this.adapters.get("desktop")?.notice?.(title, body);
    return item;
  }

  private adapterFor(origin: Origin): Adapter {
    return this.adapters.get(origin.channel) ?? this.adapters.get("desktop")!;
  }
}
