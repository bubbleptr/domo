import type { Served } from "../transport/server.ts";
import { settings } from "./settings.ts";

/**
 * domod before it has models: an empty, quiet stream so the app connects, and the settings endpoints so the user can
 * fill them in. Everything that needs an agent refuses; the app restarts domod after saving, and it comes up whole.
 */
export function setupDomod(home: string, reason: string, keysAtStart: ReadonlySet<string> = new Set()): Served {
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
    answer: async () => refuse(),
    act: async () => refuse(),
    settings: {
      view: files.view,
      save: (c) => ({ errors: files.save(c), restartRequired: true }),
      setKey: (name, value) => (files.setKey(name, value), { restartRequired: true }),
    },
  };
}
