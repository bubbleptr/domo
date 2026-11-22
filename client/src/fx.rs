//! Domo's custom Metal/WGSL GPU compositor.
//!
//! Under `ThemePreset::PixelGlow` it draws crisp pixel-matrix spectrum waves, detached luminous
//! particles, and pointer-tracked SDF rim glints inside `El::effect` slots. Under every preset it
//! draws the dot matrix domo thinks with ([`MARK_MATRIX`], [`matrix`]). A frame of another preset
//! with no matrix on screen falls straight through to `Frame::draw_ui()`.

use std::collections::HashMap;

use bytemuck::{Pod, Zeroable};
use rune::compose::{Compositor, DeviceKey, Frame};
use rune::render::{EffectSite, KIND_EFFECT};
use rune::{Color, El, el};

use crate::design::{BubbleMaterial, ThemePreset};
use crate::ui::Ui;

pub const MARK_COMPOSER: u32 = 1;
pub const MARK_CARD: u32 = 2;
pub const MARK_AMBIENT: u32 = 3;
pub const MARK_SIDEBAR: u32 = 4;
/// domo's thinking dots: a small matrix running its bubble material's physics.
pub const MARK_MATRIX: u32 = 5;

/// The Aqua chat's pinstriped page ([`pinstripes`]).
pub const MARK_PINSTRIPE: u32 = 6;

/// A Pixel bubble's cells ([`pixel_bubble`]).
pub const MARK_PIXEL_BUBBLE: u32 = 7;
/// The Pixel chat's navy grid page ([`pixel_grid`]).
pub const MARK_PIXEL_GRID: u32 = 8;

/// The shader modes the matrix, the pinstripes and the Pixel bubble and page draw in.
const MODE_MATRIX: f32 = 4.0;
const MODE_PINSTRIPE: f32 = 5.0;
const MODE_PIXEL_BUBBLE: f32 = 6.0;
const MODE_PIXEL_GRID: f32 = 7.0;
/// Where the clock stops under Reduce Motion: every matrix shows a lit, readable frame there.
const STILL_TIME: f32 = 2.4;

/// Slots drawn in one frame. Every Pixel bubble on screen is one (rune draws no slot that is scrolled out of view),
/// so this sits far above what a window shows; one past it is skipped, never drawn with another's uniforms.
const MAX_SLOTS: usize = 256;
const UNIFORM_STRIDE: u64 = 256;

/// Places an effect slot covering its parent container's bounds (`pin(0, 0, 0, 0)`).
pub fn slot(mark: u32, mode: f32, energy: f32, seed: f32) -> El {
    el().pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .effect(mark)
        .effect_data([mode, energy, seed, 0.0])
        .a11y_hidden()
}

/// The dot matrix domo thinks with, `size` points square, running `material`'s physics in `ink`.
pub fn matrix(material: BubbleMaterial, ink: Color, size: f32) -> El {
    let (id, _) = material.matrix();
    el().size(size, size).effect(MARK_MATRIX).effect_data([id, ink.r, ink.g, ink.b]).a11y_hidden()
}

/// Horizontal stripes over the whole of its parent, alternating two greys (their linear level), `stripe` points
/// each, from the top. Static: drawing it asks for no frames.
pub fn pinstripes([light, dark]: [Color; 2], stripe: f32) -> El {
    el().pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).effect(MARK_PINSTRIPE).effect_data([light.g, dark.g, stripe, 0.0]).a11y_hidden()
}

/// A Pixel bubble's cells: a slot over its parent bubble, one cell wider on every side (and the tail's reach wider on
/// the sender's side when `tail`), so a cell whose centre is inside the bubble draws whole. `joins` says which corners
/// (top-left, top-right, bottom-right, bottom-left) meet another bubble of the run.
pub fn pixel_bubble(mine: bool, tail: bool, joins: [bool; 4]) -> El {
    use crate::design::pixel::{CELL, TAIL_OUT};
    let reach = if tail { CELL + TAIL_OUT } else { CELL };
    let (left, right) = if mine { (CELL, reach) } else { (reach, CELL) };
    let mut flags = u32::from(mine) | u32::from(tail) << 1;
    for (i, joined) in joins.into_iter().enumerate() {
        flags |= u32::from(joined) << (2 + i);
    }
    el().pin(Some(-left), Some(-CELL), Some(-right), Some(-CELL))
        .effect(MARK_PIXEL_BUBBLE)
        .effect_data([flags as f32, left, right, CELL])
        .a11y_hidden()
}

/// The Pixel page under the chat: navy with faint lines on the bubbles' cell grid. Static.
pub fn pixel_grid() -> El {
    el().pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).effect(MARK_PIXEL_GRID).a11y_hidden()
}

