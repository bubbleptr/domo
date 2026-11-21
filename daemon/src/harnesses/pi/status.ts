import { accessSync, closeSync, constants, openSync, readSync } from "node:fs";
import { tmpdir } from "node:os";
import type { PiConfig } from "../../config.ts";
import { sanitizedEnv } from "../../app/sandbox.ts";
import { piProbeArgv } from "./args.ts";
import { abortable, PiRpc, spawnPiTransport, type PiSpawn } from "./rpc.ts";

/** What `GET /pi` answers: whether the local `pi` CLI is available and which models it exposes. */
export type PiStatus = {
  status: "ready" | "not_found" | "error";
  detail?: string;
  models: string[];
  defaultModel: string | null;
};

const KEEP_MS = 10_000;
const PROBE_TIMEOUT_MS = 15_000;
const NONE = { models: [] as string[], defaultModel: null as string | null };

function firstLine(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(128);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8").split("\n")[0] ?? "";
  } finally {
    closeSync(fd);
  }
}

/** Resolves the `pi` binary `domod` would run, validating executable bits and Node availability when scripted. */
export function findPi(bin: string | undefined, path = process.env.PATH ?? ""): { bin: string } | { problem: string } {
  const found = bin ?? Bun.which("pi", { PATH: path });
  if (found === null) return { problem: `pi is not on domod's PATH (${path}); install it, or set its path in config` };
  try {
    accessSync(found, constants.X_OK);
  } catch {
    return { problem: `${found} is not an executable` };
  }
  if (/^#!.*\bnode\b/.test(firstLine(found)) && Bun.which("node", { PATH: path }) === null) {
    return { problem: `${found} runs on node, which is not on domod's PATH (${path})` };
  }
  return { bin: found };
}

/** Probes the local `pi` CLI via RPC (`get_available_models` + `get_state`) using user's `~/.pi` configuration. */
export async function probePi(o: {
  piBin: string;
  stripKeys?: readonly string[];
  spawn?: PiSpawn;
  signal?: AbortSignal;
}): Promise<{ models: string[]; defaultModel: string | null }> {
  const signal = o.signal ?? new AbortController().signal;
  const env = sanitizedEnv(o.stripKeys ?? []);
  const transport = (o.spawn ?? spawnPiTransport)(piProbeArgv(o.piBin), env, tmpdir());
  const rpc = new PiRpc(transport);
  const unsub = rpc.subscribe((ev) => {
    if (ev?.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(ev.method)) {
      rpc.respondExtensionUI(ev.id, { cancelled: true });
    }
  });
  try {
    const [avail, state] = await abortable(
      Promise.race([
        Promise.all([
          rpc.command<{ models: Array<{ provider: string; id: string }> }>({ type: "get_available_models" }),
          rpc.command<{ model?: { provider: string; id: string } }>({ type: "get_state" }),
        ]),
        rpc.closed,
      ]),
      signal,
    );
    const models = [...new Set((avail?.models ?? []).map((m) => `${m.provider}/${m.id}`))].sort();
    const defaultModel = state?.model ? `${state.model.provider}/${state.model.id}` : (models[0] ?? null);
    return { models, defaultModel };
  } finally {
    unsub();
    await rpc.close();
  }
}

const spawnFailed = (err: unknown) =>
  ["ENOENT", "EACCES", "ENOEXEC"].includes((err as { code?: string } | null)?.code ?? "");

/**
 * `GET /pi`: cached (10s) readiness and model catalog for the local `pi` CLI under current settings. Never throws.
 */
export function piStatus(o: {
  settings: () => PiConfig;
  stripKeys?: () => readonly string[];
  probe?: (piBin: string, signal: AbortSignal) => Promise<{ models: string[]; defaultModel: string | null }>;
  now?: () => number;
  timeoutMs?: number;
}): { get(): Promise<PiStatus>; invalidate(): void } {
  const now = o.now ?? Date.now;
  const probe = o.probe ?? ((piBin: string, signal: AbortSignal) => probePi({ piBin, stripKeys: o.stripKeys?.() ?? [], signal }));
  const timeoutMs = o.timeoutMs ?? PROBE_TIMEOUT_MS;
  let kept: { at: number; status: Promise<PiStatus> } | null = null;

  const runProbe = async (): Promise<PiStatus> => {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new Error(`pi did not answer within ${timeoutMs / 1000} s`)), timeoutMs);
    try {
      const c = o.settings();
      const found = findPi(c.bin);
      if ("problem" in found) return { status: "not_found", detail: found.problem, ...NONE };
      const catalog = await probe(found.bin, deadline.signal);
      return { status: "ready", ...catalog };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { status: spawnFailed(err) ? "not_found" : "error", detail, ...NONE };
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    get() {
      if (kept === null || now() - kept.at > KEEP_MS) kept = { at: now(), status: runProbe() };
      return kept.status;
    },
    invalidate() {
      kept = null;
    },
  };
}
