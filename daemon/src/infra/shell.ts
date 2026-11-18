export type ShellRun = { code: number; out: string; err: string; timedOut: boolean };

/** How long output is still read after the command exits or is killed. */
const DRAIN_MS = 2000;

/** Kills every process in the group led by `pid`. One already gone (ESRCH), or only zombies left (EPERM on macOS), is fine. */
function killGroup(pid: number) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code !== "ESRCH" && code !== "EPERM") throw e;
  }
}

/** Reads `stream` to its end, or until `stop` settles: a process that left the group may hold it open for good. */
async function collect(stream: ReadableStream<Uint8Array>, stop: Promise<void>): Promise<string> {
  const reader = stream.getReader();
  void stop.then(() => reader.cancel().catch(() => {}));
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Runs `cmd` through `sh -c` in its own process group. A timeout or an abort kills the whole group: killing only the
 * shell would leave what it started (a dev server, `sleep & wait`) holding the output pipes open. Whatever the command
 * leaves running when it exits is killed too.
 */
export async function runShell(cmd: string, cwd: string, o: { timeoutMs: number; signal?: AbortSignal }): Promise<ShellRun> {
  const p = Bun.spawn(["sh", "-c", cmd], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  const drained = p.exited.then(() => new Promise<void>((r) => setTimeout(r, DRAIN_MS)));
  const out = collect(p.stdout, drained);
  const err = collect(p.stderr, drained);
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
