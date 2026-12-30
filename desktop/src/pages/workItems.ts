import type { DecisionTone, FeedItem, StateSnapshot, TaskView } from "../../../daemon/src/protocol.ts";

export const lanes = [
  { id: "queued", title: "Queued" },
  { id: "in-progress", title: "In progress" },
  { id: "in-review", title: "In review" },
  { id: "done", title: "Done" },
] as const;
type Lane = (typeof lanes)[number]["id"];

export function lane(task: TaskView): Lane {
  switch (task.status) {
    case "queued": return "queued";
    case "active":
    case "awaiting_user": return "in-progress";
    case "in_review": return "in-review";
    default: return "done";
  }
}

export function ago(now: number, at: number) {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes <= 0) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h ago`;
  return `${Math.floor(minutes / 1440)} d ago`;
}

export function until(now: number, due: number) {
  if (due <= now) return "due now";
  if (due - now < 60_000) return "in <1m";
  const minutes = Math.round((due - now) / 60_000);
  if (minutes < 60) return `in ${minutes}m`;
  if (minutes >= 1440) return `in ${Math.floor(minutes / 1440)}d`;
  return `in ${Math.floor(minutes / 60)}h` + (minutes % 60 ? ` ${minutes % 60}m` : "");
}

export function status(task: TaskView, decision: FeedItem | undefined, now: number): [string, DecisionTone] {
  const { worker, pulse } = task;
  switch (task.status) {
    case "queued": return [worker ? `Queued for ${worker}` : "Queued", "muted"];
    case "active":
    case "awaiting_user": {
      if (decision?.data?.evidence?.kind === "call") return ["Needs approval", "attention"];
      if (decision) return ["Waiting on reply", "active"];
      if (task.status === "awaiting_user") return ["Waiting on reply", "attention"];
      if (pulse?.runStartedAt != null) {
        const mins = Math.floor((now - pulse.runStartedAt) / 60_000);
        const elapsed = mins < 1 ? "under a minute" : mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h`;
        return [`Running · ${elapsed}`, "active"];
      }
      if (pulse?.retrying) return ["Retrying", "attention"];
      if (pulse?.stalled) return ["Needs follow-up", "attention"];
      if (pulse?.queuedOn && !pulse.runningOn) return [`Waiting for ${pulse.queuedOn}`, "muted"];
      return ["Between runs", "active"];
    }
    case "in_review": return ["In review", "attention"];
    case "completed": return ["Completed", "pass"];
    case "closed": return ["Closed", "muted"];
    case "dead": return ["Failed", "danger"];
    default: return ["Unknown", "muted"];
  }
}

export function stopLabel({ status, pulse }: TaskView) {
  const queued = pulse?.queuedOn && !pulse.runningOn;
  const running = pulse?.runStartedAt != null || (status === "active" && !pulse?.stalled && !queued);
  return running ? "Stop" : "Discard";
}

export function byline(task: TaskView, now?: number) {
  return [task.worker, task.via === "mcp" && "via MCP", now && task.updatedAt && ago(now, task.updatedAt)]
    .filter(Boolean).join(" · ");
}

type InboxEntry =
  | { key: string; at: number; item: FeedItem; task?: never }
  | { key: string; at: number; item?: never; task: TaskView };

export function inboxEntries(state: StateSnapshot, dismissed: (id: string) => boolean) {
  const entries: InboxEntry[] = [];
  for (const item of state.openDecisions ?? []) {
    if (item.data && !item.resolved) entries.push({ key: String(item.seq), at: item.at, item });
  }
  for (const task of state.tasks) {
    if (task.status === "in_review" || (task.status === "dead" && !dismissed(task.id))) {
      entries.push({ key: task.id, at: task.updatedAt, task });
    }
  }
  // Decisions first when timestamps match, then reviews and failures.
  return entries.sort((a, b) =>
    b.at - a.at || (b.item?.seq ?? 0) - (a.item?.seq ?? 0) ||
    Number(b.task?.status === "in_review") - Number(a.task?.status === "in_review"));
}
