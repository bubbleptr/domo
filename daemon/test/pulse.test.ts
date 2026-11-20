import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerEvent, TaskView } from "../src/protocol.ts";
import { toolLabel } from "../src/app/pulse.ts";
import { cleanup, implement, sh, verifyScript, world, type World } from "./support.ts";

afterEach(cleanup);

const dispatch = { calls: [{ tool: "dispatch_task", callId: "d1", args: { repo: "app", title: "feature", instruction: "add feature.txt" } }] };

function record(w: World) {
  const events: ServerEvent[] = [];
  w.d.subscribe((e) => events.push(e));
  return events;
}

const labels = (events: ServerEvent[]) => events.flatMap((e) => (e.type === "activity" ? [e.label] : []));

/** Resolves with the first task view `pick` accepts, as domod publishes it. */
function published(w: World, pick: (t: TaskView) => boolean): Promise<TaskView> {
  return new Promise((resolve) => {
    const stop = w.d.subscribe((e) => {
      const t = e.type === "tasks" ? e.tasks.find(pick) : undefined;
      if (t) {
        stop();
        resolve(t);
      }
    });
  });
}

test("domo's tool calls show as a passing status line that clears when it speaks or its run ends", async () => {
  const w = await world({
    domo: [
      { calls: [{ tool: "repo_read", callId: "r1", args: { repo: "app", path: "README.md" } }] },
      {
        calls: [
          { tool: "repo_grep", callId: "g1", args: { repo: "app", pattern: "repo" } },
          { tool: "notify", callId: "n1", args: { body: "Found it." } },
        ],
      },
    ],
  });
  const events = record(w);

  w.d.send("what is in the readme?");
  await w.d.domo.step.worker();
  expect(labels(events)).toHaveLength(1);
  expect(labels(events)[0]).toContain("README.md");
  expect(w.d.state().activity).toBe(labels(events)[0]!);
  // The run ended without a word: the line goes with it.
  await w.d.sync();
  expect(labels(events).at(-1)).toBeNull();
  expect(w.d.state().activity).toBeUndefined();

  events.length = 0;
  w.d.send("and where is the word repo?");
  await w.settle();
  const [searching, cleared] = labels(events);
  expect(searching).toContain("app");
  expect(cleared).toBeNull();
  // Cleared before the reply lands, not after.
  const reply = events.findIndex((e) => e.type === "feed" && e.item.kind === "domo");
  expect(events.findIndex((e) => e.type === "activity" && e.label === null)).toBeLessThan(reply);
});

test("an open task's pulse counts runs and commits, names the step in flight and when its run began", async () => {
  const w = await world({ domo: [dispatch], coders: [[implement()]], verifier: [verifyScript()] });
  const gate = join(w.home, "go");
  w.config.repos.app!.checks = [{ name: "has feature", cmd: `while [ ! -f ${gate} ]; do sleep 0.02; done; test -f feature.txt` }];
  w.d.send("go");
  await w.d.domo.step.worker();
  const [task] = w.d.ctx.ledger.list();
  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  await coder.step.worker();
  await w.d.sync();

  const view = () => w.d.state().tasks.find((t) => t.id === task!.id)!;
  expect(view().pulse).toEqual({ runs: 1, commits: 1, runStartedAt: null, doing: null, lastError: null, queuedOn: "verifier" });

  const checking = published(w, (t) => t.id === task!.id && t.pulse?.doing != null);
  const verifying = w.d.verifier.step.worker();
  const mid = await checking;
  expect(mid.pulse!.doing).toMatch(/check/i);
  expect(mid.pulse!.runStartedAt).toBe(w.clock.now());
  expect(mid.pulse!.runs).toBe(2);
  expect(mid.pulse!.runningOn).toBe("verifier");
  expect(mid.pulse!.queuedOn).toBeUndefined();

  writeFileSync(gate, "");
  await verifying;
  await w.settle();
  expect(view().status).toBe("ready_to_merge");
  expect(view().pulse).toEqual({ runs: 2, commits: 1, runStartedAt: null, doing: null, lastError: null });
});

