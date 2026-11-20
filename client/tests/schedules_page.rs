//! The Schedules page: Upcoming reminders and Recurring check-ins, live SSE sync, and one-click cancel.

mod common;

use std::sync::Arc;

use common::{Recorder, SCALE, assert_button, click, render, runtime_themed, runtime_with, settle, texts};
use domo::design::ThemePreset;
use domo::protocol::{ScheduleView, ServerEvent};
use domo::ui::{Conn, Page, Ui};
use rune::render::write_png;
use rune::{Env, Runtime};
use serde_json::json;

fn texts_in(rt: &rune::Runtime<Ui>, key: &str) -> Vec<String> {
    let at = format!("{key}/");
    rt.elements().into_iter().filter(|e| e.path.contains(&at)).filter_map(|e| e.text).collect()
}

fn reveal(rt: &mut rune::Runtime<Ui>, key: &str) {
    let owned = key.to_owned();
    rt.update(move |_, tx| tx.scroll_into_view(owned));
    settle(rt);
}

#[test]
fn sidebar_badge_and_schedules_page_render_upcoming_and_recurring_sections() {
    let (mut rt, _) = runtime_with(|s| {
        domo::schedules_scene(s);
        s.page = Page::Chat;
    });
    assert!(texts_in(&rt, "page-schedules").iter().any(|t| t == "3"), "{:?}", texts_in(&rt, "page-schedules"));

    click(&mut rt, "page-schedules");
    assert_eq!(rt.state.page, Page::Schedules);
    for key in [
        "schedules",
        "schedule:sched:1a2b3c4d",
        "schedule:sched:5e6f7a8b",
        "schedule:sched:9c0d1e2f",
        "cancel-schedule:sched:1a2b3c4d",
        "cancel-schedule:sched:5e6f7a8b",
        "cancel-schedule:sched:9c0d1e2f",
    ] {
        assert!(rt.find(key).is_some(), "missing {key}");
    }

    let all = texts(&rt);
    assert!(all.iter().any(|t| t.eq_ignore_ascii_case("upcoming")));
    assert!(all.iter().any(|t| t.eq_ignore_ascii_case("recurring")));
    assert!(all.iter().any(|t| t == "Weekdays at 09:00"));
    assert!(all.iter().any(|t| t == "Reminder"));

    let (w, h, px) = render(&mut rt);
    assert!(px.iter().any(|&b| b != 0));
    write_png(&std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("schedules.png"), w, h, &px).unwrap();
}

#[test]
fn cancel_shows_pending_recovers_on_error_and_removes_on_success() {
    let (mut rt, api) = runtime_with(domo::schedules_scene);

    reveal(&mut rt, "cancel-schedule:sched:1a2b3c4d");
    click(&mut rt, "cancel-schedule:sched:1a2b3c4d");
    assert_eq!(
        *api.calls.lock().unwrap(),
        vec![("POST".to_owned(), "/schedules/sched:1a2b3c4d/cancel".to_owned(), Some(json!({})))]
    );
    assert_button(&rt, "cancel-schedule:sched:1a2b3c4d", "Cancelling…", false);

    // Server refusal restores the button and surfaces the error.
    api.answer(&mut rt, Ok((409, json!({ "error": "Schedule is already done." }))));
    assert!(texts(&rt).iter().any(|t| t == "Schedule is already done."));
    assert_button(&rt, "cancel-schedule:sched:1a2b3c4d", "Cancel", true);
    assert!(rt.find("schedule:sched:1a2b3c4d").is_some());

    // Retrying and succeeding removes the card and decrements the sidebar badge.
    click(&mut rt, "cancel-schedule:sched:1a2b3c4d");
    api.answer(&mut rt, Ok((200, json!({ "cancelled": true }))));
    assert!(rt.find("schedule:sched:1a2b3c4d").is_none());
    assert!(texts_in(&rt, "page-schedules").iter().any(|t| t == "2"), "{:?}", texts_in(&rt, "page-schedules"));
}

