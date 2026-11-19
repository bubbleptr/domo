//! Domo's visual design system ("Majordomo Monochrome Ink"): one source of truth for surface
//! tokens, semantic state tones, typography roles, spacing, consolidated icons, domain primitives,
//! and a headless-verifiable gallery scene.
//!
//! Changing the overall brand tint or primary accent in the future only requires updating
//! [`ThemeSeed::MONOCHROME`] (or constructing [`Theme::from_seed`]).

use rune::{Color, El, ScrollSpec, Shadow, TextStyle, col, el, icon, oklch, row, text};
use rune_kit::{Button, ButtonVariant, Kit, MarkdownStyle, StateColors};

fn contrast_ratio(a: Color, b: Color) -> f32 {
    let (a, b) = (a.luminance(), b.luminance());
    (a.max(b) + 0.05) / (a.min(b) + 0.05)
}

fn best_ink(bg: Color, dark_ink: Color, light_ink: Color) -> Color {
    if contrast_ratio(bg, dark_ink) >= contrast_ratio(bg, light_ink) { dark_ink } else { light_ink }
}

/// Spacing scale in logical points (4pt grid).
pub mod space {
    pub const XXS: f32 = 2.0;
    pub const XS: f32 = 4.0;
    pub const SM: f32 = 8.0;
    pub const MD: f32 = 12.0;
    pub const LG: f32 = 16.0;
    pub const XL: f32 = 20.0;
    pub const XXL: f32 = 24.0;
    /// Vertical offset matching `rune_kit::Field`'s 16pt label + 8pt gap so a row-adjacent
    /// action button lines up horizontally with the field's control.
    pub const FIELD_CONTROL_TOP: f32 = 24.0;
}

/// Shared layout metrics across Chat, Tasks, Agents, Settings, and thumbnails.
pub mod layout {
    pub const PAGE_MAX_W: f32 = 720.0;
    pub const BUBBLE_MAX_W: f32 = 540.0;
    pub const CARD_MIN_W: f32 = 300.0;
    pub const CARD_MAX_W: f32 = 480.0;
    pub const DIALOG_MAX_W: f32 = 760.0;
    pub const DIALOG_MAX_H: f32 = 600.0;
    pub const SETTINGS_NAV_W: f32 = 176.0;
    pub const THUMB_MAX_H: f32 = 220.0;
    pub const THUMB_MAX_W: f32 = 316.0;
}

/// Consolidated monochrome stroke/mark catalog (`16×16` viewBox unless noted).
pub mod icons {
    use rune::Icon;

