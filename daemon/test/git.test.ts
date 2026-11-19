import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedPaths, sh, workingTree } from "../src/infra/git.ts";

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
