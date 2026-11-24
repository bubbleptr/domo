import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import {
  CODEX_EFFORTS,
  DEFAULTS,
  MAX_TEAMMATES,
  PI_THINKING_LEVELS,
  RESERVED_TEAMMATE_NAMES,
  deriveTeammates,
  generateTeammateWorkspace,
  isValidTeammateName,
  isValidTeammateWorkspace,
  providerDefaultKeyEnv,
  teammateWorkspaceName,
  workspacesDirOf,
  workspacesProblem,
  type CodexConfig,
  type ExperimentalConfig,
  type CoderRuntime,
  type ModelConfig,
  type PiConfig,
  type TeammateCodexConfig,
  type TeammateConfig,
  type TeammatePiConfig,
} from "../config.ts";

/** What the settings screen edits; non-editable config fields (e.g. `rollover`, `debounceMs`) are preserved. */
export type EditableConfig = {
  /** Configured kitchen teammates; preferred over legacy `coders`/`coderRuntime`/`models.coder`. */
  teammates?: TeammateConfig[];
  /** Legacy mirror of `teammates.length`. */
  coders?: number;
  models: { domo: ModelConfig; coder?: ModelConfig | null; classifier?: ModelConfig | null };
  /** As config.json gives it (absolute or `~/…`); the view fills in the default. Absent on a save keeps the file's. */
  workspacesDir?: string;
  /** Legacy mirror of `teammates[0]?.runtime`; the view fills in `pi`. Absent on a save keeps the file's. */
  coderRuntime?: CoderRuntime;
  /** Shared local `pi --mode rpc` settings (`model`, `thinking`, `bin`). */
  pi?: Partial<PiConfig>;
  /** Shared Codex CLI settings (`auth`, `apiKeyEnv`, `bin`) and fallback model/effort. */
  codex?: Partial<CodexConfig>;
  /** Opt-in features; the view fills in every switch (off by default). Absent on a save keeps the file's. */
  experimental?: Partial<ExperimentalConfig>;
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
const ROLES = ["domo", "coder", "classifier"] as const;

function catalog(): SettingsView["providers"] {
  return getBuiltinProviders().map((id) => ({ id, models: getBuiltinModels(id).map((m) => m.id), keyEnv: providerDefaultKeyEnv(id) }));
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
  const { coderRuntime, pi, codex, teammates, models, ...rest } = c;
  const blank = (k: string, v: unknown) => v == null || ((k === "model" || k === "bin" || k === "thinking") && v === "");
  const cleanModel = (m: ModelConfig | null | undefined): ModelConfig | undefined => {
    if (m == null) return undefined;
    const thinking =
      m.thinking == null || (typeof m.thinking === "string" && m.thinking.trim() === "")
        ? undefined
        : ((typeof m.thinking === "string" ? m.thinking.trim() : m.thinking) as ModelConfig["thinking"]);
    return {
      provider: m.provider,
      modelId: m.modelId,
      ...(m.apiKeyEnv == null || m.apiKeyEnv === "" ? {} : { apiKeyEnv: m.apiKeyEnv }),
      ...(thinking !== undefined ? { thinking } : {}),
    };
  };
  const cleanTeammate = (tm: TeammateConfig): TeammateConfig => {
    const workspace =
      tm.workspace == null || (typeof tm.workspace === "string" && tm.workspace.trim() === "")
        ? undefined
        : typeof tm.workspace === "string"
          ? tm.workspace.trim()
          : tm.workspace;
    const desc =
      tm.description == null || (typeof tm.description === "string" && tm.description.trim() === "")
        ? undefined
        : typeof tm.description === "string"
          ? tm.description.trim()
          : tm.description;
    const model = cleanModel(tm.model);
    const tmPi =
      tm.pi == null
        ? undefined
        : (Object.fromEntries(Object.entries(tm.pi).filter(([k, v]) => !blank(k, v))) as TeammatePiConfig);
    const tmCodex =
      tm.codex == null
        ? undefined
        : (Object.fromEntries(Object.entries(tm.codex).filter(([k, v]) => v != null && !(k === "model" && v === ""))) as TeammateCodexConfig);
    return {
      name: typeof tm.name === "string" ? tm.name.trim() : tm.name,
      ...(workspace !== undefined ? { workspace } : {}),
      ...(desc !== undefined ? { description: desc } : {}),
      runtime: tm.runtime,
      ...(tmPi && Object.keys(tmPi).length > 0 ? { pi: tmPi } : {}),
      ...(model ? { model } : {}),
      ...(tmCodex && Object.keys(tmCodex).length > 0 ? { codex: tmCodex } : {}),
    };
  };
  const cleanModels = models
    ? {
        ...(models.domo == null ? {} : { domo: cleanModel(models.domo)! }),
        ...(models.coder === undefined ? {} : { coder: models.coder === null ? null : cleanModel(models.coder)! }),
        ...(models.classifier === undefined ? {} : { classifier: models.classifier === null ? null : cleanModel(models.classifier)! }),
      }
    : undefined;
  return {
    ...rest,
    models: (cleanModels ?? models) as EditableConfig["models"],
    ...(teammates == null ? {} : { teammates: Array.isArray(teammates) ? teammates.map(cleanTeammate) : teammates }),
    ...(coderRuntime == null ? {} : { coderRuntime }),
    ...(pi == null ? {} : { pi: Object.fromEntries(Object.entries(pi).filter(([k, v]) => !blank(k, v))) }),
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
    if (m.thinking !== undefined && !(PI_THINKING_LEVELS as readonly unknown[]).includes(m.thinking)) {
      err(`${prefix}.thinking`, PI_THINKING_LEVELS.join(", "));
    }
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
      const seenWorkspaces = new Set<string>();
      c.teammates.forEach((tm, i) => {
        const at = `teammates.${i}`;
        const name = typeof tm?.name === "string" ? tm.name.trim() : "";
        if (!name) err(`${at}.name`, "required");
        else if (!isValidTeammateName(name)) err(`${at}.name`, "1-32 characters, no slashes or control characters");
        else if (RESERVED_TEAMMATE_NAMES.has(name.toLowerCase())) err(`${at}.name`, "reserved name");
        else if (seenNames.has(name.toLowerCase())) err(`${at}.name`, "already used by another teammate");
        if (name) seenNames.add(name.toLowerCase());
        if (tm?.workspace !== undefined) {
          const ws = typeof tm.workspace === "string" ? tm.workspace.trim() : "";
          if (typeof tm.workspace !== "string" || !isValidTeammateWorkspace(ws)) {
            err(`${at}.workspace`, "letters, digits, . _ - (max 64 chars)");
          } else if (seenWorkspaces.has(ws.toLowerCase())) {
            err(`${at}.workspace`, "already used by another teammate");
          } else {
            seenWorkspaces.add(ws.toLowerCase());
          }
        }
        if (tm?.description !== undefined && typeof tm.description !== "string") err(`${at}.description`, "a string");
        if (tm?.runtime !== "pi" && tm?.runtime !== "codex") {
          err(`${at}.runtime`, "pi or codex");
        } else if (tm.runtime === "pi") {
          if (tm.model) validateModel(tm.model, `${at}.model`);
          if (tm.pi !== undefined) {
            if (tm.pi.model !== undefined && (typeof tm.pi.model !== "string" || tm.pi.model.trim() === "")) {
              err(`${at}.pi.model`, "a model name");
            }
            if (tm.pi.thinking !== undefined && !(PI_THINKING_LEVELS as readonly unknown[]).includes(tm.pi.thinking)) {
              err(`${at}.pi.thinking`, PI_THINKING_LEVELS.join(", "));
            }
          }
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

  if (c.pi !== undefined) {
    const p = c.pi;
    if (p.model !== undefined && (typeof p.model !== "string" || p.model.trim() === "")) err("pi.model", "a model name");
    if (p.thinking !== undefined && !(PI_THINKING_LEVELS as readonly unknown[]).includes(p.thinking)) {
      err("pi.thinking", PI_THINKING_LEVELS.join(", "));
    }
    if (p.bin !== undefined && (typeof p.bin !== "string" || !isAbsolute(p.bin))) err("pi.bin", "an absolute path");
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
      if (role === "domo") err(`models.${role}`, "required");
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
      const hasConfig = existsSync(configFile);
      const r = raw() as Partial<EditableConfig> & { pi?: Partial<PiConfig>; codex?: Partial<CodexConfig> };
      const pi = { ...DEFAULTS.pi, ...r.pi };
      const codex = { ...DEFAULTS.codex, ...r.codex };
      const teammates = deriveTeammates(r).map((tm) => (hasConfig ? { ...tm, workspace: teammateWorkspaceName(tm) } : tm));
      const firstPiModel = teammates.find((tm) => tm.runtime === "pi")?.model;
      const rawModels = (r.models ?? {}) as Record<string, ModelConfig | undefined>;
      const models = {
        ...(rawModels.domo ? { domo: rawModels.domo } : {}),
        ...(rawModels.coder ? { coder: rawModels.coder } : firstPiModel ? { coder: firstPiModel } : {}),
        ...(rawModels.classifier ? { classifier: rawModels.classifier } : {}),
      } as EditableConfig["models"];
      const config: EditableConfig = {
        teammates,
        coders: teammates.length,
        models,
        workspacesDir: r.workspacesDir ?? workspacesDirOf(home, undefined),
        coderRuntime: teammates[0]?.runtime ?? r.coderRuntime ?? DEFAULTS.coderRuntime,
        pi,
        codex,
        experimental: { mcp: (r.experimental as Partial<ExperimentalConfig> | undefined)?.mcp === true },
      };
      const saved = readEnvFile(envFile);
      const hasCodex = teammates.some((tm) => tm.runtime === "codex");
      const codexKey = codex.auth === "apiKey" && (hasCodex || r.codex?.auth === "apiKey") ? [codex.apiKeyEnv] : [];
      const teammateKeys = teammates.flatMap((tm) => (tm.runtime === "pi" && tm.model?.apiKeyEnv ? [tm.model.apiKeyEnv] : []));
      const modelKeys = Object.values(config.models ?? {}).flatMap((m) => (m ? [m.apiKeyEnv || providerDefaultKeyEnv(m.provider)] : []));
      const names = new Set([...saved.keys(), ...modelKeys, ...teammateKeys, ...codexKey]);
      const keys = Object.fromEntries([...names].sort().map((n): [string, KeyStatus] => [n, saved.has(n) ? "saved" : keysAtStart.has(n) ? "environment" : "missing"]));
      return { config, keys, providers: catalog() };
    },

    /** Writes the editable fields over config.json, or returns why not; `refused` adds the caller's own reasons. */
    save(sent: EditableConfig, refused: SettingsError[] = []): SettingsError[] {
      const c = withoutBlanks(sent);
      const errors = [...validate(c, home), ...refused];
      if (errors.length) return errors;
      mkdirSync(home, { recursive: true });
      const hasConfig = existsSync(configFile);
      const { repos: _repos, telegram: _telegram, ...prev } = raw();
      const prevModels = (prev.models ?? {}) as Record<string, ModelConfig | undefined>;
      const cleanOptionalModel = (m: ModelConfig): ModelConfig => ({
        provider: m.provider,
        modelId: m.modelId,
        ...(m.apiKeyEnv == null || m.apiKeyEnv === "" ? {} : { apiKeyEnv: m.apiKeyEnv }),
        ...(m.thinking == null ? {} : { thinking: m.thinking }),
      });
      const classifier =
        c.models.classifier === undefined
          ? prevModels.classifier
          : c.models.classifier === null
            ? undefined
            : cleanOptionalModel(c.models.classifier);
      const models: EditableConfig["models"] = {
        domo: cleanOptionalModel(c.models.domo),
        ...(c.models.coder ? { coder: cleanOptionalModel(c.models.coder) } : {}),
        ...(classifier ? { classifier } : {}),
      };
      const kept = {
        ...(c.workspacesDir === undefined ? {} : { workspacesDir: c.workspacesDir }),
        ...(c.pi === undefined ? {} : { pi: c.pi }),
        ...(c.codex === undefined ? {} : { codex: c.codex }),
        ...(c.experimental === undefined
          ? {}
          : { experimental: { ...(prev.experimental as Partial<ExperimentalConfig> | undefined), ...c.experimental } }),
      };
      if (c.teammates !== undefined) {
        const baseCodex = { ...DEFAULTS.codex, ...(prev.codex as Partial<CodexConfig> | undefined), ...c.codex };
        const prevTeammates = hasConfig ? deriveTeammates(prev as Partial<EditableConfig> & { codex?: Partial<CodexConfig> }) : [];
        const prevByName = new Map(prevTeammates.map((t) => [t.name, t]));
        const usedWorkspaces = new Set<string>();
        const targetWs = workspacesDirOf(home, c.workspacesDir ?? (prev.workspacesDir as string | undefined));
        const agentsDir = join(targetWs, "agents");
        if (existsSync(agentsDir) && statSync(agentsDir).isDirectory()) {
          for (const entry of readdirSync(agentsDir)) usedWorkspaces.add(entry.toLowerCase());
        }
        for (const prevTm of prevTeammates) usedWorkspaces.add(teammateWorkspaceName(prevTm).toLowerCase());
        const rawTeammates = Array.isArray(sent.teammates) ? sent.teammates : [];
        const teammates = c.teammates.map((tm, i): TeammateConfig => {
          const name = tm.name.trim();
          const prevTm = prevByName.get(name);
          const workspace = prevTm ? teammateWorkspaceName(prevTm) : generateTeammateWorkspace(name, usedWorkspaces);
          usedWorkspaces.add(workspace.toLowerCase());
          const description = typeof tm.description === "string" ? tm.description.trim() : "";
          if (tm.runtime === "codex") {
            const effort = tm.codex?.effort ?? baseCodex.effort;
            const model = tm.codex?.model;
            return {
              name,
              workspace,
              ...(description ? { description } : {}),
              runtime: "codex",
              codex: { ...(model ? { model } : {}), effort },
            };
          }
          const rawTm = rawTeammates[i] as Record<string, unknown> | undefined;
          const hasPiField = rawTm !== undefined && Object.prototype.hasOwnProperty.call(rawTm, "pi") && rawTm.pi !== undefined;
          const pi = hasPiField ? tm.pi : prevTm?.runtime === "pi" ? prevTm.pi : undefined;
          return {
            name,
            workspace,
            ...(description ? { description } : {}),
            runtime: "pi",
            ...(pi ? { pi } : {}),
            ...(tm.model ? { model: tm.model } : {}),
          };
        });
        const firstPiModel = teammates.find((tm) => tm.runtime === "pi")?.model;
        if (firstPiModel) models.coder = firstPiModel;
        else delete models.coder;
        const coderRuntime = teammates[0]?.runtime ?? DEFAULTS.coderRuntime;
        writeAtomic(
          configFile,
          `${JSON.stringify({ ...prev, teammates, coders: teammates.length, coderRuntime, models, ...kept }, null, 2)}\n`,
        );
        return [];
      }
      const { teammates: _dropped, ...prevRest } = prev;
      const legacyKept = {
        ...kept,
        ...(c.coderRuntime === undefined ? {} : { coderRuntime: c.coderRuntime }),
      };
      writeAtomic(configFile, `${JSON.stringify({ ...prevRest, coders: c.coders, models, ...legacyKept }, null, 2)}\n`);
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
