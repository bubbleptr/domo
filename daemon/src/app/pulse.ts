import type { Agent, Event, RunActivity, RunRecord } from "@aoa-dev/sdk";
import { isOpen, type TaskRecord } from "../domain/task.ts";
import { commitsAhead, repoBaseRef } from "../infra/git.ts";
import { taskView, type TaskPulse, type TaskView } from "../protocol.ts";
import { VERIFIER_INBOX, verifyThread, type Ctx } from "./context.ts";
import { stoppedError, taskIdleState } from "./stall.ts";

const clip = (s: string, max: number) => (s.length > max ? `…${s.slice(-(max - 1))}` : s);
const str = (v: unknown, max = 60) => (typeof v === "string" && v.trim() !== "" ? clip(v.trim(), max) : null);

/**
 * A short line for a tool call, built from a few named arguments only: never a shell command, a file's content or a
 * message. Null for calls with nothing to show (domo answering, its memory and timers).
 */
export function toolLabel(tool: string, args: unknown): string | null {
  const a = (args ?? {}) as Record<string, unknown>;
  const repo = str(a.repo, 24);
  const at = [repo, str(a.path)].filter(Boolean).join("/") || null;
  switch (tool.replace(/^repo_/, "")) {
    case "read":
      return `Reading ${at ?? "a file"}`;
    case "grep": {
      const pattern = str(a.pattern, 30);
      return `Searching ${at ?? "the code"}${pattern ? ` for “${pattern}”` : ""}`;
    }
    case "find":
      return `Looking for files in ${at ?? "the code"}`;
    case "ls":
      return `Listing ${at ?? "files"}`;
    case "write":
    case "edit":
      return `Editing ${at ?? "a file"}`;
    case "bash":
      return "Running a command";
    case "commit":
      return "Committing";
    case "submit_for_review":
      return "Handing the commit to the verifier";
    case "run_checks":
    case "run_repo_checks":
      return "Running the checks";
    case "check_command":
      return `Running the check ${str(a.name, 30) ?? ""}`.trim();
    case "issue_receipt":
      return "Writing the receipt";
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
    case "gh_issues":
      return `Listing issues in ${repo ?? "GitHub"}`;
    case "gh_prs":
      return `Listing PRs in ${repo ?? "GitHub"}`;
    case "gh_issue": {
      const n = str(a.number, 16);
      return `Reading issue${n ? ` #${n}` : ""}${repo ? ` in ${repo}` : ""}`;
    }
    case "gh_pr": {
      const n = str(a.number, 16);
      return `Reading PR${n ? ` #${n}` : ""}${repo ? ` in ${repo}` : ""}`;
    }
    case "fetch_url":
      return "Reading a web page";
    default:
      return null;
  }
}

/**
 * The live side of the task list: the step each kitchen run is on (activity is not stored), and each open task's
 * commit count, counted again only after a commit or a run ends, not on every pass.
 */
export class Pulse {
  /** The tool in flight, by run. */
  private doing = new Map<string, { callId: string; tool: string; label: string }>();
  /** Commit tool calls finished per session, so a pass knows a count is stale. */
  private commitsMade = new Map<string, number>();
  private counted = new Map<string, { at: string; n: number | null }>();
  /** Commits `base` moved ahead of a verified receipt's `baseCommit`, for ready_to_merge tasks. */
  private baseAhead = new Map<string, number>();

  constructor(private readonly ctx: Ctx) {}

  /** Takes a kitchen agent's activity; true when the task list changed. */
  take(a: RunActivity, run: { runId: string; sessionId: string }): boolean {
    if (a.kind === "tool_start") {
      this.doing.set(run.runId, { callId: a.callId, tool: a.tool, label: toolLabel(a.tool, a.args) ?? a.tool });
      return true;
    }
    if (a.kind !== "tool_end" || this.doing.get(run.runId)?.callId !== a.callId) return false;
    if (this.doing.get(run.runId)!.tool === "commit") this.commitsMade.set(run.sessionId, (this.commitsMade.get(run.sessionId) ?? 0) + 1);
    this.doing.delete(run.runId);
    return true;
  }

  private sessions(t: TaskRecord): string[] {
    const coder = t.worker === null ? undefined : this.ctx.coders.find((c) => c.name === t.worker);
    return [coder?.read.sessionFor(t.id), this.ctx.verifier.read.sessionFor(verifyThread(t.id))].filter((s): s is string => typeof s === "string");
  }

