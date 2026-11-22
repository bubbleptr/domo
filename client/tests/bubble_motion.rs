//! Bubble motion follows the theme's material: a sent bubble rises in place (no flight from the composer), domo's
//! reply opens from where the thinking matrix was and becomes its feed item without remounting, and only the
//! arrivals that move the conversation animate.

mod common;

use common::{click, press, runtime_with, settle, texts};
use domo::design::ThemePreset;
use domo::fx::MARK_MATRIX;
use domo::protocol::{FeedItem, ServerEvent};
use domo::ui::Ui;
use rune::render::KIND_EFFECT;
use rune::{Key, KeyEvent, Mods, Runtime};
use serde_json::json;

fn item(seq: u64, kind: &str, body: &str) -> FeedItem {
    serde_json::from_value(json!({ "seq": seq, "at": 0, "kind": kind, "body": body, "data": null, "origin": null, "resolved": false }))
        .unwrap()
}

fn next_seq(rt: &Runtime<Ui>) -> u64 {
    rt.state.model.feed.last().map_or(1, |i| i.seq + 1)
}

/// What the events thread does with one event from domod.
fn receive(rt: &mut Runtime<Ui>, ev: ServerEvent) {
    rt.update(move |s, tx| s.receive(ev, tx));
}

fn matrix_slots(rt: &Runtime<Ui>) -> usize {
    // An effect slot's record carries its mark (`rt.marks` is filled only under a compositor).
    rt.instances.iter().filter(|i| i.params[1] == KIND_EFFECT && i.border[0] as u32 == MARK_MATRIX).count()
}

fn reply_keys(rt: &Runtime<Ui>) -> Vec<String> {
    rt.elements().into_iter().filter_map(|e| e.key).filter(|k| k.starts_with("domo-reply:")).collect()
}

#[test]
fn a_sent_bubble_enters_in_place_and_keeps_entering_through_the_echo() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    click(&mut rt, "composer");
    press(&mut rt, Key::Text("rise in place".into()));
    rt.key(KeyEvent { key: Key::Enter, mods: Mods::default() });
    rt.frame(1.0 / 60.0);

    let pose = rt.presented_pose("pending-send:1").expect("the sent bubble mounts at once");
    let (_, opacity) = rt.presented("pending-send:1").unwrap();
    assert!(pose.scale() < 0.99, "it grows into place by its material (scale {})", pose.scale());
    assert!(opacity < 0.99, "and fades in rather than flying in whole from the composer ({opacity})");

    // A local domod echoes within a frame or two, mid-entrance.
    let seq = next_seq(&rt);
    receive(&mut rt, ServerEvent::Feed { item: item(seq, "user", "rise in place") });
    rt.frame(1.0 / 60.0);
    let (_, after) = rt.presented("pending-send:1").expect("the echo keeps the bubble's key");
    assert!(after >= opacity, "the entrance carries on rather than starting over ({opacity} -> {after})");

    settle(&mut rt);
    assert!(rt.state.pending_sends.is_empty());
    assert_eq!(rt.presented_pose("pending-send:1").unwrap().scale(), 1.0);
    assert_eq!(texts(&rt).iter().filter(|t| *t == "rise in place").count(), 1);
}

#[test]
fn coming_back_to_chat_does_not_replay_a_bubble_s_entrance() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    click(&mut rt, "composer");
    press(&mut rt, Key::Text("seen once".into()));
    press(&mut rt, Key::Enter);
    click(&mut rt, "page-inbox");

    let (x, y) = rt.find("page-chat").unwrap();
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    let pose = rt.presented_pose("pending-send:1").expect("the bubble is back");
    assert_eq!(pose.scale(), 1.0, "it comes back whole, not growing in again");
}

