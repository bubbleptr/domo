import { closeSync, constants, existsSync, openSync, readdirSync, readlinkSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { errorText, type Ctx } from "./context.ts";
import { readStreamChunks, signalProcessGroup } from "./sandbox.ts";

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export async function directDirectory(path: string) {
  try {
    return (await lstat(path)).isDirectory() && (await realpath(path)) === path;
  } catch (err) {
    if (missing(err)) return false;
    throw err;
  }
}

export async function directories(parent: string): Promise<string[]> {
  if (!(await directDirectory(parent))) return [];
  return (await readdir(parent, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => join(parent, e.name));
}

export type GitCommand = (args: string[], tree: string, registration: string, fds: number[]) => string[];

// Only update-ref needs a writable Git directory (ref locks and packed refs).
const confinedGit: GitCommand = (args, tree, registration, fds) => {
  const branch = args[0] !== "worktree";
  const slot = branch ? dirname(tree) : dirname(dirname(tree));
  const git = ["/usr/bin/git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
    "-c", "status.showUntrackedFiles=all", ...args];
  const writable = branch ? (args[0] === "update-ref" ? [registration] : [])
    : args.includes("remove") ? [tree, registration] : [registration].filter(existsSync);
  if (process.platform === "darwin") {
    const paths = (dirs: string[]) => dirs.map(p => `(subpath ${JSON.stringify(p)})`).join(" ");
    const system = ["/System", "/usr", "/bin", "/Library/Developer", "/Applications/Xcode.app", "/dev", "/private/var/db/xcode_select_link"];
    const profile = [
      "(version 1)(allow default)(deny network*)(deny file-read-data)(deny file-write*)",
      `(allow file-read-data ${paths([...system, slot])})`,
      '(deny process-exec)(allow process-exec (literal "/usr/bin/git") (regex #"^/(Library/Developer/CommandLineTools|Applications/Xcode[^/]*/Contents/Developer)/usr/(bin|libexec/git-core)/git$"))',
      writable.length ? `(allow file-write* ${paths(writable)})` : "",
      '(allow file-write* (literal "/dev/null"))',
    ].join("");
    return ["/usr/bin/sandbox-exec", "-p", profile, ...git];
  }
  const mounts = ["/usr", "/bin", "/lib", "/lib64"].filter(existsSync).flatMap(p => ["--ro-bind", p, p]);
  // A path can be replaced after inspection. Pass bwrap the inspected inode
  // for each workspace mount, and close all parent fds once it has spawned.
  const bind = (path: string, writable: boolean) => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const childFd = 2 + fds.push(fd);
    const pinned = "/proc/self/fd/" + fd;
    if (readlinkSync(pinned) !== path) throw new Error("workspace mount changed: " + path);
    mounts.push(writable ? "--bind-fd" : "--ro-bind-fd", String(childFd), path);
    return pinned;
  };
  bind(slot, false);
  // rmdir needs a writable parent. Bind each sibling read-only so Git can
  // remove the two approved directories without gaining access to another.
  for (const target of writable) {
    if (branch) {
      bind(target, true);
      continue;
    }
    const parent = dirname(target);
    const pinned = bind(parent, true);
    for (const entry of readdirSync(pinned, { withFileTypes: true })) {
      if (entry.name === basename(target)) continue;
      if (!entry.isDirectory() && !entry.isFile()) throw new Error("non-regular entry in worktree registry");
      const sibling = join(parent, entry.name);
      bind(sibling, false);
    }
  }
  return ["bwrap", "--die-with-parent", "--new-session", "--unshare-all", "--dev", "/dev", ...mounts, ...git];
};

async function marker(path: string) {
  if ((await realpath(path)) !== path) return "";
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 8192) return "";
    const buffer = Buffer.alloc(8193);
    const { bytesRead } = await file.read(buffer);
    return bytesRead <= 8192 ? buffer.toString("utf8", 0, bytesRead).trimEnd() : "";
  } finally {
    await file.close();
  }
}

async function treeExists(tree: string) {
  try {
    await lstat(tree);
    return true;
  } catch (err) {
    if (missing(err)) return false;
    throw err;
  }
}

async function git(slot: string, tree: string, registration: string, args: string[], wrap: GitCommand, stdin?: string) {
  const fds: number[] = [];
  let proc;
  try {
    const command = wrap(args, tree, registration, fds);
    proc = Bun.spawn(command, {
      cwd: join(slot, "checkout"),
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
        GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null" },
      stdio: [stdin ? new Blob([stdin]) : "ignore", "pipe", "pipe", ...fds], detached: true,
    });
  } finally {
    for (const fd of fds) closeSync(fd);
  }
  const timeout = setTimeout(() => signalProcessGroup(proc.pid, "SIGKILL"), 60_000);
  let detail = "";
  try {
    const [code, output] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      readStreamChunks(proc.stderr, chunk => {
        if (detail.length < 512) detail += new TextDecoder().decode(chunk.subarray(0, 512 - detail.length));
      }),
    ]);
    if (code !== 0) throw new Error(detail.trim() || `git ${args[0]} exited ${code}`);
    return output;
  } finally {
    clearTimeout(timeout);
  }
}

