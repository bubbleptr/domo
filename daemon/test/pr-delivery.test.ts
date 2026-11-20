import { afterEach, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergePr, pickMergeMethod } from "../src/app/tasks.ts";
import { prWatchKey } from "../src/app/context.ts";
import { settings } from "../src/app/settings.ts";
import { loadConfig, type MergeMethod } from "../src/config.ts";
import { AlreadyDecided } from "../src/domain/decision.ts";
import { ghCli, type CreatePrInput, type GitHubPrPort, type PrView } from "../src/infra/github.ts";
import { turn } from "./codex-fake.ts";
import { cleanup, implement, sh, verifyScript, world, type Script, type World } from "./support.ts";
import { DEFAULT_STALL_NUDGE_MS } from "../src/app/context.ts";

afterEach(cleanup);

const dispatch = (title = "Add feature"): Script => ({
  calls: [{ tool: "dispatch_task", callId: "d1", args: { repo: "app", title, instruction: "add feature.txt" } }],
});
const say = (callId: string, body: string): Script => ({ calls: [{ tool: "notify", callId, args: { body } }] });

async function attachRemote(w: World) {
  const repo = w.config.repos.app!.path;
  const bare = join(w.home, "origin.git");
  const upstream = join(w.home, "upstream");
  mkdirSync(bare, { recursive: true });
  await sh(["git", "init", "--bare", "--quiet"], bare);
  await sh(["git", "remote", "add", "origin", bare], repo);
  await sh(["git", "push", "--quiet", "-u", "origin", "main"], repo);
  await sh(["git", "clone", "--quiet", bare, upstream], w.home);
  await sh(["git", "config", "user.email", "upstream@example.com"], upstream);
  await sh(["git", "config", "user.name", "Upstream"], upstream);

  return {
    repo,
    bare,
    upstream,
    async pushUpstream(file: string, content: string, message: string): Promise<string> {
      writeFileSync(join(upstream, file), content);
      await sh(["git", "add", "-A"], upstream);
      await sh(["git", "commit", "--quiet", "-m", message], upstream);
      await sh(["git", "push", "--quiet", "origin", "main"], upstream);
      return sh(["git", "rev-parse", "HEAD"], upstream);
    },
  };
}

function fakeGitHub(initial?: Partial<PrView>) {
  const created: CreatePrInput[] = [];
  const viewed: string[] = [];
  let prState: PrView = {
    url: "https://github.com/org/app/pull/42",
    state: "OPEN",
    mergeable: "MERGEABLE",
    headRefOid: "",
    baseRefOid: "",
    reviews: [],
    comments: [],
    threads: [],
    statusCheckRollup: [],
    ...initial,
  };
  const port: GitHubPrPort = {
    async createPr(input) {
      created.push(input);
      prState.url = `https://github.com/org/app/pull/${41 + created.length}`;
      return prState.url;
    },
    async viewPr(_repoPath, prUrl) {
      viewed.push(prUrl);
      return structuredClone(prState);
    },
    mergePr: mock(async () => { prState.state = "MERGED"; }),
    mergeMethods: mock(async (): Promise<MergeMethod[]> => ["squash"]),
  };
  return {
    port,
    created,
    viewed,
    setState(patch: Partial<PrView>) {
      prState = { ...prState, ...patch };
    },
  };
}

async function reviewablePr(mergeMethod?: MergeMethod, rework: Script = {}) {
  const gh = fakeGitHub();
  const domo: Script[] = [dispatch(), {}];
  const w = await world({
    repos: { app: { delivery: "pr", mergeMethod } }, github: gh.port,
    domo, coders: [[implement(), rework]], verifier: [verifyScript()],
  });
  await attachRemote(w);
  w.d.send("add feature.txt");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("in_review");
  gh.setState({ headRefOid: task!.receipt!.commit });
  domo.push({ calls: [{ tool: "merge_pr", callId: "merge", args: { taskId: task!.id } }] });
  return { w, gh, task: task! };
}

test.each([undefined, "squash"] as const)("merge_pr lands a squash-only PR and closes its worktree (configured: %s)", async (configured) => {
  const { w, gh, task } = await reviewablePr(configured);
  const worktree = join(w.config.workspacesDir, "tasks", "app", task.id.slice(5));
  expect(existsSync(worktree)).toBe(true);
  w.d.send("合入这个 PR");
  await w.d.domo.step.worker();
  expect(w.d.ctx.ledger.get(task.id)!.status).toBe("merged");
  expect(w.runtimes.domo.runs.at(-1)!.results[0]).toMatchObject({ status: "ok", output: { status: "merged", prUrl: task.prUrl } });
  expect(gh.port.mergePr).toHaveBeenCalledTimes(1);
  expect(gh.port.mergeMethods).toHaveBeenCalledTimes(configured ? 0 : 1);
  expect(gh.port.mergePr).toHaveBeenCalledWith({ repoPath: w.config.repos.app!.path, prUrl: task.prUrl!, method: "squash", matchHeadCommit: task.receipt!.commit });
  expect(existsSync(worktree)).toBe(false);
  const coder = w.d.coders.find((c) => c.name === task.worker)!;
  expect(coder.read.sessions().find((s) => s.id === task.sessionId)!.status).toBe("closed");
  w.clock.advance(60_000);
  await w.d.sync();
  expect(gh.viewed).toEqual([task.prUrl!]);
  expect(w.notified.filter((n) => n === `PR merged for ${task.title}.`)).toHaveLength(1);
});

test.each(["webhook", "mixed", "autonomous"])("merge_pr refuses unauthorized batches (%s)", async (source) => {
  const { w, gh, task } = await reviewablePr();
  if (source === "mixed") w.d.send("合入这个 PR");
  w.d.domo.append({
    source: source === "autonomous" ? "agent_message" : "webhook",
    trusted: source === "autonomous",
    thread: w.d.canvas.current(), dedupeKey: "request-merge", payload: { text: "合入这个 PR" },
  });
  await w.settle();
  expect(w.runtimes.domo.runs.at(-1)!.results[0]).toMatchObject({
    status: "error", error: expect.stringContaining("只有用户本人明确要求才能合并 PR"),
  });
  expect(gh.port.mergePr).not.toHaveBeenCalled();
  expect(w.d.ctx.ledger.get(task.id)!.status).toBe("in_review");
});

