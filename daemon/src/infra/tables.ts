import type { Database } from "bun:sqlite";
import { callDecisionId, decisionKey, type DecisionCard } from "../domain/decision.ts";
import type { ScheduleId, ScheduleRecord, ScheduleSpec, ScheduleStatus } from "../domain/schedule.ts";
import { OPEN_STATUSES, type Artifact, type Origin, type TaskId, type TaskRecord, type TaskStatus, type TaskVia } from "../domain/task.ts";

type LegacyApproval = {
  callId: string;
  agent?: string;
  kind?: "approval" | "question" | "harness" | "admit";
  tool?: string;
  args?: unknown;
  taskId?: string | null;
  title?: string | null;
};

type LegacyReceipt = {
  taskId: string;
  title?: string;
  receipt?: { summary?: string; artifacts?: Artifact[] };
};

/** Converts pre-#49 `approval` / `receipt` feed rows into `decision` rows and resolves obsolete receipt cards. */
function migrateLegacyFeedCards(db: Database): void {
  const rows = db
    .query<{ seq: number; key: string; kind: string; body: string; data: string | null }, []>(
      "SELECT seq, key, kind, body, data FROM domo_feed WHERE kind IN ('approval', 'receipt') ORDER BY seq",
    )
    .all();
  for (const row of rows) {
    if (!row.data) continue;
    const raw = JSON.parse(row.data) as LegacyApproval | LegacyReceipt;
    if (row.kind === "approval") {
      const old = raw as LegacyApproval;
      const isQuestion = old.kind === "question";
      const agent = old.agent ?? "";
      const id = callDecisionId(old.callId);
      const card: DecisionCard = {
        id,
        kind: "call",
        tag: isQuestion ? "Question" : "Approval",
        tone: isQuestion ? "active" : "attention",
        subject: old.title ?? (agent || "Approval"),
        agent,
        taskId: old.taskId ?? null,
        subtitle: agent || null,
        offers: isQuestion ? { reply: { label: "Send" } } : { approve: { label: "Allow" }, deny: { label: "Deny" } },
        chatSettles: isQuestion,
        evidence: isQuestion
          ? { kind: "generic", summary: row.body }
          : { kind: "call", callKind: old.kind === "harness" ? "harness" : "approval", tool: old.tool ?? "", args: old.args ?? {} },
      };
      const desiredKey = decisionKey(card.id);
      const conflict = db.query<{ seq: number }, [string, number]>("SELECT seq FROM domo_feed WHERE key = ? AND seq != ?").get(desiredKey, row.seq);
      const key = conflict ? row.key : desiredKey;
      db.query("UPDATE domo_feed SET key = ?, kind = 'decision', data = ? WHERE seq = ?").run(key, JSON.stringify(card), row.seq);
    } else {
      const old = raw as LegacyReceipt;
      const card: DecisionCard = {
        id: row.key,
        kind: "receipt",
        tag: "Completed",
        tone: "pass",
        subject: old.title ?? old.taskId,
        agent: "domo",
        taskId: old.taskId,
        offers: {},
        chatSettles: false,
        evidence: {
          kind: "generic",
          ...(old.receipt?.summary ? { summary: old.receipt.summary } : {}),
          ...(old.receipt?.artifacts?.length ? { artifacts: old.receipt.artifacts } : {}),
        },
      };
      db.query("UPDATE domo_feed SET kind = 'decision', data = ?, resolved = 1 WHERE seq = ?").run(JSON.stringify(card), row.seq);
    }
  }
  // Open verification receipt decision cards from prior versions are no longer actionable once verifier is removed.
  db.run("UPDATE domo_feed SET resolved = 1 WHERE kind = 'decision' AND resolved = 0 AND json_extract(data, '$.kind') = 'receipt'");
}

function migrateLegacyTasks(db: Database, taskColumns: string[]): void {
  if (taskColumns.includes("receipt")) {
    const legacyRows = db
      .query<{ id: string; summary: string | null; artifacts: string | null; receipt: string | null }, []>(
        "SELECT id, summary, artifacts, receipt FROM domo_tasks WHERE receipt IS NOT NULL AND status IN ('merged', 'ready_to_merge', 'in_review') AND (summary IS NULL OR artifacts IS NULL)",
      )
      .all();
    for (const row of legacyRows) {
      let summary = row.summary;
      let artifacts = row.artifacts;
      if (row.receipt !== null) {
        try {
          const parsed = JSON.parse(row.receipt) as { summary?: unknown; artifacts?: unknown };
          if (summary === null && typeof parsed.summary === "string") summary = parsed.summary;
          if (artifacts === null && Array.isArray(parsed.artifacts)) artifacts = JSON.stringify(parsed.artifacts);
        } catch {
          // Malformed legacy receipt JSON leaves summary/artifacts unchanged.
        }
      }
      db.query("UPDATE domo_tasks SET summary = ?, artifacts = ? WHERE id = ?").run(summary, artifacts, row.id);
    }
  }
  db.run("UPDATE domo_tasks SET status = 'completed' WHERE status IN ('merged', 'ready_to_merge')");
  db.run("UPDATE domo_tasks SET status = 'active' WHERE status = 'verifying'");
}

