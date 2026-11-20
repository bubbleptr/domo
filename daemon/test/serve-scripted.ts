import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDomod } from "../src/app/domod.ts";
import { DEFAULTS, type DomoConfig } from "../src/config.ts";
import { serve } from "../src/transport/server.ts";
import { sqliteStore } from "@aoa-dev/sdk";
import { Scripted } from "./support.ts";

const sock = process.argv[2] ?? join(tmpdir(), "domo-scripted.sock");
const root = mkdtempSync(join(tmpdir(), "domo-live-"));
const home = join(root, "home");
const workspacesDir = join(root, "workspaces");
mkdirSync(home, { recursive: true });

const model = { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" };
const config: DomoConfig = {
  home,
  workspacesDir,
  teammates: [{ name: "coder-1", description: "General coder", runtime: "pi", model }],
  coders: 1,
  debounceMs: { domo: 0, coder: 0 },
  rollover: { ...DEFAULTS.rollover },
  models: { domo: model, coder: model },
  coderRuntime: "pi",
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
        reasoning: "Planning task",
        calls: [
          { tool: "dispatch_task", callId: "d1", args: { title: "Clean build", instruction: "clean build artifacts" } },
          { tool: "notify", callId: "n1", args: { body: "On it." } },
        ],
      },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "Finished cleaning the build." } }] },
    ]),
    coder: () =>
      new Scripted([
        { calls: [{ tool: "ask_user", callId: "q1", args: { question: "Remove dist/ too?" } }] },
        { calls: [{ tool: "complete_task", callId: "ct1", args: { summary: "Cleaned build outputs." } }] },
      ]),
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
