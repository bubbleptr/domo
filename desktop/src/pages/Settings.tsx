import { effect, signal, Scroll, Storage, Text, View, windowSize } from "nsh";
import { Dialog } from "nsh/base";
import { Button } from "../components";
import { mono, preset, presets, setPreset, theme, tone } from "../design/theme";
import type { Model } from "../model";

// Read-only projection of SettingsView. No daemon runtime or key values enter the NSH bundle.
interface SettingsView {
  config: {
    workspacesDir?: string;
    models?: { domo?: { provider: string; modelId: string } };
    teammates?: { name: string; runtime: string; description?: string; pi?: { model?: string }; codex?: { model?: string } }[];
  };
  keys: Record<string, "saved" | "environment" | "missing">;
}

function configuration(model: Model) {
  const view = signal<SettingsView | null>(null);
  const message = signal("");
  async function load() {
    message.set("");
    try { view.set(await model.request<SettingsView>("GET", "/settings")); }
    catch { message.set("Could not load settings."); }
  }
  effect(() => { if (model.online()) void load(); });
  return { view, load, message };
}

function Detail(props: { label: string; value: string; detail?: string }) {
  return (
    <View style={{ gap: 6, padding: 14, borderWidth: 0.5, borderRadius: theme().radius,
      borderColor: theme().borderBase, backgroundColor: theme().layer01 }}>
      <Text style={{ fontSize: 13, color: theme().textBase, fontWeight: "600" }}>{props.label}</Text>
      <Text style={{ fontSize: 12, fontFamily: mono, color: theme().textMuted }}>{props.value}</Text>
      <If when={props.detail}><Text style={{ fontSize: 12, color: theme().textMuted }}>{props.detail}</Text></If>
    </View>
  );
}

function Status(props: { model: Model; config: ReturnType<typeof configuration> }) {
  return (
    <If when={!props.config.view()}>
      <Text style={{ fontSize: 13, color: theme().textMuted }}>
        {props.config.message() || (props.model.online() ? "Loading settings…" : "Waiting for domod…")}
      </Text>
      <If when={props.config.message()}>
        <Button label="Retry" onPress={props.config.load} />
      </If>
    </If>
  );
}

export function Agents(props: { model: Model }) {
  const { model } = props;
  const config = configuration(model);
  return (
    <View style={{ flex: 1 }}>
      <Text role="header" style={{ lineHeight: 48, fontSize: 14, fontWeight: "600", color: theme().textBase, textAlign: "center" }}>Agents</Text>
      <Scroll style={{ flex: 1 }} contentStyle={{ alignItems: "center", padding: 20 }}>
        <View style={{ maxWidth: 720, width: "100%", gap: 12 }}>
          <Status model={model} config={config} />
          <If when={config.view()}>{data => (
            <>
              <Detail label="Domo" value={modelName(data())} />
              <Text style={{ color: theme().textBase, fontSize: 14, fontWeight: "600", marginTop: 12 }}>Teammates</Text>
              <Each of={data().config.teammates ?? []}>{mate => (
                <Detail label={mate().name} value={[mate().runtime, mate().pi?.model ?? mate().codex?.model].filter(Boolean).join(" · ")}
                  detail={mate().description} />
              )}</Each>
            </>
          )}</If>
        </View>
      </Scroll>
    </View>
  );
}

function modelName(settings: SettingsView) {
  const domo = settings.config.models?.domo;
  return domo?.provider && domo.modelId ? domo.provider + "/" + domo.modelId : "Not configured";
}

export function Settings(props: { model: Model }) {
  const { model } = props;
  const config = configuration(model);
  const tabs = ["General", "Computer", "Vault"] as const;
  const current = signal<typeof tabs[number]>("General");
  const choose = (id: string) => {
    setPreset(id);
    void Storage.setItem("theme", id).catch(() => model.error.set("Cannot save appearance."));
  };
  return (
    <Dialog testID="settings-dialog" animation="fade" accessibilityLabel="Settings" onOpenChange={e => model.settings.set(e.open)}
      backdropStyle={{ backgroundColor: theme().textBase, opacity: 0.25 }}
      style={{ width: Math.min(760, windowSize().width - 40), height: Math.min(600, windowSize().height - 44),
        borderRadius: theme().radius, borderWidth: 1, borderColor: theme().borderBase, backgroundColor: theme().bgBase }}>
      <View style={{ paddingHorizontal: 16, height: 48, flexDirection: "row", alignItems: "center",
        borderBottomWidth: 0.5, borderColor: theme().borderBase }}>
        <Text style={{ flex: 1, color: theme().textBase, fontSize: 15, fontWeight: "600" }}>Settings</Text>
        <Button id="settings-close" label="Close" icon="Close" variant="ghost" onPress={() => model.settings.set(false)} />
      </View>
      <View style={{ flex: 1, flexDirection: "row" }}>
        <View style={{ width: windowSize().width < 650 ? 104 : 160, padding: 12, gap: 6 }}>
          <Each of={tabs}>{tab => (
            <Button id={"settings-cat:" + tab().toLowerCase()} label={tab()} onPress={() => current.set(tab())}
              variant={current() === tab() ? "neutral" : "ghost"} />
          )}</Each>
        </View>
        <Scroll style={{ flex: 1 }} contentStyle={{ padding: 20, gap: 12 }}>
          <If when={current() === "General"} else={<Status model={model} config={config} />}>
            <Text style={{ color: theme().textBase, fontWeight: "600", fontSize: 14 }}>Theme</Text>
            <View role="radiogroup" testID="theme-picker" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              <Each of={presets}>{entry => (
                <Button label={entry().label} id={"theme:" + entry().id} onPress={() => choose(entry().id)}
                  variant={preset() === entry().id ? "primary" : "neutral"} />
              )}</Each>
            </View>
            <Text style={{ color: theme().textMuted, fontSize: 12 }}>
              {preset() === "aqua" ? "Always light" : preset() === "pixelGlow" ? "Always dark" : "Follows system appearance"}
            </Text>
            <Text style={{ color: theme().textBase, fontWeight: "600", fontSize: 14, marginTop: 12 }}>Send message</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              <Button id="send-key:enter" label="Return" onPress={() => model.setSendKey("enter")}
                variant={model.sendKey() === "enter" ? "primary" : "neutral"} />
              <Button id="send-key:commandEnter" label="⌘ Return" onPress={() => model.setSendKey("commandEnter")}
                variant={model.sendKey() === "commandEnter" ? "primary" : "neutral"} />
            </View>
            <Text style={{ color: theme().textMuted, fontSize: 12 }}>
              {model.sendKey() === "enter" ? "Shift + Return starts a new line." : "Return starts a new line."}
            </Text>
          </If>
          <If when={current() === "Computer"}>
            <Detail label="Connection" value={model.demo ? "Demo · local fixture" : model.connection()} />
            <If when={config.view()}>{data => <Detail label="Workspaces" value={data().config.workspacesDir ?? "Default"} />}</If>
          </If>
          <If when={current() === "Vault" ? config.view() : null}>{data => (
            <Each of={Object.entries(data().keys)}>{entry => (
              <Detail label={entry()[0]} value={entry()[1] === "saved" ? "Saved" : entry()[1] === "environment" ? "From environment" : "Missing"} />
            )}</Each>
          )}</If>
          <If when={model.state().setupRequired}>
            <Text style={{ fontSize: 13, color: tone("attention").fg }}>{model.state().setupRequired}</Text>
            <Text style={{ fontSize: 13, color: theme().textMuted }}>Finish setup in the Rune client, then reconnect.</Text>
          </If>
        </Scroll>
      </View>
    </Dialog>
  );
}
