//! Domo's visual design system: one source of truth for surface tokens, semantic state tones,
//! typography roles, spacing, consolidated icons, humanist SVG illustrations, domain primitives,
//! and a headless-verifiable gallery scene.
//!
//! Supports [`ThemePreset::Monochrome`] (the default Monochrome Ink palette) and
//! [`ThemePreset::WarmPaper`] (an editorial cotton-paper, terracotta, serif, and humanist-SVG
//! exploration inspired by classic Anthropic craft).

use rune::{Color, El, Family, ScrollSpec, Shadow, TextStyle, col, el, icon, oklch, row, text};
use rune_kit::{Button, ButtonVariant, Kit, MarkdownStyle, Radius, StateColors};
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

/// Shared layout metrics across Chat, Tasks, Agents, Settings, and thumbnails.
pub mod layout {
    pub const PAGE_MAX_W: f32 = 720.0;
    /// The narrowest a Tasks board column gets; a page that can't fit four falls back to the list.
    pub const COLUMN_MIN_W: f32 = 146.0;
    /// The Tasks board's width cap: four columns need more room than [`PAGE_MAX_W`].
    pub const BOARD_MAX_W: f32 = 1280.0;
    pub const BUBBLE_MAX_W: f32 = 540.0;
    pub const CARD_MIN_W: f32 = 300.0;
    pub const CARD_MAX_W: f32 = 480.0;
    pub const DIALOG_MAX_W: f32 = 760.0;
    pub const DIALOG_MAX_H: f32 = 600.0;
    pub const SETTINGS_NAV_W: f32 = 176.0;
    pub const THUMB_MAX_H: f32 = 220.0;
    pub const THUMB_MAX_W: f32 = 316.0;
}

/// Consolidated monochrome icon catalog. Most come from Remix Icon (https://remixicon.com, Remix Icon
/// License v1.0, `24×24` filled outlines); `DOMO` (brand mark, which that license excludes) and
/// `DIFF` stay hand-drawn on `24×24` / `16×16`.
pub mod icons {
    use rune::Icon;

