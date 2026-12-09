/**
 * Wave 27 hard invariants (W27-0C).
 *
 * These are contract tests for the three guarantees the additive Wave 27
 * indices must never break:
 *
 *  1. `forget()` atomically scrubs every additive index it retracts, and the
 *     positive controls prove a *shared* claim survives with a trimmed
 *     provenance list (`evidence_context`, `triple_vectors`,
 *     `community_summaries`).
 *  2. Writing enrichment data never mutates the signed `evidence.content`,
 *     `contentHash` or `signature`, and the audit chain still verifies.
 *  3. No additive table, `clearAdditiveIndices()` or proposition propagation
 *     can cross a scope boundary — even when foreign belief/parent ids are
 *     handed to the API on purpose.
 *
 * Every absence assertion is paired with a positive control, so a test
 * that simply failed to write the fixture cannot pass by being empty.
 */

import { describe, expect, test } from "bun:test";

import { EnrichmentStore } from "../src/enrichment-store.ts";
import { propagatePropositionsToEvidence } from "../src/proposition-index.ts";
import {
  CortexEngine,
  DeterministicMultilingualEmbedder,
  float32ToBytes,
  generateKeypair,
  quantizeBinary,
  sha256Hex,
  uint32ToBytes,
  type DatabaseHandle,
  type PrincipalKeypair,
} from "../src/index.ts";

const MODEL = "anthropic/claude-wave27-invariants";
const EMBEDDER_ID = "cortex-ngram-hash-v2@256";
const DIM = 256;
const NOW = 1_000;

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  agent: PrincipalKeypair;
  store: EnrichmentStore;
}

function setup(): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair("human:wave27-invariants", "human");
  const agent = generateKeypair(
    "agent:wave27-invariants",
    "agent",
    "machine-27",
    "human:wave27-invariants",
  );
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  // A second store over the engine's own database mirrors how the worker
  // attaches; `ensureEnrichmentSchema()` is idempotent.
  const store = new EnrichmentStore(engine.db, { now: () => NOW });
  return { engine, human, agent, store };
}

const vectorEmbedder = new DeterministicMultilingualEmbedder(DIM);

/** Real deterministic vectors in the exact on-disk byte shape. */
function vectorBlobs(text: string): { binary: Uint8Array; float: Uint8Array } {
  const vector = vectorEmbedder.embedSync(text);
  return {
    binary: uint32ToBytes(quantizeBinary(vector)),
    float: float32ToBytes(vector),
  };
}

function count(db: DatabaseHandle, sql: string, ...params: (string | number)[]): number {
  const row = db.prepare(sql).get<{ n: number }>(...params);
  return Number(row?.n ?? 0);
}

function ftsMatches(db: DatabaseHandle, table: string, column: string, term: string): string[] {
  return db
    .prepare(`SELECT ${column} AS id FROM ${table} WHERE ${table} MATCH ? ORDER BY ${column} ASC`)
    .all<{ id: string }>(term)
    .map((row) => row.id);
}

function jsonArray(raw: string | null | undefined): string[] {
  if (typeof raw !== "string" || raw.length === 0) return [];
  return JSON.parse(raw) as string[];
}

