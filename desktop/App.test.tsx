import { expect, open, test } from "nsh/test";
import { fixtureTransport } from "./src/fixture";
import type { StateSnapshot } from "../daemon/src/protocol.ts";

const desktop = { width: 1060, height: 760, platform: "macos" } as const;
const reply = "id:reply-input:call:q1";

test("project selection filters Tasks but not Inbox, and open tasks prevent archiving", async () => {
  const app = await open("./App.tsx", desktop);
  await app.waitFor(reply);
  await app.press("id:project-picker");
  await app.press("text:Domo");
  await app.press("id:nav:tasks");
  await app.waitFor("id:task-project:task:c57a3762 >> text:Domo");
  expect(app.shows("id:task:task:f20c258b")).toBe(false);
  expect(app.shows("id:tasks-filter")).toBe(false);
  await app.press("id:project-picker");
  await app.press("text:归档项目");
  await app.waitFor("text:无法归档：请先完成或丢弃未结任务，并确认项目信息是最新的。");
  expect(app.shows("id:project-picker >> text:Domo")).toBe(true);
  await app.press("id:error-close");
  await app.press("id:nav:inbox");
  expect(app.shows("id:inbox-review:task:c57a3762")).toBe(true);
  expect(app.shows(reply)).toBe(true);
});

test("unassigned filter and claim follow task updates across board and narrow list", async () => {
  const app = await open("./App.tsx", desktop);
  await app.press("id:nav:tasks");
  await app.waitFor("id:task-project:task:c57a3762 >> text:Domo");
  expect(app.shows("id:assign:task:c57a3762")).toBe(false);
  expect(app.shows("id:task-project:task:f20c258b >> text:未归属")).toBe(true);
  await app.press("id:tasks-filter/segment1");
  expect(app.shows("id:task:task:c57a3762")).toBe(false);
  await app.press("id:assign:task:f20c258b");
  await app.press("text:Domo");
  await app.waitFor("id:task:task:f20c258b", { state: "gone" });
  await app.press("id:tasks-filter/segment0");
  await app.setViewport(620, 760);
  await app.waitFor("id:tasks >> id:task-project:task:f20c258b >> text:Domo");
  expect(app.shows("id:assign:task:f20c258b")).toBe(false);
});

test("fixture assignment retries are idempotent and cannot move an assigned work item", async () => {
  const client = fixtureTransport();
  const state = await client.request<StateSnapshot>("GET", "/state");
  const workItemId = state.tasks.find(t => !t.projectId)!.workItemId;
  const projectId = state.projects![0]!.id;
  const assign = (id: string) => client.request("POST", `/projects/${id}/assign`, { workItemId });
  expect(await assign(projectId)).toEqual({ workItemId, projectId });
  expect(await assign(projectId)).toEqual({ workItemId, projectId });
  const other = await client.request<{ id: string }>("POST", "/projects", { name: "Other" });
  expect(await assign(other.id).catch(e => e.message)).toBe("domod HTTP 409");
});

test("a project name conflict keeps the draft and leaves global chat intact", async () => {
  const app = await open("./App.tsx", desktop);
  await app.waitFor(reply);
  await app.type("id:composer", "Keep this draft");
  await app.press("id:project-picker");
  await app.press("text:新建项目…");
  await app.type("id:project-name", "Domo");
  await app.type("id:project-description", "Notes");
  await app.press("id:project-save");
  await app.waitFor("text:名称已占用或项目已变更。请换名或重新打开配置。");
  expect(app.value("id:project-description")).toBe("Notes");
  await app.press("id:project-cancel");
  await app.press("id:project-picker");
  await app.press("text:Domo");
  await app.waitFor("id:project-picker >> text:Domo");
  await app.waitFor("id:item:6");
  expect(app.shows("id:project-context")).toBe(false);
  expect(app.shows("id:item:1")).toBe(false);
  expect(app.shows("id:item:4")).toBe(false);
  expect(app.shows(reply)).toBe(false);
  expect(app.value("id:composer")).toBe("");
  await app.type("id:composer", "Project delivery");
  await app.submit("id:composer");
  await app.waitFor("id:item:7 >> text:Project delivery");
  expect(app.shows("id:pending-send:1")).toBe(false);
  await app.press("id:chat-task:6:task:c57a3762");
  await app.waitFor("id:task:task:c57a3762");
  await app.press("id:nav:inbox");
  await app.press("id:inbox-chat:call:q1");
  await app.waitFor("id:project-picker >> text:全部");
  expect(app.shows("id:item:6")).toBe(false);
  expect(app.shows("id:item:7")).toBe(false);
  expect(app.value("id:composer")).toBe("Keep this draft");
  expect(app.shows(reply)).toBe(true);
});

test("archiving a project cannot send its draft or staged attachments into global Chat", async () => {
  const app = await open("./App.tsx", desktop);
  await app.waitFor(reply);
  await app.type("id:composer", "Global draft");
  await app.press("id:project-picker");
  await app.press("text:新建项目…");
  await app.type("id:project-name", "Atlas");
  await app.press("id:project-save");
  await app.waitFor("text:此项目还没有消息。");
  await app.type("id:composer", "Atlas draft");
  app.onPick(() => [{ name: "notes.txt", data: new Uint8Array([65]) }]);
  await app.press("id:attach");
  await app.waitFor("id:uploaded:1");
  await app.press("id:project-picker");
  await app.press("text:归档项目");
  await app.waitFor(reply);
  expect(app.value("id:composer")).toBe("Global draft");
  expect(app.shows("id:staged")).toBe(false);
  await app.press("id:project-picker");
  await app.press("text:恢复 Atlas");
  await app.waitFor("id:uploaded:1");
  expect(app.value("id:composer")).toBe("Atlas draft");
});

