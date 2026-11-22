//! Headless integration tests for Part 1 (shared-element motion, optimistic send launch,
//! screenshot lightbox) and Part 2 (`ThemePreset::PixelGlow` GPU effect slots & theme picker).

mod common;

use common::{click, press, runtime_with, settle, texts};
use domo::design::ThemePreset;
use domo::protocol::{FeedKind, ServerEvent};
use domo::ui::Ui;
use rune::render::KIND_EFFECT;
use rune::{Key, KeyEvent, Mods};
use serde_json::json;

#[test]
fn pixel_glow_theme_selectable_in_settings_and_mounts_effect_slots_only_for_pixel_glow() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    assert_eq!(rt.state.theme, ThemePreset::Monochrome);
    assert_eq!(
        rt.instances.iter().filter(|i| i.params[1] == KIND_EFFECT).count(),
        0,
        "Monochrome emits no GPU effect slots"
    );

    click(&mut rt, "page-settings");
    assert!(rt.find("theme-picker/segment2").is_some(), "Pixel Glow segment exists in Settings");
    click(&mut rt, "theme-picker/segment2");
    assert_eq!(rt.state.theme, ThemePreset::PixelGlow);

    click(&mut rt, "settings-close");
    let effect_count = rt.instances.iter().filter(|i| i.params[1] == KIND_EFFECT).count();
    assert!(effect_count >= 3, "Pixel Glow mounts sidebar, ambient, composer, and card effect slots (got {effect_count})");

    // Switching to Agents still keeps the sidebar flowing gradient slot mounted under Pixel Glow.
    click(&mut rt, "page-agents");
    assert!(
        rt.instances.iter().any(|i| i.params[1] == KIND_EFFECT),
        "Pixel Glow sidebar effect slot remains mounted on other pages"
    );
    click(&mut rt, "page-chat");

    // Switching back to Monochrome removes all effect slots.
    click(&mut rt, "page-settings");
    click(&mut rt, "theme-picker/segment0");
    assert_eq!(rt.state.theme, ThemePreset::Monochrome);
    click(&mut rt, "settings-close");
    assert_eq!(
        rt.instances.iter().filter(|i| i.params[1] == KIND_EFFECT).count(),
        0,
        "switching back to Monochrome drops all effect slots"
    );
}

#[test]
fn sending_a_message_mounts_optimistic_bubble_and_reconciles_on_server_feed() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    let initial_count = texts(&rt).iter().filter(|t| *t == "launch me smoothly").count();
    assert_eq!(initial_count, 0);

    click(&mut rt, "composer");
    press(&mut rt, Key::Text("launch me smoothly".into()));
    press(&mut rt, Key::Enter);

    assert!(rt.find("pending-send:1").is_some(), "optimistic bubble mounts immediately on send");
    assert_eq!(
        texts(&rt).iter().filter(|t| *t == "launch me smoothly").count(),
        1,
        "message renders once before server echo"
    );

    // Server broadcasts the persisted user FeedItem.
    let next_seq = rt.state.model.feed.last().map_or(1, |i| i.seq + 1);
    rt.update(|s, _| {
        s.apply(ServerEvent::Feed {
            item: serde_json::from_value(json!({
                "seq": next_seq,
                "at": 0,
                "kind": "user",
                "body": "launch me smoothly",
                "data": null,
                "origin": null,
                "resolved": false
            }))
            .unwrap(),
        });
    });
    settle(&mut rt);

    assert!(rt.state.pending_sends.is_empty(), "optimistic bubble reconciles away once server echoes it");
    assert_eq!(rt.state.model.feed.last().unwrap().seq, next_seq, "server feed item is stored in model");
    assert!(rt.find("pending-send:1").is_some(), "reconciled item retains launch key so flight is uninterrupted");
    assert_eq!(
        texts(&rt).iter().filter(|t| *t == "launch me smoothly").count(),
        1,
        "no duplicate message after server reconciliation"
    );
}

