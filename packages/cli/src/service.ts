/**
 * Daemon service lifecycle (`cortex service install|status|uninstall`) on both
 * supported supervisors — Linux `systemd --user` units and macOS `launchd`
 * LaunchAgents — plus the one authoritative place the daemon's bind address is
 * resolved.
 *
 * Why this module exists, in one paragraph: a service started by the OS runs
 * with a minimal, non-login `PATH` and *without* the operator's shell
 * environment, so `ExecStart=env node …` or a relative interpreter is exactly
 * the class of bug that surfaces as `env: 'node': No such file or directory` at
 * boot. The unit/plist rendered here pins an absolute interpreter path,
 * validates it at install time (fails closed instead of writing a service
 * definition that cannot start), and adds the interpreter's own directory to
 * `PATH`. It also owns the `CORTEX_HOST` / `CORTEX_PORT` precedence shared by
 * `cortex serve` and the rendered service definition, so a flag omitted on the
 * command line lands there with the same value the daemon would have used — one
 * home per rule.
 *
 * Everything that touches the host supervisor is injectable (`runSystemctl`,
 * `runLaunchctl`, `platform`, `uid`, `unitDir`, `dryRun`) so tests never write
 * into the operator's real unit directory and never call the real `systemctl`
 * or `launchctl` — the macOS paths are fully exercised on Linux.
 */

import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CortexError } from "@mocaos/cortex-core";

import { DEFAULT_HOST, DEFAULT_PORT } from "./version.ts";
import { resolveServiceBackend } from "./p64-doctor.ts";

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

/** Which supervisor a call targets; chosen from `process.platform`. */
export type ServiceBackend = "systemd" | "launchd" | "windows-task-scheduler";

/**
 * `darwin` gets a LaunchAgent, `win32` gets Task Scheduler, every other Unix
 * platform the systemd user unit. Delegates to the shared `resolveServiceBackend`
 * so Windows can never be mis-detected as systemd.
 */
export function serviceBackendFor(platform: NodeJS.Platform = process.platform): ServiceBackend {
  const backend = resolveServiceBackend(platform);
  if (backend === "launchd-user") return "launchd";
  if (backend === "windows-task-scheduler") return "windows-task-scheduler";
  return "systemd";
}

/** The one manual activation line an operator can always run themselves. */
export function manualServiceCommand(serviceName: string = DEFAULT_SERVICE_NAME): string {
  const unit = `${normalizeServiceName(serviceName)}.service`;
  return `systemctl --user daemon-reload && systemctl --user enable --now ${unit}`;
}

/** LaunchAgent label for a service name: the plist's `Label` and its filename stem. */
export function launchdLabel(serviceName?: string): string {
  return `eco.cortex.${normalizeServiceName(serviceName)}`;
}

/** Directory launchd reads per-user LaunchAgents from. */
export function defaultLaunchdUnitDir(): string {
  return join(homedir(), "Library", "LaunchAgents");
}

/**
 * Launchd's equivalent of `DEFAULT_ENV_FILE`: the same operator-maintained
 * `KEY=VALUE` file, as an absolute path (launchd has no `EnvironmentFile=`).
 */
export function defaultLaunchdEnvFile(): string {
  return join(homedir(), ".config", "cortex", "cortex.env");
}

/** The one manual activation line for a written LaunchAgent plist. */
export function manualLaunchdCommand(unitPath: string): string {
  const quoted = /\s/u.test(unitPath) ? `"${unitPath}"` : unitPath;
  return `launchctl bootstrap gui/$(id -u) ${quoted}`;
}

// ---------------------------------------------------------------------------
// unit-value hygiene
// ---------------------------------------------------------------------------

