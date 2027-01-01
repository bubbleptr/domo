import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StateSnapshot } from "../../daemon/src/protocol.ts";
import { bridgeCommand } from "./build.ts";

const nsh = Bun.which("nsh");
if (!nsh) console.warn("Skipping NSH integration tests. Put nsh 0.12.0 on PATH and run bun test desktop/bridge.");
const desktop = join(import.meta.dir, "..");
let bin: string | undefined;

async function run(cmd: string[], cwd: string, env: Record<string, string>) {
  const child = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  const [code, out, err] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`Bridge integration failed (exit ${code})\n${out}\n${err}`);
}

beforeAll(async () => {
  if (!nsh) return;
  bin = mkdtempSync(join(tmpdir(), "dmb-bin-"));
  const output = join(bin, "domo-desktop-bridge");
  await run(bridgeCommand(output), bin, { HOME: bin, TMPDIR: bin, PATH: process.env.PATH ?? "" });
  // macOS can terminate an invalid Mach-O before the first pipe message.
  if (process.platform === "darwin") {
    await run(["/usr/bin/codesign", "--verify", "--strict", output], bin, { HOME: bin });
  }
}, 30_000);

afterAll(() => {
  if (bin) rmSync(bin, { recursive: true, force: true });
});

// A private headless project supplies the writable cwd that a desktop host supplies itself.
async function project() {
  const dir = mkdtempSync(join(tmpdir(), "dmb-"));
  const socketHome = join(dir, "instance");
  const home = join(dir, "home");
  const env = { HOME: home, DOMO_HOME: socketHome, TMPDIR: dir, PATH: bin + ":" + process.env.PATH };
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    mkdirSync(socketHome);
    mkdirSync(home);
    const config = await Bun.file(join(desktop, "nsh.json")).json();
    expect(config.capabilities.process.execute).toEqual(["domo-desktop-bridge"]);
    expect(config.capabilities.process.env).toEqual(["DOMO_HOME"]);
    config.capabilities.fs = { write: [dir] };
    writeFileSync(join(dir, "nsh.json"), JSON.stringify(config));
    symlinkSync(join(desktop, "src"), join(dir, "src"), "dir");
    return {
      dir, env, socket: join(socketHome, "domo.sock"),
      test: () => run([nsh!, "test", "Probe.test.tsx"], dir, env),
      [Symbol.dispose]: cleanup,
    };
  } catch (e) {
    cleanup();
    throw e;
  }
}

test.skipIf(!nsh)("NSH live transport subscribes, reads, writes and disposes against an isolated socket", async () => {
  using probe = await project();
  const { dir, socket } = probe;
  const calls: string[] = [];
  const server = Bun.serve({
    unix: socket,
    async fetch(req) {
      const url = new URL(req.url);
      calls.push(req.method + " " + url.pathname + url.search);
      if (url.pathname === "/events") {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"typing","delta":"你好"}\n\n'));
          },
        }), { headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.pathname === "/state") return Response.json({ feed: [{ body: "snapshot" }] });
      if (url.pathname === "/send" && (await req.json() as { text: string }).text === "hello") {
        return Response.json({ ok: true }, { status: 202 });
      }
      return Response.json({ error: "unexpected route" }, { status: 400 });
    },
  });
  try {
    writeFileSync(join(dir, "App.tsx"), `
      import { cleanup, mount, signal, Text, View } from "nsh";
      import { createLiveTransport } from "./src/live";
      mount(() => {
        const client = createLiveTransport(${JSON.stringify(dir)});
        const incoming = signal("");
        const status = signal("connecting");
        const fail = (error: Error) => status.set(error.message);
        cleanup(() => client.dispose());
        let stop: () => void;
        client.subscribe(true, event => {
          if (event.type === "typing") incoming.set(event.delta);
        }, fail).then(async close => {
          stop = close;
          const snapshot = await client.request("GET", "/state");
          status.set(snapshot.feed[0].body);
        }).catch(fail);
        async function send() {
          const result = await client.request("POST", "/send", { text: "hello" });
          stop();
          client.dispose();
          const closed = await client.request("GET", "/state").then(() => false, () => true);
          if (result.ok && closed) status.set("sent and closed");
        }
        return <View>
          <Text>{status()}</Text><Text>{incoming()}</Text>
          <View testID="send" onPress={() => send().catch(fail)}><Text>Send</Text></View>
        </View>;
      });
    `);
    writeFileSync(join(dir, "Probe.test.tsx"), `
      import { open, test } from "nsh/test";
      test("live", async () => {
        const app = await open("./App.tsx", { platform: "macos" });
        await app.waitFor("text:snapshot");
        await app.waitFor("text:你好");
        await app.press("id:send");
        await app.waitFor("text:sent and closed");
      });
    `);
    await probe.test();
    expect(calls).toEqual(["GET /events?focused=1", "GET /state", "POST /send"]);
  } finally {
    await server.stop(true);
  }
}, 30_000);

