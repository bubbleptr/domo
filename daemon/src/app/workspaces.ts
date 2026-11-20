import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { teammateWorkspaceDir } from "../config.ts";

/**
 * Creates the workspaces directory (`workspacesDir`), `domo/`, `agents/`, and each teammate's persistent
 * directory under `agents/` with user-only permissions (`0700`).
 */
export function ensureWorkspaces(workspacesDir: string, teammates: readonly { name: string; workspace?: string }[] = []): void {
  const dirs = [
    workspacesDir,
    join(workspacesDir, "domo"),
    join(workspacesDir, "agents"),
    ...teammates.map((t) => teammateWorkspaceDir(workspacesDir, t)),
  ];
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
}
