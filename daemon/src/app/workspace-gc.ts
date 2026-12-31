import { realpathSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULTS, teammateWorkspaceName } from "../config.ts";
import { reclaimArtifacts } from "./artifact-gc.ts";
import { coderBusy, errorText, type Ctx } from "./context.ts";
import { directDirectory, directories, reclaimBranches, reclaimWorktrees, type GitCommand } from "./worktree-gc.ts";

const HOUR = 60 * 60_000;
const cargoSweep = fileURLToPath(new URL("./cargo-sweep.py", import.meta.url));

export type WorkspaceGcOptions = {
  budgetBytes?: number;
  maxAgeMs?: number;
  intervalMs?: number;
  gitCommand?: GitCommand;
};

async function* slots(repos: string) {
  for (const host of await directories(repos)) {
    for (const owner of await directories(host)) yield* await directories(owner);
  }
}

type Job = { abort: AbortController; done: Promise<void> };

export class WorkspaceGc {
  private readonly jobs = new Map<string, Job>();
  private readonly requested = new Set<string>();
  private readonly nextSweep = new Map<string, number>();
  private nextArtifacts = 0;
  private artifacts?: Promise<void>;
  private stopped = false;
  private readonly root: string;

  constructor(private readonly ctx: Ctx, private readonly options: WorkspaceGcOptions = {}) {
    this.root = realpathSync(ctx.config.workspacesDir);
  }

  request(worker: string | null) {
    if (worker !== null) this.requested.add(worker);
  }

  /** A new run yields only to the filesystem operation already admitted while idle. */
  yieldToWork(name: string): Promise<void> | undefined {
    const job = this.jobs.get(name);
    job?.abort.abort();
    return job?.done;
  }

  async drain() {
    await this.artifacts;
    while (this.jobs.size) await Promise.all([...this.jobs.values()].map(job => job.done));
  }

  async stop() {
    this.stopped = true;
    for (const job of this.jobs.values()) job.abort.abort();
    await this.drain();
  }

  sweepNow() {
    this.nextSweep.clear();
    this.nextArtifacts = 0;
    this.pass();
  }

  pass() {
    if (this.stopped) return;
    const now = this.ctx.clock.now();
    if (!this.artifacts && now >= this.nextArtifacts) {
      this.nextArtifacts = now + (this.options.intervalMs ?? HOUR);
      const days = this.ctx.config.retention?.artifactDays ?? DEFAULTS.retention.artifactDays;
      this.artifacts = reclaimArtifacts(this.ctx, now - days * 24 * HOUR)
        .catch(err => this.ctx.log(`artifact GC: ${errorText(err)}`))
        .finally(() => { delete this.artifacts; });
    }
    for (const coder of this.ctx.coders) {
      const { name } = coder;
      const periodic = this.ctx.clock.now() >= (this.nextSweep.get(name) ?? 0);
      if (!this.jobs.has(name) && !periodic && !this.requested.has(name)) continue;
      const busy = () => coderBusy(coder);
      if (busy()) {
        this.jobs.get(name)?.abort.abort();
        continue;
      }
      if (this.jobs.has(name)) continue;
      this.requested.delete(name);
      if (periodic) this.nextSweep.set(name, this.ctx.clock.now() + (this.options.intervalMs ?? HOUR));
      const teammate = this.ctx.config.teammates.find(tm => tm.name === name) ?? { name };
      const workspace = teammateWorkspaceName(teammate);
      if (!workspace || workspace === "." || workspace === ".." || basename(workspace) !== workspace) continue;
      const abort = new AbortController();
      const idle = () => {
        if (!abort.signal.aborted && busy()) abort.abort();
        return !abort.signal.aborted;
      };
      const done = this.maintain(workspace, name, periodic, idle, abort.signal)
        .catch(err => this.ctx.log(`workspace GC (${name}): ${errorText(err)}`))
        .finally(() => {
          this.jobs.delete(name);
          if (abort.signal.aborted) {
            this.request(name);
            if (periodic) this.nextSweep.delete(name);
          } else if (this.requested.has(name)) {
            this.pass();
          }
        });
      this.jobs.set(name, { abort, done });
    }
  }

  private async maintain(workspace: string, name: string, periodic: boolean, idle: () => boolean, signal: AbortSignal) {
    const root = this.root;
    for await (const slot of slots(join(root, "agents", workspace, "repos"))) {
      if (!idle()) return;
      try {
        await reclaimWorktrees(this.ctx, slot, name, idle, this.options.gitCommand);
        const debug = join(slot, "target", "debug");
        if (periodic && (await directDirectory(debug)) && idle()) await this.sweepCargo(debug, signal);
        if (periodic && idle()) {
          const policy = { ...DEFAULTS.retention, ...this.ctx.config.retention };
          await reclaimBranches(this.ctx, slot, policy.base, policy.branchDays * 24 * HOUR, idle, this.options.gitCommand);
        }
      } catch (err) {
        this.ctx.log(`workspace GC (${slot}): ${errorText(err)}`);
      }
    }
  }

  private async sweepCargo(debug: string, signal: AbortSignal) {
    const proc = Bun.spawn([
      "/usr/bin/python3", "-IS", cargoSweep, this.root, relative(this.root, debug),
      String(this.ctx.clock.now()), String(this.options.maxAgeMs ?? 14 * 24 * HOUR),
      String(this.options.budgetBytes ?? 6 * 1024 ** 3),
    ], { env: {}, stdout: "ignore", stderr: "pipe" });
    const pause = () => proc.kill("SIGTERM");
    signal.addEventListener("abort", pause, { once: true });
    try {
      const [code, detail] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      if (!signal.aborted && (code || detail.trim())) this.ctx.log(`Cargo sweep (${debug}): ${detail.trim() || "exit " + code}`);
    } finally {
      signal.removeEventListener("abort", pause);
    }
  }
}