#[test]
fn clicking_screenshot_opens_lightbox_by_default_and_offers_open_in_finder() {
    let (mut rt, api) = runtime_with(domo::with_artifacts);
    let msg_seq = rt.state.model.feed.iter().find(|i| i.kind == FeedKind::Domo).unwrap().seq;
    let shot_key = format!("artifact:msg:{msg_seq}:0");
    let preview_key = format!("preview:msg:{msg_seq}:0");

    assert!(rt.find(&preview_key).is_none(), "redundant preview button is removed once screenshots open lightbox by default");
    click(&mut rt, &shot_key);
    assert!(rt.find("lightbox-backdrop").is_some(), "lightbox backdrop opens on screenshot click");
    assert!(rt.find("lightbox-open").is_some(), "lightbox Finder button opens");
    assert!(rt.find("lightbox-close").is_some(), "lightbox close button opens");
    assert!(api.opened.lock().unwrap().is_empty(), "opening lightbox does not shell out to Finder");

    // Pressing Escape closes the lightbox cleanly.
    rt.key(KeyEvent { key: Key::Escape, mods: Mods::default() });
    settle(&mut rt);
    assert!(rt.find("lightbox-backdrop").is_none(), "Escape closes lightbox");

    // Re-open, trigger Open in Finder explicitly, then close via close button.
    click(&mut rt, &shot_key);
    assert!(rt.find("lightbox-backdrop").is_some());
    click(&mut rt, "lightbox-open");
    assert_eq!(api.opened.lock().unwrap().len(), 1, "lightbox Open in Finder opens the file once");
    click(&mut rt, "lightbox-close");
    assert!(rt.find("lightbox-backdrop").is_none(), "close button dismisses lightbox");
}

#[test]
fn failed_send_removes_optimistic_bubble_and_shows_error() {
    let (mut rt, api) = runtime_with(Ui::load_fixture);
    click(&mut rt, "composer");
    press(&mut rt, Key::Text("fail cleanly".into()));
    press(&mut rt, Key::Enter);

    assert!(rt.find("pending-send:1").is_some());
    assert_eq!(texts(&rt).iter().filter(|t| *t == "fail cleanly").count(), 1);

    api.answer_post(&mut rt, Ok((500, json!({ "error": "daemon busy" }))));
    assert!(rt.find("pending-send:1").is_none(), "failed /send removes optimistic bubble");
    assert_eq!(texts(&rt).iter().filter(|t| *t == "fail cleanly").count(), 0);
    assert!(rt.state.error.as_deref().is_some_and(|e| e.contains("daemon busy")));
}

#[test]
fn out_of_order_image_sends_reconcile_by_attachment_id() {
    let (mut rt, api) = runtime_with(Ui::load_fixture);
    let png = std::fs::read(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/shot.png"),
    )
    .unwrap();
    let stage_and_send = |rt: &mut rune::Runtime<Ui>, id: &str| {
        click(rt, "composer");
        rt.paste_content(
            rune::ClipboardContent::default().with_image(rune::ClipboardImage::from_png(png.clone()).unwrap()),
        );
        settle(rt);
        api.answer(
            rt,
            Ok((201, json!({ "id": id, "name": "Pasted image.png", "mime": "image/png", "size": png.len() }))),
        );
        press(rt, Key::Enter);
    };

    stage_and_send(&mut rt, "img-a");
    stage_and_send(&mut rt, "img-b");
    assert_eq!(rt.state.pending_sends.len(), 2);

    // Server echoes img-b before img-a: img-b must reconcile, leaving img-a intact.
    let next_seq = rt.state.model.feed.last().map_or(1, |i| i.seq + 1);
    rt.update(|s, _| {
        s.apply(ServerEvent::Feed {
            item: serde_json::from_value(json!({
                "seq": next_seq,
                "at": 0,
                "kind": "user",
                "body": "",
                "attachments": [{ "id": "img-b", "name": "Pasted image.png", "mime": "image/png", "size": 10 }],
                "data": null,
                "origin": null,
                "resolved": false
            }))
            .unwrap(),
        });
    });
    settle(&mut rt);
    assert_eq!(rt.state.pending_sends.len(), 1);
    assert_eq!(rt.state.pending_sends[0].attachments[0].id, "img-a");

    rt.update(|s, _| {
        s.apply(ServerEvent::Feed {
            item: serde_json::from_value(json!({
                "seq": next_seq + 1,
                "at": 0,
                "kind": "user",
                "body": "",
                "attachments": [{ "id": "img-a", "name": "Pasted image.png", "mime": "image/png", "size": 10 }],
                "data": null,
                "origin": null,
                "resolved": false
            }))
            .unwrap(),
        });
    });
    settle(&mut rt);
    assert!(rt.state.pending_sends.is_empty());
}

