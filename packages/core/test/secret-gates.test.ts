/**
 * Secret-strength gates across every credential-verifying constructor
 * (2026-11 hardening pass, round two).
 *
 * The session manager has gated weak secrets since the first hardening pass;
 * this pins the SAME gate on the rest of the credential surface — JWT
 * (HS256 + EdDSA private key), signed cookies, CSRF tokens and AEAD keys —
 * plus the two secure-default follow-ons it enabled:
 *   - session cookies turn `Secure` in the unwired staging shape
 *     (`NODE_ENV` unset) as well, not just `NODE_ENV=production`;
 *   - RBAC zero-argument guards fail CLOSED (an empty requirement list is
 *     unsatisfiable, not "authentication is enough").
 * Also pins `readRequestCookie` parity with the native cookie parser on
 * bare-token parts (`foo` → value ""), the byte-compat contract its JSDoc
 * already promised.
 */
import {
  can,
  canAll,
  createAead,
  createApp,
  createContext,
  createCookieSigner,
  createCsrf,
  createEd25519Jwt,
  createJwt,
  createSessionManager,
  hasRole,
  parseCookieString,
  readRequestCookie,
  session,
  setUser,
} from "@ignex/core";
import { generateEd25519Keypair } from "@ignex/native";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
});

/** Temporarily set NODE_ENV for the duration of a sync callback. */
const withNodeEnv = <T>(env: string | undefined, fn: () => T): T => {
  const prev = process.env.NODE_ENV;
  if (env === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = env;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prev;
  }
};

/** The staging shape: NODE_ENV unset, so strictness cannot be skipped. */
const unset = (fn: () => void): void => withNodeEnv(undefined, fn);
const dev = (fn: () => void): void => withNodeEnv("development", fn);

describe("secret gate — HS256 JWT", () => {
  it("rejects a short secret in the staging shape", () => {
    unset(() => expect(() => createJwt({ secret: "short" })).toThrow(/16 characters/));
  });

  it("rejects known dev defaults in production", () => {
    withNodeEnv("production", () =>
      expect(() => createJwt({ secret: "dev-secret-change-me" })).toThrow(/dev default/),
    );
  });

  it("gates EVERY ring entry, not just the current key", () => {
    unset(() =>
      expect(() => createJwt({ secret: ["a-long-enough-secret-32", "short"] })).toThrow(
        /16 characters/,
      ),
    );
  });

  it("stays lenient in explicit local development", () => {
    dev(() => expect(() => createJwt({ secret: "short" })).not.toThrow());
  });

  it("IGNEX_ALLOW_WEAK_SECRET=1 bypasses with a loud warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      process.env.IGNEX_ALLOW_WEAK_SECRET = "1";
      unset(() => expect(() => createJwt({ secret: "short" })).not.toThrow());
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("IGNEX_ALLOW_WEAK_SECRET=1"));
    } finally {
      delete process.env.IGNEX_ALLOW_WEAK_SECRET;
    }
  });

  it("accepts a properly generated secret everywhere", () => {
    unset(() => expect(() => createJwt({ secret: "a".repeat(32) })).not.toThrow());
  });
});

describe("secret gate — Ed25519 private key", () => {
  it("rejects an implausibly short private key in the staging shape", () => {
    unset(() =>
      expect(() => createEd25519Jwt({ privateKey: "tiny", publicKey: "a".repeat(43) })).toThrow(
        /16 characters/,
      ),
    );
  });

  it("accepts real generated key material", () => {
    const pair = generateEd25519Keypair();
    unset(() =>
      expect(() =>
        createEd25519Jwt({ privateKey: pair.privateKey, publicKey: pair.publicKey }),
      ).not.toThrow(),
    );
  });
});

describe("secret gate — session manager (the first-pass entry point)", () => {
  it("rejects a short secret in the staging shape", () => {
    unset(() => expect(() => createSessionManager({ secret: "s3cret" })).toThrow(/16 characters/));
  });

  it("rejects known dev defaults in production", () => {
    withNodeEnv("production", () =>
      expect(() => createSessionManager({ secret: "dev-secret-change-me" })).toThrow(/dev default/),
    );
  });

  it("stays lenient in explicit local development", () => {
    dev(() => expect(() => createSessionManager({ secret: "super-secret" })).not.toThrow());
  });
});

describe("secret gate — cookie signer / CSRF / AEAD", () => {
  it("createCookieSigner rejects a weak secret in the staging shape", () => {
    unset(() => expect(() => createCookieSigner("dev-secret-change-me")).toThrow(/dev default/));
  });

  it("createCsrf rejects a short secret in the staging shape", () => {
    unset(() => expect(() => createCsrf("abc")).toThrow(/16 characters/));
  });

  it("createAead rejects a short key in the staging shape", () => {
    unset(() => expect(() => createAead(new Uint8Array(8))).toThrow(/16 characters/));
  });

  it("createAead accepts a full-width key", () => {
    unset(() => expect(() => createAead(new Uint8Array(32))).not.toThrow());
  });
});

describe("session Secure default in the unwired staging shape", () => {
  const build = (): ReturnType<typeof createApp> =>
    createApp({
      plugins: [session({ secret: "a-strong-session-secret-123456", createIfMissing: true })],
      handler: () => new Response("ok"),
    });

  it("sets Secure over plain http when NODE_ENV is unset (staging shape)", async () => {
    withNodeEnv(undefined, async () => {
      const res = await build().handler(new Request("http://localhost/"));
      expect(res.headers.get("set-cookie")).toContain("Secure");
    });
  });

  it("an explicit cookieOptions.secure still wins", async () => {
    withNodeEnv(undefined, async () => {
      const app = createApp({
        plugins: [
          session({
            secret: "a-strong-session-secret-123456",
            createIfMissing: true,
            cookieOptions: { secure: false, httpOnly: true, sameSite: "lax", path: "/" },
          }),
        ],
        handler: () => new Response("ok"),
      });
      const res = await app.handler(new Request("http://localhost/"));
      expect(res.headers.get("set-cookie")).not.toContain("Secure");
    });
  });
});

describe("RBAC zero-argument guards fail closed", () => {
  const ctx = (req = new Request("http://localhost:3000/")) => createContext(req, {});
  const authed = () => {
    const c = ctx();
    setUser(c, { sub: "u1", roles: ["viewer"], permissions: ["reports:read"] });
    return c;
  };

  it.each([
    ["hasRole", hasRole()],
    ["can", can()],
    ["canAll", canAll()],
  ] as const)("empty %s requirement is 403 even for an authenticated user", async (_n, guard) => {
    const r = await guard(authed());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.status).toBe(403);
  });

  it.each([hasRole(), can(), canAll()])("empty requirement still 401s the anonymous", async (g) => {
    const r = await g(ctx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.status).toBe(401);
  });
});

describe("readRequestCookie parity with the parser", () => {
  it("bare-token parts decode to an empty value (cookiePairs parity)", () => {
    const header = "foo; sid=abc";
    expect(readRequestCookie(header, "foo")).toBe(parseCookieString(header).foo);
    expect(parseCookieString(header).foo).toBe("");
  });

  it("last value still wins and quoting still unwraps", () => {
    const header = 'sid="first"; other=x; sid=second';
    expect(readRequestCookie(header, "sid")).toBe("second");
    expect(readRequestCookie(header, "other")).toBe("x");
  });
});
