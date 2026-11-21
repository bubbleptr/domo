import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { toolLabel } from "../src/app/pulse.ts";
import { dispatchId } from "../src/app/tasks.ts";
import type { ServerEvent } from "../src/protocol.ts";
import { cleanup, implement, world } from "./support.ts";

afterEach(cleanup);

test("toolLabel names the current tool step without revealing secrets or file bodies", () => {
  expect(toolLabel("read", { path: "src/app.ts" })).toBe("Reading src/app.ts");
  expect(toolLabel("grep", { pattern: "token", path: "src" })).toBe("Searching src for “token”");
  expect(toolLabel("find", { path: "packages" })).toBe("Looking for files in packages");
  expect(toolLabel("ls", { path: "." })).toBe("Listing .");
  expect(toolLabel("write", { path: "a.txt", content: "secret body" })).toBe("Editing a.txt");
  expect(toolLabel("edit", { path: "b.txt", edits: [] })).toBe("Editing b.txt");
  expect(toolLabel("bash", { command: "curl -H 'Authorization: secret' https://api.example" })).toBe("Running a command");
  expect(toolLabel("bash_status", { jobId: "bash:1234" })).toBe("Checking a background command");
  expect(toolLabel("bash_kill", { jobId: "bash:1234" })).toBe("Stopping a background command");
  expect(toolLabel("submit_for_review", { summary: "done" })).toBe("Submitting for review");
  expect(toolLabel("complete_task", { summary: "done" })).toBe("Completing the task");
  expect(toolLabel("dispatch_task", { title: "Build report" })).toBe("Dispatching Build report");
  expect(toolLabel("append_task", {})).toBe("Passing word to a task");
  expect(toolLabel("inspect_tasks", {})).toBe("Checking on the tasks");
  expect(toolLabel("list_decisions", {})).toBe("Checking open decisions");
  expect(toolLabel("settle_decision", { outcome: "approve" })).toBe("Settling a decision");
  expect(toolLabel("settle_decision", { outcome: "reply", text: "yes" })).toBe("Replying to a decision");
  expect(toolLabel("discard_task", {})).toBe("Discarding a task");
  expect(toolLabel("fetch_url", { url: "https://example.com" })).toBe("Reading a web page");
  expect(toolLabel("notify", { body: "hi" })).toBeNull();
  expect(toolLabel("unknown_tool", {})).toBeNull();
});

test("pulse emits domo activity transitions cleanly", async () => {
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const w = await world({
    domo: [{ gate, reasoning: "thinking", text: "hello", calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "Task", instruction: "x" } }] }],
  });
  const events: ServerEvent[] = [];
  const off = w.d.ctx.feed.subscribe((e) => events.push(e));

  w.d.send("go");
  const running = w.d.domo.step.worker();
  await w.runtimes.domo.started(1);
  release();
  await running;
  await w.d.sync();
  off();

  const activities = events.filter((e): e is Extract<ServerEvent, { type: "activity" }> => e.type === "activity").map((e) => e.label);
  expect(activities).toEqual(["Thinking", null, "Dispatching Task", null]);
});

test("TaskView omits commits/baseAhead, shows live doing/queuedOn, and discard mid-run keeps the persistent workspace", async () => {
  let releaseA = () => {};
  const gateA = new Promise<void>((r) => (releaseA = r));
  const w = await world({
    config: { coders: 1 },
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "Task A", instruction: "a" } }] },
      { calls: [{ tool: "dispatch_task", callId: "d2", args: { title: "Task B", instruction: "b" } }] },
    ],
    coders: [[{ gate: gateA, ...implement("a.txt", "a") }, implement("b.txt", "b")]],
  });

  w.d.send("first");
  await w.d.domo.step.worker();
  const domoSession = w.runtimes.domo.runs[0]!.input.session.id;
  const tA = dispatchId(domoSession, "d1");
  const runningA = w.d.coders[0]!.step.worker();
  await w.runtimes.coders[0]!.started(1);

  w.d.send("second");
  await w.d.domo.step.worker();
  const tB = dispatchId(domoSession, "d2");
  await w.d.sync();

  const snapWhileRunning = w.d.state();
  const viewA = snapWhileRunning.tasks.find((t) => t.id === tA)!;
  const viewB = snapWhileRunning.tasks.find((t) => t.id === tB)!;
  expect(viewA.pulse).toMatchObject({ runs: 1, runningOn: "coder-1" });
  expect("commits" in (viewA.pulse ?? {})).toBe(false);
  expect("baseAhead" in (viewA.pulse ?? {})).toBe(false);
  expect(viewB.status).toBe("queued");

  // Discard A mid-run: close stays pending while run finishes, then finishes closing while keeping agent workspace.
  const disc = (await w.d.discardTask(tA)) as { status: string; busy: boolean };
  expect(disc).toEqual({ status: "closed", busy: true });

  releaseA();
  await runningA;
  await w.settle();

  expect(w.d.ctx.ledger.get(tA)!.status).toBe("closed");
  expect(w.d.ctx.ledger.get(tB)!.status).toBe("in_review");
  expect(existsSync(join(w.config.workspacesDir, "agents", "coder-1"))).toBe(true);
});

test("Pulse.views keeps all open tasks including in_review even after more than 50 newer closed tasks", async () => {
  const w = await world({ config: { coders: 1 } });
  const oldReview = w.d.ctx.ledger.insert({
    id: "task:oldrev01",
    title: "Older review task",
    origin: { channel: "desktop" },
    worker: "coder-1",
    status: "in_review",
    summary: "Needs user sign-off",
  });
  for (let i = 0; i < 60; i++) {
    w.clock.advance(10);
    w.d.ctx.ledger.insert({
      id: `task:done${String(i).padStart(4, "0")}`,
      title: `Finished ${i}`,
      origin: { channel: "desktop" },
      worker: "coder-1",
      status: "completed",
    });
  }
  const views = w.d.state().tasks;
  expect(views.some((t) => t.id === oldReview.id && t.status === "in_review")).toBe(true);
  expect(views.filter((t) => t.status === "completed")).toHaveLength(50);
  expect(views[0]!.id).toBe(oldReview.id);
});
