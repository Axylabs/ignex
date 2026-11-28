/**
 * @fileoverview `ignex dev` — watch-mode dev server (Bun.serve + reload).
 */
import { type ChildProcess, spawn as spawnProcess, spawnSync } from "node:child_process";
import { type FSWatcher, watch } from "node:fs";
import { relative, resolve } from "node:path";
import { type ArgsDef, defineCommand, parseArgs } from "citty";
import { buildProject, findServerEntry, writeBuildErrorMarker } from "../utils/compiler.js";
import { CONFIG_FILES, loadConfig } from "../utils/config.js";
import { isEnvFile, isValidPort, shouldIgnore } from "../utils/dev.js";
import { resolveProjectRoot } from "../utils/discover-root.js";
import { checkProjectEnv, reportEnvCheck } from "../utils/env-check.js";
import { error, formatError, info, step, success, warn } from "../utils/logger.js";
import { nativeLabel, nativeStatus } from "../utils/native.js";
import { openBrowser, waitForServer } from "../utils/open.js";
import { findPortOwner, killPortOwner } from "../utils/port.js";
import { isInteractiveTTY, PromptCancelError, promptConfirm } from "../utils/prompt.js";
import { detectRuntime } from "../utils/runtime.js";
import { metaFor } from "./registry.js";

/** Debounce window for rebuilds triggered by file events (ms). */
const REBUILD_DEBOUNCE_MS = 120;
/** Grace window after a spawn during which `.env` events are ignored — the
 * child's own bootstrap (auth key generation) writes `.env` at boot. */
const ENV_RESTART_GRACE_MS = 3_000;
/** Consecutive crash restarts before giving up and waiting for a file change. */
const MAX_CRASH_RESTARTS = 5;
/** Base delay for crash-restart backoff (doubled per attempt, capped at 5s). */
const CRASH_RESTART_BASE_MS = 250;
/** A server that stays up this long is considered healthy (resets the crash counter). */
const HEALTHY_THRESHOLD_MS = 2_000;

/** Raw CLI values forwarded to {@link buildProject}. */
type BuildArgs = Record<string, unknown>;

/** Send SIGTERM to the child's process group (taskkill on Windows). */
function killProcess(pid: number | undefined): void {
  if (process.platform === "win32") {
    if (pid) spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // noop
    }
  }
}

/** Runtime state + lifecycle for the `dev` command (build / watch / spawn). */
class DevServer {
  private readonly root: string;
  private readonly runtime: string;
  private readonly port: string;
  private readonly shouldSpawn: boolean;
  private readonly killPort: boolean;
  private readonly openOnReady: boolean;
  private readonly outDir: string;
  private readonly config: Awaited<ReturnType<typeof loadConfig>>;
  private readonly buildArgs: BuildArgs;
  private readonly watchers: FSWatcher[] = [];

  private child: ChildProcess | undefined;
  /** Monotonic-ish spawn age anchor: gates the `.env` restart path so the
   * child's own bootstrap writes (auth key bootstrap into `.env`) do not
   * immediately re-trigger it. */
  private childStartedAt = 0;
  /** Last successfully built server entry — the `.env` restart path respawns
   * this WITHOUT a rebuild (env never affects build output). */
  private lastEntry: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private crashRestartTimer: NodeJS.Timeout | undefined;
  private building = false;
  private pending = false;
  private stopping = false;
  private stoppingChild = false;
  private crashRestartAttempts = 0;
  private lastBuildFailed = false;
  /** `--open` fires once per dev session (first successful spawn). */
  private opened = false;

  constructor(opts: {
    root: string;
    runtime: string;
    port: string;
    shouldSpawn: boolean;
    killPort: boolean;
    openOnReady: boolean;
    outDir: string;
    config: Awaited<ReturnType<typeof loadConfig>>;
    buildArgs: BuildArgs;
  }) {
    this.root = opts.root;
    this.runtime = opts.runtime;
    this.port = opts.port;
    this.shouldSpawn = opts.shouldSpawn;
    this.killPort = opts.killPort;
    this.openOnReady = opts.openOnReady;
    this.outDir = opts.outDir;
    this.config = opts.config;
    this.buildArgs = opts.buildArgs;
  }

