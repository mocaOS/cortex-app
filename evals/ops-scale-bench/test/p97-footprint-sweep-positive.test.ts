import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import os from "node:os";

import { runFootprintBoundarySweep } from "../src/p97-footprint-sweep.ts";

describe("Footprint sweep positive control", () => {
  test("sweeps the 4096-row boundary with exact filtered parity", async () => {
    expect(existsSync(os.tmpdir())).toBe(true);
    const rows = [1024, 4095, 4096, 4097];
    const selectivities = [0.01, 0.5, 1];

    const result = await runFootprintBoundarySweep({
      rowCounts: rows,
      selectivities,
    });

    expect(result.ok).toBe(true);
    expect(result.points).toHaveLength(rows.length * selectivities.length);
    const observedRows = [...new Set(result.points.map((p) => p.rows))];
    expect(observedRows.sort((a, b) => a - b)).toEqual(rows);
    for (const point of result.points) {
      expect(point.rows).toBeGreaterThan(0);
      expect(point.exactParity).toBe(true);
      expect(typeof point.usedSnapshot).toBe("boolean");
      expect(Number.isFinite(point.rssBytes)).toBe(true);
      expect(point.rssBytes).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(point.walBytes)).toBe(true);
      expect(point.walBytes).toBeGreaterThanOrEqual(0);
    }
  });

  test("uses warm snapshots within a generous slab cap", async () => {
    const result = await runFootprintBoundarySweep({
      rowCounts: [4096],
      selectivities: [0.02, 0.5],
      maxSlabBytes: 64 * 1024 * 1024,
    });
    expect(result.ok).toBe(true);
    expect(result.points).toHaveLength(2);
    for (const point of result.points) {
      expect(point.rows).toBe(4096);
      expect(point.usedSnapshot).toBe(true);
      expect(point.exactParity).toBe(true);
    }
  });

  test("falls back on slab overflow without losing exact parity", async () => {
    const result = await runFootprintBoundarySweep({
      rowCounts: [4096, 8192],
      selectivities: [0.25],
      maxSlabBytes: 64,
    });
    expect(result.ok).toBe(true);
    expect(result.points).toHaveLength(2);
    expect(result.points.some((point) => !point.usedSnapshot)).toBe(true);
    for (const point of result.points) {
      expect(point.exactParity).toBe(true);
      expect(point.rssBytes).toBeGreaterThanOrEqual(0);
      expect(point.walBytes).toBeGreaterThanOrEqual(0);
    }
  });
});
