import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRasterImage } from "../src/fileLimits.ts";

// Only a user-initiated Open from the lightbox writes a private copy. Never
// use a user-supplied path, filename or default handler for arbitrary files.
const copies = new Set<string>();
function remove(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true });
    copies.delete(dir);
  } catch { /* Retry on exit if Preview still holds it. */ }
}
process.on("exit", () => { for (const dir of copies) remove(dir); });

export async function openImage(bytes: Uint8Array, mime: string) {
  if (process.platform !== "darwin" || !isRasterImage(mime)) throw Error("Preview unavailable.");
  const dir = mkdtempSync(join(tmpdir(), "domo-preview-"));
  copies.add(dir);
  try {
    const path = join(dir, "image." + mime.slice("image/".length));
    writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
    const viewer = Bun.spawn(["/usr/bin/open", "-a", "/System/Applications/Preview.app", path], {
      stdin: "ignore", stdout: "ignore", stderr: "ignore",
    });
    if (await viewer.exited !== 0) throw Error("Preview failed.");
    setTimeout(() => remove(dir), 60_000).unref();
  } catch (error) {
    remove(dir);
    throw error;
  }
}
