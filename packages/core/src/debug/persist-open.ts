/**
 * Observatory open — load `bun:sqlite`, create + tighten the database file's
 * permissions, apply the schema. Returns `null` when SQLite is unavailable or
 * the file cannot be opened: the app is never taken down by its own debugger.
 */

import type { BunSqliteDatabase, loadBunSqlite } from "../platform/sqlite";
import { applySchema } from "./persist-schema";

/**
 * Open (and migrate) the observatory database at `path`.
 *
 * The observatory holds request traces (URLs, bodies) and logs —
 * operator-private by definition — so the parent directory and the file are
 * best-effort tightened to 0700/0600; a failure (Windows, exotic mounts)
 * never takes the app down.
 *
 * @returns A WAL-mode database handle, or `null` when `bun:sqlite` is
 * unavailable or the file cannot be opened (`status().available === false`).
 */
export const openObservatorySqlite = async (
  loadSqlite: typeof loadBunSqlite,
  path: string,
): Promise<BunSqliteDatabase | null> => {
  const Database = await loadSqlite();
  if (!Database) return null;
  try {
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (dir && path !== ":memory:") {
      const fs = await import("node:fs");
      fs.mkdirSync(dir, { recursive: true });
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
    return db;
  } catch {
    return null;
  }
};
