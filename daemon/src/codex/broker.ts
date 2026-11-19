import { homedir } from "node:os";
import { userCodexHome } from "./args.ts";
import { connect, RpcError, spawnTransport, type Rpc, type Spawn } from "./rpc.ts";

export type ChatgptTokens = { accessToken: string; chatgptAccountId: string; chatgptPlanType: string | null };

/** Where a worker app-server gets ChatGPT tokens; `refresh` when codex reported the last ones were rejected. */
export type TokenSource = { tokens(o: { refresh: boolean }): Promise<ChatgptTokens> };

type AuthClaims = { chatgpt_account_id?: string; chatgpt_plan_type?: string };

function claims(jwt: string): AuthClaims {
  const payload = jwt.split(".")[1];
  if (!payload) throw new Error("the ChatGPT access token is not a JWT");
  const all = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
  return (all["https://api.openai.com/auth"] ?? {}) as AuthClaims;
}

/**
 * Lends the user's own ChatGPT login to worker app-servers. A long-lived app-server on the user's codex home holds the
 * one refresh token, so refreshing never splits it; workers, each in its own CODEX_HOME, only ever see access tokens.
 */
export function chatgptTokenBroker(o: { codexBin?: string; spawn?: Spawn } = {}): TokenSource & { stop(): Promise<void> } {
  const spawn = o.spawn ?? spawnTransport;
  // The user's own login, wherever their codex keeps it; denyList denies the same home to every worker.
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), LANG: process.env.LANG ?? "en_US.UTF-8", CODEX_HOME: userCodexHome() };
  let server: Promise<Rpc> | null = null;

  const rpc = () => {
    const started = (server ??= (async () => {
      const transport = spawn([o.codexBin ?? "codex", "app-server", "-c", "mcp_servers={}"], env);
      void transport.exited.then(() => {
        if (server === started) server = null;
      });
      return connect(transport, async (method) => {
        throw new RpcError(-32601, `the token broker serves no ${method}`);
      }).catch((err) => {
        void transport.close();
        throw err;
      });
    })());
    started.catch(() => {
      if (server === started) server = null;
    });
    return started;
  };

  return {
    async tokens({ refresh }) {
      const status = await (await rpc()).request<{ authToken: string | null }>("getAuthStatus", { includeToken: true, refreshToken: refresh });
      if (!status.authToken) throw new Error("codex is not logged in to ChatGPT: run `codex login`");
      const c = claims(status.authToken);
      if (!c.chatgpt_account_id) throw new Error("the ChatGPT access token names no account");
      return { accessToken: status.authToken, chatgptAccountId: c.chatgpt_account_id, chatgptPlanType: c.chatgpt_plan_type ?? null };
    },
    async stop() {
      const s = server;
      server = null;
      await s?.then(
        (r) => r.close(),
        () => {},
      );
    },
  };
}
