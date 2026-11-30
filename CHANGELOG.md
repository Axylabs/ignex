# Changelog

All notable changes to the ignex monorepo are documented here, grouped by
release. Follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions adhere to [SemVer](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Enterprise hardening round 3.** The identity/audit tier:
  - **OIDC sign-in** (`oidc()`): full authorization-code + PKCE (S256) flow —
    discovery (or pinned endpoints/static JWKS), state cookie (signed,
    short-TTL, spent on use), token exchange, ID-token verification via
    WebCrypto (RS256/PS256/ES256, iss/aud/exp/nonce), claims→user mapping,
    and an `onSuccess` hook for the session-rotate fixation defense. The
    verifier is exported (`verifyIdToken`) so other channels reuse the
    pinning-tested path. Hermetically testable via `fetchImpl` injection.
  - **Security-audit event spine**: one sync, redacted, throw-contained
    dispatch (`emitSecurityEvent`) wired into every halt point — auth 401,
    RBAC denial (with subject), CSRF origin/token rejects, session tamper,
    rate-limit trips, cross-origin WS denials. `securityAudit()` installs a
    console-JSON or custom sink for SIEM shippers; no sink = zero cost.
  - **Webhook signatures** (`signWebhook`/`verifyWebhook`): Stripe-style
    `t=,v1=` envelopes, constant-time compare, provider rotation support,
    bounded replay window.
  - **Encryption-at-rest** (`createSealer`): AEAD-sealed text values with
    context domain separation and a key-rotation ring, over the same
    secret-strength gate as every other credential factory.
  - **Session policy bounds**: `idleSeconds` (max inactivity on the signed
    envelope's write time), `absoluteSeconds` (hard lifetime ceiling rolling
    cannot extend), and `bumpVersion()` (logout-everywhere; legacy
    version-less envelopes are accepted until natural expiry — upgrades never
    mass-logout).
  - **Wire-level security guardrails**: cross-origin WebSocket upgrades are
    rejected 403 before the handshake (presented-Origin same-origin check;
    header-less allowed by default since Bun/native clients omit it —
    `allowMissingOrigin: false` for strict deployments); route `consumes`
    allowlists reject confused media types with 415 before the handler;
    `healthProbe({ detailToken })` gates failing-check error details behind
    a bearer token (production advisory recommends it); the rate limiter keys
    AUTHENTICATED requests by subject (`key: "auto"` default — one quota per
    identity across devices; `key: "ip"` restores the historic behavior).
  - **CI/supply-chain**: nightly registry-addon parity lane (exercises the
    npm-installed castrum binaries, non-blocking), advisory-expiry gate in
    `check:consistency` (`ignoreUntil`/`effectiveUntil` windows that passed
    now fail the gate), a fast-check fuzz lane for the pure parsers (cookie,
    redirect classifier, SSE sanitizer, header sanitizer) wired into
    `verify:full`, and an operator-facing production-hardening guide on the
    docs site.

### Changed

- **Maintainability + type-safety pass: fewer escape hatches, smaller modules,
  four more strict compiler flags.** The root tsconfig now sets
  `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noImplicitReturns` and
  `verbatimModuleSyntax` (the codebase already passed all four; the forced
  fixes are 16 `override` modifiers on the error-taxonomy statics and one
  explicit fall-through return in the plugin onError composition). ~100 of the
  126 `as any`/`as unknown as`/`: any` escapes in shipped source were removed:
  dead casts deleted outright, dynamic-import and FFI surfaces given named
  boundary types (`LoadedRouteModule`, `ZodToJsonSchemaModule`, `ValibotModule`,
  `FastJson`, `StandaloneCodegen`, `CompressionStreamCtor`, `NovaEventsHub`),
  the MCP tool registrar is generic over each callback's args (21 casts → 1
  documented boundary; seven of them silently borrowed ANOTHER tool's
  parameter type), and `bench-batch`/`verify-drizzle` lost their index-
  signature erasures so typo'd addon members and malformed generated exports
  are compile-time/guard errors. On the size side, the five largest
  over-cap modules split along their seams — `debug/kt.ts` (626→303 + three
  scan modules), `debug/persist.ts` (659→362 + read/open modules),
  `sdk/realtime.ts` (760→131 + two emitter modules), `sdk/typescript.ts`
  (636→248 + client/package modules) and `cli ops.ts` (746→131 + generators/
  resolvers) — six `knownOver` allowlist entries dropped, public surfaces
  unchanged.

- **RBAC permission matching fails closed on empty strings.**
  `permissionMatches("", "")` used to return true (an empty requirement equals
  an empty grant through the exact-match fallback), so a hostile credential
  carrying an empty-string permission claim satisfied a `can("")` guard. Empty
  requirements/grants now never match, trailing/leading/inner stars are exact
  strings (no prefix widening), and the negative directions are pinned in
  `rbac.test.ts`.

- **Test-suite consolidation pass: duplicates removed, adversarial coverage
  added.** ~30 duplicated tests were collapsed into their owning domain files
  (lifecycle halt/replace semantics, malformed-JSON/413 body bounds, cookie
  DoS caps, the secret-strength gate matrix — now all in
  `secret-gates.test.ts`, error envelopes, TypeBox interop, nativePreflight
  fail-closed, app-level session/proxy/upload journeys), tautologies replaced
  with structural assertions (the knowledge-markdown snapshot became section +
  table pins, the debugbar icon "non-empty union" guard stays because the
  other icon tests pass vacuously without it), and the wall-clock rate-limiter
  timing test was dropped. New coverage where it matters: forged-header JWT
  attacks (alg=none, cross-family HS↔EdDSA confusion, non-string/omitted
  alg, broken structure), hostile vary-header cache-key collisions, encoded
  path traversal through the routed static path (with a positive control so
  the guard cannot pass vacuously), request `Content-Encoding` smuggling
  bounds, template autoescape opt-out semantics, and a wire-level
  `security-wire.test.ts` against the compiled matrix server: security
  headers on 404/500, `x-request-id` echo/uniqueness/replacement over the
  socket, session-tamper rejection, oversize multipart 413, and SSE
  never-compressed. The matrix fixture now wires `requestId()` like the
  scaffold does. A snapshot file (`knowledge-markdown`) is deleted; no
  pinning-test paths moved, so `docs/ai/maintaining.md` rows stay valid (one
  stale pointer — the 304/412 conditional suite — was corrected to
  `native.test.ts`).

- **Developer experience pass: the dev loop stops fighting itself.**
  `ignex dev` no longer restarts the server on changes that cannot affect the
  build: SQLite write-ahead sidecars (`data/auth.db-wal` and friends — the
  auth/jobs stores touch them continuously, which under ordinary session
  traffic restarted the server **29 times in 15 seconds**, forever) are
  ignored, and an incremental-cache hit now means "keep the running server"
  instead of "bounce it anyway". `.env` edits restart the child WITHOUT a
  rebuild (env never affects build output) with a short post-spawn grace so
  the auth module's own key bootstrap doesn't self-trigger, and a crash whose
  cause is a held port prints ONE message and waits instead of five full
  boot-failure panels. Measured after: **0 restarts** under the same traffic
  that previously produced 29; rebuild→respawn ≈ 0.3 s.
- **Compiler output is quiet by default.** A dev build scrolled dozens of
  `ℹ️` object dumps, per-route artifact lines and `⏱️` phase timings — the
  default is now the CLI's own three progress lines; `--verbose` restores the
  full trace and `warn`/`error` diagnostics always print. The linker also
  stopped warning about absent optional peers whose absence is normal (the
  `@ignex/nova` family — core imports them lazily and only when the feature
  runs), so a scaffold without realtime no longer boots with a red
  `IGN_LINK_FAILED`; genuinely missing dependencies (castrum, ioredis,
  nodemailer, …) keep their warning. Cache versions bumped
  (`COMPILER_CACHE_VERSION` 0.9.34, `MODULES_CACHE_VERSION` 17).
- **Error envelopes carry `x-request-id`.** The terminal fault report already
  printed a request id, but the wire response didn't — a client-side 500 had
  no way to find its server-side report. Error responses now stamp the id
  (framework-generated or request-id-plugin-assigned); when the request
  context carries none (the specialized AOT contexts omit it unless the route
  uses it), a correlation id is synthesized so the header and the fault
  report always agree. Context-less calls keep the zero-alloc pre-baked 500.
- **First-day scaffolding flow.** `ignex create` next steps now lead with
  `bun run dev` and move `setup.sh` (machine provisioning: git/docker/caddy)
  to "later, before deploying" — it used to be step two, before the app had
  ever run. The scaffold README matches, documents the harmless
  `Blocked 1 postinstall` on `@ignex/castrum` (prebuilt binaries; optional
  `bun pm trust`), and `ignex doctor` detects + explains that state.
- **Env advisories print once.** `ignex dev` reported unset-optional env vars
  in the CLI, then the spawned server repeated the same advisory (and a
  rebuild repeated it again) — every fresh scaffold booted with the same
  warning 2–3×. The dev CLI's report is canonical now; the spawned server
  and the CLI's own env-module imports stay quiet behind `IGNEX_ENV_QUIET`.
  Standalone boots report exactly as before.

- **Hardening round two: the secret-strength gate now covers every credential
  factory.** The session manager has rejected short and known-dev-default
  secrets outside explicit local development since the first hardening pass;
  the JWT (HS256 + Ed25519 private key), signed-cookie, CSRF (both the
  low-level `createCsrf` and the `createCsrfGuard` hook) and AEAD factories
  kept accepting anything non-empty — so `JWT_SECRET=secret` silently booted a
  forgeable-claims production service. All of them now apply the same gate
  (16 chars/bytes floor, known dev defaults refused, `NODE_ENV` unset counts
  as strict) with the same `IGNEX_ALLOW_WEAK_SECRET=1` escape hatch.
  **Migration:** generate real secrets (`openssl rand -hex 32`).
- **RBAC zero-argument guards fail CLOSED.** `hasRole()` / `can()` /
  `canAll()` with an empty requirement list (an unspread config array, an
  empty database result) used to degrade to bare authentication — every
  authenticated user passed. "Any of an empty set" is unsatisfiable, so they
  now 403 authenticated users and 401 anonymous ones. Use
  `requireAuthenticated` for the explicit auth-only guard.
- **Session cookies turn `Secure` in the unwired staging shape.** The default
  applied `Secure` for `NODE_ENV=production` or https requests; a staging
  deploy (`bun dist/__server.js`, no environment wiring) behind a
  TLS-terminating proxy now also gets `Secure`. An explicit
  `cookieOptions.secure` still wins.
- **The debug dashboard requires a token by default.** An UNSET `token`
  auto-generates an ephemeral one and the boot line prints the one-shot
  `?token=` handshake URL (constant-time validate → HttpOnly cookie →
  redirect). Previously the observatory — request traces, bodies, metrics,
  replay, realtime event injection — served open whenever debug mode was on.
  `token: ""` deliberately restores the open gate (loopback-only setups);
  scripted/MCP access uses the `x-debugbar-token` header (the MCP debugger
  stopped leaking the token into URLs).
- **The observatory persists REDACTED credentials.** `authorization`/`cookie`
  and friends were stored verbatim into `observatory.db` (7-day retention,
  world-readable file, served back unredacted by `/api/history/:id`) and the
  KT knowledge surface copied `DATABASE_URL` values — credentials and session
  tokens — straight to the dashboard and every MCP debugging session. Headers
  are now redacted at the SQLite boundary (the live in-memory ring keeps raw
  values so replay stays faithful), the history detail handler redacts like
  the live one, KT env values go through the credentials mask, the NATS URL
  is masked in stats and the boot log, the database files tighten to
  0600/0700, stored log messages collapse to single control-char-free lines
  (log-injection guard), and the metrics route table evicts the
  least-recently-seen series at its cap instead of refusing new ones (a
  unique-404 flood can no longer blind the dashboard until restart).
- **Deploy-artifact inputs are validated, fail-fast.** The systemd/compose/CI
  generators interpolated repo-controlled values (`package.json` name,
  `--domain`, `--user`, `--health-path`, `--deploy-host`, `--deploy-dir`)
  unquoted into files operators run as root (`sudo ./deploy/install.sh`) or
  commit to CI with repository secrets in scope — a crafted cloned repo could
  inject shell or YAML. Every value now passes the same validators the
  Caddyfile path already had; scoped npm names sanitize into valid unit names
  (`@acme/api` → `acme_api`), ports must be integers 1-65535, and path/
  host/user charsets exclude shell and YAML metacharacters.
- **Secret env files are written mode 0600.** The CLI's own go-live checklist
  said "mode 600" while `.env` fills, `.env.docker` (fresh Mongo credentials +
  `SESSION_SECRET`) and the `.env.example`→`.env` copy all landed 0644. The
  generated `.gitignore` (and this repo's) now also excludes `.env.docker` and
  `deploy/env.production`.
- **SSE frames are injection-safe.** CR/LF in `event`/`id` used to fabricate
  additional SSE fields (`event: "x\ndata: fake"`), bare-CR data escaped the
  line split, and a non-numeric `retry` emitted a malformed field. Field
  values strip CR/LF (the Content-Disposition treatment), `data` splits on
  CR-LF/CR/LF per the WHATWG grammar, and out-of-range `retry` values are
  dropped.
- **Reply-path and transport hygiene.** `ctx.set.redirect` now goes through
  the same open-redirect guard as `ctx.redirect()` (`javascript:` and
  protocol-relative targets throw → 400 instead of emitting raw); response
  init headers (`ctx.json(data, { headers })`) strip control characters
  instead of 500ing; cookie `domain`/`path` attributes reject `;`-smuggling;
  the native preflight refuses the wildcard-origin + credentials combination
  the JS `cors()` plugin already refuses; the lean native responder's pair
  records are null-prototype (parser-contract parity — a plain object also
  silently dropped `__proto__` keys); chunked uploads are bounded at the
  route's `maxBytes` instead of the lazy body's 2 MiB form default; `readRequestCookie`
  is byte-identical with the parser on bare tokens (a stray `foo` token no
  longer masquerades as a session id).
- **Platform hardening.** Durable-job payloads cap at 1 MB (the store rewrites
  the whole map per mutation — unbounded HTTP-derived payloads were a write
  amplification DoS), retry backoff caps at one hour (attempt 60 previously
  computed a ~5.7e19 ms delay and the job silently never ran again), stored
  `lastError` is clipped and credential-masked, `writeEnvKeys` rejects
  newline-bearing values (dotenv line injection), `.env.example` renders a
  blank value for secret vars with defaults, the redactor now also masks the
  JSON shapes (`"password": "…"`) driver errors embed, and HTTP-cache `Vary`
  key values are percent-encoded (a hostile `a: x|b=y` header could collide
  with a victim's distinct header tuple). The reference app no longer accepts
  client-supplied `roles` on `POST /auth/register` (self-promotion to admin)
  and skips the fixed `admin`/`secret` seed in production.

### Performance

- **The security pre-hook chain stays synchronous.** The auth-flow, scheme
  (basic/bearer/JWT) and RBAC guards, and the CSRF guard allocated a Promise
  and burned 2–3 microtask ticks per request even though their steady-state
  work is fully synchronous — one `async` hook anywhere pushed the entire
  fused/interpreted pre-chain off the hook engine's sync fast path. All four
  now branch on `instanceof Promise` (the session middleware's pattern) and
  return synchronously when the verify is synchronous. The CSRF guard
  additionally reuses the context's cached URL (no `new URL` per unsafe
  request), parses allowlist origins at factory time, and memoizes
  session-derived verify keys per sid in a bounded map; the session manager
  hoists its `Secure` cookie-options variant to construction (no spread per
  rolling request); JWT/cookie/CSRF/session verifies run over the
  already-normalized keyring without re-validating and copying it per call;
  the i18n middleware memoizes `Accept-Language` → locale in a bounded map;
  the rate limiter writes its headers in place instead of copying the header
  block and re-wrapping the Response per response; and the single-cookie
  request read scans by index instead of splitting the whole header.

### Fixed

- **Nova WebSocket upgrades were silently rejected under standard auth
  hooks.** `novaAuthFromHook` — the adapter that bridges `jwtAuth`/`bearerAuth`
  (any `HookFn`) into nova's `authenticate` — synthesized its ignex context as
  a plain `{ req, state: {} }` object: scheme-auth hooks threw inside
  `parseAuthorizationHeader` (no `headers` view), `setUser`'s Map-backed
  `setState` was unreachable, and the user read-back used a plain `user`
  property instead of `state.get(USER_KEY)` — so every WS upgrade failed
  regardless of valid credentials. The bridge now provides headers/url/method/
  path/request-id views plus a real Map-backed state, treats both `HookResult`
  shapes (`{ok:false,response}` halts and bare `Response`s) as rejection, and
  is pinned by a test that runs the actual `bearerAuth` hook through it.
- **`verify:nova` passes against the workspace again.** The real-`@ignex/nova`
  end-to-end check (required by the pre-release `bun run verify:all`) had been
  red since that bridge repair: its hand-written hook still wrote
  `ctx.state = { user }`, a shape the Map-backed bridge never reads, so every
  upgrade was refused 401. The hook now uses the standard contract (`setUser` +
  `continueHook`) and the check gained a fail-closed assertion — a real
  anonymous WebSocket handshake must never reach `open`. No CI job runs this
  gate (only the pre-release checklist does), which is how it stayed red
  unnoticed.
- **The docs-site link gate no longer fails on a transient 5xx.**
  `check:links` fired every external URL as one anonymous HEAD/GET burst with
  no retry, so a single GitHub 503 from a shared runner IP failed the
  "Docs site" workflow and blocked the Pages deploy (twice in a row on the
  same link). Transient answers — 5xx, 429, 408 and transport errors — are
  now retried with backoff; a definitive 4xx still fails on the first answer.

- **CI: generated servers boot again where castrum is not resolvable.**
  `@ignex/native`'s packed-decode read helpers (`ffiBuf`/`ffiString`/`ffiU32`/
  `ffiU64`) are owned by castrum's `/native` module, but the re-export was a
  STATIC import — after the AOT linker externalizes `@ignex/castrum*`, every
  generated server bundle carried a fatal top-level edge to a package the
  app's dist directory cannot resolve (castrum installs under
  `packages/native/node_modules`; a workspace-root `bun link` masked this
  locally). The helpers now resolve castrum lazily — direct require first,
  then the core → native package ladder — and fall back to byte-identical
  local implementations (bun:ffi fast reads under Bun, DataView/TextDecoder
  elsewhere) when it is unreachable. The quality lane's app suites, the
  fallback lane and the nightly server bench all boot again. The native
  vitest lane additionally runs under the Bun runtime (`bunx --bun vitest
  run`) so `IGNEX_FFI_MODE=ffi` means something there: under Node workers
  castrum rightly refuses the bun:ffi transport, which failed 57 tests.

### Changed

- **Supply-chain: clear the six advisories published since the 0.2.7 refresh.**
  hono moves 4.13.12 → 4.13.19 in-range (five medium advisories fixed in
  4.13.16; hono is transitive via the MCP SDK). The picomatch ReDoS
  (GHSA-fc5q-39xc-vjpf, high, no patched release yet) becomes a DATED,
  reasoned exception on both audit gates — `bun audit --ignore` and a new
  root `osv-scanner.toml` `IgnoredVulns` (expiry 2026-12-31), so the gate
  re-fails and forces a revisit when upstream ships the fix. picomatch is
  dev-only in this tree (knip / vitest / vite / @parcel/watcher) and never
  parses untrusted globs.
- **Toolchain: Bun 1.4.5 everywhere.** PR CI, the nightly sweep and the
  docs-site build pin `BUN_VERSION: 1.4.5` (was 1.4.2), `@types/bun` moves
  `^1.4.4` → `^1.4.5` so the type surface matches the runtime, and the
  `ignex ops docker` Dockerfile template builds on `oven/bun:1.4.5-slim`
  (was 1.4.2), so generated production images compile on the runtime CI
  verifies.
- **The osv-scanner config uses `effectiveUntil`.** Dependabot's actions bump
  moved `osv-scanner-action` to v2.7.1, which deprecates the `ignoreUntil`
  spelling of the `IgnoredVulns` expiry key (a warning today): flipped now
  rather than when it turns into an error.

## [0.2.7] — 2026-11-12

### Added

- **Transport-neutral Nova messaging.** The generated FlatBuffer contract now
  supports bounded binary service-to-service request/response and typed SSE in
  addition to WebSockets and NATS. Portable `@ignex/nova/messaging` APIs plug
  directly into Ignex Request/Response routes; `/messaging/server` adds the
  optional Rust-native codec. The realtime guide documents all four carriers.

- **Full Nova realtime bridge configuration.** `novaPlugin` now forwards origin
  and token guards, rate limits, topic/group authorization, durable replay and
  resume, int64 checks, RPC concurrency bounds, and custom HTTP handlers; the
  events layer can be disabled explicitly. The real-package smoke test also
  covers immediate topic/group membership and hardened option forwarding.

- **Application overview and actionable debug insights.** The debugbar now opens
  on a standard application control panel with retained-window health, active
  requests, route tail latency, recent failures, instrumentation coverage and
  direct controls. A pure insight engine prioritizes request failures, 4xx
  spikes, slow requests/routes, N+1 and slow queries, error logs, runtime trends
  and persistence failures with evidence, fixes and drill-down links. The same
  findings feed `/api/overview` and the AI/MCP summary.

- **Documentation site (VitePress) deployed to GitHub Pages.** A learner-first
  docs site at `site/` — landing page, guided tutorial path (introduction →
  getting started → routing/validation/errors/plugins → features → SDK →
  deployment → performance), an examples gallery with six copy-paste
  walkthroughs, and three interactive client-side demos (route-filename
  playground, the reference app's real generated OpenAPI explorer, and a
  typed-client playground). Ember brand on the default VitePress theme with
  dark mode, local search, and dead-link-checked builds (`bun run
  docs:build`). Deployed to https://axylabs.github.io/ignex/ by
  `.github/workflows/docs.yml` (build on PRs touching `site/**`, deploy on
  `main`). The site is self-contained with its own lockfile (vitepress +
  vue) and stays outside the governed `docs/` tree, which remains the
  contributor-facing system of record (D-016).

- **Size-aware adaptive primitives and DataLoader batching.** `jsonValid` and
  query parsing now learn native-vs-JS choices per payload-size bucket from
  sampled live timings, with bounded exploration, hysteresis, compatibility
  probes, and `IGNEX_ADAPTIVE=off` rollback. The reusable
  `createAdaptiveExecutor` exposes the same allocation-free steady-state choice
  path for other synchronous handlers. `createDataLoader` additionally supports
  opt-in `adaptive` batch limits driven by sampled batch latency, plus `stats`
  for pending work, cache hits, batch counts, and learned timing state.

- **Adaptive native route execution (`nativeRoutesAdaptive`).** A new compiler
  option that keeps the AOT native plan fixed but lets each validated route
  choose native-vs-JS per request, learning from sampled timings under the
  current system load: two request-size buckets per route track an EWMA of
  native-vs-JS prelude duration (`@ignex/native` `createRouteExecutionPolicy`),
  both modes are bootstrapped and the non-preferred one is re-probed on a
  bounded 1-in-64 sampling schedule, and the preference flips only outside a
  10% hysteresis band — so load changes retune the choice on the fly without
  oscillation, and the steady-state hot path stays allocation-free. The
  sampled span excludes body I/O (the clock starts after the bounded body
  read) and usage-only native preludes stay static. `nativeRoutes` behavior
  and defaults are unchanged.

- **Wire-level MongoDB spans through the ninox toolkit.** The reference app and
  the `ignex resource` db template now enable `monitorCommands` on the primary
  client and hand the toolkit core's `debugQuery`, so `db` spans come from
  ninox itself (logical `collection.op` spans plus, under `DEBUG`, driver
  command monitoring via `instrumentMongoClient(db.mongoClient)` with full
  wire commands, reply previews and driver-reported durations). The hand-rolled
  per-call proxy wrapper in `db.ts` is gone; the db plugin disposes the
  monitor on shutdown. `ignex/core/debug`'s `debugQuery` keeps its sync
  pass-through signature, which ninox's `DebugQuery` now mirrors exactly.

- **Docs site coverage: CLI reference, debugbar guide, FlatBuffers wire.** New
  `guide/cli` (every command, flags, and the full feature vocabulary), a full
  `guide/debugbar` page (views, waterfall + replay, Grafana endpoint, leak
  diagnostics, KT, the MCP tool table), and a realtime section on the nova
  FlatBuffer wire + codegen flow. The hero terminal animates on a
  time-derived ticker with a CSS caret (rAF deadlocks in hidden tabs).

### Changed

- **Native runtime ownership consolidated in castrum.** `@ignex/native` now
  consumes `@ignex/castrum/native` for addon discovery, NAPI loading, C-ABI
  binding, transport self-tests, routes, metrics, ingress, and compiled
  instances. The framework retains only its API adapters, measured selection,
  telemetry, and byte-compatible TypeScript fallbacks; the previous duplicate
  package resolver, `dlopen` maps, and self-test suite are removed.
- **Compiled servers retain native acceleration.** The linker keeps castrum's
  package loader external so addon discovery runs from the installed package,
  not the generated `dist/`. Native `runParts` now uses castrum's direct
  query/cookie/body C-ABI when available, removing per-request string-buffer and
  packed-frame allocations while preserving frame/NAPI fallbacks and NUL parity.
  Route tests now pin combined query/cookie/body chaining, exact result decoding,
  compile-once codegen, instance reuse, one normal-path crossing, and exact-size
  output retries.
- **Maintained JSON Patch fallback.** The custom RFC 6901/6902 pointer and
  mutation engine is replaced by `fast-json-patch`, reducing security-sensitive
  code while preserving synchronous behavior and improving the measured fallback
  workload by about 1.2×.

