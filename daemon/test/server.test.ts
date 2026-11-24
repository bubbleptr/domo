import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "../src/transport/server.ts";
import type { DecisionCard, FeedItem, FeedPage, ServerEvent, StateSnapshot } from "../src/protocol.ts";
import { cleanup, implement, world } from "./support.ts";

afterEach(cleanup);

const FIXTURE = join(import.meta.dir, "..", "..", "client", "fixtures", "state.json");

async function served(o?: { extra?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "domo-srv-"));
  const sock = join(dir, "d.sock");
  const w = await world({
    config: { coders: 2 },
    domo: [
      {
        calls: [
          { tool: "dispatch_task", callId: "d1", args: { title: "Add feature file", instruction: "create feature.txt" } },
          { tool: "dispatch_task", callId: "d2", args: { title: "Clean build", instruction: "check if build/ should be removed" } },
          { tool: "notify", callId: "n1", args: { body: "Two tasks are underway." } },
        ],
      },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "**Add feature file** is done: Added feature.txt." } }] },
      ...(o?.extra ? [{ calls: [{ tool: "notify", callId: "n3", args: { body: "**Clean build** is done." } }] }] : []),
    ],
    coders: [
      [implement("feature.txt", "c1", { summary: "Added feature.txt." })],
      [
        { calls: [{ tool: "ask_user", callId: "q1", args: { question: "Should build/ be removed permanently?" } }] },
        ...(o?.extra ? [implement("clean.log", "c2", { summary: "Cleaned build.", artifacts: [{ path: "clean.log", label: "Clean Log" }] })] : []),
      ],
    ],
  });
  const srv = serve(w.d, { unix: sock });
  const req = (method: string, path: string, body?: string | Uint8Array, headers?: Record<string, string>) =>
    fetch(`http://d${path}`, {
      method,
      unix: sock,
      ...(body === undefined ? {} : { body: body as BunFetchRequestInit["body"] }),
      ...(headers ? { headers } : {}),
    });
  const json = async <T>(method: string, path: string, b?: unknown): Promise<{ status: number; body: T }> => {
    const r = await req(method, path, b === undefined ? undefined : JSON.stringify(b), b === undefined ? undefined : { "content-type": "application/json" });
    return { status: r.status, body: (await r.json()) as T };
  };
  return {
    w,
    sock,
    req,
    json,
    close() {
      srv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function stable(state: StateSnapshot, uploadId: string): string {
  const named: Record<string, string> = { "Add feature file": "c57a3762", "Clean build": "f20c258b" };
  const tasks = [...state.tasks].sort((a, b) => named[a.title]!.localeCompare(named[b.title]!));
  let raw = JSON.stringify({ ...state, tasks }, null, 2);
  for (const t of tasks) raw = raw.replaceAll(t.id, `task:${named[t.title]!}`);
  raw = raw.replace(/"at": \d+/g, '"at": 1794992400000');
  raw = raw.replace(/"(createdAt|updatedAt)": \d+/g, '"$1": 1794992400000');
  return raw.replaceAll(uploadId, "0123456789abcdef");
}

test("state fixture shape, uploads, send, ask_user decision settlement, artifacts, feed paging, and discard round-trip over Unix socket", async () => {
  const s = await served({ extra: true });
  try {
    // 1. Uploads validation & storage.
    expect((await s.req("POST", "/uploads?name=empty.txt", new Uint8Array())).status).toBe(400);
    const up = await s.req("POST", "/uploads?name=build.log", new TextEncoder().encode("build log line 1\nok\n"));
    expect(up.status).toBe(201);
    const attachment = (await up.json()) as { id: string; name: string; size: number };
    expect(attachment.name).toBe("build.log");
    expect((await s.req("GET", `/uploads/${attachment.id}`)).status).toBe(200);
    expect((await s.req("GET", "/uploads/0000000000000000")).status).toBe(404);

    // 2. Send triggers task 1 (submits for review) and task 2 (pauses on ask_user q1).
    expect((await s.json("POST", "/send", { text: "add a feature file and clean the build", attachments: [attachment.id] })).status).toBe(202);
    await s.w.settle();

    const snap = (await s.json<StateSnapshot>("GET", "/state")).body;
    const stableText = stable(snap, attachment.id);
    const parsed = JSON.parse(stableText) as StateSnapshot;
    expect(parsed.tasks).toHaveLength(2);
    expect(parsed.tasks.find((t) => t.title === "Add feature file")).toEqual({
      id: "task:c57a3762",
      title: "Add feature file",
      status: "in_review",
      worker: "coder-1",
      summary: "Added feature.txt.",
      artifacts: [],
      createdAt: 1794992400000,
      updatedAt: 1794992400000,
      pulse: { runs: 1, runStartedAt: null, doing: null, lastError: null },
    });
    expect(parsed.tasks.find((t) => t.title === "Clean build")).toEqual({
      id: "task:f20c258b",
      title: "Clean build",
      status: "awaiting_user",
      worker: "coder-2",
      summary: null,
      artifacts: [],
      createdAt: 1794992400000,
      updatedAt: 1794992400000,
      pulse: { runs: 1, runStartedAt: null, doing: null, lastError: null },
    });
    expect(parsed.openDecisions).toHaveLength(1);
    expect(parsed.openDecisions![0]!.data).toMatchObject({
      id: "call:q1",
      kind: "call",
      tag: "Question",
      tone: "active",
      subject: "Clean build",
      agent: "coder-2",
      taskId: "task:f20c258b",
      chatSettles: true,
    } satisfies Partial<DecisionCard>);
    expect(parsed.feed.map((f) => [f.kind, f.body])).toEqual([
      ["user", "add a feature file and clean the build"],
      ["notice", "Dispatched · Add feature file · coder-1"],
      ["notice", "Dispatched · Clean build · coder-2"],
      ["domo", "Two tasks are underway."],
      ["decision", "Clean build: Should build/ be removed permanently?"],
      ["domo", "**Add feature file** is done: Added feature.txt."],
    ]);

    if (process.env.UPDATE_FIXTURES) {
      writeFileSync(FIXTURE, `${stableText}\n`);
    } else if (existsSync(FIXTURE)) {
      const existing = readFileSync(FIXTURE, "utf8").trimEnd();
      if (!existing.includes('"ready_to_merge"') && !existing.includes('"receipt"')) {
        const fixture = JSON.parse(existing) as StateSnapshot;
        if (!fixture.feed.some((item) => item.kind === "notice")) {
          // Compare the older client fixture with the same feed before task notices occupied sequence numbers.
          const notices = parsed.feed.filter((item) => item.kind === "notice");
          const oldSeq = (item: FeedItem) => ({ ...item, seq: item.seq - notices.filter((n) => n.seq < item.seq).length });
          const legacySnapshot: StateSnapshot = {
            ...parsed,
            feed: parsed.feed.filter((item) => item.kind !== "notice").map(oldSeq),
            openDecisions: parsed.openDecisions?.map(oldSeq),
          };
          expect(legacySnapshot).toEqual(fixture);
        } else {
          expect(parsed).toEqual(fixture);
        }
      }
    }

    // 3. Answering call:q1 resumes Clean build -> submits for review with artifact attached on TaskView AND FeedItem,
    //    then POST /tasks/:id/complete accepts it into completed (and rejects non-in_review tasks with 409).
    const decRes = await s.json("POST", "/decisions/call:q1", { outcome: "reply", text: "yes remove it" });
    expect(decRes.status).toBe(200);
    await s.w.settle();
    expect((await s.json("POST", "/decisions/call:q1", { outcome: "reply", text: "again" })).status).toBe(409);

    const after = (await s.json<StateSnapshot>("GET", "/state")).body;
    const cleanTask = after.tasks.find((t) => t.title === "Clean build")!;
    expect(cleanTask.status).toBe("in_review");
    expect(cleanTask.summary).toBe("Cleaned build.");
    expect(cleanTask.artifacts).toEqual([expect.objectContaining({ label: "Clean Log" })]);
    expect(after.feed.at(-1)).toMatchObject({
      kind: "domo",
      body: "**Clean build** is done.",
      artifacts: [expect.objectContaining({ label: "Clean Log" })],
    } satisfies Partial<FeedItem>);

    expect((await s.json("POST", "/tasks/bad-id/read", {})).status).toBe(404);
    expect(await s.json("POST", `/tasks/${cleanTask.id}/read`, {})).toEqual({ status: 200, body: { read: true } });
    const readSnap = (await s.json<StateSnapshot>("GET", "/state")).body;
    expect(readSnap.tasks.find((t) => t.id === cleanTask.id)).toMatchObject({ status: "in_review", reviewRead: true });

    expect((await s.json("POST", "/tasks/bad-id/complete", {})).status).toBe(404);
    const compRes = await s.json("POST", `/tasks/${cleanTask.id}/complete`, {});
    expect(compRes).toEqual({ status: 200, body: { status: "completed" } });
    expect((await s.json("POST", `/tasks/${cleanTask.id}/complete`, {})).status).toBe(409);
    const completedSnap = (await s.json<StateSnapshot>("GET", "/state")).body;
    expect(completedSnap.tasks.find((t) => t.id === cleanTask.id)!.status).toBe("completed");
    expect((await s.json("POST", `/tasks/${cleanTask.id}/read`, {})).status).toBe(409);

    expect(completedSnap.feed.filter((item) => item.kind === "notice" && item.body.startsWith("Done ·"))).toEqual([
      expect.objectContaining({ body: "Done · Clean build · 0s" }),
    ]);

    // 4. Feed paging & discard.
    const page1 = (await s.json<FeedPage>("GET", "/feed?limit=2")).body;
    expect(page1.feed).toHaveLength(2);
    expect(page1.more).toBe(true);
    const page2 = (await s.json<FeedPage>("GET", `/feed?before=${page1.feed[0]!.seq}&limit=10`)).body;
    expect(page2.more).toBe(false);

    expect((await s.json("POST", `/tasks/${cleanTask.id}/discard`)).status).toBe(200);
    const closed = (await s.json<StateSnapshot>("GET", "/state")).body.tasks.find((t) => t.id === cleanTask.id)!;
    expect(closed.status).toBe("closed");
  } finally {
    s.close();
  }
});

test("SSE /events emits live feed, resolved, and tasks events, and /settings saves or rejects cleanly", async () => {
  const s = await served();
  try {
    const ac = new AbortController();
    const evRes = await fetch("http://d/events?focused=1", { unix: s.sock, signal: ac.signal });
    expect(evRes.status).toBe(200);
    const reader = evRes.body!.getReader();
    const dec = new TextDecoder();
    const collected: ServerEvent[] = [];
    const pump = (async () => {
      let buf = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (;;) {
          const idx = buf.indexOf("\n\n");
          if (idx < 0) break;
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split("\n")) {
            if (line.startsWith("data: ")) collected.push(JSON.parse(line.slice(6)) as ServerEvent);
          }
        }
      }
    })();

    await s.json("POST", "/send", { text: "go" });
    await s.w.settle();
    await s.json("POST", "/decisions/call:q1", { outcome: "reply", text: "yes" });
    await s.w.settle();

    const deadline = Date.now() + 2_000;
    while (!collected.some((e) => e.type === "resolved") && Date.now() < deadline) await Bun.sleep(10);
    ac.abort();
    await pump.catch(() => {});

    expect(collected.some((e) => e.type === "feed" && e.item.kind === "decision")).toBe(true);
    expect(collected.some((e) => e.type === "tasks")).toBe(true);
    expect(collected.some((e) => e.type === "resolved")).toBe(true);

    expect((await s.json("GET", "/settings")).status).toBe(200);
    expect((await s.json("PUT", "/settings", {})).status).toBe(400);
    expect((await s.json("PUT", "/settings/keys", { name: "bad-env", value: "x" })).status).toBe(400);
  } finally {
    s.close();
  }
});

