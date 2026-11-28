/**
 * Secret key rotation — one accepted-secrets ring for every HMAC/Ed25519
 * verifier.
 *
 * Rotation contract: `secrets[0]` is the CURRENT key (every sign/token path
 * uses it); any further entries are PREVIOUS keys kept for the grace window —
 * verifiers try them in order, so tokens, cookies, CSRF tokens and session
 * seals signed before the rotation keep working until the operator drops the
 * old entry. This closes the gap where rotating a secret invalidated every
 * live session/token at once (SECURITY.md's deployment checklist named the
 * rotation step; before the keyring it was destructive).
 *
 * Verification tries each entry with the underlying constant-time verifier;
 * an attacker learns at most "matches ring entry i" from timing, which is the
 * standard trade (JWT `kid` arrays behave the same).
 */

/** A secret, or the rotation ring (current first, previous after). */
export type SecretInput = string | Uint8Array | readonly (string | Uint8Array)[];

/**
 * Normalize a {@link SecretInput} into the ring array (current first).
 * Every entry must be non-empty — an empty secret makes signatures trivially
 * forgeable, so it is a programming error, not a degradation.
 *
 * @throws TypeError when the input is empty or any entry is empty.
 */
export const normalizeSecrets = (input: SecretInput): readonly (string | Uint8Array)[] => {
  const ring = Array.isArray(input) ? input : [input];
  if (ring.length === 0) {
    throw new TypeError("secret ring requires at least one secret");
  }
  for (const entry of ring) {
    if (entry.length === 0) {
      throw new TypeError("secret ring requires non-empty secrets");
    }
  }
  return ring.slice();
};

/** The current (signing) secret — always ring entry 0. */
export const signSecret = (input: SecretInput): string | Uint8Array => {
  const current = normalizeSecrets(input)[0];
  if (current === undefined) throw new TypeError("secret ring requires at least one secret");
  return current;
};

/**
 * Escape hatch for local experimentation: set `IGNEX_ALLOW_WEAK_SECRET=1` to
 * bypass the strength checks entirely (a loud warning is printed per gated
 * construction). Never set this in shared/staging/production environments.
 */
export const WEAK_SECRET_BYPASS_ENV = "IGNEX_ALLOW_WEAK_SECRET";

/** Known developer-default secrets that must never reach a real deployment. */
const KNOWN_DEV_DEFAULTS = new Set([
  "dev-secret-change-me",
  "secret",
  "changeme",
  "session-secret",
]);

/**
 * Strict secret checking whenever we cannot PROVE this is a local dev/test
 * process: `production` obviously, but ALSO an unset/empty `NODE_ENV` — the
 * common staging shape (`bun dist/__server.js` with no environment wiring)
 * that a production-only guard silently lets through.
 */
export const isStrictSecretMode = (): boolean => {
  const nodeEnv = process.env.NODE_ENV;
  return nodeEnv == null || nodeEnv === "" || nodeEnv === "production" || nodeEnv === "prod";
};

/**
 * Strength-gate ONE ring entry: at least 16 characters/bytes and not a known
 * dev default whenever {@link isStrictSecretMode}. A weak or well-known dev
 * default secret must never ship — sessions, JWTs, signed cookies and CSRF
 * tokens are all forgeable with it, which is a boot-time configuration error,
 * not a runtime degradation.
 *
 * @param entry - The ring entry to check.
 * @param what  - Name of the constructing factory (error message context).
 * @throws TypeError when the entry is weak outside explicit local development
 *   (`NODE_ENV=development|test`) and `IGNEX_ALLOW_WEAK_SECRET=1` is unset.
 */
export const gateSecret = (entry: string | Uint8Array, what: string): void => {
  if (!isStrictSecretMode()) return;
  const asString = typeof entry === "string" ? entry : "";
  if (entry.length < 16 || KNOWN_DEV_DEFAULTS.has(asString)) {
    if (process.env[WEAK_SECRET_BYPASS_ENV] === "1") {
      console.warn(
        "[ignex] IGNEX_ALLOW_WEAK_SECRET=1 — running with a weak secret; " +
          "NEVER enable this outside local development.",
      );
    } else {
      const reason =
        entry.length < 16 ? "of at least 16 characters" : "that is not a known dev default";
      throw new TypeError(
        `${what} requires a secret ${reason} outside local development ` +
          `(NODE_ENV=${process.env.NODE_ENV ?? "<unset>"}). Generate one, e.g.: ` +
          "`openssl rand -hex 32`, or use devSessionSecret() for local apps.",
      );
    }
  }
};

/**
 * Strength-gate a whole ring — every entry, not just the current one: a
 * previous (verify-only) key is still a forgeable secret for everything it
 * signed before rotation.
 */
export const gateSecrets = (ring: readonly (string | Uint8Array)[], what: string): void => {
  for (const entry of ring) gateSecret(entry, what);
};

/**
 * Try a verification attempt against every ring entry, in order (current
 * first). `attempt` returns the verified payload or `null` — the first
 * non-null result wins; `null` means no ring entry accepted the input.
 */
export const verifyWithRing = <T>(
  input: SecretInput,
  attempt: (secret: string | Uint8Array) => T | null,
): T | null => verifyRing(normalizeSecrets(input), attempt);

/**
 * Try a verification attempt over an ALREADY-NORMALIZED ring — no re-validate
 * + array copy per call. Every credential-verifying factory normalizes its
 * ring ONCE at construction and then verifies per REQUEST (sessions, JWTs,
 * cookies, CSRF), so the hot path takes this directly.
 */
export const verifyRing = <T>(
  ring: readonly (string | Uint8Array)[],
  attempt: (secret: string | Uint8Array) => T | null,
): T | null => {
  for (const secret of ring) {
    const result = attempt(secret);
    if (result !== null) return result;
  }
  return null;
};

/**
 * Try a boolean verification attempt against every ring entry, in order.
 * First `true` wins; all-`false` means rejected.
 */
export const verifyBoolWithRing = (
  input: SecretInput,
  attempt: (secret: string | Uint8Array) => boolean,
): boolean => verifyBoolRing(normalizeSecrets(input), attempt);

/** Boolean twin of {@link verifyRing} — pre-normalized ring, no per-call copy. */
export const verifyBoolRing = (
  ring: readonly (string | Uint8Array)[],
  attempt: (secret: string | Uint8Array) => boolean,
): boolean => {
  for (const secret of ring) {
    if (attempt(secret)) return true;
  }
  return false;
};
