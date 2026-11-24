import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_CODER_PROMPT, PI_CODER_PROMPT, confineWorkspace, protectHome } from "../src/app/kitchen.ts";
import { cleanup, world } from "./support.ts";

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

test("Pi and Codex teammates expose the same minimal domain tools (ask_user + submit_for_review) and submit for review with artifacts", async () => {
  const w = await world({
    domo: [dispatch],
    coders: [
      [
        {
          run(input) {
            writeFileSync(join(input.session.workdir!, "feature.txt"), "world\n");
          },
          calls: [
            { tool: "submit_for_review", callId: "ct", args: { summary: "built feature.txt", artifacts: [{ path: "feature.txt", label: "Feature Output" }] } },
          ],
        },
      ],
    ],
  });

  w.d.send("go");
  await w.settle();

  expect(w.d.ctx.decisions.open({ kind: "call" })).toEqual([]);
  const run = w.runtimes.coders[0]!.runs[0]!;
  expect(run.input.tools.map((t) => t.name)).toEqual(["ask_user", "submit_for_review"]);
  expect(run.results.every((r) => r.status === "ok")).toBe(true);

  const [task] = w.d.ctx.ledger.list({ includeClosed: true });
  expect(task!.status).toBe("in_review");
  expect(task!.summary).toBe("built feature.txt");
  expect(task!.artifacts).toHaveLength(1);
  expect(task!.artifacts[0]).toMatchObject({
    label: "Feature Output",
  });
  expect(existsSync(task!.artifacts[0]!.path)).toBe(true);
  expect(readFileSync(task!.artifacts[0]!.path, "utf8")).toBe("world\n");
});

