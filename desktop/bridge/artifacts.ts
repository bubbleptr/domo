import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

const mime = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".gif", "image/gif"], [".webp", "image/webp"],
]);
const text = new Set([".csv", ".tsv", ".json", ".md", ".markdown"]);
const passive = new Set([...text, ...mime.keys(), ".txt", ".pdf", ".log"]);

// Snapshot paths have exactly two components under domod's artifact root. Do
// not grant the TSX process general filesystem access, even within DOMO_HOME.
async function snapshot(home: string, input: string) {
  if (typeof input !== "string" || /[\x00-\x1f]/.test(input) || input !== resolve(input)) throw Error("Invalid path");
  const root = join(resolve(home), "artifacts");
  const parts = relative(root, input).split(sep);
  if (parts.length !== 2 || !/^(canvas|[0-9a-f]{8})$/.test(parts[0]!)) throw Error("Not an artifact");
  const expected = join(await realpath(home), "artifacts", ...parts);
  if (await realpath(input) !== expected) throw Error("Invalid snapshot");
  const stat = await lstat(expected);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 20 * 1024 * 1024) throw Error("Invalid file");
  return { path: expected, extension: extname(expected).toLowerCase(), stat };
}

export async function readSnapshot(home: string, input: string) {
  const { path, extension, stat } = await snapshot(home, input);
  const image = mime.get(extension);
  if (!image && (!text.has(extension) || stat.size > 2 * 1024 * 1024)) throw Error("Preview unavailable");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await handle.stat();
    if (current.ino !== stat.ino || current.dev !== stat.dev || current.size !== stat.size) throw Error("Snapshot changed");
    const bytes = Buffer.alloc(current.size);
    let cursor = 0;
    while (cursor < bytes.length) {
      const { bytesRead } = await handle.read(bytes, cursor, bytes.length - cursor, cursor);
      if (!bytesRead) throw Error("Snapshot truncated");
      cursor += bytesRead;
    }
    return { bytes, mime: image ?? "text/plain" };
  } finally { await handle.close(); }
}

// Show unknown types in the file manager. Never execute a delivered program.
export async function openSnapshot(home: string, input: string) {
  const { path, extension, stat } = await snapshot(home, input);
  const reveal = !passive.has(extension) || !!(stat.mode & 0o111);
  const cmd = process.platform === "darwin"
    ? ["/usr/bin/open", ...(reveal ? ["-R"] : []), path]
    : ["/usr/bin/xdg-open", reveal ? dirname(path) : path];
  const child = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  if (await child.exited) throw Error("Cannot open snapshot");
}
