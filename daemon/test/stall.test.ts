import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_STALL_NUDGE_MS } from "../src/app/context.ts";
import { inspect } from "../src/app/tasks.ts";
import { serve } from "../src/transport/server.ts";
import { turn } from "./codex-fake.ts";
import { cleanup, implement, sh, verifyScript, world } from "./support.ts";

afterEach(cleanup);

const dispatch = (instruction = "add feature.txt") => ({
  calls: [{ tool: "dispatch_task", callId: "d1", args: { repo: "app", title: "Add feature", instruction } }],
});

const broken = { calls: [{ tool: "no_such_tool", callId: "bad" }] };

test("coder silent exit with dirty worktree or uncommitted submit marks stalled and auto-nudges once", async () => {
  for (const mode of ["dirty", "committed"] as const) {
    const firstRun =
      mode === "dirty"
        ? { calls: [{ tool: "write", callId: "w1", args: { path: "feature.txt", content: "wip\n" } }] }
        : {
            calls: [
              { tool: "write", callId: "w1", args: { path: "feature.txt", content: "done\n" } },
              { tool: "commit", callId: "c1", args: { message: "add feature" } },
            ],
          };
    const secondRun =
      mode === "dirty"
        ? {
            calls: [
              { tool: "commit", callId: "c2", args: { message: "finish feature" } },
              { tool: "submit_for_review", callId: "s2", args: { summary: "done" } },
            ],
          }
        : { calls: [{ tool: "submit_for_review", callId: "s2", args: { summary: "submitted" } }] };

    const w = await world({ domo: [dispatch()], coders: [[firstRun, secondRun]], verifier: [verifyScript()] });
    w.d.send("go");
    await w.settle();

    const [task] = w.d.ctx.ledger.list();
    expect(task!.status).toBe("active");
    const view = () => w.d.state().tasks.find((t) => t.id === task!.id)!;
    expect(view().pulse?.stalled).toBe(true);
    expect(view().pulse?.retrying).toBeUndefined();
    expect(w.runtimes.coders[0]!.runs).toHaveLength(1);

    // Before the grace window expires, no nudge is appended.
    w.clock.advance(DEFAULT_STALL_NUDGE_MS - 1_000);
    await w.settle();
    expect(w.runtimes.coders[0]!.runs).toHaveLength(1);

    // Past the grace window, Sync auto-nudges with context-specific guidance and completes verification.
    w.clock.advance(1_000);
    await w.settle();
    expect(w.runtimes.coders[0]!.runs).toHaveLength(2);
    const nudgeText = (w.runtimes.coders[0]!.runs[1]!.input.events[0]!.payload as { text: string }).text;
    expect(nudgeText).toContain(mode === "dirty" ? "uncommitted changes" : "committed changes");
    expect(view().status).toBe("ready_to_merge");
    expect(view().pulse?.stalled).toBeUndefined();
  }
});

test("repeated coder silent exit escalates once via notice without looping", async () => {
  const w = await world({ domo: [dispatch()], coders: [[{}, {}, implement()]], verifier: [verifyScript()] });
  w.d.send("go");
  await w.settle();

  const [task] = w.d.ctx.ledger.list();
  expect(w.runtimes.coders[0]!.runs).toHaveLength(1);

  w.clock.advance(DEFAULT_STALL_NUDGE_MS);
  await w.settle();
  // Nudged once; the nudged run also exited silently, so Sync escalates once and stops.
  expect(w.runtimes.coders[0]!.runs).toHaveLength(2);
  expect(w.notified.filter((n) => n.includes("paused without submitting for review"))).toHaveLength(1);
  expect(w.d.state().tasks.find((t) => t.id === task!.id)!.pulse?.stalled).toBe(true);
  expect((await inspect(w.d.ctx, { taskId: task!.id }))[0]!.stalled).toBe(true);

  for (let i = 0; i < 3; i++) {
    w.clock.advance(60_000);
    await w.settle();
  }
  expect(w.runtimes.coders[0]!.runs).toHaveLength(2);
  expect(w.notified.filter((n) => n.includes("paused without submitting for review"))).toHaveLength(1);
});

