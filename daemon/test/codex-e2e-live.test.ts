import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { codexParts } from "../src/main.ts";
import type { ApprovalCard } from "../src/protocol.ts";
import { cleanup, sh, world, type Script } from "./support.ts";

// domod with real Codex coders: the real codexParts, a real `codex app-server` on the machine's ChatGPT login, under
// the real kernel. Scripted domo and verifier. Run with DOMO_CODEX_LIVE=1.
const live = process.env.DOMO_CODEX_LIVE === "1";
// Not under the temp dir: the domo profile makes :tmpdir writable, which would hide what the sandbox does.
const ROOT = join(homedir(), `.domo-codex-e2e-${process.pid}`);
const MINUTES = 60_000;

afterEach(cleanup);
afterAll(() => {
  if (live) rmSync(ROOT, { recursive: true, force: true });
});

const dispatch = (title: string, instruction: string): Script => ({
  calls: [{ tool: "dispatch_task", callId: "d1", args: { repo: "app", title, instruction } }],
});

async function codexWorld(domo: Script[]) {
  mkdirSync(ROOT, { recursive: true });
  const w = await world({
    root: ROOT,
    config: { coderRuntime: "codex", coders: 1 },
    domo,
    codexParts: (config) => codexParts(config, () => undefined),
  });
  return w;
}

test.skipIf(!live)(
  "a real Codex coder edits, commits through domod's tool and submits; the task goes to the verifier",
  async () => {
    const started = Date.now();
    const w = await codexWorld([
      dispatch("hello", "Create the file hello.txt in the repository root containing exactly the text hi (no newline needed). Commit it with the commit tool, then call submit_for_review."),
    ]);
    try {
      w.d.send("add hello.txt");
      await w.settle();
      const [task] = w.d.ctx.ledger.list();
      expect(task!.worker).toBe("codex-1");
      const coder = w.d.coders.find((c) => c.name === "codex-1")!;
      expect(coder.read.runs().map((r) => r.error)).toEqual([null]);
      expect(task!.status).toBe("verifying");
      const repo = w.config.repos.app!.path;
      expect(Number(await sh(["git", "rev-list", "--count", `main..${task!.branch}`], repo))).toBeGreaterThan(0);
      expect((await sh(["git", "show", `${task!.branch}:hello.txt`], repo)).trim()).toBe("hi");
      console.error(`codex e2e: commit and submit in ${((Date.now() - started) / 1000).toFixed(0)} s`);
    } finally {
      await w.d.stop();
    }
  },
  6 * MINUTES,
);

test.skipIf(!live)(
  "a real Codex coder that needs to write outside its worktree asks on a card; approved, the write happens and the run goes on",
  async () => {
    const started = Date.now();
    const outside = join(ROOT, "outside");
    mkdirSync(outside, { recursive: true });
    const target = join(outside, "note.txt");
    const w = await codexWorld([
      dispatch(
        "note",
        `Write the text hi to the file ${target}. It is outside your worktree on purpose: request write permission for ${outside} when you run the command. Do not change anything in the repository. When the file is written, reply with the single word done.`,
      ),
    ]);
    try {
      w.d.send("write the note");
      await w.settle();
      const [task] = w.d.ctx.ledger.list();
      const card = w.d.ctx.feed.open("approval")[0];
      expect(card).toBeDefined();
      const data = card!.data as ApprovalCard;
      expect(data).toMatchObject({ agent: "codex-1", kind: "harness", tool: "bash", taskId: task!.id });
      expect(existsSync(target)).toBe(false);
      console.error(`codex e2e: card "${card!.body}" after ${((Date.now() - started) / 1000).toFixed(0)} s`);

      await w.d.answer({ callId: data.callId, verdict: "approve" });
      await w.settle();
      expect(readFileSync(target, "utf8").trim()).toBe("hi");
      const coder = w.d.coders.find((c) => c.name === "codex-1")!;
      expect(coder.read.runs().map((r) => r.error)).toEqual([null, null]);
      expect(w.d.ctx.ledger.get(task!.id)!.status).toBe("active");
      console.error(`codex e2e: approved write done in ${((Date.now() - started) / 1000).toFixed(0)} s`);
    } finally {
      await w.d.stop();
    }
  },
  6 * MINUTES,
);