#[test]
fn replayed_seq_between_snapshot_and_sse_does_not_double_reconcile_identical_pending_sends() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    for _ in 0..2 {
        click(&mut rt, "composer");
        press(&mut rt, Key::Text("same".into()));
        press(&mut rt, Key::Enter);
    }
    assert_eq!(rt.state.pending_sends.len(), 2);

    let next_seq = rt.state.model.feed.last().map_or(1, |i| i.seq + 1);
    let first_item = json!({
        "seq": next_seq,
        "at": 0,
        "kind": "user",
        "body": "same",
        "data": null,
        "origin": null,
        "resolved": false
    });
    rt.update(|s, _| {
        s.load(serde_json::from_value(json!({
            "feed": [first_item],
            "tasks": [],
            "typing": ""
        }))
        .unwrap());
    });
    settle(&mut rt);
    assert_eq!(rt.state.pending_sends.len(), 1, "snapshot reconciles only the first send");

    // Overlapping SSE replay of the same seq must not consume the second identical send.
    rt.update(|s, _| {
        s.apply(ServerEvent::Feed {
            item: serde_json::from_value(first_item).unwrap(),
        });
    });
    settle(&mut rt);
    assert_eq!(rt.state.pending_sends.len(), 1, "replayed seq is a no-op for pending reconciliation");

    rt.update(|s, _| {
        s.apply(ServerEvent::Feed {
            item: serde_json::from_value(json!({
                "seq": next_seq + 1,
                "at": 0,
                "kind": "user",
                "body": "same",
                "data": null,
                "origin": null,
                "resolved": false
            }))
            .unwrap(),
        });
    });
    settle(&mut rt);
    assert!(rt.state.pending_sends.is_empty());
}

#[test]
fn fast_server_echo_does_not_cut_off_launch_flight() {
    let (mut rt, _) = runtime_with(Ui::load_fixture);
    click(&mut rt, "composer");
    press(&mut rt, Key::Text("fly uninterrupted".into()));

    rt.key(KeyEvent { key: Key::Enter, mods: Mods::default() });
    rt.frame(1.0 / 60.0);
    let y_launch = rt
        .presented("pending-send:1")
        .expect("launched bubble mounted")
        .0[1];

    // Simulate a fast (~16ms) local domod echo before the spring finishes.
    let next_seq = rt.state.model.feed.last().map_or(1, |i| i.seq + 1);
    rt.update(|s, _| {
        s.apply(ServerEvent::Feed {
            item: serde_json::from_value(json!({
                "seq": next_seq,
                "at": 0,
                "kind": "user",
                "body": "fly uninterrupted",
                "data": null,
                "origin": null,
                "resolved": false
            }))
            .unwrap(),
        });
    });
    rt.frame(1.0 / 60.0);
    let y_mid = rt
        .presented("pending-send:1")
        .expect("launched node stays mounted through server echo")
        .0[1];

    settle(&mut rt);
    let y_final = rt
        .presented("pending-send:1")
        .expect("launched bubble lands")
        .0[1];

    assert!(
        (y_launch - y_final).abs() > 20.0,
        "launch begins near composer ({y_launch}) away from final resting spot ({y_final})"
    );
    assert!(
        (y_mid - y_final).abs() > 10.0,
        "after 16ms server echo bubble must remain mid-flight ({y_mid} -> {y_final})"
    );
    assert!(rt.state.pending_sends.is_empty());
    assert_eq!(
        texts(&rt).iter().filter(|t| *t == "fly uninterrupted").count(),
        1
    );
}

fn scroll_to_top(rt: &mut rune::Runtime<Ui>) {
    for _ in 0..200 {
        rt.wheel(600.0, 400.0, 400.0);
        rt.frame(1.0 / 60.0);
    }
    settle(rt);
}