#[test]
fn reactive_sse_updates_and_empty_states_render_in_both_themes() {
    for (preset, dark) in [
        (ThemePreset::Monochrome, true),
        (ThemePreset::Monochrome, false),
        (ThemePreset::WarmPaper, true),
        (ThemePreset::WarmPaper, false),
    ] {
        let (mut rt, _) = runtime_themed(domo::schedules_scene, dark);
        rt.update(move |s, _| s.theme = preset);
        settle(&mut rt);
        assert!(rt.find("schedule:sched:1a2b3c4d").is_some());

        // Clearing via SSE switches immediately to the empty state and drops the sidebar badge.
        rt.update(|s, _| s.apply(ServerEvent::Schedules { schedules: vec![] }));
        settle(&mut rt);
        assert!(rt.find("schedules-empty").is_some());
        assert!(!texts_in(&rt, "page-schedules").iter().any(|t| t.chars().all(|c| c.is_ascii_digit()) && !t.is_empty()));

        // Re-populating via SSE restores the card and badge.
        let one: Vec<ScheduleView> = serde_json::from_value(json!([{
            "id": "sched:aaaa1111",
            "title": "Evening check",
            "prompt": "Review failed runs",
            "kind": "cron",
            "cadence": "Daily at 18:00",
            "tz": "UTC",
            "nextRunAt": 2_000_000_000_000.0,
            "lastFiredAt": null,
            "createdAt": 1_700_000_000_000.0
        }]))
        .unwrap();
        rt.update(|s, _| s.apply(ServerEvent::Schedules { schedules: one }));
        settle(&mut rt);
        assert!(rt.find("schedule:sched:aaaa1111").is_some());
        assert!(texts_in(&rt, "page-schedules").iter().any(|t| t == "1"));

        let (_, _, px) = render(&mut rt);
        assert!(px.iter().any(|&b| b != 0));
    }
}

#[test]
fn long_cron_keeps_cancel_on_screen_at_min_window_width() {
    let long_cron = "0,5,10,15,20,25,30,35,40,45,50,55 8,9,10,11,12,13,14,15,16,17,18 * * 1-5";
    let api = Arc::new(Recorder::default());
    let mut state = Ui::new(api.clone(), "/tmp/domo-test.sock".into());
    state.conn = Conn::Up;
    state.page = Page::Schedules;
    assert!(state.sidebar.is_open(), "expected sidebar open by default at MIN_SIZE check");

    let one: Vec<ScheduleView> = serde_json::from_value(json!([{
        "id": "sched:deadcafe",
        "title": "High-frequency weekday monitoring job with a very long descriptive title",
        "prompt": "Check error rates",
        "kind": "cron",
        "cadence": long_cron,
        "tz": "America/Los_Angeles",
        "nextRunAt": 2_000_000_000_000.0,
        "lastFiredAt": null,
        "createdAt": 1_700_000_000_000.0
    }]))
    .unwrap();
    state.apply(ServerEvent::Schedules { schedules: one });

    let mut rt = Runtime::new(state, domo::shell::view, domo::MIN_SIZE, Env::new(true, SCALE));
    let (sans, mono) = domo::spec().families;
    rt.text.set_families(sans, mono);
    settle(&mut rt);

    // Sidebar stays open alongside the narrowed card area at MIN_SIZE.
    assert!(rt.find("page-schedules").is_some());
    let cancel_key = "cancel-schedule:sched:deadcafe";
    let (x, y) = rt.find(cancel_key).expect("cancel button exists");
    assert!(
        (0.0..domo::MIN_SIZE.0).contains(&x) && (0.0..domo::MIN_SIZE.1).contains(&y),
        "{cancel_key} must fit within MIN_SIZE {:?}, got ({x}, {y})",
        domo::MIN_SIZE
    );
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(&mut rt);
    assert_eq!(
        *api.calls.lock().unwrap(),
        vec![("POST".to_owned(), "/schedules/sched:deadcafe/cancel".to_owned(), Some(json!({})))]
    );

    let card_texts = texts_in(&rt, "schedule:sched:deadcafe");
    assert!(card_texts.iter().any(|t| t == "Recurring"), "{card_texts:?}");
    assert!(card_texts.iter().any(|t| t.contains(long_cron)), "{card_texts:?}");
}

#[test]
fn poll_schedules_refreshes_on_tick_only_when_schedules_page_is_active() {
    assert!(domo::spec().poll.is_some());
    let (mut rt, _) = runtime_with(domo::schedules_scene);

    rt.update(|s, tx| {
        s.page = Page::Chat;
        assert!(!s.poll_schedules_at(10_000.0, tx));
        assert!(!s.poll_schedules_at(20_000.0, tx));

        s.page = Page::Schedules;
        assert!(!s.poll_schedules_at(10_000.0, tx));
        assert!(!s.poll_schedules_at(14_000.0, tx));
        assert!(s.poll_schedules_at(15_050.0, tx));
        assert!(!s.poll_schedules_at(20_000.0, tx));

        // Leaving Schedules resets the bucket tracker so returning doesn't emit a stale tick diff.
        s.page = Page::Chat;
        assert!(!s.poll_schedules_at(35_000.0, tx));
        s.page = Page::Schedules;
        assert!(!s.poll_schedules_at(40_000.0, tx));

        // Empty Schedules page doesn't refresh or schedule wakes.
        s.apply(ServerEvent::Schedules { schedules: vec![] });
        assert!(!s.poll_schedules_at(60_000.0, tx));
    });
}
