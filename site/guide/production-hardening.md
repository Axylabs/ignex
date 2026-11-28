# Production hardening

[Deployment](./deployment) gets an ignex app live; this page hardens it. Every
item is a default or a documented switch in the runtime — nothing here requires
patches or forks. Work through it before your first real user, and re-run the
[checklist](#the-checklist) after any dependency or topology change.

## Run as non-root

The compiled artifact never needs privileges: it binds an unprivileged port
(`PORT`, default 3000) and writes only to the paths you configure. Run it as a
dedicated user:

```sh
useradd --system --no-create-home ignex
sudo -u ignex ./ignex-server        # or User=ignex in the systemd unit
```

`ignex ops systemd` generates the unit — keep the generated `User=`/`DynamicUser=`
and add hardening directives (`NoNewPrivileges=yes`, `ProtectSystem=strict`,
`PrivateTmp=yes`) rather than deleting them. In containers: `USER` in the
Dockerfile, `runAsNonRoot: true` in the pod spec — the standalone binary from
`ignex build --compile` has no runtime dependency that needs root.

## Read-only filesystem + writable dirs

Everything an ignex server writes lives under two directories; mount everything
else read-only:

| Path | What lands there | When it exists |
| --- | --- | --- |
| `data/` | SQLite stores you configure — e.g. `createSqliteJobStore("data/jobs.db")` for durable jobs, a `createSqliteStore("data/…")` session/cache store | only if you opt into those stores |
| `.ignex/` | the debugbar observatory's SQLite history (`.ignex/observatory.db`) and AOT build scratch | **debug/dev only** — a production build eliminates the debugbar and its store entirely |

```ts
// the only writable paths a hardened prod container needs
store: createSqliteStore("data/app.db"),
jobs: createDurableJobQueue({ store: createSqliteJobStore("data/jobs.db") }),
```

If you run store-free (Redis/Mongo drivers, stateless sessions), the server can
run with a fully read-only filesystem plus one tmpfs for the OS. Prefer
external drivers for anything multi-instance anyway — SQLite stores are
single-writer; see [Data: multi-instance](./data#multi-instance) and
[Deployment](./deployment).

## Secrets via env — never in the image

Every secret the runtime uses is read from the environment (or a typed env
module): `SESSION_SECRET` for cookie signing, the CSRF/JWT/session keyring, the
token gates below. Declare them typed and scaffold-filling:

```ts
// src/env.config.ts — `metadata: { secret: true }` marks values `ignex ship`
// fills into .env (never baked into the build or logged).
SESSION_SECRET: Type.Optional(Type.String({ metadata: { secret: true } })),
```

```sh
ignex ship --check   # fails the readiness gate while SESSION_SECRET is empty
```

Discipline: generate one high-entropy value per environment (`ignex ops
compose` already generates `SESSION_SECRET` for you), never commit `.env`,
and rotate by prepending — the [keyring](./auth-and-sessions) verifies a
signature against every entry while only `secrets[0]` signs, so rotation is
"add the new value, deploy, drop the old one".

## TLS

The platform serves HTTPS itself when you want it — Bun negotiates HTTP/2 via
ALPN on Bun ≥ 1.4.1:

```ts
export const server = {
  https: true,
  tls: { certFile: "/certs/fullchain.pem", keyFile: "/certs/privkey.pem" },
  h2: true,
};
```

Terminate at the proxy instead (Caddy is the generated default — `ignex ops
caddy`) and set `IGNEX_HTTPS=0` so the app serves plain HTTP/1 to the proxy.
Both modes are first-class; pick one and stay consistent with the
[trustProxy](#reverse-proxy-header-trust) setting below. Details in
[Deployment](./deployment).

## Reverse-proxy header trust

The [security plugin](./plugins-and-config) defaults `trustProxy: false`:
remote address comes from the socket, and `X-Forwarded-*` headers are treated
as attacker-controlled input — which they are on any direct-reachable host.
Flip it on **only** when every path to the app goes through your proxy:

```ts
security({ trustProxy: true }) // proxy-owned deployments only
```

With it on, `ctx.ip`, rate limiting and HTTPS detection honor the forwarded
headers; with it off they ignore them. The failure modes are asymmetric: too
permissive lets clients spoof their IP past rate limits; too strict gives you
one shared IP. When in doubt on a load balancer, set it in the proxy config
(real client IP in a header you control) instead of trusting arbitrary chains.

## Readiness probes

`GET /health` is the cheap liveness/readiness endpoint — the scaffold returns
`{ status: "ok" }` without touching dependencies. For LB/readiness config:

- Use it for **liveness** and instance-ready gating; keep the interval tight.
- `healthProbe({ checks, detailToken })` extends it with real dependency
  checks (DB reachability, store open, migrations). Check NAMES stay public on
  the endpoint; the per-check diagnostic detail is served only with
  `authorization: Bearer <detailToken>`.
- In production, a `healthProbe` with checks but no `detailToken` triggers a
  boot advisory — either set the token or accept the public summary
  deliberately.

```ts
healthProbe({
  detailToken: process.env.HEALTH_DETAIL_TOKEN, // deep detail is gated
  checks: { db: () => pingStore(), cache: () => pingCache() },
});
```

## Token-gated surfaces

| Surface | Gate | Default |
| --- | --- | --- |
| Debugbar dashboard (`/__debugbar/`) | `debugbar({ token })` / `IGNEX_DEBUGBAR_TOKEN`; one-time `?token=` handshake mints an HttpOnly cookie; MCP/scripts use the `x-debugbar-token` header | **armed by default** — an ephemeral token is generated and printed at boot |
| Metrics (`/__debugbar/api/metrics/prometheus`, JSON `/api/metrics`) | same debugbar token gate as the mount it lives under | same |
| `healthProbe` check detail | `authorization: Bearer <detailToken>` | detail withheld unless the token matches |

The debugbar — and with it the metrics endpoints — exists only in
debug/dev-shaped builds: `ignex build` compiles it out of the production
artifact. If you need Prometheus metrics in production, scrape through a
sidecar that mounts the token, or ship metrics from a component that is built
into prod. A `token: ""` deliberately opens the gate — acceptable only for a
loopback-only dev setup, never on a network-reachable host.

## Advisories: fix, don't mute

At boot in production the runtime warns about real misconfigurations it can
see: security headers missing, cookie sessions without CSRF, a check-bearing
health probe without a `detailToken`. These are one-line warnings, and
`IGNEX_SILENCE_ADVISORIES=1` mutes them — for sanctioned, reviewed baselines
only:

1. Reproduce the advisory locally.
2. Fix the cause (add the `security()` plugin, bind CSRF to the session, set
   the token) — see [Plugins & config](./plugins-and-config) and
   [Auth & sessions](./auth-and-sessions).
3. Only then, if the advisory is a false positive for your topology, set
   `IGNEX_SILENCE_ADVISORIES=1` with a comment in the env file naming the
   reviewed reason and date.

Muting first and deploying is how a real warning becomes invisible.

## The checklist

```sh
ignex ship --check   # re-run after every change to this list
```

- [ ] Non-root user (`DynamicUser`/`USER`/`runAsNonRoot`), no privileged port
- [ ] Read-only root filesystem; writable only `data/` (opt-in stores) and tmpfs
- [ ] `SESSION_SECRET` (and any keyring entries) injected via env, not in the image; rotation plan uses the keyring ring order
- [ ] TLS decided: app-level (`https: true` + `tls.certFile/keyFile`) or proxy-level (`IGNEX_HTTPS=0` + Caddy/nginx) — one owner, no double TLS
- [ ] `trustProxy` set to match the topology (default off is correct for direct-reachable hosts)
- [ ] LB probes `GET /health`; `healthProbe` detail behind `detailToken`
- [ ] Debugbar token armed (it is by default); metrics access rides the same gate or a sanctioned scrape path
- [ ] Every boot advisory either fixed or silenced with a written rationale
- [ ] `exposeErrorDetails` untouched (production default is off — errors never leak stack frames)
