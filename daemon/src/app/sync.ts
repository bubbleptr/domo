import type { Agent, PendingCall, RunActivity } from "@aoa-dev/sdk";
import { LAST_ORIGIN } from "../channels/router.ts";
import { callDecisionId, type DecisionCard } from "../domain/decision.ts";
import type { Origin } from "../domain/task.ts";
import type { ScheduleView } from "../protocol.ts";
import type { Canvas } from "./canvas.ts";
import { errorText, taskOfSession, verifyThread, type Ctx } from "./context.ts";
import { closeTaskSessions, scheduleQueued } from "./tasks.ts";
import { asPrAdmission, DEFAULT_PR_POLL_MS, PrWatch } from "./pr-watch.ts";
import { Pulse, toolLabel } from "./pulse.ts";
import { flushDuePendingReceipts } from "./pending-receipts.ts";
import { ScheduleRunner, scheduleView } from "./schedules.ts";
import { hasDeadEvent, reconcileStalled } from "./stall.ts";

function cardBody(p: PendingCall, title: string | null): string {
  const args = (p.args ?? {}) as Record<string, unknown>;
  const where = title ? `${title}: ` : "";
  if (p.kind === "question") return `${where}${String(args.question ?? args.text ?? JSON.stringify(args))}`;
  if (p.kind === "admit") {
    const source = typeof args.from === "string" && args.from ? ` from ${args.from}` : "";
    const chars = Array.from(typeof args.preview === "string" ? args.preview : "");
    const preview = chars.length > 200 ? `${chars.slice(0, 199).join("")}…` : chars.join("");
    return `${where}Allow the coder to read external input${source}?${preview ? `\n${preview}` : ""}`;
  }
  const detail = typeof args.command === "string" ? args.command : JSON.stringify(args);
  const extra = grants(args.permissions);
  return `${where}${p.tool} ${detail.length > 300 ? `${detail.slice(0, 297)}...` : detail}${extra.length ? ` (${extra.join(", ")})` : ""}`;
}

type Permissions = {
  network?: { enabled?: boolean | null } | null;
  fileSystem?: { read?: string[] | null; write?: string[] | null; entries?: { access?: string; path?: { type?: string; path?: string } }[] } | null;
};

/** What a Codex command asks beyond its sandbox, shortly: `+ network`, `+ write /path`. */
function grants(permissions: unknown): string[] {
  if (typeof permissions !== "object" || permissions === null) return [];
  const p = permissions as Permissions;
  const fs = p.fileSystem ?? {};
  const paths = [
    ...(fs.write ?? []).map((path) => `+ write ${path}`),
    ...(fs.read ?? []).map((path) => `+ read ${path}`),
    ...(fs.entries ?? []).flatMap((e) => (e.path?.type === "path" && e.access && e.access !== "deny" ? [`+ ${e.access} ${e.path.path}`] : [])),
  ];
  return [...(p.network?.enabled ? ["+ network"] : []), ...new Set(paths)];
}

/**
 * Everything domod derives from the store after a change: approval and question cards straight from the kitchen
 * (spec §4.3, bypassing the model), task statuses that follow them, dead tasks, closes that found a run in flight,
 * the canvas rollover, and the live pulse of domo and the tasks. Idempotent; called after every commit and on a timer.
 */
export class Sync {
  private running: Promise<void> | null = null;
  private again = false;
  private lastTasks = "";
  private lastSchedules: string;
  private readonly pulse: Pulse;
  private readonly prWatch: PrWatch;
  private readonly scheduleRunner: ScheduleRunner;
  private receiptTimer: (() => void) | null = null;
  private holdTimer: (() => void) | null = null;
  private stallTimer: (() => void) | null = null;
  private scheduleTimer: (() => void) | null = null;
  /** domo's step in flight, as the status line shows it. */
  activity: string | null = null;
  /** How many passes have run; a pass that wakes itself would show here. */
  passes = 0;

