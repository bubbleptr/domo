import { afterEach, expect, spyOn, test } from "bun:test";
import { HANDOFF_DOMO_CHARS, HANDOFF_USER_CHARS, INDEX_EPOCHS, handoffNote, mergeIndex } from "../src/app/canvas.ts";
import type { FeedItem } from "../src/protocol.ts";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

const pointer = (epoch: number) => `- notes/canvas-${epoch}.md: handoff from canvas epoch ${epoch}, 2026-11-18`;

test("rolling eight epochs bounds the index and keeps every handoff on disk", async () => {
  const epochs = Array.from({ length: 8 }, (_, i) => i + 1);
  const w = await world({
    config: { rollover: { maxMessages: 2, idleMs: 12 * 3_600_000, carry: 3 } },
    domo: epochs.map((k) => ({
      calls: [
        ...(k === 1 ? [{ tool: "dispatch_task", callId: "d", args: { repo: "app", title: "Fix layout", instruction: "Align rows." } }] : []),
        { tool: "notify", callId: `reply-${k}`, args: { body: `Conclusion ${k}\nSecond line` } },
      ],
    })),
  });
  const { memory, ledger } = w.d.ctx;
  const other = "# Memory\n\n## notes/\n- notes/layout.md: layout  \n\n## progress/\n- progress/app.md\n\n";
  await memory.write("index.md", other);
  const file = w.d.upload("layout.txt", new TextEncoder().encode("rows"));
  for (const k of epochs) {
    w.clock.advance(60_000);
    const at = new Date(w.clock.now()).toISOString();
    const body = k === 1 ? "Request 1\r\n" + "字".repeat(4000) : `Request ${k}`;
    w.d.send(body, { channel: "desktop" }, true, k === 1 ? [file] : []);
    await w.settle();
    expect(w.d.canvas.current()).toBe(`canvas:${k + 1}`);
    const note = await memory.read(`notes/canvas-${k}.md`);
    expect(note).toContain(`# Canvas epoch ${k} handoff\n${at} to ${at} · 2 messages`);
    expect(note).toContain(`## Conclusions\n- ${at.slice(11, 16)} · Conclusion ${k}\n\n`);
    const [task] = ledger.list();
    if (k === 1) {
      expect(note).not.toContain("Previous:");
      expect(note).toContain(`## Tasks\n- ${task!.id} · app · Fix layout — ${task!.status} · ${task!.branch}\n`);
    } else {
      expect(note).toContain(`Previous: notes/canvas-${k - 1}.md\n`);
      expect(note).toContain("## Tasks\n\n");
    }
    const prefix = "Request 1 ";
    const user = k === 1 ? prefix + "字".repeat(HANDOFF_USER_CHARS - prefix.length - 1) + `… [layout.txt, attachment ${file.id}]` : body;
    expect(note.split("## Conversation\n")[1]).toBe(`- **user** (${at}): ${user}\n- **domo** (${at}): Conclusion ${k} Second line\n`);
    const recent = epochs.slice(Math.max(0, k - INDEX_EPOCHS), k).reverse().map(pointer);
    expect(await memory.read("index.md")).toBe(other + ["## canvas epochs", ...recent, ""].join("\n"));
  }
  expect(await memory.list("notes")).toEqual(epochs.map((k) => `notes/canvas-${k}.md`));
  for (const k of epochs) expect(await memory.read(`notes/canvas-${k}.md`)).toContain(`Request ${k}`);
});

test("legacy and repeated pointers coalesce in place without changing neighboring sections", () => {
  const before = "# Memory\r\n\r\n## notes/\r\n- notes/a.md: detail  \r\n";
  const after = "\r\n## progress/\r\n- progress/b.md: detail  ";
  const old = [pointer(7), "## canvas epochs", pointer(8), pointer(7), pointer(4), pointer(5), pointer(6), pointer(9), ""].join("\r\n");
  const index = mergeIndex(before + old + after, 10, "2026-11-18");
  expect(index).toBe(before + ["## canvas epochs", ...[10, 9, 8, 7, 6].map(pointer), ""].join("\r\n") + after);
  expect(mergeIndex(index, 10, "2026-11-18")).toBe(index);
});

test("long epochs keep one line per message beyond sixty and at most eight conclusions", () => {
  const talk: FeedItem[] = Array.from({ length: 70 }, (_, i) => ({
    seq: i + 1, at: i * 60_000, kind: i % 2 ? "domo" : "user",
    body: `message ${i}\nmore`, data: null, origin: null, resolved: false,
  }));
  talk[69]!.body = "🌱".repeat(3000);
  const note = handoffNote(1, talk, []);
  const clipped = "🌱".repeat(HANDOFF_DOMO_CHARS - 1) + "…";
  expect(note).toContain("1970-01-01T00:00:00.000Z to 1970-01-01T01:09:00.000Z · 70 messages");
  const conclusions = note.split("## Conclusions\n")[1]!.split("\n\n")[0]!.split("\n");
  expect(conclusions).toHaveLength(8);
  expect(conclusions[0]).toBe("- 00:55 · message 55");
  expect(conclusions[7]).toBe(`- 01:09 · ${clipped}`);
  const conversation = note.split("## Conversation\n")[1]!.trimEnd().split("\n");
  expect(conversation).toHaveLength(70);
  for (const [i, line] of conversation.entries()) expect(line).toEndWith(i === 69 ? clipped : `message ${i} more`);
});

test("a busy close leaves the handoff readable and retries the same epoch", async () => {
  const w = await world({ config: { rollover: { maxMessages: 10, idleMs: 60_000, carry: 3 } } });
  w.d.send("Remember this.");
  await w.settle();
  w.clock.advance(60_000);
  const { memory } = w.d.ctx;
  const close = spyOn(w.d.domo, "closeSession").mockImplementationOnce(async () => {
    expect(await memory.read("notes/canvas-1.md")).toContain("Remember this.");
    expect(await memory.read("index.md")).toContain(pointer(1));
    return "busy";
  });
  expect(await w.d.canvas.maybeRoll()).toBe(false);
  expect(w.d.canvas.current()).toBe("canvas:1");
  close.mockRestore();
  expect(await w.d.canvas.maybeRoll()).toBe(true);
  expect(w.d.canvas.current()).toBe("canvas:2");
  expect((await memory.read("index.md")).split(pointer(1))).toHaveLength(2);
});

test("a message arriving during a handoff is included before its epoch closes", async () => {
  const w = await world({ config: { rollover: { maxMessages: 2, idleMs: 60_000, carry: 3 } } });
  w.d.send("First request");
  await w.settle();
  w.clock.advance(60_000);
  const { memory } = w.d.ctx;
  const write = memory.write.bind(memory);
  spyOn(memory, "write").mockImplementationOnce(async (path, content) => {
    await write(path, content);
    w.d.send("One more thing");
  });
  expect(await w.d.canvas.maybeRoll()).toBe(false);
  expect(w.d.canvas.current()).toBe("canvas:1");
  await w.settle();
  expect(w.d.canvas.current()).toBe("canvas:2");
  const note = await memory.read("notes/canvas-1.md");
  expect(note).toContain("First request");
  expect(note).toContain("One more thing");
});
