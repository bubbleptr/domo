// Supplemental states not present in the daemon-generated A9 fixture.
import { cleanup, host, mount } from "nsh";
import type { FeedItem, TaskView } from "../../../daemon/src/protocol.ts";
import { fixtureTransport } from "../fixture";
import { createModel } from "../model";
import { Inbox, Schedules, Tasks } from "./Work";

mount(() => {
  const now = Date.now();
  const base = { worker: "coder-1", summary: null, artifacts: [], updatedAt: now, createdAt: now };
  const pulse = { runs: 1, doing: null, runStartedAt: null, lastError: null };
  const tasks: TaskView[] = [
    { ...base, id: "task:queued", title: "Add keyboard shortcut", status: "queued" },
    { ...base, id: "task:waiting", title: "Update the changelog", status: "active", pulse: { ...pulse, queuedOn: "coder-1" } },
    { ...base, id: "task:paused", title: "Revise the report", status: "active", pulse: { ...pulse, stalled: true } },
    { ...base, id: "task:dead", title: "Retry the build", status: "dead", pulse: { ...pulse, runs: 3, lastError: "exit code 1" } },
  ];
  for (let i = 1; i <= 10; i++) {
    tasks.push({ ...base, id: `task:done${i}`, title: `Build ${i}`, status: "completed", updatedAt: now - i });
  }
  const openDecisions: FeedItem[] = [];
  if (host.params.page === "approval") {
    tasks.push({ ...base, id: "task:confirm", title: "Save the report", status: "awaiting_user" });
    openDecisions.push({
      kind: "decision", seq: 1, at: now, body: "Allow write?", resolved: false, origin: null,
      data: {
        id: "call:write", kind: "call", tag: "Approval", tone: "attention", agent: "coder-1",
        taskId: "task:confirm", subject: "Write the report", chatSettles: false,
        offers: { approve: { label: "Allow" }, deny: { label: "Deny" } },
        evidence: { kind: "call", callKind: "approval", tool: "write", args: { path: "report.txt" } },
      },
    });
  }
  const schedule = { prompt: "Check for failed runs", createdAt: now, lastFiredAt: null, nextRunAt: now + 60_000 };
  const model = createModel(fixtureTransport({
    tasks, typing: "", feed: [], openDecisions,
    schedules: [
      { ...schedule, title: "Review tasks", kind: "once", id: "sched:12345678" },
      { ...schedule, title: "Check the morning build", kind: "cron", id: "sched:abcd1234",
        cadence: "0,5,10,15,20,25,30,35,40,45,50,55 8,9,10,11,12,13,14,15,16,17,18 * * 1-5" },
    ],
  }), true);
  cleanup(model.dispose);
  void model.connect();
  if (host.params.page === "schedules") return <Schedules model={model} />;
  if (host.params.page === "inbox") return <Inbox model={model} />;
  return <Tasks model={model} />;
});
