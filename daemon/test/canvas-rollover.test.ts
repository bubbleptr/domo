import { afterEach, expect, spyOn, test } from "bun:test";
import { HANDOFF_DOMO_CHARS, HANDOFF_USER_CHARS, INDEX_EPOCHS, handoffNote, mergeIndex, parseEpochIndex } from "../src/app/canvas.ts";
import type { FeedItem } from "../src/protocol.ts";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

const pointer = (epoch: number) => `- notes/canvas-${epoch}.md: handoff from canvas epoch ${epoch}, 2026-11-18`;

test("idle rollover includes a task discarded after the last chat", async () => {
  const w = await world({
    config: { rollover: { maxMessages: 10, idleMs: 60_000, carry: 3 } },
    domo: [{ calls: [
      { tool: "dispatch_task", callId: "d", args: { repo: "app", title: "Fix layout", instruction: "Align rows." } },
      { tool: "notify", callId: "n", args: { body: "Dispatched." } },
    ] }],
  });
  const first = w.clock.now();
  w.d.send("Fix layout");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  w.clock.advance(1000);
  await w.d.discardTask(task!.id);
  expect(w.d.ctx.feed.conversationSince(0).map((i) => i.body)).toEqual(["Fix layout", "Dispatched."]);
  w.clock.advance(60_000);
  expect(await w.d.canvas.maybeRoll()).toBe(true);
  const note = await w.d.ctx.memory.read("notes/canvas-1.md");
  expect(note).toContain(`## Tasks\n- ${task!.id} · app · Fix layout — closed · ${task!.branch}`);
  expect(note).toContain(`${new Date(first).toISOString()} to ${new Date(w.clock.now()).toISOString()} · 2 messages`);
});

test("pruning a legacy index connects the oldest retained handoff to epoch one", async () => {
  const w = await world({ config: { rollover: { maxMessages: 1, idleMs: 60_000, carry: 3 } } });
  const { kv, memory } = w.d.ctx;
  kv.set("current_canvas_thread", "canvas:7");
  const epochs = [1, 2, 3, 4, 5, 6];
  const legacy = (k: number) => `# Canvas epoch ${k} handoff\r\n\r\nThe last 1 messages of epoch ${k}.\r\n\r\n- Keep this line.  \r\n`;
  for (const k of epochs) await memory.write(`notes/canvas-${k}.md`, legacy(k));
  await memory.write("index.md", ["# Memory", ...epochs.map(pointer), ""].join("\n"));
  w.d.send("New message");
  await w.settle();
  expect(w.d.canvas.current()).toBe("canvas:8");
  expect(await memory.read("index.md")).toBe(["# Memory", "## canvas epochs", ...[7, 6, 5, 4, 3].map(pointer), ""].join("\n"));
  expect(await memory.read("notes/canvas-1.md")).toBe(legacy(1));
  for (const k of epochs.slice(1)) {
    const expected = legacy(k).replace(`epoch ${k}.\r\n`, `epoch ${k}.\r\nPrevious: notes/canvas-${k - 1}.md\r\n`);
    expect(await memory.read(`notes/canvas-${k}.md`)).toBe(expected);
  }
});

test("a missing legacy handoff leaves a persistent index pointer to the oldest readable note", async () => {
  const w = await world({ config: { rollover: { maxMessages: 1, idleMs: 60_000, carry: 3 } } });
  const { kv, memory } = w.d.ctx;
  kv.set("current_canvas_thread", "canvas:7");
  for (const k of [1, 3, 4, 5, 6]) await memory.write(`notes/canvas-${k}.md`, `# Epoch ${k}\nSummary.\n`);
  const linked = "# Epoch 4\nSummary.\nprevious: notes/canvas-3.md\n";
  await memory.write("notes/canvas-4.md", linked);
  await memory.write("index.md", [1, 2, 3, 4, 5, 6].map(pointer).join("\n"));
  for (const k of [7, 8]) {
    w.d.send(`Request ${k}`);
    await w.settle();
    const recent = [k, k - 1, k - 2, k - 3, k - 4].map(pointer);
    expect(await memory.read("index.md")).toBe(["## canvas epochs", ...recent, "- earlier: notes/canvas-1.md", ""].join("\n"));
  }
  expect(await memory.read("notes/canvas-3.md")).toBe("# Epoch 3\nSummary.\n");
  expect(await memory.read("notes/canvas-4.md")).toBe(linked);
});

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
      // The dispatch and the first rollover share the same millisecond on the fake clock.
      if (k === 2) expect(note).toContain(`## Tasks\n- ${task!.id} · app · Fix layout`);
      else expect(note).toContain("## Tasks\n\n");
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
  const index = mergeIndex(parseEpochIndex(before + old + after, 10, "2026-11-18"));
  expect(index).toBe(before + ["## canvas epochs", ...[10, 9, 8, 7, 6].map(pointer), ""].join("\r\n") + after);
  expect(mergeIndex(parseEpochIndex(index, 10, "2026-11-18"))).toBe(index);
});

test("long epochs keep one line per message beyond sixty and at most eight conclusions", () => {
  const talk: FeedItem[] = Array.from({ length: 70 }, (_, i) => ({
    seq: i + 1, at: i * 60_000, kind: i % 2 ? "domo" : "user",
    body: `message ${i}\nmore`, data: null, origin: null, resolved: false,
  }));
  talk[69]!.body = "🌱".repeat(3000);
  const note = handoffNote(1, talk, [], talk[0]!.at, talk.at(-1)!.at);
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
