import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { DomoConfig } from "../config.ts";
import { sh } from "../infra/git.ts";

/**
 * Moves the worktrees an older domod kept in `<home>/worktrees` and `<home>/verify` into the workspaces directory,
 * where the kitchen may now reach them, and points their sessions there. Runs before the agents start; a session keeps
 * its working directory for life, so without this an open task would work in a directory `protectHome` blocks.
 */
export async function migrateWorktrees(db: Database, config: DomoConfig, log: (line: string) => void): Promise<void> {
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
      log(`workspaces: could not move ${workdir} to ${to}: ${r.err.trim()}`);
      continue;
    }
    db.query("UPDATE sessions SET workdir = ? WHERE id = ?").run(to, id);
    log(`workspaces: moved ${workdir} to ${to}`);
  }
}
