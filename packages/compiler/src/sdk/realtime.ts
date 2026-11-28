/**
 * @fileoverview Realtime SDK platform — nova FlatBuffer wire stack + typed
 * WebSocket client + typed RPC-over-WS client.
 *
 * Derived from two build artifacts (loaded by `loadSdkInputs` into
 * `ctx.realtime`):
 *
 * - `<outDir>/realtime.json` — written by `ignex build` from the app's
 *   `src/realtime.ts` `{ subjectPrefix, schemas?, events, controlEvents?,
 *   clientToServer?, serverToClient? }` (the optional lists classify which
 *   events a client may send vs the server may send).
 * - `<outDir>/rpc-manifest.json` — written by the runtime RPC kit
 *   (`{ methods: { "<method.name>": <args schema> } }`).
 *
 * Emitted package:
 *
 * - `realtime/` — the generated nova wire stack (FlatBuffers schema, flatc TS
 *   decoders, registry, encoders, `makeBindings`) produced lazily via
 *   `@ignex/nova/generate`'s `generateBindings` (needs `flatc` on PATH).
 * - `realtime/schema.ts` — the input TypeBox registries as runtime consts.
 * - `realtime/payloads.gen.ts` — precise payload types per event/method.
 * - `realtime/client.gen.ts` — typed client facade over `@ignex/nova/client`.
 * - `realtime/server.ts` — typed SERVER-side facade (`emit`/`on`/`emitToUser`
 *   over the bound hub) so app code never casts custom event names.
 * - `realtime/rpc.gen.ts` — typed RPC-over-WS calls (`callRpc`, `RpcError`).
 *
 * The root barrel (`realtime/index.ts`) is intentionally BROWSER-safe: it does
 * NOT re-export `realtime/server.ts`. That facade imports `@ignex/nova/events`,
 * whose cluster/Redis loader pulls in `node:module`'s `createRequire` — code
 * that crashes any browser bundle ("createRequire is not a function"). Server
 * code must import the facade from the `<pkg>/server` subpath instead.
 *
 * The platform is otherwise pure: it returns {@link SdkFile}s from the shared
 * {@link SdkGenerateContext} and never touches the filesystem.
 */

import { loadNovaGenerate } from "./nova-generate";
import {
  emitClientGen,
  emitIndexTs,
  emitPayloadsGen,
  emitRpcGen,
  emitSchemaTs,
} from "./realtime-client-emitters";
import { emitPackageJson, emitReadme, emitServerFacade } from "./realtime-server-emitters";
import type { SdkFile, SdkGenerateContext, SdkPlatform, SdkRealtimeInput } from "./types";

/** Guard: realtime declarations must exist and declare at least one event. */
const requireRealtimeInput = (ctx: SdkGenerateContext): SdkRealtimeInput => {
  const input = ctx.realtime;
  if (
    input === undefined ||
    (Object.keys(input.events).length === 0 &&
      Object.keys(input.controlEvents ?? {}).length === 0 &&
      Object.keys(input.rpcMethods ?? {}).length === 0)
  ) {
    throw new Error(
      `No realtime declarations for the ${ctx.serviceName} SDK — run \`ignex build\` with a ` +
        `\`src/realtime.ts\` exporting \`realtime\` ({ subjectPrefix, events, ... }); expected at ` +
        `${ctx.options.outDir}/realtime.json.`,
    );
  }
  return input;
};

/** Map a generated relative path onto its location inside the emitted package. */
const packagePathOf = (rel: string): string => {
  // The generated entry module ships as `wire.ts`; the package barrel
  // (`realtime/index.ts`) is framework-owned (emitted below).
  const renamed = rel === "index.ts" ? "wire.ts" : rel;
  return `realtime/${renamed}`;
};

/** Deterministic file ordering for the emitted package. */
const byPath = (a: SdkFile, b: SdkFile): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * Assemble the realtime package files: the generated nova stack plus the
 * framework-owned schema/payloads/client/rpc/barrel modules.
 */
const emitRealtimeFiles = async (ctx: SdkGenerateContext): Promise<readonly SdkFile[]> => {
  const input = requireRealtimeInput(ctx);

  const nova = await loadNovaGenerate();
  const generated = nova.generateBindings(
    {
      ...(input.schemas !== undefined ? { schemas: input.schemas } : {}),
      events: input.events,
      ...(input.controlEvents !== undefined ? { controlEvents: input.controlEvents } : {}),
    },
    { rust: false, ffiMode: "optional", subjectPrefix: input.subjectPrefix, force: true },
  );

  const files: SdkFile[] = [];
  for (const [rel, content] of Object.entries(generated.files)) {
    if (rel.startsWith("rust/") || rel === "README.md") continue;
    files.push({ path: packagePathOf(rel), content });
  }
  files.push(
    { path: "package.json", content: emitPackageJson(ctx) },
    { path: "README.md", content: emitReadme(ctx) },
    { path: "realtime/schema.ts", content: emitSchemaTs(input) },
    { path: "realtime/payloads.gen.ts", content: emitPayloadsGen(input) },
    { path: "realtime/client.gen.ts", content: emitClientGen() },
    { path: "realtime/server.ts", content: emitServerFacade() },
    { path: "realtime/rpc.gen.ts", content: emitRpcGen() },
    { path: "realtime/index.ts", content: emitIndexTs() },
  );
  return [...files].sort(byPath);
};

/**
 * The realtime SDK platform: emits an installable npm package carrying the
 * nova FlatBuffer wire stack, a typed WebSocket client and typed RPC calls,
 * derived from the app's realtime build artifacts.
 */
export const realtimePlatform: SdkPlatform = {
  id: "realtime",
  label: "Realtime",
  description:
    "npm package: nova FlatBuffer wire stack + typed WebSocket client + typed RPC-over-WS (from realtime.json / rpc-manifest.json).",
  generate(ctx: SdkGenerateContext): Promise<readonly SdkFile[]> {
    return emitRealtimeFiles(ctx);
  },
};
