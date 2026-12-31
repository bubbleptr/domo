import { Clipboard, signal, Text, View } from "nsh";
import { Button as Press, Input } from "nsh/base";
import { buttonLabel, buttonLook, iconButtonLook, roundButtonLook, type ButtonKind, type ButtonLookOptions } from "./design/gallery/look/button";
import { sectionSurface } from "./design/gallery/look/surface";
import type { Artifact, DecisionCard as Card, DecisionTone, FeedItem } from "../../daemon/src/protocol.ts";
import { fieldFocus, fieldText, focusRing, gel, input, isDefault, metrics, mono, preset, space, theme, tone } from "./design/theme";
import { Icon, type IconName } from "./design/icons";
import { SnapshotImage } from "./review/Stage";
import type { ReviewSource } from "./review/controller";
import { kindOf } from "./review/data";
import type { Model } from "./model";

const row = { flexDirection: "row", alignItems: "center", gap: 8 } as const;

export function Button(props: {
  label: string; onPress: () => void; id?: string; variant?: "primary" | "neutral" | "danger" | "ghost";
  disabled?: boolean; icon?: IconName; compact?: boolean;
}) {
  const kind = (): ButtonKind => props.variant && props.variant !== "neutral" ? props.variant : "secondary";
  const disabled = () => props.disabled;
  const options: ButtonLookOptions = { size: () => props.compact ? "small" : "regular", disabled, style: { flexShrink: 0 } };
  const primary = () => props.variant === "primary";
  const danger = () => props.variant === "danger";
  const ghost = () => props.variant === "ghost";
  const ink = () => primary() ? theme().accentFg : danger() ? tone("danger").fg : theme().textBase;
  const look = props.icon ? (ghost() ? iconButtonLook({ disabled }) : roundButtonLook(primary() ? "primary" : "secondary", { size: 32, disabled }))
    : buttonLook(kind, options);
  return (
    <Press testID={props.id} accessibilityLabel={props.label} onPress={props.onPress} disabled={props.disabled}
      style={isDefault() ? look.style : [{
        alignItems: "center", justifyContent: "center", flexShrink: 0,
        height: props.icon ? 32 : 26, width: props.icon ? 32 : undefined,
        paddingHorizontal: props.icon ? 0 : 10,
        borderRadius: props.icon ? 16 : preset() === "aqua" ? 13 : metrics().control,
        backgroundColor: primary() ? theme().accentBg : danger() ? tone("danger").bg : ghost() ? undefined : theme().layer02,
        borderWidth: primary() || ghost() ? 0 : metrics().stroke, borderColor: theme().borderBase,
      }, ghost() || danger() ? undefined : gel(primary() ? "primary" : "secondary")]}
      hoverStyle={isDefault() ? look.hoverStyle : { opacity: 0.82 }} activeStyle={isDefault() ? look.activeStyle : { opacity: 0.62 }}
      disabledStyle={isDefault() ? look.disabledStyle : { opacity: 0.45 }} focusVisibleStyle={isDefault() ? look.focusVisibleStyle : focusRing()}>
      <If when={props.icon} else={<Text style={isDefault() ? buttonLabel(kind, options) : { fontWeight: "600", fontSize: 12, color: ink() }}>{props.label}</Text>}>
        {icon => <Icon name={icon()} color={ink()} size={isDefault() && ghost() ? 16 : 18} />}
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
      class={isDefault() ? input.class : undefined} style={{ ...fieldText(), flex: 1, minWidth: 0, ...(!isDefault() && { height: 30 }) }}
      disabledStyle={isDefault() ? { opacity: 0.5 } : undefined} focusStyle={fieldFocus()} />
  );
}

export function Artifacts(props: { model: Model; items: Artifact[]; scope: string; source: ReviewSource }) {
  const copied = signal<string | null>(null);
  return (
    <View style={{ gap: 4 }}>
      <Each of={props.items}>
        {(item, i) => (
          <View style={{ gap: 4, minWidth: 0 }}>
          <Press testID={"artifact:" + props.scope + ":" + i()} accessibilityLabel={"Review " + item().label}
            onPress={() => props.model.review.open(item(), props.source)} hoverStyle={{ opacity: 0.8 }}
            style={{ gap: 4, borderRadius: metrics().control, padding: isDefault() ? space.sm : 7, backgroundColor: theme().layer02 }}>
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

// Gallery Badge, with the same status semantics on decisions and tasks.
export function Badge(props: { label: string; kind: DecisionTone; decision?: boolean }) {
  const tint = () => tone(props.kind) ?? tone("muted");
  return <View role="status" accessibilityLabel={props.label}
    style={{ paddingHorizontal: 8, backgroundColor: tint().bg, maxWidth: "100%",
      ...(isDefault() ? { height: 20, borderRadius: 10, justifyContent: "center", transitionProperty: "colors", transitionDuration: 160 }
        : { borderRadius: 6, paddingVertical: 3 }) }}>
    <Text style={{ fontSize: metrics().caption, fontWeight: props.decision && !isDefault() ? "600" : "500", color: tint().fg, numberOfLines: 1 }}>{props.label}</Text>
  </View>;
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
      <View testID={"decision:" + id()} style={{ backgroundColor: theme().cardBg, borderWidth: metrics().stroke,
        borderColor: theme().borderBase, borderRadius: metrics().card, ...(isDefault() && sectionSurface()), overflow: "hidden" }}>
        <View style={{ padding: metrics().cardPad, gap: isDefault() ? space.sm : 7 }}>
          <View style={row}>
            <Text style={{ flex: 1, fontWeight: "600", color: theme().textBase, fontSize: 14 }}>{card().subject}</Text>
            <Badge decision label={card().tag} kind={card().tone} />
          </View>
          <Text style={{ color: theme().textMuted, fontSize: 12, fontFamily: mono }}>{card().subtitle || card().agent}</Text>
          <Text style={{ fontSize: 14, lineHeight: 20, color: theme().textBase, userSelect: "text",
            fontFamily: evidence()?.kind === "call" ? mono : theme().fontFamily }}>{evidenceText(card()) || props.item.body}</Text>
          <Each of={generic()?.rows ?? []}>{entry => (
            <Text style={{ color: theme().textMuted, fontSize: 12, fontFamily: entry().mono ? mono : theme().fontFamily }}>
              {entry().label + "  " + entry().value}
            </Text>
          )}</Each>
          <If when={generic()?.artifacts?.length}><Artifacts model={model} items={generic()?.artifacts ?? []} scope={id()}
            source={{ taskId: card().taskId, projectId: props.item.projectId }} /></If>
        </View>
        <View style={{ paddingHorizontal: metrics().cardPad, paddingVertical: isDefault() ? space.md : 10, gap: 8, backgroundColor: theme().cardFooterBg,
          borderTopWidth: metrics().stroke, borderColor: theme().borderBase }}>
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
