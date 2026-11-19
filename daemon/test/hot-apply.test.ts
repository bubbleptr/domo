import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { RunInput } from "@aoa-dev/sdk";
import type { DomoConfig } from "../src/config.ts";
import type { EditableConfig } from "../src/app/settings.ts";
import { codexParts } from "../src/main.ts";
import { Scripted, cleanup, gitRepo, implement, verifyScript, world, type Script } from "./support.ts";

afterEach(cleanup);

const model = (modelId: string) => ({ provider: "deepseek", modelId, apiKeyEnv: "DEEPSEEK_API_KEY" });
const models = { domo: model("deepseek-flash"), coder: model("deepseek-v4-pro"), verifier: model("deepseek-flash") };
const dispatch = (callId: string, repo = "app"): Script => ({
  calls: [{ tool: "dispatch_task", callId, args: { repo, title: "add feature", instruction: "create feature.txt" } }],
});
const repoDescription = (input: RunInput) =>
  ((input.tools.find((t) => t.name === "dispatch_task")!.schema as { properties: { repo: { description: string } } }).properties.repo.description);

/** The editable part of `config`, as the settings screen would send it back. */
const editable = (c: DomoConfig): EditableConfig => ({ repos: structuredClone(c.repos), coders: c.coders, models: structuredClone(c.models) });

test("new checks and a new repo apply at once; a coder mid-run keeps going and the verifier runs the new checks", async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const w = await world({ config: { models }, domo: [dispatch("d1"), dispatch("d2", "site")], coders: [[{ gate: held, ...implement() }], [implement("x.txt")]], verifier: [verifyScript()] });
  w.d.send("add a feature");
  await w.d.domo.step.worker();
  const task = w.d.ctx.ledger.list()[0]!;
  const coder = w.d.coders.find((c) => c.name === task.worker)!;
  const running = coder.step.worker();
  await w.runtimes.coders[w.d.coders.indexOf(coder)]!.started(1);

  const next = editable(w.config);
  next.repos.app!.checks = [...next.repos.app!.checks, { name: "readme", cmd: "test -f README.md" }];
  next.repos.site = { path: await gitRepo(join(w.home, "src", "site")), base: "main", checks: [] };
  expect(w.d.settings.save(next)).toEqual({ errors: [], restartRequired: false });

  release();
  await running;
  await w.settle();
  expect(w.d.ctx.ledger.get(task.id)!.receipt!.checks.map((c) => c.name)).toEqual(["has feature", "readme"]);

  w.d.send("and one for the site");
  await w.settle();
  expect(repoDescription(w.runtimes.domo.runs[1]!.input)).toContain("site");
  expect(w.d.ctx.ledger.list({ includeClosed: true }).map((t) => t.repo)).toContain("site");
});

test("a repo with open tasks keeps its path and base until they are done", async () => {
  const w = await world({ config: { models }, domo: [dispatch("d1")] });
  w.d.send("add a feature");
  await w.d.domo.step.worker();
  const task = w.d.ctx.ledger.list()[0]!;

  const moved = editable(w.config);
  moved.repos.app!.base = "main2";
  await Bun.$`git -C ${w.config.repos.app!.path} branch main2`.quiet();
  const gone = { ...editable(w.config), repos: {} };
  for (const c of [moved, gone]) {
    const r = w.d.settings.save(c);
    expect(r.errors.map((e) => e.path)).toEqual(["repos.app"]);
    expect(r.errors[0]!.message).toContain("open task");
  }
  expect(w.d.ctx.config.repos.app!.base).toBe("main");

  await w.d.discardTask(task.id);
  await w.settle();
  expect(w.d.settings.save(gone)).toEqual({ errors: [], restartRequired: false });
  expect(w.d.ctx.config.repos).toEqual({});
});

test("a new model takes the next run; more coders or a new classifier waits for a restart and changes nothing now", async () => {
  const next = { domo: new Scripted([{ text: "from the new model" }]) };
  const built: DomoConfig["models"][] = [];
  const w = await world({
    config: { models },
    domo: [{ text: "from the old model" }],
    rebuild: (c) => {
      built.push(structuredClone(c.models));
      return { runtimes: { domo: next.domo, coder: () => new Scripted(), verifier: new Scripted() } };
    },
  });

  const swapped = editable(w.config);
  swapped.models.domo = model("deepseek-v4-pro");
  expect(w.d.settings.save(swapped)).toEqual({ errors: [], restartRequired: false });
  expect(built.map((m) => m.domo.modelId)).toEqual(["deepseek-v4-pro"]);
  w.d.send("hi");
  await w.settle();
  expect(w.runtimes.domo.runs.length).toBe(0);
  expect(next.domo.runs.length).toBe(1);

  for (const change of [
    (c: EditableConfig) => void (c.coders = 3),
    (c: EditableConfig) => void (c.models.classifier = model("deepseek-flash")),
  ]) {
    const c = editable(w.d.ctx.config);
    change(c);
    c.repos = {};
    expect(w.d.settings.save(c)).toEqual({ errors: [], restartRequired: true });
    expect(Object.keys(w.d.ctx.config.repos)).toEqual(["app"]);
    expect(w.d.ctx.config.coders).toBe(2);
  }
});

test("a key a role uses rebuilds the models at once; the Telegram token waits for a restart", async () => {
  let builds = 0;
  const w = await world({
    config: { models, telegram: { tokenEnv: "DOMO_TELEGRAM_TOKEN", chatId: "1" } },
    rebuild: () => {
      builds++;
      return { runtimes: { domo: new Scripted(), coder: () => new Scripted(), verifier: new Scripted() } };
    },
  });
  expect(w.d.settings.setKey("DEEPSEEK_API_KEY", "sk-1")).toEqual({ restartRequired: false });
  expect(builds).toBe(1);
  expect(w.d.settings.setKey("OPENAI_API_KEY", "sk-2")).toEqual({ restartRequired: false });
  expect(builds).toBe(1);
  expect(w.d.settings.setKey("DOMO_TELEGRAM_TOKEN", "123:abc")).toEqual({ restartRequired: true });
});

