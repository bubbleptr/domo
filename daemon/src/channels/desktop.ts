import type { Origin } from "../domain/task.ts";
import type { FeedItem } from "../protocol.ts";
import type { Adapter } from "./router.ts";

export type Notifier = (title: string, body: string) => Promise<void>;

/** A macOS notification through `osascript`; elsewhere `notify-send` if it exists. */
export const systemNotifier: Notifier = async (title, body) => {
  const text = body.length > 200 ? `${body.slice(0, 197)}...` : body;
  const cmd =
    process.platform === "darwin"
      ? ["osascript", "-e", `display notification ${JSON.stringify(text)} with title ${JSON.stringify(title)}`]
      : ["notify-send", title, text];
  try {
    await Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" }).exited;
  } catch {
    // No notifier on this system: the feed still has the message.
  }
};

/**
 * The desktop window. Every item reaches it through the feed's event stream already; this adapter only decides
 * whether to raise a system notification: not while a focused window is connected (spec §3.2).
 */
export class DesktopAdapter implements Adapter {
  readonly channel = "desktop";
  private focused = 0;

  constructor(private readonly notify: Notifier = systemNotifier) {}

  /** Counts a connected client while it is focused; returns what un-counts it. */
  attach(focused: boolean): () => void {
    if (!focused) return () => {};
    this.focused++;
    let done = false;
    return () => {
      if (!done) this.focused--;
      done = true;
    };
  }

  get hasFocusedClient(): boolean {
    return this.focused > 0;
  }

  async message(text: string, _origin: Origin): Promise<void> {
    if (!this.hasFocusedClient) await this.notify("Domo", text);
  }

  async card(item: FeedItem, _origin: Origin): Promise<void> {
    if (!this.hasFocusedClient) {
      const title = item.data?.evidence.kind === "receipt" ? "Domo · ready to deliver" : "Domo · needs you";
      await this.notify(title, item.body);
    }
  }
}
