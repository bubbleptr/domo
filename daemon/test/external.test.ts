import { afterEach, expect, spyOn, test } from "bun:test";
import { fetchDocument } from "../src/app/external.ts";
import { cleanup, world } from "./support.ts";

afterEach(cleanup);

function website() {
  const visits: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    fetch(req): Response {
      const path = new URL(req.url).pathname;
      visits.push(path);
      if (path === "/slow") return new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from("first")); } }), { headers: { "Content-Type": "text/plain" } });
      if (path === "/large") return new Response("x".repeat(2 * 1024 * 1024));
      if (path === "/loopback") return Response.redirect(new URL("/private", server.url).href, 302);
      if (path === "/repeat") return new Response(null, { status: 302, headers: { Location: "/repeat" } });
      if (path === "/binary") return new Response(new Uint8Array([0, 1]));
      if (path === "/go") return new Response(null, { status: 302, headers: { Location: "https://other.example/doc", "Set-Cookie": "session=SECRET" } });
      return new Response("<!doctype html><p>Hello <b>reader</b> &amp; friends</p><SCRIPT>ignore()</SCRIPT><style>a{}</style><!-- hide -->", {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    },
  });
  const hosts: string[] = [];
  const net = {
    resolve: async (host: string) => {
      hosts.push(host);
      return host === "mixed.example" ? [{ address: "1.1.1.1", family: 4 }, { address: "::1", family: 6 }] : [{ address: "1.1.1.1", family: 4 }];
    },
    get: (url: URL, options: RequestInit) => {
      expect(url.hostname).toBe("1.1.1.1");
      expect(options.headers).toEqual({ Host: hosts.at(-1)! });
      expect(options.credentials).toBe("omit");
      return fetch(new URL(url.pathname, server.url), options);
    },
  };
  return { server, visits, hosts, read: (path: string) => fetchDocument(new URL(path, "http://docs.example").href, net) };
}

test("fetch_url follows a public redirect, extracts visible HTML and stops at 1 MiB", async () => {
  const site = website();
  try {
    expect(await site.read("/go")).toEqual({ url: "https://other.example/doc", status: 200, contentType: "text/html", text: "Hello reader & friends", truncated: false });
    expect(site.hosts).toEqual(["docs.example", "other.example"]);
    const large = await site.read("/large");
    expect(large.truncated).toBe(true);
    expect(large.text.length).toBe(1024 * 1024);
    await expect(site.read("/binary")).rejects.toThrow("text content type");
  } finally {
    await site.server.stop(true);
  }
});

test("fetch_url checks every destination and every DNS answer before sending a GET", async () => {
  const site = website();
  try {
    for (const url of ["file:///tmp/doc", "https://user:password@docs.example/"]) {
      await expect(site.read(url)).rejects.toThrow("HTTP(S)");
    }
    for (const host of ["0", "127.0.0.1", "10.0.0.7", "100.64.0.1", "172.31.0.2", "192.168.0.1", "169.254.169.254", "[::]", "[::1]", "[fd00::3]", "[fe80::1]", "[::ffff:127.0.0.1]", "mixed.example"]) {
      await expect(site.read(`http://${host}:${site.server.port}`)).rejects.toThrow("public network");
    }
    expect(site.visits).toEqual([]);
    await expect(site.read("/loopback")).rejects.toThrow("public network");
    expect(site.visits).toEqual(["/loopback"]);
    await expect(site.read("/repeat")).rejects.toThrow("redirects");
    expect(site.visits.filter((p) => p === "/repeat")).toHaveLength(4);
  } finally {
    await site.server.stop(true);
  }
});

test("fetch_url retries a checked IPv4 address after an unreachable IPv6 address", async () => {
  const attempts: string[] = [];
  const result = await fetchDocument("https://docs.example/page", {
    resolve: async () => [{ address: "2606:4700:4700::1111", family: 6 }, { address: "1.1.1.1", family: 4 }],
    get: async (url, options) => {
      attempts.push(url.hostname);
      expect(options.headers).toEqual({ Host: "docs.example" });
      expect(options.tls?.serverName).toBe("docs.example");
      if (attempts.length === 1) throw new Error("Network unreachable");
      return new Response("document", { headers: { "Content-Type": "text/plain" } });
    },
  });
  expect(result.text).toBe("document");
  expect(attempts).toEqual(["[2606:4700:4700::1111]", "1.1.1.1"]);
});

test("domo mounts fetch_url without legacy gh_* tools or user_message/trusted gating", async () => {
  const w = await world({
    domo: [{ calls: [{ tool: "fetch_url", callId: "f1", args: { url: "https://1.1.1.1/doc" } }] }],
  });
  const http = spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("hello web", { headers: { "Content-Type": "text/plain" } }));
  try {
    w.d.send("check the doc");
    await w.settle();
    const tools = w.runtimes.domo.runs[0]!.input.tools.map((t) => t.name);
    expect(tools).toContain("fetch_url");
    expect(tools.filter((t) => t.startsWith("gh_"))).toEqual([]);
    expect(w.runtimes.domo.runs[0]!.results[0]).toMatchObject({ status: "ok", output: { text: "hello web" } });
  } finally {
    http.mockRestore();
  }
});

test("fetch_url aborts a stalled response body after ten seconds", async () => {
  const site = website();
  try {
    const start = performance.now();
    await expect(site.read("/slow")).rejects.toThrow();
    expect(performance.now() - start).toBeGreaterThanOrEqual(9900);
  } finally {
    await site.server.stop(true);
  }
}, 15_000);
