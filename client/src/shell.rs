//! The window's inset split view, page toolbars and Settings dialog. Chat supplies its own floating header.

use rune::{Cx, El, ScrollSpec, Tx, col, el, icon, row, text};
use rune_kit::Loader;
use rune_kit::shell::{Sidebar, SidebarRow, SplitView, TOOLBAR_HEIGHT, Toolbar};
use rune_kit::{
    ButtonVariant, Combobox, ComboboxOption, ControlSize, Field, IconButton, IconButtonVariant, Kit,
    ShortcutRecorder, TextInput,
};

use crate::artifacts;
use crate::design::{self, AlertToast, PopUpButton, Themed, PushButton, Segmented, Theme, ToggleSwitch, ThemePreset, Tone, icons, layout, space};
use crate::prefs::SendKey;
use crate::protocol::{
    CODEX_EFFORTS, CoderRuntime, CodexAuth, CodexState, DecisionCard, DecisionEvidence, DecisionOutcome, FeedItem, KeyStatus,
    PI_THINKING_LEVELS, PiState, ScheduleKind, ScheduleView, TaskPulse, TaskStatus, TaskView,
};
use crate::settings::{CLASSIFIER_ROLE, Category, CodexCheck, FieldRef, Load, MAX_TEAMMATES, PiCheck, Surface, TeammateDraft};
use crate::ui::{self, Conn, Page, TasksView, Ui};

pub fn view(s: &Ui, cx: &mut Cx<Ui>) -> El {
    let t = Theme::for_preset(cx.system_dark(), s.theme);
    let k = &t.kit;
    let scale = cx.env().scale;
    let mut layer = Vec::new();
    let vw = cx.layout_with("kit-root", |r| r[2]).unwrap_or(crate::SIZE.0);
    let split_stage = s.page == Page::Chat && s.artifact_stage.is_some() && vw >= artifacts::SPLIT_MIN_WIDTH;
    let (title, main, trailing) = if s.gallery {
        (Some("Design System"), design::gallery(&t), None)
    } else {
        match s.page {
            // SplitView always builds a 48pt band, even without toolbar(). Pin Chat to the
            // entire framed pane so its stream can pass through that otherwise empty band, inside
            // the pane's border: children draw over their parent's border.
            Page::Chat => {
                let b = Some(design::PANE_BORDER);
                if split_stage {
                    let stage_w = artifacts::split_stage_width(s, vw);
                    let split_pane = row()
                        .w_full()
                        .h_full()
                        .min_h(0.0)
                        .min_w(0.0)
                        .child(el().grow(1.0).h_full().min_w(0.0).min_h(0.0).child(ui::chat(s, &t, scale, cx)))
                        .child(el().w(1.0).h_full().fill(k.c.border_base).a11y_hidden())
                        .child(artifacts::view_stage(s, &t, cx, Some(stage_w), false));
                    (None, el().pin(b, b, b, b).child(split_pane), None)
                } else {
                    (None, el().pin(b, b, b, b).child(ui::chat(s, &t, scale, cx)), None)
                }
            }
            Page::Inbox => {
                let page = col().w_full().h_full()
                    .child(inbox(s, &t, scale).shrink().min_h(0.0))
                    .children(ui::error_line(s, &t));
                (Some("Inbox"), page, None)
            }
            Page::Tasks => {
                // Four columns until the page is too narrow for them; the first frame, unmeasured, assumes they fit.
                let fits = cx.layout_with("tasks-scroll", |r| r[2] >= board_min_w()).unwrap_or(true);
                let board = fits && s.tasks_view == TasksView::Board;
                let page = col().w_full().h_full()
                    .child(tasks(s, &t, board, scale).shrink().min_h(0.0))
                    .children(ui::error_line(s, &t));
                (Some("Tasks"), page, fits.then(|| tasks_view_picker(s, &t)))
            }
            Page::Schedules => {
                let page = col().w_full().h_full()
                    .child(schedules(s, &t).shrink().min_h(0.0))
                    .children(ui::error_line(s, &t));
                (Some("Schedules"), page, None)
            }
            Page::Agents => (Some("Agents"), agents(s, &t, &mut layer), Some(save_button(s, &t, "agents-save"))),
        }
    };
    let mut split = SplitView::new(main);
    if let Some(title) = title {
        let mut toolbar = Toolbar::new().title(title);
        if let Some(action) = trailing {
            toolbar = toolbar.trailing(action);
        }
        split = split.toolbar(toolbar);
    }
    let split = split
        .sidebar(&s.sidebar, |s: &mut Ui| &mut s.sidebar, sidebar(s, &t))
        .titlebar_inset(cx.titlebar_inset())
        .frame_inset(space::SM)
        .toolbar_in_panel()
        .sidebar_padding(SIDEBAR_PAD_START, SIDEBAR_PAD_END)
        .hide_sidebar_toggle()
        .reduced_motion(cx.is_reduced_motion())
        .build(k)
        .child(sidebar_toggle(s, cx.titlebar_inset(), k));
    if let Some(at) = s.settings_open {
        settings_dialog(s, &t, at, &mut layer);
    }
    if let Some(region) = toasts(s, &t) {
        layer.push(region);
    }
    if let Some(lb) = &s.lightbox {
        lightbox_dialog(s, lb, &t, scale, cx, &mut layer);
    }
    if s.artifact_stage.is_some() && !split_stage && !s.gallery {
        artifact_stage_dialog(s, &t, cx, &mut layer);
    }
    if !s.gallery && s.lightbox.is_none() {
        artifacts::stage_overlays(s, &t, cx, &mut layer);
    }
    rune_kit::root(split, layer)
}

const SIDEBAR_PAD_START: f32 = 18.0;
const SIDEBAR_PAD_END: f32 = 10.0;
const SIDEBAR_TOGGLE_SIDE: f32 = 28.0;
const SIDEBAR_TOGGLE_PAST_LIGHTS: f32 = 16.0;
const SIDEBAR_TOGGLE_EDGE: f32 = 18.0;
const SIDEBAR_TOGGLE_SHORTCUT: &str = if cfg!(target_os = "macos") { "⇧⌘B" } else { "Ctrl+Shift+B" };

/// Custom Lucide-icon sidebar toggle mirroring `SplitView`'s `in_header` placement and spring motion.
fn sidebar_toggle(s: &Ui, inset: f32, k: &Kit) -> El {
    let open = s.sidebar.is_open();
    let label = if open { "Hide sidebar" } else { "Show sidebar" };
    let inset = inset.max(0.0);
    let lights = if inset > 0.0 { inset + SIDEBAR_TOGGLE_PAST_LIGHTS } else { SIDEBAR_TOGGLE_EDGE };
    let x = if open { s.sidebar.width() - SIDEBAR_PAD_END - SIDEBAR_TOGGLE_SIDE } else { lights };
    let y = space::SM + (TOOLBAR_HEIGHT - SIDEBAR_TOGGLE_SIDE) / 2.0;
    IconButton::new(&icons::SIDEBAR)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Large)
        .label(label)
        .help(label)
        .shortcut(SIDEBAR_TOGGLE_SHORTCUT)
        .on_press(|s: &mut Ui| s.sidebar.toggle())
        .build(k)
        .expanded(open)
        .key("sidebar-toggle")
        .absolute(x, y)
        .motion(k.motion.disclosure)
}

fn lightbox_dialog(s: &Ui, lb: &ui::Lightbox, t: &Theme, scale: f32, cx: &Cx<Ui>, layer: &mut Vec<El>) {
    let k = &t.kit;
    let c = &k.c;
    let (vw, vh) = cx.layout_with("kit-root", |r| (r[2], r[3])).unwrap_or(crate::MIN_SIZE);
    // Keep the frosted overlay and its header buttons inside any viewport down to MIN_SIZE (640x480).
    let max_w = (vw - 2.0 * space::XXL - 2.0 * space::LG - 4.0).clamp(160.0, 720.0);
    let max_h = (vh - 2.0 * space::XXL - 2.0 * space::LG - space::MD - 40.0).clamp(120.0, 480.0);
    let image = match &lb.source {
        ui::LightboxSource::File(path) => s.images.get(path),
        ui::LightboxSource::Upload { id, .. } => s.images.upload(id),
    };
    let body = if let Some(image) = image
        && let Some([w, h]) = image.size()
        && w > 0
        && h > 0
    {
        let ratio = w as f32 / h as f32;
        let mut dw = (w as f32 / scale).min(max_w);
        let mut dh = dw / ratio;
        if dh > max_h {
            dh = max_h;
            dw = dh * ratio;
        }
        row()
            .w_full()
            .justify_center()
            .child(
                el().key("lightbox-image")
                    .matched(lb.id.clone())
                    .w(dw)
                    .h(dh)
                    .radius(k.radius.md)
                    .pixels_fit(image.pixels(), rune::SurfaceFit::Fill),
            )
    } else {
        text("Loading image…").font(k.ty.small).color(c.text_muted)
    };
    let open_btn = match lb.source.clone() {
        ui::LightboxSource::File(path) => PushButton::new("Open in Finder")
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut Ui| s.api.open_path(&path))
            .build(t),
        ui::LightboxSource::Upload { id, extension } => PushButton::new("Open")
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut Ui| s.api.open_upload(&id, extension))
            .build(t),
    }
    .key("lightbox-open");
    let header = row()
        .w_full()
        .gap(space::SM)
        .center_y()
        .child(text(lb.label.clone()).font(k.ty.ui_medium).color(c.text_base).truncate().grow(1.0).shrink())
        .child(open_btn)
        .child(
            IconButton::new(k.glyph.close)
                .variant(IconButtonVariant::Ghost)
                .label("Close")
                .on_press_tx(|s: &mut Ui, tx: &mut Tx| {
                    tx.unclipped_flights();
                    s.lightbox = None;
                })
                .build(k)
                .key("lightbox-close"),
        );
    let panel = col()
        .key("lightbox-dialog")
        .role("dialog")
        .label(lb.label.clone())
        .gap(space::MD)
        .padding(space::LG)
        .radius(k.radius.xl)
        .continuous_corners()
        .fill(c.bg_base)
        .border(0.5, c.border_base)
        .token_motion(k.motion.overlay)
        .child(header)
        .child(body);
    let panel = k
        .elevate(panel, &k.elevation.overlay)
        .modal(true, |s: &mut Ui| s.lightbox = None)
        .modal_click_outside(true);
    layer.push(
        el().key("lightbox-backdrop")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .backdrop_blur(12.0)
            .fill(c.scrim)
            .token_motion(k.motion.overlay)
            .on_press_tx(|s: &mut Ui, tx: &mut Tx| {
                tx.unclipped_flights();
                s.lightbox = None;
            })
            .a11y_hidden(),
    );
    layer.push(el().key("lightbox-layer").absolute(0.0, 0.0).w_full().h_full().padding(space::XXL).center().child(panel));
}

fn artifact_stage_dialog(s: &Ui, t: &Theme, cx: &Cx<Ui>, layer: &mut Vec<El>) {
    let k = &t.kit;
    let c = &k.c;
    let panel = artifacts::view_stage(s, t, cx, None, true)
        .modal(true, |s: &mut Ui| s.close_artifact_stage())
        .modal_click_outside(true);
    layer.push(
        el().key("artifact-stage-backdrop")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .backdrop_blur(12.0)
            .fill(c.scrim)
            .token_motion(k.motion.overlay)
            .on_press(|s: &mut Ui| s.close_artifact_stage())
            .a11y_hidden(),
    );
    layer.push(el().key("artifact-stage-layer").absolute(0.0, 0.0).w_full().h_full().padding(space::XXL).center().child(panel));
}

/// Toasts, top right under the toolbar (the composer holds the bottom), above any dialog: domod being unreachable
/// (until it is, with a restart when the app runs domod itself), what the last settings write did, and what it
/// refused that no field shows.
fn toasts(s: &Ui, t: &Theme) -> Option<El> {
    let managed = s.daemon.as_ref().is_some_and(|d| d.managed.is_some());
    let mut list: Vec<El> = Vec::new();
    if s.conn == Conn::Down {
        let mut toast = AlertToast::new("domod-down", "domod is not running", Tone::Danger).detail(format!("Reconnecting to {}", s.sock));
        if managed {
            toast = toast.action("restart-domod", "Restart domod", |s: &mut Ui, _| {
                s.restart_domod();
            });
        }
        list.push(toast.build(t));
    }
    let st = &s.settings;
    if st.restart_scheduled && !st.restart_toast_hidden {
        list.push(
            AlertToast::new("restart-scheduled", "Restart scheduled", Tone::Attention)
                .detail(RESTART_AFTER_TASKS)
                .action("cancel-toast-restart", "Cancel restart", |s: &mut Ui, _| s.cancel_scheduled_restart())
                .on_close(|s: &mut Ui| s.settings.restart_toast_hidden = true)
                .build(t),
        );
    }
    // The scheduled restart takes care of a saved change. Keep its reminder for cancellation.
    if let Some(n) = &st.notice && !(st.restart_scheduled && st.restart_pending) {
        let tone = if st.restart_pending { Tone::Attention } else { Tone::Pass };
        let mut toast = AlertToast::new("settings-notice", n.title.clone(), tone).on_close(|s: &mut Ui| {
            s.settings.notice = None;
            s.settings.notice_until = None;
        });
        if let Some(d) = &n.detail {
            toast = toast.detail(d.clone());
        }
        if st.restart_pending && managed {
            toast = toast.action("restart-now", "Restart now", |s: &mut Ui, _| {
                s.restart_domod();
            });
        }
        list.push(toast.build(t));
    }
    if !st.banner.is_empty() {
        let toast = AlertToast::new("settings-error", "Couldn't save", Tone::Danger).detail(st.banner.join("\n")).on_close(|s: &mut Ui| s.settings.banner.clear());
        list.push(toast.build(t));
    }
    (!list.is_empty()).then(|| col().key("toast-region").role("region").label("Notifications").gap(space::SM).pin(None, Some(64.0), Some(space::XXL), None).children(list))
}

