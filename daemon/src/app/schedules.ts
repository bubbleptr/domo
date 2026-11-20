import { createHash } from "node:crypto";
import { formatCadence, formatLocalIso, isValidTimeZone, nextCronRun, nextIntervalRun, parseCron } from "../domain/cron.ts";
import {
  MAX_ARMED_SCHEDULES,
  MAX_SCHEDULE_AT_MS,
  MIN_INTERVAL_MS,
  MIN_ONCE_DELAY_MS,
  type ScheduleId,
  type ScheduleRecord,
  type ScheduleSpec,
} from "../domain/schedule.ts";
import type { Origin } from "../domain/task.ts";
import type { ScheduleView } from "../protocol.ts";
import type { Canvas } from "./canvas.ts";
import type { Ctx } from "./context.ts";

export class ScheduleNotFound extends Error {
  constructor(id: string) {
    super(`No schedule ${id}.`);
    this.name = "ScheduleNotFound";
  }
}

/** Deterministic schedule id per `(sessionId, callId)` so retried tool calls are idempotent. */
export function scheduleId(sessionId: string, callId: string): ScheduleId {
  const hex = createHash("sha256").update(`${sessionId}:${callId}`).digest("hex").slice(0, 8);
  return `sched:${hex}`;
}

export function scheduleView(r: ScheduleRecord): ScheduleView {
  if (r.nextRunAt === null) throw new Error(`Armed schedule ${r.id} is missing nextRunAt.`);
  const cadence = formatCadence(r.spec);
  return {
    id: r.id,
    title: r.title,
    prompt: r.prompt,
    kind: r.spec.kind,
    ...(cadence ? { cadence } : {}),
    ...(r.spec.kind === "cron" ? { tz: r.spec.tz } : {}),
    nextRunAt: r.nextRunAt,
    lastFiredAt: r.lastFiredAt,
    createdAt: r.createdAt,
  };
}

export function scheduleSummary(r: ScheduleRecord, defaultTz: string) {
  const tz = r.spec.kind === "cron" ? r.spec.tz : defaultTz;
  const cadence = formatCadence(r.spec);
  return {
    id: r.id,
    title: r.title,
    prompt: r.prompt,
    kind: r.spec.kind,
    status: r.status,
    ...(cadence ? { cadence } : {}),
    ...(r.spec.kind === "cron" ? { cron: r.spec.expr } : {}),
    tz,
    ...(r.nextRunAt !== null ? { nextRunAt: formatLocalIso(r.nextRunAt, tz), nextRunAtMs: r.nextRunAt } : {}),
    ...(r.lastFiredAt !== null ? { lastFiredAt: formatLocalIso(r.lastFiredAt, tz) } : {}),
    channel: r.origin?.channel ?? "auto",
    runCount: r.runCount,
  };
}

export type CreateScheduleInput = {
  id: ScheduleId;
  title: string;
  prompt: string;
  at?: string;
  inMs?: number;
  cron?: string;
  everyMs?: number;
  tz?: string;
  channel?: "auto" | "desktop" | "telegram";
  batchOrigin?: Origin | null;
};

function resolveOrigin(ctx: Ctx, channel: CreateScheduleInput["channel"], batchOrigin: Origin | null | undefined): Origin | null {
  if (!channel || channel === "auto") return null;
  if (channel === "desktop") return { channel: "desktop" };
  if (channel === "telegram") {
    if (!ctx.router.hasChannel("telegram")) throw new Error("Telegram is not configured.");
    const replyTo = ctx.config.telegram?.chatId ?? (batchOrigin?.channel === "telegram" ? batchOrigin.replyTo : undefined);
    return { channel: "telegram", ...(replyTo ? { replyTo } : {}) };
  }
  throw new Error(`Unsupported channel ${JSON.stringify(channel)}.`);
}

const ISO_AT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:([zZ])|([+-])(\d{2}):(\d{2}))$/;

