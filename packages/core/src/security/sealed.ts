/**
 * @fileoverview Encryption-at-rest for stored values — authenticated
 * encryption (AEAD) over anything a store, cache, or database row keeps as
 * text: tokens, tokens-of-tokens, session blobs, provider credentials.
 *
 * Why not "just sign it": a MAC'd plaintext is still readable by anyone who
 * exfiltrates the storage (backups, support snapshots, misconfigured object
 * storage). Sealing renders exfiltrated rows opaque; the AEAD tag renders
 * bit-flips and truncations detectable at open time.
 *
 * Format: `v1.<nonce>.<ciphertext‖tag>` (base64url parts, dotted). The
 * version prefix is where a future format change rotates; `open` rejects
 * anything it does not parse instead of guessing.
 *
 * Keys derive via HMAC(secret, context) so one master secret serves many
 * purposes without reusing a raw key across domains (context domain-separates
 * `"ignex.sealed.v1"` + the caller's label). The master secret passes the
 * same strength gate as every other credential factory.
 */
import { hmacSha256 } from "@ignex/native";
import { type Aead, createAead } from "./crypto";
import { gateSecrets, normalizeSecrets, type SecretInput } from "./keyring";

/** Options for {@link createSealer}. */
export interface SealerOptions {
  /** Master secret (or rotation ring — current entry seals). */
  key: SecretInput;
  /**
   * Domain-separation label mixed into the derived key (`"session-blobs"`,
   * `"provider-tokens"`, …). Values sealed under one context do not open
   * under another, even with the same master secret.
   */
  context?: string;
}

/** A seal/open pair for text values at rest. */
export interface Sealer {
  /** Encrypt a plaintext string → `v1.<nonce>.<ct>` (url-safe, storable). */
  seal(value: string): string;
  /**
   * Open a sealed value. Returns `null` on ANY failure — wrong key/context,
   * tampered bytes, truncated input, unknown format version — never throws.
   */
  open(sealed: string): string | null;
}

const NONCE_BYTES = 12;
const VERSION = "v1";

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const fromB64url = (part: string): Uint8Array | null => {
  try {
    return new Uint8Array(Buffer.from(part, "base64url"));
  } catch {
    return null;
  }
};

/**
 * HMAC-derived AEAD key (32 raw bytes) from the master secret + context.
 * The shared HMAC contract returns the digest as ASCII hex bytes — decode
 * to the 32 RAW bytes so the AEAD key is full-entropy, not hex-digit ASCII.
 */
const deriveKey = (secret: string | Uint8Array, context: string): Uint8Array => {
  const info = Buffer.from(`ignex.sealed.v1:${context}`);
  const key = typeof secret === "string" ? Buffer.from(secret) : Buffer.from(secret);
  const hex = Buffer.from(hmacSha256(key, info)).toString("utf8");
  return new Uint8Array(Buffer.from(hex, "hex"));
};

/**
 * Create a sealer for text values at rest.
 *
 * @throws when the master secret fails the credential-strength gate (same
 *   rule as the session manager / JWT factories — no short or dev-default
 *   keys sealing production data).
 */
export const createSealer = (options: SealerOptions): Sealer => {
  const secrets = normalizeSecrets(options.key);
  gateSecrets(secrets, "createSealer");
  const context = options.context ?? "default";

  const aeads = new Map<string, Aead>(
    secrets.map((entry, index) => [
      index === 0 ? "current" : `prev-${index}`,
      createAead(deriveKey(entry, context)),
    ]),
  );
  const currentAead = aeads.get("current");
  if (currentAead === undefined) throw new Error("sealer ring is empty");

  return {
    seal(value: string): string {
      const nonce = new Uint8Array(NONCE_BYTES);
      crypto.getRandomValues(nonce);
      const sealed = currentAead.encrypt(nonce, Buffer.from(value));
      return `${VERSION}.${b64url(nonce)}.${b64url(sealed)}`;
    },
    open(sealed: string): string | null {
      const parts = sealed.split(".");
      if (parts.length !== 3 || parts[0] !== VERSION) return null;
      const nonce = fromB64url(parts[1] ?? "");
      const sealedBytes = fromB64url(parts[2] ?? "");
      if (nonce === null || sealedBytes === null || nonce.length !== NONCE_BYTES) return null;
      // Try every ring entry: values sealed before a key rotation must open.
      for (const aead of aeads.values()) {
        const opened = aead.decrypt(nonce, sealedBytes);
        if (opened !== null) {
          try {
            return Buffer.from(opened).toString("utf8");
          } catch {
            return null;
          }
        }
      }
      return null;
    },
  };
};
