import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { ANTHROPIC_AUTH_TOKEN_ENV, ANTHROPIC_OAUTH_TOKEN_ENV, findEnvKeys } from "@earendil-works/pi-ai/compat";

export type ModelConfig = { provider: string; modelId: string; apiKeyEnv?: string; thinking?: PiThinkingLevel };

/** Which runtime a teammate runs on: local `pi --mode rpc` or local `codex app-server`. */
export type CoderRuntime = "pi" | "codex";

export const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

export type PiConfig = {
  /** Unset: local `pi`'s own default model (`provider/modelId`). */
  model?: string;
  /** Unset: local `pi`'s own default thinking level. */
  thinking?: PiThinkingLevel;
  /** Absolute path of the `pi` binary; unset, found on domod's PATH. */
  bin?: string;
};

export type TeammatePiConfig = {
  /** Unset: `pi.model`, legacy `model`, or local `pi`'s own default. */
  model?: string;
  /** Unset: `pi.thinking` or local `pi`'s own default. */
  thinking?: PiThinkingLevel;
};

export const MAX_TEAMMATES = 8;
export const MAX_TEAMMATE_NAME_LEN = 32;
export const LEGACY_WORKSPACE_NAME = /^[A-Za-z0-9][\w.-]*$/;
export const TEAMMATE_WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const RESERVED_TEAMMATE_NAMES = new Set(["domo"]);

/** Single-line non-empty teammate display/dispatch name (Unicode & spaces allowed, slashes and controls rejected). */
export function isValidTeammateName(name: string): boolean {
  const t = name.trim();
  if (!t || [...t].length > MAX_TEAMMATE_NAME_LEN) return false;
  if (t === "." || t === "..") return false;
  if (/[\\/]/.test(t)) return false;
  if (/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/.test(t)) return false;
  return true;
}

/** Single-segment ASCII directory name under `<workspacesDir>/agents/`. */
export function isValidTeammateWorkspace(workspace: string): boolean {
  const t = workspace.trim();
  return t.length > 0 && t.length <= 64 && TEAMMATE_WORKSPACE.test(t) && t.toLowerCase() !== "domo";
}

/** Lowercase ASCII slug for a teammate's `<slug>-<hash>` workspace folder, falling back to `"agent"`. */
export function slugifyTeammateWorkspace(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24)
      .replace(/-+$/g, "") || "agent"
  );
}

