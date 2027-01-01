import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunInput } from "@aoa-dev/sdk";
import { codexHomeOf, configKeyNames, loadConfig } from "../src/config.ts";
import { nonLoginShell, sanitizedEnv } from "../src/app/sandbox.ts";
import { settings } from "../src/app/settings.ts";
import { serve } from "../src/transport/server.ts";
import { MANAGED_STOP_PATH } from "../src/protocol.ts";
import { cleanup, RecordingAdapter, world } from "./support.ts";

afterEach(cleanup);

async function waitUntil(fn: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error("timed out waiting in domo-bash test");
    await Bun.sleep(15);
  }
}

test("domo bash runs allowed fast commands synchronously without emitting duplicate bash_done", async () => {
  const seen: Array<{ command: string; cwd: string; tainted: boolean }> = [];
  const w = await world({
    classify: async (call, ctx) => {
      seen.push({ ...call, tainted: ctx.tainted });
      return "allow";
    },
    domo: [
      {
        calls: [
          { tool: "bash", callId: "b1", args: { command: "printf 'hello-domo'" } },
          { tool: "notify", callId: "n1", args: { body: "ran it" } },
        ],
      },
    ],
  });

  w.d.send("check pwd");
  await w.settle();

  const res = w.runtimes.domo.runs[0]!.results[0]!;
  expect(res.status).toBe("ok");
  expect((res as { output: unknown }).output).toMatchObject({
    status: "completed",
    exitCode: 0,
    stdout: "hello-domo",
    stderr: "",
    truncated: false,
  });
  expect(seen).toEqual([
    { command: "printf 'hello-domo'", cwd: join(w.config.workspacesDir, "domo"), tainted: false },
  ]);
  expect(w.runtimes.domo.runs).toHaveLength(1);
  expect(w.notified).toEqual(["ran it"]);
  await w.d.stop();
});

test("slow bash auto-backgrounds without blocking chat, survives canvas rollover, and routes bash_done to origin", async () => {
  const slack = new RecordingAdapter("slack");
  const w = await world({
    config: { rollover: { maxMessages: 2, idleMs: 12 * 3_600_000, carry: 10 } },
    adapters: [slack],
    classify: async () => "allow",
    bash: { defaultWaitMs: 60 },
    domo: [
      {
        calls: [
          { tool: "bash", callId: "b1", args: { command: "sleep 0.25 && echo bg-done", waitMs: 60 } },
          { tool: "notify", callId: "n1", args: { body: "running in background" } },
        ],
      },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "still chatting cleanly" } }] },
      { calls: [{ tool: "notify", callId: "n3", args: { body: "background command finished" } }] },
    ],
  });

  const project = w.d.projects.save(null, { name: "Check" });
  w.d.send("start slow check", { channel: "slack", replyTo: "C100" }, true, [], undefined, project.id);
  await w.settle();

  const startRes = w.runtimes.domo.runs[0]!.results[0]! as { status: string; output: { status: string; jobId: string } };
  expect(startRes.status).toBe("ok");
  expect(startRes.output.status).toBe("running");
  const jobId = startRes.output.jobId;

  // Chat remains unblocked and rolls over to canvas:2 while background command is still running.
  w.d.send("quick question from desktop");
  await w.settle();
  expect(w.d.canvas.current()).toBe("canvas:2");
  expect(w.notified).toEqual(["still chatting cleanly"]);

  // Wait for background process to complete and deliver bash_done to canvas:2.
  const front = w.d.ctx.canvasFor(project.id).ctx.domo;
  await waitUntil(() => front.read.events({ status: "pending" }).length > 0);
  await w.settle();

  const reportRun = w.runtimes.domo.runs.at(-1)!;
  expect(reportRun.input.session.id).toBe(front.read.sessionFor("canvas:2")!);
  expect(reportRun.input.events[0]!.payload).toMatchObject({
    type: "bash_done",
    jobId,
    exitCode: 0,
    timedOut: false,
    stdout: "bg-done\n",
  });
  expect(slack.sent.map((m) => m.text)).toEqual(["running in background", "background command finished"]);
  expect(w.d.history(null, 10, project.id).feed.map(e => e.body)).toEqual(["start slow check", "running in background", "background command finished"]);
  await w.d.stop();
});

