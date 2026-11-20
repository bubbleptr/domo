#!/usr/bin/env bun
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { piClassifier, piRuntime } from "@aoa-dev/sdk/pi";
import { ANTHROPIC_AUTH_TOKEN_ENV, findEnvKeys } from "@earendil-works/pi-ai/compat";
import { sqliteStore } from "@aoa-dev/sdk";
import { DEFAULTS, codexHomeOf, defaultHome, loadConfig, loadEnvFile, needsSetup, type CodexConfig, type DomoConfig, type ModelConfig } from "./config.ts";
import { createDomod, type CodexParts } from "./app/domod.ts";
import type { Models } from "./app/live-config.ts";
import { DOMO_PROMPT } from "./app/domo-tools.ts";
import { setupDomod } from "./app/setup.ts";
import { ensureWorkspaces, migrateWorktrees } from "./app/workspaces.ts";
import { CODER_PROMPT, CODEX_CODER_PROMPT, VERIFIER_PROMPT } from "./app/kitchen.ts";
import { chatgptTokenBroker, type Broker } from "./codex/broker.ts";
import { codexRuntime, type CodexAuth } from "./codex/runtime.ts";
import { codexStatus, findCodex } from "./codex/status.ts";
import { TelegramAdapter, parseButton } from "./channels/telegram.ts";
import { serve, type Served } from "./transport/server.ts";

/**
 * Reads every named key from the environment, then removes them all, so nothing the agents spawn inherits them.
 * Roles may share one variable, so nothing is removed until all are read.
 */
function takeKeys<K extends string>(names: Record<K, string | undefined>): Record<K, string | undefined> {
  const out = Object.fromEntries(Object.entries(names).map(([k, n]) => [k, n ? process.env[n as string] : undefined])) as Record<K, string | undefined>;
  for (const n of Object.values(names)) if (n) delete process.env[n as string];
  return out;
}

function runtimeFor(config: DomoConfig, role: string, m: ModelConfig, systemPrompt: string, apiKey: string | undefined) {
  const dir = join(config.home, "pi", role);
  mkdirSync(join(dir, "sessions"), { recursive: true });
  // domo works in its own workspace, away from the home's control files; kitchen sessions each get a worktree.
  const cwd = role === "domo" ? join(config.workspacesDir, "domo") : config.workspacesDir;
  return piRuntime({
    provider: m.provider,
    modelId: m.modelId,
    ...(apiKey ? { apiKey } : {}),
    agentDir: dir,
    sessionsDir: join(dir, "sessions"),
    cwd,
    systemPrompt,
  });
}

/**
 * Codex for the running domod: one runtime per Codex teammate for its whole life, reading `config.teammates` and
 * `config.codex` (which Settings changes in place) at every run, one token broker shared by all, and the status
 * `GET /codex` serves.
 */
export function codexParts(config: DomoConfig, keyNow: (name: string) => string | undefined): CodexParts {
  const codexHome = codexHomeOf(config.workspacesDir);
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  chmodSync(codexHome, 0o700);
  const broker = brokerFor();
  const status = codexStatus({ settings: () => config.codex, keySet: (n) => keyNow(n) !== undefined, broker: broker.get });
  const settingsFor = (name: string) => () => {
    const c = config.codex;
    const tm = config.teammates.find((t) => t.name === name);
    const found = findCodex(c.bin);
    if ("problem" in found) throw new Error(`Codex can't start: ${found.problem}.`);
    let auth: CodexAuth;
    if (c.auth === "apiKey") {
      const apiKey = keyNow(c.apiKeyEnv);
      if (!apiKey) throw new Error(`Codex is set to log in with an API key, but ${c.apiKeyEnv} is not set; add it in Settings.`);
      auth = { kind: "apiKey", apiKey };
    } else {
      auth = { kind: "chatgpt", broker: broker.get(found.bin) };
    }
    const model = tm?.codex?.model ?? c.model;
    const effort = tm?.codex?.effort ?? c.effort;
    return {
      codexBin: found.bin,
      codexHome,
      ...(model ? { model } : {}),
      effort,
      denyPaths: [config.home, join(config.workspacesDir, "domo")],
      auth,
      developerInstructions: CODEX_CODER_PROMPT,
    };
  };
  const runtimes = new Map(
    config.teammates
      .filter((tm) => tm.runtime === "codex")
      .map((tm) => [tm.name, codexRuntime(settingsFor(tm.name))]),
  );
  return {
    runtime: (name) => {
      let r = runtimes.get(name);
      if (!r && /^codex-\d+$/.test(name)) {
        r = codexRuntime(settingsFor(name));
        runtimes.set(name, r);
      }
      if (!r) throw new Error(`No Codex runtime for teammate ${name}.`);
      return r;
    },
    status,
    changed() {
      status.invalidate();
      // Read through keyNow from the shell's environment or the env file, never left where the kitchen's commands inherit it.
      if (config.codex.auth === "apiKey") delete process.env[config.codex.apiKeyEnv];
    },
    async stop() {
      await Promise.all([...[...runtimes.values()].map((r) => r.stop()), broker.stop()]);
    },
  };
}

