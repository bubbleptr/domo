// Exercise desktop transitions on the headless host without binding any OS shortcut
// or calling the NSH notification module.
import { host, Storage, type NotificationPress } from "nsh";
import { fixtureTransport } from "./fixture";
import { start } from "./shell";
import type { Transport } from "./transport";

const fixture = fixtureTransport();
const scenario = host.params.scenario;
const id = "review:example";
let press: ((value: NotificationPress) => void) | undefined;
const shortcuts = new Map<string, () => void>();
const transport: Transport = {
  ...fixture,
  async legacyPreferences() {
    await Storage.setItem("importAttempted", "1");
    return { theme: "warmPaper", sidebar: '{"open":true,"width":228}', tasksView: "list", unrelated: "ignored" };
  },
  async subscribe(focused, receive, lost) {
    const stop = await fixture.subscribe(focused, receive, lost);
    await Storage.setItem("focused", String(focused));
    receive({ type: "notify", id, title: "Review", body: "A task needs your review." });
    if (!focused && scenario === "notification") setTimeout(() => press?.({ id, action: null }), 300);
    return stop;
  },
};

start(transport, false, {
  shortcuts: {
    async register(chord, onPress) {
      if (chord === "ctrl+shift+j") return false;
      const initial = !shortcuts.size;
      shortcuts.set(chord, onPress);
      await Storage.setItem("registered", [...shortcuts.keys()].join(","));
      if (initial && scenario === "toggle") {
        setTimeout(() => shortcuts.get(chord)?.(), 300);
        setTimeout(() => shortcuts.get(chord)?.(), 600);
      }
      return true;
    },
    unregister(chord) {
      shortcuts.delete(chord);
      void Storage.setItem("registered", [...shortcuts.keys()].join(","));
    },
  },
  notifications: {
    on(_, listener) {
      press = listener;
      return () => { press = undefined; };
    },
    async permission() { return "default"; },
    async requestPermission() {
      await Storage.setItem("prompted", "1");
      // Resolve in the same turn as the summon, before AppKit reports focus.
      if (scenario === "summonDuringPrompt") shortcuts.values().next().value?.();
      if (scenario === "toggle") await new Promise(resolve => setTimeout(resolve, 500));
      return scenario === "denied" ? "denied" : "granted";
    },
    async show(notification) {
      await Storage.setItem("shown", JSON.stringify(notification));
      return true;
    },
  },
});
