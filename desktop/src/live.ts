import process, { type ChildProcess } from "process";
import { Buffer } from "buffer";
import type { Attachment } from "../../daemon/src/protocol.ts";
import type { Command, Reply } from "../bridge/messages.ts";
import type { Transport } from "./transport.ts";
import { FILE_CHUNK_BYTES, MAX_UPLOAD_BYTES } from "./fileLimits.ts";

interface Listener {
  receive(reply: Reply): void;
  fail(error: Error): void;
}

/**
 * Create this at the window root. NSH ties the child to the reactive owner of its first use.
 * Desktop hosts supply an app data directory. A headless host needs an explicit writable cwd.
 * Only the helper belongs to this window. domod runs independently.
 */
export function createLiveTransport(cwd?: string, packaged = false): Transport {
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
    const executable = packaged ? "asset:/bridge/bin/domo-app-bridge" : "domo-desktop-bridge";
    const proc = process.spawn(executable, [], {
      stdin: "pipe",
      lines: false,
      ...(cwd ? { cwd } : {}),
    });
    child = proc;
    // NSH caps a line at 8 MiB, but a snapshot can be larger. Its chunk mode
    // preserves UTF-8. Collect fragments per child and join once per JSON reply.
    const parts: string[] = [];
    proc.on("exit", () => {
      parts.length = 0;
      if (proc !== child) return;
      child = undefined;
      disconnect();
    });
    proc.on("stdout", chunk => {
      let start = 0;
      while (proc === child && start < chunk.length) {
        const end = chunk.indexOf("\n", start);
        if (end < 0) {
          parts.push(chunk.slice(start));
          return;
        }
        parts.push(chunk.slice(start, end));
        const line = parts.join("");
        parts.length = 0;
        receive(line);
        start = end + 1;
      }
    });
    function receive(line: string) {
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
        const messages = {
          busy: "Wait for tasks and background commands to finish before restarting.",
          timeout: "Timed out waiting for domod. Check the daemon log.",
          unmanaged: "This service is managed outside the app. Restart it from the service that started it.",
          unavailable: "Cannot reach domod. Check the daemon log.",
          open: "Could not open this file or folder.",
        };
        listener.fail(new Error(reply.reason ? messages[reply.reason] :
          reply.status ? "domod HTTP " + reply.status : "Lost connection to domod."));
      } else {
        listener.receive(reply);
      }
    }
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

  function cancel(id: number) {
    const listener = pending.get(id);
    pending.delete(id);
    listener?.fail(new Error("Transfer cancelled."));
    try { child?.write(JSON.stringify({ id, op: "cancel" }) + "\n"); }
    catch { disconnect(); }
  }

  function exchange<T>(id: number, command: Command, bytes?: (base64: string) => void) {
    return new Promise<T>((resolve, reject) => {
      start(id, command, {
        receive(reply) {
          if (reply.type === "response") resolve(reply.value as T);
          if (reply.type === "bytes" && bytes) {
            try { bytes(reply.data); }
            catch { cancel(id); }
          }
        },
        fail: reject,
      });
    });
  }

  async function readBlob(command: Command, signal: AbortSignal) {
    signal.throwIfAborted();
    const id = nextId++;
    const abort = () => cancel(id);
    signal.addEventListener("abort", abort);
    try {
      const parts: Uint8Array[] = [];
      let total = 0;
      const meta = await exchange<{ size: number; mime: string }>(id, command, data => {
        const part = Buffer.from(data, "base64");
        total += part.byteLength;
        if (total > MAX_UPLOAD_BYTES) throw Error("File exceeds 20 MB.");
        parts.push(part);
      });
      if (total !== meta.size) throw Error("Incomplete download.");
      return new Blob(parts, { type: meta.mime });
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  return {
    restart: packaged ? () => exchange<void>(nextId++, { op: "restart" }) : undefined,
    openLog: () => exchange<void>(nextId++, { op: "log" }),
    openWorkspace: name => exchange<void>(nextId++, { op: "workspace", name }),
    legacyPreferences() {
      return exchange<Record<string, string>>(nextId++, { op: "preferences" });
    },
    async upload(file, signal) {
      signal.throwIfAborted();
      const id = nextId++;
      const abort = () => cancel(id);
      signal.addEventListener("abort", abort);
      try {
        for (let offset = 0; offset < file.size; offset += FILE_CHUNK_BYTES) {
          const slice = await file.slice(offset, offset + FILE_CHUNK_BYTES).arrayBuffer();
          signal.throwIfAborted();
          const data = Buffer.from(slice).toString("base64");
          const uploaded = await exchange<Attachment | null>(id, { op: "upload", name: file.name, size: file.size, offset, data });
          if (uploaded) return uploaded;
        }
        throw Error("Incomplete upload.");
      } catch (e) {
        if (!signal.aborted) cancel(id);
        throw e;
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
    image(uploadId, signal) {
      return readBlob({ op: "image", uploadId }, signal);
    },
    openImage(uploadId) {
      return exchange<void>(nextId++, { op: "openImage", uploadId });
    },
    artifact(path, signal) {
      return readBlob({ op: "artifact", path }, signal);
    },
    openArtifact(path) {
      return exchange<void>(nextId++, { op: "openArtifact", path });
    },
    openLink(url) {
      return exchange<void>(nextId++, { op: "openLink", url });
    },
    request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown) {
      return exchange<T>(nextId++, { op: "request", method, path, body });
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
