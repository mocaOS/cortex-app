/**
 * macOS `launchd` service backend, exercised entirely on Linux.
 *
 * The contract under test:
 *
 *  1. `cortex service install` on `darwin` renders a valid LaunchAgent property
 *     list at `~/Library/LaunchAgents/eco.cortex.<name>.plist` with an absolute
 *     interpreter, the same serve flags the systemd unit names, strict XML
 *     escaping and control-character rejection.
 *  2. Every `launchctl` call is injectable (`platform`, `uid`, `runLaunchctl`),
 *     so install/status/uninstall never touch the host launchd and an absent or
 *     refusing `launchctl` is reported honestly (plist installed, not loaded,
 *     plus the exact manual command).
 *  3. The launchd env file is loaded into `EnvironmentVariables` at install
 *     time (launchd has no optional `EnvironmentFile=`), so a missing file is
 *     non-fatal at first boot — and the values (which can be API keys) only
 *     ever reach a `0600` plist, never `result.unit`, `--dry-run` or `--json`.
 *  4. The Linux `systemd --user` behavior is byte-for-byte untouched.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { runCli } from "../src/index.ts";
import {
  defaultCliEntrypoint,
  defaultLaunchdEnvFile,
  defaultLaunchdUnitDir,
  installLaunchdService,
  installUserService,
  launchdLabel,
  launchdServiceStatus,
  manualLaunchdCommand,
  readLaunchdEnvVars,
  renderLaunchdPlist,
  resolveLaunchdEnvFilePath,
  uninstallLaunchdService,
  uninstallUserService,
  userServiceStatus,
  type RunLaunchctl,
  type RunSystemctl,
  type ServiceInstallOptions,
  type SystemctlOutcome,
} from "../src/service.ts";

const dirs: string[] = [];

function tempDir(prefix = "cortex-launchd-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function codeOfError(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

interface Recorder {
  run: RunLaunchctl;
  calls: string[][];
}

function recorder(
  handler: (args: string[]) => SystemctlOutcome = () => ({ ok: true, stdout: "", stderr: "" }),
): Recorder {
  const calls: string[][] = [];
  return {
    calls,
    run: (args) => {
      calls.push(args);
      return handler(args);
    },
  };
}

const PLIST_BASE = () => ({
  runtimePath: process.execPath,
  cliEntrypoint: defaultCliEntrypoint(),
  dataDir: "/tmp/cortex-launchd-data",
  host: "127.0.0.1",
  port: 8787,
});

/** Same options the CLI would pass, but with a temp unit dir and fixed uid. */
function launchdOptions(
  unitDir: string,
  extra: Partial<ServiceInstallOptions> = {},
): ServiceInstallOptions {
  return {
    ...PLIST_BASE(),
    unitDir,
    uid: 501,
    platform: "darwin",
    // Per-test nonexistent env file: never read the developer's real
    // ~/.config/cortex/cortex.env, even when HOME has one.
    envFilePath: join(tempDir(), "missing.env"),
    ...extra,
  };
}

/** Fixture secrets an operator's real `cortex.env` can carry. */
const ENV_SECRETS = {
  CORTEX_API_KEY: "cortex_rw_SUPERSECRET123",
  CORTEX_DATA_KEY: "data-SECRET789",
  CORTEX_LLM_API_KEY: "sk-llm-SECRET456",
} as const;

function writeSecretEnvFile(): string {
  const file = join(tempDir(), "cortex.env");
  writeFileSync(
    file,
    Object.entries(ENV_SECRETS)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n") + "\n",
    { mode: 0o600 },
  );
  return file;
}

/** Every secret must be absent from a user-visible string. */
function expectNoSecrets(text: string, label: string): void {
  for (const secret of Object.values(ENV_SECRETS)) {
    expect({ label, secret, present: text.includes(secret) }).toEqual({
      label,
      secret,
      present: false,
    });
  }
}

// ---------------------------------------------------------------------------
// label / path vocabulary
// ---------------------------------------------------------------------------

describe("launchd vocabulary", () => {
  test("labels are namespaced and reuse the systemd name validation", () => {
    expect(launchdLabel()).toBe("eco.cortex.cortex");
    expect(launchdLabel("cortex-work")).toBe("eco.cortex.cortex-work");
    expect(launchdLabel("cortex.service")).toBe("eco.cortex.cortex");
    expect(codeOfError(() => launchdLabel("cortex\nbad"))).toBe("invalid_request");
    expect(codeOfError(() => launchdLabel("-H"))).toBe("invalid_request");
    expect(defaultLaunchdUnitDir()).toBe(join(homedir(), "Library", "LaunchAgents"));
    expect(defaultLaunchdEnvFile()).toBe(join(homedir(), ".config", "cortex", "cortex.env"));
    expect(manualLaunchdCommand("/Users/me/Library/LaunchAgents/eco.cortex.cortex.plist")).toBe(
      "launchctl bootstrap gui/$(id -u) /Users/me/Library/LaunchAgents/eco.cortex.cortex.plist",
    );
  });

  test("resolves the env file path for launchd and rejects systemd-only specifiers", () => {
    expect(resolveLaunchdEnvFilePath()).toBe(defaultLaunchdEnvFile());
    expect(resolveLaunchdEnvFilePath("%h/.config/cortex/cortex.env")).toBe(
      join(homedir(), ".config", "cortex", "cortex.env"),
    );
    expect(resolveLaunchdEnvFilePath("~/daemon.env")).toBe(join(homedir(), "daemon.env"));
    expect(resolveLaunchdEnvFilePath("./daemon.env")).toBe(resolve("./daemon.env"));
    expect(codeOfError(() => resolveLaunchdEnvFilePath("%t/cortex.env"))).toBe(
      "invalid_request",
    );
    expect(codeOfError(() => resolveLaunchdEnvFilePath("/etc/cortex.env\nBad=1"))).toBe(
      "invalid_request",
    );
  });
});

