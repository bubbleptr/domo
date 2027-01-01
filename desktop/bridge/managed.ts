/** Only a packaged helper with a fixed checkout and Bun executable may manage domod. */
import { Database } from "bun:sqlite";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { MANAGED_STOP_PATH, type StateSnapshot } from "../../daemon/src/protocol.ts";

type Options = { root: string; bun: string; home: string; timeoutMs?: number };
type Owner = { pid: number; marker: string; socket: string };

export class ManagedError extends Error {
  constructor(readonly code: "busy" | "unmanaged" | "timeout" | "unavailable") {
    super({
      busy: "Wait for tasks and background commands to finish before restarting domod.",
      unmanaged: "Could not verify that this app started domod.",
      timeout: "Timed out waiting for domod.",
      unavailable: "Could not start or contact domod. Check the daemon log.",
    }[code]);
  }
}

function running(state: StateSnapshot) {
  // Even an in-review task can have a worker draining the current run.
  if (Object.values(state.projectStreams ?? {}).some(stream => stream.activity || stream.typing)) return true;
  return !!state.activity || !!state.typing || state.tasks.some(({ status, pulse }) =>
    !["completed", "closed", "dead", "in_review"].includes(status) ||
    pulse?.runStartedAt != null || pulse?.runningOn != null || pulse?.queuedOn != null || pulse?.retrying);
}

function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) throw new ManagedError("unmanaged");
  try { process.kill(pid, 0); return true; }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw new ManagedError("unmanaged");
  }
}

function regular(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new ManagedError("unmanaged");
  return stat;
}