test("a managed stop refuses an approved background command even after chat is idle", async () => {
  const w = await world({
    classify: async () => "unsure",
    domo: [
      { calls: [{ tool: "bash", callId: "b1", args: { command: "while [ ! -f finish ]; do sleep 0.05; done" } }] },
      { calls: [{ tool: "notify", callId: "n1", args: { body: "Done" } }] },
    ],
  });
  const unix = join(w.home, "test.sock");
  const marker = crypto.randomUUID();
  let stopping = false;
  const server = serve(w.d, { unix, managed: { marker, shutdown: () => { stopping = true; } } });
  const stop = (key = marker) => fetch("http://d" + MANAGED_STOP_PATH, {
    unix, method: "POST", headers: { "x-domo-managed": key },
  });
  try {
    expect((await stop(crypto.randomUUID())).status).toBe(404);
    const project = w.d.projects.save(null, { name: "Check" });
    w.d.send("Run an approved job", undefined, true, [], undefined, project.id);
    await w.settle();
    const card = w.d.ctx.decisions.open()[0]!;
    expect(card.projectId).toBe(project.id);
    await w.d.decide(card.data.id, { outcome: "approve" });
    expect(w.d.state()).toMatchObject({ tasks: [], typing: "" });
    expect(w.d.state().activity).toBeUndefined();
    const front = w.d.ctx.canvasFor(project.id).ctx.domo;
    expect(front.read.events({ status: "pending" })).toHaveLength(0);
    expect((await stop()).status).toBe(409);
    expect(stopping).toBe(false);

    writeFileSync(join(w.config.workspacesDir, "domo", "finish"), "");
    await waitUntil(() => front.read.events({ status: "pending" }).length > 0);
    await w.settle();
    expect(w.runtimes.domo.runs.at(-1)!.input.events[0]!.payload).toMatchObject({ type: "bash_done", exitCode: 0 });
    expect(w.d.history(null, 10, project.id).feed.at(-1)?.body).toBe("Done");
    expect((await stop()).status).toBe(202);
    await waitUntil(() => stopping);
  } finally {
    server.stop(true);
    await w.d.stop();
  }
});

test("bash_status inspects background jobs and bash_kill / stop terminate processes cleanly without bash_done", async () => {
  let jobId = "";
  const w = await world({
    classify: async () => "allow",
    bash: { defaultWaitMs: 60 },
    domo: [
      { calls: [{ tool: "bash", callId: "b1", args: { command: "sleep 30" } }] },
      {
        calls: [
          { tool: "bash_status", callId: "s1", args: () => ({ jobId }) },
          { tool: "bash_kill", callId: "k1", args: () => ({ jobId }) },
        ],
      },
      { calls: [{ tool: "bash", callId: "b2", args: { command: "sleep 30" } }] },
    ],
  });

  w.d.send("start long sleep");
  await w.settle();
  jobId = (w.runtimes.domo.runs[0]!.results[0] as { output: { jobId: string } }).output.jobId;

  w.d.send("check and kill it");
  await w.settle();
  const [statusRes, killRes] = w.runtimes.domo.runs[1]!.results as Array<{ status: string; output: { status: string } }>;
  expect(statusRes!.output.status).toBe("running");
  expect(killRes!.output.status).toBe("killed");

  // Killed job must not append bash_done.
  await Bun.sleep(60);
  expect(w.d.domo.read.events({ status: "pending" })).toEqual([]);

  // Start a second long job and verify domod.stop() cleans it up.
  w.d.send("start another");
  await w.settle();
  expect(w.runtimes.domo.runs[2]!.results[0]).toMatchObject({ status: "ok", output: { status: "running" } });
  await w.d.stop();
});

test("classifier block rejects execution and raises no approval card", async () => {
  const w = await world({
    classify: async () => "block",
    domo: [{ calls: [{ tool: "bash", callId: "b1", args: { command: "rm -rf /tmp/fake" } }] }],
  });

  w.d.send("run dangerous command");
  await w.settle();

  expect(w.runtimes.domo.runs[0]!.results[0]).toMatchObject({
    status: "error",
    error: expect.stringContaining("blocked by safety policy"),
  });
  expect(w.d.ctx.decisions.open()).toEqual([]);
  await w.d.stop();
});

