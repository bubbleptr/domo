//! Domo's visual design system: one source of truth for surface tokens, semantic state tones,
//! typography roles, spacing, consolidated icons, humanist SVG illustrations, domain primitives,
//! and a headless-verifiable gallery scene.
//!
//! Supports [`ThemePreset::Monochrome`] (the default Monochrome Ink palette) and
//! [`ThemePreset::WarmPaper`] (an editorial cotton-paper, terracotta, serif, and humanist-SVG
//! exploration inspired by classic Anthropic craft).

use rune::{Color, Cx, El, Family, MotionIntent, ScrollSpec, Shadow, Spring, SpringPair, TextStyle, Transition, Vec2, col, el, icon, oklch, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, MarkdownStyle, Radius, State, StateColors};
use serde::{Deserialize, Serialize};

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

/// Chat header visual parameters, painted weakest first. Each band reveals the one
/// beneath it during its last 12 pt. The tuples are (height pt, sigma pt, tint alpha).
pub(crate) const CHAT_BLUR_BANDS: [(f32, f32, f32); 4] = [
    (48.0, 1.0, 0.04),
    (36.0, 3.0, 0.06),
    (24.0, 6.0, 0.09),
    (12.0, 10.0, 0.16),
];
pub(crate) const CHAT_BLUR_FADE: f32 = 12.0;
/// SplitView's framed main pane draws this border inside its `radius.lg` corners. Chat pins inside it, since
/// children draw over their parent's border, and its header blur rounds to the border's inner corners.
pub(crate) const PANE_BORDER: f32 = 1.0;

/// Shared layout metrics across Chat, Tasks, Agents, Settings, and thumbnails.
pub mod layout {
    pub const PAGE_MAX_W: f32 = 720.0;
    /// The narrowest a Tasks board column gets; a page that can't fit four falls back to the list.
    pub const COLUMN_MIN_W: f32 = 146.0;
    /// The Tasks board's width cap: four columns need more room than [`PAGE_MAX_W`].
    pub const BOARD_MAX_W: f32 = 1280.0;
    pub const BUBBLE_MAX_W: f32 = 540.0;
    /// domo's thinking matrix: the reference's 48px beside 28px text, at Domo's body size and a little over, so its
    /// dots read at rest.
    pub const MATRIX: f32 = 28.0;
    pub const CARD_MIN_W: f32 = 300.0;
    pub const CARD_MAX_W: f32 = 480.0;
    pub const DIALOG_MAX_W: f32 = 760.0;
    pub const DIALOG_MAX_H: f32 = 600.0;
    pub const SETTINGS_NAV_W: f32 = 176.0;
    pub const THUMB_MAX_H: f32 = 220.0;
    pub const THUMB_MAX_W: f32 = 316.0;
}

/// Consolidated monochrome icon catalog: Lucide (https://lucide.dev, ISC; notice in
/// `client/LICENSES/lucide.txt`) `24×24` strokes, except the hand-drawn `DOMO` avatar.
pub mod icons {
    use rune::Icon;

    /// Domo's avatar: a rounded silhouette with eyes cut out via `evenodd` so the backdrop shows through.
    pub static DOMO: Icon = Icon {
        name: "domo-avatar",
        view: 24.0,
        body: r#"<path fill-rule="evenodd" fill="currentColor" d="M12 1.5a10.5 10.5 0 1 1 0 21a10.5 10.5 0 1 1 0-21ZM8.6 7.6c-1.2 0-2 1.1-2 2.6s.8 2.6 2 2.6s2-1.1 2-2.6s-.8-2.6-2-2.6ZM15.4 7.6c-1.2 0-2 1.1-2 2.6s.8 2.6 2 2.6s2-1.1 2-2.6s-.8-2.6-2-2.6Z"/>"#,
    };
    pub static PLUS: Icon = Icon {
        name: "lucide-plus",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></g>"#,
    };
    pub static ARROW_UP: Icon = Icon {
        name: "lucide-arrow-up",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 7-7 7 7"/><path d="M12 19V5"/></g>"#,
    };
    pub static CHEVRON_RIGHT: Icon = Icon {
        name: "lucide-chevron-right",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></g>"#,
    };
    pub static CHEVRON_DOWN: Icon = Icon {
        name: "lucide-chevron-down",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></g>"#,
    };
    pub static ALERT: Icon = Icon {
        name: "lucide-triangle-alert",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></g>"#,
    };
    pub static CHAT: Icon = Icon {
        name: "lucide-message-square",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"/></g>"#,
    };
    pub static INBOX: Icon = Icon {
        name: "lucide-inbox",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></g>"#,
    };
    pub static TASKS: Icon = Icon {
        name: "lucide-list-checks",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 5h8"/><path d="M13 12h8"/><path d="M13 19h8"/><path d="m3 17 2 2 4-4"/><path d="m3 7 2 2 4-4"/></g>"#,
    };
    pub static AGENTS: Icon = Icon {
        name: "lucide-users",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><path d="M16 3.128a4 4 0 0 1 0 7.744"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><circle cx="9" cy="7" r="4"/></g>"#,
    };
    pub static SLIDERS: Icon = Icon {
        name: "lucide-sliders-horizontal",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 5H3"/><path d="M12 19H3"/><path d="M14 3v4"/><path d="M16 17v4"/><path d="M21 12h-9"/><path d="M21 19h-5"/><path d="M21 5h-7"/><path d="M8 10v4"/><path d="M8 12H3"/></g>"#,
    };
    pub static CHECK: Icon = Icon {
        name: "lucide-check",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></g>"#,
    };
    pub static CROSS: Icon = Icon {
        name: "lucide-x",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></g>"#,
    };
    pub static DIFF: Icon = Icon {
        name: "lucide-diff",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v14"/><path d="M5 10h14"/><path d="M5 21h14"/></g>"#,
    };
    pub static CLOCK: Icon = Icon {
        name: "lucide-clock",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></g>"#,
    };
    pub static CIRCLE_CHECK: Icon = Icon {
        name: "lucide-circle-check",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></g>"#,
    };
    pub static CIRCLE_ALERT: Icon = Icon {
        name: "lucide-circle-alert",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/></g>"#,
    };
    pub static CIRCLE_HELP: Icon = Icon {
        name: "lucide-circle-help",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/></g>"#,
    };
    pub static CIRCLE_INFO: Icon = Icon {
        name: "lucide-info",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></g>"#,
    };
    pub static CIRCLE_X: Icon = Icon {
        name: "lucide-circle-x",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></g>"#,
    };
    pub static SIDEBAR: Icon = Icon {
        name: "lucide-panel-left",
        view: 24.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/></g>"#,
    };
}

/// Handcrafted two-tone editorial SVG illustrations for the `WarmPaper` theme.
///
/// Every icon pairs warm mineral-pigment washes (`#...`) with ink linework in `currentColor`, so
/// Rune's SVG pipeline (`ColorAndCurrent`) adapts the ink cleanly between cotton paper and evening study.
pub mod illustrations {
    use rune::Icon;

    /// A tilted note card with a resting pencil: leave a note and domo takes it from there.
    pub static WRITING_DESK: Icon = Icon {
        name: "domo-ill-writing-desk",
        view: 160.0,
        body: concat!(
            r##"<circle cx="112" cy="46" r="26" fill="#C96442" fill-opacity="0.24"/>"##,
            r##"<rect x="46" y="50" width="72" height="86" rx="8" transform="rotate(-6 76 87)" fill="#C4A882" fill-opacity="0.34"/>"##,
            r##"<g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">"##,
            r##"<g transform="rotate(-6 76 87)"><rect x="40" y="44" width="72" height="86" rx="8"/><path d="M54 64 H96"/><path d="M54 78 H90" stroke-opacity="0.5"/><path d="M54 92 H80" stroke-opacity="0.5"/></g>"##,
            r##"<line x1="20" y1="140" x2="140" y2="140" stroke-opacity="0.3"/>"##,
            r##"</g>"##,
            r##"<g transform="rotate(-50 117 108)" stroke-linejoin="round" stroke-linecap="round">"##,
            r##"<rect x="130" y="101" width="8" height="14" rx="3" fill="#C96442" fill-opacity="0.45"/>"##,
            r##"<path d="M96 101 H135 a3 3 0 0 1 3 3 V112 a3 3 0 0 1 -3 3 H96 L82 108 Z M130 101 V115 M96 101 V115" fill="none" stroke="currentColor" stroke-width="3"/>"##,
            r##"<path d="M82 108 L87 105.5 V110.5 Z" fill="currentColor"/>"##,
            r##"</g>"##,
        ),
    };

    /// An open letter tray with one checked slip: the Inbox is caught up.
    pub static ARCHIVAL_LEDGER: Icon = Icon {
        name: "domo-ill-archival-ledger",
        view: 160.0,
        body: concat!(
            r##"<circle cx="114" cy="42" r="22" fill="#C96442" fill-opacity="0.24"/>"##,
            r##"<path transform="translate(6 -5)" d="M24 104 H48 L56 116 H104 L112 104 H136 V130 a6 6 0 0 1 -6 6 H30 a6 6 0 0 1 -6 -6 Z" fill="#6F9474" fill-opacity="0.3"/>"##,
            r##"<circle cx="80" cy="86" r="11" fill="#C96442" fill-opacity="0.3"/>"##,
            r##"<g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">"##,
            r##"<path d="M48 104 V47 a7 7 0 0 1 7 -7 H105 a7 7 0 0 1 7 7 V104"/>"##,
            r##"<path d="M60 56 H92"/><path d="M60 68 H100" stroke-opacity="0.5"/>"##,
            r##"<path d="M75 86 L79 90 L86 82"/>"##,
            r##"<path d="M24 104 H48 L56 116 H104 L112 104 H136 V130 a6 6 0 0 1 -6 6 H30 a6 6 0 0 1 -6 -6 Z"/>"##,
            r##"</g>"##,
        ),
    };

    /// Three dome-shaped figures, domo flanked by two teammates, each with its own pigment wash.
    pub static ATELIER_WORKSHOP: Icon = Icon {
        name: "domo-ill-atelier-workshop",
        view: 160.0,
        body: concat!(
            r##"<path transform="translate(5 -5)" d="M22 134 V94 a16 16 0 0 1 32 0 V134 Z" fill="#C4A882" fill-opacity="0.38"/>"##,
            r##"<path transform="translate(5 -5)" d="M58 134 V70 a22 22 0 0 1 44 0 V134 Z" fill="#C96442" fill-opacity="0.3"/>"##,
            r##"<path transform="translate(5 -5)" d="M106 134 V94 a16 16 0 0 1 32 0 V134 Z" fill="#6F9474" fill-opacity="0.32"/>"##,
            r##"<g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">"##,
            r##"<path d="M22 134 V94 a16 16 0 0 1 32 0 V134"/>"##,
            r##"<path d="M58 134 V70 a22 22 0 0 1 44 0 V134"/>"##,
            r##"<path d="M106 134 V94 a16 16 0 0 1 32 0 V134"/>"##,
            r##"<path d="M14 134 H146"/>"##,
            r##"</g>"##,
            r##"<path d="M124 22 Q126 31 135 33 Q126 35 124 44 Q122 35 113 33 Q122 31 124 22 Z" fill="#C96442"/>"##,
            r##"<g fill="currentColor">"##,
            r##"<ellipse cx="71.5" cy="76" rx="3.6" ry="5.2"/><ellipse cx="88.5" cy="76" rx="3.6" ry="5.2"/>"##,
            r##"<ellipse cx="35" cy="98" rx="3" ry="4.4"/><ellipse cx="46" cy="98" rx="3" ry="4.4"/>"##,
            r##"<ellipse cx="114" cy="98" rx="3" ry="4.4"/><ellipse cx="125" cy="98" rx="3" ry="4.4"/>"##,
            r##"</g>"##,
        ),
    };





    /// Domo dozing under its dome with a drift of `z`s: domod is not running, so there is no one to take a note yet.
    pub static DOMO_RESTING: Icon = Icon {
        name: "domo-ill-domo-resting",
        view: 160.0,
        body: concat!(
            r##"<path transform="translate(5 -5)" d="M52 134 V82 a28 28 0 0 1 56 0 V134 Z" fill="#C96442" fill-opacity="0.3"/>"##,
            r##"<g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">"##,
            r##"<path d="M52 134 V82 a28 28 0 0 1 56 0 V134"/>"##,
            r##"<path d="M65 88 q5 5 10 0 M85 88 q5 5 10 0"/>"##,
            r##"<path d="M28 134 H132"/>"##,
            r##"</g>"##,
            r##"<path d="M114 50 h12 l-12 13 h12 M132 30 h8 l-8 9 h8" fill="none" stroke="#C96442" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>"##,
        ),
    };

    /// A key with a terracotta tag: first run, waiting for model keys in the Vault.
    pub static VAULT_KEYS: Icon = Icon {
        name: "domo-ill-vault-keys",
        view: 160.0,
        body: concat!(
            r##"<circle cx="64" cy="66" r="26" fill="#C4A882" fill-opacity="0.38"/>"##,
            r##"<rect x="30" y="104" width="34" height="22" rx="5" transform="rotate(-10 47 115)" fill="#C96442" fill-opacity="0.32"/>"##,
            r##"<g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">"##,
            r##"<circle cx="58" cy="72" r="20"/>"##,
            r##"<circle cx="58" cy="72" r="6"/>"##,
            r##"<path d="M76 81 L128 105 M110 97 L105 108 M122 102 L117 113"/>"##,
            r##"<path d="M48 90 Q44 98 46 104"/>"##,
            r##"<rect x="30" y="104" width="34" height="22" rx="5" transform="rotate(-10 47 115)"/>"##,
            r##"<path d="M20 138 H140" stroke-opacity="0.3"/>"##,
            r##"</g>"##,
            r##"<circle cx="40" cy="113" r="2.4" transform="rotate(-10 47 115)" fill="currentColor"/>"##,
            r##"<path d="M120 28 Q122 37 131 39 Q122 41 120 50 Q118 41 109 39 Q118 37 120 28 Z" fill="#C96442"/>"##,
        ),
    };

    /// A wall calendar with one marked day beside a clock: nothing scheduled yet.
    pub static SCHEDULE_CALENDAR: Icon = Icon {
        name: "domo-ill-schedule-calendar",
        view: 160.0,
        body: concat!(
            r##"<rect transform="translate(6 -5)" x="30" y="42" width="72" height="90" rx="8" fill="#C4A882" fill-opacity="0.36"/>"##,
            r##"<circle transform="translate(5 -5)" cx="124" cy="112" r="20" fill="#6F9474" fill-opacity="0.34"/>"##,
            r##"<circle cx="66" cy="98" r="10" fill="#C96442" fill-opacity="0.4"/>"##,
            r##"<g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">"##,
            r##"<rect x="30" y="42" width="72" height="90" rx="8"/>"##,
            r##"<path d="M30 62 H102 M48 34 V50 M84 34 V50"/>"##,
            r##"<circle cx="124" cy="112" r="20"/>"##,
            r##"<path d="M124 100 V112 L132 118"/>"##,
            r##"<path d="M14 138 H146" stroke-opacity="0.3"/>"##,
            r##"</g>"##,
            r##"<g fill="currentColor">"##,
            r##"<circle cx="46" cy="80" r="3" fill-opacity="0.5"/><circle cx="66" cy="80" r="3" fill-opacity="0.5"/><circle cx="86" cy="80" r="3" fill-opacity="0.5"/>"##,
            r##"<circle cx="46" cy="98" r="3" fill-opacity="0.5"/><circle cx="66" cy="98" r="3.4"/><circle cx="86" cy="98" r="3" fill-opacity="0.5"/>"##,
            r##"<circle cx="46" cy="116" r="3" fill-opacity="0.5"/><circle cx="66" cy="116" r="3" fill-opacity="0.5"/>"##,
            r##"</g>"##,
        ),
    };

    /// A lidded pot with no steam: the kitchen is quiet, no tasks yet.
    pub static KITCHEN_POT: Icon = Icon {
        name: "domo-ill-kitchen-pot",
        view: 160.0,
        body: concat!(
            r##"<circle cx="116" cy="50" r="22" fill="#C96442" fill-opacity="0.24"/>"##,
            r##"<path transform="translate(6 -5)" d="M38 92 H122 V118 a14 14 0 0 1 -14 14 H52 a14 14 0 0 1 -14 -14 Z" fill="#C4A882" fill-opacity="0.38"/>"##,
            r##"<g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">"##,
            r##"<path d="M38 92 H122 V118 a14 14 0 0 1 -14 14 H52 a14 14 0 0 1 -14 -14 Z"/>"##,
            r##"<path d="M38 102 H26 M122 102 H134"/>"##,
            r##"<path d="M42 86 a38 20 0 0 1 76 0 Z"/>"##,
            r##"<path d="M73 66 V61 H87 V66"/>"##,
            r##"<path d="M14 138 H146" stroke-opacity="0.3"/>"##,
            r##"</g>"##,
        ),
    };

    /// Warm terracotta-washed circular seal cradling Domo's silhouette.
    pub static DOMO_CREST: Icon = Icon {
        name: "domo-ill-crest",
        view: 32.0,
        body: concat!(
            r##"<circle cx="16" cy="16" r="14" fill="#C96442" fill-opacity="0.13"/>"##,
            r##"<circle cx="16" cy="16" r="14" fill="none" stroke="#C96442" stroke-opacity="0.45" stroke-width="1.1"/>"##,
            r##"<path fill-rule="evenodd" fill="currentColor" d="M16 6.5a9.5 9.5 0 1 1 0 19a9.5 9.5 0 1 1 0-19ZM12.9 12.2c-1.1 0-1.8 1-1.8 2.3s.7 2.3 1.8 2.3s1.8-1 1.8-2.3s-.7-2.3-1.8-2.3ZM19.1 12.2c-1.1 0-1.8 1-1.8 2.3s.7 2.3 1.8 2.3s1.8-1 1.8-2.3s-.7-2.3-1.8-2.3Z"/>"##,
        ),
    };

