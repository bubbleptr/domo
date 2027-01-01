import { reduceMotion, Scroll, signal, Text, View, windowSize } from "nsh";
import { Dialog, Select } from "nsh/base";
import type { ProjectDetail, ProjectSummary } from "../../daemon/src/protocol.ts";
import { Button } from "./components";
import { Icon } from "./design/gallery/icons";
import { listboxProps, OptionRow, Picker } from "./design/gallery/look/listbox";
import { backdrop, dialogCard, dialogTitle } from "./design/gallery/look/overlay";
import { fieldFrame, focusRing, isDefault, metrics, space, theme, tone } from "./design/theme";
import type { Model } from "./model";
import { Setting, small, title } from "./pages/SettingsControls";

const fields = [
  ["name", "项目名称", "必填，最多 80 个字符"],
  ["description", "描述", "项目用途"],
  ["repo", "主仓库", "github.com/owner/repo"],
  ["rootPath", "本机目录", "绝对路径"],
  ["constraintsPath", "约束文档", "相对目录的路径，如 AGENTS.md"],
] as const;
type Draft = Partial<Pick<ProjectDetail, typeof fields[number][0]>>;

export function Projects(props: { model: Model }) {
  const { model } = props;
  const projects = () => model.state().projects ?? [];
  const current = model.currentProject;
  const open = signal(false);
  const popup = listboxProps({ minWidth: 228 });
  const items = () => [
    { value: "all", title: "全部" },
    ...projects().filter(p => p.status === "active").map(p => ({ value: p.id, title: p.name })),
    { value: "new", title: "新建项目…", group: "管理" },
    ...(current() ? [{ value: "edit", title: "配置项目…", group: "管理" },
      { value: "archive", title: "归档项目", group: "管理" }] : []),
    ...projects().filter(p => p.status === "archived").map(p => ({ value: "restore:" + p.id, title: "恢复 " + p.name, group: "已归档" })),
  ];
  const original = signal<ProjectDetail | undefined>(undefined);
  const draft = signal<Draft | null>(null);
  const saving = signal(false);
  const error = signal("");
  const close = () => {
    if (saving()) return;
    draft.set(null);
    original.set(undefined);
    error.set("");
  };
  function choose(value: string) {
    const project = current();
    if (value === "new") return draft.set({});
    if (value === "edit" && project) return model.run("project", async () => {
      const detail = await model.request<ProjectDetail>("GET", "/projects/" + project.id);
      if (detail.status !== "active") throw Error("项目已归档，请先恢复。");
      original.set(detail);
      draft.set(detail);
    });
    if (value === "archive" || value.startsWith("restore:")) {
      const target = value === "archive" ? project : projects().find(p => "restore:" + p.id === value);
      if (!target) return;
      return model.run("project", async () => {
        try {
          await model.request("PUT", "/projects/" + target.id, {
            expectedRev: target.rev, status: value === "archive" ? "archived" : "active",
          });
        } catch (e) {
          if (value === "archive" && e instanceof Error && e.message === "domod HTTP 409") {
            throw Error("无法归档：请先完成或丢弃未结任务，并确认项目信息是最新的。");
          }
          throw e;
        }
        model.selectProject(value === "archive" ? "all" : target.id);
      });
    }
    model.selectProject(value);
  }
  async function save() {
    const next = draft();
    if (!next?.name?.trim() || saving()) return;
    const before = original();
    const body: Record<string, string | number | null> = {};
    if (before) body.expectedRev = before.rev;
    for (const [key] of fields) {
      const value = key === "constraintsPath" && !next.rootPath ? "" : next[key];
      if (value !== before?.[key] && (value || before?.[key])) body[key] = value || null;
    }
    saving.set(true);
    try {
      const result = before ? await model.request<ProjectSummary>("PUT", "/projects/" + before.id, body)
        : await model.request<ProjectSummary>("POST", "/projects", body);
      model.selectProject(result.id);
    } catch (e) {
      const message = e instanceof Error ? e.message : "";
      error.set(message === "domod HTTP 409" ? "名称已占用或项目已变更。请换名或重新打开配置。"
        : message === "domod HTTP 400" ? "请检查名称、仓库格式、目录和文档路径。" : "无法保存项目，请检查连接后重试。");
      return;
    } finally { saving.set(false); }
    close();
  }
  const label = () => original() ? "配置项目" : "新建项目";
  const availability = () => {
    const saved = original();
    if (!saved?.rootPath || saved.rootPath !== draft()?.rootPath) return "";
    if (saved.rootOffline) return "目录离线。请重新指定目录，或保留原路径。";
    if (saved.constraintsPath && saved.constraintsPath === draft()?.constraintsPath) {
      if (saved.constraintsOffline) return "目录可用 · 约束文档不可用，请重新指定文档。";
      if (saved.constraintsOffline === false) return "目录可用 · 约束文档可用";
    }
    return saved.rootOffline === false ? "目录可用" : "";
  };
  return (
    <>
      <Select testID="project-picker" accessibilityLabel="选择项目" value={current()?.id ?? "all"} items={items()}
        disabled={!model.online() || model.busy("project")} onOpenChange={e => open.set(e.open)} onChange={e => choose(e.value ?? "all")}
        searchable={items().length > 9} searchTestID="project-search" searchAccessibilityLabel="搜索项目" searchPlaceholder="搜索项目…"
        cover={false} offset={popup.offset} margin={popup.margin} popupStyle={isDefault() ? popup.popupStyle : { minWidth: 228 }}
        popupStartingStyle={isDefault() ? popup.popupStartingStyle : undefined} itemClass={isDefault() ? popup.itemClass : undefined}
        renderItem={isDefault() ? item => <OptionRow item={item} /> : undefined} focusVisibleStyle={focusRing()}
        trigger={<If when={model.resident.compact()} else={
          <If when={isDefault()} else={<View style={{ ...fieldFrame(), flexDirection: "row" }}>
            <Text style={{ flex: 1, numberOfLines: 1, fontSize: 13, color: theme().textBase }}>{current()?.name ?? "全部"}</Text>
            <Text style={small()}>⌄</Text>
          </View>}><Picker icon="folder" title={current()?.name ?? "全部"} open={open()} /></If>
        }><View style={{ height: 32, alignItems: "center", justifyContent: "center" }}>
          <Icon name="folder" size={17} tint={theme().textBase} />
        </View></If>} />
      <If when={!!draft()}>
        <Dialog testID="project-dialog" accessibilityLabel={label()} animation={reduceMotion() ? "none" : "fade"}
          onOpenChange={e => { if (!e.open) close(); }} backdropStyle={isDefault() ? backdrop() : undefined}
          style={{ backgroundColor: theme().bgBase, borderRadius: metrics().card, ...(isDefault() && dialogCard()),
            margin: "auto", padding: space.lg, gap: space.md, width: Math.min(460, windowSize().width - 40), height: Math.min(500, windowSize().height - 40) }}>
          <Text role="header" style={isDefault() ? dialogTitle() : title()}>{label()}</Text>
          <Scroll style={{ flex: 1 }} contentStyle={{ gap: windowSize().height < 540 ? space.sm : space.md, padding: 3 }}>
            <Each of={fields}>{field => <Setting id={"project-" + field()[0]} label={field()[1]} hint={field()[2]}
              value={draft()?.[field()[0]]} disabled={saving() || (field()[0] === "constraintsPath" && !draft()?.rootPath)}
              onChange={value => draft.update(d => ({ ...d, [field()[0]]: value,
                ...(field()[0] === "rootPath" && !value && { constraintsPath: "" }) }))} />}</Each>
          </Scroll>
          <If when={!!availability()}>
            <Text testID="project-availability" style={{ ...small(), color: original()?.rootOffline || original()?.constraintsOffline ? tone("attention").fg : theme().textMuted }}>{availability()}</Text>
          </If>
          <If when={!!error()}><Text role="alert" style={{ ...small(), color: tone("danger").fg }}>{error()}</Text></If>
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
            <Button id="project-cancel" label="取消" disabled={saving()} onPress={close} />
            <Button id="project-save" label={saving() ? "保存中…" : original() ? "保存" : "创建"} variant="primary"
              disabled={!draft()?.name?.trim() || saving()} onPress={save} />
          </View>
        </Dialog>
      </If>
    </>
  );
}
