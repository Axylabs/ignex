# Maintaining ignex — issue → origin → test

The human face of the telemetry taxonomy. When a symptom shows up in logs,
telemetry, or a response, this table points at the module that produced it,
the test that pins it, and the documented why (see `docs/decisions/`).

**Rule:** every new `reportDegradation` reason, native error code, or new
telemetry `call-failed` surface adds a row here (and a decision entry where a
design choice is involved). Keep rows terse; the linked module is the source
of truth.

## Seed table

| Symptom (log/telemetry/response) | Origin | Pinning test / fix |
| --- | --- | --- |
| Template renders `&lt;b&gt;` where raw HTML used to appear | Template auto-escape is ON by default (both engines, minijinja table) — use `\| safe` for trusted markup or `{ autoescape: false }` per renderer | `packages/native/test/template-autoescape.test.ts`; native↔fallback parity: `bun run verify:native:template` |
| 503 `x-ignex-reason: handler-timeout` | Opt-in per-handler wall-clock cap (`handlerTimeoutMs`), interpreted (`lifecycle/handler-timeout.ts`) and AOT (`__raceHandler`) | `packages/core/test/handler-timeout.test.ts` + `packages/compiler/test/handler-timeout-emission.test.ts` |
| CSRF 403 `origin validation failed` | Default same-origin Origin/Referer enforcement — allowlist extra origins via `origin: [...]`, disable with `origin: false` | `packages/core/test/csrf-origin.test.ts` |
| WS upgrade 403 `WebSocket origin validation failed` | Cross-origin upgrade guard (`packages/core/src/http/ws.ts`, `denyWSUpgrade` — same-origin presented Origin enforced, header-less allowed by default; `allowMissingOrigin: false` for strict) | `packages/core/test/ws-origin.test.ts` |
| `[ignex] security advisory: readiness failure DETAILS` | `healthProbe({ detailToken })` gates failing-check error bodies behind a bearer token (`packages/core/src/plugins/health.ts`) | `packages/core/test/health-detail-gate.test.ts` |
| 415 `UNSUPPORTED_MEDIA_TYPE` on a route | Route `consumes` allowlist — media-type confusion rejected before the handler (`packages/core/src/http/route.ts` `consumesAllowlistGuard`) | `packages/core/test/consumes-415.test.ts` |
| OIDC sign-in failure envelope (`OIDC_STATE_INVALID` / `OIDC_TOKEN_REJECTED` / `OIDC_TOKEN_INVALID`) | `packages/core/src/plugins/oidc.ts` (authorization-code + PKCE; ID-token verify seam = `verifyIdToken`) | `packages/core/test/oidc.test.ts` |
| JSON audit event lines / `[ignex] audit sink failed` | Security-audit spine (`packages/core/src/security/audit.ts` — `emitSecurityEvent` at every halt point, `securityAudit()` plugin installs the sink) | `packages/core/test/audit.test.ts` |
| `[ignex] security advisory:` at boot | Production boot advisories (`lifecycle/advisories.ts`) — fix the shape or set `IGNEX_SILENCE_ADVISORIES=1` | `packages/core/test/security-advisories.test.ts` |
| `[ignex] config: invalid number value for …` | Config coercion warnings (availability-first fallback retained) | `packages/core/test/config-coercion-warning.test.ts` |
| `call-failed → ingress.handle` / "native ingress returned 0" | `packages/native/src/ingress/factory.ts` fault path | `packages/native/test/ingress-binding.test.ts` (fail-closed subprocess) |
| 429 `rate_limited` body | `packages/native/src/ingress/terminal.ts` + `ingress/errors.ts` | rate-limit tests; `retry_after_ms` inline |
| `U32_MAX` "rate limiting disabled" | `packages/native/src/ingress/constants.ts` | `packages/native/test/ingress-stages.test.ts` parity tests |
| 304/412 conditional oddities | `packages/native/src/http/conditional.ts` ↔ `packages/core/src/http/conditional.ts` | `packages/native/test/native.test.ts` "conditional requests" suite |
| C-ABI garbage value in a header match | D-003 `(ptr,len)` gotcha | `scripts/verify-native-ffi.ts` + `packages/native/test/wire-hardening.test.ts` |
| `IGNEX_NATIVE=off` behavior mismatch | any native surface | `smoke:fallback`, `packages/native/test/selection.test.ts` |
| SIGILL v3 guard trip | `packages/native/src/loader/` (v3 CPU-detect in `paths.ts`) | `scripts/check-native-surface.ts` |
| Cache serving stale output | `packages/compiler/src/cache.ts` | `scripts/check-cache-versions.ts` + cache self-heal tests |
| Debugbar blank / missing panels | `packages/core/src/debug/*` | `check:debug-ui`, `gen:debug-ui --check` |
| 404/405/`OPTIONS` oddities on an interpreted route | `packages/core/src/http/router.ts` | `packages/core/test/router.test.ts` + `router-utils.test.ts` |
| Session cookie missing / `HttpOnly` off / visits not persisting | `packages/core/src/security/session.ts` | `packages/core/test/session-fusion.test.ts` + `session-store.test.ts` (fail-closed + expiry) |
| JWT/cookie port mismatch (interpreted vs AOT) | `packages/core/src/security/` ↔ `packages/native/src/crypto/` | `packages/core/test/cookie-port.test.ts`, `packages/core/test/auth-module.test.ts`, `packages/native/test/` crypto suites |
| Generated server artifact wrong / stale / won't boot | `packages/compiler/src/phases/*` + `emitter.ts` | `bun run smoke` (+ `smoke:fallback`), `packages/compiler/test/cache.test.ts` (cache-version self-heal) |
| A prod-built server serves Bun's dev error page (leaks stack frames/source) when launched without `NODE_ENV=production`, or an error escaping the request wrapper hits Bun's own page | `packages/compiler/src/phases/codegen/server.ts` (emits `__serveOptions.development = false` for production builds and wires `__serveOptions.error`), shape set in `phases/codegen/imports.ts` | `packages/compiler/test/production-development.test.ts`, `packages/compiler/test/serve-error-handler.test.ts` |
| Startup fails with a raw stack instead of an actionable report / `EADDRINUSE` is unreadable | `packages/compiler/src/phases/codegen/server.ts` (embeds the `try { Bun.serve } catch` → `reportFault` + `exit(1)`), classifier in `packages/core/src/platform/fault.ts` | `packages/compiler/test/serve-error-handler.test.ts`, `packages/app/test/ops-journeys.test.ts` |
| A rolling deploy drops in-flight requests, or a second SIGTERM is ignored while draining | `packages/compiler/src/phases/codegen/server.ts` (delegates to `installGracefulShutdown` and AWAITS `__server.stop()`), `packages/core/src/platform/graceful-shutdown.ts`, `packages/core/src/lifecycle/app-factory.ts` (`app.stop()` awaits the drain) | `packages/app/test/ops-journeys.test.ts`, `packages/compiler/test/compile.test.ts`, `packages/core/test/graceful-shutdown.test.ts` |
| An unhandled rejection / uncaught exception prints an unreadable raw dump (or is silently swallowed) | `packages/core/src/platform/process-guards.ts` (funnels through `reportFault`), `packages/compiler/src/phases/codegen/helpers.ts` (`__handleError` error-stage hook) | `packages/core/test/process-guards.test.ts`, `packages/compiler/test/serve-error-handler.test.ts` |
| SDK client emits wrong types / dead surface | `packages/compiler/src/sdk/*` | `packages/compiler/test/sdk.test.ts` + `sdk-realtime.test.ts` |
| Scaffolded project broken (create/templates) | `packages/cli/src/commands/create.ts`, `templates/*` | `packages/cli/test/create.test.ts` + template suites; `bun run smoke` |
| `ctx.redirect` refuses a URL / attacker-controlled `Location` | `packages/core/src/http/redirect-guard.ts` | `packages/core/test/redirect-guard.test.ts`, `packages/core/test/redirect-port.test.ts` |
| `Host` header rejected behind a proxy | `packages/core/src/http/trusted-host.ts` | `packages/core/test/trusted-host.test.ts` |
| 400 `framing-conflict` / 431 `header-too-large` | `packages/core/src/http/framing-guard.ts`, `packages/core/src/http/header-cap.ts` | `packages/core/test/framing-guard.test.ts`, `packages/core/test/header-cap.test.ts` |
| One job claimed twice on a fresh-read store / a lost session write | `packages/core/src/platform/jobs-store.ts`, `packages/core/src/security/session.ts` | `packages/core/test/enterprise-scalability.test.ts`, `packages/core/test/enterprise-integrity.test.ts`, `packages/core/test/enterprise-hardening.test.ts` |
| Partial `dist/` left behind after a failed build | `packages/compiler/src/phases/artifacts`, `packages/compiler/src/phases/linker.ts` | `packages/compiler/test/enterprise-isolation.test.ts` |
| The debugbar dashboard / `TraceStore` still ships in a production artifact, or a prod build keeps its per-request hooks | `packages/compiler/src/phases/analysis/dev-only-plugins.ts` (`analyzeDevOnlyPlugins` decides, `debugbarStubRewrite` strips the import so the bundler tree-shakes the debug graph) | `packages/compiler/test/dev-only-plugins.test.ts` |
| Plugin boot failure dumping a raw driver object (BSON getters, hundreds of lines) | `packages/core/src/platform/boot-failure.ts` → `fault.ts` / `fault-report.ts` (shared by the generated bootstrap `packages/compiler/src/phases/codegen/header.ts` and the interpreted `lifecycle/plugin/registry.ts`) | `packages/core/test/boot-failure.test.ts`, `packages/compiler/test/hardening.test.ts` |
| A 500 whose origin/kind is unclear, or an unclassified driver error | `packages/core/src/platform/fault.ts` (classifier; `fault-throw.ts` reads the throw, `fault-hints.ts` words it) + `fault-vocabulary.ts` (origins/kinds/codes) | `packages/core/test/fault.test.ts` |

