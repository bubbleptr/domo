import type { AgentRuntime, HarnessRuntime, KernelRuntime, PolicyConfig } from "@aoa-dev/sdk";
import { resolve } from "node:path";
import { loadConfig, workspacesDirOf, type DomoConfig } from "../config.ts";
import { errorText, type Ctx } from "./context.ts";
import type { SettingsError, SettingsPort, settings } from "./settings.ts";

export type Runtimes = { domo: AgentRuntime; coder: (i: number) => AgentRuntime; verifier: AgentRuntime };
export type Models = { runtimes: Runtimes; classify?: PolicyConfig["classify"] };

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
 * them at new models or keys without stopping a run in flight. Whether there is a classifier at all is fixed at
 * start, because it is part of each agent's policy.
 */
export function liveModels(initial: Models, coders: number) {
  const domo = swappable(initial.runtimes.domo);
  const verifier = swappable(initial.runtimes.verifier);
  const coder = Array.from({ length: coders }, (_, i) => swappable(initial.runtimes.coder(i + 1)));
  let classify = initial.classify;
  return {
    runtimes: { domo: domo.runtime, coder: (i: number) => coder[i - 1]!.runtime, verifier: verifier.runtime } satisfies Runtimes,
    classify: initial.classify ? ((call, ctx) => classify!(call, ctx)) satisfies PolicyConfig["classify"] : undefined,
    /** Switches to `next`; false, changing nothing, when only a restart can take it. */
    take(next: Models): boolean {
      const pairs = [
        [domo, next.runtimes.domo],
        [verifier, next.runtimes.verifier],
        ...coder.map((c, i) => [c, next.runtimes.coder(i + 1)] as const),
      ] as const;
      if (!pairs.every(([s, r]) => s.fits(r)) || !next.classify !== !initial.classify) return false;
      for (const [s, r] of pairs) s.set(r);
      classify = next.classify;
      return true;
    },
  };
}

/** What `config.json` may change while domod runs; any other difference waits for a restart. */
const hot = (c: DomoConfig) => ({ ...c, repos: null, coderRuntime: null, codex: null, models: { ...c.models, domo: null, coder: null, verifier: null, classifier: !!c.models.classifier } });

/**
 * The settings endpoints of a running domod: each save is applied at once when it can be — repos and their checks,
 * models, keys, the coder runtime and Codex's settings — and otherwise left for a restart, all or nothing, so what runs never half-matches the file.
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
   * A repo whose open tasks, or closed ones still waiting to remove their worktree, would lose their checkout or base;
   * and a workspaces directory that would leave any such task's worktree behind.
   */
  const inUse = (c: { repos: DomoConfig["repos"]; workspacesDir?: string | undefined }): SettingsError[] => {
    const next = loadedRepos(c);
    const open = new Map<string, number>();
    for (const t of ctx.ledger.list({ includeClosed: true })) {
      if (t.closePending || !["merged", "closed", "dead"].includes(t.status)) open.set(t.repo, (open.get(t.repo) ?? 0) + 1);
    }
    const total = [...open.values()].reduce((a, b) => a + b, 0);
    const moved = c.workspacesDir !== undefined && workspacesDirOf(ctx.config.home, c.workspacesDir) !== ctx.config.workspacesDir;
    const ws = moved && total ? [{ path: "workspacesDir", message: `${total} open task${total === 1 ? "" : "s"} work here; merge or discard them first, and let their runs end` }] : [];
    return [...ws, ...[...open]
      .filter(([name]) => {
        const was = ctx.config.repos[name];
        const now = next[name];
        return was && (!now || now.path !== was.path || now.base !== was.base);
      })
      .map(([name, n]) => ({ path: `repos.${name}`, message: `${n} open task${n === 1 ? "" : "s"} use this repo; merge or discard them first, and let their runs end` }))];
  };

  return {
    view: files.view,

    save(c) {
      const errors = files.save(c, inUse(c));
      if (errors.length) return { errors, restartRequired: false };
      const next = loadConfig(ctx.config.home);
      if (!Bun.deepEquals(hot(next), hot(ctx.config))) return { errors, restartRequired: true };
      if (!Bun.deepEquals(next.models, ctx.config.models)) {
        // A role naming no variable reads its provider's own from the environment, which only a restart refills.
        const unnamed = Object.values(next.models).some((m) => m != null && !m.apiKeyEnv);
        if (unnamed || !swapTo(next)) return { errors, restartRequired: true };
      }
      ctx.config.models = next.models;
      ctx.config.repos = next.repos;
      ctx.config.coderRuntime = next.coderRuntime;
      ctx.config.codex = next.codex;
      onCodex?.();
      return { errors, restartRequired: false };
    },

    setKey(name, value) {
      files.setKey(name, value);
      if (name === ctx.config.telegram?.tokenEnv) return { restartRequired: true };
      const roles = Object.values(ctx.config.models).filter((m) => m != null);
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

/** The repos of `c` as `loadConfig` would read them (`base` and `delivery` defaulted), to compare against the running ones. */
const loadedRepos = (c: { repos: DomoConfig["repos"] }): DomoConfig["repos"] =>
  Object.fromEntries(
    Object.entries(c.repos ?? {}).map(([n, r]) => [
      n,
      { ...r, path: typeof r?.path === "string" ? resolve(r.path) : r?.path, base: r?.base ?? "main", delivery: r?.delivery ?? "local" },
    ]),
  );