function migratePendingDecisions(db: Database): void {
  db.transaction(() => {
    const legacy = db.query<{ name: string }, []>("PRAGMA table_info(domo_pending_decisions)").all()
      .some((c) => c.name === "event_id");
    if (legacy) db.run("ALTER TABLE domo_pending_decisions RENAME TO domo_pending_decisions_old");
    db.run(`CREATE TABLE IF NOT EXISTS domo_pending_decisions (
      id TEXT PRIMARY KEY, payload TEXT NOT NULL, phase TEXT NOT NULL, wait_for TEXT, due_at INTEGER,
      CHECK (
        (phase = 'queued' AND wait_for IS NOT NULL AND due_at IS NOT NULL) OR
        (phase = 'active' AND wait_for IS NOT NULL AND due_at IS NULL) OR
        (phase = 'delivery' AND wait_for IS NOT NULL AND due_at IS NOT NULL) OR
        (phase = 'ready' AND wait_for IS NULL AND due_at IS NULL)
      )
    )`);
    if (legacy) {
      db.run(`INSERT INTO domo_pending_decisions (rowid, id, payload, phase, wait_for, due_at)
        SELECT rowid, id, payload,
          CASE WHEN message_id IS NOT NULL THEN 'delivery' WHEN event_id IS NOT NULL THEN 'queued' ELSE 'ready' END,
          coalesce(message_id, event_id),
          CASE WHEN coalesce(message_id, event_id) IS NOT NULL THEN due_at END
        FROM domo_pending_decisions_old`);
      db.run("DROP TABLE domo_pending_decisions_old");
    }
  })();
}

