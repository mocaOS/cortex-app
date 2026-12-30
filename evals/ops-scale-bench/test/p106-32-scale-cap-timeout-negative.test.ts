/**
 * Wave 106 p106-32 negative controls — tiny cap / timed-out request cannot earn a fit claim.
 *
 * C1: A declared maxSlabBytes that is smaller than the actual scoped slab
 *     allocation must not be bypassed by a hard-coded floor/cap exception.
 *     The sweep must either fall back to the bounded streaming scan
 *     (usedSnapshot === false) or fail strictly (ok === false). A point whose
 *     slab exceeds the cap and still reports usedSnapshot === true is a fit
 *     claim earned via cap exception.
 * C2: A timed-out read must be accounted as an unsuccessful request in the
 *     read denominator (attempted = completed + unsuccessful) and must not
 *     earn a latency/fit/pass claim. A pause with no timed-out read is the
 *     matched recovery control.
 */
import { describe, expect, test } from "bun:test";

import { scopedVectorSlabBytes } from "@mocaos/cortex-core";

import { runFootprintBoundarySweep } from "../src/p97-footprint-sweep.ts";
import { runPacedLoadProfile } from "../src/p97-paced-load.ts";

const DIM = 256;

type SweepResult = Awaited<ReturnType<typeof runFootprintBoundarySweep>>;

function expectCapExceededNotSnapshot(result: SweepResult, exceededRows: ReadonlySet<number>): void {
  for (const point of result.points) {
    if (!exceededRows.has(point.rows)) continue;
    expect(
      point.usedSnapshot,
      `rows=${point.rows} exceeded declared maxSlabBytes and must not claim a snapshot fit`,
    ).toBe(false);
  }
  if (result.ok) {
    for (const point of result.points) {
      if (!exceededRows.has(point.rows)) continue;
      expect(point.exactParity, `fallback rows=${point.rows} must retain exact parity`).toBe(true);
    }
  } else {
    // A strict refusal for a cap-exceeded store is also acceptable.
    expect(result.ok).toBe(false);
  }
}

type Entry = [string, unknown];

function flatten(value: unknown, prefix = "", out: Entry[] = []): Entry[] {
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const next = `${prefix}${key}`.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (child !== null && typeof child === "object") flatten(child, next, out);
      else out.push([next, child]);
    }
    return out;
  }
  if (prefix) out.push([prefix, value]);
  return out;
}

function pickNumber(
  entries: readonly Entry[],
  patterns: readonly RegExp[],
): { key: string; value: number } | undefined {
  for (const [key, value] of entries) {
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      patterns.some((pattern) => pattern.test(key))
    ) {
      return { key, value };
    }
  }
  return undefined;
}

function readAccounting(report: unknown): {
  entries: Entry[];
  attempted?: { key: string; value: number };
  completed?: { key: string; value: number };
  unsuccessful?: { key: string; value: number };
  fitClaimFlags: Entry[];
} {
  const entries = flatten(report);
  const attempted = pickNumber(entries, [
    /attempt/,
    /denominator/,
    /read.*total/,
    /total.*read/,
    /request.*total/,
    /total.*request/,
    /readcount/,
    /requestcount/,
  ]);
  const successfulEntries = entries.filter(
    ([key]) => !/(unsuccess|fail|timeout|timedout|error|reject)/.test(key),
  );
  const completed = pickNumber(successfulEntries, [
    /complete/,
    /succeed/,
    /success/,
    /read.*ok/,
    /ok.*read/,
  ]);
  const explicitFailed = pickNumber(entries, [/fail/, /unsuccess/, /reject/, /error/]);
  const timedOut = pickNumber(entries, [/timedout/, /timeout/]);
  const unsuccessful = explicitFailed ?? timedOut;
  const fitClaimFlags = entries.filter(
    ([key, value]) =>
      typeof value === "boolean" &&
      /(fit|pass|threshold|claim|latency|meets|ok$)/.test(key),
  );
  return { entries, attempted, completed, unsuccessful, fitClaimFlags };
}

