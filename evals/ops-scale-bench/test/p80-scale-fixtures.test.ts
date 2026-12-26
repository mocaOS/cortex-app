/**
 * Wave 80 — hermetic tests for reproducible scale fixture manifests
 * (`cortex/p80-scale-fixtures@1`).
 */

import { describe, expect, test } from "bun:test";

import {
  P80_SCALE_FIXTURES_SCHEMA,
  buildScaleFixtureManifest,
  verifyScaleManifestMatch,
  type ScaleTrackPreset,
} from "../src/p80-scale-fixtures.ts";

const PRESET_TOTALS: Record<
  ScaleTrackPreset,
  { evidence: number; beliefs: number }
> = {
  "10k_25k": { evidence: 10_000, beliefs: 25_000 },
  "15k_40k_boundary": { evidence: 15_000, beliefs: 40_000 },
  "60k_160k": { evidence: 60_000, beliefs: 160_000 },
  "250k_650k": { evidence: 250_000, beliefs: 650_000 },
};

describe("buildScaleFixtureManifest", () => {
  for (const preset of Object.keys(PRESET_TOTALS) as ScaleTrackPreset[]) {
    test(`preset ${preset} has exact totals and four distinct scopes`, () => {
      const manifest = buildScaleFixtureManifest({ preset });

      expect(manifest.schema).toBe(P80_SCALE_FIXTURES_SCHEMA);
      expect(manifest.preset).toBe(preset);
      expect(manifest.seed).toBe(42);
      expect(manifest.scopeCount).toBe(4);
      expect(manifest.evidenceCount).toBe(PRESET_TOTALS[preset].evidence);
      expect(manifest.beliefCount).toBe(PRESET_TOTALS[preset].beliefs);

      const evidenceScopes = Object.keys(manifest.perScopeEvidence);
      const beliefScopes = Object.keys(manifest.perScopeBeliefs);
      expect(evidenceScopes).toEqual([
        "scope:scale-0",
        "scope:scale-1",
        "scope:scale-2",
        "scope:scale-3",
      ]);
      expect(beliefScopes).toEqual(evidenceScopes);

      expect(
        Object.values(manifest.perScopeEvidence).reduce((a, b) => a + b, 0),
      ).toBe(PRESET_TOTALS[preset].evidence);
      expect(
        Object.values(manifest.perScopeBeliefs).reduce((a, b) => a + b, 0),
      ).toBe(PRESET_TOTALS[preset].beliefs);
      for (const count of Object.values(manifest.perScopeEvidence)) {
        expect(count).toBeGreaterThan(0);
      }
      for (const count of Object.values(manifest.perScopeBeliefs)) {
        expect(count).toBeGreaterThan(0);
      }
      expect(manifest.manifestDigest).toMatch(/^[0-9a-f]{64}$/);
    });
  }

  test("repeated builds are byte-identical and deterministic across seeds", () => {
    const a = buildScaleFixtureManifest({
      preset: "15k_40k_boundary",
      scopeCount: 6,
      seed: 7,
    });
    const b = buildScaleFixtureManifest({
      preset: "15k_40k_boundary",
      scopeCount: 6,
      seed: 7,
    });
    expect(a).toEqual(b);
    expect(a.manifestDigest).toBe(b.manifestDigest);
    expect(a.scopeCount).toBe(6);
    expect(Object.keys(a.perScopeEvidence)).toEqual([
      "scope:scale-0",
      "scope:scale-1",
      "scope:scale-2",
      "scope:scale-3",
      "scope:scale-4",
      "scope:scale-5",
    ]);
    expect(
      Object.values(a.perScopeEvidence).reduce((sum, n) => sum + n, 0),
    ).toBe(15_000);
    expect(
      Object.values(a.perScopeBeliefs).reduce((sum, n) => sum + n, 0),
    ).toBe(40_000);

    const c = buildScaleFixtureManifest({
      preset: "15k_40k_boundary",
      scopeCount: 6,
      seed: 8,
    });
    expect(c.manifestDigest).not.toBe(a.manifestDigest);
  });

  test("never drops below four scopes", () => {
    const manifest = buildScaleFixtureManifest({
      preset: "10k_25k",
      scopeCount: 1,
    });
    expect(manifest.scopeCount).toBe(4);
    expect(Object.keys(manifest.perScopeEvidence)).toHaveLength(4);
    expect(
      Object.values(manifest.perScopeEvidence).reduce((a, b) => a + b, 0),
    ).toBe(10_000);
    expect(
      Object.values(manifest.perScopeBeliefs).reduce((a, b) => a + b, 0),
    ).toBe(25_000);
  });
});

describe("verifyScaleManifestMatch", () => {
  test("validates an exact match", () => {
    const expected = buildScaleFixtureManifest({ preset: "60k_160k" });
    const audit = verifyScaleManifestMatch(expected, {
      evidenceCount: 60_000,
      beliefCount: 160_000,
      scopeCount: 4,
      usedUnplannedFallback: false,
    });
    expect(audit.schema).toBe(P80_SCALE_FIXTURES_SCHEMA);
    expect(audit.valid).toBe(true);
    expect(audit.mislabeledCorpusDetected).toBe(false);
    expect(audit.unplannedFallbackDetected).toBe(false);
    expect(audit.reasons).toEqual([]);
  });

  test("detects a mislabeled smaller corpus", () => {
    const expected = buildScaleFixtureManifest({ preset: "250k_650k" });
    const audit = verifyScaleManifestMatch(expected, {
      evidenceCount: 10_000,
      beliefCount: 25_000,
      scopeCount: 4,
    });
    expect(audit.valid).toBe(false);
    expect(audit.mislabeledCorpusDetected).toBe(true);
    expect(audit.unplannedFallbackDetected).toBe(false);
    expect(audit.reasons.length).toBeGreaterThanOrEqual(2);
  });

  test("detects scope-count mismatch", () => {
    const expected = buildScaleFixtureManifest({ preset: "10k_25k" });
    const audit = verifyScaleManifestMatch(expected, {
      evidenceCount: 10_000,
      beliefCount: 25_000,
      scopeCount: 8,
    });
    expect(audit.valid).toBe(false);
    expect(audit.mislabeledCorpusDetected).toBe(true);
    expect(audit.reasons).toHaveLength(1);
  });

  test("detects unplanned fallback", () => {
    const expected = buildScaleFixtureManifest({ preset: "15k_40k_boundary" });
    const audit = verifyScaleManifestMatch(expected, {
      evidenceCount: 15_000,
      beliefCount: 40_000,
      scopeCount: 4,
      usedUnplannedFallback: true,
    });
    expect(audit.valid).toBe(false);
    expect(audit.mislabeledCorpusDetected).toBe(false);
    expect(audit.unplannedFallbackDetected).toBe(true);
    expect(audit.reasons).toHaveLength(1);
  });
});
