/**
 * @fileoverview Session-policy bounds — the pure decision logic behind
 * `idleSeconds` / `absoluteSeconds` / `bumpVersion()`.
 *
 * Extracted from `session.ts` so the manager's closure stays within its
 * size budget; every bound is enforced on the SIGNED envelope (the client
 * cannot stretch them) and every death is EXPIRY, not tamper — the cookie
 * is cleared and the audit spine stays silent (SIEM signal is reserved for
 * signature/json/id failures, see `session.ts`).
 */
/**
 * The signed session envelope — what the cookie actually carries. Data rides
 * along ONLY in the stateless mode; store-backed sessions keep just id+exp
 * (+ the policy claims).
 */
export interface Envelope {
  id: string;
  data?: SessionData;
  exp: number;
  /** Epoch milliseconds at which the session was originally created. */
  createdAt: number;
  /**
   * Epoch ms of the last WRITE (rolling refresh / save / touch) — the idle
   * timeout's anchor. Absent on legacy cookies, which simply skip idle
   * enforcement until their next write.
   */
  lastSeen?: number | undefined;
  /**
   * Session-version claim. Absent on legacy cookies (accepted as-is);
   * present values below the manager's current version are invalid — that
   * is `bumpVersion()`'s logout-everywhere.
   */
  ver?: number | undefined;
}

/** Session payload shape (app-defined, JSON-serializable). */
export type SessionData = Record<string, unknown>;

/** Why a session cookie could not be decoded. */
export type DecodeError =
  | "missing"
  | "invalid-signature"
  | "invalid-json"
  | "invalid-id"
  | "expired";

/** The policy claims read off a signed envelope (both optional/legacy-absent). */
interface PolicyClaims {
  readonly createdAt: number;
  readonly lastSeen?: number | undefined;
  readonly ver?: number | undefined;
}

/** The policy configuration a manager was created with. */
export interface SessionPolicyConfig {
  /** Max inactivity (seconds); `undefined` = no idle bound. */
  readonly idleSeconds?: number | undefined;
  /** Hard lifetime ceiling (seconds from creation); `undefined` = none. */
  readonly absoluteSeconds?: number | undefined;
  /** The manager's current version claim (bumpVersion target). */
  readonly currentVersion: number;
}

/**
 * Why the session must die (or `null` when every bound passes).
 *
 *  - `idle`: the last WRITE (rolling refresh / save / touch) is older than
 *    `idleSeconds` — the walked-away-from-terminal bound. Absent `lastSeen`
 *    (legacy cookie) skips the check until its next write.
 *  - `absolute`: `createdAt + absoluteSeconds` has passed — rolling refresh
 *    cannot outlive it.
 *  - `version`: the envelope's claim is BELOW the manager's current version
 *    (`bumpVersion()` logout-everywhere). Absent claim = legacy cookie,
 *    accepted until natural expiry (upgrades never mass-logout).
 */
export const policyDeathReason = (
  envelope: PolicyClaims,
  config: SessionPolicyConfig,
  now: number,
): "idle" | "absolute" | "version" | null => {
  const { lastSeen, ver } = envelope;
  if (
    config.idleSeconds !== undefined &&
    lastSeen !== undefined &&
    now - lastSeen > config.idleSeconds * 1000
  ) {
    return "idle";
  }
  if (
    config.absoluteSeconds !== undefined &&
    now - envelope.createdAt > config.absoluteSeconds * 1000
  ) {
    return "absolute";
  }
  if (ver !== undefined && ver < config.currentVersion) {
    return "version";
  }
  return null;
};

/**
 * The rolling-refresh expiry, capped by the absolute ceiling when one is
 * configured. Returns `null` when the ceiling has already passed (the
 * session must die instead of being refreshed).
 */
export const clampedRollingExpiry = (
  rollingExpiry: number,
  createdAt: number,
  absoluteSeconds: number | undefined,
  now: number,
): number | null => {
  if (absoluteSeconds === undefined) return rollingExpiry;
  const capped = Math.min(rollingExpiry, createdAt + absoluteSeconds * 1000);
  return capped <= now ? null : capped;
};

/**
 * Parse the policy claims off a decoded cookie payload. Absent/malformed
 * values mean ABSENT (legacy envelope) — the checks they feed skip
 * accordingly, never guess.
 */
