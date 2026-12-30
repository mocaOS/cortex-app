/**
 * Wave 107 p107-19 positive control — service argv resolution and live serve
 * launch for BOTH a source checkout (`src/bin.ts`) and a packed JS CLI
 * installation (`dist/bin.js`).
 *
 * Each variant renders a systemd user unit through the real service renderer,
 * parses its `ExecStart=` into argv, launches that exact argv directly as a
 * child process (never touching host systemd) in a disposable `--dir` on
 * `127.0.0.1:0`, waits for the bound port in `daemon.json`, probes `/health`
 * for HTTP 200 OK, then sends SIGTERM and asserts a clean exit with the lock
 * file removed.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { defaultCliEntrypoint, renderSystemdUserUnit } from "../src/service.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const SOURCE_ENTRYPOINT = resolve(REPO_ROOT, "packages", "cli", "src", "bin.ts");

const cleanups: Array<() => void> = [];
const children = new Set<ChildProcess>();

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  children.clear();
  while (cleanups.length > 0) {
    try {
      (cleanups.pop() as () => void)();
    } catch {
      /* already gone */
    }
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Ambient-free environment with an isolated HOME and no CORTEX_* leakage. */
function cleanEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("CORTEX_")) continue;
    env[key] = value;
  }
  env.HOME = home;
  env.TMPDIR = env.TMPDIR ?? tmpdir();
  return env;
}

/** Parse the ExecStart= line rendered by renderSystemdUserUnit into argv. */
function parseExecStart(unit: string): string[] {
  const line = unit.split("\n").find((entry) => entry.startsWith("ExecStart="));
  if (line === undefined) throw new Error("rendered unit has no ExecStart= line");
  const raw = line.slice("ExecStart=".length);
  const args: string[] = [];
  let index = 0;
  while (index < raw.length) {
    while (raw[index] === " ") index += 1;
    if (index >= raw.length) break;
    let token = "";
    if (raw[index] === '"') {
      index += 1;
      while (index < raw.length && raw[index] !== '"') {
        if (raw[index] === "\\") {
          const next = raw[index + 1] ?? "";
          token += next === "\\" || next === '"' ? next : "\\" + next;
          index += 2;
        } else {
          token += raw[index] ?? "";
          index += 1;
        }
      }
      if (raw[index] !== '"') throw new Error(`unterminated quote in ${line}`);
      index += 1;
    } else {
      while (index < raw.length && raw[index] !== " ") {
        token += raw[index] ?? "";
        index += 1;
      }
    }
    args.push(token.replace(/%%/gu, "%"));
  }
  return args;
}

function runServiceDryRun(
  entrypoint: string,
  dataDir: string,
  home: string,
): Record<string, any> {
  const result = spawnSync(
    process.execPath,
    [
      entrypoint,
      "service",
      "install",
      "--dry-run",
      "--json",
      "--dir",
      dataDir,
      "--host",
      "127.0.0.1",
    ],
    { cwd: REPO_ROOT, env: cleanEnv(home), encoding: "utf8", timeout: 30_000 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `service dry-run failed (status ${String(result.status)}):\n${result.stderr}\n${result.stdout}`,
    );
  }
  const lines = result.stdout
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const payload = JSON.parse(lines[lines.length - 1] ?? "{}") as Record<string, any>;
  expect(payload.success).toBe(true);
  expect(payload.command).toBe("service");
  expect(payload.action).toBe("install");
  expect(payload.dryRun).toBe(true);
  expect(payload.installed).toBe(false);
  return payload;
}

let packedFixture: { root: string; binPath: string } | undefined;

/** Build a real packed JS CLI artifact at <temp>/dist/bin.js (release layout). */
function ensurePackedCli(): { root: string; binPath: string } {
  if (packedFixture !== undefined && existsSync(packedFixture.binPath)) return packedFixture;
  const root = tempDir("p107-19-packed-install-");
  const distDir = join(root, "dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify(
      {
        name: "@mocaos/cortex-packed-proof",
        version: "0.0.0",
        type: "module",
        bin: { cortex: "./dist/bin.js" },
      },
      null,
      2,
    ) + "\n",
  );
  const buildHome = join(root, "build-home");
  mkdirSync(buildHome, { recursive: true });
  const binPath = join(distDir, "bin.js");
  const build = spawnSync(
    process.execPath,
    [
      "build",
      SOURCE_ENTRYPOINT,
      "--target",
      "node",
      "--format",
      "esm",
      "--outfile",
      binPath,
      "--define",
      "import.meta.main=true",
    ],
    { cwd: REPO_ROOT, env: cleanEnv(buildHome), encoding: "utf8", timeout: 60_000 },
  );
  if (build.error) throw build.error;
  if (build.status !== 0) {
    throw new Error(
      `packed bin.js build failed (status ${String(build.status)}):\n${build.stderr}\n${build.stdout}`,
    );
  }
  if (!existsSync(binPath)) throw new Error("packed build produced no dist/bin.js");
  if (existsSync(join(distDir, "bin.ts"))) {
    throw new Error("packed fixture unexpectedly contains dist/bin.ts");
  }
  chmodSync(binPath, 0o755);
  packedFixture = { root, binPath };
  return packedFixture;
}

function waitForExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null } | "timeout"> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolvePromise) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolvePromise("timeout");
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code, signal });
    });
  });
}

