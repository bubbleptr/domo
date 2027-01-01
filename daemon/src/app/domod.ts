import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHost, dirMemory, systemClock, type Agent, type AgentRuntime, type Clock, type HarnessRuntime, type Memory, type RunInput } from "@aoa-dev/sdk";
import type { Host, HostStore, Lock, SqliteStore } from "@aoa-dev/sdk";
import type { DomoConfig } from "../config.ts";
import { newTaskId, type ArtifactRef, type Origin } from "../domain/task.ts";
import { Feed } from "../infra/feed.ts";
import { Uploads, onWire, type Stored } from "../infra/uploads.ts";
import { Kv, ScheduleLedger, TaskLedger, migrate, requireActiveProject } from "../infra/tables.ts";
import { DesktopAdapter } from "../channels/desktop.ts";
import { RouterChannel, type Adapter } from "../channels/router.ts";
import { AlreadyDecided, type DecisionCard } from "../domain/decision.ts";
import { taskView, type AppendBody, type AppendResult, type Attachment, type DecideBody, type DispatchBody, type DispatchResult, type FeedPage, type ServerEvent, type StateSnapshot, type TasksInspection } from "../protocol.ts";
import { Canvas } from "./canvas.ts";
import { Decisions } from "./decisions.ts";
import { replyFallback } from "./reply.ts";
import { settings } from "./settings.ts";
import { coderBusy, DOMO_INBOX, DEFAULT_STALL_NUDGE_MS, type Ctx } from "./context.ts";
import { DomoBashManager, domoBashTools, type DomoBashClassifier, type DomoBashOptions } from "./domo-bash.ts";
import { domoTools } from "./domo-tools.ts";
import { coderSpecs, legacyDrainWorkers } from "./kitchen.ts";
import { protectBrowseHome } from "./protect.ts";
import { WorkspaceGc, type WorkspaceGcOptions } from "./workspace-gc.ts";
import { Sync } from "./sync.ts";
import { resumeBudget } from "./task-budget.ts";
import { appendTo, completeTask, continueTask, discardTask, dispatch, inspect } from "./tasks.ts";
import { forwarded } from "./attachments.ts";
import { ensureWorkspaces } from "./workspaces.ts";
import { liveModels, liveSettings, type Models, type Runtimes } from "./live-config.ts";
import { ScheduleNotFound } from "./schedules.ts";
import { projectRegistry } from "./projects.ts";
import { CODEX_UNAVAILABLE, PI_UNAVAILABLE } from "./setup.ts";
import type { CodexStatus } from "../codex/status.ts";
import type { PiStatus } from "../harnesses/pi/status.ts";

export type { Runtimes };

/** What domod runs kitchen Pi teammates with; it owns their CLI subprocesses and stops them with itself. */
export type PiParts = {
  runtime: (name: string) => HarnessRuntime;
  /** `GET /pi`. */
  status: { get(): Promise<PiStatus>; invalidate(): void };
  changed(): void;
  stop(): Promise<void>;
};

const NO_PI: PiParts = {
  runtime: () => ({
    kind: "harness",
    run: async () => {
      throw new Error("this domod runs no Pi");
    },
  }),
  status: { get: async () => PI_UNAVAILABLE, invalidate: () => {} },
  changed: () => {},
  stop: async () => {},
};

/** What domod runs Codex teammates with; it owns them, and stops them with itself. */
export type CodexParts = {
  /** The runtime of a Codex teammate for domod's whole life; it reads the current teammate & Codex settings at every run. */
  runtime: (name: string) => HarnessRuntime;
  /** `GET /codex`. */
  status: { get(): Promise<CodexStatus>; invalidate(): void };
  /** Settings changed what Codex runs with (a save, or its key): the status is stale, and a key it now names must leave the environment. */
  changed(): void;
  /** Ends every app-server: the runtimes' and the token broker's. */
  stop(): Promise<void>;
};

/** The Codex pool of a domod given no CodexParts: every run fails, saying so. */
const NO_CODEX: CodexParts = {
  runtime: () => ({
    kind: "harness",
    run: async () => {
      throw new Error("this domod runs no Codex");
    },
  }),
  status: { get: async () => CODEX_UNAVAILABLE, invalidate: () => {} },
  changed: () => {},
  stop: async () => {},
};

