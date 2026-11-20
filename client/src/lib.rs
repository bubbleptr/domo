//! `domo`, the native window of Domo (spec §5): a thin client of the daemon `domod` over its local socket.

pub mod api;
pub mod attachments;
pub mod design;
pub mod domod;
pub mod http;
pub mod images;
pub mod link;
pub mod markdown;
pub mod model;
pub mod prefs;
pub mod protocol;
pub mod settings;
pub mod shell;
pub mod summon;
pub mod ui;

use std::path::PathBuf;

/// `$DOMO_HOME/domo.sock`, or `~/.domo/domo.sock`.
pub fn socket_path() -> PathBuf {
    domod::home().join("domo.sock")
}

/// The window's default size, and the smallest it can be made (a remembered frame from before the sidebar is narrower).
pub const SIZE: (f32, f32) = (900.0, 720.0);
pub const MIN_SIZE: (f32, f32) = (640.0, 480.0);

pub fn spec() -> rune::AppSpec<ui::Ui> {
    rune::AppSpec {
        scenes: &[
            ("fixture", |s| s.load_fixture()),
            ("busy", busy),
            ("receipt-image", receipt_image),
            ("receipt-unfolded", receipt_unfolded),
            ("markdown", markdown_chat),
            ("attachments", attachments_chat),
            ("tasks", |s| {
                s.load_fixture();
                s.page = ui::Page::Tasks;
            }),
            ("tasks-live", |s| {
                live_tasks(s);
                s.page = ui::Page::Tasks;
            }),
            ("tasks-board", |s| {
                board_tasks(s);
                s.page = ui::Page::Tasks;
                s.unfolded.insert("expand:task:f20c258b".into());
            }),
            ("inbox", inbox_scene),
            ("inbox-empty", |s| {
                s.conn = ui::Conn::Up;
                s.page = ui::Page::Inbox;
            }),
            ("schedules", schedules_scene),
            ("schedules-empty", |s| {
                s.conn = ui::Conn::Up;
                s.page = ui::Page::Schedules;
            }),
            ("browsing", browsing),
            ("settings", settings_scene),
            ("settings-computer", |s| settings_at(s, settings::Category::Computer)),
            ("settings-repos", |s| settings_at(s, settings::Category::Repositories)),
            ("settings-permissions", |s| settings_at(s, settings::Category::Permissions)),
            ("settings-vault", |s| settings_at(s, settings::Category::Vault)),
            ("settings-errors", settings_errors),
            ("agents", agents_scene),
            ("setup", |s| {
                agents_scene(s);
                s.settings.setup = Some("No config at /Users/me/.domo/config.json".into());
            }),
            ("settings-select", |s| {
                settings_at(s, settings::Category::Permissions);
                if let Some(d) = s.settings.draft.as_mut() {
                    d.roles[3] = settings::RoleDraft { enabled: true, provider: "openai".into(), model_id: "gpt-5-mini".into(), key_env: rune::TextEdit::new("") };
                }
                s.open_select = Some("provider-3".into());
            }),
            ("agents-codex", agents_codex),
            ("codex-approvals", codex_approvals),
            ("agents-select", |s| {
                agents_scene(s);
                if let Some(d) = s.settings.draft.as_mut()
                    && let Some(tm) = d.teammates.first_mut()
                {
                    tm.model_picker.step(rune_kit::ComboboxEvent::Toggle { current: None });
                }
            }),
            ("design-system", design_system),
            ("paper-chat", paper_chat),
            ("paper-welcome", paper_welcome),
            ("paper-tasks", |s| {
                live_tasks(s);
                s.page = ui::Page::Tasks;
                s.theme = design::ThemePreset::WarmPaper;
            }),
            ("paper-tasks-empty", |s| {
                s.conn = ui::Conn::Up;
                s.page = ui::Page::Tasks;
                s.theme = design::ThemePreset::WarmPaper;
            }),
            ("paper-agents", |s| {
                agents_scene(s);
                s.theme = design::ThemePreset::WarmPaper;
            }),
            ("paper-inbox", |s| {
                inbox_scene(s);
                s.theme = design::ThemePreset::WarmPaper;
            }),
            ("paper-inbox-empty", |s| {
                s.conn = ui::Conn::Up;
                s.page = ui::Page::Inbox;
                s.theme = design::ThemePreset::WarmPaper;
            }),
            ("paper-schedules", |s| {
                schedules_scene(s);
                s.theme = design::ThemePreset::WarmPaper;
            }),
            ("paper-schedules-empty", |s| {
                s.conn = ui::Conn::Up;
                s.page = ui::Page::Schedules;
                s.theme = design::ThemePreset::WarmPaper;
            }),
            ("paper-gallery", paper_gallery),
        ],
        setup: Some(|s, waker| s.images.set_waker(waker)),
        // SF Pro (macOS "System Font") for prose, SF Mono for facts; bundled Inter where SF is absent.
        families: ("System Font, Inter", "ui-monospace"),
        min_size: Some(MIN_SIZE),
        on_key: Some(shell::on_key),
        poll: Some(|s, _, tx| s.poll_schedules(tx)),
        ..rune::AppSpec::new("Domo", SIZE, offline, shell::view)
    }
}

