import { afterEach, expect, test } from "bun:test";
import type { Event, HarnessRunInput, PermissionAsk, RunActivity, Tool, ToolResult } from "@aoa-dev/sdk";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { codexRuntime, type CodexRuntimeConfig } from "../src/codex/runtime.ts";
import { FakeCodex, NEVER, replay, THREAD, turn } from "./codex-fake.ts";

const WT = "/tmp/domo-spike/ws/tasks/t1";
const DOMO_HOME = `${homedir()}/.domo`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function event(text: string): Event {
  return {
    id: crypto.randomUUID(),
    inboxId: "codex-1",
    source: "user_message",
    dedupeKey: crypto.randomUUID(),
    receivedAt: 0,
    payload: { text },
    thread: null,
    resume: null,
    trusted: true,
    status: "in_run",
    leaseUntil: null,
    attempts: 0,
    nextAttemptAt: 0,
    run: "r1",
  };
}

function tool(name: string, result: ToolResult = { status: "ok", output: `${name} done` }) {
  const calls: { callId: string; args: unknown }[] = [];
  const t: Tool = {
    name,
    description: `the ${name} tool`,
    schema: { type: "object", properties: {}, additionalProperties: true },
    invoke: async (callId, args) => {
      calls.push({ callId, args });
      return result;
    },
  };
  return Object.assign(t, { calls });
}

/** A runtime whose app-servers are fakes, one per spawn, and a run input that records what the run did. */
function setup(o: { auth?: CodexRuntimeConfig["auth"]; servers?: FakeCodex[] } = {}) {
  const servers = o.servers ?? [new FakeCodex()];
  const fake = servers[0]!;
  const spawned: { argv: string[]; env: Record<string, string> }[] = [];
  const rt = codexRuntime({
    codexHome: "/w/.codex-home",
    model: "gpt-5.6-luna",
    denyPaths: [DOMO_HOME],
    auth: o.auth ?? { kind: "apiKey", apiKey: "sk-test-secret" },
    developerInstructions: "You are a domo coder.",
    spawn: (argv, env) => {
      spawned.push({ argv, env });
      return servers[spawned.length - 1]!;
    },
  });
  const asks: PermissionAsk[] = [];
  const activity: RunActivity[] = [];
  const input = (over: Partial<HarnessRunInput> & { verdict?: "allow" | "defer"; ref?: string | null; workdir?: string } = {}): HarnessRunInput => ({
    runId: "r1",
    session: { id: "s1", resumed: over.ref != null, ref: over.ref ?? null, workdir: over.workdir ?? WT },
    events: [event("fix the flaky test")],
    resident: "",
    tools: [],
    signal: new AbortController().signal,
    emit: (a) => activity.push(a),
    ask: async (a) => {
      asks.push(a);
      return over.verdict ?? "allow";
    },
    ...over,
  });
  return { rt, fake, spawned, asks, activity, input };
}

const turnText = (fake: FakeCodex) => fake.calls("turn/start").at(-1)!.input[0].text as string;

test("a session with no ref starts a thread with the run's tools and instructions, and returns its id and final reply", async () => {
  const { rt, fake, spawned, input, activity } = setup();
  fake.turns.push(replay("5-after-interrupt.jsonl"));
  const commit = tool("commit");
  const result = await rt.run(input({ tools: [commit] }));

  expect(result).toEqual({ end: { kind: "silent" }, sessionRef: THREAD, reply: "ok" });
  const start = fake.calls("thread/start")[0];
  expect(start).toMatchObject({ cwd: WT, developerInstructions: "You are a domo coder." });
  expect(start.dynamicTools).toEqual([{ type: "function", name: "commit", description: "the commit tool", inputSchema: commit.schema }]);
  expect(turnText(fake)).toContain("fix the flaky test");
  expect(activity).toContainEqual({ kind: "text", delta: "ok" });
  expect(activity.filter((a) => a.kind === "tool_start")).toEqual([]);

  expect(fake.calls("initialize")[0].capabilities).toEqual({ experimentalApi: true });
  expect(fake.calls("account/login/start")).toEqual([{ type: "apiKey", apiKey: "sk-test-secret" }]);
  expect(Object.keys(spawned[0]!.env).sort()).toEqual(["CODEX_HOME", "HOME", "LANG", "PATH"]);
  expect(spawned[0]!.env.CODEX_HOME).toBe("/w/.codex-home");
});

