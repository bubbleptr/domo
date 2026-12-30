// Keep in sync with daemon/src/infra/uploads.ts without bundling Node filesystem code.
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
// 256 KiB of base64. Wait for the helper's acknowledgement before sending the next frame.
export const FILE_CHUNK_BYTES = 192 * 1024;

export function isRasterImage(mime: string) {
  return ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mime);
}
