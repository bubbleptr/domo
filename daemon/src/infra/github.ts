import { MERGE_METHODS, type MergeMethod } from "../config.ts";
import type { TaskRecord, VerificationReceipt } from "../domain/task.ts";
import { sh } from "./git.ts";

export type PrState = "OPEN" | "MERGED" | "CLOSED";
export type PrMergeable = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";

export type PrReview = PrComment & {
  state: string;
  submittedAt?: string;
};

export type PrComment = {
  id?: string;
  author?: { login?: string } | null;
  authorAssociation?: string;
  body: string;
  createdAt?: string;
};

export type PrThread = { path: string; line: number | null; comments: PrComment[] };

export type PrStatusCheck = {
  __typename?: string;
  /** Present on GitHub CheckRun items. */
  name?: string;
  status?: string;
  conclusion?: string | null;
  detailsUrl?: string;
  title?: string;
  summary?: string;
  output?: string | { title?: string; summary?: string; text?: string } | null;
  /** Present on GitHub StatusContext items. */
  context?: string;
  state?: string;
  targetUrl?: string;
};

export type PrView = {
  url: string;
  author?: { login?: string } | null;
  state: PrState;
  mergeable: PrMergeable;
  headRefOid: string;
  baseRefOid?: string;
  reviews: PrReview[];
  comments: PrComment[];
  threads: PrThread[];
  statusCheckRollup: PrStatusCheck[];
};

export type CreatePrInput = {
  repoPath: string;
  base: string;
  head: string;
  title: string;
  body: string;
};

export type GitHubPrPort = {
  createPr(input: CreatePrInput): Promise<string>;
  viewPr(repoPath: string, prUrl: string): Promise<PrView>;
  mergeMethods(repoPath: string): Promise<MergeMethod[]>;
  mergePr(input: { repoPath: string; prUrl: string; method: MergeMethod; matchHeadCommit: string }): Promise<void>;
};

const readFields = {
  issue: "number,title,state,author,labels,body,comments",
  pr: "number,title,state,mergeable,baseRefName,headRefOid,author,body,comments,reviews,statusCheckRollup",
} as const;

const listFields = {
  issue: "number,title,state,author,labels,updatedAt",
  pr: "number,title,state,author,labels,headRefName,baseRefName,isDraft,updatedAt",
} as const;

export type GitHubReadPort = (kind: keyof typeof readFields, cwd: string, number: string, signal: AbortSignal) => AsyncIterable<Uint8Array>;
export type GitHubListOptions = { state: "open" | "closed" | "merged" | "all"; limit: number; label?: string };
export type GitHubListPort = (kind: keyof typeof listFields, cwd: string, options: GitHubListOptions, signal: AbortSignal) => AsyncIterable<Uint8Array>;

async function* ghStream(args: string[], cwd: string, signal: AbortSignal): AsyncIterable<Uint8Array> {
  const proc = Bun.spawn(["gh", ...args], {
    cwd, signal, timeout: 10_000, stdin: "ignore", stdout: "pipe", stderr: "ignore",
    env: { ...process.env, GH_REPO: undefined, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
  });
  try {
    yield* proc.stdout;
    if (await proc.exited !== 0) throw new Error("GitHub read failed.");
  } finally {
    proc.kill();
    await proc.exited;
  }
}

export const ghRead: GitHubReadPort = (kind, cwd, number, signal) =>
  ghStream([kind, "view", number, "--json", readFields[kind]], cwd, signal);

export const ghList: GitHubListPort = (kind, cwd, options, signal) => {
  const args = [kind, "list", "--state", options.state, "--limit", String(options.limit), "--json", listFields[kind]];
  if (options.label !== undefined) args.push(`--label=${options.label}`);
  return ghStream(args, cwd, signal);
};

const escapeCell = (s: string) => s.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ").trim();
const formatMs = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);

/**
 * Formats the PR body from a verified receipt's summary, diffstat, clean-merge status, and check table.
 * Local artifact / screenshot paths are intentionally omitted: they belong to domod's machine, not GitHub.
 */
export function formatPrBody(task: Pick<TaskRecord, "id" | "title" | "branch">, receipt: VerificationReceipt): string {
  const parts: string[] = [];
  if (receipt.summary.trim()) parts.push(receipt.summary.trim());
  if (receipt.diff) {
    const n = receipt.diff.changed;
    parts.push(`${n === 1 ? "1 file" : `${n} files`} changed (+${receipt.diff.added} / -${receipt.diff.removed})`);
  }
  if (receipt.checks.length > 0) {
    const rows = receipt.checks.map((c) => `| ${escapeCell(c.name)} | ${c.passed ? "pass" : "fail"} | ${formatMs(c.durationMs)} |`);
    parts.push(["| Check | Result | Duration |", "| --- | --- | --- |", ...rows].join("\n"));
  }
  const target = receipt.base ?? "base";
  const mergeLine = receipt.cleanMerge ? "clean merge" : "conflicts";
  parts.push(`Verified commit \`${receipt.commit.slice(0, 7)}\` on \`${task.branch}\` against \`${target}\` (${mergeLine}).`);
  return parts.join("\n\n");
}

const PR_VIEW_FIELDS = "number,url,state,mergeable,headRefOid,baseRefOid,author,reviews,comments,statusCheckRollup";

