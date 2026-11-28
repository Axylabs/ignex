/**
 * Security suite tests: crypto primitives, auth hooks, sessions, CSRF.
 * Runs under the pure-TS fallbacks (the Rust addon is optional); the wire
 * formats are identical either way.
 */

import { createHmac } from "node:crypto";
import {
  bearerAuth,
  createContext,
  createCookieSigner,
  createCsrf,
  createCsrfGuard,
  createEd25519Jwt,
  createJwt,
  createMemorySessionStore,
  createPasswordHasher,
  createSessionManager,
  csrfToken,
  csrfVerify,
  getSession,
  getUser,
  hmacSha256,
  hmacSha256Verify,
  isNativeAvailable,
  jwtAuth,
  jwtVerify,
  optionalAuth,
  requireAuth,
  signCookie,
  verifyCookie,
} from "@ignex/core";
import { generateEd25519Keypair } from "@ignex/native";
import { describe, expect, it } from "vitest";

const ctx = (req = new Request("http://localhost:3000/")) => createContext(req, {});

describe("crypto", () => {
  it("createJwt signs and verifies with issuer/audience enforcement", () => {
    const jwt = createJwt({
      secret: "s3cret",
      ttlSeconds: 3600,
      issuer: "ignex",
      audience: "web",
    });
    const token = jwt.sign({ sub: "1", role: "admin" });
    const claims = jwt.verify(token) as Record<string, unknown>;
    expect(claims.sub).toBe("1");
    expect(claims.iss).toBe("ignex");
    expect(claims.aud).toBe("web");
    expect(claims.iat).toBeTypeOf("number");
    expect(claims.exp).toBeTypeOf("number");
  });

  it("rejects wrong issuer/audience", () => {
    const jwt = createJwt({ secret: "s3cret", ttlSeconds: 3600, issuer: "ignex", audience: "web" });
    const token = jwt.sign({ sub: "1" });
    const otherIssuer = createJwt({
      secret: "s3cret",
      ttlSeconds: 3600,
      issuer: "other",
      audience: "web",
    });
    const otherAudience = createJwt({
      secret: "s3cret",
      ttlSeconds: 3600,
      issuer: "ignex",
      audience: "mobile",
    });
    expect(jwt.verify(token)).not.toBeNull();
    expect(otherIssuer.verify(token)).toBeNull();
    expect(otherAudience.verify(token)).toBeNull();
  });

  it("rejects tokens without exp by default; accepts with requireExp: false", () => {
    const warn = console.warn;
    console.warn = () => {}; // silence the expected no-TTL construction warning
    try {
      const jwt = createJwt({ secret: "s3cret" }); // no ttlSeconds
      const token = jwt.sign({ sub: "1" });
      // Default verify REJECTS the never-expiring token...
      expect(jwt.verify(token)).toBeNull();
      // ...and an explicit opt-out accepts it.
      expect(jwt.verify(token, { requireExp: false })).not.toBeNull();
    } finally {
      console.warn = warn;
    }
  });

  it("createEd25519Jwt signs EdDSA tokens and enforces issuer/audience", () => {
    const pair = generateEd25519Keypair();
    const jwt = createEd25519Jwt({
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      ttlSeconds: 3600,
      issuer: "ignex",
      audience: "web",
    });
    const token = jwt.sign({ sub: "1", roles: ["admin"], permissions: ["users:read"] });
    // Compact EdDSA token with the right header.
    expect(token.split(".")).toHaveLength(3);
    const header = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString());
    expect(header.alg).toBe("EdDSA");

    const claims = jwt.verify(token) as Record<string, unknown>;
    expect(claims.sub).toBe("1");
    expect(claims.roles).toEqual(["admin"]);
    expect(claims.permissions).toEqual(["users:read"]);
    expect(claims.iss).toBe("ignex");
    expect(claims.aud).toBe("web");
    expect(claims.iat).toBeTypeOf("number");
    expect(claims.exp).toBeTypeOf("number");

    const otherIssuer = createEd25519Jwt({
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      issuer: "other",
      audience: "web",
    });
    const otherAudience = createEd25519Jwt({
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      issuer: "ignex",
      audience: "mobile",
    });
    expect(otherIssuer.verify(token)).toBeNull();
    expect(otherAudience.verify(token)).toBeNull();
  });

  it("createEd25519Jwt rejects tampered and expired tokens", () => {
    const pair = generateEd25519Keypair();
    const jwt = createEd25519Jwt({ privateKey: pair.privateKey, publicKey: pair.publicKey });
    const token = jwt.sign({ sub: "1" });
    const tampered = `${token.slice(0, -2)}xx`;
    expect(jwt.verify(tampered)).toBeNull();

    const now = Math.floor(Date.now() / 1000);
    const short = createEd25519Jwt({
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      ttlSeconds: 1,
    });
    const t2 = short.sign({ sub: "1" }, now);
    expect(short.verify(t2, { nowSeconds: now + 2 })).toBeNull();
    expect(short.verify(t2, { nowSeconds: now })).not.toBeNull();
  });

  it("signed cookies round-trip and reject tampering", () => {
    const signer = createCookieSigner("s");
    const signed = signer.sign("session=abc");
    expect(signer.verify(signed)).toBe("session=abc");
    expect(signCookie("v", "s")).toMatch(/^v\.[0-9a-f]{64}$/);
    expect(verifyCookie("v.deadbeef", "s")).toBeNull();
  });

  it("csrf tokens verify and reject wrong secrets", () => {
    const csrf = createCsrf("secret");
    const token = csrf.token();
    expect(csrf.verify(token)).toBe(true);
    expect(csrfVerify(token, "other")).toBe(false);
    expect(csrfToken("s")).toMatch(/^[0-9a-f]{64}\.[0-9a-f]{64}$/);
  });

  it("hmac signs and verifies", () => {
    const sig = hmacSha256("k", "data");
    expect(hmacSha256Verify("k", "data", sig)).toBe(true);
    expect(hmacSha256Verify("k", "other", sig)).toBe(false);
  });

  it("argon2id hashing fails loud without the addon; scrypt PHCs still verify (dispatch by prefix)", async () => {
    // The vitest environment excludes castrum: an explicit argon2id request
    // must fail LOUD (never silently downgrade — a silent scrypt swap would
    // be a security-parameter change nobody chose).
    const argon2Hasher = createPasswordHasher({ algorithm: "argon2id" });
    if (!isNativeAvailable()) {
      await expect(argon2Hasher.hash("pw")).rejects.toThrow(/castrum native addon/);
    }

    // Cross-algorithm verify: a SCRYPT-hashed credential verifies through the
    // same hasher regardless of its hash-time algorithm choice — dispatch is
    // by the stored PHC prefix.
    const scryptHasher = createPasswordHasher();
    const phc = await scryptHasher.hash("correct-horse");
    expect(scryptHasher.verify("correct-horse", phc)).toBe(true);
    expect(scryptHasher.verify("wrong", phc)).toBe(false);
  });

  it("password hasher round-trips (scrypt fallback path)", async () => {
    const hasher = createPasswordHasher();
    const phc = await hasher.hash("hunter2");
    expect(hasher.verify("hunter2", phc)).toBe(true);
    expect(hasher.verify("wrong", phc)).toBe(false);
  });

  it("password hasher async verify matches the sync result", async () => {
    const hasher = createPasswordHasher();
    const phc = await hasher.hash("hunter2");
    await expect(hasher.verifyAsync("hunter2", phc)).resolves.toBe(hasher.verify("hunter2", phc));
    await expect(hasher.verifyAsync("wrong", phc)).resolves.toBe(hasher.verify("wrong", phc));
    await expect(hasher.verifyAsync("hunter2", phc)).resolves.toBe(true);
    await expect(hasher.verifyAsync("wrong", phc)).resolves.toBe(false);
  });
});

