# Native acceleration (`@ignex/native` × castrum)

ignex is Rust-accelerated through the **castrum** addon, published on npm as
`@ignex/castrum` (declared in `packages/native/package.json`
`optionalDependencies`; the local dev checkout lives at
`/home/adeel/poc/castrum` and can be selected with `IGNEX_NATIVE_PATH`).
Castrum owns both runtime transports over the SAME cdylib: **bun:ffi C-ABI
(primary under Bun)** and **Node-API (fallback)**. `@ignex/native` adapts that
bridge to framework APIs and selects between native and a **byte-compatible
pure-TS fallback**, so ignex behaves identically with or without Rust. Native
is purely an acceleration layer — importing it **never throws**.

---

## How it works

```
┌───────────────────────────────────────────────────────────────┐
│  @ignex/core  /  @ignex/compiler  /  apps  (generated servers)│
│      │  imports                                               │
│      ▼                                                        │
│  @ignex/native  (API adapters + selection + *Fallback)        │
│      │  @ignex/castrum/native                                 │
│      ▼                                                        │
│  castrum native bridge — SAME binary, TWO transports:         │
│    • bun:ffi C-ABI (`castrum_*` extern "C"): PRIMARY on Bun   │
│    • NAPI (napi-rs `require`): fallback (Node / instances)    │
└───────────────────────────────────────────────────────────────┘
```

- **`@ignex/castrum/native` owns the runtime boundary.** Its
  `createNativeBridge()` resolves and loads the addon, detects CPU artifacts,
  lazily binds and self-tests the C-ABI surface, and guarantees that NAPI
  instances and opaque C-ABI handles come from the exact same binary. Runtime
  upgrades therefore change one transport implementation, not framework
  wrappers. The JS linker keeps `@ignex/castrum` and `@ignex/castrum/native`
  external so bundling cannot relocate binary discovery into the app's `dist/`.
  If an isolated install hides the transitive package from the generated entry,
  a boot-only fallback resolves it through the app's core → native dependency
  chain; the full integration module uses the same fallback.
- `packages/native/src/ffi/` contains only framework return-shape adapters for
  scalar ops, routes, metrics, ingress, and compiled instances. There is no
  second `dlopen` map or duplicate self-test in Ignex. `IGNEX_FFI_MODE=ffi`
  keeps forced-transport failures loud; auto mode falls back to NAPI.
- `packages/native/src/loader/` applies Ignex's environment and never-throws
  policy. `IGNEX_NATIVE=off` disables native; `IGNEX_NATIVE_PATH` selects a
  `.node` binary (or a module specifier for compatibility);
  `isNativeAvailable()` reports whether the addon loaded.
- Each module captures `const native = getNative()` at import; wrappers call
  `native.fn(...)` / `new native.Class(...)` when present, else the
  `*Fallback`. Buffer→`Uint8Array` is normalized via `toPlain()` so deep-equality
  tests hold on both paths. `loadCastrumModule()` loads the castrum TS entry for
  the route-manager (`createPipeline`) bridge.
- **Rule:** a native path must produce byte/behavior-identical output to its
  fallback. If it can't (different ETag format, different negotiation
  semantics), the fallback is updated to match the native (RFC-correct)
  semantics — never both divergent.

## Measured: native response assembly loses to lean JS for small routes (2026-09-19)

A native declarative response lane (route-wire v4/v5/v6, op-program executor)
was prototyped and then **removed** as a failed experiment. Under the
server-bound comparison config it lost to a lean JS `Bun.serve` route by ~20%
and to ignex's own ingress by ~17% on small JSON-envelope routes: the native
request-frame encode + FFI crossing + response decode/re-assemble round trip
costs MORE JS than the response/header/envelope construction it replaces. The
public lane's own phase decomposition put ~2.3-2.6 µs of JS wire work around a
~0.3 µs native program for the shape the JS route does in ~0.9 µs.

Durable rule: **native pays for byte-heavy work, not small-route assembly.**
Use native for large-payload parse/validate/compress/schema and route
pre-flight; keep small-route response, header, and envelope construction in
lean JS with memoized `Headers` (the memoized-base path in `withBody` /
`__withBody`). Source: the castrum `native-bottleneck` + `wire-v6` reports and
the removal of the ignex route-wire bridge.

## Measured: un-adopted scalar ops — base64 length pathology fixed (2026-09-19, re-measured)

A5 measured the un-adopted C-ABI scalar ops with the dlopen harness
(`/tmp/opencode/bench-scalars.ts`, idle machine, median of 7 interleaved
trials, parity-checked per op). Adoption requires BOTH a measured win
(≥1.05× median per `docs/perf-methodology.md`) AND a hot-path consumer in
`@ignex/core`.

The large-payload base64 pathology from the first pass is **fixed upstream in
castrum**: `rust/crypto/base64.rs` switched its hot cores from the scalar
`GeneralPurpose` engine to base64 0.23's runtime-dispatched `Simd` engine
(AVX2/NEON Muła kernels; scalar fallback below the 64 B decode / 128 B encode
thresholds and on non-x86_64/aarch64; identical `PAD`/`NO_PAD` config, so
output stays byte-identical). 20 base64 unit tests + 76 C-ABI tests +
`cargo clippy -D warnings` green; the `base64url`/`Base64Codec`/batch paths
share the same engine. Re-measured on the rebuilt addon (median of 3 runs):

| op | 64B | 1KB | 16KB | hot-path consumer | adopt? |
| --- | --- | --- | --- | --- | --- |
| `base64Decode` | **3.05×** (was 1.71–1.82×) | **2.45×** (was ≈0.6×) | **1.54×** (was 0.20×) | JWT *fallback* paths only | no |
| `base64Encode` | **1.73×** (was 0.29–0.70×) | **1.70×** (was ≈0.67×) | 0.82× (was 0.24×) | none | no |
| `xxh3` | 1.13× | 0.72× | 0.50× | none — fallback `Bun.hash.xxHash3` is native AND faster | no |
| `urlDecode` | 2.0× | 2.2× | 1.9× | none | no |
| `urlEncode` | 2.5–2.9× | 2.9× | 2.9× | none | no |
| `httpDate` | 3.2× | — | — | cold (`toUTCString`, files/cookies) | no |
| `parseHttpDate` | 0.08× | — | — | cold | no |
| `mimeFromExtension` | 0.035× | — | — | none | no |
| `regexEscape` | 3.0× | 2.0× | 1.9× | none | no |

The non-base64 native cores are unchanged by the fix (url codec, http date,
mime, regex escape were not touched — the baseline and fixed addons differ
only in `rust/crypto/base64.rs` + a comment). Row shifts vs the first pass for
those ops reflect the re-created harness's idiomatic JS baselines
(`encodeURIComponent`/`decodeURIComponent`, `String.replace` with a global
regex, `Date.parse`, `new Date().toUTCString()`, object lookup), not the
native cores.

**Verdict: still adopt none.** `base64Decode` now clears the performance gate
at every size, but no candidate has a hot-path consumer in `@ignex/core` — the
consumer gate is the durable blocker, not the measurement. `base64Encode` 16KB
stays 0.82× (native ~18% behind Bun's AVX2 encode — no longer pathological:
~3.5× faster than the old scalar core). `xxh3` is the one op where the
fallback beats castrum outright: `Bun.hash.xxHash3` is native and ~2× faster
than castrum's scalar xxh3 at 1KB/16KB, so there is no adoption scenario. If a
hot consumer for large base64 payloads appears (JWT verify on hot routes, WS
frame payloads), re-propose with the binding + `SELECTION` row + parity test.
The harness is re-runnable at `/tmp/opencode/bench-scalars.ts`.

**Length-sweep showdown — the remaining castrum-side pathologies fixed
upstream (2026-09-19, later same day; supersedes the 64B/1KB/16KB rows above
for the touched ops).** castrum re-swept **all** its length-sensitive cores at
64B / 1KB / 16KB / 256KB / 1MB (interleaved medians + per-call input rotation
to defeat JIT constant-folding; `/tmp/opencode/bench-sweep.ts` →
`bench-verify.ts`) and fixed every size-scaling pathology found (castrum
commit `26f60cf`):

| op | 64B | 1KB | 16KB | 256KB | 1MB | was (pre-fix) | adopt? |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `hexDecode` | 6.5× | 6.7× | 1.6× | 1.5× | 1.4× | 0.15× at ≥16KB | no (no consumer) |
| `hexEncode` | 5.3× | 18.9× | 5.7× | 4.3× | 4.7× | 0.30× at ≥1KB | no (no consumer) |
| `regexEscape` | 5.7× | 6.8× | 6.5× | 5.9× | 6.4× | ~1.9×, 160 MB/s abs | no (no consumer) |
| `base64Decode` | 3.6× | 6.0× | 1.5× | 1.5× | 1.4× | fixed in prior pass | no (JWT fallback only) |
| `base64Encode` | 1.8× | 2.3× | 1.07× | 0.88× | 0.95× | 0.82× at 16KB | no |
| `urlEncode` | 2.8× | 3.2× | 2.8× | 2.8× | 3.0× | unchanged | no |
| `xxh3` | 1.1× | 0.73× | 0.53× | 0.50× | 0.47× | unchanged | no (Bun wins, width) |

