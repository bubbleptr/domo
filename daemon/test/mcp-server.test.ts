import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DomodClient } from "../src/mcp/client.ts";
import { mcpServer } from "../src/mcp/server.ts";
import { serve } from "../src/transport/server.ts";
import { cleanup, implement, world, type Script } from "./support.ts";

afterEach(cleanup);

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };

async function connected(domod: DomodClient) {
  const server = mcpServer(domod);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as ToolResult;
  const data = <T>(r: ToolResult): T => JSON.parse(r.content[0]!.text) as T;
  return { client, call, data, close: () => client.close() };
}

async function withDomod(coder: Script[]) {
  const dir = mkdtempSync(join(tmpdir(), "domo-mcp-"));
  const sock = join(dir, "d.sock");
  const w = await world({ config: { coders: 1 }, coders: [coder] });
  const srv = serve(w.d, { unix: sock });
  const mcp = await connected(new DomodClient({ unix: sock }));
  return {
    w,
    sock,
    ...mcp,
    async close() {
      await mcp.close();
      srv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

type Waited = { outcome: "settled" | "timeout"; task: { status: string; summary: string | null; artifacts: { path: string }[]; openDecisions: { id: string; question?: string }[] } };

test("exposes exactly the six task tools", async () => {
  const s = await withDomod([]);
  try {
    const { tools } = await s.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["answer_question", "append_task", "dispatch_task", "inspect_tasks", "list_decisions", "wait_task"]);
  } finally {
    await s.close();
  }
});

test("dispatch, wait for the question, answer it, and wait for the delivery with its artifacts", async () => {
  const s = await withDomod([
    { calls: [{ tool: "ask_user", callId: "q1", args: { question: "Both presets?" } }] },
    implement("shot.txt", "c1", { summary: "Fixed both.", artifacts: [{ path: "shot.txt", label: "Shot" }] }),
  ]);
  try {
    const team = s.data<{ teammates: { name: string }[] }>(await s.call("inspect_tasks"));
    expect(team.teammates).toHaveLength(1);

    const made = s.data<{ taskId: string }>(await s.call("dispatch_task", { title: "Fix contrast", instruction: "fix it" }));
    expect(made.taskId).toMatch(/^task:[0-9a-f]{8}$/);

    const asking = s.call("wait_task", { taskId: made.taskId, timeoutSec: 10 });
    await s.w.settle();
    const q = s.data<Waited>(await asking);
    expect(q.outcome).toBe("settled");
    expect(q.task.status).toBe("awaiting_user");
    expect(q.task.openDecisions[0]!.question).toBe("Both presets?");

    const listed = s.data<{ decisions: { id: string; taskId: string }[] }>(await s.call("list_decisions"));
    expect(listed.decisions.map((d) => d.id)).toEqual([q.task.openDecisions[0]!.id]);

    const answered = await s.call("answer_question", { decisionId: q.task.openDecisions[0]!.id, text: "Yes, both." });
    expect(answered.isError).toBeFalsy();

    // The ledger can still say awaiting_user right after the answer; with no open question that is not a stop.
    const delivering = s.call("wait_task", { taskId: made.taskId, timeoutSec: 10 });
    await s.w.settle();
    const done = s.data<Waited>(await delivering);
    expect(done.outcome).toBe("settled");
    expect(done.task.status).toBe("in_review");
    expect(done.task.summary).toBe("Fixed both.");
    expect(existsSync(done.task.artifacts[0]!.path)).toBe(true);

    const more = await s.call("append_task", { taskId: made.taskId, instruction: "smaller radius" });
    expect(more.isError).toBeFalsy();
  } finally {
    await s.close();
  }
});

test("wait_task times out on a task still running and refuses an unknown task", async () => {
  const s = await withDomod([]);
  try {
    const made = s.data<{ taskId: string }>(await s.call("dispatch_task", { title: "Slow", instruction: "take a while" }));
    const r = s.data<Waited>(await s.call("wait_task", { taskId: made.taskId, timeoutSec: 1 }));
    expect(r.outcome).toBe("timeout");

    const unknown = await s.call("wait_task", { taskId: "task:00000000", timeoutSec: 1 });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0]!.text).toContain("No task task:00000000");
  } finally {
    await s.close();
  }
});

test("domod errors come back as tool errors", async () => {
  const s = await withDomod([]);
  try {
    const bad = await s.call("dispatch_task", { title: "x", instruction: "y", worker: "nobody" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toContain("No teammate nobody");
  } finally {
    await s.close();
  }
  const down = await connected(new DomodClient({ unix: join(tmpdir(), "domo-missing-socket", "d.sock") }));
  try {
    const r = await down.call("inspect_tasks");
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("Domo isn't running");
  } finally {
    await down.close();
  }
});

test("`main.ts mcp` speaks MCP over stdio and never starts a daemon", async () => {
  const home = mkdtempSync(join(tmpdir(), "domo-mcp-home-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dir, "..", "src", "main.ts"), "mcp"],
    env: { PATH: process.env.PATH ?? "", DOMO_HOME: home },
    stderr: "ignore",
  });
  const client = new Client({ name: "test", version: "0" });
  try {
    await client.connect(transport);
    expect((await client.listTools()).tools).toHaveLength(6);
    const r = (await client.callTool({ name: "inspect_tasks", arguments: {} })) as ToolResult;
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("Domo isn't running");
    expect(existsSync(join(home, "domod.pid"))).toBe(false);
    expect(existsSync(join(home, "domo.sock"))).toBe(false);
    expect(existsSync(join(home, "token"))).toBe(false);
  } finally {
    await client.close();
    rmSync(home, { recursive: true, force: true });
  }
});