test("a repo stays while a discarded task still waits for its run to end and its worktree to go", async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const w = await world({ config: { models }, domo: [dispatch("d1")], coders: [[{ gate: held }]] });
  w.d.send("add a feature");
  await w.d.domo.step.worker();
  const task = w.d.ctx.ledger.list()[0]!;
  const coder = w.d.coders.find((c) => c.name === task.worker)!;
  const running = coder.step.worker();
  await w.runtimes.coders[w.d.coders.indexOf(coder)]!.started(1);
  expect(((await w.d.discardTask(task.id)) as { busy: boolean }).busy).toBe(true);

  const gone = { ...editable(w.config), repos: {} };
  expect(w.d.settings.save(gone).errors.map((e) => e.path)).toEqual(["repos.app"]);

  release();
  await running;
  await w.d.sync();
  expect(w.d.ctx.ledger.get(task.id)!.closePending).toBe(false);
  expect(w.d.settings.save(gone)).toEqual({ errors: [], restartRequired: false });
});

test("a role that stops naming its key variable waits for a restart, which reads the provider's own", async () => {
  let builds = 0;
  const w = await world({
    config: { models },
    rebuild: () => {
      builds++;
      return { runtimes: { domo: new Scripted(), coder: () => new Scripted(), verifier: new Scripted() } };
    },
  });
  const c = editable(w.config);
  delete c.models.domo.apiKeyEnv;
  expect(w.d.settings.save(c)).toEqual({ errors: [], restartRequired: true });
  expect(builds).toBe(0);
  expect(w.d.ctx.config.models.domo.apiKeyEnv).toBe("DEEPSEEK_API_KEY");
});

test("the workspaces directory moves only with no open task, and only on a restart", async () => {
  const w = await world({ config: { models }, domo: [dispatch("d1")] });
  w.d.send("add a feature");
  await w.d.domo.step.worker();
  const task = w.d.ctx.ledger.list()[0]!;

  const moved = { ...editable(w.config), workspacesDir: join(w.home, "elsewhere") };
  const refused = w.d.settings.save(moved);
  expect(refused.errors.map((e) => e.path)).toEqual(["workspacesDir"]);
  expect(refused.errors[0]!.message).toContain("open task");

  await w.d.discardTask(task.id);
  await w.settle();
  expect(w.d.settings.save(moved)).toEqual({ errors: [], restartRequired: true });
  expect(w.d.ctx.config.workspacesDir).toBe(w.config.workspacesDir);
});

test("the coder runtime and Codex settings apply at once; a save that leaves them out keeps them", async () => {
  const w = await world({ config: { models: { ...models, verifier: { provider: "deepseek", modelId: "deepseek-flash" } } } });
  const c = { ...editable(w.config), coderRuntime: "codex" as const, codex: { model: "gpt-5.6-luna", auth: "apiKey" as const, apiKeyEnv: "CODEX_KEY", effort: "high" as const } };
  expect(w.d.settings.save(c)).toEqual({ errors: [], restartRequired: false });
  expect(w.d.ctx.config.coderRuntime).toBe("codex");
  expect(w.d.ctx.config.codex).toEqual({ model: "gpt-5.6-luna", auth: "apiKey", apiKeyEnv: "CODEX_KEY", effort: "high" });

  expect(w.d.settings.save(editable(w.config))).toEqual({ errors: [], restartRequired: false });
  expect(w.d.ctx.config.coderRuntime).toBe("codex");

  // The Codex key is read at its next app-server start, so it needs no restart, even beside a role naming no key.
  expect(w.d.settings.setKey("CODEX_KEY", "sk-1")).toEqual({ restartRequired: false });
});

test("a Codex key leaves domod's environment as soon as Settings points Codex at it, so the kitchen's commands never inherit it", async () => {
  const w = await world({ config: { models }, codexParts: (c) => codexParts(c, () => undefined) });
  const [a, b] = ["CODEX_HOT_KEY_A", "CODEX_HOT_KEY_B"];
  // As the env file left them in process.env at start, when Codex used the ChatGPT login.
  process.env[a] = "sk-a";
  process.env[b] = "sk-b";
  try {
    const c = { ...editable(w.config), codex: { auth: "apiKey" as const, apiKeyEnv: a } };
    expect(w.d.settings.save(c)).toEqual({ errors: [], restartRequired: false });
    expect(process.env[a]).toBeUndefined();

    expect(w.d.settings.save({ ...c, codex: { auth: "apiKey", apiKeyEnv: b } })).toEqual({ errors: [], restartRequired: false });
    expect(process.env[b]).toBeUndefined();

    process.env[b] = "sk-b2";
    expect(w.d.settings.setKey(b, "sk-b3")).toEqual({ restartRequired: false });
    expect(process.env[b]).toBeUndefined();
  } finally {
    delete process.env[a];
    delete process.env[b];
    await w.d.stop();
  }
});

test("switching a repo's delivery between local and pr applies at once without a restart", async () => {
  const w = await world({ config: { models } });
  const next = editable(w.config);
  next.repos.app!.delivery = "pr";
  expect(w.d.settings.save(next)).toEqual({ errors: [], restartRequired: false });
  expect(w.d.ctx.config.repos.app!.delivery).toBe("pr");
  next.repos.app!.delivery = "local";
  expect(w.d.settings.save(next)).toEqual({ errors: [], restartRequired: false });
  expect(w.d.ctx.config.repos.app!.delivery).toBe("local");
});
