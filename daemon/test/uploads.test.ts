import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { MAX_UPLOAD_BYTES, Uploads, onWire, safeName } from "../src/infra/uploads.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function uploads() {
  const dir = join(mkdtempSync(join(tmpdir(), "domo-uploads-")), "uploads");
  dirs.push(dirname(dir));
  return new Uploads(dir);
}

test("a file name keeps only its last part, without control characters, and never names a directory", () => {
  expect(safeName("../../etc/passwd")).toBe("passwd");
  expect(safeName("C:\\Users\\me\\shot 1.png")).toBe("shot 1.png");
  expect(safeName("a\u0000b\nc.txt")).toBe("abc.txt");
  expect(safeName(".env")).toBe("env");
  for (const empty of ["", ".", "..", "dir/", "  "]) expect(safeName(empty)).toBe("file");
  const long = safeName(`${"x".repeat(300)}.png`);
  expect(long.length).toBeLessThanOrEqual(120);
  expect(long.endsWith(".png")).toBe(true);
});

test("an upload is stored under its own id and read back by it", () => {
  const u = uploads();
  const a = u.save("../shot.png", new Uint8Array([1, 2, 3]));
  expect(onWire(a)).toEqual({ id: a.id, name: "shot.png", mime: "image/png", size: 3 });
  const kept = u.get(a.id)!;
  expect(relative(u.dir, kept.path)).toBe(join(a.id, "shot.png"));
  expect([...readFileSync(kept.path)]).toEqual([1, 2, 3]);
  expect(kept).toMatchObject(a);
  expect(u.save("log.txt", new TextEncoder().encode("hi")).mime).toBe("text/plain");
});

test("ids that aren't ours, empty files and files over the cap are refused", () => {
  const u = uploads();
  const a = u.save("a.txt", new Uint8Array([1]));
  for (const id of ["..", `../${a.id}`, `${a.id}/a.txt`, "0123456789abcdef", ""]) expect(u.get(id)).toBeNull();
  expect(() => u.save("empty.txt", new Uint8Array())).toThrow();
  expect(() => u.save("big.bin", new Uint8Array(MAX_UPLOAD_BYTES + 1))).toThrow();
  expect(existsSync(join(u.dir, "big.bin"))).toBe(false);
});

test("a file Finder leaves beside an upload doesn't change what the id names", () => {
  const u = uploads();
  const a = u.save("shot.png", new Uint8Array([1]));
  writeFileSync(join(u.dir, a.id, ".DS_Store"), "x");
  writeFileSync(join(u.dir, a.id, "..DS"), "x");
  expect(u.get(a.id)).toMatchObject(a);
});
