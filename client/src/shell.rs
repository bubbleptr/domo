//! The window's frame: an inset split view whose sidebar picks Chat, Tasks or Agents, with each page's title and
//! actions in the toolbar inside the panel; Settings, at the sidebar's foot or ⌘,, opens as a dialog over the page.

use rune::{Cx, El, ScrollSpec, Tx, col, el, icon, row, text};
use rune_kit::Loader;
use rune_kit::shell::{Sidebar, SidebarRow, SidebarToggle, SplitView, Toolbar};
use rune_kit::{
    Button, ButtonVariant, Combobox, ComboboxOption, ControlSize, Field, IconButton, IconButtonVariant, Kit, SegmentedControl, Select,
    SelectAppearance, ShortcutRecorder, Switch, TextInput, Toast,
};

use crate::design::{self, Theme, ThemePreset, Tone, icons, layout, space};
use crate::prefs::SendKey;
use crate::protocol::{
    ApprovalKind, CODEX_EFFORTS, CoderRuntime, CodexAuth, CodexState, DecisionCard, DecisionEvidence, DecisionOutcome, FeedItem, KeyStatus,
    RepoDelivery, ScheduleKind, ScheduleView, TaskPulse, TaskStatus, TaskView,
};
use crate::settings::{Category, CodexCheck, FieldRef, Load, MAX_TEAMMATES, ROLES, Surface, TeammateDraft};
use crate::ui::{self, Conn, Page, TasksView, Ui};

pub fn view(s: &Ui, cx: &mut Cx<Ui>) -> El {
    let t = Theme::for_preset(cx.system_dark(), s.theme);
    let k = &t.kit;
    let scale = cx.env().scale;
    let mut layer = Vec::new();
    let (title, main, trailing) = if s.gallery {
        ("Design System", design::gallery(&t), None)
    } else {
        match s.page {
            Page::Chat => ("Chat", ui::chat(s, &t, scale, cx), None),
            Page::Inbox => {
                let page = col().w_full().h_full()
                    .child(inbox(s, &t, scale).shrink().min_h(0.0))
                    .children(ui::error_line(s, &t));
                ("Inbox", page, None)
            }
            Page::Tasks => {
                // Four columns until the page is too narrow for them; the first frame, unmeasured, assumes they fit.
                let fits = cx.layout_with("tasks-scroll", |r| r[2] >= board_min_w()).unwrap_or(true);
                let board = fits && s.tasks_view == TasksView::Board;
                let page = col().w_full().h_full()
                    .child(tasks(s, &t, board).shrink().min_h(0.0))
                    .children(ui::error_line(s, &t));
                ("Tasks", page, fits.then(|| tasks_view_picker(s, k)))
            }
            Page::Schedules => {
                let page = col().w_full().h_full()
                    .child(schedules(s, &t).shrink().min_h(0.0))
                    .children(ui::error_line(s, &t));
                ("Schedules", page, None)
            }
            Page::Agents => ("Agents", agents(s, &t, &mut layer), Some(save_button(s, k, "agents-save"))),
        }
    };
    let mut toolbar = Toolbar::new().title(title);
    if let Some(t) = trailing {
        toolbar = toolbar.trailing(t);
    }
    let split = SplitView::new(main)
        .sidebar(&s.sidebar, |s: &mut Ui| &mut s.sidebar, sidebar(s, k))
        .toolbar(toolbar)
        .titlebar_inset(cx.titlebar_inset())
        .frame_inset(space::SM)
        .toolbar_in_panel()
        .sidebar_padding(18.0, 10.0)
        .sidebar_toggle(SidebarToggle::new().size(ControlSize::Large).past_lights(16.0).edge(18.0).gap(4.0).in_header())
        .reduced_motion(cx.is_reduced_motion())
        .build(k);
    if s.conn == Conn::Down {
        layer.push(domod_down(s, &t));
    }
    if let Some(at) = s.settings_open {
        settings_dialog(s, &t, at, &mut layer);
    }
    rune_kit::root(split, layer)
}

/// While domod can't be reached: a toast that stays until it can, top right under the toolbar (the composer holds the
/// bottom), with a restart when the app runs domod itself.
fn domod_down(s: &Ui, t: &Theme) -> El {
    let k = &t.kit;
    let mut toast = Toast::new("domod-down", "domod is not running")
        .description(format!("Reconnecting to {}", s.sock))
        .lead(icon(&icons::ALERT, 16.0).color(t.tone(Tone::Danger).icon));
    if s.daemon.as_ref().is_some_and(|d| d.managed.is_some()) {
        toast = toast.action(k, "Restart domod", true, |s: &mut Ui, _| {
            s.restart_domod();
        });
    }
    col().key("toast-region").role("region").label("Notifications").pin(None, Some(64.0), Some(space::XXL), None).child(toast.build(k))
}

fn dead_alerts(s: &Ui) -> Vec<&TaskView> {
    s.model.tasks.iter().filter(|t| t.status == TaskStatus::Dead && !s.dismissed.contains(&t.id)).collect()
}

fn sidebar(s: &Ui, k: &Kit) -> El {
    let inbox_count = s.model.open_decisions().len() + dead_alerts(s).len();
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
    Sidebar::new()
        .label("Pages")
        .inset(0.0)
        .header_padding(0.0, space::SM)
        .row_gap(space::XXS)
        .child(page_row("Chat", &icons::CHAT, Page::Chat, "page-chat", None, |s| s.page = Page::Chat))
        .child(page_row("Inbox", &icons::INBOX, Page::Inbox, "page-inbox", (inbox_count > 0).then(|| inbox_count.to_string()), |s| s.page = Page::Inbox))
        .child(page_row("Tasks", &icons::TASKS, Page::Tasks, "page-tasks", (open_tasks > 0).then(|| open_tasks.to_string()), |s| s.page = Page::Tasks))
        .child(page_row("Schedules", &icons::CLOCK, Page::Schedules, "page-schedules", (schedule_count > 0).then(|| schedule_count.to_string()), |s| s.page = Page::Schedules))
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
        .build(k)
}

fn is_open(status: TaskStatus) -> bool {
    matches!(
        status,
        TaskStatus::Queued | TaskStatus::Active | TaskStatus::Verifying | TaskStatus::AwaitingUser | TaskStatus::ReadyToMerge | TaskStatus::InReview
    )
}

// Inbox