fn review_tasks(s: &Ui) -> Vec<&TaskView> {
    s.model.tasks.iter().filter(|t| t.status == TaskStatus::InReview).collect()
}

fn dead_alerts(s: &Ui) -> Vec<&TaskView> {
    s.model.tasks.iter().filter(|t| t.status == TaskStatus::Dead && !s.dismissed.contains(&t.id)).collect()
}

fn sidebar(s: &Ui, t: &Theme) -> El {
    let k = &t.kit;
    let inbox_count = s.model.open_decisions().len() + review_tasks(s).len() + dead_alerts(s).len();
    let open_tasks = s.model.tasks.iter().filter(|t| is_open(t.status)).count();
    let schedule_count = s.model.schedules.len();
    let page_row = |label: &str, glyph: &'static rune::Icon, page: Page, key: &str, detail: Option<String>, open: fn(&mut Ui)| {
        let mut r = SidebarRow::new(label).icon(glyph).height(32.0).selected(!s.gallery && s.page == page);
        if let Some(d) = detail {
            r = r.detail(d);
        }
        r.on_select(move |s: &mut Ui, _: &mut Tx| {
            s.gallery = false;
            open(s);
        })
        .build(k)
        .key(key.to_owned())
    };
    let nav = Sidebar::new()
        .label("Pages")
        .inset(0.0)
        .header_padding(0.0, space::SM)
        .row_gap(space::XXS)
        .child(page_row("Chat", &icons::CHAT, Page::Chat, "page-chat", None, |s| s.show(Page::Chat)))
        .child(page_row("Inbox", &icons::INBOX, Page::Inbox, "page-inbox", (inbox_count > 0).then(|| inbox_count.to_string()), |s| s.show(Page::Inbox)))
        .child(page_row("Tasks", &icons::TASKS, Page::Tasks, "page-tasks", (open_tasks > 0).then(|| open_tasks.to_string()), |s| s.show(Page::Tasks)))
        .child(page_row("Schedules", &icons::CLOCK, Page::Schedules, "page-schedules", (schedule_count > 0).then(|| schedule_count.to_string()), |s| s.show(Page::Schedules)))
        .child(page_row("Agents", &icons::AGENTS, Page::Agents, "page-agents", None, Ui::open_agents))
        .footer(
            SidebarRow::new("Settings")
                .icon(&icons::SLIDERS)
                .height(32.0)
                .selected(s.settings_open.is_some())
                .on_select(|s: &mut Ui, _: &mut Tx| s.open_settings())
                .build(k)
                .key("page-settings"),
        )
        .build(k);
    if t.is_pixel_glow() {
        return el()
            .w_full()
            .h_full()
            .min_h(0.0)
            .child(
                crate::fx::slot(crate::fx::MARK_SIDEBAR, 3.0, 0.90, 0.0)
                    .pin(Some(-18.0), Some(-80.0), Some(-10.0), Some(0.0)),
            )
            .child(nav);
    }
    nav
}

fn is_open(status: TaskStatus) -> bool {
    matches!(status, TaskStatus::Queued | TaskStatus::Active | TaskStatus::AwaitingUser | TaskStatus::InReview)
}

// Inbox

enum InboxEntry<'a> {
    Decision(&'a FeedItem, Box<DecisionCard>),
    Review(&'a TaskView),
    Dead(&'a TaskView),
}

fn inbox(s: &Ui, t: &Theme, scale: f32) -> El {
    let k = &t.kit;
    let c = &k.c;
    let now = now_ms();
    let mut entries: Vec<InboxEntry> = s
        .model
        .open_decisions()
        .into_iter()
        .filter_map(|item| item.decision().map(|d| InboxEntry::Decision(item, Box::new(d))))
        .chain(review_tasks(s).into_iter().map(InboxEntry::Review))
        .chain(dead_alerts(s).into_iter().map(InboxEntry::Dead))
        .collect();
    fn sort_key<'a>(e: &InboxEntry<'a>) -> (f64, u8, u64, &'a str) {
        match e {
            InboxEntry::Decision(item, _) => (item.at, 2, item.seq, ""),
            InboxEntry::Review(tv) => (tv.updated_at, 1, 0, tv.id.as_str()),
            InboxEntry::Dead(tv) => (tv.updated_at, 0, 0, tv.id.as_str()),
        }
    }
    entries.sort_by(|a, b| {
        let (ka, kb) = (sort_key(a), sort_key(b));
        kb.0.total_cmp(&ka.0).then(kb.1.cmp(&ka.1)).then(kb.2.cmp(&ka.2)).then(kb.3.cmp(ka.3))
    });

    let mut list = col().key("inbox").w_full().max_w(layout::PAGE_MAX_W).gap(space::MD);
    if entries.is_empty() {
        list = list.child(if t.is_editorial() {
            col()
                .key("inbox-empty-editorial")
                .w_full()
                .pt(56.0)
                .pb(space::XL)
                .items_center()
                .gap(space::MD)
                .child(icon(&design::illustrations::ARCHIVAL_LEDGER, 116.0).color(c.text_base))
                .child(text("All caught up").font(t.editorial_display()).color(c.text_base))
                .child(
                    text("Questions, reviews, and alerts will land here.")
                        .key("inbox-empty")
                        .font(t.editorial_italic())
                        .color(c.text_muted),
                )
        } else {
            text("All caught up. Questions, reviews, and alerts will land here.")
                .key("inbox-empty")
                .font(k.ty.body)
                .color(c.text_muted)
        });
    } else {
        for entry in entries {
            let card = match entry {
                InboxEntry::Decision(item, card) => {
                    let extra_sub = (item.at > 0.0).then(|| ago(now, item.at));
                    let show_in_chat = s.model.feed.binary_search_by_key(&item.seq, |f| f.seq).is_ok().then_some(item.seq);
                    ui::decision_card(s, item, &card, t, scale, ui::CardPlacement::Inbox { extra_sub, show_in_chat })
                }
                InboxEntry::Review(tv) => review_inbox_card(s, tv, t, scale, now),
                InboxEntry::Dead(tv) => dead_alert_card(tv, t, now),
            };
            list = list.child(card);
        }
    }

    col()
        .key("inbox-scroll")
        .w_full()
        .h_full()
        .scroll(ScrollSpec { stick_bottom: false })
        .child(col().w_full().px(space::XXL).py(space::XL).items_center().child(list))
}

/// Who works on a task and, for one an MCP client dispatched rather than domo, where it came from.
fn byline(tv: &TaskView) -> Vec<String> {
    let mut out: Vec<String> = tv.worker.clone().into_iter().collect();
    if tv.via.as_deref() == Some("mcp") {
        out.push("via MCP".into());
    }
    out
}

fn review_inbox_card(s: &Ui, tv: &TaskView, t: &Theme, scale: f32, now: f64) -> El {
    let k = &t.kit;
    let c = &k.c;
    let mut sub_parts = byline(tv);
    if tv.updated_at > 0.0 {
        sub_parts.push(ago(now, tv.updated_at));
    }
    let summary = tv.summary.as_deref().map(str::trim).filter(|sum| !sum.is_empty()).unwrap_or("Ready for your review.");
    let mut body = vec![text(summary.to_owned()).font(k.ty.body).color(c.text_base).wrap_anywhere()];
    if !tv.artifacts.is_empty() {
        body.extend(ui::artifact_elements(s, &tv.id, &tv.artifacts, t, scale));
    }
    let id_show = tv.id.clone();
    let id_reply = tv.id.clone();
    let id_complete = tv.id.clone();
    let footer = row()
        .w_full()
        .gap(space::SM)
        .center_y()
        .child(
            PushButton::new("Show in Tasks")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut Ui| {
                    s.show(Page::Tasks);
                    s.unfolded.insert(format!("expand:{id_show}"));
                    s.unfolded.remove(&format!("fold:{id_show}"));
                })
                .key(format!("inbox-task:{}", tv.id))
                .build(t),
        )
        .child(el().grow(1.0))
        .child(
            PushButton::new("Reply")
                .variant(ButtonVariant::Neutral)
                .on_press_tx(move |s: &mut Ui, tx| s.reply_to_task(&id_reply, tx))
                .key(format!("inbox-reply:{}", tv.id))
                .build(t),
        )
        .child(
            PushButton::new("Complete")
                .variant(ButtonVariant::Contrast)
                .on_press(move |s: &mut Ui| s.complete_task(&id_complete))
                .key(format!("inbox-complete:{}", tv.id))
                .build(t),
        );
    design::wide_ticket_card(Tone::Attention, "In review", &tv.title, &sub_parts.join(" · "), t, body, footer).key(format!("inbox-review:{}", tv.id))
}

fn dead_alert_card(tv: &TaskView, t: &Theme, now: f64) -> El {
    let k = &t.kit;
    let c = &k.c;
    let mut sub_parts: Vec<String> = tv.worker.clone().into_iter().collect();
    if tv.updated_at > 0.0 {
        sub_parts.push(ago(now, tv.updated_at));
    }
    let mut body = vec![text("Failed three times in a row and stopped.").font(k.ty.body).color(c.text_base).wrap()];
    if let Some(err) = tv.pulse.as_ref().and_then(|p| p.last_error.as_ref()) {
        body.push(text(format!("Last run failed: {err}")).font(k.ty.small).color(t.tone(Tone::Danger).fg).wrap());
    }
    let id_show = tv.id.clone();
    let id_dismiss = tv.id.clone();
    let footer = row()
        .w_full()
        .gap(space::SM)
        .center_y()
        .child(
            PushButton::new("Show in Tasks")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut Ui| {
                    s.show(Page::Tasks);
                    s.unfolded.insert(format!("expand:{id_show}"));
                    s.unfolded.remove(&format!("fold:{id_show}"));
                })
                .key(format!("inbox-task:{}", tv.id))
                .build(t),
        )
        .child(el().grow(1.0))
        .child(
            PushButton::new("Dismiss")
                .variant(ButtonVariant::Neutral)
                .on_press(move |s: &mut Ui| s.dismiss_task(&id_dismiss))
                .key(format!("inbox-dismiss:{}", tv.id))
                .build(t),
        );
    design::wide_ticket_card(Tone::Danger, "Failed", &tv.title, &sub_parts.join(" · "), t, body, footer).key(format!("inbox-dead:{}", tv.id))
}

// Tasks

/// Which teammate inbox (`coder-1`, `alice`, …) is actively running this task right now, if any.
fn running_on(tv: &TaskView) -> Option<&str> {
    if let Some(p) = &tv.pulse
        && let Some(on) = p.running_on.as_deref()
    {
        return Some(on);
    }
    if tv.pulse.as_ref().is_some_and(|p| p.run_started_at.is_some()) {
        return tv.worker.as_deref();
    }
    None
}

/// Which teammate inbox holds a ready queued turn for this task (when not currently running).
fn queued_on(tv: &TaskView) -> Option<&str> {
    if running_on(tv).is_some() {
        return None;
    }
    if let Some(p) = &tv.pulse
        && let Some(on) = p.queued_on.as_deref()
    {
        return Some(on);
    }
    if tv.status == TaskStatus::Queued {
        return tv.worker.as_deref();
    }
    None
}

fn is_stalled(tv: &TaskView) -> bool {
    tv.status == TaskStatus::Active && tv.pulse.as_ref().is_some_and(|p| p.stalled)
}

fn is_retrying(tv: &TaskView) -> bool {
    tv.status == TaskStatus::Active && tv.pulse.as_ref().is_some_and(|p| p.retrying)
}

fn status_badge_for(tv: &TaskView, t: &Theme) -> El {
    if is_stalled(tv) {
        return design::status_pill("needs follow-up", Tone::Attention, true, t);
    }
    if is_retrying(tv) {
        return design::status_pill("retrying", Tone::Attention, true, t);
    }
    if tv.status == TaskStatus::Queued
        && let Some(w) = tv.worker.as_deref()
    {
        return design::status_pill(format!("queued for {w}"), Tone::Muted, true, t);
    }
    if tv.status == TaskStatus::Active
        && running_on(tv).is_none()
        && let Some(w) = queued_on(tv)
    {
        return design::status_pill(format!("waiting for {w}"), Tone::Muted, true, t);
    }
    status_badge(tv.status, t)
}