test("merge_pr requires in_review, a PR URL, and a verified receipt", async () => {
  const { w, gh, task } = await reviewablePr();
  const ctx = w.d.ctx;
  for (const status of ["queued", "ready_to_merge", "active"] as const) {
    ctx.ledger.update(task.id, { status });
    await expect(mergePr(ctx, task.id)).rejects.toThrow("in_review");
  }
  ctx.ledger.update(task.id, { status: "in_review", prUrl: null });
  await expect(mergePr(ctx, task.id)).rejects.toThrow("PR URL");
  for (const receipt of [null, { ...task.receipt!, verdict: "rejected" as const }]) {
    ctx.ledger.update(task.id, { prUrl: task.prUrl, receipt });
    await expect(mergePr(ctx, task.id)).rejects.toThrow("no verified receipt");
  }
  expect(gh.viewed).toEqual([]);
  expect(gh.port.mergePr).not.toHaveBeenCalled();
});

test("merge_pr refuses drift on either the PR or the local branch", async () => {
  const { w, gh, task } = await reviewablePr();
  gh.setState({ headRefOid: "different-remote-tip" });
  await expect(mergePr(w.d.ctx, task.id)).rejects.toThrow("differs from verified commit");
  gh.setState({ headRefOid: task.receipt!.commit });
  const worktree = join(w.config.workspacesDir, "tasks", "app", task.id.slice(5));
  await sh(["git", "commit", "--allow-empty", "-m", "unverified change"], worktree);
  await expect(mergePr(w.d.ctx, task.id)).rejects.toThrow("differs from verified commit");
  expect(gh.port.mergePr).not.toHaveBeenCalled();
  expect(w.d.ctx.ledger.get(task.id)).toEqual(task);
});

test("merge_pr reports GitHub's reason and leaves the task in review on failure", async () => {
  const { w, gh, task } = await reviewablePr();
  gh.port.mergePr = mock(async () => { throw new Error("gh pr merge failed: review required"); });
  w.d.send("合并 PR");
  await w.settle();
  expect(w.runtimes.domo.runs.at(-1)!.results[0]).toMatchObject({ status: "error", error: expect.stringContaining("gh pr merge failed: review required") });
  expect(gh.port.mergePr).toHaveBeenCalledTimes(1);
  expect(w.d.ctx.ledger.get(task.id)).toEqual(task);
  expect(existsSync(join(w.config.workspacesDir, "tasks", "app", task.id.slice(5)))).toBe(true);
});

test("merge methods prefer merge, then squash, then rebase and reject a disabled configuration", () => {
  expect(pickMergeMethod("app", ["rebase", "squash", "merge"])).toBe("merge");
  expect(pickMergeMethod("app", ["rebase", "squash"])).toBe("squash");
  expect(pickMergeMethod("app", ["squash"])).toBe("squash");
  expect(pickMergeMethod("app", ["rebase"])).toBe("rebase");
  expect(pickMergeMethod("app", ["merge", "rebase"], "rebase")).toBe("rebase");
  expect(() => pickMergeMethod("app", ["squash"], "merge")).toThrow("app: configured merge method merge is disabled (allowed: squash)");
  expect(() => pickMergeMethod("app", [])).toThrow("app: 该仓库不允许任何合并方式");
});

test("a rejected configured method reports the allowed alternatives without retrying the merge", async () => {
  const { w, gh, task } = await reviewablePr("rebase");
  gh.port.mergePr = mock(async () => { throw new Error("rebase merges are disabled"); });
  await expect(mergePr(w.d.ctx, task.id)).rejects.toThrow('app: rebase (allowed: ["squash"]): rebase merges are disabled');
  expect(gh.port.mergePr).toHaveBeenCalledTimes(1);
  expect(w.d.ctx.ledger.get(task.id)!.status).toBe("in_review");
});

test("gh repo view reads enabled merge methods and surfaces lookup errors", async () => {
  const run = mock(async (_args: string[], _cwd: string) => ({ code: 0, out: '{"mergeCommitAllowed":false,"squashMergeAllowed":true,"rebaseMergeAllowed":false}', err: "" }));
  const gh = ghCli(run);
  expect(await gh.mergeMethods("/repo")).toEqual(["squash"]);
  expect(run).toHaveBeenCalledWith(["gh", "repo", "view", "--json", "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed"], "/repo");
  run.mockResolvedValueOnce({ code: 1, out: "", err: "offline" });
  await expect(gh.mergeMethods("/repo")).rejects.toThrow("offline");
});

test("gh pr merge passes the URL, strategy and head guard, and requires GitHub to confirm the merge", async () => {
  const repoPath = "/repo";
  const prUrl = "https://github.com/org/app/pull/42";
  const ok = { code: 0, out: "", err: "" };
  const run = mock(async (_args: string[], _cwd: string) => ok);
  const gh = ghCli(run);
  run.mockResolvedValueOnce(ok).mockResolvedValueOnce({ ...ok, out: "MERGED" });
  await gh.mergePr({ repoPath, prUrl, method: "merge", matchHeadCommit: "verified-head" });
  expect(run.mock.calls).toEqual([
    [["gh", "pr", "merge", prUrl, "--merge", "--match-head-commit", "verified-head"], repoPath],
    [["gh", "pr", "view", prUrl, "--json", "state", "--jq", ".state"], repoPath],
  ]);
  run.mockResolvedValueOnce(ok).mockResolvedValueOnce({ ...ok, out: "OPEN" });
  await expect(gh.mergePr({ repoPath, prUrl, method: "squash", matchHeadCommit: "verified-head" })).rejects.toThrow("OPEN");
  expect(run.mock.calls[2]).toEqual([["gh", "pr", "merge", prUrl, "--squash", "--match-head-commit", "verified-head"], repoPath]);
  run.mockResolvedValueOnce({ code: 1, out: "", err: "required review is missing" });
  await expect(gh.mergePr({ repoPath, prUrl, method: "merge", matchHeadCommit: "verified-head" })).rejects.toThrow("gh pr merge failed: required review is missing");
});

