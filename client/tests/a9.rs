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

const RECEIPT_ID: &str = "receipt:task:c57a3762:2349f56f2595";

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
    let approve_receipt = format!("approve:{RECEIPT_ID}");
    let reply_receipt = format!("reply:{RECEIPT_ID}");
    let deny_receipt = format!("deny:{RECEIPT_ID}");
    for (key, name) in [
        ("approve:call:b1", "Allow"),
        ("deny:call:b1", "Deny"),
        (approve_receipt.as_str(), "Deliver"),
        (reply_receipt.as_str(), "Send back…"),
        (deny_receipt.as_str(), "Discard"),
        ("composer", "Message domo"),
        ("send", "Send"),
    ] {
        assert_eq!(label(key).as_deref(), Some(name), "{key}");
    }
    let texts: Vec<String> = elements.iter().filter_map(|e| e.text.clone()).collect();
    for shown in ["add a feature file and clean the build", "Two tasks are underway.", "rm -rf build", "1 check passed · clean merge into main"] {
        assert!(texts.iter().any(|t| t.contains(shown)), "shows {shown:?}");
    }

    // A rendered frame with content in it, not one flat colour.
    let (w, h, px) = render(&mut rt);
    assert_eq!(px.len(), (w * h * 4) as usize);
    let (pixels, _) = px.as_chunks::<4>();
    assert!(pixels.iter().any(|p| *p != pixels[0]), "the frame is blank");
    let png = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("a9-fixture.png");
    write_png(&png, w, h, &px).unwrap();
    assert!(std::fs::metadata(&png).unwrap().len() > 0);

    click(&mut rt, "approve:call:b1");
    click(&mut rt, &approve_receipt);
    api.assert_decisions(&[("call:b1", json!({ "outcome": "approve" }))]);
    api.answer(&mut rt, Ok((200, json!({ "status": "answered" }))));
    assert_button(&rt, "approve:call:b1", "Working…", false);
    let call_seq = decision(&rt.state.model.feed, "call:b1").seq;
    common::resolve(&mut rt, call_seq);
    assert!(rt.find(&format!("card:{call_seq}")).is_none());
    click(&mut rt, &approve_receipt);
    api.assert_decisions(&[("call:b1", json!({ "outcome": "approve" })), (RECEIPT_ID, json!({ "outcome": "approve" }))]);
}

#[test]
fn opening_a_pr_disables_its_actions_until_resolved_and_allows_retry_after_a_refusal() {
    let (mut rt, api) = runtime_with(|s| {
        s.load_fixture();
        let receipt = s.model.feed.iter_mut().find(|i| i.data["id"] == RECEIPT_ID).expect(RECEIPT_ID);
        receipt.data["offers"]["approve"]["label"] = json!("Open PR");
    });
    let approve = format!("approve:{RECEIPT_ID}");
    click(&mut rt, &approve);
    assert_button(&rt, &approve, "Opening PR…", false);
    assert_button(&rt, &format!("deny:{RECEIPT_ID}"), "Discard", false);
    assert_button(&rt, &format!("reply:{RECEIPT_ID}"), "Send back…", false);
    click(&mut rt, &approve);
    api.assert_decisions(&[(RECEIPT_ID, json!({"outcome": "approve"}))]);

    api.answer(&mut rt, Ok((409, json!({"error": "Branch moved"}))));
    assert!(common::texts(&rt).iter().any(|t| t == "Branch moved"));
    assert_button(&rt, &approve, "Open PR", true);
    click(&mut rt, &approve);
    api.assert_decisions(&[(RECEIPT_ID, json!({"outcome": "approve"})), (RECEIPT_ID, json!({"outcome": "approve"}))]);
    // A reconnect can deliver the resolved card before the POST callback.
    let receipt_seq = decision(&rt.state.model.feed, RECEIPT_ID).seq;
    rt.update(|s, _| {
        let mut snapshot: StateSnapshot = serde_json::from_str(domo::ui::FIXTURE).unwrap();
        snapshot.feed.iter_mut().find(|i| i.data["id"] == RECEIPT_ID).expect(RECEIPT_ID).resolved = true;
        s.load(snapshot);
    });
    common::settle(&mut rt);
    assert!(rt.find(&format!("card:{receipt_seq}")).is_none());
    click(&mut rt, "deny:call:b1");
    api.answer(&mut rt, Err("late response from the PR request".into()));
    assert_button(&rt, "deny:call:b1", "Working…", false);
    assert!(rt.find("error").is_none());
}