- **Dependency refresh across the workspace.** Every manifest floor moves to the
  latest known-good release, validated by the full gate matrix (typecheck, lint,
  all test lanes, native/fallback parity, smoke): toolchain — vitest 5.1 across
  every package, knip 6.45, oxlint 1.93, Biome 2.6.6 with the config schema
  migrated, oxc-parser 0.158, Tailwind 4.3.5, Babel 8.1; runtime — `typebox`
  1.4.6 and ajv 8.20 floors aligned across all published packages, pino 10.4,
  lru-cache 11.5, `@clack/prompts` 1.9 (the CLI prompt wrapper now carries
  clack's typed cancel symbol), MCP SDK 1.32.2; security-pin `overrides` — vite
  8.3.8, ip-address 10.7.6, `@hono/node-server` 2.1.7. knip reports no unused
  dependencies.

- **Sibling floors move to the latest releases.** `@ignex/castrum` `^0.11.0`
  (byte-input FFI siblings for MIME + server negotiation, exact JWT output
  sizing; CI's `CASTRUM_REF` build pin moves to the v0.11.0 tag commit),
  `@ignex/nova` `^0.2.1` (root dev + the optional peers in core/compiler), and
  `@ignex/ninox` `^0.2.0` (the reference app; wire-level Mongo command
  monitoring, safety-first runtime contracts, stronger schema/query behavior).
  ninox 0.2.0 is the first release through its npm OIDC trusted-publisher
  binding (`publish.yml` in Axylabs/ninox).

### Fixed

- **Request-format integrity and body hardening.** Query serialization now
  matches `URLSearchParams` in native and fallback modes, including malformed
  escapes, Unicode and reserved characters. Pair/form records keep hostile keys
  as inert own properties on null-prototype objects. Chunked multipart bodies
  are parsed through the configured raw-byte cap, and malformed JSON produced by
  text/binary cross-kind conversion now returns the standard 400 parse error.

- **Docs: the `overrides`-block statements match the tree again.**
  `architecture.md`, `compatibility.md` and `release-process.md` still claimed
  the root `package.json` has no `overrides` block (true when the sibling
  `file:` overrides were removed, false since the block was re-introduced for
  security-advisory pins). The passages now say the block is reserved for
  advisory-clearing transitive pins and sibling packages go through `bun link`.

- **Debugbar audit hardening.** Token authentication now covers interpreted
  dashboard pages/APIs and AOT stream-ticket minting, with the same gate in both
  serving modes and Secure cookies on HTTPS. Errors includes non-throwing 5xx
  responses, Metrics fetches on first mount, clear controls are POST-only, and
  static method mismatches return 405 instead of falling through to detail routes.

- **Runtime hardening.** Native route handles now destroy idempotently and reject
  use after destruction. DataLoader applies its oldest-eviction bound to cached
  errors as well as values, and the metrics bearer check uses constant-time
  comparison.
- **Request enforcement no longer fails open.** `nativePreflight` rejects with
  503 when configured native enforcement is unavailable or cannot produce a
  verdict; CORS preflight retains a TypeScript allow/deny fallback. AOT now
  preserves `handlerTimeoutMs`, supports `maxHeaderBytes` across optimized and
  fallback request paths, and clones reusable timeout/header error responses so
  repeated requests cannot consume the same body. The plain-Bun
  `verify:aot:guards` gate exercises the compiled server over real HTTP.

- **Docs site: navbar logo, demo-card overflow, and broken cross-page
  links.** The deployed navbar logo 404'd — VPImage applies the base prefix
  itself, so `themeConfig.logo.src` must stay un-prefixed
  (`/ignex/ignex/logo.svg` was requested). ClientPlayground's code card
  spilled past its grid at ≥720px (grid items default to `min-width: auto`).
  Seven raw-HTML anchors (example-gallery cards, landing CTA) lacked the
  `/ignex/` base and only worked locally; `og:image` pointed at a missing
  asset (a real og.png ships now). Link validation is now a gate:
  `site/scripts/check-links.mjs` (run as `check:links` in the docs
  workflow) walks every built href/src — base correctness, in-page anchors,
  assets, external reachability — and caught 4 anchor mismatches and a dead
  Bun docs URL before this deploy.

## [0.2.6] — 2026-11-09

### Added

- **PostgreSQL resource generation and persistent HTTP caching.** `ignex resource
  --db sql --sql-driver postgres` emits native PostgreSQL column types, identity
  keys, `node-postgres` wiring, versioned Drizzle migrations, and the same awaited
  CRUD handlers used by SQLite. `createPersistentHttpCacheStore` adapts generic
  stores such as Redis without corrupting binary response bodies; cache keys now
  include the URL origin. WebSockets also accept an optional route-wide
  `maxTotalInflightMessages` in addition to the per-connection cap.

- **Functional application use cases.** `defineUseCase` binds typed structural
  ports through a higher-order factory, separating reusable application
  dependencies from per-invocation input. The cookbook defines pure domain,
  application-scoped, and request-scoped lifetimes without ambient containers or
  request-bearing globals. A routed security E2E suite now covers concurrent
  request isolation and high-impact HTTP security regressions.

- **Consumer-extensible SDK and OpenAPI generation.** `ignex sdk` now reads
  typed `sdk` project config with CLI → env → config → default precedence,
  accepts application-owned `SdkPlatform` implementations per invocation, and
  supports pure async package/file hooks with path/collision validation. The
  shared OpenAPI generator accepts canonical metadata, server/security/tag,
  exclusion, and final-transform options through compiler `openApi` config and
  the interpreted plugin's `document` option, keeping runtime docs, compiled
  artifacts, and SDKs on one contract. Existing built-in TypeScript output
  remains zero-runtime-dependency.

- **Opt-in request correlation through `requestId()`.** The core plugin uses
  one validated id for `ctx.requestId`, legacy request state, logs, errors, and
  response headers; supports custom headers/generators, inbound trust and echo
  controls, and bounded visible-ASCII ids; and declares its AOT context usage
  so specialized routes do not fall back to full contexts.

- **`ignex ship` — the guided go-live flow** (aliases `golive`/`go-live`). One
  command from scaffold to deploy-ready: pick a style (Docker Compose /
  systemd + Caddy / CI), and it generates the missing `ops` artifacts without
  clobbering existing files, fills the project's declared secrets into `.env`
  (generated values — operator-set values are never overwritten), scaffolds
  the `/ready` probe, optionally builds (`--build`), and finishes with a
  go-live checklist where every non-passing row carries the exact fixing
  command. `ignex ship --check` is the read-only gating run (exit 1 while
  anything blocks); `--dry-run` previews the plan; non-TTY runs are
  flag-driven.

- **Go-live pre-flight (`ignex doctor --golive`).** The same checklist as
  `ship --check` — `.env` present, declared secrets filled, production build
  on disk, `/health` answering on loopback (`--no-probe` to skip), systemd
  units installed, Caddyfile placed — rendered read-only with per-item fix
  commands (`utils/golive.ts`, shared with ship).

- **App-secret generation story.** `utils/secrets.ts` (base64url + hex
  generators) backs all generated credentials; `ignex ops compose` now also
  generates `SESSION_SECRET` into `.env.docker` (like the infra passwords);
  `utils/env-fill.ts` patches env files line-wise using the project's
  `metadata.secret` env-schema contract (import with a conservative
  source-scan fallback); `deploy/env.production.example` carries the
  placeholder for `ignex ship` to fill.

- **`deploy/install.sh` (systemd host installer).** `ignex ops systemd`
  additionally emits an idempotent, `--dry-run`-aware sudo installer: system
  user (`useradd --system`), ownership, unit installation + enable,
  health-gated start when a build exists, and `--caddy` for validated
  Caddyfile placement with a timestamped backup. `Wants=`/`After=` infra
  ordering is now baked into the app unit with `--with-infra` (no manual
  edit). Every scaffold also ships `src/routes/ready.get.ts` (readiness
  probe, 503 contract).

- **Six production feature bundles.** `ignex add`/`ignex create --features`
  gain `metrics` (shared registry + `/metrics` + optional OTLP, wired as
  `metricsPlugin({ metrics, token })`), `ready` (readiness probe),
  `durableJobs` (`durable-jobs` — self-bootstrapping SQLite queue processed
  by `ignex queue:work`), `mailer` (log driver until SMTP vars are set),
  `realtime` (`nova` — typed WS pub/sub hub), and `rpc` (typed RPC kit;
  pulls `realtime` in automatically). Bundle env vars
  (`METRICS_TOKEN`, `SMTP_*`, `NOVA_PORT`) are one vocabulary for both
  commands: `create` emits them into the scaffolded env schema +
  `.env.example`; `add` wires them post-hoc idempotently.

### Changed

- **The native addon moved into the ignex npm scope.** `@ignex/native` now
  requires `@ignex/castrum ^0.9.12` (the addon's npm package was the unscoped
  `castrum` before 0.9.12). The loader resolves the scoped name first and keeps
  the legacy unscoped `castrum` as a fallback, so pre-rename installs and local
  `bun link` checkouts keep working; `IGNEX_NATIVE_PATH` and every runtime
  surface are unchanged. 0.9.12 ships the template auto-escape hardening,
  which the `verify:native:template` parity gate requires.

- **AOT artifacts are complete, deterministic application bundles.** Plugin routes
  register after ordered plugin initialization and before bind, with duplicate
  detection and lifecycle binding; OpenAPI JSON is embedded for standalone
  binaries; unresolved application dependencies fail instead of producing broken
  output. `nativeRoutes` is opt-in at every optimization level because the lean JS
  prelude won the end-to-end comparison. Generated TypeScript clients infer real
  body/query/path/response schemas, support query arrays and method-specific
  dispatch, and no longer contain a duplicate client implementation.
  `COMPILER_CACHE_VERSION` → 0.9.31 and `MODULES_CACHE_VERSION` → 15.

- **Shared-state and observability contracts are production-safe by default.**
  Stores expose optional atomic `update()` (SQLite immediate transactions; Redis
  optimistic transactions), job mutation uses it, schedulers no longer block on
  permanently failed runs, and worker schedulers disable inline execution. Redis
  rate limiting is one Lua operation and async store failures are awaited so
  fail-closed actually closes. OTLP metrics use valid data-point payloads with
  timeouts, status checks, overlap prevention, unref'd timers, and async drain.
  SMTP transports are pooled/reused/closable and delivery errors reject.

- **Password work is portable and off the normal event-loop path.** Scrypt is the
  default; Argon2id is an explicit native-only option. Async scrypt hashing and
  verification use Node's off-thread crypto, while existing Argon2id PHC hashes
  retain native task-pool verification and attacker-cost bounds. Static year-long
  caching is restricted to build directories/content-hashed assets rather than
  every script or stylesheet.

- **Scaffolds contain overrides and production wiring, not copied framework
  defaults/demo middleware.** `ignex.config.mjs` starts as a typed empty
  override object; the middleware feature registers core `requestId()` instead
  of generating a private implementation; demo timing/header hooks and their
  files are gone; and `ignex add middleware` now adds only the middleware import
  + plugin spread, leaving user lifecycle config untouched. The scaffold E2E
  gate now covers custom OpenAPI/SDK config, generated declaration typechecking,
  compiled boot, request correlation, and a real generated-SDK request.
  The subsequent AOT hardening entry above records the current cache versions.

- **Compiled servers share request-independent instances instead of rebuilding
  them per request.** The 503 handler-timeout response (`__TIMEOUT_RESPONSE`)
  and the route-miss material (pre-stringified 404/405 bodies, now joined by a
  frozen shared `__MISS_HEADERS` record — 404s allocate nothing beyond the
  `Response`) are built once at module load; the static dispatch wrappers
  hoist their duplicated `__extractServer` call (one per request, not two);
  and the 404/405 fallback + OPTIONS preflight extract the request path with
  core's zero-allocation `pathnameOf` instead of a per-request `new URL` —
  which also makes the 405 `Allow` lookup agree with `ctx.path` on
  dot-segment paths. Sharing is strictly bounded to instances that carry no
  per-request data and are never mutated afterwards (`IGN_ERRORS_EXPOSED` /
  emission-sharing tests pin the boundary); per-request mutable state
  (contexts, `set` accumulators, cookies) remains request-private as before.
  `COMPILER_CACHE_VERSION` → 0.9.28.

- **Explicit `exposeErrorDetails: true` on a production-shaped build now warns
  at build time (`IGN_ERRORS_EXPOSED`).** The secure default itself is
  unchanged — `mergeOptions` already fails production shapes closed when the
  option is unset — but an explicit opt-in used to ship silently; the build
  now says that clients will receive internal error messages/details
  (connection strings still redacted). Defense-in-depth: the codegen config's
  fallback for callers that bypass the options merge is now shape-aware too
  (`exposeErrorDetails ?? !isProductionBuild(opts)`, matching `mergeOptions`'
  resolution instead of an unconditional constant), and new
  `exposure-invariants` tests pin every layer of the chain independently —
  options merge, codegen config, baked emission, the emitted error boundary
  (which must consult the baked `EXPOSE_ERRORS` const, never a runtime env
  read), and the incremental-cache contract that `NODE_ENV` stays part of the
  whole-build fingerprint so a prod rebuild can never be served a dev-shaped
  cached artifact.

- **`ignex doctor`'s default-session-secret check keys off the project, not
  the process.** It now blocks when the project's own `.env` says
  `NODE_ENV=production` instead of depending on the doctor process happening
  to run with `NODE_ENV=production` set — the check used to be a no-op in
  every realistic invocation.
- **`ignex ops systemd` next-steps point at `deploy/install.sh`** instead of
  the manual `sudo cp` + `daemon-reload` sequence (and no longer instruct a
  manual unit edit for infra ordering).

### Security

- **Caddyfile inputs are validated (injection guard).** Every value `ignex ops
  caddy` splices into the generated infrastructure file is now validated
  fail-fast in `caddyfileTemplate` itself: domains (hostname shape, optional
  `*.` wildcard, Caddy `{$VAR}` placeholders), upstream (`host:port`, port
  1-65535, bracketed IPv6), `--max-body` (Caddy size units) and `--lb-retry`
  (Caddy durations). These are operator flags, not client input — but a
  newline or brace in a flag used to inject arbitrary Caddy directives into a
  config an operator then deploys; malformed values now fail the command with
  the expected format in the message. Injection-guard tests in `ops.test.ts`.

- **Boot-time security advisories.** In production, serving now warns once when
  the app ships without the security-headers plugin (`security()`) or with
  cookie sessions but no CSRF guard — the most common misconfigurations that
  previously booted silently. Advisories are warnings, never failures;
  `IGNEX_SILENCE_ADVISORIES=1` mutes them for deliberate shapes.

- **Cookie names are validated on write** (RFC 6265 cookie-octets). An invalid
  name used to silently produce a `Set-Cookie` the browser drops — eating the
  session/token it carried; it now throws with an actionable message.

- **Authentication fails closed on identity and key material.** Production no
  longer auto-writes Ed25519 private keys into `.env`; provision them through a
  secret manager (`bootstrapEnv: false` also disables development writes).
  Token issuance requires stable `user.id`/`user.sub`. Generated registration no
  longer ships an admin or accepts caller-selected roles; users are durable in
  SQLite, and refresh tokens are hashed, single-use, rotated, durable, and
  replay-rejected. Signed session envelopes preserve `createdAt` while legacy
  fused cookies remain readable.

- **RPC and request resource limits fail safely.** RPC methods require validation
  unless `allowUnvalidated: true` is explicit, compiler failure uses the injected
  fallback checker, and 5xx messages are sanitized. WebSocket in-flight limits are
  per connection with an optional route-wide total; uploads reject oversized
  Content-Length before parsing and verify file signatures.

- **Static/download filenames are header-safe.** `Content-Disposition`
  filenames (from `sendFile({ download })` and `streamDownload({ filename })`)
  strip CR/LF/backslash/DQUOTE — RFC 6266 quoted-string framing — so a
  user-controlled download name can no longer produce a malformed header (the
  Headers API would turn a CRLF name into a 500).

- **Request-parser records are null-prototype.** Query (`parseQuery` /
  `groupQueryPairs`), form-data (`formDataToObject`) and cookie
  (`cookiePairsToRecord`) records are built with `Object.create(null)`, so
  request-controlled keys (`__proto__`, `constructor`) can never reach
  `Object.prototype` or shadow inherited members when apps spread/merge the
  records downstream. Visible behavior is unchanged (stringify, `Object.keys`,
  spread all behave as before); only code calling inherited methods directly
  on the records (`record.hasOwnProperty(...)`) must switch to
  `Object.prototype.hasOwnProperty.call(...)`.

- **Templates HTML auto-escape by default (stored-XSS class closed).** `{{ }}`
  interpolation in both render engines — native minijinja (`createTemplate`,
  castrum ≥ 0.9.12) and the pure-TS fallback — now escapes with the exact
  minijinja `AutoEscape::Html` table (`< > & " ' /` → entities), so user-shaped
  context values can no longer inject markup. Previously plain interpolation
  rendered raw in both engines; only the explicit `| escape` filter escaped.
  Opt-outs: the `| safe` filter trusts one value (the mark survives `upper`/
  `lower`/`trim`/`capitalize`, exactly like minijinja), and
  `createTemplate(source, { autoescape: false })` / `renderTemplate(src, ctx,
  { autoescape: false })` disable the gate per renderer. Migration: layouts
  composing framework-generated page HTML must mark it trusted
  (`{{ content | safe }}` in the layout glue). The fallback also gained
  minijinja's scalar/container repr (`True`/`False`, `[1, "a"]`,
  `{"k": "v"}` — strings quoted inside containers), so native and fallback
  renders stay byte-identical; parity is a new hard gate:
  `bun run verify:native:template` (CI native-parity lane).

### Added

- **Runtime HTTP e2e journeys (compiled server).** Six new suites drive the
  AOT-compiled matrix fixture over real HTTP: HTTPS/TLS boot round-trip, SSE
  pacing + client-abort/disconnect storms, the full CSRF journey (mint →
  missing-header 403 → cookie+header 200 → cross-site-origin 403), the
  rate-limit 429 journey with `X-RateLimit-*` header semantics, proxy
  upstream failure/timeout envelopes (502/504), and jobs completion/retry
  observation via a status rig. `scripts/smoke.ts` gained SSE, CSRF and a
  POSIX-guarded mid-flight SIGTERM drain check (in-flight request completes,
  exit 0, drain log).

- **End-to-end gates for the full lifecycle.** `bun run verify:scaffold` runs
  `create-ignex` → AOT build → boot → `/health` against the current workspace
  (offline-safe: the scaffold resolves @ignex/* from the workspace's installed
  packages) — the gate that proves `ignex create` output stays buildable and
  runnable. A new `client-regen` suite regenerates the typed SDK client from
  freshly compiled artifacts via `writeSdk` and drives it against the live
  server, catching generation drift the committed-client test cannot see.

- **Per-handler execution timeout (opt-in).** The request path previously had
  no wall-clock cap on handler execution — a handler awaiting a slow-drip
  upstream could hold its connection indefinitely (Bun's `idleTimeout` bounds
  INACTIVITY, not activity). `handlerTimeoutMs` (app option and per-build
  compiler option, baked into AOT artifacts as `__HANDLER_TIMEOUT_MS`) races
  each handler invocation: over the cap the client gets 503 with
  `x-ignex-reason: handler-timeout` and code `IGN_HANDLER_TIMEOUT`. Streaming
  responses (SSE, WS upgrades, chunked downloads) are naturally exempt — they
  return their `Response` immediately. Default off; the underlying work is
  not cancelled (handlers should honor `ctx.req.signal`).

- **Rejection-storm sink: `onFaultSuppressed`.** The production fault-dedupe
  window now exposes its suppression counts programmatically — subscribe via
  `onFaultSuppressed` (platform barrel) to bridge storms into metrics or
  notifiers; previously only the console log line carried them. Broken
  listeners are swallowed — reporting never becomes the failure.

- **CSRF guard hardening: Origin enforcement, session binding, `__Host-`
  prefix.** `createCsrfGuard` now validates `Origin`/`Referer` on
  state-changing requests against the request's own origin (default
  `origin: "same-origin"`; an array allowlist covers multi-domain frontends,
  `origin: false` restores token-only behavior) — cross-site posts are
  rejected even if a token cookie ever leaks to a sibling subdomain.
  `bindSession: "sid"` derives the verify key as HMAC(secret, sid) so tokens
  are not replayable across sessions, and `hostPrefix: true` ships the token
  as `__Host-<name>` with `secure: true, path: "/"` forced. Header-less
  clients (curl, server-to-server) are unaffected — the token layer applies
  unchanged; both additions carry pinning tests (`csrf-origin.test.ts`).

- **Secret key rotation (`SecretInput` rings) across the crypto stack.**
  `createJwt`, `createEd25519Jwt` (`publicKey`), `createCookieSigner`,
  `createCsrf`, `createCsrfGuard` and `createSessionManager` now accept a
  secret RING — an array where `secrets[0]` is the current signing key and the
  remaining entries are previous keys kept for the grace window. Verify paths
  try every entry, so rotating `JWT_SECRET`/session secrets no longer
  invalidates every live token/cookie/session at once; drop the old entry
  after the window to finish rotation (procedure in `SECURITY.md`). The
  session secret-strength gate applies to every ring entry — a previous key
  is still forgeable-session material. New public helpers:
  `normalizeSecrets` / `signSecret` / `verifyWithRing` / `verifyBoolWithRing`
  (`@ignex/core` security barrel); the auth module's `secret` option accepts
  a ring for HS256.

### Changed

- **SSE backpressure waits adaptively back off.** The pause loop between
  enqueues now doubles its poll delay from 1 ms to 16 ms (~one frame) while a
  consumer is stalled — many concurrently backpressured SSE streams cost ~60
  wakes/s each instead of ~1000/s, with the same 1 s wall-clock teardown.

- **DataLoader value caches are bounded by default.** `createDataLoader` (and
  `ctx.loader`) caps the value cache at 10 000 entries with oldest-eviction —
  a module-scope loader with high-cardinality keys previously grew without
  limit. `max: false` restores unbounded semantics; `prime()` honors the
  bound too.

- **Invalid typed config env values now warn.** `defineConfig` keeps its
  availability-first fallback (invalid `number`/`boolean`/`json` env values
  resolve to the schema default) but logs a loud once-per-var warning naming
  the env var, the expected type and the offending value — a typo'd
  `PORT=3O00` is no longer silently swallowed. Strict validation with
  structured issues remains `defineEnv` (`ignex doctor`).

- 206 Range responses are streamed (`Bun.file().slice().stream()`) instead of
  materialized — a suffix range (`bytes=-N`) on a large static file no longer
  buffers N bytes in memory. The re-wrapping guarantee is preserved: the body
  is a plain `ReadableStream`, which plugins that rebuild the `Response` pass
  through without re-streaming the full file.

- The fallback `| escape` filter now emits minijinja's exact entities
  (`'` → `&#x27;`, plus `/` → `&#x2f;`) instead of the old `&#39;` table, and
  its result is auto-escape-immune (marked safe) — no double-escaping when
  auto-escape is on.
- Boolean context values render Python-style (`True`/`False`) in the fallback,
  matching native minijinja byte for byte (previously `true`/`false`).
- **Scaffolding supports executable files.** `writeFileEnsuringDir` takes an
  optional mode, `writeScaffold` gained `mode`, and `ignex create`'s file plan
  gained an `executable` flag — `setup.sh` and generated `deploy.sh` land
  with `0755` instead of requiring a manual `chmod`.

### Added

- **`ignex ops caddy` learns the single-instance production knobs.**
  `--max-body <size>` emits `request_body { max_size }` so oversized bodies are
  rejected at the edge (align with `server.maxRequestBodySize`), and
  `--lb-retry <duration>` emits `lb_try_duration`/`lb_try_interval` on the
  `reverse_proxy` so requests arriving while the app restarts under systemd
  wait for it instead of failing with 502. Both are off by default.
  `caddyfileTemplate` exposes them as `maxBodySize` and `lbRetry`; the site
  address passes through verbatim, so a Caddy env placeholder
  (`--domain '{$SITE_ADDRESS}'`) lets one committed Caddyfile serve every
  environment.
- **Every scaffolded project is turnkey: `bash setup.sh` takes a fresh machine
  to a running, smoke-tested server.** `ignex create` now emits a bootstrap
  trio alongside the app: `setup.sh` (POSIX sh, macOS/Linux) and `setup.bat`
  (Windows, CRLF) install Bun through the official installers when it is
  missing — including a best-effort curl install through the detected system
  package manager — then hand off to `scripts/setup.ts`, a Bun-shell
  (`import { $ } from "bun"`) provisioner that works unchanged on macOS, Linux
  and Windows: it detects the OS (`/etc/os-release` on Linux) and package
  manager (apt/apk/dnf/pacman/zypper/brew/winget/choco/scoop), copies
  `.env.example` → `.env`, runs `bun install` (frozen against `bun.lock`),
  builds, and smoke-tests the compiled server by booting it on a free port and
  polling `GET /health`. Opt-in stages: `--docker` and `--caddy` (official
  repository installs per distro family, never half-applied), `--systemd`
  (generates the units below), and `--check` (detection-only JSON report).
  The generated `package.json` wires `bun run setup`, the README documents the
  flow, and the scaffolder's next-steps print suggests `bash setup.sh`.
- **`ignex ops systemd` — host/VPS deployment without containers.** Emits
  `deploy/<name>.service` (sandboxed unit tuned to the runtime contract:
  `TimeoutStopSec=20s` above the 10s SIGTERM drain, `Restart=on-failure`,
  `IGNEX_HTTPS=0`, `ProtectSystem=strict` with only `.ignex` writable,
  `StateDirectory`), optionally `<name>-infra.service` (`--with-infra`: oneshot
  `docker compose up -d --wait` at boot — `--wait` is what gates the app unit
  on fresh boots), `deploy/deploy.sh` (sudo redeploy: deps → infra → optional
  `--migrate` → build → restart → poll `/health` → rollback to the previous
  artifact when a deploy comes up unhealthy), and
  `deploy/env.production.example` (loopback, `HTTPS=false`, real
  `PUBLIC_BASE_URL`). Flags: `--user`, `--app-dir`, `--bun`, `--port`,
  `--health-path`, `--domain` (feeds the env template). Provisioning the
  machine itself is the scaffold's `setup.sh --docker --caddy --systemd`.

### Fixed

- **Request, cache, and mail behavior now matches its contract.** HTTP cache keys
  include origin; static unhashed assets revalidate; per-connection WebSocket
  counters cannot be exhausted by one client; SMTP delivery failures reject
  instead of reporting success; and session creation timestamps survive signed
  envelopes. RPC validation and compile-failure fallback no longer admit invalid
  payloads accidentally.

- **The generated Caddyfile pins `X-Real-IP` to the real peer.** With
  `trustProxy`, `ctx.ip` prefers `x-real-ip` over the rightmost
  `x-forwarded-for` hop — but Caddy only manages `X-Forwarded-*` and passed a
  client-supplied `X-Real-IP` straight through, so a client could choose its
  own IP for rate limiting and audit trails. The `reverse_proxy` block now
  always carries `header_up X-Real-IP {remote_host}`.

### Removed

- **The nonviable HTTP FlatBuffers SDK platform.** It emitted an incomplete,
  incorrectly bound client and has been removed rather than kept as a duplicate
  serialization stack. The zero-dependency TypeScript client and OpenAPI package
  are the supported HTTP SDKs. The independent nova realtime FlatBuffers wire
  transport remains supported.

## [0.2.5] — 2026-10-29

### Added

- **`@ignex/core/store` is resolvable from the test run, and the invariant is
  enforced.** The subpath is published in `package.json` but had no alias in the
  root `vitest.config.ts`, so importing it from a test would have failed with
  "Cannot find package" while `tsc` and a real install resolved it fine.
  `packages/core/test/exports.test.ts` now asserts that every published
  `@ignex/core` subpath has a matching alias.
- **Coverage for four previously untested modules.** `phases/build-plugins.ts`
  (13% → 100% lines) — both `Bun.build` plugins driven through their
  `onResolve`/`onLoad` callbacks, including the production flag landing as the
  app-config module's FIRST statement and the debugbar binding being stubbed;
  `utils/suggest.ts` (0% → 100%), `debug/ui/format.ts` (0% → 100%) and
  `debug/ui/api.ts` (0% → 94%, including the stream's ticket/backoff/`onDown`
  budget). `cli/utils/suggest.ts` regression tests pin the docblock examples.
- **`errorMessage`, `toOpenApiPath` and `resolveBinaryOutPath` each have ONE
  definition.** The unknown-throw normaliser `errorMessage` existed as four
  private copies (`core/platform/jobs-store`, `compiler/diagnostics`,
  `compiler/sdk/load`, `cli/utils/realtime-artifact`); it now lives in
  `@ignex/shared` (following the `isRecord` precedent) and `compiler/diagnostics`
  re-exports it, so the nine internal importers are unchanged. `compiler/sdk/load`
  also re-implemented the already-exported `@ignex/shared` `toOpenApiPath` —
  it now imports it, and the helper is on shared's public barrel. The CLI's
  `ignex build` status line carried a literal "Mirror of the linker's binary
  output path resolution" copy of the linker's rule; the linker now owns
  `resolveBinaryOutPath` (exported from `@ignex/compiler`) and the CLI imports
  it, so the printed path cannot diverge from the written one again. Pinned by
  `packages/shared/test/errors.test.ts`, `packages/compiler/test/binary-path.test.ts`
  and `packages/cli/test/build-binary-path.test.ts`.
- **Compiler test suites share one `baseOptions`.** Nine suites carried a
  private copy of the same `CompilerOptions` literal — six byte-identical, two
  an all-generators-off variant, one the canonical set plus an override.
  `packages/compiler/test/helpers.ts` now exports `baseOptions(layout, extra?)`
  and `minimalOptions(layout, extra?)`; a copy that gained a flag no longer
  quietly diverges from its siblings.
- **The benchmark scripts share one throughput loop.** `opsPerSec` was
  copy-pasted into `bench-ffi`, `bench-jwt`, `bench-jwt-compare` (as
  `opsPerSecSync`) and `native-bench` with differing warm-up counts, which made
  the reported ops/sec numbers incomparable between benches. It lives in
  `scripts/lib/throughput.ts` (next to the other shared script logic) and takes
  duration/warm-up as parameters; `bench-ffi` keeps its historical 200 ms window
  by passing it explicitly.
- **Route helpers for the boilerplate every JSON API repeats.** `@ignex/core/http`
  now exports `Uuid` (the `format: "uuid"` schema), `OkResponse` (`{ ok: true }`),
  and the paged-list trio — `readPagination(ctx)` (reads `ctx.url.searchParams`,
  tolerates garbage, clamps `pageSize`), `pageResponse(items, page, total)`, and
  `pageSchema(item)` for the matching response schema. A list route drops from
  ~20 lines of query parsing + hand-written envelope schema to three calls; the
  `Pagination` type is exported too. `readPagination` sidesteps the
  `ctx.query`-is-grouped-in-AOT footgun by reading the URL directly.
- **`defineError(name, options?)` — a domain error that is already an HTTP
  answer.** Applications had to write one `*-http-mapper.ts` per module plus a
  `try/catch` in every route just to translate a domain `code` into a status.
  Now the class carries its own contract:
  ```ts
  export const BillingError = defineError("BillingError"); // NOT_FOUND→404, FORBIDDEN→403, INVALID_STATE→409
  ```
  Instances extend the framework's `HTTPError`, so `errorToResponse` (compiled
  and interpreted) answers with the declared status, code and message with no
  adapter, no mapper import and no `try/catch`. A conventional code→status table
  (`DOMAIN_CODE_STATUS`: `NOT_FOUND`→404, `FORBIDDEN`→403, `INVALID_*`/`*_STATE`
  →422/409, `DUPLICATE`/`ALREADY_*`→409, `EXPIRED`→410, `*_EXCEEDED`→429, …)
  covers the common codes; `codes`, `fallbackStatus`, `code`, `codeNames`,
  `messages`, `prefix` and `origin` override it, so only the unusual codes are
  configured. The domain code IS the client code by default (`NOT_FOUND`), so a
  service can keep branching on `error.code`; `prefix` opts into a namespace and
  `error.domainCode` always carries the raw code. `createErrorMapper` remains for
  errors you cannot change (drivers, third-party SDKs).

- **`createMetrics({ maxSeries })` bounds label cardinality.** The Prometheus
  registry now drops new series past the cap (default 1000) instead of growing
  unbounded on high-cardinality label values (user ids, raw paths), returning a
  no-op view for dropped series.
- **`bun run verify:aot:abort`** names the previously alias-less AOT abort gate,
  and both it and `verify:aot:plugin-specialized` now run in CI alongside
  `verify:aot:rbac`.

- **The dev-only plugin elimination is documented.** `docs/debugbar.md` explains
  how a production build actually removes `debugbar()` — analysis decides, the
  compiler rewrites the app config to drop the import, and the bundler
  tree-shakes the dashboard SPA / observatory / `TraceStore` out of the artifact
  — and `docs/ai/maintaining.md` gains the matching symptom → origin →
  pinning-test row (`packages/compiler/src/phases/analysis/dev-only-plugins.ts`).
- **The fault pipeline is documented end to end.** `docs/errors.md` gains a
  diagram of how a throw becomes a response (boundary → classification →
  envelope / operator report), and `docs/ai/maintaining.md` gains a
  module-by-module map with the owner of each stage — so "which file produced
  this failure" has one answer. Every cited path is validated by
  `check:maintainability`'s doc-ref guard, so the map cannot rot.
- **The monorepo's one-way dependency rule is now enforced.** New
  `scripts/check-layers.ts` (`bun run check:layers`, wired into `verify:quick`,
  `verify`, the CI `quality` job and the pre-push hook) reads every import in
  the package `src` trees and fails on an upward or same-tier edge that is not a
  documented exception, and on any import cycle inside a package. Writing it
  surfaced and fixed two real compiler cycles (`utils/ast/handler.ts` ↔
  `utils/ast/constant.ts`, `phases/schema-loader.ts` ↔ `phases/schema-convert.ts`)
  via move-only extractions. `--report` / `--mermaid` print the graph, and
  `CONTRIBUTING.md` gains an orientation path for new contributors. See
  `docs/decisions/014-enforced-layers.md`.
- **A security policy that answers the questions a report needs.** `SECURITY.md`
  now names a channel reachable from the registry alone (email + private GitHub
  advisory), a stage table for what to expect (acknowledge in 3 business days,
  assess in 10, disclose after the fix or at 90 days), a safe-harbour statement,
  explicit in/out-of-scope (the `castrum` addon only *as consumed through*
  `@ignex/native`; a consuming app's own route code and its opt-in validation
  are the app's responsibility), and a threat-model table of trust boundary →
  threats → enforcing module, each module pinned by a test.
- **Kubernetes, backups/DR and zero-downtime releases in the deployment guide.**
  `docs/deployment.md` §8 adds production-shaped manifests — a Deployment with
  `maxUnavailable: 0` and `terminationGracePeriodSeconds` above the 10 s drain
  deadline, a Service, an HPA — and the two rules the YAML cannot express:
  `/health` restarts the pod while `/ready` only removes it from the Service
  (wiring a DB check into `/health` turns an outage into a restart loop), and
  `replicas > 1` requires sessions, rate limits, cache and durable jobs to live
  in the shared store, or each pod enforces its own quota.
- **`bun run release:matrix`** (`scripts/release-matrix.ts`) prints what a given
  checkout actually carries — every `packages/*` version and whether it is
  published, as a Markdown table or `--json` for tooling. It exists because the
  packages version independently, so there is no single "ignex version" to pin
  in prose (`RULES.md` §6). `docs/release-process.md` gains the matching policy:
  pin ranges not versions (the frozen `exports` map is the contract), deprecate
  one minor before removal, patches never break behaviour, no LTS line before
  1.0.
- **The published manifests carry their registry metadata.** The six publishable
  packages now declare `repository` (with `directory`), `homepage`, `bugs`,
  `keywords` and `publishConfig.access`, like `@ignex/native` and
  `@ignex/shared` already did — npm links each package back to the repo, which
  is also how the security contact above is discovered from the registry.
- **`createApp().serve()` now drains on `SIGTERM`/`SIGINT`.** The AOT-generated
  server already did (`compiler/src/phases/codegen/server.ts`, tested in
  `packages/compiler/test/compile.test.ts`); the interpreted server did not, so a
  rolling deploy or Ctrl-C cut in-flight requests off and skipped every `stop`
  hook. `installGracefulShutdown()`
  (`packages/core/src/platform/graceful-shutdown.ts`, exported from `@ignex/core`)
  is installed at bind time, drains through `app.stop()`, forces `exit(1)` on a
  second signal or after the unref'd 10s deadline, and is disposed by an explicit
  `stop()` so no listener leaks onto the host process. The exit hook is
  guaranteed to fire at most once (a second signal, the deadline and a late drain
  collapse into a single exit).
- **SBOM: an SPDX 2.3 dependency inventory** (`bun run sbom`,
  `scripts/sbom.ts`) generated from `bun.lock` with no new dependency and no
  network call — deterministic for a given lockfile, with purls and SHA-512
  checksums converted from the lockfile integrity hashes. CI writes
  `sbom.spdx.json` and uploads it as the `sbom-spdx` artifact.
- **Standard open-source community files.** `CODE_OF_CONDUCT.md` (Contributor
  Covenant 2.1), `.github/CODEOWNERS`, YAML issue forms with a contact-links
  config, a pull-request template that restates the gates, and README badges.
- **One `isRecord`.** The guard was copy-pasted in six files across
  `@ignex/cli`, `@ignex/compiler` and `@ignex/core`; it now lives once in
  `packages/shared/src/guards.ts` and is exported from `@ignex/shared` (which
  the CLI now depends on directly). `fault-report.ts` also reuses the
  `fault-throw.ts` predicate rather than repeating it — that predicate is
  deliberately different (`Record<PropertyKey, unknown>`, arrays included) and
  is documented as such.
- **Flow-based user-journey tests for the compiled server.**
  `packages/app/test/user-journeys.test.ts` drives multi-step journeys through
  the real AOT artifact — account lifecycle (register → authenticate → refresh
  → logout → re-login), signed-token report access, cookie-chained sessions,
  upload → download with revalidation and range, the body-validation pipeline,
  public content + locale negotiation, JWT/session coexistence, CORS
  preflight → actual, method negotiation, error recovery, and a 300-request
  concurrent mixed burst asserting no cross-request bleed. The per-route matrix
  suites stay as the isolation layer; these cover the cross-request flows they
  cannot see.
- **Operational (resilience) journeys.** `packages/app/test/ops-journeys.test.ts`
  and a new `fixtures/ops` app (production-shaped, non-WebSocket) pin the
  process-level contract: an in-flight request survives a `SIGTERM` drain and
  the process then exits `0`; a second signal forces `exit(1)` instead of
  waiting out the deadline; a bind conflict exits `1` with an actionable
  classified report; a crashing handler returns the generic envelope with no
  message leak and the process keeps serving under repeated failures; and a
  sequential client session reuses one keep-alive connection. (The two
  signal-driven journeys are POSIX-only — Windows `kill` terminates outright
  and never runs the handler.)
  `packages/app/test/ws-e2e.test.ts` gains a full socket lifecycle journey
  (open → ordered echo → clean `1000` close → reconnect, proving the
  connection slot is released). `packages/core/test/process-guards.test.ts`
  covers the crash handlers, including a cyclic/primitive rejection.

- **`ignex route:list` explains hook/guard wiring.** The build manifest now
  records per-route `localHooks`, `wrappedHandler`, `configExport`,
  `shouldInline`, the statically-emitted guards and the schema literal's parts;
  the table gained a `HOOKS` column (e.g. `auth,can(users:read),local`) so
  "why did my guard not run / why was this route not inlined" is answerable
  from the build output. Pinned by `packages/cli/test/route-list.test.ts`.
- **`createErrorMapper()` turns domain-error → HTTP mapping into data.**
  Every app re-implemented the same `if (error instanceof X) { status = code === … }`
  ladder per module. The new table-driven helper (with `asError`) supports
  ordered rules, multiple classes per rule, per-code statuses with a fallback,
  code prefixes, fixed codes and per-code message/code overrides; unmatched
  errors pass through and non-`Error` throws are normalised. Documented in
  `docs/cookbook.md`; pinned by `packages/core/test/error-mapper.test.ts`.
### Security

- **`@ignex/mcp` moves to zod 4, clearing GHSA-mrhx-c7xc-m3w5.** The MCP
  server pinned `zod: ^3.24.0`, which resolved to 3.25.76 — inside the advisory's
  `< 4.6.6` range (memory exhaustion while validating oversized constrained
  collections). `@modelcontextprotocol/sdk@1.32.1` declares
  `zod: ^3.25 || ^4.0`, so zod 4 is the supported path; the package only uses
  `z.string/number/boolean/unknown` plus `.optional()`/`.describe()`, all
  unchanged in v4. Declaring `^4.6.6` was NOT enough on its own: the MCP SDK's
  `^3.25 || ^4.0` resolved its own nested `zod@4.5.4`, which the audit gate still
  flagged, so the root `overrides` map now pins `zod@4.6.7` for the whole tree.
  The protocol-level `tools/list` + `call` tests cover the zod→JSON-Schema
  conversion that a major bump could break.
- **Two more advisories pinned out of the resolved tree**, both reported by
  `bun audit --audit-level=high` (the CI "JS dependency audit" step) and by the
  OSV lane: `vite@8.2.2` (launch-editor `fs.existsSync()` existence check
  bypassable on Windows, GHSA-587h-7wmj-h5pm, patched 8.2.4) — pulled in
  transitively by vitest — and `body-parser@2.3.0` (DoS via trailing bytes after
  a compressed body, GHSA-27r3-jxmh-p828, patched 2.4.0) — pulled in by the MCP
  SDK's express. Both are pinned through the existing root `overrides` map
  (beside `@parcel/watcher`), which keeps the fix auditable in one place.
- **The OSV lane is green again: the remaining 13 advisories were all patched
  upstream.** The OSV scan has no severity threshold, so it kept failing on the
  medium/low set that `bun audit --audit-level=high` deliberately ignores —
  `@hono/node-server@2.1.1` (GHSA-rmxm-3fg6-px4f), `fast-uri@3.1.8`/`4.2.1`
  (four advisories, fixed at 3.1.9 and 4.2.3), `ip-address@10.7.2`
  (GHSA-rxp7-6hxx-x8q5), `qs@6.16.0` (GHSA-6pq8-jhm2-2vcw) and
  `seroval@1.6.9` (GHSA-9wx9-5pv9-3349, GHSA-f86p-h4j2-7qgj). Every fix is a
  patch bump inside the dependents' declared ranges, so they join the same
  `overrides` map; `fast-uri` uses nested keys (`ajv>fast-uri`,
  `fast-json-stringify>fast-uri`) because the tree legitimately holds two major
  lines. `bun audit` now reports "No vulnerabilities found (checked 458
  packages)".
- **Six dependency advisories cleared — both supply-chain gates are green
  again.** The CI audit gate caught five of them (2 critical, 3 high) on the
  first push after they published: critical `proxy-addr@2.0.7` (IP spoofing via
  an IPv4-mapped IPv6 trust subnet, GHSA-jqcg-44mw-7w3h) and critical
  `seroval@1.5.6` (`fromJSON()` thenable assimilation bypasses the plugin guard,
  GHSA-p6vx-979v-rg4c), plus high `@modelcontextprotocol/sdk@1.30.0` (OAuth
  client could send credentials to an authorization server chosen by the MCP
  server, GHSA-6qxp-vccf-f47h), high `seroval` (memory exhaustion via an
  unchecked TypedArray length) and high `source-map-js@1.2.1` (event-loop DoS
  via indexed source-map section offsets). The sixth — medium
  `smol-toml@1.8.0` (GHSA-r4xh-jqrq-34v2) through `knip` — is below the audit
  gate's `--audit-level=high`, so it was the OSV scan (unfiltered, fail-on-any)
  that caught it; both gates are now clean, and the two gates are deliberately
  not redundant.
  The two direct bumps are `@modelcontextprotocol/sdk` → `1.32.1`
  (`packages/mcp`) and `solid-js` → `1.9.17` (`packages/core`, a devDependency
  whose `~1.6.8` range is what pulls `seroval`/`seroval-plugins` onto the fixed
  line); `proxy-addr` → `2.0.8`, `source-map-js` → `1.2.2` and `smol-toml` →
  `1.9.1` re-resolved inside their parents' existing ranges, so no `overrides`
  entry was needed. The Solid bump changes the compiled dashboard bundle, so
  `packages/core/src/debug/dashboard-client.gen.ts` is regenerated with
  `bun run gen:debug-ui` (and `check:debug-ui` guards it).
- **`bun audit --audit-level=high` is clean again.** A newly published advisory
  (GHSA-vfj7-8cjw-p6xm — `braces` ≤3.0.3 stack-exhaustion DoS) has **no
  published fix** and reached the tree through `@tailwindcss/cli` →
  `@parcel/watcher@2.5.1` → `micromatch` → `braces`. `@tailwindcss/cli` pins
  `@parcel/watcher` to exactly `2.5.1`, but `2.6.0` replaces `micromatch` with
  `picomatch` and drops the vulnerable path entirely — a root `overrides` entry
  now pins `2.6.0`, so the advisory is *removed* rather than allowlisted with
  `--ignore`. The debug-UI build was byte-identical under the new watcher (a real
  `gen:debug-ui` run left the hash unchanged at the time), which
  `check:debug-ui` guards.

### Fixed

- **Unknown-command hints can finally suggest a two-edit typo.** `suggest`'s
  ranking is prefix (0) / substring (1) / `2 + editDistance`, but the cut-off was
  `score <= 3`, i.e. at most ONE edit — so the very example its own docblock
  advertises (`ignex routlist` → `route:list`, two insertions) could never be
  produced, and neither could a dropped separator in a longer command
  (`queuwork` → `queue:work`). The bound is now `<= 4` (two edits); prefix and
  substring matches still outrank it, and unrelated tokens still produce no
  hint. Pinned by `packages/cli/test/suggest.test.ts`.
- **Biome no longer lints files outside the repository.** `.qlty/out`, `.qlty/logs`,
  `.qlty/results` and `.qlty/plugin_cachedir` are symlinks into the qlty cache
  directory; Biome 2.6 follows them, so `biome check .` reported ~800 format
  errors against the user's cache instead of the repo. `.qlty` is excluded.
- **Markdown is explicitly out of the formatter's scope.** Biome 2.6 formats
  Markdown for the first time, which would have rewrapped every hand-wrapped doc
  and normalised every table separator. `markdown.formatter.enabled` is `false`,
  preserving the pre-2.6 behaviour deliberately rather than by accident.
- **The last oxlint warning is suppressed where it applies.** The deliberate
  thenable fixture in `packages/core/test/lifecycle-fused.test.ts` stacked an
  `eslint-disable-next-line` directly above a `biome-ignore` comment, so the
  oxlint directive pointed at Biome's comment rather than at the `then`
  property and `unicorn(no-thenable)` leaked into CI as an annotation on every
  lane. The oxlint suppression is now scoped to the fixture, which both engines
  respect.
- **Graceful shutdown no longer drops in-flight requests.** The generated
  bootstrap started `close plugin resources` concurrently with the drain and
  called `process.exit(0)` the moment it finished — terminating the process
  while a request was still being served, so a plugin app dropped a request on
  every rolling deploy. The bootstrap now **awaits** `__server.stop()`
  (`stop(false)` resolves once in-flight requests finish; idle keep-alive
  connections do not hold it open) *before* closing plugin resources, and
  delegates the whole signal contract to the shared `installGracefulShutdown`
  — so `createApp().serve()` and the AOT artifact drain identically. That also
  restores the documented failure paths the inline copy had lost: a second
  signal forces `exit(1)`, the 10s deadline logs and exits `1`, and only a
  completed drain exits `0`. `app.stop()` now awaits the drain too, and the
  interpreted drain keeps its signal listeners installed
  (`stop({ disposeSignals: false })`) so a second signal reaches the helper
  instead of becoming the runtime's default kill — the two server shapes now
  behave identically under a container stop. Pinned by
  `packages/app/test/ops-journeys.test.ts`, `packages/compiler/test/compile.test.ts`
  and `packages/core/test/graceful-shutdown.test.ts`.
- **`Bun.serve` failure reports instead of dying with a raw stack.** A bind
  error (`EADDRINUSE`, bad certs, an unusable socket) threw out of the
  bootstrap and surfaced as `uncaught exception` with a full minified dump. It
  is now wrapped and routed through the classified fault pipeline — e.g.
  `✖ ignex failed to start — the server could not listen` with code
  `IGN_INTERNAL_PORT`, "the listen port is already in use", and what to fix —
  then exits `1` for the supervisor. Pinned by
  `packages/compiler/test/serve-error-handler.test.ts`.
- **Process-level failures are reported, not dumped.** `installProcessGuards`
  printed the raw rejected value (a driver object or cyclic record expands into
  unreadable noise). Both backstops now go through `reportFault`, so an
  unhandled rejection prints one redacted, classified, deduplicated report and
  keeps serving, and an uncaught exception prints one report and exits `1`.
  Pinned by `packages/core/test/process-guards.test.ts`.
- **A throwing error-stage hook is no longer swallowed.** `__handleError`
  caught it with an empty `catch {}`; the broken hook was invisible and looked
  like the route simply returning its normal error. It is now logged. Pinned by
  `packages/compiler/test/serve-error-handler.test.ts`.
- **`maxRequestBodySize` documented wrongly as 128 MiB.** The real default is
  64 MiB (`DEFAULT_MAX_REQUEST_BODY_SIZE`); `docs/deployment.md` and
  `packages/compiler/README.md` now say so.
- **A production-built server can no longer serve Bun's dev error page.** Bun
  derives its `development` flag from the RUNTIME `NODE_ENV !== "production"`,
  so an artifact built with `ignex build`/`--compile` but launched without
  `NODE_ENV=production` would render Bun's dev error page — leaking the error
  message, stack frames, file paths and source lines — for any error that
  escapes the generated wrapper. The compiler now bakes
  `__serveOptions.development = false` for every production-shaped build
  (using the same build-shape determination as `__IGNEX_PROD_BUILD`, now also
  applied to config-less builds); dev-shaped artifacts keep Bun's default.
  Pinned by `packages/compiler/test/production-development.test.ts`.
- **A throw that escapes the request wrapper still returns the framework
  envelope.** `Bun.serve` has exactly one error hook and the generated
  bootstrap left it unset, so a throw outside the wrapper (a framework-level
  bug, a route-table edge) fell through to Bun's own page. It is now wired to
  the same `__handleError` boundary, so the client gets the canonical JSON
  response — static security headers included — and the failure is reported as
  a classified Fault, on every build shape. Pinned by
  `packages/compiler/test/serve-error-handler.test.ts`.

- **Named-export routes silently dropped their `before`/`after` chains.**
  `export const httpGet = get(handler, { before: [requireAuth()] })` discovered
  the handler and the schema but never set `localHooks`/`wrappedHandler`, so
  codegen emitted no route hook chain and the guard never ran in the compiled
  server (the default-export form worked). Both export forms now share one
  classifier, and routes with a runtime chain are never inlined (inlining
  replaces the wrapper and would drop `handler.config`). Pinned by
  `packages/compiler/test/named-export-hooks.test.ts`.
- **`ctx.query` had two incompatible shapes.** Without a `query` schema the
  interpreted router and the usage-specialized tier expose `URLSearchParams`,
  but the full-context AOT prelude shadowed it with a grouped Record, so
  `ctx.query.get("q")` threw only in compiled builds. The prelude now parses a
  Record **only** when the route declares a query schema; otherwise the
  standard `URLSearchParams` contract is preserved. When schema evaluation is
  unavailable the compiler falls back to the schema literal's keys instead of
  assuming every part exists. Pinned by
  `packages/compiler/test/named-export-hooks.test.ts`.
- **Error and halt responses now run the response pipeline.** A thrown
  `HTTPError` and a guard's 401/403 were returned directly
  (`__applySet`/`errorToResponse`), bypassing plugin `onResponse` hooks — so
  CORS echo, compression and any user `afterHandle`/`mapResponse` never
  decorated them, and browser clients saw an opaque network error. Error and
  halt replies now flow through `__finishResponse` (compiled) / the shared post
  stages (interpreted), with each hook contained so a throwing hook cannot mask
  the original response. `ctx.set` mutations from pre-handler hooks are
  delivered too. Pinned by `packages/core/test/lifecycle.test.ts` and
  `packages/compiler/test/features.test.ts`.

- **Compiled apps no longer depend on the app hoisting the compiler's runtime
  deps.** Generated serializer modules import `fast-json-stringify`, which the
  linker could not resolve from the app's output dir and therefore externalized
  — so a production build crashed at boot (`Cannot find package
  'fast-json-stringify'`) unless the app happened to hoist it. The linker now
  resolves compiler-owned runtime deps from the compiler's own install via an
  `onResolve` plugin and bundles them, keeping `@ignex/core` the artifact's only
  package dependency. Pinned by `packages/app/test/response-pipeline.test.ts`
  (boots the matrix fixture from a clean `dist/`).
- **A route file's exported helpers could be mistaken for the handler.** In
  the named-export form, `export const helper = (x) => …` appearing before
  `export const httpGet = get(…)` won the "first handler-shaped export"
  selection: the route called the helper, guard extraction stopped before the
  real handler, and constant-response analysis could even hoist the helper's
  return value as the response body (`export const helper = () => "helper"`
  served `"helper"`). Selection now ranks explicit wrapper calls (`get`/`post`/
  `withGuards`) above function declarations above bare functions, shared by
  handler extraction, guard extraction and constant analysis. Pinned by
  `packages/compiler/test/named-export.test.ts`.
- **A response hook that throws is not run twice.** Error/halt replies now go
  through the response pipeline, so an exception raised *by* `afterHandle`/
  `mapResponse` was fed back into that same pipeline — double-running a
  non-idempotent hook. Both the compiled core fn (`__postRan`) and the
  interpreted lifecycle skip the post stages when the error came from them.
  Pinned by `packages/core/test/lifecycle.test.ts` and
  `packages/compiler/test/features.test.ts`.
### Performance

- **`GET /page` stops re-scanning the views directory on every request.** The
  route rebuilt its template registry with `createTemplateDir(...)` inside the
  handler — a `readdir` plus a read and re-parse of every template per request.
  It now compiles the registry once and shares the memoized promise (matching
  `/catalog`'s compile-once pattern); a missing directory still surfaces as a
  per-request 500 rather than an import-time rejection.

### Changed

- **Dev-dependency refresh, including three majors.** `vitest` /
  `@vitest/coverage-v8` / `@vitest/ui` 4.1 → 5.0, `happy-dom` 20 → 21 and
  `oxc-parser` 0.140 → 0.156 (the AOT AST parser) all land together; the suite
  runs unchanged on them. `@biomejs/biome` 2.5 → 2.6 (config schema migrated,
  and the four new `useMathMinMax` findings are now `Math.min`/`Math.max`),
  `oxlint` 1.81 → 1.90, `knip` 6.34 → 6.43, `lefthook` 2.1 → 2.2,
  `@babel/*` 8.0.1 → 8.0.9, `@types/bun` 1.3/1.4 → 1.4.4, `jose` 6.2.11 → 6.2.14,
  `fast-check` 4.9 → 4.10, `drizzle-orm` 0.45.2 → 0.45.4 and
  `babel-preset-solid` 1.9.15 → 1.9.16. Runtime dependencies were already
  current.
- **CI pins its runner image. Linux lanes now run on `ubuntu-24.04`.** GitHub
  starts migrating the `ubuntu-latest` alias to Ubuntu 26 on 2026-10-19
  (`actions/runner-images` #14748), which would have swapped the runner class
  underneath the machine-sensitive `server-bench` gate — the committed
  `bench/results/server/baseline.json` is only valid for one runner class, so the
  gate could have started failing (or, worse, passing) for reasons that have
  nothing to do with the code. macOS/Windows stay on `-latest`: they are
  allow-listed forward-compatibility lanes, where a new image is signal rather
  than noise. To move Linux to Ubuntu 26: bump the label in both workflows and
  re-baseline from a run on the new image.
- **The CI Node 20 action pins are gone, and the gap that caused them is
  documented.** `actions/cache` (v4 → v6.1.0) and `actions/checkout` (v4 →
  v7.0.1) inside the `.github/actions/**` composites were the source of CI's
  "Node.js 20 is deprecated" warnings. Dependabot's `github-actions` updates only
  rewrite `.github/workflows/*.yml`, so `.github/dependabot.yml` now records that
  the composite-action pins are bumped by hand.
- **The broken Dependabot `bun` update job is disabled.** Dependabot's bun
  support only parses `bun.lock` with `lockfileVersion <= 1`, while Bun 1.2+ (this
  workspace runs 1.4.x) writes 2 — every scheduled run died in the file parser
  with "Unsupported bun.lock 'lockfileVersion' 2" and opened no PRs. JS
  dependency updates are therefore manual: `bun update [<pkg>]`, then
  `bun run verify`, committing `bun.lock` with the bump (an `npm`-ecosystem entry
  would ignore the lockfile and leave it out of sync with CI's
  `--frozen-lockfile`).
- **⚠️ The debug/observatory toolkit left the `@ignex/core` root surface.**
  `export * from "./publ/debug"` is removed and `packages/core/src/publ/debug.ts`
  is deleted; those primitives are served only from the `@ignex/core/debug`
  subpath (a superset of what the root used to expose). The root entry drops 47
  names (321 total) and no longer pulls the debug module graph into every
  consumer. **Breaking** for anyone importing a debug primitive from the package
  root — import from `@ignex/core/debug` instead. The `debugbar()` plugin itself
  still ships from the root. See `docs/decisions/015-debug-subpath-only.md`;
  pinned by `packages/core/test/public-surface.test.ts`.
- **CI runs the dead-code scan and a real-driver resource check.** The quality
  job now runs `bun run check:dead` (Linux lane) and `bun run verify:drizzle` —
  the latter drives the generated Drizzle resource through
  create/read/update/delete against a real `bun:sqlite` engine, so a
  codegen/template regression that still typechecks fails in PR CI. The
  Mongo/NATS-backed suites deliberately stay out of PR CI: they need live
  services, and the ninox-backed trace test needs a sibling checkout.
- **`knip` duplicate exports are an error, not a note.** `rules.duplicates` moved
  from `off` to `error`; it caught 25 CLI command modules that exported both
  `<name>Cmd` and `export default <name>Cmd` while only the default binding had
  consumers, so the named export is gone. `includeEntryExports` stays `false` by
  design — with it on, the published surface of `@ignex/native`/`@ignex/shared`
  reports as hundreds of false positives; `check:consistency` freezes that
  surface against `scripts/api-surface.json` instead.
- **Coverage has per-package floors.** The aggregate threshold alone let a single
  package rot beneath a healthy tree average (`native` sat at 57.7 % lines and
  `cli` at 63.0 % while the tree reported 77.5 %). `vitest.config.ts` now sets a
  floor per published package, each the **lowest** of the three CI lanes minus a
  small margin — the Windows lane is the binding one for `native`, whose
  loader/paths/require modules are platform-conditional and measure 52.5 lines /
  50.2 statements / 45.1 functions there against ~56 lines on Linux. A floor
  only Linux could hold would fail PR CI without saying anything about the code.
  `packages/test-utils` is deliberately absent: private test scaffolding, not a
  published surface.
- **Five `npm` advisories are fixed in the lockfile.** OSV flagged `fast-uri`
  3.1.7 (pulled by `ajv`) and 4.1.4 (pulled by `fast-json-stringify`) plus
  `ip-address` 10.7.0 (`express-rate-limit`); the lockfile now resolves 3.1.8,
  4.2.1 and 10.7.2, all inside the existing ranges, so no manifest changed.
- **`check:cache-versions` watches paths that exist.** `OUTPUT_AFFECTING` had
  listed `packages/native/src/loader.ts` and `ffi.ts` for months after they
  became directories, so both trees were silently unchecked. The list now names
  the real paths (compiler `frontend`/`ir`/`utils/ast`/`phases`, native
  `loader`/`ffi`/`route-wire`) and documents the rule for adding one: include a
  path only when editing it can change the bytes of `dist/__server.js` — not
  separate products such as `compiler/src/sdk`. A new `assertPathsExist()` guard
  fails the script if any entry goes missing, so a split cannot go blind again.
- **`CODEOWNERS` actually matches someone.** The entries named
  `@Axylabs/maintainers`, which is not a team in the org
  (`gh api orgs/Axylabs/teams` returns an empty list) — and an entry for a
  missing team silently requests no reviewer — so the handle is now the account
  owner.
- **Documentation and version drift can no longer pass the gate.** The repo had
  accumulated self-contradictions that every existing gate accepted, so a new
  `bun run check:consistency` (`scripts/check-consistency.ts`, wired into
  `verify:quick`, the CI quality job and the release `checks`) now fails on: a
  cited `bun run <name>`
  or `bun scripts/<file>.ts` that does not exist, a cited `docs/`/`.agents/`/
  `scripts/` path that does not exist, a `SECURITY.md` supported-version row that
  disagrees with the root `package.json`, a hard-coded `X.Y.Z` in `RULES.md`/
  `AGENTS.md`, and any change to a package's published `exports` subpath map that
  was not deliberately re-frozen in `scripts/api-surface.json` (the new
  `--update` mode).
- **The workspace version is single-sourced.** `RULES.md` and `AGENTS.md` no
  longer repeat a literal version (they claimed `0.1.32` while the tree was on
  `0.2.x`); `SECURITY.md` now tracks the current minor, and `.release.json`
  declares `CHANGELOG.md` as a `versionFiles` entry so `scripts/release.ts`
  finalizes the `[Unreleased]` section as the docs always said it did.
- **Fixed the stale and contradictory guidance** the audit turned up: the
  `verify:quick` component list (was missing `check:debug-ui` +
  `check:maintainability`), `verify:all` described as having a Mongo gate (it is
  `verify` + `verify:nova`), `verify` described without `jsdoc:check:strict`/
  `check:dead`, a pointer to "adding-a-feature.md §G" for JSDoc (§H is the JSDoc
  section), a `python3 context.py` step for files that do not exist, a release
  section that split the pre-release checklist in half, `RULES.md`/`AGENTS.md`
  folder lists that omitted `publ/`, `rpc/`, `vendor/`, `types/` and `debug/`,
  and the D-010 blanket "no classes on public surfaces" (now scoped to the real
  exceptions: the error taxonomy and self-contained data structures — the
  public barrels have always exported `LRUCache`, `TraceStore`,
  `MetricsRegistry`, `HTTPError`, `IgnexCompiler`).
- **`ignex route:list` looks where the compiler writes.** The manifest lookup
  defaulted to `dist` (the reference app's outDir) while the compiler, CLI
  config and scaffolds all default to `.ignex`; it now defaults to `.ignex` and
  keeps `dist` only as a legacy fallback.

### Added

- **`ignex add <feature…>` installs a feature bundle into an app you already
  have.** The counterpart to `ignex create --features …` (`php artisan
  install:*`-style): `ignex add auth` writes the auth lib, the `require-auth`
  hook and the register/login/me routes; `ignex add auth,refresh` adds the
  revocable refresh/logout pair; `ignex add cors,security,compression` writes
  `src/plugins/index.ts`; `ignex add middleware` drops in the global middleware
  set; `sessions`, `jobs`, `sse`, `files`, `ws`, `cache`, `proxy`, `i18n`,
  `templates`, `env`, `examples`, `tests` and `logger` are the rest of the
  vocabulary (aliases like `upload`/`websocket`/`session` work too).
  - **Idempotent and inspectable**: existing files are skipped unless `--force`,
    `--dry-run` prints the plan without writing, and every file is tagged with
    the feature that owns it.
  - **Additive config wiring** (`--no-wire` to skip): the `src/app.config.ts`
    imports plus the `...appPlugins` / `...middleware` spreads are inserted into
    the existing `plugins` array, and the example `beforeHandle` hooks are merged
    into an existing `lifecycle` — never a second `export const lifecycle`. A
    config that doesn't match the expected shape is left untouched with a manual
    hint instead of being corrupted.
  - **Plugins accumulate**: a second `ignex add` extends `src/plugins/index.ts`
    in place (`addPluginsToModule`) rather than skipping the file, so
    `ignex add cors` then `ignex add security` ends up with both.
  - The shared feature vocabulary (names, aliases, labels) now lives in
    `packages/cli/src/templates/features.ts` and is imported by `ignex create`
    too — one alias/label table for both commands
    (`pluginsTemplate`/`hasPluginFeatures` accept a `ReadonlySet`).
- **The debugger carries the fault classification, not just the error text.**
  A failed request's trace now stores the same `Fault` the terminal report
  prints — origin · service, kind, code, status, retryable, the operator hints,
  the sanitized `cause` chain and the first application frame — and the span
  that failed stores a compact mark (`code`/`origin`/`kind`/`service`/`where`).
  New `packages/core/src/debug/fault-capture.ts` is the one seam
  (`faultOf` first, else `toFault`), so the dashboard can never disagree with
  `ignex boot`/request reports.
  - The **Error tab** leads with the classification, the **What to fix** hints,
    the **Cause chain (innermost last)** and any **Configuration check** issues;
    the stack is the last card. The copy button copies that whole report.
  - The **waterfall / span tree** badges the failed span with its fault code,
    marks it (`faultSpanId`), and carries origin/kind/code/retryable on the
    `error:` row. A span failure your code **caught** is classified too — the
    trace stays a 200 while the row still says why the span broke.
  - `GET /api/requests?code=…` filters by exact fault code (a fault-code picker
    appears in the actions toolbar), `q` matches the code and the summary, and
    the same filter exists on `/api/history`.
  - `GET /api/ai/summary` now serves each recent error with its code, origin,
    kind, service, retryable verdict, innermost cause and hints, plus a
    fault-code histogram (`traces.errorCodes`) — an MCP agent sees the root
    cause without opening a trace.
  - Faults **persist**: `traces.fault`/`traces.fault_span_id` and
    `spans.fault` are added by the new `packages/core/src/debug/persist-schema.ts`
    (idempotent migrations), so the History panel is as diagnosable as the live
    ring.
- **A failure is located in your source, never in the bundle.** `Fault.where`
  (terminal report, `fault.where` on the API, the Error tab's `where` row), the
  trace's `errorStack`, span `origin` and the error-event span's `where` attr all
  resolve to `.ts` positions: the error system exposes a frame-remap hook
  (`setStackFrameRemapper` in `packages/core/src/platform/fault-throw.ts`) and
  `packages/core/src/debug/sourcemaps.ts` installs it — with one shared resolver
  and cache — the moment the debug layer activates, so a compiled artifact no
  longer reports `dist/__server.js:50935:24`.
  Frames are chosen by usefulness, not by position: application code first, then
  the dependency/framework frame that raised the error, and a source-mapped
  frame beats a compiled one. Synthetic `native:`/`node:` frames name no file and
  are never reported (the `where` line is omitted instead of printing
  `native:7:39`). The reference app's debug build now ships a source map
  (`packages/app/builder.ts` → `sourceMap: debug`; the production artifact stays
  map-free).
- **A failure is told in terms of YOUR code, not the machinery.**
  `packages/core/src/debug/frames.ts` classifies every captured frame (app /
  framework / dependency / generated / synthetic) and splits a failure into
  `faultFrames = { app, internal, appWhere }`: the Error tab now leads with
  **in your code** and **raised in**, and its stack card groups **Your code** vs
  **Framework & dependencies** (collapsed). `appWhere` also survives the case
  that used to make this impossible — a dependency raising the error across an
  `await`, where Bun truncates the error's stack at `processTicksAndRejections`
  and no application frame remains: the failing span's recorded caller chain
  supplies it. Reflected on `GET /api/requests/:id`, in rebuilt history traces
  (derived on read) and in `/api/ai/summary` (`recentErrors[].appWhere`). The
  **terminal report** prints it too, as an `in code` line above `where` — the
  reporter asks a request-frame resolver the tracing layer installs
  (`setRequestFrameResolver`), so stderr and the dashboard finally name the same
  line.

### Changed

- **Error messages are fail-closed for clients, complete in logs.** A 4xx message
  is the caller's contract and is sent; a **5xx message is operator detail and is
  not** — the envelope carries the canonical reason phrase (`Internal Server
  Error`, `Service Unavailable`, `Gateway Timeout`, …) plus the machine `code`,
  `details` are gated with the message, and the report keeps the full text. This
  applies to the whole typed family (`DBError`, `ConfigError`, `UpstreamError`,
  `DependencyError`, `InternalError`, `ApplicationError`), to plain throws, and
  to `HTTPError.toJSON()` / `Response.json(err)` — so an implicit serialization
  cannot leak either. `exposeErrors` (on outside production) reveals the real
  message redacted, and `new DBError(detail, { message, expose: true })` opts a
  single 5xx in.
- **Library-mapped errors are honoured without a dependency.** An error that
  declares `statusCode`/`status` (400–599) plus a `code` — ninox's
  `DomainError`/`InfraError`, `http-errors`, most ORMs — keeps its status at the
  boundary and is classified by its code (`MONGO_TIMEOUT` → `db` · `timeout`),
  so `throw new DomainError("NOT_FOUND")` answers 404 and a `504` stays a 504
  instead of a flat 500. Its message follows the same rule: 4xx visible, 5xx
  masked.
- **Identical faults aggregate in production** (`reportFault`): one block per
  `code` + message per 5s window with an `(N identical report(s) suppressed …)`
  note, so a failing request under load cannot flood the log. Development prints
  every failure; `IGNEX_ERROR_DEDUPE_MS` overrides and `0` disables.

- **OpenAPI tags group by resource, not by namespace.** Operations are
  auto-tagged by their first _resource_ segment — namespace segments (`api`,
  `rest`, `graphql`, `rpc`) and version segments (`v1`, `v2.1`) are skipped — so
  a namespaced app no longer collapses every route into a single `api` group:
  `/api/orders/:id` → `orders`, `/api/v1/users` → `users`, `/auth/login` →
  `auth`. Each auto-derived tag carries the path prefix it covers as its
  `description` ("Endpoints under `/api/orders`"), and a path that is nothing
  but namespaces (`/api`) falls back to `default` as before. An explicit
  `detail.tags` still wins.

- **Six docs removed and folded into their owning doc** (no topic lost a home,
  and `docs/README.md` no longer lists them):
  - `docs/enterprise-grade.md` (a dated audit report — exactly the plan/log
    artifact `RULES.md` §6 forbids) → its guards, control map and suite index
    became `docs/stability.md` §1 items 7–11 + **§1.1 Hardening guards** and the
    §4 suite index; the deferred work became `docs/stability.md` §6 items 13–15;
    and the symptom → module → test rows (redirect/host/framing/header guards,
    job double-claim, session lost-update, partial-dist-on-failure) moved to
    `docs/ai/maintaining.md`. Three paths were wrong in the old doc and are now
    correct (`http/trusted-host.ts`, `http/header-cap.ts`, and the
    `platform/jobs-store.ts` / `security/session.ts` fixes).
  - `docs/debugbar-ui.md` → the **UI design system** section of
    `docs/debugbar.md`, compacted: the hex tables are gone (they duplicated
    `packages/core/src/debug/ui/styles.css`, the stated source of truth) while
    the normative rule, token roles, contrast floor, component catalog, icons,
    a11y bar, add-a-view steps and guards stay.
  - `docs/bun-internals.md` → the **Bun builtins decision matrix** section of
    `docs/native-acceleration.md` (one "which implementation wins" matrix
    instead of two); the eight source/script comments that cited it were
    repointed.
  - `docs/ai/first-day.md` + `docs/ai/LOCAL_DEV.md` → `AGENTS.md` **§First day**
    (run it, the three-layer mental model, three exercises) and **§Local
    development with the core projects** (the `bun link` workflow, cross-repo
    edges `@ignex/native`→`castrum` and `@ignex/core`→`@ignex/nova`, and the
    `IGNEX_NATIVE_PATH` / never-publish-from-a-link traps). `AGENTS.md` is now
    the single agent doc; `docs/ai/` keeps only `maintaining.md`.
  - `docs/ai/TREE.md` (a 1,254-line generated file tree that duplicated what
    `list_dir`/`grep` give for free and rotted on every refactor) and its
    generator `scripts/gen-ai-map.ts` + the `gen:ai-map` script. The
    `check-maintainability` doc-hub/doc-ref rules no longer special-case it.

- **Front-door docs rewritten for humans.** `README.md` shrank from an 843-line
  reference dump to a 190-line front door: what ignex is, a 60-second quick
  start, the three ideas behind it, a realistic route, and where to read next.
  The feature tour moved to the docs that already own those topics (`docs/cookbook.md`
  gained **Errors** and **Testing** recipes) and `docs/README.md` now opens with
  "start here" paths instead of a bare table. `docs/getting-started.md` got a
  warmer intro and a compressed HTTPS section. No new docs and no map changes —
  one owner per topic. Also fixed three snippets that showed the route helpers
  in the wrong argument order: they are `get(handler, schema?)`, and named hooks
  live on the route's `export const config = { hooks: [...] }`.

- **`@ignex/mcp` is now an optional peer of `@ignex/cli`, not a dependency.**
  The MCP server pulls in the Model Context Protocol SDK — **91 packages** that
  no other CLI command touches — so it was installed by `@ignex/cli`, and
  therefore by `create-ignex` and every scaffolded app, to serve one command.
  `ignex mcp` now `import()`s the peer at run time; when it is absent it exits
  with install instructions (`bun add -d @ignex/mcp`, or run `bunx @ignex/mcp`).
  Setups that already install `@ignex/mcp` next to the CLI are unaffected, and
  `@ignex/mcp` itself still depends on `@ignex/cli`. Guarded by
  `packages/cli/test/mcp-peer.test.ts` (the peer still resolves and exposes
  `startMcpServer`) and `packages/cli/test/mcp-command.test.ts` (the actionable
  failure when it does not).
- **The release preflight now fails fast on a dead npm credential** instead of
  surfacing it as a phantom missing package. npm answers an unauthorized
  *write* with `404 Not Found`, so a revoked `_authToken` made `bun run release`
  die with `'@ignex/native@0.2.1' does not exist in this registry` after the
  bump/verify/pack phases had already run. `scripts/release.ts` now checks
  `npm whoami` before any work and names the real cause, and its post-failure
  hint no longer suggests `--no-bump` when nothing reached the registry (the
  rollback already restored the version, so `--no-bump` would try to republish
  an existing version).

### Removed

- **Dead exports removed from the published surfaces** (breaking for anyone
  importing them; each had zero consumers in the repo):
  - `@ignex/native`: `isFfiReadAvailable`, `readU32`, `readU64`, `readString`
    (single-shot wrappers around the pinned `ffiBuf`/`ffiU32`/`ffiU64`/
    `ffiString` path, never called) and `getFfiMode` (superseded by
    `isFfiActive()` + `backend.status()`).
  - `@ignex/core`: the `debugEvent` / `debugError` / `debugCache` free functions
    (the `ctx.debug.event/error/cache` methods are the supported surface and are
    unchanged), `withSession` (a per-call wrapper around
    `createSessionManager(...).middleware()` that created a fresh manager every
    call), and the redundant root-barrel re-exports of seven FP helpers that
    live in `@ignex/shared` (`flatMapResult`, `mapErr`, `taskChain`,
    `taskFromResult`, `taskMap`, `tryCatchAsync`, `unwrapOrElse`) — import them
    from `@ignex/shared`, or `tryCatchOr`/`mapResult`/`unwrapOr` from
    `@ignex/core` as before.
  - `@ignex/native`'s `selection.ts` no longer exports a second `implFor` (it
    only ever built the `SELECTION` table; the public one is `execution.ts`'s),
    and `core`'s `security/csrf.ts` no longer re-exports `csrfToken`/
    `csrfVerify` (the barrel exports them from `security/crypto`).
- **Two pure re-export shims deleted:** `packages/core/src/data/validation.ts`
  (`@ignex/core` now re-exports the validators straight from `@ignex/native`)
  and `packages/compiler/src/fp.ts` (`compiler/validate.ts` imports
  `err`/`ok`/`Result` from `@ignex/shared` directly). `native/src/execution.ts`
  also drops a redundant `export type { … }` block whose 15 types are exported
  from their real modules by `native/src/index.ts`.
- **Five docs deleted** — three completed/orphaned plans
  (`docs/dx-improvement-plan.md`, `docs/elysia-test-port.md`,
  `docs/orm-rbac-integration.md`) and two dated logs
  (`docs/performance-baseline-2026-08.md`, `docs/aot-perf-plan.md`). Their
  still-live content was folded in first: the perf cost budget, the
  do-not-re-attempt list and the measurement rules now live in
  `docs/perf-methodology.md` §7 (all 12 source comments that cited the old
  §-numbers were repointed), and the open follow-ups moved to
  `docs/stability.md` §6 items 8–11. `AGENTS.md` gained a **Doc index** table
  (one owner per topic) and `RULES.md` §6 now forbids plan/log docs and
  dangling references.

### Added

- **Enterprise error taxonomy + fault reporting.** Failures are no longer
  anonymous: every throw is classified into a *fault* with an **origin**
  (`request`, `auth`, `app`, `internal`, `config`, `db`, `network`,
  `dependency`, `native`), a **kind** (`credentials`, `unreachable`, `timeout`,
  `query`, `invalid`, …), a stable **code** (the error's own, else
  `IGN_<ORIGIN>_<KIND>`), a **retryable** verdict, hints, the **service**, and a
  sanitized **cause** chain — plus the request id and route when serving one.
  - New typed classes in `@ignex/core`: `AppError` (root), `RequestError` (4xx
    base, now the parent of the whole client-error family), `ApplicationError`,
    `DBError` (503, `db`), `UpstreamError` (502, `network`), `ConfigError`
    (`config`) and `DependencyError` (`dependency`). The operational classes take
    the operator's `detail` separately from the client-visible `message`, so
    driver internals never reach a response body.
  - `toFault` / `renderFault` / `reportFault` (`platform/fault.ts`,
    `fault-report.ts`, `fault-vocabulary.ts`) classify *any* throw — typed,
    driver-shaped, env, network, abort — and print **one** block per failure.
    `errorToResponse` reports every 5xx through it (4xx stays quiet) and both
    execution paths pass their request context; the compiled `__handleError` now
    forwards `ctx` for correlation.
  - Fail-closed by construction: `redactLogText` masks URL credentials and
    `secret=…` pairs in every quoted string, a plain throw stays a masked 500
    with the stable `INTERNAL_ERROR` code, and the raw driver object is never
    attached as `cause` (`IGNEX_DEBUG=1` prints it on request). The response
    envelope is unchanged.
  - Docs: new `docs/errors.md` (taxonomy + report reference), D-013, and the
    boot report in `docs/getting-started.md` now shows the classified layout.

- **Configuration-first boot-failure reports.** A plugin that throws during
  `init` (a database that rejects the credentials, an unreachable service, a
  missing `.env` value) now prints an actionable report instead of the raw
  driver error. `reportPluginBootFailure` classifies the throw — credentials,
  unreachable, port-in-use, env, missing module — lists the `.env` files it
  found and the connection variables the driver was given (passwords masked by
  `maskCredentials`), and puts what to fix first. The generated server bootstrap
  and the interpreted `createApp` plugin registry share it, and the rethrown
  error is compact: the driver object is never attached as `cause`, which is what
  made Bun expand a `MongoServerError`'s enumerable BSON graph into hundreds of
  lines. `IGNEX_DEBUG=1` prints the full error and stack.
  `COMPILER_CACHE_VERSION` 0.9.24 → 0.9.25 and `MODULES_CACHE_VERSION` 10 → 11
  (the emitted boot code changed; `check:cache-versions` moves both markers
  together).

- **Enterprise-hardening R2 primitives + regression suites** (guards, evidence
  and control map in `docs/stability.md` §1.1): new `SessionStore.update`
  atomic read-modify-write primitive (no lost updates under concurrent
  writers), the failing-build artifact guarantee (compiler writes nothing on
  error), and four new suites that pin the invariants — `enterprise-stability`,
  `enterprise-scalability`, `enterprise-integrity` (core) and
  `enterprise-isolation` (compiler: determinism, empty-outDir-on-fail, build
  isolation), plus the `tracer`/`nats-tracker`/`scheduler`/`logs` purity suites.

- **Debugbar dashboard UI redesign** — the debugbar SPA
  (`packages/core/src/debug/ui/`) now sits on a documented design system: a
  token-first Tailwind stylesheet (`styles.css` — tokens + `@theme` only, built
  with a scoped `source(none)` scan), shared primitives under `ui/components/`
  and `ui/layout/`, an inline-SVG icon set (no emoji chrome), a grouped
  collapsible sidebar, a `Cmd/Ctrl-K` command palette, a `PageHeader` on every
  view, and an accessibility pass (contrast-checked tokens, ARIA tabs with
  keyboard navigation, `role="img"` charts, landmarks and a skip link). The
  contract is the **UI design system** section of `docs/debugbar.md`, guarded by
  `packages/core/test/debug-ui-tokens.test.ts`; the executed-bundle smoke now
  mounts all 15 views and asserts a header and emoji-free chrome. Debug-shaped
  only — no production behaviour or wire change.
- **Docs hub** — `docs/README.md` is now the single entry point: a doc map
  with audience + maturity per document, reading paths per persona, artifact
  rules and the "adding a doc" governance; `check:maintainability` enforces
  it (`doc-hub:missing`). Completed `docs/superpowers` process artifacts were
  deleted per the plan rule. `README.md`/`AGENTS.md`/`RULES.md` now point at
  the hub.
- **Debugbar Docs panel** — new `Docs` view (`#/docs`,
  `#/docs/<encodeURIComponent(path)>`) and
  `GET /api/docs`: the repository's docs rendered inside the debugbar via the
  KT docs scan (reads confined to the inventory, sanitized HTML). The
  reference app scans the framework docs (`docsPaths`).
- **`bun run dev:debug`** — runs the reference app in the debug-shaped build
  (`packages/app/builder.ts --debug` → `packages/app/dist-dev/`, with
  `production: false` and `DEBUG=true`) so the debugbar mounts; the production
  `dev`/`build` scripts are unchanged and still eliminate it. `docs/debugbar.md`
  now points at this script instead of the misleading `DEBUG=true bun run dev`.
- **Opt-in off-thread async consumers for password verify and gzip.**
  `@ignex/native` now exposes `verifyPasswordAsync` and `gzipCompressAsync` over
  a process-wide SHARED task runtime (`createTaskRuntime`, created once and
  reused per call site); `@ignex/core` surfaces them where the work lives as
  `createPasswordHasher().verifyAsync(...)` and `compression({ offload: true })`.
  Both prefer the castrum task pool and fall back to the existing synchronous
  implementation otherwise — identical results, unchanged sync signatures,
  `IGNEX_NATIVE=off` parity. The reference app's login path uses `verifyAsync`;
  `compression` only offloads known-length gzip bodies above 64 KiB (brotli has
  no off-thread compress op).
- **Bounded WebSocket processing (A4):** `createWSHandler` now accepts
  dispatch/transport limits (`maxInflightMessages` default 256,
  `maxPayloadLength`, `backpressureLimit`, `closeOnBackpressureLimit`,
  `idleTimeout`). At the in-flight cap the socket is closed with **1013**
  ("Too many in-flight messages") instead of queueing unbounded pending work;
  transport fields are spread onto the returned Bun handler. The compiled
  server merges per-route WS limits strictest-wins (`mergeWSLimits`) into
  Bun's single `websocket` handler (a tighter sibling's ceiling is never
  widened), carries app-config/default ceilings underneath, and **terminates
  connections on shutdown** (`stop(true)`) when the app has WS routes — Bun
  cannot selectively drain sockets, so WS apps no longer wedge the 10s drain
  deadline. `COMPILER_CACHE_VERSION` bumped.
- **`bun run serve:reuseport`** (`scripts/serve-reuseport.ts`) — spawns and
  supervises N replicas of one built artifact on a single port with
  `IGNEX_REUSE_PORT=1` (SO_REUSEPORT), forwarding SIGINT/SIGTERM. The reference
  app config and `docs/deployment.md` §3 document the lever; the app leaves
  `server.reusePort` unset so the runtime env stays authoritative.

### Performance

- **Length-sweep SIMD hardening in the castrum addon (upstream, castrum
  `26f60cf`).** Re-swept every length-sensitive native core at
  64B → 1MB (interleaved medians + per-call input rotation) and fixed the
  three size-scaling pathologies found — all byte-identical, all pinned by
  regression tests at both size regimes (see `docs/native-acceleration.md`):
  hex encode now routes through `faster-hex` SIMD (4.3–18.9× over Buffer),
  hex decode gets a single-pass AVX2 kernel (1.4–6.7×), and regexEscape is a
  256-entry LUT + run memcpy (5.9–6.8×). No ignex surface changes; the
  un-adopted ops stay un-adopted (no hot-path consumer), but their
  perf-position is now WIN-at-every-size rather than loss-at-large-payload.
- **AOT: static promotion extended to constant `new Response(...)` literals.**
  A route whose handler returns `new Response(body, init)` with statically-known
  arguments (`() => new Response("ok")`,
  `() => new Response("ready", { status: 201, headers: { "x-ready": "1" } })`)
  now hoists to a pre-built `Response` bound directly into Bun's native routes
  table — the same zero-JS, native-auto-HEAD path the constant-JSON arm already
  used. Only primitive bodies and a `status`/`statusText`/`headers` init are
  accepted; computed arguments, unknown init keys, non-string header values and
  non-`Response` constructors fall back to the per-request path, as does any
  route with plugins/hooks/guards/validation/wrapped handlers or dev heat
  capture. `COMPILER_CACHE_VERSION` bumped to 0.9.23.
- **Measured: SSE frame encode stays on JS (castrum SIMD not adopted).**
  castrum 0.9.10's SIMD `sseEncode` core wins only for line-dense payloads
  (avg line ≤ ~80B — 2.0× at 16KB over 384 short lines); for the
  few-line/single-line frames the `sse()` consumer produces, the JS fallback
  wins 2–20× (7.4× on a single-line payload). A byte-size gate would misroute
  those big frames to the slower implementation, and counting lines to gate
  costs as much as the win, so `sseEncode` stays pinned to JS. Full table in
  `docs/native-acceleration.md`.

### Changed

- **castrum 0.9.6 → 0.9.10.** The pinned addon (`CASTRUM_REF` in
  `ci.yml`/`nightly.yml`, `optionalDependencies` in `packages/native`) now
  matches the registry's `latest` and the local dev checkout. 0.9.10 adds the
  shared FFI ingress binding (`getIngressBinding` / `ingressHandleComponents`)
  that `@ignex/native` delegates to; its absence in the previous pin broke the
  `ingress-binding` suite on every CI lane. That suite now probes for the
  binding in a plain-Bun subprocess and **skips** (rather than fails) on lanes
  without an addon — the macOS/Windows quality lanes deliberately run the
  pure-TS fallback — while the Linux/native-parity lanes still exercise it for
  real.

- **Castrum scalar-op re-measurement (Task 7): the base64 large-payload
  pathology is dead; verdict stays "adopt none".** The upstream fix — castrum
  `rust/crypto/base64.rs` now runs its base64 cores on base64 0.23's
  runtime-dispatched `Simd` engine (AVX2/NEON Muła kernels; scalar below the
  64 B decode / 128 B encode thresholds; byte-identical `PAD`/`NO_PAD`
  contract; applies to the C-ABI cores, `base64url*`, batch and
  `Base64Codec`) — was re-measured through the dlopen harness
  (`/tmp/opencode/bench-scalars.ts`, median of 7 interleaved trials, 3 runs):
  base64 decode now wins at 64 B / 1 KB / 16 KB (3.05× / 2.45× / 1.54× vs
  2.29× / 0.61× / 0.23× before), encode wins at 64 B / 1 KB (1.73× / 1.70× vs
  2.29× / 0.67×) with 16 KB at 0.82× (was 0.24×; ~3.5× faster than the old
  scalar core). No op gains a hot-path consumer in `@ignex/core`, so
  `docs/native-acceleration.md` and the castrum-adoption plan keep **adopt
  none** — the blocker is now consumer-side, not performance.
- **`session`/`compression`/`openapi` join the declarable plugin layer.** The
  internal audit (`INTERNAL_PLUGIN_USAGE`) now declares the per-request `ctx`
  members each of those plugins' hooks read — `session` (`req`, `cookie`,
  `state`), `compression` (`headers`), `openapi` (`url`) — so apps whose entire
  plugin set is framework plugins keep every route on the usage-specialized
  tier instead of falling to the full context. `nativePreflight` stays
  undeclared: its `ctx.ip` read is conditional, and an eager declaration would
  materialise the socket-IP resolve on every request.
- **AOT reply path clones the memoized header base only when per-request
  headers differ.** `withBody` / `__withBody` keep one boot-memoized base
  `Headers` per content-type (`content-type` + plugin `responseDefaults` +
  `server.headers`): shared when the request has no per-request headers, CLONED
  once (a native `Headers` copy) when it does — replacing a record rebuild plus
  a `Headers.set` per static default. `ResponseInit` is passed as its explicit
  `status` / `statusText` / `headers` fields instead of a destructure +
  rest-spread. Measured micro A/B (9-header set, median of 9 rounds): the
  init-headers path fell ~1582 -> ~792 ns (**-50%**), the status-only path
  ~581 -> ~538 ns (~-7%), and the no-init path is unchanged (~450 ns); a
  server-bound A/B of the changed branch measured 91.9k -> 94.2k RPS (**+2.5%**).
  CORS constant fragments (`methods` / `expose` / `max-age`) are joined once at
  factory time. `COMPILER_CACHE_VERSION` bumped to 0.9.19.

- **AOT servers run plugin hooks through fused lifecycle lanes.** When the whole
  plugin layer is statically attributed and carries no user lifecycle, the
  generated server composes the plugin hooks directly at boot
  (`buildFusedChains`, `@ignex/core`) and dispatches them with the narrow
  `runFusedPre`/`runFusedPost` runners instead of walking the HookContainer
  stage arrays per request — no container wrapper frame, no synthesized result
  object per hook. The dispatchers are emitted in every build behind a
  boot-time structural gate (`__fusedOK`), falling back to `runHooks` on any
  count mismatch, so emitted semantics are identical either way; correctness is
  pinned by a fused-vs-runtime parity net and the compiled smoke gates.
  `COMPILER_CACHE_VERSION` bumped to 0.9.15.
- **User plugins can declare their context requirements and keep AOT
  specialization.** An optional `IgnexPlugin.contextUsage` field
  (`@ignex/core`), mirrored by a statically-read module-level
  `export const contextUsage = { … }`, tells the compiler which `ctx` members a
  user plugin's hooks read. Previously ANY non-framework plugin forced every
  route onto the full context; a fully-attributed and fully-declared plugin
  layer now lets routes stay on the usage-specialized tier. Fail-safe: an
  undeclared plugin, a non-literal/unknown-member declaration, or a member the
  specialized context cannot emit all keep the full context — the compiler
  never hands a hook `undefined`. `COMPILER_CACHE_VERSION` bumped to 0.9.16.
- **`@ignex/native`'s ingress C-ABI binding now comes from castrum itself.**
  `getFfiIngress()` delegates to the shared `getIngressBinding()` export
  (castrum ≥ 0.9.7): the duplicate `dlopen` symbol map, `buffer`/`buffer_length`
  probe and ingress-only cache in `packages/native/src/ffi.ts` are deleted
  (−163 lines), and the writers are byte-identical functions of castrum's
  bind-time self-tested transport, with a `realpath` check that refuses to send
  an opaque ingress handle across different binaries. Two behavior notes:
  castrum's writers **throw** on native failure instead of returning 0 (the
  pre-flight `runOnce` contains them into the existing fault policy — telemetry
  + `failClosed` 503, pinned by a fault-injection test), and the transport
  binds at module load rather than lazily. No `@ignex/native` API or wire
  format changed.

- **Interpreted router registration and dispatch scale linearly.** Exact static
  paths resolve through a per-path index and 405 allow-lists are maintained
  incrementally at registration (previously rebuilt from all registrations on
  every route — 1,000 routes cost ~353 ms; now ~2 ms). Dispatch precedence
  (first registration wins, static before dynamic), HEAD semantics, duplicate
  warnings and the served `Bun.serve` table are unchanged; regression tests
  pin the precedence contract.
- **`GET {path}/api/state` no longer builds the KT document.** The state
  snapshot reads the router registration count (interpreted apps) or a
  manifest-only route count (AOT apps) and the plugin-name list directly, so
  the debug state endpoint no longer pays for docs/SDK/area scans, Markdown
  rendering or HTML sanitization. KT pages are unaffected.
- **HTTP response-cache policy is centralized and conservative.** Response
  eligibility/lifetimes are decided by one policy: `no-store`/`no-cache`/
  `private`, `set-cookie`, unrepresentable `Vary` (incl. `*`), and
  `max-age=0`/`s-maxage=0` responses are never stored; `must-revalidate`
  entries are not served stale. Store failures follow a new `onStoreError`
  option (`"open"` default: warn once and bypass; `"throw"` keeps strict
  behavior). Cold misses no longer read the store back; oversized fills stop
  reading at `maxBodyBytes` without consuming the caller's response; concurrent
  callers each get an independently consumable response.
- **Response finalization skips redundant status re-wrapping.** `applySet`
  treats an explicit status equal to the response's current status as unchanged,
  retaining the existing no-op/in-place header paths. Cookies, tracing, redirects
  and genuine status changes retain their behavior. Focused Bun 1.4.2 probes
  including response construction dropped from ~0.93 to ~0.34 µs without header
  mutations and ~1.11 to ~0.54 µs with one header; these are not server-throughput
  measurements.
- **HTTP response-cache single-flight gives every caller its own Response.**
  Concurrent cold misses still hit the origin once, but callers no longer
  share one consumable `Response` instance (which left losers with a locked /
  disturbed body). The initiator keeps the original; coalesced callers clone
  it before consumption, preserving origin status and headers even when the
  response is not stored. Cold fills need no backing-store read-back.
- **`arrayBuffer → blob` body conversion no longer decodes the buffer.**
  Converting a binary body no longer pays for a discarded UTF-8 string.
  Both old and new paths construct the Blob from the original buffer, preserving
  bytes; this is a performance fix, not a data-corruption fix. Text/JSON targets
  keep the decode. Regression coverage checks byte equality and zero decode calls.
- **HTTP response-cache hits read the backing store once**, reusing that entry
  for response construction and stale-while-revalidate decisions. This removes
  a second sequential read for asynchronous stores; sync/async hit and 304
  regression tests cover the read count.
- **Hot-path benchmark compatibility restored:** supply the no-default-headers
  constant and adapt module-only `import.meta.dir` in its isolated helper
  evaluator. Production helper sources are unchanged.
- **KT rendering separated from collection:** extracted the pure Markdown
  renderer from `debug/kt.ts` into `debug/knowledge-markdown.ts`, with one
  shared span-description catalog. Existing exports and Markdown output are
  preserved; empty/populated snapshot tests guard output and input immutability.
- **Docs corrected against the code** (they described a repo that no longer
  exists): `ignus` → `ignex`, `bun-rust-runtime-bench` → `/home/adeel/poc/castrum`,
  `ignex-nova` → `nova`, `ignex-mongodb` → `ninox` across `RULES.md`,
  `docs/compatibility.md`, `docs/architecture.md`,
  `docs/native-acceleration.md`,
  `docs/comparison-bench.md`, `docs/release-process.md` and the native/castrum
  skills; the version table in `docs/compatibility.md` and the
  `CHANGELOG` ↔ `package.json` note in `AGENTS.md`/`RULES.md` now say 0.1.32.
  `docs/architecture.md` no longer claims nova/ninox are consumed through a root
  `overrides` block (there is none — it is `bun link`),
  `docs/getting-started.md` uses `ignex hook` (there is no `bun run hook`
  script) and `README.md` shows `ignex.config.mjs` (what `ignex create` writes).
- **`.gitignore`: the committed-baseline negation was dead code.** Two
  `bench/results/server` entries excluded the *directory*, and git cannot
  re-include a file under an excluded directory, so
  `!bench/results/server/baseline.json` never applied. The pattern is now
  `bench/results/server/*` + the negation, which verifies with `git check-ignore`.
  Note the baseline file itself is still absent, so
  `check-server-bench.ts` degrades to `baseline = latest` — documented in
  `docs/stability.md` (new §6 item 11) and in the `server-bench` CI job comment.
- **`knip.json` no longer hides two live files.** The `ignore` entries for
  `packages/native/src/execution.ts` and `packages/core/src/security/csrf.ts`
  were false positives (both are imported), and removing them is what surfaced
  the two duplicate surface blocks removed above. `ignoreExportsUsedInFile`
  stays `true` deliberately: this is a library whose barrels are the public
  surface, and enforcing the opposite reports ~85 findings, nearly all of them
  published types.
- **Compiled routes now take the usage-specialized context path when they only
  set headers or read cookies — previously that entire tier was unreachable dead
  code.** The compiler already emitted `const __set = { headers, cookie }`, a
  lazy `__cookieJar`, and `return __applySet(response, __set)` for a specialized
  route, but `needsFull` listed `usage.set` and `usage.cookie`, so
  `!needsFull && (usage.set || usage.cookie)` was unsatisfiable and **every**
  route that set a response header or read a cookie was forced onto
  `createContext` → `new IgnexContextImpl(...)` plus the full lifecycle ladder.
  A route that only sets a header now emits a plain object literal instead of a
  context class instance. Unresolvable handlers are unaffected: `FULL_USAGE`
  also sets `proxy`/`forward`/`cache`/`loader`/`sendFile`/`file`/`debug`, which
  all still force the full context. All four compiled bench route shapes now
  take the specialized tier; `verify` (1959 tests), 348 compiler tests and the
  byte-for-byte contract harness (11/11, four servers) pass. Measured on a
  plugin-free build: ~0.7 µs/request (directionally; n=2 against ~1.1 µs drift).
  **It does not yet help plugin-using apps**: `hasGlobalLifecycle =
  appConfigHasHooks` still forces the full context for every route, because a
  runtime plugin hook may read any context member. Bench A/B: 27.92 µs with
  plugins vs 25.68 µs without. Unlocking that needs plugins to *declare* their
  context requirements (the `responseDefaults` pattern) — see
  `docs/perf-methodology.md` §7.3.
- **The request context no longer spreads an always-undefined `opts.set`.** The
  `IgnexContextImpl` constructor built its header accumulator as
  `{ headers: emptyHeaders(), ...opts.set }`; on the compiled path `opts.set` is
  always `undefined`, so this was a no-op that still walked the spread
  machinery (`copyDataProperties`) on **every request**. The literal is now
  split on `opts.set === undefined`, which is exactly equivalent. Measured by
  instrumenting the compiled artifact (per-call timers, not a sampling
  profile): `createContext` **1,392 → 1,301 ns/call (−91 ns)**, ≈ −0.10 µs per
  request. Also measured and **rejected**: converting the class's 16
  declaration-only fields to `declare` to remove their per-construction
  `[[DefineOwnProperty]]` calls is a *pessimisation* (1,324 ns — 23 ns slower
  than the spread guard alone) because pre-defining the fields fixes the
  object's shape; it also changes `Object.keys(ctx)`. Full per-request cost
  budget in `docs/perf-methodology.md` §7.2.
- **The comparison harness no longer charges a slow query parse to every
  participant except Elysia.** `bench/compare/shared.ts`'s `parseQuery(url: URL)`
  iterated `url.searchParams`; that helper is shared by the `bun`, `ignus`,
  `ignus-native` and `ignus-aot` participants, while Elysia's port escapes it
  because Elysia's router parses the query itself. The replacement splits the
  raw query string, using a fast path that is exactly equivalent (it only runs
  when the query has no `%`/`+`, where `URLSearchParams` decoding is the
  identity) and falling through to the native iterator otherwise; equivalence
  is checked against `URLSearchParams` on 21 cases including malformed input.
  Measured by **instrumenting the compiled artifact** (per-call timers, not a
  sampling profile — `--cpu-prof` inflated the share 3.3×): **1.99 → 0.90 µs
  per call, −0.92 µs per request**. Note the isolated benchmark said this was a
  *regression* (335 ns vs 197 ns) — an operation's hot-loop cost does not predict
  its served cost. `bench:compare:verify` 10/10 and `verify` (1958 tests) pass.
- **The security plugin no longer touches the request URL, and no longer builds
  its HSTS value per response.** `isHttpsRequest` now reads the *listener*
  protocol captured at boot (`getServeBootInfo().protocol`) instead of
  `ctx.req.url.startsWith("https:")`: `req.url` is a lazy native string in Bun,
  and on the `Bun.serve({ routes })` path route matching happens in Rust, so
  nothing has materialised it by the time the handler runs and the first read
  pays the full cost. The `max-age=…; includeSubDomains; preload` value is now a
  boot constant rather than three string concatenations per HTTPS response, and
  with `trustProxy: false` the scheme probe is memoised after the first response
  instead of running on every one (`trustProxy: true` still resolves per
  request, as it must). **No throughput win is claimed:** an A/B against the
  previous code at 15k rps measures **30.68 µs/req vs 30.41 µs/req** pooled over
  6 samples each — a 0.27 µs difference against a ~1.2 µs standard deviation
  (`docs/perf-methodology.md` §7.4). It is kept because the removed work is provably
  gone, and because the hook's remaining cost is now understood: it exists only
  to decorate raw `Response` passthroughs.
- **Compiled servers are 79% smaller and boot 55% faster** (7-route reference
  app: `__server.js` **927 KB → 196 KB**, 24,738 → 5,611 lines; spawn → first
  response **51 ms → 23 ms**). The bundles were carrying subsystems the app
  never used — Ajv + `ajv-formats` + `fast-uri` (~2,500 lines), the whole
  `pino` logging stack including `sonic-boom`, `thread-stream`,
  `@pinojs/redact` and `safe-stable-stringify` (~2,600 lines), and most of the
  `@ignex/native` bridge. The cause was that `packages/{core,native,shared}`
  declared no `sideEffects` hint, so the bundler had to assume any reachable
  module might have import-time side effects and therefore retained it — and
  its imports — even when none of its exports were used. Declaring
  `"sideEffects": false` lets it drop them. Per-request CPU is **unchanged**
  (framework overhead 3.82 µs → 3.90 µs, within noise); this is a size and
  boot-time win, not a throughput one. Verified by `verify`, the 4-server
  contract harness, `smoke`, `smoke:fallback`, `verify:native:route`,
  `verify:aot:rbac` and `check:native:surface`.

### Security

- **Request-guard set (Track A of the hardening R2):** `ctx.redirect` now
  validates the target through `assertSafeRedirectTarget` — `http`/`https` only,
  raw-string checks that never construct `new URL` on hostile input; rejects
  `javascript:`/`data:`/`vbscript:` schemes, protocol-relative `//host`,
  backslash forms, CR/LF injection and `allowExternal` still blocks
  non-http(s). A `trustedHost()` helper validates `Host` with
  port-normalized, case-insensitive comparison. `detectFramingConflict`
  rejects ambiguous `content-length` + `transfer-encoding` requests (400
  `framing-conflict`). `maxHeaderBytes` bounds total header size (431 +
  `x-ignex-reason: header-too-large`).
- **Job-store claims are serialized per instance** — concurrent `claim()`
  calls on a fresh-read backend (file/sqlite/redis) previously read the same
  pre-commit snapshot and handed the SAME job to every claimer (the in-memory
  driver masked it by aliasing shared references). All seven store mutations
  now chain behind the previous one's commit, closing the double-claim window.
- **`SELECTION` is deep-frozen** (`@ignex/native`) — runtime writes now throw
  (strict) or no-op (sloppy); the read-only dispatch table is enforced, not
  documented.
- **Compiler writes nothing on a failed build** — a malformed route used to
  strand precompiled validators/serializers, spec, client and bundle in
  `outDir` before throwing; precompile/artifacts/link stages are now gated on
  `hasErrors`.

### Fixed

- **WebSocket in-flight cap no longer leaks on close.** `createWSHandler` tracked
  a single route-wide counter incremented per message and only decremented when
  a handler settled, so a wedged (never-settling) handler pinned the cap and
  1013-closed every later socket on the route. Slots are now tracked per socket
  and released on `close` (idempotent against a late settle). Regression:
  `packages/core/test/ws-limits.test.ts`.
- **Durable job queue ticks cannot overlap.** A tick slower than `pollIntervalMs`
  could run concurrently with the next, so two ticks could jointly claim beyond
  `concurrency` and double-heartbeat leases; a `ticking` guard serializes them.
  Regression: `packages/core/test/jobs-durable.test.ts`.
- **Cancelled SSE streams release their timers.** The debug revision stream only
  cleared its poll/beat intervals from the request-abort listener, so a runtime
  `cancel()` left both ticking forever; the stream now implements `cancel()`.
  Regression: `packages/core/test/debug-server.test.ts`.
- **Rolling sessions write once per request.** The rolling middleware called
  `touch()` (which persists) and then persisted again, doubling the store write
  and the `Set-Cookie` work; it now extends the expiry and persists once.
- **Proxy requests release their fallback timeout and log upstream failures.**
  The no-`AbortSignal.timeout` path armed a timer that was never cleared on
  success (and was not unref'd), and a failed upstream returned a bare 502 with
  the underlying error discarded.
- **The durable observatory never blocks the request path with sqlite.** The
  size-triggered flush now defers off the finalize turn, row counts are memoized
  instead of running three `COUNT(*)` scans per `/api/meta`, and an already-
  finalized trace is no longer stored/metricized a second time.
- **Removed dead branches and no-op lines** (`void head` / `void data` /
  `void labels`, an unreachable `rolling && !isNew` branch in the session
  middleware, and an unreachable Prometheus series fallback), and **removed the
  unreferenced `runInfo` export** while adding coverage for the previously
  untested `FAULT_ORIGINS` / `FAULT_KINDS` / `statusForOrigin`, `envFloat` /
  `envSecret` and `authGuard` / `optionalAuthPlugin`.
- **Timers no longer keep the process alive**: the debug NATS keepalive/reconnect
  timers, the legacy cron matcher and the retry backoff are unref'd, the debug UI
  stream releases a pending backoff wait on close, and the NATS reader slices its
  buffer once per chunk instead of once per line.
- **Per-request work hoisted off the hot path**: static-app and upload regexes
  are compiled once, `safeJoin` resolves its root once, and the debug body
  preview streams up to its cap instead of buffering the whole body.
- **Duplicated helpers replaced with one implementation**: `escapeLabel`,
  `LEVEL_RANK`, `unwrapExpression` (was three compiler copies), the shared
  `identity` / `isRecord`, and a single `STOP_DEADLINE_MS`; the native
  request-frame flag is now written from its declared constant.

- **Flaky `observability` heap-growth fixture.** The leak-analysis test built its
  sample series with a `Date.now()` per sample, so ±ms jitter decided whether the
  trailing 10-minute window kept 11 samples (60 MiB growth) or 10 (54 MiB).
  Critical requires growth ≥ 25% of the window's starting heap, so that
  one-sample flip straddled the bound (55 MiB) and failed the ubuntu CI lane
  while passing on macOS/Windows and locally. The fixture now captures one base
  clock for the series and starts the 6 MiB/min case at 20 MiB, leaving 54–66 MiB
  of growth against 48–52 MiB required for any ±1-sample slice. Test-only —
  `analyzeSamples` thresholds are unchanged.

- **Specialized-context routes now emit the plugin layer's declared members.**
  A route on the usage-specialized tier used to emit only the members its own
  handler referenced; a declarable plugin layer (`cors`/`security`) ran its
  fused hooks against that context, so a lean route reading only `ctx.json`
  handed `cors.onRequest` `ctx.headers === undefined` — `TypeError` → 500 on
  every request to an otherwise-lean app. The emitted ctx is now the
  ROUTE ∪ PLUGIN-LAYER usage union (`mergeContextUsage` in codegen), pinned by
  the `plugin-specialized-members` tests and the always-Bun
  `verify:aot:plugin-specialized` gate. `COMPILER_CACHE_VERSION` bumped to 0.9.22.

- **App static response headers now reach every passthrough path.** `server.headers`
  plus plugin `responseDefaults` were baked only into `__withBody`-constructed
  replies; raw `Response` passthroughs (e.g. `ctx.sendFile`, a direct
  `Response.json`), the 404/405 fallback, the OPTIONS preflight, error responses
  and pre-handler short-circuits missed them (Bun 1.4.2 silently ignores
  `Bun.serve({ headers })`, so there is no runtime sink). The compiled server now
  runs `__decorateWithDefaults` over those paths: it fills only the missing
  defaults in place and marks the response decorated, so the hot success path
  pays a single `WeakSet` probe and no per-header merge (and an app with no
  static defaults const-folds the call away). `COMPILER_CACHE_VERSION`
  0.9.19 → 0.9.20.
- **The comparison benchmark credited Elysia for work it was not doing, which is
  why it appeared faster than `ignus-aot`.** The load generator sends no
  forwarded header, so `bun`'s port (`getClientIp` → `srv.requestIP(req)`) and
  the ignus ports (`ctx.ip` → `readSocketIp`) both paid a ~3.4 µs/request native
  peer-address lookup, while Elysia's port read the forwarded headers and fell
  back to the literal `"127.0.0.1"` — never calling `requestIP()` at all. On
  loopback both strategies return `127.0.0.1`, so the responses were
  byte-identical; only the cost differed. `elysia-server.ts` now resolves through
  the same shared `getClientIp(request, server)` helper as every other
  participant. The contract harness passes **45/45 byte-identical**, confirming
  no observable change. Two independent runs now put `ignus-aot` ahead of Elysia
  (run 2: 33.51 vs 35.79 µs/request, with ignus-aot faster in all five
  alternating rounds). This is a **measurement correction, not a framework
  speedup** — the ratio to raw Bun is unchanged at ~1.22–1.29x
  (`docs/perf-methodology.md` §7.4).
- **`trustProxy: true` was silently ignored by `ctx.ip` — it reported the proxy's
  address instead of the client's.** The getter resolved the socket address via
  `readSocketIp`/`server.requestIP()` **first** and returned it if it was defined,
  which it is on essentially every request; the forwarded-header branch below it
  was therefore **unreachable dead code**. Any app that enabled `trustProxy` got
  the reverse proxy's IP for every IP-keyed feature — rate limiting, logging,
  allow-lists — which is precisely the deployment that opted in. The order is now
  header-first when `trustProxy` is set, socket-second, and the behaviour is
  pinned: `trustProxy: true` + `x-forwarded-for: 203.0.113.7` yields `203.0.113.7`,
  while `trustProxy: false` still yields the socket address (a client-supplied
  header is never trusted). This is also the cheaper order for a proxied
  deployment: it skips a native peer-address lookup measured at **~3.4 µs per
  request** in situ (`docs/perf-methodology.md` §7.4).
- **A/B build variants under `bench/compare/servers/*/dist-*/` are no longer
  linted.** The `.gitignore` `dist` / `dist/` rules match a directory named
  *exactly* `dist`, so variant builds (`dist-a`, `dist-abl`, …) were neither
  ignored nor untracked-but-invisible — `oxlint` walked their generated
  `__server.js` and failed `verify` on minified-variable warnings, and
  `git add -A` would have committed the artifacts. Added
  `bench/compare/servers/*/dist-*/`.
- **The comparison benchmark was measuring its own load generator, not the
  servers — by a factor of ~34×.** `bench/compare` reported ~1,030 rps with
  p75–p99 latencies of 4–9 SECONDS for `bun`, `elysia` and `ignus` alike; the
  tell was that all three were *identical*, percentiles included. The
  concurrency gate awaited `Promise.race(activeSet)` while at capacity, which is
  O(in-flight) per completed request — at `maxConcurrent = 10_000` that is 10k
  reaction registrations for every response. Same server, same 8 s, same
  ceiling: **1,811 rps (old gate) → 23,608 rps (O(1) counter gate)**. The
  generator is now sharded across processes (one Bun process cannot drive a
  modern server on loopback), per-request latency histograms are merged across
  shards, and the scenarios' `maxConcurrent` ceilings were retuned to realistic
  in-flight **request** counts (the old values up to 10,000 were compensating
  for the broken gate and collapsed throughput). Reported 03-stress peak went
  from **1,044 → ~36k rps** (ignus-aot), and the participants now separate
  instead of tying.
- **Comparison reports gained a per-phase throughput table, and the run-average
  RPS is no longer the headline.** Each phase now reports its target, requests,
  achieved rps, `client-limited` flag, and its own p50/p95/p99/max; a new
  **Peak sustained RPS** field (best *unpaced* phase) is the capacity number.
  Previously a single run-wide average hid the unpaced phase behind the ramps,
  and a phase the *generator* could not keep up with was indistinguishable from
  a slow server.
- **`packages/app/builder.ts` had a comment saying `nativeRoutes` is OFF with
  `nativeRoutes: true` in the code.** The comment documents the measured best
  (+4–8% for the fallback path with castrum 0.9.6 on this app's small routes),
  so the flag was silently costing production throughput; the bench participant
  was also relying on the compiler default and measuring a configuration the
  framework does not ship. Both now set `nativeRoutes: false` (+2.4% measured on
  the AOT bench participant).
- **`check-compare-gate.ts` formatted every p50 as if it were in seconds**
  (`p50 * 1000`), showing "337.4ms" for a 0.337 ms value. The report's unit is
  milliseconds; the display no longer inflates by 1000×.

### Changed

- **`bench:compare` env controls**: `HTTP_WORKERS` (generator processes,
  default auto), `HTTP_WARMUP_SEC` (unpaced warm-up excluded from stats, default
  2), `HTTP_MAX_CONCURRENT` (override every scenario ceiling). See
  `docs/comparison-bench.md`.
- **03-stress is now declared as a known ignus-aot loss in the compare gate**
  (tolerance 1.35 against a measured x1.28). This is a *newly visible* gap, not
  a new regression: while the generator was client-capped at ~1,030 rps both
  servers sat far below saturation and the scenario read as parity. ignus-aot is
  within ~5% of Elysia at low rates but loses ~20% of saturated throughput —
  a real per-request-CPU-under-concurrency item to track, recorded in
  `docs/perf-methodology.md`.
- **castrum 0.9.6 adoption — the recent Rust improvements are now actually in
  use.** The workspace install (`packages/native/package.json` → `^0.9.6`) and
  both CI pins (`ci.yml`/`nightly.yml` `CASTRUM_REF` = the v0.9.6 tag
  `fadc8af3`) moved off the 0.9.4-era build. v0.9.6 ships the single-pass native
  route parser (2.4× on the escape-heavy payload), the JS-compatible form
  decoder (0.9.5 — `nativeQueryDecodeMatchesJs()` now passes, so `queryPairs`
  genuinely runs native past the 512B gate instead of degrading to JS), and the
  NUL-safe byte-input validators. It also builds from source again (sha2
  realigned on digest 0.10), so the CI pin no longer needs the "last buildable
  commit" dance.
- **String validators no longer truncate at an embedded NUL.** The C-ABI
  bindings used the `cstring` ARG for `validateEmail`/`Uuid`/`Ipv4`/`Ipv6`, and
  `cstring` is NUL-terminated — so `validateEmail("a@b.com\0<script>")`
  returned TRUE. The bindings now use castrum 0.9.6's byte-exact `*_bytes`
  `(ptr,len)` symbols (also faster: castrum measured email 236→110 ns, uuid
  153→50 ns, ipv4 118→37 ns). `validation.ts` has one bytes-in contract for both
  transports now; a `hardening.test.ts` regression and a raw-ffi NUL check in
  `verify:native:ffi` lock it.
- **`AcceptNegotiator.negotiate` was bound to the wrong C-ABI signature — the
  macOS parity lane was right to fail.** castrum's
  `castrum_accept_negotiator_negotiate` takes `(inner, header_ptr, header_len)`,
  but ignex bound it as `(u64, cstring)`, leaving the length register
  uninitialized so the native side read `header_len` bytes past the string.
  Linux happened to land a benign value (passing there); macOS returned a bogus
  no-match answer (`AcceptNegotiator.negotiate no-match`). The binding now
  passes a real `(ptr,len)` pair. (The `_server` sibling really is `cstring`.)
- **The long compare-bench soak no longer runs on the nightly schedule.** It
  needs ~75 min of runner time (`05-soak` 600 s + `18-json-validation-soak`
  300 s, each across all 5 participants), which is far too much to spend on
  shared runners daily. It is now opt-in behind the `run_soak`
  `workflow_dispatch` input (default off); run `bun run bench:compare:soak`
  locally for a sustained soak.
- **Performance campaign: native route stack, SELECTION drift, and the ingress
  hot path** (measurement runbook: `docs/perf-methodology.md`).
  - **`nativeRoutes` is off again** — the emitted per-route
    `createNativeRoute` preludes paid a per-request dispatch (~13% CPU) while
    still falling back to JS for the work, so the compiled server stopped
    emitting them. Re-enable once the route surface lands.
  - **`createSchemaValidator` / `aeadEncrypt` were running the *slower*
    implementation.** Both are now pinned to JS by measurement
    (`MEASURED_JS_WINS`): precompiled Ajv beats the native schema validator at
    every size (0.08× probe; 4.15× faster at 568B), and AEAD loses at
    64B/512B/4KB (0.76×/0.69×/0.30×).
  - **Native ingress pre-flight ran for requests it could never decide.**
    `nativePreflight`'s `skipWhenSafe` now also skips when the pipeline has
    nothing to decide (no rate limit, no body/schema work, no proxy trust) and
    the `Origin` is allowed — 21.3µs → 17.9µs (−16.2%).
  - **`verify:native:ffi` had been failing** since that SELECTION pin (it
    asserted a non-null native schema validator); it now asserts the pin *and*
    exercises the raw C-ABI path — 80/80 checks green.
- **`queryPairs` now runs natively past 512B — after fixing the root cause in
  castrum (0.9.5).** The packed parser was measured 1.17–1.22× FASTER than pure
  JS past ~589B, but it THREW `query: parse failed` on malformed escapes
  (17,496 of 20,011 fuzzed inputs) and decoded invalid UTF-8 lossily, where JS
  `decodeURIComponent` throws and the fallback returns the segment raw — i.e.
  selecting it would have turned a bad query string into a 500. Fixed at the
  source: castrum's shared form decoder now implements the JS contract in ONE
  place (per component; raw segment on a malformed escape or a non-UTF-8 result;
  `simdutf8` validity), the native route stack delegates to it instead of
  keeping a duplicate, and the query→JSON path no longer answers 400 where JS
  answers 200. Verified with **400,520 differential comparisons** against the JS
  fallback: 0 throws, 0 mismatches. Here, `queryPairs` is bound to native behind
  a decoder-compatibility probe (`src/decode-compat.ts`) plus the measured size
  gate (512B), so an addon predating 0.9.5 degrades to exactly the previous JS
  behaviour instead of throwing (the workspace now installs 0.9.6, where the
  probe passes and `queryPairs` runs native).
- **`aeadEncrypt` now runs on the C-ABI (1.5–2× per-request crypto).** The op
  was pinned to JS by `MEASURED_JS_WINS` from an addon-transport measurement
  (0.76×/0.69×/0.30×). Re-measured per transport: the addon (NAPI) transport
  does lose (0.86–0.93×), but the **C-ABI wins** — 2.02× @64B, 1.94× @79B,
  1.73× @512B, 1.64× @4KB (ciphertext-identical). The pin now applies only to
  addon/Node runtimes; `FFI_WINS` binds it to native on Bun. Session and token
  encryption is a per-request path, so this is one of the larger wins in the
  campaign.
- **The selection audit can no longer misjudge a transport.**
  `scripts/bench-native.ts` drives the addon (napi) handle but compared its
  medians with `effectiveImplFor(op)`, which folds in C-ABI-only overrides —
  that is how the near-parity `aeadEncrypt` row produced a bogus MISMATCH. It
  now audits against the static table (what the measured transport actually
  applies) and prints the C-ABI-only overrides separately for
  `verify:native:ffi` to own.
- **Three selection defects fixed (all found by sweeping the C-ABI, which the
  addon-only audit cannot see).**
  - **EdDSA JWT never used its Rust implementation.** `PINNED_NATIVE` lists
    `jwtSignEdDsa`/`jwtVerifyEdDsa`, but napi exports the ops as
    `jwtSignEddsa`/`jwtVerifyEddsa`; the symbol check therefore never matched and
    both ops fell back to JS. Measured cost: sign **1.80×**, verify **1.45×** on
    every RBAC token. Fixed with an explicit op→export alias map.
  - **`crc32` was pinned to Bun's builtin on every transport.** That is correct on
    the addon (napi) transport (Bun 36.7 ns vs addon 202 ns) but wrong on the
    C-ABI, where the Rust SIMD crc32 does **19.2 ns (1.9×)** — verified on both
    the baseline and the x86-64-v3 build. It now sits in `BUN_WINS` *and*
    `FFI_WINS`, the same dual membership `hmacSha256`/`randomToken` use.
  - **`validateUuid` now uses the C-ABI validator** (36.6 ns vs 41.2 ns JS, 1.13×
    on varied input). `validateEmail` and `validateIpv4` deliberately stay JS:
    measured, the C-ABI `cstring` round-trip costs more than the JS regex
    (email 139 ns vs 38.8 ns, ipv4 64.1 ns vs 36.7 ns).
- **`verify:native:ffi` now checks handle lifetimes.** It compiles and destroys
  40,000 route handles in two phases and compares the RSS growth of each: a
  per-handle leak grows linearly, allocator retention does not. Current state:
  phase 1 **4.0 MB** → phase 2 **0.5 MB** (steady state), 227 checks total.
- **`server.h2` now actually enables HTTP/2.** Bun ≥1.4.1 accepts the
  `http2` option in `Bun.serve` — the old `h2` key was silently ignored, so
  the config knob was a no-op. Both the AOT bootstrap and interpreted
  `createApp().serve()` now map `server.h2` (alias `server.http2`) to Bun's
  `http2: true`, gated to TLS (ALPN — h2 clients get HTTP/2, the rest
  HTTP/1.1).
- **Scaffold console URLs reflect plain HTTP.** Plugin boot logs (debugbar,
  openapi) now derive their origin from the resolved serve protocol instead of
  guessing `https` from `NODE_ENV`, so a `server.https: false` app logs
  `http://…` everywhere — in the compiled server and the interpreted
  `createApp().serve()` path alike.
- **`ignex event bus` output now compiles and runs out of the box** (DX
  dogfood findings):
  - Scaffolds the wire contract (`src/realtime.ts`), a pre-wired
    `src/realtime.plugin.ts` (`novaPlugin` with the events layer + generated
    `bindings`), the typed facade re-export (`src/lib/events.ts`), the publish
    route, and a consumer whose `on()` no longer returns `off` (the global
    `on` returns `void`) — the previous scaffold failed `tsc` and 500'd at
    runtime (`no events hub bound`, `unknown event`).
  - `ignex event bus` now also adds `.ignex/sdk` to the app's `tsconfig`
    `include` and generates the local realtime SDK immediately.
  - `--features sse` route template fixed: `sse()` takes the generator, not a
    thunk (the scaffolded route previously failed typecheck).
  - Scaffold `biome.json` uses the Biome 2.x `assist` shape (the old
    `organizeImports` top-level key made `biome check` error on every new app).
- **`ignex build` regenerates the local realtime SDK before compiling**
  (`writeRealtimeSdk` — realtime-only codegen that needs no prior build
  artifacts). The compiled server imports the generated wire stack, so a
  build that ran before `ignex sdk` used to embed a STALE wire stack and
  frames decoded silently wrong (observed: string fields coming back empty);
  `ignex dev` inherits the fix via `buildProject`.

### Added

- **`reusePort` can be enabled with `IGNEX_REUSE_PORT=1`** on top of the existing
  `reusePort` build option and `server.reusePort` app-config setting (precedence:
  build option > app config > env). `SO_REUSEPORT` still only helps with N
  processes behind the same port — a single process gains nothing. Documented in
  `docs/deployment.md` §3.
- **Off-thread task runtime bridge (`createTaskRuntime`)** — castrum 0.9.6's
  "castrum Tasks" (PBKDF2/Argon2id verification, gzip/brotli) is now exposed
  through `@ignex/native` (`backend.tasks.createTaskRuntime`). The async factory
  prefers castrum's native Rust pool and otherwise returns a synchronous pure-TS
  runtime with byte-identical output; `isNativeTaskRuntime(runtime)` /
  `stats().threads` identifies which one you got. Importing it never throws.
- **`docs/perf-methodology.md` — the measurement runbook** (so the mechanics
  never have to be re-derived): the three-level ladder (in-crate Rust → C-ABI →
  server), the noise mechanics (interleaved A/B with a rotating lead,
  `Bun.nanoseconds()` instead of `performance.now()`, median + min + p95 + CV%),
  the pitfalls that produced wrong conclusions here (a concurrent `cargo build`
  inflating every number ~3× including the JS baseline, an unmeasured unhappy
  path costing 15%), and the numbers to expect.
- **`ignex create` asks for HTTPS + HTTP/2, HTTPS, or HTTP.** The wizard
  gains a `Protocol` question (`https` default; `--protocol https2` adds
  HTTP/2 over TLS, `--protocol http` opts into plain HTTP/1) and the
  generated `src/app.config.ts` types its `server` export with the new public
  `ServerConfig` interface from `@ignex/core`, so every server knob is
  discoverable and type-checked. The `openapi()` plugin also logs its
  docs/spec URLs at boot (`[ignex] openapi: <origin>/openapi — …`).
- **Extendable global app logger in the scaffold.** The `logger` feature now
  ships `src/lib/logger.ts` — an app-facing `log` facade importable from any
  route/hook/model/service, backed by `@ignex/core`'s `createAppLogger()`:
  variadic and type-aware (`log.info("order", 42, { orderId })` — plain
  objects become structured fields, `Error`s attach under `err`), pretty
  ANSI output in development vs. pino JSON in production, `child()` scoping,
  an injectable pino logger, and tree-shaken out of the compiled server when
  nothing imports it. Level comes from the validated `LOG_LEVEL` env.
- **Typed server-side realtime facade** in the generated SDK
  (`realtime/server.ts`): `emit`/`emitToUser`/`emitToGroup`/`emitToClient`/
  `emitToTopic`/`on`/`once`/`off` typed against the app's events — no more
  `as never` casts for custom event names in routes/jobs/plugins. Re-exported
  from the package barrel and from the scaffolded `src/lib/events.ts`.
- **Realtime events separate SENDING from RECEIVING.** `src/realtime.ts`
  accepts optional `clientToServer` / `serverToClient` event-name lists over
  the shared `events` registry (absent list = every event flows both ways, so
  existing undirected contracts are unchanged). The generated SDK enforces the
  split at the type level — server `on`/`once`/`off` only accept
  `clientToServer` events, server `emit*` and `ctx.emit*` only
  `serverToClient` events, and the generated client mirrors it
  (`client.send` → client→server, `client.on` → server→client) via new
  `ClientToServerEventName` / `ServerToClientEventName` aliases — so event
  autocomplete and payload types never mix directions.
- **Handler `ctx` in the generated realtime facade is app-typed.** The `ctx`
  passed to `on()` no longer exposes nova's built-in market-data registry: its
  reply helpers (`ctx.emit`, `ctx.emitToClient`, `ctx.emitToUser`, …) are typed
  against the app's own server→client events, so autocomplete never offers
  `quote`/`trade`/`portfolio` demo events that don't exist in the app.
- **`novaPlugin` enables the events layer by default** (`events: {}` unless
  overridden) and exposes the events hub on the typed plugin surface
  (`plugin.server.events`), removing the "no events hub bound" footgun.
- `compiler/sdk` exports `writeRealtimeSdk` (+ `realtimeInputOf`) for
  realtime-only SDK generation without build artifacts.
- **Backend event consumers auto-register.** `ignex event bus <name>` now
  scaffolds its example consumer into the conventional `src/realtime/consumers/`
  dir (default `realtimeConsumersDir`) as a module default-exporting
  `register()`; the compiled server imports every module there and calls
  `register()` right after the plugin-init loop (guarded on a `nova` plugin
  being present), so receiving events in the backend needs no manual
  post-`realtimePlugin` plugin or ordering — the scaffolded consumer is no
  longer a hand-wired `start…Consumers()` module under `src/modules/events/`.
- **`ignex event bus` is now interactive and additive.** Instead of blindly
  scaffolding the full stack on every run, the wizard asks what to generate
  (consumer-only, consumer + publish route, or publish route only — with
  optimized defaults: full stack on a fresh app, consumer on an existing
  contract) and always asks for the event name. When `src/realtime.ts`
  already exists, a new event is **merged into the existing contract**
  (`cli/utils/realtime-merge.ts`) rather than skipped/overwritten — a second
  run no longer leaves a consumer or emit route referencing an event the
  typed facade doesn't know (the `TS2345` drift seen when scaffolding a
  second bus into an app that already declared an event).
- **Debugbar Events panel: realtime (WS) traffic joined the event buffer**
  (`@ignex/core`). The Events view is now a **unified buffer** that
  interleaves NATS pub/sub rows and the nova transport's trace rows, so you
  can see what the app **sent** (server→client emits/publishes) and what it
  **received** (frames from a WS client, a remote instance, or the NATS
  bridge) side by side in one place:
  - Every row shows an in/out direction pill, a source tag (NATS/NOVA), the
    precise kind (`publish`/`emit`/`client`/`remote`/`bridge`), the wire
    event name + → target key, byte size and a payload preview; stat cards
    are per source, filtering covers both sources, and `✕ clear buffer` drops
    both the NATS rows and the nova trace ring (`GET /api/events` +
    `POST /api/events/clear`).
  - Wire it with `debugbar({ data: { nova: () => nova.server } })` next to
    your `novaPlugin`, and `novaPlugin({ trace: { capturePayloadChars } })` to
    get payload previews (the panel surfaces a hint when capture is off). See
    `docs/debugbar.md`.
- **Debugbar Events panel: fire realtime events manually for testing**
  (`@ignex/core`). The view gains an **Emit realtime event (nova)** composer
  next to the NATS publish composer — type a wire event name + JSON payload
  (optionally a `user:u-42` / `group:` / `topic:` / `client:` target) and
  `POST /api/nova/events/emit` routes it through the nova events hub, so
  **server-side consumers AND subscribed clients receive it** (a broadcast
  emit, or targeted). Unregistered names surface the hub error back in the
  composer. Same dev-only lifecycle as the rest of the debugbar: the new
  endpoint + UI live inside the debugbar's serving graph, which a
  production-shaped build eliminates (the compiled-server tests now assert the
  production artifact contains no `nova/events/emit` / event-buffer code).

### Changed

- **The native route stack now beats pure JS on parse-heavy requests** —
  0.80× → **1.20×** for 60 params + 30 cookies, after the castrum one-streaming-
  pass route rewrite (9,494 → 3,998 ns in-crate) plus the decode fast path. It
  still loses on trivial payloads (0.22× at 3 params, 0.09× empty): native wins
  where parse work dominates, which is a payload-size decision, not a flag.
- **Native pair decoding is 1.48× faster** (`readPairsSection`): an ASCII fast
  path decodes the whole pair region once and slices by byte offset instead of
  one engine read per string (11.2µs → 7.6µs for 90 pairs). ASCII is a
  correctness gate, not a heuristic — with every byte < 0x80 one byte is
  exactly one UTF-16 code unit — and the non-ASCII path keeps the original
  single-pass loop (measured 0.99×: no regression).
- **CLI remapped onto a typed, modern dispatch core** (`@ignex/cli`).
  Every command is now a citty (`defineCommand`) definition with a typed
  `argsDef` — one source of truth for parsing, `--help` rendering, and shell
  completions — instead of hand-rolled `node:util` parseArgs call sites:
  - **Typed args everywhere** — `parseArgs<typeof argsDef>` gives each
    command correctly-typed parsed values (flags, positionals, kebab/camel
    aliases), and citty's native `--no-` negation replaced the old literal
    `no-spawn`/`no-install` key hacks (`dev --no-spawn`, `create --no-git`,
    `ops --no-mongo`, `ops --no-replica`).
  - **Help that can't drift** — root help is a branded, grouped command
    table from a single registry (`commands/registry.ts`); per-command help
    is citty's usage rendered from the same typed args plus a curated
    EXAMPLES section. Unknown commands get "did you mean" typo recovery.
  - **Completions rebuilt on the args definitions** — `utils/completion.ts`
    derives flags and enumerable values (`valueHint`, `--features`, methods,
    hook stages, ops targets) from the typed args, replacing the old
    help-text regex scraping; the hidden `_complete` backend is dispatched
    through the same citty app.
  - **Lazy loading preserved** — `commands/loaders.ts` dynamic-imports each
    command, so `ignex` boots without pulling compiler/core/mcp stacks.
  - All commands keep their legacy `runX(argv)` entry points (tests and
    internal delegations), and `ignex dev --open` now actually opens the
    browser once the spawned server answers.
- **Debugbar: the dashboard is now a prebuilt signal-based SPA with a live
  SSE stream** (`@ignex/core`). Same panels, same endpoints, same
  zero-dependency posture — rebuilt for maintainability, UX and speed:
  - **SPA source instead of embedded strings** — the dashboard moved from a
    1,401-line JS string + 606-line CSS string inside `debug/dashboard-*.ts`
    to real SolidJS + Tailwind modules under `packages/core/src/debug/ui/`
    (one JSX component per panel behind a hash router, shared widgets, and a
    keyed-identity merge that keeps `<For>` rows stable across live bumps —
    Solid's fine-grained reactivity means a new trace inserts one `<tr>`, not
    an innerHTML diff). The design system is a Tailwind input (`ui/styles.css`:
    token palette switched by `data-theme` + `@theme` utility mappings).
    Bundled AOT by `scripts/gen-debug-ui.ts` (babel-preset-solid +
    @babel/preset-typescript → `@tailwindcss/cli` → `Bun.build`) into the
    committed content-hashed `dashboard-client.gen.ts`; CI staleness gate
    (`check:debug-ui`, part of `verify:quick`) keeps sources and artifact in
    sync. Packages remain source-only with no runtime build step.
  - **Live updates replace blind polling** — a Server-Sent-Events revision
    stream (`GET /api/stream`, authenticated via single-use short-TTL tickets
    from `POST /api/stream/ticket`) pushes per-domain mutation counters so an
    open dashboard refetches only what changed; a new trace inserts one keyed
    table row instead of rebuilding whole views (fine-grained DOM bindings,
    no innerHTML diffing). Automatic fallback to 5 s polling. Store/log/NATS
    classes accept an optional `onNotify` hook that feeds the counters.
  - **Serving layer decomposed** — the 1,445-line plugin is now a composition
    root over `debug/server/`: `auth.ts` (constant-time token gate + page
    handshake), `assets.ts` (precomputed shell under a strict CSP —
    `default-src 'none'` — and content-hash ETags so reloads revalidate with
    304s), `endpoints.ts` (ONE declarative endpoint table driving both AOT
    dispatch and interpreted router registration — the previously
    hand-duplicated route list cannot drift anymore), and domain handler
    modules. The plugin file itself shrank to options + lifecycle.
  - **UX** — every panel deep-links (`#/requests/<id>/waterfall`, …), the
    browser back button works, detail links resolve live-ring traces first
    then persisted history (bookmarks survive restarts).
  - Endpoint contract is unchanged (the MCP debugger needs no changes); new
    additions are only the two stream endpoints. See docs/debugbar.md.
- **`ignex build` is production-shaped by default** (`@ignex/cli`,
  `@ignex/compiler`). The deploy-artifact command now sets the compiler's new
  explicit `production: true` option unless `--dev` is passed, so a production
  artifact no longer depends on the build shell exporting `NODE_ENV=production`:
  - the debugbar dashboard, observatory stack and per-request tracing
    instrumentation are eliminated at build time, every AOT optimization the
    debugbar would have disabled stays on, and `globalThis.__IGNEX_PROD_BUILD`
    is baked into the artifact — launching it with `NODE_ENV` unset cannot
    re-enable dev tooling;
  - the TLS policy is baked from the build shape: prod-shaped artifacts never
    auto-generate dev certificates (mkcert/openssl) — they warn and fall back
    to HTTP/1 like any other production process;
  - the dev build-error overlay marker probe is const-folded out of
    prod-shaped artifacts (previously an unmatched-route fs probe when
    launched without `NODE_ENV`);
  - `exposeErrorDetails` now defaults to `false` under any production shape
    (`production`, `compile`, or `NODE_ENV=production`) — an artifact built in
    a shell without `NODE_ENV` no longer ships error details to clients. An
    explicit option still wins.
  `IGNEX_DEBUG=1` at build time keeps the toolbar inside an otherwise
  production-shaped build; `--dev` emits a dev-shaped artifact (warned).
  Config-driven builds can set `production: true` directly. Cache fingerprint
  includes the new option; `COMPILER_CACHE_VERSION` bumped.

### Added

- **Observatory: the debugger becomes a full introspection tool** (`@ignex/core`
  debugbar + `@ignex/mcp`). On top of the request waterfall/replay, the
  debugbar now ships five new panels and APIs:
  - **Structured logs** — `ctx.debug.log(level, message, attrs)` /
    `debugLog()` (ALS-correlated to the active request trace) plus opt-out
    console mirroring; level/text/time/trace filters at `GET /api/logs`.
  - **Local SQLite persistence** (`persist.ts`, via the existing
    `bun:sqlite` loader — zero new dependencies): finalized traces, spans,
    logs and system samples batch-write (1s flush) to a WAL-mode db at
    `.ignex/observatory.db` with 7-day/100k-row retention pruning. History
    survives restarts — `GET /api/history` (+ `/api/history/:id`
    reconstruction) powers post-mortems; `debugbar({ persist })` tunes or
    disables it.
  - **Metrics + Prometheus/Grafana** (`metrics.ts`) — per-route
    request/error counters, status families and duration histograms with
    p50/p95/p99 estimates, system gauges fed by a new
    `SystemProfiler({ onSample })` hook; JSON snapshot at `GET /api/metrics`
    and standard text exposition at `GET /api/metrics/prometheus`
    (`ignex_http_requests_total{route}`, `ignex_http_request_duration_ms_*`,
    …) so any Prometheus scraper/Grafana board can consume ignex directly.
  - **Leak diagnostics** (`leaks.ts`) — pure analyzer over profiler samples:
    heap/RSS least-squares growth trends gated by R² (warning ≥0.5
    MiB/min → critical ≥4), event-loop p95 saturation and never-draining
    in-flight requests; every finding carries measured evidence +
    recommendation. Served at `GET /api/diagnostics`; `POST
    /api/diagnostics/gc` forces a collection and reports freed MiB.
  - **App-state snapshot** (`state.ts`) — runtime/memory facts,
    env-var NAMES (values never exposed), route/plugin inventory and
    feature flags at `GET /api/state`.
  -   Dashboard gains Logs / History / Metrics / Diagnostics / State views
    (keys `0–9`, pausable live refresh); MCP adds `debug-logs`,
    `debug-metrics` (`format: prometheus`), `debug-diagnostics` (`gc`),
    `debug-state` and `debug-history`; `ai/summary` now embeds an
    `observatory` block (verdict, recent warnings, persist state).
  Docs: `docs/debugbar.md` (observatory sections).
- **KT page becomes a real onboarding doc** (`@ignex/core` debugbar). The
  knowledge-transfer page now answers "where is everything and what does this
  app actually do" for a new developer (human or agent):
  - **Where things live** — conventional app directories (`src/routes`,
    `src/models`, `src/middleware`, `src/hooks`, `src/views`, `src/config`,
    `src/lib`, db folders) are probed on disk and listed with their contents
    and purpose, plus the route-file conventions.
  - **Documentation inventory** — every markdown doc in the repo with its
    title (extracted from the first heading; README first). Scan roots are
    configurable via `debugbar({ docsPaths })` (default `["docs", "."]`),
    rooted at the new `projectRoot` option.
  - **Database activity** — all `db` spans across the retained request traces
    aggregated into normalized statement patterns (literals → `?`) with
    action verb, table, call count, total time and the routes that ran them:
    what each route *actually* does to the database, per request window.
  - New exports: `summarizeDbActivity`, `scanProjectAreas`,
    `scanDocsInventory`; `AppKnowledge` grows `areas`, `docs`, `dbActions`;
    `buildAppKnowledge` accepts a `traces` input (the debugbar plugin feeds
    its trace store automatically).
- **Dashboard UX polish pass** (`@ignex/core` debugbar): the SPA is restyled
  for long sessions — layered background wash, glassy sticky top bar, sticky
  table headers under it, hover row accents with a left indicator stripe,
  tabular numerals, lifted stat cards, gradient primary buttons, thin
  scrollbars, `focus-visible` rings, refined empty states and a one-shot
  flash on freshly-arrived trace rows. The KT view is now rendered from the
  structured knowledge JSON as a real product surface (hero band + runtime
  chips, stat strip, project-map card grid with click-to-copy paths, request
  stage pipeline, verb-badged DB activity table with call bars and route
  chips, docs inventory, SDK card) with markdown fallback for older payloads.
  Docs: `docs/debugbar.md` (KT section).
- **Wire-level MongoDB capture** (`@ignex/core/debug`): new
  `instrumentMongoClient(client)` hooks the driver's command monitor so every
  actual round-trip inside a traced request is recorded as a `db` span with
  WHAT WAS SENT (full wire command: filter/projection/documents), WHAT WAS
  RECEIVED (reply preview) and the driver-reported duration — independent of
  ORM-level instrumentation. Commands fired inside an open `db` span nest
  under it (`find app.gigs` beneath the logical `gigs.find`); nested db spans
  are excluded from the per-request `dbCount`/`dbTimeMs` aggregates so totals
  stay truthful. Enable before connections open — pooled connections snapshot
  the flag at construction. `debugQuery()`/`ctx.debug.query()` now also
  record non-array payloads (object filter/options documents) verbatim as
  `params`. The reference app captures its ORM calls at the `db.ts` proxy
  boundary (`gigs.paginateFlexible` spans with full call args + result
  preview) when `DEBUG=true`.
- **Log detail view + endpoint**: clicking a Logs-panel row opens the full
  record — message, structured fields, level/source/time and request
  correlation with an "open request ↗" jump — served by the new
  `GET /api/logs/:id` (`LogStore.getById`). The trace link on log rows now
  lands on the owning request's **Waterfall** tab (matching the docs) and
  preserves the row source, so jumps from SQLite-persisted history resolve
  through `/api/history/:id` instead of 404ing against the live ring.

### Changed

- **Enterprise hardening pass (sessions, JWTs, bodies, transport).**
  - **Session secrets are guarded everywhere, not just in production.**
    `createSessionManager` now enforces the strength floor (≥16 chars, no
    known dev default) whenever `NODE_ENV` is `production` OR UNSET — the
    common staging shape (`bun dist/__server.js` with no environment wiring)
    previously booted with forgeable session cookies. Explicit
    `NODE_ENV=development|test` stays lenient; `IGNEX_ALLOW_WEAK_SECRET=1`
    bypasses with a loud warning. Scaffolds stop shipping a known literal:
    new `devSessionSecret()` (`@ignex/core`) generates a strong per-machine
    secret persisted at `.ignex/dev-session-secret` (0600), used by the app
    config and the CLI templates when `SESSION_SECRET` is unset.
  - **Non-expiring JWTs fail loudly.** `jwtVerify`/`jwtVerifyEdDsa` (HS256 +
    EdDSA, wrapper-level so native and fallback agree) now REJECT tokens
    without an `exp` claim by default — `{ requireExp: false }` opts out
    explicitly. `createJwt`/`createEd25519Jwt` warn once at construction when
    created without a TTL; `createAuthModule` defaults issued-token lifetime
    to 3600s (`DEFAULT_AUTH_TOKEN_TTL_SECONDS`, opt out with
    `ttlSeconds: 0`). A config omission can no longer silently mint permanent
    credentials.
  - **Session-id rotation API** (`session.rotate()`): fixation defense for
    login/privilege-change flows — mints a fresh id, preserves data + expiry,
    rewrites the cookie and deletes the old store row (store-backed replays of
    the old cookie resolve to null and clear it; purely stateless cookies stay
    irrevocable by design).
  - **Chunked request bodies are bounded mid-stream on the interpreted path.**
    `ctx.body.json()/text()/arrayBuffer()/blob()` and urlencoded form parsing
    route chunked bodies (no content-length) through `readBodyBounded()`,
    which 413s the moment the running total exceeds the per-kind limit —
    Bun's parsers previously buffered the whole stream (up to the server body
    cap) before the post-parse guard could run.
  - **Deliberate serve limits instead of inherited ones.** Interpreted
    `serve()` applies `DEFAULT_MAX_REQUEST_BODY_SIZE` (64MB) when the app
    doesn't set one, injects `websocket.maxPayloadLength`
    (`DEFAULT_WS_MAX_PAYLOAD_LENGTH`, 4MB) without mutating the caller's
    handler object, and the compiled bootstrap emits the same constants
    (compiler option default no longer hardcodes 128MB).
  - **File responses set `x-content-type-options: nosniff`** (`sendFile`,
    `streamDownload`) and `safeJoin` is symlink-hardened: root + target are
    resolved to real paths, so a symlink inside the root pointing OUTSIDE is
    rejected (the old lexical check served it).
  - **Proxy trust-boundary hygiene**: `forwardRequest` strips client-supplied
    `x-forwarded-for`/`-host`/`-proto` before crossing upstream (log/authz
    poisoning vector); `preserveForwardedHeaders: true` opts back in.
  - **SSE backpressure**: the event loop pauses pulling from the generator
    while the stream's desired size is non-positive (slow consumer) and tears
    the generator down after ~1s of sustained zero-drain backlog, releasing
    its timers/loops instead of queueing unboundedly.
  - **Config-less apps drain on shutdown too.** The generated server's
    SIGTERM/SIGINT handler always stops accepting connections and lets
    in-flight requests finish (`stop(false)`); only plugin closing remains
    app-config-conditional, with a 10s unref'd force-exit deadline. Rolling
    deploys no longer kill requests for apps without an app config.
  - **CI covers every platform**: quality gates (typecheck, lint, tests,
    AOT build, both smoke modes) run on Linux/macOS/Windows; native parity
    builds castrum FROM SOURCE on each OS and discovers the platform binary
    generically (non-Linux lanes advisory until castrum publishes those
    targets — flip to blocking once green). Server-bench regression stays
    Linux-only (committed baseline is machine-specific).

