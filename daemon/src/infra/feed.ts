import type { Database } from "bun:sqlite";
import type { Artifact, ArtifactRef, Origin } from "../domain/task.ts";
import type { Attachment, FeedItem, FeedKind, FeedPage, ReportedTask, ServerEvent } from "../protocol.ts";

type Row = {
  seq: number;
  project_id: string | null;
  key: string;
  at: number;
  kind: string;
  body: string;
  data: string | null;
  origin: string | null;
  resolved: number;
  attachments: string | null;
  artifacts: string | null;
  artifact_ref: string | null;
  tasks: string | null;
};

const toItem = (r: Row): FeedItem => ({
  seq: r.seq,
  ...(r.project_id ? { projectId: r.project_id } : {}),
  at: r.at,
  kind: r.kind as FeedKind,
  body: r.body,
  data: r.data === null ? null : JSON.parse(r.data),
  origin: r.origin === null ? null : (JSON.parse(r.origin) as Origin),
  resolved: r.resolved === 1,
  ...(r.attachments === null ? {} : { attachments: JSON.parse(r.attachments) as Attachment[] }),
  ...(r.artifacts === null ? {} : { artifacts: JSON.parse(r.artifacts) as Artifact[] }),
  ...(r.artifact_ref === null ? {} : { artifactRef: JSON.parse(r.artifact_ref) as ArtifactRef }),
  ...(r.tasks === null ? {} : { tasks: JSON.parse(r.tasks) as ReportedTask[] }),
});

/** One sequence across chats and cards. Conversation reads select one scope before paging. */
export class Feed {
  private readonly subscribers = new Set<(e: ServerEvent) => void>();

  constructor(
    private readonly db: Database,
    private readonly now: () => number,
  ) {}

  /** Adds an item unless one with `key` exists; returns the new item, or null if it was there already. */
  add(
    key: string,
    kind: FeedKind,
    body: string,
    o: { projectId?: string; data?: unknown; origin?: Origin | null; attachments?: Attachment[]; artifacts?: Artifact[]; artifactRef?: ArtifactRef; tasks?: ReportedTask[] } = {},
  ): FeedItem | null {
    const r = this.db
      .query<Row, [string, number, string, string, string | null, string | null, string | null, string | null, string | null, string | null, string | null]>(
        "INSERT OR IGNORE INTO domo_feed (key, at, kind, body, data, origin, attachments, artifacts, artifact_ref, tasks, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
      )
      .get(
        key,
        this.now(),
        kind,
        body,
        o.data === undefined ? null : JSON.stringify(o.data),
        o.origin ? JSON.stringify(o.origin) : null,
        o.attachments?.length ? JSON.stringify(o.attachments) : null,
        o.artifacts?.length ? JSON.stringify(o.artifacts) : null,
        o.artifactRef ? JSON.stringify(o.artifactRef) : null,
        o.tasks?.length ? JSON.stringify(o.tasks) : null,
        o.projectId ?? null,
      );
    if (!r) return null;
    const item = toItem(r);
    this.emit({ type: "feed", item });
    return item;
  }

  byKey(key: string): FeedItem | null {
    const r = this.db.query<Row, [string]>("SELECT * FROM domo_feed WHERE key = ?").get(key);
    return r ? toItem(r) : null;
  }

  /** Marks the item resolved; false if it was already, or does not exist. */
  resolve(key: string): boolean {
    const r = this.db.query<{ seq: number }, [string]>("UPDATE domo_feed SET resolved = 1 WHERE key = ? AND resolved = 0 RETURNING seq").get(key);
    if (!r) return false;
    this.emit({ type: "resolved", seq: r.seq });
    return true;
  }

  /** The newest `limit` items, oldest first. */
  recent(limit = 200): FeedItem[] {
    return this.db
      .query<Row, [number]>("SELECT * FROM (SELECT * FROM domo_feed ORDER BY seq DESC LIMIT ?) ORDER BY seq")
      .all(limit)
      .map(toItem);
  }

  /** Up to `limit` items before `seq` (the newest without it), oldest first, and whether older ones remain. */
  page(before: number | null, limit: number, projectId?: string | null): FeedPage {
    const scope = projectId === undefined ? "" : "project_id IS ? AND ";
    const rows = this.db
      .query<Row, (string | number | null)[]>(`SELECT * FROM domo_feed WHERE ${scope}seq < ? ORDER BY seq DESC LIMIT ?`)
      .all(...(projectId === undefined ? [] : [projectId]), before ?? Number.MAX_SAFE_INTEGER, limit + 1);
    return { feed: rows.slice(0, limit).reverse().map(toItem), more: rows.length > limit };
  }

  /** Unresolved cards of one kind, whatever their age. */
  open(kind: FeedKind): (FeedItem & { key: string })[] {
    return this.db
      .query<Row, [string]>("SELECT * FROM domo_feed WHERE kind = ? AND resolved = 0 ORDER BY seq")
      .all(kind)
      .map((r) => ({ ...toItem(r), key: r.key }));
  }

  /** User and domo messages since `seq`, oldest first. */
  conversationSince(seq: number, projectId?: string): FeedItem[] {
    return this.db
      .query<Row, [string | null, number]>("SELECT * FROM domo_feed WHERE project_id IS ? AND seq > ? AND kind IN ('user', 'domo') ORDER BY seq")
      .all(projectId ?? null, seq)
      .map(toItem);
  }

  /** The last `limit` user and domo messages before `seq`, oldest first. */
  conversationBefore(seq: number, limit: number, projectId?: string): FeedItem[] {
    return this.db
      .query<Row, [string | null, number, number]>(
        "SELECT * FROM (SELECT * FROM domo_feed WHERE project_id IS ? AND seq < ? AND kind IN ('user', 'domo') ORDER BY seq DESC LIMIT ?) ORDER BY seq",
      )
      .all(projectId ?? null, seq, limit)
      .map(toItem);
  }

  lastSeq(): number {
    return this.db.query<{ s: number | null }, []>("SELECT max(seq) AS s FROM domo_feed").get()?.s ?? 0;
  }

  subscribe(fn: (e: ServerEvent) => void): () => void {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  emit(e: ServerEvent): void {
    for (const fn of this.subscribers) {
      try {
        fn(e);
      } catch {
        // A subscriber's failure is the subscriber's.
      }
    }
  }
}