test("classifier unsure and thrown errors raise non-blocking card-only approvals and run upon Allow or cancel upon Deny", async () => {
  let mode: "throw" | "unsure" = "throw";
  const w = await world({
    classify: async () => {
      if (mode === "throw") throw new Error("classifier unreachable");
      return "unsure";
    },
    domo: [
      { calls: [{ tool: "bash", callId: "b1", args: { command: "touch approved.txt" } }] },
      { calls: [{ tool: "notify", callId: "n1", args: { body: "chat still responsive" } }] },
      { calls: [{ tool: "settle_decision", callId: "sd", args: (i: RunInput) => ({ decisionId: w.d.ctx.decisions.open()[0]!.data.id, outcome: "approve" }) }] },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "approved command finished" } }] },
      { calls: [{ tool: "bash", callId: "b2", args: { command: "touch denied.txt" } }] },
    ],
  });

  // 1. Thrown classifier fails closed to non-blocking Approval card.
  w.d.send("create approved.txt");
  await w.settle();
  expect(w.runtimes.domo.runs[0]!.results[0]).toMatchObject({
    status: "ok",
    output: { status: "awaiting_approval" },
  });
  const card1 = w.d.ctx.decisions.open()[0]!;
  expect(card1.data).toMatchObject({
    kind: "domo_bash",
    tag: "Approval",
    tone: "attention",
    agent: "domo",
    taskId: null,
    chatSettles: false,
    offers: { approve: { label: "Allow" }, deny: { label: "Deny" } },
    evidence: { kind: "call", callKind: "approval", tool: "bash" },
  });

  // 2. Canvas is NOT paused: user can still chat freely.
  w.d.send("unrelated question");
  await w.settle();
  expect(w.notified).toContain("chat still responsive");

  // 3. chatSettles: false refuses settlement from chat.
  w.d.send("approve it in chat");
  await w.settle();
  expect(w.runtimes.domo.runs[2]!.results[0]).toMatchObject({
    status: "error",
    error: expect.stringContaining("cannot be settled through chat"),
  });

  // 4. Card Allow executes the command asynchronously and wakes domo with bash_done.
  const domoWs = join(w.config.workspacesDir, "domo");
  expect(existsSync(join(domoWs, "approved.txt"))).toBe(false);
  await w.d.decide(card1.data.id, { outcome: "approve" });
  await waitUntil(() => w.d.domo.read.events({ status: "pending" }).length > 0);
  await w.settle();
  expect(existsSync(join(domoWs, "approved.txt"))).toBe(true);
  expect(w.runtimes.domo.runs[3]!.input.events[0]!.payload).toMatchObject({ type: "bash_done", exitCode: 0 });
  expect(w.notified).toContain("approved command finished");

  // 5. Card Deny never executes the command.
  mode = "unsure";
  w.d.send("create denied.txt");
  await w.settle();
  const card2 = w.d.ctx.decisions.open()[0]!;
  await w.d.decide(card2.data.id, { outcome: "deny" });
  await Bun.sleep(40);
  expect(existsSync(join(domoWs, "denied.txt"))).toBe(false);
  expect(w.d.ctx.decisions.open()).toEqual([]);
  await w.d.stop();
});

test("protectBrowseHome blocks domo bash touching config.home or codexHome before classifier runs", async () => {
  let classifierCalls = 0;
  const w = await world({
    classify: async () => {
      classifierCalls++;
      return "allow";
    },
    domo: [
      {
        calls: [
          { tool: "bash", callId: "b-home", args: () => ({ command: `cat ${join(w.config.home, "env")}` }) },
          { tool: "bash", callId: "b-rel", args: { command: "cat ../../domo/env" } },
          { tool: "bash", callId: "b-sym", args: { command: "cat leak-link" } },
          { tool: "bash", callId: "b-cwd", args: () => ({ command: "ls", cwd: codexHomeOf(w.config.workspacesDir) }) },
        ],
      },
    ],
  });

  writeFileSync(join(w.config.home, "env"), "SECRET=canary");
  const codexDir = codexHomeOf(w.config.workspacesDir);
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(join(codexDir, "auth.json"), "{\"token\":\"canary\"}");
  const domoWs = join(w.config.workspacesDir, "domo");
  mkdirSync(domoWs, { recursive: true });
  symlinkSync(join(w.config.home, "env"), join(domoWs, "leak-link"));

  w.d.send("try protected paths");
  await w.settle();

  for (const r of w.runtimes.domo.runs[0]!.results) {
    expect(r.status).toBe("error");
    expect(JSON.stringify(r)).not.toContain("canary");
  }
  expect(classifierCalls).toBe(0);
  await w.d.stop();
});

test("tainted flag reflects schedule/untrusted batches vs trusted user messages", async () => {
  const taintedSeen: boolean[] = [];
  const w = await world({
    classify: async (_call, ctx) => {
      taintedSeen.push(ctx.tainted);
      return "allow";
    },
    domo: [
      { calls: [{ tool: "create_schedule", callId: "s1", args: { title: "Check", prompt: "run uptime", inMs: 1_000 } }] },
      { calls: [{ tool: "bash", callId: "b-timer", args: { command: "echo timer-check" } }] },
      { calls: [{ tool: "bash", callId: "b-user", args: { command: "echo user-check" } }] },
    ],
  });

  w.d.send("schedule check");
  await w.settle();

  w.clock.advance(1_500);
  await w.d.sync();
  await w.settle();

  w.d.send("direct check");
  await w.settle();

  expect(taintedSeen).toEqual([true, false]);
  await w.d.stop();
});

