import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Event, HarnessRunInput, RunActivity, Tool } from "@aoa-dev/sdk";
import { findPi, piRuntime, piStatus, probePi } from "../src/harnesses/pi/index.ts";
import { FakePi } from "./pi-fake.ts";

const dirs: string[] = [];
function tempDir(prefix: string) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function taskEvent(id: string, text: string): Event {
  return {
    id,
    inboxId: "coder-1",
    source: "agent_message",
    dedupeKey: `k:${id}`,
    receivedAt: 1_700_000_000_000,
    payload: { text },
    thread: "task:12345678",
    resume: null,
    trusted: true,
    status: "in_run",
    leaseUntil: null,
    attempts: 1,
    nextAttemptAt: 0,
    run: "run-1",
  };
}

function makeHarnessInput(o: {
  sessionId: string;
  workdir: string;
  ref: string | null;
  tools?: Tool[];
  emit?: (a: RunActivity) => void;
  signal?: AbortSignal;
}): HarnessRunInput {
  return {
    runId: `run-${o.sessionId}`,
    session: { id: o.sessionId, resumed: o.ref !== null, ref: o.ref, workdir: o.workdir },
    events: [taskEvent("e1", "Build feature")],
    resident: "",
    tools: o.tools ?? [],
    signal: o.signal ?? new AbortController().signal,
    ask: async () => "allow",
    ...(o.emit ? { emit: o.emit } : {}),
  };
}

function bridgeNonceFrom(argv: string[]): string {
  const idx = argv.indexOf("--domo-bridge-nonce");
  if (idx < 0) throw new Error("missing --domo-bridge-nonce");
  return argv[idx + 1]!;
}

test("piRuntime manages sessions, bridges submit_for_review & ask_user over nonce-authenticated UI input, cancels unrelated UI prompts, and filters duplicate domain activity", async () => {
  const root = tempDir("domo-pi-rt-");
  const workdir = join(root, "ws");
  const sessionDir = join(root, "sessions");
  const fake = new FakePi();
  let spawnArgv: string[] = [];

  const rt = piRuntime({
    piBin: "pi",
    sessionDir,
    denyPaths: [join(root, "domo")],
    codexHome: join(root, "codex-home"),
    stripKeys: ["SECRET_KEY"],
    appendSystemPrompt: "Work inside workspace.",
    sandbox: false,
    spawn: (argv) => {
      spawnArgv = argv;
      return fake;
    },
  });

  const activities: RunActivity[] = [];
  const invoked: { tool: string; callId: string; args: unknown }[] = [];
  const tools: Tool[] = [
    {
      name: "ask_user",
      description: "Ask user.",
      schema: { type: "object" },
      async invoke(callId, args) {
        invoked.push({ tool: "ask_user", callId, args });
        return { status: "deferred" };
      },
    },
    {
      name: "submit_for_review",
      description: "Submit for review.",
      schema: { type: "object" },
      async invoke(callId, args) {
        invoked.push({ tool: "submit_for_review", callId, args });
        return { status: "ok", output: { status: "in_review", summary: "ok" } };
      },
    },
  ];

  let unrelatedUiResp: any;
  let bridgeAskResp: any;
  fake.turns.push(async (f) => {
    const nonce = bridgeNonceFrom(spawnArgv);
    f.emitThinking("pondering");
    f.emitText("working...");
    // Non-domain tools emit activity; domain tools (`ask_user` / `submit_for_review`) do not duplicate kernel emission.
    f.emitToolStart("c1", "write", { path: "a.txt" });
    f.emitToolEnd("c1", "write", { ok: true });
    f.emitToolStart("c2", "ask_user", { question: "Which DB?" });
    // Unrelated extension dialog must be cancelled immediately so headless worker never hangs.
    unrelatedUiResp = await f.requestUI({ method: "confirm", title: "Install update?", message: "Proceed?" });
    bridgeAskResp = await f.requestUI({
      method: "input",
      title: `__domo_bridge__:${nonce}`,
      placeholder: JSON.stringify({ tool: "ask_user", callId: "c2", args: { question: "Which DB?" } }),
    });
    await f.waitSent("abort");
    f.emitToolEnd("c2", "ask_user", { content: [] });
    f.emitAgentEnd([{ role: "assistant", content: [], stopReason: "aborted" }]);
  });

  const res1 = await rt.run(makeHarnessInput({ sessionId: "s-1", workdir, ref: null, tools, emit: (a) => activities.push(a) }));
  expect(res1.end).toEqual({ kind: "deferred", callId: "s-1:c2" });
  expect(res1.sessionRef).toBe("/tmp/fake-pi-sessions/sess-1.jsonl");
  expect(unrelatedUiResp).toMatchObject({ cancelled: true });
  expect(JSON.parse(bridgeAskResp.value)).toMatchObject({ status: "deferred" });
  expect(activities).toEqual([
    { kind: "reasoning", delta: "pondering" },
    { kind: "text", delta: "working..." },
    { kind: "tool_start", callId: "s-1:c1", tool: "write", args: { path: "a.txt" } },
    { kind: "tool_end", callId: "s-1:c1", result: { status: "ok", output: { ok: true } } },
  ]);

  // Turn 2: same session resumes without switch_session when already active, submits via submit_for_review.
  fake.turns.push(async (f) => {
    const nonce = bridgeNonceFrom(spawnArgv);
    const r = await f.requestUI({
      method: "input",
      title: `__domo_bridge__:${nonce}`,
      placeholder: JSON.stringify({ tool: "submit_for_review", callId: "c3", args: { summary: "Done." } }),
    });
    expect(JSON.parse(r.value)).toMatchObject({ status: "ok" });
    f.emitAgentEnd([{ role: "assistant", content: [{ type: "text", text: "All finished." }], stopReason: "stop" }]);
  });
  const res2 = await rt.run(makeHarnessInput({ sessionId: "s-1", workdir, ref: res1.sessionRef!, tools }));
  expect(res2).toEqual({ end: { kind: "silent" }, sessionRef: res1.sessionRef!, reply: "All finished." });
  expect(invoked.map((i) => i.tool)).toEqual(["ask_user", "submit_for_review"]);

  // Turn 3: switching to an older saved session ref calls `switch_session`; a fresh session calls `new_session`.
  fake.turns.push(async (f) => {
    f.emitAgentEnd([{ role: "assistant", content: [{ type: "text", text: "Switched." }], stopReason: "stop" }]);
  });
  await rt.run(makeHarnessInput({ sessionId: "s-2", workdir, ref: "/tmp/fake-pi-sessions/older.jsonl", tools }));
  expect(fake.calls("switch_session")).toHaveLength(1);

  fake.turns.push(async (f) => {
    f.emitAgentEnd([{ role: "assistant", content: [{ type: "text", text: "Fresh." }], stopReason: "stop" }]);
  });
  const res4 = await rt.run(makeHarnessInput({ sessionId: "s-3", workdir, ref: null, tools }));
  expect(fake.calls("new_session")).toHaveLength(1);
  expect(res4.sessionRef).toBe("/tmp/fake-pi-sessions/sess-2.jsonl");

  await rt.stop();
});