test("a failed run shows as the task's last error until a run gets through", async () => {
  const w = await world({ domo: [dispatch], coders: [[{ calls: [{ tool: "no_such_tool", callId: "x1" }] }, {}]] });
  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  const pulse = () => w.d.state().tasks.find((t) => t.id === task!.id)!.pulse!;
  expect(pulse().lastError).toContain("no_such_tool");

  w.clock.advance(10 * 60_000);
  await w.settle();
  expect(pulse()).toMatchObject({ runs: 2, lastError: null });
});

test("discarding a task with a run in flight stops it: the run is aborted, never runs again, and its worktree goes", async () => {
  const w = await world({ domo: [dispatch], coders: [[{ hang: true }, implement()]], verifier: [verifyScript()] });
  w.d.send("go");
  await w.d.domo.step.worker();
  const [task] = w.d.ctx.ledger.list();
  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  const runtime = w.runtimes.coders[w.d.coders.indexOf(coder)]!;
  const dir = join(w.config.workspacesDir, "tasks", "app", task!.id.slice(5));

  const draining = coder.step.worker();
  await runtime.started(1);
  await w.d.discardTask(task!.id);
  await draining;
  await w.settle();

  expect(runtime.runs).toHaveLength(1);
  expect(coder.read.runs()[0]!.error).toContain("interrupted");
  expect(coder.read.events({ status: "dead" })).toEqual([]);
  expect(w.d.ctx.ledger.get(task!.id)).toMatchObject({ status: "closed", closePending: false });
  expect(existsSync(dir)).toBe(false);
  expect(await sh(["git", "branch", "--list", task!.branch], w.config.repos.app!.path)).toContain(task!.branch);
  expect(w.d.state().tasks.find((t) => t.id === task!.id)!.pulse).toBeUndefined();
});

test("discarding a task mid-verification stops the verifier too", async () => {
  const w = await world({ domo: [dispatch], coders: [[implement()]], verifier: [{ hang: true }, verifyScript()] });
  w.d.send("go");
  await w.d.domo.step.worker();
  const [task] = w.d.ctx.ledger.list();
  await w.d.coders.find((c) => c.name === task!.worker)!.step.worker();
  const verifying = w.d.verifier.step.worker();
  await w.runtimes.verifier.started(1);
  await w.d.discardTask(task!.id);
  await verifying;
  await w.settle();

  expect(w.runtimes.verifier.runs).toHaveLength(1);
  expect(w.d.ctx.ledger.get(task!.id)).toMatchObject({ status: "closed", closePending: false });
  expect(existsSync(join(w.config.workspacesDir, "verify", "app", task!.id.slice(5)))).toBe(false);
});

test("a task discarded before its coder starts never runs, and the worktree its queued event opens goes again", async () => {
  const w = await world({ domo: [dispatch], coders: [[implement()]] });
  w.d.send("go");
  await w.d.domo.step.worker();
  const [task] = w.d.ctx.ledger.list();
  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  await w.d.discardTask(task!.id);
  await w.settle();

  expect(w.runtimes.coders[w.d.coders.indexOf(coder)]!.runs).toHaveLength(0);
  expect(coder.read.events({ status: "dead" })).toEqual([]);
  expect(w.d.ctx.ledger.get(task!.id)).toMatchObject({ status: "closed", closePending: false });
  expect(existsSync(join(w.config.workspacesDir, "tasks", "app", task!.id.slice(5)))).toBe(false);
});

test("the last error is the latest run's across coder and verifier: a failed rework after a rejection shows", async () => {
  const w = await world({
    domo: [dispatch],
    coders: [[implement("other.txt"), { calls: [{ tool: "no_such_tool", callId: "x1" }] }]],
    verifier: [verifyScript("rejected")],
  });
  w.d.send("go");
  await w.d.domo.step.worker();
  const [task] = w.d.ctx.ledger.list();
  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  await coder.step.worker();
  w.clock.advance(1_000);
  await w.d.verifier.step.worker();
  expect(w.d.ctx.ledger.get(task!.id)!.receipt!.verdict).toBe("rejected");
  w.clock.advance(1_000);
  await coder.step.worker();
  await w.d.sync();

  expect(w.d.state().tasks.find((t) => t.id === task!.id)!.pulse!.lastError).toContain("no_such_tool");
});