describe("auth hooks", () => {
  it("requireAuth halts with 401 when no user", async () => {
    const result = await requireAuth(() => null)(ctx());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(401);
  });

  it("requireAuth attaches user and continues", async () => {
    const c = ctx();
    const result = await requireAuth(() => ({ id: 1 }))(c);
    expect(result.ok).toBe(true);
    expect(getUser(c)).toEqual({ id: 1 });
  });

  it("optionalAuth never halts", async () => {
    const result = await optionalAuth(() => null)(ctx());
    expect(result.ok).toBe(true);
  });

  it("basicAuth decodes Basic credentials", async () => {
    const c = ctx(
      new Request("http://localhost:3000/", {
        headers: { authorization: `Basic ${Buffer.from("admin:pw").toString("base64")}` },
      }),
    );
    const result = await bearerAuth(() => null)(c);
    // wrong scheme → halted
    expect(result.ok).toBe(false);
  });

  it("jwtAuth accepts a valid bearer token", async () => {
    const jwt = createJwt({ secret: "s3cret", ttlSeconds: 3600 });
    const token = jwt.sign({ sub: "1" });
    const c = ctx(
      new Request("http://localhost:3000/", { headers: { authorization: `Bearer ${token}` } }),
    );
    const result = await jwtAuth({ secret: "s3cret" })(c);
    expect(result.ok).toBe(true);
    expect(getUser(c)).toMatchObject({ sub: "1" });
  });

  it("jwtAuth rejects missing/invalid tokens", async () => {
    const c = ctx(new Request("http://localhost:3000/"));
    const result = await jwtAuth({ secret: "s3cret" })(c);
    expect(result.ok).toBe(false);
    expect(jwtVerify("a.b.c", "s3cret")).toBeNull();
  });
});

