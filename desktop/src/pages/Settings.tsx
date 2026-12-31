import { SummonSettings } from "../SummonSettings";
import { computed, reduceMotion, Scroll, signal, Storage, Text, View, windowSize } from "nsh";
import { Dialog } from "nsh/base";
import { Button } from "../components";
import { variableName, type Configuration } from "../configuration";
import { isDefault, metrics, preset, presets, setPreset, space, theme } from "../design/theme";
import { backdrop, dialogCard, dialogTitle } from "../design/gallery/look/overlay";
import type { Model } from "../model";
import { Choice, efforts, Feedback, loadSettings, row, RuntimeInfo, SaveActions, Section, Setting, small, thinking } from "./SettingsControls";
export { Agents } from "./Agents";

function Computer(props: { model: Model }) {
  const { model } = props;
  const c = model.configuration;
  const pi = () => c.draft()?.pi;
  const codex = () => c.draft()?.codex;
  const mcp = () => !!c.draft()?.experimental?.mcp;
  return (
    <>
      <Section id="domod" label="Connection">
        <Text testID="domod-status" style={small()}>{model.demo ? "Demo · local fixture" : model.connection()}</Text>
        <If when={model.openLog || model.restart}>
          <View style={row}>
            <If when={model.openLog}>
              <Button id="domod-log" label="Open log" onPress={() => model.openLog?.()} disabled={model.serviceBusy()} />
            </If>
            <If when={model.restart}>
              <Button id="domod-restart" label="Restart domod" onPress={() => model.restart?.()}
                disabled={model.serviceBusy() || c.busy()} />
            </If>
          </View>
          <If when={model.serviceMessage()}><Text role="status" style={small()}>{model.serviceMessage()}</Text></If>
        </If>
      </Section>
      <If when={c.draft()}>
        <Section id="workspaces" label="Workspaces">
          <Setting id="workspacesDir" label="Folder" hint="Absolute path" value={c.draft()?.workspacesDir}
            onChange={workspacesDir => c.edit({ workspacesDir })} />
          <Text style={small()}>Moving to another folder requires a restart. Finish open tasks first.</Text>
        </Section>
        <Section id="experimental" label="Experimental">
          <Text style={small()}>Allow local MCP clients to inspect, dispatch and follow up on tasks.</Text>
          <Button id="mcp-switch" label={mcp() ? "Disable MCP" : "Enable MCP"} onPress={() => c.edit({ experimental: { mcp: !mcp() } })} />
        </Section>
        <Section id="pi-connection" label="Pi">
          <RuntimeInfo config={c} runtime="pi" />
          <Setting id="pi.bin" label="CLI path" value={pi()?.bin} hint="Use PATH" onChange={bin => c.edit({ pi: { ...pi(), bin } })} />
          <View style={row}>
            <Choice id="pi.model" label="Model" value={pi()?.model} items={c.statuses().pi?.models ?? []} fallback="Default"
              onChange={value => c.edit({ pi: { ...pi(), model: value || undefined } })} />
            <Choice id="pi.thinking" label="Thinking" value={pi()?.thinking} items={thinking} fallback="Default"
              onChange={value => c.edit({ pi: { ...pi(), thinking: value || undefined } })} />
          </View>
        </Section>
        <Section id="codex-connection" label="Codex">
          <RuntimeInfo config={c} runtime="codex" />
          <Setting id="codex.bin" label="CLI path" value={codex()?.bin} hint="Use PATH" onChange={bin => c.edit({ codex: { ...codex(), bin } })} />
          <View style={row}>
            <Choice id="codex.model" label="Model" value={codex()?.model} items={c.statuses().codex?.models ?? []} fallback="Default"
              onChange={value => c.edit({ codex: { ...codex(), model: value || undefined } })} />
            <Choice id="codex.effort" label="Reasoning effort" value={codex()?.effort || "high"} items={efforts}
              onChange={effort => c.edit({ codex: { ...codex(), effort } })} />
          </View>
          <View style={row}>
            <Text style={{ ...small(), flex: 1 }}>Authentication</Text>
            <Button id="codex-auth" label={codex()?.auth === "apiKey" ? "Use ChatGPT" : "Use API key"} onPress={() => c.edit({
              codex: { ...codex(), auth: codex()?.auth === "apiKey" ? "chatgpt" : "apiKey" },
            })} />
          </View>
          <If when={codex()?.auth === "apiKey"}>
            <Setting id="codex.apiKeyEnv" label="Key variable" value={codex()?.apiKeyEnv} hint="OPENAI_API_KEY"
              onChange={value => c.edit({ codex: { ...codex(), apiKeyEnv: value || undefined } })} />
            <Button id="codex-open-vault" label="Open Vault" onPress={() => c.tab.set("Vault")} />
          </If>
        </Section>
      </If>
    </>
  );
}

function VaultKey(props: { config: Configuration; name: string; online: boolean }) {
  const { config: c, name } = props;
  const value = signal("");
  const removing = signal(false);
  const saved = () => c.keys()[name] === "saved";
  const save = () => {
    const secret = value().trim();
    if (!secret || c.busy() || !props.online) return;
    value.set("");
    void c.saveKey(name, secret);
  };
  return (
    <Section id={"vault:" + name} label={name}>
      <Text testID={"vault-status:" + name} style={small()}>
        {saved() ? "Saved" : c.keys()[name] === "environment" ? "From environment" : "Missing"}
      </Text>
      <Setting id={"vault-value:" + name} label="New value" masked disabled={c.busy()} value={value()}
        onChange={text => { removing.set(false); value.set(text); }} onSubmit={save} />
      <View style={row}>
        <Button id={"vault-save:" + name} label={saved() ? "Replace" : "Save"} variant="primary"
          disabled={c.busy() || !props.online || !value().trim()} onPress={save} />
        <If when={saved()}>
          <Button id={"vault-remove:" + name} label={removing() ? "Confirm removal" : "Remove"} variant="danger" disabled={c.busy() || !props.online}
            onPress={() => {
              if (!removing()) return removing.set(true);
              value.set("");
              removing.set(false);
              void c.saveKey(name, "");
            }} />
          <If when={removing()}>
            <Button label="Cancel" id={"vault-cancel:" + name} onPress={() => removing.set(false)} />
          </If>
        </If>
      </View>
    </Section>
  );
}

