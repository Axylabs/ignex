/**
 * @fileoverview Knowledge transfer (KT) — a living "how this app works" doc.
 *
 * The debug dashboard's KT page is generated from real artifacts, never from
 * prose that drifts: the AOT route map (manifest.json), the interpreted
 * router's registrations, registered plugins, lifecycle stage inventory, the
 * environment, the published-SDK metadata, the project layout on disk
 * ("where things live"), the repository's markdown docs (the documentation
 * inventory), and the DB activity actually observed across retained request
 * traces. Every developer opening the dashboard sees exactly what this
 * deployment does and where everything lives — no onboarding doc needed.
 */

import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { IgnexRouter, RouteRegistration } from "../http/router";
import { maskCredentials } from "../platform/redact";
import { spanKindNames } from "./span-kind-names";
import type {
  AppKnowledge,
  KnowledgeArea,
  KnowledgeDbAction,
  KnowledgeDoc,
  KnowledgeOptions,
  KnowledgePlugin,
  KnowledgeRoute,
  KnowledgeSdk,
  KnowledgeStage,
  RequestTrace,
  SpanKind,
} from "./types";

/** Human-readable descriptions for the built-in plugin factories. */
const KNOWN_PLUGINS: Record<string, string> = {
  auth: "Authentication module (JWT / bearer / basic) with per-route guards.",
  authModule: "Configurable auth module (JWT, basic, bearer) + middleware hooks.",
  basicAuthPlugin: "HTTP Basic authentication.",
  bearerAuthPlugin: "Bearer-token authentication.",
  jwtAuthPlugin: "JWT (HS256/Ed25519) authentication.",
  optionalAuthPlugin:
    "Optional authentication — sets the user when credentials are valid, never rejects.",
  compression: "Response compression (gzip/deflate/br) with content negotiation.",
  cors: "Cross-Origin Resource Sharing (wildcard or configured origins).",
  csrf: "CSRF token verification for state-changing requests.",
  logger: "Structured access logging (pino) with sensitive-header redaction.",
  nativePreflight: "Native (Rust) request pre-flight: CORS preflight + URL/header/query limits.",
  openapi: "OpenAPI 3.1 spec (`/openapi.json`) + docs UI (`/openapi`).",
  rateLimit: "Sliding-window / token-bucket rate limiting per client.",
  rbac: "Role-based access control (roles, permissions, guard chains).",
  security: "Security headers on every response.",
  session: "Signed-cookie sessions (stateless or store-backed) with rolling expiry.",
  debugbar: "Developer debug dashboard (traces, waterfall, errors, replay, system profile, KT).",
  nova: "Typed realtime transport (@ignex/nova): FlatBuffer pub/sub over Bun WebSockets, Rust FFI serializer, NATS cluster sync.",
};

/** Human summary of the context members a route handler touches. */
const usageSummary = (usage: Record<string, boolean> | undefined): string[] => {
  if (!usage) return [];
  const map: Array<[string, string]> = [
    ["body", "reads the request body"],
    ["params", "reads route params"],
    ["query", "reads the query string"],
    ["headers", "reads request headers"],
    ["state", "uses per-request state"],
    ["cookie", "reads/writes cookies"],
    ["set", "mutates response headers/status"],
    ["json", "returns JSON"],
    ["text", "returns text"],
    ["html", "returns HTML"],
    ["stream", "streams a response"],
    ["redirect", "redirects"],
    ["file", "accepts file uploads"],
    ["sendFile", "serves files"],
    ["proxy", "proxies requests"],
    ["forward", "forwards requests"],
    ["cache", "uses the response cache"],
    ["loader", "uses DataLoaders (batching)"],
    ["req", "reads the raw request"],
    ["url", "reads the request URL"],
    ["server", "uses the server handle"],
  ];
  const out: string[] = [];
  for (const [key, text] of map) {
    if (usage[key]) out.push(text);
  }
  return out;
};

const envSummary = (): Record<string, string> => {
  const keys = ["NODE_ENV", "PORT", "IGNEX_DEBUG", "IGNEX_NATIVE", "DATABASE_URL"];
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = process.env[key];
    if (value !== undefined) {
      // Values are masked (DATABASE_URL is typically `user:password@host`):
      // the KT surface feeds both the dashboard AND every MCP debugging
      // session — raw credentials must not reach either (matches the
      // names-only contract `/api/state` already holds).
      out[key] = maskCredentials(value);
    }
  }
  return out;
};

