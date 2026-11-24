//! `domo`, the native window of Domo (spec §5): a thin client of the daemon `domod` over its local socket.

pub mod api;
pub mod artifacts;
pub mod attachments;
pub mod design;
pub mod domod;
pub mod fx;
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

/// Place the native traffic lights inside the shell's inset panel.
pub const WINDOW_CHROME: rune::Chrome = rune::Chrome {
    full_size_content: true,
    traffic_lights: Some((16.0, 25.0)),
    drag_regions: true,
};

pub fn spec() -> rune::AppSpec<ui::Ui> {
    rune::AppSpec {
        scenes: &[
            ("fixture", |s| s.load_fixture()),
            ("chat", markdown_chat),
            ("busy", busy),
            ("thinking", |s| {
                s.load_fixture();
                s.model.activity = Some("Thinking".into());
            }),
            ("task-artifacts", task_artifacts),
            ("artifact-document", artifact_document_scene),
            ("artifact-table", artifact_table_scene),
            ("markdown", markdown_chat),
            ("attachments", attachments_chat),
            ("mermaid", mermaid_chat),
            ("aqua-mermaid", |s| {
                mermaid_chat(s);
                s.theme = design::ThemePreset::Aqua;
            }),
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
            ("settings-vault", |s| settings_at(s, settings::Category::Vault)),
            ("settings-errors", settings_errors),
            ("agents", agents_scene),
            ("setup", |s| {
                agents_scene(s);
                s.settings.setup = Some("No config at /Users/me/.domo/config.json".into());
            }),
            ("agents-codex", agents_codex),
            ("agents-select", |s| {
                agents_scene(s);
                if let Some(d) = s.settings.draft.as_mut()
                    && let Some(tm) = d.teammates.first_mut()
                {
                    tm.model_picker.step(rune_kit::ComboboxEvent::Toggle { current: None });
                }
            }),
            ("design-system", design_system),
            // domo thinks, then streams a reply that lands as its feed item: dump it with `--frames`.
            ("motion-reply", reply_demo),
            ("paper-chat", paper_chat),
            ("paper-welcome", paper_welcome),
            ("paper-offline", |s| {
                paper_welcome(s);
                s.conn = ui::Conn::Down;
            }),
            ("paper-setup", |s| {
                paper_welcome(s);
                s.settings.setup = Some("No config at /Users/me/.domo/config.json".into());
            }),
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
            ("pixel-chat", |s| {
                s.load_fixture();
                s.theme = design::ThemePreset::PixelGlow;
            }),
            ("pixel-busy", |s| {
                busy(s);
                s.conn = ui::Conn::Up;
                s.theme = design::ThemePreset::PixelGlow;
                s.composer = rune::TextEdit::new("Listening…");
                s.fx_cadence_preview = Some(0.95);
            }),
            ("pixel-tasks", |s| {
                board_tasks(s);
                s.page = ui::Page::Tasks;
                s.theme = design::ThemePreset::PixelGlow;
                s.unfolded.insert("expand:task:f20c258b".into());
            }),
            ("aqua-chat", |s| {
                s.load_fixture();
                s.theme = design::ThemePreset::Aqua;
            }),
            ("aqua-busy", |s| {
                busy(s);
                s.theme = design::ThemePreset::Aqua;
                // Words waiting in the composer, so send shows its blue gel.
                s.composer = rune::TextEdit::new("Ship it once the build is green");
            }),
            ("aqua-browsing", |s| {
                browsing(s);
                s.theme = design::ThemePreset::Aqua;
            }),
            ("aqua-reply", |s| {
                reply_demo(s);
                s.theme = design::ThemePreset::Aqua;
            }),
            ("aqua-cjk", |s| {
                cjk_demo(s);
                s.theme = design::ThemePreset::Aqua;
            }),
            ("aqua-tasks", |s| {
                board_tasks(s);
                s.page = ui::Page::Tasks;
                s.theme = design::ThemePreset::Aqua;
                s.unfolded.insert("expand:task:f20c258b".into());
            }),
            ("aqua-inbox", |s| {
                inbox_scene(s);
                s.theme = design::ThemePreset::Aqua;
            }),
            ("aqua-agents", |s| {
                agents_scene(s);
                s.theme = design::ThemePreset::Aqua;
            }),
            ("aqua-settings", |s| {
                settings_errors(s);
                s.theme = design::ThemePreset::Aqua;
            }),
            ("aqua-vault", |s| {
                settings_at(s, settings::Category::Vault);
                s.theme = design::ThemePreset::Aqua;
            }),
            ("aqua-select", |s| {
                agents_scene(s);
                s.theme = design::ThemePreset::Aqua;
                s.open_select = Some("provider-0".into());
            }),
            ("toasts", toasts),
            ("aqua-toasts", |s| {
                toasts(s);
                s.theme = design::ThemePreset::Aqua;
            }),
            ("aqua-schedules", |s| {
                (schedules_scene)(s);
                s.theme = design::ThemePreset::Aqua;
            }),
            ("aqua-gallery", |s| {
                design_system(s);
                s.theme = design::ThemePreset::Aqua;
            }),
            ("pixel-gallery", |s| {
                design_system(s);
                s.theme = design::ThemePreset::PixelGlow;
            }),
        ],
        setup: Some(|s, waker| s.images.set_waker(waker)),
        // SF Pro (macOS "System Font") for prose, SF Mono for facts; bundled Inter where SF is absent.
        families: ("System Font, Inter", "ui-monospace"),
        min_size: Some(MIN_SIZE),
        on_key: Some(shell::on_key),
        poll: Some(|s, clock, tx| s.poll_demo(clock, tx) | s.poll_schedules(tx) | s.poll_notice(tx)),
        ..rune::AppSpec::new("Domo", SIZE, offline, shell::view)
    }
}

