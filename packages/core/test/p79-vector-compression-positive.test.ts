/**
 * Wave 79 — Vector compression independent positive control.
 *
 * Imports only the frozen consumer surface from
 * `../src/p79-vector-compression.ts`. Checks int8 symmetric quantization and
 * dequantization on 64-dim unit vectors, then verifies that
 * `auditCompressionTopKDrift` reports an acceptable top-10/compression/precision
 * result on the same encoder.
 */

import { describe, expect, test } from "bun:test";

import {
  P79_VECTOR_COMPRESSION_SCHEMA,
  auditCompressionTopKDrift,
  dequantizeInt8Symmetric,
  quantizeInt8Symmetric,
  type CompressionAuditReport,
  type QuantizedVectorBlock,
} from "../src/p79-vector-compression.ts";

const DIMS = 64;
const FLOAT32_BYTES_PER_VECTOR = DIMS * 4;

function dot(a: readonly number[], b: readonly number[]): number {
  let total = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    total += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return total;
}

function norm(vec: readonly number[]): number {
  return Math.sqrt(dot(vec, vec));
}

function normalize(vec: readonly number[]): number[] {
  const length = norm(vec);
  if (length === 0) return vec.map(() => 0);
  return vec.map((value) => value / length);
}

function maxAbs(vec: readonly number[]): number {
  let maximum = 0;
  for (const value of vec) {
    const absolute = Math.abs(value);
    if (absolute > maximum) maximum = absolute;
  }
  return maximum;
}

function expectUnitVector(vec: readonly number[]): void {
  expect(vec).toHaveLength(DIMS);
  expect(norm(vec)).toBeCloseTo(1, 10);
}

function basisUnitVector(): number[] {
  return Array.from({ length: DIMS }, (_, index) => (index === 0 ? 1 : 0));
}

function uniformUnitVector(): number[] {
  return Array.from({ length: DIMS }, () => 1 / Math.sqrt(DIMS));
}

function signedPatternUnitVector(): number[] {
  const raw = Array.from({ length: DIMS }, (_, index) => {
    if (index === 0) return 1;
    if (index === 1) return -1;
    if (index === 2) return 0.75;
    if (index === 3) return -0.75;
    return Math.sin((index + 1) * 0.41) * (index % 2 === 0 ? 1 : -1);
  });
  return normalize(raw);
}

function patternedUnitVector(): number[] {
  return normalize(
    Array.from(
      { length: DIMS },
      (_, index) =>
        Math.sin((index + 1) * 0.37) + Math.cos((index + 1) * 0.11 + 0.5),
    ),
  );
}

function orthogonalizedNoise(query: readonly number[], seed: number): number[] {
  const raw = Array.from(
    { length: DIMS },
    (_, index) =>
      Math.sin((index + 1) * (seed + 1) * 0.53) +
      Math.cos((index + 1) * 0.19 * (seed + 2)),
  );
  const projection = dot(raw, query);
  const orthogonal = raw.map(
    (value, index) => value - projection * (query[index] ?? 0),
  );
  return normalize(orthogonal);
}

function rankDocIds(
  queryVec: readonly number[],
  docs: readonly { id: string; vec: readonly number[] }[],
): string[] {
  return [...docs]
    .map((doc) => ({ id: doc.id, score: dot(queryVec, doc.vec) }))
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return left.id.localeCompare(right.id);
    })
    .slice(0, 10)
    .map((row) => row.id);
}