  /** Stable handler reference so {@link shutdown} can detach them. */
  private readonly onSignal = (): void => void this.shutdown();

  /** Install signal handlers, watch, and run the initial build. */
  async start(): Promise<void> {
    process.on("SIGINT", this.onSignal);
    process.on("SIGTERM", this.onSignal);

    // Attach watchers before the initial build so changes made during the first
    // (potentially slow) build are not missed.
    this.setupWatchers();

    const status = await nativeStatus();
    info(`Native: ${nativeLabel(status)}`);

    // Free the port up-front when another process is squatting on it, so the
    // first spawn doesn't crash into EADDRINUSE.
    await this.resolvePortConflict();

    await this.buildOnce();

    success(
      this.shouldSpawn
        ? "Watching for changes — press Ctrl+C to stop."
        : "Watching for changes (--no-spawn; no server process).",
    );
  }

  /**
   * When `port` is already held by another process, either kill it
   * (`--kill-port`), ask interactively, or warn and let the crash-restart
   * backoff handle it. Best-effort: no action when the port is free or the
   * platform can't inspect it.
   */
  private async resolvePortConflict(): Promise<void> {
    if (!this.shouldSpawn) return;
    const owner = findPortOwner(Number(this.port));
    if (!owner) return;

    const label = owner.command ? `${owner.command} (PID ${owner.pid})` : `PID ${owner.pid}`;
    const killAndReport = (): void => {
      if (killPortOwner(owner)) {
        success(`Killed ${label} — port ${this.port} is free.`);
      } else {
        warn(`Could not kill ${label}. The server may fail to start (use --kill-port).`);
      }
    };

    if (this.killPort) {
      warn(`Port ${this.port} is in use by ${label} — killing it (--kill-port).`);
      killAndReport();
      return;
    }

    if (isInteractiveTTY()) {
      try {
        const kill = await promptConfirm({
          message: `Port ${this.port} is in use by ${label}. Kill it and continue?`,
          initial: true,
        });
        if (kill) killAndReport();
        else warn(`Continuing with the port occupied — use --kill-port next time.`);
      } catch (err) {
        if (err instanceof PromptCancelError) warn("Skipped port check.");
        else throw err;
      }
      return;
    }

    warn(`Port ${this.port} is in use by ${label}. Run with --kill-port to free it automatically.`);
  }

  /**
   * Stop the current child and await its exit so the port is released before a
   * new server spawns (avoids the EADDRINUSE restart race). Falls back to
   * SIGKILL after 2s.
   */
  private async stopChild(): Promise<void> {
    const current = this.child;
    if (!current) return;

    // Already exited — nothing left to stop.
    if (current.exitCode !== null || current.signalCode !== null) {
      this.child = undefined;
      return;
    }

    this.stoppingChild = true;

    const exited = new Promise<void>((resolveExit) => {
      current.once("exit", () => resolveExit());
      const force = setTimeout(() => {
        try {
          current.kill("SIGKILL");
        } catch {
          // noop
        }
      }, 2_000);
      force.unref?.();
    });

    killProcess(current.pid);

    await exited.then(() => {
      this.stoppingChild = false;
      this.child = undefined;
    });
  }

  private startChild(entry: string): ChildProcess {
    step(`Starting ${relative(process.cwd(), entry)} with ${this.runtime}`);

    const spawned = spawnProcess(this.runtime, [entry], {
      stdio: "inherit",
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        PORT: String(this.port),
        NODE_ENV: "development",
        // The dev CLI already reported env advisories pre-flight (and owns
        // the rebuild loop) — the child must not repeat them at every boot.
        IGNEX_ENV_QUIET: "1",
      },
    });

    this.child = spawned;
    this.childStartedAt = Date.now();

    // A server that survives past the healthy threshold resets the crash
    // counter so a sustained runtime fault doesn't accumulate across restarts.
    const healthTimer = setTimeout(() => {
      this.crashRestartAttempts = 0;
    }, HEALTHY_THRESHOLD_MS);
    healthTimer.unref?.();

