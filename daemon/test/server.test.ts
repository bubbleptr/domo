import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serve } from "../src/transport/server.ts";
import { MAX_UPLOAD_BYTES } from "../src/infra/uploads.ts";
import type { Attachment, DecisionCard, FeedPage, ServerEvent, StateSnapshot } from "../src/protocol.ts";
import { cleanup, implement, verifyScript, world } from "./support.ts";

afterEach(cleanup);

const FIXTURES = join(import.meta.dir, "..", "..", "client", "fixtures");

/** A world with one task waiting on an approval and one with a receipt, behind a socket. */
async function served() {
  const w = await world({
    domo: [
      {
        calls: [
          { tool: "dispatch_task", callId: "d1", args: { repo: "app", title: "Add feature file", instruction: "add feature.txt" } },
          { tool: "dispatch_task", callId: "d2", args: { repo: "app", title: "Clean build", instruction: "clean" } },
          { tool: "notify", callId: "n1", args: { body: "Two tasks are underway." } },
        ],
      },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "**Add feature file** is verified and ready to merge." } }] },
    ],
    coders: [[implement()], [{ calls: [{ tool: "bash", callId: "b1", args: { command: "rm -rf build" } }] }]],
    verifier: [verifyScript()],
  });
  const sock = join(w.home, "domo.sock");
  const server = serve(w.d, { unix: sock });
  const call = (path: string, init?: RequestInit) => fetch(`http://domo${path}`, { ...init, unix: sock } as RequestInit);
  const post = (path: string, b: unknown) => call(path, { method: "POST", body: JSON.stringify(b), headers: { "content-type": "application/json" } });
  return { w, sock, server, call, post };
}

async function readEvents(res: Response, n: number): Promise<ServerEvent[]> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const out: ServerEvent[] = [];
  while (out.length < n) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (frame.startsWith("data: ")) out.push(JSON.parse(frame.slice(6)));
    }
  }
  await reader.cancel();
  return out;
}

test("the socket is the user's alone, and the five endpoints drive the whole loop", async () => {
  const { w, sock, server, call, post } = await served();
  try {
    expect(statSync(sock).mode & 0o777).toBe(0o600);

    const stream = await call("/events?focused=1");
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    expect((await post("/send", { text: "add a feature file and clean the build" })).status).toBe(202);
    await w.settle();
    const seen = await readEvents(stream, 3);
    expect(seen[0]).toMatchObject({ type: "feed", item: { kind: "user", body: "add a feature file and clean the build" } });
    // A focused window is connected: no system notification.
    expect(w.notified).toEqual([]);

    const state = (await (await call("/state")).json()) as StateSnapshot;
    expect(state.feed.map((i) => i.kind).sort()).toEqual(["decision", "decision", "domo", "domo", "user"]);
    const verifiedMsg = state.feed.find((i) => i.kind === "domo" && i.body.includes("ready to merge"))!;
    const receiptItem = state.feed.find((i) => i.kind === "decision" && i.data?.evidence.kind === "receipt")!;
    expect(verifiedMsg.seq).toBeLessThan(receiptItem.seq);
    const callCard = state.feed.find((i) => i.kind === "decision" && i.data?.evidence.kind === "call")!.data as DecisionCard;
    const receiptCard = receiptItem.data as DecisionCard;

    expect((await post("/send", {})).status).toBe(400);
    expect((await post(`/decisions/${encodeURIComponent(callCard.id)}`, { outcome: "deny", text: "not now" })).status).toBe(200);
    expect((await post(`/decisions/${encodeURIComponent(callCard.id)}`, { outcome: "approve" })).status).toBe(409);

    expect((await post(`/decisions/${encodeURIComponent(receiptCard.id)}`, { outcome: "explode" })).status).toBe(400);
    expect((await post(`/decisions/${encodeURIComponent(receiptCard.id)}`, { outcome: "approve" })).status).toBe(200);
    expect(existsSync(join(w.config.repos.app!.path, "feature.txt"))).toBe(true);

    // Any new generic decision kind settles over the exact same endpoint with no new routes.
    let answeredWith = "";
    await w.d.ctx.decisions.raise({
      card: {
        id: "custom:1",
        kind: "custom",
        tag: "Choice",
        tone: "active",
        subject: "Release train",
        agent: "domo",
        taskId: null,
        repo: null,
        offers: { approve: { label: "Ship" }, deny: { label: "Hold" }, reply: { label: "Note…", optional: false } },
        chatSettles: true,
        evidence: { kind: "generic", summary: "Pick a cadence", rows: [{ label: "Channel", value: "stable", mono: true }] },
      },
      body: "Pick a release train",
      origin: { channel: "desktop" },
      handler: {
        reply: (_card, a) => {
          if (a.text === "unavailable") throw new Error("Train unavailable");
          answeredWith = a.text;
          return { ok: true, cadence: a.text };
        },
      },
    });
    expect((await post("/decisions/custom:1", { outcome: "reply", text: "   " })).status).toBe(409);
    const refused = await post("/decisions/custom:1", { outcome: "reply", text: "unavailable" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "Train unavailable" });
    const customRes = await post("/decisions/custom:1", { outcome: "reply", text: "nightly" });
    expect(customRes.status).toBe(200);
    expect(answeredWith).toBe("nightly");
    expect((await call("/nope")).status).toBe(404);
  } finally {
    server.stop(true);
  }
});

