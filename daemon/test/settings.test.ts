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

test("validate checks models, workspacesDir, teammate names/workspaces/runtimes, and codex fields", () => {
  const { home } = tempHome();
  expect(validate({ coders: 1, models: { domo: dsFlash } }, home)).toEqual([]);
  expect(
    validate(
      {
        teammates: [
          { name: "alice.1_b-2", description: "Backend", runtime: "pi", pi: { model: "deepseek/deepseek-flash", thinking: "high" } },
          { name: "alice..1", workspace: "alice..1", runtime: "pi" },
          { name: "前端助手", runtime: "pi", model: dsFlash },
          { name: "iOS 工程师", workspace: "ios-a1b2c3d4", runtime: "codex", codex: { model: "gpt-5", effort: "xhigh" } },
        ],
        pi: { model: "radius/balanced", thinking: "medium" },
        models: { domo: dsFlash },
      },
      home,
    ),
  ).toEqual([]);

  const badWorkspaces = validate({ coders: 1, workspacesDir: join(home, "inside"), models: { domo: dsFlash } }, home);
  expect(badWorkspaces.map((e) => e.path)).toEqual(["workspacesDir"]);

  const badTeammates = validate(
    {
      teammates: [
        { name: "domo", runtime: "pi" },
        { name: "bad/name", runtime: "pi", pi: { model: "   ", thinking: "ultra" as never } },
        { name: "bad\\name", workspace: "../escape", runtime: "pi" },
        { name: ".", workspace: "domo", runtime: "pi" },
        { name: "..", runtime: "pi" },
        { name: "a\nb", runtime: "pi" },
        { name: "Dup", workspace: "dup-ws", runtime: "codex", codex: { effort: "bogus" as never } },
        { name: "dup", workspace: "dup-ws", runtime: "codex", codex: { model: "   " } },
      ],
      pi: { bin: "relative/pi", thinking: "bogus" as never },
      models: { domo: { provider: "nope", modelId: "x", apiKeyEnv: "bad-env" } },
    },
    home,
  );
  expect(badTeammates.map((e) => e.path)).toEqual([
    "teammates.0.name",
    "teammates.1.name",
    "teammates.1.pi.model",
    "teammates.1.pi.thinking",
    "teammates.2.name",
    "teammates.2.workspace",
    "teammates.3.name",
    "teammates.3.workspace",
    "teammates.4.name",
    "teammates.5.name",
    "teammates.6.codex.effort",
    "teammates.7.name",
    "teammates.7.workspace",
    "teammates.7.codex.model",
    "pi.thinking",
    "pi.bin",
    "models.domo.provider",
    "models.domo.apiKeyEnv",
  ]);
  expect(
    validate(
      {
        teammates: [{ name: "长".repeat(33), runtime: "pi", model: dsFlash }],
        models: { domo: dsFlash },
      },
      home,
    ).map((e) => e.path),
  ).toEqual(["teammates.0.name"]);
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
  expect(savedRaw.teammates).toEqual([
    {
      name: "research",
      workspace: expect.stringMatching(/^research-[0-9a-f]{8}$/),
      description: "Deep dives",
      runtime: "pi",
      model: dsPro,
    },
  ]);

  port.setKey("OPENAI_API_KEY", "sk-secret");
  expect(statSync(join(home, "env")).mode & 0o777).toBe(0o600);
  expect(port.view().keys.OPENAI_API_KEY).toBe("saved");

  port.setKey("OPENAI_API_KEY", "");
  expect(port.view().keys.OPENAI_API_KEY).toBe("missing");
  expect(() => port.setKey("bad-name", "x")).toThrow();
  expect(() => port.setKey("GOOD_NAME", "line1\nline2")).toThrow();
});

