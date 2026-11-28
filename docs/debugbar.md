# Debugbar — the developer dashboard

> A Laravel-debugbar-class observability layer, built into ignex, that turns
> "why is this endpoint slow?" and "what went wrong?" into one page. Active in
> **debug mode**, costs **one boolean check per request in production**, and
> ships its own knowledge-transfer docs so every developer — new or seasoned —
> understands how the app works without a hand-off document.

## UI tour

The dashboard is a dependency-free, tokenized developer UI (light theme via the
theme button or the `t` key, persisted in `localStorage`). It is designed for
long sessions: a grouped, collapsible sidebar, a command palette, a per-view
header, sticky table headers inside their scroll container, hover accents on
rows, tabular numerals in every metric, and a one-shot flash on freshly-arrived
traces so the live tail is visible without staring at timestamps. It keeps thin
scrollbars, `focus-visible` rings and a `prefers-reduced-motion` guard. The
design system behind it — tokens, components, accessibility bar — is documented
in [UI design system](#ui-design-system-contributors).

- **Sidebar** — a brand block (`name@version · environment`) over five labelled
  groups: **Application** (Overview), **Observe** (Requests, Errors, Logs,
  History, Routes), **Runtime** (Metrics, System, Diagnostics, State, Jobs),
  **Integrations** (Events, Clients) and **Reference** (KT, Docs, AI). Each item
  is an inline-SVG icon + label with `aria-current="page"` when active (and a
  live error count on Errors). It collapses to a 56px icon rail at ≤1100px and
  an off-canvas drawer at ≤760px; the preference persists in `localStorage`.
- **Context bar** — a `service / View` breadcrumb plus the global controls:
  live-tail pause/resume, refresh, theme and the command-palette trigger.
  Per-view actions live in the view's own header, never here.
- **Per-view header** — every view opens with a header: a title (`h1`), a
  one-line description, and — where the view has them — its own actions
  (pause/refresh/clear, copy, filters).
- **Command palette** — `Cmd`/`Ctrl-K` opens a fuzzy palette over the 16 views
  plus quick actions (refresh, pause/resume live, toggle theme, open a view);
  arrow keys / `Enter` / `Esc`, with focus trapped and restored on close.
- **Status bar** — native-addon availability, the trace ring-buffer size, and
  the keyboard map.
- **Keyboard shortcuts** — `0`–`9` switch views, `/` focuses the search box,
  `r` refreshes the current view, `t` toggles the theme, `⌘K` opens the
  palette, `Esc` clears/blurs.
- **Overview** — the standard landing page and application control panel:
  retained-window health, active requests, p95 latency, DB volume and uptime;
  prioritized findings with measured evidence, a concrete fix and a drill-down;
  recent failures, slowest routes, instrumentation coverage and shortcuts to
  routes, jobs, state, diagnostics/GC and event probes.
- **Requests** — stat cards (window count, errors, 4xx, 5xx, avg ms), a filter
  toolbar (search, method, status family — applied **server-side** via the
  `/api/requests` `q`/`method`/`status` params), and rows with color-coded
  method pills, status badges, inline duration bars and relative timestamps.
- **Request detail** — a summary strip (method pill, path, status, request id,
  ip, time, *copy curl*, *replay*) plus tabbed panels: **Overview** (stats,
  lifecycle stages, a time-breakdown panel, span tree), **Waterfall** (time
  breakdown, timeline ruler, color-coded bars, idle-gap segments, hover
  tooltips, expandable rows), **Queries**, **Headers** (redacted), **Body**
  (pretty JSON, copy), **Error** (stack, copy) and **Replay** (inline result).
- **Jobs** — status cards (queued/running/completed/failed) + recent-jobs table.
- **Events** — the unified event buffer: NATS pub/sub (published vs
  received, probe composer) **and** your app's nova realtime/WS traffic
  (server→client emits/publishes = **sent**; client→server/remote/bridge
  frames = **received**) in one table. Every row has an in/out direction
  pill, a source tag (NATS/NOVA), the precise kind, the wire event name + target
  key, byte size and a payload preview — so an end-to-end flow is traceable
  in one place. Wire the realtime side by passing the running nova handle to
  the debugbar:
  ```ts
  const nova = novaPlugin({ port: 3001 });
  export const plugins = [
    debugbar({ data: { nova: () => nova.server } }),
    nova,
  ];
  ```
  Add `novaPlugin({ trace: { capturePayloadChars: 400 } })` to see truncated
  JSON payload previews on the nova rows. Fire events for testing from the
  same view: NATS probe publishes **and** realtime emits
  (`POST /api/nova/events/emit`) — broadcast, or targeted to a user/group/
  topic/client — so consumers can be exercised without leaving the dashboard.
- **Clients** — published TypeScript/OpenAPI SDK and realtime client packages
  with local versions and git tags (`sdk-v*`) — a *tagged* vs *local only*
  badge on each card.
- **AI** — the compact `ai/summary` snapshot plus a copy-paste MCP config so
  an AI agent can connect and debug this app (see *AI debugging (MCP)* below).
- **Routes** — searchable inventory with method pills, source files and
  copy-path buttons.
- **System** — live charts for CPU / RSS / heap / event-loop delay with
  current/min/max labels and text values (accessible `role="img"` canvases),
  plus request totals and avg req/s.
- **KT** — a purpose-built onboarding surface rendered from the structured
  knowledge JSON: a header with the service name, environment badges and a
  right-aligned runtime meta block, a headline stat strip, the project map as a
  card grid (click any file to copy its path), the request flow as a stage
  pipeline, then plugins/routes/database-activity/docs/SDK and environment
  sections. Falls back to server-rendered markdown for older payloads.
- **Docs** — the repository's documentation rendered inside the dashboard:
  a sidebar inventory (same scan as KT — `debugbar({ docsPaths })`) and a
  content pane showing the selected doc (sanitized server-rendered HTML, or a
  plain-markdown fallback). Deep links: `#/docs` and
  `#/docs/<encodeURIComponent(path)>` (e.g. `#/docs/docs%2Frouter.md`).

## What you get

| Feature | What it does |
| --- | --- |
| **Request waterfall** | Every request is traced end-to-end **automatically**: each lifecycle stage (request / handler / afterHandle / …) gets its own row, and every span your code records sits inside the handler at its true position. A time-breakdown panel (per-kind ms + %, idle/unaccounted gaps) makes the bottleneck visible at a glance, and rows unfold to show attrs, origin and errors. |
| **DB timing** | Queries recorded through `ctx.debug.query()` (or the free `debugQuery()`) get their own rows with millisecond timing, what was sent (params / full wire command) and what came back (result summary / reply preview), plus a per-request `db time` / `query count` headline. MongoDB: `instrumentMongoClient(client)` captures every driver round-trip at wire level. |
| **Errors + replay** | Every error (handler throw, hook failure, 5xx) is captured **classified** — the same fault the terminal report prints: origin · kind · code, the retryable verdict, the operator "what to fix" hints and the sanitized cause chain — together with its stack. Any stored request can be **replayed** with one click — re-issued through the live server, full routing and hooks — and the fresh result (status, duration, body) is shown inline. |
| **Logs** | Structured log capture: `ctx.debug.log(level, msg, attrs)` / the free `debugLog()` helper are correlated to the active request trace, and `console.*` calls are mirrored in (still printed). Level/text/time filters; click a row for the full record, or its *request ↗* link to jump to the request waterfall. |
| **History** | Everything (traces, spans, logs, samples) is persisted to a local SQLite db and survives restarts. Query the archive by time/text/method/status/errors/min-duration and reopen any past trace with its full span tree — post-mortems included. |
| **Metrics** | Per-route request/error counters and duration histograms with p50/p95/p99 estimates, system gauges and custom counters — plus a **Prometheus text endpoint** so Grafana boards scrape ignex directly, no agents. |
| **Diagnostics** | Leak detection with evidence: heap/RSS growth slopes (R²-gated), event-loop saturation, in-flight requests that never drain. One-click **run full GC** separates cache growth from a true leak. |
| **State** | A snapshot of application + process state: runtime facts, memory breakdown, environment-variable *names* (values never exposed), route/plugin inventory, feature flags. |
| **System profile** | CPU, RSS, heap and event-loop delay are sampled continuously and charted, alongside request totals (avg / p95 duration, error count, in-flight requests). |
| **Published SDK list** | The KT page lists the published SDK (name, version, location, files) generated by `ignex sdk`. |
| **KT — knowledge transfer** | A generated "how this app works" page for new developers: the **project map** ("where things live" — routes/models/middleware/hooks/views/config/lib/database probed on disk, with the route-file conventions), the repo's **documentation inventory** (every markdown doc with its title), the real route map (from the compiled `manifest.json` or the router) with per-route usage, registered plugins, lifecycle stages, the **DB activity actually observed** across retained requests (normalized statements + call counts + total time + the routes that ran them), span kinds, published SDK metadata, environment and runtime info. |
| **Docs panel** | The repo's markdown docs rendered in the dashboard — enter the framework docs without leaving the debugbar; cross-links from the KT page. |
| **Function-call graph** | Each request detail shows the span tree (parent/child call graph) plus the waterfall, so you can see exactly what called what, when, and for how long. |
| **Application overview + insights** | The landing page turns existing traces, metrics, logs and diagnostics into prioritized findings. Each carries measured evidence, a concrete recommendation and a direct link to the failing request, query list, logs, metrics or runtime controls. Coverage counters show when missing instrumentation—not healthy behavior—might explain an empty panel. |

## Insight rules

Overview analyzes the **current retained trace ring** plus the runtime analyzer's
sample window; it is a development aid, not a durable alert history. Minimum
sample gates prevent one warm-up request from becoming an alarm. Findings are
sorted critical → warning → info and capped at 20.

| Rule | Detection | Severity |
| --- | --- | --- |
| Request failures | Any thrown error or 5xx; latest failure links to its Error tab | Warning; critical at ≥3 failures and ≥10% of the window |
| Client-error spike | ≥5 4xx responses, ≥20% of a window with ≥10 requests | Warning |
| Slow request window | Retained-request p95 ≥1 s with ≥3 requests | Warning; critical ≥3 s |
| Slow route tail | Route histogram p95 ≥500 ms with ≥3 observations | Warning; critical ≥2 s |
| Repeated query / N+1 | Same normalized top-level DB span ≥3 times in one request | Warning; critical ≥10 repetitions |
| Slow query | Top-level DB span ≥250 ms | Warning; critical ≥2 s |
| Error logs | One or more error records in the live log ring | Warning; opens Logs for caught as well as uncaught failures |
| Runtime trends | Existing heap/RSS, event-loop and in-flight request diagnostics | Preserves the diagnostic's info/warning/critical severity |
| History persistence | SQLite reports an active persistence error | Warning; live tracing continues |

Repeated-query detection ignores DB spans nested under another DB span, so an
ORM operation and its driver wire round-trip are not double-counted. Query
parameters are not needed for detection and are not copied into finding evidence.

## Enabling

```ts
// src/app.config.ts
import { debugbar } from "@ignex/core";

export const plugins = [
  // ... your other plugins
  debugbar(),   // dashboard at /__debugbar
];
```

`debugbar()` is **on by default only in explicit debug mode**
(`NODE_ENV === "development"`, or `IGNEX_DEBUG=1`), and **off otherwise** —
including when `NODE_ENV` is unset (a staging box stays dark unless you opt
in). Where disabled, its only per-request cost is a single boolean check.

**New scaffolds ship it by default**: `ignex create` writes a baseline
`debugbar()` into every generated `src/app.config.ts` (alongside `session()`
and `openapi()`). Because the plugin self-disables outside debug mode and marks
itself dev-only, the compiled server drops it from the lifecycle at boot — a
default-mode `debugbar()` in your config costs nothing in production.

**How it disappears from a production build.** The compiler does not merely
disable the plugin at boot — it removes it from the bundle:

1. **Analysis** (`packages/compiler/src/phases/analysis/dev-only-plugins.ts`)
   finds every reachable `debugbar(...)` call in the app-config `plugins`
   export and decides what is *provably disabled*: everything in a
   production-shaped build (`ignex build --compile`, or `NODE_ENV=production`
   with no `IGNEX_DEBUG=1` at build time), and `debugbar({ enabled: false })`
   in any build.
2. **Rewrite** — for a production shape, `debugbarStubRewrite` removes the
   `debugbar` specifier from the `@ignex/core` import and rebinds the name to a
   local factory returning the inert `{ name: "debugbar", __ignexDevOnly: true }`.
3. **Tree-shake** — with the import gone, the bundler drops the dashboard SPA,
   the observatory endpoints and the `TraceStore` (megabytes) from the artifact.

Two edges are deliberate: an aliased import (`import { debugbar as db }`) is
treated conservatively and never eliminated, and a non-literal `enabled:`
expression is kept rather than guessed. The debug primitives themselves are not
part of the root barrel either (`@ignex/core/debug` only, D-015), so even
before tree-shaking runs a production bundle has no path to the debug graph.

**Token auth never rides in API query strings.** Endpoints accept the
`x-debugbar-token` header or the path-scoped HttpOnly `__debugbar_token`
cookie. Visiting `/__debugbar/?token=…` once performs the handshake: the token
is validated in constant time, an HttpOnly cookie is set (scoped to the
dashboard mount), and the request redirects to the token-less path — so the
token does not persist in per-request URLs, access logs, or referrers. The
cookie also carries `Secure` on HTTPS. The shared endpoint table enforces the
same gate in AOT and interpreted-router modes, including SSE ticket minting;
only static assets and the ticket-consuming stream use their documented
public/ticket mechanisms.

**The gate is armed by default.** Leaving `token` unset generates an ephemeral
token at boot and the console prints the one-shot `?token=` URL — the
dashboard is a window onto credentials, request bodies and process state, so
debug mode never silently serves it open. Pass an explicit string to use your
own value; `token: ""` restores the open gate for a deliberate loopback-only
setup (the MCP debugger and scripts authenticate with the
`x-debugbar-token` header / `IGNEX_DEBUGBAR_TOKEN`).

The dashboard is served at `http://localhost:<port>/__debugbar/` (the bare
mount redirects there). When the debugbar is active, its URL is **logged to
the console at boot**:

```
[ignex] debugbar: https://localhost:3000/__debugbar/ — overview + actionable insights, waterfall + replay, logs, metrics (Prometheus), leak diagnostics, SQLite history, NATS events, KT docs (debug mode)
```

If the actual serving URL differs from the boot hint (custom hostname,
`port: 0`, `https: false`), the exact URL is logged again on the first traced
request.

The example app opts in via its own `DEBUG` flag. The production `dev`/`build`
scripts build the production shape (the debugbar is eliminated by construction),
so use the debug-shaped script instead — it builds the plugin-enabled bundle
into `packages/app/dist-dev/` and runs it:

```sh
bun run dev:debug           # example app → open /__debugbar
```

(The script sets `DEBUG=true` for both the build and the server; that env value
is what makes `src/app.config.ts` register the `debugbar()` plugin.)

> **In production** (`NODE_ENV=production`) the plugin cannot boot unless you
> explicitly set `IGNEX_DEBUG=1` in the process — an explicit
> `enabled: true` in config is overridden there (a one-time warning explains
> it). This keeps a stray `DEBUG=true` env file from shipping a dev toolbar
> into production. Outside production, `enabled: true` forces it on (e.g. a
> staging box behind a VPN); `enabled: false` forces it off anywhere.

## Production impact: zero

The debugbar is a **development tool** — a production build must not pay for
it, and doesn't. Three layers guarantee that:

1. **Build-time elimination.** When the compiler builds a production artifact
   (`ignex build` by default — see below, `--compile`, the explicit
   `production` option, or `NODE_ENV=production` at build time, without
   `IGNEX_DEBUG=1`), it proves every reachable `debugbar()` in your
   `plugins` array — default mode, `enabled: true`, or any runtime
   expression — can never legitimately boot, and **eliminates it from the
   per-request lifecycle**: routes keep constant-response hoisting,
   usage-specialized contexts and sync fast paths exactly as if the plugin
   were never there. An explicit `debugbar({ enabled: false })` is eliminated
   in any build. The only way to keep the toolbar inside a production-built
   artifact is `IGNEX_DEBUG=1` at build time — an explicit opt-in that also
   flips the build back to dev-shaped instrumentation.

   > **`ignex build` defaults to a production shape** (since it emits the
   > deploy artifact): the toolbar, observatory stack and per-request tracing
   > instrumentation are treeshaken out even when the build shell has no
   > `NODE_ENV` set, and the artifact bakes its production shape
   > (`__IGNEX_PROD_BUILD`) so launching it bare cannot re-enable dev tooling.
   > Pass `--dev` for a dev-shaped artifact (e.g. to attach the debugbar to a
   > staging build), or set `IGNEX_DEBUG=1` at build time to keep the toolbar
   > inside an otherwise production-shaped build. In config-driven builds
   > (`builder.ts`, CI scripts) the same knob is the compiler's
   > `production: true` option.
2. **Runtime self-elimination.** Even when a dev-built artifact is later run
   with `NODE_ENV=production`, a disabled `debugbar()` marks itself
   `__ignexDevOnly` and the compiled server filters it out of the lifecycle at
   boot — zero per-request hook costs in production. And the runtime guard
   means an `enabled: true` instance cannot switch itself on in a prod
   process without `IGNEX_DEBUG=1`.
3. **Zero-cost context.** `ctx.debug` is a prototype getter returning a shared
   no-op — production contexts carry **no extra field**; the plugin only
   swaps in a per-request API (via `Object.defineProperty`) while actively
   tracing in debug mode.
4. **Cache-safe elimination.** The build cache fingerprint includes
   `NODE_ENV` / `IGNEX_DEBUG` and the explicit `production` option (the
   elimination inputs), so a production build can never poison the dev cache
   with eliminated routes — and vice versa. A dev build after a prod build
   still ships the full-context pipeline for a kept `debugbar()`.
The compiled-server tests assert this concretely: a `production: true` build
contains **no** debugbar code — not the dashboard SPA, not the observatory
endpoints, and not the Events panel's tooling (the unified-buffer merge and
the manual `nova/events/emit` fire path are part of the same eliminated
graph).
Verify it yourself: build with `NODE_ENV=production`, boot, and `GET
/__debugbar/` returns 404 with normal routes unaffected.

