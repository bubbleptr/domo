import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { TaskStatus } from "../src/domain/task.ts";
import { cleanup, sh, world, type World } from "./support.ts";

afterEach(cleanup);

const worker = "coder-1";
const hour = 3600_000;
const slot = (w: World) => join(realpathSync(w.config.workspacesDir), "agents", worker, "repos", "github.com", "demo", "project");

function record(w: World, id: string, status: TaskStatus, owner = worker) {
  return w.d.ctx.ledger.insert({ id: `task:${id}`, title: id, origin: { channel: "desktop" }, worker: owner, status });
}

function file(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

async function repo(w: World) {
  const checkout = join(slot(w), "checkout");
  mkdirSync(checkout, { recursive: true });
  await sh(["git", "init", "-q", "-b", "main"], checkout);
  file(join(checkout, "source"), "committed\n");
  await sh(["git", "add", "source"], checkout);
  await sh(["git", "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base"], checkout);
  return async (id: string) => {
    const tree = join(slot(w), "worktrees", id);
    await sh(["git", "worktree", "add", "-qb", "task/" + id, tree], checkout);
    return tree;
  };
}

// Run real Git on these private fixtures even inside a non-nestable macOS sandbox.
const gitCommand = (args: string[]) => ["/usr/bin/git", ...args];

test("only expired domo branches still merged into the configured base and not checked out are removed", async () => {
  const w = await world({ config: { retention: { branchDays: 2, base: "stable" } }, workspaceGc: { gitCommand } });
  await repo(w);
  const git = (...args: string[]) => sh(["git", ...args], join(slot(w), "checkout"));
  for (const ref of ["stable", "domo/merged", "domo/moved", "domo/checked", "domo/abcabcab", "task/merged"]) await git("branch", ref);
  record(w, "abcabcab", "in_review");
  await git("switch", "domo/moved");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "unmerged");
  await git("branch", "domo/unmerged");
  await git("switch", "main");
  await git("merge", "--ff-only", "domo/unmerged");
  await git("branch", "-f", "domo/moved", "stable");
  await w.d.sync();
  const gc = w.d.ctx.workspaceGc;
  await gc.drain();
  await git("branch", "-f", "domo/moved", "main");
  await git("switch", "domo/checked");
  w.clock.advance(48 * hour);
  gc.pass();
  await gc.drain();
  expect(await git("branch", "--list", "domo/merged")).toContain("domo/merged");
  w.clock.advance(1);
  gc.sweepNow();
  await gc.drain();
  expect(w.logs).toEqual([]);
  const refs = await git("branch", "--format=%(refname:short)");
  expect(refs).not.toContain("domo/merged");
  for (const ref of ["domo/checked", "domo/moved", "domo/unmerged", "domo/abcabcab", "task/merged"]) expect(refs).toContain(ref);
});

test("a branch that advances between the merge check and deletion keeps its new commit", async () => {
  const w = await world({ workspaceGc: { gitCommand(args) {
    if (args[0] !== "update-ref") return gitCommand(args);
    return ["/bin/sh", "-c", 'git branch -f domo/race ahead && exec git "$@"', "git", ...args];
  } } });
  await repo(w);
  const git = (...args: string[]) => sh(["git", ...args], join(slot(w), "checkout"));
  await git("branch", "domo/race");
  await git("switch", "-c", "ahead");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "new work");
  await w.d.sync();
  await w.d.ctx.workspaceGc.drain();
  w.clock.advance(31 * 24 * hour);
  await w.d.sync();
  await w.d.ctx.workspaceGc.drain();
  expect(await git("rev-parse", "domo/race")).toBe(await git("rev-parse", "ahead"));
});

test("artifact retention protects open and recent owners, cross-task and feed references, fresh files and links", async () => {
  const w = await world({ config: { retention: { artifactDays: 1 } } });
  const root = join(w.config.home, "artifacts");
  const snap = (id: string) => join(root, id, "report");
  const keep = ["aaaaaaaa", "bbbbbbbb", "cccccccc", "dddddddd", "eeeeeeee", "canvas"];
  for (const id of [...keep, "00000000", "11111111"]) {
    file(snap(id), id);
    utimesSync(snap(id), 1, 1);
    utimesSync(dirname(snap(id)), 1, 1);
  }
  symlinkSync(join(root, "canvas"), join(root, "ffffffff"));
  record(w, "00000000", "completed");
  record(w, "aaaaaaaa", "in_review");
  w.d.ctx.ledger.update("task:aaaaaaaa", { artifacts: [{ label: "other", path: snap("cccccccc") }] });
  w.clock.advance(25 * hour);
  record(w, "bbbbbbbb", "completed");
  w.d.ctx.feed.add("recent", "notice", "report", { artifacts: [{ label: "file", path: snap("dddddddd") }] });
  utimesSync(snap("eeeeeeee"), 1, w.clock.now() / 1000);
  await w.d.sync();
  await w.d.ctx.workspaceGc.drain();
  for (const id of ["00000000", "11111111"]) expect(existsSync(join(root, id))).toBe(false);
  for (const id of [...keep, "ffffffff"]) expect(existsSync(snap(id))).toBe(true);
});

