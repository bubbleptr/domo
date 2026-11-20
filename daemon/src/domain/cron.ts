import { MAX_SCHEDULE_AT_MS, type ScheduleSpec } from "./schedule.ts";

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const DOW_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatterCache.set(tz, fmt);
  }
  return fmt;
}

export function isValidTimeZone(tz: string): boolean {
  if (!tz || tz.trim() !== tz) return false;
  try {
    getFormatter(tz);
    return true;
  } catch {
    return false;
  }
}

type LocalParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dow: number;
  offsetMin: number;
};

function partsInTz(ms: number, tz: string): LocalParts {
  const wholeSecMs = Math.floor(ms / 1000) * 1000;
  const parts = getFormatter(tz).formatToParts(wholeSecMs);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const p of parts) {
    switch (p.type) {
      case "year":
        year = Number(p.value);
        break;
      case "month":
        month = Number(p.value);
        break;
      case "day":
        day = Number(p.value);
        break;
      case "hour":
        hour = Number(p.value) % 24;
        break;
      case "minute":
        minute = Number(p.value);
        break;
      case "second":
        second = Number(p.value);
        break;
    }
  }
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const offsetMin = Math.round((localAsUtc - wholeSecMs) / 60_000);
  return { year, month, day, hour, minute, second, dow, offsetMin };
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Formats epoch ms in `tz` as ISO-8601 with numeric offset (e.g. `2026-11-20T20:55:00+08:00`). */
export function formatLocalIso(ms: number, tz: string): string {
  if (!isValidTimeZone(tz)) throw new Error(`Invalid timezone: ${tz}`);
  const p = partsInTz(ms, tz);
  const sign = p.offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(p.offsetMin);
  const oh = pad2(Math.floor(abs / 60));
  const om = pad2(abs % 60);
  return `${String(p.year).padStart(4, "0")}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}${sign}${oh}:${om}`;
}

export type ParsedCron = {
  minutes: Set<number>;
  hours: Set<number>;
  dom: Set<number>;
  months: Set<number>;
  dow: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
};

function parseAtom(token: string, min: number, max: number, names?: Record<string, number>): number {
  const upper = token.toUpperCase();
  if (names && upper in names) return names[upper]!;
  if (!/^\d+$/.test(token)) throw new Error(`Invalid cron token ${JSON.stringify(token)}`);
  const n = Number(token);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`Cron value ${n} out of range [${min}, ${max}]`);
  }
  return n;
}

function parseField(
  raw: string,
  min: number,
  max: number,
  options: { names?: Record<string, number>; mapValue?: (n: number) => number } = {},
): { values: Set<number>; wildcard: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Empty cron field");
  const wildcard = trimmed.startsWith("*");
  const values = new Set<number>();
  const map = options.mapValue ?? ((n: number) => n);

  for (const part of trimmed.split(",")) {
    if (!part) throw new Error(`Invalid cron list ${JSON.stringify(raw)}`);
    const slashParts = part.split("/");
    if (slashParts.length > 2) throw new Error(`Invalid cron step ${JSON.stringify(part)}`);
    const rangePart = slashParts[0]!;
    const stepStr = slashParts[1];
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) throw new Error(`Invalid cron step ${JSON.stringify(stepStr)}`);
      step = Number(stepStr);
      if (!Number.isSafeInteger(step) || step < 1) throw new Error(`Cron step must be >= 1, got ${step}`);
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) {
        throw new Error(`Invalid cron range ${JSON.stringify(rangePart)}`);
      }
      start = parseAtom(bounds[0], min, max, options.names);
      end = parseAtom(bounds[1], min, max, options.names);
      if (start > end) throw new Error(`Invalid cron range ${start}-${end}`);
    } else {
      start = parseAtom(rangePart, min, max, options.names);
      end = stepStr !== undefined ? max : start;
    }

    for (let v = start; v <= end; v += step) {
      values.add(map(v));
    }
  }

  if (values.size === 0) throw new Error(`Cron field ${JSON.stringify(raw)} matched no values`);
  return { values, wildcard };
}

