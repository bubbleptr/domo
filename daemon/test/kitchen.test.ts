import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codingTools } from "@aoa-dev/sdk/tools/coding";
import { CODEX_CODER_PROMPT, protectHome } from "../src/app/kitchen.ts";
import { cleanup, implement, world } from "./support.ts";

afterEach(cleanup);

const dispatch = { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "feature", instruction: "add feature.txt" } }] };

test("teammates cannot reach domo's home, domo's workspace, or .codex-home (including via ~, relative, or symlinks), but work freely elsewhere", () => {
  const root = mkdtempSync(join(tmpdir(), "domo-protect-"));
  try {
    const home = join(root, "home");
    const workspacesDir = join(root, "workspaces");
    const agentDir = join(workspacesDir, "agents", "coder-1");
    const codexHome = join(workspacesDir, ".codex-home");
    const domoWs = join(workspacesDir, "domo");
    mkdirSync(home, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(domoWs, { recursive: true });
    symlinkSync(home, join(agentDir, "home-link"));

    const rule = protectHome(home, workspacesDir);
    const ctx = { tainted: false, workdir: agentDir } as Parameters<typeof rule.match>[1];
    const m = (tool: string, args: object) => rule.match({ tool, args }, ctx);

    expect(m("bash", { command: `sqlite3 ${home}/domo.db 'update deferred'` })).toBe("block");
    expect(m("write", { path: `${home}/memory/index.md`, content: "x" })).toBe("block");
    expect(m("write", { path: "src/a.ts", content: `${home} in docs is fine` })).toBeNull();
    // No subpath of the home is open.
    expect(m("read", { path: "../../domo/notes.md" })).toBe("block");
    expect(m("read", { path: `${domoWs}/notes.md` })).toBe("block");
    expect(m("bash", { command: `cat ${codexHome}/auth.json` })).toBe("block");
    expect(m("read", { path: "../../.codex-home/auth.json" })).toBe("block");
    expect(m("read", { path: "home-link/config.json" })).toBe("block");
    expect(m("read", { path: `@${home}/domo.db` })).toBe("block");
    expect(m("read", { path: `file://${home}/domo.db` })).toBe("block");

    expect(m("read", { path: "src/a.ts" })).toBeNull();
    expect(m("bash", { command: `bun test ${agentDir}/test && curl -s https://example.com` })).toBeNull();
    expect(m("read", { path: "/tmp/public-file.txt" })).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pi teammates execute coding tools with full access and zero approval cards, then complete via complete_task", async () => {
  const w = await world({
    domo: [dispatch],
    coders: [
      [
        {
          calls: [
            { tool: "write", callId: "w1", args: { path: "feature.txt", content: "hello\n" } },
            { tool: "edit", callId: "e1", args: { path: "feature.txt", edits: [{ oldText: "hello", newText: "world" }] } },
            { tool: "bash", callId: "b1", args: { command: "cat feature.txt" } },
            { tool: "read", callId: "r1", args: { path: "feature.txt" } },
            { tool: "complete_task", callId: "ct", args: { summary: "built feature.txt", artifacts: [{ path: "feature.txt", label: "Feature Output" }] } },
          ],
        },
      ],
    ],
  });

  w.d.send("go");
  await w.settle();

  expect(w.d.ctx.decisions.open({ kind: "call" })).toEqual([]);
  const results = w.runtimes.coders[0]!.runs[0]!.results;
  expect(results.every((r) => r.status === "ok")).toBe(true);
  expect(results[2]).toMatchObject({ status: "ok", output: expect.objectContaining({ content: expect.anything() }) });

  const [task] = w.d.ctx.ledger.list({ includeClosed: true });
  expect(task!.status).toBe("completed");
  expect(task!.summary).toBe("built feature.txt");
  expect(task!.artifacts).toHaveLength(1);
  expect(task!.artifacts[0]).toMatchObject({
    label: "Feature Output",
  });
  expect(existsSync(task!.artifacts[0]!.path)).toBe(true);
  expect(readFileSync(task!.artifacts[0]!.path, "utf8")).toBe("world\n");
});

test("complete_task snapshots artifacts into domo home so future tasks in the persistent workspace cannot overwrite them", async () => {
  const w = await world({
    config: { coders: 1 },
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "first", instruction: "write report v1" } }] },
      { calls: [{ tool: "dispatch_task", callId: "d2", args: { title: "second", instruction: "overwrite report v2" } }] },
    ],
    coders: [
      [
        {
          calls: [
            { tool: "write", callId: "w1", args: { path: "report.txt", content: "version 1\n" } },
            { tool: "complete_task", callId: "c1", args: { summary: "v1", artifacts: [{ path: "report.txt" }] } },
          ],
        },
        {
          calls: [
            { tool: "write", callId: "w2", args: { path: "report.txt", content: "version 2\n" } },
            { tool: "complete_task", callId: "c2", args: { summary: "v2", artifacts: [{ path: "report.txt" }] } },
          ],
        },
      ],
    ],
  });

  w.d.send("first");
  await w.settle();
  w.d.send("second");
  await w.settle();

  const tasks = w.d.ctx.ledger.list({ includeClosed: true });
  const first = tasks.find((t) => t.title === "first")!;
  const second = tasks.find((t) => t.title === "second")!;
  expect(first.artifacts[0]!.path).not.toBe(second.artifacts[0]!.path);
  expect(readFileSync(first.artifacts[0]!.path, "utf8")).toBe("version 1\n");
  expect(readFileSync(second.artifacts[0]!.path, "utf8")).toBe("version 2\n");
  expect(readFileSync(join(w.config.workspacesDir, "agents", "coder-1", "report.txt"), "utf8")).toBe("version 2\n");
});

test("complete_task refuses missing or protected artifact paths so the teammate can recover", async () => {
  let leaked = "";
  const w = await world({
    domo: [dispatch],
    coders: [
      [
        {
          calls: [
            { tool: "complete_task", callId: "c-miss", args: { summary: "bad", artifacts: [{ path: "missing.png" }] } },
            { tool: "complete_task", callId: "c-home", args: () => ({ summary: "leak", artifacts: [{ path: leaked }] }) },
          ],
        },
      ],
    ],
  });
  leaked = join(w.config.home, "config.json");

  w.d.send("go");
  await w.settle();

  const [rMiss, rHome] = w.runtimes.coders[0]!.runs[0]!.results;
  expect(rMiss).toMatchObject({ status: "error", error: expect.stringContaining("not found") });
  expect(rHome).toMatchObject({ status: "error", error: expect.stringContaining("protected") });
  expect(w.d.ctx.ledger.list()[0]!.status).toBe("active");
});

test("the Codex coder's instructions name none of pi's coding tools, which Codex does not have", () => {
  for (const { name } of codingTools()) expect(CODEX_CODER_PROMPT).not.toMatch(new RegExp(`\\b${name} (tool|command)s?\\b|\\(${name}\\)|\\bbash\\b`));
});
