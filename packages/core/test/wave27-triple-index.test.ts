/**
 * Wave 27D — HippoRAG-2 embedded triple / entity search and the dense
 * entity-synonymy edge builder.
 *
 * Pinned behaviours:
 *  - the semantically matching triple/entity wins the ranking,
 *  - the `(scope_id, embedder_id, dim)` stamp is a hard wall in both directions,
 *  - `triple_vectors` provenance is filtered against `visibleEvidenceIds`, and
 *    a hit whose support set is entirely retracted is dropped (no derived-index
 *    leakage of forgotten evidence),
 *  - synonym edges only link near-duplicate vectors (`cosine >= 0.82`), respect
 *    `maxNeighborsPerEntity`, are stored canonicalized (`entity_a < entity_b`),
 *    are fully rebuilt (stale edges never linger) and are readable back through
 *    `loadSynonymNeighbors` even across the 200-id chunk boundary.
 */

import { describe, expect, test } from "bun:test";

import {
  bytesToUint32,
  float32ToBytes,
  quantizeBinary,
  uint32ToBytes,
} from "../src/embedder.ts";
import { ensureEnrichmentSchema } from "../src/enrichment-store.ts";
import { openDatabase, type DatabaseHandle } from "../src/sqlite.ts";
import {
  type BuildSynonymEdgesResult,
  buildEntitySynonymEdges,
  loadSynonymNeighbors,
  searchEntityVectors,
  searchTripleVectors,
  type SynonymEdgeRecord,
} from "../src/triple-index.ts";

const SCOPE_A = "scope:wave27-triples-a";
const SCOPE_B = "scope:wave27-triples-b";
const EMBEDDER = "test:wave27-embedder@32";
const OTHER_EMBEDDER = "test:wave27-other@32";
const DIM = 32;
const NOW = 7_000;

interface Fixture {
  db: DatabaseHandle;
}

function setup(): Fixture {
  const db = openDatabase(":memory:");
  ensureEnrichmentSchema(db);
  return { db };
}

/** L2-normalized sparse vector so cosine values are stable and readable. */
function vector(specs: Array<[number, number]>): Float32Array {
  const vec = new Float32Array(DIM);
  for (const [index, value] of specs) {
    if (index < 0 || index >= DIM) throw new Error(`bad index ${index}`);
    vec[index] = value;
  }
  let sum = 0;
  for (let i = 0; i < vec.length; i += 1) sum += (vec[i] ?? 0) * (vec[i] ?? 0);
  if (sum === 0) return vec;
  const inv = 1 / Math.sqrt(sum);
  for (let i = 0; i < vec.length; i += 1) vec[i] = (vec[i] ?? 0) * inv;
  return vec;
}

interface InsertTripleInput {
  relationId: string;
  scopeId?: string;
  embedderId?: string;
  dim?: number;
  fromEntityId?: string;
  toEntityId?: string;
  predicate?: string;
  tripleText?: string;
  sourceEvidenceIds: string[];
  vec: Float32Array;
}

