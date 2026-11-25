import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { CancelTaskResultV2Schema, CreateTaskResultV2Schema, GetTaskResultV2Schema } from "@modelcontextprotocol/ext-tasks/core/v2";
import { DomodClient } from "../src/mcp/client.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { serve } from "../src/transport/server.ts";
import { cleanup, implement, world, type Script } from "./support.ts";

afterEach(cleanup);

const TASKS = "io.modelcontextprotocol/tasks";

type Caps = { tasks?: boolean; elicitation?: boolean };
type Rpc = { result?: Record<string, unknown>; error?: { code: number; message: string } };

/**
 * A 2026-07-28 client on raw JSON-RPC: the SDK client rejects `resultType: "task"`, and these tests check the wire.
 * Every request carries the per-request envelope with the capabilities `caps` declares.
 */
async function modern(domod: DomodClient, caps: Caps) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const handle = serveMcp(domod, a);
  const pending = new Map<number, (m: Rpc) => void>();
  b.onmessage = (m) => {
    const msg = m as Rpc & { id?: number };
    if (typeof msg.id === "number") pending.get(msg.id)?.(msg);
  };
  await b.start();
  const capabilities = {
    ...(caps.tasks ? { extensions: { [TASKS]: {} } } : {}),
    ...(caps.elicitation ? { elicitation: { form: {} } } : {}),
  };
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "test", version: "0" },
    "io.modelcontextprotocol/clientCapabilities": capabilities,
  };
  let id = 0;
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Rpc>((resolve) => {
      const n = ++id;
      pending.set(n, resolve);
      void b.send({ jsonrpc: "2.0", id: n, method, params: { ...params, _meta: meta } });
    });
  const tool = (name: string, args: Record<string, unknown>) => rpc("tools/call", { name, arguments: args });
  /** The JSON a tool result or a completed task's result carries in its text content. */
  const text = <T>(r: Record<string, unknown>): T => JSON.parse((r.content as { text: string }[])[0]!.text) as T;
  return { rpc, tool, text, close: () => handle.close() };
}

async function withDomod(coder: Script[], caps: Caps, o: { stallNudgeMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "domo-mcp-tasks-"));
  const sock = join(dir, "d.sock");
  const w = await world({ config: { coders: 1, experimental: { mcp: true } }, coders: [coder], ...o });
  const srv = serve(w.d, { unix: sock });
  const mcp = await modern(new DomodClient({ unix: sock }), caps);
  return {
    w,
    ...mcp,
    async close() {
      await mcp.close();
      srv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

type Waited = { outcome: "settled" | "timeout"; task: { taskId: string; status: string; summary: string | null; openDecisions: { id: string }[] } };

test("server/discover advertises the tasks extension", async () => {
  const s = await withDomod([], {});
  try {
    const r = await s.rpc("server/discover");
    expect((r.result!.capabilities as { extensions: Record<string, unknown> }).extensions[TASKS]).toEqual({});
  } finally {
    await s.close();
  }
});

test("wait_task returns a task that completes with the delivery, and settles at once when there is nothing to wait for", async () => {
  const s = await withDomod([implement("feature.txt", "c1", { summary: "Added feature.txt." })], { tasks: true });
  try {
    const made = s.text<{ taskId: string }>((await s.tool("dispatch_task", { title: "Add feature", instruction: "create it" })).result!);

    const created = (await s.tool("wait_task", { taskId: made.taskId })).result!;
    const task = CreateTaskResultV2Schema.parse(created);
    expect(task.ttlMs).toBeNull();
    expect(task.status).toBe("working");

    const working = GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: task.taskId })).result);
    expect(working.status).toBe("working");

    await s.w.settle();
    const done = GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: task.taskId })).result);
    expect(done.status).toBe("completed");
    if (done.status !== "completed") throw new Error("unreachable");
    // The result is what wait_task would have returned synchronously.
    const waited = s.text<Waited>(done.result);
    expect(waited.outcome).toBe("settled");
    expect(waited.task.status).toBe("in_review");
    expect(waited.task.summary).toBe("Added feature.txt.");

    // A task that already needs the caller is answered in the call itself, not with a task.
    const again = (await s.tool("wait_task", { taskId: made.taskId })).result!;
    expect(again.resultType).not.toBe("task");
    expect(s.text<Waited>(again).task.status).toBe("in_review");
  } finally {
    await s.close();
  }
});

