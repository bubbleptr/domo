import type { CallId, HarnessRunInput, HarnessRuntime, RunActivity, RunResult, ToolResult } from "@aoa-dev/sdk";
import { encode, renderAnswer, renderUserMessage, resultText, type Answer } from "@aoa-dev/sdk/prompt";
import { homedir } from "node:os";
import { appServerArgv, denyList } from "./args.ts";
import { commandCall, denyGuard, patchCall, permissionsCall, unwrapShell, type CanonicalCall, type PatchChange } from "./approvals.ts";
import type { TokenSource } from "./broker.ts";
import { connect, RpcError, spawnTransport, type Notification, type Rpc, type Spawn, type Transport } from "./rpc.ts";

export type CodexAuth = { kind: "apiKey"; apiKey: string } | { kind: "chatgpt"; broker: TokenSource };

export type CodexRuntimeConfig = {
  codexBin?: string;
  /** The worker's own CODEX_HOME; the caller creates it with mode 0700. The sandbox is denied it. */
  codexHome: string;
  /** Unset: codex's own default. */
  model?: string;
  /** Denied to the sandbox, reads included, and to every escalation; codex's own homes are added. */
  denyPaths: string[];
  auth: CodexAuth;
  /** Fixed for every thread; per-run content goes in the turn's message. */
  developerInstructions: string;
  spawn?: Spawn;
};

export type CodexRuntime = HarnessRuntime & { stop(): Promise<void> };

const PROFILE = "domo";

/** How many times one run starts a new turn after domo refused a request without asking the user. */
const MAX_FOLLOW_UPS = 2;

const DEFERRED_PLACEHOLDER =
  "This call needs the user's decision. It has not been executed. The run stops here; the answer arrives in a later message.";

/** A running app-server and what it was started with: the settings in `key`, and the token broker it refreshes from. */
type Server = { key: string; broker: TokenSource | null; transport: Transport; rpc: Promise<Rpc> };

/**
 * A HarnessRuntime that drives a local `codex app-server`: codex runs its own commands and edits inside the `domo`
 * permission profile, asks the kernel before anything leaves it, and reaches domo only through the run's tools.
 * One app-server per runtime, started at the first run and again after it exits; `stop()` ends it.
 * Given a function, the settings are read at the start of every run, and an app-server started with others is
 * replaced; one that cannot be made (no binary, no key) fails that run.
 */
