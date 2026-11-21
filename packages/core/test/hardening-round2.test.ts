/**
 * Hardening round two — pinning tests (2026-11-21 pass).
 *
 * Covers the injection/hygiene class the first round left open:
 *   - SSE frames: field injection via CR/LF in `event`/`id`, bare-CR data
 *     lines, malformed `retry` values;
 *   - CSRF `bindSession`: a token minted while anonymous must NOT brick every
 *     state-changing request after login (fail closed + re-mint repair);
 *   - `ctx.set.redirect` goes through the same open-redirect guard as
 *     `ctx.redirect()`;
 *   - `ctx.json(..., { headers })` sanitizes control chars instead of 500ing;
 *   - cookie `domain`/`path` attributes reject attribute-smuggling separators;
 *   - `nativePreflight` refuses the wildcard+credentials CORS combination the
 *     JS `cors()` plugin already refuses;
 *   - chunked uploads are bounded at the ROUTE's maxBytes, not the lazy
 *     body's 2 MiB form default.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sseEncode } from "@ignex/native";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MetricsRegistry } from "../src/debug/metrics";
import { createContext } from "../src/http/context";
import { readRequestCookie, serializeCookie } from "../src/http/cookies";
import { applyInitHeaders } from "../src/http/finalize";
import { applySet } from "../src/http/headers";
import { saveUpload } from "../src/http/uploads";
import { createApp } from "../src/index.js";
import { debugbar } from "../src/plugins/debugbar";
import { nativePreflight } from "../src/plugins/native";
import { createCsrfGuard } from "../src/security/csrf";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Bun.file / Bun.write stand-ins for the node test environment. */
const stubBun = (): string => {
  const { writeFileSync } = require("node:fs") as typeof import("node:fs");
  vi.stubGlobal("Bun", {
    file: (p: string) => new File([require("node:fs").readFileSync(p)], p),
    write: async (path: string, data: Blob) => {
      writeFileSync(path, Buffer.from(await data.arrayBuffer()));
      return 0;
    },
  });
  return mkdtempSync(join(tmpdir(), "ignex-round2-"));
};

const LONG_SECRET = "csrf-rotation-secret-32-bytes-long";

describe("SSE frame sanitization", () => {
  it("strips CR/LF from event and id (no field injection)", () => {
    const out = sseEncode("x\ndata: fake", "hi", "5\nevent: error");
    // CR/LF stripped INSIDE the field values — the frame is exactly three
    // lines: id (mangled value, no injected `event:` field), event, data.
    expect(out).toBe("id: 5event: error\nevent: xdata: fake\ndata: hi\n\n");
  });

  it("splits data on bare CR as well as LF (WHATWG grammar)", () => {
    const out = sseEncode(null, "a\rb\nc");
    expect(out).toBe("data: a\ndata: b\ndata: c\n\n");
  });

  it("drops malformed retry values instead of emitting them", () => {
    expect(sseEncode(null, "x", null, Number.NaN)).not.toContain("retry:");
    expect(sseEncode(null, "x", null, -5)).not.toContain("retry:");
    expect(sseEncode(null, "x", null, 3000)).toContain("retry: 3000\n");
  });
});

describe("csrf bindSession re-mint repair", () => {
  const ctx = (req: Request) => createContext(req, {});
  const post = () => new Request("http://localhost:3000/x", { method: "POST" });

  it("clears a stale unbound token on 403 so the next safe request re-mints", async () => {
    const guard = createCsrfGuard({ secret: LONG_SECRET, bindSession: "sid" });

    // 1. Anonymous visit mints an UNBOUND token (raw-secret key).
    const anon = ctx(new Request("http://localhost:3000/"));
    await guard(anon);
    const unbound = anon.cookie["csrf-token"]?.value ?? "";
    expect(unbound).not.toBe("");

    // 2. The visitor logs in; the session cookie now exists. The unbound
    //    token can never verify against session-derived keys: 403…
    const loginPost = ctx(post());
    loginPost.cookie["sid"]?.update({ value: "sess-1" });
    loginPost.cookie["csrf-token"]?.update({ value: unbound });
    const rejected = await guard(loginPost);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.response.status).toBe(403);

    //    …and the stale cookie is CLEARED (previously it lingered forever).
    expect(loginPost.cookie["csrf-token"]?.value).toBe("");

    // 3. The next safe request mints a session-BOUND token…
    const reGet = ctx(new Request("http://localhost:3000/"));
    reGet.cookie["sid"]?.update({ value: "sess-1" });
    await guard(reGet);
    const bound = reGet.cookie["csrf-token"]?.value ?? "";
    expect(bound).not.toBe("");
    expect(bound).not.toBe(unbound);

    //    …which now verifies on a state-changing request. No more brick.
    const okPost = ctx(post());
    okPost.cookie["sid"]?.update({ value: "sess-1" });
    okPost.cookie["csrf-token"]?.update({ value: bound });
    okPost.req.headers.set("x-csrf-token", bound);
    const accepted = await guard(okPost);
    expect(accepted.ok).toBe(true);
  });
});

