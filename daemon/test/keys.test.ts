import { expect, test } from "bun:test";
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
