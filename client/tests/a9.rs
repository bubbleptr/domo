//! A9 (spec §6): the client is verifiable headless. The daemon's fixture snapshot goes into a headless Rune
//! runtime; the element tree holds each card's controls, the frame renders to a non-blank PNG, and scripted
//! clicks reach domod's endpoints (recorded here instead of sent).

mod common;

use std::sync::Arc;

use common::{Recorder, assert_button, click, press, render, runtime_with};
use domo::protocol::{FeedItem, Request, StateSnapshot};
use domo::ui::Ui;
use rune::render::write_png;
use rune::{Key, Runtime};
use serde_json::json;

const QUESTION_ID: &str = "call:q1";

fn fixture_runtime() -> (Runtime<Ui>, Arc<Recorder>) {
    runtime_with(Ui::load_fixture)
}

fn decision<'a>(feed: &'a [FeedItem], id: &str) -> &'a FeedItem {
    feed.iter().find(|item| item.data["id"] == id).expect(id)
}

#[test]
fn a9_the_fixture_renders_its_cards_and_their_buttons_reach_domod() {
    let (mut rt, api) = fixture_runtime();

    // The tree holds every card's controls, labelled for the accessibility tree too.
    let elements = rt.elements();
    let label = |key: &str| elements.iter().find(|e| e.key.as_deref() == Some(key)).and_then(|e| e.label.clone());
    for (key, name) in [
        ("reply:call:q1", "Send"),
        ("composer", "Message domo"),
        ("send", "Send"),
    ] {
        assert_eq!(label(key).as_deref(), Some(name), "{key}");
    }
    assert!(
        elements.iter().any(|e| e.path.contains("reply-input:call:q1") && e.role == "textbox" && e.label.as_deref() == Some("Reply")),
        "reply-input:call:q1 has an accessible Reply textbox"
    );
    let texts: Vec<String> = elements.iter().filter_map(|e| e.text.clone()).collect();
    for shown in [
        "add a feature file and clean the build",
        "Add feature file",
        "Clean build",
        "build/",
        "be removed permanently?",
    ] {
        assert!(texts.iter().any(|t| t.contains(shown)), "shows {shown:?} in {texts:?}");
    }

    // A rendered frame with content in it, not one flat colour.
    let (w, h, px) = render(&mut rt);
    assert_eq!(px.len(), (w * h * 4) as usize);
    let (pixels, _) = px.as_chunks::<4>();
    assert!(pixels.iter().any(|p| *p != pixels[0]), "the frame is blank");
    let png = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("a9-fixture.png");
    write_png(&png, w, h, &px).unwrap();
    assert!(std::fs::metadata(&png).unwrap().len() > 0);

    rt.state.replies.insert(QUESTION_ID.into(), rune::TextEdit::new("Yes, remove build/"));
    common::settle(&mut rt);
    click(&mut rt, "reply:call:q1");
    api.assert_decisions(&[(QUESTION_ID, json!({ "outcome": "reply", "text": "Yes, remove build/" }))]);
    api.answer(&mut rt, Ok((200, json!({ "status": "answered" }))));
    assert_button(&rt, "reply:call:q1", "Working…", false);
    let q_seq = decision(&rt.state.model.feed, QUESTION_ID).seq;
    common::resolve(&mut rt, q_seq);
    assert!(rt.find(&format!("card:{q_seq}")).is_none());
}

