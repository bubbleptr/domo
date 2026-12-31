import { cleanup, effect, keymap, type ScrollRef, Scroll, signal, Text, View, type ViewRef } from "nsh";
import { Input, TextView } from "nsh/base";
import type { FeedItem } from "../../../daemon/src/protocol.ts";
import { Artifacts, Button, DecisionCard } from "../components";
import { Bubble, ChatBackdrop, ComposerSurface, ThinkingMatrix } from "../design/effects";
import { Icon } from "../design/icons";
import { fieldFocus, isDefault, metrics, mono, space, theme, tone } from "../design/theme";
import type { Model } from "../model";
import { MAX_UPLOAD_BYTES } from "../fileLimits";
import { noticeText } from "../notice";
import { AttachmentQueue, AttachmentView } from "./Attachments";

const row = { flexDirection: "row", alignItems: "center", gap: 8 } as const;
const column = { alignSelf: "center", width: "100%", maxWidth: 720, paddingHorizontal: 12 } as const;
const text = () => ({ color: theme().textBase, fontFamily: theme().fontFamily, fontSize: isDefault() ? 15 : 14, lineHeight: isDefault() ? 22 : 20 });

function Reply(props: { body: string; model: Model; streaming?: boolean }) {
  return <TextView selectable markdown={props.body} options={{ streaming: !!props.streaming }}
    links="report" onLinkPress={event => props.model.openLink(event.url)}
    styles={{ root: text(), paragraph: text(), codeBlock: { backgroundColor: theme().codeBg, borderRadius: metrics().control },
      link: { color: theme().textAccent }, code: { fontFamily: mono, backgroundColor: theme().codeBg } }}
    renderImage={image => <Text style={{ ...text(), color: theme().textMuted }}>{image.alt || "Image"}</Text>} />;
}

function Message(props: { item: FeedItem; model: Model; index: number }) {
  const { model } = props;
  const item = () => props.item;
  const mine = () => item().kind === "user";
  const joined = (offset: number) => model.visibleFeed()[props.index + offset]?.kind === item().kind;
  let card: ViewRef | undefined;
  let revealed = false;
  function reveal() {
    if (!revealed && item().seq === model.target()?.seq) {
      revealed = true;
      card?.reveal({ animated: false });
    }
  }
  const reported = () => item().tasks ?? [];
  return (
    <If when={item().kind === "user" || item().kind === "domo"} else={
      <If when={item().kind === "decision"} else={
        <TextView selectable links="report" onLinkPress={event => model.openLink(event.url)}
          document={{ blocks: [{ type: "paragraph", align: "center", content: noticeText(item().body) }] }}
          styles={{ paragraph: { color: theme().textMuted, fontSize: metrics().caption, lineHeight: 16 }, link: { color: theme().textAccent } }} />
      }>
        <View ref={node => card = node} testID={"item:" + item().seq} onLayout={reveal}
          style={{ width: "100%", maxWidth: 450, alignSelf: "flex-start" }}>
          <DecisionCard model={model} item={item()} />
        </View>
      </If>
    }>
      <View style={{ alignItems: mine() ? "flex-end" : "flex-start" }}>
        <Bubble mine={mine()} testID={"item:" + item().seq} joined={joined(-1)} tail={!joined(1)} style={{ gap: 6 }}>
          <If when={item().artifactRef}>{ref =>
            <Button label={ref().label + (ref().anchor ? " · " + ref().anchor : "")}
              id={"reference:" + item().seq} onPress={() => model.review.open(ref(), { projectId: item().projectId })} />
          }</If>
          <If when={mine()} else={<Reply model={model} body={item().body} />}>
            <If when={item().body}>
              <Text style={{ ...text(), color: theme().userBubbleInk, userSelect: "text" }}>{item().body}</Text>
            </If>
          </If>
          <Each of={item().attachments ?? []}>{(file, index) => (
            <AttachmentView file={file()} model={model} mine={mine()} id={"attachment:" + item().seq + ":" + index()} />
          )}</Each>
          <If when={item().artifacts?.length}><Artifacts model={model} items={item().artifacts ?? []} scope={String(item().seq)}
            source={{ projectId: item().projectId }} /></If>
          <Each of={reported()} key={task => task.id}>{task => (
            <View style={{ ...row, flexWrap: "wrap" }}>
              <Button label={task().title + " ›"} variant="ghost" id={`chat-task:${item().seq}:${task().id}`}
                onPress={() => model.openTask(task().id)} />
              <If when={model.state().tasks.some(t => t.id === task().id && t.status === "in_review")}>
                <Button label={reported().length > 1 ? "Complete " + task().title : "Complete"}
                  id={"chat-complete:" + task().id} onPress={() => model.complete(task().id)} disabled={model.busy(task().id)} />
              </If>
            </View>
          )}</Each>
        </Bubble>
      </View>
    </If>
  );
}