- **Native-flow hardening pass (memory safety + DoS bounds).** Packed-wire
  decoders (`@ignex/native` `packed.ts`, route-wire result decode) now
  VALIDATE every length/count against the buffer before reading — under Bun
  the ffi readers dereference raw pointers, so a corrupt/hostile wire could
  read adjacent process memory (uncatchable SIGSEGV); malformed wires now
  fail fast with `PackedWireError` and the request-level callers fall back to
  the byte-parity JS path (route prelude catch / ingress fault policy).
  The compiled native body prelude (`@ignex/compiler`) reads via the new
  `readBodyBounded()` (`@ignex/core`) instead of an unbounded
  `req.arrayBuffer()`: content-length pre-check + incremental chunked cap —
  an adversarial chunked request can no longer buffer up to Bun's server cap
  per in-flight request on routes whose real limit is `maxJsonBytes`; a
  native 413 verdict now throws `BodyParseError(413)` directly instead of
  re-parsing through the JS path. Ingress verdicts are completeness-checked
  before decode: a short-but-nonzero write used to decode STALE pooled
  fields (previous request's status/rate-limit numbers bleeding into the
  response); it is now treated as a fault (degradation + fail-closed/open
  policy). The rate-limiter fallback eviction is amortized O(1): the old
  shape scanned the WHOLE map on every overflow insert (a unique-IP flood
  pinned ~1M entries AND turned every check into a full-map scan).
