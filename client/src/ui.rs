//! The window: one stream of bubbles and cards over a composer, with a warning on top while domod is down (spec §5.2).
//! Every control has a stable key (`approve:<callId>`, `reply:<id>`, `composer`, …) for the headless tree.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use rune::{
    ClipboardContent, Color, Cursor, Cx, El, FileDialogOptions, MotionIntent, ScrollSpec, SurfaceFit, TextEdit, Transition, Tx, col,
    edit_access, el, icon, row, text, text_input,
};
use rune_kit::{ButtonVariant, ControlSize, Markdown, SortDir, TableState, TextInput};
use serde_json::Value;

use crate::api::{Api, Upload};
use crate::artifacts::{self, ArtifactStage, DocComment, DocCommentDraft, DocSelection, LoadedArtifact};
use crate::attachments::Staging;
use crate::design::{self, PushButton, Themed, Theme, Tone, icons, layout, space, status_pill};
use crate::images::{self, Images};
use crate::link::Link;
use crate::markdown::{LinkTarget, link_target, split_links};
use crate::model::{Model, Older};
pub use crate::prefs::TasksView;
use crate::protocol::{
    Artifact, ArtifactComment, ArtifactKind, ArtifactRef, Attachment, DecisionCard, DecisionEvidence, DecisionOutcome, DecisionTone,
    FeedItem, FeedKind, FeedPage, ReportedTask, Request, ServerEvent, StateSnapshot, TaskStatus,
};

pub const FIXTURE: &str = include_str!("../fixtures/state.json");

/// How many of the newest items the chat draws. Every commit (each streamed token among them) rebuilds and lays out
/// every drawn item, about 4 µs per short message in release: 200 is under 1 ms, 2,000 would spend a 120 Hz frame.
/// It is also what `GET /state` sends, so a fresh window draws all it has.
const CHAT_WINDOW: usize = crate::model::SNAPSHOT_FEED;
/// How many more items one Load earlier draws, and one `GET /feed` asks for.
const EARLIER_BATCH: usize = 50;

