import { afterEach, expect, test } from "bun:test";
import type { RunInput } from "@aoa-dev/sdk";
import type { ServerEvent } from "../src/protocol.ts";
import { RecordingAdapter, cleanup, implement, verifyScript, world } from "./support.ts";

afterEach(cleanup);

test("one-shot reminders accept inMs and local at, fire once via replyFallback, and clear from state", async () => {
  const w = await world({
    timeZone: "Asia/Shanghai",
    domo: [
      {
        calls: [
          {
            tool: "create_schedule",
            callId: "s1",
            args: { title: "Check staging", prompt: "Remind user to check staging.", inMs: 30 * 60_000 },
          },
          { tool: "notify", callId: "n1", args: { body: "I will remind you in 30 minutes." } },
        ],
      },
      // Timer run relies on replyFallback (plain text, no explicit notify call).
      { text: "Time to check staging!" },
      {
        calls: [
          {
            tool: "create_schedule",
            callId: "s2",
            args: (input: RunInput) => {
              const userPayload = input.events[0]!.payload as { at: string; tz: string };
              expect(userPayload.tz).toBe("Asia/Shanghai");
              expect(userPayload.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/);
              return {
                title: "Morning check",
                prompt: "Remind user about release.",
                at: "2026-11-19T09:00:00+08:00",
              };
            },
          },
          { tool: "notify", callId: "n2", args: { body: "Scheduled for tomorrow 09:00 +08:00." } },
        ],
      },
      { calls: [{ tool: "notify", callId: "n3", args: { body: "Release reminder!" } }] },
    ],
  });

  const start = w.clock.now(); // 2026-11-18T09:00:00.000Z = 17:00+08:00
  w.d.send("remind me in 30m to check staging");
  await w.settle();

  expect(w.d.state().schedules).toEqual([
    {
      id: expect.stringMatching(/^sched:[0-9a-f]{8}$/),
      title: "Check staging",
      prompt: "Remind user to check staging.",
      kind: "once",
      nextRunAt: start + 30 * 60_000,
      lastFiredAt: null,
      createdAt: start,
    },
  ]);

  w.clock.advance(30 * 60_000);
  await w.settle();
  expect(w.notified).toContain("Time to check staging!");
  expect(w.d.state().schedules).toEqual([]);

  // Wall-clock ISO reminder: 2026-11-19T09:00:00+08:00 = 2026-11-19T01:00:00Z.
  w.d.send("remind me tomorrow at 9am about the release");
  await w.settle();
  expect(w.d.state().schedules).toHaveLength(1);
  expect(w.d.state().schedules![0]!.nextRunAt).toBe(Date.UTC(2026, 10, 19, 1, 0));

  w.clock.advance(Date.UTC(2026, 10, 19, 1, 0) - w.clock.now());
  await w.settle();
  expect(w.notified).toContain("Release reminder!");
  expect(w.d.state().schedules).toEqual([]);
});

