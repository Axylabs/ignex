/**
 * @fileoverview Security-audit spine tests — `emitSecurityEvent` + the sink
 * lifecycle + every halt point's emission contract.
 *
 * The spine's guarantees under test:
 *  - **No sink = zero cost**: no sink installed → no throw, no allocation
 *    visible, halt points behave exactly as before;
 *  - **Sink throws are contained**: a throwing sink never escalates a
 *    security decision into a 500 — the decision's HTTP status survives;
 *  - **Records are redacted + structured**: detail passes the credential
 *    masker; requestId/method/path/ip/subject populate from the context;
 *  - **Every halt point emits**: auth 401, RBAC 403 (with subject), CSRF
 *    origin + token rejects, session tamper (cookie + store-miss), rate-limit
 *    429, cross-origin WS upgrade denial;
 *  - **setSecurityEventSink(null) restores silence** (plugin stop()).
 */

import type { SecurityEvent } from "@ignex/core";
import {
  basicAuth,
  can,
  createApp,
  createCsrfGuard,
  createMemorySessionStore,
  createRouter,
  createSessionManager,
  denyWSUpgrade,
  emitSecurityEvent,
  getSecurityEventSink,
  rateLimit,
  requireAuth,
  setSecurityEventSink,
  setUser,
} from "@ignex/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createContext } from "../src/http/context";

let events: SecurityEvent[] = [];

const capture = (): void => {
  events = [];
  setSecurityEventSink((event) => {
    events.push(event);
  });
};

const ctxFor = (
  url = "http://localhost:3000/x",
  init: RequestInit = {},
): ReturnType<typeof createContext> => createContext(new Request(url, init), {});

beforeEach(capture);
afterEach(() => setSecurityEventSink(null));

