import { expect, open, test } from "nsh/test";

const scene = (mode: string) => open("./SyncScene.tsx", {
  platform: "macos", width: 1060, height: 850, clock: {}, host: { params: { mode } },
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