const runtimeInfo = (): AppKnowledge["runtime"] => {
  const bun = (globalThis as { Bun?: { version?: string } }).Bun;
  return {
    bunVersion: bun?.version ?? "unknown",
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
    nodeEnv: process.env.NODE_ENV ?? "development",
    startedAt: Date.now(),
    uptimeSec: Math.round(process.uptime()),
  };
};

/** Probe a manifest.json artifact (AOT route map). */
const readManifestRoutes = async (
  paths: readonly string[],
): Promise<Array<Record<string, unknown>> | null> => {
  if (typeof Bun === "undefined") return null;
  for (const candidate of paths) {
    try {
      const file = Bun.file(candidate);
      if (await file.exists()) {
        const doc = (await file.json()) as { routes?: Array<Record<string, unknown>> };
        if (Array.isArray(doc.routes)) return doc.routes;
      }
    } catch {
      // corrupt/missing artifact — try the next candidate
    }
  }
  return null;
};

const routeFromManifest = (r: Record<string, unknown>): KnowledgeRoute | null => {
  const method = String(r.method ?? "");
  const path = String(r.path ?? "");
  if (!method || !path) return null;
  return {
    method,
    path,
    file: r.file ? String(r.file) : null,
    description:
      r.responseType === "json"
        ? "Returns JSON."
        : r.isConstantResponse === true
          ? "Serves a constant (compiled-in) response."
          : r.responseType === "html"
            ? "Returns HTML."
            : r.responseType === "text"
              ? "Returns plain text."
              : "Handles the request.",
    usage: usageSummary((r.usage as Record<string, boolean> | undefined) ?? undefined),
    isConstant: r.isConstantResponse === true,
    hooks: Array.isArray(r.hooks) ? (r.hooks as string[]) : [],
  };
};

const routeFromRegistration = (r: RouteRegistration): KnowledgeRoute => ({
  method: r.method,
  path: r.path,
  file: null,
  description: r.detail?.summary ? String(r.detail.summary) : "Runtime-registered route.",
  usage: r.schema
    ? [
        ...(r.schema.body ? ["validates the request body"] : []),
        ...(r.schema.query ? ["validates the query string"] : []),
        ...(r.schema.params ? ["validates route params"] : []),
        ...(r.schema.headers ? ["validates request headers"] : []),
      ]
    : [],
  isConstant: false,
  hooks: [],
});

/** Probe the published-SDK metadata. */
const readSdk = async (paths: readonly string[]): Promise<KnowledgeSdk | null> => {
  if (typeof Bun === "undefined") return null;
  for (const candidate of paths) {
    try {
      const file = Bun.file(candidate);
      if (!(await file.exists())) continue;
      const pkg = (await file.json()) as {
        name?: string;
        version?: string;
        files?: string[];
      };
      if (!pkg.name) continue;
      return {
        name: pkg.name,
        version: pkg.version ?? "0.0.0",
        location: candidate,
        files: Array.isArray(pkg.files) ? pkg.files.slice(0, 12) : [],
        // Enriched by the debugbar plugin with real git-tag state (see
        // `serveSdks` / the ClientRegistry) — a raw probe reports unknown.
        gitTags: [],
        published: "unknown",
      };
    } catch {
      // skip
    }
  }
  return null;
};

const defaultManifestPaths = [".ignex/manifest.json", "dist/manifest.json"];
const defaultSdkPaths = ["dist/sdk/package.json", ".ignex/sdk/package.json", "dist/sdk.json"];
const defaultDocsPaths = ["docs", "."];

/** Count valid AOT routes without scanning docs, SDKs or retained traces. */
export const countManifestRoutes = async (paths: readonly string[]): Promise<number> => {
  const routes = await readManifestRoutes(paths.length ? paths : defaultManifestPaths);
  return (routes ?? []).filter((route) => routeFromManifest(route) !== null).length;
};

/**
 * Build a `"METHOD /path"` → repo-relative source-file index from the AOT
 * manifest artifact(s). Powers the requests API's `sourceFile` so a trace can
 * point straight at `src/routes/users/[id].get.ts` without any sourcemap.
 * Pure async probe; missing manifests yield an empty index.
 */
export const buildRouteFileIndex = async (
  paths: readonly string[],
): Promise<ReadonlyMap<string, string>> => {
  const candidates = paths.length > 0 ? paths : defaultManifestPaths;
  const routes = await readManifestRoutes(candidates);
  const index = new Map<string, string>();
  if (!routes) return index;
  for (const r of routes) {
    const route = routeFromManifest(r);
    if (route?.file) index.set(`${route.method} ${route.path}`, route.file);
  }
  return index;
};

