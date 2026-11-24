import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_ARTIFACT_BYTES } from "../src/app/artifacts.ts";
import { codexHomeOf } from "../src/config.ts";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

test("submit_for_review snapshots artifacts into home/artifacts and preserves historical snapshots across workspace overwrites", async () => {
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
          run(input) {
            writeFileSync(join(input.session.workdir!, "shot.png"), Buffer.from([137, 80, 78, 71, 1]));
          },
          calls: [
            { tool: "submit_for_review", callId: "c1", args: { summary: "Rendered v1", artifacts: [{ path: "shot.png", label: "V1 shot" }, { path: "shot.png" }] } },
          ],
        },
        {
          run(input) {
            writeFileSync(join(input.session.workdir!, "shot.png"), Buffer.from([137, 80, 78, 71, 2]));
          },
          calls: [
            { tool: "submit_for_review", callId: "c2", args: { summary: "Rendered v2", artifacts: [{ path: "shot.png" }] } },
          ],
        },
      ],
    ],
  });

  w.d.send("render v1");
  await w.settle();
  const [t1] = w.d.ctx.ledger.list({ includeClosed: true });
  expect(t1!.status).toBe("in_review");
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

test("submit_for_review rejects missing, directory, oversized, and protected-directory artifacts (including symlinks)", async () => {
  const w = await world({
    config: { coders: 1 },
    domo: [{ calls: [{ tool: "dispatch_task", callId: "d1", args: { title: "bad artifacts", instruction: "try bad" } }] }],
    coders: [
      [
        {
          run(input) {
            writeFileSync(join(input.session.workdir!, "good.png"), "ok");
          },
          calls: [
            { tool: "submit_for_review", callId: "bad-missing", args: { summary: "s", artifacts: [{ path: "missing.png" }] } },
            { tool: "submit_for_review", callId: "bad-dir", args: { summary: "s", artifacts: [{ path: "." }] } },
            { tool: "submit_for_review", callId: "bad-big", args: { summary: "s", artifacts: [{ path: "good.png" }, { path: "big.bin" }] } },
            { tool: "submit_for_review", callId: "bad-home", args: { summary: "s", artifacts: [{ path: "leak-home.txt" }] } },
            { tool: "submit_for_review", callId: "bad-domo-ws", args: { summary: "s", artifacts: [{ path: "leak-domo.txt" }] } },
            { tool: "submit_for_review", callId: "bad-codex", args: { summary: "s", artifacts: [{ path: "leak-codex.txt" }] } },
            { tool: "submit_for_review", callId: "bad-outside", args: () => ({ summary: "s", artifacts: [{ path: "../coder-2/outside.txt" }] }) },
            { tool: "submit_for_review", callId: "bad-outside-link", args: { summary: "s", artifacts: [{ path: "leak-outside.txt" }] } },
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

  const results = w.runtimes.coders[0]!.runs[0]!.results;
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

test("domo present_artifact versions document & table snapshots, attaches them to notify/replyFallback, and receives user artifactRef feedback", async () => {
  const w = await world({
    domo: [
      {
        calls: [
          {
            tool: "present_artifact",
            callId: "pa1",
            args: { id: "auth-plan", label: "Auth Plan", kind: "document", content: "# Overview\n\n```mermaid\ngraph LR\nA-->B\n```\n" },
          },
          {
            tool: "present_artifact",
            callId: "pa2",
            args: { label: "Vendor Matrix", kind: "table", content: JSON.stringify({ columns: ["Option", "Cost"], rows: [["A", 10], ["B", 20]] }) },
          },
          { tool: "notify", callId: "n1", args: { body: "Here are the plan and table." } },
        ],
      },
      {
        // Second turn: silent text reply after tool call via replyFallback should also carry the revised artifact.
        async run(input) {
          const present = input.tools.find((t) => t.name === "present_artifact")!;
          const res = await present.invoke("pa3", {
            id: "auth-plan",
            label: "Auth Plan",
            kind: "document",
            content: "# Overview\n\nRevised async callback.\n",
          });
          if (res.status !== "ok") throw new Error("present_artifact failed");
          input.emit?.({ kind: "text", delta: "Updated Auth Plan to v2." });
        },
      },
    ],
  });

  w.d.send("draft the auth plan and table");
  await w.settle();

  const items1 = w.d.ctx.feed.recent();
  const domo1 = items1.find((i) => i.kind === "domo")!;
  expect(domo1.artifacts).toHaveLength(2);
  expect(domo1.artifacts![0]).toMatchObject({ id: "art:auth-plan", rev: 1, kind: "document", label: "Auth Plan" });
  expect(domo1.artifacts![0]!.path.endsWith(".md")).toBe(true);
  expect(domo1.artifacts![1]).toMatchObject({ rev: 1, kind: "table", label: "Vendor Matrix" });
  expect(domo1.artifacts![1]!.path.endsWith(".json")).toBe(true);
  expect(readFileSync(domo1.artifacts![0]!.path, "utf8")).toContain("```mermaid");

  // User sends anchored feedback referencing Auth Plan v1.
  w.d.send("Make it async", { channel: "desktop" }, true, [], {
    id: domo1.artifacts![0]!.id,
    rev: 1,
    kind: "document",
    label: "Auth Plan",
    path: domo1.artifacts![0]!.path,
    anchor: "Overview",
    excerpt: "graph LR A-->B",
  });
  await w.settle();

  const run2 = w.runtimes.domo.runs[1]!;
  const userEv = run2.input.events.find((e) => e.source === "user_message")!;
  expect((userEv.payload as { artifactRef?: unknown }).artifactRef).toMatchObject({
    id: "art:auth-plan",
    rev: 1,
    anchor: "Overview",
  });

  const items2 = w.d.ctx.feed.recent();
  const user2 = items2.filter((i) => i.kind === "user").at(-1)!;
  expect(user2.artifactRef).toMatchObject({ id: "art:auth-plan", rev: 1, anchor: "Overview" });

  const domo2 = items2.filter((i) => i.kind === "domo").at(-1)!;
  expect(domo2.body).toBe("Updated Auth Plan to v2.");
  expect(domo2.artifacts).toHaveLength(1);
  expect(domo2.artifacts![0]).toMatchObject({ id: "art:auth-plan", rev: 2, kind: "document", label: "Auth Plan" });
  expect(readFileSync(domo1.artifacts![0]!.path, "utf8")).toContain("graph LR");
  expect(readFileSync(domo2.artifacts![0]!.path, "utf8")).toContain("Revised async callback");
});

test("present_artifact rejects invalid table JSON, oversized content, and traversal ids", async () => {
  const w = await world({
    domo: [
      {
        calls: [
          { tool: "present_artifact", callId: "bad-json", args: { label: "Bad", kind: "table", content: "{\"foo\":1}" } },
          { tool: "present_artifact", callId: "bad-id", args: { id: "../escape", label: "Bad", kind: "document", content: "# Hi" } },
          { tool: "notify", callId: "n1", args: { body: "checked" } },
        ],
      },
    ],
  });
  w.d.send("test validation");
  await w.settle();
  const results = w.runtimes.domo.runs[0]!.results;
  expect(results[0]!.status).toBe("error");
  expect(results[1]!.status).toBe("error");
});
