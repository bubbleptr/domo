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
fn a_live_bubble_brought_back_by_load_earlier_mounts_whole() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    let seq = next_seq(&rt);
    receive(&mut rt, ServerEvent::Feed { item: item(seq, "domo", "Arrived live, then scrolled out.") });
    settle(&mut rt);
    let key = rt.state.feed_item_key(seq);
    for n in 1..=210 {
        receive(&mut rt, ServerEvent::Feed { item: item(seq + n, "user", &format!("newer {n}")) });
    }
    settle(&mut rt);
    assert!(rt.find(&key).is_none(), "pushed out of the window");

    // Scroll to the top of the window and press Load earlier: the bubble mounts just above, in view.
    let (w, h) = domo::SIZE;
    for _ in 0..40 {
        rt.wheel(w / 2.0, h / 2.0, 4000.0);
        rt.frame(1.0 / 60.0);
    }
    settle(&mut rt);
    let (x, y) = rt.find("load-earlier").expect("Load earlier");
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    for _ in 0..3 {
        rt.frame(1.0 / 60.0);
    }
    let pose = rt.presented_pose(&key).expect("Load earlier draws it again");
    let (rect, opacity) = rt.presented(&key).unwrap();
    assert!((0.0..h).contains(&rect[1]), "in view to be seen entering");
    // Load earlier fades its whole batch in; the bubble does no more than the history beside it.
    let (_, beside) = rt.presented(&format!("item:{}", seq - 1)).expect("the item before it");
    assert!(pose.scale() > 0.999 && (opacity - beside).abs() < 1e-3, "no entrance (scale {}, opacity {opacity} vs {beside})", pose.scale());
    let els = rt.elements();
    let path = els.iter().find(|e| e.key.as_deref() == Some(key.as_str())).unwrap().path.clone();
    assert!(!els.iter().any(|e| e.path.starts_with(&path) && e.revealing), "no word reveal");
}

#[test]
fn a_streamed_reply_keeps_its_first_paragraph_when_a_second_arrives() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    let first = |rt: &Runtime<Ui>| {
        rt.elements().into_iter().find(|e| e.text.as_deref().is_some_and(|t| t.contains("第一段正文"))).expect("first paragraph")
    };
    receive(&mut rt, ServerEvent::Typing { delta: "第一段正文".into() });
    settle(&mut rt);
    let before = first(&rt);
    assert!(!before.revealing, "its words have faded in");

    receive(&mut rt, ServerEvent::Typing { delta: "\n\n第二段正文".into() });
    rt.frame(1.0 / 60.0);
    let after = first(&rt);
    assert_eq!(after.path, before.path, "the first paragraph stays the same node");
    assert!(!after.revealing, "and does not fade in again");
    assert!(rt.elements().iter().any(|e| e.text.as_deref().is_some_and(|t| t.contains("第二段正文")) && e.revealing), "only the new words reveal");

    let seq = next_seq(&rt);
    receive(&mut rt, ServerEvent::Feed { item: item(seq, "domo", "第一段正文\n\n第二段正文") });
    receive(&mut rt, ServerEvent::TypingEnd);
    rt.frame(1.0 / 60.0);
    let sent = first(&rt);
    assert_eq!(sent.path, before.path, "nor when the reply it streamed into arrives");
    assert!(!sent.revealing);
}

#[test]
fn a_landed_reply_stops_entering_when_the_next_message_arrives() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    let seq = next_seq(&rt);
    receive(&mut rt, ServerEvent::Feed { item: item(seq, "domo", "All done here.") });
    settle(&mut rt);
    let reply = reply_keys(&rt)[0].clone();
    assert!(rt.state.entering(&reply), "it arrived while Chat watched");

    click(&mut rt, "composer");
    press(&mut rt, Key::Text("thanks".into()));
    press(&mut rt, Key::Enter);
    assert!(rt.state.entering("pending-send:1"), "the new message enters");
    assert!(!rt.state.entering(&reply), "the reply above it is history now, so the send can't replay its entrance");
}

#[test]
fn a_send_leaves_the_landed_reply_above_it_still() {
    for body in ["All done here.", "All **done** here.\n\nAnd a `second` paragraph."] {
        let (mut rt, _) = runtime_with(Ui::load_fixture);
        let seq = next_seq(&rt);
        receive(&mut rt, ServerEvent::Feed { item: item(seq, "domo", body) });
        settle(&mut rt);
        let words = |rt: &Runtime<Ui>| {
            rt.elements().into_iter().filter(|e| e.text.as_deref().is_some_and(|t| t.contains("All"))).collect::<Vec<_>>()
        };
        let before = words(&rt);
        assert_eq!(before.len(), 1, "{body:?}");

        click(&mut rt, "composer");
        press(&mut rt, Key::Text("thanks".into()));
        rt.key(KeyEvent { key: Key::Enter, mods: Mods::default() });
        for _ in 0..3 {
            rt.frame(1.0 / 60.0);
            let now = words(&rt);
            assert_eq!(now.len(), 1, "the words don't mount again beside themselves ({body:?})");
            let (b, n) = (&before[0], &now[0]);
            assert_eq!(n.path, b.path, "the same text node ({body:?})");
            assert!(!n.exiting && !n.revealing && n.opacity > 0.999, "nothing fades ({body:?}: op {})", n.opacity);
        }
    }
}

