import type { Memory, NewEvent, RunActivity } from "@aoa-dev/sdk";
import { Kv } from "../infra/tables.ts";
import { toolLabel } from "./pulse.ts";
import { formatLocalIso } from "../domain/cron.ts";
import type { ArtifactRef, Origin, TaskRecord } from "../domain/task.ts";
import type { Attachment, FeedItem } from "../protocol.ts";
import { LAST_ORIGIN } from "../channels/router.ts";
import type { Ctx } from "./context.ts";

const CURRENT = "current_canvas_thread";
const EPOCH_START = "canvas_epoch_start_seq";
const EPOCH_START_AT = "canvas_epoch_start_at";
const LAST_HANDOFF = "canvas_last_handoff_epoch";
const CARRY = "canvas_carry_pending";
const LAST_ACTIVITY = "canvas_last_activity";

/** A message's files and artifact context as domo sees them. */
const filesOf = (i: Pick<FeedItem, "attachments" | "artifactRef">) => ({
  ...(i.attachments?.length ? { attachments: i.attachments } : {}),
  ...(i.artifactRef ? { artifactRef: i.artifactRef } : {}),
});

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
export function handoffNote(
  epoch: number,
  talk: FeedItem[],
  tasks: TaskRecord[],
  startAt: number,
  now: number,
  previousEpoch: number | null = epoch > 1 ? epoch - 1 : null,
): string {
  const first = talk[0]!.at;
  const conclusions = talk.filter((i) => i.kind === "domo" && i.body.trim()).slice(-8).map((i) => {
    const firstLine = i.body.trim().split(/[\r\n\u2028\u2029]/u, 1)[0]!;
    return `- ${new Date(i.at).toISOString().slice(11, 16)} · ${excerpt(firstLine, HANDOFF_DOMO_CHARS)}`;
  });
  const touched = tasks.filter((t) => startAt <= t.updatedAt && t.updatedAt <= now)
    .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 20)
    .map((t) => singleLine(`- ${t.id} · ${t.title} — ${t.status}${t.worker ? ` · ${t.worker}` : ""}`));
  const conversation = talk.map((i) => {
    const body = excerpt(i.body, i.kind === "user" ? HANDOFF_USER_CHARS : HANDOFF_DOMO_CHARS);
    const files = (i.attachments ?? []).map((a) => ` [${singleLine(a.name)}, attachment ${a.id}]`).join("");
    const ref = i.artifactRef
      ? ` [ref ${singleLine(i.artifactRef.label)}${i.artifactRef.rev ? ` v${i.artifactRef.rev}` : ""}${i.artifactRef.anchor ? ` · ${singleLine(i.artifactRef.anchor)}` : ""}${i.artifactRef.comments?.length ? ` · ${i.artifactRef.comments.length} comments` : ""}]`
      : "";
    return `- **${i.kind}** (${new Date(i.at).toISOString()}): ${body}${files}${ref}`;
  });
  return [
    `# Canvas epoch ${epoch} handoff`,
    `${new Date(first).toISOString()} to ${new Date(now).toISOString()} · ${talk.length} messages`,
    ...(previousEpoch !== null ? [`Previous: ${notePath(previousEpoch)}`] : []),
    "", "## Conclusions", ...conclusions,
    "", "## Tasks", ...touched,
    "", "## Conversation", ...conversation, "",
  ].join("\n");
}

/** Collect legacy and managed pointers, keeping the surrounding Markdown byte for byte. */
export function parseEpochIndex(index: string, epoch: number, date: string) {
  const entries = new Map<number, string>();
  const heading = "## canvas epochs";
  const newline = index.match(/\r?\n/)?.[0] ?? "\n";
  const lines: string[] = [];
  let insertAt = -1;
  let inEpochs = false;
  let earlier: number | null = null;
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
    const fallback = inEpochs && /^- earlier: notes\/canvas-(\d+)\.md$/.exec(line);
    if (fallback) {
      earlier = Number(fallback[1]);
      continue;
    }
    const entry = /^- notes\/canvas-(\d+)\.md(?::|$)/.exec(line);
    if (entry && (inEpochs || /^- notes\/canvas-\d+\.md: handoff from canvas epoch \d+, \d{4}-\d{2}-\d{2}$/.test(line))) {
      entries.set(Number(entry[1]), line);
    } else {
      lines.push(raw);
    }
  }

  entries.set(epoch, `- ${notePath(epoch)}: handoff from canvas epoch ${epoch}, ${date}`);
  const sorted = [...entries].sort(([a], [b]) => b - a);
  if (insertAt < 0) {
    const tail = lines.at(-1);
    if (tail && !tail.endsWith("\n")) lines.push(newline);
    lines.push(heading + newline);
    insertAt = lines.length;
  }
  if (!lines[insertAt - 1]!.endsWith("\n")) lines[insertAt - 1] += newline;
  return { sorted, earlier, newline, before: lines.slice(0, insertAt).join(""), after: lines.slice(insertAt).join("") };
}

