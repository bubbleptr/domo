//! Headless verification of Domo's design system: the living gallery renders cleanly in dark
//! and light monochrome themes, and the main fixture flow stays interactive in light mode too.

mod common;

use common::{assert_button, click, render, runtime_themed, runtime_with, settle, texts};
use domo::design::{ThemePreset, layout, space};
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
            "gallery-question",
            "gallery-resolved",
            "gallery-btn-contrast",
            "gallery-approve",
            "gallery-send",
        ] {
            assert!(rt.find(key).is_some(), "dark={dark}: missing gallery element {key}");
        }
        let shown = texts(&rt);
        for label in ["Surfaces & Monochrome Ink", "Semantic Status Tones", "Action Hierarchy", "Clean build", "Ship v2.4"] {
            assert!(shown.iter().any(|t| t.contains(label)), "dark={dark}: missing {label:?}");
        }

        let (w, h, px) = render(&mut rt);
        assert_eq!(px.len(), (w * h * 4) as usize);
        let (pixels, _) = px.as_chunks::<4>();
        assert!(pixels.iter().any(|p| *p != pixels[0]), "dark={dark}: gallery frame is blank");
    }
}

/// A themed button stands on its preset's face, yet the key still finds the button itself: its label, and whether
/// it takes focus, read as they would on rune-kit's own.
#[test]
fn faced_buttons_keep_their_key_label_and_focus() {
    for preset in [ThemePreset::Monochrome, ThemePreset::Aqua] {
        let (mut rt, _) = runtime_themed(domo::design_system, false);
        rt.update(move |s, _| s.theme = preset);
        settle(&mut rt);
        let faced = rt.find("face").is_some();
        assert_eq!(faced, preset == ThemePreset::Aqua, "{preset:?}: a face only under presets that have faces");
        assert_button(&rt, "gallery-btn-contrast", "Send", true);
        assert_button(&rt, "gallery-btn-neutral", "Cancel", true);
        // Aqua's pills are plumper: each size builds one step up (Regular 24 → 28, Small 20 → 24).
        let height = |key: &str| rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key)).unwrap().target[3];
        let step = if faced { 4.0 } else { 0.0 };
        assert_eq!(height("gallery-btn-contrast"), 24.0 + step, "{preset:?}");
        assert_eq!(height("gallery-btn-danger"), 20.0 + step, "{preset:?}");
        if faced {
            assert_button(&rt, "gallery-gel-off", "Disabled", false);
        }
    }
}

#[test]
fn fixture_cards_remain_on_screen_and_clickable_in_light_mode() {
    let (mut rt, api) = runtime_themed(Ui::load_fixture, false);
    let (w, h, px) = render(&mut rt);
    assert_eq!(px.len(), (w * h * 4) as usize);
    let (pixels, _) = px.as_chunks::<4>();
    assert!(pixels.iter().any(|p| *p != pixels[0]), "light fixture frame is blank");

    rt.state.replies.insert("call:q1".into(), rune::TextEdit::new("Yes"));
    settle(&mut rt);
    click(&mut rt, "reply:call:q1");
    api.assert_decisions(&[
        ("call:q1", serde_json::json!({ "outcome": "reply", "text": "Yes" })),
    ]);
}

