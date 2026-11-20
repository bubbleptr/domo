import { expect, test } from "bun:test";
import { formatCadence, formatLocalIso, isValidTimeZone, nextCronRun, nextIntervalRun, parseCron } from "../src/domain/cron.ts";

test("parseCron validates syntax, ranges, steps, and month/weekday names", () => {
  const c = parseCron("0,30 9-17/2 * jan-mar mon-fri");
  expect([...c.minutes]).toEqual([0, 30]);
  expect([...c.hours]).toEqual([9, 11, 13, 15, 17]);
  expect([...c.months]).toEqual([1, 2, 3]);
  expect([...c.dow]).toEqual([1, 2, 3, 4, 5]);
  expect(c.domWildcard).toBe(true);
  expect(c.dowWildcard).toBe(false);

  const sun = parseCron("0 8 * * 5-7");
  expect([...sun.dow].sort((a, b) => a - b)).toEqual([0, 5, 6]);

  for (const bad of ["", "* * *", "60 * * * *", "0 24 * * *", "0 0 0 * *", "0 0 * 13 *", "*/0 * * * *", "10-5 * * * *", "0 9 * * foo", "1,,2 * * * *"]) {
    expect(() => parseCron(bad)).toThrow();
  }
});

test("nextCronRun obeys Vixie dom/dow OR semantics, leap years, and impossible dates", () => {
  // 2026-11-18 is a Wednesday. Next match for "15th of month OR Friday" at 09:00 UTC is Friday 2026-11-20.
  const start = Date.UTC(2026, 10, 18, 8, 0);
  expect(nextCronRun("0 9 15 * 5", "UTC", start)).toBe(Date.UTC(2026, 10, 20, 9, 0));
  // 2026-12-15 is Tuesday (15th of month, not Friday) -> still matches via dom OR dow.
  expect(nextCronRun("0 9 15 * 5", "UTC", Date.UTC(2026, 11, 14, 10, 0))).toBe(Date.UTC(2026, 11, 15, 9, 0));

  // Step wildcards (`*/1`, `*/2`) remain wildcards so dom/dow constraints AND cleanly with them.
  const stepOne = parseCron("0 9 */1 * 1");
  expect(stepOne.domWildcard).toBe(true);
  expect(stepOne.dowWildcard).toBe(false);
  // 2026-11-16 10:00 UTC is Monday -> next match is Monday 2026-11-23 09:00, not Tuesday 2026-11-17.
  expect(nextCronRun("0 9 */1 * 1", "UTC", Date.UTC(2026, 10, 16, 10, 0))).toBe(Date.UTC(2026, 10, 23, 9, 0));
  const stepTwo = parseCron("0 9 */2 * 1");
  expect(stepTwo.domWildcard).toBe(true);
  // 2026-11-15 UTC -> skips even Monday Nov 16, lands on odd Monday Nov 23 09:00.
  expect(nextCronRun("0 9 */2 * 1", "UTC", Date.UTC(2026, 10, 15, 0, 0))).toBe(Date.UTC(2026, 10, 23, 9, 0));

  // Lists starting with `*/n` preserve Vixie wildcard semantics instead of switching to OR.
  const stepList = parseCron("0 9 */2,2 * MON");
  expect(stepList.domWildcard).toBe(true);
  expect(stepList.dowWildcard).toBe(false);
  expect(nextCronRun("0 9 */2,2 * MON", "UTC", Date.UTC(2026, 10, 16, 10, 0))).toBe(Date.UTC(2026, 10, 23, 9, 0));

  // Leap year Feb 29 resolves across 2026 -> 2028; sparse weekday+Feb 29 cycles resolve beyond 4y; Feb 31 / Apr 31 never resolve.
  expect(nextCronRun("0 9 29 2 *", "UTC", Date.UTC(2026, 0, 1, 0, 0))).toBe(Date.UTC(2028, 1, 29, 9, 0));
  expect(nextCronRun("0 9 29 2 */7", "UTC", Date.UTC(2026, 0, 1, 0, 0))).toBe(Date.UTC(2032, 1, 29, 9, 0));
  expect(nextCronRun("0 9 29 2 */7", "UTC", Date.UTC(2096, 2, 1, 0, 0))).toBe(Date.UTC(2128, 1, 29, 9, 0));
  expect(nextCronRun("0 9 31 2 *", "UTC", Date.UTC(2026, 0, 1, 0, 0))).toBeNull();
  expect(nextCronRun("0 9 31 4,6,9,11 *", "UTC", Date.UTC(2026, 0, 1, 0, 0))).toBeNull();
});

