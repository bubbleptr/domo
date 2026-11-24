//! The thinking line's shimmer lights the words the row shows: a label too long for the row truncates, and the lit
//! copy and its glow truncate with it instead of drawing the full label over the ellipsis.

mod common;

use common::{runtime_with, settle};
use domo::ui::Ui;

const LONG: &str = "grep -rn \"pending_sends\" /Users/someone/workspaces/agents/coder-2/repos/github.com/bubbleptr/domo/checkout/client/src/very/deep/path/to/a/module/with/many/segments";

#[test]
fn a_label_wider_than_its_row_truncates_every_shimmer_layer_alike() {
    let (mut rt, _) = runtime_with(|s: &mut Ui| {
        s.load_fixture();
        s.model.activity = Some(LONG.into());
    });
    settle(&mut rt);
    settle(&mut rt);
    let els = rt.elements();
    let width = |key: &str| {
        els.iter().find(|e| e.key.as_deref() == Some(key)).map(|e| e.rect[2]).unwrap_or_else(|| panic!("no element keyed {key}"))
    };
    let base = width("shimmer-base");
    let (natural, _) = rune::text::measure(&format!("{LONG}…"), &[], rune::TextStyle::new(13.0, 400.0), None);
    assert!(base < natural, "the label is wider than the row, so the words truncate ({base} vs {natural})");
    for key in ["shimmer-lit", "shimmer-glow-0", "shimmer-glow-1", "shimmer-glow-2"] {
        assert!((width(key) - base).abs() < 0.5, "{key} is {} wide, the shown words {base}", width(key));
    }
}
