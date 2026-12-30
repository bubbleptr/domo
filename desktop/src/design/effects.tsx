import { Image, Shader, Text, reduceMotion, shadersAvailable, signal, token } from "nsh";
import { Pinstripes } from "./aqua";
import { Glow, glowing } from "./glow";
import { illustrations } from "./illustrations";
import { preset, theme } from "./theme";

export { Bubble } from "./aqua";
export { CardGlow, ComposerSurface } from "./glow";

export function PaperIllustration(props: { scene: keyof typeof illustrations }) {
  const image = () => {
    const ink = token("foreground").slice(0, 7);
    const art = illustrations[props.scene].replaceAll("currentColor", ink);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160">${art}</svg>`;
    return "data:image/svg+xml," + encodeURIComponent(svg);
  };
  return <If when={preset() === "warmPaper"}>
    <Image testID={"paper-" + props.scene} accessibilityElementsHidden src={image()}
      style={{ alignSelf: "center", width: 128, height: 128 }} />
  </If>;
}

export function SidebarBackdrop() {
  return <If when={glowing()}><Glow mode="sidebar" energy={0.9} /></If>;
}

export function ChatBackdrop() {
  return <>
    <If when={glowing()}><Glow mode="ambient" energy={0.35} /></If>
    <If when={preset() === "aqua" && shadersAvailable()}><Pinstripes /></If>
  </>;
}

export function ThinkingMatrix() {
  const failed = signal(false);
  const size = { width: 28, height: 28 };
  return (
    <If when={shadersAvailable() && !failed()}
      else={<Text accessibilityElementsHidden style={{ ...size, color: theme().textAccent }}>•••</Text>}>
      <Shader testID="thinking-matrix" accessibilityElementsHidden style={size}
        source={MATRIX} paused={reduceMotion()} onError={() => failed.set(true)}
        uniforms={{ ink: theme().textAccent, aqua: preset() === "aqua" ? 1 : 0, still: reduceMotion() ? 1 : 0 }} />
    </If>
  );
}

// A plucked string for solid bubbles, falling drops for Aqua. Sample a 1/30 s
// interval per frame to preserve the soft trail of the Rune thinking matrix.
const MATRIX = /* wgsl */ `
struct Uniforms {
    ink: vec3f,
    aqua: f32,
    still: f32,
}

fn hash11(x: f32) -> f32 {
    return fract(sin(x * 127.1 + 311.7) * 43758.5453);
}

fn matrix_solid(c: vec2<f32>, t: f32) -> f32 {
    let w = 6.2831853 / 1.15;
    let y = 0.5 + 0.30 * sin(3.1415927 * c.x) * cos(w * t) + 0.13 * sin(6.2831853 * c.x) * cos(2.0 * w * t + 0.6);
    let d = (c.y - y) / 0.13;
    return exp(-0.5 * d * d);
}

fn matrix_aqua(c: vec2<f32>, t: f32) -> f32 {
    let period = 0.9;
    let k = floor(t / period);
    var v = 0.0;
    for (var j = 0; j < 3; j = j + 1) {
        let id = k - f32(j);
        let age = t - id * period;
        let centre = vec2<f32>(0.3 + 0.4 * hash11(id), 0.3 + 0.4 * hash11(id + 17.0));
        let r = length(c - centre);
        let front = r - 0.62 * age;
        let ring = 0.5 + 0.5 * cos(10.0 * front);
        let shape = exp(-6.0 * front * front) * exp(-2.0 * age) * smoothstep(0.0, 0.12, age);
        v += ring * shape;
    }
    return clamp(v, 0.0, 1.0);
}

fn matrix_field(material: f32, c: vec2<f32>, t: f32) -> f32 {
    if material > 0.5 {
        return matrix_aqua(c, t);
    }
    return matrix_solid(c, t);
}

fn shade(uv: vec2f) -> vec4f {
    let local_pt = uv * nsh.size;
    let time = 2.4 + select(nsh.time, 0.0, uniforms.still > 0.5);
    let aa = 0.70 / max(nsh.scale, 1.0);
    let n = 5.0;
    let cell_size = nsh.size / n;
    let cell = clamp(floor(local_pt / cell_size), vec2<f32>(0.0), vec2<f32>(n - 1.0));
    let centre = (cell + vec2<f32>(0.5)) / n;
    var lit = 0.0;
    for (var i = 0; i < 4; i = i + 1) {
        lit += matrix_field(uniforms.aqua, centre, time - f32(i) * (1.0 / 90.0));
    }
    lit = lit * 0.25;
    let f = (local_pt - (cell + vec2<f32>(0.5)) * cell_size) / cell_size;
    let edge = length(f);
    let aa_cell = aa / max(min(cell_size.x, cell_size.y), 1.0);
    let dot_mask = 1.0 - smoothstep(0.36 - aa_cell, 0.36 + aa_cell, edge);
    let alpha = (0.26 + 0.74 * lit) * dot_mask;
    return vec4f(uniforms.ink, alpha);
}
`;
