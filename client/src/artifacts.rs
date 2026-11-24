//! Document and Table artifact parsing, caching, revision lookup, Notion-style inline comments,
//! and the right-side Stage view.
//!
//! Files remain the open, harness-agnostic source of truth on disk; Documents render continuously
//! with `rune_kit::Markdown` supporting drag-to-select floating comments, persistent inline
//! highlights, and anchored popovers, while Tables render with `rune_kit::Table`.

use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};
use std::ops::Range;
use std::path::Path;

use rune::{Align, Cursor, Cx, El, ScrollSpec, TextStyle, col, edit_access, el, row, text};
use rune_kit::{
    ButtonVariant, Case, Cell, ControlSize, Highlight, IconButton, IconButtonVariant, Markdown, SortDir, Table, TableColumn, TableState,
    TextInput,
};
use serde_json::Value;

use crate::design::{PushButton, Theme, Themed, Tone, layout, space, status_pill};
use crate::images;
use crate::model::Model;
use crate::protocol::{Artifact, ArtifactKind};
use crate::ui::Ui;

/// Maximum artifact preview file size read by the client (2 MiB).
const MAX_STAGE_BYTES: u64 = 2 * 1024 * 1024;
/// Minimum window width to dock the Stage beside Chat rather than presenting it as an overlay dialog.
pub const SPLIT_MIN_WIDTH: f32 = 860.0;
/// Maximum number of inline comments permitted in a single Document `POST /send` payload.
pub const MAX_DOC_COMMENTS: usize = 50;
const COMMENTS_RAIL_W_WIDE: f32 = 268.0;
const COMMENTS_RAIL_W_COMPACT: f32 = 244.0;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocData {
    pub raw: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocSelection {
    pub quote: String,
    pub ranges: Vec<Range<usize>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocComment {
    pub id: u64,
    pub quote: String,
    pub ranges: Vec<Range<usize>>,
    pub body: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocCommentDraft {
    pub quote: String,
    pub ranges: Vec<Range<usize>>,
    pub editing_id: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TableRow {
    pub orig_index: usize,
    pub cells: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TableData {
    pub columns: Vec<String>,
    pub rows: Vec<TableRow>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LoadedArtifact {
    Document(DocData),
    Table(TableData),
    Error(String),
}

#[derive(Clone, Debug)]
pub struct ArtifactStage {
    pub artifact: Artifact,
    pub kind: ArtifactKind,
    pub sorted_order: Vec<usize>,
}

impl ArtifactStage {
    pub fn new(artifact: Artifact, kind: ArtifactKind, row_count: usize) -> Self {
        Self {
            artifact,
            kind,
            sorted_order: (0..row_count).collect(),
        }
    }
}

/// Resolves the effective kind of an artifact, respecting explicit wire `kind` and falling back
/// to extension inference (and JSON table probing when reading `.json`).
pub fn effective_kind(a: &Artifact) -> ArtifactKind {
    if let Some(k) = a.kind
        && k != ArtifactKind::Other
    {
        return k;
    }
    if images::is_image(&a.path) {
        return ArtifactKind::Image;
    }
    match Path::new(&a.path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("md" | "markdown") => ArtifactKind::Document,
        Some("csv" | "tsv") => ArtifactKind::Table,
        Some("json") => {
            if let Ok(meta) = std::fs::metadata(&a.path)
                && meta.is_file()
                && meta.len() <= MAX_STAGE_BYTES
                && let Ok(raw) = std::fs::read_to_string(&a.path)
                && parse_table(&raw, &a.path).is_ok()
            {
                return ArtifactKind::Table;
            }
            ArtifactKind::File
        }
        _ => ArtifactKind::File,
    }
}

pub fn is_stageable(a: &Artifact) -> bool {
    matches!(effective_kind(a), ArtifactKind::Document | ArtifactKind::Table)
}

pub fn kind_badge_label(kind: ArtifactKind) -> &'static str {
    match kind {
        ArtifactKind::Document => "Document",
        ArtifactKind::Table => "Table",
        ArtifactKind::Image => "Image",
        ArtifactKind::File | ArtifactKind::Other => "File",
    }
}

/// Maps rendered selected text back to UTF-8 byte ranges in the Markdown source `src` for
/// `Markdown::highlights`.
pub fn find_quote_ranges(src: &str, quote: &str) -> Vec<Range<usize>> {
    let trimmed = quote.trim();
    if trimmed.is_empty() || src.is_empty() {
        return Vec::new();
    }
    if let Some(first) = rune_kit::markdown::find(src, trimmed, Case::Sensitive).into_iter().next()
        && !first.is_empty()
    {
        return first;
    }
    if trimmed.contains('\n') {
        let mut ranges = Vec::new();
        for line in trimmed.lines().map(str::trim).filter(|l| l.chars().count() >= 3) {
            if let Some(first) = rune_kit::markdown::find(src, line, Case::Sensitive).into_iter().next() {
                ranges.extend(first);
            }
        }
        if !ranges.is_empty() {
            return ranges;
        }
    }
    src.find(trimmed).map(|start| vec![start..start + trimmed.len()]).unwrap_or_default()
}

fn is_md_structural_key(seg: &str) -> bool {
    let Some(rest) = seg.strip_prefix(['b', 'i']) else {
        return false;
    };
    !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit())
}

fn collect_rendered_paths(
    blocks: &[rune_kit::markdown::Block],
    rendered_texts: &[&str],
    prefix: &mut Vec<String>,
    ri: &mut usize,
    out: &mut Vec<(Vec<String>, usize)>,
) {
    use rune_kit::markdown::Block;
    for (idx, b) in blocks.iter().enumerate() {
        prefix.push(format!("b{idx}"));
        match b {
            Block::Para(inl) | Block::Heading(_, inl) => {
                if !inl.text.is_empty() && *ri < rendered_texts.len() {
                    out.push((prefix.clone(), *ri));
                    *ri += 1;
                }
            }
            Block::Image { alt, .. } => {
                if !alt.is_empty() && *ri < rendered_texts.len() {
                    out.push((prefix.clone(), *ri));
                    *ri += 1;
                }
            }
            Block::Code(code) | Block::Diff(code) => {
                if !code.is_empty() && *ri < rendered_texts.len() {
                    out.push((prefix.clone(), *ri));
                    *ri += 1;
                }
            }
            Block::Mermaid(code) => {
                if !code.is_empty() && rendered_texts.get(*ri) == Some(&code.as_str()) {
                    out.push((prefix.clone(), *ri));
                    *ri += 1;
                }
            }
            Block::Table(t) => {
                for cell in &t.head {
                    if !cell.text.is_empty() && *ri < rendered_texts.len() {
                        out.push((prefix.clone(), *ri));
                        *ri += 1;
                    }
                }
                for row in &t.rows {
                    for cell in row {
                        if !cell.text.is_empty() && *ri < rendered_texts.len() {
                            out.push((prefix.clone(), *ri));
                            *ri += 1;
                        }
                    }
                }
            }
            Block::List { items, .. } => {
                for (item_idx, item) in items.iter().enumerate() {
                    prefix.push(format!("i{item_idx}"));
                    collect_rendered_paths(item, rendered_texts, prefix, ri, out);
                    prefix.pop();
                }
            }
            Block::Quote(inner) => {
                collect_rendered_paths(inner, rendered_texts, prefix, ri, out);
            }
            Block::Rule => {}
        }
        prefix.pop();
    }
}

fn best_visible_match(vis: &str, needle: &str, hint: usize) -> Option<Range<usize>> {
    if needle.is_empty() {
        return None;
    }
    if let Some((v0, _)) = vis.match_indices(needle).min_by_key(|&(v0, _)| v0.abs_diff(hint)) {
        return Some(v0..v0 + needle.len());
    }
    let trimmed = needle.trim();
    if !trimmed.is_empty() && trimmed != needle {
        if let Some((v0, _)) = vis.match_indices(trimmed).min_by_key(|&(v0, _)| v0.abs_diff(hint)) {
            return Some(v0..v0 + trimmed.len());
        }
    }
    None
}

/// Maps an active [`rune::TextSelection`] inside the Markdown Document back to its exact source
/// UTF-8 byte ranges using each selected block's structural path and byte offset so duplicate text
/// in earlier paragraphs or sentences is not mis-attributed.
pub fn selection_source_ranges(src: &str, sel: &rune::TextSelection) -> Vec<Range<usize>> {
    if src.is_empty() {
        return Vec::new();
    }
    let rendered = rune_kit::markdown::Rendered::new(src);
    let rendered_texts: Vec<&str> = rendered.texts().collect();
    let parsed = rune_kit::markdown::parse_cached(src);
    let mut indexed_paths = Vec::with_capacity(rendered_texts.len());
    let mut prefix = Vec::new();
    let mut ri = 0usize;
    collect_rendered_paths(&parsed, &rendered_texts, &mut prefix, &mut ri, &mut indexed_paths);

    let mut out: Vec<Range<usize>> = Vec::new();
    for t in sel.texts().iter().filter(|t| t.is_selected()) {
        let needle = t.text();
        if needle.trim().is_empty() {
            continue;
        }
        let segs: Vec<&str> = t.path().split('/').collect();
        let after_root = segs
            .iter()
            .position(|&s| s == "artifact-doc-md")
            .map_or(&segs[..], |pos| &segs[pos + 1..]);
        let target_path: Vec<&str> = after_root.iter().copied().filter(|s| is_md_structural_key(s)).collect();

        let chosen = if !target_path.is_empty() {
            indexed_paths
                .iter()
                .filter(|(p, _)| p.len() == target_path.len() && p.iter().map(String::as_str).eq(target_path.iter().copied()))
                .filter_map(|&(_, ridx)| {
                    let vis = rendered_texts.get(ridx)?;
                    let hint = t.range().start.saturating_mul(vis.len()) / t.len().max(1);
                    let m = best_visible_match(vis, needle, hint)?;
                    Some((ridx, m))
                })
                .next()
        } else {
            None
        };

        if let Some((ridx, vis_range)) = chosen {
            out.extend(rendered.source_ranges(src, ridx, vis_range));
        } else if let Some(first) = rune_kit::markdown::find(src, needle.trim(), Case::Sensitive).into_iter().next() {
            out.extend(first);
        }
    }

    if out.is_empty() {
        return find_quote_ranges(src, sel.text());
    }
    out.sort_by_key(|r| (r.start, r.end));
    let mut merged: Vec<Range<usize>> = Vec::with_capacity(out.len());
    for r in out {
        if r.is_empty() {
            continue;
        }
        if let Some(last) = merged.last_mut()
            && r.start <= last.end
        {
            last.end = last.end.max(r.end);
        } else {
            merged.push(r);
        }
    }
    merged
}

pub fn truncate_quote(quote: &str, max_chars: usize) -> String {
    let collapsed = quote.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    for (i, ch) in collapsed.chars().enumerate() {
        if i >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

/// Parses CSV, TSV, or JSON (`{ columns, rows }` or array of objects) into [`TableData`].
pub fn parse_table(src: &str, path: &str) -> Result<TableData, String> {
    let trimmed = src.trim();
    if trimmed.is_empty() {
        return Err("Table file is empty.".into());
    }
    let is_json = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("json"))
        || trimmed.starts_with('{')
        || trimmed.starts_with('[');
    if is_json {
        return parse_json_table(trimmed);
    }
    let delim = if Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("tsv"))
    {
        '\t'
    } else {
        ','
    };
    parse_delimited_table(src, delim)
}

fn format_json_cell(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_owned(),
        Value::Number(n) => n.to_string(),
        Value::Array(_) | Value::Object(_) => v.to_string(),
    }
}

fn parse_json_table(trimmed: &str) -> Result<TableData, String> {
    let val: Value = serde_json::from_str(trimmed).map_err(|e| format!("Invalid table JSON: {e}"))?;
    match val {
        Value::Array(items) => {
            if items.is_empty() {
                return Err("Table JSON array is empty.".into());
            }
            let mut columns: Vec<String> = Vec::new();
            let mut seen = BTreeSet::new();
            let mut objects = Vec::with_capacity(items.len());
            for item in items {
                let Value::Object(map) = item else {
                    return Err("Table JSON array must contain objects.".into());
                };
                for k in map.keys() {
                    if seen.insert(k.clone()) {
                        columns.push(k.clone());
                    }
                }
                objects.push(map);
            }
            if columns.is_empty() {
                return Err("Table JSON objects have no columns.".into());
            }
            let rows = objects
                .into_iter()
                .enumerate()
                .map(|(orig_index, map)| {
                    let cells = columns
                        .iter()
                        .map(|c| map.get(c).map_or_else(String::new, format_json_cell))
                        .collect();
                    TableRow { orig_index, cells }
                })
                .collect();
            Ok(TableData { columns, rows })
        }
        Value::Object(mut obj) => {
            let Some(Value::Array(cols_val)) = obj.remove("columns") else {
                return Err("Table JSON object must have a 'columns' array.".into());
            };
            let Some(Value::Array(rows_val)) = obj.remove("rows") else {
                return Err("Table JSON object must have a 'rows' array.".into());
            };
            if cols_val.is_empty() {
                return Err("Table 'columns' cannot be empty.".into());
            }
            let mut columns = Vec::with_capacity(cols_val.len());
            for c in cols_val {
                let Value::String(name) = c else {
                    return Err("Table 'columns' must be strings.".into());
                };
                columns.push(name);
            }
            let col_len = columns.len();
            let mut rows = Vec::with_capacity(rows_val.len());
            for (orig_index, r) in rows_val.into_iter().enumerate() {
                let Value::Array(arr) = r else {
                    return Err("Each entry in table 'rows' must be an array.".into());
                };
                let mut cells: Vec<String> = arr.iter().take(col_len).map(format_json_cell).collect();
                cells.resize_with(col_len, String::new);
                rows.push(TableRow { orig_index, cells });
            }
            Ok(TableData { columns, rows })
        }
        _ => Err("Table JSON must be an array of objects or { columns, rows }.".into()),
    }
}

fn parse_delimited_table(src: &str, delim: char) -> Result<TableData, String> {
    let mut records: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = src.chars().peekable();

    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(ch);
            }
        } else if ch == '"' && field.is_empty() {
            in_quotes = true;
        } else if ch == delim {
            row.push(std::mem::take(&mut field));
        } else if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            row.push(std::mem::take(&mut field));
            if row.iter().any(|c| !c.trim().is_empty()) {
                records.push(std::mem::take(&mut row));
            } else {
                row.clear();
            }
        } else if ch == '\n' {
            row.push(std::mem::take(&mut field));
            if row.iter().any(|c| !c.trim().is_empty()) {
                records.push(std::mem::take(&mut row));
            } else {
                row.clear();
            }
        } else {
            field.push(ch);
        }
    }
    if in_quotes {
        return Err("Unterminated quoted field in table.".into());
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        if row.iter().any(|c| !c.trim().is_empty()) {
            records.push(row);
        }
    }
    if records.is_empty() {
        return Err("Table has no header row.".into());
    }
    let columns = records.remove(0).into_iter().map(|c| c.trim().to_owned()).collect::<Vec<_>>();
    let col_len = columns.len();
    let rows = records
        .into_iter()
        .enumerate()
        .map(|(orig_index, mut cells)| {
            cells.truncate(col_len);
            cells.resize_with(col_len, String::new);
            TableRow { orig_index, cells }
        })
        .collect();
    Ok(TableData { columns, rows })
}

