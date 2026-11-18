import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { protectHome } from "../src/app/kitchen.ts";
import { cleanup, implement, sh, verifyScript, world } from "./support.ts";

afterEach(cleanup);

const dispatch = { calls: [{ tool: "dispatch_task", callId: "d1", args: { repo: "app", title: "feature", instruction: "add feature.txt" } }] };

test("a verifier cannot call a failing commit verified; rejecting sends the failures back to the coder", async () => {
  const w = await world({
    domo: [dispatch],
    coders: [[implement("other.txt")]],
    verifier: [verifyScript("verified"), verifyScript("rejected", "v2")],
  });
  w.d.send("go");
  await w.settle();

  const [task] = w.d.ctx.ledger.list();
  const [, issued] = w.runtimes.verifier.runs[0]!.results;
  expect(issued).toMatchObject({ status: "error" });
  expect((issued as { error: string }).error).toContain("failed: has feature");
  expect(task!.status).toBe("verifying");

  // The verifier's next run (a nudge) rejects; the coder gets the failure.
  w.d.verifier.append({ source: "agent_message", dedupeKey: "again", thread: `verify:${task!.id}`, payload: { text: "again" }, trusted: true });
  await w.settle();
  const after = w.d.ctx.ledger.get(task!.id)!;
  expect(after.status).toBe("active");
  expect(after.receipt!.verdict).toBe("rejected");
  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  const rework = coder.read.events().find((e) => (e.payload as { type?: string }).type === "rework")!;
  expect((rework.payload as { failed: string[] }).failed[0]).toContain("has feature");
});

test("merge takes the verified commit into the base and removes the worktree; a moved branch or a dirty checkout refuses", async () => {
  const w = await world({ domo: [dispatch], coders: [[implement()]], verifier: [verifyScript()] });
  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("ready_to_merge");
  const repo = w.config.repos.app!.path;
  const wt = join(w.config.home, "worktrees", "app", task!.id.slice(5));

  writeFileSync(join(repo, "dirty.txt"), "x");
  await expect(w.d.act(task!.id, { action: "merge" })).rejects.toThrow("uncommitted changes");
  await sh(["rm", "dirty.txt"], repo);

  writeFileSync(join(wt, "late.txt"), "x");
  await sh(["git", "add", "-A"], wt);
  await sh(["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "late"], wt);
  await expect(w.d.act(task!.id, { action: "merge" })).rejects.toThrow("moved past the verified commit");
  await sh(["git", "reset", "-q", "--hard", "HEAD~1"], wt);

  await w.d.act(task!.id, { action: "merge" });
  expect(existsSync(join(repo, "feature.txt"))).toBe(true);
  expect(existsSync(wt)).toBe(false);
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("merged");
  expect(w.d.ctx.feed.open("receipt")).toEqual([]);
});

test("the kitchen cannot reach domo's own data, but works freely in its worktree", () => {
  const rule = protectHome("/Users/u/.domo");
  const ctx = { tainted: false, workdir: "/Users/u/.domo/worktrees/app/abcd1234" } as Parameters<typeof rule.match>[1];
  const m = (tool: string, args: object) => rule.match({ tool, args }, ctx);
  expect(m("bash", { command: "sqlite3 /Users/u/.domo/domo.db 'update deferred'" })).toBe("block");
  expect(m("read", { path: "../../../config.json" })).toBe("block");
  expect(m("write", { path: "/Users/u/.domo/memory/index.md", content: "x" })).toBe("block");
  expect(m("write", { path: "src/a.ts", content: "/Users/u/.domo is where domo lives" })).toBe("block");
  expect(m("read", { path: "src/a.ts" })).toBeNull();
  expect(m("bash", { command: "bun test /Users/u/.domo/worktrees/app/abcd1234/test" })).toBeNull();
});
