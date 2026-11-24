//! The state behind Agents and the Settings dialog: the one draft both edit, how it maps to `EditableConfig`, where domod's validation
//! errors belong, and the requests to `/settings` and `/settings/keys` (docs/protocol.md §设置).
//!
//! Teammates are keyed by ids held in the draft, never by their names, so a field keeps focus while a
//! teammate is renamed and an error stays on the field it was reported for. Key values live only in the secure field
//! until the Vault's Save takes them out and clears it; they are never part of the draft or the config.

use std::collections::{BTreeMap, HashMap};

use rune::{TextEdit, Tx};
use serde_json::{Value, json};

use crate::api::Answer;
use crate::protocol::{
    CodexAuth, CodexConfig, CodexStatus, CoderRuntime, EditableConfig, ExperimentalConfig, KeyStatus, ModelConfig, Models, PiConfig, PiStatus,
    Provider, SettingsError, SettingsView, TeammateCodexConfig, TeammateConfig, TeammatePiConfig,
};
use crate::ui::Ui;

pub const ROLES: [&str; 3] = Models::ROLES;
pub const CLASSIFIER_ROLE: usize = 2;
pub const MAX_TEAMMATES: usize = 8;
pub const MAX_TEAMMATE_NAME_LEN: usize = 32;

pub struct RoleDraft {
    pub enabled: bool,
    pub provider: String,
    pub model_id: String,
    pub key_env: TextEdit,
    pub thinking: Option<String>,
}

pub struct TeammateDraft {
    pub id: u64,
    pub name: TextEdit,
    pub workspace: Option<String>,
    pub locked: bool,
    pub description: TextEdit,
    pub runtime: CoderRuntime,
    pub pi_model: Option<String>,
    pub pi_thinking: Option<String>,
    pub codex_model: Option<String>,
    pub codex_effort: String,
    pub model_picker: rune_kit::ComboboxState,
}

pub struct Draft {
    pub roles: Vec<RoleDraft>,
    pub teammates: Vec<TeammateDraft>,
    pub coders: i64,
    pub workspaces_dir: TextEdit,
    pub coder_runtime: CoderRuntime,
    /// Shared local `pi --mode rpc` settings (`bin`) and fallback `model`/`thinking`.
    pub pi: PiConfig,
    /// Shared Codex connection settings (`auth`, `apiKeyEnv`, `bin`) and fallback effort.
    pub codex: CodexConfig,
    pub experimental: ExperimentalConfig,
    next_id: u64,
}

/// A text field of the draft, for the view's `on_edit` bindings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FieldRef {
    WorkspacesDir,
    TeammateName(u64),
    TeammateDescription(u64),
}

fn edit(s: &str) -> TextEdit {
    TextEdit::new(s)
}

fn trimmed(e: &TextEdit) -> String {
    e.text.trim().to_owned()
}

/// Matches `isValidTeammateName` in `daemon`: Unicode & spaces allowed, 1-32 chars, no slashes or control chars.
fn is_valid_teammate_name(name: &str) -> bool {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_TEAMMATE_NAME_LEN {
        return false;
    }
    if name == "." || name == ".." {
        return false;
    }
    !name.chars().any(|c| matches!(c, '/' | '\\' | '\u{2028}' | '\u{2029}') || c.is_control())
}

impl Draft {
    pub fn from_config(c: &EditableConfig) -> Draft {
        let mut d = Draft {
            roles: Vec::new(),
            teammates: Vec::new(),
            coders: c.coders,
            workspaces_dir: edit(c.workspaces_dir.as_deref().unwrap_or("")),
            coder_runtime: c.coder_runtime,
            // domod reads `null` and `""` alike as unset.
            pi: PiConfig {
                model: c.pi.model.clone().filter(|m| !m.is_empty()),
                thinking: c.pi.thinking.clone().filter(|t| !t.is_empty()),
                bin: c.pi.bin.clone().filter(|b| !b.is_empty()),
            },
            codex: CodexConfig {
                model: c.codex.model.clone().filter(|m| !m.is_empty()),
                bin: c.codex.bin.clone().filter(|b| !b.is_empty()),
                ..c.codex.clone()
            },
            experimental: c.experimental,
            next_id: 0,
        };
        d.roles = ROLES
            .iter()
            .map(|role| match c.models.get(role) {
                Some(m) => RoleDraft {
                    enabled: true,
                    provider: m.provider.clone(),
                    model_id: m.model_id.clone(),
                    key_env: edit(m.api_key_env.as_deref().unwrap_or("")),
                    thinking: m.thinking.clone().filter(|t| !t.is_empty()),
                },
                None => RoleDraft {
                    enabled: *role != "classifier",
                    provider: String::new(),
                    model_id: String::new(),
                    key_env: edit(""),
                    thinking: None,
                },
            })
            .collect();
        let configured = c.models.domo.is_some();
        let fallback_pi = c.models.coder.as_ref().map(|m| format!("{}/{}", m.provider, m.model_id));
        if let Some(list) = c.teammates.as_ref().filter(|l| !l.is_empty()) {
            for tm in list {
                let id = d.id();
                let legacy_model = tm
                    .model
                    .as_ref()
                    .map(|m| format!("{}/{}", m.provider, m.model_id))
                    .or_else(|| fallback_pi.clone());
                let pi_model = tm
                    .pi
                    .as_ref()
                    .and_then(|x| x.model.clone())
                    .filter(|m| !m.is_empty())
                    .or_else(|| (tm.runtime == CoderRuntime::Pi).then(|| legacy_model.or_else(|| d.pi.model.clone())).flatten());
                let pi_thinking = tm
                    .pi
                    .as_ref()
                    .and_then(|x| x.thinking.clone())
                    .filter(|t| !t.is_empty())
                    .or_else(|| (tm.runtime == CoderRuntime::Pi).then(|| d.pi.thinking.clone()).flatten());
                let codex_model = tm
                    .codex
                    .as_ref()
                    .and_then(|x| x.model.clone())
                    .filter(|m| !m.is_empty())
                    .or_else(|| (tm.runtime == CoderRuntime::Codex).then(|| d.codex.model.clone()).flatten());
                let codex_effort = tm
                    .codex
                    .as_ref()
                    .and_then(|x| x.effort.clone())
                    .filter(|e| !e.is_empty())
                    .unwrap_or_else(|| d.codex.effort.clone());
                d.teammates.push(TeammateDraft {
                    id,
                    name: edit(&tm.name),
                    workspace: tm.workspace.clone(),
                    locked: configured,
                    description: edit(tm.description.as_deref().unwrap_or("")),
                    runtime: tm.runtime,
                    pi_model,
                    pi_thinking,
                    codex_model,
                    codex_effort,
                    model_picker: Default::default(),
                });
            }
        } else {
            let count = c.coders.clamp(1, MAX_TEAMMATES as i64) as usize;
            let prefix = if c.coder_runtime == CoderRuntime::Codex { "codex" } else { "coder" };
            for i in 1..=count {
                let id = d.id();
                d.teammates.push(TeammateDraft {
                    id,
                    name: edit(&format!("{prefix}-{i}")),
                    workspace: None,
                    locked: configured,
                    description: edit(""),
                    runtime: c.coder_runtime,
                    pi_model: (c.coder_runtime == CoderRuntime::Pi).then(|| fallback_pi.clone().or_else(|| d.pi.model.clone())).flatten(),
                    pi_thinking: (c.coder_runtime == CoderRuntime::Pi).then(|| d.pi.thinking.clone()).flatten(),
                    codex_model: d.codex.model.clone(),
                    codex_effort: d.codex.effort.clone(),
                    model_picker: Default::default(),
                });
            }
        }
        d.coders = d.teammates.len() as i64;
        d
    }

