import type { AgentRuntime, PendingCall, ToolDef } from "@aoa-dev/sdk";
import type { TaskRecord } from "../domain/task.ts";
import { isFailedPrCheck, type PrComment, type PrReview } from "../infra/github.ts";
import { head, isClean } from "../infra/git.ts";
import { errorText, prWatchKey, taskOfSession, workerOf, type Ctx } from "./context.ts";
import { appendTo, closePrTask } from "./tasks.ts";

export const DEFAULT_PR_POLL_MS = 60_000;

type PrSeen = {
  conflictKey?: string;
  ciKey?: string;
  reviewIds: string[];
  commentIds: string[];
  inlineIds: string[];
  pending?: { key: string; held?: string };
};

// The SDK gates harness input at intake. Kernel workers ask through a high-risk tool.
// Only its approved execution puts the external text in the inbox, with trusted: false.
const admitPrefix = "pr-admit:";
const admitTool = "admit_pr_feedback";

/** Present Pi's tool gate as the same admission request the SDK generates for a harness. */
export function asPrAdmission(call: PendingCall): PendingCall {
  return call.kind === "approval" && call.tool === admitTool ? { ...call, kind: "admit" } : call;
}

export function prAdmissionTool(ctx: Ctx): ToolDef {
  return {
    name: admitTool,
    description: "Let the coder read this PR feedback.",
    schema: { type: "object", properties: { from: { type: "string" }, preview: { type: "string" } } },
    risk: "high",
    idempotent: true,
    async execute(_, c) {
      const agent = ctx.coders.find(a => a.name === c.inboxId)!;
      const task = taskOfSession(ctx, agent, c.sessionId);
      if (!task || (task.status !== "active" && task.status !== "awaiting_user")) return;
      const seen = ctx.kv.get<PrSeen>(prWatchKey(task.id));
      const pending = seen?.pending;
      if (!pending?.held || c.callId !== admitPrefix + pending.key) return;
      agent.append({
        source: "agent_message", trusted: false, thread: task.id, dedupeKey: pending.key,
        payload: { type: "rework", text: pending.held },
      });
    },
  };
}

export function withPrAdmission(ctx: Ctx, inner: AgentRuntime): AgentRuntime {
  if (inner.kind === "harness") return inner;
  return {
    kind: "kernel",
    async run(input) {
      const requests = input.events.filter(e => e.trusted && e.dedupeKey.startsWith(admitPrefix));
      const request = requests.at(-1);
      const answered = input.answer?.tool === admitTool;
      const events = input.events.filter(e => !requests.includes(e) && !(answered && e.source === "approval_answer" &&
        (e.payload as { callId?: string }).callId === input.answer!.callId));
      if (request?.thread) {
        const pending = ctx.kv.get<PrSeen>(prWatchKey(request.thread))?.pending;
        if (pending?.held && request.dedupeKey.startsWith(admitPrefix + pending.key)) {
          if (events.length > 0) {
            // Deliver concurrent instructions and their answers to the model in the original run.
            workerOf(ctx, ctx.ledger.get(request.thread)!).append({
              source: "agent_message", trusted: true, thread: request.thread,
              dedupeKey: request.dedupeKey + ":retry", payload: {},
            });
          } else {
            const callId = admitPrefix + pending.key;
            const tool = input.tools.find(t => t.name === admitTool)!;
            const result = await tool.invoke(callId, { from: "GitHub PR", preview: pending.held });
            if (result.status === "deferred") return { end: { kind: "deferred", callId } };
          }
        }
      }
      if (events.length === 0) return { end: { kind: "silent" } };
      const tools = input.tools.filter(tool => tool.name !== admitTool);
      return inner.run({ ...input, events, tools, answer: answered ? undefined : input.answer });
    },
  };
}

