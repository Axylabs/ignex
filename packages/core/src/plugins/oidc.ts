/**
 * @fileoverview OIDC authorization-code + PKCE sign-in — the enterprise
 * identity integration (Okta, Entra ID, Auth0, Keycloak, or any spec-compliant
 * IdP).
 *
 * Flow (all server-side, no implicit tokens in the browser):
 *   GET  {loginPath}    → mint {state, nonce, PKCE verifier} into a signed,
 *                         short-TTL cookie; 302 to the IdP's authorize URL;
 *   GET  {redirectPath} → validate state cookie (signature + TTL + state
 *                         match), exchange the code at the token endpoint,
 *                         fetch + cache the IdP's JWKS, verify the ID token
 *                         (signature via WebCrypto, iss, aud, exp, nonce),
 *                         attach the mapped user, 302 to success.
 *
 * Design constraints:
 *  - **PKCE S256 by default** — public clients are first-class; the code
 *    verifier never leaves the state cookie.
 *  - **Everything injectable**: `authorizationEndpoint`/`tokenEndpoint`/
 *    `jwksUri`/`jwks`/`fetchImpl` overrides make the suite hermetic (no
 *    network in tests) and support pinned IdPs without discovery.
 *  - **Fail loud, fail closed**: state mismatches and token failures emit
 *    `auth_failure` on the audit spine and answer with a JSON envelope
 *    (never a silent redirect).
 *  - The ID-token verifier is exported (`verifyIdToken`) so apps validating
 *    tokens from other channels (webhooks, service tokens) reuse the same
 *    pinning-tested path.
 */
import { randomToken, signCookie, verifyCookie } from "@ignex/native";
import type { IgnexContext } from "../http/context";
import { writeCookie } from "../http/cookies";
import type { IgnexRouter } from "../http/router";
import type { IgnexPlugin } from "../lifecycle/plugin";
import { emitSecurityEvent } from "../security/audit";
import { setUser } from "../security/auth";
import { normalizeSecrets, type SecretInput } from "../security/keyring";

/** Options for {@link oidc}. */
export interface OidcOptions {
  /** The IdP issuer identifier — must match the ID token's `iss` exactly. */
  issuer: string;
  clientId: string;
  /** Confidential-client secret (token endpoint auth: client_secret_post). */
  clientSecret?: string;
  /** Requested scopes. Default `["openid", "profile", "email"]`. */
  scopes?: readonly string[];
  /** Where the IdP sends the browser back. Default `/auth/oidc/callback`. */
  redirectPath?: string;
  /** Where sign-in begins. Default `/auth/oidc/login`. */
  loginPath?: string;
  /** Post-login redirect target. Default `/`. */
  successPath?: string;
  /**
   * PKCE: `true`/`"S256"` (default) sends `code_challenge` (S256) and
   * exchanges with the stored verifier; `false` disables it (confidential
   * clients behind a trusted network only — never for public clients).
   */
  pkce?: boolean | "S256";
  /** Secret for the signed state cookie (rotation ring accepted). */
  cookieSecret: SecretInput;
  /** State cookie name. Default `oidc-state`. */
  cookieName?: string;
  /** State cookie TTL. Default 600 s — longer invites replay windows. */
  stateTtlSeconds?: number;
  /** ID-token audience check. Default `clientId`. */
  audience?: string;
  /**
   * Explicit endpoints: set to skip discovery entirely (pinned IdPs, air-gapped
   * deployments, tests). Partial sets fall back to discovery for the rest.
   */
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  jwksUri?: string;
  /** Static JWKS — skips the `jwksUri` fetch entirely (tests, pinned keys). */
  jwks?: readonly JsonWebKey[];
  /** Fetch implementation. Default global fetch (tests inject a stub). */
  fetchImpl?: typeof fetch;
  /**
   * Map the verified ID-token claims to the app's user object. Default keeps
   * the standard subset: `{ sub, email, emailVerified, name }`.
   */
  mapClaims?: (claims: Record<string, unknown>) => unknown;
  /**
   * Success observer — runs after the user is attached, BEFORE the redirect.
   * The idiomatic hook for `session.rotate()` + `session.save()` (the
   * fixation defense at the identity boundary).
   */
  onSuccess?: (ctx: IgnexContext, claims: Record<string, unknown>) => void | Promise<void>;
}