/** Allocates a fresh `<slug>-<8hex>` directory name not present in `used` (compared case-insensitively). */
export function generateTeammateWorkspace(name: string, used: ReadonlySet<string> = new Set()): string {
  const slug = slugifyTeammateWorkspace(name);
  for (;;) {
    const candidate = `${slug}-${randomBytes(4).toString("hex")}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

/** Resolves a teammate's workspace directory name: configured `workspace`, else legacy ASCII `name`, else hashed fallback. */
export function teammateWorkspaceName(tm: { name: string; workspace?: string }): string {
  const ws = typeof tm.workspace === "string" ? tm.workspace.trim() : "";
  if (ws) return ws;
  const name = tm.name.trim();
  if (LEGACY_WORKSPACE_NAME.test(name)) return name;
  const digest = new Bun.CryptoHasher("sha256").update(name.toLowerCase()).digest("hex").slice(0, 8);
  return `${slugifyTeammateWorkspace(name)}-${digest}`;
}

/** Absolute path to a teammate's persistent workspace under `<workspacesDir>/agents/`. */
export function teammateWorkspaceDir(workspacesDir: string, tm: { name: string; workspace?: string }): string {
  return join(workspacesDir, "agents", teammateWorkspaceName(tm));
}

export type TeammateCodexConfig = {
  /** Unset: `codex.model` or Codex's own default. */
  model?: string;
  /** Unset: `codex.effort` (default `"high"`). */
  effort?: CodexEffort;
};

export type TeammateConfig = {
  /** Unique inbox and immutable display/dispatch name (Unicode allowed). */
  name: string;
  /** Persistent folder segment under `<workspacesDir>/agents/<workspace>/` (`<slug>-<8hex>`, or legacy `name`). */
  workspace?: string;
  /** Optional specialty or routing hint shown to domo when dispatching tasks. */
  description?: string;
  runtime: CoderRuntime;
  /** Per-teammate overrides when `runtime` is `"pi"` (local CLI harness). */
  pi?: TeammatePiConfig;
  /** Legacy Vault/model config kept for backward compatibility when `runtime` is `"pi"`. */
  model?: ModelConfig;
  /** Per-teammate overrides when `runtime` is `"codex"`. */
  codex?: TeammateCodexConfig;
};

/**
 * How hard Codex's model reasons. Every model Codex lists supports these; `ultra` (automatic task delegation) is left
 * out as some models lack it and it delegates to internal subagents.
 */
export const CODEX_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type CodexEffort = (typeof CODEX_EFFORTS)[number];

export type CodexConfig = {
  /** Unset: Codex's own default (the one `model/list` marks). */
  model?: string;
  effort: CodexEffort;
  /** The user's ChatGPT login (lent by `codex login`), or an API key from `apiKeyEnv`. */
  auth: "chatgpt" | "apiKey";
  apiKeyEnv: string;
  /** Absolute path of the `codex` binary; unset, found on domod's PATH. */
  bin?: string;
};

export type DomoConfig = {
  /** Data directory: database, memory, socket, keys, artifact snapshots. Nothing in the kitchen may touch it. */
  home: string;
  /**
   * Where agents work, outside `home` (`workspacesDir`, default `<home>-workspaces`): `domo/` is domo's own
   * workspace, `agents/<name>/` each teammate's persistent workspace, and `.codex-home/` Codex's auth home.
   */
  workspacesDir: string;
  /** Configured kitchen teammates; each owns one inbox and one persistent workspace. */
  teammates: TeammateConfig[];
  /** Legacy mirror of `teammates.length`, kept for older clients and config compatibility. */
  coders: number;
  taskBudget?: { maxRuns: number };
  retention?: { branchDays?: number; artifactDays?: number; base?: string };
  debounceMs: { domo: number; coder: number };
  rollover: {
    /** Messages in one canvas epoch before it rolls over (`ROLLOVER_THRESHOLD`). */
    maxMessages: number;
    /** Quiet time after which the canvas rolls over (`IDLE_ROLLOVER_MS`). */
    idleMs: number;
    /** Messages carried into the new epoch's first run. */
    carry: number;
  };
  models: { domo: ModelConfig; coder?: ModelConfig; classifier?: ModelConfig };
  coderRuntime: CoderRuntime;
  pi: PiConfig;
  codex: CodexConfig;
  /** Opt-in features still settling. `mcp`: the MCP task endpoints (`GET/POST /tasks`, …) answer only when on. */
  experimental: ExperimentalConfig;
};

export type ExperimentalConfig = { mcp: boolean };

export const DEFAULTS = {
  coders: 2,
  coderRuntime: "pi",
  pi: {} as PiConfig,
  codex: { auth: "chatgpt", apiKeyEnv: "OPENAI_API_KEY", effort: "high" },
  debounceMs: { domo: 200, coder: 800 },
  taskBudget: { maxRuns: 20 },
  retention: { branchDays: 30, artifactDays: 90, base: "main" },
  rollover: { maxMessages: 400, idleMs: 12 * 3_600_000, carry: 10 },
  experimental: { mcp: false },
} as const;

export const defaultHome = () => process.env.DOMO_HOME ?? join(homedir(), ".domo");

/** `workspacesDir` as config.json gives it (absolute, or `~/…`), resolved; `<home>-workspaces` when unset. */
export const workspacesDirOf = (home: string, raw: string | undefined) =>
  raw ? resolve(raw.replace(/^~(?=\/|$)/, homedir())) : `${resolve(home)}-workspaces`;

/** The Codex workers' own CODEX_HOME, which holds an API-key login's key. */
export const codexHomeOf = (workspacesDir: string) => join(resolve(workspacesDir), ".codex-home");

/** Per-teammate JSONL session directory for local `pi --mode rpc` kitchen harnesses. */
export const piSessionsDirOf = (workspacesDir: string, tm: { name: string; workspace?: string }) =>
  join(resolve(workspacesDir), ".pi-sessions", teammateWorkspaceName(tm));

/** `p` is `dir` or inside it, compared by path segment. */
export const within = (dir: string, p: string) => {
  const rel = relative(dir, p);
  return rel === "" || !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
};

/** Why `ws` can't hold the workspaces, or null: inside the home (or holding it) the kitchen would reach domo's data. */
export const workspacesProblem = (home: string, ws: string) =>
  within(resolve(home), ws) || within(ws, resolve(home)) ? "must be outside domo's home" : null;

const cleanModel = (m: ModelConfig | null | undefined): ModelConfig | undefined => {
  if (!m) return undefined;
  const apiKeyEnv = typeof m.apiKeyEnv === "string" && m.apiKeyEnv.trim() !== "" ? m.apiKeyEnv.trim() : undefined;
  const thinking = typeof m.thinking === "string" && m.thinking.trim() !== "" ? (m.thinking.trim() as PiThinkingLevel) : undefined;
  return {
    provider: m.provider,
    modelId: m.modelId,
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    ...(thinking ? { thinking } : {}),
  };
};

/**
 * Resolves the teammate roster from `teammates`, or derives it from the legacy `coders` + `coderRuntime` +
 * `models.coder` + `codex` fields when `teammates` is absent.
 */
export function deriveTeammates(raw: {
  teammates?: readonly TeammateConfig[];
  coders?: number;
  coderRuntime?: CoderRuntime;
  models?: { coder?: ModelConfig | null };
  codex?: Partial<CodexConfig>;
}): TeammateConfig[] {
  const baseCodex = { ...DEFAULTS.codex, ...raw.codex };
  const baseCodexModel = typeof baseCodex.model === "string" && baseCodex.model.trim() !== "" ? baseCodex.model.trim() : undefined;
  if (Array.isArray(raw.teammates)) {
    return raw.teammates.map((tm) => {
      const name = typeof tm?.name === "string" ? tm.name.trim() : "";
      const workspace = typeof tm?.workspace === "string" && tm.workspace.trim() !== "" ? tm.workspace.trim() : undefined;
      const description = typeof tm?.description === "string" ? tm.description.trim() : "";
      const runtime: CoderRuntime = tm?.runtime ?? DEFAULTS.coderRuntime;
      if (runtime === "codex") {
        const model = typeof tm?.codex?.model === "string" && tm.codex.model.trim() !== "" ? tm.codex.model.trim() : undefined;
        const effort = tm?.codex?.effort ?? baseCodex.effort;
        return {
          name,
          ...(workspace ? { workspace } : {}),
          ...(description ? { description } : {}),
          runtime,
          codex: { ...(model ? { model } : {}), effort },
        };
      }
      const model = cleanModel(tm?.model);
      const piModel = typeof tm?.pi?.model === "string" && tm.pi.model.trim() !== "" ? tm.pi.model.trim() : undefined;
      const piThinking = tm?.pi?.thinking;
      const pi =
        piModel !== undefined || piThinking !== undefined
          ? { ...(piModel !== undefined ? { model: piModel } : {}), ...(piThinking !== undefined ? { thinking: piThinking } : {}) }
          : undefined;
      return {
        name,
        ...(workspace ? { workspace } : {}),
        ...(description ? { description } : {}),
        runtime,
        ...(pi ? { pi } : {}),
        ...(model ? { model } : {}),
      };
    });
  }
  const count = Number.isInteger(raw.coders) ? Math.max(0, raw.coders!) : DEFAULTS.coders;
  const runtime: CoderRuntime = raw.coderRuntime ?? DEFAULTS.coderRuntime;
  const legacyModel = cleanModel(raw.models?.coder);
  return Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    if (runtime === "codex") {
      return {
        name: `codex-${n}`,
        runtime: "codex",
        codex: { ...(baseCodexModel ? { model: baseCodexModel } : {}), effort: baseCodex.effort },
      };
    }
    return {
      name: `coder-${n}`,
      runtime: "pi",
      ...(legacyModel ? { model: { ...legacyModel } } : {}),
    };
  });
}

/**
 * Why domod can't run its agents yet, or null when it can: a first run has no config.json, or one whose models the
 * Settings page has not filled in. domod then serves only what the app needs to reach Settings.
 */
export function needsSetup(home = defaultHome()): string | null {
  const file = join(home, "config.json");
  if (!existsSync(file)) return `No config at ${file}`;
  const raw = JSON.parse(readFileSync(file, "utf8")) as {
    teammates?: Partial<TeammateConfig>[];
    coderRuntime?: CoderRuntime;
    models?: Partial<DomoConfig["models"]>;
  };
  const missing: string[] = [];
  if (!raw.models?.domo) missing.push("domo");
  if (Array.isArray(raw.teammates) && raw.teammates.length === 0) return `${file} has no teammates`;
  return missing.length ? `${file} has no model for ${missing.join(", ")}` : null;
}

/** Reads `<home>/config.json`, filling in defaults and ignoring obsolete legacy fields. */
export function loadConfig(home = defaultHome()): DomoConfig {
  const file = join(home, "config.json");
  if (!existsSync(file)) throw new Error(`No config at ${file}; see docs/config.md.`);
  const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<DomoConfig> & {
    models?: Partial<DomoConfig["models"]>;
    debounceMs?: Partial<DomoConfig["debounceMs"]>;
  };
  if (!raw.models?.domo) throw new Error(`${file} needs "models.domo".`);
  const workspacesDir = workspacesDirOf(home, raw.workspacesDir);
  const wsProblem = workspacesProblem(home, workspacesDir);
  if (wsProblem) throw new Error(`${file}: workspacesDir ${workspacesDir} ${wsProblem}.`);
  const teammates = deriveTeammates(raw);
  if (teammates.length < 1 || teammates.length > MAX_TEAMMATES) {
    throw new Error(`${file}: teammates must have between 1 and ${MAX_TEAMMATES} entries.`);
  }
  const seenNames = new Set<string>();
  const seenWorkspaces = new Set<string>();
  for (const tm of teammates) {
    if (!isValidTeammateName(tm.name) || RESERVED_TEAMMATE_NAMES.has(tm.name.toLowerCase())) {
      throw new Error(`${file}: invalid teammate name ${JSON.stringify(tm.name)}.`);
    }
    const lower = tm.name.toLowerCase();
    if (seenNames.has(lower)) throw new Error(`${file}: duplicate teammate name ${JSON.stringify(tm.name)}.`);
    seenNames.add(lower);
    if (tm.workspace !== undefined && !isValidTeammateWorkspace(tm.workspace)) {
      throw new Error(`${file}: teammate ${tm.name} has invalid workspace ${JSON.stringify(tm.workspace)}.`);
    }
    const wsKey = teammateWorkspaceName(tm).toLowerCase();
    if (seenWorkspaces.has(wsKey)) {
      throw new Error(`${file}: duplicate teammate workspace ${JSON.stringify(teammateWorkspaceName(tm))}.`);
    }
    seenWorkspaces.add(wsKey);
    if (tm.runtime !== "pi" && tm.runtime !== "codex") {
      throw new Error(`${file}: teammate ${tm.name} has invalid runtime ${JSON.stringify(tm.runtime)}.`);
    }
    if (tm.runtime === "pi" && tm.pi?.thinking !== undefined && !PI_THINKING_LEVELS.includes(tm.pi.thinking)) {
      throw new Error(`${file}: teammate ${tm.name} has invalid pi.thinking ${JSON.stringify(tm.pi.thinking)}.`);
    }
  }
  if (raw.pi?.thinking !== undefined && !PI_THINKING_LEVELS.includes(raw.pi.thinking)) {
    throw new Error(`${file}: invalid pi.thinking ${JSON.stringify(raw.pi.thinking)}.`);
  }
  const piBin = typeof raw.pi?.bin === "string" && raw.pi.bin.trim() !== "" ? raw.pi.bin.trim() : undefined;
  const piModel = typeof raw.pi?.model === "string" && raw.pi.model.trim() !== "" ? raw.pi.model.trim() : undefined;
  const pi: PiConfig = {
    ...(piModel ? { model: piModel } : {}),
    ...(raw.pi?.thinking !== undefined ? { thinking: raw.pi.thinking } : {}),
    ...(piBin ? { bin: piBin } : {}),
  };
  const firstPiModel = cleanModel(teammates.find((tm) => tm.runtime === "pi")?.model ?? raw.models.coder);
  const domoModel = cleanModel(raw.models.domo)!;
  const classifierModel = cleanModel(raw.models.classifier);
  const checkThinking = (label: string, m: ModelConfig | undefined) => {
    if (m?.thinking !== undefined && !PI_THINKING_LEVELS.includes(m.thinking)) {
      throw new Error(`${file}: invalid ${label}.thinking ${JSON.stringify(m.thinking)}.`);
    }
  };
  checkThinking("models.domo", domoModel);
  checkThinking("models.coder", firstPiModel);
  checkThinking("models.classifier", classifierModel);
  const models: DomoConfig["models"] = {
    domo: domoModel,
    ...(firstPiModel ? { coder: firstPiModel } : {}),
    ...(classifierModel ? { classifier: classifierModel } : {}),
  };
  const taskBudget = { ...DEFAULTS.taskBudget, ...raw.taskBudget };
  const retention = { ...DEFAULTS.retention, ...raw.retention };
  for (const [field, value] of Object.entries({ maxRuns: taskBudget.maxRuns, branchDays: retention.branchDays, artifactDays: retention.artifactDays })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${field} must be a positive integer`);
  }
  if (typeof retention.base !== "string" || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(retention.base) || retention.base.includes("..")) {
    throw new Error("retention.base must be a local branch name");
  }
  return {
    home,
    workspacesDir,
    teammates,
    ...(raw.taskBudget ? { taskBudget } : {}),
    ...(raw.retention ? { retention } : {}),
    coders: teammates.length,
    debounceMs: {
      domo: raw.debounceMs?.domo ?? DEFAULTS.debounceMs.domo,
      coder: raw.debounceMs?.coder ?? DEFAULTS.debounceMs.coder,
    },
    rollover: { ...DEFAULTS.rollover, ...raw.rollover },
    models,
    coderRuntime: teammates[0]?.runtime ?? raw.coderRuntime ?? DEFAULTS.coderRuntime,
    pi,
    codex: { ...DEFAULTS.codex, ...raw.codex },
    experimental: { mcp: raw.experimental?.mcp === true },
  };
}

