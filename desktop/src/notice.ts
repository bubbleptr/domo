import type { TextViewInline } from "nsh/base";

// Preserve the notice as selectable plain text, including punctuation. Only
// explicit web addresses become links, never Markdown or remote images.
export function noticeText(body: string) {
  const parts: TextViewInline[] = [];
  let cursor = 0;
  for (const match of body.matchAll(/\bhttps?:\/\/[^\s"'`<>，。；：！？、（）【】《》“”‘’]+/gi)) {
    let brackets = 0;
    let parens = 0;
    let end = 0;
    for (let i = 0; i < match[0].length; i++) {
      const c = match[0][i]!;
      if (c === "(") parens++;
      if (c === "[") brackets++;
      if (c === ")" && --parens < 0 || c === "]" && --brackets < 0 || ".,;:!?…}".includes(c)) continue;
      end = i + 1;
    }
    const url = match[0].slice(0, end);
    if (url.endsWith("://")) continue;
    if (cursor < match.index) parts.push({ type: "text", text: body.slice(cursor, match.index) });
    parts.push({ type: "link", url, content: [{ type: "text", text: url }] });
    cursor = match.index + end;
  }
  if (cursor < body.length) parts.push({ type: "text", text: body.slice(cursor) });
  return parts;
}
