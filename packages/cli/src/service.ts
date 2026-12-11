/**
 * `systemd --user` service lifecycle (`cortex service install|status|uninstall`)
 * plus the one authoritative place the daemon's bind address is resolved.
 *
 * Why this module exists, in one paragraph: a `systemd --user` unit runs with a
 * minimal, non-login `PATH` and *without* the operator's shell environment, so
 * `ExecStart=env node …` or a relative interpreter is exactly the class of bug
 * that surfaces as `env: 'node': No such file or directory` at boot. The unit
 * rendered here pins an absolute interpreter path, validates it at install time
 * (fails closed instead of writing a unit that cannot start), and adds the
 * interpreter's own directory to `PATH`. It also owns the `CORTEX_HOST` /
 * `CORTEX_PORT` precedence shared by `cortex serve` and the rendered unit, so a
 * flag omitted on the command line lands in the unit with the same value the
 * daemon would have used — one home per rule.
 *
 * Everything that touches the host systemd bus is injectable (`runSystemctl`,
 * `unitDir`, `dryRun`) so tests never write to `~/.config/systemd/user` and
 * never call the real `systemctl`.
 */

import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CortexError } from "@mocaos/cortex-core";

import { DEFAULT_HOST, DEFAULT_PORT } from "./version.ts";

/** Default unit basename; the unit file becomes `<serviceName>.service`. */
export const DEFAULT_SERVICE_NAME = "cortex";

/**
 * Optional per-service environment file written into the unit.
 *
 * `%h` is systemd's own specifier for the user's home directory, so the unit
 * stays portable across machines; the leading `-` on `EnvironmentFile=` keeps a
 * missing file non-fatal (first boot before the operator writes it).
 */
export const DEFAULT_ENV_FILE = "%h/.config/cortex/cortex.env";

/** The one manual activation line an operator can always run themselves. */
export function manualServiceCommand(serviceName: string = DEFAULT_SERVICE_NAME): string {
  const unit = `${normalizeServiceName(serviceName)}.service`;
  return `systemctl --user daemon-reload && systemctl --user enable --now ${unit}`;
}

// ---------------------------------------------------------------------------
// unit-value hygiene
// ---------------------------------------------------------------------------

/** C0 controls plus DEL: a raw newline in a unit value starts a new directive. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

/** Reject unit injection: no field that lands in the file may carry controls. */
function assertNoControlCharacters(value: string, field: string): void {
  if (CONTROL_CHARACTERS.test(value)) {
    throw new CortexError(
      "invalid_request",
      `invalid ${field}: control characters (newlines, tabs, DEL) are not allowed in a systemd unit`,
    );
  }
}

/**
 * `%` starts a systemd specifier (`%h`, `%n`, `%t`, …). Anywhere a specifier is
 * not intended, a literal percent must be written `%%` or systemd expands it.
 */
function escapeSystemdSpecifiers(value: string): string {
  return value.replace(/%/gu, "%%");
}

