import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteStore, type RunInput } from "@aoa-dev/sdk";
import { createDomod } from "../src/app/domod.ts";
import { dispatchId, inspect } from "../src/app/tasks.ts";
import { CODEX_CODER_PROMPT } from "../src/app/kitchen.ts";
import { codexRuntime } from "../src/codex/runtime.ts";
import { DEFAULTS, type DomoConfig } from "../src/config.ts";
import { FakeCodex } from "./codex-fake.ts";
import { FakeClock, Scripted, ScriptedHarness, cleanup, implement, world, type Script } from "./support.ts";

afterEach(cleanup);

const dispatch = (callId: string, title: string, instruction = `do ${title}`): Script => ({
  calls: [{ tool: "dispatch_task", callId, args: { title, instruction } }],
});

const taskFrom = (callId: string) => (input: RunInput) => dispatchId(input.session.id, callId);

type CodexTurn = {
  fake: FakeCodex;
  cwd: string;
  tool(name: string, args?: object): Promise<{ success: boolean; text: string }>;
  write(path: string, content?: string): void;
};

let callSeq = 0;

function cturn(id: string, steps: (t: CodexTurn) => Promise<void>, o: { status?: string; until?: (fake: FakeCodex) => Promise<void> } = {}) {
  return {
    id,
    script: async (fake: FakeCodex, start: { threadId: string }) => {
      const threadId = start.threadId;
      fake.notify("turn/started", { threadId, turn: { id, items: [], status: "inProgress", error: null } });
      const t: CodexTurn = {
        fake,
        cwd: fake.cwd,
        async tool(name, args = {}) {
          const r = await fake.request("item/tool/call", { threadId, turnId: id, callId: `call-${++callSeq}`, namespace: null, tool: name, arguments: args });
          return { success: r.result.success, text: r.result.contentItems[0].text };
        },
        write(path, content = "done\n") {
          writeFileSync(join(fake.cwd, path), content);
        },
      };
      await steps(t);
      await o.until?.(fake);
      fake.notify("turn/completed", { threadId, turn: { id, items: [], status: o.status ?? "completed", error: null } });
    },
  };
}

test("when all teammates are busy, new tasks queue without a worker and start once a teammate finishes", async () => {
  let releaseA = () => {};
  const gateA = new Promise<void>((r) => (releaseA = r));
  const w = await world({
    config: { coders: 1 },
    domo: [dispatch("d1", "First"), dispatch("d2", "Second")],
    coders: [[{ gate: gateA, ...implement("feature.txt", "a") }, implement("feature.txt", "b")]],
  });

  w.d.send("first task");
  await w.d.domo.step.worker();
  const aId = dispatchId(w.runtimes.domo.runs[0]!.input.session.id, "d1");
  const runningA = w.d.coders[0]!.step.worker();
  await w.runtimes.coders[0]!.started(1);

  w.d.send("second task");
  await w.d.domo.step.worker();
  await w.d.sync();
  const bId = dispatchId(w.runtimes.domo.runs[0]!.input.session.id, "d2");

  const bQueued = w.d.ctx.ledger.get(bId)!;
  expect(bQueued.status).toBe("queued");
  expect(bQueued.worker).toBeNull();
  const viewB = w.d.state().tasks.find((t) => t.id === bId)!;
  expect(viewB.status).toBe("queued");
  expect(viewB.worker).toBeNull();
  expect((await inspect(w.d.ctx, { taskId: bId }))[0]!.status).toBe("queued");
  expect(w.runtimes.coders[0]!.runs).toHaveLength(1);

  releaseA();
  await runningA;
  await w.settle();

  expect(w.d.ctx.ledger.get(aId)!.status).toBe("in_review");
  expect(w.d.ctx.ledger.get(bId)!.status).toBe("in_review");
  expect(w.d.ctx.ledger.get(bId)!.worker).toBe("coder-1");
  expect(w.runtimes.coders[0]!.runs).toHaveLength(2);
});

