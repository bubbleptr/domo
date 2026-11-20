/** Where a message came from, so the answer goes back there (spec §3.2). */
export type Origin = { channel: string; replyTo?: string };

export type CheckItem = { name: string; passed: boolean; summary: string; durationMs: number };

export type Artifact = { label: string; path: string };

/** A check as the ledger keeps it: with the files it produced, copied out of the worktree. */
export type RecordedCheck = CheckItem & { artifacts?: Artifact[] };

/** One file the commit touches; line counts are null for a binary file. */
export type DiffFile = { path: string; added: number | null; removed: number | null };

/** What the commit changes against its base, by file: a diffstat, never the diff itself. */
export type DiffStat = {
  /** Files changed; `files` may list fewer. */
  changed: number;
  added: number;
  removed: number;
  /** At most `DIFF_FILES_SHOWN`, in path order. */
  files: DiffFile[];
};

/** What the verifier hands back instead of a diff (spec §3, item 2). */
export type VerificationReceipt = {
  commit: string;
  cleanMerge: boolean;
  /** Base ref verified against (`"main"` or `"origin/main"`); absent on earlier receipts. */
  base?: string;
  /** Base commit SHA at verification time, used to report base drift (`"base +N commits"`). */
  baseCommit?: string;
  /** Absent on receipts issued before it existed. */
  diff?: DiffStat;
  checks: CheckItem[];
  artifacts: Artifact[];
  verdict: "verified" | "rejected";
  summary: string;
};

export type TaskStatus = "queued" | "active" | "verifying" | "awaiting_user" | "ready_to_merge" | "in_review" | "merged" | "closed" | "dead";

export type TaskId = `task:${string}`;

export type TaskRecord = {
  id: TaskId;
  repo: string;
  title: string;
  origin: Origin;
  /** Which coder of the pool serves the task; null while queued. */
  worker: string | null;
  /** Whether the instruction that opened it came from the user alone; reports inherit it. */
  trusted: boolean;
  sessionId: string | null;
  branch: string;
  prUrl: string | null;
  receipt: VerificationReceipt | null;
  status: TaskStatus;
  /** A close that found a run in flight; retried until it goes through (spec §4.4). */
  closePending: boolean;
  createdAt: number;
  updatedAt: number;
};

/** Statuses a task can still be worked on in. */
export const OPEN_STATUSES: readonly TaskStatus[] = ["queued", "active", "verifying", "awaiting_user", "ready_to_merge", "in_review"];

export const isOpen = (t: TaskRecord) => OPEN_STATUSES.includes(t.status);

export function newTaskId(): TaskId {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return `task:${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export const branchOf = (id: TaskId) => `domo/${id.slice("task:".length)}`;

/**
 * Whether the checks let a receipt say "verified": at least one check ran, all passed, and the commit merges cleanly.
 * The model writes the summary; it never decides this.
 */
export function canVerify(cleanMerge: boolean, checks: CheckItem[]): boolean {
  return cleanMerge && checks.length > 0 && checks.every((c) => c.passed);
}
