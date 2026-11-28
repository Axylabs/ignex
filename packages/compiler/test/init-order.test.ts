/**
 * @fileoverview The lazy-init ordering repair (phases/init-order.ts).
 *
 * Bun's bundler defers modules into `var init_x = __esm(async () => { … })`
 * blocks when the graph contains a dynamic `import()` (the native addon
 * loader has several), and has an ordering bug in deep re-export chains: an
 * async parent block can CALL an async child block bare, so consumers that
 * awaited the parent ran before the child assigned its module-level bindings
 * (observed as an AOT boot crash: `HEADER_NAME` undefined at factory time).
 *
 * These tests pin the repair: bare async children get awaited, sync children
 * and `__promiseAll` entries stay untouched, and edges that would close a
 * cycle stay bare (awaiting both sides of a cycle deadlocks at boot).
 */
import { describe, expect, it } from "vitest";
import { fixLazyInitOrdering } from "../src/phases/init-order";

const PRETTY_ASYNC_PARENT_BARE_ASYNC_CHILD = [
  "var init_headers = __esm(async () => {",
  "  await init_src2();",
  '  HEADER_SET = new Set(["connection"]);',
  "});",
  "",
  "var init_request_id = __esm(async () => {",
  "  await init_headers();",
  "  HEADER_NAME = /^[!#$%&'*+-.^_`|~0-9A-Za-z]+$/;",
  "});",
  "",
  "// core barrel — the buggy shape: async child called bare",
  "var init_plugins = __esm(async () => {",
  "  init_app_logger();",
  "  await __promiseAll([",
  "    init_compression(),",
  "    init_request_id()",
  "  ]);",
  "});",
  "",
  "var init_src3 = __esm(async () => {",
  "  init_types4();",
  "  init_plugins();",
  "  init_realtime();",
  "});",
  "",
  "// src/middleware/index.ts — the consumer that crashed",
  "await init_src3();",
  "var middleware = [requestId()];",
].join("\n");

describe("fixLazyInitOrdering", () => {
  it("awaits a bare async child call inside an async parent block", () => {
    const { code, awaited } = fixLazyInitOrdering(PRETTY_ASYNC_PARENT_BARE_ASYNC_CHILD);
    expect(awaited).toBe(1);
    expect(code).toContain("  await init_plugins();");
    // Everything else keeps its shape.
    expect(code).toContain("init_types4();");
    expect(code).toContain("init_realtime();");
    expect(code).toContain("await __promiseAll([");
    // The declaration and the consumer survive byte-identically.
    expect(code).toContain("var middleware = [requestId()];");
    expect(code).toContain("var init_request_id = __esm(async () => {");
  });

  it("leaves sync children and promiseAll entries untouched", () => {
    const code = [
      "var init_sync_child = __esm(() => {",
      "  SYNC_THING = 1;",
      "});",
      "var init_parent = __esm(async () => {",
      "  init_sync_child();",
      "  await __promiseAll([init_async_child()]);",
      "});",
      "var init_async_child = __esm(async () => {",
      "  await init_deep();",
      "});",
      "var init_deep = __esm(async () => {});",
    ].join("\n");
    const { code: repaired, awaited } = fixLazyInitOrdering(code);
    expect(awaited).toBe(0);
    expect(repaired).toBe(code);
  });

  it("handles minified output (single line, no spaces)", () => {
    const code =
      'var init_headers=__esm(async()=>{await init_src2();HEADER_SET=new Set(["c"]);});' +
      "var init_request_id=__esm(async()=>{await init_headers();HEADER_NAME=/^x$/;});" +
      "var init_plugins=__esm(async()=>{await __promiseAll([init_compression(),init_request_id()]);});" +
      "var init_src3=__esm(async()=>{init_types4();init_plugins();});" +
      "await init_src3();var middleware=[requestId()];";
    const { code: repaired, awaited } = fixLazyInitOrdering(code);
    expect(awaited).toBe(1);
    expect(repaired).toContain("await init_plugins();");
  });

  it("keeps cycle edges bare — awaiting both sides of a cycle deadlocks", () => {
    const code = [
      "var init_a = __esm(async () => {",
      "  init_b();",
      "});",
      "var init_b = __esm(async () => {",
      "  init_a();",
      "});",
    ].join("\n");
    const { code: repaired, awaited } = fixLazyInitOrdering(code);
    expect(awaited).toBe(0);
    expect(repaired).toBe(code);
  });

  it("does not await a block from inside itself", () => {
    const code = [
      "var init_self = __esm(async () => {",
      "  init_self();",
      "  WORK = 1;",
      "});",
    ].join("\n");
    const { code: repaired, awaited } = fixLazyInitOrdering(code);
    expect(awaited).toBe(0);
    expect(repaired).toBe(code);
  });

  it("is a no-op on artifacts without lazy init blocks", () => {
    const code = "console.log('flat bundle');\nvar x = 1;";
    const { code: repaired, awaited } = fixLazyInitOrdering(code);
    expect(awaited).toBe(0);
    expect(repaired).toBe(code);
  });

  it("does not misread braces inside strings, templates or regexes", () => {
    const code = [
      "var init_with_literals = __esm(async () => {",
      '  const s = "a { b }";',
      "  const t = `x{ y \x24{nested()} z`;".replace("nested()", "1+1"),
      "  const re = /\\{\\d{2,4}\\}/g;",
      "  await init_deep();",
      "});",
      "var init_deep = __esm(async () => {});",
      "var init_bare_caller = __esm(async () => {",
      "  init_with_literals();",
      "});",
    ].join("\n");
    const { code: repaired, awaited } = fixLazyInitOrdering(code);
    // Only the bare call to the ASYNC block is awaited.
    expect(awaited).toBe(1);
    expect(repaired).toContain("await init_with_literals();");
    expect(repaired).toContain("const re = /\\{\\d{2,4}\\}/g;");
  });
});
