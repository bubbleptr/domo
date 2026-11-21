import { abortable, type Transport } from "../../codex/rpc.ts";

export { abortable, type Transport };

/** Starts a `pi --mode rpc` process inside `cwd` with the given argv and sanitized environment. */
export type PiSpawn = (argv: string[], env: Record<string, string | undefined>, cwd: string) => Transport;

const CLOSE_GRACE_MS = 5000;

/** Spawns a local `pi --mode rpc` subprocess over newline-delimited JSON stdin/stdout. */
export const spawnPiTransport: PiSpawn = (argv, env, cwd) => {
  const proc = Bun.spawn(argv, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  let receive: (line: string) => void = () => {};
  void (async () => {
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of proc.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim() !== "") receive(line);
      }
    }
  })();
  return {
    send(line) {
      proc.stdin.write(`${line}\n`);
      proc.stdin.flush();
    },
    onLine(cb) {
      receive = cb;
    },
    async close() {
      try {
        proc.stdin.end();
      } catch {
        // Process already exited.
      }
      const timer = setTimeout(() => proc.kill("SIGKILL"), CLOSE_GRACE_MS);
      await proc.exited;
      clearTimeout(timer);
    },
    exited: proc.exited,
  };
};

type ResponseMsg = { type: "response"; id?: string; command: string; success: boolean; data?: any; error?: string };

/**
 * Bidirectional JSON-line RPC client for `pi --mode rpc`: sends commands correlated by `id`, delivers streamed
 * `AgentSessionEvent` and `extension_ui_request` messages to subscribers, and sends `extension_ui_response` back.
 */
export class PiRpc {
  private nextId = 1;
  private readonly pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private readonly listeners = new Set<(event: any) => void>();
  private dead: Error | null = null;
  private die!: () => void;
  readonly closed: Promise<never>;

  constructor(private readonly transport: Transport) {
    transport.onLine((line) => this.receive(line));
    this.closed = new Promise<never>((_, reject) => {
      this.die = () => {
        if (this.dead) return;
        this.dead = new Error("the pi rpc process exited");
        for (const p of this.pending.values()) p.reject(this.dead);
        this.pending.clear();
        reject(this.dead);
      };
    });
    this.closed.catch(() => {});
    void transport.exited.then(() => this.die());
  }

  get isDead(): boolean {
    return this.dead !== null;
  }

  command<T = any>(cmd: Record<string, unknown>): Promise<T> {
    if (this.dead) return Promise.reject(this.dead);
    const id = `cmd-${this.nextId++}`;
    const answered = new Promise<T>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.write({ ...cmd, id });
    return answered;
  }

  respondExtensionUI(id: string, response: { value: string } | { confirmed: boolean } | { cancelled: true }): void {
    this.write({ type: "extension_ui_response", id, ...response });
  }

  subscribe(cb: (event: any) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  close(): Promise<void> {
    return this.transport.close();
  }

  private write(msg: Record<string, unknown>): void {
    if (this.dead) return;
    try {
      this.transport.send(JSON.stringify(msg));
    } catch {
      this.die();
    }
  }

  private receive(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg?.type === "response") {
      const r = msg as ResponseMsg;
      const p = r.id === undefined ? undefined : this.pending.get(r.id);
      if (!p) return;
      this.pending.delete(r.id!);
      if (r.success) p.resolve(r.data);
      else p.reject(new Error(r.error || `${r.command} failed`));
      return;
    }
    for (const l of this.listeners) l(msg);
  }
}
