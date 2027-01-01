import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunInput } from "@aoa-dev/sdk";
import { dispatchId } from "../src/app/tasks.ts";
import type { FakeCodex } from "./codex-fake.ts";
import { RecordingAdapter, cleanup, implement, world, type Script } from "./support.ts";

afterEach(cleanup);

const dispatch = (callId: string, title = "add feature"): Script => ({
  calls: [{ tool: "dispatch_task", callId, args: { title, instruction: `${title}: create feature.txt` } }],
});
const taskFrom = (callId: string) => (input: RunInput) => dispatchId(input.session.id, callId);
const say = (callId: string, body: string): Script => ({ calls: [{ tool: "notify", callId, args: { body } }] });
const texts = (input: RunInput) => input.events.map((e) => (e.payload as { text?: string }).text);

test("A1: three quick lines and a later constraint make one task, one session, one persistent agent workspace, two runs", async () => {
  const w = await world({
    config: { debounceMs: { domo: 200, coder: 0 } },
    domo: [
      dispatch("d1"),
      { calls: [{ tool: "append_task", callId: "a1", args: (i: RunInput) => ({ taskId: taskFrom("d1")(i), instruction: "and keep the public API" }) }] },
    ],
    coders: [
      [
        {
          run(input) {
            writeFileSync(join(input.session.workdir!, "a.txt"), "1");
          },
        },
        {
          run(input) {
            writeFileSync(join(input.session.workdir!, "b.txt"), "2");
          },
          calls: [{ tool: "submit_for_review", callId: "ct", args: { summary: "wrote a.txt and b.txt" } }],
        },
      ],
    ],
  });
  w.d.send("add a feature");
  w.clock.advance(400);
  w.d.send("for my project");
  w.clock.advance(400);
  w.d.send("feature.txt please");
  w.clock.advance(1_000);
  await w.settle();

  expect(w.runtimes.domo.runs).toHaveLength(1);
  expect(texts(w.runtimes.domo.runs[0]!.input)).toEqual(["add a feature", "for my project", "feature.txt please"]);

  w.clock.advance(120_000);
  w.d.send("oh, and keep the public API");
  w.clock.advance(1_000);
  await w.settle();

  const [task] = w.d.ctx.ledger.list({ includeClosed: true });
  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  const ws = join(w.config.workspacesDir, "agents", task!.worker!);
  expect(task!.status).toBe("in_review");
  expect(coder.read.sessions()).toHaveLength(1);
  expect(coder.read.runs()).toHaveLength(2);
  expect(new Set(coder.read.runs().map((r) => r.sessionId)).size).toBe(1);
  expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("1");
  expect(readFileSync(join(ws, "b.txt"), "utf8")).toBe("2");
});

test("A2: a task waiting on ask_user does not block the single stream; an unrelated task completes cleanly", async () => {
  const w = await world({
    domo: [dispatch("d1", "ambiguous"), dispatch("d2", "unrelated")],
    coders: [[{ calls: [{ tool: "ask_user", callId: "q1", args: { question: "JSON or YAML?" } }] }], [implement()]],
  });
  w.d.send("do the ambiguous thing");
  await w.settle();
  const [ambiguous] = w.d.ctx.ledger.list();
  expect(ambiguous!.status).toBe("awaiting_user");
  const card = w.d.ctx.decisions.open({ kind: "call" })[0]!;
  expect(card.data.taskId).toBe(ambiguous!.id);

  w.d.send("separately, add feature.txt");
  await w.settle();

  const coder1 = w.d.coders.find((c) => c.name === ambiguous!.worker)!;
  expect(coder1.read.sessions()[0]!.status).toBe("paused");
  expect(coder1.read.pending()).toHaveLength(1);
  expect(w.d.ctx.decisions.open({ kind: "call" })).toHaveLength(1);
  const other = w.d.ctx.ledger.list({ includeClosed: true }).find((t) => t.id !== ambiguous!.id)!;
  expect(other.status).toBe("in_review");
  expect(texts(w.runtimes.domo.runs[1]!.input)).toEqual(["separately, add feature.txt"]);
});