fn parse_numeric(raw: &str) -> Option<f64> {
    let cleaned = raw.trim().trim_start_matches(['$', '€', '£', '¥']).trim_end_matches('%').replace(',', "");
    if cleaned.is_empty() {
        return None;
    }
    cleaned.parse::<f64>().ok().filter(|n| n.is_finite())
}

pub fn table_col_id(idx: usize) -> String {
    format!("col:{idx}")
}

pub fn parse_table_col_id(col_id: &str) -> Option<usize> {
    col_id.strip_prefix("col:")?.parse::<usize>().ok()
}

/// Computes a sorted index order into `data.rows`, using a strict weak order across numeric
/// and non-numeric cells (numbers sort before strings) and preserving `orig_index` as tie-breaker.
pub fn sorted_row_order(data: &TableData, col_idx: usize, dir: SortDir) -> Vec<usize> {
    let mut order: Vec<usize> = (0..data.rows.len()).collect();
    order.sort_by(|&ai, &bi| {
        let a = data.rows[ai].cells.get(col_idx).map(String::as_str).unwrap_or("");
        let b = data.rows[bi].cells.get(col_idx).map(String::as_str).unwrap_or("");
        let cmp = match (parse_numeric(a), parse_numeric(b)) {
            (Some(na), Some(nb)) => na.total_cmp(&nb),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => a.to_lowercase().cmp(&b.to_lowercase()),
        };
        let ordered = dir.apply(cmp);
        if ordered == std::cmp::Ordering::Equal {
            data.rows[ai].orig_index.cmp(&data.rows[bi].orig_index)
        } else {
            ordered
        }
    });
    order
}