What changed upstream: hex **encode** → the `faster-hex` SIMD engine (was a
per-byte table loop); hex **decode** → a new hand-written single-pass AVX2
kernel in castrum (`faster-hex` decode is two-pass, ~5 GB/s cap — the kernel
does validity + value in one vector pass, 64 chars/iter, with <64-char tails
handing off to the validated engine); **regexEscape** → 256-entry LUT + bulk
`memcpy` of safe runs (was an O(n·14) `contains` scan, ~160 MB/s). All three
are byte-identical to the old scalar semantics and pinned by an exhaustive
regression net: 65,536 hex pair matrix, encode/decode length sweeps across the
64-char chunk boundary, 2 MiB roundtrips, large-input invalid rejection, regex
reference-parity at every length plus 256 KiB all-meta/all-safe/dense
payloads, and xxh3 spec-lock vectors across the engine's 240-byte regime
(649 castrum lib tests, clippy `-D warnings` clean).

`xxh3` was investigated and deliberately **not** changed: castrum's scalar
core is FLAT ~30 GB/s at every size (545 ns/16KB → 34 µs/1MB) — the ~2× Bun
gap at ≥1KB is Bun's AVX2 width, not a size pathology, so consumers keep
`Bun.hash.xxHash3` under Bun and the castrum export stays the Node/non-Bun
fast path. `base64Encode` ≥16KB is parity-scale (0.88–1.07×): both engines are
AVX2 and memory-bound on the 4/3× output write; it never collapses anymore.

**Verdict: still ADOPT NONE** (no candidate has a hot-path consumer in
`@ignex/core`), but the native surface's perf-position is materially
stronger: every op with a consumer-adjacent use (hex token/CSRF/cookie ops,
base64url JWT fallback) now wins at ALL sizes with the parity tests in place —
the blocker is purely the consumer gate. Re-run at `/tmp/opencode/bench-verify.ts`.

Also measured this pass: the benchmark app (`ignus-aot-app`, cors+security
plugin layer, both declared in `INTERNAL_PLUGIN_USAGE`) sits at **27.87 µs/req
= 1.171× Bun** (was 1.428× on 09-14) — the WS2 declarations paying off. To
extend the same lean tier to real apps, `session` (`{req, cookie, state}`),
`compression` (`{headers}`) and `openapi` (`{url}`) now declare their audited
`contextUsage` too; `nativePreflight` correctly stays undeclared (conditional
`ctx.ip` — an eager declaration would incur the socket-IP resolve per request).

## JS reply-path hoisting — the durable wire-v4/v5/v6 lessons (2026-09-19)

The native response lane was abandoned, but the experiments produced five
transferable rules for the JS reply path. They are applied to ignex's
`withBody` / `__withBody` (see `packages/core/src/http/finalize.ts` and
`packages/compiler/src/phases/codegen/helpers.ts`).

| # | Rule | Where it lives now |
| - | ---- | ------------------ |
| L1 | Memoize/pre-build the base `Headers`; clone only when per-request headers differ | one boot-memoized base per content-type (`baseHeadersFor` / `__staticBaseFor`); shared when no per-request headers, cloned once otherwise |
| L2 | Pre-encode static templates; splice dynamic values in | constant routes bound as pre-built `Response` values; precompiled serializers; `ResponseInit` passed as explicit `{status,statusText,headers}` instead of a destructure + rest-spread |
| L3 | Never re-encode a constant per request | CORS `methods`/`expose`/`max-age` strings joined once at factory time; HSTS value pre-built; `__DEFAULT_HEADERS` sanitized once at boot |
| L4 | Avoid decode -> re-parse | n/a on this path (the body is built, not parsed); the native lane's full-frame decode was the L4 violation, now removed |
| L5 | Bake static plugin effects at build/boot time | `security()` declares `responseDefaults`, folded into `__DEFAULT_HEADERS`; `server.headers` is baked at construction (Bun 1.4.2 has NO `server.headers` sink — verified) |

Measured with the reply-path micro A/B (9-header default set, median of 9
rounds, `Bun.nanoseconds`): the init-headers path fell from ~1582 ns to ~792 ns
(**-50%**), the status-only path from 581 to 538 ns (~-7%), and the no-init path
is unchanged (~450 ns — it already shared the memoized base). A server-bound A/B
of the changed branch measured **91.9k -> 94.2k RPS (+2.5%)**.

Not safely bakeable, deliberately skipped: static `cors()` cannot declare a fixed
`responseDefaults` set without changing observable CORS bytes (the plugin emits
`Access-Control-Allow-Origin` only when the request carries an `Origin`, and
echoes it for a wildcard), and `security()`'s `onResponse` cannot be elided
because HSTS is request/protocol-conditional and raw `Response` passthroughs
still need the static set. The per-request `content-length` set (~190 ns) is kept
because it is what lets `compression()` skip buffering; dropping it would change
the in-process header visible to transforming plugins.

## Off-thread tasks (castrum 0.9.6)

CPU-bound native work can stall the JS event loop for tens-to-hundreds of
milliseconds. castrum 0.9.6's **task runtime** runs such an op on a Rust pool
(`cores − 1` threads, separate from the rayon batch pool) and resolves a promise
when it finishes. It is exposed through `@ignex/native` as an async factory:

```ts
import { createTaskRuntime, isNativeTaskRuntime } from "@ignex/core";

const tasks = await createTaskRuntime();          // prefers the Rust pool
const hash = await tasks.pbkdf2Sha256(pw, salt, { rounds: 600_000 });
const gz = await tasks.gzipCompress(bytes);
await tasks.shutdown();
```

The op surface is `gzipCompress` / `gzipDecompress` / `brotliDecompress` /
`pbkdf2Sha256` / `argon2Verify` (+ `stats()`, `shutdown()`). When the addon does
not ship the runtime, `createTaskRuntime` returns a **synchronous pure-TS
fallback** built on the existing `@ignex/native` wrappers — byte-identical
results, no offload. `isNativeTaskRuntime(runtime)` (or `stats().threads > 0`)
tells you which one you got; importing the module never throws.

Portable scrypt does not need castrum: `passwordHashFallbackAsync` and
`passwordVerifyFallbackAsync` use Node's off-thread crypto and retain bounds on
attacker-controlled PHC cost parameters. Scrypt is the default password format;
Argon2id is an explicit `{ algorithm: "argon2id" }` native-only choice.

### Async consumers (`hash` / `verifyAsync` / `compression({ offload: true })`)

Apps should not each hand-manage a runtime. `@ignex/native` exposes convenience
async wrappers over a **process-wide shared** runtime (created once, reused per
call site):

- `passwordHashAsync` — scrypt hashes off the JS event loop. Explicit Argon2id
  hashing currently uses the synchronous native primitive.
- `verifyPasswordAsync(password, phc, options?)` — scrypt uses Node's async
  crypto; Argon2id uses castrum's task pool, with synchronous fallback on a
  native runtime failure. The boolean result is identical on every backend.
- `gzipCompressAsync(bytes, options?)` — large-body gzip offload.

`@ignex/core` surfaces them where the work lives:

- `createPasswordHasher().hash(password)` uses async scrypt by default;
  `verifyAsync(password, phc)` handles both scrypt and Argon2id without blocking
  the event loop on the normal path.
- `compression({ offload: true })` — known-length gzip bodies above 64 KiB
  compress on the task pool; brotli (no off-thread brotli-compress op) and small
  bodies stay synchronous. Served bytes decompress identically.

Both password formats and compression are covered by `IGNEX_NATIVE=off` parity
tests. Existing Argon2id PHC hashes remain verifiable when castrum is present;
new portable applications should keep the scrypt default.

A C-ABI binding rule this run surfaced (see the `AcceptNegotiator` fix): **match
the Rust signature exactly.** `cstring` ARGs are NUL-terminated, so any byte
input (validators, `castrum_accept_negotiator_negotiate`) crosses as a
`(ptr, len)` pair; binding a `(ptr,len)` symbol as `cstring` leaves the length
register uninitialized — it can pass on one platform and fail on another.

## Feature flags

| Env | Effect |
| --- | --- |
| `IGNEX_NATIVE_PATH` | Override the addon (a `.node` path or module specifier). |
| `IGNEX_NATIVE` | `off` disables the addon even when installed (parity debugging); unset/`auto` uses it when present. |
| `IGNEX_FFI_MODE` | `auto` (default: bun:ffi on Bun, NAPI otherwise) · `ffi` (force bun:ffi; throws on bind/self-test failure) · `napi` (force NAPI). |
| `IGNEX_SIZE_GATES` | `off` disables per-op size-gated dispatch (all calls follow the static table — parity tests / emergency rollback). |

## Size-gated dispatch (2026-08-24) — "check the length, then decide"

The static table answers "which impl wins for a TYPICAL payload"; a few ops
flip winner with input size. `SIZE_GATES` (`selection.ts`) records the
MEASURED byte crossover below which JS wins, and wrappers consult
`sizeGateAllowsNative(op, bytes)` per call. Calibration methodology:
`bun scripts/bench-size-crossover.ts` (median of 5 interleaved trials across a
0B→256KB sweep) — re-run after major Bun/castrum upgrades and update the table.

Measured 2026-08-24 (Bun 1.4.1-canary + castrum C-ABI):