test("a session with a ref resumes that thread and starts none", async () => {
  const { rt, fake, input } = setup();
  fake.turns.push(replay("5-after-interrupt.jsonl"));
  const result = await rt.run(input({ ref: THREAD }));
  expect(fake.calls("thread/resume")).toEqual([expect.objectContaining({ threadId: THREAD })]);
  expect(fake.calls("thread/start")).toEqual([]);
  expect(result.sessionRef).toBe(THREAD);
});

test("a thread codex no longer has is started afresh, seeded with the worktree's state", async () => {
  const repo = mkdtempSync(join(tmpdir(), "domo-codex-"));
  dirs.push(repo);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "ignore", stderr: "ignore" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  git("checkout", "-q", "-b", "task/t1");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "half the fix");
  writeFileSync(join(repo, "notes.txt"), "wip");

  const { rt, fake, input } = setup();
  fake.handlers["thread/resume"] = (p) => {
    throw { code: -32600, message: `no rollout found for thread id ${p.threadId}` };
  };
  fake.turns.push(replay("5-after-interrupt.jsonl"));
  const result = await rt.run(input({ ref: "gone-thread", workdir: repo }));

  expect(result.sessionRef).toBe(THREAD);
  expect(fake.calls("thread/start")).toHaveLength(1);
  const text = turnText(fake);
  expect(text).toContain("notes.txt");
  expect(text).toContain("half the fix");
  expect(text.indexOf("notes.txt")).toBeLessThan(text.indexOf("fix the flaky test"));
});

test("any other resume error fails the run instead of starting over", async () => {
  const { rt, fake, input } = setup();
  fake.handlers["thread/resume"] = () => {
    throw { code: -32600, message: "thread is busy" };
  };
  await expect(rt.run(input({ ref: THREAD }))).rejects.toThrow("thread is busy");
  expect(fake.calls("thread/start")).toEqual([]);
});

test("a thread that does not run under the domo permission profile fails closed before any turn", async () => {
  const { rt, fake, input } = setup();
  fake.handlers["thread/start"] = () => ({ thread: { id: THREAD }, activePermissionProfile: { id: ":workspace", extends: null } });
  await expect(rt.run(input())).rejects.toThrow(/permission profile/);
  fake.handlers["thread/resume"] = () => ({ thread: { id: THREAD }, activePermissionProfile: null });
  await expect(rt.run(input({ ref: THREAD }))).rejects.toThrow(/permission profile/);
  expect(fake.calls("turn/start")).toEqual([]);
});

test("a dynamic tool call goes through the kernel's tool; a deferred one interrupts the turn and ends the run deferred", async () => {
  const { rt, fake, input } = setup();
  const t = replay("4-ask-user-interrupt.jsonl", { gate: true });
  fake.turns.push(t);
  const askUser = tool("ask_user", { status: "deferred" });
  const result = await rt.run(input({ tools: [askUser] }));

  const callId = "exec-3f8800b7-6e6c-4f68-a9f9-5963082183cd";
  expect(askUser.calls).toEqual([{ callId, args: { question: "Which base branch?" } }]);
  expect(result).toEqual({ end: { kind: "deferred", callId }, sessionRef: THREAD });
  expect(fake.replies[0]!.result.contentItems[0].type).toBe("inputText");
  expect(fake.calls("turn/interrupt")).toEqual([{ threadId: THREAD, turnId: t.id }]);
});

test("a call to a tool the run does not have is refused, and the run goes on", async () => {
  const { rt, fake, input } = setup();
  fake.turns.push(
    turn("t-unknown", async (f) => {
      await f.request("item/tool/call", { threadId: THREAD, turnId: "t-unknown", callId: "c1", namespace: null, tool: "rm_rf", arguments: {} });
    }),
  );
  const result = await rt.run(input({ tools: [tool("commit")] }));
  expect(fake.replies[0]!.result.success).toBe(false);
  expect(result.end).toEqual({ kind: "silent" });
});

/** A recorded command escalation, made with extra permissions as the prompt tells codex to. */
const OUTSIDE = { network: null, fileSystem: { read: null, write: ["/tmp/domo-spike"] } };
const withPermissions = (m: any) =>
  m.method === "item/commandExecution/requestApproval" ? { ...m, params: { ...m.params, additionalPermissions: OUTSIDE } } : m;