/** Specifier + double-quote/backslash escaping for one quoted unit value. */
function escapeSystemdQuoted(value: string): string {
  return escapeSystemdSpecifiers(value)
    .replace(/\\/gu, "\\\\")
    .replace(/"/gu, '\\"');
}

/** systemd double-quote escaping for one `ExecStart=` argument. */
function quoteSystemdArg(value: string): string {
  return `"${escapeSystemdQuoted(value)}"`;
}

// ---------------------------------------------------------------------------
// runtime binary validation
// ---------------------------------------------------------------------------

export interface RuntimeBinaryResolution {
  /** Absolute interpreter path the unit's `ExecStart=` names. */
  runtimePath: string;
  /** Its directory, prepended to the unit's `PATH=`. */
  runtimeDir: string;
  /** `false` when the path is missing or not executable; install fails closed. */
  valid: boolean;
  reason?: string;
}

/**
 * Resolve and validate the interpreter that will run `cortex serve`.
 *
 * `execPath` defaults to `process.execPath` (the currently running `bun`/`node`)
 * and is always resolved to an absolute path, so the rendered `ExecStart=` never
 * depends on the caller's `PATH`: a systemd `--user` unit inherits almost no
 * environment, and a bare `env node`/`env bun` fails there with
 * `env: 'node': No such file or directory`.
 */
export function resolveRuntimeBinary(execPath?: string): RuntimeBinaryResolution {
  const raw = execPath?.trim() ? execPath.trim() : process.execPath;
  assertNoControlCharacters(raw, "interpreter path");
  const runtimePath = resolve(raw);
  assertNoControlCharacters(runtimePath, "interpreter path");
  const runtimeDir = dirname(runtimePath);

  let stats;
  try {
    stats = statSync(runtimePath);
  } catch {
    return {
      runtimePath,
      runtimeDir,
      valid: false,
      reason: `interpreter ${runtimePath} does not exist`,
    };
  }
  // `existsSync` + `X_OK` also "passes" for a directory such as /tmp; a unit
  // whose ExecStart names a directory dies with EACCES instead of starting.
  if (!stats.isFile()) {
    return {
      runtimePath,
      runtimeDir,
      valid: false,
      reason: `interpreter ${runtimePath} is not a regular file`,
    };
  }
  try {
    accessSync(runtimePath, constants.X_OK);
  } catch {
    return {
      runtimePath,
      runtimeDir,
      valid: false,
      reason: `interpreter ${runtimePath} is not executable`,
    };
  }
  return { runtimePath, runtimeDir, valid: true };
}

/**
 * Absolute path of the CLI entrypoint (`bin.ts`) that ships next to this file.
 * Resolved from `import.meta.url`, so the unit keeps working from any cwd.
 */
export function defaultCliEntrypoint(): string {
  return fileURLToPath(new URL("./bin.ts", import.meta.url));
}

// ---------------------------------------------------------------------------
// CORTEX_HOST / CORTEX_PORT precedence (shared by `serve` and the unit)
// ---------------------------------------------------------------------------

export type BindingSource = "flag" | "env" | "default";

export interface ServeBinding {
  host: string;
  port: number;
  hostSource: BindingSource;
  portSource: BindingSource;
}

/**
 * Parse `CORTEX_PORT`-style input: a positive integer TCP port, else `undefined`.
 *
 * A missing, empty, non-numeric or out-of-range value reads as "not set" and
 * falls through to `DEFAULT_PORT` — the pre-existing variable keeps working
 * exactly as documented in `.env.example` without becoming a new knob.
 */
export function parsePositivePort(raw: string | number | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const text = String(raw).trim();
  if (text.length === 0) return undefined;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > 65_535) return undefined;
  return value;
}

/**
 * `--host`/`--port` flag > `CORTEX_HOST`/`CORTEX_PORT` > built-in default.
 *
 * `flags.port` is expected to be already parsed (`integerFlag` throws on
 * non-numeric input); an explicit `0` is honored because `server.listen(0)`
 * binds an ephemeral port. The env arm is range-checked by `parsePositivePort`.
 */
export function resolveServeBinding(
  env: Record<string, string | undefined> = {},
  flags: { host?: string; port?: number } = {},
): ServeBinding {
  const flagHost = flags.host?.trim();
  const envHost = env.CORTEX_HOST?.trim();
  const host = flagHost !== undefined && flagHost.length > 0
    ? flagHost
    : envHost !== undefined && envHost.length > 0
      ? envHost
      : DEFAULT_HOST;
  const hostSource: BindingSource =
    flagHost !== undefined && flagHost.length > 0
      ? "flag"
      : envHost !== undefined && envHost.length > 0
        ? "env"
        : "default";

  const envPort = parsePositivePort(env.CORTEX_PORT);
  const port = flags.port ?? envPort ?? DEFAULT_PORT;
  const portSource: BindingSource =
    flags.port !== undefined ? "flag" : envPort !== undefined ? "env" : "default";

  return { host, port, hostSource, portSource };
}

// ---------------------------------------------------------------------------
// unit rendering
// ---------------------------------------------------------------------------