/// The Pixel modes' part of a slot's uniform: where the slot is in the window, the grid, and the material's paint
/// (zero for every other slot).
fn pixel_uniform(site: &EffectSite<'_>, env_scale: f32) -> SlotUniform {
    use crate::design::pixel;
    let rgba = |c: Color| [c.r, c.g, c.b, c.a];
    let place = |flags: f32| {
        let win = [site.instance.rect[0], site.instance.rect[1], site.origin[0], site.origin[1]];
        (win, [env_scale, site.scale / env_scale, flags, pixel::CELL])
    };
    match site.mark {
        MARK_PIXEL_BUBBLE => {
            let flags = site.data[0];
            let (win, cell) = place(flags);
            let mine = (flags as u32) & 1 != 0;
            SlotUniform {
                win,
                cell,
                fill: rgba(pixel::fill(mine)),
                outline: rgba(pixel::outline()),
                reach: [site.data[1], site.data[3], site.data[2], site.data[3]],
                corner: [pixel::RADIUS, pixel::JOIN, 0.0, 0.0],
                tail: [pixel::TAIL_IN, pixel::TAIL_OUT, pixel::TAIL_H, 0.0],
                ..SlotUniform::zeroed()
            }
        }
        MARK_PIXEL_GRID => {
            let (win, cell) = place(0.0);
            SlotUniform { win, cell, fill: rgba(pixel::page()), outline: rgba(pixel::grid_line()), ..SlotUniform::zeroed() }
        }
        _ => SlotUniform::zeroed(),
    }
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct SlotUniform {
    /// `[x_pt, y_pt, w_pt, h_pt]` relative to the current pass origin.
    rect_origin: [f32; 4],
    /// `[tl, tr, br, bl]` corner radii in logical points.
    radii: [f32; 4],
    /// `[target_w_pt, target_h_pt, scale, srgb_blend (0.0 or 1.0)]`.
    target: [f32; 4],
    /// `[ptr_x_pt, ptr_y_pt, ptr_valid (0.0 or 1.0), time_sec]`.
    pointer: [f32; 4],
    /// `[mode, smoothed_energy, seed, 0.0]`.
    params: [f32; 4],
    /// `[cadence_0_to_1, key_kick_0_to_1, continuous_wave_phase, 0.0]`.
    cadence: [f32; 4],
    /// Linear `[r, g, b, 1]` ink (the matrix's dots).
    ink: [f32; 4],
    /// Pixel modes, in device pixels: `[slot_x, slot_y, pass_origin_x, pass_origin_y]` in the window.
    win: [f32; 4],
    /// Pixel modes: `[points_to_pixels, element_scale, flags, cell_pt]`.
    cell: [f32; 4],
    /// Pixel modes, linear premultiplied-free RGBA: the bubble's fill (the page's navy).
    fill: [f32; 4],
    /// Pixel modes: the outline (the page's grid line).
    outline: [f32; 4],
    /// Pixel bubble: the slot's reach past the bubble `[left, top, right, bottom]` in points.
    reach: [f32; 4],
    /// Pixel bubble: `[radius, join_radius, 0, 0]`.
    corner: [f32; 4],
    /// Pixel bubble: the tail `[in, out, height, 0]`.
    tail: [f32; 4],
    /// Pad to 256 bytes so each slot aligns to WebGPU's `min_uniform_buffer_offset_alignment`.
    _pad: [f32; 8],
}

const _: () = assert!(std::mem::size_of::<SlotUniform>() == UNIFORM_STRIDE as usize);

const PIXEL_GLOW_WGSL: &str = r#"
struct SlotUniform {
    rect_origin: vec4<f32>,
    radii: vec4<f32>,
    viewport_info: vec4<f32>,
    pointer: vec4<f32>,
    params: vec4<f32>,
    cadence: vec4<f32>,
    ink: vec4<f32>,
    win: vec4<f32>,
    cell: vec4<f32>,
    fill: vec4<f32>,
    outline: vec4<f32>,
    reach: vec4<f32>,
    corner: vec4<f32>,
    tail: vec4<f32>,
};

@group(0) @binding(0)
var<uniform> u: SlotUniform;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) local_pt: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
    let uv = vec2<f32>(f32(vid & 1u), f32((vid >> 1u) & 1u));
    let local_pt = uv * u.rect_origin.zw;
    let pos_pt = u.rect_origin.xy + local_pt;
    let ndc = vec2<f32>(
        (pos_pt.x / max(u.viewport_info.x, 1.0)) * 2.0 - 1.0,
        1.0 - (pos_pt.y / max(u.viewport_info.y, 1.0)) * 2.0
    );
    var out: VsOut;
    out.pos = vec4<f32>(ndc, 0.0, 1.0);
    out.local_pt = local_pt;
    return out;
}

fn sd_rounded_box(p: vec2<f32>, b: vec2<f32>, r: vec4<f32>) -> f32 {
    let rx = select(vec2<f32>(r.x, r.w), vec2<f32>(r.y, r.z), p.x > 0.0);
    let radius = select(rx.x, rx.y, p.y > 0.0);
    let q = abs(p) - b + vec2<f32>(radius);
    return min(max(q.x, q.y), 0.0) + length(max(q, vec2<f32>(0.0))) - radius;
}

fn hash21(p: vec2<f32>) -> f32 {
    let q = fract(p * vec2<f32>(123.34, 456.21));
    let d = dot(q, q + 45.32);
    return fract(d * (q.x + q.y));
}

fn hash11(x: f32) -> f32 {
    return fract(sin(x * 127.1 + 311.7) * 43758.5453);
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
    // Seamless cyclic ramp: the last stop blends back into the first so `t` may scroll freely.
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
    // Idle: ice-cyan / periwinkle / violet / rose / mint loop, soft but clearly hued.
    let cool = loop5(
        t,
        vec3<f32>(0.34, 0.80, 0.98),
        vec3<f32>(0.46, 0.56, 1.00),
        vec3<f32>(0.74, 0.48, 0.96),
        vec3<f32>(0.96, 0.56, 0.78),
        vec3<f32>(0.42, 0.92, 0.80)
    );
    // Active: prismatic coral -> magenta -> gold -> mint -> cyan-blue loop.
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
    // 0.0..0.33 = active (ice-cyan -> periwinkle), 0.33..0.66 = attention (amber -> coral), >=0.66 = pass (mint -> cyan)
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

// The thinking matrix. Each material's field is a smooth function of time `t` and the dot's centre `c` in the
// unit square (y down), giving 0 (at rest) to 1 (lit).

// Solid: a plucked string across the middle, its fundamental plus a quieter second mode at twice the frequency.
fn matrix_solid(c: vec2<f32>, t: f32) -> f32 {
    let w = 6.2831853 / 1.15;
    let y = 0.5 + 0.30 * sin(3.1415927 * c.x) * cos(w * t) + 0.13 * sin(6.2831853 * c.x) * cos(2.0 * w * t + 0.6);
    let d = (c.y - y) / 0.13;
    return exp(-0.5 * d * d);
}

// Aqua: a drop every 0.9 s at a scattered spot, rings travelling out and dying away: an exponentially decaying
// cosine in radius minus time. Each drop keeps its own age, so a new one never resets the ones before it.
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

fn dist_segment(p: vec2<f32>, a: vec2<f32>, b: vec2<f32>) -> f32 {
    let ab = b - a;
    let h = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-5), 0.0, 1.0);
    return length(p - a - ab * h);
}