#[test]
fn settling_a_decision_disables_its_actions_until_resolved_and_allows_retry_after_a_refusal() {
    let (mut rt, api) = runtime_with(|s| {
        domo::busy(s);
        s.reply_open = None;
    });
    let id = "custom:deploy-long";
    let approve = format!("approve:{id}");
    click(&mut rt, &approve);
    assert_button(&rt, &approve, "Working…", false);
    assert_button(&rt, &format!("deny:{id}"), "Hold", false);
    assert_button(&rt, &format!("reply:{id}"), "Revise…", false);
    click(&mut rt, &approve);
    api.assert_decisions(&[(id, json!({"outcome": "approve"}))]);

    api.answer(&mut rt, Ok((409, json!({"error": "State changed"}))));
    assert!(common::texts(&rt).iter().any(|t| t == "State changed"));
    assert_button(&rt, &approve, "Deploy", true);
    click(&mut rt, &approve);
    api.assert_decisions(&[(id, json!({"outcome": "approve"})), (id, json!({"outcome": "approve"}))]);

    // A reconnect can deliver the resolved card before the POST callback.
    let seq = decision(&rt.state.model.feed, id).seq;
    rt.update(|s, _| {
        s.apply(domo::protocol::ServerEvent::Resolved { seq });
    });
    common::settle(&mut rt);
    assert!(rt.find(&format!("card:{seq}")).is_none());

    rt.state.replies.insert(QUESTION_ID.into(), rune::TextEdit::new("Yes"));
    common::settle(&mut rt);
    click(&mut rt, "reply:call:q1");
    api.answer(&mut rt, Err("late response from the earlier request".into()));
    assert_button(&rt, "reply:call:q1", "Working…", false);
    assert!(rt.find("error").is_none());
}

#[test]
fn a_reconnect_that_misses_an_old_cards_resolution_releases_the_confirmed_decision() {
    let (mut rt, api) = runtime_with(|s| {
        s.load_fixture();
        // Add a second decision at seq 4 on another task so it stays within the newest 200 items when 100..300 arrive.
        let mut tasks = s.model.tasks.clone();
        tasks.push(serde_json::from_value(json!({
            "id": "task:second01", "title": "Second task", "status": "awaiting_user", "worker": "coder-1"
        })).unwrap());
        s.apply(domo::protocol::ServerEvent::Tasks { tasks });
        s.apply(domo::protocol::ServerEvent::Feed {
            item: serde_json::from_value(json!({
                "seq": 4, "at": 0, "kind": "decision", "body": "Proceed with second task?", "resolved": false,
                "data": {
                    "id": "call:q2", "kind": "call", "tag": "Question", "tone": "active",
                    "subject": "Second task", "agent": "coder-1", "taskId": "task:second01", "subtitle": "coder-1",
                    "offers": { "reply": { "label": "Send" } }, "chatSettles": true,
                    "evidence": { "kind": "generic", "summary": "Proceed with second task?" }
                }
            })).unwrap(),
        });
    });
    rt.state.replies.insert(QUESTION_ID.into(), rune::TextEdit::new("Yes"));
    common::settle(&mut rt);
    click(&mut rt, "reply:call:q1");
    api.answer(&mut rt, Ok((200, json!({ "status": "answered" }))));
    assert_button(&rt, "reply:call:q1", "Working…", false);
    rt.update(|s, _| {
        let mut snapshot: StateSnapshot = serde_json::from_str(domo::ui::FIXTURE).unwrap();
        snapshot.tasks = s.model.tasks.clone();
        snapshot.open_decisions = Some(vec![s.model.feed.iter().find(|i| i.seq == 4).unwrap().clone()]);
        snapshot.feed = (100..300).map(|seq| serde_json::from_value(json!({ "seq": seq, "kind": "notice" })).unwrap()).collect();
        s.page = domo::ui::Page::Tasks;
        s.load(snapshot);
    });
    common::settle(&mut rt);
    assert!(decision(&rt.state.model.feed, QUESTION_ID).resolved);
    click(&mut rt, "expand:task:second01");
    assert_button(&rt, "task-reply:task:second01", "Answer in Chat", true);
}

