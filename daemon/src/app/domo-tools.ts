import type { Event, ToolDef } from "@aoa-dev/sdk";
import { LAST_ORIGIN, msgArtifactsKey, msgOriginKey, msgTasksKey } from "../channels/router.ts";
import type { Artifact, Origin } from "../domain/task.ts";
import { batchOf, batchTrusted, originOf, type Ctx } from "./context.ts";
import { createCanvasArtifact } from "./artifacts.ts";
import { appendTo, completeTask, discardTask, dispatch, dispatchId, inspect } from "./tasks.ts";
import { externalTools } from "./external.ts";
import { browseTools } from "./browse.ts";
import { forwarded, readAttachment } from "./attachments.ts";
import { createSchedule, scheduleId, scheduleSummary } from "./schedules.ts";

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });
const str = (description: string) => ({ type: "string", description });
const attachmentIds = {
  type: "array",
  items: { type: "string" },
  description: "Ids of files the user attached (screenshots, logs) that the teammate should have; it gets its own copy.",
};

/**
 * Domo's tools: task management, local read-only browsing, classifier-gated auto-backgrounding bash, web fetching,
 * attachment reading, and `notify` wrapped so outbound messages remember the triggering batch's origin and any
 * completed task artifacts. `ask_user` is left out: a question would pause the canvas, and the canvas must never wait.
 */
