/**
 * @fileoverview Health + readiness probe plugin.
 *
 * `/health` (liveness) says the process is up — it must NEVER touch external
 * dependencies, or a dead database turns into a restart loop. `/ready`
 * (readiness) runs registered dependency checks (DB ping, store health, …)
 * and reports 503 when any fail, so load balancers stop routing to a replica
 * that cannot serve traffic — previously every instance reported healthy
 * regardless of dependency state.
 *
 * Interpreted and compiled apps: `plugins: [healthProbe({ readiness: [...] })]`
 * registers both endpoints after plugin initialization. Apps that prefer an
 * explicit file route can call `runReadinessChecks()` from
 * `src/routes/ready.get.ts` instead.
 */
import type { IgnexRouter } from "../http/router";
import type { IgnexPlugin } from "../lifecycle/plugin";

/** One named dependency check. Return `true` when the dependency can serve. */
export interface ReadinessCheck {
  /** Stable check name reported in the JSON body (`"mongo"`, `"redis"`, …). */
  readonly name: string;
  /** Run the check. Throw or return `false` to mark NOT ready. */
  readonly run: () => boolean | Promise<boolean>;
}

/** Options for {@link healthProbe}. */
export interface HealthProbeOptions {
  /** Liveness path (default `/health`). */
  livenessPath?: string;
  /** Readiness path (default `/ready`). */
  readinessPath?: string;
  /**
   * Dependency checks for the readiness endpoint. An empty list means ready
   * immediately after boot.
   */
  readiness?: readonly ReadinessCheck[];
  /**
   * Per-check timeout in ms (default 2000). A hung check counts as failed —
   * a stuck DB driver must not hang the probe request forever.
   */
  timeoutMs?: number;
  /**
   * Cache successful results for this many ms (default 0 = always fresh).
   * Caching bounds probe cost when the LB hammers /ready every second and a
   * check does real I/O.
   */
  cacheMs?: number;
  /**
   * Gate failing-check ERROR DETAILS behind this bearer token. Check NAMES
   * and pass/fail status are always public (load balancers need them); the
   * `error` message — which can embed infrastructure specifics (DSNs,
   * internal hostnames, driver stack lines) — is emitted only to callers
   * presenting `authorization: Bearer <detailToken>`. When unset, details
   * stay public and a production boot advisory recommends setting one.
   */
  detailToken?: string;
}

/** The aggregate readiness result (also used by `runReadinessChecks`). */
export interface ReadinessReport {
  readonly ok: boolean;
  readonly checks: ReadonlyArray<{ name: string; ok: boolean; error?: string }>;
}

const withTimeout = async (
  check: ReadinessCheck,
  timeoutMs: number,
): Promise<{ name: string; ok: boolean; error?: string }> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raced = await Promise.race([
      Promise.resolve()
        .then(check.run)
        .then((ok) => ({ ok: ok === true })),
      new Promise<{ ok: false; error: string }>((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, error: `timeout after ${timeoutMs}ms` }),
          timeoutMs,
        );
      }),
    ]);
    return { name: check.name, ...raced };
  } catch (err) {
    return {
      name: check.name,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/**
 * Run every readiness check (bounded by `timeoutMs`) and aggregate into a
 * {@link ReadinessReport}. Exported so AOT apps can drive `/ready` from a
 * plain file route with identical semantics.
 */
export const runReadinessChecks = (
  checks: readonly ReadinessCheck[],
  timeoutMs = 2_000,
): Promise<ReadinessReport> =>
  Promise.all(checks.map((check) => withTimeout(check, timeoutMs))).then((checks) => ({
    ok: checks.every((c) => c.ok),
    checks,
  }));

/** One check entry with the error detail removed (names/status stay). */
const stripDetails = (check: { name: string; ok: boolean; error?: string }) =>
  check.error === undefined ? check : { name: check.name, ok: check.ok };

/** Length-checked constant-time bearer compare for the detail gate. */
const bearerMatches = (ctx: { headers: Headers }, token: string): boolean => {
  const presented = ctx.headers.get("authorization") ?? "";
  const expected = `Bearer ${token}`;
  if (presented.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
};

/**
 * Create the health + readiness plugin (interpreted apps).
 *
 * @example
 * ```ts
 * import { healthProbe } from "@ignex/core";
 *
 * export const plugins = [
 *   healthProbe({
 *     readiness: [
 *       { name: "mongo", run: () => db.command({ ping: 1 }).then(() => true) },
 *     ],
 *   }),
 * ];
 * ```
 */
export const healthProbe = (options: HealthProbeOptions = {}): IgnexPlugin => {
  const livenessPath = options.livenessPath ?? "/health";
  const readinessPath = options.readinessPath ?? "/ready";
  const checks = options.readiness ?? [];
  const timeoutMs = options.timeoutMs ?? 2_000;
  const cacheMs = options.cacheMs ?? 0;
  const detailToken = options.detailToken;

  if (process.env.NODE_ENV === "production" && detailToken === undefined && checks.length > 0) {
    if (process.env.IGNEX_SILENCE_ADVISORIES !== "1") {
      console.warn(
        "[ignex] security advisory: readiness failure DETAILS (driver messages, internal " +
          "hosts) are public on " +
          readinessPath +
          ". Set healthProbe({ detailToken }) to gate " +
          "them behind a bearer token (or mute with IGNEX_SILENCE_ADVISORIES=1).",
      );
    }
  }

  let cachedAt = 0;
  let cachedReport: ReadinessReport | null = null;

  return {
    name: "healthProbe",
    version: "0.2.0",

    routes(router: IgnexRouter) {
      // Liveness: process-local, dependency-free, always cheap.
      router.get(livenessPath, () => Response.json({ status: "ok", time: Date.now() }));

      router.get(readinessPath, async (ctx) => {
        if (cachedReport && cacheMs > 0 && cachedReport.ok && Date.now() - cachedAt < cacheMs) {
          return Response.json(cachedReport);
        }
        const report = await runReadinessChecks(checks, timeoutMs);
        if (report.ok && cacheMs > 0) {
          cachedReport = report;
          cachedAt = Date.now();
        }
        const authorized = detailToken === undefined || bearerMatches(ctx, detailToken);
        return Response.json(
          authorized ? report : { ...report, checks: report.checks.map(stripDetails) },
          { status: report.ok ? 200 : 503 },
        );
      });
    },
  };
};
