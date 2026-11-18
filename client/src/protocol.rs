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
    #[serde(default)]
    pub checks: Vec<Check>,
    #[serde(default)]
    pub artifacts: Vec<Artifact>,
    #[serde(default)]
    pub verdict: String,
    #[serde(default)]
    pub summary: String,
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
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct StateSnapshot {
    pub feed: Vec<FeedItem>,
    pub tasks: Vec<TaskView>,
    #[serde(default)]
    pub typing: String,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerEvent {
    Feed { item: FeedItem },
    Resolved { seq: u64 },
    Typing { delta: String },
    TypingEnd,
    Tasks { tasks: Vec<TaskView> },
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
    Send { text: String },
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
            Request::Send { text } => serde_json::json!({ "text": text }),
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
}