    fn id(&mut self) -> u64 {
        self.next_id += 1;
        self.next_id
    }

    pub fn to_config(&self) -> EditableConfig {
        let mut models = Models::default();
        for (role, r) in ROLES.iter().zip(&self.roles) {
            if *role == "coder" {
                continue;
            }
            let set = r.enabled && !(r.provider.is_empty() && r.model_id.is_empty());
            let key_env = trimmed(&r.key_env);
            let thinking = (*role == "domo").then(|| r.thinking.clone().filter(|t| !t.is_empty())).flatten();
            models.set(
                role,
                set.then(|| ModelConfig {
                    provider: r.provider.clone(),
                    model_id: r.model_id.clone(),
                    api_key_env: (!key_env.is_empty()).then_some(key_env),
                    thinking,
                }),
            );
        }
        let teammates: Vec<TeammateConfig> = self
            .teammates
            .iter()
            .map(|tm| {
                let desc = trimmed(&tm.description);
                let description = (!desc.is_empty()).then_some(desc);
                match tm.runtime {
                    CoderRuntime::Pi => {
                        let pi_model = tm.pi_model.clone().filter(|m| !m.is_empty());
                        let pi_thinking = tm.pi_thinking.clone().filter(|t| !t.is_empty());
                        TeammateConfig {
                            name: trimmed(&tm.name),
                            workspace: tm.workspace.clone(),
                            description,
                            runtime: CoderRuntime::Pi,
                            // Always emit `pi` (even as `{}`) so clearing to Default differs from legacy clients omitting `pi`.
                            pi: Some(TeammatePiConfig { model: pi_model, thinking: pi_thinking }),
                            model: None,
                            codex: None,
                        }
                    }
                    CoderRuntime::Codex => TeammateConfig {
                        name: trimmed(&tm.name),
                        workspace: tm.workspace.clone(),
                        description,
                        runtime: CoderRuntime::Codex,
                        pi: None,
                        model: None,
                        codex: Some(TeammateCodexConfig {
                            model: tm.codex_model.clone().filter(|m| !m.is_empty()),
                            effort: Some(tm.codex_effort.clone()),
                        }),
                    },
                }
            })
            .collect();
        let first_runtime = teammates.first().map_or(self.coder_runtime, |t| t.runtime);
        let has_pi_teammate = teammates.iter().any(|t| t.runtime == CoderRuntime::Pi);
        let first_codex = teammates.iter().find(|t| t.runtime == CoderRuntime::Codex);
        let pi = PiConfig {
            model: (!has_pi_teammate).then(|| self.pi.model.clone()).flatten(),
            thinking: (!has_pi_teammate).then(|| self.pi.thinking.clone()).flatten(),
            bin: self.pi.bin.clone(),
        };
        let codex = CodexConfig {
            model: None,
            auth: self.codex.auth,
            api_key_env: self.codex.api_key_env.clone(),
            effort: first_codex
                .and_then(|t| t.codex.as_ref()?.effort.clone())
                .unwrap_or_else(|| self.codex.effort.clone()),
            bin: self.codex.bin.clone(),
        };
        let workspaces_dir = trimmed(&self.workspaces_dir);
        EditableConfig {
            coders: teammates.len() as i64,
            teammates: Some(teammates),
            models,
            workspaces_dir: (!workspaces_dir.is_empty()).then_some(workspaces_dir),
            coder_runtime: first_runtime,
            pi,
            codex,
            experimental: self.experimental,
        }
    }

    /// Each field's path as domod's validation names it, given the names as they are now, and the field it
    /// belongs to (`FieldRef`-like ids that outlive renames).
    pub fn wire_paths(&self) -> Vec<(String, String)> {
        let mut out = vec![
            ("teammates".to_owned(), "teammates".to_owned()),
            ("coders".to_owned(), "teammates".to_owned()),
            ("coderRuntime".to_owned(), "teammates".to_owned()),
            ("workspacesDir".to_owned(), "workspacesDir".to_owned()),
        ];
        for (i, tm) in self.teammates.iter().enumerate() {
            let id = tm.id;
            out.push((format!("teammates.{i}"), format!("teammate:{id}:name")));
            out.push((format!("teammates.{i}.name"), format!("teammate:{id}:name")));
            out.push((format!("teammates.{i}.description"), format!("teammate:{id}:description")));
            out.push((format!("teammates.{i}.runtime"), format!("teammate:{id}:runtime")));
            out.push((format!("teammates.{i}.pi.model"), format!("teammate:{id}:pi.model")));
            out.push((format!("teammates.{i}.pi.thinking"), format!("teammate:{id}:pi.thinking")));
            out.push((format!("teammates.{i}.model"), format!("teammate:{id}:pi.model")));
            out.push((format!("teammates.{i}.model.provider"), format!("teammate:{id}:pi.model")));
            out.push((format!("teammates.{i}.model.modelId"), format!("teammate:{id}:pi.model")));
            out.push((format!("teammates.{i}.model.apiKeyEnv"), format!("teammate:{id}:pi.model")));
            out.push((format!("teammates.{i}.codex.model"), format!("teammate:{id}:codex.model")));
            out.push((format!("teammates.{i}.codex.effort"), format!("teammate:{id}:codex.effort")));
        }
        // Pi and Codex shared CLI status/paths live under their shared status cards.
        for (path, field) in [
            ("pi", "teammates"),
            ("pi.model", "pi.model"),
            ("pi.thinking", "pi.thinking"),
            ("pi.bin", "teammates"),
            ("codex", "teammates"),
            ("codex.model", "codex.model"),
            ("codex.effort", "codex.effort"),
            ("codex.auth", "codex.auth"),
            ("codex.apiKeyEnv", "codex.auth"),
            ("codex.bin", "teammates"),
        ] {
            out.push((path.to_owned(), field.to_owned()));
        }
        for (i, role) in ROLES.iter().enumerate() {
            // The key variable follows the provider and has no field of its own: its complaints go under the provider.
            out.push((format!("models.{role}"), format!("role:{i}:provider")));
            out.push((format!("models.{role}.modelId"), format!("role:{i}:model")));
            out.push((format!("models.{role}.thinking"), format!("role:{i}:thinking")));
        }
        out
    }

    /// Problems domod would reject before saving: blank/invalid/reserved/duplicate teammate names,
    /// and an emptied workspaces folder.
    pub fn local_errors(&self) -> Vec<(String, String)> {
        let mut out = Vec::new();
        if trimmed(&self.workspaces_dir).is_empty() {
            out.push(("workspacesDir".to_owned(), "required".to_owned()));
        }
        let mut seen_tm = HashMap::new();
        for tm in &self.teammates {
            let name = trimmed(&tm.name);
            if name.is_empty() {
                out.push((format!("teammate:{}:name", tm.id), "required".to_owned()));
            } else if name.eq_ignore_ascii_case("domo") {
                out.push((format!("teammate:{}:name", tm.id), "reserved name".to_owned()));
            } else if !is_valid_teammate_name(&name) {
                out.push((
                    format!("teammate:{}:name", tm.id),
                    "1-32 characters, no slashes or control characters".to_owned(),
                ));
            } else if seen_tm.insert(name.to_lowercase(), tm.id).is_some() {
                out.push((format!("teammate:{}:name", tm.id), "already used by another teammate".to_owned()));
            }
        }
        out
    }

