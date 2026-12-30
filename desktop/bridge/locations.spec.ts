import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceFolder } from "./locations.ts";

test("Open folder resolves only a saved workspace with no symlink escapes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "domo-folder-"));
  try {
    const target = join(dir, "agents", "test-12345678");
    mkdirSync(target, { recursive: true });
    symlinkSync(dir, join(dir, "agents", "outside"));
    const lookup = (workspace: string, name = "test") => workspaceFolder({
      workspacesDir: dir, teammates: [{ name: "test", workspace }],
    }, name, dir);
    expect(await lookup("test-12345678")).toBe(realpathSync(target));
    await expect(lookup("test-12345678", "other")).rejects.toThrow();
    for (const invalid of ["outside", "missing", "..", "domo", "../test", "/test"]) {
      await expect(lookup(invalid)).rejects.toThrow();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