// Pixel: a pendulum hung from the top middle, angle 0.9 cos(2πt / 1.1 s): the bob bright, the rod faint.
fn matrix_pixel(c: vec2<f32>, t: f32) -> f32 {
    let a = 0.9 * cos(6.2831853 * t / 1.1);
    let pivot = vec2<f32>(0.5, 0.0);
    let bob = pivot + 0.72 * vec2<f32>(sin(a), cos(a));
    let db = length(c - bob) / 0.17;
    let dr = dist_segment(c, pivot, bob) / 0.09;
    return max(exp(-0.5 * db * db), 0.38 * exp(-0.5 * dr * dr));
}

fn matrix_field(material: f32, c: vec2<f32>, t: f32) -> f32 {
    if material > 1.5 {
        return matrix_pixel(c, t);
    } else if material > 0.5 {
        return matrix_aqua(c, t);
    }
    return matrix_solid(c, t);
}

// Pixel: whether `p` (the bubble's own points, origin top-left) is inside a bubble `size` with corner `radii`, or
// inside its stepped tail when it has one.
fn pixel_inside(p: vec2<f32>, size: vec2<f32>, radii: vec4<f32>, mine: bool, tail: bool) -> bool {
    if sd_rounded_box(p - 0.5 * size, 0.5 * size, radii) <= 0.0 {
        return true;
    }
    if !tail {
        return false;
    }
    let tx = select(-p.x, p.x - size.x, mine);
    let ty = p.y - size.y;
    let tin = u.tail.x;
    let tout = u.tail.y;
    let th = u.tail.z;
    return tx >= -tin && tx <= tout && ty >= -th && ty <= 0.0 && ty >= -th + (tx + tin) * th / (tin + tout);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let size = max(u.rect_origin.zw, vec2<f32>(1.0, 1.0));
    let half_size = 0.5 * size;
    let dist = sd_rounded_box(in.local_pt - half_size, half_size, u.radii);
    let aa = 0.70 / max(u.viewport_info.z, 1.0);
    let shape_mask = 1.0 - smoothstep(-aa, aa, dist);
    if shape_mask <= 0.001 {
        discard;
    }

    let mode = u.params.x;
    let energy = clamp(u.params.y, 0.0, 1.0);
    let seed = u.params.z;
    let time = u.pointer.w;

    // Pointer position in slot-local logical points
    let ptr_local = u.pointer.xy - u.rect_origin.xy;
    let ptr_valid = u.pointer.z;
    let ptr_dist = length(in.local_pt - ptr_local);
    let ptr_near = ptr_valid * exp(-ptr_dist * 0.011);

    var out_rgb = vec3<f32>(0.0);
    var out_alpha = 0.0;

    if mode > 6.5 {
        // MODE 7: the Pixel page: navy, with a one-point line on every cell edge, on the window's grid.
        let win_pt = (in.pos.xy + u.win.zw) / max(u.cell.x, 1e-4);
        let along = fract(win_pt / u.cell.w) * u.cell.w;
        let line = select(0.0, u.outline.a, along.x < 1.0 || along.y < 1.0);
        out_rgb = mix(u.fill.rgb, u.outline.rgb, line);
        out_alpha = 1.0;
    } else if mode > 5.5 {
        // MODE 6: a Pixel bubble. Each cell of the window's grid tests its centre against the bubble's shape where the
        // bubble is drawn now (scaled while it enters), so the bubble grows and moves cell by cell. Inside cells
        // touching an outside one are the outline.
        let px = max(u.cell.x, 1e-4);
        let k = max(u.cell.y, 1e-4);
        let flags = u32(u.cell.z + 0.5);
        let mine = (flags & 1u) != 0u;
        let tail = (flags & 2u) != 0u;
        let radii = select(vec4<f32>(u.corner.x), vec4<f32>(u.corner.y), vec4<bool>(
            (flags & 4u) != 0u, (flags & 8u) != 0u, (flags & 16u) != 0u, (flags & 32u) != 0u));
        let cell_pt = u.cell.w;
        let size = u.rect_origin.zw - vec2<f32>(u.reach.x + u.reach.z, u.reach.y + u.reach.w);
        let origin = u.win.xy / px + u.reach.xy * k;
        let win_pt = (in.pos.xy + u.win.zw) / px;
        let centre = (floor(win_pt / cell_pt) + vec2<f32>(0.5)) * cell_pt;
        let p = (centre - origin) / k;
        if !pixel_inside(p, size, radii, mine, tail) {
            discard;
        }
        let step = cell_pt / k;
        let edge = !pixel_inside(p + vec2<f32>(step, 0.0), size, radii, mine, tail)
            || !pixel_inside(p - vec2<f32>(step, 0.0), size, radii, mine, tail)
            || !pixel_inside(p + vec2<f32>(0.0, step), size, radii, mine, tail)
            || !pixel_inside(p - vec2<f32>(0.0, step), size, radii, mine, tail);
        out_rgb = select(u.fill.rgb, u.outline.rgb, edge);
        out_alpha = 1.0;
    } else if mode > 4.5 {
        // MODE 5: pinstripes: `ink.x` and `ink.y` grey levels alternating every `ink.z` points down the slot.
        let band = fract(in.local_pt.y / (2.0 * u.ink.z));
        let level = select(u.ink.y, u.ink.x, band < 0.5);
        out_rgb = vec3<f32>(level);
        out_alpha = 1.0;
    } else if mode > 3.5 {
        // MODE 4: the thinking matrix: flat dots, faint at rest and fuller as they light, one ink.
        let material = u.params.z;
        let n = select(5.0, 6.0, material > 1.5);
        let cell_size = size / n;
        let cell = clamp(floor(in.local_pt / cell_size), vec2<f32>(0.0), vec2<f32>(n - 1.0));
        let centre = (cell + vec2<f32>(0.5)) / n;
        // Motion blur: the frame averages a 1/30 s shutter.
        var lit = 0.0;
        for (var i = 0; i < 4; i = i + 1) {
            lit += matrix_field(material, centre, time - f32(i) * (1.0 / 90.0));
        }
        lit = lit * 0.25;
        if material > 1.5 {
            // Four levels, as a pixel display would show them.
            lit = floor(lit * 3.999) / 3.0;
        }
        // Round dots, square ones for Pixel, each about two thirds of its cell.
        let f = (in.local_pt - (cell + vec2<f32>(0.5)) * cell_size) / cell_size;
        let edge = select(length(f), max(abs(f.x), abs(f.y)), material > 1.5);
        let aa_cell = aa / max(min(cell_size.x, cell_size.y), 1.0);
        let dot_mask = 1.0 - smoothstep(0.36 - aa_cell, 0.36 + aa_cell, edge);
        let alpha = (0.26 + 0.74 * lit) * dot_mask;
        out_rgb = u.ink.rgb * alpha;
        out_alpha = alpha;
    } else if mode < 0.5 {
        // MODE 0: Composer hero bottom-edge pixel-matrix spectrum wave + detached sparkles + pointer rim
        let cad = clamp(u.cadence.x, 0.0, 1.0);
        let kick = clamp(u.cadence.y, 0.0, 1.0);
        let wave_t = u.cadence.z;
        let eff_energy = clamp(max(energy, 0.35 + 0.65 * cad), 0.0, 1.0);

        let ux = clamp(in.local_pt.x / size.x, 0.0, 1.0);
        let y_bottom = max(0.0, size.y - in.local_pt.y);

        // Pixel grid (2.75pt pitch, square diode cells with dark spacing)
        let pitch = 2.75;
        let cell_coord = vec2<f32>(in.local_pt.x, y_bottom) / pitch;
        let cell = floor(cell_coord);
        let cell_uv = fract(cell_coord);
        let sq = abs(cell_uv - vec2<f32>(0.5));
        let cell_mask = (1.0 - smoothstep(0.32, 0.42, sq.x)) * (1.0 - smoothstep(0.32, 0.42, sq.y));

        // Center x of this cell normalized [0..1]
        let cx = clamp(((cell.x + 0.5) * pitch) / size.x, 0.0, 1.0);
        let cy = (cell.y + 0.5) * pitch;

        // Horizontal envelope: strong central ridge + corner hugging glow, subtly attracted to cursor X
        let ptr_x_norm = clamp(ptr_local.x / size.x, 0.0, 1.0);
        let ptr_pull = ptr_valid * exp(-abs(cx - ptr_x_norm) * 5.0) * 0.45 * smoothstep(0.0, 1.0, ptr_near + 0.25);
        let bell = exp(-pow((cx - 0.5) * 2.40, 2.0));
        let edge_flare = 0.22 * exp(-pow((cx - 0.10) * 8.0, 2.0)) + 0.16 * exp(-pow((cx - 0.90) * 8.0, 2.0));

        // Multi-octave wave height driven by CPU-integrated continuous wave_t + typing cadence & kick
        let w1 = 0.5 + 0.5 * sin(cx * 17.0 - wave_t * 2.6);
        let w2 = 0.5 + 0.5 * sin(cx * 31.0 + wave_t * 3.8 + 1.4);
        let w3 = 0.5 + 0.5 * cos(cx * 49.0 - wave_t * 5.1);
        let harmonic = 0.50 * w1 + 0.32 * w2 + 0.18 * w3;

        let base_amp = mix(4.2, 7.5, eff_energy) + 5.2 * cad + 2.5 * kick;
        let raw_wave_h = 1.8 + base_amp * (0.45 + 0.55 * harmonic) * (0.28 + 0.72 * bell + edge_flare + ptr_pull);
        let wave_h = min(raw_wave_h, min(14.0, size.y * 0.30));

        // Vertical decay through the wave
        let v_norm = cy / max(wave_h, 1.0);
        let n_cell = hash21(cell + vec2<f32>(floor(wave_t * 3.0) * 0.0, 7.1));
        let twinkle = 0.55 + 0.45 * sin(wave_t * (2.6 + n_cell * 4.5) + n_cell * 6.2831);

        // Main pixel body density: solid near bottom row, breaks up smoothly near crest
        let density = smoothstep(1.06, 0.15, v_norm + (n_cell - 0.5) * 0.50);

        // Detached upward-floating sparkle pixels leaping higher on fast typing while clearing text above
        let drift_cell = vec2<f32>(cell.x, floor(cell_coord.y - wave_t * 1.55));
        let spark_rnd = hash21(drift_cell + vec2<f32>(19.3, 41.7));
        let spark_top = min(wave_h * (1.45 + 0.55 * cad + 0.18 * kick), min(20.0, size.y * 0.42));
        let spark_band = smoothstep(wave_h * 0.65, wave_h * 1.05, cy) * (1.0 - smoothstep(wave_h * 1.05, spark_top, cy));
        let spark_thresh = clamp(mix(0.96, 0.90, eff_energy) - 0.065 * cad - 0.03 * kick, 0.80, 0.96);
        let text_clear = 1.0 - smoothstep(14.0, 21.0, cy);
        let spark = select(0.0, 1.0, spark_rnd > spark_thresh) * spark_band * text_clear * (0.45 + 0.55 * twinkle) * (1.0 + 0.35 * cad + 0.25 * kick);

        let pixel_lit = clamp(density * (0.68 + 0.32 * twinkle) + spark * 1.2, 0.0, 1.0) * cell_mask;

        // Soft luminous radial bloom under the pixel matrix
        let bloom_y = exp(-y_bottom / (mix(6.0, 9.5, eff_energy) + 2.5 * cad + 1.2 * kick));
        let bloom_x = 0.28 + 0.72 * bell + ptr_pull * 0.35;
        let bloom = bloom_y * bloom_x * (mix(0.12, 0.24, eff_energy) + 0.06 * cad + 0.04 * kick);

        // Flowing palette coordinate: hues drift across the matrix over time (faster while typing),
        // warped by low-frequency noise so it breathes rather than scrolling like a conveyor belt.
        let warp = vnoise(vec2<f32>(cx * 2.2 + 3.1, wave_t * 0.22)) - 0.5;
        let spec = spectrum(cx * 0.85 - wave_t * 0.09 + warp * 0.55 + cy * 0.004, eff_energy);
        // Core crest pixels glow slightly warmer/whiter toward white-hot peaks
        let hot_core = pow(clamp(1.0 - v_norm, 0.0, 1.0), 2.2) * (0.28 + 0.35 * eff_energy + 0.20 * kick);
        let px_col = mix(spec, vec3<f32>(1.0, 0.98, 0.96), hot_core * 0.55);

        // Subtle pointer-tracked 1pt SDF rim hairline
        let rim = smoothstep(-1.4, -0.1, dist) * (1.0 - smoothstep(-0.1, 0.5, dist));
        let rim_strength = 0.05 + 0.14 * ptr_near + (0.08 * eff_energy + 0.05 * cad) * smoothstep(size.y * 0.35, size.y, in.local_pt.y);
        let rim_col = mix(vec3<f32>(0.78, 0.84, 0.95), spec, 0.45);

        let wave_alpha = clamp(pixel_lit * mix(0.68, 0.98, eff_energy) + bloom, 0.0, 0.95);
        out_rgb = px_col * (pixel_lit * (mix(0.85, 1.32, eff_energy) + 0.18 * kick) + bloom * 0.75) + rim_col * (rim * rim_strength);
        out_alpha = clamp(max(wave_alpha, rim * rim_strength), 0.0, 1.0);
    } else if mode < 1.5 {
        // MODE 1: Refined header/top-edge pixel shimmer + pointer rim on active Task / Decision cards
        let y_top = max(0.0, in.local_pt.y);
        let pitch = 2.5;
        let cell_coord = vec2<f32>(in.local_pt.x, y_top) / pitch;
        let cell = floor(cell_coord);
        let cell_uv = fract(cell_coord);
        let sq = abs(cell_uv - vec2<f32>(0.5));
        let cell_mask = (1.0 - smoothstep(0.32, 0.42, sq.x)) * (1.0 - smoothstep(0.32, 0.42, sq.y));

        let cx = clamp(((cell.x + 0.5) * pitch) / size.x, 0.0, 1.0);
        let cy = (cell.y + 0.5) * pitch;

        let wave = 0.5 + 0.5 * sin(cx * 14.0 - time * 2.2 + seed * 10.0);
        let bell = 0.35 + 0.65 * exp(-pow((cx - 0.5) * 2.2, 2.0));
        let wave_h = 2.5 + 6.5 * energy * bell * (0.45 + 0.55 * wave);
        let n_cell = hash21(cell + vec2<f32>(seed * 13.0, 3.7));
        let twinkle = 0.6 + 0.4 * sin(time * 2.5 + n_cell * 6.2831);

        let density = smoothstep(1.02, 0.15, cy / max(wave_h, 1.0) + (n_cell - 0.5) * 0.52);
        let lit = density * twinkle * cell_mask;
        let bloom = exp(-y_top / 10.0) * bell * 0.14 * energy;

        let col = card_tint(seed, cx);
        let rim = smoothstep(-1.3, -0.1, dist) * (1.0 - smoothstep(-0.1, 0.45, dist));
        let rim_strength = 0.035 + 0.11 * ptr_near;

        out_rgb = col * (lit * 0.68 + bloom * 0.78 + rim * rim_strength);
        out_alpha = clamp(lit * 0.45 + bloom + rim * rim_strength, 0.0, 0.65);
    } else if mode < 2.5 {
        // MODE 2: Quiet ambient pixel dust on the obsidian chat background
        let pitch = 3.5;
        let cell_coord = in.local_pt / pitch;
        let cell = floor(cell_coord);
        let cell_uv = fract(cell_coord);
        let sq = abs(cell_uv - vec2<f32>(0.5));
        let cell_mask = (1.0 - smoothstep(0.28, 0.38, sq.x)) * (1.0 - smoothstep(0.28, 0.38, sq.y));

        let r = hash21(cell + vec2<f32>(3.1, 9.7));
        let active_star = select(0.0, 1.0, r > 0.9945);
        let twinkle = 0.5 + 0.5 * sin(time * (0.9 + r * 2.0) + r * 50.0);
        let y_fade = smoothstep(size.y * 0.25, size.y * 0.95, in.local_pt.y);
        let glow = active_star * twinkle * cell_mask * (0.04 + 0.06 * y_fade + 0.07 * ptr_near);
        let col = mix(vec3<f32>(0.36, 0.58, 0.95), vec3<f32>(0.78, 0.52, 0.92), fract(r * 17.3));

        out_rgb = col * glow;
        out_alpha = glow;
    } else {
        // MODE 3: Inigo Quilez Domain-Warped fBm pixel nebula for the Pixel Glow sidebar
        let uv = clamp(in.local_pt / size, vec2<f32>(0.0), vec2<f32>(1.0));
        let pitch = 3.0;
        let cell_coord = in.local_pt / pitch;
        let cell = floor(cell_coord);
        let cell_uv = fract(cell_coord);
        let sq = abs(cell_uv - vec2<f32>(0.5));
        let cell_mask = (1.0 - smoothstep(0.28, 0.42, sq.x)) * (1.0 - smoothstep(0.28, 0.42, sq.y));

        // Sample the warped field at each pixel cell center so every square diode holds one coherent value
        let cell_pt = (cell + vec2<f32>(0.5)) * pitch;
        let p = cell_pt / 135.0;
        let t = time * 0.14;

        // Nested domain warping: f(p) = fbm(p + fbm(p + fbm(p, t)))
        let q = vec2<f32>(
            fbm(p + vec2<f32>(0.32 * t, -0.18 * t)),
            fbm(p + vec2<f32>(5.2, 1.3) + vec2<f32>(-0.22 * t, 0.27 * t))
        );
        let r = vec2<f32>(
            fbm(p + 2.4 * q + vec2<f32>(1.7, 9.2) + vec2<f32>(0.15 * t, 0.21 * t)),
            fbm(p + 2.4 * q + vec2<f32>(8.3, 2.8) + vec2<f32>(-0.19 * t, -0.14 * t))
        );
        let f = fbm(p + 2.2 * r);

        // Carve dark obsidian voids & bright nebula ridges
        let nebula = smoothstep(0.32, 0.80, f);
        let ridge = pow(nebula, 2.2);

        // Organic palette driven by intermediate warp vectors q & r
        let indigo = vec3<f32>(0.18, 0.30, 0.90);
        let ice_cyan = vec3<f32>(0.12, 0.78, 0.96);
        let violet = vec3<f32>(0.76, 0.28, 0.88);
        let peak_silver = vec3<f32>(0.84, 0.94, 1.00);

        var col = mix(indigo, ice_cyan, smoothstep(0.25, 0.78, q.x));
        col = mix(col, violet, smoothstep(0.35, 0.82, r.y) * 0.75);
        col = mix(col, peak_silver, smoothstep(0.35, 0.95, ridge) * 0.50);

        // Stochastic pixel breakup & gentle twinkle along nebula tendrils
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
        discard;
    }
    var rgb = clamp(out_rgb / max(out_alpha, 0.001), vec3<f32>(0.0), vec3<f32>(1.4));
    if u.viewport_info.w > 0.5 {
        rgb = linear_to_srgb(clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)));
    }
    return vec4<f32>(rgb * out_alpha, out_alpha);
}
"#;

