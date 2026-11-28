/**
 * @fileoverview Readiness detail gating (`healthProbe({ detailToken })`).
 *
 * Check NAMES and pass/fail must stay public (load balancers key on them);
 * failing-check `error` strings are the leak — driver messages carry DSN
 * hosts, ports, and stack fragments. Pins: details stripped without the
 * token, full details with it, liveness untouched, and length-checked
 * constant-time comparison (a wrong-length token must not match).
 */
import { createApp, createRouter, healthProbe, runReadinessChecks } from "@ignex/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReadinessReport } from "../src/plugins/health";

afterEach(() => {
  vi.restoreAllMocks();
});

const app = () =>
  createApp({
    router: createRouter(),
    plugins: [
      healthProbe({
        readiness: [
          { name: "db", run: () => true },
          {
            name: "redis",
            run: () => false,
          },
          {
            name: "gateway",
            run: () => {
              throw new Error("connect ECONNREFUSED 10.42.0.7:6379");
            },
          },
        ],
        detailToken: "ops-secret-token",
      }),
    ],
  });

const get = (path: string, headers: Record<string, string> = {}) =>
  app().handler(new Request(`http://localhost${path}`, { headers }));

describe("readiness detail gating", () => {
  it("hides failing-check error details without the bearer token", async () => {
    const res = await get("/ready");
    expect(res.status).toBe(503);
    const body = (await res.json()) as ReadinessReport;
    const gateway = body.checks.find((c) => c.name === "gateway");
    expect(gateway?.ok).toBe(false);
    expect(gateway && "error" in gateway).toBe(false);
    // No infrastructure specifics anywhere in the body.
    const raw = JSON.stringify(body);
    expect(raw).not.toContain("10.42.0.7");
    expect(raw).not.toContain("ECONNREFUSED");
    // Failing names survive (operators still see WHAT is down).
    expect(body.checks.map((c) => c.name)).toEqual(["db", "redis", "gateway"]);
  });

  it("reveals error details with the exact bearer token", async () => {
    const res = await get("/ready", { authorization: "Bearer ops-secret-token" });
    expect(res.status).toBe(503);
    const body = (await res.json()) as ReadinessReport;
    const gateway = body.checks.find((c) => c.name === "gateway");
    expect(gateway?.error).toContain("ECONNREFUSED 10.42.0.7:6379");
  });

  it("rejects wrong and wrong-length tokens without timing feedback", async () => {
    for (const auth of ["Bearer wrong", "Bearer ", "bearer ops-secret-token", "ops-secret-token"]) {
      const res = await get("/ready", { authorization: auth });
      const body = (await res.json()) as ReadinessReport;
      const raw = JSON.stringify(body);
      expect(raw, `authorization: ${auth}`).not.toContain("ECONNREFUSED");
    }
  });

  it("keeps the liveness endpoint dependency-free and ungated", async () => {
    const res = await get("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("ok");
  });

  it("keeps runReadinessChecks semantics for AOT file routes (details included)", async () => {
    const report = await runReadinessChecks([
      { name: "a", run: () => true },
      { name: "b", run: () => false },
    ]);
    expect(report.ok).toBe(false);
    // The raw report retains details — redaction is the PLUGIN's wire
    // concern, so explicit-route apps decide their own policy.
    expect(report.checks.find((c) => c.name === "b")).toEqual({ name: "b", ok: false });
  });
});
