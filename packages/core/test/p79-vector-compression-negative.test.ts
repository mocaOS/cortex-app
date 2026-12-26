/**
 * Independent negative/failure controls for p79 vector compression auditing.
 *
 * Imports only the frozen contract symbols from
 * "../src/p79-vector-compression.ts".
 *
 * Focus:
 *   1. Numerical drift on large-dynamic-range vectors must fail the audit when
 *      maxAbsErrorAllowed is tight, with acceptable === false and explicit
 *      reasons (while a generous tolerance still accepts the same corpus).
 *   2. Hidden index growth must fail the audit when the per-dimension byte
 *      budget is tighter than the compressed representation (for example
 *      maxBytesPerDim: 0.5 with int8 storage), with explicit reasons.
 *   3. When both budgets are violated, both failures are named in reasons.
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

type DocVector = { id: string; vec: readonly number[] };

function assertAuditSchema(report: CompressionAuditReport): void {
  expect(report.schema).toBe(P79_VECTOR_COMPRESSION_SCHEMA);
  expect(report.schema).toBe("cortex/p79-vector-compression@1");
}

function assertExplicitReasons(report: CompressionAuditReport): void {
  expect(Array.isArray(report.reasons)).toBe(true);
  expect(report.reasons.length).toBeGreaterThan(0);
  for (const reason of report.reasons) {
    expect(typeof reason).toBe("string");
    expect(reason.trim().length).toBeGreaterThan(0);
  }
}

function hasDriftReason(report: CompressionAuditReport): boolean {
  return report.reasons.some((reason) =>
    /abs|error|drift|precision|quant/i.test(reason),
  );
}

function hasBytesReason(report: CompressionAuditReport): boolean {
  return report.reasons.some((reason) =>
    /byte|budget|dim|size|memory/i.test(reason),
  );
}

/**
 * Build a fixed corpus whose vectors span several orders of magnitude
 * (1000 down to 0.001). Symmetric int8 quantization computes one scale from
 * the largest magnitude, so the small components are rounded away and the
 * cosine scores drift measurably from the exact float32 scores.
 */
function buildLargeDynamicRangeCorpus(): {
  queryVec: number[];
  docVecs: DocVector[];
} {
  const dims = 8;
  const queryVec = [1000, 10, 1, 0.001, 0, 0, 0, 0];
  const docVecs: DocVector[] = [];
  for (let index = 0; index < 12; index += 1) {
    docVecs.push({
      id: `large-${String(index).padStart(2, "0")}`,
      vec: [
        1000 - index * 10,
        500 - index * 20,
        5 + index,
        0.001 * (index + 1),
        0.0001,
        0,
        0,
        0,
      ],
    });
  }
  expect(queryVec).toHaveLength(dims);
  docVecs.forEach((doc) => expect(doc.vec).toHaveLength(dims));
  return { queryVec, docVecs };
}

/** Build a compact, well-conditioned corpus for isolating byte-budget checks. */
function buildSmallRangeCorpus(): {
  queryVec: number[];
  docVecs: DocVector[];
  dims: number;
} {
  const dims = 16;
  const queryVec: number[] = Array.from({ length: dims }, (_, index) =>
    index === 0 ? 1 : 0,
  );
  const docVecs: DocVector[] = [];
  for (let index = 0; index < 12; index += 1) {
    docVecs.push({
      id: `compact-${String(index).padStart(2, "0")}`,
      vec: Array.from({ length: dims }, (_, dim) =>
        dim === 0 ? 1 : (index + 1) * 0.01 * (dim / dims),
      ),
    });
  }
  return { queryVec, docVecs, dims };
}

