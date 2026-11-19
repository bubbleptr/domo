import { accessSync, closeSync, constants, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { CodexConfig } from "../config.ts";
import type { Broker } from "./broker.ts";
import { listModels, type Catalog } from "./models.ts";
import { abortable, connect, RpcError, spawnTransport, type Spawn } from "./rpc.ts";

/** What `GET /codex` answers: whether a Codex coder can run now, and which models it may pick. */
export type CodexStatus = {
  status: "ready" | "not_logged_in" | "not_found" | "error";
  detail?: string;
  /** The ChatGPT plan, under a ChatGPT login. */
  plan?: string | null;
  models: string[];
  defaultModel: string | null;
};

/** How long a status is reused; Settings asks often, and each fresh one talks to an app-server. */
const KEEP_MS = 10_000;
/** A status that takes longer is an error, so the endpoint always answers. */
const PROBE_TIMEOUT_MS = 15_000;

const NONE: Catalog = { models: [], defaultModel: null };

/**
 * The `codex` binary domod would run: `bin` when set, else the first on `path` (domod's PATH). A script that runs on
 * node (as bun's and npm's `codex` are) needs node on that PATH too, or it exits at once.
 */
export function findCodex(bin: string | undefined, path = process.env.PATH ?? ""): { bin: string } | { problem: string } {
  const found = bin ?? Bun.which("codex", { PATH: path });
  if (found === null) return { problem: `codex is not on domod's PATH (${path}); install it, or set its path in Settings` };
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

/**
 * The models codex offers an API key: `model/list` from a short-lived app-server on an empty home of its own. Once
 * `signal` fires it stops waiting; either way the app-server is closed (killed if it will not exit) and its home removed.
 */
export async function modelCatalog(o: { codexBin: string; spawn?: Spawn; signal?: AbortSignal }): Promise<Catalog> {
  const signal = o.signal ?? new AbortController().signal;
  const home = mkdtempSync(join(tmpdir(), "domo-codex-catalog-"));
  try {
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), LANG: process.env.LANG ?? "en_US.UTF-8", CODEX_HOME: home };
    const t = (o.spawn ?? spawnTransport)([o.codexBin, "app-server", "-c", "mcp_servers={}"], env);
    try {
      const rpc = await abortable(
        connect(t, async (method) => {
          throw new RpcError(-32601, `domo serves no ${method} here`);
        }),
        signal,
      );
      return await abortable(listModels(rpc), signal);
    } finally {
      await t.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const spawnFailed = (err: unknown) => ["ENOENT", "EACCES", "ENOEXEC"].includes((err as { code?: string } | null)?.code ?? "");

/**
 * `GET /codex`: Codex's state under the current settings, kept for ten seconds. Under a ChatGPT login it asks the
 * token broker (account and models); under an API key, whether the key is set and an empty home's catalog. Never
 * throws: a missing binary is `not_found`, anything else that fails is `error`.
 */
export function codexStatus(o: {
  settings: () => CodexConfig;
  keySet: (name: string) => boolean;
  broker: (codexBin: string) => Broker;
  /** The models under an API key; it must give up, and clean up after itself, once `signal` fires. */
  catalog?: (codexBin: string, signal: AbortSignal) => Promise<Catalog>;
  now?: () => number;
  /** How long a probe may take before it is an error. */
  timeoutMs?: number;
}): { get(): Promise<CodexStatus>; invalidate(): void } {
  const now = o.now ?? Date.now;
  const catalog = o.catalog ?? ((codexBin: string, signal: AbortSignal) => modelCatalog({ codexBin, signal }));
  const timeoutMs = o.timeoutMs ?? PROBE_TIMEOUT_MS;
  let kept: { at: number; status: Promise<CodexStatus> } | null = null;

  const probe = async (): Promise<CodexStatus> => {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new Error(`codex did not answer within ${timeoutMs / 1000} s`)), timeoutMs);
    try {
      const c = o.settings();
      const found = findCodex(c.bin);
      if ("problem" in found) return { status: "not_found", detail: found.problem, ...NONE };
      if (c.auth === "apiKey") {
        const models = await catalog(found.bin, deadline.signal);
        return o.keySet(c.apiKeyEnv) ? { status: "ready", ...models } : { status: "not_logged_in", detail: `${c.apiKeyEnv} is not set; add it in Settings`, ...models };
      }
      const broker = o.broker(found.bin);
      const [account, models] = await abortable(Promise.all([broker.account(), broker.models()]), deadline.signal);
      if (account?.type !== "chatgpt") {
        const why = account === null ? "codex is not logged in" : `codex is logged in with ${account.type}, not ChatGPT`;
        return { status: "not_logged_in", detail: `${why}; run \`codex login\``, ...models };
      }
      return { status: "ready", plan: account.planType, ...models };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { status: spawnFailed(err) ? "not_found" : "error", detail, ...NONE };
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    get() {
      if (kept === null || now() - kept.at > KEEP_MS) kept = { at: now(), status: probe() };
      return kept.status;
    },
    invalidate() {
      kept = null;
    },
  };
}