export function mergeIndex(index: ReturnType<typeof parseEpochIndex>, earlier = index.earlier): string {
  const pointers = index.sorted.slice(0, INDEX_EPOCHS).map(([, line]) => line);
  if (earlier !== null) pointers.push(`- earlier: ${notePath(earlier)}`);
  return index.before + pointers.join(index.newline) + index.newline + index.after;
}

/** Both legacy and current handoffs put the summary on the first nonblank line after the title. */
function addPrevious(note: string, epoch: number): string {
  const lines = note.split(/(?<=\n)/);
  const summary = lines.findIndex((line, i) => i > 0 && line.trim() !== "");
  const at = Math.max(summary, 0);
  const newline = note.match(/\r?\n/)?.[0] ?? "\n";
  if (!lines[at]!.endsWith("\n")) lines[at] += newline;
  lines.splice(at + 1, 0, `Previous: ${notePath(epoch - 1)}${newline}`);
  return lines.join("");
}

async function linkBeforePruning(memory: Memory, index: ReturnType<typeof parseEpochIndex>): Promise<number | null> {
  if (index.sorted.length <= INDEX_EPOCHS) return index.earlier;
  let missing = false;
  for (const [position, [epoch]] of index.sorted.entries()) {
    const path = notePath(epoch);
    if (!(await memory.exists(path))) {
      if (position >= INDEX_EPOCHS) missing = true;
      continue;
    }
    if (epoch === 1) continue;
    const note = await memory.read(path);
    if (!/^previous:/im.test(note) && await memory.exists(notePath(epoch - 1))) {
      await memory.write(path, addPrevious(note, epoch));
    }
  }
  if (!missing && (index.earlier === null || await memory.exists(notePath(index.earlier)))) return index.earlier;
  let oldest: number | null = null;
  for (const path of await memory.list("notes")) {
    const match = /^notes\/canvas-(\d+)\.md$/.exec(path);
    if (match) oldest = Math.min(oldest ?? Infinity, Number(match[1]));
  }
  return oldest;
}

/** Thread names are local to an SDK inbox. Only this scope's conversation crosses epochs. */
export class Canvas {
  private readonly kv: Kv;
  typing = "";
  activity?: string;
  get projectId() { return this.ctx.projectId; }
  get lastOrigin() { return this.kv.get<Origin>(LAST_ORIGIN); }
  constructor(readonly ctx: Ctx, private readonly historyFloor = 0) {
    const { projectId } = ctx;
    this.kv = new Kv(ctx.store.db, projectId ? `${projectId}:` : historyFloor ? "global:" : "");
    if (this.kv.get(CURRENT) === null && this.kv.get(EPOCH_START_AT) === null && (projectId || ctx.feed.lastSeq() === 0)) {
      this.kv.set(EPOCH_START_AT, ctx.clock.now());
    }
  }

  front(a: RunActivity): void {
    if (a.kind === "text") {
      this.setActivity(null);
      this.typing += a.delta;
      this.ctx.feed.emit({ type: "typing", delta: a.delta, projectId: this.projectId });
    } else if (a.kind === "tool_start") this.setActivity(toolLabel(a.tool, a.args));
    else if (a.kind === "reasoning" && !this.activity) this.setActivity("Thinking");
  }

  setActivity(label: string | null): void {
    if (label === (this.activity ?? null)) return;
    this.activity = label ?? undefined;
    this.ctx.feed.emit({ type: "activity", label, projectId: this.projectId });
  }

  current(): string {
    return this.kv.get<string>(CURRENT) ?? "canvas:1";
  }

  /** Appends to domo on the current canvas thread; the first event of a new epoch carries the recent conversation. */
  append(e: Omit<NewEvent, "thread">): void {
    const { feed, config } = this.ctx;
    const kv = this.kv;
    let payload = e.payload as Record<string, unknown>;
    if (kv.get<boolean>(CARRY)) {
      const start = kv.get<number>(EPOCH_START) ?? 0;
      const before = feed.conversationBefore(start + 1, config.rollover.carry, this.projectId).filter(i => i.seq > this.historyFloor);
      payload = { ...payload, recent: before.map((i) => ({ from: i.kind, text: i.body, ...filesOf(i) })) };
      kv.delete(CARRY);
    }
    this.ctx.domo.append({ ...e, payload, thread: this.current() });
  }

