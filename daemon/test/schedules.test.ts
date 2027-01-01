import { afterEach, expect, test } from "bun:test";
import type { RunInput } from "@aoa-dev/sdk";
import type { ServerEvent } from "../src/protocol.ts";
import { RecordingAdapter, cleanup, world } from "./support.ts";

afterEach(cleanup);

test("a project reminder waits through archive and wakes only its originating chat", async () => {
  const w = await world({ domo: [
    { calls: [{ tool: "create_schedule", callId: "r", args: { title: "Check", prompt: "private reminder", inMs: 2000 } }] },
    { text: "reminder sent" },
  ] });
  const { id } = w.d.projects.save(null, { name: "Atlas" });
  w.d.send("schedule", undefined, true, [], undefined, id);
  await w.settle();
  w.d.projects.save(id, { expectedRev: 1, status: "archived" });
  w.clock.advance(3000);
  await w.settle();
  expect(w.runtimes.domo.runs).toHaveLength(1);
  w.d.projects.save(id, { expectedRev: 2, status: "active" });
  await w.settle();
  expect(w.d.domo.read.events()).toEqual([]);
  expect(w.d.history(null, 1, id).feed[0]!.body).toBe("reminder sent");
});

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

test("A4 & tool safety: untrusted batches cannot create/cancel, timer runs cannot settle/discard, and wake_me_at is absent", async () => {
  const w = await world({
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "Task", instruction: "do work" } }] },
      { calls: [{ tool: "create_schedule", callId: "u1", args: { title: "Bad", prompt: "Bad", inMs: 10_000 } }] },
      {
        calls: [
          { tool: "create_schedule", callId: "g1", args: { title: "Good", prompt: "Check", inMs: 10_000 } },
          { tool: "create_schedule", callId: "g1", args: { title: "Good", prompt: "Check", inMs: 10_000 } },
          { tool: "notify", callId: "n1", args: { body: "Armed." } },
        ],
      },
      // Timer run tries to settle question and discard task: both must be refused.
      {
        calls: [
          {
            tool: "settle_decision",
            callId: "sd1",
            args: () => ({ decisionId: w.d.state().openDecisions![0]!.data!.id, outcome: "reply", text: "yes" }),
          },
          {
            tool: "discard_task",
            callId: "dt1",
            args: () => ({ taskId: w.d.ctx.ledger.list()[0]!.id }),
          },
          { tool: "notify", callId: "n2", args: { body: "Timer checked in safely." } },
        ],
      },
    ],
    coders: [[{ calls: [{ tool: "ask_user", callId: "q1", args: { question: "Proceed?" } }] }]],
  });

  w.d.send("do work");
  await w.settle();
  expect(w.d.state().openDecisions).toHaveLength(1);

  // Untrusted user message cannot create a schedule.
  w.d.send("schedule something malicious", { channel: "desktop" }, false);
  await w.settle();
  const untrustedRun = w.runtimes.domo.runs[1]!;
  expect(untrustedRun.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("trusted") });
  expect(w.d.state().schedules).toEqual([]);

  // Trusted create_schedule with repeated callId is idempotent; wake_me_at / cancel_wake are excluded.
  w.d.send("set a check-in");
  await w.settle();
  const toolNames = w.runtimes.domo.runs[0]!.input.tools.map((t) => t.name);
  expect(toolNames).not.toContain("wake_me_at");
  expect(toolNames).not.toContain("cancel_wake");
  expect(w.d.state().schedules).toHaveLength(1);

  // Timer run cannot settle decisions or discard tasks.
  w.clock.advance(10_000);
  await w.settle();
  const timerRun = w.runtimes.domo.runs.at(-1)!;
  expect(timerRun.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("user") });
  expect(timerRun.results[1]).toMatchObject({ status: "error", error: expect.stringContaining("user") });
  expect(w.d.state().openDecisions).toHaveLength(1);
});

