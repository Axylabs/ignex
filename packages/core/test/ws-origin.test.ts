/**
 * @fileoverview WebSocket cross-origin upgrade enforcement (`denyWSUpgrade`
 * + the {@link upgradeWS}/{@link createWSHandler} integration).
 *
 * The threat: a cross-site page makes the browser open an upgrade with the
 * victim's cookies attached (WebSocket hijacking) — an upgrade has no CSRF
 * token layer to fall back on, so the Origin check IS the boundary. Pins:
 *
 *  - a PRESENTED cross-site Origin → 403 before any handshake (default);
 *  - same-origin and allowlisted origins upgrade normally;
 *  - `origin: false` and `allowMissingOrigin` escapes behave as documented;
 *  - the resolved options ride on the `createWSHandler` product (what the
 *    generated server reads), and `upgradeWS` enforces them too.
 */
import { createApp, createRouter, createWSHandler, denyWSUpgrade, upgradeWS } from "@ignex/core";
import { describe, expect, it } from "vitest";

const req = (url: string, origin?: string): Request =>
  new Request(url, { headers: origin === undefined ? {} : { origin } });

describe("denyWSUpgrade", () => {
  it("rejects a cross-site Origin with a 403 (default policy)", () => {
    const deny = denyWSUpgrade(req("https://app.test/chat", "https://evil.example"), undefined);
    expect(deny).not.toBeNull();
    expect(deny?.status).toBe(403);
    expect(deny?.headers.get("content-type")).toContain("application/json");
  });

  it("allows same-origin and denies only on a scheme/host mismatch", () => {
    expect(denyWSUpgrade(req("https://app.test/chat", "https://app.test"), undefined)).toBeNull();
    // A different port is a DIFFERENT origin.
    expect(
      denyWSUpgrade(req("https://app.test/chat", "https://app.test:8443"), undefined),
    ).not.toBeNull();
    // A same-host-but-different-scheme upgrade is cross-origin too.
    expect(
      denyWSUpgrade(req("https://app.test/chat", "http://app.test"), undefined),
    ).not.toBeNull();
  });

  it("allows upgrades with no Origin header by default (Bun/native clients omit it)", () => {
    expect(denyWSUpgrade(req("https://app.test/chat"), undefined)).toBeNull();
  });

  it("supports strict mode: allowMissingOrigin: false denies header-less upgrades", () => {
    expect(
      denyWSUpgrade(req("https://app.test/chat"), undefined, { allowMissingOrigin: false }),
    ).not.toBeNull();
    // ...while a presented same-origin Origin still passes there.
    expect(
      denyWSUpgrade(req("https://app.test/chat", "https://app.test"), undefined, {
        allowMissingOrigin: false,
      }),
    ).toBeNull();
  });

  it("honors an explicit origin allowlist", () => {
    const options = { origin: ["https://partner.example"] as const };
    expect(
      denyWSUpgrade(req("https://app.test/chat", "https://partner.example"), undefined, options),
    ).toBeNull();
    expect(
      denyWSUpgrade(req("https://app.test/chat", "https://evil.example"), undefined, options),
    ).not.toBeNull();
    // A malformed allowlist entry is dropped at check time, not thrown.
    expect(
      denyWSUpgrade(req("https://app.test/chat", "https://app.test"), undefined, {
        origin: ["not a url"] as unknown as readonly string[],
      }),
    ).toBeNull(); // same-origin still matches its own origin
  });

  it("origin: false disables the layer entirely (even cross-site)", () => {
    expect(
      denyWSUpgrade(req("https://app.test/chat", "https://evil.example"), undefined, {
        origin: false,
      }),
    ).toBeNull();
  });

  it("reads resolved options attached by createWSHandler (the generated-server path)", () => {
    // The generated server passes the route's wsHandler back in; the handler
    // carries the options `createWSHandler` resolved.
    const bare = createWSHandler({ open() {} }, undefined, { origin: ["https://cdn.example"] });
    expect(denyWSUpgrade(req("https://app.test/chat", "https://cdn.example"), bare)).toBeNull();
    expect(
      denyWSUpgrade(req("https://app.test/chat", "https://evil.example"), bare),
    ).not.toBeNull();

    const open = createWSHandler({ open() {} }, undefined, { origin: false });
    expect(denyWSUpgrade(req("https://app.test/chat", "https://evil.example"), open)).toBeNull();
  });

  it("falls through to Referer when Origin is absent (like the CSRF layer)", () => {
    const r = new Request("https://app.test/chat", {
      headers: { referer: "https://evil.example/exploit" },
    });
    expect(denyWSUpgrade(r, undefined)).not.toBeNull();
  });
});

describe("upgradeWS origin enforcement", () => {
  /** Minimal fake Bun.serve fragment: records whether the upgrade ran. */
  const fakeContext = (
    origin?: string,
  ): { ctx: Parameters<typeof upgradeWS>[0]; upgraded: () => boolean } => {
    let upgraded = false;
    const server = {
      upgrade: () => {
        upgraded = true;
        return true;
      },
    };
    const request = req("https://app.test/chat", origin);
    const ctx = {
      req: request,
      server,
      url: new URL(request.url),
      headers: request.headers,
    } as unknown as Parameters<typeof upgradeWS>[0];
    return { ctx, upgraded: () => upgraded };
  };

  it("does not upgrade a cross-site request", () => {
    const { ctx, upgraded } = fakeContext("https://evil.example");
    expect(upgradeWS(ctx, { open() {} }, { origin: ["https://app.test"] })).toBe(false);
    expect(upgraded()).toBe(false);
  });

  it("upgrades a same-origin request", () => {
    const { ctx, upgraded } = fakeContext("https://app.test");
    expect(upgradeWS(ctx, { open() {} })).toBe(true);
    expect(upgraded()).toBe(true);
  });
});

describe("routed ws upgrades pass the guard (interpreted path)", () => {
  it("keeps same-origin sockets upgradeable through a normal route", async () => {
    const handler = createWSHandler({ open() {} });
    const app = createApp({
      router: createRouter().get("/chat", (ctx) => {
        // No real Bun.serve in the unit environment: upgradeWS returns false
        // (no upgrade path) — the assertion is that the guard did not halt
        // with the 403 shape first.
        const deny = denyWSUpgrade(ctx.req, handler);
        expect(deny).toBeNull();
        return new Response("route reached", { status: 200 });
      }),
    });
    const res = await app.handler(req("https://app.test/chat", "https://app.test"));
    expect(res.status).toBe(200);
  });
});