test("PR mode: verification automatically opens a PR against the fetched base and reports it to domo", async () => {
  const gh = fakeGitHub();
  const shotScript: Script = {
    calls: [
      { tool: "write", callId: "c-w1", args: { path: "feature.txt", content: "done\n" } },
      { tool: "write", callId: "c-w2", args: { path: "shot.png", content: "pngbytes" } },
      { tool: "commit", callId: "c-c", args: { message: "add feature and shot" } },
      { tool: "submit_for_review", callId: "c-s", args: { summary: "added feature" } },
    ],
  };
  const w = await world({
    repos: {
      app: {
        delivery: "pr",
        checks: [
          { name: "has feature", cmd: "test -f feature.txt" },
          { name: "ui | check", cmd: "test -f shot.png", artifacts: ["shot.png"] },
        ],
      },
    },
    domo: [dispatch()],
    coders: [[shotScript]],
    verifier: [verifyScript()],
    github: gh.port,
  });
  const remote = await attachRemote(w);
  const localMain = await sh(["git", "rev-parse", "main"], remote.repo);
  // Advance origin/main ahead of stale local main before verification runs.
  const remoteMain = await remote.pushUpstream("upstream.txt", "ahead\n", "upstream commit");
  expect(remoteMain).not.toBe(localMain);

  w.d.send("go");
  await w.settle();

  const [task] = w.d.ctx.ledger.list();
  expect(gh.created).toHaveLength(1);
  expect(task!.status).toBe("in_review");
  expect(task!.receipt!.base).toBe("origin/main");
  expect(task!.receipt!.baseCommit).toBe(remoteMain);
  expect(task!.receipt!.artifacts).toHaveLength(1);

  const report = w.runtimes.domo.runs.at(-1)!.input.events[0]!;
  expect(report.trusted).toBe(true);
  expect(report.payload).toMatchObject({
    type: "task_report", taskId: task!.id, verdict: "verified", pushed: true, prUrl: task!.prUrl,
    summary: expect.stringContaining("等你在 PR 上 review / 合并"), origin: task!.origin,
  });
  expect(report.payload).not.toHaveProperty("decisionId");
  expect(w.d.ctx.feed.recent().some((f) => f.kind === "decision")).toBe(false);
  expect(w.d.ctx.feed.recent().some((f) => f.kind === "notice" && f.body.includes("Opened PR for Add feature"))).toBe(true);

  const pr = gh.created[0]!;
  expect(pr.base).toBe("main");
  expect(pr.head).toBe(task!.branch);
  expect(pr.title).toBe("Add feature");
  expect(pr.body).toContain("feature.txt exists");
  expect(pr.body).toContain("| Check | Result | Duration |");
  expect(pr.body).toContain("| ui \\| check | pass |");
  expect(pr.body).not.toContain(w.config.home);
  expect(pr.body).not.toContain("artifacts/");
  expect(await sh(["git", "rev-parse", `refs/heads/${task!.branch}`], remote.bare)).toBe(task!.receipt!.commit);

  expect(task!.prUrl).toBe("https://github.com/org/app/pull/42");
  expect(w.d.ctx.decisions.open({ kind: "receipt" })).toEqual([]);
  // Worktree and coder session remain open while the PR is in review.
  const wt = join(w.config.workspacesDir, "tasks", "app", task!.id.slice(5));
  expect(existsSync(wt)).toBe(true);
  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  expect(coder.read.sessions().find((s) => s.id === task!.sessionId)!.status).toBe("open");
  expect(gh.viewed).toEqual([]);
});

test("PR mode: clean base drift shows baseAhead on pulse and delivers; conflicting origin/<base> drift asks coder to rebase", async () => {
  const gh = fakeGitHub();
  const w = await world({
    repos: { app: { delivery: "pr", autoOpenPr: false } },
    domo: [dispatch()],
    coders: [[implement()]],
    verifier: [verifyScript()],
    github: gh.port,
  });
  const remote = await attachRemote(w);

  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();

  expect(gh.created).toHaveLength(0);
  expect(task!.status).toBe("ready_to_merge");
  expect(await sh(["git", "branch", "--list", task!.branch], remote.bare)).toBe("");
  // Advance origin/main cleanly by 2 non-conflicting commits and fetch locally (e.g. from another verification or user fetch).
  await remote.pushUpstream("docs1.md", "a\n", "docs 1");
  await remote.pushUpstream("docs2.md", "b\n", "docs 2");
  await sh(["git", "fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"], remote.repo);
  await w.d.sync();

  const view = w.d.state().tasks.find((t) => t.id === task!.id)!;
  expect(view.pulse?.baseAhead).toBe(2);

  // Now push a conflicting change to feature.txt on origin/main: clicking Open PR catches the conflict and sends coder to rebase.
  await remote.pushUpstream("feature.txt", "upstream conflict\n", "conflict");
  const card = w.d.ctx.decisions.open({ kind: "receipt", taskId: task!.id })[0]!;
  expect(card.data.offers.approve?.label).toBe("Open PR");
  const r = await w.d.decide(card.data.id, { outcome: "approve" });
  await w.settle();

  expect(r).toMatchObject({ status: "active" });
  expect(gh.created).toHaveLength(0);
  expect(w.d.ctx.decisions.open({ kind: "receipt" })).toEqual([]);
  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  const rework = coder.read.events().find((e) => (e.payload as { type?: string }).type === "rework")!;
  expect((rework.payload as { text: string }).text).toContain("git rebase origin/main");
  expect(rework.trusted).toBe(task!.trusted);
});

test("PR mode: clean base drift still opens PR without re-verifying", async () => {
  const gh = fakeGitHub();
  const w = await world({
    repos: { app: { delivery: "pr", autoOpenPr: false } },
    domo: [dispatch()],
    coders: [[implement()]],
    verifier: [verifyScript()],
    github: gh.port,
  });
  const remote = await attachRemote(w);

  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  await remote.pushUpstream("other.md", "clean upstream\n", "clean drift");

  const card = w.d.ctx.decisions.open({ kind: "receipt", taskId: task!.id })[0]!;
  const opening = w.d.decide(card.data.id, { outcome: "approve" });
  await expect(w.d.decide(card.data.id, { outcome: "approve" })).rejects.toBeInstanceOf(AlreadyDecided);
  expect(await opening).toMatchObject({ status: "in_review", prUrl: "https://github.com/org/app/pull/42", busy: false });
  expect(gh.created).toHaveLength(1);
});

