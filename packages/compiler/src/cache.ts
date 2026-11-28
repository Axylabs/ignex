/**
 * @fileoverview Incremental build cache.
 *
 * A lightweight content-hash cache: when none of the build inputs changed
 * (route files, app config, hooks, effective options, compiler version), the
 * previous build outputs are reused and the whole pipeline is skipped.
 *
 * This is a whole-build "no-op" cache (like most framework build caches), NOT
 * parse-level incremental compilation. Parse-level incremental builds are
 * future work.
 *
 * Uses `node:fs/promises` for portability across Bun and Node runtimes.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative } from "node:path";
import { DiagnosticCodes, errorMessage } from "./diagnostics";
import { isRouteFile } from "./phases/discovery";
import type { CompilerContext, CompilerOptions, OptimizationMeta } from "./types";
import { hashString } from "./utils/hash";
import { projectPath } from "./utils/path";

/**
 * Bump when the generated output format changes so stale caches are
 * invalidated even if inputs are identical.
 *
 * 0.9.0 — linker always bundles (routes/modules compiled into the artifact);
 * helper DCE delegated to the bundler; `treeshakeRuntime` removed.
 * 0.9.1 — dispatch-shell specialization: per-route `__wrapStatic` /
 * `__wrapStaticSync` variants, build-time HEAD for constant GETs, dev heat
 * capture (`heatCapture`).
 * 0.9.2 — routes.d.ts emits quoted param keys (always-valid TS identifiers);
 * cached companion artifacts regenerate on cache hits, but the version bump
 * keeps every stored record's semantics aligned with the new artifact shape.
 * 0.9.4 — bootstrap: `maxRequestBodySize` defaults to the core 64MB constant;
 * websocket handlers get an injected default `maxPayloadLength`; graceful
 * shutdown (SIGTERM/SIGINT drain) emitted for config-less apps too.
 * 0.9.9 — native-loader resolution: loader now prefers the castrum checkout
 * hosting `IGNEX_NATIVE_PATH` for the TS integration layer — generated-server
 * native loading changes, so stale whole-build caches must be invalidated.
 * 0.9.10 — native selection: `queryPairs` is FFI-bound (native ≥512B,
 * `SIZE_GATES.queryPairs`) behind the decoder-compatibility probe,
 * `aeadEncrypt`/`crc32`/`validateUuid` are bound to the C-ABI transport, and
 * the pinned EdDSA JWT ops now actually resolve their addon symbol (the
 * napi `jwtSignEddsa` vs op name `jwtSignEdDsa` mismatch defeated the pin) —
 * the SELECTION baked into generated servers changed on Bun.
 * 0.9.15 — WS1 lifecycle fusion: generated headers now emit the fused
 * lifecycle dispatchers (`__fused`/`__fusedOK`/`__runPreParse`/`__runAfter`)
 * and route lanes call them; generated output shape changed, so stale whole-
 * build caches must be invalidated.
 * 0.9.17 — pre-aborted short-circuit: every route core fn now starts with
 * `if (req.signal.aborted) return __abortedResponse;` (the shared empty 200 the
 * interpreted lifecycle already returned), so a disconnected client pays no
 * context/hook/handler work. Generated output shape changed.
 * 0.9.18 — memoized static response headers: `__withBody` now hands a boot-
 * built base `Headers` (content-type + `__DEFAULT_HEADERS`) straight to
 * `Response` and sets only the dynamic content-length per request, instead of
 * looping N `Headers.set` calls. Generated output shape changed.
 * 0.9.19 — `__withBody` clones the memoized base when per-request `init.headers`
 * are present (one native `Headers` copy) instead of re-building the record and
 * re-applying every static default with a `Headers.set` each. Generated output
 * shape changed.
 * 0.9.20 — static-default passthrough: a raw `Response`, the 404/405 fallback,
 * an OPTIONS preflight, an error response and a pre-handler short-circuit now
 * carry `__DEFAULT_HEADERS` (`server.headers` + plugin `responseDefaults`)
 * through `__decorateWithDefaults`; only `__withBody`-built replies did before,
 * so those paths missed them on Bun 1.4.2. Generated output shape changed.
 * 0.9.21 — WebSocket limits (A4): the generated `websocket` option now merges
 * per-route transport limits strictest-wins (`mergeWSLimits`) over an app/base
 * `__wsBase`; WS apps terminate connections on shutdown (`__server.stop(true)`)
 * instead of wedging the drain deadline. Generated output shape changed.
 * 0.9.22 — plugin-member merge on the specialized tier: the emitted ctx is now
 * the ROUTE ∪ PLUGIN-LAYER usage union, so a plugin's declared members
 * (`headers`/`req`/`method`, and any future `session`/`compression`/`openapi`)
 * are always present on lean routes. Generated output shape changed.
 * 0.9.23 — response-literal static promotion: a route whose handler returns a
 * constant `new Response(body, init)` (primitive body + static
 * `status`/`statusText`/`headers`) is now hoisted to a pre-built table-bound
 * Response exactly like a constant JSON return. Generated output shape changed.
 * 0.9.25 — error reporting: boot catch via `reportPluginBootFailure`;
 * `__handleError` hands context to `errorToResponse`. 0.9.26 — docs-only edit.
 * 0.9.27 — hardened prod serve: `development=false`, a `Bun.serve` error hook,
 * a boot-failure report, and a drain that awaits `stop()`.
 * 0.9.28 — shared request-independent instances: the 503 handler-timeout
 * Response (`__TIMEOUT_RESPONSE`) and the 404 miss headers (`__MISS_HEADERS`)
 * are built once at module load; the static wrappers hoist the
 * `__extractServer` call (one per request, not two); the 404/405 fallback and
 * the OPTIONS preflight extract the path with core's zero-allocation
 * `pathnameOf` (consistent with `ctx.path`) instead of a per-request
 * `new URL`. Generated output shape changed.
 * 0.9.29–0.9.31 — canonical/embedded OpenAPI, typed method-aware clients,
 * plugin routes, app-scoped caches, default hooksDir, opt-in native routes,
 * and fail-closed unresolved dependencies. 0.9.32 keeps castrum external;
 * 0.9.33 adds AOT header caps and preserves handler timeouts. 0.9.34 changes
 * linker externalization policy (absent @ignex/nova family is silently
 * externalized — no IGN_LINK_FAILED diagnostic) and AOT boot init ordering.
 * */
