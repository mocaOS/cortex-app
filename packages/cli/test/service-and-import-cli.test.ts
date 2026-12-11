/**
 * Wave 4 / P4 — systemd `--user` service lifecycle, `CORTEX_HOST`/`CORTEX_PORT`
 * binding, `--env-file`, and the `import-v1` safety surface.
 *
 * Three contracts are under test:
 *
 *  1. A rendered unit can actually start: absolute `ExecStart=`, an explicit
 *     `PATH` that resolves the interpreter, the optional `EnvironmentFile=`,
 *     `Restart=on-failure` and `WantedBy=default.target` (spec 21 §4).
 *  2. Every `systemctl` call is injectable, so the suite never touches the host
 *     user bus and a headless box is reported honestly (installed but not
 *     enabled/active) instead of pretending the daemon runs.
 *  3. `import-v1` names the database, the embedder id/dim and the tier it wrote
 *     with, warns about the zero-config hash fallback and about concurrent
 *     daemon writers, and `--env-file` feeds the CLI without mutating
 *     `process.env`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { runCli, type CliRunResult } from "../src/index.ts";
import {
  DEFAULT_ENV_FILE,
  defaultCliEntrypoint,
  installUserService,
  manualServiceCommand,
  normalizeServiceName,
  parsePositivePort,
  renderSystemdUserUnit,
  resolveRuntimeBinary,
  resolveServeBinding,
  uninstallUserService,
  userServiceStatus,
  type RunSystemctl,
  type SystemctlOutcome,
} from "../src/service.ts";
import {
  expandHomePath,
  parseEnvFile,
  parseEnvFileContent,
  resolveUnitEnvFilePath,
} from "../src/commands.ts";

type Json = Record<string, any>;

const dirs: string[] = [];

function tempDir(prefix = "cortex-w4p4-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Minimal, ambient-free environment: no CORTEX_* leaks into these tests. */
function baseEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    HOME: process.env.HOME ?? "",
    PATH: process.env.PATH ?? "",
    ...extra,
  };
}