    /// Classic printmaker's warm terracotta 8-ray editorial spark / colophon fleuron.
    pub static COLOPHON_SPARK: Icon = Icon {
        name: "domo-ill-colophon-spark",
        view: 32.0,
        body: concat!(
            r##"<circle cx="16" cy="16" r="12" fill="#C96442" fill-opacity="0.12"/>"##,
            r##"<path d="M16 4.5V10.5M16 21.5V27.5M4.5 16H10.5M21.5 16H27.5" stroke="#C96442" stroke-width="2.0" stroke-linecap="round" fill="none"/>"##,
            r##"<path d="M7.9 7.9L12.1 12.1M19.9 19.9L24.1 24.1M24.1 7.9L19.9 12.1M12.1 19.9L7.9 24.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" fill="none"/>"##,
            r##"<circle cx="16" cy="16" r="2.8" fill="none" stroke="currentColor" stroke-width="1.6"/>"##,
        ),
    };
}

/// Curated visual identity presets selectable in Settings and headless preview scenes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ThemePreset {
    #[default]
    Monochrome,
    WarmPaper,
    PixelGlow,
    /// Calm gradient bubbles and gel controls over pinstripes, always light.
    Aqua,
}

impl ThemePreset {
    /// The bubble material this preset's chat moves by.
    pub fn material(self) -> BubbleMaterial {
        match self {
            ThemePreset::Monochrome | ThemePreset::WarmPaper | ThemePreset::PixelGlow => BubbleMaterial::Solid,
            ThemePreset::Aqua => BubbleMaterial::Aqua,
        }
    }
}

/// An sRGB colour as CSS writes it, `rgb(r g b)`.
fn rgb(r: u8, g: u8, b: u8) -> Color {
    let d = |c: u8| rune::color::srgb_decode(c as f32 / 255.0);
    Color { r: d(r), g: d(g), b: d(b), a: 1.0 }
}

/// How long a part of a [`Face`] is: in points, or as a share of the control's height.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Span {
    Points(f32),
    Share(f32),
}

impl Span {
    fn of(self, height: f32) -> f32 {
        match self {
            Span::Points(p) => p,
            Span::Share(s) => (height * s).round(),
        }
    }
}

/// A highlight over the top of a face: inset from its top and sides, fading out downward.
#[derive(Clone, Debug, PartialEq)]
pub struct Gloss {
    pub top: f32,
    pub side: Span,
    pub height: Span,
    /// Top-left, top-right, bottom-right, bottom-left.
    pub corners: [f32; 4],
    pub stops: [(f32, Color); 2],
}

/// A surface a preset paints a control or bubble with: its fill (with an optional top-to-bottom gradient over it),
/// edge, shadows and gloss, and the overlays a control lights with under the pointer and while held. The control
/// keeps its own shape, content and behaviour.
#[derive(Clone, Debug, PartialEq)]
pub struct Face {
    pub fill: Color,
    pub stops: Vec<(f32, Color)>,
    pub edge: Option<(f32, Color)>,
    pub shadows: Vec<Shadow>,
    pub gloss: Option<Gloss>,
    /// A control's corner radius on this face; `None` keeps the control's own.
    pub radius: Option<f32>,
    pub hover: Color,
    pub pressed: Color,
    /// The label's colour on this face; `None` keeps the control's own.
    pub ink: Option<Color>,
    /// A copy of the label `dy` points off, in this colour, behind it: the reference's `text-shadow` (rune draws
    /// none), dark above white words, light below dark ones.
    pub emboss: Option<(f32, Color)>,
    /// A glyph's colour on this face (a notice's icon); `None` keeps the control's own.
    pub accent: Option<Color>,
}

impl Face {
    /// Paints the face on `e`, a control `height` points tall. The gloss is pinned as `e`'s next child, so content
    /// added after it draws over it.
    pub fn paint(&self, mut e: El, height: f32) -> El {
        e = e.fill(self.fill);
        if !self.stops.is_empty() {
            e = e.linear_gradient(std::f32::consts::PI, &self.stops);
        }
        if let Some((w, c)) = self.edge {
            e = e.border(w, c);
        }
        e = self.shadows.iter().fold(e, |e, s| e.box_shadow(*s));
        if let Some(g) = &self.gloss {
            let side = g.side.of(height);
            e = e.child(
                el().key("gloss")
                    .a11y_hidden()
                    .pin(Some(side), Some(g.top), Some(side), None)
                    .h(g.height.of(height))
                    .corners(g.corners)
                    .linear_gradient(std::f32::consts::PI, g.stops),
            );
        }
        e
    }
}

/// The faces a preset paints by role, not by control: one face serves every control in its role (the primary face
/// is a primary button, and later a switch turned on or a selected segment). A preset without faces leaves its
/// controls to rune-kit's flat paint.
#[derive(Clone, Debug, PartialEq)]
pub struct Faces {
    pub primary: Face,
    pub secondary: Face,
    /// A destructive button (`Danger`): the reference's red gel.
    pub danger: Face,
    /// Buttons build one control size up on these faces (Regular as Large, Small as Regular): the reference's pills
    /// are plumper than AppKit's.
    pub buttons_step_up: bool,
    pub bubble_mine: Face,
    pub bubble_theirs: Face,
    /// A switch's well, on and off, and the knob that slides in it.
    pub switch_on: Face,
    pub switch_off: Face,
    pub knob: Face,
    /// A segmented control's segments, picked and not.
    pub segment: Face,
    pub segment_on: Face,
    /// A pop-up menu's surface.
    pub menu: Face,
    /// A text field's well.
    pub field: Face,
    /// The ring a focused control wears: a field's edge, and the halo outside it.
    pub focus: Color,
    /// Notices (toasts) by how much they ask: a note, a caution, a stop.
    pub note: Face,
    pub caution: Face,
    pub stop: Face,
    /// Cards rise off the page (a panel, a ticket, a task) and what holds them sinks into it (a board lane, a group
    /// inside a panel): `card` and `well`. `bar` is the strip along a ticket's foot where its actions sit.
    pub card: Face,
    pub well: Face,
    pub bar: Face,
    /// A window over the page (Settings): its content grey under a dark ring and a deep drop, and the metal
    /// title bar along its top, its title embossed in its ink.
    pub window: Face,
    pub titlebar: Face,
}

impl Faces {
    /// The notice face a tone reads as.
    pub fn notice(&self, tone: Tone) -> &Face {
        match tone {
            Tone::Attention => &self.caution,
            Tone::Danger => &self.stop,
            _ => &self.note,
        }
    }
}

impl Faces {
    pub fn bubble(&self, mine: bool) -> &Face {
        if mine { &self.bubble_mine } else { &self.bubble_theirs }
    }

    pub fn switch(&self, on: bool) -> &Face {
        if on { &self.switch_on } else { &self.switch_off }
    }

    pub fn segment(&self, on: bool) -> &Face {
        if on { &self.segment_on } else { &self.segment }
    }
}

/// The Aqua material's paint: gel on what can be pressed, a calm gradient on bubbles. Bubbles are at Domo's body size (half the reference's
/// 28px text, so every length is half of its); buttons at Domo's control size (about two thirds of the reference's).
pub mod aqua {
    use super::{Face, Faces, Gloss, Span, rgb};
    use rune::{Color, Family, Shadow};

    /// Lucida Grande, the classic Aqua face (macOS ships it), for bubble and body text. One family, so its bare name:
    /// rune reads a list only when it has a comma, and a quoted single name finds no font.
    pub const FAMILY: Family = Family::Named("Lucida Grande");

    /// The page's horizontal pinstripes: two greys, each this many points tall.
    pub const STRIPE: f32 = 3.0;
    pub fn stripes() -> [Color; 2] {
        [rgb(246, 246, 246), rgb(233, 233, 233)]
    }

    /// A bubble's corners: a capsule for one line, closing where two of a run meet on the sender's side.
    pub const RADIUS: f32 = 19.0;
    pub const JOIN: f32 = 5.0;

    /// A bubble's edge colour, one point wide.
    pub fn bubble_edge(mine: bool) -> Color {
        if mine { rgb(146, 182, 230) } else { rgb(196, 201, 209) }
    }

    /// Top gradient, bottom gradient, and 1pt edge colours for an Aqua chat bubble.
    pub fn bubble_palette(mine: bool) -> (Color, Color, Color) {
        if mine {
            (rgb(221, 236, 253), rgb(172, 205, 245), bubble_edge(true))
        } else {
            (rgb(255, 255, 255), rgb(234, 237, 242), bubble_edge(false))
        }
    }

    /// The words on your own bubble: deep navy on its pale blue.
    pub fn mine_ink() -> Color {
        rgb(22, 40, 72)
    }

    fn inset(y: f32, blur: f32, spread: f32, color: Color) -> Shadow {
        Shadow { x: 0.0, y, blur, spread, color, inset: true }
    }

    /// A white gloss fading from `top` to `bottom` opacity.
    fn white_fade(top: f32, bottom: f32) -> [(f32, Color); 2] {
        [(0.0, Color::WHITE.alpha(top)), (1.0, Color::WHITE.alpha(bottom))]
    }

    /// A bubble: the reference chat's calm face, not its jelly. Gel marks what can be pressed, so a bubble keeps
    /// only a soft top-to-bottom gradient, a light edge, a white line under its top and a soft drop; dark words on a
    /// pale face, so a long reply reads like body text.
    fn bubble(mine: bool) -> Face {
        let (top, bottom, edge) = bubble_palette(mine);
        let fill = if mine { rgb(196, 220, 249) } else { rgb(244, 246, 248) };
        Face {
            fill,
            stops: vec![(0.0, top), (1.0, bottom)],
            edge: Some((1.0, edge)),
            shadows: vec![
                Shadow { x: 0.0, y: 1.0, blur: 3.0, spread: 0.0, color: rgb(0, 30, 80).alpha(0.12), inset: false },
                inset(1.0, 0.0, 0.0, Color::WHITE.alpha(0.7)),
            ],
            gloss: None,
            radius: None,
            hover: Color::TRANSPARENT,
            pressed: Color::TRANSPARENT,
            ink: None,
            emboss: None,
            accent: None,
        }
    }

    /// A pill button's gel: the reference's `Button`, its gloss over the top 46 %, lit under the pointer and darkened
    /// while held (its `brightness`).
    fn gel(stops: Vec<(f32, Color)>, edge: Color, mut shadows: Vec<Shadow>, drop: Color, gloss: f32, emboss: (f32, Color)) -> Face {
        shadows.insert(0, Shadow { x: 0.0, y: 1.0, blur: 2.0, spread: 0.0, color: drop, inset: false });
        Face {
            fill: stops[2].1,
            stops,
            edge: Some((1.0, edge)),
            shadows,
            gloss: Some(Gloss {
                top: 1.5,
                side: Span::Share(0.22),
                height: Span::Share(0.46),
                corners: [999.0; 4],
                stops: white_fade(0.95 * gloss, 0.08 * gloss),
            }),
            radius: Some(999.0),
            hover: Color::WHITE.alpha(0.18),
            pressed: rgb(0, 30, 80).alpha(0.30),
            ink: None,
            emboss: Some(emboss),
            accent: None,
        }
    }

    /// The reference's `Switch` well: a sunken capsule with a shadow along its inner top edge, its gradient running
    /// light to dark downwards when off and dark to light when on.
    fn well(stops: Vec<(f32, Color)>, edge: Color, shade: Color) -> Face {
        Face {
            fill: stops[1].1,
            stops,
            edge: Some((1.0, edge)),
            shadows: vec![inset(2.0, 3.0, 0.0, shade)],
            gloss: None,
            radius: Some(999.0),
            hover: Color::TRANSPARENT,
            pressed: Color::TRANSPARENT,
            ink: None,
            emboss: None,
            accent: None,
        }
    }

    /// The reference's polished metal thumb (a radial highlight, drawn here top to bottom: rune paints linear
    /// gradients only), lit along its top and dropping a soft shadow.
    fn knob() -> Face {
        Face {
            fill: rgb(213, 217, 223),
            stops: vec![(0.0, rgb(255, 255, 255)), (0.7, rgb(213, 217, 223)), (1.0, rgb(195, 200, 207))],
            edge: Some((1.0, rgb(139, 144, 154))),
            shadows: vec![
                Shadow { x: 0.0, y: 1.0, blur: 3.0, spread: 0.0, color: rgb(20, 30, 50).alpha(0.35), inset: false },
                inset(1.0, 0.0, 0.0, Color::WHITE.alpha(0.9)),
            ],
            gloss: None,
            radius: Some(999.0),
            hover: Color::TRANSPARENT,
            pressed: Color::TRANSPARENT,
            ink: None,
            emboss: None,
            accent: None,
        }
    }

    /// The reference's `Tabs` trigger: silver with a white line under its top edge, or, picked, blue gel pressed in.
    fn segment(on: bool) -> Face {
        let (stops, edge, shadows, hover) = if on {
            (
                vec![(0.0, rgb(168, 208, 247)), (0.5, rgb(74, 144, 236)), (0.51, rgb(42, 111, 208)), (1.0, rgb(106, 171, 243))],
                rgb(28, 95, 184),
                vec![inset(2.0, 4.0, 0.0, rgb(10, 40, 90).alpha(0.35)), inset(1.0, 0.0, 0.0, Color::WHITE.alpha(0.4))],
                Color::TRANSPARENT,
            )
        } else {
            (
                vec![(0.0, rgb(253, 253, 254)), (0.48, rgb(228, 231, 236)), (0.52, rgb(211, 215, 222)), (1.0, rgb(236, 238, 242))],
                rgb(139, 144, 154),
                vec![inset(1.0, 0.0, 0.0, Color::WHITE.alpha(0.9))],
                Color::WHITE.alpha(0.15),
            )
        };
        Face {
            fill: stops[1].1,
            stops,
            edge: Some((1.0, edge)),
            shadows,
            gloss: None,
            radius: Some(999.0),
            hover,
            pressed: rgb(0, 30, 80).alpha(0.12),
            ink: None,
            emboss: None,
            accent: None,
        }
    }

    /// The reference's `Alert`: a soft two-stop gradient, a tinted edge, a white line under the top and a slight
    /// drop, raised further as a toast floats (`0 10px 28px`); its words and glyph in the flavour's own inks.
    fn notice(top: Color, bottom: Color, edge: Color, ink: Color, accent: Color) -> Face {
        Face {
            fill: bottom,
            stops: vec![(0.0, top), (1.0, bottom)],
            edge: Some((1.0, edge)),
            shadows: vec![
                Shadow { x: 0.0, y: 10.0, blur: 28.0, spread: 0.0, color: rgb(20, 30, 50).alpha(0.3), inset: false },
                Shadow { x: 0.0, y: 1.0, blur: 3.0, spread: 0.0, color: rgb(20, 30, 50).alpha(0.12), inset: false },
                inset(1.0, 0.0, 0.0, Color::WHITE.alpha(0.8)),
            ],
            gloss: None,
            radius: Some(8.0),
            hover: Color::TRANSPARENT,
            pressed: Color::TRANSPARENT,
            ink: Some(ink),
            emboss: Some((1.0, Color::WHITE.alpha(0.6))),
            accent: Some(accent),
        }
    }

    /// A surface with no gloss, no press and no own ink: the cards and wells pages are built from.
    fn surface(stops: Vec<(f32, Color)>, edge: Color, shadows: Vec<Shadow>) -> Face {
        Face {
            fill: stops.last().map_or(Color::WHITE, |s| s.1),
            stops,
            edge: Some((1.0, edge)),
            shadows,
            gloss: None,
            radius: None,
            hover: Color::TRANSPARENT,
            pressed: Color::TRANSPARENT,
            ink: None,
            emboss: None,
            accent: None,
        }
    }

