import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Feed } from "../src/infra/feed.ts";
import { migrate } from "../src/infra/tables.ts";

function feedOf(n: number): Feed {
  const db = new Database(":memory:");
  migrate(db);
  const feed = new Feed(db, () => 0);
  for (let i = 1; i <= n; i++) feed.add(`k${i}`, i % 2 ? "user" : "domo", `message ${i}`);
  return feed;
}

const seqs = (p: { feed: { seq: number }[] }) => p.feed.map((i) => i.seq);

test("a page holds the items just before a seq, oldest first, and says whether older ones remain", () => {
  const feed = feedOf(10);
  expect(seqs(feed.page(8, 3))).toEqual([5, 6, 7]);
  expect(feed.page(8, 3).more).toBe(true);
  expect(seqs(feed.page(4, 3))).toEqual([1, 2, 3]);
  expect(feed.page(4, 3).more).toBe(false);
  expect(seqs(feed.page(3, 5))).toEqual([1, 2]);
  expect(feed.page(1, 5)).toEqual({ feed: [], more: false });
});

test("without a seq a page is the newest items", () => {
  const feed = feedOf(5);
  expect(seqs(feed.page(null, 2))).toEqual([4, 5]);
  expect(feed.page(null, 2).more).toBe(true);
  expect(feedOf(0).page(null, 2)).toEqual({ feed: [], more: false });
});

test("a user's attachments are kept on their item, and items without any carry no field", () => {
  const db = new Database(":memory:");
  // The table as it was before attachments.
  db.run(`CREATE TABLE domo_feed (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, at INTEGER NOT NULL,
    kind TEXT NOT NULL, body TEXT NOT NULL, data TEXT, origin TEXT, resolved INTEGER NOT NULL DEFAULT 0)`);
  db.run("INSERT INTO domo_feed (key, at, kind, body) VALUES ('old', 0, 'user', 'from before')");
  migrate(db);
  migrate(db);
  const feed = new Feed(db, () => 0);
  const shot = { id: "0123456789abcdef", name: "shot.png", mime: "image/png", size: 3 };
  feed.add("new", "user", "", { attachments: [shot] });
  const [old, fresh] = feed.page(null, 10).feed;
  expect(old).not.toHaveProperty("attachments");
  expect(fresh!.attachments).toEqual([shot]);
});

test("legacy approval, question, and receipt rows migrate idempotently to unified decision cards", () => {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE domo_feed (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, at INTEGER NOT NULL,
    kind TEXT NOT NULL, body TEXT NOT NULL, data TEXT, origin TEXT, resolved INTEGER NOT NULL DEFAULT 0)`);
  db.run(
    "INSERT INTO domo_feed (key, at, kind, body, data) VALUES (?, 1, 'approval', ?, ?)",
    [
      "card:b1",
      "Clean: bash rm -rf build",
      JSON.stringify({ callId: "b1", agent: "coder-1", kind: "approval", tool: "bash", args: { command: "rm -rf build" }, taskId: "task:11111111", title: "Clean", repo: "app" }),
    ],
  );
  db.run(
    "INSERT INTO domo_feed (key, at, kind, body, data) VALUES (?, 2, 'approval', ?, ?)",
    [
      "card:q1",
      "Markdown or plain?",
      JSON.stringify({ callId: "q1", agent: "coder-1", kind: "question", tool: "ask_user", args: { question: "Markdown or plain?" }, taskId: "task:11111111", title: "Docs", repo: "app" }),
    ],
  );
  db.run(
    "INSERT INTO domo_feed (key, at, kind, body, data) VALUES (?, 3, 'receipt', ?, ?)",
    [
      "receipt:task:11111111:abc",
      "Docs: looks good",
      JSON.stringify({
        taskId: "task:11111111",
        title: "Docs",
        repo: "app",
        branch: "domo/11111111",
        receipt: { commit: "abcdef0123456789", cleanMerge: true, checks: [{ name: "test", passed: true, summary: "exit 0", durationMs: 2 }], artifacts: [], verdict: "verified", summary: "ok" },
      }),
    ],
  );

  migrate(db);
  migrate(db);
  const feed = new Feed(db, () => 0);
  const items = feed.recent(10);
  expect(items.map((i) => i.kind)).toEqual(["decision", "decision", "decision"]);
  expect(items[0]!.data).toMatchObject({
    id: "call:b1",
    kind: "call",
    tag: "Approval",
    tone: "attention",
    chatSettles: false,
    offers: { approve: { label: "Allow" }, deny: { label: "Deny" } },
    evidence: { kind: "call", callKind: "approval", tool: "bash" },
  });
  expect(items[1]!.data).toMatchObject({
    id: "call:q1",
    kind: "call",
    tag: "Question",
    tone: "active",
    chatSettles: true,
    offers: { reply: { label: "Send" } },
    evidence: { kind: "generic", summary: "Markdown or plain?" },
  });
  expect(items[2]!.data).toMatchObject({
    id: "receipt:task:11111111:abcdef012345",
    kind: "receipt",
    tag: "Verified",
    tone: "pass",
    chatSettles: true,
    offers: { approve: { label: "Deliver" }, deny: { label: "Discard" }, reply: { label: "Send back…", submitLabel: "Send back", optional: true } },
    evidence: { kind: "receipt", branch: "domo/11111111" },
  });
});
