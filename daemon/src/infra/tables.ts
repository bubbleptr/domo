import type { Database } from "bun:sqlite";
import { callDecisionId, decisionKey, receiptDecisionId, type DecisionCard } from "../domain/decision.ts";
import type { Origin, RecordedCheck, TaskId, TaskRecord, TaskStatus, VerificationReceipt } from "../domain/task.ts";

type LegacyApproval = {
  callId: string;
  agent?: string;
  kind?: "approval" | "question" | "harness" | "admit";
  tool?: string;
  args?: unknown;
  taskId?: string | null;
  title?: string | null;
  repo?: string | null;
};

type LegacyReceipt = {
  taskId: string;
  title?: string;
  repo?: string;
  branch?: string;
  receipt: VerificationReceipt;
};

/** Converts pre-#49 `approval` / `receipt` feed rows into unified `decision` rows in place. */
function migrateLegacyFeedCards(db: Database): void {
  const rows = db
    .query<{ seq: number; key: string; kind: string; body: string; data: string | null }, []>(
      "SELECT seq, key, kind, body, data FROM domo_feed WHERE kind IN ('approval', 'receipt') ORDER BY seq",
    )
    .all();
  for (const row of rows) {
    if (!row.data) continue;
    const raw = JSON.parse(row.data) as LegacyApproval | LegacyReceipt;
    let card: DecisionCard;
    if (row.kind === "approval") {
      const old = raw as LegacyApproval;
      const isQuestion = old.kind === "question";
      const agent = old.agent ?? "";
      const repo = old.repo ?? null;
      const id = callDecisionId(old.callId);
      card = {
        id,
        kind: "call",
        tag: isQuestion ? "Question" : "Approval",
        tone: isQuestion ? "active" : "attention",
        subject: old.title ?? (agent || "Approval"),
        agent,
        taskId: old.taskId ?? null,
        repo,
        subtitle: [repo, agent].filter(Boolean).join(" · ") || null,
        offers: isQuestion ? { reply: { label: "Send" } } : { approve: { label: "Allow" }, deny: { label: "Deny" } },
        chatSettles: isQuestion,
        evidence: isQuestion
          ? { kind: "generic", summary: row.body }
          : { kind: "call", callKind: old.kind === "harness" || old.kind === "admit" ? old.kind : "approval", tool: old.tool ?? "", args: old.args ?? {} },
      };
    } else {
      const old = raw as LegacyReceipt;
      const commit = String(old.receipt?.commit ?? "");
      const id = receiptDecisionId(old.taskId, commit || String(row.seq));
      const verified = old.receipt?.verdict === "verified";
      const repo = old.repo ?? null;
      const branch = old.branch ?? "";
      card = {
        id,
        kind: "receipt",
        tag: verified ? "Verified" : "Rejected",
        tone: verified ? "pass" : "danger",
        subject: old.title ?? old.taskId,
        agent: "verifier",
        taskId: old.taskId,
        repo,
        subtitle: [repo, branch, commit.slice(0, 7)].filter(Boolean).join(" · ") || null,
        offers: { approve: { label: "Deliver" }, deny: { label: "Discard" }, reply: { label: "Send back…", submitLabel: "Send back", optional: true } },
        chatSettles: true,
        evidence: { kind: "receipt", branch, receipt: old.receipt },
      };
    }
    const desiredKey = decisionKey(card.id);
    const conflict = db.query<{ seq: number }, [string, number]>("SELECT seq FROM domo_feed WHERE key = ? AND seq != ?").get(desiredKey, row.seq);
    const key = conflict ? row.key : desiredKey;
    db.query("UPDATE domo_feed SET key = ?, kind = 'decision', data = ? WHERE seq = ?").run(key, JSON.stringify(card), row.seq);
  }
}

