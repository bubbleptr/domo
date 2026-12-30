import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// This command takes no arguments. Never accept a path from the window, follow a symlink
// into a different directory, or return arbitrary fields from another application's file.
export function legacyPreferences(): Record<string, string> {
  const max = 256 * 1024;
  const prefs: Record<string, string> = {};
  let fd: number | undefined;
  try {
    const path = join(realpathSync(homedir()), "Library", "Application Support", "dev.domo.app", "prefs.json");
    if (realpathSync(path) !== path) return {};
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > max || file.uid !== process.getuid?.()) return {};
    const bytes = Buffer.alloc(file.size);
    if (readSync(fd, bytes) !== bytes.length) return {};
    const src = JSON.parse(bytes.toString());
    if (src.theme === "monochrome" || src.theme === "warmPaper") prefs.theme = "default";
    else if (["default", "aqua", "pixelGlow"].includes(src.theme)) prefs.theme = src.theme;
    if (["list", "board"].includes(src.tasksView)) prefs.tasksView = src.tasksView;
    if (["enter", "commandEnter"].includes(src.sendKey)) prefs.sendKey = src.sendKey;
    if (Array.isArray(src.dismissedTasks)) {
      prefs.dismissedTasks = JSON.stringify(src.dismissedTasks.filter((id: unknown) =>
        typeof id === "string" && /^task:[0-9a-f]{8}$/.test(id)));
    }
    if (typeof src.sidebar?.open === "boolean" && Number.isFinite(src.sidebar.width)) {
      const { open, width } = src.sidebar;
      prefs.sidebar = JSON.stringify({ open, width: Math.min(320, Math.max(160, width)) });
    }
    if (typeof src.summon?.enabled === "boolean") {
      const { enabled, shortcut } = src.summon;
      if (shortcut === null || (typeof shortcut === "string" &&
          /^(?:f(?:[1-9]|1[0-9]|2[0-4])|(?:(?:ctrl|shift|alt|super)\+){1,4}[a-z0-9]{1,14})$/.test(shortcut))) {
        prefs.summon = JSON.stringify({ enabled, shortcut });
      }
    }
    return prefs;
  } catch {
    // Missing, unreadable or malformed Rune prefs simply leave NSH's defaults in place.
    return {};
  } finally {
    if (fd != null) closeSync(fd);
  }
}
