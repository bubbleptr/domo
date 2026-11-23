import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CallId, KernelRuntime, RunInput, RunResult, Tool, ToolResult } from "@aoa-dev/sdk";
import { eventMarker, renderUserMessage, resultText } from "@aoa-dev/sdk/prompt";

type PiToolResult = {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  details?: unknown;
  isError?: boolean;
};
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Provider } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  DEFAULT_COMPACTION_SETTINGS,
  createAgentSession,
  createExtensionRuntime,
  loadSkillsFromDir,
  type ModelRuntime,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { createFrontModelRuntime, redactSecret } from "./models.ts";

export type FrontRuntimeConfig = {
  /** Pi provider id, e.g. `anthropic`. */
  provider: string;
  modelId: string;
  /** Held in memory by the model runtime; never written to disk or shown to the model. */
  apiKey?: string;
  agentDir: string;
  /** Where JSONL transcripts live, one directory per kernel session. */
  sessionsDir: string;
  /** Working directory for sessions without their own workdir. */
  cwd: string;
  /** Base system prompt for the front-of-house agent. */
  systemPrompt: string;
  thinkingLevel?: ThinkingLevel;
  /** Load Domo's own skills (`<agentDir>/skills`) and `<agentDir>/AGENTS.md` when present. Defaults to true. */
  loadAgentResources?: boolean;
  /** Extra pi-ai providers to register with the model runtime, e.g. custom endpoints or scripted test providers. */
  providers?: Provider[];
};

const DEFERRED_PLACEHOLDER =
  "This call needs the user's decision. It has not been executed. The run stops here; the answer arrives in a later message.";

/** Cap front-of-house auto-compaction so 1M-window models don't accumulate ~1M tokens per turn and blow TPM quotas. */
export const FRONT_COMPACTION_THRESHOLD = 500_000;

/**
 * Computes Pi's `compaction.reserveTokens` so auto-compaction triggers once context exceeds
 * `min(contextWindow - defaultReserve, threshold)`. Smaller-window models keep Pi's default reserve.
 */
export function frontCompactionReserveTokens(
  contextWindow: number,
  threshold = FRONT_COMPACTION_THRESHOLD,
  defaultReserve = DEFAULT_COMPACTION_SETTINGS.reserveTokens,
): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return defaultReserve;
  if (!Number.isFinite(threshold) || threshold <= 0) return defaultReserve;
  return Math.max(defaultReserve, Math.floor(contextWindow - threshold));
}

/** Custom Pi SDK runtime serving the front-of-house kernel inbox without depending on `@aoa-dev/sdk/pi`. */
export function frontRuntime(config: FrontRuntimeConfig): KernelRuntime {
  let models: Promise<ModelRuntime> | null = null;
  const modelRuntime = () => (models ??= createFrontModelRuntime(config));
  return {
    kind: "kernel",
    run: async (input) => {
      try {
        return await executeRun(config, await modelRuntime(), input);
      } catch (err) {
        throw redactSecret(err, config.apiKey);
      }
    },
  };
}

async function executeRun(config: FrontRuntimeConfig, models: ModelRuntime, input: RunInput): Promise<RunResult> {
  input.signal.throwIfAborted();
  const model = models.getModel(config.provider, config.modelId);
  if (!model) throw new Error(`pi has no model ${config.provider}/${config.modelId}`);

  const cwd = input.session.workdir ?? config.cwd;
  const dir = join(config.sessionsDir, encodeURIComponent(input.session.id));
  // Recover the latest transcript if a previous attempt crashed before persisting `session.ref`.
  const ref = input.session.ref ?? latestTranscript(dir);
  const sessionManager = ref === null ? SessionManager.create(cwd, dir) : SessionManager.open(ref, dir, cwd);
  const retry = input.events.some((e) => transcriptHolds(sessionManager, eventMarker(e)));

  const stop = new Stop();
  const ids = new CallIds(input.session.id, sessionManager);
  const { session } = await createAgentSession({
    cwd,
    agentDir: config.agentDir,
    model,
    modelRuntime: models,
    ...(config.thinkingLevel !== undefined ? { thinkingLevel: config.thinkingLevel } : {}),
    resourceLoader: frontResources(config.systemPrompt, config.agentDir, config.loadAgentResources ?? true),
    sessionManager,
    settingsManager: SettingsManager.inMemory({
      compaction: { reserveTokens: frontCompactionReserveTokens(model.contextWindow) },
    }),
    noTools: "builtin",
    customTools: input.tools.map((t) => toPiTool(t, ids, stop)),
  });
  stop.session = session;

  // Forward only model text/reasoning; kernel already emits tool_start/tool_end around input.tools.
  const unsubscribe = session.subscribe((e) => {
    if (e.type !== "message_update" || !input.emit) return;
    const m = e.assistantMessageEvent;
    if (m.type === "text_delta") input.emit({ kind: "text", delta: m.delta });
    else if (m.type === "thinking_delta") input.emit({ kind: "reasoning", delta: m.delta });
  });

  const onAbort = () => stop.fail(input.signal.reason);
  input.signal.addEventListener("abort", onAbort, { once: true });
  if (input.signal.aborted) onAbort();

  try {
    input.signal.throwIfAborted();
    await session.prompt(renderUserMessage(input, retry), { expandPromptTemplates: false });
    await stop.stopping;
    if (stop.failure) throw stop.failure.error;

    const sessionRef = session.sessionFile;
    if (sessionRef === undefined) throw new Error("pi did not persist the session");
    if (stop.deferred !== null) return { end: { kind: "deferred", callId: stop.deferred }, sessionRef };

    const failure = modelFailure(session);
    if (failure !== null) throw new Error(`the model request failed: ${failure}`);
    const reply = lastAssistantReply(session);
    return { end: { kind: "silent" }, sessionRef, ...(reply === undefined ? {} : { reply }) };
  } finally {
    input.signal.removeEventListener("abort", onAbort);
    unsubscribe();
    session.dispose();
  }
}

