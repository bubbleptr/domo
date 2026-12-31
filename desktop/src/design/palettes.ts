import { colorScheme, token } from "nsh";
import { colors, radius, solidTint } from "./gallery/theme";

export function defaultPalette() {
  const mode = colorScheme();
  return {
    dark: mode === "dark", radius: radius.inset, bubbleRadius: 18, bubbleJoin: 18,
    // Gallery's light green needs more ink to reach 4.5:1 on a tinted badge.
    pass: { fg: mode === "dark" ? colors.accent : `color-mix(in srgb, ${colors.accent} 60%, ${colors.text})`, bg: solidTint("accent") },
    attention: { fg: colors.warn, bg: solidTint("warn") },
    active: { fg: colors.info, bg: solidTint("info") },
    danger: { fg: colors.danger, bg: solidTint("danger") },
    // NSH's automatic Linux fallback drops the bottom stroke of 整 at 15 pt.
    fontFamily: "system-ui, Noto Sans CJK SC",
    bgBase: colors.background, bgDeep: colors.sidebar,
    layer01: colors.inset, layer02: token("accent"),
    cardBg: colors.surface, cardFooterBg: colors.inset, codeBg: colors.inset,
    shadow: mode === "dark" ? "#0000003d" : "#0000000d",
    textBase: colors.text, textMuted: colors.muted,
    textFaint: colors.faint, textAccent: colors.accent,
    borderBase: colors.border, borderMuted: colors.line, borderFocus: token("ring"),
    accentBg: colors.accentFill, accentFg: colors.onAccent,
    userBubble: `color-mix(in srgb, ${colors.text} 7%, ${colors.background})`, userBubbleInk: colors.text,
    domoBubble: colors.background, userBubbleBorder: colors.background, domoBubbleBorder: colors.background,
  };
}

export const palettes = {
  pixelGlow: {
    dark: true, radius: 10, bubbleRadius: 12, bubbleJoin: 4,
    fontFamily: "system-ui",
    bgBase: "oklch(0.115 0.005 265.0)", bgDeep: "oklch(0.075 0.004 265)",
    layer01: "oklch(0.175 0.005 265.0)", layer02: "oklch(0.228 0.006 265)",
    cardBg: "oklch(0.185 0.005 265.0)", cardFooterBg: "oklch(0.145 0.005 265.0)",
    codeBg: "oklch(0.100 0.005 265)", shadow: "#00000073",
    textBase: "oklch(0.955 0.005 260.0)", textMuted: "oklch(0.720 0.010 260.0)",
    textFaint: "oklch(0.560 0.010 260.0)", textAccent: "oklch(0.80 0.11 225)",
    borderBase: "oklch(0.955 0.005 260.0 / 0.11)", borderMuted: "oklch(0.955 0.005 260.0 / 0.07)",
    borderFocus: "oklch(0.76 0.12 235)",
    accentBg: "oklch(0.945 0.005 260.0)", accentFg: "oklch(0.115 0.005 265.0)",
    userBubble: "oklch(0.235 0.014 265.0)", userBubbleInk: "oklch(0.955 0.005 260.0)",
    domoBubble: "oklch(0.175 0.005 265.0)",
    userBubbleBorder: "oklch(0.955 0.005 260.0 / 0.11)", domoBubbleBorder: "oklch(0.955 0.005 260.0 / 0.075)",
    pass: { fg: "oklch(0.80 0.16 152.0)", bg: "oklch(0.22 0.045 152.0)" },
    attention: { fg: "oklch(0.84 0.15 78.0)", bg: "oklch(0.23 0.045 78.0)" },
    active: { fg: "oklch(0.80 0.14 250.0)", bg: "oklch(0.22 0.045 250.0)" },
    danger: { fg: "oklch(0.78 0.18 25.0)", bg: "oklch(0.22 0.050 25.0)" },
  },
  aqua: {
    dark: false, radius: 10, bubbleRadius: 19, bubbleJoin: 5,
    fontFamily: "Lucida Grande, system-ui",
    bgBase: "rgb(240, 240, 240)", bgDeep: "#e0e4ea",
    layer01: "rgb(250, 250, 251)", layer02: "#e8eaee",
    cardBg: "#ffffff", cardFooterBg: "rgb(236, 238, 241)",
    codeBg: "#f4f5f7", shadow: "#001e5029",
    textBase: "rgb(29, 29, 31)", textMuted: "rgb(84, 87, 94)",
    textFaint: "rgb(116, 120, 128)", textAccent: "#1c6fdc",
    borderBase: "rgb(141 148 159 / 0.48)", borderMuted: "rgb(141 148 159 / 0.3)",
    borderFocus: "#3a92f2",
    accentBg: "rgb(28, 111, 220)", accentFg: "#ffffff",
    userBubble: "rgb(196, 220, 249)", userBubbleInk: "rgb(22, 40, 72)",
    domoBubble: "#f4f6f8",
    userBubbleBorder: "#92b6e6", domoBubbleBorder: "#c4c9d1",
    pass: { fg: "oklch(0.50 0.12 150.0)", bg: "oklch(0.960 0.030 150.0)" },
    attention: { fg: "oklch(0.52 0.12 62.0)", bg: "oklch(0.962 0.032 80.0)" },
    active: { fg: "oklch(0.50 0.14 255.0)", bg: "oklch(0.950 0.028 250.0)" },
    danger: { fg: "oklch(0.53 0.17 25.0)", bg: "oklch(0.958 0.026 22.0)" },
  },
} as const;
