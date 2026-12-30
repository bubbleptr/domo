import { Clipboard, signal, Text, View } from "nsh";
import { Button as Press, Input } from "nsh/base";
import type { Artifact, DecisionCard as Card, DecisionTone, FeedItem } from "../../daemon/src/protocol.ts";
import { gel, mono, preset, theme, tone } from "./design/theme";
import { Icon, type IconName } from "./design/icons";
import { SnapshotImage } from "./review/Stage";
import { kindOf } from "./review/data";
import type { Model } from "./model";

const row = { flexDirection: "row", alignItems: "center", gap: 8 } as const;

export function Button(props: {
  label: string; onPress: () => void; id?: string; variant?: "primary" | "neutral" | "danger" | "ghost";
  disabled?: boolean; icon?: IconName;
}) {
  const primary = () => props.variant === "primary";
  const danger = () => props.variant === "danger";
  const ghost = () => props.variant === "ghost";
  const ink = () => primary() ? theme().accentFg : danger() ? tone("danger").fg : theme().textBase;
  return (
    <Press testID={props.id} accessibilityLabel={props.label} onPress={props.onPress} disabled={props.disabled}
      style={[{
        alignItems: "center", justifyContent: "center", flexShrink: 0,
        height: props.icon ? 32 : 26, width: props.icon ? 32 : undefined, paddingHorizontal: props.icon ? 0 : 10,
        borderRadius: props.icon ? 16 : preset() === "aqua" ? 13 : 6,
        backgroundColor: primary() ? theme().accentBg : danger() ? tone("danger").bg : ghost() ? undefined : theme().layer02,
        borderWidth: primary() || ghost() ? 0 : 0.5, borderColor: theme().borderBase,
      }, ghost() || danger() ? undefined : gel(primary() ? "primary" : "secondary")]}
      hoverStyle={{ opacity: 0.82 }} activeStyle={{ opacity: 0.62 }} disabledStyle={{ opacity: 0.45 }}
      focusVisibleStyle={{ outlineColor: theme().borderFocus, outlineWidth: 2, outlineOffset: 2 }}>
      <If when={props.icon} else={<Text style={{ fontWeight: "600", fontSize: 12, color: ink() }}>{props.label}</Text>}>
        {icon => <Icon name={icon()} color={ink()} size={18} />}
      </If>
    </Press>
  );
}

export function Field(props: {
  id: string; label: string; value: string; placeholder?: string; disabled?: boolean;
  onChange: (value: string) => void; onSubmit?: () => void;
}) {
  return (
    <Input testID={props.id} accessibilityLabel={props.label} value={props.value} placeholder={props.placeholder}
      disabled={props.disabled} onChange={e => props.onChange(e.value)} onSubmit={props.onSubmit} submitBehavior="submit"
      style={{ flex: 1, minWidth: 0, height: 30, paddingHorizontal: 9, borderRadius: 6, borderWidth: 1,
        borderColor: theme().borderBase, backgroundColor: theme().bgBase, color: theme().textBase,
        fontSize: 13, placeholderColor: theme().textFaint }}
      focusStyle={{ borderColor: theme().borderFocus }} />
  );
}

export function Artifacts(props: { model: Model; items: Artifact[]; scope: string }) {
  const copied = signal<string | null>(null);
  return (
    <View style={{ gap: 4 }}>
      <Each of={props.items}>
        {(item, i) => (
          <View style={{ gap: 4, minWidth: 0 }}>
          <Press testID={"artifact:" + props.scope + ":" + i()} accessibilityLabel={"Review " + item().label}
            onPress={() => props.model.review.open(item())} hoverStyle={{ opacity: 0.8 }}
            style={{ gap: 4, borderRadius: 6, padding: 7, backgroundColor: theme().layer02 }}>
            <If when={kindOf(item()) === "image"}><SnapshotImage model={props.model} item={item()} thumbnail /></If>
            <Text style={{ color: theme().textBase, fontFamily: mono, fontSize: 12 }}>{item().label}</Text>
          </Press>
          <Press testID={"artifact-copy:" + props.scope + ":" + i()} accessibilityLabel={"Copy path for " + item().label}
            onPress={() => {
              void Clipboard.writeText(item().path).then(result => {
                if (result === "failed") return;
                copied.set(item().path);
                setTimeout(() => copied.set(null), 1500);
              }).catch(() => copied.set(null));
            }} style={{ ...row, alignSelf: "flex-start", padding: 3 }}
            hoverStyle={{ opacity: 0.8 }}>
            <Text style={{ color: theme().textMuted, fontSize: 11 }}>{copied() === item().path ? "Copied" : "Copy path"}</Text>
          </Press>
          </View>
        )}
      </Each>
    </View>
  );
}

