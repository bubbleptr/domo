import type { ServerEvent } from "../../daemon/src/protocol.ts";

/** Newline-delimited JSON over one pair of private pipes. A stream keeps its id until cancelled. */
export type Command =
  | { op: "preferences" }
  | { op: "restart" | "log" }
  | { op: "workspace"; name: string }
  | { op: "request"; method: "GET" | "POST" | "PUT"; path: string; body?: unknown }
  | { op: "upload"; name: string; size: number; offset: number; data: string }
  | { op: "image" | "openImage"; uploadId: string }
  | { op: "artifact" | "openArtifact"; path: string }
  | { op: "openLink"; url: string }
  | { op: "subscribe"; focused: boolean }
  | { op: "cancel" };

export type Reply =
  | { type: "response"; value: unknown }
  | { type: "bytes"; data: string }
  | { type: "ready" }
  | { type: "event"; event: ServerEvent }
  | { type: "error"; status?: number; reason?: "busy" | "unmanaged" | "timeout" | "unavailable" | "open" };