function assertQuantizedRoundTrip(
  vec: readonly number[],
  expectSymmetricExtremes: boolean,
): QuantizedVectorBlock {
  const peak = maxAbs(vec);
  expect(peak).toBeGreaterThan(0);

  const block: QuantizedVectorBlock = quantizeInt8Symmetric(vec);
  const reconstructed = dequantizeInt8Symmetric(block);

  expect(block.dims).toBe(DIMS);
  expect(block.q).toBeInstanceOf(Int8Array);
  expect(block.q).toHaveLength(DIMS);
  expect(Number.isFinite(block.scale)).toBe(true);
  expect(block.scale).toBeGreaterThan(0);

  // Symmetric int8 scale spans the peak magnitude across [-127, +127].
  const expectedScale = peak / 127;
  expect(Math.abs(block.scale - expectedScale)).toBeLessThanOrEqual(
    expectedScale * 1e-6 + 1e-12,
  );

  expect(Number.isInteger(block.bytes)).toBe(true);
  expect(block.bytes).toBeGreaterThanOrEqual(DIMS);
  // Keep the quantization overhead under the float32/3 compression budget.
  expect(block.bytes).toBeLessThan(FLOAT32_BYTES_PER_VECTOR / 3);

  let quantizedPeak = 0;
  let quantizedTrough = 0;
  for (const value of block.q) {
    expect(Number.isInteger(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(-127);
    expect(value).toBeLessThanOrEqual(127);
    if (value > quantizedPeak) quantizedPeak = value;
    if (value < quantizedTrough) quantizedTrough = value;
  }
  if (expectSymmetricExtremes) {
    expect(quantizedPeak).toBe(127);
    expect(quantizedTrough).toBe(-127);
  }

  expect(Array.isArray(reconstructed)).toBe(true);
  expect(reconstructed).toHaveLength(DIMS);

  for (let index = 0; index < DIMS; index += 1) {
    const original = vec[index] ?? 0;
    const quantized = block.q[index] ?? 0;
    const value = reconstructed[index] ?? Number.NaN;

    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeCloseTo(quantized * block.scale, 10);
    // Round-to-nearest int8 quantization has at most half-step error.
    expect(Math.abs(value - original)).toBeLessThanOrEqual(
      block.scale * 0.5 + 1e-12,
    );
    expect(Math.abs(value - original)).toBeLessThanOrEqual(0.05);
  }

  const cosine = dot(vec, reconstructed) / (norm(vec) * norm(reconstructed));
  expect(cosine).toBeGreaterThan(0.999);

  return block;
}

describe("p79 vector compression positive control", () => {
  test("exposes the frozen schema constant", () => {
    expect(P79_VECTOR_COMPRESSION_SCHEMA).toBe(
      "cortex/p79-vector-compression@1",
    );
  });

  test("int8 symmetric quantization and dequantization round-trip 64-dim unit vectors", () => {
    const basis = basisUnitVector();
    expectUnitVector(basis);
    assertQuantizedRoundTrip(basis, false);

    const uniform = uniformUnitVector();
    expectUnitVector(uniform);
    assertQuantizedRoundTrip(uniform, false);

    const signedPattern = signedPatternUnitVector();
    expectUnitVector(signedPattern);
    assertQuantizedRoundTrip(signedPattern, true);

    const patterned = patternedUnitVector();
    expectUnitVector(patterned);
    assertQuantizedRoundTrip(patterned, false);
  });

  test("zero 64-dim vector quantizes and dequantizes to exact zeros", () => {
    const zero = Array.from({ length: DIMS }, () => 0);
    const block: QuantizedVectorBlock = quantizeInt8Symmetric(zero);
    const reconstructed = dequantizeInt8Symmetric(block);

    expect(block.dims).toBe(DIMS);
    expect(block.q).toBeInstanceOf(Int8Array);
    expect(block.q).toHaveLength(DIMS);
    expect(Array.from(block.q).every((value) => value === 0)).toBe(true);
    expect(Number.isFinite(block.scale)).toBe(true);
    expect(block.scale).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(block.bytes)).toBe(true);
    expect(block.bytes).toBeGreaterThanOrEqual(DIMS);
    expect(block.bytes).toBeLessThan(FLOAT32_BYTES_PER_VECTOR / 3);
    expect(reconstructed).toHaveLength(DIMS);
    expect(reconstructed.every((value) => value === 0)).toBe(true);
  });

  test("auditCompressionTopKDrift accepts 64-dim unit-vector ranking within precision and byte budgets", () => {
    const queryVec = patternedUnitVector();
    expectUnitVector(queryVec);

    const DOC_COUNT = 20;
    const baseDocs = Array.from({ length: DOC_COUNT }, (_, index) => {
      const targetCosine = 0.99 - index * 0.025;
      const noise = orthogonalizedNoise(queryVec, index + 1);
      const orthogonalWeight = Math.sqrt(
        Math.max(0, 1 - targetCosine * targetCosine),
      );
      const vec = normalize(
        queryVec.map(
          (value, dim) =>
            targetCosine * value + orthogonalWeight * (noise[dim] ?? 0),
        ),
      );
      expectUnitVector(vec);
      expect(dot(queryVec, vec)).toBeCloseTo(targetCosine, 6);
      return { id: `doc-${String(index).padStart(2, "0")}`, vec };
    });

    // Deterministic order permutation so top-10 cannot come from input order.
    const docVecs = Array.from(
      { length: DOC_COUNT },
      (_, position) => baseDocs[(position * 7) % DOC_COUNT]!,
    );

    const exactTopTen = rankDocIds(queryVec, docVecs);
    expect(exactTopTen).toEqual(
      Array.from(
        { length: 10 },
        (_, index) => `doc-${String(index).padStart(2, "0")}`,
      ),
    );

    // Independently recompute the quantized top-10 and bytes with the frozen
    // quantizer on the same query vectors.
    const encodedDocs = docVecs.map((doc) => ({
      id: doc.id,
      vec: dequantizeInt8Symmetric(quantizeInt8Symmetric(doc.vec)),
    }));
    const independentlyQuantizedTopTen = rankDocIds(queryVec, encodedDocs);
    expect(independentlyQuantizedTopTen).toEqual(exactTopTen);

    const encodedQuery = quantizeInt8Symmetric(queryVec);

    const report: CompressionAuditReport = auditCompressionTopKDrift({
      queryVec,
      docVecs,
      maxAbsErrorAllowed: 0.05,
      minTop10Overlap: 0.9,
      maxBytesPerDim: 1.33,
    });

    expect(report.schema).toBe(P79_VECTOR_COMPRESSION_SCHEMA);
    expect(report.acceptable).toBe(true);
    expect(report.top10OverlapRatio).toBeGreaterThanOrEqual(0.9);
    expect(report.top10OverlapRatio).toBeLessThanOrEqual(1);
    expect(report.top10ExactOrderMatch).toBe(true);
    expect(report.compressionRatio).toBeGreaterThan(3.0);
    expect(report.maxAbsError).toBeGreaterThanOrEqual(0);
    expect(report.maxAbsError).toBeLessThanOrEqual(0.05);
    expect(report.float32BytesPerVector).toBe(FLOAT32_BYTES_PER_VECTOR);
    expect(report.bytesPerVector).toBe(encodedQuery.bytes);
    expect(report.bytesPerVector).toBeGreaterThan(0);
    expect(report.bytesPerVector).toBeLessThan(FLOAT32_BYTES_PER_VECTOR);
    expect(Array.isArray(report.reasons)).toBe(true);

    const recomputedRatio =
      report.float32BytesPerVector / report.bytesPerVector;
    expect(Math.abs(report.compressionRatio - recomputedRatio)).toBeLessThan(
      0.05,
    );
  });
});
