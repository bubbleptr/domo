import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { CODEX_EFFORTS, DEFAULTS, MERGE_METHODS, withRepoDefaults, workspacesDirOf, workspacesProblem, type CodexConfig, type CoderRuntime, type ModelConfig, type RepoConfig } from "../config.ts";

/** What the settings screen edits; everything else in config.json is kept as it is. */
export type EditableConfig = {
  repos: Record<string, RepoConfig>;
  coders: number;
  models: { domo: ModelConfig; coder: ModelConfig; verifier: ModelConfig; classifier?: ModelConfig | null };
  /** As config.json gives it (absolute or `~/…`); the view fills in the default. Absent on a save keeps the file's. */
  workspacesDir?: string;
  /** New tasks' coder runtime; the view fills in `pi`. Absent on a save keeps the file's. */
  coderRuntime?: CoderRuntime;
  /** The view fills in `auth` and `apiKeyEnv`. Absent on a save keeps the file's. */
  codex?: Partial<CodexConfig>;
};

/** Where a key comes from: the env file, the environment domod started with, or nowhere. Never its value. */
export type KeyStatus = "saved" | "environment" | "missing";

export type SettingsView = {
  config: EditableConfig;
  keys: Record<string, KeyStatus>;
  providers: { id: string; models: string[]; keyEnv: string }[];
};

export type SettingsError = { path: string; message: string };

/** What the endpoints use: domod decides whether a change applies now or needs it to restart. */
export type SettingsPort = {
  view(): SettingsView;
  save(c: EditableConfig): { errors: SettingsError[]; restartRequired: boolean };
  setKey(name: string, value: string): { restartRequired: boolean };
};

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ROLES = ["domo", "coder", "verifier", "classifier"] as const;

/** The variable a provider's key usually lives in, as a starting point for the screen. */
const keyEnvFor = (provider: string) => `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;

function catalog(): SettingsView["providers"] {
  return getBuiltinProviders().map((id) => ({ id, models: getBuiltinModels(id).map((m) => m.id), keyEnv: keyEnvFor(id) }));
}

function readEnvFile(path: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out.set(line.slice(0, i).trim(), line.slice(i + 1));
  }
  return out;
}

function writeAtomic(path: string, content: string, mode?: number): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content, mode === undefined ? {} : { mode });
  if (mode !== undefined) chmodSync(tmp, mode);
  renameSync(tmp, path);
}

/** `c` with what a client may send for "unset" left out: a null `coderRuntime` or `codex`, null Codex fields, an empty model or binary. */
function withoutBlanks(c: EditableConfig): EditableConfig {
  const { coderRuntime, codex, ...rest } = c;
  const blank = (k: string, v: unknown) => v == null || ((k === "model" || k === "bin") && v === "");
  return {
    ...rest,
    ...(coderRuntime == null ? {} : { coderRuntime }),
    ...(codex == null ? {} : { codex: Object.fromEntries(Object.entries(codex).filter(([k, v]) => !blank(k, v))) }),
  };
}

/** Every problem with `c`, by the field it is in. Empty when it may be written. */
export function validate(sent: EditableConfig, home: string): SettingsError[] {
  const c = withoutBlanks(sent);
  const errors: SettingsError[] = [];
  const err = (path: string, message: string) => errors.push({ path, message });
  if (c.workspacesDir !== undefined) {
    const w = c.workspacesDir;
    const problem = isAbsolute(w) || w.startsWith("~/") ? workspacesProblem(home, workspacesDirOf(home, w)) : "an absolute path";
    if (problem) err("workspacesDir", problem);
  }
  if (!Number.isInteger(c.coders) || c.coders < 1 || c.coders > 8) err("coders", "between 1 and 8");
  for (const [name, r] of Object.entries(c.repos ?? {})) {
    const at = `repos.${name}`;
    if (!/^[\w.-]+$/.test(name)) err(at, "a plain word: letters, digits, . _ -");
    const isRepo = typeof r.path === "string" && isAbsolute(r.path) && existsSync(r.path) && statSync(r.path).isDirectory() && existsSync(join(r.path, ".git"));
    if (!isRepo) err(`${at}.path`, "an absolute path to a git checkout");
    else if (Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${r.base}`], { cwd: r.path }).exitCode !== 0) err(`${at}.base`, `no branch ${r.base} in this repo`);
    if (r.delivery !== undefined && r.delivery !== "local" && r.delivery !== "pr") err(`${at}.delivery`, "local or pr");
    if (r.autoOpenPr !== undefined && typeof r.autoOpenPr !== "boolean") err(`${at}.autoOpenPr`, "a boolean");
    if (r.mergeMethod !== undefined && !MERGE_METHODS.includes(r.mergeMethod)) err(`${at}.mergeMethod`, MERGE_METHODS.join(", "));
    const seen = new Set<string>();
    (r.checks ?? []).forEach((k, i) => {
      const ck = `${at}.checks.${i}`;
      if (!k.name?.trim()) err(`${ck}.name`, "required");
      else if (seen.has(k.name)) err(`${ck}.name`, "already used in this repo");
      seen.add(k.name);
      if (!k.cmd?.trim()) err(`${ck}.cmd`, "required");
      if (k.timeoutMs !== undefined && (!Number.isInteger(k.timeoutMs) || k.timeoutMs < 1)) err(`${ck}.timeoutMs`, "a whole number of milliseconds");
      (k.artifacts ?? []).forEach((a, j) => {
        if (!a || isAbsolute(a) || a.startsWith("~") || a.split(/[\\/]/).includes("..")) err(`${ck}.artifacts.${j}`, "a path inside the repo");
      });
    });
  }
  if (c.coderRuntime !== undefined && c.coderRuntime !== "pi" && c.coderRuntime !== "codex") err("coderRuntime", "pi or codex");
  if (c.codex !== undefined) {
    const x = c.codex;
    if (x.auth !== undefined && x.auth !== "chatgpt" && x.auth !== "apiKey") err("codex.auth", "chatgpt or apiKey");
    if (x.apiKeyEnv !== undefined && !ENV_NAME.test(x.apiKeyEnv)) err("codex.apiKeyEnv", "a variable name");
    if (x.effort !== undefined && !(CODEX_EFFORTS as readonly unknown[]).includes(x.effort)) err("codex.effort", CODEX_EFFORTS.join(", "));
    if (x.model !== undefined && (typeof x.model !== "string" || x.model.trim() === "")) err("codex.model", "a model name");
    if (x.bin !== undefined && (typeof x.bin !== "string" || !isAbsolute(x.bin))) err("codex.bin", "an absolute path");
  }
  const providers = new Set(getBuiltinProviders() as string[]);
  for (const role of ROLES) {
    const m = c.models?.[role];
    if (m == null) {
      if (role !== "classifier") err(`models.${role}`, "required");
      continue;
    }
    if (!providers.has(m.provider)) err(`models.${role}.provider`, `unknown provider ${m.provider}`);
    else if (!getBuiltinModels(m.provider as never).some((x) => x.id === m.modelId)) err(`models.${role}.modelId`, `${m.provider} has no model ${m.modelId}`);
    if (m.apiKeyEnv !== undefined && m.apiKeyEnv !== "" && !ENV_NAME.test(m.apiKeyEnv)) err(`models.${role}.apiKeyEnv`, "a variable name");
  }
  return errors;
}

