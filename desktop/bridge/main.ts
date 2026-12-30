/** Standalone Bun helper. Only this process knows how to reach the local Unix socket. */
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Command, Reply } from "./messages.ts";

const socket = join(process.env.DOMO_HOME || join(homedir(), ".domo"), "domo.sock");
const active = new Map<number, AbortController>();

// NSH's lines mode caps a line at 8 MiB. Avoid killing every subscription for one oversized reply.
class ReplyTooLarge extends Error {}

function send(id: number, reply: Reply) {
  const line = JSON.stringify({ id, ...reply });
  if (Buffer.byteLength(line) >= 8 * 1024 * 1024) throw new ReplyTooLarge();
  process.stdout.write(line + "\n");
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

/** Never accept a host, arbitrary URL, path traversal or MCP action from the UI. */
function route(method: string, path: string, body?: unknown): string | null {
  if (typeof path !== "string") return null;
  if (method === "GET") {
    if (path === "/state" || path === "/settings" || path === "/pi" || path === "/codex") return path;
    if (/^\/feed(?:\?(?:before|limit)=[1-9]\d*(?:&(?:before|limit)=[1-9]\d*)?)?$/.test(path)) return path;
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
    let path: string | null = null;
    if (command.op === "subscribe" && typeof command.focused === "boolean") {
      path = command.focused ? "/events?focused=1" : "/events";
    } else if (command.op === "request") {
      path = route(command.method, command.path, command.body);
    }
    if (!path) return send(id, { type: "error", status: 400 });
    const method = command.op === "request" ? command.method : "GET";
    const response = await fetch("http://domod" + path, {
      unix: socket,
      redirect: "error",
      method,
      signal: controller.signal,
      ...(command.op === "request" && method !== "GET"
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
    } else {
      const result = await response.json() as { ok?: boolean; restartRequired?: boolean };
      const value = method === "PUT" ? { ok: result.ok === true, restartRequired: result.restartRequired === true } : result;
      if (active.get(id) === controller) send(id, { type: "response", value });
    }
  } catch (error) {
    if (active.get(id) === controller) send(id, { type: "error", status: error instanceof ReplyTooLarge ? 413 : undefined });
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
for (const controller of active.values()) controller.abort();
active.clear();