test("an ask_user question or in_review task does NOT hold the teammate slot; queued task B starts immediately", async () => {
  const w = await world({
    config: { coders: 1 },
    domo: [dispatch("d1", "Question A"), dispatch("d2", "Quick B")],
    coders: [[{ calls: [{ tool: "ask_user", callId: "q1", args: { question: "Markdown or plain?" } }] }, implement()]],
  });

  w.d.send("start A");
  await w.settle();
  w.d.send("start B");
  await w.settle();

  const domoSession = w.runtimes.domo.runs[0]!.input.session.id;
  const aId = dispatchId(domoSession, "d1");
  const bId = dispatchId(domoSession, "d2");
  expect(w.d.ctx.ledger.get(aId)!.status).toBe("awaiting_user");
  expect(w.d.ctx.ledger.get(bId)!.status).toBe("in_review");
  expect(w.d.ctx.ledger.get(bId)!.worker).toBe("coder-1");
});

test("queued tasks accept append_task instructions and can be discarded cleanly before running", async () => {
  let releaseA = () => {};
  const gateA = new Promise<void>((r) => (releaseA = r));
  const w = await world({
    config: { coders: 1 },
    domo: [
      dispatch("d1", "Active"),
      dispatch("d2", "Queued append"),
      { calls: [{ tool: "append_task", callId: "a2", args: (i) => ({ taskId: taskFrom("d2")(i), instruction: "also write tests" }) }] },
      dispatch("d3", "Queued discard"),
    ],
    coders: [[{ gate: gateA, ...implement("a.txt", "a") }, implement()]],
  });

  w.d.send("first");
  await w.d.domo.step.worker();
  const runningA = w.d.coders[0]!.step.worker();
  await w.runtimes.coders[0]!.started(1);

  w.d.send("second");
  await w.d.domo.step.worker();
  const domoSession = w.runtimes.domo.runs[0]!.input.session.id;
  const bId = dispatchId(domoSession, "d2");

  w.d.send("append to second");
  await w.d.domo.step.worker();
  expect(w.d.ctx.ledger.get(bId)!.status).toBe("queued");

  w.d.send("third");
  await w.d.domo.step.worker();
  const cId = dispatchId(domoSession, "d3");
  expect(w.d.ctx.ledger.get(cId)!.status).toBe("queued");
  await w.d.discardTask(cId);
  expect(w.d.ctx.ledger.get(cId)!.status).toBe("closed");

  releaseA();
  await runningA;
  await w.settle();

  expect(w.runtimes.coders[0]!.runs).toHaveLength(2);
  const bEvents = w.runtimes.coders[0]!.runs[1]!.input.events;
  expect(bEvents.map((e) => (e.payload as { type?: string }).type)).toEqual(["task", "instruction"]);
  expect((bEvents[1]!.payload as { text?: string }).text).toBe("also write tests");
  expect(w.d.ctx.ledger.get(bId)!.status).toBe("in_review");
  expect(w.d.ctx.ledger.get(cId)!.status).toBe("closed");
});

test("append_task resumes an in_review or completed task in its persistent workspace and refuses a closed task", async () => {
  const w = await world({
    config: { coders: 1 },
    domo: [
      dispatch("d1", "Build report"),
      {},
      { calls: [{ tool: "append_task", callId: "a1", args: (i) => ({ taskId: taskFrom("d1")(i), instruction: "add chart section" }) }] },
      {},
      dispatch("d2", "To close"),
      {},
      { calls: [{ tool: "discard_task", callId: "dc2", args: (i) => ({ taskId: taskFrom("d2")(i) }) }] },
      { calls: [{ tool: "append_task", callId: "a2", args: (i) => ({ taskId: taskFrom("d2")(i), instruction: "too late" }) }] },
    ],
    coders: [
      [
        implement("report.md", "c1", { summary: "v1" }),
        implement("chart.png", "c2", { summary: "v2 with chart" }),
        implement("extra.txt", "c3", { summary: "done" }),
      ],
    ],
  });

  w.d.send("build report");
  await w.d.domo.step.worker();
  w.clock.advance(5_000);
  await w.settle();
  const domoSession = w.runtimes.domo.runs[0]!.input.session.id;
  const d1Id = dispatchId(domoSession, "d1");
  expect(w.d.ctx.ledger.get(d1Id)).toMatchObject({ status: "in_review", summary: "v1" });

  const notices = () => w.d.state().feed.filter((item) => item.kind === "notice").map((item) => item.body);
  const dispatched = "Dispatched · Build report · coder-1";
  const firstDone = "Done · Build report · 12s";
  expect(notices()).toEqual([dispatched]);
  w.clock.advance(7_000);
  await w.d.completeTask(d1Id);
  expect(w.d.ctx.ledger.get(d1Id)!.status).toBe("completed");

  expect(notices()).toEqual([dispatched, firstDone]);
  w.clock.advance(3_600_000);
  w.d.send("add a chart section to it");
  await w.d.domo.step.worker();
  w.clock.advance(60_000);
  await w.settle();
  expect(w.d.ctx.ledger.get(d1Id)).toMatchObject({ status: "in_review", summary: "v2 with chart", worker: "coder-1" });
  expect(notices()).toEqual([dispatched, firstDone]);
  w.clock.advance(18_000);
  await w.d.completeTask(d1Id);
  await expect(w.d.completeTask(d1Id)).rejects.toThrow("only tasks in review");
  expect(notices()).toEqual([dispatched, firstDone, "Done · Build report · 1m18s"]);
  expect(existsSync(join(w.config.workspacesDir, "agents", "coder-1", "report.md"))).toBe(true);
  expect(existsSync(join(w.config.workspacesDir, "agents", "coder-1", "chart.png"))).toBe(true);

  w.d.send("start another");
  await w.settle();
  w.d.send("discard it");
  await w.settle();
  const d2Id = dispatchId(domoSession, "d2");
  expect(w.d.ctx.ledger.get(d2Id)!.status).toBe("closed");

  w.d.send("append to closed");
  await w.settle();
  expect(w.runtimes.domo.runs.at(-1)!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("closed") });
});

