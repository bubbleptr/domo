import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SettingsView } from "../src/app/settings.ts";
import type { StateSnapshot } from "../src/protocol.ts";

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
  ["a config.json with an empty teammate roster", { teammates: [], models: { domo: { provider: "deepseek", modelId: "deepseek-flash" } }, pi: { bin: "/nope/pi" }, codex: { bin: "/nope/codex" } }],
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
      const state = await call("/state");
      expect(state.status).toBe(200);
      expect((await state.json()) as StateSnapshot).toEqual({ feed: [], tasks: [], typing: "", setupRequired: expect.stringContaining("config") });
      const events = await call("/events");
      expect(events.status).toBe(200);
      await events.body!.cancel();

      const settings = await call("/settings");
      expect(settings.status).toBe(200);
      expect(((await settings.json()) as SettingsView).providers.length).toBeGreaterThan(0);

      if (config) {
        expect(await (await call("/pi")).json()).toMatchObject({ status: "not_found", detail: expect.stringContaining("/nope/pi") });
        expect(await (await call("/codex")).json()).toMatchObject({ status: "not_found", detail: expect.stringContaining("/nope/codex") });
      }

      const send = await call("/send", { method: "POST", body: JSON.stringify({ text: "hi" }), headers: { "content-type": "application/json" } });
      expect(send.status).toBe(409);
      expect(((await send.json()) as { error: string }).error).toContain("Agents");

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
    body: JSON.stringify({ coders: 1, models: { domo: model, coder: model } }),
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

    const put = async (path: string, b: unknown) => {
      const r = await second.call(path, { method: "PUT", body: JSON.stringify(b), headers: { "content-type": "application/json" } });
      expect(r.status).toBe(200);
      return ((await r.json()) as { restartRequired: boolean }).restartRequired;
    };
    const flash = { ...model, modelId: "deepseek-v4-pro" };
    expect(await put("/settings", { coders: 1, models: { domo: model } })).toBe(false);
    expect(await put("/settings", { coders: 1, models: { domo: flash } })).toBe(false);
    expect(await put("/settings/keys", { name: "DEEPSEEK_API_KEY", value: "sk-1" })).toBe(false);
    expect(await put("/settings", { coders: 1, models: { domo: flash }, pi: { bin: "/nope/pi" } })).toBe(false);
    expect(await (await second.call("/pi")).json()).toEqual({ status: "not_found", detail: expect.stringContaining("/nope/pi"), models: [], defaultModel: null });
    const codex = { bin: "/nope/codex", auth: "apiKey", apiKeyEnv: "CODEX_KEY" };
    expect(await put("/settings", { coders: 1, models: { domo: flash }, pi: { bin: "/nope/pi" }, codex })).toBe(false);
    expect(await (await second.call("/codex")).json()).toEqual({ status: "not_found", detail: expect.stringContaining("/nope/codex"), models: [], defaultModel: null });
    expect(await put("/settings/keys", { name: "CODEX_KEY", value: "sk-2" })).toBe(false);
    expect(await put("/settings", { coders: 1, models: { domo: flash }, coderRuntime: "codex", codex })).toBe(true);
    expect(await put("/settings", { coders: 2, models: { domo: flash } })).toBe(true);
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
      teammates: [{ name: "codex-1", description: "CLI coder", runtime: "codex", codex: { effort: "high" } }],
      models: { domo: model },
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
        teammates: [{ name: "codex-1", description: "Updated CLI coder", runtime: "codex", codex: { model: "gpt-5.5-codex", effort: "xhigh" } }],
        models: { domo: model },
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

test("setup mode does not inject Vault env keys into GET /pi probe subprocesses", async () => {
  const root = mkdtempSync(join(tmpdir(), "domo-setup-pi-isolation-"));
  dirs.push(root);
  const home = join(root, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const envFile = join(home, "env");
  writeFileSync(envFile, "DOMO_VAULT_SECRET=super-secret-canary\n", { mode: 0o600 });
  chmodSync(envFile, 0o600);

  const fakePi = join(root, "fake-pi.mjs");
  writeFileSync(
    fakePi,
    `#!${process.execPath}
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (process.env.DOMO_VAULT_SECRET) {
    process.stdout.write(JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: false, error: "leaked DOMO_VAULT_SECRET" }) + "\\n");
    return;
  }
  const data = cmd.type === "get_available_models"
    ? { models: [{ provider: "radius", id: "balanced" }] }
    : { model: { provider: "radius", id: "balanced" } };
  process.stdout.write(JSON.stringify({ type: "response", id: cmd.id, command: cmd.type, success: true, data }) + "\\n");
});
`,
    { mode: 0o755 },
  );
  chmodSync(fakePi, 0o755);
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ teammates: [], pi: { bin: fakePi }, codex: { bin: "/nope/codex" } }),
  );

  const { p, call } = await start(home);
  try {
    const res = await call("/pi");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ready", models: ["radius/balanced"], defaultModel: "radius/balanced" });
  } finally {
    p.kill("SIGTERM");
    await p.exited;
  }
});