fn status_badge(status: TaskStatus, t: &Theme) -> El {
    let (label, tone, dot) = match status {
        TaskStatus::Queued => ("queued", Tone::Muted, true),
        TaskStatus::Active => ("running", Tone::Active, true),
        TaskStatus::AwaitingUser => ("waiting on reply", Tone::Attention, true),
        TaskStatus::InReview => ("in review", Tone::Attention, true),
        TaskStatus::Completed => ("completed", Tone::Pass, false),
        TaskStatus::Closed => ("closed", Tone::Muted, false),
        TaskStatus::Dead => ("failed", Tone::Danger, false),
        TaskStatus::Other => ("unknown", Tone::Muted, false),
    };
    design::status_pill(label, tone, dot, t)
}

/// "just now", "4 min ago", "3 h ago", "2 d ago".
pub fn ago(now_ms: f64, then_ms: f64) -> String {
    let min = ((now_ms - then_ms) / 60_000.0).max(0.0).floor() as i64;
    match min {
        0 => "just now".into(),
        m if m < 60 => format!("{m} min ago"),
        m if m < 60 * 24 => format!("{} h ago", m / 60),
        m => format!("{} d ago", m / (60 * 24)),
    }
}

/// "1 run" or "2 runs".
fn counts(p: &TaskPulse) -> String {
    if p.runs == 1 { "1 run".into() } else { format!("{} runs", p.runs) }
}

/// What an open task is doing: the step in flight and since when, its run count, and its last failure.
fn pulse(t: &TaskView, p: &TaskPulse, theme: &Theme, now: f64) -> El {
    let k = &theme.kit;
    let c = &k.c;
    // Between runs the badge says enough; only the run count is added.
    let mut line = row().w_full().gap(space::SM).center_y();
    if let Some(at) = p.run_started_at {
        let step = p.doing.clone().unwrap_or_else(|| "Thinking".into());
        line = line.child(text(format!("{step}… · started {}", ago(now, at))).font(k.ty.small).color(c.text_base).truncate().grow(1.0).shrink());
    }
    let mut block = col().key(format!("pulse:{}", t.id)).w_full().gap(space::XXS).child(line.child(text(counts(p)).font(theme.mono_small()).color(c.text_muted)));
    if let Some(e) = &p.last_error {
        block = block.child(text(format!("Last run failed: {e}")).font(k.ty.small).color(theme.tone(Tone::Danger).fg).wrap_anywhere());
    }
    block
}

pub(crate) fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

fn tasks(s: &Ui, t: &Theme, board: bool, scale: f32) -> El {
    let k = &t.kit;
    let c = &k.c;
    let mut list = col().key("tasks").w_full().max_w(layout::PAGE_MAX_W).gap(space::MD);
    if s.model.tasks.is_empty() {
        list = list.child(if t.is_editorial() {
            col()
                .key("tasks-empty-editorial")
                .w_full()
                .pt(56.0)
                .pb(space::XL)
                .items_center()
                .gap(space::MD)
                .child(icon(&design::illustrations::KITCHEN_POT, 116.0).color(c.text_base))
                .child(text("The kitchen is quiet").font(t.editorial_display()).color(c.text_base))
                .child(text("No tasks yet. Ask domo for something in Chat.").key("tasks-empty").font(t.editorial_italic()).color(c.text_muted))
        } else {
            text("No tasks yet. Ask domo for something in Chat.").key("tasks-empty").font(k.ty.body).color(c.text_muted)
        });
    }
    let now = now_ms();
    if board && !s.model.tasks.is_empty() {
        return col()
            .key("tasks-scroll")
            .w_full()
            .h_full()
            .scroll(ScrollSpec { stick_bottom: false })
            .child(col().w_full().px(space::XL).py(space::XL).items_center().child(tasks_board(s, t, scale, now).max_w(layout::BOARD_MAX_W)));
    }
    // Open tasks first, newest first within each group.
    let mut order: Vec<&TaskView> = s.model.tasks.iter().collect();
    order.sort_by(|a, b| is_open(b.status).cmp(&is_open(a.status)).then(b.updated_at.total_cmp(&a.updated_at)));
    for task in order {
        list = list.child(task_card(s, task, t, scale, now));
    }
    col().key("tasks-scroll").w_full().h_full().scroll(ScrollSpec { stick_bottom: false }).child(
        col().w_full().px(space::XXL).py(space::XL).items_center().child(list),
    )
}

fn task_control_actions(tv: &TaskView, allow_continue: bool, t: &Theme) -> Vec<El> {
    let stalled = is_stalled(tv);
    let waiting_turn = tv.status == TaskStatus::Active && running_on(tv).is_none() && queued_on(tv).is_some();
    let running = tv.pulse.as_ref().is_some_and(|p| p.run_started_at.is_some())
        || (tv.status == TaskStatus::Active && !stalled && !waiting_turn);
    let stop_id = tv.id.clone();
    let mut actions = vec![
        PushButton::new(if running { "Stop" } else { "Discard" })
            .variant(ButtonVariant::Danger)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut Ui| s.discard_task(&stop_id))
            .key(format!("stop:{}", tv.id))
            .build(t),
    ];
    if tv.status == TaskStatus::InReview {
        let complete_id = tv.id.clone();
        actions.push(
            PushButton::new("Complete")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut Ui| s.complete_task(&complete_id))
                .key(format!("complete:{}", tv.id))
                .build(t),
        );
    }
    if stalled && allow_continue {
        let cont_id = tv.id.clone();
        actions.push(
            PushButton::new("Continue")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut Ui| s.continue_task(&cont_id))
                .key(format!("continue:{}", tv.id))
                .build(t),
        );
    }
    actions
}

fn task_card_fx_slot(tv: &TaskView, t: &Theme) -> Option<El> {
    if !t.is_pixel_glow() {
        return None;
    }
    let (energy, seed) = match tv.status {
        TaskStatus::Active => (0.85, 0.15),
        TaskStatus::AwaitingUser | TaskStatus::InReview => (0.72, 0.50),
        _ => return None,
    };
    Some(crate::fx::slot(crate::fx::MARK_CARD, 1.0, energy, seed).radius(t.kit.radius.lg))
}

/// A list card: open by default, its title row (keyed `fold:<id>`) folding it to the title, status and worker.
fn task_card(s: &Ui, tv: &TaskView, t: &Theme, scale: f32, now: f64) -> El {
    let k = &t.kit;
    let c = &k.c;
    let mut sub = byline(tv);
    if tv.updated_at > 0.0 {
        sub.push(ago(now, tv.updated_at));
    }
    let fold_key = format!("fold:{}", tv.id);
    let open = !s.unfolded.contains(&fold_key);
    let decision = is_open(tv.status).then(|| open_decision(s, &tv.id)).flatten();
    let head = row()
        .w_full()
        .gap(space::SM)
        .center_y()
        .child(text(tv.title.clone()).font(k.ty.ui_medium).color(c.text_base).truncate().grow(1.0).shrink())
        .child(status_badge_for(tv, t));
    let mut card = design::lifted_card(t)
        .gap(space::SM)
        .py(space::MD)
        .children(task_card_fx_slot(tv, t))
        .child(ui::toggling(head, fold_key, tv.title.clone(), open, t));
    if !sub.is_empty() {
        card = card.child(text(sub.join(" · ")).font(t.mono_small()).color(c.text_muted).truncate());
    }
    if !open {
        return design::lift(card, t).key(format!("task:{}", tv.id)).matched(format!("task-card:{}", tv.id));
    }
    if let Some(p) = tv.pulse.as_ref().filter(|_| is_open(tv.status)) {
        card = card.child(pulse(tv, p, t, now));
    } else if tv.status == TaskStatus::Dead
        && let Some(err) = tv.pulse.as_ref().and_then(|p| p.last_error.as_ref())
    {
        card = card.child(text(format!("Last run failed: {err}")).font(k.ty.small).color(t.tone(Tone::Danger).fg).wrap_anywhere());
    }
    if let Some(summary) = tv.summary.as_deref().filter(|s| !s.trim().is_empty()) {
        card = card.child(text(summary.to_owned()).font(k.ty.small).color(c.text_base).wrap_anywhere());
    }
    if !tv.artifacts.is_empty() {
        card = card.children(ui::artifact_elements(s, &tv.id, &tv.artifacts, t, scale));
    }
    if let Some((item, d)) = &decision {
        match &d.evidence {
            DecisionEvidence::Call { tool, args, .. } => {
                card = card.child(ui::call_evidence(tool, args, t));
            }
            DecisionEvidence::Generic { summary, .. } => {
                let prompt = summary.as_deref().filter(|p| !p.trim().is_empty()).unwrap_or(item.body.as_str());
                if !prompt.trim().is_empty() {
                    card = card.child(text(prompt.to_owned()).font(k.ty.small).color(c.text_muted).wrap_anywhere());
                }
            }
            DecisionEvidence::Other => {
                if !item.body.trim().is_empty() {
                    card = card.child(text(item.body.clone()).font(k.ty.small).color(c.text_muted).wrap_anywhere());
                }
            }
        }
    }
    let mut actions: Vec<El> = Vec::new();
    if let Some((item, d)) = &decision {
        actions.extend(decision_actions(s, item.seq, d, &tv.id, t));
    }
    if is_open(tv.status) {
        actions.extend(task_control_actions(tv, decision.is_none(), t));
    }
    if !actions.is_empty() {
        card = card.child(row().w_full().flex_wrap().gap(space::SM).justify_end().children(actions));
    }
    design::lift(card, t).key(format!("task:{}", tv.id)).matched(format!("task-card:{}", tv.id))
}

// Tasks: the board

/// The lifecycle stage of a task.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Lane {
    Queued,
    InProgress,
    InReview,
    Done,
}

fn lane(tv: &TaskView) -> Lane {
    match tv.status {
        TaskStatus::Queued => Lane::Queued,
        TaskStatus::Active | TaskStatus::AwaitingUser => Lane::InProgress,
        TaskStatus::InReview => Lane::InReview,
        TaskStatus::Completed | TaskStatus::Closed | TaskStatus::Dead | TaskStatus::Other => Lane::Done,
    }
}

/// Done shows this many of its newest until asked for all.
const DONE_SHOWN: usize = 10;

/// Four columns of the page's padding apart, each at least [`layout::COLUMN_MIN_W`].
fn board_min_w() -> f32 {
    4.0 * layout::COLUMN_MIN_W + 3.0 * space::MD + 2.0 * space::XL
}

fn tasks_view_picker(s: &Ui, t: &Theme) -> El {
    Segmented::new(&["Board", "List"], Some(usize::from(s.tasks_view == TasksView::List)))
        .label("View")
        .on_pick(|s: &mut Ui, i: usize, tx: &mut Tx| {
            tx.unclipped_flights();
            s.set_tasks_view(if i == 1 { TasksView::List } else { TasksView::Board });
        })
        
        .key("tasks-view")
        .build(t)
}

fn tasks_board(s: &Ui, t: &Theme, scale: f32, now: f64) -> El {
    let mut columns = row().key("tasks-board").w_full().gap(space::MD);
    for (which, key, title) in [
        (Lane::Queued, "queued", "Queued"),
        (Lane::InProgress, "in-progress", "In progress"),
        (Lane::InReview, "in-review", "In review"),
        (Lane::Done, "done", "Done"),
    ] {
        let mut mine: Vec<&TaskView> = s.model.tasks.iter().filter(|tv| lane(tv) == which).collect();
        mine.sort_by(|a, b| b.updated_at.total_cmp(&a.updated_at));
        let count = mine.len();
        let shown = if which == Lane::Done && !s.done_all { DONE_SHOWN } else { count };
        let mut cards: Vec<El> = mine.iter().take(shown).map(|tv| board_card(s, tv, t, scale, now)).collect();
        if shown < count {
            cards.push(
                PushButton::new(format!("Show all {count}"))
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut Ui| s.done_all = true)
                    .key("done-all")
                    .build(t),
            );
        }
        columns = columns.child(design::board_column(key, title, count, t, cards));
    }
    columns
}

/// The task's decision still waiting, with its feed item.
fn open_decision<'a>(s: &'a Ui, task_id: &str) -> Option<(&'a FeedItem, DecisionCard)> {
    s.model.open_decisions().into_iter().rev().find_map(|f| {
        let d = f.decision()?;
        (d.task_id.as_deref() == Some(task_id)).then_some((f, d))
    })
}

/// "under a minute", "2 min", "3 h": nothing redraws the page by the second.
fn elapsed(now_ms: f64, since_ms: f64) -> String {
    let min = ((now_ms - since_ms) / 60_000.0).max(0.0) as i64;
    match min {
        0 => "under a minute".into(),
        m if m < 60 => format!("{m} min"),
        m => format!("{} h", m / 60),
    }
}

/// What a folded card says under its title: what it is doing, what it asks, or how it ended.
fn board_summary(s: &Ui, tv: &TaskView) -> Option<String> {
    let p = tv.pulse.as_ref();
    if let Some(doing) = p.filter(|p| p.run_started_at.is_some()).and_then(|p| p.doing.as_ref()) {
        return Some(format!("{doing}…"));
    }
    if let Some((item, d)) = open_decision(s, &tv.id) {
        if let Some(line) = item.body.lines().find(|l| !l.trim().is_empty()) {
            return Some(line.to_owned());
        }
        if let DecisionEvidence::Generic { summary: Some(sum), .. } = &d.evidence
            && let Some(line) = sum.lines().find(|l| !l.trim().is_empty())
        {
            return Some(line.to_owned());
        }
    }
    if let Some(summary) = tv.summary.as_deref().filter(|s| !s.trim().is_empty()) {
        return Some(summary.trim().to_owned());
    }
    if let Some(err) = p.and_then(|p| p.last_error.as_ref()) {
        return Some(format!("Last run failed: {err}"));
    }
    if is_stalled(tv) {
        return Some("Paused without completing the task".into());
    }
    None
}