const WAIT_FOR_UPLOADS: &str = "Wait for the files to finish uploading.";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Page {
    #[default]
    Chat,
    Inbox,
    Tasks,
    Schedules,
    Agents,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Conn {
    Connecting,
    Up,
    Down,
}

struct PendingDecision {
    id: String,
    seq: u64,
    outcome: DecisionOutcome,
    confirmed: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PendingSend {
    pub id: u64,
    pub text: String,
    pub attachments: Vec<Attachment>,
    pub artifact_ref: Option<ArtifactRef>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LightboxSource {
    /// Local artifact image decoded by path (`Ui::images.get`).
    File(String),
    /// User-attached uploaded image decoded by upload id (`Ui::images.upload`).
    Upload { id: String, extension: &'static str },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Lightbox {
    pub id: String,
    pub source: LightboxSource,
    pub label: String,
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
    /// The decision whose inline reply field is open, and any typed replies by decision id.
    pub reply_open: Option<String>,
    pub replies: HashMap<String, TextEdit>,
    pending: Option<PendingDecision>,
    /// Unfolded board cards (`expand:<taskId>`).
    pub unfolded: HashSet<String>,
    /// The last request domod refused or that couldn't reach it.
    pub error: Option<String>,
    /// The app's hold on domod itself (its log, and restarting it when the app manages it); none headless.
    pub daemon: Option<Daemon>,
    /// Whether AppKit took the window frame to remember (`rune_mac::remember_frame`).
    pub frame_remembered: bool,
    /// Decoded images in the chat and tasks (artifacts, attachments), by path or upload id.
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
    pub theme: design::ThemePreset,
    /// The key of the one open select (Agents, Settings), if any.
    pub open_select: Option<String>,
    /// Each role's searchable model list (Agents).
    pub model_pickers: [rune_kit::ComboboxState; 3],
    /// Fallback picker state if a teammate is removed while its combobox closes.
    pub scratch_model_picker: rune_kit::ComboboxState,
    pub settings: crate::settings::Settings,
    /// Headless/preview flag for showing the living design-system gallery in place of a page.
    pub gallery: bool,
    /// The oldest seq the chat draws, once Load earlier or Answer in Chat reached back; `None` is the newest
    /// [`CHAT_WINDOW`]. A floor, so items arriving below never take away the history above.
    pub chat_floor: Option<u64>,
    pub tasks_view: TasksView,
    /// Failed tasks moved to Done ([`crate::prefs::dismissed`]).
    pub dismissed: HashSet<String>,
    /// Done shows every task, not only the newest.
    pub done_all: bool,
    /// Schedules whose cancel POST is currently in flight.
    pub cancelling_schedules: HashSet<String>,
    /// Last 15s bucket drawn while Schedules sits idle so relative `Next: in ...` labels stay fresh.
    last_schedule_tick: Option<i64>,
    /// Messages shown as sent before domod echoes them back.
    pub pending_sends: Vec<PendingSend>,
    next_pending_send_id: u64,
    /// The element key a feed item keeps from the bubble that stood in for it before it arrived: a sent message's
    /// `pending-send:<id>`, domo's streamed reply's `domo-reply:<n>`. Rune keeps the element, so an entrance under way
    /// carries on and nothing mounts twice. Items without one are `item:<seq>`.
    kept_keys: HashMap<u64, String>,
    /// The latest bubbles to arrive while Chat was on screen, by element key: they enter by their material and
    /// domo's reveal its words. The next arrival ends theirs ([`Ui::arrive`]) and leaving Chat clears them, so
    /// history, snapshots, what arrived on another page and a chat coming back into view mount whole.
    fresh: HashSet<String>,
    /// Every bubble that arrived while Chat was on screen, since it last came into view: domo's keep the word tree
    /// they mounted with ([`prose`]), so ending their reveal doesn't mount their words again.
    live: HashSet<String>,
    /// The reply domo is streaming (`domo-reply:<n>`), while `model.typing` holds its words.
    reply: Option<u64>,
    replies_seen: u64,
    /// Open screenshot preview lightbox.
    pub lightbox: Option<Lightbox>,
    /// Right-side Artifact Stage for Document and Table artifacts, plus parsed file cache and table/feedback state.
    pub artifact_stage: Option<ArtifactStage>,
    pub artifact_cache: HashMap<String, LoadedArtifact>,
    pub artifact_table: TableState,
    pub artifact_feedback: TextEdit,
    /// Inline Document selection, right-column comment rail state, composer draft, and saved comments keyed by path.
    pub doc_selection: Option<DocSelection>,
    pub doc_composer: Option<DocCommentDraft>,
    pub doc_comment_input: TextEdit,
    pub doc_comments: HashMap<String, Vec<DocComment>>,
    pub active_doc_comment: Option<u64>,
    pub doc_comments_rail_open: Option<bool>,
    next_doc_comment_id: u64,
    /// Optional fixed typing-cadence override (`0.0..=1.0`) for headless preview scenes.
    pub fx_cadence_preview: Option<f32>,
    /// When the wait for domo's reply to an acknowledged message stops showing as thinking (`now_ms`), if no word,
    /// activity or reply has ended it first. domod reports activity only for tools and reasoning, so a plain reply
    /// would otherwise show nothing until its first word; the deadline keeps a turn domo never answers from
    /// thinking forever.
    thinking_until: Option<f64>,
    /// Headless scenes only: domod events to receive at these seconds of the run's clock, as if streamed
    /// ([`Ui::poll_demo`]), so a scene can show a reply arriving.
    pub demo: std::collections::VecDeque<(f64, ServerEvent)>,
}

/// How long an acknowledged message shows domo thinking with nothing else from domod.
const THINKING_FOR_MS: f64 = 60_000.0;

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
        let (tasks_view, dismissed) = (crate::prefs::tasks_view(&prefs), crate::prefs::dismissed(&prefs));
        Ui {
            model: Model::default(),
            conn: Conn::Connecting,
            sock,
            api,
            link: None,
            composer: TextEdit::new(""),
            staging: Staging::default(),
            drop_over: false,
            reply_open: None,
            replies: HashMap::new(),
            pending: None,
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
            theme: crate::prefs::theme(&prefs),
            prefs,
            open_select: None,
            model_pickers: Default::default(),
            scratch_model_picker: Default::default(),
            settings: Default::default(),
            gallery: false,
            chat_floor: None,
            tasks_view,
            dismissed,
            done_all: false,
            cancelling_schedules: HashSet::new(),
            last_schedule_tick: None,
            pending_sends: Vec::new(),
            next_pending_send_id: 1,
            kept_keys: HashMap::new(),
            fresh: HashSet::new(),
            live: HashSet::new(),
            reply: None,
            replies_seen: 0,
            lightbox: None,
            artifact_stage: None,
            artifact_cache: HashMap::new(),
            artifact_table: TableState::new().key("artifact-table").multi_select(true),
            artifact_feedback: TextEdit::new(""),
            doc_selection: None,
            doc_composer: None,
            doc_comment_input: TextEdit::new(""),
            doc_comments: HashMap::new(),
            active_doc_comment: None,
            doc_comments_rail_open: None,
            next_doc_comment_id: 1,
            fx_cadence_preview: None,
            thinking_until: None,
            demo: Default::default(),
        }
    }

    pub(crate) fn request_domod_restart(&mut self) {
        self.settings.restart_scheduled = true;
        self.settings.restart_toast_hidden = false;
        self.restart_if_idle();
    }

    pub(crate) fn cancel_scheduled_restart(&mut self) {
        self.settings.restart_scheduled = false;
    }

    fn restart_if_idle(&mut self) {
        if self.settings.restart_scheduled && !self.model.tasks_running() {
            self.restart_domod();
        }
    }

    /// Restarts domod when the app manages it (off the UI thread); false when it doesn't.
    pub fn restart_domod(&mut self) -> bool {
        let Some(Daemon { managed: Some(m), sock, home, report }) = &self.daemon else { return false };
        let (m, sock, home, report) = (m.clone(), sock.clone(), home.clone(), report.clone());
        self.error = None;
        if self.settings.restart_pending || self.settings.restart_scheduled {
            let notice = self.settings.notice.get_or_insert_with(|| crate::settings::Notice { title: "domod".into(), detail: None });
            notice.detail = Some("Restarting domod…".into());
            self.settings.restart_pending = false;
            self.settings.restart_scheduled = false;
            self.time_notice();
        }
        std::thread::spawn(move || {
            if let Err(e) = crate::domod::restart(&m, &sock, &home) {
                report(e);
            }
        });
        true
    }

    /// Stable element key for a feed item: the stand-in bubble's key it took over ([`Ui::kept_keys`]), or `item:<seq>`.
    pub fn feed_item_key(&self, seq: u64) -> String {
        self.kept_keys.get(&seq).cloned().unwrap_or_else(|| format!("item:{seq}"))
    }

    /// The sent message `item` echoes, if it is one still waiting.
    fn pending_match(&self, item: &FeedItem) -> Option<usize> {
        self.pending_sends.iter().position(|p| {
            p.text == item.body
                && p.artifact_ref == item.artifact_ref
                && p.attachments.len() == item.attachments.len()
                && p.attachments.iter().zip(&item.attachments).all(|(a, b)| a.id == b.id)
        })
    }

    fn reconcile_pending_user_item(&mut self, item: &FeedItem) {
        if let Some(pos) = self.pending_match(item) {
            let removed = self.pending_sends.remove(pos);
            self.kept_keys.insert(item.seq, format!("pending-send:{}", removed.id));
        }
    }

    /// Shows `page`. Leaving Chat ends every entrance and word reveal there ([`Ui::fresh`]).
    pub fn show(&mut self, page: Page) {
        if page != Page::Chat {
            self.fresh.clear();
            self.live.clear();
        }
        self.page = page;
    }

    /// Whether the bubble keyed `key` still arrives by its material: an entrance on mount and, for domo, its words
    /// revealed.
    pub fn entering(&self, key: &str) -> bool {
        self.fresh.contains(key)
    }

    /// Marks the bubble keyed `key` as arriving in view, when Chat is on screen to see it. The bubbles that arrived
    /// before it have landed and are history from here, so the next animated commit can't replay their entrance or
    /// reveal; only the reply domo is still streaming keeps revealing the words still to come.
    fn arrive(&mut self, key: String) {
        if self.page == Page::Chat {
            let streaming = (self.reply.is_some() && !self.model.typing.is_empty()).then(|| self.reply_key());
            self.fresh.retain(|k| Some(k) == streaming.as_ref());
            self.live.insert(key.clone());
            self.fresh.insert(key);
        }
    }

    /// Drops the entrance and reveal of bubbles the chat window no longer draws: one brought back by Load earlier is
    /// history by then and mounts whole.
    fn forget_trimmed(&mut self) {
        if self.live.is_empty() {
            return;
        }
        let reply = self.reply_key();
        let drawn: HashSet<String> = self.model.feed[self.chat_start()..].iter().map(|i| self.feed_item_key(i.seq)).collect();
        let keep = |k: &String| drawn.contains(k) || k.starts_with("pending-send:") || *k == reply;
        self.fresh.retain(keep);
        self.live.retain(keep);
    }

    /// The element key of the reply domo is streaming.
    fn reply_key(&self) -> String {
        format!("domo-reply:{}", self.reply.unwrap_or_default())
    }

    fn next_reply(&mut self) -> u64 {
        self.replies_seen += 1;
        self.replies_seen
    }

    /// Whether `ev` moves the conversation on screen: domo starts to look, its reply starts, or a message arrives
    /// in a bubble of its own. Rune lands a commit no input caused at once (`El::transition`), so these ask for
    /// motion; an echo or a reply landing in the bubble already there, snapshots, tasks and the rest don't.
    pub fn animates(&self, ev: &ServerEvent) -> bool {
        match ev {
            ServerEvent::Typing { .. } => self.model.typing.is_empty(),
            ServerEvent::Activity { label } => label.is_some() && self.model.activity.is_none(),
            ServerEvent::Feed { item } => {
                let new = self.model.feed.binary_search_by_key(&item.seq, |f| f.seq).is_err();
                match bubble_sender(item) {
                    Some(true) => new && self.pending_match(item).is_none(),
                    Some(false) => new && self.model.typing.is_empty(),
                    None => false,
                }
            }
            _ => false,
        }
    }

    /// An event from domod's stream, in the commit it arrived in.
    pub fn receive(&mut self, ev: ServerEvent, tx: &mut Tx) {
        if self.animates(&ev) {
            tx.animated();
        }
        self.apply(ev);
    }

    /// Merges a `/state` snapshot and starts decoding any new artifact screenshots.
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
                self.show(Page::Chat);
            }
            _ => self.settings.setup = setup,
        }
        let newly_added_user_items: Vec<FeedItem> = if self.pending_sends.is_empty() {
            Vec::new()
        } else {
            let mut seen = HashSet::new();
            snapshot
                .feed
                .iter()
                .filter(|i| {
                    i.kind == FeedKind::User
                        && seen.insert(i.seq)
                        && self.model.feed.binary_search_by_key(&i.seq, |f| f.seq).is_err()
                })
                .cloned()
                .collect()
        };
        self.model.load(snapshot);
        self.restart_if_idle();
        for item in &newly_added_user_items {
            self.reconcile_pending_user_item(item);
        }
        // A snapshot (every reconnect takes one) says what domo is doing; a wait from before it doesn't carry over.
        self.thinking_until = None;
        if self.model.typing.is_empty() {
            self.reply = None;
        } else if self.reply.is_none() {
            self.reply = Some(self.next_reply());
        }
        self.cancelling_schedules.retain(|id| self.model.schedules.iter().any(|sc| &sc.id == id));
        self.sync_pending_decision();
        self.sync_images();
    }

    pub fn apply(&mut self, ev: ServerEvent) {
        let mut new_user_item = None;
        match &ev {
            ServerEvent::Feed { item } if self.model.feed.binary_search_by_key(&item.seq, |f| f.seq).is_err() => match bubble_sender(item) {
                Some(true) if self.pending_match(item).is_some() => new_user_item = Some(item.clone()),
                Some(true) => {
                    self.arrive(format!("item:{}", item.seq));
                }
                // The reply takes over the bubble its words streamed into, or opens one of its own.
                Some(false) => {
                    let key = match self.reply.take() {
                        Some(n) if !self.model.typing.is_empty() => format!("domo-reply:{n}"),
                        _ => {
                            let key = format!("domo-reply:{}", self.next_reply());
                            self.arrive(key.clone());
                            key
                        }
                    };
                    self.kept_keys.insert(item.seq, key);
                }
                None => {}
            },
            ServerEvent::Typing { .. } if self.model.typing.is_empty() => {
                self.reply = Some(self.next_reply());
                let key = self.reply_key();
                self.arrive(key);
            }
            ServerEvent::TypingEnd => self.reply = None,
            _ => {}
        }
        // Words, a reply, or a run that ended in silence (its activity cleared) end the wait.
        if matches!(&ev, ServerEvent::Typing { .. } | ServerEvent::TypingEnd | ServerEvent::Activity { label: None })
            || matches!(&ev, ServerEvent::Feed { item } if item.kind == FeedKind::Domo)
        {
            self.thinking_until = None;
        }
        let tasks_updated = matches!(ev, ServerEvent::Tasks { .. });
        let incoming_artifacts = match &ev {
            ServerEvent::Feed { item } if !item.artifacts.is_empty() => Some(item.artifacts.clone()),
            _ => None,
        };
        self.model.apply(ev);
        if let Some(arts) = incoming_artifacts {
            self.refresh_open_artifact_revision(&arts);
        }
        if tasks_updated {
            self.restart_if_idle();
        }
        if let Some(item) = &new_user_item {
            self.reconcile_pending_user_item(item);
        }
        self.forget_trimmed();
        self.cancelling_schedules.retain(|id| self.model.schedules.iter().any(|sc| &sc.id == id));
        self.sync_pending_decision();
        self.sync_images();
    }

    /// A click on one of Domo's system notifications: what it was about is on Chat.
    pub fn notification_clicked(&mut self) {
        self.show(Page::Chat);
        self.close_settings();
    }

    /// Starts decoding artifact screenshots, and fetching from domod the images attached to messages and to the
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

    /// Sends what the composer holds. Read back up the thread or not, the chat glides down to the new bubble so its
    /// entrance plays in view, and follows the conversation from there.
    fn send_composer(&mut self, tx: &mut Tx) {
        let Some(attachments) = self.staging.ready() else {
            self.error = Some(WAIT_FOR_UPLOADS.into());
            return;
        };
        // Only the ends: a pasted traceback keeps its inner lines and indentation.
        let text = self.composer.text.trim_end().trim_start_matches(['\n', '\r']).to_owned();
        if text.trim().is_empty() && attachments.is_empty() {
            return;
        }
        let staged_metas: Vec<Attachment> = self.staging.files.iter().filter_map(|f| f.uploaded.clone()).collect();
        self.send_message(text, attachments, staged_metas, None, tx);
        self.composer.clear();
        // Only the files: local ids keep counting, so a late answer for a removed file finds no chip to land on.
        self.staging.files.clear();
    }

    fn send_message(
        &mut self,
        text: String,
        attachments: Vec<String>,
        staged_metas: Vec<Attachment>,
        artifact_ref: Option<ArtifactRef>,
        tx: &mut Tx,
    ) {
        self.send_message_with_recovery(text, attachments, staged_metas, artifact_ref, None, tx);
    }

    fn send_message_with_recovery(
        &mut self,
        text: String,
        attachments: Vec<String>,
        staged_metas: Vec<Attachment>,
        artifact_ref: Option<ArtifactRef>,
        on_error: Option<Box<dyn FnOnce(&mut Ui) + Send>>,
        tx: &mut Tx,
    ) {
        let id = self.next_pending_send_id;
        self.next_pending_send_id += 1;
        self.arrive(format!("pending-send:{id}"));
        let replies_then = self.replies_seen;
        self.pending_sends.push(PendingSend { id, text: text.clone(), attachments: staged_metas, artifact_ref: artifact_ref.clone() });
        tx.scroll_to_bottom("viewport");
        self.error = None;
        self.api.post_with(
            Request::Send { text, attachments, artifact_ref },
            Box::new(move |s: &mut Ui, answer, tx: &mut Tx| {
                let err = match answer {
                    Ok((status, _)) if status < 300 => {
                        // domod has it: domo is on it, unless its reply already began.
                        if s.replies_seen == replies_then && s.model.typing.is_empty() {
                            if s.thinking_label().is_none() {
                                tx.animated();
                            }
                            s.thinking_until = Some(crate::shell::now_ms() + THINKING_FOR_MS);
                            tx.wake_after(std::time::Duration::from_millis(THINKING_FOR_MS as u64 + 50));
                        }
                        None
                    }
                    Ok((status, body)) => {
                        let reason = body["error"]
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| format!("HTTP {status}"));
                        Some(format!("/send: {reason}"))
                    }
                    Err(e) => Some(e),
                };
                if let Some(reason) = err {
                    s.pending_sends.retain(|p| p.id != id);
                    s.error = Some(reason);
                    if let Some(recover) = on_error {
                        recover(s);
                    }
                }
            }),
        );
        self.chat_floor = None;
    }

    /// Opens a Document or Table artifact in the right-side Stage (or overlay on narrow windows).
    pub fn open_artifact(&mut self, artifact: Artifact) {
        let kind = artifacts::effective_kind(&artifact);
        if !matches!(kind, ArtifactKind::Document | ArtifactKind::Table) {
            self.api.open_path(&artifact.path);
            return;
        }
        let same_family = self
            .artifact_stage
            .as_ref()
            .is_some_and(|st| st.artifact.id.is_some() && st.artifact.id == artifact.id);
        if !same_family {
            self.artifact_feedback.clear();
        }
        let row_count = match artifacts::ensure_loaded(&mut self.artifact_cache, &artifact, kind) {
            LoadedArtifact::Table(t) => t.rows.len(),
            _ => 0,
        };
        self.artifact_table = TableState::new().key("artifact-table").multi_select(true);
        self.doc_selection = None;
        self.doc_composer = None;
        self.active_doc_comment = None;
        self.doc_comments_rail_open = None;
        self.artifact_stage = Some(ArtifactStage::new(artifact, kind, row_count));
    }

    pub fn close_artifact_stage(&mut self) {
        self.artifact_stage = None;
        self.doc_selection = None;
        self.doc_composer = None;
        self.active_doc_comment = None;
        self.doc_comments_rail_open = None;
    }

    pub fn select_artifact_revision(&mut self, rev: u32) {
        let Some(current) = self.artifact_stage.as_ref().map(|st| st.artifact.clone()) else { return };
        let Some(target) = artifacts::revisions_for(&self.model, &current).into_iter().find(|a| a.rev == Some(rev)) else {
            return;
        };
        let kind = artifacts::effective_kind(&target);
        let row_count = match artifacts::ensure_loaded(&mut self.artifact_cache, &target, kind) {
            LoadedArtifact::Table(t) => t.rows.len(),
            _ => 0,
        };
        self.artifact_table = TableState::new().key("artifact-table").multi_select(true);
        self.doc_selection = None;
        self.doc_composer = None;
        self.active_doc_comment = None;
        self.doc_comments_rail_open = None;
        self.artifact_stage = Some(ArtifactStage::new(target, kind, row_count));
    }

    fn refresh_open_artifact_revision(&mut self, incoming: &[Artifact]) {
        let Some(stage) = &self.artifact_stage else { return };
        let Some(open_id) = stage.artifact.id.as_deref() else { return };
        let current_rev = stage.artifact.rev.unwrap_or(0);
        let Some(newer) = incoming
            .iter()
            .filter(|a| a.id.as_deref() == Some(open_id) && a.rev.unwrap_or(0) > current_rev)
            .max_by_key(|a| a.rev.unwrap_or(0))
            .cloned()
        else {
            return;
        };
        self.open_artifact(newer);
    }

    pub fn on_doc_selection_change(&mut self, change: &rune::SelectionChange, tx: &mut Tx) {
        if change.dragging() {
            let had = self.doc_selection.take().is_some();
            if !had {
                tx.live_only();
            }
            return;
        }
        let Some(sel) = change.selection() else {
            self.doc_selection = None;
            return;
        };
        let quote = sel.text().trim();
        if quote.is_empty() {
            self.doc_selection = None;
            return;
        }
        let Some(stage) = &self.artifact_stage else {
            self.doc_selection = None;
            return;
        };
        let Some(LoadedArtifact::Document(doc)) = self.artifact_cache.get(&stage.artifact.path) else {
            self.doc_selection = None;
            return;
        };
        let ranges = artifacts::selection_source_ranges(&doc.raw, sel);
        self.doc_selection = Some(DocSelection { quote: quote.to_owned(), ranges });
    }

    pub fn toggle_doc_comments_rail(&mut self) {
        let shown = artifacts::stage_shows_comment_rail(self);
        self.doc_comments_rail_open = Some(!shown);
    }

    pub fn begin_doc_comment(&mut self, tx: &mut Tx) {
        let Some(sel) = self.doc_selection.take() else { return };
        self.doc_comment_input.clear();
        self.doc_comment_input.focused = true;
        self.active_doc_comment = None;
        self.doc_comments_rail_open = None;
        self.doc_composer = Some(DocCommentDraft {
            quote: sel.quote,
            ranges: sel.ranges,
            editing_id: None,
        });
        tx.clear_text_selection();
        tx.scroll_into_view("doc-comment-composer");
    }

    pub fn cancel_doc_comment(&mut self) {
        self.doc_composer = None;
        self.doc_comment_input.clear();
    }

    pub fn save_doc_comment(&mut self) {
        let _ = self.try_save_doc_comment();
    }

    pub(crate) fn try_save_doc_comment(&mut self) -> bool {
        let body = self.doc_comment_input.text.trim().to_owned();
        if body.is_empty() {
            return false;
        }
        let Some(stage) = &self.artifact_stage else { return false };
        let Some(editing_id) = self.doc_composer.as_ref().map(|d| d.editing_id) else { return false };
        let path = stage.artifact.path.clone();
        if editing_id.is_none()
            && self.doc_comments.get(&path).is_some_and(|list| list.len() >= artifacts::MAX_DOC_COMMENTS)
        {
            self.error = Some(format!(
                "Up to {} inline comments per document. Send or clear some first.",
                artifacts::MAX_DOC_COMMENTS
            ));
            return false;
        }
        let draft = self.doc_composer.take().expect("checked above");
        let entry = self.doc_comments.entry(path).or_default();
        if let Some(edit_id) = draft.editing_id
            && let Some(existing) = entry.iter_mut().find(|c| c.id == edit_id)
        {
            existing.body = body;
            self.active_doc_comment = Some(edit_id);
        } else {
            let id = self.next_doc_comment_id;
            self.next_doc_comment_id += 1;
            entry.push(DocComment { id, quote: draft.quote, ranges: draft.ranges, body });
            self.active_doc_comment = Some(id);
        }
        self.doc_comment_input.clear();
        self.error = None;
        true
    }

    pub fn send_single_doc_comment(&mut self, tx: &mut Tx) {
        let body = self.doc_comment_input.text.trim().to_owned();
        if body.is_empty() {
            return;
        }
        let Some(stage) = &self.artifact_stage else { return };
        let Some(draft) = self.doc_composer.take() else { return };
        let anchor = format!("\"{}\"", artifacts::truncate_quote(&draft.quote, 42));
        let artifact_ref = ArtifactRef {
            id: stage.artifact.id.clone(),
            rev: stage.artifact.rev,
            label: stage.artifact.label.clone(),
            path: stage.artifact.path.clone(),
            kind: Some(stage.kind),
            anchor: Some(anchor),
            excerpt: Some(artifacts::truncate_quote(&draft.quote, 180)),
            comments: vec![ArtifactComment { quote: draft.quote.clone(), body: body.clone() }],
        };
        let restore_raw_body = self.doc_comment_input.text.clone();
        self.send_message_with_recovery(
            body,
            Vec::new(),
            Vec::new(),
            Some(artifact_ref),
            Some(Box::new(move |s: &mut Ui| {
                if s.doc_composer.is_none() {
                    s.doc_composer = Some(draft);
                    s.doc_comment_input = TextEdit::new(restore_raw_body);
                    s.doc_comment_input.focused = true;
                    s.doc_comments_rail_open = None;
                }
            })),
            tx,
        );
        self.doc_comment_input.clear();
    }

    pub fn focus_doc_comment(&mut self, id: u64, tx: &mut Tx) {
        let Some(stage) = &self.artifact_stage else { return };
        let Some(comment) = self
            .doc_comments
            .get(&stage.artifact.path)
            .and_then(|list| list.iter().find(|c| c.id == id))
            .cloned()
        else {
            return;
        };
        self.active_doc_comment = Some(id);
        self.doc_selection = None;
        self.doc_comments_rail_open = None;
        self.doc_comment_input = TextEdit::new(comment.body);
        self.doc_comment_input.focused = true;
        self.doc_composer = Some(DocCommentDraft {
            quote: comment.quote,
            ranges: comment.ranges,
            editing_id: Some(id),
        });
        tx.scroll_into_view(format!("doc-comment-hl:{id}"));
    }

    pub fn delete_doc_comment(&mut self, id: u64) {
        let Some(stage) = &self.artifact_stage else { return };
        if let Some(list) = self.doc_comments.get_mut(&stage.artifact.path) {
            list.retain(|c| c.id != id);
            if list.is_empty() {
                self.doc_comments.remove(&stage.artifact.path);
            }
        }
        if self.active_doc_comment == Some(id) {
            self.active_doc_comment = None;
        }
        if self.doc_composer.as_ref().is_some_and(|d| d.editing_id == Some(id)) {
            self.cancel_doc_comment();
        }
    }

    pub fn clear_doc_comments(&mut self) {
        let Some(stage) = &self.artifact_stage else { return };
        self.doc_comments.remove(&stage.artifact.path);
        self.active_doc_comment = None;
        if self.doc_composer.as_ref().is_some_and(|d| d.editing_id.is_some()) {
            self.cancel_doc_comment();
        }
    }

    pub fn send_doc_comments(&mut self, tx: &mut Tx) {
        let Some(path) = self.artifact_stage.as_ref().map(|st| st.artifact.path.clone()) else { return };
        if let Some(draft) = &self.doc_composer {
            if self.doc_comment_input.text.trim().is_empty() {
                self.cancel_doc_comment();
            } else if draft.editing_id.is_some()
                || self.doc_comments.get(&path).map_or(0, Vec::len) < artifacts::MAX_DOC_COMMENTS
            {
                let _ = self.try_save_doc_comment();
            }
        }
        let list: Vec<DocComment> = {
            let Some(entry) = self.doc_comments.get_mut(&path) else { return };
            let count = entry.len().min(artifacts::MAX_DOC_COMMENTS);
            let taken: Vec<DocComment> = entry.drain(..count).collect();
            if entry.is_empty() {
                self.doc_comments.remove(&path);
            }
            taken
        };
        if list.is_empty() {
            return;
        }
        let Some(stage) = &self.artifact_stage else { return };
        let (text, anchor, excerpt) = if list.len() == 1 {
            let one = &list[0];
            (
                one.body.clone(),
                format!("\"{}\"", artifacts::truncate_quote(&one.quote, 42)),
                Some(artifacts::truncate_quote(&one.quote, 180)),
            )
        } else {
            let lines = list
                .iter()
                .enumerate()
                .map(|(i, c)| format!("{}. Regarding \"{}\": {}", i + 1, artifacts::truncate_quote(&c.quote, 80), c.body))
                .collect::<Vec<_>>()
                .join("\n");
            (lines, format!("{} inline comments", list.len()), None)
        };
        let restore = list.clone();
        let restore_path = path;
        let comments = list
            .into_iter()
            .map(|c| ArtifactComment { quote: c.quote, body: c.body })
            .collect();
        let artifact_ref = ArtifactRef {
            id: stage.artifact.id.clone(),
            rev: stage.artifact.rev,
            label: stage.artifact.label.clone(),
            path: stage.artifact.path.clone(),
            kind: Some(stage.kind),
            anchor: Some(anchor),
            excerpt,
            comments,
        };
        self.active_doc_comment = None;
        self.send_message_with_recovery(
            text,
            Vec::new(),
            Vec::new(),
            Some(artifact_ref),
            Some(Box::new(move |s: &mut Ui| {
                let entry = s.doc_comments.entry(restore_path).or_default();
                let mut combined = restore;
                combined.append(entry);
                *entry = combined;
                s.doc_comments_rail_open = None;
            })),
            tx,
        );
    }

    pub fn clear_artifact_anchor(&mut self) {
        self.artifact_table.clear_selection();
    }

    pub fn sort_artifact_table(&mut self, col_id: &str, dir: SortDir) {
        let Some(stage) = &mut self.artifact_stage else { return };
        let Some(LoadedArtifact::Table(table)) = self.artifact_cache.get(&stage.artifact.path) else { return };
        let Some(col_idx) = artifacts::parse_table_col_id(col_id).filter(|&i| i < table.columns.len()) else { return };
        stage.sorted_order = artifacts::sorted_row_order(table, col_idx, dir);
    }

    pub fn send_artifact_feedback(&mut self, tx: &mut Tx) {
        let text = self.artifact_feedback.text.trim().to_owned();
        if text.is_empty() {
            return;
        }
        let Some(stage) = &self.artifact_stage else { return };
        let loaded = self.artifact_cache.get(&stage.artifact.path);
        let (anchor, excerpt) = artifacts::anchor_and_excerpt(stage, loaded, &self.artifact_table);
        let artifact_ref = ArtifactRef {
            id: stage.artifact.id.clone(),
            rev: stage.artifact.rev,
            label: stage.artifact.label.clone(),
            path: stage.artifact.path.clone(),
            kind: Some(stage.kind),
            anchor,
            excerpt,
            comments: Vec::new(),
        };
        self.send_message(text, Vec::new(), Vec::new(), Some(artifact_ref), tx);
        self.artifact_feedback.clear();
        self.clear_artifact_anchor();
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

    /// A link pressed in a message or task card: a web page opens in the browser, a local file is shown in Finder.
    pub(crate) fn follow_link(&mut self, url: &str, tx: &mut Tx) {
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

    /// Index in `model.feed` of the first item the chat draws.
    pub(crate) fn chat_start(&self) -> usize {
        match self.chat_floor {
            Some(seq) => self.model.feed.partition_point(|f| f.seq < seq),
            None => self.model.feed.len().saturating_sub(CHAT_WINDOW),
        }
    }

    /// Lowers the chat's floor to `seq` if it is above it, so the item with that seq is drawn.
    pub(crate) fn reveal(&mut self, seq: u64) {
        if self.model.feed.get(self.chat_start()).is_none_or(|f| seq < f.seq) {
            self.chat_floor = Some(seq);
        }
    }

    /// Load earlier: draws the next batch the window already holds, or fetches it from domod when it holds none.
    fn load_earlier(&mut self, tx: &mut Tx) {
        let start = self.chat_start();
        if start == 0 {
            return self.load_older();
        }
        tx.keep_on_screen(self.feed_item_key(self.model.feed[start].seq));
        self.chat_floor = Some(self.model.feed[start.saturating_sub(EARLIER_BATCH)].seq);
    }

    /// Fetches the page of history before the oldest item held, unless one is on its way or there is none.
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
                    tx.keep_on_screen(s.feed_item_key(before));
                    if let Some(first) = page.feed.first() {
                        s.reveal(first.seq);
                    }
                    s.model.older_page(page);
                    s.sync_images();
                }
                Err(e) => {
                    s.model.older = Older::Idle;
                    s.error = Some(format!("Couldn't load older messages: {e}"));
                }
            }
        };
        self.api.call("GET", &format!("/feed?before={before}&limit={EARLIER_BATCH}"), None, Box::new(reply));
    }

    fn sync_pending_decision(&mut self) {
        let Some(pending) = &self.pending else { return };
        let in_feed = self.model.feed.binary_search_by_key(&pending.seq, |item| item.seq).ok();
        // A reconnect can miss the resolved event for a card older than /state's feed.
        // The synchronous POST confirms that domod already settled it.
        if pending.confirmed
            && let Some(i) = in_feed
            && self.model.feed.len() - i > crate::model::SNAPSHOT_FEED
        {
            self.model.feed[i].resolved = true;
        }
        let resolved = match in_feed {
            Some(i) => self.model.feed[i].resolved,
            None => !self.model.open_decisions().iter().any(|item| item.seq == pending.seq),
        };
        if resolved {
            let id = pending.id.clone();
            self.replies.remove(&id);
            if self.reply_open.as_deref() == Some(id.as_str()) {
                self.reply_open = None;
            }
            self.pending = None;
        }
    }

    pub(crate) fn decision_button(&self, id: &str, outcome: DecisionOutcome, label: &str) -> PushButton {
        let label = if self.pending.as_ref().is_some_and(|p| p.id == id && p.outcome == outcome) {
            "Working…"
        } else {
            label
        };
        PushButton::new(label).disabled(self.pending.is_some())
    }

    pub(crate) fn decide(&mut self, seq: u64, id: &str, outcome: DecisionOutcome, text: Option<String>) {
        if self.pending.is_some() {
            return;
        }
        let req = Request::Decide { id: id.to_owned(), outcome, text };
        self.pending = Some(PendingDecision { id: id.to_owned(), seq, outcome, confirmed: false });
        self.error = None;
        self.api.call("POST", &req.path(), Some(req.body()), Box::new(move |s, answer, _| {
            // The event stream may already have resolved this card and moved on to another.
            let Some(pending) = s.pending.as_mut().filter(|p| p.seq == seq) else { return };
            let error = match answer {
                Ok((200..=299, _)) => {
                    pending.confirmed = true;
                    s.sync_pending_decision();
                    return;
                }
                Ok((status, body)) => body["error"].as_str().map_or_else(|| format!("HTTP {status}"), str::to_owned),
                Err(e) => e,
            };
            s.pending = None;
            s.error = Some(error);
        }));
    }

    fn submit_reply(&mut self, seq: u64, id: &str, optional: bool) {
        let text = self.replies.get(id).map(|e| e.text.trim().to_owned()).unwrap_or_default();
        if !optional && text.is_empty() {
            return;
        }
        self.decide(seq, id, DecisionOutcome::Reply, (!text.is_empty()).then_some(text));
    }

    pub(crate) fn complete_task(&mut self, task_id: &str) {
        self.post(Request::CompleteTask { task_id: task_id.to_owned() });
    }

    /// Opens Chat with the task named at the front of the composer, so domo knows which delivery the reply is about.
    pub(crate) fn reply_to_task(&mut self, task_id: &str, tx: &mut Tx) {
        let Some(title) = self.model.tasks.iter().find(|t| t.id == task_id).map(|t| t.title.clone()) else { return };
        let prefix = |t: &crate::protocol::TaskView| format!("Re \"{}\" ({}): ", t.title, t.id);
        let draft = &self.composer.text;
        let draft = self.model.tasks.iter().find_map(|t| draft.strip_prefix(&prefix(t))).unwrap_or(draft).to_owned();
        self.composer = TextEdit::new(format!("Re \"{title}\" ({task_id}): {draft}"));
        self.show(Page::Chat);
        tx.focus("composer", false);
    }

    pub(crate) fn discard_task(&mut self, task_id: &str) {
        self.post(Request::DiscardTask { task_id: task_id.to_owned() });
    }

    pub(crate) fn continue_task(&mut self, task_id: &str) {
        self.post(Request::ContinueTask { task_id: task_id.to_owned() });
    }

    pub(crate) fn cancel_schedule(&mut self, id: &str) {
        if !self.cancelling_schedules.insert(id.to_owned()) {
            return;
        }
        let id = id.to_owned();
        let req = Request::CancelSchedule { schedule_id: id.clone() };
        self.error = None;
        self.api.call("POST", &req.path(), Some(req.body()), Box::new(move |s, answer, _| {
            s.cancelling_schedules.remove(&id);
            match answer {
                Ok((200..=299, _)) => s.model.schedules.retain(|sc| sc.id != id),
                Ok((status, body)) => {
                    s.error = Some(body["error"].as_str().map_or_else(|| format!("HTTP {status}"), str::to_owned));
                }
                Err(e) => s.error = Some(e),
            }
        }));
    }

    /// Keeps relative `Next: in ...` / `Last ran ...` labels fresh while the Schedules page sits idle.
    /// What the thinking line says: domo's activity, or "Thinking" while an acknowledged message waits for its reply.
    pub fn thinking_label(&self) -> Option<&str> {
        self.model.activity.as_deref().or_else(|| {
            (self.thinking_until.is_some() && self.conn == Conn::Up && self.model.typing.is_empty()).then_some("Thinking")
        })
    }

    /// Ends a wait for a reply that ran past its deadline.
    pub fn poll_thinking(&mut self) -> bool {
        self.poll_thinking_at(crate::shell::now_ms())
    }

    pub fn poll_thinking_at(&mut self, now_ms: f64) -> bool {
        if self.thinking_until.is_some_and(|until| now_ms >= until) {
            self.thinking_until = None;
            return true;
        }
        false
    }

    /// Receives the scene's scripted domod events that are due by `clock` seconds.
    pub fn poll_demo(&mut self, clock: f64, tx: &mut Tx) -> bool {
        let mut any = false;
        while self.demo.front().is_some_and(|(at, _)| *at <= clock) {
            let (_, ev) = self.demo.pop_front().unwrap();
            self.receive(ev, tx);
            any = true;
        }
        if let Some((at, _)) = self.demo.front() {
            tx.wake_after(std::time::Duration::from_secs_f64((at - clock).max(0.0)));
        }
        any
    }

    pub fn poll_schedules(&mut self, tx: &mut Tx) -> bool {
        self.poll_schedules_at(crate::shell::now_ms(), tx)
    }

    pub fn poll_schedules_at(&mut self, now_ms: f64, tx: &mut Tx) -> bool {
        const STEP_MS: f64 = 15_000.0;
        if self.page != Page::Schedules || self.model.schedules.is_empty() {
            self.last_schedule_tick = None;
            return false;
        }
        let bucket = (now_ms / STEP_MS).floor() as i64;
        let rem_ms = (STEP_MS - now_ms.rem_euclid(STEP_MS)).ceil().clamp(1.0, STEP_MS) as u64 + 50;
        tx.wake_after(std::time::Duration::from_millis(rem_ms));
        match self.last_schedule_tick.replace(bucket) {
            Some(prev) => prev != bucket,
            None => false,
        }
    }
}