const ALL_ENV = new Proxy({} as Record<string, string>, { get: () => "1" });
const SKIP_KEY_ENVS = new Set([ANTHROPIC_AUTH_TOKEN_ENV, ANTHROPIC_OAUTH_TOKEN_ENV]);

/** All env variable names pi-ai inspects for `provider`, in discovery order. */
export function providerEnvKeys(provider: string): string[] {
  return findEnvKeys(provider, ALL_ENV) ?? [];
}

function canonicalPiKey(provider: string): string | undefined {
  return providerEnvKeys(provider).find((n) => !SKIP_KEY_ENVS.has(n));
}

/** Canonical API key env variable name for `provider`, falling back to `<PROVIDER>_API_KEY`. */
export function providerDefaultKeyEnv(provider: string): string {
  return canonicalPiKey(provider) ?? `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
}

/** Unique env variable names referenced for API keys across domo, Pi teammates, and Codex. */
export function configKeyNames(c: DomoConfig): string[] {
  const codex = c.codex.auth === "apiKey" ? c.codex.apiKeyEnv : null;
  const models = [
    ...Object.values(c.models),
    ...c.teammates.map((t) => (t.runtime === "pi" ? t.model : undefined)),
  ];
  const modelKeys = models.flatMap((m) => {
    if (!m) return [];
    const explicit = typeof m.apiKeyEnv === "string" ? m.apiKeyEnv.trim() : "";
    if (explicit) return [explicit];
    const key = canonicalPiKey(m.provider);
    return key ? [key] : [];
  });
  const names = [...modelKeys, codex].filter((n): n is string => typeof n === "string" && n.trim() !== "");
  return [...new Set(names)];
}

/**
 * Fills `env` from a `KEY=value` file (`<home>/env`), for a domod that launchd starts without the user's shell.
 * Variables already set win. The file holds API keys, so one that others can read is refused, as ssh does.
 */
export function loadEnvFile(path: string, env: Record<string, string | undefined> = process.env): void {
  if (!existsSync(path)) return;
  if (statSync(path).mode & 0o077) throw new Error(`${path} holds keys and others can read it; run chmod 600 ${path}.`);
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const [, key, raw] = m as unknown as [string, string, string];
    const value = /^(['"]).*\1$/.test(raw) ? raw.slice(1, -1) : raw;
    if (env[key] === undefined) env[key] = value;
  }
}
