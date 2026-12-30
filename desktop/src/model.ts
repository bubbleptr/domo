import { batch, signal, Storage } from "nsh";
import type {
  DecisionOutcome, FeedItem, FeedPage, SendBody, ServerEvent, StateSnapshot, TaskView,
} from "../../daemon/src/protocol.ts";
import { mergeFeed, reconcile, reduce, snapshot } from "./state";
import { createConfiguration } from "./configuration";
import { createAttachments } from "./attachments";
import { createReview } from "./review/controller";
import { decoded, loadPreferences, type Preferences } from "./preferences";
import { createResident, type DesktopServices } from "./resident";
import type { Transport } from "./transport";

export const pages = ["Chat", "Inbox", "Tasks", "Schedules", "Agents"] as const;
export type Page = typeof pages[number];
export type Model = ReturnType<typeof createModel>;

export function createModel(transport: Transport, demo: boolean, services?: DesktopServices) {
  const state = signal(snapshot({ feed: [], typing: "", tasks: [] }));
  const connection = signal<"connecting" | "online" | "offline">("connecting");
  const page = signal<Page>("Chat");
  const settings = signal(false);
  const configuration = createConfiguration(transport);
  const error = signal("");
  const draft = signal("");
  const attachments = createAttachments(transport, message => error.set(message));
  const replies = signal<Record<string, string>>({});
  const pending = signal(new Set<string>());
  const hidden = signal<string[]>([]);
  const tasksView = signal<"board" | "list">("board");
  const revealTask = signal<string | null>(null);
  const targetSeq = signal<number | null>(null);
  const target = () => state().openDecisions.find(item => item.seq === targetSeq());
  const sendKey = signal<"enter" | "commandEnter">("enter");
  const showEarlier = signal(false);
  const outgoing = signal("");
  const busy = (id: string) => pending().has(id);
  const online = () => connection() === "online";
  let focused = true;
  let generation = 0;
  let stop: (() => void) | undefined;
  let timer: number | undefined;
  let delay = 500;
  let disposed = false;
  const review = createReview(transport, run);
  const serviceBusy = signal(false);
  const serviceMessage = signal("");
  async function service(action: () => Promise<void>, restarted = false) {
    if (serviceBusy() || disposed) return;
    serviceBusy.set(true);
    serviceMessage.set("");
    try {
      await action();
      if (restarted && !disposed) {
        configuration.restartRequired.set(false);
        await connect();
        serviceMessage.set("domod restarted.");
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "Could not complete the desktop operation.";
      if (settings()) serviceMessage.set(message);
      else error.set(message);
    } finally { serviceBusy.set(false); }
  }
  const restart = transport.restart ? () => service(() => transport.restart!(), true) : undefined;
  const openLog = transport.openLog ? () => service(() => transport.openLog!()) : undefined;
  const openWorkspace = transport.openWorkspace ? (name: string) => service(() => transport.openWorkspace!(name)) : undefined;

  function setFocused(value: boolean) {
    if (focused === value || disposed) return;
    focused = value;
    resident.focusChanged(value);
    void connect();
  }

  const resident = createResident(demo ? undefined : services, {
    restart, openLog,
    reviewing: () => !!review.active(),
    setFocused, openChat() { settings.set(false); review.open(null); show("Chat"); },
    openSettings() { settings.set(true); }, error: message => error.set(message),
  });

  const preferences = loadPreferences(demo ? undefined : transport.legacyPreferences).catch((): Preferences => {
    error.set("Cannot load window preferences.");
    return {};
  });
  void preferences.then(values => {
    if (disposed) return;
    if (values.tasksView === "list") tasksView.set("list");
    if (values.sendKey === "commandEnter") sendKey.set("commandEnter");
    const ids = decoded(values.dismissedTasks);
    if (Array.isArray(ids)) hidden.set(ids.filter(id => typeof id === "string"));
    resident.restore(values);
  });

  function receive(event: ServerEvent) {
    if (event.type === "feed" && event.item.artifacts) review.incoming(event.item.artifacts);
    if (event.type === "notify") { void resident.notify(event); return; }
    if (event.type === "feed" && event.item.kind === "user" && event.item.body === outgoing()) outgoing.set("");
    if (event.type === "resolved" && event.seq === targetSeq()) targetSeq.set(null);
    state.update(current => reduce(current, event));
  }

  // A focus change or reconnect invalidates both the old subscription and in-flight snapshot.
  async function connect() {
    if (disposed) return;
    const current = ++generation;
    clearTimeout(timer);
    stop?.();
    stop = undefined;
    const queue: ServerEvent[] = [];
    let buffering = true;
    const lost = () => {
      if (current !== generation || disposed) return;
      generation++;
      stop?.();
      stop = undefined;
      connection.set("offline");
      outgoing.set("");
      timer = setTimeout(connect, delay);
      delay = Math.min(5000, delay * 2);
    };
    try {
      const close = await transport.subscribe(focused, event => {
        if (generation !== current) return;
        if (buffering) queue.push(event);
        else receive(event);
      }, lost);
      if (current !== generation) return close();
      stop = close;
      const data = await transport.request<StateSnapshot>("GET", "/state");
      if (current !== generation) return;
      batch(() => {
        const inSetup = !!state().setupRequired;
        const next = reconcile(state(), data);
        state.set(next);
        if (next.feed.length === data.feed.length) showEarlier.set(data.feed.length >= 200);
        buffering = false;
        for (const event of queue) receive(event);
        if (data.setupRequired && !inSetup) show("Agents");
        if (!data.setupRequired && inSetup) {
          configuration.restartRequired.set(false);
          settings.set(false);
          show("Chat");
        }
        connection.set("online");
        delay = 500;
      });
    } catch { lost(); }
  }

  async function run(id: string, job: () => Promise<void>) {
    if (busy(id)) return;
    if (!online()) return error.set("Waiting for domod. Try again once connected.");
    pending.update(ids => new Set(ids).add(id));
    error.set("");
    try { await job(); }
    catch (e) { error.set(e instanceof Error ? e.message : "Request failed. Please try again."); }
    finally {
      pending.update(ids => {
        const next = new Set(ids);
        next.delete(id);
        return next;
      });
    }
  }

  function show(next: Page) {
    page.set(next);
    revealTask.set(null);
    targetSeq.set(null);
  }
  const post = (id: string, path: string) => run(id, async () => {
    await transport.request("POST", path, {});
  });
  const task = (id: string, action: string) => post(id, "/tasks/" + encodeURIComponent(id) + "/" + action);

  return {
    serviceBusy, serviceMessage, restart, openLog, openWorkspace,
    configuration, demo, state, connection, online, connect, page, show, settings, draft, error, busy, revealTask,
    target, outgoing, showEarlier, run, tasksView, sendKey, attachments, review,
    request: transport.request.bind(transport),
    setFocused, resident, preferences,
    dispose() {
      disposed = true;
      generation++;
      clearTimeout(timer);
      stop?.();
      attachments.dispose();
      resident.dispose();
      transport.dispose();
    },
    setTasksView(value: "board" | "list") {
      tasksView.set(value);
      void Storage.setItem("tasksView", value).catch(() => error.set("Cannot save the task view."));
    },
    setSendKey(value: "enter" | "commandEnter") {
      sendKey.set(value);
      void Storage.setItem("sendKey", value).catch(() => error.set("Cannot save the send shortcut."));
    },
    dismissed: (id: string) => hidden().includes(id),
    dismiss(id: string) {
      hidden.update(ids => [...ids, id]);
      void Storage.setItem("dismissedTasks", JSON.stringify(hidden())).catch(() => error.set("Cannot save dismissed tasks."));
    },
    complete: (id: string) => task(id, "complete"),
    resume: (id: string) => task(id, "continue"),
    discard: (id: string) => task(id, "discard"),
    cancelSchedule: (id: string) => post(id, "/schedules/" + encodeURIComponent(id) + "/cancel"),
    replyTask(task: TaskView) {
      show("Chat");
      draft.update(text => task.title + " (" + task.id + ")\n" + text);
    },
    openTask(id: string) {
      show("Tasks");
      revealTask.set(id);
    },
    answerInChat(item: FeedItem) {
      show("Chat");
      targetSeq.set(item.seq);
    },
    reply: (id: string) => replies()[id] ?? "",
    setReply(id: string, text: string) {
      replies.update(all => ({ ...all, [id]: text }));
    },
    decide(item: FeedItem, outcome: DecisionOutcome, text?: string) {
      const card = item.data;
      if (!card?.offers?.[outcome] || item.resolved) return;
      if (!state().openDecisions.some(open => open.seq === item.seq && open.data?.id === card.id)) return;
      if (outcome === "reply" && !card.offers.reply?.optional && !text?.trim()) return;
      // Approval is a direct user action. Never turn an ordinary chat message into approval.
      return run(card.id, async () => {
        await transport.request("POST", "/decisions/" + encodeURIComponent(card.id),
          { outcome, ...(outcome === "reply" ? { text: text?.trim() ?? "" } : {}) });
        receive({ type: "resolved", seq: item.seq });
        replies.update(all => ({ ...all, [card.id]: "" }));
      });
    },
    send() {
      const original = draft();
      const text = original.trim();
      const staged = attachments.staged();
      if (!attachments.ready() || (!text && !staged.length)) return;
      const body: SendBody = { text, ...(staged.length ? { attachments: staged.map(item => item.uploaded!.id) } : {}) };
      return run("send", async () => {
        draft.set("");
        attachments.staged.set([]);
        outgoing.set(text || staged.map(item => item.name).join(", "));
        try {
          await transport.request("POST", "/send", body);
        } catch (e) {
          if (original) draft.update(next => next ? original + "\n" + next : original);
          attachments.staged.update(next => [...staged, ...next]);
          throw e;
        } finally { outgoing.set(""); }
      });
    },
    loadEarlier() {
      const before = state().feed[0]?.seq;
      const currentGeneration = generation;
      if (!before || !showEarlier()) return;
      return run("earlier", async () => {
        const data = await transport.request<FeedPage>("GET", "/feed?before=" + before + "&limit=50");
        if (currentGeneration !== generation) return;
        state.update(current => ({ ...current, feed: mergeFeed(data.feed, current.feed) }));
        showEarlier.set(data.more);
      });
    },
  };
}
