import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirMemory, type Clock, type KernelRuntime, type RunInput, type RunResult, type ToolResult } from "@aoa-dev/sdk";
import { sqliteStore } from "@aoa-dev/sdk";
import { DEFAULTS, deriveTeammates, type DomoConfig, type RepoConfig } from "../src/config.ts";
import { createDomod, type CodexParts, type Domod, type DomodOptions } from "../src/app/domod.ts";
import type { Adapter } from "../src/channels/router.ts";
import type { Origin } from "../src/domain/task.ts";
import type { GitHubListPort, GitHubPrPort, GitHubReadPort } from "../src/infra/github.ts";
import type { FeedItem } from "../src/protocol.ts";
import { CODEX_CODER_PROMPT } from "../src/app/kitchen.ts";
import { codexRuntime } from "../src/codex/runtime.ts";
import type { CodexStatus } from "../src/codex/status.ts";
import { FakeCodex, type TurnScript } from "./codex-fake.ts";

/** Time moves only when a test says so. */
export class FakeClock implements Clock {
  private timers: { due: number; fn: () => void }[] = [];
  constructor(private current = Date.UTC(2026, 10, 18, 9)) {}
  now() {
    return this.current;
  }
  setTimer(ms: number, fn: () => void) {
    const t = { due: this.current + ms, fn };
    this.timers.push(t);
    return () => {
      this.timers = this.timers.filter((x) => x !== t);
    };
  }
  advance(ms: number) {
    const target = this.current + ms;
    for (;;) {
      const next = this.timers.filter((t) => t.due <= target).sort((a, b) => a.due - b.due)[0];
      if (!next) break;
      this.timers = this.timers.filter((t) => t !== next);
      this.current = next.due;
      next.fn();
    }
    this.current = target;
  }
}

export type Call = { tool: string; callId: string; args?: object | ((input: RunInput) => object) };
export type Script = { reasoning?: string; text?: string; calls?: Call[]; hang?: boolean; gate?: Promise<void> };

/** One script per run, in order; runs past the end do nothing. Records what each run saw and got. */
export class Scripted implements KernelRuntime {
  readonly kind = "kernel" as const;
  readonly runs: { input: RunInput; results: ToolResult[] }[] = [];
  private waiters: { n: number; resolve: () => void }[] = [];
  constructor(private readonly scripts: Script[] = []) {}

  async run(input: RunInput): Promise<RunResult> {
    const script = this.scripts[this.runs.length] ?? {};
    const observed = { input, results: [] as ToolResult[] };
    this.runs.push(observed);
    for (const w of this.waiters.filter((w) => this.runs.length >= w.n)) w.resolve();
    await script.gate;
    if (script.reasoning !== undefined) input.emit?.({ kind: "reasoning", delta: script.reasoning });
    if (script.text !== undefined) input.emit?.({ kind: "text", delta: script.text });
    for (const call of script.calls ?? []) {
      const tool = input.tools.find((t) => t.name === call.tool);
      if (!tool) throw new Error(`script calls unknown tool ${call.tool}`);
      const args = typeof call.args === "function" ? call.args(input) : (call.args ?? {});
      const r = await tool.invoke(call.callId, args);
      observed.results.push(r);
      if (r.status === "deferred") return { end: { kind: "deferred", callId: call.callId } };
    }
    if (script.hang) {
      await new Promise((_, reject) => {
        if (input.signal.aborted) reject(input.signal.reason);
        input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true });
      });
    }
    return { end: { kind: "silent" } };
  }

  started(n: number): Promise<void> {
    if (this.runs.length >= n) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ n, resolve }));
  }
}