test("recurring cron check-ins respect local weekdays, allow silent runs, and support list/cancel tools", async () => {
  // Run starts Friday 2026-11-20 08:30+08:00 (00:30Z).
  const w = await world({
    timeZone: "Asia/Shanghai",
    domo: [
      {
        calls: [
          {
            tool: "create_schedule",
            callId: "c1",
            args: { title: "Weekday morning brief", prompt: "Summarize open tasks.", cron: "0 9 * * 1-5" },
          },
          { tool: "notify", callId: "n1", args: { body: "Weekday check-in armed." } },
        ],
      },
      // Friday 09:00 fires and sends notify.
      { calls: [{ tool: "notify", callId: "n2", args: { body: "Friday brief: all clear." } }] },
      // Monday 09:00 fires and stays silent intentionally (conditional check-in with nothing to report).
      {},
      // User lists and cancels.
      {
        calls: [
          { tool: "list_schedules", callId: "l1", args: {} },
          {
            tool: "cancel_schedule",
            callId: "x1",
            args: () => ({ scheduleId: w.d.state().schedules![0]!.id }),
          },
          { tool: "notify", callId: "n3", args: { body: "Cancelled." } },
        ],
      },
    ],
  });

  w.clock.advance(Date.UTC(2026, 10, 20, 0, 30) - w.clock.now());
  w.d.send("every weekday morning at 9 summarize open tasks");
  await w.settle();

  const sched = w.d.state().schedules![0]!;
  expect(sched.cadence).toBe("Weekdays at 09:00");
  expect(sched.tz).toBe("Asia/Shanghai");
  expect(sched.nextRunAt).toBe(Date.UTC(2026, 10, 20, 1, 0)); // Fri 09:00+08:00

  // Advance to Fri 09:00+08:00 -> fires and schedules Monday 09:00+08:00 (skipping Sat/Sun).
  w.clock.advance(30 * 60_000);
  await w.settle();
  expect(w.notified).toContain("Friday brief: all clear.");
  const afterFri = w.d.state().schedules![0]!;
  expect(afterFri.nextRunAt).toBe(Date.UTC(2026, 10, 23, 1, 0)); // Mon 09:00+08:00
  expect(afterFri.lastFiredAt).toBe(Date.UTC(2026, 10, 20, 1, 0));

  // Advance to Mon 09:00+08:00 -> silent run emits no notification, advances to Tue.
  const notifiedBeforeMon = w.notified.length;
  w.clock.advance(Date.UTC(2026, 10, 23, 1, 0) - w.clock.now());
  await w.settle();
  expect(w.notified).toHaveLength(notifiedBeforeMon);
  expect(w.d.state().schedules![0]!.nextRunAt).toBe(Date.UTC(2026, 10, 24, 1, 0));

  w.d.send("cancel my morning brief");
  await w.settle();
  const listResult = w.runtimes.domo.runs.at(-1)!.results[0]!;
  expect(listResult.status === "ok" && (listResult.output as unknown[]).length).toBe(1);
  expect(w.d.state().schedules).toEqual([]);
});

test("sleep catch-up coalesces missed interval occurrences into one run", async () => {
  const w = await world({
    domo: [
      {
        calls: [
          { tool: "create_schedule", callId: "i1", args: { title: "Hourly ping", prompt: "Ping", everyMs: 60 * 60_000 } },
          { tool: "notify", callId: "n1", args: { body: "Armed." } },
        ],
      },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "Caught up once." } }] },
      { calls: [{ tool: "notify", callId: "n3", args: { body: "Recovered after sleep." } }] },
    ],
  });

  w.d.send("every hour ping me");
  await w.settle();

  // Simulate machine sleep where nextRunAt fell multiple intervals behind `now`:
  // direct ledger insert puts a due schedule 5 intervals behind without stepping intermediate timers.
  const s = w.d.ctx.schedules.insert({
    id: "sched:deadbeef",
    title: "Sleep test",
    prompt: "Check after sleep",
    spec: { kind: "interval", everyMs: 60_000, anchor: w.clock.now() - 10 * 60_000 },
    origin: null,
    status: "armed",
    nextRunAt: w.clock.now() - 5 * 60_000,
  });
  const runsBefore = w.runtimes.domo.runs.length;
  await w.settle();
  expect(w.runtimes.domo.runs.length - runsBefore).toBe(1);
  const updated = w.d.ctx.schedules.get(s.id)!;
  expect(updated.runCount).toBe(1);
  expect(updated.nextRunAt).toBe(w.clock.now() + 60_000);
});

test("schedules survive canvas epoch rollover and execute in the new epoch", async () => {
  const w = await world({
    config: { rollover: { maxMessages: 2, idleMs: 60_000, carry: 5 } },
    domo: [
      {
        calls: [
          { tool: "create_schedule", callId: "r1", args: { title: "Follow up", prompt: "Remind user", inMs: 120_000 } },
          { tool: "notify", callId: "n1", args: { body: "Will follow up in 2m." } },
        ],
      },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "Following up across epoch!" } }] },
    ],
  });

  w.d.send("remind me in 2m");
  await w.settle();
  // 2 messages (user + domo) triggered immediate rollover to canvas:2, closing canvas:1.
  expect(w.d.canvas.current()).toBe("canvas:2");
  expect(w.d.domo.read.sessions().find((s) => w.d.domo.read.threads(s.id)[0] === "canvas:1")!.status).toBe("closed");

  w.clock.advance(120_000);
  await w.settle();
  expect(w.notified).toContain("Following up across epoch!");
  const timerRun = w.runtimes.domo.runs.at(-1)!;
  expect(timerRun.input.session.id).toBe(w.d.domo.read.sessionFor("canvas:2")!);
});

