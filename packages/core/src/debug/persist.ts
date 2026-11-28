/**
 * @fileoverview ObservatoryDb — local SQLite persistence for the debugger.
 *
 * Everything the observatory records (finalized request traces + spans,
 * structured logs, system samples) is queued in memory and flushed in
 * batches to a WAL-mode SQLite database (via `bun:sqlite`, zero new
 * dependencies). This gives the dashboard and MCP agents **history that
 * survives restarts** — the "what happened before I got here" half of
 * debugging — plus retention pruning so the file stays bounded.
 *
 * The hot path never awaits the db: pushes append to plain arrays; a timer
 * flushes inside a transaction. When `bun:sqlite` is unavailable (Node)
 * every method degrades to the in-memory queue with `available: false`.
 */

import type { Fault } from "../platform/fault-vocabulary";
import { type BunSqliteDatabase, loadBunSqlite } from "../platform/sqlite";
import { faultMark } from "./fault-capture";
import { failingOrigin, summarizeFailureFrames } from "./frames";
import { LEVEL_RANK } from "./logs";
import { applySchema } from "./persist-schema";
import { redactHeaderRecord } from "./redaction";
import type {
  FaultMark,
  HistoryQuery,
  HistoryTraceSummary,
  LogRecord,
  PersistStatus,
  RequestTrace,
  SystemSample,
} from "./types";

/** Options for {@link ObservatoryDb}. */
export interface ObservatoryDbOptions {
  /**
   * Database file path. Default `<cwd>/.ignex/observatory.db`. The parent
   * directory is created on open; `":memory:"` keeps everything in-process.
   */
  readonly path?: string;
  /** Batch flush interval in ms. Default 1000. */
  readonly flushIntervalMs?: number;
  /** Delete rows older than this many seconds while pruning. Default 7 days. */
  readonly maxAgeSec?: number;
  /** Hard per-table row cap applied during pruning. Default 100_000. */
  readonly maxRows?: number;
  /** Minimum interval between prune passes in ms. Default 60_000. */
  readonly pruneIntervalMs?: number;
  /** Injectable `bun:sqlite` loader (tests); defaults to {@link loadBunSqlite}. */
  readonly loadSqlite?: typeof loadBunSqlite;
}

const DEFAULT_PATH = ".ignex/observatory.db";

/**
 * Queue + batch-write SQLite sink for observatory data. Create with
 * {@link ObservatoryDb.create}; pushes are synchronous and instant, writes
 * happen on the flush timer.
 */
export class ObservatoryDb {
  private constructor(
    private readonly db: BunSqliteDatabase | null,
    private readonly filePath: string,
    private options: Required<
      Pick<ObservatoryDbOptions, "flushIntervalMs" | "maxAgeSec" | "maxRows" | "pruneIntervalMs">
    >,
  ) {}

