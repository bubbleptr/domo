import type { FeedItem, ServerEvent, StateSnapshot } from "../../daemon/src/protocol.ts";

export type State = StateSnapshot & { openDecisions: FeedItem[]; schedules: NonNullable<StateSnapshot["schedules"]> };

export function mergeFeed(older: FeedItem[], newer: FeedItem[]) {
  const items = new Map(older.map(item => [item.seq, item]));
  for (const item of newer) items.set(item.seq, item);
  return [...items.values()].sort((a, b) => a.seq - b.seq);
}

// The Inbox may contain decisions older than the current chat window.
export function snapshot(data: StateSnapshot): State {
  const openDecisions = mergeFeed(data.openDecisions ?? [], data.feed)
    .filter(item => item.kind === "decision" && item.data?.id && !item.resolved);
  return { ...data, openDecisions, schedules: data.schedules ?? [] };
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

export function reduce(state: State, event: ServerEvent): State {
  switch (event.type) {
    case "feed": {
      const item = event.item;
      if (state.feed.some(entry => entry.seq === item.seq)) return state;
      const feed = item.seq > (state.feed.at(-1)?.seq ?? 0)
        ? [...state.feed, item] : mergeFeed(state.feed, [item]);
      const next = { ...state, feed };
      if (item.kind === "domo") {
        next.typing = "";
        next.activity = undefined;
      }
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
    case "tasks": return { ...state, tasks: event.tasks };
    case "schedules": return { ...state, schedules: event.schedules };
    case "typing": return { ...state, activity: undefined, typing: state.typing + event.delta };
    case "typing_end": return { ...state, typing: "" };
    case "activity": return { ...state, activity: event.label ?? undefined };
    default: return state;
  }
}
