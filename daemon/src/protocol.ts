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
};

export type TaskView = Pick<TaskRecord, "id" | "repo" | "title" | "status" | "branch" | "receipt" | "createdAt" | "updatedAt">;

export type StateSnapshot = {
  feed: FeedItem[];
  tasks: TaskView[];
  typing: string;
  /** Only from a domod in setup mode: why it can't run its agents yet. The app opens Settings on it. */
  setupRequired?: string;
};

export type ServerEvent =
  | { type: "feed"; item: FeedItem }
  | { type: "resolved"; seq: number }
  | { type: "typing"; delta: string }
  | { type: "typing_end" }
  | { type: "tasks"; tasks: TaskView[] };

export type SendBody = { text: string };
export type AnswerBody = { callId: string; verdict: "approve" | "deny"; text?: string };
export type ActBody = { action: "merge" | "discard" | "rework"; note?: string };

export const taskView = (t: TaskRecord): TaskView => ({
  id: t.id,
  repo: t.repo,
  title: t.title,
  status: t.status,
  branch: t.branch,
  receipt: t.receipt,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
});