> To run the dashboard against a production-built artifact (e.g. a staging
> box), set `IGNEX_DEBUG=1` — at build time it keeps the toolbar in the
> artifact (and the full-context pipeline for that build), and at runtime it
> lets the plugin boot inside a prod process. Prefer gating it out of the
> plugin list entirely in production configs.

## Options

```ts
debugbar({
  path: "/__debugbar",        // mount path
  maxTraces: 500,             // in-memory ring buffer size
  captureBody: true,          // request + textual response bodies, capped at 256 KiB each
  systemSampleMs: 1000,       // CPU/memory sampling interval (0 = off)
  token: "secret",            // require x-debugbar-token header / __debugbar_token cookie
  serviceName: "my-api",      // shown in the dashboard + KT page
  version: "1.4.2",
  manifestPaths: ["dist/manifest.json"],   // AOT route map for the KT page
  sdkPaths: ["dist/sdk/package.json"],     // published-SDK metadata probes
  docsPaths: ["docs", "."],                // KT documentation inventory scan roots
  projectRoot: ".",                        // where the KT project map + docs scan probe
  // NATS event tracking (Events panel). URL defaults to $NATS_URL.
  nats: {
    url: "nats://localhost:4222", // nats:// or tls:// host[:port]
    subjects: ["events.>"],       // subscribe for inbound tracking
    maxEvents: 500,               // ring buffer of tracked events
    connect: true,                // dial at startup (failures are recorded, never thrown)
  },
  plugins: ["myPlugin"],      // extra plugin inventory for the KT page
  dispatch: (req) => app.handler(req),     // explicit replay dispatcher
  // Structured log capture (Logs panel). console mirroring is on by default;
  // disable it or resize the in-memory ring here.
  logs: { console: true, maxRecords: 2000 },
  // SQLite persistence (History panel). ON by default in debug mode at
  // <cwd>/.ignex/observatory.db — batched WAL writes + retention pruning.
  persist: {
    path: ".ignex/observatory.db",
    flushIntervalMs: 1000,
    maxAgeSec: 7 * 24 * 3600,   // retention window
    maxRows: 100_000,           // hard per-table cap
  },
  // Nova (FlatBuffer realtime transport) probe — what fired (sent/received),
  // shown in the Events panel's realtime section + the MCP `debug-nova-events`
  // tool + the AI summary's nova block.
  data: { nova: () => nova.server },
})
```

