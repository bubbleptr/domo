import { computed, Scroll, signal, Text, View } from "nsh";
import { Button } from "../components";
import { metrics } from "../design/theme";
import type { Configuration, Role, RosterEntry, Runtime } from "../configuration";
import type { Model } from "../model";
import { Choice, efforts, Feedback, loadSettings, row, RuntimeInfo, SaveActions, Section, Setting, small, thinking, title } from "./SettingsControls";

function FrontModel(props: { config: Configuration; role: "domo" | "classifier" }) {
  const { config: c, role } = props;
  const index = role === "domo" ? 0 : 2;
  const selected = () => c.draft()?.models[role];
  const providers = () => c.baseline()?.providers ?? [];
  const provider = () => providers().find(item => item.id === selected()?.provider);
  function update(next: Role) {
    c.edit({ models: { ...c.draft()?.models, [role]: next } });
  }
  function changeProvider(id: string) {
    const entry = providers().find(item => item.id === id);
    if (entry) update({ provider: id, modelId: entry.models[0] ?? "", apiKeyEnv: entry.keyEnv, thinking: selected()?.thinking });
  }
  return (
    <>
      <View style={row}>
        <Choice id={"provider-" + index + "-trigger"} label="Provider" items={providers().map(item => item.id)}
          value={selected()?.provider} onChange={changeProvider} />
        <Choice id={"model-" + index + "-trigger"} label="Model" items={provider()?.models ?? []}
          value={selected()?.modelId} disabled={!provider()} onChange={modelId => update({ ...selected()!, modelId })} />
      </View>
      <If when={selected()}>
        <View style={row}>
          <Choice id={"thinking-" + index + "-trigger"} label="Thinking" items={thinking} value={selected()?.thinking}
            fallback="Default" onChange={level => update({ ...selected()!, thinking: level || undefined })} />
          <View style={{ minWidth: 145, flex: 1 }}>
            <Setting id={"key-env:" + role} label="Key variable" value={selected()?.apiKeyEnv} hint={provider()?.keyEnv}
              onChange={value => update({ ...selected()!, apiKeyEnv: value || undefined })} />
          </View>
        </View>
      </If>
    </>
  );
}

function Member(props: { model: Model; config: Configuration; item: RosterEntry }) {
  const c = props.config;
  const item = () => props.item;
  const id = item().id;
  const open = signal(!item().locked);
  const pi = () => item().runtime === "pi";
  const models = () => c.statuses()[item().runtime]?.models ?? [];
  const defaultModel = () => c.draft()?.[item().runtime]?.model ?? c.statuses()[item().runtime]?.defaultModel;
  const selectedModel = () => {
    if (!pi()) return item().codex?.model;
    const legacy = item().model;
    return item().pi?.model ?? (legacy ? legacy.provider + "/" + legacy.modelId : undefined);
  };
  function chooseModel(model: string) {
    if (pi()) c.member(id, { pi: { ...item().pi, model: model || undefined }, model: undefined });
    else c.member(id, { codex: { ...item().codex, model: model || undefined } });
  }
  return (
    <View testID={"teammate:" + id} style={{ gap: 8 }}>
      <View style={row}>
        <View style={{ flex: 1, gap: 3 }}>
          <Text testID={"member-name:" + id} style={title()}>{item().name || "New teammate"}</Text>
          <Text style={{ ...small(), numberOfLines: 1 }}>{[pi() ? "Pi" : "Codex", selectedModel() || defaultModel() || "Default"].join(" · ")}</Text>
        </View>
        <Button id={"edit-teammate:" + id} label={open() ? "Collapse" : "Edit"} onPress={() => open.set(!open())} />
      </View>
      <If when={open()}>
        <If when={!item().locked} else={
          <View style={row}>
            <Text style={{ ...small(), flex: 1 }} testID={"teammate:" + id + ":workspace"}>{"Workspace · " + (item().workspace || item().name)}</Text>
            <If when={props.model.openWorkspace}>
              <Button id={"workspace-open:" + id} label="Open folder" disabled={props.model.serviceBusy()}
                onPress={() => props.model.openWorkspace?.(item().name)} />
            </If>
          </View>
        }>
          <Setting id={"teammate:" + id + ":name"} label="Name" value={item().name}
            onChange={name => c.member(id, { name })} hint="Locked after saving" />
        </If>
        <Setting id={"teammate:" + id + ":description"} label="Specialty" value={item().description}
          onChange={description => c.member(id, { description })} />
        <View style={row}>
          <Choice id={"teammate-runtime:" + id} label="Runtime" items={["pi", "codex"]} value={item().runtime}
            onChange={value => c.member(id, { runtime: value as Runtime })} />
          <If when={pi()} else={
            <Choice id={"teammate-codex-effort-" + id + "-trigger"} label="Reasoning effort" items={efforts}
              value={item().codex?.effort} fallback={c.draft()?.codex?.effort || "high"}
              onChange={level => c.member(id, { codex: { ...item().codex, effort: level || undefined } })} />
          }>
            <Choice id={"teammate-pi-thinking-" + id + "-trigger"} label="Thinking" items={thinking}
              value={item().pi?.thinking} fallback="Default"
              onChange={level => c.member(id, { pi: { ...item().pi, thinking: level || undefined } })} />
          </If>
        </View>
        <View style={row}>
          <Choice id={"teammate-" + item().runtime + "-model-" + id + "-trigger"} label="Model" items={models()}
            value={selectedModel()} onChange={chooseModel} fallback={defaultModel() ? "Default (" + defaultModel() + ")" : "Default"} />
        </View>
        <If when={(c.draft()?.teammates.length ?? 0) > 1}>
          <View style={row}>
            <Text style={{ ...small(), flex: 1 }}>Removing a teammate keeps the workspace.</Text>
            <Button id={"remove-teammate:" + id} label="Remove" variant="danger" onPress={() => c.remove(id)} />
          </View>
        </If>
      </If>
    </View>
  );
}