test("A3: chat-settleable ask_user settles via domo, while card-only decisions (chatSettles: false) are refused from chat", async () => {
  let approvedViaCard = false;
  const w = await world({
    domo: [
      dispatch("d1"),
      { calls: [{ tool: "settle_decision", callId: "sq", args: { decisionId: "call:q1", outcome: "reply", text: "Markdown" } }] },
      {},
      { calls: [{ tool: "settle_decision", callId: "s-deny", args: { decisionId: "card:priv", outcome: "approve" } }] },
    ],
    coders: [[{ calls: [{ tool: "ask_user", callId: "q1", args: { question: "Markdown or plain?" } }] }, implement()]],
  });

  // Domo itself has bash/bash_status/bash_kill, no ask_user, and no local write/edit tools.
  w.d.send("create feature");
  await w.settle();
  const domoToolNames = w.runtimes.domo.runs[0]!.input.tools.map((t) => t.name);
  expect(domoToolNames).not.toContain("ask_user");
  expect(domoToolNames).not.toContain("write");
  expect(domoToolNames).not.toContain("edit");
  expect(domoToolNames).toContain("bash");
  expect(domoToolNames).toContain("bash_status");
  expect(domoToolNames).toContain("bash_kill");

  expect(w.d.ctx.decisions.open({ kind: "call" })[0]!.data.chatSettles).toBe(true);
  w.d.send("use Markdown");
  await w.settle();
  const [task] = w.d.ctx.ledger.list({ includeClosed: true });
  expect(task!.status).toBe("in_review");

  // Raise a card-only decision (`chatSettles: false`): chat cannot settle it (I-PRM-2), card click can.
  await w.d.ctx.decisions.raise({
    body: "Approve external token rotation?",
    origin: { channel: "desktop" },
    card: {
      id: "card:priv",
      kind: "confirm",
      tag: "Approval",
      tone: "attention",
      subject: "Rotate token",
      agent: "coder-1",
      taskId: task!.id,
      offers: { approve: { label: "Allow" }, deny: { label: "Deny" } },
      chatSettles: false,
      evidence: { kind: "generic", summary: "Card-only confirmation" },
    },
    handler: {
      approve: async () => {
        approvedViaCard = true;
      },
    },
  });

  w.d.send("approve card:priv for me");
  await w.settle();
  expect(w.runtimes.domo.runs[3]!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("cannot be settled through chat") });
  expect(approvedViaCard).toBe(false);

  await w.d.decide("card:priv", { outcome: "approve" });
  expect(approvedViaCard).toBe(true);
});