#[test]
fn a_reconnect_that_misses_an_old_cards_resolution_releases_the_confirmed_decision() {
    let (mut rt, api) = fixture_runtime();
    click(&mut rt, "approve:call:b1");
    api.answer(&mut rt, Ok((200, json!({ "status": "answered" }))));
    assert_button(&rt, "approve:call:b1", "Working…", false);
    rt.update(|s, _| {
        let mut snapshot: StateSnapshot = serde_json::from_str(domo::ui::FIXTURE).unwrap();
        snapshot.feed = (100..300).map(|seq| serde_json::from_value(json!({ "seq": seq, "kind": "notice" })).unwrap()).collect();
        s.page = domo::ui::Page::Tasks;
        s.load(snapshot);
    });
    common::settle(&mut rt);
    assert!(decision(&rt.state.model.feed, "call:b1").resolved);
    click(&mut rt, "expand:task:c57a3762");
    assert_button(&rt, "task-approve:task:c57a3762", "Deliver", true);
}

#[test]
fn send_back_opens_a_note_that_goes_out_with_rework() {
    let (mut rt, api) = fixture_runtime();
    let approve_key = format!("approve:{RECEIPT_ID}");
    click(&mut rt, &format!("reply:{RECEIPT_ID}"));
    assert!(rt.find(&approve_key).is_none(), "the reply field replaces the decision buttons");
    assert!(rt.find(&format!("reply-input:{RECEIPT_ID}")).is_some(), "the reply field is rendered");
    assert_eq!(domo::ui::reply_placeholder(true), "What should change? Or just tell domo.");
    rt.state.replies.get_mut(RECEIPT_ID).expect("a reply field").replace_text("cover the empty case");
    click(&mut rt, &format!("send-reply:{RECEIPT_ID}"));
    let send = format!("send-reply:{RECEIPT_ID}");
    let body = json!({ "outcome": "reply", "text": "cover the empty case" });
    api.assert_decisions(&[(RECEIPT_ID, body.clone())]);
    assert_button(&rt, &send, "Working…", false);
    assert_button(&rt, &format!("cancel-reply:{RECEIPT_ID}"), "Cancel", false);
    api.answer(&mut rt, Err("Connection lost".into()));
    assert!(common::texts(&rt).iter().any(|t| t == "Connection lost"));
    assert_button(&rt, &send, "Send back", true);
    click(&mut rt, &send);
    api.assert_decisions(&[(RECEIPT_ID, body.clone()), (RECEIPT_ID, body)]);
    let receipt_seq = decision(&rt.state.model.feed, RECEIPT_ID).seq;
    common::resolve(&mut rt, receipt_seq);
    assert!(rt.find(&send).is_none());
    assert!(!rt.state.replies.contains_key(RECEIPT_ID));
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
                "subject": "Ship v2.4", "agent": "domo", "subtitle": "app · production", "chatSettles": false,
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
    assert_eq!(*api.posts.lock().unwrap(), [Request::Send { text: "also bump the version".into(), attachments: vec![] }]);
    assert_eq!(rt.state.composer.text, "");

    press(&mut rt, Key::Text("and the changelog".into()));
    click(&mut rt, "send");
    assert_eq!(api.wire().last().unwrap(), &("/send".to_owned(), serde_json::json!({ "text": "and the changelog" })));
}

#[test]
fn a_receipt_screenshot_shows_inline_and_opens_its_file() {
    let (mut rt, api) = runtime_with(domo::with_artifacts);
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures");
    let shot = rt.presented("artifact:task:c57a3762:0").expect("the screenshot is drawn").0;
    let (w, h) = (shot[2], shot[3]);
    assert!(h > 100.0 && h <= 220.0, "a thumbnail, at most 220 pt tall: {w}x{h}");
    assert!((w / h - 800.0 / 520.0).abs() < 0.02, "the image keeps its shape: {w}x{h}");
    let texts: Vec<String> = rt.elements().iter().filter_map(|e| e.text.clone()).collect();
    assert!(texts.iter().any(|t| t == "image unavailable"), "a missing file says so instead of breaking the card");

    click(&mut rt, "artifact:task:c57a3762:0");
    click(&mut rt, "artifact:task:c57a3762:2");
    assert_eq!(
        *api.opened.lock().unwrap(),
        [fixtures.join("shot.png").display().to_string(), fixtures.join("checks.log").display().to_string()]
    );
    assert!(api.wire().is_empty(), "opening a file asks nothing of domod");
}

