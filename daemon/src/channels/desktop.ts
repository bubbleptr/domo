import type { Origin } from "../domain/task.ts";
import type { FeedItem } from "../protocol.ts";
import type { Adapter } from "./router.ts";

/** Hands a notification to the connected windows (a `notify` event on the stream). */
export type Notifier = (title: string, body: string) => void;

/**
 * The desktop window. Every item reaches it through the feed's event stream already; this adapter only decides
 * whether the window should raise a system notification: not while a focused window is connected (spec §3.2).
 * Domo.app posts it; with no window running there is nobody to notify, and the feed keeps everything.
 */
export class DesktopAdapter implements Adapter {
  readonly channel = "desktop";
  private focused = 0;

  constructor(private readonly notify: Notifier) {}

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
    this.notice("Domo", text);
  }

  async card(item: FeedItem, _origin: Origin): Promise<void> {
    if (!this.hasFocusedClient) {
      const title = item.data?.evidence.kind === "receipt" ? "Domo · ready to deliver" : "Domo · needs you";
      this.notify(title, item.body);
    }
  }

  /** A notification outside the conversation, such as a task that finished on its own. */
  notice(title: string, body: string): void {
    if (!this.hasFocusedClient) this.notify(title, body);
  }
}