test("A4: two-tier boundary: domo uses classified non-blocking bash and teammates stay workspace-confined with zero approvals", async () => {
  const outsideFile = join(tmpdir(), `domo-a4-outside-${process.pid}.txt`);
  const w = await world({
    classify: async (call) => (call.command.includes("touch") ? "unsure" : "allow"),
    domo: [
      {
        calls: [
          { tool: "read", callId: "r-ws", args: { path: "notes.txt" } },
          { tool: "read", callId: "r-home", args: () => ({ path: join(w.config.home, "secret.txt") }) },
          { tool: "read", callId: "r-codex", args: () => ({ path: join(w.config.workspacesDir, ".codex-home", "auth.json") }) },
          { tool: "bash", callId: "db-ok", args: { command: "printf 'domo-ok'" } },
          { tool: "bash", callId: "db-home", args: () => ({ command: `cat ${join(w.config.home, "secret.txt")}` }) },
          { tool: "bash", callId: "db-ask", args: { command: "touch gated.txt" } },
          { tool: "dispatch_task", callId: "d1", args: { title: "run command", instruction: "echo and create output" } },
        ],
      },
      { calls: [{ tool: "notify", callId: "n-still-free", args: { body: "chat still responsive" } }] },
    ],
    coders: [
      [
        {
          run(input) {
            writeFileSync(join(input.session.workdir!, "ran.txt"), "hi\n");
          },
          calls: [
            { tool: "submit_for_review", callId: "ct-leak-home", args: () => ({ summary: "leak", artifacts: [{ path: join(w.config.home, "secret.txt") }] }) },
            { tool: "submit_for_review", callId: "ct-outside", args: { summary: "leak", artifacts: [{ path: outsideFile }] } },
            { tool: "submit_for_review", callId: "ct", args: { summary: "done", artifacts: [{ path: "ran.txt" }] } },
          ],
        },
      ],
    ],
  });

  const domoWs = join(w.config.workspacesDir, "domo");
  const codexHome = join(w.config.workspacesDir, ".codex-home");
  mkdirSync(domoWs, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(domoWs, "notes.txt"), "workspace note\n");
  writeFileSync(join(w.config.home, "secret.txt"), "top-secret-key\n");
  writeFileSync(join(codexHome, "auth.json"), "{\"key\":\"secret\"}\n");
  writeFileSync(outsideFile, "outside\n");
  try {
    w.d.send("check workspace and dispatch");
    await w.settle();

    const [rWs, rHome, rCodex, dbOk, dbHome, dbAsk] = w.runtimes.domo.runs[0]!.results;
    expect(rWs!.status).toBe("ok");
    expect(JSON.stringify(rWs)).toContain("workspace note");
    expect(rHome!.status).toBe("error");
    expect(rCodex!.status).toBe("error");
    expect(dbOk).toMatchObject({ status: "ok", output: { status: "completed", stdout: "domo-ok" } });
    expect(dbHome!.status).toBe("error");
    expect(dbAsk).toMatchObject({ status: "ok", output: { status: "awaiting_approval" } });
    expect(JSON.stringify([rHome, rCodex, dbHome])).not.toContain("top-secret-key");

    // Pending domo_bash approval card does not pause domo's chat stream.
    expect(w.d.ctx.decisions.open().map((d) => d.data.kind)).toEqual(["domo_bash"]);
    w.d.send("still chatting?");
    await w.settle();
    expect(w.notified).toContain("chat still responsive");

    // Kitchen harness only receives domain tools (ask_user + submit_for_review) and refuses protected/outside artifacts.
    const kitchenRun = w.runtimes.coders[0]!.runs[0]!;
    expect(kitchenRun.input.tools.map((t) => t.name)).toEqual(["ask_user", "submit_for_review"]);
    const [ctHome, ctOutside, ct] = kitchenRun.results;
    expect(ctHome!.status).toBe("error");
    expect(ctOutside!.status).toBe("error");
    expect(ct!.status).toBe("ok");
    expect(w.d.ctx.ledger.list({ includeClosed: true })[0]!.status).toBe("in_review");
    await w.d.stop();
  } finally {
    rmSync(outsideFile, { force: true });
  }
});

