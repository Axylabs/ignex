/**
 * @fileoverview WebSocket cross-origin upgrade guard — the enforcement seam
 * shared by `upgradeWS` (manual callers), `createWSHandler` (options carry on
 * the handler), and the generated server (which passes the route's handler
 * back in before `server.upgrade`).
 *
 * Extracted from `ws.ts` to keep that module within its size budget; the
 * policy rationale lives on {@link WSOriginOptions}.
 */
import { emitSecurityEvent } from "../security/audit";
import { normalizeOriginAllowlist, type OriginMode, originAllows } from "../security/origin";

/**
 * WebSocket cross-origin upgrade enforcement — the CSRF Origin layer's
 * sibling for the socket path.
 *
 * Unlike an HTTP POST, an upgrade has NO second layer (no CSRF token, no
 * body): a cross-site page that makes the browser attach cookies to an
 * upgrade request would otherwise speak to the socket with the victim's
 * credentials ("WebSocket hijacking"). Browsers ALWAYS send `Origin` on an
 * upgrade, so the default policy closes exactly that hole without breaking
 * non-browser clients:
 *
 *  - `origin: "same-origin"` (default) — a PRESENTED Origin must match the
 *    request's own origin (or the allowlist); cross-site upgrades are
 *    rejected 403 before the handshake;
 *  - an explicit allowlist — same-origin PLUS the listed origins;
 *  - `origin: false` — the check is off (network-level protection assumed);
 *  - missing Origin → ALLOWED by default (Bun's own ws client and most
 *    non-browser clients omit it; the WebSocket hijack threat is
 *    browser-borne and always carries Origin). Strict deployments that only
 *    ever serve browser clients set `allowMissingOrigin: false` to deny
 *    header-less upgrades too — real authorization for sockets always
 *    belongs in the `hook.upgrade` data resolver (token/session check).
 */
export interface WSOriginOptions {
  /** Enforcement mode. Default `"same-origin"`. */
  origin?: OriginMode;
  /** Accept upgrades with no Origin header at all. Default `true`. */
  allowMissingOrigin?: boolean;
}

/** Property carrying resolved origin options on a handler from {@link createWSHandler}. */
const WS_ORIGIN_OPTIONS = "__ignexWsOrigin";

/** Attach resolved origin options onto a `createWSHandler` product (the
 * marker {@link denyWSUpgrade} reads in the generated server). */
export const attachWsOriginOptions = (
  handler: object,
  options: WSOriginOptions | undefined,
): void => {
  Object.defineProperty(handler, WS_ORIGIN_OPTIONS, {
    value: {
      origin: options?.origin ?? "same-origin",
      allowMissingOrigin: options?.allowMissingOrigin ?? true,
    },
    enumerable: false,
  });
};

/**
 * Check an upgrade request's Origin. Returns the 403 `Response` to reject
 * with, or `null` when the upgrade may proceed.
 *
 * Reads the resolved options off `handler` when it was produced by
 * {@link createWSHandler} (they are attached as a non-enumerable marker);
 * bare objects/undefined get the defaults. Exported so the generated server
 * and the interpreted upgrade path share ONE enforcement implementation.
 */
export const denyWSUpgrade = (
  req: Request,
  handler?: unknown,
  options?: WSOriginOptions,
): Response | null => {
  const resolved: WSOriginOptions = {
    allowMissingOrigin: true,
    ...options,
    ...(handler as { [WS_ORIGIN_OPTIONS]?: WSOriginOptions } | undefined)?.[WS_ORIGIN_OPTIONS],
  };
  if (resolved.origin === false) return null;
  const allowList =
    Array.isArray(resolved.origin) && resolved.origin.length > 0
      ? normalizeOriginAllowlist(resolved.origin as readonly string[])
      : null;
  const url = req.url;
  const allowed = originAllows(
    {
      origin: resolved.origin ?? "same-origin",
      allowMissing: resolved.allowMissingOrigin === true,
    },
    req.headers.get("origin"),
    req.headers.get("referer"),
    url,
    allowList,
  );
  if (allowed) return null;
  try {
    const url = new URL(req.url);
    emitSecurityEvent(
      "ws_upgrade_denied",
      {
        method: "GET",
        path: url.pathname,
        requestId: req.headers.get("x-request-id"),
        ip: null,
      },
      "cross-origin upgrade denied",
    );
  } catch {
    // audit emission must never mask the denial
  }
  return Response.json(
    { error: "WebSocket origin validation failed" },
    { status: 403, headers: { "content-type": "application/json" } },
  );
};

/** Options for {@link upgradeWS} / {@link createWSHandler} (the origin fields
 * live here with the guard; the data/headers half is pure transport). */
export interface WSUpgradeOptions<Context = unknown> extends WSOriginOptions {
  /** Explicit socket data; merged with (or overridden by) `hook.upgrade`. */
  data?: Context;
  /** Extra response headers for the 101 Switching Protocols response. */
  headers?: Headers | Record<string, string>;
}