    pub fn add_teammate(&mut self, _providers: &[Provider]) {
        if self.teammates.len() >= MAX_TEAMMATES {
            return;
        }
        let id = self.id();
        let (runtime, pi_model, pi_thinking, codex_model, codex_effort) = match self.teammates.last() {
            Some(t) => (
                t.runtime,
                if t.runtime == CoderRuntime::Pi { t.pi_model.clone() } else { self.pi.model.clone() },
                if t.runtime == CoderRuntime::Pi { t.pi_thinking.clone() } else { self.pi.thinking.clone() },
                t.codex_model.clone(),
                t.codex_effort.clone(),
            ),
            None => (
                CoderRuntime::Pi,
                self.pi.model.clone(),
                self.pi.thinking.clone(),
                self.codex.model.clone(),
                self.codex.effort.clone(),
            ),
        };
        let prefix = if runtime == CoderRuntime::Codex { "codex" } else { "coder" };
        let existing: std::collections::HashSet<String> = self.teammates.iter().map(|t| trimmed(&t.name).to_lowercase()).collect();
        let name = (1..).map(|n| format!("{prefix}-{n}")).find(|cand| !existing.contains(&cand.to_lowercase())).unwrap();
        self.teammates.push(TeammateDraft {
            id,
            name: edit(&name),
            workspace: None,
            locked: false,
            description: edit(""),
            runtime,
            pi_model,
            pi_thinking,
            codex_model,
            codex_effort,
            model_picker: Default::default(),
        });
        self.coders = self.teammates.len() as i64;
    }

    pub fn remove_teammate(&mut self, id: u64) {
        if self.teammates.len() <= 1 {
            return;
        }
        self.teammates.retain(|t| t.id != id);
        self.coders = self.teammates.len() as i64;
    }

    pub fn get(&self, f: FieldRef) -> Option<&TextEdit> {
        let tm = |id: u64| self.teammates.iter().find(|t| t.id == id);
        match f {
            FieldRef::WorkspacesDir => Some(&self.workspaces_dir),
            FieldRef::TeammateName(id) => tm(id).map(|t| &t.name),
            FieldRef::TeammateDescription(id) => tm(id).map(|t| &t.description),
        }
    }

    pub fn field(&mut self, f: FieldRef) -> Option<&mut TextEdit> {
        fn tm(d: &mut Draft, id: u64) -> Option<&mut TeammateDraft> {
            d.teammates.iter_mut().find(|t| t.id == id)
        }
        match f {
            FieldRef::WorkspacesDir => Some(&mut self.workspaces_dir),
            FieldRef::TeammateName(id) => tm(self, id).filter(|t| !t.locked).map(|t| &mut t.name),
            FieldRef::TeammateDescription(id) => tm(self, id).map(|t| &mut t.description),
        }
    }
}

/// Where each validation error goes: under the field whose path is the longest match for it (equal, or a prefix
/// ending at a `.`), else into the banner.
pub fn place(errors: &[SettingsError], paths: &[(String, String)]) -> (HashMap<String, Vec<String>>, Vec<String>) {
    let mut fields: HashMap<String, Vec<String>> = HashMap::new();
    let mut banner = Vec::new();
    for e in errors {
        let best = paths
            .iter()
            .filter(|(p, _)| e.path == *p || e.path.strip_prefix(p.as_str()).is_some_and(|rest| rest.starts_with('.')))
            .max_by_key(|(p, _)| p.len());
        match best {
            Some((_, field)) => fields.entry(field.clone()).or_default().push(e.message.clone()),
            None => banner.push(format!("{}: {}", e.path, e.message)),
        }
    }
    (fields, banner)
}

/// What a write did, as a toast says it: what happened, and what's left to do about it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Notice {
    pub title: String,
    pub detail: Option<String>,
}

/// How long a notice with nothing left to do stays up.
pub const NOTICE_MS: f64 = 5_000.0;

/// The Settings dialog's categories, in the order its list shows them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Category {
    #[default]
    General,
    Computer,
    Vault,
}

impl Category {
    pub const ALL: [Category; 3] = [Category::General, Category::Computer, Category::Vault];

    pub fn label(self) -> &'static str {
        match self {
            Category::General => "General",
            Category::Computer => "Computer",
            Category::Vault => "Vault",
        }
    }

    /// For element keys: `settings-cat:<id>`.
    pub fn id(self) -> &'static str {
        match self {
            Category::General => "general",
            Category::Computer => "computer",
            Category::Vault => "vault",
        }
    }
}

/// Where a field is edited: agent models and the teammates pool on Agents, workspaces in Settings → Computer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Surface {
    Agents,
    Settings(Category),
}

pub fn surface(field: &str) -> Surface {
    if field == "workspacesDir" {
        Surface::Settings(Category::Computer)
    } else {
        Surface::Agents
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Load {
    #[default]
    Idle,
    Loading,
    Failed(String),
    Ready,
}

/// What `GET /pi` said last. A domod without the endpoint leaves it `Idle`: nothing to show.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum PiCheck {
    #[default]
    Idle,
    Checking,
    Done(PiStatus),
    Failed(String),
}

/// What `GET /codex` said last. A domod without the endpoint (older, or in setup) leaves it `Idle`: nothing to show.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum CodexCheck {
    #[default]
    Idle,
    Checking,
    Done(CodexStatus),
    Failed(String),
}

#[derive(Default)]
pub struct Settings {
    pub load: Load,
    pub providers: Vec<Provider>,
    pub keys: BTreeMap<String, KeyStatus>,
    /// The config as domod has it (normalised through a draft, so an untouched draft compares equal).
    pub baseline: Option<EditableConfig>,
    pub draft: Option<Draft>,
    /// Messages under fields, by field id (`teammate:<id>:name`, `role:<i>:model`, …).
    pub errors: HashMap<String, Vec<String>>,
    /// Refusals no field shows, from the last write: an error toast until it's closed or the next write.
    pub banner: Vec<String>,
    /// What the last write did: a toast.
    pub notice: Option<Notice>,
    /// When a notice with nothing left to do leaves by itself (ms since the epoch).
    pub notice_until: Option<f64>,
    /// A saved change waits for domod to restart; later changes that apply at once don't settle it.
    pub restart_pending: bool,
    /// The user requested a restart after the last queued or running task finishes.
    pub restart_scheduled: bool,
    /// Closing the scheduled-restart toast leaves the request active on the Computer card.
    pub restart_toast_hidden: bool,
    /// Why domod is in setup mode, from `/state`; none once it runs its agents.
    pub setup: Option<String>,
    pub saving: bool,
    /// The Vault's secure fields, by key name. Cleared when their value is sent.
    pub key_values: HashMap<String, TextEdit>,
    pub pi: PiCheck,
    /// Which `GET /pi` the status waits for: a check made after a save replaces one still out.
    pi_asked: u64,
    pub codex: CodexCheck,
    /// Which `GET /codex` the status waits for: a check made after a save replaces one still out, whose answer is stale.
    codex_asked: u64,
    /// Where an edit to a field that no longer exists goes.
    scratch: TextEdit,
}

fn normalise(c: &EditableConfig) -> EditableConfig {
    Draft::from_config(c).to_config()
}

/// The reason in a reply that isn't a success: `{error}`, `{errors}` or the status alone.
fn reason(status: u16, body: &Value) -> String {
    if let Some(e) = body["error"].as_str() {
        return e.to_owned();
    }
    match body {
        Value::String(s) if !s.trim().is_empty() => format!("HTTP {status}: {}", s.trim()),
        _ => format!("HTTP {status}"),
    }
}