// ── DB activity (what the app actually does to the database) ────────────────

/** Collapse a SQL statement into a stable pattern: literals → `?`. */
const normalizeSql = (sql: string): string =>
  sql
    .replace(/'(?:[^']|'')*'/g, "?")
    .replace(/\b\d+(?:\.\d+)?\b/g, "?")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);

/** Leading SQL keyword, uppercased (`SELECT`, `INSERT`, …). */
const sqlActionOf = (sql: string): string => {
  const m =
    /^\s*(select|insert|update|delete|replace|create|alter|drop|truncate|begin|commit|rollback|pragma|with)\b/i.exec(
      sql,
    );
  return (m?.[1] ?? "SQL").toUpperCase();
};

/** First table referenced by FROM/INTO/UPDATE/JOIN/TABLE, when parseable. */
const sqlTableOf = (sql: string): string | null => {
  const m = /\b(?:from|into|update|join|table)\s+"?([a-zA-Z_][\w.$]*)"?/i.exec(sql);
  return m?.[1] ?? null;
};

/** Cap on distinct statements listed per route cell + actions kept overall. */
const MAX_DB_ACTIONS = 25;
const MAX_ROUTES_PER_ACTION = 6;

/**
 * Aggregate every `db` span across the retained traces into normalized
 * statement patterns with call counts, total time and the routes that ran
 * them. Pure — the trace store stays untouched.
 */
export const summarizeDbActivity = (traces: readonly RequestTrace[]): KnowledgeDbAction[] => {
  interface Group {
    action: string;
    table: string | null;
    statement: string;
    calls: number;
    totalMs: number;
    routes: Set<string>;
  }
  const groups = new Map<string, Group>();
  for (const trace of traces) {
    const route = trace.route || trace.path;
    for (const span of trace.spans) {
      if (span.kind !== "db") continue;
      const statement = normalizeSql(span.name);
      if (statement === "") continue;
      let group = groups.get(statement);
      if (!group) {
        group = {
          action: sqlActionOf(span.name),
          table: sqlTableOf(span.name),
          statement,
          calls: 0,
          totalMs: 0,
          routes: new Set(),
        };
        groups.set(statement, group);
      }
      group.calls += 1;
      group.totalMs += span.durationMs;
      if (group.routes.size < MAX_ROUTES_PER_ACTION) group.routes.add(route);
    }
  }
  return [...groups.values()]
    .sort((a, b) => b.calls - a.calls || b.totalMs - a.totalMs)
    .slice(0, MAX_DB_ACTIONS)
    .map((g) => ({
      action: g.action,
      table: g.table,
      statement: g.statement,
      calls: g.calls,
      totalMs: Math.round(g.totalMs * 10) / 10,
      routes: [...g.routes],
    }));
};

