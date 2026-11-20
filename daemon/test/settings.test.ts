import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configKeyNames, loadConfig } from "../src/config.ts";
import { serve } from "../src/transport/server.ts";
import type { SettingsView } from "../src/app/settings.ts";
import { cleanup, gitRepo, world } from "./support.ts";

afterEach(cleanup);

async function setup() {
  const w = await world({});
  const models = { domo: { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" }, coder: { provider: "deepseek", modelId: "deepseek-v4-pro", apiKeyEnv: "DEEPSEEK_API_KEY" }, verifier: { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" } };
  // A config file as the user wrote it, with a field the settings screen does not edit.
  writeFileSync(join(w.config.home, "config.json"), JSON.stringify({ repos: { app: { path: w.config.repos.app!.path, base: "main", checks: [{ name: "tests", cmd: "bun test" }] } }, coders: 2, models, rollover: { maxMessages: 50 } }));
  const sock = join(w.home, "s.sock");
  const server = serve(w.d, { unix: sock });
  const call = (path: string, init?: RequestInit) => fetch(`http://d${path}`, { ...init, unix: sock } as RequestInit);
  const put = (path: string, b: unknown) => call(path, { method: "PUT", body: JSON.stringify(b), headers: { "content-type": "application/json" } });
  const view = async () => (await (await call("/settings")).json()) as SettingsView;
  return { w, server, call, put, view, models };
}

test("settings show the config, the provider catalog and which keys are set, never a key's value", async () => {
  const { server, put, view } = await setup();
  try {
    const before = await view();
    expect(before.config.repos.app!.checks).toEqual([{ name: "tests", cmd: "bun test" }]);
    expect(before.providers.find((p) => p.id === "deepseek")!.models).toContain("deepseek-flash");
    expect(before.keys.DEEPSEEK_API_KEY).toBe("missing");

    expect((await put("/settings/keys", { name: "DEEPSEEK_API_KEY", value: "sk-secret-123" })).status).toBe(200);
    const after = await view();
    expect(after.keys.DEEPSEEK_API_KEY).toBe("saved");
    expect(JSON.stringify(after)).not.toContain("sk-secret-123");
  } finally {
    server.stop(true);
  }
});

test("saving keys writes the env file only the user can read, and an empty value removes the key", async () => {
  const { w, server, put } = await setup();
  try {
    await put("/settings/keys", { name: "DEEPSEEK_API_KEY", value: "sk-1" });
    await put("/settings/keys", { name: "OPENAI_API_KEY", value: "sk-2" });
    const env = join(w.config.home, "env");
    expect(statSync(env).mode & 0o777).toBe(0o600);
    await put("/settings/keys", { name: "DEEPSEEK_API_KEY", value: "" });
    expect(readFileSync(env, "utf8")).toBe("OPENAI_API_KEY=sk-2\n");
    expect((await put("/settings/keys", { name: "bad name", value: "x" })).status).toBe(400);
  } finally {
    server.stop(true);
  }
});

test("a valid config is written as is, keeping fields the screen does not edit", async () => {
  const { w, server, put, view, models } = await setup();
  try {
    const next = { repos: { app: { path: w.config.repos.app!.path, base: "main", checks: [{ name: "shot", cmd: "make shot", artifacts: ["shot.png"] }] } }, coders: 3, models };
    const r = await put("/settings", next);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, restartRequired: true });
    const file = JSON.parse(readFileSync(join(w.config.home, "config.json"), "utf8"));
    expect(file.coders).toBe(3);
    expect(file.rollover).toEqual({ maxMessages: 50 });
    expect((await view()).config.repos.app!.checks[0]!.artifacts).toEqual(["shot.png"]);
  } finally {
    server.stop(true);
  }
});

test("an invalid config is refused with every problem by field, and nothing is written", async () => {
  const { w, server, put, models } = await setup();
  try {
    const before = readFileSync(join(w.config.home, "config.json"), "utf8");
    const r = await put("/settings", {
      repos: {
        "bad name": { path: "/nope", base: "main", checks: [] },
        app: { path: w.config.repos.app!.path, base: "no-such-branch", checks: [{ name: "", cmd: "x", artifacts: ["../out.png"] }] },
      },
      coders: 0,
      models: { ...models, coder: { provider: "deepseek", modelId: "no-such-model" } },
    });
    expect(r.status).toBe(400);
    const { errors } = (await r.json()) as { errors: { path: string }[] };
    expect(errors.map((e) => e.path).sort()).toEqual(
      ["coders", "models.coder.modelId", "repos.app.base", "repos.app.checks.0.artifacts.0", "repos.app.checks.0.name", "repos.bad name", "repos.bad name.path"].sort(),
    );
    expect(readFileSync(join(w.config.home, "config.json"), "utf8")).toBe(before);
  } finally {
    server.stop(true);
  }
});