    spawned.on("exit", (code, signal) => {
      clearTimeout(healthTimer);
      if (this.child === spawned) this.child = undefined;

      // Intentional stop or no server process — never auto-restart.
      if (this.stopping || this.stoppingChild || !this.shouldSpawn) return;
      // Clean exit (code 0) — nothing to do.
      if (code === 0) return;

      // A crash whose cause is a HELD PORT (the classic: another instance is
      // still bound) must not burn the full restart budget — every retry
      // would print the whole boot-failure panel again. One clear message,
      // then wait for a file change like the give-up path.
      const squatter = findPortOwner(Number(this.port));
      if (squatter && squatter.pid !== spawned.pid) {
        const label = squatter.command
          ? `${squatter.command} (PID ${squatter.pid})`
          : `PID ${squatter.pid}`;
        warn(
          `Server exited (code=${code ?? "null"}) — port ${this.port} is held by ${label}. ` +
            `Not retrying (every retry would fail the same way). Free the port with ` +
            `"ignex dev --kill-port", then save a file to restart.`,
        );
        return;
      }

      this.crashRestartAttempts += 1;

      if (this.crashRestartAttempts > MAX_CRASH_RESTARTS) {
        warn(
          `Server exited (code=${code ?? "null"}, signal=${signal ?? "null"}). ` +
            `Giving up after ${MAX_CRASH_RESTARTS} rapid restarts — it may be crashing on ` +
            `boot. The error logged above says why. ` +
            `Waiting for a file change to retry (free a port with "ignex dev --kill-port").`,
        );
        return;
      }

      const delay = Math.min(CRASH_RESTART_BASE_MS * 2 ** (this.crashRestartAttempts - 1), 5_000);
      warn(
        `Server exited (code=${code ?? "null"}, signal=${signal ?? "null"}). ` +
          `Restarting in ${delay}ms (attempt ${this.crashRestartAttempts}/${MAX_CRASH_RESTARTS}).`,
      );

      this.crashRestartTimer = setTimeout(() => {
        if (this.stopping) return;
        this.child = this.startChild(entry);
      }, delay);
    });

    // A failed spawn (missing runtime binary, EACCES, missing entry) fires an
    // 'error' event on the ChildProcess, NOT 'exit'. Without a listener that
    // is an UNHANDLED event that crashes the dev process before the
    // crash-restart logic (keyed off 'exit') ever sees it. Route it through
    // the same backoff path. (For spawn failures Node does not also emit
    // 'exit', so the two handlers can't double-schedule.)
    spawned.on("error", (err) => {
      clearTimeout(healthTimer);
      if (this.child === spawned) this.child = undefined;
      if (this.stopping || this.stoppingChild || !this.shouldSpawn) return;

      this.crashRestartAttempts += 1;
      if (this.crashRestartAttempts > MAX_CRASH_RESTARTS) {
        warn(
          `Server failed to spawn (${err.message}). Giving up after ` +
            `${MAX_CRASH_RESTARTS} rapid attempts — it may be crashing on boot. ` +
            `Waiting for a file change to retry.`,
        );
        return;
      }

      const delay = Math.min(CRASH_RESTART_BASE_MS * 2 ** (this.crashRestartAttempts - 1), 5_000);
      warn(`Server failed to spawn (${err.message}). Restarting in ${delay}ms.`);

      this.crashRestartTimer = setTimeout(() => {
        if (this.stopping) return;
        this.child = this.startChild(entry);
      }, delay);
    });