export const COMPILER_CACHE_VERSION = "0.9.34";

const CACHE_FILE = ".ignex-cache.json";

interface CacheRecord {
  readonly version: string;
  readonly fingerprint: string;
  readonly outFile: string;
  readonly timestamp: string;
  readonly meta?: OptimizationMeta;
  /** Per-route fingerprints from the build that wrote this record. */
  readonly routes?: RouteFingerprint[];
}

/** Per-route cache fingerprint: relative path + content + codegen version. */
export interface RouteFingerprint {
  readonly relPath: string;
  readonly fingerprint: string;
}

/** Route change summary derived from comparing two fingerprint sets. */
export interface RouteChangeSet {
  readonly changed: string[];
  readonly unchanged: string[];
}

/**
 * Walk `dir` for fingerprinting. Symlinked directories are followed at most
 * once per real target (same cycle guard as discovery's `scanDirectory`): the
 * fingerprint must stay a finite, deterministic function of the tree even when
 * it contains symlink cycles.
 */
const listFiles = (dir: string, base = "", seen: Set<string> = new Set()): string[] => {
  const out: string[] = [];

  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch {
    return out;
  }
  if (seen.has(realDir)) return out;
  seen.add(realDir);

  let entries: string[];
  try {
    // Sorted for a deterministic fingerprint: `readdir` order is
    // OS-dependent, and the fingerprint hashes files in enumeration order —
    // an unsorted walk made the same tree hash differently across machines.
    entries = readdirSync(dir).sort();
  } catch {
    return out;
  }

  for (const entry of entries) {
    if (entry.startsWith(".") || entry === "node_modules") continue;

    const abs = join(dir, entry);
    const rel = join(base, entry).replace(/\\/g, "/");

    let isDir = false;
    try {
      isDir = statSync(abs).isDirectory();
    } catch {
      continue;
    }

    if (isDir) {
      out.push(...listFiles(abs, rel, seen));
    } else {
      out.push(rel);
    }
  }

  return out;
};