| Op | Verdict | Decision |
| --- | --- | --- |
| `jsonValid` | native wins from ~64B (≤1.22×); **loses 20–40% below** under forced-native dispatch | **gated**: JS < 256B, native ≥ |
| `hmacSha256` | noise-level trading (0.89–1.12×) across the whole sweep — no clean flip | not gated; static stands |
| `fnv1a64` | native from ≥32B (7–60×) | no gate needed (static native) |
| `sessionSeal` | JS wins ≤ ~550B; parity only past ~1KB envelopes | opt-in flag (`nativeFusion`), not gated |
| `sessionOpen` | **JS wins at every size**, growing to 2.36× | never default; opt-in only |

Gates are performance-only: results are byte-identical on both sides of every
threshold (asserted in `packages/native/test/size-gates.test.ts`).

### Measured, deliberately NOT gated: SSE frame encode (`sseEncode`)

castrum 0.9.10 added a SIMD line-finder to the SSE encoder core (`acc32c7`); its
changelog reports 1.76–3.56× vs JS for its stress shapes. Re-measured on this
host against the live addon (fair wrapper path `toBytes` + `sseEncodeEvent` +
`toStr`; interleaved medians with per-trial `Bun.gc`), the win is
**shape-dependent, not size-dependent** — and a byte-size gate (the
`jsonValid`/`queryPairs` mechanism) cannot express it:

| payload @16KB | native | JS | winner |
| --- | --- | --- | --- |
| 384 short lines (~42B each) | 9.0 µs | 17.7 µs | native 2.0× |
| 64 long lines (~256B each) | 10.0 µs | 4.4 µs | JS 2.3× |
| single line | 8.9 µs | 1.2 µs | JS 7.4× |

The native core is stable (≈0.5 ns/B + a fixed crossing); the JS fallback's cost
is ≈44 ns **per line** (substring + `data: ` prefix + join element). So native
wins only for LINE-DENSE payloads (~≥12 lines/KB, average line ≤ ~80B — e.g.
log-stream frames). Real SSE events — and the `sse()` hot path feeds one event
per frame (a JSON blob, a chat delta, a status line) — are few-line or
single-line, where JS wins 2–20×. A byte gate would route those big frames to
the slower impl, and counting lines to gate costs as much as the win.

**Decision: `sseEncode` stays pinned to JS** (castrum's own baked `opImpl`
agrees). Recorded on the wrapper (`packages/native/src/payload.ts`). Re-propose
only together with a density-probe measurement if a line-dense consumer appears.

## 2026-08-14 — C-ABI transport, batch stability, task-group

**C-ABI is now the PRIMARY native transport under Bun; NAPI is the fallback.**
The castrum cdylib exports `#[no_mangle] extern "C"` symbols (`rust/ffi.rs`)
that Bun JIT-compiles to direct native calls (~10-20ns crossing) vs ~100-350ns
for Node-API. Measured: `fnv1a64` crossing ~100ns vs ~300ns NAPI (~5×); the
`fnv1a64` wrapper is x33 vs fallback (was x11.9 on NAPI). Re-selection found no
flips needed — already-native ops (hash/crypto/etag) got amplified by C-ABI,
while pair-parse/validators stay JS for single small inputs (the JS regex beats
even a C-ABI crossing; the win for those is batching / the task-group).

**Native batch is stable and the winners are wired.** The 2026-08-11
"unreliable under Bun canary" concern does NOT reproduce on the current runtime:
a fresh 12-op stability probe (`scripts/bench-batch.ts --probe`) passes 40/40
per op — no corrupt buffers, no crash (the original repro was a script bug:
wrong unpacker for the flat `crc32BatchPacked` wire). The batch FFI entry points
expose the measured winners — `signCookie` (n≥4), `verifyCookie` (n≥4),
`hmacSha256` (n≥4), `hmacSha256Verify` (n≥16), `csrfVerify` (n≥16), plus
`fnv1a64`/`jsonValid` — with thresholds from `bench/results/batch-selection.json`.
The JS `batch` facade and the `runTasks` task-group wrapper were removed
(2026-08-17, cleanup): castrum dropped the C-ABI symbol and the wrappers had no
production consumers — they degraded to per-op JS loops. The raw `*BatchPacked`
FFI entry points remain and are what `scripts/bench-batch.ts` measures.

**Pair-parse regression fixed.** Core pair parsing previously routed N≥4 inputs
through the native batch, which measures SLOWER than the JS scalar parser at
every batch size — the scalar path is used exclusively. The batch pair-parse
entry points and the `parseQueries`/`parseCookies` wrappers were removed
(2026-08-17, cleanup); `parseQuery`/`parseCookieString` remain.

**Pure-TS parity fix.** `hmacSha256`/`hmacSha256Verify` fallbacks now use the
native 64-hex contract on every backend (previously Bun→hex but Node→raw, so
pure-JS sign→verify was broken).

### 2026-08-14 (later) — median-driven FFI re-selection (`FFI_WINS`)

`scripts/bench-ffi.ts` measures the **real C-ABI path** (ffi op + required JS
unpack) against the exact JS fallback the wrapper would otherwise run, using
the **median of 5 interleaved trials** for noise stability. This exposed a gap:
several ops that castrum's NAPI-based `select-native` measured as JS wins were
already covered by the C-ABI surface but hard-wired to JS in ignex. Under the
~10-20ns C-ABI crossing (vs ~100-350ns NAPI) those flip to wins.

Proven median gains (reproduced across repeated runs) → wired via an `FFI_WINS`
override in `packages/native/src/runtime.ts` (applies only while the C-ABI
transport is live; NAPI/Node keep the castrum decision, where they lose):

| op | median ratio vs JS | JS path it replaces |
|---|---|---|
| `fnv1a64` | ~38-46× | pure-TS loop (was already native) |
| `jsonValid` | ~2.0-2.1× | `JSON.parse` |
| `validateIpv6` | ~1.6-2.1× | `node:net` `isIP` |
| `hmacSha256` | ~1.4-1.5× | `Bun.CryptoHasher` |
| `randomToken` | ~1.3-1.3× | `crypto.getRandomValues` |
| `etag` | ~1.08-1.14× | `crc32` + hex |

Ops that stay on JS **even on C-ABI** (median-measured): `cookiePairs`
(~0.78×), `formPairs` (~0.88×), `validateEmail`/`validateUuid`/`validateIpv4`
(~0.1-0.3× — tight JS regexes), `crc32` (~0.68× — `Bun.hash.crc32` SIMD wins).
Note: `scripts/native-bench.ts` reports a misleading
"queryPairs native x1.54" — that's a false positive (both sides are the same JS
fallback, differing only in the string→bytes conversion); `bench-ffi.ts` measures
the true C-ABI path.

**`queryPairs` is now selected past 512B — probe-gated** (`SIZE_GATES.queryPairs`
+ `src/decode-compat.ts`). Measured 2026-09 with the wrapper's UTF-8 encode
counted: 1.04× at 589B, 1.14× at 1.1KB, **1.19× at 2.2KB**; below ~440B JS wins
(0.98-1.06×), so the gate keeps those on JS. It took a **castrum fix** to get
here: the shared Rust form decoder used to THROW `query: parse failed` on a
malformed escape and decode invalid UTF-8 lossily (17,496 of 20,011 fuzzed inputs),
where JS `decodeURIComponent` throws and the fallback returns the segment raw.
castrum 0.9.5 makes that decoder implement the JS contract in ONE place (used by
the packed parsers, the query→JSON writer, and the route stack); the probe keeps
older addons on the JS path automatically.

**AEAD is transport-split, not "native loses".** `aeadEncrypt`'s static table is
`js` because the addon (NAPI) transport loses (0.86-0.93×); on the C-ABI it WINS
by a wide margin — 2.02× @64B, 1.94× @79B, 1.73× @512B, 1.47-1.64× @2-4KB — so it
lives in `FFI_WINS` and Bun gets the native path. `aeadDecrypt` is native on both
(3.06× napi; 1.35-2.44× C-ABI).

### 2026-08-14 (later) — full native surface benchmark (`scripts/bench-native.ts`)

`bench-native.ts` measures the rest of the `@ignex/native` surface (JSON Schema
validation, the compiled-once stateful classes, and the scalar crypto/codec ops
that go through NAPI on ignex) with the same median method. Findings:

- **JSON Schema validation — the native fast-gate was a REGRESSION, now fixed.**
  Core's `nativeFastAccept` re-serialized the already-parsed body
  (`JSON.stringify`) then re-parsed it in the native engine — measuring
  **0.01–0.06× vs validating the parsed object with Ajv directly (12–100×
  slower)** at every doc size. `core/src/data/schema.ts` now routes **parsed
  objects straight to Ajv** (the proven-fast path); native is only attempted
  when the input is already raw bytes/JSON string (where native parse+validate
  wins for large docs). All fast-gate parity tests still pass.