export function createManaged({ root, bun, home, timeoutMs = 5_000 }: Options) {
  if (![root, bun, home].every(isAbsolute)) throw new ManagedError("unavailable");
  const socket = join(home, "domo.sock");
  const pidFile = join(home, "domod.pid");
  const entry = join(root, "daemon/src/main.ts");
  const args = (marker: string) => [bun, "--no-env-file", entry, "--domo-managed=" + marker];

  function socketID() {
    const info = lstatSync(socket, { throwIfNoEntry: false, bigint: true });
    if (info && !info.isSocket()) throw new ManagedError("unmanaged");
    return info ? info.dev + ":" + info.ino + ":" + info.ctimeNs : "";
  }

  function pid() {
    const info = regular(pidFile);
    if (!info) return;
    if (info.size > 32) throw new ManagedError("unmanaged");
    const value = readFileSync(pidFile, "utf8").trim();
    if (!/^[1-9][0-9]{0,9}$/.test(value) || Number(value) < 2 || Number(value) > 0x7fffffff) throw new ManagedError("unmanaged");
    return Number(value);
  }

  // Validate the actual leader of the detached process group and its full launch command.
  // A stale pid file, a reused PID or an unrelated server must not receive a stop request.
  function verify(owner: Owner | null) {
    if (!owner || !owner.socket || owner.socket !== socketID() || owner.pid !== pid() || owner.pid === process.pid ||
        !/^[a-f0-9-]{36}$/.test(owner.marker) || !alive(owner.pid)) throw new ManagedError("unmanaged");
    const ps = Bun.spawnSync(["/bin/ps", "-ww", "-p", String(owner.pid), "-o", "pgid=", "-o", "command="], {
      timeout: 1_000, stdin: "ignore", stderr: "ignore",
    });
    const row = ps.stdout.toString().trim().match(/^(\d+)\s+(.+)$/);
    if (!ps.success || Number(row?.[1]) !== owner.pid || row?.[2] !== args(owner.marker).join(" ")) {
      throw new ManagedError("unmanaged");
    }
    return owner;
  }

  async function stopIfIdle(owner: Owner) {
    // A chat snapshot cannot see background shell jobs. Only the verified
    // daemon can reserve an idle shutdown. Never fall back to signalling it.
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetch("http://domod" + MANAGED_STOP_PATH, {
      unix: socket, method: "POST", headers: { "x-domo-managed": owner.marker },
      signal, redirect: "error", keepalive: false,
    }).catch(() => { throw new ManagedError(signal.aborted ? "timeout" : "unavailable"); });
    if (response.status === 409) throw new ManagedError("busy");
    if (response.status !== 202) throw new ManagedError("unmanaged");
  }

  async function state() {
    if (!socketID()) return;
    const signal = AbortSignal.timeout(Math.min(2_000, timeoutMs));
    try {
      const response = await fetch("http://domod/state", { unix: socket, signal, redirect: "error", keepalive: false });
      if (response.status !== 200) throw new ManagedError("unavailable");
      const snapshot = await response.json() as StateSnapshot;
      if (!Array.isArray(snapshot.feed) || !Array.isArray(snapshot.tasks) || typeof snapshot.typing !== "string") {
        throw new ManagedError("unavailable");
      }
      return snapshot;
    } catch (e) {
      if (signal.aborted) throw new ManagedError("timeout");
      if (["ENOENT", "ECONNREFUSED", "ConnectionRefused"].includes((e as NodeJS.ErrnoException).code ?? "")) return;
      throw e;
    }
  }

  function launch(marker: string) {
    const log = join(home, "domod.log");
    regular(log);
    const { O_CREAT, O_WRONLY, O_APPEND, O_NOFOLLOW } = constants;
    const fd = openSync(log, O_CREAT | O_WRONLY | O_APPEND | O_NOFOLLOW, 0o600);
    try {
      const child = Bun.spawn(args(marker), {
        detached: true, cwd: root, stdio: ["ignore", fd, fd],
        env: {
          HOME: process.env.HOME, USER: process.env.USER, LANG: process.env.LANG, TMPDIR: process.env.TMPDIR,
          DOMO_HOME: home, PATH: dirname(bun) + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        },
      });
      child.unref();
      return child;
    } finally { closeSync(fd); }
  }

  // A small, separate journal provides a crash-released cross-process lock and
  // persists the launch marker across app exits. Never open domod's own database.
  async function locked(restart: boolean) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const previous = socketID();
    const previousPID = restart ? pid() : undefined;
    const journal = join(home, "domod-manager.sqlite");
    if (!regular(journal)) closeSync(openSync(journal, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
    const db = new Database(journal);
    try {
      const deadline = performance.now() + timeoutMs * 2;
      while (true) {
        try { db.exec("BEGIN IMMEDIATE"); break; }
        catch (e) {
          if ((e as { code?: string }).code !== "SQLITE_BUSY") throw e;
          if (performance.now() >= deadline) throw new ManagedError("timeout");
          await Bun.sleep(50);
        }
      }
      db.exec("CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY, pid INTEGER, marker TEXT, socket TEXT)");
      const owner = db.query<Owner, []>("SELECT pid, marker, socket FROM owner WHERE id=1").get();
      const current = await state();
      if (current) {
        if (owner && !owner.socket && owner.pid === pid()) {
          // A previous launch reached readiness after our timeout.
          owner.socket = socketID();
          verify(owner);
          db.run("UPDATE owner SET socket=? WHERE id=1", [owner.socket]);
        }
        // Another window may have already serviced this restart request.
        if (!restart || previous !== socketID() || previousPID !== pid()) return;
        if (running(current)) throw new ManagedError("busy");
        const target = verify(owner);
        await stopIfIdle(target);
        const until = performance.now() + timeoutMs;
        while (alive(target.pid)) {
          if (performance.now() >= until) throw new ManagedError("timeout");
          await Bun.sleep(50);
        }
        // launchd or another application may have taken over.
        if (await state()) return;
      }

      const recorded = pid();
      if (recorded && alive(recorded)) throw new ManagedError("unmanaged");
      if (owner && alive(owner.pid)) throw new ManagedError("unmanaged");
      const marker = crypto.randomUUID();
      const child = launch(marker);
      db.run("INSERT OR REPLACE INTO owner VALUES (1, ?, ?, '')", [child.pid, marker]);
      const until = performance.now() + timeoutMs;
      while (performance.now() < until) {
        if (child.exitCode != null) throw new ManagedError("unavailable");
        if (pid() === child.pid && await state()) {
          db.run("UPDATE owner SET socket=? WHERE id=1", [socketID()]);
          return;
        }
        await Bun.sleep(50);
      }
      throw new ManagedError("timeout");
    } finally {
      // Retain even a slow-starting child's PID so a retry cannot spawn over it.
      try { if (db.inTransaction) db.exec("COMMIT"); }
      finally { db.close(); }
    }
  }

  async function manage(restart: boolean) {
    try { await locked(restart); }
    catch (e) {
      if (e instanceof ManagedError) throw e;
      throw new ManagedError("unavailable");
    }
  }

  return { ensure: () => manage(false), restart: () => manage(true) };
}
