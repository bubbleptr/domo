import { batch, computed, signal } from "nsh";
import type { Transport } from "./transport";

// Mirror the wire fields, without loading Bun's filesystem or provider modules into NSH.
// /settings can omit models.domo and return an empty roster on first run.
export type Runtime = "pi" | "codex";
export type Role = { provider: string; modelId: string; apiKeyEnv?: string; thinking?: string };
export type Pi = { bin?: string; model?: string; thinking?: string };
export type Codex = { bin?: string; model?: string; effort?: string; auth?: "apiKey" | "chatgpt"; apiKeyEnv?: string };
export type Teammate = {
  name: string; workspace?: string; description?: string; runtime: Runtime;
  pi?: Pick<Pi, "model" | "thinking">; codex?: Pick<Codex, "model" | "effort">; model?: Role;
};
export type Config = {
  models: { domo?: Role; classifier?: Role | null; coder?: Role | null };
  teammates?: Teammate[]; coders?: number; coderRuntime?: Runtime; workspacesDir?: string;
  pi?: Pi; codex?: Codex; experimental?: { mcp?: boolean };
};
export type SettingsView = {
  config: Config;
  keys: Record<string, "saved" | "environment" | "missing">;
  providers: { id: string; models: string[]; keyEnv: string }[];
};
export type RuntimeStatus = {
  status: "ready" | "not_logged_in" | "not_found" | "error";
  models: string[]; defaultModel: string | null; detail?: string; plan?: string | null;
};
export type RosterEntry = Teammate & { id: number; locked: boolean };
export type Draft = Omit<Config, "teammates"> & { teammates: RosterEntry[] };
export type Tab = "General" | "Computer" | "Vault";
export type Configuration = ReturnType<typeof createConfiguration>;
type SaveResponse = { ok: true; restartRequired: boolean } | { ok: false; fields: string[] };

export function readDraft(config: Config): Draft {
  const runtime = config.coderRuntime ?? "pi";
  const teammates = config.teammates ?? Array.from({ length: config.coders ?? 1 }, (_, index): Teammate => ({
    name: (runtime === "pi" ? "coder-" : "codex-") + (index + 1), runtime,
    model: runtime === "pi" ? config.models?.coder ?? undefined : undefined,
  }));
  return {
    ...config, models: config.models ?? {},
    teammates: teammates.map((row, i) => ({ ...row, id: i + 1, locked: !!row.workspace || !!config.models?.domo })),
  };
}

export function toConfig(draft: Draft): Config {
  const teammates = draft.teammates.map(({ id, locked, name, description, ...row }): Teammate => {
    const common = { name: name.trim(), description: description?.trim() || undefined, workspace: row.workspace };
    // Explicitly send {} to clear a Pi override. Omission preserves the old value.
    return row.runtime === "pi"
      ? { ...common, runtime: "pi", pi: row.pi ?? {}, model: row.model }
      : { ...common, runtime: "codex", codex: row.codex ?? {} };
  });
  return {
    models: { domo: draft.models.domo, classifier: draft.models.classifier ?? null },
    teammates, coders: teammates.length, coderRuntime: teammates[0]?.runtime,
    workspacesDir: draft.workspacesDir?.trim(),
    pi: { ...draft.pi, bin: draft.pi?.bin?.trim() || undefined },
    codex: { ...draft.codex, bin: draft.codex?.bin?.trim() || undefined },
    experimental: draft.experimental,
  };
}

