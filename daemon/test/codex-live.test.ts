import { afterAll, expect, test } from "bun:test";
import type { Event, HarnessRunInput, Tool } from "@aoa-dev/sdk";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chatgptTokenBroker } from "../src/codex/broker.ts";
import { codexRuntime } from "../src/codex/runtime.ts";

// A real `codex app-server` on the machine's ChatGPT login. Run with DOMO_CODEX_LIVE=1.
const live = process.env.DOMO_CODEX_LIVE === "1";
// DOMO_CODEX_MODEL= (empty) pins no model, leaving codex's own default.
const MODEL = process.env.DOMO_CODEX_MODEL === "" ? undefined : (process.env.DOMO_CODEX_MODEL ?? "gpt-5.6-luna");
// Not under the temp dir: the domo profile makes :tmpdir writable, which would hide what the workspace rules do.
const ROOT = join(homedir(), `.domo-codex-live-${process.pid}`);

afterAll(() => {
  if (live) rmSync(ROOT, { recursive: true, force: true });
});

function event(text: string): Event {
  const id = crypto.randomUUID();
  return { id, inboxId: "codex-1", source: "user_message", dedupeKey: id, receivedAt: Date.now(), payload: { text }, thread: null, resume: null, trusted: true, status: "in_run", leaseUntil: null, attempts: 0, nextAttemptAt: 0, run: "live" };
}

test.skipIf(!live)(
  "a real codex thread calls a dynamic tool, and resumes in the same process and after it restarts",
  async () => {
    const repo = join(ROOT, "repo");
    const worktree = join(ROOT, "workspaces", "t1");
    const domoHome = join(ROOT, "domo-home");
    const codexHome = join(ROOT, "codex-home");
    mkdirSync(repo, { recursive: true });
    mkdirSync(domoHome, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    chmodSync(codexHome, 0o700);
    writeFileSync(join(domoHome, "env"), "SECRET=x\n");
    const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { stdout: "ignore", stderr: "pipe" }).exitCode).toBe(0);
    git("init", "-q", "-b", "main", repo);
    git("-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
    git("-C", repo, "worktree", "add", "-q", "-b", "task/t1", worktree);

    const notes: { callId: string; args: unknown }[] = [];
    const recordNote: Tool = {
      name: "record_note",
      description: "Record a short note for the user.",
      schema: { type: "object", properties: { note: { type: "string" } }, required: ["note"], additionalProperties: false },
      invoke: async (callId, args) => {
        notes.push({ callId, args });
        return { status: "ok", output: "noted" };
      },
    };
    const broker = chatgptTokenBroker();
    const rt = codexRuntime({
      codexHome,
      ...(MODEL ? { model: MODEL } : {}),
      denyPaths: [domoHome],
      auth: { kind: "chatgpt", broker },
      developerInstructions: "You are a test agent. Follow the user's instructions exactly and briefly.",
    });
    const input = (ref: string | null, text: string): HarnessRunInput => ({
      runId: crypto.randomUUID(),
      session: { id: "live-session", resumed: ref !== null, ref, workdir: worktree },
      events: [event(text)],
      resident: "",
      tools: [recordNote],
      signal: AbortSignal.timeout(240_000),
      ask: async () => "defer",
    });
    const say = (note: string) => `Call the record_note tool once with note="${note}", then reply with the single word done.`;

    try {
      const first = await rt.run(input(null, say("one")));
      expect(first.end).toEqual({ kind: "silent" });
      expect(first.sessionRef).toBeString();
      expect(notes.map((n) => n.args)).toEqual([{ note: "one" }]);

      const again = await rt.run(input(first.sessionRef!, say("two")));
      expect(again.sessionRef).toBe(first.sessionRef);
      expect(notes.map((n) => n.args)).toEqual([{ note: "one" }, { note: "two" }]);

      // Kill the worker the hard way; its argv names ROOT (a deny entry), the broker's does not.
      const worker = () => Bun.spawnSync(["pgrep", "-f", `app-server.*${ROOT}`]).stdout.toString().trim();
      expect(worker()).not.toBe("");
      Bun.spawnSync(["pkill", "-9", "-f", `app-server.*${ROOT}`]);
      for (let i = 0; i < 50 && worker() !== ""; i++) await Bun.sleep(100);
      expect(worker()).toBe("");
      const restarted = await rt.run(input(first.sessionRef!, say("three")));
      expect(restarted.sessionRef).toBe(first.sessionRef);
      expect(notes.map((n) => n.args)).toEqual([{ note: "one" }, { note: "two" }, { note: "three" }]);
      expect(restarted.reply?.toLowerCase()).toContain("done");
    } finally {
      await rt.stop();
      await broker.stop();
    }
  },
  600_000,
);