test("nextCronRun and formatLocalIso handle timezones, half-hour offsets, and DST transitions", () => {
  expect(isValidTimeZone("Asia/Shanghai")).toBe(true);
  expect(isValidTimeZone("America/New_York")).toBe(true);
  expect(isValidTimeZone("Mars/Phobos")).toBe(false);
  expect(isValidTimeZone("")).toBe(false);

  const utcMs = Date.UTC(2026, 10, 20, 12, 55, 0);
  expect(formatLocalIso(utcMs, "Asia/Shanghai")).toBe("2026-11-20T20:55:00+08:00");
  expect(formatLocalIso(utcMs, "Asia/Kolkata")).toBe("2026-11-20T18:25:00+05:30");

  // Half-hour timezone alignment: 09:00 IST = 03:30 UTC.
  expect(nextCronRun("0 9 * * *", "Asia/Kolkata", Date.UTC(2026, 10, 20, 3, 0))).toBe(Date.UTC(2026, 10, 20, 3, 30));

  // 2026-03-08 in America/New_York springs forward from 01:59 EST (-05:00) to 03:00 EDT (-04:00).
  const beforeSpring = Date.UTC(2026, 2, 8, 6, 30); // 01:30 EST
  // 02:30 local does not exist on 2026-03-08, so next match is 2026-03-09 02:30 EDT (06:30 UTC).
  expect(nextCronRun("30 2 * * *", "America/New_York", beforeSpring)).toBe(Date.UTC(2026, 2, 9, 6, 30));
  // 03:00 local occurs on 2026-03-08 at 07:00 UTC (EDT).
  expect(nextCronRun("0 3 * * *", "America/New_York", beforeSpring)).toBe(Date.UTC(2026, 2, 8, 7, 0));

  // 2026-11-01 in America/New_York falls back from EDT (-04:00) to EST (-05:00).
  const beforeFall = Date.UTC(2026, 10, 1, 5, 0); // 01:00 EDT
  expect(formatLocalIso(nextCronRun("0 9 * * *", "America/New_York", beforeFall)!, "America/New_York")).toBe("2026-11-01T09:00:00-05:00");

  // Non-top-of-hour DST spring-forward: Pacific/Chatham (02:45 +12:45 -> 03:45 +13:45 on 2026-09-27).
  const chathamMatch = nextCronRun("45 3 * * *", "Pacific/Chatham", Date.UTC(2026, 8, 26, 13, 15));
  expect(chathamMatch).toBe(Date.UTC(2026, 8, 26, 14, 0));
  expect(formatLocalIso(chathamMatch!, "Pacific/Chatham")).toBe("2026-09-27T03:45:00+13:45");

  // Half-hour DST spring-forward: Australia/Lord_Howe (02:00 +10:30 -> 02:30 +11:00 on 2026-10-04).
  const lordHoweMatch = nextCronRun("30 2 * * *", "Australia/Lord_Howe", Date.UTC(2026, 9, 3, 14, 40));
  expect(lordHoweMatch).toBe(Date.UTC(2026, 9, 3, 15, 30));
  expect(formatLocalIso(lordHoweMatch!, "Australia/Lord_Howe")).toBe("2026-10-04T02:30:00+11:00");

  // Non-top-of-hour DST fall-back: Pacific/Chatham (03:45 +13:45 -> 02:45 +12:45 at 2026-04-04T14:00:00Z).
  const chathamFall = nextCronRun("50 2 * * *", "Pacific/Chatham", Date.parse("2026-04-04T13:15:00Z"));
  expect(chathamFall).toBe(Date.parse("2026-04-04T14:05:00Z"));
  expect(formatLocalIso(chathamFall!, "Pacific/Chatham")).toBe("2026-04-05T02:50:00+12:45");

  // Half-hour DST fall-back: Australia/Lord_Howe (02:00 +11:00 -> 01:30 +10:30 at 2026-04-04T15:00:00Z).
  const lordHoweFall = nextCronRun("35 1 * * *", "Australia/Lord_Howe", Date.parse("2026-04-04T14:50:00Z"));
  expect(lordHoweFall).toBe(Date.parse("2026-04-04T15:05:00Z"));
  expect(formatLocalIso(lordHoweFall!, "Australia/Lord_Howe")).toBe("2026-04-05T01:35:00+10:30");
});

test("nextIntervalRun stays aligned to anchor and formatCadence renders readable summaries", () => {
  const anchor = 1_000_000;
  expect(nextIntervalRun(60_000, anchor, anchor - 500)).toBe(anchor);
  expect(nextIntervalRun(60_000, anchor, anchor)).toBe(anchor + 60_000);
  // Late wakeup jumps cleanly past now without firing stale intermediate slots.
  expect(nextIntervalRun(60_000, anchor, anchor + 5 * 60_000 + 12_345)).toBe(anchor + 6 * 60_000);

  expect(formatCadence({ kind: "once", at: 1 })).toBeUndefined();
  expect(formatCadence({ kind: "interval", everyMs: 30 * 60_000, anchor: 0 })).toBe("Every 30m");
  expect(formatCadence({ kind: "interval", everyMs: 2 * 3_600_000, anchor: 0 })).toBe("Every 2h");
  expect(formatCadence({ kind: "interval", everyMs: 86_400_000, anchor: 0 })).toBe("Every day");
  expect(formatCadence({ kind: "cron", expr: "0 9 * * *", tz: "UTC" })).toBe("Daily at 09:00");
  expect(formatCadence({ kind: "cron", expr: "0 9 * * 1-5", tz: "UTC" })).toBe("Weekdays at 09:00");
  expect(formatCadence({ kind: "cron", expr: "30 10 * * SAT,SUN", tz: "UTC" })).toBe("Weekends at 10:30");
  expect(formatCadence({ kind: "cron", expr: "15 8 * * 1", tz: "UTC" })).toBe("Mon at 08:15");
  expect(formatCadence({ kind: "cron", expr: "0 * * * *", tz: "UTC" })).toBe("Every hour");
  expect(formatCadence({ kind: "cron", expr: "*/15 * * * *", tz: "UTC" })).toBe("Every 15m");
  expect(formatCadence({ kind: "cron", expr: "5 9 1 * *", tz: "UTC" })).toBe("5 9 1 * *");
});
