import type { AgentRuntime, HarnessRuntime, KernelRuntime } from "@aoa-dev/sdk";
import { deriveTeammates, loadConfig, teammateWorkspaceName, workspacesDirOf, type DomoConfig } from "../config.ts";
import { errorText, type Ctx } from "./context.ts";
import type { DomoBashClassifier } from "./domo-bash.ts";
import type { EditableConfig, SettingsError, SettingsPort, settings } from "./settings.ts";

export type Runtimes = { domo: AgentRuntime; coder: (name: string) => AgentRuntime };
export type Models = { runtimes: Runtimes; classify?: DomoBashClassifier };

/** A runtime that runs whichever one was set last; a run already started keeps the one it began with. */
function swappable(initial: AgentRuntime) {
  let current = initial;
  const runtime: AgentRuntime =
    initial.kind === "harness"
      ? { kind: "harness", run: (input) => (current as HarnessRuntime).run(input) }
      : { kind: "kernel", run: (input) => (current as KernelRuntime).run(input) };
  return {
    runtime,
    fits: (next: AgentRuntime) => next.kind === initial.kind,
    set: (next: AgentRuntime) => void (current = next),
  };
}

/**
 * The models every agent runs, replaceable while domod runs. The agents hold these wrappers, so Settings can point
 * them at new models or keys without stopping a run in flight.
 */
export function liveModels(initial: Models, piNames: string[]) {
  const domo = swappable(initial.runtimes.domo);
  const coder = new Map(piNames.map((name) => [name, swappable(initial.runtimes.coder(name))]));
  let classify = initial.classify;
  return {
    runtimes: {
      domo: domo.runtime,
      coder: (name: string) => {
        const s = coder.get(name);
        if (!s) throw new Error(`No pi runtime for teammate ${name}.`);
        return s.runtime;
      },
    } satisfies Runtimes,
    get classify() {
      return classify;
    },
    /** Switches to `next`; false, changing nothing, when only a restart can take it. */
    take(next: Models): boolean {
      const pairs = [
        [domo, next.runtimes.domo],
        ...[...coder.entries()].map(([name, s]) => [s, next.runtimes.coder(name)] as const),
      ] as const;
      if (!pairs.every(([s, r]) => s.fits(r))) return false;
      for (const [s, r] of pairs) s.set(r);
      if (next.classify !== undefined) classify = next.classify;
      return true;
    },
  };
}

const topology = (c: DomoConfig) =>
  c.teammates.map((t) => ({ name: t.name, runtime: t.runtime, workspace: teammateWorkspaceName(t) }));

const piModels = (c: DomoConfig) => [
  c.models.domo,
  ...(c.models.classifier ? [c.models.classifier] : []),
  ...c.teammates.filter((t) => t.runtime === "pi" && t.model != null).map((t) => t.model!),
];

/** What `config.json` may change while domod runs; any other difference waits for a restart. */
const hot = (c: DomoConfig) => ({
  ...c,
  teammates: topology(c),
  coders: c.teammates.length,
  coderRuntime: null,
  codex: null,
  models: { domo: null, coder: null, classifier: null },
});

/**
 * The settings endpoints of a running domod: each save is applied at once when it can be — models, keys,
 * teammate descriptions, and Codex's model/effort/auth — and otherwise left for a restart, all or nothing.
 */