#[test]
fn domo_s_reply_opens_where_the_matrix_was_and_lands_as_its_feed_item_without_remounting() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    receive(&mut rt, ServerEvent::Activity { label: Some("Reading a.ts".into()) });
    settle(&mut rt);
    assert!(rt.find("activity").is_some());
    assert_eq!(matrix_slots(&rt), 1, "the thinking line shows a dot matrix");

    receive(&mut rt, ServerEvent::Typing { delta: "Retries live in the ".into() });
    rt.frame(1.0 / 60.0);
    let keys = reply_keys(&rt);
    assert_eq!(keys.len(), 1, "one reply bubble opens: {keys:?}");
    let key = keys[0].clone();
    let pose = rt.presented_pose(&key).unwrap();
    assert!(pose.scale() < 0.99, "it opens from its corner (scale {})", pose.scale());
    let (_, opacity) = rt.presented(&key).unwrap();
    assert!(opacity > 0.0);

    receive(&mut rt, ServerEvent::Typing { delta: "queue module.".into() });
    settle(&mut rt);
    assert!(rt.find("activity").is_none(), "the matrix gives way to the words");
    assert_eq!(matrix_slots(&rt), 0);
    assert_eq!(rt.presented(&key).unwrap().1, 1.0, "the reply is at full strength, not a dimmed draft");

    // domod sends the reply, then ends the typing.
    let seq = next_seq(&rt);
    receive(&mut rt, ServerEvent::Feed { item: item(seq, "domo", "Retries live in the queue module.") });
    receive(&mut rt, ServerEvent::TypingEnd);
    rt.frame(1.0 / 60.0);
    assert_eq!(reply_keys(&rt), [key.as_str()], "the feed item takes over the streaming bubble's element");
    assert_eq!(rt.presented(&key).unwrap().1, 1.0, "nothing enters again");
    assert!(rt.elements().iter().all(|e| !e.exiting || e.text.as_deref() != Some("Retries live in the queue module.")));

    settle(&mut rt);
    assert_eq!(texts(&rt).iter().filter(|t| *t == "Retries live in the queue module.").count(), 1);
}

#[test]
fn a_reply_that_arrives_whole_still_opens_and_reveals_its_words() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    let seq = next_seq(&rt);
    receive(&mut rt, ServerEvent::Feed { item: item(seq, "domo", "All done here.") });
    rt.frame(1.0 / 60.0);
    let keys = reply_keys(&rt);
    assert_eq!(keys.len(), 1, "{keys:?}");
    assert!(rt.presented_pose(&keys[0]).unwrap().scale() < 0.99);
    assert!(rt.elements().iter().any(|e| e.revealing), "its words come in one after another");
    settle(&mut rt);
    assert_eq!(rt.presented_pose(&keys[0]).unwrap().scale(), 1.0);
}

#[test]
fn the_thinking_matrix_draws_under_every_theme_and_leaves_with_the_line() {
    for preset in [ThemePreset::Monochrome, ThemePreset::WarmPaper, ThemePreset::PixelGlow] {
        let (mut rt, _) = runtime_with(Ui::load_fixture);
        rt.update(move |s, _| s.theme = preset);
        settle(&mut rt);
        assert_eq!(matrix_slots(&rt), 0, "{preset:?}: nothing thinks before domo does");

        receive(&mut rt, ServerEvent::Activity { label: Some("Searching app".into()) });
        settle(&mut rt);
        assert_eq!(matrix_slots(&rt), 1, "{preset:?}");
        assert!(texts(&rt).iter().any(|t| t == "Searching app…"), "{preset:?}: the label stays beside it");

        receive(&mut rt, ServerEvent::Activity { label: None });
        settle(&mut rt);
        assert_eq!(matrix_slots(&rt), 0, "{preset:?}");
        assert!(rt.find("activity").is_none());
    }
}

