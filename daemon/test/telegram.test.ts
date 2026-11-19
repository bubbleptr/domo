import { expect, test } from "bun:test";
import { keyboardFor, parseButton, toTelegram } from "../src/channels/telegram.ts";
import type { DecisionCard, FeedItem } from "../src/protocol.ts";

const decisionItem = (card: DecisionCard): FeedItem => ({
  seq: 1,
  at: 0,
  kind: "decision",
  body: card.subject,
  data: card,
  origin: null,
  resolved: false,
});

test("every button a decision card gets uses its offered labels and reads back cleanly", () => {
  const call = decisionItem({
    id: "call:toolu_01",
    kind: "call",
    tag: "Approval",
    tone: "attention",
    subject: "Clean",
    agent: "coder-1",
    taskId: "task:11111111",
    repo: "app",
    offers: { approve: { label: "Allow" }, deny: { label: "Deny" } },
    chatSettles: false,
    evidence: { kind: "call", callKind: "approval", tool: "bash", args: {} },
  });
  const receipt = decisionItem({
    id: "receipt:task:8f3a1c2b:abcdef012345",
    kind: "receipt",
    tag: "Verified",
    tone: "pass",
    subject: "Fix",
    agent: "verifier",
    taskId: "task:8f3a1c2b",
    repo: "app",
    offers: { approve: { label: "Deliver" }, deny: { label: "Discard" }, reply: { label: "Send back…", optional: true } },
    chatSettles: true,
    evidence: { kind: "generic", summary: "ok" },
  });
  const question = decisionItem({
    id: "call:q1",
    kind: "call",
    tag: "Question",
    tone: "active",
    subject: "Question",
    agent: "coder-1",
    taskId: null,
    repo: null,
    offers: { reply: { label: "Send" } },
    chatSettles: true,
    evidence: { kind: "generic", summary: "Which?" },
  });
  expect(keyboardFor(question)).toEqual([]);
  const all = [...keyboardFor(call), ...keyboardFor(receipt)].flat();
  expect(all.map((b) => b.text)).toEqual(["Allow", "Deny", "Deliver", "Discard"]);
  for (const b of all) expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
  expect(all.map((b) => parseButton(b.callback_data))).toEqual([
    { kind: "decide", id: "call:toolu_01", outcome: "approve" },
    { kind: "decide", id: "call:toolu_01", outcome: "deny" },
    { kind: "decide", id: "receipt:task:8f3a1c2b:abcdef012345", outcome: "approve" },
    { kind: "decide", id: "receipt:task:8f3a1c2b:abcdef012345", outcome: "deny" },
  ]);
  expect(parseButton("d:task:1:rm -rf")).toBeNull();
  expect(parseButton("t:task:1:merge")).toBeNull();
});

test("Markdown is escaped for MarkdownV2, code blocks survive, and long text is cut", () => {
  expect(toTelegram("1.8s (ok)!")).toBe("1\\.8s \\(ok\\)\\!");
  expect(toTelegram("run:\n```\nbun test\n```")).toBe("run:\n```\nbun test\n```");
  expect(toTelegram("x".repeat(5000)).length).toBeLessThan(3700);
});