test("GET /feed pages back through history, its limit capped and its parameters checked", async () => {
  const { w, server, call } = await served();
  try {
    for (let i = 0; i < 260; i++) w.d.ctx.feed.add(`old:${i}`, "notice", `notice ${i}`);
    const last = w.d.ctx.feed.lastSeq();
    const page = async (q: string) => (await call(`/feed${q}`)).json() as Promise<FeedPage>;

    const newest = await page("");
    expect(newest.feed.map((i) => i.seq)).toEqual(Array.from({ length: 50 }, (_, i) => last - 49 + i));
    expect(newest.more).toBe(true);
    const before = await page(`?before=${newest.feed[0]!.seq}&limit=10`);
    expect(before.feed.at(-1)!.seq).toBe(newest.feed[0]!.seq - 1);
    expect(before.feed).toHaveLength(10);
    expect((await page("?limit=100000")).feed).toHaveLength(200);
    expect(await page("?before=1")).toEqual({ feed: [], more: false });

    for (const q of ["?before=abc", "?before=0", "?limit=0", "?limit=-3", "?limit=2.5"]) {
      expect((await call(`/feed${q}`)).status).toBe(400);
    }
  } finally {
    server.stop(true);
  }
});

test("POST /uploads keeps a file under its own id and /send attaches it by that id alone", async () => {
  const { w, server, call, post } = await served();
  try {
    const upload = (name: string, body: BodyInit) => call(`/uploads?name=${encodeURIComponent(name)}`, { method: "POST", body });
    const res = await upload("../../shot.png", new Uint8Array([137, 80, 78, 71]));
    expect(res.status).toBe(201);
    const shot = (await res.json()) as Attachment;
    expect(shot).toEqual({ id: shot.id, name: "shot.png", mime: "image/png", size: 4 });
    expect(existsSync(join(w.config.home, "uploads", shot.id, "shot.png"))).toBe(true);

    expect((await upload("big.bin", new Uint8Array(MAX_UPLOAD_BYTES + 1))).status).toBe(413);
    expect((await upload("empty.txt", new Uint8Array())).status).toBe(400);
    expect((await call("/uploads", { method: "POST", body: "x" })).status).toBe(400);

    expect((await post("/send", { text: "", attachments: [shot.id] })).status).toBe(202);
    expect((await post("/send", { text: "see", attachments: ["0123456789abcdef"] })).status).toBe(400);
    expect((await post("/send", { text: "see", attachments: [join(w.config.home, "uploads", shot.id)] })).status).toBe(400);
    expect((await post("/send", { text: "" })).status).toBe(400);
    const sent = w.d.state().feed.filter((i) => i.kind === "user");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.attachments).toEqual([shot]);
    expect(JSON.stringify(w.d.state())).not.toContain(w.config.home);
  } finally {
    server.stop(true);
  }
});

test("GET /uploads/:id serves an upload's bytes by id: images inline, other files as downloads, never sniffed", async () => {
  const { server, call } = await served();
  try {
    const up = async (name: string, body: Uint8Array<ArrayBuffer>) =>
      (await (await call(`/uploads?name=${encodeURIComponent(name)}`, { method: "POST", body })).json()) as Attachment;
    const shot = await up("shot.png", new Uint8Array([137, 80, 78, 71]));
    const page = await up("notes.html", new TextEncoder().encode("<script>alert(1)</script>"));

    const image = await call(`/uploads/${shot.id}`);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("x-content-type-options")).toBe("nosniff");
    expect(image.headers.get("content-disposition")).toBeNull();
    expect([...new Uint8Array(await image.arrayBuffer())]).toEqual([137, 80, 78, 71]);

    const other = await call(`/uploads/${page.id}`);
    expect(other.headers.get("x-content-type-options")).toBe("nosniff");
    expect(other.headers.get("content-disposition")).toBe(`attachment; filename*=UTF-8''notes.html`);

    for (const id of ["0123456789abcdef", "..", "..%2F..%2Fconfig.json", `${shot.id}/shot.png`]) {
      expect((await call(`/uploads/${id}`)).status).toBe(404);
    }
  } finally {
    server.stop(true);
  }
});

/** Same keys at every level, so a fixture cannot drift from what domod sends. */
function shape(v: unknown): unknown {
  if (Array.isArray(v)) return v.length ? shape(v[0]) : [];
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape((v as Record<string, unknown>)[k])]));
  return v === null ? null : typeof v;
}

/**
 * The snapshot with what changes from run to run pinned: task and upload ids (and so the tasks' order), the verified
 * commit and check durations.
 * The client's tests name these, so a rewrite of the fixture doesn't move them.
 */
