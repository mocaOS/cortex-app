/**
 * Wave 107 p107-27 lane 3 negative controls: service CLI executable
 * resolution and fail-closed install.
 *
 * A packed install ships bin.js next to service.js with no bin.ts; the
 * resolver must pick the real executable. A directory with neither bin.js nor
 * bin.ts, and any install whose CLI executable is missing, must fail closed
 * with invalid_request before a unit/plist is written, before any supervisor
 * command is invoked, and before anything claims installed/enabled/active.
 * Matched controls keep source-layout bin.ts resolution and valid installs
 * green.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const dirs: string[] = [];

function tempDir(prefix = "cortex-w107-p107-27-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const packageRoot = resolve(import.meta.dir, "..");
const sourceDir = join(packageRoot, "src");

function findNodeModules(start: string): string | undefined {
  let current = resolve(start);
  for (;;) {
    const candidate = join(current, "node_modules");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

interface CopiedService {
  appDir: string;
  service: Record<string, any>;
}

/**
 * Copy the actual CLI source tree to a disposable "packed install" directory
 * and import service.ts from there, so import.meta.url points at the packed
 * copy just as it would in an installed package.
 */
async function loadServiceModule(): Promise<CopiedService> {
  const root = tempDir();
  const appDir = join(root, "app");
  cpSync(sourceDir, appDir, { recursive: true });
  const nodeModules =
    findNodeModules(packageRoot) ?? findNodeModules(process.cwd());
  if (nodeModules !== undefined) {
    symlinkSync(nodeModules, join(appDir, "node_modules"), "dir");
  }
  const service = (await import(
    pathToFileURL(join(appDir, "service.ts")).href
  )) as Record<string, any>;
  return { appDir, service };
}

