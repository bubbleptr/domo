import { join } from "node:path";
import { createHost, dirMemory, systemClock, type Agent, type Clock, type HarnessRuntime, type Memory, type PolicyConfig } from "@aoa-dev/sdk";
import type { SqliteStore } from "@aoa-dev/sdk";
import type { DomoConfig } from "../config.ts";
import type { Origin } from "../domain/task.ts";
import { Feed } from "../infra/feed.ts";
import { ghCli, ghList, ghRead, type GitHubListPort, type GitHubPrPort, type GitHubReadPort } from "../infra/github.ts";
import { Uploads, onWire, type Stored } from "../infra/uploads.ts";
import { Kv, ScheduleLedger, TaskLedger, migrate } from "../infra/tables.ts";
import { DesktopAdapter } from "../channels/desktop.ts";
import { RouterChannel, type Adapter } from "../channels/router.ts";
import { AlreadyDecided, type DecisionCard } from "../domain/decision.ts";
import { type Attachment, type DecideBody, type FeedPage, type ServerEvent, type StateSnapshot } from "../protocol.ts";
import { Canvas } from "./canvas.ts";
import { Decisions } from "./decisions.ts";
import { replyFallback } from "./reply.ts";
import { settings } from "./settings.ts";
import { DOMO_INBOX, DEFAULT_APPROVAL_HOLD_MS, DEFAULT_STALL_NUDGE_MS, type Ctx } from "./context.ts";
import { domoTools } from "./domo-tools.ts";
import { coderSpecs, legacyDrainWorkers, verifierSpec } from "./kitchen.ts";
import { Sync } from "./sync.ts";
import { appendTo, continueTask, finish } from "./tasks.ts";

import { liveModels, liveSettings, type Models, type Runtimes } from "./live-config.ts";
import { flushReceiptsForMessage } from "./pending-receipts.ts";
import { ScheduleNotFound } from "./schedules.ts";
import { CODEX_UNAVAILABLE } from "./setup.ts";
import type { CodexStatus } from "../codex/status.ts";

export type { Runtimes };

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
  /** Judges the kitchen's medium-risk calls; without it they all wait for the user. */
  classify?: PolicyConfig["classify"];
  /** Builds the models for a config Settings saved, with their keys as they are now; without it a model change needs a restart. */
  rebuild?: (config: DomoConfig) => Models;
  codex?: CodexParts;
  /** GitHub PR adapter (`gh` CLI in production; injectable fake in tests). */
  github?: GitHubPrPort;
  githubRead?: GitHubReadPort;
  githubList?: GitHubListPort;
  /** Minimum interval between `gh pr view` polls per `in_review` task. */
  prPollIntervalMs?: number;
  /** How long a pending tool approval keeps a coder reserved before queued tasks may claim it. */
  approvalHoldMs?: number;
  /** How long a silent idle turn waits before receiving one bounded auto-nudge. */
  stallNudgeMs?: number;
  /** Default IANA timezone for local-time schedules and user event timestamps. */
  timeZone?: string;
};

/** How often the sync pass runs without a store change, for idle rollover and retried closes. */
const SYNC_EVERY_MS = 60_000;

export type Domod = ReturnType<typeof createDomod>;

