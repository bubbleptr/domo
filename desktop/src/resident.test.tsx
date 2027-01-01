import { expect, open, test } from "nsh/test";

const desktop = { platform: "macos", width: 1060, height: 760, clock: {} } as const;

test("only the current page stays highlighted across navigation, projects and appearances", async () => {
  const app = await open("../App.tsx", desktop);
  const pages = ["chat", "inbox", "tasks", "schedules", "agents"];
  function check(current: string) {
    for (const page of [...pages, "settings"]) {
      const id = "id:nav:" + page;
      expect(app.accessibility(id)?.selected).toBe(page === current);
      expect(app.viewStyle(id)?.backgroundColor).toBe(undefined);
      const fill = app.viewStyle(id + " >> id:nav-fill");
      expect(!!fill?.backgroundColor).toBe(true);
      expect(fill?.effectiveOpacity).toBe(page === current ? 1 : 0);
    }
  }
  await app.waitFor("id:composer");
  check("chat");
  for (const appearance of ["light", "dark", "pixelGlow", "aqua"] as const) {
    if (appearance === "light" || appearance === "dark") await app.setColorScheme(appearance);
    else {
      await app.press("id:nav:settings");
      await app.press("id:theme:" + appearance);
      await app.press("id:settings-close");
    }
    check("chat");
    for (const page of [...pages.slice(1), "chat"]) {
      await app.press("id:nav:" + page);
      check(page);
    }
    await app.hover("id:nav:tasks");
    const hover = app.viewStyle("id:nav:tasks >> id:nav-fill")!.effectiveOpacity;
    expect(hover > 0 && hover < 1).toBe(true);
    await app.hover("id:project-picker");
    check("chat");
  }
  await app.press("id:nav:tasks");
  await app.press("id:project-picker");
  await app.press("text:Domo");
  check("tasks");
});

test("sidebar keeps the resized width across collapse, compact mode and reopen", async () => {
  const app = await open("../App.tsx", desktop);
  await app.drag("label:Resize sidebar", { x: 60, y: 0 });
  expect(app.layout("id:sidebar")?.width).toBe(252);
  await app.keyboard.press("mod+shift+b");
  expect(app.layout("id:sidebar")?.width).toBe(52);
  expect(JSON.parse(app.storage().sidebar)).toEqual({ open: false, width: 252 });
  await app.keyboard.press("ctrl+cmd+s");
  expect(app.layout("id:sidebar")?.width).toBe(252);
  await app.setViewport(660, 680);
  expect(app.layout("id:sidebar")?.width).toBe(52);
  expect(JSON.parse(app.storage().sidebar)).toEqual({ open: true, width: 252 });
  const again = await open("../App.tsx", { ...desktop, storage: { sidebar: app.storage().sidebar } });
  expect(again.layout("id:sidebar")?.width).toBe(252);
  await again.drag("label:Resize sidebar", { x: 180, y: 0 });
  expect(again.layout("id:sidebar")?.width).toBe(320);
  await again.press("id:nav:settings");
  expect(again.shows("id:summon")).toBe(false);
});

test("imported Rune keys fill gaps once and preserve existing NSH preferences", async () => {
  const app = await open("./ResidentScene.tsx", { ...desktop, storage: { theme: "pixelGlow" } });
  expect(app.storage().theme).toBe("pixelGlow");
  expect(app.storage().tasksView).toBe("list");
  expect(app.storage().unrelated).toBe(undefined);
  expect(app.storage().runeImported).toBe("1");
  expect(JSON.parse(app.storage()["nsh.window:main"]).bounds.size.width).toBe(1060);
  expect(app.layout("id:sidebar")?.width).toBe(228);
  const again = await open("./ResidentScene.tsx", { ...desktop, storage: { runeImported: "1" } });
  expect(again.storage().importAttempted).toBe(undefined);
});