test("complete and discard reclaim linked worktrees, preserve branches and respect task ownership", async () => {
  const commands: string[] = [];
  const w = await world({ workspaceGc: { gitCommand(args) { commands.push(args.join(" ")); return gitCommand(args); } } });
  const add = await repo(w);
  const clean = await add("00000001");
  const dirty = await add("00000002");
  const discard = await add("00000003");
  file(join(dirty, "source"), "local edit");
  file(join(discard, "untracked"), "discard me");
  for (const id of ["00000001", "00000002", "00000003"]) record(w, id, "in_review");

  const keep: string[] = [];
  for (const [i, status] of (["queued", "active", "awaiting_user", "in_review", "dead"] as const).entries()) {
    const id = "abcdef0" + i;
    record(w, id, status);
    keep.push(await add(id));
  }
  keep.push(await add("deadbeef"));
  keep.push(await add("badcafee"));
  record(w, "badcafee", "closed", "another teammate");
  file(join(slot(w), "worktrees", "facefeed", "scratch"), "unregistered");
  record(w, "facefeed", "closed");

  w.d.ctx.workspaceGc.pass();
  await w.d.ctx.workspaceGc.drain();
  expect(keep.every(existsSync)).toBe(true);
  // Pin the queued fixture while sync schedules the other tasks.
  w.d.ctx.ledger.update("task:abcdef00", { worker: "unavailable" });
  await w.d.completeTask("task:00000001");
  await w.d.completeTask("task:00000002");
  await w.d.discardTask("task:00000003");
  await w.d.ctx.workspaceGc.drain();
  expect(existsSync(clean) || existsSync(discard)).toBe(false);
  expect(commands.filter(c => c.startsWith("worktree prune"))).toHaveLength(2);
  expect(readFileSync(join(dirty, "source"), "utf8")).toBe("local edit");
  expect(keep.every(existsSync)).toBe(true);
  expect(existsSync(join(slot(w), "worktrees", "facefeed", "scratch"))).toBe(true);
  const checkout = join(slot(w), "checkout");
  expect(readFileSync(join(checkout, "source"), "utf8")).toBe("committed\n");
  expect(await sh(["git", "branch", "--list", "task/0000000*"], checkout)).toContain("task/00000001");
  expect(await sh(["git", "worktree", "list", "--porcelain"], checkout)).not.toContain(clean);
});

test("pending events and runs defer cleanup until idle; a reopened task keeps its tree", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const w = await world({ config: { experimental: { mcp: true } }, coders: [[{ gate }]], workspaceGc: { gitCommand, maxAgeMs: 10 } });
  const add = await repo(w);
  const keep = await add("feed0001");
  const remove = await add("feed0002");
  const stale = join(slot(w), "target/debug/deps", "cached");
  file(join(slot(w), "target/debug/.cargo-lock"), "");
  file(stale, "cached");
  utimesSync(stale, 1, 1);
  record(w, "feed0001", "in_review");
  record(w, "feed0002", "in_review");
  await w.d.dispatchTask({ title: "build", instruction: "build", worker });
  await w.d.completeTask("task:feed0001");
  await w.d.discardTask("task:feed0002");
  expect(w.d.coders[0]!.read.events({ status: "pending" }).length).toBeGreaterThan(0);
  const running = w.d.coders[0]!.step.worker();
  await w.runtimes.coders[0]!.started(1);
  await w.d.sync();
  expect(w.d.coders[0]!.read.events({ status: "in_run" }).length).toBeGreaterThan(0);
  expect([keep, remove, stale].every(existsSync)).toBe(true);
  await w.d.appendTask("task:feed0001", { instruction: "continue" });
  release();
  await running;
  await w.settle();
  await w.d.ctx.workspaceGc.drain();
  expect(existsSync(remove) || existsSync(stale)).toBe(false);
  expect(existsSync(keep)).toBe(true);
});