    pub fn faces() -> Faces {
        Faces {
            primary: gel(
                vec![(0.0, rgb(185, 220, 255)), (0.42, rgb(108, 176, 247)), (0.50, rgb(47, 125, 224)), (0.78, rgb(77, 156, 242)), (1.0, rgb(159, 215, 255))],
                rgb(28, 95, 184),
                vec![inset(1.0, 1.0, 0.0, Color::WHITE.alpha(0.75)), inset(-2.0, 5.0, 0.0, Color::WHITE.alpha(0.6))],
                rgb(20, 60, 130).alpha(0.35),
                1.0,
                (-1.0, rgb(10, 40, 90).alpha(0.45)),
            ),
            secondary: gel(
                vec![(0.0, rgb(253, 253, 254)), (0.48, rgb(228, 231, 236)), (0.52, rgb(211, 215, 222)), (0.76, rgb(225, 228, 233)), (1.0, rgb(236, 238, 242))],
                rgb(174, 179, 188),
                vec![inset(1.0, 1.0, 0.0, Color::WHITE.alpha(0.9))],
                rgb(20, 60, 130).alpha(0.2),
                0.6,
                (1.0, Color::WHITE.alpha(0.8)),
            ),
            danger: Face {
                ink: Some(Color::WHITE),
                ..gel(
                    vec![(0.0, rgb(255, 196, 196)), (0.42, rgb(247, 130, 108)), (0.50, rgb(224, 58, 47)), (0.78, rgb(242, 96, 77)), (1.0, rgb(255, 176, 159))],
                    rgb(168, 31, 31),
                    vec![inset(1.0, 1.0, 0.0, Color::WHITE.alpha(0.75)), inset(-2.0, 5.0, 0.0, Color::WHITE.alpha(0.5))],
                    rgb(130, 20, 20).alpha(0.35),
                    1.0,
                    (-1.0, rgb(90, 10, 10).alpha(0.45)),
                )
            },
            buttons_step_up: true,
            bubble_mine: bubble(true),
            bubble_theirs: bubble(false),
            switch_on: well(vec![(0.0, rgb(42, 111, 208)), (0.55, rgb(74, 144, 236)), (1.0, rgb(168, 208, 247))], rgb(28, 95, 184), rgb(10, 40, 90).alpha(0.35)),
            switch_off: well(vec![(0.0, rgb(201, 204, 209)), (0.6, rgb(223, 226, 230)), (1.0, rgb(236, 238, 242))], rgb(139, 144, 154), rgb(20, 30, 50).alpha(0.25)),
            knob: knob(),
            segment: segment(false),
            segment_on: segment(true),
            field: Face {
                fill: Color::WHITE,
                stops: Vec::new(),
                edge: Some((1.0, rgb(149, 153, 161))),
                shadows: vec![inset(2.0, 3.0, 0.0, rgb(20, 30, 50).alpha(0.15))],
                gloss: None,
                radius: Some(8.0),
                hover: Color::TRANSPARENT,
                pressed: Color::TRANSPARENT,
                ink: None,
                emboss: None,
                accent: None,
            },
            focus: rgb(108, 176, 247),
            note: notice(rgb(244, 249, 254), rgb(226, 238, 251), rgb(147, 167, 194), rgb(44, 62, 85), rgb(28, 95, 184)),
            caution: notice(rgb(255, 251, 227), rgb(253, 243, 188), rgb(194, 176, 110), rgb(92, 77, 26), rgb(143, 116, 18)),
            stop: notice(rgb(253, 242, 241), rgb(250, 223, 220), rgb(217, 149, 141), rgb(122, 42, 34), rgb(168, 31, 31)),
            // The reference's code block (white, a grey edge, a soft lift) under the dialog's lit top line, its
            // white easing into the dialog's foot grey.
            card: surface(
                vec![(0.0, rgb(255, 255, 255)), (1.0, rgb(246, 247, 249))],
                rgb(174, 179, 188),
                vec![
                    Shadow { x: 0.0, y: 2.0, blur: 10.0, spread: 0.0, color: rgb(20, 30, 50).alpha(0.08), inset: false },
                    Shadow { x: 0.0, y: 1.0, blur: 2.0, spread: 0.0, color: rgb(20, 30, 50).alpha(0.06), inset: false },
                    inset(1.0, 0.0, 0.0, Color::WHITE.alpha(0.9)),
                ],
            ),
            // The reference's tab panel: a cool grey well, a darker edge, shade pooled under its top.
            well: surface(
                vec![(0.0, rgb(225, 229, 236)), (1.0, rgb(234, 237, 242))],
                rgb(169, 173, 181),
                vec![inset(1.0, 4.0, 0.0, rgb(20, 30, 50).alpha(0.14))],
            ),
            // The reference's Window: its content grey (`#f4f5f8`) inside the window's dark ring and two-layer drop.
            window: Face {
                radius: Some(10.0),
                ..surface(
                    vec![(0.0, rgb(244, 245, 248)), (1.0, rgb(244, 245, 248))],
                    rgb(40, 45, 55).alpha(0.35),
                    vec![
                        Shadow { x: 0.0, y: 18.0, blur: 40.0, spread: 0.0, color: rgb(30, 40, 60).alpha(0.3), inset: false },
                        Shadow { x: 0.0, y: 4.0, blur: 10.0, spread: 0.0, color: rgb(30, 40, 60).alpha(0.2), inset: false },
                    ],
                )
            },
            // Its brushed title bar (`#d9dbde` → `#c3c6ca`, kept to the band a bar spans), lit along its top, with the
            // reference's semibold `#43484f` title and white emboss.
            titlebar: Face {
                ink: Some(rgb(67, 72, 79)),
                emboss: Some((1.0, Color::WHITE.alpha(0.6))),
                ..surface(
                    vec![(0.0, rgb(226, 228, 231)), (1.0, rgb(207, 210, 214))],
                    rgb(40, 45, 55).alpha(0.25),
                    vec![inset(1.0, 0.0, 0.0, Color::WHITE.alpha(0.7))],
                )
            },
            // The tab segments' metal, kept to its light half: a bar under a hairline, lit along its top.
            bar: surface(
                vec![(0.0, rgb(244, 245, 248)), (1.0, rgb(228, 231, 236))],
                rgb(196, 200, 207),
                vec![inset(1.0, 0.0, 0.0, Color::WHITE.alpha(0.9))],
            ),
            menu: Face {
                fill: Color::WHITE,
                stops: Vec::new(),
                edge: Some((1.0, rgb(149, 153, 161))),
                shadows: vec![
                    Shadow { x: 0.0, y: 10.0, blur: 28.0, spread: 0.0, color: rgb(20, 30, 50).alpha(0.3), inset: false },
                    Shadow { x: 0.0, y: 2.0, blur: 6.0, spread: 0.0, color: rgb(20, 30, 50).alpha(0.15), inset: false },
                    inset(1.0, 0.0, 0.0, Color::WHITE.alpha(0.9)),
                ],
                gloss: None,
                radius: Some(8.0),
                hover: Color::TRANSPARENT,
                pressed: Color::TRANSPARENT,
                ink: None,
                emboss: None,
                accent: None,
            },
        }
    }
}

/// What a chat bubble is made of. The material owns the bubble's motion: how the stream reflows, how a sent bubble
/// enters, the dot matrix domo thinks with, how its reply opens and how fast its words come in. Paint stays with the
/// preset's colour tokens (and, for Aqua, the layers it adds).
///
/// Rune runs a presence entrance on one spring, so where the reference gives a cubic-bezier, `steps()` or a fade
/// shorter than the scale, the material uses a zero-bounce spring of the same duration for the whole entrance.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum BubbleMaterial {
    /// Plain fills; ease-out entrances, a plucked-string matrix.
    #[default]
    Solid,
    /// Glossy jelly: underdamped springs, ripples in the matrix.
    Aqua,
}

/// How a material's bubbles move.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BubbleMotion {
    /// The stream's layout spring: every bubble follows its new place on it when one is added or resized.
    pub reflow: Spring,
    /// A sent bubble rising into its place.
    pub send: Transition,
    /// domo's reply opening from its top-left corner, where the matrix was.
    pub open: Transition,
    /// Marks the deliberate overshoot of a bouncy entrance for motion checks.
    pub intent: MotionIntent,
    /// Seconds each streamed word takes to fade in; 0 shows it at once.
    pub word_fade: f32,
}

/// How far below its place a sent bubble starts, in points.
const SEND_RISE: f32 = 22.0;
/// The fade a bubble leaves on.
const LEAVE: Spring = Spring::new(0.2, 0.0);

impl BubbleMaterial {
    pub fn motion(self) -> BubbleMotion {
        // Bubbles that leave (a failed send, a reply domo never sent) only fade.
        let leave = |enter: Transition, spring: Spring| {
            Transition::asymmetric(enter, Transition::opacity()).springs(SpringPair::new(spring, LEAVE))
        };
        let rise = Transition::offset(0.0, SEND_RISE);
        // Mine grows from the trailing bottom corner; Aqua's jelly hangs from the top so its overshoot reaches down
        // into the space above the composer, never into the message above.
        let from_foot = Vec2::new(1.0, 1.0);
        let from_head = Vec2::new(1.0, 0.0);
        let corner = Vec2::new(0.0, 0.0);
        match self {
            BubbleMaterial::Solid => BubbleMotion {
                reflow: Spring::new(0.42, 0.14),
                send: leave(rise.combined(Transition::scale_anchor(0.9, from_foot)), Spring::new(0.38, 0.0)),
                open: leave(Transition::scale_anchor(0.5, corner).allow_small_scale(), Spring::new(0.56, 0.0)),
                intent: MotionIntent::NONE,
                word_fade: 0.24,
            },
            BubbleMaterial::Aqua => BubbleMotion {
                reflow: Spring::new(0.46, 0.26),
                // Response 0.5 s, damping 0.5.
                send: leave(rise.combined(Transition::scale_anchor(0.5, from_head)).allow_small_scale(), Spring::new(0.5, 0.5)),
                // A little past its size.
                open: leave(Transition::scale_anchor(0.5, corner).allow_small_scale(), Spring::new(0.76, 0.25)),
                intent: MotionIntent::OVERSHOOT,
                word_fade: 0.30,
            },
        }
    }

    /// The dot matrix domo thinks with: its id for the compositor and its dots per side.
    pub fn matrix(self) -> (f32, u32) {
        match self {
            BubbleMaterial::Solid => (0.0, 5),
            BubbleMaterial::Aqua => (1.0, 5),
        }
    }
}

const SERIF_FAMILY: Family = Family::Named("\"Iowan Old Style\", Charter, Georgia, \"Songti SC\"");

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
    /// Completed tasks, running daemon, saved vault keys.
    Pass,
    /// Decisions or follow-ups waiting on the user, missing vault keys, pending restarts.
    Attention,
    /// Active teammate runs, interactive questions.
    Active,
    /// Failed tasks, daemon down, field validation errors.
    Danger,
    /// Closed or queued tasks, idle worker slots, environment keys.
    Muted,
}

/// Resolved design tokens for one appearance, wrapping a fully configured [`rune_kit::Kit`].
#[derive(Clone, Debug)]
pub struct Theme {
    pub dark: bool,
    pub preset: ThemePreset,
    pub kit: Kit,
    pub user_bubble: Color,
    pub user_bubble_ink: Color,
    pub user_bubble_border: Color,
    pub domo_bubble: Color,
    pub domo_bubble_border: Color,
    pub card_bg: Color,
    pub card_footer_bg: Color,
    pub code_bg: Color,
    pub code_border: Color,
    pub shadow_color: Color,
    /// What this preset's bubbles are made of; it sets their motion.
    pub material: BubbleMaterial,
    /// The thinking matrix's dots: the preset's accent ink (plain ink in Monochrome).
    pub matrix_ink: Color,
    /// A bubble's corner radius, and the tighter one where two bubbles of a run meet on the sender's side.
    pub bubble_radius: f32,
    pub bubble_join: f32,
    /// The faces this preset paints controls and bubbles with; `None` leaves them to rune-kit's flat paint.
    pub faces: Option<Faces>,
    /// The kit faced controls build with: their rune-kit surface cleared (no fill, shadow or sheen) and shaped as
    /// the face says, so only the label, focus ring and hover/press overlays draw over the face.
    face_kit: Option<Kit>,
    /// The kit text fields build with: their box the faces' `field` well, ringed in `focus` (see [`Themed`]).
    field_kit: Option<Kit>,
}

struct ThemeTokens {
    preset: ThemePreset,
    bg_deep: Color,
    bg_base: Color,
    layer_01: Color,
    layer_02: Color,
    layer_03: Color,
    layer_04: Color,
    text_base: Color,
    text_muted: Color,
    text_faint: Color,
    border_muted: Color,
    border_base: Color,
    border_strong: Color,
    border_focus: Color,
    hover: Color,
    pressed: Color,
    accent_bg: Color,
    accent_fg: Color,
    text_accent: Color,
    user_bubble: Color,
    user_bubble_ink: Color,
    user_bubble_border: Color,
    domo_bubble: Color,
    domo_bubble_border: Color,
    card_bg: Color,
    card_footer_bg: Color,
    code_bg: Color,
    code_border: Color,
    bg_button_neutral: Color,
    shadow_color: Color,
    elevation_shadow: Color,
    success: StateColors,
    warning: StateColors,
    info: StateColors,
    danger: StateColors,
    radius: Option<Radius>,
}

impl Theme {
    pub fn new(dark: bool) -> Theme {
        Self::for_preset(dark, ThemePreset::Monochrome)
    }

    pub fn for_preset(dark: bool, preset: ThemePreset) -> Theme {
        match preset {
            ThemePreset::Monochrome => Self::from_seed(dark, ThemeSeed::default()),
            ThemePreset::WarmPaper => Self::warm_paper(dark),
            ThemePreset::PixelGlow => Self::pixel_glow(dark),
            ThemePreset::Aqua => Self::aqua(),
        }
    }

    pub fn is_aqua(&self) -> bool {
        self.preset == ThemePreset::Aqua
    }

    pub fn is_editorial(&self) -> bool {
        self.preset == ThemePreset::WarmPaper
    }

    pub fn is_pixel_glow(&self) -> bool {
        self.preset == ThemePreset::PixelGlow
    }

    pub fn from_seed(dark: bool, seed: ThemeSeed) -> Theme {
        let tone = |l: f32| oklch(l, seed.neutral_chroma, seed.neutral_hue);
        let tokens = if dark {
            let text_base = tone(0.955);
            let layer_01 = tone(0.215);
            let layer_02 = tone(0.250);
            let (accent_bg, accent_fg, border_focus) = match seed.accent {
                Some((_, dark_acc)) => (dark_acc, best_ink(dark_acc, tone(0.145), Color::WHITE), dark_acc),
                None => (tone(0.945), tone(0.145), tone(0.76)),
            };
            let user_bubble = seed.accent.map_or_else(|| tone(0.285), |(_, d)| d);
            let user_bubble_ink = best_ink(user_bubble, tone(0.145), Color::WHITE);
            ThemeTokens {
                preset: ThemePreset::Monochrome,
                bg_deep: tone(0.145),
                bg_base: tone(0.182),
                layer_01,
                layer_02,
                layer_03: tone(0.285),
                layer_04: tone(0.325),
                text_base,
                text_muted: tone(0.710),
                text_faint: tone(0.540),
                border_muted: text_base.alpha(0.08),
                border_base: text_base.alpha(0.12),
                border_strong: text_base.alpha(0.20),
                border_focus,
                hover: text_base.alpha(0.06),
                pressed: text_base.alpha(0.10),
                accent_bg,
                accent_fg,
                text_accent: if seed.accent.is_some() { accent_bg } else { text_base },
                user_bubble,
                user_bubble_ink,
                user_bubble_border: text_base.alpha(0.10),
                domo_bubble: layer_01,
                domo_bubble_border: text_base.alpha(0.06),
                card_bg: tone(0.222),
                card_footer_bg: tone(0.194),
                code_bg: tone(0.158),
                code_border: text_base.alpha(0.08),
                bg_button_neutral: layer_02,
                shadow_color: Color::BLACK.alpha(0.24),
                elevation_shadow: Color::BLACK.alpha(0.34),
                success: StateColors {
                    bg: oklch(0.24, 0.04, 152.0),
                    fg: oklch(0.78, 0.15, 152.0),
                    border: oklch(0.36, 0.07, 152.0),
                    icon: oklch(0.75, 0.16, 152.0),
                },
                warning: StateColors {
                    bg: oklch(0.25, 0.04, 78.0),
                    fg: oklch(0.82, 0.14, 78.0),
                    border: oklch(0.38, 0.07, 78.0),
                    icon: oklch(0.79, 0.15, 78.0),
                },
                info: StateColors {
                    bg: oklch(0.24, 0.04, 255.0),
                    fg: oklch(0.78, 0.13, 255.0),
                    border: oklch(0.36, 0.07, 255.0),
                    icon: oklch(0.75, 0.14, 255.0),
                },
                danger: StateColors {
                    bg: oklch(0.24, 0.045, 25.0),
                    fg: oklch(0.76, 0.17, 25.0),
                    border: oklch(0.37, 0.08, 25.0),
                    icon: oklch(0.72, 0.18, 25.0),
                },
                radius: None,
            }
        } else {
            let text_base = tone(0.165);
            let card_bg = tone(1.0);
            let (accent_bg, accent_fg, border_focus) = match seed.accent {
                Some((light_acc, _)) => (light_acc, best_ink(light_acc, tone(0.165), Color::WHITE), light_acc),
                None => (tone(0.185), tone(0.990), tone(0.32)),
            };
            ThemeTokens {
                preset: ThemePreset::Monochrome,
                bg_deep: tone(0.952),
                bg_base: tone(0.988),
                layer_01: tone(0.974),
                layer_02: tone(0.950),
                layer_03: tone(0.925),
                layer_04: tone(0.890),
                text_base,
                text_muted: tone(0.460),
                text_faint: tone(0.580),
                border_muted: text_base.alpha(0.07),
                border_base: text_base.alpha(0.11),
                border_strong: text_base.alpha(0.18),
                border_focus,
                hover: text_base.alpha(0.05),
                pressed: text_base.alpha(0.09),
                accent_bg,
                accent_fg,
                text_accent: if seed.accent.is_some() { accent_bg } else { text_base },
                user_bubble: accent_bg,
                user_bubble_ink: accent_fg,
                user_bubble_border: text_base.alpha(0.08),
                domo_bubble: tone(0.962),
                domo_bubble_border: text_base.alpha(0.06),
                card_bg,
                card_footer_bg: tone(0.966),
                code_bg: tone(0.968),
                code_border: text_base.alpha(0.08),
                bg_button_neutral: card_bg,
                shadow_color: Color::BLACK.alpha(0.05),
                elevation_shadow: Color::BLACK.alpha(0.10),
                success: StateColors {
                    bg: oklch(0.955, 0.03, 152.0),
                    fg: oklch(0.515, 0.13, 152.0),
                    border: oklch(0.86, 0.06, 152.0),
                    icon: oklch(0.48, 0.15, 152.0),
                },
                warning: StateColors {
                    bg: oklch(0.958, 0.035, 74.0),
                    fg: oklch(0.54, 0.125, 58.0),
                    border: oklch(0.87, 0.07, 74.0),
                    icon: oklch(0.58, 0.14, 60.0),
                },
                info: StateColors {
                    bg: oklch(0.955, 0.028, 255.0),
                    fg: oklch(0.53, 0.14, 255.0),
                    border: oklch(0.86, 0.06, 255.0),
                    icon: oklch(0.52, 0.15, 255.0),
                },
                danger: StateColors {
                    bg: oklch(0.955, 0.03, 25.0),
                    fg: oklch(0.545, 0.18, 25.0),
                    border: oklch(0.86, 0.07, 25.0),
                    icon: oklch(0.54, 0.19, 25.0),
                },
                radius: None,
            }
        };
        Self::build(dark, tokens)
    }