describe("ctx.set.redirect open-redirect guard", () => {
  it("emits relative targets (the common case) unchanged", () => {
    const res = applySet(new Response("x"), {
      headers: {},
      redirect: "/login?next=/home",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login?next=/home");
  });

  it("rejects javascript: and protocol-relative targets (400 path)", () => {
    expect(() =>
      applySet(new Response("x"), { headers: {}, redirect: "javascript:alert(1)" }),
    ).toThrow();
    expect(() =>
      applySet(new Response("x"), { headers: {}, redirect: "//evil.example" }),
    ).toThrow();
  });
});

describe("applyInitHeaders control-char sanitize", () => {
  it("strips CR/LF from object init values instead of throwing", () => {
    const h = new Headers();
    applyInitHeaders(h, { "x-echo": "a\rb\nc" });
    expect(h.get("x-echo")).toBe("abc");
  });

  it("sanitizes the entries-array shape too", () => {
    const h2 = new Headers();
    applyInitHeaders(h2, [["x-two", "v\n2"]]);
    expect(h2.get("x-two")).toBe("v2");
  });
});

describe("cookie attribute validation", () => {
  it("rejects ; and control chars in domain/path (attribute smuggling)", () => {
    expect(() =>
      serializeCookie({ x: { value: "v", domain: "a.com; Path=/admin; Secure" } }),
    ).toThrow(/domain/);
    expect(() => serializeCookie({ x: { value: "v", path: "/a; HttpOnly" } })).toThrow(/path/);
    expect(() =>
      serializeCookie({ x: { value: "v", domain: "safe.example", path: "/app" } }),
    ).not.toThrow();
  });
});

describe("nativePreflight CORS misconfiguration guard", () => {
  it("refuses wildcard origin + credentials (same as the cors() plugin)", () => {
    expect(() => nativePreflight({ cors: { allowOrigin: ["*"], allowCredentials: true } })).toThrow(
      /allowCredentials/,
    );
    expect(() => nativePreflight({ cors: { allowOrigin: ["*"] } })).not.toThrow();
    expect(() =>
      nativePreflight({ cors: { allowOrigin: ["https://app.example"], allowCredentials: true } }),
    ).not.toThrow();
  });
});

describe("chunked upload bounds follow the route's maxBytes", () => {
  const boundary = "----ignexround2";
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

  it("accepts a >2MiB chunked upload when maxBytes allows it", async () => {
    const dir = stubBun();
    try {
      // 2.5 MiB payload — larger than the lazy body's global maxFormBytes
      // default, smaller than the route cap.
      const filler = new Uint8Array(2.5 * 1024 * 1024);
      const payload = new Uint8Array(png.length + filler.length);
      payload.set(png, 0);
      payload.set(filler, png.length);

      const bodyText =
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.png"\r\n` +
        `Content-Type: image/png\r\n\r\n`;
      const tail = `\r\n--${boundary}--\r\n`;
      const head = new TextEncoder().encode(bodyText);
      const tailEnc = new TextEncoder().encode(tail);

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(head);
          controller.enqueue(payload);
          controller.enqueue(tailEnc);
          controller.close();
        },
      });
      const req = new Request("https://upload.test", {
        method: "POST",
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
        body: stream,
        duplex: "half",
      } as RequestInit);

      const result = await saveUpload(
        {
          // The lazy body would reject this — the new path must NOT call it.
          body: {
            formData: async () => {
              throw new Error("lazy body must not be used for chunked uploads");
            },
          } as never,
          req,
        },
        { dir, maxBytes: 4 * 1024 * 1024, allowed: { "image/png": "png" } },
      );
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.file.size).toBe(payload.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still 413s a chunked body over the route cap", async () => {
    const payload = new Uint8Array(600 * 1024);
    const bodyText =
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.png"\r\n` +
      `Content-Type: image/png\r\n\r\n`;
    const head = new TextEncoder().encode(bodyText);
    const tail = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(head);
        controller.enqueue(payload);
        controller.enqueue(tail);
        controller.close();
      },
    });
    const req = new Request("https://upload.test", {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const result = await saveUpload(
      { body: { formData: async () => new FormData() } as never, req },
      {
        dir: mkdtempSync(join(tmpdir(), "ignex-round2-")),
        maxBytes: 128 * 1024,
        allowed: { "image/png": "png" },
      },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(413);
  });
});