  private runs(): { agentName: string; run: RunRecord }[] {
    const agents: Agent[] = [...this.ctx.coders, this.ctx.verifier];
    const open = this.ctx.ledger.list();
    if (open.length === 0) return [];
    const since = Math.min(...open.map((t) => t.createdAt));
    return agents.flatMap((a) => a.read.runs({ since }).map((run) => ({ agentName: a.name, run })));
  }

  /** Threads with a ready (non-paused) pending batch in each kitchen agent's inbox. */
  private readyPendingByAgent(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const a of [...this.ctx.coders, this.ctx.verifier]) {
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

  /** What makes a task's commit count stale: its ended runs and finished commits. */
  private countKey(sessions: string[], runs: RunRecord[]): string {
    const ended = runs.filter((r) => r.endedAt !== null).length;
    return `${ended}:${sessions.map((s) => this.commitsMade.get(s) ?? 0).join(",")}`;
  }

  /** Counts the commits of every open task whose count is stale, and how far `base` moved past verified receipts. */
  async count(): Promise<void> {
    const runs = this.runs();
    const open = this.ctx.ledger.list();
    for (const id of this.counted.keys()) if (!open.some((t) => t.id === id)) this.counted.delete(id);
    for (const id of this.baseAhead.keys()) if (!open.some((t) => t.id === id && t.status === "ready_to_merge")) this.baseAhead.delete(id);
    for (const t of open) {
      const repo = this.ctx.config.repos[t.repo];
      if (t.status === "ready_to_merge" && t.receipt?.baseCommit && repo) {
        const target = t.receipt.base ?? repo.base;
        const ahead = await commitsAhead(repo.path, t.receipt.baseCommit, target).catch(() => 0);
        if (ahead > 0) this.baseAhead.set(t.id, ahead);
        else this.baseAhead.delete(t.id);
      } else {
        this.baseAhead.delete(t.id);
      }
      const sessions = this.sessions(t);
      const at = this.countKey(
        sessions,
        runs.filter((x) => sessions.includes(x.run.sessionId)).map((x) => x.run),
      );
      if (this.counted.get(t.id)?.at === at) continue;
      const n = repo && t.status !== "queued" ? await commitsAhead(repo.path, await repoBaseRef(repo), t.branch).catch(() => null) : null;
      this.counted.set(t.id, { at, n });
    }
    // A stopped run never ends its tool call.
    const live = new Set(this.runs().filter((x) => x.run.endedAt === null).map((x) => x.run.id));
    for (const id of this.doing.keys()) if (!live.has(id)) this.doing.delete(id);
  }

  /** The task list as clients see it: the last 50 tasks, open ones with their pulse. Reads the store, never git. */
  views(): TaskView[] {
    const runs = this.runs();
    const readyPending = this.readyPendingByAgent();
    return this.ctx.ledger
      .list({ includeClosed: true })
      .slice(-50)
      .map((t) => {
        const view = taskView(t);
        if (!isOpen(t)) return view;
        const sessions = this.sessions(t);
        const mine = runs.filter((x) => sessions.includes(x.run.sessionId));
        const live = mine.find((x) => x.run.endedAt === null);
        // Runs come per agent, coders' before the verifier's: the latest is found by time.
        const last = mine
          .map((x) => x.run)
          .filter((r) => r.endedAt !== null)
          .sort((a, b) => a.endedAt! - b.endedAt! || a.startedAt - b.startedAt)
          .at(-1);
        const ahead = t.status === "ready_to_merge" ? (this.baseAhead.get(t.id) ?? 0) : 0;
        const runningOn = live?.agentName ?? null;
        const queuedOn = runningOn
          ? null
          : t.status === "queued"
            ? t.worker
            : t.worker !== null && readyPending.get(t.worker)?.has(t.id)
              ? t.worker
              : readyPending.get(VERIFIER_INBOX)?.has(verifyThread(t.id))
                ? VERIFIER_INBOX
                : null;
        const idle = taskIdleState(this.ctx, t);
        const pulse: TaskPulse = {
          runs: mine.length,
          commits: this.counted.get(t.id)?.n ?? null,
          ...(ahead > 0 ? { baseAhead: ahead } : {}),
          runStartedAt: live?.run.startedAt ?? null,
          doing: live ? (this.doing.get(live.run.id)?.label ?? null) : null,
          lastError: last?.error && !stoppedError(last.error) ? (last.error.length > 200 ? `${last.error.slice(0, 199)}…` : last.error) : null,
          ...(runningOn ? { runningOn } : {}),
          ...(queuedOn ? { queuedOn } : {}),
          ...(idle.kind === "retrying" ? { retrying: true } : {}),
          ...(idle.kind === "stalled" ? { stalled: true } : {}),
        };
        return { ...view, pulse };
      });
  }
}
