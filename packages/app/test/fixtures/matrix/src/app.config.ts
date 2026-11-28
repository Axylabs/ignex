/**
 * Matrix fixture app config — used by the request-handling integration suites.
 *
 * Enables the full plugin stack (cors / compression / security / session /
 * rate-limit) plus the i18n request middleware so the suites exercise plugin
 * behaviour end-to-end. The rate limiter is scoped to `/ratelimit` only, so
 * the other suites are never throttled. (`/ratelimit-strict` carries its own
 * route-local limiter — see `routes/ratelimit-strict.get.ts`.)
 */
import {
  compression,
  cors,
  createI18n,
  type IgnexPlugin,
  rateLimit,
  requestId,
  security,
  session,
} from "@ignex/core";

export const plugins: IgnexPlugin[] = [
  // Echoes/trusts a valid inbound x-request-id (the scaffold default) so the
  // security-wire suite can pin end-to-end correlation on the compiled path.
  requestId(),
  cors({ origin: "*" }),
  compression(),
  security(),
  rateLimit({
    maxRequests: 5,
    windowMs: 60_000,
    skip: (ctx) => ctx.path !== "/ratelimit",
  }),
  session({
    secret: process.env.SESSION_SECRET ?? "matrix-fixture-secret",
    createIfMissing: true,
  }),
];

const i18n = createI18n(
  {
    en: { greeting: "Hello" },
    es: { greeting: "Hola" },
    fr: { greeting: "Bonjour" },
  },
  { fallbackLocale: "en", defaultLocale: "en" },
);

export const lifecycle = {
  request: [i18n.middleware()],
};

export const server = {
  port: Number(process.env.PORT ?? 3200),
  // The matrix suites assert on plain HTTP; keep HTTP/1 so tests don't pay a
  // TLS handshake or depend on a generated dev certificate.
  https: false,
};