function Activity(props: { model: Model }) {
  const { model } = props;
  const slots = computed(() => {
    const map = new Map<string, string[]>();
    for (const member of model.configuration.draft()?.teammates ?? []) if (member.name) map.set(member.name, []);
    for (const task of model.state().tasks) {
      const running = task.pulse?.runningOn ?? (task.pulse?.runStartedAt != null ? task.worker : null);
      const worker = running || task.pulse?.queuedOn || (task.status === "queued" ? task.worker : null);
      if (worker) map.set(worker, [...map.get(worker) ?? [], (running ? "Running · " : "Queued · ") + task.title]);
    }
    return [...map];
  });
  return (
    <View style={row}>
      <Each of={slots()}>{slot => (
        <View testID={"slot:" + slot()[0]} style={{ minWidth: 115, flex: 1, gap: 4 }}>
          <Text style={title()}>{slot()[0]}</Text>
          <Text style={small()}>{slot()[1].join("\n") || "Idle"}</Text>
        </View>
      )}</Each>
    </View>
  );
}

export function Agents(props: { model: Model }) {
  const { model } = props;
  const c = model.configuration;
  loadSettings(model);
  const classifier = () => c.draft()?.models.classifier;
  function toggleClassifier() {
    const models = c.draft()?.models;
    if (models?.domo) c.edit({ models: { ...models, classifier: classifier() ? null : { ...models.domo } } });
  }
  return (
    <View style={{ flex: 1 }}>
      <View style={{ ...row, flexWrap: "nowrap", height: 48, paddingHorizontal: 16 }}>
        <Text role="header" style={{ ...title(), fontSize: metrics().heading, flex: 1 }}>Agents</Text>
        <SaveActions model={model} scope="agents" />
      </View>
      <View style={{ paddingHorizontal: 16 }}><Feedback model={model} /></View>
      <Scroll testID="agents-scroll" style={{ flex: 1 }} contentStyle={{ alignItems: "center", padding: 16 }}>
        <View style={{ maxWidth: 720, width: "100%", gap: 14 }}>
          <If when={model.state().setupRequired}>
            <Text style={small()}>{model.state().setupRequired + ". Choose a model and at least one teammate, then save."}</Text>
          </If>
          <Activity model={model} />
          <If when={c.draft()}>
            <Section id="role:domo" label="Domo">
              <FrontModel config={c} role="domo" />
              <View style={row}>
                <Text style={{ ...small(), flex: 1 }}>Set the key value in Vault.</Text>
                <Button id="setup-keys" label="Open Vault" onPress={() => { c.tab.set("Vault"); model.settings.set(true); }} />
              </View>
              <View style={row}>
                <Text style={{ ...small(), flex: 1 }}>Bash safety classifier</Text>
                <Button id="classifier-switch" label={classifier() ? "Use Domo" : "Choose another model"}
                  disabled={!c.draft()?.models.domo} onPress={toggleClassifier} />
              </View>
              <If when={classifier()}><FrontModel config={c} role="classifier" /></If>
            </Section>
            <Section id="role:teammates" label="Teammates">
              <Each of={c.draft()?.teammates ?? []} key={member => member.id}>{member => (
                <Member model={model} config={c} item={member()} />
              )}</Each>
              <Button id="add-teammate" label="Add teammate" onPress={c.add} disabled={(c.draft()?.teammates.length ?? 0) >= 8} />
            </Section>
            <Each of={["pi", "codex"] as const}>{runtime => (
              <If when={c.draft()?.teammates.some(tm => tm.runtime === runtime())}>
                <Section id={runtime() + "-shared"} label={runtime() === "pi" ? "Pi" : "Codex"}>
                  <RuntimeInfo runtime={runtime()} config={c} />
                </Section>
              </If>
            )}</Each>
            <Button label="Configure connections" id="agents-computer" onPress={() => { c.tab.set("Computer"); model.settings.set(true); }} />
          </If>
        </View>
      </Scroll>
    </View>
  );
}