#[test]
fn reply_opens_a_note_that_retries_on_failure_and_clears_when_resolved() {
    let (mut rt, api) = runtime_with(|s| {
        domo::busy(s);
        s.reply_open = None;
    });
    let id = "custom:deploy-long";
    let approve_key = format!("approve:{id}");
    click(&mut rt, &format!("reply:{id}"));
    assert!(rt.find(&approve_key).is_none(), "the reply field replaces the decision buttons");
    assert!(rt.find(&format!("reply-input:{id}")).is_some(), "the reply field is rendered");
    assert_eq!(domo::ui::reply_placeholder(false), "What should change?");
    assert_eq!(domo::ui::reply_placeholder(true), "What should change? Or just tell domo.");
    rt.state.replies.get_mut(id).expect("a reply field").replace_text("wait for tests");
    click(&mut rt, &format!("send-reply:{id}"));
    let send = format!("send-reply:{id}");
    let body = json!({ "outcome": "reply", "text": "wait for tests" });
    api.assert_decisions(&[(id, body.clone())]);
    assert_button(&rt, &send, "Working…", false);
    assert_button(&rt, &format!("cancel-reply:{id}"), "Cancel", false);
    api.answer(&mut rt, Err("Connection lost".into()));
    assert!(common::texts(&rt).iter().any(|t| t == "Connection lost"));
    assert_button(&rt, &send, "Send", true);
    click(&mut rt, &send);
    api.assert_decisions(&[(id, body.clone()), (id, body)]);
    let seq = decision(&rt.state.model.feed, id).seq;
    common::resolve(&mut rt, seq);
    assert!(rt.find(&send).is_none());
    assert!(!rt.state.replies.contains_key(id));
}

#[test]
fn generic_decision_card_renders_rows_artifacts_custom_labels_and_settles_with_no_special_code() {
    let (mut rt, api) = runtime_with(|s| {
        let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures");
        s.conn = domo::ui::Conn::Up;
        let item = serde_json::json!({
            "seq": 1, "at": 0, "kind": "decision", "body": "Ship release v2.4?", "origin": null, "resolved": false,
            "data": {
                "id": "custom:deploy-1", "kind": "release", "tag": "Release", "tone": "active",
                "subject": "Ship v2.4", "agent": "domo", "subtitle": "production", "chatSettles": false,
                "offers": {
                    "approve": { "label": "Ship" },
                    "deny": { "label": "Hold" },
                    "reply": { "label": "Delay…", "submitLabel": "Delay" }
                },
                "evidence": {
                    "kind": "generic",
                    "summary": "All canary metrics are **green**.",
                    "rows": [{ "label": "Version", "value": "v2.4.0", "mono": true }],
                    "artifacts": [{ "label": "canary: shot.png", "path": fixtures.join("shot.png") }]
                }
            }
        });
        s.apply(domo::protocol::ServerEvent::Feed { item: serde_json::from_value(item).unwrap() });
        s.images.wait();
    });
    let shown = common::texts(&rt);
    for expected in ["Ship v2.4", "Version", "v2.4.0", "Ship", "Hold", "Delay…"] {
        assert!(shown.iter().any(|t| t == expected), "missing {expected:?} in {shown:?}");
    }
    assert!(rt.presented("artifact:custom:deploy-1:0").is_some(), "generic evidence screenshot renders");

    click(&mut rt, "reply:custom:deploy-1");
    assert!(rt.find("reply-input:custom:deploy-1").is_some(), "custom decision opens reply field");
    assert_eq!(domo::ui::reply_placeholder(false), "What should change?");
    click(&mut rt, "cancel-reply:custom:deploy-1");
    click(&mut rt, "approve:custom:deploy-1");
    api.assert_decisions(&[("custom:deploy-1", json!({ "outcome": "approve" }))]);
}

#[test]
fn enter_in_the_composer_sends_its_text_once_and_clears_it() {
    let (mut rt, api) = fixture_runtime();
    click(&mut rt, "composer");
    press(&mut rt, Key::Enter);
    assert!(api.wire().is_empty(), "an empty composer sends nothing");
    press(&mut rt, Key::Text("also bump the version".into()));
    press(&mut rt, Key::Enter);
    assert_eq!(*api.posts.lock().unwrap(), [Request::Send { text: "also bump the version".into(), attachments: vec![], artifact_ref: None }]);
    assert_eq!(rt.state.composer.text, "");

    press(&mut rt, Key::Text("and the changelog".into()));
    click(&mut rt, "send");
    assert_eq!(api.wire().last().unwrap(), &("/send".to_owned(), serde_json::json!({ "text": "and the changelog" })));
}

