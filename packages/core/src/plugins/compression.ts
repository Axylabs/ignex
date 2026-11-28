/**
 * @fileoverview Compression plugin — Bun 1.4 edition.
 *
 * Adds Brotli when available. When the Rust addon is loaded, gzip AND brotli
 * compress in Rust (buffered — the body is already fully materialized at that
 * point); the streaming `CompressionStream` path remains the fallback
 * (deflate, or native unavailable / compression failure).
 */

import { brotliCompress, gzipCompress, gzipCompressAsync, isNativeAvailable } from "@ignex/native";
import { etagWithEncoding, isCompressible, negotiateEncoding } from "../data/content-encoding";
import type { IgnexContext } from "../http/context";
import { appendVary } from "../http/headers";
import type { IgnexPlugin } from "../lifecycle/plugin";

/** Options for {@link compression}. */
export interface CompressionOptions {
  threshold?: number;
  filter?: (contentType: string) => boolean;
  /** Use the Rust gzip path for buffered bodies (default `true`). */
  native?: boolean;
  /**
   * Offload gzip compression of LARGE buffered bodies to the native task pool
   * (default `false`) so a multi-hundred-ms compression does not stall the JS
   * event loop. Ignored when `native` is `false`, for brotli (no off-thread
   * brotli-compress op exists), and below {@link OFFLOAD_MIN_BYTES}. The served
   * bytes decompress identically to the synchronous path.
   */
  offload?: boolean;
}

/**
 * Bodies below this size compress too fast to amortize a task-pool round trip,
 * so {@link CompressionOptions.offload} only engages above it.
 */
const OFFLOAD_MIN_BYTES = 64 * 1024;

/** Runtime CompressionStream ctor — lib.dom's CompressionFormat enum lacks "br". */
type CompressionStreamCtor = new (format: CompressionFormat | "br") => CompressionStream;

const compressionStreamCtor = (): CompressionStreamCtor | undefined => {
  const CS = globalThis.CompressionStream;
  return typeof CS === "function" ? (CS as CompressionStreamCtor) : undefined;
};

let supportsBrotli = false;

try {
  const CS = compressionStreamCtor();

  if (typeof CS !== "undefined") {
    new CS("br");
    supportsBrotli = true;
  }
} catch {
  supportsBrotli = false;
}

/**
 * Response compression plugin (Brotli when available, gzip via Rust when the
 * addon is loaded, `CompressionStream` fallback otherwise).
 *
 * @param options - Size threshold, content-type filter, native toggle.
 * @returns The compression plugin.
 */
export const compression = (options: CompressionOptions = {}): IgnexPlugin => {
  const { threshold = 1024, filter = isCompressible, native = true, offload = false } = options;

  // Negotiation order is fixed per process — hoist both variants out of the
  // request path (the previous per-request literal allocated on every
  // response, including the vast majority that skip compression entirely).
  const supported = supportsBrotli ? ["br", "gzip", "deflate"] : ["gzip", "deflate"];

  return {
    name: "compression",

    onResponse(ctx, response) {
      // Sync fast path: decide whether compression applies WITHOUT buffering
      // the body. The common case (no accept-encoding, tiny body, filtered
      // type, already encoded) returns `null` synchronously — no Promise, no
      // microtask — so this hook is a plain sync return (runHooks only awaits
      // actual Promises).
      const encoding = planEncoding(ctx, response, threshold, filter, supported);
      if (!encoding) return response;
      return compressResponse(response, encoding, threshold, native, offload);
    },
  };
};

interface CompressPlan {
  response: Response;
  headers: Headers;
  body: Uint8Array<ArrayBuffer>;
  encoding: string;
}

/** Sync: negotiate the encoding and decide whether compression applies. */
function planEncoding(
  ctx: IgnexContext,
  response: Response,
  threshold: number,
  filter: (contentType: string) => boolean,
  supported: string[],
): string | null {
  if (!response.body) return null;
  if (response.headers.get("content-encoding")) return null;

  const contentType = response.headers.get("content-type") || "";
  if (!filter(contentType)) return null;

  const contentLength = Number(response.headers.get("content-length") || "0");
  if (contentLength && contentLength < threshold) return null;

  return negotiateEncoding(ctx.headers.get("accept-encoding") || "", supported);
}

const serveUncompressed = (
  body: Uint8Array<ArrayBuffer>,
  response: Response,
  headers: Headers,
): Response => {
  headers.delete("content-encoding");
  headers.set("content-length", String(body.byteLength));
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

const serveCompressed = (body: BodyInit, response: Response, headers: Headers): Response =>
  new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });

/**
 * Async compression path (only reached when compression actually applies):
 * build the headers, then — for known-length bodies — buffer once for the
 * REAL size (tiny responses are skipped) and gzip via Rust / CompressionStream.
 * Bodies WITHOUT a `content-length` (streams of unknown size, e.g. proxied
 * responses or generator-driven endpoints) are compressed INCREMENTALLY via
 * `CompressionStream` piping: never buffered whole (an unbounded stream would
 * otherwise hang the response and grow memory without bound).
 */
async function compressResponse(
  response: Response,
  encoding: string,
  threshold: number,
  native: boolean,
  offload: boolean,
): Promise<Response> {
  const headers = new Headers(response.headers);
  headers.set("content-encoding", encoding);
  headers.delete("content-length");
  appendVary(headers, "Accept-Encoding");

  // A compressed body is a distinct representation: suffix the ETag so
  // caches keep compressed/uncompressed variants separate (RFC 7232).
  const etag = headers.get("etag");
  if (etag) headers.set("etag", etagWithEncoding(etag, encoding));

  const contentLength = Number(response.headers.get("content-length") || "0");

  // Unknown-size stream: incremental compression, bounded memory. The Rust
  // gzip op needs the full input, so streams use CompressionStream only.
  if (!contentLength) {
    const CS = compressionStreamCtor();
    if (CS === undefined || !response.body) return response;
    return serveCompressed(
      response.body.pipeThrough(new CS(encoding as CompressionFormat | "br")),
      response,
      headers,
    );
  }

  // Buffer the body ONCE so the REAL size is known and tiny responses are
  // skipped — compressing a 36-byte body is pure waste (the re-wrap +
  // gzip path dominates the response cost). This also lets us emit an
  // accurate content-length (Bun does not set one automatically).
  let body: Uint8Array<ArrayBuffer>;
  try {
    body = new Uint8Array(await response.arrayBuffer());
  } catch {
    return response;
  }

  if (body.byteLength < threshold) {
    return serveUncompressed(body, response, headers);
  }

  // Rust fast path (buffered) for gzip AND brotli: the body is already fully
  // in memory here, so streaming it through `CompressionStream` (async chunked
  // Web streams) is pure overhead when the addon can compress synchronously.
  // If compression fails we serve the same bytes uncompressed.
  if (native && isNativeAvailable()) {
    if (encoding === "gzip") {
      return compressNativeGzip({ response, headers, body, encoding }, serveUncompressed, offload);
    }
    if (encoding === "br") {
      try {
        // Fresh Rust allocation: response-safe by construction (the plain
        // Uint8Array typing is a BodyInit variance false-negative, not a
        // runtime risk).
        const compressed = brotliCompress(body) as BodyInit;
        headers.set("content-length", String((compressed as Uint8Array).byteLength));
        return serveCompressed(compressed, response, headers);
      } catch {
        // fall through to the CompressionStream path
      }
    }
  }

  const CS = compressionStreamCtor();
  if (CS === undefined) {
    return response;
  }

  // Streaming compression over the already-buffered bytes.
  const bodyStream = new Response(body).body;
  if (!bodyStream) {
    return response;
  }
  const compressed = bodyStream.pipeThrough(new CS(encoding as CompressionFormat | "br"));
  return serveCompressed(compressed, response, headers);
}

/** Rust gzip fast path; serves the bytes uncompressed if compression fails. */
async function compressNativeGzip(
  plan: CompressPlan,
  serveUncompressed: (
    body: Uint8Array<ArrayBuffer>,
    response: Response,
    headers: Headers,
  ) => Response,
  offload: boolean,
): Promise<Response> {
  const { body, response, headers } = plan;
  try {
    // Large bodies can be handed to the native task pool so the JS event loop
    // stays free; everything else stays on the synchronous Rust path (a pool
    // round trip is not worth it for a sub-millisecond compression).
    // Fresh allocations on every path (see the brotli note above): the plain
    // Uint8Array typing is a BodyInit variance false-negative.
    const compressed: BodyInit =
      offload && body.byteLength >= OFFLOAD_MIN_BYTES
        ? ((await gzipCompressAsync(body)) as BodyInit)
        : (gzipCompress(body) as BodyInit);
    if (compressed instanceof Uint8Array) {
      headers.set("content-length", String(compressed.byteLength));
    }
    return new Response(compressed, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch {
    return serveUncompressed(body, response, headers);
  }
}