#[test]
fn chat_cards_sit_in_left_conversational_lane_and_adapt_to_content() {
    let (rt, _) = runtime_themed(Ui::load_fixture, true);
    let stream = rt.presented("stream").expect("stream is drawn").0;
    let lane_left = stream[0] + space::MD;
    let lane_right = stream[0] + stream[2] - space::MD;

    let question = rt.presented(&card_key(&rt, |d| d.id == "call:q1")).expect("question card is drawn").0;
    assert!((question[0] - lane_left).abs() < 1.5, "question sits on left lane: card={question:?} stream={stream:?}");
    assert!(
        question[2] >= layout::CARD_MIN_W - 0.5 && question[2] <= layout::CARD_MAX_W + 0.5,
        "question width stays within conversational bounds: {question:?}"
    );
    assert!(lane_right - (question[0] + question[2]) >= 180.0, "question leaves clear right-hand lane: {question:?} in {stream:?}");

    let (busy_rt, _) = runtime_themed(domo::busy, true);
    let busy_stream = busy_rt.presented("stream").expect("busy stream is drawn").0;
    let long_card = busy_rt.presented(&card_key(&busy_rt, |d| d.id == "custom:deploy-long")).expect("long decision card is drawn").0;
    assert!((long_card[0] - (busy_stream[0] + space::MD)).abs() < 1.5, "long card sits on left lane: {long_card:?}");
    assert!(question[2] + 80.0 < long_card[2], "short card stays compact while long path expands: short={} long={}", question[2], long_card[2]);
    assert!(long_card[2] <= layout::CARD_MAX_W + 0.5, "long card caps at CARD_MAX_W: {long_card:?}");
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
            "gallery-question",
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
        let question_key = card_key(&chat_rt, |d| d.id == "call:q1");
        let card = chat_rt.presented(&question_key).expect("paper card is drawn").0;
        assert!((card[0] - lane_left).abs() < 1.5, "dark={dark} {question_key} sits on left lane: {card:?}");
        assert!(
            card[2] >= layout::CARD_MIN_W - 0.5 && card[2] <= layout::CARD_MAX_W + 0.5,
            "dark={dark} {question_key} width bounds: {card:?}"
        );
        let (_, _, cpx) = render(&mut chat_rt);
        let (cpixels, _) = cpx.as_chunks::<4>();
        assert!(cpixels.iter().any(|p| *p != cpixels[0]), "dark={dark}: paper chat frame is blank");

        chat_rt.state.replies.insert("call:q1".into(), rune::TextEdit::new("Yes"));
        settle(&mut chat_rt);
        click(&mut chat_rt, "reply:call:q1");
        api.assert_decisions(&[
            ("call:q1", serde_json::json!({ "outcome": "reply", "text": "Yes" })),
        ]);
    }
}

#[test]
fn paper_empty_chat_does_not_invite_a_note_while_domod_is_down() {
    for dark in [true, false] {
        let (mut rt, _) = runtime_themed(domo::paper_welcome, dark);
        rt.update(|s, _| s.conn = domo::ui::Conn::Down);
        settle(&mut rt);
        assert!(rt.find("chat-offline-editorial").is_some(), "dark={dark}: offline empty state");
        assert!(rt.find("chat-empty-editorial").is_none(), "dark={dark}: no welcome while domod is down");

        rt.update(|s, _| s.conn = domo::ui::Conn::Up);
        settle(&mut rt);
        assert!(rt.find("chat-empty-editorial").is_some(), "dark={dark}: the welcome comes back once domod is up");
        assert!(rt.find("chat-offline-editorial").is_none(), "dark={dark}");
    }
}

#[test]
fn paper_empty_chat_on_first_run_points_to_the_vault() {
    let (mut rt, _) = runtime_themed(domo::paper_welcome, false);
    rt.update(|s, _| s.settings.setup = Some("No config at /home/.domo/config.json".into()));
    settle(&mut rt);
    assert!(rt.find("chat-empty-editorial").is_none(), "no welcome before domod is set up");
    assert!(rt.find("chat-setup-editorial").is_some(), "setup empty state");
    click(&mut rt, "chat-setup-vault");
    assert_eq!(rt.state.settings_open, Some(domo::settings::Category::Vault));
}

#[test]
fn aqua_decision_buttons_stand_on_faces_and_still_settle() {
    let (mut rt, api) = runtime_with(|s| {
        domo::busy(s);
        s.reply_open = None;
        s.theme = ThemePreset::Aqua;
    });
    settle(&mut rt);
    assert!(rt.find("face").is_some(), "Aqua's chat buttons stand on faces");
    let id = "custom:deploy-long";
    let approve = format!("approve:{id}");
    assert_button(&rt, &approve, "Deploy", true);
    click(&mut rt, &approve);
    api.assert_decisions(&[(id, serde_json::json!({"outcome": "approve"}))]);
    assert_button(&rt, &approve, "Working…", false);
    assert_button(&rt, &format!("deny:{id}"), "Hold", false);
}