export function liveSettings(
  ctx: Ctx,
  files: ReturnType<typeof settings>,
  models: ReturnType<typeof liveModels>,
  rebuild?: (c: DomoConfig) => Models,
  /** Called when what Codex runs with may have changed: a save, or its key. */
  onCodex?: () => void,
): SettingsPort {
  /** Models built for `c`, now in use; false when that needs a restart. */
  const swapTo = (c: DomoConfig) => {
    if (!rebuild) return false;
    try {
      return models.take(rebuild(c));
    } catch (err) {
      // The file is written; a restart builds them from it and says what is wrong.
      ctx.log(`settings: could not build the new models (${errorText(err)}); domod needs a restart`);
      return false;
    }
  };

  /**
   * Blocks moving `workspacesDir` or removing/renaming/switching runtime of a teammate with an open task
   * (`queued | active | awaiting_user`).
   */
  const inUse = (c: EditableConfig): SettingsError[] => {
    const openTasks = ctx.ledger.list();
    const openByWorker = new Map<string, number>();
    for (const t of openTasks) {
      if (t.worker) openByWorker.set(t.worker, (openByWorker.get(t.worker) ?? 0) + 1);
    }
    const moved = c.workspacesDir !== undefined && workspacesDirOf(ctx.config.home, c.workspacesDir) !== ctx.config.workspacesDir;
    const ws =
      moved && openTasks.length > 0
        ? [{ path: "workspacesDir", message: `${openTasks.length} open task${openTasks.length === 1 ? "" : "s"} work here; complete or discard them first` }]
        : [];

    const nextTeammates = deriveTeammates({
      ...(Array.isArray(c.teammates) ? { teammates: c.teammates } : {}),
      ...(c.coders !== undefined ? { coders: c.coders } : {}),
      coderRuntime: c.coderRuntime ?? ctx.config.coderRuntime,
      models: { coder: c.models?.coder ?? ctx.config.models.coder },
      codex: c.codex ?? ctx.config.codex,
    });
    const workerErrors: SettingsError[] = [];
    for (const [worker, n] of openByWorker) {
      const was = ctx.config.teammates.find((tm) => tm.name === worker);
      if (!was) continue;
      const nextIdx = nextTeammates.findIndex((tm) => tm.name === worker);
      const plural = n === 1 ? "" : "s";
      if (nextIdx === -1) {
        const path =
          Array.isArray(c.teammates)
            ? "teammates"
            : c.coderRuntime !== undefined && c.coderRuntime !== ctx.config.coderRuntime
              ? "coderRuntime"
              : "coders";
        workerErrors.push({ path, message: `${n} open task${plural} use teammate ${worker}; complete or discard them first` });
      } else if (nextTeammates[nextIdx]!.runtime !== was.runtime) {
        const path = Array.isArray(c.teammates) ? `teammates.${nextIdx}.runtime` : "coderRuntime";
        workerErrors.push({ path, message: `${n} open task${plural} use ${worker}; complete or discard them first` });
      }
    }
    return [...ws, ...workerErrors];
  };

  return {
    view: files.view,

    save(c) {
      const errors = files.save(c, inUse(c));
      if (errors.length) return { errors, restartRequired: false };
      const next = loadConfig(ctx.config.home);
      if (!Bun.deepEquals(hot(next), hot(ctx.config))) return { errors, restartRequired: true };
      const nextPi = piModels(next);
      const curPi = piModels(ctx.config);
      if (!Bun.deepEquals(nextPi, curPi)) {
        // A role naming no variable reads its provider's own from the environment, which only a restart refills.
        const unnamed = nextPi.some((m) => !m.apiKeyEnv);
        if (unnamed || !swapTo(next)) return { errors, restartRequired: true };
      }
      ctx.config.teammates = next.teammates;
      ctx.config.coders = next.coders;
      ctx.config.coderRuntime = next.coderRuntime;
      ctx.config.models = next.models;
      ctx.config.codex = next.codex;
      onCodex?.();
      return { errors, restartRequired: false };
    },

    setKey(name, value) {
      files.setKey(name, value);
      const roles = piModels(ctx.config);
      // Codex reads its key when it next starts an app-server.
      if (ctx.config.codex.auth === "apiKey" && name === ctx.config.codex.apiKeyEnv) {
        onCodex?.();
        if (!roles.some((m) => m.apiKeyEnv === name)) return { restartRequired: false };
      }
      // A role that names no variable reads its provider's own from the environment, which only a restart refills.
      if (roles.some((m) => !m.apiKeyEnv)) return { restartRequired: true };
      if (!roles.some((m) => m.apiKeyEnv === name)) return { restartRequired: false };
      return { restartRequired: !swapTo(ctx.config) };
    },
  };
}
