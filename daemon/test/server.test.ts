import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteStore } from "@aoa-dev/sdk";
import { createDomod } from "../src/app/domod.ts";
import { serve } from "../src/transport/server.ts";
import type { DecisionCard, FeedItem, FeedPage, ProjectSummary, ServerEvent, StateSnapshot } from "../src/protocol.ts";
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
  for (const t of tasks) {
    raw = raw.replaceAll(t.id, `task:${named[t.title]!}`);
    raw = raw.replaceAll(t.workItemId!, `work:${named[t.title]!}-a520-40db-a55d-0b598cf05fd4`);
  }
  raw = raw.replaceAll(state.projects![0]!.id, "proj:923a0874-faad-4a8c-b608-2991b1e241af");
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
    await s.w.d.domo.step.worker();
    await s.w.d.domo.step.dispatcher();

    const project = await s.json<ProjectSummary>("POST", "/projects", { name: "Domo", description: "Personal cloud computer", repo: "github.com/bubbleptr/domo" });
    expect(project.status).toBe(201);
    const workItemId = s.w.d.state().tasks.find((task) => task.title === "Add feature file")!.workItemId;
    expect((await s.json("POST", `/projects/${project.body.id}/assign`, { workItemId })).status).toBe(200);
    await s.w.settle();
    const snap = (await s.json<StateSnapshot>("GET", "/state")).body;
    expect(s.w.runtimes.coders[0]!.runs[0]!.input.events[0]!.payload).toMatchObject({ instruction: "create feature.txt" });
    expect(snap.projectChat).toBe(true);
    expect(snap.feed.filter(f => f.projectId)).toEqual([snap.feed.at(-1)!]);
    expect(snap.feed.at(-1)!.projectId).toBe(project.body.id);
    const stableText = stable(snap, attachment.id);
    const parsed = JSON.parse(stableText) as StateSnapshot;
    expect(parsed.tasks).toHaveLength(2);
    expect(parsed.tasks.find((t) => t.title === "Add feature file")).toEqual({
      id: "task:c57a3762",
      workItemId: "work:c57a3762-a520-40db-a55d-0b598cf05fd4",
      projectId: "proj:923a0874-faad-4a8c-b608-2991b1e241af",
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
      workItemId: "work:f20c258b-a520-40db-a55d-0b598cf05fd4",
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
      tasks: [{ id: cleanTask.id, title: "Clean build" }],
    } satisfies Partial<FeedItem>);

    expect((await s.json("POST", "/tasks/bad-id/complete", {})).status).toBe(404);
    const compRes = await s.json("POST", `/tasks/${cleanTask.id}/complete`, {});
    expect(compRes).toEqual({ status: 200, body: { status: "completed" } });
    expect((await s.json("POST", `/tasks/${cleanTask.id}/complete`, {})).status).toBe(409);
    const completedSnap = (await s.json<StateSnapshot>("GET", "/state")).body;
    expect(completedSnap.tasks.find((t) => t.id === cleanTask.id)!.status).toBe("completed");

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