    fn warm_paper(dark: bool) -> Theme {
        let radius = Some(Radius { xs: 4.0, sm: 6.0, md: 9.0, lg: 14.0, xl: 18.0 });
        let tokens = if dark {
            let text_base = oklch(0.952, 0.006, 82.0);
            let layer_01 = oklch(0.230, 0.005, 74.0);
            let layer_02 = oklch(0.274, 0.006, 74.0);
            let accent_bg = oklch(0.515, 0.105, 40.0);
            let accent_fg = oklch(0.995, 0.003, 86.0);
            let user_bubble = oklch(0.282, 0.008, 74.0);
            ThemeTokens {
                preset: ThemePreset::WarmPaper,
                bg_deep: oklch(0.165, 0.004, 70.0),
                bg_base: oklch(0.198, 0.005, 72.0),
                layer_01,
                layer_02,
                layer_03: oklch(0.310, 0.007, 74.0),
                layer_04: oklch(0.348, 0.007, 74.0),
                text_base,
                text_muted: oklch(0.735, 0.008, 78.0),
                text_faint: oklch(0.585, 0.008, 76.0),
                border_muted: text_base.alpha(0.08),
                border_base: text_base.alpha(0.125),
                border_strong: text_base.alpha(0.20),
                border_focus: oklch(0.68, 0.10, 40.0),
                hover: text_base.alpha(0.055),
                pressed: text_base.alpha(0.095),
                accent_bg,
                accent_fg,
                text_accent: oklch(0.75, 0.095, 42.0),
                user_bubble,
                user_bubble_ink: text_base,
                user_bubble_border: text_base.alpha(0.10),
                domo_bubble: layer_01,
                domo_bubble_border: text_base.alpha(0.075),
                card_bg: oklch(0.240, 0.006, 74.0),
                card_footer_bg: oklch(0.212, 0.005, 72.0),
                code_bg: oklch(0.178, 0.004, 70.0),
                code_border: text_base.alpha(0.09),
                bg_button_neutral: layer_02,
                shadow_color: Color::BLACK.alpha(0.28),
                elevation_shadow: Color::BLACK.alpha(0.28),
                success: StateColors {
                    bg: oklch(0.245, 0.026, 152.0),
                    fg: oklch(0.80, 0.105, 152.0),
                    border: oklch(0.37, 0.048, 152.0),
                    icon: oklch(0.76, 0.115, 152.0),
                },
                warning: StateColors {
                    bg: oklch(0.255, 0.028, 78.0),
                    fg: oklch(0.83, 0.11, 80.0),
                    border: oklch(0.39, 0.052, 78.0),
                    icon: oklch(0.80, 0.115, 78.0),
                },
                info: StateColors {
                    bg: oklch(0.245, 0.025, 245.0),
                    fg: oklch(0.80, 0.095, 245.0),
                    border: oklch(0.37, 0.048, 245.0),
                    icon: oklch(0.77, 0.105, 245.0),
                },
                danger: StateColors {
                    bg: oklch(0.245, 0.032, 22.0),
                    fg: oklch(0.78, 0.135, 22.0),
                    border: oklch(0.38, 0.058, 22.0),
                    icon: oklch(0.75, 0.145, 22.0),
                },
                radius,
            }
        } else {
            let text_base = oklch(0.185, 0.007, 65.0);
            let sepia = oklch(0.30, 0.012, 68.0);
            let layer_01 = oklch(0.991, 0.004, 85.0);
            let layer_02 = oklch(0.948, 0.009, 80.0);
            let card_bg = oklch(0.996, 0.003, 86.0);
            let accent_bg = oklch(0.515, 0.105, 40.0);
            let accent_fg = oklch(0.995, 0.003, 86.0);
            let shadow = oklch(0.25, 0.015, 60.0).alpha(0.06);
            ThemeTokens {
                preset: ThemePreset::WarmPaper,
                bg_deep: oklch(0.950, 0.008, 82.0),
                bg_base: oklch(0.978, 0.006, 84.0),
                layer_01,
                layer_02,
                layer_03: oklch(0.922, 0.010, 78.0),
                layer_04: oklch(0.892, 0.011, 76.0),
                text_base,
                text_muted: oklch(0.455, 0.009, 70.0),
                text_faint: oklch(0.570, 0.009, 72.0),
                border_muted: sepia.alpha(0.075),
                border_base: sepia.alpha(0.12),
                border_strong: sepia.alpha(0.20),
                border_focus: accent_bg,
                hover: sepia.alpha(0.045),
                pressed: sepia.alpha(0.085),
                accent_bg,
                accent_fg,
                text_accent: accent_bg,
                user_bubble: layer_02,
                user_bubble_ink: text_base,
                user_bubble_border: sepia.alpha(0.10),
                domo_bubble: layer_01,
                domo_bubble_border: sepia.alpha(0.08),
                card_bg,
                card_footer_bg: oklch(0.964, 0.007, 82.0),
                code_bg: oklch(0.962, 0.007, 82.0),
                code_border: sepia.alpha(0.09),
                bg_button_neutral: card_bg,
                shadow_color: shadow,
                elevation_shadow: shadow,
                success: StateColors {
                    bg: oklch(0.960, 0.024, 152.0),
                    fg: oklch(0.525, 0.11, 152.0),
                    border: oklch(0.88, 0.04, 152.0),
                    icon: oklch(0.45, 0.115, 152.0),
                },
                warning: StateColors {
                    bg: oklch(0.960, 0.028, 72.0),
                    fg: oklch(0.54, 0.12, 58.0),
                    border: oklch(0.88, 0.055, 72.0),
                    icon: oklch(0.58, 0.13, 60.0),
                },
                info: StateColors {
                    bg: oklch(0.960, 0.020, 245.0),
                    fg: oklch(0.535, 0.11, 245.0),
                    border: oklch(0.88, 0.04, 245.0),
                    icon: oklch(0.48, 0.115, 245.0),
                },
                danger: StateColors {
                    bg: oklch(0.960, 0.024, 22.0),
                    fg: oklch(0.55, 0.15, 22.0),
                    border: oklch(0.88, 0.05, 22.0),
                    icon: oklch(0.50, 0.16, 22.0),
                },
                radius,
            }
        };
        Self::build(dark, tokens)
    }

    /// Aqua: brushed light greys, Aqua blue for every accent, calm bubbles and gel controls over pinstripes. Light whatever
    /// the system says, as the reference is.
    fn aqua() -> Theme {
        let text_base = rgb(29, 29, 31);
        let steel = rgb(141, 148, 159);
        let blue = rgb(28, 111, 220);
        let layer_01 = rgb(250, 250, 251);
        let card_bg = Color::WHITE;
        let shadow = rgb(0, 30, 80).alpha(0.16);
        let tokens = ThemeTokens {
            preset: ThemePreset::Aqua,
            bg_deep: rgb(224, 228, 234),
            // The pinstripes' average, for pages and surfaces drawn without them.
            bg_base: rgb(240, 240, 240),
            layer_01,
            layer_02: rgb(232, 234, 238),
            layer_03: rgb(220, 223, 228),
            layer_04: rgb(205, 209, 216),
            text_base,
            text_muted: rgb(84, 87, 94),
            text_faint: rgb(116, 120, 128),
            border_muted: steel.alpha(0.30),
            border_base: steel.alpha(0.48),
            border_strong: steel.alpha(0.75),
            border_focus: rgb(58, 146, 242),
            hover: steel.alpha(0.10),
            pressed: steel.alpha(0.18),
            accent_bg: blue,
            accent_fg: Color::WHITE,
            text_accent: blue,
            // The face's middle, where the text sits; the gradient paints over it.
            user_bubble: rgb(196, 220, 249),
            user_bubble_ink: aqua::mine_ink(),
            user_bubble_border: aqua::bubble_edge(true),
            domo_bubble: rgb(244, 246, 248),
            domo_bubble_border: aqua::bubble_edge(false),
            card_bg,
            card_footer_bg: rgb(236, 238, 241),
            code_bg: rgb(244, 245, 247),
            code_border: steel.alpha(0.35),
            bg_button_neutral: card_bg,
            shadow_color: shadow,
            elevation_shadow: shadow,
            success: StateColors {
                bg: oklch(0.960, 0.030, 150.0),
                fg: oklch(0.50, 0.12, 150.0),
                border: oklch(0.86, 0.05, 150.0),
                icon: oklch(0.52, 0.13, 150.0),
            },
            warning: StateColors {
                bg: oklch(0.962, 0.032, 80.0),
                fg: oklch(0.52, 0.12, 62.0),
                border: oklch(0.87, 0.06, 78.0),
                icon: oklch(0.60, 0.14, 65.0),
            },
            info: StateColors {
                bg: oklch(0.950, 0.028, 250.0),
                fg: oklch(0.50, 0.14, 255.0),
                border: oklch(0.86, 0.05, 250.0),
                icon: oklch(0.55, 0.16, 255.0),
            },
            danger: StateColors {
                bg: oklch(0.958, 0.026, 22.0),
                fg: oklch(0.53, 0.17, 25.0),
                border: oklch(0.87, 0.05, 22.0),
                icon: oklch(0.56, 0.18, 25.0),
            },
            radius: None,
        };
        let mut t = Self::build(false, tokens);
        t.kit.ty.body = t.kit.ty.body.family(aqua::FAMILY);
        t.bubble_radius = aqua::RADIUS;
        t.bubble_join = aqua::JOIN;
        let faces = aqua::faces();
        t.face_kit = Some(face_kit(&t.kit, &faces));
        t.field_kit = Some(field_kit(&t.kit, &faces));
        t.faces = Some(faces);
        t
    }

    fn pixel_glow(_dark: bool) -> Theme {
        // Obsidian OLED dark theme regardless of system light/dark mode.
        let text_base = oklch(0.955, 0.005, 260.0);
        let layer_01 = oklch(0.175, 0.005, 265.0);
        let layer_02 = oklch(0.228, 0.006, 265.0);
        let tokens = ThemeTokens {
            preset: ThemePreset::PixelGlow,
            bg_deep: oklch(0.075, 0.004, 265.0),
            bg_base: oklch(0.115, 0.005, 265.0),
            layer_01,
            layer_02,
            layer_03: oklch(0.270, 0.007, 265.0),
            layer_04: oklch(0.315, 0.008, 265.0),
            text_base,
            text_muted: oklch(0.720, 0.010, 260.0),
            text_faint: oklch(0.560, 0.010, 260.0),
            border_muted: text_base.alpha(0.07),
            border_base: text_base.alpha(0.11),
            border_strong: text_base.alpha(0.20),
            border_focus: oklch(0.76, 0.12, 235.0),
            hover: text_base.alpha(0.06),
            pressed: text_base.alpha(0.11),
            accent_bg: oklch(0.945, 0.005, 260.0),
            accent_fg: oklch(0.115, 0.005, 265.0),
            text_accent: oklch(0.80, 0.11, 225.0),
            user_bubble: oklch(0.235, 0.014, 265.0),
            user_bubble_ink: text_base,
            user_bubble_border: text_base.alpha(0.11),
            domo_bubble: layer_01,
            domo_bubble_border: text_base.alpha(0.075),
            card_bg: oklch(0.185, 0.005, 265.0),
            card_footer_bg: oklch(0.145, 0.005, 265.0),
            code_bg: oklch(0.100, 0.005, 265.0),
            code_border: text_base.alpha(0.09),
            bg_button_neutral: layer_02,
            shadow_color: Color::BLACK.alpha(0.45),
            elevation_shadow: Color::BLACK.alpha(0.55),
            success: StateColors {
                bg: oklch(0.22, 0.045, 152.0),
                fg: oklch(0.80, 0.16, 152.0),
                border: oklch(0.35, 0.08, 152.0),
                icon: oklch(0.77, 0.17, 152.0),
            },
            warning: StateColors {
                bg: oklch(0.23, 0.045, 78.0),
                fg: oklch(0.84, 0.15, 78.0),
                border: oklch(0.37, 0.08, 78.0),
                icon: oklch(0.81, 0.16, 78.0),
            },
            info: StateColors {
                bg: oklch(0.22, 0.045, 250.0),
                fg: oklch(0.80, 0.14, 250.0),
                border: oklch(0.35, 0.08, 250.0),
                icon: oklch(0.77, 0.15, 250.0),
            },
            danger: StateColors {
                bg: oklch(0.22, 0.050, 25.0),
                fg: oklch(0.78, 0.18, 25.0),
                border: oklch(0.36, 0.09, 25.0),
                icon: oklch(0.74, 0.19, 25.0),
            },
            radius: None,
        };
        Self::build(true, tokens)
    }

    fn build(dark: bool, t: ThemeTokens) -> Theme {
        let mut kit = Kit::neutral(dark);
        if let Some(radius) = t.radius {
            kit.radius = radius;
        }
        let c = &mut kit.c;
        c.page = t.bg_deep;
        c.bg_base = t.bg_base;
        c.bg_deep = t.bg_deep;
        c.layer_01 = t.layer_01;
        c.layer_02 = t.layer_02;
        c.layer_03 = t.layer_03;
        c.layer_04 = t.layer_04;
        c.bg_inverse = t.text_base;
        c.bg_contrast = t.accent_bg;
        c.bg_button_neutral = t.bg_button_neutral;
        c.bg_icon_button_contrast = t.accent_bg;
        c.bg_accent = t.accent_bg;

        c.submit_highlight = Color::WHITE.alpha(if dark { 0.12 } else { 0.16 });
        c.submit_hover = t.bg_base.alpha(0.12);
        c.submit_fg = t.accent_fg;
        c.submit_icon = t.accent_fg;

        c.text_base = t.text_base;
        c.text_muted = t.text_muted;
        c.text_faint = t.text_faint;
        c.text_inverse = t.bg_base;
        c.text_contrast = t.accent_fg;
        c.text_accent = t.text_accent;

        c.icon_base = t.text_base;
        c.icon_muted = t.text_muted;
        c.icon_faint = t.text_faint;
        c.icon_inverse = t.bg_base;
        c.icon_contrast = t.accent_fg;
        c.icon_accent = t.text_accent;

        c.border_muted = t.border_muted;
        c.border_base = t.border_base;
        c.border_strong = t.border_strong;
        c.border_focus = t.border_focus;

        c.hover = t.hover;
        c.pressed = t.pressed;
        c.contrast_hover = t.bg_base.alpha(0.10);
        c.contrast_pressed = t.bg_base.alpha(0.20);
        c.scrim = Color::BLACK.alpha(if dark { 0.45 } else { 0.25 });

        c.knob = Color::WHITE;
        c.knob_on = t.accent_fg;

        c.success = t.success;
        c.warning = t.warning;
        c.info = t.info;
        c.danger = t.danger;

        // Legacy fields read by rune-kit popovers, switches, and segmented controls.
        c.surface_base = t.layer_02;
        c.surface_weak = t.layer_01;
        c.surface_hover = t.hover;
        c.surface_raised = t.layer_01;
        c.surface_raised_base = t.layer_01;
        c.surface_raised_hover = t.layer_02;
        c.surface_float = t.text_base;
        c.surface_disabled = t.layer_02;
        c.border_weak = t.border_base;
        c.border_hover = t.border_strong;
        c.border_active = t.accent_bg;
        c.border_disabled = t.border_muted;
        c.text_strong = t.text_base;
        c.text_weak = t.text_muted;
        c.text_invert_strong = t.bg_base;
        c.icon_weaker = t.text_faint;
        c.std_border = t.border_strong;
        c.std_icon = t.text_muted;
        c.std_icon_invert = t.accent_fg;
        c.std_icon_strong = t.accent_bg;
        c.std_text = t.text_base;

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
                shadow.color = if shadow.blur == 0.0 { t.border_base } else { t.elevation_shadow };
            }
        }

        let (bubble_radius, bubble_join) = (kit.radius.xl, kit.radius.xs);
        Theme {
            dark,
            preset: t.preset,
            kit,
            user_bubble: t.user_bubble,
            user_bubble_ink: t.user_bubble_ink,
            user_bubble_border: t.user_bubble_border,
            domo_bubble: t.domo_bubble,
            domo_bubble_border: t.domo_bubble_border,
            card_bg: t.card_bg,
            card_footer_bg: t.card_footer_bg,
            code_bg: t.code_bg,
            code_border: t.code_border,
            shadow_color: t.shadow_color,
            material: t.preset.material(),
            matrix_ink: t.text_accent,
            bubble_radius,
            bubble_join,
            faces: None,
            face_kit: None,
            field_kit: None,
        }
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

    /// Heading style paired with editorial illustrations (e.g. `The Atelier`).
    pub fn editorial_heading(&self) -> TextStyle {
        if self.is_editorial() {
            TextStyle::new(14.5, 600.0).family(SERIF_FAMILY).lh(21.0)
        } else {
            self.kit.ty.ui_medium
        }
    }

    /// Display greeting / masthead headline style for empty states and gallery masthead.
    pub fn editorial_display(&self) -> TextStyle {
        if self.is_editorial() {
            TextStyle::new(22.0, 400.0).family(SERIF_FAMILY).lh(30.0)
        } else {
            TextStyle::new(20.0, 500.0).lh(28.0)
        }
    }

    /// Quiet editorial italic caption style for empty states and illustration labels.
    pub fn editorial_italic(&self) -> TextStyle {
        if self.is_editorial() {
            TextStyle::new(13.0, 400.0).family(SERIF_FAMILY).italic().lh(19.0)
        } else {
            self.kit.ty.small
        }
    }

    /// Monospace style for machine-verifiable metadata: SHAs, branches, file paths, diffstats,
    /// durations, and check output.
    pub fn mono_small(&self) -> TextStyle {
        TextStyle::new(11.0, 400.0).mono().lh(16.0)
    }

    /// Monospace at the chat's code step (13 pt): tool-call commands, matching Markdown code blocks and inline code.
    pub fn mono_code(&self) -> TextStyle {
        TextStyle { size: 13.0, ..self.kit.ty.mono }
    }

    /// Markdown style inside chat bubbles, question cards, and receipt summaries.
    ///
    /// Code blocks stay plain monospace without syntax colours (spec §1.2).
    pub fn markdown_style(&self, text_color: Color) -> MarkdownStyle {
        let c = &self.kit.c;
        let style = MarkdownStyle::from_kit(&self.kit)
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
            // Chat's type scale is 11 / 13 / 14 / 17: H1 keeps 17, the lower levels sit at body size and stand out by
            // weight, and inline code joins code blocks at 13.
            .heading_font(2, TextStyle { weight: 600.0, line_height: 24.0, ..self.kit.ty.body })
            .heading_font(3, TextStyle { weight: 600.0, line_height: 20.0, ..self.kit.ty.body })
            .inline_code_font(13.0 / 14.0, 400.0)
            // A ```mermaid fence draws on the code block's card, sized to the bubble's text column.
            .diagram_surface(self.code_bg, self.code_border, text_color.alpha(0.04))
            .diagram_max_width(layout::BUBBLE_MAX_W - 2.0 * space::MD);
        // Rune pads inline code with narrow spaces it then fits into the line box; with Lucida Grande as the body face
        // that fit collapses and stretches the line thousands of points tall, so Aqua's chips go unpadded.
        if self.material == BubbleMaterial::Aqua { style.inline_code_pad(0.0) } else { style }
    }
}

