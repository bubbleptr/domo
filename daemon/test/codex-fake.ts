import { readFileSync } from "node:fs";
import type { Transport } from "../src/codex/rpc.ts";

type Msg = { id?: number | string; method?: string; params?: any; result?: any; error?: { code: number; message: string } };
type Handler = (params: any) => unknown;
/** Plays one turn after `turn/start` answered; it may push notifications and make requests of the client. */
export type TurnScript = (fake: FakeCodex, start: { threadId: string; input: { text: string }[] }) => Promise<void>;

/** Returned by a handler: the request is never answered, as by an app-server that hangs. */
export const NEVER = Symbol("never");
export const THREAD = "01a1f018-849b-7513-960d-1f208d453cfd";
const DOMO_PROFILE = { id: "domo", extends: null };

/** A scripted `codex app-server` behind the Transport interface: it answers client requests by method. */
export class FakeCodex implements Transport {
  readonly sent: Msg[] = [];
  /** What the client answered to each request the fake made, in order. */
  readonly replies: { method: string; params: any; result?: any; error?: any }[] = [];
  readonly turns: { id: string; script: TurnScript }[] = [];
  readonly exited: Promise<number | null>;
  closed = false;
  /** The process died and its exit has not been seen yet: writes fail. */
  brokenPipe = false;
  private exit!: (code: number | null) => void;
  private receive: (line: string) => void = () => {};
  private nextId = 0;
  private waiting = new Map<number | string, (m: Msg) => void>();
  private watchers: { method: string; resolve: (m: Msg) => void }[] = [];

  handlers: Record<string, Handler> = {
    initialize: () => ({ userAgent: "fake", codexHome: "/w/.codex-home", platformFamily: "unix", platformOs: "macos" }),
    "account/login/start": (p) => ({ type: p.type }),
    "thread/start": () => ({ thread: { id: THREAD }, activePermissionProfile: DOMO_PROFILE }),
    "thread/resume": (p) => ({ thread: { id: p.threadId }, activePermissionProfile: DOMO_PROFILE }),
    "turn/start": (p) => {
      const turn = this.turns.shift();
      if (!turn) throw { code: -32000, message: "no turn scripted" };
      setTimeout(() => void turn.script(this, p), 0);
      return { turn: { id: turn.id, items: [], status: "inProgress", error: null } };
    },
    "turn/interrupt": () => ({}),
  };

  constructor() {
    this.exited = new Promise((r) => (this.exit = r));
  }

  send(line: string): void {
    if (this.brokenPipe) throw Object.assign(new Error("EPIPE: broken pipe, send"), { code: "EPIPE" });
    const m = JSON.parse(line) as Msg;
    this.sent.push(m);
    for (const w of this.watchers.filter((w) => w.method === m.method)) {
      this.watchers.splice(this.watchers.indexOf(w), 1);
      w.resolve(m);
    }
    if (m.method === undefined) {
      this.waiting.get(m.id!)?.(m);
      return;
    }
    if (m.id === undefined) return;
    const handler = this.handlers[m.method];
    queueMicrotask(() => {
      try {
        if (!handler) throw { code: -32601, message: `unknown method ${m.method}` };
        const result = handler(m.params);
        if (result !== NEVER) this.push({ id: m.id, result });
      } catch (e) {
        this.push({ id: m.id, error: e as { code: number; message: string } });
      }
    });
  }

  onLine(cb: (line: string) => void): void {
    this.receive = cb;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.exit(0);
  }

  /** The process dies on its own. */
  crash(): void {
    this.exit(1);
  }

  push(m: Msg): void {
    this.receive(JSON.stringify(m));
  }

  notify(method: string, params: unknown): void {
    this.push({ method, params });
  }

  /** A server request; resolves with the client's answer. */
  request(method: string, params: any): Promise<Msg> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.waiting.set(id, (m) => {
        this.replies.push({ method, params, result: m.result, error: m.error });
        resolve(m);
      });
      this.push({ id, method, params });
    });
  }

  /** Resolves when the client sends `method` (now or later). */
  waitSent(method: string): Promise<Msg> {
    const seen = this.sent.find((m) => m.method === method);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve) => this.watchers.push({ method, resolve }));
  }

  /** The working directory of the thread last started or resumed. */
  get cwd(): string {
    return this.sent.filter((m) => m.method === "thread/start" || m.method === "thread/resume").at(-1)!.params.cwd;
  }

  /** Resolves once the client has started `n` turns. */
  async turnsStarted(n: number): Promise<void> {
    while (this.calls("turn/start").length < n) await this.waitNext("turn/start");
  }

  /** Resolves when the client asks to interrupt turn `turnId` (now or later). */
  async waitInterrupt(turnId: string): Promise<void> {
    while (!this.calls("turn/interrupt").some((p) => p.turnId === turnId)) await this.waitNext("turn/interrupt");
  }

  private waitNext(method: string): Promise<Msg> {
    return new Promise((resolve) => this.watchers.push({ method, resolve }));
  }

  calls(method: string): any[] {
    return this.sent.filter((m) => m.method === method).map((m) => m.params);
  }
}

/** The messages of one recorded turn (`daemon/test/fixtures/codex`), with the client's own responses dropped. */
export function fixture(name: string): Msg[] {
  return readFileSync(new URL(`./fixtures/codex/${name}`, import.meta.url), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Msg)
    .filter((m) => m.method !== undefined);
}

/**
 * A turn replayed from a fixture: notifications in order, each server request waiting for the client's answer.
 * With `gate`, a `turn/completed` that was caused by the client's `turn/interrupt` waits for it.
 */
export function replay(name: string, o: { gate?: boolean; edit?: (m: Msg) => Msg } = {}): { id: string; script: TurnScript } {
  const msgs = fixture(name).map(o.edit ?? ((m) => m));
  const id = msgs.find((m) => m.method === "turn/started")!.params.turn.id as string;
  return {
    id,
    script: async (fake) => {
      for (const m of msgs) {
        if (m.method === "turn/completed" && o.gate) await fake.waitInterrupt(id);
        if (m.id !== undefined) await fake.request(m.method!, m.params);
        else fake.notify(m.method!, m.params);
      }
    },
  };
}

/** A turn built by hand: started, the given steps, then completed with `status`. */
export function turn(id: string, steps: TurnScript, end: { status: string; error?: { message: string } } = { status: "completed" }): { id: string; script: TurnScript } {
  return {
    id,
    script: async (fake, start) => {
      fake.notify("turn/started", { threadId: THREAD, turn: { id, items: [], status: "inProgress", error: null } });
      await steps(fake, start);
      fake.notify("turn/completed", { threadId: THREAD, turn: { id, items: [], status: end.status, error: end.error ?? null } });
    },
  };
}