The NATS integration is **zero-dependency**: a minimal core-protocol client
(INFO/CONNECT/PING/PONG/PUB/SUB/MSG) over Bun's TCP sockets — no npm package
needed, JetStream-free by design. Publishing from your own code works through
the same tracker so the Events panel sees it:

```ts
import { NatsEventTracker } from "@ignex/core/debug";
const tracker = new NatsEventTracker(); // reads $NATS_URL
tracker.start();
tracker.publish("orders.created", { orderId: "o-1" }); // recorded in the Events panel
```

## Tracing from your code

`ctx.debug` is always present — it is a shared **no-op** unless the plugin
replaced it for the current request — so handlers can call it unconditionally
and pay nothing in production:

```ts
export default get(async (ctx) => {
  // Time a database query (kind: "db") — headline metric in the dashboard.
  const user = await ctx.debug.query(
    "SELECT * FROM users WHERE id = ?",
    [ctx.params.id],
    () => db.query("SELECT * FROM users WHERE id = ?", [ctx.params.id]),
  );

  // Time any async work.
  await ctx.debug.span("enrich: fetch profile", "http", async () => {
    return fetch("https://profile.internal/users/" + user.id);
  });

  // Record a cache operation with a known duration.
  ctx.debug.cache(true, "user:" + user.id, 0.4);

  // Record an error against this request (surfaces in the Errors view).
  ctx.debug.error(err);

  return ctx.json({ user });
});
```

### Free helpers (`@ignex/core/debug`)