- **Silent native degradations are now observable.** Addon load failures,
  auto-mode ffi bind/self-test failures and route-surface absence report
  through the telemetry sink (previously debug-gated or bare console.warn);
  degradation events are ALWAYS counted — `degradationCounts()` /
  `degradationTotal()` (re-exported from `@ignex/core`) expose the full
  magnitude even when the default one-line-per-op console sink has fired.
  Route compile failures diagnose precisely: "addon exports castrum_route_*
  but rejected the descriptor" (ROUTE_DESC_VERSION skew) is distinct from
  "surface absent". The fused session ops get a bind-time seal→open
  self-test plus fully bounds-checked wire decoding (`sessionOpen` returns
  null on a short/lying wire instead of decoding adjacent memory).

### Added

- **Typed crypto batch wrappers** (`@ignex/native`, re-exported from
  `@ignex/core`): `signCookieBatch`/`verifyCookieBatch` (n≥4), `csrfVerifyBatch`
  (n≥16, ~4×), `hmacSha256Batch`/`hmacSha256VerifyBatch` (n≥4/n≥16) — the
  measured bulk winners that previously existed only as raw addon symbols.
  Below threshold or without the addon each is a plain loop over the proven
  scalar impls; parity is asserted on both paths. Validated unpackers
  (`unpackByteItems`, `unpackBitset`, …) and `PackedWireError` are exported
  for batch consumers.
