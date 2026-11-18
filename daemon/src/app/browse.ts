import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolDef } from "@aoa-dev/sdk";
import { codingTools } from "@aoa-dev/sdk/tools/coding";
import type { DomoConfig } from "../config.ts";

const READ_ONLY = ["read", "grep", "find", "ls"] as const;

/** A path that stays inside `root` once symlinks are resolved; throws otherwise. */
function inside(root: string, path: string): string {
  if (isAbsolute(path) || path.startsWith("~")) throw new Error(`Paths are relative to the repo: ${path}`);
  const full = resolve(root, path);
  let real = full;
  try {
    real = realpathSync(full);
  } catch {
    // Not there: the tool reports that itself; the lexical check below still applies.
  }
  const rel = relative(realpathSync(root), real);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`${path} is outside the repo.`);
  return full;
}

/**
 * Read-only views of the configured repos for domo (`repo_read`, `repo_grep`, `repo_find`, `repo_ls`), so it can
 * check files and interfaces before it dispatches a task. They run pi's own tools in the repo's main checkout and
 * refuse any path or glob that leads out of it.
 */
export function browseTools(config: DomoConfig): ToolDef[] {
  // Read on every use: Settings may add or remove repos while domod runs.
  const repos = () => Object.keys(config.repos).join(", ");
  return codingTools()
    .filter((t) => (READ_ONLY as readonly string[]).includes(t.name))
    .map((t): ToolDef => {
      const schema = t.schema as { properties: Record<string, unknown>; required?: string[] };
      return {
        name: `repo_${t.name}`,
        description: `${t.description} Runs in the main checkout of one configured repo (read-only).`,
        get schema() {
          return {
            ...schema,
            properties: { repo: { type: "string", description: `One of: ${repos() || "(none configured)"}.` }, ...schema.properties },
            required: ["repo", ...(schema.required ?? [])],
          };
        },
        risk: "low",
        idempotent: true,
        async execute(raw, ctx) {
          const { repo, ...args } = raw as { repo: string } & Record<string, unknown>;
          const r = config.repos[repo];
          if (!r) throw new Error(`No repo ${repo}; known: ${repos() || "none"}.`);
          if (typeof args.path === "string") inside(r.path, args.path);
          // A glob is resolved against the path, so it must not climb out either.
          for (const key of ["glob", "pattern"] as const) {
            const g = args[key];
            if (t.name !== "grep" || key === "glob") {
              if (typeof g === "string" && (isAbsolute(g) || g.startsWith("~") || g.split(/[\\/]/).includes(".."))) {
                throw new Error(`${key} must stay inside the repo: ${g}`);
              }
            }
          }
          return t.execute(args, { ...ctx, workdir: r.path });
        },
      };
    });
}
