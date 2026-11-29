/**
 * Verify the `novaPlugin` end-to-end against the REAL `@ignex/nova` package
 * under plain Bun — where `bun:ffi` and the nova addon are available
 * (vitest workers do not expose `bun:ffi`, so the unit tests in
 * `packages/core/test/nova-plugin.test.ts` inject a fake loader instead).
 *
 * Covers the framework lifecycle, auth claims, immediate topic/group calls,
 * hardened option forwarding, binary inbound dispatch, broadcast output, and
 * the fail-closed refusal of an anonymous upgrade.
 * Usage: bun scripts/verify-nova-plugin.ts
 */

import {
  continueHook,
  createApp,
  type HookFn,
  novaAuthFromHook,
  novaPlugin,
  setUser,
} from "@ignex/core";
import { createClient } from "@ignex/nova/client";

// A real auth hook on the standard contract. The bridge hands the hook a
// Map-backed `state`, and the user must be recorded through `setUser` (what
// `jwtAuth`/`bearerAuth` do) — a plain `ctx.state = {...}` write is invisible
// to it and the upgrade is refused 401. Browser WebSockets cannot send an
// Authorization header, so the credential travels in the query string.
const tokenHook: HookFn = (ctx) => {
  if (new URL(ctx.req.url).searchParams.get("token") === "t1") {
    setUser(ctx, { sub: "u-1", groups: ["testers"] });
  }
  return continueHook(ctx);
};

const nova = novaPlugin({
  port: 0,
  path: "/ws",
  inbound: ["quote"],
  maxConnections: 8,
  maxMessageSize: 64 * 1024,
  maxRpcInFlight: 8,
  rateLimit: { messagesPerSecond: 1000, burst: 100 },
  resume: { historySize: 64, ttlMs: 5000 },
  authorizeTopic: (topic) => topic === "prices",
  authorizeGroup: (group) => group === "testers" || group === "immediate-group",
  authenticate: novaAuthFromHook(tokenHook),
});

const app = createApp({
  plugins: [nova],
  handler: () => new Response("ok"),
});

const withTimeout = <T>(p: Promise<T>, ms: number, label: string): Promise<T> =>
  Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms),
    ),
  ]);

const waitUntil = async (predicate: () => boolean, label: string): Promise<void> => {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(10);
  }
};

try {
  await app.init();
  const server = nova.server;
  if (server === null) throw new Error("novaPlugin did not expose a server after init");
  const real = server as unknown as {
    on(name: string, handler: (payload: unknown) => void): void;
    publish(name: string, payload: unknown): void;
    topics(): string[];
    groupMembers(group: string): string[];
  };
  console.log(`[verify-nova] nova server up on ws://localhost:${server.port}/ws`);

  real.on("quote", () => {
    real.publish("trade", {
      symbol: "AAPL",
      price: 180.5,
      volume: 10,
      side: "buy",
      ts: Date.now(),
    });
  });

  const client = createClient(`ws://localhost:${server.port}/ws?token=t1`);
  const receivedTrade = new Promise<void>((resolve) => {
    client.on("trade", () => resolve());
  });
  const opened = new Promise<void>((resolve, reject) => {
    client.onStatus((status) => {
      if (status === "connected") resolve();
      if (status === "disconnected" || status === "closed") reject(new Error(`client ${status}`));
    });
  });

  // These calls intentionally happen before the socket opens. Nova must retain
  // desired membership and apply it from its onopen handler.
  client.connect();
  client.subscribe("prices");
  client.joinGroup("immediate-group");
  await withTimeout(opened, 5000, "client connect");
  await waitUntil(() => real.topics().includes("prices"), "immediate topic subscription");
  await waitUntil(
    () => real.groupMembers("immediate-group").includes(client.clientId),
    "immediate group membership",
  );

  client.send("quote", {
    symbol: "AAPL",
    bid: 180.1,
    ask: 180.2,
    bidSize: 100,
    askSize: 200,
    ts: Date.now(),
  });

  await withTimeout(receivedTrade, 5000, "server echo trade");
  console.log("[verify-nova] immediate membership + binary echo — OK");

  // Fail-closed: a REAL anonymous WebSocket handshake must never reach `open`.
  // (A plain `fetch` cannot test this — the server answers an incomplete
  // handshake with 400 whether or not auth would have passed.) No verdict
  // inside the window fails the gate too: silence is not a refusal.
  const anonymousOpened = await new Promise<boolean>((resolve, reject) => {
    const socket = new WebSocket(`ws://localhost:${server.port}/ws`);
    const verdict = (accepted: boolean): void => {
      clearTimeout(timer);
      socket.close();
      resolve(accepted);
    };
    const timer = setTimeout(
      () => reject(new Error("timed out waiting for the anonymous upgrade verdict")),
      5000,
    );
    socket.onopen = () => verdict(true);
    socket.onclose = () => verdict(false);
  });
  if (anonymousOpened) throw new Error("anonymous upgrade was accepted");
  console.log("[verify-nova] anonymous upgrade refused (fail-closed)");

  client.close();
  await app.stop({ stopDeadlineMs: 2000 });
  console.log("[verify-nova] OK — real @ignex/nova integration verified.");
  process.exit(0);
} catch (error) {
  console.error("[verify-nova] error:", error);
  try {
    await app.stop({ stopDeadlineMs: 1000 });
  } catch {
    // best-effort cleanup
  }
  process.exit(1);
}
