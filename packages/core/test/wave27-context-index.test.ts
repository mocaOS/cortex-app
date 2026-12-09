/**
 * Wave 27E — Anthropic Contextual Retrieval legs.
 *
 * These tests pin the properties that make the contextual legs safe to expose
 * next to the regular lexical/dense legs:
 *
 * - a query term that only exists in the model-written *context header* still
 *   retrieves the parent evidence id (that is the whole point of Contextual
 *   Retrieval), without ever reading `evidence.content`;
 * - the dense leg obeys the stamped-embedder rule (`embedder_id` + `dim`) and
 *   the exact-cosine `minCosine` floor after the binary shortlist;
 * - retracted / invisible evidence ids and cross-scope contexts never leak
 *   out of either leg, even when the context text itself matches;
 * - hostile FTS5 syntax (`foo:bar*`, `NOT (a)`, quotes, `^`, `:`) never throws.
 */

import { describe, expect, test } from "bun:test";

import {
  type ContextHit,
  type SearchContextDenseOptions,
  type SearchContextFtsOptions,
  searchEvidenceContextDense,
  searchEvidenceContextFts,
} from "../src/context-index.ts";
import {
  DeterministicMultilingualEmbedder,
  cosineFloat32,
  float32ToBytes,
  quantizeBinary,
  uint32ToBytes,
} from "../src/embedder.ts";
import { EnrichmentStore } from "../src/enrichment-store.ts";
import { openDatabase, type DatabaseHandle } from "../src/sqlite.ts";

const SCOPE_A = "scope:wave27-context-a";
const SCOPE_B = "scope:wave27-context-b";
const MODEL = "llm:wave27-context";
const OTHER_EMBEDDER = "other-embedder@256";
const EMBEDDER = new DeterministicMultilingualEmbedder();

interface Fixture {
  db: DatabaseHandle;
  store: EnrichmentStore;
}

function setup(): Fixture {
  const db = openDatabase(":memory:");
  const store = new EnrichmentStore(db, { now: () => 1_000 });
  return { db, store };
}

/** Writes the context header (the lexical mirror is filled by the store). */
function writeContext(
  fixture: Fixture,
  evidenceId: string,
  scopeId: string,
  contextText: string,
): void {
  fixture.store.upsertEvidenceContext({
    evidenceId,
    scopeId,
    contextText,
    modelId: MODEL,
    now: 1_000,
  });
}

/** Writes the context header plus a full binary + float vector pair. */
function writeContextVector(
  fixture: Fixture,
  evidenceId: string,
  scopeId: string,
  contextText: string,
  options: { embedderId?: string; dim?: number } = {},
): Float32Array {
  const vector = EMBEDDER.embedSync(contextText);
  fixture.store.upsertEvidenceContext({
    evidenceId,
    scopeId,
    contextText,
    modelId: MODEL,
    embedderId: options.embedderId ?? EMBEDDER.id,
    dim: options.dim ?? vector.length,
    binary: uint32ToBytes(quantizeBinary(vector)),
    float: float32ToBytes(vector),
    now: 1_000,
  });
  return vector;
}

/** Writes unrelated context rows so BM25's idf term is non-degenerate. */
function writeFillerContexts(fixture: Fixture, scopeId: string, count: number): void {
  const topics = [
    "harbour crane schedule",
    "sourdough oven temperatures",
    "kitchen inventory counts",
    "quarterly payroll ledger",
    "atlas map scan",
    "orchard harvest log",
    "railway timetable notes",
    "ceramic glaze recipes",
    "solar panel wiring",
    "carpentry jig setup",
    "vineyard pruning plan",
    "ferry crossing times",
  ];
  for (let index = 0; index < count; index += 1) {
    const topic = topics[index % topics.length] ?? "unrelated note";
    writeContext(fixture, `filler-${index}`, scopeId, `${topic} number ${index}`);
  }
}