export function codexRuntime(config: CodexRuntimeConfig | (() => CodexRuntimeConfig)): CodexRuntime {
  const settings = typeof config === "function" ? config : () => config;
  let server: Server | null = null;
  let current: Turn | null = null;

  const closeServer = async () => {
    const s = server;
    server = null;
    await s?.transport.close();
  };

  const start = (cfg: CodexRuntimeConfig, key: string): Server => {
    const argv = appServerArgv({ codexBin: cfg.codexBin ?? "codex", codexHome: cfg.codexHome, model: cfg.model, denyPaths: cfg.denyPaths });
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), LANG: process.env.LANG ?? "en_US.UTF-8", CODEX_HOME: cfg.codexHome };
    const { auth } = cfg;
    const handle = async (method: string, params: any): Promise<unknown> => {
      if (method === "account/chatgptAuthTokens/refresh") {
        if (auth.kind !== "chatgpt") throw new RpcError(-32000, "this app-server logs in with an API key");
        return auth.broker.tokens({ refresh: true });
      }
      return current ? current.serve(method, params) : answerFor(method, params, "stop");
    };
    const t = (cfg.spawn ?? spawnTransport)(argv, env);
    const forget = () => {
      if (server === s) server = null;
    };
    void t.exited.then(forget);
    const s: Server = {
      key,
      broker: auth.kind === "chatgpt" ? auth.broker : null,
      // Reachable while the process is still starting, so stop() can end a startup that hangs.
      transport: t,
      rpc: (async () => {
        try {
          const r = await connect(t, handle);
          const login =
            auth.kind === "apiKey"
              ? { type: "apiKey", apiKey: auth.apiKey }
              : { type: "chatgptAuthTokens", ...(await Promise.race([auth.broker.tokens({ refresh: false }), r.closed])) };
          await r.request("account/login/start", login);
          return r;
        } catch (err) {
          void t.close();
          throw err;
        }
      })(),
    };
    s.rpc.catch(forget);
    return s;
  };

  /** A live app-server for `cfg`: the one running if it was started with the same settings, else a new one. */
  const rpc = async (cfg: CodexRuntimeConfig) => {
    const key = JSON.stringify([cfg.codexBin, cfg.codexHome, cfg.model, cfg.denyPaths, cfg.auth.kind === "apiKey" ? cfg.auth.apiKey : null]);
    const broker = cfg.auth.kind === "chatgpt" ? cfg.auth.broker : null;
    if (server !== null && (server.key !== key || server.broker !== broker)) await closeServer();
    server ??= start(cfg, key);
    return server;
  };

  /** The run's thread on a live app-server. One found dead on first use (it died between runs) is replaced once. */
  const open = async (cfg: CodexRuntimeConfig, input: HarnessRunInput, workdir: string) => {
    for (let attempt = 0; ; attempt++) {
      const s = await rpc(cfg);
      let r: Rpc;
      try {
        r = await abortable(s.rpc, input.signal);
      } catch (err) {
        // A startup cut short by a stop is not finished later: the next run starts a fresh app-server.
        if (input.signal.aborted && server === s) void closeServer();
        throw err;
      }
      try {
        return { r, ...(await abortable(openThread(r, cfg, input, workdir), input.signal)) };
      } catch (err) {
        if (attempt > 0 || !r.isDead) throw err;
        if (server === s) server = null;
      }
    }
  };

  return {
    kind: "harness",
    async run(input) {
      input.signal.throwIfAborted();
      const workdir = input.session.workdir;
      if (workdir === null) throw new Error("a codex run needs the session's workdir");
      const cfg = settings();
      try {
        const { r, threadId, seed } = await open(cfg, input, workdir);
        const guard = denyGuard(denyList(cfg.denyPaths, cfg.codexHome));
        let text = [seed, renderUserMessage(input, false, harnessAnswer(input))].filter(Boolean).join("\n\n");
        for (let followUps = 0; ; followUps++) {
          const turn = new Turn(r, input, threadId, workdir, guard);
          current = turn;
          let result: RunResult;
          try {
            result = await turn.run(text);
          } finally {
            current = null;
          }
          if (turn.refused === null || result.end.kind !== "silent" || followUps === MAX_FOLLOW_UPS) return result;
          text = refusalText(turn.refused);
        }
      } catch (err) {
        throw redact(err, cfg.auth.kind === "apiKey" ? cfg.auth.apiKey : undefined);
      }
    },
    stop: closeServer,
  };
}

/** What a request domo refused unasked was, and why; the next turn starts with it. */
type Refusal = { call: CanonicalCall; why: string };

const OFF_LIMITS = "that path is off limits to you; do not try to reach it another way";
const NEEDS_PERMISSIONS =
  "approving it would still run it inside the sandbox, so it was not put to the user. If the task needs more than the sandbox allows, re-request with additional filesystem or network permissions: write access to the specific path, or network access";

function refusalText(r: Refusal): string {
  return [
    `<refused tool=${encode(r.call.tool)}>`,
    `Domo refused your ${encode(r.call.tool)} request with arguments ${encode(r.call.args)} without asking the user: ${r.why}. Nothing ran. Carry on with the task.`,
    "</refused>",
  ].join("\n");
}

/** `p`, or the signal's reason as soon as it fires. */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function redact(err: unknown, secret: string | undefined): unknown {
  const message = err instanceof Error ? err.message : String(err);
  if (secret && message.includes(secret)) return new Error(message.split(secret).join("[redacted]"));
  return err;
}

type ThreadResponse = { thread: { id: string }; activePermissionProfile: { id: string } | null };

