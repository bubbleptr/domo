import { chmodSync, existsSync, rmSync } from "node:fs";
import type { Domod } from "../app/domod.ts";
import { errorText } from "../app/context.ts";
import { ScheduleNotFound } from "../app/schedules.ts";
import { ProjectError } from "../infra/tables.ts";
import { MAX_UPLOAD_BYTES, onWire, type Stored } from "../infra/uploads.ts";
import type { AppendBody, ArtifactComment, ArtifactKind, ArtifactRef, Attachment, DecideBody, DispatchBody, SendBody, ServerEvent } from "../protocol.ts";
import type { EditableConfig } from "../app/settings.ts";
import { MANAGED_STOP_PATH } from "../protocol.ts";

/** What the endpoints use of a domod; a first-run domod in setup mode (`setupDomod`) offers the same. */
export type Served = Pick<Domod, "prepareRestart" | "state" | "history" | "taskView" | "subscribe" | "send" | "upload" | "attachment" | "decide" | "answer" | "inspectTasks" | "dispatchTask" | "appendTask" | "completeTask" | "discardTask" | "continueTask" | "cancelSchedule" | "projects" | "settings" | "pi" | "codex"> & { desktop: Pick<Domod["desktop"], "attach"> };

export type ServeOptions = { unix: string; managed?: { marker: string; shutdown: () => void } } | { port: number; hostname?: string; token: string };

const json = (body: unknown, status = 200) => Response.json(body, { status });
const bad = (message: string, status = 400) => json({ error: message }, status);

async function body<T>(req: Request, check: (b: Record<string, unknown>) => string | null): Promise<T> {
  let b: unknown;
  try {
    b = await req.json();
  } catch {
    throw new HttpError(400, "body must be JSON");
  }
  if (typeof b !== "object" || b === null) throw new HttpError(400, "body must be an object");
  const problem = check(b as Record<string, unknown>);
  if (problem) throw new HttpError(400, problem);
  return b as T;
}

const ARTIFACT_KINDS = new Set<ArtifactKind>(["image", "document", "table", "file"]);

function validateArtifactRef(raw: unknown): string | null {
  if (raw === undefined) return null;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return "artifactRef must be an object";
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.label !== "string" || r.label.trim() === "") return "artifactRef.label must be a non-empty string";
  if (typeof r.path !== "string" || r.path.trim() === "") return "artifactRef.path must be a non-empty string";
  if (r.id !== undefined && (typeof r.id !== "string" || r.id.trim() === "")) return "artifactRef.id must be a non-empty string";
  if (r.rev !== undefined && (typeof r.rev !== "number" || !Number.isInteger(r.rev) || r.rev < 1)) {
    return "artifactRef.rev must be a positive integer";
  }
  if (r.kind !== undefined && (typeof r.kind !== "string" || !ARTIFACT_KINDS.has(r.kind as ArtifactKind))) {
    return "artifactRef.kind must be image, document, table, or file";
  }
  if (r.anchor !== undefined && typeof r.anchor !== "string") return "artifactRef.anchor must be a string";
  if (r.excerpt !== undefined && typeof r.excerpt !== "string") return "artifactRef.excerpt must be a string";
  if (r.comments !== undefined) {
    if (!Array.isArray(r.comments) || r.comments.length > 50) {
      return "artifactRef.comments must be an array of at most 50 items";
    }
    for (const c of r.comments) {
      if (typeof c !== "object" || c === null || Array.isArray(c)) {
        return "artifactRef.comments items must be objects";
      }
      const item = c as Record<string, unknown>;
      if (typeof item.quote !== "string" || item.quote.trim() === "") {
        return "artifactRef.comments[].quote must be a non-empty string";
      }
      if (typeof item.body !== "string" || item.body.trim() === "") {
        return "artifactRef.comments[].body must be a non-empty string";
      }
    }
  }
  return null;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Bun stops reading a body past this; an upload over its own cap is refused before. */
const MAX_BODY = MAX_UPLOAD_BYTES + 1024 * 1024;

/** `GET /feed`'s page size when the client names none, and the most it may ask for. */
const PAGE = 50;
const MAX_PAGE = 200;

/** A query parameter that must be a whole number of at least 1 when present. */
function count(params: URLSearchParams, name: string): number | null {
  const raw = params.get(name);
  if (raw === null) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(400, `${name} must be a whole number of at least 1`);
  return n;
}