    return spawned;
  }

  private async restart(entry: string): Promise<void> {
    await this.stopChild();
    this.child = this.startChild(entry);
  }

  private async buildOnce(): Promise<void> {
    if (this.building) {
      this.pending = true;
      return;
    }

    this.building = true;

    try {
      const outcome = await buildProject(this.root, this.buildArgs);
      const { opts } = outcome;
      const entry = await findServerEntry(this.root, opts);

      // Cache-hit + a live child = NOTHING changed in the emitted server (a
      // README edit, a db-sidecar touch that slipped the ignore list). The
      // old behavior restarted anyway — every irrelevant save bounced the
      // server and, fed by runtime-written files (SQLite WAL sidecars,
      // bootstrap `.env` writes), that became a permanent restart loop.
      // Startup (no child yet) and real rebuilds still (re)spawn.
      const unchanged = outcome.result.cached === true && this.child !== undefined;

      if (!entry) {
        warn("Could not locate generated server entry. Set outDir/output or run with --no-spawn.");
      } else if (!this.shouldSpawn) {
        // --no-spawn: nothing to restart.
      } else if (unchanged) {
        this.lastEntry = entry;
      } else {
        await this.restart(entry);
      }

      if (entry) this.lastEntry = entry;
      this.lastBuildFailed = false;
      this.crashRestartAttempts = 0;
      await writeBuildErrorMarker(this.outDir, null);
      success(
        unchanged
          ? "Build ok — no output changes, server keeps running"
          : "Build ok — server is up to date",
      );
      void this.maybeOpenBrowser();
    } catch (err) {
      this.lastBuildFailed = true;
      error(formatError(err));
      await writeBuildErrorMarker(this.outDir, formatError(err));
      warn(
        "Build failed — the running server (if any) is still serving the previous build. " +
          "Fix the error and save a file to rebuild.",
      );
    } finally {
      this.building = false;

      if (this.pending) {
        this.pending = false;
        await this.buildOnce();
      }
    }
  }

  /**
   * Restart the running child WITHOUT a rebuild — the `.env` path. Env file
   * contents never affect build output; the child reads them at boot, so a
   * respawn applies them. Ignored while the child is younger than
   * {@link ENV_RESTART_GRACE_MS}: the auth module's key bootstrap WRITES
   * `.env` at boot, and reacting to our own boot write would bounce the
   * server right after it started (the historic double-spawn).
   */
  private restartForEnv(): void {
    if (!this.shouldSpawn || !this.lastEntry) return;
    const age = Date.now() - this.childStartedAt;
    if (this.child !== undefined && age < ENV_RESTART_GRACE_MS) return;
    info(".env changed — restarting the server (no rebuild needed)");
    void this.restart(this.lastEntry);
  }

  /** Best-effort `--open`: probe the spawned server (http, then https for the
   * dev TLS certs) and hand the responding URL to the platform opener. Fires
   * once per session; never fails the dev loop. */
  private async maybeOpenBrowser(): Promise<void> {
    if (!this.openOnReady || this.opened || !this.shouldSpawn) return;
    this.opened = true;

    const base = `localhost:${this.port}`;
    const httpOk = await waitForServer(`http://${base}`);
    const url = httpOk ? `http://${base}` : `https://${base}`;
    if (httpOk || (await waitForServer(`https://${base}`))) {
      openBrowser(url);
      info(`Opened ${url} in your browser`);
    } else {
      warn(`--open: could not reach ${base} within the timeout — open it manually.`);
    }
  }

  private scheduleRebuild(): void {
    if (this.timer) clearTimeout(this.timer);

    this.timer = setTimeout(() => {
      void this.buildOnce();
    }, REBUILD_DEBOUNCE_MS);
  }

  private async shutdown(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;

    // Detach the signal handlers first: a signal arriving during teardown (or
    // a teardown step that throws before exit) must not re-enter shutdown or
    // leave the process alive with duplicated handlers stacking per signal.
    process.off("SIGINT", this.onSignal);
    process.off("SIGTERM", this.onSignal);

    if (this.timer) clearTimeout(this.timer);
    if (this.crashRestartTimer) clearTimeout(this.crashRestartTimer);
    for (const watcher of this.watchers) watcher.close();

    // Teardown must not block the exit: a failing child kill or watcher close
    // still ends the process (the crash-restart supervisor is gone by then).
    try {
      await this.stopChild();
    } catch {
      // exit path continues below
    }
    process.exit(this.lastBuildFailed ? 1 : 0);
  }

  /** Watch the project for changes; debounced rebuilds via {@link scheduleRebuild}. */
  private setupWatchers(): void {
    try {
      const watcher = watch(this.root, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const file = String(filename);
        if (shouldIgnore(file, this.outDir, this.root)) return;
        if (isEnvFile(file, this.root)) {
          this.restartForEnv();
          return;
        }
        this.scheduleRebuild();
      });

      watcher.on("error", () => {
        // Ignore watch errors; rebuilds are debounced.
      });

      this.watchers.push(watcher);
    } catch {
      warn(
        "Recursive fs.watch unavailable. Watching src/, routes/, hooks/, and config files non-recursively.",
      );

      const routesDir = String(this.config.routesDir ?? "src/routes");
      const hooksDir = String(this.config.hooksDir ?? "src/hooks");

      const dirs = [routesDir, hooksDir, "src"].map((dir) => resolve(this.root, dir));

      for (const dir of dirs) {
        try {
          const watcher = watch(dir, (_event, filename) => {
            if (!filename) return;
            // Resolve against the watched dir so shouldIgnore sees absolute paths.
            if (shouldIgnore(resolve(dir, String(filename)), this.outDir, this.root)) return;
            this.scheduleRebuild();
          });

          watcher.on("error", () => {
            // noop
          });

          this.watchers.push(watcher);
        } catch {
          // Directory may not exist.
        }
      }

      // Single source of truth for config files (includes ignex.config.json).
      for (const file of CONFIG_FILES) {
        try {
          const watcher = watch(resolve(this.root, file), () => {
            this.scheduleRebuild();
          });

          watcher.on("error", () => {
            // noop
          });

          this.watchers.push(watcher);
        } catch {
          // File may not exist.
        }
      }

      try {
        const watcher = watch(resolve(this.root, "package.json"), () => {
          this.scheduleRebuild();
        });

        watcher.on("error", () => {
          // noop
        });

        this.watchers.push(watcher);
      } catch {
        // File may not exist.
      }
    }
  }
}

