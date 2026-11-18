//! `domo`, the native window of Domo (spec §5): a thin client of the daemon `domod` over its local socket.

pub mod api;
pub mod http;
pub mod link;
pub mod markdown;
pub mod model;
pub mod protocol;
pub mod ui;

use std::path::PathBuf;

/// `$DOMO_HOME/domo.sock`, or `~/.domo/domo.sock`.
pub fn socket_path() -> PathBuf {
    let home = std::env::var_os("DOMO_HOME").map(PathBuf::from).unwrap_or_else(|| {
        let user = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
        user.join(".domo")
    });
    home.join("domo.sock")
}

pub const SIZE: (f32, f32) = (460.0, 760.0);

pub fn spec() -> rune::AppSpec<ui::Ui> {
    rune::AppSpec {
        scenes: &[("fixture", |s| s.load_fixture()), ("busy", busy)],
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
    s.model.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(question).expect("question item") });
    let long = serde_json::json!({
        "seq": 7, "at": 0, "kind": "approval", "body": "Clean build: bash rm", "origin": null, "resolved": false,
        "data": { "callId": "b2", "agent": "coder-2", "kind": "approval", "tool": "bash", "taskId": "task:5ae46122", "title": "Clean build", "repo": "app",
                  "args": { "command": "rm -rf /Users/me/code/app/.domo/worktrees/task-5ae46122/build/intermediates/generated/cache-0123456789abcdef" } }
    });
    s.model.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(long).expect("long approval") });
    let reply = "Both tasks are moving. **Add feature file** passed its checks and can merge whenever you like; **Clean build** is waiting on your approval for a `rm -rf` inside its own worktree, which is safe to allow.";
    s.model.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(serde_json::json!({
        "seq": 8, "at": 0, "kind": "domo", "body": reply, "data": null, "origin": null, "resolved": false
    })).expect("domo item") });
    s.conn = ui::Conn::Down;
    s.sock = "/Users/someone-with-a-long-name/Library/Application Support/domo/home/domo.sock".into();
    s.model.apply(protocol::ServerEvent::Typing { delta: "Merging `domo/0e7d1f47` now".into() });
    s.rework = Some("task:0e7d1f47".into());
}
