import type { Agent, PendingCall, RunActivity } from "@aoa-dev/sdk";
import { LAST_ORIGIN } from "../channels/router.ts";
import type { Origin } from "../domain/task.ts";
import type { ApprovalCard } from "../protocol.ts";
import type { Canvas } from "./canvas.ts";
import { errorText, taskOfSession, type Ctx } from "./context.ts";
import { closeTaskSessions } from "./tasks.ts";
import { Pulse, toolLabel } from "./pulse.ts";

export const cardKey = (callId: string) => `card:${callId}`;

function cardBody(p: PendingCall, title: string | null): string {
  const args = (p.args ?? {}) as Record<string, unknown>;
  const where = title ? `${title}: ` : "";
  if (p.kind === "question") return `${where}${String(args.question ?? args.text ?? JSON.stringify(args))}`;
  if (p.kind === "admit") return `${where}let the coder read input from outside?`;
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
  private readonly pulse: Pulse;
  /** domo's step in flight, as the status line shows it. */
  activity: string | null = null;
  /** How many passes have run; a pass that wakes itself would show here. */
  passes = 0;

  constructor(
    private readonly ctx: Ctx,
    private readonly canvas: Canvas,
  ) {
    this.pulse = new Pulse(ctx);
    for (const agent of this.kitchen()) {
      agent.activity((a, run) => {
        if (this.pulse.take(a, run)) this.publish();
      });
    }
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

  /** Sends the task list if it changed since it was last sent. */
  publish(): void {
    const tasks = this.pulse.views();
    const json = JSON.stringify(tasks);
    if (json === this.lastTasks) return;
    this.lastTasks = json;
    this.ctx.feed.emit({ type: "tasks", tasks });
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
      for (const p of agent.read.pending()) {
        pendingIds.add(p.callId);
        if (ctx.feed.byKey(cardKey(p.callId))) continue;
        const task = taskOfSession(ctx, agent, p.sessionId);
        const data: ApprovalCard = {
          callId: p.callId,
          agent: agent.name,
          kind: p.kind,
          tool: p.tool,
          args: p.args,
          taskId: task?.id ?? null,
          title: task?.title ?? null,
          repo: task?.repo ?? null,
        };
        const origin = task?.origin ?? ctx.kv.get<Origin>(LAST_ORIGIN) ?? { channel: "desktop" };
        await ctx.router.card(cardKey(p.callId), "approval", cardBody(p, task?.title ?? null), data, origin);
        // A coder waiting on the user holds the task; the verifier waiting on a check's approval leaves it verifying.
        if (task && task.status === "active" && agent !== ctx.verifier) ctx.ledger.update(task.id, { status: "awaiting_user" });
      }
    }
    for (const card of ctx.feed.open("approval")) {
      const data = card.data as ApprovalCard;
      if (pendingIds.has(data.callId)) continue;
      ctx.feed.resolve(card.key);
    }
    for (const task of ctx.ledger.list()) {
      const coder = ctx.coders.find((c) => c.name === task.worker);
      if (!coder) continue;
      const sessionId = coder.read.sessionFor(task.id);
      const waiting = sessionId !== null && coder.read.pending().some((p) => p.sessionId === sessionId);
      if (task.status === "awaiting_user" && !waiting) ctx.ledger.update(task.id, { status: "active" });
      if (coder.read.events({ status: "dead" }).some((e) => e.thread === task.id)) {
        ctx.ledger.update(task.id, { status: "dead" });
        ctx.feed.add(`dead:${task.id}`, "notice", `${task.title} failed three times in a row and stopped. Its branch ${task.branch} is kept.`);
      }
    }
    for (const task of ctx.ledger.list({ includeClosed: true }).filter((t) => t.closePending)) await closeTaskSessions(ctx, task);
    await this.canvas.maybeRoll();

    // A run that ended without a word, or was stopped mid-call, leaves no step in flight.
    if (ctx.domo.read.events({ status: "in_run" }).length === 0) this.setActivity(null);
    await this.pulse.count();
    this.publish();
  }
}
