/**
 * @fileoverview Codegen: WebSocket route emission.
 */

import type { RouteIR } from "../../../types";
import { methodHandlerName, wsHandlerImportName } from "../identifiers";
import type { CodegenState } from "../state";

/** Emit the upgrade handshake for a WS route (a normal GET upgrade). */
export const emitWsRoute = (state: CodegenState, route: RouteIR): void => {
  // Cross-origin upgrade enforcement runs FIRST: `denyWSUpgrade` reads the
  // route's own origin options off its `wsHandler` (attached by
  // `createWSHandler`) and returns the 403 Response when the Origin header
  // is cross-site or (by default) missing. Fail-closed — see WSOriginOptions.
  state.usedCore.add("denyWSUpgrade");
  // WebSocket route: upgrade the request (a normal GET handshake), recording
  // the route path on the socket (`ws.data.__route`) so the server's single
  // `websocket` handler can dispatch open/message/close to the RIGHT route's
  // `wsHandler` when the app has more than one WS route.
  state.functions.push(`function ${methodHandlerName(route)}(req, params, server) {
  const originDenied = denyWSUpgrade(req, ${wsHandlerImportName(route)});
  if (originDenied) return originDenied;
  const upgraded = server.upgrade(req, { data: { __route: ${JSON.stringify(route.source.path)} } });
  if (!upgraded) return new Response("Upgrade failed", { status: 400 });
}`);
};
