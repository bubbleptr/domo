import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, implement, verifyScript, world } from "./support.ts";

afterEach(cleanup);

const dispatch = { calls: [{ tool: "dispatch_task", callId: "d1", args: { repo: "app", title: "feature", instruction: "add feature.txt" } }] };
/** A tiny PNG's signature and header, enough to tell the copy from anything else. */
const PNG = "\\x89PNG\\r\\n\\x1a\\n0000IHDR";
const shoot = { name: "screenshot", cmd: `printf '${PNG}' > shot.png`, artifacts: ["shot.png"] };

test("a check's screenshot lands on the receipt and outlives the worktree", async () => {
  const w = await world({ repos: { app: { checks: [{ name: "has feature", cmd: "test -f feature.txt" }, shoot] } }, domo: [dispatch], coders: [[implement()]], verifier: [verifyScript()] });
  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  const [art] = task!.receipt!.artifacts;
  expect(task!.receipt!.verdict).toBe("verified");
  expect(art!.label).toBe("screenshot: shot.png");
  expect(art!.path.startsWith(join(w.config.home, "artifacts"))).toBe(true);
  expect(readFileSync(art!.path).subarray(1, 4).toString()).toBe("PNG");
  // Clients get the receipt checks as before, without the artifacts inside them.
  expect(Object.keys(task!.receipt!.checks[1]!).sort()).toEqual(["durationMs", "name", "passed", "summary"]);

  await w.d.act(task!.id, { action: "discard" });
  expect(existsSync(join(w.config.workspacesDir, "tasks", "app", task!.id.slice(5)))).toBe(false);
  expect(existsSync(art!.path)).toBe(true);
});

test("a declared screenshot that never appears fails its check, and the commit cannot be verified", async () => {
  const w = await world({
    repos: { app: { checks: [{ name: "screenshot", cmd: "true", artifacts: ["shot.png"] }] } },
    domo: [dispatch],
    coders: [[implement()]],
    verifier: [verifyScript()],
  });
  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  const checks = w.d.ctx.ledger.checks(task!.id, w.d.ctx.kv.get<string>(`candidate:${task!.id}`)!);
  expect(checks[0]).toMatchObject({ name: "screenshot", passed: false });
  expect(checks[0]!.summary).toContain("shot.png");
  expect(task!.status).toBe("verifying");
});

test("artifacts only come from inside the worktree, never from the model", async () => {
  const w = await world({
    repos: { app: { checks: [{ name: "leak", cmd: "true", artifacts: ["../../../../../src/app/README.md"] }, { name: "has feature", cmd: "test -f feature.txt" }] } },
    domo: [dispatch],
    coders: [[implement()]],
    verifier: [
      {
        calls: [
          { tool: "run_checks", callId: "r" },
          { tool: "check_command", callId: "x", args: { name: "abs", cmd: "true", artifacts: ["/etc/hosts"] } },
          { tool: "issue_receipt", callId: "i", args: { verdict: "rejected", summary: "no", artifacts: [{ label: "key", path: "/etc/hosts" }] } },
        ],
      },
    ],
    classify: async () => "allow",
  });
  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list({ includeClosed: true });
  const r = task!.receipt!;
  expect(r.artifacts).toEqual([]);
  expect(r.checks.find((c) => c.name === "leak")!.passed).toBe(false);
  expect(r.checks.find((c) => c.name === "leak")!.summary).toContain("outside the worktree");
  expect(r.checks.find((c) => c.name === "abs")!.passed).toBe(false);
});