enum InboxEntry<'a> {
    Decision(&'a FeedItem, Box<DecisionCard>),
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
        .chain(dead_alerts(s).into_iter().map(InboxEntry::Dead))
        .collect();
    fn sort_key<'a>(e: &InboxEntry<'a>) -> (f64, u8, u64, &'a str) {
        match e {
            InboxEntry::Decision(item, _) => (item.at, 1, item.seq, ""),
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
                    text("Approvals, questions, receipts, and alerts will land here.")
                        .key("inbox-empty")
                        .font(t.editorial_italic())
                        .color(c.text_muted),
                )
        } else {
            text("All caught up. Approvals, questions, receipts, and alerts will land here.")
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

fn dead_alert_card(tv: &TaskView, t: &Theme, now: f64) -> El {
    let k = &t.kit;
    let c = &k.c;
    let mut sub_parts = vec![tv.repo.clone()];
    if let Some(b) = &tv.branch {
        sub_parts.push(b.clone());
    }
    if tv.updated_at > 0.0 {
        sub_parts.push(ago(now, tv.updated_at));
    }
    let branch_note = tv.branch.as_deref().map_or_else(|| "Its branch is kept.".into(), |b| format!("Its branch {b} is kept."));
    let mut body = vec![text(format!("Failed three times in a row and stopped. {branch_note}")).font(k.ty.body).color(c.text_base).wrap()];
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
            Button::new("Show in Tasks")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut Ui| {
                    s.page = Page::Tasks;
                    s.unfolded.insert(format!("expand:{id_show}"));
                })
                .build(k)
                .key(format!("inbox-task:{}", tv.id)),
        )
        .child(el().grow(1.0))
        .child(
            Button::new("Dismiss")
                .variant(ButtonVariant::Neutral)
                .on_press(move |s: &mut Ui| s.dismiss_task(&id_dismiss))
                .build(k)
                .key(format!("inbox-dismiss:{}", tv.id)),
        );
    design::wide_ticket_card(Tone::Danger, "Failed", &tv.title, &sub_parts.join(" · "), t, body, footer).key(format!("inbox-dead:{}", tv.id))
}

// Tasks

/// Which agent inbox (`alice`, `verifier`, …) is actively running this task right now, if any.
fn running_on(tv: &TaskView) -> Option<&str> {
    if let Some(p) = &tv.pulse
        && let Some(on) = p.running_on.as_deref()
    {
        return Some(on);
    }
    if tv.pulse.as_ref().is_some_and(|p| p.run_started_at.is_some()) {
        if tv.status == TaskStatus::Verifying {
            return Some("verifier");
        }
        return tv.worker.as_deref();
    }
    None
}

/// Which agent inbox holds a ready queued turn for this task (when not currently running).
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
    matches!(tv.status, TaskStatus::Active | TaskStatus::Verifying) && tv.pulse.as_ref().is_some_and(|p| p.stalled)
}

fn is_retrying(tv: &TaskView) -> bool {
    matches!(tv.status, TaskStatus::Active | TaskStatus::Verifying) && tv.pulse.as_ref().is_some_and(|p| p.retrying)
}

fn status_badge_for(tv: &TaskView, t: &Theme) -> El {
    if is_stalled(tv) {
        return design::status_pill("needs follow-up", Tone::Attention, true, t);
    }
    if is_retrying(tv) {
        return design::status_pill("retrying", Tone::Attention, true, t);
    }
    if tv.status == TaskStatus::Active && running_on(tv).is_none() && queued_on(tv).is_some() {
        return status_badge(TaskStatus::Queued, t);
    }
    status_badge(tv.status, t)
}

fn status_badge(status: TaskStatus, t: &Theme) -> El {
    let (label, tone, dot) = match status {
        TaskStatus::Queued => ("queued", Tone::Muted, true),
        TaskStatus::Active => ("running", Tone::Active, true),
        TaskStatus::Verifying => ("verifying", Tone::Active, true),
        TaskStatus::AwaitingUser => ("needs approval", Tone::Attention, true),
        TaskStatus::ReadyToMerge => ("ready to merge", Tone::Pass, true),
        TaskStatus::InReview => ("in review", Tone::Active, true),
        TaskStatus::Merged => ("merged", Tone::Muted, false),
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

/// "1 run · 2 commits".
fn counts(p: &TaskPulse) -> String {
    let plural = |n: u64, one: &str| if n == 1 { format!("1 {one}") } else { format!("{n} {one}s") };
    let mut parts = vec![plural(p.runs, "run")];
    if let Some(c) = p.commits {
        parts.push(plural(c, "commit"));
    }
    parts.join(" · ")
}

/// What an open task is doing: the step in flight and since when, its counts, and its last failure.
fn pulse(t: &TaskView, p: &TaskPulse, theme: &Theme, now: f64) -> El {
    let k = &theme.kit;
    let c = &k.c;
    // Between runs the badge says enough; only the counts are added.
    let mut line = row().w_full().gap(space::SM).center_y();
    if let Some(at) = p.run_started_at {
        let step = p.doing.clone().unwrap_or_else(|| if t.status == TaskStatus::Verifying { "Verifying".into() } else { "Thinking".into() });
        line = line.child(text(format!("{step}… · started {}", ago(now, at))).font(k.ty.small).color(c.text_base).truncate().grow(1.0).shrink());
    }
    let mut block = col().key(format!("pulse:{}", t.id)).w_full().gap(space::XXS).child(line.child(text(counts(p)).font(theme.mono_small()).color(c.text_muted)));
    if let Some(e) = &p.last_error {
        block = block.child(text(format!("Last run failed: {e}")).font(k.ty.small).color(theme.tone(Tone::Danger).fg).wrap());
    }
    block
}

pub(crate) fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

fn tasks(s: &Ui, t: &Theme, board: bool) -> El {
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
                .child(icon(&design::illustrations::ARCHIVAL_LEDGER, 116.0).color(c.text_base))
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
            .child(col().w_full().px(space::XL).py(space::XL).items_center().child(tasks_board(s, t, now).max_w(layout::BOARD_MAX_W)));
    }
    // Open tasks first, newest first within each group.
    let mut order: Vec<&TaskView> = s.model.tasks.iter().collect();
    order.sort_by(|a, b| is_open(b.status).cmp(&is_open(a.status)).then(b.updated_at.total_cmp(&a.updated_at)));
    for task in order {
        list = list.child(task_card(s, task, t, now));
    }
    col().key("tasks-scroll").w_full().h_full().scroll(ScrollSpec { stick_bottom: false }).child(
        col().w_full().px(space::XXL).py(space::XL).items_center().child(list),
    )
}

fn task_control_actions(tv: &TaskView, allow_continue: bool, k: &Kit) -> Vec<El> {
    let stalled = is_stalled(tv);
    // Discard stops a run in flight too; the branch stays, uncommitted work in the worktree goes.
    let running = tv.pulse.as_ref().is_some_and(|p| p.run_started_at.is_some())
        || (matches!(tv.status, TaskStatus::Active | TaskStatus::Verifying) && !stalled);
    let stop_id = tv.id.clone();
    let mut actions = vec![
        Button::new(if running { "Stop" } else { "Discard" })
            .variant(ButtonVariant::Danger)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut Ui| s.discard_task(&stop_id))
            .build(k)
            .key(format!("stop:{}", tv.id)),
    ];
    if stalled && allow_continue {
        let cont_id = tv.id.clone();
        actions.push(
            Button::new("Continue")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut Ui| s.continue_task(&cont_id))
                .build(k)
                .key(format!("continue:{}", tv.id)),
        );
    }
    actions
}

