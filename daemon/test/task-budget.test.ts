import { afterEach, expect, test } from "bun:test";
import { cleanup, implement, world } from "./support.ts";

afterEach(cleanup);
const config = { experimental: { mcp: true }, taskBudget: { maxRuns: 1 }, coders: 1 };

test("rework pauses before overspending, only the user can release it, and a second limit can be declined", async () => {
  const w = await world({ config, coders: [[implement(), implement("other", "other"), implement("revision", "revision")]] });
  const { taskId } = await w.d.dispatchTask({ title: "first", instruction: "build" });
  await w.settle();
  await w.d.appendTask(taskId, { instruction: "fix the footer" });
  await w.settle();
  const cards = () => w.d.ctx.decisions.open({ taskId });
  const card = cards()[0]!;
  expect(card.body).toContain("limit: 1");
  expect(w.runtimes.coders[0]!.runs).toHaveLength(1);
  await expect(w.d.answer(card.data.id, "yes")).rejects.toThrow("cannot be settled through chat");
  await expect(w.d.appendTask(taskId, { instruction: "bypass" })).rejects.toThrow("run limit");
  const other = await w.d.dispatchTask({ title: "other", instruction: "new" });
  w.clock.advance(120_000);
  await w.settle();
  expect(w.d.ctx.ledger.get(other.taskId)?.status).toBe("in_review");
  expect(w.d.ctx.ledger.get(taskId)?.status).toBe("awaiting_user");
  expect(cards()).toHaveLength(1);
  await w.d.decide(card.data.id, { outcome: "approve" });
  await w.settle();
  expect(w.runtimes.coders[0]!.runs[2]!.input.events[0]!.payload).toMatchObject({ text: "fix the footer" });
  expect(w.d.ctx.ledger.get(taskId)?.status).toBe("in_review");
  await w.d.appendTask(taskId, { instruction: "again" });
  await w.settle();
  await w.d.decide(cards()[0]!.data.id, { outcome: "deny" });
  await w.settle();
  expect(w.d.ctx.ledger.get(taskId)?.status).toBe("closed");
  expect(cards()).toHaveLength(0);
});

test("the budget preserves a deferred answer across the pause", async () => {
  const w = await world({ config, coders: [[{ calls: [{ tool: "ask_user", callId: "color", args: { question: "Color?" } }] }, implement()]] });
  const { taskId } = await w.d.dispatchTask({ title: "color", instruction: "choose" });
  await w.settle();
  await w.d.answer("call:color", "blue");
  await w.settle();
  const [card] = w.d.ctx.decisions.open({ taskId });
  await w.d.decide(card!.data.id, { outcome: "approve" });
  await w.settle();
  expect(w.runtimes.coders[0]!.runs[1]!.input.answer?.text).toBe("blue");
});