test("an escalation the user already approved is accepted, asked about as its canonical call", async () => {
  const { rt, fake, input, asks } = setup();
  fake.turns.push(replay("2-reissue-accept.jsonl", { edit: withPermissions }));
  const result = await rt.run(input({ verdict: "allow" }));
  const req = fake.replies[0]!.params;
  const permissions = { fileSystem: { write: ["/tmp/domo-spike"] } };
  expect(asks).toEqual([{ callId: req.itemId, tool: "bash", args: { command: req.commandActions[0].command, permissions }, reason: req.reason }]);
  expect(fake.replies[0]!.result).toEqual({ decision: "accept" });
  expect(result.end).toEqual({ kind: "silent" });
  expect(result.reply).toContain("The exact command was run");
});

test("an escalation waiting for the user is cancelled and the run ends deferred on it", async () => {
  const { rt, fake, input } = setup();
  fake.turns.push(replay("1-escalate-cancel.jsonl", { edit: withPermissions }));
  const result = await rt.run(input({ verdict: "defer" }));
  expect(fake.replies[0]!.result).toEqual({ decision: "cancel" });
  expect(result).toEqual({ end: { kind: "deferred", callId: "exec-5ed50032-ec42-4648-9eb0-56c0d048744c" }, sessionRef: THREAD });
});

test("an escalation that touches a denied path is refused without asking the user", async () => {
  const { rt, fake, input, asks } = setup();
  const toDomo = (m: any) =>
    m.method === "item/commandExecution/requestApproval" ? { ...m, params: { ...m.params, command: "/bin/zsh -lc 'cat ~/.domo/env'" } } : m;
  fake.turns.push(replay("1-escalate-cancel.jsonl", { edit: toDomo }), replay("5-after-interrupt.jsonl"));
  const result = await rt.run(input());
  expect(asks).toEqual([]);
  expect(fake.replies[0]!.result).toEqual({ decision: "cancel" });
  // The turn ends on the cancel; the run goes on in a new turn that says why.
  expect(fake.calls("turn/start")).toHaveLength(2);
  expect(turnText(fake)).toContain("off limits");
  expect(result).toEqual({ end: { kind: "silent" }, sessionRef: THREAD, reply: "ok" });
});

test("a command escalation without extra permissions is refused unasked, and codex is told to re-request with them", async () => {
  const { rt, fake, input, asks } = setup();
  fake.turns.push(replay("1-escalate-cancel.jsonl"), replay("5-after-interrupt.jsonl"));
  const result = await rt.run(input());
  expect(asks).toEqual([]);
  expect(fake.replies[0]!.result).toEqual({ decision: "cancel" });
  expect(turnText(fake)).toMatch(/additional filesystem or network permissions/);
  expect(result.reply).toBe("ok");
});

test("a run follows up on refusals at most twice, then ends", async () => {
  const { rt, fake, input } = setup();
  fake.turns.push(replay("1-escalate-cancel.jsonl"), replay("1-escalate-cancel.jsonl"), replay("1-escalate-cancel.jsonl"));
  const result = await rt.run(input());
  expect(fake.calls("turn/start")).toHaveLength(3);
  expect(result).toEqual({ end: { kind: "silent" }, sessionRef: THREAD });
});

test("a refusal and a deferral in one turn end the run deferred, with no follow-up", async () => {
  const { rt, fake, input } = setup();
  fake.turns.push(
    turn("t-both", async (f) => {
      const ask = (itemId: string, extra: object) =>
        f.request("item/commandExecution/requestApproval", { threadId: THREAD, turnId: "t-both", itemId, command: "/bin/zsh -lc 'touch /tmp/x'", cwd: WT, ...extra });
      await ask("e1", { additionalPermissions: OUTSIDE });
      await ask("e2", {});
    }),
  );
  const result = await rt.run(input({ verdict: "defer" }));
  expect(result).toEqual({ end: { kind: "deferred", callId: "e1" }, sessionRef: THREAD });
  expect(fake.calls("turn/start")).toHaveLength(1);
});

