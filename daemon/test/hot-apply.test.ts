import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Scripted, cleanup, implement, world } from "./support.ts";

afterEach(cleanup);

const dsFlash = { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" };
const dsPro = { provider: "deepseek", modelId: "deepseek-v4-pro", apiKeyEnv: "DEEPSEEK_API_KEY" };

test("hot-apply swaps models, descriptions, codex settings, and keys without restart; topology changes require restart", async () => {
  const nextDomo = new Scripted([{ calls: [{ tool: "notify", callId: "n1", args: { body: "from rebuilt domo" } }] }]);
  const nextCoder = new Scripted([implement("rebuilt.txt", "c-new")]);

  const w = await world({
    config: {
      teammates: [{ name: "coder-1", description: "Initial", runtime: "pi", model: dsFlash }],
      models: { domo: dsFlash, coder: dsFlash },
    },
    rebuild: () => ({ runtimes: { domo: nextDomo, coder: () => nextCoder } }),
  });

  // 1. Model change with named apiKeyEnv applies live, keeping legacy workspace "coder-1".
  expect(
    w.d.settings.save({
      teammates: [{ name: "coder-1", description: "Updated specialty", runtime: "pi", model: dsPro }],
      models: { domo: dsPro },
    }),
  ).toEqual({ errors: [], restartRequired: false });
  const savedAfterHot = JSON.parse(readFileSync(join(w.config.home, "config.json"), "utf8")) as {
    teammates: { workspace?: string }[];
  };
  expect(savedAfterHot.teammates[0]!.workspace).toBe("coder-1");
  expect(w.config.teammates[0]!.workspace).toBe("coder-1");

  expect(w.d.settings.setKey("DEEPSEEK_API_KEY", "sk-new")).toEqual({ restartRequired: false });

  w.d.send("test rebuilt domo");
  await w.settle();
  expect(nextDomo.runs).toHaveLength(1);
  expect(w.d.ctx.feed.recent().some((i) => i.body === "from rebuilt domo")).toBe(true);

  // 2. Switching to a model without apiKeyEnv refills env on restart -> restartRequired: true;
  //    unrelated env keys need no restart.
  expect(
    w.d.settings.save({
      teammates: [{ name: "coder-1", runtime: "pi", model: { provider: "deepseek", modelId: "deepseek-flash" } }],
      models: { domo: dsPro },
    }),
  ).toEqual({ errors: [], restartRequired: true });
  expect(w.d.settings.setKey("OTHER_KEY", "x")).toEqual({ restartRequired: false });

  // Without a live rebuild hook, updating an active role's key requires a restart.
  const noRebuild = await world({ config: { teammates: [{ name: "coder-1", runtime: "pi", model: dsFlash }], models: { domo: dsFlash } } });
  expect(noRebuild.d.settings.setKey("DEEPSEEK_API_KEY", "sk-new")).toEqual({ restartRequired: true });

  // 3. Changing teammate count, name, or runtime writes config.json and requires restart.
  expect(
    w.d.settings.save({
      teammates: [
        { name: "coder-1", runtime: "pi", model: dsPro },
        { name: "coder-2", runtime: "pi", model: dsPro },
      ],
      models: { domo: dsPro },
    }),
  ).toEqual({ errors: [], restartRequired: true });
});

test("inUse prevents moving workspacesDir or removing/renaming/switching runtime of a teammate with open tasks", async () => {
  const w = await world({
    config: {
      teammates: [
        { name: "alice", runtime: "pi", model: dsFlash },
        { name: "bob", runtime: "pi", model: dsFlash },
      ],
      models: { domo: dsFlash, coder: dsFlash },
    },
    domo: [{ calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "Open work", instruction: "ask", worker: "alice" } }] }],
    coders: [[{ calls: [{ tool: "ask_user", callId: "q1", args: { question: "Wait?" } }] }], [implement()]],
  });

  w.d.send("start alice");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("awaiting_user");

  // Moving workspacesDir is blocked while an open task exists.
  const moveErr = w.d.settings.save({
    workspacesDir: join(w.config.workspacesDir, "..", "other-ws"),
    teammates: w.config.teammates,
    models: w.config.models,
  });
  expect(moveErr.errors.map((e) => e.path)).toEqual(["workspacesDir"]);

  // Removing or renaming alice is blocked; touching idle bob is allowed.
  const removeAlice = w.d.settings.save({
    teammates: [{ name: "bob", runtime: "pi", model: dsFlash }],
    models: w.config.models,
  });
  expect(removeAlice.errors[0]!.message).toContain("alice");

  const switchAlice = w.d.settings.save({
    teammates: [
      { name: "alice", runtime: "codex" },
      { name: "bob", runtime: "pi", model: dsFlash },
    ],
    models: w.config.models,
  });
  expect(switchAlice.errors.map((e) => e.path)).toEqual(["teammates.0.runtime"]);

  // Idle bob can be changed cleanly while alice has an open task.
  expect(
    w.d.settings.save({
      teammates: [
        { name: "alice", runtime: "pi", model: dsFlash },
        { name: "bobby", runtime: "codex" },
      ],
      models: w.config.models,
    }),
  ).toEqual({ errors: [], restartRequired: true });

  // Once alice's task is discarded/closed, removing alice and moving workspacesDir succeeds.
  await w.d.discardTask(task!.id);
  expect(
    w.d.settings.save({
      workspacesDir: join(w.config.workspacesDir, "..", "other-ws"),
      teammates: [{ name: "bob", runtime: "pi", model: dsFlash }],
      models: w.config.models,
    }),
  ).toEqual({ errors: [], restartRequired: true });
});
