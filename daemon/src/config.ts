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
    checks: r.checks ?? [],
  };
}

/** Which runtime new tasks' coders run on: pi with domo's coding tools, or a local `codex app-server`. */
export type CoderRuntime = "pi" | "codex";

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
  /** How many coders run tasks side by side; one inbox runs one task at a time. */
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
  models: { domo: ModelConfig; coder: ModelConfig; verifier: ModelConfig; classifier?: ModelConfig };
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

/**
 * Why domod can't run its agents yet, or null when it can: a first run has no config.json, or one whose models the
 * Settings page has not filled in. domod then serves only what the app needs to reach Settings.
 */
export function needsSetup(home = defaultHome()): string | null {
  const file = join(home, "config.json");
  if (!existsSync(file)) return `No config at ${file}`;
  const models = (JSON.parse(readFileSync(file, "utf8")) as { models?: Partial<DomoConfig["models"]> }).models;
  const missing = (["domo", "coder", "verifier"] as const).filter((r) => !models?.[r]);
  return missing.length ? `${file} has no model for ${missing.join(", ")}` : null;
}

/** Reads `<home>/config.json`, filling in defaults. */
export function loadConfig(home = defaultHome()): DomoConfig {
  const file = join(home, "config.json");
  if (!existsSync(file)) throw new Error(`No config at ${file}; see docs/config.md.`);
  const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<DomoConfig> & { models?: DomoConfig["models"] };
  if (!raw.models) throw new Error(`${file} needs "models" (domo, coder, verifier).`);
  const repos: Record<string, RepoConfig> = {};
  for (const [name, r] of Object.entries(raw.repos ?? {})) {
    if (!/^[\w.-]+$/.test(name)) throw new Error(`Repo name ${JSON.stringify(name)} must be a plain word.`);
    if (r.delivery === "pr" && r.autoOpenPr !== undefined && typeof r.autoOpenPr !== "boolean") {
      throw new Error(`${file}: repos.${name}.autoOpenPr must be a boolean.`);
    }
    if (r.mergeMethod !== undefined && !MERGE_METHODS.includes(r.mergeMethod)) {
      throw new Error(`${file}: repos.${name}.mergeMethod must be one of ${MERGE_METHODS.join(", ")}.`);
    }
    repos[name] = withRepoDefaults({ ...r, path: resolve(r.path) });
  }
  const workspacesDir = workspacesDirOf(home, raw.workspacesDir);
  const wsProblem = workspacesProblem(home, workspacesDir);
  if (wsProblem) throw new Error(`${file}: workspacesDir ${workspacesDir} ${wsProblem}.`);
  return {
    home,
    workspacesDir,
    repos,
    coders: raw.coders ?? DEFAULTS.coders,
    debounceMs: { ...DEFAULTS.debounceMs, ...raw.debounceMs },
    rollover: { ...DEFAULTS.rollover, ...raw.rollover },
    models: raw.models,
    ...(raw.telegram ? { telegram: raw.telegram } : {}),
    coderRuntime: raw.coderRuntime ?? DEFAULTS.coderRuntime,
    codex: { ...DEFAULTS.codex, ...raw.codex },
  };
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
