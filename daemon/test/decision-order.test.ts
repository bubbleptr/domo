import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { sqliteStore } from "@aoa-dev/sdk";
import { createDomod } from "../src/app/domod.ts";
import { migrate } from "../src/infra/tables.ts";
import { AlreadyDecided, type DecisionCard } from "../src/domain/decision.ts";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

const bash = { tool: "bash", callId: "approval", args: { command: "echo ok" } };
const notify = { tool: "notify", callId: "explain", args: { body: "Please approve the command." } };

test("the first domo bubble precedes its bash approval in the feed and live stream", async () => {
  const followUp = { tool: "notify", callId: "more", args: { body: "More details." } };
  const w = await world({
    classify: async () => "unsure",
    domo: [{
      async run(input) {
        await input.tools.find((t) => t.name === "bash")!.invoke(bash.callId, bash.args);
        w.clock.advance(60_000);
      },
      calls: [notify, followUp],
    }],
  });
  const seen: string[] = [];
  w.d.subscribe((e) => {
    if (e.type === "feed") seen.push(e.item.kind);
  });
  w.d.send("run the command");
  await w.d.domo.step.worker();
  await w.d.sync();
  await w.settle();
  const { feed } = w.d.state();
  const bubble = feed.find((i) => i.body === notify.args.body)!;
  const approval = feed.find((i) => i.data?.tag === "Approval")!;
  expect(bubble.seq).toBeLessThan(approval.seq);
  expect(seen).toEqual(["user", "domo", "decision", "domo"]);
  await w.d.decide(approval.data!.id, { outcome: "deny" });
  await expect(w.d.decide(approval.data!.id, { outcome: "deny" })).rejects.toBeInstanceOf(AlreadyDecided);
});

test("a teammate harness approval follows the explanation from the dispatching turn", async () => {
  const question = "Allow the teammate to continue?";
  const w = await world({
    domo: [{
      async run(input) {
        await input.tools.find((t) => t.name === "dispatch_task")!.invoke("dispatch", { title: "Inspect", instruction: "Inspect the file." });
        await w.d.coders[0]!.step.worker();
        await w.d.sync();
        w.clock.advance(45_000);
        await input.tools.find((t) => t.name === "notify")!.invoke("explain", { body: question });
      },
    }],
    piParts: () => ({
      runtime: () => ({
        kind: "harness",
        async run({ ask }) {
          await ask({ callId: "permission-1", tool: "inspect", args: { path: "report.txt" } });
          return { end: { kind: "deferred", callId: "permission-1" } };
        },
      }),
      status: { get: async () => ({ status: "ready", models: [], defaultModel: null }), invalidate() {} },
      changed() {},
      async stop() {},
    }),
  });
  w.d.send("inspect");
  await w.settle();
  const { feed, openDecisions } = w.d.state();
  const bubble = feed.find((item) => item.body === question)!;
  const card = openDecisions![0]!;
  expect(card.data).toMatchObject({ id: "call:permission-1", agent: "coder-1", tag: "Approval" });
  expect(bubble.seq).toBeLessThan(card.seq);
  expect(feed.map((item) => item.kind)).toEqual(["user", "notice", "domo", "decision"]);
});

const approval = (id: string): DecisionCard => ({
  id, kind: "confirm", tag: "Approval", tone: "attention", subject: id, agent: "coder-1", taskId: null,
  offers: { approve: { label: "Allow" } }, chatSettles: false, evidence: { kind: "generic" },
});
const origin = { channel: "desktop" };

test("a silent turn hides the decision from Inbox and list_decisions until it ends", async () => {
  const w = await world({ domo: [{ calls: [{ tool: "list_decisions", callId: "list" }] }] });
  w.d.send("inspect");
  await w.d.ctx.decisions.raise({ card: approval("quiet"), body: "Approve?", origin });
  expect(w.d.state().openDecisions).toHaveLength(0);
  expect(w.d.state().feed.map((i) => i.kind)).toEqual(["user"]);
  await w.d.domo.step.worker();
  expect(w.runtimes.domo.runs[0]!.results[0]).toMatchObject({ status: "ok", output: [] });
  expect(w.d.state().openDecisions?.map((i) => i.data?.id)).toEqual(["quiet"]);
});

test("replaying a raise before and after publication produces one card and keeps FIFO order", async () => {
  const w = await world({ domo: [{ calls: [notify] }] });
  w.d.send("explain");
  const first = { card: approval("z-first"), body: "First?", origin };
  const second = { card: approval("a-second"), body: "Second?", origin };
  for (const d of [first, second, first]) await w.d.ctx.decisions.raise(d);
  expect(w.d.ctx.decisions.open()).toHaveLength(0);
  await w.settle();
  await w.d.ctx.decisions.raise(first);
  expect(w.d.state().feed.map((i) => i.data?.id ?? i.kind)).toEqual(["user", "domo", "z-first", "a-second"]);
});

