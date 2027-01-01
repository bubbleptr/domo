import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Command, Reply } from "./messages.ts";
import { linkTarget } from "./links.ts";
import { FILE_CHUNK_BYTES, MAX_UPLOAD_BYTES } from "../src/fileLimits.ts";

async function* replies(output: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of output) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
    pending = lines.pop()!;
    for (const line of lines) yield JSON.parse(line) as Reply & { id: number };
  }
}

/** Exercise the actual pipe protocol and a private Unix socket. Never inherit the user's Domo home. */
function bridge(fetch?: (request: Request) => Response | Promise<Response>) {
  const home = mkdtempSync(join(tmpdir(), "domo-bridge-"));
  const server = fetch ? Bun.serve({ unix: join(home, "domo.sock"), fetch }) : null;
  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "main.ts")], {
    cwd: home,
    env: { HOME: home, DOMO_HOME: home },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const messages = replies(child.stdout);
  return {
    send(id: number, command: Command) {
      child.stdin.write(JSON.stringify({ id, ...command }) + "\n");
      child.stdin.flush();
    },
    async next() {
      const result = await messages.next();
      if (result.done) throw new Error("Bridge exited early");
      return result.value;
    },
    async [Symbol.asyncDispose]() {
      child.stdin.end();
      try {
        expect(await child.exited).toBe(0);
        expect(await new Response(child.stderr).text()).toBe("");
      } finally {
        await server?.stop(true);
        rmSync(home, { recursive: true, force: true });
      }
    },
  };
}

test("project routes require a UUID and only POST can assign a work item", async () => {
  const item = "/projects/proj:12ab3456-0000-4000-a000-0123456789ab";
  await using client = bridge(() => Response.json({}));
  let id = 0;
  for (const [method, path, allowed] of [
    ["GET", "/projects", true], ["POST", "/projects", true], ["GET", item, true],
    ["GET", "/task-views/task:abcd1234", true], ["POST", "/task-views/task:abcd1234", false],
    ["GET", "/task-views/task:abcd1234?all=1", false], ["GET", "/task-views/task:invalid", false],
    ["PUT", item.replace(":", "%3A"), true], ["PUT", "/projects", false], ["POST", item, false],
    ["GET", item + "?x=1", false], ["GET", item + "%2f..", false], ["GET", "/projects/proj:bad", false],
    ["POST", item + "/assign", false],
  ] as const) {
    client.send(++id, { op: "request", method, path });
    expect((await client.next()).type).toBe(allowed ? "response" : "error");
  }
  const body = { workItemId: "legacy:task:12345678" };
  for (const [method, path, payload, allowed] of [
    ["POST", item + "/assign", body, true], ["POST", item.replace(":", "%3A") + "/assign", body, true],
    ["GET", item + "/assign", body, false], ["PUT", item + "/assign", body, false],
    ["POST", item + "/assign?x", body, false], ["POST", "/projects/proj:bad/assign", body, false],
    ["POST", item + "/assign", { workItemId: " " }, false], ["POST", item + "/assign", { ...body, projectId: "other" }, false],
  ] as const) {
    client.send(++id, { op: "request", method, path, body: payload });
    expect((await client.next()).type).toBe(allowed ? "response" : "error");
  }
});

test("project history permits only a UUID and unique positive page parameters", async () => {
  const project = "projectId=proj:12ab3456-0000-4000-a000-0123456789ab";
  const received: string[] = [];
  await using client = bridge(req => {
    received.push(new URL(req.url).search);
    return Response.json({ feed: [], more: false });
  });
  const valid = [project + "&limit=50", project.replace(":", "%3A") + "&before=8&limit=50",
    "scope=global&limit=50", "scope=global&before=8&limit=50"];
  let id = 0;
  for (const query of [...valid, project + "&" + project, project + "&limit=1&limit=2", project + "&before=-2",
    "scope=project", "scope=global&scope=global", "scope=global&" + project, project + "&scope=global",
    project + "&extra=1", "projectId=proj:bad", project + "%2fmore", project + "#fragment", project + "&before=1=2"]) {
    client.send(++id, { op: "request", method: "GET", path: "/feed?" + query });
    expect((await client.next()).type).toBe(valid.includes(query) ? "response" : "error");
  }
  client.send(++id, { op: "request", method: "POST", path: "/feed?" + project });
  expect((await client.next()).type).toBe("error");
  expect(received).toEqual(valid.map(query => "?" + query));
});

