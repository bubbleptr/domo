/** Where a message came from, so the answer goes back there. */
export type Origin = { channel: string; replyTo?: string };

/** Artifact category used by clients to select inline / stage renderers. */
export type ArtifactKind = "image" | "document" | "table" | "file";

/** A file snapshot delivered by a teammate or presented by domo (`<home>/artifacts/...`). */
export type Artifact = {
  id?: string;
  rev?: number;
  kind?: ArtifactKind;
  label: string;
  path: string;
};

/** One inline highlight comment attached to an artifact reference. */
export type ArtifactComment = {
  quote: string;
  body: string;
};

/** Optional reference attached to a user message commenting on a specific artifact or section/rows. */
export type ArtifactRef = {
  id?: string;
  rev?: number;
  label: string;
  path: string;
  kind?: ArtifactKind;
  anchor?: string;
  excerpt?: string;
  comments?: ArtifactComment[];
};

export type TaskStatus = "queued" | "active" | "awaiting_user" | "in_review" | "completed" | "closed" | "dead";

export type TaskId = `task:${string}`;

/** Which entry dispatched the task: domo's canvas, or an MCP client such as Claude Code. */
export type TaskVia = "domo" | "mcp";

export type TaskRecord = {
  id: TaskId;
  workItemId: string;
  projectId?: string;
  constraintsStatus?: "included" | "truncated" | "offline";
  title: string;
  origin: Origin;
  /** An `mcp` task reports to the feed and desktop instead of waking domo. */
  via: TaskVia;
  /** Which teammate serves the task; null while queued. */
  worker: string | null;
  sessionId: string | null;
  summary: string | null;
  artifacts: Artifact[];
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
};

/** Statuses a task can still be worked on in. */
export const OPEN_STATUSES: readonly TaskStatus[] = ["queued", "active", "awaiting_user", "in_review"];

export const isOpen = (t: TaskRecord) => OPEN_STATUSES.includes(t.status);

export function newTaskId(): TaskId {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return `task:${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
