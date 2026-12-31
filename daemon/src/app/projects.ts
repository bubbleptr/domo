import type { Database } from "bun:sqlite";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { denyList } from "../codex/args.ts";
import { codexHomeOf, within, type DomoConfig } from "../config.ts";
import { OPEN_STATUSES } from "../domain/task.ts";
import { ProjectError, requireActiveProject } from "../infra/tables.ts";
import type { ProjectDetail, ProjectSummary } from "../protocol.ts";
import { isProtectedPath, protectedRoots } from "./protect.ts";

const path = z.string().min(1).refine((s) => !s.includes("\0") && !s.split("/").includes(".."));
const repo = z.string().trim().refine((s) => {
  const [host, ...parts] = s.split("/");
  return host && host.split(".").every((p) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(p)) &&
    parts.length === 2 && parts.every((p) => /^[\w.-]+$/.test(p) && p !== "." && p !== "..");
});
const fields = z.strictObject({
  name: z.string().trim().min(1).refine((s) => !s.includes("\0") && [...s].length <= 80),
  status: z.enum(["active", "archived"]).optional(),
  description: z.string().nullish(),
  repo: repo.nullish(),
  rootPath: path.refine(isAbsolute).nullish(),
  constraintsPath: path.refine((s) => !isAbsolute(s)).nullish(),
});
const update = fields.partial().extend({ expectedRev: z.int().positive() });

type Row = Omit<ProjectSummary, "description" | "repo"> & {
  description: string | null;
  repo: string | null;
  rootPath: string | null;
  constraintsPath: string | null;
};

function summary(row: Row): ProjectSummary {
  const { id, name, status, createdAt, updatedAt, rev, description, repo } = row;
  return {
    id, name, status, createdAt, updatedAt, rev,
    ...(description !== null ? { description } : {}),
    ...(repo !== null ? { repo } : {}),
  };
}

