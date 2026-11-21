import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ToolDef } from "@aoa-dev/sdk";
import { createFindTool, createGrepTool, createLsTool, createReadTool } from "@earendil-works/pi-coding-agent";
import type { DomoConfig } from "../config.ts";

const READ_TOOLS = [createReadTool, createGrepTool, createFindTool, createLsTool] as const;

/**
 * General local read-only browsing tools (`read`, `grep`, `find`, `ls`) for `domo`, defaulting to
 * `<workspacesDir>/domo` as their working directory and guarded by `protectBrowseHome` on `domo`'s policy.
 */
export function browseTools(config: DomoConfig): ToolDef[] {
  return READ_TOOLS.map((create): ToolDef => {
    const template = create(".");
    return {
      name: template.name,
      description: template.description,
      schema: template.parameters,
      risk: "low",
      idempotent: true,
      async execute(args, ctx) {
        const workdir = ctx.workdir ?? join(config.workspacesDir, "domo");
        mkdirSync(workdir, { recursive: true, mode: 0o700 });
        return create(workdir).execute(ctx.callId, args as never, ctx.signal);
      },
    };
  });
}