/// The editorial empty chat: a welcome, or, when there is no one to take a note yet, why not (domod down, or first
/// run waiting for keys).
fn chat_empty(s: &Ui, t: &Theme) -> El {
    let k = &t.kit;
    let c = &k.c;
    use design::illustrations::{DOMO_RESTING, VAULT_KEYS, WRITING_DESK};
    let setup = s.conn == Conn::Up && s.settings.setup.is_some();
    let (key, art, title, body) = if s.conn == Conn::Down {
        ("chat-offline-editorial", &DOMO_RESTING, "domod is resting", "Chat picks up again as soon as it's back.")
    } else if setup {
        ("chat-setup-editorial", &VAULT_KEYS, "Let's set up the kitchen", "Add your model keys in the Vault, then save to start domod.")
    } else {
        ("chat-empty-editorial", &WRITING_DESK, "What shall we tend to?", "Leave a note below — domo sorts the work and brings back the results.")
    };
    let empty = col()
        .key(key)
        .w_full()
        .pt(64.0)
        .pb(space::XXL)
        .items_center()
        .gap(space::MD)
        .child(icon(art, 124.0).color(c.text_base))
        .child(text(title).font(t.editorial_display()).color(c.text_base))
        .child(text(body).font(t.editorial_italic()).color(c.text_muted).wrap());
    if !setup {
        return empty;
    }
    empty.child(
        PushButton::new("Open Vault")
            .variant(ButtonVariant::Contrast)
            .on_press(|s: &mut Ui| s.open_settings_at(crate::settings::Category::Vault))
            .key("chat-setup-vault")
            .build(t),
    )
}

