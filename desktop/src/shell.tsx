import { cleanup, keymap, mount, signal, Storage, Text, View, windowSize } from "nsh";
import { Button as Press } from "nsh/base";
import { Window } from "nsh/desktop";
import { Button } from "./components";
import { SidebarBackdrop } from "./design/effects";
import { Icon } from "./design/icons";
import { setPreset, theme, tone } from "./design/theme";
import { createModel, type Model, pages } from "./model";
import { ReviewPane } from "./review/Stage";
import { Chat } from "./pages/Chat";
import { Inbox, Schedules, Tasks } from "./pages/Work";
import { inboxEntries } from "./pages/workItems";
import { Agents, Settings } from "./pages/Settings";
import type { Transport } from "./transport";

function Sidebar(props: { model: Model }) {
  const { model } = props;
  const collapsed = signal(false);
  const compact = () => collapsed() || windowSize().width < 730 || (!!model.review.active() && windowSize().width < 1100);
  const count = (name: string) => {
    if (name === "Tasks") return model.state().tasks.filter(t => !["completed", "closed", "dead"].includes(t.status)).length;
    if (name === "Inbox") return inboxEntries(model.state(), model.dismissed).length;
    return 0;
  };
  return (
    <View style={{ width: compact() ? 52 : 192, padding: 8, gap: 3 }}>
      <SidebarBackdrop />
      <View style={{ height: 38, alignItems: "flex-end" }}>
        <Button label="Toggle sidebar" id="sidebar-toggle" icon="Sidebar" variant="ghost"
          onPress={() => collapsed.update(v => !v)} />
      </View>
      <Each of={[...pages, "Settings"] as const}>{name => {
        const selected = () => name() === model.page();
        const open = () => {
          const next = name();
          if (next === "Settings") model.settings.set(true);
          else model.show(next);
        };
        const color = () => selected() ? theme().textBase : theme().textMuted;
        return (
          <Press testID={"nav:" + name().toLowerCase()} accessibilityLabel={name()} selected={selected()} onPress={open}
            style={{ flexDirection: "row", height: 34, gap: 9, paddingHorizontal: 9, alignItems: "center",
              marginTop: name() === "Settings" ? "auto" : 0, borderRadius: 7,
              backgroundColor: selected() ? theme().layer02 : undefined }}
            hoverStyle={{ backgroundColor: theme().borderMuted }} activeStyle={{ backgroundColor: theme().borderBase }}
            focusVisibleStyle={{ outlineColor: theme().borderFocus, outlineWidth: 1 }}>
            <Icon name={name()} color={color()} />
            <If when={!compact()}>
              <Text style={{ flex: 1, fontSize: 13, fontWeight: selected() ? "600" : "500", color: color() }}>{name()}</Text>
              <If when={count(name()) > 0}><Text style={{ fontSize: 11, color: theme().textMuted }}>{count(name())}</Text></If>
            </If>
          </Press>
        );
      }}</Each>
    </View>
  );
}

function Shell(props: { model: Model }) {
  const { model } = props;
  keymap.bind("mod+,", () => model.settings.set(true));
  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: theme().bgDeep }}>
      <Sidebar model={model} />
      <View testID="main-pane" style={{ flex: 1, marginVertical: 8, marginRight: 8, minWidth: 0, overflow: "hidden",
        backgroundColor: theme().bgBase, borderRadius: theme().radius, borderCurve: "continuous",
        borderWidth: 1, borderColor: theme().borderBase }}>
        <If when={!!model.error()}>
          <View role="alert" style={{ backgroundColor: tone("danger").bg, flexDirection: "row", alignItems: "center", padding: 8 }}>
            <Text style={{ flex: 1, color: tone("danger").fg, fontSize: 13 }}>{model.error()}</Text>
            <Button label="Dismiss" id="error-close" variant="ghost" onPress={() => model.error.set("")} />
          </View>
        </If>
        <If when={model.page() === "Chat"}><Chat model={model} /></If>
        <If when={model.page() === "Inbox"}><Inbox model={model} /></If>
        <If when={model.page() === "Tasks"}><Tasks model={model} /></If>
        <If when={model.page() === "Schedules"}><Schedules model={model} /></If>
        <If when={model.page() === "Agents"}><Agents model={model} /></If>
      </View>
      <ReviewPane model={model} />
      <If when={model.settings()}><Settings model={model} /></If>
    </View>
  );
}

export function start(transport: Transport, demo: boolean) {
  mount(() => {
    const model = createModel(transport, demo);
    setPreset(null);
    void Storage.getItem("theme").then(setPreset).catch(() => model.error.set("Cannot load appearance."));
    void model.connect();
    cleanup(model.dispose);
    return (
      <Window id="main" title={demo ? "Domo · Demo" : "Domo"} defaultSize={{ width: 1060, height: 760 }}
        onFocusChange={e => model.setFocused(e.focused)}>
        <Shell model={model} />
      </Window>
    );
  });
}
