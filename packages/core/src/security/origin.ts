/**
 * Origin enforcement — the one implementation shared by the CSRF guard and
 * the WebSocket upgrade guard.
 *
 * `scheme://host` values are URL-normalized lowercase (the URL constructor
 * lowercases protocol/host), so every comparison below is a direct string
 * compare. Parsing happens per presented header (unavoidable — they are
 * request data) but allowlists normalize ONCE at factory time.
 *
 * Semantics (matching the CSRF guard's documented behavior):
 *  - `"same-origin"` (default): a browser-supplied `Origin`/`Referer` must
 *    match the request's own origin (or an allowlist entry).
 *  - an array: an explicit allowlist of additional accepted origins.
 *  - `false`: the origin layer is off entirely.
 *
 * The `allowMissing` flag is where the two consumers legitimately differ:
 * the CSRF guard allows header-less clients through (the double-submit
 * token layer still gates them), while the WebSocket guard defaults to
 * DENYING them (an upgrade has no token layer — "no Origin" is exactly what
 * a non-browser attacker sends, so fail-closed is the only safe default).
 */

/** Origin enforcement mode — `"same-origin"`, an allowlist, or `false`. */
export type OriginMode = "same-origin" | readonly string[] | false;

/** Options understood by {@link originAllows}. */
export interface OriginCheckOptions {
  /** Enforcement mode. Default `"same-origin"`. */
  readonly origin?: OriginMode;
  /**
   * Allow requests with NO Origin/Referer header. Default `false` — for the
   * WebSocket guard this stays `false` (fail-closed: browsers always send
   * Origin on an upgrade); the CSRF guard passes `true` so header-less
   * clients (curl, server-to-server) fall through to its token layer.
   */
  readonly allowMissing?: boolean;
}

/** `scheme://host` of an Origin/Referer header value, or `null` when absent/malformed. */
export const headerOriginOf = (value: string | null): string | null => {
  if (!value) return null;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
};

/** `scheme://host` of the request URL (the origin the server itself saw), or `null` when unparseable. */
export const requestOriginOf = (url: string): string | null => {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
};

/**
 * Normalize an allowlist ONCE (factory time): parse every entry into
 * `scheme://host` and drop unparseable ones.
 */
export const normalizeOriginAllowlist = (allowlist: readonly string[]): readonly string[] =>
  allowlist.map((allowed) => headerOriginOf(allowed)).filter((o): o is string => o !== null);

/**
 * The origin layer. `true` = pass (or nothing to check), `false` = reject.
 *
 * @param origin - Enforcement mode.
 * @param presented - `scheme://host` of the Origin header (or Referer
 *   fallback); `null` when absent/malformed.
 * @param own - `scheme://host` of the request URL, or `null`.
 */
export const originPermits = (
  origin: OriginMode,
  presented: string | null,
  own: string | null,
  allowListLower: readonly string[] | null,
): boolean => {
  if (origin === false) return true;
  if (presented === null) return true;
  if (own !== null && presented === own) return true;
  if (allowListLower !== null) return allowListLower.includes(presented);
  return false;
};

/**
 * Full check against raw request data — the one entry point consumers need.
 *
 * @param options - Mode + allowMissing flag.
 * @param originHeader - Raw `origin` header value (or `null`).
 * @param refererHeader - Raw `referer` header value (or `null`); used only
 *   when no Origin header is present.
 * @param requestUrl - The request URL (any parseable form).
 * @param allowListLower - Pre-normalized allowlist (`normalizeOriginAllowlist`).
 */
export const originAllows = (
  options: OriginCheckOptions,
  originHeader: string | null,
  refererHeader: string | null,
  requestUrl: string,
  allowListLower: readonly string[] | null,
): boolean => {
  if (options.origin === false) return true;
  const presented = headerOriginOf(originHeader) ?? headerOriginOf(refererHeader);
  if (presented === null) {
    return options.allowMissing === true;
  }
  const own = requestOriginOf(requestUrl);
  return originPermits(options.origin ?? "same-origin", presented, own, allowListLower);
};