const hashFile = (absPath: string): string => {
  try {
    const content = readFileSync(absPath, "utf-8");
    // Content ONLY — deliberately no mtime. Mixing mtime into the fingerprint
    // made `git checkout`/`touch`/copy invalidate the whole-build cache even
    // when every byte was identical, so builds logged "0 route(s) changed"
    // yet still performed a full rebuild.
    return `${hashString(content)}`;
  } catch {
    // Distinguish a DELETED file (cache miss as normal) from an unreadable one
    // (permission error, transient FS fault) so the cache never treats the
    // latter as if the file simply vanished.
    return existsSync(absPath) ? "unreadable" : "missing";
  }
};

/**
 * Companion artifacts produced alongside the server entry. On a cache hit the
 * generated server imports precompiled validators/serializers, so stale or
 * missing companions mean broken output — treat them as a cache miss.
 */
const missingCompanionArtifacts = (opts: CompilerOptions): boolean => {
  const required: string[] = ["manifest.json"];

  if (opts.generateTypes) required.push("routes.d.ts");
  if (opts.generateClient) required.push("client.ts", "client.d.ts");
  if (opts.generateOpenAPI) required.push("openapi.json");
  if (opts.precompileValidators) required.push("validators");
  if (opts.precompileSerializers) required.push("serializers");

  return required.some((rel) => !existsSync(join(opts.outDir, rel)));
};

const stableOptions = (opts: CompilerOptions): string => {
  const keys = Object.keys(opts).sort();
  const parts: string[] = [];

  for (const key of keys) {
    const value = (opts as unknown as Record<string, unknown>)[key];
    if (value === undefined) continue;
    // Functions serialize as `undefined` under plain JSON.stringify — two
    // builds with different function-valued options (filter/onError/transform
    // callbacks) would collide on the same fingerprint and the cache could
    // serve the PREVIOUS build's output. Include the function source so a
    // behavior change is a fingerprint change.
    parts.push(
      `${key}=${JSON.stringify(value, (_k, v) => (typeof v === "function" ? `[fn:${v.toString()}]` : v))}`,
    );
  }

  return parts.join("&");
};

/**
 * Resolve the on-disk `@ignex/core` package directory so its shipped source can
 * be fingerprinted. The linker bundles `@ignex/core` into the output, so a core
 * source change must invalidate the cache even when routes/hooks/config are
 * unchanged.
 */
const corePackageDir = (): string | undefined => {
  const req = createRequire(import.meta.url);

  // Installed layout: node_modules/@ignex/core/package.json (via exports).
  try {
    return dirname(req.resolve("@ignex/core/package.json"));
  } catch {
    // Workspace/source layout (no node_modules symlinks): resolve the main
    // entry (<root>/src/index.ts) and climb to the package root.
    try {
      const entry = req.resolve("@ignex/core");
      const root = dirname(dirname(entry)); // <root>/src → <root>
      return existsSync(join(root, "package.json")) ? root : undefined;
    } catch {
      return undefined;
    }
  }
};

/**
 * Compute the whole-build content fingerprint used by the incremental cache.
 *
 * Mixes the compiler cache version, the stable option projection, and the
 * content hashes of every file under `routesDir`/`hooksDir` plus the app
 * config. Two builds with the same fingerprint are guaranteed to emit
 * identical output, so a cache hit is safe.
 *
 * @param opts - The validated compiler options.
 * @returns A stable content fingerprint string.
 */
