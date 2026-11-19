import type { TaskRecord } from "../domain/task.ts";
import type { PrComment, PrReview } from "../infra/github.ts";
import { errorText, prWatchKey, type Ctx } from "./context.ts";
import { appendTo, closePrTask } from "./tasks.ts";

export const DEFAULT_PR_POLL_MS = 60_000;

const FAILED_CONCLUSIONS = new Set(["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"]);

type PrSeen = {
  conflictKey?: string;
  ciKey?: string;
  reviewIds: string[];
  commentIds: string[];
};

const readSeen = (ctx: Ctx, taskId: string): PrSeen => {
  const saved = ctx.kv.get<Partial<PrSeen>>(prWatchKey(taskId));
  return {
    ...(saved?.conflictKey ? { conflictKey: saved.conflictKey } : {}),
    ...(saved?.ciKey ? { ciKey: saved.ciKey } : {}),
    reviewIds: Array.isArray(saved?.reviewIds) ? saved.reviewIds : [],
    commentIds: Array.isArray(saved?.commentIds) ? saved.commentIds : [],
  };
};

const reviewId = (r: PrReview) => r.id || `${r.author?.login ?? ""}:${r.submittedAt ?? ""}:${r.state}:${r.body}`;
const commentId = (c: PrComment) => c.id || `${c.author?.login ?? ""}:${c.createdAt ?? ""}:${c.body}`;
const isActionableReview = (r: PrReview) => r.state === "CHANGES_REQUESTED" || (r.state === "COMMENTED" && r.body.trim() !== "");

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
  }

  async poll(): Promise<void> {
    const inReview = this.ctx.ledger.list().filter((t) => t.status === "in_review" && t.prUrl !== null);
    const activeIds = new Set(inReview.map((t) => t.id));
    for (const id of this.lastPolled.keys()) {
      if (!activeIds.has(id as TaskRecord["id"])) this.lastPolled.delete(id);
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

  private async checkTask(t: TaskRecord, base: string, repoPath: string, prUrl: string): Promise<void> {
    const pr = await this.ctx.github.viewPr(repoPath, prUrl);
    if (pr.state === "MERGED") {
      await closePrTask(this.ctx, t, "merged", `pr-merged:${t.id}`, `PR merged for ${t.title}.`);
      return;
    }
    if (pr.state === "CLOSED") {
      await closePrTask(this.ctx, t, "closed", `pr-closed:${t.id}`, `PR closed for ${t.title}; branch ${t.branch} is kept.`);
      return;
    }

    const seen = readSeen(this.ctx, t.id);
    const nextSeen: PrSeen = { ...seen, reviewIds: [...seen.reviewIds], commentIds: [...seen.commentIds] };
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
      .map((item) => ({
        label: (item.name || item.context || "check").trim(),
        verdict: (item.conclusion || item.state || "").toUpperCase(),
        url: item.detailsUrl || item.targetUrl || "",
      }))
      .filter((c) => FAILED_CONCLUSIONS.has(c.verdict));
    let hasNewCi = false;
    if (failedChecks.length > 0) {
      const ciKey = `${head}:${failedChecks.map((c) => `${c.label}=${c.verdict}`).sort().join(",")}`;
      if (seen.ciKey !== ciKey) {
        hasNewCi = true;
        nextSeen.ciKey = ciKey;
        reasons.push("failing CI");
        const lines = failedChecks.map((c) => `- ${c.label}: ${c.verdict}${c.url ? ` (${c.url})` : ""}`);
        parts.push(`Failing CI checks on the PR (${prUrl}):\n${lines.join("\n")}`);
      }
    }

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

    if (parts.length === 0) return;
    parts.push("Fix what needs changing, commit, run_repo_checks, and submit_for_review to update the PR automatically.");
    const instruction = parts.join("\n\n");
    const hash12 = new Bun.CryptoHasher("sha256").update(`${head}:${instruction}`).digest("hex").slice(0, 12);
    const hasExternalText = newReviews.length > 0 || newComments.length > 0 || hasNewCi;
    appendTo(this.ctx, {
      taskId: t.id,
      kind: "rework",
      trusted: hasExternalText ? false : t.trusted,
      key: `pr-watch:${t.id}:${hash12}`,
      instruction,
    });
    // Only record seen fingerprints once appendTo accepted the work (never drop feedback if awaiting approval).
    this.ctx.kv.set(prWatchKey(t.id), nextSeen);
    this.ctx.feed.add(`pr-notice:${t.id}:${hash12}`, "notice", `PR needs attention for ${t.title} (${reasons.join(", ")}); sent to coder.`);
  }
}