test("append_task then wait_task waits for the new round, not the earlier delivery", async () => {
  const s = await withDomod(
    [implement("one.txt", "c1", { summary: "First." }), implement("two.txt", "c2", { summary: "Second." })],
    { tasks: true },
  );
  try {
    const made = s.text<{ taskId: string }>((await s.tool("dispatch_task", { title: "Two rounds", instruction: "one" })).result!);
    await s.w.settle();
    await s.tool("append_task", { taskId: made.taskId, instruction: "two" });

    const created = (await s.tool("wait_task", { taskId: made.taskId })).result!;
    expect(created.resultType).toBe("task");
    const task = CreateTaskResultV2Schema.parse(created);

    await s.w.settle();
    const done = GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: task.taskId })).result);
    if (done.status !== "completed") throw new Error(`expected completed, got ${done.status}`);
    expect(s.text<Waited>(done.result).task.summary).toBe("Second.");
  } finally {
    await s.close();
  }
});

test("without elicitation, a teammate's question completes the wait so answer_question can reply", async () => {
  const s = await withDomod([{ calls: [{ tool: "ask_user", callId: "q1", args: { question: "Both presets?" } }] }], { tasks: true });
  try {
    const made = s.text<{ taskId: string }>((await s.tool("dispatch_task", { title: "Ask", instruction: "ask first" })).result!);
    const task = CreateTaskResultV2Schema.parse((await s.tool("wait_task", { taskId: made.taskId })).result);
    await s.w.settle();
    const done = GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: task.taskId })).result);
    if (done.status !== "completed") throw new Error(`expected completed, got ${done.status}`);
    const waited = s.text<Waited>(done.result);
    expect(waited.task.status).toBe("awaiting_user");
    expect(waited.task.openDecisions).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test("tasks/cancel stops the wait and leaves the Domo task running", async () => {
  const s = await withDomod([], { tasks: true });
  try {
    const made = s.text<{ taskId: string }>((await s.tool("dispatch_task", { title: "Slow", instruction: "take a while" })).result!);
    const task = CreateTaskResultV2Schema.parse((await s.tool("wait_task", { taskId: made.taskId })).result);
    const before = s.w.d.state().tasks.find((t) => t.id === made.taskId)!.status;

    const cancelled = await s.rpc("tasks/cancel", { taskId: task.taskId });
    CancelTaskResultV2Schema.parse(cancelled.result);
    expect(s.w.d.state().tasks.find((t) => t.id === made.taskId)!.status).toBe(before);
  } finally {
    await s.close();
  }
});

test("tasks/get refuses a handle it never issued", async () => {
  const s = await withDomod([], { tasks: true });
  try {
    expect((await s.rpc("tasks/get", { taskId: "nonsense" })).error).toBeDefined();
    expect((await s.rpc("tasks/get", { taskId: "wait:task:00000000:00000000" })).error!.message).toContain("No task task:00000000");
  } finally {
    await s.close();
  }
});

test("a 2026-07-28 client that does not declare tasks keeps the blocking wait_task", async () => {
  const s = await withDomod([], {});
  try {
    const made = s.text<{ taskId: string }>((await s.tool("dispatch_task", { title: "Slow", instruction: "take a while" })).result!);
    const r = (await s.tool("wait_task", { taskId: made.taskId, timeoutSec: 1 })).result!;
    expect(r.resultType).not.toBe("task");
    expect(s.text<Waited>(r).outcome).toBe("timeout");
  } finally {
    await s.close();
  }
});

test("a finished wait keeps its result through rework, and the next wait is a different task", async () => {
  const s = await withDomod(
    [implement("one.txt", "c1", { summary: "First." }), implement("two.txt", "c2", { summary: "Second." })],
    { tasks: true },
  );
  try {
    const made = s.text<{ taskId: string }>((await s.tool("dispatch_task", { title: "Two rounds", instruction: "one" })).result!);
    const first = CreateTaskResultV2Schema.parse((await s.tool("wait_task", { taskId: made.taskId })).result);
    await s.w.settle();
    expect(GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: first.taskId })).result).status).toBe("completed");

    await s.tool("append_task", { taskId: made.taskId, instruction: "two" });
    const second = CreateTaskResultV2Schema.parse((await s.tool("wait_task", { taskId: made.taskId })).result);
    expect(second.taskId).not.toBe(first.taskId);

    // Terminal states do not change: the first wait still reports the first delivery.
    const still = GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: first.taskId })).result);
    if (still.status !== "completed") throw new Error(`expected completed, got ${still.status}`);
    expect(s.text<Waited>(still.result).task.summary).toBe("First.");
  } finally {
    await s.close();
  }
});

