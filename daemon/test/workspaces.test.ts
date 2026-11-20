import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunInput } from "@aoa-dev/sdk";
import { loadConfig } from "../src/config.ts";
import { ensureWorkspaces } from "../src/app/workspaces.ts";
import { dispatchId } from "../src/app/tasks.ts";
import { cleanup, implement, world } from "./support.ts";

afterEach(cleanup);

test("without workspacesDir the workspaces sit beside domo's home; ~ means the user's home; inside the home is refused", async () => {
  const w = await world({});
  const file = join(w.config.home, "config.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  delete raw.workspacesDir;
  await Bun.write(file, JSON.stringify(raw));
  expect(loadConfig(w.config.home).workspacesDir).toBe(`${w.config.home}-workspaces`);
  await Bun.write(file, JSON.stringify({ ...raw, workspacesDir: "~/work" }));
  expect(loadConfig(w.config.home).workspacesDir).toBe(join(process.env.HOME!, "work"));
  await Bun.write(file, JSON.stringify({ ...raw, workspacesDir: join(w.config.home, "workspaces") }));
  expect(() => loadConfig(w.config.home)).toThrow("outside");
});

test("ensureWorkspaces creates workspacesDir, domo/, agents/, and each teammate dir with mode 0700", () => {
  const root = mkdtempSync(join(tmpdir(), "domo-ws-"));
  const old = process.umask(0o022);
  try {
    const ws = join(root, "a", "ws");
    ensureWorkspaces(ws, [{ name: "alice" }, { name: "bob" }]);
    for (const dir of [ws, join(ws, "domo"), join(ws, "agents"), join(ws, "agents", "alice"), join(ws, "agents", "bob")]) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  } finally {
    process.umask(old);
    rmSync(root, { recursive: true, force: true });
  }
});

test("each named teammate gets one persistent workspace that survives task completion and discard", async () => {
  const w = await world({
    config: { coders: 1 },
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "first", instruction: "write note" } }] },
      { calls: [{ tool: "dispatch_task", callId: "d2", args: { title: "second", instruction: "read note" } }] },
      { calls: [{ tool: "dispatch_task", callId: "d3", args: { title: "third", instruction: "will discard" } }] },
    ],
    coders: [
      [
        implement("note.txt", "c1"),
        {
          calls: [
            { tool: "read", callId: "r2", args: { path: "note.txt" } },
            { tool: "complete_task", callId: "done2", args: { summary: "found note.txt" } },
          ],
        },
        { gate: undefined, calls: [{ tool: "write", callId: "w3", args: { path: "wip.txt", content: "wip\n" } }] },
      ],
    ],
  });

  w.d.send("first");
  await w.settle();
  const agentDir = join(w.config.workspacesDir, "agents", "coder-1");
  expect(existsSync(join(agentDir, "note.txt"))).toBe(true);

  w.d.send("second");
  await w.settle();
  expect(w.runtimes.coders[0]!.runs[1]!.results[0]).toMatchObject({ status: "ok" });
  expect(JSON.stringify(w.runtimes.coders[0]!.runs[1]!.results[0])).toContain("done");

  w.d.send("third");
  await w.settle();
  const t3Id = dispatchId(w.runtimes.domo.runs[2]!.input.session.id, "d3");
  await w.d.discardTask(t3Id);
  await w.settle();
  expect(existsSync(agentDir)).toBe(true);
  expect(readFileSync(join(agentDir, "note.txt"), "utf8")).toBe("done\n");
});
