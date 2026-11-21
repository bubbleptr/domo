import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunInput } from "@aoa-dev/sdk";
import { loadConfig } from "../src/config.ts";
import { ensureWorkspaces } from "../src/app/workspaces.ts";
import { dispatchId } from "../src/app/tasks.ts";
import { cleanup, implement, world } from "./support.ts";

afterEach(cleanup);

test("without workspacesDir the workspaces sit beside domo's home; ~ means the user's home; inside the home is refused", async () => {
  const w = await world({});
  const file = join(w.config.home, "config.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  delete raw.workspacesDir;
  await Bun.write(file, JSON.stringify(raw));
  expect(loadConfig(w.config.home).workspacesDir).toBe(`${w.config.home}-workspaces`);
  await Bun.write(file, JSON.stringify({ ...raw, workspacesDir: "~/work" }));
  expect(loadConfig(w.config.home).workspacesDir).toBe(join(process.env.HOME!, "work"));
  await Bun.write(file, JSON.stringify({ ...raw, workspacesDir: join(w.config.home, "workspaces") }));
  expect(() => loadConfig(w.config.home)).toThrow("outside");
});

test("ensureWorkspaces creates workspacesDir, domo/, agents/, and each teammate dir using workspace fallback rules with mode 0700", () => {
  const root = mkdtempSync(join(tmpdir(), "domo-ws-"));
  const old = process.umask(0o022);
  try {
    const ws = join(root, "a", "ws");
    ensureWorkspaces(ws, [{ name: "alice", workspace: "alice-1a2b3c4d" }, { name: "bob" }, { name: "前端助手" }]);
    const zhHash = new Bun.CryptoHasher("sha256").update("前端助手").digest("hex").slice(0, 8);
    for (const dir of [
      ws,
      join(ws, "domo"),
      join(ws, "agents"),
      join(ws, "agents", "alice-1a2b3c4d"),
      join(ws, "agents", "bob"),
      join(ws, "agents", `agent-${zhHash}`),
    ]) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  } finally {
    process.umask(old);
    rmSync(root, { recursive: true, force: true });
  }
});

test("Chinese-named teammate executes and persists files inside its slug-hash workspace", async () => {
  const w = await world({
    config: {
      teammates: [
        {
          name: "前端助手",
          workspace: "agent-1a2b3c4d",
          runtime: "pi",
          model: { provider: "deepseek", modelId: "deepseek-flash" },
        },
      ],
    },
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "dzh1", args: { title: "zh task", instruction: "write ui.txt", worker: "前端助手" } }] },
      { calls: [{ tool: "dispatch_task", callId: "dzh2", args: { title: "zh discard", instruction: "will discard", worker: "前端助手" } }] },
    ],
    coders: [
      [
        implement("ui.txt", "zh-c1"),
        {
          gate: undefined,
          run(input) {
            writeFileSync(join(input.session.workdir!, "wip.txt"), "wip\n");
          },
        },
      ],
    ],
  });

  w.d.send("first zh");
  await w.settle();
  const wsDir = join(w.config.workspacesDir, "agents", "agent-1a2b3c4d");
  expect(readFileSync(join(wsDir, "ui.txt"), "utf8")).toBe("done\n");

  w.d.send("second zh");
  await w.settle();
  const t2Id = dispatchId(w.runtimes.domo.runs[1]!.input.session.id, "dzh2");
  await w.d.discardTask(t2Id);
  await w.settle();
  expect(existsSync(wsDir)).toBe(true);
  expect(readFileSync(join(wsDir, "ui.txt"), "utf8")).toBe("done\n");
});

test("each named teammate gets one persistent workspace that survives task completion and discard", async () => {
  let readBack = "";
  const w = await world({
    config: { coders: 1 },
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "first", instruction: "write note" } }] },
      { calls: [{ tool: "dispatch_task", callId: "d2", args: { title: "second", instruction: "read note" } }] },
      { calls: [{ tool: "dispatch_task", callId: "d3", args: { title: "third", instruction: "will discard" } }] },
    ],
    coders: [
      [
        implement("note.txt", "c1"),
        {
          run(input) {
            readBack = readFileSync(join(input.session.workdir!, "note.txt"), "utf8");
          },
          calls: [{ tool: "submit_for_review", callId: "done2", args: { summary: "found note.txt" } }],
        },
        {
          gate: undefined,
          run(input) {
            writeFileSync(join(input.session.workdir!, "wip.txt"), "wip\n");
          },
        },
      ],
    ],
  });

  w.d.send("first");
  await w.settle();
  const agentDir = join(w.config.workspacesDir, "agents", "coder-1");
  expect(existsSync(join(agentDir, "note.txt"))).toBe(true);

  w.d.send("second");
  await w.settle();
  expect(readBack).toContain("done");
  expect(w.runtimes.coders[0]!.runs[1]!.results[0]).toMatchObject({ status: "ok" });

  w.d.send("third");
  await w.settle();
  const t3Id = dispatchId(w.runtimes.domo.runs[2]!.input.session.id, "d3");
  await w.d.discardTask(t3Id);
  await w.settle();
  expect(existsSync(agentDir)).toBe(true);
  expect(readFileSync(join(agentDir, "note.txt"), "utf8")).toBe("done\n");
});
