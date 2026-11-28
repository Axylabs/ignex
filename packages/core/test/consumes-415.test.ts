/**
 * @fileoverview Route `consumes` allowlist — the 415 media-type-confusion
 * defense. A route declaring `consumes: ["application/json"]` rejects any
 * request that PRESENTS a different content-type (multipart on a JSON route,
 * form-encoded on an XML route) before the handler or any body parsing runs.
 *
 * Deliberate semantics under test here:
 *  - matching is case-insensitive and ignores `; charset=…` parameters;
 *  - a request with NO content-type passes (legal empty-body shape — an
 *    empty POST carries no header; enforcing absence would break it);
 *  - the guard lowers into `handler.config.before`, so BOTH the interpreted
 *    router and the AOT compiler run it (one implementation, two paths);
 *  - it composes with other route `before` guards and runs FIRST.
 */
import { createApp, createRouter } from "@ignex/core";
import { get, post } from "@ignex/core/http";
import { describe, expect, it } from "vitest";
import type { HookFn } from "../src/lifecycle/hooks";

const postJson = (app: ReturnType<typeof createApp>, body?: string, contentType?: string) =>
  app.handler(
    new Request("http://localhost/submit", {
      method: "POST",
      headers: contentType === undefined ? {} : { "content-type": contentType },
      body: body ?? JSON.stringify({ a: 1 }),
    }),
  );

const jsonApp = () =>
  createApp({
    router: createRouter().post(
      "/submit",
      async (ctx) => ctx.json({ got: await ctx.body.json() }),
      { consumes: ["application/json"] },
    ),
  });

describe("consumes allowlist (415)", () => {
  it("accepts the allowed media type and 415s a confused one", async () => {
    const app = jsonApp();

    const ok = await postJson(app, undefined, "application/json");
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual({ got: { a: 1 } });

    // A VALID multipart body (so any parse would succeed — the 415 is the
    // guard's verdict, not a parser error).
    const form = new FormData();
    form.append("f", "x");
    const confused = await app.handler(
      new Request("http://localhost/submit", { method: "POST", body: form }),
    );
    expect(confused.status).toBe(415);
    const body = (await confused.json()) as { code?: string };
    expect(body.code).toBe("UNSUPPORTED_MEDIA_TYPE");
  });

  it("ignores media-type parameters and matches case-insensitively", async () => {
    const app = createApp({
      router: createRouter().post("/submit", async (ctx) => ctx.json({ ok: true }), {
        consumes: ["Application/JSON"],
      }),
    });
    const withCharset = await postJson(app, '{"a":1}', "application/json; charset=utf-8");
    expect(withCharset.status).toBe(200);
    const weirdCase = await postJson(app, '{"a":1}', "APPLICATION/JSON");
    expect(weirdCase.status).toBe(200);
  });

  it("passes requests with no content-type (legal empty-body shape)", async () => {
    const app = createApp({
      router: createRouter().post("/submit", async (ctx) => ctx.text("done"), {
        consumes: ["application/json"],
      }),
    });
    // No body at all → no derived content-type (Node/undici would stamp
    // text/plain onto a string body, so the empty-shape case must send none).
    const empty = await app.handler(new Request("http://localhost/submit", { method: "POST" }));
    expect(empty.status).toBe(200);
  });

  it("supports multiple allowed media types", async () => {
    const app = createApp({
      router: createRouter().post("/submit", async (ctx) => ctx.text("done"), {
        consumes: ["application/json", "text/plain"],
      }),
    });
    expect((await postJson(app, "x", "text/plain")).status).toBe(200);
    expect((await postJson(app, "x", "text/html")).status).toBe(415);
  });

  it("lowers into handler.config.before so the AOT path runs the same guard", () => {
    const handler = post(async (ctx) => ctx.text("x"), { consumes: ["application/json"] });
    const config = (
      handler as unknown as {
        config?: { before?: readonly HookFn[] };
      }
    ).config;
    expect(config?.before?.length).toBe(1);
  });

  it("runs before other before-guards (a 403 guard cannot be bypassed by confusion)", async () => {
    const app = createApp({
      router: createRouter().post("/submit", async (ctx) => ctx.text("ran"), {
        consumes: ["application/json"],
        before: [
          () => ({
            ok: false as const,
            response: new Response("guarded", { status: 403 }),
          }),
        ],
      }),
    });
    // Confused media type: 415 wins (consumes runs first).
    const confused = await postJson(app, "x", "text/html");
    expect(confused.status).toBe(415);
    // Allowed media type: the guard's turn.
    const allowed = await postJson(app, undefined, "application/json");
    expect(allowed.status).toBe(403);
  });

  it("does not touch routes without the option", async () => {
    const app = createApp({
      router: createRouter().get(
        "/x",
        get(() => new Response("ok")),
      ),
    });
    const res = await app.handler(
      new Request("http://localhost/x", {
        headers: { "content-type": "anything/whatever" },
      }),
    );
    expect(res.status).toBe(200);
  });
});
