import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Attachment } from "../protocol.ts";

/** The largest file `POST /uploads` takes. */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_NAME = 120;
const ID = /^[0-9a-f]{16}$/;

/**
 * The last part of a client's file name, without control characters or leading dots (an upload's directory holds
 * one visible file; Finder may add its own dotfiles); `file` when nothing usable is left.
 */
export function safeName(raw: string): string {
  const base = (raw.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().replace(/^\.+/, "");
  if (base === "") return "file";
  if (base.length <= MAX_NAME) return base;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 && base.length - dot <= 16 ? base.slice(dot) : "";
  return base.slice(0, MAX_NAME - ext.length) + ext;
}

const mimeOf = (path: string) => Bun.file(path).type.split(";")[0]!;

/** An upload as domod keeps it: what clients see, and where it is on this machine (never sent). */
export type Stored = Attachment & { path: string };

/** What a client and a model are told of an upload. */
export const onWire = ({ path: _, ...a }: Stored): Attachment => a;

/**
 * Files the user attached to a message (`~/.domo/uploads/<id>/<name>`), one directory per upload so the name stays
 * as given. Only ids made here are read back; a path never comes from a client.
 */
export class Uploads {
  constructor(readonly dir: string) {}

  save(name: string, bytes: Uint8Array): Stored {
    if (bytes.length === 0) throw new Error("The file is empty.");
    if (bytes.length > MAX_UPLOAD_BYTES) throw new Error(`Files are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`);
    const id = Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex");
    const safe = safeName(name);
    mkdirSync(join(this.dir, id), { recursive: true, mode: 0o700 });
    const path = join(this.dir, id, safe);
    writeFileSync(path, bytes, { mode: 0o600 });
    return { id, name: safe, mime: mimeOf(path), size: bytes.length, path };
  }

  get(id: string): Stored | null {
    if (!ID.test(id)) return null;
    const dir = join(this.dir, id);
    if (!existsSync(dir)) return null;
    const name = readdirSync(dir).find((n) => !n.startsWith("."));
    if (name === undefined) return null;
    const path = join(dir, name);
    return { id, name, mime: mimeOf(path), size: statSync(path).size, path };
  }
}
