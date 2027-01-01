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
const retry = host.params.mode === "project-retry";
const delivery = host.params.mode === "project-delivery" || host.params.mode === "project-old";
const task = { id: "task:12345678" as const, title: "Boreal report", projectId: "proj:Boreal", worker: "writer",
  createdAt: 1, updatedAt: 2, summary: "Delivered", artifacts: [{ label: "Report", path: "report.txt" }] };
const atlas = (seq: number) => ({ ...user(seq, "Atlas " + seq), projectId: "proj:Atlas" });
let failed = false;
const projects = ["Atlas", "Boreal"].map(name => ({ id: "proj:" + name, name, status: "active" as const, rev: 1, createdAt: 0, updatedAt: 0 }));
const feed = history ? Array.from({ length: 200 }, (_, i) => i ? user(i + 2, String(i)) : choice)
  : host.params.mode === "project-window" ? Array.from({ length: 200 }, (_, i) => atlas(i + 80))
  : host.params.mode === "project-inbox" ? [{ ...choice, projectId: "proj:Boreal" }]
  : projectMode ? [{ ...choice, seq: 30 }] : [choice];
const fixture = fixtureTransport({
  ...(projectMode && { projects, ...(host.params.mode === "project-old" ? { projectChat: true } : { projectStreams: {} }) }),
  feed: delivery ? [{ ...user(30, "Earlier delivery"), kind: "domo", tasks: [{ id: "task:abcd1234", title: "Older" }] }] : feed,
  typing: "", tasks: delivery ? [{ ...task, status: "in_review" }] : [], schedules: [{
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
      if (host.params.mode === "project-reconnect" && subscriptions > 1) {
        receive({ type: "typing", projectId: "proj:Atlas", delta: "resumed" });
        receive({ type: "activity", projectId: "proj:Boreal", label: "Checking Boreal" });
        receive({ type: "typing", projectId: "proj:Atlas", delta: "!" });
      }
      setTimeout(() => receive({ type: "typing", delta: "Global stream" }), 200);
      if (host.params.mode === "project-reconnect" && subscriptions === 1) setTimeout(() => lost(Error("Offline")), 100);
      if (retry && subscriptions === 1) setTimeout(() => lost(Error("Offline")), 300);
      if (retry && subscriptions === 2) setTimeout(() => {
        for (let i = 32; i <= 81; i++) receive({ type: "feed", item: atlas(i) });
      }, 500);
    }
    if (history) receive({ type: "feed", item: user(++seq, "Latest") });
    return fixture.subscribe(focused, receive, lost);
  },
  async request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown) {
    if (host.params.mode === "project-reconnect" && subscriptions > 1 && path === "/state") {
      return { projects, tasks: [], feed, typing: "", projectStreams: { "proj:Atlas": { typing: "Atlas resumed" } } } as T;
    }
    if (path === "/feed?scope=global&before=80&limit=50") return { feed: [user(70, "Global head")], more: true } as T;
    if (path === "/feed?scope=global&before=70&limit=50") return { feed: [user(1, "Earlier global")], more: false } as T;
    if (delivery && path === "/task-views/task:abcd1234") return { ...task, id: "task:abcd1234", title: "Older", status: "completed" } as T;
    if (delivery && path === "/send") return fixture.request<T>(method, path, body);
    if (retry && path.startsWith("/feed?projectId=proj:Atlas")) {
      if (subscriptions === 1) return { feed: [atlas(20)], more: false } as T;
      if (!failed) { failed = true; throw Error("Offline"); }
      if (path.includes("before=32&")) return { feed: [atlas(20), atlas(31)], more: false } as T;
      return { feed: Array.from({ length: 50 }, (_, i) => atlas(i + 32)), more: true } as T;
    }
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