/// The card's foot: how it stands, and since when.
fn board_status(tv: &TaskView, open_dec: Option<&DecisionCard>, t: &Theme, now: f64) -> El {
    let k = &t.kit;
    let c = &k.c;
    let started = tv.pulse.as_ref().and_then(|p| p.run_started_at);
    let waiting = open_dec.is_some();
    let (label, tone) = match tv.status {
        TaskStatus::Queued => match tv.worker.as_deref() {
            Some(w) => (format!("Queued for {w}"), Tone::Muted),
            None => ("Queued".into(), Tone::Muted),
        },
        TaskStatus::Active | TaskStatus::AwaitingUser => {
            if let Some(d) = open_dec {
                match d.evidence {
                    DecisionEvidence::Call { .. } => ("Needs approval".into(), Tone::Attention),
                    _ => ("Waiting on reply".into(), Tone::Active),
                }
            } else if tv.status == TaskStatus::AwaitingUser {
                ("Waiting on reply".into(), Tone::Attention)
            } else if started.is_some() {
                (format!("Running · {}", elapsed(now, started.unwrap_or(now))), Tone::Active)
            } else if is_retrying(tv) {
                ("Retrying".into(), Tone::Attention)
            } else if is_stalled(tv) {
                ("Needs follow-up".into(), Tone::Attention)
            } else if tv.status == TaskStatus::Active && running_on(tv).is_none() && let Some(w) = queued_on(tv) {
                (format!("Waiting for {w}"), Tone::Muted)
            } else {
                ("Between runs".into(), Tone::Active)
            }
        }
        TaskStatus::InReview => ("In review".into(), Tone::Attention),
        TaskStatus::Completed => ("Completed".into(), Tone::Pass),
        TaskStatus::Closed => ("Closed".into(), Tone::Muted),
        TaskStatus::Dead => ("Failed".into(), Tone::Danger),
        TaskStatus::Other => ("Unknown".into(), Tone::Muted),
    };
    let sc = t.tone(tone);
    let mark = if !waiting && started.is_some() && tv.status == TaskStatus::Active {
        Loader::new().size(12.0).color(sc.icon).build(k)
    } else if tv.status == TaskStatus::Dead {
        icon(&icons::ALERT, 12.0).color(sc.icon)
    } else {
        el().size(6.0, 6.0).radius(3.0).fill(sc.icon)
    };
    let mut foot = row()
        .w_full()
        .gap(space::SM)
        .center_y()
        .role("status")
        .label(label.clone())
        .child(el().w(12.0).center().child(mark.a11y_hidden()))
        .child(text(label).font(k.ty.small).color(c.text_base).truncate().grow(1.0).shrink().a11y_hidden());
    if tv.updated_at > 0.0 && (!is_open(tv.status) || tv.status == TaskStatus::InReview) {
        foot = foot.child(text(ago(now, tv.updated_at)).font(k.ty.small).color(c.text_muted));
    }
    foot
}

/// A board card: folded, its title, a two-line summary and its status; opened, the whole summary, artifacts and
/// what you can do about it. Keyed `task:<id>`, its title row `expand:<id>`.
fn board_card(s: &Ui, tv: &TaskView, t: &Theme, scale: f32, now: f64) -> El {
    let k = &t.kit;
    let c = &k.c;
    let key = format!("expand:{}", tv.id);
    let open = s.unfolded.contains(&key);
    let decision = is_open(tv.status).then(|| open_decision(s, &tv.id)).flatten();
    let open_dec = decision.as_ref().map(|(_, d)| d);
    let head = row()
        .w_full()
        .gap(space::SM)
        .center_y()
        .child(text(tv.title.clone()).font(k.ty.ui_medium).color(c.text_base).truncate().grow(1.0).shrink());
    let head = ui::folding(s, head, key, tv.title.clone(), t);
    let mut card = design::lifted_card(t)
        .px(space::MD)
        .py(space::MD)
        .gap(space::SM)
        .children(task_card_fx_slot(tv, t))
        .child(head);
    let summary = board_summary(s, tv);
    if let Some(line) = summary.clone() {
        let line = text(line).font(k.ty.small).color(c.text_muted).wrap_anywhere();
        card = card.child(if open { line } else { line.max_lines(2) });
    }
    if !open {
        let card = card.child(board_status(tv, open_dec, t, now));
        return design::lift(card, t).key(format!("task:{}", tv.id)).matched(format!("task-card:{}", tv.id));
    }

    if let Some(task_summary) = tv.summary.as_deref().filter(|s| !s.trim().is_empty())
        && summary.as_deref() != Some(task_summary.trim())
    {
        card = card.child(text(task_summary.trim().to_owned()).font(k.ty.small).color(c.text_base).wrap_anywhere());
    }
    let who = byline(tv);
    if !who.is_empty() {
        card = card.child(text(who.join(" · ")).font(t.mono_small()).color(c.text_faint).truncate());
    }
    if let Some(p) = &tv.pulse {
        card = card.child(text(counts(p)).font(t.mono_small()).color(c.text_muted).truncate());
    }
    if let Some(e) = tv.pulse.as_ref().and_then(|p| p.last_error.as_ref()).filter(|_| tv.status != TaskStatus::Dead)
        && !summary.as_deref().is_some_and(|l| l.contains(e.as_str()))
    {
        card = card.child(text(format!("Last run failed: {e}")).font(k.ty.small).color(t.tone(Tone::Danger).fg).wrap_anywhere());
    }
    if !tv.artifacts.is_empty() {
        card = card.children(ui::artifact_elements(s, &tv.id, &tv.artifacts, t, scale));
    }
    // What Allow lets through, in full, as the card in Chat shows it.
    if let Some((_, DecisionCard { evidence: DecisionEvidence::Call { tool, args, .. }, .. })) = &decision {
        card = card.child(ui::call_evidence(tool, args, t));
    }
    card = card.child(board_status(tv, open_dec, t, now));

    let mut actions: Vec<El> = Vec::new();
    if let Some((item, d)) = &decision {
        actions.extend(decision_actions(s, item.seq, d, &tv.id, t));
    }
    // Show Stop/Discard when no binary approval buttons are present (including reply-only questions).
    let has_binary = decision.as_ref().is_some_and(|(_, d)| d.offers.approve.is_some() || d.offers.deny.is_some());
    if is_open(tv.status) && !has_binary {
        actions.extend(task_control_actions(tv, decision.is_none(), t));
    }
    if !actions.is_empty() {
        card = card.child(row().w_full().flex_wrap().gap(space::SM).justify_end().children(actions));
    }
    design::lift(card, t).key(format!("task:{}", tv.id)).matched(format!("task-card:{}", tv.id))
}

/// The open decision's own answers, labelled as it labels them. A reply needs words, so it opens on the card in Chat.
fn decision_actions(s: &Ui, seq: u64, d: &DecisionCard, task_id: &str, t: &Theme) -> Vec<El> {
    let mut out = Vec::new();
    let three_way = d.offers.approve.is_some() && d.offers.deny.is_some() && d.offers.reply.is_some();
    if let Some(deny) = &d.offers.deny {
        let id = d.id.clone();
        out.push(
            s.decision_button(&id, DecisionOutcome::Deny, &deny.label)
                .variant(if three_way { ButtonVariant::GhostMuted } else { ButtonVariant::Neutral })
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut Ui| s.decide(seq, &id, DecisionOutcome::Deny, None))
                .key(format!("task-deny:{task_id}"))
                .build(t),
        );
    }
    if let Some(reply) = &d.offers.reply {
        let id = d.id.clone();
        let only = d.offers.approve.is_none() && d.offers.deny.is_none();
        let label = if only { "Answer in Chat" } else { &reply.label };
        out.push(
            s.decision_button(&id, DecisionOutcome::Reply, label)
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press_tx(move |s: &mut Ui, tx: &mut Tx| {
                    s.show(Page::Chat);
                    s.reveal(seq);
                    s.replies.entry(id.clone()).or_insert_with(|| rune::TextEdit::new("")).focused = true;
                    s.reply_open = Some(id.clone());
                    tx.scroll_into_view(s.feed_item_key(seq));
                })
                .key(format!("task-reply:{task_id}"))
                .build(t),
        );
    }
    if let Some(approve) = &d.offers.approve {
        let id = d.id.clone();
        out.push(
            s.decision_button(&id, DecisionOutcome::Approve, &approve.label)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut Ui| s.decide(seq, &id, DecisionOutcome::Approve, None))
                .key(format!("task-approve:{task_id}"))
                .build(t),
        );
    }
    out
}

// Schedules

fn until(now_ms: f64, due_ms: f64) -> String {
    let diff = due_ms - now_ms;
    if !diff.is_finite() || diff <= 0.0 {
        return "due now".into();
    }
    if diff < 60_000.0 {
        return "in <1m".into();
    }
    let min = (diff / 60_000.0).round() as i64;
    match min {
        m if m < 60 => format!("in {m}m"),
        m if m < 60 * 24 => {
            let h = m / 60;
            let rem = m % 60;
            if rem == 0 { format!("in {h}h") } else { format!("in {h}h {rem}m") }
        }
        m => format!("in {}d", m / (60 * 24)),
    }
}

fn schedule_card(s: &Ui, sc: &ScheduleView, t: &Theme, now: f64) -> El {
    let k = &t.kit;
    let c = &k.c;
    let cancelling = s.cancelling_schedules.contains(&sc.id);
    let (pill, extra_cadence) = match sc.kind {
        ScheduleKind::Once => (design::status_pill("Reminder", Tone::Muted, false, t), None),
        _ => match sc.cadence.as_deref() {
            // Keep the header pill compact so long raw cron strings never push Cancel off-screen at MIN_SIZE.
            Some(cad) if cad.chars().count() <= 20 => (design::status_pill(cad, Tone::Active, true, t), None),
            cad => (design::status_pill("Recurring", Tone::Active, true, t), cad),
        },
    };
    let cancel_id = sc.id.clone();
    let head = row()
        .w_full()
        .gap(space::SM)
        .center_y()
        .child(text(sc.title.clone()).font(k.ty.ui_medium).color(c.text_base).min_w(0.0).truncate().grow(1.0).shrink())
        .child(pill)
        .child(
            PushButton::new(if cancelling { "Cancelling…" } else { "Cancel" })
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .disabled(cancelling)
                .on_press(move |s: &mut Ui| s.cancel_schedule(&cancel_id))
                .key(format!("cancel-schedule:{}", sc.id))
                .build(t),
        );
    let mut meta = Vec::new();
    if let Some(cad) = extra_cadence {
        meta.push(cad.to_owned());
    }
    meta.push(format!("Next: {}", until(now, sc.next_run_at)));
    if let Some(tz) = &sc.tz {
        meta.push(tz.clone());
    }
    if let Some(last) = sc.last_fired_at {
        meta.push(format!("Last ran {}", ago(now, last)));
    }
    let mut card = design::surface_card(t).gap(space::SM).py(space::MD).child(head);
    if !sc.prompt.trim().is_empty() {
        card = card.child(text(sc.prompt.clone()).font(k.ty.small).color(c.text_muted).wrap());
    }
    card.child(text(meta.join(" · ")).font(t.mono_small()).color(c.text_faint).wrap())
        .key(format!("schedule:{}", sc.id))
}

fn schedule_section(title: &str, items: Vec<&ScheduleView>, s: &Ui, t: &Theme, now: f64) -> El {
    let k = &t.kit;
    col()
        .w_full()
        .gap(space::SM)
        .child(text(title).font(k.ty.small_medium).color(k.c.text_muted).text_case(rune::TextCase::Uppercase))
        .children(items.into_iter().map(|sc| schedule_card(s, sc, t, now)))
}

fn schedules(s: &Ui, t: &Theme) -> El {
    let k = &t.kit;
    let c = &k.c;
    let now = now_ms();
    let mut list = col().key("schedules").w_full().max_w(layout::PAGE_MAX_W).gap(space::LG);
    if s.model.schedules.is_empty() {
        list = list.child(if t.is_editorial() {
            col()
                .key("schedules-empty-editorial")
                .w_full()
                .pt(56.0)
                .pb(space::XL)
                .items_center()
                .gap(space::MD)
                .child(icon(&design::illustrations::SCHEDULE_CALENDAR, 116.0).color(c.text_base))
                .child(text("Nothing scheduled").font(t.editorial_display()).color(c.text_base))
                .child(
                    text("Ask domo in Chat to set a reminder or recurring check-in.")
                        .key("schedules-empty")
                        .font(t.editorial_italic())
                        .color(c.text_muted),
                )
        } else {
            text("Nothing scheduled. Ask domo in Chat to set a reminder or recurring check-in.")
                .key("schedules-empty")
                .font(k.ty.body)
                .color(c.text_muted)
        });
    } else {
        let mut upcoming: Vec<&ScheduleView> = s.model.schedules.iter().filter(|sc| sc.kind == ScheduleKind::Once).collect();
        let mut recurring: Vec<&ScheduleView> = s.model.schedules.iter().filter(|sc| sc.kind != ScheduleKind::Once).collect();
        upcoming.sort_by(|a, b| a.next_run_at.total_cmp(&b.next_run_at));
        recurring.sort_by(|a, b| a.next_run_at.total_cmp(&b.next_run_at));
        if !upcoming.is_empty() {
            list = list.child(schedule_section("Upcoming", upcoming, s, t, now));
        }
        if !recurring.is_empty() {
            list = list.child(schedule_section("Recurring", recurring, s, t, now));
        }
    }
    col()
        .key("schedules-scroll")
        .w_full()
        .h_full()
        .scroll(ScrollSpec { stick_bottom: false })
        .child(col().w_full().px(space::XXL).py(space::XL).items_center().child(list))
}