test("GET /state includes schedules, SSE broadcasts updates, and POST /schedules/:id/cancel enforces 200/404/409", async () => {
  const s = await served();
  try {
    await s.w.d.sync();
    expect((await s.json<StateSnapshot>("GET", "/state")).body.schedules).toEqual([]);

    const ac = new AbortController();
    const evRes = await fetch("http://d/events?focused=1", { unix: s.sock, signal: ac.signal });
    const reader = evRes.body!.getReader();
    const dec = new TextDecoder();
    const readScheduleEvent = async (): Promise<ServerEvent> => {
      let buf = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error("SSE ended early");
        buf += dec.decode(value, { stream: true });
        for (;;) {
          const idx = buf.indexOf("\n\n");
          if (idx < 0) break;
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split("\n")) {
            if (line.startsWith("data: ")) return JSON.parse(line.slice(6)) as ServerEvent;
          }
        }
      }
    };

    s.w.d.ctx.schedules.insert({
      id: "sched:abcdef12",
      title: "Morning review",
      prompt: "Check PRs",
      spec: { kind: "cron", expr: "0 9 * * 1-5", tz: "UTC" },
      origin: null,
      status: "armed",
      nextRunAt: s.w.clock.now() + 3_600_000,
    });
    await s.w.d.sync();

    const createdEv = await readScheduleEvent();
    ac.abort();
    expect(createdEv).toMatchObject({
      type: "schedules",
      schedules: [{ id: "sched:abcdef12", title: "Morning review", kind: "cron", cadence: "Weekdays at 09:00" }],
    });
    expect((await s.json<StateSnapshot>("GET", "/state")).body.schedules).toHaveLength(1);

    expect((await s.json("POST", "/schedules/sched:00000000/cancel", {})).status).toBe(404);
    expect((await s.json("POST", "/schedules/bad-id/cancel", {})).status).toBe(404);
    expect((await s.json("POST", "/schedules/sched:abcdef12/cancel", {})).status).toBe(200);
    expect((await s.json<StateSnapshot>("GET", "/state")).body.schedules).toEqual([]);
    expect((await s.json("POST", "/schedules/sched:abcdef12/cancel", {})).status).toBe(409);
  } finally {
    s.close();
  }
});