#[test]
fn task_and_domo_artifacts_show_inline_and_open_their_files() {
    let (mut rt, api) = runtime_with(domo::with_artifacts);
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures");
    let msg_seq = rt.state.model.feed.iter().find(|i| i.kind == domo::protocol::FeedKind::Domo).unwrap().seq;
    let shot_key = format!("artifact:msg:{msg_seq}:0");
    let log_key = format!("artifact:msg:{msg_seq}:2");

    let shot = rt.presented(&shot_key).expect("the domo bubble screenshot is drawn").0;
    let (w, h) = (shot[2], shot[3]);
    assert!(h > 100.0 && h <= 220.0, "a thumbnail, at most 220 pt tall: {w}x{h}");
    assert!((w / h - 800.0 / 520.0).abs() < 0.02, "the image keeps its shape: {w}x{h}");
    assert!(common::texts(&rt).iter().any(|t| t == "image unavailable"), "a missing file says so instead of breaking the bubble");

    click(&mut rt, &shot_key);
    assert!(rt.find("lightbox-backdrop").is_some());
    click(&mut rt, "lightbox-open");
    click(&mut rt, "lightbox-close");
    click(&mut rt, &log_key);

    // Completed task also renders its artifacts when expanded on Tasks.
    click(&mut rt, "page-tasks");
    click(&mut rt, "expand:task:c57a3762");
    let task_shot = rt.presented("artifact:task:c57a3762:0").expect("the task screenshot is drawn").0;
    assert!(task_shot[2] > 40.0 && task_shot[3] > 20.0, "task thumbnail has layout: {task_shot:?}");
    click(&mut rt, "artifact:task:c57a3762:0");
    assert!(rt.find("lightbox-backdrop").is_some());
    click(&mut rt, "lightbox-open");
    click(&mut rt, "lightbox-close");
    click(&mut rt, "artifact:task:c57a3762:2");

    let expected_shot = fixtures.join("shot.png").display().to_string();
    let expected_log = fixtures.join("checks.log").display().to_string();
    assert_eq!(
        *api.opened.lock().unwrap(),
        [expected_shot.clone(), expected_log.clone(), expected_shot, expected_log]
    );
    assert!(api.wire().is_empty(), "opening a file asks nothing of domod");
}

#[test]
fn answer_in_chat_on_a_task_brings_its_question_into_view_and_reaches_old_cards() {
    let (mut rt, _) = runtime_with(|s| {
        s.load_fixture();
        // 250 later messages push the question card out of the newest 200.
        for seq in 100..350u64 {
            let item = serde_json::json!({ "seq": seq, "at": 0, "kind": "user", "body": format!("message {seq}"), "data": null, "origin": null, "resolved": false });
            s.apply(domo::protocol::ServerEvent::Feed { item: serde_json::from_value(item).unwrap() });
        }
        s.page = domo::ui::Page::Tasks;
    });
    let q_seq = rt
        .state
        .model
        .feed
        .iter()
        .find(|i| i.decision().is_some_and(|d| d.task_id.as_deref() == Some("task:f20c258b")))
        .expect("question item")
        .seq;
    click(&mut rt, "expand:task:f20c258b");
    click(&mut rt, "task-reply:task:f20c258b");
    common::settle(&mut rt);
    assert_eq!(rt.state.page, domo::ui::Page::Chat);
    assert_eq!(rt.state.reply_open.as_deref(), Some(QUESTION_ID));
    let (rect, _) = rt.presented(&format!("item:{q_seq}")).expect("the question card is drawn");
    let viewport = rt.presented("viewport").expect("the chat viewport").0;
    assert!(rect[1] >= viewport[1] - 1.0 && rect[1] < viewport[1] + viewport[3], "the card's top is on screen: {rect:?} in {viewport:?}");
}

