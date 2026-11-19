//! The window: one stream of bubbles and cards over a composer, with a warning on top while domod is down (spec §5.2, §5.3).
//! Every control has a stable key (`approve:<callId>`, `merge:<taskId>`, `composer`, …) for the headless tree.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use rune::tok::{self, Theme, radius, space, type_};
use rune::{ClipboardContent, Color, Cursor, El, FileDialogOptions, Icon, ScrollSpec, SurfaceFit, TextEdit, Tx, col, edit_access, el, oklch, row, text, text_input, icon};
use rune_kit::{Markdown, MarkdownStyle};
use serde_json::Value;

use crate::api::{Api, Upload};
use crate::attachments::Staging;
use crate::images::{self, Images};
use crate::link::Link;
use crate::markdown::{LinkTarget, link_target};
use crate::model::{Model, Older};
use crate::protocol::{Action, ApprovalCard, ApprovalKind, Artifact, Attachment, FeedItem, FeedKind, FeedPage, ReceiptCard, Request, ServerEvent, StateSnapshot, Verdict, VerificationReceipt};

pub const FIXTURE: &str = include_str!("../fixtures/state.json");

/// How many older items one `GET /feed` asks for, and how far from the oldest item shown it is asked.
const OLDER_PAGE: usize = 50;
const OLDER_AHEAD: usize = 4;

