/**
 * @fileoverview Knowledge transfer (KT) — a living "how this app works" doc.
 *
 * The debug dashboard's KT page is generated from real artifacts, never from
 * prose that drifts: the AOT route map (manifest.json), the interpreted
 * router's registrations, registered plugins, lifecycle stage inventory, the
 * environment, the published-SDK metadata, the project layout on disk
 * ("where things live", `kt-areas.ts`), the repository's markdown docs (the
 * documentation inventory, `kt-docs.ts`), and the DB activity actually
 * observed across retained request traces (`kt-db-activity.ts`). Every
 * developer opening the dashboard sees exactly what this deployment does and
 * where everything lives — no onboarding doc needed.
 */

import type { IgnexRouter, RouteRegistration } from "../http/router";
import { maskCredentials } from "../platform/redact";
import { scanProjectAreas } from "./kt-areas";
import { summarizeDbActivity } from "./kt-db-activity";
import { scanDocsInventory } from "./kt-docs";
import { spanKindNames } from "./span-kind-names";
import type {
  AppKnowledge,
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