#[test]
fn a_reply_that_begins_mid_entrance_lets_the_sent_bubble_finish_entering() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    click(&mut rt, "composer");
    press(&mut rt, Key::Text("quick".into()));
    rt.key(KeyEvent { key: Key::Enter, mods: Mods::default() });
    for _ in 0..3 {
        rt.frame(1.0 / 60.0);
    }
    let (_, op_before) = rt.presented("pending-send:1").unwrap();
    let sc_before = rt.presented_pose("pending-send:1").unwrap().scale();
    assert!(op_before < 0.99, "still entering");
    receive(&mut rt, ServerEvent::Typing { delta: "On it".into() });
    rt.frame(1.0 / 60.0);
    let (_, op_after) = rt.presented("pending-send:1").unwrap();
    let sc_after = rt.presented_pose("pending-send:1").unwrap().scale();
    assert!(op_after >= op_before && op_after < 0.999, "it carries on fading in ({op_before} -> {op_after})");
    assert!(sc_after >= sc_before && sc_after < 0.999, "and growing ({sc_before} -> {sc_after})");
}

#[test]
fn a_reply_still_streaming_keeps_revealing_when_the_user_sends() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    receive(&mut rt, ServerEvent::Typing { delta: "Working on ".into() });
    settle(&mut rt);
    let reply = reply_keys(&rt)[0].clone();

    click(&mut rt, "composer");
    press(&mut rt, Key::Text("also this".into()));
    press(&mut rt, Key::Enter);
    assert!(rt.state.entering(&reply), "its words still to come keep fading in");
}

#[test]
fn aqua_is_picked_in_settings_and_keeps_its_gel_on_controls_not_bubbles() {
    use domo::fx::MARK_PINSTRIPE;
    let slots = |rt: &Runtime<Ui>, mark: u32| rt.instances.iter().filter(|i| i.params[1] == KIND_EFFECT && i.border[0] as u32 == mark).count();
    let keyed = |rt: &Runtime<Ui>, key: &str| rt.elements().iter().filter(|e| e.key.as_deref() == Some(key)).count();
    // Buttons standing on a face wear a gloss too.
    let glosses = |rt: &Runtime<Ui>| keyed(rt, "gloss") - keyed(rt, "face");

    let (mut rt, _) = runtime_with(Ui::load_fixture);
    assert_eq!(glosses(&rt), 0, "Monochrome bubbles are flat");
    assert_eq!(slots(&rt, MARK_PINSTRIPE), 0);

    click(&mut rt, "page-settings");
    click(&mut rt, "theme-picker/segment3");
    assert_eq!(rt.state.theme, ThemePreset::Aqua);
    click(&mut rt, "settings-close");
    // Gel marks what can be pressed: the composer's + and send wear it, the bubbles stay calm.
    assert_eq!(glosses(&rt), 2, "only the composer's + and send wear a gloss");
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
    for theme in [ThemePreset::WarmPaper, ThemePreset::PixelGlow, ThemePreset::Aqua] {
        let h = measure(theme);
        assert!(h < mono * 1.3, "{theme:?}'s stream is {h}pt tall against Monochrome's {mono}pt");
    }
}

#[test]
fn sending_while_reading_back_brings_the_chat_down_to_the_new_bubble() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    for _ in 0..30 {
        let seq = next_seq(&rt);
        rt.update(move |s, _| s.apply(ServerEvent::Feed { item: item(seq, "domo", "A line of history to scroll past.") }));
    }
    settle(&mut rt);
    let in_view = |rt: &Runtime<Ui>, key: &str| {
        let (_, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
        let (bar, _) = rt.presented("composer-box").unwrap();
        (0.0..bar[1]).contains(&y)
    };
    for _ in 0..20 {
        rt.wheel(600.0, 300.0, 120.0);
        settle(&mut rt);
    }
    let last = rt.state.feed_item_key(rt.state.model.feed.last().unwrap().seq);
    assert!(!in_view(&rt, &last), "reading further up, the latest message is out of view");

    click(&mut rt, "composer");
    press(&mut rt, Key::Text("one more thing".into()));
    press(&mut rt, Key::Enter);
    settle(&mut rt);
    assert!(in_view(&rt, "pending-send:1"), "the chat comes down to show what was sent");
}