/** C0 controls plus DEL: a raw newline in a unit value starts a new directive. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

/** Reject injection: no field that lands in the file may carry controls. */
function assertNoControlCharacters(
  value: string,
  field: string,
  target = "a systemd unit",
): void {
  if (CONTROL_CHARACTERS.test(value)) {
    throw new CortexError(
      "invalid_request",
      `invalid ${field}: control characters (newlines, tabs, DEL) are not allowed in ${target}`,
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
 * In a source checkout this is `src/bin.ts`; in a packed npm tarball the CLI
 * bundle is emitted as `dist/cortex.js` (or `dist/bin.js` for an unbundled
 * build), so probe the sibling candidates instead of assuming `bin.ts`.
 */
export function defaultCliEntrypoint(): string {
  const candidates = ["./bin.ts", "./bin.js", "./cortex.js"] as const;
  for (const candidate of candidates) {
    const path = fileURLToPath(new URL(candidate, import.meta.url));
    if (existsSync(path)) return path;
  }
  return fileURLToPath(new URL("./bin.ts", import.meta.url));
}

export interface CliEntrypointResolution {
  cliEntrypoint: string;
  valid: boolean;
  reason?: string;
}

function probeCliEntrypointDir(dir: string): string | undefined {
  for (const name of ["bin.ts", "bin.js", "cortex.js", "dist/cortex.js", "dist/bin.js"]) {
    const candidate = resolve(dir, name);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* try next candidate */
    }
  }
  return undefined;
}

/**
 * Resolve and validate the CLI entrypoint that a service unit will execute.
 * Accepts a directory, an explicit file path, or `{ baseDir, packageRoot }`.
 * Fails closed with `invalid_request` when no existing regular file is found.
 */
export function resolveCliEntrypoint(
  input?: string | { baseDir?: string; packageRoot?: string; cliEntrypoint?: string },
): string {
  if (typeof input === "string" && input.trim().length > 0) {
    const raw = input.trim();
    assertNoControlCharacters(raw, "cliEntrypoint");
    const resolved = resolve(raw);
    try {
      const stats = statSync(resolved);
      if (stats.isFile()) return resolved;
      if (stats.isDirectory()) {
        const probed = probeCliEntrypointDir(resolved);
        if (probed !== undefined) return probed;
      }
    } catch {
      /* probe directory/candidates below */
    }
    const sibling = probeCliEntrypointDir(dirname(resolved));
    if (sibling !== undefined && /bin\.(?:ts|js)$|cortex\.js$/u.test(resolved)) {
      return sibling;
    }
    throw new CortexError(
      "invalid_request",
      `cortex service install: CLI entrypoint ${resolved} does not exist or is not a regular file (expected the installed cortex CLI script)`,
      { cliEntrypoint: resolved },
    );
  }
  if (input !== undefined && typeof input === "object") {
    const baseDir = input.baseDir?.trim();
    const packageRoot = input.packageRoot?.trim();
    const candidates: string[] = [];
    if (baseDir) {
      candidates.push(
        resolve(baseDir, "bin.ts"),
        resolve(baseDir, "bin.js"),
        resolve(baseDir, "cortex.js"),
      );
    }
    if (packageRoot) {
      candidates.push(
        resolve(packageRoot, "dist", "cortex.js"),
        resolve(packageRoot, "dist", "bin.js"),
        resolve(packageRoot, "dist", "bin.ts"),
        resolve(packageRoot, "src", "bin.ts"),
      );
    }
    if (input.cliEntrypoint) candidates.unshift(resolve(input.cliEntrypoint));
    for (const candidate of candidates) {
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        /* next */
      }
    }
    const fallback = baseDir ?? packageRoot ?? defaultCliEntrypoint();
    throw new CortexError(
      "invalid_request",
      `cortex service install: CLI entrypoint for ${fallback} does not exist (looked for bin.ts, bin.js, cortex.js)`,
      { cliEntrypoint: fallback },
    );
  }
  const fallback = defaultCliEntrypoint();
  assertNoControlCharacters(fallback, "cliEntrypoint");
  return resolveCliEntrypoint(fallback);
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

/** Directory the user manager reads units from (systemd) or default launchd dir. */
export function defaultUnitDir(backend: ServiceBackend = "systemd"): string {
  return backend === "launchd" ? defaultLaunchdUnitDir() : defaultUserUnitDir();
}

/** Unit directory with control-character screening (a newline would escape the path). */
function resolveUnitDir(unitDir?: string, backend: ServiceBackend = "systemd"): string {
  if (unitDir !== undefined) assertNoControlCharacters(unitDir, "unitDir");
  return resolve(unitDir ?? defaultUnitDir(backend));
}

/** `<name>.service` on systemd, `eco.cortex.<name>.plist` on launchd. */
function resolveUnitPath(
  unitDir: string,
  serviceName: string,
  backend: ServiceBackend = "systemd",
): string {
  return join(
    unitDir,
    backend === "launchd" ? `${launchdLabel(serviceName)}.plist` : `${serviceName}.service`,
  );
}

/**
 * Service name normalization shared with systemd, plus stripping a user-typed
 * `.plist` suffix so `--name cortex.plist` still renders one LaunchAgent.
 */
function normalizeLaunchdServiceName(serviceName?: string): string {
  return normalizeServiceName(serviceName?.trim().replace(/\.plist$/u, ""));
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
 * Validate and absolutize the serve command shared by both rendered service
 * definitions: the same inputs, the same closed-failure rules.
 */
function resolveServeDefinitionInputs(options: ServiceUnitOptions): {
  runtimePath: string;
  runtimeDir: string;
  cliEntrypoint: string;
  dataDir: string;
  host: string;
  port: number;
} {
  assertNoControlCharacters(options.runtimePath, "runtimePath");
  assertNoControlCharacters(options.cliEntrypoint, "cliEntrypoint");
  assertNoControlCharacters(options.dataDir, "dataDir");
  assertNoControlCharacters(options.host, "host");

  const runtimePath = resolve(options.runtimePath);
  const runtimeDir = dirname(runtimePath);
  const cliEntrypoint = resolve(options.cliEntrypoint);
  const dataDir = resolve(options.dataDir);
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
  return { runtimePath, runtimeDir, cliEntrypoint, dataDir, host, port: options.port };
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
  const { runtimePath, runtimeDir, cliEntrypoint, dataDir, host, port } =
    resolveServeDefinitionInputs(options);
  if (options.envFilePath !== undefined) {
    assertNoControlCharacters(options.envFilePath, "envFilePath");
  }

  const envFilePath = options.envFilePath?.trim() || DEFAULT_ENV_FILE;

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
      `--dir ${quoteSystemdArg(dataDir)} --host ${escapeSystemdSpecifiers(host)} --port ${port}`,
    "Restart=on-failure",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// launchd plist rendering
// ---------------------------------------------------------------------------

/**
 * XML text escaping for a property list string value. `&` is replaced first so
 * the escapes introduced afterwards are not double-escaped; `"` and `'` are
 * escaped too, so a value can never terminate an attribute or a string early.
 * A literal CR is emitted as `&#13;`: XML parsers normalize a raw CR to LF, so
 * an env-file value with `\r\n` would otherwise lose the carriage return.
 */
function escapeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;")
    .replace(/\r/gu, "&#13;");
}

/** Marker shown instead of a secret env value in user-visible plist output. */
const REDACTED_ENV_VALUE = "[REDACTED]";

/**
 * XML 1.0 forbids these controls even when escaped. Tab (0x09), newline (0x0A)
 * and carriage return (0x0D) are *legal* XML whitespace and must survive: a
 * PEM or JSON value in `cortex.env` is a first-class plist string.
 */
const ILLEGAL_XML_CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

/** Screen one `<string>` env value for XML-illegal controls only. */
function assertXmlSafeEnvValue(value: string, field: string): void {
  if (ILLEGAL_XML_CONTROL_CHARACTERS.test(value)) {
    throw new CortexError(
      "invalid_request",
      `invalid ${field}: control characters other than tab/newline/CR are not allowed ` +
        `in a launchd property list`,
    );
  }
}

export interface LaunchdPlistOptions extends ServiceUnitOptions {
  /**
   * Operator `KEY=VALUE` pairs loaded from the env file at install time
   * (launchd has no `EnvironmentFile=` equivalent). `PATH` is always owned by
   * the plist and any caller-supplied `PATH` is dropped.
   */
  envVars?: Record<string, string>;
  /**
   * Replace every `envVars` value with `[REDACTED]` for display/`--json`/
   * `--dry-run` output. The on-disk plist is rendered without this flag, so
   * launchd still receives the real secrets from a `0600` file.
   */
  redactEnvValues?: boolean;
}

/**
 * Render a complete macOS LaunchAgent property list for one Cortex daemon.
 *
 * Deterministic like the systemd unit: re-installing is a byte-for-byte
 * idempotent write, `--dry-run` output diffs against the installed plist except
 * for env-file values, which are shown as [REDACTED] on display, and every
 * caller-supplied value is screened for control characters and XML escaped
 * before it lands in a `<string>`.
 *
 * The plist starts `cortex serve` with the same absolute interpreter, data
 * directory and validated host/port the systemd unit names. The env file is
 * *not* passed as `--env-file`: launchd cannot make it optional, so the values
 * are read at install time and rendered into `EnvironmentVariables` instead.
 */
export function renderLaunchdPlist(options: LaunchdPlistOptions): string {
  const serviceName = normalizeServiceName(options.serviceName);
  const label = launchdLabel(serviceName);
  const { runtimePath, runtimeDir, cliEntrypoint, dataDir, host, port } =
    resolveServeDefinitionInputs(options);

  const programArguments = [
    runtimePath,
    cliEntrypoint,
    "serve",
    "--dir",
    dataDir,
    "--host",
    host,
    "--port",
    String(port),
  ];

  const logPath = join(dataDir, "logs", "cortex.log");
  const environment: Array<[string, string]> = [
    ["PATH", `${runtimeDir}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`],
  ];
  for (const key of Object.keys(options.envVars ?? {}).sort()) {
    if (key === "PATH") continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
      throw new CortexError(
        "invalid_request",
        `invalid environment variable name "${key}": expected [A-Za-z_][A-Za-z0-9_]*`,
      );
    }
    const value = options.envVars?.[key] ?? "";
    assertXmlSafeEnvValue(value, `environment variable ${key}`);
    environment.push([key, options.redactEnvValues === true ? REDACTED_ENV_VALUE : value]);
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...programArguments.map((argument) => `    <string>${escapeXml(argument)}</string>`),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...environment.flatMap(([key, value]) => [
      `    <key>${escapeXml(key)}</key>`,
      `    <string>${escapeXml(value)}</string>`,
    ]),
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(logPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(logPath)}</string>`,
    "</dict>",
    "</plist>",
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

/** Injectable supervisor runner (`systemctl`, `launchctl`); tests pass recorders. */
export type CommandRunner = (
  args: string[],
) => SystemctlOutcome | Promise<SystemctlOutcome>;

/** Kept as the historical name so every existing caller keeps compiling. */
export type RunSystemctl = CommandRunner;

/** `launchctl` runner; same shape as the `systemctl` seam. */
export type RunLaunchctl = CommandRunner;

/** Production runner: never throws, reports `ENOENT` as an honest failure. */
export function defaultRunSystemctl(args: string[]): SystemctlOutcome {
  return spawnSupervisor("systemctl", args);
}

/** Production `launchctl` runner, identical failure reporting. */
export function defaultRunLaunchctl(args: string[]): SystemctlOutcome {
  return spawnSupervisor("launchctl", args);
}

function spawnSupervisor(binary: string, args: string[]): SystemctlOutcome {
  const result = spawnSync(binary, args, { encoding: "utf8" });
  const error = result.error as NodeJS.ErrnoException | undefined;
  if (error) {
    return {
      ok: false,
      stdout: result.stdout ?? "",
      stderr:
        error.code === "ENOENT"
          ? `${binary} not found on PATH`
          : `${error.code ?? "error"}: ${error.message}`,
    };
  }
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

async function runSafely(run: CommandRunner, args: string[]): Promise<SystemctlOutcome> {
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

/** One-line, scrubbed reason for a failed supervisor call. */
function commandFailureDetail(outcome: SystemctlOutcome): string {
  const raw = (outcome.stderr || outcome.stdout).trim();
  const first = raw.split("\n").map((line) => line.trim()).find((line) => line.length > 0);
  return first ?? "exit status non-zero";
}

// ---------------------------------------------------------------------------
// install / uninstall / status
// ---------------------------------------------------------------------------

export interface ServicePlatformOptions {
  /** Platform override so every macOS path is hermetically testable on Linux. */
  platform?: NodeJS.Platform;
  /** `launchd` domain uid (`gui/<uid>`); defaults to `process.getuid()`. */
  uid?: number;
  /** Injectable `launchctl` runner; defaults to spawning the real binary. */
  runLaunchctl?: RunLaunchctl;
}

export interface ServiceManageOptions extends ServicePlatformOptions {
  serviceName?: string;
  /** Unit directory; defaults to `~/.config/systemd/user` (systemd) or `~/Library/LaunchAgents` (launchd). */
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
  /**
   * Rendered definition for display, so `--dry-run` and `--json` can print it.
   * On launchd, every value loaded from `envFilePath` is redacted here (the
   * `0600` plist on disk keeps the real values).
   */
  unit: string;
  warnings: string[];
  systemctl: { daemonReload: boolean; enableNow: boolean };
  /** Which supervisor this result describes; absent only for legacy callers. */
  backend?: ServiceBackend;
  /** LaunchAgent label (`eco.cortex.<name>`) when `backend === "launchd"`. */
  label?: string;
  /** launchd-only outcome of `launchctl bootout` / `bootstrap`. */
  launchctl?: { bootout: boolean; bootstrap: boolean };
}

/**
 * Resolve which supervisor a call targets, from the explicit test override or
 * the real platform.
 */
function backendOf(options: ServicePlatformOptions): ServiceBackend {
  return serviceBackendFor(options.platform ?? process.platform);
}

/** `gui/<uid>` domain id; validated so it never becomes a launchctl option. */
function resolveUid(options: ServicePlatformOptions): number {
  const uid = options.uid ?? process.getuid?.() ?? 501;
  if (!Number.isInteger(uid) || uid < 0) {
    throw new CortexError(
      "invalid_request",
      `invalid uid ${String(uid)}: expected a non-negative integer`,
    );
  }
  return uid;
}

/**
 * Expand an `--env-file` value for launchd: `%h/…` becomes the absolute home
 * path, a relative path is resolved, and a systemd-only specifier such as `%t`
 * fails closed instead of naming a path launchd cannot read.
 */
export function resolveLaunchdEnvFilePath(raw?: string): string {
  const value = raw?.trim();
  if (value === undefined || value.length === 0) return defaultLaunchdEnvFile();
  assertNoControlCharacters(value, "--env-file", "a launchd property list");
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  if (value === "%h") return homedir();
  if (value.startsWith("%h/")) return join(homedir(), value.slice(3));
  if (value.startsWith("%")) {
    throw new CortexError(
      "invalid_request",
      `invalid --env-file "${value}": only the %h specifier can be expanded for a launchd ` +
        `LaunchAgent (launchd has no %t-style runtime directory)`,
    );
  }
  return resolve(value);
}

/**
 * Read the optional operator env file at install time.
 *
 * launchd has no `EnvironmentFile=`, and passing `--env-file` to `cortex serve`
 * would make a missing file fatal at login (that flag fails closed), so the
 * values are loaded once, at install. Returns `undefined` when the file does
 * not exist yet — first boot before the operator wrote it stays non-fatal.
 */
export function readLaunchdEnvVars(
  envFilePath: string,
): Record<string, string> | undefined {
  let raw: string;
  try {
    raw = readFileSync(envFilePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return parseLaunchdEnvFile(raw);
}

/**
 * Deliberately small `KEY=VALUE` reader for the LaunchAgent install path.
 *
 * `commands.ts` owns the full systemd `EnvironmentFile=` parser (continuations,
 * quote escapes); importing it here would be a cycle, and launchd only needs
 * the common subset: `#` comments, blanks, an optional `export ` prefix and
 * single/double quoted values. A line without an `=` is ignored, matching how
 * `EnvironmentFile=` treats operator files.
 */
function parseLaunchdEnvFile(raw: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/u)) {
    let line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2) {
      let end = 1;
      while (end < value.length) {
        if (quote === '"' && value[end] === "\\") {
          end += 2;
          continue;
        }
        if (value[end] === quote) break;
        end += 1;
      }
      const inner = value.slice(1, end);
      value =
        quote === '"'
          ? inner
              .replace(/\\n/gu, "\n")
              .replace(/\\t/gu, "\t")
              .replace(/\\"/gu, '"')
              .replace(/\\\\/gu, "\\")
          : inner;
    } else {
      const comment = value.search(/\s#/u);
      if (comment >= 0) value = value.slice(0, comment).trimEnd();
    }
    values[key] = value;
  }
  return values;
}


/**
 * `launchctl bootout` for one agent, tolerant of how it was loaded.
 *
 * The path form fails when the agent was bootstrapped from another
 * `--unit-dir`; the label form (`gui/<uid>/<label>`) then unloads that prior
 * instance best-effort. The path failure is returned when both fail, so its
 * message stays the reported reason.
 */
async function bootoutLaunchdAgent(
  run: CommandRunner,
  uid: number,
  label: string,
  unitPath: string,
): Promise<SystemctlOutcome> {
  const byPath = await runSafely(run, ["bootout", `gui/${uid}`, unitPath]);
  if (byPath.ok) return byPath;
  const byLabel = await runSafely(run, ["bootout", `gui/${uid}/${label}`]);
  return byLabel.ok ? byLabel : byPath;
}

/**
 * macOS path of `cortex service install`: write `~/Library/LaunchAgents/
 * eco.cortex.<name>.plist`, then `launchctl bootout` (best-effort, so an
 * already-loaded agent is replaced) followed by `launchctl bootstrap`.
 *
 * Fails closed before writing when the interpreter is missing or not
 * executable. When `launchctl` is absent or refuses the bootstrap (a headless
 * CI box, a non-GUI session) the plist still lands and the result honestly
 * reports `enabled: false, active: false` plus the exact manual command.
 *
 * `EnvironmentVariables` can embed `CORTEX_API_KEY`/`CORTEX_DATA_KEY`/
 * `CORTEX_LLM_API_KEY`, so the plist is written `0600` and the returned
 * `unit` (printed by `--dry-run` and `--json`) redacts every env-file value.
 */
export async function installLaunchdService(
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
  const cliResolution = resolveCliEntrypoint(options.cliEntrypoint);

  const serviceName = normalizeLaunchdServiceName(options.serviceName);
  const label = launchdLabel(serviceName);
  const unitDir = resolveUnitDir(options.unitDir, "launchd");
  const unitPath = resolveUnitPath(unitDir, serviceName, "launchd");
  const uid = resolveUid(options);
  const dataDir = resolve(options.dataDir);
  const manualCommand = manualLaunchdCommand(unitPath);
  const warnings: string[] = [];
  const dryRun = options.dryRun === true;

  const envFilePath = resolveLaunchdEnvFilePath(options.envFilePath);
  let envVars: Record<string, string> | undefined;
  try {
    envVars = readLaunchdEnvVars(envFilePath);
  } catch (error) {
    warnings.push(
      `env file ${envFilePath} could not be read (${(error as Error).message}); ` +
        `installing without it`,
    );
  }
  if (envVars === undefined) {
    warnings.push(
      `env file ${envFilePath} does not exist yet; launchd has no optional EnvironmentFile, ` +
        `so the LaunchAgent starts without it — write the file and re-run ` +
        `\`cortex service install\` to load it`,
    );
  } else if (Object.hasOwn(envVars, "PATH")) {
    warnings.push(
      `env file ${envFilePath} sets PATH; the LaunchAgent keeps the pinned runtime PATH ` +
        `so the interpreter and system bins stay resolvable`,
    );
  }

  const renderOptions = {
    runtimePath: resolution.runtimePath,
    cliEntrypoint: cliResolution,
    dataDir,
    host: options.host,
    port: options.port,
    serviceName,
    ...(envVars !== undefined ? { envVars } : {}),
  };
  // The plist launchd reads keeps the secrets (0600); the display/JSON copy
  // never does. Both are rendered from the same deterministic inputs.
  const unit = renderLaunchdPlist(renderOptions);
  const displayUnit =
    envVars !== undefined
      ? renderLaunchdPlist({ ...renderOptions, redactEnvValues: true })
      : unit;

  if (dryRun) {
    // `displayUnit` is the redacted render: env-file values never leave the
    // process in dry-run/JSON output; only the 0600 plist holds the real ones.
    warnings.push(
      `dry run: no plist written to ${unitPath} and no launchctl call made ` +
        `(env-file values are shown as [REDACTED]; remove --dry-run to install)`,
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
      unit: displayUnit,
      warnings,
      systemctl: { daemonReload: false, enableNow: false },
      backend: "launchd",
      label,
      launchctl: { bootout: false, bootstrap: false },
    };
  }

  mkdirSync(unitDir, { recursive: true, mode: 0o755 });
  // StandardOutPath/StandardErrorPath must exist before launchd redirects.
  mkdirSync(join(dataDir, "logs"), { recursive: true, mode: 0o755 });
  // 0600: the plist can carry API/data keys; `chmodSync` also tightens a
  // reinstall over a file this CLI previously wrote world-readable.
  writeFileSync(unitPath, unit, { encoding: "utf8", mode: 0o600 });
  chmodSync(unitPath, 0o600);

  const run = options.runLaunchctl ?? defaultRunLaunchctl;
  // Best-effort: "not loaded" is the normal state for a fresh install, and a
  // real launchctl problem surfaces on the bootstrap below.
  const bootout = await bootoutLaunchdAgent(run, uid, label, unitPath);
  const bootstrap = await runSafely(run, ["bootstrap", `gui/${uid}`, unitPath]);

  if (!bootstrap.ok) {
    warnings.push(
      `launchctl bootstrap gui/${uid} failed (${commandFailureDetail(bootstrap)}); ` +
        `the LaunchAgent plist is installed but not loaded — run: ${manualCommand}`,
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
      unit: displayUnit,
      warnings,
      systemctl: { daemonReload: false, enableNow: false },
      backend: "launchd",
      label,
      launchctl: { bootout: bootout.ok, bootstrap: false },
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
    unit: displayUnit,
    warnings,
    systemctl: { daemonReload: false, enableNow: false },
    backend: "launchd",
    label,
    launchctl: { bootout: bootout.ok, bootstrap: true },
  };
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
 *
 * On `darwin` this dispatches to `installLaunchdService`; the systemd behavior
 * below is unchanged.
 */
export async function installUserService(
  options: ServiceInstallOptions,
): Promise<ServiceInstallResult> {
  if (backendOf(options) === "launchd") return installLaunchdService(options);

  const resolution = resolveRuntimeBinary(options.runtimePath);
  if (!resolution.valid) {
    throw new CortexError(
      "invalid_request",
      `cortex service install: ${resolution.reason ?? "invalid interpreter"} ` +
        `(pass an absolute interpreter path such as ${process.execPath})`,
      { runtimePath: resolution.runtimePath },
    );
  }
  const cliResolution = resolveCliEntrypoint(options.cliEntrypoint);

  const serviceName = normalizeServiceName(options.serviceName);
  const unitDir = resolveUnitDir(options.unitDir, "systemd");
  const unitPath = resolveUnitPath(unitDir, serviceName, "systemd");
  const manualCommand = manualServiceCommand(serviceName);
  const unit = renderSystemdUserUnit({
    runtimePath: resolution.runtimePath,
    cliEntrypoint: cliResolution,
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
      backend: "systemd",
    };
  }

  mkdirSync(unitDir, { recursive: true, mode: 0o755 });
  writeFileSync(unitPath, unit, { encoding: "utf8", mode: 0o644 });
  chmodSync(unitPath, 0o644);

  const run = options.runSystemctl ?? defaultRunSystemctl;
  const reload = await runSafely(run, ["--user", "daemon-reload"]);
  if (!reload.ok) {
    warnings.push(
      `systemctl --user daemon-reload failed (${commandFailureDetail(reload)}); ` +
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
      backend: "systemd",
    };
  }

  const enable = await runSafely(run, ["--user", "enable", "--now", `${serviceName}.service`]);
  if (!enable.ok) {
    warnings.push(
      `systemctl --user enable --now failed (${commandFailureDetail(enable)}); ` +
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
      backend: "systemd",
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
    backend: "systemd",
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
  /** Which supervisor this result describes; absent only for legacy callers. */
  backend?: ServiceBackend;
  /** LaunchAgent label (`eco.cortex.<name>`) when `backend === "launchd"`. */
  label?: string;
  /** launchd-only outcome of `launchctl bootout`. */
  launchctl?: { bootout: boolean };
}

/**
 * macOS path of `cortex service uninstall`: `launchctl bootout gui/<uid>` then
 * remove the plist. An already-unloaded agent or an absent plist is a warning,
 * never a failure — the desired post-state already holds.
 */
export async function uninstallLaunchdService(
  options: ServiceManageOptions = {},
): Promise<ServiceUninstallResult> {
  const serviceName = normalizeLaunchdServiceName(options.serviceName);
  const label = launchdLabel(serviceName);
  const unitDir = resolveUnitDir(options.unitDir, "launchd");
  const unitPath = resolveUnitPath(unitDir, serviceName, "launchd");
  const uid = resolveUid(options);
  const manualCommand = manualLaunchdCommand(unitPath);
  const warnings: string[] = [];
  const dryRun = options.dryRun === true;

  if (dryRun) {
    warnings.push(
      `dry run: would run launchctl bootout gui/${uid} ${unitPath} and remove the plist ` +
        `(nothing removed)`,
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
      backend: "launchd",
      label,
      launchctl: { bootout: false },
    };
  }

  const run = options.runLaunchctl ?? defaultRunLaunchctl;
  const bootout = await bootoutLaunchdAgent(run, uid, label, unitPath);
  if (!bootout.ok) {
    warnings.push(
      `launchctl bootout gui/${uid} failed (${commandFailureDetail(bootout)}); ` +
        `removing the plist anyway`,
    );
  }

  let removed = false;
  if (existsSync(unitPath)) {
    rmSync(unitPath, { force: true });
    removed = true;
  } else {
    warnings.push(`LaunchAgent plist ${unitPath} was already absent`);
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
    backend: "launchd",
    label,
    launchctl: { bootout: bootout.ok },
  };
}

/**
 * `systemctl --user disable --now`, remove the unit file, `daemon-reload`.
 *
 * A missing unit file or an unavailable bus is a warning, never a failure: the
 * desired post-state ("not installed, not running") is already true. On
 * `darwin` this dispatches to `uninstallLaunchdService`.
 */
export async function uninstallUserService(
  options: ServiceManageOptions = {},
): Promise<ServiceUninstallResult> {
  if (backendOf(options) === "launchd") return uninstallLaunchdService(options);

  const serviceName = normalizeServiceName(options.serviceName);
  const unitDir = resolveUnitDir(options.unitDir, "systemd");
  const unitPath = resolveUnitPath(unitDir, serviceName, "systemd");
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
      backend: "systemd",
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
      `systemctl --user disable --now failed (${commandFailureDetail(disable)}); removing the unit file anyway`,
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
    warnings.push(`systemctl --user daemon-reload failed (${commandFailureDetail(reload)})`);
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
    backend: "systemd",
  };
}

export interface ServiceStatusOptions extends ServiceManageOptions {
  /** When supplied, the interpreter is validated and reported (never fatal). */
  runtimePath?: string;
  /**
   * Operator env file whose mtime is compared with the plist. The plist embeds
   * the env values read at install time, so a newer file means the agent runs
   * stale configuration.
   */
  envFilePath?: string;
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
  /** Which supervisor this result describes; absent only for legacy callers. */
  backend?: ServiceBackend;
  /** LaunchAgent label (`eco.cortex.<name>`) when `backend === "launchd"`. */
  label?: string;
  /** launchd-only pid parsed from `launchctl print`; null when not running/unknown. */
  pid?: number | null;
}

/** Parse the two useful lines of `launchctl print gui/<uid>/<label>` output. */
function parseLaunchdPrint(stdout: string): { state?: string; pid?: number } {
  const state = /^\s*state = (\S+)\s*$/mu.exec(stdout)?.[1];
  const rawPid = /^\s*pid = (\d+)\s*$/mu.exec(stdout)?.[1];
  const pid = rawPid !== undefined ? Number(rawPid) : undefined;
  return {
    ...(state !== undefined ? { state } : {}),
    ...(pid !== undefined && Number.isInteger(pid) ? { pid } : {}),
  };
}

/** Honest failure state for a `launchctl print` probe: absent vs. unknowable. */
function launchdPrintFailureState(probe: SystemctlOutcome): string {
  const printed = (probe.stderr || probe.stdout).trim();
  if (/could not find service/iu.test(printed)) return "not loaded";
  return "unknown";
}

/**
 * Read-only macOS status: plist presence plus `launchctl print
 * gui/<uid>/eco.cortex.<name>`.
 *
 * `enabled` mirrors systemd's `is-enabled`: the plist is registered, so the
 * agent starts at the next login. `active` is true only when launchctl reports
 * a running process (or a pid), and anything unparseable — including a missing
 * `launchctl` — degrades to `unknown` instead of guessing.
 */
export async function launchdServiceStatus(
  options: ServiceStatusOptions = {},
): Promise<ServiceStatusResult> {
  const serviceName = normalizeLaunchdServiceName(options.serviceName);
  const label = launchdLabel(serviceName);
  const unitDir = resolveUnitDir(options.unitDir, "launchd");
  const unitPath = resolveUnitPath(unitDir, serviceName, "launchd");
  const uid = resolveUid(options);
  const unitFilePresent = existsSync(unitPath);
  const manualCommand = manualLaunchdCommand(unitPath);
  const warnings: string[] = [];

  const run = options.runLaunchctl ?? defaultRunLaunchctl;
  const probe = await runSafely(run, ["print", `gui/${uid}/${label}`]);
  const parsed = parseLaunchdPrint(probe.stdout);
  const active =
    probe.ok && (parsed.state === "running" || parsed.pid !== undefined);
  const activeState = !probe.ok
    ? launchdPrintFailureState(probe)
    : parsed.state === "running"
      ? parsed.pid !== undefined
        ? `running (pid ${parsed.pid})`
        : "running"
      : parsed.state !== undefined
        ? parsed.state
        : parsed.pid !== undefined
          ? `running (pid ${parsed.pid})`
          : "loaded";
  const enabledState = unitFilePresent ? "loaded at login" : "not installed";

  if (!unitFilePresent) {
    warnings.push(
      `LaunchAgent plist ${unitPath} does not exist; run \`cortex service install\` to create it`,
    );
  }
  if (!probe.ok && activeState === "unknown") {
    warnings.push(
      `launchctl print gui/${uid}/${label} failed (${commandFailureDetail(probe)})`,
    );
  }

  // launchd never re-reads cortex.env: the plist embeds the values loaded at
  // install time, so a newer env file means the running agent is stale.
  let envFilePath: string | undefined;
  try {
    envFilePath = resolveLaunchdEnvFilePath(options.envFilePath);
  } catch {
    // A systemd-only specifier such as %t is not fatal for a read-only status.
    envFilePath = undefined;
  }
  if (unitFilePresent && envFilePath !== undefined && existsSync(envFilePath)) {
    try {
      if (statSync(envFilePath).mtimeMs > statSync(unitPath).mtimeMs) {
        warnings.push(
          `env file ${envFilePath} is newer than the LaunchAgent plist ${unitPath}; ` +
            `the plist embeds the values read at install time — re-run ` +
            `\`cortex service install\` to load the updated values`,
        );
      }
    } catch {
      // Vanished between existsSync and statSync: nothing to compare.
    }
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
    enabled: unitFilePresent,
    active,
    enabledState,
    activeState,
    runtimePath,
    runtimeValid,
    manualCommand,
    warnings,
    backend: "launchd",
    label,
    pid: parsed.pid ?? null,
  };
}

/**
 * Read-only status: unit-file presence plus `is-enabled` / `is-active`.
 *
 * Nothing here throws on a missing bus; every failure becomes a warning and a
 * plain `unknown` state, so `cortex service status` is safe to run anywhere.
 * On `darwin` this dispatches to `launchdServiceStatus`.
 */
export async function userServiceStatus(
  options: ServiceStatusOptions = {},
): Promise<ServiceStatusResult> {
  if (backendOf(options) === "launchd") return launchdServiceStatus(options);

  const serviceName = normalizeServiceName(options.serviceName);
  const unitDir = resolveUnitDir(options.unitDir, "systemd");
  const unitPath = resolveUnitPath(unitDir, serviceName, "systemd");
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
    backend: "systemd",
  };
}