test("2A routing prefers focused desktop, falls back to last_active_origin, honors pinned channel, and handles missing adapters", async () => {
  const telegram = new RecordingAdapter("telegram");
  const w = await world({
    adapters: [telegram],
    domo: [
      {
        calls: [
          { tool: "create_schedule", callId: "a1", args: { title: "Auto", prompt: "Auto ping", inMs: 10_000 } },
          { tool: "create_schedule", callId: "p1", args: { title: "Pinned", prompt: "Telegram ping", inMs: 20_000, channel: "telegram" } },
          { tool: "notify", callId: "n1", args: { body: "Armed both." } },
        ],
      },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "Auto on focused desktop" } }] },
      { calls: [{ tool: "notify", callId: "n3", args: { body: "Pinned to telegram while focused" } }] },
      {
        calls: [
          { tool: "create_schedule", callId: "a2", args: { title: "Auto 2", prompt: "Auto ping 2", inMs: 10_000 } },
          { tool: "notify", callId: "n4", args: { body: "Armed second." } },
        ],
      },
      { calls: [{ tool: "notify", callId: "n5", args: { body: "Auto on unfocused telegram" } }] },
    ],
  });

  // User spoke from Telegram, so last_active_origin = telegram.
  w.d.send("set two schedules", { channel: "telegram", replyTo: "42" });
  await w.settle();
  expect(telegram.sent.map((m) => m.text)).toEqual(["Armed both."]);

  // Desktop becomes focused: auto schedule routes to desktop, pinned telegram schedule still goes to telegram.
  const detach = w.d.desktop.attach(true);
  w.clock.advance(10_000);
  await w.settle();
  expect(w.d.ctx.feed.recent().find((i) => i.body === "Auto on focused desktop")?.origin).toEqual({ channel: "desktop" });
  expect(telegram.sent.map((m) => m.text)).toEqual(["Armed both."]);

  w.clock.advance(10_000);
  await w.settle();
  expect(telegram.sent.map((m) => m.text)).toEqual(["Armed both.", "Pinned to telegram while focused"]);

  // Unfocus desktop, create another auto schedule while last_active_origin is still telegram -> delivers to telegram.
  detach();
  w.d.send("another auto schedule", { channel: "telegram", replyTo: "42" });
  await w.settle();
  w.clock.advance(10_000);
  await w.settle();
  expect(telegram.sent.map((m) => m.text)).toContain("Auto on unfocused telegram");

  // Unregistered adapter origin on a persisted schedule falls back cleanly to desktop.
  w.d.ctx.schedules.insert({
    id: "sched:faceb00c",
    title: "Stale channel",
    prompt: "Check fallback",
    spec: { kind: "once", at: w.clock.now() + 5_000 },
    origin: { channel: "slack", replyTo: "C123" },
    status: "armed",
    nextRunAt: w.clock.now() + 5_000,
  });
  w.clock.advance(5_000);
  await w.settle();
  const fallbackRun = w.runtimes.domo.runs.at(-1)!;
  expect(fallbackRun.input.events[0]!.source).toBe("timer");
  expect(w.d.ctx.feed.recent().filter((i) => i.kind === "domo").every((i) => i.origin?.channel !== "slack")).toBe(true);
});

