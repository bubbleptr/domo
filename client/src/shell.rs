//! The window's frame: an inset split view whose sidebar picks Chat, Tasks or Agents, with each page's title and
//! actions in the toolbar inside the panel; Settings, at the sidebar's foot or ⌘,, opens as a dialog over the page.

use rune::{Cx, El, Icon, ScrollSpec, Tx, col, el, row, text};
use rune_kit::shell::{Sidebar, SidebarRow, SidebarToggle, SplitView, Toolbar};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, Combobox, ComboboxOption, ControlSize, Field, IconButton, IconButtonVariant, Kit, SegmentedControl, Select,
    SelectAppearance, ShortcutRecorder, Switch, TextInput, Toast,
};

use crate::protocol::{Action, CodexAuth, CodexState, CoderRuntime, KeyStatus, TaskPulse, TaskStatus, TaskView};
use crate::prefs::SendKey;
use crate::settings::{Category, CodexCheck, FieldRef, Load, ROLES, Surface};
use crate::ui::{self, Conn, Page, Palette, Ui};

static ALERT: Icon = Icon {
    name: "domo-alert",
    view: 16.0,
    body: r#"<path d="M8 2.5L14 13H2Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><path d="M8 6.5V9M8 11V11.01" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>"#,
};
static CHAT: Icon = Icon {
    name: "domo-chat",
    view: 16.0,
    body: r#"<path d="M3 4.5C3 3.67 3.67 3 4.5 3H11.5C12.33 3 13 3.67 13 4.5V9.5C13 10.33 12.33 11 11.5 11H7L4.5 13V11H4.5C3.67 11 3 10.33 3 9.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
};
static TASKS: Icon = Icon {
    name: "domo-tasks",
    view: 16.0,
    body: r#"<path d="M3.5 5L5 6.5L7.5 3.5M3.5 11L5 12.5L7.5 9.5M9.5 5H13M9.5 11H13" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};
static AGENTS: Icon = Icon {
    name: "domo-agents",
    view: 16.0,
    body: r#"<circle cx="6" cy="5.5" r="2.2" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M2 13C2 10.8 3.8 9.5 6 9.5S10 10.8 10 13" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/><circle cx="11.2" cy="6" r="1.7" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M11.5 9.6C13 9.8 14 10.9 14 12.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};
static SLIDERS: Icon = Icon {
    name: "domo-sliders",
    view: 16.0,
    body: r#"<path d="M3 5H13M3 11H13" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><circle cx="6" cy="5" r="1.6" fill="currentColor"/><circle cx="10.5" cy="11" r="1.6" fill="currentColor"/>"#,
};

pub fn view(s: &Ui, cx: &mut Cx<Ui>) -> El {
    let dark = cx.system_dark();
    let k = Kit::neutral(dark);
    let p = ui::palette(dark);
    let scale = cx.env().scale;
    let mut layer = Vec::new();
    let (title, main, trailing) = match s.page {
        Page::Chat => ("Chat", ui::chat(s, p, scale), None),
        Page::Tasks => ("Tasks", tasks(s, &k, p), None),
        Page::Agents => ("Agents", agents(s, &k, &mut layer), Some(save_button(s, &k, "agents-save"))),
    };
    let mut toolbar = Toolbar::new().title(title);
    if let Some(t) = trailing {
        toolbar = toolbar.trailing(t);
    }
    let split = SplitView::new(main)
        .sidebar(&s.sidebar, |s: &mut Ui| &mut s.sidebar, sidebar(s, &k))
        .toolbar(toolbar)
        .titlebar_inset(cx.titlebar_inset())
        .frame_inset(8.0)
        .toolbar_in_panel()
        .sidebar_padding(18.0, 10.0)
        .sidebar_toggle(SidebarToggle::new().size(ControlSize::Large).past_lights(16.0).edge(18.0).gap(4.0).in_header())
        .reduced_motion(cx.is_reduced_motion())
        .build(&k);
    if s.conn == Conn::Down {
        layer.push(domod_down(s, &k));
    }
    if let Some(at) = s.settings_open {
        settings_dialog(s, &k, at, &mut layer);
    }
    rune_kit::root(split, layer)
}

/// While domod can't be reached: a toast that stays until it can, top right under the toolbar (the composer holds the
/// bottom), with a restart when the app runs domod itself.
fn domod_down(s: &Ui, k: &Kit) -> El {
    let mut toast = Toast::new("domod-down", "domod is not running")
        .description(format!("Reconnecting to {}", s.sock))
        .icon(k, &ALERT);
    if s.daemon.as_ref().is_some_and(|d| d.managed.is_some()) {
        toast = toast.action(k, "Restart domod", true, |s: &mut Ui, _| {
            s.restart_domod();
        });
    }
    col().key("toast-region").role("region").label("Notifications").pin(None, Some(64.0), Some(24.0), None).child(toast.build(k))
}

fn sidebar(s: &Ui, k: &Kit) -> El {
    let page_row = |label: &str, icon: &'static Icon, page: Page, key: &str, open: fn(&mut Ui)| {
        let mut r = SidebarRow::new(label).icon(icon).height(32.0).selected(s.page == page);
        let open_tasks = s.model.tasks.iter().filter(|t| is_open(t.status)).count();
        if page == Page::Tasks && open_tasks > 0 {
            r = r.detail(open_tasks.to_string());
        }
        r.on_select(move |s: &mut Ui, _: &mut Tx| open(s)).build(k).key(key.to_owned())
    };
    Sidebar::new()
        .label("Pages")
        .inset(0.0)
        .header_padding(0.0, 8.0)
        .row_gap(2.0)
        .child(page_row("Chat", &CHAT, Page::Chat, "page-chat", |s| s.page = Page::Chat))
        .child(page_row("Tasks", &TASKS, Page::Tasks, "page-tasks", |s| s.page = Page::Tasks))
        .child(page_row("Agents", &AGENTS, Page::Agents, "page-agents", Ui::open_agents))
        .footer(
            SidebarRow::new("Settings")
                .icon(&SLIDERS)
                .height(32.0)
                .selected(s.settings_open.is_some())
                .on_select(|s: &mut Ui, _: &mut Tx| s.open_settings())
                .build(k)
                .key("page-settings"),
        )
        .build(k)
}

fn is_open(status: TaskStatus) -> bool {
    matches!(status, TaskStatus::Active | TaskStatus::Verifying | TaskStatus::AwaitingUser | TaskStatus::ReadyToMerge)
}

// Tasks

fn status_badge(status: TaskStatus, k: &Kit) -> El {
    let (label, variant) = match status {
        TaskStatus::Active => ("running", BadgeVariant::Neutral),
        TaskStatus::Verifying => ("verifying", BadgeVariant::Neutral),
        TaskStatus::AwaitingUser => ("waiting on you", BadgeVariant::Accent),
        TaskStatus::ReadyToMerge => ("ready to merge", BadgeVariant::Accent),
        TaskStatus::Merged => ("merged", BadgeVariant::Subtle),
        TaskStatus::Closed => ("closed", BadgeVariant::Subtle),
        TaskStatus::Dead => ("failed", BadgeVariant::Subtle),
        TaskStatus::Other => ("unknown", BadgeVariant::Subtle),
    };
    Badge::new(label).variant(variant).build(k)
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
fn pulse(t: &TaskView, p: &TaskPulse, k: &Kit, now: f64) -> El {
    let c = &k.c;
    // Between runs the badge says enough; only the counts are added.
    let mut line = row().w_full().gap(8.0).center_y();
    if let Some(at) = p.run_started_at {
        let step = p.doing.clone().unwrap_or_else(|| if t.status == TaskStatus::Verifying { "Verifying".into() } else { "Thinking".into() });
        line = line.child(text(format!("{step}… · started {}", ago(now, at))).font(k.ty.small).color(c.text_base).truncate().grow(1.0).shrink());
    }
    let mut block = col().key(format!("pulse:{}", t.id)).w_full().gap(2.0).child(line.child(text(counts(p)).font(k.ty.small).color(c.text_muted)));
    if let Some(e) = &p.last_error {
        block = block.child(text(format!("Last run failed: {e}")).font(k.ty.small).color(c.danger.fg).wrap());
    }
    block
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

fn tasks(s: &Ui, k: &Kit, p: Palette) -> El {
    let c = &k.c;
    let mut list = col().key("tasks").w_full().max_w(680.0).gap(12.0);
    if s.model.tasks.is_empty() {
        list = list.child(text("No tasks yet. Ask domo for something in Chat.").key("tasks-empty").font(k.ty.body).color(c.text_muted));
    }
    let now = now_ms();
    // Open tasks first, newest first within each group.
    let mut order: Vec<&TaskView> = s.model.tasks.iter().collect();
    order.sort_by(|a, b| is_open(b.status).cmp(&is_open(a.status)).then(b.updated_at.total_cmp(&a.updated_at)));
    for t in order {
        list = list.child(task_card(s, t, k, p, now));
    }
    col().key("tasks-scroll").w_full().h_full().scroll(ScrollSpec { stick_bottom: false }).child(
        col().w_full().px(24.0).py(20.0).items_center().child(list),
    )
}

fn task_card(s: &Ui, t: &TaskView, k: &Kit, p: Palette, now: f64) -> El {
    let c = &k.c;
    let mut sub = vec![t.repo.clone()];
    if let Some(b) = &t.branch {
        sub.push(b.clone());
    }
    if t.updated_at > 0.0 {
        sub.push(ago(now, t.updated_at));
    }
    let mut card = col()
        .w_full()
        .gap(8.0)
        .px(16.0)
        .py(12.0)
        .radius(8.0)
        .fill(c.layer_01)
        .border(0.5, c.border_muted)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(text(t.title.clone()).font(k.ty.ui_medium).color(c.text_base).truncate().grow(1.0).shrink())
                .child(status_badge(t.status, k)),
        )
        .child(text(sub.join(" · ")).font(k.ty.small).color(c.text_muted).truncate());
    if let Some(p) = t.pulse.as_ref().filter(|_| is_open(t.status)) {
        card = card.child(pulse(t, p, k, now));
    }
    let mut actions: Vec<El> = Vec::new();
    if let Some(r) = t.receipt() {
        card = card.child(ui::receipt_body(s, &t.id, &r, p));
        // The receipt card in the stream, if the feed still holds it.
        let seq = s.model.feed.iter().rev().find(|f| f.receipt().is_some_and(|rc| rc.task_id == t.id)).map(|f| f.seq);
        if let Some(seq) = seq {
            actions.push(
                Button::new("Show receipt")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press_tx(move |s: &mut Ui, tx: &mut Tx| {
                        s.page = Page::Chat;
                        tx.scroll_into_view(format!("item:{seq}"));
                    })
                    .build(k)
                    .key(format!("receipt:{}", t.id)),
            );
        }
    }
    if is_open(t.status) {
        // Discard stops a run in flight too; the branch stays, uncommitted work in the worktree goes.
        let running = t.pulse.as_ref().is_some_and(|p| p.run_started_at.is_some()) || matches!(t.status, TaskStatus::Active | TaskStatus::Verifying);
        let id = t.id.clone();
        actions.push(
            Button::new(if running { "Stop" } else { "Discard" })
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut Ui| s.act(&id, Action::Discard, None))
                .build(k)
                .key(format!("stop:{}", t.id)),
        );
    }
    if !actions.is_empty() {
        card = card.child(row().w_full().gap(8.0).justify_end().children(actions));
    }
    card.key(format!("task:{}", t.id))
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

fn group(k: &Kit) -> El {
    let c = &k.c;
    col().w_full().gap(12.0).px(16.0).py(14.0).radius(8.0).fill(c.layer_01).border(0.5, c.border_muted)
}

fn field_errors(s: &Ui, k: &Kit, field: &str) -> Option<El> {
    let errors = s.settings.errors_for(field);
    (!errors.is_empty()).then(|| {
        col().key(format!("error:{field}")).gap(2.0).children(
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
    ("Coder", "Writes the code, each task in its own worktree."),
    ("Verifier", "Runs the checks and issues receipts."),
    ("Classifier", "Judges the coders' shell commands and lets the safe ones run. Without it, each one asks you first."),
];

fn role_head(k: &Kit, i: usize) -> El {
    let c = &k.c;
    let (name, desc) = ROLE_TEXT[i];
    col()
        .grow(1.0)
        .shrink()
        .gap(1.0)
        .child(text(name).font(k.ty.ui_medium).color(c.text_base))
        .child(text(desc).font(k.ty.small).color(c.text_muted).wrap())
}

/// A role's card: what it does, and once settings load, its provider and model.
fn role(s: &Ui, k: &Kit, layer: &mut Vec<El>, i: usize) -> El {
    let st = &s.settings;
    let r = st.draft.as_ref().and_then(|d| d.roles.get(i));
    let mut head = row().w_full().gap(12.0).center_y().child(role_head(k, i));
    if ROLES[i] == "classifier"
        && let Some(r) = r
    {
        head = head.child(
            Switch::new(r.enabled)
                .label("Use a classifier")
                .hide_label()
                .standard()
                .on_toggle(move |s: &mut Ui| s.toggle_role(i))
                .build(k)
                .key("classifier-switch"),
        );
    }
    let block = group(k).key(format!("role:{}", ROLES[i])).child(head);
    let Some(r) = r.filter(|r| r.enabled) else { return block };
    let mut fields = row().w_full().gap(12.0).flex_wrap().items_start();
    if ROLES[i] == "coder" {
        fields = fields.child(coder_runtime(s, k));
        if st.on_codex() {
            // The Pi pickers are hidden, but domod may still refuse what they hold.
            let hidden = ["role:1:provider", "role:1:model"].into_iter().filter_map(|f| field_errors(s, k, f));
            return codex(s, k, layer, block, fields).children(hidden);
        }
    }
    let providers: Vec<String> = st.providers.iter().map(|p| p.id.clone()).collect();
    let models: Vec<String> = st.provider(&r.provider).map(|p| p.models.clone()).unwrap_or_default();
    let block = block.child(
        fields
            .child(select(s, k, layer, format!("provider-{i}"), "Provider", 140.0, &providers, &r.provider, &format!("role:{i}:provider"), move |s, v| {
                s.settings.choose_provider(i, v)
            }))
            .child(model_picker(s, k, layer, i, &models, &r.model_id)),
    );
    if ROLES[i] != "coder" {
        return block;
    }
    // Likewise Codex's, while the coder runs on Pi.
    block.children(["codex.model", "codex.auth"].into_iter().filter_map(|f| field_errors(s, k, f)))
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

/// What runs the coder's tasks: Pi, on the provider and model chosen beside it, or the Codex CLI.
fn coder_runtime(s: &Ui, k: &Kit) -> El {
    let on_codex = s.settings.on_codex();
    let picker = SegmentedControl::new(&["Pi", "Codex"], Some(usize::from(on_codex)))
        .label("Runtime")
        .fit()
        .on_pick(|s: &mut Ui, i: usize, _: &mut Tx| s.set_coder_runtime(if i == 1 { CoderRuntime::Codex } else { CoderRuntime::Pi }))
        .build(k)
        .key("coder-runtime");
    segmented_field(s, k, "Runtime", 132.0, picker, "coderRuntime")
}

/// The coder on Codex: its model and how it signs in, then whether the CLI is ready and, for an API key, that key's state.
fn codex(s: &Ui, k: &Kit, layer: &mut Vec<El>, block: El, fields: El) -> El {
    let c = &k.c;
    let st = &s.settings;
    let Some(d) = st.draft.as_ref() else { return block };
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
    // A model saved earlier stays chosen even when the CLI no longer lists it.
    if let Some(m) = &d.codex.model
        && !models.contains(m)
    {
        models.push(m.clone());
    }
    let current = d.codex.model.clone().unwrap_or_else(|| default.clone());
    let model = select(s, k, layer, "codex-model".into(), "Model", 220.0, &models, &current, "codex.model", move |s, v| {
        if let Some(d) = s.settings.draft.as_mut() {
            d.codex.model = (v != default).then(|| v.to_owned());
        }
    });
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
    let mut block = block.child(fields.child(model).child(segmented_field(s, k, "Sign in with", 232.0, auth, "codex.auth")));

    let line = |label: String, variant: BadgeVariant, hint: Option<String>| {
        let mut r = row().key("codex-status").w_full().gap(8.0).center_y().child(Badge::new(label).variant(variant).build(k));
        if let Some(h) = hint {
            r = r.child(text(h).font(k.ty.small).color(c.text_muted).grow(1.0).shrink().wrap());
        }
        r
    };
    let detail = |v: &crate::protocol::CodexStatus| v.detail.clone().filter(|d| !d.trim().is_empty());
    let shown = match &st.codex {
        CodexCheck::Idle => None,
        CodexCheck::Checking => Some(row().key("codex-status").child(text("Checking…").font(k.ty.small).color(c.text_muted))),
        CodexCheck::Failed(why) => Some(line("Error".into(), BadgeVariant::Subtle, Some(why.clone()))),
        CodexCheck::Done(v) => Some(match v.status {
            CodexState::Ready => line(v.plan.as_deref().map_or_else(|| "Ready".to_owned(), |p| format!("Ready · {p}")), BadgeVariant::Accent, None),
            // domod's own reason (a key variable that isn't set, node not on its PATH) says more than the usual fix.
            CodexState::NotLoggedIn => line("Not logged in".into(), BadgeVariant::Subtle, detail(v).or_else(|| Some("Run codex login in a terminal, then open Agents again.".into()))),
            CodexState::NotFound => line("Not found".into(), BadgeVariant::Subtle, detail(v).or_else(|| Some("Install the Codex CLI: npm install -g @openai/codex.".into()))),
            CodexState::Error | CodexState::Other => line("Error".into(), BadgeVariant::Subtle, detail(v)),
        }),
    };
    if let Some(shown) = shown {
        block = block.child(shown);
    }
    if let Some((name, status)) = st.codex_key() {
        let mut key = row().key("codex-key").w_full().gap(8.0).center_y().child(text(name).font(k.ty.small_medium).color(c.text_base).shrink().truncate());
        if let Some(status) = status {
            let (label, variant) = key_badge(status);
            key = key.child(Badge::new(label).variant(variant).build(k));
        }
        block = block.child(
            key.child(el().grow(1.0))
                .child(Button::new("Open Vault").control_size(ControlSize::Small).variant(ButtonVariant::Outline).on_press(|s: &mut Ui| s.open_settings_at(Category::Vault)).build(k).key("codex-open-vault")),
        );
    }
    block
}

fn repo(s: &Ui, k: &Kit, index: usize) -> El {
    let c = &k.c;
    let r = &s.settings.draft.as_ref().expect("drawn with a draft").repos[index];
    let id = r.id;
    let mut block = group(k)
        .key(format!("repo:{id}"))
        .child(
            row()
                .w_full()
                .gap(12.0)
                .items_start()
                .child(input(s, k, "Name", FieldRef::RepoName(id), &format!("repo:{id}:name"), Some(160.0), "app"))
                .child(input(s, k, "Base branch", FieldRef::RepoBase(id), &format!("repo:{id}:base"), Some(160.0), "main")),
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
                .gap(8.0)
                .items_start()
                .child(input(s, k, "Name", FieldRef::CheckName(id, cid), &format!("check:{cid}:name"), Some(120.0), "tests"))
                .child(input(s, k, "Command", FieldRef::CheckCmd(id, cid), &format!("check:{cid}:cmd"), None, "bun test"))
                .child(input(s, k, "Artifacts", FieldRef::CheckArtifacts(id, cid), &format!("check:{cid}:artifacts"), Some(150.0), "out/shot.png"))
                .child(
                    // Down past the fields' labels, level with their inputs.
                    Button::new("Remove")
                        .variant(ButtonVariant::GhostMuted)
                        .on_press(move |s: &mut Ui| s.remove_check(id, cid))
                        .build(k)
                        .key(format!("remove-check:{cid}"))
                        .mt(24.0),
                ),
        );
    }
    block.child(
        row()
            .w_full()
            .gap(8.0)
            .child(Button::new("Add check").variant(ButtonVariant::Outline).on_press(move |s: &mut Ui| s.add_check(id)).build(k).key(format!("add-check:{id}")))
            .child(el().grow(1.0))
            .child(Button::new("Remove repo").variant(ButtonVariant::GhostMuted).on_press(move |s: &mut Ui| s.remove_repo(id)).build(k).key(format!("remove-repo:{id}"))),
    )
}

fn scroll_page(key: &str, page: El) -> El {
    col().key(key.to_owned()).w_full().h_full().scroll(ScrollSpec { stick_bottom: false }).child(
        col().w_full().px(24.0).pt(20.0).pb(40.0).items_center().child(page),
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
fn banner(s: &Ui, k: &Kit, here: Surface) -> Option<El> {
    let c = &k.c;
    let st = &s.settings;
    let mut notes: Vec<El> = Vec::new();
    if let Some(why) = &st.setup {
        let mut line = row().w_full().gap(8.0).center_y();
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
        notes.push(text(format!("Couldn't refresh from domod: {why}")).font(k.ty.small).color(c.danger.fg).wrap());
    }
    notes.extend(st.attention(here).into_iter().chain(st.banner.iter().cloned()).map(|b| text(b).font(k.ty.small).color(c.danger.fg).wrap()));
    if let Some(n) = &st.notice {
        let mut line = row().w_full().gap(8.0).center_y().child(text(n.clone()).font(k.ty.small).color(c.text_base).grow(1.0).shrink().wrap());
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
    (!notes.is_empty()).then(|| col().key("settings-banner").w_full().gap(6.0).px(14.0).py(10.0).radius(8.0).fill(c.layer_02).children(notes))
}

// Agents

fn agents(s: &Ui, k: &Kit, layer: &mut Vec<El>) -> El {
    let mut page = col().w_full().max_w(680.0).gap(16.0);
    if let Some(b) = banner(s, k, Surface::Agents) {
        page = page.child(b);
    }
    if s.settings.draft.is_none() {
        page = page.child(settings_status(s, k));
    }
    let coder = role(s, k, layer, 1).child(pool(s, k));
    scroll_page("agents", page.child(role(s, k, layer, 0)).child(coder).child(role(s, k, layer, 2)))
}

/// The coder pool: how many run side by side, and what each is on now.
fn pool(s: &Ui, k: &Kit) -> El {
    let c = &k.c;
    let mut block = col().key("pool").w_full().gap(10.0);
    if let Some(d) = s.settings.draft.as_ref() {
        let picker = SegmentedControl::new(&["1", "2", "3", "4", "5", "6", "7", "8"], usize::try_from(d.coders - 1).ok().filter(|i| *i < 8))
            .label("Concurrency")
            .fit()
            .on_pick(|s: &mut Ui, i: usize, _: &mut Tx| {
                if let Some(d) = s.settings.draft.as_mut() {
                    d.coders = i as i64 + 1;
                }
            })
            .build(k)
            .key("coders-picker");
        block = block.child(
            row()
                .w_full()
                .gap(12.0)
                .center_y()
                .child(
                    col()
                        .grow(1.0)
                        .shrink()
                        .gap(1.0)
                        .child(text("Concurrency").font(k.ty.small_medium).color(c.text_base))
                        .child(text("How many tasks run side by side.").font(k.ty.small).color(c.text_muted).wrap()),
                )
                .child(picker),
        );
        if let Some(errors) = field_errors(s, k, "coders") {
            block = block.child(errors);
        }
    }
    let open: Vec<&TaskView> = s.model.tasks.iter().filter(|t| is_open(t.status)).collect();
    // The runtime's workers first, then the other's: a task stays on the worker it started on until it closes.
    let prefixes = if s.settings.on_codex() { ["codex-", "coder-"] } else { ["coder-", "codex-"] };
    let slot_of = |t: &TaskView| {
        let w = t.worker.as_deref()?;
        prefixes.iter().enumerate().find_map(|(rank, p)| w.strip_prefix(p).and_then(|n| n.parse::<usize>().ok()).map(|n| (rank, n)))
    };
    // A task on a coder past the draft's count is still on it: domod runs the pool it started with until it restarts.
    // The count itself is capped at the picker's 8: config.json is hand-editable and domod doesn't bound it on read.
    let pool = s.settings.draft.as_ref().map_or(0, |d| d.coders.clamp(0, 8) as usize);
    let slots: std::collections::BTreeSet<(usize, usize)> = (1..=pool).map(|n| (0, n)).chain(open.iter().filter_map(|t| slot_of(t))).collect();
    let now = now_ms();
    for slot in slots {
        let name = format!("{}{}", prefixes[slot.0], slot.1);
        let mut on = col().grow(1.0).shrink().min_w(0.0).gap(6.0);
        let mine: Vec<&&TaskView> = open.iter().filter(|t| slot_of(t) == Some(slot)).collect();
        if mine.is_empty() {
            on = on.child(text("Idle").font(k.ty.small).color(c.text_faint));
        }
        for t in mine {
            let mut entry = col().w_full().gap(2.0).child(
                row()
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .child(text(t.title.clone()).font(k.ty.small_medium).color(c.text_base).truncate().grow(1.0).shrink())
                    .child(status_badge(t.status, k)),
            );
            if let Some(p) = &t.pulse
                && let Some(doing) = &p.doing
            {
                let since = p.run_started_at.map(|at| format!(" · started {}", ago(now, at))).unwrap_or_default();
                entry = entry.child(text(format!("{doing}…{since}")).font(k.ty.small).color(c.text_muted).truncate());
            }
            on = on.child(entry);
        }
        block = block.child(
            row()
                .key(format!("slot:{name}"))
                .w_full()
                .gap(12.0)
                .items_start()
                .px(12.0)
                .py(8.0)
                .radius(6.0)
                .fill(c.layer_02)
                .child(text(name).font(k.ty.small_medium).color(c.text_muted).w(64.0))
                .child(on),
        );
    }
    block
}

// Settings

/// The Settings dialog: categories on the left, the chosen one's cards on the right, Save in its header while the
/// draft has changes. Lists opened in it are built into their own layer and go on top of the dialog, which would
/// otherwise cover them.
fn settings_dialog(s: &Ui, k: &Kit, at: Category, layer: &mut Vec<El>) {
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
    let nav = col().key("settings-categories").w(176.0).h_full().gap(2.0).px(10.0).py(4.0).children(pills);

    let mut cards = col().w_full().gap(16.0).child(text(at.label()).font(k.ty.body_medium).color(c.text_base));
    if let Some(b) = banner(s, k, Surface::Settings(at)) {
        cards = cards.child(b);
    }
    cards = cards.children(category(s, k, at, &mut popovers));
    let body = col()
        .key("settings-body")
        .grow(1.0)
        .min_w(0.0)
        .h_full()
        .scroll(ScrollSpec { stick_bottom: false })
        .child(col().w_full().pl(12.0).pr(24.0).pt(4.0).pb(24.0).child(cards));

    let mut header = row().key("settings-header").w_full().gap(8.0).pl(20.0).pr(12.0).py(12.0).center_y().child(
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
        .max_w(760.0)
        .h_full()
        .max_h(600.0)
        .radius(10.0)
        .fill(c.layer_01)
        .child(header)
        .child(row().w_full().grow(1.0).min_h(0.0).child(nav).child(body))
        .token_motion(k.motion.overlay);
    let panel = k.elevate(panel, &k.elevation.overlay).modal(true, |s: &mut Ui| s.close_settings()).modal_click_outside(true);
    layer.push(el().key("settings-scrim").absolute(0.0, 0.0).w_full().h_full().fill(c.scrim).token_motion(k.motion.overlay).a11y_hidden());
    layer.push(el().key("settings-layer").absolute(0.0, 0.0).w_full().h_full().padding(24.0).center().child(panel));
    layer.extend(popovers);
}

fn category(s: &Ui, k: &Kit, at: Category, layer: &mut Vec<El>) -> Vec<El> {
    // General and domod's status need no domod settings; the rest edit the draft.
    match at {
        Category::General => return vec![summon(s, k), send_key(s, k)],
        Category::Computer if s.settings.draft.is_none() => return vec![settings_status(s, k), domod_status(s, k)],
        _ if s.settings.draft.is_none() => return vec![settings_status(s, k)],
        _ => {}
    }
    match at {
        Category::General => unreachable!("returned above"),
        Category::Computer => vec![workspaces(s, k), domod_status(s, k)],
        Category::Repositories => {
            let d = s.settings.draft.as_ref().expect("checked above");
            let mut repos: Vec<El> = (0..d.repos.len()).map(|i| repo(s, k, i)).collect();
            repos.push(row().child(Button::new("Add repo").variant(ButtonVariant::Outline).on_press(|s: &mut Ui| s.add_repo()).build(k).key("add-repo")));
            repos
        }
        Category::Permissions => vec![role(s, k, layer, 3)],
        Category::Vault => {
            let mut out = vec![text("API keys live in domod's env file, readable only by you. A value is never shown again once saved.").font(k.ty.small).color(k.c.text_muted).wrap()];
            let keys = s.settings.vault();
            if keys.is_empty() {
                out.push(text("No keys yet: each agent's provider on Agents names the key it needs.").key("vault-empty").font(k.ty.body).color(k.c.text_faint).wrap());
            }
            out.extend(keys.into_iter().map(|(name, status)| vault_key(k, s, name, status)));
            out
        }
    }
}

/// A card's title and what it is for, beside its control.
fn card_head(k: &Kit, title: &str, desc: &str) -> El {
    col()
        .grow(1.0)
        .shrink()
        .gap(1.0)
        .child(text(title.to_owned()).font(k.ty.ui_medium).color(k.c.text_base))
        .child(text(desc.to_owned()).font(k.ty.small).color(k.c.text_muted).wrap())
}

fn send_key(s: &Ui, k: &Kit) -> El {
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
    group(k).key("send-key-card").child(row().w_full().gap(12.0).center_y().child(card_head(k, "Send messages with", desc)).child(picker))
}

/// `~/…` as the shell would read it, for `open`.
fn expand_home(path: &str) -> String {
    match (path.strip_prefix("~/"), std::env::var("HOME")) {
        (Some(rest), Ok(home)) => format!("{home}/{rest}"),
        _ => path.to_owned(),
    }
}

fn workspaces(s: &Ui, k: &Kit) -> El {
    let field = input(s, k, "Workspaces folder", FieldRef::WorkspacesDir, "workspacesDir", None, "~/.domo-workspaces");
    let open = Button::new("Open in Finder")
        .variant(ButtonVariant::Outline)
        .on_press(|s: &mut Ui| {
            let path = expand_home(s.settings.get(FieldRef::WorkspacesDir).text.trim());
            s.api.open_path(&path);
        })
        .build(k)
        .key("open-workspaces")
        // Down past the field's label, level with its input.
        .mt(24.0);
    group(k)
        .key("workspaces")
        .child(card_head(k, "Workspaces", "Where the agents work, outside ~/.domo: domo's own folder, and a worktree for each task's coder and verifier. Changing it restarts domod, once no task is open."))
        .child(row().w_full().gap(8.0).items_start().child(field).child(open))
}

fn domod_status(s: &Ui, k: &Kit) -> El {
    let (label, variant) = match (s.conn, &s.settings.setup) {
        (Conn::Up, Some(_)) => ("Setup", BadgeVariant::Accent),
        (Conn::Up, None) => ("Running", BadgeVariant::Accent),
        (Conn::Connecting, _) => ("Connecting", BadgeVariant::Subtle),
        (Conn::Down, _) => ("Not running", BadgeVariant::Subtle),
    };
    let mut actions = row().gap(8.0).center_y().child(Button::new("Open log").variant(ButtonVariant::Outline).on_press(|s: &mut Ui| s.open_domod_log()).build(k).key("open-log"));
    if s.daemon.as_ref().is_some_and(|d| d.managed.is_some()) {
        actions = actions.child(Button::new("Restart").variant(ButtonVariant::GhostMuted).on_press(|s: &mut Ui| {
            s.restart_domod();
        }).build(k).key("restart-domod"));
    }
    group(k)
        .key("domod")
        .child(
            row()
                .w_full()
                .gap(12.0)
                .center_y()
                .child(card_head(k, "domod", &format!("The service the agents run in, at {}.", s.sock)))
                .child(Badge::new(label).variant(variant).build(k).key("domod-status")),
        )
        .child(actions)
}

/// Where a key's value comes from, as a badge.
fn key_badge(status: KeyStatus) -> (&'static str, BadgeVariant) {
    match status {
        KeyStatus::Saved => ("Saved", BadgeVariant::Accent),
        KeyStatus::Environment => ("From environment", BadgeVariant::Neutral),
        KeyStatus::Missing | KeyStatus::Other => ("Missing", BadgeVariant::Subtle),
    }
}

fn vault_key(k: &Kit, s: &Ui, name: String, status: Option<KeyStatus>) -> El {
    let c = &k.c;
    let saved = status == Some(KeyStatus::Saved);
    let value = s.settings.key_values.get(&name).cloned().unwrap_or_else(|| rune::TextEdit::new("").secure());
    let (edit, submit, press) = (name.clone(), name.clone(), name.clone());
    let mut actions = row()
        .w_full()
        .gap(8.0)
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
    let mut head = row().w_full().gap(8.0).center_y().child(text(name.clone()).font(k.ty.ui_medium).color(c.text_base).grow(1.0).shrink().truncate());
    if let Some(status) = status {
        let (label, variant) = key_badge(status);
        head = head.child(Badge::new(label).variant(variant).build(k).key(format!("vault-status:{name}")));
    }
    group(k).key(format!("vault:{name}")).child(head).child(actions)
}

/// The summon shortcut: a switch, the chord (recorded in place), and why it isn't registered if it couldn't be.
fn summon(s: &Ui, k: &Kit) -> El {
    let c = &k.c;
    let on = s.summon.enabled;
    let mut block = group(k)
        .key("summon")
        .child(
            row()
                .w_full()
                .gap(12.0)
                .center_y()
                .child(
                    col()
                        .grow(1.0)
                        .shrink()
                        .gap(1.0)
                        .child(text("Summon shortcut").font(k.ty.ui_medium).color(c.text_base))
                        .child(text("From any app, brings Domo forward with the composer focused. Pressed in Domo, it hides the window.").font(k.ty.small).color(c.text_muted).wrap()),
                )
                .child(
                    Switch::new(on)
                        .label("Use a summon shortcut")
                        .hide_label()
                        .standard()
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
        block = block.child(text(why.clone()).key("summon-problem").font(k.ty.small).color(c.danger.fg).wrap());
    }
    block
}

impl Ui {
    fn toggle_role(&mut self, i: usize) {
        let providers = self.settings.providers.clone();
        if let Some(d) = self.settings.draft.as_mut() {
            // Turning a role on starts it where the coder is, a working setup to adjust.
            let template = d.roles.get(1).map(|c| (c.provider.clone(), c.model_id.clone(), c.key_env.text.clone()));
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