/// How far along each edge Apple's continuous corner runs, in radii (rune's `CONTINUOUS_K`).
const CONTINUOUS_K: f32 = 1.528_664_8;

/// Whether a corner of `radius` has room for the continuous curve on a box whose shorter side can be as small as
/// `short`. The curve needs `CONTINUOUS_K` radii of edge from each corner; a pill or circle hasn't that much, and
/// rune would square it off.
pub fn continuous_fits(radius: f32, short: f32) -> bool {
    CONTINUOUS_K * radius <= short / 2.0
}

/// `e`, rounded to `radius`, with continuous corners where they fit its shortest possible side `short`, so a surface
/// that can shrink to a pill keeps circular ends.
pub fn smooth_corners(e: El, radius: f32, short: f32) -> El {
    if continuous_fits(radius, short) { e.continuous_corners() } else { e }
}

/// A chat bubble's padding above and below its words.
pub const BUBBLE_PAD_Y: f32 = space::SM;

/// The height of a one-line bubble, its shortest side: `bubble_row` keeps it at least this wide.
pub fn bubble_short_side(t: &Theme) -> f32 {
    2.0 * BUBBLE_PAD_Y + t.kit.ty.body.line_height
}

/// A chat bubble's surface, before its padding and content: for Aqua, a unified WGSL SDF surface with an
/// optional classic tail (unclipped so the tail and drop shadow protrude cleanly); otherwise its fill and hairline
/// edge (or preset face).
pub fn bubble_surface(t: &Theme, mine: bool, corners: [f32; 4], tail: bool) -> El {
    if t.is_aqua() {
        return col().child(crate::fx::aqua_bubble(mine, tail, corners));
    }
    let round = corners.into_iter().fold(0.0, f32::max);
    let shell = smooth_corners(col().corners(corners).clip_corners(corners), round, bubble_short_side(t));
    if let Some(faces) = &t.faces {
        return faces.bubble(mine).paint(shell, 0.0);
    }
    let (fill, border) = if mine { (t.user_bubble, t.user_bubble_border) } else { (t.domo_bubble, t.domo_bubble_border) };
    shell.fill(fill).border(0.5, border)
}

/// The kit faced controls build their rune-kit control with: see [`Theme::face_kit`].
fn face_kit(kit: &Kit, faces: &Faces) -> Kit {
    let mut k = kit.clone();
    let c = &mut k.c;
    (c.bg_contrast, c.bg_button_neutral, c.bg_icon_button_contrast) = (Color::TRANSPARENT, Color::TRANSPARENT, Color::TRANSPARENT);
    (c.contrast_hover, c.contrast_pressed) = (faces.primary.hover, faces.primary.pressed);
    (c.hover, c.pressed) = (faces.secondary.hover, faces.secondary.pressed);
    k.elevation.button_neutral.clear();
    k.elevation.button_contrast.clear();
    if let Some(r) = faces.primary.radius {
        k.radius = Radius { xs: r, sm: r, md: r, lg: r, xl: r };
    }
    k
}

/// The kit text fields build with under faces. rune-kit paints a field's box from tokens alone: its fill
/// (`bg_base`), corners (`radius.md`), the input elevation it drops while focused, and the focus outline
/// (`border_focus`). So the well's edge becomes a one-point inset ring in that elevation, beside its own inset
/// shadow, and the pointer lights nothing.
fn field_kit(kit: &Kit, faces: &Faces) -> Kit {
    let mut k = kit.clone();
    let well = &faces.field;
    k.c.bg_base = well.fill;
    k.c.hover = well.hover;
    k.c.border_focus = faces.focus;
    if let Some(r) = well.radius {
        k.radius.md = r;
    }
    let mut layers: Vec<Shadow> = well.edge.map(|(w, c)| Shadow { x: 0.0, y: 0.0, blur: 0.0, spread: w, color: c, inset: true }).into_iter().collect();
    layers.extend(well.shadows.iter().copied());
    k.elevation = std::mem::take(&mut k.elevation).with_input(layers);
    k
}

/// Builds a rune-kit control with the theme: under faces, with the kit their face asks for.
pub trait Themed {
    fn themed(self, t: &Theme) -> El;
}

/// A text field: under faces the `field` well, and while focus is in it the reference's 3-point halo in `focus`
/// around the box.
impl Themed for rune_kit::TextInput {
    fn themed(self, t: &Theme) -> El {
        match (&t.faces, &t.field_kit) {
            (Some(faces), Some(kit)) => self.build(kit).focus_within_ring(3.0, 0.0, faces.focus.alpha(0.7)),
            _ => self.build(&t.kit),
        }
    }
}

/// How far a disabled control's face fades, as the reference dims the whole control.
pub(crate) const FACE_DISABLED: f32 = 0.5;

/// A text push button. Under a preset without faces it is rune-kit's [`Button`] as is. Under one with faces the
/// primary and secondary variants stand on that face, and the button, built without a surface of its own, draws its
/// label, focus ring and hover/press overlays over it. The key goes on the button, so lookups and clicks reach it
/// as before.
pub struct PushButton {
    button: Button,
    label: String,
    variant: ButtonVariant,
    size: Option<ControlSize>,
    disabled: bool,
    key: Option<String>,
}

/// The same builder as [`Button`], so a call site swaps `Button::new` for `PushButton::new` and builds with the theme.
impl PushButton {
    pub fn new(label: impl Into<String>) -> Self {
        let label = label.into();
        PushButton { button: Button::new(label.clone()), label, variant: ButtonVariant::Neutral, size: None, disabled: false, key: None }
    }

    pub fn variant(mut self, variant: ButtonVariant) -> Self {
        self.variant = variant;
        self
    }

    pub fn control_size(mut self, size: ControlSize) -> Self {
        self.size = Some(size);
        self
    }

    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled |= disabled;
        self
    }

    /// Forces a visual state, for galleries and snapshots.
    pub fn state(mut self, state: State) -> Self {
        self.button = self.button.state(state);
        self
    }

    pub fn on_press<S: 'static>(mut self, f: impl Fn(&mut S) + 'static) -> Self {
        self.button = self.button.on_press(f);
        self
    }

    pub fn on_press_tx<S: 'static>(mut self, f: impl Fn(&mut S, &mut rune::Tx) + 'static) -> Self {
        self.button = self.button.on_press_tx(f);
        self
    }

    /// The key lookups and clicks reach: it goes on the button itself, not on the frame around its face.
    pub fn key(mut self, key: impl Into<String>) -> Self {
        self.key = Some(key.into());
        self
    }

    pub fn build(self, t: &Theme) -> El {
        let PushButton { button, label, variant, size, disabled, key } = self;
        let button = button.variant(variant).disabled(disabled);
        let sized = |b: Button, size: Option<ControlSize>| match size {
            Some(size) => b.control_size(size),
            None => b,
        };
        let keyed = |e: El| match key { Some(k) => e.key(k), None => e };
        let faced = t.faces.as_ref().zip(t.face_kit.as_ref()).and_then(|(f, kit)| {
            let face = match variant {
                ButtonVariant::Contrast | ButtonVariant::Submit => &f.primary,
                ButtonVariant::Danger => &f.danger,
                ButtonVariant::Neutral | ButtonVariant::Warning => &f.secondary,
                _ => return None,
            };
            Some((face, kit))
        });
        // Every button steps up, faced or not, so a row of mixed variants keeps one height.
        let size = match t.faces.as_ref().filter(|f| f.buttons_step_up) {
            Some(_) => Some(step_up(size.unwrap_or(ControlSize::Regular))),
            None => size,
        };
        let Some((face, kit)) = faced else {
            return keyed(sized(button, size).build(&t.kit));
        };
        let size = size.unwrap_or(ControlSize::Regular);
        let mut button = sized(button, Some(size));
        if face.ink.is_some() || face.emboss.is_some() {
            let (ink, emboss) = (face.ink, face.emboss);
            button = button.label_with(move |font, own| {
                let words = text(label.clone()).font(font).color(ink.unwrap_or(own));
                match emboss {
                    Some((dy, shade)) => el().child(text(label).font(font).color(shade).absolute(0.0, dy)).child(words),
                    None => words,
                }
            });
        }
        // The heights rune-kit gives these sizes, which a face's gloss is measured against.
        let h = match size {
            ControlSize::Mini => 16.0,
            ControlSize::Small => 20.0,
            ControlSize::Regular => 24.0,
            ControlSize::ExtraLarge => 36.0,
            _ => 28.0,
        };
        let shape = el().key("face").a11y_hidden().pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).radius(face.radius.unwrap_or(kit.radius.md));
        let mut surface = face.paint(shape, h);
        if disabled {
            surface = surface.layer_opacity(FACE_DISABLED);
        }
        // The face sits behind the button in a bare frame the button sizes; nothing clips, so the focus ring shows.
        el().child(surface).child(keyed(button.build(kit)))
    }
}

/// The next control size up, ExtraLarge staying itself.
fn step_up(size: ControlSize) -> ControlSize {
    match size {
        ControlSize::Mini => ControlSize::Small,
        ControlSize::Small => ControlSize::Regular,
        ControlSize::Regular => ControlSize::Large,
        _ => ControlSize::ExtraLarge,
    }
}

/// A switch's well and knob under a preset with faces: the reference's size, whatever the control size.
const SWITCH_WELL: (f32, f32) = (44.0, 24.0);
const SWITCH_KNOB: f32 = 20.0;
const SWITCH_INSET: f32 = 2.0;

type Act = Box<dyn FnOnce(El) -> El>;

/// An on/off switch. Under a preset without faces it is rune-kit's [`Switch`](rune_kit::Switch) as is. Under one
/// with faces it draws the faces' well and knob in its place, with the same role, label, keys (`control`, `thumb`)
/// and press as rune-kit's: rune-kit's knob moves inside its own track, so no face can sit behind it.
pub struct ToggleSwitch {
    checked: bool,
    label: Option<String>,
    hide_label: bool,
    state: State,
    acts: Vec<Act>,
    key: Option<String>,
}

impl ToggleSwitch {
    pub fn new(checked: bool) -> Self {
        ToggleSwitch { checked, label: None, hide_label: false, state: State::Rest, acts: Vec::new(), key: None }
    }

    pub fn label(mut self, label: impl Into<String>) -> Self {
        self.label = Some(label.into());
        self
    }

    /// The label stays for assistive technology only.
    pub fn hide_label(mut self) -> Self {
        self.hide_label = true;
        self
    }

    /// Forces a visual state, for galleries and snapshots.
    pub fn state(mut self, state: State) -> Self {
        self.state = state;
        self
    }

    pub fn disabled(mut self, disabled: bool) -> Self {
        if disabled {
            self.state = State::Disabled;
        }
        self
    }

    /// Called with the switch's press (flip your own state there).
    pub fn on_toggle<S: 'static>(mut self, f: impl Fn(&mut S) + 'static) -> Self {
        self.acts.push(Box::new(move |e: El| e.on_press(f)));
        self
    }

    pub fn key(mut self, key: impl Into<String>) -> Self {
        self.key = Some(key.into());
        self
    }

    pub fn build(self, t: &Theme) -> El {
        let ToggleSwitch { checked, label, hide_label, state, acts, key } = self;
        let disabled = state == State::Disabled;
        let mut root = match &t.faces {
            None => {
                let mut sw = rune_kit::Switch::new(checked).state(state);
                if let Some(l) = label {
                    sw = sw.label(l);
                }
                if hide_label {
                    sw = sw.hide_label();
                }
                sw.build(&t.kit)
            }
            Some(faces) => faced_switch(t, faces, checked, label, hide_label, state),
        };
        if !disabled {
            for act in acts {
                root = act(root);
            }
        }
        match key {
            Some(k) => root.key(k),
            None => root,
        }
    }
}

/// rune-kit's compact switch, its track and knob painted from `faces`.
fn faced_switch(t: &Theme, faces: &Faces, checked: bool, label: Option<String>, hide_label: bool, state: State) -> El {
    let (k, c) = (&t.kit, &t.kit.c);
    let disabled = state == State::Disabled;
    let (w, h) = SWITCH_WELL;
    let x = if checked { w - SWITCH_INSET - SWITCH_KNOB } else { SWITCH_INSET };
    let knob = el().key("thumb").size(SWITCH_KNOB, SWITCH_KNOB).absolute(x, SWITCH_INSET).radius(SWITCH_KNOB / 2.0);
    let knob = faces.knob.paint(knob, SWITCH_KNOB).motion(k.motion.control);
    let mut well = faces.switch(checked).paint(el().size(w, h).radius(h / 2.0), h).motion(k.motion.control).child(knob);
    if disabled {
        well = well.layer_opacity(FACE_DISABLED);
    }
    if state == State::Focus {
        well = well.outline(2.0, 1.0, c.border_focus);
    }
    let mut root = row().role("switch").checked(checked).gap(space::SM).center_y();
    if let Some(l) = label {
        root = root.label(l.clone());
        if !hide_label {
            root = root.child(text(l).key("label").font(TextStyle { line_height: 16.0, ..k.ty.small }).color(c.text_faint).a11y_hidden());
        }
    }
    root.child(well.key("control").focus_ring(2.0, 1.0, c.border_focus).a11y_hidden()).focusable(!disabled).disabled(disabled)
}

/// A faced segmented control's height, and the drop shadow under its capsule.
const SEGMENT_H: f32 = 24.0;

/// What a segmented control calls with the picked segment's index.
type Pick<S> = std::rc::Rc<dyn Fn(&mut S, usize, &mut rune::Tx)>;

/// A segmented control whose segments are each as wide as the widest label needs (rune-kit's `fit`). Under a preset
/// without faces it is rune-kit's [`SegmentedControl`](rune_kit::SegmentedControl) as is. Under one with faces it
/// joins the faces' segments into a capsule, picked one in `segment_on`, with the same roles, labels and keys
/// (`segment{i}`) as rune-kit's.
pub struct Segmented<S: 'static> {
    labels: Vec<String>,
    selected: Option<usize>,
    label: Option<String>,
    pick: Option<Pick<S>>,
    key: Option<String>,
}

impl<S: 'static> Segmented<S> {
    pub fn new<L: AsRef<str>>(labels: &[L], selected: Option<usize>) -> Self {
        let labels = labels.iter().map(|l| l.as_ref().to_owned()).collect();
        Segmented { labels, selected, label: None, pick: None, key: None }
    }

    /// The accessible name of the choice the segments make ("View").
    pub fn label(mut self, label: impl Into<String>) -> Self {
        self.label = Some(label.into());
        self
    }

    pub fn on_pick(mut self, f: impl Fn(&mut S, usize, &mut rune::Tx) + 'static) -> Self {
        self.pick = Some(std::rc::Rc::new(f));
        self
    }

    pub fn key(mut self, key: impl Into<String>) -> Self {
        self.key = Some(key.into());
        self
    }

    pub fn build(self, t: &Theme) -> El {
        let Segmented { labels, selected, label, pick, key } = self;
        let root = match &t.faces {
            None => {
                let mut sc = rune_kit::SegmentedControl::new(&labels, selected).fit();
                if let Some(l) = label {
                    sc = sc.label(l);
                }
                if let Some(f) = pick {
                    sc = sc.on_pick(move |s: &mut S, i, tx: &mut rune::Tx| f(s, i, tx));
                }
                sc.build(&t.kit)
            }
            Some(faces) => faced_segments(t, faces, labels, selected, label, pick),
        };
        match key {
            Some(k) => root.key(k),
            None => root,
        }
    }
}

