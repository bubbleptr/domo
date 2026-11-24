//! The Inbox page: an email-like queue of unresolved questions, standalone decisions,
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
    // 2 open decisions (call:q1, custom:deploy-1) + 1 in_review task (task:c57a3762) + 1 dead task alert (task:dead0001).
    assert!(texts_in(&rt, "page-inbox").iter().any(|t| t == "4"), "{:?}", texts_in(&rt, "page-inbox"));

    for key in [
        "inbox-decision:call:q1",
        "inbox-decision:custom:deploy-1",
        "inbox-review:task:c57a3762",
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
    rt.state.replies.insert("call:q1".into(), rune::TextEdit::new("Yes, delete build/"));
    settle(&mut rt);
    click(&mut rt, "reply:call:q1");
    let reply_body = json!({ "outcome": "reply", "text": "Yes, delete build/" });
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
    assert!(texts_in(&rt, "page-inbox").iter().any(|t| t == "2"), "{:?}", texts_in(&rt, "page-inbox"));
}

#[test]
fn review_tasks_stay_in_inbox_until_completed_or_sent_back() {
    let (mut rt, api) = runtime_with(domo::inbox_scene);
    let rev_texts = texts_in(&rt, "inbox-review:task:c57a3762");
    assert!(rev_texts.iter().any(|t| t == "Added feature.txt."), "{rev_texts:?}");
    // No way to clear a delivery without handling it: the card is the reminder for one missed in Chat.
    assert!(rt.find("inbox-read:task:c57a3762").is_none());

    reveal(&mut rt, "inbox-complete:task:c57a3762");
    click(&mut rt, "inbox-complete:task:c57a3762");
    assert_eq!(api.wire(), [("/tasks/task:c57a3762/complete".to_owned(), json!({}))]);

    // Handled anywhere (here, Tasks, or domo after a reply in Chat), the task leaves in_review and the card goes.
    let mut tasks = rt.state.model.tasks.clone();
    tasks.iter_mut().find(|t| t.id == "task:c57a3762").unwrap().status = domo::protocol::TaskStatus::Completed;
    rt.update(move |s, _| s.apply(ServerEvent::Tasks { tasks }));
    settle(&mut rt);
    assert!(rt.find("inbox-review:task:c57a3762").is_none());
    assert!(texts_in(&rt, "page-inbox").iter().any(|t| t == "3"), "{:?}", texts_in(&rt, "page-inbox"));
}

#[test]
fn replying_to_a_review_opens_chat_with_the_task_named_in_the_composer() {
    let (mut rt, _) = runtime_with(domo::inbox_scene);
    reveal(&mut rt, "inbox-reply:task:c57a3762");
    click(&mut rt, "inbox-reply:task:c57a3762");
    assert_eq!(rt.state.page, Page::Chat);
    let draft = rt.state.composer.text.clone();
    assert!(draft.contains("task:c57a3762"), "{draft:?}");
    assert!(rt.elements().into_iter().any(|e| e.focused && e.key.as_deref() == Some("composer")));

    // A draft already in the composer is kept, with the task put in front of it.
    rt.update(|s, _| {
        s.composer = rune::TextEdit::new("looks good but");
        s.show(Page::Inbox);
    });
    settle(&mut rt);
    reveal(&mut rt, "inbox-reply:task:c57a3762");
    click(&mut rt, "inbox-reply:task:c57a3762");
    let draft = rt.state.composer.text.clone();
    assert!(draft.contains("task:c57a3762") && draft.ends_with("looks good but"), "{draft:?}");

    // Replying again swaps the reference instead of stacking a second one.
    rt.update(|s, _| s.show(Page::Inbox));
    settle(&mut rt);
    reveal(&mut rt, "inbox-reply:task:c57a3762");
    click(&mut rt, "inbox-reply:task:c57a3762");
    assert_eq!(rt.state.composer.text, draft);
}

#[test]
fn review_tasks_in_inbox_link_to_tasks() {
    let (mut rt, _) = runtime_with(domo::inbox_scene);
    reveal(&mut rt, "inbox-task:task:c57a3762");
    click(&mut rt, "inbox-task:task:c57a3762");
    assert_eq!(rt.state.page, Page::Tasks);
    assert!(rt.state.unfolded.contains("expand:task:c57a3762"));
}

#[test]
fn show_in_tasks_reopens_a_card_folded_in_the_list() {
    let (mut rt, _) = runtime_with(domo::inbox_scene);
    rt.update(|s, _| {
        s.unfolded.insert("fold:task:c57a3762".into());
    });
    reveal(&mut rt, "inbox-task:task:c57a3762");
    click(&mut rt, "inbox-task:task:c57a3762");
    assert!(!rt.state.unfolded.contains("fold:task:c57a3762"));
}