export function projectRegistry(db: Database, config: DomoConfig, now: () => number, changed: (projects: ProjectSummary[]) => void, tasksChanged: () => void) {
  const select = `SELECT id, name, status, created_at AS createdAt, updated_at AS updatedAt, rev,
    description, repo, root_path AS rootPath, constraints_path AS constraintsPath FROM domo_projects`;
  const list = () => db.query<Row, []>(`${select} ORDER BY rowid`).all().map(summary);
  function get(id: string): Row {
    const row = db.query<Row, [string]>(`${select} WHERE id = ?`).get(id);
    if (!row) throw new ProjectError(404, "Project not found");
    return row;
  }

  // Probe metadata only, never the contents. Lists and unrelated edits do not touch the filesystem.
  function available(root: string, doc: string | null): boolean {
    const { home, workspacesDir } = config;
    const denied = protectedRoots(denyList([home, join(workspacesDir, "domo"), join(homedir(), ".pi/agent/auth.json")], codexHomeOf(workspacesDir)));
    try {
      if (isProtectedPath(denied, root) || !statSync(root).isDirectory()) return false;
      if (!doc) return true;
      const file = join(root, doc);
      return !isProtectedPath(denied, file) && within(realpathSync(root), realpathSync(file)) && statSync(file).isFile();
    } catch {
      return false;
    }
  }

  function detail(id: string): ProjectDetail {
    const row = get(id);
    const { rootPath, constraintsPath } = row;
    return {
      ...summary(row),
      ...(rootPath ? { rootPath, rootOffline: !available(rootPath, null) } : {}),
      ...(constraintsPath ? { constraintsPath } : {}),
    };
  }

  const write = db.transaction((id: string | null, input: unknown) => {
    const old = id === null ? null : get(id);
    const parsed = (old ? update : fields).safeParse(input);
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0] ?? "fields";
      throw new ProjectError(400, `Invalid project ${String(field)}`);
    }
    const patch = parsed.data;
    if (old) {
      if (!("expectedRev" in patch) || patch.expectedRev !== old.rev) throw new ProjectError(409, "Project revision changed");
      if (old.status === "archived" && (patch.status !== "active" || Object.keys(patch).length !== 2)) {
        throw new ProjectError(409, "Restore the archived project before editing it");
      }
      if (patch.status === "archived" && db.query(`SELECT 1 FROM domo_work_items w JOIN domo_tasks t ON t.work_item_id = w.id
          WHERE w.project_id = ? AND t.status IN (${OPEN_STATUSES.map(() => "?").join(",")}) LIMIT 1`).get(old.id, ...OPEN_STATUSES)) {
        throw new ProjectError(409, "Finish or discard open tasks before archiving this project");
      }
    }
    const at = now();
    const row: Row = {
      id: old?.id ?? `proj:${crypto.randomUUID()}`,
      name: patch.name ?? old!.name,
      status: patch.status ?? old?.status ?? "active",
      createdAt: old?.createdAt ?? at,
      updatedAt: at,
      rev: (old?.rev ?? 0) + 1,
      description: patch.description === undefined ? old?.description ?? null : patch.description,
      repo: patch.repo === undefined ? old?.repo ?? null : patch.repo,
      rootPath: patch.rootPath === undefined ? old?.rootPath ?? null : patch.rootPath,
      constraintsPath: patch.constraintsPath === undefined ? old?.constraintsPath ?? null : patch.constraintsPath,
    };
    if (patch.rootPath === null && !patch.constraintsPath) row.constraintsPath = null;
    if (row.constraintsPath && !row.rootPath) throw new ProjectError(400, "constraintsPath requires rootPath");
    if (row.rootPath && (row.rootPath !== old?.rootPath || (row.constraintsPath && row.constraintsPath !== old?.constraintsPath)) &&
        !available(row.rootPath, row.constraintsPath)) {
      throw new ProjectError(400, "Invalid or unavailable project directory or constraints file");
    }
    if (db.query("SELECT 1 FROM domo_projects WHERE name = ? AND id <> ?").get(row.name, row.id)) {
      throw new ProjectError(409, "Project name already exists");
    }
    db.run(`INSERT INTO domo_projects (id, name, status, created_at, updated_at, rev, description, repo, root_path, constraints_path)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, status=excluded.status, updated_at=excluded.updated_at,
        rev=excluded.rev, description=excluded.description, repo=excluded.repo,
        root_path=excluded.root_path, constraints_path=excluded.constraints_path`,
      [row.id, row.name, row.status, row.createdAt, row.updatedAt, row.rev, row.description, row.repo, row.rootPath, row.constraintsPath]);
    return summary(row);
  });

  const assign = db.transaction((projectId: string, workItemId: string) => {
    requireActiveProject(db, projectId);
    const item = db.query<{ project_id: string | null }, [string]>("SELECT project_id FROM domo_work_items WHERE id = ?").get(workItemId);
    if (!item) {
      if (!workItemId.startsWith("legacy:")) throw new ProjectError(404, "Work item not found");
      const taskId = workItemId.slice("legacy:".length);
      const inserted = db.query(`INSERT INTO domo_work_items (id, project_id, title, created_at, updated_at)
        SELECT ?, ?, title, created_at, ? FROM domo_tasks WHERE id = ? AND work_item_id IS NULL`).run(workItemId, projectId, now(), taskId);
      if (!inserted.changes) throw new ProjectError(404, "Work item not found");
      db.run("UPDATE domo_tasks SET work_item_id = ? WHERE id = ?", [workItemId, taskId]);
    } else if (item.project_id === null) {
      db.run("UPDATE domo_work_items SET project_id = ?, updated_at = ? WHERE id = ?", [projectId, now(), workItemId]);
    } else if (item.project_id !== projectId) {
      throw new ProjectError(409, "Work item already belongs to another project");
    }
  });

  return {
    list,
    detail,
    requireExists(id: string) { get(id); },
    assign(projectId: string, input: unknown) {
      const parsed = z.strictObject({ workItemId: z.string().trim().min(1) }).safeParse(input);
      if (!parsed.success) throw new ProjectError(400, "Provide a workItemId");
      const { workItemId } = parsed.data;
      assign.immediate(projectId, workItemId);
      tasksChanged();
      return { workItemId, projectId };
    },
    save(id: string | null, input: unknown) {
      const result = write.immediate(id, input);
      changed(list());
      return result;
    },
  };
}