test("verifier silent exit auto-nudges once and escalates once if still silent", async () => {
  const wOk = await world({ domo: [dispatch()], coders: [[implement()]], verifier: [{}, verifyScript()] });
  wOk.d.send("go");
  await wOk.settle();
  const [tOk] = wOk.d.ctx.ledger.list();
  expect(tOk!.status).toBe("verifying");
  expect(wOk.d.state().tasks.find((t) => t.id === tOk!.id)!.pulse?.stalled).toBe(true);

  wOk.clock.advance(DEFAULT_STALL_NUDGE_MS);
  await wOk.settle();
  expect(wOk.runtimes.verifier.runs).toHaveLength(2);
  expect(wOk.d.ctx.ledger.get(tOk!.id)!.status).toBe("ready_to_merge");

  const wStuck = await world({ domo: [dispatch()], coders: [[implement()]], verifier: [{}, {}, verifyScript()] });
  wStuck.d.send("go");
  await wStuck.settle();
  wStuck.clock.advance(DEFAULT_STALL_NUDGE_MS);
  await wStuck.settle();
  expect(wStuck.runtimes.verifier.runs).toHaveLength(2);
  expect(wStuck.notified.filter((n) => n.includes("paused during verification"))).toHaveLength(1);
  expect(wStuck.d.ctx.ledger.get(wStuck.d.ctx.ledger.list()[0]!.id)!.status).toBe("verifying");
  wStuck.clock.advance(60_000);
  await wStuck.settle();
  expect(wStuck.runtimes.verifier.runs).toHaveLength(2);
});

test("verifier failing three times in a row marks the task dead and notifies once", async () => {
  const w = await world({ domo: [dispatch()], coders: [[implement()]], verifier: [broken, broken, broken] });
  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("verifying");
  expect(w.d.state().tasks.find((t) => t.id === task!.id)!.pulse?.retrying).toBe(true);

  w.clock.advance(30_000);
  await w.settle();
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("verifying");
  expect(w.d.state().tasks.find((t) => t.id === task!.id)!.pulse?.retrying).toBe(true);

  w.clock.advance(120_000);
  await w.settle();
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("dead");
  expect(w.notified.filter((n) => n.includes("failed verification three times"))).toHaveLength(1);
});

test("verifier failing three times after approval answer resumes also marks the task dead", async () => {
  const askCheck = { calls: [{ tool: "check_command", callId: "chk1", args: { name: "extra", cmd: "true" } }] };
  const failAfterApprove = { calls: [{ tool: "check_command", callId: "chk1", args: { name: "extra", cmd: "true" } }, { tool: "no_such_tool", callId: "bad" }] };
  const w = await world({
    domo: [dispatch()],
    coders: [[implement()]],
    verifier: [askCheck, failAfterApprove, failAfterApprove, failAfterApprove],
  });
  w.d.send("go");
  await w.settle();

  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("verifying");
  const [approval] = w.d.ctx.decisions.open({ kind: "call", taskId: task!.id });
  await w.d.decide(approval!.data.id, { outcome: "approve" });
  await w.settle();
  expect(w.d.state().tasks.find((t) => t.id === task!.id)!.pulse?.retrying).toBe(true);

  w.clock.advance(30_000);
  await w.settle();
  w.clock.advance(120_000);
  await w.settle();
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("dead");
  expect(w.notified.filter((n) => n.includes("failed verification three times"))).toHaveLength(1);
});

