import { afterEach, expect, test } from "bun:test";
import type { ServerEvent } from "../src/protocol.ts";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

const dispatch = { calls: [{ tool: "dispatch_task", callId: "d1", args: { repo: "app", title: "feature", instruction: "add feature.txt" } }] };
const broken = { calls: [{ tool: "no_such_tool", callId: "x" }] };

test("a window that isn't focused gets a notify event for domo's message; a focused one stops it", async () => {
  const w = await world({
    domo: [
      { calls: [{ tool: "notify", callId: "n1", args: { body: "first" } }] },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "second" } }] },
    ],
  });
  const events: ServerEvent[] = [];
  w.d.subscribe((e) => events.push(e));

  w.d.send("one");
  await w.settle();
  const notes = events.filter((e) => e.type === "notify");
  expect(notes).toEqual([{ type: "notify", id: expect.any(String), title: "Domo", body: "first" }]);

  const detach = w.d.desktop.attach(true);
  w.d.send("two");
  await w.settle();
  detach();
  expect(w.notified).toEqual(["first"]);
});

test("each notification has its own id, the same for every window that gets it", async () => {
  const w = await world({
    domo: [
      { calls: [{ tool: "notify", callId: "n1", args: { body: "same" } }] },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "same" } }] },
    ],
  });
  const a: ServerEvent[] = [];
  const b: ServerEvent[] = [];
  w.d.subscribe((e) => a.push(e));
  w.d.subscribe((e) => b.push(e));
  w.d.send("one");
  await w.settle();
  w.d.send("two");
  await w.settle();
  const ids = (es: ServerEvent[]) => es.flatMap((e) => (e.type === "notify" ? [e.id] : []));
  expect(ids(a)).toHaveLength(2);
  expect(new Set(ids(a)).size).toBe(2);
  expect(ids(b)).toEqual(ids(a));
});

test("a task that stops after failing three times notifies once", async () => {
  const w = await world({ domo: [dispatch], coders: [[broken, broken, broken]] });
  w.d.send("go");
  for (let i = 0; i < 6; i++) {
    await w.settle();
    w.clock.advance(10 * 60_000);
  }
  const [task] = w.d.ctx.ledger.list({ includeClosed: true });
  expect(task!.status).toBe("dead");
  const note = `${task!.title} failed three times in a row and stopped. Its branch ${task!.branch} is kept.`;
  expect(w.notified.filter((n) => n === note)).toHaveLength(1);
  await w.d.sync();
  expect(w.notified.filter((n) => n === note)).toHaveLength(1);
});
