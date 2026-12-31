import { cleanup, computed, Scroll, signal, Text, View, type JSX } from "nsh";
import type { FeedItem, ScheduleView, TaskView } from "../../../daemon/src/protocol.ts";
import type { Model } from "../model";
import { Badge, Button, DecisionCard } from "../components";
import { Tab, Tabs } from "nsh/base";
import { segmentedLook } from "../design/gallery/look/tabs";
import { cardSurface, focusRing, isDefault, metrics, mono, space, theme } from "../design/theme";
import { InboxTask, TaskCard } from "./TaskCards";
import { ago, inboxEntries, lane, lanes, until } from "./workItems";

const PAGE_WIDTH = 720;
const BOARD_WIDTH = 1280;
const BOARD_MIN = 4 * 146 + 3 * space.md + 2 * space.xl;
const MAX_DONE = 10;
type PageProps = { model: Model };

function clock() {
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 30_000);
  cleanup(() => clearInterval(timer));
  return now;
}

function Header(props: { title: string; leading?: JSX.Element; children?: JSX.Element }) {
  return (
    <View desktop={{ windowDrag: true }} style={{ height: 48, alignItems: "center", justifyContent: "center" }}>
      <View style={{ position: "absolute", left: space.md }}>{props.leading}</View>
      <Text role="header" style={{ fontSize: metrics().heading, fontWeight: "600", color: theme().textBase }}>{props.title}</Text>
      <View style={{ position: "absolute", right: space.md }}>{props.children}</View>
    </View>
  );
}

function Empty(props: { scene: "inbox" | "tasks" | "schedules"; title: string; detail: string }) {
  return (
    <View testID={props.scene + "-empty"} style={{ alignItems: "center", paddingVertical: 56, gap: space.md }}>
      <Text style={{ color: theme().textBase, fontSize: 18, fontWeight: "600", fontFamily: theme().fontFamily }}>
        {props.title}
      </Text>
      <Text style={{ fontSize: 13, color: theme().textMuted, textAlign: "center" }}>{props.detail}</Text>
    </View>
  );
}

function ViewPicker(props: PageProps & { filter?: boolean }) {
  const look = segmentedLook();
  const id = props.filter ? "tasks-filter" : "tasks-view";
  const label = props.filter ? "任务范围" : "View";
  const views = props.filter ? ["全部", "未归属"] : ["Board", "List"];
  const selected = (index: number) => index === Number(props.filter ? props.model.unassigned() : props.model.tasksView() === "list");
  function choose(index: number) {
    if (props.filter) props.model.unassigned.set(index === 1);
    else props.model.setTasksView(index ? "list" : "board");
  }
  return (
    <If when={isDefault()} else={
    <View testID={id} role="radiogroup" accessibilityLabel={label}
      style={{ flexDirection: "row", backgroundColor: theme().layer01, borderWidth: metrics().stroke,
        borderColor: theme().borderBase, borderRadius: metrics().nav }}>
      <Each of={views}>{(option, index) => {
        const active = () => selected(index());
        return (
          <View testID={`${id}/segment${index()}`} role="radio" accessibilityLabel={option()}
            accessibilityState={{ checked: active() }} onPress={() => choose(index())}
            style={{ alignItems: "center", justifyContent: "center", width: 60, height: 28, borderRadius: metrics().control,
              backgroundColor: active() ? theme().bgBase : "transparent",
              borderWidth: 0.5, borderColor: active() ? theme().borderBase : "transparent" }}>
            <Text style={{ color: active() ? theme().textBase : theme().textMuted, fontWeight: "500", fontSize: 13 }}>{option()}</Text>
          </View>
        );
      }}</Each>
    </View>
    }>
      <Tabs testID={id} accessibilityLabel={label} class={look.class} style={look.style}
        indicatorClass={look.indicatorClass} indicatorStyle={look.indicatorStyle}>
        <Each of={views}>{(option, index) => {
          const active = () => selected(index());
          return <Tab testID={`${id}/segment${index()}`} accessibilityLabel={option()} selected={active()}
            onPress={() => choose(index())} {...look.segment({ selected: active })} focusVisibleStyle={focusRing()}>
            <Text {...look.label(active)}>{option()}</Text>
          </Tab>;
        }}</Each>
      </Tabs>
    </If>
  );
}