test("a cancelled wait reports cancelled, even after the teammate delivers", async () => {
  const s = await withDomod([implement("feature.txt", "c1", { summary: "Done." })], { tasks: true });
  try {
    const made = s.text<{ taskId: string }>((await s.tool("dispatch_task", { title: "Add", instruction: "do it" })).result!);
    const task = CreateTaskResultV2Schema.parse((await s.tool("wait_task", { taskId: made.taskId })).result);
    await s.rpc("tasks/cancel", { taskId: task.taskId });
    await s.w.settle();
    expect(GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: task.taskId })).result).status).toBe("cancelled");
  } finally {
    await s.close();
  }
});

test("a wait ends once a stall outlasts Domo's one nudge and needs the user's follow-up", async () => {
  const s = await withDomod([{}, {}], { tasks: true }, { stallNudgeMs: 5_000 });
  try {
    const made = s.text<{ taskId: string }>((await s.tool("dispatch_task", { title: "Quiet", instruction: "do it" })).result!);
    const task = CreateTaskResultV2Schema.parse((await s.tool("wait_task", { taskId: made.taskId })).result);
    await s.w.settle();
    // Stalled before the nudge is not a stop: Domo may still recover it.
    expect(GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: task.taskId })).result).status).toBe("working");
    s.w.clock.advance(5_000);
    await s.w.settle();
    s.w.clock.advance(5_000);
    await s.w.settle();
    const done = GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: task.taskId })).result);
    if (done.status !== "completed") throw new Error(`expected completed, got ${done.status}`);
    const waited = s.text<Waited & { task: { needsFollowUp: boolean } }>(done.result);
    expect(waited.task.status).toBe("active");
    expect(waited.task.needsFollowUp).toBe(true);
  } finally {
    await s.close();
  }
});

type Inputs = Record<string, { method: string; params: { message: string; requestedSchema: { properties: Record<string, unknown>; required: string[] } } }>;

/** Raises a card-only Approval on `taskId`, like a kitchen permission request: never answerable from MCP. */
async function raiseApproval(s: Awaited<ReturnType<typeof withDomod>>, taskId: string) {
  await s.w.d.ctx.decisions.raise({
    body: "Approve external token rotation?",
    origin: { channel: "desktop" },
    card: {
      id: "card:priv",
      kind: "confirm",
      tag: "Approval",
      tone: "attention",
      subject: "Rotate token",
      agent: "coder-1",
      taskId,
      offers: { approve: { label: "Allow" }, deny: { label: "Deny" } },
      chatSettles: false,
      evidence: { kind: "generic", summary: "Card-only confirmation" },
    },
    handler: { approve: async () => {} },
  });
}

test("with elicitation, a teammate's question asks the user through the task and the answer resumes it", async () => {
  const s = await withDomod(
    [
      { calls: [{ tool: "ask_user", callId: "q1", args: { question: "Both presets?" } }] },
      implement("shot.txt", "c1", { summary: "Fixed both." }),
    ],
    { tasks: true, elicitation: true },
  );
  try {
    const made = s.text<{ taskId: string }>((await s.tool("dispatch_task", { title: "Fix contrast", instruction: "fix it" })).result!);
    const task = CreateTaskResultV2Schema.parse((await s.tool("wait_task", { taskId: made.taskId })).result);
    await s.w.settle();
    await raiseApproval(s, made.taskId);

    const asking = GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: task.taskId })).result);
    if (asking.status !== "input_required") throw new Error(`expected input_required, got ${asking.status}`);
    const inputs = asking.inputRequests as Inputs;
    // Only the Question: an Approval card never reaches an MCP client (I-PRM-2).
    expect(Object.keys(inputs)).toHaveLength(1);
    const [questionId] = Object.keys(inputs);
    expect(questionId).not.toBe("card:priv");
    expect(inputs[questionId!]!.method).toBe("elicitation/create");
    expect(inputs[questionId!]!.params.message).toContain("Both presets?");
    expect(inputs[questionId!]!.params.requestedSchema.required).toEqual(["answer"]);

    // The Approval's id in an update goes nowhere; the Question's answer settles it.
    const updated = await s.rpc("tasks/update", {
      taskId: task.taskId,
      inputResponses: {
        "card:priv": { action: "accept", content: { answer: "approve" } },
        [questionId!]: { action: "accept", content: { answer: "Yes, both." } },
      },
    });
    expect(updated.error).toBeUndefined();
    const open = s.w.d.state().openDecisions!.map((c) => c.data?.id);
    expect(open).toContain("card:priv");
    expect(open).not.toContain(questionId);

    await s.w.settle();
    const done = GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: task.taskId })).result);
    if (done.status !== "completed") throw new Error(`expected completed, got ${done.status}`);
    expect(s.text<Waited>(done.result).task.summary).toBe("Fixed both.");
  } finally {
    await s.close();
  }
});