/// The stream scrolls behind the capsule and clips at the composer’s vertical midpoint.
pub(crate) fn chat(s: &Ui, t: &Theme, scale: f32, cx: &Cx<Ui>) -> El {
    let k = &t.kit;
    let c = &k.c;
    let motion = t.material.motion();
    // The thread moves as one: every bubble follows its new place on the material's spring.
    let mut stream = col().key("stream").w_full().max_w(layout::PAGE_MAX_W).self_center().px(space::MD)
        .pt(rune_kit::shell::TOOLBAR_HEIGHT).gap(space::MD).token_motion(motion.reflow);
    if s.model.feed.is_empty() && s.model.typing.is_empty() && s.model.activity.is_none() && t.is_editorial() {
        stream = stream.child(chat_empty(s, t));
    }
    let start = s.chat_start();
    if start > 0 || (s.model.older != Older::Exhausted && !s.model.feed.is_empty()) {
        let loading = start == 0 && s.model.older == Older::Loading;
        stream = stream.child(
            row().w_full().justify_center().child(
                PushButton::new(if loading { "Loading…" } else { "Load earlier" })
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .disabled(loading)
                    .on_press_tx(|s: &mut Ui, tx: &mut Tx| s.load_earlier(tx))
                    .key("load-earlier")
                    .build(t),
            ),
        );
    }
    let shown = &s.model.feed[start..];
    let typing = !s.model.typing.is_empty();
    // Who sent each bubble in the stream, pending sends after feed and domo's typing last, so a run from one sender joins at its seams.
    let senders: Vec<Option<bool>> = shown
        .iter()
        .map(bubble_sender)
        .chain(s.pending_sends.iter().map(|_| Some(true)))
        .chain(typing.then_some(Some(false)))
        .collect();
    let run = |i: usize| Run {
        after: i > 0 && senders[i].is_some() && senders[i - 1] == senders[i],
        before: senders.get(i + 1).is_some_and(|&next| senders[i].is_some() && next == senders[i]),
    };
    for (i, item) in shown.iter().enumerate() {
        stream = stream.child(feed_item(s, item, run(i), t, scale));
    }
    for (offset, pending) in s.pending_sends.iter().enumerate() {
        let i = shown.len() + offset;
        let scope = format!("pending:{}", pending.id);
        let key = format!("pending-send:{}", pending.id);
        let bubble = user_bubble(s, &scope, &pending.text, &pending.attachments, pending.artifact_ref.as_ref(), run(i), t, scale);
        stream = stream.child(arriving(s, bubble, key, motion.send, motion.intent));
    }
    if typing {
        let i = shown.len() + s.pending_sends.len();
        let words = prose(&s.model.typing, "typing", c.text_base, t, s.fresh.contains(&s.reply_key()).then_some(motion.word_fade), true, true);
        stream = stream.child(arriving(s, bubble_row(false, run(i), words, t), s.reply_key(), motion.open, motion.intent));
    }
    if let Some(label) = s.thinking_label() {
        // Where domo's reply will appear, until it does: the material's dot matrix thinking.
        stream = stream.child(
            row().key("activity").w_full().gap(space::SM).center_y()
                .child(crate::fx::matrix(t.material, t.matrix_ink, layout::MATRIX))
                .child(design::shimmer_text("activity-label", format!("{label}…"), k.ty.ui, c.text_muted, c.text_base, t.matrix_ink, cx)),
        );
    }

    // The viewport ends at the bar's midpoint. Stream padding clears its upper half when pinned.
    let overlap = cx.layout_with("composer-box", |bar| bar[3] / 2.0).unwrap_or_default();
    let resting_gap = if senders.is_empty() && s.thinking_label().is_none() { 0.0 } else { space::XL };
    stream = stream.pb(overlap + resting_gap);
    let dock = col().key("chat-dock").w_full().mt(-overlap).child(composer(s, t, scale, cx));
    let compact = cx.layout_with("chat", |r| r[2] < 480.0).unwrap_or(false);
    let mut root = col().key("chat").w_full().h_full().no_window_drag()
        .on_drop_files(|s: &mut Ui, files, _| {
            for f in files {
                s.attach(Upload::File(f.clone()));
            }
        })
        .on_drop_hover(|s: &mut Ui, over, _| s.drop_over = over);
    // Chat sits inside the framed pane's border; the header blur follows the border's inner corners.
    let corner = t.kit.radius.lg - design::PANE_BORDER;
    if t.is_pixel_glow() {
        root = root.child(crate::fx::slot(crate::fx::MARK_AMBIENT, 2.0, 0.35, 0.0));
    }
    if t.is_aqua() {
        root = root.child(crate::fx::pinstripes(design::aqua::stripes(), design::aqua::STRIPE).radius(corner));
    }
    root
        // Keep the clip on the moving midpoint while the input grows between pixels.
        .child(col().key("viewport").pixel_snap(false).w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: true }).scroll_anchor().child(stream))
        .children(design::CHAT_BLUR_BANDS.map(|(height, sigma, alpha)| {
            // A radius caps at half the box, so a short band's blur runs at least two corners tall and the band's
            // clip cuts it to height. The gradient paints the tint; the band's linear clip fades the blur composite.
            let tall = height.max(2.0 * corner);
            el().pin(Some(0.0), Some(0.0), Some(0.0), None).h(height).a11y_hidden()
                .clip_fade_linear(0.0, 0.0, 0.0, design::CHAT_BLUR_FADE)
                .child(el().w_full().h(tall).corners([corner, corner, 0.0, 0.0]).backdrop_blur(sigma).linear_gradient(
                    std::f32::consts::PI, [(0.0, c.bg_base.alpha(alpha)), (height / tall, c.bg_base.alpha(0.0))],
                ))
        }))
        .child(chat_capsule(s.conn, compact, t))
        .child(dock)
}

