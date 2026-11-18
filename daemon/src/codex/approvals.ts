import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve } from "node:path";

/**
 * A codex approval request as the kernel sees it. The kernel matches a granted call by tool and deep-equal args, so
 * these hold only what decides the call, never the per-attempt ids or the model's wording, and a verbatim re-issue
 * gives the same value.
 */
export type CanonicalCall = { tool: string; args: Record<string, unknown> };

/** `value` with object keys sorted, null and undefined fields dropped, and arrays in a fixed order. */
export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .map(canonical)
      .map((v) => [JSON.stringify(v), v] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, v]) => v);
  }
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== null && v !== undefined) out[key] = canonical(v);
  }
  return out;
}

const same = (a: string, b: string) => resolve(a) === resolve(b);

/** POSIX shell words of `text`, or null when it holds anything but plain words, quotes and escapes. */
function shellWords(text: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  for (let i = 0; i < text.length; ) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
      i++;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return null;
      word = (word ?? "") + text.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      word ??= "";
      for (i++; text[i] !== '"'; ) {
        if (i >= text.length || text[i] === "$" || text[i] === "`") return null;
        if (text[i] === "\\" && '"\\$`'.includes(text[i + 1] ?? "")) i++;
        word += text[i++];
      }
      i++;
    } else if (c === "\\") {
      if (i + 1 >= text.length) return null;
      word = (word ?? "") + text[i + 1];
      i += 2;
    } else if (/[;&|<>()$`]/.test(c)) {
      return null;
    } else {
      word = (word ?? "") + c;
      i++;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

/**
 * The command as the model wrote it: codex runs it as `<shell> -lc '<command>'`. Only that exact shape is taken off,
 * so the model sees its own command when asked to repeat it, and a repeat wraps the same way.
 */
export function unwrapShell(command: string): string {
  const words = shellWords(command.trim());
  if (words?.length === 3 && ["sh", "bash", "zsh"].includes(basename(words[0]!)) && ["-c", "-lc"].includes(words[1]!)) return words[2]!.trim();
  return command.trim();
}

/** A shell command codex wants to run outside the sandbox. */
export function commandCall(p: { command: string; cwd?: string | null; additionalPermissions?: unknown }, workdir: string): CanonicalCall {
  const permissions = p.additionalPermissions == null ? null : canonical(p.additionalPermissions);
  return {
    tool: "bash",
    args: {
      command: unwrapShell(p.command),
      ...(p.cwd && !same(p.cwd, workdir) ? { cwd: resolve(p.cwd) } : {}),
      ...(permissions !== null ? { permissions } : {}),
    },
  };
}

/** A patch codex wants to apply: its files, and a hash of what it writes to them. */
export function patchCall(changes: { path: string; diff: string }[], workdir: string): CanonicalCall {
  const files = changes.map((c) => ({ path: resolve(workdir, c.path), diff: c.diff })).sort((a, b) => (a.path < b.path ? -1 : 1));
  const sha256 = createHash("sha256").update(JSON.stringify(files.map((f) => [f.path, f.diff]))).digest("hex");
  return { tool: "patch", args: { paths: files.map((f) => f.path), sha256 } };
}

/** Extra permissions codex wants for the rest of the turn. */
export function permissionsCall(permissions: unknown): CanonicalCall {
  return { tool: "permissions", args: { permissions: canonical(permissions) } };
}

/** Every absolute, `~` or `$HOME` path named in free text, such as a shell command. */
function namedPaths(text: string): string[] {
  const home = homedir();
  return [...text.matchAll(/(?:~|\$HOME|\$\{HOME\})?\/[^\s'"`;|&<>(){}]*/g)].map((m) => m[0].replace(/^(~|\$HOME|\$\{HOME\})/, home));
}

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (typeof value === "object" && value !== null) for (const v of Object.values(value)) strings(v, out);
  return out;
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Whether a request touches a denied path: its cwd, or any path named anywhere in `values` (command text, requested
 * permissions, file paths, which must already be absolute). Such a request is refused without asking the user.
 * The sandbox's deny entries are the real boundary; this keeps an escalation from ever lifting them.
 */
export function denyGuard(denyPaths: string[]): (cwd: string, ...values: unknown[]) => boolean {
  const roots = [...new Set(denyPaths.flatMap((p) => [resolve(p), realOrSelf(resolve(p))]))];
  const inside = (p: string) =>
    roots.some((root) => {
      const rel = relative(root, p);
      return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
    });
  return (cwd, ...values) => {
    const paths = [cwd, ...strings(values).flatMap(namedPaths)].map((p) => resolve(cwd, p));
    return paths.some((p) => inside(p) || inside(realOrSelf(p)));
  };
}
