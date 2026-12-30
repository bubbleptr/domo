import { expect, open, test } from "nsh/test";

const desktop = { width: 1120, height: 760, platform: "macos" } as const;

test("tasks move between four lifecycle columns, and the list folds independently", async () => {
  const app = await open("../../App.tsx", desktop);
  await app.press("id:nav:tasks");
  await app.waitFor("id:tasks-board");
  for (const column of ["queued", "in-progress", "in-review", "done"]) {
    expect(app.shows("id:column:" + column)).toBe(true);
  }
  expect(app.shows("id:column:in-progress >> id:task:task:f20c258b")).toBe(true);
  expect(app.shows("id:column:in-review >> id:task:task:c57a3762")).toBe(true);
  expect(app.shows("id:complete:task:c57a3762")).toBe(false);
  await app.press("id:expand:task:c57a3762");
  await app.press("id:complete:task:c57a3762");
  await app.waitFor("id:column:done >> id:task:task:c57a3762");
  await app.press("id:tasks-view/segment1");
  await app.waitFor("id:task-reply:task:f20c258b");
  expect(app.storage().tasksView).toBe("list");
  await app.press("id:fold:task:f20c258b");
  expect(app.shows("id:stop:task:f20c258b")).toBe(false);
  await app.press("id:fold:task:f20c258b");
  await app.press("id:task-reply:task:f20c258b");
  await app.waitFor("id:reply-input:call:q1");
});

test("Inbox reveals a review, resizing to a list keeps the action available", async () => {
  const app = await open("../../App.tsx", desktop);
  await app.press("id:nav:inbox");
  await app.waitFor("id:inbox-decision:call:q1");
  await app.press("id:inbox-task:task:c57a3762");
  await app.waitFor("id:complete:task:c57a3762");
  await app.setViewport(680, 720);
  await app.waitFor("id:tasks");
  expect(app.shows("id:tasks-view")).toBe(false);
  await app.press("id:complete:task:c57a3762");
  await app.press("id:nav:inbox");
  expect(app.shows("id:inbox-review:task:c57a3762")).toBe(false);
  expect(app.shows("id:inbox-decision:call:q1")).toBe(true);
});

for (const theme of ["monochrome", "warmPaper", "pixelGlow", "aqua"]) {
  test(theme + " aligns all four columns and fits expanded actions just above the breakpoint", async () => {
    const app = await open("../../App.tsx", { ...desktop, width: 870, storage: { theme } });
    await app.press("id:nav:tasks");
    await app.waitFor("id:tasks-board");
    await app.press("id:expand:task:f20c258b");
    await app.press("id:expand:task:c57a3762");
    const first = app.layout("id:column:queued")!;
    for (const name of ["in-progress", "in-review", "done"]) {
      const column = app.layout("id:column:" + name)!;
      expect(column.y).toBe(first.y);
      expect(Math.abs(column.width - first.width)).toBeLessThanOrEqual(1);
      expect(column.clipped).toBe(false);
    }
    expect(app.layout("id:task-reply:task:f20c258b")?.clipped).toBe(false);
    expect(app.layout("id:complete:task:c57a3762")?.clipped).toBe(false);
  });
}

test("queued, waiting and stalled work have distinct actions, and Done shows ten", async () => {
  const app = await open("./WorkScene.tsx", { ...desktop, height: 1200 });
  await app.waitFor("id:tasks-board");
  expect(app.texts()).toContain("Queued for coder-1");
  expect(app.texts()).toContain("Waiting for coder-1");
  expect(app.texts()).toContain("Needs follow-up");
  await app.press("id:expand:task:waiting");
  expect(app.texts("id:stop:task:waiting")).toContain("Discard");
  await app.press("id:expand:task:paused");
  await app.press("id:continue:task:paused");
  await app.waitFor("text:Between runs");
  expect(app.shows("id:expand:task:done10")).toBe(false);
  await app.press("id:done-all");
  await app.waitFor("id:expand:task:done10");
});

test("a failed task can be dismissed from Inbox", async () => {
  const app = await open("./WorkScene.tsx", { ...desktop, host: { params: { page: "inbox" } } });
  await app.waitFor("id:inbox-dead:task:dead");
  expect(app.texts()).toContain("Last run failed: exit code 1");
  await app.press("id:inbox-dismiss:task:dead");
  await app.waitFor("id:inbox-empty");
  expect(app.storage().dismissedTasks).toBe('["task:dead"]');
});

test("an approval outside the feed shows the tool arguments and only the offered actions", async () => {
  const app = await open("./WorkScene.tsx", { ...desktop, host: { params: { page: "approval" } } });
  await app.waitFor("id:tasks-board");
  await app.press("id:expand:task:confirm");
  expect(app.texts("id:task:task:confirm").join(" ")).toContain("report.txt");
  expect(app.shows("id:stop:task:confirm")).toBe(false);
  expect(app.shows("id:task-reply:task:confirm")).toBe(false);
  expect(app.shows("id:task-approve:task:confirm")).toBe(true);
  await app.press("id:task-deny:task:confirm");
  await app.waitFor("id:stop:task:confirm");
  expect(app.shows("id:task-approve:task:confirm")).toBe(false);
});

test("one-shot and long cron reminders can be cancelled at narrow widths", async () => {
  const app = await open("./WorkScene.tsx", { ...desktop, width: 340, host: { params: { page: "schedules" } } });
  await app.waitFor("id:schedule:sched:abcd1234");
  expect(app.shows("id:schedule:sched:abcd1234 >> text:Recurring")).toBe(true);
  await app.press("id:cancel-schedule:sched:abcd1234");
  expect(app.shows("id:schedule:sched:abcd1234")).toBe(false);
  await app.press("id:cancel-schedule:sched:12345678");
  await app.waitFor("id:schedules-empty");
});
