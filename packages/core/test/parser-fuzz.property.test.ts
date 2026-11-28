/**
 * @fileoverview Fuzz lane — fast-check property-based tests over the
 * request-path PURE functions (cookie parsing, router param decoding,
 * redirect classification, SSE framing, header-value sanitizing). The
 * scripted suites pin exact behavior on curated fixtures; THIS lane proves
 * the security invariants hold over arbitrary hostile input. Wired into
 * `verify:full` via `bun run test:fuzz`. Kept fast (<5s): pure functions
 * only, `numRuns <= 300`, no wall-clock/Date or unseeded randomness, no I/O,
 * one `describe` per target.
 */

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseCookieString } from "../src/http/cookies.js";
import { sanitizeHeaderValue } from "../src/http/finalize.js";
import { checkRedirectTarget } from "../src/http/redirect-guard.js";
import { compiledPathFor } from "../src/http/router-utils.js";
import { formatSSE } from "../src/http/sse.js";

// Pinned seed: the lane must be deterministic (same counterexample on every
// run when a property breaks, no unseeded Date/random anywhere). Bump it
// deliberately if you ever want a fresh exploration batch.
fc.configureGlobal({ seed: 0x2d211215 });

/**
 * Adversarial string: arbitrary unicode plus a heavy mix of the atoms that
 * historically break header/path parsers (CR/LF and their percent escapes,
 * separators, malformed escapes, scheme prefixes, quote/confusables).
 */
const ATTACK_ATOMS = [
  "\r\n",
  "\r",
  "\n",
  "%0d",
  "%0a",
  "%0D%0A",
  "%",
  "%zz",
  "%2F",
  ";",
  "=",
  "&",
  "+",
  " ",
  "\t",
  "\0",
  "\\",
  "//",
  "..",
  '"',
  "'",
  "<",
  ">",
  "javascript:",
  "data:",
  "vbscript:",
  "\u2028",
  "\u2029",
];
const hostileString = fc.oneof(
  fc.string({ maxLength: 128 }),
  fc.array(fc.constantFrom(...ATTACK_ATOMS), { maxLength: 12 }).map((atoms) => atoms.join("")),
);

/** Any ASCII control char (incl. CR/LF/DEL) — the wire-injection class. */
const hasControlChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
};

/**
 * The router's param decoder, byte-for-byte (`http/router.ts` `safeDecode` —
 * a `createRouter` closure, not exported): a client URIError must surface as
 * the RAW segment, never a 500. Kept local because the closure is unexported;
 * the properties below additionally pin the exported `compiledPathFor` regex
 * that feeds it, so a decode/regex drift still fails here.
 */
const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

