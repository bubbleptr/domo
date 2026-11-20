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
import { FakeCodex, type TurnScript } from "./codex-fake.ts";
import { FakeClock, Scripted, cleanup, gitRepo, implement, verifyScript, world, type Script } from "./support.ts";

afterEach(cleanup);

const dispatch = (callId: string, title: string, instruction = `do ${title}`): Script => ({
  calls: [{ tool: "dispatch_task", callId, args: { repo: "app", title, instruction } }],
});

const taskFrom = (callId: string) => (input: RunInput) => dispatchId(input.session.id, callId);

type CodexTurn = {
  fake: FakeCodex;
  cwd: string;
  tool(name: string, args?: object): Promise<{ success: boolean; text: string }>;
  escalate(itemId: string, command: string, additionalPermissions?: object): Promise<string>;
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
        async escalate(itemId, command, additionalPermissions) {
          const r = await fake.request("item/commandExecution/requestApproval", {
            threadId,
            turnId: id,
            itemId,
            command: `/bin/zsh -lc '${command}'`,
            cwd: fake.cwd,
            reason: "needs more than the sandbox",
            ...(additionalPermissions ? { additionalPermissions } : {}),
          });
          return r.result.decision;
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

test("when all coders are busy, new tasks queue without a worker and start once a coder finishes", async () => {
  let releaseA = () => {};
  const gateA = new Promise<void>((r) => (releaseA = r));
  const w = await world({
    config: { coders: 1 },
    domo: [dispatch("d1", "First"), dispatch("d2", "Second")],
    coders: [[{ gate: gateA, ...implement("feature.txt", "a") }, implement("feature.txt", "b")]],
    verifier: [verifyScript(), verifyScript()],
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
  expect(viewB.pulse?.commits).toBeNull();
  expect((await inspect(w.d.ctx, { taskId: bId }))[0]!.commits).toBeNull();
  expect(w.runtimes.coders[0]!.runs).toHaveLength(1);

  releaseA();
  await runningA;
  await w.settle();

  expect(w.d.ctx.ledger.get(aId)!.status).toBe("ready_to_merge");
  expect(w.d.ctx.ledger.get(bId)!.status).toBe("ready_to_merge");
  expect(w.d.ctx.ledger.get(bId)!.worker).toBe("coder-1");
  expect(w.runtimes.coders[0]!.runs).toHaveLength(2);
});

test("approval sticky hold keeps a paused coder reserved inside the window so approval resumes A before B", async () => {
  const order: string[] = [];
  const w = await world({
    config: { coders: 1 },
    approvalHoldMs: 120_000,
    domo: [dispatch("d1", "Task A"), dispatch("d2", "Task B")],
    coders: [
      [
        {
          calls: [{ tool: "bash", callId: "b1", args: { command: "echo hi" } }],
        },
        {
          calls: [
            {
              tool: "write",
              callId: "w-a",
              args: (i) => (order.push(i.events.map((e) => (e.payload as { callId?: string; taskId?: string }).taskId ?? e.source).join(",")), { path: "feature.txt", content: "1\n" }),
            },
            { tool: "commit", callId: "c-a", args: { message: "a" } },
            { tool: "submit_for_review", callId: "s-a", args: { summary: "a" } },
          ],
        },
        {
          calls: [
            {
              tool: "write",
              callId: "w-b",
              args: (i) => (order.push(i.events.map((e) => (e.payload as { taskId?: string }).taskId ?? e.source).join(",")), { path: "feature.txt", content: "2\n" }),
            },
            { tool: "commit", callId: "c-b", args: { message: "b" } },
            { tool: "submit_for_review", callId: "s-b", args: { summary: "b" } },
          ],
        },
      ],
    ],
    verifier: [verifyScript(), verifyScript()],
  });

  w.d.send("start A");
  await w.settle();
  const domoSession = w.runtimes.domo.runs[0]!.input.session.id;
  const aId = dispatchId(domoSession, "d1");
  const bId = dispatchId(domoSession, "d2");
  expect(w.d.ctx.ledger.get(aId)!.status).toBe("awaiting_user");

  // Dispatch B while A is awaiting approval: coder-1 stays held for A.
  w.d.send("start B");
  await w.settle();
  expect(w.d.ctx.ledger.get(bId)!.status).toBe("queued");
  expect(w.d.ctx.ledger.get(bId)!.worker).toBeNull();

  // Halfway through the hold window, B still waits.
  w.clock.advance(60_000);
  await w.settle();
  expect(w.d.ctx.ledger.get(bId)!.status).toBe("queued");

  // User approves A within the hold window: A resumes immediately on coder-1, then B follows once A submits.
  await w.d.decide("call:b1", { outcome: "approve" });
  await w.settle();

  expect(order).toEqual(["approval_answer", bId]);
  expect(w.d.ctx.ledger.get(aId)!.status).toBe("ready_to_merge");
  expect(w.d.ctx.ledger.get(bId)!.status).toBe("ready_to_merge");
});

test("when the approval sticky hold expires, queued task B claims the coder while A stays awaiting_user", async () => {
  const w = await world({
    config: { coders: 1 },
    approvalHoldMs: 120_000,
    domo: [dispatch("d1", "Task A"), dispatch("d2", "Task B")],
    coders: [[{ calls: [{ tool: "bash", callId: "b1", args: { command: "echo hi" } }] }, implement()]],
    verifier: [verifyScript()],
  });

  w.d.send("start A");
  await w.settle();
  w.d.send("start B");
  await w.settle();

  const domoSession = w.runtimes.domo.runs[0]!.input.session.id;
  const aId = dispatchId(domoSession, "d1");
  const bId = dispatchId(domoSession, "d2");
  expect(w.d.ctx.ledger.get(bId)!.status).toBe("queued");

  w.clock.advance(120_000);
  await w.settle();

  expect(w.d.ctx.ledger.get(aId)!.status).toBe("awaiting_user");
  expect(w.d.ctx.ledger.get(bId)!.status).toBe("ready_to_merge");
  expect(w.d.ctx.ledger.get(bId)!.worker).toBe("coder-1");
});

test("Codex harness approval sticky hold keeps codex-1 reserved for A inside the window", async () => {
  const network = { network: { enabled: true }, fileSystem: null };
  const w = await world({
    config: { coderRuntime: "codex", coders: 1 },
    approvalHoldMs: 120_000,
    domo: [dispatch("d1", "Codex A"), dispatch("d2", "Codex B")],
    codex: [
      [
        cturn("t1", async (t) => void (await t.escalate("e1", "curl https://example.com", network))),
        cturn("t2", async (t) => {
          expect(await t.escalate("e2", "curl https://example.com", network)).toBe("accept");
          t.write("feature.txt");
          expect((await t.tool("commit", { message: "a" })).success).toBe(true);
          expect((await t.tool("submit_for_review", { summary: "a" })).success).toBe(true);
        }),
        cturn("t3", async (t) => {
          t.write("feature.txt");
          expect((await t.tool("commit", { message: "b" })).success).toBe(true);
          expect((await t.tool("submit_for_review", { summary: "b" })).success).toBe(true);
        }),
      ],
    ],
    verifier: [verifyScript(), verifyScript()],
  });

  w.d.send("start codex A");
  await w.settle();
  const domoSession = w.runtimes.domo.runs[0]!.input.session.id;
  const aId = dispatchId(domoSession, "d1");
  const bId = dispatchId(domoSession, "d2");
  expect(w.d.ctx.ledger.get(aId)!.status).toBe("awaiting_user");

  w.d.send("start codex B");
  await w.settle();
  expect(w.d.ctx.ledger.get(bId)!.status).toBe("queued");

  await w.d.decide("call:e1", { outcome: "approve" });
  await w.settle();

  expect(w.d.ctx.ledger.get(aId)!.status).toBe("ready_to_merge");
  expect(w.d.ctx.ledger.get(bId)!.status).toBe("ready_to_merge");
  const starts = w.runtimes.codex[0]!.calls("turn/start").map((c) => c.input[0].text as string);
  expect(starts[1]).toContain("The user approved");
  expect(starts[2]).toContain("Codex B");
});

test("an ask_user question does NOT hold the coder slot; queued task B starts immediately", async () => {
  const w = await world({
    config: { coders: 1 },
    approvalHoldMs: 120_000,
    domo: [dispatch("d1", "Question A"), dispatch("d2", "Quick B")],
    coders: [[{ calls: [{ tool: "ask_user", callId: "q1", args: { question: "Markdown or plain?" } }] }, implement()]],
    verifier: [verifyScript()],
  });

  w.d.send("start A");
  await w.settle();
  w.d.send("start B");
  await w.settle();

  const domoSession = w.runtimes.domo.runs[0]!.input.session.id;
  const aId = dispatchId(domoSession, "d1");
  const bId = dispatchId(domoSession, "d2");
  expect(w.d.ctx.ledger.get(aId)!.status).toBe("awaiting_user");
  expect(w.d.ctx.ledger.get(bId)!.status).toBe("ready_to_merge");
  expect(w.d.ctx.ledger.get(bId)!.worker).toBe("coder-1");
});

test("queued tasks accept append_task instructions (and taint) and can be discarded cleanly before running", async () => {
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
    verifier: [verifyScript(), verifyScript()],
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

  // Untrusted append while queued propagates taint before dequeue.
  w.d.domo.append({ source: "webhook", dedupeKey: "untrusted", thread: w.d.canvas.current(), payload: { text: "extra" }, trusted: false });
  await w.d.domo.step.worker();

  releaseA();
  await runningA;
  await w.settle();

  expect(w.runtimes.coders[0]!.runs).toHaveLength(2);
  const bEvents = w.runtimes.coders[0]!.runs[1]!.input.events;
  expect(bEvents.map((e) => (e.payload as { type?: string }).type)).toEqual(["task", "instruction"]);
  expect((bEvents[1]!.payload as { text?: string }).text).toBe("also write tests");
  expect(w.d.ctx.ledger.get(bId)!.status).toBe("ready_to_merge");
  expect(w.d.ctx.ledger.get(cId)!.status).toBe("closed");
});

test("queued tasks survive a daemon restart and run once a coder is free", async () => {
  const dir = mkdtempSync(join(tmpdir(), "domo-queue-restart-"));
  const repoPath = await gitRepo(join(dir, "repo"));
  const home = join(dir, "domo");
  const workspacesDir = join(dir, "workspaces");
  const storePath = join(dir, "domo.db");
  const config: DomoConfig = {
    home,
    workspacesDir,
    repos: { app: { path: repoPath, base: "main", delivery: "local", checks: [{ name: "has feature", cmd: "test -f feature.txt" }] } },
    teammates: [{ name: "coder-1", runtime: "pi", model: { provider: "x", modelId: "x" } }],
    coders: 1,
    debounceMs: { domo: 0, coder: 0, verifier: 0 },
    rollover: { ...DEFAULTS.rollover },
    models: { domo: { provider: "x", modelId: "x" }, coder: { provider: "x", modelId: "x" }, verifier: { provider: "x", modelId: "x" } },
    coderRuntime: "pi",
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
      coder: () => new Scripted([{ gate }]),
      verifier: new Scripted(),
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

    // Simulate task 1 finishing (or stop cleanly after releasing) before restart with task 2 still queued.
    release();
    await running;
    d1.ctx.ledger.update(task1Id, { status: "ready_to_merge" });
  } finally {
    await d1.stop();
  }

  const store2 = sqliteStore(storePath);
  const coder2 = new Scripted([implement()]);
  const verifier2 = new Scripted([verifyScript()]);
  const d2 = createDomod({
    store: store2,
    config,
    clock: new FakeClock(),
    runtimes: {
      domo: new Scripted(),
      coder: () => coder2,
      verifier: verifier2,
    },
  });
  try {
    expect(d2.ctx.ledger.get(task2Id)!.status).toBe("queued");
    await d2.sync();
    expect(d2.ctx.ledger.get(task2Id)!.status).toBe("active");
    expect(d2.ctx.ledger.get(task2Id)!.worker).toBe("coder-1");
    await d2.coders[0]!.step.worker();
    await d2.verifier.step.worker();
    await d2.sync();
    expect(d2.ctx.ledger.get(task2Id)!.status).toBe("ready_to_merge");
  } finally {
    await d2.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dynamic scheduling prefers idle coders over coders with open review tasks and skips busy coders", async () => {
  let releaseBusy = () => {};
  const gateBusy = new Promise<void>((r) => (releaseBusy = r));
  const w = await world({
    config: { coders: 2 },
    domo: [dispatch("d1", "First"), {}, dispatch("d2", "Second"), dispatch("d3", "Third")],
    coders: [[implement("feature.txt", "a"), implement("feature.txt", "c")], [{ gate: gateBusy, ...implement("feature.txt", "b") }]],
    verifier: [verifyScript(), verifyScript(), verifyScript()],
  });

  // Task 1 runs to ready_to_merge on coder-1.
  w.d.send("first");
  await w.settle();
  const domoSession = w.runtimes.domo.runs[0]!.input.session.id;
  const t1Id = dispatchId(domoSession, "d1");
  expect(w.d.ctx.ledger.get(t1Id)!.worker).toBe("coder-1");
  expect(w.d.ctx.ledger.get(t1Id)!.status).toBe("ready_to_merge");

  // Task 2 prefers coder-2 (0 open tasks vs coder-1's 1 ready_to_merge task) and stays running on it.
  w.d.send("second");
  await w.d.domo.step.worker();
  const t2Id = dispatchId(domoSession, "d2");
  expect(w.d.ctx.ledger.get(t2Id)!.worker).toBe("coder-2");
  const runningB = w.d.coders[1]!.step.worker();
  await w.runtimes.coders[1]!.started(1);

  // Task 3 skips busy coder-2 and goes to free coder-1 even though coder-1 already owns t1 (ready_to_merge).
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
    domo: [dispatch("d1", "Old approval")],
    coders: [[{ calls: [{ tool: "bash", callId: "old-b1", args: { command: "echo hi" } }] }]],
  });

  w.d.send("start old task");
  await w.settle();

  for (let i = 0; i < 210; i++) {
    w.d.ctx.feed.add(`filler:${i}`, "notice", `notice ${i}`);
  }

  const snap = w.d.state();
  expect(snap.feed).toHaveLength(200);
  expect(snap.feed.some((f) => f.data?.id === "call:old-b1")).toBe(false);
  expect(snap.openDecisions?.map((f) => f.data?.id)).toEqual(["call:old-b1"]);

  await w.d.decide("call:old-b1", { outcome: "deny", text: "skip" });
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
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { repo: "app", title: "A1", instruction: "one", worker: "alice" } }] },
      { calls: [{ tool: "dispatch_task", callId: "d2", args: { repo: "app", title: "A2 pinned", instruction: "two", worker: "alice" } }] },
      { calls: [{ tool: "dispatch_task", callId: "d3", args: { repo: "app", title: "B1 unpinned", instruction: "three" } }] },
    ],
    coders: [[{ gate: gateAlice, ...implement("feature.txt", "a1") }, implement("feature.txt", "a2")], [implement("feature.txt", "b1")]],
    verifier: [verifyScript(), verifyScript(), verifyScript()],
  });

  w.d.send("start a1");
  await w.d.domo.step.worker();
  const domoSession = w.runtimes.domo.runs[0]!.input.session.id;
  const a1Id = dispatchId(domoSession, "d1");
  expect(w.d.ctx.ledger.get(a1Id)).toMatchObject({ status: "active", worker: "alice" });
  const runningAlice = w.d.coders[0]!.step.worker();
  await w.runtimes.coders[0]!.started(1);

  // Task A2 is pinned to busy alice: stays queued with worker="alice" and pulse.queuedOn="alice".
  w.d.send("start a2 pinned to alice");
  await w.d.domo.step.worker();
  const a2Id = dispatchId(domoSession, "d2");
  expect(w.d.ctx.ledger.get(a2Id)).toMatchObject({ status: "queued", worker: "alice" });
  expect(w.d.state().tasks.find((t) => t.id === a2Id)!.pulse?.queuedOn).toBe("alice");

  // Task B1 (unpinned) does NOT wait behind A2: it immediately takes free bob.
  w.d.send("start unpinned b1");
  await w.d.domo.step.worker();
  const b1Id = dispatchId(domoSession, "d3");
  expect(w.d.ctx.ledger.get(b1Id)).toMatchObject({ status: "active", worker: "bob" });
  await w.d.coders[1]!.step.worker();
  await w.d.verifier.step.worker();
  expect(w.d.ctx.ledger.get(b1Id)!.status).toBe("ready_to_merge");
  expect(w.d.ctx.ledger.get(a2Id)!.status).toBe("queued");

  // Once alice finishes A1, pinned A2 runs on alice.
  releaseAlice();
  await runningAlice;
  await w.settle();
  expect(w.d.ctx.ledger.get(a1Id)!.status).toBe("ready_to_merge");
  expect(w.d.ctx.ledger.get(a2Id)).toMatchObject({ status: "ready_to_merge", worker: "alice" });
});

