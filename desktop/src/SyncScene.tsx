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
const projectMode = typeof host.params.mode === "string" && host.params.mode.startsWith("project");
const projects = ["Atlas", "Boreal"].map(name => ({ id: "proj:" + name, name, status: "active" as const, rev: 1, createdAt: 0, updatedAt: 0 }));
const feed = history ? Array.from({ length: 200 }, (_, i) => i ? user(i + 2, String(i)) : choice)
  : projectMode ? [{ ...choice, seq: 30 }] : [choice];
const fixture = fixtureTransport({
  ...(projectMode && { projects, ...(host.params.mode !== "project-old" && { projectChat: true }) }),
  feed, typing: "", tasks: [], schedules: [{
    id: "sched:12345678", title: "Read", prompt: "", kind: "once", nextRunAt: 100, lastFiredAt: null, createdAt: 0,
  }],
});
let emit: (event: ServerEvent) => void;
let subscriptions = 0;
let seq = feed.at(-1)!.seq;
const transport: Transport = {
  ...fixture,
  async upload(file, signal) {
    await new Promise(resolve => setTimeout(resolve, 300));
    return fixture.upload(file, signal);
  },
  async subscribe(focused, receive, lost) {
    emit = receive;
    if (projectMode) {
      subscriptions++;
      receive({ type: "activity", label: "Global command" });
      setTimeout(() => receive({ type: "typing", delta: "Global stream" }), 200);
      if (host.params.mode === "project-reconnect" && subscriptions === 1) setTimeout(() => lost(Error("Offline")), 100);
    }
    if (history) receive({ type: "feed", item: user(++seq, "Latest") });
    return fixture.subscribe(focused, receive, lost);
  },
  async request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown) {
    if (path === "/feed?projectId=proj:Atlas&limit=50") {
      const title = subscriptions > 1 ? "Reconnected Atlas" : "Atlas head";
      if (host.params.mode === "project-reconnect" && subscriptions === 1) await new Promise(resolve => setTimeout(resolve, 900));
      return { feed: [{ ...user(20, title), projectId: "proj:Atlas" }, choice], more: true } as T;
    }
    if (path === "/feed?projectId=proj:Atlas&before=20&limit=50") {
      await new Promise(resolve => setTimeout(resolve, 500));
      return { feed: [{ ...user(10, "Earlier Atlas"), projectId: "proj:Atlas" }], more: false } as T;
    }
    if (projectMode && path === "/send") {
      const { projectId, text } = body as SendBody;
      if (projectId === "proj:Atlas") {
        await new Promise(resolve => setTimeout(resolve, 500));
        throw Error("Atlas failed");
      }
      emit({ type: "feed", item: { ...user(++seq, text), projectId } });
      return { ok: true } as T;
    }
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
