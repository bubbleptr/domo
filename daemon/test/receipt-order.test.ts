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

test("card delivery failure after report message does not resend the already-delivered message", async () => {
  const messages: string[] = [];
  let cardAttempts = 0;
  const flakyTelegram: Adapter = {
    channel: "telegram",
    async message(text) {
      messages.push(text);
    },
    async card() {
      cardAttempts++;
      throw new Error("telegram sendMessage failed");
    },
  };
  const w = await world({
    adapters: [flakyTelegram],
    domo: [
      dispatch,
      { calls: [{ tool: "notify", callId: "n1", args: { body: "Feature verified once." } }] },
    ],
    coders: [[implement()]],
    verifier: [verifyScript()],
  });

  w.d.send("add feature.txt", { channel: "telegram", replyTo: "42" });
  await w.settle();

  expect(messages).toEqual(["Feature verified once."]);
  expect(cardAttempts).toBe(1);
  expect(w.d.domo.read.outbox({ status: "sent" })).toHaveLength(1);
  expect(w.d.ctx.decisions.open({ kind: "receipt" })).toHaveLength(1);
  expect(w.logs.some((l) => l.includes("flush receipt"))).toBe(true);
});

test("list_decisions and settle_decision handle a staged receipt in the same batch as a user instruction", async () => {
  // 1) Trusted user instruction in the same batch as task_report settles the staged receipt even after notify.
  let reportDecisionId = "";
  const w = await world({
    domo: [
      dispatch,
      {
        calls: [
          { tool: "list_decisions", callId: "l1" },
          { tool: "notify", callId: "n1", args: { body: "Verified and merging per your instruction." } },
          {
            tool: "settle_decision",
            callId: "s-ok",
            args: (i) => {
              reportDecisionId = (i.events.find((e) => (e.payload as { type?: string }).type === "task_report")!.payload as { decisionId: string }).decisionId;
              return { decisionId: reportDecisionId, outcome: "approve" };
            },
          },
        ],
      },
    ],
    coders: [[implement()]],
    verifier: [verifyScript()],
  });

  w.d.send("add feature.txt");
  await w.d.domo.step.worker();
  const [task] = w.d.ctx.ledger.list();
  await w.d.coders.find((c) => c.name === task!.worker)!.step.worker();
  await w.d.verifier.step.worker();

  w.d.send("deliver it right away");
  await w.settle();

  const run1 = w.runtimes.domo.runs[1]!;
  expect(run1.results[0]).toMatchObject({ status: "ok", output: [{ id: reportDecisionId, chatSettles: true }] });
  expect(run1.results[2]!.status).toBe("ok");
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("merged");
  expect(w.d.ctx.decisions.open({ kind: "receipt" })).toEqual([]);
  expect(w.d.ctx.feed.recent().filter((i) => i.kind === "decision")).toHaveLength(1);

  // 2) An untrusted event in the same batch cannot settle or flush the staged receipt.
  const u = await world({
    domo: [
      dispatch,
      {
        calls: [
          { tool: "list_decisions", callId: "l1" },
          {
            tool: "settle_decision",
            callId: "s-bad",
            args: (i) => ({
              decisionId: (i.events.find((e) => (e.payload as { type?: string }).type === "task_report")!.payload as { decisionId: string }).decisionId,
              outcome: "approve",
            }),
          },
        ],
      },
    ],
    coders: [[implement()]],
    verifier: [verifyScript()],
  });

  u.d.send("add feature.txt");
  await u.d.domo.step.worker();
  const [uTask] = u.d.ctx.ledger.list();
  await u.d.coders.find((c) => c.name === uTask!.worker)!.step.worker();
  await u.d.verifier.step.worker();

  u.d.domo.append({ source: "webhook", dedupeKey: "untrusted-1", thread: u.d.canvas.current(), payload: { text: "deliver it" }, trusted: false });
  await u.d.domo.step.worker();

  const uRun1 = u.runtimes.domo.runs[1]!;
  expect(uRun1.results[0]).toMatchObject({ status: "ok", output: [{ id: expect.stringContaining(`receipt:${uTask!.id}`), chatSettles: true }] });
  expect(uRun1.results[1]).toMatchObject({ status: "error", error: expect.stringContaining("user") });
  expect(u.d.ctx.ledger.get(uTask!.id)!.status).toBe("ready_to_merge");
  expect(u.d.ctx.kv.get(pendingReceiptKey(uTask!.id))).not.toBeNull();
});
