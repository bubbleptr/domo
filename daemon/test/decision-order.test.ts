import { afterEach, expect, test } from "bun:test";
import { AlreadyDecided, type DecisionCard } from "../src/domain/decision.ts";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

const bash = { tool: "bash", callId: "approval", args: { command: "echo ok" } };
const notify = { tool: "notify", callId: "explain", args: { body: "Please approve the command." } };

test("the first domo bubble precedes its bash approval in the feed and live stream", async () => {
  const followUp = { tool: "notify", callId: "more", args: { body: "More details." } };
  const w = await world({ classify: async () => "unsure", domo: [{ calls: [bash, notify, followUp] }] });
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
  await w.settle();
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

test("a failed turn releases its card on sync and a decision without a domo turn appears immediately", async () => {
  const w = await world({ domo: [{ run() { throw new Error("model unavailable"); } }] });
  w.d.ctx.decisions.raise({ card: approval("idle"), body: "No front turn", origin });
  expect(w.d.state().openDecisions?.map((i) => i.data?.id)).toEqual(["idle"]);
  w.d.send("try");
  w.d.ctx.decisions.raise({ card: approval("failed"), body: "Waiting for a reply", origin });
  expect(w.d.ctx.decisions.get("failed")).toBeNull();
  await w.d.domo.step.worker();
  await w.d.sync();
  expect(w.d.state().openDecisions?.map((i) => i.data?.id)).toEqual(["idle", "failed"]);
});
