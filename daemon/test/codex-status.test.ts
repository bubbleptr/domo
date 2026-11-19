import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chatgptTokenBroker } from "../src/codex/broker.ts";
import { codexStatus, findCodex, modelCatalog } from "../src/codex/status.ts";
import { DEFAULTS, type CodexConfig } from "../src/config.ts";
import type { Spawn } from "../src/codex/rpc.ts";
import { FakeCodex, NEVER } from "./codex-fake.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** An executable at a temp path that starts with `shebang`. */
function executable(shebang: string): string {
  const dir = mkdtempSync(join(tmpdir(), "domo-codex-bin-"));
  dirs.push(dir);
  const bin = join(dir, "codex");
  writeFileSync(bin, `${shebang}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

const model = (id: string, o: { isDefault?: boolean; hidden?: boolean } = {}) => ({ id, model: id, hidden: o.hidden ?? false, isDefault: o.isDefault ?? false });

/** An app-server that knows the user's account and lists models, two pages long. */
function codex(account: unknown) {
  const fake = new FakeCodex();
  fake.handlers["account/read"] = () => ({ account, requiresOpenaiAuth: true });
  fake.handlers["model/list"] = (p) =>
    p.cursor === "2"
      ? { data: [model("gpt-5.6-luna"), model("secret", { hidden: true })], nextCursor: null }
      : { data: [model("gpt-6-astra", { isDefault: true })], nextCursor: "2" };
  return fake;
}

function setup(o: { config?: Partial<CodexConfig>; account?: unknown; spawn?: Spawn; keys?: string[] } = {}) {
  const fakes: FakeCodex[] = [];
  const spawn: Spawn =
    o.spawn ??
    (() => {
      const f = codex(o.account === undefined ? { type: "chatgpt", email: "me@example.com", planType: "plus" } : o.account);
      fakes.push(f);
      return f;
    });
  const bin = executable("#!/bin/sh");
  let now = 0;
  let broker: ReturnType<typeof chatgptTokenBroker> | null = null;
  const status = codexStatus({
    settings: () => ({ ...DEFAULTS.codex, bin, ...o.config }),
    keySet: (name) => (o.keys ?? []).includes(name),
    broker: (codexBin) => (broker ??= chatgptTokenBroker({ codexBin, spawn })),
    catalog: (codexBin) => modelCatalog({ codexBin, spawn }),
    now: () => now,
  });
  return { status, fakes, advance: (ms: number) => (now += ms) };
}

test("with a ChatGPT login, codex is ready on the user's plan with its visible models, and no email leaves", async () => {
  const { status } = setup();
  const s = await status.get();
  expect(s).toEqual({ status: "ready", plan: "plus", models: ["gpt-6-astra", "gpt-5.6-luna"], defaultModel: "gpt-6-astra" });
  expect(JSON.stringify(s)).not.toContain("example.com");
});

test("without a ChatGPT login codex is not logged in, and says how to log in", async () => {
  const { status } = setup({ account: null });
  expect(await status.get()).toMatchObject({ status: "not_logged_in", detail: expect.stringContaining("codex login"), models: ["gpt-6-astra", "gpt-5.6-luna"] });
});

test("a binary that is not there, or whose node is not on PATH, is not found; a spawn that fails is too", async () => {
  expect(findCodex("/nope/codex")).toEqual({ problem: expect.stringContaining("/nope/codex") });
  const shim = executable("#!/usr/bin/env node");
  expect(findCodex(shim, "/usr/bin:/bin")).toEqual({ problem: expect.stringContaining("node") });
  const node = Bun.which("node");
  if (node) expect(findCodex(shim, `${dirname(node)}:/usr/bin:/bin`)).toEqual({ bin: shim });

  const { status } = setup({ config: { bin: "/nope/codex" } });
  expect(await status.get()).toMatchObject({ status: "not_found", detail: expect.stringContaining("/nope/codex"), models: [], defaultModel: null });

  const broken = setup({
    spawn: () => {
      throw Object.assign(new Error("ENOENT: no such file or directory, posix_spawn"), { code: "ENOENT" });
    },
  });
  expect(await broken.status.get()).toMatchObject({ status: "not_found", detail: expect.stringContaining("ENOENT") });
});

test("with an API key, codex is ready once the key is set; the models come from a catalog on an empty home", async () => {
  const unset = setup({ config: { auth: "apiKey", apiKeyEnv: "CODEX_KEY" }, account: null });
  expect(await unset.status.get()).toMatchObject({ status: "not_logged_in", detail: expect.stringContaining("CODEX_KEY"), models: ["gpt-6-astra", "gpt-5.6-luna"] });
  expect(unset.fakes[0]!.calls("account/read")).toEqual([]);
  expect(unset.fakes[0]!.closed).toBe(true);

  const set = setup({ config: { auth: "apiKey", apiKeyEnv: "CODEX_KEY" }, keys: ["CODEX_KEY"] });
  expect(await set.status.get()).toEqual({ status: "ready", models: ["gpt-6-astra", "gpt-5.6-luna"], defaultModel: "gpt-6-astra" });
});

test("a status is kept for ten seconds, or until it is invalidated", async () => {
  const { status, fakes, advance } = setup();
  await status.get();
  await status.get();
  expect(fakes[0]!.calls("account/read")).toHaveLength(1);
  advance(10_001);
  await status.get();
  expect(fakes[0]!.calls("account/read")).toHaveLength(2);
  status.invalidate();
  await status.get();
  expect(fakes[0]!.calls("account/read")).toHaveLength(3);
});

test("an app-server that answers with an error makes an error status, never a throw", async () => {
  const { status: s, fakes } = setup();
  await s.get();
  fakes[0]!.handlers["account/read"] = () => {
    throw { code: -32000, message: "boom" };
  };
  s.invalidate();
  expect(await s.get()).toMatchObject({ status: "error", detail: expect.stringContaining("boom"), models: [], defaultModel: null });
});

test("a catalog app-server that never answers is closed when the probe times out, and its home removed", async () => {
  const fake = new FakeCodex();
  fake.handlers.initialize = () => NEVER;
  let home = "";
  const status = codexStatus({
    settings: () => ({ ...DEFAULTS.codex, auth: "apiKey", apiKeyEnv: "CODEX_KEY", bin: executable("#!/bin/sh") }),
    keySet: () => true,
    broker: () => {
      throw new Error("no broker under an API key");
    },
    catalog: (codexBin, signal) =>
      modelCatalog({
        codexBin,
        signal,
        spawn: (_argv, env) => ((home = env.CODEX_HOME!), fake),
      }),
    timeoutMs: 50,
  });
  expect(await status.get()).toMatchObject({ status: "error", detail: expect.stringContaining("did not answer") });
  expect(fake.closed).toBe(true);
  expect(home).not.toBe("");
  expect(existsSync(home)).toBe(false);
});
