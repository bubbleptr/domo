import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { DomodClient } from "../src/mcp/client.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { serve } from "../src/transport/server.ts";
import { cleanup, implement, world, type Script } from "./support.ts";

afterEach(cleanup);

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };

/** A client on `era`: the default is a 2025-era client such as today's Claude Code; `modern` pins 2026-07-28. */
async function connected(domod: DomodClient, era: "legacy" | "modern" = "legacy") {
  const [a, b] = InMemoryTransport.createLinkedPair();
  serveMcp(domod, a);
  const client = new Client({ name: "test", version: "0" }, era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {});
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as ToolResult;
  const data = <T>(r: ToolResult): T => JSON.parse(r.content[0]!.text) as T;
  return { client, call, data, close: () => client.close() };
}

async function withDomod(coder: Script[], o: { stallNudgeMs?: number; era?: "legacy" | "modern" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "domo-mcp-"));
  const sock = join(dir, "d.sock");
  const w = await world({ config: { coders: 1, experimental: { mcp: true } }, coders: [coder], ...o });
  const srv = serve(w.d, { unix: sock });
  const mcp = await connected(new DomodClient({ unix: sock }), o.era);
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

test("a 2026-07-28 client gets the same six tools, the instructions, and working calls", async () => {
  const s = await withDomod([], { era: "modern" });
  try {
    expect(s.client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    expect(s.client.getInstructions()).toContain("dispatch_task");
    const { tools } = await s.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["answer_question", "append_task", "dispatch_task", "inspect_tasks", "list_decisions", "wait_task"]);
    const made = s.data<{ taskId: string }>(await s.call("dispatch_task", { title: "Slow", instruction: "take a while" }));
    const r = s.data<Waited>(await s.call("wait_task", { taskId: made.taskId, timeoutSec: 1 }));
    expect(r.outcome).toBe("timeout");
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

test("wait_task keeps waiting through a stall that domod's nudge recovers", async () => {
  const s = await withDomod([{}, implement("late.txt", "c1", { summary: "Delivered after the nudge." })], { stallNudgeMs: 5_000 });
  try {
    const made = s.data<{ taskId: string }>(await s.call("dispatch_task", { title: "Quiet", instruction: "do it" }));
    await s.w.settle();
    // Stalled before the nudge is not a stop: the wait runs out instead of returning.
    const early = s.data<Waited & { task: { stalled: boolean } }>(await s.call("wait_task", { taskId: made.taskId, timeoutSec: 1 }));
    expect(early.outcome).toBe("timeout");
    expect(early.task.stalled).toBe(true);
    const waiting = s.call("wait_task", { taskId: made.taskId, timeoutSec: 10 });
    s.w.clock.advance(5_000);
    await s.w.settle();
    const r = s.data<Waited>(await waiting);
    expect(r.outcome).toBe("settled");
    expect(r.task.status).toBe("in_review");
    expect(r.task.summary).toBe("Delivered after the nudge.");
  } finally {
    await s.close();
  }
});

test("the client reaches domod on DOMO_PORT with the bearer token", async () => {
  const w = await world({ config: { coders: 1, experimental: { mcp: true } } });
  const home = mkdtempSync(join(tmpdir(), "domo-mcp-port-"));
  writeFileSync(join(home, "token"), "t0k3n\n");
  const srv = serve(w.d, { port: 0, token: "t0k3n" });
  try {
    const mcp = await connected(new DomodClient({ port: srv.port!, tokenFile: join(home, "token") }));
    const r = await mcp.call("inspect_tasks");
    expect(r.isError).toBeFalsy();
    await mcp.close();
  } finally {
    srv.stop(true);
    rmSync(home, { recursive: true, force: true });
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

test("wait_task keeps its deadline when domod holds the socket but never answers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "domo-mcp-hung-"));
  const sock = join(dir, "d.sock");
  // Accepts connections and reads requests, like a paused domod, but never writes a byte back.
  const hung = Bun.listen({ unix: sock, socket: { data() {} } });
  const mcp = await connected(new DomodClient({ unix: sock }));
  try {
    const started = Date.now();
    const r = await mcp.call("wait_task", { taskId: "task:00000000", timeoutSec: 1 });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("didn't answer within 1s");
  } finally {
    await mcp.close();
    hung.stop(true);
    rmSync(dir, { recursive: true, force: true });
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

test("`main.ts mcp` finds the running domod under DOMO_HOME and leaves its socket alone", async () => {
  const w = await world({ config: { coders: 1, experimental: { mcp: true } } });
  const home = mkdtempSync(join(tmpdir(), "domo-mcp-live-"));
  const sock = join(home, "domo.sock");
  const srv = serve(w.d, { unix: sock });
  const client = new Client({ name: "test", version: "0" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dir, "..", "src", "main.ts"), "mcp"],
        env: { PATH: process.env.PATH ?? "", DOMO_HOME: home },
        stderr: "ignore",
      }),
    );
    const r = (await client.callTool({ name: "inspect_tasks", arguments: {} })) as ToolResult;
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(r.content[0]!.text).teammates).toHaveLength(1);
    expect(existsSync(join(home, "domod.pid"))).toBe(false);
    expect((await fetch("http://d/tasks", { unix: sock })).status).toBe(200);
  } finally {
    await client.close();
    srv.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

test("`main.ts mcp` answers a 2026-07-28 client over stdio", async () => {
  const home = mkdtempSync(join(tmpdir(), "domo-mcp-modern-"));
  const client = new Client({ name: "test", version: "0" }, { versionNegotiation: { mode: "auto" } });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dir, "..", "src", "main.ts"), "mcp"],
        env: { PATH: process.env.PATH ?? "", DOMO_HOME: home },
        stderr: "ignore",
      }),
    );
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    expect((await client.listTools()).tools).toHaveLength(6);
  } finally {
    await client.close();
    rmSync(home, { recursive: true, force: true });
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
