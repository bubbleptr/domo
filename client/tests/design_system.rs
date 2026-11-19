//! Headless verification of Domo's design system: the living gallery renders cleanly in dark
//! and light monochrome themes, and the main fixture flow stays interactive in light mode too.

mod common;

use common::{click, render, runtime_themed, texts};
use domo::ui::Ui;

#[test]
fn design_system_gallery_renders_all_showcase_sections_in_dark_and_light() {
    for dark in [true, false] {
        let (mut rt, _) = runtime_themed(domo::design_system, dark);
        for key in [
            "design-system",
            "gallery-surfaces",
            "gallery-type",
            "gallery-tones",
            "gallery-buttons",
            "gallery-bubbles",
            "gallery-approval",
            "gallery-receipt",
            "gallery-resolved",
            "gallery-btn-contrast",
            "gallery-approve",
            "gallery-merge",
        ] {
            assert!(rt.find(key).is_some(), "dark={dark}: missing gallery element {key}");
        }
        let shown = texts(&rt);
        for label in ["Surfaces & Monochrome Ink", "Semantic Status Tones", "Action Hierarchy", "Clean build", "Add feature file"] {
            assert!(shown.iter().any(|t| t.contains(label)), "dark={dark}: missing {label:?}");
        }

        let (w, h, px) = render(&mut rt);
        assert_eq!(px.len(), (w * h * 4) as usize);
        let (pixels, _) = px.as_chunks::<4>();
        assert!(pixels.iter().any(|p| *p != pixels[0]), "dark={dark}: gallery frame is blank");
    }
}

#[test]
fn fixture_cards_remain_on_screen_and_clickable_in_light_mode() {
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    let (w, h, px) = render(&mut rt);
    assert_eq!(px.len(), (w * h * 4) as usize);
    let (pixels, _) = px.as_chunks::<4>();
    assert!(pixels.iter().any(|p| *p != pixels[0]), "light fixture frame is blank");

    click(&mut rt, "approve:b1");
    click(&mut rt, "merge:task:c57a3762");
    assert_eq!(
        api.wire(),
        [
            ("/answer".to_owned(), serde_json::json!({ "callId": "b1", "verdict": "approve" })),
            ("/tasks/task:c57a3762/act".to_owned(), serde_json::json!({ "action": "merge" })),
        ]
    );
}
