#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { piClassifier, piRuntime } from "@aoa-dev/sdk/pi";
import { sqliteStore } from "@aoa-dev/sdk";
import { defaultHome, loadConfig, loadEnvFile, needsSetup, type DomoConfig, type ModelConfig } from "./config.ts";
import { createDomod } from "./app/domod.ts";
import type { Models } from "./app/live-config.ts";
import { DOMO_PROMPT } from "./app/domo-tools.ts";
import { setupDomod } from "./app/setup.ts";
import { ensureWorkspaces, migrateWorktrees } from "./app/workspaces.ts";
import { CODER_PROMPT, VERIFIER_PROMPT } from "./app/kitchen.ts";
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
  const setup = needsSetup(home);
  if (setup) {
    console.error(`domod: ${setup}; serving Settings only until it is set up.`);
    run(home, setupDomod(home, setup, new Set(Object.keys(process.env))), async () => {});
    return;
  }
  const config = loadConfig(home);
  // Names only: lets Settings tell a key the shell provides from a missing one, also for a role switched to it later.
  const keysAtStart = new Set(Object.keys(shellEnv));
  // Out of the environment before any agent starts; the models read them through keyNow, now and on every rebuild.
  const keys = takeKeys({
    domo: config.models.domo.apiKeyEnv,
    coder: config.models.coder.apiKeyEnv,
    verifier: config.models.verifier.apiKeyEnv,
    telegram: config.telegram?.tokenEnv,
    classifier: config.models.classifier?.apiKeyEnv,
  });
  /** A key as a restart would read it: the shell's first, then the env file's. Never put back into process.env. */
  const keyNow = (name: string | undefined) => {
    if (!name) return undefined;
    const file: Record<string, string | undefined> = {};
    loadEnvFile(join(home, "env"), file);
    return shellEnv[name] ?? file[name];
  };
  const models = (c: DomoConfig, key: (m: ModelConfig | undefined) => string | undefined): Models => {
    const k = c.models.classifier;
    return {
      ...(k ? { classify: piClassifier({ provider: k.provider, modelId: k.modelId, ...(key(k) ? { apiKey: key(k)! } : {}) }) } : {}),
      runtimes: {
        domo: runtimeFor(c, "domo", c.models.domo, DOMO_PROMPT, key(c.models.domo)),
        coder: (i) => runtimeFor(c, `coder-${i}`, c.models.coder, CODER_PROMPT, key(c.models.coder)),
        verifier: runtimeFor(c, "verifier", c.models.verifier, VERIFIER_PROMPT, key(c.models.verifier)),
      },
    };
  };
  const keyOf = (m: ModelConfig | undefined) => keyNow(m?.apiKeyEnv);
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
    rebuild: (c) => {
      // The env file filled process.env at start; a role now naming one of its keys must not leave it to the kitchen.
      for (const m of Object.values(c.models)) if (m?.apiKeyEnv) delete process.env[m.apiKeyEnv];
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
          if (b?.kind === "answer") await d.answer({ callId: b.callId, verdict: b.verdict }, "telegram");
          else if (b?.kind === "act") await d.act(b.taskId, { action: b.action });
        },
      },
      (line) => console.error(line),
    );
  }

}

if (import.meta.main) await main();
