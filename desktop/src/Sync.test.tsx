import { expect, open, test } from "nsh/test";

const scene = (mode: string) => open("./SyncScene.tsx", {
  platform: "macos", width: 1060, height: 850, clock: {}, host: { params: { mode } },
});

test("project configuration shows current availability while cards show dispatch status", async () => {
  const app = await open("./ProjectScene.tsx", { platform: "macos", width: 1060, height: 760 });
  await app.press("id:nav:tasks");
  for (const status of ["已带入约束", "未带入约束", "约束已截断"]) await app.waitFor("text:" + status);
  for (const [name, message] of [["Atlas", "目录可用 · 约束文档可用"], ["Docs", "目录可用 · 约束文档不可用，请重新指定文档。"],
    ["Archive", "目录离线。请重新指定目录，或保留原路径。"]]) {
    await app.press("id:project-picker");
    await app.press("text:" + name);
    await app.press("id:project-picker");
    await app.press("text:配置项目…");
    await app.waitFor("text:" + message);
    await app.press("id:project-cancel");
  }
});

test("Inbox feedback follows the delivered task even when another project is selected", async () => {
  const app = await scene("project-delivery");
  await app.waitFor("label:Online");
  await app.press("id:project-picker");
  await app.press("text:Atlas");
  await app.press("id:nav:inbox");
  await app.press("id:artifact:task:12345678:0");
  await app.type("id:artifact-feedback", "Revise this");
  await app.press("id:artifact-send");
  await app.press("id:stage-close");
  await app.press("id:nav:chat");
  await app.press("id:project-picker");
  await app.press("text:Boreal");
  await app.waitFor("id:reference:31");
});

test("Show in Chat opens a project decision in its own conversation, not global Chat", async () => {
  const app = await scene("project-inbox");
  await app.waitFor("label:Online");
  expect(app.shows("id:decision:plan")).toBe(false);
  await app.type("id:composer", "Global draft");
  await app.press("id:nav:inbox");
  await app.press("id:inbox-chat:plan");
  await app.waitFor("id:project-picker >> text:Boreal");
  await app.waitFor("id:item:2 >> id:decision:plan");
  expect(app.count("id:decision:plan")).toBe(1);
  expect(app.value("id:composer")).toBe("");
});

test("a historical delivery opens its target outside the task snapshot", async () => {
  const app = await scene("project-delivery");
  await app.waitFor("id:chat-task:30:task:abcd1234");
  await app.press("id:chat-task:30:task:abcd1234");
  await app.waitFor("id:task:task:abcd1234 >> text:Older");
});

test("retry after reconnect does not count live messages as overlap with pre-disconnect pages", async () => {
  const app = await scene("project-retry");
  await app.waitFor("label:Online");
  await app.press("id:project-picker");
  await app.press("text:Atlas");
  await app.waitFor("id:item:20");
  await app.wait(350);
  await app.wait(550);
  await app.waitFor("text:加载失败，重试");
  await app.wait(650);
  await app.waitFor("id:item:81");
  await app.press("id:load-earlier");
  await app.waitFor("text:Load earlier");
  await app.press("id:load-earlier");
  for (const seq of [20, 31, 32, 81]) expect(app.count("id:item:" + seq)).toBe(1);
});

test("a full mixed snapshot without global rows still pages global history", async () => {
  const app = await scene("project-window");
  await app.waitFor("id:load-earlier");
  expect(app.shows("id:item:279")).toBe(false);
  await app.press("id:load-earlier");
  await app.waitFor("text:Global head");
  await app.press("id:load-earlier");
  await app.waitFor("text:Earlier global");
  expect(app.shows("id:load-earlier")).toBe(false);
  expect(app.count("id:item:70")).toBe(1);
});

test("project pages and drafts stay local while global activity and typing continue", async () => {
  const app = await scene("project");
  await app.waitFor("text:Global command");
  await app.press("id:project-picker");
  await app.press("text:Atlas");
  await app.waitFor("text:Atlas head");
  expect(app.shows("text:Global command")).toBe(false);
  expect(app.shows("id:item:2")).toBe(false);
  await app.press("id:load-earlier");
  await app.type("id:composer", "Atlas draft");
  await app.press("id:project-picker");
  await app.press("text:Boreal");
  await app.wait(600);
  expect(app.value("id:composer")).toBe("");
  expect(app.shows("text:Earlier Atlas")).toBe(false);
  expect(app.shows("id:chat-typing")).toBe(false);
  await app.press("id:project-picker");
  await app.press("text:Atlas");
  expect(app.value("id:composer")).toBe("Atlas draft");
  expect(app.shows("text:Earlier Atlas")).toBe(true);
  expect(app.shows("id:load-earlier")).toBe(false);
  await app.press("id:project-picker");
  await app.press("text:全部");
  expect(app.shows("id:chat-typing")).toBe(true);
  expect(app.shows("text:Earlier Atlas")).toBe(false);
});