/// The faces' segments joined into a capsule. Neighbours share one divider: each segment draws its left edge and
/// the last its right, except that the picked one draws all four in its own colour and its right neighbour skips
/// its left.
fn faced_segments<S: 'static>(
    t: &Theme,
    faces: &Faces,
    labels: Vec<String>,
    selected: Option<usize>,
    label: Option<String>,
    pick: Option<Pick<S>>,
) -> El {
    let (k, c) = (&t.kit, &t.kit.c);
    let n = labels.len().max(1);
    let r = SEGMENT_H / 2.0;
    let drop = rune::Shadow { x: 0.0, y: 1.0, blur: 3.0, spread: 0.0, color: rgb(20, 30, 50).alpha(0.25), inset: false };
    let mut root = row().role("radiogroup").focus_group().h(SEGMENT_H).equal_columns(n).radius(r).box_shadow(drop);
    if let Some(l) = label {
        root = root.label(l);
    }
    let font = TextStyle { line_height: 13.0, ..k.ty.ui };
    for (i, l) in labels.into_iter().enumerate() {
        let on = selected == Some(i);
        let face = faces.segment(on);
        let corners = [if i == 0 { r } else { 0.0 }, if i + 1 == n { r } else { 0.0 }, if i + 1 == n { r } else { 0.0 }, if i == 0 { r } else { 0.0 }];
        let left = !(i > 0 && selected == Some(i - 1)) || on;
        let right = i + 1 == n || on;
        let (_, edge) = face.edge.unwrap_or((1.0, c.border_base));
        let sides = [1.0, if right { 1.0 } else { 0.0 }, 1.0, if left { 1.0 } else { 0.0 }];
        let unbordered = Face { edge: None, ..face.clone() };
        let ink = if on { c.text_contrast } else { c.text_base };
        let mut seg = unbordered
            .paint(row().key(format!("segment{i}")).grid_cell(i).h(SEGMENT_H).px(space::LG).center().corners(corners), SEGMENT_H)
            .border_sides(sides, edge)
            .role("radio")
            .focusable(true)
            .focus_selected(on)
            .focus_ring(2.0, 1.0, c.border_focus)
            .label(l.clone())
            .position_in_set(i + 1, n)
            .child(text(l).key("label").font(font).color(ink).truncate().a11y_hidden());
        if !on && pick.is_some() {
            seg = seg.hover(face.hover).press(face.pressed);
        }
        if let Some(f) = &pick {
            let f = f.clone();
            seg = seg.on_press_tx(move |s: &mut S, tx: &mut rune::Tx| f(s, i, tx));
        }
        root = root.child(seg);
    }
    root
}

type Act1<S> = std::rc::Rc<dyn Fn(&mut S)>;
type Choose<S> = std::rc::Rc<dyn Fn(&mut S, &str, &mut rune::Tx)>;

/// A faced pop-up button's height, its gel arrow box, and its list's tallest (six rows and most of a seventh, so a
/// longer list reads as one that scrolls).
const POPUP_H: f32 = 28.0;
const POPUP_ARROWS: (f32, f32) = (18.0, 22.0);
const POPUP_ROW: f32 = 24.0;
const POPUP_LIST_MAX: f32 = 8.0 + 6.5 * POPUP_ROW;

/// A pop-up button: a field showing the chosen option that opens a list to choose another (rune-kit's `Select` in
/// its `Field` appearance). Under a preset without faces it is rune-kit's [`Select`](rune_kit::Select) as is. Under
/// one with faces it draws the reference's popup button: a `segment` capsule ending in a `segment_on` arrow box,
/// opening a `menu` whose rows light with the `segment_on` gel under the pointer or keyboard focus. Keys, roles,
/// focus return, Escape and the outside press work as rune-kit's.
pub struct PopUpButton<S: 'static> {
    key: String,
    options: Vec<String>,
    width: f32,
    label: Option<String>,
    placeholder: String,
    current: Option<String>,
    open: bool,
    invalid: bool,
    toggle: Option<Act1<S>>,
    close: Option<Act1<S>>,
    choose: Option<Choose<S>>,
}

impl<S: 'static> PopUpButton<S> {
    pub fn new<O: AsRef<str>>(key: impl Into<String>, options: &[O]) -> Self {
        PopUpButton {
            key: key.into(),
            options: options.iter().map(|o| o.as_ref().to_owned()).collect(),
            width: 280.0,
            label: None,
            placeholder: String::new(),
            current: None,
            open: false,
            invalid: false,
            toggle: None,
            close: None,
            choose: None,
        }
    }

    pub fn width(mut self, w: f32) -> Self {
        self.width = w;
        self
    }

    /// The accessible name: what the choice is for ("Model").
    pub fn label(mut self, l: impl Into<String>) -> Self {
        self.label = Some(l.into());
        self
    }

    pub fn placeholder(mut self, p: impl Into<String>) -> Self {
        self.placeholder = p.into();
        self
    }

    pub fn current(mut self, c: Option<&str>) -> Self {
        self.current = c.map(str::to_owned);
        self
    }

    pub fn open(mut self, o: bool) -> Self {
        self.open = o;
        self
    }

    pub fn invalid(mut self, i: bool) -> Self {
        self.invalid = i;
        self
    }

    /// The field's press (open or close the list).
    pub fn on_toggle(mut self, f: impl Fn(&mut S) + 'static) -> Self {
        self.toggle = Some(std::rc::Rc::new(f));
        self
    }

    /// Presses outside and Escape close the list.
    pub fn on_close(mut self, f: impl Fn(&mut S) + 'static) -> Self {
        self.close = Some(std::rc::Rc::new(f));
        self
    }

    pub fn on_choose(mut self, f: impl Fn(&mut S, &str, &mut rune::Tx) + 'static) -> Self {
        self.choose = Some(std::rc::Rc::new(f));
        self
    }

    fn select(&self) -> rune_kit::Select {
        let mut sel = rune_kit::Select::new(self.key.clone(), &self.options)
            .appearance(rune_kit::SelectAppearance::Field)
            .width(self.width)
            .placeholder(self.placeholder.clone())
            .current(self.current.as_deref())
            .open(self.open)
            .invalid(self.invalid);
        if let Some(l) = &self.label {
            sel = sel.label(l.clone());
        }
        if let Some(f) = self.toggle.clone() {
            sel = sel.on_toggle(move |s: &mut S| f(s));
        }
        if let Some(f) = self.close.clone() {
            sel = sel.on_close(move |s: &mut S| f(s));
        }
        if let Some(f) = self.choose.clone() {
            sel = sel.on_choose(move |s: &mut S, v: &str, tx: &mut rune::Tx| f(s, v, tx));
        }
        sel
    }

    /// The field alone, for a picker that opens its own list (a [`rune_kit::Combobox`] given it as its trigger).
    pub fn trigger(self, t: &Theme) -> El {
        match &t.faces {
            None => self.select().trigger(&t.kit),
            Some(faces) => self.field(t, faces),
        }
    }

    pub fn build(self, t: &Theme, layer: &mut Vec<El>) -> El {
        let Some(faces) = &t.faces else {
            return self.select().build(&t.kit, layer);
        };
        let trigger = self.field(t, faces);
        if self.open {
            layer.extend(self.menu(t, faces));
        }
        trigger
    }

    fn name(&self) -> String {
        self.label.clone().unwrap_or_else(|| self.placeholder.clone())
    }

    fn field(&self, t: &Theme, faces: &Faces) -> El {
        let (k, c) = (&t.kit, &t.kit.c);
        let (value, ink) = match &self.current {
            Some(v) => (v.clone(), c.text_base),
            None => (self.placeholder.clone(), c.text_faint),
        };
        let (aw, ah) = POPUP_ARROWS;
        let arrows = faces
            .segment_on
            .paint(col().key("arrows").size(aw, ah).center().corners([4.0; 4]), ah)
            .a11y_hidden()
            .child(icon(k.glyph.chevron_up, 12.0).color(Color::WHITE))
            .child(icon(k.glyph.chevron_down, 12.0).color(Color::WHITE).mt(-4.0));
        let shell = row().key(format!("{}-trigger", self.key)).w(self.width).h(POPUP_H).pl(space::MD).pr(3.0).gap(space::SM).center_y().corners([6.0; 4]);
        let mut trigger = faces
            .segment
            .paint(shell, POPUP_H)
            .role("combobox")
            .label(self.name())
            .expanded(self.open)
            .focusable(true)
            .focus_ring(2.0, 1.0, c.border_focus)
            .child(text(value).key("value").font(k.ty.ui_compact).color(ink).grow(1.0).shrink().truncate().a11y_hidden())
            .child(arrows);
        if let Some(v) = &self.current {
            trigger = trigger.a11y_value(v.clone());
        }
        if self.invalid {
            trigger = trigger.outline(1.0, -1.0, c.danger.fg);
        }
        if !self.open {
            trigger = trigger.hover(faces.segment.hover).press(faces.segment.pressed);
        }
        if let Some(f) = self.toggle.clone() {
            trigger = trigger.on_press(move |s: &mut S| f(s));
        }
        trigger
    }

    /// The open list and, when it closes on its own, the scrim that catches a press outside.
    fn menu(self, t: &Theme, faces: &Faces) -> Vec<El> {
        let (k, c) = (&t.kit, &t.kit.c);
        let name = self.name();
        let anchor = format!("{}-trigger", self.key);
        let mut layer = Vec::new();
        let modal = self.close.clone().map(|close| {
            let outside = close.clone();
            layer.push(rune_kit::scrim(format!("{}-scrim", self.key), move |s: &mut S| outside(s)));
            move |e: El| e.modal(true, move |s: &mut S| close(s))
        });
        let count = self.options.len();
        let mut list = col().key("rows").py(space::XS).items_stretch();
        for (i, o) in self.options.iter().enumerate() {
            let selected = self.current.as_deref() == Some(o.as_str());
            let gel = faces.segment_on.paint(el().key("highlight").pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)), POPUP_ROW);
            let check = icon(k.glyph.check_small, 14.0).color(c.text_base).group_color(Color::WHITE).opacity(if selected { 1.0 } else { 0.0 });
            let mut item = row()
                .key(format!("option{i}"))
                .role("option")
                .focusable(true)
                .focus_selected(selected)
                .label(o.clone())
                .position_in_set(i + 1, count)
                .h(POPUP_ROW)
                .pl(space::SM)
                .pr(space::MD)
                .gap(6.0)
                .center_y()
                .hover_group()
                .focus_highlight(Color::TRANSPARENT)
                .child(gel.group_opacity(0.0, 1.0).a11y_hidden())
                .child(el().key("indicator").size(14.0, 14.0).center().a11y_hidden().child(check))
                .child(text(o.clone()).key("label").font(k.ty.ui_compact).color(c.text_base).group_color(Color::WHITE).grow(1.0).shrink().truncate().a11y_hidden());
            if let Some(f) = self.choose.clone() {
                let v = o.clone();
                item = item.on_press_tx(move |s: &mut S, tx: &mut rune::Tx| f(s, &v, tx));
            }
            list = list.child(item);
        }
        let listbox = col()
            .key("listbox")
            .role("listbox")
            .label(name.clone())
            .focus_group()
            .max_h(POPUP_LIST_MAX)
            .min_h(0.0)
            .shrink()
            .child(rune_kit::scroll_bar(k, &format!("{}-scroll-area", self.key), "scroll", rune_kit::popover::fit_scroll(list)).w_full().shrink().min_h(0.0));
        let surface = col().key(format!("{}-content", self.key)).label(name).focus_return(&anchor).min_w(self.width).max_w(368.0).corners([faces.menu.radius.unwrap_or(8.0); 4]).continuous_corners();
        let mut content = faces.menu.paint(surface, 0.0).child(listbox);
        if let Some(modal) = modal {
            content = modal(content);
        }
        layer.push(rune_kit::popover::anchored(k, content, &anchor, rune_kit::Placement::BottomEnd, 2.0));
        layer
    }
}

type Act2<S> = std::rc::Rc<dyn Fn(&mut S, &mut rune::Tx)>;

/// A toast: what just happened, a line on what's left to do, and an action or a close. Under a preset without faces
/// it is rune-kit's [`Toast`](rune_kit::Toast) with the tone's icon. Under one with faces it is the reference's
/// alert panel in the tone's notice face (note, caution, stop). Either way it is a `status` named by its title, with
/// the keys rune-kit gives (`close`, `actions`).
pub struct AlertToast<S: 'static> {
    key: String,
    title: String,
    tone: Tone,
    detail: Option<String>,
    action: Option<(String, String, Act2<S>)>,
    close: Option<Act1<S>>,
}

impl<S: 'static> AlertToast<S> {
    pub fn new(key: impl Into<String>, title: impl Into<String>, tone: Tone) -> Self {
        AlertToast { key: key.into(), title: title.into(), tone, detail: None, action: None, close: None }
    }

    pub fn detail(mut self, d: impl Into<String>) -> Self {
        self.detail = Some(d.into());
        self
    }

    /// One action button under the words, keyed `key`.
    pub fn action(mut self, key: impl Into<String>, label: impl Into<String>, f: impl Fn(&mut S, &mut rune::Tx) + 'static) -> Self {
        self.action = Some((key.into(), label.into(), std::rc::Rc::new(f)));
        self
    }

    /// Shows the close button; `f` dismisses.
    pub fn on_close(mut self, f: impl Fn(&mut S) + 'static) -> Self {
        self.close = Some(std::rc::Rc::new(f));
        self
    }

    fn glyph(&self) -> &'static rune::Icon {
        match self.tone {
            Tone::Attention => &icons::ALERT,
            Tone::Danger => &icons::CIRCLE_X,
            Tone::Pass => &icons::CIRCLE_CHECK,
            _ => &icons::CIRCLE_INFO,
        }
    }

    pub fn build(self, t: &Theme) -> El {
        let glyph = self.glyph();
        let Some(faces) = &t.faces else {
            let k = &t.kit;
            let lead = if self.tone == Tone::Danger { &icons::ALERT } else { glyph };
            let mut toast = rune_kit::Toast::new(self.key, self.title).lead(icon(lead, 16.0).color(t.tone(self.tone).icon));
            if let Some(d) = self.detail {
                toast = toast.description(d);
            }
            if let Some(f) = self.close {
                toast = toast.on_close(move |s: &mut S| f(s));
            }
            // rune-kit's own action row, with the button keyed.
            let mut built = toast.build(k);
            if let Some((key, label, f)) = self.action {
                let button = PushButton::new(label).variant(ButtonVariant::Neutral).on_press_tx(move |s: &mut S, tx: &mut rune::Tx| f(s, tx)).key(key).build(t);
                built = built.child(row().key("actions").pl(16.0 + 12.0).gap(8.0).flex_wrap().child(button));
            }
            return built;
        };
        let (k, c) = (&t.kit, &t.kit.c);
        let face = faces.notice(self.tone);
        let ink = face.ink.unwrap_or(c.text_base);
        let words = |line: String, font: TextStyle| {
            let front = text(line.clone()).font(font).color(ink).wrap().w_full();
            match face.emboss {
                Some((dy, shade)) => el().w_full().child(text(line).font(font).color(shade).wrap().w_full().absolute(0.0, dy)).child(front),
                None => front,
            }
        };
        let bold = TextStyle { weight: 700.0, ..k.ty.ui };
        let mut content = col().key("content").grow(1.0).shrink().gap(4.0).a11y_hidden().child(words(self.title.clone(), bold).key("title"));
        if let Some(d) = &self.detail {
            content = content.child(words(d.clone(), k.ty.ui).key("description"));
        }
        let mut top = row()
            .key("top")
            .w_full()
            .gap(space::MD)
            .items_start()
            .child(el().key("icon").size(16.0, 20.0).center().a11y_hidden().child(icon(glyph, 16.0).color(face.accent.unwrap_or(ink))))
            .child(content);
        if let Some(f) = self.close {
            top = top.child(
                row()
                    .key("close")
                    .role("button")
                    .label("Close")
                    .size(20.0, 20.0)
                    .center()
                    .radius(10.0)
                    .focusable(true)
                    .focus_ring(2.0, 0.0, faces.focus)
                    .hover(ink.alpha(0.1))
                    .press(ink.alpha(0.18))
                    .child(icon(k.glyph.close, 14.0).color(ink))
                    .on_press(move |s: &mut S| f(s)),
            );
        }
        let shell = col().key(self.key).w(320.0).padding(space::MD).gap(space::MD).corners([face.radius.unwrap_or(8.0); 4]).continuous_corners();
        let mut root = face.paint(shell, 0.0).role("status").label(self.title).description(self.detail.unwrap_or_default()).child(top);
        if let Some((key, label, f)) = self.action {
            let button = PushButton::new(label).control_size(ControlSize::Small).on_press_tx(move |s: &mut S, tx: &mut rune::Tx| f(s, tx)).key(key).build(t);
            root = root.child(row().key("actions").pl(16.0 + space::MD).gap(space::SM).child(button));
        }
        root.transition(Transition::move_edge(rune::Edge::Bottom)).motion(Spring::new(0.28, 0.0))
    }
}

/// How wide the light band of [`shimmer_text`] is, and how fast it travels, in points and points per second.
const SHIMMER_BAND: f32 = 36.0;
const SHIMMER_SPEED: f32 = 80.0;
/// The glow the band lights around the words: blurred copies of them in the glow colour, as (sigma, opacity). Two
/// tight copies trace the strokes (a wider blur than a 13-point stroke fills the counters and smears into a patch);
/// a faint wider one lets it read as light.
const SHIMMER_GLOW: &[(f32, f32)] = &[(0.6, 1.0), (0.6, 1.0), (1.8, 0.5)];