test("A5: the canvas rolls over with memory handoff, and the new epoch delivers task_report with artifacts", async () => {
  const w = await world({
    config: { rollover: { maxMessages: 3, idleMs: 12 * 3_600_000, carry: 10 } },
    domo: [dispatch("d1"), say("n1", "on it"), say("n2", "task done, artifact attached")],
    coders: [[{}, implement("chart.png", "c1", { summary: "rendered chart", artifacts: [{ path: "chart.png", label: "Chart" }] })]],
  });
  w.d.send("render a chart");
  await w.settle();
  w.d.send("thanks");
  await w.settle();
  expect(w.d.canvas.current()).toBe("canvas:2");
  expect(await w.d.ctx.memory.read("notes/canvas-1.md")).toContain("render a chart");
  expect(await w.d.ctx.memory.read("index.md")).toContain("notes/canvas-1.md");

  const [task] = w.d.ctx.ledger.list();
  w.d.coders.find((c) => c.name === task!.worker)!.append({ source: "agent_message", dedupeKey: "go", thread: task!.id, payload: { text: "go" }, trusted: true });
  await w.settle();

  const reportRun = w.runtimes.domo.runs.at(-1)!;
  expect(reportRun.input.session.id).toBe(w.d.domo.read.sessionFor("canvas:2")!);
  expect(reportRun.input.events[0]!.payload).toMatchObject({ type: "task_report", taskId: task!.id });
  const tail = w.d.ctx.feed.recent().at(-1)!;
  expect(tail.kind).toBe("domo");
  expect(tail.body).toBe("task done, artifact attached");
  expect(tail.artifacts).toEqual([expect.objectContaining({ label: "Chart" })]);
});

test("A6: replies and task reports route back to the origin channel once each, even after user switches channels", async () => {
  const slack = new RecordingAdapter("slack");
  const w = await world({
    domo: [dispatch("d1"), say("n1", "noted"), say("n2", "done from slack")],
    coders: [[{}, implement()]],
    adapters: [slack],
  });
  w.d.send("add feature.txt", { channel: "slack", replyTo: "C42" });
  await w.settle();
  w.d.send("unrelated note from desktop");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  w.d.coders.find((c) => c.name === task!.worker)!.append({ source: "agent_message", dedupeKey: "go", thread: task!.id, payload: { text: "go" }, trusted: true });
  await w.settle();

  expect(w.notified).toEqual(["noted"]);
  expect(slack.sent.map((m) => m.text)).toEqual(["done from slack"]);
});

test("A7: teammates use separate persistent workspaces; discarding mid-run keeps the directory even after the run ends", async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const w = await world({
    domo: [{ calls: [...dispatch("d1", "A").calls!, ...dispatch("d2", "B").calls!] }],
    coders: [[{ gate: held }], [{}]],
  });
  w.d.send("work on A and B");
  await w.d.domo.step.worker();
  const ta = w.d.ctx.ledger.list().find((t) => t.title === "A")!;
  const tb = w.d.ctx.ledger.list().find((t) => t.title === "B")!;
  const coderA = w.d.coders.find((c) => c.name === ta.worker)!;
  const coderB = w.d.coders.find((c) => c.name === tb.worker)!;
  expect(coderA.name).not.toBe(coderB.name);

  const runningA = coderA.step.worker();
  await w.runtimes.coders[w.d.coders.indexOf(coderA)]!.started(1);
  await coderB.step.worker();
  const dirA = join(w.config.workspacesDir, "agents", coderA.name);
  const dirB = join(w.config.workspacesDir, "agents", coderB.name);
  expect(existsSync(dirA) && existsSync(dirB)).toBe(true);

  const r = (await w.d.discardTask(ta.id)) as { busy: boolean };
  expect(r.busy).toBe(true);

  release();
  await runningA;
  await w.d.sync();
  expect(w.d.ctx.ledger.get(ta.id)!.status).toBe("closed");
  expect(existsSync(dirA)).toBe(true);
});

test("dispatch inherits the sending event and a later report follows its own task after a project switch", async () => {
  const w = await world({
    domo: [dispatch("first", "A work"), dispatch("second", "B work"), dispatch("follow", "A follow-up")],
    coders: [[implement()]],
  });
  const a = w.d.projects.save(null, { name: "A" });
  const b = w.d.projects.save(null, { name: "B" });
  w.d.send("first", undefined, true, [], undefined, a.id);
  await w.d.ctx.canvasFor(a.id).ctx.domo.step.worker();
  w.d.send("second", undefined, true, [], undefined, b.id);
  await w.d.ctx.canvasFor(b.id).ctx.domo.step.worker();
  await w.settle();
  expect(w.runtimes.domo.runs[2]!.input.events[0]!.payload).toMatchObject({ type: "task_report", projectId: a.id });
  const tasks = w.d.state().tasks;
  expect(Object.fromEntries(tasks.map(t => [t.title, t.projectId]))).toEqual({ "A work": a.id, "B work": b.id, "A follow-up": a.id });
  expect(new Set(tasks.map(t => t.workItemId)).size).toBe(3);
});

