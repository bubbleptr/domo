import { existsSync } from "node:fs";
import { protectedRoots } from "./protect.ts";

export type SandboxPolicy = {
  /** Paths blocked for both reading and writing (enforced after `allowWriteDirs` so deny always wins). */
  denyDirs: readonly string[];
  /** When set, restricts filesystem writes to these paths plus `/dev` (denying all other writes). */
  allowWriteDirs?: readonly string[];
};

/** Non-login shell command prefix so shell startup profiles (~/.zprofile, ~/.zshenv) cannot reload stripped API keys. */
export function nonLoginShell(): [string, string] {
  return existsSync("/bin/zsh") ? ["/bin/zsh", "-fc"] : ["/bin/sh", "-c"];
}

/** Clones `base` and deletes any configured API key variable names as defense-in-depth. */
export function sanitizedEnv(
  stripKeyNames: readonly string[],
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  for (const name of stripKeyNames) {
    if (name) delete env[name];
  }
  return env;
}

function escapeSbplString(p: string): string {
  if (/[\0\r\n]/.test(p)) throw new Error("Invalid path for sandbox policy.");
  return `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Builds a macOS Seatbelt (SBPL) policy string where later rules override earlier ones, ensuring `denyDirs`
 * cannot be bypassed even when nested inside an allowed directory (such as temp dirs in tests).
 */
export function buildSeatbeltPolicy(policy: SandboxPolicy): string {
  const rules: string[] = ["(version 1)", "(allow default)"];
  if (policy.allowWriteDirs !== undefined) {
    const allow = protectedRoots(policy.allowWriteDirs);
    const writeTargets = [...allow.map((d) => `(subpath ${escapeSbplString(d)})`), '(subpath "/dev")'].join(" ");
    rules.push('(deny file-write* (regex #"^/"))');
    rules.push(`(allow file-write* ${writeTargets})`);
  }
  const deny = protectedRoots(policy.denyDirs);
  if (deny.length > 0) {
    const denyTargets = deny.map((d) => `(subpath ${escapeSbplString(d)})`).join(" ");
    rules.push(`(deny file-read* file-write* ${denyTargets})`);
  }
  return rules.join("");
}

/** Wraps `argv` with `/usr/bin/sandbox-exec -p` on macOS (fail-closed if unavailable). */
export function wrapWithSandbox(argv: readonly string[], policy: SandboxPolicy): string[] {
  if (process.platform !== "darwin") return [...argv];
  const bin = "/usr/bin/sandbox-exec";
  if (!existsSync(bin)) throw new Error("macOS sandbox-exec is unavailable.");
  return [bin, "-p", buildSeatbeltPolicy(policy), ...argv];
}

/** True while at least one process in process group `pid` is alive. */
export function isProcessGroupAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** Sends `sig` to process group `-pid`, ignoring already-exited groups. */
export function signalProcessGroup(pid: number, sig: "SIGTERM" | "SIGKILL"): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, sig);
  } catch {
    // Process group already exited.
  }
}

/** Polls process group `-pid` until it exits or `timeoutMs` elapses. */
export async function waitGroupGone(pid: number, timeoutMs: number, intervalMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessGroupAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await Bun.sleep(Math.min(intervalMs, Math.max(1, deadline - Date.now())));
  }
  return true;
}

/** Reads a spawned ReadableStream chunk-by-chunk until EOF or termination. */
export async function readStreamChunks(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  onChunk: (chunk: Uint8Array) => void,
): Promise<void> {
  if (!stream || typeof stream === "number") return;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.length > 0) onChunk(value);
    }
  } catch {
    // Stream closed/aborted when subprocess terminated.
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore already released reader.
    }
  }
}