export const parsePolicyClaims = (
  payload: Record<string, unknown>,
): { lastSeen?: number | undefined; ver?: number | undefined } => {
  const lastSeen =
    typeof payload.lastSeen === "number" && Number.isFinite(payload.lastSeen)
      ? { lastSeen: payload.lastSeen }
      : {};
  const ver =
    typeof payload.ver === "number" && Number.isInteger(payload.ver) && payload.ver > 0
      ? { ver: payload.ver }
      : {};
  return { ...lastSeen, ...ver };
};

// ── Envelope codec ──────────────────────────────────────────────────────

import { sessionOpen, signCookie, verifyCookie } from "@ignex/native";
import { err, ok, type Result } from "@ignex/shared";
import { verifyRing } from "./keyring";

/**
 * Create the envelope codec: the fused legacy decode path (cookies written
 * before creation timestamps existed) + the two-step fallback (verifyCookie
 * + JSON.parse) that is the current wire format, and the signing encoder.
 * Byte-compatible contract — moving this module must not move the bytes.
 */
export const createEnvelopeCodec = (options: {
  secrets: readonly (string | Uint8Array)[];
  ttlSeconds: number;
  fusionEnabled: boolean;
  now: () => number;
}): {
  decodeEnvelope(raw: string | undefined): Result<Envelope, DecodeError>;
  encodeEnvelope(envelope: Envelope): string;
} => {
  const { secrets, ttlSeconds, fusionEnabled, now } = options;

  const legacyCreatedAt = (exp: number): number => Math.max(0, exp * 1000 - ttlSeconds * 1000);

  const parseData = (raw: string | null): Result<SessionData, DecodeError> => {
    if (!raw || raw === "null") return ok({});
    try {
      const parsed = JSON.parse(raw) as unknown;
      return ok(parsed != null && typeof parsed === "object" ? (parsed as SessionData) : {});
    } catch {
      return err("invalid-json");
    }
  };

  /** Fused decoding remains available for cookies written before creation timestamps existed. */
  const decodeFused = (raw: string): Result<Envelope, DecodeError> | null => {
    const opened = verifyRing(secrets, (entry) => sessionOpen(raw, entry));
    if (!opened) return null;
    const exp = typeof opened.exp === "number" ? Math.floor(opened.exp) : 0;
    if (opened.id.length === 0) return err("invalid-id");
    if (exp * 1000 <= now()) return err("expired");
    const data = parseData(opened.dataJson);
    return data.ok === false
      ? data
      : ok({ id: opened.id, data: data.value, exp, createdAt: legacyCreatedAt(exp) });
  };

  /** Two-step fallback: verifyCookie + JSON.parse (byte-compatible contract). */
  const decodeFallback = (raw: string): Result<Envelope, DecodeError> => {
    const unsigned = verifyRing(secrets, (entry) => verifyCookie(raw, entry));
    if (!unsigned) return err("invalid-signature");
    try {
      const payload = JSON.parse(unsigned) as Record<string, unknown>;
      if (typeof payload.id !== "string" || payload.id.length === 0) return err("invalid-id");
      const exp = typeof payload.exp === "number" ? payload.exp : Math.floor(now() / 1000);
      if (exp * 1000 <= now()) return err("expired");
      const data =
        payload.data != null && typeof payload.data === "object"
          ? (payload.data as SessionData)
          : {};
      const createdAt =
        typeof payload.createdAt === "number" && Number.isFinite(payload.createdAt)
          ? payload.createdAt
          : legacyCreatedAt(exp);
      return ok({
        id: payload.id,
        data,
        exp,
        createdAt,
        ...parsePolicyClaims(payload),
      });
    } catch {
      return err("invalid-json");
    }
  };

  return {
    decodeEnvelope(raw: string | undefined): Result<Envelope, DecodeError> {
      if (!raw) return err("missing");
      if (fusionEnabled) return decodeFused(raw) ?? decodeFallback(raw);
      return decodeFallback(raw);
    },
    encodeEnvelope(envelope: Envelope): string {
      const signKey = secrets[0];
      if (signKey === undefined) throw new Error("session secret ring is empty");
      return signCookie(JSON.stringify(envelope), signKey);
    },
  };
};