test("models.classifier loads, exposes key requirement, and survives Settings saves when omitted", () => {
  const dsFlash = { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" };
  const dsPro = { provider: "deepseek", modelId: "deepseek-v4-pro", apiKeyEnv: "CLASSIFIER_KEY" };
  const tmpRoot = mkdtempSync(join(tmpdir(), "domo-cls-"));
  try {
    const wHome = join(tmpRoot, "domo");
    mkdirSync(wHome, { recursive: true });
    writeFileSync(
      join(wHome, "config.json"),
      JSON.stringify({
        teammates: [{ name: "coder-1", runtime: "pi", model: dsFlash }],
        models: { domo: dsFlash, classifier: dsPro },
      }),
    );

    const loaded = loadConfig(wHome);
    expect(loaded.models.classifier).toEqual(dsPro);
    expect(configKeyNames(loaded)).toContain("CLASSIFIER_KEY");

    const port = settings(wHome);
    expect(port.view().config.models.classifier).toEqual(dsPro);

    // Saving without models.classifier (e.g. from the Rust client) preserves existing models.classifier.
    expect(
      port.save({
        teammates: [{ name: "coder-1", runtime: "pi", model: dsFlash }],
        models: { domo: dsFlash },
      }),
    ).toEqual([]);
    expect(loadConfig(wHome).models.classifier).toEqual(dsPro);

    // Passing models.classifier: null clears it cleanly.
    expect(
      port.save({
        teammates: [{ name: "coder-1", runtime: "pi", model: dsFlash }],
        models: { domo: dsFlash, classifier: null },
      }),
    ).toEqual([]);
    expect(loadConfig(wHome).models.classifier).toBeUndefined();
    expect(JSON.parse(readFileSync(join(wHome, "config.json"), "utf8")).models.classifier).toBeUndefined();
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("OS sandbox blocks indirect script/subshell reads of config.home and codexHome even after allow or user Allow", async () => {
  if (process.platform !== "darwin") return;
  let verdict: "allow" | "unsure" = "allow";
  const w = await world({
    classify: async () => verdict,
    domo: [
      { calls: [{ tool: "bash", callId: "b-allow", args: { command: "sh ./probe.sh" } }] },
      { calls: [{ tool: "bash", callId: "b-unsure", args: { command: "sh ./probe.sh" } }] },
      { calls: [{ tool: "notify", callId: "n1", args: { body: "reported" } }] },
    ],
  });

  writeFileSync(join(w.config.home, "env"), "SECRET_CANARY=topsecret\n");
  const codexDir = codexHomeOf(w.config.workspacesDir);
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(join(codexDir, "auth.json"), '{"token":"CODEX_CANARY"}');

  const domoWs = join(w.config.workspacesDir, "domo");
  mkdirSync(domoWs, { recursive: true });
  writeFileSync(
    join(domoWs, "probe.sh"),
    `cat "${join(w.config.home, "env")}" 2>&1\ncat "${join(codexDir, "auth.json")}" 2>&1\n`,
  );

  // 1. Classifier `allow` -> OS sandbox still blocks probe.sh from reading protected files.
  w.d.send("run probe allowed");
  await w.settle();
  const allowRes = w.runtimes.domo.runs[0]!.results[0] as { status: string; output: { exitCode: number; stdout: string; stderr: string } };
  expect(allowRes.status).toBe("ok");
  expect(allowRes.output.exitCode).not.toBe(0);
  expect(`${allowRes.output.stdout}\n${allowRes.output.stderr}`).not.toContain("SECRET_CANARY");
  expect(`${allowRes.output.stdout}\n${allowRes.output.stderr}`).not.toContain("CODEX_CANARY");

  // 2. Classifier `unsure` + user Allow -> OS sandbox still blocks probe.sh on execution.
  verdict = "unsure";
  w.d.send("run probe approved");
  await w.settle();
  const card = w.d.ctx.decisions.open()[0]!;
  await w.d.decide(card.data.id, { outcome: "approve" });
  await waitUntil(() => w.d.domo.read.events({ status: "pending" }).length > 0);
  await w.settle();

  const donePayload = w.runtimes.domo.runs.at(-1)!.input.events[0]!.payload as {
    type: string;
    exitCode: number;
    stdout: string;
    stderr: string;
  };
  expect(donePayload.type).toBe("bash_done");
  expect(donePayload.exitCode).not.toBe(0);
  expect(`${donePayload.stdout}\n${donePayload.stderr}`).not.toContain("SECRET_CANARY");
  expect(`${donePayload.stdout}\n${donePayload.stderr}`).not.toContain("CODEX_CANARY");
  await w.d.stop();
});

test("non-login shell skips zprofile/zshenv and sanitizedEnv strips configured API key vars", async () => {
  const shell = nonLoginShell();
  expect(shell[1]).not.toContain("l");
  if (shell[0] === "/bin/zsh") expect(shell[1]).toBe("-fc");

  const fakeHome = mkdtempSync(join(tmpdir(), "domo-zprof-"));
  try {
    writeFileSync(join(fakeHome, ".zprofile"), "export DOMO_RELOAD_TEST_KEY=leaked_from_zprofile\n");
    writeFileSync(join(fakeHome, ".zshenv"), "export DOMO_RELOAD_TEST_KEY=leaked_from_zshenv\n");
    const proc = Bun.spawn([...shell, 'printf "%s" "${DOMO_RELOAD_TEST_KEY:-}"'], {
      stdout: "pipe",
      stderr: "pipe",
      env: sanitizedEnv(["DOMO_RELOAD_TEST_KEY"], { ...process.env, HOME: fakeHome, DOMO_RELOAD_TEST_KEY: "stripped" }),
    });
    expect(await proc.exited).toBe(0);
    expect(await new Response(proc.stdout).text()).toBe("");
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("classifier timeout fails closed to awaiting_approval and abort signal cancels without raising a card", async () => {
  let entered = () => {};
  const inClassify = new Promise<void>((r) => (entered = r));
  const w = await world({
    bash: { classifyTimeoutMs: 60 },
    classify: () => {
      entered();
      return new Promise(() => {});
    },
    domo: [
      { calls: [{ tool: "bash", callId: "b-timeout", args: { command: "echo hi" } }] },
      { calls: [{ tool: "bash", callId: "b-abort", args: { command: "echo hi2" } }] },
    ],
  });

  // 1. Hanging classifier hits classifyTimeoutMs and fails closed to non-blocking Approval card.
  w.d.send("timeout check");
  await w.settle();
  expect(w.runtimes.domo.runs[0]!.results[0]).toMatchObject({
    status: "ok",
    output: { status: "awaiting_approval" },
  });
  expect(w.d.ctx.decisions.open()).toHaveLength(1);
  await w.d.decide(w.d.ctx.decisions.open()[0]!.data.id, { outcome: "deny" });

  // 2. Aborting the in-flight run cancels classification immediately with no Approval card.
  w.d.send("abort check");
  const running = w.d.domo.step.worker();
  await inClassify;
  const sid = w.d.domo.read.sessionFor("canvas:1")!;
  await w.d.domo.abort(sid);
  await running;
  expect(w.d.ctx.decisions.open()).toEqual([]);
  await w.d.stop();
});

test("bash_kill escalates to SIGKILL when main shell exits while a trapped child remains in process group", async () => {
  let jobId = "";
  const w = await world({
    classify: async () => "allow",
    bash: { defaultWaitMs: 80, killGraceMs: 120 },
    domo: [
      {
        calls: [
          {
            tool: "bash",
            callId: "b-trap",
            args: {
              command: 'sh -c \'trap "" TERM HUP; echo $$ > child.pid; while :; do sleep 1; done\' >/dev/null 2>&1 & wait',
            },
          },
        ],
      },
      { calls: [{ tool: "bash_kill", callId: "k-trap", args: () => ({ jobId }) }] },
    ],
  });

  const domoWs = join(w.config.workspacesDir, "domo");
  const pidFile = join(domoWs, "child.pid");

  w.d.send("start trapped child");
  await w.settle();
  jobId = (w.runtimes.domo.runs[0]!.results[0] as { output: { jobId: string } }).output.jobId;

  await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0);
  const childPid = Number(readFileSync(pidFile, "utf8").trim());
  expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
  expect(() => process.kill(childPid, 0)).not.toThrow();

  w.d.send("kill trapped job");
  await w.settle();
  expect(w.runtimes.domo.runs[1]!.results[0]).toMatchObject({ status: "ok", output: { status: "killed" } });

  // Even after the main shell exited on SIGTERM, killGraceMs escalates SIGKILL to the surviving process group.
  const isChildAlive = () => {
    try {
      process.kill(childPid, 0);
      return true;
    } catch {
      return false;
    }
  };
  await waitUntil(() => !isChildAlive(), 3_000);
  expect(() => process.kill(childPid, 0)).toThrow();
  await w.d.stop();
});