impl Settings {
    pub fn dirty(&self) -> bool {
        match (&self.draft, &self.baseline) {
            (Some(d), Some(b)) => d.to_config() != *b,
            _ => false,
        }
    }

    pub fn field(&mut self, f: FieldRef) -> &mut TextEdit {
        match self.draft.as_mut().and_then(|d| d.field(f)) {
            Some(e) => e,
            None => &mut self.scratch,
        }
    }

    /// A copy of a field for the view to draw (the draft keeps the one edits go to).
    pub fn get(&self, f: FieldRef) -> TextEdit {
        self.draft.as_ref().and_then(|d| d.get(f)).cloned().unwrap_or_else(|| TextEdit::new(""))
    }

    pub fn key_value(&mut self, name: &str) -> &mut TextEdit {
        self.key_values.entry(name.to_owned()).or_insert_with(|| TextEdit::new("").secure())
    }

    /// Every key the Vault lists: those domod reports, Domo's front-of-house keys, and Codex's when using an API key.
    pub fn vault(&self) -> Vec<(String, Option<KeyStatus>)> {
        let mut out: BTreeMap<String, Option<KeyStatus>> = self.keys.iter().map(|(n, s)| (n.clone(), Some(*s))).collect();
        for role in [0, CLASSIFIER_ROLE] {
            if self.draft.as_ref().is_some_and(|d| d.roles.get(role).is_some_and(|r| r.enabled))
                && let Some((name, status)) = self.key_status(role)
            {
                out.insert(name, Some(status));
            }
        }
        if let Some((name, status)) = self.codex_key() {
            out.insert(name, status);
        }
        out.into_iter().collect()
    }

    /// Lines at the top for errors under fields, which may be scrolled out of sight or on the other surface.
    pub fn attention(&self, here: Surface) -> Vec<String> {
        let fields = |n: usize| if n == 1 { "1 field needs".to_owned() } else { format!("{n} fields need") };
        let surfaces = std::iter::once(Surface::Agents).chain(Category::ALL.map(Surface::Settings));
        let mut out = Vec::new();
        for there in surfaces {
            let n = self.errors_on(there);
            if n == 0 {
                continue;
            }
            out.push(match (there == here, there, here) {
                (true, ..) => format!("{} attention below.", fields(n)),
                (false, Surface::Agents, _) => format!("{} attention on Agents.", fields(n)),
                (false, Surface::Settings(c), Surface::Settings(_)) => format!("{} attention in {}.", fields(n), c.label()),
                (false, Surface::Settings(c), Surface::Agents) => format!("{} attention in Settings → {}.", fields(n), c.label()),
            });
        }
        out
    }

    pub fn errors_on(&self, there: Surface) -> usize {
        self.errors.keys().filter(|f| surface(f) == there).count()
    }

    pub fn errors_for(&self, field: &str) -> &[String] {
        self.errors.get(field).map_or(&[], Vec::as_slice)
    }

    pub fn provider(&self, id: &str) -> Option<&Provider> {
        self.providers.iter().find(|p| p.id == id)
    }

    /// Takes in a `/settings` reply. A draft with unsaved edits is kept (still backfilling server-assigned workspaces);
    /// otherwise it follows domod.
    pub fn loaded(&mut self, view: SettingsView) {
        let keep = self.draft.is_some() && self.dirty();
        self.providers = view.providers;
        self.keys = view.keys;
        if keep {
            if let Some(d) = self.draft.as_mut()
                && let Some(loaded_ts) = view.config.teammates.as_ref()
            {
                let configured = view.config.models.domo.is_some();
                for tm in &mut d.teammates {
                    if let Some(server) = loaded_ts.iter().find(|l| l.name.trim() == tm.name.text.trim()) {
                        tm.locked = configured;
                        if tm.workspace.is_none() {
                            tm.workspace = server.workspace.clone();
                        }
                    }
                }
            }
        } else {
            self.draft = Some(Draft::from_config(&view.config));
        }
        self.baseline = Some(normalise(&view.config));
        self.load = Load::Ready;
    }

    /// The status of the key a role reads, if it names one.
    pub fn key_status(&self, role: usize) -> Option<(String, KeyStatus)> {
        let r = self.draft.as_ref()?.roles.get(role)?;
        let name = trimmed(&r.key_env);
        let name = if name.is_empty() { self.provider(&r.provider)?.key_env.clone() } else { name };
        if name.is_empty() {
            return None;
        }
        let status = self.keys.get(&name).copied().unwrap_or(KeyStatus::Missing);
        Some((name, status))
    }

    pub fn has_pi(&self) -> bool {
        self.draft.as_ref().is_some_and(|d| d.teammates.iter().any(|t| t.runtime == CoderRuntime::Pi))
    }

    pub fn has_codex(&self) -> bool {
        self.draft.as_ref().is_some_and(|d| d.teammates.iter().any(|t| t.runtime == CoderRuntime::Codex))
    }

    /// The key Codex reads when a teammate runs on it with an API key, and its status once domod reports one.
    pub fn codex_key(&self) -> Option<(String, Option<KeyStatus>)> {
        let d = self.draft.as_ref()?;
        let name = d.codex.api_key_env.trim();
        if !self.has_codex() || d.codex.auth != CodexAuth::ApiKey || name.is_empty() {
            return None;
        }
        Some((name.to_owned(), self.keys.get(name).copied()))
    }

    pub fn on_codex(&self) -> bool {
        self.has_codex()
    }

    pub fn choose_provider(&mut self, role: usize, provider: &str) {
        let Some(p) = self.provider(provider).cloned() else { return };
        let Some(r) = self.draft.as_mut().and_then(|d| d.roles.get_mut(role)) else { return };
        if r.provider == provider {
            return;
        }
        r.provider = provider.to_owned();
        if !p.models.contains(&r.model_id) {
            r.model_id = p.models.first().cloned().unwrap_or_default();
        }
        r.key_env = TextEdit::new(&p.key_env);
    }

    /// Flips the experimental MCP access switch in the draft; Save sends it like any other field.
    pub fn toggle_mcp(&mut self) {
        if let Some(d) = self.draft.as_mut() {
            d.experimental.mcp = !d.experimental.mcp;
        }
    }

    /// Toggles the optional bash safety classifier model; pre-fills from Domo or the first provider when enabled.
    pub fn toggle_classifier(&mut self) {
        let Some(cls) = self.draft.as_ref().and_then(|d| d.roles.get(CLASSIFIER_ROLE)) else { return };
        if cls.enabled {
            if let Some(cls) = self.draft.as_mut().and_then(|d| d.roles.get_mut(CLASSIFIER_ROLE)) {
                cls.enabled = false;
            }
            self.errors.retain(|k, _| !k.starts_with(&format!("role:{CLASSIFIER_ROLE}:")));
            return;
        }
        let prefill = if cls.provider.is_empty() {
            let domo = self.draft.as_ref().and_then(|d| d.roles.first()).filter(|r| !r.provider.is_empty()).map(|r| {
                let key_env = if r.key_env.text.trim().is_empty() {
                    self.provider(&r.provider).map(|p| p.key_env.clone()).unwrap_or_default()
                } else {
                    r.key_env.text.trim().to_owned()
                };
                (r.provider.clone(), r.model_id.clone(), key_env)
            });
            domo.or_else(|| {
                self.providers
                    .first()
                    .map(|p| (p.id.clone(), p.models.first().cloned().unwrap_or_default(), p.key_env.clone()))
            })
        } else {
            None
        };
        if let Some(cls) = self.draft.as_mut().and_then(|d| d.roles.get_mut(CLASSIFIER_ROLE)) {
            cls.enabled = true;
            if let Some((provider, model_id, key_env)) = prefill {
                cls.provider = provider;
                cls.model_id = model_id;
                cls.key_env = TextEdit::new(&key_env);
            }
        }
    }
}

