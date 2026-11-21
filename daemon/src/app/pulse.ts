import type { Event, RunActivity, RunRecord } from "@aoa-dev/sdk";
import { isOpen, type TaskRecord } from "../domain/task.ts";
import { taskView, type TaskPulse, type TaskView } from "../protocol.ts";
import { reviewReadKey, type Ctx } from "./context.ts";
import { stoppedError, taskIdleState } from "./stall.ts";

const clip = (s: string, max: number) => (s.length > max ? `…${s.slice(-(max - 1))}` : s);
const str = (v: unknown, max = 60) => (typeof v === "string" && v.trim() !== "" ? clip(v.trim(), max) : null);

/**
 * A short line for a tool call, built from a few named arguments only: never a shell command, a file's content or a
 * message. Null for calls with nothing to show (domo answering, its memory and timers).
 */
export function toolLabel(tool: string, args: unknown): string | null {
  const a = (args ?? {}) as Record<string, unknown>;
  const at = str(a.path);
  switch (tool) {
    case "read":
      return `Reading ${at ?? "a file"}`;
    case "grep": {
      const pattern = str(a.pattern, 30);
      return `Searching ${at ?? "files"}${pattern ? ` for “${pattern}”` : ""}`;
    }
    case "find":
      return `Looking for files in ${at ?? "workspace"}`;
    case "ls":
      return `Listing ${at ?? "files"}`;
    case "write":
    case "edit":
      return `Editing ${at ?? "a file"}`;
    case "bash":
      return "Running a command";
    case "bash_status":
      return "Checking a background command";
    case "bash_kill":
      return "Stopping a background command";
    case "submit_for_review":
      return "Submitting for review";
    case "complete_task":
      return "Completing the task";
    case "dispatch_task":
      return `Dispatching ${str(a.title) ?? "a task"}`;
    case "append_task":
      return "Passing word to a task";
    case "inspect_tasks":
      return "Checking on the tasks";
    case "list_decisions":
      return "Checking open decisions";
    case "settle_decision":
      return a.outcome === "approve" ? "Settling a decision" : a.outcome === "deny" ? "Declining a decision" : "Replying to a decision";
    case "discard_task":
      return "Discarding a task";
    case "create_schedule":
      return "Setting a schedule";
    case "list_schedules":
      return "Checking schedules";
    case "cancel_schedule":
      return "Cancelling a schedule";
    case "fetch_url":
      return "Reading a web page";
    default:
      return null;
  }
}

/**
 * The live side of the task list: the step each teammate run is on (activity is not stored).
 */
export class Pulse {
  /** The tool in flight, by run. */
  private doing = new Map<string, { callId: string; tool: string; label: string }>();

  constructor(private readonly ctx: Ctx) {}

  /** Takes a teammate's activity; true when the task list changed. */
  take(a: RunActivity, run: { runId: string; sessionId: string }): boolean {
    if (a.kind === "tool_start") {
      this.doing.set(run.runId, { callId: a.callId, tool: a.tool, label: toolLabel(a.tool, a.args) ?? a.tool });
      return true;
    }
    if (a.kind !== "tool_end" || this.doing.get(run.runId)?.callId !== a.callId) return false;
    this.doing.delete(run.runId);
    return true;
  }

  private sessions(t: TaskRecord): string[] {
    const coder = t.worker === null ? undefined : this.ctx.coders.find((c) => c.name === t.worker);
    const sid = coder?.read.sessionFor(t.id);
    return typeof sid === "string" ? [sid] : [];
  }

  private runs(): { agentName: string; run: RunRecord }[] {
    const open = this.ctx.ledger.list();
    if (open.length === 0) return [];
    const since = Math.min(...open.map((t) => t.createdAt));
    return this.ctx.coders.flatMap((a) => a.read.runs({ since }).map((run) => ({ agentName: a.name, run })));
  }

  /** Threads with a ready (non-paused) pending batch in each teammate's inbox. */
  private readyPendingByAgent(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const a of this.ctx.coders) {
      const pending = a.read.events({ status: "pending" });
      if (pending.length === 0) continue;
      const sessions = new Map(a.read.sessions().map((s) => [s.id, s]));
      const byThread = new Map<string, Event[]>();
      for (const e of pending) {
        const thread = e.thread ?? (e.resume ? a.read.threads(e.resume)[0] : undefined);
        if (!thread) continue;
        let list = byThread.get(thread);
        if (!list) byThread.set(thread, (list = []));
        list.push(e);
      }
      const ready = new Set<string>();
      for (const [thread, evs] of byThread) {
        const sid = a.read.sessionFor(thread);
        const sess = sid ? sessions.get(sid) : undefined;
        const answered =
          sess?.status === "paused" &&
          sess.pending !== null &&
          evs.some((e) => e.source === "approval_answer" && (e.payload as { callId?: unknown } | null)?.callId === sess.pending);
        if (!sess || sess.status !== "paused" || answered) ready.add(thread);
      }
      if (ready.size > 0) out.set(a.name, ready);
    }
    return out;
  }

  /** Clears stale tool labels from runs that ended or stopped without emitting `tool_end`. */
  prune(): void {
    const live = new Set(this.runs().filter((x) => x.run.endedAt === null).map((x) => x.run.id));
    for (const id of this.doing.keys()) if (!live.has(id)) this.doing.delete(id);
  }

  /** The task list as clients see it: all open tasks (with their pulse) plus the last 50 finished tasks. */
  views(): TaskView[] {
    const runs = this.runs();
    const readyPending = this.readyPendingByAgent();
    const all = this.ctx.ledger.list({ includeClosed: true });
    const recentClosed = new Set(all.filter((t) => !isOpen(t)).slice(-50).map((t) => t.id));
    return all
      .filter((t) => isOpen(t) || recentClosed.has(t.id))
      .map((t) => {
        const view = taskView(t);
        if (!isOpen(t)) return view;
        const sessions = this.sessions(t);
        const mine = runs.filter((x) => sessions.includes(x.run.sessionId));
        const live = mine.find((x) => x.run.endedAt === null);
        const last = mine
          .map((x) => x.run)
          .filter((r) => r.endedAt !== null)
          .sort((a, b) => a.endedAt! - b.endedAt! || a.startedAt - b.startedAt)
          .at(-1);
        const runningOn = live?.agentName ?? null;
        const queuedOn = runningOn
          ? null
          : t.status === "queued"
            ? t.worker
            : t.worker !== null && readyPending.get(t.worker)?.has(t.id)
              ? t.worker
              : null;
        const idle = taskIdleState(this.ctx, t);
        const pulse: TaskPulse = {
          runs: mine.length,
          runStartedAt: live?.run.startedAt ?? null,
          doing: live ? (this.doing.get(live.run.id)?.label ?? null) : null,
          lastError: last?.error && !stoppedError(last.error) ? (last.error.length > 200 ? `${last.error.slice(0, 199)}…` : last.error) : null,
          ...(runningOn ? { runningOn } : {}),
          ...(queuedOn ? { queuedOn } : {}),
          ...(idle.kind === "retrying" ? { retrying: true } : {}),
          ...(idle.kind === "stalled" ? { stalled: true } : {}),
        };
        const read = t.status === "in_review" && this.ctx.kv.get<boolean>(reviewReadKey(t.id)) === true;
        return { ...view, pulse, ...(read ? { reviewRead: true as const } : {}) };
      });
  }
}