export function parseCron(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have 5 fields, got ${fields.length}: ${JSON.stringify(expr)}`);
  }
  const minute = parseField(fields[0]!, 0, 59);
  const hour = parseField(fields[1]!, 0, 23);
  const dom = parseField(fields[2]!, 1, 31);
  const month = parseField(fields[3]!, 1, 12, { names: MONTH_NAMES });
  const dow = parseField(fields[4]!, 0, 7, { names: DOW_NAMES, mapValue: (n) => (n === 7 ? 0 : n) });
  return {
    minutes: minute.values,
    hours: hour.values,
    dom: dom.values,
    months: month.values,
    dow: dow.values,
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard,
  };
}

const MAX_DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function hasImpossibleDate(spec: ParsedCron): boolean {
  // Vixie OR (`dom || dow`) always matches via `dow` every week.
  if (!spec.domWildcard && !spec.dowWildcard) return false;
  for (const m of spec.months) {
    const maxDay = MAX_DAYS_IN_MONTH[m - 1]!;
    for (const d of spec.dom) {
      if (d <= maxDay) return false;
    }
  }
  return true;
}

/** Halves any fast-forward jump that crosses a DST offset change so spring-forward and fall-back transitions are stepped cleanly. */
function safeAdvance(candidate: number, proposedJump: number, currentOffsetMin: number, tz: string): { ms: number; parts: LocalParts } {
  let jump = Math.max(60_000, proposedJump);
  let next = partsInTz(candidate + jump, tz);
  while (jump > 60_000 && next.offsetMin !== currentOffsetMin) {
    jump = Math.max(60_000, Math.floor(jump / 120_000) * 60_000);
    next = partsInTz(candidate + jump, tz);
  }
  return { ms: candidate + jump, parts: next };
}

/**
 * Computes the next firing timestamp strictly after `afterMs` for a 5-field cron expression in `tz`.
 * Uses Vixie cron dom/dow OR semantics when both are restricted, and steps safely across DST changes.
 */
export function nextCronRun(expr: string, tz: string, afterMs: number): number | null {
  if (!isValidTimeZone(tz)) throw new Error(`Invalid timezone: ${tz}`);
  const spec = parseCron(expr);
  if (hasImpossibleDate(spec)) return null;

  let candidate = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  // 40y + 2d covers the full Gregorian leap-year + weekday cycle even across non-leap century years (e.g. 2100).
  const limit = Math.min(candidate + (40 * 366 + 2) * 86_400_000, MAX_SCHEDULE_AT_MS);
  if (candidate > limit) return null;

  let p = partsInTz(candidate, tz);
  while (candidate <= limit) {
    const monthOk = spec.months.has(p.month);
    const dayOk =
      spec.domWildcard || spec.dowWildcard
        ? spec.dom.has(p.day) && spec.dow.has(p.dow)
        : spec.dom.has(p.day) || spec.dow.has(p.dow);

    if (!monthOk || !dayOk) {
      if (candidate >= limit) return null;
      const jump = Math.min(Math.max(60_000, (24 - p.hour) * 3_600_000 - p.minute * 60_000), limit - candidate);
      const next = safeAdvance(candidate, jump, p.offsetMin, tz);
      candidate = next.ms;
      p = next.parts;
      continue;
    }

    if (!spec.hours.has(p.hour)) {
      if (candidate >= limit) return null;
      const jump = Math.min(Math.max(60_000, (60 - p.minute) * 60_000), limit - candidate);
      const next = safeAdvance(candidate, jump, p.offsetMin, tz);
      candidate = next.ms;
      p = next.parts;
      continue;
    }

    if (!spec.minutes.has(p.minute)) {
      candidate += 60_000;
      if (candidate > limit) return null;
      p = partsInTz(candidate, tz);
      continue;
    }

    return candidate;
  }
  return null;
}

/** Non-drifting grid slot strictly after `afterMs` (or `anchor` when `afterMs < anchor`). */
export function nextIntervalRun(everyMs: number, anchor: number, afterMs: number): number {
  if (!Number.isFinite(everyMs) || everyMs <= 0) throw new Error(`everyMs must be positive, got ${everyMs}`);
  if (afterMs < anchor) return anchor;
  return anchor + (Math.floor((afterMs - anchor) / everyMs) + 1) * everyMs;
}

export function formatCadence(spec: ScheduleSpec): string | undefined {
  if (spec.kind === "once") return undefined;
  if (spec.kind === "interval") {
    const ms = spec.everyMs;
    if (ms % 86_400_000 === 0) {
      const d = ms / 86_400_000;
      return d === 1 ? "Every day" : `Every ${d}d`;
    }
    if (ms % 3_600_000 === 0) return `Every ${ms / 3_600_000}h`;
    if (ms % 60_000 === 0) return `Every ${ms / 60_000}m`;
    return `Every ${Math.round(ms / 1000)}s`;
  }

  const parts = spec.expr.trim().split(/\s+/);
  if (parts.length !== 5) return spec.expr;
  const [mRaw, hRaw, domRaw, monRaw, dowRaw] = parts as [string, string, string, string, string];
  const parsed = parseCron(spec.expr);

  if (parsed.minutes.size === 1 && parsed.hours.size === 1 && domRaw === "*" && monRaw === "*") {
    const hh = pad2([...parsed.hours][0]!);
    const mm = pad2([...parsed.minutes][0]!);
    const time = `${hh}:${mm}`;
    if (dowRaw === "*") return `Daily at ${time}`;
    if (parsed.dow.size === 5 && [1, 2, 3, 4, 5].every((d) => parsed.dow.has(d))) return `Weekdays at ${time}`;
    if (parsed.dow.size === 2 && parsed.dow.has(0) && parsed.dow.has(6)) return `Weekends at ${time}`;
    if (parsed.dow.size === 1) return `${DOW_LABELS[[...parsed.dow][0]!]} at ${time}`;
  }

  if (/^0$/.test(mRaw) && hRaw === "*" && domRaw === "*" && monRaw === "*" && dowRaw === "*") {
    return "Every hour";
  }
  const everyH = /^\*\/(\d+)$/.exec(hRaw);
  if (/^0$/.test(mRaw) && everyH && domRaw === "*" && monRaw === "*" && dowRaw === "*") {
    return `Every ${everyH[1]}h`;
  }
  const everyM = /^\*\/(\d+)$/.exec(mRaw);
  if (everyM && hRaw === "*" && domRaw === "*" && monRaw === "*" && dowRaw === "*") {
    return `Every ${everyM[1]}m`;
  }

  return spec.expr;
}
