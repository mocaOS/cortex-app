// p97 negative: slab overflow must fall back to an exact snapshot within cap.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFootprintBoundarySweep } from "../src/p97-footprint-sweep.ts";

const scratch = mkdtempSync(join(tmpdir(), "p97-footprint-neg-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const ROWS = [4095, 4096, 4097] as const;
const SELECTIVITIES = [0, 0.5, 1] as const;
const SLAB_CAP = 1024;

function assertMetric(value: number): void {
  expect(Number.isFinite(value)).toBe(true);
  expect(value).toBeGreaterThanOrEqual(0);
}

describe("p97 footprint overflow controls", () => {
  test("tight slab cap forces warm snapshot fallback with exact filtered parity at 4,096", async () => {
    const result = await runFootprintBoundarySweep({
      rowCounts: ROWS,
      selectivities: SELECTIVITIES,
      maxSlabBytes: SLAB_CAP,
    });
    expect(result.ok).toBe(true);
    expect(result.points).toHaveLength(ROWS.length * SELECTIVITIES.length);
    expect(result.points.some((point) => point.usedSnapshot)).toBe(true);
    for (const point of result.points) {
      expect(ROWS as readonly number[]).toContain(point.rows);
      expect(SELECTIVITIES as readonly number[]).toContain(point.selectivity);
      expect(point.exactParity).toBe(true);
      assertMetric(point.rssBytes);
      assertMetric(point.walBytes);
      if (point.usedSnapshot) expect(point.rssBytes).toBeGreaterThan(0);
    }
    const keys = new Set(result.points.map((p) => `${p.rows}:${p.selectivity}`));
    expect(keys.size).toBe(result.points.length);
  });

  test("overflow snapshot fallback remains inside bounded RSS headroom", async () => {
    const baseline = await runFootprintBoundarySweep({
      rowCounts: [64],
      selectivities: [0.5],
      maxSlabBytes: SLAB_CAP,
    });
    expect(baseline.ok).toBe(true);
    expect(baseline.points).toHaveLength(1);
    const baseRss = baseline.points[0]?.rssBytes ?? 0;
    const overflow = await runFootprintBoundarySweep({
      rowCounts: [4096, 8192],
      selectivities: [0.5, 1],
      maxSlabBytes: SLAB_CAP,
    });
    expect(overflow.ok).toBe(true);
    expect(overflow.points.every((point) => point.exactParity)).toBe(true);
    expect(overflow.points.some((point) => point.usedSnapshot)).toBe(true);
    for (const point of overflow.points) {
      assertMetric(point.rssBytes);
      expect(point.rssBytes).toBeLessThanOrEqual(baseRss + 192 * 1024 * 1024);
    }
  });
});
