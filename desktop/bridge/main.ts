/** Standalone Bun helper. Only this process knows how to reach the local Unix socket. */
import { legacyPreferences } from "./preferences.ts";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { openSnapshot, readSnapshot } from "./artifacts.ts";
import { createInterface } from "node:readline";
import type { Command, Reply } from "./messages.ts";
import { acceptChunk, cancelUpload, readImage, sendBinary } from "./binary.ts";
import { isRasterImage } from "../src/fileLimits.ts";
import { openImage } from "./preview.ts";
import { openLocation } from "./locations.ts";
import { createManaged, ManagedError } from "./managed.ts";
import { openLink } from "./links.ts";

const socket = join(process.env.DOMO_HOME || join(homedir(), ".domo"), "domo.sock");
// Only the release builder sets this compile-time constant. The development
// transport and the test suite cannot enable service management over stdin.
declare const DOMO_INSTALL: { root: string; bun: string } | undefined;
const manager = typeof DOMO_INSTALL !== "undefined"
  ? createManaged({ ...DOMO_INSTALL, home: dirname(socket) }) : undefined;
const active = new Map<number, AbortController>();

function send(id: number, reply: Reply) {
  process.stdout.write(JSON.stringify({ id, ...reply }) + "\n");
}

// Only forward protocol field paths, never validation messages containing user data.
function settingPath(path: string) {
  return typeof path === "string" && [
    /^(?:workspacesDir|coders|coderRuntime|teammates)$/,
    /^teammates\.[0-7](?:\.(?:name|description|workspace|runtime|pi|codex|model))?$/,
    /^teammates\.[0-7]\.(?:pi|codex|model)\.(?:model|thinking|effort|apiKeyEnv|provider|modelId)$/,
    /^models\.(?:domo|classifier|coder)(?:\.(?:provider|modelId|thinking|apiKeyEnv))?$/,
    /^(?:pi|codex)\.(?:model|bin|thinking|effort|auth|apiKeyEnv)$/,
  ].some(pattern => pattern.test(path));
}

const projectId = /^proj(?::|%3[Aa])[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/** Never accept a host, arbitrary URL, path traversal or MCP action from the UI. */
function route(method: string, path: string, body?: unknown): string | null {
  if (typeof path !== "string") return null;
  if (path === "/projects" && (method === "GET" || method === "POST")) return path;
  const project = /^\/projects\/([^/]+)(\/assign)?$/.exec(path);
  if (project && projectId.test(project[1]!)) {
    // domod reports path availability here and constraintsStatus on tasks. Never probe host files from the bridge.
    if (!project[2]) return method === "GET" || method === "PUT" ? path : null;
    return method === "POST" && body && typeof body === "object" && Object.keys(body).length === 1 &&
      "workItemId" in body && typeof body.workItemId === "string" && body.workItemId.trim() ? path : null;
  }
  if (method === "GET") {
    if (path === "/state" || path === "/settings" || path === "/pi" || path === "/codex") return path;
    if (path === "/feed") return path;
    if (/^\/task-views\/task:[0-9a-f]{8}$/.test(path)) return path;
    if (path.startsWith("/feed?")) {
      const seen = new Set<string>();
      for (const part of path.slice(6).split("&")) {
        const [key, value, extra] = part.split("=");
        if (!key || !value || extra !== undefined || seen.has(key)) return null;
        if (key === "scope") {
          if (value !== "global" || seen.has("projectId")) return null;
        } else if (key === "projectId") {
          if (!projectId.test(value) || seen.has("scope")) return null;
        } else if (!["before", "limit"].includes(key) || !/^[1-9]\d*$/.test(value)) return null;
        seen.add(key);
      }
      return path;
    }
  }
  if (method === "PUT" && body && typeof body === "object") {
    if (path === "/settings" && "models" in body && body.models && typeof body.models === "object") return path;
    if (path === "/settings/keys" && "name" in body && typeof body.name === "string" &&
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(body.name) && "value" in body && typeof body.value === "string" &&
      !/[\r\n]/.test(body.value) && Object.keys(body).length === 2) return path;
  }
  if (method === "POST") {
    if (path === "/send") return path;
    if (/^\/decisions\/[^/?#\\\s]+$/.test(path)) {
      const id = decodeURIComponent(path.slice("/decisions/".length));
      if (id !== "." && id !== ".." && !/[/\\\x00-\x1f]/.test(id)) return "/decisions/" + encodeURIComponent(id);
    }
    const plain = path.replace(/%3a/i, ":");
    if (/^\/tasks\/task:[0-9a-f]{8}\/(complete|continue|discard)$/.test(plain)) return plain;
    if (/^\/schedules\/sched:[0-9a-f]{8}\/cancel$/.test(plain)) return plain;
  }
  return null;
}

async function events(id: number, response: Response, heartbeat: () => void) {
  if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    return send(id, { type: "error" });
  }
  // The caller starts GET /state only once domod has registered this subscription.
  send(id, { type: "ready" });
  const decoder = new TextDecoder();
  let rest = "";
  for await (const bytes of response.body) {
    if (!active.has(id)) return;
    heartbeat();
    const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
    rest = lines.pop()!;
    // domod sends one JSON object per data line, plus keepalive comments.
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const event = JSON.parse(line.slice(5));
      if (typeof event?.type === "string") send(id, { type: "event", event });
    }
  }
  if (active.has(id)) send(id, { type: "error" });
}