fn task_card(s: &Ui, tv: &TaskView, t: &Theme, now: f64) -> El {
    let k = &t.kit;
    let c = &k.c;
    let mut sub = vec![tv.repo.clone()];
    if let Some(b) = &tv.branch {
        sub.push(b.clone());
    }
    if let Some(w) = &tv.worker {
        sub.push(w.clone());
    }
    if tv.updated_at > 0.0 {
        sub.push(ago(now, tv.updated_at));
    }
    let admit = match tv.status {
        TaskStatus::AwaitingUser | TaskStatus::Active | TaskStatus::Verifying => {
            open_decision(s, &tv.id).and_then(|(_, d)| match d.evidence {
                DecisionEvidence::Call { call_kind: ApprovalKind::Admit, args, .. } => Some(args),
                _ => None,
            })
        }
        _ => None,
    };
    let badge = if admit.is_some() {
        design::status_pill(REVIEW_EXTERNAL_INPUT, Tone::Attention, true, t)
    } else {
        status_badge_for(tv, t)
    };
    let mut card = design::surface_card(t)
        .gap(space::SM)
        .py(space::MD)
        .child(
            row()
                .w_full()
                .gap(space::SM)
                .center_y()
                .child(text(tv.title.clone()).font(k.ty.ui_medium).color(c.text_base).truncate().grow(1.0).shrink())
                .child(badge),
        )
        .child(text(sub.join(" · ")).font(t.mono_small()).color(c.text_muted).truncate());
    if let Some(p) = tv.pulse.as_ref().filter(|_| is_open(tv.status)) {
        card = card.child(pulse(tv, p, t, now));
    }
    if let Some(args) = admit {
        card = card.child(ui::admit_evidence(&args, t));
    }
    let mut actions: Vec<El> = Vec::new();
    if let Some(r) = tv.receipt() {
        // A task back at work still holds the receipt from before; domod clears it once the new commit goes to the verifier.
        let stale = matches!(tv.status, TaskStatus::Active | TaskStatus::AwaitingUser);
        card = card.child(ui::receipt_body(s, &tv.id, &r, stale, t));
        // The receipt decision card in the stream, while it still waits on a decision; once decided it is a single
        // line there and this card already holds the receipt.
        if let Some(seq) = open_receipt_in_feed(s, &tv.id) {
            actions.push(
                Button::new("Show receipt")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press_tx(move |s: &mut Ui, tx: &mut Tx| {
                        s.page = Page::Chat;
                        s.reveal(seq);
                        tx.scroll_into_view(format!("item:{seq}"));
                    })
                    .build(k)
                    .key(format!("receipt:{}", tv.id)),
            );
        }
    }
    if let Some(url) = tv.pr_url.clone() {
        actions.push(
            Button::new("View PR")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press_tx(move |s: &mut Ui, tx: &mut Tx| s.follow_link(&url, tx))
                .build(k)
                .key(format!("pr:{}", tv.id)),
        );
    }
    if is_open(tv.status) {
        actions.extend(task_control_actions(tv, open_decision(s, &tv.id).is_none(), k));
    }
    if !actions.is_empty() {
        card = card.child(row().w_full().gap(space::SM).justify_end().children(actions));
    }
    card.key(format!("task:{}", tv.id))
}

// Tasks: the board

/// The lifecycle stage of a task.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Lane {
    Queued,
    InProgress,
    Review,
    Done,
}

fn lane(tv: &TaskView) -> Lane {
    match tv.status {
        TaskStatus::Queued => Lane::Queued,
        TaskStatus::Active | TaskStatus::Verifying | TaskStatus::AwaitingUser => Lane::InProgress,
        TaskStatus::ReadyToMerge | TaskStatus::InReview => Lane::Review,
        TaskStatus::Merged | TaskStatus::Closed | TaskStatus::Dead | TaskStatus::Other => Lane::Done,
    }
}

/// Done shows this many of its newest until asked for all.
const DONE_SHOWN: usize = 10;

/// Four columns of the page's padding apart, each at least [`layout::COLUMN_MIN_W`].
fn board_min_w() -> f32 {
    4.0 * layout::COLUMN_MIN_W + 3.0 * space::MD + 2.0 * space::XL
}

fn tasks_view_picker(s: &Ui, k: &Kit) -> El {
    SegmentedControl::new(&["Board", "List"], Some(usize::from(s.tasks_view == TasksView::List)))
        .label("View")
        .fit()
        .on_pick(|s: &mut Ui, i: usize, _: &mut Tx| s.set_tasks_view(if i == 1 { TasksView::List } else { TasksView::Board }))
        .build(k)
        .key("tasks-view")
}

fn tasks_board(s: &Ui, t: &Theme, now: f64) -> El {
    let k = &t.kit;
    let mut columns = row().key("tasks-board").w_full().gap(space::MD);
    for (which, key, title) in [
        (Lane::Queued, "queued", "Queued"),
        (Lane::InProgress, "in-progress", "In progress"),
        (Lane::Review, "review", "Review"),
        (Lane::Done, "done", "Done"),
    ] {
        let mut mine: Vec<&TaskView> = s.model.tasks.iter().filter(|tv| lane(tv) == which).collect();
        mine.sort_by(|a, b| b.updated_at.total_cmp(&a.updated_at));
        let count = mine.len();
        let shown = if which == Lane::Done && !s.done_all { DONE_SHOWN } else { count };
        let mut cards: Vec<El> = mine.iter().take(shown).map(|tv| board_card(s, tv, t, now)).collect();
        if shown < count {
            cards.push(
                Button::new(format!("Show all {count}"))
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut Ui| s.done_all = true)
                    .build(k)
                    .key("done-all"),
            );
        }
        columns = columns.child(design::board_column(key, title, count, t, cards));
    }
    columns
}

/// The task's decision still waiting, with its seq.
fn open_decision(s: &Ui, task_id: &str) -> Option<(u64, DecisionCard)> {
    s.model.open_decisions().into_iter().rev().find_map(|f| {
        let d = f.decision()?;
        (d.task_id.as_deref() == Some(task_id)).then_some((f.seq, d))
    })
}