function assertProfile(r: ThreadResponse): string {
  const id = r.activePermissionProfile?.id ?? null;
  if (id !== PROFILE) throw new Error(`codex thread ${r.thread.id} runs under permission profile ${id ?? "(none)"}, not ${PROFILE}; refusing to run it`);
  return r.thread.id;
}

/**
 * The run's thread: the session's own, resumed, or a new one. A thread codex no longer has is started afresh, with the
 * worktree's state written ahead of the message, since the worktree and its commits are what the work left behind.
 */
async function openThread(rpc: Rpc, cfg: CodexRuntimeConfig, input: HarnessRunInput, workdir: string): Promise<{ threadId: string; seed: string }> {
  const ref = input.session.ref;
  let seed = "";
  if (ref !== null) {
    try {
      const r = await rpc.request<ThreadResponse>("thread/resume", { threadId: ref, excludeTurns: true, cwd: workdir, developerInstructions: cfg.developerInstructions });
      return { threadId: assertProfile(r), seed };
    } catch (err) {
      if (!(err instanceof RpcError && /no rollout found/i.test(err.message))) throw err;
      seed = await worktreeState(workdir);
    }
  }
  const dynamicTools = input.tools.map((t) => ({ type: "function", name: t.name, description: t.description, inputSchema: t.schema }));
  const r = await rpc.request<ThreadResponse>("thread/start", { cwd: workdir, dynamicTools, developerInstructions: cfg.developerInstructions });
  return { threadId: assertProfile(r), seed };
}

async function git(args: string[], cwd: string): Promise<string | null> {
  try {
    const p = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    return code === 0 ? out.trim() : null;
  } catch {
    return null;
  }
}

/** `git status` and the branch's own commits, as far as git can tell them; empty when it cannot. */
async function worktreeState(dir: string): Promise<string> {
  const status = await git(["status", "--short"], dir);
  if (status === null) return "";
  const parts = [`$ git status --short\n${status || "(clean)"}`];
  for (const upstream of ["@{upstream}", "origin/HEAD", "main", "master"]) {
    const base = await git(["merge-base", "HEAD", upstream], dir);
    if (base === null) continue;
    const log = await git(["log", "--oneline", `${base}..HEAD`], dir);
    if (log !== null) parts.push(`$ git log --oneline $(git merge-base HEAD ${upstream})..HEAD\n${log || "(no commits)"}`);
    break;
  }
  return [
    "<worktree>",
    "The earlier conversation for this task could not be restored. The work so far is in this worktree:",
    ...parts,
    "</worktree>",
  ].join("\n");
}

/**
 * Answers to calls codex asked permission for read differently from the SDK default: approving one ran nothing, so
 * codex must make the same request again for the grant to let it through. Answers to the run's own tools (an
 * `ask_user` question, say) read as the SDK renders them.
 */
function harnessAnswer(input: HarnessRunInput): (a: Answer) => string {
  return (a) => {
    if (input.tools.some((t) => t.name === a.tool)) return renderAnswer(a);
    const head = `<answer call=${encode(a.callId)} tool=${encode(a.tool)} verdict=${encode(a.verdict)}>`;
    const call = `your earlier ${encode(a.tool)} request with arguments ${encode(a.args)}`;
    const body =
      a.verdict === "approve"
        ? `The user approved ${call}. It has NOT run yet. Make exactly the same request again now, verbatim (same command, working directory and permissions); it will be allowed once.`
        : `The user declined ${call}. It did not run. Do not retry it or work around it unless the user asks.\nThe user said: ${encode(a.text ?? "")}`;
    return [head, body, "</answer>"].join("\n");
  };
}

type Verdict = "allow" | "deny" | "stop";

