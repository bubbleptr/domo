import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedPaths, landMerge, MergeConflict, sh, shHead, workingTree } from "../src/infra/git.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("a same-size rewrite in the second the index was written shows up between two snapshots", async () => {
  const repo = mkdtempSync(join(tmpdir(), "domo-git-"));
  dirs.push(repo);
  const git = (...args: string[]) => sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], repo);
  await git("init", "-q");
  // ctime can't be set; without this a rewrite that crosses a second boundary would be caught by ctime alone.
  await git("config", "core.trustctime", "false");
  writeFileSync(join(repo, "gen.json"), "[]\n");
  await git("add", "gen.json");
  await git("commit", "-qm", "gen");
  // The state a checkout leaves when a check rewrites a file in the same second: entry and index share an mtime.
  const t = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000);
  utimesSync(join(repo, "gen.json"), t, t);
  await git("update-index", "--refresh");
  utimesSync(join(repo, ".git", "index"), t, t);

  const before = await workingTree(repo);
  writeFileSync(join(repo, "gen.json"), "{}\n");
  utimesSync(join(repo, "gen.json"), t, t);

  expect(await changedPaths(repo, before, await workingTree(repo))).toEqual(["gen.json"]);
});

// landMerge: the verified commit lands on the base branch without disturbing anyone's working copy.

async function mergeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "domo-land-"));
  dirs.push(repo);
  const git = async (...args: string[]) => {
    const r = await sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], repo);
    return r.out.trim();
  };
  await git("init", "-q", "-b", "main");
  await git("config", "user.name", "t");
  await git("config", "user.email", "t@t");
  writeFileSync(join(repo, "a.txt"), "a\n");
  writeFileSync(join(repo, "shared.txt"), "base\n");
  await git("add", "-A");
  await git("commit", "-qm", "init");
  // The task's branch: one commit that adds feature.txt and edits shared.txt.
  await git("switch", "-qc", "domo/task");
  writeFileSync(join(repo, "feature.txt"), "feature\n");
  writeFileSync(join(repo, "shared.txt"), "task\n");
  await git("add", "-A");
  await git("commit", "-qm", "task");
  const commit = await git("rev-parse", "HEAD");
  await git("switch", "-q", "main");
  const read = (f: string) => readFileSync(join(repo, f), "utf8");
  return { repo, git, commit, read };
}

test("from another branch, the base ref moves to a merge commit and the checkout is left alone", async () => {
  const { repo, git, commit, read } = await mergeRepo();
  const base = await git("rev-parse", "main");
  await git("switch", "-qc", "mine");
  writeFileSync(join(repo, "a.txt"), "my edit\n");

  const merged = await landMerge(repo, "main", commit, "domo: task");

  expect(await git("rev-parse", "main")).toBe(merged);
  expect(await git("rev-parse", `${merged}^1`)).toBe(base);
  expect(await git("rev-parse", `${merged}^2`)).toBe(commit);
  expect(await git("rev-parse", "--abbrev-ref", "HEAD")).toBe("mine");
  expect(read("a.txt")).toBe("my edit\n");
  expect(existsSync(join(repo, "feature.txt"))).toBe(false);
});

test("on the base with unrelated edits, staged or not, the merge fast-forwards the checkout and keeps them", async () => {
  const { repo, git, commit, read } = await mergeRepo();
  writeFileSync(join(repo, "a.txt"), "unstaged\n");
  writeFileSync(join(repo, "staged.txt"), "staged\n");
  await git("add", "staged.txt");
  writeFileSync(join(repo, "loose.txt"), "untracked\n");

  const merged = await landMerge(repo, "main", commit, "domo: task");

  expect(await git("rev-parse", "HEAD")).toBe(merged);
  expect(read("feature.txt")).toBe("feature\n");
  expect(read("a.txt")).toBe("unstaged\n");
  expect(read("loose.txt")).toBe("untracked\n");
  expect(await git("diff", "--cached", "--name-only")).toBe("staged.txt");
});