#[test]
fn only_arrivals_that_move_the_conversation_ask_for_motion() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    let s = &mut rt.state;
    let seq = s.model.feed.last().unwrap().seq + 1;

    assert!(s.animates(&ServerEvent::Activity { label: Some("Reading".into()) }), "domo starts to look");
    s.apply(ServerEvent::Activity { label: Some("Reading".into()) });
    assert!(!s.animates(&ServerEvent::Activity { label: Some("Searching".into()) }), "a new label in place");

    assert!(s.animates(&ServerEvent::Typing { delta: "It".into() }), "the reply starts");
    s.apply(ServerEvent::Typing { delta: "It".into() });
    assert!(!s.animates(&ServerEvent::Typing { delta: " is".into() }), "more words in an open bubble");
    assert!(!s.animates(&ServerEvent::Feed { item: item(seq, "domo", "It is") }), "the reply lands in its own bubble");
    s.apply(ServerEvent::Feed { item: item(seq, "domo", "It is") });
    s.apply(ServerEvent::TypingEnd);

    assert!(s.animates(&ServerEvent::Feed { item: item(seq + 1, "domo", "Also") }), "a reply that arrives whole");
    assert!(s.animates(&ServerEvent::Feed { item: item(seq + 1, "user", "From my phone") }), "a message sent elsewhere");
    assert!(!s.animates(&ServerEvent::Feed { item: item(seq, "domo", "It is") }), "a replayed item");
    assert!(!s.animates(&ServerEvent::Feed { item: item(seq + 1, "notice", "Restarted") }));
    assert!(!s.animates(&ServerEvent::Tasks { tasks: vec![] }));
    assert!(!s.animates(&ServerEvent::TypingEnd));
}

#[test]
fn the_echo_of_a_sent_message_does_not_ask_for_motion() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    click(&mut rt, "composer");
    press(&mut rt, Key::Text("mine".into()));
    press(&mut rt, Key::Enter);
    let seq = next_seq(&rt);
    assert!(!rt.state.animates(&ServerEvent::Feed { item: item(seq, "user", "mine") }), "the bubble is already there");
}

fn back_to_chat(rt: &mut Runtime<Ui>) {
    let (x, y) = rt.find("page-chat").unwrap();
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
}

#[test]
fn coming_back_to_chat_shows_a_reply_s_words_whole() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    let seq = next_seq(&rt);
    receive(&mut rt, ServerEvent::Feed { item: item(seq, "domo", "Every word was read once.") });
    settle(&mut rt);
    click(&mut rt, "page-inbox");
    back_to_chat(&mut rt);
    assert!(rt.elements().iter().all(|e| !e.revealing), "the words don't type themselves in again");
}

#[test]
fn messages_that_arrive_while_chat_is_away_are_there_whole_on_return() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    click(&mut rt, "page-inbox");
    let seq = next_seq(&rt);
    receive(&mut rt, ServerEvent::Feed { item: item(seq, "user", "From my phone") });
    receive(&mut rt, ServerEvent::Feed { item: item(seq + 1, "domo", "Got it.") });
    settle(&mut rt);
    back_to_chat(&mut rt);
    for s in [seq, seq + 1] {
        let key = rt.state.feed_item_key(s);
        assert_eq!(rt.presented_pose(&key).expect("drawn").scale(), 1.0, "{key}");
    }
    assert!(rt.elements().iter().all(|e| !e.revealing));
}

#[test]
fn an_acknowledged_message_shows_domo_thinking_until_its_reply_begins() {
    let (mut rt, api) = runtime_with(Ui::load_fixture);
    click(&mut rt, "composer");
    press(&mut rt, Key::Text("plain question".into()));
    press(&mut rt, Key::Enter);
    assert!(rt.find("activity").is_none(), "not before domod has it");

    api.answer_post(&mut rt, Ok((200, json!({}))));
    assert_eq!(matrix_slots(&rt), 1, "domod took it: domo thinks");
    assert!(texts(&rt).iter().any(|t| t == "Thinking…"));

    receive(&mut rt, ServerEvent::Typing { delta: "Here".into() });
    settle(&mut rt);
    assert!(rt.find("activity").is_none(), "its words take over");
}