test("TCP serve enforces bearer token authorization", async () => {
  const s = await served();
  const tcp = serve(s.w.d, { port: 0, token: "secret-token" });
  try {
    const base = `http://127.0.0.1:${tcp.port}`;
    expect((await fetch(`${base}/state`)).status).toBe(401);
    expect((await fetch(`${base}/state`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(`${base}/state`, { headers: { authorization: "Bearer secret-token" } })).status).toBe(200);
  } finally {
    tcp.stop(true);
    s.close();
  }
});

test("POST /send validates and persists optional artifactRef", async () => {
  const s = await served();
  try {
    expect((await s.json("POST", "/send", { text: "bad", artifactRef: "nope" })).status).toBe(400);
    expect((await s.json("POST", "/send", { text: "bad", artifactRef: { label: "x" } })).status).toBe(400);
    expect((await s.json("POST", "/send", { text: "bad", artifactRef: { label: "x", path: "/tmp/x.md", rev: 0 } })).status).toBe(400);

    const ok = await s.json("POST", "/send", {
      text: "Please tighten step 2",
      artifactRef: {
        id: "art:plan-1",
        rev: 1,
        kind: "document",
        label: "Plan",
        path: "/tmp/plan.md",
        anchor: "Step 2",
        comments: [{ quote: "blocking request path", body: "Add timeout fallback" }],
      },
    });
    expect(ok.status).toBe(202);
    expect((await s.json("POST", "/send", {
      text: "bad comments",
      artifactRef: { label: "Plan", path: "/tmp/plan.md", comments: [{ quote: "", body: "x" }] },
    })).status).toBe(400);
    expect((await s.json("POST", "/send", {
      text: "bad comments type",
      artifactRef: { label: "Plan", path: "/tmp/plan.md", comments: "nope" },
    })).status).toBe(400);
    await s.w.settle();
    const snap = (await s.json<StateSnapshot>("GET", "/state")).body;
    const msg = snap.feed.find((f) => f.kind === "user" && f.body === "Please tighten step 2")!;
    expect(msg.artifactRef).toMatchObject({
      id: "art:plan-1",
      rev: 1,
      kind: "document",
      anchor: "Step 2",
      comments: [{ quote: "blocking request path", body: "Add timeout fallback" }],
    });
  } finally {
    s.close();
  }
});
