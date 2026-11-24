import type { AgentRuntime, HarnessRuntime, KernelRuntime } from "@aoa-dev/sdk";
import { deriveTeammates, loadConfig, teammateWorkspaceName, workspacesDirOf, type DomoConfig } from "../config.ts";
import { errorText, type Ctx } from "./context.ts";
import type { DomoBashClassifier } from "./domo-bash.ts";
import type { EditableConfig, SettingsError, SettingsPort, settings } from "./settings.ts";

export type Runtimes = { domo: AgentRuntime };
export type Models = { runtimes: Runtimes; classify?: DomoBashClassifier };

/** A runtime wrapper delegating to the latest swapped implementation while in-flight runs keep their original. */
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
 * Live-swappable front-of-house models (`domo` and its bash safety classifier), replaceable when Settings saves a
 * new model or key without interrupting an active run. Kitchen harnesses (`pi` and `codex`) read `ctx.config` live.
 */
export function liveModels(initial: Models) {
  const domo = swappable(initial.runtimes.domo);
  let classify = initial.classify;
  return {
    runtimes: {
      domo: domo.runtime,
    } satisfies Runtimes,
    get classify() {
      return classify;
    },
    /** Switches to `next`; false when a runtime kind change requires a daemon restart. */
    take(next: Models): boolean {
      if (!domo.fits(next.runtimes.domo)) return false;
      domo.set(next.runtimes.domo);
      if (next.classify !== undefined) classify = next.classify;
      return true;
    },
  };
}

const topology = (c: DomoConfig) =>
  c.teammates.map((t) => ({ name: t.name, runtime: t.runtime, workspace: teammateWorkspaceName(t) }));

const frontModels = (c: DomoConfig) => [
  c.models.domo,
  ...(c.models.classifier ? [c.models.classifier] : []),
];

/** What `config.json` may change while domod runs; any other difference waits for a restart. */
const hot = (c: DomoConfig) => ({
  ...c,
  teammates: topology(c),
  coders: c.teammates.length,
  coderRuntime: null,
  pi: null,
  codex: null,
  experimental: null,
  models: { domo: null, coder: null, classifier: null },
});

/**
 * The settings endpoints of a running domod: each save applies front-of-house models/keys, teammate descriptions,
 * and kitchen Pi/Codex settings when possible, and otherwise reports that a restart is required.
 */
export function liveSettings(
  ctx: Ctx,
  files: ReturnType<typeof settings>,
  models: ReturnType<typeof liveModels>,
  rebuild?: (c: DomoConfig) => Models,
  /** Called when kitchen harness settings or credentials may have changed (`pi` or `codex`). */
  onHarnesses?: () => void,
): SettingsPort {
  const swapTo = (c: DomoConfig) => {
    if (!rebuild) return false;
    try {
      return models.take(rebuild(c));
    } catch (err) {
      ctx.log(`settings: could not build the new models (${errorText(err)}); domod needs a restart`);
      return false;
    }
  };

  /**
   * Blocks moving `workspacesDir` or removing/renaming/switching runtime of a teammate with an open task
   * (`queued | active | awaiting_user | in_review`).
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
      const nextFront = frontModels(next);
      const curFront = frontModels(ctx.config);
      if (!Bun.deepEquals(nextFront, curFront)) {
        const unnamed = nextFront.some((m) => !m.apiKeyEnv);
        if (unnamed || !swapTo(next)) return { errors, restartRequired: true };
      }
      ctx.config.teammates = next.teammates;
      ctx.config.coders = next.coders;
      ctx.config.coderRuntime = next.coderRuntime;
      ctx.config.models = next.models;
      ctx.config.pi = next.pi;
      ctx.config.codex = next.codex;
      ctx.config.experimental = next.experimental;
      onHarnesses?.();
      return { errors, restartRequired: false };
    },

    setKey(name, value) {
      files.setKey(name, value);
      const roles = frontModels(ctx.config);
      if (ctx.config.codex.auth === "apiKey" && name === ctx.config.codex.apiKeyEnv) {
        onHarnesses?.();
        if (!roles.some((m) => m.apiKeyEnv === name)) return { restartRequired: false };
      }
      if (roles.some((m) => !m.apiKeyEnv)) return { restartRequired: true };
      if (!roles.some((m) => m.apiKeyEnv === name)) return { restartRequired: false };
      return { restartRequired: !swapTo(ctx.config) };
    },
  };
}
