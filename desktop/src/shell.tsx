import { cleanup, keymap, mount, platform, Text, View } from "nsh";
import { Button as Press, ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { Window } from "nsh/desktop";
import { Button } from "./components";
import { SidebarBackdrop } from "./design/effects";
import { Icon } from "./design/icons";
import { focusRing, isDefault, metrics, setPreset, space, theme, tone } from "./design/theme";
import { alpha, colors } from "./design/gallery/theme";
import { createModel, type Model, pages } from "./model";
import { ReviewPane } from "./review/Stage";
import { Projects } from "./Projects";
import { Chat } from "./pages/Chat";
import { Inbox, Schedules, Tasks } from "./pages/Work";
import { inboxEntries } from "./pages/workItems";
import { Agents, Settings } from "./pages/Settings";
import type { DesktopServices } from "./resident";
import type { Transport } from "./transport";

function Sidebar(props: { model: Model }) {
  const { model } = props;
  const { compact, narrow, toggleSidebar } = model.resident;
  const count = (name: string) => {
    if (name === "Tasks") return model.visibleTasks().filter(t => ["queued", "active", "awaiting_user", "in_review"].includes(t.status)).length;
    if (name === "Schedules") return model.state().schedules.length;
    if (name === "Inbox") return inboxEntries(model.state(), model.dismissed).length;
    return 0;
  };
  return (
    <View testID="sidebar" style={{ flex: 1, padding: space.sm, gap: isDefault() ? space.xs : 3 }}>
      <SidebarBackdrop />
      <View style={{ height: 38, alignItems: "flex-end" }} desktop={{ windowDrag: true }}>
        <If when={!narrow()}>
          <Button label={compact() ? "Show sidebar" : "Hide sidebar"} id="sidebar-toggle" icon="Sidebar" variant="ghost"
            onPress={toggleSidebar} />
        </If>
      </View>
      <If when={model.state().projects !== undefined}><Projects model={model} /></If>
      <Each of={[...pages, "Settings"] as const}>{name => {
        const selected = () => name() === model.page();
        const open = () => {
          const next = name();
          if (next === "Settings") model.settings.set(true);
          else model.show(next);
        };
        const color = () => selected() ? theme().textBase : theme().textMuted;
        return (
          <Press class="group" testID={"nav:" + name().toLowerCase()} accessibilityLabel={name()} selected={selected()} onPress={open}
            style={{ flexDirection: "row", height: isDefault() ? 28 : 34, gap: 9, paddingHorizontal: 9, alignItems: "center",
              marginTop: name() === "Settings" ? "auto" : 0, borderRadius: metrics().nav }}
            focusVisibleStyle={isDefault() ? focusRing() : { outlineColor: theme().borderFocus, outlineWidth: 1 }}>
            {/* Keep the native fill constant: clearing a rounded button's background can leave its old layer visible on macOS. */}
            <View testID="nav-fill" accessibilityElementsHidden
              class={selected() ? "opacity-100" : "opacity-0 group-hover:opacity-40 group-active:opacity-70"}
              style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, pointerEvents: "none",
                borderRadius: metrics().nav, backgroundColor: alpha(theme().textBase, theme().dark ? 0.16 : 0.12) }} />
            <Icon name={name()} color={color()} />
            <If when={!compact()}>
              <Text style={{ flex: 1, fontSize: 13, fontWeight: isDefault() ? (selected() ? "500" : "400") : (selected() ? "600" : "500"),
                color: isDefault() && !selected() ? alpha(colors.text, 0.78) : color() }}>{name()}</Text>
              <If when={count(name()) > 0}><Text style={{ fontSize: metrics().caption, color: theme().textMuted }}>{count(name())}</Text></If>
            </If>
          </Press>
        );
      }}</Each>
    </View>
  );
}