test("upgrading into a new roster retains legacy workers with active/closing tasks as drain-only without taking new work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "domo-upgrade-drain-"));
  try {
    const repoPath = await gitRepo(join(dir, "repo"));
    const home = join(dir, "domo");
    const workspacesDir = join(dir, "workspaces");
    const storePath = join(dir, "domo.db");
    const m = { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" };
    const piConfig: DomoConfig = {
      home,
      workspacesDir,
      repos: { app: { path: repoPath, base: "main", delivery: "local", checks: [{ name: "has feature", cmd: "test -f feature.txt" }] } },
      teammates: [{ name: "coder-1", runtime: "pi", model: m }],
      coders: 1,
      debounceMs: { domo: 0, coder: 0, verifier: 0 },
      rollover: { ...DEFAULTS.rollover },
      models: { domo: m, coder: m, verifier: m },
      coderRuntime: "pi",
      codex: { ...DEFAULTS.codex },
    };
    const codexConfig: DomoConfig = {
      ...piConfig,
      home: join(dir, "domo-codex"),
      teammates: [{ name: "codex-1", runtime: "codex", codex: { effort: "high" } }],
      coderRuntime: "codex",
      models: { domo: m, verifier: m },
    };

    // Direction 1: old Pi task (`coder-1`) awaiting approval survives upgrade into Codex-only roster (`codex-1`).
    mkdirSync(piConfig.home, { recursive: true });
    writeFileSync(join(piConfig.home, "config.json"), JSON.stringify({ ...piConfig, home: undefined }));
    const s1 = sqliteStore(storePath);
    const d1 = createDomod({
      store: s1,
      config: piConfig,
      clock: new FakeClock(),
      runtimes: {
        domo: new Scripted([dispatch("d1", "Legacy Pi task")]),
        coder: () => new Scripted([{ calls: [{ tool: "bash", callId: "b1", args: { command: "echo hi" } }] }]),
        verifier: new Scripted(),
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
        await t.tool("commit", { message: "codex" });
        await t.tool("submit_for_review", { summary: "codex ready" });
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
          { calls: [{ tool: "dispatch_task", callId: "d-bad", args: { repo: "app", title: "Pin retired", instruction: "x", worker: "coder-1" } }] },
          dispatch("d2", "New Codex task"),
        ]),
        coder: () => new Scripted([implement("feature.txt", "drain-pi")]),
        verifier: new Scripted([verifyScript(), verifyScript()]),
      },
      codex: { runtime: () => codexRt1, status: { get: async () => ({ status: "ready", models: [], defaultModel: null }), invalidate: () => {} }, changed: () => {}, stop: () => codexRt1.stop() },
    });
    expect(d2.coders.map((c) => c.name).sort()).toEqual(["coder-1", "codex-1"]);

    // Unrelated settings save must not be blocked by drain-only `coder-1`.
    expect(
      d2.settings.save({
        repos: { app: { ...codexConfig.repos.app!, checks: [{ name: "has feature", cmd: "test -f feature.txt" }, { name: "readme", cmd: "test -f README.md" }] } },
        teammates: codexConfig.teammates,
        models: codexConfig.models,
      }),
    ).toEqual({ errors: [], restartRequired: false });

    // Targeting retired `coder-1` explicitly is refused; new unpinned task goes only to `codex-1`.
    d2.send("try retired worker");
    await d2.domo.step.worker();
    expect((d2.ctx.ledger.list().find((t) => t.title === "Pin retired"))).toBeUndefined();
    d2.send("new unpinned task");
    await d2.domo.step.worker();
    const tCodexId = d2.ctx.ledger.list().find((t) => t.title === "New Codex task")!.id;
    expect(d2.ctx.ledger.get(tCodexId)!.worker).toBe("codex-1");

    // Draining legacy `coder-1` still answers its card, verifies, and closes cleanly.
    await d2.decide("call:b1", { outcome: "approve" });
    for (let i = 0; i < 6; i++) {
      for (const a of [d2.domo, ...d2.coders, d2.verifier]) await a.step.worker();
      await d2.sync();
    }
    expect(d2.ctx.ledger.get(tPiId)!.status).toBe("ready_to_merge");
    await d2.discardTask(tPiId);
    expect(d2.ctx.ledger.get(tPiId)!.status).toBe("closed");

    // Direction 2: keep a legacy active `codex-1` task alive across upgrade back to Pi-only roster (`coder-1`).
    const legacyCodexTask = d2.ctx.ledger.insert({
      id: "task:legcodex",
      repo: "app",
      title: "Legacy Codex closing",
      origin: { channel: "desktop" },
      worker: "codex-1",
      trusted: true,
      branch: "domo/legcodex",
      status: "active",
    });
    await d2.stop();
    s2.close();

    const s3 = sqliteStore(storePath);
    const fakeDrainCodex = new FakeCodex();
    fakeDrainCodex.turns.push(
      cturn("t-drain", async (t) => {
        t.write("feature.txt", "drained\n");
        await t.tool("commit", { message: "drained" });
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
        coder: () => new Scripted(),
        verifier: new Scripted([verifyScript()]),
      },
      codex: { runtime: () => drainCodexRt, status: { get: async () => ({ status: "ready", models: [], defaultModel: null }), invalidate: () => {} }, changed: () => {}, stop: () => drainCodexRt.stop() },
    });
    expect(d3.coders.map((c) => c.name).sort()).toEqual(["coder-1", "codex-1"]);
    d3.send("finish legacy codex");
    for (let i = 0; i < 6; i++) {
      for (const a of [d3.domo, ...d3.coders, d3.verifier]) await a.step.worker();
      await d3.sync();
    }
    expect(d3.ctx.ledger.get(legacyCodexTask.id)!.status).toBe("ready_to_merge");
    await d3.discardTask(legacyCodexTask.id);
    expect(existsSync(join(workspacesDir, "tasks", "app", "legcodex"))).toBe(false);
    await d3.stop();
    s3.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