export async function sh(cmd: string[], cwd: string): Promise<string> {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

/** A repo with one commit on main. */
export async function gitRepo(dir: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  await sh(["git", "init", "--quiet", "-b", "main"], dir);
  await sh(["git", "config", "user.email", "test@example.com"], dir);
  await sh(["git", "config", "user.name", "Test"], dir);
  writeFileSync(join(dir, "README.md"), "# repo\n");
  await sh(["git", "add", "-A"], dir);
  await sh(["git", "commit", "--quiet", "-m", "init"], dir);
  return dir;
}

export class RecordingAdapter implements Adapter {
  readonly sent: { text: string; origin: Origin }[] = [];
  readonly cards: FeedItem[] = [];
  constructor(readonly channel: string) {}
  async message(text: string, origin: Origin) {
    this.sent.push({ text, origin });
  }
  async card(item: FeedItem) {
    this.cards.push(item);
  }
}

const cleanups: (() => void)[] = [];
export function cleanup() {
  for (const c of cleanups.splice(0)) c();
}

export type World = Awaited<ReturnType<typeof world>>;

/**
 * A domod over a temp home and real git repos, with scripted models. `settle()` steps every loop until nothing runs.
 */
export async function world(o: {
  domo?: Script[];
  coders?: Script[][];
  verifier?: Script[];
  repos?: Record<string, Partial<RepoConfig>>;
  config?: Partial<DomoConfig>;
  adapters?: Adapter[];
  /** Real time and real loops (`start()`), instead of the fake clock and `settle()`. */
  live?: boolean;
  classify?: (call: { tool: string; args: unknown }) => Promise<"allow" | "block" | "unsure">;
  /** Builds the models again after Settings changes them; without it a model change needs a restart. */
  rebuild?: DomodOptions["rebuild"];
  /** The turns each `codex-i`'s app-server plays, in order; its runtime is the real one over a FakeCodex. */
  codex?: { id: string; script: TurnScript }[][];
  /** What `GET /codex` answers. */
  codexStatus?: CodexStatus;
  /** The real Codex coders instead of fakes (`codex` and `codexStatus` are then unused). */
  codexParts?: (config: DomoConfig) => CodexParts;
  /** GitHub PR port override for PR delivery tests. */
  github?: GitHubPrPort;
  githubRead?: GitHubReadPort;
  githubList?: GitHubListPort;
  /** Override for PR polling interval in tests. */
  prPollIntervalMs?: number;
  /** Override for approval sticky hold duration in tests. */
  approvalHoldMs?: number;
  /** Override for silent stall auto-nudge delay in tests. */
  stallNudgeMs?: number;
  /** Default IANA timezone for local-time schedules and user event timestamps. */
  timeZone?: string;
  /** Where the temp home goes; the system temp dir when unset. */
  root?: string;
}) {
  const home = mkdtempSync(join(o.root ?? tmpdir(), "domo-test-"));
  const store = sqliteStore(":memory:");
  cleanups.push(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const repos: Record<string, RepoConfig> = {};
  for (const [name, r] of Object.entries(o.repos ?? { app: {} })) {
    const path = await gitRepo(join(home, "src", name));
    repos[name] = { path, base: "main", checks: [{ name: "has feature", cmd: "test -f feature.txt" }], ...r };
  }
  const baseModels = { domo: { provider: "x", modelId: "x" }, coder: { provider: "x", modelId: "x" }, verifier: { provider: "x", modelId: "x" }, ...o.config?.models };
  const baseCodex = { ...DEFAULTS.codex, ...o.config?.codex };
  const teammates =
    o.config?.teammates ??
    deriveTeammates({
      ...(o.config?.coders !== undefined ? { coders: o.config.coders } : {}),
      ...(o.config?.coderRuntime !== undefined ? { coderRuntime: o.config.coderRuntime } : {}),
      models: baseModels,
      codex: baseCodex,
    });
  const config: DomoConfig = {
    home: join(home, "domo"),
    workspacesDir: join(home, "domo-workspaces"),
    repos,
    debounceMs: { domo: 0, coder: 0, verifier: 0 },
    rollover: { ...DEFAULTS.rollover },
    ...o.config,
    teammates,
    coders: teammates.length,
    models: baseModels,
    coderRuntime: teammates[0]?.runtime ?? "pi",
    codex: baseCodex,
  };
  // The file a real domod started from, so Settings compares a save against what is running.
  mkdirSync(config.home, { recursive: true });
  const { home: _, ...file } = config;
  writeFileSync(join(config.home, "config.json"), JSON.stringify(file));
  const clock = new FakeClock();
  const domo = new Scripted(o.domo);
  const piTeammates = teammates.filter((t) => t.runtime === "pi");
  const codexTeammates = teammates.filter((t) => t.runtime === "codex");
  const coders = piTeammates.map((_, i) => new Scripted(o.coders?.[i] ?? []));
  const coderByName = new Map(piTeammates.map((t, i) => [t.name, coders[i]!]));
  const verifier = new Scripted(o.verifier);
  const notified: string[] = [];
  const logs: string[] = [];
  const fakes = codexTeammates.map((_, i) => {
    const fake = new FakeCodex();
    fake.turns.push(...(o.codex?.[i] ?? []));
    return fake;
  });
  const codexRuntimes = fakes.map((fake) =>
    codexRuntime({
      codexHome: join(home, "codex-home"),
      denyPaths: [config.home, join(config.workspacesDir, "domo")],
      auth: { kind: "apiKey", apiKey: "sk-test" },
      developerInstructions: CODEX_CODER_PROMPT,
      spawn: () => fake,
    }),
  );
  const codexByName = new Map(codexTeammates.map((t, i) => [t.name, codexRuntimes[i]!]));
  const status: CodexStatus = o.codexStatus ?? { status: "ready", models: ["gpt-6-astra"], defaultModel: "gpt-6-astra" };
  const d: Domod = createDomod({
    store,
    config,
    ...(o.live ? {} : { clock }),
    log: (l) => logs.push(l),
    adapters: o.adapters ?? [],
    ...(o.classify ? { classify: o.classify } : {}),
    ...(o.rebuild ? { rebuild: o.rebuild } : {}),
    ...(o.githubRead ? { githubRead: o.githubRead } : {}),
    ...(o.githubList ? { githubList: o.githubList } : {}),
    ...(o.github ? { github: o.github } : {}),
    ...(o.prPollIntervalMs !== undefined ? { prPollIntervalMs: o.prPollIntervalMs } : {}),
    ...(o.approvalHoldMs !== undefined ? { approvalHoldMs: o.approvalHoldMs } : {}),
    ...(o.stallNudgeMs !== undefined ? { stallNudgeMs: o.stallNudgeMs } : {}),
    ...(o.timeZone !== undefined ? { timeZone: o.timeZone } : {}),
    memory: dirMemory(join(config.home, "memory")),
    runtimes: { domo, coder: (name) => coderByName.get(name)!, verifier },
    codex: o.codexParts?.(config) ?? {
      runtime: (name) => codexByName.get(name)!,
      status: { get: async () => status, invalidate: () => {} },
      changed: () => {},
      stop: async () => void (await Promise.all(codexRuntimes.map((r) => r.stop()))),
    },
  });

  // What a window that isn't focused would show as system notifications.
  d.subscribe((e) => {
    if (e.type === "notify") notified.push(e.body);
  });

  async function settle(): Promise<void> {
    const pendingCount = () => [d.domo, ...d.coders, d.verifier].reduce((n, a) => n + a.read.events({ status: "pending" }).length, 0);
    for (let i = 0; i < 40; i++) {
      let runs = 0;
      for (const a of [d.domo, ...d.coders, d.verifier]) runs += (await a.step.worker()).runs;
      const delivered = (await d.domo.step.dispatcher()).delivered;
      const queuedBefore = d.ctx.ledger.list().filter((t) => t.status === "queued").length;
      const pendingBefore = pendingCount();
      await d.sync();
      const queuedAfter = d.ctx.ledger.list().filter((t) => t.status === "queued").length;
      const pendingAfter = pendingCount();
      if (runs === 0 && delivered === 0 && queuedBefore === queuedAfter && pendingBefore === pendingAfter) return;
    }
    throw new Error("did not settle");
  }

  return { d, home, config, clock, store, runtimes: { domo, coders, verifier, codex: fakes }, settle, notified, logs };
}

/** Writes `file` in the session's worktree, commits, and submits for review. */
export const implement = (file = "feature.txt", id = "c"): Script => ({
  calls: [
    { tool: "write", callId: `${id}-w`, args: { path: file, content: "done\n" } },
    { tool: "commit", callId: `${id}-c`, args: { message: `add ${file}` } },
    { tool: "submit_for_review", callId: `${id}-s`, args: { summary: `added ${file}` } },
  ],
});

export const verifyScript = (verdict: "verified" | "rejected" = "verified", id = "v"): Script => ({
  calls: [
    { tool: "run_checks", callId: `${id}-r` },
    { tool: "issue_receipt", callId: `${id}-i`, args: { verdict, summary: verdict === "verified" ? "feature.txt exists" : "missing" } },
  ],
});