- **Lean native-stack responder is first-class** (`nativeRouteHandler` +
  `NativeRouteSnapshot` re-exported from `@ignex/core`): wrap a compiled
  route as a raw Bun.serve handler running ONE native call per request —
  for apps/framework embedders where the framework owns parse + verdict and
  lifecycle stages are handled elsewhere.

### Changed

- **Static-route promotion to Bun's native router** (`@ignex/compiler`):
  constant-hoisted GET routes are now emitted as a single pre-built frozen
  `Response` bound directly as the route-table VALUE (`GET: STATIC_RES_<ref>`)
  instead of a wrapper + per-request `new Response`. Bun serves such routes
  entirely in Rust — zero per-request JS — with native auto-HEAD (body
  stripped, status/content-length preserved) and free conditional-GET handling
  when an ETag is present. Unmatched methods still fall through to
  `__fallback` (405 + `Allow`, unchanged). Heat-capture builds keep the legacy
  handler emission so dev request counting keeps working.
  Requires `COMPILER_CACHE_VERSION` bump (0.9.2 → 0.9.3).
- **Header materialization fast path** (`@ignex/core`, compiler preludes): new
  `headersToRecord()` uses Bun's native `headers.toJSON()` (~5× faster than
  `Object.fromEntries(headers.entries())`) and is now used by the generated
  headers-validation prelude, the interpreted `validateSchema`, and
  `defineRequest`.
