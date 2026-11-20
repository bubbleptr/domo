import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Rule } from "@aoa-dev/sdk";
import { codexHomeOf, within } from "../config.ts";

/** Resolves `p` through any existing symlinked ancestors, even when the leaf does not exist yet. */
export function realResolve(p: string): string {
  const abs = resolve(p);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/** Canonicalized directory list covering both lexical paths and symlink targets (e.g. macOS `/var` -> `/private/var`). */
export function protectedRoots(dirs: readonly string[]): string[] {
  return [...new Set(dirs.flatMap((d) => [resolve(d), realResolve(d)]))];
}

export function isProtectedPath(roots: readonly string[], targetPath: string): boolean {
  const abs = resolve(targetPath);
  const real = realResolve(abs);
  return roots.some((root) => within(root, abs) || within(root, real));
}

export function expandUserPath(raw: string, baseDir: string | null): string | null {
  let s = raw.trim();
  if (!s) return null;
  if (s.startsWith("@")) s = s.slice(1);
  if (s.startsWith("file://")) {
    try {
      s = fileURLToPath(s);
    } catch {
      return null;
    }
  }
  const home = homedir();
  if (s === "~" || s === "$HOME" || s === "${HOME}") s = home;
  else s = s.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home);
  if (isAbsolute(s)) return resolve(s);
  return baseDir ? resolve(baseDir, s) : null;
}

function extractCommandPaths(command: string, baseDir: string | null): string[] {
  const out: string[] = [];
  for (const token of command.split(/[\s'"`;|&<>(){}=:,]+/)) {
    if (!token) continue;
    const p = expandUserPath(token, baseDir);
    if (p) out.push(p);
  }
  for (const m of command.matchAll(/(?:file:\/\/[^\s'"`;|&<>()]+|(?:~|\$HOME|\$\{HOME\})?(?:\/[^\s'"`;|&<>()]*))/g)) {
    const p = expandUserPath(m[0], baseDir);
    if (p) out.push(p);
  }
  return out;
}

const PATH_KEYS = ["path", "file_path", "filePath", "cwd"] as const;

export function protectDirs(dirs: readonly string[]): Rule {
  const roots = protectedRoots(dirs);
  return {
    name: "domo-home",
    match(call, c) {
      const args = (call.args ?? {}) as Record<string, unknown>;
      const primary = typeof args.path === "string" ? (expandUserPath(args.path, c.workdir) ?? c.workdir) : c.workdir;
      for (const key of PATH_KEYS) {
        const v = args[key];
        if (typeof v !== "string") continue;
        const p = expandUserPath(v, c.workdir);
        if (p && isProtectedPath(roots, p)) return "block";
      }
      if (typeof args.glob === "string") {
        const p = expandUserPath(args.glob, primary);
        if (p && isProtectedPath(roots, p)) return "block";
      }
      if (call.tool === "find" && typeof args.pattern === "string") {
        const p = expandUserPath(args.pattern, primary);
        if (p && isProtectedPath(roots, p)) return "block";
      }
      if (call.tool === "bash" && typeof args.command === "string") {
        if (extractCommandPaths(args.command, c.workdir).some((p) => isProtectedPath(roots, p))) return "block";
      }
      return null;
    },
  };
}

/** Guards domo's home, domo's own workspace, and Codex's home from kitchen teammates. */
export function protectHome(home: string, workspacesDir: string): Rule {
  return protectDirs([resolve(home), join(resolve(workspacesDir), "domo"), codexHomeOf(workspacesDir)]);
}

/** Guards domo's home and Codex's home from domo's own read-only browsing tools (allowing `workspacesDir/domo`). */
export function protectBrowseHome(home: string, workspacesDir: string): Rule {
  return protectDirs([resolve(home), codexHomeOf(workspacesDir)]);
}