// Settings

fn save_button(s: &Ui, t: &Theme, key: &str) -> El {
    let st = &s.settings;
    let label = if st.saving { "Saving…" } else { "Save" };
    PushButton::new(label)
        .variant(ButtonVariant::Submit)
        .disabled(st.saving || !st.dirty())
        .on_press(|s: &mut Ui| s.save_settings())
        .key(key.to_owned())
        .build(t)
}

fn field_errors(s: &Ui, k: &Kit, field: &str) -> Option<El> {
    let errors = s.settings.errors_for(field);
    (!errors.is_empty()).then(|| {
        col().key(format!("error:{field}")).gap(space::XXS).children(
            errors.iter().map(|e| text(e.clone()).font(k.ty.small).color(k.c.danger.fg).wrap()),
        )
    })
}

/// A labelled text field bound to the draft, with domod's complaints about it underneath.
fn input(s: &Ui, t: &Theme, label: &str, f: FieldRef, error_id: &str, width: Option<f32>, placeholder: &str) -> El {
    let k = &t.kit;
    let e = s.settings.get(f);
    let invalid = !s.settings.errors_for(error_id).is_empty();
    let control = TextInput::new(&e)
        .label(label)
        .placeholder(placeholder)
        .width(width)
        .invalid(invalid)
        .on_edit(rune::edit_access(move |s: &mut Ui| s.settings.field(f)))
        .themed(t);
    let mut field = Field::new().label(label).control(control).build(k);
    if let Some(errors) = field_errors(s, k, error_id) {
        field = field.child(errors);
    }
    let field = field.key(error_id.to_owned());
    // A fixed-width control sizes its field; the rest stretch across what the row leaves.
    match width {
        Some(w) => field.w(w),
        None => field.grow(1.0).shrink().min_w(0.0),
    }
}

#[allow(clippy::too_many_arguments)]
fn select(
    s: &Ui,
    t: &Theme,
    layer: &mut Vec<El>,
    key: String,
    label: &str,
    width: f32,
    options: &[String],
    current: &str,
    error_id: &str,
    choose: impl Fn(&mut Ui, &str) + Clone + 'static,
) -> El {
    let open = s.open_select.as_deref() == Some(key.as_str());
    let toggle_key = key.clone();
    let k = &t.kit;
    let control = PopUpButton::new(key.clone(), options)
        .width(width)
        .label(label)
        .placeholder("Choose…")
        .current((!current.is_empty()).then_some(current))
        .open(open)
        .invalid(!s.settings.errors_for(error_id).is_empty())
        .on_toggle(move |s: &mut Ui| {
            s.open_select = if s.open_select.as_deref() == Some(toggle_key.as_str()) { None } else { Some(toggle_key.clone()) };
        })
        .on_close(|s: &mut Ui| s.open_select = None)
        .on_choose(move |s: &mut Ui, v: &str, _: &mut Tx| {
            choose(s, v);
            s.open_select = None;
        })
        .build(t, layer);
    let mut field = Field::new().label(label).control(control).build(k);
    if let Some(errors) = field_errors(s, k, error_id) {
        field = field.child(errors);
    }
    field.key(error_id.to_owned()).w(width)
}

/// A role's model: a searchable list (openrouter alone has hundreds of ids, many sharing a long prefix) in a popover
/// wide enough to show whole ids, behind a trigger the size of the other fields.
fn model_picker(s: &Ui, t: &Theme, layer: &mut Vec<El>, i: usize, models: &[String], current: &str) -> El {
    let k = &t.kit;
    let error_id = format!("role:{i}:model");
    let state = &s.model_pickers[i];
    let options: Vec<ComboboxOption> = models.iter().map(|m| ComboboxOption::new(m.clone(), m.clone())).collect();
    let trigger = PopUpButton::<Ui>::new::<&str>(format!("model-{i}-value"), &[])
        .width(220.0)
        .label("Model")
        .placeholder("Choose…")
        .current((!current.is_empty()).then_some(current))
        .open(state.is_open())
        .invalid(!s.settings.errors_for(&error_id).is_empty())
        .trigger(t)
        .key(format!("model-{i}-trigger"));
    let control = Combobox::new(format!("model-{i}"), state, &options, move |s: &mut Ui| &mut s.model_pickers[i])
        .label("Model")
        .current((!current.is_empty()).then_some(current))
        .search_placeholder("Search models")
        .width(320.0)
        .max_height(300.0)
        .trigger(trigger)
        .on_choose(move |s: &mut Ui, v: &str, _: &mut Tx| {
            if let Some(r) = s.settings.draft.as_mut().and_then(|d| d.roles.get_mut(i)) {
                r.model_id = v.to_owned();
            }
        })
        .build(k, layer);
    let mut field = Field::new().label("Model").control(control).build(k);
    if let Some(errors) = field_errors(s, k, &error_id) {
        field = field.child(errors);
    }
    field.key(error_id).w(220.0)
}

const ROLE_TEXT: [(&str, &str); 2] = [
    ("Domo", "Talks with you and plans the work."),
    ("Teammates", "Named kitchen agents, each with its own persistent workspace."),
];

const THINKING_DEFAULT: &str = "Default";

/// Builds the selectable thinking levels (`Default` + `PI_THINKING_LEVELS`), preserving an unknown saved value.
fn thinking_options(current: Option<&str>) -> (Vec<String>, &str) {
    let mut opts = vec![THINKING_DEFAULT.to_owned()];
    opts.extend(PI_THINKING_LEVELS.iter().map(|lvl| (*lvl).to_owned()));
    if let Some(th) = current
        && !opts.iter().any(|o| o == th)
    {
        opts.push(th.to_owned());
    }
    (opts, current.unwrap_or(THINKING_DEFAULT))
}

/// A role's card: what it does, and once settings load, its provider, model, thinking level, and optional classifier.
fn role(s: &Ui, t: &Theme, layer: &mut Vec<El>, i: usize) -> El {
    let k = &t.kit;
    let st = &s.settings;
    let r = st.draft.as_ref().and_then(|d| d.roles.get(i));
    let (name, desc) = ROLE_TEXT[i];
    let head = row().w_full().gap(space::MD).center_y().child(design::section_head(name, desc, t));
    let block = design::surface_card(t).key(format!("role:{}", crate::settings::ROLES[i])).child(head);
    let Some(r) = r.filter(|r| r.enabled) else { return block };
    let providers: Vec<String> = st.providers.iter().map(|p| p.id.clone()).collect();
    let models: Vec<String> = st.provider(&r.provider).map(|p| p.models.clone()).unwrap_or_default();
    let (thinking_opts, current_thinking) = thinking_options(r.thinking.as_deref());
    let mut main_row = row()
        .w_full()
        .gap(space::MD)
        .flex_wrap()
        .items_start()
        .child(select(s, t, layer, format!("provider-{i}"), "Provider", 140.0, &providers, &r.provider, &format!("role:{i}:provider"), move |s, v| {
            s.settings.choose_provider(i, v)
        }))
        .child(model_picker(s, t, layer, i, &models, &r.model_id));
    if i == 0 {
        main_row = main_row.child(select(
            s,
            t,
            layer,
            "domo-thinking".to_owned(),
            "Thinking",
            120.0,
            &thinking_opts,
            current_thinking,
            "role:0:thinking",
            move |s, v| {
                if let Some(r) = s.settings.draft.as_mut().and_then(|d| d.roles.get_mut(i)) {
                    r.thinking = (v != THINKING_DEFAULT).then(|| v.to_owned());
                }
            },
        ));
    }
    let mut block = block.child(main_row);
    if i == 0 {
        let cls = st.draft.as_ref().and_then(|d| d.roles.get(CLASSIFIER_ROLE));
        let cls_enabled = cls.is_some_and(|c| c.enabled);
        let mut classifier = col()
            .key("domo-classifier")
            .w_full()
            .gap(space::SM)
            .child(
                row()
                    .w_full()
                    .gap(space::SM)
                    .center_y()
                    .child(text("Bash safety classifier").font(k.ty.small_medium).color(k.c.text_base))
                    .child(
                        text("Uses Domo when off")
                            .font(k.ty.small)
                            .color(k.c.text_faint)
                            .grow(1.0)
                            .shrink()
                            .truncate(),
                    )
                    .child(
                        ToggleSwitch::new(cls_enabled)
                            .label("Use a separate bash safety classifier")
                            .hide_label()
                            .on_toggle(|s: &mut Ui| s.settings.toggle_classifier())
                            .key("classifier-switch")
                            .build(t),
                    ),
            );
        if let Some(cls) = cls.filter(|c| c.enabled) {
            let cls_models: Vec<String> = st.provider(&cls.provider).map(|p| p.models.clone()).unwrap_or_default();
            classifier = classifier.child(
                row()
                    .w_full()
                    .gap(space::MD)
                    .flex_wrap()
                    .items_start()
                    .child(select(
                        s,
                        t,
                        layer,
                        format!("provider-{CLASSIFIER_ROLE}"),
                        "Provider",
                        140.0,
                        &providers,
                        &cls.provider,
                        &format!("role:{CLASSIFIER_ROLE}:provider"),
                        |s, v| s.settings.choose_provider(CLASSIFIER_ROLE, v),
                    ))
                    .child(model_picker(s, t, layer, CLASSIFIER_ROLE, &cls_models, &cls.model_id)),
            );
        }
        block = block.child(classifier);
    }
    block
}

/// A segmented control as a field of a row, labelled like the selects beside it, with its errors under it. `width` holds
/// the control's fitted segments, since a field otherwise takes the whole row.
fn segmented_field(s: &Ui, k: &Kit, label: &str, width: f32, control: El, error_id: &str) -> El {
    let mut field = Field::new().label(label).control(control).build(k);
    if let Some(errors) = field_errors(s, k, error_id) {
        field = field.child(errors);
    }
    field.key(error_id.to_owned()).w(width)
}

/// Searchable local Pi model selector (`Default (...)` or any `provider/modelId` reported by `GET /pi`).
fn teammate_pi_model_picker(s: &Ui, t: &Theme, layer: &mut Vec<El>, tm: &TeammateDraft, models: &[String], default_label: String) -> El {
    let k = &t.kit;
    let id = tm.id;
    let error_id = format!("teammate:{id}:pi.model");
    let state = &tm.model_picker;
    let current = tm.pi_model.as_deref().unwrap_or(default_label.as_str());
    let options: Vec<ComboboxOption> = models.iter().map(|m| ComboboxOption::new(m.clone(), m.clone())).collect();
    let trigger = PopUpButton::<Ui>::new::<&str>(format!("teammate-pi-model-{id}-value"), &[])
        .width(220.0)
        .label("Model")
        .placeholder("Default")
        .current(Some(current))
        .open(state.is_open())
        .invalid(!s.settings.errors_for(&error_id).is_empty())
        .trigger(t)
        .key(format!("teammate-pi-model-{id}-trigger"));
    let default_for_choose = default_label.clone();
    let control = Combobox::new(format!("teammate-pi-model-{id}"), state, &options, move |s: &mut Ui| {
        if let Some(t) = s.settings.draft.as_mut().and_then(|d| d.teammates.iter_mut().find(|t| t.id == id)) {
            &mut t.model_picker
        } else {
            &mut s.scratch_model_picker
        }
    })
    .label("Model")
    .current(Some(current))
    .search_placeholder("Search local Pi models")
    .width(320.0)
    .max_height(300.0)
    .trigger(trigger)
    .on_choose(move |s: &mut Ui, v: &str, _: &mut Tx| {
        if let Some(t) = s.settings.draft.as_mut().and_then(|d| d.teammates.iter_mut().find(|t| t.id == id)) {
            t.pi_model = (v != default_for_choose).then(|| v.to_owned());
        }
    })
    .build(k, layer);
    let mut field = Field::new().label("Model").control(control).build(k);
    if let Some(errors) = field_errors(s, k, &error_id) {
        field = field.child(errors);
    }
    field.key(error_id).w(220.0)
}