/** Domo's own tables, next to the host's in the same database and connection. */
export function migrate(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS domo_projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    rev INTEGER NOT NULL DEFAULT 1,
    description TEXT,
    repo TEXT,
    root_path TEXT,
    root_target TEXT,
    constraints_path TEXT
  )`);
  if (!db.query("SELECT 1 FROM pragma_table_info('domo_projects') WHERE name = 'root_target'").get()) {
    db.run("ALTER TABLE domo_projects ADD COLUMN root_target TEXT");
  }
  db.run(`CREATE TABLE IF NOT EXISTS domo_work_items (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES domo_projects(id),
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  db.run("CREATE INDEX IF NOT EXISTS work_items_project ON domo_work_items(project_id)");
  db.run(`CREATE TABLE IF NOT EXISTS domo_tasks (
    id TEXT PRIMARY KEY,
    work_item_id TEXT REFERENCES domo_work_items(id),
    title TEXT NOT NULL,
    origin TEXT NOT NULL DEFAULT '{"channel":"desktop"}',
    via TEXT NOT NULL DEFAULT 'domo',
    worker TEXT NOT NULL DEFAULT '',
    session_id TEXT,
    summary TEXT,
    artifacts TEXT,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  const taskColumns = db.query<{ name: string }, []>("PRAGMA table_info(domo_tasks)").all().map((c) => c.name);
  if (!taskColumns.includes("work_item_id")) db.run("ALTER TABLE domo_tasks ADD COLUMN work_item_id TEXT REFERENCES domo_work_items(id)");
  if (!taskColumns.includes("project_instruction")) db.run("ALTER TABLE domo_tasks ADD COLUMN project_instruction TEXT");
  if (!taskColumns.includes("constraints_status")) db.run("ALTER TABLE domo_tasks ADD COLUMN constraints_status TEXT");
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS tasks_work_item ON domo_tasks(work_item_id)");
  if (!taskColumns.includes("summary")) db.run("ALTER TABLE domo_tasks ADD COLUMN summary TEXT");
  if (!taskColumns.includes("artifacts")) db.run("ALTER TABLE domo_tasks ADD COLUMN artifacts TEXT");
  if (!taskColumns.includes("via")) db.run("ALTER TABLE domo_tasks ADD COLUMN via TEXT NOT NULL DEFAULT 'domo'");
  migrateLegacyTasks(db, taskColumns);

  db.run("CREATE TABLE IF NOT EXISTS domo_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  migratePendingDecisions(db);
  db.run(`CREATE TABLE IF NOT EXISTS domo_feed (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT REFERENCES domo_projects(id),
    key TEXT NOT NULL UNIQUE,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    data TEXT,
    origin TEXT,
    resolved INTEGER NOT NULL DEFAULT 0,
    attachments TEXT,
    artifacts TEXT,
    artifact_ref TEXT,
    tasks TEXT
  )`);
  const feedColumns = db.query<{ name: string }, []>("PRAGMA table_info(domo_feed)").all().map((c) => c.name);
  if (!feedColumns.includes("project_id")) db.run("ALTER TABLE domo_feed ADD COLUMN project_id TEXT REFERENCES domo_projects(id)");
  db.run("CREATE INDEX IF NOT EXISTS feed_project_seq ON domo_feed(project_id, seq)");
  if (!feedColumns.includes("attachments")) db.run("ALTER TABLE domo_feed ADD COLUMN attachments TEXT");
  if (!feedColumns.includes("artifacts")) db.run("ALTER TABLE domo_feed ADD COLUMN artifacts TEXT");
  if (!feedColumns.includes("artifact_ref")) db.run("ALTER TABLE domo_feed ADD COLUMN artifact_ref TEXT");
  if (!feedColumns.includes("tasks")) db.run("ALTER TABLE domo_feed ADD COLUMN tasks TEXT");
  db.run(`CREATE TABLE IF NOT EXISTS domo_schedules (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES domo_projects(id),
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    spec TEXT NOT NULL,
    origin TEXT,
    status TEXT NOT NULL,
    next_run_at INTEGER,
    last_fired_at INTEGER,
    run_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  if (!db.query("SELECT 1 FROM pragma_table_info('domo_schedules') WHERE name = 'project_id'").get()) {
    db.run("ALTER TABLE domo_schedules ADD COLUMN project_id TEXT REFERENCES domo_projects(id)");
  }
  db.run("CREATE INDEX IF NOT EXISTS domo_schedules_due ON domo_schedules (status, next_run_at)");
  migrateLegacyFeedCards(db);
}

export class ProjectError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message);
  }
}

export function requireActiveProject(db: Database, id: string): void {
  const project = db.query<{ status: string }, [string]>("SELECT status FROM domo_projects WHERE id = ?").get(id);
  if (!project) throw new ProjectError(404, "Project not found");
  if (project.status !== "active") throw new ProjectError(409, "Restore the archived project first");
}

// Keep private instructions out of task lists, including the frequently refreshed pulse.
const taskSelect = `SELECT t.id, t.work_item_id, w.project_id, t.constraints_status, t.title, t.origin, t.via,
  t.worker, t.session_id, t.summary, t.artifacts, t.status, t.created_at, t.updated_at
  FROM domo_tasks t LEFT JOIN domo_work_items w ON w.id = t.work_item_id`;

type TaskRow = {
  id: string;
  work_item_id: string | null;
  project_id: string | null;
  constraints_status: TaskRecord["constraintsStatus"] | null;
  title: string;
  origin: string;
  via: string;
  worker: string;
  session_id: string | null;
  summary: string | null;
  artifacts: string | null;
  status: string;
  created_at: number;
  updated_at: number;
};

