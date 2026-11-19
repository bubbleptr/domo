//! Headless verification of Domo's design system: the living gallery renders cleanly in dark
//! and light monochrome themes, and the main fixture flow stays interactive in light mode too.

mod common;

use common::{click, render, runtime_themed, texts};
use domo::design::{layout, space};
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

#[test]
fn chat_cards_sit_in_left_conversational_lane_and_adapt_to_content() {
    let (rt, _) = runtime_themed(Ui::load_fixture, true);
    let stream = rt.presented("stream").expect("stream is drawn").0;
    let lane_left = stream[0] + space::MD;
    let lane_right = stream[0] + stream[2] - space::MD;

    let receipt = rt.presented("card:2").expect("receipt card is drawn").0;
    let approval = rt.presented("card:4").expect("short approval card is drawn").0;

    for (name, card) in [("receipt", receipt), ("short approval", approval)] {
        assert!((card[0] - lane_left).abs() < 1.5, "{name} sits on left lane: card={card:?} stream={stream:?}");
        assert!(
            card[2] >= layout::CARD_MIN_W - 0.5 && card[2] <= layout::CARD_MAX_W + 0.5,
            "{name} width stays within conversational bounds: {card:?}"
        );
        assert!(lane_right - (card[0] + card[2]) >= 180.0, "{name} leaves clear right-hand lane: {card:?} in {stream:?}");
    }

    let (busy_rt, _) = runtime_themed(domo::busy, true);
    let busy_stream = busy_rt.presented("stream").expect("busy stream is drawn").0;
    let long_approval = busy_rt.presented("card:7").expect("long approval card is drawn").0;
    assert!((long_approval[0] - (busy_stream[0] + space::MD)).abs() < 1.5, "long approval sits on left lane: {long_approval:?}");
    assert!(approval[2] + 80.0 < long_approval[2], "short command stays compact while long path expands: short={} long={}", approval[2], long_approval[2]);
    assert!(long_approval[2] <= layout::CARD_MAX_W + 0.5, "long approval caps at CARD_MAX_W: {long_approval:?}");
}