export function Chat(props: { model: Model }) {
  const { model } = props;
  const scope = model.chat();
  const { draft, attachments } = scope;
  const sending = () => model.busy(scope.key("send"));
  cleanup(() => model.resident.setComposer());
  let viewport: ScrollRef | undefined;
  let following = !model.target() || !model.visibleFeed().some(item => item.seq === model.target()?.seq);
  let height = 0;
  let previousY = 0;
  let firstSeq: number | undefined;
  const inputHeight = signal(0);
  const expanded = signal(false);
  const focused = signal(false);
  const dragging = signal(false);
  const submit = () => {
    if (scope !== model.chat()) return;
    following = true;
    viewport?.scrollToEnd();
    void model.send();
  };
  effect(() => {
    if (focused() && !model.settings()) keymap.bind("mod+enter", submit, { when: "always" });
  });
  effect(() => {
    if (!draft()) expanded.set(false);
    else if (inputHeight() > 36 || draft().includes("\n")) expanded.set(true);
  });
  const typing = () => scope.id ? "" : model.state().typing;
  const empty = () => !model.visibleFeed().length && !typing() && !model.outgoing().length && !scope.loading() && scope.failed() === null;
  const activity = () => scope.id ? "" : model.state().activity || (model.thinking() ? "Thinking" : "");
  const status = () => model.demo ? "Demo" : model.online() ? "Online" : model.connection() === "offline" ? "Offline" : "Connecting";
  return (
    <View style={{ flex: 1 }} onFileDragEnter={() => dragging.set(true)} onFileDragLeave={() => dragging.set(false)}
      onFileDrop={event => { dragging.set(false); attachments.drop(event); }}>
      <ChatBackdrop />
      <View desktop={{ windowDrag: true }} style={{ height: scope.id ? 66 : 48, alignItems: "center", justifyContent: "center" }}>
        <View testID="connection" accessibilityLabel={status()} style={{ ...row, borderRadius: isDefault() ? metrics().control : 18, paddingVertical: 6,
          maxWidth: "100%", paddingHorizontal: 10, backgroundColor: isDefault() ? undefined : theme().layer01 }}>
          <Icon name="Domo" size={21} color={theme().textBase} />
          <Text style={{ fontSize: metrics().heading, fontWeight: "600", color: theme().textBase, flexShrink: 1, numberOfLines: 1 }}>{model.currentProject()?.name ?? "Domo"}</Text>
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: tone(model.online() ? "pass" : "attention").fg }} />
          <If when={model.demo || !model.online()}><Text style={{ fontSize: 11, color: theme().textMuted }}>{status()}</Text></If>
        </View>
        <If when={scope.id}><Text testID="project-context" style={{ fontSize: 12, color: theme().textMuted }}>与 Domo Chat 共享上下文</Text></If>
      </View>
      <Scroll ref={ref => viewport = ref} testID="viewport" style={{ flex: 1, minHeight: 0 }} fadingEdgeLength={{ start: 24 }}
        onScroll={e => {
          previousY = e.offset.y;
          following = e.offset.y + e.size.height >= e.contentSize.height - 32;
        }}>
        <View style={{ ...column, gap: isDefault() ? space.md : 11, paddingVertical: 12 }} onLayout={e => {
          const next = e.bounds.size.height;
          const first = model.visibleFeed()[0]?.seq;
          if (height && first != null && firstSeq != null && first < firstSeq) {
            viewport?.scrollTo({ y: Math.max(0, previousY + next - height), animated: false });
          } else if (following) viewport?.scrollToEnd({ animated: false });
          firstSeq = first;
          height = next;
        }}>
          <If when={model.showEarlier() || scope.failed() !== null || scope.loading()}>
            <View style={{ alignSelf: "center" }}>
              <Button id="load-earlier" label={scope.loading() ? "加载中…" : scope.failed() !== null ? "加载失败，重试" : "Load earlier"}
                onPress={model.loadEarlier} disabled={scope.loading() || !model.online()} />
            </View>
          </If>
          <If when={empty()}>
            <View style={{ alignItems: "center", gap: 12, paddingTop: 64 }}>
              <Text style={{ ...text(), color: theme().textMuted }}>
                {model.online() ? model.state().setupRequired || (scope.id ? "此项目还没有消息。" : "What would you like to do?") : "Waiting for domod…"}
              </Text>
            </View>
          </If>
          <Each of={model.visibleFeed()} key={item => item.seq}>
            {(item, index) => <Message model={model} item={item()} index={index()} />}
          </Each>
          <Each of={model.outgoing()} key={entry => entry.id}>{entry =>
            <View testID={"pending-send:" + entry().id} style={{ alignItems: "flex-end", opacity: 0.7 }}>
              <Bubble mine><Text style={{ ...text(), color: theme().userBubbleInk }}>{entry().label}</Text></Bubble>
            </View>
          }</Each>
          <If when={activity() && !typing()}>
            <View style={row}>
              <ThinkingMatrix />
              <Text style={{ color: theme().textMuted, fontSize: 13 }}>{activity()}</Text>
            </View>
          </If>
          <If when={!!typing()}>
            <View testID="chat-typing" style={{ alignItems: "flex-start" }}>
              <Bubble mine={false}><Reply model={model} body={typing()} streaming /></Bubble>
            </View>
          </If>
          <If when={model.target() && !model.visibleFeed().some(item => item.seq === model.target()?.seq)}>
            <DecisionCard item={model.target()!} model={model} />
          </If>
        </View>
      </Scroll>
      <View style={{ ...column, paddingTop: 8, paddingBottom: 16, gap: 8 }}>
        <AttachmentQueue model={model} />
        <ComposerSurface testID="composer-box" text={draft()} busy={sending() || !!activity() || !!typing()}
          style={{ ...row, padding: 7, ...(isDefault() && focused() && fieldFocus()) }}>
          <View style={{ position: "absolute", left: 7, bottom: 7 }}>
            <Button id="attach" label="Attach files" icon="Add" onPress={attachments.pick} disabled={!model.online()} />
          </View>
          <Input ref={model.resident.setComposer} testID="composer" accessibilityLabel="Message domo" placeholder="Message domo" multiline
            pasteMaxSize={MAX_UPLOAD_BYTES} onPaste={attachments.paste}
            submitBehavior={model.sendKey() === "enter" ? "submit" : "newline"} value={draft()}
            onFocus={() => focused.set(true)} onBlur={() => focused.set(false)} onChange={e => draft.set(e.value)}
            onSubmit={submit} onContentSizeChange={e => inputHeight.set(Math.min(140, e.size.height))}
            style={{ ...text(), flex: 1, minWidth: 0, placeholderColor: theme().textFaint,
              height: Math.max(isDefault() ? text().lineHeight : 28, inputHeight()),
              marginHorizontal: expanded() ? 10 : 40, marginBottom: expanded() ? 40 : 0 }} />
          <View style={{ position: "absolute", right: 7, bottom: 7 }}>
            <Button label="Send" id="send" icon="Send" variant="primary" onPress={submit}
              disabled={(!draft().trim() && !attachments.staged().length) || !attachments.ready()
                || sending() || !model.online()} />
          </View>
        </ComposerSurface>
      </View>
      <If when={dragging()}>
        <View style={{ position: "absolute", pointerEvents: "none", left: 4, top: 4, right: 4, bottom: 4,
          borderWidth: 2, borderRadius: theme().radius, borderColor: theme().borderFocus }} />
      </If>
    </View>
  );
}