#[test]
fn switches_keep_role_and_label_and_slide_their_thumb_on_every_preset() {
    for preset in [ThemePreset::Monochrome, ThemePreset::Aqua] {
        let (mut rt, _) = runtime_with(Ui::load_fixture);
        rt.update(move |s, _| s.theme = preset);
        click(&mut rt, "page-settings");
        let part = |rt: &Runtime<Ui>, key: &str| {
            let els = rt.elements();
            let root = els.iter().position(|e| e.key.as_deref() == Some("summon-switch")).expect("summon-switch");
            let found = els.iter().find(|e| e.key.as_deref() == Some(key) && e.parent.is_some_and(|p| p == root || els[p].parent == Some(root)));
            found.map(|e| e.target).unwrap_or_else(|| panic!("{preset:?}: no {key} in the switch"))
        };
        let sw = rt.elements().into_iter().find(|e| e.key.as_deref() == Some("summon-switch")).unwrap();
        assert_eq!(sw.role, "switch", "{preset:?}");
        assert_eq!(sw.label.as_deref(), Some("Use a summon shortcut"), "{preset:?}");
        assert!(sw.focusable, "{preset:?}");
        let track = part(&rt, "control");
        // Aqua draws the reference's 44 × 24 gel well; other presets keep rune-kit's Mini NSSwitch.
        let expected = if preset == ThemePreset::Aqua { (44.0, 24.0) } else { (36.0, 16.0) };
        assert_eq!((track[2], track[3]), expected, "{preset:?}");
        let on = rt.state.summon.enabled;
        let before = part(&rt, "thumb")[0];
        click(&mut rt, "summon-switch");
        assert_ne!(rt.state.summon.enabled, on, "{preset:?}: the switch flips");
        let after = part(&rt, "thumb")[0];
        assert_eq!(after < before, on, "{preset:?}: the thumb slides towards the new state");
    }
}

#[test]
fn segmented_controls_keep_their_radios_and_pick_on_every_preset() {
    for preset in [ThemePreset::Monochrome, ThemePreset::Aqua] {
        let (mut rt, _) = runtime_with(Ui::load_fixture);
        rt.update(move |s, _| s.theme = preset);
        click(&mut rt, "page-settings");
        let els = rt.elements();
        let group = els.iter().find(|e| e.key.as_deref() == Some("send-key")).expect("send-key");
        assert_eq!(group.role, "radiogroup", "{preset:?}");
        assert_eq!(group.label.as_deref(), Some("Send messages with"), "{preset:?}");
        // Aqua joins the reference's 24-point gel segments; other presets keep rune-kit's 28-point control.
        assert_eq!(group.target[3], if preset == ThemePreset::Aqua { 24.0 } else { 28.0 }, "{preset:?}");
        for (i, label) in ["Return", "⌘ Return"].iter().enumerate() {
            let seg = els.iter().find(|e| e.path.ends_with(&format!("send-key/segment{i}"))).unwrap_or_else(|| panic!("{preset:?}: segment{i}"));
            assert_eq!((seg.role, seg.label.as_deref(), seg.focusable), ("radio", Some(*label), true), "{preset:?}");
        }
        let before = rt.state.send_key;
        let other = if before == domo::prefs::SendKey::Enter { 1 } else { 0 };
        click(&mut rt, &format!("send-key/segment{other}"));
        assert_ne!(rt.state.send_key, before, "{preset:?}: picking a segment reaches the handler");
    }
}

/// Cards, lanes and groups are the same elements under every preset: Aqua repaints them and changes nothing a
/// screen reader or a test reaches by key.
#[test]
fn cards_lanes_and_groups_keep_their_keys_and_roles_on_every_preset() {
    let card = |key: &str| ["column:", "task:", "board:", "inbox-", "teammate:", "role:", "schedule:"].iter().any(|p| key.starts_with(p));
    let mut seen: Vec<Vec<(String, &'static str, Option<String>)>> = Vec::new();
    for preset in [ThemePreset::Monochrome, ThemePreset::Aqua] {
        let (mut rt, api) = runtime_with(Ui::load_fixture);
        rt.update(move |s, _| s.theme = preset);
        settle(&mut rt);
        let mut found = Vec::new();
        for page in ["page-tasks", "page-inbox", "page-agents", "page-schedules"] {
            click(&mut rt, page);
            if page == "page-agents" {
                api.answer(&mut rt, Ok((200, serde_json::from_str(domo::SETTINGS_FIXTURE).unwrap())));
            }
            found.extend(
                rt.elements()
                    .into_iter()
                    .filter(|e| e.key.as_deref().is_some_and(card))
                    .map(|e| (e.key.clone().unwrap_or_default(), e.role, e.label.clone())),
            );
        }
        assert!(found.iter().any(|(k, role, _)| k.starts_with("column:") && *role == "group"), "{preset:?}: lanes");
        assert!(found.iter().any(|(k, _, _)| k.starts_with("teammate:")), "{preset:?}: teammates");
        assert!(found.iter().any(|(k, role, _)| k.starts_with("inbox-") && *role == "group"), "{preset:?}: inbox tickets");
        seen.push(found);
    }
    assert_eq!(seen[0], seen[1]);
}
