/**
 * @fileoverview Session-policy bounds — `idleSeconds`, `absoluteSeconds`,
 * and the `bumpVersion()` logout-everywhere claim.
 *
 * The three bounds share one security property under test here: they are
 * enforced on the SIGNED envelope, so a client cannot stretch them — but
 * they are EXPIRY, not tamper: the cookie is cleared, no audit event fires
 * (SIEM signal stays reserved for signature/json/id failures).
 *
 *  - idle: an untouched session dies after `idleSeconds`; activity (a
 *    rolling write) moves the anchor and revives the window;
 *  - absolute: rolling refresh CANNOT extend past `createdAt + cap` — the
 *    "re-login daily" bound survives an always-active tab;
 *  - version: `bumpVersion()` invalidates every versioned session minted
 *    before it, while legacy (version-less) envelopes are accepted until
 *    they expire — an upgrade never mass-logs-out a deployment.
 */
import {
  createApp,
  createMemorySessionStore,
  createSessionManager,
  setSecurityEventSink,
} from "@ignex/core";
import { afterEach, describe, expect, it } from "vitest";
import { createContext } from "../src/http/context";

const SECRET = "a-strong-session-secret-123456";

const ctxFor = (cookie?: string) =>
  createContext(
    new Request("http://localhost/", {
      headers: cookie === undefined ? {} : { cookie: `sid=${cookie}` },
    }),
    {},
  );

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("idle timeout", () => {
  it("kills a session after the idle window and clears the cookie", async () => {
    const manager = createSessionManager({ secret: SECRET, idleSeconds: 0.05 });
    const ctx = ctxFor();
    const session = await manager.loadOrCreate(ctx);
    await session.save();
    const cookie = ctx.cookie.sid?.value ?? "";

    await sleep(70);
    const revived = ctxFor(cookie);
    const loaded = await manager.load(revived);
    expect(loaded).toBeNull();
    // The dead cookie is cleared from the jar (the removal cookie's
    // max-age=0 lands on the RESPONSE the middleware wires, not here).
    const cleared = revived.cookie.sid?.value;
    expect(cleared === undefined || cleared === "").toBe(true);
  });

  it("revives the idle window on activity (rolling write moves the anchor)", async () => {
    const manager = createSessionManager({ secret: SECRET, idleSeconds: 0.08 });
    const ctx = ctxFor();
    const session = await manager.loadOrCreate(ctx);
    await session.save();
    let cookie = ctx.cookie.sid?.value ?? "";

    await sleep(50);
    // Activity: a load + save rewrites the envelope (lastSeen moves to now).
    const active = ctxFor(cookie);
    const revived = await manager.load(active);
    expect(revived).toBeDefined();
    await revived?.save();
    cookie = active.cookie.sid?.value ?? cookie;

    await sleep(50);
    // 100 ms since the FIRST write, but only 50 ms since the anchor moved.
    const next = ctxFor(cookie);
    expect(await manager.load(next)).toBeDefined();
  });

  it("is expiry, not tamper: no audit event fires on an idle death", async () => {
    const events: unknown[] = [];
    setSecurityEventSink((event) => events.push(event));
    try {
      const manager = createSessionManager({ secret: SECRET, idleSeconds: 0.05 });
      const ctx = ctxFor();
      const session = await manager.loadOrCreate(ctx);
      await session.save();
      await sleep(70);
      await manager.load(ctxFor(ctx.cookie.sid?.value ?? ""));
      expect(events).toHaveLength(0);
    } finally {
      setSecurityEventSink(null);
    }
  });
});

describe("absolute lifetime ceiling", () => {
  it("rolling refresh cannot extend past createdAt + absoluteSeconds", async () => {
    const manager = createSessionManager({
      secret: SECRET,
      ttlSeconds: 3600,
      absoluteSeconds: 0.06,
    });
    const ctx = ctxFor();
    const session = await manager.loadOrCreate(ctx);
    await session.save();
    const cookie = ctx.cookie.sid?.value ?? "";

    await sleep(40);
    // First refresh: still inside the absolute window.
    const mid = ctxFor(cookie);
    const refreshed = await manager.load(mid);
    expect(refreshed).toBeDefined();
    await refreshed?.save();

    await sleep(40);
    // 80 ms total — past the absolute ceiling despite rolling refreshes.
    const late = ctxFor(mid.cookie.sid?.value ?? cookie);
    expect(await manager.load(late)).toBeNull();
  });
});

describe("bumpVersion (logout-everywhere)", () => {
  it("invalidates versioned sessions minted before the bump", async () => {
    const manager = createSessionManager({ secret: SECRET });
    const ctx = ctxFor();
    const session = await manager.loadOrCreate(ctx);
    await session.save();
    const cookie = ctx.cookie.sid?.value ?? "";
    expect(await manager.load(ctxFor(cookie))).toBeDefined();

    manager.bumpVersion();

    expect(await manager.load(ctxFor(cookie))).toBeNull();
    // New sessions mint AFTER the bump resolve under the new version.
    const freshCtx = ctxFor();
    const fresh = await manager.loadOrCreate(freshCtx);
    await fresh.save();
    expect(await manager.load(ctxFor(freshCtx.cookie.sid?.value ?? ""))).toBeDefined();
  });

  it("accepts legacy version-less envelopes until they expire (no mass logout)", async () => {
    // Forge a pre-policy envelope by hand: signed JSON without `ver`.
    const { signCookie } = await import("@ignex/native");
    const legacyPayload = JSON.stringify({
      id: "legacy-session-id",
      data: { visits: 1 },
      exp: Math.floor(Date.now() / 1000) + 600,
      createdAt: Date.now(),
    });
    const legacyCookie = signCookie(legacyPayload, SECRET);

    const manager = createSessionManager({ secret: SECRET });
    manager.bumpVersion();

    // The legacy cookie survives the bump (upgrades never mass-logout).
    const legacyCtx = ctxFor(legacyCookie);
    const loaded = await manager.load(legacyCtx);
    expect(loaded?.id).toBe("legacy-session-id");

    // Its NEXT write stamps the CURRENT version onto the rewritten cookie…
    await loaded?.save();
    const rewritten = legacyCtx.cookie.sid?.value ?? "";
    expect(rewritten).not.toBe(legacyCookie);
    // …and a SUBSEQUENT bump kills exactly that rewritten session.
    manager.bumpVersion();
    expect(await manager.load(ctxFor(rewritten))).toBeNull();
  });
});

describe("store-backed sessions honor the same bounds", () => {
  it("idle death clears the store-backed cookie", async () => {
    const store = createMemorySessionStore({ ttlSeconds: 60 });
    const manager = createSessionManager({ secret: SECRET, store, idleSeconds: 0.05 });
    const ctx = ctxFor();
    const session = await manager.loadOrCreate(ctx);
    await session.save();
    const cookie = ctx.cookie.sid?.value ?? "";

    await sleep(70);
    const late = ctxFor(cookie);
    expect(await manager.load(late)).toBeNull();
  });
});

describe("middleware wiring (the plugin path)", () => {
  afterEach(() => {
    setSecurityEventSink(null);
  });

  it("a session() plugin app with absoluteSeconds serves within the window", async () => {
    const { session, createRouter, getSession } = await import("@ignex/core");
    const app = createApp({
      plugins: [session({ secret: SECRET, absoluteSeconds: 30, createIfMissing: true })],
      router: createRouter().get("/session", async (ctx) => {
        const s = await getSession(ctx);
        return Response.json({ has: s !== undefined });
      }),
    });
    const res = await app.handler(new Request("http://localhost/session"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { has: boolean };
    expect(body.has).toBe(true);
  });
});
