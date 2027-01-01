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
import type { Artifact, ArtifactComment, ArtifactKind, ArtifactRef, Origin, TaskRecord, TaskStatus } from "./domain/task.ts";

export type {
  Artifact,
  ArtifactComment,
  ArtifactKind,
  ArtifactRef,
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
  /** Scope when the item was recorded. Claiming a task does not move earlier messages. */
  projectId?: string;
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
  /** Artifacts reported with a domo completion reply or presented via `present_artifact`; absent when there are none. */
  artifacts?: Artifact[];
  /** Optional artifact reference when a user message comments on a specific artifact or anchor. */
  artifactRef?: ArtifactRef;
  /** Tasks whose delivery a domo reply reports, so the bubble can offer to complete them; absent when none. */
  tasks?: ReportedTask[];
};

export type ReportedTask = { id: string; title: string };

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

/** Shared by snapshots, task events and GET /task-views/:id (single record without live pulse). */
export type TaskView = Pick<TaskRecord, "id" | "title" | "status" | "worker" | "summary" | "artifacts" | "createdAt" | "updatedAt"> & {
  workItemId?: string;
  projectId?: string;
  constraintsStatus?: TaskRecord["constraintsStatus"];
  /** Only on open tasks. */
  pulse?: TaskPulse;
  /** Only on tasks an MCP client (such as Claude Code) dispatched through `POST /tasks`. */
  via?: "mcp";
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

/** Private Unix-socket operation for the packaged supervisor. No snapshot changes. */
export const MANAGED_STOP_PATH = "/managed/stop-if-idle";

export type ProjectSummary = {
  id: string;
  name: string;
  status: "active" | "archived";
  createdAt: number;
  updatedAt: number;
  rev: number;
  description?: string;
  repo?: string;
};

export type ProjectDetail = ProjectSummary & {
  rootPath?: string;
  constraintsPath?: string;
  rootOffline?: boolean;
  constraintsOffline?: boolean;
};

export type StateSnapshot = {
  feed: FeedItem[];
  /** Unresolved decisions regardless of feed window age, for the Inbox view. */
  openDecisions?: FeedItem[];
  tasks: TaskView[];
  /** Armed reminders and recurring check-ins, sorted by `nextRunAt`. */
  schedules?: ScheduleView[];
  projects?: ProjectSummary[];
  /** Explicit support for scoped sends and history, independent of project registration. */
  projectChat?: boolean;
  /** Present only with isolated chats. Top-level typing/activity belong to global Chat. */
  projectStreams?: Record<string, { typing: string; activity?: string }>;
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
  | { type: "typing"; delta: string; projectId?: string }
  | { type: "typing_end"; projectId?: string }
  /** domo's step in flight (a file it reads, a task it dispatches); null when it ends or domo starts to answer. */
  | { type: "activity"; label: string | null; projectId?: string }
  | { type: "tasks"; tasks: TaskView[] }
  | { type: "schedules"; schedules: ScheduleView[] }
  | { type: "projects"; projects: ProjectSummary[] }
  /**
   * Something the user should hear about while no focused window is connected; the window posts it as a system
   * notification under `id`, which every window gets alike, so two windows of one app show it once.
   */
  | { type: "notify"; id: string; title: string; body: string };

/** `attachments`: ids from `POST /uploads`. `text` may be empty when there are some. */
export type SendBody = { text: string; projectId?: string; attachments?: string[]; artifactRef?: ArtifactRef };
export type DecideBody = DecisionAnswer;
export type ContinueBody = { instruction?: string };

/** `POST /tasks`: a task from an MCP client. `attachments` are ids from `POST /uploads`. */
export type DispatchBody = { title: string; instruction: string; worker?: string; attachments?: string[] };
export type DispatchResult = { taskId: string; worker: string | null };
/** `POST /tasks/:id/append`: a follow-up instruction from an MCP client. */
export type AppendBody = { instruction: string; interrupt?: boolean; attachments?: string[] };
export type AppendResult = { queued: true; interrupted: boolean };
/** `POST /decisions/:id/answer`: an MCP client's reply to a `chatSettles: true` card. */
export type AnswerBody = { text: string };

/** A teammate an MCP client may name as `worker`. */
export type TeammateInfo = { name: string; runtime: "pi" | "codex"; description: string | null };

/** One task as `GET /tasks` reports it: the ledger row plus what it is doing and waiting on. */
export type TaskInspection = {
  taskId: string;
  workItemId?: string;
  projectId?: string;
  title: string;
  status: TaskStatus;
  worker: string | null;
  summary: string | null;
  /** Snapshots under `~/.domo/artifacts/<taskHex>/`, absolute paths. */
  artifacts: Artifact[];
  createdAt: number;
  updatedAt: number;
  runs: number;
  running: boolean;
  waitingOn: { kind: string; tool: string } | null;
  openDecisions: { id: string; tag: string; subject: string; question?: string; offers: string[]; chatSettles: boolean }[];
  stalled: boolean;
  /** Stalled again after Domo's one automatic nudge: it stays stalled until someone sends `append_task` or Continue. */
  needsFollowUp: boolean;
  /** `end.kind` is `sent`, `silent` or `deferred` (waiting on a question). */
  lastRun: { startedAt: number; end: { kind: string } | null; error: string | null } | null;
};

/** `GET /tasks?includeClosed=1`: the teammates and tasks an MCP client works with. */
export type TasksInspection = { teammates: TeammateInfo[]; tasks: TaskInspection[] };

export const taskView = (t: TaskRecord): TaskView => ({
  id: t.id,
  workItemId: t.workItemId,
  ...(t.projectId ? { projectId: t.projectId } : {}),
  ...(t.constraintsStatus ? { constraintsStatus: t.constraintsStatus } : {}),
  title: t.title,
  status: t.status,
  worker: t.worker,
  summary: t.summary,
  artifacts: t.artifacts,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
  ...(t.via === "mcp" ? { via: "mcp" as const } : {}),
});