test.skipIf(!nsh)("NSH goes online and reconnects with a snapshot larger than 8 MiB", async () => {
  using probe = await project();
  const { dir, socket } = probe;
  const body = '你好🗂\n"\\'.repeat(2800);
  const feed: StateSnapshot["feed"] = Array.from({ length: 200 }, (_, i) => ({
    seq: i + 1, at: i, body: body + i, kind: "user", data: null, origin: null, resolved: false,
  }));
  expect(Buffer.byteLength(JSON.stringify(feed))).toBeGreaterThan(8 * 1024 * 1024);
  const calls: string[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let snapshots = 0;
  const server = Bun.serve({
    unix: socket,
    fetch(req) {
      const path = new URL(req.url).pathname;
      calls.push(path);
      if (path === "/events") return new Response(new ReadableStream({
        start(controller) {
          stream = controller;
          controller.enqueue(new TextEncoder().encode(
            'data: {"type":"typing","delta":"你"}\n\ndata: {"type":"typing","delta":"好"}\n\n',
          ));
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
      if (path === "/state") return Response.json({ feed, tasks: [], typing: String(++snapshots) });
      if (path === "/send") {
        stream.close();
        return Response.json({ ok: true });
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    writeFileSync(join(dir, "App.tsx"), `
      import { cleanup, mount, Text, View } from "nsh";
      import { createLiveTransport } from "./src/live";
      import { createModel } from "./src/model";
      mount(() => {
        const model = createModel(createLiveTransport(${JSON.stringify(dir)}), false);
        cleanup(model.dispose);
        void model.connect();
        const body = ${JSON.stringify(body)};
        const status = () => {
          const { feed, typing } = model.state();
          if (!model.online()) return model.connection();
          if (feed.length !== 200 || !feed.every((item, i) => item.body === body + i)) return "corrupt";
          return "online " + typing;
        };
        return <View>
          <Text>{status()}</Text>
          <View testID="drop" onPress={() => model.request("POST", "/send", { text: "disconnect" })}><Text>Drop</Text></View>
        </View>;
      });
    `);
    writeFileSync(join(dir, "Probe.test.tsx"), `
      import { open, test } from "nsh/test";
      test("large snapshot", async () => {
        const app = await open("./App.tsx", { platform: "macos" });
        await app.waitFor("text:online 1你好", { timeout: 7000 });
        await app.press("id:drop");
        await app.waitFor("text:online 2你好", { timeout: 7000 });
      });
    `);
    await probe.test();
    expect(calls).toEqual(["/events", "/state", "/send", "/events", "/state"]);
  } finally { await server.stop(true); }
}, 30_000);

test.skipIf(!nsh)("live Chat sends a message and resolves one of two scripted teammate questions", async () => {
  using app = await project();
  const { dir, env, socket } = app;
  const daemon = Bun.spawn([
    process.execPath, "--no-env-file", join(desktop, "../daemon/test/serve-scripted.ts"), socket,
  ], { cwd: dir, env, stdout: "ignore", stderr: "pipe" });
  try {
    const deadline = Date.now() + 5_000;
    while (!existsSync(socket)) {
      if (daemon.exitCode !== null) throw new Error("Scripted domod failed: " + await new Response(daemon.stderr).text());
      if (Date.now() > deadline) throw new Error("Scripted domod did not bind the test socket.");
      await Bun.sleep(20);
    }
    writeFileSync(join(dir, "App.tsx"), `
      import { createLiveTransport } from "./src/live";
      import { start } from "./src/shell";
      start(createLiveTransport(${JSON.stringify(dir)}), false);
    `);
    writeFileSync(join(dir, "Probe.test.tsx"), `
      import { expect, open, test } from "nsh/test";
      test("send, reply and review", async () => {
        const app = await open("./App.tsx", { platform: "macos", width: 1060, height: 900 });
        await app.waitFor("label:Online");
        await app.waitFor("id:project-picker >> text:全部");
        await app.press("id:project-picker");
        await app.press("text:新建项目…");
        await app.type("id:project-name", "Atlas");
        await app.type("id:project-rootPath", ${JSON.stringify(dir)});
        await app.type("id:project-constraintsPath", "App.tsx");
        await app.press("id:project-save");
        await app.waitFor("id:project-picker >> text:Atlas");
        await app.press("id:project-picker");
        await app.press("text:配置项目…");
        await app.waitFor("id:project-description");
        expect(app.value("id:project-name")).toBe("Atlas");
        await app.waitFor("text:目录可用 · 约束文档可用");
        await app.type("id:project-description", "Field notes");
        await app.press("id:project-save");
        await app.waitFor("id:project-dialog", { state: "gone" });
        await app.press("id:project-picker");
        await app.press("text:归档项目");
        await app.waitFor("id:project-picker >> text:全部");
        await app.press("id:project-picker");
        await app.press("text:恢复 Atlas");
        await app.waitFor("id:project-picker >> text:Atlas");
        await app.waitFor("id:composer");
        app.onPick(() => [{ name: "binary.dat", data: new Uint8Array(1050000).fill(217) }]);
        await app.press("id:attach");
        await app.waitFor("id:uploaded:1", { timeout: 10000 });
        await app.paste("id:composer", { files: [${JSON.stringify(join(desktop, "../client/fixtures/shot.png"))}] });
        await app.waitFor("id:thumbnail:uploaded:2");
        await app.type("id:composer", "clean the build");
        await app.press("id:send");
        await app.waitFor("text:clean the build");
        await app.waitFor("id:reply-input:call:q1");
        await app.waitFor("id:reply-input:call:q2");
        await app.type("id:reply-input:call:q1", "Not now");
        await app.press("id:send-reply:call:q1");
        await app.waitFor("id:reply-input:call:q1", { state: "gone" });
        await app.waitFor("text:Finished cleaning the build.");
        await app.press("id:project-picker");
        await app.press("text:全部");
        expect(app.shows("text:clean the build")).toBe(false);
        expect(app.shows("text:Finished cleaning the build.")).toBe(false);
        expect(app.shows("id:reply-input:call:q2")).toBe(false);
        await app.press("id:nav:inbox");
        await app.waitFor("id:inbox-decision:call:q2");
        expect(app.shows("id:inbox-decision:call:q1")).toBe(false);
      });
      test("a fresh connection can read the project feed", async () => {
        const app = await open("./App.tsx", { platform: "macos", width: 1060, height: 900 });
        await app.waitFor("label:Online");
        await app.press("id:project-picker");
        await app.press("text:Atlas");
        await app.waitFor("text:clean the build");
        await app.waitFor("text:Finished cleaning the build.");
        expect(app.shows("id:load-earlier")).toBe(false);
      });
    `);
    await app.test();
    const state = await (await fetch("http://domod/state", { unix: socket })).json() as StateSnapshot;
    expect(state.projects).toMatchObject([{ name: "Atlas", status: "active", rev: 4, description: "Field notes" }]);
    expect(state.tasks.map(task => task.projectId)).toEqual([state.projects![0]!.id, state.projects![0]!.id]);
    expect(state.tasks.map(task => task.constraintsStatus)).toEqual(["included", "included"]);
    expect(state.feed.find(item => item.kind === "user")?.projectId).toBe(state.projects![0]!.id);
    expect(state.feed.filter(item => item.kind === "user").map(item => item.body)).toEqual(["clean the build"]);
    const files = state.feed.find(item => item.kind === "user")?.attachments ?? [];
    expect(files.map(file => file.name)).toEqual(["binary.dat", "shot.png"]);
    const data = await (await fetch("http://domod/uploads/" + files[0]!.id, { unix: socket })).bytes();
    expect(Buffer.alloc(1050000, 217).equals(data)).toBe(true);
    expect(state.feed.find(item => item.data?.id === "call:q1")?.resolved).toBe(true);
    expect(state.openDecisions?.map(item => item.data?.id)).toEqual(["call:q2"]);
    expect(state.tasks.find(task => task.worker === "coder-1")?.status).toBe("in_review");
  } finally {
    daemon.kill("SIGTERM");
    const timer = setTimeout(() => daemon.kill("SIGKILL"), 2_000);
    await daemon.exited;
    clearTimeout(timer);
  }
}, 30_000);

test.skipIf(!nsh)("live Tasks claims a legacy item and refreshes the project filter over SSE", async () => {
  using app = await project();
  const { dir, socket } = app;
  const { cleanup, world } = await import("../../daemon/test/support.ts");
  const { serve } = await import("../../daemon/src/transport/server.ts");
  const { d, store } = await world({});
  const atlas = d.projects.save(null, { name: "Atlas" });
  store.db.run(`INSERT INTO domo_tasks (id, title, status, created_at, updated_at)
    VALUES ('task:deadbeef', 'Old task', 'completed', 100, 101)`);
  const server = serve(d, { unix: socket });
  try {
    writeFileSync(join(dir, "App.tsx"), `
      import { createLiveTransport } from "./src/live";
      import { start } from "./src/shell";
      start(createLiveTransport(${JSON.stringify(dir)}), false);
    `);
    writeFileSync(join(dir, "Probe.test.tsx"), `
      import { open, test } from "nsh/test";
      test("claim and filter", async () => {
        const app = await open("./App.tsx", { platform: "macos", width: 1060, height: 760 });
        await app.waitFor("label:Online");
        await app.press("id:nav:tasks");
        await app.press("id:tasks-filter/segment1");
        await app.press("id:assign:task:deadbeef");
        await app.press("text:Atlas");
        await app.waitFor("id:task:task:deadbeef", { state: "gone" });
        await app.press("id:project-picker");
        await app.press("text:Atlas");
        await app.waitFor("id:task-project:task:deadbeef >> text:Atlas");
      });
    `);
    await app.test();
    expect(d.state().tasks[0]).toMatchObject({ id: "task:deadbeef", workItemId: "legacy:task:deadbeef", projectId: atlas.id });
  } finally {
    await server.stop(true);
    await cleanup();
  }
}, 30_000);

test.skipIf(!nsh)("live preview reads a delivered snapshot and sends row feedback to the daemon", async () => {
  using app = await project();
  const { dir, env, socket } = app;
  const canvas = join(env.DOMO_HOME, "artifacts", "canvas");
  mkdirSync(canvas, { recursive: true });
  const artifact = { path: join(canvas, "cost-v2.csv"), id: "art:cost", label: "Costs", kind: "table", rev: 2 };
  writeFileSync(artifact.path, "Name,Cost\nPaper,20\nPen,8");
  const projectId = "proj:12ab3456-0000-4000-a000-0123456789ab";
  const feed = [{ seq: 1, kind: "domo", body: "Delivered", artifacts: [artifact], projectId }];
  const sent: unknown[] = [];
  const server = Bun.serve({
    unix: socket,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/events") return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(": hello\n\n")); },
      }), { headers: { "Content-Type": "text/event-stream" } });
      if (url.pathname === "/feed" && url.searchParams.get("projectId") === projectId) return Response.json({ feed, more: false });
      if (url.pathname === "/state") return Response.json({
        projects: [{ id: projectId, name: "Atlas", status: "active", rev: 1, createdAt: 1, updatedAt: 1 }],
        tasks: [], typing: "", feed, projectStreams: {},
      });
      if (url.pathname === "/send") {
        sent.push(await req.json());
        return Response.json({ ok: true }, { status: 202 });
      }
      return Response.json({}, { status: 404 });
    },
  });
  try {
    writeFileSync(join(dir, "App.tsx"), `
      import { createLiveTransport } from "./src/live";
      import { start } from "./src/shell";
      start(createLiveTransport(${JSON.stringify(dir)}), false);
    `);
    writeFileSync(join(dir, "Probe.test.tsx"), `
      import { open, test } from "nsh/test";
      test("snapshot", async () => {
        const app = await open("./App.tsx", { platform: "macos", width: 1000, height: 720 });
        await app.waitFor("label:Online");
        await app.type("id:composer", "Global");
        await app.press("id:send");
        await app.waitFor("text:Thinking");
        await app.press("id:project-picker");
        await app.press("text:Atlas");
        await app.waitFor("id:artifact:1:0");
        await app.press("id:artifact:1:0");
        await app.waitFor("id:row:1");
        await app.press("id:row:1");
        await app.type("id:artifact-feedback", "Explain");
        await app.press("id:artifact-send");
        await app.waitFor("text:0 rows selected · 2 total");
      });
    `);
    await app.test();
    expect(sent).toEqual([
      { text: "Global" },
      { text: "Explain", projectId, artifactRef: { ...artifact, anchor: "Row 2", excerpt: "Name=Pen, Cost=8" } },
    ]);
  } finally { await server.stop(true); }
}, 30_000);
