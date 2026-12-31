import { effect, signal, Text, untracked, View, type JSX } from "nsh";
import { listboxProps, OptionRow, Picker } from "../design/gallery/look/listbox";
import { Input, Select } from "nsh/base";
import type { Configuration, Runtime } from "../configuration";
import { Button } from "../components";
import { cardSurface, fieldFocus, fieldFrame, fieldText, focusRing, input, isDefault, metrics, space, theme, tone } from "../design/theme";
import type { Model } from "../model";

export const row = { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" } as const;
export const title = () => ({ fontSize: 14, fontWeight: "600", color: theme().textBase } as const);
export const small = () => ({ fontSize: 12, lineHeight: 17, color: theme().textMuted });
export const thinking = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const efforts = ["low", "medium", "high", "xhigh", "max"];

export function Section(props: { id: string; label: string; children?: JSX.Element }) {
  return (
    <View testID={props.id} style={{ ...cardSurface(), gap: isDefault() ? space.md : 10, padding: metrics().cardPad }}>
      <Text role="header" style={title()}>{props.label}</Text>
      {props.children}
    </View>
  );
}

export function Setting(props: {
  id: string; label: string; value?: string; hint?: string; disabled?: boolean; masked?: boolean;
  onChange: (next: string) => void; onSubmit?: () => void;
}) {
  return (
    <View style={{ gap: 4 }}>
      <Text style={small()}>{props.label}</Text>
      <Input testID={props.id} accessibilityLabel={props.label} placeholder={props.hint} masked={props.masked}
        value={props.value ?? ""} onChange={event => props.onChange(event.value)} onSubmit={props.onSubmit}
        autoComplete="off" autoCapitalize="none" autoCorrect={false} disabled={props.disabled}
        class={isDefault() ? input.class : undefined} style={fieldText()} disabledStyle={isDefault() ? input.disabledStyle : undefined} focusStyle={fieldFocus()} />
    </View>
  );
}

export function Choice(props: {
  id: string; label: string; items: string[]; value?: string; fallback?: string; disabled?: boolean;
  onChange: (next: string) => void;
}) {
  const open = signal(false);
  const popup = listboxProps();
  const entries = () => {
    const items = props.items.map(value => ({ value, title: value }));
    if (props.value && !props.items.includes(props.value)) items.unshift({ value: props.value, title: props.value });
    if (props.fallback) items.unshift({ value: "", title: props.fallback });
    return items;
  };
  return (
    <View style={{ gap: 4, minWidth: 130, flex: 1 }}>
      <Text style={small()}>{props.label}</Text>
      <Select testID={props.id} accessibilityLabel={props.label} disabled={props.disabled}
        onOpenChange={e => open.set(e.open)} offset={isDefault() ? popup.offset : undefined} margin={isDefault() ? popup.margin : undefined}
        popupStyle={isDefault() ? popup.popupStyle : undefined} popupStartingStyle={isDefault() ? popup.popupStartingStyle : undefined}
        backdropStyle={isDefault() ? popup.backdropStyle : undefined} itemClass={isDefault() ? popup.itemClass : undefined}
        renderItem={isDefault() ? item => <OptionRow item={item} /> : undefined}
        focusVisibleStyle={isDefault() ? focusRing() : undefined}
        items={entries()} value={props.value || (props.fallback ? "" : null)}
        searchable={entries().length > 8} searchTestID={"search:" + props.id}
        searchAccessibilityLabel={"Search " + props.label} searchPlaceholder="Search…" cover={false}
        onChange={event => props.onChange(event.value ?? "")}
        trigger={
          <If when={isDefault()} else={<View style={{ ...fieldFrame(), flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Text style={{ numberOfLines: 1, color: theme().textBase, fontSize: metrics().fieldFont, flex: 1 }}>{props.value || props.fallback || "Choose…"}</Text>
            <Text style={small()}>⌄</Text>
          </View>}>
            <Picker title={props.value || props.fallback || "Choose…"} placeholder={!props.value} open={open()} disabled={props.disabled} />
          </If>
        } />
    </View>
  );
}

export function RuntimeInfo(props: { config: Configuration; runtime: Runtime }) {
  const { config } = props;
  const status = () => config.statuses()[props.runtime];
  effect(() => { void config.check(props.runtime); });
  const label = () => {
    const result = status();
    if (!result) return "Checking…";
    switch (result.status) {
      case "ready": return ["Ready", result.plan, result.defaultModel].filter(Boolean).join(" · ");
      case "not_found": return "CLI not found";
      case "not_logged_in": return "Sign in to Codex or save a key in Vault.";
      default: return "Connection failed";
    }
  };
  return (
    <View testID={props.runtime + "-status"} style={row}>
      <Text style={{ ...small(), flex: 1, color: status()?.status === "ready" ? tone("pass").fg : theme().textMuted }}>{label()}</Text>
      <Button label="Check again" id={"check:" + props.runtime} disabled={!status()} onPress={() => config.check(props.runtime, true)} />
    </View>
  );
}

// Refresh on re-entry while preserving edits across navigation and focus changes.
export function loadSettings(model: Model) {
  effect(() => { if (model.online()) untracked(() => { void model.configuration.load(); }); });
}

export function SaveActions(props: { model: Model; scope: "agents" | "settings" }) {
  const { model, scope } = props;
  const c = model.configuration;
  return <If when={c.dirty()}>
    <Button id={scope + "-discard"} label="Revert" disabled={c.busy()} onPress={() => c.load(true)} />
    <Button id={scope + "-save"} label={c.busy() ? "Saving…" : "Save"} disabled={c.busy() || !model.online()}
      variant="primary" onPress={c.save} />
  </If>;
}

export function Feedback(props: { model: Model }) {
  const { model } = props;
  const c = model.configuration;
  return (
    <>
      <If when={!c.draft() && !c.error()}>
        <Text style={small()}>{model.online() ? "Loading settings…" : "Waiting for domod…"}</Text>
      </If>
      <If when={c.error()}>
        <View role="alert" testID="settings-banner" style={row}>
          <Text style={{ ...small(), flex: 1, color: tone("danger").fg }}>{c.error()}</Text>
          <If when={!c.dirty()}><Button label="Reload" id="settings-retry" disabled={!model.online() || c.busy()} onPress={() => c.load(true)} /></If>
        </View>
      </If>
      <If when={c.restartRequired()} else={
        <If when={c.notice()}><Text role="status" style={{ ...small(), color: tone("pass").fg }}>{c.notice()}</Text></If>
      }>
        <Text role="status" testID="restart-required" style={{ ...small(), color: tone("attention").fg }}>
          Saved. Restart domod when tasks are idle to apply all changes.
        </Text>
        <If when={model.restart && !model.settings()}>
          <Button id="apply-restart" label="Restart domod" onPress={() => model.restart?.()} disabled={model.serviceBusy() || c.busy()} />
        </If>
      </If>
    </>
  );
}
