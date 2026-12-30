import type { Attachment, ServerEvent } from "../../daemon/src/protocol.ts";

/** One client per window. Subscribe opens the stream before the snapshot is requested. */
export interface Transport {
  upload(file: File, signal: AbortSignal): Promise<Attachment>;
  image(id: string, signal: AbortSignal): Promise<Blob>;
  openImage?(id: string): Promise<void>;
  artifact?(path: string, signal: AbortSignal): Promise<Blob>;
  openArtifact?(path: string): Promise<void>;
  request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T>;
  subscribe(
    focused: boolean,
    onEvent: (event: ServerEvent) => void,
    onClose: (error: Error) => void,
  ): Promise<() => void>;
  dispose(): void;
}