test("piRuntime forwards AbortSignal into RPC abort and surfaces assistant request failures", async () => {
  const root = tempDir("domo-pi-abort-");
  const workdir = join(root, "ws");
  const sessionDir = join(root, "sessions");
  const fake = new FakePi();
  const ac = new AbortController();

  const rt = piRuntime({
    piBin: "pi",
    sessionDir,
    denyPaths: [join(root, "domo")],
    codexHome: join(root, "codex-home"),
    stripKeys: [],
    appendSystemPrompt: "Work inside workspace.",
    sandbox: false,
    spawn: () => fake,
  });

  fake.turns.push(async () => {
    ac.abort(new Error("user interrupted"));
  });

  await expect(rt.run(makeHarnessInput({ sessionId: "s-abort", workdir, ref: null, signal: ac.signal }))).rejects.toThrow("user interrupted");
  expect(fake.calls("abort").length).toBeGreaterThanOrEqual(1);

  fake.turns.push(async (f) => {
    f.emitAgentEnd([{ role: "assistant", content: [], stopReason: "error", errorMessage: "rate limit exceeded" }]);
  });
  await expect(rt.run(makeHarnessInput({ sessionId: "s-err", workdir, ref: null }))).rejects.toThrow("rate limit exceeded");

  await rt.stop();
});

test("probePi and piStatus discover models/defaultModel, cache results, and report not_found or error cleanly", async () => {
  expect(findPi("/definitely/missing/pi")).toMatchObject({ problem: expect.any(String) });

  const fake = new FakePi();
  const catalog = await probePi({ piBin: "pi", spawn: () => fake });
  expect(catalog).toEqual({
    models: ["deepseek/deepseek-flash", "radius/balanced"],
    defaultModel: "deepseek/deepseek-flash",
  });
  expect(fake.closed).toBe(true);

  let now = 1_000;
  let probes = 0;
  const st = piStatus({
    settings: () => ({ bin: process.execPath }),
    now: () => now,
    probe: async () => {
      probes++;
      return { models: ["radius/balanced"], defaultModel: "radius/balanced" };
    },
  });

  expect(await st.get()).toEqual({ status: "ready", models: ["radius/balanced"], defaultModel: "radius/balanced" });
  expect(await st.get()).toEqual({ status: "ready", models: ["radius/balanced"], defaultModel: "radius/balanced" });
  expect(probes).toBe(1);

  now += 15_000;
  await st.get();
  expect(probes).toBe(2);

  st.invalidate();
  await st.get();
  expect(probes).toBe(3);

  const missing = piStatus({ settings: () => ({ bin: "/no/such/pi" }) });
  expect(await missing.get()).toMatchObject({ status: "not_found", models: [], defaultModel: null });

  const broken = piStatus({
    settings: () => ({ bin: process.execPath }),
    probe: async () => {
      throw new Error("rpc timed out");
    },
  });
  expect(await broken.get()).toEqual({ status: "error", detail: "rpc timed out", models: [], defaultModel: null });
});

