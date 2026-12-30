import type { FeedItem } from "../../daemon/src/protocol.ts";
import { fixtureTransport } from "./fixture";
import { start } from "./shell";
import type { Transport } from "./transport";

// Exercise network failure paths deterministically, without a process or real socket.
const fixture = fixtureTransport();
let subscriptions = 0;
let posts = 0;
let uploads = 0;
const marker: FeedItem = {
  seq: 7, body: "Buffered message", kind: "domo", data: null, at: 0, origin: null, resolved: false,
};
const unreliable: Transport = {
  ...fixture,
  async upload(file, signal) {
    await new Promise(resolve => setTimeout(resolve, 500));
    if (++uploads === 1) throw Error("Failed upload");
    return fixture.upload(file, signal);
  },
  async subscribe(focused, receive, lost) {
    const close = await fixture.subscribe(focused, receive, lost);
    const initial = ++subscriptions === 1;
    receive({ type: "feed", item: marker });
    receive({ type: "feed", item: marker });
    if (initial) setTimeout(() => {
      lost(new Error("Disconnected"));
      // A stale callback must not change the new connection's state.
      setTimeout(() => receive({ type: "resolved", seq: 5 }), 600);
    }, 100);
    return close;
  },
  async request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown) {
    if (method === "POST" && ++posts <= 2) throw Error("Failed request " + posts);
    return fixture.request<T>(method, path, body);
  },
  dispose: fixture.dispose,
};
start(unreliable, false);