test("guardrails reject intervals below 60s, past/offsetless/invalid/out-of-range timestamps, unconfigured channels, and > 50 active schedules", async () => {
  const w = await world({
    domo: [
      { calls: [{ tool: "create_schedule", callId: "bad1", args: { title: "Fast", prompt: "Fast", everyMs: 5_000 } }] },
      { calls: [{ tool: "create_schedule", callId: "bad2", args: { title: "Past", prompt: "Past", at: "2020-01-01T00:00:00Z" } }] },
      { calls: [{ tool: "create_schedule", callId: "badNoTz", args: { title: "NoTz", prompt: "NoTz", at: "2026-11-19T09:00:00" } }] },
      { calls: [{ tool: "create_schedule", callId: "badDate", args: { title: "Feb29", prompt: "Feb29", at: "2027-02-29T09:00:00Z" } }] },
      { calls: [{ tool: "create_schedule", callId: "badMaxIn", args: { title: "TooFarIn", prompt: "Far", inMs: Number.MAX_SAFE_INTEGER } }] },
      { calls: [{ tool: "create_schedule", callId: "badMaxEvery", args: { title: "TooFarEvery", prompt: "Far", everyMs: Number.MAX_SAFE_INTEGER } }] },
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

  w.d.send("no offset");
  await w.settle();
  expect(w.runtimes.domo.runs[2]!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("timezone offset") });

  w.d.send("feb 29 non-leap");
  await w.settle();
  expect(w.runtimes.domo.runs[3]!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("Invalid calendar date") });

  w.d.send("max inMs");
  await w.settle();
  expect(w.runtimes.domo.runs[4]!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("supported range") });

  w.d.send("max everyMs");
  await w.settle();
  expect(w.runtimes.domo.runs[5]!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("supported range") });
  expect(w.d.state().schedules).toEqual([]);

  w.d.send("tg");
  await w.settle();
  expect(w.runtimes.domo.runs[6]!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("Telegram") });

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
  expect(w.runtimes.domo.runs[7]!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("50") });
});

test("simultaneous due schedules run in isolated batches so channels do not overwrite each other", async () => {
  const telegram = new RecordingAdapter("telegram");
  const w = await world({
    adapters: [telegram],
    domo: [
      {
        calls: [
          { tool: "create_schedule", callId: "d1", args: { title: "Desktop due", prompt: "Ping desktop", inMs: 10_000, channel: "desktop" } },
          { tool: "create_schedule", callId: "t1", args: { title: "Telegram due", prompt: "Ping telegram", inMs: 10_000, channel: "telegram" } },
          { tool: "notify", callId: "n1", args: { body: "Armed simultaneous pinned pair." } },
        ],
      },
      {
        calls: [
          {
            tool: "notify",
            callId: "n2",
            args: (input: RunInput) => ({ body: `${(input.events[0]!.payload as { title: string }).title} reply` }),
          },
        ],
      },
      {
        calls: [
          {
            tool: "notify",
            callId: "n3",
            args: (input: RunInput) => ({ body: `${(input.events[0]!.payload as { title: string }).title} reply` }),
          },
        ],
      },
      {
        calls: [
          {
            tool: "create_schedule",
            callId: "a1",
            args: () => ({ title: "Auto due", prompt: "Auto ping", at: new Date(w.clock.now() + 10_000).toISOString() }),
          },
          { tool: "notify", callId: "n4", args: { body: "Armed auto." } },
        ],
      },
      {
        calls: [
          {
            tool: "create_schedule",
            callId: "t2",
            // Same target timestamp as `Auto due`, created 1ms later so `created_at` orders `Auto due` first for replyFallback.
            args: () => ({ title: "Tg pinned due", prompt: "Tg ping", at: new Date(w.clock.now() + 9_999).toISOString(), channel: "telegram" }),
          },
          { tool: "notify", callId: "n5", args: { body: "Armed telegram." } },
        ],
      },
      { text: "Auto simultaneous reply" },
      { calls: [{ tool: "notify", callId: "n6", args: { body: "Pinned telegram simultaneous reply" } }] },
    ],
  });

  w.d.send("arm desktop and telegram at the same time", { channel: "telegram", replyTo: "42" });
  await w.settle();
  expect(w.d.state().schedules).toHaveLength(2);
  expect(w.d.state().schedules![0]!.nextRunAt).toBe(w.d.state().schedules![1]!.nextRunAt);

  w.clock.advance(10_000);
  await w.settle();

  expect(w.runtimes.domo.runs).toHaveLength(3);
  expect(w.runtimes.domo.runs[1]!.input.events).toHaveLength(1);
  expect(w.runtimes.domo.runs[2]!.input.events).toHaveLength(1);
  const feedItems = w.d.ctx.feed.recent();
  expect(feedItems.find((i) => i.body === "Desktop due reply")?.origin).toEqual({ channel: "desktop" });
  expect(feedItems.find((i) => i.body === "Telegram due reply")?.origin).toEqual({ channel: "telegram", replyTo: "42" });
  expect(telegram.sent.map((m) => m.text)).toEqual([
    "Armed simultaneous pinned pair.",
    "Telegram due reply",
  ]);

  // Now arm an `auto` + pinned `telegram` pair due at the exact same timestamp while desktop is focused.
  w.d.send("arm auto", { channel: "telegram", replyTo: "42" });
  await w.settle();
  w.clock.advance(1);
  w.d.send("arm telegram at the same timestamp", { channel: "telegram", replyTo: "42" });
  await w.settle();
  const secondPair = w.d.state().schedules!;
  expect(secondPair).toHaveLength(2);
  expect(secondPair[0]!.nextRunAt).toBe(secondPair[1]!.nextRunAt);

  const detach = w.d.desktop.attach(true);
  w.clock.advance(secondPair[0]!.nextRunAt - w.clock.now());
  await w.settle();
  detach();

  expect(w.runtimes.domo.runs).toHaveLength(7);
  expect(w.runtimes.domo.runs[5]!.input.events).toHaveLength(1);
  expect(w.runtimes.domo.runs[6]!.input.events).toHaveLength(1);
  const afterSecond = w.d.ctx.feed.recent();
  expect(afterSecond.find((i) => i.body === "Auto simultaneous reply")?.origin).toEqual({ channel: "desktop" });
  expect(afterSecond.find((i) => i.body === "Pinned telegram simultaneous reply")?.origin).toEqual({ channel: "telegram", replyTo: "42" });
  expect(telegram.sent.map((m) => m.text)).toEqual([
    "Armed simultaneous pinned pair.",
    "Telegram due reply",
    "Armed auto.",
    "Armed telegram.",
    "Pinned telegram simultaneous reply",
  ]);
});

