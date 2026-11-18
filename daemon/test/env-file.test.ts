import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEnvFile } from "../src/config.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function file(content: string, mode: number) {
  const dir = mkdtempSync(join(tmpdir(), "domo-env-"));
  dirs.push(dir);
  const path = join(dir, "env");
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

test("keys from the env file fill in what the environment lacks, and never override it", () => {
  const env: Record<string, string | undefined> = { B: "from shell" };
  loadEnvFile(file("# keys for launchd\nA=one\nB=two\nC='quoted value'\n\n", 0o600), env);
  expect(env).toEqual({ A: "one", B: "from shell", C: "quoted value" });
});

test("an env file others can read is refused", () => {
  expect(() => loadEnvFile(file("A=1\n", 0o644), {})).toThrow("chmod 600");
});

test("no env file is fine", () => {
  const env = {};
  loadEnvFile("/nonexistent/env", env);
  expect(env).toEqual({});
});