test("teammate workspace allocation: slug-hash generation, server ownership, legacy fallback, and post-delete freshness", () => {
  const { root, home } = tempHome();
  const wsDir = join(root, "ws");
  const port = settings(home);

  // First-run with no config.json leaves generated workspace unset.
  expect(port.view().config.teammates?.every((t) => t.workspace === undefined)).toBe(true);

  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      workspacesDir: wsDir,
      teammates: [{ name: "coder-1", runtime: "pi", model: dsFlash }],
      models: { domo: dsFlash, coder: dsFlash },
    }),
  );

  // Configured legacy teammate without explicit workspace resolves to its legacy folder name.
  expect(port.view().config.teammates).toEqual([{ name: "coder-1", workspace: "coder-1", runtime: "pi", model: dsFlash }]);

  // Saving existing legacy teammate + new Chinese & mixed teammates: legacy keeps coder-1; new get <slug>-<8hex>.
  expect(
    port.save({
      workspacesDir: wsDir,
      teammates: [
        { name: "coder-1", workspace: "hijack-attempt", runtime: "pi", model: dsFlash },
        { name: "前端助手", runtime: "pi", model: dsFlash },
        { name: "iOS 工程师", runtime: "codex" },
      ],
      models: { domo: dsFlash },
    }),
  ).toEqual([]);

  const firstSave = port.view().config.teammates!;
  expect(firstSave[0]!.workspace).toBe("coder-1");
  expect(firstSave[1]!.workspace).toMatch(/^agent-[0-9a-f]{8}$/);
  expect(firstSave[2]!.workspace).toMatch(/^ios-[0-9a-f]{8}$/);

  const zhWs = firstSave[1]!.workspace!;
  // Re-saving without workspace preserves server-owned workspace.
  expect(
    port.save({
      workspacesDir: wsDir,
      teammates: [
        { name: "coder-1", runtime: "pi", model: dsFlash },
        { name: "前端助手", description: "UI polish", runtime: "pi", model: dsFlash },
        { name: "iOS 工程师", runtime: "codex" },
      ],
      models: { domo: dsFlash },
    }),
  ).toEqual([]);
  expect(port.view().config.teammates![1]!.workspace).toBe(zhWs);

  // Deleting a teammate and later recreating it with the same name allocates a fresh directory, avoiding the old folder on disk.
  mkdirSync(join(wsDir, "agents", zhWs), { recursive: true });
  expect(
    port.save({
      workspacesDir: wsDir,
      teammates: [{ name: "coder-1", runtime: "pi", model: dsFlash }],
      models: { domo: dsFlash },
    }),
  ).toEqual([]);
  expect(
    port.save({
      workspacesDir: wsDir,
      teammates: [
        { name: "coder-1", runtime: "pi", model: dsFlash },
        { name: "前端助手", runtime: "pi", model: dsFlash },
      ],
      models: { domo: dsFlash },
    }),
  ).toEqual([]);
  const recreatedWs = port.view().config.teammates![1]!.workspace!;
  expect(recreatedWs).toMatch(/^agent-[0-9a-f]{8}$/);
  expect(recreatedWs).not.toBe(zhWs);

  // Legacy teammate names containing `..` (e.g., "alice..1") stay editable & reloadable across view/save/loadConfig.
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      workspacesDir: wsDir,
      teammates: [{ name: "alice..1", runtime: "pi", model: dsFlash }],
      models: { domo: dsFlash, coder: dsFlash },
    }),
  );
  expect(port.view().config.teammates).toEqual([{ name: "alice..1", workspace: "alice..1", runtime: "pi", model: dsFlash }]);
  expect(
    port.save({
      workspacesDir: wsDir,
      teammates: [{ name: "alice..1", workspace: "alice..1", description: "Updated", runtime: "pi", model: dsFlash }],
      models: { domo: dsFlash },
    }),
  ).toEqual([]);
  expect(loadConfig(home).teammates[0]).toMatchObject({ name: "alice..1", workspace: "alice..1", description: "Updated" });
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

test("saving a Pi teammate without a pi field preserves existing pi overrides, while explicit empty pi clears them", () => {
  const { home } = tempHome();
  const port = settings(home);
  expect(
    port.save({
      teammates: [{ name: "coder-1", runtime: "pi", pi: { model: "radius/balanced", thinking: "high" } }],
      models: { domo: dsFlash },
    }),
  ).toEqual([]);
  expect(port.view().config.teammates![0]!.pi).toEqual({ model: "radius/balanced", thinking: "high" });

  // Older caller omits `pi` completely when updating description -> keep existing pi overrides.
  expect(
    port.save({
      teammates: [{ name: "coder-1", description: "Updated", runtime: "pi" }],
      models: { domo: dsFlash },
    }),
  ).toEqual([]);
  expect(port.view().config.teammates![0]).toMatchObject({
    description: "Updated",
    pi: { model: "radius/balanced", thinking: "high" },
  });

  // Explicit `pi: {}` clears per-teammate overrides back to local defaults.
  expect(
    port.save({
      teammates: [{ name: "coder-1", description: "Updated", runtime: "pi", pi: {} }],
      models: { domo: dsFlash },
    }),
  ).toEqual([]);
  expect(port.view().config.teammates![0]!.pi).toBeUndefined();
});

test("providers expose canonical pi-ai env keys & 1.6.0 Gemini models, and models.domo.thinking validates & round-trips", () => {
  const { home } = tempHome();
  const port = settings(home, new Set(["GEMINI_API_KEY"]));
  const initialView = port.view();
  const byId = new Map(initialView.providers.map((p) => [p.id, p]));
  expect(byId.get("google")?.keyEnv).toBe("GEMINI_API_KEY");
  expect(byId.get("google")?.models).toEqual(expect.arrayContaining(["gemini-4-neon", "gemini-4-carbon"]));
  expect(byId.get("google-vertex")?.keyEnv).toBe("GOOGLE_CLOUD_API_KEY");
  expect(byId.get("anthropic")?.keyEnv).toBe("ANTHROPIC_API_KEY");

  const invalidThinking = validate(
    { coders: 1, models: { domo: { provider: "google", modelId: "gemini-4-neon", thinking: "ultra" as never } } },
    home,
  );
  expect(invalidThinking.map((e) => e.path)).toEqual(["models.domo.thinking"]);

  expect(
    port.save({
      coders: 1,
      models: { domo: { provider: "google", modelId: "gemini-4-neon", thinking: "high" } },
    }),
  ).toEqual([]);
  expect(loadConfig(home).models.domo).toEqual({ provider: "google", modelId: "gemini-4-neon", thinking: "high" });
  const savedView = port.view();
  expect(savedView.config.models.domo.thinking).toBe("high");
  expect(savedView.keys.GEMINI_API_KEY).toBe("environment");

  expect(
    port.save({
      coders: 1,
      models: { domo: { provider: "google", modelId: "gemini-4-neon", thinking: "" as never } },
    }),
  ).toEqual([]);
  expect(loadConfig(home).models.domo.thinking).toBeUndefined();
});
