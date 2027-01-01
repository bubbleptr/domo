//! The wire types of `daemon/src/protocol.ts` (documented in `docs/protocol.md`). Decoding is lenient:
//! an unknown kind or status is kept as `Other`, and card `data` stays untyped JSON until it is read by `kind`.
//! `POST /managed/stop-if-idle` is private to the NSH supervisor and has no Rune payload.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FeedKind {
    User,
    Domo,
    Decision,
    Approval,
    Receipt,
    Notice,
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct Origin {
    pub channel: String,
    #[serde(default, rename = "replyTo")]
    pub reply_to: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ArtifactKind {
    Image,
    Document,
    Table,
    File,
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Artifact {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rev: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ArtifactKind>,
    pub label: String,
    pub path: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactComment {
    pub quote: String,
    pub body: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactRef {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rev: Option<u32>,
    pub label: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ArtifactKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub comments: Vec<ArtifactComment>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct FeedItem {
    pub seq: u64,
    #[serde(default, rename = "projectId")]
    pub project_id: Option<String>,
    #[serde(default)]
    pub at: f64,
    pub kind: FeedKind,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub data: Value,
    #[serde(default)]
    pub origin: Option<Origin>,
    #[serde(default)]
    pub resolved: bool,
    /// Files on a user's message.
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    /// Artifacts delivered in a `domo` response.
    #[serde(default)]
    pub artifacts: Vec<Artifact>,
    /// Optional artifact reference on a user's feedback message.
    #[serde(default, rename = "artifactRef")]
    pub artifact_ref: Option<ArtifactRef>,
    /// Tasks whose delivery a `domo` reply reports.
    #[serde(default)]
    pub tasks: Vec<ReportedTask>,
}

/// A task a `domo` reply reports on, so its bubble can offer to complete it.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct ReportedTask {
    pub id: String,
    #[serde(default)]
    pub title: String,
}

/// A file attached to a message, kept by domod; its bytes are at `GET /uploads/:id`.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct Attachment {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub mime: String,
    #[serde(default)]
    pub size: u64,
}

impl FeedItem {
    /// Decodes a `decision` item, or converts a legacy pre-#49 `approval` item into one.
    pub fn decision(&self) -> Option<DecisionCard> {
        match self.kind {
            FeedKind::Decision => serde_json::from_value(self.data.clone()).ok(),
            FeedKind::Approval => {
                let old: ApprovalCard = serde_json::from_value(self.data.clone()).ok()?;
                let question = old.kind == ApprovalKind::Question;
                let subtitle = (!old.agent.is_empty()).then_some(old.agent.clone());
                Some(DecisionCard {
                    id: format!("call:{}", old.call_id),
                    kind: "call".into(),
                    tag: if question { "Question" } else { "Approval" }.into(),
                    tone: if question { DecisionTone::Active } else { DecisionTone::Attention },
                    subject: old.title.unwrap_or_else(|| if old.agent.is_empty() { "Approval".into() } else { old.agent.clone() }),
                    agent: old.agent,
                    task_id: old.task_id,
                    subtitle,
                    offers: if question {
                        DecisionOffers { reply: Some(DecisionReplyOffer { label: "Send".into(), submit_label: None, optional: false }), ..Default::default() }
                    } else {
                        DecisionOffers { approve: Some(DecisionOffer { label: "Allow".into() }), deny: Some(DecisionOffer { label: "Deny".into() }), reply: None }
                    },
                    chat_settles: question,
                    evidence: if question {
                        DecisionEvidence::Generic { summary: Some(self.body.clone()), rows: vec![], artifacts: vec![] }
                    } else {
                        DecisionEvidence::Call { call_kind: old.kind, tool: old.tool, args: old.args }
                    },
                })
            }
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DecisionOutcome {
    Approve,
    Deny,
    Reply,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DecisionTone {
    Pass,
    Attention,
    Active,
    Danger,
    Muted,
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct DecisionOffer {
    pub label: String,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionReplyOffer {
    pub label: String,
    #[serde(default)]
    pub submit_label: Option<String>,
    #[serde(default)]
    pub optional: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct DecisionOffers {
    pub approve: Option<DecisionOffer>,
    pub deny: Option<DecisionOffer>,
    pub reply: Option<DecisionReplyOffer>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct EvidenceRow {
    pub label: String,
    pub value: String,
    #[serde(default)]
    pub mono: bool,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum DecisionEvidence {
    Generic {
        #[serde(default)]
        summary: Option<String>,
        #[serde(default)]
        rows: Vec<EvidenceRow>,
        #[serde(default)]
        artifacts: Vec<Artifact>,
    },
    #[serde(rename_all = "camelCase")]
    Call {
        call_kind: ApprovalKind,
        tool: String,
        #[serde(default)]
        args: Value,
    },
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionCard {
    pub id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub tag: String,
    pub tone: DecisionTone,
    #[serde(default)]
    pub subject: String,
    #[serde(default)]
    pub agent: String,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub offers: DecisionOffers,
    #[serde(default)]
    pub chat_settles: bool,
    pub evidence: DecisionEvidence,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalKind {
    Approval,
    Question,
    Harness,
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApprovalCard {
    call_id: String,
    #[serde(default)]
    agent: String,
    kind: ApprovalKind,
    #[serde(default)]
    tool: String,
    #[serde(default)]
    args: Value,
    #[serde(default)]
    task_id: Option<String>,
    #[serde(default)]
    title: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Queued,
    #[serde(alias = "verifying")]
    Active,
    AwaitingUser,
    InReview,
    #[serde(alias = "ready_to_merge", alias = "merged")]
    Completed,
    Closed,
    Dead,
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
/// Also the standalone GET /task-views/:id response, without a live pulse.
pub struct TaskView {
    pub id: String,
    #[serde(default)]
    pub work_item_id: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub constraints_status: Option<String>,
    pub title: String,
    pub status: TaskStatus,
    #[serde(default)]
    pub updated_at: f64,
    /// The teammate assigned to or holding the task (`coder-1`…).
    #[serde(default)]
    pub worker: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub artifacts: Vec<Artifact>,
    /// Only on open tasks.
    #[serde(default)]
    pub pulse: Option<TaskPulse>,
    /// `Some("mcp")` when an MCP client such as Claude Code dispatched the task; absent for domo's own.
    #[serde(default)]
    pub via: Option<String>,
}

/// What an open task is doing now. Elapsed time is counted here, from `run_started_at`.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskPulse {
    pub runs: u64,
    pub run_started_at: Option<f64>,
    pub doing: Option<String>,
    pub last_error: Option<String>,
    pub running_on: Option<String>,
    pub queued_on: Option<String>,
    pub retrying: bool,
    pub stalled: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScheduleKind {
    Once,
    Interval,
    Cron,
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleView {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub prompt: String,
    pub kind: ScheduleKind,
    #[serde(default)]
    pub cadence: Option<String>,
    #[serde(default)]
    pub tz: Option<String>,
    #[serde(default)]
    pub next_run_at: f64,
    #[serde(default)]
    pub last_fired_at: Option<f64>,
    #[serde(default)]
    pub created_at: f64,
}


#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectStatus {
    Active,
    Archived,
    #[serde(other)]
    Other,
}

/// Project metadata is decoded for wire compatibility; Rune does not render projects.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub id: String,
    pub name: String,
    pub status: ProjectStatus,
    pub created_at: f64,
    pub updated_at: f64,
    pub rev: u64,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub repo: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDetail {
    #[serde(flatten)]
    pub project: ProjectSummary,
    pub root_path: Option<String>,
    pub constraints_path: Option<String>,
    pub root_offline: Option<bool>,
    pub constraints_offline: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct ProjectStream {
    pub typing: String,
    pub activity: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct StateSnapshot {
    pub feed: Vec<FeedItem>,
    /// Unresolved decisions regardless of feed window age, for the Inbox view.
    #[serde(default, rename = "openDecisions")]
    pub open_decisions: Option<Vec<FeedItem>>,
    pub tasks: Vec<TaskView>,
    /// Armed reminders and recurring check-ins, sorted by `nextRunAt`.
    #[serde(default)]
    pub schedules: Vec<ScheduleView>,
    /// Absent on older daemons and in setup mode.
    #[serde(default)]
    pub projects: Vec<ProjectSummary>,
    #[serde(default, rename = "projectChat")]
    pub project_chat: bool,
    #[serde(default, rename = "projectStreams")]
    pub project_streams: Option<std::collections::HashMap<String, ProjectStream>>,
    #[serde(default)]
    pub typing: String,
    /// What domo is looking at before it answers, while it does.
    #[serde(default)]
    pub activity: Option<String>,
    /// Only from a domod in setup mode: why it can't run its agents yet.
    #[serde(default, rename = "setupRequired")]
    pub setup_required: Option<String>,
}

/// `GET /feed`: a page of older history, oldest first.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct FeedPage {
    pub feed: Vec<FeedItem>,
    /// Older items remain before this page.
    #[serde(default)]
    pub more: bool,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerEvent {
    Feed { item: FeedItem },
    Resolved { seq: u64 },
    Typing { delta: String },
    TypingEnd,
    Tasks { tasks: Vec<TaskView> },
    Schedules { schedules: Vec<ScheduleView> },
    Projects { projects: Vec<ProjectSummary> },
    /// domo's step in flight; `None` when it ends or domo starts to answer.
    Activity {
        #[serde(default)]
        label: Option<String>,
    },
    /// Something to post as a system notification; domod sends it only while no focused window is connected.
    /// `id` is the same for every window that gets it, so windows of one app post it once; absent from a domod
    /// older than it.
    Notify {
        #[serde(default)]
        id: Option<String>,
        title: String,
        body: String,
    },
    /// An event a newer domod sends that this window doesn't know.
    #[serde(other)]
    Other,
}

/// Rune has one live reply slot. Never append a project's deltas to it.
pub fn decode_event(data: &str) -> serde_json::Result<ServerEvent> {
    #[derive(Deserialize)]
    struct Wire {
        #[serde(rename = "projectId")]
        project_id: Option<String>,
        #[serde(flatten)]
        event: ServerEvent,
    }
    let wire: Wire = serde_json::from_str(data)?;
    Ok(match wire.event {
        ServerEvent::Typing { .. } | ServerEvent::TypingEnd | ServerEvent::Activity { .. }
            if wire.project_id.is_some() => ServerEvent::Other,
        event => event,
    })
}

/// A POST the window makes. `path` and `body` are what goes on the wire.
#[derive(Clone, Debug, PartialEq)]
pub enum Request {
    /// `attachments`: upload ids.
    Send { text: String, attachments: Vec<String>, artifact_ref: Option<ArtifactRef> },
    Decide { id: String, outcome: DecisionOutcome, text: Option<String> },
    CompleteTask { task_id: String },
    DiscardTask { task_id: String },
    ContinueTask { task_id: String },
    CancelSchedule { schedule_id: String },
}

impl Request {
    pub fn path(&self) -> String {
        match self {
            Request::Send { .. } => "/send".into(),
            Request::Decide { id, .. } => format!("/decisions/{id}"),
            Request::CompleteTask { task_id } => format!("/tasks/{task_id}/complete"),
            Request::DiscardTask { task_id } => format!("/tasks/{task_id}/discard"),
            Request::ContinueTask { task_id } => format!("/tasks/{task_id}/continue"),
            Request::CancelSchedule { schedule_id } => format!("/schedules/{schedule_id}/cancel"),
        }
    }

    pub fn body(&self) -> Value {
        let mut body = match self {
            Request::Send { text, attachments, artifact_ref } => {
                let mut b = serde_json::json!({ "text": text });
                if !attachments.is_empty() {
                    b["attachments"] = serde_json::json!(attachments);
                }
                if let Some(r) = artifact_ref {
                    b["artifactRef"] = serde_json::to_value(r).unwrap_or(Value::Null);
                }
                b
            }
            Request::Decide { outcome, text, .. } => {
                let mut b = serde_json::json!({ "outcome": outcome });
                if let Some(text) = text { b["text"] = text.as_str().into(); }
                b
            }
            Request::CompleteTask { .. } | Request::DiscardTask { .. } | Request::ContinueTask { .. } | Request::CancelSchedule { .. } => serde_json::json!({}),
        };
        if let Value::Object(map) = &mut body { map.retain(|_, v| !v.is_null()); }
        body
    }
}

// Settings (docs/protocol.md §设置). Every role is optional on the wire: a first run's config.json has no models.

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ModelConfig {
    pub provider: String,
    #[serde(rename = "modelId")]
    pub model_id: String,
    #[serde(rename = "apiKeyEnv", default, skip_serializing_if = "Option::is_none")]
    pub api_key_env: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Models {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domo: Option<ModelConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coder: Option<ModelConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classifier: Option<ModelConfig>,
}

impl Models {
    pub const ROLES: [&str; 3] = ["domo", "coder", "classifier"];

    pub fn get(&self, role: &str) -> Option<&ModelConfig> {
        match role {
            "domo" => self.domo.as_ref(),
            "coder" => self.coder.as_ref(),
            "classifier" => self.classifier.as_ref(),
            _ => None,
        }
    }

    pub fn set(&mut self, role: &str, m: Option<ModelConfig>) {
        match role {
            "domo" => self.domo = m,
            "coder" => self.coder = m,
            "classifier" => self.classifier = m,
            _ => {}
        }
    }
}

fn two() -> i64 {
    2
}

pub const PI_THINKING_LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct TeammatePiConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct PiConfig {
    /// Unset: local `pi`'s own default model (`provider/modelId`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// One of `PI_THINKING_LEVELS`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    /// Set only in config.json by hand; Agents keeps it as it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bin: Option<String>,
}

/// `GET /pi`: whether the local `pi` CLI is there and which models it exposes.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiStatus {
    pub status: PiState,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub default_model: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PiState {
    Ready,
    NotFound,
    Error,
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct TeammateCodexConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TeammateConfig {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub runtime: CoderRuntime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pi: Option<TeammatePiConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex: Option<TeammateCodexConfig>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EditableConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub teammates: Option<Vec<TeammateConfig>>,
    #[serde(default = "two")]
    pub coders: i64,
    #[serde(default)]
    pub models: Models,
    /// Where agents work; domod fills it in when unset and keeps it when a save leaves it out.
    #[serde(rename = "workspacesDir", default, skip_serializing_if = "Option::is_none")]
    pub workspaces_dir: Option<String>,
    /// What runs the coder's tasks. An older domod sends neither this nor `codex`: Pi, with Codex's defaults.
    #[serde(rename = "coderRuntime", default)]
    pub coder_runtime: CoderRuntime,
    #[serde(default)]
    pub pi: PiConfig,
    #[serde(default)]
    pub codex: CodexConfig,
    /// Opt-in features; an older domod sends none and ignores it on a save.
    #[serde(default)]
    pub experimental: ExperimentalConfig,
}

/// Switches for features still settling, all off by default.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExperimentalConfig {
    /// MCP clients such as Claude Code may dispatch, follow and answer tasks (`GET/POST /tasks`, …).
    #[serde(default)]
    pub mcp: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CoderRuntime {
    #[default]
    Pi,
    Codex,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum CodexAuth {
    /// The login `codex login` saved.
    #[default]
    #[serde(rename = "chatgpt")]
    ChatGpt,
    #[serde(rename = "apiKey")]
    ApiKey,
}

fn openai_key() -> String {
    "OPENAI_API_KEY".into()
}

/// How hard Codex's model may reason, as domod accepts it; an older domod sends none and runs Codex's own default.
pub const CODEX_EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

fn high() -> String {
    "high".into()
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CodexConfig {
    /// Unset: Codex's own default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub auth: CodexAuth,
    #[serde(rename = "apiKeyEnv", default = "openai_key")]
    pub api_key_env: String,
    /// One of `CODEX_EFFORTS`; a string, so a value this window doesn't know still loads.
    #[serde(default = "high")]
    pub effort: String,
    /// Set only in config.json by hand; Agents keeps it as it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bin: Option<String>,
}

impl Default for CodexConfig {
    fn default() -> Self {
        CodexConfig { model: None, auth: CodexAuth::default(), api_key_env: openai_key(), effort: high(), bin: None }
    }
}

/// `GET /codex`: whether the Codex CLI is there and signed in, and the models it offers.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexStatus {
    pub status: CodexState,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub plan: Option<String>,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub default_model: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodexState {
    Ready,
    NotLoggedIn,
    NotFound,
    Error,
    #[serde(other)]
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyStatus {
    Saved,
    Environment,
    Missing,
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct Provider {
    pub id: String,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(rename = "keyEnv", default)]
    pub key_env: String,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct SettingsView {
    pub config: EditableConfig,
    #[serde(default)]
    pub keys: std::collections::BTreeMap<String, KeyStatus>,
    #[serde(default)]
    pub providers: Vec<Provider>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct SettingsError {
    pub path: String,
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_daemon_fixture_decodes_with_question_and_tasks() {
        let s: StateSnapshot = serde_json::from_str(include_str!("../fixtures/state.json")).unwrap();
        let decisions: Vec<DecisionCard> = s.feed.iter().filter_map(FeedItem::decision).collect();
        assert_eq!(decisions.len(), 1);
        let q = decisions.iter().find(|d| d.id == "call:q1").expect("a question decision");
        assert_eq!(q.tag, "Question");
        assert_eq!(q.tone, DecisionTone::Active);
        assert_eq!(q.subject, "Clean build");
        assert_eq!(q.agent, "coder-2");
        assert_eq!(q.task_id.as_deref(), Some("task:f20c258b"));
        assert_eq!(q.subtitle.as_deref(), Some("coder-2"));
        assert_eq!(q.offers.reply.as_ref().map(|o| o.label.as_str()), Some("Send"));
        assert!(q.chat_settles);
        assert!(matches!(&q.evidence, DecisionEvidence::Generic { summary: Some(sum), .. } if sum == "Should build/ be removed permanently?"));

        let in_review = s.tasks.iter().find(|t| t.id == "task:c57a3762").expect("in_review task");
        assert_eq!(in_review.status, TaskStatus::InReview);
        assert_eq!(in_review.worker.as_deref(), Some("coder-1"));
        assert_eq!(in_review.summary.as_deref(), Some("Added feature.txt."));
        assert!(in_review.artifacts.is_empty());

        let waiting = s.tasks.iter().find(|t| t.id == "task:f20c258b").expect("awaiting task");
        assert_eq!(waiting.status, TaskStatus::AwaitingUser);
        assert_eq!(waiting.worker.as_deref(), Some("coder-2"));
        assert_eq!(waiting.pulse.as_ref().map(|p| p.runs), Some(1));

        let user = s.feed.iter().find(|i| i.kind == FeedKind::User).expect("the user's message");
        assert_eq!(user.attachments.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["build.log"]);
    }

    #[test]
    fn feed_item_and_task_artifacts_decode_cleanly() {
        let item: FeedItem = serde_json::from_value(serde_json::json!({
            "seq": 9, "at": 0, "kind": "domo", "body": "Here is the output.", "data": null, "origin": null, "resolved": false,
            "artifacts": [{ "label": "shot.png", "path": "/tmp/shot.png" }]
        })).unwrap();
        assert_eq!(item.artifacts, [Artifact { id: None, rev: None, kind: None, label: "shot.png".into(), path: "/tmp/shot.png".into() }]);

        let task: TaskView = serde_json::from_value(serde_json::json!({
            "id": "task:1", "title": "Render", "status": "completed", "worker": "coder-1",
            "summary": "Rendered frame.",
            "artifacts": [{ "label": "out.png", "path": "/tmp/out.png" }]
        })).unwrap();
        assert_eq!(task.summary.as_deref(), Some("Rendered frame."));
        assert_eq!(task.artifacts, [Artifact { id: None, rev: None, kind: None, label: "out.png".into(), path: "/tmp/out.png".into() }]);
    }

    #[test]
    fn generic_decisions_and_legacy_cards_decode_to_decision_card() {
        let generic: FeedItem = serde_json::from_value(serde_json::json!({
            "seq": 10, "at": 0, "kind": "decision", "body": "Ship release?", "resolved": false,
            "data": {
                "id": "custom:1", "kind": "custom", "tag": "Choice", "tone": "active",
                "subject": "Release 1.2", "agent": "domo", "chatSettles": true,
                "offers": { "approve": { "label": "Ship" }, "deny": { "label": "Hold" } },
                "evidence": { "kind": "generic", "summary": "Ready", "rows": [{ "label": "Version", "value": "1.2.0", "mono": true }] }
            }
        })).unwrap();
        let d = generic.decision().expect("generic decision decodes");
        assert_eq!(d.offers.approve.unwrap().label, "Ship");
        assert!(matches!(d.evidence, DecisionEvidence::Generic { rows, .. } if rows.len() == 1 && rows[0].mono));

        let legacy_approval: FeedItem = serde_json::from_value(serde_json::json!({
            "seq": 11, "at": 0, "kind": "approval", "body": "clean: rm -rf", "resolved": false,
            "data": { "callId": "b9", "agent": "coder-1", "kind": "approval", "tool": "bash", "args": { "command": "rm -rf" }, "taskId": "task:1", "title": "Clean", "repo": "app" }
        })).unwrap();
        let legacy_d = legacy_approval.decision().expect("legacy approval adapts cleanly");
        assert_eq!(legacy_d.id, "call:b9");
        assert!(!legacy_d.chat_settles);
        assert!(matches!(legacy_d.evidence, DecisionEvidence::Call { tool, .. } if tool == "bash"));

        let legacy_receipt_evidence: FeedItem = serde_json::from_value(serde_json::json!({
            "seq": 12, "at": 0, "kind": "decision", "body": "Add feature file: feature.txt exists", "resolved": false,
            "data": {
                "id": "receipt:task:1:abc", "kind": "receipt", "tag": "Verified", "tone": "pass",
                "subject": "Add feature file", "agent": "verifier", "taskId": "task:1",
                "offers": {}, "chatSettles": true,
                "evidence": { "kind": "receipt", "branch": "domo/1", "receipt": { "commit": "abc", "cleanMerge": true } }
            }
        })).unwrap();
        let legacy_r = legacy_receipt_evidence.decision().expect("legacy receipt evidence decodes leniently");
        assert_eq!(legacy_r.evidence, DecisionEvidence::Other);
    }

    #[test]
    fn settings_round_trip_keeps_the_config_domod_sent() {
        let raw: Value = serde_json::from_str(include_str!("../fixtures/settings.json")).unwrap();
        let view: SettingsView = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(serde_json::to_value(&view.config).unwrap(), raw["config"], "what goes back out is what came in");
        assert!(view.providers.iter().any(|p| p.models.len() > 20), "the fixture has a long model list");
        assert_eq!(view.keys.get("ANTHROPIC_API_KEY"), Some(&KeyStatus::Saved));
    }

    #[test]
    fn a_first_run_with_no_models_and_legacy_config_fields_still_decodes() {
        let view: SettingsView = serde_json::from_str(
            r#"{"config":{"repos":{},"coders":2,"models":{"verifier":null,"classifier":null}},"keys":{},"providers":[]}"#,
        )
        .unwrap();
        assert_eq!(view.config.models, Models::default());
        // Nothing is invented on the way back: absent roles stay absent.
        assert_eq!(serde_json::to_value(&view.config.models).unwrap(), serde_json::json!({}));
    }

    #[test]
    fn legacy_task_statuses_and_fields_decode_leniently() {
        for (raw, expected) in [
            ("verifying", TaskStatus::Active),
            ("ready_to_merge", TaskStatus::Completed),
            ("in_review", TaskStatus::InReview),
            ("merged", TaskStatus::Completed),
            ("completed", TaskStatus::Completed),
            ("closed", TaskStatus::Closed),
            ("dead", TaskStatus::Dead),
            ("queued", TaskStatus::Queued),
            ("active", TaskStatus::Active),
            ("awaiting_user", TaskStatus::AwaitingUser),
            ("paused", TaskStatus::Other),
        ] {
            let t: TaskView = serde_json::from_value(serde_json::json!({
                "id": "task:1", "repo": "r", "branch": "domo/1", "prUrl": "https://example.com/pr/1",
                "title": "t", "status": raw, "receipt": { "weird": true }, "updatedAt": 5,
                "pulse": { "runs": 2, "commits": 1, "baseAhead": 3 }
            }))
            .unwrap();
            assert_eq!(t.status, expected, "{raw}");
            assert_eq!(t.updated_at, 5.0);
            assert_eq!(t.pulse.map(|p| p.runs), Some(2));
        }
    }

    #[test]
    fn unknown_kinds_and_statuses_decode_instead_of_failing() {
        let ev: ServerEvent = serde_json::from_str(
            r#"{"type":"feed","item":{"seq":9,"at":1,"kind":"sticker","body":"x","data":null,"origin":null,"resolved":false}}"#,
        )
        .unwrap();
        assert!(matches!(ev, ServerEvent::Feed { item } if item.kind == FeedKind::Other));
        let ev: ServerEvent =
            serde_json::from_str(r#"{"type":"tasks","tasks":[{"id":"task:1","title":"t","status":"paused"}]}"#).unwrap();
        assert!(matches!(ev, ServerEvent::Tasks { tasks } if tasks[0].status == TaskStatus::Other));
    }

    #[test]
    fn unknown_event_types_and_fields_decode_instead_of_failing() {
        let ev: ServerEvent = serde_json::from_str(r#"{"type":"confetti","colour":"gold"}"#).unwrap();
        assert_eq!(ev, ServerEvent::Other);
        let ev: ServerEvent = serde_json::from_str(r#"{"type":"activity","label":"Reading a.ts","icon":"eye"}"#).unwrap();
        assert_eq!(ev, ServerEvent::Activity { label: Some("Reading a.ts".into()) });
        let t: TaskView = serde_json::from_str(
            r#"{"id":"task:1","title":"t","status":"active","pulse":{"runs":2,"doing":null,"heartbeat":3}}"#,
        )
        .unwrap();
        assert_eq!(t.pulse.map(|p| p.runs), Some(2));
    }

    #[test]
    fn a_notify_event_decodes_with_its_title_and_body() {
        let ev: ServerEvent =
            serde_json::from_str(r#"{"type":"notify","id":"n-1","title":"Domo · Task done","body":"Task completed.","seq":3}"#).unwrap();
        assert_eq!(ev, ServerEvent::Notify { id: Some("n-1".into()), title: "Domo · Task done".into(), body: "Task completed.".into() });
    }

    #[test]
    fn queued_task_and_open_decisions_decode_cleanly() {
        let t: TaskView = serde_json::from_str(
            r#"{"id":"task:q1","title":"Queued work","status":"queued","worker":null,"updatedAt":5}"#,
        )
        .unwrap();
        assert_eq!(t.status, TaskStatus::Queued);
        assert_eq!(t.worker, None);

        let with_open: StateSnapshot = serde_json::from_value(serde_json::json!({
            "feed": [],
            "openDecisions": [{
                "seq": 2, "at": 100, "kind": "decision", "body": "Allow?", "resolved": false,
                "data": { "id": "call:1", "kind": "call", "tag": "Approval", "tone": "attention", "subject": "S", "agent": "coder-1", "offers": {}, "chatSettles": false, "evidence": { "kind": "generic" } }
            }],
            "tasks": [],
            "typing": ""
        }))
        .unwrap();
        assert_eq!(with_open.open_decisions.as_ref().map(Vec::len), Some(1));

        let legacy: StateSnapshot = serde_json::from_str(r#"{"feed":[],"tasks":[],"typing":""}"#).unwrap();
        assert_eq!(legacy.open_decisions, None);
        assert!(legacy.schedules.is_empty());
    }

    #[test]
    fn schedules_and_unknown_schedule_kinds_decode_cleanly() {
        let ev: ServerEvent = serde_json::from_value(serde_json::json!({
            "type": "schedules",
            "schedules": [
                {
                    "id": "sched:01234567",
                    "title": "Morning check-in",
                    "prompt": "Summarize open tasks",
                    "kind": "cron",
                    "cadence": "Weekdays at 09:00",
                    "tz": "Asia/Shanghai",
                    "nextRunAt": 1795222800000.0,
                    "lastFiredAt": null,
                    "createdAt": 1795136400000.0
                },
                {
                    "id": "sched:89abcdef",
                    "title": "Future type",
                    "prompt": "Check",
                    "kind": "solar",
                    "nextRunAt": 1795226400000.0
                }
            ]
        }))
        .unwrap();
        let ServerEvent::Schedules { schedules } = ev else { panic!("expected schedules event") };
        assert_eq!(schedules.len(), 2);
        assert_eq!(schedules[0].kind, ScheduleKind::Cron);
        assert_eq!(schedules[0].cadence.as_deref(), Some("Weekdays at 09:00"));
        assert_eq!(schedules[0].tz.as_deref(), Some("Asia/Shanghai"));
        assert_eq!(schedules[1].kind, ScheduleKind::Other);
    }

    #[test]
    fn projects_decode_in_new_and_legacy_snapshots_and_events() {
        let mut raw: Value = serde_json::from_str(include_str!("../fixtures/state.json")).unwrap();
        let fixture: StateSnapshot = serde_json::from_value(raw.clone()).unwrap();
        let project = &fixture.projects[0];
        assert!(fixture.project_chat);
        assert!(fixture.project_streams.unwrap().is_empty());
        assert_eq!(decode_event(r#"{"type":"typing","projectId":"proj:A","delta":"A"}"#).unwrap(), ServerEvent::Other);
        assert_eq!(decode_event(r#"{"type":"typing_end"}"#).unwrap(), ServerEvent::TypingEnd);
        assert_eq!(fixture.feed[0].project_id, None);
        assert_eq!(fixture.feed.last().unwrap().project_id.as_ref(), Some(&project.id));
        assert!(fixture.tasks[0].work_item_id.as_deref().unwrap().starts_with("work:"));
        assert_eq!(fixture.tasks[0].project_id.as_ref(), Some(&project.id));
        assert_eq!(fixture.tasks[1].project_id, None);
        assert_eq!(fixture.tasks[0].constraints_status, None);
        let sample: Value = serde_json::from_str(include_str!("../fixtures/project.json")).unwrap();
        let detail: ProjectDetail = serde_json::from_value(sample["detail"].clone()).unwrap();
        let task: TaskView = serde_json::from_value(sample["task"].clone()).unwrap();
        assert_eq!(detail.constraints_offline, Some(false));
        assert_eq!(task.constraints_status.as_deref(), Some("included"));
        assert!(project.id.starts_with("proj:"));
        assert_eq!(project.name, "Domo");
        assert_eq!(project.status, ProjectStatus::Active);
        assert_eq!(project.repo.as_deref(), Some("github.com/bubbleptr/domo"));
        let mut projects = raw.as_object_mut().unwrap().remove("projects").unwrap();
        raw.as_object_mut().unwrap().remove("projectChat");
        raw.as_object_mut().unwrap().remove("projectStreams");
        let legacy = serde_json::from_value::<StateSnapshot>(raw).unwrap();
        assert!(legacy.projects.is_empty());
        assert!(!legacy.project_chat);
        assert_eq!(legacy.project_streams, None);
        projects[0].as_object_mut().unwrap().remove("repo");
        for (status, expected) in [("archived", ProjectStatus::Archived), ("paused", ProjectStatus::Other)] {
            projects[0]["status"] = serde_json::json!(status);
            let event: ServerEvent = serde_json::from_value(serde_json::json!({
                "type": "projects", "projects": projects, "futureField": true
            })).unwrap();
            let ServerEvent::Projects { projects } = event else { panic!("missing project event") };
            assert_eq!(projects[0].status, expected);
            assert_eq!(projects[0].repo, None);
        }
    }

    #[test]
    fn teammate_config_workspace_round_trips_and_omits_when_absent() {
        let with_ws: TeammateConfig = serde_json::from_value(serde_json::json!({
            "name": "前端助手",
            "workspace": "agent-1a2b3c4d",
            "runtime": "pi",
            "model": { "provider": "anthropic", "modelId": "claude-sonnet-5-5" }
        }))
        .unwrap();
        assert_eq!(with_ws.workspace.as_deref(), Some("agent-1a2b3c4d"));
        assert_eq!(serde_json::to_value(&with_ws).unwrap()["workspace"], "agent-1a2b3c4d");

        let legacy: TeammateConfig = serde_json::from_value(serde_json::json!({
            "name": "coder-1",
            "runtime": "codex"
        }))
        .unwrap();
        assert_eq!(legacy.workspace, None);
        assert!(serde_json::to_value(&legacy).unwrap().get("workspace").is_none());
    }

    #[test]
    fn pi_status_and_config_decode_and_round_trip() {
        let status: PiStatus = serde_json::from_value(serde_json::json!({
            "status": "ready",
            "models": ["radius/balanced", "deepseek/deepseek-flash"],
            "defaultModel": "radius/balanced"
        }))
        .unwrap();
        assert_eq!(status.status, PiState::Ready);
        assert_eq!(status.default_model.as_deref(), Some("radius/balanced"));

        let legacy_cfg: EditableConfig = serde_json::from_value(serde_json::json!({
            "coders": 1,
            "models": {}
        }))
        .unwrap();
        assert_eq!(legacy_cfg.pi, PiConfig::default());

        let pi_tm: TeammateConfig = serde_json::from_value(serde_json::json!({
            "name": "coder-1",
            "runtime": "pi",
            "pi": { "model": "radius/balanced", "thinking": "high" }
        }))
        .unwrap();
        assert_eq!(
            pi_tm.pi,
            Some(TeammatePiConfig { model: Some("radius/balanced".into()), thinking: Some("high".into()) })
        );
    }

    #[test]
    fn front_model_thinking_and_classifier_round_trip() {
        let cfg: EditableConfig = serde_json::from_value(serde_json::json!({
            "coders": 1,
            "models": {
                "domo": { "provider": "google", "modelId": "gemini-4-neon", "thinking": "high" },
                "classifier": { "provider": "google", "modelId": "gemini-2.5-flash-lite", "apiKeyEnv": "GEMINI_API_KEY" }
            }
        }))
        .unwrap();
        assert_eq!(cfg.models.domo.as_ref().and_then(|m| m.thinking.as_deref()), Some("high"));
        assert_eq!(cfg.models.classifier.as_ref().map(|m| m.model_id.as_str()), Some("gemini-2.5-flash-lite"));
        let out = serde_json::to_value(&cfg).unwrap();
        assert_eq!(out["models"]["domo"]["thinking"], "high");
        assert!(out["models"]["classifier"].get("thinking").is_none());
        assert_eq!(out["models"]["classifier"]["modelId"], "gemini-2.5-flash-lite");
    }

    #[test]
    fn extended_artifacts_and_artifact_ref_decode_leniently_and_serialize() {
        let item: FeedItem = serde_json::from_value(serde_json::json!({
            "seq": 11,
            "at": 1,
            "kind": "domo",
            "body": "Draft plan attached.",
            "data": null,
            "origin": null,
            "resolved": false,
            "artifacts": [
                { "id": "art:plan-1", "rev": 2, "kind": "document", "label": "Plan", "path": "/tmp/plan-v2.md" },
                { "id": "art:tbl-1", "rev": 1, "kind": "future_widget", "label": "Future", "path": "/tmp/x.bin" }
            ]
        }))
        .unwrap();
        assert_eq!(item.artifacts[0].id.as_deref(), Some("art:plan-1"));
        assert_eq!(item.artifacts[0].rev, Some(2));
        assert_eq!(item.artifacts[0].kind, Some(ArtifactKind::Document));
        assert_eq!(item.artifacts[1].kind, Some(ArtifactKind::Other));

        let user_item: FeedItem = serde_json::from_value(serde_json::json!({
            "seq": 12,
            "at": 2,
            "kind": "user",
            "body": "Make step 2 async.",
            "data": null,
            "origin": null,
            "resolved": false,
            "artifactRef": {
                "id": "art:plan-1",
                "rev": 2,
                "label": "Plan",
                "path": "/tmp/plan-v2.md",
                "kind": "document",
                "anchor": "Step 2",
                "excerpt": "Step 2 handles auth",
                "comments": [{ "quote": "handles auth", "body": "Make async" }]
            }
        }))
        .unwrap();
        let ref_ = user_item.artifact_ref.expect("artifactRef decodes");
        assert_eq!(ref_.id.as_deref(), Some("art:plan-1"));
        assert_eq!(ref_.rev, Some(2));
        assert_eq!(ref_.kind, Some(ArtifactKind::Document));
        assert_eq!(ref_.anchor.as_deref(), Some("Step 2"));
        assert_eq!(ref_.comments, vec![ArtifactComment { quote: "handles auth".into(), body: "Make async".into() }]);

        let req_plain = Request::Send { text: "hi".into(), attachments: vec![], artifact_ref: None };
        assert_eq!(req_plain.body(), serde_json::json!({ "text": "hi" }));

        let req_ref = Request::Send {
            text: "revise".into(),
            attachments: vec![],
            artifact_ref: Some(ref_),
        };
        let body = req_ref.body();
        assert_eq!(body["text"], "revise");
        assert_eq!(body["artifactRef"]["anchor"], "Step 2");
        assert_eq!(body["artifactRef"]["kind"], "document");
        assert_eq!(body["artifactRef"]["comments"][0]["quote"], "handles auth");
    }
}