function insertTripleVector(fixture: Fixture, input: InsertTripleInput): void {
  const dim = input.dim ?? input.vec.length;
  // Re-wrap a foreign-width vector so the stamped dim and the blob agree.
  const vec =
    input.vec.length === dim
      ? input.vec
      : Float32Array.from({ length: dim }, (_, index) => input.vec[index] ?? 0);
  fixture.db
    .prepare(
      `INSERT INTO triple_vectors
       (relation_id, scope_id, from_entity_id, to_entity_id, predicate, triple_text,
        source_evidence_ids_json, embedder_id, dim, binary, float, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.relationId,
      input.scopeId ?? SCOPE_A,
      input.fromEntityId ?? "ent_from",
      input.toEntityId ?? "ent_to",
      input.predicate ?? "RELATES_TO",
      input.tripleText ?? `${input.fromEntityId ?? "ent_from"} ${input.predicate ?? "RELATES_TO"} ${input.toEntityId ?? "ent_to"}`,
      JSON.stringify(input.sourceEvidenceIds),
      input.embedderId ?? EMBEDDER,
      dim,
      uint32ToBytes(quantizeBinary(vec)),
      float32ToBytes(vec),
      NOW,
    );
}

interface InsertEntityInput {
  entityId: string;
  scopeId?: string;
  embedderId?: string;
  dim?: number;
  textSummary?: string;
  vec: Float32Array;
}

function insertEntityVector(fixture: Fixture, input: InsertEntityInput): void {
  const dim = input.dim ?? input.vec.length;
  const vec =
    input.vec.length === dim
      ? input.vec
      : Float32Array.from({ length: dim }, (_, index) => input.vec[index] ?? 0);
  fixture.db
    .prepare(
      `INSERT INTO entity_vectors
       (entity_id, scope_id, embedder_id, dim, text_summary, binary, float, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.entityId,
      input.scopeId ?? SCOPE_A,
      input.embedderId ?? EMBEDDER,
      dim,
      input.textSummary ?? input.entityId,
      uint32ToBytes(quantizeBinary(vec)),
      float32ToBytes(vec),
      NOW,
    );
}

function allSynonymRows(db: DatabaseHandle): Array<{
  entity_a: string;
  entity_b: string;
  cosine: number;
  embedder_id: string;
}> {
  return db
    .prepare("SELECT entity_a, entity_b, cosine, embedder_id FROM synonym_edges ORDER BY entity_a, entity_b")
    .all();
}

function decodeStoredBinary(bytes: Uint8Array): Uint32Array {
  return bytesToUint32(bytes);
}

// ---------------------------------------------------------------------------
// searchTripleVectors
// ---------------------------------------------------------------------------

describe("searchTripleVectors", () => {
  test("ranks the semantically matching triple highest", () => {
    const fixture = setup();
    const query = vector([
      [0, 1],
      [1, 0.1],
    ]);
    insertTripleVector(fixture, {
      relationId: "rel_match",
      tripleText: "Aurora Gateway settles payments in Frankfurt",
      predicate: "SETTLES_IN",
      sourceEvidenceIds: ["ev-1"],
      vec: vector([
        [0, 1],
        [1, 0.1],
      ]),
    });
    insertTripleVector(fixture, {
      relationId: "rel_weak",
      tripleText: "Aurora Gateway hires a new gardener",
      predicate: "HIRES",
      sourceEvidenceIds: ["ev-2"],
      vec: vector([
        [0, 1],
        [1, 1.5],
      ]),
    });
    insertTripleVector(fixture, {
      relationId: "rel_orthogonal",
      tripleText: "Unrelated quarterly budget report",
      predicate: "MENTIONS",
      sourceEvidenceIds: ["ev-3"],
      vec: vector([
        [5, 1],
        [6, 0.5],
      ]),
    });

    const hits = searchTripleVectors(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      queryVector: query,
    });

    expect(hits.map((hit) => hit.relationId)).toEqual(["rel_match", "rel_weak"]);
    expect(hits[0]!.score).toBeCloseTo(1, 6);
    expect(hits[1]!.score).toBeLessThan(hits[0]!.score);
    expect(hits[0]!.predicate).toBe("SETTLES_IN");
    expect(hits[0]!.fromEntityId).toBe("ent_from");
    expect(hits[0]!.toEntityId).toBe("ent_to");
    expect(hits[0]!.tripleText).toBe("Aurora Gateway settles payments in Frankfurt");
    expect(hits[0]!.sourceEvidenceIds).toEqual(["ev-1"]);
  });

  test("enforces embedderId and dim isolation", () => {
    const fixture = setup();
    const query = vector([[0, 1]]);
    insertTripleVector(fixture, {
      relationId: "rel_ours",
      sourceEvidenceIds: ["ev-ours"],
      vec: vector([[0, 1]]),
    });
    insertTripleVector(fixture, {
      relationId: "rel_other_embedder",
      embedderId: OTHER_EMBEDDER,
      sourceEvidenceIds: ["ev-other"],
      vec: vector([[0, 1]]),
    });
    insertTripleVector(fixture, {
      relationId: "rel_other_dim",
      dim: 64,
      sourceEvidenceIds: ["ev-dim"],
      vec: vector([[0, 1]]),
    });

    const hits = searchTripleVectors(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      queryVector: query,
    });
    expect(hits.map((hit) => hit.relationId)).toEqual(["rel_ours"]);

    const missingEmbedder = searchTripleVectors(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: "test:not-ingested",
      queryVector: query,
    });
    expect(missingEmbedder).toEqual([]);
  });

  test("enforces scopeId isolation", () => {
    const fixture = setup();
    const query = vector([[0, 1]]);
    insertTripleVector(fixture, {
      relationId: "rel_scope_a",
      scopeId: SCOPE_A,
      sourceEvidenceIds: ["ev-a"],
      vec: vector([[0, 1]]),
    });
    insertTripleVector(fixture, {
      relationId: "rel_scope_b",
      scopeId: SCOPE_B,
      sourceEvidenceIds: ["ev-b"],
      vec: vector([[0, 1]]),
    });

    expect(
      searchTripleVectors(fixture.db, {
        scopeId: SCOPE_A,
        embedderId: EMBEDDER,
        queryVector: query,
      }).map((hit) => hit.relationId),
    ).toEqual(["rel_scope_a"]);

    expect(
      searchTripleVectors(fixture.db, {
        scopeId: SCOPE_B,
        embedderId: EMBEDDER,
        queryVector: query,
      }).map((hit) => hit.relationId),
    ).toEqual(["rel_scope_b"]);
  });

  test("drops triples whose only support was retracted and trims mixed provenance", () => {
    const fixture = setup();
    const query = vector([[0, 1]]);
    insertTripleVector(fixture, {
      relationId: "rel_only_retracted",
      sourceEvidenceIds: ["ev-retracted"],
      vec: vector([[0, 1]]),
    });
    insertTripleVector(fixture, {
      relationId: "rel_mixed",
      sourceEvidenceIds: ["ev-visible", "ev-retracted"],
      vec: vector([
        [0, 1],
        [1, 0.05],
      ]),
    });
    insertTripleVector(fixture, {
      relationId: "rel_all_visible",
      sourceEvidenceIds: ["ev-visible", "ev-secondary"],
      vec: vector([[0, 1]]),
    });

    const visible = new Set(["ev-visible", "ev-secondary"]);
    const hits = searchTripleVectors(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      queryVector: query,
      visibleEvidenceIds: visible,
    });

    expect(hits.map((hit) => hit.relationId).sort()).toEqual(["rel_all_visible", "rel_mixed"]);
    const mixed = hits.find((hit) => hit.relationId === "rel_mixed")!;
    expect(mixed.sourceEvidenceIds).toEqual(["ev-visible"]);
    // The fully retracted claim never surfaces, even with a perfect cosine.
    expect(hits.some((hit) => hit.relationId === "rel_only_retracted")).toBe(false);

    // With no visibility filter the derived row is still readable for debug.
    const unfiltered = searchTripleVectors(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      queryVector: query,
    });
    expect(unfiltered.map((hit) => hit.relationId)).toContain("rel_only_retracted");
  });

  test("applies minCosine and topK, and sorts ties by relationId", () => {
    const fixture = setup();
    const query = vector([[0, 1]]);
    for (const [relationId, sim] of [
      ["rel_b", 1],
      ["rel_a", 1],
      ["rel_c", 0.9],
    ] as const) {
      insertTripleVector(fixture, {
        relationId,
        sourceEvidenceIds: ["ev-1"],
        vec: vector([
          [0, 1],
          [1, (1 - sim) * 2],
        ]),
      });
    }

    const hits = searchTripleVectors(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      queryVector: query,
      minCosine: 0.8,
    });
    expect(hits.map((hit) => hit.relationId)).toEqual(["rel_a", "rel_b", "rel_c"]);

    const limited = searchTripleVectors(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      queryVector: query,
      topK: 2,
    });
    expect(limited).toHaveLength(2);
    expect(limited.map((hit) => hit.relationId)).toEqual(["rel_a", "rel_b"]);

    const strict = searchTripleVectors(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      queryVector: query,
      minCosine: 0.99,
    });
    expect(strict.map((hit) => hit.relationId)).toEqual(["rel_a", "rel_b"]);
  });

  test("returns [] for an empty query vector and an unmigrated database", () => {
    const fixture = setup();
    insertTripleVector(fixture, {
      relationId: "rel_match",
      sourceEvidenceIds: ["ev-1"],
      vec: vector([[0, 1]]),
    });

    expect(
      searchTripleVectors(fixture.db, {
        scopeId: SCOPE_A,
        embedderId: EMBEDDER,
        queryVector: new Float32Array(0),
      }),
    ).toEqual([]);

    const bare = openDatabase(":memory:");
    expect(
      searchTripleVectors(bare, {
        scopeId: SCOPE_A,
        embedderId: EMBEDDER,
        queryVector: vector([[0, 1]]),
      }),
    ).toEqual([]);
    bare.close();
  });

  test("stamps the query width as the dim filter and tolerates zero topK", () => {
    const fixture = setup();
    insertTripleVector(fixture, {
      relationId: "rel_match",
      sourceEvidenceIds: ["ev-1"],
      vec: vector([[0, 1]]),
    });

    // A 64-wide query cannot match 32-wide rows even with the same sign shape.
    const wideQuery = new Float32Array(64);
    wideQuery[0] = 1;
    expect(
      searchTripleVectors(fixture.db, {
        scopeId: SCOPE_A,
        embedderId: EMBEDDER,
        queryVector: wideQuery,
      }),
    ).toEqual([]);

    expect(
      searchTripleVectors(fixture.db, {
        scopeId: SCOPE_A,
        embedderId: EMBEDDER,
        queryVector: vector([[0, 1]]),
        topK: 0,
      }),
    ).toEqual([]);
  });

  test("stored binary codes round-trip through the shortlist stage", () => {
    const fixture = setup();
    const vec = vector([[0, 1]]);
    insertTripleVector(fixture, {
      relationId: "rel_match",
      sourceEvidenceIds: ["ev-1"],
      vec,
    });
    const row = fixture.db
      .prepare("SELECT binary FROM triple_vectors WHERE relation_id = ?")
      .get<{ binary: Uint8Array }>("rel_match")!;
    const stored = decodeStoredBinary(row.binary);
    const expected = quantizeBinary(vec);
    expect(stored.length).toBe(expected.length);
    expect([...stored]).toEqual([...expected]);
  });
});

