import { expect, test } from "bun:test";
import { configKeyNames, DEFAULTS } from "../src/config.ts";
import { roleKey } from "../src/main.ts";

test("a role naming no key variable gets its provider's own from the shell or env file, which domod may have taken out of its environment", () => {
  // Codex logs in with OPENAI_API_KEY, so domod removed it from process.env; domo on openai names no variable.
  const env = { OPENAI_API_KEY: "sk-openai", ANTHROPIC_AUTH_TOKEN: "bearer-only", ANTHROPIC_API_KEY: "sk-ant" };
  delete process.env.OPENAI_API_KEY;
  expect(roleKey({ provider: "openai", modelId: "gpt-5.2" }, env)).toBe("sk-openai");
  // As pi-ai picks it: an auth token goes as a bearer header, never as the API key.
  expect(roleKey({ provider: "anthropic", modelId: "x" }, env)).toBe("sk-ant");
  expect(roleKey({ provider: "deepseek", modelId: "x" }, env)).toBeUndefined();
  expect(roleKey({ provider: "openai", modelId: "x", apiKeyEnv: "MY_KEY" }, { ...env, MY_KEY: "sk-mine" })).toBe("sk-mine");
});

test("configKeyNames includes canonical provider env vars when apiKeyEnv is omitted", () => {
  const names = configKeyNames({
    home: "/tmp/domo",
    workspacesDir: "/tmp/domo-ws",
    teammates: [{ name: "coder-1", runtime: "pi" }],
    coders: 1,
    debounceMs: DEFAULTS.debounceMs,
    rollover: DEFAULTS.rollover,
    models: {
      domo: { provider: "google", modelId: "gemini-3.1-pro-preview" },
      classifier: { provider: "google-vertex", modelId: "gemini-2.5-flash" },
    },
    coderRuntime: "pi",
    pi: {},
    codex: { ...DEFAULTS.codex },
  });
  expect(names).toEqual(["GEMINI_API_KEY", "GOOGLE_CLOUD_API_KEY"]);
});
