import type { FeedItem, SendBody, ServerEvent, StateSnapshot, TaskView } from "../../daemon/src/protocol.ts";

export type State = StateSnapshot & { openDecisions: FeedItem[]; schedules: NonNullable<StateSnapshot["schedules"]> };

// Older domod ledgers can still contain pre-decision calls. Only known call
// kinds get actions. Never infer an approval from the body of a message.
function normalizeItem(item: FeedItem): FeedItem {
  if ((item.kind as string) !== "approval") return item;
  const old = item.data as unknown as Record<string, unknown> | null;
  if (!old || typeof old.callId !== "string" || !old.callId.trim() || /[/\\\x00-\x1f]/.test(old.callId)) return item;
  const kind = old.kind;
  const question = kind === "question";
  if (!question && ((kind !== "approval" && kind !== "harness") || typeof old.tool !== "string" || !old.tool)) return item;
  const agent = typeof old.agent === "string" ? old.agent : "";
  const tag = question ? "Question" : "Approval";
  return { ...item, kind: "decision", data: {
    id: "call:" + old.callId, kind: "call", tag, agent, tone: question ? "active" : "attention",
    taskId: typeof old.taskId === "string" ? old.taskId : null,
    subject: typeof old.title === "string" ? old.title : agent || tag, chatSettles: question,
    offers: question ? { reply: { label: "Send" } } : { approve: { label: "Allow" }, deny: { label: "Deny" } },
    evidence: question ? { kind: "generic", summary: item.body }
      : { kind: "call", callKind: kind, tool: old.tool as string, args: old.args },
  } };
}

function normalizeTasks(tasks: TaskView[]): TaskView[] {
  return tasks.map(task => {
    switch (task.status as string) {
      case "verifying": return { ...task, status: "active" };
      case "ready_to_merge":
      case "merged": return { ...task, status: "completed" };
      default: return task;
    }
  });
}

// A review comment can have exactly the same text as a pending chat message.
export function composerEcho(body: SendBody, item: FeedItem) {
  const ids = body.attachments ?? [];
  return item.kind === "user" && (!item.origin || item.origin.channel === "desktop")
    && body.projectId === item.projectId
    && !item.artifactRef && !body.artifactRef && item.body === body.text
    && (item.attachments?.length ?? 0) === ids.length && ids.every((id, i) => id === item.attachments?.[i]?.id);
}

// Typing deltas are unnumbered. /state may already include a prefix of the
// buffered deltas. Match only whole events and never cross a reply boundary.
export function replay(data: StateSnapshot, queue: ServerEvent[]) {
  const latest = data.feed.at(-1)?.seq ?? 0;
  // The reducer ignores duplicate final replies. Discard their already-
  // finished streams too, even if the snapshot no longer has typing text.
  const streams = new Map<string | undefined, number[]>();
  for (const [i, event] of queue.entries()) {
    if (event.type !== "typing" && event.type !== "typing_end" && event.type !== "activity"
      && !(event.type === "feed" && event.item.kind === "domo")) continue;
    const id = event.type === "feed" ? event.item.projectId : event.projectId;
    if (!streams.has(id)) streams.set(id, []);
    streams.get(id)!.push(i);
  }
  const skip = new Set<number>();
  for (const [id, indices] of streams) {
    const typing = id ? data.projectStreams?.[id]?.typing ?? "" : data.typing;
    let through = -1;
    for (const i of indices) {
      const event = queue[i]!;
      if (event.type === "feed" && event.item.seq <= latest) through = i;
    }
    let prefix = "";
    for (const i of indices) {
      if (i <= through) continue;
      const event = queue[i]!;
      if (event.type === "typing_end" || event.type === "feed") break;
      if (event.type !== "typing") continue;
      prefix += event.delta;
      if (prefix.length > typing.length) break;
      if (typing.endsWith(prefix)) through = i;
    }
    for (const i of indices) if (i <= through) skip.add(i);
  }
  return queue.filter((_, i) => !skip.has(i));
}

export function mergeFeed(older: FeedItem[], newer: FeedItem[]) {
  const items = new Map(older.map(item => [item.seq, normalizeItem(item)]));
  for (const item of newer) items.set(item.seq, normalizeItem(item));
  return [...items.values()].sort((a, b) => a.seq - b.seq);
}

// The Inbox may contain decisions older than the current chat window.
export function snapshot(data: StateSnapshot): State {
  const openDecisions = mergeFeed(data.openDecisions ?? [], data.feed)
    .filter(item => item.kind === "decision" && item.data?.id && !item.resolved);
  return { ...data, feed: data.feed.map(normalizeItem), tasks: normalizeTasks(data.tasks), openDecisions, schedules: data.schedules ?? [] };
}

// Refocusing replaces the SSE subscription. Keep loaded pages only when the new
// snapshot overlaps them, so a long disconnection cannot leave a hole in history.
export function reconcile(current: State, data: StateSnapshot): State {
  const next = snapshot(data);
  const first = data.feed[0]?.seq;
  if (first == null || !current.feed.some(item => item.seq === first)) return next;
  const open = new Set(next.openDecisions.map(item => item.seq));
  const earlier = current.feed.filter(item => item.seq < first).map(item =>
    item.kind === "decision" && data.openDecisions && !open.has(item.seq)
      ? { ...item, resolved: true } : item);
  return earlier.length ? { ...next, feed: [...earlier, ...next.feed] } : next;
}

function updateStream(state: State, id: string | undefined, patch: Partial<Pick<State, "typing" | "activity">>): State {
  if (!id) return { ...state, ...patch };
  if (!state.projectStreams) return state;
  const stream = state.projectStreams[id] ?? { typing: "" };
  return { ...state, projectStreams: { ...state.projectStreams, [id]: { ...stream, ...patch } } };
}

export function reduce(state: State, event: ServerEvent): State {
  switch (event.type) {
    case "feed": {
      const item = normalizeItem(event.item);
      if (state.feed.some(entry => entry.seq === item.seq)) return state;
      const feed = item.seq > (state.feed.at(-1)?.seq ?? 0)
        ? [...state.feed, item] : mergeFeed(state.feed, [item]);
      const next = { ...state, feed };
      if (item.kind === "domo") return updateStream(next, item.projectId, { typing: "", activity: undefined });
      if (item.kind === "decision" && item.data?.id && !item.resolved) {
        next.openDecisions = mergeFeed(state.openDecisions, [item]);
      }
      return next;
    }
    case "resolved":
      return {
        ...state,
        openDecisions: state.openDecisions.filter(item => item.seq !== event.seq),
        feed: state.feed.map(item => item.seq === event.seq ? { ...item, resolved: true } : item),
      };
    case "tasks": return { ...state, tasks: normalizeTasks(event.tasks) };
    case "projects": {
      // A buffered pre-snapshot event cannot remove or roll back a project.
      const revisions = new Map(event.projects.map(p => [p.id, p.rev]));
      if (state.projects?.some(p => (revisions.get(p.id) ?? 0) < p.rev)) return state;
      return { ...state, projects: event.projects };
    }
    case "schedules": return { ...state, schedules: event.schedules };
    case "typing": {
      const text = event.projectId ? state.projectStreams?.[event.projectId]?.typing ?? "" : state.typing;
      return updateStream(state, event.projectId, { activity: undefined, typing: text + event.delta });
    }
    case "typing_end": return updateStream(state, event.projectId, { typing: "" });
    case "activity": return updateStream(state, event.projectId, { activity: event.label ?? undefined });
    default: return state;
  }
}