function Vault(props: { config: Configuration; online: boolean }) {
  const c = props.config;
  const names = computed(() => {
    const all = new Set(Object.keys(c.keys()));
    const draft = c.draft();
    for (const role of [draft?.models.domo, draft?.models.classifier]) {
      if (!role) continue;
      const name = role.apiKeyEnv || c.baseline()?.providers.find(item => item.id === role.provider)?.keyEnv;
      if (name && variableName.test(name)) all.add(name);
    }
    if (draft?.codex?.auth === "apiKey") {
      const name = draft.codex.apiKeyEnv || "OPENAI_API_KEY";
      if (variableName.test(name)) all.add(name);
    }
    return [...all].sort();
  });
  return <>
    <Text style={small()}>Keys save separately. Only the source of a key is shown.</Text>
    <If when={!names().length}><Text style={small()}>Choose a provider on Agents to add its key.</Text></If>
    <Each of={names()} key={name => name}>{name => <VaultKey config={c} name={name()} online={props.online} />}</Each>
  </>;
}

export function Settings(props: { model: Model }) {
  const { model } = props;
  const config = model.configuration;
  loadSettings(model);
  const tabs = ["General", "Computer", "Vault"] as const;
  const current = config.tab;
  const close = () => { model.settings.set(false); current.set("General"); };
  const choose = (id: string) => {
    setPreset(id);
    void Storage.setItem("theme", id).catch(() => model.error.set("Cannot save appearance."));
  };
  return (
    <Dialog testID="settings-dialog" animation={reduceMotion() ? "none" : "fade"} accessibilityLabel="Settings" onOpenChange={e => { if (!e.open) close(); }}
      backdropStyle={isDefault() ? backdrop() : { backgroundColor: theme().textBase, opacity: 0.25 }}
      style={{ margin: "auto", width: Math.min(760, windowSize().width - 40), height: Math.min(600, windowSize().height - 44),
        borderRadius: metrics().card, borderWidth: 1, borderColor: theme().borderBase, backgroundColor: theme().bgBase,
        ...(isDefault() && { ...dialogCard(), padding: 0, gap: 0 }) }}>
      <View style={{ paddingHorizontal: 16, gap: 8, height: 48, flexDirection: "row", alignItems: "center",
        borderBottomWidth: 0.5, borderColor: theme().borderBase }}>
        <Text style={{ flex: 1, color: theme().textBase, fontSize: 15, fontWeight: "600", ...(isDefault() && dialogTitle()) }}>Settings</Text>
        <SaveActions model={model} scope="settings" />
        <Button id="settings-close" label="Close" icon="Close" variant="ghost" onPress={close} />
      </View>
      <View style={{ paddingHorizontal: 16 }}><Feedback model={model} /></View>
      <View style={{ flex: 1, flexDirection: "row" }}>
        <View style={{ width: windowSize().width < 650 ? (isDefault() ? 120 : 104) : 160, padding: space.md, gap: isDefault() ? space.sm : 6 }}>
          <Each of={tabs}>{tab => (
            <Button id={"settings-cat:" + tab().toLowerCase()} label={tab()} onPress={() => current.set(tab())}
              variant={current() === tab() ? "neutral" : "ghost"} />
          )}</Each>
        </View>
        <Scroll style={{ flex: 1 }} contentStyle={{ padding: isDefault() ? space.lg : space.xl, gap: space.md }}>
          <If when={current() === "General"}>
            <SummonSettings model={model} />
            <Text style={{ color: theme().textBase, fontWeight: "600", fontSize: 14 }}>Theme</Text>
            <View role="radiogroup" testID="theme-picker" style={{ flexDirection: "row", flexWrap: "wrap", gap: isDefault() ? space.sm : 6 }}>
              <Each of={presets}>{entry => (
                <Button label={entry().label} id={"theme:" + entry().id} onPress={() => choose(entry().id)}
                  variant={preset() === entry().id ? "primary" : "neutral"} />
              )}</Each>
            </View>
            <Text style={{ color: theme().textMuted, fontSize: 12 }}>
              {preset() === "aqua" ? "Always light" : preset() === "pixelGlow" ? "Always dark" : "Follows system appearance"}
            </Text>
            <Text style={{ color: theme().textBase, fontWeight: "600", fontSize: 14, marginTop: 12 }}>Send message</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: isDefault() ? space.sm : 6 }}>
              <Button id="send-key:enter" label="Return" onPress={() => model.setSendKey("enter")}
                variant={model.sendKey() === "enter" ? "primary" : "neutral"} />
              <Button id="send-key:commandEnter" label="⌘ Return" onPress={() => model.setSendKey("commandEnter")}
                variant={model.sendKey() === "commandEnter" ? "primary" : "neutral"} />
            </View>
            <Text style={{ color: theme().textMuted, fontSize: 12 }}>
              {model.sendKey() === "enter" ? "Shift + Return starts a new line." : "Return starts a new line."}
            </Text>
          </If>
          <If when={current() === "Computer"}><Computer model={model} /></If>
          <If when={current() === "Vault" && config.draft()}><Vault config={config} online={model.online()} /></If>
        </Scroll>
      </View>
    </Dialog>
  );
}
