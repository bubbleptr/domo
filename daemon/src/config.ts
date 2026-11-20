import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export type CheckConfig = {
  name: string;
  cmd: string;
  /** Files the command leaves in the worktree (screenshots, reports), relative to it; they go on the receipt. */
  artifacts?: string[];
  /** How long the command may run before it and everything it started are killed; `DEFAULTS.checkTimeoutMs` when unset. */
  timeoutMs?: number;
};

/** How a verified task's commits are delivered: merged locally into `base`, or pushed and opened as a GitHub PR. */
export type RepoDelivery = "local" | "pr";
export const MERGE_METHODS = ["merge", "squash", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

export const validTrustedReviewers = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(login => typeof login === "string" && login.trim().length > 0);

export type RepoConfig = {
  /** Absolute path of the main checkout. */
  path: string;
  /** The branch tasks start from and merge into. */
  base: string;
  /** How verified tasks are delivered; defaults to `"local"`. */
  delivery?: RepoDelivery;
  /** Open a PR automatically after trusted verification; defaults to true for PR delivery. */
  autoOpenPr?: boolean;
  /** Omit to select from the methods enabled on GitHub. */
  mergeMethod?: MergeMethod;
  /** GitHub logins whose review feedback may go directly to the coder. */
  trustedReviewers?: string[];
  /** What the verifier runs on every candidate commit, in the commit's worktree (shell commands). */
  checks: CheckConfig[];
};

export type ModelConfig = { provider: string; modelId: string; apiKeyEnv?: string };

/** Effective repo settings used both by the daemon and by the settings view. */
export function withRepoDefaults(r: RepoConfig): RepoConfig {
  return {
    path: r.path,
    base: r.base ?? "main",
    delivery: r.delivery ?? "local",
    ...(r.mergeMethod !== undefined ? { mergeMethod: r.mergeMethod } : {}),
    ...(r.delivery === "pr" ? { autoOpenPr: r.autoOpenPr ?? true } : {}),
    trustedReviewers: r.trustedReviewers ?? [],
    checks: r.checks ?? [],
  };
}

/** Which runtime a teammate runs on: pi with domo's coding tools, or a local `codex app-server`. */
export type CoderRuntime = "pi" | "codex";

export const MAX_TEAMMATES = 8;
export const TEAMMATE_NAME = /^[\w.-]+$/;
export const RESERVED_TEAMMATE_NAMES = new Set(["domo", "verifier"]);

export type TeammateCodexConfig = {
  /** Unset: `codex.model` or Codex's own default. */
  model?: string;
  /** Unset: `codex.effort` (default `"high"`). */
  effort?: CodexEffort;
};

export type TeammateConfig = {
  /** Unique inbox and worker name (e.g. `alice`, `codex-1`). */
  name: string;
  /** Optional specialty or routing hint shown to domo when dispatching tasks. */
  description?: string;
  runtime: CoderRuntime;
  /** Required when `runtime` is `"pi"`. */
  model?: ModelConfig;
  /** Per-teammate overrides when `runtime` is `"codex"`. */
  codex?: TeammateCodexConfig;
};

/**
 * How hard Codex's model reasons. Every model Codex lists supports these; `ultra` (automatic task delegation) is left
 * out, as some models lack it and it would hand work to agents inside a sandbox domo pins.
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
  /** Data directory: database, memory, socket, keys. Nothing in the kitchen may touch it. */
  home: string;
  /**
   * Where agents work, outside `home` (`workspacesDir`, default `<home>-workspaces`): `domo/` is domo's own working directory,
   * `tasks/<repo>/<hex>` and `verify/<repo>/<hex>` the coder's and verifier's worktrees.
   */
  workspacesDir: string;
  repos: Record<string, RepoConfig>;
  /** Configured kitchen teammates; each owns one inbox and runs one task at a time. */
  teammates: TeammateConfig[];
  /** Legacy mirror of `teammates.length`, kept for older clients and config compatibility. */
  coders: number;
  debounceMs: { domo: number; coder: number; verifier: number };
  rollover: {
    /** Messages in one canvas epoch before it rolls over (`ROLLOVER_THRESHOLD`). */
    maxMessages: number;
    /** Quiet time after which the canvas rolls over (`IDLE_ROLLOVER_MS`). */
    idleMs: number;
    /** Messages carried into the new epoch's first run. */
    carry: number;
  };
  /**
   * `classifier` is optional: a model that judges the kitchen's medium-risk calls (shell commands). Without it every
   * such call, `bun test` included, becomes an approval card.
   */
  models: { domo: ModelConfig; coder?: ModelConfig; verifier: ModelConfig; classifier?: ModelConfig };
  telegram?: { tokenEnv: string; chatId: string };
  coderRuntime: CoderRuntime;
  codex: CodexConfig;
};