test("the deadline publishes at 8000 ms even if the front worker never starts", async () => {
  const w = await world({});
  w.d.send("queued");
  await w.d.ctx.decisions.raise({ card: approval("timeout"), body: "Allow?", origin });
  w.clock.advance(7_999);
  expect(w.d.state().openDecisions).toHaveLength(0);
  w.clock.advance(1);
  expect(w.d.state().openDecisions?.map((i) => i.data?.id)).toEqual(["timeout"]);
  expect(w.runtimes.domo.runs).toHaveLength(0);
});

test("an earlier failed attempt's bubble cannot release a retry's approval", async () => {
  const w = await world({
    classify: async () => "unsure",
    domo: [
      { async run(input) {
        await input.tools.find((t) => t.name === "notify")!.invoke("old", { body: "Earlier attempt" });
        throw new Error("retry the turn");
      } },
      { calls: [bash, notify] },
    ],
  });
  w.d.send("try again");
  await w.d.domo.step.worker();
  await w.d.domo.step.dispatcher();
  w.clock.advance(60_000);
  await w.settle();
  expect(w.d.state().feed.map((i) => i.data?.tag ?? i.body))
    .toEqual(["try again", "Earlier attempt", notify.args.body, "Approval"]);
});

test("a failed turn releases its card on run end and a decision without a domo turn appears immediately", async () => {
  const w = await world({ domo: [{ run() { throw new Error("model unavailable"); } }] });
  w.d.ctx.decisions.raise({ card: approval("idle"), body: "No front turn", origin });
  expect(w.d.state().openDecisions?.map((i) => i.data?.id)).toEqual(["idle"]);
  w.d.send("try");
  w.d.ctx.decisions.raise({ card: approval("failed"), body: "Waiting for a reply", origin });
  expect(w.d.ctx.decisions.get("failed")).toBeNull();
  await w.d.domo.step.worker();
  expect(w.d.state().openDecisions?.map((i) => i.data?.id)).toEqual(["idle", "failed"]);
});

test("an unrelated task publishes during a slow turn while its two bound cards keep FIFO order", async () => {
  const paused = Promise.withResolvers<void>();
  const w = await world({ domo: [{ gate: paused.promise, calls: [notify] }] });
  w.d.domo.append({
    source: "agent_message", trusted: true, dedupeKey: "report", payload: { type: "task_report", taskId: "task:slow" },
  });
  const raise = (id: string, taskId: string) => w.d.ctx.decisions.raise({ card: { ...approval(id), taskId }, body: id, origin });
  raise("first", "task:slow");
  const worker = w.d.domo.step.worker();
  await w.runtimes.domo.started(1);
  w.clock.advance(60_000);
  raise("second", "task:slow");
  raise("other", "task:other");
  const visibleDuringRun = w.d.ctx.decisions.open().map((i) => i.data.id);
  paused.resolve();
  await worker;
  expect(visibleDuringRun).toEqual(["other"]);
  expect(w.d.ctx.decisions.open().map((i) => i.data.id)).toEqual(["other"]);
  await w.d.domo.step.dispatcher();
  expect(w.d.state().feed.map((i) => i.data?.id ?? i.kind)).toEqual(["other", "domo", "first", "second"]);
});

test("outbox delivery has its own deadline starting at the first notify", async () => {
  const w = await world({
    domo: [{ run() { w.clock.advance(30_000); }, calls: [notify] }],
  });
  w.d.send("explain");
  w.d.ctx.decisions.raise({ card: approval("early"), body: "First?", origin });
  w.clock.advance(7_999);
  await w.d.domo.step.worker();
  w.clock.advance(7_999);
  // Sync discovers another call after the worker ends, with the same reply still undelivered.
  w.d.ctx.decisions.raise({ card: approval("late"), body: "Second?", origin });
  expect(w.d.state().openDecisions).toHaveLength(0);
  w.clock.advance(1);
  expect(w.d.state().openDecisions?.map((i) => i.data?.id)).toEqual(["early", "late"]);
  await w.d.domo.step.dispatcher();
  expect(w.d.state().feed.map((i) => i.data?.id ?? i.kind)).toEqual(["user", "early", "late", "domo"]);
});

test("a restarted daemon releases the dead process's active row while its inbox lease is still present", async () => {
  const w = await world({
    domo: [{
      run() {
        w.d.ctx.decisions.raise({ card: approval("orphan"), body: "Allow?", origin });
        w.store.db.query("VACUUM INTO ?").run(join(w.home, "restart.db"));
      },
    }],
  });
  w.d.send("go");
  await w.d.domo.step.worker();
  const store = sqliteStore(join(w.home, "restart.db"));
  const restarted = createDomod({ store, config: w.config, clock: w.clock, runtimes: { domo: w.runtimes.domo } });
  try {
    expect(restarted.domo.read.events({ status: "in_run" })).toHaveLength(1);
    await restarted.sync();
    restarted.ctx.decisions.raise({ card: approval("orphan"), body: "Allow?", origin });
    restarted.ctx.decisions.raise({ card: approval("idle"), body: "No local run", origin });
    expect(restarted.state().openDecisions?.map((i) => i.data?.id)).toEqual(["orphan", "idle"]);
  } finally {
    await restarted.stop();
  }
});

