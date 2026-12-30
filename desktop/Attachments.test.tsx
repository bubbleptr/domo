import { expect, open, test } from "nsh/test";

const window = { platform: "macos", width: 920, height: 850 } as const;

test("pick files, remove one and send an attachment without any text", async () => {
  const app = await open("./App.tsx", window);
  app.onPick(() => [
    { name: "report.csv", data: new Uint8Array([1, 2, 3]) },
    { name: "notes.txt", data: new Uint8Array([4]) },
  ]);
  await app.press("id:attach");
  expect(app.picks()[0]?.multiple).toBe(true);
  await app.waitFor("id:uploaded:2");
  expect(app.layout("id:unstage:2")?.clipped).toBe(false);
  await app.press("id:unstage:1");
  await app.press("id:send");
  await app.waitFor("id:attachment:7:0");
  expect(app.texts("id:attachment:7:0")).toContain("notes.txt  1 B");
  expect(app.shows("id:attachment:7:1")).toBe(false);
  expect(app.shows("id:staged")).toBe(false);
});

test("pasted screenshots and dropped local files arrive in order and open a lightbox", async () => {
  const app = await open("./App.tsx", window);
  await app.paste("id:composer", { files: [new URL("../client/fixtures/shot.png", import.meta.url).href] });
  await app.dropFiles("id:viewport", [new URL("../client/fixtures/state.json", import.meta.url).href]);
  await app.waitFor("id:uploaded:2");
  await app.type("id:composer", "Look here");
  await app.submit("id:composer");
  await app.waitFor("id:thumbnail:attachment:7:0");
  expect(app.texts("id:attachment:7:1").join("")).toContain("state.json");
  await app.press("id:attachment:7:0");
  await app.waitFor("id:lightbox-image");
  await app.press("id:lightbox-close");
  await app.waitFor("id:lightbox-image", { state: "gone" });
});

test("empty files do not get sent, and an ordinary paste is still a text edit", async () => {
  const app = await open("./App.tsx", window);
  app.onPick(() => [{ name: "empty.json", data: new Uint8Array() }]);
  await app.press("id:attach");
  await app.waitFor("text:The file is empty.");
  expect(app.shows("id:staged")).toBe(false);
  await app.paste("id:composer", { text: "粘贴内容" });
  expect(app.value("id:composer")).toBe("粘贴内容");
});

test("pasted file URLs grant access to their exact files and preserve image previews", async () => {
  const app = await open("./App.tsx", window);
  await app.paste("id:composer", { uris: [new URL("../client/fixtures/shot.png", import.meta.url).href] });
  await app.waitFor("id:thumbnail:uploaded:1");
  await app.setViewport(390, 760);
  await app.press("id:send");
  await app.waitFor("id:thumbnail:attachment:7:0");
  expect(app.layout("id:thumbnail:attachment:7:0")?.clipped).toBe(false);
});

test("slow uploads block Send, cancellation is final and explicit retries preserve the draft", async () => {
  const app = await open("./src/RecoveryScene.tsx", { ...window, clock: {} });
  await app.wait(800);
  app.onPick(() => [
    { name: "one", data: new Uint8Array([1]) },
    { name: "two", data: new Uint8Array([2]) },
  ]);
  await app.press("id:attach");
  await app.type("id:composer", "draft");
  await app.submit("id:composer");
  expect(app.value("id:composer")).toBe("draft");
  await app.wait(550);
  await app.press("id:unstage:2");
  await app.press("id:retry-upload:1");
  await app.wait(1100);
  await app.waitFor("id:uploaded:1");
  expect(app.shows("id:staged:2")).toBe(false);
  await app.press("id:send");
  await app.waitFor("text:Failed request 1");
  expect(app.value("id:composer")).toBe("draft");
  expect(app.shows("id:uploaded:1")).toBe(true);
});
