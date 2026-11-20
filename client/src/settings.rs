//! The state behind Agents and the Settings dialog: the one draft both edit, how it maps to `EditableConfig`, where domod's validation
//! errors belong, and the requests to `/settings` and `/settings/keys` (docs/protocol.md §设置).
//!
//! Repos and checks are keyed by ids held in the draft, never by their names, so a field keeps focus while its
//! repo is renamed and an error stays on the field it was reported for. Key values live only in the secure field
//! until the Vault's Save takes them out and clears it; they are never part of the draft or the config.

use std::collections::{BTreeMap, HashMap};

use rune::{TextEdit, Tx};
use serde_json::{Value, json};

use crate::api::Answer;
use crate::protocol::{
    CheckConfig, CodexAuth, CodexConfig, CodexStatus, CoderRuntime, EditableConfig, KeyStatus, ModelConfig, Models, Provider, RepoConfig,
    RepoDelivery, SettingsError, SettingsView, TeammateCodexConfig, TeammateConfig,
};
use crate::ui::Ui;

pub const ROLES: [&str; 4] = Models::ROLES;
pub const MAX_TEAMMATES: usize = 8;

pub struct RoleDraft {
    /// Off only for the optional classifier (or a role the config doesn't have yet).
    pub enabled: bool,
    pub provider: String,
    pub model_id: String,
    pub key_env: TextEdit,
}

pub struct TeammateDraft {
    pub id: u64,
    pub name: TextEdit,
    pub description: TextEdit,
    pub runtime: CoderRuntime,
    pub provider: String,
    pub model_id: String,
    pub key_env: TextEdit,
    pub codex_model: Option<String>,
    pub codex_effort: String,
    pub model_picker: rune_kit::ComboboxState,
}

pub struct CheckDraft {
    pub id: u64,
    pub name: TextEdit,
    pub cmd: TextEdit,
    /// Comma- or newline-separated paths.
    pub artifacts: TextEdit,
    /// Not on the page; carried so a save keeps it.
    pub timeout_ms: Option<u64>,
}

pub struct RepoDraft {
    pub id: u64,
    pub name: TextEdit,
    pub path: TextEdit,
    pub base: TextEdit,
    pub delivery: RepoDelivery,
    pub checks: Vec<CheckDraft>,
}

pub struct Draft {
    pub roles: Vec<RoleDraft>,
    pub teammates: Vec<TeammateDraft>,
    pub repos: Vec<RepoDraft>,
    pub coders: i64,
    pub workspaces_dir: TextEdit,
    pub coder_runtime: CoderRuntime,
    /// Shared Codex connection settings (`auth`, `apiKeyEnv`, `bin`) and fallback effort.
    pub codex: CodexConfig,
    next_id: u64,
}

/// A text field of the draft, for the view's `on_edit` bindings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FieldRef {
    WorkspacesDir,
    TeammateName(u64),
    TeammateDescription(u64),
    RepoName(u64),
    RepoPath(u64),
    RepoBase(u64),
    CheckName(u64, u64),
    CheckCmd(u64, u64),
    CheckArtifacts(u64, u64),
}

fn edit(s: &str) -> TextEdit {
    TextEdit::new(s)
}

fn trimmed(e: &TextEdit) -> String {
    e.text.trim().to_owned()
}

