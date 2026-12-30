import { expect, open, test } from "nsh/test";
import { readDraft, toConfig, validate } from "../configuration";

const desktop = { width: 1120, height: 1040, platform: "macos" } as const;
const entry = "../../App.tsx";

test("provider selection, classifier and key variables persist while the draft is shared with Computer", async () => {
  const app = await open(entry, desktop);
  await app.press("id:nav:agents");
  await app.press("id:provider-0-trigger");
  await app.press("text:openai");
  expect(app.value("id:key-env:domo")).toBe("OPENAI_API_KEY");
  expect(app.texts()).toContain("gpt-5.2");
  await app.press("id:classifier-switch");
  await app.press("id:provider-2-trigger");
  await app.press("text:google");
  expect(app.value("id:key-env:classifier")).toBe("GEMINI_API_KEY");
  await app.press("id:nav:settings");
  await app.press("id:settings-cat:computer");
  await app.press("id:mcp-switch");
  await app.clear("id:workspacesDir");
  await app.press("id:settings-save");
  expect(app.texts("id:settings-banner").join("")).toContain("absolute workspaces path");
  await app.type("id:workspacesDir", "/sandbox");
  await app.press("id:settings-save");
  await app.waitFor("text:Settings saved");
  expect(app.shows("id:settings-save")).toBe(false);
  await app.press("id:settings-close");
  await app.press("id:nav:chat");
  await app.press("id:nav:agents");
  expect(app.value("id:key-env:classifier")).toBe("GEMINI_API_KEY");
  await app.press("id:classifier-switch");
  await app.press("id:agents-save");
  expect(app.shows("id:key-env:classifier")).toBe(false);
});

test("Vault writes only its own field, clears it, retains a pending model change and confirms removal", async () => {
  const app = await open(entry, desktop);
  await app.press("id:nav:agents");
  await app.press("id:classifier-switch");
  await app.press("id:setup-keys");
  const field = "id:vault-value:ANTHROPIC_API_KEY";
  await app.type(field, "dummy-value");
  await app.press("id:vault-save:ANTHROPIC_API_KEY");
  await app.waitFor("text:Vault updated");
  expect(app.value(field)).toBe("");
  expect(JSON.stringify(app.storage()).includes("dummy-value")).toBe(false);
  const remove = "id:vault-remove:ANTHROPIC_API_KEY";
  await app.press(remove);
  expect(app.texts(remove)).toContain("Confirm removal");
  await app.press(remove);
  expect(app.shows(remove)).toBe(false);
  await app.press("id:settings-close");
  expect(app.shows("id:agents-save")).toBe(true);
});

test("new teammates can change runtimes, and only the daemon assigns workspaces", async () => {
  const app = await open(entry, { ...desktop, height: 1400 });
  await app.press("id:nav:agents");
  await app.press("id:add-teammate");
  await app.type("id:teammate:3:name", "CODER-1");
  await app.press("id:agents-save");
  expect(app.texts("id:settings-banner").join("")).toContain("unique name");
  await app.clear("id:teammate:3:name");
  await app.type("id:teammate:3:name", "编辑");
  await app.press("id:teammate-runtime:3");
  await app.press("text:codex");
  await app.waitFor("id:codex-status");
  await app.press("id:teammate-codex-effort-3-trigger");
  await app.press("text:max");
  await app.press("id:agents-save");
  await app.waitFor("text:Settings saved");
  expect(app.shows("id:teammate:3:name")).toBe(false);
  expect(app.texts("id:teammate:3:workspace").join("")).toContain("demo-3");
  await app.press("id:remove-teammate:3");
  expect(app.shows("id:teammate:3")).toBe(false);
});

for (const refuse of [true, false]) {
  test("first-run setup handles " + (refuse ? "refused settings" : "a required restart"), async () => {
    const app = await open("./SetupScene.tsx", { ...desktop, host: { params: { refuse } } });
    await app.waitFor("id:role:domo");
    await app.press("id:provider-0-trigger");
    await app.press("text:demo");
    await app.press("id:add-teammate");
    await app.type("id:teammate:1:name", "助手");
    await app.press("id:agents-save");
    if (refuse) {
      expect(app.texts("id:settings-banner").join("")).toContain("teammates.0.name");
      expect(app.value("id:teammate:1:name")).toBe("助手");
    } else {
      await app.waitFor("id:restart-required");
      expect(app.shows("id:agents-save")).toBe(false);
    }
  });
}

test("managed setup restarts into the connected chat after saving", async () => {
  const app = await open("./SetupScene.tsx", { ...desktop, host: { params: { managed: true } } });
  await app.waitFor("id:role:domo");
  await app.press("id:provider-0-trigger");
  await app.press("text:demo");
  await app.press("id:add-teammate");
  await app.type("id:teammate:1:name", "助手");
  await app.press("id:agents-save");
  await app.waitFor("id:apply-restart");
  await app.press("id:apply-restart");
  await app.waitFor("id:composer");
  expect(app.shows("id:restart-required")).toBe(false);
});

test("legacy rosters, default Pi overrides and optional classifier serialize as the daemon expects", () => {
  const role = { provider: "demo", modelId: "sample" };
  const draft = readDraft({ models: { domo: role, coder: role }, coders: 2 });
  expect(validate(draft)).toBe("");
  const data = toConfig(draft);
  expect(data.teammates?.length).toBe(2);
  expect(data.teammates?.[0]?.pi).toEqual({});
  expect(data.teammates?.[0]?.model).toEqual(role);
  expect(data.models.classifier).toBe(null);
});