#[test]
fn the_tasks_page_shows_each_open_task_s_pulse_and_stops_it_from_its_opened_card() {
    let (mut rt, api) = runtime_with(|s| {
        domo::live_tasks(s);
        s.page = domo::ui::Page::Tasks;
    });
    let texts = common::texts(&rt);
    for shown in ["Editing daemon/src/infra/feed.ts…", "Running · 2 min"] {
        assert!(texts.iter().any(|t| t == shown), "shows {shown:?} in {texts:?}");
    }
    click(&mut rt, "expand:task:3f2e7d10");
    assert!(common::texts(&rt).iter().any(|t| t == "Last run failed: provider returned 429: rate limited"));
    click(&mut rt, "expand:task:9b1c04aa");
    assert!(common::texts(&rt).iter().any(|t| t == "3 runs"), "opened, its run count: {:?}", common::texts(&rt));
    let label =
        |rt: &mut Runtime<Ui>, key: &str| rt.elements().iter().find(|e| e.key.as_deref() == Some(key)).and_then(|e| e.label.clone());
    assert_eq!(label(&mut rt, "stop:task:9b1c04aa").as_deref(), Some("Stop"));

    let (w, h, px) = render(&mut rt);
    write_png(&std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("a9-tasks-live.png"), w, h, &px).unwrap();

    click(&mut rt, "stop:task:9b1c04aa");
    assert_eq!(api.wire(), [("/tasks/task:9b1c04aa/discard".to_owned(), serde_json::json!({}))]);

    // The list opens every card by default, with Discard for a task between runs.
    click(&mut rt, "tasks-view/segment1");
    assert_eq!(label(&mut rt, "stop:task:f20c258b").as_deref(), Some("Discard"), "a waiting task is discarded, not stopped");
    let shown = common::texts(&rt);
    assert!(shown.iter().any(|t| t == "Editing daemon/src/infra/feed.ts… · started 2 min ago"), "{shown:?}");
}

#[test]
fn chat_shows_what_domo_is_looking_at_until_it_starts_to_answer() {
    let (mut rt, _) = runtime_with(domo::browsing);
    let shown = |rt: &Runtime<Ui>| common::texts(rt).into_iter().any(|t| t == "Reading app/daemon/src/app/tasks.ts…");
    assert!(shown(&rt));
    let (w, h, px) = render(&mut rt);
    write_png(&std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("a9-browsing.png"), w, h, &px).unwrap();

    rt.update(|s, _| s.apply(domo::protocol::ServerEvent::Typing { delta: "Retries live in".into() }));
    common::settle(&mut rt);
    assert!(!shown(&rt));
}

#[test]
fn legacy_receipt_evidence_falls_back_gracefully_to_item_body() {
    let (rt, _) = runtime_with(|s| {
        s.conn = domo::ui::Conn::Up;
        let legacy = serde_json::json!({
            "seq": 1, "at": 0, "kind": "decision", "body": "Legacy verification: all checks passed", "origin": null, "resolved": false,
            "data": {
                "id": "receipt:task:1:abc", "kind": "receipt", "tag": "Verified", "tone": "pass",
                "subject": "Legacy task", "agent": "verifier", "taskId": "task:1",
                "offers": { "approve": { "label": "Deliver" } }, "chatSettles": true,
                "evidence": { "kind": "receipt", "branch": "domo/1", "receipt": { "commit": "abc", "cleanMerge": true } }
            }
        });
        s.apply(domo::protocol::ServerEvent::Feed { item: serde_json::from_value(legacy).unwrap() });
    });
    assert!(common::texts(&rt).iter().any(|t| t == "Legacy verification: all checks passed"));
}