/** Domo's own tables, next to the host's in the same database and connection (spec §3). */
export function migrate(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS domo_tasks (
    id TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    title TEXT NOT NULL,
    origin TEXT NOT NULL,
    worker TEXT NOT NULL,
    trusted INTEGER NOT NULL,
    session_id TEXT,
    branch TEXT NOT NULL,
    pr_url TEXT,
    receipt TEXT,
    status TEXT NOT NULL,
    close_pending INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  const taskColumns = db.query<{ name: string }, []>("PRAGMA table_info(domo_tasks)").all().map((c) => c.name);
  if (!taskColumns.includes("pr_url")) db.run("ALTER TABLE domo_tasks ADD COLUMN pr_url TEXT");
  db.run(`CREATE TABLE IF NOT EXISTS domo_checks (
    task_id TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    item TEXT NOT NULL
  )`);
  db.run("CREATE TABLE IF NOT EXISTS domo_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.run(`CREATE TABLE IF NOT EXISTS domo_feed (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL UNIQUE,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    data TEXT,
    origin TEXT,
    resolved INTEGER NOT NULL DEFAULT 0
  )`);
  // Added after the table: a database from before has no such column yet.
  const feedColumns = db.query<{ name: string }, []>("PRAGMA table_info(domo_feed)").all().map((c) => c.name);
  if (!feedColumns.includes("attachments")) db.run("ALTER TABLE domo_feed ADD COLUMN attachments TEXT");
  migrateLegacyFeedCards(db);
}

type TaskRow = {
  id: string;
  repo: string;
  title: string;
  origin: string;
  worker: string;
  trusted: number;
  session_id: string | null;
  branch: string;
  pr_url: string | null;
  receipt: string | null;
  status: string;
  close_pending: number;
  created_at: number;
  updated_at: number;
};

const toTask = (r: TaskRow): TaskRecord => ({
  id: r.id as TaskId,
  repo: r.repo,
  title: r.title,
  origin: JSON.parse(r.origin) as Origin,
  worker: r.worker || null,
  trusted: r.trusted === 1,
  sessionId: r.session_id,
  branch: r.branch,
  prUrl: r.pr_url ?? null,
  receipt: r.receipt === null ? null : (JSON.parse(r.receipt) as VerificationReceipt),
  status: r.status as TaskStatus,
  closePending: r.close_pending === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** The task ledger (`domo_tasks`, spec §3). */
export class TaskLedger {
  constructor(
    private readonly db: Database,
    private readonly now: () => number,
  ) {}

  insert(t: Omit<TaskRecord, "createdAt" | "updatedAt" | "receipt" | "sessionId" | "prUrl" | "closePending">): TaskRecord {
    const at = this.now();
    this.db
      .query(
        `INSERT INTO domo_tasks (id, repo, title, origin, worker, trusted, branch, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(t.id, t.repo, t.title, JSON.stringify(t.origin), t.worker ?? "", t.trusted ? 1 : 0, t.branch, t.status, at, at);
    return this.get(t.id)!;
  }

  get(id: string): TaskRecord | null {
    const r = this.db.query<TaskRow, [string]>("SELECT * FROM domo_tasks WHERE id = ?").get(id);
    return r ? toTask(r) : null;
  }

  list(o: { includeClosed?: boolean } = {}): TaskRecord[] {
    const all = this.db.query<TaskRow, []>("SELECT * FROM domo_tasks ORDER BY created_at, id").all().map(toTask);
    return o.includeClosed ? all : all.filter((t) => !["merged", "closed", "dead"].includes(t.status));
  }

  update(id: string, patch: Partial<Pick<TaskRecord, "status" | "worker" | "receipt" | "sessionId" | "prUrl" | "closePending" | "trusted">>): TaskRecord {
    const cur = this.get(id);
    if (!cur) throw new Error(`No task ${id}.`);
    const next = { ...cur, ...patch };
    this.db
      .query(
        "UPDATE domo_tasks SET status = ?, worker = ?, receipt = ?, session_id = ?, pr_url = ?, close_pending = ?, trusted = ?, updated_at = ? WHERE id = ?",
      )
      .run(
        next.status,
        next.worker ?? "",
        next.receipt === null ? null : JSON.stringify(next.receipt),
        next.sessionId,
        next.prUrl,
        next.closePending ? 1 : 0,
        next.trusted ? 1 : 0,
        this.now(),
        id,
      );
    return this.get(id)!;
  }

  recordCheck(taskId: string, commit: string, item: RecordedCheck): void {
    this.db.query("INSERT INTO domo_checks (task_id, commit_sha, item) VALUES (?, ?, ?)").run(taskId, commit, JSON.stringify(item));
  }

  /** The latest result of each check name run on this commit. */
  checks(taskId: string, commit: string): RecordedCheck[] {
    const rows = this.db
      .query<{ item: string }, [string, string]>("SELECT item FROM domo_checks WHERE task_id = ? AND commit_sha = ? ORDER BY seq")
      .all(taskId, commit)
      .map((r) => JSON.parse(r.item) as RecordedCheck);
    const byName = new Map<string, RecordedCheck>();
    for (const c of rows) {
      byName.delete(c.name);
      byName.set(c.name, c);
    }
    return [...byName.values()];
  }
}

export class Kv {
  constructor(private readonly db: Database) {}
  get<T>(key: string): T | null {
    const r = this.db.query<{ value: string }, [string]>("SELECT value FROM domo_kv WHERE key = ?").get(key);
    return r ? (JSON.parse(r.value) as T) : null;
  }
  set(key: string, value: unknown): void {
    this.db.query("INSERT INTO domo_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, JSON.stringify(value));
  }
  delete(key: string): void {
    this.db.query("DELETE FROM domo_kv WHERE key = ?").run(key);
  }
  prefix<T>(prefix: string): { key: string; value: T }[] {
    return this.db
      .query<{ key: string; value: string }, [number, string]>("SELECT key, value FROM domo_kv WHERE substr(key, 1, ?) = ? ORDER BY key")
      .all(prefix.length, prefix)
      .map((r) => ({ key: r.key, value: JSON.parse(r.value) as T }));
  }
}
