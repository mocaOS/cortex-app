/**
 * Wave 107 p107-32 — Doctor capability honesty negative controls.
 *
 * The doctor must keep configured, load-observed and usable distinct:
 *   C1: A host configured only by its sidecar with the plugin directory absent
 *       must report configured:true, loadObserved:false, usable:false (or an
 *       explicit unavailable/disabled status), never usable:true.
 *   C2: A host whose plugin files exist but whose runtime binary (python3) is
 *       absent must not pass with a "py_compile & import ok" claim; load was
 *       not observed, so it must be explicitly non-usable.
 *   C3: Generated host entries (opencode plugin, pi extension) configured in a
 *       clean profile without local assets must not be reported loaded/usable.
 *   C4: A disabled learning worker must remain explicit while a healthy drain
 *       receipt may still report learningReadiness ready; readiness is not a
 *       worker-liveness or usability claim.
 *
 * Matched recovery controls keep the same APIs/fixtures and swap only the
 * missing asset/binary or healthy telemetry: an installed Hermes plugin with
 * python3 available passes compile+import and is usable; the healthy learning
 * store reports readiness ready.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";

import { runCortexDoctor, type DoctorReport } from "../src/p64-doctor.ts";
import { installHarness } from "../src/installer.ts";

const dirs: string[] = [];

function tempDir(prefix = "cortex-w107-p107-32-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeFileWithDirs(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function writeJson(path: string, value: unknown): void {
  writeFileWithDirs(path, `${JSON.stringify(value, null, 2)}\n`);
}

function baseEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return { PATH: process.env.PATH ?? "", ...extra };
}

function seedStore(dbPath: string): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const engine = new CortexEngine({ dbPath });
  try {
    const signer = generateKeypair("human:w107-p107-32-seed", "human");
    engine.registerPrincipal(signer);
    if (!engine.getScope("scope:private")) {
      engine.createScope({ id: "scope:private", name: "Private", kind: "private" }, signer);
    }
  } finally {
    engine.close();
  }
}

function seedHealthyLearningStore(dbPath: string): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const engine = new CortexEngine({ dbPath });
  try {
    const signer = generateKeypair("human:w107-p107-32-learning-seed", "human");
    engine.registerPrincipal(signer);
    if (!engine.getScope("scope:private")) {
      engine.createScope({ id: "scope:private", name: "Private", kind: "private" }, signer);
    }
    engine.writeGateway.run(
      `CREATE TABLE IF NOT EXISTS learning_drain_state (
         scope_id TEXT PRIMARY KEY,
         last_successful_drain_ms INTEGER NOT NULL,
         updated_at INTEGER NOT NULL
       )`,
    );
    const now = Date.now();
    engine.writeGateway.run(
      `INSERT OR REPLACE INTO learning_drain_state
         (scope_id, last_successful_drain_ms, updated_at)
       VALUES (?, ?, ?)`,
      ["scope:private", now - 1_000, now - 1_000],
    );
  } finally {
    engine.close();
  }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface CapabilityCandidate {
  path: string;
  node: Record<string, unknown>;
  marker: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const NON_USABLE_STATUS =
  /^(?:disabled|unavailable|missing|not[_-]?installed|not[_-]?loaded|unloaded|off|skipped)$/iu;

function statusString(node: Record<string, unknown>): string | undefined {
  for (const key of ["status", "state", "availability", "loadState"] as const) {
    const value = node[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function hasDisabledOrUnavailableStatus(node: Record<string, unknown>): boolean {
  const status = statusString(node);
  if (status !== undefined && NON_USABLE_STATUS.test(status)) return true;
  for (const key of ["loadObserved", "loaded", "observed"] as const) {
    if (node[key] === false) return true;
  }
  return false;
}

function isCapabilityShape(node: Record<string, unknown>): boolean {
  const keys = Object.keys(node);
  if (keys.includes("usable") || keys.includes("loadObserved")) return true;
  if (
    keys.includes("configured") &&
    (keys.includes("status") ||
      keys.includes("state") ||
      keys.includes("availability") ||
      keys.includes("enabled") ||
      keys.includes("usable") ||
      keys.includes("loadObserved"))
  ) {
    return true;
  }
  if (
    typeof node["enabled"] === "boolean" &&
    (keys.includes("status") ||
      keys.includes("state") ||
      keys.includes("usable") ||
      keys.includes("loadObserved"))
  ) {
    return true;
  }
  const status = statusString(node);
  return status !== undefined && NON_USABLE_STATUS.test(status);
}

function collectCapabilities(
  value: unknown,
  path = "$",
  inherited = "",
  out: CapabilityCandidate[] = [],
): CapabilityCandidate[] {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      collectCapabilities(item, `${path}[${index}]`, inherited, out);
    });
    return out;
  }
  if (!isRecord(value)) return out;
  const identityBits = [
    "id",
    "name",
    "kind",
    "capability",
    "host",
    "plugin",
    "binary",
    "component",
    "target",
    "subject",
  ]
    .map((key) => (typeof value[key] === "string" ? (value[key] as string) : undefined))
    .filter((entry): entry is string => entry !== undefined && entry.trim().length > 0)
    .join(" ");
  const marker = `${inherited} ${path} ${identityBits}`.trim();
  if (isCapabilityShape(value)) out.push({ path, node: value, marker });
  for (const [key, child] of Object.entries(value)) {
    collectCapabilities(child, `${path}.${key}`, marker, out);
  }
  return out;
}

function matchingCapabilities(report: unknown, pattern: RegExp): CapabilityCandidate[] {
  return collectCapabilities(report).filter((candidate) => pattern.test(candidate.marker));
}

function expectExplicitNonUsable(
  candidates: CapabilityCandidate[],
  label: string,
  requireConfigured: boolean,
): void {
  expect(
    candidates.length,
    `${label}: doctor must expose a capability record that explicitly distinguishes configured/loadObserved/usable (or disabled/unavailable)`,
  ).toBeGreaterThan(0);
  const explicit = candidates.find((candidate) => {
    const node = candidate.node;
    if (node["usable"] === true) return false;
    if (node["usable"] !== false && !hasDisabledOrUnavailableStatus(node)) return false;
    const nonUsable =
      node["usable"] === false ||
      (statusString(node) !== undefined && NON_USABLE_STATUS.test(statusString(node)!));
    const loadNotObserved = hasDisabledOrUnavailableStatus(node);
    const configuredOk = requireConfigured ? node["configured"] === true : true;
    return nonUsable && loadNotObserved && configuredOk;
  });
  expect(
    explicit,
    `${label}: no matching capability record reports configured:true/loadObserved:false/usable:false (or disabled/unavailable); got ${JSON.stringify(
      candidates.map((candidate) => ({ path: candidate.path, node: candidate.node })),
    )}`,
  ).toBeDefined();
  for (const candidate of candidates) {
    expect(
      candidate.node["usable"],
      `${label}: configured-only or missing capability at ${candidate.path} must never be promoted to usable:true`,
    ).not.toBe(true);
  }
}

describe("p107-32 doctor capability honesty negative controls", () => {
  test("C1 configured Hermes host with missing plugin is explicit non-usable, never promoted", async () => {
    const home = tempDir("cortex-w107-32-c1-home-");
    const cwd = tempDir("cortex-w107-32-c1-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");
    seedStore(dbPath);
    writeJson(join(home, ".hermes", "cortex.json"), {
      url: "http://127.0.0.1:8787",
      prompt_note: "Configured host whose plugin directory is absent.",
    });

    const report = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      env: baseEnv(),
    });

    // The sidecar configures Hermes, but no plugin files exist under ~/.hermes/plugins/cortex.
    const hermes = report.harnesses?.hermes;
    if (hermes !== undefined) {
      expect(hermes.installed).toBe(false);
      expect(hermes.compiles).toBe(false);
      expect(hermes.imports).toBe(false);
    }
    const candidates = matchingCapabilities(report, /hermes/i);
    expectExplicitNonUsable(candidates, "C1 missing Hermes plugin", true);
  });

  test("C2 configured Hermes plugin with missing host runtime binary is not reported load-observed", async () => {
    const home = tempDir("cortex-w107-32-c2-home-");
    const cwd = tempDir("cortex-w107-32-c2-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");
    seedStore(dbPath);
    installHarness("hermes", { homeDir: home, projectDir: cwd });
    writeJson(join(home, ".hermes", "cortex.json"), {
      url: "http://127.0.0.1:8787",
    });
    const emptyBin = tempDir("cortex-w107-32-empty-bin-");
    const originalPath = process.env.PATH;
    process.env.PATH = emptyBin;
    let report: DoctorReport;
    try {
      report = await runCortexDoctor({
        dbPath,
        homeDir: home,
        cwd,
        platform: "linux",
        harness: "hermes",
        env: baseEnv({ PATH: emptyBin }),
      });
    } finally {
      process.env.PATH = originalPath;
    }

    const hermes = report.harnesses?.hermes;
    expect(hermes).toMatchObject({
      installed: true,
      compiles: false,
      imports: false,
    });
    const hostCheck = report.checks.find((check) => check.id === "harness-hermes");
    expect(hostCheck).toBeDefined();
    // Baseline promotes python3_unavailable to a passing "py_compile & import ok" claim.
    expect(hostCheck?.status, "missing host runtime must not pass as observed load").not.toBe(
      "pass",
    );
    expect(hostCheck?.ok, "missing host runtime must not report ok:true").not.toBe(true);
    const candidates = matchingCapabilities(report, /hermes/i);
    expectExplicitNonUsable(candidates, "C2 missing Hermes host binary", true);
  });

  test("C3 configured opencode/pi plugin assets absent from clean profile stay explicit non-usable", async () => {
    const home = tempDir("cortex-w107-32-c3-home-");
    const cwd = tempDir("cortex-w107-32-c3-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");
    seedStore(dbPath);
    writeJson(join(cwd, "opencode.json"), {
      mcp: {
        servers: {
          cortex: {
            type: "remote",
            url: "http://127.0.0.1:8787/mcp",
            oauth: false,
            headers: { "X-API-Key": "{env:CORTEX_API_KEY}" },
            codemode: false,
            timeout: 60_000,
          },
        },
      },
      plugins: ["@mocaos/cortex-opencode"],
      cortexManaged: "cortex/p96-setup@1",
    });
    writeJson(join(cwd, ".pi", "settings.json"), {
      extensions: ["@mocaos/cortex-pi"],
      cortexManaged: "cortex/p96-setup@1",
    });

    const report = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      env: baseEnv(),
    });

    expectExplicitNonUsable(
      matchingCapabilities(report, /opencode|@mocaos\/cortex-opencode/i),
      "C3 missing opencode plugin asset",
      true,
    );
    expectExplicitNonUsable(
      matchingCapabilities(report, /\bpi\b|@mocaos\/cortex-pi|cortex-pi/i),
      "C3 missing pi extension asset",
      true,
    );
  });

  test("C4 disabled learning worker stays explicit and is never usable:true despite ready drain receipt", async () => {
    const home = tempDir("cortex-w107-32-c4-home-");
    const cwd = tempDir("cortex-w107-32-c4-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");
    seedHealthyLearningStore(dbPath);

    const report = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      env: baseEnv(),
    });

    // The drain receipt alone can look healthy; that is not evidence that a learning worker is enabled/usable.
    expect(report.learningReadiness).toMatchObject({
      ready: true,
      state: "ready",
    });
    const candidates = matchingCapabilities(report, /learning|worker/i);
    expectExplicitNonUsable(candidates, "C4 disabled learning worker", false);
  });

  test("matched recovery control C1: installed Hermes plugin with python3 available is loaded and usable", async () => {
    const home = tempDir("cortex-w107-32-r1-home-");
    const cwd = tempDir("cortex-w107-32-r1-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");
    seedStore(dbPath);
    installHarness("hermes", { homeDir: home, projectDir: cwd });
    writeJson(join(home, ".hermes", "cortex.json"), {
      url: "http://127.0.0.1:8787",
    });

    const report = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      harness: "hermes",
      env: baseEnv(),
    });

    expect(report.harnesses?.hermes).toMatchObject({
      installed: true,
      compiles: true,
      imports: true,
    });
    expect(report.checks.find((check) => check.id === "harness-hermes")).toMatchObject({
      ok: true,
      status: "pass",
    });
    const candidates = matchingCapabilities(report, /hermes/i);
    if (candidates.length > 0) {
      const usable = candidates.find((candidate) => candidate.node["usable"] === true);
      expect(
        usable,
        "healthy installed host must be reported usable:true once capabilities exist",
      ).toBeDefined();
      expect(usable?.node["configured"]).toBe(true);
      expect(usable?.node["loadObserved"]).toBe(true);
    }
  });

  test("matched recovery control C4: same healthy store reports learning readiness ready without false worker claim", async () => {
    const home = tempDir("cortex-w107-32-r4-home-");
    const cwd = tempDir("cortex-w107-32-r4-cwd-");
    const dbPath = join(home, ".cortex", "cortex.db");
    seedHealthyLearningStore(dbPath);

    const report = await runCortexDoctor({
      dbPath,
      homeDir: home,
      cwd,
      platform: "linux",
      env: baseEnv(),
    });

    expect(report.learningReadiness).toMatchObject({
      ready: true,
      state: "ready",
      reasons: [],
    });
  });
});