/** The problem with an optional `attachments` field, if any. */
const uploadIds = (a: unknown): string | null =>
  a === undefined || (Array.isArray(a) && a.every((x) => typeof x === "string")) ? null : "attachments is a list of upload ids";

/** Lets a client notice a dead daemon: it fails a read that sees nothing for three of these. */
const KEEPALIVE_MS = 8_000;

/**
 * The five endpoints of spec §5.1, on a Unix socket only the user can open (or loopback TCP with a bearer token).
 * Closing every client leaves the kitchen running.
 */
export function serve(d: Served, o: ServeOptions) {
  let stopping = false;
  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if ("token" in o && req.headers.get("authorization") !== `Bearer ${o.token}`) return bad("unauthorized", 401);
    try {
      if (stopping) return bad("stopping", 409);
      if ("unix" in o && o.managed && req.method === "POST" && url.pathname === MANAGED_STOP_PATH) {
        if (req.headers.get("x-domo-managed") !== o.managed.marker) return bad("not found", 404);
        if (!d.prepareRestart()) return bad("busy", 409);
        stopping = true;
        // Return the acknowledgement before closing the supervisor's socket.
        setImmediate(o.managed.shutdown);
        return new Response(null, { status: 202 });
      }
      if (req.method === "GET" && url.pathname === "/state") return json(d.state());
      const view = /^\/task-views\/(task:[0-9a-f]{8})$/.exec(url.pathname);
      if (req.method === "GET" && view) {
        const task = d.taskView(view[1]!);
        return task ? json(task) : bad("Task not found", 404);
      }
      if (url.pathname === "/projects") {
        if (req.method === "GET") return json(d.projects.list());
        if (req.method === "POST") return json(d.projects.save(null, await body(req, () => null)), 201);
      }
      const project = /^\/projects\/([^/]+)(\/assign)?$/.exec(url.pathname);
      if (project && (project[2] ? req.method === "POST" : req.method === "GET" || req.method === "PUT")) {
        let id: string;
        try {
          id = decodeURIComponent(project[1]!);
        } catch {
          return bad("Invalid project id");
        }
        if (project[2]) return json(d.projects.assign(id, await body(req, () => null)));
        if (req.method === "GET") return json(d.projects.detail(id));
        return json(d.projects.save(id, await body(req, () => null)));
      }
      if (req.method === "GET" && url.pathname === "/feed") {
        const before = count(url.searchParams, "before");
        const limit = Math.min(count(url.searchParams, "limit") ?? PAGE, MAX_PAGE);
        const ids = url.searchParams.getAll("projectId");
        if (ids.length > 1 || (ids.length && !ids[0]?.trim())) return bad("Invalid projectId");
        const scopes = url.searchParams.getAll("scope");
        if (scopes.length && (scopes.length !== 1 || scopes[0] !== "global" || ids.length)) return bad("Invalid scope");
        return json(d.history(before, limit, scopes.length ? null : ids[0]));
      }
      if (req.method === "GET" && url.pathname === "/events") return events(d, url.searchParams.get("focused") === "1", req.signal);
      if (req.method === "POST" && url.pathname === "/uploads") {
        const name = url.searchParams.get("name");
        if (!name) return bad("name is required");
        const tooBig = `files are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`;
        if (Number(req.headers.get("content-length") ?? 0) > MAX_UPLOAD_BYTES) return bad(tooBig, 413);
        const bytes = new Uint8Array(await req.arrayBuffer());
        if (bytes.length > MAX_UPLOAD_BYTES) return bad(tooBig, 413);
        if (bytes.length === 0) return bad("the file is empty");
        return json(d.upload(name, bytes), 201);
      }
      const fetched = /^\/uploads\/([0-9a-f]{16})$/.exec(url.pathname);
      if (req.method === "GET" && fetched) {
        const a = d.attachment(fetched[1]!);
        return a ? uploaded(a) : bad("not found", 404);
      }
      if (req.method === "GET" && url.pathname.startsWith("/uploads/")) return bad("not found", 404);
      if (req.method === "POST" && url.pathname === "/send") {
        const b = await body<SendBody>(req, (b) =>
          typeof b.text !== "string"
            ? "text is required"
            : b.attachments !== undefined && !(Array.isArray(b.attachments) && b.attachments.every((a) => typeof a === "string"))
              ? "attachments is a list of upload ids"
              : b.text.trim() === "" && !b.attachments?.length
                ? "text is required"
                : validateArtifactRef(b.artifactRef),
        );
        const attachments: Attachment[] = [];
        for (const id of b.attachments ?? []) {
          const a = d.attachment(id);
          if (!a) return bad(`no upload ${id}`);
          attachments.push(onWire(a));
        }
        const artifactRef: ArtifactRef | undefined = b.artifactRef
          ? {
              ...(b.artifactRef.id !== undefined ? { id: b.artifactRef.id.trim() } : {}),
              ...(b.artifactRef.rev !== undefined ? { rev: b.artifactRef.rev } : {}),
              ...(b.artifactRef.kind !== undefined ? { kind: b.artifactRef.kind } : {}),
              label: b.artifactRef.label.trim(),
              path: b.artifactRef.path.trim(),
              ...(b.artifactRef.anchor !== undefined ? { anchor: b.artifactRef.anchor } : {}),
              ...(b.artifactRef.excerpt !== undefined ? { excerpt: b.artifactRef.excerpt } : {}),
              ...(Array.isArray(b.artifactRef.comments) && b.artifactRef.comments.length > 0
                ? {
                    comments: b.artifactRef.comments.map(
                      (c): ArtifactComment => ({ quote: c.quote.trim(), body: c.body.trim() }),
                    ),
                  }
                : {}),
            }
          : undefined;
        if (b.projectId !== undefined && (typeof b.projectId !== "string" || !b.projectId.trim())) return bad("Invalid projectId");
        d.send(b.text, { channel: "desktop" }, true, attachments, artifactRef, b.projectId);
        return json({ ok: true }, 202);
      }
      const answer = /^\/decisions\/([^/]+)\/answer$/.exec(url.pathname);
      if (req.method === "POST" && answer) {
        const b = await body<{ text: string }>(req, (b) => (typeof b.text === "string" && b.text.trim() !== "" ? null : "text is required"));
        return json(await d.answer(decodeURIComponent(answer[1]!), b.text));
      }
      if (req.method === "GET" && url.pathname === "/tasks") return json(d.inspectTasks(url.searchParams.get("includeClosed") === "1"));
      if (req.method === "POST" && url.pathname === "/tasks") {
        const b = await body<DispatchBody>(req, (b) =>
          typeof b.title !== "string" || b.title.trim() === ""
            ? "title is required"
            : typeof b.instruction !== "string" || b.instruction.trim() === ""
              ? "instruction is required"
              : b.worker !== undefined && typeof b.worker !== "string"
                ? "worker must be a string"
                : uploadIds(b.attachments),
        );
        for (const id of b.attachments ?? []) if (!d.attachment(id)) return bad(`no upload ${id}`);
        return json(await d.dispatchTask(b), 201);
      }
      const append = /^\/tasks\/(task:[0-9a-f]{8})\/append$/.exec(url.pathname);
      if (req.method === "POST" && append) {
        const b = await body<AppendBody>(req, (b) =>
          typeof b.instruction !== "string" || b.instruction.trim() === ""
            ? "instruction is required"
            : b.interrupt !== undefined && typeof b.interrupt !== "boolean"
              ? "interrupt must be a boolean"
              : uploadIds(b.attachments),
        );
        for (const id of b.attachments ?? []) if (!d.attachment(id)) return bad(`no upload ${id}`);
        return json(await d.appendTask(append[1]!, b));
      }
      if (req.method === "POST" && url.pathname.startsWith("/decisions/")) {
        const id = decodeURIComponent(url.pathname.slice("/decisions/".length));
        if (!id || id.includes("/")) return bad("not found", 404);
        const b = await body<Record<string, unknown>>(req, (b) =>
          b.outcome !== "approve" && b.outcome !== "deny" && b.outcome !== "reply"
            ? "outcome is approve, deny or reply"
            : b.text !== undefined && typeof b.text !== "string"
              ? "text must be a string"
              : null,
        );
        const text = typeof b.text === "string" ? b.text : undefined;
        const answer: DecideBody =
          b.outcome === "reply"
            ? { outcome: "reply", text: text ?? "" }
            : { outcome: b.outcome as "approve" | "deny", ...(text !== undefined ? { text } : {}) };
        return json(await d.decide(id, answer));
      }
      if (req.method === "GET" && url.pathname === "/settings") return json(d.settings.view());
      if (req.method === "GET" && url.pathname === "/pi") return json(await d.pi());
      if (req.method === "GET" && url.pathname === "/codex") return json(await d.codex());
      if (req.method === "PUT" && url.pathname === "/settings") {
        const b = await body<EditableConfig>(req, (b) => (typeof b.models === "object" && b.models !== null ? null : "models is required"));
        const r = d.settings.save(b);
        return r.errors.length ? json({ errors: r.errors }, 400) : json({ ok: true, restartRequired: r.restartRequired });
      }
      if (req.method === "PUT" && url.pathname === "/settings/keys") {
        const b = await body<{ name: string; value: string }>(req, (b) => (typeof b.name === "string" && typeof b.value === "string" ? null : "name and value are required"));
        let r: { restartRequired: boolean };
        try {
          r = d.settings.setKey(b.name, b.value);
        } catch (err) {
          throw new HttpError(400, errorText(err));
        }
        return json({ ok: true, restartRequired: r.restartRequired });
      }
      const complete = /^\/tasks\/(task:[0-9a-f]{8})\/complete$/.exec(url.pathname);
      if (req.method === "POST" && complete) {
        return json(await d.completeTask(complete[1]!));
      }
      const discard = /^\/tasks\/(task:[0-9a-f]{8})\/discard$/.exec(url.pathname);
      if (req.method === "POST" && discard) {
        return json(await d.discardTask(discard[1]!));
      }
      const cont = /^\/tasks\/(task:[0-9a-f]{8})\/continue$/.exec(url.pathname);
      if (req.method === "POST" && cont) {
        const raw = (await req.text()).trim();
        let instruction: string | undefined;
        if (raw !== "") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            throw new HttpError(400, "body must be JSON");
          }
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw new HttpError(400, "body must be an object");
          }
          const b = parsed as Record<string, unknown>;
          if (b.instruction !== undefined && typeof b.instruction !== "string") {
            throw new HttpError(400, "instruction must be a string");
          }
          instruction = b.instruction;
        }
        return json(await d.continueTask(cont[1]!, instruction));
      }
      const cancelSched = /^\/schedules\/(sched:[0-9a-f]{8})\/cancel$/.exec(url.pathname);
      if (req.method === "POST" && cancelSched) {
        return json(await d.cancelSchedule(cancelSched[1]!));
      }
      return bad("not found", 404);
    } catch (err) {
      if (err instanceof HttpError || err instanceof ProjectError) return bad(err.message, err.status);
      if (err instanceof ScheduleNotFound) return bad(err.message, 404);
      return bad(errorText(err), 409);
    }
  };

  if ("unix" in o) {
    // sun_path holds 104 bytes on macOS, 108 on Linux; a longer path binds somewhere no client can reach.
    if (Buffer.byteLength(o.unix) > 103) throw new Error(`Socket path too long for a Unix socket (${Buffer.byteLength(o.unix)} bytes): ${o.unix}; use a shorter DOMO_HOME or DOMO_PORT.`);
    if (existsSync(o.unix)) rmSync(o.unix);
    // Bun closes a request idle for 10 s by default, writes or not, which would cut every event stream. Its types leave
    // idleTimeout out for Unix sockets, but the runtime applies it there too.
    const server = Bun.serve({ unix: o.unix, fetch: handle, idleTimeout: 0, maxRequestBodySize: MAX_BODY } as unknown as Parameters<typeof Bun.serve>[0]);
    chmodSync(o.unix, 0o600);
    return server;
  }
  return Bun.serve({ port: o.port, hostname: o.hostname ?? "127.0.0.1", fetch: handle, idleTimeout: 0, maxRequestBodySize: MAX_BODY });
}

/** An upload's bytes as stored: never sniffed into another type, and anything but an image is a download. */
function uploaded(a: Stored): Response {
  const headers: Record<string, string> = { "content-type": a.mime, "x-content-type-options": "nosniff", "cache-control": "private, max-age=31536000, immutable" };
  if (!a.mime.startsWith("image/")) headers["content-disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(a.name)}`;
  return new Response(Bun.file(a.path), { headers });
}

function events(d: Served, focused: boolean, signal: AbortSignal): Response {
  const encoder = new TextEncoder();
  let stop = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (e: ServerEvent) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`));
      const unsubscribe = d.subscribe(send);
      const detach = d.desktop.attach(focused);
      const keepalive = setInterval(() => controller.enqueue(encoder.encode(": keepalive\n\n")), KEEPALIVE_MS);
      stop = () => {
        unsubscribe();
        detach();
        clearInterval(keepalive);
      };
      signal.addEventListener("abort", () => {
        stop();
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      });
      controller.enqueue(encoder.encode(": connected\n\n"));
    },
    cancel() {
      stop();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
}
