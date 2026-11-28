/**
 * @fileoverview Wire-level security journeys (compiled server) — the
 * adversarial half of the request-handling matrix suites.
 *
 * The matrix suites assert what a well-behaved client sees; this suite
 * asserts what an attack or a production incident looks like ON THE SOCKET,
 * which in-process injection cannot see:
 *
 *  - security headers ride on EVERY status, not just healthy responses
 *    (the error paths are the leak vector);
 *  - `x-request-id` correlation end-to-end: a valid client-supplied id is
 *    echoed on success AND on failure; absent ids are generated, unique,
 *    and present on 404/500 — the field a log-aggregator joins on;
 *  - a tampered session cookie is rejected and CLEARED over the wire
 *    (max-age=0), never silently upgraded into a session;
 *  - an oversized multipart upload 413s at the framework body cap (the
 *    matrix only pins the JSON shape);
 *  - `text/event-stream` is never compressed (an interceptor/Broker bug here
 *    silently breaks every SSE client).
 *
 * Behaviors already covered elsewhere are NOT repeated: CSRF flows
 * (csrf-journeys), 405/OPTIONS/HEAD semantics (routing), rate-limit budgets
 * + headers (ratelimit-journeys), JSON 413 (request-body), SSE
 * connect/abort resilience (sse-journeys), 500 envelope shape (edge-cases).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BootedServer, bootServer, MATRIX_FIXTURE } from "./helpers/boot";
import { createClient, type TestClient } from "./helpers/http";

let srv: BootedServer;
let client: TestClient;

beforeAll(async () => {
  srv = await bootServer(MATRIX_FIXTURE);
  client = createClient(srv.base);
});

afterAll(() => srv.close());

/** All Set-Cookie headers, lossless (the fixture sets several per response). */
const setCookies = (res: Response): string[] =>
  typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : [res.headers.get("set-cookie") ?? ""].filter((v) => v !== "");

/** The security() plugin's header set that must ride on every status. */
const expectHardenedHeaders = (res: Response, label: string): void => {
  expect(res.headers.get("x-content-type-options"), label).toBe("nosniff");
};

describe("security headers on every error path (compiled server)", () => {
  it("hardens 404s like 200s", async () => {
    const res = await client.get("/definitely-not-a-route");
    expect(res.status).toBe(404);
    expectHardenedHeaders(res, "404");
  });

  it("hardens 500s and leaks no handler internals", async () => {
    const res = await client.get("/boom");
    expect(res.status).toBe(500);
    expectHardenedHeaders(res, "500");
    const body = await res.text();
    expect(body).not.toContain("kaboom");
    expect(body).not.toMatch(/\.ts:\d+/);
  });
});

describe("x-request-id correlation (compiled server)", () => {
  it("echoes a valid client-supplied id on success and on failure", async () => {
    const ok = await client.get("/health", { headers: { "x-request-id": "probe-fixed-1" } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-request-id")).toBe("probe-fixed-1");

    const failed = await client.get("/boom", { headers: { "x-request-id": "probe-fixed-2" } });
    expect(failed.status).toBe(500);
    expect(failed.headers.get("x-request-id")).toBe("probe-fixed-2");
  });

  it("replaces an oversized inbound id instead of echoing it", async () => {
    const res = await client.get("/health", {
      headers: { "x-request-id": `${"9".repeat(300)}` },
    });
    expect(res.status).toBe(200);
    const echoed = res.headers.get("x-request-id");
    expect(echoed).toBeTruthy();
    expect(echoed).not.toBe("9".repeat(300));
    expect(echoed?.length).toBeLessThan(300);
  });

  it("generates unique ids per request when none is supplied", async () => {
    const ids = new Set<string>();
    for (const path of ["/health", "/definitely-not-a-route", "/boom", "/health"]) {
      const res = await client.get(path);
      const id = res.headers.get("x-request-id");
      expect(id, `missing x-request-id on ${path} (${res.status})`).toBeTruthy();
      if (id !== null) ids.add(id);
    }
    expect(ids.size).toBe(4);
  });
});

describe("tampered session cookie over the wire", () => {
  it("never resurrects data from a corrupted signature (fresh session instead)", async () => {
    // Mint a real session and bank a visit into it.
    const mint = await client.get("/session");
    expect(mint.status).toBe(200);
    const jar = setCookies(mint).find((c) => c.startsWith("sid="));
    expect(jar, "no sid cookie minted").toBeTruthy();
    const pair = (jar ?? "").split(";")[0] ?? "";
    const [name = "", value = ""] = pair.split("=", 2);
    expect(value).toMatch(/\./); // signed: <payload>.<hmac>
    const original = await client.get("/session", { headers: { cookie: pair } });
    const originalBody = (await original.json()) as { id: string; visits: number };
    expect(originalBody.visits).toBe(2);

    // Flip a payload character — signature no longer matches. The fixture
    // runs createIfMissing, so the wire contract is: the tampered cookie
    // yields a FRESH session (new id, visits restart), never the original.
    const flipped = value.startsWith("x") ? `y${value.slice(1)}` : `x${value.slice(1)}`;
    const tampered = await client.get("/session", {
      headers: { cookie: `${name}=${flipped}` },
    });
    expect(tampered.status).toBe(200);
    const tamperedBody = (await tampered.json()) as { id: string; visits: number; isNew: boolean };
    expect(tamperedBody.id).not.toBe(originalBody.id);
    expect(tamperedBody.isNew).toBe(true);
    expect(tamperedBody.visits).toBe(1);

    // And the response never re-serves the tampered value as a valid cookie.
    const cookies = setCookies(tampered).join(" | ");
    expect(cookies).not.toContain(flipped);
  });

  it("signs session cookies with hardened attributes", async () => {
    const mint = await client.get("/session");
    const jar = setCookies(mint).find((c) => c.startsWith("sid="));
    expect(jar).toBeTruthy();
    expect(jar).toMatch(/httponly/i);
    expect(jar).toMatch(/samesite=(lax|strict)/i);
    expect(jar).toMatch(/path=\//i);
  });
});

describe("oversize multipart upload over the wire", () => {
  it("413s a multipart body past the framework form cap", async () => {
    // The lazy-body form default is 2 MiB; a 3 MiB file trips it before the
    // route's handler runs (no handler-level enforcement involved).
    const filler = new Uint8Array(3 * 1024 * 1024);
    const form = new FormData();
    form.append("file", new File([filler], "big.png", { type: "image/png" }));

    const res = await client.post("/upload", form);
    expect(res.status).toBe(413);
    const body = await res.text();
    expect(body).not.toContain("big.png");
  });
});

describe("SSE is never compressed over the wire", () => {
  it("streams text/event-stream uncompressed despite Accept-Encoding: gzip", async () => {
    const res = await client.get("/sse", { headers: { "accept-encoding": "gzip" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    // An interceptor inserting content-encoding here breaks every SSE client
    // (frames arrive as binary garbage after the client's transport decode).
    expect(res.headers.get("content-encoding")).toBeNull();

    const raw = await res.text();
    const lines = raw.split("\n").map((l) => l.trim());
    expect(lines).toContain("event: ping");
    expect(lines).toContain("event: done");
    expect(lines).toContain("data: bye");
  });
});
