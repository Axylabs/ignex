/**
 * @fileoverview Optional dependency externalization for the linker.
 */

const OPTIONAL_EXTERNALS: ReadonlySet<string> = new Set([
  "castrum",
  "ioredis",
  "nodemailer",
  "flatbuffers",
  "@ignex/nova",
]);

/** True only for documented optional integration packages. */
export const isOptionalExternal = (specifier: string): boolean =>
  OPTIONAL_EXTERNALS.has(specifier) ||
  specifier.startsWith("@opentelemetry/") ||
  specifier.startsWith("@ignex/nova/");

/**
 * Optional peers whose ABSENCE is a normal configuration, not a warning:
 * core imports `@ignex/nova/*` lazily and only when the realtime/rpc feature
 * actually runs, so a scaffold without `@ignex/nova` installed used to print
 * `IGN_LINK_FAILED: Unresolved package externalized` on EVERY boot — an
 * alarming red herring on day one. They are still added to `external` so the
 * runtime lazy import resolves (or no-ops) on its own. Everything else
 * (castrum, ioredis, nodemailer, …) keeps its warning: the app referenced it,
 * and a missing real dependency deserves the heads-up.
 */
export const isSilentlyAbsentOptional = (specifier: string): boolean =>
  specifier === "@ignex/nova" || specifier.startsWith("@ignex/nova/");

/** Extract unresolvable bare specifiers without hiding missing app dependencies. */
export const unresolvedSpecifiers = (logs: readonly { message?: string }[]): string[] => {
  const out = new Set<string>();
  for (const log of logs) {
    const match = /Could not resolve:\s+"([^"]+)"/.exec(log.message ?? "");
    if (match?.[1] && !match[1].startsWith(".") && !match[1].startsWith("/")) {
      out.add(match[1]);
    }
  }
  return [...out];
};
