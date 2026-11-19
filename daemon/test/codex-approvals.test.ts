import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { commandCall, denyGuard, patchCall, permissionsCall } from "../src/codex/approvals.ts";

const WT = "/tmp/domo-spike/ws/tasks/t1";

function approvalRequest(fixture: string) {
  const lines = readFileSync(new URL(`./fixtures/codex/${fixture}`, import.meta.url), "utf8").split("\n").filter(Boolean);
  return lines.map((l) => JSON.parse(l)).find((m) => m.method === "item/commandExecution/requestApproval")!.params;
}

test("a verbatim re-issue under a new item id asks about the same call, so the user's grant matches it", () => {
  const first = approvalRequest("1-escalate-cancel.jsonl");
  const again = approvalRequest("2-reissue-accept.jsonl");
  expect(first.itemId).not.toBe(again.itemId);
  expect(commandCall(again, WT)).toEqual(commandCall(first, WT));
  // The model wrote `echo hi > …`; codex wrapped it in the user's shell. Showing the wrapped form back to the model
  // makes its re-issue wrap it twice, which matches no grant.
  expect(commandCall(first, WT)).toEqual({ tool: "bash", args: { command: "echo hi > /tmp/domo-spike/outside.txt" } });
});

test("only a plain shell wrapper is taken off; quoting inside it survives", () => {
  expect(commandCall({ command: String.raw`/bin/zsh -lc 'echo '\''hi'\'' && ls "a b"'` }, WT).args.command).toBe(`echo 'hi' && ls "a b"`);
  expect(commandCall({ command: String.raw`bash -c "printf %s \"x\""` }, WT).args.command).toBe(`printf %s "x"`);
  expect(commandCall({ command: "/bin/zsh -lc 'a' extra" }, WT).args.command).toBe("/bin/zsh -lc 'a' extra");
  expect(commandCall({ command: "python3 -c 'print(1)'" }, WT).args.command).toBe("python3 -c 'print(1)'");
});

test("a command's cwd counts only when it is not the workdir", () => {
  expect(commandCall({ command: "ls", cwd: `${WT}/` }, WT).args).toEqual({ command: "ls" });
  expect(commandCall({ command: "ls", cwd: "/elsewhere" }, WT).args).toEqual({ command: "ls", cwd: "/elsewhere" });
});

test("requested permissions are compared regardless of key or path order and of null fields", () => {
  const a = { network: null, fileSystem: { write: ["/b", "/a"], read: null, entries: [{ access: "write", path: { type: "path", path: "/a" } }] } };
  const b = { fileSystem: { entries: [{ path: { path: "/a", type: "path" }, access: "write" }], read: null, write: ["/a", "/b"] }, network: null };
  expect(commandCall({ command: "x", additionalPermissions: a }, WT)).toEqual(commandCall({ command: "x", additionalPermissions: b }, WT));
  expect(permissionsCall(a)).toEqual(permissionsCall(b));
  expect(permissionsCall(a)).not.toEqual(permissionsCall({ ...a, network: { enabled: true } }));
});

test("a patch is the same call only with the same files and the same content", () => {
  const add = { type: "add" };
  const one = patchCall([{ path: "b.ts", kind: add, diff: "+1" }, { path: `${WT}/a.ts`, kind: add, diff: "+2" }], WT);
  const same = patchCall([{ path: "a.ts", kind: add, diff: "+2" }, { path: "b.ts", kind: add, diff: "+1" }], WT);
  const edited = patchCall([{ path: "a.ts", kind: add, diff: "+2" }, { path: "b.ts", kind: add, diff: "+999" }], WT);
  expect(one).toEqual(same);
  expect(one.args.paths).toEqual([`${WT}/a.ts`, `${WT}/b.ts`]);
  expect(edited).not.toEqual(one);
});

test("anything naming a denied path, however spelled, is caught; other paths are not", () => {
  const touches = denyGuard([`${homedir()}/.domo`, "/w/.codex-home"]);
  expect(touches(WT, "cat ~/.domo/env")).toBe(true);
  expect(touches(WT, "cat $HOME/.domo/domo.db")).toBe(true);
  expect(touches(WT, `/bin/zsh -lc 'cp x ${homedir()}/.domo'`)).toBe(true);
  expect(touches(WT, { fileSystem: { write: ["/w/.codex-home/auth.json"] } })).toBe(true);
  expect(touches("/w/.codex-home", "ls")).toBe(true);
  expect(touches(WT, "cat ~/.domo-workspaces/x /w/.codex-homework")).toBe(false);
  expect(touches(WT, "echo hi > /tmp/domo-spike/outside.txt")).toBe(false);
});

test("a moved file's destination and every change's kind are part of the patch it approves", () => {
  const move = (to: string) => patchCall([{ path: "a.ts", kind: { type: "update", move_path: to }, diff: "" }], WT);
  expect(move("A.ts")).not.toEqual(move("B.ts"));
  expect(move("A.ts").args).toMatchObject({ paths: [`${WT}/a.ts`], moves: [{ from: `${WT}/a.ts`, to: `${WT}/A.ts` }] });
  const add = patchCall([{ path: "a.ts", kind: { type: "add" }, diff: "" }], WT);
  const del = patchCall([{ path: "a.ts", kind: { type: "delete" }, diff: "" }], WT);
  expect(add).not.toEqual(del);
  expect(add.args).not.toHaveProperty("moves");
});

test("relative paths are resolved against the cwd before the check", () => {
  const touches = denyGuard(["/home/u/.domo"]);
  expect(touches("/home/u/work", "/bin/sh -lc 'cat ../.domo/env'")).toBe(true);
  expect(touches("/home/u", "/bin/sh -lc 'cat .domo/env'")).toBe(true);
  expect(touches("/home/u", "ls .domo")).toBe(true);
  expect(touches("/home/u/work", "cat --file=../.domo/env")).toBe(true);
  expect(touches("/home/u/work", "/bin/sh -lc 'cat ../notes/env ./src/a.ts'")).toBe(false);
});

test("extra permissions that name nothing count as none", () => {
  expect(commandCall({ command: "ls", additionalPermissions: { network: null, fileSystem: { read: null, write: null } } }, WT).args).toEqual({ command: "ls" });
});
