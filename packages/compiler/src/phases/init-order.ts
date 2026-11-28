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

const INIT_DECL_RE = /var (init_[A-Za-z0-9_$]+)\s*=\s*__esm\((async)?\s*\(\)\s*=>\s*\{/g;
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
type ScanState = "code" | "sq" | "dq" | "template" | "lineComment" | "blockComment" | "regex";

/** Mutable scan position — the per-state steppers advance it in place. */
interface ScanCursor {
  i: number;
  depth: number;
  /** Last meaningful character outside literals (regex-vs-division disambiguation). */
  lastMeaningful: string;
}

/**
 * One code-state character: string/template/regex/comment openers move the
 * state machine; braces move the depth (with template-interpolation pops);
 * anything else non-whitespace becomes the new "last meaningful" char.
 * Returns the matching `}` offset when depth reaches zero, else the next
 * state.
 */
const stepCodeState = (
  cursor: ScanCursor,
  ch: string,
  next: string,
  templateStack: number[],
): ScanState | number => {
  if (ch === "'") return "sq";
  if (ch === '"') return "dq";
  if (ch === "`") return "template";
  if (ch === "/" && next === "/") {
    cursor.i += 1;
    return "lineComment";
  }
  if (ch === "/" && next === "*") {
    cursor.i += 1;
    return "blockComment";
  }
  if (ch === "/" && isRegexPosition(cursor.lastMeaningful)) return "regex";
  if (ch === "{") {
    cursor.depth += 1;
    cursor.lastMeaningful = ch;
    return "code";
  }
  if (ch === "}") {
    cursor.depth -= 1;
    if (templateStack.length > 0 && cursor.depth === templateStack[templateStack.length - 1]) {
      // This brace closes a template interpolation, not a block.
      templateStack.pop();
      return "template";
    }
    if (cursor.depth === 0) return cursor.i;
    cursor.lastMeaningful = ch;
    return "code";
  }
  if (!/\s/.test(ch)) cursor.lastMeaningful = ch;
  return "code";
};

/** Single- or double-quoted string: a backslash escapes the next character.
 * `state` is the quoted state we are IN (the continue value). */
const stepQuoted = (
  code: string,
  cursor: ScanCursor,
  quote: string,
  state: ScanState,
): ScanState => {
  const ch = code[cursor.i] ?? "";
  if (ch === "\\") {
    cursor.i += 1;
  } else if (ch === quote) {
    return "code";
  }
  return state;
};

/** Template literal: escapes skip; `${` re-enters code state one level deeper. */
const stepTemplate = (
  code: string,
  cursor: ScanCursor,
  next: string,
  templateStack: number[],
): ScanState => {
  const ch = code[cursor.i] ?? "";
  if (ch === "\\") cursor.i += 1;
  else if (ch === "`") return "code";
  else if (ch === "$" && next === "{") {
    templateStack.push(cursor.depth);
    cursor.depth += 1;
    cursor.lastMeaningful = "";
    cursor.i += 1;
    return "code";
  }
  return "template";
};

/** Regex literal: escapes skip; character classes are skipped wholesale. */
const stepRegex = (code: string, cursor: ScanCursor): ScanState => {
  const ch = code[cursor.i] ?? "";
  if (ch === "\\") cursor.i += 1;
  else if (ch === "[") {
    // Character class: skip it wholesale (a `/` inside does not close).
    cursor.i += 1;
    while (cursor.i < code.length && (code[cursor.i] ?? "") !== "]") {
      if ((code[cursor.i] ?? "") === "\\") cursor.i += 1;
      cursor.i += 1;
    }
  } else if (ch === "/") {
    cursor.lastMeaningful = ")";
    return "code";
  }
  return "regex";
};

/**
 * Scan `code` from `start` (inside code state — the caller matched a `{`)
 * to the matching closing brace, skipping string/template/comment/regex
 * literals. Template `${ … }` interpolations re-enter code state one level
 * deeper. Returns the offset of the matching `}`, or -1 when unbalanced.
 */
export const skipToMatchingBrace = (code: string, start: number): number => {
  const cursor: ScanCursor = { i: start, depth: 1, lastMeaningful: "" };
  // Template-literal nesting: `${` suspends the template and re-enters code
  // state one level deeper; the matching `}` returns to the template.
  const templateStack: number[] = [];
  let state: ScanState = "code";
  while (cursor.i < code.length) {
    const ch = code[cursor.i] ?? "";
    const next = code[cursor.i + 1] ?? "";
    let stepped: ScanState | number = state;
    switch (state) {
      case "code":
        stepped = stepCodeState(cursor, ch, next, templateStack);
        break;
      case "sq":
        stepped = stepQuoted(code, cursor, "'", state);
        break;
      case "dq":
        stepped = stepQuoted(code, cursor, '"', state);
        break;
      case "template":
        stepped = stepTemplate(code, cursor, next, templateStack);
        break;
      case "lineComment":
        if (ch === "\n") state = "code";
        break;
      case "blockComment":
        if (ch === "*" && next === "/") {
          state = "code";
          cursor.i += 1;
        }
        break;
      case "regex":
        stepped = stepRegex(code, cursor);
        break;
    }
    if (typeof stepped === "number") return stepped;
    state = stepped;
    cursor.i += 1;
  }
  return -1;
};

const edgeKey = (parent: string, child: string): string => `${parent}\u0000${child}`;

/**
 * Await bare async-child calls inside async `__esm` init blocks. Returns the
 * repaired code (unchanged when nothing needs repair) and the number of
 * inserted `await`s.
 */
/** One bare `init_x();` call an async parent must await: parent/child names
 * plus the exact offsets to rewrite. */
interface BareEdge {
  parent: string;
  child: string;
  start: number;
  end: number;
}

/** Pass 1 — locate every `__esm` block span (declaration → matching brace). */
const collectBlocks = (code: string): Map<string, BlockSpan> => {
  const blocks = new Map<string, BlockSpan>();
  const declRe = new RegExp(INIT_DECL_RE.source, "g");
  for (;;) {
    const match = declRe.exec(code);
    if (match === null) break;
    const name = match[1] ?? "";
    const bodyStart = match.index + match[0].length;
    const bodyEnd = skipToMatchingBrace(code, bodyStart);
    if (bodyEnd === -1) continue; // truncated input — leave untouched
    const isAsync = (match[2] ?? "").length > 0;
    blocks.set(name, { name, bodyStart, bodyEnd, async: isAsync });
    declRe.lastIndex = bodyEnd + 1; // continue scanning after this block
  }
  return blocks;
};

/**
 * Pass 2 — collect bare child calls inside ASYNC parents. A bare STATEMENT
 * is `init_x();` whose preceding meaningful character is a statement
 * boundary (`;` `{` `}` or the start of the block) — this must NOT consume
 * the separator, because in minified output the next statement's separator
 * sits behind lastIndex and would be unfindable (the reason a
 * separator-consuming regex missed every run but the first). Excluded by the
 * look-back: awaited calls (`t` of `await`), argument positions (`(` `,`
 * after a call), and member access (`.`).
 */
/**
 * Classify ONE `init_x();` call site against its enclosing async parent:
 * a BARE statement edge when the preceding meaningful character is a
 * statement boundary (`;` `{` `}` or block start) — awaited calls (`t` of
 * `await`), argument positions (`(` `,`) and member access (`.`) all fail
 * the look-back.
 */
const bareStatementEdge = (
  code: string,
  blocks: Map<string, BlockSpan>,
  call: RegExpExecArray,
  parent: BlockSpan,
  child: string,
): BareEdge | null => {
  const childBlock = blocks.get(child);
  // Only await calls to ASYNC blocks; sync blocks are order-free, and
  // `await __promiseAll([...])` list entries end with `,` not `();`.
  if (!childBlock?.async || child === parent.name) return null;
  // Look back over whitespace to the last meaningful character.
  let cursor = call.index - 1;
  while (cursor >= 0 && /\s/.test(code[cursor] ?? "")) cursor -= 1;
  const prev = cursor >= 0 ? (code[cursor] ?? "") : "";
  if (prev !== "" && prev !== ";" && prev !== "{" && prev !== "}") return null;
  return { parent: parent.name, child, start: call.index, end: call.index + call[0].length };
};

const collectBareEdges = (code: string, blocks: Map<string, BlockSpan>): BareEdge[] => {
  const bare: BareEdge[] = [];
  for (const parent of blocks.values()) {
    if (!parent.async) continue;
    const callRe = new RegExp(INIT_CALL_RE.source, "g");
    for (;;) {
      const call = callRe.exec(code);
      if (call === null) break;
      if (call.index < parent.bodyStart || call.index + call[0].length > parent.bodyEnd) {
        continue;
      }
      const edge = bareStatementEdge(code, blocks, call, parent, call[0].slice(0, -3));
      if (edge !== null) bare.push(edge);
    }
  }
  return bare;
};

/** Pass 3a — the ALREADY-present await edges (`await init_x();` and
 * `__promiseAll([...])` list entries) inside async blocks. */
const collectAwaitedEdges = (code: string, blocks: Map<string, BlockSpan>): Set<string> => {
  const awaitedEdges = new Set<string>();
  for (const block of blocks.values()) {
    if (!block.async) continue;
    const body = code.slice(block.bodyStart, block.bodyEnd);
    const awaitRe = /await\s+init_[A-Za-z0-9_$]+\(\)|__promiseAll\(\[/g;
    for (;;) {
      const region = awaitRe.exec(body);
      if (region === null) break;
      const regionEnd =
        region[0] === "__promiseAll(["
          ? body.indexOf("]);", region.index)
          : region.index + region[0].length;
      const scoped = body.slice(region.index, regionEnd === -1 ? undefined : regionEnd);
      const childRe = /init_[A-Za-z0-9_$]+\(\)/g;
      for (;;) {
        const childMatch = childRe.exec(scoped);
        if (childMatch === null) break;
        awaitedEdges.add(edgeKey(block.name, childMatch[0].replace("()", "")));
      }
    }
  }
  return awaitedEdges;
};

/** Tarjan SCC over async blocks; adjacency = awaited + bare edges. Returns
 * node → component id. Any bare edge whose endpoints share a component
 * participates in a cycle — awaiting a cycle deadlocks boot — so those stay
 * bare. */
const buildSccMap = (
  bare: readonly BareEdge[],
  awaitedEdges: ReadonlySet<string>,
  asyncNames: readonly string[],
): Map<string, number> => {
  const sccOf = new Map<string, number>();
  const adj = new Map<string, string[]>();
  const addEdge = (from: string, to: string): void => {
    if (from === to) return;
    const list = adj.get(from) ?? [];
    if (!list.includes(to)) list.push(to);
    adj.set(from, list);
  };
  for (const key of awaitedEdges) {
    const [p, c] = key.split("\u0000");
    addEdge(p ?? "", c ?? "");
  }
  for (const edge of bare) addEdge(edge.parent, edge.child);

  let index = 0;
  let component = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const indexOf = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const popComponent = (root: string): void => {
    const scc = component;
    component += 1; // one id per popped component — sizes may coincide
    for (;;) {
      const popped = stack.pop();
      if (popped === undefined) break;
      onStack.delete(popped);
      sccOf.set(popped, scc);
      if (popped === root) break;
    }
  };
  const dfs = (node: string): void => {
    indexOf.set(node, index);
    lowlink.set(node, index);
    index += 1;
    stack.push(node);
    onStack.add(node);
    for (const next of adj.get(node) ?? []) {
      if (!indexOf.has(next)) {
        dfs(next);
        lowlink.set(node, Math.min(lowlink.get(node) ?? index, lowlink.get(next) ?? index));
      } else if (onStack.has(next)) {
        lowlink.set(node, Math.min(lowlink.get(node) ?? index, indexOf.get(next) ?? index));
      }
    }
    if ((lowlink.get(node) ?? index) === (indexOf.get(node) ?? -1)) popComponent(node);
  };
  for (const name of asyncNames) {
    if (!indexOf.has(name)) dfs(name);
  }
  return sccOf;
};

/**
 * Await bare async-child calls inside async `__esm` init blocks. Returns the
 * repaired code (unchanged when nothing needs repair) and the number of
 * inserted `await`s.
 */
export const fixLazyInitOrdering = (
  code: string,
  ctx?: Pick<CompilerContext, "logger">,
): { code: string; awaited: number } => {
  // Pass 1 — locate every `__esm` block span.
  const blocks = collectBlocks(code);
  // Pass 2 — bare child calls inside ASYNC parents.
  const bare = collectBareEdges(code, blocks);
  if (bare.length === 0) return { code, awaited: 0 };

  // Pass 3 — cycle safety over the FINAL graph: awaited edges (already
  // present + everything this pass would add). Any bare edge inside an SCC
  // stays bare — awaiting a cycle deadlocks boot.
  const awaitedEdges = collectAwaitedEdges(code, blocks);
  const asyncNames = [...blocks.values()].filter((b) => b.async).map((b) => b.name);
  const sccOf = buildSccMap(bare, awaitedEdges, asyncNames);

  const applicable = bare.filter((edge) => {
    const parentScc = sccOf.get(edge.parent);
    const childScc = sccOf.get(edge.child);
    return parentScc !== undefined && childScc !== undefined && parentScc !== childScc;
  });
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
export const repairLazyInitOrdering = (outPath: string, ctx: CompilerContext): void => {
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