function hasSynonymEdge(
  db: DatabaseHandle,
  scopeId: string,
  a: string,
  b: string,
): boolean {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM synonym_edges
       WHERE scope_id = ?
         AND ((entity_a = ? AND entity_b = ?) OR (entity_a = ? AND entity_b = ?))`,
    )
    .get<{ n: number }>(scopeId, a, b, b, a);
  return Number(row?.n ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// 1. forget() atomically scrubs every Wave 27 additive index
// ---------------------------------------------------------------------------

describe("Wave 27 invariant 1: forget() scrubs every additive index", () => {
  test("removes exclusive context, entity, triple and community rows", async () => {
    const { engine, human, store } = setup();
    const scope = engine.createScope({ name: "wave27-forget", kind: "team" }, human);
    const scopeId = scope.id;

    const ev1 = await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev1",
        content: "ZEPHYR-SECRET-99 appears in this exclusive document only.",
        cryptoShred: true,
      },
      human,
    );
    const ev2 = await engine.recordEvidence(
      {
        scopeId,
        evidenceId: "ev2",
        content: "AURORA-KEEP-42 survives every scrub.",
        cryptoShred: true,
      },
      human,
    );

    // ---- additive evidence context (table + FTS) ----
    const ev1Context =
      "Anthropic contextual header: ZEPHYR-SECRET-99 is exclusive to this chunk.";
    const ev2Context =
      "Anthropic contextual header: AURORA-KEEP-42 survives on the shared chunk.";
    store.upsertEvidenceContext({
      evidenceId: ev1.id,
      scopeId,
      contextText: ev1Context,
      modelId: MODEL,
      embedderId: EMBEDDER_ID,
      dim: DIM,
      ...vectorBlobs(ev1Context),
    });
    store.upsertEvidenceContext({
      evidenceId: ev2.id,
      scopeId,
      contextText: ev2Context,
      modelId: MODEL,
      embedderId: EMBEDDER_ID,
      dim: DIM,
      ...vectorBlobs(ev2Context),
    });

    // ---- enriched entities supported by ev1 only / both / ev2 only ----
    const entExclusive = store.upsertEnrichedEntity({
      scopeId,
      name: "Exclusive Entity",
      kind: "Concept",
      evidenceIds: [ev1.id],
      modelId: MODEL,
    });
    const entShared = store.upsertEnrichedEntity({
      scopeId,
      name: "Shared Entity",
      kind: "Concept",
      evidenceIds: [ev1.id, ev2.id],
      modelId: MODEL,
    });
    const entKeep = store.upsertEnrichedEntity({
      scopeId,
      name: "Kept Entity",
      kind: "Concept",
      evidenceIds: [ev2.id],
      modelId: MODEL,
    });
    for (const entity of [entExclusive, entShared, entKeep]) {
      const summary = `entity summary for ${entity.name}`;
      store.upsertEntityVector({
        entityId: entity.id,
        scopeId,
        embedderId: EMBEDDER_ID,
        dim: DIM,
        textSummary: summary,
        ...vectorBlobs(summary),
      });
    }
    store.upsertSynonymEdge({
      scopeId,
      entityA: entExclusive.id,
      entityB: entShared.id,
      cosine: 0.93,
      embedderId: EMBEDDER_ID,
    });
    store.upsertSynonymEdge({
      scopeId,
      entityA: entShared.id,
      entityB: entKeep.id,
      cosine: 0.88,
      embedderId: EMBEDDER_ID,
    });

    // ---- enriched relations + triple vectors ----
    const relExclusive = store.upsertEnrichedRelation({
      scopeId,
      fromEntityId: entExclusive.id,
      toEntityId: entShared.id,
      predicate: "supports",
      evidenceIds: [ev1.id],
    });
    const relShared = store.upsertEnrichedRelation({
      scopeId,
      fromEntityId: entShared.id,
      toEntityId: entKeep.id,
      predicate: "supports",
      evidenceIds: [ev1.id, ev2.id],
    });
    store.upsertTripleVector({
      relationId: relExclusive.id,
      scopeId,
      fromEntityId: relExclusive.fromEntityId,
      toEntityId: relExclusive.toEntityId,
      predicate: relExclusive.predicate,
      tripleText: "Exclusive Entity supports Shared Entity",
      sourceEvidenceIds: relExclusive.sourceEvidenceIds,
      embedderId: EMBEDDER_ID,
      dim: DIM,
      ...vectorBlobs("Exclusive Entity supports Shared Entity"),
    });
    store.upsertTripleVector({
      relationId: relShared.id,
      scopeId,
      fromEntityId: relShared.fromEntityId,
      toEntityId: relShared.toEntityId,
      predicate: relShared.predicate,
      tripleText: "Shared Entity supports Kept Entity",
      sourceEvidenceIds: relShared.sourceEvidenceIds,
      embedderId: EMBEDDER_ID,
      dim: DIM,
      ...vectorBlobs("Shared Entity supports Kept Entity"),
    });

    // ---- community summaries + vectors ----
    store.upsertCommunitySummary({
      scopeId,
      communityId: "commExclusive",
      title: "Exclusive Circle",
      summary: "ZEPHYR circle supported only by the exclusive document.",
      entityNames: [entExclusive.name],
      evidenceIds: [ev1.id],
      size: 2,
      cohesion: 0.9,
      modelId: MODEL,
    });
    store.upsertCommunitySummary({
      scopeId,
      communityId: "commShared",
      title: "Shared Circle",
      summary: "Shared circle supported by two documents; AURORA remains.",
      entityNames: [entShared.name, entKeep.name],
      evidenceIds: [ev1.id, ev2.id],
      size: 3,
      cohesion: 0.8,
      modelId: MODEL,
    });
    store.upsertCommunitySummaryVector({
      scopeId,
      communityId: "commExclusive",
      embedderId: EMBEDDER_ID,
      dim: DIM,
      ...vectorBlobs("exclusive community summary"),
    });
    store.upsertCommunitySummaryVector({
      scopeId,
      communityId: "commShared",
      embedderId: EMBEDDER_ID,
      dim: DIM,
      ...vectorBlobs("shared community summary"),
    });

    // ---- positive controls BEFORE forget: the fixture is really there ----
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM evidence_context WHERE evidence_id = ?", ev1.id),
    ).toBe(1);
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM entity_vectors WHERE entity_id = ?", entShared.id),
    ).toBe(1);
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM triple_vectors WHERE relation_id = ?", relShared.id),
    ).toBe(1);
    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM community_summaries WHERE community_id = ?",
        "commShared",
      ),
    ).toBe(1);
    expect(
      ftsMatches(engine.db, "evidence_context_fts", "evidence_id", "zephyr"),
    ).toEqual([ev1.id]);

    // ---- act ----
    const result = engine.forget(
      { scopeId, evidenceId: ev1.id, reason: "rtbf_test", cryptoShred: true },
      human,
    );
    expect(result.retractedEvidenceIds).toEqual([ev1.id]);
    expect(result.cryptoShredded).toBe(true);
    expect(engine.verifyAuditChain().ok).toBe(true);

    // ---- no surviving rows for ev1 / entExclusive / relExclusive / commExclusive ----
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM evidence_context WHERE evidence_id = ?", ev1.id),
    ).toBe(0);
    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM evidence_context WHERE context_text LIKE '%ZEPHYR-SECRET-99%'",
      ),
    ).toBe(0);
    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM evidence_context_fts WHERE evidence_id = ?",
        ev1.id,
      ),
    ).toBe(0);
    expect(ftsMatches(engine.db, "evidence_context_fts", "evidence_id", "zephyr")).toEqual([]);
    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM evidence_context_fts WHERE content LIKE '%ZEPHYR%'",
      ),
    ).toBe(0);

    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM entity_vectors WHERE entity_id = ?",
        entExclusive.id,
      ),
    ).toBe(0);
    expect(hasSynonymEdge(engine.db, scopeId, entExclusive.id, entShared.id)).toBe(false);

    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM triple_vectors WHERE relation_id = ?",
        relExclusive.id,
      ),
    ).toBe(0);
    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM triple_vectors WHERE source_evidence_ids_json LIKE '%ev1%'",
      ),
    ).toBe(0);

    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM community_summaries WHERE community_id = ?",
        "commExclusive",
      ),
    ).toBe(0);
    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM community_summaries_fts WHERE community_id = ?",
        "commExclusive",
      ),
    ).toBe(0);
    expect(ftsMatches(engine.db, "community_summaries_fts", "community_id", "zephyr")).toEqual([]);
    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM community_summary_vectors WHERE community_id = ?",
        "commExclusive",
      ),
    ).toBe(0);
    // The orphaned LLM entity itself is gone, not merely its vectors.
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM entities WHERE id = ?", entExclusive.id),
    ).toBe(0);

    // ---- POSITIVE CONTROLS: the shared/kept claims survive intact ----
    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM evidence_context WHERE evidence_id = ? AND context_text LIKE '%AURORA-KEEP-42%'",
        ev2.id,
      ),
    ).toBe(1);
    expect(ftsMatches(engine.db, "evidence_context_fts", "evidence_id", "aurora")).toEqual([ev2.id]);
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM entity_vectors WHERE entity_id = ?", entShared.id),
    ).toBe(1);
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM entity_vectors WHERE entity_id = ?", entKeep.id),
    ).toBe(1);
    expect(hasSynonymEdge(engine.db, scopeId, entShared.id, entKeep.id)).toBe(true);

    const relSharedRow = engine.db
      .prepare("SELECT source_evidence_ids_json FROM triple_vectors WHERE relation_id = ?")
      .get<{ source_evidence_ids_json: string }>(relShared.id);
    expect(jsonArray(relSharedRow?.source_evidence_ids_json)).toEqual([ev2.id]);

    const commSharedRow = engine.db
      .prepare("SELECT evidence_ids_json FROM community_summaries WHERE community_id = ?")
      .get<{ evidence_ids_json: string }>("commShared");
    expect(jsonArray(commSharedRow?.evidence_ids_json)).toEqual([ev2.id]);
    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM community_summary_vectors WHERE community_id = ?",
        "commShared",
      ),
    ).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 2. Signed evidence.content immutability
// ---------------------------------------------------------------------------

describe("Wave 27 invariant 2: enrichment never mutates signed evidence", () => {
  test("content, contentHash and signature stay byte-identical after enrichment writes", async () => {
    const { engine, human, store } = setup();
    const scope = engine.createScope({ name: "wave27-immutable", kind: "team" }, human);
    const content = "Signed immutable payload: AURORA-KEEP-42 must never change.";

    const recorded = await engine.recordEvidence(
      { scopeId: scope.id, content, cryptoShred: false },
      human,
    );

    const initial = engine.getEvidence(recorded.id);
    expect(initial).toBeDefined();
    const before = initial!;
    expect(before.content).toBe(content);
    expect(before.contentHash).toBe(sha256Hex(content));
    expect(before.signature.length).toBeGreaterThan(0);
    expect(engine.verifyAuditChain().ok).toBe(true);

    // Anthropic-style contextual header + every Wave 27 vector family.
    const contextText = `Anthropic contextual header: ${content}`;
    store.upsertEvidenceContext({
      evidenceId: before.id,
      scopeId: scope.id,
      contextText,
      modelId: MODEL,
      embedderId: EMBEDDER_ID,
      dim: DIM,
      ...vectorBlobs(contextText),
    });
    store.upsertEntityVector({
      entityId: "ent-immutable",
      scopeId: scope.id,
      embedderId: EMBEDDER_ID,
      dim: DIM,
      textSummary: "immutable entity summary",
      ...vectorBlobs("immutable entity summary"),
    });
    store.upsertTripleVector({
      relationId: "rel-immutable",
      scopeId: scope.id,
      fromEntityId: "ent-immutable",
      toEntityId: "ent-immutable-target",
      predicate: "SUPPORTS",
      tripleText: "immutable triple summary",
      sourceEvidenceIds: [before.id],
      embedderId: EMBEDDER_ID,
      dim: DIM,
      ...vectorBlobs("immutable triple summary"),
    });
    store.upsertCommunitySummaryVector({
      scopeId: scope.id,
      communityId: "comm-immutable",
      embedderId: EMBEDDER_ID,
      dim: DIM,
      ...vectorBlobs("immutable community summary"),
    });

    const after = engine.getEvidence(before.id);
    expect(after).toBeDefined();
    const survivor = after!;
    expect(survivor.content).toBe(before.content);
    expect(survivor.contentHash).toBe(before.contentHash);
    expect(survivor.signature).toBe(before.signature);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Strict scope isolation across scopes A and B
// ---------------------------------------------------------------------------

interface SeedAdditiveOptions {
  scopeId: string;
  evidenceId: string;
  entityId: string;
  relationId: string;
  communityId: string;
  pairA: string;
  pairB: string;
  token: string;
}

/** One row in every Wave 27 additive table, all scoped to `scopeId`. */
function seedAdditive(store: EnrichmentStore, options: SeedAdditiveOptions): void {
  const contextText = `context for ${options.token}`;
  store.upsertEvidenceContext({
    evidenceId: options.evidenceId,
    scopeId: options.scopeId,
    contextText,
    modelId: MODEL,
    embedderId: EMBEDDER_ID,
    dim: DIM,
    ...vectorBlobs(contextText),
  });
  store.upsertEntityVector({
    entityId: options.entityId,
    scopeId: options.scopeId,
    embedderId: EMBEDDER_ID,
    dim: DIM,
    textSummary: `entity for ${options.token}`,
    ...vectorBlobs(`entity for ${options.token}`),
  });
  store.upsertTripleVector({
    relationId: options.relationId,
    scopeId: options.scopeId,
    fromEntityId: options.pairA,
    toEntityId: options.pairB,
    predicate: "SUPPORTS",
    tripleText: `triple for ${options.token}`,
    sourceEvidenceIds: [options.evidenceId],
    embedderId: EMBEDDER_ID,
    dim: DIM,
    ...vectorBlobs(`triple for ${options.token}`),
  });
  store.upsertSynonymEdge({
    scopeId: options.scopeId,
    entityA: options.pairA,
    entityB: options.pairB,
    cosine: 0.75,
    embedderId: EMBEDDER_ID,
  });
  store.upsertCommunitySummary({
    scopeId: options.scopeId,
    communityId: options.communityId,
    title: `Community ${options.token}`,
    summary: `summary for ${options.token}`,
    entityNames: [options.pairA],
    evidenceIds: [options.evidenceId],
    size: 2,
    cohesion: 0.7,
    modelId: MODEL,
  });
  store.upsertCommunitySummaryVector({
    scopeId: options.scopeId,
    communityId: options.communityId,
    embedderId: EMBEDDER_ID,
    dim: DIM,
    ...vectorBlobs(`community for ${options.token}`),
  });
}

function seedScopeA(store: EnrichmentStore, scopeId: string): void {
  seedAdditive(store, {
    scopeId,
    evidenceId: "evA",
    entityId: "entA",
    relationId: "relA",
    communityId: "commA",
    pairA: "entA",
    pairB: "entA-other",
    token: "scope-a",
  });
}

function seedScopeB(store: EnrichmentStore, scopeId: string): void {
  seedAdditive(store, {
    scopeId,
    evidenceId: "evB",
    entityId: "entB",
    relationId: "relB",
    communityId: "commB",
    pairA: "entB",
    pairB: "entB-other",
    token: "scope-b",
  });
}

/** Every additive table count for one scope, in a stable shape. */
function additiveCounts(engine: CortexEngine, scopeId: string): Record<string, number> {
  return {
    evidenceContext: count(
      engine.db,
      "SELECT COUNT(*) AS n FROM evidence_context WHERE scope_id = ?",
      scopeId,
    ),
    evidenceContextFts: count(
      engine.db,
      "SELECT COUNT(*) AS n FROM evidence_context_fts WHERE scope_id = ?",
      scopeId,
    ),
    entityVectors: count(
      engine.db,
      "SELECT COUNT(*) AS n FROM entity_vectors WHERE scope_id = ?",
      scopeId,
    ),
    tripleVectors: count(
      engine.db,
      "SELECT COUNT(*) AS n FROM triple_vectors WHERE scope_id = ?",
      scopeId,
    ),
    synonymEdges: count(
      engine.db,
      "SELECT COUNT(*) AS n FROM synonym_edges WHERE scope_id = ?",
      scopeId,
    ),
    communitySummaries: count(
      engine.db,
      "SELECT COUNT(*) AS n FROM community_summaries WHERE scope_id = ?",
      scopeId,
    ),
    communitySummariesFts: count(
      engine.db,
      "SELECT COUNT(*) AS n FROM community_summaries_fts WHERE scope_id = ?",
      scopeId,
    ),
    communitySummaryVectors: count(
      engine.db,
      "SELECT COUNT(*) AS n FROM community_summary_vectors WHERE scope_id = ?",
      scopeId,
    ),
  };
}

describe("Wave 27 invariant 3: strict scope isolation", () => {
  test("forget() in scope A never deletes additive rows in scope B", async () => {
    const { engine, human, store } = setup();
    const scopeA = engine.createScope({ name: "wave27-isolation-a", kind: "team" }, human);
    const scopeB = engine.createScope({ name: "wave27-isolation-b", kind: "team" }, human);

    const evA = await engine.recordEvidence(
      { scopeId: scopeA.id, evidenceId: "evA", content: "scope A exclusive token" },
      human,
    );
    await engine.recordEvidence(
      { scopeId: scopeB.id, evidenceId: "evB", content: "scope B surviving token" },
      human,
    );

    seedScopeA(store, scopeA.id);
    seedScopeB(store, scopeB.id);

    const beforeB = additiveCounts(engine, scopeB.id);
    expect(beforeB).toEqual({
      evidenceContext: 1,
      evidenceContextFts: 1,
      entityVectors: 1,
      tripleVectors: 1,
      synonymEdges: 1,
      communitySummaries: 1,
      communitySummariesFts: 1,
      communitySummaryVectors: 1,
    });

    engine.forget(
      { scopeId: scopeA.id, evidenceId: evA.id, reason: "scope_isolation", cryptoShred: true },
      human,
    );

    // Positive control: the scrub actually ran inside scope A.
    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM evidence_context WHERE scope_id = ?",
        scopeA.id,
      ),
    ).toBe(0);
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM triple_vectors WHERE scope_id = ?", scopeA.id),
    ).toBe(0);
    expect(
      count(
        engine.db,
        "SELECT COUNT(*) AS n FROM community_summaries WHERE scope_id = ?",
        scopeA.id,
      ),
    ).toBe(0);

    // Scope B is byte-for-byte untouched.
    expect(additiveCounts(engine, scopeB.id)).toEqual(beforeB);
  });

  test("clearAdditiveIndices(scopeA) never touches scope B", () => {
    const { engine, human, store } = setup();
    const scopeA = engine.createScope({ name: "wave27-clear-a", kind: "team" }, human);
    const scopeB = engine.createScope({ name: "wave27-clear-b", kind: "team" }, human);

    seedScopeA(store, scopeA.id);
    seedScopeB(store, scopeB.id);
    const beforeB = additiveCounts(engine, scopeB.id);

    store.clearAdditiveIndices(scopeA.id);

    // Positive control: all rebuildable artifacts in scope A are gone.
    expect(additiveCounts(engine, scopeA.id)).toEqual({
      evidenceContext: 0,
      evidenceContextFts: 0,
      entityVectors: 0,
      tripleVectors: 0,
      synonymEdges: 0,
      // The curated row survives; only its derived FTS mirror/vector is cleared.
      communitySummaries: 1,
      communitySummariesFts: 0,
      communitySummaryVectors: 0,
    });

    // Scope B is untouched, including its FTS mirrors and vectors.
    expect(additiveCounts(engine, scopeB.id)).toEqual(beforeB);
  });

  test("propagatePropositionsToEvidence scoped to B never lifts scope A evidence", async () => {
    const { engine, human } = setup();
    const scopeA = engine.createScope({ name: "wave27-propagate-a", kind: "team" }, human);
    const scopeB = engine.createScope({ name: "wave27-propagate-b", kind: "team" }, human);

    await engine.recordEvidence(
      { scopeId: scopeA.id, evidenceId: "evA", content: "scope A evidence text" },
      human,
    );
    await engine.recordEvidence(
      { scopeId: scopeB.id, evidenceId: "evB", content: "scope B evidence text" },
      human,
    );

    const insertBelief = (id: string, scopeId: string, content: string): void => {
      engine.writeGateway.insertBelief({
        id,
        scopeId,
        kind: "fact",
        claimKey: `claim:${id}`,
        content,
        contentHash: `hash:${id}`,
        normalizedContent: content.toLowerCase(),
        normalizedClaim: content.toLowerCase(),
        integrity: "verified_internal",
        standing: "accepted",
        authorPrincipalId: human.principalId,
        ownerPrincipalId: human.principalId,
        recordedAt: NOW,
        payloadHash: `payload:${id}`,
        signature: "sig",
        seq: 1,
      });
    };
    insertBelief("bA", scopeA.id, "scope A proposition");
    insertBelief("bB", scopeB.id, "scope B proposition");

    engine.writeGateway.insertDerivation({
      childId: "bA",
      parentType: "evidence",
      parentId: "evA",
      edgeStrength: "strict",
      scopeId: scopeA.id,
      createdAt: NOW,
    });
    engine.writeGateway.insertDerivation({
      childId: "bB",
      parentType: "evidence",
      parentId: "evB",
      edgeStrength: "strict",
      scopeId: scopeB.id,
      createdAt: NOW,
    });

    const hit = (beliefId: string, score: number) =>
      ({ beliefId, score, leg: "dense" as const });

    // Positive control: scope B propagation lifts its own evidence.
    const positive = propagatePropositionsToEvidence(engine.db, {
      scopeId: scopeB.id,
      beliefHits: [hit("bB", 0.8)],
      visibleEvidenceIds: new Set(["evB"]),
      visibleBeliefIds: new Set(["bB"]),
    });
    expect(positive.map((lift) => lift.evidenceId)).toEqual(["evB"]);

    // Both scopes' ids are explicitly visible: the scope guard must still win.
    const mixed = propagatePropositionsToEvidence(engine.db, {
      scopeId: scopeB.id,
      beliefHits: [hit("bA", 0.99), hit("bB", 0.8)],
      visibleEvidenceIds: new Set(["evA", "evB"]),
      visibleBeliefIds: new Set(["bA", "bB"]),
    });
    expect(mixed.map((lift) => lift.evidenceId)).toEqual(["evB"]);

    // A foreign belief *and* its parent evidence id handed in on purpose: no lift.
    const foreignOnly = propagatePropositionsToEvidence(engine.db, {
      scopeId: scopeB.id,
      beliefHits: [hit("bA", 0.99)],
      visibleEvidenceIds: new Set(["evA"]),
      visibleBeliefIds: new Set(["bA"]),
    });
    expect(foreignOnly).toEqual([]);
  });
});
