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
  const shot = { id: "0123456789abcdef", name: "shot.png", mime: "image/png", size: 3, path: "/u/0123456789abcdef/shot.png" };
  feed.add("new", "user", "", { attachments: [shot] });
  const [old, fresh] = feed.page(null, 10).feed;
  expect(old).not.toHaveProperty("attachments");
  expect(fresh!.attachments).toEqual([shot]);
});
