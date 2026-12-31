import { batch, computed, setColorScheme, setTheme, signal, token } from "nsh";
import { defaultPalette, palettes } from "./palettes";
import { focusRing as galleryFocus, radius } from "./gallery/theme";
import { density, sectionSurface } from "./gallery/look/surface";
import { inputLook } from "./gallery/look/field";

// IDs match the existing prefs.json, including their spelling and case.
export const presets = [
  { id: "default", label: "Default" },
  { id: "pixelGlow", label: "Pixel Glow" },
  { id: "aqua", label: "Aqua" },
] as const;

export type Preset = (typeof presets)[number]["id"];
export type Tone = "pass" | "active" | "attention" | "danger" | "muted";
export const mono = "ui-monospace";
export const space = { xxs: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 } as const;

const selected = signal<Preset>("default");
export const preset = () => selected();
export const isDefault = () => preset() === "default";
export const theme = computed(() => {
  const id = preset();
  return id === "default" ? defaultPalette() : palettes[id];
});

// Gallery desktop proportions. The two material themes keep their original geometry.
export const metrics = computed(() => {
  const standard = isDefault();
  const control = standard ? radius.control : 6;
  return {
    control, card: standard ? density.surface : theme().radius,
    nav: standard ? control : 7,
    composer: standard ? 22 : 24, fieldFont: standard ? 14 : 13,
    caption: standard ? density.note : 11, heading: standard ? 16 : 14,
    stroke: standard ? 1 : 0.5, cardPad: standard ? density.pad : 14,
  };
});

export const cardSurface = () => isDefault() ? sectionSurface() : ({
  borderWidth: metrics().stroke, borderRadius: metrics().card, borderColor: theme().borderBase, backgroundColor: theme().layer01,
});
export const input = inputLook();
export const fieldFrame = () => ({
  height: 32, paddingHorizontal: 9, borderRadius: metrics().control,
  borderWidth: 1, borderColor: token("input"), backgroundColor: theme().bgBase,
});
export const fieldText = () => isDefault() ? input.style : ({
  ...fieldFrame(), fontSize: metrics().fieldFont, color: theme().textBase, placeholderColor: theme().textFaint,
});
export const focusRing = () => isDefault() ? galleryFocus() : ({ outlineColor: theme().borderFocus, outlineWidth: 2, outlineOffset: 2 });
export const fieldFocus = () => ({ borderColor: theme().borderFocus, ...(isDefault() && focusRing()) });

export function tone(name: Tone) {
  const t = theme();
  return name === "muted" ? { fg: t.textMuted, bg: t.layer02 } : t[name];
}

// Keep the built-in controls (including TextView) in sync with custom surfaces.
function tokens(t: ReturnType<typeof theme>) {
  return {
    background: t.bgBase, foreground: t.textBase,
    card: t.cardBg, "card-foreground": t.textBase,
    primary: t.accentBg, "primary-foreground": t.accentFg,
    secondary: t.layer01, "secondary-foreground": t.textBase,
    muted: t.layer02, "muted-foreground": t.textMuted,
    accent: t.layer02, "accent-foreground": t.textAccent,
    popover: t.cardBg, "popover-foreground": t.textBase,
    // Mounted Gallery fields resolve focus classes during the theme change.
    border: t.borderBase, ring: t.borderFocus, input: t.borderBase, brand: t.borderFocus,
    destructive: t.danger.fg, sidebar: t.bgDeep, "sidebar-foreground": t.textBase,
    "font-sans": t.fontFamily, "font-mono": mono,
  };
}

export function setPreset(value: unknown) {
  const id = presets.find(({ id }) => id === value)?.id ?? "default";
  // Never render Gallery controls with a fixed theme's partial token set.
  batch(() => {
    selected.set(id);
    if (id === "default") {
      setTheme(null);
      setColorScheme("system");
    } else {
      const palette = palettes[id];
      const vars = tokens(palette);
      setTheme({ cssVars: { light: vars, dark: vars } });
      setColorScheme(palette.dark ? "dark" : "light");
    }
  });
}

const gelFaces = {
  primary: {
    backgroundImage: "linear-gradient(180deg, #b9dcff, #6cb0f7 42%, #2f7de0 50%, #4d9cf2 78%, #9fd7ff)",
    borderColor: "#1c5fb8",
    boxShadow: "inset 0 1px 1px #ffffffbf, inset 0 -2px 5px #ffffff99, 0 1px 2px #143c8259",
  },
  secondary: {
    backgroundImage: "linear-gradient(180deg, #fdfdfe, #e4e7ec 48%, #d3d7de 52%, #e1e4e9 76%, #eceef2)",
    borderColor: "#aeb3bc",
    boxShadow: "inset 0 1px 1px #ffffffe6, 0 1px 2px #143c8233",
  },
  danger: {
    backgroundImage: "linear-gradient(180deg, #ffc4c4, #f7826c 42%, #e03a2f 50%, #f2604d 78%, #ffb09f)",
    borderColor: "#a81f1f",
    boxShadow: "inset 0 1px 1px #ffffffbf, inset 0 -2px 5px #ffffff80, 0 1px 2px #82141459",
  },
};

// Gel marks pressable controls. Never apply this to the conversation itself.
export function gel(kind: keyof typeof gelFaces) {
  return preset() === "aqua" ? { ...gelFaces[kind], borderWidth: 1, borderRadius: 99 } : undefined;
}