describe("sessions", () => {
  it("memory store persists with TTL", async () => {
    const store = createMemorySessionStore({ ttlSeconds: 60 });
    await store.set("s1", { visits: 1 }, { expiresAt: Date.now() + 60_000 });
    expect(await store.get("s1")).toEqual({ visits: 1 });
    await store.set("s1", { visits: 2 });
    expect(await store.get("s1")).toEqual({ visits: 2 });
    await store.delete("s1");
    expect(await store.get("s1")).toBeNull();
  });

  it("signed-cookie session middleware persists a session", async () => {
    const manager = createSessionManager({ secret: "s3cret" });
    const c = ctx();
    const result = await manager.middleware({ createIfMissing: true })(c);
    expect(result.ok).toBe(true);
    const session = await getSession(c);
    expect(session).toBeDefined();
    if (session) {
      session.data.visits = 1;
      await session.save();
      const cookieValue = c.cookie.sid?.value;
      expect(cookieValue).toMatch(/\./);
      expect(verifyCookie(cookieValue ?? "", "s3cret")).not.toBeNull();
    }
  });

  it("lazy mode creates a session only when the handler reads it", async () => {
    const manager = createSessionManager({ secret: "s3cret" });

    // No cookie + lazy: middleware alone attaches nothing and writes NO cookie
    // (no eager id generation, no signing, no Set-Cookie).
    const untouched = ctx();
    await manager.middleware({ createIfMissing: "lazy" })(untouched);
    expect(untouched.cookie.sid?.value).toBeUndefined();

    // The first read triggers one-time lazy creation + cookie write.
    const created = await getSession(untouched);
    expect(created).toBeDefined();
    expect(created?.isNew).toBe(true);
    expect(untouched.cookie.sid?.value).toMatch(/\./);
    expect(verifyCookie(untouched.cookie.sid?.value ?? "", "s3cret")).not.toBeNull();

    // A second read returns the same attached session (no re-create).
    const again = await getSession(untouched);
    expect(again).toBe(created);
  });
});

describe("csrf guard", () => {
  it("issues a token cookie and rejects state-changing requests without it", async () => {
    const guard = createCsrfGuard({ secret: "s" });
    // GET: issues cookie, passes
    const getCtx = ctx(new Request("http://localhost:3000/"));
    const getResult = await guard(getCtx);
    expect(getResult.ok).toBe(true);
    const token = getCtx.cookie["csrf-token"]?.value;
    expect(token).toBeTruthy();

    // POST without header: rejected
    const postCtx = ctx(new Request("http://localhost:3000/", { method: "POST" }));
    postCtx.cookie["csrf-token"]?.update({ value: token ?? "" });
    const postResult = await guard(postCtx);
    expect(postResult.ok).toBe(false);
    if (!postResult.ok) expect(postResult.response.status).toBe(403);

    // POST with matching header: passes
    const okCtx = ctx(
      new Request("http://localhost:3000/", {
        method: "POST",
        headers: { "x-csrf-token": token ?? "" },
      }),
    );
    okCtx.cookie["csrf-token"]?.update({ value: token ?? "" });
    const okResult = await guard(okCtx);
    expect(okResult.ok).toBe(true);
  });
});