describe("spine lifecycle", () => {
  it("is silent with no sink installed (zero-cost contract)", () => {
    setSecurityEventSink(null);
    expect(getSecurityEventSink()).toBeNull();
    expect(() => emitSecurityEvent("auth_failure", ctxFor(), "detail nobody sees")).not.toThrow();
  });

  it("delivers a structured, redacted record", () => {
    const ctx = ctxFor("http://localhost:3000/admin/delete?x=1");
    // The requestId() plugin stamps ctx.requestId from the inbound header;
    // bare contexts generate one. Emulate the plugin's stamp here.
    ctx.requestId = "req-42";
    emitSecurityEvent("authz_denied", ctx, "password=hunter2 login failed", "user-7");

    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event?.kind).toBe("authz_denied");
    expect(event?.requestId).toBe("req-42");
    expect(event.method).toBe("GET");
    expect(event.path).toBe("/admin/delete");
    expect(event.subject).toBe("user-7");
    // The credential masker ran over the detail.
    expect(event.detail).not.toContain("hunter2");
    expect(typeof event.ts).toBe("number");
  });

  it("contains a throwing sink (decision status survives)", async () => {
    setSecurityEventSink(() => {
      throw new Error("sink exploded");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const app = createApp({
      router: createRouter().get("/secure", (ctx) => ctx.json({ secret: true }), undefined, {
        before: [requireAuth(() => null)],
      }),
    });
    const res = await app.handler(new Request("http://localhost/secure"));
    expect(res.status).toBe(401);
  });
});

describe("halt-point emissions", () => {
  it("auth guards emit auth_failure on 401", async () => {
    const app = createApp({
      router: createRouter().get("/secure", (ctx) => ctx.json({ ok: true }), undefined, {
        before: [requireAuth(() => null)],
      }),
    });
    const res = await app.handler(new Request("http://localhost/secure"));
    expect(res.status).toBe(401);
    expect(events.map((e) => e.kind)).toEqual(["auth_failure"]);
    expect(events[0]?.detail).toContain("no authenticated subject");
  });

  it("basicAuth emits auth_failure with the challenge context", async () => {
    const app = createApp({
      router: createRouter().get("/basic", () => new Response("ok"), undefined, {
        before: [basicAuth(() => null)],
      }),
    });
    const res = await app.handler(
      new Request("http://localhost/basic", {
        headers: { authorization: `Basic ${Buffer.from("u:p").toString("base64")}` },
      }),
    );
    expect(res.status).toBe(401);
    expect(events[0]?.kind).toBe("auth_failure");
  });

  it("RBAC denial emits authz_denied carrying the subject", async () => {
    const app = createApp({
      router: createRouter().get("/admin", (ctx) => ctx.json({ ok: true }), undefined, {
        before: [
          (ctx) => {
            setUser(ctx, { sub: "admin-9", roles: [], permissions: ["users:read"] });
            return { ok: true as const, ctx };
          },
          can("users:delete"),
        ],
      }),
    });
    const res = await app.handler(new Request("http://localhost/admin"));
    expect(res.status).toBe(403);
    const event = events[0];
    expect(event?.kind).toBe("authz_denied");
    expect(event?.subject).toBe("admin-9");
  });

  it("CSRF emits csrf_rejected for origin and token failures (distinct details)", async () => {
    const guard = createCsrfGuard({ secret: "a-long-enough-csrf-secret-32" });
    const app = createApp({
      router: createRouter().post("/form", () => new Response("ok"), undefined, {
        before: [guard],
      }),
    });

    const crossOrigin = await app.handler(
      new Request("http://localhost/form", {
        method: "POST",
        headers: { origin: "https://evil.example" },
      }),
    );
    expect(crossOrigin.status).toBe(403);
    expect(events[0]?.kind).toBe("csrf_rejected");
    expect(events[0]?.detail).toContain("origin");

    const tokenless = await app.handler(new Request("http://localhost/form", { method: "POST" }));
    expect(tokenless.status).toBe(403);
    expect(events.at(-1)?.detail).toContain("token");
  });

  it("session tamper emits session_tampered; a normal request does not", async () => {
    const manager = createSessionManager({ secret: "a-strong-session-secret-123456" });
    const ctx = ctxFor();
    const session = await manager.loadOrCreate(ctx);
    await session.save();
    const cookie = ctx.cookie.sid?.value ?? "";

    const tamperedCtx = ctxFor("http://localhost/", {
      headers: { cookie: `sid=${cookie.slice(0, -2)}xx` },
    });
    await manager.load(tamperedCtx);
    expect(events.map((e) => e.kind)).toEqual(["session_tampered"]);
    expect(events[0]?.detail).toContain("invalid-signature");

    const freshCtx = ctxFor("http://localhost/", { headers: { cookie: `sid=${cookie}` } });
    await manager.load(freshCtx);
    expect(events).toHaveLength(1); // no new emission on the valid path
  });

  it("store-row-missing for a valid cookie emits session_tampered", async () => {
    const store = createMemorySessionStore({ ttlSeconds: 60 });
    const manager = createSessionManager({
      secret: "a-strong-session-secret-123456",
      store,
    });
    const ctx = ctxFor();
    const session = await manager.loadOrCreate(ctx);
    await session.save();
    const cookie = ctx.cookie.sid?.value ?? "";
    await store.delete(session.id);

    const next = ctxFor("http://localhost/", { headers: { cookie: `sid=${cookie}` } });
    await manager.load(next);
    expect(events[0]?.kind).toBe("session_tampered");
    expect(events[0]?.detail).toContain("store row missing");
  });

  it("rate-limit trips emit rate_limited with headers intact", async () => {
    const app = createApp({
      plugins: [rateLimit({ maxRequests: 1, windowMs: 60_000 })],
      router: createRouter().get("/x", (ctx) => ctx.json({ ok: true })),
    });
    expect((await app.handler(new Request("http://localhost/x"))).status).toBe(200);
    const limited = await app.handler(new Request("http://localhost/x"));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("x-ratelimit-remaining")).toBe("0");
    const event = events[0];
    expect(event?.kind).toBe("rate_limited");
    expect(event?.detail).toContain("budget exhausted");
  });

  it("cross-origin WS upgrade denial emits ws_upgrade_denied", () => {
    const deny = denyWSUpgrade(
      new Request("https://app.test/chat", { headers: { origin: "https://evil.example" } }),
      undefined,
    );
    expect(deny?.status).toBe(403);
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe("ws_upgrade_denied");
    expect(events[0]?.path).toBe("/chat");
  });
});
