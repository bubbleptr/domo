import { cleanup, computed, Image, Scroll, signal, Text, View, windowSize, type JSX } from "nsh";
import { DataTable, Dialog, Input, TextView, type DataTableSort, type TextViewRef } from "nsh/base";
import type { Artifact } from "../../../daemon/src/protocol.ts";
import { Button } from "../components";
import { fieldFocus, fieldText, input, isDefault, metrics, mono, theme, tone } from "../design/theme";
import { inputLook } from "../design/gallery/look/field";
import type { Model } from "../model";
import { kindOf, parseTable, revisions, sortedRows, type Note, type TableData } from "./data";

const row = { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" } as const;
const label = () => ({ fontSize: 12, lineHeight: 17, color: theme().textMuted });
const body = () => ({ fontSize: 14, lineHeight: 21, color: theme().textBase, fontFamily: theme().fontFamily });

export function SnapshotImage(props: { model: Model; item: Artifact; thumbnail?: boolean }) {
  const url = signal("");
  const controller = new AbortController();
  let objectUrl = "";
  props.model.review.load(props.item, controller.signal).then(blob => {
    if (controller.signal.aborted) return;
    objectUrl = URL.createObjectURL(blob);
    url.set(objectUrl);
  }).catch(() => url.set("failed"));
  cleanup(() => {
    controller.abort();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  });
  return <If when={url() && url() !== "failed"} else={
    <Text style={label()}>{url() ? "Image unavailable" : "Loading image…"}</Text>
  }>
    <Image src={url()} accessibilityLabel={props.item.label}
      style={props.thumbnail ? { objectFit: "contain", height: 90, width: 140, maxWidth: "100%", borderRadius: isDefault() ? metrics().control : 5 } : { objectFit: "contain", flex: 1, width: "100%" }} />
  </If>;
}

function Sheet(props: { model: Model; table: TableData }) {
  const { review } = props.model;
  const sort = signal<DataTableSort | null>(null);
  const columns = [{ key: "row", width: 66, title: "#", fixed: true, selectable: false },
    ...props.table.columns.map((title, i) => ({ key: String(i), title, sortable: true, width: 134, grow: 1 }))];
  const order = computed(() => sortedRows(props.table, Number(sort()?.key ?? -1), sort()?.direction !== "descending"));
  const data = computed(() => order().map(i => [String(i + 1), ...props.table.rows[i]]));
  return (
    <DataTable testID="artifact-table" accessibilityLabel="Select rows for feedback" style={{ flex: 1 }}
      columns={columns} data={data()} rowHeader={false} rowHeight={33} resizableColumns stripe
      sort={sort()} onSortChange={e => sort.set(e.sort)}
      styles={{ header: { backgroundColor: theme().layer02 }, headerCell: { paddingHorizontal: 8, color: theme().textBase },
        rowOdd: { backgroundColor: theme().layer01 }, cell: { paddingHorizontal: 6 }, rowHover: { backgroundColor: theme().layer02 } }}
      renderCell={cell => cell.key === "row" ?
        <Button id={"row:" + order()[cell.row]} label={String(order()[cell.row] + 1)}
          variant={review.draft().rows.has(order()[cell.row]) ? "primary" : "neutral"}
          onPress={() => review.toggle(order()[cell.row])} /> :
        <Text style={{ numberOfLines: 1, ...label(), color: theme().textBase }}>{cell.text}</Text>}
      onRowPress={event => { if (event.column !== 0) review.toggle(order()[event.row]); }}
      onRowActivate={e => review.toggle(order()[e.row])} />
  );
}

function Document(props: { model: Model; text: string; busy: boolean }) {
  const { draft } = props.model.review;
  const doc = TextView.parse(props.text);
  const plain = TextView.plainText(doc);
  let ref: TextViewRef | undefined;
  const selected = signal<{ quote: string; start?: number } | null>(null);
  const editor = () => draft().editing;
  const setEditor = (editing?: { note: Note; index: number }) => draft.update(d => ({ ...d, editing }));
  const valid = () => {
    const n = editor()?.note;
    return n && n.body.trim() && n.quote.trim() && (n.start != null || plain.includes(n.quote.trim()));
  };
  const notes = computed(() => draft().notes);
  const ranges = computed(() => notes().flatMap((n, index) => {
    const start = n.start != null && plain.startsWith(n.quote, n.start) ? n.start : plain.indexOf(n.quote);
    return start < 0 ? [] : [{ start, end: start + n.quote.length, index }];
  }).sort((a, b) => a.start - b.start));
  const edit = (note: Note, index: number) => {
    const range = ranges().find(r => r.index === index);
    if (range) ref?.revealRange(range);
    setEditor({ note, index });
    selected.set(null);
  };
  const save = () => {
    const e = editor();
    if (!e || !valid() || props.busy || (e.index < 0 && notes().length >= 50)) return;
    const next = notes().slice();
    next[e.index < 0 ? next.length : e.index] = { ...e.note, quote: e.note.quote.trim(), body: e.note.body.trim() };
    draft.update(d => ({ ...d, notes: next, editing: undefined }));
  };
  return <>
    <Scroll style={{ flex: 1, minHeight: 0 }} contentStyle={{ padding: 16 }}>
      <TextView ref={r => ref = r} testID="artifact-document" document={doc} selectable links="report"
        searchMatches={ranges().map(({ start, end }) => ({ start, end }))}
        styles={{ root: body(), paragraph: body(), code: { fontFamily: mono }, link: { color: theme().textAccent } }}
        renderImage={image => <Text style={label()}>{image.alt || "Image"}</Text>}
        onSelectionChange={event => {
          if (event.dragging || !event.text.trim() || editor()) return;
          const quote = event.text.trim();
          const start = event.start != null ? event.start + event.text.indexOf(quote) : undefined;
          selected.set({ quote, start });
        }} />
    </Scroll>
    <If when={notes().length > 0}>
      <Scroll style={{ maxHeight: 122 }} contentStyle={{ gap: 6, padding: 10 }}>
        <Each of={notes()}>{(note, index) =>
          <View style={row}>
            <Text style={{ numberOfLines: 2, ...label(), flex: 1 }}>{'“' + note().quote + '”  ' + note().body}</Text>
            <Button id={"note-edit:" + index()} label="Edit" disabled={props.busy} onPress={() => edit(note(), index())} />
            <Button id={"note-remove:" + index()} label="Remove" disabled={props.busy || !!editor()} onPress={() =>
              draft.update(d => ({ ...d, notes: d.notes.filter((_, i) => i !== index()) }))} />
          </View>
        }</Each>
      </Scroll>
    </If>
    <If when={editor()} else={
      <View style={{ ...row, paddingHorizontal: 12, paddingVertical: 6 }}>
        <Text style={{ ...label(), flex: 1, numberOfLines: 2 }}>
          {selected()?.quote || "Select text to add a comment."}
        </Text>
        <Button id="note-add" label="Comment" disabled={props.busy || notes().length >= 50}
          onPress={() => edit({ ...(selected() ?? { quote: "" }), body: "" }, -1)} />
      </View>
    }>{e => (
      <View style={{ paddingHorizontal: 12, gap: 6 }}>
        <Input testID="note-quote" accessibilityLabel="Quoted passage" placeholder="Quote text from this document"
          class={isDefault() ? input.class : undefined} style={isDefault() ? fieldText() : { ...label(), height: 30, backgroundColor: theme().layer01, paddingHorizontal: 6 }}
          focusStyle={isDefault() ? fieldFocus() : undefined}
          value={e().note.quote} onChange={({ value }) => setEditor({ ...e(), note: { ...e().note, quote: value, start: undefined } })} />
        <If when={e().note.quote.trim() && e().note.start == null && !plain.includes(e().note.quote.trim())}>
          <Text style={{ ...label(), color: tone("attention").fg }}>Quote not found in this version.</Text>
        </If>
        <View style={row}>
          <Input testID="note-body" accessibilityLabel="Comment on selected text" autoFocus value={e().note.body}
            class={isDefault() ? input.class : undefined} style={{ ...(isDefault() ? fieldText() : { ...body(), height: 32, backgroundColor: theme().layer01, paddingHorizontal: 6 }), flex: 1 }}
            focusStyle={isDefault() ? fieldFocus() : undefined}
            onChange={({ value }) => setEditor({ ...e(), note: { ...e().note, body: value } })} onSubmit={save} />
          <Button label="Cancel" onPress={() => setEditor()} />
          <Button id="note-save" label="Save" variant="primary" onPress={save} disabled={!valid() || props.busy} />
        </View>
      </View>
    )}</If>
  </>;
}

type ReviewProps = { model: Model; filePreview?: (item: Artifact) => JSX.Element };

function Stage(props: ReviewProps & { item: Artifact }) {
  const { model, item } = props;
  const { review } = model;
  const kind = kindOf(item);
  const table = signal<TableData | null>(null);
  const document = signal<string | null>(null);
  const message = signal("Loading…");
  const busy = () => model.busy(model.chat().key("review:" + item.path));
  const changes = () => review.draft();
  const controller = new AbortController();
  cleanup(() => controller.abort());
  async function load() {
    try {
      const blob = await review.load(item, controller.signal);
      const raw = await blob.text();
      if (controller.signal.aborted) return;
      if (kind === "table") table.set(parseTable(raw, item.path));
      else document.set(raw);
    } catch {
      if (!controller.signal.aborted) message.set("Cannot preview this snapshot. Check its format and the 2 MB preview limit.");
    }
  }
  if (kind === "document" || kind === "table") void load();
  if (kind === "file") message.set(item.path);
  const versions = computed(() => revisions(model.state(), item));
  return <View testID="artifact-stage" style={{ flex: 1, backgroundColor: theme().bgBase }}>
    <View style={{ ...row, padding: 12, backgroundColor: theme().layer01 }}>
      <Text style={{ numberOfLines: 2, ...body(), fontWeight: "600", flex: 1 }}>{item.label}</Text>
      <If when={review.external}>
        <Button id="stage-open" label="Open" onPress={() => review.external?.(item)} />
      </If>
      <Button id="stage-close" label="Close preview" icon="Close" variant="ghost" onPress={() => review.open(null)} />
    </View>
    <If when={versions().length > 1}>
      <Scroll horizontal style={{ maxHeight: 40 }} contentStyle={{ ...row, flexWrap: "nowrap", paddingHorizontal: 12 }}>
        <Each of={versions()} key={v => v.path}>{version =>
          <Button label={"v" + (version().rev ?? 1)} id={"revision:" + version().rev}
            variant={item.path === version().path ? "primary" : "neutral"} onPress={() => review.open(version())} />
        }</Each>
      </Scroll>
    </If>
    <If when={kind === "image"}><SnapshotImage model={model} item={item} /></If>
    <If when={document() !== null}><Document model={model} busy={busy()} text={document() ?? ""} /></If>
    <If when={table()}>{data => <Sheet model={model} table={data()} />}</If>
    <If when={kind !== "image" && !table() && document() === null}>
      {kind === "file" && props.filePreview ? props.filePreview(item) :
        <Text style={{ ...label(), flex: 1, padding: 16, userSelect: "text" }}>{message()}</Text>}
    </If>
    <View style={{ padding: 12, gap: 8 }}>
      <If when={table()}>
        <Text style={label()}>{changes().rows.size + (changes().rows.size === 1 ? " row" : " rows") + " selected · " + table()!.rows.length + " total"}</Text>
      </If>
      <If when={model.chat().failure()}><Text style={{ ...label(), color: tone("danger").fg }}>{model.chat().failure()}</Text></If>
      <If when={!model.reviewSupported()}><Text style={label()}>请升级 domod 后再发送项目反馈。</Text></If>
      <Input testID="artifact-feedback" multiline accessibilityLabel="Artifact feedback" placeholder="Feedback for domo"
        value={changes().text} onChange={e => review.draft.update(d => ({ ...d, text: e.value }))} disabled={busy()}
        focusStyle={isDefault() ? fieldFocus() : undefined}
        class={isDefault() ? inputLook({ multiline: true }).class : undefined}
        style={isDefault() ? { ...inputLook({ multiline: true }).style, height: 54 } : { ...body(), padding: 8, borderRadius: 8, backgroundColor: theme().layer01, height: 54 }} />
      <View style={row}>
        <Text style={{ ...label(), flex: 1 }}>{changes().notes.length ? changes().notes.length + " of 50 comments" : ""}</Text>
        <Button id="artifact-send" label={busy() ? "Sending…" : "Send feedback"} variant="primary"
          disabled={!model.online() || !model.reviewSupported() || busy() || !!changes().editing || (!changes().text.trim() && !changes().notes.length)}
          onPress={() => review.send(table() ?? undefined)} />
      </View>
    </View>
  </View>;
}

export function ReviewPane(props: ReviewProps) {
  const { review } = props.model;
  const content = () => <Each of={review.active() ? [review.active()!] : []} key={a => a.path}>
    {a => <Stage item={a()} model={props.model} filePreview={props.filePreview} />}
  </Each>;
  return <If when={!!review.active()}>
    <If when={windowSize().width >= 860} else={
      <Dialog accessibilityLabel="Artifact preview" onOpenChange={e => { if (!e.open) review.open(null); }}
        style={{ width: windowSize().width - 24, height: windowSize().height - 36, overflow: "hidden", borderRadius: metrics().card }}>
        {content()}
      </Dialog>
    }>
      <View style={{ width: Math.min(760, windowSize().width * 0.45), marginVertical: 8, marginRight: 8,
        borderRadius: metrics().card, overflow: "hidden", borderWidth: 1, borderColor: theme().borderBase }}>
        {content()}
      </View>
    </If>
  </If>;
}
