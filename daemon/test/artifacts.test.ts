import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_ARTIFACT_BYTES } from "../src/app/artifacts.ts";
import { codexHomeOf } from "../src/config.ts";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

test("complete_task snapshots artifacts into home/artifacts and preserves historical snapshots across workspace overwrites", async () => {
  const w = await world({
    config: { coders: 1 },
    domo: [
      { calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "render v1", instruction: "make shot" } }] },
      { calls: [{ tool: "notify", callId: "n1", args: { body: "Here is v1." } }] },
      { calls: [{ tool: "dispatch_task", callId: "d2", args: { title: "render v2", instruction: "overwrite shot" } }] },
      { calls: [{ tool: "notify", callId: "n2", args: { body: "Here is v2." } }] },
    ],
    coders: [
      [
        {
          calls: [
            {
              tool: "bash",
              callId: "mk1",
              args: { command: `node -e "require('fs').writeFileSync('shot.png', Buffer.from([137,80,78,71,1]))"` },
            },
            { tool: "complete_task", callId: "c1", args: { summary: "Rendered v1", artifacts: [{ path: "shot.png", label: "V1 shot" }, { path: "shot.png" }] } },
          ],
        },
        {
          calls: [
            {
              tool: "bash",
              callId: "mk2",
              args: { command: `node -e "require('fs').writeFileSync('shot.png', Buffer.from([137,80,78,71,2]))"` },
            },
            { tool: "complete_task", callId: "c2", args: { summary: "Rendered v2", artifacts: [{ path: "shot.png" }] } },
          ],
        },
      ],
    ],
  });

  w.d.send("render v1");
  await w.settle();
  const [t1] = w.d.ctx.ledger.list({ includeClosed: true });
  expect(t1!.status).toBe("completed");
  expect(t1!.summary).toBe("Rendered v1");
  expect(t1!.artifacts).toHaveLength(2);
  expect(t1!.artifacts[0]!.label).toBe("V1 shot");
  expect(t1!.artifacts[1]!.label).toBe("shot.png");
  expect(t1!.artifacts[0]!.path.startsWith(join(w.config.home, "artifacts", t1!.id.slice(5)))).toBe(true);
  expect([...readFileSync(t1!.artifacts[0]!.path)]).toEqual([137, 80, 78, 71, 1]);

  w.clock.advance(1000);
  w.d.send("render v2");
  await w.settle();
  const tasks = w.d.ctx.ledger.list({ includeClosed: true });
  const t2 = tasks.find((t) => t.id !== t1!.id)!;
  expect([...readFileSync(t1!.artifacts[0]!.path)]).toEqual([137, 80, 78, 71, 1]);
  expect([...readFileSync(t2.artifacts[0]!.path)]).toEqual([137, 80, 78, 71, 2]);
});

test("complete_task rejects missing, directory, oversized, and protected-directory artifacts (including symlinks)", async () => {
  const w = await world({
    config: { coders: 1 },
    domo: [{ calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "bad artifacts", instruction: "try bad" } }] }],
    coders: [
      [
        {
          calls: [
            { tool: "write", callId: "w-good", args: { path: "good.png", content: "ok" } },
            { tool: "complete_task", callId: "bad-missing", args: { summary: "s", artifacts: [{ path: "missing.png" }] } },
            { tool: "complete_task", callId: "bad-dir", args: { summary: "s", artifacts: [{ path: "." }] } },
            { tool: "complete_task", callId: "bad-big", args: { summary: "s", artifacts: [{ path: "good.png" }, { path: "big.bin" }] } },
            { tool: "complete_task", callId: "bad-home", args: { summary: "s", artifacts: [{ path: "leak-home.txt" }] } },
            { tool: "complete_task", callId: "bad-domo-ws", args: { summary: "s", artifacts: [{ path: "leak-domo.txt" }] } },
            { tool: "complete_task", callId: "bad-codex", args: { summary: "s", artifacts: [{ path: "leak-codex.txt" }] } },
            { tool: "complete_task", callId: "bad-outside", args: () => ({ summary: "s", artifacts: [{ path: "../coder-2/outside.txt" }] }) },
            { tool: "complete_task", callId: "bad-outside-link", args: { summary: "s", artifacts: [{ path: "leak-outside.txt" }] } },
          ],
        },
      ],
    ],
  });

  const ws = join(w.config.workspacesDir, "agents", "coder-1");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "big.bin"), Buffer.alloc(MAX_ARTIFACT_BYTES + 1));

  const otherWs = join(w.config.workspacesDir, "agents", "coder-2");
  mkdirSync(otherWs, { recursive: true });
  const outsideFile = join(otherWs, "outside.txt");
  writeFileSync(outsideFile, "outside");
  symlinkSync(outsideFile, join(ws, "leak-outside.txt"));

  const homeSecret = join(w.config.home, "secret.txt");
  writeFileSync(homeSecret, "secret");
  symlinkSync(homeSecret, join(ws, "leak-home.txt"));

  const domoWsFile = join(w.config.workspacesDir, "domo", "note.txt");
  mkdirSync(join(w.config.workspacesDir, "domo"), { recursive: true });
  writeFileSync(domoWsFile, "domo");
  symlinkSync(domoWsFile, join(ws, "leak-domo.txt"));

  const codexDir = codexHomeOf(w.config.workspacesDir);
  mkdirSync(codexDir, { recursive: true });
  const codexAuth = join(codexDir, "auth.json");
  writeFileSync(codexAuth, "{}");
  symlinkSync(codexAuth, join(ws, "leak-codex.txt"));

  w.d.send("go");
  await w.settle();

  const results = w.runtimes.coders[0]!.runs[0]!.results.slice(1);
  for (const r of results) expect(r.status).toBe("error");
  expect((results[0] as { error: string }).error).toContain("not found");
  expect((results[1] as { error: string }).error).toContain("not a regular file");
  expect((results[2] as { error: string }).error).toContain("20 MB");
  expect((results[3] as { error: string }).error).toContain("protected directory");
  expect((results[4] as { error: string }).error).toContain("protected directory");
  expect((results[5] as { error: string }).error).toContain("protected directory");
  expect((results[6] as { error: string }).error).toContain("outside the workspace");
  expect((results[7] as { error: string }).error).toContain("outside the workspace");

  const [task] = w.d.ctx.ledger.list();
  expect(task!.status).toBe("active");
  expect(existsSync(join(w.config.home, "artifacts", task!.id.slice(5)))).toBe(false);
});