/// Loads and parses an artifact from disk into `cache` (no-op when already cached).
pub fn ensure_loaded<'a>(cache: &'a mut HashMap<String, LoadedArtifact>, artifact: &Artifact, kind: ArtifactKind) -> &'a LoadedArtifact {
    if !cache.contains_key(&artifact.path) {
        let loaded = load_from_disk(&artifact.path, kind);
        cache.insert(artifact.path.clone(), loaded);
    }
    cache.get(&artifact.path).expect("inserted above")
}

fn load_from_disk(path: &str, kind: ArtifactKind) -> LoadedArtifact {
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) => return LoadedArtifact::Error(format!("Couldn't open artifact: {e}")),
    };
    if !meta.is_file() {
        return LoadedArtifact::Error("Artifact path is not a regular file.".into());
    }
    if meta.len() > MAX_STAGE_BYTES {
        return LoadedArtifact::Error("Artifact exceeds 2 MB preview limit.".into());
    }
    let raw = match std::fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) => return LoadedArtifact::Error(format!("Couldn't read artifact: {e}")),
    };
    match kind {
        ArtifactKind::Document => LoadedArtifact::Document(DocData { raw }),
        ArtifactKind::Table => match parse_table(&raw, path) {
            Ok(t) => LoadedArtifact::Table(t),
            Err(e) => LoadedArtifact::Error(e),
        },
        ArtifactKind::Image | ArtifactKind::File | ArtifactKind::Other => {
            LoadedArtifact::Error("This file type opens externally.".into())
        }
    }
}

