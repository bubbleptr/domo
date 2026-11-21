import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { replyFallback } from "../src/app/reply.ts";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

test("when domo finishes with plain text instead of calling notify, replyFallback sends that text through notify", async () => {
  const w = await world({ domo: [{ text: "Everything is set up." }] });
  const r = replyFallback(w.runtimes.domo);
  if (r.kind !== "kernel") throw new Error("expected kernel runtime");
  const called: unknown[] = [];
  const res = await r.run({
    runId: "run:1",
    session: { id: "s:1", resumed: false, ref: null, workdir: w.config.home },
    events: [
      {
        id: "e:1",
        inboxId: "inbox:domo",
        source: "user_message",
        dedupeKey: "u1",
        receivedAt: 1,
        payload: { text: "hi" },
        thread: "canvas:1",
        resume: "s:1",
        trusted: true,
        status: "in_run",
        leaseUntil: null,
        attempts: 1,
        nextAttemptAt: 0,
        run: "run:1",
      },
    ],
    resident: "",
    tools: [
      {
        name: "notify",
        description: "send",
        schema: {},
        invoke: async (callId, args) => {
          called.push({ callId, args });
          return { status: "ok", output: { ok: true } };
        },
      },
    ],
    signal: new AbortController().signal,
  });

  expect(res.end.kind).toBe("silent");
  expect(called).toEqual([{ callId: "reply-run:1", args: { body: "Everything is set up." } }]);
});

test("when domo replies with plain text to a task_report, replyFallback routes through notify and preserves report artifacts on the FeedItem", async () => {
  const w = await world({
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "Chart", instruction: "make chart.png" } }] },
      { text: "Your chart is ready below." },
    ],
    coders: [
      [
        {
          run(input) {
            writeFileSync(join(input.session.workdir!, "chart.png"), "PNG");
          },
          calls: [
            { tool: "submit_for_review", callId: "ct", args: { summary: "Rendered chart.png", artifacts: [{ path: "chart.png", label: "Chart" }] } },
          ],
        },
      ],
    ],
  });

  w.d.send("make a chart");
  await w.settle();

  const domoMsg = w.d.ctx.feed.recent().find((i) => i.kind === "domo")!;
  expect(domoMsg.body).toBe("Your chart is ready below.");
  expect(domoMsg.artifacts).toEqual([
    expect.objectContaining({
      label: "Chart",
    }),
  ]);
});