test("idle sweep reclaims old tasks, expires whole Cargo units and evicts oldest units to budget", async () => {
  const w = await world({ workspaceGc: { gitCommand, budgetBytes: 32_000, maxAgeMs: 24 * hour } });
  const oldTree = await (await repo(w))("aaaaaaaa");
  record(w, "aaaaaaaa", "completed");
  const debug = join(slot(w), "target/debug");
  file(join(debug, ".cargo-lock"), "");
  const write = (name: string, size: number, hours: number) => {
    const path = join(debug, name);
    file(path, "a".repeat(size));
    const stamp = (w.clock.now() - hours * hour) / 1000;
    utimesSync(path, stamp, stamp);
    utimesSync(dirname(path), stamp, stamp);
    return path;
  };
  const hash = "1234567890abcdef";
  const oldest = [
    write("deps/libold-" + hash + ".rlib", 100, 100),
    write(".fingerprint/old-" + hash + "/build-script", 1, 100),
    write("build/old-" + hash + "/output", 200, 100),
    write("incremental/old-crate/state", 200, 100),
  ];
  const excess = write("examples/example-0000000000000001", 24_000, 2);
  const fresh = write("deps/libcurrent-0000000000000002.rlib", 24_000, 1);
  const finalBinary = write("current", 100, 100);
  await w.d.sync();
  await w.d.ctx.workspaceGc.drain();
  expect(oldest.some(existsSync)).toBe(false);
  expect(existsSync(excess)).toBe(false);
  expect(existsSync(fresh)).toBe(true);
  expect(existsSync(finalBinary)).toBe(true);
  expect(existsSync(oldTree)).toBe(false);
});

test("workspace links and redirected Git registrations cannot escape the teammate's directories", async () => {
  const w = await world({ workspaceGc: { gitCommand, budgetBytes: 1 } });
  const add = await repo(w);
  const tree = await add("deadbeef");
  record(w, "deadbeef", "closed");
  const outside = join(w.home, "outside");
  const sentinel = join(outside, "sentinel");
  file(sentinel, "keep");
  writeFileSync(join(tree, ".git"), "gitdir: " + outside + "\n");
  const debug = join(slot(w), "target/debug");
  file(join(debug, ".cargo-lock"), "");
  symlinkSync(outside, join(debug, "deps"));
  const expired = join(debug, "incremental/old");
  file(expired, "evict");
  symlinkSync(outside, join(debug, "incremental", "link"));
  symlinkSync(outside, join(slot(w), "worktrees", "cafebeef"));
  record(w, "cafebeef", "closed");
  symlinkSync(outside, join(dirname(slot(w)), "other"));
  await w.d.sync();
  await w.d.ctx.workspaceGc.drain();
  expect(existsSync(expired)).toBe(false);
  expect(readFileSync(sentinel, "utf8")).toBe("keep");
  expect(existsSync(join(tree, "source"))).toBe(true);
  expect(existsSync(join(debug, "deps"))).toBe(true);
});

test("external Cargo locks defer eviction until a later idle sweep", async () => {
  for (const lock of [".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock"]) {
    const w = await world({ workspaceGc: { budgetBytes: 1, intervalMs: 1 } });
    const debug = join(slot(w), "target/debug");
    file(join(debug, ".cargo-lock"), "");
    const artifact = join(debug, "deps", "old");
    file(artifact, "keep while locked");
    const proc = Bun.spawn(["/usr/bin/python3", "-IS", "-c",
      "import fcntl,sys; f=open(sys.argv[1],'w'); fcntl.flock(f,fcntl.LOCK_EX); print('locked',flush=True); input()", join(debug, lock)],
      { stdin: "pipe", stdout: "pipe" });
    try {
      await proc.stdout.getReader().read();
      await w.d.sync();
      await w.d.ctx.workspaceGc.drain();
      expect(existsSync(artifact)).toBe(true);
    } finally {
      proc.stdin.write("\n");
      proc.stdin.end();
      await proc.exited;
    }
    w.clock.advance(10);
    await w.d.sync();
    await w.d.ctx.workspaceGc.drain();
    expect(existsSync(artifact)).toBe(false);
  }
});