describe("p79-vector-compression independent negative controls", () => {
  test("symmetric int8 quantization exposes large-dynamic-range reconstruction drift", () => {
    const vec = [1000, 10, 1, 0.001, 0, 0, 0, 0];
    const block: QuantizedVectorBlock = quantizeInt8Symmetric(vec);

    expect(block.dims).toBe(vec.length);
    expect(block.q).toBeInstanceOf(Int8Array);
    expect(block.q.length).toBe(vec.length);
    expect(Number.isFinite(block.scale)).toBe(true);
    expect(block.scale).toBeGreaterThan(0);
    expect(block.bytes).toBeGreaterThanOrEqual(block.dims);

    const dequantized = dequantizeInt8Symmetric(block);
    expect(dequantized).toHaveLength(vec.length);
    const maxComponentError = Math.max(
      ...vec.map((value, index) => Math.abs(value - dequantized[index]!)),
    );
    expect(maxComponentError).toBeGreaterThan(0.0001);
  });

  test("tight maxAbsErrorAllowed rejects large-dynamic-range vectors with explicit drift reason", () => {
    const { queryVec, docVecs } = buildLargeDynamicRangeCorpus();

    const report = auditCompressionTopKDrift({
      queryVec,
      docVecs,
      maxAbsErrorAllowed: 0.0001,
      minTop10Overlap: 0,
      maxBytesPerDim: 16,
    });

    assertAuditSchema(report);
    expect(report.acceptable).toBe(false);
    expect(report.maxAbsError).toBeGreaterThan(0.0001);
    // The byte budget is generous here, so the rejection is attributable to
    // numerical drift rather than size.
    expect(report.bytesPerVector / queryVec.length).toBeLessThanOrEqual(16);
    assertExplicitReasons(report);
    expect(hasDriftReason(report)).toBe(true);
  });

  test("same large-dynamic-range corpus passes when maxAbsErrorAllowed is generous", () => {
    const { queryVec, docVecs } = buildLargeDynamicRangeCorpus();

    const report = auditCompressionTopKDrift({
      queryVec,
      docVecs,
      maxAbsErrorAllowed: 2.5,
      minTop10Overlap: 0,
      maxBytesPerDim: 16,
    });

    assertAuditSchema(report);
    expect(report.acceptable).toBe(true);
    expect(report.maxAbsError).toBeLessThanOrEqual(2.5);
  });

  test("maxBytesPerDim 0.5 rejects int8 storage even when numerical drift is tolerated", () => {
    const { queryVec, docVecs, dims } = buildSmallRangeCorpus();

    const report = auditCompressionTopKDrift({
      queryVec,
      docVecs,
      maxAbsErrorAllowed: 2.5,
      minTop10Overlap: 0,
      maxBytesPerDim: 0.5,
    });

    assertAuditSchema(report);
    expect(report.acceptable).toBe(false);
    expect(report.maxAbsError).toBeLessThanOrEqual(2.5);
    expect(report.bytesPerVector).toBeGreaterThan(0);
    expect(report.bytesPerVector / dims).toBeGreaterThan(0.5);
    expect(report.bytesPerVector).toBeLessThan(report.float32BytesPerVector);
    expect(report.float32BytesPerVector).toBe(dims * 4);
    expect(report.compressionRatio).toBeGreaterThan(1);
    assertExplicitReasons(report);
    expect(hasBytesReason(report)).toBe(true);
  });

  test("same compact corpus passes when maxBytesPerDim covers the compressed bytes", () => {
    const { queryVec, docVecs, dims } = buildSmallRangeCorpus();

    const report = auditCompressionTopKDrift({
      queryVec,
      docVecs,
      maxAbsErrorAllowed: 2.5,
      minTop10Overlap: 0,
      maxBytesPerDim: 2,
    });

    assertAuditSchema(report);
    expect(report.acceptable).toBe(true);
    expect(report.bytesPerVector / dims).toBeLessThanOrEqual(2);
  });

  test("simultaneous drift and byte-budget violations report both explicit reasons", () => {
    const { queryVec, docVecs } = buildLargeDynamicRangeCorpus();

    const report = auditCompressionTopKDrift({
      queryVec,
      docVecs,
      maxAbsErrorAllowed: 0.0001,
      minTop10Overlap: 0,
      maxBytesPerDim: 0.5,
    });

    assertAuditSchema(report);
    expect(report.acceptable).toBe(false);
    expect(report.maxAbsError).toBeGreaterThan(0.0001);
    expect(report.bytesPerVector / queryVec.length).toBeGreaterThan(0.5);
    assertExplicitReasons(report);
    expect(report.reasons.length).toBeGreaterThanOrEqual(2);
    expect(hasDriftReason(report)).toBe(true);
    expect(hasBytesReason(report)).toBe(true);
  });
});
