import { afterEach, expect, test } from "bun:test";
import type { HarnessRunInput } from "@aoa-dev/sdk";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULTS, type DomoConfig } from "../src/config.ts";
import { codexParts } from "../src/main.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function config(codex: Partial<DomoConfig["codex"]>): DomoConfig {
  const root = mkdtempSync(join(tmpdir(), "domo-parts-"));
  dirs.push(root);
  const m = { provider: "x", modelId: "x" };
  return {
    home: join(root, "home"),
    workspacesDir: join(root, "ws"),
    teammates: [
      { name: "codex-1", runtime: "codex", codex: { effort: "high" } },
      { name: "codex-2", runtime: "codex", codex: { model: "gpt-6-astra", effort: "max" } },
    ],
    coders: 2,
    debounceMs: { ...DEFAULTS.debounceMs },
    rollover: { ...DEFAULTS.rollover },
    experimental: { ...DEFAULTS.experimental },
    models: { domo: m, coder: m },
    coderRuntime: "codex",
    pi: {},
    codex: { ...DEFAULTS.codex, ...codex },
  };
}

const input = (): HarnessRunInput => ({
  runId: "r1",
  session: { id: "s1", resumed: false, ref: null, workdir: "/tmp" },
  events: [],
  resident: "",
  tools: [],
  signal: new AbortController().signal,
  ask: async () => "defer",
});

test("a Codex run fails with why when there is no codex to run or no key to log in with, and reads the settings anew each run", async () => {
  const c = config({ bin: "/nope/codex" });
  const parts = codexParts(c, () => undefined);
  expect(statSync(join(c.workspacesDir, ".codex-home")).mode & 0o777).toBe(0o700);
  await expect(parts.runtime("codex-1").run(input())).rejects.toThrow("/nope/codex");
  expect(await parts.status.get()).toMatchObject({ status: "not_found" });

  c.codex = { ...c.codex, bin: process.execPath, auth: "apiKey", apiKeyEnv: "CODEX_TEST_KEY" };
  await expect(parts.runtime("codex-2").run(input())).rejects.toThrow("CODEX_TEST_KEY");
  // Legacy `codex-<n>` drain workers absent from `config.teammates` still resolve on demand.
  await expect(parts.runtime("codex-3").run(input())).rejects.toThrow("CODEX_TEST_KEY");
  expect(() => parts.runtime("missing")).toThrow("No Codex runtime for teammate missing");
  await parts.stop();
});