export const DEFAULTS = {
  coders: 2,
  coderRuntime: "pi",
  codex: { auth: "chatgpt", apiKeyEnv: "OPENAI_API_KEY", effort: "high" },
  debounceMs: { domo: 200, coder: 800, verifier: 500 },
  rollover: { maxMessages: 400, idleMs: 12 * 3_600_000, carry: 10 },
  checkTimeoutMs: 5 * 60_000,
} as const;

export const defaultHome = () => process.env.DOMO_HOME ?? join(homedir(), ".domo");

/** `workspacesDir` as config.json gives it (absolute, or `~/…`), resolved; `<home>-workspaces` when unset. */
export const workspacesDirOf = (home: string, raw: string | undefined) =>
  raw ? resolve(raw.replace(/^~(?=\/|$)/, homedir())) : `${resolve(home)}-workspaces`;

/** The Codex workers' own CODEX_HOME, which holds an API-key login's key. */
export const codexHomeOf = (workspacesDir: string) => join(resolve(workspacesDir), ".codex-home");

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
  return { provider: m.provider, modelId: m.modelId, ...(apiKeyEnv ? { apiKeyEnv } : {}) };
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
      const description = typeof tm?.description === "string" ? tm.description.trim() : "";
      const runtime: CoderRuntime = tm?.runtime ?? DEFAULTS.coderRuntime;
      if (runtime === "codex") {
        const model = typeof tm?.codex?.model === "string" && tm.codex.model.trim() !== "" ? tm.codex.model.trim() : undefined;
        const effort = tm?.codex?.effort ?? baseCodex.effort;
        return {
          name,
          ...(description ? { description } : {}),
          runtime,
          codex: { ...(model ? { model } : {}), effort },
        };
      }
      const model = cleanModel(tm?.model);
      return {
        name,
        ...(description ? { description } : {}),
        runtime,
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
  for (const r of ["domo", "verifier"] as const) {
    if (!raw.models?.[r]) missing.push(r);
  }
  if (Array.isArray(raw.teammates)) {
    if (raw.teammates.length === 0) return `${file} has no teammates`;
    for (const tm of raw.teammates) {
      if ((tm.runtime ?? "pi") === "pi" && (!tm.model?.provider || !tm.model?.modelId)) {
        missing.push(tm.name?.trim() || "teammate");
      }
    }
  } else if ((raw.coderRuntime ?? DEFAULTS.coderRuntime) === "pi" && !raw.models?.coder) {
    missing.push("coder");
  }
  return missing.length ? `${file} has no model for ${missing.join(", ")}` : null;
}