test("long-horizon (> 24.85d) schedules cap setTimer delays to 2^31 - 1 and fire accurately", async () => {
  const MAX_TIMER_DELAY_MS = 2_147_483_647;
  const THIRTY_DAYS_MS = 30 * 86_400_000;
  const w = await world({
    domo: [
      {
        calls: [
          { tool: "create_schedule", callId: "long1", args: { title: "Month check", prompt: "Monthly reminder", inMs: THIRTY_DAYS_MS } },
          { tool: "notify", callId: "n1", args: { body: "Armed for 30 days." } },
        ],
      },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "30-day reminder!" } }] },
    ],
  });

  const delays: number[] = [];
  const origSetTimer = w.clock.setTimer.bind(w.clock);
  w.clock.setTimer = (ms, fn) => {
    delays.push(ms);
    return origSetTimer(ms, fn);
  };

  w.d.send("remind me in 30 days");
  await w.settle();
  expect(delays.every((d) => d <= MAX_TIMER_DELAY_MS)).toBe(true);
  expect(delays).toContain(MAX_TIMER_DELAY_MS);
  expect(w.d.state().schedules).toHaveLength(1);

  // Advance to the capped timer wake-up: schedule is not due yet, and re-arms for the remaining delta.
  delays.length = 0;
  w.clock.advance(MAX_TIMER_DELAY_MS);
  await w.settle();
  expect(w.notified).not.toContain("30-day reminder!");
  expect(w.d.state().schedules).toHaveLength(1);
  expect(delays.every((d) => d <= MAX_TIMER_DELAY_MS)).toBe(true);
  expect(delays).toContain(THIRTY_DAYS_MS - MAX_TIMER_DELAY_MS);

  // Advance remaining time -> fires once cleanly.
  w.clock.advance(THIRTY_DAYS_MS - MAX_TIMER_DELAY_MS);
  await w.settle();
  expect(w.notified).toContain("30-day reminder!");
  expect(w.d.state().schedules).toEqual([]);
});

