import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import {
  CODEX_EFFORTS,
  DEFAULTS,
  MAX_TEAMMATES,
  MERGE_METHODS,
  RESERVED_TEAMMATE_NAMES,
  TEAMMATE_NAME,
  deriveTeammates,
  validTrustedReviewers,
  withRepoDefaults,
  workspacesDirOf,
  workspacesProblem,
  type CodexConfig,
  type CoderRuntime,
  type ModelConfig,
  type RepoConfig,
  type TeammateCodexConfig,
  type TeammateConfig,
} from "../config.ts";

/** What the settings screen edits; everything else in config.json is kept as it is. */
export type EditableConfig = {
  repos: Record<string, RepoConfig>;
  /** Configured kitchen teammates; preferred over legacy `coders`/`coderRuntime`/`models.coder`. */
  teammates?: TeammateConfig[];
  /** Legacy mirror of `teammates.length`. */
  coders?: number;
  models: { domo: ModelConfig; coder?: ModelConfig | null; verifier: ModelConfig; classifier?: ModelConfig | null };
  /** As config.json gives it (absolute or `~/…`); the view fills in the default. Absent on a save keeps the file's. */
  workspacesDir?: string;
  /** Legacy mirror of `teammates[0]?.runtime`; the view fills in `pi`. Absent on a save keeps the file's. */
  coderRuntime?: CoderRuntime;
  /** Shared Codex CLI settings (`auth`, `apiKeyEnv`, `bin`) and fallback model/effort. */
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

/** `c` with what a client may send for "unset" left out: null/blank optional fields on teammates, `coderRuntime`, or `codex`. */
function withoutBlanks(c: EditableConfig): EditableConfig {
  const { coderRuntime, codex, teammates, ...rest } = c;
  const blank = (k: string, v: unknown) => v == null || ((k === "model" || k === "bin") && v === "");
  const cleanModel = (m: ModelConfig | null | undefined): ModelConfig | undefined => {
    if (m == null) return undefined;
    return {
      provider: m.provider,
      modelId: m.modelId,
      ...(m.apiKeyEnv == null || m.apiKeyEnv === "" ? {} : { apiKeyEnv: m.apiKeyEnv }),
    };
  };
  const cleanTeammate = (tm: TeammateConfig): TeammateConfig => {
    const desc =
      tm.description == null || (typeof tm.description === "string" && tm.description.trim() === "")
        ? undefined
        : typeof tm.description === "string"
          ? tm.description.trim()
          : tm.description;
    const model = cleanModel(tm.model);
    const tmCodex =
      tm.codex == null
        ? undefined
        : (Object.fromEntries(Object.entries(tm.codex).filter(([k, v]) => v != null && !(k === "model" && v === ""))) as TeammateCodexConfig);
    return {
      name: typeof tm.name === "string" ? tm.name.trim() : tm.name,
      ...(desc !== undefined ? { description: desc } : {}),
      runtime: tm.runtime,
      ...(model ? { model } : {}),
      ...(tmCodex && Object.keys(tmCodex).length > 0 ? { codex: tmCodex } : {}),
    };
  };
  return {
    ...rest,
    ...(teammates == null ? {} : { teammates: Array.isArray(teammates) ? teammates.map(cleanTeammate) : teammates }),
    ...(coderRuntime == null ? {} : { coderRuntime }),
    ...(codex == null ? {} : { codex: Object.fromEntries(Object.entries(codex).filter(([k, v]) => !blank(k, v))) }),
  };
}

/** Every problem with `c`, by the field it is in. Empty when it may be written. */
export function validate(sent: EditableConfig, home: string): SettingsError[] {
  const c = withoutBlanks(sent);
  const errors: SettingsError[] = [];
  const err = (path: string, message: string) => errors.push({ path, message });
  const providers = new Set(getBuiltinProviders() as string[]);
  const validateModel = (m: ModelConfig, prefix: string) => {
    if (!providers.has(m.provider)) err(`${prefix}.provider`, `unknown provider ${m.provider}`);
    else if (!getBuiltinModels(m.provider as never).some((x) => x.id === m.modelId)) err(`${prefix}.modelId`, `${m.provider} has no model ${m.modelId}`);
    if (m.apiKeyEnv !== undefined && m.apiKeyEnv !== "" && !ENV_NAME.test(m.apiKeyEnv)) err(`${prefix}.apiKeyEnv`, "a variable name");
  };

  if (c.workspacesDir !== undefined) {
    const w = c.workspacesDir;
    const problem = isAbsolute(w) || w.startsWith("~/") ? workspacesProblem(home, workspacesDirOf(home, w)) : "an absolute path";
    if (problem) err("workspacesDir", problem);
  }

  if (c.teammates !== undefined) {
    if (!Array.isArray(c.teammates) || c.teammates.length < 1 || c.teammates.length > MAX_TEAMMATES) {
      err("teammates", `between 1 and ${MAX_TEAMMATES}`);
    } else {
      const seenNames = new Set<string>();
      c.teammates.forEach((tm, i) => {
        const at = `teammates.${i}`;
        const name = typeof tm?.name === "string" ? tm.name.trim() : "";
        if (!name) err(`${at}.name`, "required");
        else if (!TEAMMATE_NAME.test(name)) err(`${at}.name`, "a plain word: letters, digits, . _ -");
        else if (RESERVED_TEAMMATE_NAMES.has(name.toLowerCase())) err(`${at}.name`, "reserved name");
        else if (seenNames.has(name.toLowerCase())) err(`${at}.name`, "already used by another teammate");
        if (name) seenNames.add(name.toLowerCase());
        if (tm?.description !== undefined && typeof tm.description !== "string") err(`${at}.description`, "a string");
        if (tm?.runtime !== "pi" && tm?.runtime !== "codex") {
          err(`${at}.runtime`, "pi or codex");
        } else if (tm.runtime === "pi") {
          if (!tm.model) err(`${at}.model`, "required");
          else validateModel(tm.model, `${at}.model`);
        } else if (tm.codex !== undefined) {
          if (tm.codex.model !== undefined && (typeof tm.codex.model !== "string" || tm.codex.model.trim() === "")) {
            err(`${at}.codex.model`, "a model name");
          }
          if (tm.codex.effort !== undefined && !(CODEX_EFFORTS as readonly unknown[]).includes(tm.codex.effort)) {
            err(`${at}.codex.effort`, CODEX_EFFORTS.join(", "));
          }
        }
      });
    }
  } else {
    if (!Number.isInteger(c.coders) || (c.coders as number) < 1 || (c.coders as number) > MAX_TEAMMATES) {
      err("coders", `between 1 and ${MAX_TEAMMATES}`);
    }
    if (c.coderRuntime !== undefined && c.coderRuntime !== "pi" && c.coderRuntime !== "codex") err("coderRuntime", "pi or codex");
  }

  for (const [name, r] of Object.entries(c.repos ?? {})) {
    const at = `repos.${name}`;
    if (!/^[\w.-]+$/.test(name)) err(at, "a plain word: letters, digits, . _ -");
    const isRepo = typeof r.path === "string" && isAbsolute(r.path) && existsSync(r.path) && statSync(r.path).isDirectory() && existsSync(join(r.path, ".git"));
    if (!isRepo) err(`${at}.path`, "an absolute path to a git checkout");
    else if (Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${r.base}`], { cwd: r.path }).exitCode !== 0) err(`${at}.base`, `no branch ${r.base} in this repo`);
    if (r.delivery !== undefined && r.delivery !== "local" && r.delivery !== "pr") err(`${at}.delivery`, "local or pr");
    if (r.autoOpenPr !== undefined && typeof r.autoOpenPr !== "boolean") err(`${at}.autoOpenPr`, "a boolean");
    if (r.mergeMethod !== undefined && !MERGE_METHODS.includes(r.mergeMethod)) err(`${at}.mergeMethod`, MERGE_METHODS.join(", "));
    if (r.trustedReviewers !== undefined && !validTrustedReviewers(r.trustedReviewers)) {
      err(`${at}.trustedReviewers`, "an array of non-empty logins");
    }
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
  if (c.codex !== undefined) {
    const x = c.codex;
    if (x.auth !== undefined && x.auth !== "chatgpt" && x.auth !== "apiKey") err("codex.auth", "chatgpt or apiKey");
    if (x.apiKeyEnv !== undefined && !ENV_NAME.test(x.apiKeyEnv)) err("codex.apiKeyEnv", "a variable name");
    if (x.effort !== undefined && !(CODEX_EFFORTS as readonly unknown[]).includes(x.effort)) err("codex.effort", CODEX_EFFORTS.join(", "));
    if (x.model !== undefined && (typeof x.model !== "string" || x.model.trim() === "")) err("codex.model", "a model name");
    if (x.bin !== undefined && (typeof x.bin !== "string" || !isAbsolute(x.bin))) err("codex.bin", "an absolute path");
  }
  for (const role of ROLES) {
    const m = c.models?.[role];
    if (m == null) {
      const needCoder = role === "coder" && c.teammates === undefined && (c.coderRuntime ?? DEFAULTS.coderRuntime) === "pi";
      if (role === "domo" || role === "verifier" || needCoder) err(`models.${role}`, "required");
      continue;
    }
    validateModel(m, `models.${role}`);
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
      const r = raw() as Partial<EditableConfig> & { codex?: Partial<CodexConfig> };
      const codex = { ...DEFAULTS.codex, ...r.codex };
      const teammates = deriveTeammates(r);
      const firstPiModel = teammates.find((tm) => tm.runtime === "pi")?.model;
      const rawModels = (r.models ?? {}) as EditableConfig["models"];
      const models: EditableConfig["models"] = {
        ...rawModels,
        ...(rawModels.coder == null && firstPiModel ? { coder: firstPiModel } : {}),
      };
      const config: EditableConfig = {
        repos: Object.fromEntries(Object.entries(r.repos ?? {}).map(([n, x]) => [n, withRepoDefaults(x)])),
        teammates,
        coders: teammates.length,
        models,
        workspacesDir: r.workspacesDir ?? workspacesDirOf(home, undefined),
        coderRuntime: teammates[0]?.runtime ?? r.coderRuntime ?? DEFAULTS.coderRuntime,
        codex,
      };
      const saved = readEnvFile(envFile);
      const hasCodex = teammates.some((tm) => tm.runtime === "codex");
      const codexKey = codex.auth === "apiKey" && (hasCodex || r.codex?.auth === "apiKey") ? [codex.apiKeyEnv] : [];
      const teammateKeys = teammates.flatMap((tm) => (tm.runtime === "pi" && tm.model?.apiKeyEnv ? [tm.model.apiKeyEnv] : []));
      const modelKeys = Object.values(config.models ?? {}).flatMap((m) => (m?.apiKeyEnv ? [m.apiKeyEnv] : []));
      const names = new Set([...saved.keys(), ...modelKeys, ...teammateKeys, ...codexKey]);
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
      if (models.coder == null) delete models.coder;
      mkdirSync(home, { recursive: true });
      const prev = raw();
      const prevRepos = (prev.repos ?? {}) as EditableConfig["repos"];
      const repos = Object.fromEntries(
        Object.entries(c.repos ?? {}).map(([n, x]) => {
          const delivery = x.delivery ?? prevRepos[n]?.delivery;
          const autoOpenPr = x.autoOpenPr ?? prevRepos[n]?.autoOpenPr;
          const mergeMethod = x.mergeMethod ?? prevRepos[n]?.mergeMethod;
          const trustedReviewers = x.trustedReviewers ?? prevRepos[n]?.trustedReviewers;
          return [n, { ...x, delivery, autoOpenPr, mergeMethod, trustedReviewers }];
        }),
      );
      const kept = {
        ...(c.workspacesDir === undefined ? {} : { workspacesDir: c.workspacesDir }),
        ...(c.codex === undefined ? {} : { codex: c.codex }),
      };
      if (c.teammates !== undefined) {
        const baseCodex = { ...DEFAULTS.codex, ...(prev.codex as Partial<CodexConfig> | undefined), ...c.codex };
        const teammates = c.teammates.map((tm): TeammateConfig => {
          const name = tm.name.trim();
          const description = typeof tm.description === "string" ? tm.description.trim() : "";
          if (tm.runtime === "codex") {
            const effort = tm.codex?.effort ?? baseCodex.effort;
            const model = tm.codex?.model;
            return {
              name,
              ...(description ? { description } : {}),
              runtime: "codex",
              codex: { ...(model ? { model } : {}), effort },
            };
          }
          return {
            name,
            ...(description ? { description } : {}),
            runtime: "pi",
            ...(tm.model ? { model: tm.model } : {}),
          };
        });
        const firstPiModel = teammates.find((tm) => tm.runtime === "pi")?.model;
        if (firstPiModel) models.coder = firstPiModel;
        else delete models.coder;
        const coderRuntime = teammates[0]?.runtime ?? DEFAULTS.coderRuntime;
        writeAtomic(
          configFile,
          `${JSON.stringify({ ...prev, repos, teammates, coders: teammates.length, coderRuntime, models, ...kept }, null, 2)}\n`,
        );
        return [];
      }
      const { teammates: _dropped, ...prevRest } = prev;
      const legacyKept = {
        ...kept,
        ...(c.coderRuntime === undefined ? {} : { coderRuntime: c.coderRuntime }),
      };
      writeAtomic(configFile, `${JSON.stringify({ ...prevRest, repos, coders: c.coders, models, ...legacyKept }, null, 2)}\n`);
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