    /// Domo's avatar: a rounded silhouette with eyes cut out via `evenodd` so the backdrop shows through.
    pub static DOMO: Icon = Icon {
        name: "domo-avatar",
        view: 24.0,
        body: r#"<path fill-rule="evenodd" fill="currentColor" d="M12 1.5a10.5 10.5 0 1 1 0 21a10.5 10.5 0 1 1 0-21ZM8.6 7.6c-1.2 0-2 1.1-2 2.6s.8 2.6 2 2.6s2-1.1 2-2.6s-.8-2.6-2-2.6ZM15.4 7.6c-1.2 0-2 1.1-2 2.6s.8 2.6 2 2.6s2-1.1 2-2.6s-.8-2.6-2-2.6Z"/>"#,
    };
    pub static PLUS: Icon = Icon {
        name: "ri-add-line",
        view: 24.0,
        body: r#"<path fill="currentColor" d="M11 11V5H13V11H19V13H13V19H11V13H5V11H11Z"/>"#,
    };
    pub static ARROW_UP: Icon = Icon {
        name: "ri-arrow-up-line",
        view: 24.0,
        body: r#"<path fill="currentColor" d="M13.0001 7.82843V20H11.0001V7.82843L5.63614 13.1924L4.22192 11.7782L12.0001 4L19.7783 11.7782L18.3641 13.1924L13.0001 7.82843Z"/>"#,
    };
    pub static CHEVRON_RIGHT: Icon = Icon {
        name: "ri-arrow-right-s-line",
        view: 24.0,
        body: r#"<path fill="currentColor" d="M13.1717 12.0007L8.22192 7.05093L9.63614 5.63672L16.0001 12.0007L9.63614 18.3646L8.22192 16.9504L13.1717 12.0007Z"/>"#,
    };
    pub static CHEVRON_DOWN: Icon = Icon {
        name: "ri-arrow-down-s-line",
        view: 24.0,
        body: r#"<path fill="currentColor" d="M11.9999 13.1714L16.9497 8.22168L18.3639 9.63589L11.9999 15.9999L5.63599 9.63589L7.0502 8.22168L11.9999 13.1714Z"/>"#,
    };
    pub static ALERT: Icon = Icon {
        name: "ri-alert-line",
        view: 24.0,
        body: r#"<path fill="currentColor" d="M12.8659 3.00017L22.3922 19.5002C22.6684 19.9785 22.5045 20.5901 22.0262 20.8662C21.8742 20.954 21.7017 21.0002 21.5262 21.0002H2.47363C1.92135 21.0002 1.47363 20.5525 1.47363 20.0002C1.47363 19.8246 1.51984 19.6522 1.60761 19.5002L11.1339 3.00017C11.41 2.52187 12.0216 2.358 12.4999 2.63414C12.6519 2.72191 12.7782 2.84815 12.8659 3.00017ZM4.20568 19.0002H19.7941L11.9999 5.50017L4.20568 19.0002ZM10.9999 16.0002H12.9999V18.0002H10.9999V16.0002ZM10.9999 9.00017H12.9999V14.0002H10.9999V9.00017Z"/>"#,
    };
    pub static CHAT: Icon = Icon {
        name: "ri-chat-3-line",
        view: 24.0,
        body: r#"<path fill="currentColor" d="M7.29117 20.8242L2 22L3.17581 16.7088C2.42544 15.3056 2 13.7025 2 12C2 6.47715 6.47715 2 12 2C17.5228 2 22 6.47715 22 12C22 17.5228 17.5228 22 12 22C10.2975 22 8.6944 21.5746 7.29117 20.8242ZM7.58075 18.711L8.23428 19.0605C9.38248 19.6745 10.6655 20 12 20C16.4183 20 20 16.4183 20 12C20 7.58172 16.4183 4 12 4C7.58172 4 4 7.58172 4 12C4 13.3345 4.32549 14.6175 4.93949 15.7657L5.28896 16.4192L4.63416 19.3658L7.58075 18.711Z"/>"#,
    };
    pub static INBOX: Icon = Icon {
        name: "ri-inbox-line",
        view: 24.0,
        body: r#"<path fill="currentColor" d="M21 3C21.5523 3 22 3.44772 22 4V20C22 20.5523 21.5523 21 21 21H3C2.44772 21 2 20.5523 2 20V4C2 3.44772 2.44772 3 3 3H21ZM7.41604 14H4V19H20V14H16.584C15.8124 15.7659 14.0503 17 12 17C9.94968 17 8.1876 15.7659 7.41604 14ZM20 5H4V12H9C9 13.6569 10.3431 15 12 15C13.6569 15 15 13.6569 15 12H20V5Z"/>"#,
    };
    pub static TASKS: Icon = Icon {
        name: "ri-list-check-3",
        view: 24.0,
        body: r#"<path fill="currentColor" d="M8.00008 6V9H5.00008V6H8.00008ZM3.00008 4V11H10.0001V4H3.00008ZM13.0001 4H21.0001V6H13.0001V4ZM13.0001 11H21.0001V13H13.0001V11ZM13.0001 18H21.0001V20H13.0001V18ZM10.7072 16.2071L9.29297 14.7929L6.00008 18.0858L4.20718 16.2929L2.79297 17.7071L6.00008 20.9142L10.7072 16.2071Z"/>"#,
    };
    pub static AGENTS: Icon = Icon {
        name: "ri-team-line",
        view: 24.0,
        body: r#"<path fill="currentColor" d="M12 11C14.7614 11 17 13.2386 17 16V22H15V16C15 14.4023 13.7511 13.0963 12.1763 13.0051L12 13C10.4023 13 9.09634 14.2489 9.00509 15.8237L9 16V22H7V16C7 13.2386 9.23858 11 12 11ZM5.5 14C5.77885 14 6.05009 14.0326 6.3101 14.0942C6.14202 14.594 6.03873 15.122 6.00896 15.6693L6 16L6.0007 16.0856C5.88757 16.0456 5.76821 16.0187 5.64446 16.0069L5.5 16C4.7203 16 4.07955 16.5949 4.00687 17.3555L4 17.5V22H2V17.5C2 15.567 3.567 14 5.5 14ZM18.5 14C20.433 14 22 15.567 22 17.5V22H20V17.5C20 16.7203 19.4051 16.0796 18.6445 16.0069L18.5 16C18.3248 16 18.1566 16.03 18.0003 16.0852L18 16C18 15.3343 17.8916 14.694 17.6915 14.0956C17.9499 14.0326 18.2211 14 18.5 14ZM5.5 8C6.88071 8 8 9.11929 8 10.5C8 11.8807 6.88071 13 5.5 13C4.11929 13 3 11.8807 3 10.5C3 9.11929 4.11929 8 5.5 8ZM18.5 8C19.8807 8 21 9.11929 21 10.5C21 11.8807 19.8807 13 18.5 13C17.1193 13 16 11.8807 16 10.5C16 9.11929 17.1193 8 18.5 8ZM5.5 10C5.22386 10 5 10.2239 5 10.5C5 10.7761 5.22386 11 5.5 11C5.77614 11 6 10.7761 6 10.5C6 10.2239 5.77614 10 5.5 10ZM18.5 10C18.2239 10 18 10.2239 18 10.5C18 10.7761 18.2239 11 18.5 11C18.7761 11 19 10.7761 19 10.5C19 10.2239 18.7761 10 18.5 10ZM12 2C14.2091 2 16 3.79086 16 6C16 8.20914 14.2091 10 12 10C9.79086 10 8 8.20914 8 6C8 3.79086 9.79086 2 12 2ZM12 4C10.8954 4 10 4.89543 10 6C10 7.10457 10.8954 8 12 8C13.1046 8 14 7.10457 14 6C14 4.89543 13.1046 4 12 4Z"/>"#,
    };
    pub static SLIDERS: Icon = Icon {
        name: "ri-equalizer-2-line",
        view: 24.0,
        body: r#"<path fill="currentColor" d="M5 7C5 6.17157 5.67157 5.5 6.5 5.5C7.32843 5.5 8 6.17157 8 7C8 7.82843 7.32843 8.5 6.5 8.5C5.67157 8.5 5 7.82843 5 7ZM6.5 3.5C4.567 3.5 3 5.067 3 7C3 8.933 4.567 10.5 6.5 10.5C8.433 10.5 10 8.933 10 7C10 5.067 8.433 3.5 6.5 3.5ZM12 8H20V6H12V8ZM16 17C16 16.1716 16.6716 15.5 17.5 15.5C18.3284 15.5 19 16.1716 19 17C19 17.8284 18.3284 18.5 17.5 18.5C16.6716 18.5 16 17.8284 16 17ZM17.5 13.5C15.567 13.5 14 15.067 14 17C14 18.933 15.567 20.5 17.5 20.5C19.433 20.5 21 18.933 21 17C21 15.067 19.433 13.5 17.5 13.5ZM4 16V18H12V16H4Z"/>"#,
    };
    pub static CHECK: Icon = Icon {
        name: "ri-check-line",
        view: 24.0,
        body: r#"<path fill="currentColor" d="M9.9997 15.1709L19.1921 5.97852L20.6063 7.39273L9.9997 17.9993L3.63574 11.6354L5.04996 10.2212L9.9997 15.1709Z"/>"#,
    };
    pub static CROSS: Icon = Icon {
        name: "ri-close-line",
        view: 24.0,
        body: r#"<path fill="currentColor" d="M11.9997 10.5865L16.9495 5.63672L18.3637 7.05093L13.4139 12.0007L18.3637 16.9504L16.9495 18.3646L11.9997 13.4149L7.04996 18.3646L5.63574 16.9504L10.5855 12.0007L5.63574 7.05093L7.04996 5.63672L11.9997 10.5865Z"/>"#,
    };
    /// Hand-drawn: Remix Icon has no plus/minus mark.
    pub static DIFF: Icon = Icon {
        name: "domo-diff",
        view: 16.0,
        body: r#"<path d="M8 3.5V9.5M5 6.5H11M5 12.5H11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#,
    };
}

