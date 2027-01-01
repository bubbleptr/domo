import { computed, Text, View, type ViewRef } from "nsh";
import { Select } from "nsh/base";
import { listboxProps, OptionRow } from "../design/gallery/look/listbox";
import type { FeedItem, TaskView } from "../../../daemon/src/protocol.ts";
import { Artifacts, Badge, Button } from "../components";
import { CardGlow } from "../design/effects";
import { cardSurface, focusRing, isDefault, metrics, mono, theme, tone } from "../design/theme";
import type { Model } from "../model";
import { ago, byline, lane, status, stopLabel } from "./workItems";

const row = { flexDirection: "row", alignItems: "center", gap: 8 } as const;
const actions = { ...row, flexWrap: "wrap", justifyContent: "flex-end" } as const;
const heading = () => ({ flex: 1, minWidth: 0, fontSize: metrics().fieldFont, fontWeight: "600", lineHeight: 18 } as const);
const meta = { fontSize: 11, lineHeight: 15, fontFamily: mono } as const;
const surface = () => ({
  ...cardSurface(), borderCurve: "continuous", overflow: "hidden", minWidth: 0,
} as const);

type CardProps = { model: Model; task: TaskView; now: number };

export function InboxTask(props: CardProps) {
  const { model } = props;
  const task = () => props.task;
  const id = () => task().id;
  const dead = () => task().status === "dead";
  return (
    <View testID={`inbox-${dead() ? "dead" : "review"}:${id()}`} style={{ ...surface(), backgroundColor: theme().cardBg }}>
      <If when={!dead()}><CardGlow tone="attention" /></If>
      <View style={{ padding: 16, gap: 8 }}>
        <View style={row}>
          <Text style={{ ...heading(), color: theme().textBase }}>{task().title}</Text>
          <Badge label={dead() ? "Failed" : "In review"} kind={dead() ? "danger" : "attention"} />
        </View>
        <Text style={{ ...meta, color: theme().textMuted }}>{byline(task(), props.now)}</Text>
        <Text style={{ fontSize: 13, lineHeight: 19, color: theme().textBase }}>
          {dead() ? "Failed three times in a row and stopped." : task().summary?.trim() || "Ready for your review."}
        </Text>
        <If when={dead() && task().pulse?.lastError}>
          <Text style={{ fontSize: 12, color: tone("danger").fg }}>Last run failed: {task().pulse?.lastError}</Text>
        </If>
        <If when={task().artifacts?.length}><Artifacts model={model} scope={id()} items={task().artifacts}
          source={{ taskId: id(), projectId: task().projectId }} /></If>
      </View>
      <View style={{ ...actions, backgroundColor: theme().cardFooterBg, borderTopWidth: metrics().stroke, borderColor: theme().borderBase,
        paddingHorizontal: 12, paddingVertical: 8 }}>
        <Button id={`inbox-task:${id()}`} label="Show in Tasks" variant="ghost" onPress={() => model.openTask(id())} />
        <View style={{ flex: 1 }} />
        <If when={dead()} else={<>
          <Button id={`inbox-reply:${id()}`} label="Reply" variant="neutral" onPress={() => model.replyTask(task())} />
          <Button id={`inbox-complete:${id()}`} label="Complete" variant="primary" disabled={model.busy(id())}
            onPress={() => model.complete(id())} />
        </>}>
          <Button id={`inbox-dismiss:${id()}`} label="Dismiss" variant="neutral" onPress={() => model.dismiss(id())} />
        </If>
      </View>
    </View>
  );
}

function TaskActions(props: { model: Model; task: TaskView; decision?: FeedItem; board: boolean }) {
  const { model } = props;
  const task = () => props.task;
  const offers = () => props.decision?.data?.offers;
  const binary = () => !!(offers()?.approve || offers()?.deny);
  const busy = () => model.busy(task().id) || (!!props.decision?.data && model.busy(props.decision.data.id));
  return (
    <View style={actions}>
      <If when={offers()?.deny}>{(deny) =>
        <Button compact={props.board} id={`task-deny:${task().id}`} label={deny().label} variant="neutral" disabled={busy()}
          onPress={() => model.decide(props.decision!, "deny")} />
      }</If>
      <If when={offers()?.reply}>{(reply) =>
        <Button compact={props.board} id={`task-reply:${task().id}`} label={binary() ? reply().label : "Answer in Chat"} variant="neutral"
          disabled={busy()} onPress={() => model.answerInChat(props.decision!)} />
      }</If>
      <If when={offers()?.approve}>{(approve) =>
        <Button compact={props.board} id={`task-approve:${task().id}`} label={approve().label} variant="primary" disabled={busy()}
          onPress={() => model.decide(props.decision!, "approve")} />
      }</If>
      <If when={!binary()}>
        <Button compact={props.board} id={`stop:${task().id}`} label={stopLabel(task())} variant="danger" disabled={busy()}
          onPress={() => model.discard(task().id)} />
        <If when={task().status === "in_review"}>
          <Button compact={props.board} id={`complete:${task().id}`} label="Complete" variant="primary" disabled={busy()} onPress={() => model.complete(task().id)} />
        </If>
        <If when={!props.decision && task().status === "active" && task().pulse?.stalled}>
          <Button compact={props.board} id={`continue:${task().id}`} label="Continue" variant="primary" disabled={busy()} onPress={() => model.resume(task().id)} />
        </If>
      </If>
    </View>
  );
}