test("the workspaces directory defaults to beside domo's home and must be an absolute path outside it", async () => {
  const { w, server, put, view, models } = await setup();
  try {
    expect((await view()).config.workspacesDir).toBe(`${w.config.home}-workspaces`);
    const base = { repos: {}, coders: 2, models };
    for (const bad of ["relative/dir", w.config.home, join(w.config.home, ".."), join(w.config.home, "workspaces")]) {
      const r = await put("/settings", { ...base, workspacesDir: bad });
      expect(r.status).toBe(400);
      expect(((await r.json()) as { errors: { path: string }[] }).errors.map((e) => e.path)).toEqual(["workspacesDir"]);
    }
    expect((await put("/settings", { ...base, workspacesDir: "~/domo-work" })).status).toBe(200);
    expect(JSON.parse(readFileSync(join(w.config.home, "config.json"), "utf8")).workspacesDir).toBe("~/domo-work");
  } finally {
    server.stop(true);
  }
});

test("the coder runtime and Codex settings show with their defaults, round-trip, and are checked by field", async () => {
  const { w, server, put, view, models } = await setup();
  try {
    const before = await view();
    expect(before.config.coderRuntime).toBe("pi");
    expect(before.config.codex).toEqual({ auth: "chatgpt", apiKeyEnv: "OPENAI_API_KEY", effort: "high" });
    expect(before.keys.OPENAI_API_KEY).toBeUndefined();

    const base = { repos: {}, coders: 2, models };
    const codex = { model: "gpt-5.6-luna", auth: "apiKey" as const, apiKeyEnv: "CODEX_KEY", effort: "max" as const, bin: "/opt/homebrew/bin/codex" };
    expect((await put("/settings", { ...base, coderRuntime: "codex", codex })).status).toBe(200);
    const after = await view();
    expect(after.config.coderRuntime).toBe("codex");
    expect(after.config.codex).toEqual(codex);
    expect(after.keys.CODEX_KEY).toBe("missing");

    // A client that knows nothing of Codex keeps what the file says.
    expect((await put("/settings", base)).status).toBe(200);
    expect((await view()).config.codex).toEqual(codex);
    expect(JSON.parse(readFileSync(join(w.config.home, "config.json"), "utf8")).coderRuntime).toBe("codex");

    const r = await put("/settings", { ...base, coderRuntime: "claude", codex: { auth: "oauth", apiKeyEnv: "not a name", effort: "ultra", bin: "codex" } });
    expect(r.status).toBe(400);
    const { errors } = (await r.json()) as { errors: { path: string }[] };
    expect(errors.map((e) => e.path).sort()).toEqual(["coderRuntime", "codex.apiKeyEnv", "codex.auth", "codex.bin", "codex.effort"]);
  } finally {
    server.stop(true);
  }
});

test("an empty or null Codex model or binary means unset, and a null codex keeps the file's", async () => {
  const { w, server, put, view, models } = await setup();
  try {
    const base = { repos: {}, coders: 2, models };
    expect((await put("/settings", { ...base, codex: { model: "", auth: "chatgpt", apiKeyEnv: "OPENAI_API_KEY", bin: null } })).status).toBe(200);
    expect((await view()).config.codex).toEqual({ auth: "chatgpt", apiKeyEnv: "OPENAI_API_KEY", effort: "high" });
    expect(JSON.parse(readFileSync(join(w.config.home, "config.json"), "utf8")).codex).toEqual({ auth: "chatgpt", apiKeyEnv: "OPENAI_API_KEY" });
    expect((await put("/settings", { ...base, coderRuntime: null, codex: null })).status).toBe(200);
    expect((await view()).config).toMatchObject({ coderRuntime: "pi", codex: { auth: "chatgpt", apiKeyEnv: "OPENAI_API_KEY", effort: "high" } });
  } finally {
    server.stop(true);
  }
});

test("repo delivery defaults to local, validates values, and preserves existing delivery when an older client omits it", async () => {
  const { w, server, put, view, models } = await setup();
  try {
    expect((await view()).config.repos.app!.delivery).toBe("local");

    const prSave = await put("/settings", {
      repos: { app: { path: w.config.repos.app!.path, base: "main", delivery: "pr", checks: [{ name: "tests", cmd: "bun test" }] } },
      coders: 2,
      models,
    });
    expect(prSave.status).toBe(200);
    expect((await view()).config.repos.app!.delivery).toBe("pr");

    // Older client omits `delivery` when saving checks -> existing `"pr"` stays intact.
    expect(
      (
        await put("/settings", {
          repos: { app: { path: w.config.repos.app!.path, base: "main", checks: [{ name: "tests", cmd: "bun test" }] } },
          coders: 2,
          models,
        })
      ).status,
    ).toBe(200);
    expect((await view()).config.repos.app!.delivery).toBe("pr");

    const bad = await put("/settings", {
      repos: { app: { path: w.config.repos.app!.path, base: "main", delivery: "ftp", checks: [] } },
      coders: 2,
      models,
    });
    expect(bad.status).toBe(400);
    const { errors } = (await bad.json()) as { errors: { path: string; message: string }[] };
    expect(errors).toEqual([{ path: "repos.app.delivery", message: "local or pr" }]);
  } finally {
    server.stop(true);
  }
});

