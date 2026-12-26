/**
 * Wave 80 — independent negative/failure control for scale fixtures.
 *
 * Consumer-only suite: imports solely frozen symbols from
 * `../src/p80-scale-fixtures.ts` and proves `verifyScaleManifestMatch` rejects
 * a 10k corpus mislabeled as `60k_160k` and rejects any run that used an
 * unplanned fallback.
 */

import { describe, expect, test } from "bun:test";

import {
  P80_SCALE_FIXTURES_SCHEMA,
  buildScaleFixtureManifest,
  verifyScaleManifestMatch,
  type ScaleFixtureManifest,
  type ScaleTrackPreset,
} from "../src/p80-scale-fixtures.ts";

const PRESETS: readonly ScaleTrackPreset[] = [
  "10k_25k",
  "15k_40k_boundary",
  "60k_160k",
  "250k_650k",
];

function matchedObservation(manifest: ScaleFixtureManifest) {
  return {
    evidenceCount: manifest.evidenceCount,
    beliefCount: manifest.beliefCount,
    scopeCount: manifest.scopeCount,
  };
}

describe("Wave 80 — p80-scale-fixtures negative control", () => {
  test("anchor: a matched 60k_160k corpus is accepted", () => {
    const expected = buildScaleFixtureManifest({ preset: "60k_160k" });
    const audit = verifyScaleManifestMatch(expected, {
      ...matchedObservation(expected),
      usedUnplannedFallback: false,
    });

    expect(audit.schema).toBe(P80_SCALE_FIXTURES_SCHEMA);
    expect(audit.valid).toBe(true);
    expect(audit.mislabeledCorpusDetected).toBe(false);
    expect(audit.unplannedFallbackDetected).toBe(false);
    expect(audit.reasons).toEqual([]);
  });

  test("rejects a 10k corpus mislabeled as 60k_160k", () => {
    const expected = buildScaleFixtureManifest({ preset: "60k_160k" });
    const small = buildScaleFixtureManifest({ preset: "10k_25k" });

    expect(small.evidenceCount).toBe(10_000);
    expect(small.beliefCount).toBe(25_000);

    const audit = verifyScaleManifestMatch(expected, {
      evidenceCount: small.evidenceCount,
      beliefCount: small.beliefCount,
      scopeCount: expected.scopeCount,
      usedUnplannedFallback: false,
    });

    expect(audit.schema).toBe(P80_SCALE_FIXTURES_SCHEMA);
    expect(audit.valid).toBe(false);
    expect(audit.mislabeledCorpusDetected).toBe(true);
    expect(audit.unplannedFallbackDetected).toBe(false);
    expect(audit.reasons.length).toBeGreaterThan(0);
  });

  test("rejects a 60k_160k manifest with only one size dimension mislabeled", () => {
    const expected = buildScaleFixtureManifest({ preset: "60k_160k" });

    const evidenceOnly = verifyScaleManifestMatch(expected, {
      evidenceCount: 10_000,
      beliefCount: expected.beliefCount,
      scopeCount: expected.scopeCount,
    });
    expect(evidenceOnly.valid).toBe(false);
    expect(evidenceOnly.mislabeledCorpusDetected).toBe(true);
    expect(evidenceOnly.unplannedFallbackDetected).toBe(false);
    expect(evidenceOnly.reasons.length).toBeGreaterThan(0);

    const beliefOnly = verifyScaleManifestMatch(expected, {
      evidenceCount: expected.evidenceCount,
      beliefCount: 25_000,
      scopeCount: expected.scopeCount,
    });
    expect(beliefOnly.valid).toBe(false);
    expect(beliefOnly.mislabeledCorpusDetected).toBe(true);
    expect(beliefOnly.unplannedFallbackDetected).toBe(false);
    expect(beliefOnly.reasons.length).toBeGreaterThan(0);

    const scopeOnly = verifyScaleManifestMatch(expected, {
      evidenceCount: expected.evidenceCount,
      beliefCount: expected.beliefCount,
      scopeCount: expected.scopeCount + 1,
    });
    expect(scopeOnly.valid).toBe(false);
    expect(scopeOnly.mislabeledCorpusDetected).toBe(true);
    expect(scopeOnly.unplannedFallbackDetected).toBe(false);
    expect(scopeOnly.reasons.length).toBeGreaterThan(0);
  });

  test("rejects usedUnplannedFallback: true even when counts match exactly", () => {
    const expected = buildScaleFixtureManifest({ preset: "60k_160k" });
    const audit = verifyScaleManifestMatch(expected, {
      evidenceCount: 60_000,
      beliefCount: 160_000,
      scopeCount: expected.scopeCount,
      usedUnplannedFallback: true,
    });

    expect(audit.schema).toBe(P80_SCALE_FIXTURES_SCHEMA);
    expect(audit.valid).toBe(false);
    expect(audit.mislabeledCorpusDetected).toBe(false);
    expect(audit.unplannedFallbackDetected).toBe(true);
    expect(audit.reasons.length).toBeGreaterThan(0);
  });

  test("rejects unplanned fallback for every preset when counts match", () => {
    for (const preset of PRESETS) {
      const expected = buildScaleFixtureManifest({ preset });
      const audit = verifyScaleManifestMatch(expected, {
        ...matchedObservation(expected),
        usedUnplannedFallback: true,
      });

      expect(audit.valid).toBe(false);
      expect(audit.mislabeledCorpusDetected).toBe(false);
      expect(audit.unplannedFallbackDetected).toBe(true);
      expect(audit.reasons.length).toBeGreaterThan(0);
    }
  });

  test("reports both flags when a mislabeled corpus also used unplanned fallback", () => {
    const expected = buildScaleFixtureManifest({ preset: "60k_160k" });
    const small = buildScaleFixtureManifest({ preset: "10k_25k" });
    const audit = verifyScaleManifestMatch(expected, {
      evidenceCount: small.evidenceCount,
      beliefCount: small.beliefCount,
      scopeCount: expected.scopeCount,
      usedUnplannedFallback: true,
    });

    expect(audit.valid).toBe(false);
    expect(audit.mislabeledCorpusDetected).toBe(true);
    expect(audit.unplannedFallbackDetected).toBe(true);
    expect(audit.reasons.length).toBeGreaterThan(0);
  });

  test("omitted usedUnplannedFallback defaults to no fallback when counts match", () => {
    const expected = buildScaleFixtureManifest({ preset: "60k_160k" });
    const audit = verifyScaleManifestMatch(expected, matchedObservation(expected));

    expect(audit.valid).toBe(true);
    expect(audit.mislabeledCorpusDetected).toBe(false);
    expect(audit.unplannedFallbackDetected).toBe(false);
    expect(audit.reasons).toEqual([]);
  });
});
