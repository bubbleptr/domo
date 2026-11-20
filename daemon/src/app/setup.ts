import type { CodexStatus } from "../codex/status.ts";
import type { Served } from "../transport/server.ts";
import { settings } from "./settings.ts";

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
): Served {
  const files = settings(home, keysAtStart);
  const refuse = (): never => {
    throw new Error(`${reason}. Choose the models on the Agents page; domod restarts with them.`);
  };
  return {
    state: () => ({ feed: [], tasks: [], typing: "", setupRequired: reason }),
    history: () => ({ feed: [], more: false }),
    subscribe: () => () => {},
    desktop: { attach: () => () => {} },
    send: refuse,
    upload: refuse,
    attachment: () => null,
    decide: async () => refuse(),
    discardTask: async () => refuse(),
    continueTask: async () => refuse(),
    cancelSchedule: async () => refuse(),
    settings: {
      view: files.view,
      save: (c) => {
        const errors = files.save(c);
        codex.invalidate();
        return { errors, restartRequired: true };
      },
      setKey: (name, value) => (files.setKey(name, value), codex.invalidate(), { restartRequired: true }),
    },
    codex: () => codex.get(),
  };
}
