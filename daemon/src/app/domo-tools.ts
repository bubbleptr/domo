import type { Event, ToolDef } from "@aoa-dev/sdk";
import { LAST_ORIGIN, msgOriginKey } from "../channels/router.ts";
import type { Origin } from "../domain/task.ts";
import { batchOf, batchTrusted, originOf, type Ctx } from "./context.ts";
import { appendTo, dispatch, dispatchId, finish, inspect, replyQuestion } from "./tasks.ts";
import { browseTools } from "./browse.ts";
import { forwarded, readAttachment } from "./attachments.ts";

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });
const str = (description: string) => ({ type: "string", description });
const attachmentIds = {
  type: "array",
  items: { type: "string" },
  description: "Ids of files the user attached (screenshots, logs) that the coder should have; it gets its own copy.",
};

/**
 * Domo's tools: the four task tools, the question relay, and `notify` wrapped so each message remembers the origin
 * of the batch it answers. `ask_user` is left out: a question would pause the canvas, and the canvas must never wait.
 * Every tool here is low risk, so domo never stops for an approval of its own.
 */
export function domoTools(ctx: Ctx, builtins: ToolDef[]): ToolDef[] {
  const batch = (sessionId: string) => batchOf(ctx.domo, sessionId);
  const originFor = (b: Event[]): Origin => originOf(b) ?? ctx.kv.get<Origin>(LAST_ORIGIN) ?? { channel: "desktop" };

  const tools: ToolDef[] = builtins
    .filter((t) => t.name !== "ask_user")
    .map((t) =>
      t.name !== "notify"
        ? t
        : {
            ...t,
            async execute(args, c) {
              // The same key the kernel gives the message, so the router finds this origin when it delivers.
              ctx.kv.set(msgOriginKey(`msg:${c.sessionId}:${c.callId}`), originFor(batch(c.sessionId)));
              return t.execute(args, c);
            },
          },
    );

  tools.push(
    ...browseTools(ctx.config),
    readAttachment(ctx),
    {
      name: "dispatch_task",
      description:
        "Hand a fully agreed piece of coding work to the kitchen: a coder gets its own worktree and branch in the repo. " +
        "Only once the user's intent is complete; one task per independent piece of work. Returns { taskId, branch }.",
      // A getter: the repo list changes when Settings adds one, and each run reads the schema afresh.
      get schema() {
        return obj(
          {
            repo: str(`One of: ${Object.keys(ctx.config.repos).join(", ") || "(none configured)"}.`),
            title: str("A few words naming the task."),
            instruction: str("Everything the coder needs: goal, constraints, what done looks like."),
            attachments: attachmentIds,
          },
          ["repo", "title", "instruction"],
        );
      },
      risk: "low",
      idempotent: true,
      async execute(raw, c) {
        const { attachments, ...a } = raw as { repo: string; title: string; instruction: string; attachments?: string[] };
        const b = batch(c.sessionId);
        const files = forwarded(ctx, attachments);
        return dispatch(ctx, { id: dispatchId(c.sessionId, c.callId), ...a, attachments: files, origin: originFor(b), trusted: batchTrusted(b) });
      },
    },
    {
      name: "append_task",
      description:
        "Pass more words to a running task's coder: a constraint, a correction, a change of direction. With interrupt: true " +
        "the coder's current run is stopped and restarts with this instruction in the same worktree.",
      schema: obj(
        {
          taskId: str("task:xxxxxxxx"),
          instruction: str("What to add or change."),
          interrupt: { type: "boolean", description: "Stop the run in flight first." },
          attachments: attachmentIds,
        },
        ["taskId", "instruction"],
      ),
      risk: "low",
      idempotent: true,
      async execute(raw, c) {
        const { attachments, ...a } = raw as { taskId: string; instruction: string; interrupt?: boolean; attachments?: string[] };
        const files = forwarded(ctx, attachments);
        return appendTo(ctx, { ...a, attachments: files, trusted: batchTrusted(batch(c.sessionId)), key: `append:${c.sessionId}:${c.callId}` });
      },
    },
    {
      name: "inspect_tasks",
      description: "What the kitchen is doing: each task's status, commits, last run, what it waits on, and its latest receipt.",
      schema: obj({ taskId: str("One task; all open ones if left out."), includeClosed: { type: "boolean" } }, []),
      risk: "low",
      idempotent: true,
      async execute(raw) {
        return inspect(ctx, raw as { taskId?: string; includeClosed?: boolean });
      },
    },
    {
      name: "finish_task",
      description:
        "Merge a task's verified commit into its base branch, or discard the task. Only when the user has just said so in " +
        "this conversation; merging needs a verified receipt.",
      schema: obj({ taskId: str("task:xxxxxxxx"), action: { type: "string", enum: ["merge", "discard"] } }, ["taskId", "action"]),
      risk: "low",
      async execute(raw, c) {
        const a = raw as { taskId: string; action: "merge" | "discard" };
        const b = batch(c.sessionId);
        // A merge or discard is the user's word, not the model's: the batch must hold a message from them, and nothing else.
        if (!b.some((e) => e.source === "user_message" && e.trusted) || !batchTrusted(b)) {
          throw new Error("Only the user can finish a task: ask them, or let them use the buttons on the receipt card.");
        }
        return finish(ctx, a.taskId, a.action);
      },
    },
    {
      name: "reply_task_question",
      description:
        "Answer a question a task's coder asked (ask_user), with what the user typed in the chat. Approvals of risky " +
        "calls cannot be answered here; they need the card.",
      schema: obj({ taskId: str("task:xxxxxxxx"), text: str("The user's answer.") }, ["taskId", "text"]),
      risk: "low",
      async execute(raw, c) {
        const a = raw as { taskId: string; text: string };
        if (!batchTrusted(batch(c.sessionId))) throw new Error("Only the user's own words can answer a coder's question.");
        return replyQuestion(ctx, a.taskId, a.text, "domo");
      },
    },
  );
  return tools;
}

export const DOMO_PROMPT = `You are Domo, the user's majordomo. You talk with them in one endless, quiet chat and run a kitchen of coding agents for them.
- The user sees only what you send with the notify tool; your plain text never reaches them. Answer every message from the user with exactly one notify, in their language. Reports from the kitchen get a notify when they matter to the user.
- Keep replies short. Ask until a task is clear; only then dispatch_task. Several messages about one thing are one task.
- Files the user attaches come with their message by id: open one with read_attachment when it matters. Pass the ids in attachments to dispatch_task or append_task when the coder needs them.
- Before asking or dispatching, look at the code yourself when it helps (repo_ls, repo_find, repo_grep, repo_read): ask sharper questions and write precise instructions.
- A later constraint or correction for a dispatched task goes to append_task (interrupt: true when they change direction).
- Unrelated work, or work in another repo, is its own task.
- When a task report arrives, tell the user in a sentence or two; the receipt card shows the checks.
- Never merge or discard unless the user just told you to. You cannot approve risky calls; the user does that on the cards.`;
