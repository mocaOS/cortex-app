import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDatabase, type Embedder, type EvidenceMedia } from "@mocaos/cortex-core";

import {
  DiskCachedEmbedder,
  DiskEmbeddingCache,
  diffQueryOutcomes,
  formatAblationSummary,
  vecCacheKey,
  VEC_CACHE_FILE,
  type AblationRunRow,
  type DiskEmbeddingCacheEntry,
  type QueryScoreRecord,
} from "../src/ablation.ts";

/* ------------------------------------------------------------- test utils */

/** Temp dir per test, removed in `finally` even when an assertion throws. */
async function withTempDir(
  prefix: string,
  fn: (dir: string) => Promise<void> | void,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SAMPLE_VECTOR = Float32Array.from([0.1, -2.5, 1 / 3, 1e-7, 12345.678, -0.000001]);

function sameFloats(left: Float32Array, right: Float32Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function documentVector(text: string): Float32Array {
  return Float32Array.from([text.length + 1, 0.5, -1.25, Math.PI]);
}

function queryVector(text: string): Float32Array {
  return Float32Array.from([100 + text.length, 0.25, 2.5, -Math.PI]);
}

class FakeEmbedder implements Embedder {
  readonly id: string;
  readonly dim = 4;
  readonly minCosine = 0.5;
  embedCalls = 0;
  batchCalls = 0;
  queryCalls = 0;
  multimodalCalls = 0;
  embedQuery?: (query: string) => Promise<Float32Array>;
  embedMultimodal?: (input: { text?: string; media?: EvidenceMedia }) => Promise<Float32Array>;

  constructor(options: { id?: string; query?: boolean; multimodal?: boolean } = {}) {
    this.id = options.id ?? "fake-embed-v1";
    if (options.query) {
      this.embedQuery = async (query: string): Promise<Float32Array> => {
        this.queryCalls += 1;
        return queryVector(query);
      };
    }
    if (options.multimodal) {
      this.embedMultimodal = async (input: {
        text?: string;
        media?: EvidenceMedia;
      }): Promise<Float32Array> => {
        this.multimodalCalls += 1;
        return Float32Array.from([(input.text ?? "").length, 1, 2, 3]);
      };
    }
  }

  async embed(text: string): Promise<Float32Array> {
    this.embedCalls += 1;
    return documentVector(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    this.batchCalls += 1;
    return texts.map((text) => documentVector(text));
  }
}

/* ------------------------------------------------------- DiskEmbeddingCache */

describe("DiskEmbeddingCache", () => {
  test("persists Float32 vectors exactly across close and reopen", async () => {
    await withTempDir("cortex-vec-cache-", (dir) => {
      const cache = new DiskEmbeddingCache({ cacheDir: dir });
      expect(cache.path).toBe(join(dir, VEC_CACHE_FILE));
      cache.set("model-a", "the museum was founded in 2020", SAMPLE_VECTOR);
      cache.set("model-a", "a second document", Float32Array.from([7, 8, 9]));
      expect(cache.size()).toBe(2);
      cache.close();
      cache.close(); // idempotent

      expect(existsSync(join(dir, VEC_CACHE_FILE))).toBe(true);
      expect(statSync(join(dir, VEC_CACHE_FILE)).size).toBeGreaterThan(0);

      const reopened = new DiskEmbeddingCache({ cacheDir: dir });
      try {
        const restored = reopened.get("model-a", "the museum was founded in 2020");
        expect(restored).toBeDefined();
        expect(restored).toBeInstanceOf(Float32Array);
        expect(restored?.length).toBe(SAMPLE_VECTOR.length);
        expect(sameFloats(restored as Float32Array, SAMPLE_VECTOR)).toBe(true);
        // Exact bit-for-bit round trip, not an approximation.
        expect(Array.from(restored as Float32Array)).toEqual(Array.from(SAMPLE_VECTOR));
        expect(reopened.size()).toBe(2);
        expect(reopened.get("model-a", "never written")).toBeUndefined();
      } finally {
        reopened.close();
      }
    });
  });

  test("keeps doc, query and model key spaces separate", async () => {
    await withTempDir("cortex-vec-cache-", (dir) => {
      const cache = new DiskEmbeddingCache({ cacheDir: dir });
      try {
        const doc = Float32Array.from([1, 2, 3]);
        const query = Float32Array.from([4, 5, 6]);
        cache.set("model-a", "shared text", doc);
        cache.set("model-a", "shared text", query, "query");

        expect(sameFloats(cache.get("model-a", "shared text") as Float32Array, doc)).toBe(true);
        expect(
          sameFloats(cache.get("model-a", "shared text", "doc") as Float32Array, doc),
        ).toBe(true);
        expect(
          sameFloats(cache.get("model-a", "shared text", "query") as Float32Array, query),
        ).toBe(true);
        // Same text, different model: never a hit.
        expect(cache.get("model-b", "shared text")).toBeUndefined();
        // Same text + model, unset kind: never a query hit.
        expect(
          sameFloats(cache.get("model-a", "shared text", "doc") as Float32Array, query),
        ).toBe(false);
        expect(cache.size()).toBe(2);
        expect(vecCacheKey("model-a", "shared text", "query")).not.toBe(
          vecCacheKey("model-a", "shared text", "doc"),
        );
      } finally {
        cache.close();
      }
    });
  });

  test("setBatch commits many rows in one transaction and overwrites in place", async () => {
    await withTempDir("cortex-vec-cache-", (dir) => {
      const cache = new DiskEmbeddingCache({ cacheDir: dir });
      try {
        const entries: DiskEmbeddingCacheEntry[] = [
          { modelId: "model-a", text: "doc one", vector: Float32Array.from([1, 1]) },
          { modelId: "model-a", text: "doc two", vector: Float32Array.from([2, 2]) },
          {
            modelId: "model-a",
            text: "query one",
            vector: Float32Array.from([3, 3]),
            kind: "query",
          },
        ];
        cache.setBatch(entries);
        expect(cache.size()).toBe(3);
        expect(cache.get("model-a", "doc two")).toBeDefined();
        expect(cache.get("model-a", "query one", "query")).toBeDefined();

        cache.setBatch([]);
        expect(cache.size()).toBe(3);

        // Overwrite by key: still three rows, new value.
        cache.setBatch([
          { modelId: "model-a", text: "doc two", vector: Float32Array.from([9, 9]) },
        ]);
        expect(cache.size()).toBe(3);
        expect(Array.from(cache.get("model-a", "doc two") as Float32Array)).toEqual([9, 9]);

        // The exact schema promised by the brief.
        const inspect = openDatabase(join(dir, VEC_CACHE_FILE));
        try {
          const columns = inspect
            .prepare("PRAGMA table_info(vec_cache)")
            .all<{ name: string; notnull: number; pk: number }>();
          expect(columns.map((column) => column.name)).toEqual([
            "cache_key",
            "model_id",
            "kind",
            "dim",
            "vec",
            "updated_at",
          ]);
          expect(columns.find((column) => column.name === "cache_key")?.pk).toBe(1);
          const rows = inspect
            .prepare(
              "SELECT cache_key, model_id, kind, dim, length(vec) AS bytes FROM vec_cache ORDER BY cache_key",
            )
            .all<{ cache_key: string; model_id: string; kind: string; dim: number; bytes: number }>();
          expect(rows).toHaveLength(3);
          const expectedKeys = new Set([
            vecCacheKey("model-a", "doc one", "doc"),
            vecCacheKey("model-a", "doc two", "doc"),
            vecCacheKey("model-a", "query one", "query"),
          ]);
          for (const row of rows) {
            expect(row.model_id).toBe("model-a");
            expect(["doc", "query"]).toContain(row.kind);
            expect(row.bytes).toBe(row.dim * 4);
            expect(expectedKeys.has(row.cache_key)).toBe(true);
          }
          const queryRow = rows.find((row) => row.kind === "query");
          expect(queryRow?.cache_key).toBe(vecCacheKey("model-a", "query one", "query"));
        } finally {
          inspect.close();
        }
      } finally {
        cache.close();
      }
    });
  });

  test("creates a missing cache directory chain and the default file name", async () => {
    await withTempDir("cortex-vec-cache-", (dir) => {
      const nested = join(dir, "state", "cortex-bench-cache", "vec-cache");
      expect(existsSync(nested)).toBe(false);
      const cache = new DiskEmbeddingCache({ cacheDir: nested });
      try {
        expect(existsSync(nested)).toBe(true);
        expect(existsSync(join(nested, "vec-cache.sqlite"))).toBe(true);
        expect(cache.path).toBe(join(nested, "vec-cache.sqlite"));
        expect(cache.size()).toBe(0);
      } finally {
        cache.close();
      }
      expect(() => cache.size()).toThrow();
    });
  });
});

/* ------------------------------------------------------ DiskCachedEmbedder */

describe("DiskCachedEmbedder", () => {
  test("counts hits and misses and keeps memory in front of disk", async () => {
    await withTempDir("cortex-vec-cache-", async (dir) => {
      const disk = new DiskEmbeddingCache({ cacheDir: dir });
      try {
        const inner = new FakeEmbedder();
        const embedder = new DiskCachedEmbedder(inner, disk);

        expect(embedder.id).toBe("fake-embed-v1");
        expect(embedder.dim).toBe(4);
        expect(embedder.minCosine).toBe(0.5);

        const first = await embedder.embedBatch(["alpha", "beta"]);
        expect(first).toHaveLength(2);
        expect(sameFloats(first[0] as Float32Array, documentVector("alpha"))).toBe(true);
        expect(embedder.counters).toEqual({ hits: 0, misses: 2 });
        expect(inner.batchCalls).toBe(1);

        // L1: second call in the same instance never reaches inner or disk.
        const second = await embedder.embedBatch(["alpha", "beta"]);
        expect(sameFloats(second[1] as Float32Array, documentVector("beta"))).toBe(true);
        expect(embedder.counters).toEqual({ hits: 2, misses: 2 });
        expect(inner.batchCalls).toBe(1);

        // Mixed batch: one L1 hit, one miss delegated alone.
        const mixed = await embedder.embedBatch(["alpha", "gamma"]);
        expect(sameFloats(mixed[1] as Float32Array, documentVector("gamma"))).toBe(true);
        expect(embedder.counters).toEqual({ hits: 3, misses: 3 });
        expect(inner.batchCalls).toBe(2);
        expect(disk.size()).toBe(3);

        // L2: a fresh wrapper on the same disk serves everything from disk.
        const reopened = new DiskCachedEmbedder(new FakeEmbedder(), disk);
        await reopened.embedBatch(["alpha", "beta", "gamma"]);
        expect(reopened.counters).toEqual({ hits: 3, misses: 0 });

        // Single-vector path shares the same doc key space.
        const cached = reopened.counters.hits;
        await reopened.embed("alpha");
        expect(reopened.counters.hits).toBe(cached + 1);
      } finally {
        disk.close();
      }
    });
  });

  test("embedQuery uses the query key space and delegates to inner.embedQuery", async () => {
    await withTempDir("cortex-vec-cache-", async (dir) => {
      const disk = new DiskEmbeddingCache({ cacheDir: dir });
      try {
        const inner = new FakeEmbedder({ query: true });
        const embedder = new DiskCachedEmbedder(inner, disk);

        const doc = await embedder.embed("alpha");
        const query = await embedder.embedQuery("alpha");
        expect(sameFloats(doc, documentVector("alpha"))).toBe(true);
        expect(sameFloats(query, queryVector("alpha"))).toBe(true);
        expect(sameFloats(doc, query)).toBe(false);
        expect(inner.queryCalls).toBe(1);
        expect(inner.embedCalls).toBe(1);
        expect(embedder.counters).toEqual({ hits: 0, misses: 2 });
        expect(disk.size()).toBe(2);

        // Neither kind shadows the other on a fresh wrapper over the same disk.
        const reopenedInner = new FakeEmbedder({ query: true });
        const reopened = new DiskCachedEmbedder(reopenedInner, disk);
        expect(sameFloats(await reopened.embedQuery("alpha"), queryVector("alpha"))).toBe(true);
        expect(sameFloats(await reopened.embed("alpha"), documentVector("alpha"))).toBe(true);
        expect(reopened.counters).toEqual({ hits: 2, misses: 0 });
        expect(reopenedInner.queryCalls).toBe(0);
        expect(reopenedInner.embedCalls).toBe(0);
      } finally {
        disk.close();
      }
    });
  });

  test("embedQuery falls back to inner.embed without sharing a doc cache slot", async () => {
    await withTempDir("cortex-vec-cache-", async (dir) => {
      const disk = new DiskEmbeddingCache({ cacheDir: dir });
      try {
        const inner = new FakeEmbedder();
        const embedder = new DiskCachedEmbedder(inner, disk);
        const viaQuery = await embedder.embedQuery("gamma");
        expect(sameFloats(viaQuery, documentVector("gamma"))).toBe(true);
        expect(inner.embedCalls).toBe(1);
        expect(inner.queryCalls).toBe(0);

        // Same numeric vector, but `doc` and `query` keys are distinct slots,
        // so the document path still asks the inner embedder once.
        const viaDoc = await embedder.embed("gamma");
        expect(sameFloats(viaDoc, viaQuery)).toBe(true);
        expect(inner.embedCalls).toBe(2);
        expect(embedder.counters).toEqual({ hits: 0, misses: 2 });
        expect(disk.size()).toBe(2);

        // Warm from disk on either path.
        const reopened = new DiskCachedEmbedder(new FakeEmbedder(), disk);
        await reopened.embedQuery("gamma");
        await reopened.embed("gamma");
        expect(reopened.counters).toEqual({ hits: 2, misses: 0 });
      } finally {
        disk.close();
      }
    });
  });

  test("only exposes embedMultimodal when the inner embedder has it", async () => {
    await withTempDir("cortex-vec-cache-", async (dir) => {
      const disk = new DiskEmbeddingCache({ cacheDir: dir });
      try {
        const textOnly = new DiskCachedEmbedder(new FakeEmbedder(), disk);
        expect(textOnly.embedMultimodal).toBeUndefined();

        const multimodalInner = new FakeEmbedder({ multimodal: true });
        const multimodal = new DiskCachedEmbedder(multimodalInner, disk);
        expect(typeof multimodal.embedMultimodal).toBe("function");
        const vector = await multimodal.embedMultimodal?.({ text: "a diagram", media: undefined });
        expect(vector).toBeInstanceOf(Float32Array);
        expect(multimodalInner.multimodalCalls).toBe(1);
        // Multimodal vectors are delegated, never cached by text alone.
        expect(multimodal.counters).toEqual({ hits: 0, misses: 0 });
        await multimodal.embedMultimodal?.({ text: "a diagram" });
        expect(multimodalInner.multimodalCalls).toBe(2);
      } finally {
        disk.close();
      }
    });
  });
});

/* ---------------------------------------------------------- per-query diff */

const baselineRecords: QueryScoreRecord[] = [
  { queryId: "q1", suite: "suite_one", score: 0.4, topIds: ["d1", "d2"] },
  { queryId: "q2", suite: "suite_one", score: 0.8, topIds: ["d3"] },
  { queryId: "q3", suite: "suite_two", score: 0.5, topIds: ["d4"] },
];

const candidateRecords: QueryScoreRecord[] = [
  { queryId: "q1", suite: "suite_one", score: 0.9, topIds: ["d2", "d1"] },
  { queryId: "q2", suite: "suite_one", score: 0.3, topIds: ["d5"] },
  { queryId: "q3", suite: "suite_two", score: 0.5, topIds: ["d4"] },
  // Candidate-only query: not comparable, so it must not enter `total`.
  { queryId: "q9", suite: "suite_two", score: 1, topIds: ["d9"] },
];

describe("diffQueryOutcomes", () => {
  test("counts wins, losses and ties and reports means", () => {
    const summary = diffQueryOutcomes(baselineRecords, candidateRecords);
    expect(summary.total).toBe(3);
    expect(summary.improved).toBe(1);
    expect(summary.regressed).toBe(1);
    expect(summary.tied).toBe(1);
    expect(summary.baselineMean).toBeCloseTo((0.4 + 0.8 + 0.5) / 3, 12);
    expect(summary.candidateMean).toBeCloseTo((0.9 + 0.3 + 0.5) / 3, 12);
    expect(summary.meanDelta).toBeCloseTo(
      summary.candidateMean - summary.baselineMean,
      12,
    );
    expect(summary.topWins).toHaveLength(1);
    expect(summary.topRegressions).toHaveLength(1);
    expect(summary.topWins[0]?.queryId).toBe("q1");
    expect(summary.topWins[0]?.delta).toBeCloseTo(0.5, 12);
    expect(summary.topRegressions[0]?.queryId).toBe("q2");
    expect(summary.topRegressions[0]?.delta).toBeCloseTo(-0.5, 12);
    expect(summary.topWins[0]?.baselineTopIds).toEqual(["d1", "d2"]);
    expect(summary.topWins[0]?.candidateTopIds).toEqual(["d2", "d1"]);
    // Copies, not aliases into the caller's records.
    expect(summary.topWins[0]?.baselineTopIds).not.toBe(baselineRecords[0]?.topIds);
  });

  test("orders wins and regressions by absolute delta with a stable tie-break", () => {
    const baseline: QueryScoreRecord[] = [
      { queryId: "small", suite: "s", score: 0.5, topIds: [] },
      { queryId: "big", suite: "s", score: 0.5, topIds: [] },
      { queryId: "second", suite: "s", score: 0.5, topIds: [] },
      { queryId: "tie-a", suite: "a", score: 0.5, topIds: [] },
      { queryId: "tie-b", suite: "b", score: 0.5, topIds: [] },
      { queryId: "loss-big", suite: "s", score: 0.9, topIds: [] },
      { queryId: "loss-small", suite: "s", score: 0.9, topIds: [] },
    ];
    const candidate: QueryScoreRecord[] = [
      { queryId: "small", suite: "s", score: 0.55, topIds: [] },
      { queryId: "big", suite: "s", score: 0.95, topIds: [] },
      { queryId: "second", suite: "s", score: 0.75, topIds: [] },
      { queryId: "tie-a", suite: "a", score: 0.6, topIds: [] },
      { queryId: "tie-b", suite: "b", score: 0.6, topIds: [] },
      { queryId: "loss-big", suite: "s", score: 0.1, topIds: [] },
      { queryId: "loss-small", suite: "s", score: 0.85, topIds: [] },
    ];
    const summary = diffQueryOutcomes(baseline, candidate);
    expect(summary.improved).toBe(5);
    expect(summary.regressed).toBe(2);
    expect(summary.topWins.map((entry) => entry.queryId).slice(0, 5)).toEqual([
      "big",
      "second",
      // Equal deltas (0.10) keep a stable suite::queryId order.
      "tie-a",
      "tie-b",
      "small",
    ]);
    expect(summary.topRegressions.map((entry) => entry.queryId)).toEqual([
      "loss-big",
      "loss-small",
    ]);

    const limited = diffQueryOutcomes(baseline, candidate, 2);
    expect(limited.topWins).toHaveLength(2);
    expect(limited.topRegressions).toHaveLength(2);
    expect(limited.improved).toBe(5);
    const none = diffQueryOutcomes(baseline, candidate, 0);
    expect(none.topWins).toHaveLength(0);
    expect(none.topRegressions).toHaveLength(0);
  });

  test("treats float noise as a tie and handles empty intersections", () => {
    const summary = diffQueryOutcomes(
      [{ queryId: "q", suite: "s", score: 0.5, topIds: [] }],
      [{ queryId: "q", suite: "s", score: 0.5 + 1e-15, topIds: [] }],
    );
    expect(summary.total).toBe(1);
    expect(summary.improved).toBe(0);
    expect(summary.regressed).toBe(0);
    expect(summary.tied).toBe(1);
    expect(summary.meanDelta).toBe(0);

    const empty = diffQueryOutcomes([], []);
    expect(empty).toEqual({
      total: 0,
      improved: 0,
      regressed: 0,
      tied: 0,
      baselineMean: 0,
      candidateMean: 0,
      meanDelta: 0,
      topWins: [],
      topRegressions: [],
    });
  });
});

/* ------------------------------------------------------ summary rendering */

describe("formatAblationSummary", () => {
  const rows: AblationRunRow[] = [
    {
      label: "baseline (all levers)",
      composite: 80,
      deltaVsBaseline: 0,
      suites: { suite_one: 0.8, suite_two: 0.7 },
      p50Ms: 9.25,
      p95Ms: 18.5,
    },
    {
      label: "- triple index",
      composite: 78.25,
      deltaVsBaseline: -1.75,
      suites: { suite_one: 0.75, suite_two: 0.7, suite_three: 0.5 },
      p50Ms: 8,
      p95Ms: 17.5,
    },
    {
      label: "+ synonym edges",
      composite: 81.5,
      deltaVsBaseline: 1.5,
      suites: { suite_one: 0.83, suite_two: 0.68 },
    },
  ];

  test("renders a GitHub-flavored comparison table with signed deltas", () => {
    const markdown = formatAblationSummary(rows);
    const lines = markdown.split("\n");
    expect(lines[0]).toBe("### Ablation summary");
    expect(markdown).toContain(
      "| Variant | Composite | Δ vs baseline (pts) | suite_one | suite_two | suite_three | p50 (ms) | p95 (ms) |",
    );
    expect(markdown).toContain("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    expect(markdown).toContain(
      "| baseline (all levers) | 80.00 | 0.00 | 0.800 | 0.700 | — | 9.3 | 18.5 |",
    );
    expect(markdown).toContain(
      "| - triple index | 78.25 | -1.75 | 0.750 | 0.700 | 0.500 | 8.0 | 17.5 |",
    );
    expect(markdown).toContain(
      "| + synonym edges | 81.50 | +1.50 | 0.830 | 0.680 | — | — | — |",
    );

    // Suite columns are a union in first-seen order, not a rewrite per row.
    const suiteHeaders = ["suite_one", "suite_two", "suite_three"];
    const headerIndexes = suiteHeaders.map((id) => {
      const index = lines[2]?.split("|").findIndex((cell) => cell.trim() === id) ?? -1;
      expect(index).toBeGreaterThan(0);
      return index;
    });
    expect(headerIndexes).toEqual([...headerIndexes].sort((left, right) => left - right));

    // Every data row has exactly the header's column count.
    const width = (lines[2] as string).split("|").length;
    for (const line of lines.filter((entry) => entry.startsWith("| "))) {
      expect(line.split("|").length).toBe(width);
    }
  });

  test("normalizes negative zero and descriptors for missing rows", () => {
    const markdown = formatAblationSummary([
      { label: "no change", composite: 70, deltaVsBaseline: -0, suites: { s: 0.7 } },
    ]);
    expect(markdown).toContain("| no change | 70.00 | 0.00 | 0.700 | — | — |");
    expect(markdown).not.toContain("-0.00");

    const empty = formatAblationSummary([]);
    expect(empty).toContain("### Ablation summary");
    expect(empty).toContain("_No ablation rows._");
    expect(empty).not.toContain("| Variant |");
  });
});
