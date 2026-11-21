/**
 * @fileoverview Post-link repair for lazy init-block ordering.
 *
 * The linked server artifact wraps deferred modules in Bun's lazy
 * `var init_x = __esm(async () => { ... })` blocks (laziness is triggered by
 * any dynamic `import()` in the graph — the native addon loader has several).
 * Bun emits `await` edges for most async children, but has an ordering bug
 * in deep re-export chains: an async parent block can CALL an async child
 * block bare (observed: the core barrel fired `init_plugins()` without
 * awaiting, so a plugin factory that reads a module-level binding executed
 * before the child block assigned it — the compiled server crashed at boot).
 *
 * This pass rewrites every bare `init_child();` statement inside an async
 * parent block to `await init_child();` when the child is itself an async
 * block. Awaiting a sync-completing block is a no-op, so the transform only
 * ever ADDS ordering. Edges inside a dependency cycle keep their bare calls:
 * awaiting every side of a cycle would deadlock at boot (the bare re-entry
 * is absorbed by the `__esm` run-once memo, which is the classic ESM cycle
 * behavior and provably finishes).
 *
 * The scanner is string/template/comment/regex aware: Bun's output embeds
 * large template literals (debugbar client JS) and regexes with braces, and
 * the pass must run on minified output too, where everything lives on few
 * lines and a line-oriented heuristic would misfire.
 */

import { readFileSync, writeFileSync } from "node:fs";
import type { CompilerContext } from "../types";

