import type { Database } from "bun:sqlite";
import type { Origin, RecordedCheck, TaskId, TaskRecord, TaskStatus, VerificationReceipt } from "../domain/task.ts";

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
    receipt TEXT,
    status TEXT NOT NULL,
    close_pending INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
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
  worker: r.worker,
  trusted: r.trusted === 1,
  sessionId: r.session_id,
  branch: r.branch,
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

  insert(t: Omit<TaskRecord, "createdAt" | "updatedAt" | "receipt" | "sessionId" | "closePending">): TaskRecord {
    const at = this.now();
    this.db
      .query(
        `INSERT INTO domo_tasks (id, repo, title, origin, worker, trusted, branch, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(t.id, t.repo, t.title, JSON.stringify(t.origin), t.worker, t.trusted ? 1 : 0, t.branch, t.status, at, at);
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

  update(id: string, patch: Partial<Pick<TaskRecord, "status" | "receipt" | "sessionId" | "closePending" | "trusted">>): TaskRecord {
    const cur = this.get(id);
    if (!cur) throw new Error(`No task ${id}.`);
    const next = { ...cur, ...patch };
    this.db
      .query(
        "UPDATE domo_tasks SET status = ?, receipt = ?, session_id = ?, close_pending = ?, trusted = ?, updated_at = ? WHERE id = ?",
      )
      .run(
        next.status,
        next.receipt === null ? null : JSON.stringify(next.receipt),
        next.sessionId,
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
}
