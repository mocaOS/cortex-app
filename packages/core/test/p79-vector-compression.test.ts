import { describe, expect, test } from "bun:test";

import {
  P79_VECTOR_COMPRESSION_SCHEMA,
  auditCompressionTopKDrift,
  dequantizeInt8Symmetric,
  quantizeInt8Symmetric,
  type CompressionAuditReport,
  type QuantizedVectorBlock,
} from "../src/p79-vector-compression.ts";

function unitVector(dims: number, activeIndex: number): number[] {
  const vec = new Array<number>(dims).fill(0);
  vec[activeIndex] = 1;
  return vec;
}

describe("quantizeInt8Symmetric", () => {
  test("quantizes a symmetric block and accounts for int8 payload plus float32 scale", () => {
    const block: QuantizedVectorBlock = quantizeInt8Symmetric([0.5, -0.5, 0.2, -0.2]);

    expect(block.dims).toBe(4);
    expect(block.scale).toBeCloseTo(0.5 / 127, 12);
    expect(block.q).toBeInstanceOf(Int8Array);
    expect(Array.from(block.q)).toEqual([127, -127, 51, -51]);
    expect(block.bytes).toBe(4 + 4);
    expect(block.bytes).toBe(block.q.byteLength + 4);
  });

  test("uses scale 1 for the zero vector", () => {
    const block = quantizeInt8Symmetric([0, 0, 0]);

    expect(block.dims).toBe(3);
    expect(block.scale).toBe(1);
    expect(Array.from(block.q)).toEqual([0, 0, 0]);
    expect(block.bytes).toBe(7);
  });

  test("clamps values at the symmetric int8 bounds", () => {
    const block = quantizeInt8Symmetric([1000, -1000, 0]);

    expect(Array.from(block.q)).toEqual([127, -127, 0]);
    expect(block.bytes).toBe(7);
  });

  test("preserves dimensions and byte accounting for larger vectors", () => {
    const vec = Array.from({ length: 64 }, (_, index) => (index % 2 === 0 ? 1 : -1));
    const block = quantizeInt8Symmetric(vec);

    expect(block.dims).toBe(64);
    expect(block.bytes).toBe(68);
    expect(block.q.every((value) => value === 127 || value === -127)).toBe(true);
  });

  test("handles the empty vector", () => {
    const block = quantizeInt8Symmetric([]);

    expect(block.dims).toBe(0);
    expect(block.scale).toBe(1);
    expect(block.q.byteLength).toBe(0);
    expect(block.bytes).toBe(4);
  });

  test("does not mutate the input", () => {
    const vec = [0.75, -0.25, 0.5];
    quantizeInt8Symmetric(vec);

    expect(vec).toEqual([0.75, -0.25, 0.5]);
  });
});

describe("dequantizeInt8Symmetric", () => {
  test("multiplies each stored value by the block scale", () => {
    const block = quantizeInt8Symmetric([0.5, -0.5, 0.25, -0.25]);
    const dequantized = dequantizeInt8Symmetric(block);

    expect(dequantized).toHaveLength(4);
    expect(dequantized[0]).toBeCloseTo(0.5, 6);
    expect(dequantized[1]).toBeCloseTo(-0.5, 6);
    expect(dequantized[2]).toBeCloseTo(0.25, 2);
    expect(dequantized[3]).toBeCloseTo(-0.25, 2);
  });

  test("returns zeroes for an all-zero block", () => {
    const block = quantizeInt8Symmetric([0, 0, 0, 0]);

    expect(dequantizeInt8Symmetric(block)).toEqual([0, 0, 0, 0]);
  });

  test("uses the scale recorded on the block", () => {
    const block: QuantizedVectorBlock = {
      dims: 3,
      scale: 0.25,
      q: new Int8Array([4, -2, 127]),
      bytes: 7,
    };

    expect(dequantizeInt8Symmetric(block)).toEqual([1, -0.5, 31.75]);
  });
});