describe("p106-32 strict footprint cap negative controls", () => {
  test("C1a: cap one byte below slab bytes refuses snapshot (no floor exception)", async () => {
    const rows = 64;
    const slab = scopedVectorSlabBytes(DIM, rows);
    const cap = slab - 1;
    expect(cap).toBeGreaterThanOrEqual(1024);
    const result = await runFootprintBoundarySweep({
      rowCounts: [rows],
      selectivities: [0.5],
      maxSlabBytes: cap,
    });
    expectCapExceededNotSnapshot(result, new Set([rows]));
  });

  test("C1b: tiny 1024-byte cap exceeded by 64/4096-row slabs never uses snapshot", async () => {
    const cap = 1024;
    const rows = [64, 4096] as const;
    for (const row of rows) {
      expect(scopedVectorSlabBytes(DIM, row)).toBeGreaterThan(cap);
    }
    const result = await runFootprintBoundarySweep({
      rowCounts: rows,
      selectivities: [0.5],
      maxSlabBytes: cap,
    });
    expectCapExceededNotSnapshot(result, new Set(rows));
  });

  test("C1 matched recovery control: cap equal to slab bytes admits snapshot", async () => {
    const rows = 64;
    const slab = scopedVectorSlabBytes(DIM, rows);
    const result = await runFootprintBoundarySweep({
      rowCounts: [rows],
      selectivities: [0.5],
      maxSlabBytes: slab,
    });
    expect(result.ok).toBe(true);
    expect(result.points).toHaveLength(1);
    expect(result.points[0]?.usedSnapshot).toBe(true);
    expect(result.points[0]?.exactParity).toBe(true);
  });
});

describe("p106-32 timed-out request accounting negative controls", () => {
  test("C2: timed-out reads are unsuccessful in the denominator and earn no fit/latency claim", async () => {
    const eventsCount = 10;
    const report = await runPacedLoadProfile({
      eventsCount,
      readEvery: 1,
      pauseAt: 2,
      pauseDurationMs: 3_500,
    });
    expect(report.acknowledged).toBe(eventsCount);
    expect(report.terminal).toBe(eventsCount);
    expect(report.timedOutReads).toBeGreaterThan(0);

    const accounting = readAccounting(report);
    expect(accounting.attempted, "read attempt denominator must be reported").toBeDefined();
    expect(accounting.attempted?.value).toBe(eventsCount);
    expect(accounting.completed, "successful read count must be reported").toBeDefined();
    expect(accounting.unsuccessful, "unsuccessful read count must be reported").toBeDefined();
    expect(accounting.unsuccessful?.value).toBeGreaterThanOrEqual(report.timedOutReads);
    expect(accounting.unsuccessful?.value).toBeGreaterThan(0);
    expect((accounting.completed?.value ?? -1) + (accounting.unsuccessful?.value ?? -1)).toBe(
      eventsCount,
    );
    expect(accounting.completed?.value).toBe(eventsCount - report.timedOutReads);

    for (const [key, value] of accounting.fitClaimFlags) {
      expect(
        value,
        `timed-out run must not earn a fit/pass/latency claim via ${key}`,
      ).toBe(false);
    }
  });

  test("C2 matched recovery control: pause without read timeout completes all reads cleanly", async () => {
    const eventsCount = 10;
    const report = await runPacedLoadProfile({
      eventsCount,
      readEvery: 2,
      pauseAt: 3,
      pauseDurationMs: 50,
    });
    expect(report.acknowledged).toBe(eventsCount);
    expect(report.terminal).toBe(eventsCount);
    expect(report.reconciled).toBe(true);
    expect(report.timedOutReads).toBe(0);
    expect(Number.isFinite(report.commitToUsableP95Ms)).toBe(true);
    expect(report.commitToUsableP95Ms).toBeGreaterThanOrEqual(0);

    const accounting = readAccounting(report);
    if (accounting.attempted !== undefined) {
      expect(accounting.attempted.value).toBe(eventsCount / 2);
      expect(accounting.completed?.value).toBe(eventsCount / 2);
      expect(accounting.unsuccessful?.value ?? 0).toBe(0);
    }
  });
});