test("delayed upload and failed send restore the attachment only to the original scope", async () => {
  const app = await scene("project");
  await app.waitFor("label:Online");
  await app.press("id:project-picker");
  await app.press("text:Atlas");
  app.onPick(() => [{ name: "review.txt", data: new Uint8Array([65]) }]);
  await app.press("id:attach");
  await app.waitFor("id:staged:1");
  await app.press("id:project-picker");
  await app.press("text:Boreal");
  await app.wait(400);
  expect(app.shows("id:staged")).toBe(false);
  await app.press("id:project-picker");
  await app.press("text:Atlas");
  await app.waitFor("id:uploaded:1");
  await app.press("id:send");
  await app.waitFor("id:pending-send:1");
  await app.press("id:project-picker");
  await app.press("text:全部");
  await app.wait(600);
  expect(app.shows("id:staged")).toBe(false);
  await app.press("id:project-picker");
  await app.press("text:Atlas");
  expect(app.shows("id:uploaded:1")).toBe(true);
  expect(app.shows("text:Atlas failed")).toBe(true);
});

test("identical echoes and failed in-flight sends do not cross projects", async () => {
  const app = await scene("project");
  await app.waitFor("label:Online");
  await app.press("id:project-picker");
  await app.press("text:Atlas");
  await app.type("id:composer", "Same");
  await app.submit("id:composer");
  await app.waitFor("id:pending-send:1");
  await app.press("id:project-picker");
  await app.press("text:Boreal");
  expect(app.shows("id:pending-send:1")).toBe(false);
  await app.type("id:composer", "Same");
  await app.submit("id:composer");
  await app.waitFor("id:item:31 >> text:Same");
  await app.type("id:composer", "Next");
  await app.wait(600);
  expect(app.shows("text:Thinking")).toBe(true);
  expect(app.value("id:composer")).toBe("Next");
  expect(app.shows("text:Atlas failed")).toBe(false);
  await app.press("id:project-picker");
  await app.press("text:Atlas");
  expect(app.shows("text:Atlas failed")).toBe(true);
  expect(app.value("id:composer")).toBe("Same");
  expect(app.shows("id:item:31")).toBe(false);
});

test("reconnect rejects the old project response and retains the draft", async () => {
  const app = await scene("project-reconnect");
  await app.waitFor("label:Online");
  await app.press("id:project-picker");
  await app.press("text:Atlas");
  await app.type("id:composer", "Keep");
  await app.wait(150);
  expect(app.shows("label:Offline")).toBe(true);
  await app.wait(900);
  expect(app.shows("text:Reconnected Atlas")).toBe(true);
  expect(app.shows("text:Atlas head")).toBe(false);
  expect(app.value("id:composer")).toBe("Keep");
  expect(app.texts("id:chat-typing").join("")).toBe("Atlas resumed!");
  await app.press("id:project-picker");
  await app.press("text:Boreal");
  await app.waitFor("text:Checking Boreal");
  expect(app.shows("id:chat-typing")).toBe(false);
  await app.press("id:project-picker");
  await app.press("text:全部");
  expect(app.texts("id:chat-typing").join("")).toBe("Global stream");
});

test("legacy projectChat without projectStreams keeps Tasks but cannot send project messages", async () => {
  const app = await scene("project-old");
  await app.waitFor("label:Online");
  await app.press("id:project-picker");
  await app.press("text:Atlas");
  await app.waitFor("id:project-upgrade");
  expect(app.shows("id:composer")).toBe(false);
  await app.press("id:nav:tasks");
  await app.waitFor("id:tasks-board");
  expect(app.shows("id:task:task:12345678")).toBe(false);
  await app.press("id:project-picker");
  await app.press("text:Boreal");
  await app.waitFor("id:task:task:12345678");
  await app.press("id:nav:chat");
  await app.press("id:global-chat");
  await app.waitFor("id:composer");
  expect(app.shows("id:project-context")).toBe(false);
  await app.press("id:nav:inbox");
  await app.press("id:artifact:task:12345678:0");
  await app.waitFor("text:请升级 domod 后再发送项目反馈。");
});

