/** Where a message came from, so the answer goes back there. */
export type Origin = { channel: string; replyTo?: string };

/** A file snapshot delivered by a teammate on task submission (`<home>/artifacts/...`). */
export type Artifact = { label: string; path: string };

export type TaskStatus = "queued" | "active" | "awaiting_user" | "in_review" | "completed" | "closed" | "dead";

export type TaskId = `task:${string}`;

/** Which entry dispatched the task: domo's canvas, or an MCP client such as Claude Code. */
export type TaskVia = "domo" | "mcp";

export type TaskRecord = {
  id: TaskId;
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