#[test]
fn load_earlier_and_load_older_keep_locally_launched_anchor_on_screen() {
    let user_msg = |seq: u64, body: &str| {
        json!({
            "seq": seq,
            "at": 0,
            "kind": "user",
            "body": body,
            "data": null,
            "origin": null,
            "resolved": false
        })
    };

    // Part A: locally launched item sits at feed[chat_start()], so load_earlier anchors on it.
    let (mut rt, _) = runtime_with(|s| {
        s.conn = domo::ui::Conn::Up;
    });
    rt.update(|s, _| {
        let initial: Vec<_> = (1..=10).map(|seq| user_msg(seq, &format!("old {seq}"))).collect();
        s.load(serde_json::from_value(json!({ "feed": initial, "tasks": [], "typing": "" })).unwrap());
    });
    settle(&mut rt);

    click(&mut rt, "composer");
    press(&mut rt, Key::Text("anchor me".into()));
    press(&mut rt, Key::Enter);
    rt.update(|s, _| {
        s.apply(ServerEvent::Feed {
            item: serde_json::from_value(user_msg(11, "anchor me")).unwrap(),
        });
        for seq in 12..=210 {
            s.apply(ServerEvent::Feed {
                item: serde_json::from_value(user_msg(seq, &format!("new {seq}"))).unwrap(),
            });
        }
    });
    settle(&mut rt);

    scroll_to_top(&mut rt);
    let before = rt.presented("pending-send:1").expect("launched anchor drawn").0[1];
    click(&mut rt, "load-earlier");
    let after = rt.presented("pending-send:1").expect("launched anchor still drawn").0[1];
    assert!(
        (after - before).abs() < 1.0,
        "load_earlier kept locally launched anchor steady: {before} -> {after}"
    );

    // Part B: locally launched item is the oldest held item, so load_older anchors on it.
    let (mut rt, api) = runtime_with(|s| {
        s.conn = domo::ui::Conn::Up;
    });
    click(&mut rt, "composer");
    press(&mut rt, Key::Text("oldest anchor".into()));
    press(&mut rt, Key::Enter);
    rt.update(|s, _| {
        s.apply(ServerEvent::Feed {
            item: serde_json::from_value(user_msg(100, "oldest anchor")).unwrap(),
        });
        s.model.older = domo::model::Older::Idle;
        for seq in 101..=125 {
            s.apply(ServerEvent::Feed {
                item: serde_json::from_value(user_msg(seq, &format!("tail {seq}"))).unwrap(),
            });
        }
    });
    settle(&mut rt);

    scroll_to_top(&mut rt);
    let before = rt.presented("pending-send:1").expect("oldest launched anchor drawn").0[1];
    click(&mut rt, "load-earlier");
    let older: Vec<_> = (90..=99).map(|seq| user_msg(seq, &format!("fetched {seq}"))).collect();
    api.answer_history(&mut rt, Ok((200, json!({ "feed": older, "more": false }))));
    let after = rt.presented("pending-send:1").expect("oldest launched anchor stayed anchored").0[1];
    assert!(
        (after - before).abs() < 1.0,
        "load_older kept locally launched anchor steady: {before} -> {after}"
    );
}

#[test]
fn tall_portrait_lightbox_fits_within_minimum_window_viewport() {
    let portrait = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/portrait.png");
    let (mut rt, _) = runtime_with(|s| {
        s.load(serde_json::from_value(json!({
            "feed": [{
                "seq": 1,
                "at": 0,
                "kind": "domo",
                "body": "Tall screenshot",
                "artifacts": [{ "label": "portrait.png", "path": "" }]
            }],
            "tasks": [],
            "typing": ""
        }))
        .unwrap());
        s.conn = domo::ui::Conn::Up;
    });
    rt.update(|s, _| {
        s.load(serde_json::from_value(json!({
            "feed": [{
                "seq": 1,
                "at": 0,
                "kind": "domo",
                "body": "Tall screenshot",
                "artifacts": [{ "label": "portrait.png", "path": portrait }]
            }],
            "tasks": [],
            "typing": ""
        }))
        .unwrap());
    });
    rt.state.images.wait();
    rt.set_viewport(domo::MIN_SIZE, 1.0);
    settle(&mut rt);

    click(&mut rt, "artifact:msg:1:0");
    assert!(rt.find("lightbox-backdrop").is_some());

    for key in ["lightbox-dialog", "lightbox-image", "lightbox-open", "lightbox-close"] {
        let [x, y, w, h] = rt.presented(key).unwrap_or_else(|| panic!("missing {key}")).0;
        assert!(
            x >= 0.0 && y >= 0.0 && x + w <= domo::MIN_SIZE.0 + 0.5 && y + h <= domo::MIN_SIZE.1 + 0.5,
            "{key} overflows MIN_SIZE viewport {:?}: [{x}, {y}, {w}, {h}]",
            domo::MIN_SIZE
        );
    }
}

#[test]
fn tasks_board_and_list_cards_preserve_keys_and_matched_transitions() {
    let (mut rt, _) = runtime_with(|s| {
        s.load_fixture();
        s.page = domo::ui::Page::Tasks;
        s.theme = ThemePreset::PixelGlow;
    });

    assert!(rt.find("tasks-board").is_some());
    assert!(rt.find("task:task:f20c258b").is_some());
    assert!(rt.find("task:task:c57a3762").is_some());

    // Switch Board -> List.
    click(&mut rt, "tasks-view/segment1");
    assert!(rt.find("tasks-board").is_none());
    assert!(rt.find("task:task:f20c258b").is_some(), "task key preserved in list view");

    // Switch List -> Board and move a task across lanes via server event.
    click(&mut rt, "tasks-view/segment0");
    assert!(rt.find("tasks-board").is_some());
    rt.update(|s, _| {
        if let Some(t) = s.model.tasks.iter_mut().find(|t| t.id == "task:f20c258b") {
            t.status = domo::protocol::TaskStatus::Completed;
        }
    });
    settle(&mut rt);
    assert!(rt.find("task:task:f20c258b").is_some(), "moved task stays mounted in Done lane");
}