fn open_receipt_in_feed(s: &Ui, task_id: &str) -> Option<u64> {
    s.model
        .open_decisions()
        .into_iter()
        .rev()
        .find(|f| f.decision().is_some_and(|d| matches!(d.evidence, DecisionEvidence::Receipt { .. }) && d.task_id.as_deref() == Some(task_id)))
        .map(|f| f.seq)
        .filter(|seq| s.model.feed.binary_search_by_key(seq, |f| f.seq).is_ok())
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

/// What a folded card says under its title: what it is doing, what it asks, how it ended.
fn board_summary(s: &Ui, tv: &TaskView) -> Option<String> {
    let p = tv.pulse.as_ref();
    if let Some(doing) = p.filter(|p| p.run_started_at.is_some()).and_then(|p| p.doing.as_ref()) {
        return Some(format!("{doing}…"));
    }
    if let Some((_, d)) = open_decision(s, &tv.id)
        && !matches!(d.evidence, DecisionEvidence::Receipt { .. })
        && let Some(body) = s.model.open_decisions().into_iter().rev().find(|f| f.decision().is_some_and(|x| x.id == d.id)).map(|f| f.body.clone())
    {
        return body.lines().find(|l| !l.trim().is_empty()).map(str::to_owned);
    }
    if let Some(r) = tv.receipt() {
        return Some(ui::checks_line(&r));
    }
    if let Some(err) = p.and_then(|p| p.last_error.as_ref()) {
        return Some(format!("Last run failed: {err}"));
    }
    if is_stalled(tv) {
        return Some(if tv.status == TaskStatus::Verifying {
            "Verification paused without a receipt".into()
        } else {
            "Paused without submitting for review".into()
        });
    }
    None
}

const REVIEW_EXTERNAL_INPUT: &str = "Review external input";

/// The card's foot: how it stands, and since when, then its runs and commits.
fn board_status(tv: &TaskView, open_dec: Option<&DecisionCard>, t: &Theme, now: f64) -> El {
    let k = &t.kit;
    let c = &k.c;
    let started = tv.pulse.as_ref().and_then(|p| p.run_started_at);
    let blocking = open_dec.filter(|d| !matches!(d.evidence, DecisionEvidence::Receipt { .. }));
    let waiting = blocking.is_some();
    let (label, tone) = match tv.status {
        TaskStatus::Queued => ("Queued".into(), Tone::Muted),
        TaskStatus::Active | TaskStatus::Verifying | TaskStatus::AwaitingUser => {
            if let Some(d) = blocking {
                match d.evidence {
                    DecisionEvidence::Call { call_kind: ApprovalKind::Admit, .. } => (REVIEW_EXTERNAL_INPUT.into(), Tone::Attention),
                    DecisionEvidence::Call { .. } => ("Needs approval".into(), Tone::Attention),
                    _ => ("Waiting on reply".into(), Tone::Active),
                }
            } else if tv.status == TaskStatus::AwaitingUser {
                ("Needs approval".into(), Tone::Attention)
            } else if started.is_some() {
                let what = if tv.status == TaskStatus::Verifying { "Verifying" } else { "Running" };
                (format!("{what} · {}", elapsed(now, started.unwrap_or(now))), Tone::Active)
            } else if is_retrying(tv) {
                ("Retrying".into(), Tone::Attention)
            } else if is_stalled(tv) {
                ("Needs follow-up".into(), Tone::Attention)
            } else if tv.status == TaskStatus::Active && running_on(tv).is_none() && queued_on(tv).is_some() {
                ("Queued".into(), Tone::Muted)
            } else if tv.status == TaskStatus::Verifying {
                ("Verifying".into(), Tone::Active)
            } else {
                ("Between runs".into(), Tone::Active)
            }
        }
        TaskStatus::ReadyToMerge => ("Ready to merge".into(), Tone::Pass),
        TaskStatus::InReview => ("In review".into(), Tone::Active),
        TaskStatus::Merged => ("Merged".into(), Tone::Pass),
        TaskStatus::Closed => ("Closed".into(), Tone::Muted),
        TaskStatus::Dead => ("Failed".into(), Tone::Danger),
        TaskStatus::Other => ("Unknown".into(), Tone::Muted),
    };
    let sc = t.tone(tone);
    let mark = if !waiting && started.is_some() && matches!(tv.status, TaskStatus::Active | TaskStatus::Verifying) {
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
    if tv.updated_at > 0.0 && !is_open(tv.status) {
        foot = foot.child(text(ago(now, tv.updated_at)).font(k.ty.small).color(c.text_muted));
    }
    foot
}

/// A board card: folded, its title, a two-line summary and its status; opened, the whole summary, the receipt and
/// what you can do about it. Keyed `task:<id>`, its title row `expand:<id>`.
fn board_card(s: &Ui, tv: &TaskView, t: &Theme, now: f64) -> El {
    let k = &t.kit;
    let c = &k.c;
    let key = format!("expand:{}", tv.id);
    let open = s.unfolded.contains(&key);
    let decision = open_decision(s, &tv.id);
    let open_dec = is_open(tv.status).then_some(decision.as_ref().map(|(_, d)| d)).flatten();
    let head = row()
        .w_full()
        .gap(space::SM)
        .center_y()
        .child(text(tv.title.clone()).font(k.ty.ui_medium).color(c.text_base).truncate().grow(1.0).shrink());
    let head = ui::folding(s, head, key, tv.title.clone(), t);
    let mut card = design::surface_card(t).px(space::MD).py(space::MD).gap(space::SM).child(head);
    let receipt = tv.receipt();
    let summary = board_summary(s, tv);
    // Opened, a receipt says it all itself.
    if let Some(line) = summary.clone().filter(|_| !(open && receipt.is_some())) {
        let line = text(line).font(k.ty.small).color(c.text_muted);
        card = card.child(if open { line.wrap() } else { line.max_lines(2) });
    }
    if !open {
        return card.child(board_status(tv, open_dec, t, now)).key(format!("task:{}", tv.id));
    }

    let mut sub = vec![tv.repo.clone()];
    sub.extend(tv.branch.clone());
    sub.extend(tv.worker.clone());
    card = card.child(text(sub.join(" · ")).font(t.mono_small()).color(c.text_faint).truncate());
    if let Some(p) = &tv.pulse {
        card = card.child(text(counts(p)).font(t.mono_small()).color(c.text_muted).truncate());
    }
    if let Some(e) = tv.pulse.as_ref().and_then(|p| p.last_error.as_ref()).filter(|_| tv.status != TaskStatus::Dead)
        && !summary.as_deref().is_some_and(|l| l.contains(e.as_str()))
    {
        card = card.child(text(format!("Last run failed: {e}")).font(k.ty.small).color(t.tone(Tone::Danger).fg).wrap());
    }
    if let Some(r) = &receipt {
        let stale = matches!(tv.status, TaskStatus::Active | TaskStatus::AwaitingUser);
        card = card.child(ui::receipt_body(s, &tv.id, r, stale, t));
    }
    // What Allow lets through, in full, as the card in Chat shows it.
    if let Some((_, DecisionCard { evidence: DecisionEvidence::Call { call_kind, tool, args }, .. })) = &decision {
        card = card.child(ui::call_evidence(*call_kind, tool, args, t));
    }
    card = card.child(board_status(tv, open_dec, t, now));

    let mut actions: Vec<El> = Vec::new();
    // Its screenshots and artifacts are on the card in Chat, while that card still waits on a decision.
    if let Some(seq) = open_receipt_in_feed(s, &tv.id) {
        actions.push(
            Button::new("Show receipt")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press_tx(move |s: &mut Ui, tx: &mut Tx| {
                    s.page = Page::Chat;
                    s.reveal(seq);
                    tx.scroll_into_view(format!("item:{seq}"));
                })
                .build(k)
                .key(format!("receipt:{}", tv.id)),
        );
    }
    if let Some((seq, d)) = &decision {
        actions.extend(decision_actions(s, *seq, d, &tv.id, k));
    }
    if let Some(url) = tv.pr_url.clone() {
        actions.push(
            Button::new("View PR")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press_tx(move |s: &mut Ui, tx: &mut Tx| s.follow_link(&url, tx))
                .build(k)
                .key(format!("pr:{}", tv.id)),
        );
    }
    // A decision on the card is the way forward; Stop, Discard, and Continue are for the rest.
    if is_open(tv.status) && decision.is_none() {
        actions.extend(task_control_actions(tv, true, k));
    }
    if !actions.is_empty() {
        card = card.child(row().w_full().flex_wrap().gap(space::SM).justify_end().children(actions));
    }
    card.key(format!("task:{}", tv.id))
}

/// The open decision's own answers, labelled as it labels them. A reply needs words, so it opens on the card in Chat.
fn decision_actions(s: &Ui, seq: u64, d: &DecisionCard, task_id: &str, k: &Kit) -> Vec<El> {
    let mut out = Vec::new();
    let three_way = d.offers.approve.is_some() && d.offers.deny.is_some() && d.offers.reply.is_some();
    if let Some(deny) = &d.offers.deny {
        let id = d.id.clone();
        out.push(
            s.decision_button(&id, DecisionOutcome::Deny, &deny.label)
                .variant(if three_way { ButtonVariant::GhostMuted } else { ButtonVariant::Neutral })
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut Ui| s.decide(seq, &id, DecisionOutcome::Deny, None))
                .build(k)
                .key(format!("task-deny:{task_id}")),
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
                    s.page = Page::Chat;
                    s.reveal(seq);
                    s.replies.entry(id.clone()).or_insert_with(|| rune::TextEdit::new("")).focused = true;
                    s.reply_open = Some(id.clone());
                    tx.scroll_into_view(format!("item:{seq}"));
                })
                .build(k)
                .key(format!("task-reply:{task_id}")),
        );
    }
    if let Some(approve) = &d.offers.approve {
        let id = d.id.clone();
        out.push(
            s.decision_button(&id, DecisionOutcome::Approve, &approve.label)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut Ui| s.decide(seq, &id, DecisionOutcome::Approve, None))
                .build(k)
                .key(format!("task-approve:{task_id}")),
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
            Button::new(if cancelling { "Cancelling…" } else { "Cancel" })
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .disabled(cancelling)
                .on_press(move |s: &mut Ui| s.cancel_schedule(&cancel_id))
                .build(k)
                .key(format!("cancel-schedule:{}", sc.id)),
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
                .child(icon(&design::illustrations::ARCHIVAL_LEDGER, 116.0).color(c.text_base))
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

fn save_button(s: &Ui, k: &Kit, key: &str) -> El {
    let st = &s.settings;
    let label = if st.saving { "Saving…" } else { "Save" };
    Button::new(label)
        .variant(ButtonVariant::Submit)
        .disabled(st.saving || !st.dirty())
        .on_press(|s: &mut Ui| s.save_settings())
        .build(k)
        .key(key.to_owned())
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
fn input(s: &Ui, k: &Kit, label: &str, f: FieldRef, error_id: &str, width: Option<f32>, placeholder: &str) -> El {
    let e = s.settings.get(f);
    let invalid = !s.settings.errors_for(error_id).is_empty();
    let control = TextInput::new(&e)
        .label(label)
        .placeholder(placeholder)
        .width(width)
        .invalid(invalid)
        .on_edit(rune::edit_access(move |s: &mut Ui| s.settings.field(f)))
        .build(k);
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
    k: &Kit,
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
    let control = Select::new(key.clone(), options)
        .appearance(SelectAppearance::Field)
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
        .build(k, layer);
    let mut field = Field::new().label(label).control(control).build(k);
    if let Some(errors) = field_errors(s, k, error_id) {
        field = field.child(errors);
    }
    field.key(error_id.to_owned()).w(width)
}

/// A role's model: a searchable list (openrouter alone has hundreds of ids, many sharing a long prefix) in a popover
/// wide enough to show whole ids, behind a trigger the size of the other fields.
fn model_picker(s: &Ui, k: &Kit, layer: &mut Vec<El>, i: usize, models: &[String], current: &str) -> El {
    let error_id = format!("role:{i}:model");
    let state = &s.model_pickers[i];
    let options: Vec<ComboboxOption> = models.iter().map(|m| ComboboxOption::new(m.clone(), m.clone())).collect();
    let trigger = Select::new::<&str>(format!("model-{i}-value"), &[])
        .appearance(SelectAppearance::Field)
        .width(220.0)
        .label("Model")
        .placeholder("Choose…")
        .current((!current.is_empty()).then_some(current))
        .open(state.is_open())
        .invalid(!s.settings.errors_for(&error_id).is_empty())
        .trigger(k)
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

const ROLE_TEXT: [(&str, &str); 4] = [
    ("Domo", "Talks with you and plans the work."),
    ("Teammates", "Named kitchen agents, each running one task at a time on its own harness."),
    ("Verifier", "Runs the checks and issues receipts."),
    ("Classifier", "Judges the teammates' shell commands and lets the safe ones run. Without it, each one asks you first."),
];

/// A role's card: what it does, and once settings load, its provider and model.
fn role(s: &Ui, t: &Theme, layer: &mut Vec<El>, i: usize) -> El {
    let k = &t.kit;
    let st = &s.settings;
    let r = st.draft.as_ref().and_then(|d| d.roles.get(i));
    let (name, desc) = ROLE_TEXT[i];
    let mut head = row().w_full().gap(space::MD).center_y().child(design::section_head(name, desc, t));
    if ROLES[i] == "classifier"
        && let Some(r) = r
    {
        head = head.child(
            Switch::new(r.enabled)
                .label("Use a classifier")
                .hide_label()
                .on_toggle(move |s: &mut Ui| s.toggle_role(i))
                .build(k)
                .key("classifier-switch"),
        );
    }
    let block = design::surface_card(t).key(format!("role:{}", ROLES[i])).child(head);
    let Some(r) = r.filter(|r| r.enabled) else { return block };
    let providers: Vec<String> = st.providers.iter().map(|p| p.id.clone()).collect();
    let models: Vec<String> = st.provider(&r.provider).map(|p| p.models.clone()).unwrap_or_default();
    block.child(
        row()
            .w_full()
            .gap(space::MD)
            .flex_wrap()
            .items_start()
            .child(select(s, k, layer, format!("provider-{i}"), "Provider", 140.0, &providers, &r.provider, &format!("role:{i}:provider"), move |s, v| {
                s.settings.choose_provider(i, v)
            }))
            .child(model_picker(s, k, layer, i, &models, &r.model_id)),
    )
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

/// Searchable Pi model selector for an individual teammate.
fn teammate_model_picker(s: &Ui, k: &Kit, layer: &mut Vec<El>, tm: &TeammateDraft, models: &[String]) -> El {
    let id = tm.id;
    let error_id = format!("teammate:{id}:model");
    let state = &tm.model_picker;
    let options: Vec<ComboboxOption> = models.iter().map(|m| ComboboxOption::new(m.clone(), m.clone())).collect();
    let trigger = Select::new::<&str>(format!("teammate-model-{id}-value"), &[])
        .appearance(SelectAppearance::Field)
        .width(220.0)
        .label("Model")
        .placeholder("Choose…")
        .current((!tm.model_id.is_empty()).then_some(tm.model_id.as_str()))
        .open(state.is_open())
        .invalid(!s.settings.errors_for(&error_id).is_empty())
        .trigger(k)
        .key(format!("teammate-model-{id}-trigger"));
    let control = Combobox::new(format!("teammate-model-{id}"), state, &options, move |s: &mut Ui| {
        if let Some(t) = s.settings.draft.as_mut().and_then(|d| d.teammates.iter_mut().find(|t| t.id == id)) {
            &mut t.model_picker
        } else {
            &mut s.scratch_model_picker
        }
    })
    .label("Model")
    .current((!tm.model_id.is_empty()).then_some(tm.model_id.as_str()))
    .search_placeholder("Search models")
    .width(320.0)
    .max_height(300.0)
    .trigger(trigger)
    .on_choose(move |s: &mut Ui, v: &str, _: &mut Tx| {
        if let Some(t) = s.settings.draft.as_mut().and_then(|d| d.teammates.iter_mut().find(|t| t.id == id)) {
            t.model_id = v.to_owned();
        }
    })
    .build(k, layer);
    let mut field = Field::new().label("Model").control(control).build(k);
    if let Some(errors) = field_errors(s, k, &error_id) {
        field = field.child(errors);
    }
    field.key(error_id).w(220.0)
}

/// Shared Codex login/CLI status and optional API key row shown whenever at least one teammate uses Codex.
fn codex_shared(s: &Ui, t: &Theme) -> El {
    let k = &t.kit;
    let c = &k.c;
    let st = &s.settings;
    let Some(d) = st.draft.as_ref() else {
        return col().key("codex-shared");
    };
    let auth = SegmentedControl::new(&["ChatGPT login", "API key"], Some(usize::from(d.codex.auth == CodexAuth::ApiKey)))
        .label("Sign in with")
        .fit()
        .on_pick(|s: &mut Ui, i: usize, _: &mut Tx| {
            if let Some(d) = s.settings.draft.as_mut() {
                d.codex.auth = if i == 1 { CodexAuth::ApiKey } else { CodexAuth::ChatGpt };
            }
        })
        .build(k)
        .key("codex-auth");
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
                .child(Button::new("Open Vault").control_size(ControlSize::Small).variant(ButtonVariant::Outline).on_press(|s: &mut Ui| s.open_settings_at(Category::Vault)).build(k).key("codex-open-vault")),
        );
    }
    block.children(["codex.model", "codex.effort"].into_iter().filter_map(|f| field_errors(s, k, f)))
}

fn repo(s: &Ui, t: &Theme, index: usize) -> El {
    let k = &t.kit;
    let c = &k.c;
    let r = &s.settings.draft.as_ref().expect("drawn with a draft").repos[index];
    let id = r.id;
    let delivery_picker = SegmentedControl::new(&["Local", "GitHub PR"], Some(usize::from(r.delivery == RepoDelivery::Pr)))
        .label("Delivery")
        .fit()
        .on_pick(move |s: &mut Ui, i: usize, _: &mut Tx| {
            if let Some(repo) = s.settings.draft.as_mut().and_then(|d| d.repos.iter_mut().find(|x| x.id == id)) {
                repo.delivery = if i == 1 { RepoDelivery::Pr } else { RepoDelivery::Local };
            }
        })
        .build(k)
        .key(format!("repo-delivery:{id}"));
    let mut block = design::surface_card(t)
        .key(format!("repo:{id}"))
        .child(
            row()
                .w_full()
                .gap(space::MD)
                .flex_wrap()
                .items_start()
                .child(input(s, k, "Name", FieldRef::RepoName(id), &format!("repo:{id}:name"), Some(140.0), "app"))
                .child(input(s, k, "Base branch", FieldRef::RepoBase(id), &format!("repo:{id}:base"), Some(140.0), "main"))
                .child(segmented_field(s, k, "Delivery", 176.0, delivery_picker, &format!("repo:{id}:delivery"))),
        )
        .child(input(s, k, "Path", FieldRef::RepoPath(id), &format!("repo:{id}:path"), None, "/Users/you/code/app"));
    block = block.child(text("Checks").font(k.ty.small_medium).color(c.text_muted));
    if r.checks.is_empty() {
        block = block.child(text("No checks: the verifier picks one of its own (tests, a build) before it can verify, and may ask you to approve it.").font(k.ty.small).color(c.text_faint).wrap());
    }
    for check in &r.checks {
        let cid = check.id;
        block = block.child(
            row()
                .key(format!("check:{cid}"))
                .w_full()
                .gap(space::SM)
                .items_start()
                .child(input(s, k, "Name", FieldRef::CheckName(id, cid), &format!("check:{cid}:name"), Some(120.0), "tests"))
                .child(input(s, k, "Command", FieldRef::CheckCmd(id, cid), &format!("check:{cid}:cmd"), None, "bun test"))
                .child(input(s, k, "Artifacts", FieldRef::CheckArtifacts(id, cid), &format!("check:{cid}:artifacts"), Some(150.0), "out/shot.png"))
                .child(design::field_aligned(
                    Button::new("Remove")
                        .variant(ButtonVariant::GhostMuted)
                        .on_press(move |s: &mut Ui| s.remove_check(id, cid))
                        .build(k)
                        .key(format!("remove-check:{cid}")),
                )),
        );
    }
    block.child(
        row()
            .w_full()
            .gap(space::SM)
            .child(Button::new("Add check").variant(ButtonVariant::Outline).on_press(move |s: &mut Ui| s.add_check(id)).build(k).key(format!("add-check:{id}")))
            .child(el().grow(1.0))
            .child(Button::new("Remove repo").variant(ButtonVariant::GhostMuted).on_press(move |s: &mut Ui| s.remove_repo(id)).build(k).key(format!("remove-repo:{id}"))),
    )
}

fn scroll_page(key: &str, page: El) -> El {
    col().key(key.to_owned()).w_full().h_full().scroll(ScrollSpec { stick_bottom: false }).child(
        col().w_full().px(space::XXL).pt(space::XL).pb(40.0).items_center().child(page),
    )
}

/// Until domod's settings are in: loading, or why they aren't, with a retry.
fn settings_status(s: &Ui, k: &Kit) -> El {
    let c = &k.c;
    let status = match &s.settings.load {
        Load::Failed(why) => col()
            .gap(12.0)
            .items_center()
            .child(text(format!("Couldn't load settings: {why}")).font(k.ty.body).color(c.text_muted).wrap())
            .child(Button::new("Retry").on_press(|s: &mut Ui| s.load_settings()).build(k).key("settings-retry")),
        _ => col().items_center().child(text("Loading settings…").font(k.ty.body).color(c.text_muted)),
    };
    status.w_full().py(24.0)
}

/// What the last load or write said, errors to look at, and why domod waits in setup; shared by both surfaces of the
/// one draft.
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
                .child(Button::new("Open Vault").control_size(ControlSize::Small).on_press(|s: &mut Ui| s.open_settings_at(Category::Vault)).build(k).key("setup-keys")),
            Surface::Settings(_) => line.child(text(format!("{why}. Add the models' keys in Vault, then save to start domod.")).font(k.ty.small).color(c.text_base).wrap()),
        };
        notes.push(line);
    }
    if st.draft.is_some()
        && let Load::Failed(why) = &st.load
    {
        notes.push(text(format!("Couldn't refresh from domod: {why}")).font(k.ty.small).color(danger).wrap());
    }
    notes.extend(st.attention(here).into_iter().chain(st.banner.iter().cloned()).map(|b| text(b).font(k.ty.small).color(danger).wrap()));
    if let Some(n) = &st.notice {
        let mut line = row().w_full().gap(space::SM).center_y().child(text(n.clone()).font(k.ty.small).color(c.text_base).grow(1.0).shrink().wrap());
        if st.restart_pending && s.daemon.as_ref().is_some_and(|d| d.managed.is_some()) {
            line = line.child(
                Button::new("Restart now").control_size(ControlSize::Small).on_press(|s: &mut Ui| {
                    if s.restart_domod() {
                        s.settings.notice = Some("Restarting domod…".into());
                    }
                })
                .build(k)
                .key("restart-now"),
            );
        }
        notes.push(line);
    }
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
                                    text("Front-desk domo routes requests to named kitchen teammates on their own harnesses; an independent verifier signs every receipt before merge.")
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
        page = page.child(settings_status(s, k));
    }
    let now = now_ms();
    let verifier = role(s, t, layer, 2).child(agent_inbox(s, "verifier", true, false, t, now));
    scroll_page("agents", page.child(role(s, t, layer, 0)).child(teammates_section(s, t, layer, now)).child(verifier))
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

