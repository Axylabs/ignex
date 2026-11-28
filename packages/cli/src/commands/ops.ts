/**
 * @fileoverview `ignex ops` — generate deployment files for an ignex backend:
 *
 *   ignex ops dockerfile   → Dockerfile + .dockerignore
 *   ignex ops compose      → docker-compose.yml + .env.docker (secrets)
 *   ignex ops caddy        → Caddyfile (optimized reverse proxy)
 *   ignex ops ci           → GitHub Actions workflow
 *   ignex ops systemd      → hardened service units + deploy script + prod env
 *                            (host/VPS deployment: SIGTERM-drain-aware unit,
 *                            sandboxing, optional compose-at-boot unit, health-
 *                            gated deploy with rollback)
 *   ignex ops docker       → all of the above (interactive)
 *
 * Generated files target the ignex runtime contract: `PORT` (default 3000),
 * `GET /health`, TLS terminated at the proxy (`IGNEX_HTTPS=0`), and a
 * standalone binary produced by `ignex build --compile --binary-outfile <name>`.
 *
 * The compose target runs an interactive wizard: pick which infra services to
 * include (MongoDB for the ninox toolkit, Redis for cache/sessions, NATS for
 * event streaming) and supply their credentials. Secrets are written to
 * `.env.docker` (loaded via `env_file`), so they never appear in the committed
 * compose file. Pass flags (`--services`, `--db-user`, `--redis-password`,
 * ...) or `--yes` to run non-interactively.
 */

import { type ArgsDef, defineCommand, parseArgs } from "citty";
import type { ComposeService } from "../templates/ops.js";
import { resolveProjectRoot } from "../utils/discover-root.js";
import { resolveProjectName } from "../utils/golive.js";
import { warn } from "../utils/logger.js";
import { promptText } from "../utils/prompt.js";
import { generateHexSecret } from "../utils/secrets.js";
import { type OpsOptions, printNextSteps, runTarget } from "./ops-generators.js";
import {
  resolveComposeFields,
  resolvePort,
  resolveSystemdFields,
  resolveTarget,
  wizard,
} from "./ops-resolvers.js";
import { metaFor } from "./registry.js";

/** Typed CLI surface shared by parsing and usage rendering. */
const argsDef = {
  root: { type: "string", valueHint: "dir", description: "Project root" },
  target: {
    type: "string",
    valueHint: "dockerfile|compose|caddy|ci|docker|systemd",
    description: "Ops target (also accepted as the first positional)",
  },
  binary: { type: "string", valueHint: "name", description: "Binary name for the Dockerfile" },
  "out-dir": { type: "string", valueHint: "dir", description: "Compiler output directory" },
  port: { type: "string", valueHint: "port", description: "App port (default 3000)" },
  "health-path": { type: "string", valueHint: "path", description: "Health check path" },
  "private-registry": { type: "boolean", description: "Target a private image registry" },
  "app-image": { type: "string", valueHint: "image", description: "App image name" },
  services: {
    type: "string",
    valueHint: "mongo,redis,nats",
    description: "Comma-separated compose services",
  },
  mongo: {
    type: "boolean",
    default: true,
    description: "Include MongoDB in compose (--no-mongo to exclude)",
  },
  redis: { type: "boolean", description: "Include Redis in compose" },
  nats: { type: "boolean", description: "Include NATS in compose" },
  "db-user": { type: "string", description: "MongoDB root username" },
  "db-password": { type: "string", description: "MongoDB root password" },
  "db-name": { type: "string", description: "MongoDB database name" },
  "db-image": { type: "string", valueHint: "image", description: "MongoDB image" },
  replica: {
    type: "boolean",
    description: "Enable a single-node replica set (--no-replica to disable)",
  },
  "mongo-uri-var": { type: "string", valueHint: "VAR", description: "MONGO_URL env var name" },
  "redis-password": { type: "string", description: "Redis password" },
  "redis-image": { type: "string", valueHint: "image", description: "Redis image" },
  "redis-uri-var": { type: "string", valueHint: "VAR", description: "REDIS_URL env var name" },
  "nats-image": { type: "string", valueHint: "image", description: "NATS image" },
  "nats-uri-var": { type: "string", valueHint: "VAR", description: "NATS_URL env var name" },
  domain: { type: "string", valueHint: "domain", description: "Public domain for Caddy" },
  upstream: { type: "string", valueHint: "host:port", description: "Upstream for Caddy" },
  "max-body": {
    type: "string",
    valueHint: "size",
    description: "Caddy request body ceiling (e.g. 64MiB; default: unlimited)",
  },
  "lb-retry": {
    type: "string",
    valueHint: "duration",
    description: "Caddy upstream retry window while the app restarts (e.g. 5s; default: none)",
  },
  user: {
    type: "string",
    valueHint: "user",
    description: "System user for the systemd unit (default: the project name)",
  },
  "app-dir": {
    type: "string",
    valueHint: "dir",
    description: "Absolute checkout path baked into the systemd unit (default: --root)",
  },
  bun: {
    type: "string",
    valueHint: "path",
    description: "Bun binary path on the target host (default: /usr/local/bin/bun)",
  },
  "with-infra": {
    type: "boolean",
    description: "Also emit <name>-infra.service (docker compose up -d --wait at boot)",
  },
  migrate: {
    type: "boolean",
    description: "Deploy script applies migrations (bun run db:migrate) before building",
  },
  image: { type: "string", valueHint: "image", description: "CI deploy image" },
  "deploy-host": { type: "string", valueHint: "user@host", description: "CI deploy target" },
  "deploy-dir": { type: "string", valueHint: "dir", description: "CI deploy directory" },
  force: { type: "boolean", description: "Overwrite existing files" },
  yes: { type: "boolean", description: "Skip interactive prompts (use defaults)" },
} satisfies ArgsDef;