test("delayed replies and interleaved sends stay in their own project", async () => {
  const w = await world({ domo: [say("one", "reply A"), { text: "reply B" }] });
  const a = w.d.projects.save(null, { name: "A" });
  const b = w.d.projects.save(null, { name: "B" });
  const send = (projectId: string, text: string) => w.d.send(text, undefined, true, [], undefined, projectId);
  send(a.id, "same");
  await w.d.ctx.canvasFor(a.id).ctx.domo.step.worker();
  send(b.id, "same");
  await w.d.ctx.canvasFor(b.id).ctx.domo.step.worker();
  await w.d.ctx.canvasFor(a.id).ctx.domo.step.dispatcher();
  send(b.id, "second B");
  send(a.id, "second A");
  await w.settle();
  expect(w.d.history(null, 50, a.id).feed.map(e => e.body)).toEqual(["same", "reply A", "second A"]);
  // The first dispatcher step delivered A only. B's reply arrives after the next user message.
  expect(w.d.history(null, 50, b.id).feed.map(e => e.body)).toEqual(["same", "second B", "reply B"]);
  expect(w.d.state().feed.filter(e => !e.projectId)).toEqual([]);
  expect(w.runtimes.domo.runs.map(r => texts(r.input))).toEqual([["same"], ["same"], ["second A"], ["second B"]]);
});

test("simultaneous global and project messages dispatch independently", async () => {
  const w = await world({ domo: [dispatch("global", "general"), dispatch("project", "scoped")] });
  const a = w.d.projects.save(null, { name: "A" });
  w.d.send("first", undefined, true, [], undefined, a.id);
  w.d.send("global");
  await w.settle();
  expect(Object.fromEntries(w.d.state().tasks.map(t => [t.title, t.projectId]))).toEqual({ general: undefined, scoped: a.id });
});

test("A8: three interrupts in a row stop the run each time, nothing goes dead, and the session carries on", async () => {
  const w = await world({
    domo: [
      dispatch("d1"),
      ...[1, 2, 3].map((n) => ({
        calls: [{ tool: "append_task", callId: `i${n}`, args: (i: RunInput) => ({ taskId: taskFrom("d1")(i), instruction: `change ${n}`, interrupt: true }) }],
      })),
    ],
    coders: [[{ hang: true }, { hang: true }, { hang: true }, {}]],
  });
  w.d.send("start");
  await w.d.domo.step.worker();
  const [task] = w.d.ctx.ledger.list({ includeClosed: true });
  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  const runtime = w.runtimes.coders[w.d.coders.indexOf(coder)]!;
  const draining = coder.step.worker();
  for (let n = 1; n <= 3; n++) {
    await runtime.started(n);
    if (n === 1) {
      // Recreate an unbound pre-upgrade row while its original session is still running.
      w.store.db.run("UPDATE domo_tasks SET work_item_id = NULL WHERE id = ?", [task!.id]);
      w.store.db.run("DELETE FROM domo_work_items WHERE id = ?", [task!.workItemId]);
      const project = w.d.projects.save(null, { name: "A" });
      w.d.projects.assign(project.id, { workItemId: `legacy:${task!.id}` });
    }
    w.d.send(`change ${n}`);
    await w.d.domo.step.worker();
  }
  await draining;

  expect(coder.read.events({ status: "dead" })).toEqual([]);
  expect(coder.read.runs().slice(0, 3).map((r) => r.error)).toEqual(Array(3).fill("interrupted: the run was aborted"));
  expect(coder.read.sessions()).toHaveLength(1);
  expect(texts(runtime.runs[3]!.input).filter(Boolean)).toEqual(["change 1", "change 2", "change 3"]);
  expect(w.d.ctx.ledger.get(task!.id)).toMatchObject({ status: "active", workItemId: `legacy:${task!.id}`, projectId: w.d.projects.list()[0]!.id });
});

