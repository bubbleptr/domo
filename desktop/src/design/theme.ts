import { colorScheme, setColorScheme, setTheme, signal } from "nsh";
import { palettes as p } from "./palettes";

// IDs match the existing prefs.json, including their spelling and case.
export const presets = [
  { id: "monochrome", label: "Monochrome" },
  { id: "warmPaper", label: "Warm Paper" },
  { id: "pixelGlow", label: "Pixel Glow" },
  { id: "aqua", label: "Aqua" },
] as const;

export type Preset = (typeof presets)[number]["id"];
export type Tone = "pass" | "active" | "attention" | "danger" | "muted";
export const mono = "ui-monospace";
export const serif = "Iowan Old Style, Charter, Georgia, Songti SC, serif";
export const space = { xxs: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 } as const;

const appearances = {
  monochrome: { scheme: "system", light: p.monochromeLight, dark: p.monochromeDark },
  warmPaper: { scheme: "system", light: p.warmPaperLight, dark: p.warmPaperDark },
  pixelGlow: { scheme: "dark", light: p.pixelGlow, dark: p.pixelGlow },
  aqua: { scheme: "light", light: p.aqua, dark: p.aqua },
} as const;

const selected = signal<Preset>("monochrome");
export const preset = () => selected();
export const theme = () => appearances[preset()][colorScheme()];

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
    border: t.borderBase, ring: t.borderFocus, input: t.borderBase,
    destructive: t.danger.fg, sidebar: t.bgDeep, "sidebar-foreground": t.textBase,
    "font-sans": t.fontFamily, "font-mono": mono,
  };
}

export function setPreset(value: unknown) {
  const id = presets.find(({ id }) => id === value)?.id ?? "monochrome";
  const { scheme, light, dark } = appearances[id];
  setTheme({ cssVars: { light: tokens(light), dark: tokens(dark) } });
  setColorScheme(scheme);
  selected.set(id);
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