- **Allocation-free session reads** (`@ignex/core/security/session`): the
  middleware reads the session id via a new byte-compatible single-cookie
  scanner (`readRequestCookie`) instead of indexing the lazy cookie jar, so
  cookie-less requests no longer materialize the jar proxy or parse the whole
  header; lazy-creation markers moved from `ctx.state` (forced Map alloc) to a
  module WeakMap keyed by context. `getSession` still honors the legacy state
  marker.
- **Promise-free no-op debug API** (`@ignex/core/debug`): `NOOP_DEBUG_API.span/
  query/http` and the `debugSpan`/`debugQuery` free functions no longer
  allocate Promises when no trace is active — routes that call `ctx.debug.*`
  unconditionally stay microtask-free in production.
- **Compression plugin hoists**: the supported-encoding list is built once at
  plugin construction instead of every response.

### Changed

- **Size-gated native dispatch** (`@ignex/native`): ops can now route per call
  on measured input-size crossovers instead of one static decision.
  `SIZE_GATES`/`sizeGateAllowsNative()` (selection.ts) + calibration harness
  `scripts/bench-size-crossover.ts`. Measured sweep (0B→256KB, median of
  interleaved trials): `jsonValid` is gated at 256B — the previous always-
  native dispatch lost 20–40% on sub-64B inputs; `hmacSha256` shows NO clean
  crossover (left static); `fnv1a64` is natively dominant from 32B; session
  seal/open never beat JS below ~1KB (open loses at every size) — confirming
  the opt-in-only wiring. Kill switch: `IGNEX_SIZE_GATES=off`. Gate decisions
  are performance-only; byte-parity across thresholds is asserted in tests.

