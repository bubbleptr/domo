import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "../src/transport/server.ts";
import type { TasksInspection } from "../src/protocol.ts";
import { cleanup, implement, world, type Script } from "./support.ts";

afterEach(cleanup);

async function served(coder: Script[]) {
  const dir = mkdtempSync(join(tmpdir(), "domo-mcp-"));
  const sock = join(dir, "d.sock");
  const w = await world({ config: { coders: 1, experimental: { mcp: true } }, coders: [coder] });
  const srv = serve(w.d, { unix: sock });
  const json = async <T>(method: string, path: string, b?: unknown): Promise<{ status: number; body: T }> => {
    const r = await fetch(`http://d${path}`, {
      method,
      unix: sock,
      ...(b === undefined ? {} : { body: JSON.stringify(b), headers: { "content-type": "application/json" } }),
    });
    return { status: r.status, body: (await r.json()) as T };
  };
  return {
    w,
    json,
    close() {
      srv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("an MCP task runs, takes an answer to its question, and reports to the desktop without waking domo", async () => {
  const s = await served([
    { calls: [{ tool: "ask_user", callId: "q1", args: { question: "Both presets?" } }] },
    implement("feature.txt", "c1", { summary: "Added feature.txt." }),
  ]);
  try {
    const empty = await s.json<TasksInspection>("GET", "/tasks");
    expect(empty.status).toBe(200);
    expect(empty.body.teammates.map((t) => t.name)).toEqual([s.w.config.teammates[0]!.name]);
    expect(empty.body.tasks).toEqual([]);

    const made = await s.json<{ taskId: string; worker: string | null }>("POST", "/tasks", { title: "Add feature", instruction: "create feature.txt" });
    expect(made.status).toBe(201);
    expect(made.body.taskId).toMatch(/^task:[0-9a-f]{8}$/);
    await s.w.settle();

    const asking = await s.json<TasksInspection>("GET", "/tasks");
    const [task] = asking.body.tasks;
    expect(task!.status).toBe("awaiting_user");
    expect(task!.openDecisions).toHaveLength(1);
    expect(task!.openDecisions[0]!.chatSettles).toBe(true);
    expect(s.w.d.state().tasks.find((t) => t.id === made.body.taskId)!.via).toBe("mcp");
    expect(task!.openDecisions[0]!.question).toBe("Both presets?");
    expect(s.w.d.state().openDecisions!.map((c) => c.data?.id)).toContain(task!.openDecisions[0]!.id);

    const answered = await s.json<unknown>("POST", `/decisions/${encodeURIComponent(task!.openDecisions[0]!.id)}/answer`, { text: "Yes, both." });
    expect(answered.status).toBe(200);
    await s.w.settle();

    expect(s.w.d.ctx.ledger.get(made.body.taskId)!.status).toBe("in_review");
    const reports = s.w.d.domo.read.events().filter((e) => (e.payload as { type?: string } | null)?.type === "task_report");
    expect(reports).toEqual([]);
    expect(s.w.runtimes.domo.runs).toHaveLength(0);
    expect(s.w.notified.some((b) => b.includes("Add feature"))).toBe(true);
    expect(s.w.d.state().feed.some((i) => i.kind === "notice" && i.body.includes("In review · Add feature"))).toBe(true);

    const more = await s.json<{ queued: boolean }>("POST", `/tasks/${made.body.taskId}/append`, { instruction: "also add a README line" });
    expect(more.status).toBe(200);
    expect(more.body.queued).toBe(true);
    expect(s.w.d.ctx.ledger.get(made.body.taskId)!.status).toBe("active");
  } finally {
    s.close();
  }
});

test("the MCP endpoints stay off until Settings turns the experimental switch on, without a restart", async () => {
  const ds = { provider: "deepseek", modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" };
  const w = await world({ config: { teammates: [{ name: "coder-1", runtime: "pi" }], models: { domo: ds, coder: ds } } });
  const dir = mkdtempSync(join(tmpdir(), "domo-mcp-off-"));
  const sock = join(dir, "d.sock");
  const srv = serve(w.d, { unix: sock });
  const call = async (method: string, path: string, b?: unknown) => {
    const r = await fetch(`http://d${path}`, { method, unix: sock, ...(b === undefined ? {} : { body: JSON.stringify(b) }) });
    return { status: r.status, body: (await r.json()) as { error?: string } };
  };
  try {
    expect(w.d.settings.view().config.experimental).toEqual({ mcp: false });
    for (const [method, path, b] of [
      ["GET", "/tasks"],
      ["POST", "/tasks", { title: "x", instruction: "y" }],
      ["POST", "/tasks/task:00000000/append", { instruction: "y" }],
      ["POST", "/decisions/card:x/answer", { text: "y" }],
    ] as const) {
      const r = await call(method, path, b);
      expect(r.status).toBe(409);
      expect(r.body.error).toContain("Settings → Computer");
    }
    expect(w.d.ctx.ledger.list()).toEqual([]);

    const view = w.d.settings.view().config;
    expect(w.d.settings.save({ ...view, experimental: { mcp: true } })).toEqual({ errors: [], restartRequired: false });
    expect((await call("GET", "/tasks")).status).toBe(200);
    // A save that leaves the field out keeps it.
    const { experimental: _, ...rest } = w.d.settings.view().config;
    expect(w.d.settings.save(rest).restartRequired).toBe(false);
    expect((await call("GET", "/tasks")).status).toBe(200);
    expect(w.d.settings.save({ ...rest, experimental: { mcp: false } }).restartRequired).toBe(false);
    expect((await call("GET", "/tasks")).status).toBe(409);
  } finally {
    srv.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a task domo dispatches still reports to the canvas and carries no via", async () => {
  const w = await world({
    config: { coders: 1 },
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "Add feature", instruction: "create feature.txt" } }] },
      { calls: [{ tool: "notify", callId: "n1", args: { body: "Done." } }] },
    ],
    coders: [[implement("feature.txt", "c1")]],
  });
  w.d.send("add a feature file");
  await w.settle();
  const reports = w.d.domo.read.events().filter((e) => (e.payload as { type?: string } | null)?.type === "task_report");
  expect(reports).toHaveLength(1);
  expect(w.d.state().tasks[0]!.via).toBeUndefined();
});