  private traceQueue: RequestTrace[] = [];
  private logQueue: LogRecord[] = [];
  private sampleQueue: SystemSample[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastPruneAt = 0;
  private written = 0;
  private lastFlushAt: number | null = null;
  private lastError: string | null = null;
  /** Memoized row counts + the timestamp they were taken (see `counts`). */
  private rowsCache: { traces: number | null; logs: number | null; samples: number | null } | null =
    null;
  private rowsCacheAt = 0;

  /**
   * Open (and migrate) the database, then prepare flushing.
   *
   * @returns A ready instance — or an instance with no database handle when
   * `bun:sqlite` is unavailable or the file cannot be opened (`status()
   * .available === false`; every push becomes a cheap no-op so the app is
   * never taken down by its own debugger).
   */
  static async create(options: ObservatoryDbOptions = {}): Promise<ObservatoryDb | null> {
    const Database = await (options.loadSqlite ?? loadBunSqlite)();
    const path = options.path ?? `${process.cwd()}/${DEFAULT_PATH}`;
    const opts = {
      flushIntervalMs: options.flushIntervalMs ?? 1000,
      maxAgeSec: options.maxAgeSec ?? 7 * 24 * 3600,
      maxRows: options.maxRows ?? 100_000,
      pruneIntervalMs: options.pruneIntervalMs ?? 60_000,
    };
    if (!Database) return new ObservatoryDb(null, path, opts);
    try {
      const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      if (dir && path !== ":memory:") {
        const fs = await import("node:fs");
        fs.mkdirSync(dir, { recursive: true });
        // The observatory holds request traces (URLs, bodies) and logs —
        // operator-private by definition. Best-effort tighten to 0700/0600;
        // a failure (Windows, exotic mounts) never takes the app down.
        try {
          fs.chmodSync(dir, 0o700);
        } catch {
          /* non-POSIX or read-only parent */
        }
      }
      const db = new Database(path);
      if (path !== ":memory:") {
        try {
          const fs = await import("node:fs");
          fs.chmodSync(path, 0o600);
          // WAL sidecars may not exist yet; tighten them opportunistically.
          try {
            fs.chmodSync(`${path}-wal`, 0o600);
          } catch {
            /* not created yet */
          }
          try {
            fs.chmodSync(`${path}-shm`, 0o600);
          } catch {
            /* not created yet */
          }
        } catch {
          /* non-POSIX */
        }
      }
      db.run("PRAGMA journal_mode=WAL");
      db.run("PRAGMA busy_timeout=3000");
      // Tables + best-effort column migrations (adds `fault`/`fault_span_id`
      // to databases created before the debugger carried classifications).
      applySchema(db);
      return new ObservatoryDb(db, path, opts);
    } catch {
      // An unopenable file must never take the app down — degrade to off.
      return new ObservatoryDb(null, path, opts);
    }
  }

  /** Queue one finalized request trace (+ its spans) for writing. */
  pushTrace(trace: RequestTrace): void {
    if (!this.db) return;
    this.traceQueue.push(trace);
    if (this.traceQueue.length >= 500) {
      // Defer the size-triggered flush off the request-finalize turn: a sync
      // BEGIN/INSERT/COMMIT over every queued span would otherwise block it.
      const timer = setTimeout(() => void this.flush(), 0);
      timer.unref?.();
    }
  }

  /** Queue one structured log record for writing. */
  pushLog(record: LogRecord): void {
    if (!this.db) return;
    this.logQueue.push(record);
  }

  /** Queue one system sample for writing. */
  pushSample(sample: SystemSample): void {
    if (!this.db) return;
    this.sampleQueue.push(sample);
  }

  /** Begin background flushing + periodic pruning (idempotent). */
  start(): void {
    if (this.timer || !this.db) return;
    this.timer = setInterval(() => void this.flush(), this.options.flushIntervalMs);
    this.timer.unref?.();
  }

  /** Write all queued rows inside a single transaction. */
  async flush(): Promise<void> {
    const db = this.db;
    if (!db) return;
    const traces = this.traceQueue.splice(0, this.traceQueue.length);
    const logs = this.logQueue.splice(0, this.logQueue.length);
    const samples = this.sampleQueue.splice(0, this.sampleQueue.length);
    if (traces.length === 0 && logs.length === 0 && samples.length === 0) return;
    try {
      db.run("BEGIN");
      for (const t of traces) this.writeTrace(t);
      for (const l of logs) this.writeLog(l);
      for (const s of samples) this.writeSample(s);
      db.run("COMMIT");
      this.written += traces.length + logs.length + samples.length;
      this.lastFlushAt = Date.now();
      this.lastError = null;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      try {
        db.run("ROLLBACK");
      } catch {
        /* already rolled back / no tx */
      }
    }
    this.pruneIfNeeded();
    // Row counts changed — let the next `status()` recount.
    this.rowsCacheAt = 0;
  }

  private writeTrace(t: RequestTrace): void {
    const db = this.db;
    if (!db) return;
    db.run(
      `INSERT OR REPLACE INTO traces
       (id, ts, duration_ms, method, path, route, status, request_id, ip, error, error_stack,
        fault, fault_span_id, request_url, request_headers, request_body, response_headers,
        response_body, response_body_truncated, db_time_ms, db_count, span_count, stages)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        t.id,
        t.ts,
        t.durationMs,
        t.method,
        t.path,
        t.route,
        t.status,
        t.requestId,
        t.ip,
        t.error,
        t.errorStack,
        t.fault ? JSON.stringify(t.fault) : null,
        t.faultSpanId ?? null,
        t.request.url,
        // Redacted AT THE PERSISTENCE BOUNDARY: `authorization`/`cookie` and
        // friends must not sit in a world-readable SQLite file for the whole
        // retention window. The in-memory ring keeps raw values (live replay
        // stays faithful); what leaves the process is safe by construction.
        JSON.stringify(redactHeaderRecord(t.request.headers)),
        t.request.body,
        t.responseHeaders ? JSON.stringify(redactHeaderRecord(t.responseHeaders)) : null,
        t.responseBody,
        t.responseBodyTruncated ? 1 : 0,
        t.dbTimeMs,
        t.dbCount,
        t.spans.length,
        JSON.stringify(t.stages),
      ],
    );
    db.run("DELETE FROM spans WHERE trace_id = ?", [t.id]);
    for (const s of t.spans) {
      db.run(
        `INSERT INTO spans
         (trace_id, sid, parent_id, name, kind, start_ms, duration_ms, open, error, fault, origin, attrs)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          t.id,
          s.id,
          s.parentId,
          s.name,
          s.kind,
          s.startMs,
          s.durationMs,
          s.open ? 1 : 0,
          s.error,
          s.fault ? JSON.stringify(s.fault) : null,
          s.origin,
          s.attrs ? JSON.stringify(s.attrs) : null,
        ],
      );
    }
  }

  private writeLog(l: LogRecord): void {
    const db = this.db;
    if (!db) return;
    db.run(
      `INSERT INTO logs (ts, level, message, attrs, trace_id, request_id, route, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        l.ts,
        l.level,
        l.message,
        l.attrs ? JSON.stringify(l.attrs) : null,
        l.traceId,
        l.requestId,
        l.route,
        l.source,
      ],
    );
  }

  private writeSample(s: SystemSample): void {
    const db = this.db;
    if (!db) return;
    db.run(
      `INSERT OR REPLACE INTO samples (ts, cpu_pct, rss_mib, heap_mib, event_loop_delay_ms, active_requests)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [s.ts, s.cpuPct, s.rssMiB, s.heapMiB, s.eventLoopDelayMs, s.activeRequests],
    );
  }

  private pruneIfNeeded(): void {
    const db = this.db;
    if (!db) return;
    const now = Date.now();
    if (now - this.lastPruneAt < this.options.pruneIntervalMs) return;
    this.lastPruneAt = now;
    const cutoff = now - this.options.maxAgeSec * 1000;
    try {
      db.run("DELETE FROM traces WHERE ts < ?", [cutoff]);
      db.run("DELETE FROM logs WHERE ts < ?", [cutoff]);
      db.run("DELETE FROM samples WHERE ts < ?", [cutoff]);
      db.run(
        `DELETE FROM traces WHERE id IN (
           SELECT id FROM traces ORDER BY ts DESC LIMIT -1 OFFSET ?
         )`,
        [this.options.maxRows],
      );
      db.run(`DELETE FROM spans WHERE trace_id NOT IN (SELECT id FROM traces)`);
      db.run(
        `DELETE FROM logs WHERE lid IN (
           SELECT lid FROM logs ORDER BY ts DESC LIMIT -1 OFFSET ?
         )`,
        [this.options.maxRows],
      );
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  /* ── history queries (cross-restart reads) ──────────────────────────── */

  /** Persisted trace summaries matching the query, newest first. */
  queryTraces(query: HistoryQuery = {}): HistoryTraceSummary[] {
    const db = this.db;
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
  }

  /** Rebuild one full persisted trace (with spans), or `undefined`. */
  getTrace(id: string): RequestTrace | undefined {
    const db = this.db;
    if (!db) return undefined;
    let rows: Array<Record<string, unknown>>;
    try {
      rows = db.query("SELECT * FROM traces WHERE id = ?").all(id) as Array<
        Record<string, unknown>
      >;
      if (rows.length === 0) return undefined;
      const spanRows = db
        .query("SELECT * FROM spans WHERE trace_id = ? ORDER BY sid")
        .all(id) as Array<Record<string, unknown>>;
      const traceRow = rows[0];
      return traceRow ? rowToTrace(traceRow, spanRows) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Persisted log records matching the query, newest first. */
  queryLogs(query: {
    minLevel?: string | undefined;
    q?: string | undefined;
    traceId?: string | undefined;
    since?: number | undefined;
    until?: number | undefined;
    limit?: number | undefined;
  }): LogRecord[] {
    const db = this.db;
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
  }

  /** Persisted samples ascending over a time range (chart rehydration). */
  querySamples(since?: number, limit = 720): SystemSample[] {
    const db = this.db;
    if (!db) return [];
    try {
      const rows = (
        since !== undefined
          ? db
              .query("SELECT * FROM samples WHERE ts >= ? ORDER BY ts ASC LIMIT ?")
              .all(since, limit)
          : db.query("SELECT * FROM samples ORDER BY ts DESC LIMIT ?").all(limit)
      ) as Array<Record<string, unknown>>;
      const out = rows.map(sampleFromRow);
      return since === undefined ? out.reverse() : out;
    } catch {
      return [];
    }
  }

  /** Row counts (best effort — null when the table cannot be counted). */
  private count(table: "traces" | "logs" | "samples"): number | null {
    const db = this.db;
    if (!db) return null;
    try {
      const rows = db.query(`SELECT COUNT(*) AS n FROM ${table}`).all() as Array<{ n: number }>;
      return rows[0]?.n ?? 0;
    } catch {
      return null;
    }
  }

  /** Row counts, memoized for a few seconds (each is a full-table COUNT(*)). */
  private counts(): { traces: number | null; logs: number | null; samples: number | null } {
    const now = Date.now();
    if (this.rowsCache !== null && now - this.rowsCacheAt < 5_000) return this.rowsCache;
    this.rowsCache = {
      traces: this.count("traces"),
      logs: this.count("logs"),
      samples: this.count("samples"),
    };
    this.rowsCacheAt = now;
    return this.rowsCache;
  }

  /** Current sink status for `/api/meta` + `/api/diagnostics`. */
  status(): PersistStatus {
    const available = this.db !== null;
    const queued = this.traceQueue.length + this.logQueue.length + this.sampleQueue.length;
    return {
      enabled: true,
      path: this.filePath,
      available,
      queued,
      written: this.written,
      lastFlushAt: this.lastFlushAt,
      lastPruneAt: this.lastPruneAt,
      rows: available ? this.counts() : { traces: null, logs: null, samples: null },
      error: this.lastError,
    };
  }

  /** Flush remaining rows, stop timers and close the file handle. */
  async close(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
    try {
      this.db?.close();
    } catch {
      /* already closed */
    }
  }
}

/* ── row → wire-type mappers ───────────────────────────────────────────── */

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