function TaskProject(props: { model: Model; task: TaskView }) {
  const { model } = props;
  const projects = () => model.state().projects ?? [];
  const label = () => props.task.projectId ? projects().find(p => p.id === props.task.projectId)?.name ?? "未知项目" : "未归属";
  const constraints = () => {
    switch (props.task.constraintsStatus) {
      case "included": return "已带入约束";
      case "truncated": return "约束已截断";
      case "offline": return "未带入约束";
      default: return "";
    }
  };
  const items = computed(() => projects().filter(p => p.status === "active").map(p => ({ value: p.id, title: p.name })));
  const popup = listboxProps({ minWidth: 200 });
  const busy = () => model.busy("assign:" + props.task.workItemId);
  function assign(id?: string | null) {
    const { workItemId, projectId } = props.task;
    if (!id || !workItemId || projectId || !items().some(p => p.value === id)) return;
    return model.assign(workItemId, id);
  }
  return (
    <View style={row} testID={`task-project:${props.task.id}`}>
      <Text style={{ flex: 1, minWidth: 0, fontSize: 12, color: theme().textMuted, numberOfLines: 1 }}>{label()}</Text>
      <If when={!!constraints()}>
        <Text style={{ fontSize: 12, color: props.task.constraintsStatus === "included" ? tone("pass").fg : tone("attention").fg }}>{constraints()}</Text>
      </If>
      <If when={!props.task.projectId && props.task.workItemId && items().length}>
        <Select testID={`assign:${props.task.id}`} accessibilityLabel={`认领到项目：${props.task.title}`}
          disabled={!model.online() || busy()} value={null} items={items()} onChange={e => assign(e.value)}
          searchable={items().length > 8} searchTestID={`assign-search:${props.task.id}`} searchAccessibilityLabel="搜索项目" searchPlaceholder="搜索项目…"
          cover={false} offset={popup.offset} margin={popup.margin} popupStyle={isDefault() ? popup.popupStyle : { minWidth: 200 }}
          itemClass={isDefault() ? popup.itemClass : undefined} focusVisibleStyle={focusRing()}
          renderItem={isDefault() ? item => <OptionRow item={item} /> : undefined}
          trigger={<Text style={{ fontSize: 12, color: tone("active").fg, lineHeight: 24 }}>{busy() ? "认领中…" : "认领 ⌄"}</Text>} />
      </If>
    </View>
  );
}