test("a follow-up waits for admitted Git removal before reopening the task", async () => {
  let admitted!: () => void;
  const started = new Promise<void>(resolve => { admitted = resolve; });
  const w: World = await world({ config: { experimental: { mcp: true } }, workspaceGc: {
    gitCommand(args) {
      if (!args.includes("remove")) return gitCommand(args);
      admitted();
      return ["/bin/sh", "-c", 'while [ ! -f "$1" ]; do sleep .02; done; shift; exec /usr/bin/git "$@"',
        "maintenance", join(w.home, "release"), ...args];
    },
  } });
  const tree = await (await repo(w))("bbbbbbbb");
  const id = record(w, "bbbbbbbb", "in_review").id;
  await w.d.completeTask(id);
  await started;
  const reopening = w.d.appendTask(id, { instruction: "resume on the saved branch" });
  try {
    expect(w.d.ctx.ledger.get(id)?.status).toBe("completed");
    expect(existsSync(tree)).toBe(true);
  } finally {
    file(join(w.home, "release"), "");
    await reopening;
  }
  expect(w.d.ctx.ledger.get(id)?.status).toBe("active");
  expect(existsSync(tree)).toBe(false);
});

test("Git failure leaves the task completed and the periodic pass retries", async () => {
  let fail = true;
  const w = await world({ workspaceGc: { intervalMs: 10, gitCommand: args => fail ? ["/usr/bin/false"] : gitCommand(args) } });
  const tree = await (await repo(w))("cccccccc");
  const id = record(w, "cccccccc", "in_review").id;
  await w.d.completeTask(id);
  await w.d.ctx.workspaceGc.drain();
  expect(w.d.ctx.ledger.get(id)?.status).toBe("completed");
  expect(existsSync(tree)).toBe(true);
  expect(w.logs.some(line => line.includes("workspace GC") && line.includes(basename(tree)))).toBe(true);
  fail = false;
  w.clock.advance(10);
  await w.d.sync();
  await w.d.ctx.workspaceGc.drain();
  expect(existsSync(tree)).toBe(false);
});

test("production Git confinement reclaims a fixture only when the OS sandbox is available", async () => {
  const w = await world({});
  const tree = await (await repo(w))("dddddddd");
  record(w, "dddddddd", "completed");
  const probe = process.platform === "darwin" ? ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"]
    : ["bwrap", "--unshare-all", "--ro-bind", "/", "/", "/usr/bin/true"];
  const probeResult = Bun.which(probe[0]!) ? Bun.spawnSync(probe) : null;
  const sandboxAvailable = probeResult?.exitCode === 0;
  await w.d.sync();
  await w.d.ctx.workspaceGc.drain();
  if (sandboxAvailable) {
    expect(existsSync(tree)).toBe(false);
  } else {
    expect(existsSync(tree)).toBe(true);
    expect(w.logs.some(line => line.includes("workspace GC") && line.includes(basename(tree)))).toBe(true);
    if (process.platform === "darwin" && probeResult?.stderr.toString().includes("sandbox_apply")) {
      expect(w.logs.some(line => line.includes("sandbox_apply"))).toBe(true);
    }
  }
});

test("a repos symlink cannot redirect maintenance into another workspace", async () => {
  const w = await world({ workspaceGc: { gitCommand, budgetBytes: 1 } });
  const tree = await (await repo(w))("eeeeeeee");
  record(w, "eeeeeeee", "closed");
  const cache = join(slot(w), "target/debug");
  file(join(cache, ".cargo-lock"), "");
  file(join(cache, "deps/old"), "keep");
  const repos = join(w.config.workspacesDir, "agents", worker, "repos");
  const other = join(w.home, "other-repos");
  renameSync(repos, other);
  symlinkSync(other, repos);
  await w.d.sync();
  await w.d.ctx.workspaceGc.drain();
  expect(existsSync(tree)).toBe(true);
  expect(existsSync(join(cache, "deps/old"))).toBe(true);
});

test("idle retry prunes the Git registration of an already missing terminal tree", async () => {
  const w = await world({ workspaceGc: { gitCommand } });
  const tree = await (await repo(w))("ffffffff");
  record(w, "ffffffff", "completed");
  rmSync(tree, { recursive: true });
  const registration = join(slot(w), "checkout/.git/worktrees/ffffffff");
  expect(existsSync(registration)).toBe(true);
  await w.d.sync();
  await w.d.ctx.workspaceGc.drain();
  expect(existsSync(registration)).toBe(false);
});
