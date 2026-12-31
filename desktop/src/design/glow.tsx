import {
  Easing, Shader, View, computed, createAnimatedValue, effect, reduceMotion, shadersAvailable, signal,
  type AnimatedNode, type ViewProps,
} from "nsh";
import { isDefault, metrics, preset, theme } from "./theme";
import { alpha, colors, finish } from "./gallery/theme";

const modes = { composer: 0, card: 1, ambient: 2, sidebar: 3 };

type GlowProps = {
  mode: keyof typeof modes;
  energy: number | AnimatedNode;
  seed?: number;
  radius?: number;
  pointer?: number[];
  cadence?: AnimatedNode[];
};

export const glowing = () => preset() === "pixelGlow" && shadersAvailable();

export function Glow(props: GlowProps) {
  return <Shader accessibilityElementsHidden testID={"glow-" + props.mode}
    style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, pointerEvents: "none" }}
    source={GLOW} paused={reduceMotion()} frameRate={props.mode === "composer" ? 60 : 30}
    uniforms={{
      mode: modes[props.mode], energy: props.energy, seed: props.seed ?? 0,
      still: reduceMotion() ? 1 : 0, radius: props.radius ?? 0,
      pointer: props.pointer ?? [0, 0, 0], cadence: props.cadence ?? [0, 0, 0],
    }} />;
}

export function CardGlow(props: { tone: "active" | "attention" | "pass" }) {
  return <If when={glowing()}>
    <Glow mode="card" radius={theme().radius} energy={props.tone === "active" ? 0.85 : 0.72}
      seed={props.tone === "active" ? 0.15 : props.tone === "attention" ? 0.5 : 0.8} />
  </If>;
}

type ComposerProps = Pick<ViewProps, "children" | "style" | "testID"> & { text: string; busy: boolean };

// Only key changes cross through JS. Native animation drives each decay and
// integrates a little extra phase per keystroke without restarting the wave.
function ComposerGlow(props: ComposerProps & { pointer: number[] }) {
  const level = createAnimatedValue();
  const kick = createAnimatedValue();
  const phase = createAnimatedValue();
  const target = computed(() => props.busy ? 1 : props.text.trim() ? 0.85 : 0.28);
  const energy = createAnimatedValue(target());
  const out = Easing.out(Easing.cubic);
  let last = performance.now();
  let previous = props.text;
  let raw = 0, pulse = 0, advance = 0;

  effect(() => {
    if (reduceMotion()) energy.set(target());
    else void energy.timing(target(), { duration: 320, easing: out });
  });
  effect(() => {
    const text = props.text;
    const changed = text !== previous;
    previous = text;
    if (reduceMotion()) {
      raw = pulse = advance = 0;
      level.set(0);
      kick.set(0);
      phase.set(0);
    } else if (changed) {
      const now = performance.now();
      const dt = (now - last) / 1000;
      last = now;
      raw = Math.min(1.6, raw * Math.exp(-1.9 * dt) + 0.26);
      pulse = Math.min(1, pulse * Math.exp(-10.5 * dt) + 0.45);
      level.set(Math.min(1, raw / 1.15));
      kick.set(pulse);
      advance += 0.21;
      void level.timing(0, { duration: 1600, easing: out });
      void kick.timing(0, { duration: 300, easing: out });
      void phase.timing(advance, { duration: 1250, easing: out });
    }
  });
  return <Glow mode="composer" radius={24} energy={energy} pointer={props.pointer} cadence={[level, kick, phase]} />;
}

export function ComposerSurface(props: ComposerProps) {
  const pointer = signal([0, 0, 0]);
  const surface = () => {
    const t = theme();
    if (isDefault()) return { ...finish.glass, backgroundColor: alpha(colors.surface, 0.84) };
    if (preset() === "aqua") {
      return {
        backgroundColor: t.cardBg, borderColor: "#9599a1",
        boxShadow: "inset 0 2px 3px #141e3226, 0 1px 6px " + t.shadow,
      };
    }
    return {
      backgroundColor: t.layer01,
      borderColor: t.borderBase, boxShadow: "0 2px 12px " + t.shadow,
    };
  };

  return (
    <View testID={props.testID} style={[{ minHeight: 48, borderRadius: metrics().composer, borderWidth: 1 }, surface(), props.style]}
      onMouseMove={e => {
        if (glowing() && !reduceMotion()) pointer.set([e.position.x, e.position.y, 1]);
      }}
      onMouseLeave={() => pointer.set([0, 0, 0])}>
      <If when={glowing()}>
        <ComposerGlow text={props.text} busy={props.busy} pointer={pointer()} />
      </If>
      {props.children}
    </View>
  );
}

