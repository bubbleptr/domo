//! Headless verification of Domo's design system: the living gallery renders cleanly in dark
//! and light monochrome themes, and the main fixture flow stays interactive in light mode too.

mod common;

use common::{click, render, runtime_themed, texts};
use domo::design::{layout, space};
use domo::protocol::DecisionCard;
use domo::ui::Ui;
use rune::Runtime;

fn card_seq(rt: &Runtime<Ui>, pred: impl Fn(&DecisionCard) -> bool) -> u64 {
    rt.state
        .model
        .feed
        .iter()
        .find(|i| i.decision().is_some_and(|d| pred(&d)))
        .expect("matching decision card in feed")
        .seq
}

fn card_key(rt: &Runtime<Ui>, pred: impl Fn(&DecisionCard) -> bool) -> String {
    format!("card:{}", card_seq(rt, pred))
}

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

    click(&mut rt, "approve:call:b1");
    let call_seq = card_seq(&rt, |d| d.id == "call:b1");
    common::resolve(&mut rt, call_seq);
    click(&mut rt, "approve:receipt:task:c57a3762:2349f56f2595");
    api.assert_decisions(&[
        ("call:b1", serde_json::json!({ "outcome": "approve" })),
        ("receipt:task:c57a3762:2349f56f2595", serde_json::json!({ "outcome": "approve" })),
    ]);
}

#[test]
fn chat_cards_sit_in_left_conversational_lane_and_adapt_to_content() {
    let (rt, _) = runtime_themed(Ui::load_fixture, true);
    let stream = rt.presented("stream").expect("stream is drawn").0;
    let lane_left = stream[0] + space::MD;
    let lane_right = stream[0] + stream[2] - space::MD;

    let receipt = rt.presented(&card_key(&rt, |d| d.kind == "receipt")).expect("receipt card is drawn").0;
    let approval = rt.presented(&card_key(&rt, |d| d.id == "call:b1")).expect("short approval card is drawn").0;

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

#[test]
fn warm_paper_gallery_welcome_and_fixture_render_and_stay_interactive() {
    for dark in [true, false] {
        let (mut gallery_rt, _) = runtime_themed(domo::paper_gallery, dark);
        for key in [
            "design-system",
            "gallery-editorial-masthead",
            "gallery-surfaces",
            "gallery-type",
            "gallery-tones",
            "gallery-buttons",
            "gallery-illustrations",
            "gallery-bubbles",
            "gallery-approval",
            "gallery-receipt",
            "gallery-resolved",
        ] {
            assert!(gallery_rt.find(key).is_some(), "dark={dark}: missing paper gallery element {key}");
        }
        let (w, h, px) = render(&mut gallery_rt);
        assert_eq!(px.len(), (w * h * 4) as usize);
        let (pixels, _) = px.as_chunks::<4>();
        assert!(pixels.iter().any(|p| *p != pixels[0]), "dark={dark}: paper gallery frame is blank");

        let (mut welcome_rt, _) = runtime_themed(domo::paper_welcome, dark);
        assert!(welcome_rt.find("chat-empty-editorial").is_some(), "dark={dark}: missing editorial welcome");
        let (_, _, wpx) = render(&mut welcome_rt);
        let (wpixels, _) = wpx.as_chunks::<4>();
        assert!(wpixels.iter().any(|p| *p != wpixels[0]), "dark={dark}: paper welcome frame is blank");

        let (mut chat_rt, api) = runtime_themed(domo::paper_chat, dark);
        let stream = chat_rt.presented("stream").expect("paper stream is drawn").0;
        let lane_left = stream[0] + space::MD;
        let receipt_key = card_key(&chat_rt, |d| d.kind == "receipt");
        let approval_key = card_key(&chat_rt, |d| d.id == "call:b1");
        for card_key in [&receipt_key, &approval_key] {
            let card = chat_rt.presented(card_key).expect("paper card is drawn").0;
            assert!((card[0] - lane_left).abs() < 1.5, "dark={dark} {card_key} sits on left lane: {card:?}");
            assert!(
                card[2] >= layout::CARD_MIN_W - 0.5 && card[2] <= layout::CARD_MAX_W + 0.5,
                "dark={dark} {card_key} width bounds: {card:?}"
            );
        }
        let (_, _, cpx) = render(&mut chat_rt);
        let (cpixels, _) = cpx.as_chunks::<4>();
        assert!(cpixels.iter().any(|p| *p != cpixels[0]), "dark={dark}: paper chat frame is blank");

        click(&mut chat_rt, "approve:call:b1");
        let call_seq = card_seq(&chat_rt, |d| d.id == "call:b1");
        common::resolve(&mut chat_rt, call_seq);
        click(&mut chat_rt, "approve:receipt:task:c57a3762:2349f56f2595");
        api.assert_decisions(&[
            ("call:b1", serde_json::json!({ "outcome": "approve" })),
            ("receipt:task:c57a3762:2349f56f2595", serde_json::json!({ "outcome": "approve" })),
        ]);
    }
}
