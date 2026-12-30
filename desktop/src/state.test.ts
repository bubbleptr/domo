import { expect, test } from "nsh/test";
import type { FeedItem } from "../../daemon/src/protocol.ts";
import { reconcile, reduce, snapshot } from "./state";

const item = (seq: number): FeedItem => ({
  kind: "domo", seq, at: seq, data: null, body: "Message " + seq, resolved: false, origin: null,
});
const question: FeedItem = {
  ...item(1), kind: "decision",
  data: {
    id: "question", agent: "agent", taskId: null, tag: "Question", subject: "Question",
    tone: "active", chatSettles: true, kind: "call", evidence: { kind: "generic" },
    offers: { reply: { label: "Send" } },
  },
};
const seed = { tasks: [], typing: "", feed: [question, item(2), item(3)] };

test("overlapping snapshots preserve earlier pages and close old questions resolved elsewhere", () => {
  const initial = snapshot(seed);
  const next = reconcile(initial, { ...seed, feed: [item(3), item(4)], openDecisions: [] });
  expect(next.feed.map(row => row.seq)).toEqual([1, 2, 3, 4]);
  expect(next.feed[0]?.resolved).toBe(true);
  expect(next.openDecisions).toEqual([]);
  const distant = reconcile(next, { ...seed, feed: [item(9)], openDecisions: [question] });
  expect(distant.feed.map(row => row.seq)).toEqual([9]);
  expect(distant.openDecisions).toEqual([question]);
});

test("a duplicate SSE frame cannot reopen a resolved decision, and a final reply ends typing", () => {
  const closed = reduce(snapshot(seed), { type: "resolved", seq: 1 });
  const duplicate = reduce(closed, { type: "feed", item: question });
  expect(duplicate.openDecisions).toEqual([]);
  expect(duplicate.feed[0]?.resolved).toBe(true);
  const working = reduce(duplicate, { type: "activity", label: "Reading" });
  const typing = reduce(working, { type: "typing", delta: "draft" });
  expect(typing.activity).toBe(undefined);
  expect(reduce(typing, { type: "feed", item: item(4) }).typing).toBe("");
});
