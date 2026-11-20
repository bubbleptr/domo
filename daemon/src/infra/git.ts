import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync } from "node:fs";
import { dirname } from "node:path";
import type { RepoConfig } from "../config.ts";
import type { DiffFile, DiffStat } from "../domain/task.ts";

export type Run = { code: number; out: string; err: string };

export async function sh(cmd: string[], cwd: string, signal?: AbortSignal): Promise<Run> {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", ...(signal ? { signal } : {}) });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

/**
 * Like `sh`, but keeps at most `limit` characters of stdout: once past it the command is killed and the rest is never
 * read, so a huge blob or an endless writer costs no more than the limit.
 */
export async function shHead(cmd: string[], cwd: string, limit: number): Promise<Run & { truncated: boolean }> {
  const p = Bun.spawn(cmd, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const err = new Response(p.stderr).text();
  const reader = p.stdout.getReader();
  const decoder = new TextDecoder();
  let out = "";
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
    if (out.length > limit) {
      truncated = true;
      p.kill("SIGKILL");
      await reader.cancel().catch(() => {});
      break;
    }
  }
  if (!truncated) out += decoder.decode();
  const code = await p.exited;
  return { code: truncated ? 0 : code, out: truncated ? out.slice(0, limit) : out, err: await err, truncated };
}

/** NUL-separated git output, read as it is: trimming would change a path that starts or ends with a space. */
async function gitPaths(args: string[], cwd: string): Promise<string[]> {
  const r = await sh(["git", ...args], cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.err.trim() || r.out.trim()}`);
  return r.out.split("\0").filter(Boolean);
}

async function git(args: string[], cwd: string): Promise<string> {
  const r = await sh(["git", ...args], cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.err.trim() || r.out.trim()}`);
  return r.out.trim();
}

/** A worktree at `dir` on a new branch `branch` from `base`; reused as it is when the directory exists. */
export async function addWorktree(repo: string, dir: string, branch: string, base: string): Promise<void> {
  if (existsSync(dir)) return;
  mkdirSync(dirname(dir), { recursive: true });
  const exists = (await sh(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repo)).code === 0;
  await git(exists ? ["worktree", "add", dir, branch] : ["worktree", "add", "-b", branch, dir, base], repo);
}

/** A detached worktree at `dir` checked out at `rev`; reused when it exists. */
export async function addDetachedWorktree(repo: string, dir: string, rev: string): Promise<void> {
  if (existsSync(dir)) return;
  mkdirSync(dirname(dir), { recursive: true });
  await git(["worktree", "add", "--detach", dir, rev], repo);
}

/** Removes the worktree directory; the branch stays (spec §4.4). */
export async function removeWorktree(repo: string, dir: string): Promise<void> {
  if (existsSync(dir)) {
    const r = await sh(["git", "worktree", "remove", "--force", dir], repo);
    if (r.code !== 0) rmSync(dir, { recursive: true, force: true });
  }
  await sh(["git", "worktree", "prune"], repo);
}

export const head = (cwd: string) => git(["rev-parse", "HEAD"], cwd);
export const isClean = async (cwd: string) => (await git(["status", "--porcelain"], cwd)) === "";
export const checkout = (cwd: string, rev: string) => git(["checkout", "--quiet", "--detach", rev], cwd);
export const revParse = (cwd: string, rev: string) => git(["rev-parse", rev], cwd);

export async function refExists(repo: string, ref: string): Promise<boolean> {
  return (await sh(["git", "rev-parse", "--verify", "--quiet", ref], repo)).code === 0;
}

/** Updates `refs/remotes/origin/<base>` even on single-branch clones or force-pushes. */
export async function fetchBase(repo: string, base: string): Promise<void> {
  await git(["fetch", "--quiet", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`], repo);
}

export async function pushBranch(repo: string, branch: string, forceWithLease = false): Promise<void> {
  await git(["push", ...(forceWithLease ? ["--force-with-lease"] : []), "-u", "origin", branch], repo);
}

/** The base ref a task compares and branches from: `origin/<base>` in PR mode when present locally, else `<base>`. */
export async function repoBaseRef(repo: Pick<RepoConfig, "path" | "base" | "delivery">): Promise<string> {
  if (repo.delivery === "pr" && (await refExists(repo.path, `refs/remotes/origin/${repo.base}`))) {
    return `origin/${repo.base}`;
  }
  return repo.base;
}

/** The files `rev` changes since it left `base`, capped at `limit` listed; totals count them all. */
export async function diffStat(repo: string, base: string, rev: string, limit: number): Promise<DiffStat> {
  // -z keeps paths raw; without it git quotes any path outside ASCII.
  const lines = await gitPaths(["diff", "--numstat", "--no-renames", "-z", `${base}...${rev}`], repo);
  const files: DiffFile[] = lines.map((line) => {
    const [a, r, ...path] = line.split("\t");
    const count = (n: string | undefined) => (n === "-" ? null : Number(n));
    return { path: path.join("\t"), added: count(a), removed: count(r) };
  });
  files.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  const sum = (k: "added" | "removed") => files.reduce((n, f) => n + (f[k] ?? 0), 0);
  return { changed: files.length, added: sum("added"), removed: sum("removed"), files: files.slice(0, limit) };
}

/**
 * The worktree as it is now, as a tree object: tracked and untracked files, ignored ones left out. Built in a scratch
 * index, so the real one (what the coder staged) is untouched.
 */
export async function workingTree(cwd: string): Promise<string> {
  const gitPath = (name: string) => git(["rev-parse", "--path-format=absolute", "--git-path", name], cwd);
  const index = await gitPath("domo-snapshot.index");
  // From the real index, so tracked files that .gitignore matches stay in the snapshot.
  const real = await gitPath("index");
  if (existsSync(real)) {
    // Git re-hashes an entry whose mtime isn't older than the index's own (racy git). A fresh copy would look newer
    // than every entry, so a same-size rewrite in the second the real index was written would pass as unchanged.
    // Stat before copying and floor to whole seconds: the copy may look older than the real index, never newer.
    const at = Math.floor(statSync(real).mtimeMs / 1000);
    copyFileSync(real, index);
    utimesSync(index, at, at);
  }
  const run = async (args: string[]) => {
    const p = Bun.spawn(["git", ...args], { cwd, env: { ...process.env, GIT_INDEX_FILE: index }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${err.trim()}`);
    return out.trim();
  };
  try {
    await run(["add", "-A"]);
    return await run(["write-tree"]);
  } finally {
    rmSync(index, { force: true });
  }
}

