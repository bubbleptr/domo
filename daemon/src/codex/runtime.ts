import type { CallId, HarnessRunInput, HarnessRuntime, RunActivity, RunResult, ToolResult } from "@aoa-dev/sdk";
import { encode, renderUserMessage, resultText } from "@aoa-dev/sdk/prompt";
import { homedir, tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import { expandUserPath, isProtectedPath, isWithinRoots, protectedRoots } from "../app/protect.ts";
import type { CodexEffort } from "../config.ts";
import { appServerArgv, denyList } from "./args.ts";
import type { TokenSource } from "./broker.ts";
import { abortable, connect, RpcError, spawnTransport, type Notification, type Rpc, type Spawn, type Transport } from "./rpc.ts";

export type CodexAuth = { kind: "apiKey"; apiKey: string } | { kind: "chatgpt"; broker: TokenSource };

export type CodexRuntimeConfig = {
  codexBin?: string;
  /** The worker's own CODEX_HOME; the caller creates it with mode 0700. The sandbox is denied it. */
  codexHome: string;
  /** Unset: codex's own default. */
  model?: string;
  /** Unset: the model's own default. */
  effort?: CodexEffort;
  /** Denied to the sandbox, reads included; codex's own homes are added. */
  denyPaths: string[];
  auth: CodexAuth;
  /** Fixed for every thread; per-run content goes in the turn's message. */
  developerInstructions: string;
  spawn?: Spawn;
};

export type CodexRuntime = HarnessRuntime & { stop(): Promise<void> };

const PROFILE = "domo";
const MAX_FOLLOW_UPS = 2;
const DEFERRED_PLACEHOLDER =
  "This call needs the user's decision. It has not been executed. The run stops here; the answer arrives in a later message.";

type Server = { key: string; broker: TokenSource | null; transport: Transport; rpc: Promise<Rpc> };
type PatchChange = { path: string; kind: { type: string; move_path?: string | null }; diff: string };
type Refusal = { tool: string; args: unknown; why: string };

const OFF_LIMITS = "that path is off limits to you; do not try to reach it another way";
const OUTSIDE_WORKSPACE = "that path is outside your workspace; stay inside your workspace";

function shellWords(text: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  for (let i = 0; i < text.length; ) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
      i++;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return null;
      word = (word ?? "") + text.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      word ??= "";
      for (i++; text[i] !== '"'; ) {
        if (i >= text.length || text[i] === "$" || text[i] === "`") return null;
        if (text[i] === "\\" && '"\\$`'.includes(text[i + 1] ?? "")) i++;
        word += text[i++];
      }
      i++;
    } else if (c === "\\") {
      if (i + 1 >= text.length) return null;
      word = (word ?? "") + text[i + 1];
      i += 2;
    } else if (/[;&|<>()$`]/.test(c)) {
      return null;
    } else {
      word = (word ?? "") + c;
      i++;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

function unwrapShell(command: string): string {
  const words = shellWords(command.trim());
  if (words?.length === 3 && ["sh", "bash", "zsh"].includes(basename(words[0]!)) && ["-c", "-lc"].includes(words[1]!)) return words[2]!.trim();
  return command.trim();
}

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (typeof value === "object" && value !== null) for (const v of Object.values(value)) strings(v, out);
  return out;
}

function denyGuard(denyPaths: string[]): (cwd: string, ...values: unknown[]) => boolean {
  const roots = protectedRoots(denyPaths);
  return (cwd, ...values) => {
    const candidates: string[] = [resolve(cwd)];
    for (const s of strings(values)) {
      for (const token of s.split(/[\s'"`;|&<>(){}=:,]+/)) {
        const p = expandUserPath(token, cwd);
        if (p) candidates.push(p);
      }
      for (const m of s.matchAll(/(?:file:\/\/[^\s'"`;|&<>()]+|(?:~|\$HOME|\$\{HOME\})?(?:\/[^\s'"`;|&<>()]*))/g)) {
        const p = expandUserPath(m[0], cwd);
        if (p) candidates.push(p);
      }
    }
    return candidates.some((p) => isProtectedPath(roots, p));
  };
}

