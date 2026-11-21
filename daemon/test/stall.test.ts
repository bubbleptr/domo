import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunInput } from "@aoa-dev/sdk";
import { dispatchId } from "../src/app/tasks.ts";
import { serve } from "../src/transport/server.ts";
import { cleanup, implement, world } from "./support.ts";

afterEach(cleanup);

const dispatch = (callId: string, title = "feature") => ({
  calls: [{ tool: "dispatch_task", callId, args: { title, instruction: `do ${title}` } }],
});

const taskFrom = (callId: string) => (input: RunInput) => dispatchId(input.session.id, callId);

test("silent exit nudges a stranded task once after stallNudgeMs and escalates once if still silent", async () => {
  const w = await world({
    stallNudgeMs: 5_000,
    domo: [dispatch("d1", "Build report")],
    coders: [[{}, {}]],
  });

  w.d.send("build report");
  await w.settle();

  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("active");
  expect(w.d.state().tasks[0]!.pulse?.stalled).toBe(true);
  expect(w.runtimes.coders[0]!.runs).toHaveLength(1);

  w.clock.advance(4_999);
  await w.settle();
  expect(w.runtimes.coders[0]!.runs).toHaveLength(1);

  w.clock.advance(1);
  await w.settle();
  expect(w.runtimes.coders[0]!.runs).toHaveLength(2);
  expect((w.runtimes.coders[0]!.runs[1]!.input.events[0]!.payload as { text: string }).text).toContain("submit_for_review");

  // Second run also ended silently: escalate once with a notice and do not loop.
  const notices = () => w.d.ctx.feed.recent().filter((i) => i.kind === "notice");
  expect(notices().map((item) => item.body)).toEqual([
    "Dispatched · Build report · coder-1",
    expect.stringContaining("Build report paused without completing the task"),
  ]);

  w.clock.advance(60_000);
  await w.settle();
  expect(w.runtimes.coders[0]!.runs).toHaveLength(2);
  expect(notices()).toHaveLength(2);
});

test("POST /tasks/:id/continue resumes stalled tasks and returns 409 for active, queued, awaiting, retrying, completed, or closed tasks", async () => {
  const sockDir = mkdtempSync(join(tmpdir(), "domo-cont-sock-"));
  const socket = join(sockDir, "d.sock");
  let stopServer = () => {};

  try {
    const w = await world({
      config: { coders: 1 },
      stallNudgeMs: 120_000,
      domo: [
        dispatch("d-stalled", "Stalled"),
        {},
        dispatch("d-await", "Awaiting"),
        dispatch("d-done", "Done"),
        {},
      ],
      coders: [
        [
          {},
          implement("stalled.txt", "c-stalled"),
          { calls: [{ tool: "ask_user", callId: "q1", args: { question: "Pick one?" } }] },
          implement("done.txt", "c-done"),
        ],
      ],
    });
    const srv = serve(w.d, { unix: socket });
    stopServer = () => srv.stop(true);
    const req = (path: string, body?: unknown) =>
      fetch(`http://localhost${path}`, {
        method: "POST",
        unix: socket,
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json" } }),
      });

    // 1. Stalled task -> 200 continue with custom instruction -> submits for review -> 409 on in_review.
    w.d.send("start stalled");
    await w.settle();
    const domoSession = w.runtimes.domo.runs[0]!.input.session.id;
    const stalledId = dispatchId(domoSession, "d-stalled");
    expect((await req(`/tasks/${stalledId}/continue`, { instruction: 42 })).status).toBe(400);
    expect((await req(`/tasks/${stalledId}/continue`, "{bad json")).status).toBe(400);

    const ok = await req(`/tasks/${stalledId}/continue`, { instruction: "please finish up" });
    expect(ok.status).toBe(200);
    await w.settle();
    expect(w.d.ctx.ledger.get(stalledId)!.status).toBe("in_review");
    expect((w.runtimes.coders[0]!.runs[1]!.input.events[0]!.payload as { text: string }).text).toBe("please finish up");
    expect((await req(`/tasks/${stalledId}/continue`)).status).toBe(409);

    // 2. Awaiting user -> 409.
    w.d.send("start awaiting");
    await w.settle();
    const awaitId = dispatchId(domoSession, "d-await");
    expect(w.d.ctx.ledger.get(awaitId)!.status).toBe("awaiting_user");
    expect((await req(`/tasks/${awaitId}/continue`)).status).toBe(409);

    // 3. Closed -> 409.
    w.d.send("start done");
    await w.settle();
    const doneId = dispatchId(domoSession, "d-done");
    await w.d.discardTask(doneId);
    expect((await req(`/tasks/${doneId}/continue`)).status).toBe(409);
  } finally {
    stopServer();
  }

  // 4. Busy running task & queued task behind it -> both 409.
  let releaseBusy = () => {};
  const gateBusy = new Promise<void>((r) => (releaseBusy = r));
  const socket2 = join(sockDir, "d2.sock");
  let stop2 = () => {};
  try {
    const w2 = await world({
      config: { coders: 1 },
      stallNudgeMs: 120_000,
      domo: [dispatch("d-busy", "Busy"), dispatch("d-queued", "Queued")],
      coders: [[{ gate: gateBusy, ...implement("busy.txt", "c-busy") }, implement("queued.txt", "c-queued")]],
    });
    const srv2 = serve(w2.d, { unix: socket2 });
    stop2 = () => srv2.stop(true);
    const req2 = (path: string) => fetch(`http://localhost${path}`, { method: "POST", unix: socket2 });

    w2.d.send("start busy");
    await w2.d.domo.step.worker();
    const domoSession2 = w2.runtimes.domo.runs[0]!.input.session.id;
    const busyId = dispatchId(domoSession2, "d-busy");
    const runningBusy = w2.d.coders[0]!.step.worker();
    await w2.runtimes.coders[0]!.started(1);
    expect((await req2(`/tasks/${busyId}/continue`)).status).toBe(409);

    w2.d.send("start queued");
    await w2.d.domo.step.worker();
    const queuedId = dispatchId(domoSession2, "d-queued");
    expect(w2.d.ctx.ledger.get(queuedId)!.status).toBe("queued");
    expect((await req2(`/tasks/${queuedId}/continue`)).status).toBe(409);

    releaseBusy();
    await runningBusy;
    await w2.settle();
  } finally {
    stop2();
    rmSync(sockDir, { recursive: true, force: true });
  }
});

