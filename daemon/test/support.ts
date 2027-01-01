import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirMemory, type Clock, type HarnessRunInput, type HarnessRuntime, type KernelRuntime, type RunInput, type RunResult, type ToolResult } from "@aoa-dev/sdk";
import { sqliteStore } from "@aoa-dev/sdk";
import { DEFAULTS, deriveTeammates, type DomoConfig } from "../src/config.ts";
import { createDomod, type CodexParts, type Domod, type DomodOptions, type PiParts } from "../src/app/domod.ts";
import type { DomoBashClassifier, DomoBashOptions } from "../src/app/domo-bash.ts";
import type { Adapter } from "../src/channels/router.ts";
import type { Origin } from "../src/domain/task.ts";
import type { FeedItem } from "../src/protocol.ts";
import { CODEX_CODER_PROMPT } from "../src/app/kitchen.ts";
import { codexRuntime } from "../src/codex/runtime.ts";
import type { CodexStatus } from "../src/codex/status.ts";
import type { PiStatus } from "../src/harnesses/pi/status.ts";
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
export type Script = {
  reasoning?: string;
  text?: string;
  run?: (input: RunInput) => void | Promise<void>;
  calls?: Call[];
  hang?: boolean;
  gate?: Promise<void>;
};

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
    await script.run?.(input);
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

/** Scripted HarnessRuntime for kitchen teammates (Pi / Codex). */
export class ScriptedHarness implements HarnessRuntime {
  readonly kind = "harness" as const;
  readonly inner: Scripted;
  constructor(scripts: Script[] = []) {
    this.inner = new Scripted(scripts);
  }
  get runs() {
    return this.inner.runs;
  }
  run(input: HarnessRunInput): Promise<RunResult> {
    return this.inner.run(input);
  }
  started(n: number): Promise<void> {
    return this.inner.started(n);
  }
}

