/**
 * Wave 80 — reproducible scale fixture manifests (`cortex/p80-scale-fixtures@1`).
 *
 * The scale grid covers both fast-path caps and the large production corpus:
 *
 *   - `10k_25k`: small self-host baseline (10,000 evidence / 25,000 beliefs);
 *   - `15k_40k_boundary`: probe just past the fast-path boundary;
 *   - `60k_160k`: medium power-user corpus;
 *   - `250k_650k`: large production sizing corpus.
 *
 * Every preset is partitioned deterministically across at least four distinct
 * scopes (`scope:scale-0` .. `scope:scale-{k-1}`) whose per-scope counts sum
 * exactly to the preset totals. The manifest records a canonical SHA-256
 * digest over its own content so repeated builds are byte-identical.
 */

import { createHash } from "node:crypto";

export const P80_SCALE_FIXTURES_SCHEMA = "cortex/p80-scale-fixtures@1" as const;

export type ScaleTrackPreset =
  | "10k_25k"
  | "15k_40k_boundary"
  | "60k_160k"
  | "250k_650k";

export interface ScaleFixtureManifest {
  schema: typeof P80_SCALE_FIXTURES_SCHEMA;
  preset: ScaleTrackPreset;
  seed: number;
  scopeCount: number;
  evidenceCount: number;
  beliefCount: number;
  perScopeEvidence: Record<string, number>;
  perScopeBeliefs: Record<string, number>;
  manifestDigest: string;
}

export interface ScaleManifestAudit {
  schema: typeof P80_SCALE_FIXTURES_SCHEMA;
  valid: boolean;
  mislabeledCorpusDetected: boolean;
  unplannedFallbackDetected: boolean;
  reasons: string[];
}

const PRESET_TOTALS: Record<
  ScaleTrackPreset,
  { evidenceCount: number; beliefCount: number }
> = {
  "10k_25k": { evidenceCount: 10_000, beliefCount: 25_000 },
  "15k_40k_boundary": { evidenceCount: 15_000, beliefCount: 40_000 },
  "60k_160k": { evidenceCount: 60_000, beliefCount: 160_000 },
  "250k_650k": { evidenceCount: 250_000, beliefCount: 650_000 },
};

const MIN_SCOPE_COUNT = 4;

function isScaleTrackPreset(value: string): value is ScaleTrackPreset {
  return Object.prototype.hasOwnProperty.call(PRESET_TOTALS, value);
}

/** Small deterministic PRNG (mulberry32) seeded from an unsigned 32-bit int. */
function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mixSeed(seed: number, salt: number): number {
  let h = (seed >>> 0) ^ salt;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * Partition `total` into `scopeCount` deterministic, non-negative integer
 * shares that sum exactly to `total`.
 */
function partitionCount(
  total: number,
  scopeCount: number,
  random: () => number,
): number[] {
  if (scopeCount <= 0) return [];
  const weights = Array.from(
    { length: scopeCount },
    () => 0.5 + random(),
  );
  const weightSum = weights.reduce((acc, w) => acc + w, 0);
  const shares = weights.map((w) => Math.floor((total * w) / weightSum));
  let remainder = total - shares.reduce((acc, n) => acc + n, 0);
  const fractions = weights.map((w, i) => ({
    i,
    fraction: (total * w) / weightSum - Math.floor((total * w) / weightSum),
  }));
  fractions.sort((a, b) =>
    b.fraction === a.fraction ? a.i - b.i : b.fraction - a.fraction,
  );
  let cursor = 0;
  while (remainder > 0) {
    const target = fractions[cursor % scopeCount]!.i;
    shares[target] = (shares[target] ?? 0) + 1;
    cursor += 1;
    remainder -= 1;
  }
  return shares;
}

function canonicalManifestPayload(manifest: Omit<ScaleFixtureManifest, "manifestDigest">) {
  return {
    schema: manifest.schema,
    preset: manifest.preset,
    seed: manifest.seed,
    scopeCount: manifest.scopeCount,
    evidenceCount: manifest.evidenceCount,
    beliefCount: manifest.beliefCount,
    perScopeEvidence: manifest.perScopeEvidence,
    perScopeBeliefs: manifest.perScopeBeliefs,
  };
}

function computeManifestDigest(
  manifest: Omit<ScaleFixtureManifest, "manifestDigest">,
): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalManifestPayload(manifest)))
    .digest("hex");
}

