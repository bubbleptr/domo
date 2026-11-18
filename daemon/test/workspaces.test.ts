import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { migrateWorktrees } from "../src/app/workspaces.ts";
import { cleanup, sh, world } from "./support.ts";

afterEach(cleanup);

const dispatch = { calls: [{ tool: "dispatch_task", callId: "d1", args: { repo: "app", title: "feature", instruction: "add feature.txt" } }] };
const halfway = { calls: [{ tool: "write", callId: "w", args: { path: "wip.txt", content: "half done\n" } }] };

test("an open task's worktree in the old layout moves into the workspaces directory with its uncommitted work", async () => {
  const w = await world({ domo: [dispatch], coders: [[halfway], [halfway]] });
  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  const hex = task!.id.slice(5);
  const repo = w.config.repos.app!.path;
  const now = join(w.config.workspacesDir, "tasks", "app", hex);
  // What an older domod left: the worktree under <home>/worktrees, and the session pointing there.
  const old = join(w.config.home, "worktrees", "app", hex);
  mkdirSync(dirname(old), { recursive: true });
  await sh(["git", "worktree", "move", now, old], repo);
  w.store.db.query("UPDATE sessions SET workdir = ? WHERE id = ?").run(old, task!.sessionId);

  const logs: string[] = [];
  await migrateWorktrees(w.store.db, w.config, (l) => logs.push(l));

  expect(readFileSync(join(now, "wip.txt"), "utf8")).toBe("half done\n");
  expect(existsSync(old)).toBe(false);
  expect(w.store.db.query<{ workdir: string }, [string]>("SELECT workdir FROM sessions WHERE id = ?").get(task!.sessionId!)!.workdir).toBe(now);
  expect(await sh(["git", "worktree", "list"], repo)).toContain(now);
  expect(logs.join("\n")).toContain(now);
});

test("without workspacesDir the workspaces sit beside domo's home; ~ means the user's home; inside the home is refused", async () => {
  const w = await world({});
  const file = join(w.config.home, "config.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  delete raw.workspacesDir;
  await Bun.write(file, JSON.stringify(raw));
  expect(loadConfig(w.config.home).workspacesDir).toBe(`${w.config.home}-workspaces`);
  await Bun.write(file, JSON.stringify({ ...raw, workspacesDir: "~/work" }));
  expect(loadConfig(w.config.home).workspacesDir).toBe(join(process.env.HOME!, "work"));
  await Bun.write(file, JSON.stringify({ ...raw, workspacesDir: join(w.config.home, "workspaces") }));
  expect(() => loadConfig(w.config.home)).toThrow("outside");
});