impl Ui {
    /// Opens the Settings dialog over the page, where it was left, and fetches what domod has (a draft with edits
    /// survives).
    pub fn open_settings(&mut self) {
        self.open_settings_at(self.settings_open.unwrap_or(self.settings_category));
    }

    pub fn open_settings_at(&mut self, category: Category) {
        if self.settings_open.is_none() {
            self.refresh_settings();
        }
        self.close_popovers();
        self.settings_open = Some(category);
        self.settings_category = category;
    }

    pub fn close_settings(&mut self) {
        self.close_popovers();
        self.settings_open = None;
    }

    /// The lists open over the page or the dialog, which go with whatever they opened from.
    fn close_popovers(&mut self) {
        self.open_select = None;
        for p in &mut self.model_pickers {
            p.close();
        }
        if let Some(d) = self.settings.draft.as_mut() {
            for tm in &mut d.teammates {
                tm.model_picker.close();
            }
        }
        self.scratch_model_picker.close();
    }

    /// Shows the Agents page, which edits the same draft.
    pub fn open_agents(&mut self) {
        self.show(crate::ui::Page::Agents);
        self.refresh_settings();
        if self.settings.has_pi() {
            self.check_pi();
        }
        if self.settings.has_codex() {
            self.check_codex();
        }
    }

    /// Picks what runs a teammate; picking Pi or Codex probes the corresponding local CLI status when needed.
    pub fn set_teammate_runtime(&mut self, id: u64, runtime: CoderRuntime) {
        let had_pi = self.settings.has_pi();
        let had_codex = self.settings.has_codex();
        let Some(d) = self.settings.draft.as_mut() else { return };
        let shared_pi_model = d.pi.model.clone();
        let shared_pi_thinking = d.pi.thinking.clone();
        let Some(tm) = d.teammates.iter_mut().find(|t| t.id == id) else { return };
        let picked = tm.runtime != runtime;
        tm.runtime = runtime;
        if picked {
            if runtime == CoderRuntime::Pi {
                if tm.pi_model.is_none() {
                    tm.pi_model = shared_pi_model;
                }
                if tm.pi_thinking.is_none() {
                    tm.pi_thinking = shared_pi_thinking;
                }
            }
            match runtime {
                CoderRuntime::Pi => {
                    if !had_pi || !matches!(self.settings.pi, PiCheck::Done(_)) {
                        self.check_pi();
                    }
                }
                CoderRuntime::Codex => {
                    if !had_codex || !matches!(self.settings.codex, CodexCheck::Done(_)) {
                        self.check_codex();
                    }
                }
            }
        }
    }

    /// Asks domod about the local `pi` CLI, unless a check is already in flight.
    pub fn check_pi(&mut self) {
        if self.settings.pi != PiCheck::Checking {
            self.recheck_pi();
        }
    }

    fn recheck_pi(&mut self) {
        self.settings.pi_asked += 1;
        let asked = self.settings.pi_asked;
        self.settings.pi = PiCheck::Checking;
        self.api.call("GET", "/pi", None, Box::new(move |ui: &mut Ui, answer: Answer, _: &mut Tx| {
            if ui.settings.pi_asked != asked {
                return;
            }
            ui.settings.pi = match answer {
                Ok((200, body)) => match serde_json::from_value::<PiStatus>(body) {
                    Ok(status) => PiCheck::Done(status),
                    Err(e) => PiCheck::Failed(format!("domod sent a Pi status this window can't read: {e}")),
                },
                Ok((404, _)) => PiCheck::Idle,
                Ok((status, body)) => PiCheck::Failed(reason(status, &body)),
                Err(e) => PiCheck::Failed(e),
            };
        }));
    }

    /// Asks domod about the Codex CLI, unless it is being asked already.
    pub fn check_codex(&mut self) {
        if self.settings.codex != CodexCheck::Checking {
            self.recheck_codex();
        }
    }

    /// Asks again after a write that changes what Codex runs with, setting aside any answer still to come.
    fn recheck_codex(&mut self) {
        self.settings.codex_asked += 1;
        let asked = self.settings.codex_asked;
        self.settings.codex = CodexCheck::Checking;
        self.api.call("GET", "/codex", None, Box::new(move |ui: &mut Ui, answer: Answer, _: &mut Tx| {
            if ui.settings.codex_asked != asked {
                return;
            }
            ui.settings.codex = match answer {
                Ok((200, body)) => match serde_json::from_value::<CodexStatus>(body) {
                    Ok(status) => CodexCheck::Done(status),
                    Err(e) => CodexCheck::Failed(format!("domod sent a Codex status this window can't read: {e}")),
                },
                Ok((404, _)) => CodexCheck::Idle,
                Ok((status, body)) => CodexCheck::Failed(reason(status, &body)),
                Err(e) => CodexCheck::Failed(e),
            };
        }));
    }

    fn refresh_settings(&mut self) {
        if self.settings.load != Load::Loading {
            self.load_settings();
        }
    }

    pub fn load_settings(&mut self) {
        if self.settings.load != Load::Ready {
            self.settings.load = Load::Loading;
        }
        self.api.call("GET", "/settings", None, Box::new(|ui: &mut Ui, answer: Answer, _: &mut Tx| match answer {
            Ok((200, body)) => match serde_json::from_value::<SettingsView>(body) {
                Ok(view) => {
                    ui.settings.loaded(view);
                    if ui.page == crate::ui::Page::Agents {
                        if ui.settings.has_pi() && ui.settings.pi == PiCheck::Idle {
                            ui.check_pi();
                        }
                        if ui.settings.on_codex() && ui.settings.codex == CodexCheck::Idle {
                            ui.check_codex();
                        }
                    }
                }
                Err(e) => ui.settings.load = Load::Failed(format!("domod sent settings this window can't read: {e}")),
            },
            Ok((status, body)) => ui.settings.load = Load::Failed(reason(status, &body)),
            Err(e) => ui.settings.load = Load::Failed(e),
        }));
    }

