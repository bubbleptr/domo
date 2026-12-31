import { cleanup, effect, Image, platform, Scroll, signal, Text, View, windowSize } from "nsh";
import { Button as Press, Dialog } from "nsh/base";
import type { Attachment } from "../../../daemon/src/protocol.ts";
import { Button } from "../components";
import { isDefault, metrics, mono, theme } from "../design/theme";
import { isRasterImage } from "../fileLimits";
import type { Model } from "../model";

function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

export function AttachmentView(props: { model: Model; file: Attachment; id: string; staged?: boolean; mine?: boolean }) {
  const { model } = props;
  const url = signal("");
  const expanded = signal(false);
  const width = signal(180);
  const height = signal(120);
  const maxWidth = () => props.staged ? 120 : Math.max(80, Math.min(320, windowSize().width - 188));
  effect(() => {
    const file = props.file;
    if (!isRasterImage(file.mime) || !model.online()) return;
    const controller = new AbortController();
    let objectURL: string | undefined;
    void model.attachments.image(file.id, controller.signal).then(blob => {
      if (controller.signal.aborted || !isRasterImage(blob.type)) return;
      objectURL = URL.createObjectURL(blob);
      url.set(objectURL);
    }).catch(() => {}); // A missing or corrupt historical image still has a name and size.
    cleanup(() => {
      controller.abort();
      if (objectURL) URL.revokeObjectURL(objectURL);
      expanded.set(false);
      url.set("");
    });
  });
  return (
    <If when={url()} else={
      <Text testID={props.id} accessibilityLabel={props.file.name}
        style={{ numberOfLines: 1, fontSize: 11, fontFamily: mono, color: props.mine ? theme().userBubbleInk : theme().textBase,
          maxWidth: props.staged ? 160 : maxWidth() }}>
        {props.file.name + "  " + sizeLabel(props.file.size)}
      </Text>
    }>
      <Press testID={props.id} accessibilityLabel={props.file.name} onPress={() => expanded.set(true)}
        focusVisibleStyle={{ outlineWidth: 1, outlineColor: theme().borderFocus }}>
        <Image src={url()} testID={"thumbnail:" + props.id} onError={() => url.set("")} onLoad={e => {
          const ratio = Math.min(maxWidth() / e.size.width, (props.staged ? 40 : 216) / e.size.height, 1);
          width.set(Math.max(1, e.size.width * ratio));
          height.set(Math.max(1, e.size.height * ratio));
        }} style={{ objectFit: "contain", width: Math.min(width(), maxWidth()), height: props.staged ? 40 : height(), borderRadius: isDefault() ? metrics().control : 5 }} />
      </Press>
      <If when={expanded()}>
        <Dialog testID="lightbox-backdrop" accessibilityLabel={props.file.name} onOpenChange={e => expanded.set(e.open)}
          backdropStyle={{ backgroundColor: theme().textBase, opacity: 0.28 }}
          style={{ width: windowSize().width - 44, height: windowSize().height - 44,
            borderRadius: metrics().card, backgroundColor: theme().bgBase, padding: 12, gap: 10 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text style={{ numberOfLines: 1, flex: 1, fontSize: 13, color: theme().textBase }}>{props.file.name}</Text>
            <If when={platform.os === "macos" && !model.demo}>
              <Button id="lightbox-open" label="Open" onPress={() => model.attachments.open(props.file.id)} />
            </If>
            <Button id="lightbox-close" icon="Close" label="Close" variant="ghost" onPress={() => expanded.set(false)} />
          </View>
          <Image testID="lightbox-image" src={url()} style={{ objectFit: "contain", flex: 1, minHeight: 0, width: "100%" }} />
        </Dialog>
      </If>
    </If>
  );
}

export function AttachmentQueue(props: { model: Model }) {
  const { model } = props;
  const queue = model.attachments;
  return (
    <If when={queue.staged().length}>
      <Scroll testID="staged" horizontal style={{ height: 54, flexShrink: 0 }}
        contentStyle={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
        <Each of={queue.staged()} key={entry => entry.local}>{entry => (
          <View testID={"staged:" + entry().local} style={{ flexDirection: "row", alignItems: "center", gap: 4,
            borderRadius: isDefault() ? metrics().card : 9, padding: 4, backgroundColor: theme().layer02, borderColor: theme().borderMuted, borderWidth: metrics().stroke }}>
            <If when={entry().uploaded} else={
              <Text style={{ numberOfLines: 1, maxWidth: 156, color: theme().textBase, fontSize: 12 }}>
                {entry().name + (entry().failed ? "" : " · Uploading…")}
              </Text>
            }>{file => <AttachmentView model={model} file={file()} staged id={"uploaded:" + entry().local} />}</If>
            <If when={entry().failed}>
              <Button id={"retry-upload:" + entry().local} label="Retry" onPress={() => queue.retry(entry())} />
            </If>
            <Button id={"unstage:" + entry().local} label={"Remove " + entry().name} icon="Close" variant="ghost"
              onPress={() => queue.remove(entry().local)} />
          </View>
        )}</Each>
      </Scroll>
    </If>
  );
}