/**
 * The key a pi role runs with: its `apiKeyEnv`'s, or for a role naming none, its provider's own variable (pi-ai's
 * name for it) as `env` gives it. Given explicitly, because domod takes key variables out of its environment, and the
 * Codex key (OPENAI_API_KEY by default) may be the one an openai role would have read from there.
 */
export function roleKey(m: ModelConfig, env: Record<string, string | undefined>): string | undefined {
  if (m.apiKeyEnv) return env[m.apiKeyEnv];
  const set = Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined));
  // As pi-ai's getEnvApiKey picks it: an Anthropic auth token is sent as a bearer header, never as the key.
  const name = findEnvKeys(m.provider, set)?.find((n) => n !== ANTHROPIC_AUTH_TOKEN_ENV);
  return name === undefined ? undefined : set[name];
}

/** The token broker for the current `codex` binary; a different binary replaces it. */
function brokerFor() {
  let current: { bin: string; broker: Broker } | null = null;
  return {
    get(bin: string): Broker {
      if (current?.bin !== bin) {
        void current?.broker.stop();
        current = { bin, broker: chatgptTokenBroker({ codexBin: bin }) };
      }
      return current.broker;
    },
    stop: async () => current?.broker.stop(),
  };
}

function token(home: string): string {
  const file = join(home, "token");
  if (!existsSync(file)) writeFileSync(file, crypto.randomUUID(), { mode: 0o600 });
  return readFileSync(file, "utf8").trim();
}