/// The state of a run with no daemon behind it (headless renders and scenes).
pub fn offline() -> ui::Ui {
    ui::Ui::new(std::sync::Arc::new(api::NoApi), socket_path().display().to_string())
}

/// The design system's living headless gallery (tokens, semantic tones, primitives, and cards).
pub fn design_system(s: &mut ui::Ui) {
    s.conn = ui::Conn::Up;
    s.sidebar = s.sidebar.collapsed();
    s.gallery = true;
}

/// The design system gallery rendered in the `WarmPaper` editorial theme.
pub fn paper_gallery(s: &mut ui::Ui) {
    design_system(s);
    s.theme = design::ThemePreset::WarmPaper;
}

/// The main chat fixture rendered in the `WarmPaper` editorial theme.
pub fn paper_chat(s: &mut ui::Ui) {
    s.load_fixture();
    s.theme = design::ThemePreset::WarmPaper;
}

/// An empty chat screen showcasing the `WarmPaper` editorial desk illustration.
pub fn paper_welcome(s: &mut ui::Ui) {
    s.conn = ui::Conn::Up;
    s.theme = design::ThemePreset::WarmPaper;
}

/// The fixture plus what it lacks: a question card, domo mid-reply and a receipt's "Send back…" note open.
pub fn busy(s: &mut ui::Ui) {
    s.load_fixture();
    let question = serde_json::json!({
        "seq": 6, "at": 0, "kind": "decision", "body": "Should the feature file be **Markdown** or plain text?", "origin": null, "resolved": false,
        "data": {
            "id": "call:q1", "kind": "call", "tag": "Question", "tone": "active", "subject": "Add feature file",
            "agent": "coder-1", "taskId": "task:c57a3762", "repo": "app", "subtitle": "app · coder-1",
            "offers": { "reply": { "label": "Send" } }, "chatSettles": true,
            "evidence": { "kind": "generic", "summary": "Should the feature file be **Markdown** or plain text?" }
        }
    });
    s.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(question).expect("question item") });
    let long = serde_json::json!({
        "seq": 7, "at": 0, "kind": "decision", "body": "Clean build: bash rm", "origin": null, "resolved": false,
        "data": {
            "id": "call:b2", "kind": "call", "tag": "Approval", "tone": "attention", "subject": "Clean build",
            "agent": "coder-2", "taskId": "task:f20c258b", "repo": "app", "subtitle": "app · coder-2",
            "offers": { "approve": { "label": "Allow" }, "deny": { "label": "Deny" } }, "chatSettles": false,
            "evidence": { "kind": "call", "callKind": "approval", "tool": "bash",
                          "args": { "command": "rm -rf /Users/me/code/app/.domo/worktrees/task-f20c258b/build/intermediates/generated/cache-0123456789abcdef" } }
        }
    });
    s.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(long).expect("long approval") });
    let reply = "Both tasks are moving. **Add feature file** passed its checks and can merge whenever you like; **Clean build** is waiting on your approval for a `rm -rf` inside its own worktree, which is safe to allow.";
    s.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(serde_json::json!({
        "seq": 8, "at": 0, "kind": "domo", "body": reply, "data": null, "origin": null, "resolved": false
    })).expect("domo item") });
    s.conn = ui::Conn::Down;
    s.sock = "/Users/someone-with-a-long-name/Library/Application Support/domo/home/domo.sock".into();
    s.apply(protocol::ServerEvent::Typing { delta: "Merging `domo/c57a3762` now".into() });
    s.reply_open = Some("receipt:task:c57a3762:2349f56f2595".into());
}