/// Collects all known revisions of `current` across feed items and tasks, ordered by `rev` ascending.
pub fn revisions_for(model: &Model, current: &Artifact) -> Vec<Artifact> {
    let Some(target_id) = current.id.as_deref() else {
        return vec![current.clone()];
    };
    let mut by_key: HashMap<(u32, String), Artifact> = HashMap::new();
    let all = model
        .feed
        .iter()
        .flat_map(|i| i.artifacts.iter())
        .chain(model.tasks.iter().flat_map(|t| t.artifacts.iter()))
        .chain(std::iter::once(current));
    for a in all {
        if a.id.as_deref() == Some(target_id) {
            by_key.entry((a.rev.unwrap_or(0), a.path.clone())).or_insert_with(|| a.clone());
        }
    }
    let mut list: Vec<Artifact> = by_key.into_values().collect();
    list.sort_by(|a, b| a.rev.unwrap_or(0).cmp(&b.rev.unwrap_or(0)).then_with(|| a.path.cmp(&b.path)));
    list
}

/// Computes `(anchor, excerpt)` for the user's current Table row selection (Document uses inline comments or whole-doc feedback).
pub fn anchor_and_excerpt(
    stage: &ArtifactStage,
    loaded: Option<&LoadedArtifact>,
    table_state: &TableState,
) -> (Option<String>, Option<String>) {
    match (stage.kind, loaded) {
        (ArtifactKind::Table, Some(LoadedArtifact::Table(table))) => {
            let mut indices: Vec<usize> = table_state
                .selected()
                .filter_map(|id| id.strip_prefix("row:")?.parse::<usize>().ok())
                .filter(|&idx| idx < table.rows.len())
                .collect();
            indices.sort_unstable();
            indices.dedup();
            if indices.is_empty() {
                return (None, None);
            }
            let anchor = if indices.len() == 1 {
                format!("Row {}", indices[0] + 1)
            } else {
                let shown: Vec<String> = indices.iter().take(4).map(|i| (i + 1).to_string()).collect();
                let suffix = if indices.len() > 4 { format!(", +{}", indices.len() - 4) } else { String::new() };
                format!("Rows {}{}", shown.join(", "), suffix)
            };
            let excerpt = indices
                .iter()
                .take(3)
                .map(|&idx| {
                    let row = &table.rows[idx];
                    table
                        .columns
                        .iter()
                        .zip(&row.cells)
                        .take(4)
                        .map(|(col, val)| format!("{col}={val}"))
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .collect::<Vec<_>>()
                .join(" | ");
            (Some(anchor), (!excerpt.is_empty()).then_some(excerpt))
        }
        _ => (None, None),
    }
}

fn table_row_count(s: &Ui) -> usize {
    let Some(stage) = &s.artifact_stage else { return 0 };
    match s.artifact_cache.get(&stage.artifact.path) {
        Some(LoadedArtifact::Table(t)) => stage.sorted_order.len().min(t.rows.len()),
        _ => 0,
    }
}

fn table_row_id(s: &Ui, pos: usize) -> Cow<'_, str> {
    let Some(stage) = &s.artifact_stage else { return Cow::Borrowed("") };
    let Some(LoadedArtifact::Table(t)) = s.artifact_cache.get(&stage.artifact.path) else {
        return Cow::Borrowed("");
    };
    let Some(&raw_idx) = stage.sorted_order.get(pos) else {
        return Cow::Borrowed("");
    };
    let orig = t.rows.get(raw_idx).map_or(pos, |r| r.orig_index);
    Cow::Owned(format!("row:{orig}"))
}

fn column_is_numeric(table: &TableData, col_idx: usize) -> bool {
    let mut saw_non_empty = false;
    for row in table.rows.iter().take(32) {
        let cell = row.cells.get(col_idx).map(String::as_str).unwrap_or("").trim();
        if cell.is_empty() {
            continue;
        }
        saw_non_empty = true;
        if parse_numeric(cell).is_none() {
            return false;
        }
    }
    saw_non_empty
}

/// Returns whether the Stage should display the right-hand Document comment column.
pub fn stage_shows_comment_rail(s: &Ui) -> bool {
    let Some(stage) = &s.artifact_stage else { return false };
    if stage.kind != ArtifactKind::Document {
        return false;
    }
    if let Some(forced) = s.doc_comments_rail_open {
        return forced;
    }
    s.doc_composer.is_some() || !s.doc_comments.get(&stage.artifact.path).is_none_or(Vec::is_empty)
}

/// Computes the docked split-pane width of the Stage, expanding when the Document comment column is open.
pub fn split_stage_width(s: &Ui, vw: f32) -> f32 {
    if stage_shows_comment_rail(s) {
        let sidebar_w = if s.sidebar.is_open() { s.sidebar.width() } else { 0.0 };
        let pane_w = (vw - sidebar_w - 2.0 * space::SM).max(400.0);
        let target = (vw * 0.56).clamp(480.0, 760.0);
        target.min((pane_w - 220.0).max(460.0))
    } else {
        (vw * 0.42).clamp(360.0, 540.0)
    }
}

/// Renders the right-side Artifact Stage (header with revisions + external open, continuous Document with optional comment rail or Table, and feedback footer).
pub fn view_stage(s: &Ui, t: &Theme, cx: &Cx<Ui>, width: Option<f32>, overlay: bool) -> El {
    let stage = s.artifact_stage.as_ref().expect("view_stage called with open stage");
    let k = &t.kit;
    let c = &k.c;
    let loaded = s.artifact_cache.get(&stage.artifact.path);
    let revisions = revisions_for(&s.model, &stage.artifact);
    let (anchor, _) = anchor_and_excerpt(stage, loaded, &s.artifact_table);
    let doc_comments = s.doc_comments.get(&stage.artifact.path).map(Vec::as_slice).unwrap_or(&[]);
    let (vw, vh) = cx.layout_with("kit-root", |r| (r[2], r[3])).unwrap_or(crate::SIZE);
    let show_rail = stage_shows_comment_rail(s);
    let effective_w = if overlay {
        (vw - 2.0 * space::XXL).clamp(320.0, layout::DIALOG_MAX_W)
    } else {
        width.unwrap_or(480.0)
    };
    let rail_w = if effective_w >= 600.0 {
        COMMENTS_RAIL_W_WIDE
    } else {
        COMMENTS_RAIL_W_COMPACT.min((effective_w * 0.48).max(200.0))
    };

    let mut header = row()
        .w_full()
        .px(space::LG)
        .py(space::MD)
        .gap(space::SM)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], c.border_base)
        .child(status_pill(kind_badge_label(stage.kind), Tone::Muted, false, t))
        .child(
            text(stage.artifact.label.clone())
                .font(k.ty.ui_medium)
                .color(c.text_base)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        );

    if revisions.len() > 1 {
        let active_rev = stage.artifact.rev;
        let mut revs = row().gap(space::XS).center_y();
        for rev_art in &revisions {
            if let Some(rev) = rev_art.rev {
                let selected = active_rev == Some(rev);
                let btn = PushButton::new(format!("v{rev}"))
                    .variant(if selected { ButtonVariant::Contrast } else { ButtonVariant::Ghost })
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut Ui| s.select_artifact_revision(rev))
                    .key(format!("artifact-stage-rev:{rev}"))
                    .build(t);
                revs = revs.child(btn);
            }
        }
        header = header.child(revs);
    }

    if stage.kind == ArtifactKind::Document {
        let toggle_label = if doc_comments.is_empty() {
            "Comments".to_owned()
        } else {
            format!("Comments · {}", doc_comments.len())
        };
        let comments_btn = PushButton::new(toggle_label)
            .variant(if show_rail { ButtonVariant::Outline } else { ButtonVariant::Ghost })
            .control_size(ControlSize::Small)
            .on_press(|s: &mut Ui| s.toggle_doc_comments_rail())
            .key("doc-comments-toggle")
            .build(t);
        header = header.child(comments_btn);
    }

    let ext_path = stage.artifact.path.clone();
    let open_ext = PushButton::new("Open")
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut Ui| s.api.open_path(&ext_path))
        .key("artifact-stage-open-external")
        .build(t);

    let close_btn = IconButton::new(k.glyph.close)
        .variant(IconButtonVariant::Ghost)
        .label("Close artifact stage")
        .on_press(|s: &mut Ui| s.close_artifact_stage())
        .build(k)
        .key("artifact-stage-close");

    header = header.child(open_ext).child(close_btn);

    let body = match (stage.kind, loaded) {
        (ArtifactKind::Document, Some(LoadedArtifact::Document(doc))) => {
            let doc_pane = if doc.raw.trim().is_empty() {
                el().grow(1.0)
                    .min_w(0.0)
                    .h_full()
                    .center()
                    .child(text("Empty document.").font(k.ty.small).color(c.text_muted))
            } else {
                let mut md_style = t.markdown_style(c.text_base);
                let doc_col_w = if show_rail { (effective_w - rail_w - 1.0).max(200.0) } else { effective_w };
                let max_w = (doc_col_w - 2.0 * space::XL).max(180.0);
                md_style = md_style.diagram_max_width(max_w);

                let attn = t.tone(Tone::Attention);
                let mut highlights: Vec<(Vec<Range<usize>>, Highlight)> = Vec::new();
                for comment in doc_comments {
                    if comment.ranges.is_empty() {
                        continue;
                    }
                    let active = s.active_doc_comment == Some(comment.id)
                        || s.doc_composer.as_ref().is_some_and(|d| d.editing_id == Some(comment.id));
                    let key = format!("doc-comment-hl:{}", comment.id);
                    let hl = if active {
                        Highlight::current().bg(attn.bg).ring(attn.fg, 1.0).key(key)
                    } else {
                        Highlight::new().bg(attn.bg).key(key)
                    };
                    highlights.push((comment.ranges.clone(), hl));
                }
                if let Some(draft) = &s.doc_composer
                    && draft.editing_id.is_none()
                    && !draft.ranges.is_empty()
                {
                    highlights.push((
                        draft.ranges.clone(),
                        Highlight::current().bg(attn.bg).ring(attn.fg, 1.0).key("doc-comment-hl:draft"),
                    ));
                }

                let md = Markdown::new(&doc.raw)
                    .selectable(true)
                    .scroll_wide(true)
                    .highlights(highlights)
                    .on_link_tx(|s: &mut Ui, url, tx| s.follow_link(url, tx))
                    .render(&md_style)
                    .key("artifact-doc-md");

                let content = col()
                    .key("artifact-doc-content")
                    .w_full()
                    .px(space::XL)
                    .py(space::LG)
                    .selection_group(true)
                    .on_selection_change(|s: &mut Ui, change, tx| s.on_doc_selection_change(change, tx))
                    .child(md);

                col()
                    .key("artifact-doc-scroll")
                    .grow(1.0)
                    .min_w(0.0)
                    .h_full()
                    .min_h(0.0)
                    .scroll(ScrollSpec { stick_bottom: false })
                    .child(content)
            };
            if show_rail {
                row()
                    .key("doc-stage-split")
                    .w_full()
                    .grow(1.0)
                    .min_h(0.0)
                    .min_w(0.0)
                    .child(doc_pane)
                    .child(el().w(1.0).h_full().fill(c.border_base).a11y_hidden())
                    .child(doc_comments_rail(s, t, doc_comments, rail_w))
            } else {
                doc_pane
            }
        }
        (ArtifactKind::Table, Some(LoadedArtifact::Table(table_data))) => {
            let mut tbl = Table::new(
                |s: &Ui| &s.artifact_table,
                |s: &mut Ui| &mut s.artifact_table,
                table_row_count,
                table_row_id,
            )
            .name(stage.artifact.label.clone())
            .zebra(true)
            .on_sort(|s: &mut Ui, col_id, dir, _tx| s.sort_artifact_table(col_id, dir))
            .cell(|s: &Ui, pos, col_id| {
                let Some(stage) = &s.artifact_stage else { return Cell::text("") };
                let Some(LoadedArtifact::Table(t_data)) = s.artifact_cache.get(&stage.artifact.path) else {
                    return Cell::text("");
                };
                let Some(&raw_idx) = stage.sorted_order.get(pos) else {
                    return Cell::text("");
                };
                let Some(col_idx) = parse_table_col_id(col_id).filter(|&i| i < t_data.columns.len()) else {
                    return Cell::text("");
                };
                let val = t_data.rows.get(raw_idx).and_then(|r| r.cells.get(col_idx)).map(String::as_str).unwrap_or("");
                let mut cell = Cell::text(val);
                if parse_numeric(val).is_some() {
                    cell = cell.mono();
                }
                cell
            });
            for (idx, col_name) in table_data.columns.iter().enumerate() {
                let mut col_def = TableColumn::new(table_col_id(idx), col_name.clone()).sortable().min(72.0);
                if column_is_numeric(table_data, idx) {
                    col_def = col_def.align(Align::End);
                }
                tbl = tbl.column(col_def);
            }
            let selected_count = s.artifact_table.selected_len();
            let meta_line = if selected_count > 0 {
                format!("{} rows · {} columns · {} selected", table_data.rows.len(), table_data.columns.len(), selected_count)
            } else {
                format!("{} rows · {} columns · Click rows to anchor feedback", table_data.rows.len(), table_data.columns.len())
            };
            col()
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .min_w(0.0)
                .child(tbl.build(s, k).grow(1.0).min_h(0.0))
                .child(
                    row()
                        .w_full()
                        .px(space::LG)
                        .py(space::XS)
                        .border_sides([1.0, 0.0, 0.0, 0.0], c.border_muted)
                        .child(text(meta_line).font(k.ty.small).color(c.text_muted).truncate()),
                )
        }
        (_, Some(LoadedArtifact::Error(msg))) => {
            let retry_path = stage.artifact.path.clone();
            col()
                .w_full()
                .grow(1.0)
                .center()
                .gap(space::MD)
                .padding(space::XL)
                .child(text(msg.clone()).font(k.ty.small).color(c.text_muted).wrap())
                .child(
                    PushButton::new("Open externally")
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut Ui| s.api.open_path(&retry_path))
                        .build(t),
                )
        }
        _ => el().w_full().grow(1.0).center().child(text("Loading artifact…").font(k.ty.small).color(c.text_muted)),
    };

    let mut footer = col()
        .w_full()
        .gap(space::SM)
        .px(space::LG)
        .py(space::MD)
        .border_sides([1.0, 0.0, 0.0, 0.0], c.border_base)
        .fill(c.layer_01);

    if let Some(anchor_text) = &anchor {
        let chip = row()
            .key("artifact-anchor-pill")
            .gap(space::XS)
            .px(space::SM)
            .py(space::XXS)
            .center_y()
            .radius(k.radius.sm)
            .fill(c.layer_02)
            .border(0.5, c.border_base)
            .child(text(format!("Anchor: {anchor_text}")).font(TextStyle { line_height: 14.0, ..k.ty.small_medium }).color(c.text_base).truncate().shrink())
            .child(
                IconButton::new(k.glyph.close)
                    .variant(IconButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .label("Clear anchor")
                    .on_press(|s: &mut Ui| s.clear_artifact_anchor())
                    .build(k)
                    .key("artifact-anchor-clear"),
            );
        footer = footer.child(row().w_full().child(chip));
    }

    let placeholder = match (stage.kind, anchor.as_ref()) {
        (_, Some(a)) => format!("Feedback on {a}…"),
        (ArtifactKind::Document, None) => "Select text above to comment, or write general feedback…".into(),
        (ArtifactKind::Table, None) => "Comment on this table…".into(),
        _ => "Comment on this artifact…".into(),
    };

    let send_disabled = s.artifact_feedback.text.trim().is_empty();
    let input_row = row()
        .w_full()
        .gap(space::SM)
        .center_y()
        .child(
            TextInput::new(&s.artifact_feedback)
                .label("Artifact feedback")
                .placeholder(placeholder)
                .width(None)
                .on_edit(edit_access(|s: &mut Ui| &mut s.artifact_feedback))
                .on_submit(|s: &mut Ui, tx| s.send_artifact_feedback(tx))
                .themed(t)
                .key("artifact-feedback-input")
                .grow(1.0)
                .min_w(0.0),
        )
        .child(
            PushButton::new("Send")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .disabled(send_disabled)
                .on_press_tx(|s: &mut Ui, tx| s.send_artifact_feedback(tx))
                .key("artifact-feedback-send")
                .build(t),
        );
    footer = footer.child(input_row);

    let mut panel = col()
        .key("artifact-stage")
        .role("region")
        .label(stage.artifact.label.clone())
        .h_full()
        .min_h(0.0)
        .min_w(0.0)
        .fill(c.bg_base)
        .child(header)
        .child(body)
        .child(footer);

    if let Some(w) = width {
        panel = panel.w(w);
    } else {
        panel = panel.w_full();
    }

    if overlay {
        let max_w = (vw - 2.0 * space::XXL).clamp(320.0, layout::DIALOG_MAX_W);
        let max_h = (vh - 2.0 * space::XXL).clamp(320.0, layout::DIALOG_MAX_H + 80.0);
        panel = k
            .elevate(
                panel
                    .w(max_w)
                    .h(max_h)
                    .radius(k.radius.xl)
                    .continuous_corners()
                    .border(0.5, c.border_base)
                    .clip_rounded(k.radius.xl),
                &k.elevation.overlay,
            )
            .role("dialog");
    }
    panel
}

