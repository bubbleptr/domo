import type { Origin } from "./task.ts";

export type ScheduleId = `sched:${string}`;

export type ScheduleSpec =
  | { kind: "once"; at: number }
  | { kind: "interval"; everyMs: number; anchor: number }
  | { kind: "cron"; expr: string; tz: string };

export type ScheduleStatus = "armed" | "done" | "cancelled";

export type ScheduleRecord = {
  id: ScheduleId;
  projectId?: string;
  title: string;
  prompt: string;
  spec: ScheduleSpec;
  /** Explicit delivery target if pinned by the user; null uses dynamic 2A routing at fire time. */
  origin: Origin | null;
  status: ScheduleStatus;
  nextRunAt: number | null;
  lastFiredAt: number | null;
  runCount: number;
  createdAt: number;
  updatedAt: number;
};

export const MAX_ARMED_SCHEDULES = 50;
export const MIN_INTERVAL_MS = 60_000;
export const MIN_ONCE_DELAY_MS = 1_000;
/** Upper bound ensuring 4-digit ISO-8601 years format safely in any IANA timezone (-12:00..+14:00). */
export const MAX_SCHEDULE_AT_MS = Date.UTC(9999, 11, 30, 0, 0, 0);