When a bug report says "it returns a weird 429", start at the Origin column
(`ingress/terminal.ts`), read D-005/D-008 for the why, and run the pinned
tests before touching code.

## Fault pipeline — tracing a failure

The error system is deliberately split into small modules under
`packages/core/src/platform/`. This is the map from "what is this file for" to
its path; the flow itself is diagrammed in `docs/errors.md` ("How a throw
becomes a response").

| Stage | Module | Owns |
| --- | --- | --- |
| boundary | `packages/core/src/platform/errors.ts` | `errorToResponse` — the one place a throw becomes a response, and the one place a failure is reported |
| envelope | `packages/core/src/platform/error-envelope.ts` | what may leave the process: security headers, memoized bodies, canonical reason phrases |
| taxonomy root | `packages/core/src/platform/app-error.ts` | `AppError` — `origin` / `kind` / `code` on every typed error |
| 4xx family | `packages/core/src/platform/http-errors.ts` | `HTTPError` + the `RequestError` subtree (status, `toResponse` / `toJSON`) |
| 5xx family | `packages/core/src/platform/operational-errors.ts` | `DBError` / `UpstreamError` / `ConfigError` / `DependencyError` |
| classifier | `packages/core/src/platform/fault.ts` | `toFault` — structure any throw into a `Fault` |
| introspection | `packages/core/src/platform/fault-throw.ts` | reading `cause` chains, `code` / `codeName` and stack frames out of any throw |
| vocabulary | `packages/core/src/platform/fault-vocabulary.ts` | `origin` / `kind` / `code` types + pure mapping helpers (the leaf) |
| wording | `packages/core/src/platform/fault-hints.ts` | the one-line summary and the "what to fix" hints |
| reporter | `packages/core/src/platform/fault-report.ts` | render one actionable block, print exactly once per failure |
| redaction | `packages/core/src/platform/redact.ts` | credential masking + line clipping for every report and log line |
| boot | `packages/core/src/platform/boot-failure.ts` | startup composition (`reportPluginBootFailure`), shared by the generated bootstrap and the interpreted registry |

The pinning suite is `packages/core/test/fault.test.ts`; exposure defaults are
covered by the fail-closed assertions there.