export const computeFingerprint = (opts: CompilerOptions): string => {
  // NOTE: the fingerprint DELIBERATELY excludes most of the environment
  // (IGNEX_NATIVE, IGNEX_FFI_MODE, PORT, …). Generated code is env-
  // independent: native degrades at RUNTIME, not at codegen, and PORT is read
  // at runtime via `process.env.PORT`. Do NOT add env vars here without also
  // proving the generated output depends on them — a future "generate
  // native-specific code" feature must bump COMPILER_CACHE_VERSION instead
  // (see scripts/check-cache-versions.ts).
  //
  // EXCEPTION — NODE_ENV and IGNEX_DEBUG DO change generated output: the
  // dev-only plugin elimination (`isProductionBuild` in
  // phases/analysis/app-config.ts) drops provably-disabled `debugbar()`
  // instances from the AOT decision, which changes route shapes (constant
  // hoisting, context specialization). A production build must never poison
  // the dev cache with eliminated routes (and vice versa), so both values
  // are part of the fingerprint.
  const chunks: string[] = [
    COMPILER_CACHE_VERSION,
    stableOptions(opts),
    `env:NODE_ENV=${process.env.NODE_ENV ?? ""}`,
    `env:IGNEX_DEBUG=${process.env.IGNEX_DEBUG ?? ""}`,
  ];

  const hashDir = (dir: string) => {
    for (const rel of listFiles(dir)) {
      chunks.push(`${rel}:${hashFile(join(dir, rel))}`);
    }
  };

  if (opts.routesDir && existsSync(opts.routesDir)) {
    hashDir(opts.routesDir);
  }

  if (opts.hooksDir && existsSync(opts.hooksDir)) {
    hashDir(opts.hooksDir);
  }

  // Same default as phases/analysis/app-config.ts: when no explicit app config
  // is passed, `./src/app.config.ts` is still a build input.
  const appConfigPath = opts.appConfig ?? "./src/app.config.ts";
  if (existsSync(projectPath(appConfigPath))) {
    chunks.push(`appConfig:${hashFile(projectPath(appConfigPath))}`);
    // The app config IMPORTS project files that the generated server bundles
    // (db.ts, middleware/*, models, views, …). They are runtime inputs, so a
    // content change must invalidate the whole-build cache exactly like a
    // route edit does. Hash every file under the app-config directory except
    // subtrees already hashed above (routesDir/hooksDir) — bounded to the
    // app's own sources, never node_modules or dotdirs (listFiles skips both).
    const appDir = dirname(projectPath(appConfigPath));
    const excludedPrefixes = [opts.routesDir, opts.hooksDir]
      .filter((dir): dir is string => typeof dir === "string" && existsSync(dir))
      .map((dir) => {
        let rel = "";
        try {
          rel = relative(appDir, realpathSync(dir)).replace(/\\/g, "/");
        } catch {
          rel = "";
        }
        return rel === "" || rel.startsWith("..") ? null : `${rel}/`;
      })
      .filter((prefix): prefix is string => prefix !== null);
    for (const rel of listFiles(appDir)) {
      if (excludedPrefixes.some((prefix) => rel.startsWith(prefix))) continue;
      chunks.push(`appSrc/${rel}:${hashFile(join(appDir, rel))}`);
    }
  }

  const core = corePackageDir();
  if (core && existsSync(core)) {
    chunks.push(`core:${hashFile(join(core, "package.json"))}`);
    const coreSrc = join(core, "src");
    if (existsSync(coreSrc)) {
      for (const rel of listFiles(coreSrc)) {
        chunks.push(`core/src/${rel}:${hashFile(join(coreSrc, rel))}`);
      }
    }
  }

  return hashString(chunks.join("\n"));
};

