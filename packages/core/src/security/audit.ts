/**
 * @fileoverview Security-audit event spine — ONE synchronous dispatch point
 * for every security decision the framework halts on.
 *
 * Enterprise consumers (SIEM, alerting, forensics) need a structured stream
 * of *decisions*: auth failures, authorization denials, CSRF rejects, session
 * tamper events, rate-limit trips, cross-origin upgrade denials. Before this
 * spine those decisions existed only as HTTP statuses.
 *
 * Design constraints (all load-bearing):
 *  - **Sync-void, fire-and-forget.** Call sites sit inside sync-capable
 *    security hooks (the guard engine's sync fast path) — emitting must
 *    never allocate a Promise or await. Sinks receive a finished record.
 *  - **No sink = zero cost.** With no sink installed the emit is an early
 *    return: unconfigured apps pay nothing, and test assertions stay clean.
 *  - **Sink throws are contained.** A misbehaving sink must not turn a
 *    security decision into a 500.
 *  - **Redacted by construction.** `detail` passes through the shared
 *    credential masker (`redact.ts`) before a sink ever sees it.
 *
 * Install a sink with `setSecurityEventSink(...)` or the `securityAudit()`
 * plugin (which also restores `null` on `stop()`).
 */
import type { IgnexPlugin } from "../lifecycle/plugin";
import { redactLogText } from "../platform/redact";

/** Every decision the framework emits. Adding a kind = adding a call site. */
export type SecurityEventKind =
  | "auth_failure"
  | "authz_denied"
  | "csrf_rejected"
  | "session_tampered"
  | "rate_limited"
  | "ws_upgrade_denied";

/** One structured decision record, as delivered to sinks. */
export interface SecurityEvent {
  /** Epoch ms. */
  readonly ts: number;
  /** The decision kind. */
  readonly kind: SecurityEventKind;
  /** The request correlation id (`x-request-id`), when the request had one. */
  readonly requestId: string | null;
  readonly method: string;
  readonly path: string;
  /** Resolved client ip (trust-proxy aware), or `null` when unavailable. */
  readonly ip: string | null;
  /** The authenticated subject (`user.sub`), when one was attached. */
  readonly subject: string | null;
  /** Short redacted human context ("origin", "cookie signature", …). */
  readonly detail: string | null;
}

/** A synchronous event consumer. Throw-safe: throwing is contained by the spine. */
export type SecurityEventSink = (event: SecurityEvent) => void;

let sink: SecurityEventSink | null = null;

/**
 * The authenticated subject (`user.sub`) on a context, when string-typed.
 * Throw-safe: minimal contexts (and exotic runtimes) may lack the state
 * surface — an audit miss must never escalate the decision.
 */
export const subjectFromContext = (ctx: { getState?: (key: symbol) => unknown }): string | null => {
  try {
    const user = ctx.getState?.(Symbol.for("ignex.user")) as { sub?: unknown } | undefined;
    const sub = user?.sub;
    return typeof sub === "string" && sub.length > 0 ? sub : null;
  } catch {
    return null;
  }
};

/** Install the process-wide sink (or `null` to remove it). */
export const setSecurityEventSink = (next: SecurityEventSink | null): void => {
  sink = next;
};

/** Read the installed sink (used by tests and the plugin's stop()). */
export const getSecurityEventSink = (): SecurityEventSink | null => sink;

/** The request surface the spine reads (structural — tests and the WS shim
 * pass minimal shapes). */
export interface SecurityEventContext {
  readonly path: string;
  readonly method: string;
  /** Present when the request carried a valid correlation id. */
  readonly requestId?: string | null;
  /** Resolved client ip, when the runtime exposes one. */
  readonly ip?: string | null;
}

/**
 * Emit one security decision. Synchronous, never throws, zero-cost without a
 * sink — safe to call from the hottest sync guard paths.
 *
 * @param kind - The decision kind (drives SIEM routing/filtering).
 * @param ctx - The request context.
 * @param detail - Short human context; redacted through the shared masker.
 * @param subject - The authenticated `sub`, when the call site knows it.
 */
export const emitSecurityEvent = (
  kind: SecurityEventKind,
  ctx: SecurityEventContext,
  detail?: string | null,
  subject?: string | null,
): void => {
  if (sink === null) return;
  try {
    sink({
      ts: Date.now(),
      kind,
      requestId: ctx.requestId ?? null,
      method: ctx.method,
      path: ctx.path,
      ip: ctx.ip ?? null,
      subject: subject ?? null,
      detail: detail === undefined || detail === null ? null : redactLogText(detail, 160),
    });
  } catch (err) {
    // A sink must never escalate a security DECISION into a request failure.
    console.error("[ignex] audit sink failed:", err);
  }
};

/**
 * The audit plugin: installs a sink for the process lifetime and removes it
 * on `stop()` — apps declare audit wiring in their plugin list like any other
 * cross-cutting concern, and a halted app never leaves a dangling sink.
 *
 * @example
 * ```ts
 * import { securityAudit } from "@ignex/core";
 *
 * export const plugins = [
 *   securityAudit({ console: true }),            // one-line JSON per event
 *   // or a custom sink (SIEM shipper, Redis stream, …):
 *   securityAudit({ sink: (event) => queue.push(event) }),
 * ];
 * ```
 */
export interface SecurityAuditOptions {
  /** Custom sink. Takes precedence over `console`. */
  sink?: SecurityEventSink;
  /** Emit one JSON line per event on stdout (SIEM-agent friendly). */
  console?: boolean;
  /** Only deliver these kinds (default: every kind). */
  kinds?: readonly SecurityEventKind[];
}

/**
 * Create the audit plugin.
 *
 * @param options - Sink choice (`sink` wins over `console`), optional kind
 *   filter. `init()` installs the sink; `close()` removes it.
 */
export const securityAudit = (options: SecurityAuditOptions = {}): IgnexPlugin => {
  const kinds = options.kinds === undefined ? null : new Set<string>(options.kinds);
  const sink: SecurityEventSink =
    options.sink ??
    ((event) => {
      // eslint-disable-next-line no-console -- the console sink IS the feature
      console.log(JSON.stringify(event));
    });
  const filtered: SecurityEventSink = (event) => {
    if (kinds === null || kinds.has(event.kind)) sink(event);
  };

  return {
    name: "securityAudit",
    version: "0.1.0",
    init() {
      setSecurityEventSink(filtered);
    },
    close() {
      if (getSecurityEventSink() === filtered) setSecurityEventSink(null);
    },
  };
};