/// The fixture, then domod's events for one reply on the run's clock ([`ui::Ui::demo`]): domo reads a file, streams
/// its answer in three deltas, and sends it.
pub fn reply_demo(s: &mut ui::Ui) {
    s.load_fixture();
    demo_reply(s, ["Retries live in ", "`daemon/src/app/tasks.ts`: a failed task goes back ", "to the queue with backoff."]);
}

/// [`reply_demo`] in Chinese: a user message and a Markdown reply, to check CJK glyphs and their reveal.
pub fn cjk_demo(s: &mut ui::Ui) {
    s.load_fixture();
    let seq = s.model.feed.last().map_or(1, |i| i.seq + 1);
    let ask = serde_json::json!({ "seq": seq, "at": 0, "kind": "user", "body": "失败的任务会自动重试吗？重试几次？", "data": null, "origin": null, "resolved": false });
    s.model.feed.push(serde_json::from_value(ask).expect("user item"));
    demo_reply(s, ["会。失败的任务回到**队列**，", "按指数退避重试，逻辑在 `daemon/src/app/tasks.ts`：\n\n", "- 连续失败三次后标记为 `dead`\n- 你可以随时让它继续"]);
}

fn demo_reply(s: &mut ui::Ui, parts: [&str; 3]) {
    use protocol::ServerEvent;
    let seq = s.model.feed.last().map_or(1, |i| i.seq + 1);
    let item = serde_json::json!({ "seq": seq, "at": 0, "kind": "domo", "body": parts.concat(), "data": null, "origin": null, "resolved": false });
    s.demo = [
        (0.3, ServerEvent::Activity { label: Some("Reading app/daemon/src/app/tasks.ts".into()) }),
        (1.3, ServerEvent::Typing { delta: parts[0].into() }),
        (1.45, ServerEvent::Typing { delta: parts[1].into() }),
        (1.6, ServerEvent::Typing { delta: parts[2].into() }),
        (2.4, ServerEvent::Feed { item: serde_json::from_value(item).expect("domo item") }),
        (2.42, ServerEvent::TypingEnd),
    ]
    .into();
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

/// The fixture plus a generic release decision, a domo reply, domod down, and typing in flight.
pub fn busy(s: &mut ui::Ui) {
    s.load_fixture();
    let decision = serde_json::json!({
        "seq": 6, "at": 0, "kind": "decision", "body": "Ship release bundle?", "origin": null, "resolved": false,
        "data": {
            "id": "custom:deploy-long", "kind": "release", "tag": "Release", "tone": "attention", "subject": "Deploy bundle",
            "agent": "coder-2", "taskId": "task:f20c258b", "subtitle": "coder-2",
            "offers": {
                "approve": { "label": "Deploy" },
                "deny": { "label": "Hold" },
                "reply": { "label": "Revise…", "submitLabel": "Send", "optional": true }
            },
            "chatSettles": false,
            "evidence": {
                "kind": "generic",
                "summary": "Ready to ship `/Users/someone/workspaces/agents/coder-2/build/intermediates/generated/bundle-0123456789abcdef`."
            }
        }
    });
    s.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(decision).expect("decision item") });
    let reply = "Both tasks are moving. **Add feature file** finished cleanly; **Clean build** is waiting on your answer in chat.";
    s.apply(protocol::ServerEvent::Feed {
        item: serde_json::from_value(serde_json::json!({
            "seq": 7, "at": 0, "kind": "domo", "body": reply, "data": null, "origin": null, "resolved": false
        }))
        .expect("domo item"),
    });
    s.conn = ui::Conn::Down;
    s.sock = "/Users/someone-with-a-long-name/Library/Application Support/domo/home/domo.sock".into();
    s.apply(protocol::ServerEvent::Typing { delta: "Checking `feature.txt` now".into() });
    s.reply_open = Some("custom:deploy-long".into());
}