export function Tasks(props: PageProps) {
  const now = clock();
  const width = signal(0);
  const picker = () => width() >= BOARD_MIN && props.model.state().tasks.length > 0;
  const board = () => picker() && props.model.tasksView() === "board";
  const showAll = signal(false);
  const toggled = signal(new Set<string>());
  const unsorted = props.model.visibleTasks;
  const decisions = computed(() => props.model.state().openDecisions);
  const tasks = computed(() => [...unsorted()].sort((a, b) =>
    Number(lane(a) === "done") - Number(lane(b) === "done") || b.updatedAt - a.updatedAt));
  const questions = computed(() => {
    const map = new Map<string, FeedItem>();
    for (const item of decisions()) {
      if (item.data?.taskId && !item.resolved) map.set(item.data.taskId, item);
    }
    return map;
  });

  function Cards(group: { items: TaskView[]; board: boolean }) {
    return (
      <Each of={group.items} key={(t) => t.id}>{(task) => {
        // List and board remember folding independently, even as a task changes lanes.
        const key = (group.board ? "expand:" : "fold:") + task().id;
        const initial = () => !group.board || props.model.revealTask() === task().id;
        function toggle() {
          const next = new Set(toggled());
          if (next.has(key)) next.delete(key);
          else next.add(key);
          toggled.set(next);
        }
        return (
          <TaskCard model={props.model} now={now()} task={task()} board={group.board} expanded={initial() !== toggled().has(key)}
            decision={questions().get(task().id)} toggle={toggle} />
        );
      }}</Each>
    );
  }

  return (
    <View style={{ flex: 1, minWidth: 0 }} onLayout={({ bounds }) => width.set(bounds.size.width)}>
      <Header title="Tasks" leading={<If when={props.model.state().projects && !props.model.currentProject()}>
        <ViewPicker model={props.model} filter />
      </If>}><If when={picker()}><ViewPicker model={props.model} /></If></Header>
      <Scroll testID="tasks-scroll" style={{ flex: 1 }} contentStyle={{ alignItems: "center", padding: space.xl }}>
        <If when={board()} else={
          <If when={width() > 0}>
            <View testID="tasks" style={{ width: "100%", maxWidth: PAGE_WIDTH, gap: space.md }}>
              <If when={!tasks().length}>
                <Empty scene="tasks" title="The kitchen is quiet" detail={props.model.currentProject() ? "此项目暂无任务。"
                  : props.model.unassigned() ? "没有未归属的任务。" : "No tasks yet. Ask domo for something in Chat."} />
              </If>
              <Cards items={tasks()} board={false} />
            </View>
          </If>
        }>
          <View testID="tasks-board" style={{ width: "100%", maxWidth: BOARD_WIDTH, flexDirection: "row", alignItems: "flex-start", gap: space.md }}>
            <Each of={lanes}>{(column) => {
              const items = computed(() => tasks().filter((t) => lane(t) === column().id));
              const trimmed = () => column().id === "done" && !showAll() && items().length > MAX_DONE &&
                !items().slice(MAX_DONE).some((t) => t.id === props.model.revealTask());
              return (
                <View role="group" testID={`column:${column().id}`} accessibilityLabel={column().title}
                  style={{ flex: 1, minWidth: 0, padding: space.sm, gap: space.sm, backgroundColor: theme().bgDeep,
                    borderRadius: isDefault() && !items().length ? theme().radius : metrics().card + space.sm,
                    borderWidth: metrics().stroke, borderColor: theme().borderMuted }}>
                  <View style={{ flexDirection: "row", gap: space.xs, paddingLeft: space.xs, alignItems: "center" }}>
                    <Text style={{ flex: 1, minWidth: 0, fontSize: 11, fontWeight: "600", color: theme().textMuted,
                      textTransform: "uppercase", numberOfLines: 1 }}>{column().title}</Text>
                    <View style={{ minWidth: 20, height: 20, borderRadius: 10, alignItems: "center", justifyContent: "center",
                      paddingHorizontal: 6, backgroundColor: theme().layer01 }}>
                      <Text style={{ fontSize: 11, fontFamily: mono, color: theme().textMuted }}>{items().length}</Text>
                    </View>
                  </View>
                  <Cards items={trimmed() ? items().slice(0, MAX_DONE) : items()} board={true} />
                  <If when={trimmed()}>
                    <Button label={`Show all ${items().length}`} id="done-all" variant="ghost" onPress={() => showAll.set(true)} />
                  </If>
                </View>
              );
            }}</Each>
          </View>
        </If>
      </Scroll>
    </View>
  );
}