/// One named teammate card: name, optional description, harness/model pickers, and its live inbox strip.
fn teammate_card(s: &Ui, t: &Theme, layer: &mut Vec<El>, tm: &TeammateDraft, can_remove: bool, key_slot: bool, now: f64) -> El {
    let k = &t.kit;
    let c = &k.c;
    let st = &s.settings;
    let id = tm.id;

    let mut top = row()
        .w_full()
        .gap(space::SM)
        .items_start()
        .child(input(s, k, "Name", FieldRef::TeammateName(id), &format!("teammate:{id}:name"), Some(140.0), "alice"))
        .child(input(
            s,
            k,
            "Description",
            FieldRef::TeammateDescription(id),
            &format!("teammate:{id}:description"),
            None,
            "Specialty or routing note (optional)",
        ));
    if can_remove {
        top = top.child(design::field_aligned(
            Button::new("Remove")
                .variant(ButtonVariant::GhostMuted)
                .on_press(move |s: &mut Ui| s.remove_teammate(id))
                .build(k)
                .key(format!("remove-teammate:{id}")),
        ));
    }

    let runtime_picker = SegmentedControl::new(&["Pi", "Codex"], Some(usize::from(tm.runtime == CoderRuntime::Codex)))
        .label("Runtime")
        .fit()
        .on_pick(move |s: &mut Ui, i: usize, _: &mut Tx| {
            s.set_teammate_runtime(id, if i == 1 { CoderRuntime::Codex } else { CoderRuntime::Pi });
        })
        .build(k)
        .key(format!("teammate-runtime:{id}"));
    let mut fields = row()
        .w_full()
        .gap(space::MD)
        .flex_wrap()
        .items_start()
        .child(segmented_field(s, k, "Runtime", 132.0, runtime_picker, &format!("teammate:{id}:runtime")));

    let mut card = col()
        .key(format!("teammate:{id}"))
        .w_full()
        .gap(space::SM)
        .px(space::MD)
        .py(space::MD)
        .radius(k.radius.md)
        .fill(c.bg_base)
        .border(0.5, c.border_base)
        .child(top);

    match tm.runtime {
        CoderRuntime::Pi => {
            let providers: Vec<String> = st.providers.iter().map(|p| p.id.clone()).collect();
            let models: Vec<String> = st.provider(&tm.provider).map(|p| p.models.clone()).unwrap_or_default();
            fields = fields
                .child(select(
                    s,
                    k,
                    layer,
                    format!("teammate-provider-{id}"),
                    "Provider",
                    140.0,
                    &providers,
                    &tm.provider,
                    &format!("teammate:{id}:provider"),
                    move |s, v| s.settings.choose_teammate_provider(id, v),
                ))
                .child(teammate_model_picker(s, k, layer, tm, &models));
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
                k,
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
                k,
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
                .children(["provider", "model"].into_iter().filter_map(|f| field_errors(s, k, &format!("teammate:{id}:{f}"))));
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
            "Named kitchen agents, each running one task at a time on its own harness.",
            t,
        ));
    if let Some(d) = s.settings.draft.as_ref() {
        head = head.child(
            Button::new("Add teammate")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .disabled(d.teammates.len() >= MAX_TEAMMATES)
                .on_press(|s: &mut Ui| s.add_teammate())
                .build(k)
                .key("add-teammate"),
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
        if s.settings.has_codex() {
            block = block.child(codex_shared(s, t));
        }
    }

    let open: Vec<&TaskView> = s.model.tasks.iter().filter(|tv| is_open(tv.status)).collect();
    let mut orphans = std::collections::BTreeSet::new();
    for tv in &open {
        for w in [running_on(tv), queued_on(tv)].into_iter().flatten() {
            if w != "verifier" && !seen_slots.contains(w) {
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
    let mut popovers = Vec::new();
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
    cards = cards.children(category(s, t, at, &mut popovers));
    let body = col()
        .key("settings-body")
        .grow(1.0)
        .min_w(0.0)
        .h_full()
        .scroll(ScrollSpec { stick_bottom: false })
        .child(col().w_full().pl(space::MD).pr(space::XXL).pt(space::XS).pb(space::XXL).child(cards));

    let mut header = row().key("settings-header").w_full().gap(space::SM).pl(space::XL).pr(space::MD).py(space::MD).center_y().child(
        text("Settings").font(k.ty.ui_medium).color(c.text_base).grow(1.0),
    );
    if s.settings.dirty() || s.settings.saving {
        header = header.child(save_button(s, k, "settings-save"));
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
        .radius(k.radius.xl)
        .fill(c.bg_base)
        .border(0.5, c.border_base)
        .child(header)
        .child(row().w_full().grow(1.0).min_h(0.0).child(nav).child(body))
        .token_motion(k.motion.overlay);
    let panel = k.elevate(panel, &k.elevation.overlay).modal(true, |s: &mut Ui| s.close_settings()).modal_click_outside(true);
    layer.push(el().key("settings-scrim").absolute(0.0, 0.0).w_full().h_full().fill(c.scrim).token_motion(k.motion.overlay).a11y_hidden());
    layer.push(el().key("settings-layer").absolute(0.0, 0.0).w_full().h_full().padding(space::XXL).center().child(panel));
    layer.extend(popovers);
}

fn category(s: &Ui, t: &Theme, at: Category, layer: &mut Vec<El>) -> Vec<El> {
    let k = &t.kit;
    // General and domod's status need no domod settings; the rest edit the draft.
    match at {
        Category::General => return vec![summon(s, t), send_key(s, t), theme_card(s, t)],
        Category::Computer if s.settings.draft.is_none() => return vec![settings_status(s, k), domod_status(s, t)],
        _ if s.settings.draft.is_none() => return vec![settings_status(s, k)],
        _ => {}
    }
    match at {
        Category::General => unreachable!("returned above"),
        Category::Computer => vec![workspaces(s, t), domod_status(s, t)],
        Category::Repositories => {
            let d = s.settings.draft.as_ref().expect("checked above");
            let mut repos: Vec<El> = (0..d.repos.len()).map(|i| repo(s, t, i)).collect();
            repos.push(row().child(Button::new("Add repo").variant(ButtonVariant::Outline).on_press(|s: &mut Ui| s.add_repo()).build(k).key("add-repo")));
            repos
        }
        Category::Permissions => vec![role(s, t, layer, 3)],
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
    let k = &t.kit;
    let picked = match s.send_key {
        SendKey::Enter => 0,
        SendKey::CommandEnter => 1,
    };
    let picker = SegmentedControl::new(&["Return", "⌘ Return"], Some(picked))
        .label("Send messages with")
        .fit()
        .on_pick(|s: &mut Ui, i: usize, _: &mut Tx| s.set_send_key(if i == 0 { SendKey::Enter } else { SendKey::CommandEnter }))
        .build(k)
        .key("send-key");
    let desc = match s.send_key {
        SendKey::Enter => "Return sends a message; Shift+Return starts a new line.",
        SendKey::CommandEnter => "⌘Return sends a message; Return starts a new line.",
    };
    design::surface_card(t)
        .key("send-key-card")
        .child(row().w_full().gap(space::MD).center_y().child(design::section_head("Send messages with", desc, t)).child(picker))
}

fn theme_card(s: &Ui, t: &Theme) -> El {
    let k = &t.kit;
    let picked = usize::from(s.theme == ThemePreset::WarmPaper);
    let picker = SegmentedControl::new(&["Monochrome", "Warm Paper"], Some(picked))
        .label("Theme")
        .fit()
        .on_pick(|s: &mut Ui, i: usize, _: &mut Tx| {
            let preset = if i == 1 { ThemePreset::WarmPaper } else { ThemePreset::Monochrome };
            s.set_theme(preset);
        })
        .build(k)
        .key("theme-picker");
    let desc = match s.theme {
        ThemePreset::Monochrome => "Monochrome ink surfaces; colour reserved for status signals.",
        ThemePreset::WarmPaper => "Light warm cotton paper, muted terracotta accents, and humanist SVG illustrations.",
    };
    design::surface_card(t)
        .key("theme-card")
        .child(row().w_full().gap(space::MD).center_y().child(design::section_head("Theme", desc, t)).child(picker))
}

/// `~/…` as the shell would read it, for `open`.
fn expand_home(path: &str) -> String {
    match (path.strip_prefix("~/"), std::env::var("HOME")) {
        (Some(rest), Ok(home)) => format!("{home}/{rest}"),
        _ => path.to_owned(),
    }
}

fn workspaces(s: &Ui, t: &Theme) -> El {
    let k = &t.kit;
    let field = input(s, k, "Workspaces folder", FieldRef::WorkspacesDir, "workspacesDir", None, "~/.domo-workspaces");
    let open = design::field_aligned(
        Button::new("Open in Finder")
            .variant(ButtonVariant::Outline)
            .on_press(|s: &mut Ui| {
                let path = expand_home(s.settings.get(FieldRef::WorkspacesDir).text.trim());
                s.api.open_path(&path);
            })
            .build(k)
            .key("open-workspaces"),
    );
    design::surface_card(t)
        .key("workspaces")
        .child(design::section_head("Workspaces", "Where the agents work, outside ~/.domo: domo's own folder, and a worktree for each task's coder and verifier. Changing it restarts domod, once no task is open.", t))
        .child(row().w_full().gap(space::SM).items_start().child(field).child(open))
}

fn domod_status(s: &Ui, t: &Theme) -> El {
    let k = &t.kit;
    let (label, tone, dot) = match (s.conn, &s.settings.setup) {
        (Conn::Up, Some(_)) => ("Setup", Tone::Attention, true),
        (Conn::Up, None) => ("Running", Tone::Pass, true),
        (Conn::Connecting, _) => ("Connecting", Tone::Muted, false),
        (Conn::Down, _) => ("Not running", Tone::Danger, false),
    };
    let mut actions = row().gap(space::SM).center_y().child(Button::new("Open log").variant(ButtonVariant::Outline).on_press(|s: &mut Ui| s.open_domod_log()).build(k).key("open-log"));
    if s.daemon.as_ref().is_some_and(|d| d.managed.is_some()) {
        actions = actions.child(Button::new("Restart").variant(ButtonVariant::GhostMuted).on_press(|s: &mut Ui| {
            s.restart_domod();
        }).build(k).key("restart-domod"));
    }
    design::surface_card(t)
        .key("domod")
        .child(
            row()
                .w_full()
                .gap(space::MD)
                .center_y()
                .child(design::section_head("domod", &format!("The service the agents run in, at {}.", s.sock), t))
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
                .build(k)
                .key(format!("vault-value:{name}"))
                .grow(1.0)
                .min_w(0.0),
        )
        .child(Button::new(if saved { "Replace" } else { "Save" }).on_press(move |s: &mut Ui| s.save_key(&press)).build(k).key(format!("vault-save:{name}")));
    if saved {
        let remove = name.clone();
        actions = actions.child(
            Button::new("Remove").variant(ButtonVariant::GhostMuted).on_press(move |s: &mut Ui| s.remove_key(&remove)).build(k).key(format!("vault-remove:{name}")),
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
                    Switch::new(on)
                        .label("Use a summon shortcut")
                        .hide_label()
                        .on_toggle(|s: &mut Ui| s.toggle_summon())
                        .build(k)
                        .key("summon-switch"),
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
        let added_codex = if let Some(d) = self.settings.draft.as_mut() {
            let before = d.teammates.len();
            d.add_teammate(&providers);
            d.teammates.len() > before && d.teammates.last().is_some_and(|t| t.runtime == CoderRuntime::Codex)
        } else {
            false
        };
        if added_codex && self.settings.codex == CodexCheck::Idle {
            self.check_codex();
        }
    }

    pub fn remove_teammate(&mut self, id: u64) {
        if let Some(d) = self.settings.draft.as_mut() {
            d.remove_teammate(id);
        }
        if self.open_select.as_deref().is_some_and(|k| {
            k == format!("teammate-provider-{id}")
                || k == format!("teammate-codex-model-{id}")
                || k == format!("teammate-codex-effort-{id}")
        }) {
            self.open_select = None;
        }
    }

    fn toggle_role(&mut self, i: usize) {
        let providers = self.settings.providers.clone();
        if let Some(d) = self.settings.draft.as_mut() {
            // Turning a role on starts it where a working Pi teammate or domo is, a setup to adjust.
            let template = d
                .teammates
                .iter()
                .find(|t| t.runtime == CoderRuntime::Pi && !t.provider.is_empty())
                .map(|t| (t.provider.clone(), t.model_id.clone(), t.key_env.text.clone()))
                .or_else(|| {
                    d.roles
                        .first()
                        .filter(|r| !r.provider.is_empty())
                        .map(|r| (r.provider.clone(), r.model_id.clone(), r.key_env.text.clone()))
                });
            if let Some(r) = d.roles.get_mut(i) {
                r.enabled = !r.enabled;
                if r.enabled
                    && r.provider.is_empty()
                    && let Some((p, m, env)) = template.filter(|(p, ..)| providers.iter().any(|x| &x.id == p))
                {
                    r.provider = p;
                    r.model_id = m;
                    r.key_env = rune::TextEdit::new(&env);
                }
            }
        }
    }

    /// Opens domod's log in the app for `.log` files.
    fn open_domod_log(&mut self) {
        let home = self.daemon.as_ref().map_or_else(crate::domod::home, |d| d.home.clone());
        self.api.open_path(&crate::domod::log_path(&home).display().to_string());
    }

    fn add_repo(&mut self) {
        if let Some(d) = self.settings.draft.as_mut() {
            d.add_repo();
        }
    }

    fn remove_repo(&mut self, id: u64) {
        if let Some(d) = self.settings.draft.as_mut() {
            d.repos.retain(|r| r.id != id);
        }
    }

    fn add_check(&mut self, repo: u64) {
        if let Some(d) = self.settings.draft.as_mut() {
            d.add_check(repo);
        }
    }

    fn remove_check(&mut self, repo: u64, check: u64) {
        if let Some(r) = self.settings.draft.as_mut().and_then(|d| d.repos.iter_mut().find(|r| r.id == repo)) {
            r.checks.retain(|k| k.id != check);
        }
    }
}

/// The app's key handler: ⇧⌘B (and ⌃⌘S) shows or hides the sidebar, ⌘, opens Settings.
pub fn on_key(s: &mut Ui, ev: &rune::KeyEvent, _: &mut Tx) -> bool {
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