function fts(
  fixture: Fixture,
  queryTokens: readonly string[],
  visibleEvidenceIds: ReadonlySet<string>,
  options: { scopeId?: string; limit?: number } = {},
): ContextHit[] {
  const request: SearchContextFtsOptions = {
    scopeId: options.scopeId ?? SCOPE_A,
    queryTokens,
    visibleEvidenceIds,
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  };
  return searchEvidenceContextFts(fixture.db, request);
}

function dense(
  fixture: Fixture,
  queryVector: Float32Array,
  visibleEvidenceIds: ReadonlySet<string>,
  options: {
    scopeId?: string;
    embedderId?: string;
    topK?: number;
    minCosine?: number;
  } = {},
): ContextHit[] {
  const request: SearchContextDenseOptions = {
    scopeId: options.scopeId ?? SCOPE_A,
    embedderId: options.embedderId ?? EMBEDDER.id,
    queryVector,
    visibleEvidenceIds,
    ...(options.topK === undefined ? {} : { topK: options.topK }),
    ...(options.minCosine === undefined ? {} : { minCosine: options.minCosine }),
  };
  return searchEvidenceContextDense(fixture.db, request);
}

function ids(hits: readonly ContextHit[]): string[] {
  return hits.map((hit) => hit.evidenceId);
}

function assertDescending(hits: readonly ContextHit[]): void {
  for (let i = 1; i < hits.length; i += 1) {
    const previous = hits[i - 1];
    const current = hits[i];
    if (!previous || !current) throw new Error("unexpected hole in hit list");
    expect(current.score).toBeLessThanOrEqual(previous.score);
    if (current.score === previous.score) {
      expect(previous.evidenceId < current.evidenceId).toBe(true);
    }
  }
}

// ---------------------------------------------------------------------------
// Lexical (BM25) leg
// ---------------------------------------------------------------------------

