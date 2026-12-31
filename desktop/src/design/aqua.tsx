import { Shader, View, shadersAvailable, signal, type ViewProps } from "nsh";
import { isDefault, preset, space, theme } from "./theme";

// Endpoint colors from aqua::bubble_palette and aqua::stripes.
export const aquaSurfaces = {
  mineStart: "#ddecfd", mineEnd: "#accdf5",
  theirsStart: "#ffffff", theirsEnd: "#eaedf2",
  stripeLight: "#f6f6f6", stripeDark: "#e9e9e9",
} as const;

type BubbleProps = Pick<ViewProps, "children" | "style" | "testID"> & {
  mine: boolean;
  /** Set on every message after the first one within a run by a single sender. */
  joined?: boolean;
  /** Only the last message in the run has a tail. */
  tail?: boolean;
};

// All bubbles share the same shader pipeline.
const refused = signal(false);
export function Bubble(props: BubbleProps) {
  const aqua = () => preset() === "aqua" && shadersAvailable() && !refused();
  const radii = () => {
    const { bubbleRadius: round, bubbleJoin: tight } = theme();
    const top = props.joined ? tight : round;
    const bottom = props.tail === false ? tight : round;
    return props.mine ? [round, top, bottom, round] : [top, round, round, bottom];
  };
  const edge = () => props.mine ? theme().userBubbleBorder : theme().domoBubbleBorder;
  const surface = () => {
    const [tl, tr, br, bl] = radii();
    return {
      borderTopLeftRadius: tl, borderTopRightRadius: tr,
      borderBottomLeftRadius: bl, borderBottomRightRadius: br,
      backgroundColor: props.mine ? theme().userBubble : theme().domoBubble,
      borderColor: edge(), borderWidth: isDefault() ? 0 : 0.5,
    };
  };

  return (
    <View testID={props.testID} style={[{
      maxWidth: 540, minWidth: 38, minHeight: 38, flexShrink: 1,
      paddingHorizontal: isDefault() ? (props.mine ? 14 : 0) : space.md,
      paddingVertical: isDefault() ? (props.mine ? 9 : 0) : space.sm,
    }, !aqua() && surface(), props.style]}>
      <If when={aqua()}>
        <Shader testID={props.testID && props.testID + "-aqua"} accessibilityElementsHidden
          style={{ position: "absolute", left: -10, top: -4, right: -10, bottom: -6, pointerEvents: "none" }}
          source={AQUA} onError={() => refused.set(true)}
          uniforms={{
            radii: radii(), bleed: [10, 4, 10, 6], mine: props.mine ? 1 : 0, tail: props.tail === false ? 0 : 1,
            top: props.mine ? aquaSurfaces.mineStart : aquaSurfaces.theirsStart,
            bottom: props.mine ? aquaSurfaces.mineEnd : aquaSurfaces.theirsEnd, edge: edge(),
          }} />
      </If>
      {props.children}
    </View>
  );
}

// The stripes and bubbles only change on resize or when grouped differently.
// Neither reads nsh.time, even in a chat with hundreds of messages.
export function Pinstripes() {
  return <Shader testID="aqua-stripes" accessibilityElementsHidden
    style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, pointerEvents: "none" }}
    uniforms={{ light: aquaSurfaces.stripeLight, dark: aquaSurfaces.stripeDark }}
    source={`
      struct Uniforms { light: vec3f, dark: vec3f }
      fn shade(uv: vec2f) -> vec4f {
        let band = fract(uv.y * nsh.size.y / 6.0);
        return vec4f(select(uniforms.dark, uniforms.light, band < 0.5), 1.0);
      }
    `} />;
}

