/**
 * @fileoverview Session management — signed-cookie (stateless) and store-backed sessions.
 *
 * `createSessionManager` returns a reusable manager; `manager.middleware()`
 * turns it into a request hook that exposes the current session through
 * {@link getSession}. Session mutations are write-through: `session.save()`
 * signs + writes the cookie (and the backing store when configured) via the
 * context's cookie jar, so responses automatically carry the right
 * `Set-Cookie` header.
 *
 * The backing stores live in `./session-store`: `SessionStore` is the pluggable
 * driver contract, implemented on the generic `data/store` layer (`memory` /
 * `sqlite` / file / custom drivers via {@link createSessionStoreFromStore}).
 */
import { randomToken } from "@ignex/native";
import type { IgnexContext } from "../http/context";
import { readRequestCookie, writeCookie } from "../http/cookies";
import { continueHook, type HookFn, type HookResult } from "../lifecycle/hooks";
import { emitSecurityEvent } from "./audit";
import { gateSecrets, isStrictSecretMode, normalizeSecrets, type SecretInput } from "./keyring";
import { clampedRollingExpiry, createEnvelopeCodec, policyDeathReason } from "./session-policy";
import type { SessionData, SessionStore, SessionStoreOptions } from "./session-store";
import {
  createMemorySessionStore,
  createSessionStoreFromStore,
  createSqliteSessionStore,
} from "./session-store";

export type { SessionData, SessionStore, SessionStoreOptions };
export { createMemorySessionStore, createSessionStoreFromStore, createSqliteSessionStore };

/** A live session attached to a request by the session middleware. */
export interface Session {
  /**
   * The current session id. Mutated in place by {@link Session.rotate} —
   * handlers holding the object observe the new id after rotation.
   */
  id: string;
  readonly createdAt: number;
  /** Epoch milliseconds at which the session expires. */
  expiresAt: number;
  data: SessionData;
  readonly isNew: boolean;
  /** Persist the session (writes cookie + store). */
  save(): Promise<void>;
  /**
   * Rotate the session id while preserving data and expiry — THE fixation
   * defense: call it after every privilege change (login, role grant,
   * password change). Deletes the old store row (when store-backed) and
   * rewrites the cookie under the new id; the old cookie value is dead
   * immediately.
   */
  rotate(): Promise<void>;
  /** Delete the session (store entry + cookie). */
  destroy(): Promise<void>;
  /** Extend the session lifetime (rolling expiry). */
  touch(): void;
}

/** Options for {@link createSessionManager}. */
export interface SessionManagerOptions {
  /**
   * HMAC secret — or a rotation ring (current first, previous after): seals
   * with the current, opens seals from every ring entry, so rotating a
   * session secret does not invalidate live sessions.
   */
  secret: SecretInput;
  /** Backing store. When omitted, sessions are fully stateless signed cookies. */
  store?: SessionStore;
  cookieName?: string;
  ttlSeconds?: number;
  /** Refresh the expiry on every request. */
  rolling?: boolean;
  cookieOptions?: Partial<Record<string, unknown>>;
  /**
   * Maximum INACTIVITY (seconds). A session whose last write is older than
   * this is dead even if its absolute TTL has not run out — the "someone
   * walked away from a shared terminal" bound. Absence of the bound is
   * legal (rolling-only sessions keep the historic behavior); the anchor is
   * the signed envelope's write time, so clients cannot stretch it.
   */
  idleSeconds?: number;
  /**
   * Hard lifetime ceiling (seconds) measured from session CREATION. Unlike
   * `ttlSeconds`, rolling refresh CANNOT extend past it — the
   * "re-login at least daily" policy bound.
   */
  absoluteSeconds?: number;
  /**
   * Initial session-version claim (default 1). `bumpVersion()` increments
   * the process-local counter; envelopes stamped with a LOWER version stop
   * resolving (logout-everywhere). Envelopes minted before this option
   * existed carry no version and are accepted until they expire — an
   * upgrade must not mass-logout every deployment.
   */
  version?: number;
  /**
   * @deprecated Legacy fused cookies are still decoded. New envelopes use the
   * signed JSON path so `createdAt` survives rotation and rolling expiry.
   */
  nativeFusion?: boolean;
}