- **`createAcceptNegotiator` — wired to native.** It was hard-wired to the JS
  engine despite castrum `opImpl` = native and a measured **~1.7–1.9× median
  win** on the compiled-once `negotiate` call. Now native-backed (try/catch →
  JS fallback). NOTE: native wins on the steady-state call; constructing
  per-request measures ~0.5× — compile once and reuse (the "compiled
  negotiator" contract).
- **Already-wired native winners (verified):** `jwtSign` (~1.3×), `jwtVerify`
  (~3.6×), `passwordHash` (~1.3×), `aeadDecrypt` (~2.6×), `brotliCompress`
  (~3×), `brotliDecompress` (~12×) — all bound native via `opImpl`.
- **Confirmed JS stays (median-measured):** `conditional` (~0.08×), `rateLimit.check`
  (~0.09× — native only in the ingress pipeline), `templateRender` (~0.38×),
  `sseEncode` (~0.15×), `wsFrameEncode/Decode` (~0.13-0.23×), `wsAcceptKey`
  (~0.63×), `multipartParse` (~0.9×), `parseMediaType` (~0.4×),
  `parseAcceptEncoding` (~0.35×), `jsonPatch` (~0.3×); `gzip` uses `Bun.gzipSync`
  (rust loses to Bun's native). `aeadEncrypt` is parity/noisy (0.87–1.47×) —
  left as-is.
- Artifacts: `scripts/bench-native.ts` (`bun run bench:native:all`),
  `bench/results/native-selection.json`.

## 2026-08-12 — wiring + measured gate decisions

End-to-end measurement (`bun run bench:server`) of the AOT-compiled server
(native-on vs `IGNEX_NATIVE=off`, interleaved median-of-3) shows the current
native integration is **at parity** with fallback (rps ratio ~0.97–1.00, p50
ratio ~0.96–1.02 across all routes) — the native layer neither loses nor wins at
the compiled-server level. All per-op decisions below are therefore made on
micro-benchmark + semantic-fit evidence, not on assumptions.

**Wired this round (safe wins):**

- **Compression plugin threshold fix (the single biggest win).** Bun sets no
  `content-length` on any `Response`, so the plugin's `threshold` pre-check never
  fired and every response (even a 36-byte `/health`) was buffered + compressed —
  under concurrency that path cost **~2.3ms/request**. The plugin now buffers the
  body once, applies the threshold on the REAL size, skips tiny bodies, and sets
  `content-length`. `/health` 3.16ms → 1.02ms (2.7×).
- **Static large responses: compile-once + precompress.** `/catalog` (120-item
  template) and `/api/big` (256KB JSON) were single-thread CPU-bound under
  concurrency (render + gzip serialize on one core); raw-Bun won by precomputing.
  They now render/compress once at module load and serve the cached bytes
  (`content-encoding` set → compression plugin skips). 0.04–0.08× → 0.81–0.87×
  of raw-Bun.
- **Real-workload benchmark:** `bench/real-data.ts` fixtures, 6 real-data app
  routes, `bench/servers/raw-bun-server.ts` (naive baseline), and per-route
  isolated measurement (`scripts/bench-server-routes.ts`). See
  `docs/perf-methodology.md` §4 for the full table.

- **Native preflight pipeline is now a default request stage** (`nativePreflight()`
  in the example app, previously opt-in). One castrum FFI call per request enforces
  the default URL/header/query limits before the app handler (and can enforce
  CORS/rate-limit/JSON-schema via `options`). **Bridge fix:** castrum's
  `createPipeline` defaults `readBody: true` — it reads the request body and
  consumes the stream, which breaks the framework's later lazy body reads.
  `createNativePipeline` now forces `readBody: false` (framework owns the body),
  exposed as `NativePipelineOptions.readBody` + the plugin option. No-op without
  the addon; smoke 44/44 in both modes.
- **Body JSON size guard** (`http/body.ts`) now measures the **raw wire bytes**
  captured at parse time instead of re-serializing every parsed body with
  `JSON.stringify` to measure it — free and more correct (whitespace-heavy
  bodies are now correctly rejected; consistent with the `content-length`
  pre-check).
- **Accept-Language locale matcher** (`content/i18n.ts`) precompiles a
  lowercased-tag → locale `Map` once per `createI18n` (was re-lowercasing the
  supported list + allocating `Object.keys(catalogs)` on every request).

**Measured and NOT wired (gate decisions):**

- **Rust structured-log writer — not built.** Spike (Bun): `JSON.stringify` of
  the 6-field access-log payload is **0.26µs**; `pino.info` full line is **0.76µs**;
  `new Date().toISOString()` is **0.40µs**. A Rust kv→JSON writer must pack the
  fields + cross FFI + return a buffer — realistically **≥0.5–0.8µs** — so it
  cannot beat `JSON.stringify` for small payloads (FFI marshaling alone exceeds
  the whole JS cost). Rust would only win for large/nested payloads, which the
  access-log path never produces. pino stays; no regression risk.
- **castrum `SchemaValidator` — not wired into runtime Ajv.** Measured: ajv
  accepts `{"id":"5"}` for `type: number` (coerces to 5), castrum `fast_schema`
  **rejects** it (string ≠ number). The framework's Ajv is configured with
  `coerceTypes/removeAdditional/useDefaults`, so the native zero-DOM validator
  (validate-only, no mutation) is semantically incompatible as a drop-in or a
  pre-gate — it would reject requests the framework currently accepts and
  transforms. Throughput is also not a win on the interpreted path (native
  ~1.69µs vs ajv ~0.04µs on already-valid objects). **Recommendation:** expose a
  per-schema "pure validation" opt-out of coercion; only then route those
  schemas through `createSchemaValidator`.
- **Native batch pair parsing — kept on JS (fresh 2026-08-14).** Scalar
  `cookiePairs` / `formPairs` lose on single inputs (x0.78 / x0.88 with the
  2026-09 decoder; scalar `queryPairs` WINS past ~589B and is selected there —
  see above), and the batched `*BatchPacked` pair parsers ALSO lose to the JS
  scalar parser at every batch size (batch/js ≈ 0.16–0.66 in
  `bench/results/batch-selection.json`). Core `parseQueries`/`parseCookies`
  therefore use the scalar path (the old threshold-4 batch wiring was removed as
  a regression).

## What's wired today (measured — native where it wins)

> **The selection table (`packages/native/src/selection.ts`) is the single
> authoritative source for which implementation each op binds to.** The tables
> below are a human summary; when they disagree with the table, the table wins.
> Flipping an op is a one-line edit to `SELECTION` — no framework code changes,
> and every consumer (including the unified `backend` facade) picks it up.

**Native is used (wins or parity, measured with `bun scripts/native-bench.ts`):**

| Area | Core module | Native primitive(s) | Measured |
| --- | --- | --- | --- |
| Hashing | `data/cache.ts`, `compiler/utils/hash.ts` | `fnv1a64` (C-ABI), `crc32` (C-ABI) | `fnv1a64` **x33**; `crc32` **1.9×** on the C-ABI (19.2ns vs `Bun.hash.crc32` 36.7ns) — but Bun's builtin wins **5.5×** on the napi transport, so it lives in both `BUN_WINS` and `FFI_WINS` |
| Crypto | `security/*` | `hmacSha256`, `jwtSign/Verify`, `signCookie/Verify`, `csrfToken/Verify`, `passwordHash/Verify`, `aeadEncrypt/Decrypt`, `randomToken`, **EdDSA JWT** | proven wins (argon2 ~18x, csrf ~13x, cookie-sign ~9x, aead **1.5-2.0×** on C-ABI, EdDSA JWT sign **1.80×** / verify **1.45×**). The EdDSA ops were pinned-but-not-resolving until 2026-09: napi exports `jwtSignEddsa`, the op name is `jwtSignEdDsa`, so the symbol check failed and the JS fallback ran |
| Compression | `plugins/compression.ts` (native buffered gzip) | `gzipCompress` | native zlib-rs |
| Templates | `content/template.ts` | `renderTemplate`/`createTemplate` (minijinja) | compiled renderer |
| Validation | `@ignex/native` (`validation.ts`) | `validateUuid`/`validateIpv6` (C-ABI `cstring`) | native **1.13×** (uuid) / **2.49×** (ipv6) on varied input. `validateEmail` (JS 3.6×) and `validateIpv4` (JS 1.75×) deliberately stay JS — the Rust cstring round-trip costs more than the JS regex |
| Route manager | `plugins/native.ts` (`nativePreflight`, opt-in) | `createNativePipeline` (ingress pre-flight) | native pipeline |
| Rate limiting (opt-in) | `plugins/ratelimit.ts` (`native: true`) | `createRateLimiter` (Rust fixed-window) | see note below |
| Eager init | `createApp.init()` | `initNative()` (rayon pool + dlopen at boot) | removes first-request latency |

**Deliberately on the fast pure-TS path** (measured with the current addon on
large ≥128-byte inputs — a single napi FFI crossing + packed-buffer unpack is
**slower than plain JS** for these small operations):

| Area | Core module | Wrapper | Measured (native : JS) |
| --- | --- | --- | --- |
| Query | `data/query.ts` | `queryPairs` → native ≥512B (probe-gated) | **x1.04–1.19** native past the gate; js below (x0.98–1.06) |
| Cookies | `http/cookies.ts` | `cookiePairs` → JS | **x0.78** (native loses) |
| Form bodies | `http/body.ts` | `formPairs` → JS | **x0.88** (native loses slightly) |
| Multipart | `http/body.ts` | Bun `req.formData()` | **Bun wins 4-5x** at 64-512KB (native x0.21-0.24) |
| SSE | `http/sse.ts` | `sseEncode` → JS | **x0.28** (native FFI marshal loses) |
| ETag | `etag` | JS crc32 | parity (x0.92) |
| Conditional 304 | `http/conditional.ts` | `createConditionalRequest` → JS | **x0.08** (native per-call construction loses ~12x) |
| Accept negotiation | `createAcceptNegotiator`, `parseAcceptEncoding` | JS | parity |
| Media type | `parseMediaType` | JS | native marked @deprecated (slower) |
| JSON Schema | `data/schema.ts` (`compileValidator`) | `createSchemaValidator` → JS / Ajv | **x0.08** (native loses; pinned via `MEASURED_JS_WINS`) |
| AEAD encrypt | `security/crypto.ts` | `aeadEncrypt` → JS | **x0.69–0.76** (native loses; `aeadDecrypt` x3.06 stays native) |

> The raw native batch FFI entry points (`*BatchPacked`) remain available for
> apps that batch large inputs (where FFI amortizes); the JS `batch` facade and
> the `runTasks` task-group wrapper were removed (2026-08-17, cleanup). The
> scalar wrappers pick the fastest stable implementation per primitive; parity
> is the contract.

## Castrum fixes made for ignex compatibility

- **WebSocket accept key (bug):** castrum's `WS_MAGIC` GUID was
  `258EAFA5-E914-47DA-95CA-5AB5DC11BE85` (wrong). Fixed to the RFC 6455 GUID
  `258EAFA5-E914-47DA-95CA-C5AB0DC85B11` in `rust/payload/websocket.rs` (and the
  JS baseline) + unit test; addon rebuilt.
- **UUID validation parity:** castrum's `validate_uuid` accepts **version-4
  UUIDs only**; the TS fallback regex now matches (was `[1-5]`).
- **`randomToken`** returns hex-string bytes (not raw bytes) — wrapper decodes,
  not hex-encodes.
- **Raw-class surface:** the `.node` exposes napi *classes* (`ConditionalRequest`,
  `AcceptNegotiator`, `SchemaValidator`, `TemplateRenderer`) — the `create*`
  factories are TS-client-only. Bridges construct the classes directly.

**Exposed in `@ignex/native` (available for apps/plugins, not yet wired into
core default paths):**

- `createAcceptNegotiator` — RFC 7231 negotiation (specificity → q → order).
  Core `content/i18n.ts` was NOT rewired because its base-language matching
  (`en-US` → `en`) is a deliberate feature native doesn't provide.
- `createSchemaValidator` — returns `null` when the addon is unavailable **and**
  whenever the median audit measures the JS path faster (currently always:
  native is **0.08x** of Ajv on the probe and 1.4–1.6x *slower* than
  `JSON.parse` + Ajv on the real 15KB order body, at every size). Ajv is the
  oracle, so core keeps validating with Ajv; the override lives in `SELECTION`
  (`MEASURED_JS_WINS`) and is re-checked by `bun run bench:native:all`.
- `multipartParse`, `etag`, `parseMediaType`, `mediaTypeMatches`,
  `parseAcceptEncoding`, `gzip/brotli`, `wsFrame*`, `jsonValid/jsonPatch` —
  exposed; core intentionally keeps Bun-native / streaming paths where they're
  already optimal.

## Route manager (the native pre-flight pipeline)

`plugins/native.ts` exports `nativePreflight(options)` — an opt-in
`IgnexPlugin` that embeds castrum's Rust **8-stage ingress pipeline** (trust /
IP, CORS, rate-limit, body-guard, JSON-schema, cookies/query) as an `onRequest`
stage. When native is unavailable, CORS preflight uses a TypeScript fallback;
other configured enforcement fails closed with 503 rather than silently dropping
security checks. An unconfigured plugin remains a no-op. When native is available
it short-circuits with the pipeline's terminal response (204 CORS preflight, 429,
413, 400/422) before the app handler runs.

