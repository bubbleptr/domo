//! The Inbox page: an email-like queue of unresolved approvals, questions, receipts, standalone decisions,
//! and undismissed failure alerts, synced with Chat and Tasks.

mod common;

use common::{assert_button, click, render, resolve, runtime_themed, runtime_with, settle, texts};
use domo::protocol::{ServerEvent, StateSnapshot};
use domo::ui::{Page, Ui};
use rune::render::write_png;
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
fn sidebar_counts_open_decisions_and_undismissed_failures_and_inbox_renders_them_all() {
    let (mut rt, api) = runtime_with(domo::inbox_scene);
    // 4 open decisions (call:b1, receipt, call:q1, custom:deploy-1) + 1 dead task alert (task:dead0001).
    assert!(texts_in(&rt, "page-inbox").iter().any(|t| t == "5"), "{:?}", texts_in(&rt, "page-inbox"));

    for key in [
        "inbox-decision:call:b1",
        "inbox-decision:receipt:task:c57a3762:2349f56f2595",
        "inbox-decision:call:q1",
        "inbox-decision:custom:deploy-1",
        "inbox-dead:task:dead0001",
    ] {
        assert!(rt.find(key).is_some(), "missing {key}");
    }

    let (w, h, px) = render(&mut rt);
    write_png(&std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("inbox.png"), w, h, &px).unwrap();

    // Standalone (taskId == null) decisions settle straight from Inbox, disabling buttons until resolved.
    reveal(&mut rt, "approve:custom:deploy-1");
    click(&mut rt, "approve:custom:deploy-1");
    api.assert_decisions(&[("custom:deploy-1", json!({ "outcome": "approve" }))]);
    assert_button(&rt, "approve:custom:deploy-1", "Working…", false);
    assert_button(&rt, "deny:custom:deploy-1", "Hold", false);
    api.answer(&mut rt, Ok((200, json!({ "status": "answered" }))));

    let seq_custom = rt.state.model.feed.iter().find(|f| f.decision().is_some_and(|d| d.id == "custom:deploy-1")).unwrap().seq;
    let seq_q1 = rt.state.model.feed.iter().find(|f| f.decision().is_some_and(|d| d.id == "call:q1")).unwrap().seq;
    resolve(&mut rt, seq_custom);
    assert!(rt.find("inbox-decision:custom:deploy-1").is_none());

    // Question replies inline from Inbox, show errors on failure, and keep the draft for retry.
    reveal(&mut rt, "reply-input:call:q1");
    rt.state.replies.insert("call:q1".into(), rune::TextEdit::new("Markdown"));
    settle(&mut rt);
    click(&mut rt, "reply:call:q1");
    let reply_body = json!({ "outcome": "reply", "text": "Markdown" });
    api.assert_decisions(&[
        ("custom:deploy-1", json!({ "outcome": "approve" })),
        ("call:q1", reply_body.clone()),
    ]);
    assert_button(&rt, "reply:call:q1", "Working…", false);
    api.answer(&mut rt, Err("Connection lost".into()));
    assert!(texts(&rt).iter().any(|t| t == "Connection lost"));
    assert_button(&rt, "reply:call:q1", "Send", true);

    click(&mut rt, "reply:call:q1");
    api.assert_decisions(&[
        ("custom:deploy-1", json!({ "outcome": "approve" })),
        ("call:q1", reply_body.clone()),
        ("call:q1", reply_body),
    ]);
    api.answer(&mut rt, Ok((200, json!({ "status": "answered" }))));
    resolve(&mut rt, seq_q1);
    assert!(rt.find("inbox-decision:call:q1").is_none());
    assert!(texts_in(&rt, "page-inbox").iter().any(|t| t == "3"), "{:?}", texts_in(&rt, "page-inbox"));
}

#[test]
fn dead_alerts_link_to_tasks_and_dismiss_persistently() {
    let (mut rt, _) = runtime_with(domo::inbox_scene);
    reveal(&mut rt, "inbox-task:task:dead0001");
    click(&mut rt, "inbox-task:task:dead0001");
    assert_eq!(rt.state.page, Page::Tasks);
    assert!(rt.state.unfolded.contains("expand:task:dead0001"));

    click(&mut rt, "page-inbox");
    reveal(&mut rt, "inbox-dismiss:task:dead0001");
    click(&mut rt, "inbox-dismiss:task:dead0001");
    assert!(rt.find("inbox-dead:task:dead0001").is_none());
    assert!(domo::prefs::dismissed(&rt.state.prefs).contains("task:dead0001"));
    assert!(texts_in(&rt, "page-inbox").iter().any(|t| t == "4"));
}