fn domo_avatar(t: &Theme, size: f32) -> El {
    let crest = if t.is_editorial() { &design::illustrations::DOMO_CREST } else { &icons::DOMO };
    icon(crest, size).color(t.kit.c.icon_base).a11y_hidden()
}

fn chat_capsule(conn: Conn, compact: bool, t: &Theme) -> El {
    let k = &t.kit;
    let (label, tone) = match conn {
        Conn::Up => ("Domo, connected", Tone::Pass),
        Conn::Down => ("Domo, disconnected", Tone::Danger),
        Conn::Connecting => ("Domo, connecting", Tone::Muted),
    };
    row().key("chat-capsule").role("status").label(label).window_drag()
        .pin(None, Some(space::XXS), None, None).self_center().center_y()
        .px(space::SM).py(space::XS).gap(space::SM).radius(space::XXL)
        .fill(k.c.layer_01).shadow(space::XXS, space::SM, t.shadow_color)
        .child(domo_avatar(t, space::XXL))
        .children((!compact).then(|| text("Domo").key("chat-capsule-name").font(k.ty.ui_medium).color(k.c.text_base).a11y_hidden()))
        .child(el().size(6.0, 6.0).radius(3.0).fill(t.tone(tone).fg).a11y_hidden())
}

pub(crate) fn error_line(s: &Ui, t: &Theme) -> Option<El> {
    s.error.as_ref().map(|err| {
        row().key("error").w_full().max_w(layout::PAGE_MAX_W).self_center().px(space::MD).py(space::XS)
            .child(text(err.clone()).font(t.kit.ty.small).color(t.tone(Tone::Danger).fg).wrap())
    })
}

/// The composer: one rounded bar with + (pick files) on the left and send on the right; once the text needs more than
/// one line between them it moves above them, across the whole bar. Enter sends and Shift+Enter
/// starts a new line, or with ⌘↵ set in Settings, ⌘Enter sends and Enter starts one; it grows with its lines up to eight, then scrolls. Files picked, pasted into it, or dropped anywhere on
/// the chat wait inside the bar as chips.
fn composer(s: &Ui, t: &Theme, scale: f32, cx: &Cx<Ui>) -> El {
    let k = &t.kit;
    let c = &k.c;
    let input = text_input(&s.composer, k.ty.body).key("composer").label("Message domo").w_full().color(c.text_base)
        .caret(c.text_base, k.selection())
        .placeholder("Message domo", c.text_faint)
        .on_edit(|s: &mut Ui| &mut s.composer)
        // ⌘Return sends whichever key is set; plain Return sends or breaks the line as set.
        .on_input_key(|s: &mut Ui, ev, tx| {
            let send = ev.key == rune::Key::Enter && ev.mods.cmd;
            if send {
                s.send_composer(tx);
            }
            send
        })
        .on_submit(|s: &mut Ui, tx| match s.send_key {
            crate::prefs::SendKey::Enter => s.send_composer(tx),
            crate::prefs::SendKey::CommandEnter => s.composer.insert("\n"),
        })
        .on_input_paste(|s: &mut Ui, content, _| s.paste_files(content));
    let ring = if s.drop_over { c.border_focus } else { c.border_base };
    let ready = !s.composer.text.trim().is_empty() || !s.staging.files.is_empty();
    // Under faces (Aqua) the bar is a sunken white well and its two buttons are the only gel on the page: + in
    // silver, send in blue.
    let faces = t.faces.as_ref();
    let attach = match faces {
        Some(f) => round_button("attach", "Attach files", &icons::PLUS, c.layer_02, c.icon_muted, Some(&f.secondary), t),
        None => round_button("attach", "Attach files", &icons::PLUS, c.layer_02, c.icon_muted, None, t).border(0.5, c.border_base),
    }
        .on_press_tx(|_: &mut Ui, tx: &mut Tx| {
            tx.open_file(FileDialogOptions { title: "Attach".into(), ..Default::default() }, |s: &mut Ui, picked, _| {
                if let Ok(Some(path)) = picked { s.attach(Upload::File(path)); }
            });
        });
    // With nothing to send it fades, its gel staying blue as the reference's disabled button does.
    let send = match faces {
        Some(f) => round_button("send", "Send", &icons::ARROW_UP, c.bg_contrast, Color::WHITE, Some(&f.primary), t)
            .opacity(if ready { 1.0 } else { design::FACE_DISABLED }),
        None => round_button("send", "Send", &icons::ARROW_UP, c.bg_contrast, c.text_contrast, None, t).opacity(if ready { 1.0 } else { 0.40 }),
    };
    let send = send
        .on_press_tx(|s: &mut Ui, tx: &mut Tx| s.send_composer(tx));
    let bar_fill = if t.is_editorial() && !t.dark { t.card_bg } else { c.layer_01 };
    // One tree for both layouts, so the field keeps focus, caret and composition: + and send stay pinned to the
    // bottom corners and only the field's insets change, which the bar's height springs with.
    let beside = BUTTON + space::SM;
    let wide = composer_wraps(s, k.ty.body, cx);
    let field = el().key("composer-field").w_full().min_h(32.0).py(6.0).center_y()
        .pl(if wide { space::XS } else { beside }).pr(if wide { space::XS } else { beside }).pb(if wide { 6.0 + beside } else { 6.0 })
        .child(rune::auto_grow(input, 1, 8));
    let bar = col().key("composer-box").w_full().min_h(48.0).padding(space::SM).gap(space::SM).radius(space::XXL);
    let mut bar = match faces {
        Some(f) => f.field.paint(bar, 0.0).shadow(1.0, 6.0, t.shadow_color).border(1.0, if s.drop_over { c.border_focus } else { f.field.edge.map_or(ring, |e| e.1) }),
        None => bar.fill(bar_fill).border(1.0, ring).shadow(2.0, 12.0, t.shadow_color),
    }
    .on_background_press_tx(|_: &mut Ui, tx| tx.focus("composer", false));
    if t.is_pixel_glow() {
        let energy = if !s.model.typing.is_empty() || s.thinking_label().is_some() || s.drop_over {
            1.0
        } else if ready {
            0.85
        } else {
            0.28
        };
        bar = bar.child(crate::fx::slot(crate::fx::MARK_COMPOSER, 0.0, energy, 0.0).radius(space::XXL));
    }
    bar = bar
        // + first, as Tab reaches it; pinned, it takes no room in the column.
        .child(attach.pin(Some(space::SM), None, None, Some(space::SM)))
        .children(error_line(s, t));
    if !s.staging.files.is_empty() {
        let mut chips = row().key("staged").w_full().gap(space::SM).flex_wrap();
        for f in &s.staging.files {
            chips = chips.child(staged_chip(s, f, t, scale));
        }
        bar = bar.child(chips);
    }
    let bar = bar.child(field).child(send.pin(None, None, Some(space::SM), Some(space::SM)));
    col().key("composer-row").w_full().max_w(layout::PAGE_MAX_W).self_center().px(space::MD).pb(space::LG).child(bar)
}

