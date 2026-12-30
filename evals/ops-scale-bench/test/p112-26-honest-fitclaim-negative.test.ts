/**
 * Wave 112 lane 2 negative controls — honest scale fitClaim.
 *
 * C1: The start p95 ratio check must be the strict contract predicate
 *     maxP95Ms <= minP95Ms * 1.25. A run with minP95Ms = 8ms and
 *     maxP95Ms = 15ms is 1.875x and MUST fail `start_p95_ratio_le_1_25`;
 *     the old additive +10ms branch (15 <= 8 + 10) hid this violation.
 * C2: A paced window below the 1800s contract MUST always record
 *     `paced_window_below_contract` and can NEVER return fitClaim = true,
 *     even in fast preview mode and even when requireContractWindow is
 *     omitted or false.
 *
 * No `mock.module` and no `@ts-nocheck`: C1 substitutes only the child
 * worker executable via `process.execPath` so two independent start
 * observations carry exact scripted p95 values (8ms then 15ms), while
 * everything else in runScaleVerification runs unchanged. C2 runs the real
 * fast preview path with an explicit 10-event * 10ms = 100ms paced window.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  P106_SCALE_THRESHOLDS,
  runScaleVerification,
  type ScaleVerifyInput,
  type ScaleVerifyResult,
} from "../src/p106-scale-verify.ts";

const CONTRACT_WINDOW_MS = 1_800_000;

function makeWorkerWrapperSource(realBunPath: string): string {
  return `#!${realBunPath}
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const workerFlag = argv.indexOf("--p106-worker");
const role = workerFlag >= 0 ? (argv[workerFlag + 1] ?? "") : "";
const payload = JSON.parse(argv[workerFlag + 2] ?? "{}") as Record<string, unknown>;

function emit(value: unknown): void {
  process.stdout.write("P106_SCALE_RESULT:" + JSON.stringify(value) + "\\n");
}

function emptyResults(): Record<string, unknown[]> {
  const queries = Array.isArray(payload["queries"])
    ? (payload["queries"] as Array<{ id?: unknown }>)
    : [];
  return Object.fromEntries(queries.map((query) => [String(query?.id ?? ""), []]));
}

if (role === "reference") {
  emit({ pid: 20000 + (process.pid % 1000), results: emptyResults() });
} else if (role === "start") {
  const counterPath = process.env["P11226_START_COUNTER"] ?? "";
  const p95s = JSON.parse(process.env["P11226_START_P95S"] ?? "[0]") as number[];
  let runIndex = 0;
  if (counterPath && existsSync(counterPath)) {
    runIndex = Number.parseInt(readFileSync(counterPath, "utf8"), 10) || 0;
  }
  if (counterPath) writeFileSync(counterPath, String(runIndex + 1));
  const p95 = p95s[Math.min(runIndex, p95s.length - 1)] ?? 0;
  // p95() picks sorted[ceil(5 * 0.95) - 1] = sorted[4], so the max sample is p95.
  const latencies = [0, 0, 0, 0, Math.max(0, p95)];
  const briefLatencies = Array.from({ length: 100 }, () => 0);
  emit({
    pid: 10000 + runIndex,
    results: emptyResults(),
    latencies,
    briefLatencies,
    coldMs: 1,
    peakRssBytes: 1024 * 1024,
  });
} else if (role === "writer") {
  emit({
    pid: 30000 + (process.pid % 1000),
    committedWrites: 0,
    committedEvidenceIds: [],
    corruptErrors: 0,
    auditChainOk: true,
    integrityOk: true,
  });
} else {
  const delegated = spawnSync(${JSON.stringify(realBunPath)}, argv, {
    encoding: "utf8",
    env: { ...process.env },
  });
  if (delegated.stdout) process.stdout.write(delegated.stdout);
  if (delegated.stderr) process.stderr.write(delegated.stderr);
  process.exit(delegated.status ?? 1);
}
`;
}

async function runWithScriptedStartP95s(
  p95s: readonly number[],
  input: ScaleVerifyInput,
): Promise<ScaleVerifyResult> {
  const base = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
  const dir = mkdtempSync(join(base, "cortex-p112-26-ratio-"));
  const wrapperPath = join(dir, "p106-worker-wrapper.ts");
  const counterPath = join(dir, "start-counter.txt");
  const realBunPath = process.execPath;
  const previousCounter = process.env["P11226_START_COUNTER"];
  const previousP95s = process.env["P11226_START_P95S"];
  try {
    writeFileSync(wrapperPath, makeWorkerWrapperSource(realBunPath), "utf8");
    chmodSync(wrapperPath, 0o755);
    process.env["P11226_START_COUNTER"] = counterPath;
    process.env["P11226_START_P95S"] = JSON.stringify([...p95s]);
    Object.defineProperty(process, "execPath", {
      value: wrapperPath,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    return await runScaleVerification(input);
  } finally {
    Object.defineProperty(process, "execPath", {
      value: realBunPath,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    if (previousCounter === undefined) delete process.env["P11226_START_COUNTER"];
    else process.env["P11226_START_COUNTER"] = previousCounter;
    if (previousP95s === undefined) delete process.env["P11226_START_P95S"];
    else process.env["P11226_START_P95S"] = previousP95s;
    rmSync(dir, { recursive: true, force: true });
  }
}

function ratioInput(): ScaleVerifyInput {
  return {
    fast: false,
    seed: 26,
    runs: 2,
    queries: Array.from({ length: 5 }, (_, index) => ({
      id: `p11226-q-${index}`,
      scopeId: "scope:p106-scale",
      query: `p11226 strict ratio query ${index} amber harbor`,
      k: 8,
    })),
    churn: { rounds: 1, editFractionPerRound: 0.1, corpusSize: 1 },
    paced: {
      eventsCount: 2,
      paceMs: 10,
      pauseAt: 1,
      pauseDurationMs: 20,
      readEvery: 1,
      drainDeadlineMs: 1_000,
      requireContractWindow: false,
    },
    footprint: {
      rowCounts: [16],
      selectivities: [0.5],
      maxSlabBytes: 16 * 1024 * 1024,
    },
    workerTimeoutMs: 15_000,
  };
}

describe("p112-26 strict start p95 ratio negative control", () => {
  test("C1: minP95Ms=8ms maxP95Ms=15ms (1.875x) strictly fails start_p95_ratio_le_1_25", async () => {
    expect(P106_SCALE_THRESHOLDS.maxStartP95Ratio).toBe(1.25);
    const result = await runWithScriptedStartP95s([8, 15], ratioInput());
    expect(result.starts.runs).toHaveLength(2);
    expect(result.starts.minP95Ms).toBe(8);
    expect(result.starts.maxP95Ms).toBe(15);
    expect(result.starts.runP95Ratio).toBeCloseTo(1.875, 6);
    expect(result.starts.runP95Ratio).toBeGreaterThan(
      P106_SCALE_THRESHOLDS.maxStartP95Ratio,
    );
    const ratioCheck = result.checks.find(
      (check) => check.name === "start_p95_ratio_le_1_25",
    );
    expect(ratioCheck).toBeDefined();
    expect(ratioCheck?.ok).toBe(false);
    expect(result.starts.ratioOk).toBe(false);
  }, 30_000);

  test("C1 matched recovery control: minP95Ms=8ms maxP95Ms=10ms (exact 1.25x) passes", async () => {
    const result = await runWithScriptedStartP95s([8, 10], ratioInput());
    expect(result.starts.runs).toHaveLength(2);
    expect(result.starts.minP95Ms).toBe(8);
    expect(result.starts.maxP95Ms).toBe(10);
    expect(result.starts.runP95Ratio).toBeCloseTo(1.25, 6);
    const ratioCheck = result.checks.find(
      (check) => check.name === "start_p95_ratio_le_1_25",
    );
    expect(ratioCheck).toBeDefined();
    expect(ratioCheck?.ok).toBe(true);
    expect(result.starts.ratioOk).toBe(true);
  }, 30_000);

  test("C1 source seam: additive ratioToleranceMs escape is gone", () => {
    const sourcePath = fileURLToPath(
      new URL("../src/p106-scale-verify.ts", import.meta.url),
    );
    const source = readFileSync(sourcePath, "utf8");
    expect(source).not.toMatch(/ratioToleranceMs/);
    expect(source).not.toMatch(/minP95Ms\s*\+\s*10/);
  });
});

describe("p112-26 paced contract window fitClaim negative controls", () => {
  test("C2: short paced window always records paced_window_below_contract and never fitClaim true", async () => {
    const result = await runScaleVerification({
      fast: true,
      seed: 26,
      footprint: {
        rowCounts: [16],
        selectivities: [0.5],
        maxSlabBytes: 16 * 1024 * 1024,
      },
      paced: {
        eventsCount: 10,
        paceMs: 10,
        pauseAt: 5,
        pauseDurationMs: 20,
        readEvery: 2,
        drainDeadlineMs: 5_000,
        requireContractWindow: false,
      },
    });
    expect(result.paced.eventsCount * result.paced.paceMs).toBeLessThan(
      CONTRACT_WINDOW_MS,
    );
    expect(result.paced.fitReasons).toContain("paced_window_below_contract");
    expect(result.paced.fitClaim).toBe(false);
    expect(result.fitClaim).toBe(false);
    expect(result.fitReasons).toContain("paced_window_below_contract");
  }, 60_000);

  test("C2 source seam: fitClaim never exempts paced_window_below_contract", () => {
    const sourcePath = fileURLToPath(
      new URL("../src/p106-scale-verify.ts", import.meta.url),
    );
    const source = readFileSync(sourcePath, "utf8");
    expect(source).not.toMatch(
      /reason\s*!==\s*["']paced_window_below_contract["']/,
    );
  });
});
