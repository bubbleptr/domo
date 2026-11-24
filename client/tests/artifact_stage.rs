//! Headless verification of Notion-style Document inline highlights & popover comments,
//! Table Stage sorting & row selection, revision switching, and anchored feedback.

mod common;

use std::fs;

use common::{SCALE, click, press, render, runtime_with, settle, texts};
use domo::protocol::{
    Artifact, ArtifactComment, ArtifactKind, FeedItem, FeedKind, Request, ServerEvent, StateSnapshot,
};
use domo::ui::{Conn, Ui};
use rune::{Key, Runtime};
use tempfile::TempDir;

fn temp_file(dir: &TempDir, name: &str, content: &str) -> String {
    let path = dir.path().join(name);
    fs::write(&path, content).unwrap();
    path.display().to_string()
}

fn drag_select_text(rt: &mut Runtime<Ui>, snippet: &str) {
    let target = rt
        .elements()
        .into_iter()
        .find(|e| e.text.as_deref().is_some_and(|t| t.contains(snippet)))
        .unwrap_or_else(|| panic!("no text element containing {snippet:?}"))
        .target;
    let [x, y, w, h] = target;
    rt.pointer_down(x + 1.0, y + h / 2.0);
    rt.pointer_move(x + (w - 1.0).max(8.0), y + h / 2.0);
    rt.pointer_up(x + (w - 1.0).max(8.0), y + h / 2.0);
    settle(rt);
}

fn load_with_artifacts(s: &mut Ui, doc_path: String, table_path: String) {
    let mut snapshot: StateSnapshot = serde_json::from_str(domo::ui::FIXTURE).expect("fixture decodes");
    let seq = snapshot.feed.last().map_or(1, |i| i.seq) + 1;
    snapshot.feed.push(FeedItem {
        seq,
        at: 1794992400000.0,
        kind: FeedKind::Domo,
        body: "Here are the plan and cost table.".into(),
        data: serde_json::Value::Null,
        origin: None,
        resolved: false,
        attachments: vec![],
        artifacts: vec![
            Artifact {
                id: Some("art:plan".into()),
                rev: Some(1),
                kind: Some(ArtifactKind::Document),
                label: "Rollout Plan".into(),
                path: doc_path,
            },
            Artifact {
                id: Some("art:matrix".into()),
                rev: Some(1),
                kind: Some(ArtifactKind::Table),
                label: "Option Matrix".into(),
                path: table_path,
            },
        ],
        artifact_ref: None,
    });
    s.load(snapshot);
    s.conn = Conn::Up;
}