/// The composer's + and send buttons, in points.
const BUTTON: f32 = 32.0;

/// Whether the composer's text takes the wide layout, above + and send: a line break, or text (with any IME
/// composition) that wraps at the narrow width between them. Measured at that width in both layouts, so text that fits
/// the wide one doesn't flip it back. Once wide it stays wide until the text is cleared: pinyin is wider than the hanzi it
/// becomes, so a composition at the line end would otherwise widen the bar and its commit narrow it again, every word.
/// Before the bar's first layout there is no width, and one line is assumed.
fn composer_wraps(s: &Ui, font: rune::TextStyle, cx: &Cx<Ui>) -> bool {
    let (shown, _) = s.composer.display();
    if shown.contains('\n') {
        return true;
    }
    let Some(bar) = cx.layout_with("composer-box", |r| r[2]) else { return false };
    // The bar's padding, then the field's insets beside each button.
    let narrow = bar - 2.0 * space::SM - 2.0 * (BUTTON + space::SM);
    let was_wide = cx.layout_with("composer", move |r| r[2] > narrow + 1.0).unwrap_or(false);
    if was_wide && !shown.is_empty() {
        return true;
    }
    let (_, h) = rune::text::measure(&shown, &[], font, Some(narrow.max(1.0)));
    h > font.line_px() * 1.5
}

/// A 32 pt round button, the composer's + and send: flat in `fill`, or painted with a preset's `face`.
fn round_button(key: &str, label: &str, glyph: &'static rune::Icon, fill: Color, ink: Color, face: Option<&design::Face>, t: &Theme) -> El {
    let b = el().key(key).role("button").label(label).focusable(true).focus_ring(2.0, 1.5, t.kit.c.border_focus).cursor(Cursor::Pointer)
        .w(BUTTON).h(BUTTON).center().radius(BUTTON / 2.0);
    let b = match face {
        Some(f) => f.paint(b, BUTTON).hover(f.hover),
        None => b.fill(fill),
    };
    b.child(icon(glyph, 16.0).color(ink).a11y_hidden())
}

/// A file waiting for the next message: a small thumbnail or its name, "uploading…" until domod has it, and ×.
fn staged_chip(s: &Ui, f: &crate::attachments::Staged, t: &Theme, scale: f32) -> El {
    let k = &t.kit;
    let c = &k.c;
    let local = f.local;
    let face = match f.uploaded.as_ref().and_then(|a| thumbnail(s.images.upload(&a.id)?, 40.0, 120.0, scale, t)) {
        Some(thumb) => thumb,
        None => {
            let line = if f.uploaded.is_some() { f.name.clone() } else { format!("{} · uploading…", f.name) };
            text(line).font(k.ty.small).color(c.text_base).truncate().max_w(220.0)
        }
    };
    let remove = row().key(format!("unstage:{local}")).role("button").label(format!("Remove {}", f.name)).focusable(true).cursor(Cursor::Pointer)
        .size(18.0, 18.0).center().radius(k.radius.sm).hover(c.hover)
        .on_press(move |s: &mut Ui| s.staging.remove(local))
        .child(icon(k.glyph.close, 12.0).color(c.icon_muted).a11y_hidden());
    row().key(format!("staged:{local}")).gap(space::XS).px(space::XS).py(space::XS).center_y()
        .radius(k.radius.md).fill(c.layer_02).border(0.5, c.border_muted)
        .child(face)
        .child(remove)
}

/// An image fitted within `max_h` × `max_w` points and never above its own size, once it has decoded.
fn thumbnail(image: &rune::image::Image, max_h: f32, max_w: f32, scale: f32, t: &Theme) -> Option<El> {
    let [w, h] = image.size()?;
    if w == 0 || h == 0 || image.error().is_some() {
        return None;
    }
    let ratio = w as f32 / h as f32;
    let max_w = (w as f32 / scale).min(max_w).min(max_h * ratio);
    // Chips take the natural fitted width. Message and task images request w_full within the same cap.
    Some(el().w(max_w).max_w(max_w).radius(t.kit.radius.sm).pixels_fit(image.pixels(), SurfaceFit::Fill))
}

/// The files on a user's message: images as thumbnails that open in the lightbox, other files by name and size.
/// Those are only listed: their bytes are on domod's machine, for domo and the coders.
fn attachments_view_for(s: &Ui, scope: &str, attachments: &[Attachment], t: &Theme, scale: f32) -> El {
    let mut list = col().gap(space::XS);
    for (i, a) in attachments.iter().enumerate() {
        let key = format!("attachment:{scope}:{i}");
        let thumb = s.images.upload(&a.id).and_then(|image| thumbnail(image, layout::THUMB_MAX_H, layout::THUMB_MAX_W, scale, t));
        let entry = match (thumb, images::image_extension(&a.mime)) {
            (Some(thumb), Some(extension)) => {
                let id = a.id.clone();
                let label = a.name.clone();
                let lb_id = format!("lightbox:attachment:{scope}:{i}");
                let mut el = thumb.w_full().role("button").cursor(Cursor::Pointer).on_press_tx(move |s: &mut Ui, tx: &mut Tx| {
                    tx.unclipped_flights();
                    s.lightbox = Some(Lightbox {
                        id: lb_id.clone(),
                        source: LightboxSource::Upload { id: id.clone(), extension },
                        label: label.clone(),
                    });
                });
                let lb_match = format!("lightbox:attachment:{scope}:{i}");
                if s.lightbox.as_ref().is_none_or(|lb| lb.id != lb_match) {
                    el = el.matched(lb_match);
                }
                el
            }
            _ => row().gap(space::SM).center_y()
                .child(text(a.name.clone()).font(t.kit.ty.small_medium).color(t.user_bubble_ink).truncate().shrink())
                .child(text(size_label(a.size)).font(t.mono_small()).color(t.user_bubble_ink).opacity(0.75)),
        };
        list = list.child(entry.key(key).label(a.name.clone()));
    }
    list
}

fn user_bubble(
    s: &Ui,
    scope: &str,
    body: &str,
    attachments: &[Attachment],
    artifact_ref: Option<&ArtifactRef>,
    run: Run,
    t: &Theme,
    scale: f32,
) -> El {
    let mut content = col().gap(space::SM);
    if let Some(r) = artifact_ref {
        let k = &t.kit;
        let kind_label = artifacts::kind_badge_label(r.kind.unwrap_or_else(|| {
            artifacts::effective_kind(&Artifact {
                id: r.id.clone(),
                rev: r.rev,
                kind: r.kind,
                label: r.label.clone(),
                path: r.path.clone(),
            })
        }));
        let mut label_parts = format!("{kind_label} · {}", r.label);
        if let Some(rev) = r.rev {
            label_parts.push_str(&format!(" v{rev}"));
        }
        if let Some(anchor) = r.anchor.as_deref().filter(|a| !a.is_empty()) {
            label_parts.push_str(&format!(" · {anchor}"));
        }
        let target = Artifact {
            id: r.id.clone(),
            rev: r.rev,
            kind: r.kind,
            label: r.label.clone(),
            path: r.path.clone(),
        };
        let chip = row()
            .key(format!("artifact-ref:{scope}"))
            .role("button")
            .label(label_parts.clone())
            .cursor(Cursor::Pointer)
            .gap(space::XS)
            .px(space::SM)
            .py(space::XXS)
            .center_y()
            .radius(k.radius.sm)
            .fill(t.user_bubble_ink.alpha(0.12))
            .border(0.5, t.user_bubble_ink.alpha(0.24))
            .on_press(move |s: &mut Ui| s.open_artifact(target.clone()))
            .child(text(label_parts).font(k.ty.small_medium).color(t.user_bubble_ink).truncate().shrink());
        content = content.child(chip);
    }
    if !body.is_empty() {
        content = content.child(text(body.to_owned()).font(t.kit.ty.body).color(t.user_bubble_ink).wrap_anywhere()
            .selectable(true).selection_color(t.kit.selection()));
    }
    if !attachments.is_empty() {
        content = content.child(attachments_view_for(s, scope, attachments, t, scale));
    }
    bubble_row(true, run, content, t)
}

fn size_label(bytes: u64) -> String {
    match bytes {
        b if b < 1024 => format!("{b} B"),
        b if b < 1024 * 1024 => format!("{} KB", b / 1024),
        b => format!("{:.1} MB", b as f64 / 1024.0 / 1024.0),
    }
}

/// Which side a feed item's bubble is on — `Some(true)` for the user's — or `None` for anything drawn as no bubble.
fn bubble_sender(item: &FeedItem) -> Option<bool> {
    if item.decision().is_some() {
        return None;
    }
    match item.kind {
        FeedKind::User => Some(true),
        FeedKind::Domo => Some(false),
        _ => None,
    }
}

fn feed_item(s: &Ui, item: &FeedItem, run: Run, t: &Theme, scale: f32) -> El {
    let key = s.feed_item_key(item.seq);
    if let Some(card) = item.decision() {
        if item.resolved {
            return resolved_line("Decided", &item.body, t).key(key);
        }
        return decision_card(s, item, &card, t, scale, CardPlacement::Chat).key(key);
    }
    let motion = t.material.motion();
    match item.kind {
        FeedKind::User => {
            arriving(
                s,
                user_bubble(s, &item.seq.to_string(), &item.body, &item.attachments, item.artifact_ref.as_ref(), run, t, scale),
                key,
                motion.send,
                motion.intent,
            )
        }
        FeedKind::Domo => {
            // A reply that came in while Chat watched reveals its words; history shows them whole.
            let reveal = s.fresh.contains(&key).then_some(motion.word_fade);
            let words = || prose(&item.body, &item.seq.to_string(), t.kit.c.text_base, t, reveal, false, s.live.contains(&key));
            let completions = delivery_completions(s, item, t);
            let content = if item.artifacts.is_empty() && completions.is_none() {
                words()
            } else {
                let mut col_el = col().gap(space::SM);
                if !item.body.is_empty() {
                    col_el = col_el.child(words());
                }
                col_el
                    .children(artifact_elements(s, &format!("msg:{}", item.seq), &item.artifacts, t, scale))
                    .children(completions)
            };
            arriving(s, bubble_row(false, run, content, t), key, motion.open, motion.intent)
        }
        FeedKind::Notice => notice_line(&item.body, t).key(key),
        // Unknown kinds and cards whose data didn't decode.
        _ => muted_line(&item.body, t).key(key),
    }
}

/// `Complete` for each task a domo reply reports that is still in review; gone once the task leaves review anywhere.
fn delivery_completions(s: &Ui, item: &FeedItem, t: &Theme) -> Option<El> {
    let open: Vec<&ReportedTask> = item
        .tasks
        .iter()
        .filter(|r| s.model.tasks.iter().any(|tv| tv.id == r.id && tv.status == TaskStatus::InReview))
        .collect();
    if open.is_empty() {
        return None;
    }
    let several = item.tasks.len() > 1;
    let buttons = open.into_iter().map(|r| {
        let id = r.id.clone();
        let label = if several { format!("Complete {}", r.title) } else { "Complete".to_owned() };
        PushButton::new(label)
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut Ui| s.complete_task(&id))
            .key(format!("chat-complete:{}:{}", item.seq, r.id))
            .build(t)
    });
    Some(row().gap(space::SM).wrap().children(buttons))
}