/** The answer to a request codex made of the client: allowed, refused (codex carries on), or stopped (the turn ends). */
function answerFor(method: string, params: any, verdict: Verdict): unknown {
  switch (method) {
    case "item/commandExecution/requestApproval": {
      if (verdict === "allow") return { decision: "accept" };
      const offered = params?.availableDecisions as unknown[] | null | undefined;
      const canDecline = !offered || offered.includes("decline");
      return { decision: verdict === "deny" && canDecline ? "decline" : "cancel" };
    }
    case "item/fileChange/requestApproval":
      return { decision: verdict === "allow" ? "accept" : verdict === "deny" ? "decline" : "cancel" };
    case "item/permissions/requestApproval":
      return { permissions: verdict === "allow" ? granted(params.permissions) : {}, scope: "turn" };
    case "execCommandApproval":
    case "applyPatchApproval":
      return { decision: verdict === "allow" ? "approved" : verdict === "deny" ? { denied: { rejection: "Not allowed." } } : "abort" };
    case "item/tool/call":
      return toolReply(false, "This run is ending; the call was not executed.");
    case "item/tool/requestUserInput":
      return { answers: {} };
    case "mcpServer/elicitation/request":
      return { action: "decline", content: null, _meta: null };
    default:
      throw new RpcError(-32601, `domo does not serve ${method}`);
  }
}

/** Exactly the requested profile; a granted profile has optional fields where a requested one has nulls. */
function granted(permissions: Record<string, unknown> | null | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(permissions ?? {}).filter(([, v]) => v !== null && v !== undefined));
}

const toolReply = (success: boolean, text: string) => ({ contentItems: [{ type: "inputText", text }], success });

function shellJoin(argv: string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
}

type TurnEnd = { status: string; error: { message: string } | null };

function commandResult(item: { status: string; exitCode: number | null; aggregatedOutput: string | null }): ToolResult {
  const out = item.aggregatedOutput ?? "";
  if (item.status === "completed" && item.exitCode === 0) return { status: "ok", output: out };
  if (item.status === "declined") return { status: "error", error: "The command was not allowed to run." };
  return { status: "error", error: `exit ${item.exitCode ?? "unknown"}${out ? `\n${out}` : ""}` };
}

/** One turn of a thread: serves codex's requests, relays its activity, and ends the run the way the turn ended. */
class Turn {
  /** The request domo refused unasked, which ended this turn; the run follows up on it. */
  refused: Refusal | null = null;
  private turnId: string | null = null;
  private deferred: CallId | null = null;
  private failure: { error: unknown } | null = null;
  private reply: string | undefined;
  private interrupting = false;
  private readonly changes = new Map<string, PatchChange[]>();
  private readonly shown = new Set<string>();
  private readonly completed: Promise<TurnEnd>;
  private complete!: (t: TurnEnd) => void;

  constructor(
    private readonly rpc: Rpc,
    private readonly input: HarnessRunInput,
    private readonly threadId: string,
    private readonly workdir: string,
    private readonly touches: (cwd: string, ...values: unknown[]) => boolean,
  ) {
    this.completed = new Promise((r) => (this.complete = r));
  }

  async run(text: string): Promise<RunResult> {
    const { input, threadId } = this;
    const unsubscribe = this.rpc.subscribe((n) => this.observe(n));
    const onAbort = () => this.interrupt();
    input.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const started = await Promise.race([
        this.rpc.request<{ turn: { id: string } }>("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] }),
        this.rpc.closed,
      ]);
      this.begin(started.turn.id);
      if (input.signal.aborted) onAbort();
      const end = await Promise.race([this.completed, this.rpc.closed]);
      if (input.signal.aborted) throw input.signal.reason;
      if (this.failure) throw this.failure.error;
      if (this.deferred !== null) return { end: { kind: "deferred", callId: this.deferred }, sessionRef: threadId };
      if (end.status === "failed") throw new Error(`the codex turn failed: ${end.error?.message ?? "unknown error"}`);
      // An interrupted turn's last message is commentary on the way, not an answer.
      const reply = end.status === "completed" ? this.reply : undefined;
      return { end: { kind: "silent" }, sessionRef: threadId, ...(reply === undefined ? {} : { reply }) };
    } finally {
      input.signal.removeEventListener("abort", onAbort);
      unsubscribe();
    }
  }

  private get stopping(): boolean {
    return this.deferred !== null || this.failure !== null || this.refused !== null || this.input.signal.aborted;
  }

  private begin(turnId: string): void {
    if (this.turnId !== null) return;
    this.turnId = turnId;
    if (this.interrupting) this.sendInterrupt();
  }

