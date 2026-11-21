/**
 * @fileoverview Durable background jobs — storage layer.
 *
 * The in-process queue in `./jobs` is memory-only. For durability we add a
 * `JobStore` abstraction over serializable job records (`StoredJob`) with a
 * driver-backed implementation built on the generic `data/store` layer:
 *
 * - {@link createFileJobStore} — JSON-lines file (portable `node:fs`), the
 *   default for any runtime;
 * - {@link createSqliteJobStore} — `bun:sqlite`-backed (WAL mode), gated on
 *   availability;
 * - {@link openStoreJobStore} — wrap ANY {@link Store} driver (including ASYNC
 *   ones such as Redis) as a durable job store. This is the canonical factory.
 *
 * ## Multi-process safety model
 *
 * Earlier revisions kept ONE construction-time in-memory snapshot and rewrote
 * it under a single key — two workers shared stale state, claimed the same
 * jobs from it, and last-writer-wins clobbered the other's records (lost
 * updates AND double runs). This revision fixes the failure modes that made
 * the queue single-writer:
 *
 * 1. **Fresh read-modify-write** — every operation re-reads the job map from
 *    the store before mutating. A second worker now SEES the first worker's
 *    `running` stamp instead of claiming from a stale snapshot.
 * 2. **Owner-token leases** — each claim mints a random `leaseOwner` token;
 *    `complete`/`fail`/`heartbeat` verify ownership before applying, so the
 *    loser of any residual race cannot mark someone else's job done (the
 *    classic double-run/double-complete bug).
 * 3. **Per-job claims** — `claimOne(id)` lets schedulers claim exactly the job
 *    they enqueued instead of "any due job".
 *
 * What this does NOT provide: strict linearizability on a single-key store
 * under concurrent writers (two interleaved read-modify-write cycles can still
 * last-writer-wins). For exactly-once semantics at high concurrency use a
 * backend with native atomic operations (Redis Lua / SQL row updates) via a
 * custom `JobStore`. Completed/failed history is bounded by the `retention`
 * option so the map cannot grow forever.
 */

import { randomToken } from "@ignex/native";
import { errorMessage } from "@ignex/shared";
import { createFileStore } from "../data/store/file";
import { createSqliteStore } from "../data/store/sqlite";
import type { MaybePromise, Store } from "../data/store/types";
import { redactLogText } from "./redact";

/** The lifecycle status of a durable job. */
export type JobStatus = "queued" | "running" | "completed" | "failed";

/** A serializable, durable job record. */
export interface StoredJob {
  readonly id: string;
  readonly name: string;
  payload?: unknown;
  /** Epoch ms before which the job should not run. */
  runAt: number;
  /** Re-enqueue every `intervalMs` after completion (recurring durable jobs). */
  intervalMs?: number;
  /** Number of completed attempts so far. */
  attempts: number;
  maxAttempts: number;
  status: JobStatus;
  /** Epoch ms lease expiry; set while running. */
  leaseUntil?: number;
  /**
   * Random token minted by the worker that claimed this job. Ownership guard:
   * bookkeeping from a different worker is ignored (prevents cross-process
   * double-runs after a lease race).
   */
  leaseOwner?: string;
  lastError?: string;
  readonly createdAt: number;
}

/** Options accepted by completion methods (ownership verification). */
export interface JobCompletionOptions {
  /**
   * The `leaseOwner` token returned by `claim`. When given, the mutation only
   * applies if the job is STILL owned by this token — otherwise it is a no-op
   * (another worker won the lease).
   */
  owner?: string;
}

/**
 * A pluggable persistent store for durable jobs (file, SQLite, custom driver).
 */