type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
type ThreadNode = Omit<PrThread, "comments"> & { id: string; isResolved: boolean; isOutdated: boolean; comments: Page<PrComment> };
type ThreadPage = { repository: { pullRequest: { url: string; reviewThreads: Page<ThreadNode> } } };
const commentFields = "nodes { id author { login } authorAssociation body } pageInfo { hasNextPage endCursor }";
const threadQuery = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { url reviewThreads(first: 100, after: $cursor) {
    nodes { id path line isResolved isOutdated comments(first: 100) { ${commentFields} } }
    pageInfo { hasNextPage endCursor }
  } } }
}`;
const repliesQuery = `query($id: ID!, $cursor: String!) {
  node(id: $id) { ... on PullRequestReviewThread { comments(first: 100, after: $cursor) { ${commentFields} } } }
}`;

async function reviewThreads(run: typeof sh, cwd: string, prUrl: string, number: number): Promise<PrThread[]> {
  const query = async <T>(document: string, fields: string[]): Promise<T> => {
    const r = await run(["gh", "api", "graphql", "--hostname", new URL(prUrl).hostname, "-f", `query=${document}`, ...fields], cwd);
    if (r.code !== 0) throw new Error("Could not read PR review threads");
    const response = JSON.parse(r.out) as { data?: T; errors?: unknown[] };
    if (!response.data || response.errors?.length) throw new Error("Incomplete PR review threads");
    return response.data;
  };
  // gh expands {owner} and {repo} from the checkout's remote. Check the PR URL in case it points to a fork.
  const fields = ["-F", "owner={owner}", "-F", "name={repo}", "-F", `number=${number}`];
  const threads: PrThread[] = [];
  let cursor: string | undefined;
  do {
    const data = await query<ThreadPage>(threadQuery, cursor ? [...fields, "-f", `cursor=${cursor}`] : fields);
    const pr = data.repository.pullRequest;
    if (pr.url !== prUrl) return [];
    const page = pr.reviewThreads;
    for (const node of page.nodes) {
      if (node.isResolved || node.isOutdated) continue;
      let replies = node.comments;
      const comments = [...replies.nodes];
      while (replies.pageInfo.hasNextPage && replies.pageInfo.endCursor) {
        const more = await query<{ node: { comments: Page<PrComment> } }>(
          repliesQuery, ["-f", `id=${node.id}`, "-f", `cursor=${replies.pageInfo.endCursor}`],
        );
        replies = more.node.comments;
        comments.push(...replies.nodes);
      }
      threads.push({ path: node.path, line: node.line, comments });
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor ?? undefined : undefined;
  } while (cursor);
  return threads;
}

/** Real `gh` CLI adapter for GitHub pull requests. */
export function ghCli(run = sh): GitHubPrPort {
  return {
    async createPr(input) {
      const r = await run(
        ["gh", "pr", "create", "--base", input.base, "--head", input.head, "--title", input.title, "--body", input.body],
        input.repoPath,
      );
      if (r.code !== 0) throw new Error(`gh pr create failed: ${r.err.trim() || r.out.trim() || `exit ${r.code}`}`);
      const url = r.out
        .trim()
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .at(-1);
      if (!url || !/^https?:\/\//.test(url)) throw new Error(`gh pr create returned unexpected output: ${r.out.trim()}`);
      return url;
    },

    async viewPr(repoPath, prUrl) {
      const r = await run(["gh", "pr", "view", prUrl, "--json", PR_VIEW_FIELDS], repoPath);
      if (r.code !== 0) throw new Error(`gh pr view failed: ${r.err.trim() || r.out.trim() || `exit ${r.code}`}`);
      const raw = JSON.parse(r.out) as Partial<PrView> & { number: number };
      const url = raw.url ?? prUrl;
      return {
        url,
        author: raw.author,
        state: (raw.state ?? "OPEN") as PrState,
        mergeable: (raw.mergeable ?? "UNKNOWN") as PrMergeable,
        headRefOid: raw.headRefOid ?? "",
        ...(raw.baseRefOid ? { baseRefOid: raw.baseRefOid } : {}),
        reviews: Array.isArray(raw.reviews) ? raw.reviews : [],
        comments: Array.isArray(raw.comments) ? raw.comments : [],
        threads: raw.state === "OPEN" ? await reviewThreads(run, repoPath, url, raw.number).catch(() => []) : [],
        statusCheckRollup: Array.isArray(raw.statusCheckRollup) ? raw.statusCheckRollup : [],
      };
    },

    async mergeMethods(repoPath) {
      const fields = { merge: "mergeCommitAllowed", squash: "squashMergeAllowed", rebase: "rebaseMergeAllowed" };
      const r = await run(["gh", "repo", "view", "--json", Object.values(fields).join(",")], repoPath);
      if (r.code !== 0) throw new Error(`gh repo view failed for ${repoPath}: ${r.err.trim() || r.out.trim() || `exit ${r.code}`}`);
      const flags = JSON.parse(r.out);
      if (!MERGE_METHODS.every(method => typeof flags?.[fields[method]] === "boolean")) {
        throw new Error(`gh repo view returned incomplete merge settings for ${repoPath}.`);
      }
      return MERGE_METHODS.filter(method => flags[fields[method]]);
    },

    async mergePr({ repoPath, prUrl, method, matchHeadCommit }) {
      const args = ["gh", "pr", "merge", prUrl, `--${method}`, "--match-head-commit", matchHeadCommit];
      const r = await run(args, repoPath);
      if (r.code !== 0) throw new Error(`gh pr merge failed: ${r.err.trim() || r.out.trim() || `exit ${r.code}`}`);
      // A merge queue can accept the request while the PR is still open.
      const state = await run(["gh", "pr", "view", prUrl, "--json", "state", "--jq", ".state"], repoPath);
      if (state.code !== 0) throw new Error(`gh pr view failed: ${state.err.trim() || state.out.trim() || `exit ${state.code}`}`);
      if (state.out.trim() !== "MERGED") throw new Error(`GitHub accepted the merge request for ${prUrl} but reports ${state.out.trim()}.`);
    },
  };
}
