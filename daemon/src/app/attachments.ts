import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentRuntime, RunInput, ToolDef } from "@aoa-dev/sdk";
import { createReadTool } from "@earendil-works/pi-coding-agent";
import type { Ctx } from "./context.ts";

/**
 * Where a coder finds the files the user attached, inside its own worktree. The kitchen may not read domo's home
 * (`protectHome`), and a path outside the worktree waits for an approval, so the files are copied in before a run.
 * A `.gitignore` of `*` keeps the directory out of every commit and out of `git status`.
 */
export const IN_WORKTREE = ".domo-attachments";

/** An attachment as a coder's event names it: relative to its worktree. */
export type Forwarded = { id: string; name: string; path: string };

/** The uploads `ids` name, as a coder will find them; throws on an id that isn't an upload. */
export function forwarded(ctx: Ctx, ids: readonly string[] | undefined): Forwarded[] {
  return (ids ?? []).map((id) => {
    const a = ctx.uploads.get(id);
    if (!a) throw new Error(`No attachment ${id}; use the ids from the user's message.`);
    return { id, name: a.name, path: `${IN_WORKTREE}/${id}/${a.name}` };
  });
}

function copyIn(ctx: Ctx, input: RunInput): void {
  const workdir = input.session.workdir;
  if (!workdir) return;
  for (const e of input.events) {
    for (const f of (e.payload as { attachments?: Forwarded[] } | null)?.attachments ?? []) {
      const a = ctx.uploads.get(f.id);
      const to = join(workdir, IN_WORKTREE, f.id, f.name);
      if (!a || existsSync(to)) continue;
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(join(workdir, IN_WORKTREE, ".gitignore"), "*\n");
      copyFileSync(a.path, to);
    }
  }
}

/** A coder runtime that first copies into the worktree the attachments its events forward. */
export function withAttachments(ctx: Ctx, inner: AgentRuntime): AgentRuntime {
  return inner.kind === "harness"
    ? { kind: "harness", run: async (input) => (copyIn(ctx, input), inner.run(input)) }
    : { kind: "kernel", run: async (input) => (copyIn(ctx, input), inner.run(input)) };
}

/** Images go to the model at most this many pixels on a side (what Anthropic models take without scaling them again). */
const IMAGE_EDGE = 1568;

/**
 * domo's look at a file attached to the user's message, by id: pi's `read`, so an image comes back as an image block
 * (shrunk to fit; a model without image input gets a placeholder from pi-ai instead) and text as text.
 */
export function readAttachment(ctx: Ctx): ToolDef {
  const read = createReadTool(".");
  return {
    name: "read_attachment",
    description: "Open a file the user attached to a message, by its id. Images come back as images. Offset and limit page through long text.",
    schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The attachment's id, from the message." },
        offset: (read.parameters as { properties: Record<string, unknown> }).properties.offset,
        limit: (read.parameters as { properties: Record<string, unknown> }).properties.limit,
      },
      required: ["id"],
      additionalProperties: false,
    },
    risk: "low",
    idempotent: true,
    async execute(raw, c) {
      const { id, ...rest } = raw as { id: string; offset?: number; limit?: number };
      const a = ctx.uploads.get(id);
      if (!a) throw new Error(`No attachment ${id}.`);
      const tool = createReadTool(dirname(a.path), { resizeOptions: { maxWidth: IMAGE_EDGE, maxHeight: IMAGE_EDGE } });
      return tool.execute(c.callId, { path: a.name, ...rest }, c.signal);
    },
  };
}
