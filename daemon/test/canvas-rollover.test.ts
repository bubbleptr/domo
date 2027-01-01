import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { sqliteStore } from "@aoa-dev/sdk";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { frontRuntime } from "../src/front/index.ts";
import { createDomod } from "../src/app/domod.ts";
import { handoffNote, INDEX_EPOCHS, parseEpochIndex } from "../src/app/canvas.ts";
import { dispatchId } from "../src/app/tasks.ts";
import { cleanup, implement, Scripted, world } from "./support.ts";

afterEach(cleanup);

test("Pi provider sees only its own conversation across interleaving, restart and handoff", async () => {
  const { config, clock } = await world({ config: { rollover: { maxMessages: 4, idleMs: 60_000, carry: 10 } } });
  const seen: string[] = [];
  const faux = fauxProvider({ provider: "faux-chats", models: [{ id: "chat" }] });
  faux.setResponses(["A-private", "B-private", "A-private", "B-private", "B-private", "global"].map(reply => ctx => {
    seen.push(JSON.stringify(ctx));
    return fauxAssistantMessage(reply + " answer");
  }));
  const open = () => createDomod({ config, clock, log: () => {}, store: sqliteStore(join(config.home, "test.db")),
    runtimes: { domo: frontRuntime({ provider: "faux-chats", modelId: "chat", agentDir: config.home,
      sessionsDir: join(config.home, "sessions"), cwd: config.home, systemPrompt: "You are Domo.", providers: [faux.provider] }) } });
  let d = open();
  const a = d.projects.save(null, { name: "A" }).id;
  const b = d.projects.save(null, { name: "B" }).id;
  const turn = async (text: string, id?: string) => {
    d.send(text, undefined, true, [], undefined, id);
    const agent = d.ctx.canvasFor(id).ctx.domo;
    await agent.step.worker();
    await agent.step.dispatcher();
    await d.sync();
  };
  try {
    await turn("A-private first", a);
    await turn("B-private first", b);
    await turn("A-private second", a);
    expect(d.ctx.canvasFor(a).current()).toBe("canvas:2");
    expect(d.ctx.canvasFor(b).current()).toBe("canvas:1");
    const session = d.ctx.canvasFor(b).ctx.domo.read.sessionFor("canvas:1");
    await d.stop();
    d = open();
    await turn("B-private second", b);
    const chat = d.ctx.canvasFor(b);
    expect(chat.ctx.domo.read.sessionFor("canvas:1")).toBe(session);
    expect(chat.current()).toBe("canvas:2");
    const note = await chat.ctx.memory.read("notes/canvas-1.md");
    expect(note).toContain("B-private first");
    expect(note).not.toContain("A-private");
    await turn("continue", b);
    await turn("general");
    expect(seen).toHaveLength(6);
    for (const i of [1, 3, 4, 5]) expect(seen[i]!).not.toContain("A-private");
    expect(seen[2]!).not.toContain("B-private");
    expect(seen[3]!).toContain("B-private first");
    expect(seen[4]!).toContain("B-private second");
    expect(seen[4]!).toContain("notes/canvas-1.md");
    expect(seen[5]!).not.toContain("B-private");
    expect(seen[5]!).not.toContain("notes/canvas-1.md");
  } finally { await d.stop(); }
});

test("upgrading a mixed inbox keeps visible history but quarantines its memory, outbox and carry", async () => {
  const { config, clock } = await world({ config: { rollover: { maxMessages: 2, idleMs: 60_000, carry: 10 } } });
  const domo = new Scripted([{ text: "mixed-secret" }, { text: "fresh" }]);
  const open = () => createDomod({ config, clock, log: () => {}, store: sqliteStore(join(config.home, "legacy.db")), runtimes: { domo } });
  const old = open();
  const id = old.projects.save(null, { name: "A" }).id;
  old.ctx.feed.add("legacy", "user", "mixed-secret", { projectId: id });
  old.send("old global");
  await old.domo.step.worker();
  const [unsent] = old.ctx.store.tx(t => t.listUndelivered("domo"));
  old.ctx.kv.set(`msg_project:${unsent!.msg.dedupeKey}`, id);
  await old.ctx.memory.write("index.md", "mixed-secret");
  old.ctx.kv.delete("chat_isolation_start");
  old.domo.append({ source: "user_message", thread: "canvas:1", dedupeKey: "queued", trusted: true,
    payload: { type: "user", text: "waiting", projectId: id, recent: [{ text: "mixed-secret" }] } });
  await old.stop();
  const d = open();
  try {
    expect(d.history(null, 10, id).feed.map(i => [i.kind, i.body])).toEqual([
      ["user", "mixed-secret"], ["domo", "mixed-secret"],
    ]);
    for (const text of ["new global", "next"]) {
      d.send(text);
      await d.domo.step.worker();
      await d.domo.step.dispatcher();
      await d.sync();
    }
    await d.ctx.canvasFor(id).ctx.domo.step.worker();
    expect(domo.runs).toHaveLength(4);
    expect(domo.runs[3]!.input.events[0]!.payload).toMatchObject({ text: "waiting", projectId: id });
    expect(JSON.stringify(domo.runs.slice(1))).not.toContain("mixed-secret");
    expect(await d.ctx.memory.read("notes/canvas-1.md")).not.toContain("mixed-secret");
  } finally { await d.stop(); }
});