    /// Domo's avatar: a rounded silhouette with eyes cut out via `evenodd` so the backdrop shows through.
    pub static DOMO: Icon = Icon {
        name: "domo-avatar",
        view: 24.0,
        body: r#"<path fill-rule="evenodd" fill="currentColor" d="M12 1.5a10.5 10.5 0 1 1 0 21a10.5 10.5 0 1 1 0-21ZM8.6 7.6c-1.2 0-2 1.1-2 2.6s.8 2.6 2 2.6s2-1.1 2-2.6s-.8-2.6-2-2.6ZM15.4 7.6c-1.2 0-2 1.1-2 2.6s.8 2.6 2 2.6s2-1.1 2-2.6s-.8-2.6-2-2.6Z"/>"#,
    };
    pub static PLUS: Icon = Icon {
        name: "domo-plus",
        view: 16.0,
        body: r#"<path d="M8 3.5V12.5M3.5 8H12.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#,
    };
    pub static ARROW_UP: Icon = Icon {
        name: "domo-arrow-up",
        view: 16.0,
        body: r#"<path d="M8 12.5V3.5M4 7.5L8 3.5L12 7.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };
    pub static CHEVRON_RIGHT: Icon = Icon {
        name: "domo-chevron-right",
        view: 16.0,
        body: r#"<path d="M6 4L10 8L6 12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };
    pub static CHEVRON_DOWN: Icon = Icon {
        name: "domo-chevron-down",
        view: 16.0,
        body: r#"<path d="M4 6L8 10L12 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };
    pub static ALERT: Icon = Icon {
        name: "domo-alert",
        view: 16.0,
        body: r#"<path d="M8 2.5L14 13H2Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/><path d="M8 6.5V9M8 11V11.01" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#,
    };
    pub static CHAT: Icon = Icon {
        name: "domo-chat",
        view: 16.0,
        body: r#"<path d="M3 4.5C3 3.67 3.67 3 4.5 3H11.5C12.33 3 13 3.67 13 4.5V9.5C13 10.33 12.33 11 11.5 11H7L4.5 13V11H4.5C3.67 11 3 10.33 3 9.5Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/>"#,
    };
    pub static TASKS: Icon = Icon {
        name: "domo-tasks",
        view: 16.0,
        body: r#"<path d="M3.5 5L5 6.5L7.5 3.5M3.5 11L5 12.5L7.5 9.5M9.5 5H13M9.5 11H13" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };
    pub static AGENTS: Icon = Icon {
        name: "domo-agents",
        view: 16.0,
        body: r#"<circle cx="6" cy="5.5" r="2.2" stroke="currentColor" stroke-width="1.3" fill="none"/><path d="M2 13C2 10.8 3.8 9.5 6 9.5S10 10.8 10 13" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" fill="none"/><circle cx="11.2" cy="6" r="1.7" stroke="currentColor" stroke-width="1.3" fill="none"/><path d="M11.5 9.6C13 9.8 14 10.9 14 12.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" fill="none"/>"#,
    };
    pub static SLIDERS: Icon = Icon {
        name: "domo-sliders",
        view: 16.0,
        body: r#"<path d="M3 5H13M3 11H13" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="6" cy="5" r="1.6" fill="currentColor"/><circle cx="10.5" cy="11" r="1.6" fill="currentColor"/>"#,
    };
    pub static CHECK: Icon = Icon {
        name: "domo-check",
        view: 16.0,
        body: r#"<path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
    };
    pub static CROSS: Icon = Icon {
        name: "domo-cross",
        view: 16.0,
        body: r#"<path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#,
    };
    pub static DIFF: Icon = Icon {
        name: "domo-diff",
        view: 16.0,
        body: r#"<path d="M8 3.5V9.5M5 6.5H11M5 12.5H11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#,
    };
}

/// Seed controlling the neutral surface tint and optional chromatic primary accent.
///
/// Re-theming Domo later (for example to warm paper neutrals or a signature brand colour) only
/// requires changing [`ThemeSeed::MONOCHROME`] or passing a custom seed to [`Theme::from_seed`].
#[derive(Clone, Copy, Debug)]
pub struct ThemeSeed {
    pub neutral_hue: f32,
    pub neutral_chroma: f32,
    /// Optional `(light_accent, dark_accent)` override for primary actions and user bubbles.
    /// `None` keeps pure monochrome ink (`#141414` / `#efefef` equivalents in OKLCH).
    pub accent: Option<(Color, Color)>,
}

impl ThemeSeed {
    pub const MONOCHROME: ThemeSeed = ThemeSeed { neutral_hue: 260.0, neutral_chroma: 0.0, accent: None };
}

impl Default for ThemeSeed {
    fn default() -> Self {
        Self::MONOCHROME
    }
}

/// Five-level semantic status scale used consistently across pills, ticket cards, and logs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    /// Verified receipts, passed checks, clean merges, running daemon, saved vault keys.
    Pass,
    /// High-risk approvals waiting on the user, missing vault keys, pending restarts.
    Attention,
    /// Active coder/verifier runs, interactive questions.
    Active,
    /// Rejected receipts, failed checks, dead tasks, daemon down, field validation errors.
    Danger,
    /// Archived/completed tasks (`merged`, `closed`), idle worker slots, environment keys.
    Muted,
}

/// Resolved design tokens for one appearance, wrapping a fully configured [`rune_kit::Kit`].
#[derive(Clone, Debug)]
pub struct Theme {
    pub dark: bool,
    pub kit: Kit,
    pub user_bubble: Color,
    pub user_bubble_ink: Color,
    pub user_bubble_border: Color,
    pub domo_bubble: Color,
    pub domo_bubble_border: Color,
    pub code_bg: Color,
    pub code_border: Color,
}

impl Theme {
    pub fn new(dark: bool) -> Theme {
        Self::from_seed(dark, ThemeSeed::default())
    }

    pub fn from_seed(dark: bool, seed: ThemeSeed) -> Theme {
        let mut kit = Kit::neutral(dark);
        let tone = |l: f32| oklch(l, seed.neutral_chroma, seed.neutral_hue);

        let (
            bg_deep,
            bg_base,
            layer_01,
            layer_02,
            layer_03,
            layer_04,
            text_base,
            text_muted,
            text_faint,
            border_muted,
            border_base,
            border_strong,
            hover,
            pressed,
            accent_bg,
            accent_fg,
            border_focus,
            user_bubble,
            user_bubble_ink,
            user_bubble_border,
            domo_bubble,
            domo_bubble_border,
            code_bg,
            code_border,
            bg_button_neutral,
        ) = if dark {
            let bg_deep = tone(0.145);
            let bg_base = tone(0.182);
            let layer_01 = tone(0.215);
            let layer_02 = tone(0.250);
            let layer_03 = tone(0.285);
            let layer_04 = tone(0.325);
            let text_base = tone(0.955);
            let text_muted = tone(0.710);
            let text_faint = tone(0.540);
            let border_muted = text_base.alpha(0.08);
            let border_base = text_base.alpha(0.12);
            let border_strong = text_base.alpha(0.20);
            let hover = text_base.alpha(0.06);
            let pressed = text_base.alpha(0.10);
            let (accent_bg, accent_fg, border_focus) = match seed.accent {
                Some((_, dark_acc)) => (dark_acc, best_ink(dark_acc, tone(0.145), Color::WHITE), dark_acc),
                None => (tone(0.945), tone(0.145), tone(0.76)),
            };
            let user_bubble = seed.accent.map_or_else(|| tone(0.285), |(_, d)| d);
            let user_bubble_ink = best_ink(user_bubble, tone(0.145), Color::WHITE);
            let user_bubble_border = text_base.alpha(0.10);
            let domo_bubble = layer_01;
            let domo_bubble_border = text_base.alpha(0.06);
            let code_bg = tone(0.158);
            let code_border = text_base.alpha(0.08);
            (
                bg_deep,
                bg_base,
                layer_01,
                layer_02,
                layer_03,
                layer_04,
                text_base,
                text_muted,
                text_faint,
                border_muted,
                border_base,
                border_strong,
                hover,
                pressed,
                accent_bg,
                accent_fg,
                border_focus,
                user_bubble,
                user_bubble_ink,
                user_bubble_border,
                domo_bubble,
                domo_bubble_border,
                code_bg,
                code_border,
                layer_02,
            )
        } else {
            let bg_deep = tone(0.952);
            let bg_base = tone(0.996);
            let layer_01 = tone(0.974);
            let layer_02 = tone(0.950);
            let layer_03 = tone(0.925);
            let layer_04 = tone(0.890);
            let text_base = tone(0.165);
            let text_muted = tone(0.460);
            let text_faint = tone(0.580);
            let border_muted = text_base.alpha(0.07);
            let border_base = text_base.alpha(0.11);
            let border_strong = text_base.alpha(0.18);
            let hover = text_base.alpha(0.05);
            let pressed = text_base.alpha(0.09);
            let (accent_bg, accent_fg, border_focus) = match seed.accent {
                Some((light_acc, _)) => (light_acc, best_ink(light_acc, tone(0.165), Color::WHITE), light_acc),
                None => (tone(0.185), tone(0.990), tone(0.32)),
            };
            let user_bubble = accent_bg;
            let user_bubble_ink = accent_fg;
            let user_bubble_border = text_base.alpha(0.08);
            let domo_bubble = tone(0.962);
            let domo_bubble_border = text_base.alpha(0.06);
            let code_bg = tone(0.952);
            let code_border = text_base.alpha(0.08);
            (
                bg_deep,
                bg_base,
                layer_01,
                layer_02,
                layer_03,
                layer_04,
                text_base,
                text_muted,
                text_faint,
                border_muted,
                border_base,
                border_strong,
                hover,
                pressed,
                accent_bg,
                accent_fg,
                border_focus,
                user_bubble,
                user_bubble_ink,
                user_bubble_border,
                domo_bubble,
                domo_bubble_border,
                code_bg,
                code_border,
                bg_base,
            )
        };

        let (success, warning, info, danger) = if dark {
            (
                StateColors {
                    bg: oklch(0.24, 0.04, 152.0),
                    fg: oklch(0.78, 0.15, 152.0),
                    border: oklch(0.36, 0.07, 152.0),
                    icon: oklch(0.75, 0.16, 152.0),
                },
                StateColors {
                    bg: oklch(0.25, 0.04, 78.0),
                    fg: oklch(0.82, 0.14, 78.0),
                    border: oklch(0.38, 0.07, 78.0),
                    icon: oklch(0.79, 0.15, 78.0),
                },
                StateColors {
                    bg: oklch(0.24, 0.04, 255.0),
                    fg: oklch(0.78, 0.13, 255.0),
                    border: oklch(0.36, 0.07, 255.0),
                    icon: oklch(0.75, 0.14, 255.0),
                },
                StateColors {
                    bg: oklch(0.24, 0.045, 25.0),
                    fg: oklch(0.76, 0.17, 25.0),
                    border: oklch(0.37, 0.08, 25.0),
                    icon: oklch(0.72, 0.18, 25.0),
                },
            )
        } else {
            (
                StateColors {
                    bg: oklch(0.955, 0.03, 152.0),
                    fg: oklch(0.42, 0.13, 152.0),
                    border: oklch(0.86, 0.06, 152.0),
                    icon: oklch(0.48, 0.15, 152.0),
                },
                StateColors {
                    bg: oklch(0.955, 0.035, 80.0),
                    fg: oklch(0.45, 0.12, 72.0),
                    border: oklch(0.87, 0.07, 78.0),
                    icon: oklch(0.55, 0.15, 75.0),
                },
                StateColors {
                    bg: oklch(0.955, 0.028, 255.0),
                    fg: oklch(0.45, 0.14, 255.0),
                    border: oklch(0.86, 0.06, 255.0),
                    icon: oklch(0.52, 0.15, 255.0),
                },
                StateColors {
                    bg: oklch(0.955, 0.03, 25.0),
                    fg: oklch(0.47, 0.18, 25.0),
                    border: oklch(0.86, 0.07, 25.0),
                    icon: oklch(0.54, 0.19, 25.0),
                },
            )
        };

        let text_accent = if seed.accent.is_some() { accent_bg } else { text_base };
        let c = &mut kit.c;
        c.page = bg_deep;
        c.bg_base = bg_base;
        c.bg_deep = bg_deep;
        c.layer_01 = layer_01;
        c.layer_02 = layer_02;
        c.layer_03 = layer_03;
        c.layer_04 = layer_04;
        c.bg_inverse = text_base;
        c.bg_contrast = accent_bg;
        c.bg_button_neutral = bg_button_neutral;
        c.bg_icon_button_contrast = accent_bg;
        c.bg_accent = accent_bg;

        c.submit_highlight = Color::WHITE.alpha(if dark { 0.12 } else { 0.16 });
        c.submit_hover = bg_base.alpha(0.12);
        c.submit_fg = accent_fg;
        c.submit_icon = accent_fg;

        c.text_base = text_base;
        c.text_muted = text_muted;
        c.text_faint = text_faint;
        c.text_inverse = bg_base;
        c.text_contrast = accent_fg;
        c.text_accent = text_accent;

        c.icon_base = text_base;
        c.icon_muted = text_muted;
        c.icon_faint = text_faint;
        c.icon_inverse = bg_base;
        c.icon_contrast = accent_fg;
        c.icon_accent = text_accent;

        c.border_muted = border_muted;
        c.border_base = border_base;
        c.border_strong = border_strong;
        c.border_focus = border_focus;

        c.hover = hover;
        c.pressed = pressed;
        c.contrast_hover = bg_base.alpha(0.10);
        c.contrast_pressed = bg_base.alpha(0.20);
        c.scrim = Color::BLACK.alpha(if dark { 0.45 } else { 0.25 });

        c.knob = Color::WHITE;
        c.knob_on = accent_fg;

        c.success = success;
        c.warning = warning;
        c.info = info;
        c.danger = danger;

        // Legacy fields read by rune-kit popovers, switches, and segmented controls.
        c.surface_base = layer_02;
        c.surface_weak = layer_01;
        c.surface_hover = hover;
        c.surface_raised = layer_01;
        c.surface_raised_base = layer_01;
        c.surface_raised_hover = layer_02;
        c.surface_float = text_base;
        c.surface_disabled = layer_02;
        c.border_weak = border_base;
        c.border_hover = border_strong;
        c.border_active = accent_bg;
        c.border_disabled = border_muted;
        c.text_strong = text_base;
        c.text_weak = text_muted;
        c.text_invert_strong = bg_base;
        c.icon_weaker = text_faint;
        c.std_border = border_strong;
        c.std_icon = text_muted;
        c.std_icon_invert = accent_fg;
        c.std_icon_strong = accent_bg;
        c.std_text = text_base;

        kit.ring = Some(|p| p.border_base);
        let e = &mut kit.elevation;
        for shadows in [
            &mut e.raised,
            &mut e.floating,
            &mut e.overlay,
            &mut e.button_neutral,
            &mut e.button_contrast,
            &mut e.elements,
            &mut e.switch_off,
            &mut e.switch_on,
            &mut e.md,
            &mut e.knob,
        ] {
            for shadow in shadows.iter_mut() {
                shadow.color = if shadow.blur == 0.0 {
                    border_base
                } else {
                    Color::BLACK.alpha(if dark { 0.34 } else { 0.10 })
                };
            }
        }

        Theme { dark, kit, user_bubble, user_bubble_ink, user_bubble_border, domo_bubble, domo_bubble_border, code_bg, code_border }
    }

    pub fn tone(&self, tone: Tone) -> StateColors {
        let c = &self.kit.c;
        match tone {
            Tone::Pass => c.success,
            Tone::Attention => c.warning,
            Tone::Active => c.info,
            Tone::Danger => c.danger,
            Tone::Muted => StateColors { bg: c.layer_02, fg: c.text_muted, border: c.border_muted, icon: c.icon_muted },
        }
    }

    /// Monospace style for machine-verifiable metadata: SHAs, branches, file paths, diffstats,
    /// durations, and check output.
    pub fn mono_small(&self) -> TextStyle {
        TextStyle::new(11.0, 400.0).mono().lh(16.0)
    }

    /// Markdown style inside chat bubbles, question cards, and receipt summaries.
    ///
    /// Code blocks stay plain monospace without syntax colours (spec §1.2).
    pub fn markdown_style(&self, text_color: Color) -> MarkdownStyle {
        let c = &self.kit.c;
        MarkdownStyle::from_kit(&self.kit)
            .text(text_color)
            .link(c.text_accent)
            .link_underline(c.text_accent.alpha(0.45))
            .inline_code_bg(self.code_bg)
            .code_block(self.code_bg, self.code_border)
            .syntax_highlight(false)
            .diff(Color::TRANSPARENT, Color::TRANSPARENT)
            .diff_text(text_color, text_color)
            .diff_hunk(text_color)
            .body_font(self.kit.ty.body)
    }
}

/// Compact pill status indicator. Sets `role("status")` and `label(...)` for assistive tech and tests.
pub fn status_pill(label: impl Into<String>, tone: Tone, dot: bool, t: &Theme) -> El {
    let label = label.into();
    let sc = t.tone(tone);
    let mut pill = row()
        .role("status")
        .label(label.clone())
        .h(20.0)
        .px(7.0)
        .gap(5.0)
        .center()
        .radius(10.0)
        .fill(sc.bg)
        .border(0.5, sc.border);
    if dot {
        pill = pill.child(el().size(5.0, 5.0).radius(2.5).fill(sc.icon).a11y_hidden());
    }
    pill.child(text(label).font(TextStyle { line_height: 12.0, ..t.kit.ty.small_medium }).color(sc.fg).a11y_hidden())
}

/// Standard raised surface card used in Agents, Settings, Tasks, and the Design System gallery.
pub fn surface_card(t: &Theme) -> El {
    let c = &t.kit.c;
    col().w_full().gap(space::MD).px(space::LG).py(14.0).radius(t.kit.radius.lg).fill(c.layer_01).border(0.5, c.border_base)
}

/// Places a card or settled footprint in Domo's left conversational lane.
pub fn left_lane(child: El) -> El {
    row().w_full().justify_start().child(child)
}

/// Ledger ticket card with a left semantic accent rule, uppercase stamp tag, title, and optional
/// monospace metadata line. Sizes adaptively to content between `CARD_MIN_W` and `CARD_MAX_W`.
pub fn ticket_card(tone: Tone, tag: &str, title: &str, mono_sub: &str, t: &Theme, body: impl IntoIterator<Item = El>) -> El {
    let c = &t.kit.c;
    let sc = t.tone(tone);
    let stamp = row()
        .h(16.0)
        .px(5.0)
        .center()
        .radius(t.kit.radius.xs)
        .fill(sc.bg)
        .border(0.5, sc.border)
        .child(text(tag.to_owned()).font(TextStyle { line_height: 11.0, ..t.kit.ty.small_medium }).color(sc.fg));

    let mut head = col()
        .w_full()
        .gap(space::XXS)
        .child(row().w_full().gap(space::SM).center_y().child(stamp).child(text(title.to_owned()).font(t.kit.ty.ui_medium).color(c.text_base).truncate().shrink()));
    if !mono_sub.is_empty() {
        head = head.child(text(mono_sub.to_owned()).font(t.mono_small()).color(c.text_muted).truncate().shrink());
    }

    let rule = el()
        .w(2.5)
        .radius(1.5)
        .fill(sc.icon)
        .pin(Some(6.0), Some(10.0), None, Some(10.0))
        .a11y_hidden();

    col()
        .role("group")
        .label(title.to_owned())
        .shrink()
        .min_w(layout::CARD_MIN_W)
        .max_w(layout::CARD_MAX_W)
        .pl(18.0)
        .pr(14.0)
        .py(space::MD)
        .gap(space::SM)
        .radius(t.kit.radius.lg)
        .fill(c.layer_01)
        .border(0.5, c.border_base)
        .box_shadow(Shadow { y: 1.0, blur: 2.0, color: Color::BLACK.alpha(if t.dark { 0.20 } else { 0.04 }), ..Shadow::default() })
        .child(rule)
        .child(head)
        .children(body)
}

/// Recessed monospace container for commands, tool arguments, and unfolded check logs.
pub fn code_well(t: &Theme) -> El {
    col().w_full().gap(space::XS).px(10.0).py(space::SM).radius(t.kit.radius.md).fill(t.code_bg).border(0.5, t.code_border)
}

/// Title + muted wrapping description used at the top of Agents and Settings cards.
pub fn section_head(title: &str, desc: &str, t: &Theme) -> El {
    let c = &t.kit.c;
    col()
        .grow(1.0)
        .shrink()
        .gap(1.0)
        .child(text(title.to_owned()).font(t.kit.ty.ui_medium).color(c.text_base))
        .child(text(desc.to_owned()).font(t.kit.ty.small).color(c.text_muted).wrap())
}

/// Aligns a row-adjacent action button with the input inside a [`rune_kit::Field`].
pub fn field_aligned(control: El) -> El {
    el().pt(space::FIELD_CONTROL_TOP).child(control)
}

/// Living headless design-system showcase rendered by the `"design-system"` scene.
pub fn gallery(t: &Theme) -> El {
    let k = &t.kit;
    let c = &k.c;

    let swatch = |name: &str, fill: Color, ink: Color| {
        col()
            .grow(1.0)
            .min_w(0.0)
            .h(42.0)
            .px(space::SM)
            .py(6.0)
            .radius(k.radius.md)
            .fill(fill)
            .border(0.5, c.border_base)
            .justify_between()
            .child(text(name.to_owned()).font(k.ty.small_medium).color(ink).truncate())
            .child(text(fill.hex()[..7].to_owned()).font(t.mono_small()).color(ink.alpha(0.75)).truncate())
    };

    let surfaces = surface_card(t)
        .key("gallery-surfaces")
        .child(section_head("Surfaces & Monochrome Ink", "Neutral OKLCH ladder; colour is reserved for semantic status.", t))
        .child(
            row()
                .w_full()
                .gap(space::XS)
                .child(swatch("bg_deep", c.bg_deep, c.text_base))
                .child(swatch("bg_base", c.bg_base, c.text_base))
                .child(swatch("layer_01", c.layer_01, c.text_base))
                .child(swatch("layer_02", c.layer_02, c.text_base))
                .child(swatch("contrast", c.bg_contrast, c.text_contrast)),
        );

    let typography = surface_card(t)
        .key("gallery-type")
        .child(section_head("Typography Separation", "Inter carries human prose; ui-monospace marks machine facts.", t))
        .child(
            col()
                .w_full()
                .gap(space::XS)
                .child(row().w_full().justify_between().center_y().child(text("UI Medium · Card & Section Heading").font(k.ty.ui_medium).color(c.text_base)).child(text("13 / 20").font(t.mono_small()).color(c.text_faint)))
                .child(row().w_full().justify_between().center_y().child(text("Body · Concise status and reasoning prose").font(k.ty.body).color(c.text_muted)).child(text("14 / 21").font(t.mono_small()).color(c.text_faint)))
                .child(row().w_full().justify_between().center_y().child(text("domo/c57a3762 · 2349f56 · +58 −9").font(t.mono_small()).color(c.text_base)).child(text("mono 11 / 16").font(t.mono_small()).color(c.text_faint))),
        );

    let statuses = surface_card(t)
        .key("gallery-tones")
        .child(section_head("Semantic Status Tones", "Five shared states across Chat, Tasks, Agents, and Vault.", t))
        .child(
            row()
                .w_full()
                .gap(space::XS)
                .flex_wrap()
                .child(status_pill("Verified", Tone::Pass, true, t))
                .child(status_pill("Waiting on you", Tone::Attention, true, t))
                .child(status_pill("Running", Tone::Active, true, t))
                .child(status_pill("Failed", Tone::Danger, false, t))
                .child(status_pill("Merged", Tone::Muted, false, t)),
        );

    let buttons = surface_card(t)
        .key("gallery-buttons")
        .child(section_head("Action Hierarchy", "Monochrome primary ink with neutral, outline, ghost, and danger secondaries.", t))
        .child(
            row()
                .w_full()
                .gap(space::SM)
                .flex_wrap()
                .child(Button::new("Merge").variant(ButtonVariant::Contrast).build(k).key("gallery-btn-contrast"))
                .child(Button::new("Send back…").variant(ButtonVariant::Neutral).build(k).key("gallery-btn-neutral"))
                .child(Button::new("Add check").variant(ButtonVariant::Outline).build(k).key("gallery-btn-outline"))
                .child(Button::new("Discard").variant(ButtonVariant::GhostMuted).build(k).key("gallery-btn-ghost"))
                .child(Button::new("Stop").variant(ButtonVariant::Danger).control_size(rune_kit::ControlSize::Small).build(k).key("gallery-btn-danger")),
        );

    let bubbles = surface_card(t)
        .key("gallery-bubbles")
        .child(section_head("Conversation Bubbles", "Quiet surfaces for dialogue; attention goes to tickets.", t))
        .child(
            col()
                .w_full()
                .gap(space::SM)
                .child(
                    row().w_full().justify_end().child(
                        el().px(space::MD).py(space::SM).radius(k.radius.xl).fill(t.user_bubble).border(0.5, t.user_bubble_border)
                            .child(text("Check the feed pagination and clean the build.").font(k.ty.body).color(t.user_bubble_ink)),
                    ),
                )
                .child(
                    row().w_full().justify_start().child(
                        el().px(space::MD).py(space::SM).radius(k.radius.xl).fill(t.domo_bubble).border(0.5, t.domo_bubble_border)
                            .child(text("Both tasks are underway on separate worktrees.").font(k.ty.body).color(c.text_base)),
                    ),
                ),
        );

    let sample_approval = ticket_card(
        Tone::Attention,
        "APPROVAL",
        "Clean build",
        "app · coder-2",
        t,
        [
            code_well(t)
                .child(text("bash").font(k.ty.small_medium).color(c.text_muted))
                .child(text("rm -rf build").font(k.ty.mono).color(c.text_base)),
            row()
                .w_full()
                .gap(space::SM)
                .justify_end()
                .child(Button::new("Deny").variant(ButtonVariant::Neutral).build(k).key("gallery-deny"))
                .child(Button::new("Approve").variant(ButtonVariant::Contrast).build(k).key("gallery-approve")),
        ],
    )
    .key("gallery-approval");

    let check_line = |ok: bool, name: &str, dur: &str| {
        let sc = t.tone(if ok { Tone::Pass } else { Tone::Danger });
        let glyph = if ok { &icons::CHECK } else { &icons::CROSS };
        let mut r = row()
            .w_full()
            .gap(space::SM)
            .center_y()
            .child(el().w(14.0).center().child(icon(glyph, 13.0).color(sc.icon)).a11y_hidden())
            .child(text(name.to_owned()).font(k.ty.ui).color(c.text_base).truncate().shrink())
            .child(el().grow(1.0));
        if !dur.is_empty() {
            r = r.child(text(dur.to_owned()).font(t.mono_small()).color(c.text_muted));
        }
        r
    };

    let sample_receipt = ticket_card(
        Tone::Pass,
        "VERIFIED",
        "Add feature file",
        "app · domo/c57a3762 · 2349f56",
        t,
        [
            col()
                .w_full()
                .gap(space::XS)
                .child(
                    row()
                        .w_full()
                        .gap(space::SM)
                        .center_y()
                        .child(el().w(14.0).center().child(icon(&icons::DIFF, 13.0).color(c.icon_muted)).a11y_hidden())
                        .child(text("4 files changed").font(k.ty.ui).color(c.text_base).truncate().shrink())
                        .child(el().grow(1.0))
                        .child(text("+58 −9").font(t.mono_small()).color(c.text_muted)),
                )
                .child(check_line(true, "cargo test", "1.4 s"))
                .child(check_line(true, "Clean merge into main", "")),
            row()
                .w_full()
                .gap(space::SM)
                .justify_end()
                .child(Button::new("Discard").variant(ButtonVariant::GhostMuted).build(k).key("gallery-discard"))
                .child(Button::new("Send back…").variant(ButtonVariant::Neutral).build(k).key("gallery-rework"))
                .child(Button::new("Merge").variant(ButtonVariant::Contrast).build(k).key("gallery-merge")),
        ],
    )
    .key("gallery-receipt");

    let resolved_sample = surface_card(t)
        .key("gallery-resolved")
        .child(section_head("Resolved Ledger Footprints", "Settled cards collapse to a single quiet line in the stream.", t))
        .child(
            col()
                .w_full()
                .gap(space::XS)
                .child(row().w_full().gap(space::SM).center_y().child(icon(&icons::CHECK, 12.0).color(t.tone(Tone::Pass).icon)).child(text("Handled · Add feature file: feature.txt exists").font(k.ty.small).color(c.text_muted).truncate()))
                .child(row().w_full().gap(space::SM).center_y().child(icon(&icons::CROSS, 12.0).color(c.icon_faint)).child(text("Answered · Denied bash rm -rf build").font(k.ty.small).color(c.text_muted).truncate())),
        );

    let left = col().grow(1.0).min_w(0.0).gap(space::MD).child(surfaces).child(typography).child(statuses).child(buttons);
    let right = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(space::MD)
        .child(bubbles)
        .child(left_lane(sample_approval))
        .child(left_lane(sample_receipt))
        .child(resolved_sample);

    col()
        .key("design-system")
        .w_full()
        .h_full()
        .scroll(ScrollSpec { stick_bottom: false })
        .child(
            col()
                .w_full()
                .px(space::XL)
                .py(space::LG)
                .items_center()
                .child(row().w_full().max_w(840.0).gap(space::MD).items_start().child(left).child(right)),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn monochrome_themes_meet_wcag_contrast_floors_in_dark_and_light() {
        for dark in [true, false] {
            let t = Theme::new(dark);
            let c = &t.kit.c;
            for surface in [c.bg_base, c.layer_01] {
                assert!(contrast_ratio(surface, c.text_base) >= 12.0, "dark={dark} text_base contrast");
                assert!(contrast_ratio(surface, c.text_muted) >= 4.5, "dark={dark} text_muted contrast");
                assert!(contrast_ratio(surface, c.text_faint) >= 3.0, "dark={dark} text_faint contrast");
            }
            assert!(contrast_ratio(c.bg_contrast, c.text_contrast) >= 10.0, "dark={dark} contrast button");
            assert!(contrast_ratio(t.user_bubble, t.user_bubble_ink) >= 7.0, "dark={dark} user bubble");
            for tone in [Tone::Pass, Tone::Attention, Tone::Active, Tone::Danger] {
                let sc = t.tone(tone);
                assert!(contrast_ratio(sc.bg, sc.fg) >= 4.5, "dark={dark} tone {tone:?} contrast={}", contrast_ratio(sc.bg, sc.fg));
            }
        }
    }

    #[test]
    fn theme_seed_allows_one_place_warm_or_accent_retheme() {
        let warm = ThemeSeed {
            neutral_hue: 75.0,
            neutral_chroma: 0.012,
            accent: Some((oklch(0.50, 0.14, 240.0), oklch(0.68, 0.14, 240.0))),
        };
        let light = Theme::from_seed(false, warm);
        let dark = Theme::from_seed(true, warm);
        assert_ne!(light.kit.c.bg_contrast, Theme::new(false).kit.c.bg_contrast);
        assert_ne!(dark.kit.c.layer_01, Theme::new(true).kit.c.layer_01);
        assert!(contrast_ratio(light.user_bubble, light.user_bubble_ink) >= 4.5);
        assert!(contrast_ratio(dark.user_bubble, dark.user_bubble_ink) >= 4.5);
    }
}
