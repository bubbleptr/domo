//! What the headless client tests share: a recording `Api` and a runtime over the app's real view.
#![allow(dead_code)]

use std::sync::{Arc, Mutex};

use domo::api::{Answer, Api, Fetched, Reply, Upload};
use domo::protocol::Request;
use domo::ui::Ui;
use rune::render::{Gpu, Instance, OFFSCREEN_FORMAT, Offscreen, Renderer};
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use serde_json::Value;

/// Records what the window asks of domod; replies to `call`s wait until the test gives them.
#[derive(Default)]
pub struct Recorder {
    pub posts: Mutex<Vec<Request>>,
    pub opened: Mutex<Vec<String>>,
    pub revealed: Mutex<Vec<String>>,
    /// The names of files sent to `POST /uploads`; their replies wait like `call`s.
    pub uploads: Mutex<Vec<String>>,
    /// Paths fetched (`GET /uploads/:id`), unanswered, and attachments opened.
    pub downloads: Mutex<Vec<String>>,
    fetches: Mutex<Vec<Fetched>>,
    pub opened_uploads: Mutex<Vec<String>>,
    pub calls: Mutex<Vec<(String, String, Option<Value>)>>,
    /// History fetches (`GET /feed…`), apart from `calls`: the chat makes them whenever its oldest items show.
    pub history: Mutex<Vec<String>>,
    replies: Mutex<Vec<(String, Reply)>>,
    post_replies: Mutex<Vec<Reply>>,
}

impl Api for Recorder {
    fn post(&self, req: Request) {
        self.posts.lock().unwrap().push(req);
    }
    fn post_with(&self, req: Request, reply: Reply) {
        self.posts.lock().unwrap().push(req);
        self.post_replies.lock().unwrap().push(reply);
    }
    fn open_path(&self, path: &str) {
        self.opened.lock().unwrap().push(path.to_owned());
    }
    fn reveal_path(&self, path: &str) {
        self.revealed.lock().unwrap().push(path.to_owned());
    }
    fn download(&self, path: &str, reply: Fetched) {
        self.downloads.lock().unwrap().push(path.to_owned());
        self.fetches.lock().unwrap().push(reply);
    }
    fn open_upload(&self, id: &str, extension: &'static str) {
        self.opened_uploads.lock().unwrap().push(format!("{id}.{extension}"));
    }
    fn upload(&self, file: Upload, reply: Reply) {
        self.uploads.lock().unwrap().push(file.name());
        self.replies.lock().unwrap().push(("/uploads".to_owned(), reply));
    }
    fn call(&self, method: &'static str, path: &str, body: Option<Value>, reply: Reply) {
        if path.starts_with("/feed") {
            self.history.lock().unwrap().push(format!("{method} {path}"));
        } else {
            self.calls.lock().unwrap().push((method.to_owned(), path.to_owned(), body));
        }
        self.replies.lock().unwrap().push((path.to_owned(), reply));
    }
}

impl Recorder {
    pub fn wire(&self) -> Vec<(String, Value)> {
        self.posts.lock().unwrap().iter().map(|r| (r.path(), r.body())).collect()
    }

    pub fn assert_decisions(&self, expected: &[(&str, Value)]) {
        let expected: Vec<_> = expected.iter().map(|(id, body)| {
            ("POST".to_owned(), format!("/decisions/{id}"), Some(body.clone()))
        }).collect();
        assert_eq!(*self.calls.lock().unwrap(), expected);
    }

    /// Answers the oldest call still waiting, as domod would; history fetches (`/feed`) wait for [`Self::answer_history`].
    pub fn answer(&self, rt: &mut Runtime<Ui>, answer: Answer) {
        self.answer_where(rt, answer, |path| !path.starts_with("/feed"));
    }

    /// Answers the oldest download still waiting.
    pub fn answer_download(&self, rt: &mut Runtime<Ui>, bytes: Result<Vec<u8>, String>) {
        let reply = self.fetches.lock().unwrap().remove(0);
        rt.update(move |s, tx| reply(s, bytes, tx));
        settle(rt);
    }

    /// Answers the oldest `GET /feed` still waiting.
    pub fn answer_history(&self, rt: &mut Runtime<Ui>, answer: Answer) {
        self.answer_where(rt, answer, |path| path.starts_with("/feed"));
    }

    /// Answers the oldest `post_with` still waiting (e.g. `POST /send`).
    pub fn answer_post(&self, rt: &mut Runtime<Ui>, answer: Answer) {
        let reply = self.post_replies.lock().unwrap().remove(0);
        rt.update(move |s, tx| reply(s, answer, tx));
        settle(rt);
    }