    pub fn save_settings(&mut self) {
        let s = &mut self.settings;
        let Some(draft) = &s.draft else { return };
        if s.saving || !s.dirty() {
            return;
        }
        s.notice = None;
        s.notice_until = None;
        s.banner.clear();
        s.errors.clear();
        let local = draft.local_errors();
        if !local.is_empty() {
            for (field, message) in local {
                s.errors.entry(field).or_default().push(message);
            }
            return;
        }
        let sent = draft.to_config();
        let had_pi = s.baseline.as_ref().is_some_and(|b| {
            b.teammates
                .as_ref()
                .map_or(b.coder_runtime == CoderRuntime::Pi, |ts| ts.iter().any(|t| t.runtime == CoderRuntime::Pi))
        });
        let has_pi = sent.teammates.as_ref().is_some_and(|ts| ts.iter().any(|t| t.runtime == CoderRuntime::Pi));
        let pi_changed = s.baseline.as_ref().is_none_or(|b| (had_pi, &b.pi.bin) != (has_pi, &sent.pi.bin));
        let had_codex = s.baseline.as_ref().is_some_and(|b| {
            b.teammates
                .as_ref()
                .map_or(b.coder_runtime == CoderRuntime::Codex, |ts| ts.iter().any(|t| t.runtime == CoderRuntime::Codex))
        });
        let has_codex = sent.teammates.as_ref().is_some_and(|ts| ts.iter().any(|t| t.runtime == CoderRuntime::Codex));
        let codex_changed = s.baseline.as_ref().is_none_or(|b| {
            (had_codex, b.codex.auth, &b.codex.api_key_env, &b.codex.bin)
                != (has_codex, sent.codex.auth, &sent.codex.api_key_env, &sent.codex.bin)
        });
        // Errors and locked-name confirmations apply only to the snapshot actually submitted.
        let paths = draft.wire_paths();
        let saved_teammates: HashMap<u64, String> = draft.teammates.iter().map(|t| (t.id, trimmed(&t.name))).collect();
        let configured = sent.models.domo.is_some();
        let had_classifier = s.baseline.as_ref().is_some_and(|b| b.models.classifier.is_some());
        s.saving = true;
        let mut body = serde_json::to_value(&sent).expect("config serialises");
        if had_classifier && sent.models.classifier.is_none() {
            body["models"]["classifier"] = Value::Null;
        }
        self.api.call("PUT", "/settings", Some(body), Box::new(move |ui: &mut Ui, answer: Answer, _: &mut Tx| {
            ui.settings.saving = false;
            if let Ok((200, body)) = &answer {
                ui.settings.baseline = Some(sent);
                if configured && let Some(d) = ui.settings.draft.as_mut() {
                    for tm in &mut d.teammates {
                        if saved_teammates.get(&tm.id).is_some_and(|name| *name == trimmed(&tm.name)) {
                            tm.locked = true;
                        }
                    }
                }
                ui.written("Saved", body, true);
                if pi_changed {
                    if has_pi { ui.recheck_pi() } else { ui.settings.pi = PiCheck::Idle }
                }
                if codex_changed {
                    // Off Codex, the status waits for the next pick of it.
                    if has_codex { ui.recheck_codex() } else { ui.settings.codex = CodexCheck::Idle }
                }
                // For what only domod knows after a save, such as the status of a key it now reads.
                ui.load_settings();
                return;
            }
            let s = &mut ui.settings;
            match answer {
                Ok((200, _)) => unreachable!("handled above"),
                Ok((400, body)) if body.get("errors").is_some() => {
                    let errors: Vec<SettingsError> = serde_json::from_value(body["errors"].clone()).unwrap_or_default();
                    let (fields, banner) = place(&errors, &paths);
                    s.errors = fields;
                    s.banner = banner;
                }
                Ok((status, body)) => s.banner = vec![reason(status, &body)],
                Err(e) => s.banner = vec![e],
            }
        }));
    }

    /// Says how a write took effect. domod applies most changes as it runs; one it can't (more coders, say) needs a
    /// restart, which this window does itself on Save (`auto`) unless tasks are running and would stop with it.
    fn written(&mut self, done: &str, body: &Value, auto: bool) {
        let restart = body.get("restartRequired").and_then(Value::as_bool).unwrap_or(true) || self.settings.restart_pending;
        let busy = self.model.tasks_running();
        self.settings.restart_pending = restart;
        let detail = if !restart {
            None
        } else if busy {
            Some("Restart domod to apply; the running tasks stop with it.")
        } else if auto && self.restart_domod() {
            Some("Restarting domod…")
        } else {
            Some("Restart domod to apply.")
        };
        self.settings.notice = Some(Notice { title: done.to_owned(), detail: detail.map(str::to_owned) });
        self.time_notice();
    }

    /// A notice that leaves the user nothing to do (no restart still owed) leaves by itself after [`NOTICE_MS`]; one
    /// that does stays until it's closed.
    pub fn time_notice(&mut self) {
        self.settings.notice_until = (!self.settings.restart_pending).then(|| crate::shell::now_ms() + NOTICE_MS);
    }

    /// Takes down a notice whose time is up (true when it did), or wakes the window when it will be.
    pub fn poll_notice_at(&mut self, now_ms: f64, tx: &mut rune::Tx) -> bool {
        let Some(until) = self.settings.notice_until else { return false };
        if now_ms >= until {
            self.settings.notice = None;
            self.settings.notice_until = None;
            return true;
        }
        tx.wake_after(std::time::Duration::from_millis((until - now_ms).ceil() as u64));
        false
    }

    pub fn poll_notice(&mut self, tx: &mut rune::Tx) -> bool {
        self.poll_notice_at(crate::shell::now_ms(), tx)
    }

    /// Sends the typed value for a key and clears the field at once: the request is the only copy.
    pub fn save_key(&mut self, name: &str) {
        // If a front role reads its provider's default variable, pin that variable name explicitly when saving it.
        for role in [0, CLASSIFIER_ROLE] {
            let reads = self.settings.key_status(role).is_some_and(|(n, _)| n == name);
            if let Some(r) = self.settings.draft.as_mut().and_then(|d| d.roles.get_mut(role))
                && r.enabled
                && reads
                && r.key_env.text.trim().is_empty()
            {
                r.key_env = TextEdit::new(name);
            }
        }
        let Some(field) = self.settings.key_values.get_mut(name) else { return };
        let value = field.text.trim().to_owned();
        field.clear();
        if value.is_empty() {
            return;
        }
        self.put_key(name.to_owned(), value);
    }

    /// Removes a saved key from domod's env file.
    pub fn remove_key(&mut self, name: &str) {
        if self.settings.keys.get(name) == Some(&KeyStatus::Saved) {
            self.put_key(name.to_owned(), String::new());
        }
    }