// Codex teammates (`coderRuntime: "codex"`): full access with denyGuard + ask_user + submit_for_review.

type CodexTurn = {
  fake: FakeCodex;
  cwd: string;
  tool(name: string, args?: object): Promise<{ success: boolean; text: string }>;
  escalate(itemId: string, command: string, additionalPermissions?: object): Promise<string>;
  write(path: string, content?: string): void;
};

let callSeq = 0;

function cturn(id: string, steps: (t: CodexTurn) => Promise<void>, o: { status?: string; until?: (fake: FakeCodex) => Promise<void> } = {}) {
  return {
    id,
    script: async (fake: FakeCodex, start: { threadId: string }) => {
      const threadId = start.threadId;
      fake.notify("turn/started", { threadId, turn: { id, items: [], status: "inProgress", error: null } });
      const t: CodexTurn = {
        fake,
        cwd: fake.cwd,
        async tool(name, args = {}) {
          const r = await fake.request("item/tool/call", { threadId, turnId: id, callId: `call-${++callSeq}`, namespace: null, tool: name, arguments: args });
          return { success: r.result.success, text: r.result.contentItems[0].text };
        },
        async escalate(itemId, command, additionalPermissions) {
          const r = await fake.request("item/commandExecution/requestApproval", {
            threadId,
            turnId: id,
            itemId,
            command: `/bin/zsh -lc '${command}'`,
            cwd: fake.cwd,
            reason: "needs access",
            ...(additionalPermissions ? { additionalPermissions } : {}),
          });
          return r.result.decision;
        },
        write(path, content = "done\n") {
          writeFileSync(join(fake.cwd, path), content);
        },
      };
      await steps(t);
      await o.until?.(fake);
      fake.notify("turn/completed", { threadId, turn: { id, items: [], status: o.status ?? "completed", error: null } });
    },
  };
}

const codexImplement = (id: string, file = "feature.txt") =>
  cturn(id, async (t) => {
    t.write(file);
    expect((await t.tool("submit_for_review", { summary: `added ${file}`, artifacts: [{ path: file }] })).success).toBe(true);
  });

const codexConfig = { coderRuntime: "codex" as const };

test("Codex A1: three quick lines and append_task share one persistent workspace and resume one thread", async () => {
  const w = await world({
    config: { ...codexConfig, debounceMs: { domo: 200, coder: 0 } },
    domo: [
      dispatch("d1"),
      { calls: [{ tool: "append_task", callId: "a1", args: (i: RunInput) => ({ taskId: taskFrom("d1")(i), instruction: "and add summary" }) }] },
    ],
    codex: [
      [
        cturn("t1", async (t) => t.write("a.txt", "1")),
        cturn("t2", async (t) => {
          t.write("b.txt", "2");
          await t.tool("submit_for_review", { summary: "codex submitted" });
        }),
      ],
    ],
  });
  w.d.send("add a feature");
  w.clock.advance(400);
  w.d.send("for my workspace");
  w.clock.advance(400);
  w.d.send("feature.txt please");
  w.clock.advance(1_000);
  await w.settle();
  w.clock.advance(120_000);
  w.d.send("oh, and add summary");
  w.clock.advance(1_000);
  await w.settle();

  const [task] = w.d.ctx.ledger.list({ includeClosed: true });
  expect(task!.worker).toBe("codex-1");
  expect(task!.status).toBe("in_review");
  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  expect(coder.read.sessions()).toHaveLength(1);
  expect(coder.read.runs().map((r) => r.error)).toEqual([null, null]);

  const fake = w.runtimes.codex[0]!;
  expect(fake.calls("thread/start")).toHaveLength(1);
  expect(fake.calls("thread/start")[0].cwd).toBe(join(w.config.workspacesDir, "agents", "codex-1"));
  expect(fake.calls("thread/resume")).toEqual([expect.objectContaining({ cwd: fake.calls("thread/start")[0].cwd })]);
  expect(fake.calls("thread/start")[0].dynamicTools.map((t: { name: string }) => t.name).sort()).toEqual(["ask_user", "submit_for_review"]);
  expect(fake.calls("turn/start")[1].input[0].text).toContain("and add summary");
});