for (const [name, prepare] of [
  ["an unstaged edit", async (r: Awaited<ReturnType<typeof mergeRepo>>) => writeFileSync(join(r.repo, "shared.txt"), "mine\n")],
  [
    "a staged edit",
    async (r: Awaited<ReturnType<typeof mergeRepo>>) => {
      writeFileSync(join(r.repo, "shared.txt"), "mine\n");
      await r.git("add", "shared.txt");
    },
  ],
  ["an untracked file in the way", async (r: Awaited<ReturnType<typeof mergeRepo>>) => writeFileSync(join(r.repo, "feature.txt"), "mine\n")],
] as const) {
  test(`on the base, ${name} to a file the merge touches refuses and changes nothing`, async () => {
    const r = await mergeRepo();
    await prepare(r);
    const base = await r.git("rev-parse", "main");
    const touched = name === "an untracked file in the way" ? "feature.txt" : "shared.txt";

    const err = await landMerge(r.repo, "main", r.commit, "domo: task").catch((e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(touched);
    expect(await r.git("rev-parse", "main")).toBe(base);
    expect(existsSync(join(r.repo, ".git", "MERGE_HEAD"))).toBe(false);
    expect(r.read(touched)).toBe("mine\n");
  });
}

test("on the base, an overlapping edit refuses even when the user's git autostashes merges", async () => {
  const r = await mergeRepo();
  await r.git("config", "merge.autoStash", "true");
  writeFileSync(join(r.repo, "shared.txt"), "mine\n");
  const base = await r.git("rev-parse", "main");

  await expect(landMerge(r.repo, "main", r.commit, "domo: task")).rejects.toThrow("shared.txt");
  expect(await r.git("rev-parse", "main")).toBe(base);
  expect(r.read("shared.txt")).toBe("mine\n");
  expect(await r.git("stash", "list")).toBe("");
});

test("a base in the middle of a rebase refuses, even though no worktree has it checked out", async () => {
  const { repo, git, commit } = await mergeRepo();
  writeFileSync(join(repo, "a.txt"), "upstream\n");
  await git("commit", "-qam", "upstream");
  // Paused: the exec fails after the first pick, HEAD is detached and main is still the rebase's to update.
  await git("rebase", "-x", "false", "HEAD~1");
  const base = await git("rev-parse", "main");

  await expect(landMerge(repo, "main", commit, "domo: task")).rejects.toThrow("rebase");
  expect(await git("rev-parse", "main")).toBe(base);
});

test("the merge commit is signed when the repo signs its commits", async () => {
  const { repo, git, commit } = await mergeRepo();
  const gpg = join(repo, ".git", "fake-gpg");
  writeFileSync(gpg, '#!/bin/sh\ncat >/dev/null\necho "[GNUPG:] SIG_CREATED " >&2\nprintf -- "-----BEGIN PGP SIGNATURE-----\\nfake\\n-----END PGP SIGNATURE-----\\n"\n', { mode: 0o755 });
  await git("config", "gpg.program", gpg);
  await git("config", "commit.gpgSign", "true");

  const merged = await landMerge(repo, "main", commit, "domo: task");

  expect(await git("cat-file", "commit", merged)).toContain("gpgsig");
});

test("a base checked out in another worktree refuses", async () => {
  const { repo, git, commit } = await mergeRepo();
  await git("switch", "-q", "domo/task");
  const other = mkdtempSync(join(tmpdir(), "domo-land-wt-"));
  dirs.push(other);
  rmSync(other, { recursive: true });
  await git("worktree", "add", "-q", other, "main");
  const base = await git("rev-parse", "main");

  await expect(landMerge(repo, "main", commit, "domo: task")).rejects.toThrow(other);
  expect(await git("rev-parse", "main")).toBe(base);
});

test("a base that moved on still takes the commit when it merges cleanly; a conflict changes nothing", async () => {
  const { repo, git, commit, read } = await mergeRepo();
  writeFileSync(join(repo, "a.txt"), "upstream\n");
  await git("commit", "-qam", "upstream");
  const merged = await landMerge(repo, "main", commit, "domo: task");
  expect(read("feature.txt")).toBe("feature\n");
  expect(read("a.txt")).toBe("upstream\n");

  // Undo, then move the base on in a way that conflicts with the task.
  await git("reset", "-q", "--hard", `${merged}^1`);
  writeFileSync(join(repo, "shared.txt"), "upstream\n");
  await git("commit", "-qam", "conflicting");
  const base = await git("rev-parse", "main");

  const err = await landMerge(repo, "main", commit, "domo: task").catch((e: Error) => e);
  expect(err).toBeInstanceOf(MergeConflict);
  expect(await git("rev-parse", "main")).toBe(base);
  expect(await git("status", "--porcelain")).toBe("");
});

test("shHead stops reading at the limit and ends a command that would write forever", async () => {
  const r = await shHead(["sh", "-c", "yes"], tmpdir(), 1000);
  expect(r.truncated).toBe(true);
  expect(r.out.length).toBe(1000);
  const small = await shHead(["sh", "-c", "printf 'hi'; exit 3"], tmpdir(), 1000);
  expect(small).toMatchObject({ code: 3, out: "hi", truncated: false });
});