    fn put_key(&mut self, name: String, value: String) {
        self.settings.notice = None;
        self.settings.notice_until = None;
        self.settings.banner.clear();
        let removed = value.is_empty();
        let body = json!({ "name": name, "value": value });
        self.api.call("PUT", "/settings/keys", Some(body), Box::new(move |ui: &mut Ui, answer: Answer, _: &mut Tx| match answer {
            Ok((200, body)) => {
                let verb = if removed { "removed" } else { "saved" };
                ui.written(&format!("{name} {verb}"), &body, false);
                if ui.settings.codex_key().is_some_and(|(key, _)| key == name) {
                    ui.recheck_codex();
                }
                ui.load_settings();
            }
            Ok((status, body)) => ui.settings.banner = vec![format!("{name}: {}", reason(status, &body))],
            Err(e) => ui.settings.banner = vec![e],
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> SettingsView {
        serde_json::from_str(include_str!("../fixtures/settings.json")).unwrap()
    }

    fn err(path: &str, message: &str) -> SettingsError {
        SettingsError { path: path.into(), message: message.into() }
    }

    #[test]
    fn an_untouched_draft_is_clean_and_an_edit_undone_is_clean_again() {
        let mut s = Settings::default();
        s.loaded(fixture());
        assert!(!s.dirty());

        s.draft.as_mut().unwrap().field(FieldRef::WorkspacesDir).unwrap().replace_text("/tmp/ws");
        assert!(s.dirty());
        s.draft.as_mut().unwrap().field(FieldRef::WorkspacesDir).unwrap().replace_text("/Users/me/.domo-workspaces");
        assert!(!s.dirty(), "typing the old value back leaves nothing to save");

        let t1 = s.draft.as_ref().unwrap().teammates[0].id;
        s.draft.as_mut().unwrap().field(FieldRef::TeammateDescription(t1)).unwrap().replace_text("  Backend  ");
        assert!(s.dirty());
        s.draft.as_mut().unwrap().field(FieldRef::TeammateDescription(t1)).unwrap().replace_text("   ");
        assert!(!s.dirty(), "whitespace-only description is dropped like none");

        let providers = s.providers.clone();
        s.draft.as_mut().unwrap().add_teammate(&providers);
        assert!(s.dirty());
    }

    #[test]
    fn a_reload_keeps_unsaved_edits_and_follows_domod_otherwise() {
        let mut s = Settings::default();
        s.loaded(fixture());
        let providers = s.providers.clone();
        s.draft.as_mut().unwrap().add_teammate(&providers);
        s.loaded(fixture());
        assert_eq!(s.draft.as_ref().unwrap().teammates.len(), 3, "leaving and coming back keeps the draft");

        let mut s = Settings::default();
        s.loaded(fixture());
        let mut changed = fixture();
        changed.config.coders = 3;
        changed.config.teammates = None;
        s.loaded(changed);
        assert_eq!(s.draft.as_ref().unwrap().teammates.len(), 3);
        assert_eq!(s.draft.as_ref().unwrap().teammates[2].name.text, "coder-3");
    }

    #[test]
    fn an_emptied_key_variable_round_trips_as_domod_expects() {
        let mut s = Settings::default();
        s.loaded(fixture());
        let d = s.draft.as_mut().unwrap();
        d.roles[0].key_env.replace_text("  ");
        let c = d.to_config();
        assert_eq!(c.models.domo.as_ref().unwrap().api_key_env, None, "an empty variable means the provider's default");
    }

    #[test]
    fn a_first_runs_reply_loads_into_an_empty_draft_and_ignores_legacy_fields() {
        let view: SettingsView = serde_json::from_value(json!({
            "config": { "repos": { "app": { "path": "/a" } }, "coders": 2, "models": {} },
            "keys": {},
            "providers": [{ "id": "amazon-bedrock", "models": ["amazon.nova-lite-v1:0"], "keyEnv": "AMAZON_BEDROCK_API_KEY" }]
        }))
        .unwrap();
        let d = Draft::from_config(&view.config);
        assert_eq!(d.coders, 2);
        assert_eq!(d.teammates.len(), 2);
        assert!(d.teammates.iter().all(|t| !t.locked), "first-run teammates stay unlocked so user can name them before first save");
    }

    #[test]
    fn errors_land_on_the_field_they_name() {
        let view: SettingsView = serde_json::from_value(json!({
            "config": { "coders": 9, "models": {} }
        }))
        .unwrap();
        let d = Draft::from_config(&view.config);
        let t0 = d.teammates[0].id;
        let (fields, banner) = place(
            &[
                err("workspacesDir", "must be outside ~/.domo"),
                err("models.coder", "required"),
                err("models.domo.apiKeyEnv", "not a variable name"),
                err("coders", "between 1 and 8"),
                err("teammates.0.name", "reserved name"),
                err("teammates.0.description", "a string"),
                err("teammates.0.pi.model", "a model name"),
                err("teammates.0.pi.thinking", "invalid thinking level"),
                err("rollover.maxTokens", "unknown"),
            ],
            &d.wire_paths(),
        );
        assert_eq!(fields["workspacesDir"], ["must be outside ~/.domo"]);
        assert_eq!(fields["role:1:provider"], ["required"]);
        assert_eq!(fields["role:0:provider"], ["not a variable name"], "the key variable goes with the provider");
        assert_eq!(fields["teammates"], ["between 1 and 8"]);
        assert_eq!(fields[&format!("teammate:{t0}:name")], ["reserved name"]);
        assert_eq!(fields[&format!("teammate:{t0}:description")], ["a string"]);
        assert_eq!(fields[&format!("teammate:{t0}:pi.model")], ["a model name"]);
        assert_eq!(fields[&format!("teammate:{t0}:pi.thinking")], ["invalid thinking level"]);
        assert_eq!(banner, ["rollover.maxTokens: unknown"], "a path no field shows goes in the banner");
    }

    #[test]
    fn legacy_pi_teammate_model_maps_to_pi_model_and_preserves_pi_bin() {
        let view: SettingsView = serde_json::from_value(json!({
            "config": {
                "teammates": [{ "name": "coder-1", "runtime": "pi", "model": { "provider": "deepseek", "modelId": "deepseek-flash" } }],
                "models": { "domo": { "provider": "deepseek", "modelId": "deepseek-flash" } },
                "pi": { "bin": "/Users/me/.local/bin/pi" }
            }
        }))
        .unwrap();
        let d = Draft::from_config(&view.config);
        assert_eq!(d.teammates[0].pi_model.as_deref(), Some("deepseek/deepseek-flash"));
        let saved = d.to_config();
        assert_eq!(saved.pi.bin.as_deref(), Some("/Users/me/.local/bin/pi"));
        assert_eq!(saved.teammates.unwrap()[0].pi.as_ref().and_then(|p| p.model.as_deref()), Some("deepseek/deepseek-flash"));
    }

    #[test]
    fn choosing_a_provider_picks_one_of_its_models_and_its_key_variable() {
        let mut s = Settings::default();
        s.loaded(fixture());
        s.choose_provider(0, "openai");
        let r = &s.draft.as_ref().unwrap().roles[0];
        assert_eq!((r.provider.as_str(), r.model_id.as_str(), r.key_env.text.as_str()), ("openai", "gpt-5.2", "OPENAI_API_KEY"));
        assert_eq!(s.key_status(0), Some(("OPENAI_API_KEY".into(), KeyStatus::Missing)));
    }

    #[test]
    fn teammates_add_remove_description_and_local_errors() {
        // Configured teammates lock their names and keep their workspace across to_config().
        let mut s = Settings::default();
        s.loaded(fixture());
        let providers = s.providers.clone();
        let mut d = s.draft.take().unwrap();
        let configured_id = d.teammates[0].id;
        assert!(d.teammates[0].locked);
        assert_eq!(d.teammates[0].workspace.as_deref(), Some("coder-1"));
        assert!(d.field(FieldRef::TeammateName(configured_id)).is_none(), "locked teammate names cannot be edited via field()");

        for _ in 0..10 {
            d.add_teammate(&providers);
        }
        assert_eq!(d.teammates.len(), MAX_TEAMMATES);
        let first_id = d.teammates[0].id;
        let second_id = d.teammates[1].id;
        let added_a = d.teammates[2].id;
        let added_b = d.teammates[3].id;
        assert!(!d.teammates[2].locked);
        assert_eq!(d.teammates[2].workspace, None);
        d.field(FieldRef::TeammateDescription(first_id)).unwrap().replace_text("  Backend specialist  ");
        d.field(FieldRef::TeammateDescription(second_id)).unwrap().replace_text("   ");
        let cfg = d.to_config();
        let ts = cfg.teammates.as_ref().unwrap();
        assert_eq!(ts[0].workspace.as_deref(), Some("coder-1"));
        assert_eq!(ts[0].description.as_deref(), Some("Backend specialist"));
        assert_eq!(ts[1].description, None);
        assert_eq!(ts[2].workspace, None);

        while d.teammates.len() > 4 {
            let last_id = d.teammates.last().unwrap().id;
            d.remove_teammate(last_id);
        }
        assert_eq!(d.teammates.len(), 4);

        // Local errors: Unicode/Chinese/spaces allowed; "domo", empty, slashes, ".", "..", control chars, >32 chars,
        // and case-insensitive duplicates rejected.
        d.field(FieldRef::TeammateName(added_a)).unwrap().replace_text("DOMO");
        d.field(FieldRef::TeammateName(added_b)).unwrap().replace_text("");
        assert_eq!(
            d.local_errors(),
            [
                (format!("teammate:{added_a}:name"), "reserved name".to_owned()),
                (format!("teammate:{added_b}:name"), "required".to_owned()),
            ]
        );
        d.field(FieldRef::TeammateName(added_a)).unwrap().replace_text("verifier");
        d.field(FieldRef::TeammateName(added_b)).unwrap().replace_text("bad/name");
        assert_eq!(
            d.local_errors(),
            [(
                format!("teammate:{added_b}:name"),
                "1-32 characters, no slashes or control characters".to_owned()
            )]
        );
        for bad in [".", "..", "a\\b", "a\nb", &"长".repeat(33)] {
            d.field(FieldRef::TeammateName(added_b)).unwrap().replace_text(bad);
            assert!(!d.local_errors().is_empty(), "expected {bad:?} to fail local validation");
        }
        d.field(FieldRef::TeammateName(added_a)).unwrap().replace_text("前端助手");
        d.field(FieldRef::TeammateName(added_b)).unwrap().replace_text("iOS 工程师");
        assert_eq!(d.local_errors(), []);

        d.field(FieldRef::TeammateName(added_a)).unwrap().replace_text("Alice.1_a-b");
        d.field(FieldRef::TeammateName(added_b)).unwrap().replace_text("alice.1_a-b");
        assert_eq!(
            d.local_errors(),
            [(format!("teammate:{added_b}:name"), "already used by another teammate".to_owned())]
        );

        // Never removes below 1.
        d.remove_teammate(added_b);
        d.remove_teammate(added_a);
        d.remove_teammate(first_id);
        assert_eq!(d.teammates.len(), 1);
        d.remove_teammate(second_id);
        assert_eq!(d.teammates.len(), 1);
    }

    #[test]
    fn legacy_config_without_teammates_derives_pi_and_codex_teammates() {
        let view: SettingsView = serde_json::from_value(json!({
            "config": {
                "repos": {},
                "coders": 2,
                "coderRuntime": "codex",
                "models": { "domo": { "provider": "openai", "modelId": "gpt-5.2" }, "verifier": { "provider": "openai", "modelId": "gpt-5.2" } },
                "codex": { "model": "gpt-5.5-codex", "effort": "xhigh", "auth": "chatgpt" }
            }
        }))
        .unwrap();
        let d = Draft::from_config(&view.config);
        assert_eq!(d.teammates.len(), 2);
        assert_eq!(d.teammates[0].name.text, "codex-1");
        assert_eq!(d.teammates[1].name.text, "codex-2");
        assert_eq!(d.teammates[0].runtime, CoderRuntime::Codex);
        assert_eq!(d.teammates[0].codex_model.as_deref(), Some("gpt-5.5-codex"));
        assert_eq!(d.teammates[0].codex_effort, "xhigh");
    }

    #[test]
    fn settings_categories_contain_only_general_computer_and_vault() {
        assert_eq!(Category::ALL, [Category::General, Category::Computer, Category::Vault]);
    }

    #[test]
    fn switching_codex_teammate_to_pi_inherits_shared_defaults_and_codex_only_roster_preserves_them() {
        // Mixed roster with shared `pi` defaults: switching the Codex teammate to Pi must inherit them.
        let mixed: SettingsView = serde_json::from_value(json!({
            "config": {
                "teammates": [
                    { "name": "coder-1", "runtime": "pi", "pi": { "model": "radius/fast" } },
                    { "name": "codex-1", "runtime": "codex" }
                ],
                "models": { "domo": { "provider": "deepseek", "modelId": "deepseek-flash" } },
                "pi": { "model": "radius/balanced", "thinking": "high" }
            }
        }))
        .unwrap();
        let mut ui = Ui::new(std::sync::Arc::new(crate::api::NoApi), "/tmp/domo-test.sock".into());
        ui.settings.loaded(mixed);
        assert!(!ui.settings.dirty());
        let id2 = ui.settings.draft.as_ref().unwrap().teammates[1].id;
        ui.set_teammate_runtime(id2, CoderRuntime::Pi);
        let saved = ui.settings.draft.as_ref().unwrap().to_config();
        let tm2 = &saved.teammates.as_ref().unwrap()[1];
        assert_eq!(tm2.pi, Some(TeammatePiConfig { model: Some("radius/balanced".into()), thinking: Some("high".into()) }));

        // Codex-only roster with shared `pi` defaults: saving unrelated edits keeps top-level `pi.model` / `pi.thinking`.
        let codex_only: SettingsView = serde_json::from_value(json!({
            "config": {
                "teammates": [{ "name": "codex-1", "runtime": "codex" }],
                "models": { "domo": { "provider": "deepseek", "modelId": "deepseek-flash" } },
                "pi": { "model": "radius/balanced", "thinking": "high", "bin": "/opt/bin/pi" }
            }
        }))
        .unwrap();
        let mut ui2 = Ui::new(std::sync::Arc::new(crate::api::NoApi), "/tmp/domo-test.sock".into());
        ui2.settings.loaded(codex_only);
        assert!(!ui2.settings.dirty());
        let codex_id = ui2.settings.draft.as_ref().unwrap().teammates[0].id;
        ui2.settings.field(FieldRef::TeammateDescription(codex_id)).replace_text("Updated");
        let saved_codex_only = ui2.settings.draft.as_ref().unwrap().to_config();
        assert_eq!(saved_codex_only.pi.model.as_deref(), Some("radius/balanced"));
        assert_eq!(saved_codex_only.pi.thinking.as_deref(), Some("high"));
        assert_eq!(saved_codex_only.pi.bin.as_deref(), Some("/opt/bin/pi"));

        // Pi teammate reset to Default emits explicit empty `pi: {}` object on the wire while staying clean when untouched.
        let mut d = Draft::from_config(&saved);
        d.teammates[1].pi_model = None;
        d.teammates[1].pi_thinking = None;
        let reset = serde_json::to_value(d.to_config()).unwrap();
        assert_eq!(reset["teammates"][1]["pi"], json!({}));
    }

    #[test]
    fn front_thinking_and_classifier_round_trip_vault_and_error_paths() {
        let mut s = Settings::default();
        s.loaded(fixture());
        assert!(!s.dirty());
        assert!(!s.draft.as_ref().unwrap().roles[CLASSIFIER_ROLE].enabled);

        s.draft.as_mut().unwrap().roles[0].thinking = Some("high".into());
        assert!(s.dirty());
        let cfg = s.draft.as_ref().unwrap().to_config();
        assert_eq!(cfg.models.domo.as_ref().and_then(|m| m.thinking.as_deref()), Some("high"));

        s.toggle_classifier();
        assert!(s.draft.as_ref().unwrap().roles[CLASSIFIER_ROLE].enabled);
        s.choose_provider(CLASSIFIER_ROLE, "google");
        assert!(s.vault().iter().any(|(k, st)| k == "GEMINI_API_KEY" && *st == Some(KeyStatus::Missing)));

        let paths = s.draft.as_ref().unwrap().wire_paths();
        let (fields, _) = place(
            &[
                err("models.domo.thinking", "invalid thinking"),
                err("models.classifier.modelId", "unknown model"),
            ],
            &paths,
        );
        assert_eq!(fields["role:0:thinking"], ["invalid thinking"]);
        assert_eq!(fields["role:2:model"], ["unknown model"]);

        s.toggle_classifier();
        assert!(!s.draft.as_ref().unwrap().roles[CLASSIFIER_ROLE].enabled);
        assert!(s.draft.as_ref().unwrap().to_config().models.classifier.is_none());
    }
}
