import { expect, open, test, type App } from "nsh/test";

const options = { platform: "macos", width: 900, height: 720, clock: {} } as const;

function color(app: App, id: string) {
  const hex = app.viewStyle("id:" + id)?.backgroundColor;
  if (!hex || !/^#[0-9a-f]{6}ff$/i.test(hex)) throw Error("Missing solid color " + id + " " + hex);
  return hex;
}

function luminance(hex: string) {
  const channel = (offset: number) => {
    const c = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return channel(1) * 0.2126 + channel(3) * 0.7152 + channel(5) * 0.0722;
}

function checkContrast(app: App, name: string) {
  const verify = (fg: string, bg: string, floor: number) => {
    const a = luminance(color(app, fg)), b = luminance(color(app, bg));
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < floor) throw Error(`${name} ${fg} on ${bg}: ${ratio.toFixed(3)} < ${floor}`);
  };
  for (const bg of ["bgBase", "layer01", "cardBg", "cardFooterBg"]) {
    verify("textBase", bg, 12);
    verify("textMuted", bg, 4.5);
    verify("textFaint", bg, 3);
  }
  // Gallery's exact citrus and ink pair has a contrast of 9.48:1.
  verify("accentFg", "accentBg", name === "default" ? 9.47 : 4.5);
  verify("userBubbleInk", "userBubble", 7);
  for (const tone of ["pass", "attention", "active", "danger"]) verify(tone + "-fg", tone + "-bg", 4.5);
  expect(color(app, "muted-fg")).toBe(color(app, "textMuted"));
  if (name === "aqua") {
    for (const end of ["Start", "End"]) {
      verify("userBubbleInk", "mine" + end, 7);
      verify("textBase", "theirs" + end, 12);
    }
    for (const stripe of ["stripeLight", "stripeDark"]) verify("accentBg", stripe, 3);
  }
}

test("four appearances preserve NSH and Domo colors, contrast and fixed light/dark overrides", async () => {
  const app = await open("./DesignScene.tsx", { ...options, reducedMotion: true });
  const seen = new Set<string>();
  for (const id of ["default", "pixelGlow", "aqua"]) {
    await app.press("id:" + id);
    for (const mode of ["light", "dark"] as const) {
      await app.setColorScheme(mode);
      const appearance = id === "aqua" ? "light" : id === "pixelGlow" ? "dark" : mode;
      await app.waitFor("text:" + id + "-" + appearance);
      const background = color(app, "pane");
      expect(background).toBe(color(app, "bgBase"));
      if (id === "default") {
        expect(background).toBe(mode === "light" ? "#f7f9f8ff" : "#0a0c0cff");
        expect(color(app, "accentBg")).toBe("#62dc2eff");
        expect(color(app, "accentFg")).toBe("#0b2203ff");
        expect(color(app, "mine")).toBe(color(app, "userBubble"));
        expect(color(app, "userBubbleInk")).toBe(color(app, "textBase"));
      }
      seen.add(background);
      checkContrast(app, id);
    }
  }
  expect(seen.size).toBe(4);
  await app.press("id:reset");
  await app.waitFor("text:default-dark");
  expect(color(app, "pane")).toBe("#0a0c0cff");
  expect(color(app, "accentBg")).toBe("#62dc2eff");
});

test("only the selected material is mounted with reduced motion", async () => {
  // The native driver waits for animations to settle after each interaction.
  // Keep the continuous shaders still while checking layout across palettes.
  const app = await open("./DesignScene.tsx", { ...options, reducedMotion: true });
  for (const id of ["pixelGlow", "aqua", "default"]) {
    await app.press("id:" + id);
    expect(app.shows("id:thinking-matrix")).toBe(true);
    for (const layer of ["ambient", "sidebar", "composer", "card"]) {
      expect(app.shows("id:glow-" + layer)).toBe(id === "pixelGlow");
    }
    expect(app.shows("id:aqua-stripes")).toBe(id === "aqua");
    expect(app.shows("id:mine-aqua")).toBe(id === "aqua");
    if (id === "aqua") {
      const bubble = app.layout("id:mine")!;
      const shader = app.layout("id:mine-aqua")!;
      expect(shader.width).toBe(bubble.width + 20);
      expect(shader.height).toBe(bubble.height + 10);
    }
  }
});

test("typing with Pixel Glow running preserves the draft when switching to Aqua", async () => {
  const app = await open("./DesignScene.tsx", options);
  await app.press("id:pixelGlow");
  await app.hover("id:box");
  await app.type("id:edit", "输入文字");
  expect(app.shows("id:glow-composer")).toBe(true);
  await app.press("id:aqua");
  expect(app.shows("id:mine-aqua")).toBe(true);
  expect(app.value("id:edit")).toBe("输入文字");
});