struct GpuResources {
    #[allow(dead_code)]
    device: wgpu::Device,
    shader: wgpu::ShaderModule,
    pipeline_layout: wgpu::PipelineLayout,
    uniform_buf: wgpu::Buffer,
    bind_group: wgpu::BindGroup,
    pipelines: HashMap<wgpu::TextureFormat, wgpu::RenderPipeline>,
}

impl GpuResources {
    fn new(device: &wgpu::Device) -> Self {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("domo-pixel-glow"),
            source: wgpu::ShaderSource::Wgsl(PIXEL_GLOW_WGSL.into()),
        });
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("domo-pixel-glow-bgl"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: true,
                    min_binding_size: std::num::NonZeroU64::new(UNIFORM_STRIDE),
                },
                count: None,
            }],
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("domo-pixel-glow-layout"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        let uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("domo-pixel-glow-uniforms"),
            size: (MAX_SLOTS as u64) * UNIFORM_STRIDE,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("domo-pixel-glow-bg"),
            layout: &bgl,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                    buffer: &uniform_buf,
                    offset: 0,
                    size: std::num::NonZeroU64::new(UNIFORM_STRIDE),
                }),
            }],
        });
        Self { device: device.clone(), shader, pipeline_layout, uniform_buf, bind_group, pipelines: HashMap::new() }
    }

    fn pipeline(&mut self, format: wgpu::TextureFormat) -> &wgpu::RenderPipeline {
        let Self { device, shader, pipeline_layout, pipelines, .. } = self;
        pipelines.entry(format).or_insert_with(|| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("domo-pixel-glow-pipe"),
                layout: Some(pipeline_layout),
                vertex: wgpu::VertexState {
                    module: shader,
                    entry_point: Some("vs_main"),
                    compilation_options: Default::default(),
                    buffers: &[],
                },
                primitive: wgpu::PrimitiveState { topology: wgpu::PrimitiveTopology::TriangleStrip, ..Default::default() },
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState {
                    module: shader,
                    entry_point: Some("fs_main"),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format,
                        blend: Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            })
        })
    }
}