function outsideWorkspaceGuard(workdir: string): (cwd: string, ...values: unknown[]) => boolean {
  const allowed = protectedRoots([workdir, tmpdir()]);
  return (cwd, ...values) => {
    for (const s of strings(values)) {
      if (s.trim() === "") continue;
      const p = expandUserPath(s, cwd);
      if (!p || !isWithinRoots(allowed, p)) return true;
    }
    return false;
  };
}

/**
 * A HarnessRuntime that drives a local `codex app-server`: codex runs its own commands and edits inside the `domo`
 * permission profile (read anywhere outside `denyList`, write confined to workspace/tmpdir, network enabled),
 * and reaches domo only through the run's tools.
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

  const argvOf = (cfg: CodexRuntimeConfig) =>
    appServerArgv({ codexBin: cfg.codexBin ?? "codex", codexHome: cfg.codexHome, model: cfg.model, effort: cfg.effort, denyPaths: cfg.denyPaths });

  const start = (cfg: CodexRuntimeConfig, argv: string[], key: string): Server => {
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

  const rpc = async (cfg: CodexRuntimeConfig) => {
    const argv = argvOf(cfg);
    const key = JSON.stringify([argv, cfg.auth.kind === "apiKey" ? cfg.auth.apiKey : null]);
    const broker = cfg.auth.kind === "chatgpt" ? cfg.auth.broker : null;
    if (server !== null && (server.key !== key || server.broker !== broker)) await closeServer();
    server ??= start(cfg, argv, key);
    return server;
  };

  const open = async (cfg: CodexRuntimeConfig, input: HarnessRunInput, workdir: string) => {
    for (let attempt = 0; ; attempt++) {
      const s = await rpc(cfg);
      let r: Rpc;
      try {
        r = await abortable(s.rpc, input.signal);
      } catch (err) {
        if (input.signal.aborted && server === s) void closeServer();
        throw err;
      }
      try {
        return { r, threadId: await abortable(openThread(r, cfg, input, workdir), input.signal) };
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
        const { r, threadId } = await open(cfg, input, workdir);
        const guard = denyGuard(denyList(cfg.denyPaths, cfg.codexHome));
        const outside = outsideWorkspaceGuard(workdir);
        let text = renderUserMessage(input, false);
        for (let followUps = 0; ; followUps++) {
          const turn = new Turn(r, input, threadId, workdir, guard, outside);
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

function refusalText(r: Refusal): string {
  return [
    `<refused tool=${encode(r.tool)}>`,
    `Domo refused your ${encode(r.tool)} request with arguments ${encode(r.args)}: ${r.why}. Nothing ran. Carry on with the task.`,
    "</refused>",
  ].join("\n");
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

/** Resumes the existing thread when available, or starts a fresh thread cleanly if Codex has no rollout for it. */
async function openThread(rpc: Rpc, cfg: CodexRuntimeConfig, input: HarnessRunInput, workdir: string): Promise<string> {
  const ref = input.session.ref;
  if (ref !== null) {
    try {
      const r = await rpc.request<ThreadResponse>("thread/resume", {
        threadId: ref,
        excludeTurns: true,
        cwd: workdir,
        developerInstructions: cfg.developerInstructions,
      });
      return assertProfile(r);
    } catch (err) {
      if (!(err instanceof RpcError && /no rollout found/i.test(err.message))) throw err;
    }
  }
  const dynamicTools = input.tools.map((t) => ({ type: "function", name: t.name, description: t.description, inputSchema: t.schema }));
  const r = await rpc.request<ThreadResponse>("thread/start", { cwd: workdir, dynamicTools, developerInstructions: cfg.developerInstructions });
  return assertProfile(r);
}

type Verdict = "allow" | "deny" | "stop";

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

class Turn {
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
    private readonly outside: (cwd: string, ...values: unknown[]) => boolean,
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