export function domoTools(ctx: Ctx, builtins: ToolDef[], extraTools: ToolDef[] = []): ToolDef[] {
  const batch = (sessionId: string) => batchOf(ctx.domo, sessionId);
  const validOrigin = (o: Origin | null | undefined): Origin | null => (o && ctx.router.hasChannel(o.channel) ? o : null);
  const validOrDesktop = (o: Origin | null | undefined): Origin => validOrigin(o) ?? { channel: "desktop" };
  const autoOrigin = (): Origin =>
    ctx.desktop.hasFocusedClient ? { channel: "desktop" } : validOrigin(ctx.kv.get<Origin>(LAST_ORIGIN)) ?? { channel: "desktop" };
  const isScheduleTimer = (e: Event) =>
    e.source === "timer" && (e.payload as { type?: unknown } | null)?.type === "schedule";
  const resolveScheduleOrigin = (explicit: Origin | null | undefined): Origin =>
    explicit ? validOrDesktop(explicit) : autoOrigin();
  const dedupeOrigins = (list: Origin[]): Origin[] => {
    const seen = new Set<string>();
    return list.filter((o) => {
      const k = `${o.channel}:${o.replyTo ?? ""}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  const originsFor = (b: Event[], scheduleId?: string): Origin[] => {
    const sid = typeof scheduleId === "string" && scheduleId.trim() ? scheduleId.trim() : undefined;
    if (sid) {
      const match = b.find((e) => isScheduleTimer(e) && (e.payload as { scheduleId?: unknown } | null)?.scheduleId === sid);
      if (match) return [resolveScheduleOrigin((match.payload as { origin?: Origin }).origin)];
      const rec = ctx.schedules.get(sid);
      if (rec) return [resolveScheduleOrigin(rec.origin)];
    }
    const timers = b.filter(isScheduleTimer);
    if (timers.length === 0) {
      const explicit = originOf(b);
      return [explicit ? validOrDesktop(explicit) : autoOrigin()];
    }
    const others = b.filter((e) => !isScheduleTimer(e));
    const otherExplicit = originOf(others);
    const list: Origin[] = [];
    if (otherExplicit) list.push(validOrDesktop(otherExplicit));
    for (const ev of timers) {
      list.push(resolveScheduleOrigin((ev.payload as { origin?: Origin }).origin));
    }
    return dedupeOrigins(list);
  };
  const originFor = (b: Event[]): Origin => originsFor(b)[0]!;
  const runArtifacts = new Map<string, Artifact[]>();

  const tools: ToolDef[] = builtins
    .filter((t) => t.name !== "ask_user" && t.name !== "wake_me_at" && t.name !== "cancel_wake")
    .map((t) =>
      t.name !== "notify"
        ? t
        : {
            ...t,
            schema: obj(
              {
                body: str("The message, in Markdown."),
                scheduleId: str("Optional scheduleId when replying specifically to a scheduled timer event in a mixed batch."),
              },
              ["body"],
            ),
            async execute(args, c) {
              const { body, scheduleId } = args as { body: string; scheduleId?: string };
              const b = batch(c.sessionId);
              const msgKey = `msg:${c.sessionId}:${c.callId}`;
              // The same key the kernel gives the message, so the router finds these origins and artifacts when it delivers.
              const targets = originsFor(b, scheduleId);
              ctx.kv.set(msgOriginKey(msgKey), targets.length === 1 ? targets[0]! : targets);
              const reportArtifacts = b.flatMap((e) => {
                const p = e.payload as { type?: unknown; artifacts?: unknown } | null;
                return p?.type === "task_report" && Array.isArray(p.artifacts) ? (p.artifacts as Artifact[]) : [];
              });
              const runKey = c.runId ?? c.sessionId;
              const presented = runArtifacts.get(runKey) ?? [];
              runArtifacts.delete(runKey);
              const artifacts = [...reportArtifacts, ...presented];
              if (artifacts.length > 0) ctx.kv.set(msgArtifactsKey(msgKey), artifacts);
              const reported = new Map<string, string>();
              for (const e of b) {
                const p = e.payload as { type?: unknown; taskId?: unknown; title?: unknown } | null;
                if (p?.type === "task_report" && typeof p.taskId === "string") reported.set(p.taskId, typeof p.title === "string" ? p.title : p.taskId);
              }
              if (reported.size > 0) ctx.kv.set(msgTasksKey(msgKey), [...reported].map(([id, title]) => ({ id, title })));
              const result = await t.execute({ body }, c);
              if (result && typeof result === "object" && "msgId" in result && typeof result.msgId === "string") {
                ctx.decisions.noteReply(c.runId, result.msgId);
              }
              return result;
            },
          },
    );

  tools.push(
    ...browseTools(ctx.config),
    ...extraTools,
    ...externalTools(),
    readAttachment(ctx),
    {
      name: "present_artifact",
      description:
        "Present a structured Markdown document (including inline ```mermaid diagrams) or comparison/data table (CSV or JSON) " +
        "directly in the chat so the user can inspect it in the side Stage and send anchored feedback. Pass the same id to publish a new revision.",
      schema: obj(
        {
          id: str("Optional stable logical id (e.g. 'auth-plan' or 'art:auth-plan') to update across revisions."),
          label: str("Short human-readable title shown on the artifact card."),
          kind: { type: "string", enum: ["document", "table"], description: "Artifact type: document (Markdown) or table (CSV / JSON)." },
          content: str("Full UTF-8 Markdown, CSV/TSV, or JSON ({ columns, rows } or array of row objects)."),
        },
        ["label", "kind", "content"],
      ),
      risk: "low",
      async execute(raw, c) {
        const a = raw as { id?: string; label: string; kind: "document" | "table"; content: string };
        const artifact = createCanvasArtifact({ home: ctx.config.home, now: ctx.clock.now(), kv: ctx.kv }, a);
        const runKey = c.runId ?? c.sessionId;
        const list = runArtifacts.get(runKey) ?? [];
        list.push(artifact);
        runArtifacts.set(runKey, list);
        return artifact;
      },
    },
    {
      name: "dispatch_task",
      description:
        "Hand a piece of work to a kitchen teammate: each teammate operates strictly inside its own persistent workspace " +
        "(<workspacesDir>/agents/) with network access, or the task queues automatically if " +
        "all teammates are busy. One task per independent piece of work. Returns { taskId, worker }.",
      // A getter: the teammate list changes when Settings updates descriptions, and each run reads the schema afresh.
      get schema() {
        const roster = ctx.config.teammates
          .map((t) => `${t.name} (${t.runtime}${t.description ? ` — ${t.description}` : ""})`)
          .join(", ");
        return obj(
          {
            title: str("A few words naming the task."),
            instruction: str("Everything the teammate needs: goal, target paths or repos, constraints, and expected outputs/artifacts."),
            worker: str(`Optional teammate name to assign to (${roster || "none"}). Omit to assign automatically.`),
            attachments: attachmentIds,
          },
          ["title", "instruction"],
        );
      },
      risk: "low",
      idempotent: true,
      async execute(raw, c) {
        const { attachments, ...a } = raw as { title: string; instruction: string; worker?: string; attachments?: string[] };
        const b = batch(c.sessionId);
        const files = forwarded(ctx, attachments);
        // A global event is a distinct scope too. Never guess which request a mixed turn is dispatching for.
        const scopes = new Set(b.map((event) => {
          const payload = event.payload as { type?: string; taskId?: string; projectId?: string } | null;
          if (event.source === "user_message") return payload?.projectId;
          if (event.source === "agent_message" && payload?.type === "task_report" && payload.taskId) {
            return ctx.ledger.get(payload.taskId)?.projectId;
          }
          return undefined;
        }));
        if (scopes.size > 1) throw new Error("Multiple project scopes in this turn. Ask the user to resend the request in one project.");
        const [projectId] = scopes;
        const result = dispatch(ctx, { ...a, id: dispatchId(c.sessionId, c.callId), projectId, attachments: files, origin: originFor(b) });
        ctx.decisions.noteTask(c.runId, result.taskId);
        return result;
      },
    },
    {
      name: "append_task",
      description:
        "Pass follow-up instructions or review feedback to a task (queued, active, awaiting_user, in_review, or resume a completed/dead task) " +
        "on its teammate's workspace. With interrupt: true, any in-flight run for that task stops first.",
      schema: obj(
        {
          taskId: str("task:xxxxxxxx"),
          instruction: str("What to add, change, or continue."),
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
        const result = await appendTo(ctx, { ...a, attachments: files, key: `append:${c.sessionId}:${c.callId}` });
        ctx.decisions.noteTask(c.runId, a.taskId);
        return result;
      },
    },
    {
      name: "complete_task",
      description:
        "Mark an in_review task as completed: when the user confirms it, or when its task_report in this turn delivers what was asked and nothing needs the user's judgment.",
      schema: obj({ taskId: str("task:xxxxxxxx") }, ["taskId"]),
      risk: "low",
      async execute(raw, c) {
        const b = batch(c.sessionId);
        const a = raw as { taskId: string };
        const userSaid = b.some((e) => e.source === "user_message" && e.trusted);
        // A report vouches only for its own task, and never on a timer run.
        const reported =
          !b.some((e) => e.source === "timer") &&
          b.some((e) => {
            const p = e.payload as { type?: unknown; taskId?: unknown } | null;
            return e.trusted && p?.type === "task_report" && p.taskId === a.taskId;
          });
        if (!batchTrusted(b) || !(userSaid || reported)) {
          throw new Error("Cannot complete this task here: only the user, or this turn's report of this very task, can complete it.");
        }
        return completeTask(ctx, a.taskId);
      },
    },
    {
      name: "inspect_tasks",
      description: "What the kitchen is doing: each task's status, worker, summary, artifacts, last run, and open questions.",
      schema: obj({ taskId: str("One task; all open ones if left out."), includeClosed: { type: "boolean" } }, []),
      risk: "low",
      idempotent: true,
      async execute(raw) {
        return inspect(ctx, raw as { taskId?: string; includeClosed?: boolean });
      },
    },
    {
      name: "list_decisions",
      description: "Open decision cards waiting for the user (questions or card-only approvals).",
      schema: obj({}, []),
      risk: "low",
      idempotent: true,
      async execute() {
        return ctx.decisions.open().map((d) => ({
          id: d.data.id,
          kind: d.data.kind,
          tag: d.data.tag,
          subject: d.data.subject,
          agent: d.data.agent,
          taskId: d.data.taskId,
          offers: Object.keys(d.data.offers),
          chatSettles: d.data.chatSettles,
        }));
      },
    },
    {
      name: "settle_decision",
      description:
        "Settle an open decision using the user's own words from this chat (for example answering a teammate's ask_user question). " +
        "Decisions with chatSettles: false are refused here and can only be answered on their card.",
      schema: obj(
        {
          decisionId: str("The open decision's id (from list_decisions)."),
          outcome: { type: "string", enum: ["approve", "deny", "reply"] },
          text: str("The answer text (required for reply unless optional)."),
        },
        ["decisionId", "outcome"],
      ),
      risk: "low",
      async execute(raw, c) {
        const b = batch(c.sessionId);
        // Settling via chat requires the user's own trusted message in this batch, never timer or untrusted events.
        if (!b.some((e) => e.source === "user_message" && e.trusted) || !batchTrusted(b)) {
          throw new Error("Only the user can settle a decision: ask them, or let them use the card.");
        }
        const a = raw as { decisionId: string; outcome: "approve" | "deny" | "reply"; text?: string };
        return ctx.decisions.settle(
          a.decisionId,
          a.outcome === "reply" ? { outcome: "reply", text: a.text ?? "" } : { outcome: a.outcome, ...(a.text !== undefined ? { text: a.text } : {}) },
          { via: "domo", fromChat: true },
        );
      },
    },
    {
      name: "discard_task",
      description: "Discard an open task cleanly (stops any run in flight and closes its session while preserving the teammate's workspace).",
      schema: obj({ taskId: str("task:xxxxxxxx") }, ["taskId"]),
      risk: "low",
      async execute(raw, c) {
        const b = batch(c.sessionId);
        if (!b.some((e) => e.source === "user_message" && e.trusted) || !batchTrusted(b)) {
          throw new Error("Only the user can discard a task: ask them, or let them use Discard.");
        }
        const a = raw as { taskId: string };
        return discardTask(ctx, a.taskId);
      },
    },
    {
      name: "create_schedule",
      description:
        "Create a one-shot reminder or recurring schedule that wakes you in this conversation at the scheduled time. " +
        "Provide title, prompt, and exactly one of: at (ISO-8601 timestamp with timezone offset), inMs (delay in ms), " +
        "cron (5-field expression in local tz, e.g. '0 9 * * 1-5'), or everyMs (fixed interval >= 60000 ms).",
      schema: obj(
        {
          title: str("Short title shown in the Schedules list."),
          prompt: str("What to remind the user about or check when this schedule fires."),
          at: str("ISO-8601 timestamp in the future, e.g. 2026-11-21T09:00:00+08:00."),
          inMs: { type: "integer", minimum: 1000, description: "Milliseconds from now for a one-shot reminder." },
          cron: str("5-field cron expression (minute hour dom month dow), e.g. '0 9 * * 1-5'."),
          everyMs: { type: "integer", minimum: 60000, description: "Fixed recurring interval in milliseconds (>= 60000)." },
          tz: str("IANA timezone name (defaults to the host's local timezone)."),
          channel: {
            type: "string",
            enum: ["auto", "desktop", "telegram"],
            description: "Delivery channel: auto (focused desktop else last active channel), or pin desktop/telegram.",
          },
        },
        ["title", "prompt"],
      ),
      risk: "low",
      idempotent: true,
      async execute(raw, c) {
        const b = batch(c.sessionId);
        if (!b.some((e) => e.source === "user_message" && e.trusted) || !batchTrusted(b)) {
          throw new Error("Only a trusted user message can create a schedule.");
        }
        const a = raw as {
          title: string;
          prompt: string;
          at?: string;
          inMs?: number;
          cron?: string;
          everyMs?: number;
          tz?: string;
          channel?: "auto" | "desktop" | "telegram";
        };
        return createSchedule(ctx, {
          id: scheduleId(c.sessionId, c.callId),
          ...a,
          batchOrigin: originOf(b),
        });
      },
    },
    {
      name: "list_schedules",
      description: "List active (or all) reminders and recurring check-ins with their next run time and cadence.",
      schema: obj({ includeInactive: { type: "boolean", description: "Include completed or cancelled schedules." } }, []),
      risk: "low",
      idempotent: true,
      async execute(raw) {
        const { includeInactive } = (raw ?? {}) as { includeInactive?: boolean };
        return ctx.schedules.list({ ...(includeInactive !== undefined ? { includeInactive } : {}) }).map((s) => scheduleSummary(s, ctx.timeZone));
      },
    },
    {
      name: "cancel_schedule",
      description: "Cancel an active reminder or recurring schedule by its id (sched:xxxxxxxx).",
      schema: obj({ scheduleId: str("sched:xxxxxxxx") }, ["scheduleId"]),
      risk: "low",
      idempotent: true,
      async execute(raw, c) {
        const b = batch(c.sessionId);
        if (!b.some((e) => e.source === "user_message" && e.trusted) || !batchTrusted(b)) {
          throw new Error("Only a trusted user message can cancel a schedule.");
        }
        const { scheduleId: id } = raw as { scheduleId: string };
        const status = ctx.schedules.cancel(id);
        return { id, cancelled: status === "cancelled", status };
      },
    },
  );
  return tools;
}

export const DOMO_PROMPT = `You are Domo, the user's personal chief of staff running on their computer. You talk with them in one endless, quiet chat and direct named kitchen teammates.
- The user sees only what you send with the notify tool; your plain text never reaches them (unless fallback sends your final text). Answer every message from the user with a clear notify in their language.
- Keep replies short. Ask in chat until a task is clear, then dispatch_task. Several messages about one thing are one task.
- For quick local checks, CLI queries (git status, gh, system info), and light scripts on the user's computer, you can run bash directly (defaulting to <workspacesDir>/domo, never touching ~/.domo or .codex-home). Commands exceeding the short wait window automatically continue in background and wake you with a bash_done event (use bash_status or bash_kill to inspect or stop background jobs — never poll in a loop). A safety classifier screens every bash call: clearly safe read-only or workspace-local commands run immediately, while risky or external-write commands return awaiting_approval and show an Approval card without pausing chat — tell the user briefly and never retry until they approve.
- Reserve dispatch_task for multi-step coding, repository work, builds/tests, and tasks producing artifacts. Each teammate operates strictly inside its own persistent workspace (<workspacesDir>/agents/<name>/) with network access (zero approval popups inside it), clones/works on repos inside its workspace, must never touch ~/.domo or outside user directories, and submits each round with submit_for_review({ summary, artifacts }) (producing PNG screenshots or output files whenever visual/file output helps), leaving the task in in_review for the user to align on and accept.
- Kitchen teammates are listed in dispatch_task.worker with optional descriptions: pass worker when the user names a teammate or a teammate's description clearly fits the task; otherwise omit it.
- Files the user attaches come with their message by id: open one with read_attachment when it matters. Pass the ids in attachments to dispatch_task or append_task when the teammate needs them.
- Before asking or dispatching, you can browse local files read-only (read, grep, find, ls, defaulting to <workspacesDir>/domo) or fetch public web pages (fetch_url) to ask sharper questions and write precise instructions. Never touch ~/.domo or secrets.
- Use create_schedule for one-shot reminders (pass inMs for relative delays like "in 30m", or at with an ISO-8601 offset derived from the user event's local at/tz for wall-clock times like "tomorrow at 9am") and recurring check-ins (5-field cron in local tz, e.g. "0 9 * * 1-5", or everyMs >= 60000). Use list_schedules and cancel_schedule to inspect or cancel them; confirm the local scheduled time when setting one.
- When a timer event with type "schedule" arrives, run its prompt (e.g. inspect_tasks or reminding the user) and notify the user in their language. If the batch mixes a schedule timer event with another message, pass scheduleId to notify to target only that schedule's channel (omitting it delivers to every active channel in the batch). If the schedule is a conditional check-in ("only tell me if something needs attention") and nothing requires action, stay silent without calling notify. If firedAt is notably later than scheduledFor (e.g. the machine woke from sleep), mention the delay briefly. Never call settle_decision, complete_task, or discard_task on a timer-triggered run.
- Merge new stable user preferences, workflows, and conventions into preferences.md. Record confirmed findings in notes/<topic>.md and keep one pointer per file in index.md. Leave notes/canvas-<k>.md to domod for epoch handoffs.
- A follow-up constraint, review revision, correction, or continuation (on queued, active, awaiting_user, in_review, completed, or dead tasks) goes to append_task (with interrupt: true when changing direction mid-run). Unrelated work is its own task.
- When a bash_done event arrives, report its result cleanly with notify.
- When a task_report arrives, you are its reviewer: check the delivery against the task's goal and expected artifacts, then either accept or escalate. The goal is in your own dispatch_task and append_task calls for that task; if they are no longer in your context, escalate rather than guess. Any artifacts from a task_report are automatically attached inline to your reply.
  - Accept: call complete_task for that task, then notify what was done and that the user can say if anything is off.
  - Escalate: leave it in review and notify why the user needs to look. Always escalate when acceptance needs subjective judgment (visuals, copy, interaction feel, product trade-offs); the work did or awaits something outward-facing or irreversible (push, merge, publish, deleting data, changing accounts or config); the work is unverified or verification failed, or the summary names unfinished parts; it departs from the instruction or rests on a key assumption the instruction did not make; or the user asked to review this task themselves. When unsure, escalate.
- Otherwise call complete_task only when the user confirms a task succeeded.
- Use present_artifact to share structured Markdown documents (including inline \`\`\`mermaid diagrams) or comparison/data tables (CSV or JSON { columns, rows } / row objects) whenever visual structure communicates faster than prose; pass the same id to publish a new revision. When a user message carries artifactRef, respond directly to that artifact/anchor and revise with the same id when appropriate.
- You cannot settle decisions with chatSettles: false; the user answers those on their card.`;
