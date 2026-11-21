import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import domoBridgeExtension from "../src/harnesses/pi/bridge-extension.mjs";
import { sandboxedPiArgv } from "../src/harnesses/pi/args.ts";

const dirs: string[] = [];
function tempDir(prefix: string) {
  const d = mkdtempSync(prefix);
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("bridge-extension registers submit_for_review/ask_user and blocks protected paths & outside writes via tool_call", async () => {
  const root = tempDir("/var/tmp/domo-bridge-");
  const workspace = join(root, "ws");
  const domoHome = join(root, "domo-home");
  const outside = join(root, "outside");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(domoHome, { recursive: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(domoHome, join(workspace, "home-link"));

  const flags = new Map<string, string>();
  const tools = new Map<string, any>();
  const handlers: Record<string, (ev: any, ctx: any) => any> = {};

  const api = {
    registerFlag(name: string, opts: { default?: string }) {
      flags.set(name, opts.default ?? "");
    },
    getFlag(name: string) {
      return flags.get(name);
    },
    registerTool(def: any) {
      tools.set(def.name, def);
    },
    on(ev: string, fn: (ev: any, ctx: any) => any) {
      handlers[ev] = fn;
    },
  };

  domoBridgeExtension(api as any);
  flags.set("domo-bridge-nonce", "nonce-xyz");
  flags.set("domo-workspace", workspace);
  flags.set("domo-deny-dirs", JSON.stringify([domoHome]));

  expect([...tools.keys()].sort()).toEqual(["ask_user", "submit_for_review"]);

  const uiCalls: any[] = [];
  const ctx = {
    cwd: workspace,
    ui: {
      async input(title: string, placeholder: string) {
        uiCalls.push({ title, placeholder });
        return JSON.stringify({ status: "ok", text: "bridge-ok" });
      },
    },
  };
  const ctRes = await tools.get("submit_for_review").execute("call-1", { summary: "done" }, undefined, undefined, ctx);
  expect(ctRes.content[0].text).toBe("bridge-ok");
  expect(uiCalls[0]).toEqual({
    title: "__domo_bridge__:nonce-xyz",
    placeholder: JSON.stringify({ tool: "submit_for_review", callId: "call-1", args: { summary: "done" } }),
  });

  const guard = handlers.tool_call!;
  expect(guard({ toolName: "read", input: { path: `${domoHome}/env` } }, ctx)).toMatchObject({ block: true });
  expect(guard({ toolName: "read", input: { path: "home-link/domo.db" } }, ctx)).toMatchObject({ block: true });
  expect(guard({ toolName: "read", input: { path: join(homedir(), ".pi", "agent", "auth.json") } }, ctx)).toMatchObject({ block: true });
  expect(guard({ toolName: "bash", input: { command: `cat ${domoHome}/env` } }, ctx)).toMatchObject({ block: true });
  expect(guard({ toolName: "bash", input: { command: "cat ~/.pi/agent/auth.json" } }, ctx)).toMatchObject({ block: true });
  expect(guard({ toolName: "write", input: { path: `${outside}/x.txt`, content: "nope" } }, ctx)).toMatchObject({ block: true });
  expect(guard({ toolName: "bash", input: { command: "ls", cwd: outside } }, ctx)).toMatchObject({ block: true });
  expect(guard({ toolName: "bash", input: { command: `touch ${outside}/escaped.txt` } }, ctx)).toMatchObject({ block: true });

  expect(guard({ toolName: "write", input: { path: "src/app.ts", content: "ok" } }, ctx)).toBeUndefined();
  expect(guard({ toolName: "bash", input: { command: "bun test" } }, ctx)).toBeUndefined();
  expect(guard({ toolName: "submit_for_review", input: { summary: "done" } }, ctx)).toBeUndefined();
});

test("sandboxedPiArgv enforces OS Seatbelt confinement on macOS (read-only fake ~/.pi, blocked domo home, workspace-confined writes)", () => {
  if (process.platform !== "darwin") return;
  const root = tempDir("/var/tmp/domo-pi-sbx-");
  const ws = join(root, "ws");
  const sessionDir = join(root, "sessions");
  const domoHome = join(root, "domo-home");
  const fakePiHome = join(root, "fake-pi");
  const outside = join(root, "outside");
  for (const d of [ws, sessionDir, domoHome, fakePiHome, outside]) mkdirSync(d, { recursive: true });
  writeFileSync(join(domoHome, "secret.txt"), "DOMO_SECRET");
  writeFileSync(join(fakePiHome, "settings.json"), '{"defaultProvider":"radius"}');

  const script = [
    `const fs = require("fs");`,
    `fs.writeFileSync(${JSON.stringify(join(ws, "ok.txt"))}, "ws");`,
    `fs.writeFileSync(${JSON.stringify(join(sessionDir, "s.jsonl"))}, "sess");`,
    `const piCfg = fs.readFileSync(${JSON.stringify(join(fakePiHome, "settings.json"))}, "utf8");`,
    `let blockedPiWrite = false; try { fs.writeFileSync(${JSON.stringify(join(fakePiHome, "tamper.json"))}, "x"); } catch { blockedPiWrite = true; }`,
    `let blockedOutWrite = false; try { fs.writeFileSync(${JSON.stringify(join(outside, "bad.txt"))}, "x"); } catch { blockedOutWrite = true; }`,
    `let blockedHomeRead = false; try { fs.readFileSync(${JSON.stringify(join(domoHome, "secret.txt"))}, "utf8"); } catch { blockedHomeRead = true; }`,
    `console.log(JSON.stringify({ hasPiCfg: piCfg.includes("radius"), blockedPiWrite, blockedOutWrite, blockedHomeRead }));`,
  ].join("\n");

  const argv = sandboxedPiArgv([process.execPath, "-e", script], {
    workspace: ws,
    sessionDir,
    denyDirs: [domoHome],
  });
  const res = Bun.spawnSync(argv, { cwd: ws, stdout: "pipe", stderr: "pipe" });
  expect(res.exitCode).toBe(0);
  expect(JSON.parse(res.stdout.toString("utf8").trim())).toEqual({
    hasPiCfg: true,
    blockedPiWrite: true,
    blockedOutWrite: true,
    blockedHomeRead: true,
  });
  expect(readFileSync(join(ws, "ok.txt"), "utf8")).toBe("ws");
  expect(readFileSync(join(sessionDir, "s.jsonl"), "utf8")).toBe("sess");
  expect(existsSync(join(outside, "bad.txt"))).toBe(false);
  expect(existsSync(join(fakePiHome, "tamper.json"))).toBe(false);
});