  constructor(
    private readonly ctx: Ctx,
    private readonly canvas: Canvas,
    prPollIntervalMs = DEFAULT_PR_POLL_MS,
  ) {
    this.pulse = new Pulse(ctx);
    this.prWatch = new PrWatch(ctx, prPollIntervalMs);
    this.scheduleRunner = new ScheduleRunner(ctx, canvas);
    this.lastSchedules = JSON.stringify(this.schedules());
    for (const agent of this.kitchen()) {
      agent.activity((a, run) => {
        if (this.pulse.take(a, run)) this.publish();
      });
    }
  }

  deferPrPoll(taskId: string): void {
    this.prWatch.defer(taskId);
  }

  stop(): void {
    this.receiptTimer?.();
    this.receiptTimer = null;
    this.holdTimer?.();
    this.holdTimer = null;
    this.stallTimer?.();
    this.stallTimer = null;
    this.scheduleTimer?.();
    this.scheduleTimer = null;
  }

  /** domo's activity: a tool call names what it does until domo speaks or starts something else. */
  front(a: RunActivity): void {
    if (a.kind === "text") this.setActivity(null);
    else if (a.kind === "tool_start") this.setActivity(toolLabel(a.tool, a.args));
    else if (a.kind === "reasoning" && this.activity === null) this.setActivity("Thinking");
  }

  setActivity(label: string | null): void {
    if (label === this.activity) return;
    this.activity = label;
    this.ctx.feed.emit({ type: "activity", label });
  }

  /** The task list as clients see it. */
  tasks() {
    return this.pulse.views();
  }

  /** Armed schedules as clients see them, sorted by `nextRunAt`. */
  schedules(): ScheduleView[] {
    return this.ctx.schedules.list().map(scheduleView);
  }

  /** Sends the task list and active schedules if either changed since it was last sent. */
  publish(): void {
    const tasks = this.pulse.views();
    const json = JSON.stringify(tasks);
    if (json !== this.lastTasks) {
      this.lastTasks = json;
      this.ctx.feed.emit({ type: "tasks", tasks });
    }
    const schedules = this.schedules();
    const schedulesJson = JSON.stringify(schedules);
    if (schedulesJson !== this.lastSchedules) {
      this.lastSchedules = schedulesJson;
      this.ctx.feed.emit({ type: "schedules", schedules });
    }
  }

