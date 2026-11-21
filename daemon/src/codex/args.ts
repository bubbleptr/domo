import { homedir } from "node:os";
import { resolve } from "node:path";
import type { CodexEffort } from "../config.ts";

/** `model` or `effort` unset leaves codex's own default: the worker's home is empty, so no config file can pick another. */
export type AppServerArgs = { codexBin: string; codexHome: string; model?: string; effort?: CodexEffort; denyPaths: string[] };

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
 * the `domo` permission profile (read anywhere except `denyList`, write confined to `:workspace_roots` and `:tmpdir`,
 * network enabled, `approval_policy="never"`), the model and reasoning effort, and no MCP servers, web search, apps or plugins.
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
    ...c(`permissions.domo.network={enabled=true}`),
    ...c(`approval_policy="never"`),
    ...(a.model === undefined ? [] : c(`model=${toml(a.model)}`)),
    ...(a.effort === undefined ? [] : c(`model_reasoning_effort=${toml(a.effort)}`)),
    ...c("mcp_servers={}"),
    ...c(`web_search="disabled"`),
    "--disable",
    "apps",
    "--disable",
    "plugins",
  ];
}