/// Tracks composer typing cadence via a leaky-bucket integrator and continuous wave phase.
pub struct TypingCadence {
    last_fingerprint: Option<(usize, u64)>,
    raw_level: f32,
    smoothed: f32,
    kick: f32,
    phase: f32,
}

impl TypingCadence {
    pub fn new() -> Self {
        Self { last_fingerprint: None, raw_level: 0.0, smoothed: 0.0, kick: 0.0, phase: 2.4 }
    }

    fn fingerprint(text: &str) -> (usize, u64) {
        let mut h: u64 = 0xcbf29ce484222325;
        for &b in text.as_bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        (text.len(), h)
    }

    /// Updates cadence from the current composer display text and frame `dt`, returning
    /// `(cadence_0_to_1, key_kick_0_to_1, continuous_phase)`.
    pub fn update(&mut self, text: &str, dt: f32, reduced_motion: bool) -> (f32, f32, f32) {
        let fp = Self::fingerprint(text);
        let changed = match self.last_fingerprint {
            None => {
                self.last_fingerprint = Some(fp);
                false
            }
            Some(prev) if prev != fp => {
                self.last_fingerprint = Some(fp);
                true
            }
            Some(_) => false,
        };

        if reduced_motion {
            self.raw_level = 0.0;
            self.smoothed = 0.0;
            self.kick = 0.0;
            return (0.0, 0.0, 2.4);
        }

        if changed {
            self.raw_level = (self.raw_level + 0.26).min(1.6);
            self.kick = (self.kick + 0.45).min(1.0);
        }

        let dt = dt.clamp(0.0, 0.1);
        if dt > 0.0 {
            self.raw_level *= (-dt * 1.9).exp();
            self.kick *= (-dt * 10.5).exp();
            let target = (self.raw_level / 1.15).clamp(0.0, 1.0);
            let alpha = 1.0 - (-dt * 11.0).exp();
            self.smoothed += (target - self.smoothed) * alpha;
            self.phase += dt * (1.0 + 1.8 * self.smoothed);
        } else {
            self.smoothed = (self.raw_level / 1.15).clamp(0.0, 1.0);
        }

        (self.smoothed, self.kick, self.phase)
    }
}

