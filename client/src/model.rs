//! What the window knows about domod: the feed ordered by `seq`, the task list and domo's in-progress text.
//! Snapshots and events both merge into it, so a reconnect that re-fetches `/state` never duplicates items.

use crate::protocol::{FeedItem, FeedPage, ScheduleView, ServerEvent, StateSnapshot, TaskStatus, TaskView};

/// Whether history older than the window's first item may still be fetched (`GET /feed`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Older {
    /// There may be some; nothing is being fetched.
    #[default]
    Idle,
    Loading,
    /// domod said there is no more.
    Exhausted,
}

/// How many items `GET /state` sends (the newest); a snapshot with fewer is the whole history.
pub const SNAPSHOT_FEED: usize = 200;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Model {
    pub feed: Vec<FeedItem>,
    /// Unresolved decision cards across all history, kept sorted by `seq`.
    pub open_decisions: Vec<FeedItem>,
    pub tasks: Vec<TaskView>,
    pub schedules: Vec<ScheduleView>,
    pub typing: String,
    /// What domo is doing before it answers: a transient line, gone once it speaks.
    pub activity: Option<String>,
    pub older: Older,
}

impl Model {
    pub fn from_snapshot(s: StateSnapshot) -> Model {
        let mut m = Model::default();
        m.load(s);
        m
    }

    /// Merges a `/state` snapshot: items by `seq`, open decisions synced, tasks and typing replaced.
    pub fn load(&mut self, s: StateSnapshot) {
        // domod in setup mode sends an empty feed whatever its database holds.
        if s.setup_required.is_none() && s.feed.len() < SNAPSHOT_FEED {
            self.older = Older::Exhausted;
        }
        for item in s.feed {
            self.upsert(item);
        }
        let mut open: Vec<FeedItem> = if let Some(items) = s.open_decisions {
            items
                .into_iter()
                .filter(|item| {
                    !item.resolved
                        && item.decision().is_some()
                        && self.feed.binary_search_by_key(&item.seq, |f| f.seq).ok().is_none_or(|i| !self.feed[i].resolved)
                })
                .collect()
        } else {
            self.feed.iter().filter(|f| !f.resolved && f.decision().is_some()).cloned().collect()
        };
        open.sort_by_key(|f| f.seq);
        open.dedup_by_key(|f| f.seq);
        self.open_decisions = open;
        self.tasks = s.tasks;
        self.schedules = s.schedules;
        self.typing = s.typing;
        self.activity = s.activity;
    }

    pub fn apply(&mut self, ev: ServerEvent) {
        match ev {
            ServerEvent::Feed { item } => {
                if item.kind == crate::protocol::FeedKind::Domo && item.project_id.is_none() {
                    self.typing.clear();
                    self.activity = None;
                }
                let seq = item.seq;
                self.upsert(item.clone());
                let resolved = self.feed.binary_search_by_key(&seq, |f| f.seq).is_ok_and(|i| self.feed[i].resolved);
                if !resolved && item.decision().is_some() {
                    match self.open_decisions.binary_search_by_key(&seq, |f| f.seq) {
                        Ok(i) => self.open_decisions[i] = item,
                        Err(i) => self.open_decisions.insert(i, item),
                    }
                } else {
                    self.open_decisions.retain(|f| f.seq != seq);
                }
            }
            ServerEvent::Resolved { seq } => {
                if let Ok(i) = self.feed.binary_search_by_key(&seq, |f| f.seq) {
                    self.feed[i].resolved = true;
                }
                self.open_decisions.retain(|f| f.seq != seq);
            }
            ServerEvent::Typing { delta } => {
                self.activity = None;
                self.typing.push_str(&delta);
            }
            ServerEvent::TypingEnd => self.typing.clear(),
            ServerEvent::Tasks { tasks } => self.tasks = tasks,
            ServerEvent::Schedules { schedules } => self.schedules = schedules,
            ServerEvent::Activity { label } => self.activity = label,
            // Posted by the events thread (`link`); nothing in the window changes.
            ServerEvent::Notify { .. } | ServerEvent::Other => {}
            // Decoded for compatibility, but projects have no Rune UI.
            ServerEvent::Projects { .. } => {}
        }
    }

    /// Open decision cards that have not been marked resolved locally or remotely.
    pub fn open_decisions(&self) -> Vec<&FeedItem> {
        self.open_decisions
            .iter()
            .filter(|item| self.feed.binary_search_by_key(&item.seq, |f| f.seq).ok().is_none_or(|i| !self.feed[i].resolved))
            .collect()
    }

    /// The seq to fetch older history before, when there may be some and no fetch is out.
    pub fn older_wanted(&self) -> Option<u64> {
        if self.older != Older::Idle {
            return None;
        }
        self.feed.first().map(|f| f.seq)
    }

    /// Merges a page of older history.
    pub fn older_page(&mut self, page: FeedPage) {
        for item in page.feed {
            self.upsert(item);
        }
        self.older = if page.more { Older::Idle } else { Older::Exhausted };
    }

