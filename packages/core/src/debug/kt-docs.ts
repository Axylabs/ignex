/**
 * KT — documentation inventory: scan the project's markdown docs so the
 * dashboard can link to what actually ships. Part of the knowledge-transfer
 * surface; see `kt.ts` for the assembly.
 */

import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { basename, PRUNED_DIRS } from "./kt-areas";
import type { KnowledgeDoc } from "./types";

const defaultDocsPaths = ["docs", "."];

/** Extract the doc title from its first `#` heading (falls back to file name). */
const titleFromMarkdown = (source: string, fallback: string): string => {
  for (const line of source.split("\n")) {
    const m = /^#\s+(.+?)\s*#*\s*$/.exec(line);
    if (m?.[1]) return m[1].slice(0, 120);
  }
  return fallback;
};

/** Collect markdown docs under one scan root (a `.md` file or a directory). */
const collectDocsUnderRoot = async (root: string, scanPath: string): Promise<KnowledgeDoc[]> => {
  const absScan = resolve(root, scanPath);
  const docs: KnowledgeDoc[] = [];
  // Display paths are relative to the app root when the doc lives inside it
  // (e.g. `docs/architecture.md`); outside roots keep their absolute path.
  const displayPathOf = (absFile: string): string => {
    const rel = relative(root, absFile);
    return (rel === "" || rel.startsWith("..") ? absFile : rel).split("\\").join("/");
  };
  const addDoc = async (absFile: string): Promise<void> => {
    try {
      const source = await readFile(absFile, "utf8");
      const base = basename(displayPathOf(absFile));
      docs.push({
        path: displayPathOf(absFile),
        title: titleFromMarkdown(source, base.replace(/\.md$/i, "")),
      });
    } catch {
      // unreadable doc — skip it, never break the KT page
    }
  };
  const stat = await readdir(absScan, { withFileTypes: true }).then(
    (entries) => ({ ok: true as const, entries }),
    () => ({ ok: false as const }),
  );
  if (!stat.ok) {
    // Not a directory — maybe it IS a markdown file.
    if (/\.md$/i.test(scanPath)) await addDoc(absScan);
    return docs;
  }
  for (const entry of stat.entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".") || PRUNED_DIRS.has(entry.name)) continue;
    if (entry.isFile() && /\.md$/i.test(entry.name)) {
      await addDoc(join(absScan, entry.name));
    } else if (entry.isDirectory()) {
      const sub = join(absScan, entry.name);
      let subEntries: Dirent[] = [];
      try {
        subEntries = await readdir(sub, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const subEntry of subEntries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (subEntry.isFile() && /\.md$/i.test(subEntry.name)) {
          await addDoc(join(sub, subEntry.name));
        }
      }
    }
  }
  return docs;
};

/**
 * Scan the configured roots for markdown docs and return a deduped inventory
 * (`README.md` first, then alphabetical), capped at `limit` entries (default 40 —
 * the KT sidebar cap).
 */
export const scanDocsInventory = async (
  root: string,
  paths?: readonly string[],
  limit = 40,
): Promise<KnowledgeDoc[]> => {
  const seen = new Set<string>();
  const docs: KnowledgeDoc[] = [];
  for (const scanPath of paths?.length ? paths : defaultDocsPaths) {
    for (const doc of await collectDocsUnderRoot(root, scanPath)) {
      if (seen.has(doc.path)) continue;
      seen.add(doc.path);
      docs.push(doc);
    }
  }
  return docs
    .sort((a, b) => {
      const readme = (p: string) => (basename(p).toLowerCase() === "readme.md" ? 0 : 1);
      return readme(a.path) - readme(b.path) || a.path.localeCompare(b.path);
    })
    .slice(0, limit);
};

/** Full inventory without the display cap — the Docs panel read gate reads only these. */
export const listAllDocs = (root: string, paths?: readonly string[]): Promise<KnowledgeDoc[]> =>
  scanDocsInventory(root, paths, 10_000);