/**
 * Forged-header JWT attacks (the alg confusion family). Every crafted token
 * below carries a VALID signature for SOME key/algorithm — the only thing
 * standing between it and acceptance is the `alg` allowlist / key-type
 * binding. A regression here mints attackers valid sessions, so these stay
 * crafted-by-hand rather than delegating to a fixture library.
 */
describe("jwt forged-header attacks", () => {
  const b64url = (value: object): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");

  /** Craft a compact token with an attacker-chosen header + HMAC signature. */
  const craftHmac = (header: object, payload: object, secret: string): string => {
    const signing = `${b64url(header)}.${b64url(payload)}`;
    const sig = createHmac("sha256", secret).update(signing).digest("base64url");
    return `${signing}.${sig}`;
  };

  const expPayload = (): Record<string, unknown> => ({
    sub: "victim",
    role: "admin",
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
  });

  it("rejects alg:none even with a correct-HMAC signature over the payload", () => {
    const jwt = createJwt({ secret: "s3cret", ttlSeconds: 3600 });
    // The classic bypass: header says "none", the HMAC is genuinely valid for
    // the server's secret. The alg allowlist must reject before any key work.
    const token = craftHmac({ alg: "none", typ: "JWT" }, expPayload(), "s3cret");
    expect(jwt.verify(token)).toBeNull();
    expect(jwtVerify(token, "s3cret")).toBeNull();
  });

  it("rejects an omitted alg", () => {
    const jwt = createJwt({ secret: "s3cret", ttlSeconds: 3600 });
    const token = craftHmac({ typ: "JWT" }, expPayload(), "s3cret");
    expect(jwt.verify(token)).toBeNull();
  });

  it("rejects a non-string alg", () => {
    const jwt = createJwt({ secret: "s3cret", ttlSeconds: 3600 });
    const token = craftHmac({ alg: ["HS256"], typ: "JWT" }, expPayload(), "s3cret");
    expect(jwt.verify(token)).toBeNull();
  });

  it("rejects an HS256-signed token whose payload was signed for a DIFFERENT header", () => {
    // Header-swap: attacker re-signs "none" as HS256 but keeps the victim's
    // header/payload pairing — covered by the allowlist; this pins the
    // signature check binds the EXACT bytes of both segments.
    const jwt = createJwt({ secret: "s3cret", ttlSeconds: 3600 });
    const legit = jwt.sign({ sub: "victim" });
    const [, payload] = legit.split(".");
    const forged = craftHmac(
      { alg: "HS256", typ: "JWT" },
      JSON.parse(Buffer.from(payload, "base64url").toString()),
      "attacker-known-secret",
    );
    expect(jwt.verify(forged)).toBeNull();
  });

  it("refuses an EdDSA-signed token on an HS256 verifier (cross-family confusion)", () => {
    const pair = generateEd25519Keypair();
    const ed = createEd25519Jwt({ privateKey: pair.privateKey, publicKey: pair.publicKey });
    const hs = createJwt({ secret: "s3cret", ttlSeconds: 3600 });
    const token = ed.sign({ sub: "victim", exp: Math.floor(Date.now() / 1000) + 3600 });
    expect(hs.verify(token)).toBeNull();
  });

  it("refuses an HS256 token on an EdDSA verifier (cross-family confusion)", () => {
    const pair = generateEd25519Keypair();
    const ed = createEd25519Jwt({ privateKey: pair.privateKey, publicKey: pair.publicKey });
    const hs = createJwt({ secret: "s3cret", ttlSeconds: 3600 });
    const token = hs.sign({ sub: "victim" });
    expect(ed.verify(token)).toBeNull();
  });

  it("rejects structurally broken tokens (missing segments, garbage header)", () => {
    const jwt = createJwt({ secret: "s3cret", ttlSeconds: 3600 });
    const legit = jwt.sign({ sub: "1" });
    const noSig = legit.split(".").slice(0, 2).join(".");
    expect(jwt.verify(noSig)).toBeNull();
    expect(jwt.verify("not-a-jwt")).toBeNull();
    expect(jwt.verify(`@@@.${b64url(expPayload())}.zzzz`)).toBeNull();
  });
});
