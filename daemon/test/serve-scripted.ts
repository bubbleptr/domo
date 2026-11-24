import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDomod } from "../src/app/domod.ts";
import { DEFAULTS, type DomoConfig } from "../src/config.ts";
import { serve } from "../src/transport/server.ts";
import { sqliteStore } from "@aoa-dev/sdk";
import { Scripted, ScriptedHarness } from "./support.ts";

const sock = process.argv[2] ?? join(tmpdir(), "domo-scripted.sock");
const root = mkdtempSync(join(tmpdir(), "domo-live-"));
const home = join(root, "home");
const workspacesDir = join(root, "workspaces");
mkdirSync(home, { recursive: true });

const model = { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" };
const config: DomoConfig = {
  home,
  workspacesDir,
  teammates: [
    { name: "coder-1", description: "General coder", runtime: "pi", model },
    { name: "coder-2", description: "Build cleanup", runtime: "pi", model },
  ],
  coders: 2,
  debounceMs: { domo: 0, coder: 0 },
  rollover: { ...DEFAULTS.rollover, maxMessages: 50 },
  experimental: { ...DEFAULTS.experimental },
  models: { domo: model, coder: model },
  coderRuntime: "pi",
  pi: {},
  codex: { ...DEFAULTS.codex },
};
writeFileSync(join(home, "config.json"), JSON.stringify({ ...config, home: undefined }, null, 2));
console.log(`home ${home}`);

const store = sqliteStore(join(home, "domo.db"));
const d = createDomod({
  store,
  config,
  runtimes: {
    domo: new Scripted([
      {
        reasoning: "Planning tasks",
        text: "On it.",
        calls: [
          { tool: "dispatch_task", callId: "d1", args: { title: "Clean build", instruction: "clean build artifacts", worker: "coder-1" } },
          { tool: "dispatch_task", callId: "d2", args: { title: "Check dist", instruction: "check dist artifacts", worker: "coder-2" } },
          { tool: "notify", callId: "n1", args: { body: "On it." } },
        ],
      },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "Finished cleaning the build." } }] },
    ]),
  },
  pi: {
    runtime: (name) => {
      const id = name === "coder-1" ? "1" : "2";
      return new ScriptedHarness([
        { calls: [{ tool: "ask_user", callId: `q${id}`, args: { question: name === "coder-1" ? "Remove dist/ too?" : "Remove build/ cache too?" } }] },
        { calls: [{ tool: "submit_for_review", callId: `ct${id}`, args: { summary: `Cleaned outputs on ${name}.` } }] },
      ]);
    },
    status: { get: async () => ({ status: "ready", models: [], defaultModel: null }), invalidate: () => {} },
    changed: () => {},
    stop: async () => {},
  },
});

d.start();
const server = serve(d, { unix: sock });

const shutdown = async () => {
  server.stop(true);
  await d.stop();
  store.close();
  rmSync(root, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