export interface ServiceUnitOptions {
  /** Absolute interpreter path (see `resolveRuntimeBinary`). */
  runtimePath: string;
  /** Absolute CLI entrypoint (`bin.ts`). */
  cliEntrypoint: string;
  /** Absolute Cortex data directory (`--dir`). */
  dataDir: string;
  host: string;
  port: number;
  /** Unit `EnvironmentFile=`; defaults to `-`-prefixed `%h/.config/cortex/cortex.env`. */
  envFilePath?: string;
  serviceName?: string;
}

/** Directory the user manager reads units from. */
export function defaultUserUnitDir(): string {
  return join(homedir(), ".config", "systemd", "user");
}

/** Unit directory with control-character screening (a newline would escape the path). */
function resolveUnitDir(unitDir?: string): string {
  if (unitDir !== undefined) assertNoControlCharacters(unitDir, "unitDir");
  return resolve(unitDir ?? defaultUserUnitDir());
}

/** `<name>.service`, rejecting names systemd cannot address on a command line. */
export function normalizeServiceName(serviceName?: string): string {
  const trimmed = serviceName?.trim();
  assertNoControlCharacters(trimmed ?? "", "serviceName");
  const base = (trimmed && trimmed.length > 0 ? trimmed : DEFAULT_SERVICE_NAME).replace(
    /\.service$/u,
    "",
  );
  // The leading character may not be `-`: `systemctl … --now -H` would be read
  // as an option, not a unit name.
  if (!/^[A-Za-z0-9][A-Za-z0-9_.@-]*$/u.test(base)) {
    throw new CortexError(
      "invalid_request",
      `invalid service name "${base}": use letters, digits, ".", "_", "@" or "-", ` +
        `starting with a letter or digit (never "-")`,
    );
  }
  return base;
}

/**
 * Render a complete, standard `systemd --user` unit.
 *
 * The content is deterministic (no timestamps, no host paths beyond the inputs)
 * so a re-install is a byte-for-byte idempotent write, and `--dry-run` output
 * can be diffed against the installed file.
 *
 * Every caller-supplied string is screened for control characters (a raw
 * newline would inject a new directive) and every value that lands in the unit
 * is escaped for systemd specifiers, double quotes and backslashes.
 */