test("projects created after start stream concurrently and finishing one leaves the others intact", async () => {
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
  const w = await world({ live: true, domo: gates.map((gate, i) => ({ text: `stream ${i}`, run: () => gate.promise })) });
  w.d.start();
  const a = w.d.projects.save(null, { name: "A" }).id;
  const b = w.d.projects.save(null, { name: "B" }).id;
  const done = Promise.withResolvers<void>();
  w.d.subscribe(e => { if (e.type === "feed" && e.item.kind === "domo" && e.item.projectId === b) done.resolve(); });
  try {
    for (const [i, id] of [a, b, undefined].entries()) {
      const streamed = Promise.withResolvers<void>();
      const stop = w.d.subscribe(e => { if (e.type === "typing" && e.projectId === id && e.delta === `stream ${i}`) streamed.resolve(); });
      w.d.send("hello", undefined, true, [], undefined, id);
      await streamed.promise;
      stop();
    }
    expect(w.d.state()).toMatchObject({ typing: "stream 2", projectStreams: { [a]: { typing: "stream 0" }, [b]: { typing: "stream 1" } } });
    gates[1]!.resolve();
    await done.promise;
    expect(w.d.state().projectStreams).toEqual({ [a]: { typing: "stream 0" } });
    expect(w.d.state().typing).toBe("stream 2");
  } finally {
    gates.forEach(g => g.resolve());
    await w.d.stop();
  }
});

test("canvas rollover stores conversation, conclusions, attachments, and caps the epoch index", () => {
  const note = handoffNote(
    1,
    [
      { seq: 1, at: 1_000, kind: "user", body: "check this log", data: null, origin: { channel: "desktop" }, resolved: false, attachments: [{ id: "att1", name: "err.log", mime: "text/plain", size: 10 }] },
      { seq: 2, at: 2_000, kind: "domo", body: "Fixed it.\nMore details", data: null, origin: { channel: "desktop" }, resolved: false },
    ],
    [
      {
        id: "task:11112222",
        workItemId: "legacy:task:11112222",
        title: "Fix bug",
        origin: { channel: "desktop" },
        via: "domo",
        worker: "coder-1",
        sessionId: "s1",
        summary: "done",
        artifacts: [],
        status: "completed",
        createdAt: 500,
        updatedAt: 2_500,
      },
    ],
    0,
    3_000,
  );
  expect(note).toContain("# Canvas epoch 1 handoff");
  expect(note).toContain("- 00:00 · Fixed it.");
  expect(note).toContain("task:11112222 · Fix bug — completed · coder-1");
  expect(note).toContain("[err.log, attachment att1]");

  let index = "# Memory\n\nPersonal notes.\n";
  for (let e = 1; e <= INDEX_EPOCHS + 2; e++) {
    const p = parseEpochIndex(index, e, "2026-11-18");
    const kept = p.sorted.slice(0, INDEX_EPOCHS).map(([, line]) => line);
    const earlier = p.sorted[INDEX_EPOCHS]?.[0] ?? p.earlier;
    const block = [...kept, ...(earlier ? [`- earlier: notes/canvas-${earlier}.md`] : [])].join(p.newline) + p.newline;
    index = p.before + block + p.after;
  }
  expect(index).toContain("Personal notes.");
  expect(index).toContain("notes/canvas-7.md");
  expect(index).toContain("- earlier: notes/canvas-2.md");
  expect(index).not.toContain("notes/canvas-2.md: handoff");
  expect(index).toContain("notes/canvas-3.md: handoff");
});

test("after rollover, the new canvas session sees recent history and task_report events in the new epoch", async () => {
  const w = await world({
    config: { rollover: { maxMessages: 1, idleMs: 12 * 3_600_000, carry: 10 } },
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "Build feature", instruction: "write feature.txt" } }] },
      { calls: [{ tool: "notify", callId: "n1", args: { body: "on it" } }] },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "task completed" } }] },
    ],
    coders: [[{}, implement("feature.txt", "c1", { summary: "wrote feature.txt" })]],
  });

  const a = w.d.projects.save(null, { name: "A" });
  const b = w.d.projects.save(null, { name: "B" });
  w.d.send("add feature.txt", undefined, true, [], undefined, a.id);
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  expect(task!.id).toBe(dispatchId(w.runtimes.domo.runs[0]!.input.session.id, "d1"));
  w.d.send("thanks", undefined, true, [], undefined, b.id);
  await w.settle();
  const chat = w.d.ctx.canvasFor(a.id);
  expect(chat.current()).toBe("canvas:2");
  expect(w.d.canvas.current()).toBe("canvas:1");

  w.d.coders[0]!.append({ source: "agent_message", dedupeKey: "go", thread: task!.id, payload: { text: "go" }, trusted: true });
  await w.settle();

  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("in_review");
  const lastDomo = w.runtimes.domo.runs.at(-1)!;
  expect(lastDomo.input.session.id).toBe(chat.ctx.domo.read.sessionFor("canvas:2")!);
  expect(lastDomo.input.events[0]!.payload).toMatchObject({ type: "task_report", taskId: task!.id, summary: "wrote feature.txt" });
  expect(w.d.ctx.feed.recent().at(-1)).toMatchObject({ body: "task completed", projectId: a.id });
  expect(w.d.history(null, 10, b.id).feed.map(item => item.body)).toEqual(["thanks", "on it"]);
});