export const variableName = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function validate(draft: Draft) {
  const config = toConfig(draft);
  if (!config.models.domo?.provider || !config.models.domo.modelId) return "Choose a provider and model for Domo.";
  for (const role of [config.models.domo, config.models.classifier]) {
    if (role?.apiKeyEnv && !variableName.test(role.apiKeyEnv)) return "Enter a variable name for the model key. Add the value in Vault.";
  }
  if (config.workspacesDir !== undefined && !/^(?:~?\/)/.test(config.workspacesDir)) return "Choose an absolute workspaces path in Computer.";
  if (config.pi?.bin && !config.pi.bin.startsWith("/")) return "Enter an absolute path to Pi in Computer.";
  if (config.codex?.bin && !config.codex.bin.startsWith("/")) return "Enter an absolute path to Codex in Computer.";
  if (config.codex?.apiKeyEnv && !variableName.test(config.codex.apiKeyEnv)) return "Enter a valid Codex key variable in Computer.";
  if (!config.teammates?.length || config.teammates.length > 8) return "Add between one and eight teammates.";
  const seen = new Set<string>(["domo"]);
  for (const [index, member] of config.teammates.entries()) {
    const name = member.name.toLowerCase();
    if (!name || name === "." || name === ".." || [...member.name].length > 32 || /[\\/\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) {
      return "Teammate " + (index + 1) + " needs a name of 1–32 characters without slashes or control characters.";
    }
    if (seen.has(name)) return "Teammate " + (index + 1) + " needs a unique name. Domo is reserved.";
    seen.add(name);
  }
  return "";
}

// The page and modal edit the same in-memory draft. Key values never enter it or Storage.
export function createConfiguration(transport: Transport) {
  const tab = signal<Tab>("General");
  const baseline = signal<SettingsView | null>(null);
  const draft = signal<Draft | null>(null);
  const keys = signal<SettingsView["keys"]>({});
  const statuses = signal<Partial<Record<Runtime, RuntimeStatus | null>>>({});
  const error = signal("");
  const notice = signal("");
  const busy = signal(false);
  const restartRequired = signal(false);
  const dirty = computed(() => {
    const initial = baseline(), current = draft();
    return !!initial && !!current && JSON.stringify(toConfig(readDraft(initial.config))) !== JSON.stringify(toConfig(current));
  });
  let nextId = 1;
  let revision = 0;
  const getView = () => transport.request<SettingsView>("GET", "/settings");
  const install = (data: SettingsView) => {
    const value = readDraft(data.config);
    nextId = value.teammates.length + 1;
    baseline.set(data);
    draft.set(value);
    keys.set(data.keys);
  };
  async function load(force = false) {
    if (busy() || (!force && dirty())) return;
    busy.set(true);
    error.set("");
    try {
      const data = await getView();
      batch(() => install(data));
    } catch {
      error.set("Could not load settings. Check the connection and retry.");
    } finally { busy.set(false); }
  }
  function edit(change: Partial<Draft>) {
    if (busy()) return;
    draft.update(prev => prev && { ...prev, ...change });
    error.set("");
    notice.set("");
  }
  function member(id: number, change: Partial<Teammate>) {
    const current = draft();
    if (!current) return;
    edit({ teammates: current.teammates.map(row => row.id !== id ? row
      : { ...row, ...change, name: row.locked ? row.name : change.name ?? row.name }) });
  }
  async function check(runtime: Runtime, force = false) {
    if (!force && statuses()[runtime] !== undefined) return;
    if (statuses()[runtime] === null) return;
    const token = revision;
    statuses.update(all => ({ ...all, [runtime]: null }));
    let status: RuntimeStatus;
    try { status = await transport.request<RuntimeStatus>("GET", "/" + runtime); }
    catch { status = { status: "error", models: [], defaultModel: null }; }
    if (revision === token) statuses.update(all => ({ ...all, [runtime]: status }));
  }
  async function write(path: "/settings" | "/settings/keys", body: Config | { name: string; value: string }) {
    if (busy()) return;
    busy.set(true);
    error.set("");
    notice.set("");
    let accepted = false;
    try {
      if (path === "/settings") {
        const current = await getView();
        if (JSON.stringify(current.config) !== JSON.stringify(baseline()?.config)) {
          error.set("Settings changed elsewhere. Revert to load the latest settings before editing.");
          return;
        }
      }
      const result = await transport.request<SaveResponse>("PUT", path, body);
      if (!result.ok) {
        const fields = result.fields ?? [];
        const tasks = fields.some(path => path === "workspacesDir" || path.startsWith("teammates"));
        error.set("Could not save. Check " + (fields.join(", ") || "your settings") + "." +
          (tasks ? " Finish open tasks before changing workspaces or teammates." : ""));
        return;
      }
      accepted = true;
      if (result.restartRequired) restartRequired.set(true);
      const data = await getView();
      batch(() => {
        if (path === "/settings") install(data);
        else keys.set(data.keys);
        notice.set(path === "/settings" ? "Settings saved" : "Vault updated");
        revision++;
        statuses.set({});
      });
    } catch {
      if (accepted) {
        // Never invite another write of a draft whose names have just become immutable.
        if (path === "/settings") { baseline.set(null); draft.set(null); }
        error.set("Saved, but refresh failed. Reload to see the current settings.");
      } else error.set("Could not confirm the save. Check the connection and reload before retrying.");
    } finally { busy.set(false); }
  }
  return {
    tab, baseline, draft, keys, statuses, busy, dirty, notice, error, restartRequired, check, load, edit, member,
    add() {
      const rows = draft()?.teammates ?? [];
      if (rows.length >= 8 || busy()) return;
      const id = nextId++;
      edit({ teammates: [...rows, { id, name: "", runtime: "pi", locked: false }] });
    },
    remove(id: number) {
      const rows = draft()?.teammates ?? [];
      if (rows.length > 1) edit({ teammates: rows.filter(row => row.id !== id) });
    },
    save() {
      const value = draft();
      if (!value || busy() || !dirty()) return;
      const problem = validate(value);
      if (problem) return error.set(problem);
      return write("/settings", toConfig(value));
    },
    saveKey(name: string, value: string) {
      if (!variableName.test(name) || /[\r\n]/.test(value)) return error.set("A key must use a variable name and a single-line value.");
      return write("/settings/keys", { name, value });
    },
  };
}
