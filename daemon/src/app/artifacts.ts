import { copyFileSync, existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { codexHomeOf } from "../config.ts";
import type { Artifact, ArtifactKind } from "../domain/task.ts";
import type { Kv } from "../infra/tables.ts";
import { isProtectedPath, isWithinRoots, protectedRoots } from "./protect.ts";

/** Maximum size for an artifact snapshot returned by `submit_for_review`. */
export const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;
/** Maximum size for an inline `present_artifact` document or table written by domo. */
export const MAX_CANVAS_ARTIFACT_BYTES = 2 * 1024 * 1024;

export type ArtifactInput = { path: string; label?: string };

const safeBase = (p: string) => basename(p).replace(/[\u0000-\u001f\u007f]/g, "") || "artifact";

/** Infers the client rendering kind from a file extension. */
export function inferArtifactKind(path: string): ArtifactKind {
  switch (extname(path).toLowerCase()) {
    case ".png":
    case ".jpg":
    case ".jpeg":
    case ".webp":
    case ".gif":
      return "image";
    case ".md":
    case ".markdown":
      return "document";
    case ".csv":
    case ".tsv":
      return "table";
    default:
      return "file";
  }
}

/**
 * Validates and snapshots output files into `<home>/artifacts/<taskHex>/<timestamp>-<index>-<basename>` so future
 * runs in a persistent agent workspace cannot overwrite historical chat snapshots.
 */
export function collectArtifacts(
  o: { home: string; workspacesDir: string; taskId: string; workdir: string | null; now: number },
  inputs: readonly ArtifactInput[],
): Artifact[] {
  const forbidden = protectedRoots([resolve(o.home), join(resolve(o.workspacesDir), "domo"), codexHomeOf(o.workspacesDir)]);
  const staged: { real: string; base: string; label: string }[] = [];

  for (const item of inputs) {
    const raw = typeof item?.path === "string" ? item.path.trim() : "";
    if (!raw) throw new Error("Artifact path must be a non-empty string.");
    const expanded = raw.replace(/^~(?=\/|$)/, homedir());
    if (!isAbsolute(expanded) && !o.workdir) {
      throw new Error(`Artifact ${raw} is relative and this session has no working directory.`);
    }
    const target = isAbsolute(expanded) ? resolve(expanded) : resolve(o.workdir!, expanded);
    let real: string;
    try {
      real = realpathSync(target);
    } catch {
      throw new Error(`Artifact not found: ${raw}`);
    }
    if (isProtectedPath(forbidden, target) || isProtectedPath(forbidden, real)) {
      throw new Error(`Artifact ${raw} is in a protected directory.`);
    }
    if (o.workdir) {
      const wsRoots = protectedRoots([o.workdir]);
      if (!isWithinRoots(wsRoots, target)) {
        throw new Error(`Artifact ${raw} is outside the workspace.`);
      }
    }
    const st = statSync(real);
    if (!st.isFile()) throw new Error(`Artifact ${raw} is not a regular file.`);
    if (st.size > MAX_ARTIFACT_BYTES) {
      throw new Error(`Artifact ${raw} exceeds ${MAX_ARTIFACT_BYTES / 1024 / 1024} MB.`);
    }
    const base = safeBase(target);
    const label = typeof item.label === "string" && item.label.trim() !== "" ? item.label.trim() : base;
    staged.push({ real, base, label });
  }

  if (staged.length === 0) return [];
  const taskHex = o.taskId.startsWith("task:") ? o.taskId.slice("task:".length) : o.taskId;
  const dir = join(o.home, "artifacts", taskHex);
  mkdirSync(dir, { recursive: true });
  let stamp = o.now;
  return staged.map((s, index) => {
    let dest = join(dir, `${stamp}-${index}-${s.base}`);
    while (existsSync(dest)) dest = join(dir, `${++stamp}-${index}-${s.base}`);
    copyFileSync(s.real, dest);
    return { kind: inferArtifactKind(dest), label: s.label, path: dest };
  });
}

const ARTIFACT_ID_RE = /^(?:art:)?[a-z0-9][a-z0-9_-]{0,47}$/i;

function normalizeArtifactId(rawId: string | undefined, label: string): string {
  if (rawId !== undefined) {
    const trimmed = rawId.trim();
    if (!ARTIFACT_ID_RE.test(trimmed)) {
      throw new Error("Artifact id must match [a-z0-9][a-z0-9_-]{0,47} (optionally prefixed with art:).");
    }
    const lower = trimmed.toLowerCase();
    return lower.startsWith("art:") ? lower : `art:${lower}`;
  }
  const ascii = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const slug = ascii || "item";
  const hex = Buffer.from(crypto.getRandomValues(new Uint8Array(3))).toString("hex");
  return `art:${slug}-${hex}`;
}

function validateTableContent(content: string): ".json" | ".csv" {
  const trimmed = content.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("Table JSON content is not valid JSON.");
    }
    if (Array.isArray(parsed)) {
      const ok =
        parsed.length > 0 &&
        parsed.every((row) => typeof row === "object" && row !== null && !Array.isArray(row));
      if (!ok) {
        throw new Error("Table JSON array must be non-empty and contain plain row objects.");
      }
      return ".json";
    }
    if (typeof parsed === "object" && parsed !== null) {
      const obj = parsed as { columns?: unknown; rows?: unknown };
      const validCols =
        Array.isArray(obj.columns) &&
        obj.columns.length > 0 &&
        obj.columns.every((c) => typeof c === "string" && c.trim() !== "");
      const validRows = Array.isArray(obj.rows) && obj.rows.every((r) => Array.isArray(r));
      if (!validCols || !validRows) {
        throw new Error("Table JSON object must provide non-empty string[] columns and array rows.");
      }
      return ".json";
    }
    throw new Error("Table JSON must be an array of row objects or { columns, rows }.");
  }
  const hasLine = trimmed.split(/\r?\n/).some((line) => line.trim() !== "");
  if (!hasLine) {
    throw new Error("Table CSV/TSV content must contain at least one non-empty line.");
  }
  return ".csv";
}