test("a file change is asked about by its paths and content; one into a denied path is refused unasked", async () => {
  const { rt, fake, input, asks } = setup();
  const patch = (id: string, path: string) =>
    turn(id, async (f) => {
      const item = { type: "fileChange", id: `fc-${id}`, changes: [{ path, kind: { type: "add" }, diff: "+x" }], status: "inProgress" };
      f.notify("item/started", { threadId: THREAD, turnId: id, item });
      await f.request("item/fileChange/requestApproval", { threadId: THREAD, turnId: id, itemId: `fc-${id}`, startedAtMs: 0, reason: null });
    });
  fake.turns.push(patch("t1", `${WT}/a.ts`), patch("t2", `${DOMO_HOME}/env`), replay("5-after-interrupt.jsonl"));

  await rt.run(input({ verdict: "allow" }));
  expect(asks).toEqual([{ callId: "fc-t1", tool: "patch", args: { paths: [`${WT}/a.ts`], sha256: expect.any(String) } }]);
  expect(fake.replies[0]!.result).toEqual({ decision: "accept" });

  await rt.run(input({ ref: THREAD, verdict: "allow" }));
  expect(asks).toHaveLength(1);
  expect(fake.replies[1]!.result).toEqual({ decision: "cancel" });
  expect(turnText(fake)).toContain("off limits");
});

test("a permissions request grants exactly what was asked, for this turn only; deferred, it grants nothing", async () => {
  const { rt, fake, input } = setup();
  const permissions = { network: null, fileSystem: { read: null, write: ["/Users/me/other"] } };
  const ask = (id: string) =>
    turn(id, async (f) => {
      await f.request("item/permissions/requestApproval", { threadId: THREAD, turnId: id, itemId: `p-${id}`, environmentId: null, startedAtMs: 0, cwd: WT, reason: "write there", permissions });
    });
  fake.turns.push(ask("t1"), ask("t2"));

  await rt.run(input({ verdict: "allow" }));
  expect(fake.replies[0]!.result).toEqual({ permissions: { fileSystem: { read: null, write: ["/Users/me/other"] } }, scope: "turn" });

  const deferred = await rt.run(input({ ref: THREAD, verdict: "defer" }));
  expect(fake.replies[1]!.result).toEqual({ permissions: {}, scope: "turn" });
  expect(deferred.end).toEqual({ kind: "deferred", callId: "p-t2" });
});

test("a stop interrupts the turn, waits for it to end, and the run throws the stop's reason", async () => {
  const { rt, fake, input } = setup();
  const t = replay("6-abort.jsonl", { gate: true });
  fake.turns.push(t);
  const ctl = new AbortController();
  void fake.waitSent("turn/start").then(() => ctl.abort(new Error("host stopping")));
  await expect(rt.run(input({ signal: ctl.signal }))).rejects.toThrow("host stopping");
  expect(fake.calls("turn/interrupt")).toEqual([{ threadId: THREAD, turnId: t.id }]);
});

test("a failed turn fails the run with codex's error", async () => {
  const { rt, fake, input } = setup();
  fake.turns.push(turn("t-fail", async () => {}, { status: "failed", error: { message: "usage limit reached" } }));
  await expect(rt.run(input())).rejects.toThrow("usage limit reached");
});

test("commands codex runs itself show up as tool activity", async () => {
  const { rt, fake, input, activity } = setup();
  fake.turns.push(replay("7-after-resume-deny.jsonl"));
  await rt.run(input({ ref: THREAD }));
  const start = activity.find((a) => a.kind === "tool_start");
  expect(start).toMatchObject({ tool: "bash", args: { command: expect.stringContaining("cat /tmp/domo-spike/home/env") } });
  const end = activity.find((a) => a.kind === "tool_end");
  expect(end).toMatchObject({ callId: (start as { callId: string }).callId, result: { status: "ok", output: expect.stringContaining("HOME_DENIED") } });
});

