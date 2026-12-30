import { expect, open, test } from "nsh/test";
import { feedback, parseTable, rowAnchor, sortedRows } from "./data";

const desktop = { width: 1060, height: 760, platform: "macos" } as const;
const openDoc = "id:artifact:1:0";

test("CSV, TSV, object rows and explicit columns keep source coordinates across sorts", () => {
  const table = parseTable('Name,Cost\r\n"Pens, ""blue""","$2,400"\r\n"Two\nlines",9\r\nTape,9', "cost.csv");
  expect(table.rows[0][0]).toBe('Pens, "blue"');
  expect(table.rows[1][0]).toBe("Two\nlines");
  expect(sortedRows(table, 1, true)).toEqual([1, 2, 0]);
  expect(sortedRows(table, 1, false)).toEqual([0, 1, 2]);
  expect(rowAnchor(table, new Set([2, 0])).anchor).toBe("Rows 1, 3");
  expect(parseTable("A\tB\nOne\tTwo", "t.tsv").rows[0][1]).toBe("Two");
  expect(parseTable('[{"a":12},{"b":false}]', "t.json").rows).toEqual([["12", ""], ["", "false"]]);
  expect(parseTable('{"columns":["a"],"rows":[["b"]]}', "t.json").rows).toEqual([["b"]]);
  expect(() => parseTable('a,b\n"broken', "t.csv")).toThrow();
});

test("multiple notes retain their quote and version in the wire body without local offsets", () => {
  const item = { label: "Plan", path: "plan-v2.md", id: "art:plan", rev: 2 };
  const notes = [{ quote: "Final", body: "New", start: 0 }, { quote: "draft", body: "Ready" }];
  const sent = feedback(item, "", notes);
  expect(sent.artifactRef?.comments).toEqual([{ quote: "Final", body: "New" }, notes[1]]);
  expect(sent.artifactRef?.anchor).toBe("2 inline comments");
  expect(sent.artifactRef?.rev).toBe(2);
  expect(sent.text.includes("Ready")).toBe(true);
});

test("switching revisions keeps feedback local to a snapshot, including after a failed send", async () => {
  const app = await open("./ReviewScene.tsx", { ...desktop, host: { params: { fail: true } } });
  await app.press(openDoc);
  await app.waitFor("text:First draft");
  await app.type("id:artifact-feedback", "Please revise");
  await app.press("id:revision:2");
  await app.waitFor("text:Final draft");
  expect(app.value("id:artifact-feedback")).toBe("");
  await app.press("id:revision:1");
  await app.press("id:artifact-send");
  await app.waitFor("text:Try again");
  expect(app.value("id:artifact-feedback")).toBe("Please revise");
  await app.press("id:artifact-send");
  await app.waitFor("id:reference:2");
  expect(app.value("id:artifact-feedback")).toBe("");
  await app.press("id:stage-close");
  await app.press("id:reference:2");
  await app.waitFor("text:First draft");
});

test("the narrow table overlay sends selected source rows and can be reopened from chat", async () => {
  const app = await open("./ReviewScene.tsx", { ...desktop, width: 720 });
  await app.press("id:artifact:1:2");
  await app.waitFor("id:artifact-table");
  await app.press("id:row:1");
  await app.waitFor("text:1 row selected · 2 total");
  await app.type("id:artifact-feedback", "Explain");
  await app.press("id:artifact-send");
  await app.press("id:stage-close");
  await app.waitFor("id:reference:2");
  expect(app.texts("id:reference:2")).toContain("Costs · Row 2");
  await app.press("id:reference:2");
  await app.waitFor("id:artifact-table");
});

test("a missing snapshot can be closed without destroying the chat draft", async () => {
  const app = await open("./ReviewScene.tsx", desktop);
  await app.type("id:composer", "In progress");
  await app.press("id:artifact:1:3");
  await app.waitFor("id:stage-close");
  expect(app.texts().some(line => line.includes("Cannot preview"))).toBe(true);
  await app.press("id:stage-close");
  expect(app.value("id:composer")).toBe("In progress");
});

test("keyboard comments validate their quote, persist through editing, and clear only on success", async () => {
  const app = await open("./ReviewScene.tsx", desktop);
  await app.press(openDoc);
  await app.waitFor("id:note-add");
  await app.press("id:note-add");
  await app.type("id:note-quote", "Other");
  await app.waitFor("text:Quote not found in this version.");
  await app.clear("id:note-quote");
  await app.type("id:note-quote", "First");
  await app.type("id:note-body", "Use latest");
  await app.press("id:note-save");
  await app.press("id:note-edit:0");
  await app.press("id:revision:2");
  await app.press("id:revision:1");
  await app.waitFor("id:note-body");
  expect(app.value("id:note-body")).toBe("Use latest");
  await app.press("id:note-save");
  await app.press("id:artifact-send");
  await app.waitFor("id:reference:2");
  expect(app.shows("id:note-edit:0")).toBe(false);
});
