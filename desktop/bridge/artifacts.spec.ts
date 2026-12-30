import { expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readSnapshot } from "./artifacts";

test("only regular immutable artifact snapshots can cross the preview bridge", async () => {
  const home = mkdtempSync(join(tmpdir(), "snapshot-test-"));
  try {
    const canvas = join(home, "artifacts", "canvas");
    const task = join(home, "artifacts", "abc12345");
    mkdirSync(canvas, { recursive: true });
    mkdirSync(task);
    const doc = join(canvas, "doc-v1.md");
    const image = join(task, "1-0-preview.png");
    const outside = join(home, "test.md");
    writeFileSync(doc, "Hello 世界");
    writeFileSync(image, new Uint8Array([1, 2, 3]));
    writeFileSync(outside, "private");
    expect((await readSnapshot(home, doc)).bytes.toString()).toBe("Hello 世界");
    expect((await readSnapshot(home, image)).mime).toBe("image/png");
    symlinkSync(outside, join(canvas, "symlink.md"));
    linkSync(outside, join(task, "linked.md"));
    writeFileSync(join(task, "huge.md"), Buffer.alloc(2 * 1024 * 1024 + 1));
    for (const path of [outside, join(canvas, "symlink.md"), join(task, "linked.md"),
      join(task, "huge.md"), canvas, task + "/../canvas/doc-v1.md"]) {
      expect(await readSnapshot(home, path).then(() => true, () => false)).toBe(false);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});
