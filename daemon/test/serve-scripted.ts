/**
 * A domod with scripted models on a real socket, for the client's end-to-end test (scripts/client-live-test.sh).
 * The first message dispatches a task whose coder asks to run a shell command, so the client sees every kind of
 * server event: feed (user, domo, approval), typing, tasks, and resolved once the card is answered.
 */
import { serve } from "../src/transport/server.ts";
import { world } from "./support.ts";

const sock = process.argv[2];
if (!sock) throw new Error("usage: serve-scripted.ts <socket>");
const w = await world({
  live: true,
  domo: [
    {
      text: "On it.",
      calls: [
        { tool: "dispatch_task", callId: "d1", args: { repo: "app", title: "Clean build", instruction: "remove build/" } },
        { tool: "notify", callId: "n1", args: { body: "On it." } },
      ],
    },
  ],
  coders: [[{ calls: [{ tool: "bash", callId: "b1", args: { command: "rm -rf build" } }] }]],
});
w.d.start();
const server = serve(w.d, { unix: sock });
console.log("ready");
const stop = async () => {
  server.stop(true);
  await w.d.stop();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