/**
 * Persists a versioned document or table artifact presented by front-of-house domo into
 * `<home>/artifacts/canvas/<idSegment>-v<rev>.<ext>`, keeping prior revisions immutable.
 */
export function createCanvasArtifact(
  o: { home: string; now: number; kv: Kv },
  input: { id?: string; label: string; kind: "document" | "table"; content: string },
): Artifact {
  const label = typeof input.label === "string" ? input.label.trim() : "";
  if (!label) throw new Error("Artifact label must be a non-empty string.");
  if (input.kind !== "document" && input.kind !== "table") {
    throw new Error("Artifact kind must be 'document' or 'table'.");
  }
  if (typeof input.content !== "string" || input.content.trim() === "") {
    throw new Error("Artifact content must be a non-empty string.");
  }
  if (Buffer.byteLength(input.content, "utf8") > MAX_CANVAS_ARTIFACT_BYTES) {
    throw new Error(`Artifact content exceeds ${MAX_CANVAS_ARTIFACT_BYTES / 1024 / 1024} MB.`);
  }

  const ext = input.kind === "document" ? ".md" : validateTableContent(input.content);
  const id = normalizeArtifactId(input.id, label);
  const revKey = `canvas_artifact_rev:${id}`;
  const rev = (o.kv.get<number>(revKey) ?? 0) + 1;
  o.kv.set(revKey, rev);

  const dir = join(o.home, "artifacts", "canvas");
  mkdirSync(dir, { recursive: true });
  const segment = id.slice("art:".length);
  let dest = join(dir, `${segment}-v${rev}${ext}`);
  if (existsSync(dest)) {
    dest = join(dir, `${segment}-v${rev}-${o.now}${ext}`);
    let bump = 1;
    while (existsSync(dest)) dest = join(dir, `${segment}-v${rev}-${o.now}-${bump++}${ext}`);
  }
  writeFileSync(dest, input.content, "utf8");
  return { id, rev, kind: input.kind, label, path: dest };
}
