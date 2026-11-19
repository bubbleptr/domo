import { expect, test } from "bun:test";
import { chatgptTokenBroker } from "../src/codex/broker.ts";
import { FakeCodex } from "./codex-fake.ts";

const jwt = (claims: unknown) => ["{}", JSON.stringify(claims), "sig"].map((p) => Buffer.from(p).toString("base64url")).join(".");

function setup(authToken: string | null) {
  const fake = new FakeCodex();
  fake.handlers.getAuthStatus = () => ({ authMethod: "chatgpt", authToken, requiresOpenaiAuth: true });
  const spawned: { argv: string[]; env: Record<string, string> }[] = [];
  const broker = chatgptTokenBroker({
    codexBin: "codex",
    spawn: (argv, env) => {
      spawned.push({ argv, env });
      return fake;
    },
  });
  return { fake, spawned, broker };
}

test("the broker reads the user's own login lazily and hands out its access token with the account from its claims", async () => {
  const token = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1", chatgpt_plan_type: "plus" } });
  const { fake, spawned, broker } = setup(token);
  expect(spawned).toEqual([]);

  expect(await broker.tokens({ refresh: false })).toEqual({ accessToken: token, chatgptAccountId: "acct-1", chatgptPlanType: "plus" });
  await broker.tokens({ refresh: true });
  expect(fake.calls("getAuthStatus")).toEqual([
    { includeToken: true, refreshToken: false },
    { includeToken: true, refreshToken: true },
  ]);
  expect(spawned).toHaveLength(1);
  expect(spawned[0]!.env).not.toHaveProperty("OPENAI_API_KEY");

  await broker.stop();
  expect(fake.closed).toBe(true);
});

test("without a ChatGPT login the broker fails with a reason, not an empty token", async () => {
  const { broker } = setup(null);
  await expect(broker.tokens({ refresh: false })).rejects.toThrow(/not logged in/);
});