#[test]
fn a_wait_for_a_reply_ends_on_a_snapshot_or_its_deadline() {
    let send = |rt: &mut Runtime<Ui>, api: &common::Recorder| {
        click(rt, "composer");
        press(rt, Key::Text("anyone there".into()));
        press(rt, Key::Enter);
        api.answer_post(rt, Ok((200, json!({}))));
        assert!(rt.find("activity").is_some());
    };
    let (mut rt, api) = runtime_with(Ui::load_fixture);
    send(&mut rt, &api);
    rt.update(|s, _| s.load(serde_json::from_value(json!({ "feed": [], "tasks": [], "typing": "" })).unwrap()));
    settle(&mut rt);
    assert!(rt.find("activity").is_none(), "a reconnect's snapshot says what domo is doing");

    let (mut rt, api) = runtime_with(Ui::load_fixture);
    send(&mut rt, &api);
    rt.update(|s, _| {
        s.poll_thinking_at(f64::MAX);
    });
    settle(&mut rt);
    assert!(rt.find("activity").is_none(), "a turn domo never answers stops thinking");

    let (mut rt, api) = runtime_with(Ui::load_fixture);
    send(&mut rt, &api);
    receive(&mut rt, ServerEvent::Activity { label: Some("Reading a.ts".into()) });
    receive(&mut rt, ServerEvent::Activity { label: None });
    settle(&mut rt);
    assert!(rt.find("activity").is_none(), "a run that ended in silence");
}

#[test]
fn aqua_is_picked_in_settings_and_paints_glossy_bubbles_over_pinstripes() {
    use domo::fx::MARK_PINSTRIPE;
    let slots = |rt: &Runtime<Ui>, mark: u32| rt.instances.iter().filter(|i| i.params[1] == KIND_EFFECT && i.border[0] as u32 == mark).count();
    let glosses = |rt: &Runtime<Ui>| rt.elements().iter().filter(|e| e.key.as_deref() == Some("gloss")).count();

    let (mut rt, _) = runtime_with(Ui::load_fixture);
    assert_eq!(glosses(&rt), 0, "Monochrome bubbles are flat");
    assert_eq!(slots(&rt, MARK_PINSTRIPE), 0);

    click(&mut rt, "page-settings");
    click(&mut rt, "theme-picker/segment3");
    assert_eq!(rt.state.theme, ThemePreset::Aqua);
    click(&mut rt, "settings-close");
    let bubbles = rt.state.model.feed.iter().filter(|i| matches!(i.kind, domo::protocol::FeedKind::User | domo::protocol::FeedKind::Domo) && i.decision().is_none()).count();
    assert!(bubbles > 0);
    assert_eq!(glosses(&rt), bubbles, "every bubble wears a gloss");
    assert_eq!(slots(&rt, MARK_PINSTRIPE), 1, "the chat sits on pinstripes");

    click(&mut rt, "page-settings");
    click(&mut rt, "theme-picker/segment0");
    click(&mut rt, "settings-close");
    assert_eq!(glosses(&rt), 0);
    assert_eq!(slots(&rt, MARK_PINSTRIPE), 0);
}

#[test]
fn every_preset_lays_out_inline_code_and_cjk_as_tall_as_monochrome_does() {
    // Lucida Grande (Aqua's face) once stretched any line with inline code tens of thousands of points tall: rune
    // fits the chip's padding spaces into the line box, and with that face the fit collapsed.
    let stream_h = |rt: &Runtime<Ui>| rt.elements().into_iter().find(|e| e.key.as_deref() == Some("stream")).expect("stream").rect[3];
    let measure = |theme: ThemePreset| {
        let (mut rt, _) = runtime_with(domo::busy);
        rt.update(move |s, _| s.theme = theme);
        let seq = next_seq(&rt);
        receive(&mut rt, ServerEvent::Feed { item: item(seq, "user", "失败的任务会自动重试吗？") });
        receive(&mut rt, ServerEvent::Feed { item: item(seq + 1, "domo", "会，逻辑在 `tasks.ts`：**三次**后停。") });
        settle(&mut rt);
        stream_h(&rt)
    };
    let mono = measure(ThemePreset::Monochrome);
    for theme in [ThemePreset::WarmPaper, ThemePreset::PixelGlow, ThemePreset::Aqua, ThemePreset::Pixel] {
        let h = measure(theme);
        assert!(h < mono * 1.3, "{theme:?}'s stream is {h}pt tall against Monochrome's {mono}pt");
    }
}