// Port of the four Pixel Glow modes in client/src/fx.rs. NSH owns the
// vertex stage and premultiplies the sRGB color returned by shade().
const GLOW = /* wgsl */ `
struct Uniforms {
    pointer: vec3f,
    mode: f32,
    cadence: vec3f,
    energy: f32,
    seed: f32,
    radius: f32,
    still: f32,
}

fn hash21(p: vec2<f32>) -> f32 {
    let q = fract(p * vec2<f32>(123.34, 456.21));
    let d = dot(q, q + 45.32);
    return fract(d * (q.x + q.y));
}

fn vnoise(p: vec2<f32>) -> f32 {
    let i = floor(p);
    let f = fract(p);
    let u = f * f * (3.0 - 2.0 * f);
    let a = hash21(i);
    let b = hash21(i + vec2<f32>(1.0, 0.0));
    let c = hash21(i + vec2<f32>(0.0, 1.0));
    let d = hash21(i + vec2<f32>(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn fbm(p_in: vec2<f32>) -> f32 {
    let rot = mat2x2<f32>(0.80, 0.60, -0.60, 0.80);
    var p = p_in;
    var val = 0.0;
    var amp = 0.5;
    for (var i = 0; i < 4; i = i + 1) {
        val += amp * vnoise(p);
        p = rot * p * 2.02 + vec2<f32>(13.7, 29.3);
        amp *= 0.5;
    }
    return val;
}

fn loop5(t: f32, c0: vec3<f32>, c1: vec3<f32>, c2: vec3<f32>, c3: vec3<f32>, c4: vec3<f32>) -> vec3<f32> {
    let x = fract(t) * 5.0;
    let k = smoothstep(0.0, 1.0, fract(x));
    let i = floor(x);
    var a = c4;
    var b = c0;
    if i < 0.5 { a = c0; b = c1; }
    else if i < 1.5 { a = c1; b = c2; }
    else if i < 2.5 { a = c2; b = c3; }
    else if i < 3.5 { a = c3; b = c4; }
    return mix(a, b, k);
}

fn spectrum(t: f32, energy: f32) -> vec3<f32> {
    let cool = loop5(
        t,
        vec3<f32>(0.34, 0.80, 0.98),
        vec3<f32>(0.46, 0.56, 1.00),
        vec3<f32>(0.74, 0.48, 0.96),
        vec3<f32>(0.96, 0.56, 0.78),
        vec3<f32>(0.42, 0.92, 0.80)
    );
    let hot = loop5(
        t,
        vec3<f32>(1.00, 0.32, 0.22),
        vec3<f32>(0.98, 0.32, 0.78),
        vec3<f32>(1.00, 0.86, 0.42),
        vec3<f32>(0.34, 0.96, 0.72),
        vec3<f32>(0.24, 0.68, 1.00)
    );
    return mix(cool, hot, smoothstep(0.25, 0.78, energy));
}

fn card_tint(seed: f32, t: f32) -> vec3<f32> {
    if seed > 0.66 {
        return mix(vec3<f32>(0.28, 0.90, 0.66), vec3<f32>(0.34, 0.74, 0.98), t);
    } else if seed > 0.33 {
        return mix(vec3<f32>(1.00, 0.64, 0.28), vec3<f32>(0.98, 0.42, 0.56), t);
    }
    return mix(vec3<f32>(0.38, 0.66, 1.00), vec3<f32>(0.68, 0.52, 0.98), t);
}

fn linear_to_srgb(c: vec3<f32>) -> vec3<f32> {
    let lo = c * 12.92;
    let hi = 1.055 * pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.4)) - 0.055;
    return select(hi, lo, c <= vec3<f32>(0.0031308));
}

fn shade(uv: vec2f) -> vec4f {
    let local_pt = uv * nsh.size;
    let mode = uniforms.mode;
    let size = max(nsh.size, vec2<f32>(1.0, 1.0));
    let q = abs(local_pt - 0.5 * size) - 0.5 * size + uniforms.radius;
    let dist = min(max(q.x, q.y), 0.0) + length(max(q, vec2f(0.0))) - uniforms.radius;
    let aa = 0.70 / max(nsh.scale, 1.0);
    let shape_mask = 1.0 - smoothstep(-aa, aa, dist);
    if shape_mask <= 0.001 {
        return vec4f(0.0);
    }

    let energy = clamp(uniforms.energy, 0.0, 1.0);
    let seed = uniforms.seed;
    let time = 2.4 + select(nsh.time, 0.0, uniforms.still > 0.5);

    let ptr_local = uniforms.pointer.xy;
    let ptr_valid = uniforms.pointer.z * (1.0 - uniforms.still);
    let ptr_dist = length(local_pt - ptr_local);
    let ptr_near = ptr_valid * exp(-ptr_dist * 0.011);

    var out_rgb = vec3<f32>(0.0);
    var out_alpha = 0.0;

    if mode < 0.5 {
        let cad = clamp(uniforms.cadence.x, 0.0, 1.0);
        let kick = clamp(uniforms.cadence.y, 0.0, 1.0);
        let wave_t = uniforms.cadence.z + time;
        let eff_energy = clamp(max(energy, 0.35 + 0.65 * cad), 0.0, 1.0);

        let y_bottom = max(0.0, size.y - local_pt.y);

        let pitch = 2.75;
        let cell_coord = vec2<f32>(local_pt.x, y_bottom) / pitch;
        let cell = floor(cell_coord);
        let cell_uv = fract(cell_coord);
        let sq = abs(cell_uv - vec2<f32>(0.5));
        let cell_mask = (1.0 - smoothstep(0.32, 0.42, sq.x)) * (1.0 - smoothstep(0.32, 0.42, sq.y));

        let cx = clamp(((cell.x + 0.5) * pitch) / size.x, 0.0, 1.0);
        let cy = (cell.y + 0.5) * pitch;

        let ptr_x_norm = clamp(ptr_local.x / size.x, 0.0, 1.0);
        let ptr_pull = ptr_valid * exp(-abs(cx - ptr_x_norm) * 5.0) * 0.45 * smoothstep(0.0, 1.0, ptr_near + 0.25);
        let bell = exp(-pow(abs((cx - 0.5) * 2.40), 2.0));
        let edge_flare = 0.22 * exp(-pow(abs((cx - 0.10) * 8.0), 2.0)) + 0.16 * exp(-pow(abs((cx - 0.90) * 8.0), 2.0));

        let w1 = 0.5 + 0.5 * sin(cx * 17.0 - wave_t * 2.6);
        let w2 = 0.5 + 0.5 * sin(cx * 31.0 + wave_t * 3.8 + 1.4);
        let w3 = 0.5 + 0.5 * cos(cx * 49.0 - wave_t * 5.1);
        let harmonic = 0.50 * w1 + 0.32 * w2 + 0.18 * w3;

        let base_amp = mix(4.2, 7.5, eff_energy) + 5.2 * cad + 2.5 * kick;
        let raw_wave_h = 1.8 + base_amp * (0.45 + 0.55 * harmonic) * (0.28 + 0.72 * bell + edge_flare + ptr_pull);
        let wave_h = min(raw_wave_h, min(14.0, size.y * 0.30));

        let v_norm = cy / max(wave_h, 1.0);
        let n_cell = hash21(cell + vec2<f32>(0.0, 7.1));
        let twinkle = 0.55 + 0.45 * sin(wave_t * (2.6 + n_cell * 4.5) + n_cell * 6.2831);

        let density = 1.0 - smoothstep(0.15, 1.06, v_norm + (n_cell - 0.5) * 0.50);

        let drift_cell = vec2<f32>(cell.x, floor(cell_coord.y - wave_t * 1.55));
        let spark_rnd = hash21(drift_cell + vec2<f32>(19.3, 41.7));
        let spark_top = min(wave_h * (1.45 + 0.55 * cad + 0.18 * kick), min(20.0, size.y * 0.42));
        let spark_band = smoothstep(wave_h * 0.65, wave_h * 1.05, cy) * (1.0 - smoothstep(wave_h * 1.05, spark_top, cy));
        let spark_thresh = clamp(mix(0.96, 0.90, eff_energy) - 0.065 * cad - 0.03 * kick, 0.80, 0.96);
        let text_clear = 1.0 - smoothstep(14.0, 21.0, cy);
        let spark = select(0.0, 1.0, spark_rnd > spark_thresh) * spark_band * text_clear * (0.45 + 0.55 * twinkle) * (1.0 + 0.35 * cad + 0.25 * kick);

        let pixel_lit = clamp(density * (0.68 + 0.32 * twinkle) + spark * 1.2, 0.0, 1.0) * cell_mask;

        let bloom_y = exp(-y_bottom / (mix(6.0, 9.5, eff_energy) + 2.5 * cad + 1.2 * kick));
        let bloom_x = 0.28 + 0.72 * bell + ptr_pull * 0.35;
        let bloom = bloom_y * bloom_x * (mix(0.12, 0.24, eff_energy) + 0.06 * cad + 0.04 * kick);

        let warp = vnoise(vec2<f32>(cx * 2.2 + 3.1, wave_t * 0.22)) - 0.5;
        let spec = spectrum(cx * 0.85 - wave_t * 0.09 + warp * 0.55 + cy * 0.004, eff_energy);
        let hot_core = pow(clamp(1.0 - v_norm, 0.0, 1.0), 2.2) * (0.28 + 0.35 * eff_energy + 0.20 * kick);
        let px_col = mix(spec, vec3<f32>(1.0, 0.98, 0.96), hot_core * 0.55);

        let rim = smoothstep(-1.4, -0.1, dist) * (1.0 - smoothstep(-0.1, 0.5, dist));
        let rim_strength = 0.05 + 0.14 * ptr_near + (0.08 * eff_energy + 0.05 * cad) * smoothstep(size.y * 0.35, size.y, local_pt.y);
        let rim_col = mix(vec3<f32>(0.78, 0.84, 0.95), spec, 0.45);

        let wave_alpha = clamp(pixel_lit * mix(0.68, 0.98, eff_energy) + bloom, 0.0, 0.95);
        out_rgb = px_col * (pixel_lit * (mix(0.85, 1.32, eff_energy) + 0.18 * kick) + bloom * 0.75) + rim_col * (rim * rim_strength);
        out_alpha = clamp(max(wave_alpha, rim * rim_strength), 0.0, 1.0);
    } else if mode < 1.5 {
        let y_top = max(0.0, local_pt.y);
        let pitch = 2.5;
        let cell_coord = vec2<f32>(local_pt.x, y_top) / pitch;
        let cell = floor(cell_coord);
        let cell_uv = fract(cell_coord);
        let sq = abs(cell_uv - vec2<f32>(0.5));
        let cell_mask = (1.0 - smoothstep(0.32, 0.42, sq.x)) * (1.0 - smoothstep(0.32, 0.42, sq.y));

        let cx = clamp(((cell.x + 0.5) * pitch) / size.x, 0.0, 1.0);
        let cy = (cell.y + 0.5) * pitch;

        let wave = 0.5 + 0.5 * sin(cx * 14.0 - time * 2.2 + seed * 10.0);
        let bell = 0.35 + 0.65 * exp(-pow(abs((cx - 0.5) * 2.2), 2.0));
        let wave_h = 2.5 + 6.5 * energy * bell * (0.45 + 0.55 * wave);
        let n_cell = hash21(cell + vec2<f32>(seed * 13.0, 3.7));
        let twinkle = 0.6 + 0.4 * sin(time * 2.5 + n_cell * 6.2831);

        let density = 1.0 - smoothstep(0.15, 1.02, cy / max(wave_h, 1.0) + (n_cell - 0.5) * 0.52);
        let lit = density * twinkle * cell_mask;
        let bloom = exp(-y_top / 10.0) * bell * 0.14 * energy;

        let col = card_tint(seed, cx);
        let rim = smoothstep(-1.3, -0.1, dist) * (1.0 - smoothstep(-0.1, 0.45, dist));
        let rim_strength = 0.035 + 0.11 * ptr_near;

        out_rgb = col * (lit * 0.68 + bloom * 0.78 + rim * rim_strength);
        out_alpha = clamp(lit * 0.45 + bloom + rim * rim_strength, 0.0, 0.65);
    } else if mode < 2.5 {
        let pitch = 3.5;
        let cell_coord = local_pt / pitch;
        let cell = floor(cell_coord);
        let cell_uv = fract(cell_coord);
        let sq = abs(cell_uv - vec2<f32>(0.5));
        let cell_mask = (1.0 - smoothstep(0.28, 0.38, sq.x)) * (1.0 - smoothstep(0.28, 0.38, sq.y));

        let r = hash21(cell + vec2<f32>(3.1, 9.7));
        let active_star = select(0.0, 1.0, r > 0.9945);
        let twinkle = 0.5 + 0.5 * sin(time * (0.9 + r * 2.0) + r * 50.0);
        let y_fade = smoothstep(size.y * 0.25, size.y * 0.95, local_pt.y);
        let glow = active_star * twinkle * cell_mask * (0.04 + 0.06 * y_fade + 0.07 * ptr_near);
        let col = mix(vec3<f32>(0.36, 0.58, 0.95), vec3<f32>(0.78, 0.52, 0.92), fract(r * 17.3));

        out_rgb = col * glow;
        out_alpha = glow;
    } else {
        let pitch = 3.0;
        let cell_coord = local_pt / pitch;
        let cell = floor(cell_coord);
        let cell_uv = fract(cell_coord);
        let sq = abs(cell_uv - vec2<f32>(0.5));
        let cell_mask = (1.0 - smoothstep(0.28, 0.42, sq.x)) * (1.0 - smoothstep(0.28, 0.42, sq.y));

        let cell_pt = (cell + vec2<f32>(0.5)) * pitch;
        let p = cell_pt / 135.0;
        let t = time * 0.14;

        let q = vec2<f32>(
            fbm(p + vec2<f32>(0.32 * t, -0.18 * t)),
            fbm(p + vec2<f32>(5.2, 1.3) + vec2<f32>(-0.22 * t, 0.27 * t))
        );
        let r = vec2<f32>(
            fbm(p + 2.4 * q + vec2<f32>(1.7, 9.2) + vec2<f32>(0.15 * t, 0.21 * t)),
            fbm(p + 2.4 * q + vec2<f32>(8.3, 2.8) + vec2<f32>(-0.19 * t, -0.14 * t))
        );
        let f = fbm(p + 2.2 * r);

        let nebula = smoothstep(0.32, 0.80, f);
        let ridge = pow(nebula, 2.2);

        let indigo = vec3<f32>(0.18, 0.30, 0.90);
        let ice_cyan = vec3<f32>(0.12, 0.78, 0.96);
        let violet = vec3<f32>(0.76, 0.28, 0.88);
        let peak_silver = vec3<f32>(0.84, 0.94, 1.00);

        var col = mix(indigo, ice_cyan, smoothstep(0.25, 0.78, q.x));
        col = mix(col, violet, smoothstep(0.35, 0.82, r.y) * 0.75);
        col = mix(col, peak_silver, smoothstep(0.35, 0.95, ridge) * 0.50);

        let cell_rnd = hash21(cell + vec2<f32>(11.3, 27.9));
        let twinkle = 0.62 + 0.38 * sin(time * (1.2 + cell_rnd * 2.2) + cell_rnd * 6.2831);
        let px_density = smoothstep(0.08, 0.85, nebula + (cell_rnd - 0.5) * 0.35);
        let pixel_lit = px_density * twinkle * cell_mask;

        let right_fade = 1.0 - smoothstep(0.62, 1.0, uv.x);
        let top_bottom_soft = smoothstep(0.0, 0.05, uv.y) * (1.0 - smoothstep(0.92, 1.0, uv.y) * 0.30);
        let env = right_fade * top_bottom_soft * energy;

        let bloom = nebula * 0.10 * env;
        let ptr_boost = 0.06 * ptr_near * right_fade;
        let alpha = clamp((pixel_lit * 0.23 * env + bloom + ptr_boost), 0.0, 0.30);

        out_rgb = col * alpha;
        out_alpha = alpha;
    }

    out_alpha *= shape_mask;
    if out_alpha <= 0.0005 {
        return vec4f(0.0);
    }
    var rgb = clamp(out_rgb / max(out_alpha, 0.001), vec3<f32>(0.0), vec3<f32>(1.4));
    rgb = linear_to_srgb(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)));
    return vec4<f32>(rgb, out_alpha);
}
`;