const opsCmd = defineCommand({
  meta: metaFor("ops"),
  args: argsDef,
  async run(ctx) {
    await runOps(ctx.rawArgs);
  },
});

export default opsCmd;

export async function runOps(args: string[]): Promise<void> {
  const parsed = parseArgs<typeof argsDef>(args, argsDef);

  // First positional is the ops target, never the project root.
  const root = await resolveProjectRoot(parsed.root);
  const target = await resolveTarget(parsed, parsed._);
  if (!target) return;

  const port = resolvePort(parsed);
  if (port === undefined) return;

  const projectName = resolveProjectName(root);

  const wantsCompose = target === "compose" || target === "docker";
  // systemd's env.production template derives PUBLIC_BASE_URL from --domain.
  const wantsDomain = target === "caddy" || target === "docker" || target === "systemd";

  const db = wantsCompose
    ? await resolveComposeFields(parsed)
    : {
        services: [] as readonly ComposeService[],
        dbUser: "app",
        dbPassword: "",
        dbName: "app",
        replica: false,
        redisPassword: "",
      };
  if (wantsCompose && db.services.length === 0 && process.exitCode !== 0) return;

  // App session secret for .env.docker — generated like the infra passwords
  // (the session manager refuses known-default secrets in production).
  const sessionSecret = wantsCompose ? generateHexSecret() : undefined;
  if (sessionSecret !== undefined) {
    warn("[ignex] generated a random SESSION_SECRET (saved to .env.docker).");
  }

  const domain = wantsDomain
    ? (parsed.domain ??
      (await wizard(
        () => promptText({ message: "Domain (e.g. example.com)", initial: "example.com" }),
        "example.com",
      )))
    : "example.com";

  const opts: OpsOptions = {
    root,
    binary: parsed.binary ?? "server",
    outDir: parsed["out-dir"] ?? ".ignex",
    port,
    healthPath: parsed["health-path"] ?? "/health",
    privateRegistry: Boolean(parsed["private-registry"]),
    appImage: parsed["app-image"] ?? "ignex-app:latest",
    services: db.services,
    dbUser: db.dbUser,
    dbPassword: db.dbPassword,
    dbName: db.dbName,
    dbImage: parsed["db-image"] ?? "percona/percona-server-mongodb:7.0",
    replica: db.replica,
    mongoUriVar: parsed["mongo-uri-var"] ?? "MONGO_URL",
    redisPassword: db.redisPassword,
    redisImage: parsed["redis-image"] ?? "redis:7-alpine",
    redisUriVar: parsed["redis-uri-var"] ?? "REDIS_URL",
    natsImage: parsed["nats-image"] ?? "nats:2-alpine",
    natsUriVar: parsed["nats-uri-var"] ?? "NATS_URL",
    sessionSecret,
    domain,
    upstream: parsed.upstream ?? "127.0.0.1:3000",
    maxBodySize: parsed["max-body"],
    lbRetry: parsed["lb-retry"],
    ...resolveSystemdFields(parsed, root, projectName),
    projectName,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
    image: parsed.image ?? "ghcr.io/${{ github.repository }}",
    deployHost: parsed["deploy-host"] ?? "",
    deployDir: parsed["deploy-dir"] ?? "/opt/ignex-app",
    force: Boolean(parsed.force),
  };

  await runTarget(target, root, opts);
  printNextSteps(target);
}