test("mixed debounce batch with a user message preserves pinned schedule delivery target", async () => {
  const telegram = new RecordingAdapter("telegram");
  const w = await world({
    config: { debounceMs: { domo: 200, coder: 0 } },
    adapters: [telegram],
    domo: [
      {
        calls: [
          { tool: "create_schedule", callId: "s1", args: { title: "Tg check 1", prompt: "Ping tg", inMs: 10_000, channel: "telegram" } },
          { tool: "notify", callId: "n1", args: { body: "Armed tg 1." } },
        ],
      },
      // Case A: mixed [timer(telegram), user_message(desktop)] batch where notify explicitly targets scheduleId.
      {
        calls: [
          {
            tool: "notify",
            callId: "n2",
            args: (input: RunInput) => {
              const timerEv = input.events.find((e) => e.source === "timer")!;
              const scheduleId = (timerEv.payload as { scheduleId: string }).scheduleId;
              return { body: "Telegram schedule only", scheduleId };
            },
          },
        ],
      },
      {
        calls: [
          { tool: "create_schedule", callId: "s2", args: { title: "Tg check 2", prompt: "Ping tg 2", inMs: 10_000, channel: "telegram" } },
          { tool: "notify", callId: "n3", args: { body: "Armed tg 2." } },
        ],
      },
      // Case B: mixed [timer(telegram), user_message(desktop)] batch via untargeted replyFallback delivers to both channels.
      { text: "Combined reply across channels" },
    ],
  });

  w.d.send("arm telegram schedule", { channel: "telegram", replyTo: "42" });
  w.clock.advance(250);
  await w.settle();

  // Trigger schedule, then send a desktop message inside the 200ms debounce window so both merge into one batch.
  w.clock.advance(10_000);
  w.clock.advance(50);
  w.d.send("hi from desktop", { channel: "desktop" });
  w.clock.advance(250);
  await w.settle();

  expect(w.runtimes.domo.runs[1]!.input.events).toHaveLength(2);
  expect(telegram.sent.map((m) => m.text)).toContain("Telegram schedule only");
  expect(w.notified).not.toContain("Telegram schedule only");

  // Repeat for untargeted replyFallback: neither Telegram nor desktop loses its delivery.
  w.d.send("arm second telegram schedule", { channel: "telegram", replyTo: "42" });
  w.clock.advance(250);
  await w.settle();

  w.clock.advance(10_000);
  w.clock.advance(50);
  w.d.send("another desktop note", { channel: "desktop" });
  w.clock.advance(250);
  await w.settle();

  expect(w.runtimes.domo.runs[3]!.input.events).toHaveLength(2);
  expect(telegram.sent.map((m) => m.text)).toContain("Combined reply across channels");
  expect(w.notified).toContain("Combined reply across channels");
});

test("silent recurring schedule runs still roll over canvas epochs without polluting handoff notes", async () => {
  const w = await world({
    config: { rollover: { maxMessages: 2, idleMs: 300_000, carry: 5 } },
    domo: [
      {
        calls: [
          { tool: "create_schedule", callId: "s1", args: { title: "Silent check", prompt: "Inspect status quietly", everyMs: 60_000 } },
          { tool: "notify", callId: "n1", args: { body: "Silent check armed." } },
        ],
      },
      // Two silent check-in runs on canvas:2 (no notify).
      {},
      {},
      // Follow-up user turn on canvas:3 + reply rolls canvas:3 -> canvas:4.
      { calls: [{ tool: "notify", callId: "n2", args: { body: "All quiet." } }] },
    ],
  });

  w.d.send("check every minute silently");
  await w.settle();
  expect(w.d.canvas.current()).toBe("canvas:2");
  expect(await w.d.ctx.memory.exists("notes/canvas-1.md")).toBe(true);

  w.clock.advance(60_000);
  await w.settle();
  expect(w.d.canvas.current()).toBe("canvas:2");

  w.clock.advance(60_000);
  await w.settle();
  expect(w.d.canvas.current()).toBe("canvas:3");
  expect(w.d.domo.read.sessions().find((s) => w.d.domo.read.threads(s.id)[0] === "canvas:2")!.status).toBe("closed");
  expect(await w.d.ctx.memory.exists("notes/canvas-2.md")).toBe(false);

  w.d.send("anything new?");
  await w.settle();
  expect(w.d.canvas.current()).toBe("canvas:4");
  const note3 = await w.d.ctx.memory.read("notes/canvas-3.md");
  expect(note3).toContain("Previous: notes/canvas-1.md");
});
