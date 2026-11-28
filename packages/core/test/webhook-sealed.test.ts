/**
 * @fileoverview Webhook signing (`signWebhook`/`verifyWebhook`) and
 * encryption-at-rest (`createSealer`) — the two "enterprise plumbing"
 * primitives this hardening pass adds.
 *
 * Webhook pins: the `t=,v1=` envelope covers `{timestamp}.{payload}`
 * (replay of a captured pair dies at the tolerance window), comparison is
 * constant-time, multiple `v1=` entries verify (provider key rotation),
 * malformed headers verify false, and wrong secrets fail closed.
 *
 * Sealer pins: round-trip under the same context, tamper/truncation → null,
 * cross-context and cross-key values do NOT open, every seal uses a fresh
 * nonce, weak master keys fail the credential gate, and a key-rotation ring
 * keeps old values openable while new seals use the current key.
 */
import { createSealer, signWebhook, verifyWebhook } from "@ignex/core";
import { describe, expect, it } from "vitest";

const SECRET = "a-strong-webhook-secret-123456789";
const BODY = JSON.stringify({ event: "invoice.paid", id: "evt_42" });

describe("signWebhook / verifyWebhook", () => {
  const frozen = { now: 1_800_000_000, tolerance: 300 };

  it("round-trips a signed payload", () => {
    const sig = signWebhook(BODY, SECRET, { timestamp: frozen.now });
    expect(sig.headerName).toBe("x-webhook-signature");
    expect(sig.value).toMatch(/^t=1800000000,v1=[0-9a-f]{64}$/);
    expect(verifyWebhook(BODY, sig.value, SECRET, frozen)).toBe(true);
  });

  it("round-trips binary payloads byte-exactly", () => {
    const bytes = new Uint8Array([0, 1, 2, 0x89, 0x50, 0x4e, 0x47, 255]);
    const sig = signWebhook(bytes, SECRET, { timestamp: frozen.now });
    expect(verifyWebhook(bytes, sig.value, SECRET, frozen)).toBe(true);
    // The same bytes mutated anywhere fail.
    const mutated = bytes.slice();
    mutated[0] = 1;
    expect(verifyWebhook(mutated, sig.value, SECRET, frozen)).toBe(false);
  });

  it("rejects a tampered payload with a valid-looking signature", () => {
    const sig = signWebhook(BODY, SECRET, { timestamp: frozen.now });
    const tampered = BODY.replace("invoice.paid", "invoice.refund");
    expect(verifyWebhook(tampered, sig.value, SECRET, frozen)).toBe(false);
  });

  it("enforces the freshness window (replay dies at the boundary)", () => {
    const sig = signWebhook(BODY, SECRET, { timestamp: frozen.now });
    // Within tolerance: fine.
    expect(verifyWebhook(BODY, sig.value, SECRET, { ...frozen, now: frozen.now + 300 })).toBe(true);
    // One second past it: replay rejected.
    expect(verifyWebhook(BODY, sig.value, SECRET, { ...frozen, now: frozen.now + 301 })).toBe(
      false,
    );
    // Future-stamped (skewed producer) beyond tolerance also rejected.
    expect(verifyWebhook(BODY, sig.value, SECRET, { ...frozen, now: frozen.now - 301 })).toBe(
      false,
    );
  });

  it("verifies any of several v1 digests (provider key rotation)", () => {
    const current = signWebhook(BODY, "a-strong-webhook-secret-new0001", { timestamp: frozen.now });
    const previous = signWebhook(BODY, "a-strong-webhook-secret-old0001", {
      timestamp: frozen.now,
    });
    const both = `${current.value},v1=${previous.value.split("v1=")[1]}`;
    expect(verifyWebhook(BODY, both, "a-strong-webhook-secret-new0001", frozen)).toBe(true);
    expect(verifyWebhook(BODY, both, "a-strong-webhook-secret-old0001", frozen)).toBe(true);
  });

  it("fails closed on malformed headers, wrong secrets, and garbage", () => {
    const sig = signWebhook(BODY, SECRET, { timestamp: frozen.now });
    expect(verifyWebhook(BODY, "v1=deadbeef", SECRET, frozen)).toBe(false); // no timestamp
    expect(verifyWebhook(BODY, "t=notanumber,v1=aa", SECRET, frozen)).toBe(false);
    expect(verifyWebhook(BODY, "", SECRET, frozen)).toBe(false);
    expect(verifyWebhook(BODY, sig.value, "a-strong-webhook-secret-WRONG00", frozen)).toBe(false);
    // Truncated digest: length check fires before any comparison work.
    expect(verifyWebhook(BODY, `t=${frozen.now},v1=${sig.value.slice(-10)}`, SECRET, frozen)).toBe(
      false,
    );
  });
});

