import type { NewEvent } from "@aoa-dev/sdk";
import type { Origin } from "../domain/task.ts";
import type { Attachment, FeedItem } from "../protocol.ts";
import { LAST_ORIGIN } from "../channels/router.ts";
import type { Ctx } from "./context.ts";

const CURRENT = "current_canvas_thread";
const EPOCH_START = "canvas_epoch_start_seq";
const CARRY = "canvas_carry_pending";
const LAST_ACTIVITY = "canvas_last_activity";

/** A message's files as domo sees them: by id, never by where they are on disk. */
const filesOf = (i: Pick<FeedItem, "attachments">) =>
  i.attachments?.length ? { attachments: i.attachments.map(({ id, name, mime, size }) => ({ id, name, mime, size })) } : {};

const epochOf = (thread: string) => Number(thread.slice("canvas:".length));

/**
 * The endless single stream over rolling sessions (spec §3.1): everything for domo goes to `canvas:k`; when an epoch
 * grows too long or goes quiet, its context is written to memory, its session closed, and `canvas:(k+1)` begins with
 * the last few messages carried over.
 */
export class Canvas {
  constructor(private readonly ctx: Ctx) {}

  current(): string {
    return this.ctx.kv.get<string>(CURRENT) ?? "canvas:1";
  }

  /** Appends to domo on the current canvas thread; the first event of a new epoch carries the recent conversation. */
  append(e: Omit<NewEvent, "thread">): void {
    const { kv, feed, config } = this.ctx;
    let payload = e.payload as Record<string, unknown>;
    if (kv.get<boolean>(CARRY)) {
      const start = kv.get<number>(EPOCH_START) ?? 0;
      const before = feed.conversationBefore(start + 1, config.rollover.carry);
      payload = { ...payload, recent: before.map((i) => ({ from: i.kind, text: i.body, ...filesOf(i) })) };
      kv.delete(CARRY);
    }
    this.ctx.domo.append({ ...e, payload, thread: this.current() });
  }

  /** A message from the user, from wherever they wrote it, with any files they attached. */
  user(text: string, origin: Origin, o: { trusted?: boolean; key?: string; attachments?: Attachment[] } = {}): void {
    const { kv, feed, clock } = this.ctx;
    const key = o.key ?? crypto.randomUUID();
    const attachments = o.attachments ?? [];
    kv.set(LAST_ORIGIN, origin);
    kv.set(LAST_ACTIVITY, clock.now());
    feed.add(`in:${key}`, "user", text, { origin, attachments });
    const payload = { type: "user", text, origin, ...filesOf({ attachments }) };
    this.append({ source: "user_message", dedupeKey: key, payload, trusted: o.trusted ?? true });
  }

  /** Rolls over if the epoch is due and idle (nothing waiting or running in it). True if it rolled. */
  async maybeRoll(): Promise<boolean> {
    const { ctx } = this;
    const { kv, feed, clock, config, domo } = ctx;
    const thread = this.current();
    const sessionId = domo.read.sessionFor(thread);
    if (sessionId === null) return false;
    const start = kv.get<number>(EPOCH_START) ?? 0;
    const talk = feed.conversationSince(start);
    if (talk.length === 0) return false;
    const quiet = clock.now() - (kv.get<number>(LAST_ACTIVITY) ?? clock.now()) >= config.rollover.idleMs;
    if (talk.length < config.rollover.maxMessages && !quiet) return false;
    const busy = domo.read.events().some((e) => (e.status === "pending" || e.status === "in_run") && (e.resume === sessionId || e.thread === thread));
    if (busy) return false;

    // Information is conserved before the session closes (I-CTX-2): the epoch's conversation goes to memory.
    const k = epochOf(thread);
    const note = `notes/canvas-${k}.md`;
    const lines = talk.slice(-60).map((i) => {
      const files = (i.attachments ?? []).map((a) => ` [${a.name}, attachment ${a.id}]`).join("");
      return `- **${i.kind === "user" ? "user" : "domo"}** (${new Date(i.at).toISOString()}): ${i.body.replace(/\n+/g, " ")}${files}`;
    });
    await ctx.memory.write(note, `# Canvas epoch ${k} handoff\n\nThe last ${lines.length} messages of epoch ${k}.\n\n${lines.join("\n")}\n`);
    const index = (await ctx.memory.exists("index.md")) ? await ctx.memory.read("index.md") : "# Memory\n";
    await ctx.memory.write("index.md", `${index.trimEnd()}\n- ${note}: handoff from canvas epoch ${k}, ${new Date(clock.now()).toISOString().slice(0, 10)}\n`);

    if ((await domo.closeSession(sessionId)) === "busy") return false;
    kv.set(CURRENT, `canvas:${k + 1}`);
    kv.set(EPOCH_START, feed.lastSeq());
    kv.set(CARRY, true);
    ctx.log(`canvas rolled over to canvas:${k + 1}`);
    return true;
  }
}