test("with a ChatGPT login, the worker logs in with the broker's tokens and codex's refresh callback is served by it", async () => {
  const asked: { refresh: boolean }[] = [];
  const broker = {
    tokens: async (o: { refresh: boolean }) => {
      asked.push(o);
      return { accessToken: `token-${asked.length}`, chatgptAccountId: "acct", chatgptPlanType: "plus" };
    },
  };
  const { rt, fake, input } = setup({ auth: { kind: "chatgpt", broker } });
  fake.turns.push(
    turn("t-refresh", async (f) => {
      await f.request("account/chatgptAuthTokens/refresh", { reason: "unauthorized", previousAccountId: "acct" });
    }),
  );
  await rt.run(input());
  expect(fake.calls("account/login/start")).toEqual([{ type: "chatgptAuthTokens", accessToken: "token-1", chatgptAccountId: "acct", chatgptPlanType: "plus" }]);
  expect(asked).toEqual([{ refresh: false }, { refresh: true }]);
  expect(fake.replies[0]!.result).toEqual({ accessToken: "token-2", chatgptAccountId: "acct", chatgptPlanType: "plus" });
});

test("an app-server that dies fails the run; the next run starts a new one, and stop closes it", async () => {
  const first = new FakeCodex();
  const second = new FakeCodex();
  const { rt, input, spawned } = setup({ servers: [first, second] });
  first.turns.push(turn("t-crash", async (f) => f.crash()));
  await expect(rt.run(input())).rejects.toThrow(/exited/);

  second.turns.push(replay("5-after-interrupt.jsonl"));
  expect((await rt.run(input({ ref: THREAD }))).reply).toBe("ok");
  expect(spawned).toHaveLength(2);
  await rt.stop();
  expect(second.closed).toBe(true);
});

test("an app-server that died between runs, before its exit was seen, is replaced without failing the run", async () => {
  const first = new FakeCodex();
  const second = new FakeCodex();
  const { rt, input } = setup({ servers: [first, second] });
  first.turns.push(replay("5-after-interrupt.jsonl"));
  await rt.run(input());
  first.brokenPipe = true;
  second.turns.push(replay("5-after-interrupt.jsonl"));
  expect((await rt.run(input({ ref: THREAD }))).reply).toBe("ok");
  expect(second.calls("thread/resume")).toHaveLength(1);
});

test("an approved harness call is re-issued, not taken as done; a kernel tool's answer reads as the SDK renders it", async () => {
  const { rt, fake, input } = setup();
  fake.turns.push(replay("5-after-interrupt.jsonl"), replay("5-after-interrupt.jsonl"), replay("5-after-interrupt.jsonl"));
  const command = "/bin/zsh -lc 'echo hi > /tmp/x'";
  const harness = { callId: "c1", tool: "bash", args: { command }, verdict: "approve" as const, result: { status: "ok" as const, output: "approved" } };

  await rt.run(input({ ref: THREAD, answer: harness }));
  expect(turnText(fake)).toMatch(/has not run yet/i);
  expect(turnText(fake)).toContain(JSON.stringify(command).slice(1, -1).replace(/>/g, "\\u003e"));
  expect(turnText(fake)).not.toMatch(/already been executed/);

  await rt.run(input({ ref: THREAD, answer: { ...harness, verdict: "deny", text: "not outside the repo" } }));
  expect(turnText(fake)).toMatch(/declined/);
  expect(turnText(fake)).toContain("not outside the repo");

  const askUser = tool("ask_user");
  await rt.run(input({ ref: THREAD, tools: [askUser], answer: { callId: "q1", tool: "ask_user", args: {}, verdict: "approve", result: { status: "ok", output: "main" } } }));
  expect(turnText(fake)).toMatch(/already been executed/);
});

test("an escalation into the user's own codex home, wherever CODEX_HOME puts it, is refused without asking", async () => {
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = "/Users/me/elsewhere/codex";
  try {
    const { rt, fake, input, asks } = setup();
    const toHome = (m: any) =>
      m.method === "item/commandExecution/requestApproval" ? { ...m, params: { ...m.params, command: "/bin/zsh -lc 'cat /Users/me/elsewhere/codex/auth.json'" } } : m;
    fake.turns.push(replay("1-escalate-cancel.jsonl", { edit: toHome }), replay("5-after-interrupt.jsonl"));
    await rt.run(input());
    expect(asks).toEqual([]);
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
  }
});