/**
 * Build a deterministic scale fixture manifest for the requested preset.
 *
 * Counts are partitioned across `Math.max(4, scopeCount)` distinct scopes
 * (`scope:scale-0` .. `scope:scale-{k-1}`); per-scope counts always sum to
 * the exact preset totals and the manifest digest is SHA-256 over the
 * canonical manifest payload.
 */
export function buildScaleFixtureManifest(input: {
  preset: ScaleTrackPreset;
  scopeCount?: number;
  seed?: number;
}): ScaleFixtureManifest {
  const { preset } = input;
  if (!isScaleTrackPreset(preset)) {
    throw new Error(`unknown scale track preset: ${String(preset)}`);
  }
  const totals = PRESET_TOTALS[preset];
  const requestedScopes = input.scopeCount ?? 4;
  if (!Number.isFinite(requestedScopes)) {
    throw new Error(`scopeCount must be finite, got ${String(requestedScopes)}`);
  }
  const scopeCount = Math.max(MIN_SCOPE_COUNT, Math.trunc(requestedScopes));
  const seed = input.seed ?? 42;
  if (!Number.isFinite(seed)) {
    throw new Error(`seed must be finite, got ${String(seed)}`);
  }

  const evidenceRandom = createPrng(mixSeed(seed, 0x45564944));
  const beliefRandom = createPrng(mixSeed(seed, 0x42454c46));
  const evidenceShares = partitionCount(
    totals.evidenceCount,
    scopeCount,
    evidenceRandom,
  );
  const beliefShares = partitionCount(
    totals.beliefCount,
    scopeCount,
    beliefRandom,
  );

  const perScopeEvidence: Record<string, number> = {};
  const perScopeBeliefs: Record<string, number> = {};
  for (let i = 0; i < scopeCount; i += 1) {
    const scopeId = `scope:scale-${i}`;
    perScopeEvidence[scopeId] = evidenceShares[i]!;
    perScopeBeliefs[scopeId] = beliefShares[i]!;
  }

  const unsigned: Omit<ScaleFixtureManifest, "manifestDigest"> = {
    schema: P80_SCALE_FIXTURES_SCHEMA,
    preset,
    seed,
    scopeCount,
    evidenceCount: totals.evidenceCount,
    beliefCount: totals.beliefCount,
    perScopeEvidence,
    perScopeBeliefs,
  };

  return {
    ...unsigned,
    manifestDigest: computeManifestDigest(unsigned),
  };
}

/**
 * Verify an observed corpus matches the expected manifest in size, scope
 * layout and planned execution mode.
 */
export function verifyScaleManifestMatch(
  expected: ScaleFixtureManifest,
  observed: {
    evidenceCount: number;
    beliefCount: number;
    scopeCount: number;
    usedUnplannedFallback?: boolean;
  },
): ScaleManifestAudit {
  const reasons: string[] = [];

  const evidenceMismatch = observed.evidenceCount !== expected.evidenceCount;
  const beliefMismatch = observed.beliefCount !== expected.beliefCount;
  const scopeMismatch = observed.scopeCount !== expected.scopeCount;
  const mislabeledCorpusDetected =
    evidenceMismatch || beliefMismatch || scopeMismatch;

  if (evidenceMismatch) {
    reasons.push(
      `evidence count mismatch: expected ${expected.evidenceCount}, observed ${observed.evidenceCount}`,
    );
  }
  if (beliefMismatch) {
    reasons.push(
      `belief count mismatch: expected ${expected.beliefCount}, observed ${observed.beliefCount}`,
    );
  }
  if (scopeMismatch) {
    reasons.push(
      `scope count mismatch: expected ${expected.scopeCount}, observed ${observed.scopeCount}`,
    );
  }

  const unplannedFallbackDetected = observed.usedUnplannedFallback === true;
  if (unplannedFallbackDetected) {
    reasons.push("unplanned fallback was used during fixture execution");
  }

  const valid = !mislabeledCorpusDetected && !unplannedFallbackDetected;

  return {
    schema: P80_SCALE_FIXTURES_SCHEMA,
    valid,
    mislabeledCorpusDetected,
    unplannedFallbackDetected,
    reasons,
  };
}
