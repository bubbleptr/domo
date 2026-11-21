import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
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

/** True only when both the lexical path and its symlink-resolved target stay inside `roots`. */
export function isWithinRoots(roots: readonly string[], targetPath: string): boolean {
  const abs = resolve(targetPath);
  const real = realResolve(abs);
  return roots.some((root) => within(root, abs)) && roots.some((root) => within(root, real));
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

export function hasProtectedCommandPath(roots: readonly string[], command: string, baseDir: string | null): boolean {
  return extractCommandPaths(command, baseDir).some((p) => isProtectedPath(roots, p));
}

const PATH_KEYS = ["path", "file_path", "filePath", "cwd"] as const;
const READ_ONLY_BROWSE_TOOLS = new Set(["read", "grep", "find", "ls"]);

export function protectDirs(dirs: readonly string[], allowReadDirs: readonly string[] = []): Rule {
  const roots = protectedRoots(dirs);
  const allowRoots = allowReadDirs.length ? protectedRoots(allowReadDirs) : [];
  return {
    name: "domo-home",
    match(call, c) {
      const canAllowRead = allowRoots.length > 0 && READ_ONLY_BROWSE_TOOLS.has(call.tool);
      const blocked = (p: string) => isProtectedPath(roots, p) && !(canAllowRead && isWithinRoots(allowRoots, p));
      const args = (call.args ?? {}) as Record<string, unknown>;
      const primary = typeof args.path === "string" ? (expandUserPath(args.path, c.workdir) ?? c.workdir) : c.workdir;
      for (const key of PATH_KEYS) {
        const v = args[key];
        if (typeof v !== "string") continue;
        const p = expandUserPath(v, c.workdir);
        if (p && blocked(p)) return "block";
      }
      if (typeof args.glob === "string") {
        const p = expandUserPath(args.glob, primary);
        if (p && blocked(p)) return "block";
      }
      if (call.tool === "find" && typeof args.pattern === "string") {
        const p = expandUserPath(args.pattern, primary);
        if (p && blocked(p)) return "block";
      }
      if (call.tool === "bash" && typeof args.command === "string") {
        const bashBase = typeof args.cwd === "string" ? (expandUserPath(args.cwd, c.workdir) ?? c.workdir) : c.workdir;
        if (hasProtectedCommandPath(roots, args.command, bashBase)) return "block";
      }
      return null;
    },
  };
}

/** Guards domo's home, domo's own workspace, and Codex's home from kitchen teammates. */
export function protectHome(home: string, workspacesDir: string): Rule {
  return protectDirs([resolve(home), join(resolve(workspacesDir), "domo"), codexHomeOf(workspacesDir)]);
}

/** Guards domo's home and Codex's home from domo's own read-only browsing tools (allowing `workspacesDir/domo` and domo's own `skills`). */
export function protectBrowseHome(home: string, workspacesDir: string): Rule {
  return protectDirs([resolve(home), codexHomeOf(workspacesDir)], [join(resolve(home), "pi", "domo", "skills")]);
}

const FILE_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);
const MUTATING_COMMANDS = new Set(["rm", "rmdir", "mv", "cp", "touch", "mkdir", "tee", "chmod", "chown", "ln", "dd", "install", "truncate"]);
const COMMAND_WRAPPERS = new Set(["env", "command", "nohup", "sudo", "time", "xargs"]);
const SHELL_BINS = new Set(["sh", "bash", "zsh"]);
const URL_TOKEN = /^(?:https?|ssh|git|ftp):\/\//i;
const HARMLESS_DEV = /^\/dev\/(?:null|stdout|stderr|stdin|zero|tty|fd\/\d+)$/;

function isExplicitPathToken(token: string): boolean {
  if (!token || URL_TOKEN.test(token) || HARMLESS_DEV.test(token)) return false;
  return (
    token.startsWith("/") ||
    token === "~" ||
    token.startsWith("~/") ||
    token === "$HOME" ||
    token.startsWith("$HOME/") ||
    token === "${HOME}" ||
    token.startsWith("${HOME}/") ||
    token === ".." ||
    token.startsWith("../") ||
    token.includes("/../") ||
    token.endsWith("/..") ||
    token.startsWith("file://")
  );
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      i++;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|") {
      segments.push(command.slice(start, i));
      if (ch === "|" && command[i + 1] === "|") i++;
      start = i + 1;
      continue;
    }
    if (ch === "&") {
      const prev = command[i - 1] ?? "";
      const next = command[i + 1] ?? "";
      // Preserve redirection operators (`2>&1`, `&> file`) inside the segment.
      if (prev === ">" || prev === "<" || next === ">") continue;
      segments.push(command.slice(start, i));
      if (next === "&") i++;
      start = i + 1;
    }
  }
  segments.push(command.slice(start));
  return segments.map((s) => s.trim()).filter(Boolean);
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        cur += segment[i + 1]!;
        i++;
        inToken = true;
        continue;
      }
      if (ch === quote) {
        quote = null;
        inToken = true;
        continue;
      }
      cur += ch;
      inToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      cur += segment[i + 1]!;
      i++;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = "";
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