export interface JobStore {
  /** Persist a job for future processing. */
  enqueue(job: StoredJob): Promise<void>;
  /**
   * Atomically claim up to `limit` due (`runAt <= now`, `status: queued`)
   * jobs, marking them running with a `leaseMs` lease. Returns the claimed set.
   */
  claim(limit: number, leaseMs: number, now?: number): Promise<StoredJob[]>;
  /**
   * Claim exactly the job `id` (when it is queued and due) — schedulers use
   * this to pick up THEIR tick without racing unrelated jobs. Returns the
   * claimed job or `null`.
   */
  claimOne?(id: string, leaseMs: number, now?: number): Promise<StoredJob | null>;
  /** Mark a job completed. Honors `options.owner` when given. */
  complete(id: string, options?: JobCompletionOptions): Promise<void>;
  /**
   * Mark a job failed. When `retryAt` is given the job is re-queued to run no
   * earlier than `retryAt`; otherwise it is permanently failed. Honors
   * `options.owner` when given.
   */
  fail(id: string, error: unknown, retryAt?: number, options?: JobCompletionOptions): Promise<void>;
  /** Renew a running job's lease (heartbeat). Honors `options.owner`. */
  heartbeat(id: string, until: number, options?: JobCompletionOptions): Promise<void>;
  /** Re-queue running jobs whose lease expired (crash recovery); returns count. */
  releaseExpired(now?: number): Promise<number>;
  /** All stored jobs (for observability) — reflects the CURRENT store state. */
  list(): Promise<StoredJob[]>;
  /** Release the backing store after workers drain. */
  close?(): Promise<void>;
}

/** Retention bounds for completed/failed job history. */
export interface JobRetentionOptions {
  /** Delete completed/failed jobs older than this many ms (default: forever). */
  maxAgeMs?: number;
  /** Keep at most this many completed/failed jobs (newest kept; default 1000). */
  maxCompleted?: number;
}

/** Options for {@link openStoreJobStore} / {@link createStoreJobStore}. */
export interface StoreJobStoreOptions {
  /** Bounds for completed/failed history (default: keep newest 1000, no age cap). */
  retention?: JobRetentionOptions;
}

let jobIdCounter = 0;

/**
 * Generate a collision-resistant job id (`job-<ts>-<counter>-<rand>`).
 *
 * Previously process-local counters alone (`job-<ts>-<n>`) collided whenever
 * two processes started in the same millisecond — corrupting the shared map.
 * The random suffix makes ids unique across processes.
 */
export const newJobId = (): string => `job-${Date.now()}-${++jobIdCounter}-${randomToken(6)}`;

/** The reserved key holding the whole serialized job map. */
const JOBS_KEY = "__jobs";

const DEFAULT_MAX_COMPLETED = 1000;

/** Rehydrate the job map from a store read (`null`/missing → empty map). */
const jobsFromRaw = (raw: unknown): Map<string, StoredJob> => {
  const jobs = new Map<string, StoredJob>();
  if (raw == null || typeof raw !== "object") return jobs;
  for (const [id, job] of Object.entries(raw as Record<string, unknown>)) {
    if (job && typeof job === "object" && typeof (job as StoredJob).id === "string") {
      jobs.set(id, job as StoredJob);
    }
  }
  return jobs;
};

/**
 * Apply retention bounds to a job map IN PLACE: drop entries older than
 * `maxAgeMs`, then keep only the newest `maxCompleted` finished jobs.
 * Returns the number of pruned entries.
 */
const pruneFinished = (
  jobs: Map<string, StoredJob>,
  retention: JobRetentionOptions | undefined,
  now: number,
): number => {
  const maxAgeMs = retention?.maxAgeMs;
  let maxCompleted = retention?.maxCompleted ?? DEFAULT_MAX_COMPLETED;
  let pruned = 0;
  if (maxAgeMs !== undefined && maxAgeMs > 0) {
    const cutoff = now - maxAgeMs;
    for (const [id, job] of jobs) {
      if ((job.status === "completed" || job.status === "failed") && job.createdAt < cutoff) {
        jobs.delete(id);
        pruned += 1;
      }
    }
  }
  if (maxCompleted < 0) maxCompleted = 0;
  // Never more finished jobs than total jobs — skip the build + sort while the
  // map is within the cap (prune runs on every mutation).
  if (jobs.size > maxCompleted) {
    const finished = [...jobs.values()]
      .filter((j) => j.status === "completed" || j.status === "failed")
      .sort((a, b) => b.createdAt - a.createdAt);
    for (const job of finished.slice(maxCompleted)) {
      jobs.delete(job.id);
      pruned += 1;
    }
  }
  return pruned;
};