/// A one-line label in `ink` with a band of light sweeping across it: under the band the words turn `lit` and gain a
/// soft `glow` edge, so the glow shows only where the light is. The band rests off the words for half of each
/// period, and reduced motion parks it there. A label wider than its row truncates, and so do the lit words and their
/// glow: every layer takes the width the row gave the label, `key`, at its last layout.
pub fn shimmer_text<S>(key: &str, label: impl Into<String>, font: TextStyle, ink: Color, lit: Color, glow: Color, cx: &Cx<S>) -> El {
    let label = label.into();
    let (w, _) = rune::text::measure(&label, &[], font, None);
    let h = font.line_height;
    // Room around the words for the glow's blur, which the label's clip would otherwise cut; negative margins give it
    // back so the label lays out at the words' own size.
    let pad = (3.0 * SHIMMER_GLOW.iter().fold(0.0_f32, |m, g| m.max(g.0))).ceil();
    let band = SHIMMER_BAND;
    // The words' room inside the padding: their own width until the label has been laid out, then what the row gave.
    let shown = cx.layout_with(key, move |r| r[2] - 2.0 * pad).unwrap_or(w).clamp(0.0, w);
    // From just left of the words to as far past their end as they are long: the midpoint, where reduced motion holds
    // the band, is clear of them.
    let (x0, x1) = (pad - band, pad + 2.0 * w + band);
    let period = f64::from((x1 - x0) / SHIMMER_SPEED);
    let slide = |a: f32, b: f32| rune::LoopSpec::slide(period, [a, 0.0], [b, 0.0]).easing(rune::Easing::LINEAR);
    let words = |k: String, c: Color| text(label.clone()).key(k).font(font).color(c).truncate().w(shown).absolute(pad, pad);
    // The band slides right while the copies inside it slide back left by as much, so they stay over the words.
    let light = el().key("shimmer-light").absolute(0.0, 0.0).w(band).h(h + 2.0 * pad).looping(slide(-x0 / band, -x1 / band))
        .children(SHIMMER_GLOW.iter().enumerate().map(|(i, &(sigma, a))| words(format!("shimmer-glow-{i}"), glow.alpha(a)).blur(sigma)))
        .child(words("shimmer-lit".into(), lit));
    let sheen = el().key("shimmer-band").absolute(0.0, 0.0).w(band).h(h + 2.0 * pad)
        .clip_fade(band / 2.0, 0.0, band / 2.0, 0.0)
        .looping(slide(x0 / band, x1 / band))
        .a11y_hidden()
        .child(light);
    el().key(key).w(w + 2.0 * pad).h(h + 2.0 * pad).mx(-pad).my(-pad).shrink().min_w(0.0).clip_fade(0.0, 0.0, 0.0, 0.0)
        .child(words("shimmer-base".into(), ink))
        .child(sheen)
}

/// Compact pill status indicator. Sets `role("status")` and `label(...)` for assistive tech and tests.
pub fn status_pill(label: impl Into<String>, tone: Tone, dot: bool, t: &Theme) -> El {
    let label = label.into();
    let sc = t.tone(tone);
    let mut pill = row().role("status").label(label.clone()).h(20.0).px(8.0).gap(6.0).center().radius(6.0).fill(sc.bg);
    if dot {
        let mut d = el().size(6.0, 6.0).radius(3.0).fill(sc.fg.alpha(0.6)).a11y_hidden();
        // Live states (running, waiting on someone) breathe from full to faint; reduced motion holds full.
        if matches!(tone, Tone::Active | Tone::Attention) {
            d = d.looping(rune::LoopSpec::opacity(2.0, 0.0, 1.0, 0.4));
        }
        pill = pill.child(d);
    }
    pill.child(text(label).font(TextStyle { line_height: 12.0, ..t.kit.ty.small_medium }).color(sc.fg).a11y_hidden())
}

/// Standard raised surface card used in Agents, Settings, Tasks, and the Design System gallery.
pub fn surface_card(t: &Theme) -> El {
    let c = &t.kit.c;
    let card = col().w_full().gap(space::MD).px(space::LG).py(14.0).radius(t.kit.radius.lg).continuous_corners();
    match &t.faces {
        Some(f) => f.card.paint(card, 0.0),
        None => card.fill(c.layer_01).border(0.5, c.border_base),
    }
}

/// A task's [`surface_card`], clipped to its corners so images and the Pixel Glow light stay inside. A clip cuts
/// the element's own drop shadow, so under a preset with faces the card keeps only its inner light and
/// [`lift`] draws the drop outside the clip.
pub fn lifted_card(t: &Theme) -> El {
    let r = t.kit.radius.lg;
    match &t.faces {
        Some(f) => {
            let card = col().w_full().gap(space::MD).px(space::LG).py(14.0).radius(r).continuous_corners();
            let inner = Face { shadows: f.card.shadows.iter().copied().filter(|s| s.inset).collect(), ..f.card.clone() };
            inner.paint(card, 0.0).clip_rounded(r)
        }
        None => surface_card(t).clip_rounded(r),
    }
}

/// Finishes a [`lifted_card`]: under a preset with faces, a box around it casting the card's drop shadow.
pub fn lift(card: El, t: &Theme) -> El {
    match &t.faces {
        Some(f) => f.card.shadows.iter().filter(|s| !s.inset).fold(el().w_full().radius(t.kit.radius.lg), |e, s| e.box_shadow(*s)).child(card),
        None => card,
    }
}

/// A window's header row with its title. Without faces, the title leads the row; with them, the row is the
/// reference's metal title bar (rounded to `radius` along its top, a hairline under it) and the title sits embossed
/// in its middle (its emboss a copy under it). Either way the title is keyed `title`. The caller adds the controls
/// at its end.
pub fn title_bar(t: &Theme, title: &str, radius: f32) -> El {
    let k = &t.kit;
    let bar = row().w_full().gap(space::SM).pl(space::XL).pr(space::MD).py(space::MD).center_y();
    let Some(f) = &t.faces else {
        return bar.child(text(title.to_owned()).key("title").font(k.ty.ui_medium).color(k.c.text_base).grow(1.0));
    };
    let face = &f.titlebar;
    let ink = face.ink.unwrap_or(k.c.text_base);
    let font = TextStyle { weight: 600.0, ..k.ty.ui };
    let mut words = el();
    if let Some((dy, shade)) = face.emboss {
        words = words.child(text(title.to_owned()).font(font).color(shade).absolute(0.0, dy).a11y_hidden());
    }
    let name = el().pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).center().child(words.child(text(title.to_owned()).key("title").font(font).color(ink)));
    let bar = face.shadows.iter().fold(bar.fill(face.fill).linear_gradient(std::f32::consts::PI, &face.stops), |e, s| e.box_shadow(*s));
    bar.border_sides([0.0, 0.0, 1.0, 0.0], face.edge.map_or(k.c.border_base, |e| e.1))
        .corners([radius, radius, 0.0, 0.0])
        .continuous_corners()
        .child(name)
        .child(el().grow(1.0))
}

/// A group set into a card (a teammate inside Teammates): under a preset with faces, a well sunk into it.
pub fn inset_group(t: &Theme) -> El {
    let c = &t.kit.c;
    let group = col().w_full().gap(space::SM).px(space::MD).py(space::MD).radius(t.kit.radius.md).continuous_corners();
    match &t.faces {
        Some(f) => f.well.paint(group, 0.0),
        None => group.fill(c.bg_base).border(0.5, c.border_base),
    }
}

/// A Tasks board column: a sunken lane under its name and count, its cards stacked in it. Keyed `column:<key>`.
pub fn board_column(key: &str, title: &str, count: usize, t: &Theme, cards: Vec<El>) -> El {
    let k = &t.kit;
    let c = &k.c;
    let head = row()
        .w_full()
        .px(space::XS)
        .gap(space::SM)
        .center_y()
        .child(text(title).font(k.ty.small_medium).color(c.text_muted).text_case(rune::TextCase::Uppercase).truncate().grow(1.0).shrink())
        .child(
            row()
                .h(20.0)
                .min_w(20.0)
                .px(6.0)
                .center()
                .radius(10.0)
                .fill(c.layer_01)
                .child(text(count.to_string()).font(t.mono_small()).color(c.text_muted)),
        );
    let lane = col()
        .key(format!("column:{key}"))
        .role("group")
        .label(title.to_owned())
        .w(0.0)
        .grow(1.0)
        .min_w(0.0)
        .self_start()
        .gap(space::SM)
        .padding(space::SM)
        // Cards inside are `surface_card`s (`radius.lg`), inset by the padding.
        .radius(k.radius.lg + space::SM);
    // An empty lane is only its header, too short for the continuous curve; one card makes it tall enough.
    let lane = if cards.is_empty() { lane } else { lane.continuous_corners() };
    let lane = match &t.faces {
        Some(f) => f.well.paint(lane, 0.0),
        None => lane.fill(c.bg_deep).border(0.5, c.border_muted),
    };
    lane.child(head).children(cards)
}

/// Places a card or settled footprint in Domo's left conversational lane.
pub fn left_lane(child: El) -> El {
    row().w_full().justify_start().child(child)
}

fn ticket_badge(tone: Tone, t: &Theme) -> Option<&'static rune::Icon> {
    if !t.is_editorial() {
        return None;
    }
    match tone {
        Tone::Pass => Some(&icons::CIRCLE_CHECK),
        Tone::Attention => Some(&icons::CIRCLE_ALERT),
        Tone::Active => Some(&icons::CIRCLE_HELP),
        Tone::Danger => Some(&icons::CIRCLE_X),
        Tone::Muted => None,
    }
}

struct TicketHeader<'a> {
    tone: Tone,
    tag: &'a str,
    title: &'a str,
    mono_sub: &'a str,
}

fn build_ticket_card(head: TicketHeader<'_>, t: &Theme, body: impl IntoIterator<Item = El>, footer: El, wide: bool) -> El {
    let TicketHeader { tone, tag, title, mono_sub } = head;
    let c = &t.kit.c;
    let r = t.kit.radius.lg;
    let edge = t.faces.as_ref().and_then(|f| f.card.edge).map_or(0.5, |e| e.0);
    let inner_r = (r - edge).max(0.0);

    let pill = status_pill(tag, tone, tone != Tone::Danger, t);
    let mut title_row = row().w_full().gap(space::SM).center_y();
    if let Some(badge) = ticket_badge(tone, t) {
        title_row = title_row.child(icon(badge, 16.0).color(t.tone(tone).icon).a11y_hidden());
    }
    title_row = title_row
        .child(text(title.to_owned()).font(t.kit.ty.ui_medium).color(c.text_base).truncate().shrink())
        .child(el().grow(1.0))
        .child(pill);

    let mut header = col()
        .w_full()
        .px(14.0)
        .pt(space::MD)
        .pb(space::SM)
        .gap(space::XXS);
    if t.is_pixel_glow() && matches!(tone, Tone::Active | Tone::Attention | Tone::Pass) {
        let seed = match tone {
            Tone::Pass => 0.85,
            Tone::Attention => 0.50,
            _ => 0.15,
        };
        header = header.child(
            crate::fx::slot(crate::fx::MARK_CARD, 1.0, 0.72, seed).corners([inner_r, inner_r, 0.0, 0.0]),
        );
    }
    header = header.child(title_row);
    if !mono_sub.is_empty() {
        header = header.child(text(mono_sub.to_owned()).font(t.mono_small()).color(c.text_muted).truncate().shrink());
    }

    let body = col().w_full().px(14.0).pb(space::MD).gap(space::SM).children(body);

    let foot = col().w_full().px(14.0).py(space::SM);
    let foot = match t.faces.as_ref().map(|f| &f.bar) {
        // The bar's own edge only along its top, where it meets the body.
        Some(bar) => bar
            .shadows
            .iter()
            .fold(foot.fill(bar.fill).linear_gradient(std::f32::consts::PI, &bar.stops), |e, s| e.box_shadow(*s))
            .border_sides([1.0, 0.0, 0.0, 0.0], bar.edge.map_or(c.border_base, |e| e.1)),
        None => foot.fill(t.card_footer_bg).border_sides([0.5, 0.0, 0.0, 0.0], c.border_base),
    };
    let footer = foot.border_layout().corners([0.0, 0.0, inner_r, inner_r]).continuous_corners().child(footer);

    let card = col()
        .role("group")
        .label(title.to_owned());
    let sized = if wide {
        card.w_full()
    } else {
        card.shrink().min_w(layout::CARD_MIN_W).max_w(layout::CARD_MAX_W)
    };
    let sized = sized.radius(r).continuous_corners();
    let sized = match &t.faces {
        Some(f) => f.card.paint(sized, 0.0),
        None => sized.fill(t.card_bg).border(0.5, c.border_base).box_shadow(Shadow { y: 1.0, blur: 3.0, color: t.shadow_color, ..Shadow::default() }),
    };
    sized
        .border_layout()
        .child(header)
        .child(body)
        .child(footer)
}

/// Three-section conversational ledger card: Header (title + semantic pill + optional metadata),
/// crisp Body, and a hairline-separated light-grey Footer for actions. Sizes adaptively between
/// `CARD_MIN_W` and `CARD_MAX_W`.
pub fn ticket_card(tone: Tone, tag: &str, title: &str, mono_sub: &str, t: &Theme, body: impl IntoIterator<Item = El>, footer: El) -> El {
    build_ticket_card(TicketHeader { tone, tag, title, mono_sub }, t, body, footer, false)
}