/// A bubble keyed `key`. One that arrived while Chat watched ([`Ui::fresh`]) enters by its material; the entrance
/// plays once, when it mounts.
fn arriving(s: &Ui, bubble: El, key: String, entrance: Transition, intent: MotionIntent) -> El {
    if s.fresh.contains(&key) {
        bubble.key(key).transition(entrance).motion_intent(intent)
    } else {
        bubble.key(key)
    }
}

fn muted_line(body: &str, t: &Theme) -> El {
    row().w_full().justify_center().child(text(body.to_owned()).font(t.kit.ty.small).color(t.kit.c.text_muted).wrap())
}

fn notice_line(body: &str, t: &Theme) -> El {
    let accent = t.kit.c.text_accent;
    let mut line = text(body.to_owned()).font(t.kit.ty.small).color(t.kit.c.text_muted)
        .align(rune::Align::Center).wrap_anywhere().shrink();
    let mut spans = Vec::new();
    for range in split_links(body) {
        spans.push(rune::Span::new(range.start, range.end).color(accent).underline(accent));
        let url = &body[range.clone()];
        line = line.link(rune::Link::new(range, url));
    }
    row().w_full().justify_center().child(line.spans(spans).on_link(Ui::follow_link)
        .selectable(true).selection_color(t.kit.selection()))
}

/// Model-written Markdown: paragraphs, lists, links, Mermaid diagrams, and code blocks, the last two with a copy button
/// keyed `copy:<at>:<n>`. Code is plain monospace whatever its language, a diff fence included: this is a chat, not
/// a code viewer (spec §1.2).
fn markdown_text(src: &str, at: &str, color: Color, t: &Theme) -> El {
    prose(src, at, color, t, None, false, false)
}

/// [`markdown_text`] for domo's replies: words that arrive after it mounts fade in over `reveal` seconds, and
/// `streaming` draws an unfinished tail as what it is about to become. A `live` reply, one that arrived on screen,
/// keeps Markdown's tree after its reveal ends.
fn prose(src: &str, at: &str, color: Color, t: &Theme, reveal: Option<f32>, streaming: bool, live: bool) -> El {
    // An unstyled paragraph can use Rune's emergency word breaks directly. Words that stream, reveal or once did stay
    // in Markdown's tree throughout: a second paragraph, a `*` or the reveal ending would otherwise remount them and
    // fade them in again.
    if !streaming && !live && reveal.is_none()
        && let [rune_kit::markdown::Block::Para(p)] = rune_kit::markdown::parse_cached(src).as_slice()
        && p.spans.is_empty() && p.links.is_empty() && p.text == src
    {
        let line = text(p.text.clone()).font(t.kit.ty.body).color(color).wrap_anywhere()
            .exact_lines().selectable(true).selection_color(t.kit.selection()).dir_by_paragraph();
        return match reveal {
            Some(fade) => line.reveal(fade),
            None => line,
        };
    }
    let style = t.markdown_style(color);
    let at = at.to_owned();
    let layer_01 = t.kit.c.layer_01;
    let border_base = t.kit.c.border_base;
    let hover = t.kit.c.hover;
    let icon_muted = t.kit.c.icon_muted;
    let text_muted = t.kit.c.text_muted;
    let copy_glyph = t.kit.glyph.copy;
    let copy_font = t.kit.ty.small_medium;
    let sm = t.kit.radius.sm;
    let mut md = Markdown::new(src).streaming(streaming);
    if let Some(fade) = reveal {
        md = md.reveal(fade);
    }
    // Code blocks and drawn diagrams both carry a Copy button for their source, keyed by their place among the fences.
    // It sits in a code block's top-right corner, where lines rarely reach; a diagram fills its card, so its button
    // sits on a row above it instead of over a node.
    let copy_button = move |index: usize, source: String| {
        row().key(format!("copy:{at}:{index}")).role("button").label("Copy").focusable(true).cursor(Cursor::Pointer)
            .h(22.0).px(space::SM).gap(space::XS).center()
            .radius(sm).fill(layer_01).border(0.5, border_base).hover(hover)
            .on_press_tx(move |_: &mut Ui, tx| tx.copy(source.clone()))
            .child(icon(copy_glyph, 12.0).color(icon_muted).a11y_hidden())
            .child(text("Copy").font(copy_font).color(text_muted).a11y_hidden())
    };
    let copy_diagram = copy_button.clone();
    md
        .selectable(true)
        .scroll_wide(true)
        .on_link_tx(|s: &mut Ui, url, tx| s.follow_link(url, tx))
        .code_frame(move |card, c| {
            col().w_full().child(card).child(copy_button(c.index, c.source.to_owned()).pin(None, Some(4.0), Some(4.0), None))
        })
        .diagram_frame(move |card, d| {
            col().w_full().gap(space::XS)
                .child(row().w_full().justify_end().child(copy_diagram(d.index, d.source.to_owned())))
                .child(card)
        })
        .render(&style)
}

/// Where a bubble sits in a run of consecutive bubbles from one sender.
#[derive(Clone, Copy)]
struct Run {
    /// The bubble above is from the same sender.
    after: bool,
    /// The bubble below is from the same sender.
    before: bool,
}

/// A bubble on its side of the stream: the user's on the right, domo's on the left, in the theme's material.
/// Within a run from one sender the bubbles sit close and tighten the corners where they meet on the sender's side.
fn bubble_row(mine: bool, run: Run, content: El, t: &Theme) -> El {
    let (round, tight) = (t.bubble_radius, t.bubble_join);
    let top = if run.after { tight } else { round };
    let bottom = if run.before { tight } else { round };
    // Top-left, top-right, bottom-right, bottom-left.
    let corners = if mine { [round, top, bottom, round] } else { [top, round, round, bottom] };
    let bubble = design::bubble_surface(t, mine, corners, !run.before).max_w(layout::BUBBLE_MAX_W).shrink()
        // After `shrink`, which zeroes the minimum: never narrower than one line is tall, so its corners keep their room.
        .min_w(design::bubble_short_side(t)).px(space::MD).py(design::BUBBLE_PAD_Y)
        .child(content.shrink());
    let mut r = row().w_full();
    if run.after {
        // The stream's gap, less what keeps the run's bubbles apart.
        r = r.mt(space::XS - space::MD);
    }
    if mine { r.justify_end() } else { r.justify_start() }.child(bubble)
}

fn resolved_line(verb: &str, body: &str, t: &Theme) -> El {
    design::left_lane(
        row().max_w(layout::CARD_MAX_W).shrink().px(space::XS).gap(space::SM).center_y()
            .child(icon(&icons::CHECK, 12.0).color(t.kit.c.icon_faint).a11y_hidden())
            .child(text(format!("{verb} · {body}")).font(t.kit.ty.small).color(t.kit.c.text_muted).truncate().shrink()),
    )
}

pub(crate) fn call_evidence(tool: &str, args: &Value, t: &Theme) -> El {
    let k = &t.kit;
    let mono = |s: String| text(s).font(t.mono_code()).color(k.c.text_base).wrap().wrap_anywhere();
    let muted = |s: String| text(s).font(t.mono_small()).color(k.c.text_muted).wrap().wrap_anywhere();
    let mut call = design::code_well(t).child(text(tool.to_owned()).font(k.ty.small_medium).color(k.c.text_muted).wrap_anywhere());
    let command = args.get("command").and_then(Value::as_str);
    let moves = args.get("moves").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    let moved = |p: &Value| moves.iter().any(|m| m["from"] == *p);
    let paths = args.get("paths").and_then(Value::as_array).filter(|p| tool == "patch" && !(p.is_empty() && moves.is_empty()));
    if let Some(command) = command {
        call = call.child(mono(command.to_owned())).children(permission_lines(&args["permissions"]).into_iter().map(muted));
        if let Some(cwd) = args.get("cwd").and_then(Value::as_str) {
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
        let json = args.to_string();
        let truncated = if json.chars().count() > 240 { format!("{}…", json.chars().take(240).collect::<String>()) } else { json };
        call = call.child(mono(truncated));
    }
    call
}

/// What a legacy Codex call asks for beyond running: `+ network`, then `+ write <path>` and `+ read <path>`.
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

/// `line` with a chevron that says whether `key` is unfolded, folding or unfolding it when pressed.
pub(crate) fn folding(s: &Ui, line: El, key: String, label: String, t: &Theme) -> El {
    let open = s.unfolded.contains(&key);
    toggling(line, key, label, open, t)
}

/// `line` with a chevron that says whether it is `open`, toggling `key` in `unfolded` when pressed.
pub(crate) fn toggling(line: El, key: String, label: String, open: bool, t: &Theme) -> El {
    let chevron = if open { &icons::CHEVRON_DOWN } else { &icons::CHEVRON_RIGHT };
    let line = line.child(icon(chevron, 12.0).color(t.kit.c.icon_muted).a11y_hidden());
    line.key(key.clone()).role("button").label(label).cursor(Cursor::Pointer).on_press(move |s: &mut Ui| {
        if !s.unfolded.remove(&key) {
            s.unfolded.insert(key.clone());
        }
    })
}

/// Opens the artifact's file when pressed; keyed `artifact:<scopeId>:<index>` and labelled with its label.
fn artifact_link(scope_id: &str, index: usize, a: &Artifact, content: El) -> El {
    let path = a.path.clone();
    content.key(format!("artifact:{scope_id}:{index}")).role("button").label(a.label.clone()).cursor(Cursor::Pointer)
        .on_press(move |s: &mut Ui| s.api.open_path(&path))
}

/// A screenshot fitted to its container, at most 220 pt tall and never above its own size, its label under it.
/// Clicking a decoded screenshot opens it in the frosted lightbox by default; while it decodes or when the file
/// is missing, the label stands in with a muted line that opens the path directly.
fn screenshot(s: &Ui, scope_id: &str, index: usize, a: &Artifact, t: &Theme, scale: f32) -> El {
    let k = &t.kit;
    let c = &k.c;
    let caption = text(a.label.clone()).font(k.ty.small).color(c.text_muted).wrap_anywhere();
    let image = s.images.get(&a.path);
    if let Some(thumb) = image.and_then(|i| thumbnail(i, layout::THUMB_MAX_H, f32::INFINITY, scale, t)) {
        let lb_id = format!("lightbox:{scope_id}:{index}");
        let open_id = lb_id.clone();
        let open_path = a.path.clone();
        let open_label = a.label.clone();
        let mut thumb = thumb
            .w_full()
            .border(0.5, c.border_base)
            .key(format!("artifact:{scope_id}:{index}"))
            .role("button")
            .label(a.label.clone())
            .cursor(Cursor::Pointer)
            .on_press_tx(move |s: &mut Ui, tx: &mut Tx| {
                tx.unclipped_flights();
                s.lightbox = Some(Lightbox {
                    id: open_id.clone(),
                    source: LightboxSource::File(open_path.clone()),
                    label: open_label.clone(),
                });
            });
        if s.lightbox.as_ref().is_none_or(|lb| lb.id != lb_id) {
            thumb = thumb.matched(lb_id);
        }
        return col().gap(space::XS).shrink().min_w(0.0).child(thumb).child(caption);
    }
    let picture = if image.is_some_and(|i| i.error().is_none()) { "loading image…" } else { "image unavailable" };
    let line = row().gap(space::SM).shrink().min_w(0.0).child(caption.shrink()).child(text(picture).font(k.ty.small).color(c.text_muted));
    artifact_link(scope_id, index, a, line)
}

fn stageable_artifact_card(s: &Ui, scope_id: &str, index: usize, a: &Artifact, kind: ArtifactKind, t: &Theme) -> El {
    let k = &t.kit;
    let c = &k.c;
    let active = s
        .artifact_stage
        .as_ref()
        .is_some_and(|st| st.artifact.path == a.path || (a.id.is_some() && st.artifact.id == a.id && st.artifact.rev == a.rev));
    let target = a.clone();
    let mut card = row()
        .key(format!("artifact:{scope_id}:{index}"))
        .role("button")
        .label(a.label.clone())
        .cursor(Cursor::Pointer)
        .w_full()
        .gap(space::SM)
        .px(space::MD)
        .py(space::SM)
        .center_y()
        .radius(k.radius.md)
        .fill(if active { c.layer_02 } else { c.layer_01 })
        .border(if active { 1.0 } else { 0.5 }, if active { c.text_accent } else { c.border_base })
        .hover(c.hover)
        .on_press(move |s: &mut Ui| s.open_artifact(target.clone()))
        .child(status_pill(artifacts::kind_badge_label(kind), if active { Tone::Active } else { Tone::Muted }, false, t))
        .child(text(a.label.clone()).font(k.ty.small_medium).color(c.text_base).truncate().grow(1.0).shrink().min_w(0.0));
    if let Some(rev) = a.rev {
        card = card.child(text(format!("v{rev}")).font(t.mono_small()).color(c.text_muted));
    }
    card.child(text("Open").font(k.ty.small_medium).color(c.text_accent))
}

pub(crate) fn artifact_elements(s: &Ui, scope_id: &str, artifacts_list: &[Artifact], t: &Theme, scale: f32) -> Vec<El> {
    let k = &t.kit;
    let mut out = Vec::new();
    let mut stageables = Vec::new();
    let mut files = Vec::new();
    for (i, a) in artifacts_list.iter().enumerate() {
        let kind = artifacts::effective_kind(a);
        match kind {
            ArtifactKind::Image => out.push(screenshot(s, scope_id, i, a, t, scale)),
            ArtifactKind::Document | ArtifactKind::Table => stageables.push((i, a, kind)),
            ArtifactKind::File | ArtifactKind::Other => files.push((i, a)),
        }
    }
    for (i, a, kind) in stageables {
        out.push(stageable_artifact_card(s, scope_id, i, a, kind, t));
    }
    if !files.is_empty() {
        let mut list = row().gap(space::SM).flex_wrap().center_y().shrink().min_w(0.0)
            .child(text("Artifacts").font(k.ty.small).color(k.c.text_muted));
        for (i, a) in files {
            list = list.child(artifact_link(scope_id, i, a, text(a.label.clone()).font(t.mono_small()).color(k.c.text_accent).wrap_anywhere().shrink()));
        }
        out.push(list);
    }
    out
}

/// Placeholder inside a decision card's reply box: advertises telling domo in chat only when `chat_settles` holds.
pub fn reply_placeholder(chat_settles: bool) -> &'static str {
    if chat_settles { "What should change? Or just tell domo." } else { "What should change?" }
}

