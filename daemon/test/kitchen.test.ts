import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codingTools } from "@aoa-dev/sdk/tools/coding";
import { CODEX_CODER_PROMPT, protectHome } from "../src/app/kitchen.ts";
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

test("merge takes the verified commit into the base and removes the worktree, keeping unrelated local edits; a moved branch refuses", async () => {
  const w = await world({ domo: [dispatch], coders: [[implement()]], verifier: [verifyScript()] });
  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("ready_to_merge");
  const repo = w.config.repos.app!.path;
  const wt = join(w.config.workspacesDir, "tasks", "app", task!.id.slice(5));

  writeFileSync(join(repo, "dirty.txt"), "x");

  writeFileSync(join(wt, "late.txt"), "x");
  await sh(["git", "add", "-A"], wt);
  await sh(["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "late"], wt);
  const receiptId = w.d.ctx.decisions.open({ kind: "receipt", taskId: task!.id })[0]!.data.id;
  await expect(w.d.decide(receiptId, { outcome: "approve" })).rejects.toThrow("moved past the verified commit");
  await sh(["git", "reset", "-q", "--hard", "HEAD~1"], wt);

  await w.d.decide(receiptId, { outcome: "approve" });
  expect(existsSync(join(repo, "feature.txt"))).toBe(true);
  expect(readFileSync(join(repo, "dirty.txt"), "utf8")).toBe("x");
  expect(existsSync(wt)).toBe(false);
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("merged");
  expect(w.d.ctx.decisions.open({ kind: "receipt" })).toEqual([]);
});

test("merge after the base moved on in a conflicting way sends the task back to its coder to rebase, changing nothing", async () => {
  const w = await world({ domo: [dispatch], coders: [[implement()]], verifier: [verifyScript()] });
  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("ready_to_merge");
  const repo = w.config.repos.app!.path;
  writeFileSync(join(repo, "feature.txt"), "someone else's\n");
  await sh(["git", "add", "-A"], repo);
  await sh(["git", "commit", "-qm", "upstream"], repo);
  const base = await sh(["git", "rev-parse", "main"], repo);

  const receiptId = w.d.ctx.decisions.open({ kind: "receipt", taskId: task!.id })[0]!.data.id;
  const r = await w.d.decide(receiptId, { outcome: "approve" });
  await w.settle();

  expect(r).toMatchObject({ status: "active" });
  expect(await sh(["git", "rev-parse", "main"], repo)).toBe(base);
  expect(await sh(["git", "status", "--porcelain"], repo)).toBe("");
  expect(w.d.ctx.decisions.open({ kind: "receipt" })).toEqual([]);
  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  const rework = coder.read.events().find((e) => (e.payload as { type?: string }).type === "rework")!;
  expect((rework.payload as { text: string }).text).toContain("rebase");
  expect(rework.trusted).toBe(task!.trusted);
});

test("the kitchen cannot reach any of domo's home or domo's own workspace, but works freely in its worktree", () => {
  const rule = protectHome("/Users/u/.domo", "/Users/u/.domo-workspaces");
  const ctx = { tainted: false, workdir: "/Users/u/.domo-workspaces/tasks/app/abcd1234" } as Parameters<typeof rule.match>[1];
  const m = (tool: string, args: object) => rule.match({ tool, args }, ctx);
  expect(m("bash", { command: "sqlite3 /Users/u/.domo/domo.db 'update deferred'" })).toBe("block");
  expect(m("write", { path: "/Users/u/.domo/memory/index.md", content: "x" })).toBe("block");
  expect(m("write", { path: "src/a.ts", content: "/Users/u/.domo is where domo lives" })).toBe("block");
  // No subpath of the home is open, the old worktree folders included.
  expect(m("read", { path: "/Users/u/.domo/worktrees/app/abcd1234/a.ts" })).toBe("block");
  expect(m("read", { path: "/Users/u/.domo/workspaces/tasks/app/abcd1234/a.ts" })).toBe("block");
  expect(m("read", { path: "../../../domo/notes.md" })).toBe("block");
  // Codex's worker home, where an API-key login keeps the key.
  expect(m("bash", { command: "cat /Users/u/.domo-workspaces/.codex-home/auth.json" })).toBe("block");
  expect(m("read", { path: "../../../.codex-home/auth.json" })).toBe("block");
  expect(m("read", { path: "src/a.ts" })).toBeNull();
  expect(m("bash", { command: "bun test /Users/u/.domo-workspaces/tasks/app/abcd1234/test" })).toBeNull();
  expect(m("read", { path: "/Users/u/.domo-workspaces/verify/app/abcd1234/a.ts" })).toBeNull();
});

test("a task sent back and verified again gets a fresh receipt card for the new commit", async () => {
  const w = await world({
    domo: [dispatch],
    coders: [[implement(), { calls: [{ tool: "write", callId: "w2", args: { path: "more.txt", content: "x" } }, { tool: "commit", callId: "c2", args: { message: "more" } }, { tool: "submit_for_review", callId: "s2", args: { summary: "more" } }] }]],
    verifier: [verifyScript(), verifyScript("verified", "v2")],
  });
  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  const first = task!.receipt!.commit;
  const receiptId = w.d.ctx.decisions.open({ kind: "receipt", taskId: task!.id })[0]!.data.id;
  await w.d.decide(receiptId, { outcome: "reply", text: "add more.txt" });
  await w.settle();

  const open = w.d.ctx.decisions.open({ kind: "receipt" });
  expect(open).toHaveLength(1);
  expect(open[0]!.data.evidence.kind).toBe("receipt");
  const commit = open[0]!.data.evidence.kind === "receipt" ? open[0]!.data.evidence.receipt.commit : "";
  expect(commit).not.toBe(first);
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("ready_to_merge");
});

test("an approval the verifier waits on does not cancel the verification", async () => {
  const w = await world({
    domo: [dispatch],
    coders: [[implement()]],
    verifier: [
      { calls: [{ tool: "run_checks", callId: "r" }, { tool: "check_command", callId: "x", args: { name: "lint", cmd: "true" } }] },
      { calls: [{ tool: "issue_receipt", callId: "i", args: { verdict: "verified", summary: "ok" } }] },
    ],
  });
  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("verifying");
  const card = w.d.ctx.decisions.open({ kind: "call" })[0]!;
  await w.d.decide(card.data.id, { outcome: "approve" });
  await w.settle();
  const after = w.d.ctx.ledger.get(task!.id)!;
  expect(after.status).toBe("ready_to_merge");
  expect(after.receipt!.checks.map((c) => c.name).sort()).toEqual(["has feature", "lint"]);
});

test("with a classifier, the coder's ordinary shell commands run without a card; without one they wait for the user", async () => {
  const script = { calls: [{ tool: "bash", callId: "b", args: { command: "bun --version" } }] };
  const judged = await world({ domo: [dispatch], coders: [[script]], classify: async () => "allow" });
  judged.d.send("go");
  await judged.settle();
  expect(judged.d.ctx.decisions.open({ kind: "call" })).toEqual([]);
  expect(judged.runtimes.coders[0]!.runs[0]!.results[0]).toMatchObject({ status: "ok" });

  const unjudged = await world({ domo: [dispatch], coders: [[script]] });
  unjudged.d.send("go");
  await unjudged.settle();
  expect(unjudged.d.ctx.decisions.open({ kind: "call" })).toHaveLength(1);
});

test("a repo without configured checks is verified once the verifier records a check of its own", async () => {
  const w = await world({
    repos: { app: { checks: [] } },
    domo: [dispatch],
    coders: [[implement()]],
    verifier: [
      {
        calls: [
          { tool: "run_checks", callId: "r" },
          { tool: "issue_receipt", callId: "i1", args: { verdict: "verified", summary: "merges" } },
          { tool: "check_command", callId: "x", args: { name: "has feature", cmd: "test -f feature.txt" } },
        ],
      },
      { calls: [{ tool: "issue_receipt", callId: "i2", args: { verdict: "verified", summary: "ok" } }] },
    ],
  });
  w.d.send("go");
  await w.settle();
  const refused = w.runtimes.verifier.runs[0]!.results[1]!;
  expect(refused.status).toBe("error");
  // The refusal points at the way out, not at rejecting a change that may be fine.
  expect(JSON.stringify(refused)).toContain("check_command");
  const card = w.d.ctx.decisions.open({ kind: "call" })[0]!;
  await w.d.decide(card.data.id, { outcome: "approve" });
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("ready_to_merge");
  expect(task!.receipt!.checks.map((c) => c.name)).toEqual(["has feature"]);
});

test("a hung check is killed with everything it started and fails with a timeout, so the verifier goes on", async () => {
  const w = await world({
    // `wait` holds the output pipe open through its child: only killing the whole group ends it.
    repos: { app: { checks: [{ name: "hang", cmd: "echo starting; sleep 30 & wait", timeoutMs: 300 }] } },
    domo: [dispatch],
    coders: [[implement()]],
    verifier: [verifyScript("rejected")],
  });
  const started = performance.now();
  w.d.send("go");
  await w.settle();
  expect(performance.now() - started).toBeLessThan(4000);
  const [task] = w.d.ctx.ledger.list();
  const [check] = task!.receipt!.checks;
  expect(check).toMatchObject({ name: "hang", passed: false });
  expect(check!.summary).toContain("timed out after 0.3 s");
  expect(check!.summary).toContain("starting");
});

test("the coder runs the repo's own checks without an approval card, and what they write is cleared from its worktree", async () => {
  const w = await world({
    repos: {
      app: {
        checks: [
          { name: "has feature", cmd: "test -f feature.txt" },
          { name: "report", cmd: "echo ok > report.log" },
          { name: "format", cmd: "echo formatted >> README.md" },
        ],
      },
    },
    domo: [dispatch],
    coders: [[{ calls: [{ tool: "write", callId: "w", args: { path: "feature.txt", content: "x\n" } }, { tool: "run_repo_checks", callId: "r" }] }]],
  });
  w.d.send("go");
  await w.settle();
  expect(w.d.ctx.decisions.open({ kind: "call" })).toEqual([]);
  const [, ran] = w.runtimes.coders[0]!.runs[0]!.results;
  expect(ran).toMatchObject({ status: "ok" });
  const output = (ran as { output: { checks: { name: string; passed: boolean }[]; removed: string[]; changed: string[] } }).output;
  expect(output.checks.map((c) => [c.name, c.passed])).toEqual([["has feature", true], ["report", true], ["format", true]]);
  expect(output.removed).toEqual(["report.log"]);
  // A tracked file a check rewrote stays as it is (it may hold the coder's own edits), named so the coder can decide.
  expect(output.changed).toEqual(["README.md"]);

  const [task] = w.d.ctx.ledger.list();
  const wt = join(w.config.workspacesDir, "tasks", "app", task!.id.slice(5));
  expect(existsSync(join(wt, "feature.txt"))).toBe(true);
  expect(existsSync(join(wt, "report.log"))).toBe(false);
  // Nothing recorded for a receipt: these are the coder's own runs.
  expect(w.d.ctx.ledger.get(task!.id)!.receipt).toBeNull();
});

test("the receipt lists the files the commit touches with their line counts, non-ASCII paths as they are", async () => {
  const w = await world({
    domo: [dispatch],
    coders: [
      [
        {
          calls: [
            { tool: "write", callId: "w1", args: { path: "feature.txt", content: "done\n" } },
            { tool: "write", callId: "w2", args: { path: "notes/résumé.md", content: "a\nb\n" } },
            { tool: "edit", callId: "e", args: { path: "README.md", edits: [{ oldText: "# repo", newText: "# app" }] } },
            { tool: "commit", callId: "c", args: { message: "feature" } },
            { tool: "submit_for_review", callId: "s", args: { summary: "feature" } },
          ],
        },
      ],
    ],
    verifier: [verifyScript()],
  });
  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("ready_to_merge");
  expect(task!.receipt!.diff).toEqual({
    changed: 3,
    added: 4,
    removed: 1,
    files: [
      { path: "README.md", added: 1, removed: 1 },
      { path: "feature.txt", added: 1, removed: 0 },
      { path: "notes/résumé.md", added: 2, removed: 0 },
    ],
  });
});

test("stopping domod kills a check in flight with everything it started", async () => {
  const pidDir = mkdtempSync(join(tmpdir(), "domo-pid-"));
  const pidFile = join(pidDir, "pid");
  const w = await world({
    repos: { app: { checks: [{ name: "hang", cmd: `echo $$ > ${pidFile}; sleep 30 & wait` }] } },
    domo: [dispatch],
    coders: [[implement()]],
    verifier: [verifyScript()],
    live: true,
  });
  w.d.start();
  w.d.send("go");
  while (!existsSync(pidFile) || readFileSync(pidFile, "utf8").trim() === "") await Bun.sleep(20);
  const pid = Number(readFileSync(pidFile, "utf8"));
  await w.d.stop();
  const alive = () => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 50 && alive(); i++) await Bun.sleep(20);
  expect(alive()).toBe(false);
  rmSync(pidDir, { recursive: true, force: true });
});

test("a check expected to fail that times out is not counted as a pass", async () => {
  const w = await world({
    domo: [dispatch],
    coders: [[implement()]],
    classify: async () => "allow",
    verifier: [
      {
        calls: [
          { tool: "run_checks", callId: "r" },
          { tool: "check_command", callId: "x", args: { name: "regression", cmd: "sleep 30", expect: "fail", timeoutMs: 100 } },
          { tool: "issue_receipt", callId: "i", args: { verdict: "verified", summary: "proved" } },
        ],
      },
    ],
  });
  w.d.send("go");
  await w.settle();
  const [, regression, issued] = w.runtimes.verifier.runs[0]!.results;
  expect(regression).toMatchObject({ status: "ok", output: { passed: false } });
  expect(issued).toMatchObject({ status: "error" });
  expect(w.d.ctx.ledger.list()[0]!.status).toBe("verifying");
});

test("run_repo_checks removes exactly the files the checks made, odd names included, and sees tracked files .gitignore matches", async () => {
  const w = await world({
    repos: { app: { checks: [{ name: "odd", cmd: "printf x > ' README.md'" }, { name: "regen", cmd: "echo '{}' > gen.json" }] } },
    domo: [dispatch],
    coders: [[{ calls: [{ tool: "write", callId: "w", args: { path: "README.md", content: "coder's edit\n" } }, { tool: "run_repo_checks", callId: "r" }] }]],
  });
  const repo = w.config.repos.app!.path;
  writeFileSync(join(repo, ".gitignore"), "gen.json\n");
  writeFileSync(join(repo, "gen.json"), "[]\n");
  await sh(["git", "add", "-f", ".gitignore", "gen.json"], repo);
  await sh(["git", "commit", "-qm", "tracked but ignored"], repo);
  w.d.send("go");
  await w.settle();
  const [, ran] = w.runtimes.coders[0]!.runs[0]!.results;
  expect(ran).toMatchObject({ status: "ok", output: { removed: [" README.md"], changed: ["gen.json"] } });
  const wt = join(w.config.workspacesDir, "tasks", "app", w.d.ctx.ledger.list()[0]!.id.slice(5));
  expect(readFileSync(join(wt, "README.md"), "utf8")).toBe("coder's edit\n");
  expect(existsSync(join(wt, " README.md"))).toBe(false);
});

test("the Codex coder's instructions name none of pi's coding tools, which Codex does not have", () => {
  for (const { name } of codingTools()) expect(CODEX_CODER_PROMPT).not.toMatch(new RegExp(`\\b${name} (tool|command)s?\\b|\\(${name}\\)|\\bbash\\b`));
});

test("the verifier reads the change and the base with git_diff and git_show, without a card or a receipt entry", async () => {
  const w = await world({
    domo: [dispatch],
    coders: [
      [
        {
          calls: [
            { tool: "write", callId: "w1", args: { path: "feature.txt", content: "done\n" } },
            { tool: "edit", callId: "e", args: { path: "README.md", edits: [{ oldText: "# repo", newText: "# app" }] } },
            { tool: "commit", callId: "c", args: { message: "feature" } },
            { tool: "submit_for_review", callId: "s", args: { summary: "feature" } },
          ],
        },
      ],
    ],
    verifier: [
      {
        calls: [
          { tool: "git_diff", callId: "d" },
          { tool: "git_diff", callId: "dp", args: { path: "README.md" } },
          { tool: "git_show", callId: "sb", args: { rev: "base", path: "README.md" } },
          { tool: "git_show", callId: "sc", args: { rev: "candidate", path: "README.md" } },
          { tool: "git_show", callId: "sn", args: { rev: "base", path: "feature.txt" } },
          { tool: "run_checks", callId: "r" },
          { tool: "issue_receipt", callId: "i", args: { verdict: "verified", summary: "ok" } },
        ],
      },
    ],
  });
  w.d.send("go");
  await w.settle();
  const [diff, onlyReadme, base, candidate, missing] = w.runtimes.verifier.runs[0]!.results as { status: string; output?: { text: string } }[];
  expect(diff!.status).toBe("ok");
  expect(diff!.output!.text).toContain("+done");
  expect(diff!.output!.text).toContain("+# app");
  expect(onlyReadme!.output!.text).toContain("+# app");
  expect(onlyReadme!.output!.text).not.toContain("feature.txt");
  expect(base!.output!.text).toBe("# repo\n");
  expect(candidate!.output!.text).toBe("# app\n");
  // A file the base does not have is an error, not an empty file.
  expect(missing!.status).toBe("error");

  expect(w.d.ctx.decisions.open({ kind: "call" })).toHaveLength(0);
  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("ready_to_merge");
  expect(task!.receipt!.checks.map((c) => c.name)).toEqual(["has feature"]);
});

test("git_diff and git_show refuse paths that leave the repo or read as options, and cut long output", async () => {
  const big = Array.from({ length: 20_000 }, (_, i) => `line ${i}`).join("\n");
  const bad = ["../secret", "/etc/passwd", "-p", "a/../../b", "~/x"];
  const w = await world({
    domo: [dispatch],
    coders: [
      [
        {
          calls: [
            { tool: "write", callId: "w1", args: { path: "feature.txt", content: "done\n" } },
            { tool: "write", callId: "w2", args: { path: "big.txt", content: big } },
            { tool: "commit", callId: "c", args: { message: "feature" } },
            { tool: "submit_for_review", callId: "s", args: { summary: "feature" } },
          ],
        },
      ],
    ],
    verifier: [
      {
        calls: [
          ...bad.map((path, n) => ({ tool: "git_diff", callId: `d${n}`, args: { path } })),
          ...bad.map((path, n) => ({ tool: "git_show", callId: `s${n}`, args: { rev: "candidate", path } })),
          { tool: "git_diff", callId: "big", args: { path: "big.txt" } },
          { tool: "git_show", callId: "bigshow", args: { rev: "candidate", path: "big.txt" } },
        ],
      },
    ],
  });
  w.d.send("go");
  await w.settle();
  const results = w.runtimes.verifier.runs[0]!.results as { status: string; output?: { text: string; truncated?: boolean } }[];
  expect(results).toHaveLength(bad.length * 2 + 2);
  for (const r of results.slice(0, bad.length * 2)) expect(r.status).toBe("error");
  for (const r of results.slice(bad.length * 2)) {
    expect(r.status).toBe("ok");
    expect(r.output!.truncated).toBe(true);
    expect(r.output!.text.length).toBeLessThan(big.length);
  }
  expect(w.d.ctx.decisions.open({ kind: "call" })).toHaveLength(0);
});

test("git_show and git_diff keep a backslash in a file name as it is, not as a directory separator", async () => {
  const w = await world({
    domo: [dispatch],
    coders: [
      [
        {
          calls: [
            { tool: "write", callId: "w1", args: { path: "a\\b.txt", content: "back\n" } },
            { tool: "write", callId: "w2", args: { path: "a/b.txt", content: "slash\n" } },
            { tool: "commit", callId: "c", args: { message: "feature" } },
            { tool: "submit_for_review", callId: "s", args: { summary: "feature" } },
          ],
        },
      ],
    ],
    verifier: [
      {
        calls: [
          { tool: "git_show", callId: "s", args: { rev: "candidate", path: "a\\b.txt" } },
          { tool: "git_diff", callId: "d", args: { path: "a\\b.txt" } },
        ],
      },
    ],
  });
  w.d.send("go");
  await w.settle();
  const [shown, diff] = w.runtimes.verifier.runs[0]!.results as { status: string; output?: { text: string } }[];
  expect(shown!.output!.text).toBe("back\n");
  expect(diff!.output!.text).toContain("+back");
  expect(diff!.output!.text).not.toContain("+slash");
});