test.each(["pi", "codex"] as const)("auto-nudge preserves taint without spurious %s admit cards", async (runtime) => {
  const codexDirty = turn("dirty", async (fake) => {
    writeFileSync(join(fake.cwd, "feature.txt"), "done\n");
  });
  const codexFinish = turn("finish", async (fake, { threadId }) => {
    for (const [tool, args] of [["commit", { message: "add feature" }], ["submit_for_review", { summary: "done" }]] as const) {
      await fake.request("item/tool/call", { threadId, turnId: "finish", callId: `c-${tool}`, namespace: null, tool, arguments: args });
    }
  });
  const w = await world({
    config: { coderRuntime: runtime },
    repos: { app: { delivery: "pr" } },
    domo: [dispatch()],
    coders: [
      [
        { calls: [{ tool: "write", callId: "w1", args: { path: "feature.txt", content: "done\n" } }] },
        { calls: [{ tool: "commit", callId: "c1", args: { message: "add feature" } }, { tool: "submit_for_review", callId: "s1", args: { summary: "done" } }] },
      ],
    ],
    codex: [[codexDirty, codexFinish]],
    verifier: [verifyScript()],
  });
  const bare = join(w.home, "origin.git");
  mkdirSync(bare, { recursive: true });
  await sh(["git", "init", "--bare", "--quiet"], bare);
  await sh(["git", "remote", "add", "origin", bare], w.config.repos.app!.path);
  await sh(["git", "push", "--quiet", "-u", "origin", "main"], w.config.repos.app!.path);

  w.d.domo.append({ source: "webhook", dedupeKey: "hook-1", thread: w.d.canvas.current(), payload: { text: "add feature.txt" }, trusted: false });
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  expect(task!.trusted).toBe(false);

  if (runtime === "codex") {
    const [admit] = w.d.ctx.decisions.open({ kind: "call", taskId: task!.id });
    expect(admit!.data.evidence).toMatchObject({ callKind: "admit" });
    await w.d.decide(admit!.data.id, { outcome: "approve" });
    await w.settle();
  }

  expect(w.d.state().tasks.find((t) => t.id === task!.id)!.pulse?.stalled).toBe(true);
  w.clock.advance(DEFAULT_STALL_NUDGE_MS);
  await w.settle();

  // The fixed host nudge ran directly (no extra admit card) and verification preserved taint (requires Open PR card).
  expect(w.d.ctx.decisions.open({ kind: "call", taskId: task!.id })).toHaveLength(0);
  const doneTask = w.d.ctx.ledger.get(task!.id)!;
  expect(doneTask.status).toBe("ready_to_merge");
  expect(doneTask.trusted).toBe(false);
  const [openPr] = w.d.ctx.decisions.open({ kind: "receipt", taskId: task!.id });
  expect(openPr!.data.offers.approve?.label).toBe("Open PR");
  expect(w.runtimes.domo.runs.at(-1)!.input.events[0]!.trusted).toBe(false);
});

test("denying Codex admit on a non-PR task marks stalled without auto-nudging", async () => {
  const w = await world({ config: { coderRuntime: "codex" }, domo: [dispatch()] });
  w.d.domo.append({ source: "webhook", dedupeKey: "hook-deny", thread: w.d.canvas.current(), payload: { text: "add feature.txt" }, trusted: false });
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  const [admit] = w.d.ctx.decisions.open({ kind: "call", taskId: task!.id });
  await w.d.decide(admit!.data.id, { outcome: "deny" });
  await w.settle();

  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("active");
  expect(w.d.state().tasks.find((t) => t.id === task!.id)!.pulse?.stalled).toBe(true);
  w.clock.advance(DEFAULT_STALL_NUDGE_MS + 60_000);
  await w.settle();
  expect(w.runtimes.codex[0]!.calls("turn/start")).toEqual([]);
});

