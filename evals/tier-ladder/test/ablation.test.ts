import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDatabase, type Embedder, type EvidenceMedia } from "@mocaos/cortex-core";

import {
  ABLATION_LEVERS,
  WAVE28_LEVERS,
  WAVE28_LEVER_FLAG_MAP,
  WAVE35_LEVERS,
  WAVE35_LEVER_FLAG_MAP,
  WAVE36_LEVERS,
  WAVE36_LEVER_FLAG_MAP,
  DiskCachedEmbedder,
  DiskEmbeddingCache,
  diffQueryOutcomes,
  diffQueryOutcomesByDepth,
  formatAblationSummary,
  formatDepthDiffSummary,
  formatWave28AblationMatrix,
  parseAblateArg,
  vecCacheKey,
  VEC_CACHE_FILE,
  type AblationRunRow,
  type DepthDiffReport,
  type DiskEmbeddingCacheEntry,
  type QueryScoreRecord,
  type Wave28AblationRow,
  type Wave28LeverId,
  type Wave35LeverId,
  type Wave36LeverId,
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

/* -------------------------------------------------------- Wave 28 levers */

describe("WAVE28_LEVERS", () => {
  test("orders L1..L8 with a total code-to-flag map and leaves Wave 27 intact", () => {
    const expectedIds: Wave28LeverId[] = ["L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8"];
    expect(WAVE28_LEVERS.map((lever) => lever.id)).toEqual(expectedIds);
    expect(WAVE28_LEVERS.map((lever) => lever.phase)).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
    expect(WAVE28_LEVERS.every((lever) => lever.name.trim().length > 0)).toBe(true);
    expect(Object.keys(WAVE28_LEVER_FLAG_MAP).sort()).toEqual([...expectedIds].sort());

    // One flag per lever, and every code resolves to the spec it names.
    expect(new Set(WAVE28_LEVERS.map((lever) => lever.flag)).size).toBe(WAVE28_LEVERS.length);
    for (const lever of WAVE28_LEVERS) {
      expect(WAVE28_LEVER_FLAG_MAP[lever.id]).toBe(lever.flag);
      // Wave 27's grid is frozen: new flags get their own metadata list.
      expect(ABLATION_LEVERS).not.toContain(lever.flag);
    }
    expect(ABLATION_LEVERS).toEqual([
      "propositionLift",
      "tripleIndex",
      "synonymEdges",
      "recognitionFilter",
      "contextualRetrieval",
      "queryPrefix",
      "convexFusion",
      "communityIndex",
      "contestedSurface",
      "fairPacking",
      "cpuMultiWindow",
    ]);
  });
});

describe("WAVE35_LEVERS", () => {
  test("orders 35A1..35B4 with a total code-to-flags map", () => {
    const expectedIds: Wave35LeverId[] = [
      "35A1",
      "35A2",
      "35A3",
      "35A4",
      "35B1",
      "35B2",
      "35B3",
      "35B4",
    ];
    expect(WAVE35_LEVERS.map((lever) => lever.id)).toEqual(expectedIds);
    expect(WAVE35_LEVERS.every((lever) => lever.name.trim().length > 0)).toBe(true);
    expect(Object.keys(WAVE35_LEVER_FLAG_MAP).sort()).toEqual([...expectedIds].sort());

    // `flag` is the primary (first) flag of the code's map entry, so a report
    // row and the parser can never disagree about what a code names.
    for (const lever of WAVE35_LEVERS) {
      const flags = WAVE35_LEVER_FLAG_MAP[lever.id];
      expect(flags[0]).toBe(lever.flag);
      expect(flags.length).toBeGreaterThan(0);
      for (const flag of flags) expect(typeof flag).toBe("string");
    }
    // Every Wave 35 flag is reachable through exactly one code.
    const mapped = WAVE35_LEVERS.flatMap((lever) => [...WAVE35_LEVER_FLAG_MAP[lever.id]]);
    expect(new Set(mapped).size).toBe(mapped.length);
    expect(mapped).toEqual(
      expect.arrayContaining([
        "selectiveBm25",
        "rm3Prf",
        "timeBuckets",
        "aspectCoverage",
        "densePrf",
        "trigraph",
        "paths",
        "setRisk",
        "gbr",
        "aspectMatrix",
        "timelineChangePoints",
      ]),
    );
    expect(mapped).toHaveLength(11);
    // Wave 27's grid stays frozen.
    for (const flag of mapped) expect(ABLATION_LEVERS).not.toContain(flag);
  });
});

describe("WAVE36_LEVERS", () => {
  test("orders 36A1/36D1-36D5 with a total one-flag code map", () => {
    const expectedIds: Wave36LeverId[] = ["36A1", "36D1", "36D2", "36D3", "36D4", "36D5"];
    expect(WAVE36_LEVERS.map((lever) => lever.id)).toEqual(expectedIds);
    expect(WAVE36_LEVERS.every((lever) => lever.name.trim().length > 0)).toBe(true);
    expect(Object.keys(WAVE36_LEVER_FLAG_MAP).sort()).toEqual([...expectedIds].sort());

    // Every Wave 36 code names exactly one flag, and that flag is its `flag`.
    for (const lever of WAVE36_LEVERS) {
      const flags = WAVE36_LEVER_FLAG_MAP[lever.id];
      expect(flags).toEqual([lever.flag]);
      expect(typeof lever.flag).toBe("string");
    }
    // Every Wave 36 flag is reachable through exactly one code, and none of
    // them leaks into Wave 27's frozen grid or a Wave 35 code.
    const mapped = WAVE36_LEVERS.flatMap((lever) => [...WAVE36_LEVER_FLAG_MAP[lever.id]]);
    expect(new Set(mapped).size).toBe(mapped.length);
    expect([...mapped].sort()).toEqual([
      "anchorBinding",
      "bilingualAnchor",
      "comparativeFairness",
      "coverageWindow",
      "predicateScan",
      "residualHop",
    ]);
    const wave35Mapped = WAVE35_LEVERS.flatMap(
      (lever) => [...WAVE35_LEVER_FLAG_MAP[lever.id]],
    );
    for (const flag of mapped) {
      expect(ABLATION_LEVERS).not.toContain(flag);
      expect(wave35Mapped).not.toContain(flag);
    }
  });
});

describe("parseAblateArg", () => {
  test("accepts Wave 28 codes case-insensitively and disables them", () => {
    expect(parseAblateArg("L1")).toEqual({ subjectMentions: false });
    expect(parseAblateArg("l3,l5")).toEqual({ hopChains: false, confidenceRouter: false });
    expect(parseAblateArg(" L2 , l8 ")).toEqual({
      residualGating: false,
      conformalSizing: false,
    });
    // Every code names exactly its own flag, and nothing else.
    for (const lever of WAVE28_LEVERS) {
      const flags = parseAblateArg(lever.id.toLowerCase());
      expect(Object.keys(flags)).toEqual([lever.flag]);
      expect(flags[lever.flag]).toBe(false);
    }
  });

  test("accepts flag names, including the Wave 27 grid", () => {
    expect(parseAblateArg("hopChains")).toEqual({ hopChains: false });
    expect(parseAblateArg("propositionLift")).toEqual({ propositionLift: false });
    expect(parseAblateArg("HOPCHAINS")).toEqual({ hopChains: false });
    for (const flag of ABLATION_LEVERS) {
      expect(parseAblateArg(flag)).toEqual({ [flag]: false });
    }
  });

  test("accepts Wave 35 codes and disables every flag the lever names", () => {
    expect(parseAblateArg("35A1")).toEqual({
      selectiveBm25: false,
      rm3Prf: false,
    });
    expect(parseAblateArg("35a2")).toEqual({
      timeBuckets: false,
      aspectCoverage: false,
    });
    expect(parseAblateArg("35B4")).toEqual({
      aspectMatrix: false,
      timelineChangePoints: false,
    });
    // Single-flag codes stay single.
    expect(parseAblateArg("35A3")).toEqual({ densePrf: false });
    expect(parseAblateArg("35B1")).toEqual({ paths: false });
    expect(parseAblateArg("35B3")).toEqual({ gbr: false });
    // Every code names exactly its own mapped flags, and nothing else.
    for (const lever of WAVE35_LEVERS) {
      const flags = parseAblateArg(lever.id.toLowerCase());
      expect(Object.keys(flags).sort()).toEqual([...WAVE35_LEVER_FLAG_MAP[lever.id]].sort());
      for (const flag of WAVE35_LEVER_FLAG_MAP[lever.id]) expect(flags[flag]).toBe(false);
    }
  });

  test("accepts the pre-registered kebab-case levers as single flags", () => {
    expect(parseAblateArg("set-risk")).toEqual({ setRisk: false });
    expect(parseAblateArg("time-buckets")).toEqual({ timeBuckets: false });
    expect(parseAblateArg("selective-bm25")).toEqual({ selectiveBm25: false });
    expect(parseAblateArg("rm3-prf")).toEqual({ rm3Prf: false });
    expect(parseAblateArg("aspect-coverage")).toEqual({ aspectCoverage: false });
    expect(parseAblateArg("dense-prf")).toEqual({ densePrf: false });
    expect(parseAblateArg("aspect-matrix")).toEqual({ aspectMatrix: false });
    expect(parseAblateArg("timeline-change-points")).toEqual({
      timelineChangePoints: false,
    });
    expect(parseAblateArg("paths")).toEqual({ paths: false });
    expect(parseAblateArg("gbr")).toEqual({ gbr: false });
    expect(parseAblateArg("trigraph")).toEqual({ trigraph: false });
    // Underscores and mixed case fold to the same flag.
    expect(parseAblateArg("set_risk")).toEqual({ setRisk: false });
    expect(parseAblateArg("TIMELINE-CHANGE-POINTS")).toEqual({
      timelineChangePoints: false,
    });
    // A doc-style grid mixes codes and kebab flags.
    expect(parseAblateArg("35A1,set-risk,gbr")).toEqual({
      selectiveBm25: false,
      rm3Prf: false,
      setRisk: false,
      gbr: false,
    });
  });

  test("accepts Wave 36 codes and disables every flag the lever names", () => {
    expect(parseAblateArg("36A1")).toEqual({ bilingualAnchor: false });
    expect(parseAblateArg("36d3")).toEqual({ coverageWindow: false });
    for (const lever of WAVE36_LEVERS) {
      const flags = parseAblateArg(lever.id.toLowerCase());
      expect(Object.keys(flags)).toEqual([lever.flag]);
      expect(flags[lever.flag]).toBe(false);
    }
    // The codes mix with earlier waves in one grid without duplicating keys.
    expect(parseAblateArg("36D1,36D5,L2")).toEqual({
      residualHop: false,
      comparativeFairness: false,
      residualGating: false,
    });
  });

  test("accepts the Wave 36 kebab-case levers as single flags", () => {
    expect(parseAblateArg("bilingual-anchor")).toEqual({ bilingualAnchor: false });
    expect(parseAblateArg("residual-hop")).toEqual({ residualHop: false });
    expect(parseAblateArg("anchor-binding")).toEqual({ anchorBinding: false });
    expect(parseAblateArg("coverage-window")).toEqual({ coverageWindow: false });
    expect(parseAblateArg("comparative-fairness")).toEqual({
      comparativeFairness: false,
    });
    expect(parseAblateArg("predicate-scan")).toEqual({ predicateScan: false });
    // Underscores and mixed case fold to the same flag.
    expect(parseAblateArg("ANCHOR-BINDING")).toEqual({ anchorBinding: false });
    expect(parseAblateArg("comparative_fairness")).toEqual({
      comparativeFairness: false,
    });
    // A code and its kebab alias name the same flag exactly once.
    expect(parseAblateArg("36D2,anchor-binding")).toEqual({ anchorBinding: false });
  });

  test("mixes codes and flag names without duplicating keys", () => {
    expect(parseAblateArg("L1, writeInvariant, l8")).toEqual({
      subjectMentions: false,
      writeInvariant: false,
      conformalSizing: false,
    });
    const duplicated = parseAblateArg("L1,L1,subjectMentions");
    expect(duplicated).toEqual({ subjectMentions: false });
    expect(Object.keys(duplicated)).toHaveLength(1);
  });

  test("throws on unknown or empty lever names", () => {
    expect(() => parseAblateArg("L9")).toThrow(/unknown lever "L9"/);
    expect(() => parseAblateArg("L1,bogusFlag")).toThrow(/unknown lever "bogusFlag"/);
    expect(() => parseAblateArg("bogus-flag")).toThrow(/unknown lever/);
    // A kebab-case spelling of a real flag is a lever, not an unknown token.
    expect(parseAblateArg("proposition-lift")).toEqual({ propositionLift: false });
    expect(() => parseAblateArg("")).toThrow(/no levers named/);
    expect(() => parseAblateArg("  ,  ")).toThrow(/no levers named/);
    // The error names the levers it would have accepted, so a typo is fixable.
    expect(() => parseAblateArg("L9")).toThrow(/L1-L8/);
    expect(() => parseAblateArg("L9")).toThrow(/propositionLift/);
  });
});

/* ------------------------------------------------------ depth-bucketed diff */

const depthBaseline: QueryScoreRecord[] = [
  { queryId: "h1-a", suite: "multi_hop", score: 0.6, topIds: ["d1"], hopDepth: 1, synthesisType: "single_fact" },
  { queryId: "h1-b", suite: "multi_hop", score: 0.6, topIds: ["d2"], hopDepth: 1, synthesisType: "single_fact" },
  { queryId: "h2-a", suite: "multi_hop", score: 0.5, topIds: ["d3"], hopDepth: 2, synthesisType: "comparison" },
  { queryId: "h2-b", suite: "multi_hop", score: 0.7, topIds: ["d4"], hopDepth: 2, synthesisType: "comparison" },
  { queryId: "h3-a", suite: "multi_hop", score: 0.4, topIds: ["d5"], hopDepth: 3, synthesisType: "aggregation" },
  { queryId: "h4-a", suite: "multi_hop", score: 0.2, topIds: ["d6"], hopDepth: 4 },
  // No hopDepth means single-hop, and this query has no synthesis label.
  { queryId: "plain", suite: "flat", score: 0.5, topIds: ["d7"] },
];

const depthCandidate: QueryScoreRecord[] = [
  { queryId: "h1-a", suite: "multi_hop", score: 0.8, topIds: ["d1"], hopDepth: 1, synthesisType: "single_fact" },
  { queryId: "h1-b", suite: "multi_hop", score: 0.6, topIds: ["d2"], hopDepth: 1, synthesisType: "single_fact" },
  { queryId: "h2-a", suite: "multi_hop", score: 0.4, topIds: ["d3"], hopDepth: 2, synthesisType: "comparison" },
  { queryId: "h2-b", suite: "multi_hop", score: 0.8, topIds: ["d4"], hopDepth: 2, synthesisType: "comparison" },
  { queryId: "h3-a", suite: "multi_hop", score: 0.9, topIds: ["d5"], hopDepth: 3, synthesisType: "aggregation" },
  { queryId: "h4-a", suite: "multi_hop", score: 0.2, topIds: ["d6"], hopDepth: 4 },
  { queryId: "plain", suite: "flat", score: 0.5 + 1e-15, topIds: ["d7"] },
  // Candidate-only query: it must not enter `overall` or any bucket.
  { queryId: "h9", suite: "multi_hop", score: 1, topIds: ["d9"], hopDepth: 2, synthesisType: "comparison" },
];

describe("diffQueryOutcomesByDepth", () => {
  test("keeps the overall diff identical to diffQueryOutcomes", () => {
    const report = diffQueryOutcomesByDepth(depthBaseline, depthCandidate);
    expect(report.overall).toEqual(diffQueryOutcomes(depthBaseline, depthCandidate));
    expect(report.overall.total).toBe(7);
    expect(report.overall.improved).toBe(3);
    expect(report.overall.regressed).toBe(1);
    expect(report.overall.tied).toBe(3);
    expect(report.overall.baselineMean).toBeCloseTo(0.5, 12);
    expect(report.overall.candidateMean).toBeCloseTo(0.6, 12);
    expect(report.overall.meanDelta).toBeCloseTo(0.1, 12);
  });

  test("buckets by hop depth in ascending order and sums back to the whole", () => {
    const report = diffQueryOutcomesByDepth(depthBaseline, depthCandidate);
    expect(report.byDepth.map((bucket) => bucket.hopDepth)).toEqual([1, 2, 3, 4]);
    expect(report.byDepth.map((bucket) => bucket.total)).toEqual([3, 2, 1, 1]);
    expect(report.byDepth.map((bucket) => bucket.improved)).toEqual([1, 1, 1, 0]);
    expect(report.byDepth.map((bucket) => bucket.regressed)).toEqual([0, 1, 0, 0]);
    expect(report.byDepth.map((bucket) => bucket.tied)).toEqual([2, 0, 0, 1]);
    expect(report.byDepth.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(report.overall.total);
    expect(report.byDepth.reduce((sum, bucket) => sum + bucket.improved, 0)).toBe(
      report.overall.improved,
    );

    const oneHop = report.byDepth[0];
    // Baseline 0.6 + 0.6 + 0.5, candidate 0.8 + 0.6 + 0.5.
    expect(oneHop?.baselineMean).toBeCloseTo(1.7 / 3, 12);
    expect(oneHop?.candidateMean).toBeCloseTo(1.9 / 3, 12);
    expect(oneHop?.meanDelta).toBeCloseTo(0.2 / 3, 12);
    expect(oneHop?.topRegressions).toHaveLength(0);

    const twoHop = report.byDepth[1];
    expect(twoHop?.baselineMean).toBeCloseTo(0.6, 12);
    expect(twoHop?.candidateMean).toBeCloseTo(0.6, 12);
    expect(twoHop?.meanDelta).toBe(0);
    // A flat 2-hop mean hides one win and one loss: the bucket names the loss.
    expect(twoHop?.topRegressions.map((entry) => entry.queryId)).toEqual(["h2-a"]);
    expect(twoHop?.topRegressions[0]?.delta).toBeCloseTo(-0.1, 12);

    const threeHop = report.byDepth[2];
    expect(threeHop?.meanDelta).toBeCloseTo(0.5, 12);
    expect(threeHop?.topRegressions).toHaveLength(0);

    const fourHop = report.byDepth[3];
    expect(fourHop?.meanDelta).toBe(0);
    expect(fourHop?.tied).toBe(1);
  });

  test("carries depth and synthesis labels on deltas and slices by synthesis type", () => {
    const report = diffQueryOutcomesByDepth(depthBaseline, depthCandidate);
    expect(Object.keys(report.bySynthesisType).sort()).toEqual([
      "aggregation",
      "comparison",
      "single_fact",
    ]);
    expect(report.bySynthesisType.single_fact?.total).toBe(2);
    expect(report.bySynthesisType.single_fact?.improved).toBe(1);
    expect(report.bySynthesisType.single_fact?.tied).toBe(1);
    expect(report.bySynthesisType.comparison?.total).toBe(2);
    expect(report.bySynthesisType.comparison?.regressed).toBe(1);
    expect(report.bySynthesisType.aggregation?.improved).toBe(1);
    expect(report.bySynthesisType.aggregation?.meanDelta).toBeCloseTo(0.5, 12);

    const comparisonRegressions = report.bySynthesisType.comparison?.topRegressions ?? [];
    expect(comparisonRegressions.map((entry) => entry.queryId)).toEqual(["h2-a"]);
    // The delta itself carries the labels, so a caller can re-slice without
    // re-reading the score records.
    expect(comparisonRegressions[0]?.hopDepth).toBe(2);
    expect(comparisonRegressions[0]?.synthesisType).toBe("comparison");
    expect(comparisonRegressions[0]?.baselineTopIds).toEqual(["d3"]);
  });

  test("groups unlabelled depth as 1-hop and sorts depths numerically", () => {
    const report = diffQueryOutcomesByDepth(depthBaseline, depthCandidate);
    const plainBucket = report.byDepth.find((bucket) => bucket.hopDepth === 1);
    expect(plainBucket?.total).toBe(3); // h1-a, h1-b, plain

    const nanBaseline: QueryScoreRecord[] = [
      { queryId: "n1", suite: "s", score: 0.5, topIds: [], hopDepth: Number.NaN },
      { queryId: "n2", suite: "s", score: 0.5, topIds: [], hopDepth: 2 },
      { queryId: "n3", suite: "s", score: 0.5, topIds: [], hopDepth: 10 },
    ];
    const nanCandidate: QueryScoreRecord[] = nanBaseline.map((record) => ({ ...record }));
    const nanReport = diffQueryOutcomesByDepth(nanBaseline, nanCandidate);
    // Numeric ascending: 1 before 2 before 10, not "1", "10", "2".
    expect(nanReport.byDepth.map((bucket) => bucket.hopDepth)).toEqual([1, 2, 10]);
    expect(nanReport.byDepth.every((bucket) => bucket.tied === bucket.total)).toBe(true);
  });

  test("limits per-bucket regressions without changing counts", () => {
    const baseline: QueryScoreRecord[] = [
      { queryId: "deep-a", suite: "s", score: 0.9, topIds: [], hopDepth: 3 },
      { queryId: "deep-b", suite: "s", score: 0.9, topIds: [], hopDepth: 3 },
      { queryId: "deep-c", suite: "s", score: 0.9, topIds: [], hopDepth: 3 },
    ];
    const candidate: QueryScoreRecord[] = [
      { queryId: "deep-a", suite: "s", score: 0.4, topIds: [], hopDepth: 3 },
      { queryId: "deep-b", suite: "s", score: 0.85, topIds: [], hopDepth: 3 },
      { queryId: "deep-c", suite: "s", score: 0.6, topIds: [], hopDepth: 3 },
    ];
    const report = diffQueryOutcomesByDepth(baseline, candidate, 1);
    expect(report.byDepth).toHaveLength(1);
    const bucket = report.byDepth[0];
    expect(bucket?.total).toBe(3);
    expect(bucket?.regressed).toBe(3);
    expect(bucket?.topRegressions).toHaveLength(1);
    expect(bucket?.topRegressions[0]?.queryId).toBe("deep-a");

    const none = diffQueryOutcomesByDepth(baseline, candidate, 0);
    expect(none.byDepth[0]?.topRegressions).toHaveLength(0);
    expect(none.byDepth[0]?.regressed).toBe(3);
  });

  test("reports empty buckets for empty or disjoint runs", () => {
    const report = diffQueryOutcomesByDepth([], []);
    expect(report.overall.total).toBe(0);
    expect(report.byDepth).toEqual([]);
    expect(report.bySynthesisType).toEqual({});

    const disjoint = diffQueryOutcomesByDepth(
      [{ queryId: "a", suite: "s", score: 0.5, topIds: [], hopDepth: 2 }],
      [{ queryId: "b", suite: "s", score: 0.5, topIds: [], hopDepth: 2 }],
    );
    expect(disjoint.overall.total).toBe(0);
    expect(disjoint.byDepth).toEqual([]);
  });

  test("keeps deltas free of label keys when the records omit them", () => {
    // Existing callers (run.ts) do not emit hopDepth or synthesisType; adding
    // the fields must not add keys to their deltas.
    const summary = diffQueryOutcomes(baselineRecords, candidateRecords);
    expect(summary.topWins[0]).not.toHaveProperty("hopDepth");
    expect(summary.topWins[0]).not.toHaveProperty("synthesisType");
    expect(summary.topRegressions[0]).not.toHaveProperty("hopDepth");
    const legacyReport = diffQueryOutcomesByDepth(baselineRecords, candidateRecords);
    expect(legacyReport.byDepth.map((bucket) => bucket.hopDepth)).toEqual([1]);
    expect(legacyReport.bySynthesisType).toEqual({});
  });
});

/* ------------------------------------------------------ depth diff rendering */

describe("formatDepthDiffSummary", () => {
  const report = diffQueryOutcomesByDepth(depthBaseline, depthCandidate);

  test("renders a GFM table keyed by hop depth with signed deltas", () => {
    const markdown = formatDepthDiffSummary(report);
    const lines = markdown.split("\n");
    expect(lines[0]).toBe("### Depth diff summary");
    expect(markdown).toContain(
      "| Hop depth | Queries | Improved | Regressed | Tied | Baseline mean | Candidate mean | Δ mean |",
    );
    expect(markdown).toContain("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    expect(markdown).toContain("| 1-hop | 3 | 1 | 0 | 2 | 0.567 | 0.633 | +0.067 |");
    expect(markdown).toContain("| 2-hop | 2 | 1 | 1 | 0 | 0.600 | 0.600 | 0.000 |");
    expect(markdown).toContain("| 3-hop | 1 | 1 | 0 | 0 | 0.400 | 0.900 | +0.500 |");
    expect(markdown).toContain("| 4-hop | 1 | 0 | 0 | 1 | 0.200 | 0.200 | 0.000 |");
    expect(markdown).toContain("| all | 7 | 3 | 1 | 3 | 0.500 | 0.600 | +0.100 |");

    // Row order is the depth ladder, and `all` closes the table.
    const dataRows = lines.filter((line) => /^\| (?:[0-9.]+-hop|all) \|/.test(line));
    expect(dataRows.map((line) => line.split("|")[1]?.trim())).toEqual([
      "1-hop",
      "2-hop",
      "3-hop",
      "4-hop",
      "all",
    ]);

    // Every table row has the header's column count.
    const headerLine = lines.find((line) => line.startsWith("| Hop depth |"));
    const width = (headerLine as string).split("|").length;
    for (const line of lines.filter((entry) => entry.startsWith("| "))) {
      expect(line.split("|").length).toBe(width);
    }
  });

  test("appends a synthesis-type table only when records carry labels", () => {
    const markdown = formatDepthDiffSummary(report);
    expect(markdown).toContain("### Diff by synthesis type");
    expect(markdown).toContain("| aggregation | 1 | 1 | 0 | 0 | 0.400 | 0.900 | +0.500 |");
    expect(markdown).toContain("| comparison | 2 | 1 | 1 | 0 | 0.600 | 0.600 | 0.000 |");
    expect(markdown).toContain("| single_fact | 2 | 1 | 0 | 1 | 0.600 | 0.700 | +0.100 |");
    // Sorted keys, so two runs render the same artifact.
    const typeRows = markdown
      .split("\n")
      .filter((line) => /^\| (?:aggregation|comparison|single_fact) \|/.test(line))
      .map((line) => line.split("|")[1]?.trim());
    expect(typeRows).toEqual(["aggregation", "comparison", "single_fact"]);

    const unlabelled = diffQueryOutcomesByDepth(baselineRecords, candidateRecords);
    const unlabelledMarkdown = formatDepthDiffSummary(unlabelled);
    expect(unlabelledMarkdown).toContain("### Depth diff summary");
    expect(unlabelledMarkdown).not.toContain("Diff by synthesis type");
  });

  test("describes an empty report instead of rendering an empty table", () => {
    const empty: DepthDiffReport = diffQueryOutcomesByDepth([], []);
    const markdown = formatDepthDiffSummary(empty);
    expect(markdown).toContain("### Depth diff summary");
    expect(markdown).toContain("_No depth-bucketed queries._");
    expect(markdown).not.toContain("| Hop depth |");
    expect(markdown).not.toContain("### Diff by synthesis type");
  });
});

/* ------------------------------------------------- Wave 28 matrix rendering */

const matrixRows: Wave28AblationRow[] = [
  {
    leverId: "L1",
    label: "- ontology subject mentions",
    status: "dropped",
    composite: 77.5,
    deltaVsBaseline: -2.5,
    suites: { musique_2wiki: 0.77 },
    escalationRate: 0.125,
    llmCalls: 3.24,
  },
  {
    leverId: "L2",
    label: "- residual mention gating",
    status: "kept",
    composite: 81,
    deltaVsBaseline: 1,
    suites: { musique_2wiki: 0.81, longmemeval: 0.88 },
    escalationRate: 0.075,
    llmCalls: 2.5,
  },
  {
    label: "baseline (all levers)",
    status: "baseline",
    composite: 80,
    deltaVsBaseline: 0,
    suites: { musique_2wiki: 0.8, beir_scifact: 0.84 },
    escalationRate: 0.1,
    llmCalls: 3,
  },
  {
    // Unlabelled probe: no lever code, no status, no cost counters.
    label: "unlabelled probe",
    composite: 79,
    deltaVsBaseline: -1,
    suites: { longmemeval: 0.87 },
  },
];

describe("formatWave28AblationMatrix", () => {
  test("renders lever, status, signed delta, cost and suite columns", () => {
    const markdown = formatWave28AblationMatrix(matrixRows);
    const lines = markdown.split("\n");
    expect(lines[0]).toBe("### Wave 28 ablation matrix");
    expect(markdown).toContain(
      "| Lever | Variant | Status | Composite | Δ vs baseline (pts) | Escalation | LLM calls | musique_2wiki | longmemeval | beir_scifact |",
    );
    expect(markdown).toContain(
      "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    // Dropped levers keep their row, with the delta that dropped them.
    expect(markdown).toContain(
      "| L1 | - ontology subject mentions | dropped | 77.50 | -2.50 | 12.5% | 3.2 | 0.770 | — | — |",
    );
    expect(markdown).toContain(
      "| L2 | - residual mention gating | kept | 81.00 | +1.00 | 7.5% | 2.5 | 0.810 | 0.880 | — |",
    );
    expect(markdown).toContain(
      "| — | baseline (all levers) | baseline | 80.00 | 0.00 | 10.0% | 3.0 | 0.800 | — | 0.840 |",
    );
    expect(markdown).toContain("| — | unlabelled probe | — | 79.00 | -1.00 | — | — | — | 0.870 | — |");
    expect(markdown).toContain("_A dropped lever keeps the delta that dropped it");
  });

  test("keeps suite columns in first-seen order and row width constant", () => {
    const markdown = formatWave28AblationMatrix(matrixRows);
    const lines = markdown.split("\n");
    const headerLine = lines.find((line) => line.startsWith("| Lever |")) as string;
    const headerCells = headerLine.split("|").map((cell) => cell.trim());
    const suiteIndexes = ["musique_2wiki", "longmemeval", "beir_scifact"].map((id) => {
      const index = headerCells.indexOf(id);
      expect(index).toBeGreaterThan(0);
      return index;
    });
    expect(suiteIndexes).toEqual([...suiteIndexes].sort((left, right) => left - right));

    const width = headerLine.split("|").length;
    for (const line of lines.filter((entry) => entry.startsWith("| "))) {
      expect(line.split("|").length).toBe(width);
    }

    // Input order is the lever order the run walked; never re-sorted.
    const labels = lines
      .filter((line) => /^\| (?:L\d|—) \|/.test(line))
      .map((line) => line.split("|")[2]?.trim());
    expect(labels).toEqual([
      "- ontology subject mentions",
      "- residual mention gating",
      "baseline (all levers)",
      "unlabelled probe",
    ]);
  });

  test("normalizes negative zero, missing cells and the dropped-lever note", () => {
    const markdown = formatWave28AblationMatrix([
      {
        label: "no cost measured",
        composite: -0,
        deltaVsBaseline: -0,
        suites: {},
        escalationRate: -0,
      },
    ]);
    expect(markdown).toContain("| — | no cost measured | — | 0.00 | 0.00 | 0.0% | — |");
    expect(markdown).not.toContain("-0.00");
    expect(markdown).not.toContain("-0.0%");
    expect(markdown).not.toContain("_A dropped lever");

    const empty = formatWave28AblationMatrix([]);
    expect(empty).toContain("### Wave 28 ablation matrix");
    expect(empty).toContain("_No ablation rows._");
    expect(empty).not.toContain("| Lever |");
  });

  test("escapes a pipe in a variant label instead of adding a column", () => {
    const markdown = formatWave28AblationMatrix([
      { label: "L1 | L2 stack", composite: 80, deltaVsBaseline: 0, suites: { s: 0.8 } },
    ]);
    expect(markdown).toContain("| L1 \\| L2 stack |");
    const lines = markdown.split("\n");
    const headerLine = lines.find((line) => line.startsWith("| Lever |")) as string;
    const dataRow = lines.find((line) => line.includes("L1 \\| L2 stack")) as string;
    // Logical width: 7 fixed columns + 1 suite column, plus the two leading and
    // trailing delimiters. The escaped pipe is still a physical "|", so only
    // the data row's raw split is wider — a renderer sees one cell.
    expect(headerLine.split("|").length).toBe(10);
    expect(dataRow.split("|").length).toBe(headerLine.split("|").length + 1);
    expect(dataRow).toContain("| 0.800 |");
  });

  test("renders every Wave 28 lever code when a full sweep is supplied", () => {
    const sweep: Wave28AblationRow[] = WAVE28_LEVERS.map((lever) => ({
      leverId: lever.id,
      label: `- ${lever.name}`,
      status: "kept",
      composite: 80,
      deltaVsBaseline: 0,
      suites: { multi_hop: 0.8 },
    }));
    const markdown = formatWave28AblationMatrix(sweep);
    for (const lever of WAVE28_LEVERS) {
      expect(markdown).toContain(`| ${lever.id} | - ${lever.name} | kept |`);
    }
    expect(markdown).not.toContain("_A dropped lever");
  });
});