/// Handcrafted two-tone editorial SVG illustrations and archival stamps for the `WarmPaper` theme.
///
/// Every icon pairs warm mineral-pigment washes (`#...`) with ink linework in `currentColor`, so
/// Rune's SVG pipeline (`ColorAndCurrent`) adapts the ink cleanly between cotton paper and evening study.
pub mod illustrations {
    use rune::Icon;

    /// Open stitched ledger notebook, poised fountain pen, stoneware teacup, and olive sprig.
    pub static WRITING_DESK: Icon = Icon {
        name: "domo-ill-writing-desk",
        view: 160.0,
        body: concat!(
            r##"<circle cx="114" cy="48" r="28" fill="#C96442" fill-opacity="0.13"/>"##,
            r##"<path d="M22 128 V76 A44 44 0 0 1 110 76 V128 Z" fill="#C4A882" fill-opacity="0.13"/>"##,
            r##"<path d="M26 68 A58 58 0 0 1 134 62" fill="none" stroke="currentColor" stroke-width="1.1" stroke-opacity="0.32" stroke-dasharray="3 4" stroke-linecap="round"/>"##,
            r##"<path d="M36 74 Q34 54 44 34" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"##,
            r##"<path d="M36 62 C25 58 22 48 31 44 C37 49 38 56 36 62 Z" fill="#6F9474" fill-opacity="0.21" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>"##,
            r##"<path d="M38 50 C48 48 53 40 46 34 C40 38 38 44 38 50 Z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>"##,
            r##"<path d="M44 34 C41 26 45 21 51 24 C50 30 47 33 44 34 Z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>"##,
            r##"<path d="M20 84 Q43 78 66 86 V132 Q43 124 20 130 Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>"##,
            r##"<path d="M66 86 Q89 78 112 84 V130 Q89 124 66 132 Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>"##,
            r##"<path d="M16 130 Q41 127 66 135 Q91 127 116 130" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"##,
            r##"<path d="M66 92 V97 M66 104 V109 M66 116 V121" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>"##,
            r##"<path d="M28 96 Q43 93 57 96 M28 105 Q41 102 54 105 M28 114 Q39 112 49 114" fill="none" stroke="currentColor" stroke-width="1.2" stroke-opacity="0.6" stroke-linecap="round"/>"##,
            r##"<path d="M75 99 L79 103 L87 94" fill="none" stroke="#C96442" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>"##,
            r##"<path d="M92 97 Q99 96 104 97 M75 111 Q90 108 104 110 M75 120 Q87 118 98 119" fill="none" stroke="currentColor" stroke-width="1.2" stroke-opacity="0.6" stroke-linecap="round"/>"##,
            r##"<path d="M84 82 L89 69 L99 71 L97 79 Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>"##,
            r##"<line x1="84" y1="82" x2="93" y2="73" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/>"##,
            r##"<circle cx="93" cy="73" r="1.4" fill="currentColor"/>"##,
            r##"<path d="M95 69 L120 38 Q124 34 128 37 Q131 40 127 45 L101 75" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>"##,
            r##"<circle cx="81" cy="86" r="1.8" fill="#C96442"/>"##,
            r##"<path d="M120 112 H140 V121 A10 10 0 0 1 120 121 Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>"##,
            r##"<path d="M140 114 C146 114 146 122 140 122" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"##,
            r##"<line x1="116" y1="131" x2="144" y2="131" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"##,
            r##"<path d="M127 106 Q124 100 128 95 M134 105 Q137 99 133 94" fill="none" stroke="currentColor" stroke-width="1.2" stroke-opacity="0.55" stroke-linecap="round"/>"##,
            r##"<line x1="14" y1="137" x2="146" y2="137" stroke="currentColor" stroke-width="1.2" stroke-opacity="0.3" stroke-linecap="round"/>"##,
            r##"<path d="M22 30 H28 M25 27 V33" fill="none" stroke="#C96442" stroke-width="1.3" stroke-linecap="round"/>"##,
        ),
    };

