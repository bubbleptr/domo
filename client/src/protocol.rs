//! The wire types of `daemon/src/protocol.ts` (documented in `docs/protocol.md`). Decoding is lenient:
//! an unknown kind or status is kept as `Other`, and card `data` stays untyped JSON until it is read by `kind`.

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
    /// Decodes a `decision` item, or converts a legacy pre-#49 `approval` / `receipt` item into one.
    pub fn decision(&self) -> Option<DecisionCard> {
        match self.kind {
            FeedKind::Decision => serde_json::from_value(self.data.clone()).ok(),
            FeedKind::Approval => {
                let old: ApprovalCard = serde_json::from_value(self.data.clone()).ok()?;
                let question = old.kind == ApprovalKind::Question;
                let subtitle = [old.repo.as_deref(), Some(old.agent.as_str())]
                    .into_iter()
                    .flatten()
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(" · ");
                Some(DecisionCard {
                    id: format!("call:{}", old.call_id),
                    kind: "call".into(),
                    tag: if question { "Question" } else { "Approval" }.into(),
                    tone: if question { DecisionTone::Active } else { DecisionTone::Attention },
                    subject: old.title.unwrap_or_else(|| if old.agent.is_empty() { "Approval".into() } else { old.agent.clone() }),
                    agent: old.agent,
                    task_id: old.task_id,
                    repo: old.repo,
                    subtitle: (!subtitle.is_empty()).then_some(subtitle),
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
            FeedKind::Receipt => {
                let old: ReceiptCard = serde_json::from_value(self.data.clone()).ok()?;
                let commit12: String = old.receipt.commit.chars().take(12).collect();
                let commit7: String = old.receipt.commit.chars().take(7).collect();
                let verified = old.receipt.verdict == "verified";
                Some(DecisionCard {
                    id: format!("receipt:{}:{commit12}", old.task_id),
                    kind: "receipt".into(),
                    tag: if verified { "Verified" } else { "Rejected" }.into(),
                    tone: if verified { DecisionTone::Pass } else { DecisionTone::Danger },
                    subject: old.title,
                    agent: "verifier".into(),
                    task_id: Some(old.task_id),
                    repo: Some(old.repo.clone()),
                    subtitle: Some(format!("{} · {} · {commit7}", old.repo, old.branch)),
                    offers: DecisionOffers {
                        approve: Some(DecisionOffer { label: "Deliver".into() }),
                        deny: Some(DecisionOffer { label: "Discard".into() }),
                        reply: Some(DecisionReplyOffer { label: "Send back…".into(), submit_label: Some("Send back".into()), optional: true }),
                    },
                    chat_settles: true,
                    evidence: DecisionEvidence::Receipt { branch: old.branch, receipt: old.receipt },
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
    Receipt {
        branch: String,
        receipt: VerificationReceipt,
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
    pub repo: Option<String>,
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
    Admit,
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
    #[serde(default)]
    repo: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReceiptCard {
    task_id: String,
    title: String,
    repo: String,
    branch: String,
    receipt: VerificationReceipt,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationReceipt {
    pub commit: String,
    pub clean_merge: bool,
    #[serde(default)]
    pub base: Option<String>,
    #[serde(default)]
    pub base_commit: Option<String>,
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
    Queued,
    Active,
    Verifying,
    AwaitingUser,
    ReadyToMerge,
    InReview,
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
    #[serde(default)]
    pub pr_url: Option<String>,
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
    pub base_ahead: Option<u64>,
    pub run_started_at: Option<f64>,
    pub doing: Option<String>,
    pub last_error: Option<String>,
    pub running_on: Option<String>,
    pub queued_on: Option<String>,
    pub retrying: bool,
    pub stalled: bool,
}

impl TaskView {
    pub fn receipt(&self) -> Option<VerificationReceipt> {
        serde_json::from_value(self.receipt.clone()).ok()
    }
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

/// A POST the window makes. `path` and `body` are what goes on the wire.
#[derive(Clone, Debug, PartialEq)]
pub enum Request {
    /// `attachments`: upload ids.
    Send { text: String, attachments: Vec<String> },
    Decide { id: String, outcome: DecisionOutcome, text: Option<String> },
    DiscardTask { task_id: String },
    ContinueTask { task_id: String },
    CancelSchedule { schedule_id: String },
}

impl Request {
    pub fn path(&self) -> String {
        match self {
            Request::Send { .. } => "/send".into(),
            Request::Decide { id, .. } => format!("/decisions/{id}"),
            Request::DiscardTask { task_id } => format!("/tasks/{task_id}/discard"),
            Request::ContinueTask { task_id } => format!("/tasks/{task_id}/continue"),
            Request::CancelSchedule { schedule_id } => format!("/schedules/{schedule_id}/cancel"),
        }
    }

    pub fn body(&self) -> Value {
        let mut body = match self {
            Request::Send { text, attachments } if attachments.is_empty() => serde_json::json!({ "text": text }),
            Request::Send { text, attachments } => serde_json::json!({ "text": text, "attachments": attachments }),
            Request::Decide { outcome, text, .. } => {
                let mut b = serde_json::json!({ "outcome": outcome });
                if let Some(text) = text { b["text"] = text.as_str().into(); }
                b
            }
            Request::DiscardTask { .. } | Request::ContinueTask { .. } | Request::CancelSchedule { .. } => serde_json::json!({}),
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

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RepoDelivery {
    #[default]
    Local,
    Pr,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RepoConfig {
    pub path: String,
    #[serde(default = "main_branch")]
    pub base: String,
    #[serde(default)]
    pub delivery: RepoDelivery,
    #[serde(default)]
    pub checks: Vec<CheckConfig>,
}

fn main_branch() -> String {
    "main".into()
}

fn two() -> i64 {
    2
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
    pub description: Option<String>,
    #[serde(default)]
    pub runtime: CoderRuntime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex: Option<TeammateCodexConfig>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EditableConfig {
    #[serde(default)]
    pub repos: std::collections::BTreeMap<String, RepoConfig>,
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
    fn the_daemon_fixture_decodes_with_both_cards() {
        let s: StateSnapshot = serde_json::from_str(include_str!("../fixtures/state.json")).unwrap();
        let decisions: Vec<DecisionCard> = s.feed.iter().filter_map(FeedItem::decision).collect();
        assert_eq!(decisions.len(), 2);
        let receipt = decisions.iter().find(|d| d.id.starts_with("receipt:")).expect("a receipt decision");
        assert!(matches!(&receipt.evidence, DecisionEvidence::Receipt { receipt, .. } if receipt.checks.iter().all(|c| c.passed)));
        assert_eq!(receipt.offers.approve.as_ref().map(|o| o.label.as_str()), Some("Deliver"));
        assert!(receipt.chat_settles);
        let call = decisions.iter().find(|d| d.id == "call:b1").expect("an approval decision");
        assert!(matches!(&call.evidence, DecisionEvidence::Call { args, .. } if args["command"] == "rm -rf build"));
        assert_eq!(call.offers.approve.as_ref().map(|o| o.label.as_str()), Some("Allow"));
        assert!(!call.chat_settles);
        assert_eq!(s.tasks.iter().filter(|t| t.status == TaskStatus::AwaitingUser).count(), 1);
        let user = s.feed.iter().find(|i| i.kind == FeedKind::User).expect("the user's message");
        assert_eq!(user.attachments.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["build.log"]);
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

    #[test]
    fn a_notify_event_decodes_with_its_title_and_body() {
        let ev: ServerEvent =
            serde_json::from_str(r#"{"type":"notify","id":"n-1","title":"Domo · PR merged","body":"PR merged for x.","seq":3}"#).unwrap();
        assert_eq!(ev, ServerEvent::Notify { id: Some("n-1".into()), title: "Domo · PR merged".into(), body: "PR merged for x.".into() });
    }

    #[test]
    fn pr_delivery_fields_decode_cleanly() {
        let t: TaskView = serde_json::from_value(serde_json::json!({
            "id": "task:42", "repo": "app", "title": "PR task", "status": "in_review",
            "prUrl": "https://github.com/org/app/pull/42",
            "pulse": { "runs": 3, "commits": 1, "baseAhead": 2 },
            "receipt": {
                "commit": "abc1234", "cleanMerge": true, "base": "origin/main", "baseCommit": "def5678",
                "checks": [], "artifacts": [], "verdict": "verified", "summary": "ok"
            }
        }))
        .unwrap();
        assert_eq!(t.status, TaskStatus::InReview);
        assert_eq!(t.pr_url.as_deref(), Some("https://github.com/org/app/pull/42"));
        assert_eq!(t.pulse.as_ref().and_then(|p| p.base_ahead), Some(2));
        let r = t.receipt().unwrap();
        assert_eq!(r.base.as_deref(), Some("origin/main"));
        assert_eq!(r.base_commit.as_deref(), Some("def5678"));

        let pr_repo: RepoConfig = serde_json::from_str(r#"{"path":"/a","base":"main","delivery":"pr"}"#).unwrap();
        assert_eq!(pr_repo.delivery, RepoDelivery::Pr);
        let default_repo: RepoConfig = serde_json::from_str(r#"{"path":"/a","base":"main"}"#).unwrap();
        assert_eq!(default_repo.delivery, RepoDelivery::Local);
    }

    #[test]
    fn queued_task_and_open_decisions_decode_cleanly() {
        let t: TaskView = serde_json::from_str(
            r#"{"id":"task:q1","repo":"app","title":"Queued work","status":"queued","worker":null,"updatedAt":5}"#,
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
}