impl Default for TypingCadence {
    fn default() -> Self {
        Self::new()
    }
}

/// Compositor driving `ThemePreset::PixelGlow`'s GPU effect slots and, under every preset, the
/// thinking matrix; other frames stay on Rune's fast default path.
pub struct DomoCompositor {
    device_key: Option<DeviceKey>,
    gpu: Option<GpuResources>,
    composer_energy: f32,
    cadence: TypingCadence,
    active: bool,
    animating: bool,
}

impl DomoCompositor {
    pub fn new() -> Self {
        Self {
            device_key: None,
            gpu: None,
            composer_energy: 0.28,
            cadence: TypingCadence::new(),
            active: false,
            animating: false,
        }
    }
}

impl Default for DomoCompositor {
    fn default() -> Self {
        Self::new()
    }
}

impl Compositor<Ui> for DomoCompositor {
    fn render(&mut self, f: &mut Frame<'_, Ui>) {
        // Other presets paint only the thinking matrix (and Aqua its pinstripes). Look for a matrix while domo is
        // thinking, and for as long as one was drawn (it fades out after the line goes); otherwise Rune draws the
        // frame as it would without us.
        let glow = f.rt.state.theme == ThemePreset::PixelGlow;
        let striped = matches!(f.rt.state.theme, ThemePreset::Aqua | ThemePreset::Pixel);
        let has_matrix = |f: &Frame<'_, Ui>| f.rt.instances.iter().zip(&f.rt.marks).any(|(i, m)| i.params[1] == KIND_EFFECT && *m == MARK_MATRIX);
        if !glow && !striped && !((f.rt.state.thinking_label().is_some() || self.active) && has_matrix(f)) {
            self.active = false;
            self.animating = false;
            f.draw_ui();
            return;
        }

        let key = f.device_key();
        if self.device_key != Some(key) {
            self.device_key = Some(key);
            self.gpu = Some(GpuResources::new(f.device));
        }
        let Some(res) = self.gpu.as_mut() else {
            f.draw_ui();
            return;
        };

        // Determine target energy for the hero composer wave from live UI state.
        let has_composer_slot = f.rt.instances.iter().any(|inst| inst.params[1] == KIND_EFFECT);
        let target_energy = f
            .rt
            .instances
            .iter()
            .zip(f.rt.marks.iter())
            .find(|(inst, mark)| inst.params[1] == KIND_EFFECT && **mark == MARK_COMPOSER)
            .map(|(inst, _)| inst.uv[1])
            .unwrap_or(0.28);

        let dt = (f.dt as f32).clamp(0.0, 0.1);
        if dt == 0.0 {
            self.composer_energy = target_energy;
        } else {
            let alpha = 1.0 - (-dt * 8.0).exp();
            self.composer_energy += (target_energy - self.composer_energy) * alpha;
        }

        let time_sec = if f.rt.reduced_motion { STILL_TIME } else { f.rt.t as f32 + STILL_TIME };
        let (shown, _) = f.rt.state.composer.display();
        let (mut cad, mut kick, wave_phase) = self.cadence.update(&shown, dt, f.rt.reduced_motion);
        if let Some(preview) = f.rt.state.fx_cadence_preview
            && !f.rt.reduced_motion
        {
            cad = preview.clamp(0.0, 1.0);
            kick = (preview * 0.45).clamp(0.0, 1.0);
        }
        let env_scale = f.rt.env.scale.max(0.001);
        let pointer = f.rt.pointer();
        let smoothed_composer_energy = self.composer_energy;

        let clear = f.rt.clear_color();
        f.ui.prepare(f.device, f.queue, &mut f.rt.text.atlas, &f.rt.instances, f.size);

        let mut slot_idx = 0usize;
        // Whether anything drawn moves on its own (the pinstripes don't).
        let mut moving = false;
        let queue = f.queue;
        f.ui.draw_with(f.encoder, f.target, clear, &mut |pass, site: &EffectSite<'_>| {
            if slot_idx >= MAX_SLOTS {
                return;
            }
            let s = site.scale.max(0.001);
            let rw = site.instance.rect[2] / s;
            let rh = site.instance.rect[3] / s;
            if rw <= 0.5 || rh <= 0.5 {
                return;
            }
            let rx = (site.instance.rect[0] - site.origin[0]) / s;
            let ry = (site.instance.rect[1] - site.origin[1]) / s;
            let radii = site.instance.radii.map(|r| r.abs() / s);
            let target_w = site.size[0] as f32 / s;
            let target_h = site.size[1] as f32 / s;

            let (ptr_x, ptr_y, ptr_valid) = match pointer {
                Some((px, py)) => ((px * env_scale - site.origin[0]) / s, (py * env_scale - site.origin[1]) / s, 1.0),
                None => (0.0, 0.0, 0.0),
            };

            let matrix = site.mark == MARK_MATRIX;
            let stripes = site.mark == MARK_PINSTRIPE;
            let pixel = site.mark == MARK_PIXEL_BUBBLE || site.mark == MARK_PIXEL_GRID;
            if !glow && !matrix && !stripes && !pixel {
                return;
            }
            moving |= glow || matrix;
            // A matrix carries `[material, r, g, b]`, pinstripes `[light, dark, stripe, _]`; the others
            // `[mode, energy, seed, _]`.
            let (mode, energy, seed, ink) = if matrix {
                (MODE_MATRIX, 1.0, site.data[0], [site.data[1], site.data[2], site.data[3], 1.0])
            } else if stripes {
                (MODE_PINSTRIPE, 1.0, 0.0, [site.data[0], site.data[1], site.data[2], 1.0])
            } else if site.mark == MARK_PIXEL_BUBBLE {
                (MODE_PIXEL_BUBBLE, 1.0, 0.0, [0.0; 4])
            } else if site.mark == MARK_PIXEL_GRID {
                (MODE_PIXEL_GRID, 1.0, 0.0, [0.0; 4])
            } else {
                let energy = if site.mark == MARK_COMPOSER { smoothed_composer_energy } else { site.data[1] };
                (site.data[0], energy, site.data[2], [0.0; 4])
            };

            let uniform = SlotUniform {
                rect_origin: [rx, ry, rw, rh],
                radii,
                target: [target_w, target_h, s, if site.srgb_blend { 1.0 } else { 0.0 }],
                pointer: [ptr_x, ptr_y, ptr_valid, time_sec],
                params: [mode, energy, seed, 0.0],
                cadence: if site.mark == MARK_COMPOSER { [cad, kick, wave_phase, 0.0] } else { [0.0; 4] },
                ink,
                ..pixel_uniform(site, env_scale)
            };

            let offset = (slot_idx as u64) * UNIFORM_STRIDE;
            queue.write_buffer(&res.uniform_buf, offset, bytemuck::bytes_of(&uniform));
            let dyn_offset = offset as u32;
            let pipe = res.pipeline(site.format);
            pass.set_pipeline(pipe);
            pass.set_bind_group(0, &res.bind_group, &[dyn_offset]);
            pass.draw(0..4, 0..1);
            slot_idx += 1;
        });