const readSeen = (ctx: Ctx, taskId: string): PrSeen => {
  const saved = ctx.kv.get<Partial<PrSeen>>(prWatchKey(taskId));
  return {
    ...(saved?.conflictKey ? { conflictKey: saved.conflictKey } : {}),
    ...(saved?.ciKey ? { ciKey: saved.ciKey } : {}),
    reviewIds: Array.isArray(saved?.reviewIds) ? saved.reviewIds : [],
    commentIds: Array.isArray(saved?.commentIds) ? saved.commentIds : [],
    inlineIds: saved?.inlineIds ?? [],
  };
};

const reviewId = (r: PrReview) => r.id || `${r.author?.login ?? ""}:${r.submittedAt ?? ""}:${r.state}:${r.body}`;
const commentId = (c: PrComment) => c.id || `${c.author?.login ?? ""}:${c.createdAt ?? ""}:${c.body}`;
const isActionableReview = (r: PrReview) => r.state === "CHANGES_REQUESTED" ||
  (r.state === "COMMENTED" && r.body.trim() !== "" && !/<!--\s*dureview:clean\b[\s\S]*?-->/i.test(r.body));
const login = (name?: string) => (name ?? "").trim().toLowerCase().replace(/\[bot\]$/, "");

/**
 * Watches `in_review` PRs via `ctx.github.viewPr`: closes tasks whose PR merged or closed, and sends new conflicts,
 * failing CI checks, or review feedback back to the task's coder (deduped so repeated polls stay quiet).
 */
export class PrWatch {
  private lastPolled = new Map<string, number>();

  constructor(
    private readonly ctx: Ctx,
    private readonly intervalMs = DEFAULT_PR_POLL_MS,
  ) {}

  /** Records `now` so a freshly opened or auto-pushed PR is not polled on the very same sync pass. */
  defer(taskId: string): void {
    this.lastPolled.set(taskId, this.ctx.clock.now());
    const seen = this.ctx.kv.get<PrSeen>(prWatchKey(taskId));
    if (seen?.pending) {
      delete seen.pending;
      this.ctx.kv.set(prWatchKey(taskId), seen);
    }
  }

  async poll(): Promise<void> {
    const tasks = this.ctx.ledger.list();
    const inReview = tasks.filter((t) => t.status === "in_review" && t.prUrl !== null);
    const activeIds = new Set(inReview.map((t) => t.id));
    for (const id of this.lastPolled.keys()) {
      if (!activeIds.has(id as TaskRecord["id"])) this.lastPolled.delete(id);
    }
    for (const task of tasks) {
      if (task.status !== "active" || !task.prUrl || !task.sessionId) continue;
      try {
        await this.resumeIfIdle(task, task.sessionId);
      } catch (err) {
        this.ctx.log(`pr-watch (${task.id}): ${errorText(err)}`);
      }
    }
    for (const t of inReview) {
      const repo = this.ctx.config.repos[t.repo];
      if (!repo || !t.prUrl) continue;
      const now = this.ctx.clock.now();
      const prev = this.lastPolled.get(t.id);
      if (prev !== undefined && now - prev < this.intervalMs) continue;
      this.lastPolled.set(t.id, now);
      try {
        await this.checkTask(t, repo.base, repo.path, t.prUrl);
      } catch (err) {
        this.ctx.log(`pr-watch (${t.id}): ${errorText(err)}`);
      }
    }
  }

