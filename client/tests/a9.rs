//! A9 (spec §6): the client is verifiable headless. The daemon's fixture snapshot goes into a headless Rune
//! runtime; the element tree holds each card's controls, the frame renders to a non-blank PNG, and scripted
//! clicks reach domod's endpoints (recorded here instead of sent).

mod common;

use std::sync::Arc;

use common::{Recorder, click, press, render, runtime_with};
use domo::protocol::{Action, Request};
use domo::ui::Ui;
use rune::render::write_png;
use rune::{Key, Runtime};

fn fixture_runtime() -> (Runtime<Ui>, Arc<Recorder>) {
    runtime_with(Ui::load_fixture)
}

#[test]
fn a9_the_fixture_renders_its_cards_and_their_buttons_reach_domod() {
    let (mut rt, api) = fixture_runtime();

    // The tree holds every card's controls, labelled for the accessibility tree too.
    let elements = rt.elements();
    let label = |key: &str| elements.iter().find(|e| e.key.as_deref() == Some(key)).and_then(|e| e.label.clone());
    for (key, name) in [
        ("approve:b1", "Approve"),
        ("deny:b1", "Deny"),
        ("merge:task:c57a3762", "Merge"),
        ("rework:task:c57a3762", "Send back…"),
        ("discard:task:c57a3762", "Discard"),
        ("composer", "Message domo"),
        ("send", "Send"),
    ] {
        assert_eq!(label(key).as_deref(), Some(name), "{key}");
    }
    let texts: Vec<String> = elements.iter().filter_map(|e| e.text.clone()).collect();
    for shown in ["add a feature file and clean the build", "Two tasks are underway.", "rm -rf build", "has feature", "1 running"] {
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

    click(&mut rt, "approve:b1");
    click(&mut rt, "merge:task:c57a3762");
    assert_eq!(
        api.wire(),
        [
            ("/answer".to_owned(), serde_json::json!({ "callId": "b1", "verdict": "approve" })),
            ("/tasks/task:c57a3762/act".to_owned(), serde_json::json!({ "action": "merge" })),
        ]
    );
}

#[test]
fn send_back_opens_a_note_that_goes_out_with_rework() {
    let (mut rt, api) = fixture_runtime();
    click(&mut rt, "rework:task:c57a3762");
    assert!(rt.find("merge:task:c57a3762").is_none(), "the note replaces the decision buttons");
    rt.state.notes.get_mut("task:c57a3762").expect("a note field").replace_text("cover the empty case");
    click(&mut rt, "send-back:task:c57a3762");
    assert_eq!(
        *api.posts.lock().unwrap(),
        [Request::Act { task_id: "task:c57a3762".into(), action: Action::Rework, note: Some("cover the empty case".into()) }]
    );
    assert!(rt.find("merge:task:c57a3762").is_some(), "until domod resolves the card, its buttons come back");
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
    click(&mut rt, "receipt:task:c57a3762");
    common::settle(&mut rt);
    assert_eq!(rt.state.page, domo::ui::Page::Chat);
    let (rect, _) = rt.presented("item:2").expect("the receipt card is drawn");
    let viewport = rt.presented("viewport").expect("the chat viewport").0;
    assert!(rect[1] >= viewport[1] - 1.0 && rect[1] < viewport[1] + viewport[3], "the card's top is on screen: {rect:?} in {viewport:?}");
}

#[test]
fn the_tasks_page_shows_each_open_task_s_pulse_and_stops_it_in_one_click() {
    let (mut rt, api) = runtime_with(|s| {
        domo::live_tasks(s);
        s.page = domo::ui::Page::Tasks;
    });
    let texts = common::texts(&rt);
    for shown in ["Editing daemon/src/infra/feed.ts… · started 2 min ago", "3 runs · 2 commits", "Last run failed: provider returned 429: rate limited"] {
        assert!(texts.iter().any(|t| t == shown), "shows {shown:?} in {texts:?}");
    }
    let elements = rt.elements();
    let label = |key: &str| elements.iter().find(|e| e.key.as_deref() == Some(key)).and_then(|e| e.label.clone());
    assert_eq!(label("stop:task:9b1c04aa").as_deref(), Some("Stop"));
    assert_eq!(label("stop:task:c57a3762").as_deref(), Some("Discard"), "a task between runs is discarded, not stopped");

    let (w, h, px) = render(&mut rt);
    write_png(&std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("a9-tasks-live.png"), w, h, &px).unwrap();

    click(&mut rt, "stop:task:9b1c04aa");
    assert_eq!(api.wire(), [("/tasks/task:9b1c04aa/act".to_owned(), serde_json::json!({ "action": "discard" }))]);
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
        rt.state.page = page;
        common::settle(&mut rt);
        let texts = |rt: &mut Runtime<Ui>| rt.elements().iter().filter_map(|e| e.text.clone()).collect::<Vec<String>>();
        let shown = texts(&mut rt);
        assert!(shown.iter().any(|t| t == "4 files changed"), "{page:?}: the diffstat line");
        assert!(shown.iter().any(|t| t == "+58 −9"), "{page:?}: its line counts");
        assert!(!shown.iter().any(|t| t == "docs/feed-latency.png"), "{page:?}: files stay folded");
        assert!(!shown.iter().any(|t| t.contains("2 pass")), "{page:?}: output stays folded");

        click(&mut rt, "diff:task:c57a3762");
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
    let (rt, _) = fixture_runtime();
    assert!(rt.elements().iter().all(|e| e.key.as_deref() != Some("log:task:c57a3762:0")), "\"exit 0\" is not worth a click");
}
