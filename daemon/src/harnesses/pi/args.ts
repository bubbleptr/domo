import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PiThinkingLevel } from "../../config.ts";
import { wrapWithSandbox } from "../../app/sandbox.ts";
import { userCodexHome } from "../../codex/args.ts";

export const BRIDGE_EXTENSION_PATH = join(dirname(fileURLToPath(import.meta.url)), "bridge-extension.mjs");

/**
 * Paths blocked for both reads and writes inside kitchen Pi workers: Domo's home, `domo` front workspace,
 * and Codex auth homes. Intentionally omits `~/.pi` so kitchen Pi inherits the user's local `~/.pi` auth,
 * custom models/providers, skills, extensions, and MCP (kept read-only at the OS layer via Seatbelt).
 */
export function piDenyList(denyPaths: string[], codexHome: string): string[] {
  return [...new Set([...denyPaths, codexHome, join(homedir(), ".codex"), userCodexHome()].map((p) => resolve(p)))];
}

export type PiRpcArgvOptions = {
  piBin: string;
  sessionDir: string;
  workspace: string;
  nonce: string;
  denyDirs: string[];
  appendSystemPrompt: string;
  model?: string;
  thinking?: PiThinkingLevel;
  extensionPath?: string;
};

/**
 * Builds argv for launching a kitchen `pi --mode rpc` worker that inherits local `~/.pi` skills, extensions,
 * MCP servers, and auth while injecting Domo's bridge extension and prompt instructions.
 */
export function piRpcArgv(o: PiRpcArgvOptions): string[] {
  return [
    o.piBin,
    "--mode",
    "rpc",
    "--session-dir",
    o.sessionDir,
    "--no-themes",
    "--append-system-prompt",
    o.appendSystemPrompt,
    "-e",
    o.extensionPath ?? BRIDGE_EXTENSION_PATH,
    "--domo-bridge-nonce",
    o.nonce,
    "--domo-workspace",
    o.workspace,
    "--domo-deny-dirs",
    JSON.stringify(o.denyDirs),
    ...(o.model !== undefined ? ["--model", o.model] : []),
    ...(o.thinking !== undefined ? ["--thinking", o.thinking] : []),
  ];
}

/** Wraps `pi` argv in macOS Seatbelt restricting writes to `[workspace, sessionDir, tmpdir()]` and denying `denyDirs`. */
export function sandboxedPiArgv(
  argv: readonly string[],
  o: { workspace: string; sessionDir: string; denyDirs: readonly string[] },
): string[] {
  return wrapWithSandbox(argv, {
    denyDirs: o.denyDirs,
    allowWriteDirs: [o.workspace, o.sessionDir, tmpdir()],
  });
}

/** Fast non-persistent RPC argv for probing available models/default model without connecting MCP servers. */
export function piProbeArgv(piBin: string): string[] {
  return [piBin, "--mode", "rpc", "--no-session", "--no-themes", "--no-mcp"];
}
