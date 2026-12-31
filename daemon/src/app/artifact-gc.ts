import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { basename, join, relative } from "node:path";
import type { Artifact } from "../domain/task.ts";
import { errorText, type Ctx } from "./context.ts";
import { directories } from "./worktree-gc.ts";

export async function reclaimArtifacts(ctx: Ctx, cutoff: number) {
  const root = join(realpathSync(ctx.config.home), "artifacts");
  const dirs = (await directories(root)).filter(dir => /^[a-f0-9]{8}$/.test(basename(dir)));
  if (!dirs.length) return;

  // No await between reading references and deleting: a resumed task or a new
  // snapshot must not race a decision made from an earlier ledger snapshot.
  const keep = new Set<string>();
  const protect = (artifact: Artifact) => {
    for (const parent of [root, join(ctx.config.home, "artifacts")]) {
      keep.add(relative(parent, artifact.path).split("/")[0]!);
    }
  };
  for (const task of ctx.ledger.list({ includeClosed: true })) {
    if (["completed", "closed", "dead"].includes(task.status) && task.updatedAt < cutoff) continue;
    keep.add(task.id.slice(5));
    task.artifacts.forEach(protect);
  }
  type Row = { artifacts: string | null; artifact_ref: string | null; data: string | null };
  for (const row of ctx.store.db.query<Row, [number]>(`SELECT artifacts, artifact_ref, data FROM domo_feed
      WHERE (at >= ? OR (kind = 'decision' AND resolved = 0))
      AND (artifacts IS NOT NULL OR artifact_ref IS NOT NULL OR kind = 'decision')`).iterate(cutoff)) {
    if (row.artifacts) JSON.parse(row.artifacts).forEach(protect);
    if (row.artifact_ref) protect(JSON.parse(row.artifact_ref));
    if (row.data) JSON.parse(row.data)?.evidence?.artifacts?.forEach(protect);
  }
  for (const dir of dirs) {
    if (keep.has(basename(dir))) continue;
    try {
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || stat.mtimeMs >= cutoff || realpathSync(dir) !== dir) continue;
      if (readdirSync(dir).some(name => {
        const file = lstatSync(join(dir, name));
        return !file.isFile() || file.mtimeMs >= cutoff;
      })) continue;
      rmSync(dir, { recursive: true });
    } catch (err) {
      ctx.log(`artifact GC (${dir}): ${errorText(err)}`);
    }
  }
}
