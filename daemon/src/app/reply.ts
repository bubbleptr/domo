import type { AgentRuntime, RunInput, RunResult, Tool } from "@aoa-dev/sdk";

/**
 * Domo must answer the user, but a model may write its answer as plain text instead of calling `notify` (the
 * kernel's resident preamble also tells agents to stay quiet). When a run that took a user message or a kitchen
 * `task_report` ends without `notify`, the text the model wrote after its last tool call is sent through `notify`,
 * so it goes through the same journal, outbox, and artifact attachment hooks as any message.
 */
export function replyFallback(inner: AgentRuntime): AgentRuntime {
  const wrap = async (input: RunInput, call: (i: RunInput) => Promise<RunResult>): Promise<RunResult> => {
    let text = "";
    let notified = false;
    const tools: Tool[] = input.tools.map((t) => ({
      ...t,
      invoke: (callId, args) => {
        text = "";
        if (t.name === "notify") notified = true;
        return t.invoke(callId, args);
      },
    }));
    const emit: RunInput["emit"] = (a) => {
      if (a.kind === "text") text += a.delta;
      input.emit?.(a);
    };
    const result = await call({ ...input, tools, emit });
    const reply = text.trim();
    const shouldReply = input.events.some((e) => {
      if (e.source === "user_message" || e.source === "timer") return true;
      const type = (e.payload as { type?: unknown } | null)?.type;
      return type === "task_report" || type === "bash_done";
    });
    if (!notified && result.end.kind === "silent" && reply && shouldReply) {
      await input.tools.find((t) => t.name === "notify")?.invoke(`reply-${input.runId}`, { body: reply });
    }
    return result;
  };
  return inner.kind === "harness"
    ? { kind: "harness", run: (input) => wrap(input, (i) => inner.run({ ...i, ask: input.ask })) }
    : { kind: "kernel", run: (input) => wrap(input, (i) => inner.run(i)) };
}
