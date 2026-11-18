import { copyFileSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { Artifact } from "../domain/task.ts";

/** Larger files stay out of receipts: a receipt is for a glance, and the worktree has the rest. */
export const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;

const slug = (s: string) => s.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "check";

/**
 * Copies the files a check declared out of the worktree into `<home>/artifacts/<task>/<commit>/`, so the receipt
 * keeps them after the worktree is gone. Each path must be relative, resolve (through symlinks) inside the worktree,
 * and name a regular file under the size limit. Returns the copies, or why the check must fail.
 */
export function collectArtifacts(
  o: { home: string; taskId: string; commit: string; check: string; workdir: string },
  paths: string[],
): { artifacts: Artifact[]; problem: string | null } {
  const root = realpathSync(o.workdir);
  const out: Artifact[] = [];
  const dir = join(o.home, "artifacts", o.taskId.slice("task:".length), o.commit.slice(0, 12));
  for (const p of paths) {
    if (isAbsolute(p) || p.startsWith("~")) return { artifacts: [], problem: `artifact ${p} must be relative to the worktree` };
    let real: string;
    try {
      real = realpathSync(join(root, p));
    } catch {
      return { artifacts: [], problem: `did not produce ${p}` };
    }
    const rel = relative(root, real);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return { artifacts: [], problem: `artifact ${p} is outside the worktree` };
    const st = lstatSync(real);
    if (!st.isFile()) return { artifacts: [], problem: `artifact ${p} is not a file` };
    if (st.size > MAX_ARTIFACT_BYTES) return { artifacts: [], problem: `artifact ${p} is over ${MAX_ARTIFACT_BYTES / 1024 / 1024} MB` };
    mkdirSync(dir, { recursive: true });
    const dest = join(dir, `${slug(o.check)}-${basename(real)}`);
    copyFileSync(real, dest);
    out.push({ label: `${o.check}: ${basename(p)}`, path: dest });
  }
  return { artifacts: out, problem: null };
}
