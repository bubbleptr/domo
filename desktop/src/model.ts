import { batch, computed, effect, signal, Storage } from "nsh";
import type {
  DecisionOutcome, FeedItem, FeedPage, SendBody, ServerEvent, StateSnapshot, TaskView,
} from "../../daemon/src/protocol.ts";
import { composerEcho, mergeFeed, reconcile, reduce, replay, snapshot } from "./state";
import { createConfiguration } from "./configuration";
import { createAttachments } from "./attachments";
import { createReview } from "./review/controller";
import { decoded, loadPreferences, type Preferences } from "./preferences";
import { createResident, type DesktopServices } from "./resident";
import type { Transport } from "./transport";

export const pages = ["Chat", "Inbox", "Tasks", "Schedules", "Agents"] as const;
export type Page = typeof pages[number];
export type Model = ReturnType<typeof createModel>;
const WINDOW_SIZE = 200;
const PAGE_SIZE = 50;
type Outgoing = { id: number; after: number; body: SendBody; label: string };

export function createModel(transport: Transport, demo: boolean, services?: DesktopServices) {
  const state = signal(snapshot({ feed: [], typing: "", tasks: [] }));
  const selected = signal("all");
  const currentProject = computed(() => state().projects?.find(p => p.id === selected() && p.status === "active"));
  const unassigned = signal(false);
  function selectProject(id: string) {
    targetSeq.set(null);
    unassigned.set(false);
    selected.set(id);
  }
  const historicalTask = signal<TaskView | null>(null);
  const visibleTasks = computed(() => {
    const { projects, tasks: snapshotTasks } = state();
    const extra = historicalTask();
    const tasks = extra && !snapshotTasks.some(t => t.id === extra.id) ? [...snapshotTasks, extra] : snapshotTasks;
    const project = currentProject();
    if (project) return tasks.filter(t => t.projectId === project.id);
    return projects && unassigned() ? tasks.filter(t => !t.projectId) : tasks;
  });
  const chatSupported = () => !currentProject() || !!state().projectStreams;
  const connection = signal<"connecting" | "online" | "offline">("connecting");
  const page = signal<Page>("Chat");
  const settings = signal(false);
  const configuration = createConfiguration(transport);
  const error = signal("");
  const replies = signal<Record<string, string>>({});
  const pending = signal(new Set<string>());
  const hidden = signal<string[]>([]);
  const tasksView = signal<"board" | "list">("board");
  const revealTask = signal<string | null>(null);
  const targetSeq = signal<number | null>(null);
  const target = () => state().openDecisions.find(item => item.seq === targetSeq() && item.projectId === chat().id);
  const sendKey = signal<"enter" | "commandEnter">("enter");
  // Each scope owns its asynchronous work. A later picker change must not redirect
  // a file picker, a failed send, a preview draft or a delayed history response.
  function createChat(id?: string) {
    const failure = signal("");
    const attachments = createAttachments(transport, message => failure.set(message));
    const message = (body: SendBody): SendBody => id ? { ...body, projectId: id } : body;
    const key = (action: string) => id ? id + "/" + action : action;
    const review = createReview(transport, (action, job) => {
      if (action.startsWith("review:") && (!reviewSupported() || currentProject()?.id !== id)) return Promise.resolve();
      return run(key(action), job, failure);
    }, source => {
      const task = source?.taskId && (state().tasks.find(t => t.id === source.taskId)
        ?? (historicalTask()?.id === source.taskId ? historicalTask() : null));
      return task ? task.projectId : source?.projectId;
    });
    const stream = () => id ? state().projectStreams?.[id] : state();
    return { id, key, message, failure, review, attachments, draft: signal(""), stream,
      thinking: signal(false), waitTimer: undefined as number | undefined, replyVersion: 0,
      floor: signal<number | null>(null), more: signal(false), feed: signal<FeedItem[]>([]),
      loading: signal(false), loaded: 0, contiguous: false, failed: signal<number | null>(null) };
  }
  const global = createChat();
  const chats = new Map<string, ReturnType<typeof createChat>>();
  const chat = computed(() => {
    const id = currentProject()?.id;
    if (!id) return global;
    if (!chats.has(id)) chats.set(id, createChat(id));
    return chats.get(id)!;
  });
  function reviewSupported(): boolean {
    return !chat().review.projectId() || !!state().projectStreams;
  }
  const history = computed(() => {
    const scope = chat();
    if (!scope.id) return state().feed.filter(item => !item.projectId);
    if (!chatSupported()) return [];
    return scope.feed();
  });
  const firstVisible = computed(() => {
    const feed = history();
    const seq = chat().floor();
    return seq === null ? Math.max(0, feed.length - WINDOW_SIZE) : Math.max(0, feed.findIndex(item => item.seq >= seq));
  });
  const visibleFeed = computed(() => history().slice(firstVisible()));
  const showEarlier = () => chat().more() || firstVisible() > 0;
  let outgoingId = 0;
  const outgoing = signal<Outgoing[]>([]);
  const busy = (id: string) => pending().has(id);
  const online = () => connection() === "online";
  let focused = true;
  let generation = 0;
  let stop: (() => void) | undefined;
  let timer: number | undefined;
  let delay = 500;
  let disposed = false;
  const connected = signal(0);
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
    reviewing: () => !!chat().review.active(),
    setFocused, openChat() { settings.set(false); chat().review.open(null); show("Chat"); },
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

  function stopWaiting(scope: typeof global) {
    scope.replyVersion++;
    clearTimeout(scope.waitTimer);
    scope.thinking.set(false);
  }
  function resetWaiting() {
    stopWaiting(global);
    for (const scope of chats.values()) stopWaiting(scope);
  }
  function acknowledge(item: FeedItem) {
    if (item.kind !== "user") return;
    const match = outgoing().find(entry => item.seq > entry.after && composerEcho(entry.body, item));
    if (match) outgoing.update(all => all.filter(entry => entry !== match));
  }
  function pruneReplies() {
    const open = new Set(state().openDecisions.map(item => item.data?.id));
    replies.update(all => Object.fromEntries(Object.entries(all).filter(([id]) => open.has(id))));
    if (!target()) targetSeq.set(null);
  }
  function receive(event: ServerEvent) {
    if (event.type === "feed" && event.item.artifacts) {
      global.review.incoming(event.item.artifacts);
      if (event.item.projectId) chats.get(event.item.projectId)?.review.incoming(event.item.artifacts);
    }
    if (event.type === "notify") { void resident.notify(event); return; }
    const next = reduce(state(), event);
    if (next === state()) return;
    if (event.type === "feed") {
      acknowledge(event.item);
      const scope = event.item.projectId && chats.get(event.item.projectId);
      // A scope not yet refreshed on this connection may have missed events.
      // Don't mistake a single new SSE row for overlap with its old history.
      if (scope && scope.loaded === generation) scope.feed.update(feed => mergeFeed(feed, [event.item]));
    }
    if (event.type === "typing" || event.type === "typing_end" || (event.type === "activity" && !event.label)
      || (event.type === "feed" && event.item.kind === "domo")) {
      const id = event.type === "feed" ? event.item.projectId : event.projectId;
      const scope = id ? chats.get(id) : global;
      if (scope) stopWaiting(scope);
    }
    state.set(next);
    if (event.type === "resolved") {
      for (const scope of chats.values()) scope.feed.update(feed => feed.map(item =>
        item.seq === event.seq ? { ...item, resolved: true } : item));
      pruneReplies();
    }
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
      resetWaiting();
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
        const previous = state().feed.at(-1)?.seq ?? 0;
        for (const item of data.feed) if (item.seq > previous) acknowledge(item);
        resetWaiting();
        global.failed.set(null);
        state.set(next);
        if (next.feed.length === data.feed.length) {
          global.more.set(data.feed.length >= WINDOW_SIZE);
          if (global.floor() !== null && !next.feed.some(item => item.seq === global.floor())) global.floor.set(null);
        }
        buffering = false;
        for (const event of replay(data, queue)) receive(event);
        pruneReplies();
        if (data.setupRequired && !inSetup) show("Agents");
        if (!data.setupRequired && inSetup) {
          configuration.restartRequired.set(false);
          settings.set(false);
          show("Chat");
        }
        connection.set("online");
        connected.set(current);
        delay = 500;
      });
    } catch { lost(); }
  }

  async function run(id: string, job: () => Promise<void>, failure = error) {
    if (busy(id)) return;
    if (!online()) return failure.set("Waiting for domod. Try again once connected.");
    pending.update(ids => new Set(ids).add(id));
    failure.set("");
    try { await job(); }
    catch (e) { failure.set(e instanceof Error ? e.message : "Request failed. Please try again."); }
    finally {
      pending.update(ids => {
        const next = new Set(ids);
        next.delete(id);
        return next;
      });
    }
  }

  async function fetchHistory(scope: ReturnType<typeof createChat>, before?: number) {
    const current = generation;
    const highWater = Math.max(state().feed.at(-1)?.seq ?? 0, scope.feed().at(-1)?.seq ?? 0);
    // Until a head request succeeds, SSE can extend the cache across an unknown gap.
    const contiguous = scope.contiguous;
    if (!before) scope.contiguous = false;
    const filter = scope.id ? `projectId=${scope.id}&` : state().projectStreams ? "scope=global&" : "";
    const query = filter + (before ? `before=${before}&` : "") + `limit=${PAGE_SIZE}`;
    scope.loading.set(true);
    scope.failed.set(null);
    try {
      const data = await transport.request<FeedPage>("GET", "/feed?" + query);
      if (current !== generation) return;
      if (scope.id) {
        const open = new Set(state().openDecisions.map(item => item.seq));
        const items = data.feed.filter(item => item.projectId === scope.id);
        for (const item of items) acknowledge(item);
        // Keep older pages across a reconnect only with a contiguous overlap.
        const cached = scope.feed();
        const overlap = before !== undefined || (contiguous && cached.some(item => item.seq <= highWater && item.seq === items[0]?.seq));
        const keep = overlap ? cached : cached.filter(item => item.seq > highWater);
        scope.feed.set(mergeFeed(keep, items).map(item =>
          item.kind === "decision" && !open.has(item.seq) ? { ...item, resolved: true } : item));
        if (!overlap) scope.floor.set(null);
        if (before || !overlap || cached[0]?.seq === items[0]?.seq) scope.more.set(data.more);
        scope.contiguous = true;
      } else {
        state.update(s => ({ ...s, feed: mergeFeed(data.feed, s.feed) }));
        scope.more.set(data.more);
      }
      if (before) scope.floor.set((scope.id ? scope.feed() : state().feed)[0]?.seq ?? null);
    } catch {
      if (current === generation) scope.failed.set(before ?? 0);
    } finally {
      if (current === generation) scope.loading.set(false);
    }
  }
  effect(() => {
    const current = connected();
    const scope = chat();
    if (page() !== "Chat" || !online() || !chatSupported() || current !== generation || scope.loaded === current) return;
    scope.loaded = current;
    if (scope.id) void fetchHistory(scope);
    else scope.loading.set(false);
  });

  function show(next: Page) {
    page.set(next);
    historicalTask.set(null);
    revealTask.set(null);
    targetSeq.set(null);
  }
  const post = (id: string, path: string) => run(id, async () => {
    await transport.request("POST", path, {});
  });
  const task = (id: string, action: string) => post(id, "/tasks/" + encodeURIComponent(id) + "/" + action);

  return {
    serviceBusy, serviceMessage, restart, openLog, openWorkspace,
    configuration, demo, state, connection, online, connect, page, show, settings, error, busy, revealTask,
    target, visibleFeed, showEarlier, run, tasksView, sendKey, chat, chatSupported, reviewSupported,
    get review() { return chat().review; },
    get attachments() { return chat().attachments; },
    outgoing: () => outgoing().filter(entry => entry.body.projectId === chat().id),
    currentProject, selectProject, visibleTasks, unassigned,
    request: transport.request.bind(transport),
    openLink(url: string) {
      if (url.startsWith("#")) return;
      if (!transport.openLink) return error.set("Opening links is unavailable in the demo.");
      void transport.openLink(url).catch(() => error.set("Cannot open this link."));
    },
    setFocused, resident, preferences,
    dispose() {
      disposed = true;
      generation++;
      clearTimeout(timer);
      resetWaiting();
      stop?.();
      global.attachments.dispose();
      for (const scope of chats.values()) scope.attachments.dispose();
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
    assign(workItemId: string, projectId: string) {
      return run("assign:" + workItemId, async () => {
        await transport.request("POST", `/projects/${projectId}/assign`, { workItemId });
        // A very old task can be outside both the unassigned and destination windows.
        historicalTask.update(t => t?.workItemId === workItemId ? { ...t, projectId } : t);
      });
    },
    resume: (id: string) => task(id, "continue"),
    discard: (id: string) => task(id, "discard"),
    cancelSchedule: (id: string) => run(id, async () => {
      const response = await transport.request<{ cancelled: boolean }>("POST", "/schedules/" + encodeURIComponent(id) + "/cancel", {});
      if (response.cancelled) state.update(current => ({ ...current, schedules: current.schedules.filter(sc => sc.id !== id) }));
    }),
    replyTask(task: TaskView) {
      selectProject(task.projectId ?? "all");
      if (chat().id !== task.projectId) return;
      show("Chat");
      chat().draft.update(text => task.title + " (" + task.id + ")\n" + text);
    },
    openTask(id: string) {
      const reveal = (task: TaskView) => batch(() => {
        show("Tasks");
        if (!state().tasks.some(t => t.id === id)) historicalTask.set(task);
        if (!visibleTasks().some(t => t.id === id)) selectProject("all");
        revealTask.set(id);
      });
      const known = state().tasks.find(t => t.id === id);
      if (known) return reveal(known);
      const scope = chat();
      const current = generation;
      return run("open-task", async () => {
        const task = await transport.request<TaskView>("GET", "/task-views/" + id);
        if (current === generation && page() === "Chat" && scope === chat() && task.id === id) reveal(task);
      });
    },
    answerInChat(item: FeedItem) {
      batch(() => {
        selectProject(item.projectId ?? "all");
        if (item.seq < (visibleFeed()[0]?.seq ?? 0) && history().some(entry => entry.seq === item.seq)) chat().floor.set(item.seq);
        show("Chat");
        targetSeq.set(item.seq);
      });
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
        try {
          await transport.request("POST", "/decisions/" + encodeURIComponent(card.id),
            { outcome, ...(outcome === "reply" ? { text: text?.trim() ?? "" } : {}) });
        } catch (error) {
          if (state().openDecisions.some(open => open.seq === item.seq)) throw error;
          return; // An SSE resolution won the race against the failed HTTP response.
        }
        receive({ type: "resolved", seq: item.seq });
      });
    },
    send() {
      if (!chatSupported()) return;
      const scope = chat();
      const { draft, attachments } = scope;
      const original = draft();
      const text = original.trimEnd().replace(/^[\n\r]+/, "");
      const staged = attachments.staged();
      if (!attachments.ready() || (!text && !staged.length)) return;
      const body = scope.message({ text, ...(staged.length ? { attachments: staged.map(item => item.uploaded!.id) } : {}) });
      return run(scope.key("send"), async () => {
        draft.set("");
        attachments.staged.set([]);
        const version = scope.replyVersion;
        const entry = { id: ++outgoingId, after: state().feed.at(-1)?.seq ?? 0, body,
          label: text || staged.map(item => item.name).join(", ") };
        outgoing.update(all => [...all, entry]);
        try {
          await transport.request("POST", "/send", body);
          if (version === scope.replyVersion && !scope.stream()?.typing) {
            scope.thinking.set(true);
            clearTimeout(scope.waitTimer);
            scope.waitTimer = setTimeout(() => scope.thinking.set(false), 60_000);
          }
        } catch (e) {
          if (!outgoing().includes(entry)) return; // The server already echoed this message.
          outgoing.update(all => all.filter(other => other !== entry));
          if (original) draft.update(next => next ? original + "\n" + next : original);
          attachments.staged.update(next => [...staged, ...next]);
          throw e;
        }
      }, scope.failure);
    },
    loadEarlier() {
      const scope = chat();
      if (!online() || scope.loading() || !chatSupported()) return;
      if (scope.failed() !== null) return fetchHistory(scope, scope.failed() || undefined);
      if (firstVisible() > 0) return scope.floor.set(history()[Math.max(0, firstVisible() - PAGE_SIZE)]!.seq);
      // A full mixed snapshot can contain no global messages. Its oldest row
      // is still a safe cursor, including for older, mixed-only daemons.
      const before = scope.id ? history()[0]?.seq : state().feed[0]?.seq;
      if (before && showEarlier()) return fetchHistory(scope, before);
    },
  };
}