/// Shared local Pi CLI status shown whenever at least one teammate runs on Pi.
fn pi_shared(s: &Ui, t: &Theme) -> El {
    let k = &t.kit;
    let c = &k.c;
    let st = &s.settings;
    let mut block = col()
        .key("pi-shared")
        .w_full()
        .gap(space::SM)
        .px(space::MD)
        .py(space::MD)
        .radius(k.radius.md)
        .fill(c.bg_base)
        .border(0.5, c.border_base)
        .child(design::section_head(
            "Pi connection",
            "Local pi CLI and ~/.pi configuration shared by all Pi teammates.",
            t,
        ));

    let line = |label: String, tone: Tone, dot: bool, hint: Option<String>| {
        let mut r = row().key("pi-status").w_full().gap(space::SM).center_y().child(design::status_pill(label, tone, dot, t));
        if let Some(h) = hint {
            r = r.child(text(h).font(k.ty.small).color(c.text_muted).grow(1.0).shrink().wrap());
        }
        r
    };
    let detail = |v: &crate::protocol::PiStatus| v.detail.clone().filter(|d| !d.trim().is_empty());
    let shown = match &st.pi {
        PiCheck::Idle => None,
        PiCheck::Checking => Some(row().key("pi-status").child(text("Checking…").font(k.ty.small).color(c.text_muted))),
        PiCheck::Failed(why) => Some(line("Error".into(), Tone::Danger, false, Some(why.clone()))),
        PiCheck::Done(v) => Some(match v.status {
            PiState::Ready => line("Ready".into(), Tone::Pass, true, v.default_model.clone().map(|m| format!("Default: {m}"))),
            PiState::NotFound => line(
                "Not found".into(),
                Tone::Attention,
                false,
                detail(v).or_else(|| Some("Install the pi CLI and ensure it is on domod's PATH.".into())),
            ),
            PiState::Error | PiState::Other => line("Error".into(), Tone::Danger, false, detail(v)),
        }),
    };
    if let Some(shown) = shown {
        block = block.child(shown);
    }
    block.children(["pi.model", "pi.thinking"].into_iter().filter_map(|f| field_errors(s, k, f)))
}

/// Shared Codex login/CLI status and optional API key row shown whenever at least one teammate uses Codex.
fn codex_shared(s: &Ui, t: &Theme) -> El {
    let k = &t.kit;
    let c = &k.c;
    let st = &s.settings;
    let Some(d) = st.draft.as_ref() else {
        return col().key("codex-shared");
    };
    let auth = Segmented::new(&["ChatGPT login", "API key"], Some(usize::from(d.codex.auth == CodexAuth::ApiKey)))
        .label("Sign in with")
        .on_pick(|s: &mut Ui, i: usize, _: &mut Tx| {
            if let Some(d) = s.settings.draft.as_mut() {
                d.codex.auth = if i == 1 { CodexAuth::ApiKey } else { CodexAuth::ChatGpt };
            }
        })
        
        .key("codex-auth")
        .build(t);
    let mut block = col()
        .key("codex-shared")
        .w_full()
        .gap(space::SM)
        .px(space::MD)
        .py(space::MD)
        .radius(k.radius.md)
        .fill(c.bg_base)
        .border(0.5, c.border_base)
        .child(design::section_head("Codex connection", "Shared CLI login or API key used by all Codex teammates.", t))
        .child(segmented_field(s, k, "Sign in with", 232.0, auth, "codex.auth"));

    let line = |label: String, tone: Tone, dot: bool, hint: Option<String>| {
        let mut r = row().key("codex-status").w_full().gap(space::SM).center_y().child(design::status_pill(label, tone, dot, t));
        if let Some(h) = hint {
            r = r.child(text(h).font(k.ty.small).color(c.text_muted).grow(1.0).shrink().wrap());
        }
        r
    };
    let detail = |v: &crate::protocol::CodexStatus| v.detail.clone().filter(|d| !d.trim().is_empty());
    let shown = match &st.codex {
        CodexCheck::Idle => None,
        CodexCheck::Checking => Some(row().key("codex-status").child(text("Checking…").font(k.ty.small).color(c.text_muted))),
        CodexCheck::Failed(why) => Some(line("Error".into(), Tone::Danger, false, Some(why.clone()))),
        CodexCheck::Done(v) => Some(match v.status {
            CodexState::Ready => line(v.plan.as_deref().map_or_else(|| "Ready".to_owned(), |p| format!("Ready · {p}")), Tone::Pass, true, None),
            // domod's own reason (a key variable that isn't set, node not on its PATH) says more than the usual fix.
            CodexState::NotLoggedIn => line("Not logged in".into(), Tone::Attention, false, detail(v).or_else(|| Some("Run codex login in a terminal, then open Agents again.".into()))),
            CodexState::NotFound => line("Not found".into(), Tone::Attention, false, detail(v).or_else(|| Some("Install the Codex CLI: npm install -g @openai/codex.".into()))),
            CodexState::Error | CodexState::Other => line("Error".into(), Tone::Danger, false, detail(v)),
        }),
    };
    if let Some(shown) = shown {
        block = block.child(shown);
    }
    if let Some((name, status)) = st.codex_key() {
        let mut key = row().key("codex-key").w_full().gap(space::SM).center_y().child(text(name).font(k.ty.mono).color(c.text_base).shrink().truncate());
        if let Some(status) = status {
            let (label, tone) = key_tone(status);
            key = key.child(design::status_pill(label, tone, false, t));
        }
        block = block.child(
            key.child(el().grow(1.0))
                .child(PushButton::new("Open Vault").control_size(ControlSize::Small).variant(ButtonVariant::Outline).on_press(|s: &mut Ui| s.open_settings_at(Category::Vault)).key("codex-open-vault").build(t)),
        );
    }
    block.children(["codex.model", "codex.effort"].into_iter().filter_map(|f| field_errors(s, k, f)))
}

fn scroll_page(key: &str, page: El) -> El {
    col().key(key.to_owned()).w_full().h_full().scroll(ScrollSpec { stick_bottom: false }).child(
        col().w_full().px(space::XXL).pt(space::XL).pb(40.0).items_center().child(page),
    )
}

/// Until domod's settings are in: loading, or why they aren't, with a retry.
fn settings_status(s: &Ui, t: &Theme) -> El {
    let k = &t.kit;
    let c = &k.c;
    let status = match &s.settings.load {
        Load::Failed(why) => col()
            .gap(12.0)
            .items_center()
            .child(text(format!("Couldn't load settings: {why}")).font(k.ty.body).color(c.text_muted).wrap())
            .child(PushButton::new("Retry").on_press(|s: &mut Ui| s.load_settings()).key("settings-retry").build(t)),
        _ => col().items_center().child(text("Loading settings…").font(k.ty.body).color(c.text_muted)),
    };
    status.w_full().py(24.0)
}

/// Why domod waits in setup, a failed refresh, and the fields to look at; shared by both surfaces of the one draft.
/// What a write did or refused beyond its fields is a toast ([`toasts`]).
fn banner(s: &Ui, t: &Theme, here: Surface) -> Option<El> {
    let k = &t.kit;
    let c = &k.c;
    let danger = t.tone(Tone::Danger).fg;
    let st = &s.settings;
    let mut notes: Vec<El> = Vec::new();
    if let Some(why) = &st.setup {
        let mut line = row().w_full().gap(space::SM).center_y();
        line = match here {
            Surface::Agents => line
                .child(text(format!("{why}. Choose the models, add their keys in Settings → Vault, and save to start domod.")).font(k.ty.small).color(c.text_base).grow(1.0).shrink().wrap())
                .child(PushButton::new("Open Vault").control_size(ControlSize::Small).on_press(|s: &mut Ui| s.open_settings_at(Category::Vault)).key("setup-keys").build(t)),
            Surface::Settings(_) => line.child(text(format!("{why}. Add the models' keys in Vault, then save to start domod.")).font(k.ty.small).color(c.text_base).wrap()),
        };
        notes.push(line);
    }
    if st.draft.is_some()
        && let Load::Failed(why) = &st.load
    {
        notes.push(text(format!("Couldn't refresh from domod: {why}")).font(k.ty.small).color(danger).wrap());
    }
    notes.extend(st.attention(here).into_iter().map(|b| text(b).font(k.ty.small).color(danger).wrap()));
    (!notes.is_empty()).then(|| col().key("settings-banner").w_full().gap(6.0).px(14.0).py(10.0).radius(k.radius.lg).fill(c.layer_01).border(0.5, c.border_base).children(notes))
}

// Agents

fn agents(s: &Ui, t: &Theme, layer: &mut Vec<El>) -> El {
    let k = &t.kit;
    let c = &k.c;
    let mut page = col().w_full().max_w(layout::PAGE_MAX_W).gap(space::LG);
    if t.is_editorial() {
        page = page.child(
            design::surface_card(t)
                .key("agents-atelier")
                .child(
                    row()
                        .w_full()
                        .gap(space::MD)
                        .center_y()
                        .child(icon(&design::illustrations::ATELIER_WORKSHOP, 80.0).color(c.text_base))
                        .child(
                            col()
                                .grow(1.0)
                                .shrink()
                                .gap(1.0)
                                .child(text("The Atelier").font(t.editorial_heading()).color(c.text_base))
                                .child(
                                    text("Front-desk domo routes requests to named kitchen teammates, each running in its own persistent workspace.")
                                        .font(k.ty.small)
                                        .color(c.text_muted)
                                        .wrap(),
                                ),
                        ),
                ),
        );
    }
    if let Some(b) = banner(s, t, Surface::Agents) {
        page = page.child(b);
    }
    if s.settings.draft.is_none() {
        page = page.child(settings_status(s, t));
    }
    let now = now_ms();
    scroll_page("agents", page.child(role(s, t, layer, 0)).child(teammates_section(s, t, layer, now)))
}

/// Generic domain-agnostic inbox strip for any named agent (`idle`, 0–1 `running`, any `queued`).
fn agent_inbox(s: &Ui, name: &str, key_slot: bool, show_name: bool, t: &Theme, now: f64) -> El {
    let k = &t.kit;
    let c = &k.c;
    let open: Vec<&TaskView> = s.model.tasks.iter().filter(|tv| is_open(tv.status)).collect();
    let running = open.iter().copied().find(|tv| running_on(tv) == Some(name));
    let queued: Vec<&TaskView> = open
        .iter()
        .copied()
        .filter(|tv| running_on(tv) != Some(name) && queued_on(tv) == Some(name))
        .collect();
    let mut content = col().grow(1.0).shrink().min_w(0.0).gap(6.0);
    if running.is_none() && queued.is_empty() {
        content = content.child(text("Idle").font(k.ty.small).color(c.text_faint));
    }
    if let Some(tv) = running {
        let mut entry = col().w_full().gap(space::XXS).child(
            row()
                .w_full()
                .gap(space::SM)
                .center_y()
                .child(text(tv.title.clone()).font(k.ty.small_medium).color(c.text_base).truncate().grow(1.0).shrink())
                .child(design::status_pill("running", Tone::Active, true, t)),
        );
        if let Some(p) = &tv.pulse
            && let Some(doing) = &p.doing
        {
            let since = p.run_started_at.map(|at| format!(" · started {}", ago(now, at))).unwrap_or_default();
            entry = entry.child(text(format!("{doing}…{since}")).font(k.ty.small).color(c.text_muted).truncate());
        }
        content = content.child(entry);
    }
    for tv in queued {
        content = content.child(
            row()
                .w_full()
                .gap(space::SM)
                .center_y()
                .child(text(tv.title.clone()).font(k.ty.small_medium).color(c.text_base).truncate().grow(1.0).shrink())
                .child(design::status_pill("queued", Tone::Muted, false, t)),
        );
    }
    let box_el = if show_name {
        row()
            .w_full()
            .gap(space::MD)
            .items_start()
            .px(space::MD)
            .py(space::SM)
            .radius(k.radius.md)
            .fill(c.layer_02)
            .child(text(name.to_owned()).font(t.mono_small()).color(c.text_muted).w(88.0).truncate())
            .child(content)
    } else {
        content.w_full().px(space::MD).py(space::SM).radius(k.radius.md).fill(c.layer_02)
    };
    if key_slot && !name.is_empty() {
        box_el.key(format!("slot:{name}"))
    } else {
        box_el
    }
}