test("project history filters before paging beyond the global window and shares one decision with Inbox", async () => {
  const s = await served({ extra: true });
  try {
    const { d } = s.w;
    const a = d.projects.save(null, { name: "A" });
    const b = d.projects.save(null, { name: "B" });
    const path = `/feed?projectId=${encodeURIComponent(a.id)}`;
    const events: FeedItem[] = [];
    const stop = d.subscribe(e => { if (e.type === "feed") events.push(e.item); });
    expect((await s.json("POST", "/send", { text: "build", projectId: a.id })).status).toBe(202);
    await s.w.settle();
    stop();
    const state = d.state();
    expect(events).toEqual(state.feed);
    expect(events.map(e => e.kind)).toEqual(["user", "notice", "notice", "domo", "decision", "domo"]);
    expect(events.every(e => e.projectId === a.id)).toBe(true);
    expect(state.tasks.every(t => t.constraintsStatus === undefined)).toBe(true);
    expect(s.w.runtimes.domo.runs[0]!.input.resident).toContain('"name":"A"');
    expect(state.openDecisions).toEqual([events[4]!]);
    const global = d.ctx.feed.add("global", "user", "general");
    for (let i = 0; i < 210; i++) d.ctx.feed.add(`other:${i}`, "notice", String(i), { projectId: b.id });
    expect(d.state().feed.every(e => e.projectId === b.id)).toBe(true);
    expect(d.state().openDecisions).toEqual(state.openDecisions!);
    const page = (await s.json<FeedPage>("GET", `${path}&limit=2`)).body;
    expect(page).toEqual({ feed: events.slice(-2), more: true });
    expect((await s.json("GET", `${path}&before=${page.feed[0]!.seq}&limit=4`)).body).toEqual({ feed: events.slice(0, 4), more: false });
    expect((await s.json("GET", "/feed?limit=1")).body).toEqual({ feed: [d.state().feed.at(-1)!], more: true });
    expect((await s.json("GET", "/feed?scope=global&limit=1")).body).toEqual({ feed: [global], more: false });
    expect((await s.json("GET", `${path}&scope=global`)).status).toBe(400);
    expect((await s.json("GET", "/feed?projectId=")).status).toBe(400);
    expect((await s.json("GET", `${path}&projectId=${b.id}`)).status).toBe(400);
    expect((await s.json("GET", "/feed?projectId=missing")).status).toBe(404);
    d.projects.save(b.id, { expectedRev: 1, status: "archived" });
    expect((await s.json("GET", `/feed?projectId=${b.id}&limit=1`)).body).toEqual({ feed: [d.state().feed.at(-1)!], more: true });
    expect((await s.json("POST", "/decisions/call:q1", { outcome: "reply", text: "yes" })).status).toBe(200);
    await s.w.settle();
    const history = (await s.json<FeedPage>("GET", path)).body.feed;
    expect(history.filter(e => e.kind === "decision")).toEqual([{ ...events[4]!, resolved: true }]);
    expect(history.at(-1)).toMatchObject({ projectId: a.id, body: "**Clean build** is done." });
    expect(d.state().openDecisions).toEqual([]);
  } finally {
    s.close();
  }
});

test("finished tasks keep separate project windows and remain addressable beyond them without MCP", async () => {
  const s = await served();
  try {
    const { d, store } = s.w;
    const atlas = d.projects.save(null, { name: "Atlas" });
    const boreal = d.projects.save(null, { name: "Boreal" });
    for (let i = 0; i < 102; i++) {
      const id = `task:${String(i).padStart(8, "0")}`;
      store.db.run("INSERT INTO domo_tasks (id,title,status,created_at,updated_at) VALUES (?,?,'completed',?,?)", [id, id, i, i]);
      if (i) d.projects.assign(i === 1 || i > 51 ? atlas.id : boreal.id, { workItemId: `legacy:${id}` });
      if (i === 51) expect(d.state().tasks.slice(0, 2).map(t => t.id)).toEqual(["task:00000000", "task:00000001"]);
    }
    expect(d.state().tasks.some(t => t.id === "task:00000001")).toBe(false);
    expect(await s.json("GET", "/task-views/task:00000001")).toMatchObject({ status: 200, body: {
      id: "task:00000001", projectId: atlas.id, workItemId: "legacy:task:00000001", status: "completed",
    } });
    expect((await s.json("GET", "/task-views/task:99999999")).status).toBe(404);
  } finally { s.close(); }
});