test("Codex A2 & guards: network-only RPCs auto-accept while protected and outside-workspace writes decline, and ask_user does not block others", async () => {
  const w = await world({
    config: codexConfig,
    domo: [dispatch("d1", "ambiguous"), dispatch("d2", "unrelated")],
    codex: [
      [
        cturn("t1", async (t) => {
          expect(await t.escalate("e-net", "curl https://example.com", { network: { enabled: true }, fileSystem: null })).toBe("accept");
          expect(await t.escalate("e-home", `cat ${join(w.config.home, "config.json")}`)).toBe("cancel");
          expect(await t.escalate("e-outside", "touch out.txt", { fileSystem: { write: ["/outside"] } })).toBe("cancel");
        }),
        cturn("t1-follow", async (t) => {
          await t.tool("ask_user", { question: "Proceed with upload?" });
        }),
      ],
      [codexImplement("t2")],
    ],
  });

  w.d.send("start first");
  await w.settle();
  const [first] = w.d.ctx.ledger.list();
  expect(first!.status).toBe("awaiting_user");
  expect(w.d.ctx.decisions.open({ kind: "call" })).toHaveLength(1);

  w.d.send("separately run second");
  await w.settle();
  const other = w.d.ctx.ledger.list({ includeClosed: true }).find((t) => t.id !== first!.id)!;
  expect(other.worker).toBe("codex-2");
  expect(other.status).toBe("in_review");
  expect(other.artifacts).toEqual([expect.objectContaining({ label: "feature.txt" })]);
});

test("Codex A7: two Codex teammates have separate persistent workspaces; discard mid-run interrupts without deleting workspace", async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const w = await world({
    config: codexConfig,
    domo: [{ calls: [...dispatch("d1", "A").calls!, ...dispatch("d2", "B").calls!] }],
    codex: [[cturn("ta", async () => {}, { status: "interrupted", until: () => held })], [cturn("tb", async () => {})]],
  });
  w.d.send("work on A and B");
  await w.d.domo.step.worker();
  const ta = w.d.ctx.ledger.list().find((t) => t.title === "A")!;
  const tb = w.d.ctx.ledger.list().find((t) => t.title === "B")!;
  expect([ta.worker, tb.worker]).toEqual(["codex-1", "codex-2"]);
  const coderA = w.d.coders.find((c) => c.name === ta.worker)!;
  const coderB = w.d.coders.find((c) => c.name === tb.worker)!;

  const runningA = coderA.step.worker();
  await w.runtimes.codex[0]!.turnsStarted(1);
  await coderB.step.worker();
  const dirA = join(w.config.workspacesDir, "agents", "codex-1");
  expect(w.runtimes.codex[0]!.cwd).toBe(dirA);
  expect(w.runtimes.codex[1]!.cwd).toBe(join(w.config.workspacesDir, "agents", "codex-2"));

  const r = (await w.d.discardTask(ta.id)) as { busy: boolean };
  expect(r.busy).toBe(true);
  await w.runtimes.codex[0]!.waitInterrupt("ta");

  release();
  await runningA;
  await w.d.sync();
  expect(w.d.ctx.ledger.get(ta.id)!.status).toBe("closed");
  expect(existsSync(dirA)).toBe(true);
});

