import { afterEach, expect, test } from "bun:test";
import { RECEIPT_FLUSH_TIMEOUT_MS, pendingReceiptKey } from "../src/app/pending-receipts.ts";
import { appendTo } from "../src/app/tasks.ts";
import type { Adapter } from "../src/channels/router.ts";
import type { Origin } from "../src/domain/task.ts";
import type { FeedItem } from "../src/protocol.ts";
import { cleanup, implement, verifyScript, world } from "./support.ts";

afterEach(cleanup);

const dispatch = { calls: [{ tool: "dispatch_task", callId: "d1", args: { repo: "app", title: "feature", instruction: "add feature.txt" } }] };

class OrderedAdapter implements Adapter {
  readonly log: string[] = [];
  constructor(readonly channel: string) {}
  async message(text: string, _origin: Origin) {
    this.log.push(`message:${text}`);
  }
  async card(item: FeedItem, _origin: Origin) {
    this.log.push(`card:${item.data?.kind ?? item.kind}`);
  }
}

test("receipt card is raised right after domo delivers its report message in both feed and IM adapter", async () => {
  const telegram = new OrderedAdapter("telegram");
  const w = await world({
    adapters: [telegram],
    domo: [
      dispatch,
      { calls: [{ tool: "notify", callId: "n1", args: { body: "Feature verified, ready to merge." } }] },
    ],
    coders: [[implement()]],
    verifier: [verifyScript()],
  });

  w.d.send("add feature.txt", { channel: "telegram", replyTo: "42" });
  await w.settle();

  const items = w.d.ctx.feed.recent();
  expect(items.map((i) => i.kind)).toEqual(["user", "domo", "decision"]);
  expect(items[1]!.body).toBe("Feature verified, ready to merge.");
  expect(items[2]!.data?.evidence.kind).toBe("receipt");
  expect(telegram.log).toEqual(["message:Feature verified, ready to merge.", "card:receipt"]);
});

test("receipt card flushes immediately via Sync when domo finishes the task_report run silently", async () => {
  const w = await world({
    domo: [dispatch, {}],
    coders: [[implement()]],
    verifier: [verifyScript()],
  });

  w.d.send("add feature.txt");
  await w.settle();

  expect(w.d.ctx.feed.recent().map((i) => i.kind)).toEqual(["user", "decision"]);
  expect(w.d.ctx.decisions.open({ kind: "receipt" })).toHaveLength(1);
});

test("receipt card flushes after timeout while domo is held, and late domo notify does not duplicate it", async () => {
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const w = await world({
    domo: [
      dispatch,
      { gate, calls: [{ tool: "notify", callId: "n1", args: { body: "Late report after timeout." } }] },
    ],
    coders: [[implement()]],
    verifier: [verifyScript()],
  });

  w.d.send("add feature.txt");
  await w.d.domo.step.worker();
  const [task] = w.d.ctx.ledger.list();
  await w.d.coders.find((c) => c.name === task!.worker)!.step.worker();
  await w.d.verifier.step.worker();
  await w.d.sync();

  const domoRunning = w.d.domo.step.worker();
  await w.runtimes.domo.started(2);
  await w.d.sync();
  expect(w.d.ctx.decisions.open({ kind: "receipt" })).toEqual([]);
  expect(w.d.ctx.kv.get(pendingReceiptKey(task!.id))).not.toBeNull();

  w.clock.advance(RECEIPT_FLUSH_TIMEOUT_MS);
  await w.d.sync();
  expect(w.d.ctx.decisions.open({ kind: "receipt" })).toHaveLength(1);
  expect(w.d.ctx.kv.get(pendingReceiptKey(task!.id))).toBeNull();

  release();
  await domoRunning;
  await w.settle();

  expect(w.d.ctx.decisions.open({ kind: "receipt" })).toHaveLength(1);
  expect(w.d.ctx.feed.recent().filter((i) => i.kind === "decision")).toHaveLength(1);
  expect(w.d.ctx.feed.recent().map((i) => i.kind)).toEqual(["user", "decision", "domo"]);
});

test("receipt card flushes immediately via Sync if domo errors on the task_report run", async () => {
  const w = await world({
    domo: [dispatch, { calls: [{ tool: "no_such_tool", callId: "x1" }] }],
    coders: [[implement()]],
    verifier: [verifyScript()],
  });

  w.d.send("add feature.txt");
  await w.d.domo.step.worker();
  const [task] = w.d.ctx.ledger.list();
  await w.d.coders.find((c) => c.name === task!.worker)!.step.worker();
  await w.d.verifier.step.worker();
  await w.d.domo.step.worker();
  await w.d.sync();

  expect(w.d.ctx.decisions.open({ kind: "receipt" })).toHaveLength(1);
  expect(w.d.ctx.kv.get(pendingReceiptKey(task!.id))).toBeNull();
});

test("discarding or reworking a task while domo is held cancels the staged receipt permanently", async () => {
  for (const action of ["discard", "rework"] as const) {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const w = await world({
      domo: [
        dispatch,
        { gate, calls: [{ tool: "notify", callId: "n1", args: { body: "Report for stale commit." } }] },
      ],
      coders: [[implement(), {}]],
      verifier: [verifyScript()],
    });

    w.d.send("add feature.txt");
    await w.d.domo.step.worker();
    const [task] = w.d.ctx.ledger.list();
    await w.d.coders.find((c) => c.name === task!.worker)!.step.worker();
    await w.d.verifier.step.worker();
    const domoRunning = w.d.domo.step.worker();
    await w.runtimes.domo.started(2);

    if (action === "discard") {
      await w.d.discardTask(task!.id);
    } else {
      appendTo(w.d.ctx, { taskId: task!.id, instruction: "make another change", trusted: true, key: "rw1", kind: "rework" });
      await w.d.sync();
    }
    expect(w.d.ctx.kv.get(pendingReceiptKey(task!.id))).toBeNull();

    w.clock.advance(RECEIPT_FLUSH_TIMEOUT_MS);
    release();
    await domoRunning;
    await w.settle();

    expect(w.d.ctx.decisions.open({ kind: "receipt" })).toEqual([]);
    expect(w.d.ctx.feed.recent().filter((i) => i.kind === "decision")).toEqual([]);
  }
});