test("claiming legacy work is atomic, idempotent and never moves it to another project", async () => {
  const s = await served();
  try {
    const { d, store } = s.w;
    const a = d.projects.save(null, { name: "A" });
    const b = d.projects.save(null, { name: "B" });
    store.db.run(`INSERT INTO domo_tasks (id, title, status, created_at, updated_at)
      VALUES ('task:aaaa1111', 'Old', 'completed', 101, 102)`);
    const task = d.state().tasks[0]!;
    const workItemId = "legacy:task:aaaa1111";
    expect(task.workItemId).toBe(workItemId);
    const assign = (id: string, item: unknown) => s.json("POST", `/projects/${encodeURIComponent(id)}/assign`, { workItemId: item });
    expect((await assign(a.id, " ")).status).toBe(400);
    expect((await assign("missing", workItemId)).status).toBe(404);
    expect((await assign(a.id, "legacy:task:99999999")).status).toBe(404);
    const events: ServerEvent[] = [];
    const stop = d.subscribe((e) => events.push(e));
    for (let i = 0; i < 2; i++) expect(await assign(a.id, workItemId)).toEqual({ status: 200, body: { workItemId, projectId: a.id } });
    expect((await assign(b.id, workItemId)).status).toBe(409);
    stop();
    expect(events.filter(e => e.type === "tasks")).toEqual([{ type: "tasks", tasks: [{ ...task, projectId: a.id }] }]);
    expect(store.db.query("SELECT id, project_id, created_at FROM domo_work_items").all()).toEqual([{ id: workItemId, project_id: a.id, created_at: 101 }]);
    expect(d.state().feed).toEqual([]);
  } finally {
    s.close();
  }
});

test("archive blocks open tasks, then rejects assignment, sends and MCP resumes until restored", async () => {
  const s = await served();
  try {
    const { d, config } = s.w;
    config.experimental.mcp = true;
    const project = d.projects.save(null, { name: "A" });
    const path = `/projects/${project.id}`;
    const archive = () => s.json("PUT", path, { expectedRev: 1, status: "archived" });
    const created = await s.json<{ taskId: string }>("POST", "/tasks", { title: "First", instruction: "start" });
    expect(created.status).toBe(201);
    const id = created.body.taskId;
    const { workItemId, projectId } = d.state().tasks[0]!;
    expect(projectId).toBeUndefined();
    expect((await s.json("POST", `${path}/assign`, { workItemId: `legacy:${id}` })).status).toBe(404);
    expect((await s.json("POST", `${path}/assign`, { workItemId })).status).toBe(200);
    for (const status of ["active", "queued", "awaiting_user", "in_review"] as const) {
      d.ctx.ledger.update(id, { status });
      expect((await archive()).status).toBe(409);
    }
    d.ctx.ledger.update(id, { status: "completed" });
    expect((await archive()).status).toBe(200);
    const append = () => s.json("POST", `/tasks/${id}/append`, { instruction: "resume", interrupt: true });
    expect((await append()).status).toBe(409);
    expect((await s.json("POST", `${path}/assign`, { workItemId })).status).toBe(409);
    expect((await s.json("POST", "/send", { text: "go", projectId: project.id })).status).toBe(409);
    expect((await s.json("POST", "/send", { text: "go", projectId: "missing" })).status).toBe(404);
    expect((await s.json("POST", "/send", { text: "go", projectId: null })).status).toBe(400);
    expect(d.state().tasks[0]).toMatchObject({ id, status: "completed", projectId: project.id });
    expect((await s.json("PUT", path, { expectedRev: 2, status: "active" })).status).toBe(200);
    expect((await append()).status).toBe(200);
  } finally {
    s.close();
  }
});

test("archive between /send and dispatch prevents even an already queued message from starting work", async () => {
  const s = await served();
  try {
    const { id } = s.w.d.projects.save(null, { name: "A" });
    expect((await s.json("POST", "/send", { text: "go", projectId: id })).status).toBe(202);
    s.w.d.projects.save(id, { expectedRev: 1, status: "archived" });
    await s.w.settle();
    expect(s.w.runtimes.domo.runs[0]!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("archived") });
    expect(s.w.d.state().tasks).toEqual([]);
    expect(s.w.store.db.query("SELECT id FROM domo_work_items").all()).toEqual([]);
  } finally {
    s.close();
  }
});