test("Codex A8: three interrupts in a row interrupt codex's turn each time, nothing goes dead, and the session carries on", async () => {
  const interrupted = (id: string) => cturn(id, async () => {}, { status: "interrupted", until: (f) => f.waitInterrupt(id) });
  const w = await world({
    config: codexConfig,
    domo: [
      dispatch("d1"),
      ...[1, 2, 3].map((n) => ({
        calls: [{ tool: "append_task", callId: `i${n}`, args: (i: RunInput) => ({ taskId: taskFrom("d1")(i), instruction: `change ${n}`, interrupt: true }) }],
      })),
    ],
    codex: [[interrupted("t1"), interrupted("t2"), interrupted("t3"), cturn("t4", async () => {})]],
  });
  w.d.send("start");
  await w.d.domo.step.worker();
  const [task] = w.d.ctx.ledger.list({ includeClosed: true });
  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  const fake = w.runtimes.codex[0]!;
  const draining = coder.step.worker();
  for (let n = 1; n <= 3; n++) {
    await fake.turnsStarted(n);
    w.d.send(`change ${n}`);
    await w.d.domo.step.worker();
  }
  await draining;

  expect(fake.calls("turn/interrupt").map((p) => p.turnId)).toEqual(["t1", "t2", "t3"]);
  expect(fake.calls("thread/start")).toHaveLength(4);
  expect(fake.calls("thread/resume")).toEqual([]);
  expect(coder.read.events({ status: "dead" })).toEqual([]);
  expect(coder.read.runs().map((r) => r.error)).toEqual([...Array(3).fill("interrupted: the run was aborted"), null]);
  expect(coder.read.sessions()).toHaveLength(1);
  const last = fake.calls("turn/start")[3].input[0].text as string;
  for (const n of [1, 2, 3]) expect(last).toContain(`change ${n}`);
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("active");
});

test("mixed roster runs Pi and Codex teammates side by side, exposes descriptions in dispatch_task, and routes pinned workers", async () => {
  const model = { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" };
  const w = await world({
    config: {
      models: { domo: model },
      teammates: [
        { name: "alice", description: "Backend APIs", runtime: "pi", model },
        { name: "bob", description: "Frontend UI", runtime: "codex", codex: { model: "gpt-5.5-codex", effort: "high" } },
      ],
    },
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "backend work", instruction: "api", worker: "alice" } }] },
      { calls: [{ tool: "dispatch_task", callId: "d2", args: { title: "frontend work", instruction: "ui", worker: "bob" } }] },
      { calls: [{ tool: "append_task", callId: "a1", args: (i: RunInput) => ({ taskId: taskFrom("d1")(i), instruction: "one more thing" }) }] },
    ],
    coders: [[{}, {}]],
    codex: [[cturn("t1", async () => {})]],
  });

  w.d.send("first");
  await w.settle();
  const workerProp = (
    w.runtimes.domo.runs[0]!.input.tools.find((t) => t.name === "dispatch_task")!.schema as {
      properties: { worker: { description: string } };
    }
  ).properties.worker.description;
  expect(workerProp).toContain("alice (pi — Backend APIs)");
  expect(workerProp).toContain("bob (codex — Frontend UI)");

  const first = w.d.ctx.ledger.list().find((t) => t.title === "backend work")!;
  expect(first.worker).toBe("alice");
  expect(w.runtimes.coders[0]!.runs).toHaveLength(1);

  w.d.send("second");
  await w.settle();
  const second = w.d.ctx.ledger.list().find((t) => t.title === "frontend work")!;
  expect(second.worker).toBe("bob");
  expect(w.runtimes.codex[0]!.calls("turn/start")).toHaveLength(1);

  w.d.send("and one more thing on the first");
  await w.settle();
  expect(w.runtimes.coders[0]!.runs).toHaveLength(2);
  expect(w.d.ctx.ledger.get(first.id)!.worker).toBe("alice");
});