export async function sh(cmd: string[], cwd: string): Promise<string> {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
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

const cleanups: (() => void | Promise<void>)[] = [];
export async function cleanup() {
  for (const c of cleanups.splice(0).reverse()) await c();
}

export type World = Awaited<ReturnType<typeof world>>;

/**
 * A domod over a temp home, with scripted models. `settle()` steps every loop until nothing runs.
 */
export async function world(o: {
  domo?: Script[];
  coders?: Script[][];
  config?: Partial<DomoConfig>;
  adapters?: Adapter[];
  /** Real time and real loops (`start()`), instead of the fake clock and `settle()`. */
  live?: boolean;
  /** Builds the models again after Settings changes them; without it a model change needs a restart. */
  rebuild?: DomodOptions["rebuild"];
  /** What `GET /pi` answers. */
  piStatus?: PiStatus;
  /** Real/custom Pi harness parts instead of scripted harnesses (`coders` and `piStatus` are then unused). */
  piParts?: (config: DomoConfig) => PiParts;
  /** The turns each `codex-i`'s app-server plays, in order; its runtime is the real one over a FakeCodex. */
  codex?: { id: string; script: TurnScript }[][];
  /** What `GET /codex` answers. */
  codexStatus?: CodexStatus;
  /** The real Codex coders instead of fakes (`codex` and `codexStatus` are then unused). */
  codexParts?: (config: DomoConfig) => CodexParts;
  /** Override for silent stall auto-nudge delay in tests. */
  stallNudgeMs?: number;
  /** Default IANA timezone for local-time schedules and user event timestamps. */
  timeZone?: string;
  /** Optional safety classifier for domo's bash tool. */
  classify?: DomoBashClassifier;
  /** Optional bash timing and capacity overrides for domo. */
  bash?: DomoBashOptions;
  /** Where the temp home goes; the system temp dir when unset. */
  root?: string;
  workspaceGc?: DomodOptions["workspaceGc"];
}) {
  const home = mkdtempSync(join(o.root ?? tmpdir(), "domo-test-"));
  const store = sqliteStore(":memory:");
  cleanups.push(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const baseModels = { domo: { provider: "x", modelId: "x" }, coder: { provider: "x", modelId: "x" }, ...o.config?.models };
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
    debounceMs: { domo: 0, coder: 0 },
    rollover: { ...DEFAULTS.rollover },
    ...o.config,
    teammates,
    coders: teammates.length,
    models: baseModels,
    coderRuntime: teammates[0]?.runtime ?? "pi",
    pi: { ...DEFAULTS.pi, ...o.config?.pi },
    codex: baseCodex,
    experimental: { ...DEFAULTS.experimental, ...o.config?.experimental },
  };
  mkdirSync(config.home, { recursive: true });
  const { home: _, ...file } = config;
  writeFileSync(join(config.home, "config.json"), JSON.stringify(file));
  const clock = new FakeClock();
  const domo = new Scripted(o.domo);
  const piTeammates = teammates.filter((t) => t.runtime === "pi");
  const codexTeammates = teammates.filter((t) => t.runtime === "codex");
  const coders = piTeammates.map((_, i) => new ScriptedHarness(o.coders?.[i] ?? []));
  const coderByName = new Map(piTeammates.map((t, i) => [t.name, coders[i]!]));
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
  const piStat: PiStatus = o.piStatus ?? { status: "ready", models: ["deepseek/deepseek-flash"], defaultModel: "deepseek/deepseek-flash" };
  const status: CodexStatus = o.codexStatus ?? { status: "ready", models: ["gpt-6-astra"], defaultModel: "gpt-6-astra" };
  const d: Domod = createDomod({
    store,
    config,
    workspaceGc: o.workspaceGc,
    ...(o.live ? {} : { clock }),
    log: (l) => logs.push(l),
    adapters: o.adapters ?? [],
    ...(o.rebuild ? { rebuild: o.rebuild } : {}),
    ...(o.stallNudgeMs !== undefined ? { stallNudgeMs: o.stallNudgeMs } : {}),
    ...(o.timeZone !== undefined ? { timeZone: o.timeZone } : {}),
    ...(o.classify !== undefined ? { classify: o.classify } : {}),
    ...(o.bash !== undefined ? { bash: o.bash } : {}),
    memory: dirMemory(join(config.home, "memory")),
    runtimes: { domo },
    pi: o.piParts?.(config) ?? {
      runtime: (name) => coderByName.get(name)!,
      status: { get: async () => piStat, invalidate: () => {} },
      changed: () => {},
      stop: async () => {},
    },
    codex: o.codexParts?.(config) ?? {
      runtime: (name) => codexByName.get(name)!,
      status: { get: async () => status, invalidate: () => {} },
      changed: () => {},
      stop: async () => void (await Promise.all(codexRuntimes.map((r) => r.stop()))),
    },
  });

  cleanups.push(() => d.ctx.workspaceGc.stop());
  d.subscribe((e) => {
    if (e.type === "notify") notified.push(e.body);
  });

  async function settle(): Promise<void> {
    const fronts = () => [...d.canvases.values()].map(c => c.ctx.domo);
    const pendingCount = () => [...fronts(), ...d.coders].reduce((n, a) => n + a.read.events({ status: "pending" }).length, 0);
    for (let i = 0; i < 40; i++) {
      let runs = 0;
      for (const a of [...fronts(), ...d.coders]) runs += (await a.step.worker()).runs;
      let delivered = 0;
      for (const a of fronts()) delivered += (await a.step.dispatcher()).delivered;
      const queuedBefore = d.ctx.ledger.list().filter((t) => t.status === "queued").length;
      const pendingBefore = pendingCount();
      await d.sync();
      const queuedAfter = d.ctx.ledger.list().filter((t) => t.status === "queued").length;
      const pendingAfter = pendingCount();
      if (runs === 0 && delivered === 0 && queuedBefore === queuedAfter && pendingBefore === pendingAfter) return;
    }
    throw new Error("did not settle");
  }

  return { d, home, config, clock, store, runtimes: { domo, coders, codex: fakes }, settle, notified, logs };
}

/** Writes `file` in the teammate's persistent workspace and submits for review with `submit_for_review`. */
export const implement = (
  file = "feature.txt",
  id = "c",
  o: { summary?: string; artifacts?: { path: string; label?: string }[] } = {},
): Script => ({
  run(input) {
    if (input.session.workdir) writeFileSync(join(input.session.workdir, file), "done\n");
  },
  calls: [
    {
      tool: "submit_for_review",
      callId: `${id}-done`,
      args: {
        summary: o.summary ?? `Added ${file}.`,
        ...(o.artifacts ? { artifacts: o.artifacts } : {}),
      },
    },
  ],
});