// ---------------------------------------------------------------------------
// Route-granular fingerprints (parse-level incrementality foundation)
// ---------------------------------------------------------------------------

/**
 * Content-keyed fingerprint for a single route file. The codegen version is
 * mixed in so a codegen change invalidates every route even when contents are
 * identical; options are intentionally NOT mixed in — option drift already
 * invalidates the whole-build fingerprint, and this fingerprint exists purely
 * to isolate which route contents changed.
 */
export const computeRouteFingerprint = (
  relPath: string,
  source: string,
  version: string = COMPILER_CACHE_VERSION,
): string => hashString([version, relPath, source].join("\n"));

/** Hash a route file's raw content (no mtime — stable across identical files). */
const hashRouteContent = (absPath: string): string => {
  try {
    return hashString(readFileSync(absPath, "utf-8"));
  } catch {
    return "missing";
  }
};

/**
 * Scan the routes directory and fingerprint every route source file, sorted
 * by relative path so the set is deterministic regardless of FS order.
 *
 * @param opts - The validated compiler options.
 * @param routeFiles - Optional precomputed route-file relPaths (e.g. the
 *   discovery phase's `files` list). Providing it skips a second directory
 *   walk on full rebuilds; non-route entries are filtered defensively, so
 *   passing a raw scan list is always safe.
 */
export const fingerprintRouteFiles = (
  opts: CompilerOptions,
  routeFiles?: readonly string[],
): RouteFingerprint[] => {
  if (!opts.routesDir || !existsSync(opts.routesDir)) return [];

  const rels = routeFiles ?? listFiles(opts.routesDir);
  const out: RouteFingerprint[] = [];
  for (const rel of rels) {
    if (!isRouteFile(rel)) continue;
    out.push({
      relPath: rel,
      fingerprint: computeRouteFingerprint(rel, hashRouteContent(join(opts.routesDir, rel))),
    });
  }

  out.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return out;
};

/**
 * Compare two fingerprint sets and classify each route as changed or
 * unchanged. Order-independent: both sets are keyed by relative path, and a
 * route present in exactly one set counts as changed (added or deleted).
 */
export const diffRouteFingerprints = (
  prev: readonly RouteFingerprint[],
  current: readonly RouteFingerprint[],
): RouteChangeSet => {
  const prevByPath = new Map(prev.map((r) => [r.relPath, r.fingerprint]));
  const currentByPath = new Map(current.map((r) => [r.relPath, r.fingerprint]));

  const changed: string[] = [];
  const unchanged: string[] = [];

  const allPaths = new Set<string>([...prevByPath.keys(), ...currentByPath.keys()]);
  for (const relPath of allPaths) {
    if (prevByPath.get(relPath) === currentByPath.get(relPath)) {
      unchanged.push(relPath);
    } else {
      changed.push(relPath);
    }
  }

  changed.sort();
  unchanged.sort();
  return { changed, unchanged };
};

/**
 * Diff the current routes directory against the routes recorded in the last
 * stored cache. Returns `undefined` when there is no cached route fingerprint
 * set (e.g. the cache predates route fingerprinting) or no cache exists.
 *
 * `routeFiles` (a precomputed discovery file list) is forwarded to
 * {@link fingerprintRouteFiles} to skip a redundant directory walk.
 */
export const computeRouteChanges = (
  opts: CompilerOptions,
  routeFiles?: readonly string[],
): RouteChangeSet | undefined => {
  const record = readCache(opts);
  if (!record?.routes) return undefined;
  return diffRouteFingerprints(record.routes, fingerprintRouteFiles(opts, routeFiles));
};

const cachePath = (opts: CompilerOptions): string => join(opts.outDir, CACHE_FILE);

