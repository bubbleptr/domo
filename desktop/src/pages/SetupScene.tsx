import { host } from "nsh";
import { fixtureTransport } from "../fixture";
import { start } from "../shell";
import type { Transport } from "../transport";
import type { Config } from "../configuration";

const fixture = fixtureTransport({ feed: [], tasks: [], typing: "", setupRequired: "Choose a model" }, {
  config: { models: {}, teammates: [], workspacesDir: "/sandbox" },
  providers: [{ id: "demo", keyEnv: "DEMO_KEY", models: ["test"] }], keys: {},
});
const transport: Transport = {
  ...fixture,
  restart: host.params.managed ? async () => { restarted = true; } : undefined,
  async request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown) {
    if (path === "/state" && restarted) return { feed: [], tasks: [], typing: "" } as T;
    if (method === "PUT" && path === "/settings") {
      const data = body as Config;
      if (host.params.refuse || data.models.domo?.modelId !== "test" || data.teammates?.[0]?.name !== "助手") {
        return { ok: false, fields: ["teammates.0.name"] } as T;
      }
      await fixture.request(method, path, body);
      return { ok: true, restartRequired: true } as T;
    }
    return fixture.request<T>(method, path, body);
  },
};
let restarted = false;
start(transport, false);
