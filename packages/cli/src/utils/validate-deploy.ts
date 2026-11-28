/**
 * @fileoverview Input validation for every value spliced into a generated
 * deploy artifact (systemd units, deploy/install scripts, compose, CI
 * workflow, env templates).
 *
 * These are operator-supplied CLI flags or repo config (not client input),
 * but a crafted `package.json` name or `--domain` in a cloned repo would
 * otherwise inject shell/YAML/env lines into files an operator then runs as
 * root (`sudo ./deploy/install.sh`) or commits to CI with repository secrets
 * in scope. Same contract the Caddyfile generator holds (`ops-proxy.ts`):
 * every interpolation into generated infrastructure is validated, fail-fast.
 */

/** `foo-bar_baz.service` — systemd unit charset, no path separators or globs. */
const UNIT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** POSIX-login-shaped user names (the unit's `User=` and install.sh's `runuser`). */
const USER_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,31}$/;
/** URL path for health checks (`/health`) — conservative charset: the value
 * interpolates into DOUBLE-QUOTED shell strings (`HEALTH_URL="…${healthPath}"`),
 * so `$`, backtick, quotes and `\` are excluded outright. */
const HEALTH_PATH = /^\/[A-Za-z0-9._~/:-]*$/;
/** Hostname for `--domain` (same shape the Caddyfile path accepts). */
const HOSTNAME = /^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i;
/** `user@host` CI deploy target — no whitespace, quotes, colons beyond one @. */
const CI_TARGET = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/;
/** Absolute deploy directory (`/srv/app`, `~/app` allowed verbatim) — no quotes or `$`. */
const DEPLOY_DIR = /^(~|\/)[A-Za-z0-9._/@:-]*$/;

const fail = (what: string, value: string, hint: string): never => {
  throw new TypeError(`invalid ${what}: ${JSON.stringify(value)} — ${hint}`);
};

/** Service/project name: becomes the systemd unit filename AND interpolates
 * into the root-run deploy scripts. Rejects path separators (a `package.json`
 * `name` of `/etc/systemd/system/pwned` used to escape the deploy dir). */
export const validateServiceName = (name: string): string => {
  if (!UNIT_NAME.test(name)) {
    fail(
      "service name",
      name,
      "expected [A-Za-z0-9][A-Za-z0-9._-]* (systemd unit charset; no `/`, `..` or shell characters)",
    );
  }
  return name;
};

/** System user the unit runs as. */
export const validateDeployUser = (user: string): string => {
  if (!USER_NAME.test(user)) {
    fail("deploy user", user, "expected a POSIX user name ([A-Za-z_][A-Za-z0-9_-]*, max 32)");
  }
  return user;
};

/** Health-check URL path. */
export const validateHealthPath = (path: string): string => {
  if (!HEALTH_PATH.test(path)) {
    fail("health path", path, "expected a URL path starting with `/` (e.g. /health)");
  }
  return path;
};

/** TCP port (1-65535, integer). */
export const validatePort = (port: number): number => {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail("port", String(port), "expected an integer 1-65535");
  }
  return port;
};

/** Public domain for the prod env template. */
export const validateDomain = (domain: string): string => {
  if (!HOSTNAME.test(domain)) {
    fail("domain", domain, "expected a hostname (e.g. example.com); no spaces or newlines");
  }
  return domain;
};

/** `user@host` CI deploy target. */
export const validateCiTarget = (target: string): string => {
  if (!CI_TARGET.test(target)) {
    fail(
      "deploy target",
      target,
      "expected user@host (e.g. deploy@example.com); no spaces, quotes or newlines",
    );
  }
  return target;
};

/** Absolute (or `~/`) deploy directory for the CI workflow. */
export const validateDeployDir = (dir: string): string => {
  if (!DEPLOY_DIR.test(dir)) {
    fail(
      "deploy directory",
      dir,
      "expected an absolute path (or ~/…); no quotes, spaces or `$` expansions",
    );
  }
  return dir;
};

/**
 * Absolute app directory the unit/deploy scripts cd into. Generation may run
 * on Windows: a drive-letter absolute (`C:\Users\app`) is accepted and
 * normalized to forward slashes so the emitted Linux scripts get one shape.
 */
export const validateAppDir = (dir: string): string => {
  if (/^\/[A-Za-z0-9._/@:-]*$/.test(dir)) return dir;
  // `~` belongs: Windows runners hand out 8.3 short names (RUNNER~1).
  if (/^[A-Za-z]:[\\/][A-Za-z0-9._/~:@\\-]*$/.test(dir)) return dir.replaceAll("\\", "/");
  return fail(
    "app directory",
    dir,
    "expected an absolute path; no quotes, spaces or `$` expansions",
  );
};

/** Filesystem path of the bun binary interpolated into scripts. */
export const validateBunPath = (path: string): string => {
  if (!/^\/[A-Za-z0-9._/@:-]*$/.test(path)) {
    fail("bun path", path, "expected an absolute binary path; no quotes or `$` expansions");
  }
  return path;
};

/** The common deploy-input bag the ops/ship generators splice into artifacts. */
export interface DeployInputs {
  projectName?: string;
  user?: string;
  appDir?: string;
  bunPath?: string;
  port?: number;
  healthPath?: string;
  domain?: string;
  deployHost?: string;
  deployDir?: string;
}

/**
 * Validate every DEFINED field of the deploy-input bag in one call — the
 * single choke point `ops` and `ship` run before any template interpolation.
 * Throws TypeError naming the offending flag/value on the first bad field.
 */
export const validateDeployInputs = (inputs: DeployInputs): void => {
  // Empty string = "unset, use the default" everywhere here — the defaults
  // are filled by the command layer BEFORE this gate runs, so `""` never
  // reaches a template; validating it would only break flag-less runs.
  if (inputs.projectName) validateServiceName(inputs.projectName);
  if (inputs.user) validateDeployUser(inputs.user);
  if (inputs.appDir) validateAppDir(inputs.appDir);
  if (inputs.bunPath) validateBunPath(inputs.bunPath);
  if (inputs.port !== undefined) validatePort(inputs.port);
  if (inputs.healthPath) validateHealthPath(inputs.healthPath);
  if (inputs.domain) validateDomain(inputs.domain);
  if (inputs.deployHost) validateCiTarget(inputs.deployHost);
  if (inputs.deployDir) validateDeployDir(inputs.deployDir);
};

/**
 * Reduce an npm package name (including scoped `@scope/name`) to a valid
 * systemd unit name: invalid characters become `_`, leading separators are
 * stripped. `@acme/api` → `acme_api`; already-valid names pass through
 * untouched. Used by `resolveProjectName` so a hostile package.json name can
 * neither inject into templates NOR break flag-less ops runs.
 */
export const sanitizeServiceName = (name: string): string =>
  name
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+/, "")
    .slice(0, 128);