describe("createSealer (encryption at rest)", () => {
  const KEY = "a-strong-sealer-master-key-12345";

  it("round-trips values under the same context", () => {
    const sealer = createSealer({ key: KEY });
    const sealed = sealer.seal('{"token":"dot-dot-dot"}');
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(sealer.open(sealed)).toBe('{"token":"dot-dot-dot"}');
  });

  it("renders stored values opaque (no plaintext leakage)", () => {
    const sealer = createSealer({ key: KEY });
    const sealed = sealer.seal("super-secret-provider-token");
    expect(sealed).not.toContain("super-secret");
  });

  it("rejects tampered and truncated values with null (never throws)", () => {
    const sealer = createSealer({ key: KEY });
    const sealed = sealer.seal("value");
    const tampered = `${sealed.slice(0, -2)}xx`;
    expect(sealer.open(tampered)).toBeNull();
    expect(sealer.open("v1.nonsense")).toBeNull();
    expect(sealer.open("v2.abc.def")).toBeNull(); // unknown version → no guessing
    expect(sealer.open("")).toBeNull();
    expect(sealer.open("v1.!!!!.!!!!")).toBeNull(); // invalid base64url
  });

  it("domain-separates contexts: values do not cross", () => {
    const sessions = createSealer({ key: KEY, context: "session-blobs" });
    const tokens = createSealer({ key: KEY, context: "provider-tokens" });
    const sealed = sessions.seal("payload");
    expect(tokens.open(sealed)).toBeNull();
  });

  it("gates weak master keys like every credential factory", () => {
    // The gate is strict OUTSIDE explicit local dev; vitest runs as
    // NODE_ENV=test (lenient), so enforce the staging shape explicitly.
    const strict = (fn: () => void, env?: string): void => {
      const prev = process.env.NODE_ENV;
      if (env === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = env;
      try {
        expect(fn).toThrow();
      } finally {
        if (prev === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prev;
      }
    };
    strict(() => createSealer({ key: "short" }), undefined);
    strict(() => createSealer({ key: "dev-secret-change-me" }), "production");
  });

  it("keeps values openable across a key rotation ring", () => {
    const OLD = "a-strong-sealer-old-key-00001";
    const NEW = "a-strong-sealer-new-key-00002";
    const oldSealer = createSealer({ key: OLD });
    const legacy = oldSealer.seal("written-before-rotation");

    // A ring whose current key is NEW but that still holds OLD opens the
    // legacy value; fresh seals use the CURRENT key (NEW).
    const rotated = createSealer({ key: [NEW, OLD] });
    expect(rotated.open(legacy)).toBe("written-before-rotation");
    const fresh = rotated.seal("written-after-rotation");
    expect(createSealer({ key: OLD }).open(fresh)).toBeNull();
    expect(rotated.open(fresh)).toBe("written-after-rotation");
  });

  it("seals with a fresh nonce every time (no deterministic repeats)", () => {
    const sealer = createSealer({ key: KEY });
    const a = sealer.seal("same-input");
    const b = sealer.seal("same-input");
    expect(a).not.toBe(b);
    expect(sealer.open(b)).toBe("same-input");
  });
});
