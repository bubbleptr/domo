import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

interface DirectoryConfig {
  workspacesDir?: string;
  teammates?: { name: string; workspace?: string }[];
}

// The UI names a teammate. Only a saved, single-segment workspace is opened.
// Never accept an arbitrary path or an executable from the window.
export async function workspaceFolder(config: DirectoryConfig, name: string, home: string) {
  const member = config.teammates?.find(entry => entry.name === name);
  const segment = member?.workspace || member?.name;
  const base = config.workspacesDir?.replace(/^~(?=\/|$)/, homedir()) || resolve(home) + "-workspaces";
  if (!isAbsolute(base) || !segment || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(segment) ||
    segment.toLowerCase() === "domo") throw Error("Invalid workspace");
  const folder = join(await realpath(base), "agents", segment);
  if (await realpath(folder) !== folder || !(await lstat(folder)).isDirectory()) throw Error("Unavailable workspace");
  return folder;
}

export async function openLocation(home: string, target: "log" | "workspace", name?: string) {
  let location: string;
  if (target === "log") {
    location = join(home, "domod.log");
    const info = await lstat(location);
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o111)) throw Error("Unavailable log");
  } else {
    if (!name) throw Error("Missing teammate");
    const res = await fetch("http://domod/settings", { unix: join(home, "domo.sock"), redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw Error("Cannot load settings");
    const view = await res.json() as { config: DirectoryConfig };
    location = await workspaceFolder(view.config, name, home);
  }
  const program = process.platform === "darwin" ? "/usr/bin/open" : "/usr/bin/xdg-open";
  const child = Bun.spawn([program, location], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  if (await child.exited) throw Error("Open failed");
}