  /** Runs a pass; a call during a pass schedules one more after it. */
  pass(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.once();
        } while (this.again);
      } catch (err) {
        this.ctx.log(`sync failed: ${errorText(err)}`);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private kitchen(): Agent[] {
    return [...this.ctx.coders, this.ctx.verifier];
  }

  private async once(): Promise<void> {
    const { ctx } = this;
    this.passes++;
    const pendingIds = new Set<string>();
    for (const agent of this.kitchen()) {
      for (const p of agent.read.pending().map(asPrAdmission)) {
        pendingIds.add(p.callId);
        const id = callDecisionId(p.callId);
        if (ctx.decisions.get(id)) continue;
        const task = taskOfSession(ctx, agent, p.sessionId);
        const repo = task?.repo ?? null;
        const args = (p.args ?? {}) as Record<string, unknown>;
        const subtitle = [repo, agent.name].filter(Boolean).join(" · ") || null;
        const card: DecisionCard =
          p.kind === "question"
            ? {
                id,
                kind: "call",
                tag: "Question",
                tone: "active",
                subject: task?.title ?? agent.name,
                agent: agent.name,
                taskId: task?.id ?? null,
                repo,
                subtitle,
                offers: { reply: { label: "Send" } },
                chatSettles: true,
                evidence: { kind: "generic", summary: String(args.question ?? args.text ?? JSON.stringify(args)) },
              }
            : {
                id,
                kind: "call",
                tag: "Approval",
                tone: "attention",
                subject: task?.title ?? agent.name,
                agent: agent.name,
                taskId: task?.id ?? null,
                repo,
                subtitle,
                offers: { approve: { label: "Allow" }, deny: { label: "Deny" } },
                chatSettles: false,
                evidence: { kind: "call", callKind: p.kind, tool: p.tool, args: p.args },
              };
        const origin = task?.origin ?? ctx.kv.get<Origin>(LAST_ORIGIN) ?? { channel: "desktop" };
        await ctx.decisions.raise({ card, body: cardBody(p, task?.title ?? null), origin });
        // A coder waiting on the user holds the task; the verifier waiting on a check's approval leaves it verifying.
        if (task && task.status === "active" && agent !== ctx.verifier) ctx.ledger.update(task.id, { status: "awaiting_user" });
      }
    }
    for (const item of ctx.decisions.open({ kind: "call" })) {
      const callId = item.data.id.startsWith("call:") ? item.data.id.slice("call:".length) : item.data.id;
      if (pendingIds.has(callId)) continue;
      ctx.decisions.resolve(item.data.id);
    }
    for (const task of ctx.ledger.list()) {
      if (
        task.status === "verifying" &&
        hasDeadEvent(ctx.verifier, verifyThread(task.id), ctx.verifier.read.sessionFor(verifyThread(task.id)))
      ) {
        ctx.ledger.update(task.id, { status: "dead" });
        ctx.router.notice(
          `dead:${task.id}`,
          "Domo · task stopped",
          `${task.title} failed verification three times in a row and stopped. Its branch ${task.branch} is kept.`,
        );
        continue;
      }
      const coder = task.worker === null ? undefined : ctx.coders.find((c) => c.name === task.worker);
      if (!coder) continue;
      const sessionId = coder.read.sessionFor(task.id);
      const waiting = sessionId !== null && coder.read.pending().some((p) => p.sessionId === sessionId);
      if (task.status === "awaiting_user" && !waiting) ctx.ledger.update(task.id, { status: "active" });
      if (hasDeadEvent(coder, task.id, sessionId)) {
        ctx.ledger.update(task.id, { status: "dead" });
        ctx.router.notice(`dead:${task.id}`, "Domo · task stopped", `${task.title} failed three times in a row and stopped. Its branch ${task.branch} is kept.`);
      }
    }
    for (const task of ctx.ledger.list({ includeClosed: true }).filter((t) => t.closePending)) await closeTaskSessions(ctx, task);
    const nextScheduleDue = this.scheduleRunner.pass();
    this.scheduleTimer?.();
    this.scheduleTimer =
      nextScheduleDue === null
        ? null
        : ctx.clock.setTimer(Math.max(0, nextScheduleDue - ctx.clock.now()), () => void this.pass());
    await this.prWatch.poll();
    const nextHoldDue = scheduleQueued(ctx);
    this.holdTimer?.();
    this.holdTimer =
      nextHoldDue === null
        ? null
        : ctx.clock.setTimer(Math.max(0, nextHoldDue - ctx.clock.now()), () => void this.pass());
    const nextReceiptDue = await flushDuePendingReceipts(ctx);
    this.receiptTimer?.();
    this.receiptTimer =
      nextReceiptDue === null
        ? null
        : ctx.clock.setTimer(Math.max(0, nextReceiptDue - ctx.clock.now()), () => void this.pass());
    const nextStallDue = await reconcileStalled(ctx);
    this.stallTimer?.();
    this.stallTimer =
      nextStallDue === null
        ? null
        : ctx.clock.setTimer(Math.max(0, nextStallDue - ctx.clock.now()), () => void this.pass());
    await this.canvas.maybeRoll();

    // A run that ended without a word, or was stopped mid-call, leaves no step in flight.
    if (ctx.domo.read.events({ status: "in_run" }).length === 0) this.setActivity(null);
    await this.pulse.count();
    this.publish();
  }
}