const WAIT_FOR_UPLOADS: &str = "Wait for the files to finish uploading.";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Page {
    #[default]
    Chat,
    Tasks,
    Agents,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Conn {
    Connecting,
    Up,
    Down,
}

pub struct Ui {
    pub model: Model,
    pub conn: Conn,
    /// Where domod is expected, for the "not running" line.
    pub sock: String,
    pub api: Arc<dyn Api>,
    pub link: Option<Arc<Link>>,
    pub composer: TextEdit,
    /// Files pasted or dropped for the next message.
    pub staging: Staging,
    /// A file drag is over the chat.
    pub drop_over: bool,
    /// The typed answers of question cards, by call id.
    pub answers: HashMap<String, TextEdit>,
    /// The receipt whose "Send back…" note is open, and the notes typed so far, by task id.
    pub rework: Option<String>,
    pub notes: HashMap<String, TextEdit>,
    /// Unfolded parts of receipts: `log:<taskId>:<check>` and `diff:<taskId>`.
    pub unfolded: HashSet<String>,
    /// The last request domod refused or that couldn't reach it.
    pub error: Option<String>,
    /// The app's hold on domod itself (its log, and restarting it when the app manages it); none headless.
    pub daemon: Option<Daemon>,
    /// Whether AppKit took the window frame to remember (`rune_mac::remember_frame`).
    pub frame_remembered: bool,
    /// Decoded images in the chat (receipt screenshots, attachments), by path.
    pub images: Images,
    pub page: Page,
    pub sidebar: rune_kit::shell::PaneState,
    /// The sidebar as last saved to `prefs`.
    pub saved_sidebar: crate::prefs::Sidebar,
    /// The window's own preferences; in memory only for headless runs and tests.
    pub prefs: rune::prefs::Prefs,
    pub summon: crate::summon::Summon,
    /// The Settings dialog's category while it is open over the page.
    pub settings_open: Option<crate::settings::Category>,
    /// The category it opens on next: the one it was left on.
    pub settings_category: crate::settings::Category,
    pub send_key: crate::prefs::SendKey,
    /// The key of the one open select (Agents, Settings), if any.
    pub open_select: Option<String>,
    /// Each role's searchable model list (Agents, Settings).
    pub model_pickers: [rune_kit::ComboboxState; 4],
    pub settings: crate::settings::Settings,
}

pub struct Daemon {
    pub managed: Option<crate::domod::Managed>,
    pub sock: std::path::PathBuf,
    pub home: std::path::PathBuf,
    /// Shows a failure in the window, from any thread.
    pub report: Arc<dyn Fn(String) + Send + Sync>,
}

impl Ui {
    pub fn new(api: Arc<dyn Api>, sock: String) -> Ui {
        Ui::with_prefs(api, sock, rune::prefs::Prefs::memory())
    }

    /// A window that starts as `prefs` says: the sidebar as it was left, the summon shortcut as set.
    pub fn with_prefs(api: Arc<dyn Api>, sock: String, prefs: rune::prefs::Prefs) -> Ui {
        let sidebar = crate::prefs::sidebar(&prefs);
        Ui {
            model: Model::default(),
            conn: Conn::Connecting,
            sock,
            api,
            link: None,
            composer: TextEdit::new(""),
            staging: Staging::default(),
            drop_over: false,
            answers: HashMap::new(),
            rework: None,
            notes: HashMap::new(),
            unfolded: HashSet::new(),
            error: None,
            daemon: None,
            frame_remembered: false,
            images: Images::default(),
            page: Page::Chat,
            sidebar,
            saved_sidebar: crate::prefs::Sidebar::of(&sidebar),
            summon: crate::summon::Summon::new(crate::prefs::summon(&prefs)),
            settings_open: None,
            settings_category: Default::default(),
            send_key: crate::prefs::send_key(&prefs),
            prefs,
            open_select: None,
            model_pickers: Default::default(),
            settings: Default::default(),
        }
    }

    /// Restarts domod when the app manages it (off the UI thread); false when it doesn't.
    pub fn restart_domod(&mut self) -> bool {
        let Some(Daemon { managed: Some(m), sock, home, report }) = &self.daemon else { return false };
        let (m, sock, home, report) = (m.clone(), sock.clone(), home.clone(), report.clone());
        self.error = None;
        self.settings.restart_pending = false;
        std::thread::spawn(move || {
            if let Err(e) = crate::domod::restart(&m, &sock, &home) {
                report(e);
            }
        });
        true
    }

    /// Merges a `/state` snapshot and starts decoding any new receipt screenshots.
    pub fn load(&mut self, snapshot: StateSnapshot) {
        // Only the change moves the page: every reconnect reloads, and the user may have gone elsewhere since.
        let setup = snapshot.setup_required.clone();
        match (self.settings.setup.is_some(), setup.is_some()) {
            (false, true) => {
                self.settings.setup = setup;
                self.open_agents();
            }
            (true, false) => {
                self.settings.setup = None;
                self.page = Page::Chat;
            }
            _ => self.settings.setup = setup,
        }
        self.model.load(snapshot);
        self.sync_images();
    }

    pub fn apply(&mut self, ev: ServerEvent) {
        self.model.apply(ev);
        self.sync_images();
    }

    /// Starts decoding receipt screenshots, and fetching from domod the images attached to messages and to the
    /// composer, that aren't on their way yet.
    fn sync_images(&mut self) {
        self.images.sync(&self.model);
        let attached = self.model.feed.iter().flat_map(|i| i.attachments.iter());
        let staged = self.staging.files.iter().filter_map(|f| f.uploaded.as_ref());
        for id in self.images.to_fetch(attached.chain(staged)) {
            let fetched = id.clone();
            self.api.download(&format!("/uploads/{id}"), Box::new(move |s: &mut Ui, bytes, _| {
                match bytes {
                    Ok(bytes) => s.images.fetched(&fetched, bytes),
                    // Asked again on the next snapshot or event (a reconnect reloads one), not in a loop while domod is down.
                    Err(_) => s.images.failed(&fetched),
                }
            }));
        }
    }

    /// The daemon test's snapshot, shown as if domod had sent it.
    pub fn load_fixture(&mut self) {
        let snapshot: StateSnapshot = serde_json::from_str(FIXTURE).expect("fixtures/state.json decodes");
        self.load(snapshot);
        self.conn = Conn::Up;
    }

    fn post(&mut self, req: Request) {
        self.error = None;
        self.api.post(req);
    }

    fn send_composer(&mut self) {
        let Some(attachments) = self.staging.ready() else {
            self.error = Some(WAIT_FOR_UPLOADS.into());
            return;
        };
        // Only the ends: a pasted traceback keeps its inner lines and indentation.
        let text = self.composer.text.trim_end().trim_start_matches(['\n', '\r']).to_owned();
        if text.trim().is_empty() && attachments.is_empty() {
            return;
        }
        self.post(Request::Send { text, attachments });
        self.composer.clear();
        // Only the files: local ids keep counting, so a late answer for a removed file finds no chip to land on.
        self.staging.files.clear();
    }

    /// Uploads a pasted or dropped file at once; its chip shows until the message goes.
    pub fn attach(&mut self, file: Upload) {
        let local = self.staging.start(&file.name());
        self.api.upload(file, Box::new(move |s: &mut Ui, answer, _| {
            let result = answer.and_then(|(status, body)| match status {
                200..=299 => serde_json::from_value::<Attachment>(body).map_err(|e| e.to_string()),
                _ => Err(body["error"].as_str().map_or_else(|| format!("HTTP {status}"), str::to_owned)),
            });
            if let Some(e) = s.staging.finish(local, result) {
                s.error = Some(e);
            } else if s.staging.ready().is_some() && s.error.as_deref() == Some(WAIT_FOR_UPLOADS) {
                s.error = None;
            }
            s.sync_images();
        }));
    }

    /// A paste into the composer: an image or files are attached, text is left to the field.
    fn paste_files(&mut self, content: &ClipboardContent) -> bool {
        if let Some(image) = content.image() {
            self.attach(Upload::Bytes { name: "Pasted image.png".into(), bytes: image.png().to_vec() });
            return true;
        }
        for file in content.files() {
            self.attach(Upload::File(file.clone()));
        }
        !content.files().is_empty()
    }

    /// A link pressed in a message: a web page opens in the browser, a local file is shown in Finder.
    fn follow_link(&mut self, url: &str, tx: &mut Tx) {
        match link_target(url, std::env::var("HOME").ok().as_deref()) {
            LinkTarget::Web(url) => {
                if let Err(e) = tx.open_url(&url) {
                    self.error = Some(e.to_string());
                }
            }
            LinkTarget::File(path) => self.api.reveal_path(&path.display().to_string()),
            LinkTarget::Inert => {}
        }
    }

    /// Fetches the page of history before the oldest item shown, unless one is on its way or there is none.
    fn load_older(&mut self) {
        let Some(before) = self.model.older_wanted() else { return };
        self.model.older = Older::Loading;
        let reply = move |s: &mut Ui, answer: crate::api::Answer, tx: &mut Tx| {
            let page = answer.and_then(|(status, body)| match status {
                200 => serde_json::from_value::<FeedPage>(body).map_err(|e| e.to_string()),
                _ => Err(body["error"].as_str().map_or_else(|| format!("HTTP {status}"), str::to_owned)),
            });
            match page {
                Ok(page) => {
                    // At the very top the viewport's scroll anchor lets new rows above show; hold the old first one.
                    tx.keep_on_screen(format!("item:{before}"));
                    s.model.older_page(page);
                    s.sync_images();
                }
                Err(e) => {
                    s.model.older = Older::Idle;
                    s.error = Some(format!("Couldn't load older messages: {e}"));
                }
            }
        };
        self.api.call("GET", &format!("/feed?before={before}&limit={OLDER_PAGE}"), None, Box::new(reply));
    }

    fn answer(&mut self, call_id: &str, verdict: Verdict) {
        self.post(Request::Answer { call_id: call_id.to_owned(), verdict, text: None });
    }

    fn reply(&mut self, call_id: &str) {
        let text = self.answers.get(call_id).map(|e| e.text.trim().to_owned()).unwrap_or_default();
        if text.is_empty() {
            return;
        }
        self.post(Request::Answer { call_id: call_id.to_owned(), verdict: Verdict::Approve, text: Some(text) });
        self.answers.remove(call_id);
    }

    pub(crate) fn act(&mut self, task_id: &str, action: Action, note: Option<String>) {
        self.post(Request::Act { task_id: task_id.to_owned(), action, note });
    }

    fn send_back(&mut self, task_id: &str) {
        let note = self.notes.remove(task_id).map(|e| e.text.trim().to_owned()).filter(|n| !n.is_empty());
        self.rework = None;
        self.act(task_id, Action::Rework, note);
    }
}

/// The colours the view uses beyond the theme.
#[derive(Clone, Copy)]
pub(crate) struct Palette {
    pub(crate) t: Theme,
    dark: bool,
    pub(crate) accent: Color,
    on_accent: Color,
    pub(crate) pass: Color,
    pub(crate) fail: Color,
    code_bg: Color,
    /// domo's bubbles: a grey that stands off the panel in either theme.
    bubble: Color,
}

pub(crate) fn palette(dark: bool) -> Palette {
    let t = tok::theme(dark);
    Palette {
        t,
        dark,
        accent: tok::accent(0, dark),
        on_accent: oklch(0.99, 0.0, 0.0),
        pass: if dark { oklch(0.74, 0.16, 150.0) } else { oklch(0.55, 0.15, 150.0) },
        fail: if dark { oklch(0.68, 0.19, 25.0) } else { oklch(0.55, 0.2, 25.0) },
        code_bg: if dark { oklch(0.16, 0.004, 265.0) } else { oklch(0.95, 0.004, 265.0) },
        bubble: if dark { oklch(0.275, 0.005, 265.0) } else { oklch(0.955, 0.003, 265.0) },
    }
}

/// How wide the chat column gets; a wider window centers it instead of stretching lines across.
const CHAT_MAX_W: f32 = 760.0;

/// The chat page: the domod-down warning, the stream of bubbles and cards, the composer.
pub(crate) fn chat(s: &Ui, p: Palette, scale: f32) -> El {
    let mut stream = col().key("stream").w_full().max_w(CHAT_MAX_W).self_center().px(space::S3).py(space::S3).gap(space::S3);
    // Reaching the item a few from the oldest fetches the page before it, so it is usually there before the top is. The
    // oldest itself asks too: one flick past tall messages can carry the other by unseen.
    let ahead = OLDER_AHEAD.min(s.model.feed.len().saturating_sub(1));
    for (i, item) in s.model.feed.iter().enumerate() {
        let mut item = feed_item(s, item, p, scale);
        if i == 0 || i == ahead {
            item = item.on_visible(|s: &mut Ui, shown, _| if shown { s.load_older() });
        }
        stream = stream.child(item);
    }
    if !s.model.typing.is_empty() {
        stream = stream.child(bubble_row(false, markdown_text(&s.model.typing, "typing", p.t.text_secondary, p), p).key("typing").opacity(0.6));
    }
    if let Some(label) = &s.model.activity {
        // Where domo's reply will appear, until it does.
        stream = stream.child(
            row().key("activity").w_full().gap(space::S2).center_y()
                .child(icon(&DOMO, 28.0).color(p.t.text))
                .child(text(format!("{label}…")).font(type_::LABEL).color(p.t.text_secondary).truncate().shrink()),
        );
    }

    let mut root = col().key("chat").w_full().h_full()
        .on_drop_files(|s: &mut Ui, files, _| {
            for f in files {
                s.attach(Upload::File(f.clone()));
            }
        })
        .on_drop_hover(|s: &mut Ui, over, _| s.drop_over = over);
    root = root.child(
        col().key("viewport").w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: true }).scroll_anchor().child(stream),
    );
    if let Some(err) = &s.error {
        root = root.child(row().key("error").w_full().max_w(CHAT_MAX_W).self_center().px(space::S3).py(space::S1).child(text(err.clone()).font(type_::LABEL).color(p.fail).wrap()));
    }
    root.child(composer(s, p, scale))
}

