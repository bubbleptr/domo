import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serve } from "../src/transport/server.ts";
import { MAX_UPLOAD_BYTES } from "../src/infra/uploads.ts";
import type { ApprovalCard, Attachment, FeedPage, ServerEvent, StateSnapshot } from "../src/protocol.ts";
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
    expect(state.feed.map((i) => i.kind).sort()).toEqual(["approval", "domo", "domo", "receipt", "user"]);
    const card = state.feed.find((i) => i.kind === "approval")!.data as ApprovalCard;

    expect((await post("/send", {})).status).toBe(400);
    expect((await post("/answer", { callId: card.callId, verdict: "deny", text: "not now" })).status).toBe(200);
    expect((await post("/answer", { callId: card.callId, verdict: "approve" })).status).toBe(409);

    const ready = state.tasks.find((t) => t.status === "ready_to_merge")!;
    expect((await post(`/tasks/${ready.id}/act`, { action: "explode" })).status).toBe(400);
    expect((await post(`/tasks/${ready.id}/act`, { action: "merge" })).status).toBe(200);
    expect(existsSync(join(w.config.repos.app!.path, "feature.txt"))).toBe(true);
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
    expect(shot).toMatchObject({ name: "shot.png", mime: "image/png", size: 4 });
    expect(shot.path).toBe(join(w.config.home, "uploads", shot.id, "shot.png"));

    expect((await upload("big.bin", new Uint8Array(MAX_UPLOAD_BYTES + 1))).status).toBe(413);
    expect((await upload("empty.txt", new Uint8Array())).status).toBe(400);
    expect((await call("/uploads", { method: "POST", body: "x" })).status).toBe(400);

    expect((await post("/send", { text: "", attachments: [shot.id] })).status).toBe(202);
    expect((await post("/send", { text: "see", attachments: ["0123456789abcdef"] })).status).toBe(400);
    expect((await post("/send", { text: "see", attachments: [shot.path] })).status).toBe(400);
    expect((await post("/send", { text: "" })).status).toBe(400);
    const sent = w.d.state().feed.filter((i) => i.kind === "user");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.attachments).toEqual([shot]);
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
      writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
    }
    const fixture = JSON.parse(readFileSync(path, "utf8")) as StateSnapshot;
    for (const kind of ["user", "domo", "approval", "receipt"]) {
      const live = state.feed.find((i) => i.kind === kind);
      const fixed = fixture.feed.find((i) => i.kind === kind);
      expect(shape(fixed)).toEqual(shape(live));
    }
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