  /** Ends the turn once its id is known; after the answer to any request in flight has gone out. */
  private interrupt(): void {
    if (this.interrupting) return;
    this.interrupting = true;
    if (this.turnId !== null) this.sendInterrupt();
  }

  private sendInterrupt(): void {
    const params = { threadId: this.threadId, turnId: this.turnId };
    // A turn that already ended on its own (a cancelled approval ends it) answers with an error; that is fine.
    setTimeout(() => void this.rpc.request("turn/interrupt", params).catch(() => {}), 0);
  }

  private defer(callId: CallId): void {
    this.deferred ??= callId;
    this.interrupt();
  }

  private fail(error: unknown): void {
    this.failure ??= { error };
    this.interrupt();
  }

  private emit(a: RunActivity): void {
    this.input.emit?.(a);
  }

  private observe({ method, params }: Notification): void {
    if (params?.threadId !== this.threadId) return;
    if (method === "turn/started") return this.begin(params.turn.id);
    if (method === "turn/completed") {
      if (params.turn.id === this.turnId) this.complete(params.turn);
      return;
    }
    // Items of an earlier turn can still arrive after it ended.
    if (this.turnId === null || params.turnId !== this.turnId) return;
    switch (method) {
      case "item/agentMessage/delta":
        return this.emit({ kind: "text", delta: params.delta });
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        return this.emit({ kind: "reasoning", delta: params.delta });
      case "item/started":
        return this.itemStarted(params.item);
      case "item/completed":
        return this.itemCompleted(params.item);
    }
  }

  private itemStarted(item: any): void {
    if (item.type === "commandExecution") {
      this.shown.add(item.id);
      this.emit({ kind: "tool_start", callId: item.id, tool: "bash", args: { command: unwrapShell(String(item.command ?? "")) } });
    } else if (item.type === "fileChange") {
      const changes: PatchChange[] = (item.changes ?? []).map((c: PatchChange) => ({ path: c.path, kind: c.kind ?? { type: "update" }, diff: c.diff ?? "" }));
      this.changes.set(item.id, changes);
      this.shown.add(item.id);
      this.emit({ kind: "tool_start", callId: item.id, tool: "patch", args: { paths: changes.map((c) => c.path) } });
    }
  }

  private itemCompleted(item: any): void {
    if (item.type === "agentMessage") {
      const text = String(item.text ?? "").trim();
      if (text !== "") this.reply = text;
      return;
    }
    if (!this.shown.delete(item.id)) return;
    if (item.type === "commandExecution") this.emit({ kind: "tool_end", callId: item.id, result: commandResult(item) });
    else if (item.type === "fileChange") {
      const result: ToolResult =
        item.status === "completed" ? { status: "ok", output: "applied" } : { status: "error", error: `the patch was ${item.status}` };
      this.emit({ kind: "tool_end", callId: item.id, result });
    }
  }