test("projects validate metadata, serialize concurrent revisions and keep archived names reserved", async () => {
  const s = await served();
  try {
    const create = (data: unknown) => s.json<ProjectSummary>("POST", "/projects", data);
    expect((await s.json("GET", "/projects")).body).toEqual([]);
    for (const data of [{}, [], { name: "  " }, { name: "a".repeat(81) }, { name: "x", status: "done" }, { name: "x", rev: 2 }]) {
      expect((await create(data)).status).toBe(400);
    }
    for (const repo of ["https://example.org/o/r", "user:pass@example.org/o/r", "h/o/r?q", "h/o/r#f", "h/o", "h/../r", "h/o/r/sub"]) {
      expect((await create({ name: "x", repo })).status).toBe(400);
    }
    const missing = `/projects/proj:${crypto.randomUUID()}`;
    expect((await s.json("GET", missing)).status).toBe(404);
    expect((await s.json("PUT", missing, { expectedRev: 1 })).status).toBe(404);
    const { body: p, status } = await create({ name: "  Demo  " });
    expect(status).toBe(201);
    const at = s.w.clock.now();
    expect(p).toEqual({ id: expect.stringMatching(/^proj:[a-f0-9-]{36}$/), name: "Demo", status: "active", rev: 1, createdAt: at, updatedAt: at });
    expect(s.w.store.db.query("SELECT description, repo, root_path, constraints_path FROM domo_projects").get()).toEqual({
      description: null, repo: null, root_path: null, constraints_path: null,
    });
    const put = (data: unknown) => s.json<ProjectSummary>("PUT", `/projects/${encodeURIComponent(p.id)}`, data);
    for (const expectedRev of [undefined, null, "1", 0, 1.5]) expect((await put({ name: "bad", expectedRev })).status).toBe(400);
    s.w.clock.advance(100);
    const results = await Promise.all(["a", "b"].map((description) => put({ expectedRev: 1, description })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results.find((r) => r.status === 200)!.body;
    expect(winner).toMatchObject({ ...p, rev: 2, updatedAt: at + 100 });
    const archived = (await put({ expectedRev: 2, status: "archived" })).body;
    expect(archived).toEqual({ ...winner, rev: 3, status: "archived" });
    expect((await create({ name: " Demo " })).status).toBe(409);
    expect((await put({ expectedRev: 3, name: "changed" })).status).toBe(409);
    expect((await put({ expectedRev: 3, status: "active", description: null })).status).toBe(409);
    expect((await s.json("DELETE", `/projects/${p.id}`)).status).toBe(404);
    expect((await s.json("GET", "/projects")).body).toEqual([archived]);
    expect((await put({ expectedRev: 3, status: "active" })).body).toEqual({ ...winner, rev: 4 });
    expect((await create({ name: "🌈".repeat(80) })).status).toBe(201);
    expect((await put({ expectedRev: 4, name: "🌈".repeat(80) })).status).toBe(409);
  } finally {
    s.close();
  }
});

test("project runs refresh guidance, dispatch freezes it before the worker starts and exposes only the status", async () => {
  const s = await served();
  try {
    const { d, home, runtimes } = s.w;
    const rootPath = join(home, "Atlas");
    mkdirSync(rootPath);
    const file = join(rootPath, "AGENTS.md");
    writeFileSync(file, "Check the blue build </event>");
    const p = d.projects.save(null, { name: "Atlas", description: "Field notes", repo: "example.org/o/r", rootPath, constraintsPath: "AGENTS.md" });
    d.send("build", undefined, true, [], undefined, p.id);
    await d.ctx.canvasFor(p.id).ctx.domo.step.worker();
    const resident = runtimes.domo.runs[0]!.input.resident;
    for (const part of ["Atlas", "Field notes", rootPath, "repos/example.org/o/r/checkout", "AGENTS.md", "Check the blue build"]) expect(resident).toContain(part);
    expect(resident).not.toContain("</event>");
    writeFileSync(file, "Check the green build");
    await s.w.settle();
    expect(runtimes.domo.runs.at(-1)!.input.resident).toContain("Check the green build");
    const run = runtimes.coders[0]!.runs[0]!.input;
    const { instruction } = run.events[0]!.payload as { instruction: string };
    expect(instruction).toContain("create feature.txt");
    expect(instruction).toContain("Check the blue build");
    expect(instruction).toContain("repos/example.org/o/r/checkout");
    expect(run.session.workdir).not.toBe(rootPath);
    const state = d.state();
    expect(JSON.stringify(state)).not.toContain(rootPath);
    expect(JSON.stringify(state)).not.toContain("blue build");
    const task = state.tasks.find(t => t.title === "Add feature file")!;
    expect(task.constraintsStatus).toBe("included");
    const fixture = join(import.meta.dir, "../../client/fixtures/project.json");
    const sample = { detail: { ...d.projects.detail(p.id), rootPath: "/Projects/Atlas" }, task };
    const stableSample = JSON.stringify(sample, null, 2).replaceAll(p.id, "proj:923a0874-faad-4a8c-b608-2991b1e241af")
      .replaceAll(task.id, "task:c57a3762").replaceAll(task.workItemId!, "work:c57a3762-a520-40db-a55d-0b598cf05fd4")
      .replace(/"(createdAt|updatedAt)": \d+/g, '"$1": 1794992400000');
    if (process.env.UPDATE_FIXTURES) writeFileSync(fixture, stableSample + "\n");
    expect(JSON.parse(readFileSync(fixture, "utf8"))).toEqual(JSON.parse(stableSample));
    rmSync(file);
    d.projects.save(p.id, { expectedRev: 1, name: "Changed", rootPath: null, repo: null });
    expect(d.ctx.ledger.projectInstruction(task.id)).toBe(instruction);
    expect((await s.json("GET", `/task-views/${task.id}`)).body).toMatchObject({ constraintsStatus: "included" });
    expect(d.ctx.projectContext(p.id).text).not.toContain("blue build");
  } finally { s.close(); }
});

test("document reads are bounded and reject replaced files, protected targets and offline directories", async () => {
  const s = await served();
  try {
    const { d, home, config } = s.w;
    const rootPath = join(home, "Atlas");
    mkdirSync(rootPath);
    const file = join(rootPath, "rules");
    writeFileSync(file, "a".repeat(16384));
    const { id } = d.projects.save(null, { name: "Atlas", rootPath, constraintsPath: "rules" });
    const parent = d.projects.save(null, { name: "Parent", rootPath: home, constraintsPath: "Atlas/rules" });
    expect(d.ctx.projectContext(id).constraintsStatus).toBe("included");
    writeFileSync(file, "a".repeat(16383) + "界" + "omitted".repeat(100000));
    const clipped = d.ctx.projectContext(id);
    expect(clipped.constraintsStatus).toBe("truncated");
    expect(clipped.text).toContain("已截断");
    expect(clipped.text).not.toMatch(/�|omitted/);
    rmSync(file);
    expect(d.projects.detail(id).constraintsOffline).toBe(true);
    for (const target of [join(home, "outside"), join(config.home, "private")]) {
      writeFileSync(target, "never inject this");
      symlinkSync(target, file);
      expect(d.ctx.projectContext(id).constraintsStatus).toBe("offline");
      expect(d.ctx.projectContext(id).text).not.toContain("never inject this");
      // Both targets are inside Parent, but the daemon home is independently forbidden.
      expect(d.ctx.projectContext(parent.id).constraintsStatus).toBe(target === join(home, "outside") ? "included" : "offline");
      rmSync(file);
    }
    renameSync(rootPath, rootPath + "-away");
    writeFileSync(join(home, "rules"), "other root");
    symlinkSync(home, rootPath);
    expect(d.projects.detail(id).rootOffline).toBe(true);
    expect(d.ctx.projectContext(id).text).not.toContain("other root");
    rmSync(rootPath);
    d.send("go", undefined, true, [], undefined, id);
    await s.w.settle();
    expect(s.w.runtimes.domo.runs[0]!.input.resident).toContain("重新定位");
    expect(d.state().tasks.map(t => t.constraintsStatus)).toEqual(["offline", "offline"]);
  } finally { s.close(); }
});

test("project paths stay private and confined; offline rename survives restart and clearing the root drops the document", async () => {
  const s = await served();
  const { home, config, clock, store, runtimes } = s.w;
  try {
    const rootPath = join(home, "repo");
    const constraintsPath = "docs/rules.md";
    mkdirSync(join(rootPath, "docs"), { recursive: true });
    writeFileSync(join(rootPath, constraintsPath), "not returned");
    writeFileSync(join(home, "outside"), "outside");
    symlinkSync(join(home, "outside"), join(rootPath, "escape"));
    symlinkSync(config.home, join(rootPath, "protected"));
    const create = (data: object) => s.json<ProjectSummary>("POST", "/projects", { name: "Atlas", ...data });
    for (const root of ["relative", `${rootPath}/../repo`, join(home, "missing"), join(home, "outside"), config.home,
      join(config.workspacesDir, "domo"), join(config.workspacesDir, ".codex-home"), join(rootPath, "protected")]) {
      expect((await create({ rootPath: root })).status).toBe(400);
    }
    expect((await create({ constraintsPath })).status).toBe(400);
    for (const doc of ["docs", "missing", "escape", "docs/../docs/rules.md", join(rootPath, constraintsPath)]) {
      expect((await create({ rootPath, constraintsPath: doc })).status).toBe(400);
    }
    expect((await create({ rootPath: home, constraintsPath: "domo/config.json" })).status).toBe(400);
    const { body: p, status } = await create({ rootPath, constraintsPath, repo: "example.org/o/r", description: "notes" });
    expect(status).toBe(201);
    expect(p).not.toHaveProperty("rootPath");
    expect(p).not.toHaveProperty("constraintsPath");
    expect((await s.json<StateSnapshot>("GET", "/state")).body.projects).toEqual([p]);
    const url = `/projects/${p.id}`;
    expect((await s.json("GET", `/projects/${encodeURIComponent(p.id)}`)).body).toEqual({ ...p, rootPath, constraintsPath, rootOffline: false, constraintsOffline: false });
    expect((await s.json("PUT", url, { expectedRev: 1, rootPath: home })).status).toBe(400);
    expect((await s.json("PUT", url, { expectedRev: 1, constraintsPath: "escape" })).status).toBe(400);
    renameSync(rootPath, join(home, "unmounted"));
    const renamed = { ...p, name: "Orion", rev: 2 };
    expect(await s.json("PUT", url, { expectedRev: 1, name: "Orion" })).toEqual({ status: 200, body: renamed });
    const db = join(home, "restart.db");
    store.db.query("VACUUM INTO ?").run(db);
    const restarted = createDomod({ store: sqliteStore(db), config, clock, runtimes: { domo: runtimes.domo } });
    try {
      expect(restarted.state().projects).toEqual([renamed]);
      expect(restarted.projects.detail(p.id)).toEqual({ ...renamed, rootPath, constraintsPath, rootOffline: true, constraintsOffline: true });
    } finally {
      await restarted.stop();
    }
    expect((await s.json("PUT", url, { expectedRev: 2, rootPath: null, description: null, repo: null })).status).toBe(200);
    expect((await s.json("GET", url)).body).toEqual({ id: p.id, name: "Orion", rev: 3, createdAt: p.createdAt, updatedAt: p.updatedAt, status: "active" });
  } finally {
    s.close();
  }
});

test("SSE /events emits live feed, resolved, tasks and full project lists, and /settings saves or rejects cleanly", async () => {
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

    const first = (await s.json<ProjectSummary>("POST", "/projects", { name: "One", rootPath: s.w.home })).body;
    const second = (await s.json<ProjectSummary>("POST", "/projects", { name: "Two" })).body;
    await s.json("PUT", `/projects/${first.id}`, { expectedRev: 1, status: "archived" });
    await s.json("PUT", `/projects/${first.id}`, { expectedRev: 1, name: "stale" });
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
    expect(collected.filter((e) => e.type === "projects").map((e) => e.projects)).toEqual([
      [first], [first, second], [{ ...first, status: "archived", rev: 2 }, second],
    ]);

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