/** A reusable session manager from {@link createSessionManager}. */
export interface SessionManager {
  /** Load the session for the current request (or `null`). */
  load(ctx: IgnexContext): Promise<Session | null>;
  /** Load the session, creating one when missing. */
  loadOrCreate(ctx: IgnexContext): Promise<Session>;
  /** Build the request hook that attaches the session to the context. */
  middleware(options?: { createIfMissing?: boolean | "lazy" }): HookFn;
  /**
   * Invalidate every versioned session minted before this call
   * (logout-everywhere: compromise response, force-reauth, …). Returns the
   * new process-local version. Legacy envelopes without a version claim are
   * unaffected until they expire naturally.
   */
  bumpVersion(): number;
  /** Close the backing store (releases sweep timers). Called on app shutdown. */
  close?(): void;
}

const SESSION_KEY = Symbol.for("ignex.session");

/**
 * Read the session attached by the session middleware.
 *
 * When the middleware runs with `createIfMissing: "lazy"`, the session is
 * created here — on first read by a handler — instead of eagerly on every
 * request. Requests that never read the session (health checks, static
 * routes, non-session API calls) therefore do zero session work: no id
 * generation, no cookie signing, no `Set-Cookie` on the response.
 */
export const getSession = async (ctx: IgnexContext): Promise<Session | undefined> => {
  const existing = ctx.getState<Session>(SESSION_KEY);
  if (existing) return existing;

  // Legacy location first (a marker written by older middleware versions or
  // app code), then the WeakMap slot the middleware now uses.
  const legacy = ctx.getState<() => Promise<Session>>(SESSION_CREATE);
  if (legacy) {
    const session = await legacy();
    ctx.setState(SESSION_KEY, session);
    ctx.state.delete(SESSION_CREATE);
    return session;
  }

  const create = lazyCreateMarkers.get(ctx);
  if (create) {
    const session = await create();
    ctx.setState(SESSION_KEY, session);
    lazyCreateMarkers.delete(ctx);
    return session;
  }

  return undefined;
};
// The signed envelope shape + decode-error taxonomy live in
// `session-policy.ts` (shared with the codec below).
export type { Envelope } from "./session-policy";

type Envelope = import("./session-policy").Envelope;

/**
 * Lazy-creation marker left by the middleware when `createIfMissing: "lazy"`:
 * holds a factory that creates (and persists) the session on first read via
 * {@link getSession}, so requests that never use a session do no session work.
 */
const SESSION_CREATE = Symbol.for("ignex.session.create");

/**
 * Per-request lazy-creation factories, keyed by the request context.
 *
 * Storing the marker here (instead of `ctx.setState`) keeps `createIfMissing:
 * "lazy"` truly allocation-free for requests that never touch their session:
 * a WeakMap set does not force the context's lazy `state` Map to materialize.
 * Contexts are per-request objects, so entries are collected with the request.
 */
const lazyCreateMarkers = new WeakMap<object, () => Session | Promise<Session>>();

/**
 * Create a reusable session manager.
 *
 * Without a `store`, sessions are fully stateless signed cookies. With a
 * store, the data lives in the store and the cookie carries only the id + exp.
 *
 * @param options - Secret plus optional store/cookie/ttl tuning.
 * @throws TypeError when `options.secret` is empty, or shorter than 16
 *   characters / a known dev default outside explicit local development
 *   (`NODE_ENV=development|test`) — unless `IGNEX_ALLOW_WEAK_SECRET=1`.
 */