function latestTranscript(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort();
  const last = files.at(-1);
  return last === undefined ? null : join(dir, last);
}

function transcriptHolds(sessionManager: SessionManager, marker: string): boolean {
  return sessionManager.getEntries().some((entry) => {
    if (entry.type !== "message" || entry.message.role !== "user") return false;
    const content = entry.message.content;
    const text = typeof content === "string" ? content : content.map((c) => (c.type === "text" ? c.text : "")).join("");
    return text.includes(marker);
  });
}

class Stop {
  session: AgentSession | null = null;
  deferred: CallId | null = null;
  failure: { error: unknown } | null = null;
  stopping: Promise<void> | null = null;

  defer(callId: CallId): void {
    this.deferred ??= callId;
    this.abort();
  }

  fail(error: unknown): void {
    this.failure ??= { error };
    this.abort();
  }

  private abort(): void {
    // session.abort() waits for idle, which requires returning control from the in-flight tool first.
    this.stopping ??= this.session?.abort() ?? null;
  }
}

class CallIds {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly sessionId: string,
    sessionManager: SessionManager,
  ) {
    for (const entry of sessionManager.getEntries()) {
      if (entry.type !== "message" || entry.message.role !== "assistant") continue;
      for (const c of entry.message.content) if (c.type === "toolCall") this.count(c.id);
    }
  }

  next(toolCallId: string): CallId {
    const n = this.count(toolCallId);
    return n === 0 && toolCallId !== "" ? `${this.sessionId}:${toolCallId}` : `${this.sessionId}:${toolCallId}#${n}`;
  }

  private count(id: string): number {
    const n = this.seen.get(id) ?? 0;
    this.seen.set(id, n + 1);
    return n;
  }
}

function isPiToolResult(value: unknown): value is PiToolResult {
  if (typeof value !== "object" || value === null) return false;
  const content = (value as { content?: unknown }).content;
  return (
    Array.isArray(content) &&
    content.every((c) => typeof c === "object" && c !== null && (c.type === "text" || c.type === "image"))
  );
}

function toPiToolResult(output: unknown): PiToolResult {
  if (isPiToolResult(output)) return { content: output.content, details: output.details, isError: output.isError };
  return { content: [{ type: "text", text: resultText(output) }] };
}

function toPiTool(tool: Tool, ids: CallIds, stop: Stop): ToolDefinition {
  return {
    name: tool.name,
    label: tool.name,
    description: tool.description,
    parameters: tool.schema as TSchema,
    async execute(toolCallId, params) {
      const callId = ids.next(toolCallId);
      let result: ToolResult;
      try {
        result = await tool.invoke(callId, params);
      } catch (err) {
        stop.fail(err);
        throw err;
      }
      switch (result.status) {
        case "ok":
          return { details: undefined, ...toPiToolResult(result.output) };
        case "error":
          throw new Error(result.error);
        case "unknown":
          return { details: undefined, content: [{ type: "text", text: result.message }] };
        case "deferred":
          stop.defer(callId);
          return { details: undefined, content: [{ type: "text", text: DEFERRED_PLACEHOLDER }] };
      }
    },
  };
}

/**
 * Loads only Domo's own agent resources (`<agentDir>/skills` and `<agentDir>/AGENTS.md`), never scanning the user's
 * global `~/.pi`, `~/.agents/skills`, or arbitrary ancestor directories.
 */
function frontResources(systemPrompt: string, agentDir: string, loadAgentResources: boolean): ResourceLoader {
  const skillsDir = join(agentDir, "skills");
  const agentsMd = join(agentDir, "AGENTS.md");
  const skillsResult = loadAgentResources && existsSync(skillsDir) ? loadSkillsFromDir({ dir: skillsDir, source: "domo" }) : { skills: [], diagnostics: [] };
  const agentsFiles =
    loadAgentResources && existsSync(agentsMd) ? [{ path: agentsMd, content: readFileSync(agentsMd, "utf8") }] : [];

  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => skillsResult,
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

function modelFailure(session: AgentSession): string | null {
  const last = session.messages.findLast((m) => m.role === "assistant");
  if (last?.role !== "assistant" || last.stopReason !== "error") return null;
  return last.errorMessage ?? "unknown error";
}

function lastAssistantReply(session: AgentSession): string | undefined {
  const last = session.messages.findLast((m) => m.role === "assistant");
  if (last?.role !== "assistant") return undefined;
  const text = last.content
    .map((c) => (c.type === "text" ? c.text : ""))
    .join("")
    .trim();
  return text === "" ? undefined : text;
}
