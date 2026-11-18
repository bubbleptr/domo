import { afterEach, expect, test } from "bun:test";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

const domoSaid = (w: Awaited<ReturnType<typeof world>>) => w.d.ctx.feed.recent().filter((i) => i.kind === "domo").map((i) => i.body);

test("a reply the model wrote as plain text still reaches the user, once", async () => {
  const w = await world({ domo: [{ text: "I can run coding tasks for you." }] });
  w.d.send("what can you do?");
  await w.settle();
  expect(domoSaid(w)).toEqual(["I can run coding tasks for you."]);
});

test("a run that already used notify sends nothing more", async () => {
  const w = await world({ domo: [{ text: "thinking out loud", calls: [{ tool: "notify", callId: "n", args: { body: "Done." } }] }] });
  w.d.send("hi");
  await w.settle();
  expect(domoSaid(w)).toEqual(["Done."]);
});

test("text in a run that answers no user message stays unsaid", async () => {
  const w = await world({ domo: [{ text: "noted" }] });
  w.d.domo.append({ source: "webhook", dedupeKey: "x", thread: w.d.canvas.current(), payload: { text: "ci passed" }, trusted: false });
  await w.settle();
  expect(domoSaid(w)).toEqual([]);
});