const INIT_DECL_RE =
  /var (init_[A-Za-z0-9_$]+)\s*=\s*__esm\((async)?\s*\(\)\s*=>\s*\{/g;
const INIT_CALL_RE = /init_[A-Za-z0-9_$]+\(\);/g;

interface BlockSpan {
  name: string;
  /** Offset of the first character INSIDE the block body (after `{`). */
  bodyStart: number;
  /** Offset one past the block's closing `}`. */
  bodyEnd: number;
  async: boolean;
}

/** `/` starts a regex after these tokens; after an identifier/number/closer it is division. */
const isRegexPosition = (prev: string): boolean =>
  prev === "" || "(,=:[!&|?{};+-*%~^<>".includes(prev);

/**
 * Scan `code` from `start` (inside code state — the caller matched a `{`)
 * to the matching closing brace, skipping string/template/comment/regex
 * literals. Template `${ … }` interpolations re-enter code state one level
 * deeper. Returns the offset of the matching `}`, or -1 when unbalanced.
 */
export const skipToMatchingBrace = (code: string, start: number): number => {
  let depth = 1;
  let i = start;
  let state: "code" | "sq" | "dq" | "template" | "lineComment" | "blockComment" | "regex" =
    "code";
  // Template-literal nesting: `${` suspends the template and re-enters code
  // state one level deeper; the matching `}` returns to the template.
  const templateStack: number[] = [];
  // For regex-vs-division: the last meaningful character outside literals.
  let lastMeaningful = "";

  while (i < code.length) {
    const ch = code[i]!;
    const next = code[i + 1] ?? "";
    if (state === "code") {
      if (ch === "'") {
        state = "sq";
      } else if (ch === '"') {
        state = "dq";
      } else if (ch === "`") {
        state = "template";
      } else if (ch === "/" && next === "/") {
        state = "lineComment";
        i += 1;
      } else if (ch === "/" && next === "*") {
        state = "blockComment";
        i += 1;
      } else if (ch === "/" && isRegexPosition(lastMeaningful)) {
        state = "regex";
      } else if (ch === "{") {
        depth += 1;
        lastMeaningful = ch;
      } else if (ch === "}") {
        depth -= 1;
        if (templateStack.length > 0 && depth === templateStack[templateStack.length - 1]) {
          // This brace closes a template interpolation, not a block.
          templateStack.pop();
          state = "template";
        } else if (depth === 0) {
          return i;
        } else {
          lastMeaningful = ch;
        }
      } else if (!/\s/.test(ch)) {
        lastMeaningful = ch;
      }
    } else if (state === "sq") {
      if (ch === "\\") i += 1;
      else if (ch === "'") state = "code";
    } else if (state === "dq") {
      if (ch === "\\") i += 1;
      else if (ch === '"') state = "code";
    } else if (state === "template") {
      if (ch === "\\") i += 1;
      else if (ch === "`") state = "code";
      else if (ch === "$" && next === "{") {
        templateStack.push(depth);
        depth += 1;
        state = "code";
        lastMeaningful = "";
        i += 1;
      }
    } else if (state === "lineComment") {
      if (ch === "\n") state = "code";
    } else if (state === "blockComment") {
      if (ch === "*" && next === "/") {
        state = "code";
        i += 1;
      }
    } else if (state === "regex") {
      if (ch === "\\") i += 1;
      else if (ch === "[") {
        // Character class: skip it wholesale (a `/` inside does not close).
        i += 1;
        while (i < code.length && code[i] !== "]") {
          if (code[i] === "\\") i += 1;
          i += 1;
        }
      } else if (ch === "/") {
        state = "code";
        lastMeaningful = ")";
      }
    }
    i += 1;
  }
  return -1;
};

const edgeKey = (parent: string, child: string): string => `${parent}\u0000${child}`;

/**
 * Await bare async-child calls inside async `__esm` init blocks. Returns the
 * repaired code (unchanged when nothing needs repair) and the number of
 * inserted `await`s.
 */
export const fixLazyInitOrdering = (
  code: string,
  ctx?: Pick<CompilerContext, "logger">,
): { code: string; awaited: number } => {
  // Pass 1 — locate every `__esm` block span (declaration → matching brace).
  const blocks = new Map<string, BlockSpan>();
  const declRe = new RegExp(INIT_DECL_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = declRe.exec(code)) !== null) {
    const name = match[1]!;
    const bodyStart = match.index + match[0].length;
    const bodyEnd = skipToMatchingBrace(code, bodyStart);
    if (bodyEnd === -1) continue; // truncated input — leave untouched
    const isAsync = (match[2] ?? "").length > 0;
    blocks.set(name, { name, bodyStart, bodyEnd, async: isAsync });
    declRe.lastIndex = bodyEnd + 1; // continue scanning after this block
  }

  // Pass 2 — collect bare child calls inside ASYNC parents. A bare
  // STATEMENT is `init_x();` whose preceding meaningful character is a
  // statement boundary (`;` `{` `}` or the start of the block) — this must
  // NOT consume the separator, because in minified output the next
  // statement's separator sits behind lastIndex and would be unfindable
  // (the reason a separator-consuming regex missed every run but the
  // first). Excluded by the look-back: awaited calls (`t` of `await`),
  // argument positions (`(` `,` after a call), and member access (`.`).
  type Edge = { parent: string; child: string; start: number; end: number };
  const bare: Edge[] = [];
  for (const parent of blocks.values()) {
    if (!parent.async) continue;
    const callRe = new RegExp(INIT_CALL_RE.source, "g");
    let call: RegExpExecArray | null;
    while ((call = callRe.exec(code)) !== null) {
      if (call.index < parent.bodyStart || call.index + call[0].length > parent.bodyEnd) {
        continue;
      }
      const child = call[0].slice(0, -3);
      const childBlock = blocks.get(child);
      // Only await calls to ASYNC blocks; sync blocks are order-free, and
      // `await __promiseAll([...])` list entries end with `,` not `();`.
      if (!childBlock?.async || child === parent.name) continue;
      // Look back over whitespace to the last meaningful character.
      let cursor = call.index - 1;
      while (cursor >= 0 && /\s/.test(code[cursor]!)) cursor -= 1;
      const prev = cursor >= 0 ? code[cursor]! : "";
      if (prev === "" || prev === ";" || prev === "{" || prev === "}") {
        bare.push({
          parent: parent.name,
          child,
          start: call.index,
          end: call.index + call[0].length,
        });
      }
    }
  }
  if (bare.length === 0) return { code, awaited: 0 };

  // Pass 3 — cycle safety. Model the FINAL graph: awaited edges (already
  // present as `await init_x();` / `__promiseAll` entries, plus everything
  // this pass would add). Any bare edge whose parent and child land in the
  // same strongly-connected component participates in a cycle — await all
  // of an SCC's edges and boot deadlocks — so those stay bare.
  const awaitedEdges = new Set<string>();
  for (const block of blocks.values()) {
    if (!block.async) continue;
    const body = code.slice(block.bodyStart, block.bodyEnd);
    const awaitRe = /await\s+init_[A-Za-z0-9_$]+\(\)|__promiseAll\(\[/g;
    let region: RegExpExecArray | null;
    while ((region = awaitRe.exec(body)) !== null) {
      const regionEnd =
        region[0] === "__promiseAll(["
          ? body.indexOf("]);", region.index)
          : region.index + region[0].length;
      const scoped = body.slice(region.index, regionEnd === -1 ? undefined : regionEnd);
      const childRe = /init_[A-Za-z0-9_$]+\(\)/g;
      let childMatch: RegExpExecArray | null;
      while ((childMatch = childRe.exec(scoped)) !== null) {
        awaitedEdges.add(edgeKey(block.name, childMatch[0].replace("()", "")));
      }
    }
  }

  // Tarjan SCC over async blocks; adjacency = awaited + bare edges.
  const adj = new Map<string, string[]>();
  const addEdge = (from: string, to: string): void => {
    if (from === to) return;
    const list = adj.get(from) ?? [];
    if (!list.includes(to)) list.push(to);
    adj.set(from, list);
  };
  for (const key of awaitedEdges) {
    const [p, c] = key.split("\u0000");
    addEdge(p!, c!);
  }
  for (const edge of bare) addEdge(edge.parent, edge.child);

  const asyncNames = [...blocks.values()].filter((b) => b.async).map((b) => b.name);
  const sccOf = new Map<string, number>();
  {
    let index = 0;
    let component = 0;
    const stack: string[] = [];
    const onStack = new Set<string>();
    const indexOf = new Map<string, number>();
    const lowlink = new Map<string, number>();
    const dfs = (node: string): void => {
      indexOf.set(node, index);
      lowlink.set(node, index);
      index += 1;
      stack.push(node);
      onStack.add(node);
      for (const next of adj.get(node) ?? []) {
        if (!indexOf.has(next)) {
          dfs(next);
          lowlink.set(node, Math.min(lowlink.get(node)!, lowlink.get(next)!));
        } else if (onStack.has(next)) {
          lowlink.set(node, Math.min(lowlink.get(node)!, indexOf.get(next)!));
        }
      }
      if (lowlink.get(node) === indexOf.get(node)) {
        const scc = component;
        component += 1; // one id per popped component — sizes may coincide
        let popped: string;
        do {
          popped = stack.pop()!;
          onStack.delete(popped);
          sccOf.set(popped, scc);
        } while (popped !== node);
      }
    };
    for (const name of asyncNames) {
      if (!indexOf.has(name)) dfs(name);
    }
  }

  const applicable = bare.filter(
    (edge) =>
      sccOf.get(edge.parent) !== undefined &&
      sccOf.get(edge.child) !== undefined &&
      sccOf.get(edge.parent) !== sccOf.get(edge.child),
  );
  if (applicable.length === 0) return { code, awaited: 0 };

  // Pass 4 — apply from the END so earlier offsets stay valid.
  let repaired = code;
  for (const edge of [...applicable].sort((a, b) => b.start - a.start)) {
    repaired =
      repaired.slice(0, edge.start) +
      `await ${repaired.slice(edge.start, edge.end)}` +
      repaired.slice(edge.end);
  }

  if (ctx !== undefined) {
    ctx.logger.info(
      `init-order: awaited ${applicable.length} bare async init call(s) the bundler left unordered` +
        (bare.length > applicable.length
          ? ` (${bare.length - applicable.length} cycle edge(s) left bare to avoid deadlock)`
          : ""),
    );
  }
  return { code: repaired, awaited: applicable.length };
};

/**
 * Linked-artifact entry point: repair `outPath` in place when the bundler
 * left bare async init calls. No-op on artifacts without lazy init blocks.
 */
export const repairLazyInitOrdering = (
  outPath: string,
  ctx: CompilerContext,
): void => {
  let code: string;
  try {
    code = readFileSync(outPath, "utf8");
  } catch {
    return; // output missing — the link failure path already reported it
  }
  if (!code.includes("__esm")) return;
  const repaired = fixLazyInitOrdering(code, ctx);
  if (repaired.awaited > 0) {
    writeFileSync(outPath, repaired.code);
  }
};