### Changed

- **Enterprise-hardening pass: observability, multi-process safety, DoS caps.**
  Native layer (`@ignex/native`): every degradation is now OBSERVABLE via
  `setNativeTelemetrySink()`/`reportDegradation` (ingress faults, route-run
  errors — previously swallowed — loader failures, argon2id↔scrypt backend
  downgrades that silently returned `false`); the ingress pipeline supports
  fail-closed mode (`runtime.failClosed` / `IGNEX_INGRESS_FAIL_CLOSED=1`,
  503 instead of silent pass-through); JS gzip/brotli fallbacks enforce the
  same 64 MiB decompression-bomb cap as the Rust core
  (`PayloadTooLargeError`, `maxOutputBytes` override); new
  `passwordHashAlgorithm()`/`canVerifyPasswordHash()` diagnostics; the FFI
  bind + ~40-op parity self-test warm at boot via `warmRuntime()` (kills the
  first-request latency spike); `effectiveImplFor(op)` exposes what ACTUALLY
  runs vs the static `SELECTION` table. Core runtime: durable jobs are now
  multi-process safe (fresh read-modify-write per op — no more stale-snapshot
  double claims; random owner-token leases verified on complete/fail/heartbeat;
  per-job `claimOne`; collision-resistant ids; `retention` pruning of finished
  history; `openStoreJobStore()` accepts ASYNC drivers, making Redis-backed
  queues actually constructible — previously they threw at construction);
  rate limiting gained atomic shared counting (`createRedisRateLimitStore()`
  fixed-window INCR) and an explicit store-failure policy
  (`onStoreError: "open" | "closed"` — previously unhandled rejections);
  readiness probes (`healthProbe()` plugin + `runReadinessChecks()` for AOT
  file routes) separate liveness from dependency-aware `/ready` (503 on
  failure); SQLite driver enables WAL + busy_timeout + synchronous=NORMAL;
  memory/file stores bound entries (`maxEntries`, expired-first eviction);
  file store supports coalesced writes (`writeCoalesceMs`); sessions opt into
  fused native seal/open (`nativeFusion: true` — default remains the measured-
  faster JS two-step); the scheduler records failed tick jobs as FAILED (it
  previously marked them completed), claims only its own job id, and logs
  swallowed store-write errors; notifier mail failures are logged, not
  dropped; interpreted-app shutdown drains by default matching the generated
  server, whose SIGTERM handler was FIXED to drain (`stop(false)` — it called
  `stop(true)` and force-closed in-flight requests while claiming to drain).
  The reference app ships a real `/ready` route pinging Mongo. 42 new tests.

### Changed

- **Native capability surface expanded** (`@ignex/native`): new
  `sessionSeal`/`sessionOpen` (fused envelope JSON + HMAC in one crossing),
  `createSchemaValidator(...).innerHandle` + `schemaQueryValidate` /
  `schemaCookieValidate` (fused wire-level parse+validate), and
  `metricsRecordBatch` (N metric events per crossing). All are parity-tested
  against the pure-TS fallbacks and degrade to `null`/`false` when ffi is
  off. **A/B verdict**: at current call granularity these measure
  neutral-to-slower than the optimized JS paths they'd replace — session
  seal 0.80x / open 0.58x (JSC's JSON.stringify beats the multi-cstring
  transcode on small envelopes), wire-level gate 0.93x (parse dominates both
  paths) — so the request-path defaults remain the measured-fastest JS
  implementations; the native ops ship as capabilities for callers whose
  granularity differs (batched events, non-JSC hosts). The metrics hint-lane
  (~21×) and brotli/native-query wins from this release ARE wired into the
  hot paths.

### Changed

- **Metrics: Prometheus data-model fix + native registry option**
  (`@ignex/native` `createMetricsRegistry` / `createNativeMetricsRegistry` /
  `createMetricsRegistryFallback` / `decodeMetricsSnapshot`, backed by
  castrum's sharded registry with a packed v1 **snapshot dump** for OTLP-style
  export). The registry now ENFORCES the Prometheus data model (one label
  shape per metric name), so `metricsPlugin` emits
  `ignex_http_requests_total{route,status}` /
  `ignex_http_errors_total{route,status}` / labeled duration histograms
  instead of mixing unlabeled + labeled series under one name (which scrapers
  reject); render includes standard `# TYPE` headers. `@ignex/core`'s
  request-path default remains the optimized pure-TS registry, while the
  native registry serves Rust-side state, Rust render, and snapshot export.
