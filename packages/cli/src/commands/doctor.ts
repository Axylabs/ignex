/**
 * @fileoverview `ignex doctor` — project health diagnostics.
 *
 * Reports runtime, native acceleration, config, routes directory, and compiled
 * server status. `--golive` runs the read-only production pre-flight instead
 * (see `utils/golive.ts`). Sets a non-zero exit code when blocking issues are
 * found (e.g. a missing routes directory), so it can gate CI or onboarding
 * scripts.
 */

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { EnvIssue } from "@ignex/core/env";
import { type ArgsDef, defineCommand, parseArgs } from "citty";
import { CONFIG_FILES, loadConfig } from "../utils/config.js";
import { resolveProjectRoot } from "../utils/discover-root.js";
import { checkProjectEnv } from "../utils/env-check.js";
import { parseEnvAssignments } from "../utils/env-fill.js";
import { exists, readTextFile } from "../utils/fs.js";
import {
  collectGoliveChecks,
  type GoliveItem,
  hasBlocking,
  renderGolive,
} from "../utils/golive.js";
import { error, success } from "../utils/logger.js";
import { nativeLabel, nativeStatus } from "../utils/native.js";
import { metaFor } from "./registry.js";

/** Diagnostics report for a project (see {@link collectDoctorReport}). */
export interface DoctorReport {
  /** Project root the report was collected for. */
  readonly root: string;
  /** True when bun blocks @ignex/castrum's lifecycle script (harmless —
   * prebuilt binaries; doctor surfaces the one-line explanation). */
  readonly castrumPostinstallBlocked: boolean;
  /** Runtime versions. */
  readonly runtime: {
    /** Bun version when running under Bun, else null. */
    readonly bun: string | null;
    /** Node.js version string. */
    readonly node: string;
  };
  /** Native acceleration status. */
  readonly native: {
    /** True when the Rust addon is loaded. */
    readonly available: boolean;
    /** Active execution backend ("castrum" | "js" | "unknown"). */
    readonly backend: string;
  };
  /** Detected config filename, or null when none is present. */
  readonly configFile: string | null;
  /** Routes directory status. */
  readonly routes: {
    /** Routes directory path (project-relative). */
    readonly dir: string;
    /** True when the directory exists. */
    readonly exists: boolean;
  };
  /** Compiled server entry status. */
  readonly server: {
    /** Server path relative to the project root. */
    readonly path: string;
    /** True when the compiled server file exists. */
    readonly exists: boolean;
  };
  /** Env-config validation status. */
  readonly env: {
    /** Env module path (project-relative), or null when absent. */
    readonly file: string | null;
    /** Validation issues (errors + warnings) from the project's env module. */
    readonly issues: readonly EnvIssue[];
  };
  /** Security posture. */
  readonly security: {
    /** True when app.config uses the scaffold's default session secret. */
    readonly defaultSecret: boolean;
  };
  /** Blocking problems found; empty when the project is healthy. */
  readonly issues: readonly string[];
}

/** Routes directory default when the config omits it (compiler parity). */
const DEFAULT_ROUTES_DIR = "src/routes";
/** Out directory default when the config omits it (compiler parity). */
const DEFAULT_OUT_DIR = ".ignex";
/** Out file default when the config omits it (compiler parity). */
const DEFAULT_OUT_FILE = "server.js";

/** Typed CLI surface shared by parsing and usage rendering. */
const argsDef = {
  root: { type: "string", valueHint: "dir", description: "Project root" },
  golive: {
    type: "boolean",
    description: "Run the go-live pre-flight checklist (read-only)",
  },
  probe: {
    type: "boolean",
    description: "Probe GET /health during --golive (--no-probe to skip)",
  },
} satisfies ArgsDef;

/**
 * Collect a doctor report for the project at `--root` (or via walk-up
 * discovery, or cwd). Never throws; problems are surfaced as report issues.
 *
 * @param args - Raw CLI args (`--root <dir>`).
 * @returns The structured health report.
 */
export async function collectDoctorReport(args: string[]): Promise<DoctorReport> {
  const parsed = parseArgs<typeof argsDef>(args, argsDef);
  const root = await resolveProjectRoot(parsed.root);
  const issues: string[] = [];

  const config = await loadConfig(root);

  let configFile: string | null = null;
  for (const file of CONFIG_FILES) {
    if (await exists(join(root, file))) {
      configFile = file;
      break;
    }
  }

  const routesDir = typeof config.routesDir === "string" ? config.routesDir : DEFAULT_ROUTES_DIR;
  const routesExists = await exists(join(root, routesDir));
  if (!routesExists) issues.push(`routes directory not found: ${routesDir}`);

  const outDir = typeof config.outDir === "string" ? config.outDir : DEFAULT_OUT_DIR;
  const outFile = typeof config.outFile === "string" ? config.outFile : DEFAULT_OUT_FILE;
  const serverPath = join(outDir, outFile);
  const serverExists = await exists(join(root, serverPath));
  if (!serverExists) issues.push(`no compiled server at ${serverPath} — run \`ignex build\``);

  const env = await checkProjectEnv(root);
  for (const issue of env.issues) {
    if (issue.severity === "error") issues.push(`env: ${issue.key}: ${issue.message}`);
  }

  // A dev-default session secret (`|| "dev-secret-change-me"` in older
  // scaffolds; the current scaffold's `env.SESSION_SECRET || devSessionSecret()`
  // shape) is fine for local dev but a production footgun — block BOTH shapes
  // when the PROJECT's .env says NODE_ENV=production (not when the doctor
  // process happens to run in prod).
  const appConfigPath = join(root, "src", "app.config.ts");
  const appConfig = (await exists(appConfigPath)) ? await readTextFile(appConfigPath) : "";
  const defaultSecret =
    appConfig.includes("dev-secret-change-me") || appConfig.includes("devSessionSecret(");
  const envPath = join(root, ".env");
  const projectIsProd =
    (await exists(envPath)) &&
    parseEnvAssignments((await readTextFile(envPath)).replace(/\r\n/g, "\n").split("\n")).get(
      "NODE_ENV",
    ) === "production";
  if (projectIsProd && defaultSecret) {
    issues.push(
      "security: app.config uses the default session secret — set SESSION_SECRET before deploying",
    );
  }

  const native = await nativeStatus();
  const castrumPostinstallBlocked = detectBlockedCastrumPostinstall(root);

  return {
    root,
    castrumPostinstallBlocked,
    runtime: {
      bun: process.versions.bun ?? null,
      node: process.version,
    },
    native,
    configFile,
    routes: { dir: routesDir, exists: routesExists },
    server: { path: serverPath, exists: serverExists },
    env,
    security: { defaultSecret },
    issues,
  };
}