/// domo's face: a round head with two eyes cut out, so they show whatever it sits on.
static DOMO: Icon = Icon {
    name: "domo-avatar",
    view: 24.0,
    body: r#"<path fill-rule="evenodd" fill="currentColor" d="M12 1.5a10.5 10.5 0 1 1 0 21a10.5 10.5 0 1 1 0-21ZM8.6 7.6c-1.2 0-2 1.1-2 2.6s.8 2.6 2 2.6s2-1.1 2-2.6s-.8-2.6-2-2.6ZM15.4 7.6c-1.2 0-2 1.1-2 2.6s.8 2.6 2 2.6s2-1.1 2-2.6s-.8-2.6-2-2.6Z"/>"#,
};
static PLUS: Icon = Icon {
    name: "domo-plus",
    view: 16.0,
    body: r#"<path d="M8 3.5V12.5M3.5 8H12.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#,
};
static CHEVRON_RIGHT: Icon = Icon {
    name: "domo-chevron-right",
    view: 16.0,
    body: r#"<path d="M6 4L10 8L6 12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
static CHEVRON_DOWN: Icon = Icon {
    name: "domo-chevron-down",
    view: 16.0,
    body: r#"<path d="M4 6L8 10L12 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
static ARROW_UP: Icon = Icon {
    name: "domo-arrow-up",
    view: 16.0,
    body: r#"<path d="M8 12.5V3.5M4 7.5L8 3.5L12 7.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// The composer: one rounded bar with + (pick files) on the left and send on the right. Enter sends and Shift+Enter
/// starts a new line, or with ⌘↵ set in Settings, ⌘Enter sends and Enter starts one; it grows with its lines up to eight, then scrolls. Files picked, pasted into it, or dropped anywhere on
/// the chat wait above it as chips.
fn composer(s: &Ui, p: Palette, scale: f32) -> El {
    let input = text_input(&s.composer, type_::BODY).key("composer").label("Message domo").w_full().color(p.t.text)
        .placeholder("Message domo", p.t.text_secondary)
        .on_edit(|s: &mut Ui| &mut s.composer)
        // ⌘Return sends whichever key is set; plain Return sends or breaks the line as set.
        .on_input_key(|s: &mut Ui, ev, _| {
            let send = ev.key == rune::Key::Enter && ev.mods.cmd;
            if send {
                s.send_composer();
            }
            send
        })
        .on_submit(|s: &mut Ui, _| match s.send_key {
            crate::prefs::SendKey::Enter => s.send_composer(),
            crate::prefs::SendKey::CommandEnter => s.composer.insert("\n"),
        })
        .on_input_paste(|s: &mut Ui, content, _| s.paste_files(content));
    let ring = if s.drop_over { p.accent } else { p.t.card_border };
    let ready = !s.composer.text.trim().is_empty() || !s.staging.files.is_empty();
    let attach = round_button("attach", "Attach files", &PLUS, p.bubble, p.t.text_secondary).border(1.0, p.t.card_border)
        .on_press_tx(|_: &mut Ui, tx: &mut Tx| {
            tx.open_file(FileDialogOptions { title: "Attach".into(), ..Default::default() }, |s: &mut Ui, picked, _| {
                if let Ok(Some(path)) = picked { s.attach(Upload::File(path)); }
            });
        });
    let send = round_button("send", "Send", &ARROW_UP, p.accent, p.on_accent).opacity(if ready { 1.0 } else { 0.45 })
        .on_press(|s: &mut Ui| s.send_composer());
    let bar = row().key("composer-box").w_full().min_h(48.0).px(8.0).py(8.0).gap(space::S2).items_end()
        .radius(24.0).fill(p.t.card).border(1.0, ring).shadow(2.0, 12.0, Color::BLACK.alpha(if p.dark { 0.3 } else { 0.06 }))
        .child(attach)
        .child(el().grow(1.0).min_h(32.0).py(6.0).center_y().child(rune::auto_grow(input, 1, 8)))
        .child(send);
    let mut dock = col().key("composer-row").w_full().max_w(CHAT_MAX_W).self_center().px(space::S3).pt(space::S2).pb(16.0).gap(space::S2);
    if !s.staging.files.is_empty() {
        let mut chips = row().key("staged").w_full().gap(space::S2).flex_wrap();
        for f in &s.staging.files {
            chips = chips.child(staged_chip(s, f, p, scale));
        }
        dock = dock.child(chips);
    }
    dock.child(bar)
}

/// A 32 pt round icon button, the composer's + and send.
fn round_button(key: &str, label: &str, glyph: &'static Icon, fill: Color, ink: Color) -> El {
    el().key(key).role("button").label(label).focusable(true).cursor(Cursor::Pointer)
        .w(32.0).h(32.0).center().radius(16.0).fill(fill)
        .child(icon(glyph, 16.0).color(ink))
}

/// A file waiting for the next message: a small thumbnail or its name, "uploading…" until domod has it, and ×.
fn staged_chip(s: &Ui, f: &crate::attachments::Staged, p: Palette, scale: f32) -> El {
    let local = f.local;
    let face = match f.uploaded.as_ref().and_then(|a| thumbnail(s.images.upload(&a.id)?, 40.0, 120.0, scale)) {
        Some(thumb) => thumb,
        None => {
            let line = if f.uploaded.is_some() { f.name.clone() } else { format!("{} · uploading…", f.name) };
            text(line).font(type_::LABEL).color(p.t.text).truncate().max_w(220.0)
        }
    };
    let remove = row().key(format!("unstage:{local}")).role("button").label(format!("Remove {}", f.name)).focusable(true).cursor(Cursor::Pointer)
        .size(18.0, 18.0).center().radius(radius::SM).hover(p.t.hover)
        .on_press(move |s: &mut Ui| s.staging.remove(local))
        .child(text("×").font(type_::LABEL).color(p.t.text_secondary));
    row().key(format!("staged:{local}")).gap(space::S1).px(space::S1).py(space::S1).center_y().radius(radius::MD).fill(p.t.control_off)
        .child(face)
        .child(remove)
}

/// An image fitted within `max_h` × `max_w` points and never above its own size, once it has decoded.
fn thumbnail(image: &rune::image::Image, max_h: f32, max_w: f32, scale: f32) -> Option<El> {
    let [w, h] = image.size()?;
    if w == 0 || h == 0 || image.error().is_some() {
        return None;
    }
    Some(el().aspect_fit(w as f32 / h as f32).max_w((w as f32 / scale).min(max_w)).max_h(max_h).radius(radius::SM).pixels_fit(image.pixels(), SurfaceFit::Fill))
}

/// The files on a user's message: images as thumbnails that open in the default viewer, other files by name and size.
/// Those are only listed: their bytes are on domod's machine, for domo and the coders.
fn attachments_view(s: &Ui, item: &FeedItem, p: Palette, scale: f32) -> El {
    let mut list = col().gap(space::S1);
    for (i, a) in item.attachments.iter().enumerate() {
        let key = format!("attachment:{}:{i}", item.seq);
        let thumb = s.images.upload(&a.id).and_then(|image| thumbnail(image, 220.0, 316.0, scale));
        let entry = match (thumb, images::image_extension(&a.mime)) {
            (Some(thumb), Some(extension)) => {
                let id = a.id.clone();
                thumb.role("button").cursor(Cursor::Pointer).on_press(move |s: &mut Ui| s.api.open_upload(&id, extension))
            }
            _ => row().gap(space::S2).center_y()
                .child(text(a.name.clone()).font(type_::LABEL).color(p.on_accent).truncate().shrink())
                .child(text(size_label(a.size)).font(type_::LABEL).color(p.on_accent).opacity(0.75)),
        };
        list = list.child(entry.key(key).label(a.name.clone()));
    }
    list
}

fn size_label(bytes: u64) -> String {
    match bytes {
        b if b < 1024 => format!("{b} B"),
        b if b < 1024 * 1024 => format!("{} KB", b / 1024),
        b => format!("{:.1} MB", b as f64 / 1024.0 / 1024.0),
    }
}

fn feed_item(s: &Ui, item: &FeedItem, p: Palette, scale: f32) -> El {
    let key = format!("item:{}", item.seq);
    let card = match item.kind {
        FeedKind::Approval => item.approval().map(|c| approval(s, item, &c, p)),
        FeedKind::Receipt => item.receipt().map(|c| receipt(s, item, &c, p, scale)),
        _ => None,
    };
    if let Some(card) = card {
        return card.key(key);
    }
    match item.kind {
        FeedKind::User => {
            let mut content = col().gap(space::S2);
            if !item.body.is_empty() {
                content = content.child(text(item.body.clone()).font(type_::BODY).color(p.on_accent).wrap());
            }
            if !item.attachments.is_empty() {
                content = content.child(attachments_view(s, item, p, scale));
            }
            bubble_row(true, content, p)
        }
        FeedKind::Domo => bubble_row(false, markdown_text(&item.body, &item.seq.to_string(), p.t.text, p), p),
        // Notices, unknown kinds and cards whose data didn't decode: one small centred line.
        _ => muted_line(&item.body, p),
    }
    .key(key)
}

fn muted_line(body: &str, p: Palette) -> El {
    row().w_full().justify_center().child(text(body.to_owned()).font(type_::LABEL).color(p.t.text_secondary).wrap())
}

/// Model-written Markdown: paragraphs, lists, links, and code blocks with a copy button keyed `copy:<at>:<n>`. Code
/// is plain monospace whatever its language, a diff fence included: this is a chat, not a code viewer (spec §1.2).
fn markdown_text(src: &str, at: &str, color: Color, p: Palette) -> El {
    let style = MarkdownStyle::neutral(p.dark)
        .text(color)
        .link(p.accent)
        .inline_code_bg(p.code_bg)
        .code_block(p.code_bg, p.t.card_border)
        .syntax_highlight(false)
        .diff(Color::TRANSPARENT, Color::TRANSPARENT)
        .diff_text(color, color)
        .diff_hunk(color)
        .body_font(type_::BODY);
    let at = at.to_owned();
    Markdown::new(src)
        .scroll_wide(true)
        .on_link_tx(|s: &mut Ui, url, tx| s.follow_link(url, tx))
        .code_frame(move |card, c| {
            let source = c.source.to_owned();
            let copy = row().key(format!("copy:{at}:{}", c.index)).role("button").label("Copy").focusable(true).cursor(Cursor::Pointer)
                .pin(None, Some(4.0), Some(4.0), None).h(22.0).px(space::S2).center().radius(radius::SM).fill(p.t.card).hover(p.t.hover)
                .on_press_tx(move |_: &mut Ui, tx| tx.copy(source.clone()))
                .child(text("Copy").font(type_::LABEL).color(p.t.text_secondary));
            col().w_full().child(card).child(copy)
        })
        .render(&style)
}

/// A bubble on its side of the stream: the user's on the right in the accent colour, domo's on the left.
fn bubble_row(mine: bool, content: El, p: Palette) -> El {
    let bubble = col().max_w(560.0).shrink().px(space::S3).py(space::S2).radius(radius::LG).fill(if mine { p.accent } else { p.bubble })
        .child(content.shrink());
    let r = row().w_full();
    if mine { r.justify_end() } else { r.justify_start() }.child(bubble)
}

fn button(key: String, label: &str, primary: bool, p: Palette, f: impl Fn(&mut Ui) + 'static) -> El {
    let (fill, ink) = if primary { (p.accent, p.on_accent) } else { (p.t.control_off, p.t.text) };
    row().key(key).role("button").label(label).focusable(true).cursor(Cursor::Pointer)
        .h(28.0).px(space::S3).center().radius(radius::MD).fill(fill).hover(p.t.hover)
        .on_press(f)
        .child(text(label.to_owned()).font(type_::LABEL).color(ink))
}

fn card(p: Palette) -> El {
    col().w_full().px(space::S3).py(space::S3).gap(space::S2).radius(radius::LG).fill(p.t.card).border(1.0, p.t.card_border)
}

/// The kind tag and the task line at the top of a card.
fn card_header(tag: &str, tag_color: Color, title: &str, sub: &str, p: Palette) -> El {
    col().w_full().gap(2.0)
        .child(
            row().w_full().gap(space::S2).center_y()
                .child(text(tag.to_owned()).font(type_::SECTION).color(tag_color))
                .child(text(title.to_owned()).font(type_::TITLE).color(p.t.text).truncate().shrink()),
        )
        .child(text(sub.to_owned()).font(type_::LABEL).color(p.t.text_secondary).truncate())
}

fn resolved_line(verb: &str, body: &str, p: Palette) -> El {
    row().w_full().px(space::S3).child(text(format!("{verb} · {body}")).font(type_::LABEL).color(p.t.text_secondary).truncate())
}

fn approval(s: &Ui, item: &FeedItem, c: &ApprovalCard, p: Palette) -> El {
    if item.resolved {
        return resolved_line("Answered", &item.body, p);
    }
    let question = c.kind == ApprovalKind::Question;
    let title = c.title.clone().unwrap_or_else(|| c.agent.clone());
    let sub = [c.repo.as_deref(), Some(c.agent.as_str())].into_iter().flatten().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" · ");
    let mut card = card(p).child(card_header(if question { "QUESTION" } else { "APPROVAL" }, p.accent, &title, &sub, p));

    if question {
        card = card.child(markdown_text(&item.body, &item.seq.to_string(), p.t.text, p));
    } else {
        let mono = |s: String| text(s).font(type_::BODY.mono()).color(p.t.text).wrap().wrap_anywhere();
        let muted = |s: String| text(s).font(type_::LABEL.mono()).color(p.t.text_secondary).wrap().wrap_anywhere();
        let mut call = col().w_full().gap(space::S1).px(space::S2).py(space::S2).radius(radius::SM).fill(p.code_bg)
            .child(text(c.tool.clone()).font(type_::LABEL).color(p.t.text_secondary));
        let command = c.args.get("command").and_then(Value::as_str);
        let moves = c.args.get("moves").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
        let moved = |p: &Value| moves.iter().any(|m| m["from"] == *p);
        let paths = c.args.get("paths").and_then(Value::as_array).filter(|p| c.tool == "patch" && !(p.is_empty() && moves.is_empty()));
        if let Some(command) = command {
            call = call.child(mono(command.to_owned())).children(permission_lines(&c.args["permissions"]).into_iter().map(muted));
            if let Some(cwd) = c.args.get("cwd").and_then(Value::as_str) {
                call = call.child(muted(format!("in {cwd}")));
            }
        } else if let Some(paths) = paths {
            // A moved file is one of `paths` too: it shows once, as its move.
            call = call.children(paths.iter().filter(|p| !moved(p)).map(|v| mono(v.as_str().map_or_else(|| v.to_string(), str::to_owned))));
            for m in moves {
                let end = |k: &str| m[k].as_str().unwrap_or("?").to_owned();
                call = call.child(mono(format!("{} → {}", end("from"), end("to"))));
            }
        } else {
            let json = c.args.to_string();
            let args = if json.chars().count() > 240 { format!("{}…", json.chars().take(240).collect::<String>()) } else { json };
            call = call.child(mono(args));
        }
        card = card.child(call);
    }

    let id = c.call_id.clone();
    let buttons = if question {
        let field_id = id.clone();
        let edit = s.answers.get(&id).cloned().unwrap_or_else(|| TextEdit::new(""));
        row().w_full().gap(space::S2).center_y()
            .child(
                el().grow(1.0).h(30.0).px(space::S2).center_y().radius(radius::MD).fill(p.t.bg).border(1.0, p.t.card_border).child(
                    text_input(&edit, type_::BODY).key(format!("answer:{id}")).label("Answer").single_line().w_full().color(p.t.text)
                        .placeholder("Type an answer", p.t.text_secondary)
                        .on_edit(edit_access(move |s: &mut Ui| s.answers.entry(field_id.clone()).or_insert_with(|| TextEdit::new(""))))
                        .on_submit({
                            let id = id.clone();
                            move |s: &mut Ui, _| s.reply(&id)
                        }),
                ),
            )
            .child(button(format!("reply:{id}"), "Send", true, p, move |s| s.reply(&id)))
    } else {
        let deny = id.clone();
        row().w_full().gap(space::S2).justify_end()
            .child(button(format!("deny:{deny}"), "Deny", false, p, move |s| s.answer(&deny, Verdict::Deny)))
            .child(button(format!("approve:{id}"), "Approve", true, p, move |s| s.answer(&id, Verdict::Approve)))
    };
    card.child(buttons)
}

/// What a Codex call asks for beyond running: `+ network`, then `+ write <path>` and `+ read <path>` for each path.
/// `entries` repeats `write` and `read` when they are there; alone, each is `+ <access> <path>`, or as it came if it
/// doesn't have that shape, rather than being left out of what is approved.
fn permission_lines(permissions: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if permissions["network"]["enabled"].as_bool() == Some(true) {
        out.push("+ network".to_owned());
    }
    let fs = &permissions["fileSystem"];
    for access in ["write", "read"] {
        for path in fs[access].as_array().into_iter().flatten() {
            out.push(format!("+ {access} {}", path.as_str().map_or_else(|| path.to_string(), str::to_owned)));
        }
    }
    if fs.get("write").is_none() && fs.get("read").is_none() {
        out.extend(fs["entries"].as_array().into_iter().flatten().map(|e| match (e["access"].as_str(), e["path"]["path"].as_str()) {
            (Some(access), Some(path)) => format!("+ {access} {path}"),
            _ => format!("+ {e}"),
        }));
    }
    out
}

pub(crate) fn duration(ms: f64) -> String {
    if ms < 1000.0 { format!("{} ms", ms.round()) } else { format!("{:.1} s", ms / 1000.0) }
}

/// One line of a receipt: a pass or fail mark, a label and an optional detail on the right.
pub(crate) fn check_row(passed: bool, label: String, detail: String, p: Palette) -> El {
    let (mark, color) = if passed { ("✓", p.pass) } else { ("✗", p.fail) };
    row().w_full().gap(space::S2).center_y()
        .child(text(mark).font(type_::TITLE).color(color).w(14.0))
        .child(text(label).font(type_::BODY).color(p.t.text).truncate().grow(1.0))
        .child(text(detail).font(type_::LABEL).color(p.t.text_secondary))
}

/// `line` with a chevron that says whether `key` is unfolded, folding or unfolding it when pressed.
fn folding(s: &Ui, line: El, key: String, label: String, p: Palette) -> El {
    let chevron = if s.unfolded.contains(&key) { &CHEVRON_DOWN } else { &CHEVRON_RIGHT };
    let line = line.child(icon(chevron, 12.0).color(p.t.text_secondary));
    line.key(key.clone()).role("button").label(label).cursor(Cursor::Pointer).on_press(move |s: &mut Ui| {
        if !s.unfolded.remove(&key) {
            s.unfolded.insert(key.clone());
        }
    })
}

fn line_counts(added: Option<u64>, removed: Option<u64>) -> String {
    match (added, removed) {
        (Some(a), Some(r)) => format!("+{a} −{r}"),
        _ => "binary".into(),
    }
}

/// A receipt's evidence, on its card and on the Tasks page: what the commit touched (files folded), each check with
/// its output folded, and the merge preflight.
pub(crate) fn receipt_body(s: &Ui, task_id: &str, r: &VerificationReceipt, p: Palette) -> El {
    let mut body = col().w_full().gap(space::S1);
    if let Some(d) = &r.diff {
        let key = format!("diff:{task_id}");
        let files = if d.changed == 1 { "1 file changed".to_owned() } else { format!("{} files changed", d.changed) };
        let line = row().w_full().gap(space::S2).center_y()
            .child(text("±").font(type_::TITLE).color(p.t.text_secondary).w(14.0))
            .child(text(files).font(type_::BODY).color(p.t.text).grow(1.0))
            .child(text(line_counts(Some(d.added), Some(d.removed))).font(type_::LABEL.mono()).color(p.t.text_secondary));
        body = body.child(folding(s, line, key.clone(), "Files changed".into(), p));
        if s.unfolded.contains(&key) {
            let mut list = col().w_full().gap(2.0).pl(14.0 + space::S2);
            for f in &d.files {
                list = list.child(
                    row().w_full().gap(space::S2).center_y()
                        .child(text(f.path.clone()).font(type_::LABEL.mono()).color(p.t.text).truncate().grow(1.0).shrink())
                        .child(text(line_counts(f.added, f.removed)).font(type_::LABEL.mono()).color(p.t.text_secondary)),
                );
            }
            let hidden = d.changed.saturating_sub(d.files.len() as u64);
            if hidden > 0 {
                list = list.child(text(format!("and {hidden} more")).font(type_::LABEL).color(p.t.text_secondary));
            }
            body = body.child(list);
        }
    }
    for (i, check) in r.checks.iter().enumerate() {
        let line = check_row(check.passed, check.name.clone(), duration(check.duration_ms), p);
        // A command that passed and printed nothing has nothing to unfold.
        if check.summary.is_empty() || check.summary == "exit 0" {
            body = body.child(line);
            continue;
        }
        let key = format!("log:{task_id}:{i}");
        body = body.child(folding(s, line, key.clone(), format!("{} output", check.name), p));
        if s.unfolded.contains(&key) {
            // Plain monospace: a test runner's output, not Markdown.
            let output = el().w_full().px(space::S2).py(space::S2).radius(radius::SM).fill(p.t.bg).border(1.0, p.t.card_border)
                .child(text(check.summary.clone()).font(type_::LABEL.mono()).color(p.t.text_secondary).wrap().wrap_anywhere());
            body = body.child(col().w_full().pl(14.0 + space::S2).child(output));
        }
    }
    let merge_label = if r.clean_merge { "Clean merge into main" } else { "Conflicts with main" };
    body.child(check_row(r.clean_merge, merge_label.into(), String::new(), p))
}

/// Opens the artifact's file when pressed; keyed `artifact:<taskId>:<index>` and labelled with its label.
fn artifact_link(task_id: &str, index: usize, a: &Artifact, content: El) -> El {
    let path = a.path.clone();
    content.key(format!("artifact:{task_id}:{index}")).role("button").label(a.label.clone()).cursor(Cursor::Pointer)
        .on_press(move |s: &mut Ui| s.api.open_path(&path))
}

/// A screenshot fitted to the card's width, at most 220 pt tall and never above its own size, its label under it.
/// While it decodes, or when the file is missing or isn't an image, the label stands in with a muted line.
fn screenshot(s: &Ui, task_id: &str, index: usize, a: &Artifact, p: Palette, scale: f32) -> El {
    let caption = text(a.label.clone()).font(type_::LABEL).color(p.t.text_secondary).truncate();
    let image = s.images.get(&a.path);
    let picture = match image.map(|i| (i.size(), i.error().is_some())) {
        Some((Some([w, h]), false)) if w > 0 && h > 0 => {
            let image = image.expect("matched above");
            let thumb = el().aspect_fit(w as f32 / h as f32).max_w(w as f32 / scale).max_h(220.0).radius(radius::SM)
                .border(1.0, p.t.card_border).pixels_fit(image.pixels(), SurfaceFit::Fill);
            return col().w_full().gap(space::S1).child(artifact_link(task_id, index, a, thumb)).child(caption);
        }
        Some((_, false)) => "loading image…",
        _ => "image unavailable",
    };
    let line = row().w_full().gap(space::S2).child(caption.shrink()).child(text(picture).font(type_::LABEL).color(p.t.text_secondary));
    artifact_link(task_id, index, a, line)
}

fn receipt(s: &Ui, item: &FeedItem, c: &ReceiptCard, p: Palette, scale: f32) -> El {
    if item.resolved {
        return resolved_line("Handled", &item.body, p);
    }
    let r = &c.receipt;
    let verified = r.verdict == "verified";
    let commit: String = r.commit.chars().take(7).collect();
    let sub = format!("{} · {} · {commit}", c.repo, c.branch);
    let mut card = card(p).child(card_header(if verified { "VERIFIED" } else { "REJECTED" }, if verified { p.pass } else { p.fail }, &c.title, &sub, p));

    card = card.child(receipt_body(s, &c.task_id, r, p));

    if !r.summary.is_empty() {
        card = card.child(markdown_text(&r.summary, &item.seq.to_string(), p.t.text_secondary, p));
    }
    let artifacts = r.artifacts.iter().enumerate();
    for (i, a) in artifacts.clone().filter(|(_, a)| images::is_image(&a.path)) {
        card = card.child(screenshot(s, &c.task_id, i, a, p, scale));
    }
    let files: Vec<(usize, &Artifact)> = artifacts.filter(|(_, a)| !images::is_image(&a.path)).collect();
    if !files.is_empty() {
        let mut list = row().w_full().gap(space::S2).flex_wrap().center_y().child(text("Artifacts").font(type_::LABEL).color(p.t.text_secondary));
        for (i, a) in files {
            list = list.child(artifact_link(&c.task_id, i, a, text(a.label.clone()).font(type_::LABEL).color(p.accent)));
        }
        card = card.child(list);
    }

    let id = c.task_id.clone();
    if s.rework.as_deref() == Some(id.as_str()) {
        let (field_id, send) = (id.clone(), id.clone());
        let edit = s.notes.get(&id).cloned().unwrap_or_else(|| TextEdit::new(""));
        card = card.child(
            el().w_full().h(30.0).px(space::S2).center_y().radius(radius::MD).fill(p.t.bg).border(1.0, p.t.card_border).child(
                text_input(&edit, type_::BODY).key(format!("note:{id}")).label("What to fix").single_line().w_full().color(p.t.text)
                    .placeholder("What should change?", p.t.text_secondary)
                    .on_edit(edit_access(move |s: &mut Ui| s.notes.entry(field_id.clone()).or_insert_with(|| TextEdit::new(""))))
                    .on_submit({
                        let id = id.clone();
                        move |s: &mut Ui, _| s.send_back(&id)
                    }),
            ),
        );
        return card.child(
            row().w_full().gap(space::S2).justify_end()
                .child(button(format!("cancel-note:{id}"), "Cancel", false, p, move |s| s.rework = None))
                .child(button(format!("send-back:{id}"), "Send back", true, p, move |s| s.send_back(&send))),
        );
    }

    let (merge, rework, discard) = (id.clone(), id.clone(), id.clone());
    card.child(
        row().w_full().gap(space::S2).justify_end()
            .child(button(format!("discard:{id}"), "Discard", false, p, move |s| s.act(&discard, Action::Discard, None)))
            .child(button(format!("rework:{id}"), "Send back…", false, p, move |s| {
                s.notes.entry(rework.clone()).or_insert_with(|| TextEdit::new("")).focused = true;
                s.rework = Some(rework.clone());
            }))
            .child(button(format!("merge:{id}"), "Merge", true, p, move |s| s.act(&merge, Action::Merge, None))),
    )
}
