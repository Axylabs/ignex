/**
 * @fileoverview Outbound/inbound webhook signatures — the HMAC
 * timestamp-and-signature envelope every webhook consumer expects
 * (Stripe/GitHub-style `t=<ts>,v1=<hex>` scheme).
 *
 * Security properties (all pinned in audit-adjacent tests):
 *  - signature covers `"{timestamp}.{payload}"` — replaying an old capture
 *    fails the freshness window even with the secret intact;
 *  - comparison is constant-time (hex equality via length-checked diff);
 *  - multiple `v1=` entries verify (key rotation on the PROVIDER side);
 *  - verification is `verifyWebhook(payload, headerValue, secret)` — the
 *    raw header string form keeps transport-agnostic (Bun/Node headers,
 *    queue metadata, logs);
 *  - tolerance default 300 s: tight enough to bound replay, loose enough
 *    for delivery retries. Replay-within-window protection is the
 *    consumer's event-id idempotency (an envelope nonce without shared
 *    storage would be security theater).
 */
import { hmacSha256 } from "@ignex/native";
import { normalizeSecrets, type SecretInput } from "./keyring";

/** Options for {@link signWebhook}. */
export interface WebhookSignOptions {
  /** Signature timestamp (epoch seconds). Default: now. */
  timestamp?: number;
  /** Header name produced for convenience. Default `"x-webhook-signature"`. */
  headerName?: string;
}

/** A computed webhook signature (header pair ready to attach to a dispatch). */
export interface WebhookSignature {
  /** Epoch seconds the signature covers. */
  readonly timestamp: number;
  /** The raw header value: `t=<ts>,v1=<hex>[,v1=<hex>…]`. */
  readonly value: string;
  /** The header name carrying {@link WebhookSignature.value}. */
  readonly headerName: string;
}

const DEFAULT_HEADER = "x-webhook-signature";

/**
 * The shared HMAC contract returns the 64-lowercase-hex digest AS ASCII
 * bytes (byte-compatible across native/Bun/Node backends) — decode it to
 * the hex string the `t=,v1=` header carries.
 */
const digestHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("utf8");

/** Compute the signing key ring: current secret first (rotation-safe verify). */
const keyring = (secret: SecretInput): readonly (string | Uint8Array)[] => normalizeSecrets(secret);

/**
 * Sign a webhook payload. The signature covers `"{timestamp}.{payload}"`,
 * so a captured (payload, signature) pair cannot be replayed past the
 * consumer's freshness window.
 */
export const signWebhook = (
  payload: string | Uint8Array,
  secret: SecretInput,
  options: WebhookSignOptions = {},
): WebhookSignature => {
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const headerName = options.headerName ?? DEFAULT_HEADER;
  const key = keyring(secret)[0];
  if (key === undefined) throw new Error("webhook secret ring is empty");
  // The signed message is `"{timestamp}.{payload}"` — text as UTF-8, binary
  // as its raw bytes (verifyWebhook concatenates identically).
  const signed =
    typeof payload === "string"
      ? Buffer.from(`${timestamp}.${payload}`)
      : Buffer.concat([Buffer.from(`${timestamp}.`), Buffer.from(payload)]);
  const digest = digestHex(hmacSha256(typeof key === "string" ? Buffer.from(key) : key, signed));
  return { timestamp, value: `t=${timestamp},v1=${digest}`, headerName };
};

/** Options for {@link verifyWebhook}. */
export interface WebhookVerifyOptions {
  /** Max age (seconds) of a signature. Default 300. */
  toleranceSeconds?: number;
  /** Now (epoch seconds) — injectable for deterministic tests. */
  now?: number;
}

/**
 * Verify a webhook signature header against a payload.
 *
 * @param headerValue - The raw `t=…,v1=…` header (or a Headers object plus
 *   `headerName`). Multiple `v1=` digests verify (provider key rotation).
 */
export const verifyWebhook = (
  payload: string | Uint8Array,
  headerValue: string,
  secret: SecretInput,
  options: WebhookVerifyOptions = {},
): boolean => {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? 300;

  let timestamp = Number.NaN;
  const digests: string[] = [];
  for (const part of headerValue.split(",")) {
    const [rawKey, rawValue] = part.trim().split("=", 2);
    if (rawKey === "t") timestamp = Number(rawValue);
    else if (rawKey === "v1" && rawValue !== undefined) digests.push(rawValue.trim());
  }
  if (!Number.isInteger(timestamp) || timestamp <= 0 || digests.length === 0) return false;
  if (Math.abs(now - timestamp) > tolerance) return false;

  const signedMessage =
    typeof payload === "string"
      ? Buffer.from(`${timestamp}.${payload}`)
      : Buffer.concat([Buffer.from(`${timestamp}.`), Buffer.from(payload)]);

  return keyring(secret).some((entry) =>
    digests.some((digest) => {
      const expected = digestHex(
        hmacSha256(typeof entry === "string" ? Buffer.from(entry) : entry, signedMessage),
      );
      if (expected.length !== digest.length) return false;
      let diff = 0;
      for (let i = 0; i < expected.length; i++) {
        diff |= expected.charCodeAt(i) ^ digest.charCodeAt(i);
      }
      return diff === 0;
    }),
  );
};