fn reply_input(s: &Ui, t: &Theme, seq: u64, id: &str, optional: bool, placeholder: &str) -> El {
    let field_id = id.to_owned();
    let submit_id = id.to_owned();
    let edit = s.replies.get(id).cloned().unwrap_or_else(|| TextEdit::new(""));
    TextInput::new(&edit)
        .disabled(s.pending.as_ref().is_some_and(|p| p.id == id))
        .label("Reply")
        .placeholder(placeholder)
        .width(None)
        .on_edit(edit_access(move |s: &mut Ui| s.replies.entry(field_id.clone()).or_insert_with(|| TextEdit::new(""))))
        .on_submit(move |s: &mut Ui, _| s.submit_reply(seq, &submit_id, optional))
        .themed(t)
        .key(format!("reply-input:{id}"))
}

pub(crate) enum CardPlacement {
    Chat,
    Inbox { extra_sub: Option<String>, show_in_chat: Option<u64> },
}

pub(crate) fn decision_card(
    s: &Ui,
    item: &FeedItem,
    d: &DecisionCard,
    t: &Theme,
    scale: f32,
    placement: CardPlacement,
) -> El {
    let (wide, extra_sub, show_in_chat) = match placement {
        CardPlacement::Chat => (false, None, None),
        CardPlacement::Inbox { extra_sub, show_in_chat } => (true, extra_sub, show_in_chat),
    };
    let k = &t.kit;
    let tone = match d.tone {
        DecisionTone::Pass => Tone::Pass,
        DecisionTone::Attention => Tone::Attention,
        DecisionTone::Active => Tone::Active,
        DecisionTone::Danger => Tone::Danger,
        DecisionTone::Muted | DecisionTone::Other => Tone::Muted,
    };
    let mut sub = d.subtitle.clone().unwrap_or_else(|| d.agent.clone());
    if let Some(extra) = extra_sub.filter(|e| !e.is_empty()) {
        sub = if sub.is_empty() { extra } else { format!("{sub} · {extra}") };
    }
    let scope_id = d.task_id.as_deref().unwrap_or(&d.id);

    let mut children: Vec<El> = match &d.evidence {
        DecisionEvidence::Call { tool, args, .. } => vec![call_evidence(tool, args, t)],
        DecisionEvidence::Generic { summary, rows, artifacts } => {
            let mut v = Vec::new();
            if let Some(summary) = summary.as_deref().filter(|s| !s.is_empty()) {
                v.push(markdown_text(summary, &item.seq.to_string(), k.c.text_base, t));
            }
            if !rows.is_empty() {
                let mut table = col().w_full().gap(space::XXS);
                for r in rows {
                    table = table.child(
                        row().w_full().gap(space::SM).center_y()
                            .child(text(r.label.clone()).font(k.ty.small).color(k.c.text_muted).truncate().shrink())
                            .child(el().grow(1.0))
                            .child(text(r.value.clone()).font(if r.mono { t.mono_small() } else { k.ty.ui }).color(k.c.text_base).truncate()),
                    );
                }
                v.push(table);
            }
            v.extend(artifact_elements(s, scope_id, artifacts, t, scale));
            if v.is_empty() {
                v.push(markdown_text(&item.body, &item.seq.to_string(), k.c.text_base, t));
            }
            v
        }
        DecisionEvidence::Other => vec![markdown_text(&item.body, &item.seq.to_string(), k.c.text_base, t)],
    };

    let id = d.id.clone();
    let seq = item.seq;
    let placeholder = reply_placeholder(d.chat_settles);
    let offers = &d.offers;
    let reply_only = offers.reply.is_some() && offers.approve.is_none() && offers.deny.is_none();
    let chat_btn = show_in_chat.map(|seq| {
        let cid = id.clone();
        PushButton::new("View in Chat")
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .on_press_tx(move |s: &mut Ui, tx: &mut Tx| {
                s.show(Page::Chat);
                s.reveal(seq);
                tx.scroll_into_view(s.feed_item_key(seq));
            })
            .key(format!("inbox-chat:{cid}"))
            .build(t)
    });

    let footer = if reply_only {
        let reply_offer = offers.reply.as_ref().expect("checked above");
        let send_id = id.clone();
        let optional = reply_offer.optional;
        let mut bar = row().w_full().gap(space::SM).center_y();
        if let Some(btn) = chat_btn {
            bar = bar.child(btn);
        }
        bar.child(reply_input(s, t, seq, &id, optional, placeholder).grow(1.0).min_w(0.0)).child(
            s.decision_button(&id, DecisionOutcome::Reply, &reply_offer.label)
                .variant(ButtonVariant::Contrast)
                .on_press(move |s: &mut Ui| s.submit_reply(seq, &send_id, optional))
                .key(format!("reply:{id}"))
                .build(t),
        )
    } else if s.reply_open.as_deref() == Some(id.as_str())
        && let Some(reply_offer) = &offers.reply
    {
        let optional = reply_offer.optional;
        let submit_label = reply_offer.submit_label.as_deref().unwrap_or(&reply_offer.label);
        let send_id = id.clone();
        children.push(reply_input(s, t, seq, &id, optional, placeholder));
        let mut bar = row().w_full().gap(space::SM);
        if let Some(btn) = chat_btn {
            bar = bar.center_y().child(btn).child(el().grow(1.0));
        } else {
            bar = bar.justify_end();
        }
        bar.child(
            PushButton::new("Cancel")
                .disabled(s.pending.is_some())
                .variant(ButtonVariant::Neutral)
                .on_press(move |s: &mut Ui| s.reply_open = None)
                .key(format!("cancel-reply:{id}"))
                .build(t),
        )
        .child(
            s.decision_button(&id, DecisionOutcome::Reply, submit_label)
                .variant(ButtonVariant::Contrast)
                .on_press(move |s: &mut Ui| s.submit_reply(seq, &send_id, optional))
                .key(format!("send-reply:{id}"))
                .build(t),
        )
    } else {
        let three_way = offers.approve.is_some() && offers.deny.is_some() && offers.reply.is_some();
        let has_chat = chat_btn.is_some();
        let mut bar = row().w_full().gap(space::SM);
        bar = if three_way || has_chat { bar.center_y() } else { bar.justify_end() };
        let deny_btn = offers.deny.as_ref().map(|deny| {
            let did = id.clone();
            let variant = if three_way { ButtonVariant::GhostMuted } else { ButtonVariant::Neutral };
            s.decision_button(&id, DecisionOutcome::Deny, &deny.label)
                .variant(variant)
                .on_press(move |s: &mut Ui| s.decide(seq, &did, DecisionOutcome::Deny, None))
                .key(format!("deny:{id}"))
                .build(t)
        });
        if three_way {
            if let Some(btn) = deny_btn {
                bar = bar.child(btn);
            }
            if let Some(btn) = chat_btn {
                bar = bar.child(btn);
            }
            bar = bar.child(el().grow(1.0));
        } else {
            if let Some(btn) = chat_btn {
                bar = bar.child(btn).child(el().grow(1.0));
            }
            if let Some(btn) = deny_btn {
                bar = bar.child(btn);
            }
        }
        if let Some(reply_offer) = &offers.reply {
            let rid = id.clone();
            bar = bar.child(
                s.decision_button(&id, DecisionOutcome::Reply, &reply_offer.label)
                    .variant(ButtonVariant::Neutral)
                    .on_press(move |s: &mut Ui| {
                        s.replies.entry(rid.clone()).or_insert_with(|| TextEdit::new("")).focused = true;
                        s.reply_open = Some(rid.clone());
                    })
                    .key(format!("reply:{id}"))
                    .build(t),
            );
        }
        if let Some(approve) = &offers.approve {
            let aid = id.clone();
            bar = bar.child(
                s.decision_button(&id, DecisionOutcome::Approve, &approve.label)
                    .variant(ButtonVariant::Contrast)
                    .on_press(move |s: &mut Ui| s.decide(seq, &aid, DecisionOutcome::Approve, None))
                    .key(format!("approve:{id}"))
                    .build(t),
            );
        }
        bar
    };

    let tag = if d.tag.is_empty() { "Decision" } else { d.tag.as_str() };
    if wide {
        design::wide_ticket_card(tone, tag, &d.subject, &sub, t, children, footer).key(format!("inbox-decision:{id}"))
    } else {
        design::left_lane(design::ticket_card(tone, tag, &d.subject, &sub, t, children, footer).key(format!("card:{}", item.seq)))
    }
}
