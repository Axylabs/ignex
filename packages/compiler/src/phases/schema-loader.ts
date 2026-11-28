/**
 * Build-time route schema loader.
 *
 * Bun 1.4 edition:
 * - dynamic import remains native Bun TS import
 * - structuredClone for schema cloning
 * - cache is keyed by file content hash and never caches failures, so a
 *   transient import error does not poison the rest of the build.
 */

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { DiagnosticCodes, type DiagnosticCollector, errorMessage } from "../diagnostics";
import type { CompilerContext, ModuleInfo, RouteIR } from "../types";
import { hashString } from "../utils/hash";
import { convertSchemaDoc } from "./schema-convert";

/** Cap for the module precompilation cache (FIFO) so long-lived dev servers don't grow unboundedly. */
const MODULE_CACHE_MAX = 256;

const moduleCache = new Map<string, LoadedRouteModule>();

const cacheModule = (key: string, value: LoadedRouteModule): void => {
  if (moduleCache.size >= MODULE_CACHE_MAX) {
    const oldest = moduleCache.keys().next().value;
    if (oldest !== undefined) moduleCache.delete(oldest);
  }
  moduleCache.set(key, value);
};

/** Expose a reset for tests and long-lived processes. */
export const clearModuleCache = (): void => {
  moduleCache.clear();
};

const contentHash = (absPath: string): string => {
  try {
    return hashString(readFileSync(absPath, "utf-8"));
  } catch {
    return "unreadable";
  }
};

export const loadRouteModule = async (
  absPath: string,
  diagnostics?: DiagnosticCollector,
  handlerExportName?: string,
): Promise<LoadedRouteModule | undefined> => {
  const key = `${absPath}#${contentHash(absPath)}#${handlerExportName ?? "default"}`;

  if (moduleCache.has(key)) {
    return moduleCache.get(key);
  }

  try {
    const url = pathToFileURL(absPath).href;
    const mod = (await import(url)) as LoadedRouteModule;

    // Named-export routes (`export const httpGet = get(...)`) attach their
    // schema to the exported handler via `attachSchema`; default-export routes
    // attach it to `mod.default`.
    const handler = handlerExportName ? mod?.[handlerExportName] : mod?.default;

    const inlineSchema =
      handler != null && typeof handler === "object" && "schema" in handler
        ? handler.schema
        : typeof handler === "function" && "schema" in handler
          ? handler.schema
          : undefined;

    const schema = mod?.schema ?? inlineSchema;
    const normalized = schema === undefined ? mod : { ...mod, schema };

    cacheModule(key, normalized);

    return normalized;
  } catch (error) {
    // Do NOT cache failures: a transient error must not stick for the process.
    diagnostics?.warn({
      code: DiagnosticCodes.ModuleLoadFailed,
      message: `Failed to load module for precompilation: ${errorMessage(error)}`,
      file: absPath,
    });

    return undefined;
  }
};

export { isStandardSchema, STATUS_KEY } from "./schema-marker";

/**
 * Minimal shape of a loaded user route module — the boundary type for the
 * dynamic `import()` of app code, which is genuinely untyped. Consumers
 * narrow `handler` / `schema` at their own use site.
 */
export interface LoadedRouteModule {
  default?: unknown;
  schema?: unknown;
  [exportName: string]: unknown;
}

/**
 * Deep-clone a parsed JSON schema so precompilation can mutate a private copy.
 * `structuredClone` preserves everything the JSON round-trip would drop; the
 * JSON fallback is the escape hatch for schema-like objects with functions.
 */
export const cloneSchema = <T>(value: unknown): T => {
  try {
    return structuredClone(value) as T;
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
};

/**
 * Shared precompilation loop — load each route's module + schema and let the
 * caller emit validators/serializers for it.
 *
 * Handles the common pass-through cases (route not selected, no schema
 * export, module/schema missing) and always preserves the original route
 * order. `process` returns an enriched `RouteIR` to replace the original, or
 * `null` to keep it unchanged. Shared by `validators.ts` and `serializers.ts`.
 */
export const forEachRouteWithSchema = async (
  routes: readonly RouteIR[],
  modules: readonly ModuleInfo[],
  ctx: CompilerContext,
  shouldProcess: (route: RouteIR) => boolean,
  process: (
    route: RouteIR,
    mod: ModuleInfo,
    schema: Record<string, unknown>,
  ) => Promise<RouteIR | null>,
): Promise<readonly RouteIR[]> => {
  const nextRoutes: RouteIR[] = [];

  for (const route of routes) {
    if (!shouldProcess(route)) {
      nextRoutes.push(route);
      continue;
    }

    const mod = modules[route.source.moduleIdx];

    if (!mod?.schemaExport) {
      nextRoutes.push(route);
      continue;
    }

    const routeModule = await loadRouteModule(
      mod.path,
      ctx.diagnostics,
      route.analysis.handlerExportName,
    );
    const schema = routeModule?.schema;

    if (!schema || typeof schema !== "object") {
      nextRoutes.push(route);
      continue;
    }

    // Convert Standard-Schema parts to plain JSON Schema once at build time so
    // precompiled validators/serializers (and OpenAPI via `schemaDoc`) see
    // plain JSON Schema instead of a `~standard` runtime-only object.
    const convertedSchema = await convertSchemaDoc(schema as Record<string, unknown>);

    nextRoutes.push((await process(route, mod, convertedSchema)) ?? route);
  }

  return nextRoutes;
};