export function TaskCard(props: CardProps & {
  board: boolean; expanded: boolean; toggle: () => void; decision?: FeedItem;
}) {
  const { model } = props;
  const task = () => props.task;
  const pulse = () => task().pulse;
  const open = () => lane(task()) !== "done";
  const badge = computed(() => status(task(), props.decision, props.now));
  const description = computed(() => {
    if (pulse()?.runStartedAt != null && pulse()?.doing) return pulse()?.doing + "…";
    const item = props.decision;
    const evidence = item?.data?.evidence;
    if (item) return item.body || (evidence?.kind === "generic" && evidence.summary) || item.data?.subject;
    if (task().summary?.trim()) return task().summary?.trim();
    if (pulse()?.lastError) return "Last run failed: " + pulse()?.lastError;
    return pulse()?.stalled ? "Paused without completing the task" : "";
  });
  const call = computed(() => {
    const evidence = props.decision?.data?.evidence;
    return evidence?.kind === "call" ? evidence : undefined;
  });
  const generic = computed(() => {
    const evidence = props.decision?.data?.evidence;
    return evidence?.kind === "generic" ? evidence : undefined;
  });
  let ref: ViewRef | undefined;
  let revealed = false;
  function reveal() {
    if (!revealed && model.revealTask() === task().id) {
      revealed = true;
      ref?.reveal({ animated: false });
    }
  }
  return (
    <View testID={`task:${task().id}`} sharedBounds={`task-card:${task().id}`} ref={(node) => (ref = node)}
      onLayout={reveal} style={{ ...surface(), padding: isDefault() && props.board ? 8 : 12, gap: 8 }}>
      <If when={open() && task().status !== "queued"}>
        <CardGlow tone={task().status === "active" ? "active" : "attention"} />
      </If>
      <View testID={`${props.board ? "expand" : "fold"}:${task().id}`} role="button" accessibilityLabel={task().title}
        accessibilityState={{ expanded: props.expanded }} onPress={props.toggle} hitSlop={4}
        style={row} hoverStyle={{ opacity: 0.75 }} focusVisibleStyle={isDefault() ? focusRing() : undefined}>
        <Text style={{ ...heading(), numberOfLines: props.expanded ? 0 : 1, color: theme().textBase }}>{task().title}</Text>
        <If when={!props.board}><Badge label={badge()[0]} kind={badge()[1]} /></If>
        <Text style={{ color: theme().textMuted, fontSize: 15 }}>{props.expanded ? "⌄" : "›"}</Text>
      </View>
      <If when={model.state().projects !== undefined}><TaskProject task={task()} model={model} /></If>
      <If when={!props.board || props.expanded}>
        <If when={byline(task(), props.board ? undefined : props.now)}>{(who) =>
          <Text style={{ ...meta, color: theme().textMuted, numberOfLines: 1 }}>{who()}</Text>
        }</If>
      </If>
      <If when={(props.board || props.expanded) && description()}>
        <Text style={{ fontSize: 12, lineHeight: 17, color: theme().textMuted, numberOfLines: props.expanded ? 0 : 2 }}>
          {description()}
        </Text>
      </If>
      <If when={props.expanded}>
        <If when={task().summary?.trim() && task().summary?.trim() !== description()}>
          <Text style={{ color: theme().textBase, fontSize: 12 }}>{task().summary}</Text>
        </If>
        <If when={pulse()}>{(p) =>
          <View testID={`pulse:${task().id}`} style={{ gap: 4 }}>
            <Text style={{ ...meta, color: theme().textMuted }}>
              {(p().runStartedAt != null ? "Started " + ago(props.now, p().runStartedAt!) + " · " : "") +
                p().runs + (p().runs === 1 ? " run" : " runs")}
            </Text>
            <If when={p().lastError && description() !== "Last run failed: " + p().lastError}>
              <Text style={{ fontSize: 12, color: tone("danger").fg }}>Last run failed: {p().lastError}</Text>
            </If>
          </View>
        }</If>
        <If when={task().artifacts?.length}><Artifacts model={model} items={task().artifacts} scope={task().id}
          source={{ taskId: task().id, projectId: task().projectId }} /></If>
        <If when={call()}>{(evidence) =>
          <Text style={{ ...meta, userSelect: "text", color: theme().textBase }}>
            {evidence().tool + "\n" + JSON.stringify(evidence().args, null, 2)}
          </Text>
        }</If>
        <If when={generic()}>{(evidence) => <>
          <If when={evidence().summary && !description()?.includes(evidence().summary!)}>
            <Text style={{ color: theme().textBase, fontSize: 12 }}>{evidence().summary}</Text>
          </If>
          <Each of={evidence().rows ?? []}>{entry =>
            <Text style={{ fontSize: 12, color: theme().textMuted, fontFamily: entry().mono ? mono : theme().fontFamily }}>
              {entry().label + "  " + entry().value}
            </Text>
          }</Each>
          <If when={evidence().artifacts?.length}>
            <Artifacts model={model} items={evidence().artifacts ?? []} scope={props.decision?.data?.id ?? task().id}
              source={{ taskId: task().id, projectId: task().projectId }} />
          </If>
        </>}</If>
      </If>
      <If when={props.board}>
        <View role="status" accessibilityLabel={badge()[0]} style={row}>
          <View style={{ borderRadius: 3, width: 6, height: 6, backgroundColor: tone(badge()[1]).fg }} />
          <Text style={{ flex: 1, minWidth: 0, fontSize: 11, color: theme().textBase }}>{badge()[0]}</Text>
          <If when={task().updatedAt && (!open() || task().status === "in_review")}>
            <Text style={{ fontSize: 11, color: theme().textMuted }}>{ago(props.now, task().updatedAt)}</Text>
          </If>
        </View>
      </If>
      <If when={props.expanded && open()}><TaskActions model={model} board={props.board} task={task()} decision={props.decision} /></If>
    </View>
  );
}
