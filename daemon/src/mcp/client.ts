import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AnswerBody, AppendBody, AppendResult, DispatchBody, DispatchResult, ServerEvent, TaskInspection, TasksInspection } from "../protocol.ts";

/** Where domod listens: its Unix socket, or loopback TCP with the bearer token when `DOMO_PORT` is set. */
export type Endpoint = { unix: string } | { port: number; tokenFile: string };

/** The endpoint domod serves on for this home, as `main.ts` picks it. Reads nothing; the token is read per request. */
export function endpointFor(home: string, env: Record<string, string | undefined> = process.env): Endpoint {
  return env.DOMO_PORT ? { port: Number(env.DOMO_PORT), tokenFile: join(home, "token") } : { unix: join(home, "domo.sock") };
}

/** A request domod refused, with its `{ error }` message. */
export class DomodError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The local protocol endpoints an MCP client uses (`docs/protocol.md`). Never retries: `POST /tasks` is not idempotent. */
export class DomodClient {
  constructor(private readonly endpoint: Endpoint) {}

  private where(): string {
    return "unix" in this.endpoint ? this.endpoint.unix : `127.0.0.1:${this.endpoint.port}`;
  }

  private async fetch(method: string, path: string, init: { body?: unknown; signal?: AbortSignal } = {}): Promise<Response> {
    const headers: Record<string, string> = {};
    if (init.body !== undefined) headers["content-type"] = "application/json";
    let url = `http://domod${path}`;
    const extra: { unix?: string } = {};
    if ("unix" in this.endpoint) {
      extra.unix = this.endpoint.unix;
    } else {
      url = `http://127.0.0.1:${this.endpoint.port}${path}`;
      if (!existsSync(this.endpoint.tokenFile)) throw new Error(`Domo isn't running (no token at ${this.endpoint.tokenFile}).`);
      headers.authorization = `Bearer ${readFileSync(this.endpoint.tokenFile, "utf8").trim()}`;
    }
    try {
      return await fetch(url, {
        method,
        headers,
        ...extra,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
      });
    } catch (err) {
      if (init.signal?.aborted) throw err;
      throw new Error(`Domo isn't running (nothing answers at ${this.where()}). Open Domo.app or start domod.`);
    }
  }

  private async json<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const r = await this.fetch(method, path, { body, ...(signal ? { signal } : {}) });
    const out = (await r.json().catch((err: unknown) => {
      if (signal?.aborted) throw err;
      return null;
    })) as (T & { error?: string }) | null;
    if (!r.ok) throw new DomodError(r.status, out?.error ?? `domod answered ${r.status}`);
    return out as T;
  }

  tasks(includeClosed = false, signal?: AbortSignal): Promise<TasksInspection> {
    return this.json("GET", `/tasks${includeClosed ? "?includeClosed=1" : ""}`, undefined, signal);
  }

  /** One task in any status; an unknown id is an error. */
  async task(taskId: string, signal?: AbortSignal): Promise<TaskInspection> {
    const t = (await this.tasks(true, signal)).tasks.find((x) => x.taskId === taskId);
    if (!t) throw new DomodError(404, `No task ${taskId}.`);
    return t;
  }

  dispatch(b: DispatchBody): Promise<DispatchResult> {
    return this.json("POST", "/tasks", b);
  }

  append(taskId: string, b: AppendBody): Promise<AppendResult> {
    return this.json("POST", `/tasks/${taskId}/append`, b);
  }

  answer(decisionId: string, b: AnswerBody): Promise<unknown> {
    return this.json("POST", `/decisions/${encodeURIComponent(decisionId)}/answer`, b);
  }

  /** Calls `onEvent` for each event on `GET /events` until `signal` aborts or the stream ends. Resolves once connected. */
  async events(signal: AbortSignal, onEvent: (e: ServerEvent) => void): Promise<void> {
    const r = await this.fetch("GET", "/events", { signal });
    if (!r.ok || !r.body) throw new DomodError(r.status, "domod refused the event stream");
    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      let buf = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          buf += decoder.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            for (const line of frame.split("\n")) {
              if (line.startsWith("data: ")) onEvent(JSON.parse(line.slice(6)) as ServerEvent);
            }
          }
        }
      } catch {
        // Aborted or the daemon went away; the waiter's own timeout and reads take over.
      }
    })();
  }
}