export const createSessionManager = (options: SessionManagerOptions): SessionManager => {
  // Rotation ring: entry 0 seals new envelopes; every entry opens old ones.
  const secrets = normalizeSecrets(options.secret);
  // Strength hardening: a weak or well-known dev default secret must never
  // ship. Strict everywhere except explicit local dev/test so a staging or
  // preview deploy without NODE_ENV wiring cannot boot with forgeable session
  // cookies. Local iteration stays frictionless; the escape hatch exists for
  // deliberate experiments and warns loudly when used. Every ring entry is
  // gated — a previous (verify-only) key is still a forgeable session.
  gateSecrets(secrets, "createSessionManager");
  const store = options.store;
  const cookieName = options.cookieName ?? "sid";
  const ttlSeconds = options.ttlSeconds ?? 3600;
  const rolling = options.rolling ?? true;
  const idleSeconds = options.idleSeconds;
  const absoluteSeconds = options.absoluteSeconds;
  // Process-local session version (see SessionManagerOptions.version).
  let currentVersion = options.version ?? 1;
  /** Live policy view — `currentVersion` reads lazily so `bumpVersion()` is
   * visible to every later request. */
  const policyConfig = {
    idleSeconds,
    absoluteSeconds,
    get currentVersion() {
      return currentVersion;
    },
  };
  const cookieOptions = options.cookieOptions ?? { httpOnly: true, sameSite: "lax", path: "/" };

  // NODE_ENV is fixed for the process, so the strict flag and the Secure
  // variant of the cookie options are hoisted to construction — a rolling
  // deployment no longer spreads the options object on every persist().
  const strictMode = isStrictSecretMode();
  const cookieOptionsSecure = { ...cookieOptions, secure: true };

  // Effective cookie options for a request: apply the `secure` default —
  // strict mode (production AND the unwired staging shape) always sets
  // Secure; explicit local dev auto-detects from the request URL so
  // HTTPS-local hosts get Secure cookies without configuration. An explicit
  // `cookieOptions.secure` always wins. (`writeCookie`/`remove` never mutate
  // the options they receive — they spread — so sharing the hoisted objects
  // across requests is safe.)
  const effectiveCookieOptions = (ctx: IgnexContext): Partial<Record<string, unknown>> => {
    if (cookieOptions.secure != null) return cookieOptions;
    const secure = strictMode || ctx.req.url.startsWith("https:");
    return secure ? cookieOptionsSecure : cookieOptions;
  };

  const now = (): number => Date.now();
  const expiresAtFor = (): number => now() + ttlSeconds * 1000;

  // Fused native seal/open is OPT-IN (see SessionManagerOptions.nativeFusion):
  // measured slower than the JS two-step for typical small envelopes, so the
  // default stays the JS path.
  const fusionEnabled = options.nativeFusion ?? false;

  const createId = (): string => randomToken(16);

  // The envelope codec (fused legacy path + two-step fallback) lives in
  // `session-policy.ts` — the wire format is that module's contract.
  const { decodeEnvelope, encodeEnvelope } = createEnvelopeCodec({
    secrets,
    ttlSeconds,
    fusionEnabled,
    now,
  });

  const makeSession = (
    ctx: IgnexContext,
    id: string,
    data: SessionData,
    createdAt: number,
    expiresAt: number,
    isNew: boolean,
  ): Session => {
    const session: Session = {
      id,
      createdAt,
      expiresAt,
      data,
      isNew,
      save: () => save(ctx, session),
      rotate: () => rotate(ctx, session),
      destroy: () => destroy(ctx, session),
      touch: () => {
        session.expiresAt = expiresAtFor();
        // Write-through so a bare touch() (handler calls it without a later
        // save()) still extends the session on the next request: a store gets
        // its row updated AND the cookie rewritten (the next request reads
        // expiry from the cookie). The rolling middleware's follow-up persist
        // makes this redundant there, but it is harmless (same data, single
        // Set-Cookie key).
        const p = persist(ctx, session);
        if (p instanceof Promise) {
          void p.catch((err) => console.error("[ignex] session touch persist failed:", err));
        }
      },
    };
    return session;
  };

  const save = async (ctx: IgnexContext, session: Session): Promise<void> => {
    await persist(ctx, session);
  };

  // Sync-capable persist: writes the cookie synchronously when there's no
  // backing store (the common stateless case) — zero Promise/microtask. With a
  // store, the cookie write is deferred until the store write resolves (same
  // ordering as the old `await store.set(...)` then `writeCookie`).
  const persist = (ctx: IgnexContext, session: Session): void | Promise<void> => {
    const envelope: Envelope = {
      id: session.id,
      exp: Math.floor(session.expiresAt / 1000),
      createdAt: session.createdAt,
      lastSeen: now(),
      ver: currentVersion,
    };
    if (store) {
      return store.set(session.id, session.data, { expiresAt: session.expiresAt }).then(() => {
        writeCookie(ctx.cookie, cookieName, encodeEnvelope(envelope), effectiveCookieOptions(ctx));
      });
    }
    envelope.data = session.data;
    writeCookie(ctx.cookie, cookieName, encodeEnvelope(envelope), effectiveCookieOptions(ctx));
  };

  const destroy = async (ctx: IgnexContext, session: Session | null): Promise<void> => {
    if (store && session) await store.delete(session.id);
    // Mirror the write attributes on deletion — the deletion cookie only
    // matches the browser's stored cookie when path/domain agree.
    ctx.cookie[cookieName]?.remove(effectiveCookieOptions(ctx) as Partial<Record<string, unknown>>);
  };

  // Session-id rotation (fixation defense): mint a fresh id, persist under it
  // FIRST (cookie + store row), then best-effort delete the old row so the
  // window where both ids resolve is as short as possible. Data and expiry are
  // preserved; the old cookie value is dead the moment the new one is written.
  const rotate = async (ctx: IgnexContext, session: Session): Promise<void> => {
    const oldId = session.id;
    session.id = createId();
    await persist(ctx, session);
    if (store && oldId !== session.id) {
      try {
        await store.delete(oldId);
      } catch (err) {
        console.error("[ignex] session rotate: old store row delete failed:", err);
      }
    }
  };

  // Sync-capable session resolution: without a store the cookie decode +
  // materialize is pure sync (no Promise). With a store, `store.get` is async.
  //
  // The session id is read straight from the raw Cookie header
  // (`readRequestCookie`) instead of going through `ctx.cookie[cookieName]`:
  // an indexed read on the lazy jar would materialize the jar proxy AND parse
  // the whole header on EVERY request — including requests that carry no
  // cookies at all (health checks, static assets). Reads that need the full
  // jar (handler reads other cookies / writes) still materialize lazily as
  // before; only this one-name lookup skips it.
  const resolveSession = (ctx: IgnexContext): Session | null | Promise<Session | null> => {
    const raw = readRequestCookie(ctx.req.headers.get("cookie"), cookieName);
    const envelope = decodeEnvelope(raw);
    if (envelope.ok === false) {
      // Expired is routine churn (SIEM noise); signature/json/id failures
      // are tamper signals worth an event.
      if (envelope.error !== "missing" && envelope.error !== "expired") {
        emitSecurityEvent("session_tampered", ctx, `cookie rejected: ${envelope.error}`);
      }
      // A tampered/expired/malformed session cookie is treated as missing AND
      // cleared from the client — otherwise a bad cookie lingers forever or
      // mints a fresh session on every request (session churn). "missing" is
      // the no-cookie case and has nothing to clear.
      if (envelope.error !== "missing") {
        ctx.cookie[cookieName]?.remove(
          effectiveCookieOptions(ctx) as Partial<Record<string, unknown>>,
        );
      }
      return null;
    }
    const { id, data: envelopeData, exp } = envelope.value;

    // Session-policy bounds (checked on the SIGNED envelope — the client
    // cannot stretch them). A policy death is an EXPIRY, not a tamper
    // signal — clear the cookie, stay silent.
    if (policyDeathReason(envelope.value, policyConfig, now()) !== null) {
      ctx.cookie[cookieName]?.remove(
        effectiveCookieOptions(ctx) as Partial<Record<string, unknown>>,
      );
      return null;
    }

    if (store) {
      return store.get(id).then((stored) => {
        if (!stored) {
          emitSecurityEvent("session_tampered", ctx, "store row missing for a valid cookie");
          // The envelope decoded but the store row is gone (restart, expiry
          // sweep, evicted entry). Clear the cookie like the tamper case —
          // otherwise every subsequent request re-decodes + store-lookups a
          // dead id forever.
          ctx.cookie[cookieName]?.remove(
            effectiveCookieOptions(ctx) as Partial<Record<string, unknown>>,
          );
          return null;
        }
        return makeSession(ctx, id, stored, envelope.value.createdAt, exp * 1000, false);
      });
    }

    return makeSession(ctx, id, envelopeData ?? {}, envelope.value.createdAt, exp * 1000, false);
  };

  const load = async (ctx: IgnexContext): Promise<Session | null> => resolveSession(ctx);

  // Sync-capable create: materialize + persist; sync when there's no store.
  const createNew = (ctx: IgnexContext): Session | Promise<Session> => {
    const session = makeSession(ctx, createId(), {}, now(), expiresAtFor(), true);
    const p = persist(ctx, session);
    return p instanceof Promise ? p.then(() => session) : session;
  };

  const loadOrCreate = async (ctx: IgnexContext): Promise<Session> => {
    const existing = resolveSession(ctx);
    if (existing instanceof Promise) {
      const s = await existing;
      if (s) return s;
      return createNew(ctx);
    }
    if (existing) return existing;
    return createNew(ctx);
  };

  const middleware = (opts: { createIfMissing?: boolean | "lazy" } = {}): HookFn => {
    const createIfMissing = opts.createIfMissing ?? false;

    // Attach an existing session; with `rolling` this may rewrite the cookie
    // (sync without a store). Returns a Promise only when a store write is
    // involved.
    const attachExisting = (
      ctx: IgnexContext,
      existing: Session,
    ): HookResult | Promise<HookResult> => {
      if (rolling && !existing.isNew) {
        // Extend the expiry and persist ONCE. (`touch()` would also persist —
        // a redundant second store + cookie write per rolling request.) The
        // absolute ceiling, when set, caps the extension: rolling refreshes
        // cannot outlive `createdAt + absoluteSeconds`.
        const extended = clampedRollingExpiry(
          expiresAtFor(),
          existing.createdAt,
          absoluteSeconds,
          now(),
        );
        if (extended === null) {
          ctx.cookie[cookieName]?.remove(
            effectiveCookieOptions(ctx) as Partial<Record<string, unknown>>,
          );
          return continueHook(ctx);
        }
        existing.expiresAt = extended;
        const p = persist(ctx, existing);
        if (p instanceof Promise) {
          return p.then(() => {
            ctx.setState(SESSION_KEY, existing);
            return continueHook(ctx);
          });
        }
      }
      ctx.setState(SESSION_KEY, existing);
      return continueHook(ctx);
    };

    // Attach nothing / create eagerly / defer via lazy marker.
    const attachMissing = (ctx: IgnexContext): HookResult | Promise<HookResult> => {
      if (createIfMissing === true) {
        const session = createNew(ctx);
        // A freshly created session is always `isNew`, so the rolling
        // touch/persist path does not apply here (it is handled for existing
        // sessions in `attachExisting`).
        const finish = (s: Session): HookResult | Promise<HookResult> => {
          ctx.setState(SESSION_KEY, s);
          return continueHook(ctx);
        };
        if (session instanceof Promise) return session.then(finish);
        return finish(session);
      }
      if (createIfMissing === "lazy") {
        // Defer creation until a handler reads the session via getSession().
        // Requests that never touch the session do zero session work (no id
        // generation, no cookie signing, no Set-Cookie on the response). The
        // marker lives in a WeakMap so this hook allocates nothing else —
        // notably it does NOT force ctx.state's lazy Map into existence.
        lazyCreateMarkers.set(ctx, () => loadOrCreate(ctx));
      }
      return continueHook(ctx);
    };

    // Sync-capable middleware: without a store, `rolling: false`, and no eager
    // creation, the whole request path is synchronous (cookie decode + lazy
    // marker) — zero Promise/microtask, so the compiled sync core fn never
    // delegates to its async resume. Genuinely async work (store I/O, rolling
    // save, eager creation) returns a Promise that runHooks awaits.
    return (ctx) => {
      const existing = resolveSession(ctx);
      if (existing instanceof Promise) {
        return existing.then((s) => (s ? attachExisting(ctx, s) : attachMissing(ctx)));
      }
      if (existing) return attachExisting(ctx, existing);
      return attachMissing(ctx);
    };
  };

  // Release the backing store's sweep timer on app shutdown so a long-lived
  // manager doesn't accumulate intervals.
  const close = (): void => {
    store?.close?.();
  };

  return {
    load,
    loadOrCreate,
    middleware,
    bumpVersion: (): number => {
      currentVersion += 1;
      return currentVersion;
    },
    close,
  };
};
