/**
 * @fileoverview `ignex ops` generators — the deployment-file writers behind
 * each target (Dockerfile/.dockerignore, docker-compose + .env.docker,
 * Caddyfile, CI workflow, hardened systemd units) plus the shared
 * {@link OpsOptions} surface and the target dispatch. Input resolution
 * (flags/prompts) lives in `ops-resolvers.ts`; the command wiring in
 * `ops.ts`.
 */

import { join } from "node:path";
import {
  COMPOSE_SERVICES,
  type ComposeService,
  caddyfileTemplate,
  ciWorkflowTemplate,
  composeTemplate,
  dockerEnvTemplate,
  dockerfileTemplate,
  dockerignoreTemplate,
  envProductionTemplate,
  systemdDeployTemplate,
  systemdInfraUnitTemplate,
  systemdInstallTemplate,
  systemdUnitTemplate,
} from "../templates/ops.js";
import { info, step } from "../utils/logger.js";
import { writeScaffold } from "../utils/scaffold.js";
import {
  validateCiTarget,
  validateDeployDir,
  validateDeployInputs,
} from "../utils/validate-deploy.js";

export const OPS_TARGETS = ["dockerfile", "compose", "caddy", "ci", "docker", "systemd"] as const;
export type OpsTarget = (typeof OPS_TARGETS)[number];

/** Default infra services for `ignex ops compose` (kept scriptable). */
export const DEFAULT_COMPOSE_SERVICES: readonly ComposeService[] = ["mongo"];

export interface OpsOptions {
  root: string;
  binary: string;
  outDir: string;
  port: number;
  healthPath: string;
  privateRegistry: boolean;
  appImage: string;
  services: readonly ComposeService[];
  dbUser: string;
  dbPassword: string;
  dbName: string;
  dbImage: string;
  replica: boolean;
  mongoUriVar: string;
  redisPassword: string;
  redisImage: string;
  redisUriVar: string;
  natsImage: string;
  natsUriVar: string;
  /** SESSION_SECRET written into .env.docker (generated when composing). */
  sessionSecret: string | undefined;
  domain: string;
  upstream: string;
  maxBodySize: string | undefined;
  lbRetry: string | undefined;
  /** Systemd unit user (default: the project name). */
  user: string;
  /** Absolute checkout path baked into the unit (default: --root). */
  appDir: string;
  /** Bun binary path on the target host. */
  bunPath: string;
  /** Also emit <name>-infra.service (compose at boot). */
  withInfra: boolean;
  /** Deploy script applies migrations before building. */
  migrate: boolean;
  /** Project name from the target root's package.json (unit name fallback). */
  projectName: string;
  image: string;
  deployHost: string;
  deployDir: string;
  force: boolean;
}

export const isTarget = (value: string): value is OpsTarget =>
  (OPS_TARGETS as readonly string[]).includes(value);

export const isService = (value: string): value is ComposeService =>
  (COMPOSE_SERVICES as readonly string[]).includes(value);

/** Write one generated file, honoring `--force` (error + exit when present). */
async function writeOpsFile(
  root: string,
  filename: string,
  content: string,
  force: boolean,
  mode?: number,
): Promise<boolean> {
  return writeScaffold(join(root, filename), content, { force, overwrite: true, mode });
}

async function generateDockerfile(root: string, opts: OpsOptions): Promise<void> {
  validateDeployInputs({ port: opts.port, healthPath: opts.healthPath });
  step("Generating Dockerfile");
  if (
    !(await writeOpsFile(
      root,
      "Dockerfile",
      dockerfileTemplate({
        binary: opts.binary,
        outDir: opts.outDir,
        port: opts.port,
        healthPath: opts.healthPath,
        privateRegistry: opts.privateRegistry,
      }),
      opts.force,
    ))
  ) {
    return;
  }
  await writeOpsFile(
    root,
    ".dockerignore",
    dockerignoreTemplate({ privateRegistry: opts.privateRegistry }),
    opts.force,
  );
}

async function generateCompose(root: string, opts: OpsOptions): Promise<void> {
  validateDeployInputs({ port: opts.port, healthPath: opts.healthPath });
  const composeOpts = {
    appImage: opts.appImage,
    dbUser: opts.dbUser,
    dbPassword: opts.dbPassword,
    dbName: opts.dbName,
    dbImage: opts.dbImage,
    replica: opts.replica,
    port: opts.port,
    healthPath: opts.healthPath,
    mongoUriVar: opts.mongoUriVar,
    services: opts.services,
    redisPassword: opts.redisPassword,
    redisImage: opts.redisImage,
    redisUriVar: opts.redisUriVar,
    natsImage: opts.natsImage,
    natsUriVar: opts.natsUriVar,
    sessionSecret: opts.sessionSecret,
  };
  step(
    `Generating docker-compose.yml (services: ${opts.services.length > 0 ? opts.services.join(", ") : "app only"})`,
  );
  if (!(await writeOpsFile(root, "docker-compose.yml", composeTemplate(composeOpts), opts.force))) {
    return;
  }
  // 0600: the file holds fresh MongoDB/Redis credentials + SESSION_SECRET —
  // the go-live checklist itself demands mode 600 on secret env files.
  await writeOpsFile(root, ".env.docker", dockerEnvTemplate(composeOpts), opts.force, 0o600);
  info("Secrets were written to .env.docker (mode 600) — keep it out of version control.");
}

