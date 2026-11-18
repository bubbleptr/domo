import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentRuntime, RunInput, ToolDef } from "@aoa-dev/sdk";
import { createReadTool } from "@earendil-works/pi-coding-agent";
import { errorText, type Ctx } from "./context.ts";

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

/**
 * Copies the run's forwarded attachments into its worktree. The worktree is the coder's (and the repo's) to shape, so
 * nothing on the way is trusted: every directory must be a real one where it should be, and every file is created
 * new, never written through a link. A layout that isn't right is reported and left alone; the run goes ahead.
 */
function copyIn(ctx: Ctx, input: RunInput): void {
  const workdir = input.session.workdir;
  if (!workdir) return;
  const files = input.events.flatMap((e) => (e.payload as { attachments?: Forwarded[] } | null)?.attachments ?? []);
  if (files.length === 0) return;
  try {
    const dir = realDir(realpathSync(workdir), IN_WORKTREE);
    if (!lexists(join(dir, ".gitignore"))) create(join(dir, ".gitignore"), "*\n");
    else if (lstatSync(join(dir, ".gitignore")).isSymbolicLink()) throw new Error(`${IN_WORKTREE}/.gitignore is a link`);
    for (const f of files) {
      const a = ctx.uploads.get(f.id);
      if (!a) continue;
      const to = join(realDir(dir, f.id), a.name);
      if (!lexists(to)) create(to, readFileSync(a.path));
    }
  } catch (err) {
    const why = `Attachments not copied into ${workdir}: ${errorText(err)}`;
    ctx.log(why);
    ctx.feed.add(`attachments:${input.session.id}:${crypto.randomUUID()}`, "notice", why);
  }
}

const lexists = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** `parent/name` as a directory of its own, made if missing; throws when it is a link or anything but a directory. */
function realDir(parent: string, name: string): string {
  const dir = join(parent, name);
  if (!lexists(dir)) mkdirSync(dir, { mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory() || realpathSync(dir) !== dir) throw new Error(`${name} is not a plain directory`);
  return dir;
}

/** A new file; fails rather than follow a link or replace what is there. */
function create(path: string, data: string | Uint8Array): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, typeof data === "string" ? Buffer.from(data) : data);
  } finally {
    closeSync(fd);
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
