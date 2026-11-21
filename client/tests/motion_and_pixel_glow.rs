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

    assert!(rt.find("pending-send:1").is_none(), "optimistic bubble reconciles away once server echoes it");
    assert!(rt.find(&format!("item:{next_seq}")).is_some(), "server feed item is mounted");
    assert_eq!(
        texts(&rt).iter().filter(|t| *t == "launch me smoothly").count(),
        1,
        "no duplicate message after server reconciliation"
    );
}

#[test]
fn screenshot_preview_button_opens_and_closes_lightbox_without_breaking_direct_open() {
    let (mut rt, api) = runtime_with(domo::with_artifacts);
    let msg_seq = rt.state.model.feed.iter().find(|i| i.kind == FeedKind::Domo).unwrap().seq;
    let shot_key = format!("artifact:msg:{msg_seq}:0");
    let preview_key = format!("preview:msg:{msg_seq}:0");

    assert!(rt.find(&preview_key).is_some(), "preview button mounts alongside screenshot caption");
    click(&mut rt, &preview_key);
    assert!(rt.find("lightbox-backdrop").is_some(), "lightbox backdrop opens");
    assert!(rt.find("lightbox-open").is_some(), "lightbox Finder button opens");
    assert!(rt.find("lightbox-close").is_some(), "lightbox close button opens");
    assert!(api.opened.lock().unwrap().is_empty(), "opening lightbox does not shell out to Finder");

    // Pressing Escape closes the lightbox cleanly.
    rt.key(KeyEvent { key: Key::Escape, mods: Mods::default() });
    settle(&mut rt);
    assert!(rt.find("lightbox-backdrop").is_none(), "Escape closes lightbox");

    // Re-open and close via close button, then verify direct thumbnail click still opens Finder.
    click(&mut rt, &preview_key);
    assert!(rt.find("lightbox-backdrop").is_some());
    click(&mut rt, "lightbox-close");
    assert!(rt.find("lightbox-backdrop").is_none(), "close button dismisses lightbox");

    click(&mut rt, &shot_key);
    assert_eq!(api.opened.lock().unwrap().len(), 1, "direct thumbnail click still opens file in Finder");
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