#[test]
fn show_receipt_on_a_task_brings_its_card_into_view_in_chat() {
    let (mut rt, _) = runtime_with(|s| {
        domo::busy(s);
        s.page = domo::ui::Page::Tasks;
    });
    click(&mut rt, "expand:task:c57a3762");
    click(&mut rt, "receipt:task:c57a3762");
    common::settle(&mut rt);
    assert_eq!(rt.state.page, domo::ui::Page::Chat);
    let receipt_seq = rt
        .state
        .model
        .feed
        .iter()
        .find(|i| i.decision().is_some_and(|d| d.task_id.as_deref() == Some("task:c57a3762")))
        .expect("receipt item")
        .seq;
    let (rect, _) = rt.presented(&format!("item:{receipt_seq}")).expect("the receipt card is drawn");
    let viewport = rt.presented("viewport").expect("the chat viewport").0;
    assert!(rect[1] >= viewport[1] - 1.0 && rect[1] < viewport[1] + viewport[3], "the card's top is on screen: {rect:?} in {viewport:?}");
}

#[test]
fn show_receipt_reaches_a_card_older_than_the_chat_draws() {
    let (mut rt, _) = runtime_with(|s| {
        domo::busy(s);
        // 250 later messages push the receipt card out of the newest 200.
        for seq in 100..350u64 {
            let item = serde_json::json!({ "seq": seq, "at": 0, "kind": "user", "body": format!("message {seq}"), "data": null, "origin": null, "resolved": false });
            s.apply(domo::protocol::ServerEvent::Feed { item: serde_json::from_value(item).unwrap() });
        }
        s.page = domo::ui::Page::Tasks;
    });
    let receipt_seq = rt
        .state
        .model
        .feed
        .iter()
        .find(|i| i.decision().is_some_and(|d| d.task_id.as_deref() == Some("task:c57a3762")))
        .expect("receipt item")
        .seq;
    click(&mut rt, "expand:task:c57a3762");
    click(&mut rt, "receipt:task:c57a3762");
    common::settle(&mut rt);
    let (rect, _) = rt.presented(&format!("item:{receipt_seq}")).expect("the receipt card is drawn");
    let viewport = rt.presented("viewport").expect("the chat viewport").0;
    assert!(rect[1] >= viewport[1] - 1.0 && rect[1] < viewport[1] + viewport[3], "the card's top is on screen: {rect:?} in {viewport:?}");
}