test("queued tasks survive a daemon restart and run once a teammate is free", async () => {
  const dir = mkdtempSync(join(tmpdir(), "domo-queue-restart-"));
  const home = join(dir, "domo");
  const workspacesDir = join(dir, "workspaces");
  const storePath = join(dir, "domo.db");
  const config: DomoConfig = {
    home,
    workspacesDir,
    teammates: [{ name: "coder-1", runtime: "pi", model: { provider: "x", modelId: "x" } }],
    coders: 1,
    debounceMs: { domo: 0, coder: 0 },
    rollover: { ...DEFAULTS.rollover },
    experimental: { ...DEFAULTS.experimental },
    models: { domo: { provider: "x", modelId: "x" }, coder: { provider: "x", modelId: "x" } },
    coderRuntime: "pi",
    pi: {},
    codex: { ...DEFAULTS.codex },
  };
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let task2Id = "";

  const store1 = sqliteStore(storePath);
  const d1 = createDomod({
    store: store1,
    config,
    clock: new FakeClock(),
    runtimes: {
      domo: new Scripted([dispatch("d1", "A"), dispatch("d2", "B")]),
    },
    pi: {
      runtime: () => new ScriptedHarness([{ gate }]),
      status: { get: async () => ({ status: "ready", models: [], defaultModel: null }), invalidate: () => {} },
      changed: () => {},
      stop: async () => {},
    },
  });
  try {
    d1.send("one");
    await d1.domo.step.worker();
    const session = d1.domo.read.sessions()[0]!.id;
    const task1Id = dispatchId(session, "d1");
    const running = d1.coders[0]!.step.worker();
    d1.send("two");
    await d1.domo.step.worker();
    task2Id = dispatchId(session, "d2");
    expect(d1.ctx.ledger.get(task2Id)!.status).toBe("queued");

    release();
    await running;
    d1.ctx.ledger.update(task1Id, { status: "completed" });
  } finally {
    await d1.stop();
  }

  const store2 = sqliteStore(storePath);
  const coder2 = new ScriptedHarness([implement()]);
  const d2 = createDomod({
    store: store2,
    config,
    clock: new FakeClock(),
    runtimes: {
      domo: new Scripted(),
    },
    pi: {
      runtime: () => coder2,
      status: { get: async () => ({ status: "ready", models: [], defaultModel: null }), invalidate: () => {} },
      changed: () => {},
      stop: async () => {},
    },
  });
  try {
    expect(d2.ctx.ledger.get(task2Id)!.status).toBe("queued");
    await d2.sync();
    expect(d2.ctx.ledger.get(task2Id)!.status).toBe("active");
    expect(d2.ctx.ledger.get(task2Id)!.worker).toBe("coder-1");
    await d2.coders[0]!.step.worker();
    await d2.sync();
    expect(d2.ctx.ledger.get(task2Id)!.status).toBe("in_review");
  } finally {
    await d2.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dynamic scheduling prefers idle teammates over teammates with open tasks and skips busy teammates", async () => {
  let releaseBusy = () => {};
  const gateBusy = new Promise<void>((r) => (releaseBusy = r));
  const w = await world({
    config: { coders: 2 },
    domo: [dispatch("d1", "First"), dispatch("d2", "Second"), dispatch("d3", "Third")],
    coders: [
      [{ calls: [{ tool: "ask_user", callId: "q1", args: { question: "Need input?" } }] }, implement("feature.txt", "c")],
      [{ gate: gateBusy, ...implement("feature.txt", "b") }],
    ],
  });

  // Task 1 pauses on coder-1 in `awaiting_user` (1 open task).
  w.d.send("first");
  await w.settle();
  const domoSession = w.runtimes.domo.runs[0]!.input.session.id;
  const t1Id = dispatchId(domoSession, "d1");
  expect(w.d.ctx.ledger.get(t1Id)!.worker).toBe("coder-1");
  expect(w.d.ctx.ledger.get(t1Id)!.status).toBe("awaiting_user");

  // Task 2 prefers coder-2 (0 open tasks vs coder-1's 1 open task) and stays active on it.
  w.d.send("second");
  await w.d.domo.step.worker();
  const t2Id = dispatchId(domoSession, "d2");
  expect(w.d.ctx.ledger.get(t2Id)!.worker).toBe("coder-2");
  const runningB = w.d.coders[1]!.step.worker();
  await w.runtimes.coders[1]!.started(1);

  // Task 3 skips busy coder-2 and goes to free coder-1 even though coder-1 owns paused t1.
  w.d.send("third");
  await w.d.domo.step.worker();
  const t3Id = dispatchId(domoSession, "d3");
  expect(w.d.ctx.ledger.get(t3Id)!.worker).toBe("coder-1");
  expect(w.d.ctx.ledger.get(t3Id)!.status).toBe("active");

  releaseBusy();
  await runningB;
  await w.settle();
});

test("state().openDecisions keeps unresolved decisions older than the 200-item feed window", async () => {
  const w = await world({
    domo: [dispatch("d1", "Old question")],
    coders: [[{ calls: [{ tool: "ask_user", callId: "old-q1", args: { question: "Keep logs?" } }] }]],
  });

  w.d.send("start old task");
  await w.settle();

  for (let i = 0; i < 210; i++) {
    w.d.ctx.feed.add(`filler:${i}`, "notice", `notice ${i}`);
  }

  const snap = w.d.state();
  expect(snap.feed).toHaveLength(200);
  expect(snap.feed.some((f) => f.data?.id === "call:old-q1")).toBe(false);
  expect(snap.openDecisions?.map((f) => f.data?.id)).toEqual(["call:old-q1"]);

  await w.d.decide("call:old-q1", { outcome: "reply", text: "yes" });
  expect(w.d.state().openDecisions).toEqual([]);
});

test("pinned task waits for its named teammate without blocking unpinned tasks on other free teammates", async () => {
  let releaseAlice = () => {};
  const gateAlice = new Promise<void>((r) => (releaseAlice = r));
  const model = { provider: "x", modelId: "x" };
  const w = await world({
    config: {
      teammates: [
        { name: "alice", description: "Backend", runtime: "pi", model },
        { name: "bob", description: "Frontend", runtime: "pi", model },
      ],
    },
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "A1", instruction: "one", worker: "alice" } }] },
      { calls: [{ tool: "dispatch_task", callId: "d2", args: { title: "A2 pinned", instruction: "two", worker: "alice" } }] },
      { calls: [{ tool: "dispatch_task", callId: "d3", args: { title: "B1 unpinned", instruction: "three" } }] },
    ],
    coders: [[{ gate: gateAlice, ...implement("feature.txt", "a1") }, implement("feature.txt", "a2")], [implement("feature.txt", "b1")]],
  });

  w.d.send("start a1");
  await w.d.domo.step.worker();
  const domoSession = w.runtimes.domo.runs[0]!.input.session.id;
  const a1Id = dispatchId(domoSession, "d1");
  expect(w.d.ctx.ledger.get(a1Id)).toMatchObject({ status: "active", worker: "alice" });
  const runningAlice = w.d.coders[0]!.step.worker();
  await w.runtimes.coders[0]!.started(1);

  w.d.send("start a2 pinned to alice");
  await w.d.domo.step.worker();
  const a2Id = dispatchId(domoSession, "d2");
  expect(w.d.ctx.ledger.get(a2Id)).toMatchObject({ status: "queued", worker: "alice" });
  expect(w.d.state().tasks.find((t) => t.id === a2Id)!.pulse?.queuedOn).toBe("alice");

  w.d.send("start unpinned b1");
  await w.d.domo.step.worker();
  const b1Id = dispatchId(domoSession, "d3");
  expect(w.d.ctx.ledger.get(b1Id)).toMatchObject({ status: "active", worker: "bob" });
  await w.d.coders[1]!.step.worker();
  await w.d.sync();
  expect(w.d.ctx.ledger.get(b1Id)!.status).toBe("in_review");
  expect(w.d.ctx.ledger.get(a2Id)!.status).toBe("queued");

  releaseAlice();
  await runningAlice;
  await w.settle();
  expect(w.d.ctx.ledger.get(a1Id)!.status).toBe("in_review");
  expect(w.d.ctx.ledger.get(a2Id)).toMatchObject({ status: "in_review", worker: "alice" });
});