/** Serves `d` on the socket (or `DOMO_PORT`), writes the pid file the app restarts by, and stops cleanly on a signal. */
function run(home: string, d: Served, stop: () => Promise<void>) {
  const port = process.env.DOMO_PORT ? Number(process.env.DOMO_PORT) : null;
  const server = port === null ? serve(d, { unix: join(home, "domo.sock") }) : serve(d, { port, token: token(home) });
  console.error(`domod: serving on ${port === null ? join(home, "domo.sock") : `127.0.0.1:${port}`}`);
  // Lets the Domo app restart this process; written once serving, removed on a clean exit.
  const pidFile = join(home, "domod.pid");
  writeFileSync(pidFile, `${process.pid}\n`);
  const shutdown = async () => {
    server.stop(true);
    await stop();
    if (existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() === String(process.pid)) rmSync(pidFile);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function main() {
  const home = defaultHome();
  // What the shell gave, before the env file fills in; keys are read again from both when Settings changes them.
  const shellEnv = { ...process.env };
  loadEnvFile(join(home, "env"));
  mkdirSync(home, { recursive: true, mode: 0o700 });
  /** Keys as a restart would read them: the shell's first, then the env file's. Never put back into process.env. */
  const envNow = () => {
    const file: Record<string, string | undefined> = {};
    loadEnvFile(join(home, "env"), file);
    return { ...file, ...Object.fromEntries(Object.entries(shellEnv).filter(([, v]) => v !== undefined)) };
  };
  const keyNow = (name: string | undefined) => (name ? envNow()[name] : undefined);
  const setup = needsSetup(home);
  if (setup) {
    console.error(`domod: ${setup}; serving Settings only until it is set up.`);
    const fileCodex = (): CodexConfig => {
      const file = join(home, "config.json");
      const raw = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { codex?: Partial<CodexConfig> }) : {};
      return { ...DEFAULTS.codex, ...raw.codex };
    };
    const broker = brokerFor();
    const status = codexStatus({ settings: fileCodex, keySet: (n) => keyNow(n) !== undefined, broker: broker.get });
    run(home, setupDomod(home, setup, new Set(Object.keys(process.env)), status), broker.stop);
    return;
  }
  const config = loadConfig(home);
  // Names only: lets Settings tell a key the shell provides from a missing one, also for a role switched to it later.
  const keysAtStart = new Set(Object.keys(shellEnv));
  // Out of the environment before any agent starts; the models read them through keyNow, now and on every rebuild.
  const keys = takeKeys({
    domo: config.models.domo.apiKeyEnv,
    coder: config.models.coder?.apiKeyEnv,
    verifier: config.models.verifier.apiKeyEnv,
    telegram: config.telegram?.tokenEnv,
    classifier: config.models.classifier?.apiKeyEnv,
    codex: config.codex.auth === "apiKey" ? config.codex.apiKeyEnv : undefined,
  });
  for (const tm of config.teammates) {
    if (tm.runtime === "pi" && tm.model?.apiKeyEnv) delete process.env[tm.model.apiKeyEnv];
  }
  const models = (c: DomoConfig, key: (m: ModelConfig | undefined) => string | undefined): Models => {
    const k = c.models.classifier;
    return {
      ...(k ? { classify: piClassifier({ provider: k.provider, modelId: k.modelId, ...(key(k) ? { apiKey: key(k)! } : {}) }) } : {}),
      runtimes: {
        domo: runtimeFor(c, "domo", c.models.domo, DOMO_PROMPT, key(c.models.domo)),
        coder: (name) => {
          const tm = c.teammates.find((t) => t.name === name);
          const m = tm?.model ?? c.models.coder ?? c.teammates.find((t) => t.runtime === "pi")?.model ?? c.models.domo;
          return runtimeFor(c, name, m, CODER_PROMPT, key(m));
        },
        verifier: runtimeFor(c, "verifier", c.models.verifier, VERIFIER_PROMPT, key(c.models.verifier)),
      },
    };
  };
  const keyOf = (m: ModelConfig | undefined) => (m ? roleKey(m, envNow()) : undefined);
  ensureWorkspaces(config.workspacesDir);
  const atStart = models(config, keyOf);
  const telegram = config.telegram && keys.telegram ? new TelegramAdapter(keys.telegram, config.telegram.chatId) : null;
  const store = sqliteStore(join(config.home, "domo.db"));
  await migrateWorktrees(store.db, config, (line) => console.error(`domod: ${line}`));
  const d = createDomod({
    store,
    config,
    adapters: telegram ? [telegram] : [],
    keysAtStart,
    ...(atStart.classify ? { classify: atStart.classify } : {}),
    runtimes: atStart.runtimes,
    codex: codexParts(config, keyNow),
    rebuild: (c) => {
      // The env file filled process.env at start; a role or teammate now naming one of its keys must not leave it to the kitchen.
      for (const m of [c.models.domo, c.models.coder, c.models.verifier, c.models.classifier, ...c.teammates.map((t) => t.model)]) {
        if (m?.apiKeyEnv) delete process.env[m.apiKeyEnv];
      }
      return models(c, keyOf);
    },
  });
  d.start();
  run(config.home, d, async () => {
    telegram?.stop();
    await d.stop();
  });

  if (telegram) {
    void telegram.listen(
      {
        text: (text, origin) => d.send(text, origin),
        button: async (data) => {
          const b = parseButton(data);
          if (b) await d.decide(b.id, { outcome: b.outcome }, "telegram");
        },
      },
      (line) => console.error(line),
    );
  }

}

if (import.meta.main) await main();
