import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

test("reading an in_review task in the Inbox keeps it in review, and the next submission is unread again", async () => {
  let taskId = "";
  const w = await world({
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "feature", instruction: "add feature.txt" } }] },
      { calls: [{ tool: "notify", callId: "n1", args: { body: "Round 1 ready." } }] },
      { calls: [{ tool: "append_task", callId: "rev", args: () => ({ taskId, instruction: "polish" }) }] },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "Round 2 ready." } }] },
    ],
    coders: [
      [
        {
          run(input) {
            writeFileSync(join(input.session.workdir!, "draft.txt"), "1\n");
          },
          calls: [{ tool: "submit_for_review", callId: "s1", args: { summary: "round 1" } }],
        },
        { calls: [{ tool: "submit_for_review", callId: "s2", args: { summary: "round 2" } }] },
      ],
    ],
  });
  const view = () => w.d.state().tasks.find((t) => t.id === taskId)!;

  w.d.send("write draft");
  await w.settle();
  taskId = w.d.ctx.ledger.list({ includeClosed: true })[0]!.id;
  expect(view()).toMatchObject({ status: "in_review", summary: "round 1" });
  expect(view().reviewRead).toBeUndefined();
  const before = view().updatedAt;

  await w.d.readReview(taskId);
  await w.d.readReview(taskId);
  expect(view()).toMatchObject({ status: "in_review", reviewRead: true, updatedAt: before });

  w.d.send("please polish");
  await w.settle();
  expect(view()).toMatchObject({ status: "in_review", summary: "round 2" });
  expect(view().reviewRead).toBeUndefined();

  await w.d.completeTask(taskId);
  expect(view().status).toBe("completed");
  expect(view().reviewRead).toBeUndefined();
  await expect(w.d.readReview(taskId)).rejects.toThrow("only tasks in review");
});
