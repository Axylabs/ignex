/**
 * KT — project map ("where things live"): probe the conventional ignex app
 * areas on disk. Part of the knowledge-transfer surface; see `kt.ts` for the
 * assembly.
 */

import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { KnowledgeArea } from "./types";

/** Conventional ignex app areas, probed at `<root>/` then `<root>/src/`. */
const AREA_DEFS: ReadonlyArray<{
  readonly name: string;
  readonly dirs: readonly string[];
  readonly description: string;
}> = [
  {
    name: "routes",
    dirs: ["src/routes", "routes"],
    description:
      "One file per endpoint — the filename IS the URL (`users/[id].get.ts` → GET /users/:id). Start reading here.",
  },
  {
    name: "models",
    dirs: ["src/models", "models"],
    description: "Data models / schemas — the shape of your domain objects.",
  },
  {
    name: "middleware",
    dirs: ["src/middleware", "middleware"],
    description: "Cross-cutting request middleware (auth checks, logging, …).",
  },
  {
    name: "hooks",
    dirs: ["src/hooks", "hooks"],
    description: "Lifecycle hooks that run around every request.",
  },
  {
    name: "views",
    dirs: ["src/views", "views"],
    description: "HTML templates rendered server-side.",
  },
  {
    name: "config",
    dirs: ["src/config", "config"],
    description: "App configuration (env wiring, feature flags).",
  },
  {
    name: "lib",
    dirs: ["src/lib", "lib"],
    description: "Shared application code used by routes and models.",
  },
  {
    name: "database",
    dirs: ["src/db", "db", "src/database", "database", "src/db.ts", "db.ts"],
    description: "Database setup — connections, migrations, seeds.",
  },
];

/** Directory names never descended into while scanning (any depth). */
export const PRUNED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".ignex",
  "coverage",
  ".cache",
]);

/**
 * List files under `dir` recursively up to `maxDepth` levels; returns
 * repo-relative-ish paths (relative to `dir`), sorted, capped.
 */
const listFiles = async (
  dir: string,
  maxDepth: number,
): Promise<{ files: string[]; truncated: boolean }> => {
  const out: string[] = [];
  let truncated = false;
  const walk = async (current: string, prefix: string, depth: number): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) {
        if (PRUNED_DIRS.has(entry.name)) continue;
        if (depth >= maxDepth) {
          truncated = true;
          continue;
        }
        await walk(join(current, entry.name), `${prefix}${entry.name}/`, depth + 1);
      } else if (entry.isFile()) {
        out.push(`${prefix}${entry.name}`);
      }
    }
  };
  await walk(dir, "", 0);
  return { files: out, truncated };
};

/** Probe the conventional areas on disk; missing areas are omitted. */
export const scanProjectAreas = async (root: string): Promise<KnowledgeArea[]> => {
  const areas: KnowledgeArea[] = [];
  for (const def of AREA_DEFS) {
    for (const candidate of def.dirs) {
      const abs = resolve(root, candidate);
      // File candidates (e.g. `src/db.ts`): listed as a single-file area.
      if (/\.[cm]?[jt]sx?$/.test(candidate)) {
        try {
          await stat(abs);
        } catch {
          continue;
        }
        areas.push({
          name: def.name,
          dir: candidate,
          description: def.description,
          fileCount: 1,
          files: [basename(candidate)],
        });
        break;
      }
      let entries: Dirent[];
      try {
        entries = await readdir(abs, { withFileTypes: true });
      } catch {
        continue;
      }
      // An empty area is still worth listing only when it really is a folder.
      if (entries.length === 0) continue;
      const { files } = await listFiles(abs, 2);
      areas.push({
        name: def.name,
        dir: candidate,
        description: def.description,
        fileCount: files.length,
        files: files.slice(0, 8),
      });
      break;
    }
  }
  return areas;
};

/** File name of a path (works with `/` separators only — paths are normalized). */
export const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
