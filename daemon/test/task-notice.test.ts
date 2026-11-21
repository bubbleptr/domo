import { afterEach, expect, test } from "bun:test";
import { dispatch } from "../src/app/tasks.ts";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

const task = { id: "task:00000001", title: "Chat 顶底磨砂", instruction: "Update chat", origin: { channel: "desktop" } } as const;

test("dispatch writes one keyed notice when the same call is replayed", async () => {
  const { d, notified } = await world({ config: { coders: 1 } });
  const prefix = "字".repeat(58) + " 🔧";
  const args = { ...task, title: "字".repeat(58) + "\n🔧 extra" };
  dispatch(d.ctx, args);
  dispatch(d.ctx, args);

  const notice = d.ctx.feed.byKey(`dispatch:${task.id}`)!;
  expect(notice).toMatchObject({ kind: "notice", body: `Dispatched · ${prefix}… · coder-1` });
  expect(d.state().feed).toEqual([notice]);
  expect(notified).toEqual([]);
});

test("busy teammates produce pinned and unassigned queue notices only at dispatch", async () => {
  const { d, notified } = await world({ config: { coders: 1 } });
  dispatch(d.ctx, task);
  const pinned = { ...task, id: "task:00000002", title: "Pinned", worker: "coder-1" } as const;
  const next = { ...task, id: "task:00000003", title: "Next" } as const;
  dispatch(d.ctx, pinned);
  dispatch(d.ctx, next);
  dispatch(d.ctx, pinned);
  const lines = ["Dispatched · Chat 顶底磨砂 · coder-1", "Queued · Pinned · waiting for coder-1", "Queued · Next"];
  expect(d.state().feed.map((item) => item.body)).toEqual(lines);

  await d.coders[0]!.step.worker();
  await d.sync();
  expect(d.ctx.ledger.get(pinned.id)?.status).toBe("active");
  expect(d.state().feed.map((item) => item.body)).toEqual(lines);
  expect(notified).toEqual([]);
});

test.each([
  [999, "0s"],
  [252_999, "4m12s"],
  [3_899_999, "1h04m"],
] as const)("accepting a replayed review writes one Done notice for %i ms (%s)", async (ms, duration) => {
  const submit = { tool: "submit_for_review", callId: "done", args: { summary: "Finished" } };
  const { d, clock, notified, runtimes } = await world({
    coders: [[{ run: () => clock.advance(ms), calls: [submit, submit] }]],
  });
  dispatch(d.ctx, task);
  await d.coders[0]!.step.worker();

  expect(d.ctx.ledger.get(task.id)?.status).toBe("in_review");
  const run = runtimes.coders[0]!.runs[0]!;
  expect(run.results.map((r) => r.status)).toEqual(["ok", "ok"]);
  const dispatched = d.ctx.feed.byKey(`dispatch:${task.id}`)!;
  expect(d.state().feed).toEqual([dispatched]);
  await d.completeTask(task.id);
  await expect(d.completeTask(task.id)).rejects.toThrow("only tasks in review");
  expect(d.state().feed).toEqual([
    dispatched,
    expect.objectContaining({ kind: "notice", body: `Done · Chat 顶底磨砂 · ${duration}` }),
  ]);
  expect(notified).toEqual([]);
});
