import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { dispatchId } from "../src/app/tasks.ts";
import { cleanup, implement, world } from "./support.ts";

afterEach(cleanup);

test("live daemon runs submit_for_review with artifacts end-to-end and discards in-flight tasks without removing persistent workspaces", async () => {
  let releaseHang = () => {};
  const gateHang = new Promise<void>((r) => (releaseHang = r));
  const w = await world({
    live: true,
    config: { coders: 2 },
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "Artifact task", instruction: "create report.txt" } }] },
      { calls: [{ tool: "notify", callId: "n1", args: { body: "Report done!" } }] },
      { calls: [{ tool: "dispatch_task", callId: "d2", args: { title: "Hanging task", instruction: "hang", worker: "coder-2" } }] },
    ],
    coders: [
      [implement("report.txt", "c1", { summary: "generated report.txt", artifacts: [{ path: "report.txt", label: "Report" }] })],
      [{ gate: gateHang, hang: true }],
    ],
  });

  w.d.start();
  try {
    w.d.send("create report");
    const deadline = Date.now() + 5_000;
    while (w.d.ctx.feed.recent().filter((i) => i.kind === "domo").length === 0) {
      if (Date.now() > deadline) throw new Error("timed out waiting for live domo reply");
      await Bun.sleep(10);
    }

    const domoReply = w.d.ctx.feed.recent().find((i) => i.kind === "domo")!;
    expect(domoReply.body).toBe("Report done!");
    expect(domoReply.artifacts).toEqual([expect.objectContaining({ label: "Report" })]);

    w.d.send("run second");
    const deadline2 = Date.now() + 5_000;
    while (w.d.ctx.ledger.list({ includeClosed: true }).length < 2) {
      if (Date.now() > deadline2) throw new Error("timed out waiting for second task");
      await Bun.sleep(10);
    }
    const domoSession = w.runtimes.domo.runs[0]!.input.session.id;
    const t2Id = dispatchId(domoSession, "d2");
    await w.runtimes.coders[1]!.started(1);

    const disc = (await w.d.discardTask(t2Id)) as { status: string; busy: boolean };
    expect(disc).toEqual({ status: "closed", busy: true });
    releaseHang();

    const deadlineClose = Date.now() + 5_000;
    while (w.d.ctx.ledger.get(t2Id)!.status !== "closed" || w.d.coders[1]!.read.runs().some((r) => r.endedAt === null)) {
      if (Date.now() > deadlineClose) throw new Error("timed out waiting for discard close");
      await Bun.sleep(10);
    }
    expect(existsSync(join(w.config.workspacesDir, "agents", "coder-2"))).toBe(true);
  } finally {
    await w.d.stop();
  }
});