// ---------------------------------------------------------------------------
// searchEntityVectors
// ---------------------------------------------------------------------------

describe("searchEntityVectors", () => {
  test("returns the closest entity vector first", () => {
    const fixture = setup();
    const query = vector([[0, 1]]);
    insertEntityVector(fixture, {
      entityId: "ent_close",
      textSummary: "Aurora Gateway settlement service",
      vec: vector([[0, 1]]),
    });
    insertEntityVector(fixture, {
      entityId: "ent_mid",
      textSummary: "Aurora Gateway operator",
      vec: vector([
        [0, 1],
        [1, 0.4],
      ]),
    });
    insertEntityVector(fixture, {
      entityId: "ent_far",
      textSummary: "Quarterly budget report",
      vec: vector([[7, 1]]),
    });

    const hits = searchEntityVectors(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      queryVector: query,
    });
    expect(hits.map((hit) => hit.entityId)).toEqual(["ent_close", "ent_mid"]);
    expect(hits[0]!.score).toBeCloseTo(1, 6);
    expect(hits[0]!.textSummary).toBe("Aurora Gateway settlement service");
    expect(hits[1]!.score).toBeLessThan(hits[0]!.score);
  });

  test("respects minCosine and topK", () => {
    const fixture = setup();
    const query = vector([[0, 1]]);
    for (const [entityId, offset] of [
      ["ent_a", 0.05],
      ["ent_b", 0.1],
      ["ent_c", 0.2],
      ["ent_d", 3],
    ] as const) {
      insertEntityVector(fixture, {
        entityId,
        vec: vector([
          [0, 1],
          [1, offset],
        ]),
      });
    }

    const all = searchEntityVectors(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      queryVector: query,
    });
    expect(all.map((hit) => hit.entityId)).toEqual(["ent_a", "ent_b", "ent_c"]);

    const limited = searchEntityVectors(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      queryVector: query,
      topK: 2,
    });
    expect(limited.map((hit) => hit.entityId)).toEqual(["ent_a", "ent_b"]);

    // 0.99 excludes ent_c (~0.98) but keeps ent_a/ent_b (~0.995+).
    const strict = searchEntityVectors(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      queryVector: query,
      minCosine: 0.99,
    });
    expect(strict.map((hit) => hit.entityId)).toEqual(["ent_a", "ent_b"]);

    const impossible = searchEntityVectors(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      queryVector: query,
      minCosine: 1.5,
    });
    expect(impossible).toEqual([]);
  });

  test("enforces scope, embedder and dim stamps", () => {
    const fixture = setup();
    const query = vector([[0, 1]]);
    insertEntityVector(fixture, { entityId: "ent_ours", vec: vector([[0, 1]]) });
    insertEntityVector(fixture, {
      entityId: "ent_scope_b",
      scopeId: SCOPE_B,
      vec: vector([[0, 1]]),
    });
    insertEntityVector(fixture, {
      entityId: "ent_other_embedder",
      embedderId: OTHER_EMBEDDER,
      vec: vector([[0, 1]]),
    });
    insertEntityVector(fixture, {
      entityId: "ent_other_dim",
      dim: 64,
      vec: vector([[0, 1]]),
    });

    expect(
      searchEntityVectors(fixture.db, {
        scopeId: SCOPE_A,
        embedderId: EMBEDDER,
        queryVector: query,
      }).map((hit) => hit.entityId),
    ).toEqual(["ent_ours"]);

    expect(
      searchEntityVectors(fixture.db, {
        scopeId: SCOPE_A,
        embedderId: EMBEDDER,
        queryVector: new Float32Array(0),
      }),
    ).toEqual([]);

    const bare = openDatabase(":memory:");
    expect(
      searchEntityVectors(bare, {
        scopeId: SCOPE_A,
        embedderId: EMBEDDER,
        queryVector: query,
      }),
    ).toEqual([]);
    bare.close();
  });
});