describe("auditCompressionTopKDrift", () => {
  test("accepts quantized rankings that preserve top-10 order and budgets", () => {
    const dims = 32;
    const queryVec = Array.from({ length: dims }, (_, index) => (index + 1) / dims);
    const docVecs = Array.from({ length: 12 }, (_, docIndex) => ({
      id: `doc-${String(docIndex).padStart(2, "0")}`,
      vec: Array.from({ length: dims }, (_, dimIndex) =>
        ((dimIndex + docIndex) % dims) / dims + (dimIndex === docIndex ? 0.9 : 0),
      ),
    }));

    const report: CompressionAuditReport = auditCompressionTopKDrift({ queryVec, docVecs });

    expect(report.schema).toBe(P79_VECTOR_COMPRESSION_SCHEMA);
    expect(report.acceptable).toBe(true);
    expect(report.top10ExactOrderMatch).toBe(true);
    expect(report.top10OverlapRatio).toBe(1);
    expect(report.maxAbsError).toBeLessThanOrEqual(0.05);
    expect(report.bytesPerVector).toBe(dims + 4);
    expect(report.float32BytesPerVector).toBe(dims * 4);
    expect(report.compressionRatio).toBeCloseTo((dims * 4) / (dims + 4), 12);
    expect(report.reasons).toEqual([]);
  });

  test("ranks by exact cosine similarity with deterministic id tie breaks", () => {
    const dims = 8;
    const queryVec = unitVector(dims, 0);
    const docVecs = [
      { id: "best", vec: unitVector(dims, 0) },
      { id: "tie-b", vec: unitVector(dims, 0) },
      { id: "tie-a", vec: unitVector(dims, 0) },
      { id: "orthogonal", vec: unitVector(dims, 1) },
      { id: "opposite", vec: unitVector(dims, 0).map((value) => -value) },
    ];

    const report = auditCompressionTopKDrift({ queryVec, docVecs });

    expect(report.top10ExactOrderMatch).toBe(true);
    expect(report.top10OverlapRatio).toBe(1);
    expect(report.acceptable).toBe(true);
  });

  test("flags numerical drift beyond maxAbsErrorAllowed", () => {
    const queryVec = [1, 0, 0, 0];
    const docVecs = [
      { id: "a", vec: [1, 0.001, 0, 0] },
      { id: "b", vec: [0.2, 1, 0, 0] },
    ];

    const report = auditCompressionTopKDrift({
      queryVec,
      docVecs,
      maxAbsErrorAllowed: 1e-12,
    });

    expect(report.maxAbsError).toBeGreaterThan(1e-12);
    expect(report.acceptable).toBe(false);
    expect(report.reasons).toContain("max_abs_error_exceeded");
  });

  test("flags top-10 overlap below minTop10Overlap", () => {
    const dims = 8;
    const queryVec = [1, 1, 0, 0, 0, 0, 0, 0];
    const docVecs = [
      ...Array.from({ length: 10 }, (_, index) => ({
        id: `b-doc-${String(index).padStart(2, "0")}`,
        vec: [1, (10 - index) * 0.0003, 0, 0, 0, 0, 0, 0],
      })),
      { id: "a-doc-10", vec: [1, 0.0001, 0, 0, 0, 0, 0, 0] },
    ];

    const report = auditCompressionTopKDrift({
      queryVec,
      docVecs,
      minTop10Overlap: 0.95,
    });

    expect(dims).toBe(8);
    expect(report.top10ExactOrderMatch).toBe(false);
    expect(report.top10OverlapRatio).toBe(0.9);
    expect(report.acceptable).toBe(false);
    expect(report.reasons).toContain("top10_overlap_below_threshold");
  });

  test("flags per-dimension byte growth above maxBytesPerDim", () => {
    const dims = 8;
    const queryVec = unitVector(dims, 0);
    const docVecs = [
      { id: "a", vec: unitVector(dims, 0) },
      { id: "b", vec: unitVector(dims, 1) },
    ];

    // bytes per vector = 8 + 4 = 12, bytes per dim = 1.5
    const report = auditCompressionTopKDrift({
      queryVec,
      docVecs,
      maxBytesPerDim: 1.5,
    });
    expect(report.bytesPerVector).toBe(12);
    expect(report.bytesPerVector / dims).toBeCloseTo(1.5, 12);
    expect(report.acceptable).toBe(true);

    const rejected = auditCompressionTopKDrift({
      queryVec,
      docVecs,
      maxBytesPerDim: 1.49,
    });
    expect(rejected.acceptable).toBe(false);
    expect(rejected.reasons).toContain("bytes_per_dim_exceeded");
  });

  test("reports every violated reason together", () => {
    const queryVec = [1, 0, 0, 0];
    const docVecs = [
      { id: "a", vec: [1, 0.001, 0, 0] },
      { id: "b", vec: [0.2, 1, 0, 0] },
    ];

    const report = auditCompressionTopKDrift({
      queryVec,
      docVecs,
      maxAbsErrorAllowed: -1,
      minTop10Overlap: 2,
      maxBytesPerDim: 0.5,
    });

    expect(report.acceptable).toBe(false);
    expect(report.reasons).toEqual([
      "max_abs_error_exceeded",
      "top10_overlap_below_threshold",
      "bytes_per_dim_exceeded",
    ]);
  });

  test("reports exact-order mismatch with full overlap as still acceptable on budgets", () => {
    const queryVec = [1, 1, 0, 0, 0, 0, 0, 0];
    const docVecs = [
      { id: "b", vec: [1, 0.0012, 0, 0, 0, 0, 0, 0] },
      { id: "a", vec: [1, 0.0008, 0, 0, 0, 0, 0, 0] },
      { id: "c", vec: [1, 0.0004, 0, 0, 0, 0, 0, 0] },
    ];

    const report = auditCompressionTopKDrift({
      queryVec,
      docVecs,
      maxAbsErrorAllowed: 0.05,
      minTop10Overlap: 0.9,
      maxBytesPerDim: 1.5,
    });

    expect(report.top10ExactOrderMatch).toBe(false);
    expect(report.top10OverlapRatio).toBe(1);
    expect(report.acceptable).toBe(true);
  });

  test("handles an empty document set", () => {
    const queryVec = unitVector(8, 0);
    const report = auditCompressionTopKDrift({ queryVec, docVecs: [] });

    expect(report.top10ExactOrderMatch).toBe(true);
    expect(report.top10OverlapRatio).toBe(1);
    expect(report.maxAbsError).toBe(0);
    expect(report.bytesPerVector).toBe(12);
    expect(report.float32BytesPerVector).toBe(32);
    expect(report.compressionRatio).toBeCloseTo(32 / 12, 12);
    expect(report.acceptable).toBe(true);
    expect(report.reasons).toEqual([]);
  });

  test("does not mutate input vectors or document entries", () => {
    const queryVec = [1, -0.5, 0.25];
    const docVecs = [
      { id: "a", vec: [0.5, 0.25, -0.125] },
      { id: "b", vec: [0.1, -0.2, 0.3] },
    ];
    const queryCopy = [...queryVec];
    const docsCopy = docVecs.map((doc) => ({ id: doc.id, vec: [...doc.vec] }));

    auditCompressionTopKDrift({ queryVec, docVecs });

    expect(queryVec).toEqual(queryCopy);
    expect(docVecs).toEqual(docsCopy);
  });
});