export async function reclaimBranches(ctx: Ctx, slot: string, base: string, age: number, idle: () => boolean, wrap = confinedGit) {
  const checkout = join(slot, "checkout");
  const common = join(checkout, ".git");
  if (!(await directDirectory(common)) || !idle()) return;
  const run = (args: string[], stdin?: string) => git(slot, checkout, common, args, wrap, stdin);
  const baseline = `refs/heads/${base}`;
  const key = `merged:${slot}:${base}`;
  const previous = ctx.kv.get<Record<string, { oid: string; since: number }>>(key) ?? {};
  const next: typeof previous = {};
  const refs = await run(["for-each-ref", "--format=%(refname) %(objectname) %(symref)", baseline]);
  const tip = refs.split("\n").find(line => line.startsWith(baseline + " ") && line.endsWith(" "))?.split(" ")[1];
  if (!tip) return ctx.kv.delete(key);
  if (!idle()) return;
  const merged = await run(["for-each-ref", `--merged=${tip}`, "--format=%(refname) %(objectname) %(symref)%(if)%(worktreepath)%(then)busy%(end)", "refs/heads/domo/"]);
  const now = ctx.clock.now();
  const deletes: string[] = [];
  for (const line of merged.split("\n")) {
    const match = /^(refs\/heads\/domo\/([^\s\uFFFD]+)) ([a-f0-9]+) $/.exec(line);
    if (!match) continue;
    const ref = match[1]!, slug = match[2]!, oid = match[3]!;
    if (ref === baseline) continue;
    const task = ctx.ledger.get(`task:${slug}`);
    if (task && task.status !== "completed" && task.status !== "closed") continue;
    const old = previous[ref];
    if (old?.oid === oid && Math.max(old.since, task?.updatedAt ?? 0) < now - age) deletes.push(`delete ${ref} ${oid}`);
    else next[ref] = old?.oid === oid ? old : { oid, since: now };
  }
  if (!idle()) return;
  // Verify both ends of the ancestry check in one transaction. Never follow a symbolic ref.
  if (deletes.length) await run(["update-ref", "--no-deref", "--stdin"], `verify ${baseline} ${tip}\n${deletes.join("\n")}\n`);
  if (Object.keys(next).length) ctx.kv.set(key, next);
  else ctx.kv.delete(key);
}

export async function reclaimWorktrees(ctx: Ctx, slot: string, worker: string, idle: () => boolean, wrap = confinedGit) {
  const trees = join(slot, "worktrees");
  if (!(await directDirectory(trees))) return;
  const common = join(slot, "checkout", ".git");
  for (const registration of await directories(join(common, "worktrees"))) {
    if (!idle()) return;
    try {
      const backlink = resolve(registration, await marker(join(registration, "gitdir")));
      const tree = dirname(backlink);
      const id = basename(tree);
      if (basename(backlink) !== ".git" || dirname(tree) !== trees || !/^[0-9a-f]{8}$/.test(id)) continue;
      if (resolve(registration, await marker(join(registration, "commondir"))) !== common) continue;
      const head = await marker(join(registration, "HEAD"));
      const branchOwner = head.match(/^ref: refs\/heads\/task\/([0-9a-f]{8})$/)?.[1];
      if (branchOwner && branchOwner !== id) continue;
      const present = await treeExists(tree);
      if (present) {
        if (!(await directDirectory(tree))) continue;
        const pointer = await marker(backlink);
        if (!pointer.startsWith("gitdir: ") || resolve(tree, pointer.slice(8)) !== registration) continue;
      }
      const task = ctx.ledger.get("task:" + id);
      if (!idle() || task?.worker !== worker || (task.status !== "closed" && task.status !== "completed")) continue;
      if (task.status === "completed" && !head.startsWith("ref: refs/heads/")) continue;
      if (present) {
        const force = task.status === "closed" ? ["--force"] : [];
        await git(slot, tree, registration, ["worktree", "remove", ...force, "--", tree], wrap);
      }
      // Git's prune is repository-wide. Its sandbox grants write access only
      // to this registration, including on retry after an interrupted removal.
      if (idle()) await git(slot, tree, registration, ["worktree", "prune", "--expire=now"], wrap);
    } catch (err) {
      ctx.log(`workspace GC (${registration}): ${errorText(err)}`);
    }
  }
}
