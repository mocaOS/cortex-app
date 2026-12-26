/**
 * Wave 80 — independent positive control for scale fixtures.
 *
 * Consumer-only suite: imports solely the frozen symbols from
 * `../src/p80-scale-fixtures.ts` and asserts reproducible manifests across
 * repeats, identical manifest digests, exact per-scope sums and a clean
 * `verifyScaleManifestMatch` verdict.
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

function sumValues(record: Record<string, number>): number {
  return Object.values(record).reduce((total, value) => total + value, 0);
}

describe("Wave 80 — p80-scale-fixtures positive control", () => {
  for (const preset of PRESETS) {
    test(`preset ${preset} builds a reproducible manifest with identical digest across repeats`, () => {
      const first = buildScaleFixtureManifest({ preset });
      const second = buildScaleFixtureManifest({ preset });
      const third = buildScaleFixtureManifest({ preset });

      expect(first.schema).toBe(P80_SCALE_FIXTURES_SCHEMA);
      expect(first.preset).toBe(preset);

      expect(second).toEqual(first);
      expect(third).toEqual(first);

      expect(first.manifestDigest).toBe(second.manifestDigest);
      expect(first.manifestDigest).toBe(third.manifestDigest);
      expect(first.manifestDigest.length).toBeGreaterThan(0);

      expect(Number.isInteger(first.seed)).toBe(true);
      expect(first.evidenceCount).toBeGreaterThan(0);
      expect(first.beliefCount).toBeGreaterThan(0);
      expect(Number.isInteger(first.evidenceCount)).toBe(true);
      expect(Number.isInteger(first.beliefCount)).toBe(true);
    });

    test(`preset ${preset} has exact per-scope sums matching declared totals`, () => {
      const manifest = buildScaleFixtureManifest({ preset });

      const evidenceScopes = Object.keys(manifest.perScopeEvidence);
      const beliefScopes = Object.keys(manifest.perScopeBeliefs);

      expect(manifest.scopeCount).toBe(4);
      expect(evidenceScopes.length).toBe(manifest.scopeCount);
      expect(beliefScopes.length).toBe(manifest.scopeCount);
      expect(new Set(evidenceScopes).size).toBe(manifest.scopeCount);
      expect(new Set(beliefScopes).size).toBe(manifest.scopeCount);
      expect([...evidenceScopes].sort()).toEqual([...beliefScopes].sort());

      for (const scope of evidenceScopes) {
        const evidence = manifest.perScopeEvidence[scope];
        expect(Number.isInteger(evidence)).toBe(true);
        expect(evidence).toBeGreaterThanOrEqual(0);
      }
      for (const scope of beliefScopes) {
        const beliefs = manifest.perScopeBeliefs[scope];
        expect(Number.isInteger(beliefs)).toBe(true);
        expect(beliefs).toBeGreaterThanOrEqual(0);
      }

      expect(sumValues(manifest.perScopeEvidence)).toBe(manifest.evidenceCount);
      expect(sumValues(manifest.perScopeBeliefs)).toBe(manifest.beliefCount);

      const repeat = buildScaleFixtureManifest({ preset });
      expect(manifest.perScopeEvidence).toEqual(repeat.perScopeEvidence);
      expect(manifest.perScopeBeliefs).toEqual(repeat.perScopeBeliefs);
      expect(sumValues(repeat.perScopeEvidence)).toBe(repeat.evidenceCount);
      expect(sumValues(repeat.perScopeBeliefs)).toBe(repeat.beliefCount);
    });

    test(`preset ${preset} verifies as valid with matching counts and no unplanned fallback`, () => {
      const manifest: ScaleFixtureManifest = buildScaleFixtureManifest({ preset });
      const audit = verifyScaleManifestMatch(manifest, {
        evidenceCount: manifest.evidenceCount,
        beliefCount: manifest.beliefCount,
        scopeCount: manifest.scopeCount,
        usedUnplannedFallback: false,
      });

      expect(audit.schema).toBe(P80_SCALE_FIXTURES_SCHEMA);
      expect(audit.valid).toBe(true);
      expect(audit.mislabeledCorpusDetected).toBe(false);
      expect(audit.unplannedFallbackDetected).toBe(false);
      expect(Array.isArray(audit.reasons)).toBe(true);

      const defaultAudit = verifyScaleManifestMatch(manifest, {
        evidenceCount: manifest.evidenceCount,
        beliefCount: manifest.beliefCount,
        scopeCount: manifest.scopeCount,
      });
      expect(defaultAudit.valid).toBe(true);
      expect(defaultAudit.mislabeledCorpusDetected).toBe(false);
      expect(defaultAudit.unplannedFallbackDetected).toBe(false);
    });
  }

  test("presets scale monotonically and explicit seeds repeat deterministically", () => {
    const manifests = PRESETS.map((preset) => buildScaleFixtureManifest({ preset }));

    for (let i = 1; i < manifests.length; i += 1) {
      expect(manifests[i]!.evidenceCount).toBeGreaterThan(manifests[i - 1]!.evidenceCount);
      expect(manifests[i]!.beliefCount).toBeGreaterThan(manifests[i - 1]!.beliefCount);
    }

    const seededA = buildScaleFixtureManifest({ preset: "15k_40k_boundary", seed: 424242 });
    const seededB = buildScaleFixtureManifest({ preset: "15k_40k_boundary", seed: 424242 });
    expect(seededB).toEqual(seededA);
    expect(seededB.manifestDigest).toBe(seededA.manifestDigest);
    expect(seededA.seed).toBe(424242);
    expect(sumValues(seededA.perScopeEvidence)).toBe(seededA.evidenceCount);
    expect(sumValues(seededA.perScopeBeliefs)).toBe(seededA.beliefCount);
  });
});