#[test]
fn view_in_chat_jumps_to_feed_item_while_older_open_decisions_still_render() {
    let (mut rt, api) = runtime_with(|s| {
        let snap: StateSnapshot = serde_json::from_value(serde_json::json!({
            "feed": [{
                "seq": 300, "at": 1000, "kind": "notice", "body": "Recent notice", "data": null, "origin": null, "resolved": false
            }],
            "openDecisions": [
                {
                    "seq": 12, "at": 500, "kind": "decision", "body": "Old approval", "origin": null, "resolved": false,
                    "data": {
                        "id": "call:old", "kind": "call", "tag": "Approval", "tone": "attention",
                        "subject": "Old task", "agent": "coder-1", "taskId": "task:old1", "repo": "app",
                        "offers": { "approve": { "label": "Allow" }, "deny": { "label": "Deny" } }, "chatSettles": false,
                        "evidence": { "kind": "call", "callKind": "approval", "tool": "bash", "args": { "command": "ls" } }
                    }
                },
                {
                    "seq": 301, "at": 1100, "kind": "decision", "body": "New approval", "origin": null, "resolved": false,
                    "data": {
                        "id": "call:new", "kind": "call", "tag": "Approval", "tone": "attention",
                        "subject": "New task", "agent": "coder-2", "taskId": "task:new1", "repo": "app",
                        "offers": { "approve": { "label": "Allow" }, "deny": { "label": "Deny" } }, "chatSettles": false,
                        "evidence": { "kind": "call", "callKind": "approval", "tool": "bash", "args": { "command": "pwd" } }
                    }
                }
            ],
            "tasks": [],
            "typing": ""
        })).unwrap();
        s.load(snap);
        s.apply(ServerEvent::Feed {
            item: serde_json::from_value(serde_json::json!({
                "seq": 301, "at": 1100, "kind": "decision", "body": "New approval", "origin": null, "resolved": false,
                "data": {
                    "id": "call:new", "kind": "call", "tag": "Approval", "tone": "attention",
                    "subject": "New task", "agent": "coder-2", "taskId": "task:new1", "repo": "app",
                    "offers": { "approve": { "label": "Allow" }, "deny": { "label": "Deny" } }, "chatSettles": false,
                    "evidence": { "kind": "call", "callKind": "approval", "tool": "bash", "args": { "command": "pwd" } }
                }
            })).unwrap(),
        });
        s.page = Page::Inbox;
    });

    assert!(rt.find("inbox-decision:call:old").is_some(), "old decision outside feed window still shows");
    assert!(rt.find("inbox-chat:call:old").is_none(), "not in feed yet, so no View in Chat button");
    assert!(rt.find("inbox-chat:call:new").is_some(), "present in feed, offers View in Chat");

    // Settling an out-of-feed decision clears pending state once Resolved drops it from openDecisions.
    click(&mut rt, "approve:call:old");
    api.assert_decisions(&[("call:old", json!({ "outcome": "approve" }))]);
    assert_button(&rt, "approve:call:old", "Working…", false);
    assert_button(&rt, "approve:call:new", "Allow", false);
    api.answer(&mut rt, Ok((200, json!({ "status": "answered" }))));
    resolve(&mut rt, 12);
    assert!(rt.find("inbox-decision:call:old").is_none());
    assert_button(&rt, "approve:call:new", "Allow", true);

    click(&mut rt, "inbox-chat:call:new");
    assert_eq!(rt.state.page, Page::Chat);
    assert!(rt.presented("item:301").is_some());
}

#[test]
fn empty_inbox_renders_inbox_zero_in_both_themes() {
    for dark in [true, false] {
        let (rt, _) = runtime_themed(|s| {
            s.conn = domo::ui::Conn::Up;
            s.page = Page::Inbox;
        }, dark);
        assert!(rt.find("inbox-empty").is_some(), "dark={dark}");
        assert!(texts(&rt).iter().any(|t| t.contains("All caught up")), "dark={dark}");

        let (paper, _) = runtime_themed(|s| {
            s.conn = domo::ui::Conn::Up;
            s.page = Page::Inbox;
            s.theme = domo::design::ThemePreset::WarmPaper;
        }, dark);
        assert!(paper.find("inbox-empty-editorial").is_some(), "paper dark={dark}");
        assert!(paper.find("inbox-empty").is_some(), "paper dark={dark}");
    }
}
