import type { RunInput } from "@aoa-dev/sdk";
import { DEFAULTS } from "../config.ts";
import type { TaskRecord } from "../domain/task.ts";
import { stallKey, workerOf, type Ctx } from "./context.ts";

type Batch = Pick<RunInput, "events" | "answer">;
type Pause = Batch & { id: string };
export const pauseKey = (id: string) => `budget_pause:${id}`;
const countKey = (id: string) => `budget_runs:${id}`;

/** The SDK consumes silent batches. Keep the original events (including attachments and
 * deferred answers) until a human releases them into the same session. */
export function admitRun(ctx: Ctx, task: TaskRecord, input: RunInput): boolean {
  const key = pauseKey(task.id);
  const paused = ctx.kv.get<Pause>(key);
  const runs = ctx.kv.get<number>(countKey(task.id)) ?? 0;
  const limit = ctx.config.taskBudget?.maxRuns ?? DEFAULTS.taskBudget.maxRuns;
  input.events = input.events.flatMap(event => {
    const payload = event.payload as { type?: string; batch?: Batch } | null;
    if (event.source !== "agent_message" || payload?.type !== "budget_resume" || !payload.batch) return [event];
    if (payload.batch.answer) input.answer = payload.batch.answer;
    return payload.batch.events;
  });
  if (!paused && runs < limit) {
    ctx.kv.set(countKey(task.id), runs + 1);
    return true;
  }
  const id = paused?.id ?? `budget:${task.id}:${input.runId}`;
  const events = [...new Map([...(paused?.events ?? []), ...input.events].map(event => [event.id, event])).values()];
  const summary = `Run budget exhausted (limit: ${limit}, used: ${runs}). Allow another ${limit} or discard this task.`;
  ctx.store.db.transaction(() => {
    ctx.kv.set(key, { id, events, answer: input.answer ?? paused?.answer });
    ctx.kv.delete(stallKey(task.id));
    ctx.ledger.update(task.id, { status: "awaiting_user" });
    ctx.decisions.raise({
      origin: task.origin, body: `${task.title}: ${summary}`,
      card: {
        id, kind: "task_budget", tag: "Run limit", tone: "attention", subject: task.title,
        agent: task.worker!, taskId: task.id, chatSettles: false,
        evidence: { kind: "generic", summary },
        offers: { approve: { label: `Allow ${limit} more runs` }, deny: { label: "Discard task" } },
      },
    });
  })();
  return false;
}

export function resumeBudget(ctx: Ctx, taskId: string, id: string) {
  const task = ctx.ledger.get(taskId);
  const batch = ctx.kv.get<Pause>(pauseKey(taskId));
  if (task?.status !== "awaiting_user" || batch?.id !== id) throw new Error("Task is no longer waiting for a budget extension.");
  const agent = workerOf(ctx, task);
  ctx.store.db.transaction(() => {
    ctx.kv.delete(pauseKey(taskId));
    ctx.kv.delete(countKey(taskId));
    ctx.ledger.update(taskId, { status: "active" });
    agent.append({ source: "agent_message", trusted: true, thread: taskId, dedupeKey: id, payload: { type: "budget_resume", batch } });
    ctx.decisions.resolve(id);
  })();
}
