import type { Artifact, ArtifactComment, ArtifactKind, ArtifactRef, SendBody, StateSnapshot } from "../../../daemon/src/protocol.ts";

export interface TableData { columns: string[]; rows: string[][] }
export interface Note extends ArtifactComment { start?: number }

export function kindOf(item: Artifact): ArtifactKind {
  if (item.kind === "image" || item.kind === "document" || item.kind === "table") return item.kind;
  if (/\.(png|jpe?g|webp|gif)$/i.test(item.path)) return "image";
  if (/\.md$|\.markdown$/i.test(item.path)) return "document";
  if (/\.(csv|tsv|json)$/i.test(item.path)) return "table";
  return "file";
}

export function revisions(state: StateSnapshot, current: Artifact) {
  const seen = new Map<string, Artifact>();
  if (current.id) {
    for (const group of [state.feed, state.tasks]) {
      for (const row of group) for (const art of row.artifacts ?? []) {
        if (art.id === current.id) seen.set(art.path, art);
      }
    }
  }
  seen.set(current.path, current);
  return [...seen.values()].sort((a, b) => (a.rev ?? 0) - (b.rev ?? 0));
}

function cell(value: unknown) {
  if (value == null) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function jsonTable(input: string): TableData {
  const value = JSON.parse(input);
  if (Array.isArray(value) && value.length &&
      value.every(row => row && typeof row === "object" && !Array.isArray(row))) {
    const columns = [...new Set(value.flatMap(row => Object.keys(row)))];
    // Avoid dense expansion of sparse, untrusted JSON.
    if (!columns.length || columns.length * value.length > 500_000) throw Error("Invalid table size.");
    return { columns, rows: value.map(row => columns.map(key => Object.hasOwn(row, key) ? cell(row[key]) : "")) };
  }
  if (value && Array.isArray(value.columns) && value.columns.length &&
      value.columns.every((v: unknown) => typeof v === "string") &&
      Array.isArray(value.rows) && value.rows.every(Array.isArray)) {
    return { columns: value.columns, rows: value.rows.map((r: unknown[]) => r.slice(0, value.columns.length).map(cell)) };
  }
  throw Error("Invalid JSON table.");
}

export function parseTable(input: string, path: string): TableData {
  const source = input.replace(/^\uFEFF/, "");
  if (/\.json$/i.test(path) || /^\s*[[{]/.test(source)) return jsonTable(source);
  const sep = /\.tsv$/i.test(path) ? "\t" : ",";
  const rows: string[][] = [];
  let row: string[] = [], value = "", quoted = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c !== '"') value += c;
      else if (source[i + 1] === '"') { i++; value += '"'; }
      else quoted = false;
    } else if (c === '"' && value.length === 0) quoted = true;
    else if (c === sep) { row.push(value); value = ""; }
    else if (c === "\r" || c === "\n") {
      if (c === "\r" && source[i + 1] === "\n") i++;
      row.push(value);
      if (row.some(v => v.trim())) rows.push(row);
      row = [];
      value = "";
    } else value += c;
  }
  if (quoted) throw Error("Unclosed quoted field.");
  row.push(value);
  if (row.some(v => v.trim())) rows.push(row);
  if (!rows.length) throw Error("No header row.");
  const columns = rows.shift()!.map(s => s.trim());
  return { columns, rows };
}

function comparable(raw = "") {
  const clean = raw.trim().replace(/^[$€£¥]/, "").replace(/%$/, "").replaceAll(",", "");
  return clean && Number.isFinite(Number(clean)) ? Number(clean) : raw.toLowerCase();
}

export function sortedRows(table: TableData, column: number, ascending: boolean) {
  const order = table.rows.map((_, i) => i);
  if (column < 0) return order;
  const values = table.rows.map(row => comparable(row[column]));
  return order.sort((i, j) => {
    const a = values[i], b = values[j];
    if (a === b) return i - j;
    const less = typeof a === typeof b ? a < b : typeof a === "number";
    return less === ascending ? -1 : 1;
  });
}

export function rowAnchor(table: TableData, selected: Set<number>): Pick<ArtifactRef, "anchor" | "excerpt"> {
  const rows = [...selected].filter(i => table.rows[i]).sort((a, b) => a - b);
  if (!rows.length) return {};
  const anchor = rows.length === 1 ? "Row " + (rows[0] + 1) :
    "Rows " + rows.slice(0, 4).map(i => i + 1).join(", ") + (rows.length > 4 ? ", +" + (rows.length - 4) : "");
  const excerpt = rows.slice(0, 3).map(i => table.columns.slice(0, 4)
    .map((col, j) => col + "=" + (table.rows[i][j] ?? "")).join(", ")).join(" | ").slice(0, 4000);
  return { anchor, excerpt };
}

export function feedback(item: Artifact, text: string, notes: Note[], table?: TableData, rows = new Set<number>()): SendBody {
  const { id, rev, label, path } = item;
  const ref: ArtifactRef = { id, rev, label, path, kind: kindOf(item) };
  if (table) Object.assign(ref, rowAnchor(table, rows));
  if (notes.length) {
    ref.comments = notes.map(({ quote, body }) => ({ quote, body }));
    ref.anchor = notes.length === 1 ? '"' + notes[0].quote.slice(0, 42) + '"' : notes.length + " inline comments";
    if (notes.length === 1) ref.excerpt = notes[0].quote.slice(0, 180);
    if (!text.trim()) text = notes.length === 1 ? notes[0].body :
      notes.map(({ quote, body }, i) => (i + 1) + '. Regarding "' + quote.slice(0, 80) + '": ' + body).join("\n");
  }
  return { text: text.trim(), artifactRef: ref };
}
