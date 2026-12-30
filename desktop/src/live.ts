import process, { type ChildProcess } from "process";
import type { Command, Reply } from "../bridge/messages.ts";
import type { Transport } from "./transport.ts";

interface Listener {
  receive(reply: Reply): void;
  fail(error: Error): void;
}

/**
 * Create this at the window root. NSH ties the child to the reactive owner of its first use.
 * Desktop hosts supply an app data directory. A headless host needs an explicit writable cwd.
 * Only the helper belongs to this window. domod runs independently.
 */
export function createLiveTransport(cwd?: string): Transport {
  const pending = new Map<number, Listener>();
  let child: ChildProcess | undefined;
  let nextId = 1;
  let disposed = false;

  function disconnect() {
    const previous = child;
    child = undefined;
    const listeners = [...pending.values()];
    pending.clear();
    previous?.kill();
    for (const listener of listeners) listener.fail(new Error("Domo bridge closed."));
  }

  function connect(): ChildProcess {
    if (child) return child;
    const proc = process.spawn("domo-desktop-bridge", [], {
      stdin: "pipe",
      lines: true,
      ...(cwd ? { cwd } : {}),
    });
    child = proc;
    proc.on("exit", () => {
      if (proc !== child) return;
      child = undefined;
      disconnect();
    });
    proc.on("stdout", (line) => {
      if (proc !== child) return;
      let reply: Reply & { id: number };
      try {
        reply = JSON.parse(line);
      } catch {
        disconnect();
        return;
      }
      const listener = pending.get(reply?.id);
      if (!listener) return;
      if (reply.type === "response" || reply.type === "error") pending.delete(reply.id);
      if (reply.type === "error") {
        listener.fail(new Error(reply.status ? "domod HTTP " + reply.status : "Lost connection to domod."));
      } else {
        listener.receive(reply);
      }
    });
    // A child that exited immediately can call the exit listener during registration.
    if (child !== proc) throw new Error("Domo bridge closed.");
    return proc;
  }

  function start(id: number, command: Command, listener: Listener) {
    if (disposed) return listener.fail(new Error("Domo bridge closed."));
    try {
      const proc = connect();
      pending.set(id, listener);
      proc.write(JSON.stringify({ id, ...command }) + "\n");
    } catch {
      pending.delete(id);
      // Serialization or process errors must never expose request bodies or environment details.
      listener.fail(new Error(child ? "Could not send request to Domo bridge." : "Domo bridge unavailable."));
    }
  }

  return {
    request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown) {
      return new Promise<T>((resolve, reject) => {
        start(nextId++, { op: "request", method, path, body }, {
          receive: (reply) => {
            if (reply.type === "response") resolve(reply.value as T);
          },
          fail: reject,
        });
      });
    },
    subscribe(focused, onEvent, onClose) {
      return new Promise<() => void>((resolve, reject) => {
        const id = nextId++;
        let ready = false;
        start(id, { op: "subscribe", focused }, {
          receive(reply) {
            if (reply.type === "event") onEvent(reply.event);
            if (reply.type !== "ready") return;
            ready = true;
            resolve(() => {
              if (!pending.delete(id)) return;
              try {
                child?.write(JSON.stringify({ id, op: "cancel" }) + "\n");
              } catch {
                disconnect();
              }
            });
          },
          fail(error) {
            if (!ready) reject(error);
            else if (!disposed) onClose(error);
          },
        });
      });
    },
    dispose() {
      disposed = true;
      disconnect();
    },
  };
}
