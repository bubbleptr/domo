import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { CallId, HarnessRunInput, HarnessRuntime, RunResult, ToolResult } from "@aoa-dev/sdk";
import { renderUserMessage, resultText } from "@aoa-dev/sdk/prompt";
import { isWithinRoots, protectedRoots } from "../../app/protect.ts";
import { sanitizedEnv } from "../../app/sandbox.ts";
import type { PiThinkingLevel } from "../../config.ts";
import { piDenyList, piRpcArgv, sandboxedPiArgv } from "./args.ts";
import { abortable, PiRpc, spawnPiTransport, type PiSpawn, type Transport } from "./rpc.ts";

export type PiRuntimeConfig = {
  piBin?: string;
  /** Directory storing JSONL session transcripts for this teammate (writable inside sandbox). */
  sessionDir: string;
  /** Optional `provider/modelId` override passed via `--model`; unset uses local `~/.pi` default. */
  model?: string;
  /** Optional thinking level passed via `--thinking`. */
  thinking?: PiThinkingLevel;
  /** Protected paths blocked from reads and writes (`domo` home, `domo` workspace, etc.). */
  denyPaths: string[];
  /** Codex workspace auth home to block. */
  codexHome: string;
  /** Vault API key variable names stripped from the child environment. */
  stripKeys: readonly string[];
  appendSystemPrompt: string;
  /** Wraps subprocess in macOS Seatbelt unless explicitly disabled (e.g. unit tests with FakePi). */
  sandbox?: boolean;
  spawn?: PiSpawn;
};

export type PiRuntime = HarnessRuntime & { stop(): Promise<void> };

const BRIDGE_PREFIX = "__domo_bridge__:";
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const DEFERRED_PLACEHOLDER =
  "This call needs the user's decision. It has not been executed. The run stops here; the answer arrives in a later message.";

/** Copies legacy session files stored outside `sessionDir` (e.g. `<home>/pi/...`) into `sessionDir` so Seatbelt permits `switch_session`. */
function migrateSessionIfNeeded(ref: string, sessionDir: string): string {
  if (isWithinRoots(protectedRoots([sessionDir]), ref)) return ref;
  const hash = createHash("sha256").update(resolve(ref)).digest("hex").slice(0, 12);
  const dest = join(sessionDir, `migrated-${hash}-${basename(ref)}`);
  if (!existsSync(dest) && existsSync(ref)) {
    copyFileSync(ref, dest);
    chmodSync(dest, 0o600);
  }
  return existsSync(dest) ? dest : ref;
}

type Server = {
  key: string;
  nonce: string;
  transport: Transport;
  rpc: PiRpc;
  activeSessionRef: string | null;
};

/**
 * A `HarnessRuntime` backed by a persistent local `pi --mode rpc` child process per teammate. Inherits local `~/.pi`
 * configuration while enforcing workspace write confinement and protected-path denials via Seatbelt and an injected
 * bridge extension exposing `submit_for_review` and `ask_user`.
 */
