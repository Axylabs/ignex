/**
 * Phase 2: Serializer Precompilation
 *
 * Emits specialized JSON serializers for route response schemas.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DiagnosticCodes, errorMessage } from "../diagnostics";
import type { CompilerContext, CompilerOptions, ModuleInfo, RouteIR } from "../types";
import { writeGuarded } from "./artifacts";
import { cloneSchema, forEachRouteWithSchema, isStandardSchema, STATUS_KEY } from "./schema-loader";

/** Fallback serializer emitted when fast-json-stringify can't compile a schema. */
const FALLBACK_SERIALIZER_SRC = `export default (input) => JSON.stringify(input);
`;

/**
 * Minimal shape used from fast-json-stringify: compile a JSON schema into a
 * dedicated serialize function. Kept structural so the CJS/ESM interop
 * (`mod.default ?? mod`) stays a single documented cast at the import site.
 */
type FastJson = (schema: Record<string, unknown>) => (input: unknown) => string;

const pickResponseSchema = (responseSchema: unknown): unknown => {
  if (!responseSchema || typeof responseSchema !== "object") {
    return undefined;
  }
  const rs = responseSchema as Record<string, unknown>;

  if (isStandardSchema(responseSchema)) {
    return responseSchema;
  }

  if ("type" in rs) {
    return responseSchema;
  }

  return rs[200] ?? rs["200"] ?? responseSchema;
};

const getStatusSchemas = (responseSchema: unknown): Record<string, unknown> | null => {
  if (!responseSchema || typeof responseSchema !== "object") return null;
  const rs = responseSchema as Record<string, unknown>;

  const statusKeys = Object.keys(rs).filter((k) => STATUS_KEY.test(k));
  if (statusKeys.length === 0) return null;

  const out: Record<string, unknown> = {};

  for (const status of statusKeys) {
    const s = rs[status];
    if (s) {
      out[status] = s;
    }
  }

  return Object.keys(out).length > 0 ? out : null;
};

export const precompileSerializers = async (
  routes: readonly RouteIR[],
  modules: readonly ModuleInfo[],
  opts: CompilerOptions,
  ctx: CompilerContext,
): Promise<readonly RouteIR[]> => {
  if (!opts.precompileSerializers) {
    return routes;
  }

  let fastJson: FastJson | undefined;

  try {
    const mod = await import("fast-json-stringify");
    fastJson = (mod.default ?? mod) as FastJson;
  } catch {
    ctx.diagnostics.warn({
      code: DiagnosticCodes.SerializerFallback,
      message:
        "fast-json-stringify unavailable. Serializer precompilation skipped; falling back to JSON.stringify.",
    });
    return routes;
  }

  const serializersDir = join(opts.outDir, "serializers");
  mkdirSync(serializersDir, { recursive: true });

  return forEachRouteWithSchema(
    routes,
    modules,
    ctx,
    (route) => route.analysis.responseType === "json" || route.analysis.usage.json === true,
    async (route, mod, schema) => {
      const multiStatus = getStatusSchemas(schema.response);
      const responseSchema = pickResponseSchema(schema.response);

      if (!multiStatus && !responseSchema) {
        return null;
      }

      const byStatus: Record<string, string> = {};
      const schemasToCompile = multiStatus ?? { "200": responseSchema };

      for (const [status, statusSchema] of Object.entries(schemasToCompile)) {
        const fileName = `${route.codegen.handlerRef}.${status}.mjs`;
        const importName = `serialize_${route.codegen.handlerRef}_${status}`;

        // Standard Schema fallback: safe JSON.stringify serializer
        if (isStandardSchema(statusSchema)) {
          ctx.diagnostics.warn({
            code: DiagnosticCodes.StandardSchemaRuntime,
            message: `Standard-Schema response for ${route.source.method} ${route.source.path} (${status}) has no build-time serializer; using JSON.stringify fallback.`,
            file: mod.path,
          });
          const code = FALLBACK_SERIALIZER_SRC;

          writeGuarded(join(serializersDir, fileName), code, ctx, fileName);
          byStatus[status] = importName;
          continue;
        }

        let cloned: Record<string, unknown>;
        try {
          cloned = cloneSchema<Record<string, unknown>>(statusSchema);
        } catch (error) {
          ctx.diagnostics.warn({
            code: DiagnosticCodes.SerializerFallback,
            message: `Response schema clone failed for ${route.source.method} ${route.source.path} (${status}): ${errorMessage(error)}; using JSON.stringify fallback.`,
            file: mod.path,
          });
          continue;
        }

        try {
          fastJson(cloned);

          const code = `import fastJson from "fast-json-stringify";

const schema = ${JSON.stringify(cloned)};

const serialize = fastJson(schema);

export default serialize;
`;

          writeGuarded(join(serializersDir, fileName), code, ctx, fileName);
          byStatus[status] = importName;
        } catch (error) {
          // If schema compilation fails, fall back to JSON.stringify
          ctx.diagnostics.warn({
            code: DiagnosticCodes.SerializerFallback,
            message: `Response schema compilation failed for ${route.source.method} ${route.source.path} (${status}): ${errorMessage(error)}; using JSON.stringify fallback.`,
            file: mod.path,
          });

          const code = FALLBACK_SERIALIZER_SRC;

          writeGuarded(join(serializersDir, fileName), code, ctx, fileName);
          byStatus[status] = importName;
        }
      }

      if (Object.keys(byStatus).length === 0) {
        return null;
      }

      ctx.logger.info(`Precompiled serializer for ${route.source.method} ${route.source.path}`);

      const jsonSerializer = byStatus["200"] ?? Object.values(byStatus)[0];

      return {
        ...route,
        decisions: {
          ...route.decisions,
          serializers: {
            ...(jsonSerializer !== undefined ? { json: jsonSerializer } : {}),
            byStatus,
          },
        },
      };
    },
  );
};
