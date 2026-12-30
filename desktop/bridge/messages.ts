import type { ServerEvent } from "../../daemon/src/protocol.ts";

/** Newline-delimited JSON over one pair of private pipes. A stream keeps its id until cancelled. */
export type Command =
  | { op: "request"; method: "GET" | "POST" | "PUT"; path: string; body?: unknown }
  | { op: "subscribe"; focused: boolean }
  | { op: "cancel" };

export type Reply =
  | { type: "response"; value: unknown }
  | { type: "ready" }
  | { type: "event"; event: ServerEvent }
  | { type: "error"; status?: number };