/// A traceback pasted by the user and domo's Markdown answer: a code block, a nested list, a web and a file link.
pub fn markdown_chat(s: &mut ui::Ui) {
    chat_with(s, serde_json::json!([]));
}

/// domo answering with a ```` ```mermaid ```` flowchart of a task's lifecycle, drawn in the bubble rather than as code.
pub fn mermaid_chat(s: &mut ui::Ui) {
    s.load_fixture();
    let reply = "A task moves like this:\n\n```mermaid\nflowchart LR\n  Q[Queued] --> A[In progress]\n  A --> R{In review}\n  R -->|accept| D[Done]\n  R -->|rework| A\n```\n\nOnly you can move it to Done.";
    let items = serde_json::json!([
        { "seq": 6, "at": 0, "kind": "user", "body": "How does a task move through the board?", "data": null, "origin": null, "resolved": false },
        { "seq": 7, "at": 0, "kind": "domo", "body": reply, "data": null, "origin": null, "resolved": false },
    ]);
    for item in items.as_array().expect("items") {
        s.apply(protocol::ServerEvent::Feed { item: serde_json::from_value(item.clone()).expect("chat item") });
    }
}

/// [`markdown_chat`] with a screenshot and a log attached to the traceback: issue #11's "done looks like".
pub fn attachments_chat(s: &mut ui::Ui) {
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures");
    chat_with(
        s,
        serde_json::json!([
            { "id": "5f0c1a2b3c4d5e6f", "name": "Pasted image.png", "mime": "image/png", "size": 48213 },
            { "id": "0a1b2c3d4e5f6071", "name": "build.log", "mime": "text/plain", "size": 2311 },
        ]),
    );
    // The next message's files: a screenshot that is in, a log still uploading.
    let shot = s.staging.start("Pasted image.png");
    s.staging.finish(
        shot,
        Ok(protocol::Attachment { id: "6b7c8d9e0f1a2b3c".into(), name: "Pasted image.png".into(), mime: "image/png".into(), size: 48213 }),
    );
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

/// The fixture's tasks plus two active runs: one editing, one running checks after a failed run.
pub fn live_tasks(s: &mut ui::Ui) {
    s.load_fixture();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
    let mut tasks = s.model.tasks.clone();
    let at_work = serde_json::json!([
        { "id": "task:9b1c04aa", "title": "Speed up the feed query", "status": "active",
          "worker": "coder-1", "summary": null, "artifacts": [], "createdAt": now - 600_000.0, "updatedAt": now - 30_000.0,
          "pulse": { "runs": 3, "runStartedAt": now - 150_000.0, "doing": "Editing daemon/src/infra/feed.ts", "lastError": null, "runningOn": "coder-1" } },
        { "id": "task:3f2e7d10", "title": "Retry the feed sync", "status": "active",
          "worker": "coder-2", "summary": null, "artifacts": [], "createdAt": now - 900_000.0, "updatedAt": now - 40_000.0,
          "pulse": { "runs": 4, "runStartedAt": now - 40_000.0, "doing": "Running tests", "lastError": "provider returned 429: rate limited", "runningOn": "coder-2" } },
    ]);
    tasks.extend(serde_json::from_value::<Vec<protocol::TaskView>>(at_work).expect("tasks at work"));
    s.apply(protocol::ServerEvent::Tasks { tasks });
}

/// [`live_tasks`] plus tasks spanning all four columns (`Queued`, `In progress`, `In review`, `Done`).
pub fn board_tasks(s: &mut ui::Ui) {
    live_tasks(s);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
    let mut tasks = s.model.tasks.clone();
    let more = serde_json::json!([
        { "id": "task:queue001", "title": "Add dark mode toggle", "status": "queued",
          "worker": null, "summary": null, "artifacts": [], "createdAt": now - 10_000.0, "updatedAt": now - 10_000.0 },
        { "id": "task:done0001", "title": "Ship release notes", "status": "completed",
          "worker": "coder-2", "summary": "Published changelog for v0.9.", "artifacts": [], "createdAt": now - 1_800_000.0, "updatedAt": now - 1_200_000.0 },
        { "id": "task:dead0001", "title": "Rename the feed table", "status": "dead",
          "worker": "coder-1", "summary": null, "artifacts": [], "updatedAt": now - 3_600_000.0,
          "pulse": { "runs": 3, "runStartedAt": null, "doing": null, "lastError": "exit code 1" } },
        { "id": "task:closed01", "title": "Bump the SDK", "status": "closed",
          "worker": "coder-2", "summary": "Superseded by newer release.", "artifacts": [], "updatedAt": now - 7_200_000.0 },
    ]);
    tasks.extend(serde_json::from_value::<Vec<protocol::TaskView>>(more).expect("board tasks"));
    s.apply(protocol::ServerEvent::Tasks { tasks });
}

/// Inbox filled with a question, a standalone decision, and a failed task alert.
pub fn inbox_scene(s: &mut ui::Ui) {
    board_tasks(s);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
    let standalone = serde_json::json!({
        "seq": 7, "at": now - 30_000.0, "kind": "decision", "body": "Ship release v2.4?", "origin": null, "resolved": false,
        "data": {
            "id": "custom:deploy-1", "kind": "release", "tag": "Release", "tone": "active",
            "subject": "Ship v2.4", "agent": "domo", "taskId": null, "subtitle": "production", "chatSettles": false,
            "offers": { "approve": { "label": "Ship" }, "deny": { "label": "Hold" } },
            "evidence": {
                "kind": "generic",
                "summary": "All canary metrics are **green**.",
                "rows": [{ "label": "Version", "value": "v2.4.0", "mono": true }]
            }
        }
    });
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
    s.apply(protocol::ServerEvent::Feed {
        item: serde_json::from_value(serde_json::json!({
            "seq": 6, "at": 0, "kind": "user", "body": "Where do we retry failed tasks?", "data": null, "origin": null, "resolved": false
        }))
        .expect("user item"),
    });
    s.apply(protocol::ServerEvent::Activity { label: Some("Reading app/daemon/src/app/tasks.ts".into()) });
}

/// A screenshot, a missing screenshot, and a log attached to both domo's chat reply and the completed task.
pub fn with_artifacts(s: &mut ui::Ui) {
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures");
    let artifacts: Vec<protocol::Artifact> = serde_json::from_value(serde_json::json!([
        { "label": "ui: shot.png", "path": fixtures.join("shot.png") },
        { "label": "ui: settings.png", "path": fixtures.join("missing.png") },
        { "label": "checks.log", "path": fixtures.join("checks.log") },
    ]))
    .expect("artifacts decode");
    let mut snapshot: protocol::StateSnapshot = serde_json::from_str(ui::FIXTURE).expect("fixture decodes");
    if let Some(msg) = snapshot.feed.iter_mut().find(|i| i.kind == protocol::FeedKind::Domo) {
        msg.artifacts = artifacts.clone();
    }
    if let Some(task) = snapshot.tasks.iter_mut().find(|t| matches!(t.status, protocol::TaskStatus::InReview | protocol::TaskStatus::Completed)) {
        task.artifacts = artifacts;
    }
    s.load(snapshot);
    s.conn = ui::Conn::Up;
}

fn task_artifacts(s: &mut ui::Ui) {
    with_artifacts(s);
    s.images.wait();
}

pub fn artifact_document_scene(s: &mut ui::Ui) {
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures");
    let v1 = protocol::Artifact {
        id: Some("art:auth-plan".into()),
        rev: Some(1),
        kind: Some(protocol::ArtifactKind::Document),
        label: "Auth Callback Plan".into(),
        path: fixtures.join("plan.md").display().to_string(),
    };
    let v2 = protocol::Artifact {
        id: Some("art:auth-plan".into()),
        rev: Some(2),
        kind: Some(protocol::ArtifactKind::Document),
        label: "Auth Callback Plan".into(),
        path: fixtures.join("plan.md").display().to_string(),
    };
    let tbl = protocol::Artifact {
        id: Some("art:options".into()),
        rev: Some(1),
        kind: Some(protocol::ArtifactKind::Table),
        label: "Stage Options".into(),
        path: fixtures.join("comparison.csv").display().to_string(),
    };
    let mut snapshot: protocol::StateSnapshot = serde_json::from_str(ui::FIXTURE).expect("fixture decodes");
    let base_seq = snapshot.feed.last().map_or(1, |i| i.seq);
    snapshot.feed.push(protocol::FeedItem {
        tasks: Vec::new(),
        seq: base_seq + 1,
        at: 1794992400000.0,
        kind: protocol::FeedKind::Domo,
        body: "Drafted the plan and comparison matrix below.".into(),
        data: serde_json::Value::Null,
        origin: None,
        resolved: false,
        attachments: vec![],
        artifacts: vec![v1, tbl],
        artifact_ref: None,
    });
    snapshot.feed.push(protocol::FeedItem {
        tasks: Vec::new(),
        seq: base_seq + 2,
        at: 1794992405000.0,
        kind: protocol::FeedKind::User,
        body: "Keep the topology concise.".into(),
        data: serde_json::Value::Null,
        origin: None,
        resolved: false,
        attachments: vec![],
        artifacts: vec![],
        artifact_ref: Some(protocol::ArtifactRef {
            id: Some("art:auth-plan".into()),
            rev: Some(1),
            label: "Auth Callback Plan".into(),
            path: fixtures.join("plan.md").display().to_string(),
            kind: Some(protocol::ArtifactKind::Document),
            anchor: Some("Topology".into()),
            excerpt: None,
            comments: Vec::new(),
        }),
    });
    snapshot.feed.push(protocol::FeedItem {
        tasks: Vec::new(),
        seq: base_seq + 3,
        at: 1794992410000.0,
        kind: protocol::FeedKind::Domo,
        body: "Updated the Auth Callback Plan to v2.".into(),
        data: serde_json::Value::Null,
        origin: None,
        resolved: false,
        attachments: vec![],
        artifacts: vec![v2.clone()],
        artifact_ref: None,
    });
    s.load(snapshot);
    s.conn = ui::Conn::Up;
    let doc_path = v2.path.clone();
    s.open_artifact(v2);
    if let Some(artifacts::LoadedArtifact::Document(doc)) = s.artifact_cache.get(&doc_path) {
        let raw = doc.raw.clone();
        let saved_quote = "blocking request path".to_owned();
        let saved_ranges = artifacts::find_quote_ranges(&raw, &saved_quote);
        s.doc_comments.insert(
            doc_path,
            vec![artifacts::DocComment {
                id: 1,
                quote: saved_quote,
                ranges: saved_ranges,
                body: "Mention timeout fallback here".into(),
            }],
        );
        let draft_quote = "Keep existing POST /send callers".to_owned();
        let draft_ranges = artifacts::find_quote_ranges(&raw, &draft_quote);
        s.doc_composer = Some(artifacts::DocCommentDraft {
            quote: draft_quote,
            ranges: draft_ranges,
            editing_id: None,
        });
        s.doc_comment_input = rune::TextEdit::new("Double-check legacy mobile clients");
    }
}

pub fn artifact_table_scene(s: &mut ui::Ui) {
    artifact_document_scene(s);
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures");
    s.open_artifact(protocol::Artifact {
        id: Some("art:options".into()),
        rev: Some(1),
        kind: Some(protocol::ArtifactKind::Table),
        label: "Stage Options".into(),
        path: fixtures.join("comparison.csv").display().to_string(),
    });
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

/// The Agents page over the same reply, with named teammates: one running, others idle.
pub fn agents_scene(s: &mut ui::Ui) {
    live_tasks(s);
    s.settings.loaded(serde_json::from_str(SETTINGS_FIXTURE).expect("settings fixture decodes"));
    s.settings.pi = settings::PiCheck::Done(protocol::PiStatus {
        status: protocol::PiState::Ready,
        detail: None,
        models: vec!["anthropic/claude-sonnet-5-5".into(), "deepseek/deepseek-flash".into(), "radius/balanced".into()],
        default_model: Some("anthropic/claude-sonnet-5-5".into()),
    });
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

/// Every toast at once over Settings: domod down, a save that still owes a restart, and a refusal no field shows.
fn toasts(s: &mut ui::Ui) {
    settings_at(s, settings::Category::General);
    s.conn = ui::Conn::Down;
    s.settings.notice = Some(settings::Notice { title: "Saved".into(), detail: Some("Restart domod to apply.".into()) });
    s.settings.banner = vec!["rollover.maxTokens: not editable here".into()];
    s.settings.restart_pending = true;
}

/// An edited draft that domod refused: errors under their fields, one in an error toast, one on Agents.
fn settings_errors(s: &mut ui::Ui) {
    settings_at(s, settings::Category::Computer);
    let Some(d) = s.settings.draft.as_mut() else { return };
    if let Some(e) = d.field(settings::FieldRef::WorkspacesDir) {
        e.replace_text("/Users/me/.domo/bad");
    }
    let errors = vec![
        protocol::SettingsError { path: "workspacesDir".into(), message: "must be outside ~/.domo".into() },
        protocol::SettingsError { path: "teammates.0.name".into(), message: "reserved name".into() },
        protocol::SettingsError { path: "rollover.maxTokens".into(), message: "not editable here".into() },
    ];
    let (fields, banner) = settings::place(&errors, &d.wire_paths());
    s.settings.errors = fields;
    s.settings.banner = banner;
}
