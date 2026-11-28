/**
 * Observatory read side — history queries and row → wire-type mappers over
 * the observatory SQLite database. Pure functions over the db handle so
 * `persist.ts` stays the queue/flush lifecycle. Every query degrades to an
 * empty result when no database is available.
 */

import type { Fault } from "../platform/fault-vocabulary";
import type { BunSqliteDatabase } from "../platform/sqlite";
import { faultMark } from "./fault-capture";
import { failingOrigin, summarizeFailureFrames } from "./frames";
import { LEVEL_RANK } from "./logs";
import type {
  FaultMark,
  HistoryQuery,
  HistoryTraceSummary,
  LogRecord,
  RequestTrace,
  SystemSample,
} from "./types";

const numOr = (v: unknown, fallback = 0): number => (typeof v === "number" ? v : fallback);
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);

const jsonParseSafe = <T>(text: unknown, fallback: T): T => {
  if (typeof text !== "string") return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

/** Persisted `fault` column → compact mark (null when the trace succeeded). */
const faultFromRow = (value: unknown): FaultMark | null => {
  const fault = jsonParseSafe<Fault | null>(value, null);
  return fault === null ? null : faultMark(fault);
};

/**
 * Row gate applied AFTER the SQL query: the substring and fault-code filters
 * SQL cannot index. Extracted so the query builder stays a flat list of
 * `where` clauses.
 *
 * @param query - The history query (may carry `q` and `code`).
 * @param summary - The mapped summary row.
 * @param q - The pre-lowercased search text, or `undefined`/`""` for none.
 * @returns Whether the row belongs in the result.
 */
const matchesRowFilter = (
  query: HistoryQuery,
  summary: HistoryTraceSummary,
  q: string | undefined,
): boolean => {
  if (query.code !== undefined && summary.fault?.code !== query.code) return false;
  if (q === undefined || q === "") return true;
  return `${summary.method} ${summary.path} ${summary.error ?? ""} ${summary.fault?.code ?? ""}`
    .toLowerCase()
    .includes(q);
};

const rowToSummary = (row: Record<string, unknown>): HistoryTraceSummary => ({
  id: String(row.id ?? ""),
  ts: numOr(row.ts),
  method: String(row.method ?? ""),
  path: String(row.path ?? ""),
  route: strOrNull(row.route),
  status: numOr(row.status),
  durationMs: numOr(row.duration_ms),
  error: strOrNull(row.error),
  fault: faultFromRow(row.fault),
  dbCount: numOr(row.db_count),
  dbTimeMs: numOr(row.db_time_ms),
  spanCount: numOr(row.span_count),
});

type SpanRow = Record<string, unknown>;

/** Persisted span row → wire span (exported for the trace rebuild below). */
const rowToSpan = (s: SpanRow): RequestTrace["spans"][number] => ({
  id: numOr(s.sid),
  parentId: s.parent_id === null || s.parent_id === undefined ? null : numOr(s.parent_id),
  name: String(s.name ?? ""),
  kind: String(s.kind ?? "custom") as RequestTrace["spans"][number]["kind"],
  startMs: numOr(s.start_ms),
  durationMs: numOr(s.duration_ms),
  open: numOr(s.open) === 1,
  error: strOrNull(s.error),
  fault: jsonParseSafe<FaultMark | null>(s.fault, null),
  attrs: jsonParseSafe<Record<string, unknown> | null>(s.attrs, null),
  origin: strOrNull(s.origin),
});

const rowToTrace = (row: SpanRow, spanRows: SpanRow[]): RequestTrace => {
  const spans = spanRows.map(rowToSpan);
  const faultSpanId = typeof row.fault_span_id === "number" ? row.fault_span_id : null;
  const errorStack = strOrNull(row.error_stack);
  return {
    id: String(row.id ?? ""),
    ts: numOr(row.ts),
    startedAtMs: 0,
    durationMs: numOr(row.duration_ms),
    method: String(row.method ?? ""),
    path: String(row.path ?? ""),
    route: strOrNull(row.route) ?? "",
    status: numOr(row.status),
    requestId: strOrNull(row.request_id) ?? "",
    ip: strOrNull(row.ip) ?? "",
    error: strOrNull(row.error),
    errorStack,
    fault: jsonParseSafe<Fault | null>(row.fault, null),
    faultSpanId,
    // Derived on read (no extra column): a history trace is as readable as a
    // live one, from the same inputs — the stack plus the failing span's origin.
    faultFrames: summarizeFailureFrames({
      stack: errorStack,
      origins: failingOrigin(spans, faultSpanId),
    }),
    request: {
      method: String(row.method ?? ""),
      url: strOrNull(row.request_url) ?? "",
      headers: jsonParseSafe<Record<string, string>>(row.request_headers, {}),
      body: strOrNull(row.request_body),
    },
    responseHeaders: jsonParseSafe<Record<string, string> | null>(row.response_headers, null),
    responseBody: strOrNull(row.response_body),
    responseBodyTruncated: numOr(row.response_body_truncated) === 1,
    spans,
    dbTimeMs: numOr(row.db_time_ms),
    dbCount: numOr(row.db_count),
    stages: jsonParseSafe<string[]>(row.stages, []),
  };
};

const rowToLog = (row: SpanRow): LogRecord => ({
  id: numOr(row.lid),
  ts: numOr(row.ts),
  level: String(row.level ?? "info") as LogRecord["level"],
  message: String(row.message ?? ""),
  attrs: jsonParseSafe<Record<string, unknown> | null>(row.attrs, null),
  traceId: strOrNull(row.trace_id),
  requestId: strOrNull(row.request_id),
  route: strOrNull(row.route),
  source: strOrNull(row.source) ?? "app",
});

const sampleFromRow = (row: SpanRow): SystemSample => ({
  ts: numOr(row.ts),
  cpuPct: numOr(row.cpu_pct),
  rssMiB: numOr(row.rss_mib),
  heapMiB: numOr(row.heap_mib),
  eventLoopDelayMs: numOr(row.event_loop_delay_ms),
  activeRequests: numOr(row.active_requests),
});

/** Persisted trace summaries matching the query, newest first. */
export const queryTraceSummaries = (
  db: BunSqliteDatabase | null,
  query: HistoryQuery = {},
): HistoryTraceSummary[] => {
  if (!db) return [];
  const where: string[] = [];
  const params: unknown[] = [];
  if (query.since !== undefined) {
    where.push("ts >= ?");
    params.push(query.since);
  }
  if (query.until !== undefined) {
    where.push("ts <= ?");
    params.push(query.until);
  }
  if (query.method) {
    where.push("method = ?");
    params.push(query.method.toUpperCase());
  }
  if (query.status) {
    const family = /^([1-5])xx$/.exec(query.status);
    if (family?.[1]) {
      where.push("status BETWEEN ? AND ?");
      params.push(Number(family[1]) * 100, Number(family[1]) * 100 + 99);
    } else if (/^\d{3}$/.test(query.status)) {
      where.push("status = ?");
      params.push(Number(query.status));
    }
  }
  if (query.errorsOnly) where.push("error IS NOT NULL");
  if (query.minDurationMs !== undefined) {
    where.push("duration_ms >= ?");
    params.push(query.minDurationMs);
  }
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
  // Substring filter over method+path+error is applied post-query (keeps
  // the SQL index-friendly); the fetch is padded to compensate.
  const fetchLimit = query.q?.trim() ? Math.min(2000, limit * 4) : limit;
  const sql = `SELECT * FROM traces${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
               ORDER BY ts DESC LIMIT ?`;
  params.push(fetchLimit);
  let rows: Array<Record<string, unknown>>;
  try {
    rows = db.query(sql).all(...params) as Array<Record<string, unknown>>;
  } catch {
    return [];
  }
  const q = query.q?.trim().toLowerCase();
  const out: HistoryTraceSummary[] = [];
  for (const row of rows) {
    const summary = rowToSummary(row);
    if (!matchesRowFilter(query, summary, q)) continue;
    out.push(summary);
    if (out.length >= limit) break;
  }
  return out;
};

/** Rebuild one full persisted trace (with spans), or `undefined`. */
export const readTrace = (db: BunSqliteDatabase | null, id: string): RequestTrace | undefined => {
  if (!db) return undefined;
  let rows: Array<Record<string, unknown>>;
  try {
    rows = db.query("SELECT * FROM traces WHERE id = ?").all(id) as Array<Record<string, unknown>>;
    if (rows.length === 0) return undefined;
    const spanRows = db
      .query("SELECT * FROM spans WHERE trace_id = ? ORDER BY sid")
      .all(id) as Array<Record<string, unknown>>;
    const traceRow = rows[0];
    return traceRow ? rowToTrace(traceRow, spanRows) : undefined;
  } catch {
    return undefined;
  }
};

/** Query shape for {@link queryLogRecords} (the ObservatoryDb method mirrors it). */
export interface LogQuery {
  minLevel?: string | undefined;
  q?: string | undefined;
  traceId?: string | undefined;
  since?: number | undefined;
  until?: number | undefined;
  limit?: number | undefined;
}

/** Persisted log records matching the query, newest first. */
export const queryLogRecords = (db: BunSqliteDatabase | null, query: LogQuery): LogRecord[] => {
  if (!db) return [];
  const minRank = (LEVEL_RANK as Record<string, number>)[query.minLevel ?? "debug"] ?? 0;
  const levels = Object.entries(LEVEL_RANK)
    .filter(([, rank]) => rank >= minRank)
    .map(([level]) => level);
  const where: string[] = [`level IN (${levels.map(() => "?").join(",")})`];
  const params: unknown[] = [...levels];
  if (query.since !== undefined) {
    where.push("ts >= ?");
    params.push(query.since);
  }
  if (query.until !== undefined) {
    where.push("ts <= ?");
    params.push(query.until);
  }
  if (query.traceId) {
    where.push("trace_id = ?");
    params.push(query.traceId);
  }
  if (query.q?.trim()) {
    where.push("message LIKE ?");
    params.push(`%${query.q.trim()}%`);
  }
  const sql = `SELECT * FROM logs WHERE ${where.join(" AND ")} ORDER BY ts DESC LIMIT ?`;
  params.push(Math.min(Math.max(query.limit ?? 200, 1), 1000));
  try {
    const rows = db.query(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map(rowToLog);
  } catch {
    return [];
  }
};

/** Persisted samples ascending over a time range (chart rehydration). */
export const querySystemSamples = (
  db: BunSqliteDatabase | null,
  since?: number,
  limit = 720,
): SystemSample[] => {
  if (!db) return [];
  try {
    const rows = (
      since !== undefined
        ? db.query("SELECT * FROM samples WHERE ts >= ? ORDER BY ts ASC LIMIT ?").all(since, limit)
        : db.query("SELECT * FROM samples ORDER BY ts DESC LIMIT ?").all(limit)
    ) as Array<Record<string, unknown>>;
    const out = rows.map(sampleFromRow);
    return since === undefined ? out.reverse() : out;
  } catch {
    return [];
  }
};
