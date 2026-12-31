import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { Feed } from "../src/infra/feed.ts";
import { migrate, TaskLedger } from "../src/infra/tables.ts";

let openDbs: Database[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

function freshDb() {
  const db = new Database(":memory:");
  openDbs.push(db);
  migrate(db);
  return db;
}

test("Feed stores items, omits empty artifacts, preserves non-empty artifacts, pages cleanly, and resolves once", () => {
  const db = freshDb();
  let t = 1_000;
  const feed = new Feed(db, () => ++t);

  const plain = feed.add("m1", "user", "hello", { origin: { channel: "desktop" } })!;
  expect(plain.artifacts).toBeUndefined();
  expect(plain.artifactRef).toBeUndefined();
  expect(feed.add("m1", "user", "duplicate")).toBeNull();

  const withArt = feed.add("m2", "domo", "ready", {
    origin: { channel: "desktop" },
    artifacts: [{ label: "out.png", path: "/tmp/out.png" }],
  })!;
  expect(withArt.artifacts).toEqual([{ label: "out.png", path: "/tmp/out.png" }]);

  feed.add("m3", "notice", "done");
  const page1 = feed.page(null, 2);
  expect(page1.feed.map((i) => i.body)).toEqual(["ready", "done"]);
  expect(page1.more).toBe(true);
  const page2 = feed.page(page1.feed[0]!.seq, 2);
  expect(page2.feed.map((i) => i.body)).toEqual(["hello"]);
  expect(page2.more).toBe(false);

  expect(feed.resolve("m2")).toBe(true);
  expect(feed.resolve("m2")).toBe(false);
  expect(feed.byKey("m2")!.resolved).toBe(true);

  const withRef = feed.add("m4-ref", "user", "revise section", {
    origin: { channel: "desktop" },
    artifactRef: { id: "art:p1", rev: 1, kind: "document", label: "Plan", path: "/tmp/p.md", anchor: "Intro" },
  })!;
  expect(withRef.artifactRef).toEqual({
    id: "art:p1",
    rev: 1,
    kind: "document",
    label: "Plan",
    path: "/tmp/p.md",
    anchor: "Intro",
  });
  expect(feed.byKey("m4-ref")!.artifactRef).toEqual(withRef.artifactRef);
});

test("migrate upgrades legacy pre-refactor domo_tasks and domo_feed schemas without data loss or NOT NULL errors on new inserts", () => {
  const db = new Database(":memory:");
  openDbs.push(db);
  db.run(`
    CREATE TABLE domo_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE domo_feed (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL UNIQUE,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      data TEXT,
      origin TEXT,
      resolved INTEGER NOT NULL DEFAULT 0,
      attachments TEXT
    );
    CREATE TABLE domo_tasks (
      id TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      title TEXT NOT NULL,
      origin TEXT NOT NULL,
      worker TEXT,
      trusted INTEGER NOT NULL,
      branch TEXT NOT NULL,
      session_id TEXT,
      status TEXT NOT NULL,
      receipt TEXT,
      close_pending INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  db.query(
    "INSERT INTO domo_tasks (id, repo, title, origin, worker, trusted, branch, session_id, status, receipt, close_pending, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "task:old00001",
    "app",
    "Ship release",
    JSON.stringify({ channel: "desktop" }),
    "coder-1",
    1,
    "domo/old00001",
    "s:1",
    "merged",
    JSON.stringify({ summary: "Merged feature", artifacts: [{ label: "app.tar", path: "/tmp/app.tar" }] }),
    0,
    100,
    200,
  );
  db.query(
    "INSERT INTO domo_tasks (id, repo, title, origin, worker, trusted, branch, session_id, status, receipt, close_pending, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("task:old00002", "app", "Verifying PR", JSON.stringify({ channel: "desktop" }), "coder-2", 1, "domo/old00002", "s:2", "verifying", null, 0, 100, 200);
  db.query(
    "INSERT INTO domo_tasks (id, repo, title, origin, worker, trusted, branch, session_id, status, receipt, close_pending, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "task:rev00003",
    "app",
    "Review round",
    JSON.stringify({ channel: "desktop" }),
    "coder-1",
    1,
    "domo/rev00003",
    "s:3",
    "in_review",
    JSON.stringify({ summary: "Ready for alignment", artifacts: [{ label: "shot.png", path: "/tmp/shot.png" }] }),
    0,
    100,
    200,
  );

  db.query("INSERT INTO domo_feed (key, at, kind, body, data, resolved) VALUES (?, ?, ?, ?, ?, ?)").run(
    "ap:q1",
    150,
    "approval",
    "Which DB?",
    JSON.stringify({ callId: "q1", kind: "question", agent: "coder-1", taskId: "task:old00001", title: "Ship release" }),
    0,
  );
  db.query("INSERT INTO domo_feed (key, at, kind, body, data, resolved) VALUES (?, ?, ?, ?, ?, ?)").run(
    "rc:old1",
    160,
    "receipt",
    "Ready",
    JSON.stringify({ taskId: "task:old00001", title: "Ship release", receipt: { summary: "Legacy ok" } }),
    0,
  );

  migrate(db);

  const ledger = new TaskLedger(db, () => 999);
  const t1 = ledger.get("task:old00001")!;
  expect(t1.workItemId).toBe("legacy:task:old00001");
  expect(ledger.list({ includeClosed: true })).toHaveLength(3);
  expect(db.query("SELECT * FROM domo_work_items").all()).toEqual([]);
  expect(t1.status).toBe("completed");
  expect(t1.summary).toBe("Merged feature");
  expect(t1.artifacts).toEqual([{ label: "app.tar", path: "/tmp/app.tar" }]);

  const t2 = ledger.get("task:old00002")!;
  expect(t2.status).toBe("active");
  const t3 = ledger.get("task:rev00003")!;
  expect(t3.status).toBe("in_review");
  expect(t3.summary).toBe("Ready for alignment");
  expect(t3.artifacts).toEqual([{ label: "shot.png", path: "/tmp/shot.png" }]);

  // Legacy NOT NULL columns (`repo`, `trusted`, `branch`) must not reject inserts after migration.
  const fresh = ledger.insert({ id: "task:new00003", title: "New task", worker: "coder-1", origin: { channel: "desktop" }, status: "active" });
  expect(fresh.status).toBe("active");
  expect(fresh.workItemId).toStartWith("work:");
  expect(() => ledger.insert(fresh)).toThrow();
  expect(db.query("SELECT id FROM domo_work_items").all()).toEqual([{ id: fresh.workItemId }]);
  expect(ledger.get("task:new00003")!.title).toBe("New task");

  const feed = new Feed(db, () => 999);
  const items = feed.recent();
  expect(items.every(item => item.projectId === undefined)).toBe(true);
  expect(feed.page(null, 50, "proj:app")).toEqual({ feed: [], more: false });
  expect(items.find((i) => i.body === "Which DB?")!.kind).toBe("decision");
  const rcItem = items.find((i) => i.body === "Ready")!;
  expect(rcItem.kind).toBe("decision");
  expect(rcItem.resolved).toBe(true);
});
