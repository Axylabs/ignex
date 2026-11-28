/**
 * @fileoverview `ignex ops` input resolution — map CLI flags onto the
 * {@link OpsOptions} fields, falling back to interactive prompts (wizarded so
 * Ctrl+C cancels cleanly and non-TTY runs take the defaults). The file
 * generators live in `ops-generators.ts`; the command wiring in `ops.ts`.
 */

import { COMPOSE_SERVICES, type ComposeService } from "../templates/ops.js";
import { error, warn } from "../utils/logger.js";
import {
  PromptCancelError,
  promptConfirm,
  promptMultiSelect,
  promptPassword,
  promptSelect,
  promptText,
} from "../utils/prompt.js";
import { generateSecret } from "../utils/secrets.js";
import { validatePort } from "../utils/validate-deploy.js";
import {
  DEFAULT_COMPOSE_SERVICES,
  isService,
  isTarget,
  OPS_TARGETS,
  type OpsOptions,
  type OpsTarget,
} from "./ops-generators.js";

/**
 * Run an interactive prompt, cancelling (Ctrl+C) into a clean `Cancel` result
 * instead of a thrown error. Non-TTY callers get `fallback`.
 */
export async function wizard<T>(run: () => Promise<T>, fallback: T): Promise<T> {
  if (!process.stdin.isTTY) return fallback;
  try {
    return await run();
  } catch (err) {
    if (err instanceof PromptCancelError) {
      warn("Cancelled — nothing was written.");
      return fallback;
    }
    throw err;
  }
}

interface ComposeFields {
  services: readonly ComposeService[];
  dbUser: string;
  dbPassword: string;
  dbName: string;
  replica: boolean;
  redisPassword: string;
}

/** Resolve the ops target from `--target`, the positional, or an interactive prompt. */
export async function resolveTarget(
  values: Record<string, unknown>,
  positionals: readonly string[],
): Promise<OpsTarget | undefined> {
  const raw = (values.target as string | undefined) ?? positionals[0];
  if (raw !== undefined) {
    if (!isTarget(raw)) {
      error(`Unknown ops target "${raw}". Expected one of: ${OPS_TARGETS.join(", ")}.`);
      process.exitCode = 1;
      return undefined;
    }
    return raw;
  }
  if (process.stdin.isTTY && !values.yes) {
    const answered = await wizard(
      () =>
        promptSelect({
          message: "What should I generate?",
          options: [
            {
              value: "docker",
              label: "Docker (all)",
              hint: "Dockerfile + compose + Caddyfile + CI",
            },
            { value: "dockerfile", label: "Dockerfile", hint: "multi-stage build + .dockerignore" },
            {
              value: "compose",
              label: "docker-compose",
              hint: "app + infra services (.env.docker)",
            },
            { value: "caddy", label: "Caddyfile", hint: "TLS reverse proxy" },
            { value: "ci", label: "CI workflow", hint: "GitHub Actions quality gate + deploy" },
            {
              value: "systemd",
              label: "systemd units",
              hint: "service unit + deploy script (host/VPS)",
            },
          ],
          initial: "docker",
        }),
      "docker",
    );
    if (isTarget(answered)) return answered;
  }
  error(
    "Ops target is required. Use: ignex ops dockerfile | compose | caddy | ci | docker | systemd",
  );
  process.exitCode = 1;
  return undefined;
}

/** Validate --port (integer 1-65535), defaulting to 3000. */
export function resolvePort(values: Record<string, unknown>): number | undefined {
  const port = Number(values.port ?? 3000);
  try {
    return validatePort(port);
  } catch {
    error(`Invalid --port "${String(values.port)}" — expected an integer 1-65535.`);
    process.exitCode = 1;
    return undefined;
  }
}

/**
 * Resolve the systemd-target fields from flags — no prompts: provisioning a
 * host/VPS unit is a deliberate, scriptable act, so every default is fixed
 * (user/project name, --root as the checkout, the well-known bun install
 * path) and overridable per flag.
 */
