import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolResult } from "@aoa-dev/sdk";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

const text = (r: ToolResult | undefined) => JSON.stringify(r);

test("domo reads, searches and lists a configured repo before dispatching anything", async () => {
  const w = await world({
    domo: [
      {
        calls: [
          { tool: "repo_ls", callId: "l", args: { repo: "app" } },
          { tool: "repo_read", callId: "r", args: { repo: "app", path: "README.md" } },
          { tool: "repo_grep", callId: "g", args: { repo: "app", pattern: "repo" } },
          { tool: "repo_find", callId: "f", args: { repo: "app", pattern: "*.md" } },
        ],
      },
    ],
  });
  w.d.send("what is in app?");
  await w.settle();
  const [ls, read, grep, find] = w.runtimes.domo.runs[0]!.results;
  for (const r of [ls, read, grep, find]) expect(r!.status).toBe("ok");
  expect(text(ls)).toContain("README.md");
  expect(text(read)).toContain("# repo");
  expect(text(grep)).toContain("README.md");
  expect(text(find)).toContain("README.md");
  expect(w.d.ctx.ledger.list()).toEqual([]);
});

test("domo's browsing stays inside the repo it names", async () => {
  const w = await world({
    domo: [
      {
        calls: [
          { tool: "repo_read", callId: "a", args: { repo: "app", path: "../../domo/config.json" } },
          { tool: "repo_read", callId: "b", args: { repo: "app", path: "/etc/hosts" } },
          { tool: "repo_find", callId: "c", args: { repo: "app", pattern: "../**/*" } },
          { tool: "repo_grep", callId: "d", args: { repo: "app", pattern: "x", glob: "/etc/*" } },
          { tool: "repo_ls", callId: "e", args: { repo: "nope" } },
        ],
      },
    ],
  });
  writeFileSync(join(w.config.home, "..", "secret.txt"), "s3cret");
  w.d.send("look around");
  await w.settle();
  const results = w.runtimes.domo.runs[0]!.results;
  expect(results).toHaveLength(5);
  for (const r of results) expect(r.status).toBe("error");
});