#[test]
fn a_decided_receipt_has_nothing_to_show_in_chat() {
    let (mut rt, _) = runtime_with(|s| {
        domo::busy(s);
        for item in s.model.feed.iter_mut().filter(|i| i.decision().is_some_and(|d| d.task_id.as_deref() == Some("task:c57a3762"))) {
            item.resolved = true;
        }
        s.page = domo::ui::Page::Tasks;
    });
    click(&mut rt, "expand:task:c57a3762");
    assert!(rt.find("receipt:task:c57a3762").is_none(), "a decided card is one line in Chat; the task card already holds the receipt");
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
    assert!(common::texts(&rt).iter().any(|t| t == "3 runs · 2 commits"), "opened, its runs and commits");
    let label =
        |rt: &mut Runtime<Ui>, key: &str| rt.elements().iter().find(|e| e.key.as_deref() == Some(key)).and_then(|e| e.label.clone());
    assert_eq!(label(&mut rt, "stop:task:9b1c04aa").as_deref(), Some("Stop"));

    let (w, h, px) = render(&mut rt);
    write_png(&std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("a9-tasks-live.png"), w, h, &px).unwrap();

    click(&mut rt, "stop:task:9b1c04aa");
    assert_eq!(api.wire(), [("/tasks/task:9b1c04aa/discard".to_owned(), serde_json::json!({}))]);

    // The list keeps every card open, with Discard for a task between runs.
    click(&mut rt, "tasks-view/segment1");
    assert_eq!(label(&mut rt, "stop:task:c57a3762").as_deref(), Some("Discard"), "a task between runs is discarded, not stopped");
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
fn a_receipt_shows_what_the_commit_touched_and_opens_a_check_s_output_on_click() {
    for page in [domo::ui::Page::Chat, domo::ui::Page::Tasks] {
        let (mut rt, api) = runtime_with(domo::busier_receipt);
        rt.update(move |s, _| s.page = page);
        common::settle(&mut rt);
        if page == domo::ui::Page::Tasks {
            click(&mut rt, "expand:task:c57a3762");
        }
        let texts = |rt: &mut Runtime<Ui>| rt.elements().iter().filter_map(|e| e.text.clone()).collect::<Vec<String>>();
        let shown = texts(&mut rt);
        assert!(shown.iter().any(|t| t == "4 files changed"), "{page:?}: the diffstat line");
        assert!(shown.iter().any(|t| t == "+58 −9"), "{page:?}: its line counts");
        assert!(!shown.iter().any(|t| t == "docs/feed-latency.png"), "{page:?}: files stay folded");
        assert!(!shown.iter().any(|t| t.contains("2 pass")), "{page:?}: output stays folded");

        assert!(!shown.iter().any(|t| t == "has feature"), "{page:?}: checks stay folded");

        click(&mut rt, "diff:task:c57a3762");
        click(&mut rt, "checks:task:c57a3762");
        assert!(texts(&mut rt).iter().any(|t| t == "Clean merge into main"), "{page:?}: the merge preflight");
        click(&mut rt, "log:task:c57a3762:0");
        let shown = texts(&mut rt);
        assert!(shown.iter().any(|t| t == "docs/feed-latency.png"), "{page:?}: a touched file");
        assert!(shown.iter().any(|t| t == "binary"), "{page:?}: a binary file has no line counts");
        assert!(shown.iter().any(|t| t.contains("2 pass")), "{page:?}: the check's output");

        click(&mut rt, "log:task:c57a3762:0");
        assert!(!texts(&mut rt).iter().any(|t| t.contains("2 pass")), "{page:?}: a second click folds it");
        assert!(api.wire().is_empty(), "{page:?}: unfolding asks nothing of domod");
    }
}

#[test]
fn a_check_that_passed_silently_has_nothing_to_unfold() {
    let (mut rt, _) = fixture_runtime();
    click(&mut rt, "checks:task:c57a3762");
    assert!(common::texts(&rt).iter().any(|t| t == "has feature"), "the check row is shown");
    assert!(rt.elements().iter().all(|e| e.key.as_deref() != Some("log:task:c57a3762:0")), "\"exit 0\" is not worth a click");
}

#[test]
fn stale_base_shows_commits_ahead_and_in_review_task_offers_open_pr_link() {
    let (mut rt, _) = runtime_with(|s| {
        s.load_fixture();
        // Mark the ready_to_merge task's pulse as 2 commits behind base.
        if let Some(t) = s.model.tasks.iter_mut().find(|t| t.status == domo::protocol::TaskStatus::ReadyToMerge)
            && let Some(p) = t.pulse.as_mut()
        {
            p.base_ahead = Some(2);
        }
        // Add an in_review task with a PR URL.
        s.model.tasks.push(
            serde_json::from_value(serde_json::json!({
                "id": "task:pr420000", "repo": "app", "title": "PR review task",
                "status": "in_review", "branch": "domo/pr420000",
                "prUrl": "https://github.com/org/app/pull/42",
                "updatedAt": 1.0, "worker": "coder-2",
                "pulse": { "runs": 2, "commits": 1 }
            }))
            .unwrap(),
        );
    });
    assert!(common::texts(&rt).iter().any(|t| t == "base +2 commits"), "receipt shows stale-base indicator");

    click(&mut rt, "page-tasks");
    let shown = common::texts(&rt);
    assert!(shown.iter().any(|t| t == "In review"), "Tasks shows in review in {shown:?}");
    click(&mut rt, "expand:task:pr420000");
    assert_button(&rt, "pr:task:pr420000", "View PR", true);
    click(&mut rt, "pr:task:pr420000");
    assert_eq!(rt.take_url_requests(), ["https://github.com/org/app/pull/42"]);
    click(&mut rt, "tasks-view/segment1");
    assert_button(&rt, "pr:task:pr420000", "View PR", true);
}

#[test]
fn a_failed_check_stays_in_sight_while_the_rest_fold() {
    let (mut rt, _) = runtime_with(|s| {
        s.load_fixture();
        let task = s.model.tasks.iter_mut().find(|t| t.id == "task:c57a3762").unwrap();
        task.receipt["checks"].as_array_mut().unwrap().push(serde_json::json!({
            "name": "lint", "passed": false, "summary": "1 error", "durationMs": 1500
        }));
        s.page = domo::ui::Page::Tasks;
    });
    click(&mut rt, "expand:task:c57a3762");
    let shown = common::texts(&rt);
    assert!(shown.iter().any(|t| t == "1 of 2 checks failed · clean merge into main"), "{shown:?}");
    assert!(shown.iter().any(|t| t == "lint"), "the failure is listed while folded");
    assert!(!shown.iter().any(|t| t == "has feature"), "the passing check folds away");
    click(&mut rt, "log:task:c57a3762:1");
    assert!(common::texts(&rt).iter().any(|t| t == "1 error"), "the failure's output keeps its own index");
}

#[test]
fn a_receipt_left_from_before_a_rework_says_so_on_the_tasks_page() {
    let (mut rt, _) = runtime_with(|s| {
        s.load_fixture();
        let task = s.model.tasks.iter_mut().find(|t| t.id == "task:c57a3762").unwrap();
        task.status = domo::protocol::TaskStatus::Active;
        s.page = domo::ui::Page::Tasks;
    });
    click(&mut rt, "expand:task:c57a3762");
    let shown = common::texts(&rt);
    assert!(shown.iter().any(|t| t == "Before rework · 1 check passed · clean merge into main"), "{shown:?}");
}