/** An IDP discovery document — only the fields this plugin consumes. */
interface DiscoveryDocument {
  authorization_endpoint?: string;
  token_endpoint?: string;
  jwks_uri?: string;
}

/** State-cookie payload — signed with `cookieSecret`, opaque to the browser. */
interface StateEnvelope {
  state: string;
  nonce: string;
  returnTo: string;
  iat: number;
  verifier?: string | undefined;
}

/** The verified ID-token claims (the plugin's `mapClaims` input). */
export type IdTokenClaims = Record<string, unknown>;

const b64urlDecodeJson = <T>(segment: string): T | null => {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
};

const sha256B64url = async (input: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", Buffer.from(input));
  return Buffer.from(digest).toString("base64url");
};

const constantTimeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

/**
 * Verify an ID token's signature against a JWKS via WebCrypto.
 * Supports `RS256`, `PS256`, `ES256` — the algorithms mainstream IdPs emit.
 * Returns `null` when no key matches (`kid` unknown / absent) or the
 * signature fails.
 */
const verifySignature = async (
  header: { alg?: string; kid?: string },
  signingInput: string,
  signature: Uint8Array,
  jwks: readonly JsonWebKey[],
): Promise<boolean> => {
  const alg = header.alg ?? "";
  const candidates = (jwks as readonly (JsonWebKey & { kid?: string })[]).filter(
    (jwk) => header.kid === undefined || jwk.kid === header.kid,
  );
  for (const jwk of candidates) {
    try {
      let key: CryptoKey;
      let verifyParams: AlgorithmIdentifier | RsaPssParams | EcdsaParams;
      if (alg === "RS256") {
        key = await crypto.subtle.importKey(
          "jwk",
          { ...jwk, alg: "RS256", key_ops: ["verify"] },
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        verifyParams = { name: "RSASSA-PKCS1-v1_5" };
      } else if (alg === "PS256") {
        key = await crypto.subtle.importKey(
          "jwk",
          { ...jwk, alg: "PS256", key_ops: ["verify"] },
          { name: "RSA-PSS", hash: "SHA-256" },
          false,
          ["verify"],
        );
        verifyParams = { name: "RSA-PSS", saltLength: 32 };
      } else if (alg === "ES256") {
        key = await crypto.subtle.importKey(
          "jwk",
          { ...jwk, alg: "ES256", key_ops: ["verify"] },
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["verify"],
        );
        verifyParams = { name: "ECDSA", hash: "SHA-256" };
      } else {
        return false; // unknown/unsupported alg — fail closed
      }
      const verified = await crypto.subtle.verify(
        verifyParams,
        key,
        signature.buffer.slice(
          signature.byteOffset,
          signature.byteOffset + signature.byteLength,
        ) as ArrayBuffer,
        Buffer.from(signingInput),
      );
      if (verified) return true;
    } catch {
      // wrong key type/shape for this alg — try the next candidate
    }
  }
  return false;
};

/** Options for {@link verifyIdToken} — the exported verification seam. */
export interface VerifyIdTokenOptions {
  /** The IdP's JSON Web Key Set. */
  jwks: readonly JsonWebKey[];
  /** Exact `iss` match (required by spec). */
  issuer: string;
  /** `aud` must equal this (or contain it). */
  audience: string;
  /** Exact `nonce` match (replay binding). Required — pass the minted value. */
  nonce: string;
  /** Now (epoch seconds) — injectable for deterministic tests. */
  now?: number;
  /** Clock skew allowance on `exp` (default 60 s, like mainstream libraries). */
  leewaySeconds?: number;
}

/**
 * Verify an ID token end-to-end: signature (JWKS via WebCrypto), `iss`,
 * `aud`, `exp` (with leeway), and the `nonce` replay binding. Returns the
 * claims, or `null` on any failure — never throws, never partially trusts.
 */
export const verifyIdToken = async (
  token: string,
  options: VerifyIdTokenOptions,
): Promise<IdTokenClaims | null> => {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
  const header = b64urlDecodeJson<{ alg?: string; kid?: string }>(headerB64);
  const claims = b64urlDecodeJson<Record<string, unknown>>(payloadB64);
  if (header === null || claims === null) return null;

  let signature: Uint8Array;
  try {
    signature = new Uint8Array(Buffer.from(signatureB64, "base64url"));
  } catch {
    return null;
  }
  if (!(await verifySignature(header, `${headerB64}.${payloadB64}`, signature, options.jwks))) {
    return null;
  }

  const now = options.now ?? Math.floor(Date.now() / 1000);
  const leeway = options.leewaySeconds ?? 60;
  if (claims.iss !== options.issuer) return null;
  const aud = claims.aud;
  const audienceOk =
    aud === options.audience ||
    (Array.isArray(aud) && (aud as unknown[]).includes(options.audience));
  if (!audienceOk) return null;
  if (typeof claims.exp !== "number" || claims.exp + leeway < now) return null;
  if (typeof claims.nonce !== "string" || !constantTimeEqual(claims.nonce, options.nonce)) {
    return null;
  }
  return claims;
};

/** The default claims → user mapping (standard OIDC profile subset). */
const defaultMapClaims = (claims: Record<string, unknown>): unknown => ({
  sub: claims.sub,
  email: claims.email,
  emailVerified: claims.email_verified === true,
  name: claims.name,
});

/** Create the OIDC authorization-code + PKCE sign-in plugin. */
export const oidc = (options: OidcOptions): IgnexPlugin => {
  const {
    issuer,
    clientId,
    clientSecret,
    scopes = ["openid", "profile", "email"],
    redirectPath = "/auth/oidc/callback",
    loginPath = "/auth/oidc/login",
    successPath = "/",
    pkce = true,
    cookieSecret,
    cookieName = "oidc-state",
    stateTtlSeconds = 600,
    audience = clientId,
    authorizationEndpoint,
    tokenEndpoint,
    jwksUri,
    jwks: staticJwks,
    fetchImpl = fetch,
    mapClaims = defaultMapClaims,
    onSuccess,
  } = options;

  normalizeSecrets(cookieSecret);
  if (pkce !== false && pkce !== true && pkce !== "S256") {
    throw new Error('oidc(): only PKCE "S256" is supported (or pkce: false)');
  }

  // Discovery is lazy (first use) + memoized: an IdP hiccup at boot must
  // not fail the app, and the document is effectively immutable. Explicit
  // options win per-endpoint — a deployment may pin the token endpoint but
  // discover the rest (or supply static JWKS and skip discovery entirely).
  let discovery: Promise<DiscoveryDocument> | null = null;
  const fetchDiscovery = async (): Promise<DiscoveryDocument> => {
    const wellKnown = `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
    const res = await fetchImpl(wellKnown);
    if (!res.ok) throw new Error(`OIDC discovery failed: ${res.status}`);
    return (await res.json()) as DiscoveryDocument;
  };
  const resolveEndpoint = (
    explicit: string | undefined,
    discovered: keyof DiscoveryDocument,
  ): Promise<string> => {
    if (explicit !== undefined) return Promise.resolve(explicit);
    if (discovery === null) {
      discovery = fetchDiscovery();
      discovery.catch(() => {
        discovery = null; // allow a retry on the next login
      });
    }
    return discovery.then((doc) => {
      const value = doc[discovered];
      if (value === undefined) throw new Error(`OIDC discovery document has no ${discovered}`);
      return value;
    });
  };

  // JWKS: static keys win; else explicit jwksUri; else discovery. Fetched
  // once and cached for an hour (IdP rotation is rare; a `kid` miss can
  // force the next fetch by clearing the cache).
  let jwksCache: { keys: readonly JsonWebKey[]; fetchedAt: number } | null = null;
  const resolveJwks = async (): Promise<readonly JsonWebKey[]> => {
    if (staticJwks !== undefined) return staticJwks;
    if (jwksCache !== null && Date.now() - jwksCache.fetchedAt < 3_600_000) return jwksCache.keys;
    const uri = jwksUri !== undefined ? jwksUri : await resolveEndpoint(undefined, "jwks_uri");
    const res = await fetchImpl(uri);
    if (!res.ok) throw new Error(`OIDC JWKS fetch failed: ${res.status}`);
    const body = (await res.json()) as { keys?: JsonWebKey[] };
    const keys: readonly JsonWebKey[] = Array.isArray(body.keys) ? body.keys : [];
    jwksCache = { keys, fetchedAt: Date.now() };
    return keys;
  };

  const stateCookieOptions: Partial<Record<string, unknown>> = {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
  };
  const stateKeys = normalizeSecrets(cookieSecret);
  const signKey = stateKeys[0];
  if (signKey === undefined) throw new Error("oidc(): cookie secret ring is empty");
  const sealState = (envelope: StateEnvelope): string =>
    signCookie(JSON.stringify(envelope), signKey);
  const openState = (raw: string | undefined): StateEnvelope | null => {
    if (raw === undefined) return null;
    const unsigned = verifyCookie(raw, signKey);
    if (unsigned === null) return null;
    try {
      const parsed = JSON.parse(unsigned) as StateEnvelope;
      if (
        typeof parsed.state !== "string" ||
        typeof parsed.nonce !== "string" ||
        typeof parsed.iat !== "number" ||
        Date.now() - parsed.iat > stateTtlSeconds * 1000
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  };

  /** Step 1 — validate the callback against the signed state cookie
   * (signature + TTL + present code + constant-time state match). */
  const readCallbackState = (ctx: IgnexContext): CallbackStep<StateEnvelope & { code: string }> => {
    const code = ctx.query.get("code");
    const state = ctx.query.get("state");
    const envelope = openState(ctx.cookie[cookieName]?.value);
    if (
      code === null ||
      state === null ||
      envelope === null ||
      !constantTimeEqual(envelope.state, state)
    ) {
      return {
        ok: false,
        detail: "oidc state validation failed",
        status: 400,
        code: "OIDC_STATE_INVALID",
      };
    }
    return { ok: true, value: { ...envelope, code } };
  };

  /** Step 2 — exchange the code at the token endpoint (client_secret_post +
   * PKCE verifier). Returns the raw ID token. */
  const exchangeCodeForTokens = async (
    ctx: IgnexContext,
    envelope: StateEnvelope & { code: string },
  ): Promise<CallbackStep<string>> => {
    const tokenUrl = await resolveEndpoint(tokenEndpoint, "token_endpoint");
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: envelope.code,
      redirect_uri: `${ctx.url.origin}${redirectPath}`,
      client_id: clientId,
    });
    if (clientSecret !== undefined) form.set("client_secret", clientSecret);
    if (envelope.verifier !== undefined) form.set("code_verifier", envelope.verifier);

    let tokenResponse: Response;
    try {
      tokenResponse = await fetchImpl(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
    } catch {
      return {
        ok: false,
        detail: "oidc token endpoint unreachable",
        status: 502,
        code: "OIDC_TOKEN_UNREACHABLE",
      };
    }
    if (!tokenResponse.ok) {
      return {
        ok: false,
        detail: `oidc token exchange failed (${tokenResponse.status})`,
        status: 401,
        code: "OIDC_TOKEN_REJECTED",
      };
    }
    const tokens = (await tokenResponse.json()) as { id_token?: string };
    if (typeof tokens.id_token !== "string") {
      return {
        ok: false,
        detail: "oidc token response had no id_token",
        status: 401,
        code: "OIDC_TOKEN_REJECTED",
      };
    }
    return { ok: true, value: tokens.id_token };
  };

  /** Step 3 — verify the ID token (signature + iss + aud + exp + nonce)
   * against the cached JWKS. JWKS fetch failures fail closed. */
  const readVerifiedClaims = async (
    envelope: StateEnvelope,
    idToken: string,
  ): Promise<CallbackStep<IdTokenClaims>> => {
    try {
      const claims = await verifyIdToken(idToken, {
        jwks: await resolveJwks(),
        issuer,
        audience,
        nonce: envelope.nonce,
      });
      if (claims !== null) return { ok: true, value: claims };
    } catch {
      // JWKS fetch/discovery failure — fall through to the rejection below
    }
    return {
      ok: false,
      detail: "oidc id_token verification failed",
      status: 401,
      code: "OIDC_TOKEN_INVALID",
    };
  };

  return {
    name: "oidc",
    version: "0.1.0",

    routes(router: IgnexRouter) {
      // ── Sign-in begin ──────────────────────────────────────────────
      router.get(loginPath, async (ctx) => {
        const authorizeEndpoint = await resolveEndpoint(
          authorizationEndpoint,
          "authorization_endpoint",
        );
        const state = randomToken(16);
        const nonce = randomToken(16);
        const usePkce = pkce !== false;
        const verifier = usePkce ? randomToken(32) : undefined;
        const requested = ctx.query.get("returnTo");
        const returnTo =
          typeof requested === "string" && requested.startsWith("/") ? requested : successPath;

        writeCookie(
          ctx.cookie,
          cookieName,
          sealState({ state, nonce, verifier, returnTo, iat: Date.now() }),
          stateCookieOptions,
        );

        const redirectUri = `${ctx.url.origin}${redirectPath}`;
        const authorizeUrl = new URL(authorizeEndpoint);
        authorizeUrl.searchParams.set("response_type", "code");
        authorizeUrl.searchParams.set("client_id", clientId);
        authorizeUrl.searchParams.set("redirect_uri", redirectUri);
        authorizeUrl.searchParams.set("scope", scopes.join(" "));
        authorizeUrl.searchParams.set("state", state);
        authorizeUrl.searchParams.set("nonce", nonce);
        if (usePkce && verifier !== undefined) {
          authorizeUrl.searchParams.set("code_challenge", await sha256B64url(verifier));
          authorizeUrl.searchParams.set("code_challenge_method", "S256");
        }
        return new Response(null, { status: 302, headers: { location: authorizeUrl.toString() } });
      });

      // ── IdP callback ───────────────────────────────────────────────
      router.get(redirectPath, async (ctx) => {
        const state = readCallbackState(ctx);
        if (!state.ok) return oidcFailure(ctx, state.detail, state.status, state.code);

        const tokens = await exchangeCodeForTokens(ctx, state.value);
        if (!tokens.ok) return oidcFailure(ctx, tokens.detail, tokens.status, tokens.code);

        const claims = await readVerifiedClaims(state.value, tokens.value);
        if (!claims.ok) return oidcFailure(ctx, claims.detail, claims.status, claims.code);

        // Identity established: attach + observe + clear the state cookie.
        setUserFromClaims(ctx, claims.value, mapClaims);
        if (onSuccess !== undefined) await onSuccess(ctx, claims.value);
        ctx.cookie[cookieName]?.remove(stateCookieOptions);
        return new Response(null, { status: 302, headers: { location: state.value.returnTo } });
      });
    },
  };
};

/** A callback step that either produced `value` or a structured rejection. */
type CallbackStep<T> =
  | { ok: true; value: T }
  | { ok: false; detail: string; status: number; code: string };

/** The uniform failure envelope — every callback rejection answers with the
 * same shape (never a silent redirect), and every rejection lands on the
 * audit spine. */
const oidcFailure = (ctx: IgnexContext, detail: string, status: number, code: string): Response => {
  emitSecurityEvent("auth_failure", ctx, detail);
  return Response.json({ error: "OIDC sign-in failed", code }, { status });
};

/** Attach the mapped identity to the request context (mirrors auth-module's setUser). */
const setUserFromClaims = (
  ctx: IgnexContext,
  claims: IdTokenClaims,
  map: (claims: Record<string, unknown>) => unknown,
): void => {
  setUser(ctx, map(claims));
};
