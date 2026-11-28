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

import { type BunSqliteDatabase, loadBunSqlite } from "../platform/sqlite";
import { openObservatorySqlite } from "./persist-open";
import {
  type LogQuery,
  queryLogRecords,
  querySystemSamples,
  queryTraceSummaries,
  readTrace,
} from "./persist-read";
import { redactHeaderRecord } from "./redaction";
import type {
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
    const path = options.path ?? `${process.cwd()}/${DEFAULT_PATH}`;
    const opts = {
      flushIntervalMs: options.flushIntervalMs ?? 1000,
      maxAgeSec: options.maxAgeSec ?? 7 * 24 * 3600,
      maxRows: options.maxRows ?? 100_000,
      pruneIntervalMs: options.pruneIntervalMs ?? 60_000,
    };
    const db = await openObservatorySqlite(options.loadSqlite ?? loadBunSqlite, path);
    return new ObservatoryDb(db, path, opts);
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
    return queryTraceSummaries(this.db, query);
  }

  /** Rebuild one full persisted trace (with spans), or `undefined`. */
  getTrace(id: string): RequestTrace | undefined {
    return readTrace(this.db, id);
  }

  /** Persisted log records matching the query, newest first. */
  queryLogs(query: LogQuery): LogRecord[] {
    return queryLogRecords(this.db, query);
  }

  /** Persisted samples ascending over a time range (chart rehydration). */
  querySamples(since?: number, limit = 720): SystemSample[] {
    return querySystemSamples(this.db, since, limit);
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