/// One named teammate card: immutable identity once saved (name + persistent workspace + Open folder),
/// editable description, harness/model pickers, and its live inbox strip.
fn teammate_card(s: &Ui, t: &Theme, layer: &mut Vec<El>, tm: &TeammateDraft, can_remove: bool, key_slot: bool, now: f64) -> El {
    let k = &t.kit;
    let c = &k.c;
    let st = &s.settings;
    let id = tm.id;

    let mut card = design::inset_group(t).key(format!("teammate:{id}"));

    let desc_input = input(
        s,
        t,
        "Description",
        FieldRef::TeammateDescription(id),
        &format!("teammate:{id}:description"),
        None,
        "Specialty or routing note (optional)",
    );

    if tm.locked {
        let mut identity = col()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .gap(space::XXS)
            .child(
                text(tm.name.text.trim().to_owned())
                    .font(k.ty.body_medium)
                    .color(c.text_base)
                    .truncate()
                    .key(format!("teammate:{id}:name")),
            );
        if let Some(ws) = tm.workspace.as_deref() {
            identity = identity.child(
                text(format!("agents/{ws}"))
                    .font(t.mono_small())
                    .color(c.text_faint)
                    .truncate()
                    .key(format!("teammate:{id}:workspace")),
            );
        }
        let mut actions = row().gap(space::XS).center_y();
        if tm.workspace.is_some() {
            actions = actions.child(
                PushButton::new("Open folder")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut Ui| s.open_teammate_workspace(id))
                    .key(format!("open-teammate-workspace:{id}"))
                    .build(t),
            );
        }
        if can_remove {
            actions = actions.child(
                PushButton::new("Remove")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut Ui| s.remove_teammate(id))
                    .key(format!("remove-teammate:{id}"))
                    .build(t),
            );
        }
        card = card.child(row().w_full().gap(space::SM).center_y().child(identity).child(actions));
        if let Some(errors) = field_errors(s, k, &format!("teammate:{id}:name")) {
            card = card.child(errors);
        }
        card = card.child(desc_input);
    } else {
        let mut top = row()
            .w_full()
            .gap(space::SM)
            .items_start()
            .child(input(s, t, "Name", FieldRef::TeammateName(id), &format!("teammate:{id}:name"), Some(160.0), "alice / 前端"))
            .child(desc_input);
        if can_remove {
            top = top.child(design::field_aligned(
                PushButton::new("Remove")
                    .variant(ButtonVariant::GhostMuted)
                    .on_press(move |s: &mut Ui| s.remove_teammate(id))
                    .key(format!("remove-teammate:{id}"))
                    .build(t),
            ));
        }
        card = card.child(top);
    }

    let runtime_picker = Segmented::new(&["Pi", "Codex"], Some(usize::from(tm.runtime == CoderRuntime::Codex)))
        .label("Runtime")
        .on_pick(move |s: &mut Ui, i: usize, _: &mut Tx| {
            s.set_teammate_runtime(id, if i == 1 { CoderRuntime::Codex } else { CoderRuntime::Pi });
        })
        
        .key(format!("teammate-runtime:{id}"))
        .build(t);
    let mut fields = row()
        .w_full()
        .gap(space::MD)
        .flex_wrap()
        .items_start()
        .child(segmented_field(s, k, "Runtime", 132.0, runtime_picker, &format!("teammate:{id}:runtime")));

    match tm.runtime {
        CoderRuntime::Pi => {
            let status = match &st.pi {
                PiCheck::Done(v) => Some(v),
                _ => None,
            };
            let default_label = match status.and_then(|v| v.default_model.as_deref()) {
                Some(m) => format!("Default ({m})"),
                None => "Default".to_owned(),
            };
            let mut models = vec![default_label.clone()];
            models.extend(status.map(|v| v.models.clone()).unwrap_or_default());
            if let Some(m) = &tm.pi_model
                && !models.contains(m)
            {
                models.push(m.clone());
            }
            let (thinking_opts, current_thinking) = thinking_options(tm.pi_thinking.as_deref());
            let thinking = select(
                s,
                t,
                layer,
                format!("teammate-pi-thinking-{id}"),
                "Thinking",
                120.0,
                &thinking_opts,
                current_thinking,
                &format!("teammate:{id}:pi.thinking"),
                move |s, v| {
                    if let Some(t) = s.settings.draft.as_mut().and_then(|d| d.teammates.iter_mut().find(|t| t.id == id)) {
                        t.pi_thinking = (v != THINKING_DEFAULT).then(|| v.to_owned());
                    }
                },
            );
            fields = fields
                .child(teammate_pi_model_picker(s, t, layer, tm, &models, default_label))
                .child(thinking);
            card = card
                .child(fields)
                .children(["codex.model", "codex.effort"].into_iter().filter_map(|f| field_errors(s, k, &format!("teammate:{id}:{f}"))));
        }
        CoderRuntime::Codex => {
            let status = match &st.codex {
                CodexCheck::Done(v) => Some(v),
                _ => None,
            };
            let default = match status.and_then(|v| v.default_model.as_deref()) {
                Some(m) => format!("Default ({m})"),
                None => "Default".to_owned(),
            };
            let mut models = vec![default.clone()];
            models.extend(status.map(|v| v.models.clone()).unwrap_or_default());
            if let Some(m) = &tm.codex_model
                && !models.contains(m)
            {
                models.push(m.clone());
            }
            let current = tm.codex_model.clone().unwrap_or_else(|| default.clone());
            let default_label = default;
            let model = select(
                s,
                t,
                layer,
                format!("teammate-codex-model-{id}"),
                "Model",
                220.0,
                &models,
                &current,
                &format!("teammate:{id}:codex.model"),
                move |s, v| {
                    if let Some(t) = s.settings.draft.as_mut().and_then(|d| d.teammates.iter_mut().find(|t| t.id == id)) {
                        t.codex_model = (v != default_label).then(|| v.to_owned());
                    }
                },
            );
            let mut efforts: Vec<String> = CODEX_EFFORTS.iter().map(|e| (*e).to_owned()).collect();
            if !efforts.contains(&tm.codex_effort) {
                efforts.push(tm.codex_effort.clone());
            }
            let effort = select(
                s,
                t,
                layer,
                format!("teammate-codex-effort-{id}"),
                "Reasoning",
                120.0,
                &efforts,
                &tm.codex_effort,
                &format!("teammate:{id}:codex.effort"),
                move |s, v| {
                    if let Some(t) = s.settings.draft.as_mut().and_then(|d| d.teammates.iter_mut().find(|t| t.id == id)) {
                        t.codex_effort = v.to_owned();
                    }
                },
            );
            fields = fields.child(model).child(effort);
            card = card
                .child(fields)
                .children(["codex.model", "codex.effort"].into_iter().filter_map(|f| field_errors(s, k, &format!("teammate:{id}:{f}"))));
        }
    }

    card.child(agent_inbox(s, tm.name.text.trim(), key_slot, false, t, now))
}

/// The named teammates roster, each running on its chosen harness, plus shared Codex auth and unassigned queued tasks.
fn teammates_section(s: &Ui, t: &Theme, layer: &mut Vec<El>, now: f64) -> El {
    let k = &t.kit;
    let c = &k.c;
    let mut head = row()
        .w_full()
        .gap(space::MD)
        .center_y()
        .child(design::section_head(
            "Teammates",
            "Named kitchen agents, each with its own persistent workspace. Names lock after saving; removing a teammate keeps its folder on disk.",
            t,
        ));
    if let Some(d) = s.settings.draft.as_ref() {
        head = head.child(
            PushButton::new("Add teammate")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .disabled(d.teammates.len() >= MAX_TEAMMATES)
                .on_press(|s: &mut Ui| s.add_teammate())
                .key("add-teammate")
                .build(t),
        );
    }
    let mut block = design::surface_card(t).key("role:teammates").child(head);
    if let Some(errors) = field_errors(s, k, "teammates") {
        block = block.child(errors);
    }

    let mut seen_slots = std::collections::HashSet::new();
    if let Some(d) = s.settings.draft.as_ref() {
        let can_remove = d.teammates.len() > 1;
        for tm in &d.teammates {
            let slot_name = tm.name.text.trim();
            let key_slot = !slot_name.is_empty() && seen_slots.insert(slot_name.to_owned());
            block = block.child(teammate_card(s, t, layer, tm, can_remove, key_slot, now));
        }
        if s.settings.has_pi() {
            block = block.child(pi_shared(s, t));
        }
        if s.settings.has_codex() {
            block = block.child(codex_shared(s, t));
        }
    }

    let open: Vec<&TaskView> = s.model.tasks.iter().filter(|tv| is_open(tv.status)).collect();
    let mut orphans = std::collections::BTreeSet::new();
    for tv in &open {
        for w in [running_on(tv), queued_on(tv)].into_iter().flatten() {
            if !seen_slots.contains(w) {
                orphans.insert(w.to_owned());
            }
        }
    }
    for w in orphans {
        seen_slots.insert(w.clone());
        block = block.child(agent_inbox(s, &w, true, true, t, now));
    }

    let queued: Vec<&TaskView> = open.iter().copied().filter(|tv| tv.status == TaskStatus::Queued && tv.worker.is_none()).collect();
    if !queued.is_empty() {
        let mut qcol = col().grow(1.0).shrink().min_w(0.0).gap(6.0);
        for tv in queued {
            qcol = qcol.child(
                row()
                    .w_full()
                    .gap(space::SM)
                    .center_y()
                    .child(text(tv.title.clone()).font(k.ty.small_medium).color(c.text_base).truncate().grow(1.0).shrink())
                    .child(design::status_pill("queued", Tone::Muted, false, t)),
            );
        }
        block = block.child(
            row()
                .key("pool-queued")
                .w_full()
                .gap(space::MD)
                .items_start()
                .px(space::MD)
                .py(space::SM)
                .radius(k.radius.md)
                .fill(c.layer_02)
                .child(text("queued").font(t.mono_small()).color(c.text_muted).w(88.0))
                .child(qcol),
        );
    }
    block
}

// Settings

/// The Settings dialog: categories on the left, the chosen one's cards on the right, Save in its header while the
/// draft has changes. Lists opened in it are built into their own layer and go on top of the dialog, which would
/// otherwise cover them.
fn settings_dialog(s: &Ui, t: &Theme, at: Category, layer: &mut Vec<El>) {
    let k = &t.kit;
    let c = &k.c;
    let pills = Category::ALL.map(|cat| {
        let mut r = SidebarRow::new(cat.label()).height(30.0).selected(cat == at);
        let errors = s.settings.errors_on(Surface::Settings(cat));
        if errors > 0 {
            r = r.detail(errors.to_string());
        }
        r.on_select(move |s: &mut Ui, _: &mut Tx| s.open_settings_at(cat)).build(k).key(format!("settings-cat:{}", cat.id()))
    });
    let nav = col().key("settings-categories").w(layout::SETTINGS_NAV_W).h_full().gap(space::XXS).px(10.0).py(space::XS).children(pills);

    let mut cards = col().w_full().gap(space::LG).child(text(at.label()).font(k.ty.body_medium).color(c.text_base));
    if let Some(b) = banner(s, t, Surface::Settings(at)) {
        cards = cards.child(b);
    }
    cards = cards.children(category(s, t, at));
    let body = col()
        .key("settings-body")
        .grow(1.0)
        .min_w(0.0)
        .h_full()
        .scroll(ScrollSpec { stick_bottom: false })
        .child(col().w_full().pl(space::MD).pr(space::XXL).pt(space::XS).pb(space::XXL).child(cards));

    let radius = t.faces.as_ref().and_then(|f| f.window.radius).unwrap_or(k.radius.xl);
    let mut header = design::title_bar(t, "Settings", radius).key("settings-header");
    if s.settings.dirty() || s.settings.saving {
        header = header.child(save_button(s, t, "settings-save"));
    }
    header = header.child(
        IconButton::new(k.glyph.close)
            .variant(IconButtonVariant::Ghost)
            .label("Close")
            .on_press(|s: &mut Ui| s.close_settings())
            .build(k)
            .key("settings-close"),
    );
    let panel = col()
        .key("settings-dialog")
        .role("dialog")
        .label("Settings")
        .w_full()
        .max_w(layout::DIALOG_MAX_W)
        .h_full()
        .max_h(layout::DIALOG_MAX_H)
        .radius(radius)
        .continuous_corners();
    // Under faces, the reference's window: its ring and drop stand in for the overlay elevation.
    let panel = match &t.faces {
        Some(f) => f.window.paint(panel, 0.0),
        None => k.elevate(panel.fill(c.bg_base).border(0.5, c.border_base), &k.elevation.overlay),
    };
    let panel = panel
        .child(header)
        .child(row().w_full().grow(1.0).min_h(0.0).child(nav).child(body))
        .token_motion(k.motion.overlay)
        .modal(true, |s: &mut Ui| s.close_settings())
        .modal_click_outside(true);
    layer.push(el().key("settings-scrim").absolute(0.0, 0.0).w_full().h_full().fill(c.scrim).token_motion(k.motion.overlay).a11y_hidden());
    layer.push(el().key("settings-layer").absolute(0.0, 0.0).w_full().h_full().padding(space::XXL).center().child(panel));
}

fn category(s: &Ui, t: &Theme, at: Category) -> Vec<El> {
    let k = &t.kit;
    // General and domod's status need no domod settings; Vault edits keys after settings load.
    match at {
        Category::General => return vec![summon(s, t), send_key(s, t), theme_card(s, t)],
        Category::Computer if s.settings.draft.is_none() => return vec![settings_status(s, t), domod_status(s, t)],
        _ if s.settings.draft.is_none() => return vec![settings_status(s, t)],
        _ => {}
    }
    match at {
        Category::General => unreachable!("returned above"),
        Category::Computer => vec![workspaces(s, t), domod_status(s, t), experimental(s, t)],
        Category::Vault => {
            let mut out = vec![text("API keys live in domod's env file, readable only by you. A value is never shown again once saved.").font(k.ty.small).color(k.c.text_muted).wrap()];
            let keys = s.settings.vault();
            if keys.is_empty() {
                out.push(text("No keys yet: each agent's provider on Agents names the key it needs.").key("vault-empty").font(k.ty.body).color(k.c.text_faint).wrap());
            }
            out.extend(keys.into_iter().map(|(name, status)| vault_key(t, s, name, status)));
            out
        }
    }
}

fn send_key(s: &Ui, t: &Theme) -> El {
    let picked = match s.send_key {
        SendKey::Enter => 0,
        SendKey::CommandEnter => 1,
    };
    let picker = Segmented::new(&["Return", "⌘ Return"], Some(picked))
        .label("Send messages with")
        .on_pick(|s: &mut Ui, i: usize, _: &mut Tx| s.set_send_key(if i == 0 { SendKey::Enter } else { SendKey::CommandEnter }))
        
        .key("send-key")
        .build(t);
    let desc = match s.send_key {
        SendKey::Enter => "Return sends a message; Shift+Return starts a new line.",
        SendKey::CommandEnter => "⌘Return sends a message; Return starts a new line.",
    };
    design::surface_card(t)
        .key("send-key-card")
        .child(row().w_full().gap(space::MD).center_y().child(design::section_head("Send messages with", desc, t)).child(picker))
}