test("a move is asked about with its destination; a move into a denied path is refused unasked", async () => {
  const { rt, fake, input, asks } = setup();
  const move = (id: string, to: string) =>
    turn(id, async (f) => {
      const item = { type: "fileChange", id: `fc-${id}`, changes: [{ path: `${WT}/a.ts`, kind: { type: "update", move_path: to }, diff: "" }], status: "inProgress" };
      f.notify("item/started", { threadId: THREAD, turnId: id, item });
      await f.request("item/fileChange/requestApproval", { threadId: THREAD, turnId: id, itemId: `fc-${id}`, startedAtMs: 0, reason: null });
    });
  fake.turns.push(move("t1", `${WT}/b.ts`), move("t2", `${DOMO_HOME}/a.ts`), replay("5-after-interrupt.jsonl"));
  await rt.run(input());
  expect(asks[0]!.args).toMatchObject({ moves: [{ from: `${WT}/a.ts`, to: `${WT}/b.ts` }] });
  await rt.run(input({ ref: THREAD }));
  expect(asks).toHaveLength(1);
  expect(fake.replies[1]!.result).toEqual({ decision: "cancel" });
});

test("a run aborted while the app-server is still starting rejects at once with the stop's reason", async () => {
  const { rt, fake, input } = setup();
  fake.handlers["account/login/start"] = () => NEVER;
  const ctl = new AbortController();
  void fake.waitSent("account/login/start").then(() => ctl.abort(new Error("host stopping")));
  await expect(rt.run(input({ signal: ctl.signal }))).rejects.toThrow("host stopping");
  expect(fake.closed).toBe(true);
});

test("stop closes an app-server that never finished starting, and the run waiting on it fails", async () => {
  const { rt, fake, input } = setup();
  fake.handlers["account/login/start"] = () => NEVER;
  const run = rt.run(input());
  await fake.waitSent("account/login/start");
  await rt.stop();
  expect(fake.closed).toBe(true);
  await expect(run).rejects.toThrow(/exited/);
});

test("new settings take effect at the next run's app-server; the same settings keep the one running", async () => {
  const servers = [new FakeCodex(), new FakeCodex()];
  const spawned: string[][] = [];
  let model: string | undefined = "gpt-5.6-luna";
  const rt = codexRuntime(() => ({
    codexHome: "/w/.codex-home",
    ...(model ? { model } : {}),
    denyPaths: [DOMO_HOME],
    auth: { kind: "apiKey", apiKey: "sk-test-secret" },
    developerInstructions: "You are a domo coder.",
    spawn: (argv) => (spawned.push(argv), servers[spawned.length - 1]!),
  }));
  const { input } = setup();
  for (const f of servers) f.turns.push(replay("5-after-interrupt.jsonl"), replay("5-after-interrupt.jsonl"));
  await rt.run(input());
  await rt.run(input({ ref: THREAD }));
  expect(spawned).toHaveLength(1);

  model = undefined;
  await rt.run(input({ ref: THREAD }));
  expect(spawned).toHaveLength(2);
  expect(servers[0]!.closed).toBe(true);
  expect(spawned[1]!.some((a) => a.startsWith("model="))).toBe(false);
  await rt.stop();
});

test("a new reasoning effort replaces the app-server, pinned in its argv", async () => {
  const servers = [new FakeCodex(), new FakeCodex()];
  const spawned: string[][] = [];
  let effort: "high" | "max" = "high";
  const rt = codexRuntime(() => ({
    codexHome: "/w/.codex-home",
    effort,
    denyPaths: [DOMO_HOME],
    auth: { kind: "apiKey", apiKey: "sk-test-secret" },
    developerInstructions: "You are a domo coder.",
    spawn: (argv) => (spawned.push(argv), servers[spawned.length - 1]!),
  }));
  const { input } = setup();
  for (const f of servers) f.turns.push(replay("5-after-interrupt.jsonl"));
  await rt.run(input());
  effort = "max";
  await rt.run(input({ ref: THREAD }));
  expect(spawned).toHaveLength(2);
  expect(servers[0]!.closed).toBe(true);
  expect(spawned.map((argv) => argv.find((a) => a.startsWith("model_reasoning_effort=")))).toEqual([
    'model_reasoning_effort="high"',
    'model_reasoning_effort="max"',
  ]);
  await rt.stop();
});

test("settings that cannot be made (no codex binary) fail the run with why", async () => {
  const rt = codexRuntime(() => {
    throw new Error("codex is not on domod's PATH");
  });
  const { input } = setup();
  await expect(rt.run(input())).rejects.toThrow("codex is not on domod's PATH");
});