test("a refused chord leaves the previous registration active, disable preserves it and clear releases it", async () => {
  // NSH 0.11.1 only forwards raw key-downs to ShortcutInput in the Linux headless driver.
  const app = await open("./ResidentScene.tsx", { ...desktop, platform: "linux" });
  expect(app.storage().registered).toBe("ctrl+alt+cmd+d");
  await app.press("id:nav:settings");
  await app.press("label:Summon shortcut");
  await app.keyboard.press("ctrl+shift+j");
  expect(app.shows("id:summon-problem")).toBe(true);
  expect(app.storage().registered).toBe("ctrl+alt+cmd+d");
  await app.keyboard.press("ctrl+shift+k");
  expect(app.storage().registered).toBe("ctrl+shift+k");
  expect(app.shows("id:summon-problem")).toBe(false);
  await app.press("id:summon-switch");
  expect(app.storage().registered).toBe("");
  expect(JSON.parse(app.storage().summon)).toEqual({ enabled: false, shortcut: "ctrl+shift+k" });
  await app.press("id:summon-switch");
  expect(app.storage().registered).toBe("ctrl+shift+k");
  await app.press("label:Summon shortcut");
  await app.keyboard.press("backspace");
  expect(app.storage().registered).toBe("");
  expect(JSON.parse(app.storage().summon)).toEqual({ enabled: true, shortcut: null });
});

test("close hides, unfocused events notify once and a simulated click restores Chat", async () => {
  const app = await open("./ResidentScene.tsx", { ...desktop, host: { params: { scenario: "notification" } } });
  expect(app.storage().prompted).toBe(undefined);
  await app.type("id:composer", "Draft");
  await app.press("id:nav:tasks");
  await app.window("main").pressClose();
  expect(app.window("main").state()?.visible).toBe(false);
  expect(app.storage().focused).toBe("false");
  expect(JSON.parse(app.storage().shown)).toEqual({ id: "review:example", title: "Review", body: "A task needs your review." });
  await app.wait(400);
  expect(app.window("main").state()?.visible).toBe(true);
  expect(app.storage().focused).toBe("true");
  expect(app.value("id:composer")).toBe("Draft");
  expect(app.viewStyle("id:nav:chat >> id:nav-fill")?.effectiveOpacity).toBe(1);
  expect(app.viewStyle("id:nav:tasks >> id:nav-fill")?.effectiveOpacity).toBe(0);
});

test("summoning while permission resolves does not display a stale notification", async () => {
  const app = await open("./ResidentScene.tsx", { ...desktop, host: { params: { scenario: "summonDuringPrompt" } } });
  await app.press("id:nav:tasks");
  await app.window("main").pressClose();
  await app.waitFor("id:composer");
  expect(app.storage().prompted).toBe("1");
  expect(app.storage().shown).toBe(undefined);
});

test("summoning twice returns to the composer and cancels a late notification", async () => {
  const app = await open("./ResidentScene.tsx", { ...desktop, host: { params: { scenario: "toggle" } } });
  await app.press("id:nav:inbox");
  await app.wait(370);
  expect(app.window("main").state()?.visible).toBe(false);
  expect(app.storage().prompted).toBe("1");
  await app.wait(600);
  expect(app.window("main").state()?.visible).toBe(true);
  expect(app.storage().shown).toBe(undefined);
  await app.keyboard.press("x");
  expect(app.value("id:composer")).toBe("x");
});

test("a denied notification stays silent and a disabled shortcut stays released on relaunch", async () => {
  const app = await open("./ResidentScene.tsx", { ...desktop,
    host: { params: { scenario: "denied" } },
    storage: { summon: '{"enabled":false,"shortcut":"ctrl+alt+super+slash"}' },
  });
  expect(app.storage().registered).toBe(undefined);
  await app.press("id:nav:settings");
  await app.press("id:summon-switch");
  expect(app.storage().registered).toBe("ctrl+alt+cmd+/");
  await app.press("id:settings-close");
  await app.window("main").pressClose();
  expect(app.storage().prompted).toBe("1");
  expect(app.storage().shown).toBe(undefined);
});