    /// Stacked archival verification slips with dog-eared corner, wax check seal, and botanical sprig.
    pub static ARCHIVAL_LEDGER: Icon = Icon {
        name: "domo-ill-archival-ledger",
        view: 160.0,
        body: concat!(
            r##"<circle cx="108" cy="64" r="34" fill="#C96442" fill-opacity="0.12"/>"##,
            r##"<rect x="36" y="34" width="76" height="98" rx="6" transform="rotate(-5 74 83)" fill="#C4A882" fill-opacity="0.16"/>"##,
            r##"<circle cx="104" cy="112" r="14" fill="#6F9474" fill-opacity="0.20"/>"##,
            r##"<rect x="36" y="34" width="76" height="98" rx="5" transform="rotate(-5 74 83)" fill="none" stroke="currentColor" stroke-width="1.4" stroke-opacity="0.55"/>"##,
            r##"<path d="M46 34 A6 6 0 0 1 52 28 H106 L122 44 V122 A6 6 0 0 1 116 128 H52 A6 6 0 0 1 46 122 Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>"##,
            r##"<path d="M106 28 V44 H122" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>"##,
            r##"<line x1="58" y1="48" x2="94" y2="48" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>"##,
            r##"<line x1="58" y1="58" x2="108" y2="58" stroke="currentColor" stroke-width="1.1" stroke-opacity="0.45" stroke-linecap="round"/>"##,
            r##"<path d="M58 72 L61 75 L66 69" fill="none" stroke="#5E8C6A" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>"##,
            r##"<line x1="72" y1="72" x2="108" y2="72" stroke="currentColor" stroke-width="1.3" stroke-opacity="0.65" stroke-linecap="round"/>"##,
            r##"<path d="M58 84 L61 87 L66 81" fill="none" stroke="#5E8C6A" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>"##,
            r##"<line x1="72" y1="84" x2="102" y2="84" stroke="currentColor" stroke-width="1.3" stroke-opacity="0.65" stroke-linecap="round"/>"##,
            r##"<path d="M58 96 L61 99 L66 93" fill="none" stroke="#5E8C6A" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>"##,
            r##"<line x1="72" y1="96" x2="98" y2="96" stroke="currentColor" stroke-width="1.3" stroke-opacity="0.65" stroke-linecap="round"/>"##,
            r##"<circle cx="104" cy="112" r="10" fill="none" stroke="currentColor" stroke-width="1.5"/>"##,
            r##"<path d="M99 112 L103 116 L110 108" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>"##,
            r##"<path d="M26 116 Q22 86 30 56" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>"##,
            r##"<path d="M25 96 C16 92 15 82 23 80 C28 85 27 91 25 96 Z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>"##,
            r##"<path d="M27 78 C36 74 37 64 29 62 C25 67 25 73 27 78 Z" fill="#C96442" fill-opacity="0.16" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>"##,
            r##"<line x1="20" y1="138" x2="140" y2="138" stroke="currentColor" stroke-width="1.2" stroke-opacity="0.3" stroke-linecap="round"/>"##,
        ),
    };