// ---------------------------------------------------------------------------
// plist rendering
// ---------------------------------------------------------------------------

describe("renderLaunchdPlist", () => {
  test("renders a complete LaunchAgent with absolute program arguments and PATH", () => {
    const dir = tempDir();
    const dataDir = join(dir, "cortex data");
    const plist = renderLaunchdPlist({
      runtimePath: process.execPath,
      cliEntrypoint: defaultCliEntrypoint(),
      dataDir,
      host: "127.0.0.1",
      port: 8787,
    });

    expect(plist.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(plist).toContain("<!DOCTYPE plist PUBLIC");
    expect(plist.trimEnd().endsWith("</plist>")).toBe(true);

    expect(plist).toContain("<key>Label</key>");
    expect(plist).toContain("<string>eco.cortex.cortex</string>");
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(plist).toContain("<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>");
    expect(plist).toContain(`<string>${resolve(process.execPath)}</string>`);
    expect(plist).toContain(`<string>${defaultCliEntrypoint()}</string>`);
    expect(plist).toContain(`<string>${resolve(dataDir)}</string>`);
    expect(plist).toContain(
      `<string>${dirname(resolve(process.execPath))}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>`,
    );
    // The exact serve invocation, one argument per <string>.
    const argv = [...plist.matchAll(/<string>([^<]*)<\/string>/gu)].map((match) => match[1]);
    expect(argv).toContain("serve");
    expect(argv).toContain("--dir");
    expect(argv).toContain("--host");
    expect(argv).toContain("--port");
    expect(argv).toContain("8787");
    expect(argv).toContain("127.0.0.1");
    expect(argv.join(" ")).not.toContain("env node");
    expect(argv.join(" ")).not.toContain("env bun");

    const logPath = join(resolve(dataDir), "logs", "cortex.log");
    expect(plist).toContain("<key>StandardOutPath</key>");
    expect(plist).toContain("<key>StandardErrorPath</key>");
    expect(plist).toContain(`<string>${logPath}</string>`);
  });

  test("escapes XML metacharacters in every string value", () => {
    const dir = tempDir();
    const weirdDir = join(dir, "A&B <C> \"D\" 'E'");
    const plist = renderLaunchdPlist({
      runtimePath: process.execPath,
      cliEntrypoint: defaultCliEntrypoint(),
      dataDir: weirdDir,
      host: "127.0.0.1",
      port: 8787,
      envVars: { WEIRD: "a & b < c > d \" e ' f" },
    });

    expect(plist).toContain(
      "A&amp;B &lt;C&gt; &quot;D&quot; &apos;E&apos;",
    );
    expect(plist).not.toContain("A&B <C>");
    expect(plist).toContain("a &amp; b &lt; c &gt; d &quot; e &apos; f");
    // Every ampersand begins a well-formed entity.
    expect(plist.match(/&(?!amp;|lt;|gt;|quot;|apos;)/u)).toBeNull();
  });

  test("allows XML whitespace (newlines, tabs) in env values but rejects illegal controls", () => {
    const pem = "-----BEGIN KEY-----\nabc\tdef\n-----END KEY-----";
    const plist = renderLaunchdPlist({
      ...PLIST_BASE(),
      envVars: { CORTEX_LLM_API_KEY: pem },
    });
    // A multiline PEM/JSON value round-trips through the <string> unescaped.
    expect(plist).toContain(`<string>${pem}</string>`);
    // A literal CR is a numeric reference so XML normalization cannot drop it.
    const crlf = renderLaunchdPlist({
      ...PLIST_BASE(),
      envVars: { CRLF: "a\r\nb" },
    });
    expect(crlf).toContain("<string>a&#13;\nb</string>");
    expect(
      codeOfError(() =>
        renderLaunchdPlist({ ...PLIST_BASE(), envVars: { BAD: "bell\u0007" } }),
      ),
    ).toBe("invalid_request");
    expect(
      codeOfError(() => renderLaunchdPlist({ ...PLIST_BASE(), envVars: { "BAD\nKEY": "x" } })),
    ).toBe("invalid_request");
  });

  test("rejects control characters in every field and in env values", () => {
    const base = () => PLIST_BASE();
    expect(codeOfError(() => renderLaunchdPlist({ ...base(), runtimePath: "/opt/bun\u0000" })))
      .toBe("invalid_request");
    expect(
      codeOfError(() =>
        renderLaunchdPlist({
          ...base(),
          cliEntrypoint: "/opt/cortex/bin.ts\n<key>RunAtLoad</key>",
        }),
      ),
    ).toBe("invalid_request");
    expect(
      codeOfError(() =>
        renderLaunchdPlist({ ...base(), dataDir: "/tmp/cortex\u0001/logs" }),
      ),
    ).toBe("invalid_request");
    expect(codeOfError(() => renderLaunchdPlist({ ...base(), host: "127.0.0.1\r" })))
      .toBe("invalid_request");
    expect(codeOfError(() => renderLaunchdPlist({ ...base(), serviceName: "cortex\u007f" })))
      .toBe("invalid_request");
    expect(
      codeOfError(() => renderLaunchdPlist({ ...base(), envVars: { BAD: "line\u0001break" } })),
    ).toBe("invalid_request");
    expect(
      codeOfError(() => renderLaunchdPlist({ ...base(), envVars: { "BAD KEY": "x" } })),
    ).toBe("invalid_request");
  });

  test("validates host and port like the systemd unit does", () => {
    const base = () => PLIST_BASE();
    expect(codeOfError(() => renderLaunchdPlist({ ...base(), port: 70_000 }))).toBe(
      "invalid_request",
    );
    expect(codeOfError(() => renderLaunchdPlist({ ...base(), host: "127 .0.0.1" }))).toBe(
      "invalid_request",
    );
    expect(codeOfError(() => renderLaunchdPlist({ ...base(), serviceName: "bad/name" }))).toBe(
      "invalid_request",
    );
  });

  test("renders env vars sorted, with PATH always owned by the plist", () => {
    const plist = renderLaunchdPlist({
      ...PLIST_BASE(),
      envVars: { ZED: "last", ALPHA: "first", PATH: "/hijacked" },
    });
    const keys = [...plist.matchAll(/<key>([A-Z_]+)<\/key>/gu)]
      .map((match) => match[1])
      .filter((key) => key === "PATH" || key === "ALPHA" || key === "ZED");
    expect(keys).toEqual(["PATH", "ALPHA", "ZED"]);
    expect(plist).toContain("<string>first</string>");
    expect(plist).toContain("<string>last</string>");
    expect(plist).not.toContain("<string>/hijacked</string>");
    expect(plist).not.toContain("<key>PATH</key>\n    <string>/hijacked</string>");
  });

  test("absolutizes a relative interpreter and entrypoint", () => {
    const plist = renderLaunchdPlist({
      ...PLIST_BASE(),
      runtimePath: "./bun",
      cliEntrypoint: "./bin.ts",
    });
    expect(plist).toContain(`<string>${resolve("./bun")}</string>`);
    expect(plist).toContain(`<string>${resolve("./bin.ts")}</string>`);
    expect(plist).not.toContain("<string>./bun</string>");
    expect(plist).not.toContain("<string>./bin.ts</string>");
  });

  test("is deterministic: the same options render byte-identically", () => {
    const options = PLIST_BASE();
    expect(renderLaunchdPlist(options)).toBe(renderLaunchdPlist(options));
  });
});

// ---------------------------------------------------------------------------
// install
// ---------------------------------------------------------------------------

describe("installLaunchdService", () => {
  test("--dry-run writes nothing, calls no launchctl, but renders the plist", async () => {
    const unitDir = tempDir();
    const rec = recorder();
    const result = await installLaunchdService(
      launchdOptions(unitDir, { dryRun: true, runLaunchctl: rec.run }),
    );

    expect(result.backend).toBe("launchd");
    expect(result.dryRun).toBe(true);
    expect(result.installed).toBe(false);
    expect(result.enabled).toBe(false);
    expect(result.active).toBe(false);
    expect(result.label).toBe("eco.cortex.cortex");
    expect(result.unitPath).toBe(join(unitDir, "eco.cortex.cortex.plist"));
    expect(result.launchctl).toEqual({ bootout: false, bootstrap: false });
    expect(rec.calls).toEqual([]);
    expect(existsSync(result.unitPath)).toBe(false);
    expect(result.warnings.join("\n")).toContain("dry run");
    expect(result.warnings.join("\n")).toContain(result.unitPath);
    expect(result.unit).toContain("<string>eco.cortex.cortex</string>");
    expect(result.manualCommand).toBe(manualLaunchdCommand(result.unitPath));
  });

  test("writes 0600, creates the log directory and bootstraps the agent", async () => {
    const unitDir = tempDir();
    const dataDir = tempDir();
    const rec = recorder();
    const result = await installLaunchdService(
      launchdOptions(unitDir, { dataDir, runLaunchctl: rec.run }),
    );

    expect(result.installed).toBe(true);
    expect(result.enabled).toBe(true);
    expect(result.active).toBe(true);
    expect(result.launchctl).toEqual({ bootout: true, bootstrap: true });
    // No env file yet is honest, non-fatal first-boot state.
    expect(result.warnings.join("\n")).toContain("does not exist yet");
    expect(rec.calls).toEqual([
      ["bootout", "gui/501", result.unitPath],
      ["bootstrap", "gui/501", result.unitPath],
    ]);

    const written = readFileSync(result.unitPath, "utf8");
    expect(written).toBe(result.unit);
    expect(written).toContain("<string>eco.cortex.cortex</string>");
    // 0600: EnvironmentVariables can carry API keys, never world-readable.
    expect(statSync(result.unitPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(dataDir, "logs")).isDirectory()).toBe(true);
  });

  test("reinstall tightens a previously widened plist back to 0600", async () => {
    const unitDir = tempDir();
    const first = await installLaunchdService(
      launchdOptions(unitDir, { runLaunchctl: recorder().run }),
    );
    chmodSync(first.unitPath, 0o644);
    expect(statSync(first.unitPath).mode & 0o777).toBe(0o644);

    const second = await installLaunchdService(
      launchdOptions(unitDir, { runLaunchctl: recorder().run }),
    );
    expect(statSync(second.unitPath).mode & 0o777).toBe(0o600);
  });

  test("a launchctl bootstrap failure keeps the plist and reports the manual command", async () => {
    const unitDir = tempDir();
    const rec = recorder((args) =>
      args[0] === "bootstrap"
        ? { ok: false, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" }
        : { ok: false, stdout: "", stderr: "Could not find service" },
    );
    const result = await installLaunchdService(
      launchdOptions(unitDir, { runLaunchctl: rec.run }),
    );

    expect(result.installed).toBe(true);
    expect(result.enabled).toBe(false);
    expect(result.active).toBe(false);
    expect(result.launchctl).toEqual({ bootout: false, bootstrap: false });
    // Path bootout failed, so the label form is attempted before bootstrap.
    expect(rec.calls.map((call) => call[0])).toEqual([
      "bootout",
      "bootout",
      "bootstrap",
    ]);
    expect(rec.calls).toContainEqual(["bootout", "gui/501/eco.cortex.cortex"]);
    const warnings = result.warnings.join("\n");
    expect(warnings).toContain("launchctl bootstrap gui/501 failed");
    expect(warnings).toContain("Bootstrap failed: 5");
    expect(warnings).toContain(result.manualCommand);
    expect(result.manualCommand).toContain("launchctl bootstrap gui/$(id -u)");
    expect(readFileSync(result.unitPath, "utf8")).toContain("</plist>");
  });

  test("an unavailable launchctl still installs the plist with the honest manual step", async () => {
    const unitDir = tempDir();
    const rec = recorder(() => ({
      ok: false,
      stdout: "",
      stderr: "launchctl not found on PATH",
    }));
    const result = await installLaunchdService(
      launchdOptions(unitDir, { runLaunchctl: rec.run }),
    );

    expect(result.installed).toBe(true);
    expect(result.enabled).toBe(false);
    expect(result.active).toBe(false);
    const warnings = result.warnings.join("\n");
    expect(warnings).toContain("launchctl not found on PATH");
    expect(warnings).toContain(result.manualCommand);
    expect(existsSync(result.unitPath)).toBe(true);
  });

  test("fails closed before writing when the interpreter is invalid", async () => {
    const unitDir = tempDir();
    const rec = recorder();
    let caught: unknown;
    try {
      await installLaunchdService(
        launchdOptions(unitDir, {
          runtimePath: "/no/such/bun",
          runLaunchctl: rec.run,
        }),
      );
    } catch (error) {
      caught = error;
    }
    expect((caught as { code?: string }).code).toBe("invalid_request");
    expect((caught as Error).message).toContain("does not exist");
    expect(rec.calls).toEqual([]);
    expect(existsSync(join(unitDir, "eco.cortex.cortex.plist"))).toBe(false);
  });

  test("loads an existing env file into EnvironmentVariables at install time", async () => {
    const unitDir = tempDir();
    const envFile = join(tempDir(), "daemon.env");
    writeFileSync(
      envFile,
      [
        "# operator env",
        "export CORTEX_EMBEDDING_MODEL=text-embedding-3-small",
        'CORTEX_EMBEDDING_BASE_URL="http://127.0.0.1:9/v1"',
        "CORTEX_EMBEDDING_DIM=1536  # width",
        "",
      ].join("\n"),
    );
    const result = await installLaunchdService(
      launchdOptions(unitDir, {
        envFilePath: envFile,
        runLaunchctl: recorder().run,
      }),
    );

    // The returned/displayed plist keeps key names but redacts every value.
    expect(result.unit).toContain("<key>CORTEX_EMBEDDING_MODEL</key>");
    expect(result.unit).toContain("<key>CORTEX_EMBEDDING_BASE_URL</key>");
    expect(result.unit).toContain("<key>CORTEX_EMBEDDING_DIM</key>");
    expect(result.unit).toContain("<string>[REDACTED]</string>");
    expect(result.unit).not.toContain("<string>text-embedding-3-small</string>");
    expect(result.unit).not.toContain("<string>http://127.0.0.1:9/v1</string>");
    // The plist launchd actually reads keeps the real values.
    const onDisk = readFileSync(result.unitPath, "utf8");
    expect(onDisk).toContain("<string>text-embedding-3-small</string>");
    expect(onDisk).toContain("<string>http://127.0.0.1:9/v1</string>");
    expect(onDisk).toContain("<string>1536</string>");
    // No optional EnvironmentFile= concept: the file is never handed to serve.
    expect(onDisk).not.toContain("--env-file");
    expect(onDisk).not.toContain("EnvironmentFile=");
    expect(result.warnings.join("\n")).not.toContain("does not exist yet");
  });

  test("warns when the env file sets PATH instead of silently dropping it", async () => {
    const unitDir = tempDir();
    const envFile = join(tempDir(), "daemon.env");
    writeFileSync(envFile, "PATH=/evil/bin\nCORTEX_EMBEDDING_DIM=256\n");
    const result = await installLaunchdService(
      launchdOptions(unitDir, { envFilePath: envFile, runLaunchctl: recorder().run }),
    );

    expect(result.warnings.join("\n")).toContain("PATH");
    expect(result.warnings.join("\n")).toContain("pinned runtime PATH");
    const onDisk = readFileSync(result.unitPath, "utf8");
    expect(onDisk).toContain(
      `<string>${dirname(resolve(process.execPath))}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>`,
    );
    expect(onDisk).not.toContain("/evil/bin");
  });

  test("falls back to `bootout gui/<uid>/<label>` when the path form fails", async () => {
    const unitDir = tempDir();
    const calls: string[][] = [];
    const run: RunLaunchctl = (args) => {
      calls.push(args);
      if (args[0] === "bootout" && args[2] === join(unitDir, "eco.cortex.cortex.plist")) {
        return { ok: false, stdout: "", stderr: "Could not find service" };
      }
      return { ok: true, stdout: "", stderr: "" };
    };
    const result = await installLaunchdService(launchdOptions(unitDir, { runLaunchctl: run }));

    expect(calls).toContainEqual([
      "bootout",
      "gui/501",
      join(unitDir, "eco.cortex.cortex.plist"),
    ]);
    expect(calls).toContainEqual(["bootout", "gui/501/eco.cortex.cortex"]);
    expect(result.launchctl).toEqual({ bootout: true, bootstrap: true });
    expect(result.enabled).toBe(true);
  });

  test("a missing env file is non-fatal at first boot", async () => {
    const unitDir = tempDir();
    const missing = join(tempDir(), "missing.env");
    const rec = recorder();
    const result = await installLaunchdService(
      launchdOptions(unitDir, { envFilePath: missing, runLaunchctl: rec.run }),
    );

    expect(result.installed).toBe(true);
    expect(result.enabled).toBe(true);
    expect(result.warnings.join("\n")).toContain("does not exist yet");
    expect(result.warnings.join("\n")).toContain(missing);
    expect(result.unit).toContain("<key>PATH</key>");
  });

  test("the systemd entrypoint dispatches to launchd only on darwin", async () => {
    const unitDir = tempDir();
    const rec = recorder();
    const darwin = await installUserService(
      launchdOptions(unitDir, { dryRun: true, runLaunchctl: rec.run }),
    );
    expect(darwin.backend).toBe("launchd");
    expect(darwin.unitPath).toBe(join(unitDir, "eco.cortex.cortex.plist"));

    const systemdRec = recorder();
    const linux = await installUserService({
      ...PLIST_BASE(),
      unitDir,
      platform: "linux",
      runSystemctl: systemdRec.run as unknown as RunSystemctl,
    });
    expect(linux.backend).toBe("systemd");
    expect(linux.unitPath).toBe(join(unitDir, "cortex.service"));
    expect(linux.systemctl).toEqual({ daemonReload: true, enableNow: true });
    expect(systemdRec.calls).toEqual([
      ["--user", "daemon-reload"],
      ["--user", "enable", "--now", "cortex.service"],
    ]);
  });
});

// ---------------------------------------------------------------------------
// secret exposure: env values in result.unit / --dry-run / --json
// ---------------------------------------------------------------------------

describe("launchd env-file secret handling", () => {
  test("secrets reach the 0600 plist but are redacted in result.unit", async () => {
    const unitDir = tempDir();
    const envFile = writeSecretEnvFile();
    const result = await installLaunchdService(
      launchdOptions(unitDir, {
        envFilePath: envFile,
        runLaunchctl: recorder().run,
      }),
    );

    expect(statSync(result.unitPath).mode & 0o777).toBe(0o600);
    const onDisk = readFileSync(result.unitPath, "utf8");
    for (const secret of Object.values(ENV_SECRETS)) {
      expect(onDisk).toContain(secret);
    }

    expectNoSecrets(result.unit, "result.unit");
    expect(result.unit).toContain(
      "<key>CORTEX_API_KEY</key>\n    <string>[REDACTED]</string>",
    );
    expect(result.unit).toContain(
      "<key>CORTEX_DATA_KEY</key>\n    <string>[REDACTED]</string>",
    );
    expect(result.unit).toContain(
      "<key>CORTEX_LLM_API_KEY</key>\n    <string>[REDACTED]</string>",
    );
    // PATH stays readable: it is not a secret.
    expect(result.unit).toContain("<key>PATH</key>");
  });

  test("--dry-run returns a redacted plist and writes nothing", async () => {
    const unitDir = tempDir();
    const envFile = writeSecretEnvFile();
    const result = await installLaunchdService(
      launchdOptions(unitDir, {
        envFilePath: envFile,
        dryRun: true,
        runLaunchctl: recorder().run,
      }),
    );

    expectNoSecrets(result.unit, "dry-run result.unit");
    expect(result.unit).toContain("[REDACTED]");
    expect(existsSync(result.unitPath)).toBe(false);
  });

  test("`service install --json` dry-run stdout carries no secret", async () => {
    const unitDir = tempDir();
    const envFile = writeSecretEnvFile();

    const dry = await onDarwin(() =>
      runCli(
        [
          "service",
          "install",
          "--unit-dir",
          unitDir,
          "--env-file",
          envFile,
          "--dry-run",
          "--json",
        ],
        { env: {} },
      ),
    );
    expect(dry.exitCode).toBe(0);
    expectNoSecrets(dry.stdout, "dry-run --json");
    expect(dry.stdout).toContain("[REDACTED]");
    const dryBody = JSON.parse(dry.stdout.trim()) as { unit: string; dryRun: boolean };
    expect(dryBody.dryRun).toBe(true);
    expectNoSecrets(dryBody.unit, "dry-run --json unit");
  });

  // A real install on a darwin dev box would load a genuine agent; the
  // hermetic Linux run is where `--json` redaction is proven end to end.
  test.skipIf(process.platform === "darwin")(
    "`service install --json` stdout carries no secret while the plist keeps it",
    async () => {
      const unitDir = tempDir();
      const envFile = writeSecretEnvFile();

      const real = await onDarwin(() =>
        runCli(
          ["service", "install", "--unit-dir", unitDir, "--env-file", envFile, "--json"],
          { env: {} },
        ),
      );
      expect(real.exitCode).toBe(0);
      expectNoSecrets(real.stdout, "install --json");
      expect(real.stdout).toContain("[REDACTED]");
      const body = JSON.parse(real.stdout.trim()) as { unit: string; installed: boolean };
      expect(body.installed).toBe(true);
      expectNoSecrets(body.unit, "install --json unit");
      expect(body.unit).toContain("<key>CORTEX_API_KEY</key>");
      expect(body.unit).toContain("[REDACTED]");

      const unitPath = join(unitDir, "eco.cortex.cortex.plist");
      expect(statSync(unitPath).mode & 0o777).toBe(0o600);
      const onDisk = readFileSync(unitPath, "utf8");
      for (const secret of Object.values(ENV_SECRETS)) {
        expect(onDisk).toContain(secret);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// uninstall
// ---------------------------------------------------------------------------

describe("uninstallLaunchdService", () => {
  test("boots the agent out and removes the plist", async () => {
    const unitDir = tempDir();
    const unitPath = join(unitDir, "eco.cortex.cortex.plist");
    writeFileSync(unitPath, "<plist/>");
    const rec = recorder();
    const result = await uninstallLaunchdService(
      { unitDir, uid: 501, platform: "darwin", runLaunchctl: rec.run },
    );

    expect(result.backend).toBe("launchd");
    expect(result.removed).toBe(true);
    expect(result.launchctl).toEqual({ bootout: true });
    expect(rec.calls).toEqual([["bootout", "gui/501", unitPath]]);
    expect(existsSync(unitPath)).toBe(false);
  });

  test("--dry-run keeps the plist and calls nothing", async () => {
    const unitDir = tempDir();
    const unitPath = join(unitDir, "eco.cortex.cortex.plist");
    writeFileSync(unitPath, "<plist/>");
    const rec = recorder();
    const result = await uninstallLaunchdService({
      unitDir,
      uid: 501,
      platform: "darwin",
      dryRun: true,
      runLaunchctl: rec.run,
    });

    expect(result.dryRun).toBe(true);
    expect(result.removed).toBe(false);
    expect(rec.calls).toEqual([]);
    expect(result.warnings.join("\n")).toContain("dry run");
    expect(readFileSync(unitPath, "utf8")).toBe("<plist/>");
  });

  test("an already-absent plist or a failed bootout is a warning, not a failure", async () => {
    const unitDir = tempDir();
    const rec = recorder(() => ({
      ok: false,
      stdout: "",
      stderr: "Could not find service",
    }));
    const result = await uninstallLaunchdService({
      unitDir,
      uid: 501,
      platform: "darwin",
      runLaunchctl: rec.run,
    });

    expect(result.removed).toBe(false);
    const warnings = result.warnings.join("\n");
    expect(warnings).toContain("launchctl bootout gui/501 failed");
    expect(warnings).toContain("Could not find service");
    expect(warnings).toContain("was already absent");
  });

  test("falls back to the label form when path bootout fails", async () => {
    const unitDir = tempDir();
    const unitPath = join(unitDir, "eco.cortex.cortex.plist");
    writeFileSync(unitPath, "<plist/>");
    const calls: string[][] = [];
    const run: RunLaunchctl = (args) => {
      calls.push(args);
      if (args[0] === "bootout" && args[2] === unitPath) {
        return { ok: false, stdout: "", stderr: "Could not find service" };
      }
      return { ok: true, stdout: "", stderr: "" };
    };
    const result = await uninstallLaunchdService({
      unitDir,
      uid: 501,
      platform: "darwin",
      runLaunchctl: run,
    });

    expect(calls).toContainEqual(["bootout", "gui/501", unitPath]);
    expect(calls).toContainEqual(["bootout", "gui/501/eco.cortex.cortex"]);
    expect(result.launchctl).toEqual({ bootout: true });
    expect(result.removed).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  test("the systemd entrypoint keeps its own systemctl calls", async () => {
    const unitDir = tempDir();
    const unitPath = join(unitDir, "cortex.service");
    writeFileSync(unitPath, "[Unit]\n");
    const rec = recorder();
    const result = await uninstallUserService({
      unitDir,
      platform: "linux",
      runSystemctl: rec.run as unknown as RunSystemctl,
    });
    expect(result.backend).toBe("systemd");
    expect(result.removed).toBe(true);
    expect(rec.calls).toEqual([
      ["--user", "disable", "--now", "cortex.service"],
      ["--user", "daemon-reload"],
    ]);
  });
});

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

describe("launchdServiceStatus", () => {
  test("reports a running agent with its pid", async () => {
    const unitDir = tempDir();
    const unitPath = join(unitDir, "eco.cortex.cortex.plist");
    writeFileSync(unitPath, "<plist/>");
    const rec = recorder(() => ({
      ok: true,
      stdout: [
        "gui/501/eco.cortex.cortex = {",
        "\tactive count = 1",
        "\tstate = running",
        "\tpid = 4242",
        "}",
      ].join("\n"),
      stderr: "",
    }));
    const result = await launchdServiceStatus({
      unitDir,
      uid: 501,
      platform: "darwin",
      runtimePath: process.execPath,
      // Explicit missing env file: never read the developer's real cortex.env.
      envFilePath: join(tempDir(), "missing.env"),
      runLaunchctl: rec.run,
    });

    expect(result.backend).toBe("launchd");
    expect(result.label).toBe("eco.cortex.cortex");
    expect(result.unitFilePresent).toBe(true);
    expect(result.enabled).toBe(true);
    expect(result.enabledState).toBe("loaded at login");
    expect(result.active).toBe(true);
    expect(result.activeState).toBe("running (pid 4242)");
    expect(result.pid).toBe(4242);
    expect(result.runtimeValid).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(rec.calls).toEqual([["print", "gui/501/eco.cortex.cortex"]]);
  });

  test("reports an installed but stopped agent honestly", async () => {
    const unitDir = tempDir();
    writeFileSync(join(unitDir, "eco.cortex.cortex.plist"), "<plist/>");
    const rec = recorder(() => ({
      ok: false,
      stdout: "",
      stderr: 'Could not find service "eco.cortex.cortex" in domain for user gui: 501',
    }));
    const result = await launchdServiceStatus({
      unitDir,
      uid: 501,
      platform: "darwin",
      envFilePath: join(tempDir(), "missing.env"),
      runLaunchctl: rec.run,
    });

    expect(result.unitFilePresent).toBe(true);
    expect(result.enabled).toBe(true);
    expect(result.active).toBe(false);
    expect(result.activeState).toBe("not loaded");
    expect(result.pid).toBeNull();
  });

  test("a missing plist warns and stays unknown without a launchctl binary", async () => {
    const unitDir = tempDir();
    const rec = recorder(() => ({
      ok: false,
      stdout: "",
      stderr: "launchctl not found on PATH",
    }));
    const result = await launchdServiceStatus({
      unitDir,
      uid: 501,
      platform: "darwin",
      envFilePath: join(tempDir(), "missing.env"),
      runLaunchctl: rec.run,
    });

    expect(result.unitFilePresent).toBe(false);
    expect(result.enabled).toBe(false);
    expect(result.enabledState).toBe("not installed");
    expect(result.active).toBe(false);
    expect(result.activeState).toBe("unknown");
    expect(result.warnings.join("\n")).toContain("cortex service install");
    expect(result.warnings.join("\n")).toContain("launchctl not found on PATH");
    expect(result.manualCommand).toContain("launchctl bootstrap gui/$(id -u)");
  });

  test("warns when the env file is newer than the plist", async () => {
    const unitDir = tempDir();
    const unitPath = join(unitDir, "eco.cortex.cortex.plist");
    writeFileSync(unitPath, "<plist/>");
    const old = new Date(Date.now() - 60_000);
    utimesSync(unitPath, old, old);

    const envFile = join(tempDir(), "cortex.env");
    writeFileSync(envFile, "CORTEX_API_KEY=fresh\n");
    const rec = recorder(() => ({
      ok: false,
      stdout: "",
      stderr: "Could not find service",
    }));
    const result = await launchdServiceStatus({
      unitDir,
      uid: 501,
      platform: "darwin",
      envFilePath: envFile,
      runLaunchctl: rec.run,
    });

    const warnings = result.warnings.join("\n");
    expect(warnings).toContain("newer than");
    expect(warnings).toContain("cortex service install");
    expect(warnings).toContain(envFile);
  });

  test("no staleness warning when the env file is older than the plist", async () => {
    const unitDir = tempDir();
    const unitPath = join(unitDir, "eco.cortex.cortex.plist");
    writeFileSync(unitPath, "<plist/>");

    const envFile = join(tempDir(), "cortex.env");
    writeFileSync(envFile, "CORTEX_API_KEY=old\n");
    const old = new Date(Date.now() - 60_000);
    utimesSync(envFile, old, old);
    const result = await launchdServiceStatus({
      unitDir,
      uid: 501,
      platform: "darwin",
      envFilePath: envFile,
      runLaunchctl: recorder(() => ({ ok: true, stdout: "", stderr: "" })).run,
    });

    expect(result.warnings.join("\n")).not.toContain("newer than");
  });

  test("the systemd entrypoint is untouched", async () => {
    const unitDir = tempDir();
    writeFileSync(join(unitDir, "cortex.service"), "[Unit]\n");
    const rec = recorder((args) => ({
      ok: true,
      stdout: args.includes("is-enabled") ? "enabled\n" : "active\n",
      stderr: "",
    }));
    const result = await userServiceStatus({
      unitDir,
      platform: "linux",
      runSystemctl: rec.run as unknown as RunSystemctl,
    });
    expect(result.backend).toBe("systemd");
    expect(result.enabledState).toBe("enabled");
    expect(result.activeState).toBe("active");
    expect(rec.calls).toEqual([
      ["--user", "is-enabled", "cortex.service"],
      ["--user", "is-active", "cortex.service"],
    ]);
  });
});

// ---------------------------------------------------------------------------
// env-file reader
// ---------------------------------------------------------------------------

describe("readLaunchdEnvVars", () => {
  test("returns undefined for a missing file and parses the common subset", () => {
    expect(readLaunchdEnvVars(join(tempDir(), "missing.env"))).toBeUndefined();

    const file = join(tempDir(), "daemon.env");
    writeFileSync(
      file,
      [
        "# comment",
        "",
        "A=1",
        "export B=two",
        'C="quoted value"',
        "D='single value'",
        "E=value # inline comment",
        "not a key value line",
        "1BAD=ignored",
      ].join("\n"),
    );
    expect(readLaunchdEnvVars(file)).toEqual({
      A: "1",
      B: "two",
      C: "quoted value",
      D: "single value",
      E: "value",
    });
  });
});

// ---------------------------------------------------------------------------
// CLI wording on darwin
// ---------------------------------------------------------------------------

/**
 * `runCli` reads `process.platform`; pin it to darwin and restore it in
 * `finally`. Used only with `--dry-run` or an explicit temp `--unit-dir`.
 */
async function onDarwin<T>(fn: () => Promise<T>): Promise<T> {
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", { value: original, configurable: true });
  }
}

describe("cortex service CLI on macOS", () => {
  test("install --dry-run prints plist wording and the LaunchAgent XML", async () => {
    const unitDir = tempDir();
    const envFile = join(tempDir(), "daemon.env");
    writeFileSync(envFile, "CORTEX_EMBEDDING_DIM=256\n");

    const result = await onDarwin(() =>
      runCli(
        [
          "service",
          "install",
          "--unit-dir",
          unitDir,
          "--dir",
          join(unitDir, "data"),
          "--env-file",
          envFile,
          "--port",
          "9123",
          "--dry-run",
        ],
        { env: {} },
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      "Cortex service dry run for eco.cortex.cortex (nothing written)",
    );
    expect(result.stdout).toContain("loaded into the LaunchAgent at install time");
    expect(result.stdout).toContain("<key>Label</key>");
    expect(result.stdout).toContain("<string>eco.cortex.cortex</string>");
    expect(result.stdout).toContain("<string>9123</string>");
    expect(result.stdout).not.toContain("EnvironmentFile=");
    expect(result.stdout).not.toContain("WantedBy=default.target");
    expect(existsSync(join(unitDir, "eco.cortex.cortex.plist"))).toBe(false);
  });

  test("uninstall --dry-run prints plist wording and writes nothing", async () => {
    const unitDir = tempDir();
    const result = await onDarwin(() =>
      runCli(["service", "uninstall", "--unit-dir", unitDir, "--dry-run"], { env: {} }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      "Cortex service dry run for eco.cortex.cortex (nothing removed)",
    );
    expect(result.stdout).toContain("dry run: would run launchctl bootout");
    expect(result.stdout).not.toContain("systemctl");
  });

  test("the help text names both supervisors", async () => {
    const help = await runCli(["--help"], { env: {} });
    expect(help.stdout).toContain("service [install|status|uninstall]");
    expect(help.stdout).toContain("macOS LaunchAgent");
    expect(help.stdout).toContain("~/Library/LaunchAgents");
    expect(help.stdout).toContain("eco.cortex.cortex");
  });

  test("Linux wording still says .service and unit file", async () => {
    const unitDir = tempDir();
    const install = await runCli(
      ["service", "install", "--unit-dir", unitDir, "--dry-run"],
      { env: {} },
    );
    expect(install.stdout).toContain("Cortex service dry run for cortex.service");
    expect(install.stdout).toContain("(optional, EnvironmentFile=-)");
    expect(install.stdout).toContain("WantedBy=default.target");

    const status = await runCli(["service", "status", "--unit-dir", unitDir], { env: {} });
    expect(status.stdout).toContain("Cortex service cortex.service:");
    expect(status.stdout).toContain("unit file missing");
    expect(status.stdout).toContain("  unit file:");
  });

  test("status --env-file warns when the env file is newer than the plist", async () => {
    const unitDir = tempDir();
    const unitPath = join(unitDir, "eco.cortex.cortex.plist");
    writeFileSync(unitPath, "<plist/>");
    const old = new Date(Date.now() - 60_000);
    utimesSync(unitPath, old, old);

    const envFile = join(tempDir(), "cortex.env");
    writeFileSync(envFile, "CORTEX_API_KEY=fresh\n");

    const result = await onDarwin(() =>
      runCli(
        ["service", "status", "--unit-dir", unitDir, "--env-file", envFile],
        { env: {} },
      ),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("newer than");
    expect(result.stdout).toContain("cortex service install");
    expect(result.stdout).toContain(envFile);
  });

  test("default launchd unit dir is used when --unit-dir is omitted", async () => {
    // Explicit --env-file keeps the run off the developer's real cortex.env.
    const envFile = join(tempDir(), "cortex.env");
    const result = await onDarwin(() =>
      runCli(["service", "install", "--env-file", envFile, "--dry-run"], { env: {} }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      "Cortex service dry run for eco.cortex.cortex (nothing written)",
    );
    // The dry run names the real LaunchAgents path but writes nothing.
    const expected = join(homedir(), "Library", "LaunchAgents", "eco.cortex.cortex.plist");
    expect(result.stdout).toContain(`no plist written to ${expected}`);
    expect(existsSync(expected)).toBe(false);
  });
});