/// A traceback pasted by the user and domo's Markdown answer: a code block, a nested list, a web and a file link.
pub fn markdown_chat(s: &mut ui::Ui) {
    chat_with(s, serde_json::json!([]));
}

/// [`markdown_chat`] with a screenshot and a log attached to the traceback: issue #11's "done looks like".
pub fn attachments_chat(s: &mut ui::Ui) {
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures");
    chat_with(s, serde_json::json!([
        { "id": "5f0c1a2b3c4d5e6f", "name": "Pasted image.png", "mime": "image/png", "size": 48213 },
        { "id": "0a1b2c3d4e5f6071", "name": "build.log", "mime": "text/plain", "size": 2311 },
    ]));
    // The next message's files: a screenshot that is in, a log still uploading.
    let shot = s.staging.start("Pasted image.png");
    s.staging.finish(shot, Ok(protocol::Attachment { id: "6b7c8d9e0f1a2b3c".into(), name: "Pasted image.png".into(), mime: "image/png".into(), size: 48213 }));
    s.staging.start("server.log");
    // What domod would send for `GET /uploads/:id`.
    let png = std::fs::read(fixtures.join("shot.png")).expect("fixtures/shot.png");
    for id in ["5f0c1a2b3c4d5e6f", "6b7c8d9e0f1a2b3c"] {
        s.images.fetched(id, png.clone());
    }
    s.images.wait();
}

fn chat_with(s: &mut ui::Ui, attachments: serde_json::Value) {
    s.load_fixture();
    let traceback = "Why does this fail?\n\nTraceback (most recent call last):\n  File \"daemon/feed.py\", line 12, in recent\n    return rows[limit]\nKeyError: 'seq'";
    let reply = "The *cap* is missing in `recent`; see [the docs](https://example.com/docs) and [feed.py](/Users/me/code/app/daemon/feed.py).\n\n\
                 ```python\ndef recent(limit=50):\n    return feed.recent(limit)\n```\n\n\
                 1. Check the cap\n   - nested step\n2. Then the cursor";
    let items = serde_json::json!([
        { "seq": 6, "at": 0, "kind": "user", "body": traceback, "data": null, "origin": null, "resolved": false, "attachments": attachments },
        { "seq": 7, "at": 0, "kind": "domo", "body": reply, "data": null, "origin": null, "resolved": false },
    ]);
    for item in items.as_array().expect("items") {
        s.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(item.clone()).expect("chat item") });
    }
}

/// The fixture's tasks plus two at work: one editing, one verifying after a failed run.
pub fn live_tasks(s: &mut ui::Ui) {
    s.load_fixture();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
    let mut tasks = s.model.tasks.clone();
    let at_work = serde_json::json!([
        { "id": "task:9b1c04aa", "repo": "app", "title": "Speed up the feed query", "status": "active", "branch": "domo/9b1c04aa", "receipt": null,
          "worker": "coder-1", "createdAt": now - 600_000.0, "updatedAt": now - 30_000.0,
          "pulse": { "runs": 3, "commits": 2, "runStartedAt": now - 150_000.0, "doing": "Editing daemon/src/infra/feed.ts", "lastError": null, "runningOn": "coder-1" } },
        { "id": "task:3f2e7d10", "repo": "app", "title": "Retry the Telegram poll", "status": "verifying", "branch": "domo/3f2e7d10", "receipt": null,
          "worker": "coder-2", "createdAt": now - 900_000.0, "updatedAt": now - 40_000.0,
          "pulse": { "runs": 4, "commits": 1, "runStartedAt": now - 40_000.0, "doing": "Running the checks", "lastError": "provider returned 429: rate limited", "runningOn": "verifier" } },
    ]);
    tasks.extend(serde_json::from_value::<Vec<protocol::TaskView>>(at_work).expect("tasks at work"));
    s.apply(protocol::ServerEvent::Tasks { tasks });
}