// ── Project map ("where things live") ────────────────────────────────────────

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
const PRUNED_DIRS = new Set([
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

// ── Documentation inventory ──────────────────────────────────────────────────

/** Extract the doc title from its first `#` heading (falls back to file name). */
const titleFromMarkdown = (source: string, fallback: string): string => {
  for (const line of source.split("\n")) {
    const m = /^#\s+(.+?)\s*#*\s*$/.exec(line);
    if (m?.[1]) return m[1].slice(0, 120);
  }
  return fallback;
};

/** Collect markdown docs under one scan root (a `.md` file or a directory). */
const collectDocsUnderRoot = async (root: string, scanPath: string): Promise<KnowledgeDoc[]> => {
  const absScan = resolve(root, scanPath);
  const docs: KnowledgeDoc[] = [];
  // Display paths are relative to the app root when the doc lives inside it
  // (e.g. `docs/architecture.md`); outside roots keep their absolute path.
  const displayPathOf = (absFile: string): string => {
    const rel = relative(root, absFile);
    return (rel === "" || rel.startsWith("..") ? absFile : rel).split("\\").join("/");
  };
  const addDoc = async (absFile: string): Promise<void> => {
    try {
      const source = await readFile(absFile, "utf8");
      const base = basename(displayPathOf(absFile));
      docs.push({
        path: displayPathOf(absFile),
        title: titleFromMarkdown(source, base.replace(/\.md$/i, "")),
      });
    } catch {
      // unreadable doc — skip it, never break the KT page
    }
  };
  const stat = await readdir(absScan, { withFileTypes: true }).then(
    (entries) => ({ ok: true as const, entries }),
    () => ({ ok: false as const }),
  );
  if (!stat.ok) {
    // Not a directory — maybe it IS a markdown file.
    if (/\.md$/i.test(scanPath)) await addDoc(absScan);
    return docs;
  }
  for (const entry of stat.entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".") || PRUNED_DIRS.has(entry.name)) continue;
    if (entry.isFile() && /\.md$/i.test(entry.name)) {
      await addDoc(join(absScan, entry.name));
    } else if (entry.isDirectory()) {
      const sub = join(absScan, entry.name);
      let subEntries: Dirent[] = [];
      try {
        subEntries = await readdir(sub, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const subEntry of subEntries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (subEntry.isFile() && /\.md$/i.test(subEntry.name)) {
          await addDoc(join(sub, subEntry.name));
        }
      }
    }
  }
  return docs;
};

/**
 * Scan the configured roots for markdown docs and return a deduped inventory
 * (`README.md` first, then alphabetical), capped at `limit` entries (default 40 —
 * the KT sidebar cap).
 */
export const scanDocsInventory = async (
  root: string,
  paths?: readonly string[],
  limit = 40,
): Promise<KnowledgeDoc[]> => {
  const seen = new Set<string>();
  const docs: KnowledgeDoc[] = [];
  for (const scanPath of paths?.length ? paths : defaultDocsPaths) {
    for (const doc of await collectDocsUnderRoot(root, scanPath)) {
      if (seen.has(doc.path)) continue;
      seen.add(doc.path);
      docs.push(doc);
    }
  }
  return docs
    .sort((a, b) => {
      const readme = (p: string) => (basename(p).toLowerCase() === "readme.md" ? 0 : 1);
      return readme(a.path) - readme(b.path) || a.path.localeCompare(b.path);
    })
    .slice(0, limit);
};

/** Full inventory without the display cap — the Docs panel read gate reads only these. */
export const listAllDocs = (root: string, paths?: readonly string[]): Promise<KnowledgeDoc[]> =>
  scanDocsInventory(root, paths, 10_000);

/** File name of a path (works with `/` separators only — paths are normalized). */
const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * Build the app knowledge snapshot. Async only because AOT artifacts, the
 * project map and the docs inventory are read from disk; the interpreted
 * route map and all runtime facts are synchronous.
 */
export const buildAppKnowledge = async (
  options: KnowledgeOptions & { router?: IgnexRouter; traces?: readonly RequestTrace[] },
): Promise<AppKnowledge> => {
  const {
    router,
    serviceName,
    version = "0.0.0",
    lifecycle = {},
    plugins = [],
    traces = [],
  } = options;
  const manifestPaths = options.manifestPaths?.length
    ? options.manifestPaths
    : defaultManifestPaths;
  const sdkPaths = options.sdkPaths?.length ? options.sdkPaths : defaultSdkPaths;
  const root = options.projectRoot ?? process.cwd();

  let routes: KnowledgeRoute[] = [];
  if (router) {
    routes = router.listRoutes().map(routeFromRegistration);
  } else {
    const manifestRoutes = await readManifestRoutes(manifestPaths);
    routes = (manifestRoutes ?? [])
      .map(routeFromManifest)
      .filter((r): r is KnowledgeRoute => r !== null)
      .sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  }

  const pluginRows: KnowledgePlugin[] = plugins.map((name) => ({
    name,
    description: KNOWN_PLUGINS[name] ?? "Custom application plugin.",
  }));

  const stageRows: KnowledgeStage[] = Object.entries(lifecycle).map(([name, hookCount], index) => ({
    name,
    hookCount,
    order: index,
  }));

  const [areas, docs] = await Promise.all([
    scanProjectAreas(root),
    scanDocsInventory(root, options.docsPaths),
  ]);

  return {
    serviceName,
    version,
    debugMode: true,
    environment: envSummary(),
    runtime: runtimeInfo(),
    routes,
    plugins: pluginRows,
    lifecycle: stageRows,
    spanKinds: Object.keys(spanKindNames) as SpanKind[],
    sdk: await readSdk(sdkPaths),
    areas,
    docs,
    dbActions: summarizeDbActivity(traces),
    notes: [],
  };
};

export { formatKnowledgeMarkdown } from "./knowledge-markdown";
