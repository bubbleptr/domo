import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { workspacesDirOf, type CheckConfig, type ModelConfig } from "../config.ts";

/** What the settings screen edits; everything else in config.json is kept as it is. */
export type EditableConfig = {
  repos: Record<string, { path: string; base: string; checks: CheckConfig[] }>;
  coders: number;
  models: { domo: ModelConfig; coder: ModelConfig; verifier: ModelConfig; classifier?: ModelConfig | null };
  /** As config.json gives it (absolute or `~/…`); the view fills in the default. Absent on a save keeps the file's. */
  workspacesDir?: string;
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

/** Every problem with `c`, by the field it is in. Empty when it may be written. */
export function validate(c: EditableConfig, home: string): SettingsError[] {
  const errors: SettingsError[] = [];
  const err = (path: string, message: string) => errors.push({ path, message });
  if (c.workspacesDir !== undefined) {
    const w = c.workspacesDir;
    // Holding domo's home would put its database inside the kitchen's reach.
    const rel = isAbsolute(w) || w.startsWith("~/") ? relative(workspacesDirOf(home, w), home) : null;
    if (rel === null) err("workspacesDir", "an absolute path");
    else if (rel === "" || !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))) err("workspacesDir", "must not be domo's home or a folder that holds it");
  }
  if (!Number.isInteger(c.coders) || c.coders < 1 || c.coders > 8) err("coders", "between 1 and 8");
  for (const [name, r] of Object.entries(c.repos ?? {})) {
    const at = `repos.${name}`;
    if (!/^[\w.-]+$/.test(name)) err(at, "a plain word: letters, digits, . _ -");
    const isRepo = typeof r.path === "string" && isAbsolute(r.path) && existsSync(r.path) && statSync(r.path).isDirectory() && existsSync(join(r.path, ".git"));
    if (!isRepo) err(`${at}.path`, "an absolute path to a git checkout");
    else if (Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${r.base}`], { cwd: r.path }).exitCode !== 0) err(`${at}.base`, `no branch ${r.base} in this repo`);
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
      const config: EditableConfig = {
        repos: Object.fromEntries(Object.entries(r.repos ?? {}).map(([n, x]) => [n, { path: x.path, base: x.base ?? "main", checks: x.checks ?? [] }])),
        coders: r.coders ?? 2,
        models: r.models ?? ({} as EditableConfig["models"]),
        workspacesDir: r.workspacesDir ?? join(home, "workspaces"),
      };
      const saved = readEnvFile(envFile);
      const names = new Set([...saved.keys(), ...Object.values(config.models ?? {}).flatMap((m) => (m?.apiKeyEnv ? [m.apiKeyEnv] : []))]);
      const keys = Object.fromEntries([...names].sort().map((n): [string, KeyStatus] => [n, saved.has(n) ? "saved" : keysAtStart.has(n) ? "environment" : "missing"]));
      return { config, keys, providers: catalog() };
    },

    /** Writes the editable fields over config.json, or returns why not; `refused` adds the caller's own reasons. */
    save(c: EditableConfig, refused: SettingsError[] = []): SettingsError[] {
      const errors = [...validate(c, home), ...refused];
      if (errors.length) return errors;
      const models = { ...c.models };
      if (models.classifier == null) delete models.classifier;
      mkdirSync(home, { recursive: true });
      const ws = c.workspacesDir === undefined ? {} : { workspacesDir: c.workspacesDir };
      writeAtomic(configFile, `${JSON.stringify({ ...raw(), repos: c.repos, coders: c.coders, models, ...ws }, null, 2)}\n`);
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
