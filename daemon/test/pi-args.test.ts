import { expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BRIDGE_EXTENSION_PATH, piDenyList, piProbeArgv, piRpcArgv, sandboxedPiArgv } from "../src/harnesses/pi/args.ts";

test("piRpcArgv inherits local ~/.pi configuration while injecting Domo's bridge flags and optional model/thinking", () => {
  const argv = piRpcArgv({
    piBin: "/usr/local/bin/pi",
    sessionDir: "/w/.pi-sessions/coder-1",
    workspace: "/w/agents/coder-1",
    nonce: "nonce-123",
    denyDirs: ["/domo-home", "/w/domo"],
    appendSystemPrompt: "Follow workspace rules.",
    model: "radius/balanced",
    thinking: "high",
  });

  expect(argv).toContain("--mode");
  expect(argv).toContain("rpc");
  expect(argv).toContain("--session-dir");
  expect(argv).toContain("/w/.pi-sessions/coder-1");
  expect(argv).toContain("--no-themes");
  expect(argv).toContain("-e");
  expect(argv).toContain(BRIDGE_EXTENSION_PATH);
  expect(argv).toContain("--domo-bridge-nonce");
  expect(argv).toContain("nonce-123");
  expect(argv).toContain("--model");
  expect(argv).toContain("radius/balanced");
  expect(argv).toContain("--thinking");
  expect(argv).toContain("high");

  // Inherits local ~/.pi extensions, skills, and MCP servers in live worker mode.
  expect(argv).not.toContain("--no-extensions");
  expect(argv).not.toContain("--no-skills");
  expect(argv).not.toContain("--no-mcp");
});

test("piDenyList blocks domo/codex homes while leaving ~/.pi readable, and sandboxedPiArgv confines writes on macOS", () => {
  const prev = process.env.CODEX_HOME;
  process.env.CODEX_HOME = "/custom/codex-home";
  try {
    const deny = piDenyList(["/domo-home", "/w/domo"], "/w/.codex-home");
    expect(deny).toEqual([
      resolve("/domo-home"),
      resolve("/w/domo"),
      resolve("/w/.codex-home"),
      resolve(join(homedir(), ".codex")),
      resolve("/custom/codex-home"),
    ]);
    expect(deny).not.toContain(resolve(join(homedir(), ".pi")));

    const wrapped = sandboxedPiArgv(["pi", "--mode", "rpc"], {
      workspace: "/w/agents/coder-1",
      sessionDir: "/w/.pi-sessions/coder-1",
      denyDirs: deny,
    });
    if (process.platform === "darwin") {
      expect(wrapped[0]).toBe("/usr/bin/sandbox-exec");
      expect(wrapped[1]).toBe("-p");
      expect(wrapped[2]).toContain('(subpath "/w/agents/coder-1")');
      expect(wrapped[2]).toContain('(subpath "/w/.pi-sessions/coder-1")');
      expect(wrapped[2]).toContain(`(subpath "${tmpdir().replace(/\\/g, "\\\\")}")`);
      expect(wrapped[2]).toContain('(deny file-read* file-write* (subpath "/domo-home")');
    } else {
      expect(wrapped).toEqual(["pi", "--mode", "rpc"]);
    }
  } finally {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
  }
});

test("piProbeArgv uses non-persistent no-mcp RPC flags for fast model discovery", () => {
  expect(piProbeArgv("/bin/pi")).toEqual(["/bin/pi", "--mode", "rpc", "--no-session", "--no-themes", "--no-mcp"]);
});
