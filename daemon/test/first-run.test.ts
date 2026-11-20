import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SettingsView } from "../src/app/settings.ts";
import type { StateSnapshot } from "../src/protocol.ts";
import { gitRepo } from "./support.ts";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Starts the real domod on `home` and resolves once it says it is serving. */
async function start(home: string) {
  const p = Bun.spawn(["bun", MAIN], { env: { ...process.env, DOMO_HOME: home, DOMO_PORT: "" }, stdout: "ignore", stderr: "pipe" });
  const reader = p.stderr.getReader();
  const decoder = new TextDecoder();
  let log = "";
  while (!log.includes("domod: serving on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`domod exited before serving:\n${log}`);
    log += decoder.decode(value, { stream: true });
  }
  reader.releaseLock();
  const sock = join(home, "domo.sock");
  const call = (path: string, init?: RequestInit) => fetch(`http://d${path}`, { ...init, unix: sock } as RequestInit);
  return { p, call };
}

for (const [name, config] of [
  ["no config.json", null],
  ["a config.json whose models are not all set", { models: { domo: { provider: "deepseek", modelId: "deepseek-flash" } }, codex: { bin: "/nope/codex" } }],
] as const) {
  test(`with ${name}, domod still serves what the app needs to reach Settings, and stops on SIGTERM`, async () => {
    const root = mkdtempSync(join(tmpdir(), "domo-first-"));
    dirs.push(root);
    const home = join(root, "home");
    if (config) {
      mkdirSync(home);
      writeFileSync(join(home, "config.json"), JSON.stringify(config));
    }
    const { p, call } = await start(home);
    try {
      // The app's liveness probe and its event link.
      const state = await call("/state");
      expect(state.status).toBe(200);
      // Empty, and says why, so the app opens on Settings instead of a chat that refuses.
      expect((await state.json()) as StateSnapshot).toEqual({ feed: [], tasks: [], typing: "", setupRequired: expect.stringContaining("config") });
      const events = await call("/events");
      expect(events.status).toBe(200);
      await events.body!.cancel();

      const settings = await call("/settings");
      expect(settings.status).toBe(200);
      expect(((await settings.json()) as SettingsView).providers.length).toBeGreaterThan(0);

      if (config) expect(await (await call("/codex")).json()).toMatchObject({ status: "not_found", detail: expect.stringContaining("/nope/codex") });

      const send = await call("/send", { method: "POST", body: JSON.stringify({ text: "hi" }), headers: { "content-type": "application/json" } });
      expect(send.status).toBe(409);
      expect(((await send.json()) as { error: string }).error).toContain("Agents");

      // The app restarts domod after saving by the pid file.
      expect(existsSync(join(home, "domod.pid"))).toBe(true);
      p.kill("SIGTERM");
      expect(await p.exited).toBe(0);
      expect(existsSync(join(home, "domod.pid"))).toBe(false);
    } finally {
      p.kill();
    }
  });
}

test("once Settings saves the models, the restarted domod comes up whole", async () => {
  const root = mkdtempSync(join(tmpdir(), "domo-first-"));
  dirs.push(root);
  const home = join(root, "home");
  const first = await start(home);
  const model = { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" };
  const saved = await first.call("/settings", {
    method: "PUT",
    body: JSON.stringify({ repos: {}, coders: 1, models: { domo: model, coder: model, verifier: model } }),
    headers: { "content-type": "application/json" },
  });
  expect(saved.status).toBe(200);
  first.p.kill("SIGTERM");
  expect(await first.p.exited).toBe(0);

  const second = await start(home);
  try {
    expect(((await (await second.call("/state")).json()) as StateSnapshot).setupRequired).toBeUndefined();
    const send = await second.call("/send", { method: "POST", body: JSON.stringify({ text: "hi" }), headers: { "content-type": "application/json" } });
    expect(send.status).toBe(202);

    // The real model builder: what this domod can take as it runs, and what waits for the next start.
    const put = async (path: string, b: unknown) => {
      const r = await second.call(path, { method: "PUT", body: JSON.stringify(b), headers: { "content-type": "application/json" } });
      expect(r.status).toBe(200);
      return ((await r.json()) as { restartRequired: boolean }).restartRequired;
    };
    const repos = { app: { path: await gitRepo(join(root, "app")), base: "main", checks: [{ name: "tests", cmd: "bun test" }] } };
    const flash = { ...model, modelId: "deepseek-v4-pro" };
    expect(await put("/settings", { repos, coders: 1, models: { domo: model, coder: model, verifier: model } })).toBe(false);
    expect(await put("/settings", { repos, coders: 1, models: { domo: model, coder: flash, verifier: model } })).toBe(false);
    expect(await put("/settings/keys", { name: "DEEPSEEK_API_KEY", value: "sk-1" })).toBe(false);
    // Changing shared codex config applies at once; changing a teammate's runtime or count requires a restart.
    const codex = { bin: "/nope/codex", auth: "apiKey", apiKeyEnv: "CODEX_KEY" };
    expect(await put("/settings", { repos, coders: 1, models: { domo: model, coder: flash, verifier: model }, codex })).toBe(false);
    expect(await (await second.call("/codex")).json()).toEqual({ status: "not_found", detail: expect.stringContaining("/nope/codex"), models: [], defaultModel: null });
    expect(await put("/settings/keys", { name: "CODEX_KEY", value: "sk-2" })).toBe(false);
    expect(await put("/settings", { repos, coders: 1, models: { domo: model, coder: flash, verifier: model }, coderRuntime: "codex", codex })).toBe(true);
    expect(await put("/settings", { repos, coders: 2, models: { domo: model, coder: flash, verifier: model } })).toBe(true);
  } finally {
    second.p.kill("SIGTERM");
    await second.p.exited;
  }
});

test("a Codex-only roster starts cleanly without models.coder", async () => {
  const root = mkdtempSync(join(tmpdir(), "domo-first-codex-"));
  dirs.push(root);
  const home = join(root, "home");
  const first = await start(home);
  const model = { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" };
  const saved = await first.call("/settings", {
    method: "PUT",
    body: JSON.stringify({
      repos: {},
      teammates: [{ name: "codex-1", description: "CLI coder", runtime: "codex", codex: { effort: "high" } }],
      models: { domo: model, verifier: model },
      codex: { bin: "/nope/codex", auth: "apiKey", apiKeyEnv: "CODEX_KEY" },
    }),
    headers: { "content-type": "application/json" },
  });
  expect(saved.status).toBe(200);
  first.p.kill("SIGTERM");
  expect(await first.p.exited).toBe(0);

  const second = await start(home);
  try {
    expect(((await (await second.call("/state")).json()) as StateSnapshot).setupRequired).toBeUndefined();
    const send = await second.call("/send", { method: "POST", body: JSON.stringify({ text: "hi" }), headers: { "content-type": "application/json" } });
    expect(send.status).toBe(202);
    expect(await (await second.call("/codex")).json()).toEqual({ status: "not_found", detail: expect.stringContaining("/nope/codex"), models: [], defaultModel: null });
    const hotDesc = await second.call("/settings", {
      method: "PUT",
      body: JSON.stringify({
        repos: {},
        teammates: [{ name: "codex-1", description: "Updated CLI coder", runtime: "codex", codex: { model: "gpt-5.5-codex", effort: "xhigh" } }],
        models: { domo: model, verifier: model },
        codex: { bin: "/nope/codex", auth: "apiKey", apiKeyEnv: "CODEX_KEY" },
      }),
      headers: { "content-type": "application/json" },
    });
    expect(hotDesc.status).toBe(200);
    expect((await hotDesc.json()) as { ok: boolean; restartRequired: boolean }).toEqual({ ok: true, restartRequired: false });
  } finally {
    second.p.kill("SIGTERM");
    await second.p.exited;
  }
});