test("a delayed echo keeps its optimistic bubble through HTTP success and an unrelated review", async () => {
  const app = await scene("delay");
  await app.waitFor("label:Online");
  expect(app.shows("id:project-picker")).toBe(false); // Old snapshot without projects.
  await app.press("id:nav:tasks");
  await app.waitFor("id:tasks-empty");
  expect(app.shows("id:tasks-filter")).toBe(false);
  await app.press("id:nav:chat");
  await app.type("id:composer", "    indented   ");
  await app.submit("id:composer");
  await app.waitFor("text:Thinking");
  expect(app.shows("id:pending-send:1")).toBe(true);
  expect(app.shows("id:item:3 >> id:reference:3")).toBe(true);
  expect(app.texts("id:item:3").join("")).toBe("Review    indented");
  await app.wait(400);
  expect(app.shows("id:item:4")).toBe(true);
  expect(app.shows("id:pending-send:1")).toBe(false);
  await app.wait(60_000);
  expect(app.shows("text:Thinking")).toBe(false);
});

for (const mode of ["race", "reply"]) {
  test(mode + " before HTTP completes never restores delivered text or restarts thinking", async () => {
    const app = await scene(mode);
    await app.waitFor("label:Online");
    await app.type("id:composer", "Once");
    await app.submit("id:composer");
    await app.waitFor("id:item:3");
    expect(app.shows("id:pending-send:1")).toBe(false);
    expect(app.value("id:composer")).toBe("");
    expect(app.shows("id:error-close")).toBe(false);
    expect(app.shows("text:Thinking")).toBe(false);
  });
}

test("reply mode isolates explicit approval and ignores a stale decision error after SSE resolution", async () => {
  const app = await scene("choice");
  await app.waitFor("id:reply:plan");
  await app.press("id:reply:plan");
  await app.type("id:reply-input:plan", "Revise");
  expect(app.shows("id:approve:plan")).toBe(false);
  expect(app.shows("id:deny:plan")).toBe(false);
  await app.press("id:cancel-reply:plan");
  expect(app.shows("id:approve:plan")).toBe(true);
  await app.press("id:reply:plan");
  expect(app.value("id:reply-input:plan")).toBe("Revise");
  await app.press("id:send-reply:plan");
  expect(app.shows("id:decision:plan")).toBe(false);
  expect(app.shows("id:error-close")).toBe(false);
  await app.press("id:nav:schedules");
  await app.press("id:cancel-schedule:sched:12345678");
  await app.waitFor("id:schedules-empty");
});

test("multiline text expands above the controls and the composer shrinks again on send", async () => {
  const app = await scene("reply");
  await app.waitFor("label:Online");
  const single = app.layout("id:composer")!;
  // The multiline editor starts at the top of its box. Center one line, not a taller box.
  expect(single.height).toBe(22);
  for (const id of ["attach", "send"]) {
    const button = app.layout("id:" + id)!;
    expect(single.y + single.height / 2).toBe(button.y + button.height / 2);
  }
  await app.type("id:composer", "请整理今天的任务");
  expect(app.layout("id:composer")!.height).toBe(single.height);
  await app.keyboard.press("shift+enter");
  await app.type("id:composer", "整理文档，检查进度");
  expect(app.value("id:composer")).toBe("请整理今天的任务\n整理文档，检查进度");
  const expanded = app.layout("id:composer")!;
  expect(expanded.width).toBeGreaterThan(single.width);
  expect(expanded.y + expanded.height).toBeLessThanOrEqual(app.layout("id:send")!.y);
  await app.submit("id:composer");
  expect(app.layout("id:composer")!.width).toBe(single.width);
  expect(app.layout("id:composer")!.height).toBe(single.height);
});

test("Inbox reveals a hidden card in place, then chat pages beyond the retained window", async () => {
  const app = await scene("history");
  await app.waitFor("id:item:202");
  expect(app.count("id:decision:plan")).toBe(0);
  await app.press("id:nav:inbox");
  await app.press("id:inbox-chat:plan");
  await app.waitFor("id:item:2 >> id:decision:plan");
  expect(app.count("id:decision:plan")).toBe(1);
  expect(app.layout("id:decision:plan")?.clipped).toBe(false);
  await app.press("id:load-earlier");
  await app.waitFor("id:item:1");
  expect(app.shows("id:load-earlier")).toBe(false);
});