function evidenceText(card: Card) {
  const evidence = card.evidence;
  if (evidence?.kind === "call") return evidence.tool + "\n" + JSON.stringify(evidence.args, null, 2);
  return evidence?.summary || "";
}

function safeTone(value: DecisionTone) {
  return tone(value) ?? tone("muted");
}

export function DecisionCard(props: { item: FeedItem; model: Model }) {
  const { model } = props;
  const card = () => props.item.data!;
  const id = () => card().id;
  const offers = () => card().offers;
  const busy = () => model.busy(id());
  const reply = () => model.reply(id());
  const writing = signal(false);
  const alternatives = () => !!(offers()?.approve || offers()?.deny);
  const submit = () => model.decide(props.item, "reply", reply());
  const evidence = () => card().evidence;
  const generic = () => {
    const data = evidence();
    return data?.kind === "generic" ? data : undefined;
  };
  return (
    <If when={props.item.data?.id && props.item.data?.offers && !props.item.resolved} else={
      <Text style={{ fontSize: 12, lineHeight: 18, color: theme().textMuted }}>{props.item.body}</Text>
    }>
      <View testID={"decision:" + id()} style={{ backgroundColor: theme().cardBg, borderWidth: 0.5,
        borderColor: theme().borderBase, borderRadius: theme().radius, overflow: "hidden" }}>
        <View style={{ padding: 14, gap: 7 }}>
          <View style={row}>
            <Text style={{ flex: 1, fontWeight: "600", color: theme().textBase, fontSize: 14 }}>{card().subject}</Text>
            <View style={{ borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3, backgroundColor: safeTone(card().tone).bg }}>
              <Text style={{ color: safeTone(card().tone).fg, fontSize: 11, fontWeight: "600" }}>{card().tag}</Text>
            </View>
          </View>
          <Text style={{ color: theme().textMuted, fontSize: 12, fontFamily: mono }}>{card().subtitle || card().agent}</Text>
          <Text style={{ fontSize: 14, lineHeight: 20, color: theme().textBase, userSelect: "text",
            fontFamily: evidence()?.kind === "call" ? mono : theme().fontFamily }}>{evidenceText(card()) || props.item.body}</Text>
          <Each of={generic()?.rows ?? []}>{entry => (
            <Text style={{ color: theme().textMuted, fontSize: 12, fontFamily: entry().mono ? mono : theme().fontFamily }}>
              {entry().label + "  " + entry().value}
            </Text>
          )}</Each>
          <If when={generic()?.artifacts?.length}><Artifacts model={model} items={generic()?.artifacts ?? []} scope={id()} /></If>
        </View>
        <View style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 8, backgroundColor: theme().cardFooterBg,
          borderTopWidth: 0.5, borderColor: theme().borderBase }}>
          <If when={offers()?.reply && (!alternatives() || writing())}>
            <View style={row}>
              <Field id={"reply-input:" + id()} label="Reply" disabled={busy()} value={reply()}
                placeholder={card().chatSettles ? "What should change? Or just tell domo." : "What should change?"}
                onChange={text => model.setReply(id(), text)} onSubmit={submit} />
              <If when={alternatives()}>
                <Button id={"cancel-reply:" + id()} label="Cancel" variant="ghost" disabled={busy()}
                  onPress={() => writing.set(false)} />
              </If>
              <Button id={"send-reply:" + id()} variant="primary" label={busy() ? "Working…" : offers().reply!.submitLabel || offers().reply!.label}
                onPress={submit} disabled={busy() || (!offers().reply?.optional && !reply().trim())} />
            </View>
          </If>
          <If when={alternatives() && !writing()}>
            <View style={{ ...row, justifyContent: "flex-end", flexWrap: "wrap" }}>
              <If when={offers().reply}>{offer =>
                <Button id={"reply:" + id()} label={offer().label} disabled={busy()} onPress={() => writing.set(true)} />
              }</If>
              <If when={offers().deny}>{offer =>
                <Button id={"deny:" + id()} label={offer().label} disabled={busy()} onPress={() => model.decide(props.item, "deny")} />
              }</If>
              <If when={offers().approve}>{offer =>
                <Button id={"approve:" + id()} label={offer().label} variant="primary" disabled={busy()}
                  onPress={() => model.decide(props.item, "approve")} />
              }</If>
            </View>
          </If>
        </View>
      </View>
    </If>
  );
}
