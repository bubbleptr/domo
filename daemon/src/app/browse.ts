import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ToolDef } from "@aoa-dev/sdk";
import { codingTools } from "@aoa-dev/sdk/tools/coding";
import type { DomoConfig } from "../config.ts";

const READ_ONLY = new Set(["read", "grep", "find", "ls"]);

/**
 * General local read-only browsing tools (`read`, `grep`, `find`, `ls`) for `domo`, defaulting to
 * `<workspacesDir>/domo` as their working directory and guarded by `protectBrowseHome` on `domo`'s policy.
 */
export function browseTools(config: DomoConfig): ToolDef[] {
  return codingTools()
    .filter((t) => READ_ONLY.has(t.name))
    .map((t): ToolDef => ({
      ...t,
      risk: "low",
      idempotent: true,
      async execute(args, ctx) {
        const workdir = ctx.workdir ?? join(config.workspacesDir, "domo");
        mkdirSync(workdir, { recursive: true, mode: 0o700 });
        return t.execute(args, { ...ctx, workdir });
      },
    }));
}
