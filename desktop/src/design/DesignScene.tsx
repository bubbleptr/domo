import { View, Text, colorScheme, mount, signal, token } from "nsh";
import { Input } from "nsh/base";
import { aquaSurfaces } from "./aqua";
import { Bubble, CardGlow, ChatBackdrop, ComposerSurface, PaperIllustration, SidebarBackdrop, ThinkingMatrix } from "./effects";
import { gel, preset, presets, setPreset, theme, tone } from "./theme";

const colors = [
  "bgBase", "layer01", "cardBg", "cardFooterBg", "textBase", "textMuted", "textFaint",
  "accentBg", "accentFg", "userBubble", "userBubbleInk",
] as const;
const tones = ["pass", "attention", "active", "danger", "muted"] as const;

// Exercise the same NSH color conversion, theme selector and shader mounts as
// the app. A real target can also render this scene for visual inspection.
function DesignScene() {
  const text = signal("");
  setPreset(null);
  const sample = { width: 12, height: 12 };
  return (
    <View testID="pane" style={{ flex: 1, padding: 24, gap: 12, backgroundColor: token("background") }}>
      <ChatBackdrop />
      <Text style={{ color: token("foreground") }}>{preset() + "-" + colorScheme()}</Text>
      <View style={{ flexDirection: "row", gap: 12 }}>
        <Each of={presets}>{it =>
          <View testID={it().id} role="button" accessibilityLabel={it().label}
            onPress={() => setPreset(it().id)}
            style={[{ padding: 8, backgroundColor: theme().accentBg }, gel("primary")]}>
            <Text style={{ color: theme().accentFg }}>{it().label}</Text>
          </View>
        }</Each>
        <Text testID="reset" onPress={() => setPreset("unknown")} style={{ color: theme().textBase }}>Reset</Text>
      </View>
      <View style={{ flexDirection: "row", gap: 2 }}>
        <Each of={colors}>{role =>
          <View testID={role()} style={{ ...sample, backgroundColor: theme()[role()] }} />
        }</Each>
        <Each of={tones}>{name => <>
          <View testID={name() + "-bg"} style={{ ...sample, backgroundColor: tone(name()).bg }} />
          <View testID={name() + "-fg"} style={{ ...sample, backgroundColor: tone(name()).fg }} />
        </>}</Each>
        <If when={preset() === "aqua"}>
          <Each of={Object.entries(aquaSurfaces)}>{band =>
            <View testID={band()[0]} style={{ ...sample, backgroundColor: band()[1] }} />
          }</Each>
        </If>
      </View>
      <View style={{ flexDirection: "row", gap: 24 }}>
        <View style={{ width: 160, backgroundColor: theme().bgDeep }}><SidebarBackdrop /></View>
        <View style={{ flex: 1, gap: 12 }}>
          <PaperIllustration scene="chat" />
          <Bubble testID="mine" mine style={{ alignSelf: "flex-end" }}>
            <Text style={{ color: theme().userBubbleInk }}>测试中文和行内代码</Text>
          </Bubble>
          <Bubble testID="theirs" mine={false} tail={false} style={{ alignSelf: "flex-start" }}>
            <Text style={{ color: theme().textBase }}>Ready</Text>
          </Bubble>
          <ThinkingMatrix />
          <View style={{ padding: 16, backgroundColor: theme().cardBg }}>
            <CardGlow tone="active" />
            <Text style={{ color: tone("active").fg }}>In progress</Text>
          </View>
          <ComposerSurface testID="box" text={text()} busy={false} style={{ padding: 12 }}>
            <Input testID="edit" multiline accessibilityLabel="Message domo" value={text()}
              onChange={e => text.set(e.value)} placeholder="Message domo"
              style={{ height: 28, color: theme().textBase, fontFamily: theme().fontFamily }} />
          </ComposerSurface>
        </View>
      </View>
    </View>
  );
}
mount(DesignScene);