/// [`live_tasks`] plus one for each column's other kinds: queued, in review, failed, merged.
pub fn board_tasks(s: &mut ui::Ui) {
    live_tasks(s);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
    let mut tasks = s.model.tasks.clone();
    let more = serde_json::json!([
        { "id": "task:queue001", "repo": "app", "title": "Add dark mode toggle", "status": "queued", "branch": "domo/queue001",
          "worker": null, "createdAt": now - 10_000.0, "updatedAt": now - 10_000.0 },
        { "id": "task:pr420000", "repo": "app", "title": "Cache the repo list", "status": "in_review", "branch": "domo/pr420000",
          "prUrl": "https://github.com/org/app/pull/42", "worker": "coder-2", "updatedAt": now - 300_000.0, "pulse": { "runs": 2, "commits": 1 } },
        { "id": "task:dead0001", "repo": "app", "title": "Rename the feed table", "status": "dead", "branch": "domo/dead0001",
          "updatedAt": now - 3_600_000.0 },
        { "id": "task:merged01", "repo": "app", "title": "Bump the SDK", "status": "merged", "branch": "domo/merged01",
          "prUrl": "https://github.com/org/app/pull/41", "updatedAt": now - 7_200_000.0 },
    ]);
    tasks.extend(serde_json::from_value::<Vec<protocol::TaskView>>(more).expect("board tasks"));
    s.apply(protocol::ServerEvent::Tasks { tasks });
}

/// Inbox filled with every attention kind: an approval, a receipt, a question, a standalone decision, and a failed alert.
pub fn inbox_scene(s: &mut ui::Ui) {
    board_tasks(s);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
    let question = serde_json::json!({
        "seq": 6, "at": now - 60_000.0, "kind": "decision", "body": "Should the feature file be **Markdown** or plain text?", "origin": null, "resolved": false,
        "data": {
            "id": "call:q1", "kind": "call", "tag": "Question", "tone": "active", "subject": "Speed up the feed query",
            "agent": "coder-1", "taskId": "task:9b1c04aa", "repo": "app", "subtitle": "app · coder-1",
            "offers": { "reply": { "label": "Send" } }, "chatSettles": true,
            "evidence": { "kind": "generic", "summary": "Should the feature file be **Markdown** or plain text?" }
        }
    });
    let standalone = serde_json::json!({
        "seq": 7, "at": now - 30_000.0, "kind": "decision", "body": "Ship release v2.4?", "origin": null, "resolved": false,
        "data": {
            "id": "custom:deploy-1", "kind": "release", "tag": "Release", "tone": "active",
            "subject": "Ship v2.4", "agent": "domo", "taskId": null, "repo": null, "subtitle": "app · production", "chatSettles": false,
            "offers": { "approve": { "label": "Ship" }, "deny": { "label": "Hold" } },
            "evidence": {
                "kind": "generic",
                "summary": "All canary metrics are **green**.",
                "rows": [{ "label": "Version", "value": "v2.4.0", "mono": true }]
            }
        }
    });
    s.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(question).expect("question item") });
    s.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(standalone).expect("standalone item") });
    s.page = ui::Page::Inbox;
}

/// Upcoming one-shot reminders and recurring check-ins for the Schedules page.
pub fn schedules_scene(s: &mut ui::Ui) {
    s.load_fixture();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
    let schedules: Vec<protocol::ScheduleView> = serde_json::from_value(serde_json::json!([
        {
            "id": "sched:1a2b3c4d",
            "title": "Check staging deploy",
            "prompt": "Remind me to verify the staging smoke tests after the migration finishes.",
            "kind": "once",
            "nextRunAt": now + 28.0 * 60_000.0,
            "lastFiredAt": null,
            "createdAt": now - 120_000.0
        },
        {
            "id": "sched:5e6f7a8b",
            "title": "Weekday morning brief",
            "prompt": "Summarize open tasks, stalled runs, and PRs waiting on review.",
            "kind": "cron",
            "cadence": "Weekdays at 09:00",
            "tz": "Asia/Shanghai",
            "nextRunAt": now + 14.0 * 3_600_000.0,
            "lastFiredAt": now - 10.0 * 3_600_000.0,
            "createdAt": now - 3.0 * 86_400_000.0
        },
        {
            "id": "sched:9c0d1e2f",
            "title": "Watch CI backlog",
            "prompt": "Notify only if any open PR has failing checks.",
            "kind": "interval",
            "cadence": "Every 2h",
            "nextRunAt": now + 95.0 * 60_000.0,
            "lastFiredAt": null,
            "createdAt": now - 1_500_000.0
        }
    ]))
    .expect("schedules scene");
    s.apply(protocol::ServerEvent::Schedules { schedules });
    s.page = ui::Page::Schedules;
}