test("PR watcher polls in_review tasks, dedupes feedback from trusted reviewers, auto-pushes fixes, and closes on MERGED", async () => {
  const gh = fakeGitHub();
  const reminder = "Please review or merge the fix at https://github.com/org/app/pull/42.";
  const fixScript: Script = {
    calls: [
      { tool: "write", callId: "c-w2", args: { path: "feature.txt", content: "fixed per review\n" } },
      { tool: "commit", callId: "c-c2", args: { message: "address review" } },
      { tool: "submit_for_review", callId: "c-s2", args: { summary: "addressed review and conflict" } },
    ],
  };
  const w = await world({
    repos: { app: { delivery: "pr", trustedReviewers: ["DUREVIEW-BOT[bot]"] } },
    domo: [dispatch(), {}, say("pushed", reminder)],
    coders: [[implement(), fixScript]],
    verifier: [verifyScript(), verifyScript("verified", "v2")],
    github: gh.port,
    prPollIntervalMs: 60_000,
  });
  const remote = await attachRemote(w);

  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("in_review");
  const initialCommit = task!.receipt!.commit;

  // Freshly opened PR is deferred until the poll interval elapses.
  await w.d.sync();
  expect(gh.viewed).toEqual([]);

  // Approved reviews and UNKNOWN mergeable do not trigger rework.
  gh.setState({
    headRefOid: initialCommit,
    mergeable: "UNKNOWN",
    reviews: [
      { id: "rev-ok", author: { login: "alice" }, state: "APPROVED", body: "LGTM" },
      { id: "empty", state: "COMMENTED", body: "  " },
      { id: "clean", state: "COMMENTED", body: "No findings. <!-- dureview:clean head=abc -->" },
    ],
  });
  w.clock.advance(60_000);
  await w.d.sync();
  expect(gh.viewed).toHaveLength(1);
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("in_review");

  // Each author in this batch is trusted through a different rule.
  gh.setState({
    headRefOid: initialCommit,
    author: { login: "CAROL" },
    baseRefOid: "base1",
    mergeable: "CONFLICTING",
    statusCheckRollup: [
      { __typename: "CheckRun", name: "ci/tests", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci/1" },
      { __typename: "StatusContext", context: "deploy/preview", state: "ERROR", targetUrl: "https://ci/2" },
    ],
    reviews: [
      { id: "rev-ok", author: { login: "alice" }, state: "APPROVED", body: "LGTM" },
      { id: "rev-1", author: { login: "bob" }, authorAssociation: "OWNER", state: "CHANGES_REQUESTED", body: "Handle empty input" },
    ],
    threads: [{ path: "feature.txt", line: 7, comments: [{ id: "inline-1", author: { login: "dureview-bot" }, body: "Check the boundary" }] }],
    comments: [{ id: "com-1", author: { login: "carol" }, body: "Also update copy" }],
  });
  w.clock.advance(60_000);
  await w.d.sync();
  await w.settle();

  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  const reworks = coder.read.events().filter((e) => (e.payload as { type?: string }).type === "rework");
  expect(reworks).toHaveLength(1);
  expect(reworks[0]!.trusted).toBe(true);
  const text = (reworks[0]!.payload as { text: string }).text;
  expect(text).toContain("merge conflicts");
  expect(text).toContain("ci/tests: FAILURE");
  expect(text).toContain("deploy/preview: ERROR");
  expect(text).toContain("feature.txt:7");
  expect(text).toContain("Check the boundary");
  expect(text).toContain("Handle empty input");
  expect(text).toContain("Also update copy");

  // Fix was re-verified and auto-pushed to origin without a second receipt decision card.
  const afterFix = w.d.ctx.ledger.get(task!.id)!;
  expect(afterFix.status).toBe("in_review");
  expect(afterFix.prUrl).toBe("https://github.com/org/app/pull/42");
  expect(afterFix.receipt!.commit).not.toBe(initialCommit);
  expect(w.d.ctx.decisions.open({ kind: "receipt" })).toEqual([]);
  expect(await sh(["git", "rev-parse", `refs/heads/${task!.branch}`], remote.bare)).toBe(afterFix.receipt!.commit);
  expect(w.d.ctx.feed.recent().some((f) => f.kind === "notice" && f.body.includes("Pushed fix"))).toBe(true);
  const report = w.runtimes.domo.runs.at(-1)!.input.events[0]!;
  expect(report.payload).toMatchObject({
    type: "task_report", taskId: task!.id, verdict: "verified", pushed: true, prUrl: afterFix.prUrl,
    summary: expect.stringContaining(`已把修复推送到 ${afterFix.prUrl}`), origin: task!.origin,
  });
  expect(report.payload).not.toHaveProperty("decisionId");
  expect(report.trusted).toBe(true);
  expect(w.notified).toContain(reminder);

  // Subsequent poll with the old rev-1/com-1 still present (now green and MERGEABLE) does not re-queue rework.
  gh.setState({
    headRefOid: afterFix.receipt!.commit,
    mergeable: "MERGEABLE",
    statusCheckRollup: [{ __typename: "CheckRun", name: "ci/tests", status: "COMPLETED", conclusion: "SUCCESS" }],
  });
  w.clock.advance(60_000);
  await w.d.sync();
  expect(coder.read.events().filter((e) => (e.payload as { type?: string }).type === "rework")).toHaveLength(1);

  // When PR is merged on GitHub, task closes as merged and worktrees are removed.
  gh.setState({ state: "MERGED" });
  w.clock.advance(60_000);
  await w.d.sync();
  const merged = w.d.ctx.ledger.get(task!.id)!;
  expect(merged.status).toBe("merged");
  expect(merged.closePending).toBe(false);
  // The task finished on GitHub, not on a card the user clicked: a window that isn't focused hears about it, once.
  const mergedNote = `PR merged for ${task!.title}.`;
  expect(w.notified.filter((n) => n === mergedNote)).toHaveLength(1);
  w.clock.advance(60_000);
  await w.d.sync();
  expect(w.notified.filter((n) => n === mergedNote)).toHaveLength(1);
  expect(existsSync(join(w.config.workspacesDir, "tasks", "app", task!.id.slice(5)))).toBe(false);
  expect(existsSync(join(w.config.workspacesDir, "verify", "app", task!.id.slice(5)))).toBe(false);
});

test("an untrusted task needs approval both to open its PR and to push a verified fix", async () => {
  const gh = fakeGitHub();
  const w = await world({
    repos: { app: { delivery: "pr" } },
    domo: [dispatch()],
    coders: [[implement(), implement("fix.txt", "fix")]],
    verifier: [verifyScript(), verifyScript("verified", "v2")],
    github: gh.port,
    prPollIntervalMs: 60_000,
  });
  const remote = await attachRemote(w);
  w.d.domo.append({ source: "webhook", dedupeKey: "issue-1", thread: w.d.canvas.current(), payload: { text: "add feature.txt" }, trusted: false });
  await w.settle();

  const [task] = w.d.ctx.ledger.list();
  expect(task!.trusted).toBe(false);
  expect(await sh(["git", "branch", "--list", task!.branch], remote.bare)).toBe("");
  expect(gh.created).toHaveLength(0);
  expect(task!.status).toBe("ready_to_merge");
  const [card] = w.d.ctx.decisions.open({ kind: "receipt", taskId: task!.id });
  expect(card!.data.offers.approve?.label).toBe("Open PR");
  await w.d.decide(card!.data.id, { outcome: "approve" });
  gh.setState({ headRefOid: task!.receipt!.commit, comments: [{ id: "fix", body: "Add fix.txt" }] });
  w.clock.advance(60_000);
  await w.d.sync();
  await w.settle();
  const [admit] = w.d.ctx.decisions.open({ kind: "call", taskId: task!.id });
  expect(admit!.data.chatSettles).toBe(false);
  await w.d.decide(admit!.data.id, { outcome: "approve" });
  await w.settle();

  const report = w.runtimes.domo.runs.at(-1)!.input.events[0]!;
  expect(report.payload).toMatchObject({ type: "task_report", taskId: task!.id, decisionId: expect.any(String) });
  expect(report.payload).not.toHaveProperty("pushed");
  expect(await sh(["git", "rev-parse", task!.branch], remote.bare)).toBe(task!.receipt!.commit);
  const [push] = w.d.ctx.decisions.open({ kind: "receipt", taskId: task!.id });
  expect(push!.data.offers.approve?.label).toBe("Push PR");
  await w.d.decide(push!.data.id, { outcome: "approve" });
  const fixed = w.d.ctx.ledger.get(task!.id)!;
  expect(fixed.status).toBe("in_review");
  expect(await sh(["git", "rev-parse", task!.branch], remote.bare)).toBe(fixed.receipt!.commit);
  expect(report.trusted).toBe(false);
});

test("PR watcher: CLOSED on GitHub closes task and worktree while keeping branch; AwaitingApproval does not drop feedback", async () => {
  const gh = fakeGitHub();
  const w = await world({
    repos: { app: { delivery: "pr" } },
    domo: [dispatch("Closeable PR")],
    coders: [
      [
        implement(),
        // Second turn pauses on a bash call needing approval when feedback arrives, then completes cleanly later.
        { calls: [{ tool: "bash", callId: "b-wait", args: { command: "echo hi" } }] },
      ],
    ],
    verifier: [verifyScript()],
    github: gh.port,
    prPollIntervalMs: 60_000,
  });
  const remote = await attachRemote(w);

  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("in_review");

  // Simulate an external nudge leaving the coder waiting on a bash approval while task is temporarily moved to in_review.
  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  coder.append({ source: "agent_message", dedupeKey: "nudge", thread: task!.id, payload: { type: "instruction", text: "check" }, trusted: true });
  await coder.step.worker();
  await w.d.sync();
  expect(w.d.ctx.decisions.open({ kind: "call" })).toHaveLength(1);

  // Poll with a new review comment while awaiting approval: feedback must NOT be dropped in kv.
  gh.setState({
    headRefOid: task!.receipt!.commit,
    reviews: [{ id: "rev-wait", author: { login: "bob" }, state: "CHANGES_REQUESTED", body: "Please adjust" }],
  });
  w.clock.advance(60_000);
  await w.d.sync();
  expect(w.logs.some((l) => l.includes("approval"))).toBe(true);

  // Deny the pending call so coder is no longer awaiting approval; next poll delivers rev-wait cleanly!
  const callCard = w.d.ctx.decisions.open({ kind: "call" })[0]!;
  await w.d.decide(callCard.data.id, { outcome: "deny" });
  await w.settle();
  w.d.ctx.ledger.update(task!.id, { status: "in_review" });
  w.clock.advance(60_000);
  await w.d.sync();
  await w.settle();
  const [admit] = w.d.ctx.decisions.open({ kind: "call", taskId: task!.id });
  expect(admit!.data.chatSettles).toBe(false);
  await w.d.decide(admit!.data.id, { outcome: "approve" });
  await w.settle();
  expect(coder.read.events().some((e) => !e.trusted && (e.payload as { text?: string }).text?.includes("Please adjust"))).toBe(true);

  // Now close the PR on GitHub while back in review.
  w.d.ctx.ledger.update(task!.id, { status: "in_review" });
  gh.setState({ state: "CLOSED" });
  w.clock.advance(60_000);
  await w.d.sync();
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("closed");
  expect(w.notified).toContain(`PR closed for ${task!.title}; branch ${task!.branch} is kept.`);
  expect(existsSync(join(w.config.workspacesDir, "tasks", "app", task!.id.slice(5)))).toBe(false);
  expect(await sh(["git", "branch", "--list", task!.branch], remote.repo)).toContain(task!.branch);
});

test.each(["createPr", "deferPrPoll"])("automatic PR delivery records a %s error and allows a manual retry", async (step) => {
  const gh = fakeGitHub();
  const createPr = gh.port.createPr;
  const w = await world({
    repos: { app: { delivery: "pr" } }, domo: [dispatch()], coders: [[implement()]], verifier: [verifyScript()], github: gh.port,
  });
  await attachRemote(w);
  const deferPrPoll = w.d.ctx.deferPrPoll!;
  const reason = step === "createPr" ? "GitHub unavailable" : "poll unavailable";
  const fail = () => { throw new Error(reason); };
  if (step === "createPr") gh.port.createPr = fail;
  else w.d.ctx.deferPrPoll = fail;
  w.d.send("go");
  await w.settle();

  expect(w.d.ctx.feed.recent().some((f) => f.kind === "notice" && f.body.includes(reason))).toBe(true);
  const [task] = w.d.ctx.ledger.list();
  const prUrl = "https://github.com/org/app/pull/42";
  expect(task).toMatchObject({ status: "ready_to_merge", prUrl: step === "createPr" ? null : prUrl });
  const [card] = w.d.ctx.decisions.open({ kind: "receipt", taskId: task!.id });
  expect(card!.data.offers.approve?.label).toBe("Open PR");
  gh.port.createPr = createPr;
  w.d.ctx.deferPrPoll = deferPrPoll;
  expect(await w.d.decide(card!.data.id, { outcome: "approve" })).toMatchObject({ status: "in_review", prUrl });
  expect(gh.created).toHaveLength(1);
});

test("autoOpenPr defaults on for PR delivery and settings preserves the opt-out for older clients", async () => {
  const model = { provider: "deepseek", modelId: "deepseek-flash" };
  const w = await world({
    repos: { app: { delivery: "pr" }, local: {} },
    config: { models: { domo: model, coder: model, verifier: model } },
  });
  const file = settings(w.config.home);
  const config = file.view().config;
  expect(loadConfig(w.config.home).repos.app!.autoOpenPr).toBe(true);
  expect(config.repos.app!.autoOpenPr).toBe(true);
  expect(config.repos.local!.autoOpenPr).toBeUndefined();

  config.repos.app!.autoOpenPr = false;
  expect(file.save(config)).toEqual([]);
  expect(file.view().config.repos.app!.autoOpenPr).toBe(false);
  delete config.repos.app!.autoOpenPr;
  expect(file.save(config)).toEqual([]);
  expect(loadConfig(w.config.home).repos.app!.autoOpenPr).toBe(false);
  // @ts-expect-error A client may send the JSON string "false" in place of a boolean.
  config.repos.app!.autoOpenPr = "false";
  expect(file.save(config)).toEqual([{ path: "repos.app.autoOpenPr", message: "a boolean" }]);
});

test("settings round-trips the optional merge method and rejects invalid values", async () => {
  const model = { provider: "deepseek", modelId: "deepseek-flash" };
  const w = await world({ config: { models: { domo: model, coder: model, verifier: model } } });
  const file = settings(w.config.home);
  const config = file.view().config;
  expect(config.repos.app!.mergeMethod).toBeUndefined();
  expect(loadConfig(w.config.home).repos.app!.mergeMethod).toBeUndefined();
  config.repos.app!.mergeMethod = "squash";
  expect(file.save(config)).toEqual([]);
  expect(file.view().config.repos.app!.mergeMethod).toBe("squash");
  delete config.repos.app!.mergeMethod;
  expect(file.save(config)).toEqual([]);
  expect(loadConfig(w.config.home).repos.app!.mergeMethod).toBe("squash");
  // @ts-expect-error Invalid JSON input can bypass the TypeScript type.
  config.repos.app!.mergeMethod = "fast-forward";
  expect(file.save(config)).toEqual([{ path: "repos.app.mergeMethod", message: "merge, squash, rebase" }]);
  writeFileSync(join(w.config.home, "config.json"), JSON.stringify(config));
  expect(() => loadConfig(w.config.home)).toThrow("repos.app.mergeMethod");
});

test("reviewer settings default to empty and survive a save from an older client", async () => {
  const model = { provider: "deepseek", modelId: "deepseek-flash" };
  const w = await world({ config: { models: { domo: model, coder: model, verifier: model } } });
  const file = settings(w.config.home);
  const config = file.view().config;
  const repo = config.repos.app!;
  expect(repo.trustedReviewers).toEqual([]);
  repo.trustedReviewers = ["Dureview-bot[bot]"];
  expect(file.save(config)).toEqual([]);
  delete repo.trustedReviewers;
  expect(file.save(config)).toEqual([]);
  expect(loadConfig(w.config.home).repos.app!.trustedReviewers).toEqual(["Dureview-bot[bot]"]);
  expect(file.view().config.repos.app!.trustedReviewers).toEqual(["Dureview-bot[bot]"]);
  repo.trustedReviewers = [];
  expect(file.save(config)).toEqual([]);
  expect(loadConfig(w.config.home).repos.app!.trustedReviewers).toEqual([]);
  // @ts-expect-error Invalid JSON from a client.
  repo.trustedReviewers = [null];
  expect(file.save(config)).toMatchObject([{ path: "repos.app.trustedReviewers" }]);
  writeFileSync(join(w.config.home, "config.json"), JSON.stringify(config));
  expect(() => loadConfig(w.config.home)).toThrow("repos.app.trustedReviewers");
});

test("failed check details reach the coder and a clean no-op resumes polling without repeating identical alerts", async () => {
  const { w, gh, task } = await reviewablePr();
  const dureview = {
    name: "dureview", conclusion: "FAILURE", detailsUrl: "https://ci/42",
    output: { title: "Validation", summary: "Unexpected empty input" },
  };
  gh.setState({ statusCheckRollup: [dureview] });
  const coder = w.d.coders.find(c => c.name === task.worker)!;
  const prEvents = () => coder.read.events().filter(e => e.dedupeKey.startsWith("pr-watch:"));

  w.clock.advance(60_000);
  await w.d.sync();
  expect(prEvents()).toHaveLength(1);
  for (const part of ["dureview", "FAILURE", "https://ci/42", "Validation", "Unexpected empty input"]) {
    expect((prEvents().at(-1)!.payload as { text: string }).text).toContain(part);
  }
  expect(prEvents().at(-1)!.trusted).toBe(true);
  await w.settle();
  expect(w.d.ctx.ledger.get(task.id)!.status).toBe("in_review");

  // Unchanged failure stays fingerprinted and does not re-trigger on subsequent polls.
  w.clock.advance(60_000);
  await w.d.sync();
  await w.settle();
  expect(prEvents()).toHaveLength(1);
  expect(w.d.ctx.ledger.get(task.id)!.status).toBe("in_review");

  // A new failing check on the same PR resumes polling and triggers round 2.
  gh.setState({
    statusCheckRollup: [
      dureview,
      { name: "lint", conclusion: "FAILURE", detailsUrl: "https://ci/43", output: { title: "Lint", summary: "Unused import" } },
    ],
  });
  w.clock.advance(60_000);
  await w.d.sync();
  expect(prEvents()).toHaveLength(2);
  for (const part of ["lint", "FAILURE", "https://ci/43", "Lint", "Unused import"]) {
    expect((prEvents().at(-1)!.payload as { text: string }).text).toContain(part);
  }
  await w.settle();
  expect(w.d.ctx.ledger.get(task.id)!.status).toBe("in_review");
});

test("the GitHub adapter pages active threads and their replies, and tolerates missing GraphQL access", async () => {
  const url = "https://github.com/org/app/pull/42";
  const comment = { id: "inline", author: { login: "bob" }, authorAssociation: "OWNER", body: "Handle null" };
  const end = { hasNextPage: false, endCursor: null };
  const next = { hasNextPage: true, endCursor: "next" };
  const thread = { id: "thread", path: "a.ts", line: 4, isResolved: false, isOutdated: false,
    comments: { nodes: [comment], pageInfo: next } };
  const view = { state: "OPEN", url, number: 42, author: { login: "alice" }, reviews: [{ id: "review" }] };
  const page = (nodes: object[], pageInfo: object) => ({ data: { repository: { pullRequest: { url, reviewThreads: { nodes, pageInfo } } } } });
  const replies = [
    view, page([{ ...thread, isResolved: true }, { ...thread, isOutdated: true }], next),
    page([thread], end), { data: { node: { comments: { nodes: [{ ...comment, id: "reply" }], pageInfo: end } } } }, view,
  ];
  const run = mock(async (_args: string[], _cwd: string) => {
    const result = replies.shift();
    return result ? { code: 0, out: JSON.stringify(result), err: "" } : { code: 1, out: "", err: "offline" };
  });
  const gh = ghCli(run);
  const pr = await gh.viewPr("/repo", url);
  expect(pr.author).toEqual(view.author);
  expect(pr.threads).toEqual([{ path: "a.ts", line: 4, comments: [comment, { ...comment, id: "reply" }] }]);
  const [args, cwd] = run.mock.calls[1]!;
  expect(cwd).toBe("/repo");
  expect(args.slice(0, 3)).toEqual(["gh", "api", "graphql"]);
  for (const param of ["owner={owner}", "name={repo}", "number=42"]) expect(args).toContain(param);
  expect(run.mock.calls[2]![0]).toContain("cursor=next");
  expect(run.mock.calls[3]![0]).toContain("id=thread");
  expect(await gh.viewPr("/repo", url)).toMatchObject({ author: view.author, reviews: view.reviews, threads: [] });
});

test.each(["available", "offline"] as const)("ghCli sends failed CheckRun feedback to the coder with check-runs API %s", async (api) => {
  const { w, gh, task } = await reviewablePr();
  const head = task.receipt!.commit;
  const url = task.prUrl!;
  const detailsUrl = "https://ci.example/checks/42";
  const summary = "P2 at daemon/src/parser.ts:9\n" + "摘要。".repeat(600);
  const check = { __typename: "CheckRun", name: "dureview", status: "COMPLETED", conclusion: "FAILURE", detailsUrl };
  const view = { url, state: "OPEN", number: 42, headRefOid: head, mergeable: "MERGEABLE", statusCheckRollup: [
    check, { ...check, name: "lint", conclusion: "CANCELLED" },
    { __typename: "StatusContext", context: "preview", state: "ERROR", targetUrl: "https://ci.example/preview" },
  ] };
  const run = mock(async (args: string[], _cwd: string) => {
    if (args[0] === "git") return { code: 0, out: "git@github.com:org/app.git\n", err: "" };
    if (args[1] === "pr") return { code: 0, out: JSON.stringify(view), err: "" };
    if (args[2] === "graphql") return { code: 1, out: "", err: "no threads" };
    if (api === "offline") throw new Error("check-runs API offline");
    const rest = { name: "dureview", conclusion: "failure", head_sha: head, details_url: detailsUrl, app: { id: 123 } };
    const pages = [
      { check_runs: [{ ...rest, app: { id: 22 }, details_url: "https://ci.example/other", output: { summary: "Other app" } }] },
      { check_runs: [
        { ...rest, output: { title: "Review findings", summary, text: "证".repeat(1365) + "据TAIL" } },
        { ...rest, name: "lint", conclusion: "cancelled", output: { summary: "Runner cancelled" } },
        { ...rest, name: "preview", output: { summary: "Not a status context" } },
      ] },
    ];
    return { code: 0, out: JSON.stringify(pages), err: "" };
  });
  const log = mock((_line: string) => {});
  gh.port.viewPr = ghCli(run, log).viewPr;
  w.clock.advance(60_000);
  await w.d.sync();
  await w.settle();
  const event = w.runtimes.coders[0]!.runs.at(-1)!.input.events.find(e => e.dedupeKey.startsWith("pr-watch:"));
  expect(event?.trusted).toBe(true);
  const feedback = (event!.payload as { text: string }).text;
  for (const part of ["dureview: FAILURE", detailsUrl, "preview: ERROR", "https://ci.example/preview"]) {
    expect(feedback).toContain(part);
  }
  if (api === "available") {
    for (const part of ["Review findings", summary, "证".repeat(1365), "Runner cancelled"]) expect(feedback).toContain(part);
    for (const part of ["据", "�", "TAIL", "Other app", "Not a status context"]) expect(feedback).not.toContain(part);
    expect(log).not.toHaveBeenCalled();
  } else {
    expect(feedback).not.toContain(summary);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("check-runs");
  }
  expect(feedback).toContain("lint: CANCELLED");
  const repo = w.config.repos.app!.path;
  expect(run).toHaveBeenCalledWith(["git", "remote", "get-url", "origin"], repo);
  const requests = run.mock.calls.filter(([args]) => args[1] === "api" && args[2] !== "graphql");
  expect(requests).toEqual([[[
    "gh", "api", "--method", "GET", "--hostname", "github.com", "--paginate", "--slurp",
    `repos/org/app/commits/${head}/check-runs?per_page=100`,
  ], repo]]);
  expect(w.d.ctx.ledger.get(task.id)?.status).toBe("in_review");
});

test("ghCli skips the check-runs API for successful runs and failed StatusContexts", async () => {
  const statusCheckRollup = [
    { __typename: "CheckRun", name: "test", conclusion: "SUCCESS" },
    { __typename: "StatusContext", context: "preview", state: "ERROR", targetUrl: "https://ci.example/preview" },
  ];
  const url = "https://github.com/org/app/pull/42";
  const run = mock(async (args: string[], _cwd: string) => args[1] === "pr"
    ? { code: 0, out: JSON.stringify({ url, number: 42, state: "OPEN", headRefOid: "a".repeat(40), statusCheckRollup }), err: "" }
    : { code: 1, out: "", err: "no threads" });
  expect((await ghCli(run).viewPr("/repo", url)).statusCheckRollup).toEqual(statusCheckRollup);
  expect(run.mock.calls.map(([args]) => args.slice(0, 3))).toEqual([["gh", "pr", "view"], ["gh", "api", "graphql"]]);
});

test.each(["pi", "codex"] as const)("external inline feedback needs admission and explicit push on %s", async (runtime) => {
  const gh = fakeGitHub();
  const implementTurn = (id: string, file: string) => turn(id, async (fake, { threadId }) => {
    writeFileSync(join(fake.cwd, file), "done\n");
    for (const [tool, args] of [["commit", { message: file }], ["submit_for_review", { summary: file }]] as const) {
      await fake.request("item/tool/call", { threadId, turnId: id, callId: id + tool, namespace: null, tool, arguments: args });
    }
  });
  const w = await world({
    config: { coderRuntime: runtime }, repos: { app: { delivery: "pr" } }, github: gh.port,
    domo: [dispatch()], verifier: [verifyScript(), verifyScript("verified", "v2")],
    coders: [[implement(), implement("fix.txt", "fix")]],
    codex: [[implementTurn("first", "feature.txt"), implementTurn("second", "fix.txt")]],
  });
  const remote = await attachRemote(w);
  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  const initial = task!.receipt!.commit;
  const coder = w.d.coders.find(c => c.name === task!.worker)!;
  const runs = () => runtime === "pi" ? w.runtimes.coders[0]!.runs.length : w.runtimes.codex[0]!.calls("turn/start").length;
  gh.setState({
    threads: [{ path: "feature.txt", line: 1, comments: [{ id: "outside", author: { login: "external" }, body: "Fix the boundary" }] }],
    statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }],
  });
  w.clock.advance(60_000);
  await w.d.sync();
  await w.settle();
  const [deniedCard] = w.d.ctx.decisions.open({ kind: "call", taskId: task!.id });
  expect(deniedCard!.data.chatSettles).toBe(false);
  expect(deniedCard!.data.evidence).toMatchObject({ kind: "call", callKind: "admit" });
  expect(runs()).toBe(1);
  await w.d.decide(deniedCard!.data.id, { outcome: "deny" });
  await w.settle();
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("in_review");
  expect(runs()).toBe(1);

  // Polling again with the same denied external comment does not re-open an admit card.
  w.clock.advance(60_000);
  await w.d.sync();
  await w.settle();
  expect(w.d.ctx.decisions.open({ kind: "call", taskId: task!.id })).toHaveLength(0);
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("in_review");
  expect(runs()).toBe(1);

  // A new external inline comment opens a fresh admit card and, once approved, runs the fix.
  gh.setState({
    threads: [{ path: "feature.txt", line: 1, comments: [
      { id: "outside", author: { login: "external" }, body: "Fix the boundary" },
      { id: "outside-2", author: { login: "external" }, body: "Handle empty input" },
    ] }],
    statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }],
  });
  w.clock.advance(60_000);
  await w.d.sync();
  await w.settle();
  const [card] = w.d.ctx.decisions.open({ kind: "call", taskId: task!.id });
  expect(card!.data.chatSettles).toBe(false);
  expect(card!.data.evidence).toMatchObject({ kind: "call", callKind: "admit" });
  expect(runs()).toBe(1);
  await w.d.decide(card!.data.id, { outcome: "approve" });
  await w.settle();
  expect(runs()).toBe(2);
  expect(coder.read.events().some(e => !e.trusted && (e.payload as { text?: string }).text?.includes("feature.txt:1"))).toBe(true);
  const report = w.runtimes.domo.runs.at(-1)!.input.events[0]!;
  expect(report.trusted).toBe(false);
  expect(report.payload).not.toHaveProperty("pushed");
  expect(await sh(["git", "rev-parse", task!.branch], remote.bare)).toBe(initial);
  const [push] = w.d.ctx.decisions.open({ kind: "receipt", taskId: task!.id });
  expect(push!.data.offers.approve?.label).toBe("Push PR");
  await w.d.decide(push!.data.id, { outcome: "approve" });
  const result = w.d.ctx.ledger.get(task!.id)!;
  expect(result.status).toBe("in_review");
  expect(result.receipt!.commit).not.toBe(initial);
  expect(await sh(["git", "rev-parse", task!.branch], remote.bare)).toBe(result.receipt!.commit);
});