fn theme_card(s: &Ui, t: &Theme) -> El {
    let picked = match s.theme {
        ThemePreset::Monochrome => 0,
        ThemePreset::WarmPaper => 1,
        ThemePreset::PixelGlow => 2,
        ThemePreset::Aqua => 3,
    };
    let picker = Segmented::new(&["Monochrome", "Warm Paper", "Pixel Glow", "Aqua"], Some(picked))
        .label("Theme")
        .on_pick(|s: &mut Ui, i: usize, _: &mut Tx| {
            let preset = match i {
                1 => ThemePreset::WarmPaper,
                2 => ThemePreset::PixelGlow,
                3 => ThemePreset::Aqua,
                _ => ThemePreset::Monochrome,
            };
            s.set_theme(preset);
        })
        
        .key("theme-picker")
        .build(t);
    let desc = match s.theme {
        ThemePreset::Monochrome => "Monochrome ink surfaces; colour reserved for status signals.",
        ThemePreset::WarmPaper => "Light warm cotton paper, muted terracotta accents, and humanist SVG illustrations.",
        ThemePreset::PixelGlow => "Obsidian dark canvas with GPU pixel-matrix spectrum waves and luminous particles.",
        ThemePreset::Aqua => "Glossy jelly bubbles in Aqua blue over pinstripes, always light.",
    };
    design::surface_card(t)
        .key("theme-card")
        // Four presets leave the description too little room beside them; the picker goes underneath.
        .child(col().w_full().gap(space::MD).child(design::section_head("Theme", desc, t)).child(picker))
}

/// `~/…` as the shell would read it, for `open`.
fn expand_home(path: &str) -> String {
    match (path.strip_prefix("~/"), std::env::var("HOME")) {
        (Some(rest), Ok(home)) => format!("{home}/{rest}"),
        _ => path.to_owned(),
    }
}

fn workspaces(s: &Ui, t: &Theme) -> El {
    let field = input(s, t, "Workspaces folder", FieldRef::WorkspacesDir, "workspacesDir", None, "~/.domo-workspaces");
    let open = design::field_aligned(
        PushButton::new("Open in Finder")
            .variant(ButtonVariant::Outline)
            .on_press(|s: &mut Ui| {
                let path = expand_home(s.settings.get(FieldRef::WorkspacesDir).text.trim());
                s.api.open_path(&path);
            })
            .key("open-workspaces")
            .build(t),
    );
    design::surface_card(t)
        .key("workspaces")
        .child(design::section_head("Workspaces", "Where the agents work, outside ~/.domo: domo/ for front-desk browsing, and agents/<slug>-<hash>/ as each teammate's persistent workspace. Changing it restarts domod, once no task is open.", t))
        .child(row().w_full().gap(space::SM).items_start().child(field).child(open))
}

fn experimental(s: &Ui, t: &Theme) -> El {
    let k = &t.kit;
    let on = s.settings.draft.as_ref().is_some_and(|d| d.experimental.mcp);
    let switch = ToggleSwitch::new(on)
        .label("MCP access")
        .hide_label()
        .on_toggle(|s: &mut Ui| s.settings.toggle_mcp())
        .key("mcp-switch")
        .build(t);
    design::surface_card(t).key("experimental").child(design::section_head("Experimental", "Features still settling; each is off until you turn it on.", t)).child(
        row()
            .w_full()
            .gap(space::MD)
            .center_y()
            .child(
                col()
                    .grow(1.0)
                    .shrink()
                    .gap(space::XS)
                    .child(text("MCP access").font(k.ty.small_medium).color(k.c.text_base))
                    .child(
                        text("Lets MCP clients such as Claude Code dispatch tasks, wait for them, and answer teammates' questions. Completing, discarding and approvals stay here.")
                            .font(k.ty.small)
                            .color(k.c.text_faint)
                            .wrap(),
                    ),
            )
            .child(switch),
    )
}

const RESTART_AFTER_TASKS: &str = "Tasks are running. domod will restart automatically when they finish.";

fn domod_status(s: &Ui, t: &Theme) -> El {
    let (label, tone, dot) = match (s.conn, &s.settings.setup) {
        (Conn::Up, Some(_)) => ("Setup", Tone::Attention, true),
        (Conn::Up, None) => ("Running", Tone::Pass, true),
        (Conn::Connecting, _) => ("Connecting", Tone::Muted, false),
        (Conn::Down, _) => ("Not running", Tone::Danger, false),
    };
    let managed = s.daemon.as_ref().is_some_and(|d| d.managed.is_some());
    let mut actions = row().gap(space::SM).center_y();
    if managed {
        actions = actions.child(
            PushButton::new("Restart")
                .variant(ButtonVariant::Outline)
                .disabled(s.settings.restart_scheduled || s.conn == Conn::Connecting)
                .on_press(Ui::request_domod_restart)
                .key("restart-domod")
                .build(t),
        );
    }
    actions = actions.child(
        PushButton::new("Open log")
            .variant(if managed { ButtonVariant::GhostMuted } else { ButtonVariant::Outline })
            .on_press(Ui::open_domod_log)
            .key("open-log")
            .build(t),
    );
    if s.settings.restart_scheduled {
        actions = actions.child(
            PushButton::new("Cancel restart")
                .variant(ButtonVariant::Outline)
                .on_press(Ui::cancel_scheduled_restart)
                .key("cancel-card-restart")
                .build(t),
        );
    }
    let description = if s.settings.restart_scheduled {
        RESTART_AFTER_TASKS.to_owned()
    } else {
        format!("The service the agents run in, at {}.", s.sock)
    };
    design::surface_card(t)
        .key("domod")
        .child(
            row()
                .w_full()
                .gap(space::MD)
                .center_y()
                .child(design::section_head("domod", &description, t))
                .child(design::status_pill(label, tone, dot, t).key("domod-status")),
        )
        .child(actions)
}

/// Where a key's value comes from, mapped onto Domo's semantic tones.
fn key_tone(status: KeyStatus) -> (&'static str, Tone) {
    match status {
        KeyStatus::Saved => ("Saved", Tone::Pass),
        KeyStatus::Environment => ("From environment", Tone::Muted),
        KeyStatus::Missing | KeyStatus::Other => ("Missing", Tone::Attention),
    }
}

fn vault_key(t: &Theme, s: &Ui, name: String, status: Option<KeyStatus>) -> El {
    let k = &t.kit;
    let c = &k.c;
    let saved = status == Some(KeyStatus::Saved);
    let value = s.settings.key_values.get(&name).cloned().unwrap_or_else(|| rune::TextEdit::new("").secure());
    let (edit, submit, press) = (name.clone(), name.clone(), name.clone());
    let mut actions = row()
        .w_full()
        .gap(space::SM)
        .center_y()
        .child(
            TextInput::new(&value)
                .secure()
                .label(format!("New value for {name}"))
                .placeholder(if saved { "Paste a new key" } else { "Paste the key" })
                .width(None)
                .on_edit(rune::edit_access(move |s: &mut Ui| s.settings.key_value(&edit)))
                .on_submit(move |s: &mut Ui, _: &mut Tx| s.save_key(&submit))
                .themed(t)
                .key(format!("vault-value:{name}"))
                .grow(1.0)
                .min_w(0.0),
        )
        .child(PushButton::new(if saved { "Replace" } else { "Save" }).on_press(move |s: &mut Ui| s.save_key(&press)).key(format!("vault-save:{name}")).build(t));
    if saved {
        let remove = name.clone();
        actions = actions.child(
            PushButton::new("Remove").variant(ButtonVariant::GhostMuted).on_press(move |s: &mut Ui| s.remove_key(&remove)).key(format!("vault-remove:{name}")).build(t),
        );
    }
    let mut head = row()
        .w_full()
        .gap(space::SM)
        .center_y()
        .child(text(name.clone()).font(k.ty.mono).color(c.text_base).grow(1.0).shrink().truncate());
    if let Some(status) = status {
        let (label, tone) = key_tone(status);
        head = head.child(design::status_pill(label, tone, false, t).key(format!("vault-status:{name}")));
    }
    design::surface_card(t).key(format!("vault:{name}")).child(head).child(actions)
}

/// The summon shortcut: a switch, the chord (recorded in place), and why it isn't registered if it couldn't be.
fn summon(s: &Ui, t: &Theme) -> El {
    let k = &t.kit;
    let on = s.summon.enabled;
    let mut block = design::surface_card(t)
        .key("summon")
        .child(
            row()
                .w_full()
                .gap(space::MD)
                .center_y()
                .child(design::section_head(
                    "Summon shortcut",
                    "From any app, brings Domo forward with the composer focused. Pressed in Domo, it hides the window.",
                    t,
                ))
                .child(
                    ToggleSwitch::new(on)
                        .label("Use a summon shortcut")
                        .hide_label()
                        .on_toggle(|s: &mut Ui| s.toggle_summon())
                        .key("summon-switch")
                        .build(t),
                ),
        )
        .child(
            ShortcutRecorder::new("summon-shortcut", &s.summon.recorder, |s: &mut Ui| &mut s.summon.recorder)
                .label("Summon shortcut")
                .disabled(!on)
                .on_change(|s: &mut Ui, next, _: &mut Tx| s.change_summon(next))
                .build(k),
        );
    if let Some(why) = &s.summon.problem {
        block = block.child(text(why.clone()).key("summon-problem").font(k.ty.small).color(t.tone(Tone::Danger).fg).wrap());
    }
    block
}

impl Ui {
    pub fn add_teammate(&mut self) {
        let providers = self.settings.providers.clone();
        let added = if let Some(d) = self.settings.draft.as_mut() {
            let before = d.teammates.len();
            d.add_teammate(&providers);
            (d.teammates.len() > before).then(|| d.teammates.last().map(|t| t.runtime)).flatten()
        } else {
            None
        };
        if self.page == crate::ui::Page::Agents {
            if added == Some(CoderRuntime::Pi) && self.settings.pi == PiCheck::Idle {
                self.check_pi();
            } else if added == Some(CoderRuntime::Codex) && self.settings.codex == CodexCheck::Idle {
                self.check_codex();
            }
        }
    }

    pub fn open_teammate_workspace(&mut self, id: u64) {
        let Some(ws) = self
            .settings
            .draft
            .as_ref()
            .and_then(|d| d.teammates.iter().find(|t| t.id == id))
            .and_then(|t| t.workspace.as_deref())
            .map(str::trim)
            .filter(|ws| !ws.is_empty())
            .map(str::to_owned)
        else {
            return;
        };
        let saved_dir = self
            .settings
            .baseline
            .as_ref()
            .and_then(|b| b.workspaces_dir.as_deref())
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .map(str::to_owned);
        let fallback_dir = self.settings.get(FieldRef::WorkspacesDir).text.trim().to_owned();
        let base = saved_dir.unwrap_or(fallback_dir);
        if base.is_empty() {
            return;
        }
        let path = std::path::PathBuf::from(expand_home(&base)).join("agents").join(ws);
        self.api.open_path(&path.display().to_string());
    }

    pub fn remove_teammate(&mut self, id: u64) {
        if let Some(d) = self.settings.draft.as_mut() {
            d.remove_teammate(id);
        }
        if self.open_select.as_deref().is_some_and(|k| {
            k == format!("teammate-pi-thinking-{id}")
                || k == format!("teammate-codex-model-{id}")
                || k == format!("teammate-codex-effort-{id}")
        }) {
            self.open_select = None;
        }
    }

    /// Opens domod's log in the app for `.log` files.
    fn open_domod_log(&mut self) {
        let home = self.daemon.as_ref().map_or_else(crate::domod::home, |d| d.home.clone());
        self.api.open_path(&crate::domod::log_path(&home).display().to_string());
    }
}

/// The app's key handler: Esc closes the screenshot lightbox, ⇧⌘B (and ⌃⌘S) shows or hides the sidebar, ⌘, opens Settings.
pub fn on_key(s: &mut Ui, ev: &rune::KeyEvent, tx: &mut Tx) -> bool {
    if ev.key == rune::Key::Escape && s.lightbox.is_some() {
        tx.unclipped_flights();
        s.lightbox = None;
        return true;
    }
    if ev.key == rune::Key::Escape && s.doc_composer.is_some() {
        s.cancel_doc_comment();
        return true;
    }
    if ev.key == rune::Key::Escape && s.doc_selection.is_some() {
        s.doc_selection = None;
        tx.clear_text_selection();
        return true;
    }
    if ev.key == rune::Key::Escape && s.artifact_stage.is_some() {
        s.close_artifact_stage();
        return true;
    }
    if rune_kit::shell::is_sidebar_toggle(ev) {
        s.sidebar.toggle();
        return true;
    }
    if ev.is_command(',') && !ev.mods.shift && !ev.mods.alt && !ev.mods.ctrl {
        s.open_settings();
        return true;
    }
    false
}

#[cfg(test)]
mod overflow_tests;