test("declining the question completes the wait instead of asking again, and leaves the question open", async () => {
  const s = await withDomod([{ calls: [{ tool: "ask_user", callId: "q1", args: { question: "Both presets?" } }] }], { tasks: true, elicitation: true });
  try {
    const made = s.text<{ taskId: string }>((await s.tool("dispatch_task", { title: "Ask", instruction: "ask first" })).result!);
    const task = CreateTaskResultV2Schema.parse((await s.tool("wait_task", { taskId: made.taskId })).result);
    await s.w.settle();
    const asking = GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: task.taskId })).result);
    if (asking.status !== "input_required") throw new Error(`expected input_required, got ${asking.status}`);
    const [questionId] = Object.keys(asking.inputRequests);

    await s.rpc("tasks/update", { taskId: task.taskId, inputResponses: { [questionId!]: { action: "decline" } } });
    const done = GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: task.taskId })).result);
    if (done.status !== "completed") throw new Error(`expected completed, got ${done.status}`);
    expect(s.text<Waited>(done.result).task.openDecisions.map((d) => d.id)).toEqual([questionId!]);
  } finally {
    await s.close();
  }
});

test("a question already open when the wait starts still goes to the user, until they decline or cancel", async () => {
  const s = await withDomod([{ calls: [{ tool: "ask_user", callId: "q1", args: { question: "Both presets?" } }] }], { tasks: true, elicitation: true });
  try {
    const made = s.text<{ taskId: string }>((await s.tool("dispatch_task", { title: "Ask", instruction: "ask first" })).result!);
    await s.w.settle();

    const first = CreateTaskResultV2Schema.parse((await s.tool("wait_task", { taskId: made.taskId })).result);
    const asking = GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: first.taskId })).result);
    if (asking.status !== "input_required") throw new Error(`expected input_required, got ${asking.status}`);

    // A headless client cancels on input_required; that must not bring the same form back on the next wait.
    await s.rpc("tasks/cancel", { taskId: first.taskId });
    const after = (await s.tool("wait_task", { taskId: made.taskId })).result!;
    expect(after.resultType).not.toBe("task");
    expect(s.text<Waited>(after).task.status).toBe("awaiting_user");
  } finally {
    await s.close();
  }
});

test("after a decline, the next wait on the same question settles at once", async () => {
  const s = await withDomod([{ calls: [{ tool: "ask_user", callId: "q1", args: { question: "Both presets?" } }] }], { tasks: true, elicitation: true });
  try {
    const made = s.text<{ taskId: string }>((await s.tool("dispatch_task", { title: "Ask", instruction: "ask first" })).result!);
    await s.w.settle();
    const first = CreateTaskResultV2Schema.parse((await s.tool("wait_task", { taskId: made.taskId })).result);
    const asking = GetTaskResultV2Schema.parse((await s.rpc("tasks/get", { taskId: first.taskId })).result);
    if (asking.status !== "input_required") throw new Error(`expected input_required, got ${asking.status}`);
    const [questionId] = Object.keys(asking.inputRequests);
    await s.rpc("tasks/update", { taskId: first.taskId, inputResponses: { [questionId!]: { action: "decline" } } });

    const after = (await s.tool("wait_task", { taskId: made.taskId })).result!;
    expect(after.resultType).not.toBe("task");
  } finally {
    await s.close();
  }
});