    /// Three studio arches representing front-desk domo, kitchen coder, and independent verifier.
    pub static ATELIER_WORKSHOP: Icon = Icon {
        name: "domo-ill-atelier-workshop",
        view: 160.0,
        body: concat!(
            r##"<path d="M20 130 V74 A16 16 0 0 1 52 74 V130 Z" fill="#C96442" fill-opacity="0.13" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>"##,
            r##"<circle cx="36" cy="84" r="6" fill="none" stroke="currentColor" stroke-width="1.4"/>"##,
            r##"<circle cx="34" cy="84" r="1.1" fill="currentColor"/>"##,
            r##"<circle cx="38" cy="84" r="1.1" fill="currentColor"/>"##,
            r##"<path d="M28 112 H44 M31 112 A5 5 0 0 1 41 112 M36 105 V107" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>"##,
            r##"<path d="M62 130 V62 A18 18 0 0 1 98 62 V130 Z" fill="#C4A882" fill-opacity="0.16" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>"##,
            r##"<path d="M80 68 L70 104 M80 68 L90 104 M73 92 H87" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>"##,
            r##"<circle cx="80" cy="68" r="2.8" fill="none" stroke="currentColor" stroke-width="1.5"/>"##,
            r##"<path d="M108 130 V74 A16 16 0 0 1 140 74 V130 Z" fill="#5E8C6A" fill-opacity="0.13" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>"##,
            r##"<circle cx="124" cy="90" r="9" fill="none" stroke="currentColor" stroke-width="1.5"/>"##,
            r##"<path d="M120 90 L123 93 L129 86" fill="none" stroke="#5E8C6A" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>"##,
            r##"<path d="M36 52 C48 26 66 26 80 40 C94 26 112 26 124 52" fill="none" stroke="#C96442" stroke-width="1.5" stroke-dasharray="3 3" stroke-linecap="round"/>"##,
            r##"<circle cx="36" cy="52" r="2.2" fill="#C96442"/>"##,
            r##"<circle cx="80" cy="40" r="2.5" fill="currentColor"/>"##,
            r##"<circle cx="124" cy="52" r="2.2" fill="#5E8C6A"/>"##,
            r##"<line x1="14" y1="130" x2="146" y2="130" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"##,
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

    /// Archival wax-seal check stamp for verified receipt cards.
    pub static STAMP_VERIFIED: Icon = Icon {
        name: "domo-stamp-verified",
        view: 20.0,
        body: concat!(
            r##"<circle cx="10" cy="10" r="8" fill="#5E8C6A" fill-opacity="0.17"/>"##,
            r##"<circle cx="10" cy="10" r="7.5" fill="none" stroke="#5E8C6A" stroke-opacity="0.50" stroke-width="1.1"/>"##,
            r##"<path d="M6.8 10.3L9.1 12.6L13.5 7.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>"##,
        ),
    };

    /// Terracotta diamond seal stamp for approval request cards.
    pub static STAMP_APPROVAL: Icon = Icon {
        name: "domo-stamp-approval",
        view: 20.0,
        body: concat!(
            r##"<rect x="3" y="3" width="14" height="14" rx="4" fill="#C96442" fill-opacity="0.17"/>"##,
            r##"<rect x="3" y="3" width="14" height="14" rx="4" fill="none" stroke="#C96442" stroke-opacity="0.50" stroke-width="1.1"/>"##,
            r##"<path d="M10 5.5L13.2 10L10 14.5L6.8 10Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>"##,
            r##"<line x1="10" y1="5.5" x2="10" y2="9.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>"##,
            r##"<circle cx="10" cy="10.2" r="1.1" fill="currentColor"/>"##,
        ),
    };

    /// Prussian-slate oval seal stamp for interactive question cards.
    pub static STAMP_QUESTION: Icon = Icon {
        name: "domo-stamp-question",
        view: 20.0,
        body: concat!(
            r##"<circle cx="10" cy="10" r="8" fill="#6A85A0" fill-opacity="0.17"/>"##,
            r##"<circle cx="10" cy="10" r="7.5" fill="none" stroke="#6A85A0" stroke-opacity="0.50" stroke-width="1.1"/>"##,
            r##"<path d="M8.1 7.8C8.4 6.8 9.2 6.3 10.2 6.3C11.3 6.3 12.1 7 12.1 8C12.1 9.1 10.7 9.4 10.2 10.3V11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"##,
            r##"<circle cx="10.2" cy="13.2" r="1.0" fill="currentColor"/>"##,
        ),
    };

    /// Venetian-red seal stamp for rejected receipt cards.
    pub static STAMP_REJECTED: Icon = Icon {
        name: "domo-stamp-rejected",
        view: 20.0,
        body: concat!(
            r##"<circle cx="10" cy="10" r="8" fill="#C4513D" fill-opacity="0.17"/>"##,
            r##"<circle cx="10" cy="10" r="7.5" fill="none" stroke="#C4513D" stroke-opacity="0.50" stroke-width="1.1"/>"##,
            r##"<path d="M7.3 7.3L12.7 12.7M12.7 7.3L7.3 12.7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>"##,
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
        }
    }

    pub fn is_editorial(&self) -> bool {
        self.preset == ThemePreset::WarmPaper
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
                    fg: oklch(0.42, 0.13, 152.0),
                    border: oklch(0.86, 0.06, 152.0),
                    icon: oklch(0.48, 0.15, 152.0),
                },
                warning: StateColors {
                    bg: oklch(0.955, 0.035, 80.0),
                    fg: oklch(0.45, 0.12, 72.0),
                    border: oklch(0.87, 0.07, 78.0),
                    icon: oklch(0.55, 0.15, 75.0),
                },
                info: StateColors {
                    bg: oklch(0.955, 0.028, 255.0),
                    fg: oklch(0.45, 0.14, 255.0),
                    border: oklch(0.86, 0.06, 255.0),
                    icon: oklch(0.52, 0.15, 255.0),
                },
                danger: StateColors {
                    bg: oklch(0.955, 0.03, 25.0),
                    fg: oklch(0.47, 0.18, 25.0),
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
                    bg: oklch(0.960, 0.020, 152.0),
                    fg: oklch(0.39, 0.10, 152.0),
                    border: oklch(0.88, 0.04, 152.0),
                    icon: oklch(0.45, 0.115, 152.0),
                },
                warning: StateColors {
                    bg: oklch(0.962, 0.028, 84.0),
                    fg: oklch(0.43, 0.11, 72.0),
                    border: oklch(0.88, 0.055, 80.0),
                    icon: oklch(0.52, 0.13, 74.0),
                },
                info: StateColors {
                    bg: oklch(0.960, 0.018, 245.0),
                    fg: oklch(0.42, 0.10, 245.0),
                    border: oklch(0.88, 0.04, 245.0),
                    icon: oklch(0.48, 0.115, 245.0),
                },
                danger: StateColors {
                    bg: oklch(0.960, 0.022, 22.0),
                    fg: oklch(0.44, 0.145, 22.0),
                    border: oklch(0.88, 0.05, 22.0),
                    icon: oklch(0.50, 0.16, 22.0),
                },
                radius,
            }
        };
        Self::build(dark, tokens)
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
    col()
        .key(format!("column:{key}"))
        .role("group")
        .label(title.to_owned())
        .w(0.0)
        .grow(1.0)
        .min_w(0.0)
        .self_start()
        .gap(space::SM)
        .padding(space::SM)
        .radius(k.radius.lg)
        .fill(c.bg_deep)
        .border(0.5, c.border_muted)
        .child(head)
        .children(cards)
}