/**
 * Wrap ANY {@link Store} driver as a {@link JobStore} — including ASYNC
 * drivers (Redis et al.). Mutations use the driver's atomic `update()` when
 * available and per-instance serialization otherwise, stamp owner tokens on
 * claim, verify them on completion, and apply retention pruning.
 *
 * @param store - The generic store driver backing this job store.
 * @param options - Retention tuning.
 * @returns A promise resolving to the job store (see {@link JobStore}).
 */
export const openStoreJobStore = async (
  store: Store,
  options: StoreJobStoreOptions = {},
): Promise<JobStore> => buildStoreJobStore(store, options);

/**
 * The single implementation behind both factories uses the driver's atomic
 * `update()` when available and per-instance serialization otherwise, stamps
 * owner tokens on claim, verifies them on bookkeeping, and prunes history per
 * retention. Cross-process isolation rests on the driver's transaction/CAS
 * implementation plus ownership leases; non-atomic custom stores are only
 * serialized within this instance.
 */
const buildStoreJobStore = (store: Store, options: StoreJobStoreOptions = {}): JobStore => {
  const retention = options.retention;

  // Fresh read of the CURRENT job map — the core multi-process fix: workers
  // no longer operate on a construction-time snapshot.
  const readJobs = async (): Promise<Map<string, StoredJob>> =>
    jobsFromRaw(await store.get(JOBS_KEY));

  const persist = (jobs: Map<string, StoredJob>, now: number): MaybePromise<void> => {
    pruneFinished(jobs, retention, now);
    return store.set(JOBS_KEY, Object.fromEntries(jobs));
  };

  /** Serialize a mutation behind the previous one's commit. */
  let mutationTail: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => MaybePromise<T>): Promise<T> => {
    const run = mutationTail.then(() => Promise.resolve().then(fn));
    // Keep the chain alive regardless of individual failures — the caller
    // still receives the rejection, but the slot is released.
    mutationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const mutate = <T>(fn: (jobs: Map<string, StoredJob>) => T): Promise<T> => {
    if (store.update) {
      let result: T;
      const updated = store.update(JOBS_KEY, (raw) => {
        const jobs = jobsFromRaw(raw);
        result = fn(jobs);
        pruneFinished(jobs, retention, Date.now());
        return Object.fromEntries(jobs);
      });
      return Promise.resolve(updated).then(() => result);
    }
    return serialize(async () => {
      const jobs = await readJobs();
      const result = fn(jobs);
      await persist(jobs, Date.now());
      return result;
    });
  };

  /**
   * Ownership guard with TS-friendly narrowing: returns the verified job or
   * `undefined` (missing job OR owned by a different token).
   */
  const verifyOwner = (
    job: StoredJob | undefined,
    owner: string | undefined,
  ): StoredJob | undefined => {
    if (!job) return undefined;
    if (owner === undefined) return job; // legacy caller / no ownership check
    return job.leaseOwner === owner ? job : undefined;
  };

  return {
    enqueue(job) {
      return mutate((jobs) => {
        jobs.set(job.id, job);
      });
    },

    claim(limit, leaseMs, now = Date.now()) {
      return mutate((jobs) => {
        const due = [...jobs.values()]
          .filter((job) => job.status === "queued" && job.runAt <= now)
          .sort((a, b) => a.runAt - b.runAt)
          .slice(0, Math.max(0, limit));
        for (const job of due) {
          job.status = "running";
          job.leaseUntil = now + leaseMs;
          job.leaseOwner = randomToken(12);
        }
        return due.map((job) => ({ ...job }));
      });
    },

    claimOne(id, leaseMs, now = Date.now()) {
      return mutate((jobs) => {
        const job = jobs.get(id);
        if (job?.status !== "queued" || job.runAt > now) return null;
        job.status = "running";
        job.leaseUntil = now + leaseMs;
        job.leaseOwner = randomToken(12);
        return { ...job };
      });
    },

    complete(id, completionOptions) {
      return mutate((jobs) => {
        const job = verifyOwner(jobs.get(id), completionOptions?.owner);
        if (!job) return;
        job.status = "completed";
        delete job.leaseUntil;
        delete job.leaseOwner;
      });
    },

    fail(id, error, retryAt, completionOptions) {
      return mutate((jobs) => {
        const job = verifyOwner(jobs.get(id), completionOptions?.owner);
        if (!job) return;
        job.attempts += 1;
        // Clipped + credential-masked: driver errors can echo connection
        // strings or request data, and `lastError` sits in the persisted
        // job map the dashboard renders.
        job.lastError = redactLogText(errorMessage(error), 500);
        delete job.leaseUntil;
        job.status = retryAt === undefined ? "failed" : "queued";
        if (retryAt !== undefined) job.runAt = retryAt;
        delete job.leaseOwner;
      });
    },

    heartbeat(id, until, completionOptions) {
      return mutate((jobs) => {
        const job = verifyOwner(jobs.get(id), completionOptions?.owner);
        if (job?.status === "running") job.leaseUntil = until;
      });
    },

    releaseExpired(now = Date.now()) {
      return mutate((jobs) => {
        let released = 0;
        for (const job of jobs.values()) {
          if (job.status === "running" && (job.leaseUntil ?? 0) < now) {
            job.status = "queued";
            delete job.leaseUntil;
            delete job.leaseOwner;
            released += 1;
          }
        }
        return released;
      });
    },

    async list() {
      const jobs = await readJobs();
      return [...jobs.values()].map((job) => ({ ...job }));
    },

    async close() {
      await store.close?.();
    },
  };
};