// ---------------------------------------------------------------------------
// buildEntitySynonymEdges + loadSynonymNeighbors
// ---------------------------------------------------------------------------

describe("buildEntitySynonymEdges", () => {
  test("links near-duplicate vectors and skips unrelated ones", () => {
    const fixture = setup();
    insertEntityVector(fixture, {
      entityId: "ent_aurora_gateway",
      textSummary: "Aurora Gateway settlement service",
      vec: vector([
        [0, 1],
        [1, 0.05],
      ]),
    });
    insertEntityVector(fixture, {
      entityId: "ent_aurora_pay",
      textSummary: "Aurora payment gateway",
      vec: vector([
        [0, 1],
        [1, 0.1],
      ]),
    });
    // Orthogonal: similar sign area but cosine 0 -> filtered by minCosine.
    insertEntityVector(fixture, {
      entityId: "ent_budget",
      textSummary: "Quarterly budget report",
      vec: vector([[1, 1]]),
    });
    // Below the 0.82 floor (~0.707 cosine).
    insertEntityVector(fixture, {
      entityId: "ent_gateway_docs",
      textSummary: "Gateway operator handbook",
      vec: vector([
        [0, 1],
        [1, 1],
      ]),
    });

    const result: BuildSynonymEdgesResult = buildEntitySynonymEdges(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      dim: DIM,
      now: NOW,
    });
    expect(result.entitiesScanned).toBe(4);
    expect(result.edgesCreated).toBe(1);

    const rows = allSynonymRows(fixture.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.entity_a).toBe("ent_aurora_gateway");
    expect(rows[0]!.entity_b).toBe("ent_aurora_pay");
    expect(rows[0]!.cosine).toBeGreaterThanOrEqual(0.82);
    expect(rows[0]!.embedder_id).toBe(EMBEDDER);
  });

  test("canonicalizes every undirected edge as entity_a < entity_b", () => {
    const fixture = setup();
    for (const entityId of ["ent_zzz", "ent_aaa", "ent_mmm"]) {
      insertEntityVector(fixture, { entityId, vec: vector([[0, 1]]) });
    }
    const result = buildEntitySynonymEdges(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      dim: DIM,
    });
    expect(result.edgesCreated).toBe(3);
    for (const row of allSynonymRows(fixture.db)) {
      expect(row.entity_a < row.entity_b).toBe(true);
    }
    expect(allSynonymRows(fixture.db).map((row) => `${row.entity_a}|${row.entity_b}`)).toEqual([
      "ent_aaa|ent_mmm",
      "ent_aaa|ent_zzz",
      "ent_mmm|ent_zzz",
    ]);
  });

  test("enforces maxNeighborsPerEntity", () => {
    const fixture = setup();
    for (const entityId of ["ent_1", "ent_2", "ent_3"]) {
      insertEntityVector(fixture, { entityId, vec: vector([[0, 1]]) });
    }

    const oneEach = buildEntitySynonymEdges(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      dim: DIM,
      maxNeighborsPerEntity: 1,
    });
    // Each entity keeps one neighbour: 3 picks collapse to 2 undirected edges.
    expect(oneEach.edgesCreated).toBe(2);
    expect(allSynonymRows(fixture.db).map((row) => `${row.entity_a}|${row.entity_b}`)).toEqual([
      "ent_1|ent_2",
      "ent_1|ent_3",
    ]);

    const all = buildEntitySynonymEdges(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      dim: DIM,
      maxNeighborsPerEntity: 4,
    });
    expect(all.edgesCreated).toBe(3);
    expect(allSynonymRows(fixture.db)).toHaveLength(3);
  });

  test("rebuilds from scratch so stale edges never linger", () => {
    const fixture = setup();
    insertEntityVector(fixture, { entityId: "ent_1", vec: vector([[0, 1]]) });
    insertEntityVector(fixture, { entityId: "ent_2", vec: vector([[0, 1]]) });

    expect(
      buildEntitySynonymEdges(fixture.db, {
        scopeId: SCOPE_A,
        embedderId: EMBEDDER,
        dim: DIM,
      }).edgesCreated,
    ).toBe(1);
    expect(allSynonymRows(fixture.db)).toHaveLength(1);

    // Rebuild with an impossible floor: the old edge must disappear.
    const rebuilt = buildEntitySynonymEdges(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      dim: DIM,
      minCosine: 1.5,
    });
    expect(rebuilt.edgesCreated).toBe(0);
    expect(allSynonymRows(fixture.db)).toEqual([]);
  });

  test("keeps scopes and embedders separate and honours maxEntities", () => {
    const fixture = setup();
    insertEntityVector(fixture, { entityId: "ent_a_1", vec: vector([[0, 1]]) });
    insertEntityVector(fixture, { entityId: "ent_a_2", vec: vector([[0, 1]]) });
    insertEntityVector(fixture, {
      entityId: "ent_b_1",
      scopeId: SCOPE_B,
      vec: vector([[0, 1]]),
    });
    insertEntityVector(fixture, {
      entityId: "ent_b_2",
      scopeId: SCOPE_B,
      vec: vector([[0, 1]]),
    });
    insertEntityVector(fixture, {
      entityId: "ent_other_embedder_1",
      embedderId: OTHER_EMBEDDER,
      vec: vector([[0, 1]]),
    });
    insertEntityVector(fixture, {
      entityId: "ent_other_embedder_2",
      embedderId: OTHER_EMBEDDER,
      vec: vector([[0, 1]]),
    });

    buildEntitySynonymEdges(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      dim: DIM,
    });
    expect(allSynonymRows(fixture.db).map((row) => `${row.entity_a}|${row.entity_b}`)).toEqual([
      "ent_a_1|ent_a_2",
    ]);

    // A second stamp is stored side by side (no cross-stamp deletion).
    buildEntitySynonymEdges(fixture.db, {
      scopeId: SCOPE_B,
      embedderId: EMBEDDER,
      dim: DIM,
    });
    expect(allSynonymRows(fixture.db)).toHaveLength(2);

    // maxEntities caps the scanned prefix ordered by entity_id.
    const capped = buildEntitySynonymEdges(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: OTHER_EMBEDDER,
      dim: DIM,
      maxEntities: 1,
    });
    expect(capped.entitiesScanned).toBe(1);
    expect(capped.edgesCreated).toBe(0);
  });

  test("returns zeros for an unmigrated database and invalid options", () => {
    const bare = openDatabase(":memory:");
    expect(
      buildEntitySynonymEdges(bare, { scopeId: SCOPE_A, embedderId: EMBEDDER, dim: DIM }),
    ).toEqual({ edgesCreated: 0, entitiesScanned: 0 });
    bare.close();

    const fixture = setup();
    expect(
      buildEntitySynonymEdges(fixture.db, { scopeId: "", embedderId: EMBEDDER, dim: DIM }),
    ).toEqual({ edgesCreated: 0, entitiesScanned: 0 });
    expect(
      buildEntitySynonymEdges(fixture.db, { scopeId: SCOPE_A, embedderId: EMBEDDER, dim: 0 }),
    ).toEqual({ edgesCreated: 0, entitiesScanned: 0 });
    expect(
      buildEntitySynonymEdges(fixture.db, {
        scopeId: SCOPE_A,
        embedderId: EMBEDDER,
        dim: DIM,
        maxEntities: 0,
      }),
    ).toEqual({ edgesCreated: 0, entitiesScanned: 0 });
  });
});

