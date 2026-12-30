import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("only recognized Rune preferences come from the fixed path, never a link or a caller-provided file", () => {
  const home = mkdtempSync(join(tmpdir(), "domo-prefs-"));
  const folder = join(home, "Library", "Application Support", "dev.domo.app");
  const path = join(folder, "prefs.json");
  const other = join(home, "other.json");
  const read = () => {
    const child = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "main.ts")], {
      env: { HOME: home, DOMO_HOME: home }, cwd: home,
      stdin: Buffer.from(JSON.stringify({ op: "preferences", id: 1, path: other }) + "\n"),
    });
    expect(child.exitCode).toBe(0);
    expect(child.stderr.toString()).toBe("");
    return JSON.parse(child.stdout.toString()).value;
  };
  try {
    mkdirSync(folder, { recursive: true });
    writeFileSync(other, '{"theme":"pixelGlow"}');
    expect(read()).toEqual({});
    const original = JSON.stringify({
      theme: "aqua", tasksView: "list", sendKey: "commandEnter",
      summon: { enabled: false, shortcut: "ctrl+alt+super+d", extra: "ignored" },
      sidebar: { open: true, width: 600 }, dismissedTasks: ["task:cafedada", "not a task"], other: "ignored",
    });
    writeFileSync(path, original);
    expect(read()).toEqual({
      theme: "aqua", tasksView: "list", sendKey: "commandEnter",
      summon: '{"enabled":false,"shortcut":"ctrl+alt+super+d"}',
      sidebar: '{"open":true,"width":320}', dismissedTasks: '["task:cafedada"]',
    });
    expect(readFileSync(path, "utf8")).toBe(original);
    for (const theme of ["monochrome", "warmPaper", "default", "pixelGlow"]) {
      writeFileSync(path, JSON.stringify({ theme }));
      expect(read()).toEqual({ theme: theme === "pixelGlow" ? "pixelGlow" : "default" });
    }
    writeFileSync(path, '{"theme":"unknown","sidebar":{"open":false},"summon":{"enabled":true,"shortcut":"z"}}');
    expect(read()).toEqual({});
    writeFileSync(path, "malformed");
    expect(read()).toEqual({});
    rmSync(path);
    symlinkSync(other, path);
    expect(read()).toEqual({});
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