Code that has no `ctx` (DB drivers, SDKs, utilities called from anywhere in
the request's async chain) can use the ALS-propagated free functions — they
attach to the currently-executing request automatically:

```ts
import { debugQuery, debugSpan } from "@ignex/core/debug";

export async function findUser(id: string) {
  return debugQuery("SELECT * FROM users WHERE id = ?", [id], () => runSql(...));
}
```

`debugSpan(name, kind, fn)` and `debugQuery(sql, params, fn)` — both no-ops when
no request trace is active (background jobs, production, plugin absent).
Other helpers are reached through `ctx.debug` (see the `DebugApi` surface):
`ctx.debug.event(name, attrs)`, `ctx.debug.error(err)` and `ctx.debug.cache(...)`
record an instantaneous note, an error, or a cache hit/miss against the current
request.

### Span kinds and the waterfall

| Kind | Color | Typical use |
| --- | --- | --- |
| `lifecycle` | cyan | framework stages (request / handler / response) |
| `db` | blue | queries, transactions |
| `cache` | green | cache get/set/invalidate |
| `http` | purple | outbound fetches |
| `render` | amber | templates, file serving |
| `auth` | pink | JWT / sessions / guards |
| `custom` | grey | anything else |
| `error` | red | failed spans |

## How the waterfall works

The plugin traces the request **automatically** — no instrumentation needed in
your handlers to see the shape of a request:

- Every lifecycle stage becomes a row: `request` (the onRequest hooks),
  `beforeHandle`, **`handler`** (the big one), `afterHandle`, `mapResponse`,
  `afterResponse` and `trace` — each with its own bar and exact duration.
- Every span your code records (`ctx.debug.*` / the free helpers) sits inside
  the handler row at its true position, so a slow query, cache miss or
  outbound HTTP call is visible immediately.
- **Where the time went** — both the Overview and Waterfall tabs show a
  time-breakdown panel: a stacked bar + per-kind rows (db, cache, http,
  render, auth, lifecycle, custom) with milliseconds and % of the total.
- **Idle gaps** — time between spans that no row accounts for (event-loop
  waits, untraced I/O) is drawn as thin hatched segments, so "what is this
  request waiting on?" has an answer.
- Rows are **expandable**: click any bar to unfold its details (span kind,
  start/duration, attrs like the query text or target URL, origin stack
  frame, error). Bars are sized relative to the total request duration;
  hovering shows the exact start/duration; failed spans carry the `x-circle`
  icon and open spans (request cut short) are flagged with the `clock` icon.

## Errors and replay

The debugger does not paraphrase a failure: it carries the **same fault the
terminal report prints** (see [`docs/errors.md`](errors.md)). `toFault` runs
once on the failure path, and the result rides the trace — so the dashboard, the
history archive, the AI summary and the MCP tools all show the identical
classification.

- The **Errors** view lists every request that carried an error (thrown handler,
  failed hook, validation failure, 5xx), badges each row with its **fault code**
  (`IGN_DB_CREDENTIALS`, `VALIDATION_ERROR`, …) and offers a **fault-code filter**
  built from the codes actually present in the window.
- The request detail's **Error** tab leads with the classification: origin ·
  service and kind badges, the fault code (click to copy), the HTTP status the
  boundary answered with, the one-line `what`, the driver's own `message`, the
  `where` frame, the retryable verdict — then **What to fix** (the operator
  hints), the **Cause chain (innermost last)** and any structured
  **Configuration check** issues. The stack is the *last* card: a stack answers
  "where", the fault answers "why" and "what do I change".
- The **waterfall and span tree** anchor the failure: the span that broke carries
  the fault code next to its message, the error row carries
  origin/kind/code/retryable as attributes, and the span the request failed in is
  marked (its id is `faultSpanId`). A span failure the handler **caught** is
  classified too — the trace stays a 200 while the row still says *why* the span
  failed.
- **Replay request** re-issues the exact stored request (method, path,
  headers, body when captured) through the live server — native route table,
  hooks, plugins all run — and shows the fresh status, duration and body.
  Replayed requests appear in the list as new traces so you can diff runs.

> Replay of requests with a body requires `captureBody: true`. Sensitive
> headers (authorization, cookie, api keys) are stored for replay fidelity but
> **redacted** in the dashboard API.

The `fault` object on `GET /api/requests/:id` (and on a rebuilt
`GET /api/history/:id`) is the full classification — `code`, `origin`, `kind`,
`status`, `summary`, `message`, `detail`, `service`, `retryable`, `hints`,
`causes`, `issues`, `errorName`, `where`. List rows carry the compact form
(`code`/`origin`/`kind`/`service`/`where`) plus the exact `?code=` filter.

## Source positions (sourcemaps)

A compiled artifact reports failures in BUNDLE coordinates
(`dist/__server.js:50935:24`), which are useless when debugging. Everything the
debug layer reports is remapped back to the original TypeScript instead:

- **Fault `where`** (the terminal report AND the dashboard's Error tab /
  `fault.where`), **`Trace.errorStack`**, span **`origin`** and the error-event
  span's `where` attr all resolve to `.ts` positions.
- The compiler emits a source map next to the server bundle by default
  (`sourceMap: true` → `<out>.js.map`); the reference app's debug build does the
  same (`packages/app/builder.ts` sets `sourceMap: debug`, so `dist-dev/` ships a
  map while the production artifact stays map-free). Bun does **not** apply
  source maps to runtime stack traces itself, so `@ignex/core` ships its own
  remapper: frames whose file has an adjacent `.map` are translated back through
  the v3 VLQ mappings (negative-cached — files without maps pass through
  untouched).
- One seam drives both consumers: the debug layer installs the resolver
  (`installSourceFrames()`, called when the debugbar activates) and registers its
  frame remapper with the error system, so the fault the dashboard shows and the
  fault printed on stderr agree — including for boot failures.
- A frame is chosen by usefulness, not by position: **application code first**,
  then the dependency/framework frame that raised the error, and a source-mapped
  frame beats a compiled one. Synthetic `native:` / `node:` frames name no file
  and are never reported (`where` is simply omitted when nothing else is left).
- **Your code is named, and the machinery is grouped away.** Every failure
  carries `faultFrames` (`app`, `internal`, `appWhere`): the frames split into
  business logic vs framework/dependency/generated. `appWhere` survives the one
  case that would otherwise defeat this — a dependency raising the error across
  an `await`, where Bun truncates the error's stack at
  `processTicksAndRejections` and no application frame is left; the span that
  failed recorded the caller chain where it started, and that is where the path
  comes from. The Error tab shows `in your code` above `raised in`, its stack card
  splits **Your code** from **Framework & dependencies**, and `/api/ai/summary`
  reports the same `appWhere` per recent error.
- Independent of sourcemaps, `GET /api/requests/:id` resolves the matched
  route's repo-relative **source file** from the AOT manifest and returns
  it as `sourceFile` (e.g. `src/routes/users/[id].get.ts`); the request
  detail's meta panel shows it as the `source` row.

## System profile

CPU, RSS, heap and event-loop delay are sampled every `systemSampleMs` (the
interval is unref'd — it never keeps the process alive) and charted as
sparklines, alongside request totals: traced count, error count, avg and p95
duration.

## Logging (Logs panel)

Three ways in, one store:

```ts
// inside a request — correlated to the current trace automatically
ctx.debug.log("warn", "payment retry", { attempt: 2 });

// anywhere else (jobs, libs) via the ALS-propagated helper
import { debugLog } from "@ignex/core/debug";
debugLog("error", "cache backend down", { backend: "redis" });
```

- **Console mirroring** — `console.debug/log/info/warn/error` are mirrored
  into the Logs panel (source `"console"`) while still printing normally.
  Disable with `debugbar({ logs: { console: false } })`.
- **Filters** — `GET /api/logs` accepts `level` (minimum), `q` (substring),
  `traceId`, `since`/`until` and `limit`; the dashboard toolbar exposes all of
  them plus a SQLite toggle for the persisted archive.
- **Log detail** — click a row to open the full record: message, structured
  fields, level/source/time and its request correlation. The *request ↗*
  button (and the row's trace link) jumps to the owning request's waterfall.

## Database capture (Queries tab + wire monitor)

Every query recorded through `ctx.debug.query()` / the free `debugQuery()`
gets a timed `db` span — and `params` accepts any JSON-safe payload
(positional SQL binds as an array, a Mongo filter/options document as an
object), stored verbatim as WHAT WAS SENT. The Queries tab shows each
query's duration, sent payload (expandable) and result summary / reply
preview; a `↳` marks wire-level round-trips nested under an ORM operation.
Nested `db` spans are excluded from the per-request db-count/db-time
aggregates, so totals stay truthful even when both layers record.

Two ways to capture MongoDB traffic:

**ORM boundary wrapping** (what the reference app does): if all your DB calls
funnel through one accessor/proxy, wrap it with `debugQuery()` — the call
args become the sent payload and the result summary is captured
automatically. See `packages/app/src/db.ts`, gated by `env.DEBUG`.

**Driver command monitor**: `instrumentMongoClient(client)` hooks the
`mongodb` driver's APM events so every actual wire round-trip inside a
traced request is recorded with the full command (`find app.gigs`), the
reply preview and the driver-reported duration:

```ts
import { instrumentMongoClient } from "@ignex/core/debug";

// BEFORE opening connections — pooled connections snapshot the flag at
// construction, so an already-warm pool stays silent.
instrumentMongoClient(mongoClient);
await mongoClient.connect();
```

## Metrics + Grafana (Metrics panel)

Every finalized request feeds per-route aggregates keyed by method + route
pattern (`GET /users/:id`) — request/error counters, status families and a
duration histogram with p50/p95/p99 estimates — while system gauges update on
each profiler sample. App code can add counter series through
`MetricsRegistry.incCounter()` (exported from `@ignex/core/debug`).

Two read shapes:

| Endpoint | Shape |
| --- | --- |
| `GET /api/metrics` | JSON snapshot (totals, gauges, counters, per-route rows) |
| `GET /api/metrics/prometheus` | Prometheus text exposition (`text/plain; version=0.0.4`) |

Point a Prometheus scraper at the exposition endpoint and Grafana just works:

```yaml
scrape_configs:
  - job_name: ignex-dev
    scrape_interval: 5s
    metrics_path: /__debugbar/api/metrics/prometheus
    static_configs:
      - targets: ["localhost:3000"]
```

Metric families: `ignex_http_requests_total{route}`,
`ignex_http_requests_errors_total{route}`,
`ignex_http_request_duration_ms_bucket/_sum/_count{route}`,
`ignex_db_queries_total{route}`, `ignex_process_rss_mib`,
`ignex_process_heap_used_mib`, `ignex_event_loop_delay_ms`,
`ignex_active_requests` and app counters as `ignex_counter{name,…}`.

## Leak diagnostics (Diagnostics panel)

The analyzer fits least-squares trends over the trailing sample window
(default 10 min) and gates them by R², so noise never becomes a false alarm:

| Rule id | Detects | Severity ladder |
| --- | --- | --- |
| `heap-growth` | Sustained heap climb (MiB/min + fit quality) | warning ≥0.5 MiB/min → critical ≥4 |
| `rss-growth` | Native/buffer growth outside the JS heap | same thresholds |
| `event-loop-saturation` | p95 loop delay across the window | warning ≥50 ms → critical ≥200 ms |
| `active-requests-growth` | In-flight requests that never drain (hanging awaits) | warning |

Each finding ships measured evidence (slope, R², min/now/peak, window) and a
concrete recommendation — both in the dashboard and over MCP. The **run full
GC** action (`POST /api/diagnostics/gc`) forces a collection and reports freed
MiB: after GC, healthy memory falls back toward its floor and stays there; a
leak resumes climbing from the floor.

## Persistence + history (History panel)

Debug mode persists everything — finalized traces with spans, structured
logs, system samples — to a WAL-mode SQLite db (`bun:sqlite`, zero new
dependencies). Writes are batched (1 s flush timer) so the request hot path
only queues; retention pruning keeps the file bounded.

```ts
debugbar({
  persist: {
    path: ".ignex/observatory.db",
    maxAgeSec: 7 * 24 * 3600, // default retention
    maxRows: 100_000,
  },
  // persist: false → disable entirely
});
```

Because the archive is local and durable, the History panel answers "what
happened before I opened this?" and survives restarts:

- `GET /api/history?since=&until=&q=&method=&status=&error=1&minMs=&limit=` —
  persisted summaries, newest first;
- `GET /api/history/:id` — one fully reconstructed trace (span tree included);
- `{path}/api/meta` → `features.history` reports whether persistence is live.

## Application state (State panel)

`GET /api/state` snapshots what the process actually looks like right now:
runtime facts (Bun/platform/pid/uptime), memory breakdown, environment
variable **names** (values are never exposed), route/plugin inventory, store
sizes and feature flags.

## Event buffer (Events panel)

The **Events** view is a single in-memory buffer that interleaves two
transports so you can see, side by side, what the app **sent** and what it
**received** over the wire:

- **NATS bus** (when `nats` is configured or `$NATS_URL` is set) — the
  zero-dependency tracker subscribes to `subjects` (default `events.>`) and
  records every matching message; publishes made through the tracker
  (dashboard composer, `NatsEventTracker` in your app) are recorded too,
  **including failures** (server down, not connected), so the panel always
  shows *what happened*. Resilient: a missing/broken NATS server never
  crashes the app; failures become error rows and the tracker reconnects with
  backoff.
- **Nova realtime (WS)** (when `data.nova` is wired, see the *Events* feature
  above) — read from the nova transport's own trace ring: `out.emit` /
  `out.publish` rows (what the server sent to clients) and `in.client` /
  `in.remote` / `in.bridge` rows (what the server received from a WS client,
  a peer instance, or the NATS bridge), newest first, with per-event counts
  and frame sizes. Payload previews appear when the ring captures them
  (`novaPlugin({ trace: { capturePayloadChars } })`); otherwise the panel
  shows a hint with the exact option.

In the view: stat cards per source (events, sent/received, errors, bytes), a
live table (time, in/out direction pill, source tag NATS/NOVA, event/subject +
→ target key, size, truncated payload), a free-text filter across both
sources, a source filter (All/NATS/Nova), and **clear buffer**, which drops
both the NATS rows and the nova trace ring.

**Firing events for testing** (no `curl`, no leaving the dashboard):

- **NATS** — the **publish composer** sends probe events (`orders.created` +
  JSON payload → `POST /api/events/publish`) and records the attempt
  (including failures) in the buffer.
- **Realtime (nova)** — the **emit composer** fires a wire event against the
  running nova server → `POST /api/nova/events/emit` with
  `{ name, payload?, target? }`. `target` is blank for a broadcast emit or
  `user:u-42` / `group:premium` / `topic:room` / `client:c-1` to target one
  recipient. It routes through nova's events hub, so **server-side consumers
  and subscribed clients both receive it** — perfect for checking a
  `recive-fe`-style consumer end to end. Unregistered event names surface
  the hub's error back in the composer. (Requires the events layer, which
  `novaPlugin` enables by default.)

## Published clients (Clients panel)

The **Clients** view answers "what did we ship to frontend teams, and where?"
It probes the SDK packages and frontend clients (`sdkPaths` + `clientPaths` —
directories with `package.json`, the `package.json` itself, or `sdk.json`) and
combines them with git state:

- **Local** — package name, version, location and shipped files, read straight
  off disk.
- **Git tags** — `git for-each-ref` (cached 30s, refreshed by
  `GET /api/clients?refresh=1`) lists the `sdk-v*` tags — the release signal
  `ignex sdk --push` creates — so a package shows as **tagged** when its tag
  exists, **local only** otherwise.
- **SDK vs client** — `kind: "sdk"` packages (TypeScript/OpenAPI SDKs) and
  `kind: "client"` packages (the typed realtime client) are shown with
  distinct badges and their platforms.

## AI debugging (MCP)

An AI agent can connect to a **running** app's debugbar over MCP and debug
issues directly — no context dump, no full logs. Point any MCP client at the
`@ignex/mcp` server with two env vars:

```jsonc
{
  "mcpServers": {
    "ignex-debug": {
      "command": "bunx",
      "args": ["@ignex/mcp"],
      "env": {
        "IGNEX_DEBUGBAR_URL": "http://localhost:3000/__debugbar",
        "IGNEX_DEBUGBAR_TOKEN": ""   // only if debugbar({ token }) is set
      }
    }
  }
}
```

Tools (the dashboard's **AI** view shows this config + the tool list):

| Tool | What the agent gets |
| --- | --- |
| `debug-summary` | **one compact JSON** — the five highest-priority actionable insights (category, severity and recommendation), recent errors **with their fault classification** (code, origin, kind, service, retryable, innermost cause, hints) and a fault-code histogram, slow traces, event stats, clients **plus the observatory block** (leak verdict, recent warnings, persistence state). The token-efficient entry point. |
| `debug-requests` | recent traces, server-side filtered (`error`, `q`, `method`, `status`, `limit`); `q` also matches the fault code |
| `debug-request` | full trace: span tree, waterfall timings, queries, redacted headers, stack |
| `debug-replay` | re-issue a stored request through the live server |
| `debug-logs` | structured logs filtered by level/text/trace; `persisted: true` reads the SQLite archive |
| `debug-metrics` | per-route aggregates + gauges; `format: "prometheus"` returns the raw exposition |
| `debug-diagnostics` | leak findings with evidence + recommendations; `gc: true` forces a collection first |
| `debug-state` | application/process snapshot (memory, env names, features) |
| `debug-history` | SQLite-persisted traces across restarts (filters + single-trace reconstruction) |
| `debug-events` / `debug-event-publish` | inspect the unified event buffer (NATS + realtime, sent + received), publish NATS probe events |
| `debug-system` | CPU/RSS/heap/event-loop profile |
| `debug-clients` | published SDK + client state (local version, git tags) |
| `debug-kt` | the "how this app works" markdown — instant onboarding |

Flow: `debug-summary` → spot an error or a leak verdict → `debug-request`
for the spans → `debug-replay` to reproduce → `debug-logs` /
`debug-diagnostics` for correlated evidence → `debug-event-publish` to test
the event flow.

## KT — knowledge transfer

Implementation: `packages/core/src/debug/kt.ts` collects the snapshot;
`knowledge-markdown.ts` renders it without filesystem or runtime dependencies.
Both use `span-kind-names.ts` for the span inventory and descriptions. The
existing `formatKnowledgeMarkdown` export from `kt.ts` remains available.

The **KT · How it works** page is generated from real artifacts, never prose —
it answers the questions a new developer asks on day one:

- **Where things live** — the conventional app directories (`src/routes`,
  `src/models`, `src/middleware`, `src/hooks`, `src/views`, `src/config`,
  `src/lib`, `db`) are probed on disk and listed with what they contain and
  what they're for, plus the route-file conventions (the filename IS the
  URL: `users/[id].get.ts` → `GET /users/:id`).
- **Documentation** — every markdown doc in the repo (scanned in `docs/` and
  the project root by default; tune with `debugbar({ docsPaths })`) listed
  path → title, extracted from each file's first heading. README first. Each
  row cross-links to the **Docs** panel (`#/docs/<path>`), which renders the
  file in place.
- **Database activity** — every `db` span across the retained request traces
  aggregated into normalized statement patterns: action verb, table, call
  count, total time, and which routes performed it. This is what the app
  *actually does* to the database, not what a schema diagram claims. Empty?
  The page explains how to record queries (`ctx.debug.query()` /
  `debugQuery()`).
- The route map — from the AOT `manifest.json` artifact (per-route usage,
  hooks, response type) or the interpreted router's registrations,
- the registered plugin inventory with descriptions,
- the lifecycle stage inventory,
- the span kinds your app can emit,
- the published SDK metadata (from `ignex sdk` artifacts),
- the environment + runtime (Bun version, platform, pid, NODE_ENV, PORT…).

Hand a new developer the URL instead of an onboarding doc: they can see where
everything lives, which docs exist, what the deployment does, which routes
touch what, and how requests flow.

KT options: `docsPaths` (documentation scan roots, default `["docs", "."]`)
and `projectRoot` (where the project map + docs scan probe, default
`process.cwd()`).

## How it's wired

The plugin is a thin composition root; everything else lives in focused
modules under `packages/core/src/`:

- `plugins/debugbar.ts` — options parsing, the production lock, lifecycle
  hooks (`onRequest` starts a trace + seeds the ALS; `onResponse`/`onError`
  finalize and store), and revision-counter wiring for live updates.
- `debug/server/auth.ts` — the token gate: header/cookie auth with a
  constant-time compare plus the one-time `?token=` → HttpOnly-cookie page
  handshake.
- `debug/server/assets.ts` — precomputed HTML shell (strict CSP:
  `default-src 'none'`, same-origin script/style/connect only) and the bundled
  SPA with content-hash ETags (304 revalidation avoids re-sending unchanged assets).
- `debug/server/endpoints.ts` — ONE declarative endpoint table that drives
  both serving modes: O(segments) matching for AOT interception, automatic
  router registration for interpreted apps and the same per-endpoint token gate
  in both (no hand-maintained duplicate or auth drift).
- `debug/server/handlers/data-panels.ts` — requests/history/logs/metrics/
  system/diagnostics handlers (limit clamping, method guards).
- `debug/server/handlers/app-panels.ts` — KT/SDKs/clients/jobs/routes/events/
  nova handlers; `handlers/ai-summary.ts` composes the AI snapshot.
- `debug/insights.ts` + `handlers/overview.ts` — the pure finding rules and the
  application-health endpoint; the AI summary reuses the same findings.
- `debug/docs.ts` — the Docs panel read path: `listDocs` (uncapped inventory)
  and `readDoc`, which reads ONLY paths present in the scanned inventory (no
  traversal, no absolute paths, no unlisted files) and renders them through the
  markdown sanitizer used by the rest of the debugbar.
- `debug/server/revisions.ts` + `stream.ts` — mutation counters per data domain
  and the SSE hub that pushes them (single-use short-TTL tickets authenticate
  EventSource without ever putting tokens in query strings at rest).
- `debug/ui/` — the SPA source (SolidJS + Tailwind, compiled ahead of time).
  The design system it implements is documented in
  [UI design system](#ui-design-system-contributors):
  - `ui/views/*` + `registry.tsx` — one small component per panel (overview,
    requests, detail, logs, history, metrics, diagnostics, system, state, jobs,
    routes, events, clients, AI, KT, Docs) plus the single view registry that
    drives deep-link routing (#/requests/:id/:tab — links survive refresh, the
    back button works), the sidebar, keyboard shortcuts and live-refresh domains.
    Solid's fine-grained reactivity means a new trace row appears by inserting
    one `<tr>`, not re-rendering the table's innerHTML; keyed lists preserve
    row DOM across stream bumps.
  - `ui/layout/*` — the shell composition root (`shell.tsx`: skip link, SSE
    stream, global shortcuts, status bar), the grouped collapsible sidebar,
    the context bar and the command palette, with `nav.ts` deriving the five
    sidebar groups from the registry.
  - `ui/components/*` — the primitives every view composes from
    (`PageHeader`/`Toolbar`, `Card`/`CardGrid`/`Callout`/`Disclosure`,
    `Stat`/`StatRow`/`StatGrid`, `DataTable`, `Badge`/`Chip`, `Button`,
    `Field`/`Select`/`SearchInput`, `Tabs`, empty/loading/error states, `Kvs`,
    `Chart`, `Icon`) plus the detail-geometry components (waterfall, time
    breakdown, query table) and the keyed-identity merge that keeps `<For>`
    rows stable across refetches.
  - `ui/styles.css` — token-first: the `:root` and light `data-theme`
    palettes, the `@theme inline` map that turns tokens into utilities
    (`bg-surface-1`, `text-muted`, …) and the irreducible custom CSS
    (waterfall geometry, span-tree indent, markdown typography, keyframes).
    Component appearance lives in the TSX primitives, not here.
  - `ui/{router,live,theme,api,format}.ts` — hash router, the revision-pulse
    bus, theme persistence (first visit follows `prefers-color-scheme`), the
    typed API client and pure formatting helpers.
  - `debug/ui/*` is pinned by `packages/core/test/debug-ui-*.test.ts` (tokens
    + contrast + arbitrary-value guard, nav/registry sync, palette, icon set,
    tabs, router, theme) and the executed-bundle smoke
    `packages/core/test/debugbar-dashboard-runtime.test.ts`.
- `scripts/gen-debug-ui.ts` — compiles `ui/` ahead of time into the committed
  `debug/dashboard-client.gen.ts` (content-hashed): babel-preset-solid +
  @babel/preset-typescript for the JSX, `@tailwindcss/cli` for the stylesheet,
  then `Bun.build` for the IIFE. No runtime build step, packages stay
  source-only; CI verifies freshness via `bun run check:debug-ui`. Edit `ui/`,
  then run `bun run gen:debug-ui`.
- `debug/tracer.ts` / `store.ts` / `system.ts` / `logs.ts` / `metrics.ts` /
  `persist.ts` / `leaks.ts` / `state.ts` / `kt.ts` — collectors and analysis;
  the store/log/NATS classes accept an optional `onNotify` hook that feeds the
  revision counters.

## UI design system (contributors)

> The contract the dashboard SPA (`packages/core/src/debug/ui`) is held to: one
> token layer, one page layout, one component vocabulary.

The dashboard is a dense, neutral developer tool (Chrome DevTools / Grafana
class): near-neutral surfaces, a single restrained interactive accent, monospace
numerics, compact rows, high contrast, dark-first with true light parity. It is
a dependency-free SolidJS + Tailwind SPA compiled **ahead of time** into the
committed `packages/core/src/debug/dashboard-client.gen.ts` by
`scripts/gen-debug-ui.ts` — no runtime build step, and the artifact is checked
for freshness by `bun run check:debug-ui`.

The design system exists so that 16 views plus two detail surfaces read as one
product and cannot drift: every color, type size, radius and surface is a token;
every repeated pattern is a component; the remaining unbounded values are only
layout dimensions. Three rules keep it honest:

1. The token layer is the only source of color and type.
2. Repeated appearance lives in a component, never in a view.
3. Tests pin the token scale, the contrast floor, and the absence of arbitrary
   typography/color.

### The normative rule

> **Utilities for layout, components for appearance, tokens for color.
> Arbitrary values only for layout dimensions — never typography or color.**

- Layout (flex/grid, gaps, padding, `max-w-[…]`, `grid-template-columns`, fixed
  chart heights) uses Tailwind utilities directly in the view.
- Appearance (borders, surfaces, radius, badges, buttons, tables) comes from a
  primitive in `ui/components/`; views do not restate card/badge/button styles.
- Color always resolves through a token (`bg-surface-1`, `text-muted`,
  `var(--cat-3)`) — never a literal like `text-[#4d9cff]` or `text-[13px]`.
- `ui/styles.css` holds tokens + `@theme` + irreducible custom CSS only
  (waterfall geometry, span-tree indent, markdown descendant typography,
  keyframes). It defines no component surfaces.

`ui/components/button.tsx` is the one documented exception to "no literal color":
the primary button derives a darker fill from `--accent` because `--accent-fg` on
raw `--accent` is only ~2.8:1. It is a `color-mix` over a token, not a hard-coded
hex.

### Tokens

Source of truth — the hex values, both themes, and the `@theme inline` mapping
that turns tokens into Tailwind utilities — is
`packages/core/src/debug/ui/styles.css`. Light theme redefines the **complete**
list, not a subset. The roles:

| Token | Role |
| --- | --- |
| `--bg` / `--surface-1…3` | app canvas, card surface, raised surface, input/track |
| `--border` / `--border-strong` | hairline, emphasized hairline |
| `--text` / `--text-muted` / `--text-faint` | primary, secondary, tertiary text |
| `--accent` / `--accent-fg` / `--accent-soft` | the one interactive color, text on an accent fill, accent tint |
| `--ok` / `--warn` / `--err` / `--info` (+ `--*-soft`) | status and its tints |
| `--cat-1…8` | categorical data (span kinds, HTTP methods, client platforms) |
| `--overlay` | the one translucent surface for palette / dialog / drawer |

**Accent discipline (normative).** Accent marks interactive or active state
only — active nav, focus ring, links, the primary button, selected-row edge,
chart lines. It never decorates titles or numbers. Status uses the semantic
tokens; categories use `--cat-*`. There are no gradients, glows or accent halos.

**Contrast floor.** Every text token clears **≥ 4.5:1** on `--surface-1` in
**both** themes: `--text`, `--text-muted`, `--text-faint`. Status text (badges,
callouts, error states) also carries a **text label**, so status is never
conveyed by color alone. Solid accent fills must not place `--accent-fg` straight
on raw `--accent`; use the primary `Button`'s derived fill (≈5.3:1 dark / ≈7.9:1
light). The floor is asserted by `debug-ui-tokens.test.ts` — a token that drops
below it fails CI.

**Type** — one 6-step ramp replaces per-view font sizes; every number, id, path
and code sample uses `--mono` with `font-variant-numeric: tabular-nums`:

| Token | Size | Tailwind alias | Use |
| --- | --- | --- | --- |
| `--fs-xs` | 11px | `text-xs` | labels, badges, meta |
| `--fs-sm` | 12px | `text-sm` | body, table cells, buttons |
| `--fs-md` | 13px | `text-md` | inputs, dense body |
| `--fs-lg` | 15px | `text-lg` | sub-headings |
| `--fs-xl` | 20px | `text-xl` | view `h1` |
| `--fs-2xl` | 28px | `text-2xl` | hero numerics (KT) |

Line-height: tight 1.25 for headings, normal 1.5 for body.

**Spacing / radius / elevation / motion** — Tailwind's 4px scale; vertical rhythm
comes from a page stack (`AppShell` wraps the outlet in `flex flex-col gap-4`,
each view stacks `PageHeader` → `StatRow`/`Toolbar` → cards/tables; cards own
`p-4`, or all spacing with `pad={false}`). Radii: `--radius-sm` 6px,
`--radius-md` 8px, `--radius-lg` 12px, plus full pills for counts — no others.
Elevation is 1px borders, not shadows; one soft `--shadow` is reserved for
overlays. Motion is 120ms on color/border/background only, plus the 1.6s
`row-fresh` flash, the live-dot pulse and a blanket
`@media (prefers-reduced-motion: reduce)` override.

### Component catalog

Import each primitive from its owning module (there is no barrel).

Layout (`ui/layout/`):

| Component | Contract |
| --- | --- |
| `AppShell` | Composition root: skip link, sidebar, context bar, `<main id="view">`, status bar, palette and toast; owns global shortcuts, delegated `[data-copy]` clicks, the SSE stream and its silent-stream watchdog. |
| `Sidebar` | Grouped, collapsible nav (`full` / 56px `rail` / off-canvas `drawer`) rendered from `NAV_GROUPS`. |
| `NavItem` | One sidebar link: icon + label + optional live badge, `aria-current="page"` when active. |
| `ContextBar` | Sticky `service / View` breadcrumb plus nav toggle and the global live-tail / refresh / theme / palette controls; per-view actions live in the view's `PageHeader`. |
| `CommandPalette` | `Cmd`/`Ctrl-K` `role="dialog"` fuzzy palette over the 16 views plus quick actions; combobox-driven `listbox`, background `inert`, focus trapped and restored. |

Primitives (`ui/components/`):

| Component | Contract |
| --- | --- |
| `Icon` | Inline-SVG chrome glyph (`IconName`, 16px default, `stroke="currentColor"`); the only icon surface. |
| `Button` | `primary` / `ghost` / `danger` / `icon` × `sm` / `md`, optional `icon` / `title` / `ariaPressed` / `dataCopy`. |
| `Badge` | `tone`-driven status/label chip (soft or solid, optional mono); domain wrappers (`MethodBadge`, `StatusBadge`, `KindBadge`, `LevelBadge`, `SqlBadge`, `Chip`, `CountChip`, `DirPill`) map values onto tones/categorical tokens. |
| `Card` | Titled token surface (`title` / `description` / `actions`), `pad={false}` for edge-to-edge content; `CardGrid` is an auto-fill grid. |
| `Callout` | Tone-coloured advisory banner (`ok` / `warn` / `err` / `info`) with a default tone icon. |
| `Disclosure` | Native `<details>` collapsible with an icon chevron and optional count badge. |
| `PageHeader` | The view's single `<h1>` plus description, actions and optional back/badge — the one header every view renders. |
| `Toolbar` | Filter/action strip above a table or grid; `sticky` pins it under the context bar. |
| `Stat` | Numeric tile (mono tabular; tone colours the value only); `StatRow` / `StatGrid` lay tiles out responsively. |
| `DataTable` | Dense, scroll-contained table with sticky `<thead>`, `align` columns, and `empty` / `loading` slots. |
| `Tabs` | ARIA `tablist` with roving tabindex (Arrow/Home/End move selection and focus). |
| `Field` / `Select` / `SearchInput` | Labelled field wrapper, token-styled native select, and the search box (`id="search"` so `/` focuses it). |
| `EmptyState` / `LoadingState` / `ErrorState` | The three non-data renders (`role="status"` + `aria-busy`; `role="alert"` + optional retry). |
| `Kvs` | Key/value definition grid (`headerRows` adapts a headers record). |
| `Chart` | Fixed-height canvas sparkline with `role="img"` + `aria-label`, current/min/max repeated as text. |
| `BarRow` / `BarTrack` | Horizontal bar geometry for per-kind totals. |

Detail geometry (`ui/components/detail-parts.tsx`) — the waterfall, time
breakdown, query table and body/error blocks are genuinely 2-D and stay as
focused components backed by the irreducible CSS in `styles.css`:
`TimeBreakdown`, `Waterfall`, `QueriesTable`, `BodyPanel`.

**Icons** — a hand-rolled ~37-glyph inline-SVG set in `ui/components/icon.tsx`
(no icon dependency, no emoji chrome). Every view, nav entry and button draws
from `IconName`; `iconForView(id)` maps registry ids, `iconForCommand` maps
palette commands. Add a glyph by extending the `IconName` union and its `PATHS`
entry, then update the icon guard. Data-typographic marks are **not** chrome and
stay as text: `↳` (wire round-trip), `→` (target/relation), `…` (idle/missing),
`—` (empty value), and the `⌘K` keyboard hint.

**Accessibility bar** — landmarks plus a skip link targeting `<main id="view">`;
`aria-current="page"` on the active nav item; all token text ≥ 4.5:1 and status
always labelled; a visible accent focus treatment on every interactive control
(`outline-2 outline-accent outline-offset-2` for buttons/nav/tabs, accent border
+ `ring-accent/25` for inputs, base `:focus-visible` ring otherwise); `aria-pressed`
on the live-tail toggle; `role="img"` charts with textual current/min/max; tables
with `<th scope="col">` and right-aligned tabular numerics; hit targets ≥ 28px;
`prefers-reduced-motion` disabling transitions/animations. The keyboard map is
documented in the status bar (`0–9`, `/`, `r`, `t`, `⌘K`).

### How to add a view

1. **Registry entry** — add `{ id, label, key, domain, component }` to `VIEWS` in
   `ui/views/registry.tsx`; add the id to the router's `KNOWN_VIEWS` in
   `ui/router.ts`.
2. **Nav** — add the id to the right group in `ui/nav.ts` (`GROUP_ORDER`) and map
   an icon in `VIEW_ICONS`.
3. **Module** — create `ui/views/<id>.tsx`. Start with `PageHeader` (title +
   description, plus an `actions` slot only when the view has actions) and
   compose `StatRow` / `Toolbar` / `DataTable` / `Card` / states from
   `ui/components/`. Fetch through `ui/api.ts`; never hand-roll a card, badge or
   table.
4. **Page archetype** — pick one and match it: *List/monitor* (`PageHeader` →
   `StatRow` → `Toolbar` → `DataTable` → states), *Dashboard* (`PageHeader` →
   `StatRow` → card grid / callouts), *Detail* (`PageHeader` → summary strip →
   `Tabs` → panels), *Reference* (`PageHeader`/hero → sectioned cards).
5. **Tests** — the nav guard (`debug-ui-nav.test.ts`) pins registry↔nav sync, and
   the executed-bundle smoke (`debugbar-dashboard-runtime.test.ts`) mounts every
   view and asserts a non-empty `PageHeader <h1>` and emoji-free chrome.
6. **Regenerate** — `bun run gen:debug-ui`, then `bun run verify:quick` and
   `bun run test:core`.

### Running the guards

```sh
# token scale, both-theme contrast floor, no removed tokens,
# no arbitrary typography/color in ui/ sources
bunx vitest run packages/core/test/debug-ui-tokens.test.ts

# executed-bundle smoke: every view renders an <h1>, no emoji chrome,
# nav/palette/icon/tabs/router/theme guards
bunx vitest run packages/core/test/debug-ui-*.test.ts \
  packages/core/test/debugbar-dashboard-runtime.test.ts
```

`bun run verify:quick` includes `check:debug-ui` (artifact freshness) and
`check:maintainability`; edit `ui/`, then **always** run `bun run gen:debug-ui`
before committing or the freshness check fails.

### Manual review checklist

The dashboard cannot be rendered headlessly (an open SSE stream + TLS wedge
headless Chromium), so a visual pass is a manual `bun run dev:debug` against this
list — stated, not assumed. Check: sidebar groups and active state, the ≤1100px
rail and ≤760px drawer; one accent only, no gradients/glows/emoji; every view
shows a header with a title and description, plus actions where the view has any;
light and dark both legible (especially pills and `--text-faint`); tables keep
their sticky header inside the scroll container with right-aligned numerics; the
waterfall, time breakdown, query expandables and the docs two-pane (side-by-side
at ≥1024px, stacked below) at 1440/1100/760px; and the palette keyboard flow,
focus rings and live-tail toggle.

## API endpoints

All under `{path}` (default `/__debugbar`):

| Endpoint | Purpose |
| --- | --- |
| `GET /` | dashboard shell (redirects from the bare mount) |
| `GET /app.js` | dashboard app (static asset, no token required) |
| `GET /api/overview` | application health, coverage, recent failures, slow routes and prioritized actionable findings |
| `GET /api/meta` | service name/version/env/debug mode |
| `GET /api/requests?limit=&error=&q=&method=&status=&code=` | trace summaries (newest first, server-side filters; `code` = exact fault code; `error=1` includes thrown errors and 5xx) |
| `GET /api/requests/:id` | full trace + its classified `fault` (waterfall data, headers redacted) |
| `POST /api/requests/:id/replay` | replay the request, return the fresh result |
| `POST /api/requests/clear` | clear the store |
| `GET /api/system` | system samples + request totals |
| `GET /api/logs?level=&q=&traceId=&since=&until=&limit=&persisted=` | structured log records + per-level stats |
| `GET /api/logs/:id` | one full log record (message, attrs, request correlation) |
| `POST /api/logs/clear` | clear the live log ring |
| `GET /api/metrics` | JSON metrics snapshot (routes, gauges, counters) |
| `GET /api/metrics/prometheus` | Prometheus text exposition (for Grafana scrapes) |
| `GET /api/diagnostics` | leak/trend report + persistence status |
| `POST /api/diagnostics/gc` | force full GC, report freed memory |
| `GET /api/state` | application/process state snapshot |
| `GET /api/history?since=&until=&q=&method=&status=&error=&code=&minMs=&limit=` | persisted trace summaries (cross-restart; `code` = exact fault code) |
| `GET /api/history/:id` | one reconstructed persisted trace (with spans + its `fault`) |
| `GET /api/kt` | knowledge markdown + structured knowledge |
| `GET /api/docs` | docs inventory; `?path=<relpath>` returns one rendered doc (404 for unknown/traversal paths) |
| `GET /api/sdks` | published-SDK metadata (enriched with git tags) |
| `GET /api/clients?refresh=` | published SDK + frontend clients (local + git tags) |
| `GET /api/events?limit=&direction=&q=` | unified event buffer: NATS + nova/WS stats and interleaved recent rows (source, in/out, kind, event/subject, size, payload) |
| `POST /api/events/publish` | publish a NATS probe event `{ subject, payload }` |
| `POST /api/events/clear` | clear the event buffer (NATS rows + nova trace ring) |
| `GET /api/nova/events?limit=&direction=&name=` | raw nova transport trace (sent/received rows) |
| `POST /api/nova/events/clear` | drop the nova trace ring rows |
| `POST /api/nova/events/emit` | fire a realtime event manually `{ name, payload?, target? }` (`target` = `user:u-42` / `group:` / `topic:` / `client:`, blank = broadcast) |
| `GET /api/ai/summary` | compact AI-facing snapshot (top actionable insights, classified recent errors + fault-code histogram, slow traces, events, clients, observatory verdict) |
| `POST /api/stream/ticket` | mint a single-use, short-TTL ticket authorizing one stream connection (normal token gate applies) |
| `GET /api/stream?ticket=` | Server-Sent-Events revision stream (per-domain mutation counters; falls back to polling when unavailable) |

### Live updates

Dashboards subscribe to `/api/stream`: every request completion, log line,
metric update or system sample bumps a counter, and connected dashboards
receive one tiny JSON frame they use to refetch ONLY the endpoints whose
domain moved. This replaces blind polling — a quiet server costs nothing but
a heartbeat comment every 15 s. When EventSource is unavailable (or the
stream drops repeatedly), the client degrades automatically to 5-second
polling. The play/pause control in the context bar freezes refetching without
tearing down the connection.

### Deep links

Every panel has a URL: `#/overview` (the default), `#/requests`, `#/errors`,
`#/requests/<id>/<tab>` (waterfall/queries/headers/body/error/replay),
`#/logs/<id>`, `#/history`, `#/metrics`, `#/diagnostics`, `#/system`, `#/state`,
`#/jobs`, `#/routes`, `#/events`, `#/clients`, `#/ai`, `#/kt`, `#/docs`,
`#/docs/<encodeURIComponent(path)>` (e.g. `#/docs/docs%2Frouter.md`). Detail
links resolve live-ring traces first and persisted history second, so bookmarks
keep working after restarts.

The dashboard's own requests are excluded from tracing, and the endpoints are
kept out of the OpenAPI document.
