import { host } from "nsh";
import type { FeedItem, SendBody, ServerEvent } from "../../daemon/src/protocol.ts";
import { fixtureTransport } from "./fixture";
import { start } from "./shell";
import type { Transport } from "./transport";

// Exercise different HTTP/stream orderings without starting a real service.
const choice: FeedItem = {
  seq: 2, at: 2, kind: "decision", body: "Review the plan", resolved: false, origin: null,
  data: {
    id: "plan", agent: "writer", subject: "Plan", kind: "custom", tag: "Review", tone: "active",
    taskId: null, chatSettles: false, evidence: { kind: "generic" },
    offers: { approve: { label: "Accept" }, deny: { label: "Reject" }, reply: { label: "Suggest", submitLabel: "Send" } },
  },
};
const user = (seq: number, body: string): FeedItem => ({
  ...choice, kind: "user", data: null, seq, body, origin: { channel: "desktop" },
});
const history = host.params.mode === "history";
const feed = history ? Array.from({ length: 200 }, (_, i) => i ? user(i + 2, String(i)) : choice) : [choice];
const fixture = fixtureTransport({
  feed, typing: "", tasks: [], schedules: [{
    id: "sched:12345678", title: "Read", prompt: "", kind: "once", nextRunAt: 100, lastFiredAt: null, createdAt: 0,
  }],
});
let emit: (event: ServerEvent) => void;
let seq = feed.at(-1)!.seq;
const transport: Transport = {
  ...fixture,
  async subscribe(focused, receive, lost) {
    emit = receive;
    if (history) receive({ type: "feed", item: user(++seq, "Latest") });
    return fixture.subscribe(focused, receive, lost);
  },
  async request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown) {
    if (path === "/schedules/sched%3A12345678/cancel") return { cancelled: true } as T;
    if (path === "/feed?before=2&limit=50") return { feed: [user(1, "First")], more: false } as T;
    if (path === "/decisions/plan") {
      emit({ type: "resolved", seq: choice.seq });
      throw Error("Already decided");
    }
    if (path === "/send") {
      const message = (body as SendBody).text;
      const echo = () => emit({ type: "feed", item: user(++seq, message) });
      if (host.params.mode === "race") {
        echo();
        throw Error("Disconnected after delivery");
      }
      if (host.params.mode === "reply") {
        echo();
        emit({ type: "feed", item: { ...user(++seq, "Already done"), kind: "domo" } });
      } else {
        emit({ type: "feed", item: { ...user(++seq, message), artifactRef: { label: "Review", path: "note.md" } } });
        setTimeout(echo, 300);
      }
      return { ok: true } as T;
    }
    return fixture.request<T>(method, path, body);
  },
};
start(transport, false);
