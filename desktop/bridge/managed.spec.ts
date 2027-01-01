import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createManaged } from "./managed.ts";

// A sacrificial script with no imports from the actual daemon. All of its
// files, its socket, and the launcher's SQLite journal live under a private temp dir.
const service = `
  import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
  import { join } from "node:path";
  const home = process.env.DOMO_HOME;
  const file = name => join(home, name);
  const mode = () => JSON.parse(readFileSync(file("state.json"), "utf8"));
  const record = event => appendFileSync(file("events"), event + " " + process.pid + "\\n");
  const pid = file("domod.pid");
  const shutdown = () => {
    if (existsSync(pid) && +readFileSync(pid) === process.pid) rmSync(pid);
    record("exit");
    process.exit(0);
  };
  setTimeout(shutdown, 12_000);
  record("spawn");
  console.log("started " + process.pid);
  console.error("path " + process.env.PATH);
  console.log("cwd " + process.cwd());
  if (mode().delay) await Bun.sleep(mode().delay);
  const server = Bun.serve({
    unix: file("domo.sock"),
    fetch(request) {
      if (new URL(request.url).pathname === "/stop-test") {
        setTimeout(shutdown, 10);
        return new Response("bye");
      }
      const options = mode();
      if (new URL(request.url).pathname === "/managed/stop-if-idle" && !options.legacy) {
        if (request.method !== "POST" || "--domo-managed=" + request.headers.get("x-domo-managed") !== process.argv[2])
          return new Response(null, { status: 404 });
        if (options.backgroundJob) return new Response(null, { status: 409 });
        record("stop");
        if (!options.ignore) setImmediate(() => {
          server.stop(true);
          setTimeout(shutdown, 100);
        });
        return new Response(null, { status: 202 });
      }
      if (options.hang) return new Promise(() => {});
      if (options.invalid) return Response.json({});
      return Response.json({ feed: [], tasks: options.tasks || [], typing: options.typing || "", projectStreams: options.projectStreams });
    },
  });
  writeFileSync(pid, process.pid + "\\n");
  process.on("SIGTERM", () => {
    record("term");
    if (mode().ignore) return;
    server.stop(true);
    setTimeout(shutdown, 100);
  });
`;

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dm test-")));
  const home = join(root, "home");
  const fields = { root, bun: process.execPath, home };
  const entry = join(root, "daemon/src/main.ts");
  mkdirSync(dirname(entry), { recursive: true });
  mkdirSync(home);
  writeFileSync(entry, service);
  const path = (name: string) => join(home, name);
  const mode = (data: object) => writeFileSync(path("state.json"), JSON.stringify(data));
  const read = (name: string) => readFileSync(path(name), "utf8");
  const events = () => read("events").trim().split("\n");
  const pid = () => Number(read("domod.pid"));
  mode({});
  return {
    fields, mode, events, path, pid, read,
    async [Symbol.asyncDispose]() {
      if (existsSync(path("domo.sock"))) {
        await fetch("http://domod/stop-test", {
          unix: path("domo.sock"), signal: AbortSignal.timeout(500), keepalive: false,
        }).catch(() => {});
        for (let i = 0; i < 50 && !events().at(-1)?.startsWith("exit "); i++) await Bun.sleep(10);
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("concurrent windows launch one detached daemon and coordinate one restart even across a helper relaunch", async () => {
  await using f = fixture();
  const first = createManaged(f.fields);
  const second = createManaged(f.fields);
  await Promise.all([first.ensure(), second.ensure(), first.ensure()]);
  const initial = f.pid();
  expect(f.events()).toEqual(["spawn " + initial]);
  const manager = createManaged(f.fields);
  await Promise.all([manager.restart(), first.restart(), second.ensure()]);
  const next = f.pid();
  expect(next).not.toBe(initial);
  expect(f.events()).toEqual(["spawn " + initial, "stop " + initial, "exit " + initial, "spawn " + next]);
  const log = f.read("domod.log");
  expect(log).toContain("started " + initial);
  expect(log).toContain("started " + next);
  expect(log).toContain("path " + dirname(process.execPath) + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:");
  expect(log).toContain("cwd " + f.fields.root);
});

test("an active task, draining run, queued turn or front-end stream prevents a restart", async () => {
  await using f = fixture();
  const manager = createManaged(f.fields);
  await manager.ensure();
  for (const task of [
    { status: "queued" }, { status: "active" }, { status: "awaiting_user" },
    { status: "in_review", pulse: { runStartedAt: 100 } }, { status: "completed", pulse: { queuedOn: "coder" } },
  ]) {
    f.mode({ tasks: [task] });
    await expect(manager.restart()).rejects.toMatchObject({ code: "busy" });
  }
  f.mode({ typing: "working" });
  await expect(manager.restart()).rejects.toMatchObject({ code: "busy" });
  f.mode({ projectStreams: { atlas: { typing: "", activity: "working" } } });
  await expect(manager.restart()).rejects.toMatchObject({ code: "busy" });
  // Both cases serve an idle-looking /state. Neither allows a fallback SIGTERM.
  f.mode({ backgroundJob: true });
  await expect(manager.restart()).rejects.toMatchObject({ code: "busy" });
  f.mode({ legacy: true });
  await expect(manager.restart()).rejects.toMatchObject({ code: "unmanaged" });
  expect(f.events()).toEqual(["spawn " + f.pid()]);
});

test("a separately started service is reused but never taken over", async () => {
  await using f = fixture();
  const { root, home, bun } = f.fields;
  const external = Bun.spawn([bun, "--no-env-file", join(root, "daemon/src/main.ts")], {
    cwd: root, env: { HOME: home, DOMO_HOME: home }, stdio: ["ignore", "ignore", "ignore"],
  });
  try {
    for (let i = 0; i < 100 && !existsSync(f.path("domod.pid")); i++) await Bun.sleep(20);
    expect(f.pid()).toBe(external.pid);
    const managed = createManaged(f.fields);
    await managed.ensure();
    await expect(managed.restart()).rejects.toMatchObject({ code: "unmanaged" });
    expect(f.events()).toEqual(["spawn " + external.pid]);
  } finally {
    external.kill("SIGTERM");
    await external.exited;
  }
});

test("forged pids and a mismatched launch marker cannot signal a process", async () => {
  await using f = fixture();
  const manager = createManaged(f.fields);
  await manager.ensure();
  const actual = f.pid();
  for (const wrong of ["0", "-1", "12oops", "4294967297", String(process.pid)]) {
    writeFileSync(f.path("domod.pid"), wrong);
    await expect(manager.restart()).rejects.toMatchObject({ code: "unmanaged" });
  }
  writeFileSync(f.path("domod.pid"), String(actual));
  const db = new Database(f.path("domod-manager.sqlite"));
  db.run("UPDATE owner SET marker=?", [crypto.randomUUID()]);
  db.close();
  await expect(manager.restart()).rejects.toMatchObject({ code: "unmanaged" });
  await manager.ensure();
  expect(f.events()).toEqual(["spawn " + actual]);
});

test("an invalid or unresponsive service is never replaced, and shutdown has a deadline", async () => {
  await using f = fixture();
  await createManaged(f.fields).ensure();
  const manager = createManaged({ ...f.fields, timeoutMs: 250 });
  const initial = f.pid();
  f.mode({ invalid: true });
  await expect(manager.ensure()).rejects.toMatchObject({ code: "unavailable" });
  f.mode({ hang: true });
  await expect(manager.ensure()).rejects.toMatchObject({ code: "timeout" });
  f.mode({ ignore: true });
  await expect(manager.restart()).rejects.toMatchObject({ code: "timeout" });
  expect(f.events()).toEqual(["spawn " + initial, "stop " + initial]);
});

test("a slow launch never starts a second daemon when the first call times out", async () => {
  await using f = fixture();
  f.mode({ delay: 500 });
  const manager = createManaged({ ...f.fields, timeoutMs: 150 });
  await expect(manager.ensure()).rejects.toMatchObject({ code: "timeout" });
  await expect(manager.ensure()).rejects.toMatchObject({ code: "unmanaged" });
  for (let i = 0; i < 100 && !existsSync(f.path("domod.pid")); i++) await Bun.sleep(20);
  await manager.ensure();
  expect(f.events()).toEqual(["spawn " + f.pid()]);
  f.mode({});
  const previous = f.pid();
  await createManaged(f.fields).restart();
  expect(f.pid()).not.toBe(previous);
});