#[test]
fn document_stage_drag_select_opens_popover_persists_highlights_and_batches_comments() {
    let dir = TempDir::new().unwrap();
    let doc_v1 = temp_file(
        &dir,
        "plan-v1.md",
        "# Overview\n\nInitial outline for auth callback.\n\n## Topology\n\n```mermaid\nflowchart LR\nA-->B\n```\n\n## Checklist\n\n- Ship P0 cleanly\n",
    );
    let doc_v2 = temp_file(&dir, "plan-v2.md", "# Overview\n\nAsync v2 outline.\n\n## Topology\n\nUpdated flow.\n");
    let csv = temp_file(&dir, "matrix.csv", "Option,Cost\nAlpha,100\nBeta,20\n");

    let (mut rt, api) = runtime_with(Ui::load_fixture);
    rt.update({
        let doc_v1 = doc_v1.clone();
        let csv = csv.clone();
        move |s, _| load_with_artifacts(s, doc_v1, csv)
    });
    settle(&mut rt);
    let msg_seq = rt.state.model.feed.last().unwrap().seq;

    // 1. Click inline Document card in domo's bubble -> Stage docks on the right; comment rail starts closed and can be toggled.
    click(&mut rt, &format!("artifact:msg:{msg_seq}:0"));
    assert!(rt.find("artifact-stage").is_some(), "Stage should open");
    assert!(rt.find("artifact-doc-content").is_some());
    assert!(rt.find("doc-comments-rail").is_none(), "empty comment rail starts hidden");

    click(&mut rt, "doc-comments-toggle");
    assert!(rt.find("doc-comments-rail").is_some(), "toggle button opens right comment rail");
    click(&mut rt, "doc-comments-toggle");
    assert!(rt.find("doc-comments-rail").is_none(), "toggle button closes right comment rail");

    // 2. Drag across rendered text -> floating Comment pill -> click -> right-hand comment column opens with inline composer.
    drag_select_text(&mut rt, "Initial outline for auth callback.");
    assert!(rt.find("doc-selection-comment").is_some(), "floating Comment pill should appear");
    click(&mut rt, "doc-selection-comment");
    assert!(rt.find("doc-comments-rail").is_some(), "comment rail opens automatically");
    assert!(rt.find("doc-comment-composer").is_some(), "inline composer appears inside right comment rail");
    assert!(rt.find("doc-comment-hl:draft").is_some(), "draft highlight should render");

    let doc_rect = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("artifact-doc-scroll"))
        .expect("artifact-doc-scroll")
        .target;
    let rail_rect = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("doc-comments-rail"))
        .expect("doc-comments-rail")
        .target;
    let composer_rect = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("doc-comment-composer"))
        .expect("doc-comment-composer")
        .target;
    assert!(
        rail_rect[0] >= doc_rect[0] + doc_rect[2] - 1.0,
        "comment rail ({:?}) should sit to the right of document ({:?})",
        rail_rect,
        doc_rect
    );
    assert!(
        composer_rect[0] >= rail_rect[0],
        "composer ({:?}) should render inside comment rail ({:?})",
        composer_rect,
        rail_rect
    );

    click(&mut rt, "doc-comment-input");
    press(&mut rt, Key::Text("Make auth async".into()));
    click(&mut rt, "doc-comment-save");

    assert!(rt.find("doc-comment-composer").is_none(), "composer closes after save");
    assert!(rt.find("doc-comment-card:1").is_some(), "saved comment appears in right rail");
    assert!(rt.find("doc-comment-hl:1").is_some(), "saved highlight persists in document");

    // Clicking saved card opens in-place edit composer inside the rail; Cancel returns to card view.
    click(&mut rt, "doc-comment-card:1");
    assert!(rt.find("doc-comment-composer").is_some(), "clicking saved card opens in-place edit composer");
    click(&mut rt, "doc-comment-cancel");
    assert!(rt.find("doc-comment-composer").is_none(), "cancel closes in-place edit composer");
    assert!(rt.find("doc-comment-card:1").is_some());

    // 3. Add a second inline comment, then batch-send both to domo from the right rail.
    drag_select_text(&mut rt, "Ship P0 cleanly");
    assert!(rt.find("doc-selection-comment").is_some());
    click(&mut rt, "doc-selection-comment");
    click(&mut rt, "doc-comment-input");
    press(&mut rt, Key::Text("Add rollback step".into()));
    click(&mut rt, "doc-comment-save");
    assert!(rt.find("doc-comment-card:2").is_some());

    click(&mut rt, "artifact-comments-send-all");
    let posts = api.posts.lock().unwrap().clone();
    assert_eq!(posts.len(), 1);
    let Request::Send { text, attachments, artifact_ref } = &posts[0] else {
        panic!("expected Request::Send");
    };
    assert!(attachments.is_empty());
    assert!(text.contains("Make auth async"));
    assert!(text.contains("Add rollback step"));
    let ref_ = artifact_ref.as_ref().expect("artifactRef present");
    assert_eq!(ref_.id.as_deref(), Some("art:plan"));
    assert_eq!(ref_.rev, Some(1));
    assert_eq!(ref_.kind, Some(ArtifactKind::Document));
    assert_eq!(ref_.anchor.as_deref(), Some("2 inline comments"));
    assert_eq!(
        ref_.comments,
        vec![
            ArtifactComment { quote: "Initial outline for auth callback.".into(), body: "Make auth async".into() },
            ArtifactComment { quote: "Ship P0 cleanly".into(), body: "Add rollback step".into() },
        ]
    );
    assert!(rt.find("artifact-ref:pending:1").is_some(), "optimistic user bubble shows artifact-ref chip");
    assert!(rt.find("doc-comment-card:1").is_none(), "sent comments clear from rail");
    assert!(rt.find("doc-comments-rail").is_none(), "rail hides automatically once all comments are sent");

    // 4. Incoming SSE Feed item with rev: 2 auto-advances Stage and shows v1 / v2 revision switcher.
    rt.update(move |s, tx| {
        s.receive(
            ServerEvent::Feed {
                item: FeedItem {
                    seq: msg_seq + 1,
                    at: 1794992410000.0,
                    kind: FeedKind::Domo,
                    body: "Updated Rollout Plan to v2.".into(),
                    data: serde_json::Value::Null,
                    origin: None,
                    resolved: false,
                    attachments: vec![],
                    artifacts: vec![Artifact {
                        id: Some("art:plan".into()),
                        rev: Some(2),
                        kind: Some(ArtifactKind::Document),
                        label: "Rollout Plan".into(),
                        path: doc_v2.clone(),
                    }],
                    artifact_ref: None,
                },
            },
            tx,
        );
    });
    settle(&mut rt);

    assert_eq!(rt.state.artifact_stage.as_ref().and_then(|st| st.artifact.rev), Some(2));
    assert!(rt.find("artifact-stage-rev:1").is_some());
    assert!(rt.find("artifact-stage-rev:2").is_some());
    assert!(texts(&rt).iter().any(|t| t.contains("Async v2 outline.")));

    click(&mut rt, "artifact-stage-rev:1");
    assert_eq!(rt.state.artifact_stage.as_ref().and_then(|st| st.artifact.rev), Some(1));
    assert!(texts(&rt).iter().any(|t| t.contains("Initial outline for auth callback.")));

    let (w, h, px) = render(&mut rt);
    assert_eq!(px.len(), (w * h * 4) as usize);
    let (pixels, _) = px.as_chunks::<4>();
    assert!(pixels.iter().any(|p| *p != pixels[0]));
}

