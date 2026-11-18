import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import type { AgentRuntime, RunInput } from "@aoa-dev/sdk";
import type { Kv } from "../infra/tables.ts";

/** At most this many bytes of the repo's files, all together, go into a session. */
const CAP = 32 * 1024;

const marker = (sessionId: string) => `repo_instructions:${sessionId}`;

/** Text that cannot spell a tag (`<` is enough; `&` and `>` stay as written, so shell lines read right), so a file can neither close its block nor open an `<event>` of its own. */
const escape = (s: string) => s.replace(/</g, "&lt;");

const block = (file: string, body: string) => `<repo_instructions file="${file.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`)}">\n${body}\n</repo_instructions>`;

/**
 * Up to `max + 1` bytes of `path` resolved under `root`, or null when it isn't a regular file inside the workdir.
 * domod reads unsandboxed, so a link is followed only to check where it lands.
 */
function readInside(root: string, path: string, max: number): { real: string; bytes: Buffer } | null {
  try {
    const real = realpathSync(path);
    if (!real.startsWith(root + sep)) return null;
    // Non-blocking, so a FIFO is opened and then rejected by fstat instead of hanging domod.
    const fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFile()) return null;
      const buf = Buffer.alloc(max + 1);
      let n = 0;
      while (n < buf.length) {
        const got = readSync(fd, buf, n, buf.length - n, null);
        if (got === 0) break;
        n += got;
      }
      return { real, bytes: buf.subarray(0, n) };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** The first `max` bytes, backed off so no UTF-8 character is split. */
function cut(bytes: Buffer, max: number): Buffer {
  let end = max;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end);
}

/** The repo's instruction files as blocks, in `files` order; empty when there are none. */
function repoInstructions(workdir: string, files: readonly string[]): string {
  let root: string;
  try {
    root = realpathSync(workdir);
  } catch {
    return "";
  }
  const seen = new Set<string>();
  const blocks: string[] = [];
  let left = CAP;
  for (const file of files) {
    const f = readInside(root, join(root, file), left);
    if (!f || seen.has(f.real)) continue;
    seen.add(f.real);
    if (left === 0) {
      blocks.push(block(file, `[${file} left out: domo passes on at most ${CAP} bytes of repo instructions]`));
      continue;
    }
    const over = f.bytes.length > left;
    const bytes = over ? cut(f.bytes, left) : f.bytes;
    left -= bytes.length;
    const text = escape(bytes.toString("utf8"));
    blocks.push(block(file, over ? `${text}\n[truncated: ${file} goes on past domo's ${CAP}-byte cap for repo instructions]` : text));
    if (over) left = 0;
  }
  return blocks.join("\n\n");
}

/**
 * A runtime whose sessions are handed the repo's own instruction files (`files`, from the root of the session's
 * workdir) once, ahead of the first run's resident context. Not in the system prompt, which stays fixed and cached.
 * The session is marked only after a run returns: a run that crashed may not have landed, and its retry needs them.
 */
export function withRepoInstructions(ctx: { kv: Kv }, inner: AgentRuntime, opts: { files: readonly string[] }): AgentRuntime {
  const once = async <I extends RunInput, R>(input: I, run: (input: I) => Promise<R>): Promise<R> => {
    const { id, workdir } = input.session;
    if (!workdir || ctx.kv.get<boolean>(marker(id))) return run(input);
    const text = repoInstructions(workdir, opts.files);
    const result = await run(text === "" ? input : { ...input, resident: input.resident === "" ? text : `${text}\n\n${input.resident}` });
    ctx.kv.set(marker(id), true);
    return result;
  };
  return inner.kind === "harness"
    ? { kind: "harness", run: (input) => once(input, (i) => inner.run(i)) }
    : { kind: "kernel", run: (input) => once(input, (i) => inner.run(i)) };
}