test("reconnect drops stale callbacks and failed writes preserve both drafts until explicit retry", async () => {
  const app = await open("./src/RecoveryScene.tsx", { ...desktop, clock: {} });
  await app.waitFor("label:Online");
  expect(app.count("id:item:7")).toBe(1);
  await app.wait(150);
  expect(app.shows("label:Offline")).toBe(true);
  await app.wait(650);
  expect(app.shows("label:Online")).toBe(true);
  expect(app.count("id:item:7")).toBe(1);
  await app.type(reply, "Save it");
  await app.press("id:send-reply:call:q1");
  await app.waitFor("text:Failed request 1");
  expect(app.value(reply)).toBe("Save it");
  await app.press("id:error-close");
  await app.type("id:composer", "Keep the draft");
  await app.submit("id:composer");
  await app.waitFor("text:Failed request 2");
  expect(app.value("id:composer")).toBe("Keep the draft");
  await app.wait(5000);
  expect(app.shows(reply)).toBe(true);
  await app.press("id:send-reply:call:q1");
  expect(app.shows(reply)).toBe(false);
  expect(app.value("id:composer")).toBe("Keep the draft");
});

test("Enter sends one message and chat stays usable alongside an open question", async () => {
  const app = await open("./App.tsx", desktop);
  await app.waitFor(reply);
  await app.type("id:composer", "再检查一下日志");
  await app.submit("id:composer");
  await app.waitFor("id:item:7");
  expect(app.texts("id:item:7")).toContain("再检查一下日志");
  expect(app.value("id:composer")).toBe("");
  await app.submit("id:composer");
  expect(app.shows("id:item:8")).toBe(false);
  expect(app.shows(reply)).toBe(true);
  await app.press("id:project-picker");
  await app.press("text:Domo");
  await app.waitFor("id:chat-complete:task:c57a3762");
  await app.press("id:chat-complete:task:c57a3762");
  await app.press("id:nav:inbox");
  expect(app.shows("id:inbox-review:task:c57a3762")).toBe(false);
  expect(app.shows(reply)).toBe(true);
});

test("Chat, Tasks and Inbox share the draft and resolve a decision only once", async () => {
  const app = await open("./App.tsx", desktop);
  await app.waitFor(reply);
  await app.submit(reply);
  expect(app.shows(reply)).toBe(true);
  await app.type(reply, "Keep the cache");
  await app.press("id:nav:tasks");
  await app.press("id:expand:task:f20c258b");
  await app.press("id:task-reply:task:f20c258b");
  await app.waitFor(reply);
  expect(app.count(reply)).toBe(1);
  expect(app.value(reply)).toBe("Keep the cache");
  await app.press("id:nav:inbox");
  expect(app.value(reply)).toBe("Keep the cache");
  await app.press("id:send-reply:call:q1");
  expect(app.shows("id:inbox-decision:call:q1")).toBe(false);
  await app.press("id:nav:chat");
  expect(app.shows(reply)).toBe(false);
});

test("theme choice, keyboard settings and the chat draft survive the dialog", async () => {
  const app = await open("./App.tsx", desktop);
  await app.type("id:composer", "First");
  await app.keyboard.press("mod+,");
  await app.waitFor("id:theme-picker");
  expect(app.texts()).toContain("Default");
  expect(app.texts()).toContain("Follows system appearance");
  expect(app.shows("id:theme:warmPaper")).toBe(false);
  expect(app.shows("id:theme:monochrome")).toBe(false);
  for (const theme of ["pixelGlow", "aqua", "default"]) {
    await app.press("id:theme:" + theme);
    expect(app.storage().theme).toBe(theme);
    expect(app.layout("id:theme:default")?.height).toBe(theme === "default" ? 28 : 26);
    expect(app.viewStyle("id:composer-box")?.cornerRadii?.[0]).toBe(theme === "default" ? 22 : 24);
  }
  await app.press("id:send-key:commandEnter");
  expect(app.storage().sendKey).toBe("commandEnter");
  await app.press("id:settings-cat:computer");
  await app.waitFor("text:Demo · local fixture");
  await app.press("id:settings-cat:vault");
  await app.waitFor("text:Saved");
  expect(app.texts()).toContain("Missing");
  await app.press("id:settings-close");
  await app.waitFor("id:composer");
  expect(app.value("id:composer")).toBe("First");
  expect(app.viewStyle("id:send")?.cornerRadii?.[0]).toBe(16);
  expect(app.layout(reply)?.height).toBe(32);
  await app.submit("id:composer");
  await app.type("id:composer", "Second");
  expect(app.value("id:composer")).toBe("First\nSecond");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:item:7");
  expect(app.value("id:composer")).toBe("");
});

test("old system themes open as Default and can be replaced", async () => {
  for (const theme of ["monochrome", "warmPaper"]) {
    const app = await open("./App.tsx", { ...desktop, storage: { theme } });
    await app.press("id:nav:settings");
    await app.waitFor("text:Follows system appearance");
    await app.press("id:theme:default");
    expect(app.storage().theme).toBe("default");
  }
});

test("a cold launch restores appearance and keeps navigation usable at compact width", async () => {
  const app = await open("./App.tsx", { ...desktop, storage: { theme: "aqua", sendKey: "commandEnter" } });
  await app.press("id:nav:settings");
  await app.waitFor("text:Always light");
  expect(app.texts()).toContain("Return starts a new line.");
  await app.press("id:settings-close");
  await app.setViewport(390, 760);
  expect(app.layout("id:send")?.clipped).toBe(false);
  await app.press("id:nav:agents");
  await app.waitFor("text:coder-1");
  expect(app.texts()).toContain("coder-2");
  await app.press("id:nav:chat");
  expect(app.layout(reply)?.clipped).toBe(false);
});