#[test]
fn table_stage_sorts_selects_rows_sends_feedback_and_closes_on_escape_and_overlay() {
    let dir = TempDir::new().unwrap();
    let doc_v1 = temp_file(&dir, "plan.md", "# Plan\n\nBody.\n");
    let csv = temp_file(&dir, "matrix.csv", "Option,Cost\nAlpha,$100\nBeta,$20\n");

    let (mut rt, api) = runtime_with(Ui::load_fixture);
    rt.update({
        let doc_v1 = doc_v1.clone();
        let csv = csv.clone();
        move |s, _| load_with_artifacts(s, doc_v1, csv)
    });
    settle(&mut rt);
    let msg_seq = rt.state.model.feed.last().unwrap().seq;

    // 1. Open Table artifact card.
    click(&mut rt, &format!("artifact:msg:{msg_seq}:1"));
    assert!(rt.find("artifact-stage").is_some());
    assert!(rt.find("artifact-table").is_some());
    assert!(rt.find("row:0").is_some());
    assert!(rt.find("row:1").is_some());

    // 2. Sort Cost ascending -> row:1 ($20) moves above row:0 ($100), keeping stable row ids.
    rt.update(|s, _| s.sort_artifact_table("Cost", rune_kit::SortDir::Ascending));
    settle(&mut rt);
    let y0 = rt.find("row:0").unwrap().1;
    let y1 = rt.find("row:1").unwrap().1;
    assert!(y1 < y0, "after ascending Cost sort, row:1 ($20) at y={y1} should be above row:0 ($100) at y={y0}");

    // 3. Select row:1 and send feedback -> Request::Send carries Row 2 anchor & excerpt.
    click(&mut rt, "row:1");
    assert!(rt.find("artifact-anchor-pill").is_some());
    assert!(texts(&rt).iter().any(|t| t.contains("Anchor: Row 2")));

    click(&mut rt, "artifact-feedback-input");
    press(&mut rt, Key::Text("Pick Beta".into()));
    click(&mut rt, "artifact-feedback-send");

    let posts = api.posts.lock().unwrap().clone();
    assert_eq!(posts.len(), 1);
    let Request::Send { text, artifact_ref, .. } = &posts[0] else {
        panic!("expected Request::Send");
    };
    assert_eq!(text, "Pick Beta");
    let ref_ = artifact_ref.as_ref().expect("artifactRef present");
    assert_eq!(ref_.kind, Some(ArtifactKind::Table));
    assert_eq!(ref_.anchor.as_deref(), Some("Row 2"));
    assert_eq!(ref_.excerpt.as_deref(), Some("Option=Beta, Cost=$20"));

    // 4. Escape closes Stage; reopening at narrow viewport (< 860pt) uses modal backdrop overlay; close button dismisses.
    press(&mut rt, Key::Escape);
    assert!(rt.find("artifact-stage").is_none(), "Escape closes Stage");

    rt.set_viewport(domo::MIN_SIZE, SCALE);
    settle(&mut rt);
    let (cx, cy) = rt.find(&format!("artifact:msg:{msg_seq}:1")).expect("card visible in narrow window");
    rt.pointer_down(cx, cy);
    rt.pointer_up(cx, cy);
    settle(&mut rt);
    assert!(rt.find("artifact-stage-backdrop").is_some(), "narrow viewport opens Stage as modal overlay");
    assert!(rt.find("artifact-stage").is_some());

    let (close_x, close_y) = rt.find("artifact-stage-close").expect("close button in overlay");
    rt.pointer_down(close_x, close_y);
    rt.pointer_up(close_x, close_y);
    settle(&mut rt);
    assert!(rt.find("artifact-stage").is_none(), "close button dismisses overlay Stage");
}