async function generateCaddyfile(root: string, opts: OpsOptions): Promise<void> {
  step("Generating Caddyfile");
  await writeOpsFile(
    root,
    "Caddyfile",
    caddyfileTemplate({
      domains: [opts.domain],
      upstream: opts.upstream,
      maxBodySize: opts.maxBodySize,
      lbRetry: opts.lbRetry,
    }),
    opts.force,
  );
}

async function generateCi(root: string, opts: OpsOptions): Promise<void> {
  // Values interpolate into a committed workflow that runs with repository
  // secrets in scope — YAML-injection via `--deploy-host`/`--deploy-dir` is
  // rejected here, fail-fast (same contract as the Caddyfile path).
  if (opts.deployHost) validateCiTarget(opts.deployHost);
  if (opts.deployDir) validateDeployDir(opts.deployDir);
  step("Generating .github/workflows/ci.yml");
  await writeOpsFile(
    root,
    join(".github", "workflows", "ci.yml"),
    ciWorkflowTemplate({
      image: opts.image,
      deployHost: opts.deployHost,
      deployDir: opts.deployDir,
    }),
    opts.force,
  );
}

/** Emit the hardened systemd units, the deploy script and the prod env template. */
async function generateSystemd(root: string, opts: OpsOptions): Promise<void> {
  validateDeployInputs({
    projectName: opts.projectName,
    user: opts.user,
    appDir: opts.appDir,
    bunPath: opts.bunPath,
    port: opts.port,
    healthPath: opts.healthPath,
    domain: opts.domain,
  });
  const name = opts.projectName;
  const composeFile = join(opts.appDir, "docker-compose.yml");
  step("Generating systemd units");
  await writeOpsFile(
    root,
    join("deploy", `${name}.service`),
    systemdUnitTemplate({
      name,
      user: opts.user,
      appDir: opts.appDir,
      bunPath: opts.bunPath,
      withInfra: opts.withInfra,
    }),
    opts.force,
  );
  if (opts.withInfra) {
    await writeOpsFile(
      root,
      join("deploy", `${name}-infra.service`),
      systemdInfraUnitTemplate({ name, workDir: opts.appDir, composeFile }),
      opts.force,
    );
  }
  await writeOpsFile(
    root,
    join("deploy", "deploy.sh"),
    systemdDeployTemplate({
      name,
      appDir: opts.appDir,
      bunPath: opts.bunPath,
      user: opts.user,
      port: opts.port,
      healthPath: opts.healthPath,
      withInfra: opts.withInfra,
      composeFile,
      migrate: opts.migrate,
    }),
    opts.force,
    0o755,
  );
  await writeOpsFile(
    root,
    join("deploy", "env.production.example"),
    envProductionTemplate({ publicBaseUrl: `https://${opts.domain}` }),
    opts.force,
  );
  await writeOpsFile(
    root,
    join("deploy", "install.sh"),
    systemdInstallTemplate({
      name,
      user: opts.user,
      appDir: opts.appDir,
      port: opts.port,
      healthPath: opts.healthPath,
      domain: opts.domain,
    }),
    opts.force,
    0o755,
  );
  info("Install on the target host (run from the checkout):");
  info(`  sudo ./deploy/install.sh           # user + units + enable (+ --caddy)`);
  info(`  sudo ./deploy/deploy.sh            # first deploy (deps → build → start → verify)`);
}

export function printNextSteps(target: OpsTarget): void {
  console.log();
  console.log("Next steps:");
  if (target === "dockerfile" || target === "docker") {
    console.log("  docker build -t <image> .");
  }
  if (target === "compose" || target === "docker") {
    console.log("  docker compose up -d --build   # reads secrets from .env.docker");
  }
  if (target === "caddy" || target === "docker") {
    console.log("  caddy run                       # uses Caddyfile in this directory");
  }
  if (target === "ci" || target === "docker") {
    console.log("  git push                        # runs typecheck/lint/test/build in CI");
  }
  if (target === "systemd") {
    console.log("  sudo deploy/install.sh          # user + units + enable (+ --caddy)");
    console.log("  sudo deploy/deploy.sh           # deps → build → restart → health-verified");
  }
  console.log();
}

/** Dispatch to the generator(s) for the chosen target. */
export async function runTarget(target: OpsTarget, root: string, opts: OpsOptions): Promise<void> {
  switch (target) {
    case "dockerfile":
      await generateDockerfile(root, opts);
      break;
    case "compose":
      await generateCompose(root, opts);
      break;
    case "caddy":
      await generateCaddyfile(root, opts);
      break;
    case "ci":
      await generateCi(root, opts);
      break;
    case "docker":
      await generateDockerfile(root, opts);
      await generateCompose(root, opts);
      await generateCaddyfile(root, opts);
      await generateCi(root, opts);
      break;
    case "systemd":
      await generateSystemd(root, opts);
      break;
  }
}
