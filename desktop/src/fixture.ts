import initial from "../../client/fixtures/state.json";
import settings from "../../client/fixtures/settings.json";
import type { FeedItem, SendBody, ServerEvent, StateSnapshot } from "../../daemon/src/protocol.ts";
import { reduce, snapshot } from "./state";
import type { Transport } from "./transport";

// Deliberately in-memory, with no live transport import. The same data drives Rune A9.
export function fixtureTransport(seed: StateSnapshot = initial as StateSnapshot): Transport {
  let state = snapshot(seed);
  let listener: ((event: ServerEvent) => void) | undefined;
  const emit = (event: ServerEvent) => {
    state = reduce(state, event);
    listener?.(event);
  };

  function handle(method: string, path: string, body: unknown) {
    if (method === "GET") {
      if (path === "/state") return state;
      if (path === "/settings") return settings;
      if (path.startsWith("/feed?")) return { feed: [], more: false };
    }
    if (method !== "POST") throw Error("Configuration is read-only in the demo.");
    const [, group, encoded, action] = path.split("/");
    const id = decodeURIComponent(encoded ?? "");
    if (group === "send") {
      const item: FeedItem = {
        kind: "user", data: null, body: (body as SendBody).text, origin: { channel: "desktop" },
        resolved: false, seq: (state.feed.at(-1)?.seq ?? 0) + 1, at: Date.now(),
      };
      emit({ type: "feed", item });
      return { ok: true };
    }
    if (group === "decisions") {
      const item = state.openDecisions.find(entry => entry.data?.id === id);
      if (!item) throw Error("This decision is already closed.");
      emit({ type: "resolved", seq: item.seq });
      emit({ type: "tasks", tasks: state.tasks.map(t =>
        t.id === item.data?.taskId && t.status === "awaiting_user" ? { ...t, status: "active" } : t) });
      return { ok: true };
    }
    if (group === "tasks" && ["continue", "complete", "discard"].includes(action)) {
      const status = action === "complete" ? "completed" : action === "discard" ? "closed" : "active";
      emit({ type: "tasks", tasks: state.tasks.map(t =>
        t.id === id ? { ...t, updatedAt: Date.now(), status, pulse: undefined } : t) });
      if (status === "closed") {
        for (const item of state.openDecisions) {
          if (item.data?.taskId === id) emit({ type: "resolved", seq: item.seq });
        }
      }
      return { status };
    }
    if (group === "schedules" && action === "cancel") {
      emit({ type: "schedules", schedules: state.schedules.filter(s => s.id !== id) });
      return { cancelled: true };
    }
    throw Error("Unsupported demo action.");
  }

  return {
    async request<T>(method: string, path: string, body?: unknown) { return handle(method, path, body) as T; },
    async subscribe(_, onEvent) {
      listener = onEvent;
      return () => { if (listener === onEvent) listener = undefined; };
    },
    dispose() { listener = undefined; },
  };
}
