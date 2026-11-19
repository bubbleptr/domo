import { homedir } from "node:os";
import { resolve } from "node:path";

/** `model` unset leaves codex's own default: the worker's home is empty, so no config file can pick another. */
export type AppServerArgs = { codexBin: string; codexHome: string; model?: string; denyPaths: string[] };

/** A TOML basic string: JSON's escapes are all valid TOML escapes. */
const toml = (s: string) => JSON.stringify(s);

/** Where the user's own codex keeps its login: what the token broker runs on. */
export function userCodexHome(): string {
  return process.env.CODEX_HOME || `${homedir()}/.codex`;
}

/** What the sandbox denies outright, reads included: the caller's paths, the worker's home, the user's codex home. */
export function denyList(denyPaths: string[], codexHome: string): string[] {
  return [...new Set([...denyPaths, codexHome, `${homedir()}/.codex`, userCodexHome()].map((p) => resolve(p)))];
}

/**
 * The worker app-server's argv. Everything domo relies on is pinned here, so nothing in a config file can loosen it:
 * the `domo` permission profile (no `sandbox`, which a profile cannot be combined with), approvals on request, the
 * model, and no MCP servers, web search, apps or plugins.
 */
export function appServerArgv(a: AppServerArgs): string[] {
  const filesystem = [
    `":root"="read"`,
    `":workspace_roots"="write"`,
    `":tmpdir"="write"`,
    ...denyList(a.denyPaths, a.codexHome).map((p) => `${toml(p)}="deny"`),
  ].join(",");
  const c = (kv: string) => ["-c", kv];
  return [
    a.codexBin,
    "app-server",
    ...c(`default_permissions="domo"`),
    ...c(`permissions.domo.filesystem={${filesystem}}`),
    ...c(`approval_policy="on-request"`),
    ...(a.model === undefined ? [] : c(`model=${toml(a.model)}`)),
    ...c("mcp_servers={}"),
    ...c(`web_search="disabled"`),
    "--disable",
    "apps",
    "--disable",
    "plugins",
    "--enable",
    "exec_permission_approvals",
  ];
}