describe("searchEvidenceContextFts", () => {
  test("retrieves the parent evidence id through a context-only term", () => {
    const fixture = setup();
    writeContext(
      fixture,
      "ev-berlin",
      SCOPE_A,
      "Quarterly budget review for the Berlin office relocation.",
    );
    writeContext(fixture, "ev-tokyo", SCOPE_A, "Quarterly budget review for the Tokyo office.");
    // Nothing else exists: no `evidence` table, no raw chunk text. The hit can
    // only come from the context header.
    expect(
      fixture.db.prepare("SELECT name FROM sqlite_master WHERE name = 'evidence'").get(),
    ).toBeFalsy();

    const hits = fts(fixture, ["berlin"], new Set(["ev-berlin", "ev-tokyo"]));

    expect(ids(hits)).toEqual(["ev-berlin"]);
    const hit = hits[0];
    expect(hit).toBeDefined();
    expect(hit?.source).toBe("fts");
    expect(hit?.score).toBeGreaterThan(0);
    expect(hit?.contextText).toContain("Berlin");
  });

  test("ORs the query tokens and grades matches by relevance", () => {
    const fixture = setup();
    // A small corpus is needed for BM25's idf signal: with three documents in
    // the whole index every raw score is ~-3e-6 and the positive-score clamp
    // (`max(0.0001, -bm25)`) flattens the ranking.
    writeFillerContexts(fixture, SCOPE_A, 24);
    writeContext(fixture, "ev-partial", SCOPE_A, "Berlin budget.");
    writeContext(fixture, "ev-full", SCOPE_A, "Berlin budget review.");
    const visible = new Set(["ev-partial", "ev-full"]);

    const hits = fts(fixture, ["berlin", "budget", "review"], visible);

    expect(ids(hits).sort()).toEqual(["ev-full", "ev-partial"]);
    expect(hits[0]?.evidenceId).toBe("ev-full");
    expect(hits[0]?.score ?? 0).toBeGreaterThan(hits[1]?.score ?? 0);
    assertDescending(hits);
  });

  test("breaks score ties by evidenceId ascending and honours limit", () => {
    const fixture = setup();
    for (const id of ["ev-c", "ev-b", "ev-a"]) {
      writeContext(fixture, id, SCOPE_A, "Identical contextual header about the harbour.");
    }
    const visible = new Set(["ev-a", "ev-b", "ev-c"]);

    expect(ids(fts(fixture, ["harbour"], visible))).toEqual(["ev-a", "ev-b", "ev-c"]);
    expect(ids(fts(fixture, ["harbour"], visible, { limit: 2 }))).toEqual(["ev-a", "ev-b"]);
    expect(fts(fixture, ["harbour"], visible, { limit: 0 })).toEqual([]);
  });

  test("returns [] when no usable token remains", () => {
    const fixture = setup();
    writeContext(fixture, "ev-1", SCOPE_A, "Berlin budget review.");

    expect(fts(fixture, [], new Set(["ev-1"]))).toEqual([]);
    expect(fts(fixture, ["", "   "], new Set(["ev-1"]))).toEqual([]);
    expect(fts(fixture, ["AND", "OR"], new Set(["ev-1"]))).toEqual([]);
    expect(fts(fixture, ["...", "!!!", "***"], new Set(["ev-1"]))).toEqual([]);
    expect(fts(fixture, ["berlin"], new Set())).toEqual([]);
  });

  test("never returns invisible, retracted or cross-scope contexts", () => {
    const fixture = setup();
    writeContext(fixture, "ev-visible", SCOPE_A, "Berlin harbour budget.");
    writeContext(fixture, "ev-retracted", SCOPE_A, "Berlin harbour budget.");
    writeContext(fixture, "ev-cross-scope", SCOPE_B, "Berlin harbour budget.");

    const hits = fts(fixture, ["berlin", "harbour"], new Set(["ev-visible", "ev-cross-scope"]));

    expect(ids(hits)).toEqual(["ev-visible"]);

    // Even with the cross-scope id visible, scope A must not return it.
    const scopeB = fts(fixture, ["berlin"], new Set(["ev-visible", "ev-cross-scope"]), {
      scopeId: SCOPE_B,
    });
    expect(ids(scopeB)).toEqual(["ev-cross-scope"]);
  });

  test("survives hostile FTS5 characters without throwing", () => {
    const fixture = setup();
    writeContext(fixture, "ev-berlin", SCOPE_A, "Berlin harbour budget review.");
    const visible = new Set(["ev-berlin"]);

    const hostile: string[][] = [
      ["foo:bar*"],
      ["NOT (a)"],
      ["AND"],
      ['"'],
      ['"" OR ""'],
      ['"; DROP TABLE evidence_context; --'],
      ["^berlin"],
      ["berlin*"],
      ["content:berlin"],
      ["(-)"],
      ["NEAR(a b, 1)"],
      ["berlin AND NOT harbour"],
      ["a".repeat(64) + ":" + "*".repeat(8)],
    ];

    for (const tokens of hostile) {
      const hits = fts(fixture, tokens, visible);
      expect(Array.isArray(hits)).toBe(true);
      for (const hit of hits) {
        expect(visible.has(hit.evidenceId)).toBe(true);
        expect(Number.isFinite(hit.score)).toBe(true);
        expect(hit.score).toBeGreaterThan(0);
      }
    }

    // Sanitizing `foo:bar*` keeps the word pieces and still finds the row.
    expect(ids(fts(fixture, ["berlin:foo*"], visible))).toEqual(["ev-berlin"]);
    // The store is still intact after the DROP attempt.
    expect(fixture.store.getEvidenceContext("ev-berlin")?.contextText).toContain("Berlin");
  });

  test("dedupes repeated tokens and caps the token list", () => {
    const fixture = setup();
    writeContext(fixture, "ev-1", SCOPE_A, "Berlin harbour budget review.");
    const visible = new Set(["ev-1"]);

    const repeated = Array.from({ length: 40 }, () => "berlin");
    expect(ids(fts(fixture, repeated, visible))).toEqual(["ev-1"]);

    const wide = Array.from({ length: 40 }, (_, index) => `token${index}`);
    expect(() => fts(fixture, wide, visible)).not.toThrow();
  });

  test("returns [] when the enrichment schema was never created", () => {
    const db = openDatabase(":memory:");
    const request: SearchContextFtsOptions = {
      scopeId: SCOPE_A,
      queryTokens: ["berlin"],
      visibleEvidenceIds: new Set(["ev-1"]),
    };
    expect(searchEvidenceContextFts(db, request)).toEqual([]);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Dense leg
// ---------------------------------------------------------------------------

describe("searchEvidenceContextDense", () => {
  test("retrieves the parent evidence id via context-vector similarity", () => {
    const fixture = setup();
    writeContextVector(
      fixture,
      "ev-budget",
      SCOPE_A,
      "Quarterly budget review for the Berlin office relocation.",
    );
    writeContextVector(
      fixture,
      "ev-kitchen",
      SCOPE_A,
      "Sourdough starter feeding schedule and oven temperatures.",
    );
    const query = EMBEDDER.embedSync("Berlin office budget review");

    const nearby = cosineFloat32(
      query,
      EMBEDDER.embedSync("Quarterly budget review for the Berlin office relocation."),
    );
    const faraway = cosineFloat32(
      query,
      EMBEDDER.embedSync("Sourdough starter feeding schedule and oven temperatures."),
    );
    expect(nearby).toBeGreaterThan(0.4);
    expect(faraway).toBeLessThan(0.4);

    const hits = dense(fixture, query, new Set(["ev-budget", "ev-kitchen"]));

    expect(ids(hits)).toEqual(["ev-budget"]);
    const hit = hits[0];
    expect(hit?.source).toBe("dense");
    expect(hit?.score).toBeCloseTo(nearby, 6);
  });

  test("stamps embedder id and dim: foreign vectors are never compared", () => {
    const fixture = setup();
    const text = "Quarterly budget review for the Berlin office relocation.";
    writeContextVector(fixture, "ev-native", SCOPE_A, text);
    writeContextVector(fixture, "ev-foreign", SCOPE_A, text, { embedderId: OTHER_EMBEDDER });
    writeContextVector(fixture, "ev-wrong-dim", SCOPE_A, text, { dim: 128 });

    const query = EMBEDDER.embedSync("Berlin office budget review");
    const visible = new Set(["ev-native", "ev-foreign", "ev-wrong-dim"]);

    expect(ids(dense(fixture, query, visible))).toEqual(["ev-native"]);
    // Explicitly asking for the foreign embedder finds it, but nothing else.
    expect(ids(dense(fixture, query, visible, { embedderId: OTHER_EMBEDDER }))).toEqual([
      "ev-foreign",
    ]);
  });

  test("applies the minCosine floor to the exact rescore", () => {
    const fixture = setup();
    writeContextVector(
      fixture,
      "ev-budget",
      SCOPE_A,
      "Quarterly budget review for the Berlin office relocation.",
    );
    writeContextVector(
      fixture,
      "ev-kitchen",
      SCOPE_A,
      "Sourdough starter feeding schedule and oven temperatures.",
    );
    const query = EMBEDDER.embedSync("Berlin office budget review");
    const visible = new Set(["ev-budget", "ev-kitchen"]);

    expect(ids(dense(fixture, query, visible, { minCosine: 0 }))).toContain("ev-budget");
    expect(ids(dense(fixture, query, visible, { minCosine: 0.999 }))).toEqual([]);
    expect(ids(dense(fixture, query, visible, { minCosine: 0.95 }))).toEqual([]);

    const strict = dense(fixture, query, visible, { minCosine: 0.4 });
    for (const hit of strict) {
      expect(hit.score).toBeGreaterThanOrEqual(0.4);
    }
    assertDescending(strict);
  });

  test("never returns invisible, retracted or cross-scope vectors", () => {
    const fixture = setup();
    const text = "Quarterly budget review for the Berlin office relocation.";
    writeContextVector(fixture, "ev-visible", SCOPE_A, text);
    writeContextVector(fixture, "ev-retracted", SCOPE_A, text);
    writeContextVector(fixture, "ev-cross-scope", SCOPE_B, text);

    const query = EMBEDDER.embedSync("Berlin office budget review");
    const visible = new Set(["ev-visible", "ev-cross-scope"]);

    expect(ids(dense(fixture, query, visible))).toEqual(["ev-visible"]);
    expect(ids(dense(fixture, query, visible, { scopeId: SCOPE_B }))).toEqual(["ev-cross-scope"]);

    // Retraction reaches this leg through the caller's visible set: the
    // retracted id is not in it, so it can never surface here.
    expect(dense(fixture, query, new Set(["ev-visible"]))).toEqual([
      expect.objectContaining({ evidenceId: "ev-visible", source: "dense" }),
    ]);
    expect(dense(fixture, query, new Set())).toEqual([]);
    // The visible set is authoritative: naming the retracted row makes it
    // eligible again, and visibility alone never widens the scope.
    expect(ids(dense(fixture, query, new Set(["ev-retracted"])))).toEqual(["ev-retracted"]);
  });

  test("orders by score desc then evidenceId asc and respects topK", () => {
    const fixture = setup();
    const text = "Quarterly budget review for the Berlin office relocation.";
    for (const id of ["ev-z", "ev-a", "ev-m"]) {
      writeContextVector(fixture, id, SCOPE_A, text);
    }
    const query = EMBEDDER.embedSync("Berlin office budget review");
    const visible = new Set(["ev-z", "ev-a", "ev-m"]);

    expect(ids(dense(fixture, query, visible))).toEqual(["ev-a", "ev-m", "ev-z"]);
    expect(ids(dense(fixture, query, visible, { topK: 2 }))).toEqual(["ev-a", "ev-m"]);
    expect(dense(fixture, query, visible, { topK: 0 })).toEqual([]);
  });

  test("handles empty query vectors, empty scopes and missing tables", () => {
    const fixture = setup();
    writeContextVector(fixture, "ev-1", SCOPE_A, "Berlin harbour budget review.");

    expect(dense(fixture, new Float32Array(0), new Set(["ev-1"]))).toEqual([]);
    expect(dense(fixture, EMBEDDER.embedSync("berlin"), new Set())).toEqual([]);
    expect(
      dense(fixture, EMBEDDER.embedSync("berlin"), new Set(["ev-1"]), { scopeId: "" }),
    ).toEqual([]);
    expect(
      dense(fixture, EMBEDDER.embedSync("berlin"), new Set(["ev-1"]), { embedderId: "" }),
    ).toEqual([]);

    const bare = openDatabase(":memory:");
    const request: SearchContextDenseOptions = {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER.id,
      queryVector: EMBEDDER.embedSync("berlin"),
      visibleEvidenceIds: new Set(["ev-1"]),
    };
    expect(searchEvidenceContextDense(bare, request)).toEqual([]);
    bare.close();
  });

  test("ignores context rows with a context header but no vector", () => {
    const fixture = setup();
    writeContext(fixture, "ev-no-vector", SCOPE_A, "Berlin harbour budget review.");
    writeContextVector(fixture, "ev-vector", SCOPE_A, "Berlin harbour budget review.");

    const query = EMBEDDER.embedSync("Berlin harbour budget review");
    expect(ids(dense(fixture, query, new Set(["ev-no-vector", "ev-vector"])))).toEqual([
      "ev-vector",
    ]);
  });
});
