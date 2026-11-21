import { afterEach, expect, test } from "bun:test";
import type { ServerEvent } from "../src/protocol.ts";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

test("text domo writes after its reply does not linger as typing once the run ends", async () => {
  const w = await world({
    domo: [
      {
        async run(input) {
          await input.tools.find((t) => t.name === "notify")!.invoke("n1", { body: "Pick A or B." });
          input.emit?.({ kind: "text", delta: "Asked the user to choose; nothing dispatched yet." });
        },
      },
    ],
  });
  const events: ServerEvent[] = [];
  w.d.subscribe((e) => events.push(e));

  w.d.send("blur has two bands");
  await w.settle();

  expect(w.d.ctx.feed.recent().filter((i) => i.kind === "domo").map((i) => i.body)).toEqual(["Pick A or B."]);
  const lastTyping = events.findLast((e) => e.type === "typing" || e.type === "typing_end");
  expect(lastTyping).toEqual({ type: "typing_end" });
  expect(w.d.state().typing).toBe("");
});
