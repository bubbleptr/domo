export type ShellRun = { code: number; out: string; err: string; timedOut: boolean };

/** Kills every process in the group led by `pid`; one already gone is fine. */
function killGroup(pid: number) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (e) {
    if ((e as { code?: string }).code !== "ESRCH") throw e;
  }
}

/**
 * Runs `cmd` through `sh -c` in its own process group. A timeout or an abort kills the whole group: killing only the
 * shell would leave what it started (a dev server, `sleep & wait`) holding the output pipes open. Whatever the command
 * leaves running when it exits is killed too.
 */
export async function runShell(cmd: string, cwd: string, o: { timeoutMs: number; signal?: AbortSignal }): Promise<ShellRun> {
  const p = Bun.spawn(["sh", "-c", cmd], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  const out = new Response(p.stdout).text();
  const err = new Response(p.stderr).text();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(p.pid);
  }, o.timeoutMs);
  const onAbort = () => killGroup(p.pid);
  o.signal?.addEventListener("abort", onAbort, { once: true });
  if (o.signal?.aborted) onAbort();
  try {
    const code = await p.exited;
    killGroup(p.pid);
    return { code, out: await out, err: await err, timedOut };
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
  }
}