function stable(state: StateSnapshot, uploadId: string): string {
  const named: Record<string, string> = { "Add feature file": "c57a3762", "Clean build": "f20c258b" };
  // Tasks made in the same fake millisecond come back in id order, and the ids are random.
  const tasks = [...state.tasks].sort((a, b) => named[a.title]!.localeCompare(named[b.title]!));
  let json = JSON.stringify({ ...state, tasks }, null, 2);
  const fake = "2349f56f25957d71cf41aaff5b437cf94bb59faf";
  const fakeBase = "1111111111111111111111111111111111111111";
  for (const t of state.tasks) {
    json = json.replaceAll(t.id.slice("task:".length), named[t.title]!);
    if (t.receipt) {
      json = json
        .replaceAll(t.receipt.commit, fake)
        .replaceAll(t.receipt.commit.slice(0, 12), fake.slice(0, 12))
        .replaceAll(t.receipt.commit.slice(0, 7), fake.slice(0, 7));
      if (t.receipt.baseCommit) json = json.replaceAll(t.receipt.baseCommit, fakeBase);
    }
  }
  return json.replaceAll(uploadId, "0123456789abcdef").replace(/"durationMs": \d+/g, '"durationMs": 2');
}

test("the client fixtures have the shape domod sends (UPDATE_FIXTURES=1 rewrites them)", async () => {
  const { w, server } = await served();
  try {
    const log = w.d.upload("build.log", new TextEncoder().encode("error: build/ is stale\n"));
    w.d.send("add a feature file and clean the build", { channel: "desktop" }, true, [log]);
    await w.settle();
    const state = w.d.state();
    const path = join(FIXTURES, "state.json");
    if (process.env.UPDATE_FIXTURES === "1") {
      mkdirSync(FIXTURES, { recursive: true });
      writeFileSync(path, `${stable(state, log.id)}\n`);
    }
    const fixture = JSON.parse(readFileSync(path, "utf8")) as StateSnapshot;
    for (const kind of ["user", "domo"] as const) {
      const live = state.feed.find((i) => i.kind === kind);
      const fixed = fixture.feed.find((i) => i.kind === kind);
      expect(shape(fixed)).toEqual(shape(live));
    }
    for (const evKind of ["call", "receipt"] as const) {
      const live = state.feed.find((i) => i.kind === "decision" && i.data?.evidence.kind === evKind);
      const fixed = fixture.feed.find((i) => i.kind === "decision" && i.data?.evidence.kind === evKind);
      expect(shape(fixed)).toEqual(shape(live));
      expect(shape(fixture.openDecisions?.find((i) => i.data?.evidence.kind === evKind))).toEqual(
        shape(state.openDecisions?.find((i) => i.data?.evidence.kind === evKind)),
      );
    }
    expect(shape(fixture.openDecisions)).toEqual(shape(state.openDecisions));
    const withReceipt = (s: StateSnapshot) => s.tasks.find((t) => t.receipt !== null);
    expect(shape(withReceipt(fixture))).toEqual(shape(withReceipt(state)));
  } finally {
    server.stop(true);
  }
});

test("the event stream outlives the server's idle timeout while nothing happens", async () => {
  const { sock, server } = await served();
  try {
    const res = await fetch("http://domo/events", { unix: sock } as RequestInit);
    const reader = res.body!.getReader();
    const started = Date.now();
    // Bun closes a request idle for 10 s, writes or not; 25 s spans two of those windows and three keepalives.
    while (Date.now() - started < 25_000) {
      const { done } = await reader.read();
      expect(done).toBe(false);
    }
    await reader.cancel();
  } finally {
    server.stop(true);
  }
}, 40_000);

test("GET /state includes schedules, SSE broadcasts updates, and POST /schedules/:id/cancel enforces 200/404/409", async () => {
  const { w, server, call, post } = await served();
  try {
    await w.d.sync();
    expect(((await (await call("/state")).json()) as StateSnapshot).schedules).toEqual([]);
    const stream = await call("/events?focused=1");
    w.d.ctx.schedules.insert({
      id: "sched:abcdef12",
      title: "Morning review",
      prompt: "Check PRs",
      spec: { kind: "cron", expr: "0 9 * * 1-5", tz: "UTC" },
      origin: null,
      status: "armed",
      nextRunAt: w.clock.now() + 3_600_000,
    });
    await w.d.sync();

    const [createdEv] = await readEvents(stream, 1);
    expect(createdEv).toMatchObject({
      type: "schedules",
      schedules: [{ id: "sched:abcdef12", title: "Morning review", kind: "cron", cadence: "Weekdays at 09:00" }],
    });
    expect(((await (await call("/state")).json()) as StateSnapshot).schedules).toHaveLength(1);

    expect((await post("/schedules/sched:00000000/cancel", {})).status).toBe(404);
    expect((await post("/schedules/bad-id/cancel", {})).status).toBe(404);
    expect((await post("/schedules/sched:abcdef12/cancel", {})).status).toBe(200);
    expect(((await (await call("/state")).json()) as StateSnapshot).schedules).toEqual([]);
    expect((await post("/schedules/sched:abcdef12/cancel", {})).status).toBe(409);
  } finally {
    server.stop(true);
  }
});