test("the MCP endpoints refuse card-only decisions, unknown teammates, bad bodies and closed tasks", async () => {
  const s = await served([]);
  try {
    let approved = false;
    await s.w.d.ctx.decisions.raise({
      body: "Approve?",
      origin: { channel: "desktop" },
      card: {
        id: "card:priv",
        kind: "confirm",
        tag: "Approval",
        tone: "attention",
        subject: "Rotate token",
        agent: "coder-1",
        taskId: null,
        offers: { approve: { label: "Allow" }, deny: { label: "Deny" }, reply: { label: "Send" } },
        chatSettles: false,
        evidence: { kind: "generic", summary: "Card-only" },
      },
      handler: {
        approve: async () => void (approved = true),
        reply: async () => void (approved = true),
      },
    });
    const refused = await s.json<{ error: string }>("POST", "/decisions/card:priv/answer", { text: "approve" });
    expect(refused.status).toBe(409);
    expect(approved).toBe(false);
    expect((await s.json("POST", "/decisions/card:priv/answer", {})).status).toBe(400);

    expect((await s.json("POST", "/tasks", { title: "x" })).status).toBe(400);
    expect((await s.json("POST", "/tasks", { title: " ", instruction: "y" })).status).toBe(400);
    expect((await s.json("POST", "/tasks", { title: "x", instruction: "y", attachments: ["nope"] })).status).toBe(400);
    const unknown = await s.json<{ error: string }>("POST", "/tasks", { title: "x", instruction: "y", worker: "nobody" });
    expect(unknown.status).toBe(409);
    expect(unknown.body.error).toContain("No teammate nobody");

    const made = await s.json<{ taskId: string }>("POST", "/tasks", { title: "x", instruction: "y" });
    expect((await s.json("POST", `/tasks/${made.body.taskId}/append`, {})).status).toBe(400);
    await s.w.d.discardTask(made.body.taskId);
    expect((await s.json("POST", `/tasks/${made.body.taskId}/append`, { instruction: "z" })).status).toBe(409);
    expect((await s.json<TasksInspection>("GET", "/tasks")).body.tasks).toEqual([]);
    expect((await s.json<TasksInspection>("GET", "/tasks?includeClosed=1")).body.tasks).toHaveLength(1);
  } finally {
    s.close();
  }
});