    fn answer_where(&self, rt: &mut Runtime<Ui>, answer: Answer, which: fn(&str) -> bool) {
        let reply = {
            let mut replies = self.replies.lock().unwrap();
            let i = replies.iter().position(|(path, _)| which(path)).expect("a call waiting for that answer");
            replies.remove(i).1
        };
        rt.update(move |s, tx| reply(s, answer, tx));
        settle(rt);
    }
}

pub const SCALE: f32 = 2.0;

pub fn runtime_with(load: fn(&mut Ui)) -> (Runtime<Ui>, Arc<Recorder>) {
    runtime_themed(load, true)
}

pub fn runtime_themed(load: fn(&mut Ui), dark: bool) -> (Runtime<Ui>, Arc<Recorder>) {
    let api = Arc::new(Recorder::default());
    let mut state = Ui::new(api.clone(), "/tmp/domo-test.sock".into());
    load(&mut state);
    state.images.wait();
    let mut rt = Runtime::new(state, domo::shell::view, domo::SIZE, Env::new(dark, SCALE));
    rt.on_key = domo::spec().on_key;
    let (sans, mono) = domo::spec().families;
    rt.text.set_families(sans, mono);
    settle(&mut rt);
    (rt, api)
}

pub fn settle(rt: &mut Runtime<Ui>) {
    for _ in 0..90 {
        rt.frame(1.0 / 60.0);
    }
}

pub fn resolve(rt: &mut Runtime<Ui>, seq: u64) {
    rt.update(move |s, _| s.apply(domo::protocol::ServerEvent::Resolved { seq }));
    settle(rt);
}

pub fn assert_button(rt: &Runtime<Ui>, key: &str, label: &str, enabled: bool) {
    let button = rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key)).expect(key);
    assert_eq!(button.label.as_deref(), Some(label), "{key}");
    assert_eq!(button.focusable, enabled, "{key}");
}

/// Presses the element keyed `key` the way a pointer would, after checking it is on screen to be pressed.
pub fn click(rt: &mut Runtime<Ui>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no element keyed {key}"));
    let (w, h) = domo::SIZE;
    assert!((0.0..w).contains(&x) && (0.0..h).contains(&y), "{key} is off screen at ({x}, {y})");
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    settle(rt);
}

pub fn render(rt: &mut Runtime<Ui>) -> (u32, u32, Vec<u8>) {
    let (w, h) = rt.window_viewport();
    let scale = rt.window_scale();
    let size = ((w * scale).round() as u32, (h * scale).round() as u32);
    let pixels = frame_renderer(size)(rt, None);
    (size.0, size.1, pixels)
}

/// Reuse the same GPU target and glyph atlas uploads when comparing frames of one window.
pub fn frame_renderer(size: (u32, u32)) -> impl FnMut(&mut Runtime<Ui>, Option<&[Instance]>) -> Vec<u8> {
    let gpu = Gpu::headless();
    let mut renderer = Renderer::new(&gpu.device, OFFSCREEN_FORMAT);
    let target = Offscreen::new(&gpu.device, size.0, size.1);
    move |rt, instances| {
        renderer.upload_images(&gpu.device, &gpu.queue, &mut rt.images);
        renderer.prepare(&gpu.device, &gpu.queue, &mut rt.text.atlas, instances.unwrap_or(&rt.instances), size);
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        renderer.draw(&mut encoder, &target.view, [0.0; 4]);
        target.copy(&mut encoder);
        gpu.queue.submit([encoder.finish()]);
        target.read(&gpu.device)
    }
}

pub fn texts(rt: &Runtime<Ui>) -> Vec<String> {
    rt.elements().iter().filter_map(|e| e.text.clone()).collect()
}

pub fn press(rt: &mut Runtime<Ui>, key: Key) {
    rt.key(KeyEvent { key, mods: Mods::default() });
    settle(rt);
}


/// Wheels the page under (600, 400) until the element keyed `key` is well inside the window.
pub fn scroll_to(rt: &mut Runtime<Ui>, key: &str) {
    for _ in 0..80 {
        let (_, y) = rt.find(key).unwrap_or_else(|| panic!("no element keyed {key}"));
        if (120.0..domo::SIZE.1 - 80.0).contains(&y) {
            return;
        }
        rt.wheel(600.0, 400.0, if y < 120.0 { 40.0 } else { -40.0 });
        settle(rt);
    }
    panic!("couldn't scroll {key} into view");
}