describe("loadSynonymNeighbors", () => {
  test("retrieves connected pairs from either endpoint", () => {
    const fixture = setup();
    insertEntityVector(fixture, {
      entityId: "ent_aurora_gateway",
      vec: vector([
        [0, 1],
        [1, 0.05],
      ]),
    });
    insertEntityVector(fixture, {
      entityId: "ent_aurora_pay",
      vec: vector([
        [0, 1],
        [1, 0.1],
      ]),
    });
    insertEntityVector(fixture, { entityId: "ent_budget", vec: vector([[1, 1]]) });
    buildEntitySynonymEdges(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      dim: DIM,
    });

    const fromFirst = loadSynonymNeighbors(fixture.db, SCOPE_A, ["ent_aurora_gateway"]);
    expect(fromFirst).toHaveLength(1);
    expect(fromFirst[0]!.entityA).toBe("ent_aurora_gateway");
    expect(fromFirst[0]!.entityB).toBe("ent_aurora_pay");
    expect(fromFirst[0]!.cosine).toBeGreaterThanOrEqual(0.82);

    const fromSecond = loadSynonymNeighbors(fixture.db, SCOPE_A, ["ent_aurora_pay"]);
    expect(fromSecond).toEqual(fromFirst);

    // Asking for both endpoints returns the edge once, not twice.
    const both = loadSynonymNeighbors(fixture.db, SCOPE_A, [
      "ent_aurora_gateway",
      "ent_aurora_pay",
      "ent_aurora_gateway",
    ]);
    expect(both).toHaveLength(1);

    // The unrelated entity has no neighbour.
    expect(loadSynonymNeighbors(fixture.db, SCOPE_A, ["ent_budget"])).toEqual([]);
    // Cross-scope lookup finds nothing.
    expect(loadSynonymNeighbors(fixture.db, SCOPE_B, ["ent_aurora_gateway"])).toEqual([]);
    // Empty request and unmigrated DB.
    expect(loadSynonymNeighbors(fixture.db, SCOPE_A, [])).toEqual([]);
    const bare = openDatabase(":memory:");
    expect(loadSynonymNeighbors(bare, SCOPE_A, ["ent_aurora_gateway"])).toEqual([]);
    bare.close();
  });

  test("applies the minCosine floor", () => {
    const fixture = setup();
    insertEntityVector(fixture, {
      entityId: "ent_a",
      vec: vector([
        [0, 1],
        [1, 0.05],
      ]),
    });
    insertEntityVector(fixture, {
      entityId: "ent_b",
      vec: vector([
        [0, 1],
        [1, 0.1],
      ]),
    });
    buildEntitySynonymEdges(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      dim: DIM,
    });
    expect(loadSynonymNeighbors(fixture.db, SCOPE_A, ["ent_a"], 0.9)).toHaveLength(1);
    expect(loadSynonymNeighbors(fixture.db, SCOPE_A, ["ent_a"], 0.999)).toEqual([]);
  });

  test("chunks large id lists at 200 without duplicating edges", () => {
    const fixture = setup();
    const ids: string[] = [];
    for (let index = 0; index < 205; index += 1) {
      const entityId = `ent_${String(index).padStart(3, "0")}`;
      ids.push(entityId);
      insertEntityVector(fixture, { entityId, vec: vector([[0, 1]]) });
    }

    const built = buildEntitySynonymEdges(fixture.db, {
      scopeId: SCOPE_A,
      embedderId: EMBEDDER,
      dim: DIM,
      maxNeighborsPerEntity: 1,
    });
    // 205 entities each keep one neighbour; undirected dedupe yields 205 edges:
    // ent_000 pairs with ent_001..ent_204 (204) + one more from ent_001's pick.
    expect(built.entitiesScanned).toBe(205);
    expect(built.edgesCreated).toBeGreaterThan(0);

    const loaded = loadSynonymNeighbors(fixture.db, SCOPE_A, ids);
    expect(loaded.length).toBe(built.edgesCreated);
    const keys = new Set(loaded.map((edge: SynonymEdgeRecord) => `${edge.entityA}|${edge.entityB}`));
    expect(keys.size).toBe(loaded.length);
    expect(loaded.some((edge) => edge.entityA === "ent_000")).toBe(true);
  });
});