/** Typed CLI surface shared by parsing and usage rendering. */
const argsDef = {
  root: { type: "string", valueHint: "dir", description: "Project root" },
  port: { type: "string", valueHint: "port", description: "Port to run on (default 3000)" },
  runtime: { type: "string", valueHint: "bun|auto", description: "Runtime to spawn" },
  spawn: {
    type: "boolean",
    default: true,
    description: "Spawn the server after building (--no-spawn to skip)",
  },
  heat: {
    type: "boolean",
    default: true,
    description: "Capture per-route request heat (--no-heat to skip)",
  },
  "out-dir": { type: "string", valueHint: "dir", description: "Compiler output directory" },
  "routes-dir": { type: "string", valueHint: "dir", description: "Routes directory" },
  minify: { type: "boolean", description: "Minify the emitted server" },
  sourcemap: { type: "boolean", description: "Emit source maps" },
  verbose: { type: "boolean", description: "Verbose compiler output" },
  "kill-port": { type: "boolean", description: "Free the port before starting" },
  open: { type: "boolean", description: "Open the app in your browser when the server is up" },
} satisfies ArgsDef;

const devCmd = defineCommand({
  meta: metaFor("dev"),
  args: argsDef,
  async run(ctx) {
    await runDev(ctx.rawArgs);
  },
});

export default devCmd;

export async function runDev(args: string[]): Promise<void> {
  const parsed = parseArgs<typeof argsDef>(args, argsDef);

  const root = await resolveProjectRoot(parsed.root);
  const runtime = detectRuntime(parsed.runtime);
  let port = parsed.port ?? process.env.PORT ?? "3000";
  // citty native boolean negation: `--spawn` → true, `--no-spawn` → false,
  // absent → default true (same for `heat` / `--no-heat`, dev-only PGO heat
  // capture). No literal `no-spawn` keys leak into the parsed values.
  const shouldSpawn = parsed.spawn !== false;
  const noHeat = parsed.heat === false;
  const killPort = Boolean(parsed["kill-port"]);
  const openOnReady = parsed.open === true;

  if (!isValidPort(port)) {
    warn(`Invalid port "${port}" — defaulting to 3000`);
    port = "3000";
  }

  // Pre-flight env validation (non-blocking warnings/errors).
  reportEnvCheck(await checkProjectEnv(root));

  const config = await loadConfig(root);
  const outDir = String(parsed["out-dir"] ?? config.outDir ?? ".ignex");

  await new DevServer({
    root,
    runtime,
    port,
    shouldSpawn,
    killPort,
    openOnReady,
    outDir,
    config,
    // Dev builds capture per-route request heat (<outDir>/hot-routes.json)
    // so the next build's analysis can prioritize genuinely hot routes
    // (inline budget, dedup leader). `--no-heat` opts out.
    buildArgs: { ...parsed, heatCapture: !noHeat } as BuildArgs,
  }).start();
}