export function createDomod(o: DomodOptions) {
  const clock = o.clock ?? systemClock;
  const log = o.log ?? ((line: string) => console.error(`${new Date().toISOString()} ${line}`));
  migrate(o.store.db);
  const now = () => clock.now();
  const feed = new Feed(o.store.db, now);
  const uploads = new Uploads(join(o.config.home, "uploads"));
  const kv = new Kv(o.store.db);
  const ledger = new TaskLedger(o.store.db, now);
  const schedules = new ScheduleLedger(o.store.db, now);
  const timeZone = o.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const desktop = new DesktopAdapter((title, body) => feed.emit({ type: "notify", id: crypto.randomUUID(), title, body }));
  const router = new RouterChannel(feed, kv, [desktop, ...(o.adapters ?? [])], (m) => flushReceiptsForMessage(ctx, m.dedupeKey));
  const decisions = new Decisions(feed, router);
  const host = createHost({ store: o.store, clock, log });
  const memory = o.memory ?? dirMemory(join(o.config.home, "memory"));

  const legacy = legacyDrainWorkers(ledger, o.config.teammates);
  const piNames = [
    ...o.config.teammates.filter((t) => t.runtime === "pi").map((t) => t.name),
    ...legacy.filter((w) => w.runtime === "pi").map((w) => w.name),
  ];
  const models = liveModels(
    { runtimes: o.runtimes, ...(o.classify ? { classify: o.classify } : {}) },
    piNames,
  );
  const github = o.github ?? ghCli(undefined, log);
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
    github,
    githubRead: o.githubRead ?? ghRead,
    githubList: o.githubList ?? ghList,
    desktop,
    router,
    decisions,
    memory,
    log,
    approvalHoldMs: o.approvalHoldMs ?? DEFAULT_APPROVAL_HOLD_MS,
    stallNudgeMs: o.stallNudgeMs ?? DEFAULT_STALL_NUDGE_MS,
    ...(models.classify ? { classify: models.classify } : {}),
  } as Ctx;
  const canvas = new Canvas(ctx);

  ctx.domo = host.agent({
    name: DOMO_INBOX,
    description: "The front of house: talks with the user and runs the kitchen.",
    inbox: DOMO_INBOX,
    runtime: replyFallback(models.runtimes.domo),
    tools: (builtins) => domoTools(ctx, builtins),
    memory,
    channel: router,
    // Replies are the conversation; they are not paced like unsolicited messages.
    rate: { maxMsgs: 1_000_000, windowMs: 60_000, minIntervalMs: 0 },
    debounceMs: o.config.debounceMs.domo,
  });
  const codex = o.codex ?? NO_CODEX;
  ctx.coders = coderSpecs(ctx, { pi: models.runtimes.coder, codex: codex.runtime }, legacy).map((spec) => host.agent(spec));
  ctx.verifier = host.agent(verifierSpec(ctx, models.runtimes.verifier));
  const sync = new Sync(ctx, canvas, o.prPollIntervalMs);
  ctx.deferPrPoll = (id) => sync.deferPrPoll(id);

  let typing = "";
  // Registered before any client, so a reply clears the line before it reaches them.
  feed.subscribe((e) => {
    if (e.type === "feed" && e.item.kind === "domo") sync.setActivity(null);
  });
  ctx.domo.activity((a) => {
    sync.front(a);
    if (a.kind !== "text") return;
    typing += a.delta;
    feed.emit({ type: "typing", delta: a.delta });
  });

  const agents = (): Agent[] => [ctx.domo, ...ctx.coders, ctx.verifier];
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
  decisions.register("receipt", {
    approve: (card) => finish(ctx, card.taskId!, "merge"),
    deny: (card) => finish(ctx, card.taskId!, "discard"),
    reply: (card, a) =>
      appendTo(ctx, {
        taskId: card.taskId!,
        instruction: a.text.trim() || "The user sent this back without a note: look at the receipt again and improve it.",
        trusted: true,
        key: `rework-ui:${card.taskId}:${crypto.randomUUID()}`,
        kind: "rework",
      }),
  });
  let unwatch: (() => void) | null = null;
  let timer: (() => void) | null = null;

  return {
    ctx,
    host,
    settings: liveSettings(ctx, settings(o.config.home, o.keysAtStart), models, o.rebuild, codex.changed),

    /** `GET /codex`. */
    codex: () => codex.status.get(),
    canvas,
    desktop,
    get domo() {
      return ctx.domo;
    },
    get coders() {
      return ctx.coders;
    },
    get verifier() {
      return ctx.verifier;
    },

    /** A message from the user (`POST /send`, an IM), with files from `upload`. */
    send(text: string, origin: Origin = { channel: "desktop" }, trusted = true, attachments: Attachment[] = []): void {
      canvas.user(text, origin, { trusted, attachments });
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

    /** Discards an open task directly (`POST /tasks/:id/discard`). */
    async discardTask(taskId: string): Promise<unknown> {
      const r = await finish(ctx, taskId, "discard");
      await sync.pass();
      return r;
    },

    /** Resumes a paused active or verifying task (`POST /tasks/:id/continue`). */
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
        typing,
        ...(sync.activity !== null ? { activity: sync.activity } : {}),
      };
    },

    /** `GET /feed`: older history, a page at a time. */
    history(before: number | null, limit: number): FeedPage {
      return feed.page(before, limit);
    },

    subscribe(fn: (e: ServerEvent) => void): () => void {
      return feed.subscribe((e) => {
        if (e.type === "feed" && e.item.kind === "domo") typing = "";
        fn(e);
      });
    },

    sync: () => sync.pass(),
    get syncPasses() {
      return sync.passes;
    },

    start(): void {
      host.start();
      unwatch = host.watch(() => void sync.pass());
      const tick = () => {
        void sync.pass();
        timer = clock.setTimer(SYNC_EVERY_MS, tick);
      };
      tick();
    },

    async stop(): Promise<void> {
      unwatch?.();
      timer?.();
      sync.stop();
      await host.stop();
      await codex.stop();
      host.close();
    },
  };
}