test.each(["silent", "legacy", "resubmit", "dirty", "committed"] as const)("PR rework resumes polling only for a clean unchanged branch (%s)", async (mode) => {
  const rework: Script = { calls: [] };
  if (mode === "resubmit") rework.calls!.push({ tool: "submit_for_review", callId: "again", args: { summary: "Already fixed" } });
  if (mode === "dirty" || mode === "committed") rework.calls!.push({ tool: "write", callId: "edit", args: { path: "wip", content: "WIP" } });
  if (mode === "committed") rework.calls!.push({ tool: "commit", callId: "commit", args: { message: "WIP" } });
  const { w, gh, task } = await reviewablePr(undefined, rework);
  gh.setState({ mergeable: "CONFLICTING" });
  w.clock.advance(60_000);
  await w.d.sync();
  if (mode === "legacy") w.d.ctx.kv.set(prWatchKey(task.id), { conflictKey: "old", reviewIds: [], commentIds: [] });
  await w.settle();
  expect(w.d.ctx.ledger.get(task.id)?.status).toBe(mode === "dirty" || mode === "committed" ? "active" : "in_review");
  expect(w.runtimes.verifier.runs).toHaveLength(1);
});

test("stranded dirty PR rework auto-nudges back to verification and auto-pushes", async () => {
  const dirtyRework: Script = { calls: [{ tool: "write", callId: "edit", args: { path: "feature.txt", content: "updated\n" } }] };
  const gh = fakeGitHub();
  const w = await world({
    repos: { app: { delivery: "pr" } }, github: gh.port,
    domo: [dispatch()],
    coders: [[
      implement(),
      dirtyRework,
      { calls: [{ tool: "commit", callId: "c2", args: { message: "fix" } }, { tool: "submit_for_review", callId: "s2", args: { summary: "fixed" } }] },
    ]],
    verifier: [verifyScript(), verifyScript("verified", "v2")],
  });
  await attachRemote(w);
  w.d.send("go");
  await w.settle();
  const [task] = w.d.ctx.ledger.list();
  gh.setState({ comments: [{ id: "c1", author: { login: "alice" }, authorAssociation: "OWNER", body: "Update feature" }] });
  w.clock.advance(60_000);
  await w.d.sync();
  await w.settle();
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("active");
  expect(w.d.state().tasks.find((t) => t.id === task!.id)!.pulse?.stalled).toBe(true);

  w.clock.advance(DEFAULT_STALL_NUDGE_MS);
  await w.settle();
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("in_review");
  expect(w.d.ctx.ledger.get(task!.id)!.receipt!.commit).not.toBe(task!.receipt!.commit);
});