fn doc_comment_composer_card(s: &Ui, draft: &DocCommentDraft, t: &Theme) -> El {
    let k = &t.kit;
    let c = &k.c;
    let attn = t.tone(Tone::Attention);
    let has_input = !s.doc_comment_input.text.trim().is_empty();
    let editing = draft.editing_id.is_some();
    let save_label = if editing { "Save" } else { "Add" };

    let quote_strip = row()
        .w_full()
        .gap(space::XS)
        .center_y()
        .child(el().w(2.0).h(14.0).radius(1.0).fill(attn.fg).a11y_hidden())
        .child(
            text(format!("\"{}\"", truncate_quote(&draft.quote, 64)))
                .font(k.ty.small)
                .color(c.text_muted)
                .wrap()
                .grow(1.0)
                .min_w(0.0),
        );

    let mut actions = row()
        .w_full()
        .gap(space::XXS)
        .center_y()
        .child(
            PushButton::new("Cancel")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut Ui| s.cancel_doc_comment())
                .key("doc-comment-cancel")
                .build(t),
        )
        .child(el().grow(1.0));
    if !editing {
        actions = actions.child(
            PushButton::new("Send now")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .disabled(!has_input)
                .on_press_tx(|s: &mut Ui, tx| s.send_single_doc_comment(tx))
                .key("doc-comment-send-now")
                .build(t),
        );
    }
    actions = actions.child(
        PushButton::new(save_label)
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Small)
            .disabled(!has_input)
            .on_press(|s: &mut Ui| s.save_doc_comment())
            .key("doc-comment-save")
            .build(t),
    );

    col()
        .key("doc-comment-composer")
        .w_full()
        .padding(space::SM)
        .gap(space::SM)
        .radius(k.radius.md)
        .fill(c.bg_base)
        .border(1.0, attn.fg)
        .child(quote_strip)
        .child(
            TextInput::new(&s.doc_comment_input)
                .label("Inline comment")
                .placeholder("Add a comment…")
                .width(None)
                .on_edit(edit_access(|s: &mut Ui| &mut s.doc_comment_input))
                .on_submit(|s: &mut Ui, _| s.save_doc_comment())
                .themed(t)
                .key("doc-comment-input"),
        )
        .child(actions)
}

