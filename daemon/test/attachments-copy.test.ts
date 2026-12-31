import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRuntime, RunResult } from "@aoa-dev/sdk";
import { IN_WORKTREE, withAttachments } from "../src/app/attachments.ts";
import type { Ctx } from "../src/app/context.ts";
import { Uploads } from "../src/infra/uploads.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** domo's home with its key file and one upload named `env`, and a teammate workspace beside it. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "domo-copy-"));
  roots.push(root);
  const home = join(root, "home");
  mkdirSync(home);
  writeFileSync(join(home, "env"), "ANTHROPIC_API_KEY=sk-secret\n");
  const uploads = new Uploads(join(home, "uploads"));
  const upload = uploads.save("env", new TextEncoder().encode("the user's own file named env\n"));
  const workdir = join(root, "agent-workspace");
  mkdirSync(workdir);
  const notices: { body: string; projectId?: string }[] = [];
  const ctx = {
    uploads, log: () => {}, ledger: { get: (id: string) => id === "task:abcd1234" ? { projectId: "proj:A" } : null },
    feed: { add: (_k: string, _kind: string, body: string, scope: { projectId?: string }) => notices.push({ body, ...scope }) },
  } as unknown as Ctx;
  let ran = 0;
  const inner: AgentRuntime = { kind: "kernel", run: async (): Promise<RunResult> => (ran++, { end: { kind: "silent" } }) };
  const run = () =>
    withAttachments(ctx, inner).run({
      session: { id: "s", resumed: false, ref: null, workdir },
      events: [{ thread: "task:abcd1234", payload: { attachments: [{ id: upload.id, name: "env", path: `${IN_WORKTREE}/${upload.id}/env` }] } }],
    } as never);
  return { home, workdir, upload, notices, run, ran: () => ran };
}

const keys = (home: string) => readFileSync(join(home, "env"), "utf8");

test("attachments are copied into the workspace under a .gitignore of *", async () => {
  const s = setup();
  await s.run();
  expect(readFileSync(join(s.workdir, IN_WORKTREE, s.upload.id, "env"), "utf8")).toBe("the user's own file named env\n");
  expect(readFileSync(join(s.workdir, IN_WORKTREE, ".gitignore"), "utf8")).toBe("*\n");
  expect(s.ran()).toBe(1);
});

for (const [what, plant] of [
  ["a .gitignore that links out", (s: ReturnType<typeof setup>) => {
    mkdirSync(join(s.workdir, IN_WORKTREE));
    symlinkSync(join(s.home, "env"), join(s.workdir, IN_WORKTREE, ".gitignore"));
  }],
  ["an attachments directory that links out", (s: ReturnType<typeof setup>) => symlinkSync(s.home, join(s.workdir, IN_WORKTREE))],
  ["an upload's directory that links out", (s: ReturnType<typeof setup>) => {
    mkdirSync(join(s.workdir, IN_WORKTREE));
    symlinkSync(s.home, join(s.workdir, IN_WORKTREE, s.upload.id));
  }],
] as const) {
  test(`${what} is refused: domo's keys stay as they were and the run still goes ahead`, async () => {
    const s = setup();
    const before = readdirSync(s.home).sort();
    plant(s);
    await s.run();
    expect(keys(s.home)).toBe("ANTHROPIC_API_KEY=sk-secret\n");
    expect(readdirSync(s.home).sort()).toEqual(before);
    expect(s.ran()).toBe(1);
    expect(s.notices).toEqual([{ projectId: "proj:A", body: expect.stringContaining("not copied") }]);
  });
}
