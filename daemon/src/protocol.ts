/**
 * The local protocol between domod and its clients. Documented in docs/protocol.md; the Rust client mirrors these
 * shapes and reads the same fixtures.
 */
import type {
  DecisionAnswer,
  DecisionCard,
  DecisionEvidence,
  DecisionOffer,
  DecisionOffers,
  DecisionOutcome,
  DecisionReplyOffer,
  DecisionTone,
  EvidenceRow,
} from "./domain/decision.ts";
import type { Artifact, Origin, TaskRecord } from "./domain/task.ts";

export type {
  Artifact,
  DecisionAnswer,
  DecisionCard,
  DecisionEvidence,
  DecisionOffer,
  DecisionOffers,
  DecisionOutcome,
  DecisionReplyOffer,
  DecisionTone,
  EvidenceRow,
};

export type FeedKind = "user" | "domo" | "decision" | "notice";

/** A file the user attached to a message, kept by domod (`POST /uploads`); its bytes are at `GET /uploads/:id`. */
export type Attachment = { id: string; name: string; mime: string; size: number };

export type FeedItem = {
  seq: number;
  at: number;
  kind: FeedKind;
  body: string;
  /** `DecisionCard` for `decision`. */
  data: DecisionCard | null;
  origin: Origin | null;
  /** A card that has been acted on (approved, denied, replied, discarded, superseded). */
  resolved: boolean;
  /** Files on a user's message; absent when there are none. */
  attachments?: Attachment[];
  /** Artifacts reported with a domo completion reply; absent when there are none. */
  artifacts?: Artifact[];
};

/** What an open task is doing now, from its teammate runs. Elapsed time is the client's to count. */
export type TaskPulse = {
  /** Teammate runs so far, the one in flight included. */
  runs: number;
  /** When the run in flight began; null between runs. */
  runStartedAt: number | null;
  /** The step in flight, as a short label (`Reading src/app.ts`); never a command's full text. */
  doing: string | null;
  /** Why the last run failed, if it did; an interrupt is not a failure. */
  lastError: string | null;
  /** Which teammate currently has a run in flight for this task, if any. */
  runningOn?: string | null;
  /** Which teammate's inbox currently holds a ready queued turn for this task, if not running. */
  queuedOn?: string | null;
  /** True when a failed run's events are waiting on retry backoff. */
  retrying?: boolean;
  /** True when an active task has no live run, no pending events, and no open question. */
  stalled?: boolean;
};

export type TaskView = Pick<TaskRecord, "id" | "title" | "status" | "worker" | "summary" | "artifacts" | "createdAt" | "updatedAt"> & {
  /** Only on open tasks. */
  pulse?: TaskPulse;
  /** Only on `in_review` tasks whose latest submission the user marked read in the Inbox. */
  reviewRead?: true;
};

export type ScheduleKind = "once" | "interval" | "cron";

export type ScheduleView = {
  id: string;
  title: string;
  prompt: string;
  kind: ScheduleKind;
  cadence?: string;
  tz?: string;
  nextRunAt: number;
  lastFiredAt: number | null;
  createdAt: number;
};

export type StateSnapshot = {
  feed: FeedItem[];
  /** Unresolved decisions regardless of feed window age, for the Inbox view. */
  openDecisions?: FeedItem[];
  tasks: TaskView[];
  /** Armed reminders and recurring check-ins, sorted by `nextRunAt`. */
  schedules?: ScheduleView[];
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
  | { type: "tasks"; tasks: TaskView[] }
  | { type: "schedules"; schedules: ScheduleView[] }
  /**
   * Something the user should hear about while no focused window is connected; the window posts it as a system
   * notification under `id`, which every window gets alike, so two windows of one app show it once.
   */
  | { type: "notify"; id: string; title: string; body: string };

/** `attachments`: ids from `POST /uploads`. `text` may be empty when there are some. */
export type SendBody = { text: string; attachments?: string[] };
export type DecideBody = DecisionAnswer;
export type ContinueBody = { instruction?: string };

export const taskView = (t: TaskRecord): TaskView => ({
  id: t.id,
  title: t.title,
  status: t.status,
  worker: t.worker,
  summary: t.summary,
  artifacts: t.artifacts,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
});