fn doc_comments_rail(s: &Ui, t: &Theme, doc_comments: &[DocComment], rail_w: f32) -> El {
    let k = &t.kit;
    let c = &k.c;
    let attn = t.tone(Tone::Attention);

    let mut rail_header = row()
        .w_full()
        .px(space::MD)
        .py(space::SM)
        .gap(space::XS)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], c.border_base)
        .child(text("Comments").font(k.ty.small_medium).color(c.text_base));
    if !doc_comments.is_empty() {
        rail_header = rail_header.child(text(format!("{}", doc_comments.len())).font(k.ty.small).color(c.text_muted));
    }
    rail_header = rail_header.child(el().grow(1.0));
    if !doc_comments.is_empty() {
        rail_header = rail_header.child(
            PushButton::new("Clear")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut Ui| s.clear_doc_comments())
                .key("artifact-comments-clear")
                .build(t),
        );
    }

    let mut ordered: Vec<&DocComment> = doc_comments.iter().collect();
    ordered.sort_by_key(|comment| (comment.ranges.first().map_or(usize::MAX, |r| r.start), comment.id));

    let new_draft = s.doc_composer.as_ref().filter(|d| d.editing_id.is_none());
    let draft_offset = new_draft.map_or(usize::MAX, |d| d.ranges.first().map_or(usize::MAX, |r| r.start));

    let mut list = col().w_full().padding(space::SM).gap(space::SM);
    let mut inserted_draft = false;

    for comment in &ordered {
        let comment_offset = comment.ranges.first().map_or(usize::MAX, |r| r.start);
        if let Some(draft) = new_draft
            && !inserted_draft
            && draft_offset <= comment_offset
        {
            list = list.child(doc_comment_composer_card(s, draft, t));
            inserted_draft = true;
        }

        let cid = comment.id;
        if let Some(draft) = &s.doc_composer
            && draft.editing_id == Some(cid)
        {
            list = list.child(el().key(format!("doc-comment-card:{cid}")).w_full().child(doc_comment_composer_card(s, draft, t)));
            continue;
        }

        let active = s.active_doc_comment == Some(cid);
        let card = col()
            .key(format!("doc-comment-card:{cid}"))
            .role("button")
            .label(comment.body.clone())
            .cursor(Cursor::Pointer)
            .w_full()
            .padding(space::SM)
            .gap(space::XS)
            .radius(k.radius.md)
            .fill(if active { c.layer_02 } else { c.bg_base })
            .border(0.5, if active { attn.fg } else { c.border_base })
            .hover(c.hover)
            .on_press_tx(move |s: &mut Ui, tx| s.focus_doc_comment(cid, tx))
            .child(
                row()
                    .w_full()
                    .gap(space::XS)
                    .center_y()
                    .child(el().w(2.0).h(14.0).radius(1.0).fill(attn.fg).a11y_hidden())
                    .child(
                        text(format!("\"{}\"", truncate_quote(&comment.quote, 42)))
                            .font(k.ty.small)
                            .color(c.text_muted)
                            .truncate()
                            .grow(1.0)
                            .min_w(0.0),
                    )
                    .child(
                        IconButton::new(k.glyph.close)
                            .variant(IconButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .label("Delete comment")
                            .on_press(move |s: &mut Ui| s.delete_doc_comment(cid))
                            .build(k)
                            .key(format!("doc-comment-delete:{cid}")),
                    ),
            )
            .child(text(comment.body.clone()).font(k.ty.small_medium).color(c.text_base).wrap().w_full());
        list = list.child(card);
    }

    if let Some(draft) = new_draft
        && !inserted_draft
    {
        list = list.child(doc_comment_composer_card(s, draft, t));
    }

    if doc_comments.is_empty() && s.doc_composer.is_none() {
        list = list.child(
            el().w_full().padding(space::MD).child(
                text("Select text in the document to add a comment.")
                    .font(k.ty.small)
                    .color(c.text_muted)
                    .wrap()
                    .w_full(),
            ),
        );
    }

    let scroll = col()
        .key("doc-comments-scroll")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .child(list);

    let mut rail = col()
        .key("doc-comments-rail")
        .role("region")
        .label("Comments")
        .w(rail_w)
        .h_full()
        .min_h(0.0)
        .fill(c.layer_01)
        .child(rail_header)
        .child(scroll);

    if !doc_comments.is_empty() {
        let pending_new = usize::from(
            s.doc_composer.as_ref().is_some_and(|d| d.editing_id.is_none())
                && !s.doc_comment_input.text.trim().is_empty()
                && doc_comments.len() < MAX_DOC_COMMENTS,
        );
        let send_count = (doc_comments.len() + pending_new).min(MAX_DOC_COMMENTS);
        rail = rail.child(
            row()
                .w_full()
                .px(space::SM)
                .py(space::SM)
                .border_sides([1.0, 0.0, 0.0, 0.0], c.border_base)
                .child(
                    PushButton::new(format!("Send {send_count} to domo"))
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .on_press_tx(|s: &mut Ui, tx| s.send_doc_comments(tx))
                        .key("artifact-comments-send-all")
                        .build(t)
                        .w_full(),
                ),
        );
    }

    rail
}

