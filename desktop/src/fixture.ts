import initial from "../../client/fixtures/state.json";
import settings from "../../client/fixtures/settings.json";
import type { Attachment, FeedItem, ProjectDetail, SendBody, ServerEvent, StateSnapshot } from "../../daemon/src/protocol.ts";
import { reduce, snapshot } from "./state";
import type { Transport } from "./transport";
import type { Config, SettingsView } from "./configuration";

// Deliberately in-memory, with no live transport import. The same data drives Rune A9.
export function fixtureTransport(seed: StateSnapshot = initial as StateSnapshot, configuration = settings as SettingsView): Transport {
  let state = snapshot(seed);
  const projects = new Map<string, ProjectDetail>(seed.projects?.map(p => [p.id, p]));
  let view = configuration;
  const uploads = new Map<string, { meta: Attachment; file: File }>();
  let listener: ((event: ServerEvent) => void) | undefined;
  const emit = (event: ServerEvent) => {
    state = reduce(state, event);
    listener?.(event);
  };

  function handle(method: string, path: string, body: unknown) {
    if (method === "POST" && path.startsWith("/projects/") && path.endsWith("/assign")) {
      const projectId = path.split("/")[2]!;
      const { workItemId } = body as { workItemId: string };
      const task = state.tasks.find(t => t.workItemId === workItemId);
      if (!workItemId || !task || projects.get(projectId)?.status !== "active" || (task.projectId && task.projectId !== projectId)) {
        throw Error("domod HTTP 409");
      }
      emit({ type: "tasks", tasks: state.tasks.map(t => t.workItemId === workItemId ? { ...t, projectId } : t) });
      return { workItemId, projectId };
    }
    if (path === "/projects" || path.startsWith("/projects/")) {
      const previous = projects.get(path.slice("/projects/".length));
      if (method === "GET") return previous ?? state.projects;
      const patch = body as Partial<ProjectDetail> & { expectedRev?: number };
      if (patch.expectedRev !== previous?.rev) throw Error("domod HTTP 409");
      if (previous && patch.status === "archived" && state.tasks.some(t => t.projectId === previous.id &&
        ["queued", "active", "awaiting_user", "in_review"].includes(t.status))) throw Error("domod HTTP 409");
      const name = patch.name?.trim() ?? previous!.name;
      if ([...projects.values()].some(p => p.name === name && p !== previous)) throw Error("domod HTTP 409");
      const now = Date.now();
      const detail: ProjectDetail = {
        id: previous?.id ?? "proj:demo-" + projects.size, createdAt: previous?.createdAt ?? now,
        status: patch.status ?? previous?.status ?? "active", name, updatedAt: now, rev: (previous?.rev ?? 0) + 1,
      };
      for (const key of ["description", "repo", "rootPath", "constraintsPath"] as const) {
        const value = key in patch ? patch[key] : previous?.[key];
        if (value) detail[key] = value;
      }
      projects.set(detail.id, detail);
      const summaries = [...projects.values()].map(({ rootPath, constraintsPath, ...summary }) => summary);
      emit({ type: "projects", projects: summaries });
      return summaries.find(p => p.id === detail.id);
    }
    if (method === "GET") {
      if (path === "/state") return state;
      if (path === "/settings") return view;
      if (path === "/pi" || path === "/codex") {
        const models = view.providers.flatMap(provider => path === "/pi" ? provider.models.map(id => provider.id + "/" + id)
          : provider.id === "openai" ? provider.models : []);
        return { status: "ready", models, defaultModel: models[0] ?? null };
      }
      if (path.startsWith("/feed?")) {
        const query = new URLSearchParams(path.slice(6));
        const projectId = query.get("projectId");
        const before = Number(query.get("before")) || Infinity;
        const limit = Number(query.get("limit")) || 50;
        const global = query.get("scope") === "global";
        const feed = state.feed.filter(item => item.seq < before && (global ? !item.projectId : !projectId || item.projectId === projectId));
        return { feed: feed.slice(-limit), more: feed.length > limit };
      }
    }
    if (method === "PUT" && path === "/settings") {
      const config = body as Config;
      const teammates = config.teammates?.map((member, i) => ({ ...member, workspace: member.workspace || "demo-" + (i + 1) }));
      view = { ...view, config: { ...config, teammates } };
      return { ok: true, restartRequired: false };
    }
    if (method === "PUT" && path === "/settings/keys") {
      const { name, value } = body as { name: string; value: string };
      view = { ...view, keys: { ...view.keys, [name]: value ? "saved" : "missing" } };
      return { ok: true, restartRequired: false };
    }
    if (method !== "POST") throw Error("Unsupported demo action.");
    const [, group, encoded, action] = path.split("/");
    const id = decodeURIComponent(encoded ?? "");
    if (group === "send") {
      const { projectId } = body as SendBody;
      if (projectId && projects.get(projectId)?.status !== "active") throw Error("domod HTTP 409");
      const attachments = (body as SendBody).attachments?.map(key => {
        const stored = uploads.get(key);
        if (!stored) throw Error("Unknown upload.");
        return stored.meta;
      });
      const item: FeedItem = {
        kind: "user", data: null, body: (body as SendBody).text, origin: { channel: "desktop" },
        ...(projectId ? { projectId } : {}),
        ...(attachments ? { attachments } : {}),
        resolved: false, seq: (state.feed.at(-1)?.seq ?? 0) + 1, at: Date.now(),
        artifactRef: (body as SendBody).artifactRef,
      };
      emit({ type: "feed", item });
      return { ok: true };
    }
    if (group === "decisions") {
      const item = state.openDecisions.find(entry => entry.data?.id === id);
      if (!item) throw Error("This decision is already closed.");
      emit({ type: "resolved", seq: item.seq });
      emit({ type: "tasks", tasks: state.tasks.map(t =>
        t.id === item.data?.taskId && t.status === "awaiting_user" ? { ...t, status: "active" } : t) });
      return { ok: true };
    }
    if (group === "tasks" && ["continue", "complete", "discard"].includes(action)) {
      const status = action === "complete" ? "completed" : action === "discard" ? "closed" : "active";
      emit({ type: "tasks", tasks: state.tasks.map(t =>
        t.id === id ? { ...t, updatedAt: Date.now(), status, pulse: undefined } : t) });
      if (status === "closed") {
        for (const item of state.openDecisions) {
          if (item.data?.taskId === id) emit({ type: "resolved", seq: item.seq });
        }
      }
      return { status };
    }
    if (group === "schedules" && action === "cancel") {
      emit({ type: "schedules", schedules: state.schedules.filter(s => s.id !== id) });
      return { cancelled: true };
    }
    throw Error("Unsupported demo action.");
  }

  return {
    async upload(file, signal) {
      signal.throwIfAborted();
      const id = (uploads.size + 1).toString(16).padStart(16, "0");
      const meta = { id, name: file.name, mime: file.type, size: file.size };
      uploads.set(id, { meta, file });
      return meta;
    },
    async image(id, signal) {
      signal.throwIfAborted();
      const selected = uploads.get(id);
      if (!selected) throw Error("Image unavailable.");
      return selected.file;
    },
    async request<T>(method: string, path: string, body?: unknown) { return handle(method, path, body) as T; },
    async subscribe(_, onEvent) {
      listener = onEvent;
      return () => { if (listener === onEvent) listener = undefined; };
    },
    dispose() { listener = undefined; uploads.clear(); },
  };
}