describe("debugbar token gate (secure default)", () => {
  const build = (token?: string): ReturnType<typeof createApp> =>
    createApp({
      plugins: [
        debugbar({
          enabled: true,
          path: "/__db3",
          persist: false,
          ...(token === undefined ? {} : { token }),
        }),
      ],
      handler: () => new Response("ok"),
    });
  const api = "/__db3/api/logs";

  it("an UNSET token arms the gate — endpoints 403 without it", async () => {
    const app = build();
    const res = await app.handler(new Request(`http://localhost:3000${api}`));
    expect(res.status).toBe(403);
  });

  it("an explicit token authorizes via header and the ?token= cookie handshake", async () => {
    const app = build("sekrit-token-123");
    const denied = await app.handler(new Request(`http://localhost:3000${api}`));
    expect(denied.status).toBe(403);

    const viaHeader = await app.handler(
      new Request(`http://localhost:3000${api}`, {
        headers: { "x-debugbar-token": "sekrit-token-123" },
      }),
    );
    expect(viaHeader.status).toBe(200);

    const page = await app.handler(
      new Request("http://localhost:3000/__db3/?token=sekrit-token-123"),
    );
    const setCookie = page.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("__debugbar_token=sekrit-token-123");
    expect(setCookie).toContain("HttpOnly");

    const cookie =
      setCookie
        .split(";")
        .map((p) => p.trim())
        .find((p) => p.startsWith("__debugbar_token="))
        ?.split("=")
        .slice(1)
        .join("=") ?? "";
    const viaCookie = await app.handler(
      new Request(`http://localhost:3000${api}`, {
        headers: { cookie: `__debugbar_token=${cookie}` },
      }),
    );
    expect(viaCookie.status).toBe(200);
  });

  it('token: "" restores the historic open gate (loopback setups)', async () => {
    const app = build("");
    const res = await app.handler(new Request(`http://localhost:3000${api}`));
    expect(res.status).toBe(200);
  });
});

describe("metrics route-table cardinality (recency eviction)", () => {
  it("evicts the least-recently-seen series instead of refusing new routes", () => {
    const reg = new MetricsRegistry({ maxRoutes: 3 });
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      const hit = (key: string): void =>
        reg.observeRequest({ method: "GET", routeKey: key, status: 200, durationMs: 1 });
      hit("GET /a"); // ts 1000
      now.mockReturnValue(2000);
      hit("GET /b"); // ts 2000
      now.mockReturnValue(3000);
      hit("GET /c"); // ts 3000 — table full
      now.mockReturnValue(4000);
      hit("GET /a"); // refresh /a → most recent
      now.mockReturnValue(5000);
      hit("GET /d"); // overflow → /b (oldest) evicted, NOT refusal
      const keys = reg
        .routeRows()
        .map((r) => r.key)
        .sort();
      expect(keys).toEqual(["GET /a", "GET /c", "GET /d"]);
    } finally {
      now.mockRestore();
    }
  });
});

describe("readRequestCookie cookie-count parity", () => {
  it("keeps the 100-pair DoS guard with the index scan", () => {
    const parts: string[] = [];
    for (let i = 0; i < 150; i++) parts.push(`c${i}=v${i}`);
    parts.push("sid=last");
    const header = parts.join("; ");
    expect(readRequestCookie(header, "sid")).toBeUndefined(); // past the 100 cap
    const okHeader = ["c0=a", "sid=first", "c1=b"].join("; ");
    expect(readRequestCookie(okHeader, "sid")).toBe("first");
  });
});