/**
 * The settings screen's side of domod: the editable part of `config.json` and the keys in `env`. Writing them is all
 * this does; a running domod applies them (`liveSettings`), a setup-mode one restarts.
 */
export function settings(home: string, keysAtStart: ReadonlySet<string> = new Set()) {
  const configFile = join(home, "config.json");
  const envFile = join(home, "env");
  const raw = (): Record<string, unknown> => (existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : {});

  return {
    view(): SettingsView {
      const r = raw() as Partial<EditableConfig>;
      const codex = { ...DEFAULTS.codex, ...r.codex };
      const config: EditableConfig = {
        repos: Object.fromEntries(Object.entries(r.repos ?? {}).map(([n, x]) => [n, withRepoDefaults(x)])),
        coders: r.coders ?? 2,
        models: r.models ?? ({} as EditableConfig["models"]),
        workspacesDir: r.workspacesDir ?? workspacesDirOf(home, undefined),
        coderRuntime: r.coderRuntime ?? DEFAULTS.coderRuntime,
        codex,
      };
      const saved = readEnvFile(envFile);
      const codexKey = codex.auth === "apiKey" ? [codex.apiKeyEnv] : [];
      const names = new Set([...saved.keys(), ...Object.values(config.models ?? {}).flatMap((m) => (m?.apiKeyEnv ? [m.apiKeyEnv] : [])), ...codexKey]);
      const keys = Object.fromEntries([...names].sort().map((n): [string, KeyStatus] => [n, saved.has(n) ? "saved" : keysAtStart.has(n) ? "environment" : "missing"]));
      return { config, keys, providers: catalog() };
    },

    /** Writes the editable fields over config.json, or returns why not; `refused` adds the caller's own reasons. */
    save(sent: EditableConfig, refused: SettingsError[] = []): SettingsError[] {
      const c = withoutBlanks(sent);
      const errors = [...validate(c, home), ...refused];
      if (errors.length) return errors;
      const models = { ...c.models };
      if (models.classifier == null) delete models.classifier;
      mkdirSync(home, { recursive: true });
      const prev = raw();
      const prevRepos = (prev.repos ?? {}) as EditableConfig["repos"];
      const repos = Object.fromEntries(
        Object.entries(c.repos ?? {}).map(([n, x]) => {
          const delivery = x.delivery ?? prevRepos[n]?.delivery;
          const autoOpenPr = x.autoOpenPr ?? prevRepos[n]?.autoOpenPr;
          const mergeMethod = x.mergeMethod ?? prevRepos[n]?.mergeMethod;
          return [n, { ...x, delivery, autoOpenPr, mergeMethod }];
        }),
      );
      const kept = {
        ...(c.workspacesDir === undefined ? {} : { workspacesDir: c.workspacesDir }),
        ...(c.coderRuntime === undefined ? {} : { coderRuntime: c.coderRuntime }),
        ...(c.codex === undefined ? {} : { codex: c.codex }),
      };
      writeAtomic(configFile, `${JSON.stringify({ ...prev, repos, coders: c.coders, models, ...kept }, null, 2)}\n`);
      return [];
    },

    /** Sets one key in the env file (0600); an empty value removes it. */
    setKey(name: string, value: string): void {
      if (!ENV_NAME.test(name)) throw new Error("name must be a variable name");
      if (/[\r\n]/.test(value)) throw new Error("value must be one line");
      const env = readEnvFile(envFile);
      if (value === "") env.delete(name);
      else env.set(name, value);
      mkdirSync(home, { recursive: true });
      writeAtomic(envFile, [...env].map(([k, v]) => `${k}=${v}\n`).join(""), 0o600);
    },
  };
}
