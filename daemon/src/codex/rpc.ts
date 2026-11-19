/** One newline-delimited JSON channel to an app-server; a test hands in a fake. */
export type Transport = {
  send(line: string): void;
  onLine(cb: (line: string) => void): void;
  /** Ends stdin and waits for the process to exit. */
  close(): Promise<void>;
  /** Settles when the process has exited, whatever the cause. */
  readonly exited: Promise<unknown>;
};

/** Starts an app-server process: argv[0] is the binary. */
export type Spawn = (argv: string[], env: Record<string, string>) => Transport;

/** How long `close()` waits after stdin ends before it kills the process. */
const CLOSE_GRACE_MS = 5000;

/** The real app-server: exactly `env`, nothing inherited; stderr is dropped so a full pipe can never block it. */
export const spawnTransport: Spawn = (argv, env) => {
  const proc = Bun.spawn(argv, { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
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
        // Already gone: nothing left to close.
      }
      const timer = setTimeout(() => proc.kill("SIGKILL"), CLOSE_GRACE_MS);
      await proc.exited;
      clearTimeout(timer);
    },
    exited: proc.exited,
  };
};

/** `p`, or the signal's reason as soon as it fires. */
export function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** An error the app-server answered a request with. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** Serves a request the app-server makes of the client; throw an RpcError to answer with an error. */
export type RequestHandler = (method: string, params: any) => Promise<unknown>;
export type Notification = { method: string; params: any };

type Message = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string } };

/** JSON-RPC over a Transport, in the app-server's dialect: no `jsonrpc` field, requests in both directions. */
export class Rpc {
  private nextId = 1;
  private readonly pending = new Map<number | string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private readonly listeners = new Set<(n: Notification) => void>();
  private dead: Error | null = null;
  private die!: () => void;
  /** Rejects once the process has exited or its stdin broke; never resolves. */
  readonly closed: Promise<never>;

  constructor(
    private readonly transport: Transport,
    private readonly handle: RequestHandler,
  ) {
    transport.onLine((line) => this.receive(line));
    this.closed = new Promise<never>((_, reject) => {
      this.die = () => {
        if (this.dead) return;
        this.dead = new Error("the codex app-server exited");
        for (const p of this.pending.values()) p.reject(this.dead);
        this.pending.clear();
        reject(this.dead);
      };
    });
    this.closed.catch(() => {});
    void transport.exited.then(() => this.die());
  }

  /** The process is gone; it may have died before its exit was seen, which the first write then finds out. */
  get isDead(): boolean {
    return this.dead !== null;
  }

  request<T = any>(method: string, params: unknown): Promise<T> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    const answered = new Promise<T>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.write({ id, method, params });
    return answered;
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  /** Calls `cb` with every notification until the returned function is called. */
  subscribe(cb: (n: Notification) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  close(): Promise<void> {
    return this.transport.close();
  }

  private write(m: Message): void {
    if (this.dead) return;
    try {
      this.transport.send(JSON.stringify(m));
    } catch {
      this.die();
    }
  }

  private receive(line: string): void {
    let m: Message;
    try {
      m = JSON.parse(line) as Message;
    } catch {
      return;
    }
    if (m.method === undefined) {
      const p = m.id === undefined ? undefined : this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id!);
      if (m.error) p.reject(new RpcError(m.error.code, m.error.message));
      else p.resolve(m.result);
      return;
    }
    if (m.id === undefined) {
      for (const l of this.listeners) l({ method: m.method, params: m.params });
      return;
    }
    const id = m.id;
    this.handle(m.method, m.params).then(
      (result) => this.write({ id, result }),
      (err) => {
        const code = err instanceof RpcError ? err.code : -32000;
        this.write({ id, error: { code, message: err instanceof Error ? err.message : String(err) } });
      },
    );
  }
}

/** A connected app-server: `initialize` with the experimental API (dynamic tools need it), then `initialized`. */
export async function connect(transport: Transport, handle: RequestHandler): Promise<Rpc> {
  const rpc = new Rpc(transport, handle);
  await rpc.request("initialize", { clientInfo: { name: "domo", title: null, version: "0" }, capabilities: { experimentalApi: true } });
  rpc.notify("initialized");
  return rpc;
}
