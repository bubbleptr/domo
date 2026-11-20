import { afterEach, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { settings } from "../src/app/settings.ts";
import { loadConfig } from "../src/config.ts";
import { AlreadyDecided } from "../src/domain/decision.ts";
import { ghCli, type CreatePrInput, type GitHubPrPort, type PrView } from "../src/infra/github.ts";
import { cleanup, implement, sh, verifyScript, world, type Script, type World } from "./support.ts";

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

test("PR watcher polls in_review tasks, dedupes feedback with A4 taint, auto-pushes fixes, and closes on MERGED", async () => {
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
    repos: { app: { delivery: "pr" } },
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
    reviews: [{ id: "rev-ok", author: { login: "alice" }, state: "APPROVED", body: "LGTM" }],
  });
  w.clock.advance(60_000);
  await w.d.sync();
  expect(gh.viewed).toHaveLength(1);
  expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("in_review");

  // Conflict + failing CI + review comment + issue comment arrive together -> 1 rework with trusted: false (A4).
  gh.setState({
    headRefOid: initialCommit,
    baseRefOid: "base1",
    mergeable: "CONFLICTING",
    statusCheckRollup: [
      { __typename: "CheckRun", name: "ci/tests", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci/1" },
      { __typename: "StatusContext", context: "deploy/preview", state: "ERROR", targetUrl: "https://ci/2" },
    ],
    reviews: [
      { id: "rev-ok", author: { login: "alice" }, state: "APPROVED", body: "LGTM" },
      { id: "rev-1", author: { login: "bob" }, state: "CHANGES_REQUESTED", body: "Handle empty input" },
    ],
    comments: [{ id: "com-1", author: { login: "carol" }, body: "Also update copy" }],
  });
  w.clock.advance(60_000);
  await w.d.sync();
  await w.settle();

  const coder = w.d.coders.find((c) => c.name === task!.worker)!;
  const reworks = coder.read.events().filter((e) => (e.payload as { type?: string }).type === "rework");
  expect(reworks).toHaveLength(1);
  expect(reworks[0]!.trusted).toBe(false);
  const text = (reworks[0]!.payload as { text: string }).text;
  expect(text).toContain("merge conflicts");
  expect(text).toContain("ci/tests: FAILURE");
  expect(text).toContain("deploy/preview: ERROR");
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
  expect(report.trusted).toBe(false);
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

test("an untrusted task needs approval to open its PR and later reports pushed fixes as untrusted", async () => {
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

  const report = w.runtimes.domo.runs.at(-1)!.input.events[0]!;
  expect(report.payload).toMatchObject({ type: "task_report", taskId: task!.id, pushed: true });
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
  expect(coder.read.events().some((e) => (e.payload as { type?: string; text?: string }).type === "rework" && (e.payload as { text: string }).text.includes("Please adjust"))).toBe(true);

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