test("upgrading into a new roster retains legacy workers with active/awaiting tasks as drain-only without taking new work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "domo-upgrade-drain-"));
  try {
    const home = join(dir, "domo");
    const workspacesDir = join(dir, "workspaces");
    const storePath = join(dir, "domo.db");
    const m = { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" };
    const piConfig: DomoConfig = {
      home,
      workspacesDir,
      teammates: [{ name: "coder-1", runtime: "pi", model: m }],
      coders: 1,
      debounceMs: { domo: 0, coder: 0 },
      rollover: { ...DEFAULTS.rollover },
      experimental: { ...DEFAULTS.experimental },
      models: { domo: m, coder: m },
      coderRuntime: "pi",
      pi: {},
      codex: { ...DEFAULTS.codex },
    };
    const codexConfig: DomoConfig = {
      ...piConfig,
      home: join(dir, "domo-codex"),
      teammates: [{ name: "codex-1", runtime: "codex", codex: { effort: "high" } }],
      coderRuntime: "codex",
      models: { domo: m },
    };

    // Direction 1: old Pi task (`coder-1`) awaiting question survives upgrade into Codex-only roster (`codex-1`).
    mkdirSync(piConfig.home, { recursive: true });
    writeFileSync(join(piConfig.home, "config.json"), JSON.stringify({ ...piConfig, home: undefined }));
    const s1 = sqliteStore(storePath);
    const d1 = createDomod({
      store: s1,
      config: piConfig,
      clock: new FakeClock(),
      runtimes: {
        domo: new Scripted([dispatch("d1", "Legacy Pi task")]),
      },
      pi: {
        runtime: () => new ScriptedHarness([{ calls: [{ tool: "ask_user", callId: "q1", args: { question: "Proceed?" } }] }]),
        status: { get: async () => ({ status: "ready", models: [], defaultModel: null }), invalidate: () => {} },
        changed: () => {},
        stop: async () => {},
      },
    });
    d1.send("start pi task");
    await d1.domo.step.worker();
    await d1.coders[0]!.step.worker();
    await d1.sync();
    const domoSession = d1.domo.read.sessions()[0]!.id;
    const tPiId = dispatchId(domoSession, "d1");
    expect(d1.ctx.ledger.get(tPiId)).toMatchObject({ status: "awaiting_user", worker: "coder-1" });
    await d1.stop();
    s1.close();

    mkdirSync(codexConfig.home, { recursive: true });
    writeFileSync(join(codexConfig.home, "config.json"), JSON.stringify({ ...codexConfig, home: undefined }));
    const s2 = sqliteStore(storePath);
    const fakeCodex1 = new FakeCodex();
    fakeCodex1.turns.push(
      cturn("t-new", async (t) => {
        t.write("feature.txt", "from codex\n");
        await t.tool("submit_for_review", { summary: "codex done" });
      }),
    );
    const codexRt1 = codexRuntime({
      codexHome: join(dir, "codex-home-1"),
      denyPaths: [codexConfig.home],
      auth: { kind: "apiKey", apiKey: "sk-test" },
      developerInstructions: CODEX_CODER_PROMPT,
      spawn: () => fakeCodex1,
    });
    const d2 = createDomod({
      store: s2,
      config: codexConfig,
      clock: new FakeClock(),
      runtimes: {
        domo: new Scripted([
          { calls: [{ tool: "dispatch_task", callId: "d-bad", args: { title: "Pin retired", instruction: "x", worker: "coder-1" } }] },
          dispatch("d2", "New Codex task"),
        ]),
      },
      pi: {
        runtime: () => new ScriptedHarness([implement("feature.txt", "drain-pi")]),
        status: { get: async () => ({ status: "ready", models: [], defaultModel: null }), invalidate: () => {} },
        changed: () => {},
        stop: async () => {},
      },
      codex: { runtime: () => codexRt1, status: { get: async () => ({ status: "ready", models: [], defaultModel: null }), invalidate: () => {} }, changed: () => {}, stop: () => codexRt1.stop() },
    });
    expect(d2.coders.map((c) => c.name).sort()).toEqual(["coder-1", "codex-1"]);

    expect(
      d2.settings.save({
        teammates: codexConfig.teammates,
        models: codexConfig.models,
      }),
    ).toEqual({ errors: [], restartRequired: false });

    d2.send("try retired worker");
    await d2.domo.step.worker();
    expect(d2.ctx.ledger.list().find((t) => t.title === "Pin retired")).toBeUndefined();
    d2.send("new unpinned task");
    await d2.domo.step.worker();
    const tCodexId = d2.ctx.ledger.list().find((t) => t.title === "New Codex task")!.id;
    expect(d2.ctx.ledger.get(tCodexId)!.worker).toBe("codex-1");

    await d2.decide("call:q1", { outcome: "reply", text: "yes" });
    for (let i = 0; i < 6; i++) {
      for (const a of [d2.domo, ...d2.coders]) await a.step.worker();
      await d2.sync();
    }
    expect(d2.ctx.ledger.get(tPiId)!.status).toBe("in_review");
    await d2.discardTask(tPiId);
    expect(d2.ctx.ledger.get(tPiId)!.status).toBe("closed");

    // Direction 2: keep a legacy active `codex-1` task alive across upgrade back to Pi-only roster (`coder-1`).
    const legacyCodexTask = d2.ctx.ledger.insert({
      id: "task:legcodex",
      title: "Legacy Codex closing",
      origin: { channel: "desktop" },
      worker: "codex-1",
      status: "active",
    });
    await d2.stop();
    s2.close();

    const s3 = sqliteStore(storePath);
    const fakeDrainCodex = new FakeCodex();
    fakeDrainCodex.turns.push(
      cturn("t-drain", async (t) => {
        t.write("feature.txt", "drained\n");
        await t.tool("submit_for_review", { summary: "drained" });
      }),
    );
    const drainCodexRt = codexRuntime({
      codexHome: join(dir, "codex-home-2"),
      denyPaths: [piConfig.home],
      auth: { kind: "apiKey", apiKey: "sk-test" },
      developerInstructions: CODEX_CODER_PROMPT,
      spawn: () => fakeDrainCodex,
    });
    const d3 = createDomod({
      store: s3,
      config: piConfig,
      clock: new FakeClock(),
      runtimes: {
        domo: new Scripted([{ calls: [{ tool: "append_task", callId: "a-leg", args: { taskId: legacyCodexTask.id, instruction: "finish up" } }] }]),
      },
      pi: {
        runtime: () => new ScriptedHarness(),
        status: { get: async () => ({ status: "ready", models: [], defaultModel: null }), invalidate: () => {} },
        changed: () => {},
        stop: async () => {},
      },
      codex: { runtime: () => drainCodexRt, status: { get: async () => ({ status: "ready", models: [], defaultModel: null }), invalidate: () => {} }, changed: () => {}, stop: () => drainCodexRt.stop() },
    });
    expect(d3.coders.map((c) => c.name).sort()).toEqual(["coder-1", "codex-1"]);
    d3.send("finish legacy codex");
    for (let i = 0; i < 6; i++) {
      for (const a of [d3.domo, ...d3.coders]) await a.step.worker();
      await d3.sync();
    }
    expect(d3.ctx.ledger.get(legacyCodexTask.id)!.status).toBe("in_review");
    await d3.discardTask(legacyCodexTask.id);
    expect(d3.ctx.ledger.get(legacyCodexTask.id)!.status).toBe("closed");
    await d3.stop();
    s3.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
