import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { appServerArgv } from "../src/codex/args.ts";

const config = (denyPaths: string[]) => ({ codexBin: "codex", codexHome: "/w/.codex-home", model: "gpt-5.6-luna", effort: "high" as const, denyPaths });

/** The value of each `-c key=value` override, parsed as codex parses it: as TOML. */
function overrides(argv: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  argv.forEach((a, i) => {
    if (a !== "-c") return;
    const kv = argv[i + 1]!;
    const eq = kv.indexOf("=");
    out[kv.slice(0, eq)] = (Bun.TOML.parse(`v = ${kv.slice(eq + 1)}`) as { v: unknown }).v;
  });
  return out;
}

test("read-root and workspace-confined write access is granted under domo profile while every deny path and codex home is denied", () => {
  const fs = overrides(appServerArgv(config(["/Users/me/.domo", "/w/domo"])))["permissions.domo.filesystem"] as Record<string, string>;
  expect(fs).toEqual({
    ":root": "read",
    ":workspace_roots": "write",
    ":tmpdir": "write",
    "/Users/me/.domo": "deny",
    "/w/domo": "deny",
    "/w/.codex-home": "deny",
    [`${homedir()}/.codex`]: "deny",
  });
});

test("a deny path with quotes, backslashes or spaces survives TOML quoting intact", () => {
  const odd = `/Users/me/we"ird \\dir/ok`;
  const fs = overrides(appServerArgv(config([odd])))["permissions.domo.filesystem"] as Record<string, string>;
  expect(fs[odd]).toBe("deny");
});

test("the profile, network table, approval_policy=never, model and isolation flags are pinned", () => {
  const argv = appServerArgv(config([]));
  expect(argv.slice(0, 2)).toEqual(["codex", "app-server"]);
  expect(overrides(argv)).toEqual({
    default_permissions: "domo",
    "permissions.domo.filesystem": expect.objectContaining({
      ":root": "read",
      ":workspace_roots": "write",
      ":tmpdir": "write",
    }),
    "permissions.domo.network": { enabled: true },
    approval_policy: "never",
    model: "gpt-5.6-luna",
    model_reasoning_effort: "high",
    mcp_servers: {},
    web_search: "disabled",
  });
  expect(overrides(argv)).not.toHaveProperty("sandbox_mode");
  const flags = argv.flatMap((a, i) => (a.startsWith("--") ? [`${a} ${argv[i + 1]}`] : []));
  expect(flags).toEqual(["--disable apps", "--disable plugins"]);
});

test("the user's own codex home is denied too when CODEX_HOME moves it", () => {
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = "/Users/me/elsewhere/codex";
  try {
    const fs = overrides(appServerArgv(config([])))["permissions.domo.filesystem"] as Record<string, string>;
    expect(fs["/Users/me/elsewhere/codex"]).toBe("deny");
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
  }
});

test("an unset model pins none, leaving codex's own default", () => {
  const { model: _, ...unset } = config([]);
  expect(Object.keys(overrides(appServerArgv(unset)))).not.toContain("model");
  expect(overrides(appServerArgv(config([]))).model).toBe("gpt-5.6-luna");
});

test("an unset effort pins none, leaving the model's own default", () => {
  const { effort: _, ...unset } = config([]);
  expect(Object.keys(overrides(appServerArgv(unset)))).not.toContain("model_reasoning_effort");
});