/** Reads `<home>/config.json`, filling in defaults. */
export function loadConfig(home = defaultHome()): DomoConfig {
  const file = join(home, "config.json");
  if (!existsSync(file)) throw new Error(`No config at ${file}; see docs/config.md.`);
  const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<DomoConfig> & {
    models?: Partial<DomoConfig["models"]>;
  };
  if (!raw.models?.domo || !raw.models?.verifier) throw new Error(`${file} needs "models" (domo, verifier).`);
  const repos: Record<string, RepoConfig> = {};
  for (const [name, r] of Object.entries(raw.repos ?? {})) {
    if (!/^[\w.-]+$/.test(name)) throw new Error(`Repo name ${JSON.stringify(name)} must be a plain word.`);
    if (r.delivery === "pr" && r.autoOpenPr !== undefined && typeof r.autoOpenPr !== "boolean") {
      throw new Error(`${file}: repos.${name}.autoOpenPr must be a boolean.`);
    }
    if (r.mergeMethod !== undefined && !MERGE_METHODS.includes(r.mergeMethod)) {
      throw new Error(`${file}: repos.${name}.mergeMethod must be one of ${MERGE_METHODS.join(", ")}.`);
    }
    if (r.trustedReviewers !== undefined && !validTrustedReviewers(r.trustedReviewers)) {
      throw new Error(`${file}: repos.${name}.trustedReviewers must be an array of non-empty logins.`);
    }
    repos[name] = withRepoDefaults({ ...r, path: resolve(r.path) });
  }
  const workspacesDir = workspacesDirOf(home, raw.workspacesDir);
  const wsProblem = workspacesProblem(home, workspacesDir);
  if (wsProblem) throw new Error(`${file}: workspacesDir ${workspacesDir} ${wsProblem}.`);
  const teammates = deriveTeammates(raw);
  if (teammates.length < 1 || teammates.length > MAX_TEAMMATES) {
    throw new Error(`${file}: teammates must have between 1 and ${MAX_TEAMMATES} entries.`);
  }
  const seenNames = new Set<string>();
  for (const tm of teammates) {
    if (!TEAMMATE_NAME.test(tm.name) || RESERVED_TEAMMATE_NAMES.has(tm.name.toLowerCase())) {
      throw new Error(`${file}: invalid teammate name ${JSON.stringify(tm.name)}.`);
    }
    const lower = tm.name.toLowerCase();
    if (seenNames.has(lower)) throw new Error(`${file}: duplicate teammate name ${JSON.stringify(tm.name)}.`);
    seenNames.add(lower);
    if (tm.runtime !== "pi" && tm.runtime !== "codex") {
      throw new Error(`${file}: teammate ${tm.name} has invalid runtime ${JSON.stringify(tm.runtime)}.`);
    }
    if (tm.runtime === "pi" && (!tm.model?.provider || !tm.model?.modelId)) {
      throw new Error(`${file}: teammate ${tm.name} needs a model for pi runtime.`);
    }
  }
  const firstPiModel = teammates.find((tm) => tm.runtime === "pi")?.model ?? raw.models.coder;
  const models: DomoConfig["models"] = {
    domo: raw.models.domo,
    verifier: raw.models.verifier,
    ...(firstPiModel ? { coder: firstPiModel } : {}),
    ...(raw.models.classifier ? { classifier: raw.models.classifier } : {}),
  };
  return {
    home,
    workspacesDir,
    repos,
    teammates,
    coders: teammates.length,
    debounceMs: { ...DEFAULTS.debounceMs, ...raw.debounceMs },
    rollover: { ...DEFAULTS.rollover, ...raw.rollover },
    models,
    ...(raw.telegram ? { telegram: raw.telegram } : {}),
    coderRuntime: teammates[0]?.runtime ?? raw.coderRuntime ?? DEFAULTS.coderRuntime,
    codex: { ...DEFAULTS.codex, ...raw.codex },
  };
}

/** Unique env variable names referenced for API keys and tokens across models, Pi teammates, Telegram, and Codex. */
export function configKeyNames(c: DomoConfig): string[] {
  const codex = c.codex.auth === "apiKey" ? c.codex.apiKeyEnv : null;
  const names = [
    ...Object.values(c.models).map((m) => m?.apiKeyEnv),
    ...c.teammates.map((t) => (t.runtime === "pi" ? t.model?.apiKeyEnv : undefined)),
    c.telegram?.tokenEnv,
    codex,
  ].filter((n): n is string => typeof n === "string" && n.trim() !== "");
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
