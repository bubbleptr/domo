/**
 * The local protocol between domod and its clients (spec §5.1). Documented in docs/protocol.md; the Rust client
 * mirrors these shapes and reads the same fixtures.
 */
import type { Origin, TaskRecord, VerificationReceipt } from "./domain/task.ts";

export type FeedKind = "user" | "domo" | "approval" | "receipt" | "notice";

export type ApprovalCard = {
  callId: string;
  agent: string;
  /** `question` takes a typed answer; the others are approve / deny. */
  kind: "approval" | "question" | "harness" | "admit";
  tool: string;
  args: unknown;
  taskId: string | null;
  title: string | null;
  repo: string | null;
};

export type ReceiptCard = { taskId: string; title: string; repo: string; branch: string; receipt: VerificationReceipt };

/** A file the user attached to a message, kept by domod (`POST /uploads`); its bytes are at `GET /uploads/:id`. */
export type Attachment = { id: string; name: string; mime: string; size: number };

export type FeedItem = {
  seq: number;
  at: number;
  kind: FeedKind;
  body: string;
  /** `ApprovalCard` for `approval`, `ReceiptCard` for `receipt`. */
  data: ApprovalCard | ReceiptCard | null;
  origin: Origin | null;
  /** A card that has been acted on (answered, merged, discarded, superseded). */
  resolved: boolean;
  /** Files on a user's message; absent when there are none. */
  attachments?: Attachment[];
};

/** What an open task is doing now, from its coder and verifier runs. Elapsed time is the client's to count. */
export type TaskPulse = {
  /** Coder and verifier runs so far, the one in flight included. */
  runs: number;
  /** Commits on the branch beyond its base; null until counted. */
  commits: number | null;
  /** When the run in flight began; null between runs. */
  runStartedAt: number | null;
  /** The step in flight, as a short label (`Reading src/app.ts`); never a command's full text. */
  doing: string | null;
  /** Why the last run failed, if it did; an interrupt is not a failure. */
  lastError: string | null;
};

export type TaskView = Pick<TaskRecord, "id" | "repo" | "title" | "status" | "branch" | "receipt" | "worker" | "createdAt" | "updatedAt"> & {
  /** Only on open tasks. */
  pulse?: TaskPulse;
};

export type StateSnapshot = {
  feed: FeedItem[];
  tasks: TaskView[];
  typing: string;
  /** What domo is looking at before it answers, while it does. */
  activity?: string;
  /** Only from a domod in setup mode: why it can't run its agents yet. The app opens Settings on it. */
  setupRequired?: string;
};

/** `GET /feed`: a page of older history. */
export type FeedPage = { feed: FeedItem[]; more: boolean };

export type ServerEvent =
  | { type: "feed"; item: FeedItem }
  | { type: "resolved"; seq: number }
  | { type: "typing"; delta: string }
  | { type: "typing_end" }
  /** domo's step in flight (a file it reads, a task it dispatches); null when it ends or domo starts to answer. */
  | { type: "activity"; label: string | null }
  | { type: "tasks"; tasks: TaskView[] };

/** `attachments`: ids from `POST /uploads`. `text` may be empty when there are some. */
export type SendBody = { text: string; attachments?: string[] };
export type AnswerBody = { callId: string; verdict: "approve" | "deny"; text?: string };
export type ActBody = { action: "merge" | "discard" | "rework"; note?: string };

export const taskView = (t: TaskRecord): TaskView => ({
  id: t.id,
  repo: t.repo,
  title: t.title,
  status: t.status,
  branch: t.branch,
  receipt: t.receipt,
  worker: t.worker,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
});
