/**
 * KT — DB activity aggregation ("what the app actually does to the database").
 * Part of the knowledge-transfer surface; see `kt.ts` for the assembly.
 */

import type { KnowledgeDbAction, RequestTrace } from "./types";

/** Collapse a SQL statement into a stable pattern: literals → `?`. */
const normalizeSql = (sql: string): string =>
  sql
    .replace(/'(?:[^']|'')*'/g, "?")
    .replace(/\b\d+(?:\.\d+)?\b/g, "?")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);

/** Leading SQL keyword, uppercased (`SELECT`, `INSERT`, …). */
const sqlActionOf = (sql: string): string => {
  const m =
    /^\s*(select|insert|update|delete|replace|create|alter|drop|truncate|begin|commit|rollback|pragma|with)\b/i.exec(
      sql,
    );
  return (m?.[1] ?? "SQL").toUpperCase();
};

/** First table referenced by FROM/INTO/UPDATE/JOIN/TABLE, when parseable. */
const sqlTableOf = (sql: string): string | null => {
  const m = /\b(?:from|into|update|join|table)\s+"?([a-zA-Z_][\w.$]*)"?/i.exec(sql);
  return m?.[1] ?? null;
};

/** Cap on distinct statements listed per route cell + actions kept overall. */
const MAX_DB_ACTIONS = 25;
const MAX_ROUTES_PER_ACTION = 6;

/**
 * Aggregate every `db` span across the retained traces into normalized
 * statement patterns with call counts, total time and the routes that ran
 * them. Pure — the trace store stays untouched.
 */
export const summarizeDbActivity = (traces: readonly RequestTrace[]): KnowledgeDbAction[] => {
  interface Group {
    action: string;
    table: string | null;
    statement: string;
    calls: number;
    totalMs: number;
    routes: Set<string>;
  }
  const groups = new Map<string, Group>();
  for (const trace of traces) {
    const route = trace.route || trace.path;
    for (const span of trace.spans) {
      if (span.kind !== "db") continue;
      const statement = normalizeSql(span.name);
      if (statement === "") continue;
      let group = groups.get(statement);
      if (!group) {
        group = {
          action: sqlActionOf(span.name),
          table: sqlTableOf(span.name),
          statement,
          calls: 0,
          totalMs: 0,
          routes: new Set(),
        };
        groups.set(statement, group);
      }
      group.calls += 1;
      group.totalMs += span.durationMs;
      if (group.routes.size < MAX_ROUTES_PER_ACTION) group.routes.add(route);
    }
  }
  return [...groups.values()]
    .sort((a, b) => b.calls - a.calls || b.totalMs - a.totalMs)
    .slice(0, MAX_DB_ACTIONS)
    .map((g) => ({
      action: g.action,
      table: g.table,
      statement: g.statement,
      calls: g.calls,
      totalMs: Math.round(g.totalMs * 10) / 10,
      routes: [...g.routes],
    }));
};