export function renderSystemdUserUnit(options: ServiceUnitOptions): string {
  const serviceName = normalizeServiceName(options.serviceName);
  assertNoControlCharacters(options.runtimePath, "runtimePath");
  assertNoControlCharacters(options.cliEntrypoint, "cliEntrypoint");
  assertNoControlCharacters(options.dataDir, "dataDir");
  assertNoControlCharacters(options.host, "host");
  if (options.envFilePath !== undefined) {
    assertNoControlCharacters(options.envFilePath, "envFilePath");
  }

  const runtimePath = resolve(options.runtimePath);
  const runtimeDir = dirname(runtimePath);
  const cliEntrypoint = resolve(options.cliEntrypoint);
  const dataDir = resolve(options.dataDir);
  const envFilePath = options.envFilePath?.trim() || DEFAULT_ENV_FILE;
  const host = options.host.trim();

  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65_535) {
    throw new CortexError(
      "invalid_request",
      `invalid port ${String(options.port)}: expected an integer between 0 and 65535`,
    );
  }
  if (host.length === 0 || /\s/u.test(host)) {
    throw new CortexError("invalid_request", `invalid host "${options.host}": no whitespace allowed`);
  }
  if (/\s/u.test(envFilePath)) {
    throw new CortexError(
      "invalid_request",
      `invalid --env-file "${envFilePath}": no whitespace allowed in a systemd EnvironmentFile path`,
    );
  }
  // systemd silently ignores a relative EnvironmentFile= path, so a relative
  // value is a caller bug, not an operator choice; specifiers (`%h/…`) are fine.
  if (!envFilePath.startsWith("%") && !isAbsolute(envFilePath)) {
    throw new CortexError(
      "invalid_request",
      `invalid --env-file "${envFilePath}": must be an absolute path or start with a ` +
        `systemd specifier such as %h/ (systemd ignores relative EnvironmentFile= paths)`,
    );
  }

  return [
    "[Unit]",
    `Description=Cortex knowledge graph daemon (${serviceName}.service)`,
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    // The user manager starts units with an almost empty PATH; make the pinned
    // interpreter directory (and the usual system bins) resolvable for child
    // processes such as `git` and any package-manager shims the daemon shells out to.
    `Environment="PATH=${escapeSystemdQuoted(runtimeDir)}:/usr/local/bin:/usr/bin:/bin"`,
    // `%h` (and any other specifier) is intentional here, so the path is not
    // percent-escaped; a relative path would be silently ignored by systemd,
    // which is why the CLI resolves it to an absolute one before rendering.
    `EnvironmentFile=-${envFilePath}`,
    `ExecStart=${quoteSystemdArg(runtimePath)} ${quoteSystemdArg(cliEntrypoint)} serve ` +
      `--dir ${quoteSystemdArg(dataDir)} --host ${escapeSystemdSpecifiers(host)} --port ${options.port}`,
    "Restart=on-failure",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// systemctl seam
// ---------------------------------------------------------------------------

export interface SystemctlOutcome {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** Injectable `systemctl` runner; tests pass a recorder, production spawns. */
export type RunSystemctl = (args: string[]) => SystemctlOutcome | Promise<SystemctlOutcome>;

/** Production runner: never throws, reports `ENOENT` as an honest failure. */
export function defaultRunSystemctl(args: string[]): SystemctlOutcome {
  const result = spawnSync("systemctl", args, { encoding: "utf8" });
  const error = result.error as NodeJS.ErrnoException | undefined;
  if (error) {
    return {
      ok: false,
      stdout: result.stdout ?? "",
      stderr:
        error.code === "ENOENT"
          ? "systemctl not found on PATH"
          : `${error.code ?? "error"}: ${error.message}`,
    };
  }
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

async function runSafely(run: RunSystemctl, args: string[]): Promise<SystemctlOutcome> {
  try {
    return await run(args);
  } catch (error) {
    return {
      ok: false,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

/** One-line, scrubbed reason for a failed `systemctl` call. */
function systemctlDetail(outcome: SystemctlOutcome): string {
  const raw = (outcome.stderr || outcome.stdout).trim();
  const first = raw.split("\n").map((line) => line.trim()).find((line) => line.length > 0);
  return first ?? "exit status non-zero";
}

// ---------------------------------------------------------------------------
// install / uninstall / status
// ---------------------------------------------------------------------------

export interface ServiceManageOptions {
  serviceName?: string;
  /** Unit directory; defaults to `~/.config/systemd/user`. */
  unitDir?: string;
  dryRun?: boolean;
  runSystemctl?: RunSystemctl;
}

export interface ServiceInstallOptions extends ServiceUnitOptions, ServiceManageOptions {}

export interface ServiceInstallResult {
  serviceName: string;
  unitPath: string;
  unitDir: string;
  runtimePath: string;
  runtimeDir: string;
  dryRun: boolean;
  /** True only when this call actually wrote the unit file. */
  installed: boolean;
  enabled: boolean;
  active: boolean;
  manualCommand: string;
  /** Rendered unit content, so `--dry-run` can print exactly what would land. */
  unit: string;
  warnings: string[];
  systemctl: { daemonReload: boolean; enableNow: boolean };
}

/**
 * Write `~/.config/systemd/user/<name>.service`, `daemon-reload`, then
 * `enable --now`.
 *
 * Fails closed *before* writing anything when the interpreter is missing or not
 * executable. When the user systemd bus is unavailable (headless container, no
 * `DBUS_SESSION_BUS_ADDRESS`, no lingering user manager) the unit is still
 * installed and the result honestly reports `enabled: false, active: false`
 * together with the exact `manualCommand` an operator can run later.
 */
export async function installUserService(
  options: ServiceInstallOptions,
): Promise<ServiceInstallResult> {
  const resolution = resolveRuntimeBinary(options.runtimePath);
  if (!resolution.valid) {
    throw new CortexError(
      "invalid_request",
      `cortex service install: ${resolution.reason ?? "invalid interpreter"} ` +
        `(pass an absolute interpreter path such as ${process.execPath})`,
      { runtimePath: resolution.runtimePath },
    );
  }

  const serviceName = normalizeServiceName(options.serviceName);
  const unitDir = resolveUnitDir(options.unitDir);
  const unitPath = join(unitDir, `${serviceName}.service`);
  const manualCommand = manualServiceCommand(serviceName);
  const unit = renderSystemdUserUnit({
    runtimePath: resolution.runtimePath,
    cliEntrypoint: options.cliEntrypoint,
    dataDir: options.dataDir,
    host: options.host,
    port: options.port,
    ...(options.envFilePath !== undefined ? { envFilePath: options.envFilePath } : {}),
    serviceName,
  });
  const warnings: string[] = [];
  const dryRun = options.dryRun === true;

  if (dryRun) {
    warnings.push(
      `dry run: no unit written to ${unitPath} and no systemctl call made (remove --dry-run to install)`,
    );
    return {
      serviceName,
      unitPath,
      unitDir,
      runtimePath: resolution.runtimePath,
      runtimeDir: resolution.runtimeDir,
      dryRun: true,
      installed: existsSync(unitPath),
      enabled: false,
      active: false,
      manualCommand,
      unit,
      warnings,
      systemctl: { daemonReload: false, enableNow: false },
    };
  }

  mkdirSync(unitDir, { recursive: true, mode: 0o755 });
  writeFileSync(unitPath, unit, { encoding: "utf8", mode: 0o644 });
  chmodSync(unitPath, 0o644);

  const run = options.runSystemctl ?? defaultRunSystemctl;
  const reload = await runSafely(run, ["--user", "daemon-reload"]);
  if (!reload.ok) {
    warnings.push(
      `systemctl --user daemon-reload failed (${systemctlDetail(reload)}); ` +
        `the unit is installed but not enabled — run: ${manualCommand}`,
    );
    return {
      serviceName,
      unitPath,
      unitDir,
      runtimePath: resolution.runtimePath,
      runtimeDir: resolution.runtimeDir,
      dryRun: false,
      installed: true,
      enabled: false,
      active: false,
      manualCommand,
      unit,
      warnings,
      systemctl: { daemonReload: false, enableNow: false },
    };
  }

  const enable = await runSafely(run, ["--user", "enable", "--now", `${serviceName}.service`]);
  if (!enable.ok) {
    warnings.push(
      `systemctl --user enable --now failed (${systemctlDetail(enable)}); ` +
        `the unit file is installed but the service is not enabled or running — run: ${manualCommand}`,
    );
    return {
      serviceName,
      unitPath,
      unitDir,
      runtimePath: resolution.runtimePath,
      runtimeDir: resolution.runtimeDir,
      dryRun: false,
      installed: true,
      enabled: false,
      active: false,
      manualCommand,
      unit,
      warnings,
      systemctl: { daemonReload: true, enableNow: false },
    };
  }

  return {
    serviceName,
    unitPath,
    unitDir,
    runtimePath: resolution.runtimePath,
    runtimeDir: resolution.runtimeDir,
    dryRun: false,
    installed: true,
    enabled: true,
    active: true,
    manualCommand,
    unit,
    warnings,
    systemctl: { daemonReload: true, enableNow: true },
  };
}

export interface ServiceUninstallResult {
  serviceName: string;
  unitPath: string;
  unitDir: string;
  dryRun: boolean;
  /** True only when this call actually removed the unit file. */
  removed: boolean;
  enabled: boolean;
  active: boolean;
  manualCommand: string;
  warnings: string[];
}

/**
 * `systemctl --user disable --now`, remove the unit file, `daemon-reload`.
 *
 * A missing unit file or an unavailable bus is a warning, never a failure: the
 * desired post-state ("not installed, not running") is already true.
 */
export async function uninstallUserService(
  options: ServiceManageOptions = {},
): Promise<ServiceUninstallResult> {
  const serviceName = normalizeServiceName(options.serviceName);
  const unitDir = resolveUnitDir(options.unitDir);
  const unitPath = join(unitDir, `${serviceName}.service`);
  const manualCommand = manualServiceCommand(serviceName);
  const warnings: string[] = [];
  const dryRun = options.dryRun === true;

  if (dryRun) {
    warnings.push(
      `dry run: would run systemctl --user disable --now ${serviceName}.service and remove ${unitPath}`,
    );
    return {
      serviceName,
      unitPath,
      unitDir,
      dryRun: true,
      removed: false,
      enabled: false,
      active: false,
      manualCommand,
      warnings,
    };
  }

  const run = options.runSystemctl ?? defaultRunSystemctl;
  const disable = await runSafely(run, [
    "--user",
    "disable",
    "--now",
    `${serviceName}.service`,
  ]);
  if (!disable.ok) {
    warnings.push(
      `systemctl --user disable --now failed (${systemctlDetail(disable)}); removing the unit file anyway`,
    );
  }

  let removed = false;
  if (existsSync(unitPath)) {
    rmSync(unitPath, { force: true });
    removed = true;
  } else {
    warnings.push(`unit file ${unitPath} was already absent`);
  }

  const reload = await runSafely(run, ["--user", "daemon-reload"]);
  if (!reload.ok) {
    warnings.push(`systemctl --user daemon-reload failed (${systemctlDetail(reload)})`);
  }

  return {
    serviceName,
    unitPath,
    unitDir,
    dryRun: false,
    removed,
    enabled: false,
    active: false,
    manualCommand,
    warnings,
  };
}

export interface ServiceStatusOptions extends ServiceManageOptions {
  /** When supplied, the interpreter is validated and reported (never fatal). */
  runtimePath?: string;
}

export interface ServiceStatusResult {
  serviceName: string;
  unitPath: string;
  unitDir: string;
  unitFilePresent: boolean;
  enabled: boolean;
  active: boolean;
  /** Raw `is-enabled` / `is-active` state, e.g. `enabled`, `active`, `unknown`. */
  enabledState: string;
  activeState: string;
  runtimePath: string | null;
  runtimeValid: boolean | null;
  manualCommand: string;
  warnings: string[];
}

/**
 * Read-only status: unit-file presence plus `is-enabled` / `is-active`.
 *
 * Nothing here throws on a missing bus; every failure becomes a warning and a
 * plain `unknown` state, so `cortex service status` is safe to run anywhere.
 */
export async function userServiceStatus(
  options: ServiceStatusOptions = {},
): Promise<ServiceStatusResult> {
  const serviceName = normalizeServiceName(options.serviceName);
  const unitDir = resolveUnitDir(options.unitDir);
  const unitPath = join(unitDir, `${serviceName}.service`);
  const unitFilePresent = existsSync(unitPath);
  const manualCommand = manualServiceCommand(serviceName);
  const warnings: string[] = [];
  const run = options.runSystemctl ?? defaultRunSystemctl;

  const enabledProbe = await runSafely(run, ["--user", "is-enabled", `${serviceName}.service`]);
  const activeProbe = await runSafely(run, ["--user", "is-active", `${serviceName}.service`]);
  const stateOf = (outcome: SystemctlOutcome, okState: string): string => {
    const printed = (outcome.stdout || outcome.stderr).trim().split("\n")[0]?.trim();
    if (printed && printed.length > 0) return printed;
    return outcome.ok ? okState : "unknown";
  };
  const enabledState = stateOf(enabledProbe, "enabled");
  const activeState = stateOf(activeProbe, "active");

  if (!unitFilePresent) {
    warnings.push(
      `unit file ${unitPath} does not exist; run \`cortex service install\` to create it`,
    );
  }

  let runtimePath: string | null = null;
  let runtimeValid: boolean | null = null;
  if (options.runtimePath !== undefined) {
    const resolution = resolveRuntimeBinary(options.runtimePath);
    runtimePath = resolution.runtimePath;
    runtimeValid = resolution.valid;
    if (!resolution.valid) {
      warnings.push(resolution.reason ?? "interpreter is not valid");
    }
  }

  return {
    serviceName,
    unitPath,
    unitDir,
    unitFilePresent,
    enabled: enabledProbe.ok,
    active: activeProbe.ok,
    enabledState,
    activeState,
    runtimePath,
    runtimeValid,
    manualCommand,
    warnings,
  };
}
