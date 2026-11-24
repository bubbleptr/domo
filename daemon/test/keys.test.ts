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

test("configKeyNames includes only canonical pi-ai API key env vars when apiKeyEnv is omitted", () => {
  const base = {
    home: "/tmp/domo",
    workspacesDir: "/tmp/domo-ws",
    teammates: [{ name: "coder-1", runtime: "pi" as const }],
    coders: 1,
    debounceMs: DEFAULTS.debounceMs,
    rollover: DEFAULTS.rollover,
    experimental: { ...DEFAULTS.experimental },
    coderRuntime: "pi" as const,
    pi: {},
    codex: { ...DEFAULTS.codex },
  };
  expect(
    configKeyNames({
      ...base,
      models: {
        domo: { provider: "google", modelId: "gemini-3.1-pro-preview" },
        classifier: { provider: "google-vertex", modelId: "gemini-2.5-flash" },
      },
    }),
  ).toEqual(["GEMINI_API_KEY", "GOOGLE_CLOUD_API_KEY"]);

  // Anthropic must not demand ANTHROPIC_AUTH_TOKEN or ANTHROPIC_OAUTH_TOKEN in launchd/env.
  expect(
    configKeyNames({
      ...base,
      models: { domo: { provider: "anthropic", modelId: "claude-haiku-5-5" } },
    }),
  ).toEqual(["ANTHROPIC_API_KEY"]);

  // Providers without a pi-ai env API key (e.g. AWS SDK/IAM) must not synthesize a mandatory env variable.
  expect(
    configKeyNames({
      ...base,
      models: { domo: { provider: "amazon-bedrock", modelId: "amazon.nova-lite-v1:0" } },
    }),
  ).toEqual([]);
});