async function handle(id: number, command: Command) {
  if (command.op === "cancel") {
    cancelUpload(id);
    active.get(id)?.abort();
    active.delete(id);
    return;
  }
  if (active.has(id)) return;
  const controller = new AbortController();
  active.set(id, controller);
  // domod sends a heartbeat every eight seconds on an idle event stream.
  const timer = setTimeout(() => controller.abort(), command.op === "subscribe" ? 24_000 : 30_000);
  try {
    if (command.op === "preferences") return send(id, { type: "response", value: legacyPreferences() });
    if (command.op === "log" || command.op === "workspace") {
      await openLocation(dirname(socket), command.op, command.op === "workspace" ? command.name : undefined);
      return send(id, { type: "response", value: null });
    }
    if (command.op === "restart") {
      if (!manager) return send(id, { type: "error", reason: "unmanaged" });
      await manager.restart();
      return send(id, { type: "response", value: null });
    }
    if (command.op === "openLink") {
      await openLink(command.url);
      return send(id, { type: "response", value: null });
    }
    let path: string | null = null;
    if (command.op === "artifact") {
      const preview = await readSnapshot(dirname(socket), command.path);
      if (active.get(id) === controller) sendBinary(id, preview.bytes, preview.mime, send);
      return;
    }
    if (command.op === "openArtifact") {
      await openSnapshot(dirname(socket), command.path);
      return send(id, { type: "response", value: null });
    }
    let upload: Buffer<ArrayBuffer> | undefined;
    if (command.op === "subscribe" && typeof command.focused === "boolean") {
      path = command.focused ? "/events?focused=1" : "/events";
    } else if (command.op === "request") {
      path = route(command.method, command.path, command.body);
    } else if (command.op === "upload") {
      const result = acceptChunk(id, command);
      if (typeof result === "number") {
        cancelUpload(id);
        return send(id, { type: "error", status: result });
      }
      if (result === null) return send(id, { type: "response", value: null });
      upload = result;
      path = "/uploads?name=" + encodeURIComponent(command.name);
    } else if ((command.op === "image" || command.op === "openImage") &&
      typeof command.uploadId === "string" && /^[0-9a-f]{16}$/.test(command.uploadId)) {
      path = "/uploads/" + command.uploadId;
    }
    if (!path) return send(id, { type: "error", status: 400 });
    if (manager && command.op === "subscribe") {
      await manager.ensure();
      if (active.get(id) !== controller) return;
    }
    const method = command.op === "request" ? command.method : upload ? "POST" : "GET";
    const response = await fetch("http://domod" + path, {
      unix: socket,
      redirect: "error",
      method,
      signal: controller.signal,
      ...(upload ? { headers: { "Content-Type": "application/octet-stream" }, body: upload }
        : command.op === "request" && method !== "GET"
        ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(command.body ?? {}) }
        : {}),
    });
    if (active.get(id) !== controller) return;
    if (method === "PUT" && path === "/settings" && response.status === 400) {
      const result = await response.json() as { errors?: { path: string }[] };
      const fields = result.errors?.map(error => error.path).filter(settingPath);
      if (active.get(id) === controller) send(id, { type: "response", value: { ok: false, fields } });
    } else if (!response.ok) {
      // Never forward error bodies or exception strings. They can include user input.
      send(id, { type: "error", status: response.status });
    } else if (command.op === "subscribe") {
      await events(id, response, () => timer.refresh());
    } else if (command.op === "image" || command.op === "openImage") {
      const mime = response.headers.get("content-type")?.split(";")[0] ?? "";
      if (!isRasterImage(mime)) return send(id, { type: "error", status: 415 });
      const bytes = await readImage(response);
      if (active.get(id) !== controller) return;
      if (!bytes) return send(id, { type: "error", status: 413 });
      if (command.op === "openImage") {
        await openImage(bytes, mime);
        send(id, { type: "response", value: null });
      } else sendBinary(id, bytes, mime, send);
    } else {
      const result = await response.json() as { ok?: boolean; restartRequired?: boolean };
      const value = method === "PUT" && path.startsWith("/settings")
        ? { ok: result.ok === true, restartRequired: result.restartRequired === true } : result;
      if (active.get(id) === controller) send(id, { type: "response", value });
    }
  } catch (error) {
    if (active.get(id) === controller) {
      const reason = error instanceof ManagedError ? error.code :
        command.op === "log" || command.op === "workspace" || command.op === "openArtifact" ? "open" : undefined;
      send(id, { type: "error", reason });
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (active.get(id) === controller) active.delete(id);
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  let command: Command & { id: number };
  try {
    command = JSON.parse(line);
  } catch {
    continue;
  }
  if (Number.isSafeInteger(command?.id) && command.id > 0) void handle(command.id, command);
}
cancelUpload();
for (const controller of active.values()) controller.abort();
active.clear();