test("three failures mark a task dead with a notice, and append_task can resume a dead task cleanly", async () => {
  const w = await world({
    domo: [
      dispatch("d1", "Flaky task"),
      { calls: [{ tool: "append_task", callId: "a1", args: (i) => ({ taskId: taskFrom("d1")(i), instruction: "try again cleanly" }) }] },
      {},
    ],
    coders: [[implement("recovered.txt", "c-rec", { summary: "recovered" })]],
  });

  // Fail runs 1..3 before letting run 4 (after append_task) execute normally and complete.
  let attempts = 0;
  const realRuntime = w.runtimes.coders[0]!;
  const origRun = realRuntime.run.bind(realRuntime);
  realRuntime.run = async (input) => {
    attempts++;
    if (attempts <= 3) throw new Error(`transient error ${attempts}`);
    return await origRun(input);
  };

  w.d.send("run flaky");
  for (let i = 0; i < 4; i++) {
    await w.d.domo.step.worker();
    await w.d.coders[0]!.step.worker();
    w.clock.advance(60_000);
    await w.d.sync();
  }

  const [task] = w.d.ctx.ledger.list({ includeClosed: true });
  expect(task!.status).toBe("dead");
  expect(w.d.ctx.feed.recent().some((i) => i.kind === "notice" && i.body.includes("failed three times in a row and stopped"))).toBe(true);

  w.d.send("resume the dead task");
  await w.settle();

  const resumed = w.d.ctx.ledger.get(task!.id)!;
  expect(resumed.status).toBe("in_review");
  expect(resumed.summary).toBe("recovered");

  // An in_review task must never trigger stall nudges or escalate while waiting for human sign-off.
  const runsBefore = w.runtimes.coders[0]!.runs.length;
  w.clock.advance(120_000);
  await w.settle();
  expect(w.runtimes.coders[0]!.runs).toHaveLength(runsBefore);
  expect(w.d.state().tasks.find((t) => t.id === task!.id)!.pulse?.stalled).toBeUndefined();
});