impl Draft {
    pub fn from_config(c: &EditableConfig) -> Draft {
        let mut d = Draft {
            roles: Vec::new(),
            teammates: Vec::new(),
            repos: Vec::new(),
            coders: c.coders,
            workspaces_dir: edit(c.workspaces_dir.as_deref().unwrap_or("")),
            coder_runtime: c.coder_runtime,
            // domod reads `null` and `""` alike as unset.
            codex: CodexConfig {
                model: c.codex.model.clone().filter(|m| !m.is_empty()),
                bin: c.codex.bin.clone().filter(|b| !b.is_empty()),
                ..c.codex.clone()
            },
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
                },
                None => RoleDraft { enabled: *role != "classifier", provider: String::new(), model_id: String::new(), key_env: edit("") },
            })
            .collect();
        let fallback_pi = c.models.coder.as_ref();
        if let Some(list) = c.teammates.as_ref().filter(|l| !l.is_empty()) {
            for tm in list {
                let id = d.id();
                let m = tm.model.as_ref().or(fallback_pi);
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
                    description: edit(tm.description.as_deref().unwrap_or("")),
                    runtime: tm.runtime,
                    provider: m.map(|x| x.provider.clone()).unwrap_or_default(),
                    model_id: m.map(|x| x.model_id.clone()).unwrap_or_default(),
                    key_env: edit(m.and_then(|x| x.api_key_env.as_deref()).unwrap_or("")),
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
                    description: edit(""),
                    runtime: c.coder_runtime,
                    provider: fallback_pi.map(|x| x.provider.clone()).unwrap_or_default(),
                    model_id: fallback_pi.map(|x| x.model_id.clone()).unwrap_or_default(),
                    key_env: edit(fallback_pi.and_then(|x| x.api_key_env.as_deref()).unwrap_or("")),
                    codex_model: d.codex.model.clone(),
                    codex_effort: d.codex.effort.clone(),
                    model_picker: Default::default(),
                });
            }
        }
        d.coders = d.teammates.len() as i64;
        for (name, r) in &c.repos {
            let id = d.id();
            let checks = r
                .checks
                .iter()
                .map(|k| CheckDraft {
                    id: d.id(),
                    name: edit(&k.name),
                    cmd: edit(&k.cmd),
                    artifacts: edit(&k.artifacts.clone().unwrap_or_default().join(", ")),
                    timeout_ms: k.timeout_ms,
                })
                .collect();
            d.repos.push(RepoDraft { id, name: edit(name), path: edit(&r.path), base: edit(&r.base), delivery: r.delivery, checks });
        }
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
            models.set(
                role,
                set.then(|| ModelConfig {
                    provider: r.provider.clone(),
                    model_id: r.model_id.clone(),
                    api_key_env: (!key_env.is_empty()).then_some(key_env),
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
                        let set = !(tm.provider.is_empty() && tm.model_id.is_empty());
                        let key_env = trimmed(&tm.key_env);
                        TeammateConfig {
                            name: trimmed(&tm.name),
                            description,
                            runtime: CoderRuntime::Pi,
                            model: set.then(|| ModelConfig {
                                provider: tm.provider.clone(),
                                model_id: tm.model_id.clone(),
                                api_key_env: (!key_env.is_empty()).then_some(key_env),
                            }),
                            codex: None,
                        }
                    }
                    CoderRuntime::Codex => TeammateConfig {
                        name: trimmed(&tm.name),
                        description,
                        runtime: CoderRuntime::Codex,
                        model: None,
                        codex: Some(TeammateCodexConfig {
                            model: tm.codex_model.clone().filter(|m| !m.is_empty()),
                            effort: Some(tm.codex_effort.clone()),
                        }),
                    },
                }
            })
            .collect();
        models.coder = teammates.iter().find(|t| t.runtime == CoderRuntime::Pi).and_then(|t| t.model.clone());
        let first_runtime = teammates.first().map_or(self.coder_runtime, |t| t.runtime);
        let first_codex = teammates.iter().find(|t| t.runtime == CoderRuntime::Codex);
        let codex = CodexConfig {
            model: None,
            auth: self.codex.auth,
            api_key_env: self.codex.api_key_env.clone(),
            effort: first_codex
                .and_then(|t| t.codex.as_ref()?.effort.clone())
                .unwrap_or_else(|| self.codex.effort.clone()),
            bin: self.codex.bin.clone(),
        };
        let repos = self
            .repos
            .iter()
            .map(|r| {
                let checks = r
                    .checks
                    .iter()
                    .map(|k| {
                        let artifacts: Vec<String> =
                            k.artifacts.text.split([',', '\n']).map(str::trim).filter(|a| !a.is_empty()).map(str::to_owned).collect();
                        CheckConfig {
                            name: trimmed(&k.name),
                            cmd: trimmed(&k.cmd),
                            artifacts: (!artifacts.is_empty()).then_some(artifacts),
                            timeout_ms: k.timeout_ms,
                        }
                    })
                    .collect();
                (trimmed(&r.name), RepoConfig { path: trimmed(&r.path), base: trimmed(&r.base), delivery: r.delivery, checks })
            })
            .collect();
        let workspaces_dir = trimmed(&self.workspaces_dir);
        EditableConfig {
            repos,
            coders: teammates.len() as i64,
            teammates: Some(teammates),
            models,
            workspaces_dir: (!workspaces_dir.is_empty()).then_some(workspaces_dir),
            coder_runtime: first_runtime,
            codex,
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
            out.push((format!("teammates.{i}.model"), format!("teammate:{id}:provider")));
            out.push((format!("teammates.{i}.model.provider"), format!("teammate:{id}:provider")));
            out.push((format!("teammates.{i}.model.modelId"), format!("teammate:{id}:model")));
            out.push((format!("teammates.{i}.model.apiKeyEnv"), format!("teammate:{id}:provider")));
            out.push((format!("teammates.{i}.codex.model"), format!("teammate:{id}:codex.model")));
            out.push((format!("teammates.{i}.codex.effort"), format!("teammate:{id}:codex.effort")));
        }
        // Codex's shared auth/key variable and `bin` sit under the shared Codex status area.
        for (path, field) in [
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
        }
        for r in &self.repos {
            let at = format!("repos.{}", trimmed(&r.name));
            out.push((at.clone(), format!("repo:{}:name", r.id)));
            out.push((format!("{at}.path"), format!("repo:{}:path", r.id)));
            out.push((format!("{at}.base"), format!("repo:{}:base", r.id)));
            out.push((format!("{at}.delivery"), format!("repo:{}:delivery", r.id)));
            for (i, k) in r.checks.iter().enumerate() {
                let ck = format!("{at}.checks.{i}");
                out.push((ck.clone(), format!("check:{}:name", k.id)));
                out.push((format!("{ck}.name"), format!("check:{}:name", k.id)));
                out.push((format!("{ck}.cmd"), format!("check:{}:cmd", k.id)));
                out.push((format!("{ck}.artifacts"), format!("check:{}:artifacts", k.id)));
            }
        }
        out
    }

    /// Problems domod would reject that the draft can't even express: duplicate/blank names, reserved teammate names,
    /// and an emptied workspaces folder.
    pub fn local_errors(&self) -> Vec<(String, String)> {
        let mut seen = HashMap::new();
        let mut out = Vec::new();
        if trimmed(&self.workspaces_dir).is_empty() {
            out.push(("workspacesDir".to_owned(), "required".to_owned()));
        }
        let mut seen_tm = HashMap::new();
        for tm in &self.teammates {
            let name = trimmed(&tm.name);
            if name.is_empty() {
                out.push((format!("teammate:{}:name", tm.id), "required".to_owned()));
            } else if matches!(name.to_ascii_lowercase().as_str(), "domo" | "verifier") {
                out.push((format!("teammate:{}:name", tm.id), "reserved name".to_owned()));
            } else if seen_tm.insert(name.to_ascii_lowercase(), tm.id).is_some() {
                out.push((format!("teammate:{}:name", tm.id), "already used by another teammate".to_owned()));
            }
        }
        for r in &self.repos {
            let name = trimmed(&r.name);
            if name.is_empty() {
                out.push((format!("repo:{}:name", r.id), "required".to_owned()));
            } else if seen.insert(name, r.id).is_some() {
                out.push((format!("repo:{}:name", r.id), "already used by another repo".to_owned()));
            }
        }
        out
    }

    pub fn add_teammate(&mut self, providers: &[Provider]) {
        if self.teammates.len() >= MAX_TEAMMATES {
            return;
        }
        let id = self.id();
        let (runtime, mut provider, mut model_id, mut key_env, codex_model, codex_effort) = match self.teammates.last() {
            Some(t) => (
                t.runtime,
                t.provider.clone(),
                t.model_id.clone(),
                t.key_env.text.clone(),
                t.codex_model.clone(),
                t.codex_effort.clone(),
            ),
            None => (CoderRuntime::Pi, String::new(), String::new(), String::new(), None, self.codex.effort.clone()),
        };
        if provider.is_empty() {
            if let Some(r) = self.roles.first().filter(|r| !r.provider.is_empty()) {
                provider = r.provider.clone();
                model_id = r.model_id.clone();
                key_env = r.key_env.text.clone();
            } else if let Some(p) = providers.first() {
                provider = p.id.clone();
                model_id = p.models.first().cloned().unwrap_or_default();
                key_env = p.key_env.clone();
            }
        }
        let prefix = if runtime == CoderRuntime::Codex { "codex" } else { "coder" };
        let existing: std::collections::HashSet<String> = self.teammates.iter().map(|t| trimmed(&t.name).to_ascii_lowercase()).collect();
        let name = (1..).map(|n| format!("{prefix}-{n}")).find(|cand| !existing.contains(&cand.to_ascii_lowercase())).unwrap();
        self.teammates.push(TeammateDraft {
            id,
            name: edit(&name),
            description: edit(""),
            runtime,
            provider,
            model_id,
            key_env: edit(&key_env),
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

    pub fn add_repo(&mut self) {
        let id = self.id();
        self.repos.push(RepoDraft { id, name: edit(""), path: edit(""), base: edit("main"), delivery: RepoDelivery::Local, checks: Vec::new() });
    }

    pub fn add_check(&mut self, repo: u64) {
        let id = self.id();
        if let Some(r) = self.repos.iter_mut().find(|r| r.id == repo) {
            r.checks.push(CheckDraft { id, name: edit(""), cmd: edit(""), artifacts: edit(""), timeout_ms: None });
        }
    }

    pub fn get(&self, f: FieldRef) -> Option<&TextEdit> {
        let tm = |id: u64| self.teammates.iter().find(|t| t.id == id);
        let repo = |id: u64| self.repos.iter().find(|r| r.id == id);
        let check = |rid: u64, cid: u64| repo(rid).and_then(|r| r.checks.iter().find(|k| k.id == cid));
        match f {
            FieldRef::WorkspacesDir => Some(&self.workspaces_dir),
            FieldRef::TeammateName(id) => tm(id).map(|t| &t.name),
            FieldRef::TeammateDescription(id) => tm(id).map(|t| &t.description),
            FieldRef::RepoName(id) => repo(id).map(|r| &r.name),
            FieldRef::RepoPath(id) => repo(id).map(|r| &r.path),
            FieldRef::RepoBase(id) => repo(id).map(|r| &r.base),
            FieldRef::CheckName(r, c) => check(r, c).map(|k| &k.name),
            FieldRef::CheckCmd(r, c) => check(r, c).map(|k| &k.cmd),
            FieldRef::CheckArtifacts(r, c) => check(r, c).map(|k| &k.artifacts),
        }
    }

    pub fn field(&mut self, f: FieldRef) -> Option<&mut TextEdit> {
        fn tm(d: &mut Draft, id: u64) -> Option<&mut TeammateDraft> {
            d.teammates.iter_mut().find(|t| t.id == id)
        }
        fn repo(d: &mut Draft, id: u64) -> Option<&mut RepoDraft> {
            d.repos.iter_mut().find(|r| r.id == id)
        }
        fn check(d: &mut Draft, rid: u64, cid: u64) -> Option<&mut CheckDraft> {
            repo(d, rid)?.checks.iter_mut().find(|k| k.id == cid)
        }
        match f {
            FieldRef::WorkspacesDir => Some(&mut self.workspaces_dir),
            FieldRef::TeammateName(id) => tm(self, id).map(|t| &mut t.name),
            FieldRef::TeammateDescription(id) => tm(self, id).map(|t| &mut t.description),
            FieldRef::RepoName(id) => repo(self, id).map(|r| &mut r.name),
            FieldRef::RepoPath(id) => repo(self, id).map(|r| &mut r.path),
            FieldRef::RepoBase(id) => repo(self, id).map(|r| &mut r.base),
            FieldRef::CheckName(r, c) => check(self, r, c).map(|k| &mut k.name),
            FieldRef::CheckCmd(r, c) => check(self, r, c).map(|k| &mut k.cmd),
            FieldRef::CheckArtifacts(r, c) => check(self, r, c).map(|k| &mut k.artifacts),
        }
    }
}

/// Where each validation error goes: under the field whose path is the longest match for it (equal, or a prefix
/// ending at a `.`), else into the banner. Paths are compared as whole strings, since repo names may hold dots.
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

/// The Settings dialog's categories, in the order its list shows them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Category {
    #[default]
    General,
    Computer,
    Repositories,
    Permissions,
    Vault,
}

impl Category {
    pub const ALL: [Category; 5] = [Category::General, Category::Computer, Category::Repositories, Category::Permissions, Category::Vault];

    pub fn label(self) -> &'static str {
        match self {
            Category::General => "General",
            Category::Computer => "Computer",
            Category::Repositories => "Repositories",
            Category::Permissions => "Permissions",
            Category::Vault => "Vault",
        }
    }

    /// For element keys: `settings-cat:<id>`.
    pub fn id(self) -> &'static str {
        match self {
            Category::General => "general",
            Category::Computer => "computer",
            Category::Repositories => "repositories",
            Category::Permissions => "permissions",
            Category::Vault => "vault",
        }
    }
}