/**
 * Synchronous variant of {@link openStoreJobStore} for SYNC-capable drivers
 * (memory/file/sqlite). Kept for backward compatibility — new code should
 * prefer {@link openStoreJobStore}, which also accepts async drivers (Redis).
 * Behavior is IDENTICAL (fresh read-modify-write per op); the only difference
 * is that this factory throws on async drivers instead of awaiting them.
 *
 * @throws TypeError when the store's initial read is asynchronous.
 */
export const createStoreJobStore = (store: Store, options: StoreJobStoreOptions = {}): JobStore => {
  if (store.get(JOBS_KEY) instanceof Promise) {
    throw new TypeError(
      "createStoreJobStore requires a store with synchronous reads (memory/file/sqlite); " +
        "use `await openStoreJobStore(store)` for async drivers (Redis et al).",
    );
  }
  return buildStoreJobStore(store, options);
};

/** JSON-lines file store — portable across Bun and Node. */
export const createFileJobStore = (dir: string, options: StoreJobStoreOptions = {}): JobStore =>
  createStoreJobStore(createFileStore(dir, { file: "jobs.jsonl" }), options);

/**
 * SQLite-backed store via `bun:sqlite` (WAL mode + busy timeout — see the
 * sqlite driver). Returns `null` when the module is unavailable (e.g. running
 * on Node without the polyfill) so callers can fall back to the file store.
 */
export const createSqliteJobStore = async (
  file = ":memory:",
  options: StoreJobStoreOptions = {},
): Promise<JobStore | null> => {
  const store = await createSqliteStore(file, {
    table: "jobs",
    keyColumn: "id",
    valueColumn: "data",
  });
  return store ? openStoreJobStore(store, options) : null;
};