/** Paths that differ between two trees. */
export async function changedPaths(cwd: string, a: string, b: string): Promise<string[]> {
  return gitPaths(["diff-tree", "-r", "--name-only", "--no-renames", "-z", a, b], cwd);
}

/** Untracked files that aren't ignored, relative to `cwd`. */
export async function untracked(cwd: string): Promise<string[]> {
  return gitPaths(["ls-files", "--others", "--exclude-standard", "-z"], cwd);
}

export async function commitsAhead(cwd: string, base: string, rev = "HEAD"): Promise<number> {
  return Number(await git(["rev-list", "--count", `${base}..${rev}`], cwd));
}

/** Whether `rev` merges into `base` without conflicts, without touching any checkout (`git merge-tree --write-tree`). */
export async function mergesCleanly(repo: string, base: string, rev: string): Promise<boolean> {
  const r = await sh(["git", "merge-tree", "--write-tree", "--name-only", base, rev], repo);
  if (r.code > 1) throw new Error(`git merge-tree failed: ${r.err.trim()}`);
  return r.code === 0;
}

/** `rev` does not merge into the base, at commit `base`, without conflicts. Nothing was changed. */
export class MergeConflict extends Error {
  constructor(
    message: string,
    readonly base: string,
  ) {
    super(message);
  }
}

/**
 * The worktree that holds `ref`, as a real path: checked out there, or being rebased there (HEAD is detached while a
 * rebase is paused, and the rebase updates the ref when it finishes). Null when no worktree holds it.
 */
async function heldAt(repo: string, ref: string): Promise<{ at: string; rebasing: boolean } | null> {
  const fields = await gitPaths(["worktree", "list", "--porcelain", "-z"], repo);
  const trees: string[] = [];
  for (const f of fields) {
    if (f.startsWith("worktree ")) trees.push(f.slice("worktree ".length));
    else if (f === `branch ${ref}`) return { at: realpathSync(trees.at(-1)!), rebasing: false };
  }
  for (const at of trees) {
    for (const state of ["rebase-merge", "rebase-apply"]) {
      const r = await sh(["git", "rev-parse", "--path-format=absolute", "--git-path", `${state}/head-name`], at);
      const file = r.out.trim();
      if (r.code === 0 && existsSync(file) && readFileSync(file, "utf8").trim() === ref) return { at: realpathSync(at), rebasing: true };
    }
  }
  return null;
}

/**
 * Lands `rev` on `base` as a merge commit, as `merge --no-ff` would, without merging in anyone's checkout: the merge
 * is built from objects (`merge-tree`, `commit-tree`). Where `base` is checked out in `repo`, that checkout is then
 * fast-forwarded, never autostashed: git refuses, changing nothing, when local changes touch a file the merge brings
 * in. Where nothing has it checked out, only the ref moves, and only if it still points where the merge was built from.
 */
export async function landMerge(repo: string, base: string, rev: string, message: string): Promise<string> {
  const ref = `refs/heads/${base}`;
  const from = await git(["rev-parse", "--verify", `${ref}^{commit}`], repo);
  const m = await sh(["git", "merge-tree", "--write-tree", from, rev], repo);
  if (m.code === 1) throw new MergeConflict(`${rev.slice(0, 8)} does not merge cleanly into ${base} as it is now.`, from);
  if (m.code !== 0) throw new Error(`git merge-tree failed: ${m.err.trim()}`);
  const tree = m.out.split("\n")[0]!.trim();
  // commit-tree ignores commit.gpgSign, which merge --no-ff honoured.
  const sign = (await sh(["git", "config", "--type=bool", "--get", "commit.gpgSign"], repo)).out.trim() === "true";
  const merged = await git(["commit-tree", ...(sign ? ["-S"] : []), tree, "-p", from, "-p", rev, "-m", message], repo);
  const held = await heldAt(repo, ref);
  if (held?.rebasing) throw new Error(`${base} is being rebased in ${held.at}; not merging until that rebase is done.`);
  const at = held?.at ?? null;
  if (at === null) {
    await git(["update-ref", "-m", message, ref, merged, from], repo);
    return merged;
  }
  if (at !== realpathSync(await git(["rev-parse", "--show-toplevel"], repo))) {
    throw new Error(`${base} is checked out in ${at}; not merging into another checkout.`);
  }
  const ff = await sh(["git", "merge", "--ff-only", "--no-autostash", "--quiet", merged], at);
  if (ff.code !== 0) throw new Error(`Not merging into ${base}: ${(ff.err.trim() || ff.out.trim()).replace(/\n\s*/g, " ")}`);
  return merged;
}
