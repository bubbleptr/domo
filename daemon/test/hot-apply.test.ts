import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Scripted, cleanup, implement, world } from "./support.ts";

afterEach(cleanup);

const dsFlash = { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" };
const dsPro = { provider: "deepseek", modelId: "deepseek-v4-pro", apiKeyEnv: "DEEPSEEK_API_KEY" };

test("hot-apply swaps front-of-house models, descriptions, pi/codex settings, and keys without restart; topology changes require restart", async () => {
  const nextDomo = new Scripted([{ calls: [{ tool: "notify", callId: "n1", args: { body: "from rebuilt domo" } }] }]);

  const w = await world({
    config: {
      teammates: [{ name: "coder-1", description: "Initial", runtime: "pi", pi: { model: "deepseek/deepseek-flash" } }],
      models: { domo: dsFlash },
    },
    rebuild: () => ({ runtimes: { domo: nextDomo } }),
  });

  // 1. Model change with named apiKeyEnv and teammate pi config change apply live, keeping legacy workspace "coder-1".
  expect(
    w.d.settings.save({
      teammates: [{ name: "coder-1", description: "Updated specialty", runtime: "pi", pi: { model: "deepseek/deepseek-v4-pro", thinking: "high" } }],
      models: { domo: dsPro },
    }),
  ).toEqual({ errors: [], restartRequired: false });
  const savedAfterHot = JSON.parse(readFileSync(join(w.config.home, "config.json"), "utf8")) as {
    teammates: { workspace?: string }[];
  };
  expect(savedAfterHot.teammates[0]!.workspace).toBe("coder-1");
  expect(w.config.teammates[0]!.workspace).toBe("coder-1");
  expect(w.config.teammates[0]!.pi).toEqual({ model: "deepseek/deepseek-v4-pro", thinking: "high" });

  expect(w.d.settings.setKey("DEEPSEEK_API_KEY", "sk-new")).toEqual({ restartRequired: false });

  w.d.send("test rebuilt domo");
  await w.settle();
  expect(nextDomo.runs).toHaveLength(1);
  expect(w.d.ctx.feed.recent().some((i) => i.body === "from rebuilt domo")).toBe(true);

  // 2. Switching front-of-house domo to a model without apiKeyEnv refills env on restart -> restartRequired: true;
  //    unrelated env keys need no restart.
  expect(
    w.d.settings.save({
      teammates: [{ name: "coder-1", runtime: "pi", pi: { model: "deepseek/deepseek-flash" } }],
      models: { domo: { provider: "deepseek", modelId: "deepseek-flash" } },
    }),
  ).toEqual({ errors: [], restartRequired: true });
  expect(w.d.settings.setKey("OTHER_KEY", "x")).toEqual({ restartRequired: false });

  // Without a live rebuild hook, updating an active front role's key requires a restart.
  const noRebuild = await world({ config: { teammates: [{ name: "coder-1", runtime: "pi" }], models: { domo: dsFlash } } });
  expect(noRebuild.d.settings.setKey("DEEPSEEK_API_KEY", "sk-new")).toEqual({ restartRequired: true });

  // 3. Changing teammate count, name, or runtime writes config.json and requires restart.
  expect(
    w.d.settings.save({
      teammates: [
        { name: "coder-1", runtime: "pi", pi: { model: "deepseek/deepseek-v4-pro" } },
        { name: "coder-2", runtime: "pi", pi: { model: "deepseek/deepseek-v4-pro" } },
      ],
      models: { domo: dsPro },
    }),
  ).toEqual({ errors: [], restartRequired: true });
});

test("hot-apply swaps models.domo.thinking and sets or clears models.classifier without restart", async () => {
  let rebuiltDomoThinking: string | undefined;
  let rebuiltClassifier: unknown;
  const w = await world({
    config: {
      teammates: [{ name: "coder-1", runtime: "pi" }],
      models: { domo: dsFlash },
    },
    rebuild: (c) => {
      rebuiltDomoThinking = c.models.domo.thinking;
      rebuiltClassifier = c.models.classifier;
      return { runtimes: { domo: new Scripted([]) } };
    },
  });

  expect(
    w.d.settings.save({
      teammates: [{ name: "coder-1", runtime: "pi" }],
      models: {
        domo: { ...dsFlash, thinking: "high" },
        classifier: dsPro,
      },
    }),
  ).toEqual({ errors: [], restartRequired: false });
  expect(rebuiltDomoThinking).toBe("high");
  expect(rebuiltClassifier).toEqual(dsPro);
  expect(w.config.models.domo.thinking).toBe("high");
  expect(w.config.models.classifier).toEqual(dsPro);

  expect(
    w.d.settings.save({
      teammates: [{ name: "coder-1", runtime: "pi" }],
      models: {
        domo: { ...dsFlash, thinking: "high" },
        classifier: null,
      },
    }),
  ).toEqual({ errors: [], restartRequired: false });
  expect(rebuiltClassifier).toBeUndefined();
  expect(w.config.models.classifier).toBeUndefined();
  const savedRaw = JSON.parse(readFileSync(join(w.config.home, "config.json"), "utf8")) as {
    models: { classifier?: unknown };
  };
  expect(savedRaw.models.classifier).toBeUndefined();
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

  // Once alice's task moves to in_review, it still counts as open and blocks removal/move;
  // only after completion (or discard) are moving workspacesDir and removing alice allowed.
  w.d.ctx.ledger.update(task!.id, { status: "in_review", summary: "awaiting review" });
  expect(
    w.d.settings.save({
      teammates: [{ name: "bob", runtime: "pi", model: dsFlash }],
      models: w.config.models,
    }).errors[0]!.message,
  ).toContain("alice");

  await w.d.completeTask(task!.id);
  expect(
    w.d.settings.save({
      workspacesDir: join(w.config.workspacesDir, "..", "other-ws"),
      teammates: [{ name: "bob", runtime: "pi", model: dsFlash }],
      models: w.config.models,
    }),
  ).toEqual({ errors: [], restartRequired: true });
});