const toTask = (r: TaskRow): TaskRecord => ({
  id: r.id as TaskId,
  workItemId: r.work_item_id ?? `legacy:${r.id}`,
  ...(r.project_id ? { projectId: r.project_id } : {}),
  ...(r.constraints_status ? { constraintsStatus: r.constraints_status } : {}),
  title: r.title,
  origin: JSON.parse(r.origin) as Origin,
  via: r.via === "mcp" ? "mcp" : "domo",
  worker: r.worker || null,
  sessionId: r.session_id ?? null,
  summary: r.summary ?? null,
  artifacts: r.artifacts === null ? [] : (JSON.parse(r.artifacts) as Artifact[]),
  status: r.status as TaskStatus,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** The task ledger (`domo_tasks`). */
export class TaskLedger {
  private readonly cols: Set<string>;

  constructor(
    private readonly db: Database,
    private readonly now: () => number,
  ) {
    this.cols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(domo_tasks)").all().map((c) => c.name));
  }

  projectInstruction(id: string) {
    return this.db.query<{ project_instruction: string | null }, [string]>("SELECT project_instruction FROM domo_tasks WHERE id = ?").get(id)?.project_instruction;
  }

  insert(
    t: Omit<TaskRecord, "workItemId" | "createdAt" | "updatedAt" | "sessionId" | "summary" | "artifacts" | "via"> & { summary?: string | null; artifacts?: Artifact[]; via?: TaskVia },
    projectInstruction?: string,
  ): TaskRecord {
    const at = this.now();
    const workItemId = `work:${crypto.randomUUID()}`;
    const pairs: [string, string | number | null][] = [
      ["id", t.id],
      ["work_item_id", workItemId],
      ["project_instruction", projectInstruction ?? null],
      ["constraints_status", t.constraintsStatus ?? null],
      ["title", t.title],
      ["origin", JSON.stringify(t.origin)],
      ["via", t.via ?? "domo"],
      ["worker", t.worker ?? ""],
      ["summary", t.summary ?? null],
      ["artifacts", t.artifacts?.length ? JSON.stringify(t.artifacts) : null],
      ["status", t.status],
      ["created_at", at],
      ["updated_at", at],
    ];
    // Legacy databases still carry non-null constraints on retired columns without SQLite DEFAULTs.
    if (this.cols.has("repo")) pairs.push(["repo", ""]);
    if (this.cols.has("branch")) pairs.push(["branch", ""]);
    if (this.cols.has("trusted")) pairs.push(["trusted", 1]);
    if (this.cols.has("close_pending")) pairs.push(["close_pending", 0]);
    const names = pairs.map(([k]) => k).join(", ");
    const placeholders = pairs.map(() => "?").join(", ");
    return this.db.transaction(() => {
      if (t.projectId !== undefined) requireActiveProject(this.db, t.projectId);
      this.db.run(`INSERT INTO domo_work_items (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
        [workItemId, t.projectId ?? null, t.title, at, at]);
      this.db.query(`INSERT INTO domo_tasks (${names}) VALUES (${placeholders})`).run(...pairs.map(([, v]) => v));
      return this.get(t.id)!;
    }).immediate();
  }

  get(id: string): TaskRecord | null {
    const r = this.db.query<TaskRow, [string]>(`${taskSelect} WHERE t.id = ?`).get(id);
    return r ? toTask(r) : null;
  }

  list(o: { includeClosed?: boolean } = {}): TaskRecord[] {
    const all = this.db.query<TaskRow, []>(`${taskSelect} ORDER BY t.created_at, t.id`).all().map(toTask);
    return o.includeClosed ? all : all.filter((t) => OPEN_STATUSES.includes(t.status));
  }

  update(id: string, patch: Partial<Pick<TaskRecord, "status" | "worker" | "sessionId" | "summary" | "artifacts">>): TaskRecord {
    const cur = this.get(id);
    if (!cur) throw new Error(`No task ${id}.`);
    if (cur.projectId && !OPEN_STATUSES.includes(cur.status)) requireActiveProject(this.db, cur.projectId);
    const next = { ...cur, ...patch };
    this.db
      .query("UPDATE domo_tasks SET status = ?, worker = ?, session_id = ?, summary = ?, artifacts = ?, updated_at = ? WHERE id = ?")
      .run(
        next.status,
        next.worker ?? "",
        next.sessionId,
        next.summary,
        next.artifacts.length ? JSON.stringify(next.artifacts) : null,
        this.now(),
        id,
      );
    return this.get(id)!;
  }
}

export class Kv {
  constructor(private readonly db: Database, private readonly namespace = "") {}
  get<T>(key: string): T | null {
    const r = this.db.query<{ value: string }, [string]>("SELECT value FROM domo_kv WHERE key = ?").get(this.namespace + key);
    return r ? (JSON.parse(r.value) as T) : null;
  }
  set(key: string, value: unknown): void {
    this.db.query("INSERT INTO domo_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(this.namespace + key, JSON.stringify(value));
  }
  delete(key: string): void {
    this.db.query("DELETE FROM domo_kv WHERE key = ?").run(this.namespace + key);
  }
  prefix<T>(prefix: string): { key: string; value: T }[] {
    return this.db
      .query<{ key: string; value: string }, [number, string]>("SELECT key, value FROM domo_kv WHERE substr(key, 1, ?) = ? ORDER BY key")
      .all(this.namespace.length + prefix.length, this.namespace + prefix)
      .map((r) => ({ key: r.key.slice(this.namespace.length), value: JSON.parse(r.value) as T }));
  }
}

type ScheduleRow = {
  id: string;
  project_id: string | null;
  title: string;
  prompt: string;
  spec: string;
  origin: string | null;
  status: string;
  next_run_at: number | null;
  last_fired_at: number | null;
  run_count: number;
  created_at: number;
  updated_at: number;
};

const toSchedule = (r: ScheduleRow): ScheduleRecord => ({
  id: r.id as ScheduleId,
  ...(r.project_id ? { projectId: r.project_id } : {}),
  title: r.title,
  prompt: r.prompt,
  spec: JSON.parse(r.spec) as ScheduleSpec,
  origin: r.origin === null ? null : (JSON.parse(r.origin) as Origin),
  status: r.status as ScheduleStatus,
  nextRunAt: r.next_run_at,
  lastFiredAt: r.last_fired_at,
  runCount: r.run_count,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** Persistent reminders and recurring check-ins (`domo_schedules`), surviving canvas epoch rollovers. */
export class ScheduleLedger {
  constructor(
    private readonly db: Database,
    private readonly now: () => number,
  ) {}

  insert(s: Omit<ScheduleRecord, "createdAt" | "updatedAt" | "lastFiredAt" | "runCount">): ScheduleRecord {
    const at = this.now();
    this.db
      .query(
        `INSERT OR IGNORE INTO domo_schedules (id, project_id, title, prompt, spec, origin, status, next_run_at, last_fired_at, run_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)`,
      )
      .run(
        s.id,
        s.projectId ?? null,
        s.title,
        s.prompt,
        JSON.stringify(s.spec),
        s.origin === null ? null : JSON.stringify(s.origin),
        s.status,
        s.nextRunAt,
        at,
        at,
      );
    return this.get(s.id)!;
  }

  get(id: string): ScheduleRecord | null {
    const r = this.db.query<ScheduleRow, [string]>("SELECT * FROM domo_schedules WHERE id = ?").get(id);
    return r ? toSchedule(r) : null;
  }

  list(o: { includeInactive?: boolean } = {}): ScheduleRecord[] {
    const sql = o.includeInactive
      ? "SELECT * FROM domo_schedules ORDER BY CASE WHEN status = 'armed' THEN 0 ELSE 1 END, next_run_at ASC, updated_at DESC, id ASC"
      : "SELECT * FROM domo_schedules WHERE status = 'armed' ORDER BY next_run_at ASC, created_at ASC, id ASC";
    return this.db.query<ScheduleRow, []>(sql).all().map(toSchedule);
  }

  due(now: number): ScheduleRecord[] {
    return this.db
      .query<ScheduleRow, [number]>(
        `SELECT * FROM domo_schedules WHERE status = 'armed' AND next_run_at <= ?
         AND (project_id IS NULL OR project_id IN (SELECT id FROM domo_projects WHERE status = 'active'))
         ORDER BY next_run_at ASC, created_at ASC, id ASC`,
      )
      .all(now)
      .map(toSchedule);
  }

  nextDue(): number | null {
    const row = this.db
      .query<{ due: number | null }, []>(
        `SELECT min(next_run_at) AS due FROM domo_schedules WHERE status = 'armed'
         AND (project_id IS NULL OR project_id IN (SELECT id FROM domo_projects WHERE status = 'active'))`,
      )
      .get();
    return row?.due ?? null;
  }

  markFired(id: string, expectedDue: number, nextRunAt: number | null, firedAt: number): boolean {
    const nextStatus: ScheduleStatus = nextRunAt === null ? "done" : "armed";
    return (
      this.db
        .query(
          "UPDATE domo_schedules SET status = ?, next_run_at = ?, last_fired_at = ?, run_count = run_count + 1, updated_at = ? WHERE id = ? AND status = 'armed' AND next_run_at = ?",
        )
        .run(nextStatus, nextRunAt, firedAt, this.now(), id, expectedDue).changes > 0
    );
  }

  cancel(id: string): "cancelled" | "not_found" | "inactive" {
    const cur = this.get(id);
    if (!cur) return "not_found";
    if (cur.status !== "armed") return "inactive";
    const changed =
      this.db
        .query("UPDATE domo_schedules SET status = 'cancelled', next_run_at = NULL, updated_at = ? WHERE id = ? AND status = 'armed'")
        .run(this.now(), id).changes > 0;
    return changed ? "cancelled" : "inactive";
  }
}
