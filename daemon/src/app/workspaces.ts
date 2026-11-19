import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { DomoConfig } from "../config.ts";
import { sh } from "../infra/git.ts";

/**
 * Moves the worktrees an older domod kept in `<home>/worktrees` and `<home>/verify` into the workspaces directory,
 * where the kitchen may now reach them, and points their sessions there. Runs before the agents start; a session keeps
 * its working directory for life, so without this an open task would work in a directory `protectHome` blocks.
 */
/**
 * Creates the workspaces folder and domo's own in it, readable by the user alone: outside the home they no longer
 * inherit its 0700, and they hold checkouts of private repos.
 */
export function ensureWorkspaces(workspacesDir: string): void {
  for (const dir of [workspacesDir, join(workspacesDir, "domo")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
}

/**
 * Throws, naming each, when a worktree could not move (another file system, submodules): its session would work in a
 * folder `protectHome` now blocks, so domod does not start on it.
 */
export async function migrateWorktrees(db: Database, config: DomoConfig, log: (line: string) => void): Promise<void> {
  const failed: string[] = [];
  const layout = [
    ["worktrees", "tasks"],
    ["verify", "verify"],
  ] as const;
  const rows = db.query<{ id: string; workdir: string }, []>("SELECT id, workdir FROM sessions WHERE workdir IS NOT NULL").all();
  for (const { id, workdir } of rows) {
    const rel = relative(config.home, workdir).split(sep);
    const kind = layout.find(([old]) => old === rel[0]);
    if (!kind || rel.length !== 3) continue;
    const [, repoName, hex] = rel as [string, string, string];
    const repo = config.repos[repoName];
    const to = join(config.workspacesDir, kind[1], repoName, hex);
    if (!existsSync(workdir) || !repo) {
      // Nothing to move: the next run prepares a fresh worktree (from the branch, for a coder) at the new place.
      db.query("UPDATE sessions SET workdir = NULL WHERE id = ?").run(id);
      continue;
    }
    mkdirSync(dirname(to), { recursive: true });
    const r = await sh(["git", "worktree", "move", workdir, to], repo.path);
    if (r.code !== 0) {
      failed.push(`${workdir} -> ${to}: ${r.err.trim()}`);
      continue;
    }
    db.query("UPDATE sessions SET workdir = ? WHERE id = ?").run(to, id);
    log(`workspaces: moved ${workdir} to ${to}`);
  }
  if (failed.length) {
    throw new Error(
      `Could not move these worktrees out of ${config.home}; move each by hand (git worktree move) or merge or discard its task, then start domod again:\n${failed.join("\n")}`,
    );
  }
}