- **Metrics hot lane: hint-addressed series** (`hint` param on
  `counter()`/`histogram()` across all three backends — core registry, native
  C-ABI/NAPI wrapper, pure-TS fallback): the caller passes a stable per-series
  address composed from the label VALUES, replacing per-event label-key
  construction with one Map hit + prebuilt state. The metricsPlugin's
  per-request accounting (requests + errors + duration) drops from
  **~1150ns to ~55ns (~21×)**; a single labeled counter event is ~9ns.
  Labels are captured from the first call bearing each hint; the generic
  (no-hint) lane is unchanged.
- **Performance: interpreted-path hot-loop optimizations** (all parity-gated
  under `IGNEX_NATIVE=off`; 833 core tests + both smoke gates green):
  - **Brotli compresses in Rust when the addon is loaded** — the buffered
    brotli response path piped already-in-memory bytes through
    `CompressionStream` (async Web-stream chunking); measured **~292× faster**
    on a 40 KB JSON body on Bun 1.4.1-canary (119ms → 0.4ms). gzip behavior
    unchanged; deflate and unknown-size streams keep the streaming fallback.
  - **Interpreted `ctx.query` uses the native pairs parse** +
    `NativeQueryParams` (the same facade compiled routes use): measured
    ~2× faster parse+read on a 10-parameter query (~1.98µs → ~1.16µs), with
    the URLSearchParams fallback preserved when the addon is absent.
    `validateSchema` now assigns through the `ctx.query` setter instead of
    `Object.defineProperty` (~8× on that line, per the prelude's own bench).
  - **Cookie jar views are cached per key** (`createCookieJar` /
    `createLazyCookieJar`): reading `ctx.cookie[name]` no longer allocates a
    fresh object + spread per access — session/CSRF reads (every request when
    the session plugin is on) now allocate zero. Observably identical: views
    re-read the stores on every property access.
  - **Metrics registry hot path**: label keys sort with plain `<` instead of
    `localeCompare`, Counter/Histogram views are cached per series (no
    closure allocation per event), histogram observe scans buckets once
    ascending. Counter+inc: 805ns → 693ns; render output byte-identical.
  - **`/openapi.json` memoizes its serialized document** (stringified once
    per route-count revision, not per request).

### Added


- **Maintainability: knip dead-code gate** — `bun run check:dead` (config in
  `knip.json`) now detects unused files, exports, dependencies and duplicates
  repo-wide and is part of `bun run verify`. Tuned to ignore dynamically
  spawned bench servers, the matrix test fixtures (file-convention routes) and
  deliberate public-API type surfaces (`@ignex/native` execution backend,
  `csrfToken`/`csrfVerify`). The initial sweep removed 10 dead files (unused
  domain barrels in `core`, `codegen/routes/index.ts`, `cli/utils/spinner.ts`,
  stale debug/bench scripts) and ~50 dead exports/re-exports — facade barrels
  (`ir`, `phases/analysis`, `phases/codegen`, `utils/ast`) now export only what
  is actually consumed, so every symbol has exactly one canonical import path.
- Dependency hygiene: `@ignex/native` declared where used (`compiler`),
  `@ignex/test-utils` declared by its consumers (`core`, `native`),
  `@ignex/core` moved to compiler devDependencies (test-only via vitest
  aliases), unused root/app deps removed (`drizzle-kit`, root `@ignex/ninox`,
  app `@ignex/cli`).
- **Compiler: dispatch-shell specialization + dev heat capture (PGO)** —
  per-route wrapper variants chosen at build time (`__wrapStatic` drops the
  wildcard block + per-request URL parse; `__wrapStaticSync` drops the Promise
  funnel for sync/constant routes; wildcards/WS keep the generic `__wrap`),
  build-time auto-HEAD handlers for constant GETs (bound directly, no GET
  re-run), and a dev-only per-route request counter (`ignex dev`, opt-out
  `--no-heat`) flushed to `<outDir>/hot-routes.json` that the analysis phase
  merges log-scaled into `hotnessScore` — inline-budget priority and
  dedup-leader choice are now profile-guided. `COMPILER_CACHE_VERSION`
  → 0.9.1.

### Fixed

- **Debugbar observability accuracy pass** (each with regression coverage):
  - **CPU% was inflated exactly 10×** — `SystemProfiler.sample` multiplied
    the CPU-ms/wall-ms ratio by 1000 instead of 100 (`system.ts`), so a
    saturated core reported ~1000%. Correct percent-of-one-core now,
    verified empirically (1043.7% → 104.4% on the same workload).
  - **Trace/sample timestamps were monotonic uptime, not wall clock** —
    request rows rendered 1970-era times in the dashboard, SQLite pruning
    deleted every persisted row against epoch cutoffs, history
    `since`/`until` filters never matched and samples collided across
    restarts. The wire types (`RequestTrace.ts`/`.startedAtMs`,
    `SystemSample.ts`) now carry epoch ms; monotonic timing stays internal
    for span math only.
  - **Prometheus exposition omitted the process-CPU series** —
    `ignex_process_cpu_pct` is now exported next to the RSS/heap/loop
    gauges.
  - **Log/console capture cloned the whole span tree per record** —
    `debugLog()`/`console.*` called `trace.toJSON()` (full span copy) to
    read two fields; they read them directly now.
  - **Cache spans lied twice** — `ctx.debug.cache(hit, label)` without a
    duration left the span open (every such call finalized as a bogus
    "span left open" error row), and the caller-measured duration was
    ignored (~0 ms waterfall bars). Spans always close now and honor the
    supplied duration.
  - **The event-loop probe timer leaked** across debugbar init/close
    cycles; `close()` clears it now.
- **Debugging: error stacks and span origins remap to your TypeScript
  sources.** Bun does not apply source maps to runtime stack traces
  (verified on 1.4.1-canary), so traces captured from the compiled bundle
  pointed at minified `__server.js` coordinates. New
  `packages/core/src/debug/sourcemaps.ts` decodes v3 VLQ mappings and
  rewrites `Trace.errorStack` + span `origin` frames through the adjacent
  `.map` file (negative-cached passthrough when there is none). The
  compiler emits source maps by default (`sourceMap: true`; CLI templates
  follow), and `GET /api/requests/:id` additionally resolves the matched
  route's repo-relative `sourceFile` from the AOT manifest (rendered in
  the request meta panel). End-to-end: a throw at `out/entry.js:1:42` in
  a minified bundle remaps to the exact `orig.ts:3:13`. Captured stacks are
  also **app-first**: frames from this debug layer (`debugQuery`, …),
  `node_modules` and `node:` builtins sink below the application's own
  frames, so "where in MY code did this happen" is answered by the first
  line instead of being buried under wrapper internals.
- **Span origins pointed at core internals for helper-created spans** —
  `callerOrigin()` used a fixed `stack[3]` heuristic that assumes the span
  was started by application code directly; through `debugQuery` /
  `ctx.debug.query` / `ctx.debug.span` it produced
  `at debugQuery (.../core/src/debug/api.ts:85:22)` on every DB row. It now
  walks past ALL frames inside this debug layer before capturing, so the
  origin is the application call site (type contract on `Span.origin`
  finally honored).
- **Dashboard UI overflow pass**:
  - Error stacks were rendered into `<pre class="stack">`, colliding with
    the `.stack` status-bar rule (`display:flex; height:14px`) — stacks
    squashed into an unreadable 14 px strip. Now a dedicated
    `pre.err-stack` (wraps long frames, scrolls tall ones).
  - Wide tables scroll inside their panel (`overflow-x` on the panel — a
    `display:block`-on-table approach was tried and reverted: it corrupts
    row layout and foster-parents cell content above the header); long
    SQL / error / origin cells wrap (`td.wrap`); sent-params and result
    JSON clamp to `.q-json` (140 px previews).
  - Waterfall label column and KVs adapt below 760 px.
  - Span/query origins are click-to-copy in the waterfall, detail KVs and
    Queries table, with display truncation + full text in tooltips.
- **Internal-frame detection works inside compiled bundles** —
  `isInternalFrame` keyed on `import.meta.url`, which in a bundle is
  `.ignex/server.js`, so sourcemapped frames pointing back at core's real
  source tree (`packages/core/src/debug/…`) were misclassified as
  application frames — origins/stacks led with
  `at callerOrigin (…/tracer.ts:…)`. Detection now also matches stable
  path shapes (`packages/core/src/debug/`, `@ignex/core/`) that hold for
  workspace links, `node_modules` installs and published tarballs, and
  recognizes `at async node:` frames.

- **Security hardening pass** (core + native), each with regression tests:
  - `rateLimit`/`ctx.ip` now key on the **rightmost** `x-forwarded-for`
    entry (`lastForwardedIp`) — the entry the trusted proxy appended. The
    leftmost value is fully client-controlled, so rotating it per request
    minted unlimited fresh rate-limit buckets. `firstForwardedIp` remains
    exported but is documented as unsafe for security decisions.
  - `ctx.cache()` / `HttpResponseCache.getOrSet` bypass the cache for
    requests carrying `Authorization` (RFC 9111 §3.5) or cookies — unless
    `allowAuthorized: true`, `allowCookies: true`, or `vary: ["cookie"]`.
    The cache key does not include credentials, so authenticated responses
    could previously leak across users through a shared key.
  - The debug dashboard defaults **off** unless `NODE_ENV=development` or
    `IGNEX_DEBUG=1` (an unset/ambiguous environment previously enabled it),
    token comparisons are constant-time, and query-string tokens are only
    accepted by the page itself, which converts them into a path-scoped
    HttpOnly cookie via redirect — API calls authenticate via header/cookie,
    never a logged/referrered URL.
  - Compression no longer buffers unknown-length streams whole (an SSE or
    proxied stream previously hung the response and grew memory without
    bound) — streams compress incrementally via `CompressionStream`;
    `text/event-stream` is excluded from compression entirely.
  - scrypt verification fails closed on attacker-inflated cost parameters
    (`N > 2^20`, `r > 32`, `p > 8`, non-power-of-two `N`) instead of passing
    them to `scryptSync` — a user-supplied PHC string was a memory-exhaustion
    gadget.
  - `writeEnvKeys` writes/tightens dotenv files to mode `0600` (the auth
    module's Ed25519 bootstrap writes private keys there).
  - CSRF double-submit cookie↔header equality is constant-time.
  - Sessions clear the cookie when the store row is missing (dead ids no
    longer re-decode per request) and deletions mirror the write attributes
    (`Cookie.remove(attrs)`), so a `Path=/` session cookie is actually
    deleted; tamper-case clears get the same treatment.
  - `security()` ignores spoofable `x-forwarded-proto` for HSTS decisions
    unless `trustProxy: true`; duplicate route registrations warn (the served
    table kept the LAST handler while dispatch returned the FIRST); the
    rate-limit "anonymous" warning now says the bucket is SHARED (it claimed
    limiting was skipped).
  - `runLifecycle` applies accumulated `set` mutations on halts too —
    matching every compiled `__applySet`-on-halt return, which fixes guards
    that write a cookie/header and then halt (e.g. the CSRF bootstrap cookie
    before a 403).
- `packages/cli/test/tinker.test.ts` resolves workspace symlinks + the CLI bin
  from the test file location instead of `process.cwd()` — the suite passed
  only when vitest ran from the repo root (`bun run test`) and failed under
  `bun run test:cli`.
- Three long-standing oxlint warnings cleared (irregular whitespace in
  `check-jsdoc.ts`, unassigned `server` var in `debugbar-events.test.ts`,
  useless spread fallback in `mcp/debugger.ts`).

### Added

- **Core: nova event trace reaches the debugbar + MCP** — the debugbar gains a
  `data.nova` probe (`data: { nova: () => novaPlugin.server }`) that powers
  `GET /__debugbar/api/nova/events` (what fired in the FlatBuffer realtime
  transport — emits, publishes, client/remote/bridge inbound, newest first,
  with per-event counts and frame sizes), `POST …/nova/events/clear`, and a
  compact `nova` block in the AI summary. The MCP server registers
  `debug-nova-events` (list/filter/clear) so an agent can answer "what realtime
  events fired?" against a running app. `@ignex/nova` (>= 0.1.x) records every
  fired event into a pre-allocated structure-of-arrays ring — zero-GC on the
  hot path, `IGNEX_NOVA_TRACE=0` to disable globally.

### Changed

- **Compiler: the linker always bundles; hand-rolled helper pruning removed** —
  every build (dev included) now links through `Bun.build`: route modules,
  hooks, precompiled validators/serializers and generated helpers compile into
  one self-contained artifact with real bundler treeshaking. The string-key
  dead-code machinery (`Emitter.markUsed`/`markCore`, the `HELPERS` dependency
  tables + transitive closure, and the `treeshakeRuntime` option) is deleted —
  the bundler does this by construction. Cold boot of the reference app drops
  ~15% (≈330 ms → ≈295 ms) and the artifact shrinks even unminified (the old
  pruner kept dead weight); `minify` now only controls identifier compression.
  Unresolvable packages referenced by route code are externalized with a
  warning (resolved at runtime) instead of failing the build; standalone
  binaries (`compile: true`) still embed everything.

### Fixed

- **Compiler: opaque RBAC guards no longer degrade authorization** —
  `withGuards(handler, { permissions: PERMS.X })` with non-statically-evaluable
  guard constants used to be inlined with the wrapper dropped, silently
  compiling the route down to authenticated-only. Guards arguments that exist
  but cannot be folded are now marked `opaque` (`IGN_OPAQUE_GUARDS` warning),
  block handler inlining, and keep the runtime wrapper so the real guards run
  per request. Bare `withGuards(handler)` wrappers keep their previous
  static `requireAuthenticated` emission.
- **Compiler: a missing hook module now fails the build** (`IGN_HOOK_MISSING`
  and unreadable-hook `IGN_IO_READ_FAILED` became error-level). Previously a
  typo'd hook shipped a reference without an import — a per-request
  `ReferenceError` (500s) in production behind a build-time warning.
- **Compiler: context-usage analysis is conservative where it was unsound** —
  body-level destructuring off ctx (`const { body } = ctx`), defaulted
  destructured params (`({ query = {} }) => …`), rest-element params,
  root re-aliasing (`const b = ctx`) and assignment aliasing are now tracked;
  anything unenumerable degrades UP to full-context specialization instead of
  emitting a context missing members the handler reads (silent `undefined`).
- **SDK: FlatBuffers client arg binding matches the shared `.d.ts` ladder** —
  call shapes now cover all eight params/query/body combinations (query no
  longer lands in the body slot) and `ROUTE_ARGS` is keyed by `"method path"`
  so GET vs POST on one template can't collide.
- **SDK: recursive `$ref` schemas no longer crash generation** — cycle
  detection cuts the recursion point to `unknown` (tree-shaped components
  previously raised RangeError and aborted SDK output); non-recursive
  sibling refs stay precise.
- **SDK: `types.d.ts` always declares `Body_*` for body-reading routes** even
  when no OpenAPI body schema exists, so generated packages typecheck.
- **Debugbar: error traces record the real status** — `HTTPError.status`
  (422 validation, 401/403 auth, 404 …) is stored instead of a hardcoded 500,
  fixing status filters and AI summaries.
- **Cache invalidation: fingerprints are content-only and deterministic** —
  mtime no longer forces full rebuilds after `git checkout`/touch ("0 routes
  changed" yet full rebuild), and unsorted directory walks can't make the
  same tree hash differently across machines.

### Changed

- **Compiler artifacts are content-diffed** (`writeIfChanged`): identical
  rebuilds no longer rewrite `__server.js`, `manifest.json`, OpenAPI, types,
  validators or serializers — watcher/SDK-cache churn on every save is gone.
  `manifest.json` also dropped its wall-clock `generatedAt` in favor of a
  stable `version: 1` field, making it a pure function of build inputs.
- **Generated-code micro-allocations hoisted**: per-route cache options are
  frozen consts (no per-request options literal), the unmatched-OPTIONS
  wrapper is memoized once (was a fresh closure per request), serializer
  lookup drops its per-response `String(status)`, and route-graph module
  lookups use an index map instead of O(files × modules) scans.
- **Parse diagnostics carry real positions**: parser-chain failures surface
  the underlying oxc/parser message with byte offset → line/column code frame
  and the offending file (previously line 1 of an unnamed module).
- **Diagnostics DX**: `IGN_NO_HANDLER_EXPORT` remediation text shows real
  conventions (`export default get(...)` / `httpGet`), duplicate-route
  warnings name the surviving file, and empty route files warn
  (`IGN_EMPTY_ROUTE_FILE`) instead of vanishing silently.
- **Debugbar request detail includes a reproducible `curl`** (method + URL +
  redacted headers + captured body) served at `/api/requests/:id`, rendered by
  the dashboard's copy button; stray per-call `TextEncoder`s replaced with the
  shared singleton and UTF-8 length checks now use `Buffer.byteLength`.

### Added

- **Compiler regression suites**: usage-soundness tests pinning the
  conservative context-specialization behavior; opaque-guards fixture
  asserting guarded routes are never inlined away; `$ref` cycle SDK tests.

### Removed

- **`@ignex/nova` and `@ignex/ninox` are no longer workspace packages** —
  `packages/nova` and `packages/mongo` were removed from this monorepo. Both
  projects were synced back to their standalone repos first (strict-typing
  fixes, test gating, the ninox debugbar `traceDbOp` hook, generator
  `@ts-nocheck` emission — see the `sync:` commits in `ignex-nova` /
  `ignex-mongodb`), so no work was lost. ignus now consumes them as external
  packages: registry semver ranges in manifests, with local `file:` overrides
  (root `package.json` → `overrides`) pointing at the standalone repos for
  development. The `mongo`/`nova` CI jobs moved to the standalone repos' own
  workflows; the novaPlugin end-to-end bridge check (`verify:nova`) now runs
  against the external `@ignex/nova` via the `file:` link.

### Added

- **Debugbar: NATS event tracking (Events panel)** — a zero-dependency NATS
  core-protocol client (Bun TCP; INFO/CONNECT/PING/PONG/PUB/SUB/MSG, no npm
  package, JetStream-free) plus a bounded event ring buffer. Auto-enabled by
  `$NATS_URL` or `debugbar({ nats })`: subscribes to subjects (default
  `events.>`), records every outbound publish and inbound message with
  truncated payloads, and exposes `GET /api/events`,
  `POST /api/events/publish` (probe events) and `POST /api/events/clear`.
  Failures become error events; reconnect backs off — a broken server never
  crashes the app.
- **Debugbar: published-clients panel** — the Clients view probes
  `sdkPaths` + `clientPaths` (package.json / sdk.json / directories) and
  combines local package state with git tags (`git for-each-ref`, cached,
  `sdk-v*` prefix): name/version/location/files + **tagged ✓ vs local-only**.
  The KT page and `GET /api/sdks` now include the tag state.
- **Debugbar: AI debugging via MCP** — `@ignex/mcp` gained nine debugger
  tools (`debug-summary`, `debug-requests`, `debug-request`, `debug-replay`,
  `debug-events`, `debug-event-publish`, `debug-system`, `debug-clients`,
  `debug-kt`) driven by `IGNEX_DEBUGBAR_URL`/`IGNEX_DEBUGBAR_TOKEN`, plus a
  token-efficient `GET /api/ai/summary` snapshot (errors, slow traces, event
  stats, clients). The dashboard gained Events / Clients / AI views.
- **SDK: FlatBuffers frontend-client platform** — `ignex sdk --platform
  flatbuffers` emits an installable npm package: a real `schema.fbs` (wire
  envelope + route inventory), a typed per-route client sending
  `application/x-flatbuffers` envelopes on the official `flatbuffers` runtime
  (JSON fallback, GET/HEAD params in the URL), and `kind: "client"` metadata
  so the debugbar tracks it. Registered in `--platform all` for the CLI and
  `scripts/generate-sdk.ts`; publish/push/release flows are shared with the
  other SDK platforms.
- **Debugbar waterfall: automatic lifecycle-stage rows** — every request is
  now traced through the framework, not just the app's explicit `ctx.debug`
  spans: the `request`, `beforeHandle`, `handler`, `afterHandle`,
  `mapResponse`, `afterResponse` and `trace` stages each become waterfall
  rows (recorded in the interpreted pipeline, the router path and the
  compiler-generated server via shared `runTimed`/`debugStageEnd` runtime
  helpers). A request with zero manual instrumentation now shows exactly
  where its time went.
- **Debugbar time breakdown + idle gaps** — the Overview and Waterfall tabs
  show a per-kind breakdown (stacked bar + db/cache/http/render/auth/
  lifecycle/custom rows with ms and % of total, plus **unaccounted** time),
  and the waterfall draws hatched idle-gap segments between spans so
  event-loop waits are visible.
- **Debugbar expandable span rows** — clicking any waterfall bar unfolds the
  span's details (kind, start/duration, attrs such as query text or target
  URL, origin stack frame, error); the span tree shows attrs inline too.
- **Ninox DB ops in the debugbar** — every `@ignex/ninox` (Mongo) operation
  (CRUD, pagination, aggregation) is now recorded as a `db` span in the
  current request's trace when running inside ignex with the debugbar on
  (`traceDbOp` bridges into the ALS-propagated `debugQuery` helper via a
  lazy, cached optional import — zero dependency on `@ignex/core`, so
  standalone ORM usage and production apps pay nothing).
- **Bun-first scheduler** — `createScheduler` now ticks through `Bun.cron`
  (standard 5-field expressions + `@named` schedules, validated by
  `Bun.cron.parse` at registration, zero lockfile deps, built-in
  never-overlap). Legacy croner-style 6-field (second-precision) expressions
  keep working via an in-process matcher (`platform/cron6.ts`). `croner` was
  removed from the dependency tree.
- **Debugbar redesign** — tokenized dark/light themes, server-side KT
  rendering via `Bun.markdown` + an allowlist sanitizer (`debug/markdown.ts`),
  server-side request filters (`q`/`method`/`status`), request-detail tabs,
  gradient system charts, keyboard shortcuts, and a stylesheet served at
  `{path}/app.css`.
- **`@ignex/nova` as a workspace package** (`packages/nova`) — the typed
  FlatBuffer realtime transport (events/bindings/codegen layer, Rust FFI
  serializer, NATS bridge) is now source-published in-repo; `novaPlugin`'s
  runtime resolution is fixed (the tsconfig `paths` stub that shadowed the
  real package — breaking `import("@ignex/nova/server")` under Bun — is
  deleted) and `verify:nova` passes end-to-end.
- **`@ignex/ninox` as a workspace package** (`packages/mongo`) — the
  schema-first MongoDB toolkit (schema DSL → `$jsonSchema`, CRUD/pagination/
  aggregation, DataLoader relations, query cache, migrations) is now
  source-only in-repo and type-checks under the root strict flags.
- **CLI display-width helpers** — `utils/terminal.ts` (`Bun.stringWidth` /
  `Bun.sliceAnsi`-backed padding/truncation) used by `route:list` tables.
- **`verify:all`** root script (verify + mongo/nova gates) and
  **`test:parallel`** / **`verify:quick`** via `bun run --parallel`.
- **CI jobs** for the nova realtime transport (Rust addon build + suite +
  plugin bridge) and the Mongo toolkit (Mongo 7 service + suite + API check).
- Root `CHANGELOG.md` (this file).

### Changed

- `createScheduler`'s tick core is extracted into a shared, testable path;
  `ScheduledJob.stop()`/`running` semantics unchanged.
- Debugbar dashboard split into shell / stylesheet / app modules
  (`debug/dashboard-*.ts`).
- The lifecycle pipeline (interpreted, router and compiled) wraps every stage
  in shared `runTimed`/`debugStageEnd` instrumentation; the flat no-trace hot
  path is unchanged.
- `compiledPathFor` memoizes path→regex compilation on the interpreted
  router's hot path (route paths are a finite registration-time set).
- `docs/native-acceleration.md` gained Bun 1.4 rows (Bun.cron, Bun.markdown,
  Bun.stringWidth family, `bun run --parallel`, `Bun.serve` static routes
  decision); it also gained the 2026-08-22 wiring
  decisions; `docs/debugbar.md` gained a UI tour.

### Removed

- `croner` dependency (root + `@ignex/core`).
- `packages/core/src/vendor/nova.d.ts` ambient stub + its tsconfig `paths`
  entries.
- `@ignex/nova` / `@ignex/ninox` registry/`file:` deps (now `workspace:*`).

### Fixed

- Debugbar waterfall no longer shows a bogus "✕ … span left open" on the
  root span of every request (the root is the request itself), and framework
  stage rows are closed without the leak flag when the debugbar finalizes the
  trace inside the afterHandle stage.
- Debugbar dashboard `{path}/app.js` is served with `text/javascript` (was
  `text/html`), so browsers with strict MIME checking no longer refuse to
  execute it ("Refused to execute script … MIME type ('text/html')") — in
  both the AOT `onRequest` path and the interpreted router path. The shell
  also ships an inline favicon, removing the `/favicon.ico` 404.

### Fixed

- **Dashboard History view crashed with `v is not defined`** (`@ignex/core`
  debugbar): clicking the History tab threw a `ReferenceError` inside its
  fetch handler and rendered the misleading "v is not defined — Is the
  debugbar enabled and the server running?" panel (every app embedding the
  dashboard, including fresh scaffoldings). The renderer never declared its
  view element. Guarded permanently by a new EXECUTION test
  (`debugbar-dashboard-runtime.test.ts`): the served bundle runs against a
  stub DOM, every view + row-click/log-detail/trace-link path is driven, and
  any rendered ReferenceError/"is not defined"/"is not a function" panel
  fails CI — syntax-only checks cannot catch this bug class.

- perf: re-baselined bench:compare:cpu + hotpath after the specialized-context tier (see perf-methodology §7)

## [0.1.7] — 2026-08

Initial open-source milestone: AOT compiler pipeline with persistent parse
caching, Bun-native router codegen, precompiled Ajv validators + serializers,
native acceleration (`@ignex/native` × castrum), CLI, MCP server, durable
jobs, scheduler (croner), debugbar, and the example app. See the git history
for the full breakdown.