  private async resumeIfIdle(task: TaskRecord, sessionId: string): Promise<void> {
    const key = prWatchKey(task.id);
    const seen = this.ctx.kv.get<PrSeen>(key);
    if (!seen || (!seen.pending && seen.inlineIds !== undefined)) return;
    const coder = workerOf(this.ctx, task);
    const session = coder.read.session(sessionId);
    if (!session?.workdir || session.status !== "open") return;
    const events = coder.read.events({ sessionId });
    if (events.some(e => e.status === "pending" || e.status === "in_run")) return;
    // Older watchers persisted the fingerprints but left the rework key only in the SDK inbox.
    const rework = seen.pending?.key ?? events.findLast(e => e.dedupeKey.startsWith(`pr-watch:${task.id}:`))?.dedupeKey;
    if (!rework) return;
    const denied = seen.pending?.held && coder.read.decisions(sessionId).some(d =>
      d.callId === admitPrefix + rework && d.decision === "block");
    const index = events.findIndex(e => e.dedupeKey === (denied ? admitPrefix + rework : rework));
    if (index < 0) return;
    const event = events[index]!;
    if (event.status !== "done" && event.status !== "dropped") return;
    // A later instruction owns the task now. Answers to the rework's own questions can finish that rework.
    const superseded = events.slice(index + 1).some(e => e.source !== "approval_answer" && !e.dedupeKey.startsWith(admitPrefix + rework));
    const unchanged = !superseded && (denied || event.status === "dropped" ||
      (await head(session.workdir) === task.receipt?.commit && await isClean(session.workdir)));
    if (this.ctx.ledger.get(task.id)?.status !== "active") return;
    if (coder.read.events({ sessionId }).at(-1)?.id !== events.at(-1)?.id) return;
    if (unchanged) {
      delete seen.pending;
      seen.inlineIds ??= [];
      this.ctx.store.db.transaction(() => {
        this.ctx.kv.set(key, seen);
        this.ctx.ledger.update(task.id, { status: "in_review" });
      })();
      this.defer(task.id);
    } else {
      delete seen.pending;
      seen.inlineIds ??= [];
      this.ctx.kv.set(key, seen);
    }
  }

