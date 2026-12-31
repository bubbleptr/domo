import type { CodexStatus } from "../codex/status.ts";
import type { PiStatus } from "../harnesses/pi/status.ts";
import type { Served } from "../transport/server.ts";
import { settings } from "./settings.ts";

/** `GET /pi` from a domod that was given no way to reach local `pi`. */
export const PI_UNAVAILABLE: PiStatus = { status: "error", detail: "this domod runs no Pi", models: [], defaultModel: null };

/** `GET /codex` from a domod that was given no way to reach Codex. */
export const CODEX_UNAVAILABLE: CodexStatus = { status: "error", detail: "this domod runs no Codex", models: [], defaultModel: null };

/**
 * domod before it has models: an empty, quiet stream so the app connects, and the settings endpoints so the user can
 * fill them in. Everything that needs an agent refuses; the app restarts domod after saving, and it comes up whole.
 */
export function setupDomod(
  home: string,
  reason: string,
  keysAtStart: ReadonlySet<string> = new Set(),
  codex: { get(): Promise<CodexStatus>; invalidate(): void } = { get: async () => CODEX_UNAVAILABLE, invalidate: () => {} },
  pi: { get(): Promise<PiStatus>; invalidate(): void } = { get: async () => PI_UNAVAILABLE, invalidate: () => {} },
): Served {
  const files = settings(home, keysAtStart);
  const refuse = (): never => {
    throw new Error(`${reason}. Choose the models on the Agents page; domod restarts with them.`);
  };
  return {
    prepareRestart: () => true, // Setup has no agents or shell jobs.
    state: () => ({ feed: [], tasks: [], typing: "", setupRequired: reason }),
    history: () => ({ feed: [], more: false }),
    taskView: () => null,
    subscribe: () => () => {},
    desktop: { attach: () => () => {} },
    send: refuse,
    upload: refuse,
    attachment: () => null,
    decide: async () => refuse(),
    answer: async () => refuse(),
    inspectTasks: refuse,
    dispatchTask: async () => refuse(),
    appendTask: async () => refuse(),
    completeTask: async () => refuse(),
    discardTask: async () => refuse(),
    continueTask: async () => refuse(),
    cancelSchedule: async () => refuse(),
    projects: { list: refuse, detail: refuse, save: refuse, assign: refuse, requireExists: refuse },
    settings: {
      view: files.view,
      save: (c) => {
        const errors = files.save(c);
        codex.invalidate();
        pi.invalidate();
        return { errors, restartRequired: true };
      },
      setKey: (name, value) => (files.setKey(name, value), codex.invalidate(), pi.invalidate(), { restartRequired: true }),
    },
    pi: () => pi.get(),
    codex: () => codex.get(),
  };
}