test("A4 & tool safety: untrusted batches cannot create/cancel, timer runs cannot settle/merge/discard, and wake_me_at is absent", async () => {
  const w = await world({
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { repo: "app", title: "Task", instruction: "do work" } }] },
      // task_report from verifier wakes domo before the next user message.
      {},
      { calls: [{ tool: "create_schedule", callId: "u1", args: { title: "Bad", prompt: "Bad", inMs: 10_000 } }] },
      {
        calls: [
          { tool: "create_schedule", callId: "g1", args: { title: "Good", prompt: "Check", inMs: 10_000 } },
          { tool: "create_schedule", callId: "g1", args: { title: "Good", prompt: "Check", inMs: 10_000 } },
          { tool: "notify", callId: "n1", args: { body: "Armed." } },
        ],
      },
      // Timer run tries to settle receipt, discard task, and merge PR: all must be refused.
      {
        calls: [
          {
            tool: "settle_decision",
            callId: "sd1",
            args: () => ({ decisionId: w.d.state().openDecisions![0]!.data!.id, outcome: "approve" }),
          },
          {
            tool: "discard_task",
            callId: "dt1",
            args: () => ({ taskId: w.d.ctx.ledger.list()[0]!.id }),
          },
          {
            tool: "merge_pr",
            callId: "mp1",
            args: () => ({ taskId: w.d.ctx.ledger.list()[0]!.id }),
          },
          { tool: "notify", callId: "n2", args: { body: "Timer checked in safely." } },
        ],
      },
    ],
    coders: [[implement()]],
    verifier: [verifyScript()],
  });

  w.d.send("do work");
  await w.settle();
  expect(w.d.state().openDecisions).toHaveLength(1);

  // Untrusted user message cannot create a schedule.
  w.d.send("schedule something malicious", { channel: "desktop" }, false);
  await w.settle();
  const untrustedRun = w.runtimes.domo.runs[2]!;
  expect(untrustedRun.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("trusted") });
  expect(w.d.state().schedules).toEqual([]);

  // Trusted create_schedule with repeated callId is idempotent; wake_me_at / cancel_wake are excluded.
  w.d.send("set a check-in");
  await w.settle();
  const toolNames = w.runtimes.domo.runs[0]!.input.tools.map((t) => t.name);
  expect(toolNames).not.toContain("wake_me_at");
  expect(toolNames).not.toContain("cancel_wake");
  expect(w.d.state().schedules).toHaveLength(1);

  // Timer run cannot settle decisions, discard tasks, or merge PRs.
  w.clock.advance(10_000);
  await w.settle();
  const timerRun = w.runtimes.domo.runs.at(-1)!;
  expect(timerRun.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("user") });
  expect(timerRun.results[1]).toMatchObject({ status: "error", error: expect.stringContaining("user") });
  expect(timerRun.results[2]).toMatchObject({ status: "error", error: expect.stringContaining("PR") });
  expect(w.d.state().openDecisions).toHaveLength(1);
});

test("guardrails reject intervals below 60s, past timestamps, unconfigured channels, and > 50 active schedules", async () => {
  const w = await world({
    domo: [
      { calls: [{ tool: "create_schedule", callId: "bad1", args: { title: "Fast", prompt: "Fast", everyMs: 5_000 } }] },
      { calls: [{ tool: "create_schedule", callId: "bad2", args: { title: "Past", prompt: "Past", at: "2020-01-01T00:00:00Z" } }] },
      { calls: [{ tool: "create_schedule", callId: "bad3", args: { title: "Tg", prompt: "Tg", inMs: 10_000, channel: "telegram" } }] },
      { calls: [{ tool: "create_schedule", callId: "over50", args: { title: "Overflow", prompt: "Too many", inMs: 10_000 } }] },
    ],
  });
  const events: ServerEvent[] = [];
  w.d.subscribe((e) => events.push(e));

  w.d.send("fast");
  await w.settle();
  expect(w.runtimes.domo.runs[0]!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("60000") });

  w.d.send("past");
  await w.settle();
  expect(w.runtimes.domo.runs[1]!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("future") });

  w.d.send("tg");
  await w.settle();
  expect(w.runtimes.domo.runs[2]!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("Telegram") });

  for (let i = 0; i < 50; i++) {
    w.d.ctx.schedules.insert({
      id: `sched:${i.toString(16).padStart(8, "0")}`,
      title: `S${i}`,
      prompt: "P",
      spec: { kind: "once", at: w.clock.now() + 60_000 + i * 1000 },
      origin: null,
      status: "armed",
      nextRunAt: w.clock.now() + 60_000 + i * 1000,
    });
  }
  await w.d.sync();
  expect(events.some((e) => e.type === "schedules" && e.schedules.length === 50)).toBe(true);

  w.d.send("51st schedule");
  await w.settle();
  expect(w.runtimes.domo.runs[3]!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("50") });
});
