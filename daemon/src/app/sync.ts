import type { PendingCall, RunActivity } from "@aoa-dev/sdk";
import { LAST_ORIGIN } from "../channels/router.ts";
import { callDecisionId, type DecisionCard } from "../domain/decision.ts";
import type { Origin } from "../domain/task.ts";
import type { ScheduleView } from "../protocol.ts";
import type { Canvas } from "./canvas.ts";
import { closePendingKey, errorText, taskOfSession, type Ctx } from "./context.ts";
import { closeTaskSessions, scheduleQueued } from "./tasks.ts";
import { Pulse, toolLabel } from "./pulse.ts";
import { ScheduleRunner, scheduleView } from "./schedules.ts";
import { hasDeadEvent, reconcileStalled, unackedDeadEvents } from "./stall.ts";

// JavaScript timers overflow signed 32-bit delays (~24.85 days) and clamp to 1ms, causing busy loops.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function cardBody(p: PendingCall, title: string | null): string {
  const args = (p.args ?? {}) as Record<string, unknown>;
  const where = title ? `${title}: ` : "";
  if (p.kind === "question") return `${where}${String(args.question ?? args.text ?? JSON.stringify(args))}`;
  const detail = typeof args.command === "string" ? args.command : JSON.stringify(args);
  return `${where}${p.tool} ${detail.length > 300 ? `${detail.slice(0, 297)}...` : detail}`;
}

/**
 * Everything domod derives from the store after a change: question/decision cards from teammates, task statuses
 * that follow them, dead tasks, closes that found a run in flight, the canvas rollover, and the live pulse of
 * domo and the tasks. Idempotent; called after every commit and on a timer.
 */
export class Sync {
  private running: Promise<void> | null = null;
  private again = false;
  private lastTasks = "";
  private lastSchedules: string;
  private readonly pulse: Pulse;
  private readonly scheduleRunner: ScheduleRunner;
  private stallTimer: (() => void) | null = null;
  private scheduleTimer: (() => void) | null = null;
  /** domo's step in flight, as the status line shows it. */
  activity: string | null = null;
  /** How many passes have run; a pass that wakes itself would show here. */
  passes = 0;

  constructor(
    private readonly ctx: Ctx,
    private readonly canvas: Canvas,
  ) {
    this.pulse = new Pulse(ctx);
    this.scheduleRunner = new ScheduleRunner(ctx, canvas);
    this.lastSchedules = JSON.stringify(this.schedules());
    for (const agent of this.ctx.coders) {
      agent.activity((a, run) => {
        if (this.pulse.take(a, run)) this.publish();
      });
    }
  }

  private armTimer(prev: (() => void) | null, dueAt: number | null): (() => void) | null {
    prev?.();
    if (dueAt === null) return null;
    const delay = Math.min(Math.max(0, dueAt - this.ctx.clock.now()), MAX_TIMER_DELAY_MS);
    return this.ctx.clock.setTimer(delay, () => void this.pass());
  }

  stop(): void {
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

  private async once(): Promise<void> {
    const { ctx } = this;
    this.passes++;
    const pendingIds = new Set<string>();
    for (const agent of ctx.coders) {
      for (const p of agent.read.pending()) {
        pendingIds.add(p.callId);
        const id = callDecisionId(p.callId);
        if (ctx.decisions.get(id)) continue;
        const task = taskOfSession(ctx, agent, p.sessionId);
        const args = (p.args ?? {}) as Record<string, unknown>;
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
                subtitle: agent.name,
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
                subtitle: agent.name,
                offers: { approve: { label: "Allow" }, deny: { label: "Deny" } },
                chatSettles: false,
                evidence: { kind: "call", callKind: p.kind === "harness" ? "harness" : "approval", tool: p.tool, args: p.args },
              };
        const origin = task?.origin ?? ctx.kv.get<Origin>(LAST_ORIGIN) ?? { channel: "desktop" };
        await ctx.decisions.raise({ card, body: cardBody(p, task?.title ?? null), origin });
        if (task && task.status === "active") ctx.ledger.update(task.id, { status: "awaiting_user" });
      }
    }
    for (const item of ctx.decisions.open({ kind: "call" })) {
      const callId = item.data.id.startsWith("call:") ? item.data.id.slice("call:".length) : item.data.id;
      if (pendingIds.has(callId)) continue;
      ctx.decisions.resolve(item.data.id);
    }
    for (const task of ctx.ledger.list()) {
      const coder = task.worker === null ? undefined : ctx.coders.find((c) => c.name === task.worker);
      if (!coder) continue;
      const sessionId = coder.read.sessionFor(task.id);
      const waiting = sessionId !== null && coder.read.pending().some((p) => p.sessionId === sessionId);
      if (task.status === "awaiting_user" && !waiting) ctx.ledger.update(task.id, { status: "active" });
      if (hasDeadEvent(ctx, coder, task.id, sessionId, task.id)) {
        const dead = unackedDeadEvents(ctx, coder, task.id, sessionId, task.id);
        ctx.ledger.update(task.id, { status: "dead" });
        const deadId = dead.at(-1)?.id ?? "dead";
        ctx.router.notice(`dead:${task.id}:${deadId}`, "Domo · task stopped", `${task.title} failed three times in a row and stopped.`);
      }
    }
    for (const { key } of ctx.kv.prefix<boolean>("close_pending:")) {
      const taskId = key.slice("close_pending:".length);
      const task = ctx.ledger.get(taskId);
      if (task) await closeTaskSessions(ctx, task);
      else ctx.kv.delete(closePendingKey(taskId));
    }
    const nextScheduleDue = this.scheduleRunner.pass();
    this.scheduleTimer = this.armTimer(this.scheduleTimer, nextScheduleDue);
    scheduleQueued(ctx);
    const nextStallDue = reconcileStalled(ctx);
    this.stallTimer = this.armTimer(this.stallTimer, nextStallDue);
    await this.canvas.maybeRoll();

    // A run that ended without a word, or was stopped mid-call, leaves no step in flight.
    if (ctx.domo.read.events({ status: "in_run" }).length === 0) this.setActivity(null);
    this.pulse.prune();
    this.publish();
  }
}