test("POST /tasks/:id/continue resumes stalled active and verifying tasks and validates payloads", async () => {
  const w = await world({
    config: { coders: 1 },
    domo: [dispatch("add feature.txt")],
    coders: [[{}, {}, implement()]],
    verifier: [{}, verifyScript()],
  });
  const sock = join(w.home, "domo.sock");
  const server = serve(w.d, { unix: sock });
  const post = (path: string, rawBody?: string) =>
    fetch(`http://domo${path}`, {
      method: "POST",
      unix: sock,
      ...(rawBody !== undefined ? { body: rawBody, headers: { "content-type": "application/json" } } : {}),
    } as RequestInit);

  try {
    w.d.send("go");
    await w.settle();
    const task = w.d.ctx.ledger.list()[0]!;

    // Exhaust 1 auto-nudge -> second silent exit escalates and stalls; invalid payloads return 400.
    w.clock.advance(DEFAULT_STALL_NUDGE_MS);
    await w.settle();
    expect(w.d.state().tasks.find((t) => t.id === task.id)!.pulse?.stalled).toBe(true);
    expect((await post(`/tasks/${task.id}/continue`, "{")).status).toBe(400);
    expect((await post(`/tasks/${task.id}/continue`, JSON.stringify({ instruction: 123 }))).status).toBe(400);

    // Explicit Continue resumes stalled coder; duplicate Continue while queued refuses with 409.
    const resCoder = await post(`/tasks/${task.id}/continue`, JSON.stringify({ instruction: "Commit and submit now." }));
    expect(resCoder.status).toBe(200);
    expect(await resCoder.json()).toEqual({ status: "active", queued: true });
    expect((await post(`/tasks/${task.id}/continue`)).status).toBe(409);

    await w.settle();
    const coderRuns = w.runtimes.coders[0]!.runs;
    expect(coderRuns).toHaveLength(3);
    expect((coderRuns[2]!.input.events[0]!.payload as { text: string }).text).toBe("Commit and submit now.");

    // Verifier exited silently once and is stalled before auto-nudge fires; empty-body Continue resumes verifying.
    expect(w.d.ctx.ledger.get(task.id)!.status).toBe("verifying");
    expect(w.d.state().tasks.find((t) => t.id === task.id)!.pulse?.stalled).toBe(true);
    const resVerify = await post(`/tasks/${task.id}/continue`);
    expect(resVerify.status).toBe(200);
    expect(await resVerify.json()).toEqual({ status: "verifying", queued: true });
    await w.settle();
    expect(w.d.ctx.ledger.get(task.id)!.status).toBe("ready_to_merge");
    expect((await post(`/tasks/${task.id}/continue`)).status).toBe(409);
  } finally {
    server.stop(true);
  }
});

test("POST /tasks/:id/continue rejects running, queued, awaiting_user, and retrying tasks with 409", async () => {
  let releaseBlocker = () => {};
  const blockerGate = new Promise<void>((r) => (releaseBlocker = r));
  const w = await world({
    config: { coders: 1 },
    domo: [
      { calls: [
        { tool: "dispatch_task", callId: "d1", args: { repo: "app", title: "Blocker", instruction: "block" } },
        { tool: "dispatch_task", callId: "d2", args: { repo: "app", title: "Queued", instruction: "wait" } },
      ] },
    ],
    coders: [[
      { gate: blockerGate, ...implement("block.txt", "blk") },
      broken,
      { calls: [{ tool: "bash", callId: "b1", args: { command: "echo hi" } }] },
    ]],
    verifier: [verifyScript()],
  });
  const sock = join(w.home, "domo.sock");
  const server = serve(w.d, { unix: sock });
  const post = (path: string) => fetch(`http://domo${path}`, { method: "POST", unix: sock } as RequestInit);

  try {
    w.d.send("go");
    await w.d.domo.step.worker();
    const blocker = w.d.ctx.ledger.list().find((t) => t.title === "Blocker")!;
    const queued = w.d.ctx.ledger.list().find((t) => t.title === "Queued")!;
    expect(queued.status).toBe("queued");

    const running = w.d.coders[0]!.step.worker();
    await w.runtimes.coders[0]!.started(1);
    expect((await post(`/tasks/${blocker.id}/continue`)).status).toBe(409);
    expect((await post(`/tasks/${queued.id}/continue`)).status).toBe(409);
    releaseBlocker();
    await running;
    await w.settle();

    // Queued task ran next, failed once, and now waits in retrying -> Continue rejects with 409.
    const retryingView = w.d.state().tasks.find((t) => t.id === queued.id)!;
    expect(retryingView.pulse?.retrying).toBe(true);
    expect(retryingView.pulse?.stalled).toBeUndefined();
    expect((await post(`/tasks/${queued.id}/continue`)).status).toBe(409);

    // Retry succeeds with a bash approval -> task pauses on awaiting_user -> Continue rejects with 409.
    w.clock.advance(30_000);
    await w.settle();
    expect(w.d.ctx.ledger.get(queued.id)!.status).toBe("awaiting_user");
    expect((await post(`/tasks/${queued.id}/continue`)).status).toBe(409);
  } finally {
    releaseBlocker();
    server.stop(true);
  }
});