export function resolveSystemdFields(
  values: Record<string, unknown>,
  root: string,
  projectName: string,
): Pick<OpsOptions, "user" | "appDir" | "bunPath" | "withInfra" | "migrate"> {
  return {
    user: (values.user as string | undefined) ?? projectName,
    appDir: (values["app-dir"] as string | undefined) ?? root,
    bunPath: (values.bun as string | undefined) ?? "/usr/local/bin/bun",
    withInfra: Boolean(values["with-infra"]),
    migrate: Boolean(values.migrate),
  };
}

/** Resolve the selected infra services from flags or an interactive picker. */
export async function resolveServices(
  values: Record<string, unknown>,
): Promise<readonly ComposeService[]> {
  const raw = values.services as string | undefined;
  if (raw !== undefined) {
    const parsed = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const unknown = parsed.filter((s) => !isService(s));
    if (unknown.length > 0) {
      error(
        `Unknown service(s): ${unknown.join(", ")}. Expected one of: ${COMPOSE_SERVICES.join(", ")}.`,
      );
      process.exitCode = 1;
      return [];
    }
    return [...new Set(parsed)] as ComposeService[];
  }

  // Individual toggles: --redis / --nats add, --no-mongo removes (citty
  // native boolean negation: `--no-mongo` → `values.mongo === false`).
  const base = new Set(DEFAULT_COMPOSE_SERVICES);
  if (values.mongo === false) base.delete("mongo");
  if (values.redis === true) base.add("redis");
  if (values.nats === true) base.add("nats");

  if (!process.stdin.isTTY || values.yes) return [...base];

  const picked = await wizard(
    () =>
      promptMultiSelect({
        message: "Which infra services should docker compose include?",
        options: [
          { value: "mongo", label: "MongoDB", hint: "ninox data store (MONGO_URL)" },
          { value: "redis", label: "Redis", hint: "cache / sessions (REDIS_URL)" },
          { value: "nats", label: "NATS", hint: "event streaming / pub-sub (NATS_URL, JetStream)" },
        ],
        initial: [...base],
      }),
    [...base],
  );
  return picked as ComposeService[];
}

/**
 * Collect the compose fields (services + per-service credentials) from flags
 * or the interactive wizard.
 */
export async function resolveComposeFields(
  values: Record<string, unknown>,
): Promise<ComposeFields> {
  const services = await resolveServices(values);
  if (services.length === 0 && process.exitCode !== 0) {
    // resolveServices already errored (unknown service) — stop.
    return {
      services,
      dbUser: "app",
      dbPassword: "",
      dbName: "app",
      replica: false,
      redisPassword: "",
    };
  }
  const wantsMongo = services.includes("mongo");
  const wantsRedis = services.includes("redis");

  const dbUser =
    (values["db-user"] as string | undefined) ??
    (wantsMongo
      ? await wizard(() => promptText({ message: "MongoDB root username", initial: "app" }), "app")
      : "app");
  let dbPassword =
    (values["db-password"] as string | undefined) ??
    (wantsMongo
      ? await wizard(() => promptPassword({ message: "MongoDB root password" }), "")
      : "");
  if (!dbPassword) {
    dbPassword = generateSecret();
    warn(
      "[ignex] no --db-password provided; generated a random MongoDB root password (saved to .env.docker).",
    );
  }
  const dbName =
    (values["db-name"] as string | undefined) ??
    (wantsMongo
      ? await wizard(() => promptText({ message: "MongoDB database name", initial: "app" }), "app")
      : "app");
  const replica = wantsMongo
    ? values.replica === false
      ? false
      : values.replica === true
        ? true
        : await wizard(
            () =>
              promptConfirm({
                message: "Enable a single-node MongoDB replica set?",
                initial: true,
              }),
            true,
          )
    : false;

  let redisPassword =
    (values["redis-password"] as string | undefined) ??
    (wantsRedis ? await wizard(() => promptPassword({ message: "Redis password" }), "") : "");
  if (wantsRedis && !redisPassword) {
    redisPassword = generateSecret();
    warn(
      "[ignex] no --redis-password provided; generated a random Redis password (saved to .env.docker).",
    );
  }

  return { services, dbUser, dbPassword, dbName, replica, redisPassword };
}
