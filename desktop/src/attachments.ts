import { readFile, stat } from "fs/promises";
import { fileURLToPath } from "url";
import { Picker, signal, type PasteEvent, type PickedFile } from "nsh";
import type { Attachment } from "../../daemon/src/protocol.ts";
import { MAX_UPLOAD_BYTES } from "./fileLimits.ts";
import type { Transport } from "./transport.ts";

interface Staged {
  local: number;
  name: string;
  uploaded?: Attachment;
  failed?: boolean;
}

type Source = { file: File } | { uri: string };

function sizeError(size: number) {
  return size > MAX_UPLOAD_BYTES ? "Files are limited to 20 MB." : size === 0 ? "The file is empty." : null;
}

// NSH grants the exact file on a paste or drop. Do not grant a filesystem root
// and never send the URI to the bridge or daemon.
async function readSelection(source: Source, name: string) {
  if ("file" in source) return source.file;
  const metadata = await stat(source.uri);
  if (!metadata.isFile() || sizeError(metadata.size)) throw Error("Cannot attach this file.");
  // The native file drop sends a URL, not a File. Match the daemon's raster
  // media types in the in-memory demo as well.
  const ext = name.split(".").at(-1)?.toLowerCase();
  const type = ext && ["png", "webp", "gif", "jpg", "jpeg"].includes(ext)
    ? "image/" + (ext === "jpg" ? "jpeg" : ext) : "application/octet-stream";
  return new File([await readFile(source.uri)], name, { type });
}

export function createAttachments(transport: Transport, report: (message: string) => void) {
  const staged = signal<Staged[]>([]);
  const sources = new Map<number, Source>();
  let nextId = 0;
  let active: { local: number; controller: AbortController } | undefined;
  let uploads = Promise.resolve();
  let images = Promise.resolve();
  let disposed = false;

  function replace(entry: Staged) {
    staged.update(all => all.map(item => item.local === entry.local ? entry : item));
  }

  // Serialize uploads. Only one file consumes the helper's bounded buffer, and
  // a user can take one out of the queue without affecting any other file.
  function schedule(local: number, name: string) {
    uploads = uploads.then(async () => {
      const source = sources.get(local);
      if (!source) return;
      const controller = new AbortController();
      active = { local, controller };
      try {
        const file = await readSelection(source, name);
        if (controller.signal.aborted) return;
        if (sizeError(file.size)) throw Error("Cannot attach this file.");
        const uploaded = await transport.upload(file, controller.signal);
        if (controller.signal.aborted) return;
        sources.delete(local);
        replace({ local, name: uploaded.name, uploaded });
      } catch {
        if (controller.signal.aborted) return;
        replace({ local, name, failed: true });
        report("Could not attach " + name + ". Check the connection and select a non-empty file up to 20 MB.");
      } finally {
        active = undefined;
      }
    });
  }

  function queue(name: string, source: Source) {
    if (disposed) return;
    const local = ++nextId;
    sources.set(local, source);
    staged.update(all => [...all, { local, name }]);
    schedule(local, name);
  }

  function files(selected: PickedFile[], uris: string[] = []) {
    for (const { file, name, size } of selected) {
      const problem = sizeError(size);
      if (!file || problem) report(problem || "Could not read " + name + ".");
      else queue(name, { file });
    }
    for (const uri of uris) {
      try {
        const path = fileURLToPath(uri);
        const name = path.split(/[\\/]/).pop();
        if (!name) throw Error("Not a file.");
        queue(name, { uri: path });
      } catch { report("Only local files can be attached."); }
    }
  }

  return {
    staged,
    ready: () => staged().every(item => !!item.uploaded),
    async pick() {
      try { files(await Picker.pickFiles({ multiple: true, maxSize: MAX_UPLOAD_BYTES })); }
      catch { report("Could not open the file picker."); }
    },
    paste(event: PasteEvent) {
      if (event.tooLarge.length) report("Files are limited to 20 MB.");
      files(event.files.map(file => ({ file, name: file.name, size: file.size, type: file.type, status: "read" })), event.uris);
    },
    drop(event: { files: PickedFile[]; uris: string[] }) {
      files(event.files, event.uris);
    },
    remove(local: number) {
      sources.delete(local);
      if (active?.local === local) active.controller.abort();
      staged.update(all => all.filter(item => item.local !== local));
    },
    retry(entry: Staged) {
      if (!entry.failed) return;
      replace({ local: entry.local, name: entry.name });
      schedule(entry.local, entry.name);
    },
    image(id: string, signal: AbortSignal) {
      const result = images.then(() => transport.image(id, signal));
      images = result.then(() => {}, () => {});
      return result;
    },
    async open(id: string) {
      try { await transport.openImage?.(id); }
      catch { report("Could not open this image in Preview."); }
    },
    dispose() {
      disposed = true;
      sources.clear();
      active?.controller.abort();
    },
  };
}