```ts
import { nativePreflight } from "@ignex/core";

const app = createApp({
  plugins: [
    nativePreflight({
      options: {
        cors: { allowOrigin: ["https://app.example.com"] },
        rateLimit: { limit: 120, windowMs: 60_000 },
      },
    }),
  ],
  handler: (ctx) => new Response("hello"),
});
```

The bridge itself is `@ignex/native` `createNativePipeline(options)` →
`NativePipeline` (guarded, caches the module + pipeline, and normalizes
castrum's outcome into a small `NativePreflightOutcome`). Any native failure
resolves to a non-terminal outcome — the addon can never break a request.

### 2026-08-13 — typed stages + measured activation decisions

The pipeline's dormant stages are now first-class, **typed** and **tested**
through the bridge (`packages/native/test/ingress-stages.test.ts` proves
rate-limit → terminal 429 and CORS preflight → 204/403 end-to-end):

- `nativePreflight` now accepts top-level `rateLimit` and `cors` conveniences
  (plus a typed `options: NativeIngressOptions`), merged into the single
  ingress option bag:

  ```ts
  nativePreflight({
    rateLimit: { limit: 120, windowMs: 60_000 },
    cors: { allowOrigin: ["https://app.example.com"] },
  });
  ```

- **Rate limiting — single owner.** The pipeline's fixed-window stage and the
  `rateLimit` plugin's `native: true` both use Rust fixed-window limiters; do
  NOT enable both for the same budget or requests are double-charged. Prefer
  the pipeline (`nativePreflight({ rateLimit })`) for IP-based fixed-window;
  use the `rateLimit` plugin only for custom `keyGenerator`s or the
  sliding-window/token-bucket algorithms (TS-only).
- **CORS — split by design.** The pipeline answers OPTIONS preflight entirely
  in Rust (terminal 204 echoing the allowed origin + baked security headers,
  403 for denied origins). The OK-path `access-control-*` echo stays with the
  JS `cors()` plugin (dynamic origins / expose headers / max-age). Plugin
  order matters: the pipeline short-circuits preflight only when
  `nativePreflight` runs before `cors()` in the plugin array.
- **Hot-path gate (`skipWhenSafe`, default on).** The pipeline is skipped for
  requests whose verdict it cannot act on: no `Origin` at all, and now ALSO an
  `Origin` the configured allowlist ACCEPTS on a non-preflight request while
  CORS is the pipeline's only decision stage. A non-terminal "allow" is dropped
  by the OK path (only a TERMINAL response consumes the native verdict — the
  OK-path `access-control-*` echo is owned by the JS `cors()` plugin / Bun's
  default header sink), so running the pipeline there only pays a native
  crossing. Measured: 21.3 us -> 17.9 us per such request (-16.2%), ~10.7 us on
  a 60-param payload. Preflights and non-allowlisted origins still reach the
  pipeline; any `rateLimit`, `schema`, body/JSON guard or trust-proxy config
  keeps it live for every request.
- **Measured hot/cold split (2026-09-11).** Native wins where no JS values are
  materialized (terminal reject/preflight) and loses where they are: pairs
  20.2 us native vs 13.3 us JS; a valid body 40.2 us vs 19.2 us (JSON.parse +
  precompiled Ajv); an INVALID body 12.7 us vs 20.1 us (native 1.58x faster).
- **The FFI crossing is NOT the bottleneck — measured.** Raw symbol call
  `ffi.crc32(8B)` = **43 ns** (inside Bun's documented 10-50 ns), an empty-plan
  route call = 546 ns, and the full route call = 20.4 us: crossing **0.2%**,
  Rust parse **48%**, JS decode of the result wire **46%**. FFI vs NAPI is
  identical on the same op. Native loses the hot path because it re-parses data
  JS already has and must re-materialize every pair as a JS string, while the JS
  parser returns zero-copy slices.
- **Schema validation — deliberately NOT moved into the pipeline.** The bulk
  route (`routes/api/orders.post.ts`) now declares its body schema and lets the
  compiled precompiled-Ajv prelude validate it — measured ~7.7x faster than
  castrum `fast_schema` on this payload (Follow-up #2 above, reconfirmed by the
  median audit in the perf baseline). Moving validation into the pipeline's
  `schema` stage would require `readBody: true` (buffering the body in the
  pipeline and handing it to the framework), which reworks the lazy-body
  contract and risks streaming uploads — for a saving of only the extra FFI
  crossing. Non-goal; the declarative body schema is the stable choice.

## 2026-08-25 — native-flow hardening + batch/responder wiring

A reliability audit of the native flows produced four P0 memory-safety/DoS
fixes, full observability for silent degradations, and first-class wrappers
for two measured-but-unwired features:

**Memory safety (packed-wire decoders fail fast).** `packed.ts` now validates
every length/count against the buffer BEFORE reading (structural bounds:
`count ≤ remaining/min-item-bytes`, per-field `pos+len ≤ buf.byteLength`).
Under Bun the ffi readers (`read.u32(ptr)` / `CString(ptr, off, len)`) are raw
pointer dereferences with no bounds knowledge — a corrupt or hostile wire used
to risk uncatchable SIGSEGV; under Node `subarray` clamped silently (divergent
garbage). Malformed wires now throw `PackedWireError`; the route runner's
existing catch treats any decode failure as "native result unusable" → JS
prelude (byte-parity preserved). Same guard on the route result header
(`readRouteResult` requires ≥8B) and the session-open wire.

**Bounded body reads in the compiled native prelude.** The emitted body
prelude read via an unconditional `await req.arrayBuffer()` BEFORE the native
2 MiB limit applied — an adversarial chunked request could buffer up to Bun's
128 MiB server cap per in-flight request. It now emits `readBodyBounded()`
(new core helper): content-length pre-check → incremental stream read that
aborts with `BodyParseError(413)` the moment the running total crosses the
cap. A native `errorCode === 413` verdict also throws directly instead of
falling through to the slower JS re-parse.

**Ingress short-write defense.** `runOnce` decoded the pooled verdict object
whenever `w > 0`; a SHORT positive write (< `outDataStart`) decoded STALE
fields from the previous request (cross-request bleed of status/rate-limit
numbers into terminal responses). Any write `< L.outDataStart` is now treated
exactly like a fault (degradation report + fail-closed/open policy).

**Rate-limiter fallback eviction is amortized O(1).** The old `evictIfOver`
scanned the WHOLE Map on every insert past `maxEntries` to remove ONE key — a
unique-IP flood pinned ~1M entries (~100–200 MB) AND turned every subsequent
check into a full-map scan. Overflow inserts now drop the insertion-oldest key
in O(1) (bound: `maxEntries + 1`), with the full expired-window sweep running
only every 256th overflow insert.

**Observability.** Addon load failures, auto-mode ffi bind/self-test failures
and route-surface absence report through the telemetry sink (were debug-gated
or silent). Degradation events are ALWAYS counted: `degradationCounts()` /
`degradationTotal()` expose the true magnitude even after the once-per-op
console line has fired (new `"self-test-failed"` kind). Route compile failure
now distinguishes "surface absent" from "symbols present but descriptor
rejected" (ROUTE_DESC_VERSION skew) instead of misdiagnosing both as a missing
surface. The fused session ops gained a bind-time seal→open self-test (mismatch
→ degrade to signCookie/verifyCookie with a report) and fully bounds-checked
wire decoding.

**CI pins the castrum revision.** Both workflows previously built castrum from
the floating default branch while production installs `^0.9.1` — CI validated a
moving target. `CASTRUM_REF` now pins the exact tested SHA (bump procedure
documented inline; align `packages/native/package.json` + `vendor/castrum.d.ts`
deliberately).

**Typed batch wrappers (the measured winners finally have callers).**
`signCookieBatch`/`verifyCookieBatch` (n≥4, ~2×), `csrfVerifyBatch` (n≥16,
~4×), `hmacSha256Batch`/`hmacSha256VerifyBatch` (n≥4/n≥16) wrap the raw
`*BatchPacked` NAPI symbols with threshold dispatch: below threshold or
without the addon they are plain loops over the scalar impls (byte-parity,
never slower than DIY); a native attempt that throws degrades to the loop and
reports. Validated unpackers (`unpackByteItems` etc., plain-Uint8Array
normalized per the deep-equality convention) are exported alongside.

**Lean responder first-class.** `nativeRouteHandler`/`NativeRouteSnapshot` are
re-exported from `@ignex/core`. They remain opt-in for embedders (raw
Bun.serve handler, no lifecycle stages) — the compiled prelude stays the
framework default because plugins/hooks/error semantics live there.

## 2026-08-22 — interpreted-router hot path + format-validator decision

Two measured-gate decisions from the castrum survey (`/home/adeel/poc/castrum`):

1. **Memoized path compilation (wired).** The interpreted router recompiled a
   RegExp + keys array on EVERY request (`matchDynamic` → `pathToRegex`).
   Route paths are a finite registration-time set, so `compiledPathFor`
   (`http/router-utils.ts`) caches compiled paths (bounded FIFO, 512 entries)
   and the router uses it — pure JS, zero risk, removes per-request regex
   compile from the interpreted hot path.
2. **Native `format` validators as Ajv formats (deferred).** castrum's
   `validateEmail/Uuid/Ipv4/Ipv6` are ~2.9× faster than the pure-JS
   ajv-formats implementations, but their accept/reject sets are not proven
   byte-identical to ajv-formats (RFC grammar drift), and `data/schema.ts`'s
   native fast-gate already excludes `format` schemas. Per the parity rule,
   the swap is deferred until a parity corpus proves identical accept/reject
   behavior — until then, `format` validation stays on ajv-formats.

Deferred from this pass (need castrum-side work + measured gates, tracked in
the castrum repo): pooled `*Into` variants in core hot loops, the 15 unwrapped
`*BatchPacked` entry points, `FormParser`, and a fast object→native transport
for parsed-body schema validation (the `derive` API is the natural fit).

## Adding a function

Follow `docs/adding-a-feature.md` section D: implement the fallback, export
wrapper + `*Fallback`, add parity vectors to
`packages/native/test/native.test.ts`, and (for core wiring) a core test that
holds with and without the addon. Only wire a native path when its output is
**proven identical** (see Performance notes).

## 2026-08-21 — castrum sync: lean native-stack responder + hot-path ports

Synced the latest castrum working-tree changes into `@ignex/native`:

- **Header-packing fast paths** (`ingress/`, synced from castrum's
  `gatherRawHeadersPacked`): a plan selecting no headers short-circuits to the
  shared empty block; a CORS-only plan on a non-preflight request returns a
  **cached origin block** (the packed block is a pure function of the typically
  constant `Origin` — no per-request UTF-8 encode, no scratch write); a
  cookie+cors plan on a request with no `Cookie` header reuses the same cached
  block, and the already-fetched cookie is handed down to the general path
  (no second `headers.get('cookie')`). Pre-encoded header names + the shared
  per-header size guards (`MAX_COOKIE_HEADER_BYTES` / `MAX_SMALL_HEADER_BYTES` /
  `MAX_XFF_HEADER_BYTES`) now match castrum's single policy.
- **u32-halves i64 decode** (`decodeVerdict`): `rateResetMs`/`retryAfterMs` are
  read as two `getUint32` halves instead of `getBigUint64` — no per-read BigInt
  boxing (~10ns/read off the hot path; bit-identical result).
- **`NativeRoute.runParts(query, cookie, body)`**: the compiled handlers' hot
  path uses `castrum_route_run_parts` when available, passing query/cookie as
  engine-transcoded strings and body bytes without allocating or copying a
  packed frame. Embedded-NUL inputs, NAPI, and older addons retain the original
  pre-encoded frame path. The compiler emits `runParts(...)` for eligible
  routes, and `parseQuery`/`parseCookies` are exposed on the compiled route.
  Measured on Bun 1.4.4: 1.25 → 1.01 µs for a small query+cookie and 9.04 →
  8.71 µs for 60 query pairs + 30 cookies.
- **Lean native-stack responder** (`nativeRouteHandler` + the router `native`
  route kind, synced from castrum's `routes/native.ts` + router `native` spec):
  a route whose plan is only parse+verdict (parseQuery/parseCookies/
  requireJsonBody/validateBody) runs ONE native call with NO CORS/rate-limit/
  security/IP/metadata envelope — 400 for non-JSON under `requireJsonBody`, 422
  for schema failure, 413 for an oversized body, then the responder builds the
  2xx from the decoded snapshot. Measured in castrum ~580ns cheaper per request
  than the full-pipeline responder (+34% RPS at the HTTP level).

`IGNEX_FFI_MODE=auto` binds the C-ABI (`bun:ffi`) transport on Bun, and the
native-preflight pipeline runs the direct C-ABI `createNativeIngress` when the
framework owns the body. Per-route `nativeRoutes` is **opt-in** (`false` by
default at every optimization level): end-to-end measurements favored the lean
JS route prelude, so teams should enable it per workload and verify with
`verify:native:route` plus `bench:server`. Native remains optional in either
mode, with pure-TS parity.

### 2026-08-21 (later) — usage-only native prelude (castrum-aligned query/cookie parse)

The per-route native prelude now fires for **any** route that reads query or
cookies — not just validated routes. A schema-less route like
`for (const [k, v] of ctx.query)` used to parse in JS via `URLSearchParams`
(~5.7µs for a 20-param query); it now runs the Rust parse in ONE native call
and seeds `ctx.query` with `NativeQueryParams` (`packages/core/src/data/query.ts`)
— a read-only URLSearchParams-compatible facade over the native pairs
(iteration, `.get`/`.has`/`.getAll`/`.size`/`.toString`/`.forEach`, `null` on
miss for `?? default` parity) with no URLSearchParams construction on the
request-parse path (~1.4µs total, ~4× cheaper). `ctx.cookie` seeds from the native pairs via the
standard lazy cookie jar. When the addon is absent the lazy getters stay —
byte-parity preserved. This is the same move castrum's router makes (its
`/api/users` bench route parses query+cookies natively at ~90k RPS vs ~48k for
the JS `URLSearchParams` path on this host).

### Adaptive primitive execution

`createAdaptiveExecutor` is the reusable synchronous native/JS dispatcher for
workloads whose crossover depends on payload size. `jsonValid`, `queryPairs`,
and `queryPairsStats` use it automatically. `SIZE_GATES` supplies the cold-start
preference; four buckets (the gate boundary, 4 KiB, 64 KiB, and unlimited) then
learn independently from 1-in-64 sampled calls. Each bucket bootstraps both
implementations, re-probes the non-preferred one every fourth sample, and only
switches beyond a 10% hysteresis band. Unsampled calls use a boolean choice with
no clock read or choice allocation.

Native availability and compatibility probes still win over learning: an
unavailable addon or an incompatible query decoder always takes the JS path.
Both paths retain their existing parity contracts, and sampled exceptions still
propagate after being recorded. Set `IGNEX_ADAPTIVE=off` to
keep the measured size-gate priors without learning. `IGNEX_SIZE_GATES=off`
continues to disable both the gates and their adaptive layer, restoring the
static `SELECTION` decision for emergency rollback.

Use `choose(bytes)` + `record(choice)` in built-in hot paths to avoid callback
closures, or `execute(bytes, native, js)` for convenience in application code.
`snapshot()` exposes each bucket's EWMA durations, sample counts, and current
choice. Learning is process-local and deliberately does not mutate `SELECTION`.

### Adaptive native execution (`nativeRoutesAdaptive`)

`nativeRoutes: true` pins the native-vs-JS choice at AOT time.
`nativeRoutesAdaptive: true` (implies native emission) keeps the AOT plan
fixed but lets each **validated** route choose its implementation per request,
learning from sampled timings under the current system load — the same
sampled-EWMA + load-aware model castrum's loader uses for its batcher,
re-expressed in `packages/native/src/route-policy.ts`
(`createRouteExecutionPolicy`) so the hot path never crosses packages and
never awaits. How the decision works:

- **Request-size buckets.** Each route models two buckets — small (<512B of
  query+cookie+body bytes) and large — because the native/JS cost ratio
  depends on payload size (the FFI crossing amortizes differently).
- **Sampled measurement, no hot-path cost.** Steady-state requests cost one
  counter increment + one comparison (no clock read, no allocation). 1-in-64
  requests per bucket allocate a small choice token that starts the monotonic
  clock AFTER all request I/O (the bounded body read stays before
  `chooseExecution`) and closes the span at the END of the prelude — so the
  native path and the full JS fallback (parse + validate + body prelude) are
  measured over the same work.
- **Bootstrap + bounded exploration.** The unmeasured mode is probed first
  until both have ≥16 samples per bucket; after that the non-preferred mode
  is probed every 4th sampled request, so the learned comparison never goes
  stale as load changes.
- **Hysteresis.** A mode must lead by >10% to take over; inside the band the
  current preference holds. Load changes (CPU contention, co-tenancy, a
  castrum build that shifts the native/JS ratio) move the choice with damping
  instead of oscillating.
- **Cold-start priors** come from the measured selection ratios (queryPairs
  x0.28, cookiePairs x0.105, validators x0.007): body-verdict routes start
  native at every size, query routes start native only in the large bucket,
  cookie-only routes start JS everywhere — and learning corrects them.

Usage-only preludes (schema-less query/cookie reads) stay static
always-native: their JS fallback is the context's lazy getters, which would
record a near-zero "JS" span and poison the model. The learning itself is
pinned by deterministic injected-clock tests
(`bunx vitest run packages/native/test/route-policy.test.ts`); benchmark with
`bench:server` before and after enabling on a real workload.

## Performance notes

- Only use castrum primitives that beat the JS/Bun baseline (`rust.*` proven
  registry). **Skip the `@deprecated` ones** — native is *slower* than JS for:
  `jsonParse` (~5×), `crc32` (~3.7×), `urlEncode/Decode`, `brotli*`,
  scalar `parseMediaType`, `httpDate`, batch `templateRender`,
  `base64Encode`, `hexEncode`, `urlResolve`/`urlEncodeQuery`, and `jsonPatch`
  is marginal.
- Winners worth wiring: validators, HMAC/JWT-verify, argon2, AEAD, multipart,
  WS frames, query/cookie/form/http parsers, `jsonSumIds`, `fnv1a64`,
  `jsonValid`, the compiled instances (`ConditionalRequest`,
  `AcceptNegotiator`, `SchemaValidator` for large schemas).
- `packages/native/src/vendor/castrum.d.ts` is a hand-maintained **subset** —
  the exact native contract ignex relies on. Keep it in sync with the installed
  castrum version (see matrix below).

## castrum ↔ ignex compatibility matrix

| ignex feature | castrum contract (pinned) |
| --- | --- |
| Rust primitives | `fnv1a64`, `crc32`, `jwtSign/Verify`, `queryParsePacked`, `cookieParsePacked`, `formParsePacked`, `TemplateRenderer`, `SchemaValidator`, `etag`, `multipartParse`, `wsFrame*`, `sseEncode`, `gzip/brotli`, `hmacSha256`, `aead*`, `passwordHash/Verify` |
| Route manager | `createPipeline` (TS integration layer) |
| Entry normalization | `mod.rust ?? mod` (Bun namespace vs Node flat) |

`@ignex/native` pins `castrum` via `optionalDependencies` (`^0.9.1` registry;
workspace `file:` checkouts are dev-only via `IGNEX_NATIVE_PATH`).
Compatibility releases should bump castrum's minor version and add a
`test/compat/ignex-contract.test.ts` in the castrum repo asserting this exact
surface, so the contract is guarded by castrum's own CI.

## Bun builtins decision matrix

> **Source of truth for "use Bun internals when runtime = Bun".** Every row is
> backed by a measured ratio from `scripts/bench-bun-internals.ts`
> (`bun scripts/bench:bun-internals`), which writes `bench/results/bun-internals.json`.
> A swap ships only when the Bun builtin is **≥ 1.0× the implementation it
> replaces (median, interleaved trials) AND byte-compatible**. Otherwise the
> row records "keep" and the code stays as-is. This mirrors castrum's decision
> matrix (`docs/bun-builtins-decision-matrix.md` in
> `/home/adeel/poc/castrum`) / the `BUN_WINS` set in
> `packages/native/src/selection.ts`.
>
> Swaps are re-measured with `bun run bench:bun-internals`; the shipped
> winners are baked by `scripts/select-native.ts` into `src/selection.json`.

Measured on `Bun v1.4.0-canary` (Linux), 2026-08-20, 5 interleaved trials.

| Bun builtin | Current impl | Ratio (bun/current) | Verdict | Wiring |
|---|---|---|---|---|
| `Bun.write` | `node:fs/promises writeFile` / `writeFileSync` | **3.80×** | **swap (async CLI writes)** | `cli` `writeFileEnsuringDir` + `hook` registration. Sync bootstrap (`env.writeEnvKeys`), atomic persists (`jobs-store` tmp+rename), and once-per-build compiler artifact/cache writes stay `node:fs`. |
| `Bun.file(path).text()` | `node:fs readFile` | 0.82× | keep | Reads stay node:fs — faster. |
| `Bun.file(path).stat()` | `node:fs stat` | 1.00× | parity | No change to `http/files.ts` (node stat stays). |
| `Bun.Glob` scan | `node:fs readdir` recursion | 0.79× | keep | Dir scans stay node:fs. |
| `Bun.escapeHTML` | hand-rolled regex `escapeHtml` (`plugins/openapi.ts`) | 0.06× | keep | Hand-rolled is ~16× faster for typical strings. |
| `Bun.deepEquals(a,b,true)` | hand-rolled `deepEqual` (`native/src/json.ts`) | 0.35× | keep | Specialized JSON compare is ~3× faster. |
| `Bun.CryptoHasher("sha1")` | `node:crypto createHash("sha1")` (WS accept key) | **1.12×** | **swap** | `native/src/payload.ts` `wsAcceptKey` prefers Bun SHA-1. |
| `crypto.getRandomValues` | `node:crypto randomBytes` (CSPRNG) | **87×** | **swap** | `native` csrf fallback, `core` password salt, `cli` ops token. |
| `Bun.gzipSync` | `node:zlib gzipSync` | 1.77× | **already wired** | `native/src/bun.ts` `bunGzipSync` + `BUN_WINS` (baseline). |
| `Bun.hash.wyhash` | `fnv1a64` (native/TS) | **16.5×** / **917×** | **swap (runtime-local only)** | `core/src/data/cache/hash.ts` `entityTag` (module-local `fastHash`). Compiler **cache keys stay fnv1a64** (cross-runtime key stability). |
| `Bun.hash.crc32` | native addon / TS table | 0.97× / **115×** | **already wired** | `native/src/bun.ts` `bunCrc32` + `BUN_WINS` (baseline). |
| `Bun.password.hashSync` (argon2id) | native argon2id `passwordHash` | 0.16× | keep | Native Rust is ~6× faster; **do not swap**. |
| `Bun.password.hashSync` (argon2id) | scrypt fallback | 0.31× | keep | Fallback stays. |
| `Bun.password.verifySync` | native `passwordVerify` | — (throws) | keep | **Incompatible**: Bun cannot parse native/scrypt PHC strings (`PASSWORD_UNSUPPORTED_ALGORITHM`). No cross-verify. |
| `Bun.spawnSync` | `node:child_process spawnSync` | **1.19×** | **swap** | CLI subprocess exec when Bun present (`cli/src/utils/runtime.ts`). `core` TLS already uses Bun. |
| `Bun.env` | `process.env` | 0.96× | keep | `process.env` stays (parity, no churn). |
| `Bun.semver.satisfies` | manual range compare | **1.11×** | **swap** | CLI `doctor` version checks when Bun present. |
| `Bun.peek` | promise passthrough | 0.86× | keep | No fast-path benefit measured. |
| `Bun.serve({ http2 })` | `h2` config was a silent no-op (HTTP/1.1 only) | — | **feature (opt-in)** | Bun ≥1.4.1 serves HTTP/2 over TLS (ALPN). `server.h2` (alias `server.http2`) → Bun's `http2` option, gated to TLS. Default off → no behavior change. |

Rules applied:

1. **File writes → `Bun.write` only at async CLI write sites** (`writeFileEnsuringDir`, `hook` registration). Bun has no `writeSync`; sync bootstrap writes (`env.ts writeEnvKeys`), sync atomic persists (`jobs-store.ts` tmp+rename), and once-per-build compiler artifact/cache writes keep `node:fs` (no API churn for rare/one-time writes).
2. **Reads, dir scans, escapeHTML, deepEquals, password, peek, env, stat stay
   as-is** — measured slower or parity; the benchmark is the gate.
3. **`Bun.password` is not wired** — native is faster *and* Bun rejects native
   PHC strings, so any swap would break stored-hash verification.
4. **Compiler cache keys stay on `fnv1a64`** even though wyhash is ~16× faster —
   cache keys must be stable across runtimes/machines; wyhash is used only for
   runtime-local keys (`core/src/data/cache/hash.ts`).
5. **`h2` is opt-in** (`server.h2: true` + TLS), preserving the HTTP/1.1
   default and the `docs/cookbook.md` TLS guidance until the user opts in.
6. **CLI `spawnSync` sites needing Node shapes stay on `node:child_process`**
   (`create` git-init/install use `result.error`/`shell`/`stdio: "inherit"`;
   `route`/`dev` taskkill) — only the status-only `commandExists` check uses
   `Bun.spawnSync`.

### Bun 1.4 additions

New rows decided on **Bun v1.4.0** (stable, Linux) — features that replace a
third-party dep or a hand-rolled implementation, gated by the same
"≥ 1.0× AND byte-compatible" rule (or by feature parity + zero-dep where
micro-benchmarking is meaningless, e.g. process scheduling):

| Bun builtin | Replaces | Verdict | Wiring |
|---|---|---|---|
| `Bun.cron` (5-field, named schedules) | `croner` (third-party dep) | **swap — dependency removed** | `core/src/platform/scheduler.ts` `createScheduler` ticks through `Bun.cron`; expressions validated by `Bun.cron.parse` at registration. Built-in never-overlap; minute granularity. Legacy 6-field (second-precision) expressions keep working through an in-process matcher (`platform/cron6.ts`). |
| `Bun.cron.parse` | croner expression validation | **swap** | Validation gate in `resolveTransportKind` (5-field + `@named`). |
| `Bun.markdown.html()` | hand-rolled mini `md()` renderer in the debugbar | **swap (server-side)** | `debug/markdown.ts` renders the KT page to sanitized HTML (`sanitizeMdHtml` allowlist — Bun.markdown output is NOT sanitized); dashboard falls back to the mini renderer when the builtin is unavailable. |
| `Bun.stringWidth` / `Bun.sliceAnsi` / `Bun.wrapAnsi` | hand-rolled ANSI-aware column math in the CLI | **swap (CLI)** | `cli` table/column formatting (`doctor`, `route:list`) — see `utils/terminal.ts`. `NO_COLOR` still respected. |
| `bun run --parallel` | sequential `bun run … && bun run …` | **swap (repo tooling)** | Root `verify:quick` / `test:parallel` scripts fan the independent gates out concurrently (Foreman-style output). |
| `Bun.serve({ routes })` static files | `files.ts` manual range serving | **keep (feature, opt-in)** | Not adopted by default: the AOT-generated server targets `Bun.serve` handlers, and file serving needs the framework's range/conditional semantics. Re-evaluate per feature row. |

Rules applied:

1. **`croner` is fully removed** (root + `@ignex/core`); the scheduler surface
   is unchanged, and 6-field sub-minute expressions are preserved for dev/tests.
2. **`Bun.markdown` only for server-side KT rendering** — its output must pass
   through the sanitizer before reaching the dashboard (raw HTML passthrough).
3. **CLI ANSI helpers delegate to Bun builtins when present** with the same
   `NO_COLOR` behavior; no output-shape changes.
4. **`bun run --parallel` is repo-tooling only** — `verify` stays the serial,
   ordered gate; `verify:quick` is the fast dev loop.

Re-run with `bun scripts/bench-bun-internals.ts` (or `bun run bench:bun-internals`).
Results land in `bench/results/bun-internals.json`; update this section when the
ratio changes materially.

## Running the parity suite

```bash
# Fallback mode (no addon installed) — this is the default CI path:
bun run test:native

# Real-addon mode (build castrum first, then point IGNEX_NATIVE_PATH at the .node):
IGNEX_NATIVE_PATH=/home/adeel/poc/castrum/castrum.linux-x64-gnu.node \
  bun run test:native
```

The core/compiler/app suites also run green in fallback mode; on machines with
the addon installed they exercise the native paths and assert the same results
(parity is the contract).

## Follow-ups (assessed, deliberately not wired in this pass)

- **Native `etag` in `http/files.ts` / `data/cache.ts`** — would change the
  ETag *value* (crc32 vs current fnv1a64/size-mtime). Kept as-is for stability;
  the 304 decision itself is already native via `http/conditional.ts`.
- **Compression** — `plugins/compression.ts` intentionally streams via
  `CompressionStream`; native `gzip/brotli` are exposed for buffered bodies
  (e.g. compressing cached response bodies) and for apps that opt in.
- **i18n / Accept-Language** — keep the base-language matcher; native
  `AcceptNegotiator` is exposed for apps that want pure RFC negotiation.
- **Runtime JSON Schema** — keep Ajv for small docs; `createSchemaValidator`
  is the opt-in native path for large/batch schemas.
- **`nativePreflight` native-path e2e** — DONE (2026-08-11): the options bridge
  was fixed (they were passed FLAT; castrum's `createPipeline` expects them
  NESTED under `{ options }` — rate-limit/CORS/schema were silently ignored).
  `createNativePipeline` now wraps `{ options }`, the plugin builds the
  pipeline eagerly at `init()`, and `plugins.test.ts` asserts the real-addon
  terminal responses (429 + `ratelimit-*`, CORS preflight 204, oversize 413).

## Batch APIs — stable + wired winners (2026-08-14)

The native **batch/packed** APIs (`*BatchPacked`) are **stable and wired** on the
current runtime. The 2026-08-11 "unreliable under Bun canary" note described
Bun `1.4.0-canary.1+827475e21` + castrum 0.8/0.9; a fresh 12-op stability probe
(`scripts/bench-batch.ts --probe`) passes 40/40 per op on the current build
(Bun `1.4.0-canary.1+b5afcacd7`) with no corrupt buffers and no crash. The
original repro was root-caused to a script bug (wrong unpacker for the flat
`crc32BatchPacked` wire) — castrum `scripts/verify-native-batch.ts` proves
batch==scalar byte-parity.

Measured via `scripts/bench-batch.ts` (thresholds from `bench/results/batch-selection.json`):
- `fnv1a64` batch (n≥16), `jsonValid` batch (n≥16)
- `signCookie` / `verifyCookie` / `hmacSha256` batch (n≥4)
- `hmacSha256Verify` / `csrfVerify` batch (n≥16)
- Pair-parse batches (`queryParse`/`cookieParse`/`formParse`) exist for
  bulk parity but measure slower than the JS scalar at every N — core uses the
  scalar path.

The JS `batch` facade and the C-ABI task-group (`runTasks`) wrapper were removed
(2026-08-17, cleanup) — castrum dropped the task-group symbol and neither had
production consumers.

### Runtime / Bun version pin (2026-08-14)

The local Bun reports `1.4.0` but is actually the canary family
(`1.4.0-canary.1+b5afcacd7`) — it **masquerades as stable**. CI installs ONE
exact stable version — `env.BUN_VERSION` in each workflow, handed to
`.github/actions/ci-setup` (`oven-sh/setup-bun@v2`) — never `latest`, so PR CI,
the nightly sweep and the docs-site build all run the same stable runtime.
**Recommendation:** pin a stable Bun locally
(`bun upgrade --stable` or a pinned install) whenever producing definitive perf
numbers, since benches on the canary build are not directly comparable to CI
stable numbers. No code change is required — this is a tooling/benchmarking note
only.

## Rate limiting (2026-08-11)

- `@ignex/native` `createRateLimiter` — native sharded fixed-window limiter with
  a pure-TS fixed-window fallback (parity-tested). Native is **slower per-check
  standalone** (measured x0.07-0.30 vs the JS Map) — the FFI crossing loses to
  a JS Map lookup. Use the **ingress pipeline** (`nativePreflight` with a
  `rateLimit` config) for native rate limiting in a request path, where one FFI
  call amortizes all eight stages. The standalone native limiter remains useful
  where the state should live in Rust (off the JS heap).
- Core `plugins/ratelimit.ts` accepts `native: true` (opt-in) — identical
  semantics (allow up to `maxRequests` per window, then 429 until reset), with
  the fixed-window state in Rust; transparently falls back without the addon.

## Eager native init (2026-08-11)

- `@ignex/native` `initNative({ threads })` — idempotent, never throws; warms
  the rayon pool + forces addon init at boot. `createApp.init()` calls it, so
  `serve()` pays the load-time cost once instead of lazily on the first request
  (the documented "sacrifice load time for runtime" trade).