  private interrupt(): void {
    if (this.interrupting) return;
    this.interrupting = true;
    if (this.turnId !== null) this.sendInterrupt();
  }

  private sendInterrupt(): void {
    const params = { threadId: this.threadId, turnId: this.turnId };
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
        if (this.touches(params.cwd ?? wd, params.command, params.additionalPermissions)) {
          return this.refuse(method, params, "bash", { command: unwrapShell(params.command) }, OFF_LIMITS);
        }
        const reqCwd = typeof params.cwd === "string" && params.cwd.trim() !== "" ? params.cwd : undefined;
        if (
          (reqCwd !== undefined && this.outside(wd, reqCwd)) ||
          this.outside(reqCwd ?? wd, params.additionalPermissions?.fileSystem?.write)
        ) {
          return this.refuse(method, params, "bash", { command: unwrapShell(params.command) }, OUTSIDE_WORKSPACE);
        }
        return answerFor(method, params, "allow");
      }
      case "execCommandApproval": {
        const command = shellJoin(params.command);
        if (this.touches(params.cwd ?? wd, command)) return this.refuse(method, params, "bash", { command }, OFF_LIMITS);
        if (typeof params.cwd === "string" && params.cwd.trim() !== "" && this.outside(wd, params.cwd)) {
          return this.refuse(method, params, "bash", { command }, OUTSIDE_WORKSPACE);
        }
        return answerFor(method, params, "allow");
      }
      case "item/fileChange/requestApproval": {
        const changes = this.changes.get(params.itemId) ?? [];
        const paths = changes.map((c) => resolve(wd, c.path));
        const moves = changes.flatMap((c) => (c.kind.move_path ? [resolve(wd, c.kind.move_path)] : []));
        if (this.touches(wd, paths, moves, params.grantRoot)) return this.refuse(method, params, "patch", { paths }, OFF_LIMITS);
        if (this.outside(wd, paths, moves, params.grantRoot)) return this.refuse(method, params, "patch", { paths }, OUTSIDE_WORKSPACE);
        return answerFor(method, params, "allow");
      }
      case "applyPatchApproval": {
        const files = Object.entries(params.fileChanges ?? {}) as [string, any][];
        const paths = files.map(([path]) => resolve(wd, path));
        const moves = files.flatMap(([, c]) => (c?.move_path ? [resolve(wd, c.move_path)] : []));
        if (this.touches(wd, paths, moves, params.grantRoot)) return this.refuse(method, params, "patch", { paths }, OFF_LIMITS);
        if (this.outside(wd, paths, moves, params.grantRoot)) return this.refuse(method, params, "patch", { paths }, OUTSIDE_WORKSPACE);
        return answerFor(method, params, "allow");
      }
      case "item/permissions/requestApproval": {
        if (this.touches(params.cwd ?? wd, params.permissions)) {
          return this.refuse(method, params, "permissions", { permissions: params.permissions }, OFF_LIMITS);
        }
        const reqCwd = typeof params.cwd === "string" && params.cwd.trim() !== "" ? params.cwd : undefined;
        if (
          (reqCwd !== undefined && this.outside(wd, reqCwd)) ||
          this.outside(reqCwd ?? wd, params.permissions?.fileSystem?.write)
        ) {
          return this.refuse(method, params, "permissions", { permissions: params.permissions }, OUTSIDE_WORKSPACE);
        }
        return answerFor(method, params, "allow");
      }
      default:
        return answerFor(method, params, "deny");
    }
  }

  private refuse(method: string, params: unknown, tool: string, args: unknown, why: string): unknown {
    this.refused ??= { tool, args, why };
    this.interrupt();
    return answerFor(method, params, "stop");
  }

  private async toolCall(params: { callId: string; tool: string; arguments: unknown }): Promise<unknown> {
    // Resumed Codex threads from before `submit_for_review` retain `complete_task` in their persisted dynamicTools.
    const tool =
      this.input.tools.find((t) => t.name === params.tool) ??
      (params.tool === "complete_task" ? this.input.tools.find((t) => t.name === "submit_for_review") : undefined);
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