function parseJson(result: CliRunResult): Json {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

/** Run a synchronous helper and return its `CortexError.code`, if it throws one. */
function codeOfError(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

async function cli(
  args: string[],
  env: Record<string, string | undefined> = baseEnv(),
): Promise<CliRunResult> {
  return runCli([...args, "--json"], { env });
}

async function cliJson(
  args: string[],
  env: Record<string, string | undefined> = baseEnv(),
): Promise<{ result: CliRunResult; data: Json }> {
  const result = await cli(args, env);
  return { result, data: parseJson(result) };
}

// ---------------------------------------------------------------------------
// runtime binary resolution
// ---------------------------------------------------------------------------

describe("resolveRuntimeBinary", () => {
  test("accepts the running interpreter as an absolute, executable path", () => {
    const resolution = resolveRuntimeBinary();
    expect(resolution.valid).toBe(true);
    expect(resolution.runtimePath.startsWith("/")).toBe(true);
    expect(resolution.runtimePath).toBe(resolve(process.execPath));
    expect(resolution.runtimeDir).toBe(dirname(resolution.runtimePath));
    expect(resolution.reason).toBeUndefined();
  });

  test("fails closed for a missing interpreter", () => {
    const resolution = resolveRuntimeBinary("/definitely/not/a/cortex/interpreter");
    expect(resolution.valid).toBe(false);
    expect(resolution.reason).toContain("does not exist");
  });

  test("fails closed for a file that is not executable", () => {
    const dir = tempDir();
    const file = join(dir, "not-executable");
    writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    const resolution = resolveRuntimeBinary(file);
    expect(resolution.valid).toBe(false);
    expect(resolution.reason).toContain("not executable");
  });

  test("rejects a directory: X_OK alone would accept /tmp", () => {
    const resolution = resolveRuntimeBinary("/tmp");
    expect(resolution.valid).toBe(false);
    expect(resolution.reason).toContain("not a regular file");
  });

  test("rejects control characters in the interpreter path", () => {
    expect(codeOfError(() => resolveRuntimeBinary("/opt/bun\u0000"))).toBe("invalid_request");
    expect(codeOfError(() => resolveRuntimeBinary("/opt/bun\n/bin"))).toBe("invalid_request");
  });
});

// ---------------------------------------------------------------------------
// unit rendering
// ---------------------------------------------------------------------------

describe("renderSystemdUserUnit", () => {
  test("renders a startable user unit with an absolute ExecStart and explicit PATH", () => {
    const dir = tempDir();
    const dataDir = join(dir, "cortex data"); // a space must survive quoting
    const unit = renderSystemdUserUnit({
      runtimePath: process.execPath,
      cliEntrypoint: defaultCliEntrypoint(),
      dataDir,
      host: "127.0.0.1",
      port: 8787,
    });

    const execStart = unit
      .split("\n")
      .find((line) => line.startsWith("ExecStart="));
    expect(execStart).toBeDefined();
    const execLine = execStart as string;
    expect(execLine.startsWith(`ExecStart="${resolve(process.execPath)}" `)).toBe(true);
    expect(execLine).toContain(`"${defaultCliEntrypoint()}" serve`);
    expect(execLine).toContain(`--dir "${resolve(dataDir)}"`);
    expect(execLine).toContain("--host 127.0.0.1 --port 8787");
    // No shell/interpreter indirection that a non-login systemd PATH cannot resolve.
    expect(unit).not.toContain("env node");
    expect(unit).not.toContain("env bun");
    expect(unit).not.toMatch(/ExecStart=(?!")/u);

    expect(unit).toContain(`Environment="PATH=${dirname(resolve(process.execPath))}:/usr/local/bin:/usr/bin:/bin"`);
    expect(unit).toContain(`EnvironmentFile=-${DEFAULT_ENV_FILE}`);
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("RestartSec=3");
    expect(unit).toContain("Type=simple");
    expect(unit).toContain("After=network-online.target");
    expect(unit).toContain("WantedBy=default.target");
    expect(unit.startsWith("[Unit]")).toBe(true);
    expect(unit).toContain("[Service]");
    expect(unit).toContain("[Install]");
  });

  test("honors an explicit env file and service name, and rejects bad inputs", () => {
    const dir = tempDir();
    const unit = renderSystemdUserUnit({
      runtimePath: process.execPath,
      cliEntrypoint: defaultCliEntrypoint(),
      dataDir: dir,
      host: "0.0.0.0",
      port: 9000,
      envFilePath: "/etc/cortex/daemon.env",
      serviceName: "cortex-work",
    });
    expect(unit).toContain("EnvironmentFile=-/etc/cortex/daemon.env");
    expect(unit).toContain("Description=Cortex knowledge graph daemon (cortex-work.service)");
    expect(unit).toContain("--host 0.0.0.0 --port 9000");

    const base = {
      runtimePath: process.execPath,
      cliEntrypoint: defaultCliEntrypoint(),
      dataDir: dir,
      host: "127.0.0.1",
      port: 8787,
    };
    expect(() => renderSystemdUserUnit({ ...base, port: 70_000 })).toThrow(/invalid port/u);
    expect(() => renderSystemdUserUnit({ ...base, host: "127 .0.0.1" })).toThrow(/invalid host/u);
    expect(() => renderSystemdUserUnit({ ...base, serviceName: "bad/name" })).toThrow(
      /invalid service name/u,
    );
  });

  test("is deterministic: the same options render byte-identically", () => {
    const dir = tempDir();
    const options = {
      runtimePath: process.execPath,
      cliEntrypoint: defaultCliEntrypoint(),
      dataDir: dir,
      host: "127.0.0.1",
      port: 8787,
    };
    expect(renderSystemdUserUnit(options)).toBe(renderSystemdUserUnit(options));
  });

  test("rejects control-character injection in every unit field", () => {
    const base = () => ({
      runtimePath: process.execPath,
      cliEntrypoint: defaultCliEntrypoint(),
      dataDir: tempDir(),
      host: "127.0.0.1",
      port: 8787,
    });

    // A newline would start a new directive (`EnvironmentFile=/etc/shadow`).
    expect(
      codeOfError(() =>
        renderSystemdUserUnit({
          ...base(),
          dataDir: "/tmp/cortex\nEnvironmentFile=/etc/shadow",
        }),
      ),
    ).toBe("invalid_request");
    expect(
      codeOfError(() =>
        renderSystemdUserUnit({
          ...base(),
          cliEntrypoint: "/opt/cortex/bin.ts\nExecStartPre=/bin/sh -c bad",
        }),
      ),
    ).toBe("invalid_request");
    expect(
      codeOfError(() => renderSystemdUserUnit({ ...base(), runtimePath: "/opt/bun\u0001" })),
    ).toBe("invalid_request");
    expect(
      codeOfError(() => renderSystemdUserUnit({ ...base(), host: "127.0.0.1\r" })),
    ).toBe("invalid_request");
    expect(
      codeOfError(() =>
        renderSystemdUserUnit({ ...base(), envFilePath: "/etc/cortex.env\nRootDirectory=/" }),
      ),
    ).toBe("invalid_request");
    expect(
      codeOfError(() => renderSystemdUserUnit({ ...base(), serviceName: "cortex\nHack" })),
    ).toBe("invalid_request");
    expect(
      codeOfError(() => renderSystemdUserUnit({ ...base(), serviceName: "cortex\u007f" })),
    ).toBe("invalid_request");
  });

  test("escapes %, quotes and backslashes in ExecStart and Environment=PATH", () => {
    const weird = '/opt/we"ird\\path%H/bin';
    const unit = renderSystemdUserUnit({
      runtimePath: weird,
      cliEntrypoint: '/opt/we"ird\\path%H/bin.ts',
      dataDir: "/tmp/%n data",
      host: "127.0.0.1",
      port: 8787,
    });

    // `%H` and `%n` are systemd specifiers: literal percents must be doubled.
    expect(unit).toContain('ExecStart="/opt/we\\"ird\\\\path%%H/bin" "/opt/we\\"ird\\\\path%%H/bin.ts" serve');
    expect(unit).toContain(
      'Environment="PATH=/opt/we\\"ird\\\\path%%H:/usr/local/bin:/usr/bin:/bin"',
    );
    expect(unit).toContain('--dir "/tmp/%%n data"');
    expect(unit.includes("/tmp/%n data")).toBe(false);
    expect(unit.includes("%H/bin:/usr/local")).toBe(false);
  });

  test("normalizeServiceName rejects a leading dash and control characters", () => {
    expect(codeOfError(() => normalizeServiceName("-H"))).toBe("invalid_request");
    expect(codeOfError(() => normalizeServiceName("--now"))).toBe("invalid_request");
    expect(codeOfError(() => normalizeServiceName("cortex\nbad"))).toBe("invalid_request");
    expect(normalizeServiceName("cortex@work")).toBe("cortex@work");
    expect(normalizeServiceName("cortex.service")).toBe("cortex");
  });

  test("rejects a relative EnvironmentFile path that systemd would silently ignore", () => {
    const base = {
      runtimePath: process.execPath,
      cliEntrypoint: defaultCliEntrypoint(),
      dataDir: tempDir(),
      host: "127.0.0.1",
      port: 8787,
    };
    expect(
      codeOfError(() => renderSystemdUserUnit({ ...base, envFilePath: "./daemon.env" })),
    ).toBe("invalid_request");
    expect(
      renderSystemdUserUnit({ ...base, envFilePath: "/etc/cortex/daemon.env" }),
    ).toContain("EnvironmentFile=-/etc/cortex/daemon.env");
    expect(renderSystemdUserUnit({ ...base, envFilePath: "%h/.config/cortex/cortex.env" })).toContain(
      "EnvironmentFile=-%h/.config/cortex/cortex.env",
    );
  });
});

// ---------------------------------------------------------------------------
// install / uninstall / status with an injected systemctl
// ---------------------------------------------------------------------------

interface Recorder {
  runSystemctl: RunSystemctl;
  calls: string[][];
}

function recorder(
  handler: (args: string[]) => SystemctlOutcome = () => ({
    ok: true,
    stdout: "",
    stderr: "",
  }),
): Recorder {
  const calls: string[][] = [];
  return {
    calls,
    runSystemctl: (args) => {
      calls.push(args);
      return handler(args);
    },
  };
}

const UNIT_BASE = () => ({
  runtimePath: process.execPath,
  cliEntrypoint: defaultCliEntrypoint(),
  dataDir: "/tmp/cortex-data",
  host: "127.0.0.1",
  port: 8787,
});

describe("installUserService", () => {
  test("--dry-run writes nothing and calls no systemd command, but renders the unit", async () => {
    const unitDir = tempDir();
    const rec = recorder();
    const result = await installUserService({
      ...UNIT_BASE(),
      unitDir,
      dryRun: true,
      runSystemctl: rec.runSystemctl,
    });

    expect(result.dryRun).toBe(true);
    expect(result.installed).toBe(false);
    expect(result.enabled).toBe(false);
    expect(result.active).toBe(false);
    expect(rec.calls).toEqual([]);
    expect(result.unitPath).toBe(join(unitDir, "cortex.service"));
    expect(result.warnings.join("\n")).toContain("dry run");
    expect(result.unit).toContain(`ExecStart="${resolve(process.execPath)}"`);
    expect(result.unit).toContain("WantedBy=default.target");
    expect(manualServiceCommand()).toBe(
      "systemctl --user daemon-reload && systemctl --user enable --now cortex.service",
    );
    expect(result.manualCommand).toBe(manualServiceCommand());

    let present = true;
    try {
      statSync(result.unitPath);
    } catch {
      present = false;
    }
    expect(present).toBe(false);
  });

  test("installs 0644, reloads systemd and enables the unit", async () => {
    const unitDir = tempDir();
    const rec = recorder();
    const result = await installUserService({
      ...UNIT_BASE(),
      unitDir,
      runSystemctl: rec.runSystemctl,
    });

    expect(result.installed).toBe(true);
    expect(result.enabled).toBe(true);
    expect(result.active).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(rec.calls).toEqual([
      ["--user", "daemon-reload"],
      ["--user", "enable", "--now", "cortex.service"],
    ]);

    const written = readFileSync(result.unitPath, "utf8");
    expect(written).toBe(result.unit);
    expect(written).toContain(`ExecStart="${resolve(process.execPath)}"`);
    expect(written).toContain(`Environment="PATH=${dirname(resolve(process.execPath))}:`);
    const mode = statSync(result.unitPath).mode & 0o777;
    expect(mode).toBe(0o644);
  });

  test("a headless box reports installed-but-not-enabled with the manual command", async () => {
    const unitDir = tempDir();
    const rec = recorder(() => ({
      ok: false,
      stdout: "",
      stderr: "Failed to connect to bus: No such file or directory",
    }));
    const result = await installUserService({
      ...UNIT_BASE(),
      unitDir,
      runSystemctl: rec.runSystemctl,
    });

    expect(result.installed).toBe(true);
    expect(result.enabled).toBe(false);
    expect(result.active).toBe(false);
    expect(result.systemctl).toEqual({ daemonReload: false, enableNow: false });
    expect(result.manualCommand).toContain("systemctl --user daemon-reload");
    expect(result.manualCommand).toContain("enable --now cortex.service");
    const warnings = result.warnings.join("\n");
    expect(warnings).toContain("daemon-reload failed");
    expect(warnings).toContain("Failed to connect to bus");
    expect(warnings).toContain(result.manualCommand);
    // The unit is really on disk even though the bus is absent.
    expect(readFileSync(result.unitPath, "utf8")).toContain("[Install]");
  });

  test("a failing enable --now keeps the unit and never claims it is active", async () => {
    const unitDir = tempDir();
    const rec = recorder((args) =>
      args.includes("enable")
        ? { ok: false, stdout: "", stderr: "Failed to enable unit: unit files may be masked" }
        : { ok: true, stdout: "", stderr: "" },
    );
    const result = await installUserService({
      ...UNIT_BASE(),
      unitDir,
      runSystemctl: rec.runSystemctl,
    });

    expect(result.installed).toBe(true);
    expect(result.enabled).toBe(false);
    expect(result.active).toBe(false);
    expect(result.systemctl).toEqual({ daemonReload: true, enableNow: false });
    expect(result.warnings.join("\n")).toContain("enable --now failed");
    expect(result.warnings.join("\n")).toContain(result.manualCommand);
  });

  test("fails closed before writing when the interpreter is invalid", async () => {
    const unitDir = tempDir();
    const rec = recorder();
    let caught: unknown;
    try {
      await installUserService({
        ...UNIT_BASE(),
        runtimePath: "/no/such/bun",
        unitDir,
        runSystemctl: rec.runSystemctl,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("does not exist");
    expect((caught as { code?: string }).code).toBe("invalid_request");
    expect(rec.calls).toEqual([]);
    let present = true;
    try {
      statSync(join(unitDir, "cortex.service"));
    } catch {
      present = false;
    }
    expect(present).toBe(false);
  });
});

describe("uninstallUserService", () => {
  test("disables, removes the unit file and reloads", async () => {
    const unitDir = tempDir();
    const unitPath = join(unitDir, "cortex.service");
    writeFileSync(unitPath, "[Unit]\n");
    const rec = recorder();
    const result = await uninstallUserService({ unitDir, runSystemctl: rec.runSystemctl });

    expect(result.removed).toBe(true);
    expect(result.enabled).toBe(false);
    expect(result.active).toBe(false);
    expect(rec.calls).toEqual([
      ["--user", "disable", "--now", "cortex.service"],
      ["--user", "daemon-reload"],
    ]);
    let present = true;
    try {
      statSync(unitPath);
    } catch {
      present = false;
    }
    expect(present).toBe(false);
  });

  test("--dry-run keeps the unit file and calls nothing", async () => {
    const unitDir = tempDir();
    const unitPath = join(unitDir, "cortex.service");
    writeFileSync(unitPath, "[Unit]\n");
    const rec = recorder();
    const result = await uninstallUserService({
      unitDir,
      dryRun: true,
      runSystemctl: rec.runSystemctl,
    });

    expect(result.dryRun).toBe(true);
    expect(result.removed).toBe(false);
    expect(rec.calls).toEqual([]);
    expect(result.warnings.join("\n")).toContain("dry run");
    expect(readFileSync(unitPath, "utf8")).toBe("[Unit]\n");
  });

  test("an already-absent unit is a warning, not a failure", async () => {
    const unitDir = tempDir();
    const result = await uninstallUserService({
      unitDir,
      runSystemctl: recorder().runSystemctl,
    });
    expect(result.removed).toBe(false);
    expect(result.warnings.join("\n")).toContain("already absent");
  });
});

describe("userServiceStatus", () => {
  test("reports the unit file plus enabled/active states", async () => {
    const unitDir = tempDir();
    writeFileSync(join(unitDir, "cortex.service"), "[Unit]\n");
    const rec = recorder((args) => ({
      ok: args.includes("is-enabled") || args.includes("is-active"),
      stdout: args.includes("is-enabled") ? "enabled\n" : "active\n",
      stderr: "",
    }));
    const result = await userServiceStatus({
      unitDir,
      runtimePath: process.execPath,
      runSystemctl: rec.runSystemctl,
    });

    expect(result.unitFilePresent).toBe(true);
    expect(result.enabled).toBe(true);
    expect(result.active).toBe(true);
    expect(result.enabledState).toBe("enabled");
    expect(result.activeState).toBe("active");
    expect(result.runtimeValid).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(rec.calls).toEqual([
      ["--user", "is-enabled", "cortex.service"],
      ["--user", "is-active", "cortex.service"],
    ]);
  });

  test("honestly reports a missing unit file and an unavailable bus", async () => {
    const unitDir = tempDir();
    const rec = recorder(() => ({
      ok: false,
      stdout: "",
      stderr: "Failed to connect to bus: No such file or directory",
    }));
    const result = await userServiceStatus({
      unitDir,
      runtimePath: "/no/such/bun",
      runSystemctl: rec.runSystemctl,
    });

    expect(result.unitFilePresent).toBe(false);
    expect(result.enabled).toBe(false);
    expect(result.active).toBe(false);
    expect(result.enabledState).toContain("Failed to connect to bus");
    expect(result.runtimeValid).toBe(false);
    expect(result.warnings.join("\n")).toContain("cortex service install");
    expect(result.warnings.join("\n")).toContain("does not exist");
    expect(result.manualCommand).toContain("enable --now cortex.service");
  });
});

// ---------------------------------------------------------------------------
// `cortex service` CLI surface
// ---------------------------------------------------------------------------

describe("cortex service CLI", () => {
  test("install --dry-run renders the unit and writes nothing", async () => {
    const unitDir = tempDir();
    const { result, data } = await cliJson([
      "service",
      "install",
      "--unit-dir",
      unitDir,
      "--dir",
      join(unitDir, "data"),
      "--host",
      "127.0.0.1",
      "--port",
      "9123",
      "--dry-run",
    ]);
    expect(result.exitCode).toBe(0);
    expect(data.command).toBe("service");
    expect(data.action).toBe("install");
    expect(data.dryRun).toBe(true);
    expect(data.installed).toBe(false);
    expect(data.unitPath).toBe(join(unitDir, "cortex.service"));
    expect(data.unit).toContain(`ExecStart="${resolve(process.execPath)}"`);
    expect(data.unit).toContain("--host 127.0.0.1 --port 9123");
    let present = true;
    try {
      statSync(join(unitDir, "cortex.service"));
    } catch {
      present = false;
    }
    expect(present).toBe(false);
  });

  test("rejects an unknown action and an out-of-range port", async () => {
    const badAction = await cli(["service", "restart"]);
    expect(badAction.exitCode).toBe(2);
    expect((parseJson(badAction) as Json).code).toBe("invalid_request");

    const badPort = await cli([
      "service",
      "install",
      "--unit-dir",
      tempDir(),
      "--port",
      "70000",
      "--dry-run",
    ]);
    expect(badPort.exitCode).toBe(2);
    expect((parseJson(badPort) as Json).error).toContain("between 1 and 65535");
  });

  test("`service install --env-file` names the unit EnvironmentFile without reading it", async () => {
    const unitDir = tempDir();
    const { data } = await cliJson([
      "service",
      "install",
      "--unit-dir",
      unitDir,
      "--env-file",
      "/definitely/missing/daemon.env",
      "--dry-run",
    ]);
    expect(data.unit).toContain("EnvironmentFile=-/definitely/missing/daemon.env");
  });

  test("a relative --env-file is resolved to an absolute EnvironmentFile", async () => {
    const unitDir = tempDir();
    const { data } = await cliJson([
      "service",
      "install",
      "--unit-dir",
      unitDir,
      "--env-file",
      "./daemon.env",
      "--dry-run",
    ]);
    const absolute = resolve("./daemon.env");
    expect(absolute.startsWith("/")).toBe(true);
    expect(data.unit).toContain(`EnvironmentFile=-${absolute}`);
    expect(data.unit).not.toContain("EnvironmentFile=-./daemon.env");

    // The default stays a systemd specifier, never made absolute.
    const defaulted = await cliJson(["service", "install", "--unit-dir", unitDir, "--dry-run"]);
    expect(defaulted.data.unit).toContain(`EnvironmentFile=-${DEFAULT_ENV_FILE}`);
    expect(DEFAULT_ENV_FILE.startsWith("%")).toBe(true);
  });

  test("`--unit-dir` expands ~ like --dir does", async () => {
    const { data } = await cliJson(["service", "install", "--unit-dir", "~/units", "--dry-run"]);
    expect(data.unitPath).toBe(join(homedir(), "units", "cortex.service"));
    expect(data.unitPath.includes("~")).toBe(false);
  });

  test("expandHomePath and resolveUnitEnvFilePath keep specifiers, absolutize paths", () => {
    const home = homedir();
    expect(expandHomePath("~")).toBe(home);
    expect(expandHomePath("~/cortex.env")).toBe(join(home, "cortex.env"));
    expect(expandHomePath(" /srv/cortex.env ")).toBe("/srv/cortex.env");
    expect(resolveUnitEnvFilePath("%h/.config/cortex/cortex.env")).toBe(
      "%h/.config/cortex/cortex.env",
    );
    expect(resolveUnitEnvFilePath("%t/cortex.env")).toBe("%t/cortex.env");
    expect(resolveUnitEnvFilePath("./daemon.env")).toBe(resolve("./daemon.env"));
    expect(resolveUnitEnvFilePath("~/daemon.env")).toBe(join(home, "daemon.env"));
    expect(resolveUnitEnvFilePath("/etc/cortex/daemon.env")).toBe("/etc/cortex/daemon.env");
  });

  test("the help text documents the service command and --env-file", async () => {
    const help = await runCli(["--help"], { env: baseEnv() });
    expect(help.stdout).toContain("service [install|status|uninstall]");
    expect(help.stdout).toContain("--env-file <path>");
    expect(help.stdout).toContain("--allow-default-embedder");
  });

  test("--help and --version win over a missing --env-file", async () => {
    const missing = join(tempDir(), "missing.env");

    const help = await runCli(["--help", "--env-file", missing], { env: baseEnv() });
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("Usage: cortex <command> [options]");
    expect(help.stderr).toBe("");
    expect(help.result).toMatchObject({ success: true, name: "cortex" });

    const version = await runCli(["--version", "--env-file", missing], { env: baseEnv() });
    expect(version.exitCode).toBe(0);
    expect(version.stdout).toContain("cortex 2.0.0");
    expect(version.stderr).toBe("");
  });
});

// ---------------------------------------------------------------------------
// CORTEX_HOST / CORTEX_PORT (already in .env.example) and flag precedence
// ---------------------------------------------------------------------------

describe("serve bind precedence", () => {
  test("flags > daemon env > defaults", () => {
    expect(resolveServeBinding({})).toMatchObject({
      host: "127.0.0.1",
      port: 8787,
      hostSource: "default",
      portSource: "default",
    });
    expect(resolveServeBinding({ CORTEX_HOST: "0.0.0.0", CORTEX_PORT: "9100" })).toMatchObject({
      host: "0.0.0.0",
      port: 9100,
      hostSource: "env",
      portSource: "env",
    });
    expect(
      resolveServeBinding(
        { CORTEX_HOST: "0.0.0.0", CORTEX_PORT: "9100" },
        { host: "127.0.0.1", port: 9200 },
      ),
    ).toMatchObject({
      host: "127.0.0.1",
      port: 9200,
      hostSource: "flag",
      portSource: "flag",
    });
  });

  test("invalid or missing ports fall back to the default, explicit 0 is honored", () => {
    expect(parsePositivePort(undefined)).toBeUndefined();
    expect(parsePositivePort("")).toBeUndefined();
    expect(parsePositivePort("not-a-port")).toBeUndefined();
    expect(parsePositivePort("0")).toBeUndefined();
    expect(parsePositivePort("65536")).toBeUndefined();
    expect(parsePositivePort("8788")).toBe(8788);
    expect(resolveServeBinding({ CORTEX_PORT: "garbage" }).port).toBe(8787);
    expect(resolveServeBinding({}, { port: 0 })).toMatchObject({
      port: 0,
      portSource: "flag",
    });
  });

  /** Bind a throwaway loopback server to learn a free port, then release it. */
  function freePort(): number {
    const probe = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const port = probe.port;
    probe.stop(true);
    if (port === undefined) throw new Error("Bun.serve did not report a bound port");
    return port;
  }

  async function runServe(
    env: Record<string, string | undefined>,
    flags: string[] = [],
  ): Promise<{ stdout: string; result: CliRunResult }> {
    const dataDir = tempDir();
    let stdout = "";
    const pending = runCli(["serve", "--dir", dataDir, "--json", ...flags], {
      env: baseEnv(env),
      stdout: (chunk) => {
        stdout += chunk;
      },
      stderr: () => {
        /* request logs are irrelevant here */
      },
    });
    const deadline = Date.now() + 15_000;
    while (!stdout.includes('"command":"serve"') && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    }
    process.emit("SIGINT");
    const result = await pending;
    return { stdout, result };
  }

  test("commandServe honors CORTEX_HOST and CORTEX_PORT when flags are omitted", async () => {
    const port = freePort();
    const { stdout, result } = await runServe({
      CORTEX_HOST: "127.0.0.2",
      CORTEX_PORT: String(port),
    });
    expect(result.exitCode).toBe(0);
    const body = JSON.parse(stdout.trim()) as Json;
    expect(body.port).toBe(port);
    expect(body.portSource).toBe("env");
    expect(body.host).toBe("127.0.0.2");
    expect(body.hostSource).toBe("env");
    expect(body.url).toBe(`http://127.0.0.2:${port}`);
  });

  test("explicit --host/--port override the daemon env", async () => {
    const envPort = freePort();
    const { stdout, result } = await runServe(
      { CORTEX_HOST: "127.0.0.2", CORTEX_PORT: String(envPort) },
      ["--host", "127.0.0.1", "--port", "0"],
    );
    expect(result.exitCode).toBe(0);
    const body = JSON.parse(stdout.trim()) as Json;
    expect(body.host).toBe("127.0.0.1");
    expect(body.hostSource).toBe("flag");
    expect(body.portSource).toBe("flag");
    expect(body.port).toBeGreaterThan(0);
    expect(body.port).not.toBe(envPort);
  });
});

// ---------------------------------------------------------------------------
// --env-file
// ---------------------------------------------------------------------------

describe("parseEnvFileContent", () => {
  test("parses comments, blanks, export, quotes and inline comments", () => {
    const parsed = parseEnvFileContent(
      [
        "# operator daemon env",
        "",
        "CORTEX_DATA_DIR='/srv/cortex data'   ",
        'export CORTEX_EMBEDDING_MODEL="text-embedding-3-small"',
        "CORTEX_EMBEDDING_DIM=1536 # Matryoshka width",
        "API_KEY=abc\\ndef",
        'QUOTED="line1\\nline2 with \\"quotes\\""',
        "not a key value line",
        "1INVALID=ignored",
        "   # indented comment",
      ].join("\n"),
    );

    expect(parsed.CORTEX_DATA_DIR).toBe("/srv/cortex data");
    expect(parsed.CORTEX_EMBEDDING_MODEL).toBe("text-embedding-3-small");
    expect(parsed.CORTEX_EMBEDDING_DIM).toBe("1536");
    expect(parsed.API_KEY).toBe("abc\\ndef"); // unquoted: backslash stays literal
    expect(parsed.QUOTED).toBe('line1\nline2 with "quotes"');
    expect(parsed["1INVALID"]).toBeUndefined();
    expect(Object.keys(parsed)).not.toContain("not a key value line");
  });

  test("joins trailing-backslash continuation lines like EnvironmentFile=", () => {
    const parsed = parseEnvFileContent(
      "CONTINUED=abc\\\ndef\nTWO=tail\\\\\nNEXT=ok\n",
    );
    expect(parsed.CONTINUED).toBe("abcdef");
    // An even number of trailing backslashes is a literal, not a continuation.
    expect(parsed.TWO).toBe("tail\\\\");
    expect(parsed.NEXT).toBe("ok");
  });
});

describe("--env-file at the CLI", () => {
  function writeEnvFile(dir: string): string {
    const file = join(dir, "daemon.env");
    writeFileSync(
      file,
      [
        "# Cortex daemon env (systemd EnvironmentFile= format)",
        "export CORTEX_DATA_DIR=" + `"${join(dir, "env-data")}"`,
        "CORTEX_EMBEDDING_MODEL=text-embedding-3-small",
        "CORTEX_EMBEDDING_BASE_URL=http://127.0.0.1:9/v1",
        "CORTEX_EMBEDDING_DIM=1536  # Matryoshka width",
        "",
      ].join("\n"),
    );
    return file;
  }

  test("parseEnvFile fails closed on a missing file", () => {
    expect(() => parseEnvFile(join(tempDir(), "missing.env"))).toThrow(/could not be read/u);
  });

  test("loads the file into this invocation without mutating process.env", async () => {
    const dir = tempDir();
    const envFile = writeEnvFile(dir);
    const before = {
      model: process.env.CORTEX_EMBEDDING_MODEL,
      base: process.env.CORTEX_EMBEDDING_BASE_URL,
      dim: process.env.CORTEX_EMBEDDING_DIM,
    };

    const init = await cliJson(["init", "--env-file", envFile]);
    expect(init.result.exitCode).toBe(0);
    expect(init.data.dataDir).toBe(join(dir, "env-data"));

    expect(process.env.CORTEX_EMBEDDING_MODEL).toBe(before.model);
    expect(process.env.CORTEX_EMBEDDING_BASE_URL).toBe(before.base);
    expect(process.env.CORTEX_EMBEDDING_DIM).toBe(before.dim);
  });

  test("the loaded embedder env is what import-v1 reports (no hash fallback)", async () => {
    const dir = tempDir();
    const envFile = writeEnvFile(dir);
    const source = writeV1Dir(dir);
    const dataDir = join(dir, "data");
    await cliJson(["init", "--dir", dataDir]);

    const { result, data } = await cliJson([
      "import-v1",
      source,
      "--dir",
      dataDir,
      "--dry-run",
      "--env-file",
      envFile,
    ]);
    expect(result.exitCode).toBe(0);
    expect(data.embedderId).toBe("openai-compatible:text-embedding-3-small");
    expect(data.embedderDim).toBe(1536);
    expect(data.tier).toBe("embeddings");
    // `--dry-run` never writes, so neither the hash nor the writer warning applies.
    const warnings = (data.warnings as string[]).join("\n");
    expect(warnings).not.toContain("no embedding endpoint");
    expect(warnings).not.toContain("writes ");
  });

  test("file values win over the shell env for that invocation", async () => {
    const dir = tempDir();
    const envFile = writeEnvFile(dir);
    const shellDir = join(dir, "shell-data");
    const { data } = await cliJson(["init", "--env-file", envFile], baseEnv({
      CORTEX_DATA_DIR: shellDir,
    }));
    expect(data.dataDir).toBe(join(dir, "env-data"));
  });

  test("a missing --env-file fails closed with invalid_request", async () => {
    const missing = join(tempDir(), "nope.env");
    const result = await cli(["init", "--env-file", missing]);
    expect(result.exitCode).toBe(1);
    const envelope = parseJson(result);
    expect(envelope.success).toBe(false);
    expect(envelope.code).toBe("invalid_request");
    expect(envelope.error).toContain("could not be read");
    expect(envelope.error).toContain(missing);
  });
});

// ---------------------------------------------------------------------------
// import-v1 safety surface
// ---------------------------------------------------------------------------

function writeV1Dir(dir: string): string {
  const source = join(dir, "v1lib");
  mkdirSync(source, { recursive: true });
  writeFileSync(
    join(source, "manifest.json"),
    JSON.stringify({
      version: "1.0",
      embedding_model: "text-embedding-3-small",
      embedding_dimension: 1536,
    }),
  );
  writeFileSync(
    join(source, "documents.ndjson"),
    `${JSON.stringify({
      id: "doc_1",
      title: "Release policy",
      content: "Releases happen on Friday after the freeze.",
      uri: "v1://documents/1",
    })}\n`,
  );
  return source;
}

describe("cortex import-v1 diagnostics", () => {
  test("surfaces target DB, embedder id/dim, tier, and both safety warnings", async () => {
    const dir = tempDir();
    const source = writeV1Dir(dir);
    const dataDir = join(dir, "data");
    await cliJson(["init", "--dir", dataDir]);

    const blocked = await cliJson(["import-v1", source, "--dir", dataDir]);
    expect(blocked.result.exitCode).not.toBe(0);
    expect(blocked.data.code).toBe("v1_import.embedder_mismatch");

    const { result, data } = await cliJson([
      "import-v1",
      source,
      "--dir",
      dataDir,
      "--allow-default-embedder",
    ]);
    expect(result.exitCode).toBe(0);
    expect(data.targetDb).toBe(join(dataDir, "cortex.db"));
    expect(data.embedderId).toBe("cortex-ngram-hash-v2@256");
    expect(data.embedderDim).toBe(256);
    expect(data.tier).toBe("basic");
    expect(data.embeddingCompatible).toBe(false);

    const warnings = (data.warnings as string[]).join("\n");
    // Zero-config hash fallback: name it, and point at --env-file.
    expect(warnings).toContain("no embedding endpoint");
    expect(warnings).toContain("cortex-ngram-hash-v2@256");
    expect(warnings).toContain("--env-file");
    // Single-writer concurrency warning names the actual database.
    expect(warnings).toContain(data.targetDb);
    expect(warnings).toContain("cortex serve");
    expect(warnings).toContain("embedder_mismatch");
    // The archive declared a real model the hash embedder cannot match.
    expect(warnings).toContain("text-embedding-3-small");
    // Post-import verification hint, including the reembed path.
    expect(data.verification.command).toContain("cortex verify");
    expect(data.verification.reembed).toContain("reembed");
  });

  test("--dry-run reports diagnostics without the write-side warnings", async () => {
    const dir = tempDir();
    const source = writeV1Dir(dir);
    const dataDir = join(dir, "data");
    await cliJson(["init", "--dir", dataDir]);

    const { data } = await cliJson(["import-v1", source, "--dir", dataDir, "--dry-run"]);
    expect(data.dryRun).toBe(true);
    expect(data.targetDb).toBe(join(dataDir, "cortex.db"));
    expect(data.tier).toBe("basic");
    const warnings = (data.warnings as string[]).join("\n");
    expect(warnings).toContain("text-embedding-3-small");
    expect(warnings).not.toContain("no embedding endpoint");
    expect(warnings).not.toContain("cortex serve");
    expect(data.verification.reembed).toContain("reembed");
  });

  test("--allow-default-embedder is a boolean flag and is forwarded", async () => {
    const dir = tempDir();
    const source = writeV1Dir(dir);
    const dataDir = join(dir, "data");
    await cliJson(["init", "--dir", dataDir]);

    const dry = await cliJson([
      "import-v1",
      source,
      "--dir",
      dataDir,
      "--dry-run",
      "--allow-default-embedder",
    ]);
    expect(dry.result.exitCode).toBe(0);
    expect(dry.data.allowDefaultEmbedder).toBe(true);

    const real = await cliJson([
      "import-v1",
      source,
      "--dir",
      dataDir,
      "--allow-default-embedder",
    ]);
    expect(real.result.exitCode).toBe(0);
    expect(real.data.allowDefaultEmbedder).toBe(true);
    expect(real.data.evidenceCreated).toBeGreaterThan(0);
  });

  test("human output names the database, embedder, tier and next steps", async () => {
    const dir = tempDir();
    const source = writeV1Dir(dir);
    const dataDir = join(dir, "data");
    await cliJson(["init", "--dir", dataDir]);

    const result = await runCli(
      ["import-v1", source, "--dir", dataDir, "--allow-default-embedder"],
      {
        env: baseEnv(),
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`database : ${join(dataDir, "cortex.db")}`);
    expect(result.stdout).toContain("embedder : cortex-ngram-hash-v2@256 (dim 256)");
    expect(result.stdout).toContain("tier     : basic");
    expect(result.stdout).toContain("warnings:");
    expect(result.stdout).toContain("import-v1 writes");
    expect(result.stdout).toContain("--env-file");
    expect(result.stdout).toContain("next: cortex verify");
    expect(result.stdout).toContain("reembed");
  });
});