/**
 * Render a doctor report as printable lines (one per check).
 *
 * @param report - The report to render.
 * @returns Human-readable lines; the final line summarizes any issues.
 */
/**
 * Best-effort detection of bun's blocked-postinstall state for the castrum
 * addon: `bun install` blocks lifecycle scripts of untrusted dependencies by
 * default, and newcomers reasonably ask whether the warning matters. The
 * addon ships prebuilt binaries, so the answer is "harmless" — doctor says so
 * with the one-line fix. Never throws (no bun, offline, exotic setups: skip).
 */
export function detectBlockedCastrumPostinstall(root: string): boolean {
  try {
    const out = execFileSync("bun", ["pm", "untrusted"], { cwd: root, encoding: "utf8" });
    return /@ignex\/castrum/.test(out);
  } catch {
    return false;
  }
}

export function renderDoctor(report: DoctorReport): string[] {
  const runtime = report.runtime.bun ? `bun ${report.runtime.bun}` : `node ${report.runtime.node}`;

  const lines: string[] = [];
  lines.push(`Doctor: ${report.root}`);
  lines.push(`Runtime: ${runtime}`);
  lines.push(`Native: ${nativeLabel(report.native)}`);
  if (report.castrumPostinstallBlocked) {
    lines.push(
      "  ℹ castrum postinstall blocked by bun (harmless — prebuilt binaries). Trust it with: bun pm trust @ignex/castrum",
    );
  }
  lines.push(`Config: ${report.configFile ?? "none (compiler defaults)"}`);
  lines.push(`Routes: ${report.routes.dir} ${report.routes.exists ? "✔" : "✖ missing"}`);
  lines.push(
    `Server: ${report.server.path} ${report.server.exists ? "✔" : "not built — run `ignex build`"}`,
  );
  const envErrors = report.env.issues.filter((i) => i.severity === "error");
  const envWarnings = report.env.issues.filter((i) => i.severity === "warning");
  if (report.env.file) {
    lines.push(
      `Env: ${report.env.file} ${envErrors.length > 0 ? `✖ ${envErrors.length} error(s)` : envWarnings.length > 0 ? `⚠ ${envWarnings.length} warning(s)` : "✔"}`,
    );
    for (const warning of envWarnings) {
      lines.push(`  ⚠ ${warning.key}: ${warning.message}`);
    }
  } else {
    lines.push("Env: none (no src/config/env.ts)");
  }
  lines.push(
    report.security.defaultSecret
      ? "Security: ⚠ default session secret — set SESSION_SECRET (required in production)"
      : "Security: ✔",
  );
  if (report.issues.length > 0) {
    lines.push(`${report.issues.length} problem(s) found`);
  } else {
    lines.push("All checks passed");
  }
  return lines;
}

/**
 * `ignex doctor` — check project health and print the report.
 */
const doctorCmd = defineCommand({
  meta: metaFor("doctor"),
  args: argsDef,
  async run(ctx) {
    await runDoctor(ctx.rawArgs);
  },
});

export default doctorCmd;

/**
 * Run `ignex doctor`: print the report (or the `--golive` pre-flight
 * checklist) and set a non-zero exit code when blocking issues are found.
 *
 * @param args - Raw CLI args forwarded to {@link collectDoctorReport}.
 */
export async function runDoctor(args: string[]): Promise<void> {
  const parsed = parseArgs<typeof argsDef>(args, argsDef);

  if (parsed.golive) {
    const root = await resolveProjectRoot(parsed.root);
    const items: readonly GoliveItem[] = await collectGoliveChecks({
      root,
      probe: parsed.probe !== false,
    });
    for (const line of renderGolive(items)) {
      console.log(line);
    }
    if (hasBlocking(items)) {
      process.exitCode = 1;
      return;
    }
    success("Go-live pre-flight passed");
    return;
  }

  const report = await collectDoctorReport(args);

  for (const line of renderDoctor(report)) {
    console.log(line);
  }

  if (report.issues.length > 0) {
    for (const issue of report.issues) {
      error(issue);
    }
    process.exitCode = 1;
    return;
  }

  success("Project is healthy");
}