const readCache = (opts: CompilerOptions): CacheRecord | undefined => {
  const file = cachePath(opts);
  if (!existsSync(file)) return undefined;

  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as CacheRecord;
    return parsed && parsed.version === COMPILER_CACHE_VERSION ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Returns the cached build (code + outFile) when inputs are unchanged and the
 * previous output still exists on disk, otherwise `undefined`.
 *
 * @param fingerprint - Precomputed whole-build fingerprint. The orchestrator
 *   computes it once per build and shares it with {@link storeCache}; when
 *   omitted it is computed here (standalone callers).
 */
export const tryCachedBuild = async (
  opts: CompilerOptions,
  ctx: CompilerContext,
  fingerprint?: string,
): Promise<{ code: string; outFile: string; meta?: OptimizationMeta } | undefined> => {
  try {
    const record = readCache(opts);
    if (!record) return undefined;

    if (record.fingerprint !== (fingerprint ?? computeFingerprint(opts))) return undefined;

    // Hardening: a tampered or hand-edited record must not point the read
    // outside outDir (e.g. `"outFile": "../secrets.txt"` would feed an
    // arbitrary file into the build output). Contained paths only.
    if (typeof record.outFile !== "string" || record.outFile.length === 0) return undefined;
    const outFile = join(opts.outDir, record.outFile);
    const rel = relative(opts.outDir, outFile);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      ctx.diagnostics.warn({
        code: DiagnosticCodes.BuildCacheInvalid,
        message: `Build cache ignored — recorded output escapes outDir: ${record.outFile}`,
      });
      return undefined;
    }
    if (!existsSync(outFile)) return undefined;

    // A server entry whose validators/serializers/artifacts were deleted is
    // broken output — rebuild rather than serving stale imports.
    if (missingCompanionArtifacts(opts)) {
      ctx.logger.info("Incremental cache miss — companion artifacts missing or stale.");
      return undefined;
    }

    const code = await readFile(outFile, "utf-8");
    ctx.logger.info(`Incremental cache hit — skipping build (${record.outFile}).`);

    return { code, outFile, ...(record.meta ? { meta: record.meta } : {}) };
  } catch (error) {
    ctx.diagnostics.warn({
      code: DiagnosticCodes.BuildCacheInvalid,
      message: `Build cache could not be read: ${errorMessage(error)}`,
    });
    return undefined;
  }
};

/**
 * Persist the current build's fingerprint so the next build can be skipped.
 *
 * @param fingerprint - Precomputed whole-build fingerprint (shared with
 *   {@link tryCachedBuild} so the tree is hashed once per build).
 * @param routeFiles - Precomputed discovery file list, forwarded to
 *   {@link fingerprintRouteFiles} to skip a redundant directory walk.
 */
export const storeCache = async (
  opts: CompilerOptions,
  ctx: CompilerContext,
  outPath: string,
  meta?: OptimizationMeta,
  fingerprint?: string,
  routeFiles?: readonly string[],
): Promise<void> => {
  try {
    const record: CacheRecord = {
      version: COMPILER_CACHE_VERSION,
      fingerprint: fingerprint ?? computeFingerprint(opts),
      outFile: relative(opts.outDir, outPath).replace(/\\/g, "/"),
      timestamp: new Date().toISOString(),
      routes: fingerprintRouteFiles(opts, routeFiles),
      ...(meta ? { meta } : {}),
    };

    // Atomic write (temp + rename): a crash or a second concurrent build
    // (dev watcher + `ignex build`) can never leave a truncated .json that a
    // reader half-parses — the rename is atomic, so readers see either the
    // old file or the complete new one. Compact JSON: the cache is
    // machine-consumed; pretty-printing cost bytes and time on every build.
    const path = cachePath(opts);
    const tmp = `${path}.tmp-${process.pid}`;
    await writeFile(tmp, JSON.stringify(record));
    await rename(tmp, path);
  } catch (error) {
    ctx.diagnostics.warn({
      code: DiagnosticCodes.BuildCacheInvalid,
      message: `Failed to write build cache: ${errorMessage(error)}`,
    });
  }
};
