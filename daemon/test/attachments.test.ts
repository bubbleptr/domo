import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunInput } from "@aoa-dev/sdk";
import { cleanup, implement, world } from "./support.ts";

afterEach(cleanup);

const SHOT = readFileSync(join(import.meta.dir, "..", "..", "client", "fixtures", "shot.png"));

type Sent = { id: string; name: string; mime: string; size: number };
const attached = (i: RunInput): Sent[] => (i.events[0]!.payload as { attachments: Sent[] }).attachments;
const forwarded = (i: RunInput): { path: string }[] => (i.events[0]!.payload as { attachments: { path: string }[] }).attachments;

test("a screenshot sent with a message reaches domo as an image and its teammate as a file in its workspace", async () => {
  const w = await world({
    domo: [
      {
        calls: [
          { tool: "read_attachment", callId: "r", args: (i) => ({ id: attached(i)[0]!.id }) },
          { tool: "read_attachment", callId: "bad", args: { id: "../../config.json" } },
          { tool: "read_attachment", callId: "env", args: { id: "../env" } },
          { tool: "read_attachment", callId: "home", args: { id: "../../domo/env" } },
          {
            tool: "dispatch_task",
            callId: "d",
            args: (i) => ({ title: "Fix the layout", instruction: "Match the screenshot.", attachments: [attached(i)[0]!.id] }),
          },
        ],
      },
    ],
    coders: [
      [
        {
          run(input) {
            readFileSync(join(input.session.workdir!, forwarded(input)[0]!.path));
          },
          ...implement(),
        },
      ],
    ],
  });
  const shot = w.d.upload("shot.png", SHOT);
  w.d.send("the sidebar overlaps the stream, see the screenshot", { channel: "desktop" }, true, [shot]);
  await w.settle();

  const front = w.runtimes.domo.runs[0]!;
  expect(attached(front.input)).toEqual([{ id: shot.id, name: "shot.png", mime: "image/png", size: SHOT.length }]);
  expect(JSON.stringify(front.input.events[0]!.payload)).not.toContain(w.config.home);
  const [seen, refused, env, home, dispatched] = front.results;
  expect([env!.status, home!.status]).toEqual(["error", "error"]);
  expect(seen!.status).toBe("ok");
  const content = (seen as { output: { content: { type: string; mimeType?: string }[] } }).output.content;
  expect(content.some((c) => c.type === "image" && c.mimeType === "image/png")).toBe(true);
  expect(refused!.status).toBe("error");
  expect(dispatched!.status).toBe("ok");

  const kitchen = w.runtimes.coders.flatMap((c) => c.runs)[0]!;
  expect(forwarded(kitchen.input)[0]!.path).toBe(`.domo-attachments/${shot.id}/shot.png`);
  expect(kitchen.results.map((r) => r.status)).toEqual(["ok"]);
  const task = w.d.ctx.ledger.list({ includeClosed: true })[0]!;
  expect(task.status).toBe("completed");
  expect(readFileSync(join(w.config.workspacesDir, "agents", task.worker!, ".domo-attachments", ".gitignore"), "utf8")).toBe("*\n");
});

test("dispatching or appending with an id that isn't an upload fails the call", async () => {
  const dispatchWith = (callId: string, id: string) => ({ tool: "dispatch_task", callId, args: { title: "t", instruction: "i", attachments: [id] } });
  const w = await world({
    domo: [
      { calls: [dispatchWith("a", "0123456789abcdef"), dispatchWith("b", "../env"), dispatchWith("c", "../../domo/env")] },
      { calls: [{ tool: "dispatch_task", callId: "ok", args: { title: "t", instruction: "i" } }] },
      {
        calls: ["../env", "../../domo/env"].map((id, i) => ({
          tool: "append_task",
          callId: `ap${i}`,
          args: () => ({ taskId: w.d.ctx.ledger.list()[0]!.id, instruction: "more", attachments: [id] }),
        })),
      },
    ],
  });
  w.d.send("go");
  await w.settle();
  expect(w.runtimes.domo.runs[0]!.results.map((r) => r.status)).toEqual(["error", "error", "error"]);
  expect(w.d.ctx.ledger.list()).toEqual([]);
  w.d.send("just the task");
  await w.settle();
  w.d.send("and more");
  await w.settle();
  expect(w.runtimes.domo.runs[2]!.results.map((r) => r.status)).toEqual(["error", "error"]);
});

test("after a rollover the new epoch still knows the files of the messages it carries over", async () => {
  const say = (id: string) => ({ calls: [{ tool: "notify", callId: id, args: { body: "ok" } }] });
  const w = await world({ config: { rollover: { maxMessages: 3, idleMs: 12 * 3_600_000, carry: 10 } }, domo: [say("a"), say("b"), say("c")] });
  const shot = w.d.upload("shot.png", SHOT);
  w.d.send("this is broken", { channel: "desktop" }, true, [shot]);
  await w.settle();
  w.d.send("thanks");
  await w.settle();
  expect(w.d.canvas.current()).toBe("canvas:2");
  expect(await w.d.ctx.memory.read("notes/canvas-1.md")).toContain(shot.id);
  w.d.send("and the other screen?");
  await w.settle();
  const recent = (w.runtimes.domo.runs.at(-1)!.input.events[0]!.payload as { recent: { text: string; attachments?: Sent[] }[] }).recent;
  expect(recent.find((r) => r.text === "this is broken")!.attachments).toEqual([{ id: shot.id, name: "shot.png", mime: "image/png", size: SHOT.length }]);
});