test("teammates validate per field, trim optional descriptions, expose keys, and derive from legacy configs", async () => {
  const { w, server, put, view, models } = await setup();
  try {
    // Legacy config without `teammates` derives coder-1..coder-2 in view().
    const derived = await view();
    expect(derived.config.teammates).toEqual([
      { name: "coder-1", runtime: "pi", model: models.coder },
      { name: "coder-2", runtime: "pi", model: models.coder },
    ]);

    // Saving named mixed Pi + Codex teammates trims descriptions and drops blank ones.
    const next = {
      repos: {},
      teammates: [
        { name: " alice ", description: "  Backend APIs  ", runtime: "pi", model: { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "ALICE_KEY" } },
        { name: "bob", description: "   ", runtime: "codex", codex: { model: "gpt-5.5-codex", effort: "xhigh" } },
      ],
      models: { domo: models.domo, verifier: models.verifier },
    };
    const saved = await put("/settings", next);
    expect(saved.status).toBe(200);
    const reloaded = await view();
    expect(reloaded.config.teammates).toEqual([
      { name: "alice", description: "Backend APIs", runtime: "pi", model: { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "ALICE_KEY" } },
      { name: "bob", runtime: "codex", codex: { effort: "xhigh", model: "gpt-5.5-codex" } },
    ]);
    expect(reloaded.config.coders).toBe(2);
    expect(reloaded.keys.ALICE_KEY).toBe("missing");

    // Validation catches empty/overlong lists, bad/reserved/duplicate names, bad runtime, missing Pi model, bad Codex effort.
    const empty = await put("/settings", { repos: {}, teammates: [], models: { domo: models.domo, verifier: models.verifier } });
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { errors: { path: string }[] }).errors.map((e) => e.path)).toEqual(["teammates"]);

    const invalid = await put("/settings", {
      repos: {},
      teammates: [
        { name: "", runtime: "pi" },
        { name: "Domo", runtime: "pi", model: { provider: "deepseek", modelId: "no-model" } },
        { name: "alice", runtime: "codex", codex: { effort: "ultra" } },
        { name: "ALICE", runtime: "claude" },
      ],
      models: { domo: models.domo, verifier: models.verifier },
    });
    expect(invalid.status).toBe(400);
    const paths = ((await invalid.json()) as { errors: { path: string; message: string }[] }).errors.map((e) => e.path).sort();
    expect(paths).toEqual([
      "teammates.0.model",
      "teammates.0.name",
      "teammates.1.model.modelId",
      "teammates.1.name",
      "teammates.2.codex.effort",
      "teammates.3.name",
      "teammates.3.runtime",
    ]);
  } finally {
    server.stop(true);
  }
});

test("configKeyNames collects keys from all Pi teammates, core roles, Telegram, and optional Codex API key", async () => {
  const w = await world({});
  const repoPath = await gitRepo(join(w.home, "key-repo"));
  const home = join(w.home, "key-home");
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      repos: { app: { path: repoPath, base: "main", checks: [] } },
      teammates: [
        { name: "alice", runtime: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5", apiKeyEnv: "ALICE_TEAMMATE_KEY" } },
        { name: "bob", runtime: "pi", model: { provider: "openai", modelId: "gpt-5.2", apiKeyEnv: "BOB_TEAMMATE_KEY" } },
        { name: "carol", runtime: "codex", codex: { effort: "high" } },
      ],
      models: {
        domo: { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DOMO_KEY" },
        verifier: { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "VERIFIER_KEY" },
        classifier: { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "CLASSIFIER_KEY" },
      },
      telegram: { tokenEnv: "TG_BOT_TOKEN", chatId: "1" },
      codex: { auth: "apiKey", apiKeyEnv: "CODEX_API_KEY" },
    }),
  );
  const loaded = loadConfig(home);
  expect(configKeyNames(loaded).sort()).toEqual(
    ["ALICE_TEAMMATE_KEY", "BOB_TEAMMATE_KEY", "CLASSIFIER_KEY", "CODEX_API_KEY", "DOMO_KEY", "TG_BOT_TOKEN", "VERIFIER_KEY"].sort(),
  );
  loaded.codex.auth = "chatgpt";
  expect(configKeyNames(loaded).sort()).toEqual(
    ["ALICE_TEAMMATE_KEY", "BOB_TEAMMATE_KEY", "CLASSIFIER_KEY", "DOMO_KEY", "TG_BOT_TOKEN", "VERIFIER_KEY"].sort(),
  );
});