test("piRuntime migrates legacy session files stored outside sessionDir before switch_session and preserves updates on subsequent runs", async () => {
  const root = tempDir("domo-pi-migrate-");
  const workdir = join(root, "ws");
  const domoHome = join(root, "domo");
  const legacySession = join(domoHome, "pi", "coder-1", "sessions", "old-task.jsonl");
  const sessionDir = join(root, "ws-root", "agents", "coder-1", ".pi-sessions");
  mkdirSync(dirname(legacySession), { recursive: true });
  writeFileSync(legacySession, "{\"type\":\"session\",\"id\":\"legacy-1\"}\n");

  const fake = new FakePi();
  const rt = piRuntime({
    piBin: "pi",
    sessionDir,
    denyPaths: [domoHome],
    codexHome: join(root, "codex-home"),
    stripKeys: [],
    appendSystemPrompt: "Work inside workspace.",
    sandbox: false,
    spawn: () => fake,
  });

  fake.turns.push(async (f) => {
    const sw = f.calls("switch_session").at(-1) as { sessionPath: string };
    writeFileSync(sw.sessionPath, `${readFileSync(sw.sessionPath, "utf8")}{"turn":1}\n`);
    f.sessionFile = sw.sessionPath;
    f.emitAgentEnd([{ role: "assistant", content: [{ type: "text", text: "Migrated." }], stopReason: "stop" }]);
  });
  const res1 = await rt.run(makeHarnessInput({ sessionId: "s-mig-1", workdir, ref: legacySession }));
  const migratedPath = res1.sessionRef!;
  expect(migratedPath.startsWith(sessionDir)).toBe(true);
  expect(migratedPath).not.toBe(legacySession);
  expect(statSync(migratedPath).mode & 0o777).toBe(0o600);
  expect(fake.calls("switch_session")).toMatchObject([{ type: "switch_session", sessionPath: migratedPath }]);

  // A follow-up run referencing the original legacy path must reuse the already migrated copy without clobbering turn 1.
  fake.turns.push(async (f) => {
    const sw = f.calls("switch_session").at(-1) as { sessionPath: string };
    expect(sw.sessionPath).toBe(migratedPath);
    expect(readFileSync(sw.sessionPath, "utf8")).toContain('"turn":1');
    f.emitAgentEnd([{ role: "assistant", content: [{ type: "text", text: "Kept." }], stopReason: "stop" }]);
  });
  const res2 = await rt.run(makeHarnessInput({ sessionId: "s-mig-2", workdir, ref: legacySession }));
  expect(res2.sessionRef).toBe(migratedPath);
  await rt.stop();
});

test("probePi and piStatus strip configured Vault key variables from subprocess env", async () => {
  const prevSecret = process.env.DOMO_PROBE_TEST_SECRET;
  const prevKeep = process.env.DOMO_PROBE_TEST_KEEP;
  process.env.DOMO_PROBE_TEST_SECRET = "vault-canary";
  process.env.DOMO_PROBE_TEST_KEEP = "public-val";
  try {
    let seenEnv: Record<string, string | undefined> | undefined;
    const st = piStatus({
      settings: () => ({ bin: process.execPath }),
      probe: async (piBin, signal) =>
        await probePi({
          piBin,
          stripKeys: ["DOMO_PROBE_TEST_SECRET"],
          signal,
          spawn: (_argv, env) => {
            seenEnv = env;
            return new FakePi();
          },
        }),
    });
    const res = await st.get();
    expect(res.status).toBe("ready");
    expect(seenEnv?.DOMO_PROBE_TEST_SECRET).toBeUndefined();
    expect(seenEnv?.DOMO_PROBE_TEST_KEEP).toBe("public-val");
  } finally {
    if (prevSecret === undefined) delete process.env.DOMO_PROBE_TEST_SECRET;
    else process.env.DOMO_PROBE_TEST_SECRET = prevSecret;
    if (prevKeep === undefined) delete process.env.DOMO_PROBE_TEST_KEEP;
    else process.env.DOMO_PROBE_TEST_KEEP = prevKeep;
  }
});
