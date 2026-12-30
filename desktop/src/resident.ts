import { effect, type InputRef, type NotificationsModule, platform, signal, Storage, windowSize } from "nsh";
import { Application, type GlobalShortcutModule, Menu, type WindowRef } from "nsh/desktop";
import type { ServerEvent } from "../../daemon/src/protocol.ts";
import { decoded, defaultSummon, type Preferences, readSummon, validShortcut } from "./preferences";

// Supplied only by Live.tsx. Headless tests can inject a local double, and a demo
// can never register a system shortcut or put a notification on the desktop.
export interface DesktopServices {
  notifications: Pick<NotificationsModule, "permission" | "requestPermission" | "show" | "on">;
  shortcuts: Pick<GlobalShortcutModule, "register" | "unregister">;
}

interface Actions {
  openLog?: () => void;
  restart?: () => void;
  reviewing(): boolean;
  openChat(): void;
  openSettings(): void;
  setFocused(value: boolean): void;
  error(message: string): void;
}

export function createResident(services: DesktopServices | undefined, actions: Actions) {
  let window: WindowRef | undefined;
  let composer: InputRef | undefined;
  let disposed = false;
  let focused = true;
  let focusEpoch = 0;
  let stopPress: (() => void) | undefined;
  let stopReopen: (() => void) | undefined;
  let prompting: Promise<string> | undefined;
  let registered = "";
  const sidebar = signal({ open: true, width: 192 });
  const narrow = () => windowSize().width < (actions.reviewing() ? 1100 : 730);
  const compact = () => !sidebar().open || narrow();
  const summon = signal(defaultSummon);
  const recording = signal(false);
  const busy = signal(true);
  const problem = signal("");

  function saveSidebar(open: boolean, width: number) {
    const next = { open, width: Math.round(Math.min(320, Math.max(160, width))) };
    sidebar.set(next);
    void Storage.setItem("sidebar", JSON.stringify(next)).catch(() => actions.error("Cannot save sidebar."));
  }

  function toggleSidebar() {
    if (!narrow()) saveSidebar(!sidebar().open, sidebar().width);
  }

  function focusChanged(next: boolean) {
    if (focused !== next) focusEpoch++;
    focused = next;
  }

  function hide() {
    // The hotkey may run again before the host sends the blur callback.
    actions.setFocused(false);
    window?.hide();
  }

  function revealChat() {
    if (disposed) return;
    // A pending permission prompt can resolve before AppKit confirms focus.
    focusEpoch++;
    actions.openChat();
    window?.focus();
    requestAnimationFrame(() => { if (!disposed) composer?.focus(); });
  }

  function toggleWindow() {
    if (recording() || disposed) return;
    if (focused) hide();
    else revealChat();
  }

  async function notify(event: Extract<ServerEvent, { type: "notify" }>) {
    if (!services || disposed || focused) return;
    const epoch = focusEpoch;
    try {
      const api = services.notifications;
      let permission: string = await api.permission();
      if (permission === "default" && !disposed && epoch === focusEpoch) {
        prompting ??= api.requestPermission().finally(() => { prompting = undefined; });
        permission = await prompting;
      }
      if (permission !== "granted" || disposed || epoch !== focusEpoch) return;
      await api.show({ id: event.id, title: event.title, body: event.body });
    } catch {
      // An unsigned app, denied permission or a system error must not interrupt SSE.
    }
  }

  async function change(next: typeof defaultSummon, initial = false) {
    if (!services || disposed || (busy() && !initial)) return;
    const key = next.enabled ? next.shortcut : "";
    if (!validShortcut(key)) {
      busy.set(false);
      problem.set("Include Control, Option or Command, or use a function key.");
      return;
    }
    const api = services.shortcuts;
    busy.set(true);
    try {
      if (key !== registered) {
        // Acquire first. A refused replacement leaves the existing shortcut working.
        if (key && !await api.register(key, toggleWindow)) {
          api.unregister(key);
          problem.set("Shortcut unavailable. Choose another key combination.");
          return;
        }
        if (disposed) {
          if (key) api.unregister(key);
          return;
        }
        if (registered) {
          try { api.unregister(registered); }
          catch (e) {
            if (key) api.unregister(key);
            throw e;
          }
        }
        registered = key;
      }
      summon.set(next);
      problem.set("");
      if (!initial) {
        await Storage.setItem("summon", JSON.stringify({ enabled: next.enabled, shortcut: next.shortcut || null }))
          .catch(() => problem.set("Cannot save the shortcut."));
      }
    } catch {
      problem.set("Could not register this shortcut.");
    } finally {
      busy.set(false);
    }
  }

  function restore(values: Preferences) {
    if (disposed) return;
    const panel = decoded(values.sidebar);
    if (typeof panel?.open === "boolean" && Number.isFinite(panel.width)) {
      sidebar.set({ open: panel.open, width: Math.round(Math.min(320, Math.max(160, panel.width))) });
    }
    const saved = readSummon(values.summon);
    summon.set(saved);
    if (services) void change(saved, true);
    else busy.set(false);
  }

  function attach(win: WindowRef) {
    window = win;
    // A background launch has no initial blur event. Ignore AppKit's hidden
    // placeholder before the first presentation so it cannot trigger alerts.
    let shown = false;
    effect(() => {
      const state = win.state();
      if (!state || (!shown && !state.visible)) return;
      shown = true;
      actions.setFocused(state.focused);
    });
    if (!services) return;
    try { stopPress = services.notifications.on("press", revealChat); }
    catch { /* Notification support is optional on development hosts. */ }
    stopReopen = Application.on("reopen", () => win.focus());
    Menu.setDockMenu([{ label: "Show Chat", onSelect: revealChat }]);
    Menu.setApplicationMenu([
      { label: "Domo", submenu: [
        { role: "about" }, { label: "Settings…", shortcut: "mod+,", onSelect: () => { win.focus(); actions.openSettings(); } },
        { role: "hide" }, { role: "hideOthers" }, { role: "showAll" }, { role: "quit" },
      ] },
      { label: "Edit", submenu: [
        { role: "undo" }, { role: "redo" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" },
      ] },
      { label: "View", submenu: [
        { label: "Show Chat", shortcut: "mod+1", onSelect: revealChat },
        { label: "Toggle Sidebar", shortcut: "mod+shift+b", onSelect: toggleSidebar },
        { role: "toggleFullScreen" },
      ] },
      ...(actions.openLog ? [{ label: "Domod", submenu: [
        { label: "Open domod log", onSelect: actions.openLog },
        ...(actions.restart ? [{ label: "Restart domod", onSelect: actions.restart }] : []),
      ] }] : []),
      { label: "Window", submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "close" }] },
    ]);
  }

  return {
    available: !!services, stayOpen: !!services && platform.os === "macos", attach,
    setComposer: (input?: InputRef) => { composer = input; },
    focusChanged, hide, revealChat, notify, restore, change, summon, recording, busy, problem,
    narrow, compact, sidebar, toggleSidebar,
    resize(size: number) { if (!compact()) saveSidebar(true, size); },
    dispose() {
      disposed = true;
      stopReopen?.();
      stopPress?.();
      if (registered) services?.shortcuts.unregister(registered);
    },
  };
}
