import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settings, validate } from "../src/app/settings.ts";
import { DEFAULTS, loadConfig, loadEnvFile, needsSetup } from "../src/config.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempHome() {
  const root = mkdtempSync(join(tmpdir(), "domo-settings-"));
  dirs.push(root);
  return { root, home: join(root, "domo") };
}

const dsFlash = { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" };
const dsPro = { provider: "deepseek", modelId: "deepseek-v4-pro", apiKeyEnv: "DEEPSEEK_API_KEY" };

test("validate checks models, workspacesDir, teammate names/runtimes, and codex fields", () => {
  const { home } = tempHome();
  expect(validate({ coders: 1, models: { domo: dsFlash, coder: dsPro } }, home)).toEqual([]);
  expect(
    validate(
      {
        teammates: [
          { name: "alice.1_b-2", description: "Backend", runtime: "pi", model: dsFlash },
          { name: "codex-1", runtime: "codex", codex: { model: "gpt-5", effort: "xhigh" } },
        ],
        models: { domo: dsFlash },
      },
      home,
    ),
  ).toEqual([]);

  const badWorkspaces = validate({ coders: 1, workspacesDir: join(home, "inside"), models: { domo: dsFlash, coder: dsPro } }, home);
  expect(badWorkspaces.map((e) => e.path)).toEqual(["workspacesDir"]);

  const badTeammates = validate(
    {
      teammates: [
        { name: "domo", runtime: "pi", model: dsFlash },
        { name: "-bad", runtime: "pi" },
        { name: "Dup", runtime: "codex", codex: { effort: "bogus" as never } },
        { name: "dup", runtime: "codex", codex: { model: "   " } },
      ],
      models: { domo: { provider: "nope", modelId: "x", apiKeyEnv: "bad-env" } },
    },
    home,
  );
  expect(badTeammates.map((e) => e.path)).toEqual([
    "teammates.0.name",
    "teammates.1.name",
    "teammates.1.model",
    "teammates.2.codex.effort",
    "teammates.3.name",
    "teammates.3.codex.model",
    "models.domo.provider",
    "models.domo.apiKeyEnv",
  ]);
});

test("settings view/save/setKey manage config.json, drop obsolete legacy sections, and write 0600 env", () => {
  const { root, home } = tempHome();
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      repos: { legacy: { path: "/tmp/old" } },
      telegram: { botTokenEnv: "TG" },
      verifier: { check: true },
      classifier: { enabled: true },
      outsideWorktree: true,
      rollover: { maxMessages: 99, idleMs: 1000, carry: 5 },
      debounceMs: { domo: 50, coder: 100, verifier: 200 },
      models: { domo: dsFlash, coder: dsPro, verifier: dsFlash },
    }),
  );

  // Legacy config loads cleanly and satisfies needsSetup.
  expect(needsSetup(home)).toBeNull();
  const loaded = loadConfig(home);
  expect(loaded.rollover).toEqual({ maxMessages: 99, idleMs: 1000, carry: 5 });
  expect(loaded.teammates).toHaveLength(DEFAULTS.coders);

  const port = settings(home, new Set(["DEEPSEEK_API_KEY"]));
  const v = port.view();
  expect(v.keys.DEEPSEEK_API_KEY).toBe("environment");
  expect(v.providers.length).toBeGreaterThan(0);
  expect(v.config.workspacesDir).toBe(`${home}-workspaces`);

  const errs = port.save({
    workspacesDir: join(root, "ws"),
    teammates: [{ name: "research", description: "  Deep dives  ", runtime: "pi", model: dsPro }],
    models: { domo: dsFlash },
    codex: { auth: "apiKey", apiKeyEnv: "OPENAI_API_KEY", effort: "high" },
  });
  expect(errs).toEqual([]);

  const savedRaw = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, unknown>;
  expect(savedRaw.repos).toBeUndefined();
  expect(savedRaw.telegram).toBeUndefined();
  expect(savedRaw.rollover).toEqual({ maxMessages: 99, idleMs: 1000, carry: 5 });
  expect(savedRaw.teammates).toEqual([{ name: "research", description: "Deep dives", runtime: "pi", model: dsPro }]);

  port.setKey("OPENAI_API_KEY", "sk-secret");
  expect(statSync(join(home, "env")).mode & 0o777).toBe(0o600);
  expect(port.view().keys.OPENAI_API_KEY).toBe("saved");

  port.setKey("OPENAI_API_KEY", "");
  expect(port.view().keys.OPENAI_API_KEY).toBe("missing");
  expect(() => port.setKey("bad-name", "x")).toThrow();
  expect(() => port.setKey("GOOD_NAME", "line1\nline2")).toThrow();
});

test("loadEnvFile rejects permissive file modes and preserves pre-set env vars", () => {
  const { home } = tempHome();
  mkdirSync(home, { recursive: true });
  const envPath = join(home, "env");
  writeFileSync(envPath, "A_KEY=from_file\nB_KEY='quoted'\n", { mode: 0o644 });
  chmodSync(envPath, 0o644);
  expect(() => loadEnvFile(envPath, {})).toThrow("chmod 600");

  chmodSync(envPath, 0o600);
  const env: Record<string, string | undefined> = { A_KEY: "already_set" };
  loadEnvFile(envPath, env);
  expect(env).toEqual({ A_KEY: "already_set", B_KEY: "quoted" });
});
