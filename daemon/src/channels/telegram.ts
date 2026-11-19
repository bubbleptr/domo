import type { Origin } from "../domain/task.ts";
import type { DecisionCard, FeedItem } from "../protocol.ts";
import type { Adapter } from "./router.ts";

const LIMIT = 3500;

/** Escapes text for Telegram's MarkdownV2. */
export function escapeMarkdownV2(text: string): string {
  return text.replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, (c) => `\\${c}`);
}

/**
 * Standard Markdown to what a Telegram message can carry: fenced code kept as `pre`, the rest escaped, and anything
 * past the limit cut with a note (the full text stays in the desktop feed).
 */
export function toTelegram(markdown: string): string {
  const parts = markdown.split(/```[^\n]*\n?/);
  let out = parts.map((p, i) => (i % 2 === 1 ? "```\n" + p.replace(/[`\\]/g, (c) => `\\${c}`) + "```" : escapeMarkdownV2(p))).join("");
  if (out.length > LIMIT) out = `${out.slice(0, LIMIT)}\n${escapeMarkdownV2("… (cut; the full text is in the Domo window)")}`;
  return out;
}

type Button = { text: string; callback_data: string };

/** The inline keyboard for a decision card, drawn from `card.offers.approve` and `card.offers.deny`. */
export function keyboardFor(item: FeedItem): Button[][] {
  if (item.kind !== "decision" || !item.data) return [];
  const card = item.data as DecisionCard;
  const row: Button[] = [];
  if (card.offers.approve) row.push({ text: card.offers.approve.label, callback_data: `d:${card.id}:approve` });
  if (card.offers.deny) row.push({ text: card.offers.deny.label, callback_data: `d:${card.id}:deny` });
  return row.length ? [row] : [];
}

export type ButtonAction = { kind: "decide"; id: string; outcome: "approve" | "deny" };

/** Reads a button's `callback_data` back; null for anything this adapter did not make. */
export function parseButton(data: string): ButtonAction | null {
  const m = /^d:(.+):(approve|deny)$/.exec(data);
  if (!m) return null;
  const [, id, outcome] = m as unknown as [string, string, "approve" | "deny"];
  return { kind: "decide", id, outcome };
}

export type TelegramInbound = {
  /** A message from the allowed chat. */
  text(text: string, origin: Origin): void;
  /** A button: `d:<id>:<outcome>`. */
  button(data: string): Promise<void>;
};

/**
 * A Telegram bot as an IM adapter. Only the configured chat is listened to; its messages are trusted as the user's.
 * Long-polls `getUpdates`; `fetch` is injectable for tests.
 */
export class TelegramAdapter implements Adapter {
  readonly channel = "telegram";
  private offset = 0;
  private stopped = false;

  constructor(
    private readonly token: string,
    private readonly chatId: string,
    private readonly http: typeof fetch = fetch,
  ) {}

  private async call(method: string, body: unknown): Promise<unknown> {
    const r = await this.http(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const j = (await r.json()) as { ok: boolean; result?: unknown; description?: string };
    if (!j.ok) throw new Error(`telegram ${method}: ${j.description ?? r.status}`);
    return j.result;
  }

  async message(text: string, origin: Origin): Promise<void> {
    await this.call("sendMessage", { chat_id: origin.replyTo ?? this.chatId, text: toTelegram(text), parse_mode: "MarkdownV2" });
  }

  async card(item: FeedItem, origin: Origin): Promise<void> {
    const keyboard = keyboardFor(item);
    await this.call("sendMessage", {
      chat_id: origin.replyTo ?? this.chatId,
      text: toTelegram(item.body),
      parse_mode: "MarkdownV2",
      ...(keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    });
  }

  /** Long-polls until `stop()`. */
  async listen(inbound: TelegramInbound, log: (line: string) => void): Promise<void> {
    while (!this.stopped) {
      try {
        const updates = (await this.call("getUpdates", { offset: this.offset, timeout: 30 })) as TgUpdate[];
        for (const u of updates) {
          this.offset = u.update_id + 1;
          await this.handle(u, inbound);
        }
      } catch (err) {
        log(`telegram: ${err instanceof Error ? err.message : String(err)}`);
        await Bun.sleep(5_000);
      }
    }
  }

  async handle(u: TgUpdate, inbound: TelegramInbound): Promise<void> {
    const chat = String(u.message?.chat.id ?? u.callback_query?.message?.chat.id ?? "");
    if (chat !== this.chatId) return;
    if (u.message?.text) inbound.text(u.message.text, { channel: this.channel, replyTo: chat });
    if (u.callback_query?.data) {
      await inbound.button(u.callback_query.data);
      await this.call("answerCallbackQuery", { callback_query_id: u.callback_query.id }).catch(() => {});
    }
  }

  stop(): void {
    this.stopped = true;
  }
}

export type TgUpdate = {
  update_id: number;
  message?: { chat: { id: number | string }; text?: string };
  callback_query?: { id: string; data?: string; message?: { chat: { id: number | string } } };
};
