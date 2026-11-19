import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { ToolDef } from "@aoa-dev/sdk";
import { batchOf, batchTrusted, type Ctx } from "./context.ts";

const GH_LIMIT = 64 * 1024;
const GH_LIST_DEFAULT_LIMIT = 20;
const GH_LIST_MAX_LIMIT = 50;
const ISSUE_STATES = ["open", "closed", "all"] as const;
const PR_STATES = ["open", "closed", "merged", "all"] as const;
const WEB_LIMIT = 1024 * 1024;
const WEB_TIMEOUT_MS = 10_000;

async function boundedText(body: AsyncIterable<Uint8Array>, limit: number, stopAtLimit: boolean) {
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let remaining = limit;
  for await (const chunk of body) {
    parts.push(decoder.decode(chunk.subarray(0, remaining), { stream: true }));
    remaining -= chunk.length;
    if (remaining < 0 || (remaining === 0 && stopAtLimit)) return { text: parts.join(""), truncated: true };
  }
  parts.push(decoder.decode());
  return { text: parts.join(""), truncated: false };
}

const reserved = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) reserved.addSubnet(ip, bits);
for (const [ip, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  reserved.addSubnet(ip, bits, "ipv6");
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

function publicAddress(ip: string) {
  if (isIP(ip) === 4) return !reserved.check(ip);
  // Global unicast only, excluding mapped IPv4, NAT64, ULA and link-local addresses.
  return isIP(ip) === 6 && globalV6.check(ip, "ipv6") && !reserved.check(ip, "ipv6");
}

const breaks = new Set(["p", "br", "div", "li", "tr", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6", "section", "pre"]);
async function htmlText(html: string) {
  const stripped = await new HTMLRewriter()
    .on("*", { element(el) {
      if (el.tagName === "script" || el.tagName === "style") {
        el.remove();
        return;
      }
      if (breaks.has(el.tagName)) {
        el.before("\n");
        el.after("\n");
      }
      el.removeAndKeepContent();
    } })
    .onDocument({ comments(c) { c.remove(); }, doctype(d) { d.remove(); } })
    .transform(new Response(html)).text();
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return stripped.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (_, entity: string) => {
    if (entity[0] !== "#") return entities[entity.toLowerCase()]!;
    const code = entity[1]?.toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : "�";
  }).trim();
}

const network = {
  resolve: (host: string) => lookup(host, { all: true }),
  get: (url: URL, options: BunFetchRequestInit) => fetch(url, options),
};

async function checkedAddresses(host: string, resolve: typeof network.resolve, signal: AbortSignal) {
  let addresses: { address: string }[];
  if (isIP(host)) {
    addresses = [{ address: host }];
  } else {
    // System lookup has no AbortSignal, so include it in the request deadline explicitly.
    const { promise: timeout, reject } = Promise.withResolvers<never>();
    const onAbort = () => reject(signal.reason);
    signal.throwIfAborted();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      addresses = await Promise.race([resolve(host), timeout]);
    } catch {
      signal.throwIfAborted();
      throw new Error("DNS lookup failed.");
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
  if (!addresses.length || !addresses.every(({ address }) => publicAddress(address))) {
    throw new Error("Only public network addresses are allowed.");
  }
  return addresses.map(({ address }) => address);
}

async function getDocument(url: URL, net: typeof network, signal: AbortSignal, expiresAt: number) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await checkedAddresses(host, net.resolve, signal);
  for (const [index, ip] of addresses.entries()) {
    signal.throwIfAborted();
    // Keep time for the remaining addresses if a route silently drops packets.
    const remaining = addresses.length - index;
    const attempt = new AbortController();
    const timer = remaining > 1 ? setTimeout(() => attempt.abort(), (expiresAt - performance.now()) / remaining) : null;
    const target = new URL(url);
    target.hostname = isIP(ip) === 6 ? `[${ip}]` : ip;
    try {
      return await net.get(target, {
        signal: timer ? AbortSignal.any([signal, attempt.signal]) : signal,
        redirect: "manual", credentials: "omit", proxy: "", keepalive: false,
        headers: { Host: url.host }, tls: { serverName: host, rejectUnauthorized: true },
      });
    } catch {
      signal.throwIfAborted();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw new Error("HTTP request failed.");
}

export async function fetchDocument(input: string, net = network, runSignal?: AbortSignal) {
  const expiresAt = performance.now() + WEB_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(WEB_TIMEOUT_MS);
  const signal = runSignal ? AbortSignal.any([runSignal, deadline]) : deadline;
  let url = new URL(input);
  for (let redirects = 0; ; redirects++) {
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Expected an HTTP(S) URL without credentials.");
    }
    const response = await getDocument(url, net, signal, expiresAt);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      if (redirects === 3) throw new Error("Too many redirects.");
      const location = response.headers.get("location");
      if (!location || !URL.canParse(location, url)) throw new Error("Invalid redirect location.");
      url = new URL(location, url);
      continue;
    }
    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!/^(text\/[a-z0-9.+_-]+|application\/(?:json|xml|[a-z0-9.+_-]+\+(?:json|xml)))$/.test(contentType)) {
      await response.body?.cancel();
      throw new Error("Expected a text content type.");
    }
    const body = response.body ? await boundedText(response.body, WEB_LIMIT, true) : { text: "", truncated: false };
    const html = contentType === "text/html" || contentType === "application/xhtml+xml";
    return { url: url.href, status: response.status, contentType, text: html ? await htmlText(body.text) : body.text, truncated: body.truncated };
  }
}

export function externalTools(ctx: Ctx): ToolDef[] {
  const repos = () => Object.keys(ctx.config.repos).join(", ") || "none";
  const githubList = (kind: "issue" | "pr"): ToolDef => {
    const states = kind === "issue" ? ISSUE_STATES : PR_STATES;
    return {
      name: kind === "issue" ? "gh_issues" : "gh_prs",
      description: kind === "issue" ? "List GitHub issues in a configured repository." : "List GitHub pull requests in a configured repository.",
      get schema() {
        return {
          type: "object",
          additionalProperties: false,
          required: ["repo"],
          properties: {
            repo: { type: "string", description: `One of: ${repos()}.` },
            state: { type: "string", enum: [...states], description: "Filter by state; defaults to \"open\"." },
            limit: { type: "integer", minimum: 1, maximum: GH_LIST_MAX_LIMIT, description: `Maximum items to list (1-${GH_LIST_MAX_LIMIT}); defaults to ${GH_LIST_DEFAULT_LIMIT}.` },
            label: { type: "string", description: "Optional label name to filter by." },
          },
        };
      },
      risk: "low",
      idempotent: true,
      async execute(raw, c) {
        const { repo, state: rawState, limit: rawLimit, label: rawLabel } = raw as {
          repo: string;
          state?: unknown;
          limit?: unknown;
          label?: unknown;
        };
        if (typeof repo !== "string" || !Object.hasOwn(ctx.config.repos, repo)) {
          throw new Error(`Unknown repo; known: ${repos()}.`);
        }
        const state = rawState === undefined ? "open" : rawState;
        if (typeof state !== "string" || !(states as readonly string[]).includes(state)) {
          throw new Error(`Invalid state; expected one of: ${states.join(", ")}.`);
        }
        const limit = rawLimit === undefined ? GH_LIST_DEFAULT_LIMIT : rawLimit;
        if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > GH_LIST_MAX_LIMIT) {
          throw new Error(`Invalid limit; expected an integer between 1 and ${GH_LIST_MAX_LIMIT}.`);
        }
        let label: string | undefined;
        if (rawLabel !== undefined) {
          if (typeof rawLabel !== "string") throw new Error("Invalid label; expected a string.");
          const trimmed = rawLabel.trim();
          if (!trimmed || /[\r\n\0]/.test(trimmed)) throw new Error("Invalid label.");
          label = trimmed;
        }
        const body = await boundedText(
          ctx.githubList(
            kind,
            ctx.config.repos[repo]!.path,
            { state: state as (typeof states)[number], limit, ...(label !== undefined ? { label } : {}) },
            c.signal,
          ),
          GH_LIMIT,
          false,
        ).catch(() => {
          throw new Error(`Could not list GitHub ${kind === "issue" ? "issues" : "PRs"}.`);
        });
        return { repo, state, limit, ...(label !== undefined ? { label } : {}), ...body };
      },
    };
  };
  const github = (kind: "issue" | "pr"): ToolDef => ({
    name: `gh_${kind}`,
    description: `Read a GitHub ${kind} and its discussion in a configured repository.`,
    get schema() {
      return { type: "object", additionalProperties: false, required: ["repo", "number"], properties: {
        repo: { type: "string", description: `One of: ${repos()}.` }, number: { type: "string", pattern: "^[0-9]+$" },
      } };
    },
    risk: "low", idempotent: true,
    async execute(raw, c) {
      const { repo, number } = raw as { repo: string; number: string };
      if (typeof repo !== "string" || !Object.hasOwn(ctx.config.repos, repo)) throw new Error(`Unknown repo; known: ${repos()}.`);
      if (typeof number !== "string" || !number || /[^0-9]/.test(number)) throw new Error("Expected a numeric string.");
      const body = await boundedText(ctx.githubRead(kind, ctx.config.repos[repo]!.path, number, c.signal), GH_LIMIT, false)
        .catch(() => { throw new Error(`Could not read GitHub ${kind}.`); });
      return { repo, number, ...body };
    },
  });
  return [githubList("issue"), githubList("pr"), github("issue"), github("pr"), {
    name: "fetch_url", description: "Read a public HTTP(S) web page or text document in a trusted user conversation.",
    schema: { type: "object", additionalProperties: false, required: ["url"], properties: { url: { type: "string" } } },
    risk: "low", idempotent: true,
    async execute(raw, c) {
      const { url } = raw as { url: string };
      const b = batchOf(ctx.domo, c.sessionId);
      if (!b.some((e) => e.source === "user_message" && e.trusted) || !batchTrusted(b)) {
        throw new Error("Only trusted user messages can fetch web pages.");
      }
      if (typeof url !== "string" || !url.trim()) throw new Error("Expected an HTTP(S) URL.");
      return fetchDocument(url, network, c.signal);
    },
  }];
}
