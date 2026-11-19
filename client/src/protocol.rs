//! The wire types of `daemon/src/protocol.ts` (documented in `docs/protocol.md`). Decoding is lenient:
//! an unknown kind or status is kept as `Other`, and card `data` stays untyped JSON until it is read by `kind`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FeedKind {
    User,
    Domo,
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

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct FeedItem {
    pub seq: u64,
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
    /// The card of an `approval` item, if its data decodes.
    pub fn approval(&self) -> Option<ApprovalCard> {
        (self.kind == FeedKind::Approval).then(|| serde_json::from_value(self.data.clone()).ok()).flatten()
    }

    /// The card of a `receipt` item, if its data decodes.
    pub fn receipt(&self) -> Option<ReceiptCard> {
        (self.kind == FeedKind::Receipt).then(|| serde_json::from_value(self.data.clone()).ok()).flatten()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalKind {
    Approval,
    Question,
    Harness,
    Admit,
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalCard {
    pub call_id: String,
    #[serde(default)]
    pub agent: String,
    pub kind: ApprovalKind,
    #[serde(default)]
    pub tool: String,
    #[serde(default)]
    pub args: Value,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub repo: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptCard {
    pub task_id: String,
    pub title: String,
    pub repo: String,
    pub branch: String,
    pub receipt: VerificationReceipt,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationReceipt {
    pub commit: String,
    pub clean_merge: bool,
    /// Absent on receipts from before domod recorded it.
    #[serde(default)]
    pub diff: Option<DiffStat>,
    #[serde(default)]
    pub checks: Vec<Check>,
    #[serde(default)]
    pub artifacts: Vec<Artifact>,
    #[serde(default)]
    pub verdict: String,
    #[serde(default)]
    pub summary: String,
}

/// What the commit changes against its base; `files` may list fewer than `changed`.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct DiffStat {
    pub changed: u64,
    pub added: u64,
    pub removed: u64,
    #[serde(default)]
    pub files: Vec<DiffFile>,
}

/// Line counts are absent for a binary file.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct DiffFile {
    pub path: String,
    pub added: Option<u64>,
    pub removed: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub name: String,
    pub passed: bool,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub duration_ms: f64,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct Artifact {
    pub label: String,
    pub path: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Active,
    Verifying,
    AwaitingUser,
    ReadyToMerge,
    Merged,
    Closed,
    Dead,
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskView {
    pub id: String,
    pub repo: String,
    pub title: String,
    pub status: TaskStatus,
    #[serde(default)]
    pub branch: Option<String>,
    /// A `VerificationReceipt`, kept as JSON and read with [`TaskView::receipt`], so one that doesn't fit
    /// can't fail the whole snapshot.
    #[serde(default)]
    pub receipt: Value,
    #[serde(default)]
    pub updated_at: f64,
    /// The coder of the pool serving it (`coder-1`…).
    #[serde(default)]
    pub worker: Option<String>,
    /// Only on open tasks.
    #[serde(default)]
    pub pulse: Option<TaskPulse>,
}

/// What an open task is doing now. Elapsed time is counted here, from `run_started_at`.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskPulse {
    pub runs: u64,
    pub commits: Option<u64>,
    pub run_started_at: Option<f64>,
    pub doing: Option<String>,
    pub last_error: Option<String>,
}

impl TaskView {
    pub fn receipt(&self) -> Option<VerificationReceipt> {
        serde_json::from_value(self.receipt.clone()).ok()
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct StateSnapshot {
    pub feed: Vec<FeedItem>,
    pub tasks: Vec<TaskView>,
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
    /// domo's step in flight; `None` when it ends or domo starts to answer.
    Activity {
        #[serde(default)]
        label: Option<String>,
    },
    /// An event a newer domod sends that this window doesn't know.
    #[serde(other)]
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Approve,
    Deny,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Merge,
    Discard,
    Rework,
}

/// A POST the window makes. `path` and `body` are what goes on the wire.
#[derive(Clone, Debug, PartialEq)]
pub enum Request {
    /// `attachments`: upload ids.
    Send { text: String, attachments: Vec<String> },
    Answer { call_id: String, verdict: Verdict, text: Option<String> },
    Act { task_id: String, action: Action, note: Option<String> },
}

impl Request {
    pub fn path(&self) -> String {
        match self {
            Request::Send { .. } => "/send".into(),
            Request::Answer { .. } => "/answer".into(),
            Request::Act { task_id, .. } => format!("/tasks/{task_id}/act"),
        }
    }

    pub fn body(&self) -> Value {
        let mut body = match self {
            Request::Send { text, attachments } if attachments.is_empty() => serde_json::json!({ "text": text }),
            Request::Send { text, attachments } => serde_json::json!({ "text": text, "attachments": attachments }),
            Request::Answer { call_id, verdict, text } => {
                let mut b = serde_json::json!({ "callId": call_id, "verdict": verdict });
                if let Some(text) = text { b["text"] = text.as_str().into(); }
                b
            }
            Request::Act { action, note, .. } => {
                let mut b = serde_json::json!({ "action": action });
                if let Some(note) = note { b["note"] = note.as_str().into(); }
                b
            }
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
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Models {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domo: Option<ModelConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coder: Option<ModelConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier: Option<ModelConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classifier: Option<ModelConfig>,
}

impl Models {
    pub const ROLES: [&str; 4] = ["domo", "coder", "verifier", "classifier"];

    pub fn get(&self, role: &str) -> Option<&ModelConfig> {
        match role {
            "domo" => self.domo.as_ref(),
            "coder" => self.coder.as_ref(),
            "verifier" => self.verifier.as_ref(),
            "classifier" => self.classifier.as_ref(),
            _ => None,
        }
    }

    pub fn set(&mut self, role: &str, m: Option<ModelConfig>) {
        match role {
            "domo" => self.domo = m,
            "coder" => self.coder = m,
            "verifier" => self.verifier = m,
            "classifier" => self.classifier = m,
            _ => {}
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CheckConfig {
    pub name: String,
    pub cmd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifacts: Option<Vec<String>>,
    /// Set only in config.json by hand; Settings keeps it as it is.
    #[serde(default, rename = "timeoutMs", skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RepoConfig {
    pub path: String,
    #[serde(default = "main_branch")]
    pub base: String,
    #[serde(default)]
    pub checks: Vec<CheckConfig>,
}

fn main_branch() -> String {
    "main".into()
}

fn two() -> i64 {
    2
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EditableConfig {
    #[serde(default)]
    pub repos: std::collections::BTreeMap<String, RepoConfig>,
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
    pub codex: CodexConfig,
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

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CodexConfig {
    /// Unset: Codex's own default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub auth: CodexAuth,
    #[serde(rename = "apiKeyEnv", default = "openai_key")]
    pub api_key_env: String,
    /// Set only in config.json by hand; Agents keeps it as it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bin: Option<String>,
}

impl Default for CodexConfig {
    fn default() -> Self {
        CodexConfig { model: None, auth: CodexAuth::default(), api_key_env: openai_key(), bin: None }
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
    fn the_daemon_fixture_decodes_with_both_cards() {
        let s: StateSnapshot = serde_json::from_str(include_str!("../fixtures/state.json")).unwrap();
        let approval = s.feed.iter().find_map(FeedItem::approval).expect("an approval card");
        assert_eq!(approval.args["command"], "rm -rf build");
        let receipt = s.feed.iter().find_map(FeedItem::receipt).expect("a receipt card");
        assert!(receipt.receipt.checks.iter().all(|c| c.passed));
        assert_eq!(s.tasks.iter().filter(|t| t.status == TaskStatus::AwaitingUser).count(), 1);
        let user = s.feed.iter().find(|i| i.kind == FeedKind::User).expect("the user's message");
        assert_eq!(user.attachments.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["build.log"]);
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
    fn a_first_run_with_no_models_and_a_null_classifier_still_decodes() {
        let view: SettingsView = serde_json::from_str(
            r#"{"config":{"repos":{},"coders":2,"models":{"classifier":null}},"keys":{},"providers":[]}"#,
        )
        .unwrap();
        assert_eq!(view.config.models, Models::default());
        // Nothing is invented on the way back: absent roles stay absent.
        assert_eq!(serde_json::to_value(&view.config.models).unwrap(), serde_json::json!({}));
    }

    #[test]
    fn a_task_whose_receipt_doesnt_fit_still_decodes() {
        let t: TaskView =
            serde_json::from_str(r#"{"id":"task:1","repo":"r","title":"t","status":"merged","receipt":{"weird":true},"updatedAt":5}"#)
                .unwrap();
        assert_eq!(t.receipt(), None);
        assert_eq!(t.updated_at, 5.0);
    }

    #[test]
    fn unknown_kinds_and_statuses_decode_instead_of_failing() {
        let ev: ServerEvent = serde_json::from_str(
            r#"{"type":"feed","item":{"seq":9,"at":1,"kind":"sticker","body":"x","data":null,"origin":null,"resolved":false}}"#,
        )
        .unwrap();
        assert!(matches!(ev, ServerEvent::Feed { item } if item.kind == FeedKind::Other));
        let ev: ServerEvent =
            serde_json::from_str(r#"{"type":"tasks","tasks":[{"id":"task:1","repo":"r","title":"t","status":"paused"}]}"#).unwrap();
        assert!(matches!(ev, ServerEvent::Tasks { tasks } if tasks[0].status == TaskStatus::Other));
    }

    #[test]
    fn unknown_event_types_and_fields_decode_instead_of_failing() {
        let ev: ServerEvent = serde_json::from_str(r#"{"type":"confetti","colour":"gold"}"#).unwrap();
        assert_eq!(ev, ServerEvent::Other);
        let ev: ServerEvent = serde_json::from_str(r#"{"type":"activity","label":"Reading a.ts","icon":"eye"}"#).unwrap();
        assert_eq!(ev, ServerEvent::Activity { label: Some("Reading a.ts".into()) });
        let t: TaskView = serde_json::from_str(
            r#"{"id":"task:1","repo":"r","title":"t","status":"active","pulse":{"runs":2,"doing":null,"heartbeat":3}}"#,
        )
        .unwrap();
        assert_eq!(t.pulse.map(|p| (p.runs, p.commits)), Some((2, None)));
    }
}
