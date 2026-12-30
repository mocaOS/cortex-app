// p97 negative: cap-honest snapshot fallback with exact filtered parity.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scopedVectorSlabBytes } from "@mocaos/cortex-core";
import { runFootprintBoundarySweep } from "../src/p97-footprint-sweep.ts";

const scratch = mkdtempSync(join(tmpdir(), "p97-footprint-neg-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const ROWS = [4095, 4096, 4097] as const;
const SELECTIVITIES = [0, 0.5, 1] as const;
const SLAB_CAP = 1024;
const BOUNDARY_CAP = scopedVectorSlabBytes(256, 4096);

function assertMetric(value: number): void {
  expect(Number.isFinite(value)).toBe(true);
  expect(value).toBeGreaterThanOrEqual(0);
}

describe("p97 footprint overflow controls", () => {
  test("tiny slab cap forces bounded fallback with exact filtered parity and no fit claim", async () => {
    const result = await runFootprintBoundarySweep({
      rowCounts: ROWS,
      selectivities: SELECTIVITIES,
      maxSlabBytes: SLAB_CAP,
    });
    expect(result.ok).toBe(true);
    expect(result.points).toHaveLength(ROWS.length * SELECTIVITIES.length);
    expect(result.points.some((point) => point.usedSnapshot)).toBe(false);
    for (const point of result.points) {
      expect(ROWS as readonly number[]).toContain(point.rows);
      expect(SELECTIVITIES as readonly number[]).toContain(point.selectivity);
      expect(point.usedSnapshot).toBe(false);
      expect(point.reservedSlabBytes).toBe(0);
      expect(point.exactParity).toBe(true);
      assertMetric(point.rssBytes);
      assertMetric(point.coldPeakRssBytes);
      assertMetric(point.warmPeakRssBytes);
      assertMetric(point.walBytes);
      assertMetric(point.dbBytes);
    }
    expect(result.fitClaim).toBe(false);
    expect(result.fitReasons).toContain("tiny_cap_below_minimum_slab");
    expect(result.fitReasons).toContain("no_snapshot_fit_observed");
    const keys = new Set(result.points.map((p) => `${p.rows}:${p.selectivity}`));
    expect(keys.size).toBe(result.points.length);
  });

  test("bounded boundary cap honors strict snapshot fit and remains inside bounded RSS headroom", async () => {
    const baseline = await runFootprintBoundarySweep({
      rowCounts: [64],
      selectivities: [0.5],
      maxSlabBytes: BOUNDARY_CAP,
    });
    expect(baseline.ok).toBe(true);
    expect(baseline.points).toHaveLength(1);
    const baseRss = baseline.points[0]?.rssBytes ?? 0;
    const overflow = await runFootprintBoundarySweep({
      rowCounts: [4096, 8192],
      selectivities: [0.5, 1],
      maxSlabBytes: BOUNDARY_CAP,
    });
    expect(overflow.ok).toBe(true);
    expect(overflow.points.every((point) => point.exactParity)).toBe(true);
    for (const point of overflow.points) {
      assertMetric(point.rssBytes);
      assertMetric(point.walBytes);
      assertMetric(point.dbBytes);
      expect(point.coldPeakRssBytes).toBeFinite();
      expect(point.coldPeakRssBytes).toBeGreaterThan(0);
      expect(point.warmPeakRssBytes).toBeFinite();
      expect(point.warmPeakRssBytes).toBeGreaterThan(0);
      expect(point.rssBytes).toBeLessThanOrEqual(baseRss + 192 * 1024 * 1024);
      if (point.rows === 4096) {
        expect(point.usedSnapshot).toBe(true);
        expect(point.reservedSlabBytes).toBe(scopedVectorSlabBytes(256, 4096));
      } else {
        expect(point.usedSnapshot).toBe(false);
        expect(point.reservedSlabBytes).toBe(0);
      }
    }
    expect(overflow.fitClaim).toBe(true);
    expect(overflow.fitReasons).toEqual([]);
  });
});
