//! The composer's two layouts: one line sits between + and send; past one line the text takes the bar's whole width
//! above a row holding + and send, and the bar springs between the two.

mod common;

use common::{press, runtime_with, settle};
use domo::ui::Ui;
use rune::{Key, KeyEvent, Mods, Runtime};

fn rect(rt: &Runtime<Ui>, key: &str) -> [f32; 4] {
    rt.presented(key).unwrap_or_else(|| panic!("no element keyed {key}")).0
}

fn focus(rt: &mut Runtime<Ui>) {
    let (x, y) = rt.find("composer").expect("the composer");
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(rt);
}

/// Whether the text sits above the buttons, spanning the bar, rather than between them.
fn expanded(rt: &Runtime<Ui>) -> bool {
    let (field, attach, send) = (rect(rt, "composer"), rect(rt, "attach"), rect(rt, "send"));
    let above = field[1] + field[3] <= attach[1] + 0.5;
    let between = field[0] >= attach[0] + attach[2] && field[0] + field[2] <= send[0];
    assert!(above != between, "the text is either above the buttons or between them: {field:?} {attach:?} {send:?}");
    above
}

/// Types words one at a time until the composer expands; returns how many it took.
fn type_until_expanded(rt: &mut Runtime<Ui>) -> usize {
    for n in 1..=200 {
        press(rt, Key::Text("word ".into()));
        if expanded(rt) {
            return n;
        }
    }
    panic!("200 words never expanded the composer");
}

#[test]
fn one_line_sits_between_the_buttons() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    focus(&mut rt);
    press(&mut rt, Key::Text("short note".into()));
    assert!(!expanded(&rt));
}

#[test]
fn text_past_one_line_moves_above_the_buttons_and_spans_the_bar() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    focus(&mut rt);
    let narrow = rect(&rt, "composer")[2];
    type_until_expanded(&mut rt);
    let (field, bar, attach, send) = (rect(&rt, "composer"), rect(&rt, "composer-box"), rect(&rt, "attach"), rect(&rt, "send"));
    assert!(field[2] > narrow + 60.0, "the text takes the room the buttons left: {narrow} → {}", field[2]);
    // Inset a few points from the buttons' outer edges, as the text sits in from the bar's rounded corners.
    assert!(field[0] <= attach[0] + 6.0 && field[0] + field[2] >= send[0] + send[2] - 6.0, "it spans the bar: {field:?} {attach:?} {send:?}");
    assert!(attach[1] + attach[3] > bar[1] + bar[3] - 16.0 && attach[0] > bar[0] + 4.0 && send[0] + send[2] < bar[0] + bar[2] - 4.0 && (attach[1] - send[1]).abs() < 0.5, "+ and send share the bottom row");
}

#[test]
fn a_shift_enter_line_break_expands_it_too() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    focus(&mut rt);
    press(&mut rt, Key::Text("a".into()));
    rt.key(KeyEvent { key: Key::Enter, mods: Mods { shift: true, ..Mods::default() } });
    settle(&mut rt);
    assert!(expanded(&rt));
}

/// Text that wraps between the buttons but fits the whole width must not flip back once it has room.
#[test]
fn text_that_fits_the_wide_layout_stays_expanded() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    focus(&mut rt);
    type_until_expanded(&mut rt);
    let at = rect(&rt, "composer-box");
    for _ in 0..90 {
        rt.frame(1.0 / 60.0);
        assert!(expanded(&rt), "it stays expanded");
    }
    assert_eq!(rect(&rt, "composer-box"), at);
}

#[test]
fn deleting_back_to_one_line_collapses_it() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    focus(&mut rt);
    let words = type_until_expanded(&mut rt);
    for _ in 0..(words * 5) {
        rt.key(KeyEvent { key: Key::Backspace, mods: Mods::default() });
    }
    settle(&mut rt);
    assert_eq!(rt.state.composer.text, "");
    assert!(!expanded(&rt));
}

#[test]
fn the_bar_springs_open_rather_than_jumping() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    focus(&mut rt);
    let words = type_until_expanded(&mut rt);
    let open = rect(&rt, "composer-box")[3];
    // Back to the text just before the last word expanded it, then that word again.
    for _ in 0..5 {
        rt.key(KeyEvent { key: Key::Backspace, mods: Mods::default() });
    }
    settle(&mut rt);
    let closed = rect(&rt, "composer-box")[3];
    assert!(open > closed + 20.0, "expanded is taller: {closed} → {open}");
    assert!(words > 1);
    rt.key(KeyEvent { key: Key::Text("word ".into()), mods: Mods::default() });
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    let mid = rect(&rt, "composer-box")[3];
    assert!(mid > closed + 1.0 && mid < open - 1.0, "two frames in, the bar is on its way: {closed} < {mid} < {open}");
}
