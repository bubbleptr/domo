import type { ServerEvent } from "../../daemon/src/protocol.ts";

/** One client per window. Subscribe opens the stream before the snapshot is requested. */
export interface Transport {
  request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T>;
  subscribe(
    focused: boolean,
    onEvent: (event: ServerEvent) => void,
    onClose: (error: Error) => void,
  ): Promise<() => void>;
  dispose(): void;
}