test("legacy staged rows retain delivery and start deadlines, payloads and FIFO across migration", async () => {
  const w = await world({ domo: [{ calls: [notify] }] });
  w.d.send("queued");
  const eventId = w.d.domo.read.events({ status: "pending" })[0]!.id;
  const db = w.store.db;
  db.run("DROP TABLE domo_pending_decisions");
  db.run(`CREATE TABLE domo_pending_decisions (
    id TEXT PRIMARY KEY, payload TEXT NOT NULL, event_id TEXT, message_id TEXT, due_at INTEGER NOT NULL
  )`);
  const legacy = (id: string, event: string | null, msg: string | null) => {
    const payload = { card: approval(id), body: id, origin };
    db.query("INSERT INTO domo_pending_decisions VALUES (?, ?, ?, ?, ?)").run(id, JSON.stringify(payload), event, msg, w.clock.now() + 50);
  };
  legacy("z-first", eventId, "previous");
  legacy("queued", eventId, null);
  legacy("a-second", eventId, "previous");
  legacy("gone", "missing-event", null);
  legacy("idle", null, null);
  migrate(db);
  migrate(db);
  await w.d.sync();
  expect(w.d.ctx.decisions.open().map((i) => i.data.id)).toEqual(["gone", "idle"]);
  w.d.ctx.feed.add("out:previous", "domo", "Delivered");
  await Promise.resolve();
  expect(w.d.ctx.decisions.open().map((i) => i.data.id)).toEqual(["gone", "idle", "z-first", "a-second"]);
  w.clock.advance(50);
  expect(w.d.ctx.decisions.get("queued")).toMatchObject({ body: "queued", origin });
});

test("a feed subscriber raising and cancelling cards preserves FIFO for the next subscriber", async () => {
  const w = await world({});
  const raise = (id: string) => w.d.ctx.decisions.raise({ card: approval(id), body: id, origin });
  w.d.send("go");
  raise("one");
  raise("cancelled");
  w.d.subscribe((e) => {
    if (e.type === "feed" && e.item.data?.id === "one") {
      w.d.ctx.decisions.resolve("cancelled");
      raise("two");
    }
  });
  const seen: string[] = [];
  w.d.subscribe((e) => {
    if (e.type === "feed" && e.item.data) seen.push(e.item.data.id);
  });
  await w.d.domo.step.worker();
  expect(seen).toEqual(["one", "two"]);
  expect(w.d.ctx.decisions.open().map((i) => i.data.id)).toEqual(seen);
});

test("late teammate cards use their dispatching turn's first reply across two undelivered turns", async () => {
  const dispatch = (title: string) => ({ tool: "dispatch_task", callId: title, args: { title, instruction: title } });
  const w = await world({
    domo: [{ calls: [notify, dispatch("A")] }, { calls: [dispatch("B"), { ...notify, callId: "explain-b", args: { body: "B reply" } }] }],
  });
  for (const title of ["A", "B"]) {
    w.d.send(title);
    await w.d.domo.step.worker();
  }
  for (const [id, title] of [["second", "B"], ["first", "A"]] as const) {
    const task = w.d.ctx.ledger.list().find((t) => t.title === title)!;
    w.d.ctx.decisions.raise({ card: { ...approval(id), taskId: task.id }, body: id, origin });
  }
  expect(w.d.ctx.decisions.open()).toHaveLength(0);
  await w.d.domo.step.dispatcher();
  expect(w.d.ctx.decisions.open().map((i) => i.data.id)).toEqual(["first"]);
  await w.d.domo.step.dispatcher();
  expect(w.d.state().feed.filter((i) => i.kind === "domo" || i.kind === "decision").map((i) => i.data?.id ?? i.body))
    .toEqual([notify.args.body, "first", "B reply", "second"]);
});

test("aborting a live turn releases its silent cards before its retry starts", async () => {
  const retry = Promise.withResolvers<void>();
  const w = await world({ domo: [{ hang: true }, { gate: retry.promise }] });
  w.d.send("start");
  w.d.ctx.decisions.raise({ card: approval("interrupted"), body: "Allow?", origin });
  const worker = w.d.domo.step.worker();
  await w.runtimes.domo.started(1);
  w.d.domo.abort(w.runtimes.domo.runs[0]!.input.session.id);
  await w.runtimes.domo.started(2);
  const visible = w.d.ctx.decisions.open().map((i) => i.data.id);
  retry.resolve();
  await worker;
  expect(visible).toEqual(["interrupted"]);
});

test("a card raised by a bubble subscriber reaches later subscribers after the bubble", async () => {
  const w = await world({ domo: [{ calls: [notify] }] });
  const raise = (id: string) => w.d.ctx.decisions.raise({ card: approval(id), body: id, origin });
  w.d.subscribe((e) => {
    if (e.type === "feed" && e.item.kind === "domo") raise("second");
  });
  const seen: string[] = [];
  w.d.subscribe((e) => {
    if (e.type === "feed") seen.push(e.item.data?.id ?? e.item.kind);
  });
  w.d.send("explain");
  raise("first");
  await w.d.domo.step.worker();
  await w.d.domo.step.dispatcher();
  expect(seen).toEqual(["user", "domo", "first", "second"]);
});
