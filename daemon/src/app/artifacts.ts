import { copyFileSync, existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { codexHomeOf } from "../config.ts";
import type { Artifact } from "../domain/task.ts";
import { isProtectedPath, isWithinRoots, protectedRoots } from "./protect.ts";

/** Maximum size for an artifact snapshot returned by `submit_for_review`. */
export const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;

export type ArtifactInput = { path: string; label?: string };

const safeBase = (p: string) => basename(p).replace(/[\u0000-\u001f\u007f]/g, "") || "artifact";

/**
 * Validates and snapshots output files into `<home>/artifacts/<taskHex>/<timestamp>-<index>-<basename>` so future
 * runs in a persistent agent workspace cannot overwrite historical chat snapshots.
 */
export function collectArtifacts(
  o: { home: string; workspacesDir: string; taskId: string; workdir: string | null; now: number },
  inputs: readonly ArtifactInput[],
): Artifact[] {
  const forbidden = protectedRoots([resolve(o.home), join(resolve(o.workspacesDir), "domo"), codexHomeOf(o.workspacesDir)]);
  const staged: { real: string; base: string; label: string }[] = [];

  for (const item of inputs) {
    const raw = typeof item?.path === "string" ? item.path.trim() : "";
    if (!raw) throw new Error("Artifact path must be a non-empty string.");
    const expanded = raw.replace(/^~(?=\/|$)/, homedir());
    if (!isAbsolute(expanded) && !o.workdir) {
      throw new Error(`Artifact ${raw} is relative and this session has no working directory.`);
    }
    const target = isAbsolute(expanded) ? resolve(expanded) : resolve(o.workdir!, expanded);
    let real: string;
    try {
      real = realpathSync(target);
    } catch {
      throw new Error(`Artifact not found: ${raw}`);
    }
    if (isProtectedPath(forbidden, target) || isProtectedPath(forbidden, real)) {
      throw new Error(`Artifact ${raw} is in a protected directory.`);
    }
    if (o.workdir) {
      const wsRoots = protectedRoots([o.workdir]);
      if (!isWithinRoots(wsRoots, target)) {
        throw new Error(`Artifact ${raw} is outside the workspace.`);
      }
    }
    const st = statSync(real);
    if (!st.isFile()) throw new Error(`Artifact ${raw} is not a regular file.`);
    if (st.size > MAX_ARTIFACT_BYTES) {
      throw new Error(`Artifact ${raw} exceeds ${MAX_ARTIFACT_BYTES / 1024 / 1024} MB.`);
    }
    const base = safeBase(target);
    const label = typeof item.label === "string" && item.label.trim() !== "" ? item.label.trim() : base;
    staged.push({ real, base, label });
  }

  if (staged.length === 0) return [];
  const taskHex = o.taskId.startsWith("task:") ? o.taskId.slice("task:".length) : o.taskId;
  const dir = join(o.home, "artifacts", taskHex);
  mkdirSync(dir, { recursive: true });
  let stamp = o.now;
  return staged.map((s, index) => {
    let dest = join(dir, `${stamp}-${index}-${s.base}`);
    while (existsSync(dest)) dest = join(dir, `${++stamp}-${index}-${s.base}`);
    copyFileSync(s.real, dest);
    return { label: s.label, path: dest };
  });
}