test("bridge connects before the snapshot, streams split UTF-8 and unsubscribes on focus changes", async () => {
  const paths: string[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const closed = Promise.withResolvers<void>();
  await using client = bridge((req) => {
    const url = new URL(req.url);
    paths.push(url.pathname + url.search);
    if (url.pathname === "/state") return Response.json({ feed: [] });
    if (url.searchParams.get("focused") === "1") req.signal.addEventListener("abort", () => closed.resolve());
    return new Response(new ReadableStream({
      start(controller) {
        stream = controller;
        controller.enqueue(new TextEncoder().encode(": connected\n\n"));
      },
    }), { headers: { "Content-Type": "text/event-stream" } });
  });
  client.send(1, { op: "subscribe", focused: true });
  expect(await client.next()).toEqual({ id: 1, type: "ready" });
  client.send(2, { op: "request", method: "GET", path: "/state" });
  expect(await client.next()).toEqual({ id: 2, type: "response", value: { feed: [] } });

  const projectId = "proj:12ab3456-0000-4000-a000-0123456789ab";
  const event = { type: "typing", delta: "你好 👋", projectId } as const;
  const bytes = new TextEncoder().encode(`: keepalive\n\ndata: ${JSON.stringify(event)}\r\n\r\n`);
  const split = bytes.indexOf(0xe4) + 1;
  stream.enqueue(bytes.slice(0, split));
  await Bun.sleep(15);
  stream.enqueue(bytes.slice(split));
  expect(await client.next()).toEqual({ id: 1, type: "event", event });
  for (const event of [{ type: "activity", label: "Working", projectId }, { type: "typing_end", projectId }] as const) {
    stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    expect(await client.next()).toEqual({ id: 1, type: "event", event });
  }
  client.send(1, { op: "cancel" });
  await closed.promise;
  client.send(3, { op: "subscribe", focused: false });
  expect(await client.next()).toEqual({ id: 3, type: "ready" });
  expect(paths).toEqual(["/events?focused=1", "/state", "/events"]);
  stream.close();
  expect(await client.next()).toEqual({ id: 3, type: "error" });
});

test("only desktop routes are proxied and writes never retry or reflect error bodies", async () => {
  const received: { method: string; path: string; body: string }[] = [];
  await using client = bridge(async (req) => {
    const url = new URL(req.url);
    received.push({ method: req.method, path: url.pathname + url.search, body: await req.text() });
    if (url.pathname === "/decisions/closed") return new Response("private diagnostics", { status: 409 });
    if (url.pathname === "/settings") return Response.redirect("http://domod/tasks");
    return Response.json({ ok: true });
  });
  const commands: Command[] = [
    { op: "request", method: "GET", path: "/feed?before=30&limit=50" },
    { op: "request", method: "POST", path: "/send", body: { text: "first\nsecond" } },
    { op: "request", method: "POST", path: "/decisions/call%3Aabc", body: { outcome: "reply", text: "yes" } },
    { op: "request", method: "POST", path: "/tasks/task%3Aabcd1234/complete" },
    { op: "request", method: "POST", path: "/schedules/sched:00000001/cancel" },
  ];
  for (const [index, command] of commands.entries()) {
    client.send(index + 1, command);
    expect(await client.next()).toEqual({ id: index + 1, type: "response", value: { ok: true } });
  }
  client.send(6, { op: "request", method: "POST", path: "/decisions/closed", body: { outcome: "deny" } });
  expect(await client.next()).toEqual({ id: 6, type: "error", status: 409 });
  client.send(7, { op: "request", method: "GET", path: "/settings" });
  expect(await client.next()).toMatchObject({ id: 7, type: "error" });
  for (const path of ["/tasks", "/decisions/foo/answer", "/decisions/%2e%2e", "/decisions/a%2Fb", "//elsewhere/send", "/send?x"]) {
    client.send(8, { op: "request", method: "POST", path });
    expect(await client.next()).toEqual({ id: 8, type: "error", status: 400 });
  }
  for (const path of ["/settings", "/settings/keys"]) {
    client.send(9, { op: "request", method: "PUT", path, body: { value: "private input" } });
    expect(await client.next()).toEqual({ id: 9, type: "error", status: 400 });
  }
  expect(received).toEqual([
    { method: "GET", path: "/feed?before=30&limit=50", body: "" },
    { method: "POST", path: "/send", body: JSON.stringify({ text: "first\nsecond" }) },
    { method: "POST", path: "/decisions/call%3Aabc", body: JSON.stringify({ outcome: "reply", text: "yes" }) },
    { method: "POST", path: "/tasks/task:abcd1234/complete", body: "{}" },
    { method: "POST", path: "/schedules/sched:00000001/cancel", body: "{}" },
    { method: "POST", path: "/decisions/closed", body: JSON.stringify({ outcome: "deny" }) },
    { method: "GET", path: "/settings", body: "" },
  ]);
});

test("without domod the bridge stays available for another attempt and hides the socket path", async () => {
  await using client = bridge();
  client.send(1, { op: "subscribe", focused: false });
  expect(await client.next()).toEqual({ id: 1, type: "error" });
  client.send(2, { op: "request", method: "GET", path: "/state" });
  expect(await client.next()).toEqual({ id: 2, type: "error" });
});

test("settings writes and runtime checks are scoped and key material never returns over stdout", async () => {
  const calls: string[] = [];
  await using client = bridge(async req => {
    const path = new URL(req.url).pathname;
    calls.push(req.method + " " + path);
    if (path === "/pi" || path === "/codex") return Response.json({ status: "ready", models: [] });
    if (path === "/settings") {
      return Response.json({ errors: [
        { path: "teammates.0.runtime", message: "private diagnostic" },
        { path: "private input", message: "private diagnostic" },
      ] }, { status: 400 });
    }
    const body = await req.json() as { name: string; value: string };
    if (body.name !== "DEMO_KEY") return Response.json(body, { status: 400 });
    return Response.json({ ok: true, restartRequired: true, echoed: body.value });
  });
  for (const path of ["/pi", "/codex"]) {
    client.send(1, { op: "request", method: "GET", path });
    expect(await client.next()).toEqual({ id: 1, type: "response", value: { status: "ready", models: [] } });
  }
  client.send(2, { op: "request", method: "PUT", path: "/settings", body: { models: {} } });
  expect(await client.next()).toEqual({ id: 2, type: "response", value: { ok: false, fields: ["teammates.0.runtime"] } });
  for (const value of ["dummy-value", ""]) {
    client.send(3, { op: "request", method: "PUT", path: "/settings/keys", body: { name: "DEMO_KEY", value } });
    expect(await client.next()).toEqual({ id: 3, type: "response", value: { ok: true, restartRequired: true } });
  }
  client.send(4, { op: "request", method: "PUT", path: "/settings/keys", body: { name: "REFUSED", value: "dummy" } });
  expect(await client.next()).toEqual({ id: 4, type: "error", status: 400 });
  for (const body of [{ name: "DEMO_KEY", value: "a\nb" }, { name: "invalid/", value: "x" }]) {
    client.send(5, { op: "request", method: "PUT", path: "/settings/keys", body });
    expect(await client.next()).toEqual({ id: 5, type: "error", status: 400 });
  }
  expect(calls).toEqual(["GET /pi", "GET /codex", "PUT /settings", "PUT /settings/keys", "PUT /settings/keys", "PUT /settings/keys"]);
});

test("partial, oversize, malformed and cancelled uploads never reach the socket", async () => {
  const paths: string[] = [];
  await using client = bridge(req => {
    paths.push(new URL(req.url).pathname);
    return new Response("not an image", { headers: { "content-type": "image/svg+xml" } });
  });
  const start = {
    op: "upload", name: "photo.png", size: FILE_CHUNK_BYTES + 1, offset: 0,
    data: Buffer.alloc(FILE_CHUNK_BYTES, 255).toString("base64"),
  } as const;
  client.send(1, start);
  expect(await client.next()).toEqual({ id: 1, type: "response", value: null });
  client.send(1, { op: "cancel" });
  for (const command of [
    { ...start, offset: FILE_CHUNK_BYTES, data: "AQ==" },
    { ...start, size: 0, data: "" },
    { ...start, size: 1, name: "../secret", data: "AQ==" },
    { ...start, size: 1, data: "A?==" },
    { op: "request", method: "GET", path: "/uploads/1234567890abcdef" },
    { op: "openImage", uploadId: "../file" },
    { op: "image", uploadId: "file:///etc/passwd" },
  ] as const) {
    client.send(1, command);
    expect(await client.next()).toEqual({ id: 1, type: "error", status: 400 });
  }
  client.send(2, { ...start, size: MAX_UPLOAD_BYTES + 1 });
  expect(await client.next()).toEqual({ id: 2, type: "error", status: 413 });
  client.send(3, { op: "image", uploadId: "1234567890abcdef" });
  expect(await client.next()).toEqual({ id: 3, type: "error", status: 415 });
  expect(paths).toEqual(["/uploads/1234567890abcdef"]);
});

test("a full 20 MiB file round trips as bytes and keeps its original filename", async () => {
  const name = "图 + #&?.png";
  const bytes = Buffer.alloc(MAX_UPLOAD_BYTES);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const meta = { id: "1234567890abcdef", mime: "image/png", size: bytes.length, name };
  let received: Uint8Array | undefined;
  let serverName = "";
  await using client = bridge(async req => {
    const url = new URL(req.url);
    if (url.pathname === "/uploads" && req.method === "POST") {
      serverName = url.searchParams.get("name") ?? "";
      received = await req.bytes();
      return Response.json(meta, { status: 201 });
    }
    return new Response(bytes, { headers: { "content-type": "image/png" } });
  });
  for (let offset = 0; offset < bytes.length; offset += FILE_CHUNK_BYTES) {
    const data = bytes.subarray(offset, offset + FILE_CHUNK_BYTES).toString("base64");
    client.send(1, { op: "upload", name, size: bytes.length, offset, data });
    expect(await client.next()).toEqual({ id: 1, type: "response", value: offset + FILE_CHUNK_BYTES >= bytes.length ? meta : null });
  }
  expect(serverName).toBe(name);
  expect(received && bytes.equals(received)).toBe(true);
  client.send(2, { op: "image", uploadId: meta.id });
  const parts: Buffer[] = [];
  while (true) {
    const reply = await client.next();
    if (reply.type === "bytes") parts.push(Buffer.from(reply.data, "base64"));
    else {
      expect(reply).toEqual({ id: 2, type: "response", value: { size: bytes.length, mime: meta.mime } });
      break;
    }
  }
  expect(Buffer.concat(parts).equals(bytes)).toBe(true);
}, 20_000);

test("link routing permits explicit web and mail links and only reveals local files", () => {
  const home = "/Users/demo";
  expect(linkTarget("https://example.com/a?q=1", home)).toEqual({ kind: "external", value: "https://example.com/a?q=1" });
  expect(linkTarget("HTTP://[::1]", home)).toEqual({ kind: "external", value: "http://[::1]/" });
  expect(linkTarget("mailto:me@example.org", home)).toEqual({ kind: "external", value: "mailto:me@example.org" });
  for (const input of ["~/My%20Notes/run.command", "/Users/demo/My Notes/run.command", "file:///Users/demo/My%20Notes/run.command"]) {
    expect(linkTarget(input, home)).toEqual({ kind: "reveal", value: "/Users/demo/My Notes/run.command" });
  }
});

test("unsafe link types and paths are rejected by the helper without a socket request", async () => {
  const requests: string[] = [];
  await using client = bridge(req => { requests.push(req.url); return Response.json({}); });
  const unsafe = ["javascript:alert(1)", "file://host/share", "//host", "/%2Fhost", "/tmp/%2e.%2Fpasswd", "~/../etc",
    "file:///a/%00b", "http://", "https://a@b/path", "http:///path", "mailto:user@x.test?attach=a", "data:text/html,test",
    "-a Preview", "xcode://open", "relative/path", "/tmp/\n-b"];
  for (const [index, url] of unsafe.entries()) {
    expect(linkTarget(url, "/Users/demo")).toBeNull();
    client.send(index + 1, { op: "openLink", url });
    expect(await client.next()).toEqual({ id: index + 1, type: "error" });
  }
  expect(requests).toEqual([]);
});
