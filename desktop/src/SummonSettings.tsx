import { cleanup, Text, View } from "nsh";
import { ShortcutInput, Switch } from "nsh/base";
import { isDefault, theme, tone } from "./design/theme";
import { switchLook } from "./design/gallery/look/switch";
import type { Model } from "./model";

export function SummonSettings(props: { model: Model }) {
  const host = props.model.resident;
  const look = switchLook(() => host.summon().enabled);
  cleanup(() => host.recording.set(false));
  return (
    <If when={host.available}>
      <View testID="summon" style={{ gap: 8, marginBottom: 12 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <Text style={{ flex: 1, color: theme().textBase, fontWeight: "600", fontSize: 14 }}>Summon Domo</Text>
          <Switch testID="summon-switch" accessibilityLabel="Use a summon shortcut" disabled={host.busy()}
            checked={host.summon().enabled} onChange={e => { void host.change({ ...host.summon(), enabled: e.checked }); }}
            trackStyle={isDefault() ? look.trackStyle : undefined} thumbStyle={isDefault() ? look.thumbStyle : undefined}
            trackClass={isDefault() ? look.trackClass : "w-10 rounded-full bg-input p-0.5 checked:bg-primary"}
            thumbClass={isDefault() ? look.thumbClass : "size-4 rounded-full bg-background shadow-sm checked:translate-x-5"} />
        </View>
        <Text style={{ fontSize: 12, color: theme().textMuted }}>
          Show Chat from another app. Press again to hide Domo.
        </Text>
        <ShortcutInput testID="summon-shortcut" accessibilityLabel="Summon shortcut" placeholder="Record shortcut"
          value={host.summon().shortcut} disabled={!host.summon().enabled}
          class="h-8 self-start min-w-32 px-3 justify-center rounded-md border border-input text-foreground text-sm focus:border-ring disabled:opacity-50"
          onFocus={() => host.recording.set(true)} onBlur={() => host.recording.set(false)}
          onChange={e => { void host.change({ ...host.summon(), shortcut: e.value }); }} />
        <If when={host.problem()}>
          <Text role="alert" testID="summon-problem" style={{ fontSize: 12, color: tone("danger").fg }}>{host.problem()}</Text>
        </If>
      </View>
    </If>
  );
}