  /** A request codex made during this turn. */
  async serve(method: string, params: any): Promise<unknown> {
    const thread = params?.threadId ?? params?.conversationId;
    if (this.stopping || (thread !== undefined && thread !== this.threadId)) return answerFor(method, params, "stop");
    const wd = this.workdir;
    switch (method) {
      case "item/tool/call":
        return this.toolCall(params);
      case "item/tool/requestUserInput":
        return this.userInput(params);
      case "item/commandExecution/requestApproval": {
        if (typeof params.command !== "string") return answerFor(method, params, "deny");
        const call = commandCall(params, wd);
        const touches = this.touches(params.cwd ?? wd, params.command, params.additionalPermissions);
        // Approved, a command asked for without extra permissions would run in the same sandbox and fail the same way.
        if (!touches && call.args.permissions === undefined) return this.refuse(method, params, call, NEEDS_PERMISSIONS);
        return this.approve(method, params, params.approvalId ?? params.itemId, call, params.reason, touches);
      }
      case "execCommandApproval": {
        const command = shellJoin(params.command);
        const touches = this.touches(params.cwd ?? wd, command);
        return this.approve(method, params, params.approvalId ?? params.callId, commandCall({ command, cwd: params.cwd }, wd), params.reason, touches);
      }
      case "item/fileChange/requestApproval": {
        const changes = this.changes.get(params.itemId);
        if (!changes || changes.length === 0) return answerFor(method, params, "deny");
        const call = patchCall(changes, wd);
        return this.approve(method, params, params.itemId, call, params.reason, this.touches(wd, call.args.paths, call.args.moves, params.grantRoot));
      }
      case "applyPatchApproval": {
        const files = Object.entries(params.fileChanges ?? {}) as [string, any][];
        const call = patchCall(
          files.map(([path, c]) => ({ path, kind: { type: c.type, move_path: c.move_path ?? null }, diff: c.unified_diff ?? c.content ?? "" })),
          wd,
        );
        return this.approve(method, params, params.callId, call, params.reason, this.touches(wd, call.args.paths, call.args.moves, params.grantRoot));
      }
      case "item/permissions/requestApproval": {
        const touches = this.touches(params.cwd ?? wd, params.permissions);
        return this.approve(method, params, params.itemId, permissionsCall(params.permissions), params.reason, touches);
      }
      default:
        return answerFor(method, params, "deny");
    }
  }

  /** Ends the turn on a request refused without asking the user; the run starts another that says why. */
  private refuse(method: string, params: unknown, call: CanonicalCall, why: string): unknown {
    this.refused ??= { call, why };
    this.interrupt();
    return answerFor(method, params, "stop");
  }

  private async approve(method: string, params: unknown, callId: CallId, call: CanonicalCall, reason: unknown, touches: boolean): Promise<unknown> {
    if (touches) return this.refuse(method, params, call, OFF_LIMITS);
    let verdict: "allow" | "defer";
    try {
      verdict = await this.input.ask({ callId, tool: call.tool, args: call.args, ...(typeof reason === "string" && reason ? { reason } : {}) });
    } catch (err) {
      this.fail(err);
      return answerFor(method, params, "stop");
    }
    if (verdict === "defer") {
      this.defer(callId);
      return answerFor(method, params, "stop");
    }
    return answerFor(method, params, "allow");
  }

  private async toolCall(params: { callId: string; tool: string; arguments: unknown }): Promise<unknown> {
    const tool = this.input.tools.find((t) => t.name === params.tool);
    if (!tool) return toolReply(false, `There is no tool named ${params.tool}.`);
    let result: ToolResult;
    try {
      result = await tool.invoke(params.callId, params.arguments ?? {});
    } catch (err) {
      this.fail(err);
      return toolReply(false, "The call failed; the run stops here.");
    }
    switch (result.status) {
      case "ok":
        return toolReply(true, resultText(result.output));
      case "error":
        return toolReply(false, result.error);
      case "unknown":
        return toolReply(true, result.message);
      case "deferred":
        this.defer(params.callId);
        return toolReply(true, DEFERRED_PLACEHOLDER);
    }
  }

  /** Codex's own question tool, asked through the run's `ask_user` so the user gets a question card. */
  private async userInput(params: { itemId: string; questions: { id: string; header: string; question: string; options: { label: string }[] | null }[] }): Promise<unknown> {
    const askUser = this.input.tools.find((t) => t.name === "ask_user");
    if (!askUser) return { answers: {} };
    const question = params.questions
      .map((q) => [q.header ? `${q.header}: ${q.question}` : q.question, ...(q.options?.length ? [`Options: ${q.options.map((o) => o.label).join(", ")}`] : [])].join("\n"))
      .join("\n\n");
    let result: ToolResult;
    try {
      result = await askUser.invoke(params.itemId, { question });
    } catch (err) {
      this.fail(err);
      return { answers: {} };
    }
    if (result.status === "deferred") {
      this.defer(params.itemId);
      return { answers: {} };
    }
    if (result.status !== "ok") return { answers: {} };
    const answer = resultText(result.output);
    return { answers: Object.fromEntries(params.questions.map((q) => [q.id, { answers: [answer] }])) };
  }
}
