#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { piClassifier, piRuntime } from "@aoa-dev/sdk/pi";
import { sqliteStore } from "@aoa-dev/store-sqlite";
import { defaultHome, loadConfig, loadEnvFile, type DomoConfig, type ModelConfig } from "./config.ts";
import { createDomod } from "./app/domod.ts";
import { DOMO_PROMPT } from "./app/domo-tools.ts";
import { CODER_PROMPT, VERIFIER_PROMPT } from "./app/kitchen.ts";
import { TelegramAdapter, parseButton } from "./channels/telegram.ts";
import { serve } from "./transport/server.ts";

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
  return piRuntime({
    provider: m.provider,
    modelId: m.modelId,
    ...(apiKey ? { apiKey } : {}),
    agentDir: dir,
    sessionsDir: join(dir, "sessions"),
    cwd: config.home,
    systemPrompt,
  });
}

function token(home: string): string {
  const file = join(home, "token");
  if (!existsSync(file)) writeFileSync(file, crypto.randomUUID(), { mode: 0o600 });
  return readFileSync(file, "utf8").trim();
}

async function main() {
  loadEnvFile(join(defaultHome(), "env"));
  const config = loadConfig();
  mkdirSync(config.home, { recursive: true, mode: 0o700 });
  const named = [config.models.domo, config.models.coder, config.models.verifier, config.models.classifier].map((m) => m?.apiKeyEnv);
  const keysAtStart = new Set([...named, config.telegram?.tokenEnv].filter((n): n is string => !!n && process.env[n] !== undefined));
  const keys = takeKeys({
    domo: config.models.domo.apiKeyEnv,
    coder: config.models.coder.apiKeyEnv,
    verifier: config.models.verifier.apiKeyEnv,
    telegram: config.telegram?.tokenEnv,
    classifier: config.models.classifier?.apiKeyEnv,
  });
  const c = config.models.classifier;
  const telegram = config.telegram && keys.telegram ? new TelegramAdapter(keys.telegram, config.telegram.chatId) : null;
  const store = sqliteStore(join(config.home, "domo.db"));
  const d = createDomod({
    store,
    config,
    adapters: telegram ? [telegram] : [],
    keysAtStart,
    ...(c ? { classify: piClassifier({ provider: c.provider, modelId: c.modelId, ...(keys.classifier ? { apiKey: keys.classifier } : {}) }) } : {}),
    runtimes: {
      domo: runtimeFor(config, "domo", config.models.domo, DOMO_PROMPT, keys.domo),
      coder: (i) => runtimeFor(config, `coder-${i}`, config.models.coder, CODER_PROMPT, keys.coder),
      verifier: runtimeFor(config, "verifier", config.models.verifier, VERIFIER_PROMPT, keys.verifier),
    },
  });
  d.start();
  const port = process.env.DOMO_PORT ? Number(process.env.DOMO_PORT) : null;
  const server = port === null ? serve(d, { unix: join(config.home, "domo.sock") }) : serve(d, { port, token: token(config.home) });
  console.error(`domod: serving on ${port === null ? join(config.home, "domo.sock") : `127.0.0.1:${port}`}`);
  // Lets the Domo app restart this process; written once serving, removed on a clean exit.
  const pidFile = join(config.home, "domod.pid");
  writeFileSync(pidFile, `${process.pid}\n`);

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

  const shutdown = async () => {
    telegram?.stop();
    server.stop(true);
    await d.stop();
    if (existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() === String(process.pid)) rmSync(pidFile);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (import.meta.main) await main();