async function launchAndProbe(argv: string[], home: string, dataDir: string): Promise<void> {
  expect(argv[0]).toBe(resolve(process.execPath));
  expect(argv[2]).toBe("serve");
  expect(argv[3]).toBe("--dir");
  expect(argv[4]).toBe(resolve(dataDir));
  expect(argv[5]).toBe("--host");
  expect(argv[6]).toBe("127.0.0.1");
  expect(argv[7]).toBe("--port");
  expect(argv[8]).toBe("0");

  const child = spawn(argv[0] as string, argv.slice(1), {
    cwd: REPO_ROOT,
    env: cleanEnv(home),
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  let spawnError: Error | undefined;
  child.once("error", (error) => {
    spawnError = error;
  });

  const lockPath = join(dataDir, "daemon.json");
  const deadline = Date.now() + 30_000;
  let lock: Record<string, any> | undefined;
  while (Date.now() < deadline) {
    if (spawnError !== undefined) throw spawnError;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `serve exited before daemon.json: code=${String(child.exitCode)} ` +
          `signal=${String(child.signalCode)}\nstdout=${stdout}\nstderr=${stderr}`,
      );
    }
    try {
      const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, any>;
      if (
        parsed.pid === child.pid &&
        typeof parsed.port === "number" &&
        parsed.port > 0
      ) {
        lock = parsed;
        break;
      }
    } catch {
      /* lock not written yet */
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  if (lock === undefined) {
    child.kill("SIGKILL");
    throw new Error(
      `daemon.json never appeared at ${lockPath} after 30s\nstdout=${stdout}\nstderr=${stderr}`,
    );
  }
  expect(lock.host).toBe("127.0.0.1");
  expect(lock.port).toBeGreaterThan(0);

  const health = await fetch(`http://127.0.0.1:${lock.port}/health`, {
    signal: AbortSignal.timeout(10_000),
  });
  expect(health.status).toBe(200);
  const body = (await health.json()) as Record<string, any>;
  expect(body.status).toBe("ok");

  child.kill("SIGTERM");
  const exit = await waitForExit(child, 15_000);
  if (exit === "timeout") {
    child.kill("SIGKILL");
    throw new Error(`serve did not exit after SIGTERM\nstdout=${stdout}\nstderr=${stderr}`);
  }
  expect(exit.code).toBe(0);
  expect(exit.signal).toBeNull();
  expect(existsSync(lockPath)).toBe(false);
  children.delete(child);
}

describe("p107-19 positive: service argv resolves and launches for source and packed JS CLI", () => {
  test("source checkout resolves existing src/bin.ts and its rendered serve answers /health 200 on 127.0.0.1:0", async () => {
    const root = tempDir("p107-19-source-run-");
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });

    expect(defaultCliEntrypoint()).toBe(SOURCE_ENTRYPOINT);
    expect(existsSync(SOURCE_ENTRYPOINT)).toBe(true);
    expect(basename(defaultCliEntrypoint())).toBe("bin.ts");

    const dry = runServiceDryRun(SOURCE_ENTRYPOINT, dataDir, home);
    expect(dry.runtimePath).toBe(resolve(process.execPath));
    const dryArgv = parseExecStart(String(dry.unit));
    expect(dryArgv).toEqual([
      resolve(process.execPath),
      SOURCE_ENTRYPOINT,
      "serve",
      "--dir",
      resolve(dataDir),
      "--host",
      "127.0.0.1",
      "--port",
      "8787",
    ]);
    expect(existsSync(String(dryArgv[1]))).toBe(true);

    const unit0 = renderSystemdUserUnit({
      runtimePath: process.execPath,
      cliEntrypoint: defaultCliEntrypoint(),
      dataDir,
      host: "127.0.0.1",
      port: 0,
    });
    const argv = parseExecStart(unit0);
    expect(argv[1]).toBe(SOURCE_ENTRYPOINT);
    expect(argv[2]).toBe("serve");
    await launchAndProbe(argv, home, dataDir);
  }, 60_000);

  test("packed JS installation resolves existing dist/bin.js and its rendered serve answers /health 200 on 127.0.0.1:0", async () => {
    const packed = ensurePackedCli();
    const root = tempDir("p107-19-packed-run-");
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });

    const dry = runServiceDryRun(packed.binPath, dataDir, home);
    expect(dry.runtimePath).toBe(resolve(process.execPath));
    const dryArgv = parseExecStart(String(dry.unit));
    expect(dryArgv[0]).toBe(resolve(process.execPath));
    expect(dryArgv[1]).toBe(packed.binPath);
    expect(basename(String(dryArgv[1]))).toBe("bin.js");
    expect(existsSync(String(dryArgv[1]))).toBe(true);
    expect(existsSync(join(packed.root, "dist", "bin.ts"))).toBe(false);
    expect(dryArgv.slice(2)).toEqual([
      "serve",
      "--dir",
      resolve(dataDir),
      "--host",
      "127.0.0.1",
      "--port",
      "8787",
    ]);

    const unit0 = renderSystemdUserUnit({
      runtimePath: process.execPath,
      cliEntrypoint: String(dryArgv[1]),
      dataDir,
      host: "127.0.0.1",
      port: 0,
    });
    const argv = parseExecStart(unit0);
    expect(argv[1]).toBe(packed.binPath);
    expect(argv[2]).toBe("serve");
    await launchAndProbe(argv, home, dataDir);
  }, 120_000);
});