export function piRuntime(config: PiRuntimeConfig | (() => PiRuntimeConfig)): PiRuntime {
  const settings = typeof config === "function" ? config : () => config;
  let server: Server | null = null;

  const closeServer = async () => {
    const s = server;
    server = null;
    await s?.rpc.close();
  };

  const start = (cfg: PiRuntimeConfig, workdir: string, key: string): Server => {
    mkdirSync(cfg.sessionDir, { recursive: true, mode: 0o700 });
    chmodSync(cfg.sessionDir, 0o700);
    const nonce = randomUUID();
    const denyDirs = piDenyList(cfg.denyPaths, cfg.codexHome);
    const rawArgv = piRpcArgv({
      piBin: cfg.piBin ?? "pi",
      sessionDir: cfg.sessionDir,
      workspace: workdir,
      nonce,
      denyDirs,
      appendSystemPrompt: cfg.appendSystemPrompt,
      ...(cfg.model !== undefined ? { model: cfg.model } : {}),
      ...(cfg.thinking !== undefined ? { thinking: cfg.thinking } : {}),
    });
    const argv = cfg.sandbox === false ? rawArgv : sandboxedPiArgv(rawArgv, { workspace: workdir, sessionDir: cfg.sessionDir, denyDirs });
    const env = sanitizedEnv(cfg.stripKeys);
    const transport = (cfg.spawn ?? spawnPiTransport)(argv, env, workdir);
    const rpc = new PiRpc(transport);
    const s: Server = { key, nonce, transport, rpc, activeSessionRef: null };
    void transport.exited.then(() => {
      if (server === s) server = null;
    });
    return s;
  };

  const ensureServer = async (cfg: PiRuntimeConfig, workdir: string): Promise<Server> => {
    const key = JSON.stringify([cfg.piBin ?? "pi", workdir, cfg.sessionDir, cfg.model ?? null, cfg.thinking ?? null, piDenyList(cfg.denyPaths, cfg.codexHome)]);
    if (server !== null && (server.key !== key || server.rpc.isDead)) await closeServer();
    server ??= start(cfg, workdir, key);
    return server;
  };

  const prepareSession = async (s: Server, cfg: PiRuntimeConfig, input: HarnessRunInput, workdir: string): Promise<Server> => {
    for (let attempt = 0; ; attempt++) {
      const srv = attempt === 0 ? s : await ensureServer(cfg, workdir);
      try {
        const state = await abortable(
          Promise.race([
            srv.rpc.command<{ sessionFile?: string; messageCount?: number }>({ type: "get_state" }),
            srv.rpc.closed,
          ]),
          input.signal,
        );
        const ref = input.session.ref;
        if (ref !== null && (cfg.sandbox === false || existsSync(ref))) {
          const sessionPath = existsSync(ref) ? migrateSessionIfNeeded(ref, cfg.sessionDir) : ref;
          if (state.sessionFile !== sessionPath && srv.activeSessionRef !== sessionPath) {
            const switched = await abortable(
              Promise.race([srv.rpc.command<{ cancelled?: boolean }>({ type: "switch_session", sessionPath }), srv.rpc.closed]),
              input.signal,
            );
            if (switched?.cancelled) throw new Error(`pi cancelled switching to session ${sessionPath}`);
          }
          srv.activeSessionRef = sessionPath;
        } else if ((state.messageCount ?? 0) > 0 || srv.activeSessionRef !== null) {
          const fresh = await abortable(
            Promise.race([srv.rpc.command<{ cancelled?: boolean }>({ type: "new_session" }), srv.rpc.closed]),
            input.signal,
          );
          if (fresh?.cancelled) throw new Error("pi cancelled starting a new session");
          srv.activeSessionRef = null;
        }
        return srv;
      } catch (err) {
        if (attempt > 0 || !srv.rpc.isDead || input.signal.aborted) throw err;
        if (server === srv) server = null;
      }
    }
  };

  return {
    kind: "harness",
    async run(input) {
      input.signal.throwIfAborted();
      const workdir = input.session.workdir;
      if (workdir === null) throw new Error("a pi run needs the session's workdir");
      const cfg = settings();
      const s = await ensureServer(cfg, workdir);
      const srv = await prepareSession(s, cfg, input, workdir);
      return await runTurn(srv, input);
    },
    stop: closeServer,
  };
}

function assistantText(msg: any): string | undefined {
  if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return undefined;
  const text = msg.content
    .map((c: any) => (c?.type === "text" ? String(c.text ?? "") : ""))
    .join("")
    .trim();
  return text === "" ? undefined : text;
}

function toolEndResult(isError: boolean, result: any): ToolResult {
  if (isError) {
    return { status: "error", error: resultText(result) || "tool failed" };
  }
  return { status: "ok", output: result };
}

