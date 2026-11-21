import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const BRIDGE_PREFIX = "__domo_bridge__:";
const PATH_KEYS = ["path", "file_path", "filePath", "cwd"];
const WRITE_TOOLS = new Set(["write", "edit"]);
const FILE_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);
const MUTATING_COMMANDS = new Set([
  "rm",
  "rmdir",
  "mv",
  "cp",
  "touch",
  "mkdir",
  "tee",
  "chmod",
  "chown",
  "ln",
  "dd",
  "install",
  "truncate",
]);
const COMMAND_WRAPPERS = new Set(["env", "command", "nohup", "sudo", "time", "xargs"]);
const SHELL_BINS = new Set(["sh", "bash", "zsh"]);
const URL_TOKEN = /^(?:https?|ssh|git|ftp):\/\//i;
const HARMLESS_DEV = /^\/dev\/(?:null|stdout|stderr|stdin|zero|tty|fd\/\d+)$/;

function within(dir, target) {
  const rel = relative(dir, target);
  return rel === "" || !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

function realResolve(p) {
  const abs = resolve(p);
  const tail = [];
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

function expandedRoots(dirs) {
  return [...new Set(dirs.filter(Boolean).flatMap((d) => [resolve(d), realResolve(d)]))];
}

function isProtectedPath(roots, target) {
  const abs = resolve(target);
  const real = realResolve(abs);
  return roots.some((root) => within(root, abs) || within(root, real));
}

function isWithinRoots(roots, target) {
  const abs = resolve(target);
  const real = realResolve(abs);
  return roots.some((root) => within(root, abs)) && roots.some((root) => within(root, real));
}

function expandUserPath(raw, baseDir) {
  let s = String(raw || "").trim();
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

function extractCommandPaths(command, baseDir) {
  const out = [];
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

function isExplicitPathToken(token) {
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

function splitShellSegments(command) {
  const segments = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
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
      if (prev === ">" || prev === "<" || next === ">") continue;
      segments.push(command.slice(start, i));
      if (next === "&") i++;
      start = i + 1;
    }
  }
  segments.push(command.slice(start));
  return segments.map((s) => s.trim()).filter(Boolean);
}

function tokenizeSegment(segment) {
  const tokens = [];
  let cur = "";
  let inToken = false;
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        cur += segment[i + 1];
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
      cur += segment[i + 1];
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

function segmentViolatesWriteRoots(segment, cwd, writeRoots) {
  for (const m of segment.matchAll(/(?:^|[\s(])(?:\d+|&)?>>?(?![=&\d>-])\s*(?:"([^"]*)"|'([^']*)'|([^\s;|&<>()]+))/g)) {
    const rawTarget = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!rawTarget || rawTarget.startsWith("&") || URL_TOKEN.test(rawTarget) || HARMLESS_DEV.test(rawTarget)) continue;
    const resolved = expandUserPath(rawTarget, cwd);
    if (!resolved || !isWithinRoots(writeRoots, resolved)) return { blocked: true, nextCwd: cwd };
  }

  const tokens = tokenizeSegment(segment);
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      idx++;
      continue;
    }
    const base = basename(t);
    if (COMMAND_WRAPPERS.has(base)) {
      idx++;
      while (idx < tokens.length && tokens[idx].startsWith("-")) idx++;
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return { blocked: false, nextCwd: cwd };

  const cmd = basename(tokens[idx]);
  const rest = tokens.slice(idx + 1);

  if (cmd === "cd" && rest[0] && !rest[0].startsWith("-")) {
    const next = expandUserPath(rest[0], cwd);
    return { blocked: false, nextCwd: next ?? cwd };
  }

  if (SHELL_BINS.has(cmd)) {
    for (let i = 0; i < rest.length - 1; i++) {
      if (rest[i] === "-c" || rest[i] === "-lc" || rest[i] === "-fc") {
        if (bashViolatesWorkspace(rest[i + 1], cwd, writeRoots)) return { blocked: true, nextCwd: cwd };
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

function bashViolatesWorkspace(command, initialCwd, writeRoots) {
  let cwd = initialCwd;
  for (const segment of splitShellSegments(command)) {
    const res = segmentViolatesWriteRoots(segment, cwd, writeRoots);
    if (res.blocked) return true;
    cwd = res.nextCwd;
  }
  return false;
}

function collectStrings(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) collectStrings(v, out);
  return out;
}

function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(String(raw || "[]"));
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export default function domoBridgeExtension(pi) {
  pi.registerFlag("domo-bridge-nonce", {
    description: "Nonce authenticating RPC bridge requests from Domo domain tools.",
    type: "string",
    default: "",
  });
  pi.registerFlag("domo-workspace", {
    description: "Teammate persistent workspace root for write confinement.",
    type: "string",
    default: "",
  });
  pi.registerFlag("domo-deny-dirs", {
    description: "JSON array of protected paths blocked from all tool access.",
    type: "string",
    default: "[]",
  });

  async function invokeDomoTool(ctx, tool, toolCallId, args, signal) {
    const nonce = String(pi.getFlag("domo-bridge-nonce") || "");
    if (!nonce) throw new Error("Domo bridge nonce is not configured.");
    // Encapsulate the domain tool invocation over Pi's RPC UI input channel keyed by startup nonce.
    const raw = await ctx.ui.input(
      `${BRIDGE_PREFIX}${nonce}`,
      JSON.stringify({ tool, callId: toolCallId, args }),
      signal ? { signal } : undefined,
    );
    if (raw === undefined) throw new Error("Domo bridge call was cancelled.");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Invalid response from Domo bridge.");
    }
    if (parsed.status === "error") throw new Error(parsed.error || "Tool failed.");
    return { content: [{ type: "text", text: String(parsed.text ?? "") }], details: undefined };
  }

  pi.registerTool({
    name: "submit_for_review",
    label: "Submit For Review",
    description:
      "Submit your current work for the user to review and align on (in_review). Provide a concise summary of what you built or found, " +
      "plus any output files or PNG screenshots in artifacts so Domo can surface them inline. The user decides when the task is complete.",
    promptSnippet: "Submit the current work and output artifacts for user review.",
    parameters: {
      type: "object",
      properties: {
        summary: { type: "string", description: "What you completed and how you verified it." },
        artifacts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path: { type: "string", description: "Path to an output file or PNG screenshot (relative to workspace, ~/, or absolute)." },
              label: { type: "string", description: "Optional short label for the artifact." },
            },
            required: ["path"],
            additionalProperties: false,
          },
          description: "Output files or PNG screenshots to snapshot and attach to the review report.",
        },
      },
      required: ["summary"],
      additionalProperties: false,
    },
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      return invokeDomoTool(ctx, "submit_for_review", toolCallId, params, signal);
    },
  });

  pi.registerTool({
    name: "ask_user",
    label: "Ask User",
    description:
      "Ask the user a question and stop until they answer. Use it only when you cannot go on without " +
      "their decision or knowledge. Their reply comes back as this call's result in a later run.",
    promptSnippet: "Ask the user a blocking question and pause until they reply.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question, self-contained: the user may read it hours later." },
      },
      required: ["question"],
      additionalProperties: false,
    },
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      return invokeDomoTool(ctx, "ask_user", toolCallId, params, signal);
    },
  });

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === "submit_for_review" || event.toolName === "ask_user") return;

    const workspace = String(pi.getFlag("domo-workspace") || ctx.cwd || "");
    const denyDirs = parseJsonArray(pi.getFlag("domo-deny-dirs"));
    const piAuthFile = join(homedir(), ".pi", "agent", "auth.json");
    const denyRoots = expandedRoots([...denyDirs, piAuthFile]);
    const input = event.input && typeof event.input === "object" ? event.input : {};
    const baseDir = workspace || ctx.cwd;

    const primary =
      typeof input.path === "string"
        ? (expandUserPath(input.path, baseDir) ?? baseDir)
        : typeof input.file_path === "string"
          ? (expandUserPath(input.file_path, baseDir) ?? baseDir)
          : typeof input.filePath === "string"
            ? (expandUserPath(input.filePath, baseDir) ?? baseDir)
            : baseDir;

    for (const key of PATH_KEYS) {
      const val = input[key];
      if (typeof val !== "string") continue;
      const p = expandUserPath(val, baseDir);
      if (p && isProtectedPath(denyRoots, p)) {
        return { block: true, reason: "Access to protected Domo or credential path is blocked." };
      }
    }

    if (typeof input.glob === "string") {
      const p = expandUserPath(input.glob, primary);
      if (p && isProtectedPath(denyRoots, p)) {
        return { block: true, reason: "Access to protected Domo or credential path is blocked." };
      }
    }
    if (event.toolName === "find" && typeof input.pattern === "string") {
      const p = expandUserPath(input.pattern, primary);
      if (p && isProtectedPath(denyRoots, p)) {
        return { block: true, reason: "Access to protected Domo or credential path is blocked." };
      }
    }

    if (event.toolName === "bash" || event.toolName === "powershell") {
      const bashBase = typeof input.cwd === "string" ? (expandUserPath(input.cwd, baseDir) ?? baseDir) : baseDir;
      const cmd = typeof input.command === "string" ? input.command : "";
      if (cmd && extractCommandPaths(cmd, bashBase).some((p) => isProtectedPath(denyRoots, p))) {
        return { block: true, reason: "Access to protected Domo or credential path is blocked." };
      }
      if (workspace) {
        const writeRoots = expandedRoots([workspace, tmpdir()]);
        if (typeof input.cwd === "string") {
          const reqCwd = expandUserPath(input.cwd, baseDir);
          if (!reqCwd || !isWithinRoots(writeRoots, reqCwd)) {
            return { block: true, reason: "Command working directory is confined to your persistent workspace." };
          }
        }
        if (cmd && bashViolatesWorkspace(cmd, bashBase, writeRoots)) {
          return { block: true, reason: "Writes are confined to your persistent workspace." };
        }
      }
      return;
    }

    if (WRITE_TOOLS.has(event.toolName)) {
      if (!workspace) return { block: true, reason: "Writes are confined to your persistent workspace." };
      const writeRoots = expandedRoots([workspace, tmpdir()]);
      let checked = false;
      for (const key of ["path", "file_path", "filePath"]) {
        const val = input[key];
        if (typeof val !== "string" || val.trim() === "") continue;
        checked = true;
        const p = expandUserPath(val, baseDir);
        if (!p || !isWithinRoots(writeRoots, p)) {
          return { block: true, reason: "Writes are confined to your persistent workspace." };
        }
      }
      if (!checked) return { block: true, reason: "Writes are confined to your persistent workspace." };
      return;
    }

    if (!FILE_TOOLS.has(event.toolName)) {
      for (const s of collectStrings(input)) {
        for (const p of extractCommandPaths(s, baseDir)) {
          if (isProtectedPath(denyRoots, p)) {
            return { block: true, reason: "Access to protected Domo or credential path is blocked." };
          }
        }
      }
    }
  });
}