function parseIsoTimestamp(raw: string): number {
  const m = ISO_AT_RE.exec(raw);
  if (!m) {
    throw new Error(`at must include an explicit timezone offset (e.g. 2026-11-21T09:00:00+08:00 or Z), got ${JSON.stringify(raw)}.`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] ? Number(m[6]) : 0;
  const ms = m[7] ? Number(m[7].slice(0, 3).padEnd(3, "0")) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new Error(`Invalid calendar timestamp at=${JSON.stringify(raw)}.`);
  }
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new Error(`Invalid calendar date at=${JSON.stringify(raw)}.`);
  }
  let offsetMs = 0;
  if (!m[8]) {
    const sign = m[9] === "+" ? 1 : -1;
    const oh = Number(m[10]);
    const om = Number(m[11]);
    if (oh > 23 || om > 59) {
      throw new Error(`Invalid timezone offset in at=${JSON.stringify(raw)}.`);
    }
    offsetMs = sign * (oh * 60 + om) * 60_000;
  }
  const parsed = utc - offsetMs;
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Cannot parse timestamp at=${JSON.stringify(raw)}.`);
  }
  return parsed;
}

export function createSchedule(ctx: Ctx, input: CreateScheduleInput) {
  const existing = ctx.schedules.get(input.id);
  if (existing) return scheduleSummary(existing, ctx.timeZone);

  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title) throw new Error("title must be non-empty.");
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) throw new Error("prompt must be non-empty.");

  if (ctx.schedules.list().length >= MAX_ARMED_SCHEDULES) {
    throw new Error(`Too many active schedules (limit ${MAX_ARMED_SCHEDULES}). Cancel one first.`);
  }

  const modes = [input.at !== undefined, input.inMs !== undefined, input.cron !== undefined, input.everyMs !== undefined].filter(Boolean);
  if (modes.length !== 1) {
    throw new Error("Specify exactly one of at, inMs, cron, or everyMs.");
  }

  const tz = input.tz?.trim() || ctx.timeZone;
  if (!isValidTimeZone(tz)) throw new Error(`Invalid timezone ${JSON.stringify(tz)}.`);

  const now = ctx.clock.now();
  let spec: ScheduleSpec;
  let nextRunAt: number;

  if (input.at !== undefined) {
    const atRaw = typeof input.at === "string" ? input.at.trim() : "";
    if (!atRaw) throw new Error("at must be an ISO-8601 timestamp string.");
    const parsed = parseIsoTimestamp(atRaw);
    if (parsed <= now) throw new Error(`Scheduled time ${input.at} is not in the future.`);
    spec = { kind: "once", at: parsed };
    nextRunAt = parsed;
  } else if (input.inMs !== undefined) {
    if (!Number.isSafeInteger(input.inMs) || input.inMs < MIN_ONCE_DELAY_MS) {
      throw new Error(`inMs must be an integer >= ${MIN_ONCE_DELAY_MS}.`);
    }
    const due = now + input.inMs;
    spec = { kind: "once", at: due };
    nextRunAt = due;
  } else if (input.everyMs !== undefined) {
    if (!Number.isSafeInteger(input.everyMs) || input.everyMs < MIN_INTERVAL_MS) {
      throw new Error(`everyMs must be an integer >= ${MIN_INTERVAL_MS}.`);
    }
    spec = { kind: "interval", everyMs: input.everyMs, anchor: now };
    nextRunAt = now + input.everyMs;
  } else {
    const expr = typeof input.cron === "string" ? input.cron.trim().replace(/\s+/g, " ") : "";
    parseCron(expr);
    const first = nextCronRun(expr, tz, now);
    if (first === null) throw new Error(`Cron expression ${JSON.stringify(expr)} has no future occurrence.`);
    spec = { kind: "cron", expr, tz };
    nextRunAt = first;
  }

  if (!Number.isSafeInteger(nextRunAt) || nextRunAt <= now || nextRunAt > MAX_SCHEDULE_AT_MS) {
    throw new Error("Scheduled time is out of supported range.");
  }

  const origin = resolveOrigin(ctx, input.channel, input.batchOrigin);
  const record = ctx.schedules.insert({
    id: input.id,
    title,
    prompt,
    spec,
    origin,
    status: "armed",
    nextRunAt,
  });
  return scheduleSummary(record, ctx.timeZone);
}

/**
 * Turns due `domo_schedules` entries into `timer` events on the active `canvas:k` thread so reminders and
 * recurring check-ins survive epoch rollovers and never spawn orphan sessions.
 */
export class ScheduleRunner {
  constructor(
    private readonly ctx: Ctx,
    private readonly canvas: Canvas,
  ) {}

  pass(): number | null {
    const now = this.ctx.clock.now();
    const busy =
      this.ctx.domo.read.events({ status: "pending" }).length > 0 ||
      this.ctx.domo.read.events({ status: "in_run" }).length > 0;
    if (!busy) {
      // Fire at most one due schedule per isolated batch so per-schedule origin routing never mixes across schedules.
      const s = this.ctx.schedules.due(now)[0];
      if (s) {
        const due = s.nextRunAt!;
        let nextRunAt: number | null = null;
        if (s.spec.kind === "interval") {
          nextRunAt = nextIntervalRun(s.spec.everyMs, s.spec.anchor, now);
        } else if (s.spec.kind === "cron") {
          nextRunAt = nextCronRun(s.spec.expr, s.spec.tz, now);
        }
        if (nextRunAt !== null && (!Number.isSafeInteger(nextRunAt) || nextRunAt > MAX_SCHEDULE_AT_MS)) {
          nextRunAt = null;
        }
        const tz = s.spec.kind === "cron" ? s.spec.tz : this.ctx.timeZone;

        // Append first, then conditionally advance: crash recovery deduplicates via `dedupeKey`.
        this.canvas.append({
          source: "timer",
          dedupeKey: `schedule:${s.id}:${due}`,
          payload: {
            type: "schedule",
            scheduleId: s.id,
            title: s.title,
            prompt: s.prompt,
            kind: s.spec.kind,
            scheduledFor: formatLocalIso(due, tz),
            firedAt: formatLocalIso(now, tz),
            tz,
            ...(s.origin ? { origin: s.origin } : {}),
          },
          trusted: true,
        });
        this.ctx.schedules.markFired(s.id, due, nextRunAt, now);
      }
    }
    const next = this.ctx.schedules.nextDue();
    return next !== null && next > now ? next : null;
  }
}