/// domo looking at a file before it answers.
pub fn browsing(s: &mut ui::Ui) {
    s.load_fixture();
    s.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(serde_json::json!({
        "seq": 6, "at": 0, "kind": "user", "body": "Where do we retry failed tasks?", "data": null, "origin": null, "resolved": false
    })).expect("user item") });
    s.apply(protocol::ServerEvent::Activity { label: Some("Reading app/daemon/src/app/tasks.ts".into()) });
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
    for item in snapshot.feed.iter_mut().chain(snapshot.open_decisions.iter_mut().flatten()) {
        if item.kind == protocol::FeedKind::Decision && item.data["evidence"]["kind"] == "receipt" {
            item.data["evidence"]["receipt"]["artifacts"] = artifacts.clone();
        }
    }
    s.load(snapshot);
    s.conn = ui::Conn::Up;
}

/// The fixture with its receipt touching more files and a check that printed something, on its card and its task.
pub fn busier_receipt(s: &mut ui::Ui) {
    let mut snapshot: protocol::StateSnapshot = serde_json::from_str(ui::FIXTURE).expect("fixture decodes");
    let busier = |r: &mut serde_json::Value| {
        r["diff"] = serde_json::json!({ "changed": 4, "added": 58, "removed": 9, "files": [
            { "path": "daemon/src/app/feed.ts", "added": 31, "removed": 7 },
            { "path": "daemon/test/feed.test.ts", "added": 27, "removed": 0 },
            { "path": "docs/feed-latency.png", "added": null, "removed": null },
            { "path": "README.md", "added": 0, "removed": 2 },
        ] });
        r["checks"][0]["summary"] =
            "bun test v1.3.12\n\ndaemon/test/feed.test.ts:\n✓ pages older history [4.1ms]\n✓ keeps the cursor across reloads [2.0ms]\n\n 2 pass\n 0 fail".into();
    };
    for item in snapshot.feed.iter_mut().chain(snapshot.open_decisions.iter_mut().flatten()).filter(|i| i.kind == protocol::FeedKind::Decision && i.data["evidence"]["kind"] == "receipt") {
        busier(&mut item.data["evidence"]["receipt"]);
    }
    for task in snapshot.tasks.iter_mut().filter(|t| !t.receipt.is_null()) {
        busier(&mut task.receipt);
    }
    s.load(snapshot);
    s.conn = ui::Conn::Up;
}

/// [`busier_receipt`] with the touched files and the check's output unfolded.
fn receipt_unfolded(s: &mut ui::Ui) {
    busier_receipt(s);
    let task = s
        .model
        .feed
        .iter()
        .filter_map(protocol::FeedItem::decision)
        .find_map(|d| matches!(d.evidence, protocol::DecisionEvidence::Receipt { .. }).then_some(d.task_id).flatten())
        .expect("the fixture has a receipt");
    s.unfolded.insert(format!("diff:{task}"));
    s.unfolded.insert(format!("checks:{task}"));
    s.unfolded.insert(format!("log:{task}:0"));
}

fn receipt_image(s: &mut ui::Ui) {
    with_artifacts(s);
    s.images.wait();
}

pub const SETTINGS_FIXTURE: &str = include_str!("../fixtures/settings.json");

/// The Settings dialog over Chat, with the hand-written `/settings` reply in `fixtures/settings.json`.
pub fn settings_scene(s: &mut ui::Ui) {
    settings_at(s, settings::Category::General);
}

fn settings_at(s: &mut ui::Ui, category: settings::Category) {
    s.load_fixture();
    s.settings.loaded(serde_json::from_str(SETTINGS_FIXTURE).expect("settings fixture decodes"));
    s.settings_open = Some(category);
}

