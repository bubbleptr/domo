//! `domo`, the native window of Domo (spec §5): a thin client of the daemon `domod` over its local socket.

pub mod api;
pub mod domod;
pub mod http;
pub mod images;
pub mod link;
pub mod markdown;
pub mod model;
pub mod protocol;
pub mod ui;

use std::path::PathBuf;

/// `$DOMO_HOME/domo.sock`, or `~/.domo/domo.sock`.
pub fn socket_path() -> PathBuf {
    domod::home().join("domo.sock")
}

pub const SIZE: (f32, f32) = (460.0, 760.0);

pub fn spec() -> rune::AppSpec<ui::Ui> {
    rune::AppSpec {
        scenes: &[("fixture", |s| s.load_fixture()), ("busy", busy), ("receipt-image", receipt_image)],
        setup: Some(|s, waker| s.images.set_waker(waker)),
        families: ("Inter", "ui-monospace"),
        ..rune::AppSpec::new("Domo", SIZE, offline, ui::view)
    }
}

/// The state of a run with no daemon behind it (headless renders and scenes).
pub fn offline() -> ui::Ui {
    ui::Ui::new(std::sync::Arc::new(api::NoApi), socket_path().display().to_string())
}

/// The fixture plus what it lacks: a question card, domo mid-reply and a receipt's "Send back…" note open.
fn busy(s: &mut ui::Ui) {
    s.load_fixture();
    let question = serde_json::json!({
        "seq": 6, "at": 0, "kind": "approval", "body": "Should the feature file be **Markdown** or plain text?", "origin": null, "resolved": false,
        "data": { "callId": "q1", "agent": "coder-1", "kind": "question", "tool": "ask_user", "args": {}, "taskId": "task:0e7d1f47", "title": "Add feature file", "repo": "app" }
    });
    s.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(question).expect("question item") });
    let long = serde_json::json!({
        "seq": 7, "at": 0, "kind": "approval", "body": "Clean build: bash rm", "origin": null, "resolved": false,
        "data": { "callId": "b2", "agent": "coder-2", "kind": "approval", "tool": "bash", "taskId": "task:5ae46122", "title": "Clean build", "repo": "app",
                  "args": { "command": "rm -rf /Users/me/code/app/.domo/worktrees/task-5ae46122/build/intermediates/generated/cache-0123456789abcdef" } }
    });
    s.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(long).expect("long approval") });
    let reply = "Both tasks are moving. **Add feature file** passed its checks and can merge whenever you like; **Clean build** is waiting on your approval for a `rm -rf` inside its own worktree, which is safe to allow.";
    s.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(serde_json::json!({
        "seq": 8, "at": 0, "kind": "domo", "body": reply, "data": null, "origin": null, "resolved": false
    })).expect("domo item") });
    s.conn = ui::Conn::Down;
    s.sock = "/Users/someone-with-a-long-name/Library/Application Support/domo/home/domo.sock".into();
    s.apply(protocol::ServerEvent::Typing { delta: "Merging `domo/0e7d1f47` now".into() });
    s.rework = Some("task:0e7d1f47".into());
}

/// A screenshot, a missing screenshot and a log attached to the fixture's receipt.
pub fn with_artifacts(s: &mut ui::Ui) {
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures");
    let artifacts = serde_json::json!([
        { "label": "ui: shot.png", "path": fixtures.join("shot.png") },
        { "label": "ui: settings.png", "path": fixtures.join("missing.png") },
        { "label": "checks.log", "path": fixtures.join("checks.log") },
    ]);
    let mut snapshot: protocol::StateSnapshot = serde_json::from_str(ui::FIXTURE).expect("fixture decodes");
    for item in &mut snapshot.feed {
        if item.kind == protocol::FeedKind::Receipt {
            item.data["receipt"]["artifacts"] = artifacts.clone();
        }
    }
    s.load(snapshot);
    s.conn = ui::Conn::Up;
}

fn receipt_image(s: &mut ui::Ui) {
    with_artifacts(s);
    s.images.wait();
}
