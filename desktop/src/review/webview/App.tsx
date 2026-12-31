import { cleanup, computed, effect, mount, setColorScheme, signal, Text, View, WebView, type WebViewRef } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "../../components";
import { presets, setPreset, space, theme } from "../../design/theme";
import { fixtureTransport } from "../../fixture";
import { createModel, type Model } from "../../model";
import { Chat } from "../../pages/Chat";
import { ReviewPane } from "../Stage";

// Only this entry imports the page. No paths, draft text or server data enter it.
const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-review'; base-uri 'none'; form-action 'none'">
<style>
* {box-sizing:border-box} body {margin:0;padding:20px;font:14px system-ui;background:var(--bg);color:var(--ink)}
h2 {font-size:21px;letter-spacing:-.6px;margin:4px 0 18px} small {color:var(--muted);font-weight:600;letter-spacing:1px}
button {display:block;width:100%;text-align:left;font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px;margin-bottom:12px;cursor:pointer}
button:hover,button:focus-visible {border-color:var(--ink)} button[aria-pressed=true] {outline:2px solid var(--ink);outline-offset:-2px}
b {display:flex;justify-content:space-between;margin-bottom:12px} b:after {content:'○'} [aria-pressed=true] b:after {content:'●'}
section {display:flex;gap:8px} span {flex:1;padding:10px;border-radius:8px;background:var(--bg);font-size:13px}
time {display:block;font-variant-numeric:tabular-nums;color:var(--muted);margin-bottom:3px}
#list {flex-direction:column;gap:4px} #list span {display:flex;align-items:center;gap:14px;padding:7px 10px} #list time {margin:0}
</style>
<small id="revision"></small><h2>How should today look?</h2>
<button id="A" aria-pressed="false"><b>A · Timeline</b><section id="list"></section></button>
<button id="B" aria-pressed="false"><b>B · Cards</b><section id="cards"></section></button>
<script nonce="review">
for (const button of document.querySelectorAll('button')) button.onclick = () => window.nsh.postMessage(button.id);
window.addEventListener('message', event => {
  const {colors, rev, choice, rows} = JSON.parse(event.data);
  for (const [key,value] of Object.entries(colors)) document.documentElement.style.setProperty('--'+key,value);
  document.querySelector('#revision').textContent = 'DAILY PLANNER  /  V' + rev;
  for (const button of document.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.id === choice));
    const section = button.querySelector('section');
    if (!section.children.length) for (const [time, name] of rows) {
      const slot = document.createElement('span');
      const label = document.createElement('time');
      label.textContent = time;
      slot.append(label, name);
      section.append(slot);
    }
  }
});
window.nsh.postMessage('ready');
</script></html>`;

function Preview(props: { model: Model; rev: number }) {
  const { review } = props.model;
  const rows = (props.rev === 1 ? ["Outline", "Design", "Review"] : ["Research", "Prototype", "Test"])
    .map((name, i) => [["09:00", "11:30", "15:00"][i], name]);
  const status = signal("Start interactive preview");
  const running = signal(false);
  function Session() {
    let web: WebViewRef;
    let disposed = false;
    const available = signal(false);
    const ready = signal(false);
    const fail = () => {
      if (disposed) return;
      status.set("Preview unavailable · Retry");
      running.set(false);
    };
    const timer = setTimeout(fail, 15000);
    cleanup(() => { disposed = true; clearTimeout(timer); });
    WebView.available().then(ok => { if (!disposed && ok) available.set(true); else fail(); }, fail);
    function receive(data: string) {
      if (disposed || review.active()?.rev !== props.rev) return;
      if (data === "ready") {
        clearTimeout(timer);
        ready.set(true);
      } else if (ready() && (data === "A" || data === "B")) {
        review.draft.update(d => ({ ...d, text: `Choice ${data}\n` + d.text.replace(/^Choice [AB]\n/, "") }));
      }
    }
    const choice = computed(() => /^Choice ([AB])\n/.exec(review.draft().text)?.[1]);
    effect(() => {
      if (!ready()) return;
      const t = theme();
      web.postMessage(JSON.stringify({ rev: props.rev, rows, choice: choice(), colors: {
        bg: t.bgBase, ink: t.textBase, muted: t.textMuted, card: t.cardBg, line: t.borderBase,
      } }));
    });
    return <View style={{ flex: 1 }}>
      <If when={available()}>
        <WebView testID="planner" accessibilityLabel="Compare planner layouts" ref={node => web = node}
          html={page} incognito style={{ flex: 1 }} onMessage={e => receive(e.data)} onError={fail} />
      </If>
      <If when={!ready()}>
        <View style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0,
          backgroundColor: theme().bgBase, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ color: theme().textMuted }}>Loading preview…</Text>
        </View>
      </If>
    </View>;
  }
  cleanup(() => { if (!review.active()) props.model.resident.revealChat(); });
  return <If when={running()} else={
    <View style={{ flex: 1, justifyContent: "center", padding: space.xl, gap: space.md }}>
      <Text style={{ fontSize: 21, fontWeight: "600", color: theme().textBase }}>Daily planner · v{props.rev}</Text>
      <View style={{ padding: space.lg, gap: space.md, borderRadius: theme().radius, backgroundColor: theme().layer02 }}>
        <Each of={rows}>{slot => <View style={{ flexDirection: "row", gap: space.lg }}>
          <Text style={{ color: theme().textMuted }}>{slot()[0]}</Text>
          <Text style={{ color: theme().textBase }}>{slot()[1]}</Text>
        </View>}</Each>
      </View>
      <Text style={{ color: theme().textMuted }}>Compare a timeline with side-by-side cards.</Text>
      <Button id="try-preview" variant="primary" label={status()} onPress={() => running.set(true)} />
    </View>
  }><Session /></If>;
}

mount(() => {
  const artifacts = [1, 2].map(rev => ({ id: "art:planner", path: `planner-v${rev}.html`, label: `Daily planner v${rev}`, rev }));
  const model = createModel(fixtureTransport({ tasks: [], typing: "", feed: [{
    seq: 1, kind: "domo", at: 0, origin: null, resolved: false, data: null, artifacts,
    body: "Compare two layouts for your daily planner. Pick one to add it to your feedback. This demo stays on this device.",
  }] }), true);
  void model.connect();
  cleanup(model.dispose);
  return <Window id="main" title="Domo Review Lab" defaultSize={{ width: 1060, height: 760 }}>
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: theme().bgDeep }}>
      <View style={{ flex: 1, backgroundColor: theme().bgBase }}>
        <View style={{ flexDirection: "row", padding: space.md, gap: space.sm, flexWrap: "wrap" }}>
          <Each of={presets}>{p => <Button id={p().id} label={p().label} onPress={() => setPreset(p().id)} />}</Each>
          <Button id="dark" label="Default dark" onPress={() => { setPreset(null); setColorScheme("dark"); }} />
        </View>
        <Chat model={model} />
      </View>
      <ReviewPane model={model} filePreview={item => <Preview model={model} rev={item.rev!} />} />
    </View>
  </Window>;
});
