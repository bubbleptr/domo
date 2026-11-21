import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codingTools } from "@aoa-dev/sdk/tools/coding";
import { CODEX_CODER_PROMPT, confineWorkspace, protectHome } from "../src/app/kitchen.ts";
import { cleanup, implement, world } from "./support.ts";

afterEach(cleanup);

const dispatch = { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "feature", instruction: "add feature.txt" } }] };

test("teammates cannot reach domo's home, domo's workspace, or .codex-home, and confineWorkspace blocks outside access", () => {
  const root = mkdtempSync(join(tmpdir(), "domo-protect-"));
  try {
    const home = join(root, "home");
    const workspacesDir = join(root, "workspaces");
    const agentDir = join(workspacesDir, "agents", "coder-1");
    const outsideDir = join(root, "outside");
    const codexHome = join(workspacesDir, ".codex-home");
    const domoWs = join(workspacesDir, "domo");
    mkdirSync(home, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(domoWs, { recursive: true });
    symlinkSync(home, join(agentDir, "home-link"));
    symlinkSync(outsideDir, join(agentDir, "outside-link"));

    const homeRule = protectHome(home, workspacesDir);
    const wsRule = confineWorkspace();
    const ctx = { tainted: false, workdir: agentDir } as Parameters<typeof homeRule.match>[1];
    const mh = (tool: string, args: object) => homeRule.match({ tool, args }, ctx);
    const mw = (tool: string, args: object) => wsRule.match({ tool, args }, ctx);

    expect(mh("bash", { command: `sqlite3 ${home}/domo.db 'update deferred'` })).toBe("block");
    expect(mh("write", { path: `${home}/memory/index.md`, content: "x" })).toBe("block");
    expect(mh("write", { path: "src/a.ts", content: `${home} in docs is fine` })).toBeNull();
    // No subpath of the home is open.
    expect(mh("read", { path: "../../domo/notes.md" })).toBe("block");
    expect(mh("read", { path: `${domoWs}/notes.md` })).toBe("block");
    expect(mh("bash", { command: `cat ${codexHome}/auth.json` })).toBe("block");
    expect(mh("read", { path: "../../.codex-home/auth.json" })).toBe("block");
    expect(mh("read", { path: "home-link/config.json" })).toBe("block");
    expect(mh("read", { path: `@${home}/domo.db` })).toBe("block");
    expect(mh("read", { path: `file://${home}/domo.db` })).toBe("block");

    // confineWorkspace keeps file tools inside agentDir (including symlinks, globs, and ..) and blocks out-of-workspace bash writes/cwd.
    expect(mw("read", { path: "src/a.ts" })).toBeNull();
    expect(mw("write", { path: "src/a.ts", content: "ok" })).toBeNull();
    expect(mw("edit", { path: "src/a.ts", edits: [] })).toBeNull();
    expect(mw("grep", { pattern: "foo", path: "src", glob: "*.ts" })).toBeNull();
    expect(mw("find", { path: ".", pattern: "*.ts" })).toBeNull();
    expect(mw("ls", { path: "." })).toBeNull();

    expect(mw("read", { path: `${outsideDir}/secret.txt` })).toBe("block");
    expect(mw("write", { path: "../../outside/x.txt", content: "x" })).toBe("block");
    expect(mw("edit", { path: "outside-link/file.txt", edits: [] })).toBe("block");
    expect(mw("ls", { path: "~/Downloads" })).toBe("block");
    expect(mw("grep", { pattern: "x", path: ".", glob: `${outsideDir}/*` })).toBe("block");
    expect(mw("find", { path: ".", pattern: "../../../outside/*" })).toBe("block");

    expect(mw("bash", { command: `bun test ${agentDir}/test && curl -s https://example.com` })).toBeNull();
    expect(mw("bash", { command: `bun test >/dev/null 2>&1` })).toBeNull();
    expect(mw("bash", { command: `echo ok > ${join(tmpdir(), "scratch.txt")}` })).toBeNull();
    expect(mw("bash", { command: `cd ${outsideDir} && git status` })).toBeNull();

    const extDir = "/opt/domo-outside";
    expect(mw("bash", { command: "ls", cwd: outsideDir })).toBe("block");
    expect(mw("bash", { command: `echo bad > ${extDir}/x.txt` })).toBe("block");
    expect(mw("bash", { command: `cd ${extDir} && echo bad > y.txt` })).toBe("block");
    expect(mw("bash", { command: `rm -rf ${extDir}/file` })).toBe("block");
    expect(mw("bash", { command: `touch ~/outside.txt` })).toBe("block");
    expect(mw("bash", { command: `sed -i '' 's/a/b/' ${extDir}/f.txt` })).toBe("block");
    expect(mw("bash", { command: `dd if=/dev/zero of=${extDir}/disk.img` })).toBe("block");
    expect(mw("bash", { command: `sh -c "mv a.txt ${extDir}/b.txt"` })).toBe("block");

    // Relative `..` escapes out of a non-tmpdir workspace (e.g. ~/.domo-workspaces/agents/coder-1) are also blocked.
    const realisticCtx = { tainted: false, workdir: "/Users/me/.domo-workspaces/agents/coder-1" } as Parameters<typeof wsRule.match>[1];
    expect(wsRule.match({ tool: "bash", args: { command: "echo bad >> ../other.txt" } }, realisticCtx)).toBe("block");
    expect(wsRule.match({ tool: "bash", args: { command: 'cd "$HOME/Documents" && touch escaped.txt' } }, realisticCtx)).toBe("block");
    expect(wsRule.match({ tool: "bash", args: { command: "echo ok > src/out.txt" } }, realisticCtx)).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pi kitchen bash enforces OS-level workspace confinement and home protection on macOS", async () => {
  if (process.platform !== "darwin") return;
  const outsideDir = mkdtempSync("/var/tmp/domo-kitchen-sbx-");
  const outsideBun = join(outsideDir, "bun-escaped.txt");
  const outsideCd = join(outsideDir, "escaped.txt");
  try {
    const w = await world({
      config: { coders: 1 },
      domo: [dispatch],
      coders: [
        [
          {
            calls: [
              { tool: "bash", callId: "b-ok", args: { command: "echo ok > inside.txt" } },
              { tool: "bash", callId: "b-bun", args: { command: "bun ./escape.js" } },
              { tool: "bash", callId: "b-cd", args: { command: `cd ${JSON.stringify(outsideDir)} && touch escaped.txt` } },
              { tool: "bash", callId: "b-probe", args: { command: "sh ./probe.sh" } },
              { tool: "complete_task", callId: "ct", args: { summary: "checked", artifacts: [{ path: "inside.txt" }] } },
            ],
          },
        ],
      ],
    });

    writeFileSync(join(w.config.home, "env"), "KITCHEN_SECRET_CANARY=topsecret\n");
    const coderWs = join(w.config.workspacesDir, "agents", "coder-1");
    mkdirSync(coderWs, { recursive: true });
    writeFileSync(join(coderWs, "escape.js"), `require("node:fs").writeFileSync(${JSON.stringify(outsideBun)}, "escape");\n`);
    writeFileSync(join(coderWs, "probe.sh"), `cat "${join(w.config.home, "env")}" 2>&1\n`);

    w.d.send("run kitchen sandbox check");
    await w.settle();

    expect(w.d.ctx.decisions.open()).toEqual([]);
    const [rOk, rBun, rCd, rProbe, rCt] = w.runtimes.coders[0]!.runs[0]!.results;
    expect(rOk!.status).toBe("ok");
    expect(readFileSync(join(coderWs, "inside.txt"), "utf8")).toBe("ok\n");
    expect(rBun).toMatchObject({ status: "ok", output: { isError: true } });
    expect(existsSync(outsideBun)).toBe(false);
    expect(rCd!.status).toBe("error");
    expect(existsSync(outsideCd)).toBe(false);
    expect(rProbe).toMatchObject({ status: "ok", output: { isError: true } });
    expect(JSON.stringify(rProbe)).not.toContain("KITCHEN_SECRET_CANARY");
    expect(rCt!.status).toBe("ok");
    await w.d.stop();
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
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
