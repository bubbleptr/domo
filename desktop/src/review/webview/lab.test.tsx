import { expect, open, test } from "nsh/test";

test("review lab opens on demand and keeps notes with their version across layout changes", async () => {
  const app = await open("./App.tsx", { width: 860, height: 760 });
  await app.press("id:artifact:1:0");
  await app.waitFor("id:try-preview");
  expect(app.count("id:planner")).toBe(0);
  await app.type("id:artifact-feedback", "保留时间线");
  await app.setViewport(859, 760);
  await app.waitFor("id:try-preview");
  expect(app.value("id:artifact-feedback")).toBe("保留时间线");
  await app.press("id:try-preview");
  await app.press("id:revision:2");
  await app.waitFor("text:Research");
  expect(app.count("id:planner")).toBe(0);
  expect(app.value("id:artifact-feedback")).toBe("");
  await app.press("id:stage-close");
  await app.press("id:artifact:1:0");
  await app.waitFor("id:try-preview");
  expect(app.value("id:artifact-feedback")).toBe("保留时间线");
});