/// Full-width ledger card for the Inbox view (`PAGE_MAX_W` column).
pub fn wide_ticket_card(tone: Tone, tag: &str, title: &str, mono_sub: &str, t: &Theme, body: impl IntoIterator<Item = El>, footer: El) -> El {
    build_ticket_card(TicketHeader { tone, tag, title, mono_sub }, t, body, footer, true)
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

    let (surfaces_title, surfaces_desc) = if t.is_editorial() {
        ("Surfaces & Cotton Paper", "Light unbleached OKLCH paper ladder; muted terracotta anchors decisions.")
    } else {
        ("Surfaces & Monochrome Ink", "Neutral OKLCH ladder; colour is reserved for semantic status.")
    };
    let surfaces = surface_card(t)
        .key("gallery-surfaces")
        .child(section_head(surfaces_title, surfaces_desc, t))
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

    let typography = if t.is_editorial() {
        surface_card(t)
            .key("gallery-type")
            .child(section_head(
                "Typography Separation",
                "SF Pro carries all UI & chat prose; Serif is reserved for empty states & illustrations; mono marks facts.",
                t,
            ))
            .child(
                col()
                    .w_full()
                    .gap(space::XS)
                    .child(row().w_full().gap(space::SM).justify_between().center_y().child(text("UI & Chat · SF Pro system sans").font(k.ty.ui_medium).color(c.text_base).truncate().shrink()).child(text("13 / 20").font(t.mono_small()).color(c.text_faint)))
                    .child(row().w_full().gap(space::SM).justify_between().center_y().child(text("Empty State · Editorial Serif").font(t.editorial_heading()).color(c.text_muted).truncate().shrink()).child(text("14.5 / 21").font(t.mono_small()).color(c.text_faint)))
                    .child(row().w_full().gap(space::SM).justify_between().center_y().child(text("coder-1 · task:c57a3762 · 1.4 s").font(t.mono_small()).color(c.text_base).truncate().shrink()).child(text("mono 11 / 16").font(t.mono_small()).color(c.text_faint))),
            )
    } else {
        surface_card(t)
            .key("gallery-type")
            .child(section_head("Typography Separation", "SF Pro carries human prose; SF Mono marks machine facts.", t))
            .child(
                col()
                    .w_full()
                    .gap(space::XS)
                    .child(row().w_full().gap(space::SM).justify_between().center_y().child(text("UI Medium · Card & Section Heading").font(k.ty.ui_medium).color(c.text_base).truncate().shrink()).child(text("13 / 20").font(t.mono_small()).color(c.text_faint)))
                    .child(row().w_full().gap(space::SM).justify_between().center_y().child(text("Body · Concise status and reasoning prose").font(k.ty.body).color(c.text_muted).truncate().shrink()).child(text("14 / 21").font(t.mono_small()).color(c.text_faint)))
                    .child(row().w_full().gap(space::SM).justify_between().center_y().child(text("coder-1 · task:c57a3762 · 1.4 s").font(t.mono_small()).color(c.text_base).truncate().shrink()).child(text("mono 11 / 16").font(t.mono_small()).color(c.text_faint))),
            )
    };

    let statuses = surface_card(t)
        .key("gallery-tones")
        .child(section_head("Semantic Status Tones", "Five shared states across Chat, Tasks, Agents, and Vault.", t))
        .child(
            row()
                .w_full()
                .gap(space::XS)
                .flex_wrap()
                .child(status_pill("Completed", Tone::Pass, true, t))
                .child(status_pill("Waiting on you", Tone::Attention, true, t))
                .child(status_pill("Running", Tone::Active, true, t))
                .child(status_pill("Failed", Tone::Danger, false, t))
                .child(status_pill("Closed", Tone::Muted, false, t)),
        );

    let buttons_desc = if t.is_editorial() {
        "Terracotta clay primary ink with warm paper, outline, ghost, and brick secondaries."
    } else {
        "Monochrome primary ink with neutral, outline, ghost, and danger secondaries."
    };
    let buttons = surface_card(t)
        .key("gallery-buttons")
        .child(section_head("Action Hierarchy", buttons_desc, t))
        .child(
            row()
                .w_full()
                .gap(space::SM)
                .flex_wrap()
                .child(PushButton::new("Send").variant(ButtonVariant::Contrast).key("gallery-btn-contrast").build(t))
                .child(PushButton::new("Cancel").variant(ButtonVariant::Neutral).key("gallery-btn-neutral").build(t))
                .child(PushButton::new("Add teammate").variant(ButtonVariant::Outline).key("gallery-btn-outline").build(t))
                .child(PushButton::new("Discard").variant(ButtonVariant::GhostMuted).key("gallery-btn-ghost").build(t))
                .child(PushButton::new("Stop").variant(ButtonVariant::Danger).key("gallery-btn-danger").control_size(ControlSize::Small).build(t)),
        );
    // Aqua's gels in their forced states, so a snapshot shows the overlays the pointer would light.
    let buttons = if t.is_aqua() {
        let forced = |key: &str, label: &str, variant: ButtonVariant| PushButton::new(label).variant(variant).key(key);
        buttons.child(
            row()
                .w_full()
                .gap(space::SM)
                .flex_wrap()
                .child(forced("gallery-gel-hover", "Hover", ButtonVariant::Contrast).state(State::Hover).build(t))
                .child(forced("gallery-gel-pressed", "Pressed", ButtonVariant::Contrast).state(State::Pressed).build(t))
                .child(forced("gallery-gel-off", "Disabled", ButtonVariant::Contrast).disabled(true).build(t))
                .child(forced("gallery-gel-grey-hover", "Hover", ButtonVariant::Neutral).state(State::Hover).build(t))
                .child(forced("gallery-gel-grey-pressed", "Pressed", ButtonVariant::Neutral).state(State::Pressed).build(t))
                .child(forced("gallery-gel-grey-off", "Disabled", ButtonVariant::Neutral).disabled(true).build(t))
                .child(forced("gallery-gel-small", "Small", ButtonVariant::Contrast).control_size(ControlSize::Small).build(t)),
        )
        .child(
            row()
                .gap(space::LG)
                .center_y()
                .child(ToggleSwitch::new(true).label("On").key("gallery-switch-on").build(t))
                .child(ToggleSwitch::new(false).label("Off").key("gallery-switch-off").build(t))
                .child(ToggleSwitch::new(true).label("Disabled").disabled(true).key("gallery-switch-disabled").build(t)),
        )
        .child(row().child(Segmented::<()>::new(&["Board", "List", "Calendar"], Some(1)).label("View").key("gallery-segments").build(t)))
    } else {
        buttons
    };

    let gallery_bubble = |mine: bool, msg: &'static str, ink: Color| {
        if t.is_aqua() {
            bubble_surface(t, mine, [t.bubble_radius; 4], true)
                .px(space::MD)
                .py(BUBBLE_PAD_Y)
                .child(text(msg).font(k.ty.body).color(ink))
        } else {
            let (fill, border) = if mine { (t.user_bubble, t.user_bubble_border) } else { (t.domo_bubble, t.domo_bubble_border) };
            smooth_corners(el().px(space::MD).py(BUBBLE_PAD_Y).radius(k.radius.xl), k.radius.xl, bubble_short_side(t))
                .fill(fill)
                .border(0.5, border)
                .child(text(msg).font(k.ty.body).color(ink))
        }
    };
    let bubbles = surface_card(t)
        .key("gallery-bubbles")
        .child(section_head("Conversation Bubbles", "Quiet surfaces for dialogue; attention goes to tickets.", t))
        .child(
            col()
                .w_full()
                .gap(space::SM)
                .child(row().w_full().justify_end().child(gallery_bubble(true, "Add the feature file and clean the build.", t.user_bubble_ink)))
                .child(row().w_full().justify_start().child(gallery_bubble(false, "Both tasks are running in their agent workspaces.", c.text_base))),
        );

    let sample_approval = ticket_card(
        Tone::Attention,
        "Choice",
        "Ship v2.4",
        "domo · production",
        t,
        [code_well(t)
            .child(text("release").font(k.ty.small_medium).color(c.text_muted))
            .child(text("v2.4.0 · canary green").font(k.ty.mono).color(c.text_base))],
        row()
            .w_full()
            .gap(space::SM)
            .justify_end()
            .child(PushButton::new("Hold").variant(ButtonVariant::Neutral).key("gallery-deny").build(t))
            .child(PushButton::new("Ship").variant(ButtonVariant::Contrast).key("gallery-approve").build(t)),
    )
    .key("gallery-approval");

    let sample_question = ticket_card(
        Tone::Active,
        "Question",
        "Clean build",
        "coder-2",
        t,
        [text("Should build/ be removed permanently?").font(k.ty.body).color(c.text_base).wrap()],
        row()
            .w_full()
            .gap(space::SM)
            .justify_end()
            .child(PushButton::new("Send").variant(ButtonVariant::Contrast).key("gallery-send").build(t)),
    )
    .key("gallery-question");

    let resolved_sample = surface_card(t)
        .key("gallery-resolved")
        .child(section_head("Resolved Ledger Footprints", "Settled cards collapse to a single quiet line in the stream.", t))
        .child(
            col()
                .w_full()
                .gap(space::XS)
                .child(row().w_full().gap(space::SM).center_y().child(icon(&icons::CHECK, 12.0).color(t.tone(Tone::Pass).icon)).child(text("Decided · Answered coder-2 on Clean build").font(k.ty.small).color(c.text_muted).truncate()))
                .child(row().w_full().gap(space::SM).center_y().child(icon(&icons::CROSS, 12.0).color(c.icon_faint)).child(text("Decided · Held release v2.4").font(k.ty.small).color(c.text_muted).truncate())),
        );

    let artwork_card = |key: &str,
                        title: &str,
                        desc: &str,
                        rows: [&[(&'static rune::Icon, &str)]; 2],
                        label_style: TextStyle,
                        mark: &'static rune::Icon,
                        strip_label: &str,
                        badges: [(&'static rune::Icon, Tone); 4]| {
        let bw = 0.5;
        let tile = |(glyph, label): (&'static rune::Icon, &str)| {
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(space::XS)
                .py(space::SM)
                .px(space::XS)
                .items_center()
                .radius(k.radius.md)
                .fill(c.bg_base)
                .border(bw, c.border_muted)
                .child(icon(glyph, 88.0).color(c.text_base))
                .child(text(label.to_owned()).font(label_style).color(c.text_muted).truncate())
        };
        surface_card(t)
            .key(key.to_owned())
            .child(section_head(title, desc, t))
            .children(rows.into_iter().map(|tiles| row().w_full().gap(space::SM).children(tiles.iter().copied().map(tile))))
            .child(
                row()
                    .w_full()
                    .gap(space::MD)
                    .center_y()
                    .px(space::SM)
                    .py(space::XS)
                    .radius(k.radius.md)
                    .fill(c.bg_base)
                    .border(bw, c.border_muted)
                    .child(icon(mark, 26.0).color(c.text_base))
                    .child(text(strip_label.to_owned()).font(k.ty.small_medium).color(c.text_muted))
                    .child(el().grow(1.0))
                    .children(badges.into_iter().map(|(b, tone)| icon(b, 18.0).color(t.tone(tone).icon))),
            )
    };

    let mut left = col().grow(1.0).min_w(0.0).gap(space::MD).child(surfaces).child(typography).child(statuses).child(buttons);
    if t.is_editorial() {
        left = left.child(artwork_card(
            "gallery-illustrations",
            "Humanist SVG Illustrations",
            "Two-tone risograph washes paired with adaptive ink linework.",
            [
                &[(&illustrations::WRITING_DESK, "Desk"), (&illustrations::ARCHIVAL_LEDGER, "Ledger"), (&illustrations::ATELIER_WORKSHOP, "Atelier")],
                &[
                    (&illustrations::DOMO_RESTING, "Resting"),
                    (&illustrations::VAULT_KEYS, "Keys"),
                    (&illustrations::SCHEDULE_CALENDAR, "Calendar"),
                    (&illustrations::KITCHEN_POT, "Pot"),
                ],
            ],
            t.editorial_italic(),
            &illustrations::DOMO_CREST,
            "Crest & Status Icons",
            [
                (&icons::CIRCLE_CHECK, Tone::Pass),
                (&icons::CIRCLE_ALERT, Tone::Attention),
                (&icons::CIRCLE_HELP, Tone::Active),
                (&icons::CIRCLE_X, Tone::Danger),
            ],
        ));
    }

    let right = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(space::MD)
        .child(bubbles)
        .child(left_lane(sample_approval))
        .child(left_lane(sample_question))
        .child(resolved_sample);

    let mut content = col().w_full().max_w(840.0).gap(space::MD);
    if t.is_editorial() {
        let masthead = surface_card(t)
            .key("gallery-editorial-masthead")
            .child(
                row()
                    .w_full()
                    .gap(space::MD)
                    .center_y()
                    .child(icon(&illustrations::COLOPHON_SPARK, 30.0).color(c.text_base))
                    .child(
                        col()
                            .grow(1.0)
                            .gap(space::XXS)
                            .child(text("Warm Paper & Humanist Ink").font(t.editorial_display()).color(c.text_base))
                            .child(text("Light cotton rag, muted terracotta clay, clean sans UI, and two-tone archival ink.").font(t.editorial_italic()).color(c.text_muted).wrap()),
                    ),
            );
        content = content.child(masthead);
    }
    content = content.child(row().w_full().gap(space::MD).items_start().child(left).child(right));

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
                .child(content),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pills_and_circles_never_take_continuous_corners() {
        for side in [6.0, 20.0, 37.0, 48.0] {
            assert!(!continuous_fits(side / 2.0, side), "a pill or circle {side}pt across stays circular");
        }
        assert!(continuous_fits(10.0, 37.0), "a 10pt corner on a 37pt bubble has room for the curve");
        assert!(!continuous_fits(13.0, 37.0), "13pt needs 19.9pt of edge, more than half of 37pt");
        let aqua = Theme::for_preset(false, ThemePreset::Aqua);
        assert!(!continuous_fits(aqua.bubble_radius, bubble_short_side(&aqua)), "Aqua's one-line jelly is a pill");
    }

    #[test]
    fn each_preset_wears_its_material() {
        for preset in [ThemePreset::Monochrome, ThemePreset::WarmPaper, ThemePreset::PixelGlow] {
            assert_eq!(Theme::for_preset(false, preset).material, BubbleMaterial::Solid, "{preset:?}");
        }
        assert_eq!(Theme::for_preset(false, ThemePreset::Aqua).material, BubbleMaterial::Aqua);
    }

    /// The highest an entrance's scale reaches on its way in, sampled along its spring (presence extrapolates
    /// past 1 when the spring overshoots).
    fn peak_scale(t: Transition) -> f32 {
        let spring = t.springs.enter;
        let from = t.insertion.kit_rules(false).scale;
        (1..400).map(|i| from + (1.0 - from) * spring.sample(0.0, 0.0, 1.0, i as f32 / 200.0).0).fold(0.0, f32::max)
    }

    #[test]
    fn only_aqua_overshoots_and_its_jelly_stays_small_and_hangs_from_the_top() {
        let solid = BubbleMaterial::Solid.motion();
        assert!(peak_scale(solid.send) <= 1.0 + 1e-3, "a Solid send never passes its size");
        assert!(peak_scale(solid.open) <= 1.0 + 1e-3, "a Solid reply never passes its size");
        assert_eq!(solid.intent, MotionIntent::NONE);
        let aqua = BubbleMaterial::Aqua.motion();
        let jelly = peak_scale(aqua.send);
        assert!(jelly > 1.03 && jelly < 1.1, "a visible wobble that stays a wobble: {jelly}");
        assert_eq!(aqua.send.insertion.anchor.y, 0.0, "the overshoot grows down, away from the message above");
        assert!(peak_scale(aqua.open) > 1.0 && peak_scale(aqua.open) < 1.03, "the reply opens a little past its size");
        assert!(aqua.intent.contains(MotionIntent::OVERSHOOT));
    }

    #[test]
    fn every_material_lets_a_bubble_leave_by_fading_only() {
        for material in [BubbleMaterial::Solid, BubbleMaterial::Aqua] {
            let m = material.motion();
            for t in [m.send, m.open] {
                assert_eq!(t.removal.scale, 1.0, "{material:?}");
                assert!(!t.removal.travels(), "{material:?}");
            }
            // Below 0.9 needs the small-scale opt-in, or rune clamps the entrance back to 0.9.
            assert!(m.open.insertion.small_scale && m.open.insertion.kit_rules(false).scale < 0.9, "{material:?}");
        }
    }

    /// A pasted SVG body that Rune's icon subset can't parse draws nothing rather than failing.
    #[test]
    fn every_icon_draws_ink() {
        use icons::*;
        for i in [&DOMO, &PLUS, &ARROW_UP, &CHEVRON_RIGHT, &CHEVRON_DOWN, &ALERT, &CHAT, &INBOX, &TASKS, &CLOCK, &AGENTS, &SLIDERS, &CHECK, &CROSS, &DIFF, &SIDEBAR] {
            let ink = rune::text::icon_coverage(i, 32).iter().filter(|&&a| a > 0).count();
            assert!(ink > 20, "{} draws {ink} px", i.name);
        }
    }

    fn assert_contrast_floors(preset: ThemePreset) {
        for dark in [true, false] {
            let t = Theme::for_preset(dark, preset);
            let c = &t.kit.c;
            for surface in [c.bg_base, c.layer_01, t.card_bg, t.card_footer_bg] {
                assert!(contrast_ratio(surface, c.text_base) >= 12.0, "{preset:?} dark={dark} text_base contrast={}", contrast_ratio(surface, c.text_base));
                assert!(contrast_ratio(surface, c.text_muted) >= 4.5, "{preset:?} dark={dark} text_muted contrast={}", contrast_ratio(surface, c.text_muted));
                assert!(contrast_ratio(surface, c.text_faint) >= 3.0, "{preset:?} dark={dark} text_faint contrast={}", contrast_ratio(surface, c.text_faint));
            }
            let min_btn = if preset == ThemePreset::Monochrome { 10.0 } else { 4.5 };
            assert!(contrast_ratio(c.bg_contrast, c.text_contrast) >= min_btn, "{preset:?} dark={dark} contrast button={}", contrast_ratio(c.bg_contrast, c.text_contrast));
            assert!(contrast_ratio(t.user_bubble, t.user_bubble_ink) >= 7.0, "{preset:?} dark={dark} user bubble={}", contrast_ratio(t.user_bubble, t.user_bubble_ink));
            for tone in [Tone::Pass, Tone::Attention, Tone::Active, Tone::Danger] {
                let sc = t.tone(tone);
                assert!(contrast_ratio(sc.bg, sc.fg) >= 4.5, "{preset:?} dark={dark} tone {tone:?} contrast={}", contrast_ratio(sc.bg, sc.fg));
            }
        }
    }

    #[test]
    fn monochrome_themes_meet_wcag_contrast_floors_in_dark_and_light() {
        assert_contrast_floors(ThemePreset::Monochrome);
    }

    #[test]
    fn warm_paper_themes_meet_wcag_contrast_floors_in_dark_and_light() {
        assert_contrast_floors(ThemePreset::WarmPaper);
    }

    #[test]
    fn pixel_glow_themes_meet_wcag_contrast_floors_in_dark_and_light() {
        assert_contrast_floors(ThemePreset::PixelGlow);
    }

    #[test]
    fn aqua_meets_the_contrast_floors_with_its_reference_bubble() {
        assert_contrast_floors(ThemePreset::Aqua);
        let t = Theme::for_preset(true, ThemePreset::Aqua);
        assert!(!t.dark, "Aqua is light whatever the system says");
        // Bubbles are calm: no gel gloss over the words, which only controls wear, and every band of either face
        // holds body contrast for the ink written on it.
        let faces = t.faces.as_ref().expect("Aqua has faces");
        for (face, ink, floor) in [(&faces.bubble_mine, t.user_bubble_ink, 7.0), (&faces.bubble_theirs, t.kit.c.text_base, 12.0)] {
            assert!(face.gloss.is_none(), "bubbles carry no gel gloss");
            for &(_, band) in &face.stops {
                assert!(contrast_ratio(band, ink) >= floor, "band {band:?} ink {ink:?} = {}", contrast_ratio(band, ink));
            }
        }
        // A destructive button's white words on the red gel's horizon, where the label sits.
        let ink = faces.danger.ink.expect("the red gel sets its own ink");
        assert!(contrast_ratio(faces.danger.stops[2].1, ink) >= 3.0);
        // The matrix reads on both pinstripes.
        for stripe in aqua::stripes() {
            assert!(contrast_ratio(stripe, t.matrix_ink) >= 3.0);
        }
    }

    /// Cards, wells and footer bars carry body text, muted lines and failure lines: each keeps the floors on every
    /// band of its gradient.
    #[test]
    fn aqua_cards_wells_and_bars_keep_the_text_floors() {
        let t = Theme::for_preset(false, ThemePreset::Aqua);
        let faces = t.faces.as_ref().expect("Aqua has faces");
        let c = &t.kit.c;
        for (name, face) in [("card", &faces.card), ("well", &faces.well), ("bar", &faces.bar)] {
            for &(_, band) in &face.stops {
                assert!(contrast_ratio(band, c.text_base) >= 7.0, "{name}: text");
                assert!(contrast_ratio(band, c.text_muted) >= 4.5, "{name}: muted text");
                assert!(contrast_ratio(band, t.tone(Tone::Danger).fg) >= 4.5, "{name}: failure line");
            }
        }
    }

    /// The Settings window's title reads on every band of its bar, and its body text on its content grey.
    #[test]
    fn aqua_window_title_and_body_keep_the_text_floors() {
        let t = Theme::for_preset(false, ThemePreset::Aqua);
        let faces = t.faces.as_ref().expect("Aqua has faces");
        let ink = faces.titlebar.ink.expect("the title sets its own ink");
        for &(_, band) in &faces.titlebar.stops {
            assert!(contrast_ratio(band, ink) >= 4.5, "title");
        }
        assert!(contrast_ratio(faces.window.fill, t.kit.c.text_base) >= 7.0, "body");
        assert!(contrast_ratio(faces.window.fill, t.kit.c.text_muted) >= 4.5, "muted body");
    }

    /// A one-name `Family::Named` is the family's literal name: quoting it, as a CSS list would, names no font
    /// and the text falls back to the sans slot unnoticed.
    #[test]
    fn aqua_body_text_sets_in_lucida_grande() {
        let line = "Two tasks are underway, both moving.";
        let (aqua, _) = rune::text::measure(line, &[], Theme::for_preset(false, ThemePreset::Aqua).kit.ty.body, None);
        let (plain, _) = rune::text::measure(line, &[], Theme::for_preset(false, ThemePreset::Monochrome).kit.ty.body, None);
        assert!((aqua - plain).abs() > 1.0, "Aqua body text measures as the sans slot ({aqua} vs {plain})");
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