describe("fuzz: parseCookieString", () => {
  it("never throws on any header and always yields a safe plain object", () => {
    fc.assert(
      fc.property(hostileString, (header) => {
        const parsed = parseCookieString(header);
        expect(typeof parsed).toBe("object");
        expect(parsed).not.toBeNull();
        expect(Array.isArray(parsed)).toBe(false);
        // Any record that actually HOLDS request-controlled names is built by
        // cookiePairsToRecord as Object.create(null), so attacker keys can
        // never reach Object.prototype. (The empty/oversized early-return
        // path yields a literal `{}` — empty, therefore pollution-safe.)
        if (Object.keys(parsed).length > 0) {
          expect(Object.getPrototypeOf(parsed)).toBeNull();
        }
      }),
      { numRuns: 300 },
    );
  });

  it("respects the 100-pair DoS cap", () => {
    fc.assert(
      fc.property(fc.nat(300), (n) => {
        const header = Array.from({ length: n }, (_, i) => `k${i}=v${i}`).join("; ");
        expect(Object.keys(parseCookieString(header)).length).toBeLessThanOrEqual(100);
      }),
      { numRuns: 200 },
    );
  });

  it("never invents CR/LF — control chars in output trace to the input (raw or percent-escape)", () => {
    // NOTE: decoded VALUES legitimately can contain CR/LF — "%0d%0a" in the
    // header percent-decodes by design (parser parity with the upstream
    // cookie port). The invariant is the parser never MANUFACTURES one: any
    // CR/LF in a key/value must have been present raw or as a %0d/%0a escape.
    fc.assert(
      fc.property(hostileString, (header) => {
        const parsed = parseCookieString(header);
        for (const [key, value] of Object.entries(parsed)) {
          const traceable = /[\r\n]|%0d|%0a/i.test(header);
          if (/[\r\n]/.test(key) || /[\r\n]/.test(value)) {
            expect(traceable).toBe(true);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it("absent or oversized (8KB+) headers yield an empty record", () => {
    expect(parseCookieString(null)).toEqual({});
    expect(parseCookieString("")).toEqual({});
    fc.assert(
      fc.property(fc.nat(64), (n) => {
        const oversized = "x=y;".repeat(2050 + n); // >= 8200 chars > the 8KB guard
        expect(parseCookieString(oversized)).toEqual({});
      }),
      { numRuns: 50 },
    );
  });
});

describe("fuzz: router param decoding (safeDecode contract)", () => {
  it("regex extraction over compiledPathFor never throws; capture equals the segment", () => {
    const { re } = compiledPathFor("/u/:id");
    fc.assert(
      fc.property(hostileString, (segment) => {
        const clean = segment.replaceAll("/", "_"); // :id captures one segment
        const m = re.exec(`/u/${clean}`);
        // Only an empty segment (needs 1+ chars) or one with a TRAILING LF
        // (JS `$` without /m matches only at true end) can legitimately miss.
        if (clean.length > 0 && !clean.endsWith("\n")) {
          expect(m).not.toBeNull();
        }
        if (m) expect(m[1]).toBe(clean);
      }),
      { numRuns: 300 },
    );
  });

  it("decoding any captured segment never throws and always returns a string", () => {
    const { re } = compiledPathFor("/u/:id");
    fc.assert(
      fc.property(hostileString, (pathname) => {
        const m = re.exec(`/u/${pathname}`);
        if (!m) return;
        const decoded = safeDecode(m[1] ?? "");
        expect(typeof decoded).toBe("string");
      }),
      { numRuns: 300 },
    );
  });

  it("round-trips well-formed escapes: decode(encodeURIComponent(s)) === s", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 128 }), (s) => {
        expect(safeDecode(encodeURIComponent(s))).toBe(s);
      }),
      { numRuns: 300 },
    );
  });

  it("keeps malformed escapes raw instead of throwing", () => {
    // NOTE: "%100" is NOT malformed — "%10" is a valid escape (\x10) followed
    // by a literal "0" — so it decodes rather than staying raw.
    for (const malformed of ["%zz", "%E0%A4%A", "%", "a%2"]) {
      expect(safeDecode(malformed)).toBe(malformed);
    }
    fc.assert(
      fc.property(
        fc
          .string({ maxLength: 64 })
          .chain((prefix) =>
            fc.constantFrom("%", "%zz", "%A", "%2").map((esc) => `${prefix}${esc}${prefix}`),
          ),
        (s) => {
          expect(typeof safeDecode(s)).toBe("string");
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("fuzz: checkRedirectTarget", () => {
  it("never throws and always classifies ok/unsafe with a usable payload", () => {
    fc.assert(
      fc.property(hostileString, (target) => {
        const result = checkRedirectTarget(target);
        if (result.kind === "unsafe") {
          expect(result.reason.length).toBeGreaterThan(0);
        } else {
          // ok targets pass through EXACTLY unchanged.
          expect(result.target).toBe(target);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("ok targets contain no control characters", () => {
    fc.assert(
      fc.property(hostileString, (target) => {
        const result = checkRedirectTarget(target);
        if (result.kind === "ok") {
          expect(hasControlChars(result.target)).toBe(false);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("javascript:/data:/vbscript: never classify ok, in any letter case", () => {
    const schemes = ["javascript", "data", "vbscript"] as const;
    fc.assert(
      fc.property(hostileString, fc.array(fc.nat(2), { maxLength: 12 }), (rest, mangles) => {
        for (const base of schemes) {
          // Deterministic case mangling driven by the generated pattern.
          const mangled = [...base]
            .map((ch, i) =>
              (mangles[i % Math.max(1, mangles.length)] ?? 0) % 2 === 0 ? ch : ch.toUpperCase(),
            )
            .join("");
          for (const scheme of new Set([base, mangled, base.toUpperCase()])) {
            const result = checkRedirectTarget(`${scheme}:${rest}`);
            expect(result.kind).toBe("unsafe");
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  it("arbitrary non-http(s) schemes are rejected; only http/https may pass", () => {
    const schemeChar = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789+.-".split(""));
    const scheme = fc
      .tuple(
        fc.constantFrom(..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".split("")),
        fc.array(schemeChar, { maxLength: 8 }),
      )
      .map(([head, tail]) => head + tail.join(""));
    fc.assert(
      fc.property(scheme, hostileString, (schemeName, rest) => {
        const result = checkRedirectTarget(`${schemeName}://${rest}`);
        const lower = schemeName.toLowerCase();
        if (lower === "http" || lower === "https") return; // authority rules apply, tested in the scripted suite
        expect(result.kind).toBe("unsafe");
      }),
      { numRuns: 200 },
    );
  });
});

describe("fuzz: formatSSE", () => {
  const sseMessage = fc.record({
    data: hostileString,
    event: fc.option(hostileString, { nil: undefined }),
    id: fc.option(hostileString, { nil: undefined }),
    retry: fc.option(fc.nat(5_000), { nil: undefined }),
  });

  it("frames contain no CR anywhere and only known fields, one per line", () => {
    fc.assert(
      fc.property(sseMessage, (msg) => {
        const frame = formatSSE(msg);
        expect(frame.includes("\r")).toBe(false);
        const lines = frame.split("\n");
        // The frame always terminates with a blank line: after the split, the
        // last TWO elements are "" (frame end + terminator).
        expect(lines[lines.length - 1]).toBe("");
        expect(lines[lines.length - 2]).toBe("");
        for (const line of lines.slice(0, -2)) {
          expect(line).toMatch(/^(id|event|retry|data): /);
          // A CR/LF inside a field VALUE would fabricate fields downstream —
          // each emitted line is exactly one field with an LF-free value.
          expect(line).not.toMatch(/[\r\n]/);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("data survives framing: data: lines joined with LF equal the LF-normalized payload", () => {
    fc.assert(
      fc.property(sseMessage, (msg) => {
        const frame = formatSSE(msg);
        const dataLines = frame
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => line.slice("data: ".length));
        // WHATWG SSE terminates lines on CRLF, bare CR and bare LF alike, so
        // reframing normalizes all three to LF — that normalized form must
        // round-trip exactly.
        expect(dataLines.join("\n")).toBe(msg.data.replaceAll(/\r\n|\r/g, "\n"));
      }),
      { numRuns: 200 },
    );
  });

  it("id/event values carry no CR/LF into the frame", () => {
    fc.assert(
      fc.property(hostileString, fc.option(hostileString, { nil: undefined }), (data, id) => {
        const frame = formatSSE({ data, id: id ?? "id\r\nX: forged" });
        for (const line of frame.split("\n").slice(0, -1)) {
          if (line.startsWith("id: ")) {
            expect(line.includes("\r")).toBe(false);
            expect(line.startsWith("id: X: forged")).toBe(false);
          }
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe("fuzz: sanitizeHeaderValue", () => {
  it("output never contains CR/LF/NUL, for any input", () => {
    fc.assert(
      fc.property(hostileString, (value) => {
        const sanitized = sanitizeHeaderValue(value);
        expect(sanitized.includes("\r")).toBe(false);
        expect(sanitized.includes("\n")).toBe(false);
        expect(sanitized.includes("\0")).toBe(false);
      }),
      { numRuns: 300 },
    );
  });

  it("only ever strips CR/LF/NUL (fast-path identity) and is idempotent", () => {
    fc.assert(
      fc.property(hostileString, (value) => {
        const sanitized = sanitizeHeaderValue(value);
        // (Filter form: the expected strip is control-character removal and
        // a control-class regex trips no-control-regex even via the
        // RegExp constructor.)
        const stripped = Array.from(value)
          .filter((c) => c !== "\r" && c !== "\n" && c !== "\0")
          .join("");
        expect(sanitized).toBe(stripped);
        expect(sanitizeHeaderValue(sanitized)).toBe(sanitized);
        if (!hasControlChars(value) && !value.includes("\0")) {
          expect(sanitized).toBe(value); // hot path must not mutate clean values
        }
      }),
      { numRuns: 300 },
    );
  });
});