// Port of fx.rs. Interpolate and composite in linear RGB, then return the
// straight sRGB that NSH expects. A single SDF joins the tail and body.
const AQUA = /* wgsl */ `
struct Uniforms {
    radii: vec4f,
    bleed: vec4f,
    top: vec3f,
    mine: f32,
    bottom: vec3f,
    tail: f32,
    edge: vec3f,
}

fn srgb_to_linear(c: vec3f) -> vec3f {
    let hi = pow((c + 0.055) / 1.055, vec3f(2.4));
    return select(hi, c / 12.92, c <= vec3f(0.04045));
}

fn linear_to_srgb(c: vec3<f32>) -> vec3<f32> {
    let lo = c * 12.92;
    let hi = 1.055 * pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.4)) - 0.055;
    return select(hi, lo, c <= vec3<f32>(0.0031308));
}

fn sd_rounded_box(p: vec2<f32>, b: vec2<f32>, r: vec4<f32>) -> f32 {
    let rx = select(vec2<f32>(r.x, r.w), vec2<f32>(r.y, r.z), p.x > 0.0);
    let radius = select(rx.x, rx.y, p.y > 0.0);
    let q = abs(p) - b + vec2<f32>(radius);
    return min(max(q.x, q.y), 0.0) + length(max(q, vec2<f32>(0.0))) - radius;
}

fn smin(a: f32, b: f32, k: f32) -> f32 {
    let h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
    return mix(b, a, h) - k * h * (1.0 - h);
}

fn smax(a: f32, b: f32, k: f32) -> f32 {
    return -smin(-a, -b, k);
}

fn sd_aqua_bubble(p_body: vec2<f32>, body_size: vec2<f32>, raw_radii: vec4<f32>, mine: f32, has_tail: f32) -> f32 {
    let max_r = 0.5 * min(body_size.x, body_size.y);
    let radii = min(raw_radii, vec4<f32>(max_r));
    let half_b = 0.5 * body_size;
    let d_box = sd_rounded_box(p_body - half_b, half_b, radii);
    if has_tail < 0.5 {
        return d_box;
    }
    let q = select(
        vec2<f32>(-p_body.x, p_body.y - body_size.y),
        vec2<f32>(p_body.x - body_size.x, p_body.y - body_size.y),
        mine > 0.5
    );
    let d_outer = length(q - vec2<f32>(0.0, -29.0)) - 29.0;
    let d_cut = length(q - vec2<f32>(9.0, -11.0)) - 10.425;
    let d_wedge = smax(d_outer, -d_cut, 1.5);
    let d_tail = smax(d_wedge, smax(-q.y - 14.0, -q.x - min(14.0, half_b.x), 0.5), 0.5);
    return smin(d_box, d_tail, 1.0);
}

fn shade(uv: vec2f) -> vec4f {
    let size = nsh.size;
    let local_pt = uv * size;
    let bleed = uniforms.bleed;
    let body_size = max(size - vec2<f32>(bleed.x + bleed.z, bleed.y + bleed.w), vec2<f32>(1.0, 1.0));
    let p_body = local_pt - bleed.xy;
    let mine = uniforms.mine;
    let has_tail = uniforms.tail;

    let d = sd_aqua_bubble(p_body, body_size, uniforms.radii, mine, has_tail);
    let aa = 0.70 / max(nsh.scale, 1.0);

    let gy = clamp(p_body.y / body_size.y, 0.0, 1.0);
    var fill_rgb = mix(srgb_to_linear(uniforms.top), srgb_to_linear(uniforms.bottom), gy);

    let d_above = sd_aqua_bubble(p_body - vec2<f32>(0.0, 1.0), body_size, uniforms.radii, mine, has_tail);
    let hi_mask = (1.0 - smoothstep(-aa, aa, d + 1.0)) * smoothstep(-aa, aa, d_above + 1.0);
    fill_rgb = mix(fill_rgb, vec3<f32>(1.0), 0.7 * hi_mask);

    let border_mix = smoothstep(-1.0 - aa, -1.0 + aa, d);
    let body_rgb = mix(fill_rgb, srgb_to_linear(uniforms.edge), border_mix);
    let body_alpha = 1.0 - smoothstep(-aa, aa, d);

    let sh_alpha = 0.12 * exp(-0.5 * pow(max(d_above + 0.4, 0.0) / 1.6, 2.0));
    let sh_rgb = vec3<f32>(0.0, 0.01298, 0.08022);

    let out_a = body_alpha + sh_alpha * (1.0 - body_alpha);
    if out_a <= 0.0005 {
        return vec4f(0.0);
    }
    let out_rgb_premul = body_rgb * body_alpha + sh_rgb * sh_alpha * (1.0 - body_alpha);
    var rgb = clamp(out_rgb_premul / max(out_a, 0.001), vec3<f32>(0.0), vec3<f32>(1.0));
    rgb = linear_to_srgb(rgb);
    return vec4<f32>(rgb, out_a);
}
`;
