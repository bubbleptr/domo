//! A9 (spec §6): the client is verifiable headless. The daemon's fixture snapshot goes into a headless Rune
//! runtime; the element tree holds each card's controls, the frame renders to a non-blank PNG, and scripted
//! clicks reach domod's endpoints (recorded here instead of sent).

use std::sync::{Arc, Mutex};

use domo::api::Api;
use domo::protocol::{Action, Request};
use domo::ui::{self, Ui};
use rune::render::{Gpu, OFFSCREEN_FORMAT, Offscreen, Renderer, write_png};
use rune::{Env, Key, KeyEvent, Mods, Runtime};

#[derive(Default)]
struct Recorder(Mutex<Vec<Request>>);

impl Api for Recorder {
    fn post(&self, req: Request) {
        self.0.lock().unwrap().push(req);
    }
}

impl Recorder {
    fn wire(&self) -> Vec<(String, serde_json::Value)> {
        self.0.lock().unwrap().iter().map(|r| (r.path(), r.body())).collect()
    }
}

const SCALE: f32 = 2.0;

fn fixture_runtime() -> (Runtime<Ui>, Arc<Recorder>) {
    let api = Arc::new(Recorder::default());
    let mut state = Ui::new(api.clone(), "/tmp/domo-test.sock".into());
    state.load_fixture();
    let mut rt = Runtime::new(state, ui::view, domo::SIZE, Env::new(true, SCALE));
    let (sans, mono) = domo::spec().families;
    rt.text.set_families(sans, mono);
    settle(&mut rt);
    (rt, api)
}

fn settle(rt: &mut Runtime<Ui>) {
    for _ in 0..90 {
        rt.frame(1.0 / 60.0);
    }
}

/// Presses the element keyed `key` the way a pointer would, after checking it is on screen to be pressed.
fn click(rt: &mut Runtime<Ui>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no element keyed {key}"));
    let (w, h) = domo::SIZE;
    assert!((0.0..w).contains(&x) && (0.0..h).contains(&y), "{key} is off screen at ({x}, {y})");
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(rt);
}

fn render(rt: &mut Runtime<Ui>) -> (u32, u32, Vec<u8>) {
    let gpu = Gpu::headless();
    let size = ((domo::SIZE.0 * SCALE) as u32, (domo::SIZE.1 * SCALE) as u32);
    let mut renderer = Renderer::new(&gpu.device, OFFSCREEN_FORMAT);
    let target = Offscreen::new(&gpu.device, size.0, size.1);
    renderer.prepare(&gpu.device, &gpu.queue, &mut rt.text.atlas, &rt.instances, size);
    let mut encoder = gpu.device.create_command_encoder(&Default::default());
    renderer.draw(&mut encoder, &target.view, [0.0; 4]);
    target.copy(&mut encoder);
    gpu.queue.submit([encoder.finish()]);
    (size.0, size.1, target.read(&gpu.device))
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
        ("merge:task:0e7d1f47", "Merge"),
        ("rework:task:0e7d1f47", "Send back…"),
        ("discard:task:0e7d1f47", "Discard"),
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
    click(&mut rt, "merge:task:0e7d1f47");
    assert_eq!(
        api.wire(),
        [
            ("/answer".to_owned(), serde_json::json!({ "callId": "b1", "verdict": "approve" })),
            ("/tasks/task:0e7d1f47/act".to_owned(), serde_json::json!({ "action": "merge" })),
        ]
    );
}

#[test]
fn send_back_opens_a_note_that_goes_out_with_rework() {
    let (mut rt, api) = fixture_runtime();
    click(&mut rt, "rework:task:0e7d1f47");
    assert!(rt.find("merge:task:0e7d1f47").is_none(), "the note replaces the decision buttons");
    rt.state.notes.get_mut("task:0e7d1f47").expect("a note field").replace_text("cover the empty case");
    click(&mut rt, "send-back:task:0e7d1f47");
    assert_eq!(
        *api.0.lock().unwrap(),
        [Request::Act { task_id: "task:0e7d1f47".into(), action: Action::Rework, note: Some("cover the empty case".into()) }]
    );
    assert!(rt.find("merge:task:0e7d1f47").is_some(), "until domod resolves the card, its buttons come back");
}

fn press(rt: &mut Runtime<Ui>, key: Key) {
    rt.key(KeyEvent { key, mods: Mods::default() });
    settle(rt);
}

#[test]
fn enter_in_the_composer_sends_its_text_once_and_clears_it() {
    let (mut rt, api) = fixture_runtime();
    click(&mut rt, "composer");
    press(&mut rt, Key::Enter);
    assert!(api.wire().is_empty(), "an empty composer sends nothing");
    press(&mut rt, Key::Text("also bump the version".into()));
    press(&mut rt, Key::Enter);
    assert_eq!(*api.0.lock().unwrap(), [Request::Send { text: "also bump the version".into() }]);
    assert_eq!(rt.state.composer.text, "");

    press(&mut rt, Key::Text("and the changelog".into()));
    click(&mut rt, "send");
    assert_eq!(api.wire().last().unwrap(), &("/send".to_owned(), serde_json::json!({ "text": "and the changelog" })));
}