export function Inbox(props: PageProps) {
  const now = clock();
  const entries = computed(() => inboxEntries(props.model.state(), (id) => props.model.dismissed(id)));
  return (
    <View style={{ flex: 1 }}>
      <Header title="Inbox" />
      <Scroll testID="inbox-scroll" style={{ flex: 1 }} contentStyle={{ alignItems: "center", padding: space.xl }}>
        <View testID="inbox" style={{ width: "100%", maxWidth: PAGE_WIDTH, gap: space.md }}>
          <If when={!entries().length}>
            <Empty scene="inbox" title="All caught up" detail="Questions, reviews, and alerts will land here." />
          </If>
          <Each of={entries()} key={(e) => e.key}>{(entry) =>
            <If when={entry().item} else={<InboxTask task={entry().task!} now={now()} model={props.model} />}>{(item) =>
              <View testID={`inbox-decision:${item().data?.id}`} style={{ gap: space.xs }}>
                <DecisionCard item={item()} model={props.model} />
                <If when={props.model.state().feed.some(row => row.seq === item().seq)}>
                  <View style={{ alignSelf: "flex-end" }}>
                    <Button label="Show in Chat" variant="ghost" id={"inbox-chat:" + item().data?.id}
                      onPress={() => props.model.answerInChat(item())} />
                  </View>
                </If>
              </View>
            }</If>
          }</Each>
        </View>
      </Scroll>
    </View>
  );
}

function ScheduleCard(props: PageProps & { schedule: ScheduleView; now: number }) {
  const sc = () => props.schedule;
  const busy = () => props.model.busy(sc().id);
  const once = () => sc().kind === "once";
  const cadence = () => sc().cadence ?? "";
  const long = () => cadence().length > 20;
  const meta = () => [
    long() && cadence(), "Next: " + until(props.now, sc().nextRunAt), sc().tz,
    sc().lastFiredAt != null && "Last ran " + ago(props.now, sc().lastFiredAt!),
  ].filter(Boolean).join(" · ");
  return (
    <View testID={`schedule:${sc().id}`} style={{ ...cardSurface(), gap: space.sm, padding: space.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Text style={{ flex: 1, minWidth: 0, fontWeight: "600", fontSize: 13, color: theme().textBase, numberOfLines: 1 }}>{sc().title}</Text>
        <Button variant="ghost" id={`cancel-schedule:${sc().id}`} disabled={busy()} label={busy() ? "Cancelling…" : "Cancel"}
          onPress={() => props.model.cancelSchedule(sc().id)} />
      </View>
      <If when={sc().prompt?.trim()}><Text style={{ color: theme().textMuted, fontSize: 13 }}>{sc().prompt}</Text></If>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
        <Badge kind={once() ? "muted" : "active"} label={once() ? "Reminder" : long() || !cadence() ? "Recurring" : cadence()} />
        <Text style={{ color: theme().textMuted, fontFamily: mono, fontSize: 11, maxWidth: "100%" }}>{meta()}</Text>
      </View>
    </View>
  );
}

export function Schedules(props: PageProps) {
  const now = clock();
  const schedules = computed(() => props.model.state().schedules);
  return (
    <View style={{ flex: 1 }}>
      <Header title="Schedules" />
      <Scroll testID="schedules-scroll" style={{ flex: 1 }} contentStyle={{ alignItems: "center", padding: space.xl }}>
        <View testID="schedules" style={{ width: "100%", maxWidth: PAGE_WIDTH, gap: space.lg }}>
          <If when={!schedules().length}>
            <Empty scene="schedules" title="Nothing scheduled" detail="Ask domo in Chat to set a reminder or recurring check-in." />
          </If>
          <Each of={["Upcoming", "Recurring"]}>{(section) => {
            const items = computed(() => schedules()
              .filter((sc) => (sc.kind === "once") === (section() === "Upcoming"))
              .sort((a, b) => a.nextRunAt - b.nextRunAt));
            return (
              <If when={items().length}>
                <View style={{ gap: space.sm }}>
                  <Text style={{ fontSize: 11, fontWeight: "600", color: theme().textMuted, textTransform: "uppercase" }}>{section()}</Text>
                  <Each of={items()} key={(item) => item.id}>{(item) =>
                    <ScheduleCard schedule={item()} now={now()} model={props.model} />
                  }</Each>
                </View>
              </If>
            );
          }}</Each>
        </View>
      </Scroll>
    </View>
  );
}