  /** A message from the user, from wherever they wrote it, with any files or artifact context they attached. */
  user(text: string, origin: Origin, o: { trusted?: boolean; key?: string; attachments?: Attachment[]; artifactRef?: ArtifactRef } = {}): void {
    const { feed, clock, timeZone } = this.ctx;
    const kv = this.kv;
    const now = clock.now();
    const key = o.key ?? crypto.randomUUID();
    const attachments = o.attachments ?? [];
    kv.set(LAST_ORIGIN, origin);
    kv.set(LAST_ACTIVITY, now);
    feed.add(`in:${key}`, "user", text, { origin, projectId: this.projectId, attachments, ...(o.artifactRef ? { artifactRef: o.artifactRef } : {}) });
    const payload = {
      type: "user",
      text,
      origin,
      ...(this.projectId ? { projectId: this.projectId } : {}),
      at: formatLocalIso(now, timeZone),
      tz: timeZone,
      ...filesOf({ attachments, artifactRef: o.artifactRef }),
    };
    this.append({ source: "user_message", dedupeKey: key, payload, trusted: o.trusted ?? true });
  }

  /** Rolls over if the epoch is due and idle (nothing waiting or running in it). True if it rolled. */
  async maybeRoll(): Promise<boolean> {
    const { ctx } = this;
    const { feed, clock, config, domo } = ctx;
    const kv = this.kv;
    const thread = this.current();
    const sessionId = domo.read.sessionFor(thread);
    if (sessionId === null) return false;
    const start = kv.get<number>(EPOCH_START) ?? this.historyFloor;
    const talk = feed.conversationSince(start, this.projectId);
    const timerEvents = domo.read.events({ sessionId, status: "done" }).filter((e) => e.source === "timer");
    const activity = talk.length + timerEvents.length;
    if (activity === 0) return false;
    const lastRunAt =
      timerEvents.length > 0
        ? domo.read.runs({ sessionId }).reduce((max, r) => Math.max(max, r.endedAt ?? r.startedAt), 0)
        : 0;
    const lastTimerAt = timerEvents.reduce((max, e) => Math.max(max, e.receivedAt), 0);
    const lastActivityAt =
      timerEvents.length > 0
        ? Math.max(kv.get<number>(LAST_ACTIVITY) ?? 0, lastRunAt, lastTimerAt)
        : (kv.get<number>(LAST_ACTIVITY) ?? clock.now());
    const quiet = clock.now() - lastActivityAt >= config.rollover.idleMs;
    if (activity < config.rollover.maxMessages && !quiet) return false;
    const busy = domo.read.events().some((e) => (e.status === "pending" || e.status === "in_run") && (e.resume === sessionId || e.thread === thread));
    if (busy) return false;

    const k = epochOf(thread);
    const now = clock.now();
    if (talk.length > 0) {
      // Information is conserved before the session closes (I-CTX-2): the epoch's conversation goes to memory.
      const startAt = kv.get<number>(EPOCH_START_AT) ?? talk[0]!.at;
      const prevHandoff =
        kv.get<number>(LAST_HANDOFF) ?? (k > 1 && (await ctx.memory.exists(notePath(k - 1))) ? k - 1 : null);
      const tasks = ctx.ledger.list({ includeClosed: true }).filter(t => t.projectId === this.projectId);
      await ctx.memory.write(notePath(k), handoffNote(k, talk, tasks, startAt, now, prevHandoff));
      const contents = (await ctx.memory.exists("index.md")) ? await ctx.memory.read("index.md") : "# Memory\n";
      const index = parseEpochIndex(contents, k, new Date(now).toISOString().slice(0, 10));
      const earlier = await linkBeforePruning(ctx.memory, index);
      await ctx.memory.write("index.md", mergeIndex(index, earlier));
    }

    // A message received during the memory writes still belongs to this epoch.
    const end = talk.at(-1)?.seq ?? start;
    if (feed.conversationSince(end, this.projectId).length > 0 || domo.read.events({ status: "pending" }).length) return false;
    if ((await domo.closeSession(sessionId)) === "busy") return false;
    ctx.store.db.transaction(() => {
      kv.set(CURRENT, `canvas:${k + 1}`);
      kv.set(EPOCH_START, end);
      kv.set(EPOCH_START_AT, now);
      if (talk.length > 0) kv.set(LAST_HANDOFF, k);
      kv.set(CARRY, true);
    })();
    ctx.log(`canvas rolled over to canvas:${k + 1}`);
    return true;
  }
}