test("submit_for_review snapshots artifacts into domo home so future tasks in the persistent workspace cannot overwrite them", async () => {
  const w = await world({
    config: { coders: 1 },
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "first", instruction: "write report v1" } }] },
      { calls: [{ tool: "dispatch_task", callId: "d2", args: { title: "second", instruction: "overwrite report v2" } }] },
    ],
    coders: [
      [
        {
          run(input) {
            writeFileSync(join(input.session.workdir!, "report.txt"), "version 1\n");
          },
          calls: [{ tool: "submit_for_review", callId: "c1", args: { summary: "v1", artifacts: [{ path: "report.txt" }] } }],
        },
        {
          run(input) {
            writeFileSync(join(input.session.workdir!, "report.txt"), "version 2\n");
          },
          calls: [{ tool: "submit_for_review", callId: "c2", args: { summary: "v2", artifacts: [{ path: "report.txt" }] } }],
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

test("submit_for_review refuses missing or protected artifact paths so the teammate can recover", async () => {
  let leaked = "";
  const w = await world({
    domo: [dispatch],
    coders: [
      [
        {
          calls: [
            { tool: "submit_for_review", callId: "c-miss", args: { summary: "bad", artifacts: [{ path: "missing.png" }] } },
            { tool: "submit_for_review", callId: "c-home", args: () => ({ summary: "leak", artifacts: [{ path: leaked }] }) },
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

test("multi-round in_review alignment preserves artifact snapshots, and an escalated task completes on the user's word", async () => {
  let taskId = "";
  const w = await world({
    domo: [
      dispatch,
      // Round 1 report: domo escalates to the user instead of completing.
      {
        calls: [{ tool: "notify", callId: "n-r1", args: { body: "Round 1 ready for review." } }],
      },
      // Timer batch also cannot call complete_task.
      {
        calls: [{ tool: "complete_task", callId: "timer-complete", args: () => ({ taskId }) }],
      },
      // User requests revision -> append_task returns in_review -> active.
      {
        calls: [{ tool: "append_task", callId: "rev-1", args: () => ({ taskId, instruction: "polish output" }) }],
      },
      {
        calls: [{ tool: "notify", callId: "n-r2", args: { body: "Round 2 ready for review." } }],
      },
      // User confirms -> domo calls complete_task -> completed.
      {
        calls: [
          { tool: "complete_task", callId: "user-complete", args: () => ({ taskId }) },
          { tool: "notify", callId: "n-done", args: { body: "Marked complete." } },
        ],
      },
    ],
    coders: [
      [
        {
          run(input) {
            writeFileSync(join(input.session.workdir!, "draft.txt"), "round 1\n");
          },
          calls: [{ tool: "submit_for_review", callId: "s1", args: { summary: "round 1", artifacts: [{ path: "draft.txt", label: "Draft" }] } }],
        },
        {
          run(input) {
            writeFileSync(join(input.session.workdir!, "draft.txt"), "round 2\n");
          },
          calls: [{ tool: "submit_for_review", callId: "s2", args: { summary: "round 2", artifacts: [{ path: "draft.txt", label: "Draft" }] } }],
        },
      ],
    ],
  });

  w.d.send("write draft");
  await w.settle();
  taskId = w.d.ctx.ledger.list({ includeClosed: true })[0]!.id;

  expect(w.d.ctx.ledger.get(taskId)!.status).toBe("in_review");
  const r1Msg = w.d.ctx.feed.recent().find((i) => i.body === "Round 1 ready for review.")!;
  expect(readFileSync(r1Msg.artifacts![0]!.path, "utf8")).toBe("round 1\n");

  // Timer batch also cannot call complete_task.
  w.d.domo.append({
    source: "timer",
    dedupeKey: "timer:test",
    thread: w.d.canvas.current(),
    payload: { type: "schedule", scheduleId: "sched:00000001", title: "check", prompt: "check" },
    trusted: true,
  });
  await w.settle();
  expect(w.runtimes.domo.runs[2]!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("Cannot complete") });
  expect(w.d.ctx.ledger.get(taskId)!.status).toBe("in_review");

  // Trusted user revision flow moves in_review -> active -> in_review with preserved snapshots.
  w.d.send("please polish output");
  await w.settle();
  expect(w.d.ctx.ledger.get(taskId)).toMatchObject({ status: "in_review", summary: "round 2" });
  const r2Msg = w.d.ctx.feed.recent().find((i) => i.body === "Round 2 ready for review.")!;
  expect(readFileSync(r1Msg.artifacts![0]!.path, "utf8")).toBe("round 1\n");
  expect(readFileSync(r2Msg.artifacts![0]!.path, "utf8")).toBe("round 2\n");
  expect(w.d.coders[0]!.read.sessions()).toHaveLength(1);

  w.d.send("looks good, complete it");
  await w.settle();
  expect(w.runtimes.domo.runs.at(-1)!.results[0]).toEqual({ status: "ok", output: { status: "completed" } });
  expect(w.d.ctx.ledger.get(taskId)!.status).toBe("completed");
});

test("a task_report turn lets domo complete that task, and only that task", async () => {
  const idOf = (title: string) => w.d.ctx.ledger.list({ includeClosed: true }).find((t) => t.title === title)!.id;
  const w = await world({
    domo: [
      {
        calls: [
          { tool: "dispatch_task", callId: "d1", args: { title: "first", instruction: "write a.txt" } },
          { tool: "dispatch_task", callId: "d2", args: { title: "second", instruction: "write b.txt" } },
        ],
      },
      // First report arrives: completing the other task is refused, completing the reported one works.
      {
        calls: [
          { tool: "complete_task", callId: "other", args: () => ({ taskId: idOf("second") }) },
          { tool: "complete_task", callId: "own", args: () => ({ taskId: idOf("first") }) },
          { tool: "notify", callId: "n1", args: { body: "First is done." } },
        ],
      },
    ],
    coders: [
      [
        { calls: [{ tool: "submit_for_review", callId: "s1", args: { summary: "a done" } }] },
      ],
    ],
  });

  w.d.send("do both");
  await w.settle();

  const report = w.runtimes.domo.runs.find((r) => r.results.length === 3)!;
  expect(report.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("Cannot complete") });
  expect(report.results[1]).toEqual({ status: "ok", output: { status: "completed" } });
  expect(w.d.ctx.ledger.get(idOf("first"))!.status).toBe("completed");
  expect(w.d.ctx.ledger.get(idOf("second"))!.status).not.toBe("completed");
});

test("a report cannot complete its task on a timer run", async () => {
  const w = await world({
    domo: [
      dispatch,
      { calls: [{ tool: "notify", callId: "n1", args: { body: "Ready for review." } }] },
      { calls: [{ tool: "complete_task", callId: "timer-complete", args: () => ({ taskId: w.d.ctx.ledger.list()[0]!.id }) }] },
    ],
    coders: [[{ calls: [{ tool: "submit_for_review", callId: "s1", args: { summary: "done" } }] }]],
  });
  w.d.send("add feature");
  await w.settle();
  const task = w.d.ctx.ledger.list()[0]!;
  expect(task.status).toBe("in_review");

  // A schedule fires in the same batch as a (re-delivered) report of this very task.
  const thread = w.d.canvas.current();
  w.d.domo.append({
    source: "timer",
    dedupeKey: "timer:mixed",
    thread,
    payload: { type: "schedule", scheduleId: "sched:00000001", title: "check", prompt: "check" },
    trusted: true,
  });
  w.d.domo.append({
    source: "agent_message",
    dedupeKey: "report:mixed",
    thread,
    payload: { type: "task_report", taskId: task.id, title: task.title, worker: task.worker, status: "in_review", summary: "done", artifacts: [] },
    trusted: true,
  });
  await w.settle();
  expect(w.runtimes.domo.runs.at(-1)!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("Cannot complete") });
  expect(w.d.ctx.ledger.get(task.id)!.status).toBe("in_review");
});

test("kitchen prompts name only domain tools and share unified harness guidance", () => {
  expect(PI_CODER_PROMPT).toBe(CODEX_CODER_PROMPT);
  for (const name of ["read", "write", "edit", "grep", "find", "ls", "bash"]) {
    expect(CODEX_CODER_PROMPT).not.toMatch(new RegExp(`\\b${name} (tool|command)s?\\b|\\(${name}\\)|\\bbash\\b`));
  }
});
