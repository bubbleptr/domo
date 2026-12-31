import { afterEach, expect, test } from "bun:test";
import { handoffNote, INDEX_EPOCHS, parseEpochIndex } from "../src/app/canvas.ts";
import { dispatchId } from "../src/app/tasks.ts";
import { cleanup, implement, world } from "./support.ts";

afterEach(cleanup);

test("canvas rollover stores conversation, conclusions, attachments, and caps the epoch index", () => {
  const note = handoffNote(
    1,
    [
      { seq: 1, at: 1_000, kind: "user", body: "check this log", data: null, origin: { channel: "desktop" }, resolved: false, attachments: [{ id: "att1", name: "err.log", mime: "text/plain", size: 10 }] },
      { seq: 2, at: 2_000, kind: "domo", body: "Fixed it.\nMore details", data: null, origin: { channel: "desktop" }, resolved: false },
    ],
    [
      {
        id: "task:11112222",
        workItemId: "legacy:task:11112222",
        title: "Fix bug",
        origin: { channel: "desktop" },
        via: "domo",
        worker: "coder-1",
        sessionId: "s1",
        summary: "done",
        artifacts: [],
        status: "completed",
        createdAt: 500,
        updatedAt: 2_500,
      },
    ],
    0,
    3_000,
  );
  expect(note).toContain("# Canvas epoch 1 handoff");
  expect(note).toContain("- 00:00 · Fixed it.");
  expect(note).toContain("task:11112222 · Fix bug — completed · coder-1");
  expect(note).toContain("[err.log, attachment att1]");

  let index = "# Memory\n\nPersonal notes.\n";
  for (let e = 1; e <= INDEX_EPOCHS + 2; e++) {
    const p = parseEpochIndex(index, e, "2026-11-18");
    const kept = p.sorted.slice(0, INDEX_EPOCHS).map(([, line]) => line);
    const earlier = p.sorted[INDEX_EPOCHS]?.[0] ?? p.earlier;
    const block = [...kept, ...(earlier ? [`- earlier: notes/canvas-${earlier}.md`] : [])].join(p.newline) + p.newline;
    index = p.before + block + p.after;
  }
  expect(index).toContain("Personal notes.");
  expect(index).toContain("notes/canvas-7.md");
  expect(index).toContain("- earlier: notes/canvas-2.md");
  expect(index).not.toContain("notes/canvas-2.md: handoff");
  expect(index).toContain("notes/canvas-3.md: handoff");
});

test("after rollover, the new canvas session sees recent history and task_report events in the new epoch", async () => {
  const w = await world({
    config: { rollover: { maxMessages: 3, idleMs: 12 * 3_600_000, carry: 10 } },
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "Build feature", instruction: "write feature.txt" } }] },
      { calls: [{ tool: "notify", callId: "n1", args: { body: "on it" } }] },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "task completed" } }] },
    ],
    coders: [[{}, implement("feature.txt", "c1", { summary: "wrote feature.txt" })]],
  });

  const a = w.d.projects.save(null, { name: "A" });
  const b = w.d.projects.save(null, { name: "B" });
  w.d.send("add feature.txt", undefined, true, [], undefined, a.id);
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  expect(task!.id).toBe(dispatchId(w.runtimes.domo.runs[0]!.input.session.id, "d1"));
  w.d.send("thanks", undefined, true, [], undefined, b.id);
  await w.settle();
  expect(w.d.canvas.current()).toBe("canvas:2");

  w.d.coders[0]!.append({ source: "agent_message", dedupeKey: "go", thread: task!.id, payload: { text: "go" }, trusted: true });
  await w.settle();

  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("in_review");
  const lastDomo = w.runtimes.domo.runs.at(-1)!;
  expect(lastDomo.input.session.id).toBe(w.d.domo.read.sessionFor("canvas:2")!);
  expect(lastDomo.input.events[0]!.payload).toMatchObject({ type: "task_report", taskId: task!.id, summary: "wrote feature.txt" });
  expect(w.d.ctx.feed.recent().at(-1)).toMatchObject({ body: "task completed", projectId: a.id });
  expect(w.d.history(null, 10, b.id).feed.map(item => item.body)).toEqual(["thanks", "on it"]);
});