/// The Agents page over the same reply, with named teammates: one running, others idle, and verifier running checks.
pub fn agents_scene(s: &mut ui::Ui) {
    live_tasks(s);
    s.settings.loaded(serde_json::from_str(SETTINGS_FIXTURE).expect("settings fixture decodes"));
    let providers = s.settings.providers.clone();
    if let Some(d) = s.settings.draft.as_mut() {
        if let Some(t1) = d.teammates.get_mut(0) {
            t1.description.replace_text("Backend & SQLite");
        }
        if let Some(t2) = d.teammates.get_mut(1) {
            t2.description.replace_text("Daemon & queues");
        }
        d.add_teammate(&providers);
        if let Some(t3) = d.teammates.get_mut(2) {
            t3.name.replace_text("ui-dev");
            t3.description.replace_text("Rune desktop client");
        }
    }
    s.page = ui::Page::Agents;
}

/// Agents with a mixed Pi + Codex roster, signed in with an API key not yet in the Vault.
fn agents_codex(s: &mut ui::Ui) {
    agents_scene(s);
    if let Some(d) = s.settings.draft.as_mut() {
        if let Some(t2) = d.teammates.get_mut(1) {
            t2.runtime = protocol::CoderRuntime::Codex;
            t2.codex_model = Some("gpt-5.5-codex".into());
        }
        d.codex.auth = protocol::CodexAuth::ApiKey;
    }
    s.settings.codex = settings::CodexCheck::Done(protocol::CodexStatus {
        status: protocol::CodexState::Ready,
        detail: None,
        plan: Some("plus".into()),
        models: vec!["gpt-5.5-codex".into(), "gpt-5.5".into()],
        default_model: Some("gpt-5.5-codex".into()),
    });
}

/// Codex's approvals: a command asking for the network and a write outside the worktree, and a patch that moves a file.
fn codex_approvals(s: &mut ui::Ui) {
    s.load_fixture();
    let call = |seq: u64, tool: &str, args: serde_json::Value| {
        let item = serde_json::json!({
            "seq": seq, "at": 1794992400000u64, "kind": "decision", "body": tool, "resolved": false,
            "data": {
                "id": format!("call:c{seq}"), "kind": "call", "tag": "Approval", "tone": "attention",
                "subject": "Clean build", "agent": "codex-1", "repo": "app", "subtitle": "app · codex-1",
                "offers": { "approve": { "label": "Allow" }, "deny": { "label": "Deny" } }, "chatSettles": false,
                "evidence": { "kind": "call", "callKind": "harness", "tool": tool, "args": args }
            }
        });
        protocol::ServerEvent::Feed { item: serde_json::from_value(item).expect("a decision item") }
    };
    s.apply(call(10, "bash", serde_json::json!({
        "command": "bun install",
        "cwd": "/Users/me/.domo-workspaces/app/task-f20c258b",
        "permissions": { "network": { "enabled": true }, "fileSystem": { "write": ["/Users/me/.bun/install/cache"] } }
    })));
    s.apply(call(11, "patch", serde_json::json!({ "paths": ["src/build.rs"], "moves": [{ "from": "src/old.rs", "to": "src/new.rs" }], "sha256": "ab12" })));
}

/// An edited draft that domod refused: errors under their fields, one in the banner.
fn settings_errors(s: &mut ui::Ui) {
    settings_at(s, settings::Category::Repositories);
    let Some(d) = s.settings.draft.as_mut() else { return };
    let site = d.repos[1].id;
    if let Some(e) = d.field(settings::FieldRef::RepoBase(site)) {
        e.replace_text("trunk");
    }
    let errors = vec![
        protocol::SettingsError { path: "repos.site.base".into(), message: "no branch trunk in this repo".into() },
        protocol::SettingsError { path: "repos.app.checks.1.artifacts.0".into(), message: "a path inside the repo".into() },
        protocol::SettingsError { path: "telegram.chatId".into(), message: "not editable here".into() },
    ];
    let (fields, banner) = settings::place(&errors, &d.wire_paths());
    s.settings.errors = fields;
    s.settings.banner = banner;
}
