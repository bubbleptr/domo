import { signal } from "nsh";
import type { Artifact } from "../../../daemon/src/protocol.ts";
import type { Transport } from "../transport";
import { feedback, type Note, type TableData } from "./data";

type Run = (key: string, job: () => Promise<void>) => Promise<void>;
type ReviewDraft = { text: string; notes: Note[]; rows: Set<number>; editing?: { note: Note; index: number } };
const empty = (): ReviewDraft => ({ text: "", notes: [], rows: new Set<number>() });

export type ReviewSource = { taskId?: string | null; projectId?: string };

export function createReview(transport: Transport, run: Run, resolveProject: (source?: ReviewSource) => string | undefined) {
  const active = signal<Artifact | null>(null);
  // Unsaved feedback belongs to one immutable snapshot, even across revision switches.
  const drafts = new Map<string, ReviewDraft>();
  const draft = signal(empty());
  let source: ReviewSource | undefined;
  const projectId = () => resolveProject(source);
  const open = (item: Artifact | null, origin?: ReviewSource) => {
    const previous = active();
    if (origin || !item?.id || item.id !== previous?.id) source = origin;
    const d = draft();
    if (previous && (d.text || d.notes.length || d.rows.size || d.editing)) drafts.set(previous.path, d);
    else if (previous) drafts.delete(previous.path);
    draft.set(item && drafts.get(item.path) || empty());
    active.set(item);
  };
  function incoming(items: Artifact[]) {
    const before = active();
    if (!before?.id || draft().text || draft().notes.length || draft().rows.size || draft().editing) return;
    for (const a of items) {
      if (a.id === before.id && (a.rev ?? 0) > (active()?.rev ?? 0)) open(a);
    }
  }
  function toggle(index: number) {
    const rows = new Set(draft().rows);
    if (rows.has(index)) rows.delete(index);
    else rows.add(index);
    draft.update(d => ({ ...d, rows }));
  }
  const send = (table?: TableData) => {
    const item = active();
    const d = draft();
    if (!item || (!d.text.trim() && !d.notes.length)) return;
    const body = { ...feedback(item, d.text, d.notes, table, d.rows), projectId: projectId() };
    return run("review:" + item.path, async () => {
      await transport.request("POST", "/send", body);
      if (active()?.path === item.path && draft() === d) draft.set(empty());
      if (drafts.get(item.path) === d) drafts.delete(item.path);
    });
  };
  async function load(item: Artifact, signal: AbortSignal) {
    if (!transport.artifact) throw Error("Preview not available.");
    return transport.artifact(item.path, signal);
  }
  const external = transport.openArtifact
    ? (item: Artifact) => run("open:" + item.path, () => transport.openArtifact!(item.path))
    : undefined;
  return { active, open, incoming, draft, toggle, send, load, external, projectId };
}