        self.active = has_composer_slot || slot_idx > 0;
        self.animating = self.active && moving && !f.rt.reduced_motion;
    }

    fn animating(&self) -> bool {
        self.animating
    }

    fn draws_own(&self) -> bool {
        self.active
    }
}

#[cfg(test)]
mod tests {
    use super::TypingCadence;

    /// The one shader every slot draws with, matrix included, compiles and links (wgpu panics on a validation error).
    #[test]
    fn the_compositor_shader_builds() {
        let gpu = rune::render::Gpu::headless();
        let mut res = super::GpuResources::new(&gpu.device);
        res.pipeline(rune::render::OFFSCREEN_FORMAT);
    }

    fn simulate_typing(keys_per_sec: usize, seconds: f32) -> (f32, f32, f32) {
        let mut cadence = TypingCadence::new();
        let mut text = String::new();
        cadence.update(&text, 0.0, false);

        let fps = 60usize;
        let total_frames = (seconds * fps as f32) as usize;
        let step_every = (fps / keys_per_sec.max(1)).max(1);
        let dt = 1.0 / fps as f32;
        let mut out = (0.0, 0.0, 0.0);
        for frame in 0..total_frames {
            if frame % step_every == 0 {
                text.push('a');
            }
            out = cadence.update(&text, dt, false);
        }
        out
    }