    /// Replaces the item with the same `seq` or inserts it in order. A card once resolved stays resolved,
    /// so a stale copy (a snapshot taken before the `resolved` event) can't bring its buttons back.
    fn upsert(&mut self, mut item: FeedItem) {
        match self.feed.binary_search_by_key(&item.seq, |f| f.seq) {
            Ok(i) => {
                item.resolved |= self.feed[i].resolved;
                self.feed[i] = item;
            }
            Err(i) => self.feed.insert(i, item),
        }
    }

    /// Whether queued or in-flight work should hold a domod restart.
    pub fn tasks_running(&self) -> bool {
        self.tasks.iter().any(|t| {
            matches!(t.status, TaskStatus::Queued | TaskStatus::Active | TaskStatus::AwaitingUser)
                // A task can enter review before the worker finishes its run.
                || t.pulse.as_ref().is_some_and(|p| p.run_started_at.is_some() || p.running_on.is_some() || p.queued_on.is_some())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::FeedKind;

    fn item(seq: u64, kind: &str) -> FeedItem {
        serde_json::from_value(serde_json::json!({
            "seq": seq, "at": 0, "kind": kind, "body": format!("item {seq}"), "data": null, "origin": null, "resolved": false
        }))
        .unwrap()
    }

    fn task(id: &str, status: &str) -> TaskView {
        serde_json::from_value(serde_json::json!({ "id": id, "title": id, "status": status })).unwrap()
    }

    fn seqs(m: &Model) -> Vec<u64> {
        m.feed.iter().map(|f| f.seq).collect()
    }

    #[test]
    fn items_merge_by_seq_whatever_order_and_however_often_they_arrive() {
        let mut m = Model::default();
        for seq in [3, 1, 2, 3] {
            m.apply(ServerEvent::Feed { item: item(seq, "user") });
        }
        assert_eq!(seqs(&m), [1, 2, 3]);

        // A reconnect re-fetches the snapshot, which overlaps what the stream already delivered.
        m.load(StateSnapshot { feed: vec![item(2, "user"), item(4, "notice")], open_decisions: None, tasks: vec![], schedules: vec![], projects: vec![], project_chat: false, project_streams: None, typing: String::new(), activity: None, setup_required: None });
        assert_eq!(seqs(&m), [1, 2, 3, 4]);
    }

    #[test]
    fn a_resolved_card_stays_resolved_when_a_stale_snapshot_arrives() {
        let mut m = Model::default();
        m.apply(ServerEvent::Feed { item: item(5, "decision") });
        m.apply(ServerEvent::Resolved { seq: 5 });
        assert!(m.feed[0].resolved);
        m.load(StateSnapshot { feed: vec![item(5, "decision")], open_decisions: None, tasks: vec![], schedules: vec![], projects: vec![], project_chat: false, project_streams: None, typing: String::new(), activity: None, setup_required: None });
        assert!(m.feed[0].resolved);
        assert!(m.open_decisions().is_empty());
        // Resolving an item the window never saw changes nothing.
        m.apply(ServerEvent::Resolved { seq: 99 });
        assert_eq!(seqs(&m), [5]);
    }

    #[test]
    fn a_short_snapshot_is_the_whole_history_but_a_setup_placeholder_is_not() {
        let snapshot = |feed: Vec<FeedItem>, setup: Option<&str>| StateSnapshot {
            feed, open_decisions: None, tasks: vec![], schedules: vec![], projects: vec![], project_chat: false, project_streams: None, typing: String::new(), activity: None, setup_required: setup.map(str::to_owned),
        };
        let mut m = Model::default();
        // domod in setup mode sends an empty feed whatever its database holds; the snapshot after the restart is full.
        m.load(snapshot(vec![], Some("no model")));
        m.load(snapshot((1..=200).map(|seq| item(seq, "user")).collect(), None));
        assert_eq!(m.older_wanted(), Some(1));

        let mut m = Model::default();
        m.load(snapshot(vec![item(1, "user")], None));
        assert_eq!(m.older_wanted(), None);
    }

    #[test]
    fn typing_accumulates_until_domo_speaks() {
        let mut m = Model::default();
        m.apply(ServerEvent::Typing { delta: "Two tasks ".into() });
        m.apply(ServerEvent::Typing { delta: "are".into() });
        assert_eq!(m.typing, "Two tasks are");
        m.apply(ServerEvent::Feed { item: item(1, "notice") });
        assert_eq!(m.typing, "Two tasks are", "other items don't end domo's turn");
        m.apply(ServerEvent::Feed { item: item(2, "domo") });
        assert_eq!(m.typing, "");
        assert_eq!(m.feed[1].kind, FeedKind::Domo);
    }

    #[test]
    fn domo_s_activity_line_gives_way_to_its_words() {
        let mut m = Model::default();
        m.apply(ServerEvent::Activity { label: Some("Reading a.ts".into()) });
        m.apply(ServerEvent::Typing { delta: "It".into() });
        assert_eq!(m.activity, None, "text replaces the line");
        m.apply(ServerEvent::Activity { label: Some("Searching app".into()) });
        m.apply(ServerEvent::Feed { item: item(1, "domo") });
        assert_eq!(m.activity, None, "a reply ends it");
        m.apply(ServerEvent::Activity { label: Some("Dispatching x".into()) });
        m.apply(ServerEvent::Activity { label: None });
        assert_eq!(m.activity, None);
    }

    #[test]
    fn tasks_are_replaced_and_only_live_ones_count_as_running() {
        let mut m = Model::default();
        assert!(!m.tasks_running());
        m.apply(ServerEvent::Tasks { tasks: vec![task("a", "awaiting_user"), task("d", "completed")] });
        assert!(m.tasks_running());
        m.apply(ServerEvent::Tasks { tasks: vec![task("c", "active")] });
        assert!(m.tasks_running());
        m.apply(ServerEvent::Tasks { tasks: vec![task("l", "verifying")] });
        assert!(m.tasks_running());
        m.apply(ServerEvent::Tasks { tasks: vec![task("q", "queued")] });
        assert!(m.tasks_running());
        m.apply(ServerEvent::Tasks { tasks: vec![task("d", "completed"), task("r", "in_review"), task("x", "closed"), task("z", "dead")] });
        assert!(!m.tasks_running());
    }

    #[test]
    fn open_decisions_track_items_beyond_the_feed_window_and_drop_on_resolve() {
        let dec = |seq: u64, resolved: bool| -> FeedItem {
            serde_json::from_value(serde_json::json!({
                "seq": seq, "at": 100, "kind": "decision", "body": "Allow?", "resolved": resolved,
                "data": { "id": format!("call:{seq}"), "kind": "call", "tag": "Approval", "tone": "attention", "subject": "S", "agent": "coder-1", "offers": {}, "chatSettles": false, "evidence": { "kind": "generic" } }
            })).unwrap()
        };

        let mut m = Model::from_snapshot(StateSnapshot {
            feed: vec![item(50, "notice")],
            open_decisions: Some(vec![dec(3, false)]),
            tasks: vec![],
            schedules: vec![],
            projects: vec![],
            project_chat: false,
            project_streams: None,
            typing: String::new(),
            activity: None,
            setup_required: None,
        });
        assert_eq!(m.open_decisions().iter().map(|d| d.seq).collect::<Vec<_>>(), [3]);

        m.apply(ServerEvent::Feed { item: dec(51, false) });
        assert_eq!(m.open_decisions().iter().map(|d| d.seq).collect::<Vec<_>>(), [3, 51]);

        m.apply(ServerEvent::Resolved { seq: 3 });
        assert_eq!(m.open_decisions().iter().map(|d| d.seq).collect::<Vec<_>>(), [51]);

        // Stale snapshot claiming 51 is resolved still doesn't resurrect 3, and locally resolved feed items are hidden.
        m.feed.iter_mut().find(|f| f.seq == 51).unwrap().resolved = true;
        assert!(m.open_decisions().is_empty());
    }

    #[test]
    fn project_events_are_decoded_but_leave_the_legacy_window_unchanged() {
        let snapshot: StateSnapshot = serde_json::from_str(include_str!("../fixtures/state.json")).unwrap();
        let mut m = Model::from_snapshot(snapshot);
        m.apply(ServerEvent::Typing { delta: "Still answering".into() });
        let before = m.clone();
        let event: ServerEvent = serde_json::from_value(serde_json::json!({
            "type": "projects",
            "projects": [{
                "id": "project:1", "name": "Domo", "status": "active",
                "createdAt": 1, "updatedAt": 2, "rev": 1
            }]
        })).unwrap();
        m.apply(event);
        assert_eq!(m, before);
        m.apply(ServerEvent::Projects { projects: vec![] });
        assert_eq!(m, before);
    }

    #[test]
    fn schedules_load_from_snapshot_and_replace_on_event() {
        let snap: StateSnapshot = serde_json::from_value(serde_json::json!({
            "feed": [],
            "tasks": [],
            "typing": "",
            "schedules": [{
                "id": "sched:11111111", "title": "Standup", "prompt": "Check tasks",
                "kind": "cron", "cadence": "Weekdays at 09:00", "tz": "Asia/Shanghai",
                "nextRunAt": 2000.0, "lastFiredAt": null, "createdAt": 1000.0
            }]
        }))
        .unwrap();
        let mut m = Model::from_snapshot(snap);
        assert_eq!(m.schedules.len(), 1);
        assert_eq!(m.schedules[0].id, "sched:11111111");

        let replacement: ScheduleView = serde_json::from_value(serde_json::json!({
            "id": "sched:22222222", "title": "Staging", "prompt": "Ping staging",
            "kind": "once", "nextRunAt": 3000.0, "lastFiredAt": null, "createdAt": 1500.0
        }))
        .unwrap();
        m.apply(ServerEvent::Schedules { schedules: vec![replacement] });
        assert_eq!(m.schedules.len(), 1);
        assert_eq!(m.schedules[0].id, "sched:22222222");

        // Legacy snapshot without `schedules` clears cleanly via serde default.
        let legacy: StateSnapshot = serde_json::from_str(r#"{"feed":[],"tasks":[],"typing":""}"#).unwrap();
        m.load(legacy);
        assert!(m.schedules.is_empty());
    }
}
