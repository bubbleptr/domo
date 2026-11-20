import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { DesktopAdapter } from "../src/channels/desktop.ts";
import { msgArtifactsKey, msgOriginKey, RouterChannel } from "../src/channels/router.ts";
import { Feed } from "../src/infra/feed.ts";
import { Kv, migrate } from "../src/infra/tables.ts";

let dbs: Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

test("DesktopAdapter suppresses notifications while a focused window is connected and emits otherwise", async () => {
  const notices: { title: string; body: string }[] = [];
  const desktop = new DesktopAdapter((title, body) => notices.push({ title, body }));
  const detachUnfocused = desktop.attach(false);
  expect(desktop.hasFocusedClient).toBe(false);

  desktop.notice("Domo", "Task completed");
  expect(notices).toEqual([{ title: "Domo", body: "Task completed" }]);

  const detachFocused = desktop.attach(true);
  expect(desktop.hasFocusedClient).toBe(true);
  desktop.notice("Domo", "Suppressed");
  await desktop.card({ seq: 1, at: 1, kind: "decision", body: "Need answer", data: null, origin: { channel: "desktop" }, resolved: false }, { channel: "desktop" });
  expect(notices).toHaveLength(1);

  detachFocused();
  detachFocused(); // idempotent
  detachUnfocused();
  expect(desktop.hasFocusedClient).toBe(false);
  await desktop.message("Back in background", { channel: "desktop" });
  expect(notices).toHaveLength(2);
});

test("RouterChannel attaches artifacts from KV on deliver and dedupes notices by key", async () => {
  const db = new Database(":memory:");
  dbs.push(db);
  migrate(db);
  const feed = new Feed(db, () => 1_000);
  const kv = new Kv(db);
  const notices: string[] = [];
  const desktop = new DesktopAdapter((title, body) => notices.push(`${title}: ${body}`));
  const router = new RouterChannel(feed, kv, [desktop]);

  kv.set(msgOriginKey("msg:1"), { channel: "desktop" });
  kv.set(msgArtifactsKey("msg:1"), [{ label: "shot.png", path: "/tmp/shot.png" }]);
  await router.deliver({
    id: "1",
    inboxId: "inbox:domo",
    sessionId: "s:1",
    thread: "canvas:1",
    kind: "message",
    callId: null,
    dedupeKey: "msg:1",
    body: "Here is the screenshot.",
    status: "pending",
    attempts: 1,
    createdAt: 1,
  });

  const delivered = feed.byKey("out:1")!;
  expect(delivered.body).toBe("Here is the screenshot.");
  expect(delivered.artifacts).toEqual([{ label: "shot.png", path: "/tmp/shot.png" }]);

  router.notice("n:1", "Domo", "Task A finished");
  router.notice("n:1", "Domo", "Task A finished");
  expect(notices).toEqual(["Domo: Here is the screenshot.", "Domo: Task A finished"]);
});
