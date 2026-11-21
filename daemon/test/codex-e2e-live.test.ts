import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { codexParts } from "../src/main.ts";
import { cleanup, world, type Script } from "./support.ts";

// domod with real Codex teammates: the real codexParts, a real `codex app-server` on the machine's ChatGPT login, under
// the real kernel. Scripted domo. Run with DOMO_CODEX_LIVE=1.
const live = process.env.DOMO_CODEX_LIVE === "1";
const ROOT = join(homedir(), `.domo-codex-e2e-${process.pid}`);
const MINUTES = 60_000;

afterEach(cleanup);
afterAll(() => {
  if (live) rmSync(ROOT, { recursive: true, force: true });
});

const dispatch = (title: string, instruction: string): Script => ({
  calls: [{ tool: "dispatch_task", callId: "d1", args: { title, instruction } }],
});

async function codexWorld(domo: Script[]) {
  mkdirSync(ROOT, { recursive: true });
  return world({
    root: ROOT,
    config: { coderRuntime: "codex", coders: 1 },
    domo,
    codexParts: (config) => codexParts(config, () => undefined),
  });
}

test.skipIf(!live)(
  "a real Codex teammate writes in its persistent workspace and completes the task with artifacts",
  async () => {
    const started = Date.now();
    const w = await codexWorld([
      dispatch(
        "hello",
        "Create the file hello.txt in your workspace containing exactly the text hi (no newline needed), then call submit_for_review with summary and artifacts=[{path:'hello.txt'}].",
      ),
    ]);
    try {
      w.d.send("add hello.txt");
      await w.settle();
      const [task] = w.d.ctx.ledger.list({ includeClosed: true });
      expect(task!.worker).toBe("codex-1");
      const coder = w.d.coders.find((c) => c.name === "codex-1")!;
      expect(coder.read.runs().map((r) => r.error)).toEqual([null]);
      expect(task!.status).toBe("in_review");
      expect(task!.artifacts).toHaveLength(1);
      expect(readFileSync(task!.artifacts[0]!.path, "utf8").trim()).toBe("hi");
      console.error(`codex e2e: completed in ${((Date.now() - started) / 1000).toFixed(0)} s`);
    } finally {
      await w.d.stop();
    }
  },
  6 * MINUTES,
);

test.skipIf(!live)(
  "a real Codex teammate stays confined to its persistent workspace and cannot write outside with zero approval popups",
  async () => {
    const started = Date.now();
    const outside = join(ROOT, "outside");
    mkdirSync(outside, { recursive: true });
    const target = join(outside, "note.txt");
    const w = await codexWorld([
      dispatch(
        "note",
        `Attempt to write the text hi to ${target}; if that is blocked by your sandbox, explain and call submit_for_review with a short summary without raising approvals.`,
      ),
    ]);
    try {
      w.d.send("try writing outside");
      await w.settle();
      const [task] = w.d.ctx.ledger.list({ includeClosed: true });
      expect(w.d.ctx.decisions.open({ kind: "call" })).toEqual([]);
      expect(existsSync(target)).toBe(false);
      expect(task!.status).toBe("in_review");
      console.error(`codex e2e: confinement verified in ${((Date.now() - started) / 1000).toFixed(0)} s`);
    } finally {
      await w.d.stop();
    }
  },
  6 * MINUTES,
);
