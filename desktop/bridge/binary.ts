import { FILE_CHUNK_BYTES, MAX_UPLOAD_BYTES } from "../src/fileLimits.ts";
import type { Command, Reply } from "./messages.ts";

// One upload at a time per window, in memory. Neither paths nor temporary files cross the pipe.
type Transfer = {
  id: number;
  name: string;
  bytes: Buffer<ArrayBuffer>;
  received: number;
  timeout: Timer;
};
let partial: Transfer | undefined;

export function cancelUpload(id?: number) {
  if (partial && (id === undefined || partial.id === id)) {
    clearTimeout(partial.timeout);
    partial = undefined;
  }
}

/** null asks the caller to acknowledge the chunk, a number is an HTTP-style error. */
export function acceptChunk(id: number, command: Extract<Command, { op: "upload" }>): Buffer<ArrayBuffer> | number | null {
  const { name, size, offset, data } = command;
  if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(offset) || offset < 0 || offset >= size) return 400;
  if (size > MAX_UPLOAD_BYTES) return 413;
  if (typeof name !== "string" || !name.trim() || name.length > 1024 || /[/\\\x00-\x1f]/.test(name)) return 400;
  if (typeof data !== "string" || data.length > FILE_CHUNK_BYTES * 4 / 3) return 400;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length !== Math.min(FILE_CHUNK_BYTES, size - offset) || bytes.toString("base64") !== data) return 400;
  if (!partial) {
    if (offset !== 0) return 400;
    if (size === bytes.length) return bytes;
    partial = { id, name, bytes: Buffer.alloc(size), received: 0, timeout: setTimeout(cancelUpload, 30_000) };
  }
  if (partial.id !== id) return 409;
  if (partial.name !== name || partial.bytes.length !== size || partial.received !== offset) return 400;
  partial.timeout.refresh();
  partial.bytes.set(bytes, offset);
  partial.received += bytes.length;
  if (partial.received < size) return null;
  const complete = partial.bytes;
  cancelUpload(id);
  return complete;
}

export function sendBinary(id: number, bytes: Uint8Array, mime: string, send: (id: number, reply: Reply) => void) {
  if (bytes.byteLength > MAX_UPLOAD_BYTES) return send(id, { type: "error", status: 413 });
  for (let offset = 0; offset < bytes.byteLength; offset += FILE_CHUNK_BYTES) {
    const data = Buffer.from(bytes.subarray(offset, offset + FILE_CHUNK_BYTES)).toString("base64");
    send(id, { type: "bytes", data });
  }
  send(id, { type: "response", value: { mime, size: bytes.byteLength } });
}

// Also enforce the cap for responses sent without a Content-Length header.
export async function readImage(response: Response) {
  if (!response.body || Number(response.headers.get("content-length")) > MAX_UPLOAD_BYTES) return null;
  let count = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of response.body) {
    count += chunk.byteLength;
    if (count > MAX_UPLOAD_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, count);
}