    #[test]
    fn fast_typing_raises_cadence_higher_than_slow_typing_and_decays_at_rest() {
        let (slow_cad, _, _) = simulate_typing(2, 1.0);
        let (fast_cad, _, _) = simulate_typing(10, 1.0);
        assert!(fast_cad > slow_cad, "expected fast ({fast_cad}) > slow ({slow_cad})");
        assert!(fast_cad > 0.70, "expected fast typing cadence > 0.70, got {fast_cad}");

        // Continue idling for 2.5 seconds after fast typing and verify smooth decay toward zero.
        let mut cadence = TypingCadence::new();
        let mut text = String::new();
        cadence.update(&text, 0.0, false);
        for frame in 0..60 {
            if frame % 6 == 0 {
                text.push('x');
            }
            cadence.update(&text, 1.0 / 60.0, false);
        }
        let (mut settled_cad, mut settled_kick, _) = (0.0, 0.0, 0.0);
        for _ in 0..150 {
            (settled_cad, settled_kick, _) = cadence.update(&text, 1.0 / 60.0, false);
        }
        assert!(settled_cad < 0.05, "expected cadence to decay below 0.05 at rest, got {settled_cad}");
        assert!(settled_kick < 0.01, "expected key kick to decay below 0.01 at rest, got {settled_kick}");
    }

    #[test]
    fn phase_advances_monotonically_without_jumps_on_speed_change() {
        let mut cadence = TypingCadence::new();
        let mut text = String::new();
        let (_, _, mut prev_phase) = cadence.update(&text, 0.0, false);

        for frame in 0..120 {
            if frame < 60 && frame % 5 == 0 {
                text.push('k');
            }
            let (_, _, phase) = cadence.update(&text, 1.0 / 60.0, false);
            let delta = phase - prev_phase;
            assert!(delta > 0.0 && delta < 0.1, "unexpected phase step {delta} at frame {frame}");
            prev_phase = phase;
        }
    }

    #[test]
    fn reduced_motion_holds_cadence_and_kick_at_zero() {
        let mut cadence = TypingCadence::new();
        cadence.update("a", 0.0, true);
        let (cad, kick, phase) = cadence.update("ab", 1.0 / 60.0, true);
        assert_eq!(cad, 0.0);
        assert_eq!(kick, 0.0);
        assert_eq!(phase, 2.4);
    }
}