/// Places a card or settled footprint in Domo's left conversational lane.
pub fn left_lane(child: El) -> El {
    row().w_full().justify_start().child(child)
}

fn ticket_badge(tone: Tone, t: &Theme) -> Option<&'static rune::Icon> {
    if t.is_editorial() {
        match tone {
            Tone::Pass => Some(&illustrations::STAMP_VERIFIED),
            Tone::Attention => Some(&illustrations::STAMP_APPROVAL),
            Tone::Active => Some(&illustrations::STAMP_QUESTION),
            Tone::Danger => Some(&illustrations::STAMP_REJECTED),
            Tone::Muted => None,
        }
    } else {
        None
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
    let inner_r = (r - 0.5).max(0.0);

    let pill = status_pill(tag, tone, tone != Tone::Danger, t);
    let mut title_row = row().w_full().gap(space::SM).center_y();
    if let Some(badge) = ticket_badge(tone, t) {
        title_row = title_row.child(icon(badge, 18.0).color(c.text_base).a11y_hidden());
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
        .gap(space::XXS)
        .child(title_row);
    if !mono_sub.is_empty() {
        header = header.child(text(mono_sub.to_owned()).font(t.mono_small()).color(c.text_muted).truncate().shrink());
    }

    let body = col().w_full().px(14.0).pb(space::MD).gap(space::SM).children(body);

    let footer = col()
        .w_full()
        .px(14.0)
        .py(space::SM)
        .fill(t.card_footer_bg)
        .border_sides([0.5, 0.0, 0.0, 0.0], c.border_base)
        .border_layout()
        .corners([0.0, 0.0, inner_r, inner_r])
        .child(footer);

    let card = col()
        .role("group")
        .label(title.to_owned());
    let sized = if wide {
        card.w_full()
    } else {
        card.shrink().min_w(layout::CARD_MIN_W).max_w(layout::CARD_MAX_W)
    };
    sized
        .radius(r)
        .fill(t.card_bg)
        .border(0.5, c.border_base)
        .border_layout()
        .box_shadow(Shadow { y: 1.0, blur: 3.0, color: t.shadow_color, ..Shadow::default() })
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
                    .child(row().w_full().gap(space::SM).justify_between().center_y().child(text("domo/c57a3762 · 2349f56 · +58 −9").font(t.mono_small()).color(c.text_base).truncate().shrink()).child(text("mono 11 / 16").font(t.mono_small()).color(c.text_faint))),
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
                    .child(row().w_full().gap(space::SM).justify_between().center_y().child(text("domo/c57a3762 · 2349f56 · +58 −9").font(t.mono_small()).color(c.text_base).truncate().shrink()).child(text("mono 11 / 16").font(t.mono_small()).color(c.text_faint))),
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
                .child(status_pill("Verified", Tone::Pass, true, t))
                .child(status_pill("Waiting on you", Tone::Attention, true, t))
                .child(status_pill("Running", Tone::Active, true, t))
                .child(status_pill("Failed", Tone::Danger, false, t))
                .child(status_pill("Merged", Tone::Muted, false, t)),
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
        "Approval",
        "Clean build",
        "app · coder-2",
        t,
        [code_well(t)
            .child(text("bash").font(k.ty.small_medium).color(c.text_muted))
            .child(text("rm -rf build").font(k.ty.mono).color(c.text_base))],
        row()
            .w_full()
            .gap(space::SM)
            .justify_end()
            .child(Button::new("Deny").variant(ButtonVariant::Neutral).build(k).key("gallery-deny"))
            .child(Button::new("Allow").variant(ButtonVariant::Contrast).build(k).key("gallery-approve")),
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
        "Verified",
        "Add feature file",
        "app · domo/c57a3762 · 2349f56",
        t,
        [col()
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
            .child(check_line(true, "1 check passed · clean merge into main", "1.4 s"))],
        row()
            .w_full()
            .gap(space::SM)
            .center_y()
            .child(Button::new("Discard").variant(ButtonVariant::GhostMuted).build(k).key("gallery-discard"))
            .child(el().grow(1.0))
            .child(Button::new("Send back…").variant(ButtonVariant::Neutral).build(k).key("gallery-rework"))
            .child(Button::new("Deliver").variant(ButtonVariant::Contrast).build(k).key("gallery-merge")),
    )
    .key("gallery-receipt");

    let resolved_sample = surface_card(t)
        .key("gallery-resolved")
        .child(section_head("Resolved Ledger Footprints", "Settled cards collapse to a single quiet line in the stream.", t))
        .child(
            col()
                .w_full()
                .gap(space::XS)
                .child(row().w_full().gap(space::SM).center_y().child(icon(&icons::CHECK, 12.0).color(t.tone(Tone::Pass).icon)).child(text("Decided · Add feature file: feature.txt exists").font(k.ty.small).color(c.text_muted).truncate()))
                .child(row().w_full().gap(space::SM).center_y().child(icon(&icons::CROSS, 12.0).color(c.icon_faint)).child(text("Decided · Denied bash rm -rf build").font(k.ty.small).color(c.text_muted).truncate())),
        );

    let artwork_card = |key: &str,
                        title: &str,
                        desc: &str,
                        tiles: [(&'static rune::Icon, &str); 3],
                        label_style: TextStyle,
                        mark: &'static rune::Icon,
                        strip_label: &str,
                        badges: [&'static rune::Icon; 4]| {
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
            .child(row().w_full().gap(space::SM).children(tiles.into_iter().map(tile)))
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
                    .children(badges.into_iter().map(|b| icon(b, 20.0).color(c.text_base))),
            )
    };

    let mut left = col().grow(1.0).min_w(0.0).gap(space::MD).child(surfaces).child(typography).child(statuses).child(buttons);
    if t.is_editorial() {
        left = left.child(artwork_card(
            "gallery-illustrations",
            "Humanist SVG Illustrations & Seals",
            "Two-tone risograph washes paired with adaptive ink linework.",
            [
                (&illustrations::WRITING_DESK, "Desk"),
                (&illustrations::ARCHIVAL_LEDGER, "Ledger"),
                (&illustrations::ATELIER_WORKSHOP, "Atelier"),
            ],
            t.editorial_italic(),
            &illustrations::DOMO_CREST,
            "Crest & Stamps",
            [
                &illustrations::STAMP_VERIFIED,
                &illustrations::STAMP_APPROVAL,
                &illustrations::STAMP_QUESTION,
                &illustrations::STAMP_REJECTED,
            ],
        ));
    }

    let right = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(space::MD)
        .child(bubbles)
        .child(left_lane(sample_approval))
        .child(left_lane(sample_receipt))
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

    /// A pasted SVG body that Rune's icon subset can't parse draws nothing rather than failing.
    #[test]
    fn every_icon_draws_ink() {
        use icons::*;
        for i in [&DOMO, &PLUS, &ARROW_UP, &CHEVRON_RIGHT, &CHEVRON_DOWN, &ALERT, &CHAT, &INBOX, &TASKS, &AGENTS, &SLIDERS, &CHECK, &CROSS, &DIFF] {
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
