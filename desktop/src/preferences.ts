import { keymap, platform, Storage } from "nsh";
import type { Transport } from "./transport";

const keys = ["theme", "sendKey", "tasksView", "dismissedTasks", "sidebar", "summon"] as const;
export type Preferences = Partial<Record<typeof keys[number], string>>;

export async function loadPreferences(legacy?: Transport["legacyPreferences"]): Promise<Preferences> {
  const saved: Preferences = {};
  await Promise.all(keys.map(async key => {
    const value = await Storage.getItem(key);
    if (value != null) saved[key] = value;
  }));
  if (platform.os !== "macos" || !legacy || await Storage.getItem("runeImported")) return saved;
  try {
    const imported = await legacy();
    for (const key of keys) {
      if (saved[key] != null || typeof imported[key] !== "string") continue;
      // A change made while the helper was starting also takes priority.
      const current = await Storage.getItem(key);
      if (current == null) await Storage.setItem(key, imported[key]);
      saved[key] = current ?? imported[key];
    }
    await Storage.setItem("runeImported", "1");
  } catch {
    // Retry next launch if the helper or storage was unavailable.
  }
  return saved;
}

export function decoded(value: string | undefined) {
  try { return value && JSON.parse(value); }
  catch { return undefined; }
}

export const defaultSummon = { enabled: true, shortcut: "ctrl+alt+cmd+d" };

const runeKeys: Record<string, string> = {
  minus: "-", equal: "=", comma: ",", period: ".", slash: "/", semicolon: ";", quote: "'",
  bracketleft: "[", bracketright: "]", backslash: "\\", backquote: "`",
};

export function readSummon(value?: string) {
  const saved = decoded(value);
  if (typeof saved?.enabled !== "boolean") return defaultSummon;
  if (saved.shortcut === null) return { enabled: saved.enabled, shortcut: "" };
  try {
    const parts: string[] = saved.shortcut.toLowerCase().replace(/\bsuper\+/g, "cmd+").split("+");
    const key = parts.pop() ?? "";
    const shortcut = [...parts, runeKeys[key] ?? key].join("+");
    keymap.label(shortcut);
    return { enabled: saved.enabled, shortcut };
  } catch {
    return { ...defaultSummon, enabled: saved.enabled };
  }
}

export function validShortcut(chord: string) {
  return !chord || /^(?:f(?:[1-9]|1[0-9]|2[0-4]))$/.test(chord) || /(?:^|\+)(?:cmd|ctrl|alt|super)\+/.test(chord);
}