function segmentViolatesWriteRoots(segment: string, cwd: string, writeRoots: readonly string[]): { blocked: boolean; nextCwd: string } {
  // Check shell output redirections (`>`, `>>`, `2>`, `&>`, etc.), ignoring fd duplications (`2>&1`) and `/dev/*`.
  for (const m of segment.matchAll(/(?:^|[\s(])(?:\d+|&)?>>?(?![=&\d>-])\s*(?:"([^"]*)"|'([^']*)'|([^\s;|&<>()]+))/g)) {
    const rawTarget = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!rawTarget || rawTarget.startsWith("&") || URL_TOKEN.test(rawTarget) || HARMLESS_DEV.test(rawTarget)) continue;
    const resolved = expandUserPath(rawTarget, cwd);
    if (!resolved || !isWithinRoots(writeRoots, resolved)) return { blocked: true, nextCwd: cwd };
  }

  const tokens = tokenizeSegment(segment);
  let idx = 0;
  // Skip leading `VAR=val` assignments and command wrappers (`env`, `sudo`, etc.).
  while (idx < tokens.length) {
    const t = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      idx++;
      continue;
    }
    const base = basename(t);
    if (COMMAND_WRAPPERS.has(base)) {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) idx++;
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return { blocked: false, nextCwd: cwd };

  const cmd = basename(tokens[idx]!);
  const rest = tokens.slice(idx + 1);

  if (cmd === "cd" && rest[0] && !rest[0].startsWith("-")) {
    const next = expandUserPath(rest[0], cwd);
    return { blocked: false, nextCwd: next ?? cwd };
  }

  if (SHELL_BINS.has(cmd)) {
    for (let i = 0; i < rest.length - 1; i++) {
      if (rest[i] === "-c" || rest[i] === "-lc" || rest[i] === "-fc") {
        if (bashViolatesWorkspace(rest[i + 1]!, cwd, writeRoots)) return { blocked: true, nextCwd: cwd };
      }
    }
  }

  const isMutating =
    MUTATING_COMMANDS.has(cmd) ||
    (cmd === "sed" && rest.some((t) => t === "--in-place" || t.startsWith("--in-place=") || /^-[A-Za-z]*i/.test(t)));
  if (!isMutating) return { blocked: false, nextCwd: cwd };

  const cwdInsideWrite = isWithinRoots(writeRoots, cwd);
  for (const token of rest) {
    if (token.startsWith("-") && !isExplicitPathToken(token)) continue;
    const eq = token.indexOf("=");
    const candidate = eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.slice(0, eq)) ? token.slice(eq + 1) : token;
    if (URL_TOKEN.test(candidate) || HARMLESS_DEV.test(candidate)) continue;
    if (cwdInsideWrite && !isExplicitPathToken(candidate)) continue;
    const resolved = expandUserPath(candidate, cwd);
    if (!resolved || !isWithinRoots(writeRoots, resolved)) return { blocked: true, nextCwd: cwd };
  }
  return { blocked: false, nextCwd: cwd };
}

function bashViolatesWorkspace(command: string, initialCwd: string, writeRoots: readonly string[]): boolean {
  let cwd = initialCwd;
  for (const segment of splitShellSegments(command)) {
    const res = segmentViolatesWriteRoots(segment, cwd, writeRoots);
    if (res.blocked) return true;
    cwd = res.nextCwd;
  }
  return false;
}

/** Confines a teammate's file tools to its workspace (`c.workdir`) and blocks out-of-workspace `bash` writes/cwd. */
export function confineWorkspace(): Rule {
  return {
    name: "workspace-only",
    match(call, c) {
      if (FILE_TOOLS.has(call.tool)) {
        if (c.workdir === null) return "block";
        const wsRoots = protectedRoots([c.workdir]);
        const args = (call.args ?? {}) as Record<string, unknown>;
        const primary = typeof args.path === "string" ? (expandUserPath(args.path, c.workdir) ?? c.workdir) : c.workdir;
        for (const key of PATH_KEYS) {
          const v = args[key];
          if (typeof v !== "string" || v.trim() === "") continue;
          const p = expandUserPath(v, c.workdir);
          if (!p || !isWithinRoots(wsRoots, p)) return "block";
        }
        if (call.tool === "grep" && typeof args.glob === "string" && args.glob.trim() !== "") {
          const p = expandUserPath(args.glob, primary);
          if (!p || !isWithinRoots(wsRoots, p)) return "block";
        }
        if (call.tool === "find" && typeof args.pattern === "string" && args.pattern.trim() !== "") {
          const p = expandUserPath(args.pattern, primary);
          if (!p || !isWithinRoots(wsRoots, p)) return "block";
        }
        return null;
      }
      if (call.tool === "bash") {
        if (c.workdir === null) return "block";
        const wsRoots = protectedRoots([c.workdir]);
        const writeRoots = protectedRoots([c.workdir, tmpdir()]);
        const args = (call.args ?? {}) as Record<string, unknown>;
        let cwd = c.workdir;
        if (typeof args.cwd === "string") {
          const p = expandUserPath(args.cwd, c.workdir);
          if (!p || !isWithinRoots(wsRoots, p)) return "block";
          cwd = p;
        }
        if (typeof args.command === "string" && bashViolatesWorkspace(args.command, cwd, writeRoots)) {
          return "block";
        }
      }
      return null;
    },
  };
}
