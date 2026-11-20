import { afterEach, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolResult } from "@aoa-dev/sdk";
import { codexHomeOf } from "../src/config.ts";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

const text = (r: ToolResult | undefined) => JSON.stringify(r);

test("domo browses its default workspace and external local paths read-only with read, grep, find, ls", async () => {
  const w = await world({
    domo: [
      {
        calls: [
          { tool: "ls", callId: "l", args: {} },
          { tool: "read", callId: "r", args: { path: "scratch.md" } },
          { tool: "grep", callId: "g", args: { pattern: "hello" } },
          { tool: "find", callId: "f", args: { pattern: "*.md" } },
          { tool: "read", callId: "ext", args: { path: "../agents/coder-1/project/README.md" } },
        ],
      },
    ],
  });
  const domoWs = join(w.config.workspacesDir, "domo");
  writeFileSync(join(domoWs, "scratch.md"), "# hello domo\n");
  const agentProj = join(w.config.workspacesDir, "agents", "coder-1", "project");
  mkdirSync(agentProj, { recursive: true });
  writeFileSync(join(agentProj, "README.md"), "# external project\n");

  w.d.send("what is in the workspace and coder-1's project?");
  await w.settle();
  const [ls, read, grep, find, ext] = w.runtimes.domo.runs[0]!.results;
  for (const r of [ls, read, grep, find, ext]) expect(r!.status).toBe("ok");
  expect(text(ls)).toContain("scratch.md");
  expect(text(read)).toContain("hello domo");
  expect(text(grep)).toContain("scratch.md");
  expect(text(find)).toContain("scratch.md");
  expect(text(ext)).toContain("external project");
  expect(w.d.ctx.ledger.list()).toEqual([]);
});

test("domo's browsing blocks config.home and codexHome across absolute, ~, relative, glob, and symlink paths", async () => {
  const relFromDomoWs = "../../domo/env";
  const w = await world({
    domo: [
      {
        calls: [
          { tool: "read", callId: "abs-home", args: () => ({ path: join(w.config.home, "env") }) },
          { tool: "read", callId: "rel-home", args: { path: relFromDomoWs } },
          { tool: "read", callId: "sym-home", args: { path: "escape-link" } },
          { tool: "read", callId: "codex-abs", args: () => ({ path: join(codexHomeOf(w.config.workspacesDir), "auth.json") }) },
          { tool: "ls", callId: "codex-rel", args: { path: "../.codex-home" } },
          { tool: "find", callId: "find-home", args: { path: ".", pattern: "../../domo/*" } },
          { tool: "grep", callId: "grep-glob", args: { path: ".", pattern: "SECRET", glob: "../../domo/*" } },
          { tool: "read", callId: "tilde-home", args: () => ({ path: join("~", w.config.home.slice(homedir().length + 1), "env") }) },
        ],
      },
    ],
  });
  writeFileSync(join(w.config.home, "env"), "SECRET=canary");
  const codexDir = codexHomeOf(w.config.workspacesDir);
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(join(codexDir, "auth.json"), "{\"token\":\"canary\"}");
  symlinkSync(join(w.config.home, "env"), join(w.config.workspacesDir, "domo", "escape-link"));

  w.d.send("check files");
  await w.settle();
  const results = w.runtimes.domo.runs[0]!.results;
  // Note: if test tmpdir isn't under homedir(), skip tilde check or compute only when inside homedir().
  const checkResults = w.config.home.startsWith(`${homedir()}/`) ? results : results.slice(0, -1);
  for (const r of checkResults) {
    expect(r.status).toBe("error");
    expect(text(r)).not.toContain("canary");
  }
});