test("domo thinking before it calls a tool or speaks shows as Thinking, and its reply clears it", async () => {
  const w = await world({ domo: [{ reasoning: "the user wants", text: "Hello." }] });
  const events = record(w);
  w.d.send("hi");
  await w.settle();
  const [thinking, cleared] = labels(events);
  expect(thinking).toBe("Thinking");
  expect(cleared).toBeNull();
  expect(labels(events)).toHaveLength(2);
});

test("ready_to_merge tasks report baseAhead on pulse once base moves past verification, and omit it at 0", async () => {
  const w = await world({ domo: [dispatch], coders: [[implement()]], verifier: [verifyScript()] });
  w.d.send("go");
  await w.settle();

  const [task] = w.d.ctx.ledger.list();
  const view = () => w.d.state().tasks.find((t) => t.id === task!.id)!;
  expect(view().status).toBe("ready_to_merge");
  expect(view().pulse?.baseAhead).toBeUndefined();

  const repo = w.config.repos.app!.path;
  writeFileSync(join(repo, "upstream-1.txt"), "1\n");
  await sh(["git", "add", "-A"], repo);
  await sh(["git", "commit", "-qm", "upstream 1"], repo);
  writeFileSync(join(repo, "upstream-2.txt"), "2\n");
  await sh(["git", "add", "-A"], repo);
  await sh(["git", "commit", "-qm", "upstream 2"], repo);
  await w.d.sync();

  expect(view().pulse?.baseAhead).toBe(2);
});

test("external read tool labels identify GitHub actions without leaking URLs", () => {
  expect(toolLabel("gh_issues", { repo: "app" })).toBe("Listing issues in app");
  expect(toolLabel("gh_prs", { repo: "app" })).toBe("Listing PRs in app");
  expect(toolLabel("gh_issue", { repo: "app", number: "60" })).toBe("Reading issue #60 in app");
  expect(toolLabel("gh_pr", { repo: "app", number: "71" })).toBe("Reading PR #71 in app");
  const webLabel = toolLabel("fetch_url", { url: "https://example.com/secret?token=abc" });
  expect(webLabel).toBe("Reading a web page");
  expect(webLabel).not.toContain("example.com");
});

test("pulse reports runningOn during a teammate run and queuedOn for pending/pinned teammate turns", async () => {
  let releaseA = () => {};
  const gateA = new Promise<void>((r) => (releaseA = r));
  const w = await world({
    config: {
      teammates: [{ name: "alice", description: "Backend", runtime: "pi", model: { provider: "x", modelId: "x" } }],
    },
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { repo: "app", title: "first", instruction: "one", worker: "alice" } }] },
      { calls: [{ tool: "dispatch_task", callId: "d2", args: { repo: "app", title: "second", instruction: "two", worker: "alice" } }] },
    ],
    coders: [[{ gate: gateA, ...implement("feature.txt", "a") }, implement("feature.txt", "b")]],
    verifier: [verifyScript(), verifyScript()],
  });
  const viewByTitle = (title: string) => w.d.state().tasks.find((t) => t.title === title)!;

  w.d.send("go 1");
  await w.d.domo.step.worker();
  await w.d.sync();
  // Assigned to alice's inbox, not started running yet -> queuedOn: "alice".
  expect(viewByTitle("first").status).toBe("active");
  expect(viewByTitle("first").pulse?.queuedOn).toBe("alice");
  expect(viewByTitle("first").pulse?.runningOn).toBeUndefined();

  const runningA = w.d.coders[0]!.step.worker();
  await w.runtimes.coders[0]!.started(1);
  await w.d.sync();
  expect(viewByTitle("first").pulse?.runningOn).toBe("alice");
  expect(viewByTitle("first").pulse?.queuedOn).toBeUndefined();

  w.d.send("go 2");
  await w.d.domo.step.worker();
  await w.d.sync();
  // Pinned to busy alice -> queued with queuedOn: "alice".
  expect(viewByTitle("second").status).toBe("queued");
  expect(viewByTitle("second").pulse?.queuedOn).toBe("alice");
  expect(viewByTitle("second").pulse?.runningOn).toBeUndefined();

  releaseA();
  await runningA;
  await w.settle();
  expect(viewByTitle("first").status).toBe("ready_to_merge");
  expect(viewByTitle("first").pulse?.runningOn).toBeUndefined();
  expect(viewByTitle("first").pulse?.queuedOn).toBeUndefined();
  expect(viewByTitle("second").status).toBe("ready_to_merge");
});
