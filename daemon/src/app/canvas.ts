import type { NewEvent } from "@aoa-dev/sdk";
import type { Origin, TaskRecord } from "../domain/task.ts";
import type { Attachment, FeedItem } from "../protocol.ts";
import { LAST_ORIGIN } from "../channels/router.ts";
import type { Ctx } from "./context.ts";

const CURRENT = "current_canvas_thread";
const EPOCH_START = "canvas_epoch_start_seq";
const CARRY = "canvas_carry_pending";
const LAST_ACTIVITY = "canvas_last_activity";

/** A message's files as domo sees them: by id (`read_attachment`), as clients do. */
const filesOf = (i: Pick<FeedItem, "attachments">) => (i.attachments?.length ? { attachments: i.attachments } : {});

const epochOf = (thread: string) => Number(thread.slice("canvas:".length));

export const HANDOFF_USER_CHARS = 600;
export const HANDOFF_DOMO_CHARS = 240;
export const INDEX_EPOCHS = 5;

const notePath = (epoch: number) => `notes/canvas-${epoch}.md`;
const singleLine = (text: string) => text.replace(/[\r\n\u2028\u2029]+/gu, " ").trim();

function excerpt(text: string, limit: number): string {
  const line = singleLine(text);
  if (line.length <= limit) return line;
  const chars = Array.from(line);
  return chars.length <= limit ? line : chars.slice(0, limit - 1).join("") + "…";
}

/** The feed supplies the epoch's nonempty conversation in sequence order. */
export function handoffNote(epoch: number, talk: FeedItem[], tasks: TaskRecord[]): string {
  const first = talk[0]!.at;
  const last = talk.at(-1)!.at;
  const conclusions = talk.filter((i) => i.kind === "domo" && i.body.trim()).slice(-8).map((i) => {
    const firstLine = i.body.trim().split(/[\r\n\u2028\u2029]/u, 1)[0]!;
    return `- ${new Date(i.at).toISOString().slice(11, 16)} · ${excerpt(firstLine, HANDOFF_DOMO_CHARS)}`;
  });
  const touched = tasks.filter((t) => first <= t.updatedAt && t.updatedAt <= last)
    .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 20)
    .map((t) => singleLine(`- ${t.id} · ${t.repo} · ${t.title} — ${t.status} · ${t.branch}`));
  const conversation = talk.map((i) => {
    const body = excerpt(i.body, i.kind === "user" ? HANDOFF_USER_CHARS : HANDOFF_DOMO_CHARS);
    const files = (i.attachments ?? []).map((a) => ` [${singleLine(a.name)}, attachment ${a.id}]`).join("");
    return `- **${i.kind}** (${new Date(i.at).toISOString()}): ${body}${files}`;
  });
  return [
    `# Canvas epoch ${epoch} handoff`,
    `${new Date(first).toISOString()} to ${new Date(last).toISOString()} · ${talk.length} messages`,
    ...(epoch > 1 ? [`Previous: ${notePath(epoch - 1)}`] : []),
    "", "## Conclusions", ...conclusions,
    "", "## Tasks", ...touched,
    "", "## Conversation", ...conversation, "",
  ].join("\n");
}

/** Replace the managed pointers in place, collecting the old append-only bullets on the way. */
export function mergeIndex(index: string, epoch: number, date: string): string {
  const entries = new Map<number, string>();
  const heading = "## canvas epochs";
  const newline = index.match(/\r?\n/)?.[0] ?? "\n";
  const lines: string[] = [];
  let insertAt = -1;
  let inEpochs = false;
  let fence = "";
  for (const raw of index.split(/(?<=\n)/)) {
    const line = raw.trimEnd();
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence || marker) {
      if (!fence) fence = marker!;
      else if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
      lines.push(raw);
      continue;
    }
    if (/^#{1,2}(?:\s|$)/.test(line)) inEpochs = line === heading;
    if (line === heading) insertAt = lines.length + 1;
    const entry = /^- notes\/canvas-(\d+)\.md(?::|$)/.exec(line);
    if (entry && (inEpochs || /^- notes\/canvas-\d+\.md: handoff from canvas epoch \d+, \d{4}-\d{2}-\d{2}$/.test(line))) {
      entries.set(Number(entry[1]), line);
    } else {
      lines.push(raw);
    }
  }

  entries.set(epoch, `- ${notePath(epoch)}: handoff from canvas epoch ${epoch}, ${date}`);
  const pointers = [...entries].sort(([a], [b]) => b - a).slice(0, INDEX_EPOCHS).map(([, line]) => line);
  if (insertAt < 0) {
    const rest = lines.join("");
    const separator = rest && !rest.endsWith("\n") ? newline : "";
    return rest + separator + [heading, ...pointers, ""].join(newline);
  }
  if (!lines[insertAt - 1]!.endsWith("\n")) lines[insertAt - 1] += newline;
  lines.splice(insertAt, 0, ...pointers.map((line) => line + newline));
  return lines.join("");
}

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
    await ctx.memory.write(notePath(k), handoffNote(k, talk, ctx.ledger.list({ includeClosed: true })));
    const index = (await ctx.memory.exists("index.md")) ? await ctx.memory.read("index.md") : "# Memory\n";
    await ctx.memory.write("index.md", mergeIndex(index, k, new Date(clock.now()).toISOString().slice(0, 10)));

    // A message received during the memory writes still belongs to this epoch.
    const end = talk.at(-1)!.seq;
    if (feed.conversationSince(end).length > 0) return false;
    if ((await domo.closeSession(sessionId)) === "busy") return false;
    kv.set(CURRENT, `canvas:${k + 1}`);
    kv.set(EPOCH_START, end);
    kv.set(CARRY, true);
    ctx.log(`canvas rolled over to canvas:${k + 1}`);
    return true;
  }
}
