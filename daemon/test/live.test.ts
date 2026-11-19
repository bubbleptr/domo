import { afterEach, expect, test } from "bun:test";
import type { ServerEvent } from "../src/protocol.ts";
import { cleanup, implement, verifyScript, world } from "./support.ts";

afterEach(cleanup);

/** Resolves with the first event `pred` accepts. */
const first = (subscribe: (fn: (e: ServerEvent) => void) => () => void, pred: (e: ServerEvent) => boolean) =>
  new Promise<ServerEvent>((resolve) => {
    const stop = subscribe((e) => {
      if (pred(e)) {
        stop();
        resolve(e);
      }
    });
  });

test("with its loops running, domod takes a message to a receipt card on its own, and sync settles", async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const w = await world({
    live: true,
    domo: [{ calls: [{ tool: "dispatch_task", callId: "d1", args: { repo: "app", title: "feature", instruction: "add feature.txt" } }] }],
    coders: [[implement()], [{ gate: held }]],
    verifier: [verifyScript()],
  });
  w.d.start();
  try {
    const receipt = first(w.d.subscribe, (e) => e.type === "feed" && e.item.kind === "decision" && e.item.data?.evidence.kind === "receipt");
    w.d.send("add feature.txt to app");
    await receipt;
    const [task] = w.d.ctx.ledger.list();
    expect(task!.status).toBe("ready_to_merge");

    // A second task whose run is held: discarding it finds the run busy; sync stays quiet while it waits, then retries.
    w.d.ctx.coders[1]!.append({ source: "agent_message", dedupeKey: "x", thread: "task:00000000", payload: {}, trusted: true });
    w.d.ctx.ledger.insert({ id: "task:00000000", repo: "app", title: "held", origin: { channel: "desktop" }, worker: "coder-2", trusted: true, branch: "domo/00000000", status: "active" });
    await w.runtimes.coders[1]!.started(1);
    expect(((await w.d.discardTask("task:00000000")) as { busy: boolean }).busy).toBe(true);
    const before = w.d.syncPasses;
    await Bun.sleep(300);
    expect(w.d.syncPasses - before).toBeLessThan(5);

    release();
    // Bounded wait on the condition itself: the run ends on the worker loop, and the next sync retries the close.
    for (let i = 0; i < 200 && w.d.ctx.ledger.get("task:00000000")!.closePending; i++) await Bun.sleep(10);
    expect(w.d.ctx.ledger.get("task:00000000")!.closePending).toBe(false);
    expect(w.d.coders[1]!.read.sessions()[0]!.status).toBe("closed");
  } finally {
    release();
    await w.d.stop();
  }
}, 15_000);