async function runTurn(srv: Server, input: HarnessRunInput): Promise<RunResult> {
  const { rpc, nonce } = srv;
  const bridgeTitle = `${BRIDGE_PREFIX}${nonce}`;
  const domainNames = new Set(input.tools.map((t) => t.name));

  let deferredCallId: CallId | null = null;
  let fatalError: unknown = null;
  let settleEnd!: (messages: any[]) => void;
  const agentEnd = new Promise<any[]>((resolve) => {
    settleEnd = resolve;
  });

  const handleBridge = async (ev: { id: string; placeholder?: string }) => {
    let req: { tool: string; callId: string; args: unknown };
    try {
      req = JSON.parse(String(ev.placeholder ?? "")) as { tool: string; callId: string; args: unknown };
    } catch {
      rpc.respondExtensionUI(ev.id, { value: JSON.stringify({ status: "error", error: "invalid bridge payload" }) });
      return;
    }
    const tool = input.tools.find((t) => t.name === req.tool);
    if (!tool) {
      rpc.respondExtensionUI(ev.id, { value: JSON.stringify({ status: "error", error: `Unknown tool ${req.tool}.` }) });
      return;
    }
    const callId = `${input.session.id}:${req.callId}`;
    let result: ToolResult;
    try {
      result = await tool.invoke(callId, req.args ?? {});
    } catch (err) {
      fatalError ??= err;
      rpc.respondExtensionUI(ev.id, { value: JSON.stringify({ status: "error", error: "The call failed; the run stops here." }) });
      void rpc.command({ type: "abort" }).catch(() => {});
      return;
    }
    switch (result.status) {
      case "ok":
        rpc.respondExtensionUI(ev.id, { value: JSON.stringify({ status: "ok", text: resultText(result.output) }) });
        return;
      case "error":
        rpc.respondExtensionUI(ev.id, { value: JSON.stringify({ status: "error", error: result.error }) });
        return;
      case "unknown":
        rpc.respondExtensionUI(ev.id, { value: JSON.stringify({ status: "unknown", text: result.message }) });
        return;
      case "deferred":
        deferredCallId ??= callId;
        rpc.respondExtensionUI(ev.id, { value: JSON.stringify({ status: "deferred", text: DEFERRED_PLACEHOLDER }) });
        void rpc.command({ type: "abort" }).catch(() => {});
        return;
    }
  };

  const unsubscribe = rpc.subscribe((ev) => {
    if (!ev || typeof ev !== "object") return;
    switch (ev.type) {
      case "message_update": {
        const ae = ev.assistantMessageEvent;
        if (!ae) return;
        if (ae.type === "text_delta") input.emit?.({ kind: "text", delta: ae.delta });
        else if (ae.type === "thinking_delta") input.emit?.({ kind: "reasoning", delta: ae.delta });
        return;
      }
      case "tool_execution_start":
        if (!domainNames.has(ev.toolName)) {
          input.emit?.({
            kind: "tool_start",
            callId: `${input.session.id}:${ev.toolCallId}`,
            tool: ev.toolName,
            args: ev.args,
          });
        }
        return;
      case "tool_execution_end":
        if (!domainNames.has(ev.toolName)) {
          input.emit?.({
            kind: "tool_end",
            callId: `${input.session.id}:${ev.toolCallId}`,
            result: toolEndResult(Boolean(ev.isError), ev.result),
          });
        }
        return;
      case "extension_ui_request":
        if (ev.method === "input" && ev.title === bridgeTitle) {
          void handleBridge(ev);
        } else if (DIALOG_METHODS.has(ev.method)) {
          // Headless RPC mode has no interactive terminal UI; cancel unrelated prompts immediately.
          rpc.respondExtensionUI(ev.id, { cancelled: true });
        }
        return;
      case "agent_end":
        settleEnd(Array.isArray(ev.messages) ? ev.messages : []);
        return;
    }
  });

  const onAbort = () => {
    void rpc.command({ type: "abort" }).catch(() => {});
  };
  input.signal.addEventListener("abort", onAbort, { once: true });

  try {
    const message = renderUserMessage(input, false);
    await abortable(Promise.race([rpc.command({ type: "prompt", message }), rpc.closed]), input.signal);
    const messages = await abortable(Promise.race([agentEnd, rpc.closed]), input.signal);

    if (fatalError) throw fatalError;

    const state = await abortable(
      Promise.race([rpc.command<{ sessionFile?: string }>({ type: "get_state" }), rpc.closed]),
      input.signal,
    );
    const sessionRef = state?.sessionFile ?? srv.activeSessionRef ?? input.session.ref ?? undefined;
    if (sessionRef) srv.activeSessionRef = sessionRef;

    if (deferredCallId !== null) {
      return { end: { kind: "deferred", callId: deferredCallId }, ...(sessionRef ? { sessionRef } : {}) };
    }

    const last = [...messages].reverse().find((m) => m?.role === "assistant");
    if (last?.stopReason === "error") {
      throw new Error(`the pi turn failed: ${last.errorMessage ?? "unknown error"}`);
    }
    const reply = assistantText(last);
    return {
      end: { kind: "silent" },
      ...(sessionRef ? { sessionRef } : {}),
      ...(reply !== undefined ? { reply } : {}),
    };
  } finally {
    input.signal.removeEventListener("abort", onAbort);
    unsubscribe();
  }
}