/// Renders the floating selection `Comment` trigger onto `layer`.
pub fn stage_overlays(s: &Ui, t: &Theme, cx: &Cx<Ui>, layer: &mut Vec<El>) {
    let Some(stage) = &s.artifact_stage else { return };
    if stage.kind != ArtifactKind::Document {
        return;
    }
    let k = &t.kit;
    let (vw, vh) = cx.layout_with("kit-root", |r| (r[2], r[3])).unwrap_or(crate::SIZE);

    if s.doc_selection.is_some() && s.doc_composer.is_none() {
        let rects = cx.selection_rects();
        if let Some(&[rx, ry, rw, _]) = rects.first() {
            let px = (rx + rw / 2.0 - 46.0).clamp(space::MD, (vw - 110.0).max(space::MD));
            let py = if ry >= 44.0 { ry - 36.0 } else { (ry + 24.0).min(vh - 44.0) };
            let btn = PushButton::new("Comment")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .on_press_tx(|s: &mut Ui, tx| s.begin_doc_comment(tx))
                .key("doc-selection-comment")
                .build(t);
            let pill = k
                .elevate(
                    el().radius(k.radius.md)
                        .continuous_corners()
                        .keeps_text_selection()
                        .child(btn),
                    &k.elevation.overlay,
                )
                .absolute(px, py);
            layer.push(pill);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn effective_kind_uses_explicit_kind_and_falls_back_to_extension_and_json_shape() {
        let doc = Artifact { id: Some("art:1".into()), rev: Some(1), kind: Some(ArtifactKind::Document), label: "Plan".into(), path: "/tmp/file.bin".into() };
        assert_eq!(effective_kind(&doc), ArtifactKind::Document);

        let md = Artifact { id: None, rev: None, kind: None, label: "notes.md".into(), path: "/tmp/notes.md".into() };
        assert_eq!(effective_kind(&md), ArtifactKind::Document);

        let csv = Artifact { id: None, rev: None, kind: None, label: "data.csv".into(), path: "/tmp/data.csv".into() };
        assert_eq!(effective_kind(&csv), ArtifactKind::Table);

        let png = Artifact { id: None, rev: None, kind: None, label: "shot.png".into(), path: "/tmp/shot.png".into() };
        assert_eq!(effective_kind(&png), ArtifactKind::Image);

        let unknown = Artifact { id: None, rev: None, kind: Some(ArtifactKind::Other), label: "x.md".into(), path: "/tmp/x.md".into() };
        assert_eq!(effective_kind(&unknown), ArtifactKind::Document);
    }

    #[test]
    fn find_quote_ranges_maps_plain_formatted_and_multiline_quotes_to_source_bytes() {
        let src = "# Auth Redesign\n\nMoving **token exchange** out of the `blocking` request path.\n\n- Keep legacy mobile clients.\n";

        let plain = find_quote_ranges(src, "request path");
        assert_eq!(plain.len(), 1);
        assert_eq!(&src[plain[0].clone()], "request path");

        let formatted = find_quote_ranges(src, "token exchange out of the blocking");
        assert!(!formatted.is_empty());
        let joined: String = formatted.iter().map(|r| &src[r.clone()]).collect();
        assert!(joined.contains("token exchange"));
        assert!(joined.contains("blocking"));

        let multiline = find_quote_ranges(src, "blocking request path.\nKeep legacy mobile clients.");
        assert!(multiline.len() >= 2);

        assert!(find_quote_ranges(src, "nonexistent text").is_empty());
        assert!(find_quote_ranges(src, "   ").is_empty());
    }

    #[test]
    fn parse_table_handles_rfc4180_csv_tsv_and_json_formats() {
        let csv = "Name,Notes,Latency\n\"Alpha, Inc\",\"Line 1\nLine 2\",\"120ms\"\nBeta,\"He said \"\"ok\"\"\",45\n";
        let parsed = parse_table(csv, "metrics.csv").unwrap();
        assert_eq!(parsed.columns, ["Name", "Notes", "Latency"]);
        assert_eq!(parsed.rows.len(), 2);
        assert_eq!(parsed.rows[0].cells, ["Alpha, Inc", "Line 1\nLine 2", "120ms"]);
        assert_eq!(parsed.rows[1].cells, ["Beta", "He said \"ok\"", "45"]);

        let tsv = "ColA\tColB\n1\t2\n";
        let tsv_tbl = parse_table(tsv, "data.tsv").unwrap();
        assert_eq!(tsv_tbl.columns, ["ColA", "ColB"]);
        assert_eq!(tsv_tbl.rows[0].cells, ["1", "2"]);

        let json_obj = r#"{ "columns": ["Option", "Score"], "rows": [["A", 9.5], ["B", 12]] }"#;
        let obj_tbl = parse_table(json_obj, "cmp.json").unwrap();
        assert_eq!(obj_tbl.columns, ["Option", "Score"]);
        assert_eq!(obj_tbl.rows[1].cells, ["B", "12"]);

        let json_arr = r#"[{"Option": "A", "Cost": "$10"}, {"Option": "B", "Notes": "Fast"}]"#;
        let arr_tbl = parse_table(json_arr, "cmp.json").unwrap();
        assert_eq!(arr_tbl.columns, ["Cost", "Option", "Notes"]);
        assert_eq!(arr_tbl.rows[0].cells, ["$10", "A", ""]);
        assert_eq!(arr_tbl.rows[1].cells, ["", "B", "Fast"]);
    }

    #[test]
    fn sorted_row_order_is_numeric_aware_and_preserves_orig_index() {
        let tbl = parse_table("Item,Cost\nAlpha,$100\nBeta,$20\nGamma,$20\n", "c.csv").unwrap();
        let asc = sorted_row_order(&tbl, 1, SortDir::Ascending);
        assert_eq!(asc, [1, 2, 0]);
        assert_eq!(tbl.rows[asc[0]].orig_index, 1);
        let desc = sorted_row_order(&tbl, 1, SortDir::Descending);
        assert_eq!(desc, [0, 1, 2]);
    }

    #[test]
    fn sorted_row_order_is_total_on_mixed_numeric_and_text_cells() {
        let tbl = parse_table("Key,Val\nr0,10\nr1,1a\nr2,2\nr3,\nr4,20\n", "m.csv").unwrap();
        let asc = sorted_row_order(&tbl, 1, SortDir::Ascending);
        let vals_asc: Vec<&str> = asc.iter().map(|&i| tbl.rows[i].cells[1].as_str()).collect();
        assert_eq!(vals_asc, ["2", "10", "20", "", "1a"]);

        let desc = sorted_row_order(&tbl, 1, SortDir::Descending);
        let vals_desc: Vec<&str> = desc.iter().map(|&i| tbl.rows[i].cells[1].as_str()).collect();
        assert_eq!(vals_desc, ["1a", "", "20", "10", "2"]);
    }

    #[test]
    fn table_col_id_round_trips() {
        assert_eq!(table_col_id(0), "col:0");
        assert_eq!(table_col_id(12), "col:12");
        assert_eq!(parse_table_col_id("col:0"), Some(0));
        assert_eq!(parse_table_col_id("col:12"), Some(12));
        assert_eq!(parse_table_col_id("Cost"), None);
    }
}
