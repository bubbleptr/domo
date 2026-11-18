import { expect, test } from "bun:test";
import { keyboardFor, parseButton, toTelegram } from "../src/channels/telegram.ts";
import type { FeedItem } from "../src/protocol.ts";

test("every button a card gets reads back to the action it stands for", () => {
  const approval = { kind: "approval", data: { callId: "toolu_01", kind: "approval" } } as FeedItem;
  const receipt = { kind: "receipt", data: { taskId: "task:8f3a1c2b" } } as FeedItem;
  const buttons = [...keyboardFor(approval), ...keyboardFor(receipt)].flat().map((b) => parseButton(b.callback_data));
  expect(buttons).toEqual([
    { kind: "answer", callId: "toolu_01", verdict: "approve" },
    { kind: "answer", callId: "toolu_01", verdict: "deny" },
    { kind: "act", taskId: "task:8f3a1c2b", action: "merge" },
    { kind: "act", taskId: "task:8f3a1c2b", action: "discard" },
  ]);
  expect(parseButton("t:task:1:rm -rf")).toBeNull();
});

test("Markdown is escaped for MarkdownV2, code blocks survive, and long text is cut", () => {
  expect(toTelegram("1.8s (ok)!")).toBe("1\\.8s \\(ok\\)\\!");
  expect(toTelegram("run:\n```\nbun test\n```")).toBe("run:\n```\nbun test\n```");
  expect(toTelegram("x".repeat(5000)).length).toBeLessThan(3700);
});