#[test]
fn pixel_is_picked_in_settings_and_draws_each_bubble_from_grid_cells() {
    use domo::fx::{MARK_PIXEL_BUBBLE, MARK_PIXEL_GRID};
    let slots = |rt: &Runtime<Ui>, mark: u32| rt.instances.iter().filter(|i| i.params[1] == KIND_EFFECT && i.border[0] as u32 == mark).count();

    let (mut rt, _) = runtime_with(Ui::load_fixture);
    assert_eq!(slots(&rt, MARK_PIXEL_BUBBLE), 0);
    click(&mut rt, "page-settings");
    click(&mut rt, "theme-picker/segment4");
    assert_eq!(rt.state.theme, ThemePreset::Pixel);
    click(&mut rt, "settings-close");
    let bubbles = rt.state.model.feed.iter().filter(|i| matches!(i.kind, domo::protocol::FeedKind::User | domo::protocol::FeedKind::Domo) && i.decision().is_none()).count();
    assert_eq!(slots(&rt, MARK_PIXEL_BUBBLE), bubbles, "one cell slot per bubble");
    assert_eq!(slots(&rt, MARK_PIXEL_GRID), 1, "the chat sits on the navy grid");

    click(&mut rt, "page-settings");
    click(&mut rt, "theme-picker/segment3");
    click(&mut rt, "settings-close");
    assert_eq!(slots(&rt, MARK_PIXEL_BUBBLE), 0, "Aqua bubbles paint themselves");
    assert_eq!(slots(&rt, MARK_PIXEL_GRID), 0);
}

/// Each Pixel bubble on screen is a compositor slot; one scrolled out of view must not be drawn, or a long history
/// would run past the compositor's slot budget.
#[test]
fn pixel_bubbles_out_of_view_draw_no_slot() {
    let (rt, _) = runtime_with(|s| {
        let feed: Vec<_> = (1..=150u64)
            .map(|seq| json!({ "seq": seq, "at": 0, "kind": if seq % 2 == 0 { "domo" } else { "user" }, "body": format!("message {seq}"), "data": null, "origin": null, "resolved": false }))
            .collect();
        s.load(serde_json::from_value(json!({ "feed": feed, "tasks": [], "typing": "" })).unwrap());
        s.conn = domo::ui::Conn::Up;
        s.theme = ThemePreset::Pixel;
    });
    let drawn = rt.instances.iter().filter(|i| i.params[1] == KIND_EFFECT && i.border[0] as u32 == domo::fx::MARK_PIXEL_BUBBLE).count();
    assert!(drawn > 0 && drawn < 60, "only the bubbles in view: {drawn}");
}

#[test]
fn pixel_squares_the_composer_its_buttons_and_the_header_capsule() {
    let radius = |rt: &Runtime<Ui>, key: &str| rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key)).unwrap_or_else(|| panic!("{key}")).radius;
    let controls = ["composer-box", "attach", "send", "chat-capsule"];
    let (mono, _) = runtime_with(Ui::load_fixture);
    assert!(controls.iter().all(|k| radius(&mono, k) > 0.0), "other presets keep their pills");
    let (pixel, _) = runtime_with(|s| {
        s.load_fixture();
        s.theme = ThemePreset::Pixel;
    });
    for key in controls {
        assert_eq!(radius(&pixel, key), 0.0, "{key} is square under Pixel");
    }
}