export type DomodOptions = {
  store: SqliteStore;
  config: DomoConfig;
  runtimes: Runtimes;
  clock?: Clock;
  log?: (line: string) => void;
  adapters?: Adapter[];
  memory?: Memory;
  /** Key variables that were set when domod started, so settings can tell them from missing ones. */
  keysAtStart?: ReadonlySet<string>;
  /** Builds the models for a config Settings saved, with their keys as they are now; without it a model change needs a restart. */
  rebuild?: (config: DomoConfig) => Models;
  pi?: PiParts;
  codex?: CodexParts;
  /** How long a silent idle turn waits before receiving one bounded auto-nudge. */
  stallNudgeMs?: number;
  /** Default IANA timezone for local-time schedules and user event timestamps. */
  timeZone?: string;
  /** Optional safety classifier for `domo`'s `bash` tool (defaults to `"unsure"` when unset). */
  classify?: DomoBashClassifier;
  /** Optional timing and capacity limits for `domo`'s `bash` manager. */
  bash?: DomoBashOptions;
  workspaceGc?: WorkspaceGcOptions;
};

/** How often the sync pass runs without a store change, for idle rollover and retried closes. */
const SYNC_EVERY_MS = 60_000;

export type Domod = ReturnType<typeof createDomod>;

export function createDomod(o: DomodOptions) {
  const clock = o.clock ?? systemClock;
  const log = o.log ?? ((line: string) => console.error(`${new Date().toISOString()} ${line}`));
  ensureWorkspaces(o.config.workspacesDir, o.config.teammates);
  migrate(o.store.db);
  const now = () => clock.now();
  const feed = new Feed(o.store.db, now);
  const uploads = new Uploads(join(o.config.home, "uploads"));
  const kv = new Kv(o.store.db);
  const ledger = new TaskLedger(o.store.db, now);
  const schedules = new ScheduleLedger(o.store.db, now);
  const timeZone = o.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const desktop = new DesktopAdapter((title, body) => feed.emit({ type: "notify", id: crypto.randomUUID(), title, body }));
  const router = new RouterChannel(feed, kv, [desktop, ...(o.adapters ?? [])]);
  const decisions = new Decisions({ feed, router, store: o.store, ledger, kv, clock, log });
  // SDK hosts freeze their worker roster at start. Late projects join the same
  // process lease; only the last loop to stop releases the underlying lock.
  let lease: Lock | null = null;
  let holders = 0;
  const store: HostStore = { ...o.store, lock() {
    lease ??= o.store.lock();
    if (!lease) return null;
    holders++;
    return { beat: at => lease!.beat(at), release() {
      if (--holders === 0) { lease!.release(); lease = null; }
    } };
  } };
  const host = createHost({ store, clock, log });
  const hosts: Host[] = [host];
  let started = false;
  // A v1 inbox can contain mixed Pi transcripts, memory and recent outbox text.
  // Keep its feed for display but never resume that inbox as an isolated chat.
  const inboxFor = (projectId?: string) => `domo:${projectId ?? "global"}`;
  let migrated = kv.get<number>("chat_isolation_start");
  if (migrated === null) {
    const lock = o.store.lock();
    try {
      o.store.tx(t => {
        if (!o.store.db.query("SELECT 1 FROM domo_feed WHERE project_id IS NOT NULL LIMIT 1").get()) {
          kv.set("chat_isolation_start", 0);
          return;
        }
        // Preserve unsent text as history before the cutoff. Replaying interrupted
        // tools in another session would lose the protection of their old journal.
        for (const { msg } of t.listUndelivered(DOMO_INBOX)) {
          router.record(msg, kv.get<string>(`msg_project:${msg.dedupeKey}`) ?? undefined);
        }
        for (const event of t.listEvents(DOMO_INBOX, { status: "in_run" })) {
          const projectId = (event.payload as { projectId?: string } | null)?.projectId;
          feed.add(`interrupted:${event.run}:${projectId ?? "global"}`, "notice",
            "A previous turn was interrupted during the chat upgrade. Check Tasks before resending.", { projectId });
        }
        const queued = t.listPending(DOMO_INBOX);
        for (const e of queued) {
          const { recent: _, ...payload } = e.payload as Record<string, unknown>;
          const inboxId = inboxFor(payload.projectId as string | undefined);
          if (!t.isAccepted(inboxId, e.source, e.dedupeKey)) {
            t.insertEvent({ ...e, id: crypto.randomUUID(), inboxId, payload, thread: "canvas:1", resume: null, status: "pending" });
          }
        }
        t.dropEvents(queued.map(e => e.id));
        kv.set("chat_isolation_start", feed.lastSeq());
      });
    } finally { lock?.release(); }
    migrated = kv.get<number>("chat_isolation_start")!;
  }
  const memory = migrated ? dirMemory(join(o.config.home, "chat-memory", "global")) : o.memory ?? dirMemory(join(o.config.home, "memory"));

  const legacy = legacyDrainWorkers(ledger, o.config.teammates, kv);
  const models = liveModels({ runtimes: o.runtimes, ...(o.classify ? { classify: o.classify } : {}) });
  const ctx = {
    host,
    store: o.store,
    clock,
    timeZone,
    config: o.config,
    ledger,
    schedules,
    kv,
    feed,
    uploads,
    desktop,
    router,
    decisions,
    memory,
    log,
    stallNudgeMs: o.stallNudgeMs ?? DEFAULT_STALL_NUDGE_MS,
  } as Ctx;
  ctx.workspaceGc = new WorkspaceGc(ctx, o.workspaceGc);
  const bash = new DomoBashManager(ctx, o.bash);
  const canvases = new Map<string | undefined, Canvas>();
  ctx.canvasFor = (projectId) => {
    const existing = canvases.get(projectId);
    if (existing) return existing;
    const owner = started ? createHost({ store, clock, log }) : host;
    const scoped: Ctx = projectId
      ? { ...ctx, projectId, host: owner, memory: dirMemory(join(o.config.home, "chat-memory", projectId)) }
      : ctx;
    const chat = new Canvas(scoped, migrated);
    const inbox = projectId || migrated ? inboxFor(projectId) : DOMO_INBOX;
    decisions.watchInbox(inbox);
    scoped.domo = owner.agent({
      name: DOMO_INBOX,
      description: "The front of house: talks with the user and directs kitchen teammates.",
      inbox,
      runtime: beforeRun(replyFallback(models.runtimes.domo), input => {
        decisions.runStarted(input);
        if (projectId) input.resident += "\n\n" + scoped.projectContext(projectId).text;
      }),
      onRunEnd({ runId }) {
        decisions.runEnded(runId);
        // Discard text streamed after the last notify.
        chat.setActivity(null);
        if (chat.typing === "") return;
        chat.typing = "";
        feed.emit({ type: "typing_end", projectId });
      },
      tools: builtins => domoTools(scoped, builtins, domoBashTools(scoped, bash, () => models.classify)),
      policy: { rules: [protectBrowseHome(o.config.home, o.config.workspacesDir)] },
      session: {
        async prepare() {
          const dir = join(ctx.config.workspacesDir, "domo");
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          chmodSync(dir, 0o700);
          return { workdir: dir };
        },
      },
      memory: scoped.memory,
      channel: { deliver: m => router.deliver(m, projectId) },
      // Replies are the conversation; they are not paced like unsolicited messages.
      rate: { maxMsgs: 1_000_000, windowMs: 60_000, minIntervalMs: 0 },
      debounceMs: o.config.debounceMs.domo,
    });
    scoped.domo.activity(a => chat.front(a));
    canvases.set(projectId, chat);
    if (started) { hosts.push(owner); owner.start(); }
    return chat;
  };
  const canvas = ctx.canvasFor();
  const pi = o.pi ?? NO_PI;
  const codex = o.codex ?? NO_CODEX;
  ctx.coders = coderSpecs(ctx, { pi: pi.runtime, codex: codex.runtime }, legacy).map((spec) => host.agent(spec));
  const sync = new Sync(ctx, canvases);
  const { context, ...projects } = projectRegistry(o.store.db, o.config, now, (projects) => feed.emit({ type: "projects", projects }), () => sync.publish());
  ctx.projectContext = context;
  for (const project of projects.list()) ctx.canvasFor(project.id);

  // Registered before any client, so a reply clears the line before it reaches them.
  feed.subscribe((e) => {
    if (e.type === "feed" && e.item.kind === "domo") {
      decisions.bubblePublished();
      const chat = canvases.get(e.item.projectId);
      if (chat) { chat.typing = ""; chat.setActivity(null); }
    }
  });
  const agents = (): Agent[] => [...Array.from(canvases.values(), c => c.ctx.domo), ...ctx.coders];
  const answerCall = (card: DecisionCard, verdict: "approve" | "deny", a: { text?: string; via: string }) => {
    const callId = card.id.startsWith("call:") ? card.id.slice("call:".length) : card.id;
    const agent = agents().find((x) => x.name === card.agent);
    if (!agent) throw new Error(`No agent ${card.agent} for decision ${card.id}.`);
    const r = agent.answer(callId, { verdict, ...(a.text !== undefined ? { text: a.text } : {}), via: a.via });
    if (r.status === "dropped") throw new AlreadyDecided(`Decision ${card.id} is already settled.`);
    return { status: r.status };
  };
  decisions.register("call", {
    approve: (card, a) => answerCall(card, "approve", a),
    deny: (card, a) => answerCall(card, "deny", a),
    reply: (card, a) => answerCall(card, "approve", a),
  });
  decisions.register("task_budget", {
    approve: card => resumeBudget(ctx, card.taskId!, card.id),
    deny: card => discardTask(ctx, card.taskId!),
  });
  decisions.register("domo_bash", {
    approve: (card) => bash.approve(card),
    deny: (card) => bash.deny(card),
  });
  let unwatch: (() => void) | null = null;
  let timer: (() => void) | null = null;

  return {
    ctx,
    host,
    settings: liveSettings(ctx, settings(o.config.home, o.keysAtStart), models, o.rebuild, () => {
      pi.changed();
      codex.changed();
    }),

    /** `GET /pi`. */
    pi: () => pi.status.get(),
    /** `GET /codex`. */
    codex: () => codex.status.get(),
    canvas,
    canvases,
    projects,
    desktop,
    get domo() {
      return ctx.domo;
    },
    get coders() {
      return ctx.coders;
    },

    /** A message from the user (`POST /send`), with files from `upload` and optional `artifactRef`. */
    send(text: string, origin: Origin = { channel: "desktop" }, trusted = true, attachments: Attachment[] = [], artifactRef?: ArtifactRef, projectId?: string): void {
      if (projectId !== undefined) requireActiveProject(o.store.db, projectId);
      ctx.canvasFor(projectId).user(text, origin, { trusted, attachments, ...(artifactRef ? { artifactRef } : {}) });
    },

    /** `POST /uploads`: a file to attach to a message. */
    upload(name: string, bytes: Uint8Array): Attachment {
      return onWire(uploads.save(name, bytes));
    },

    /** An upload by id, with where it is on disk: for `/send` and `GET /uploads/:id`. */
    attachment(id: string): Stored | null {
      return uploads.get(id);
    },

    /** Settles any open decision card (`POST /decisions/:id`). */
    async decide(id: string, answer: DecideBody, via = "domo-ui"): Promise<unknown> {
      const r = await decisions.settle(id, answer, { via });
      await sync.pass();
      return r;
    },

    /** The experimental MCP endpoints refuse with a pointer to the switch until Settings turns it on. */
    requireMcp(): void {
      if (!ctx.config.experimental.mcp) {
        throw new Error("Domo's MCP access is off. Turn on Settings → Computer → Experimental → MCP access in the Domo app.");
      }
    },

    /** `POST /decisions/:id/answer`: an MCP client replies to a card the chat may settle; card-only ones are refused. */
    async answer(id: string, text: string): Promise<unknown> {
      this.requireMcp();
      const r = await decisions.settle(id, { outcome: "reply", text }, { via: "mcp", fromChat: true });
      await sync.pass();
      return r;
    },

    /** `GET /tasks`: the teammates and tasks, as domo's `inspect_tasks` sees them. */
    inspectTasks(includeClosed: boolean): TasksInspection {
      this.requireMcp();
      return {
        teammates: ctx.config.teammates.map((t) => ({ name: t.name, runtime: t.runtime, description: t.description?.trim() || null })),
        tasks: inspect(ctx, { includeClosed }),
      };
    },

    /** `POST /tasks`: a task from an MCP client; it reports to the feed and desktop, not to domo. */
    async dispatchTask(b: DispatchBody): Promise<DispatchResult> {
      this.requireMcp();
      const attachments = forwarded(ctx, b.attachments);
      const r = dispatch(ctx, {
        id: newTaskId(),
        title: b.title.trim(),
        instruction: b.instruction,
        ...(b.worker !== undefined ? { worker: b.worker } : {}),
        attachments,
        origin: { channel: "desktop" },
        via: "mcp",
      });
      await sync.pass();
      return r;
    },

    /** `POST /tasks/:id/append`: a follow-up from an MCP client, with the same rules as domo's `append_task`. */
    async appendTask(taskId: string, b: AppendBody): Promise<AppendResult> {
      this.requireMcp();
      const r = await appendTo(ctx, {
        taskId,
        instruction: b.instruction,
        ...(b.interrupt !== undefined ? { interrupt: b.interrupt } : {}),
        attachments: forwarded(ctx, b.attachments),
        key: `append:mcp:${taskId}:${crypto.randomUUID()}`,
      });
      await sync.pass();
      return r;
    },

    /** Completes an `in_review` task (`POST /tasks/:id/complete`). */
    async completeTask(taskId: string): Promise<unknown> {
      const r = completeTask(ctx, taskId);
      await sync.pass();
      return r;
    },

    /** Discards an open task directly (`POST /tasks/:id/discard`). */
    async discardTask(taskId: string): Promise<unknown> {
      const r = await discardTask(ctx, taskId);
      await sync.pass();
      return r;
    },

    /** Resumes a paused active task (`POST /tasks/:id/continue`). */
    async continueTask(taskId: string, instruction?: string): Promise<unknown> {
      const r = await continueTask(ctx, taskId, instruction);
      await sync.pass();
      return r;
    },

    /** Cancels an active schedule (`POST /schedules/:id/cancel`). */
    async cancelSchedule(id: string): Promise<{ cancelled: true }> {
      const outcome = schedules.cancel(id);
      if (outcome === "not_found") throw new ScheduleNotFound(id);
      if (outcome === "inactive") throw new Error(`Schedule ${id} is already ${schedules.get(id)!.status}.`);
      await sync.pass();
      return { cancelled: true };
    },

    state(): StateSnapshot {
      return {
        feed: feed.recent(200),
        openDecisions: feed.open("decision").map(({ key: _, ...item }) => item),
        tasks: sync.tasks(),
        schedules: sync.schedules(),
        projects: projects.list(),
        projectChat: true,
        projectStreams: Object.fromEntries([...canvases].flatMap(([id, c]) => id && (c.typing || c.activity)
          ? [[id, { typing: c.typing, activity: c.activity }]] : [])),
        typing: canvas.typing,
        ...(canvas.activity ? { activity: canvas.activity } : {}),
      };
    },

    taskView(id: string) {
      const task = ledger.get(id);
      return task ? taskView(task) : null;
    },

    /** `GET /feed`: older history, a page at a time. */
    history(before: number | null, limit: number, projectId?: string | null): FeedPage {
      if (projectId != null) projects.requireExists(projectId);
      return feed.page(before, limit, projectId);
    },

    subscribe(fn: (e: ServerEvent) => void): () => void {
      return feed.subscribe(fn);
    },

    sync: () => sync.pass(),
    get syncPasses() {
      return sync.passes;
    },

    start(): void {
      host.start();
      started = true;
      unwatch = host.watch(() => void sync.pass());
      const tick = () => {
        void sync.pass();
        timer = clock.setTimer(SYNC_EVERY_MS, tick);
      };
      tick();
    },

    /** Only a managed restart needs an idle reservation. Explicit shutdown
     * still terminates child processes even if they are busy. */
    prepareRestart(): boolean {
      if ([...canvases.values()].some(c => c.typing || c.activity) || agents().some(coderBusy)) return false;
      if (ledger.list().some(t => t.status !== "in_review") || kv.prefix("close_pending:").length) return false;
      return bash.prepareRestart();
    },

    async stop(): Promise<void> {
      unwatch?.();
      timer?.();
      sync.stop();
      await ctx.workspaceGc.stop();
      await bash.stop();
      started = false;
      await Promise.all(hosts.map(h => h.stop()));
      await Promise.all([pi.stop(), codex.stop()]);
      decisions.stop();
      host.close();
    },
  };
}

function beforeRun(inner: AgentRuntime, start: (input: RunInput) => void): AgentRuntime {
  return inner.kind === "harness"
    ? { kind: "harness", run(input) { start(input); return inner.run(input); } }
    : { kind: "kernel", run(input) { start(input); return inner.run(input); } };
}