#[test]
fn dead_alerts_link_to_tasks_and_dismiss_persistently() {
    let (mut rt, _) = runtime_with(domo::inbox_scene);
    let dead_texts = texts_in(&rt, "inbox-dead:task:dead0001");
    assert!(dead_texts.iter().any(|t| t == "Failed three times in a row and stopped."));
    assert!(dead_texts.iter().any(|t| t == "Last run failed: exit code 1"));
    assert!(!dead_texts.iter().any(|t| t.contains("domo/")), "no git branch copy in {dead_texts:?}");

    reveal(&mut rt, "inbox-task:task:dead0001");
    click(&mut rt, "inbox-task:task:dead0001");
    assert_eq!(rt.state.page, Page::Tasks);
    assert!(rt.state.unfolded.contains("expand:task:dead0001"));

    click(&mut rt, "page-inbox");
    reveal(&mut rt, "inbox-dismiss:task:dead0001");
    click(&mut rt, "inbox-dismiss:task:dead0001");
    assert!(rt.find("inbox-dead:task:dead0001").is_none());
    assert!(domo::prefs::dismissed(&rt.state.prefs).contains("task:dead0001"));
    assert!(texts_in(&rt, "page-inbox").iter().any(|t| t == "3"));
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
                    "seq": 12, "at": 500, "kind": "decision", "body": "Old question", "origin": null, "resolved": false,
                    "data": {
                        "id": "call:old", "kind": "call", "tag": "Question", "tone": "active",
                        "subject": "Old task", "agent": "coder-1", "taskId": "task:old1",
                        "offers": { "approve": { "label": "Allow" }, "deny": { "label": "Deny" } }, "chatSettles": false,
                        "evidence": { "kind": "generic", "summary": "Proceed with old task?" }
                    }
                },
                {
                    "seq": 301, "at": 1100, "kind": "decision", "body": "New question", "origin": null, "resolved": false,
                    "data": {
                        "id": "call:new", "kind": "call", "tag": "Question", "tone": "active",
                        "subject": "New task", "agent": "coder-2", "taskId": "task:new1",
                        "offers": { "approve": { "label": "Allow" }, "deny": { "label": "Deny" } }, "chatSettles": false,
                        "evidence": { "kind": "generic", "summary": "Proceed with new task?" }
                    }
                }
            ],
            "tasks": [],
            "typing": ""
        })).unwrap();
        s.load(snap);
        s.apply(ServerEvent::Feed {
            item: serde_json::from_value(serde_json::json!({
                "seq": 301, "at": 1100, "kind": "decision", "body": "New question", "origin": null, "resolved": false,
                "data": {
                    "id": "call:new", "kind": "call", "tag": "Question", "tone": "active",
                    "subject": "New task", "agent": "coder-2", "taskId": "task:new1",
                    "offers": { "approve": { "label": "Allow" }, "deny": { "label": "Deny" } }, "chatSettles": false,
                    "evidence": { "kind": "generic", "summary": "Proceed with new task?" }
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
        assert!(texts(&rt).iter().any(|t| t == "All caught up. Questions, reviews, and alerts will land here."), "dark={dark}");

        let (paper, _) = runtime_themed(|s| {
            s.conn = domo::ui::Conn::Up;
            s.page = Page::Inbox;
            s.theme = domo::design::ThemePreset::WarmPaper;
        }, dark);
        assert!(paper.find("inbox-empty-editorial").is_some(), "paper dark={dark}");
        assert!(paper.find("inbox-empty").is_some(), "paper dark={dark}");
        assert!(texts(&paper).iter().any(|t| t == "Questions, reviews, and alerts will land here."), "paper dark={dark}");
    }
}

#[test]
fn a_task_an_mcp_client_dispatched_says_so_in_inbox_and_tasks() {
    let (mut rt, _) = runtime_with(domo::inbox_scene);
    let mut tasks = rt.state.model.tasks.clone();
    tasks.iter_mut().find(|t| t.id == "task:c57a3762").unwrap().via = Some("mcp".into());
    rt.update(move |s, _| s.apply(ServerEvent::Tasks { tasks }));
    settle(&mut rt);
    let via = |texts: Vec<String>| texts.iter().any(|t| t.contains("via MCP"));
    assert!(via(texts_in(&rt, "inbox-review:task:c57a3762")), "{:?}", texts_in(&rt, "inbox-review:task:c57a3762"));

    rt.update(|s, _| {
        s.show(Page::Tasks);
        s.unfolded.insert("expand:task:c57a3762".into());
    });
    settle(&mut rt);
    assert!(via(texts_in(&rt, "task:task:c57a3762")), "{:?}", texts_in(&rt, "task:task:c57a3762"));
    let others: Vec<String> = rt.state.model.tasks.iter().filter(|t| t.via.is_none()).map(|t| t.id.clone()).collect();
    assert!(!others.is_empty());
    for id in others {
        assert!(!via(texts_in(&rt, &format!("task:{id}"))), "{id} came from domo");
    }
}