  private async checkTask(t: TaskRecord, base: string, repoPath: string, prUrl: string): Promise<void> {
    const pr = await this.ctx.github.viewPr(repoPath, prUrl);
    if (this.ctx.ledger.get(t.id)?.status !== "in_review") return;
    if (pr.state === "MERGED") {
      await closePrTask(this.ctx, t, "merged", `pr-merged:${t.id}`, `PR merged for ${t.title}.`);
      return;
    }
    if (pr.state === "CLOSED") {
      await closePrTask(this.ctx, t, "closed", `pr-closed:${t.id}`, `PR closed for ${t.title}; branch ${t.branch} is kept.`);
      return;
    }

    const seen = readSeen(this.ctx, t.id);
    const nextSeen: PrSeen = {
      ...seen,
      reviewIds: [...seen.reviewIds],
      commentIds: [...seen.commentIds],
      inlineIds: [...seen.inlineIds],
    };
    const head = pr.headRefOid || t.receipt?.commit || "";
    const parts: string[] = [];
    const reasons: string[] = [];

    if (pr.mergeable === "CONFLICTING") {
      const conflictKey = `${head}:${pr.baseRefOid ?? ""}`;
      if (seen.conflictKey !== conflictKey) {
        nextSeen.conflictKey = conflictKey;
        reasons.push("merge conflict");
        parts.push(
          `The PR (${prUrl}) has merge conflicts with ${base}. Run \`git fetch origin ${base} && git rebase origin/${base}\` ` +
            "in your worktree, resolve the conflicts, verify checks pass, and submit_for_review again.",
        );
      }
    } else if (pr.mergeable === "MERGEABLE") {
      delete nextSeen.conflictKey;
    }

    const failedChecks = pr.statusCheckRollup
      .filter(isFailedPrCheck)
      .map((item) => ({
        label: (item.name || item.context || "check").trim(),
        verdict: (item.conclusion || item.state || "").toUpperCase(),
        url: item.detailsUrl || item.targetUrl || "",
        detail: [item.title, item.summary, ...(typeof item.output === "string" ? [item.output] :
          [item.output?.title, item.output?.summary, item.output?.text])].filter(Boolean).join("\n"),
      }));
    if (failedChecks.length > 0) {
      const ciKey = `${head}:${failedChecks.map((c) => `${c.label}=${c.verdict}`).sort().join(",")}`;
      if (seen.ciKey !== ciKey) {
        nextSeen.ciKey = ciKey;
        reasons.push("failing CI");
        const lines = failedChecks.map((c) => `- ${c.label}: ${c.verdict}${c.url ? ` (${c.url})` : ""}${c.detail ? `\n${c.detail}` : ""}`);
        parts.push(`Failing CI checks on the PR (${prUrl}):\n${lines.join("\n")}`);
      }
    } else delete nextSeen.ciKey;

    const seenReviews = new Set(seen.reviewIds);
    const newReviews = pr.reviews.filter((r) => isActionableReview(r) && !seenReviews.has(reviewId(r)));
    for (const r of newReviews) nextSeen.reviewIds.push(reviewId(r));
    if (newReviews.length > 0) {
      reasons.push("review feedback");
      const lines = newReviews.map((r) => `- ${r.author?.login ?? "reviewer"} (${r.state}): ${r.body.trim() || "requested changes"}`);
      parts.push(`New PR review feedback on ${prUrl}:\n${lines.join("\n")}`);
    }

    const seenComments = new Set(seen.commentIds);
    const newComments = pr.comments.filter((c) => c.body.trim() !== "" && !seenComments.has(commentId(c)));
    for (const c of newComments) nextSeen.commentIds.push(commentId(c));
    if (newComments.length > 0) {
      if (!reasons.includes("review feedback")) reasons.push("review comments");
      const lines = newComments.map((c) => `- ${c.author?.login ?? "commenter"}: ${c.body.trim()}`);
      parts.push(`New PR comments on ${prUrl}:\n${lines.join("\n")}`);
    }

    const seenInline = new Set(seen.inlineIds);
    const inline = pr.threads.flatMap(thread => thread.comments
      .filter(c => c.body.trim() && !seenInline.has(commentId(c)))
      .map(comment => ({ comment, location: thread.line === null ? thread.path : `${thread.path}:${thread.line}` })));
    if (inline.length > 0) {
      reasons.push("inline comments");
      const lines = inline.map(({ location, comment }) => `- ${location} (${comment.author?.login ?? "reviewer"}): ${comment.body.trim()}`);
      parts.push(`New inline PR feedback on ${prUrl}:\n${lines.join("\n")}`);
      nextSeen.inlineIds.push(...inline.map(({ comment }) => commentId(comment)));
    }
    if (parts.length === 0) {
      if (seen.ciKey !== nextSeen.ciKey || seen.conflictKey !== nextSeen.conflictKey) {
        this.ctx.kv.set(prWatchKey(t.id), nextSeen);
      }
      return;
    }
    parts.push("Fix what needs changing, commit, run_repo_checks, and submit_for_review.");
    const instruction = parts.join("\n\n");
    const trustedLogins = new Set([pr.author?.login, ...(this.ctx.config.repos[t.repo]?.trustedReviewers ?? [])].map(login).filter(Boolean));
    const trusted = t.trusted && [...newReviews, ...newComments, ...inline.map(i => i.comment)].every(
      c => c.authorAssociation === "OWNER" || trustedLogins.has(login(c.author?.login)),
    );
    // SDK dedupe keys survive a dropped event. Each accepted batch needs its own key even for identical text.
    const key = `pr-watch:${t.id}:${crypto.randomUUID()}`;
    const worker = this.ctx.config.teammates.find(tm => tm.name === t.worker);
    const pi = worker ? worker.runtime === "pi" : !t.worker?.startsWith("codex-");
    const hold = !trusted && pi;
    this.ctx.store.db.transaction(() => {
      appendTo(this.ctx, {
        taskId: t.id,
        kind: hold ? "instruction" : "rework",
        trusted: hold || trusted,
        key: hold ? admitPrefix + key : key,
        instruction: hold ? "Request admission of pending PR feedback." : instruction,
      });
      this.ctx.kv.set(prWatchKey(t.id), { ...nextSeen, pending: { key, ...(hold ? { held: instruction } : {}) } });
    })();
    this.ctx.feed.add(`pr-notice:${key}`, "notice", `PR needs attention for ${t.title} (${reasons.join(", ")}); sent to coder.`);
  }
}