/// Where a field is edited: the three agents' models and the coder pool on Agents, the rest in a category of Settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Surface {
    Agents,
    Settings(Category),
}

pub fn surface(field: &str) -> Surface {
    if field == "teammates"
        || field == "coders"
        || field == "coderRuntime"
        || ["teammate:", "role:0:", "role:1:", "role:2:", "codex."].iter().any(|p| field.starts_with(p))
    {
        Surface::Agents
    } else if field == "workspacesDir" {
        Surface::Settings(Category::Computer)
    } else if field.starts_with("role:3:") {
        Surface::Settings(Category::Permissions)
    } else {
        Surface::Settings(Category::Repositories)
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
    /// Messages under fields, by field id (`repo:<id>:path`, `role:<i>:model`, …).
    pub errors: HashMap<String, Vec<String>>,
    pub banner: Vec<String>,
    pub notice: Option<String>,
    /// A saved change waits for domod to restart; later changes that apply at once don't settle it.
    pub restart_pending: bool,
    /// Why domod is in setup mode, from `/state`; none once it runs its agents.
    pub setup: Option<String>,
    pub saving: bool,
    /// The Vault's secure fields, by key name. Cleared when their value is sent.
    pub key_values: HashMap<String, TextEdit>,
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

    /// Every key the Vault lists: those domod reports, each active role & Pi teammate's key, and Codex's.
    pub fn vault(&self) -> Vec<(String, Option<KeyStatus>)> {
        let mut out: BTreeMap<String, Option<KeyStatus>> = self.keys.iter().map(|(n, s)| (n.clone(), Some(*s))).collect();
        for i in [0, 2, 3] {
            if self.draft.as_ref().is_some_and(|d| d.roles[i].enabled)
                && let Some((name, status)) = self.key_status(i)
            {
                out.insert(name, Some(status));
            }
        }
        if let Some(d) = self.draft.as_ref() {
            for tm in &d.teammates {
                if tm.runtime == CoderRuntime::Pi
                    && let Some((name, status)) = self.teammate_key_status(tm)
                {
                    out.insert(name, Some(status));
                }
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

    /// Takes in a `/settings` reply. A draft with unsaved edits is kept; otherwise it follows domod.
    pub fn loaded(&mut self, view: SettingsView) {
        let keep = self.draft.is_some() && self.dirty();
        self.providers = view.providers;
        self.keys = view.keys;
        if !keep {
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

    /// The status of the key a Pi teammate reads, if it names one.
    pub fn teammate_key_status(&self, tm: &TeammateDraft) -> Option<(String, KeyStatus)> {
        let name = trimmed(&tm.key_env);
        let name = if name.is_empty() { self.provider(&tm.provider)?.key_env.clone() } else { name };
        if name.is_empty() {
            return None;
        }
        let status = self.keys.get(&name).copied().unwrap_or(KeyStatus::Missing);
        Some((name, status))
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

    pub fn choose_teammate_provider(&mut self, id: u64, provider: &str) {
        let Some(p) = self.provider(provider).cloned() else { return };
        let Some(tm) = self.draft.as_mut().and_then(|d| d.teammates.iter_mut().find(|t| t.id == id)) else { return };
        if tm.provider == provider {
            return;
        }
        tm.provider = provider.to_owned();
        if !p.models.contains(&tm.model_id) {
            tm.model_id = p.models.first().cloned().unwrap_or_default();
        }
        tm.key_env = TextEdit::new(&p.key_env);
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
        self.page = crate::ui::Page::Agents;
        self.refresh_settings();
        if self.settings.has_codex() {
            self.check_codex();
        }
    }

    /// Picks what runs a teammate; picking Codex asks whether it is there and signed in, and picking Pi seeds a default provider/model if blank.
    pub fn set_teammate_runtime(&mut self, id: u64, runtime: CoderRuntime) {
        let providers = self.settings.providers.clone();
        let Some(d) = self.settings.draft.as_mut() else { return };
        let fallback = d
            .roles
            .first()
            .filter(|r| !r.provider.is_empty())
            .map(|r| (r.provider.clone(), r.model_id.clone(), r.key_env.text.clone()));
        let Some(tm) = d.teammates.iter_mut().find(|t| t.id == id) else { return };
        let picked = tm.runtime != runtime;
        tm.runtime = runtime;
        if runtime == CoderRuntime::Pi && tm.provider.is_empty() {
            if let Some((p, m, k)) = fallback {
                tm.provider = p;
                tm.model_id = m;
                tm.key_env = TextEdit::new(&k);
            } else if let Some(p) = providers.first() {
                tm.provider = p.id.clone();
                tm.model_id = p.models.first().cloned().unwrap_or_default();
                tm.key_env = TextEdit::new(&p.key_env);
            }
        }
        if picked && runtime == CoderRuntime::Codex {
            self.check_codex();
        }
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
                    // The first load on Agents is when it learns the coder runs on Codex.
                    if ui.page == crate::ui::Page::Agents && ui.settings.on_codex() && ui.settings.codex == CodexCheck::Idle {
                        ui.check_codex();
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
        // Errors name fields by the names sent; resolve them against these, not against later edits.
        let paths = draft.wire_paths();
        s.saving = true;
        let body = serde_json::to_value(&sent).expect("config serialises");
        self.api.call("PUT", "/settings", Some(body), Box::new(move |ui: &mut Ui, answer: Answer, _: &mut Tx| {
            ui.settings.saving = false;
            if let Ok((200, body)) = &answer {
                ui.settings.baseline = Some(sent);
                ui.written("Saved", body, true);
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
        self.settings.notice = Some(if !restart {
            format!("{done}.")
        } else if busy {
            format!("{done}. Restart domod to apply; the running tasks stop with it.")
        } else if auto && self.restart_domod() {
            format!("{done}. Restarting domod…")
        } else {
            format!("{done}. Restart domod to apply.")
        });
    }

    /// Sends the typed value for a key and clears the field at once: the request is the only copy.
    pub fn save_key(&mut self, name: &str) {
        // A role or Pi teammate with no variable named reads its provider's default one: name it, so it keeps reading this key if the
        // provider's default ever changes.
        for i in [0, 2, 3] {
            let reads = self.settings.key_status(i).is_some_and(|(n, _)| n == name);
            if let Some(r) = self.settings.draft.as_mut().and_then(|d| d.roles.get_mut(i))
                && reads
                && r.key_env.text.trim().is_empty()
            {
                r.key_env = TextEdit::new(name);
            }
        }
        let tm_ids: Vec<u64> = self
            .settings
            .draft
            .as_ref()
            .map(|d| {
                d.teammates
                    .iter()
                    .filter(|t| t.runtime == CoderRuntime::Pi && self.settings.teammate_key_status(t).is_some_and(|(n, _)| n == name))
                    .map(|t| t.id)
                    .collect()
            })
            .unwrap_or_default();
        if let Some(d) = self.settings.draft.as_mut() {
            for tm in &mut d.teammates {
                if tm_ids.contains(&tm.id) && tm.key_env.text.trim().is_empty() {
                    tm.key_env = TextEdit::new(name);
                }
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

        let d = s.draft.as_mut().unwrap();
        let app = d.repos[0].id;
        d.field(FieldRef::RepoBase(app)).unwrap().replace_text("develop");
        assert!(s.dirty());
        s.draft.as_mut().unwrap().field(FieldRef::RepoBase(app)).unwrap().replace_text("main");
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
    fn artifacts_and_an_emptied_key_variable_round_trip_as_domod_expects() {
        let mut s = Settings::default();
        s.loaded(fixture());
        let d = s.draft.as_mut().unwrap();
        let (app, ui_check) = (d.repos[0].id, d.repos[0].checks[1].id);
        d.field(FieldRef::CheckArtifacts(app, ui_check)).unwrap().replace_text("out/a.png,\n out/b.png ,, ");
        d.roles[0].key_env.replace_text("  ");
        let c = d.to_config();
        assert_eq!(c.repos["app"].checks[1].artifacts.as_deref(), Some(&["out/a.png".to_owned(), "out/b.png".to_owned()][..]));
        assert_eq!(c.models.domo.as_ref().unwrap().api_key_env, None, "an empty variable means the provider's default");
        assert_eq!(c.models.classifier, None, "an off classifier isn't sent");
    }

    #[test]
    fn a_check_timeout_only_domod_s_config_sets_survives_a_save() {
        let mut s = Settings::default();
        s.loaded(fixture());
        let c = s.draft.as_ref().unwrap().to_config();
        assert_eq!(c.repos["app"].checks[0].timeout_ms, Some(600_000));
        assert_eq!(serde_json::to_value(&c.repos["app"].checks[0]).unwrap()["timeoutMs"], 600_000);
        assert_eq!(serde_json::to_value(&c.repos["app"].checks[1]).unwrap().get("timeoutMs"), None);
    }

    #[test]
    fn a_first_runs_reply_loads_into_an_empty_draft() {
        // What a setup-mode domod on an empty home answers (providers cut to one).
        let view: SettingsView = serde_json::from_value(json!({
            "config": { "repos": {}, "coders": 2, "models": {} },
            "keys": {},
            "providers": [{ "id": "amazon-bedrock", "models": ["amazon.nova-lite-v1:0"], "keyEnv": "AMAZON_BEDROCK_API_KEY" }]
        }))
        .unwrap();
        let d = Draft::from_config(&view.config);
        assert!(d.repos.is_empty());
        assert_eq!(d.coders, 2);
    }

    #[test]
    fn errors_land_on_the_field_they_name_even_with_dotted_repo_names() {
        let view: SettingsView = serde_json::from_value(json!({
            "config": {
                "repos": {
                    "my": { "path": "/a", "base": "main", "checks": [] },
                    "my.app": { "path": "/b", "base": "main", "checks": [{ "name": "ui", "cmd": "x", "artifacts": ["ok", "../bad"] }] }
                },
                "coders": 9,
                "models": {}
            }
        }))
        .unwrap();
        let d = Draft::from_config(&view.config);
        let t0 = d.teammates[0].id;
        let dotted = d.repos.iter().find(|r| r.name.text == "my.app").unwrap();
        let (dotted, check) = (dotted.id, dotted.checks[0].id);
        let (fields, banner) = place(
            &[
                err("repos.my.app.path", "an absolute path to a git checkout"),
                err("repos.my.app.checks.0.artifacts.1", "a path inside the repo"),
                err("models.coder", "required"),
                err("models.domo.apiKeyEnv", "not a variable name"),
                err("coders", "between 1 and 8"),
                err("teammates.0.name", "reserved name"),
                err("teammates.0.description", "a string"),
                err("teammates.0.model.modelId", "unknown model"),
                err("telegram.chatId", "unknown"),
            ],
            &d.wire_paths(),
        );
        assert_eq!(fields[&format!("repo:{dotted}:path")], ["an absolute path to a git checkout"], "not repo `my`");
        assert_eq!(fields[&format!("check:{check}:artifacts")], ["a path inside the repo"]);
        assert_eq!(fields["role:1:provider"], ["required"]);
        assert_eq!(fields["role:0:provider"], ["not a variable name"], "the key variable goes with the provider");
        assert_eq!(fields["teammates"], ["between 1 and 8"]);
        assert_eq!(fields[&format!("teammate:{t0}:name")], ["reserved name"]);
        assert_eq!(fields[&format!("teammate:{t0}:description")], ["a string"]);
        assert_eq!(fields[&format!("teammate:{t0}:model")], ["unknown model"]);
        assert_eq!(banner, ["telegram.chatId: unknown"], "a path no field shows goes in the banner");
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
    fn two_repos_with_one_name_are_caught_before_anything_is_sent() {
        let mut s = Settings::default();
        s.loaded(fixture());
        let d = s.draft.as_mut().unwrap();
        d.add_repo();
        let new = d.repos.last().unwrap().id;
        d.field(FieldRef::RepoName(new)).unwrap().replace_text("app");
        assert_eq!(d.local_errors(), [(format!("repo:{new}:name"), "already used by another repo".to_owned())]);
    }

    #[test]
    fn teammates_add_remove_description_and_local_errors() {
        let mut s = Settings::default();
        s.loaded(fixture());
        let providers = s.providers.clone();
        let d = s.draft.as_mut().unwrap();
        for _ in 0..10 {
            d.add_teammate(&providers);
        }
        assert_eq!(d.teammates.len(), MAX_TEAMMATES);
        let first_id = d.teammates[0].id;
        let second_id = d.teammates[1].id;
        d.field(FieldRef::TeammateDescription(first_id)).unwrap().replace_text("  Backend specialist  ");
        d.field(FieldRef::TeammateDescription(second_id)).unwrap().replace_text("   ");
        let cfg = d.to_config();
        let ts = cfg.teammates.as_ref().unwrap();
        assert_eq!(ts[0].description.as_deref(), Some("Backend specialist"));
        assert_eq!(ts[1].description, None);

        while d.teammates.len() > 2 {
            let last_id = d.teammates.last().unwrap().id;
            d.remove_teammate(last_id);
        }
        assert_eq!(d.teammates.len(), 2);

        // Local errors: blank, reserved, duplicate case-insensitively.
        d.field(FieldRef::TeammateName(first_id)).unwrap().replace_text("VERIFIER");
        d.field(FieldRef::TeammateName(second_id)).unwrap().replace_text("");
        assert_eq!(
            d.local_errors(),
            [
                (format!("teammate:{first_id}:name"), "reserved name".to_owned()),
                (format!("teammate:{second_id}:name"), "required".to_owned()),
            ]
        );
        d.field(FieldRef::TeammateName(first_id)).unwrap().replace_text("Alice");
        d.field(FieldRef::TeammateName(second_id)).unwrap().replace_text("alice");
        assert_eq!(
            d.local_errors(),
            [(format!("teammate:{second_id}:name"), "already used by another teammate".to_owned())]
        );

        // Never removes below 1.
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
}
