import { expect, test } from "nsh/test";
import { noticeText } from "./notice";
import type { FeedItem, ServerEvent, TaskView } from "../../daemon/src/protocol.ts";
import { composerEcho, mergeFeed, replay, reconcile, reduce, snapshot } from "./state";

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

test("reconnecting cannot replay older project lists over the snapshot", () => {
  const project = { id: "proj:1", name: "Atlas", rev: 2, createdAt: 1, updatedAt: 2, status: "active" } as const;
  const state = snapshot({ ...seed, projects: [project] });
  for (const projects of [[], [{ ...project, rev: 1, name: "Old" }]]) {
    expect(reduce(state, { type: "projects", projects }).projects).toEqual([project]);
  }
  expect(reconcile(state, seed).projects).toBe(undefined);
});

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

test("only a complete desktop echo with upload ids in order matches the composer", () => {
  const file = (id: string) => ({ id, name: "same", size: 1, mime: "text/plain" });
  const echo: FeedItem = { ...item(2), kind: "user", attachments: [file("a"), file("b")] };
  const body = { text: echo.body, attachments: ["a", "b"] };
  expect(composerEcho(body, echo)).toBe(true);
  expect(composerEcho({ ...body, attachments: ["b", "a"] }, echo)).toBe(false);
  expect(composerEcho({ text: echo.body }, echo)).toBe(false);
  expect(composerEcho(body, { ...echo, artifactRef: { label: "text", path: "file" } })).toBe(false);
  expect(composerEcho(body, { ...echo, origin: { channel: "telegram" } })).toBe(false);
});

test("typing replay skips complete deltas in the snapshot, retaining later words and unrelated events", () => {
  const state = snapshot({ ...seed, typing: "Handling 项目" });
  const queue: ServerEvent[] = [
    { type: "typing", delta: "项" }, { type: "resolved", seq: 1 },
    { type: "typing", delta: "目" }, { type: "typing", delta: " now" },
  ];
  const next = replay(state, queue).reduce(reduce, state);
  expect(next.typing).toBe("Handling 项目 now");
  expect(next.openDecisions).toEqual([]);
  const partial: ServerEvent[] = [{ type: "typing", delta: "目次" }];
  expect(replay(state, partial)).toEqual(partial);
  const reset: ServerEvent[] = [{ type: "typing_end" }, { type: "typing", delta: "项目" }];
  expect(replay(state, reset).reduce(reduce, state).typing).toBe("项目");
  const closed: ServerEvent[] = [{ type: "typing", delta: "old" }, { type: "feed", item: item(3) }];
  expect(replay(seed, closed).reduce(reduce, snapshot(seed)).typing).toBe("");
});

test("reconnect deduplicates interleaved streams and final replies only in their own scope", () => {
  const final = { ...item(4), projectId: "atlas" };
  const state = snapshot({ ...seed, feed: [...seed.feed, final], typing: "Global",
    projectStreams: { atlas: { typing: "Next" }, boreal: { typing: "Boreal" } } });
  const queue: ServerEvent[] = [
    { type: "typing", projectId: "atlas", delta: "finished" },
    { type: "typing", projectId: "boreal", delta: "real" },
    { type: "typing", delta: "bal" },
    { type: "feed", item: final },
    { type: "typing", projectId: "atlas", delta: "Next" },
    { type: "typing", delta: " reply" },
    { type: "typing", projectId: "boreal", delta: "!" },
    { type: "typing", projectId: "atlas", delta: " step" },
  ];
  const next = replay(state, queue).reduce(reduce, state);
  expect(next.typing).toBe("Global reply");
  expect(next.projectStreams?.atlas?.typing).toBe("Next step");
  expect(next.projectStreams?.boreal?.typing).toBe("Boreal!");
  const ended = reduce(next, { type: "typing_end", projectId: "atlas" });
  const busy = reduce(ended, { type: "activity", projectId: "atlas", label: "Reading" });
  const done = reduce(busy, { type: "feed", item: { ...item(5), projectId: "boreal" } });
  expect(done.projectStreams?.atlas).toEqual({ typing: "", activity: "Reading" });
  expect(done.projectStreams?.boreal?.typing).toBe("");
  expect(done.typing).toBe("Global reply");
  expect(reduce(snapshot(seed), queue[0]!).projectStreams).toBe(undefined);
});

test("legacy approvals and task statuses normalize in snapshots, history and live events", () => {
  const legacy = (kind: string) => ({
    ...item(9), kind: "approval", data: { kind, callId: "a1", agent: "coder", tool: "write", args: { path: "log" } },
  } as unknown as FeedItem);
  const state = snapshot({ ...seed, feed: [legacy("approval")], tasks: [{ status: "verifying" } as unknown as TaskView] });
  expect(state.openDecisions[0]?.data?.id).toBe("call:a1");
  expect(state.openDecisions[0]?.data?.chatSettles).toBe(false);
  expect(state.openDecisions[0]?.data?.offers.reply).toBe(undefined);
  expect(state.tasks[0]?.status).toBe("active");
  expect(mergeFeed([legacy("harness")], [])[0]?.data?.offers.deny?.label).toBe("Deny");
  const ask = reduce(snapshot({ ...seed, feed: [] }), { type: "feed", item: legacy("question") });
  expect(ask.openDecisions[0]?.data?.offers).toEqual({ reply: { label: "Send" } });
  expect(snapshot({ ...seed, feed: [legacy("unknown")] }).openDecisions).toEqual([]);
  const tasks = ["ready_to_merge", "merged"].map(status => ({ status } as unknown as TaskView));
  expect(reduce(ask, { type: "tasks", tasks }).tasks.map(task => task.status)).toEqual(["completed", "completed"]);
});

test("notice text stays literal around balanced web addresses and Chinese punctuation", () => {
  const body = '详情：https://a.test/(路径)，见下文。\n[http://[::1].] "https://a.test/b". javascript:a file:///tmp/a';
  const parts = noticeText(body);
  expect(parts.flatMap(part => part.type === "link" ? [part.url] : [])).toEqual([
    "https://a.test/(路径)", "http://[::1]", "https://a.test/b",
  ]);
  expect(parts.map(part => part.type === "text" ? part.text : part.type === "link" ? part.url : "").join("")).toBe(body);
});