function Shell(props: { model: Model }) {
  const { model } = props;
  const host = model.resident;
  keymap.bind("mod+,", () => model.settings.set(true));
  keymap.bind("mod+shift+b", host.toggleSidebar);
  if (platform.os === "macos") keymap.bind("ctrl+cmd+s", host.toggleSidebar);
  keymap.bind("mod+1", host.revealChat);
  return (
    <View style={{ flex: 1, backgroundColor: theme().bgDeep }}>
      <If when={host.stayOpen && host.compact()}>
        <View desktop={{ windowDrag: true }} style={{ height: 44 }} />
      </If>
      <ResizablePanelGroup style={{ flex: 1, minHeight: 0 }} testID="panes" disabled={host.compact()} handleAccessibilityLabel="Resize sidebar"
        handleClass="group-hover:bg-ring group-focus-visible:bg-ring group-active:bg-primary">
        <ResizablePanel fixed size={host.compact() ? 52 : host.sidebar().width}
          minSize={host.compact() ? 52 : 160} maxSize={host.compact() ? 52 : 320}
          onResize={e => host.resize(e.size)}>
          <Sidebar model={model} />
        </ResizablePanel>
        <ResizablePanel minSize={200}>
          <View style={{ flex: 1, flexDirection: "row" }}>
            <View testID="main-pane" style={{ flex: 1, marginVertical: 8, marginRight: 8, minWidth: 0, overflow: "hidden",
              backgroundColor: theme().bgBase, borderRadius: metrics().card, borderCurve: "continuous",
              borderWidth: 1, borderColor: theme().borderBase,
              ...(isDefault() && { marginVertical: 0, marginRight: 0, borderRadius: 0, borderWidth: 0, borderLeftWidth: 1, borderColor: colors.sidebarBorder }) }}>
              <If when={!!model.error() || !!model.chat().failure()}>
                <View role="alert" style={{ backgroundColor: tone("danger").bg, flexDirection: "row", alignItems: "center", padding: 8 }}>
                  <Text style={{ flex: 1, color: tone("danger").fg, fontSize: 13 }}>{model.error() || model.chat().failure()}</Text>
                  <Button label="Dismiss" id="error-close" variant="ghost" onPress={() => (model.error() ? model.error : model.chat().failure).set("")} />
                </View>
              </If>
              <If when={model.page() === "Chat"}>
                <Each of={[model.chat()]} key={scope => scope.id ?? "all"}>{() =>
                  <If when={model.chatSupported()} else={
                    <View testID="project-upgrade" style={{ padding: space.xl, gap: space.md, alignItems: "center" }}>
                      <Text style={{ color: theme().textBase }}>当前服务不支持独立项目对话，请升级 domod 或切回「全部」。</Text>
                      <Button id="global-chat" label="返回全局聊天" onPress={() => model.selectProject("all")} />
                    </View>
                  }><Chat model={model} /></If>
                }</Each>
              </If>
              <If when={model.page() === "Inbox"}><Inbox model={model} /></If>
              <If when={model.page() === "Tasks"}><Tasks model={model} /></If>
              <If when={model.page() === "Schedules"}><Schedules model={model} /></If>
              <If when={model.page() === "Agents"}><Agents model={model} /></If>
            </View>
            <Each of={[model.chat()]} key={scope => scope.id ?? "all"}>{() => <ReviewPane model={model} />}</Each>
          </View>
        </ResizablePanel>
      </ResizablePanelGroup>
      <If when={model.settings()}><Settings model={model} /></If>
    </View>
  );
}

export function start(transport: Transport, demo: boolean, services?: DesktopServices) {
  mount(() => {
    const model = createModel(transport, demo, services);
    setPreset(null);
    void model.preferences.then(values => setPreset(values.theme));
    void model.connect();
    cleanup(model.dispose);
    return (
      <Window id="main" title={demo ? "Domo · Demo" : "Domo"} defaultSize={{ width: 1060, height: 760 }}
        titleBar={model.resident.stayOpen ? { style: "hidden", height: 50 } : undefined}
        ref={model.resident.attach} restoreBounds={!demo} minSize={demo ? null : { width: 640, height: 480 }}
        closeOnPress={!model.resident.stayOpen} onClosePress={() => { if (model.resident.stayOpen) model.resident.hide(); }}>
        <Shell model={model} />
      </Window>
    );
  });
}