/** Invoke the service resolver, preferring a directory-taking export if added. */
function resolveEntrypoint(
  service: Record<string, any>,
  installDir: string,
): unknown {
  for (const name of [
    "resolveCliEntrypoint",
    "resolveServiceCliEntrypoint",
    "resolveInstalledCliEntrypoint",
    "resolveCliPath",
  ]) {
    if (typeof service[name] === "function") {
      return service[name](installDir);
    }
  }
  if (typeof service.defaultCliEntrypoint === "function") {
    return service.defaultCliEntrypoint();
  }
  throw new Error("service module exports no CLI entrypoint resolver");
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeBinJs(path: string): void {
  writeFileSync(path, "#!/usr/bin/env bun\nconsole.log('cortex');\n", {
    mode: 0o755,
  });
}

describe("p107-27 lane 3 negative: missing service executable fails closed", () => {
  test("N1: packed install missing bin.ts with bin.js resolves bin.js, not nonexistent bin.ts", async () => {
    const { appDir, service } = await loadServiceModule();
    const binTs = join(appDir, "bin.ts");
    const binJs = join(appDir, "bin.js");
    rmSync(binTs, { force: true });
    writeBinJs(binJs);

    expect(existsSync(binTs)).toBe(false);
    expect(existsSync(binJs)).toBe(true);

    const resolved = resolveEntrypoint(service, appDir);
    expect(resolved).toBe(binJs);
    expect(typeof resolved === "string" && existsSync(resolved)).toBe(true);
    expect(String(resolved).endsWith("bin.ts")).toBe(false);
  });

  test("N2a: resolver fails closed when packed directory has neither bin.js nor bin.ts", async () => {
    const { appDir, service } = await loadServiceModule();
    rmSync(join(appDir, "bin.ts"), { force: true });
    expect(existsSync(join(appDir, "bin.js"))).toBe(false);

    let outcome: { value?: unknown; error?: unknown } = {};
    try {
      outcome = { value: resolveEntrypoint(service, appDir) };
    } catch (error) {
      outcome = { error };
    }

    expect(outcome.error).toBeInstanceOf(Error);
    expect(errorCode(outcome.error)).toBe("invalid_request");
    expect(errorMessage(outcome.error)).toMatch(
      /bin\.(ts|js)|entrypoint|executable|CLI|not exist|missing/iu,
    );
  });

  test("N2b: systemd install with missing CLI executable fails closed before writing or systemctl", async () => {
    const { appDir, service } = await loadServiceModule();
    rmSync(join(appDir, "bin.ts"), { force: true });
    const emptyCliDir = join(appDir, "empty-cli");
    mkdirSync(emptyCliDir, { recursive: true });

    const root = tempDir();
    const unitDir = join(root, "units");
    const calls: string[][] = [];
    let outcome: { value?: any; error?: unknown } = {};
    try {
      outcome = {
        value: await service.installUserService({
          runtimePath: process.execPath,
          cliEntrypoint: join(emptyCliDir, "bin.ts"),
          dataDir: join(root, "data"),
          host: "127.0.0.1",
          port: 8787,
          unitDir,
          runSystemctl: (args: string[]) => {
            calls.push(args);
            return { ok: true, stdout: "", stderr: "" };
          },
        }),
      };
    } catch (error) {
      outcome = { error };
    }

    expect(outcome.error).toBeInstanceOf(Error);
    expect(errorCode(outcome.error)).toBe("invalid_request");
    expect(errorMessage(outcome.error)).toMatch(
      /bin\.(ts|js)|entrypoint|executable|CLI|not exist|missing/iu,
    );
    expect(calls).toEqual([]);
    expect(existsSync(join(unitDir, "cortex.service"))).toBe(false);
  });

  test("N2c: launchd install with missing CLI executable fails closed before plist or launchctl", async () => {
    const { appDir, service } = await loadServiceModule();
    rmSync(join(appDir, "bin.ts"), { force: true });
    const emptyCliDir = join(appDir, "empty-launchd-cli");
    mkdirSync(emptyCliDir, { recursive: true });

    const root = tempDir();
    const unitDir = join(root, "LaunchAgents");
    const calls: string[][] = [];
    let outcome: { value?: any; error?: unknown } = {};
    try {
      outcome = {
        value: await service.installLaunchdService({
          platform: "darwin",
          uid: 501,
          runtimePath: process.execPath,
          cliEntrypoint: join(emptyCliDir, "bin.js"),
          dataDir: join(root, "data"),
          host: "127.0.0.1",
          port: 8787,
          unitDir,
          envFilePath: join(root, "missing.env"),
          runLaunchctl: (args: string[]) => {
            calls.push(args);
            return { ok: true, stdout: "", stderr: "" };
          },
        }),
      };
    } catch (error) {
      outcome = { error };
    }

    expect(outcome.error).toBeInstanceOf(Error);
    expect(errorCode(outcome.error)).toBe("invalid_request");
    expect(errorMessage(outcome.error)).toMatch(
      /bin\.(ts|js)|entrypoint|executable|CLI|not exist|missing/iu,
    );
    expect(calls).toEqual([]);
    expect(
      existsSync(join(unitDir, "eco.cortex.cortex.plist")),
    ).toBe(false);
  });

  test("matched control C1: source layout with bin.ts resolves bin.ts cleanly", async () => {
    const { appDir, service } = await loadServiceModule();
    expect(existsSync(join(appDir, "bin.ts"))).toBe(true);
    expect(existsSync(join(appDir, "bin.js"))).toBe(false);

    const resolved = resolveEntrypoint(service, appDir);
    expect(resolved).toBe(join(appDir, "bin.ts"));
    expect(typeof resolved === "string" && existsSync(resolved)).toBe(true);
  });

  test("matched control C2: packed layout with existing bin.js installs and claims only after writing", async () => {
    const { appDir, service } = await loadServiceModule();
    rmSync(join(appDir, "bin.ts"), { force: true });
    const binJs = join(appDir, "bin.js");
    writeBinJs(binJs);

    const root = tempDir();
    const unitDir = join(root, "units");
    const calls: string[][] = [];
    const result = await service.installUserService({
      runtimePath: process.execPath,
      cliEntrypoint: binJs,
      dataDir: join(root, "data"),
      host: "127.0.0.1",
      port: 8787,
      unitDir,
      runSystemctl: (args: string[]) => {
        calls.push(args);
        return { ok: true, stdout: "", stderr: "" };
      },
    });

    expect(result.installed).toBe(true);
    expect(result.enabled).toBe(true);
    expect(result.active).toBe(true);
    expect(calls).toEqual([
      ["--user", "daemon-reload"],
      ["--user", "enable", "--now", "cortex.service"],
    ]);
    const written = readFileSync(result.unitPath, "utf8");
    expect(written).toContain(binJs);
  });

  test("matched control C3: nonexistent runtime still fails closed before writing with an existing CLI entrypoint", async () => {
    const { appDir, service } = await loadServiceModule();
    rmSync(join(appDir, "bin.ts"), { force: true });
    const binJs = join(appDir, "bin.js");
    writeBinJs(binJs);

    const root = tempDir();
    const unitDir = join(root, "units");
    const calls: string[][] = [];
    let outcome: { value?: any; error?: unknown } = {};
    try {
      outcome = {
        value: await service.installUserService({
          runtimePath: join(root, "no-such-bun"),
          cliEntrypoint: binJs,
          dataDir: join(root, "data"),
          host: "127.0.0.1",
          port: 8787,
          unitDir,
          runSystemctl: (args: string[]) => {
            calls.push(args);
            return { ok: true, stdout: "", stderr: "" };
          },
        }),
      };
    } catch (error) {
      outcome = { error };
    }

    expect(outcome.error).toBeInstanceOf(Error);
    expect(errorCode(outcome.error)).toBe("invalid_request");
    expect(errorMessage(outcome.error)).toContain("does not exist");
    expect(calls).toEqual([]);
    expect(existsSync(join(unitDir, "cortex.service"))).toBe(false);
  });
});
