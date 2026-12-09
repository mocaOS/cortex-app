/**
 * Wave 22C — enriched graph store.
 *
 * Pins the four behaviours the enrichment layer must never regress:
 * in-place type upgrades + alias resolution, alias consolidation without
 * self-loops, claim-set provenance conservation on forget, incremental chunk
 * tracking, and human-readable community summaries.
 *
 * Wave 27 adds the derived vector indices and the provenance-aware scrub of
 * those indices: every new table is exercised here, including the positive
 * controls that a *shared* claim keeps its additive rows.
 */

import { describe, expect, test } from "bun:test";

import { EnrichmentStore, ensureEnrichmentSchema } from "../src/enrichment-store.ts";
import { normalizeValueText } from "../src/crypto.ts";
import { WriteGateway } from "../src/gateway.ts";
import { openDatabase, type DatabaseHandle } from "../src/sqlite.ts";

const SCOPE_ID = "scope:wave22";
const MODEL = "anthropic/claude-test";
const NOW = 5_000;

interface Fixture {
  db: DatabaseHandle;
  gateway: WriteGateway;
  store: EnrichmentStore;
  scopeId: string;
}

function setup(): Fixture {
  const db = openDatabase(":memory:");
  const gateway = new WriteGateway({ db, now: () => 1_000 });
  gateway.initSchema();
  gateway.insertScope({
    id: SCOPE_ID,
    name: "wave22",
    kind: "private",
    minDistinctPrincipals: 1,
    minDistinctEvidenceRoots: 1,
    requireHumanApproval: false,
    createdAt: 1_000,
    createdBy: "human:wave22",
  });
  const store = new EnrichmentStore(db, { now: () => NOW });
  return { db, gateway, store, scopeId: SCOPE_ID };
}

function addEvidence(
  fixture: Fixture,
  input: {
    id: string;
    content: string;
    contentHash?: string;
    sourceUri?: string;
    seq: number;
    status?: "active" | "retracted";
  },
): void {
  fixture.gateway.insertEvidence(
    {
      id: input.id,
      scopeId: fixture.scopeId,
      content: input.content,
      contentHash: input.contentHash ?? `hash:${input.id}:${input.content.length}`,
      sourceUri: input.sourceUri ?? "doc-a.md",
      sourceClass: "test",
      recordedBy: "human:wave22",
      assertedBy: "human:wave22",
      retrievedAt: 1_000,
      recordedAt: 1_000,
      status: input.status ?? "active",
      integrity: "verified_internal",
      embedderId: "test:fts-only",
      dim: 0,
      cryptoShred: false,
      signature: "sig",
      seq: input.seq,
    },
    input.content,
  );
}

function addAutoEntity(fixture: Fixture, id: string, name: string): string {
  fixture.gateway.upsertEntity({
    id,
    scopeId: fixture.scopeId,
    name,
    normalizedName: normalizeValueText(name),
    kind: "auto",
    createdAt: 1_000,
    createdBy: "system:auto-kg",
  });
  return id;
}

function jsonArray(raw: string | null): string[] {
  return raw ? (JSON.parse(raw) as string[]) : [];
}

const SCOPE_OTHER = "scope:wave27-other";
const EMBEDDER = "embedder:wave27";
const DIM = 4;

interface VectorBlobs {
  binary: Uint8Array;
  float: Uint8Array;
}

function vectorBlobs(seed: number): VectorBlobs {
  const binary = new Uint8Array(4);
  binary.fill((seed % 251) + 1);
  const float = new Uint8Array(DIM * 4);
  const view = new DataView(float.buffer);
  for (let index = 0; index < DIM; index += 1) {
    view.setFloat32(index * 4, (seed + index) / 10, true);
  }
  return { binary, float };
}

function countRows(fixture: Fixture, sql: string, ...params: (string | number)[]): number {
  const row = fixture.db.prepare(sql).get<{ n: number }>(...params);
  return Number(row?.n ?? 0);
}

const FTS_ID_COLUMN = {
  evidence_context_fts: "evidence_id",
  community_summaries_fts: "community_id",
} as const;

function ftsMatches(
  fixture: Fixture,
  table: keyof typeof FTS_ID_COLUMN,
  term: string,
): string[] {
  const column = FTS_ID_COLUMN[table];
  return fixture.db
    .prepare(`SELECT ${column} AS id FROM ${table} WHERE ${table} MATCH ? ORDER BY ${column} ASC`)
    .all<{ id: string }>(term)
    .map((row) => row.id);
}

interface SharedClaim {
  museumId: string;
  founderId: string;
  relationId: string;
}

/** Two typed entities and one typed relation, all supported by ev_1 and ev_2. */
function seedSharedClaim(fixture: Fixture): SharedClaim {
  const museum = fixture.store.upsertEnrichedEntity({
    scopeId: fixture.scopeId,
    name: "Museum of Crypto Art",
    kind: "Organization",
    evidenceIds: ["ev_1", "ev_2"],
    modelId: MODEL,
  });
  const founder = fixture.store.upsertEnrichedEntity({
    scopeId: fixture.scopeId,
    name: "Collectors Collective",
    kind: "Organization",
    evidenceIds: ["ev_1", "ev_2"],
    modelId: MODEL,
  });
  const relation = fixture.store.upsertEnrichedRelation({
    scopeId: fixture.scopeId,
    fromEntityId: founder.id,
    toEntityId: museum.id,
    predicate: "founded",
    evidenceIds: ["ev_1", "ev_2"],
  });
  return { museumId: museum.id, founderId: founder.id, relationId: relation.id };
}

describe("upsertEnrichedEntity", () => {
  test("upgrades an auto entity in place and resolves aliases to it", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, { id: "ev_1", content: "Museum of Crypto Art in New York", seq: 1 });
      addEvidence(fixture, { id: "ev_2", content: "MOCA announced a new collection", seq: 2 });
      const autoId = addAutoEntity(fixture, "ent_auto_museum_w22", "Museum of Crypto Art");

      const upgraded = fixture.store.upsertEnrichedEntity({
        scopeId: fixture.scopeId,
        name: "Museum of Crypto Art",
        kind: "Organization",
        description: "Digital art museum in New York focused on blockchain art.",
        aliases: ["MOCA"],
        evidenceIds: ["ev_1"],
        modelId: MODEL,
      });

      expect(upgraded.id).toBe(autoId);
      expect(upgraded.upgraded).toBe(true);
      expect(upgraded.kind).toBe("Organization");
      expect(upgraded.createdBy).toBe(`llm:${MODEL}`);
      expect(upgraded.aliases).toContain("MOCA");
      expect(upgraded.sourceEvidenceIds).toEqual(["ev_1"]);

      const row = fixture.db
        .prepare("SELECT * FROM entities WHERE id = ?")
        .get<Record<string, unknown>>(autoId);
      expect(row?.kind).toBe("Organization");
      expect(String(row?.description)).toContain("blockchain art");

      const alias = fixture.db
        .prepare(
          "SELECT entity_id FROM entity_aliases WHERE scope_id = ? AND normalized_alias = ?",
        )
        .get<{ entity_id: string }>(fixture.scopeId, "moca");
      expect(alias?.entity_id).toBe(autoId);

      // A later mention of the alias merges straight into the canonical row.
      const merged = fixture.store.upsertEnrichedEntity({
        scopeId: fixture.scopeId,
        name: "MOCA",
        kind: "Organization",
        description: "Short note.",
        evidenceIds: ["ev_2"],
        modelId: MODEL,
      });
      expect(merged.id).toBe(autoId);
      expect(merged.created).toBe(false);

      const count = fixture.db
        .prepare(
          "SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND normalized_name = ?",
        )
        .get<{ n: number }>(fixture.scopeId, "moca");
      expect(Number(count?.n)).toBe(0);

      const canonical = fixture.db
        .prepare("SELECT * FROM entities WHERE id = ?")
        .get<Record<string, unknown>>(autoId);
      expect(jsonArray(String(canonical?.source_evidence_ids_json))).toEqual(["ev_1", "ev_2"]);
      expect(jsonArray(String(canonical?.aliases_json))).toContain("MOCA");
      // The richer description wins over the shorter follow-up.
      expect(String(canonical?.description)).toContain("Digital art museum");

      const mentions = fixture.db
        .prepare(
          "SELECT COUNT(*) AS n FROM entity_links WHERE entity_id = ? AND subject_type = 'evidence' AND relation = 'mentions'",
        )
        .get<{ n: number }>(autoId);
      expect(Number(mentions?.n)).toBe(2);
    } finally {
      fixture.db.close();
    }
  });
});

describe("consolidateAliases", () => {
  test("merges an aliased auto node and rewires its relations without self-loops", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, { id: "ev_1", content: "Museum and photography", seq: 1 });
      const canonical = fixture.store.upsertEnrichedEntity({
        scopeId: fixture.scopeId,
        name: "Museum of Crypto Art",
        kind: "Organization",
        description: "Digital art museum.",
        aliases: ["MOCA"],
        evidenceIds: ["ev_1"],
        modelId: MODEL,
      });
      const mocaId = addAutoEntity(fixture, "ent_auto_moca_w22", "Moca");
      const otherId = addAutoEntity(fixture, "ent_auto_photo_w22", "Photography");

      fixture.gateway.insertRelation({
        id: "rel_auto_moca_photo",
        scopeId: fixture.scopeId,
        fromEntityId: mocaId,
        toEntityId: otherId,
        predicate: "co_occurs",
        weight: 2,
        createdAt: 1_000,
      });
      fixture.gateway.insertRelation({
        id: "rel_auto_photo_moca",
        scopeId: fixture.scopeId,
        fromEntityId: otherId,
        toEntityId: mocaId,
        predicate: "co_occurs",
        weight: 1,
        createdAt: 1_000,
      });

      const result = fixture.store.consolidateAliases(fixture.scopeId);
      expect(result.mergedEntities).toBe(1);
      expect(result.rewiredRelations).toBe(2);

      const remaining = fixture.db
        .prepare(
          "SELECT id FROM entities WHERE scope_id = ? AND normalized_name = ?",
        )
        .get<{ id: string }>(fixture.scopeId, "moca");
      expect(remaining == null).toBe(true);
      const survivor = fixture.db
        .prepare("SELECT id FROM entities WHERE id = ?")
        .get<{ id: string }>(canonical.id);
      expect(survivor?.id).toBe(canonical.id);

      const relations = fixture.db
        .prepare(
          "SELECT from_entity_id, to_entity_id FROM relations WHERE scope_id = ? ORDER BY id",
        )
        .all<{ from_entity_id: string; to_entity_id: string }>(fixture.scopeId);
      expect(relations.length).toBe(2);
      for (const relation of relations) {
        expect(relation.from_entity_id).not.toBe(mocaId);
        expect(relation.to_entity_id).not.toBe(mocaId);
        expect(relation.from_entity_id).not.toBe(relation.to_entity_id);
      }
      const endpoints = new Set(
        relations.flatMap((relation) => [relation.from_entity_id, relation.to_entity_id]),
      );
      expect(endpoints.has(canonical.id)).toBe(true);
      expect(endpoints.has(otherId)).toBe(true);

      const alias = fixture.db
        .prepare(
          "SELECT entity_id FROM entity_aliases WHERE scope_id = ? AND normalized_alias = ?",
        )
        .get<{ entity_id: string }>(fixture.scopeId, "moca");
      expect(alias?.entity_id).toBe(canonical.id);
    } finally {
      fixture.db.close();
    }
  });
});

describe("scrubEvidenceProvenance", () => {
  test("conserves shared claims until their last supporting evidence is forgotten", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, { id: "ev_1", content: "Museum founded in 2018", seq: 1 });
      addEvidence(fixture, { id: "ev_2", content: "MOCA was founded by collectors", seq: 2 });

      const museum = fixture.store.upsertEnrichedEntity({
        scopeId: fixture.scopeId,
        name: "Museum of Crypto Art",
        kind: "Organization",
        evidenceIds: ["ev_1", "ev_2"],
        modelId: MODEL,
      });
      const founder = fixture.store.upsertEnrichedEntity({
        scopeId: fixture.scopeId,
        name: "Collectors Collective",
        kind: "Organization",
        evidenceIds: ["ev_1", "ev_2"],
        modelId: MODEL,
      });
      const relation = fixture.store.upsertEnrichedRelation({
        scopeId: fixture.scopeId,
        fromEntityId: founder.id,
        toEntityId: museum.id,
        predicate: "founded",
        description: "The collective founded the museum.",
        evidenceIds: ["ev_1", "ev_2"],
      });
      expect(relation.created).toBe(true);
      expect(relation.id.startsWith("rel_llm_")).toBe(true);

      const first = fixture.store.scrubEvidenceProvenance(fixture.scopeId, ["ev_1"]);
      expect(first.relationsRemoved).toBe(0);
      expect(first.entitiesRemoved).toBe(0);

      const relationRow = fixture.db
        .prepare("SELECT * FROM relations WHERE id = ?")
        .get<Record<string, unknown>>(relation.id);
      expect(relationRow).toBeDefined();
      expect(jsonArray(String(relationRow?.source_evidence_ids_json))).toEqual(["ev_2"]);

      const museumRow = fixture.db
        .prepare("SELECT * FROM entities WHERE id = ?")
        .get<Record<string, unknown>>(museum.id);
      expect(museumRow).toBeDefined();
      expect(jsonArray(String(museumRow?.source_evidence_ids_json))).toEqual(["ev_2"]);

      const second = fixture.store.scrubEvidenceProvenance(fixture.scopeId, ["ev_2"]);
      expect(second.relationsRemoved).toBe(1);
      expect(second.entitiesRemoved).toBe(2);
      expect(
        fixture.db.prepare("SELECT id FROM relations WHERE id = ?").get<{ id: string }>(relation.id) ==
          null,
      ).toBe(true);
      expect(
        fixture.db.prepare("SELECT id FROM entities WHERE id = ?").get<{ id: string }>(museum.id) ==
          null,
      ).toBe(true);
    } finally {
      fixture.db.close();
    }
  });
});

describe("listUnenrichedEvidenceIds", () => {
  test("skips hashed chunks and re-queues them when the content hash changes", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, {
        id: "ev_a",
        content: "alpha chunk one",
        contentHash: "hash-a1",
        sourceUri: "doc-a.md",
        seq: 1,
      });
      addEvidence(fixture, {
        id: "ev_b",
        content: "alpha chunk two",
        contentHash: "hash-b1",
        sourceUri: "doc-a.md",
        seq: 2,
      });
      addEvidence(fixture, {
        id: "ev_c",
        content: "beta chunk one",
        contentHash: "hash-c1",
        sourceUri: "doc-b.md",
        seq: 3,
      });

      const pending = fixture.store.listUnenrichedEvidenceIds(fixture.scopeId);
      expect(pending.map((entry) => entry.id)).toEqual(["ev_a", "ev_b", "ev_c"]);
      expect(pending[0]?.sourceUri).toBe("doc-a.md");
      expect(pending[0]?.contentHash).toBe("hash-a1");

      fixture.store.markEvidenceEnriched({
        evidenceId: "ev_a",
        scopeId: fixture.scopeId,
        contentHash: "hash-a1",
        modelId: MODEL,
        entitiesExtracted: 1,
        relationsExtracted: 0,
        beliefsExtracted: 0,
      });
      fixture.store.markEvidenceEnriched({
        evidenceId: "ev_b",
        scopeId: fixture.scopeId,
        contentHash: "hash-b1",
        modelId: MODEL,
        entitiesExtracted: 0,
        relationsExtracted: 1,
        beliefsExtracted: 0,
      });

      expect(
        fixture.store.listUnenrichedEvidenceIds(fixture.scopeId).map((entry) => entry.id),
      ).toEqual(["ev_c"]);

      // A changed document re-queues only the changed chunk.
      fixture.db
        .prepare("UPDATE evidence SET content_hash = ?, content = ? WHERE id = ?")
        .run("hash-a2", "alpha chunk one, revised", "ev_a");
      expect(
        fixture.store.listUnenrichedEvidenceIds(fixture.scopeId).map((entry) => entry.id),
      ).toEqual(["ev_a", "ev_c"]);

      // Another model sees every chunk again; the same model sees only the new hash.
      expect(
        fixture.store
          .listUnenrichedEvidenceIds(fixture.scopeId, { modelId: "other/model" })
          .map((entry) => entry.id),
      ).toEqual(["ev_a", "ev_b", "ev_c"]);
      expect(
        fixture.store
          .listUnenrichedEvidenceIds(fixture.scopeId, { modelId: MODEL, limit: 1 })
          .map((entry) => entry.id),
      ).toEqual(["ev_a"]);

      const progress = fixture.store.enrichmentProgress(fixture.scopeId);
      expect(progress.activeEvidence).toBe(3);
      expect(progress.enrichedEvidence).toBe(1);
      expect(progress.lastEnrichedAt).toBe(NOW);
    } finally {
      fixture.db.close();
    }
  });
});

describe("community summaries", () => {
  test("round-trips summaries and searches title, summary and entity names", () => {
    const fixture = setup();
    try {
      // Schema helper is idempotent on a live database.
      ensureEnrichmentSchema(fixture.db);

      const liquidity = fixture.store.upsertCommunitySummary({
        scopeId: fixture.scopeId,
        communityId: "community:treasury",
        title: "Liquidity risk in the treasury",
        summary: "Short-term obligations outpace available stablecoin reserves.",
        entityNames: ["Aurora", "Frankfurt"],
        evidenceIds: ["ev_1", "ev_2"],
        size: 7,
        cohesion: 0.42,
        beliefId: "bel_wave22_treasury",
        modelId: MODEL,
      });
      expect(liquidity.updatedAt).toBe(NOW);

      fixture.store.upsertCommunitySummary({
        scopeId: fixture.scopeId,
        communityId: "community:hiring",
        title: "Hiring pipeline",
        summary: "Two staff engineers are interviewing for the platform team.",
        entityNames: ["People Ops"],
        evidenceIds: ["ev_3"],
        size: 3,
        cohesion: 0.21,
        modelId: MODEL,
      });

      const listed = fixture.store.listCommunitySummaries(fixture.scopeId);
      expect(listed.length).toBe(2);
      expect(listed[0]?.communityId).toBe("community:treasury");
      expect(listed[0]?.title).toBe("Liquidity risk in the treasury");
      expect(listed[0]?.summary).toContain("stablecoin reserves");
      expect(listed[0]?.entityNames).toEqual(["Aurora", "Frankfurt"]);
      expect(listed[0]?.evidenceIds).toEqual(["ev_1", "ev_2"]);
      expect(listed[0]?.size).toBe(7);
      expect(listed[0]?.cohesion).toBe(0.42);
      expect(listed[0]?.beliefId).toBe("bel_wave22_treasury");
      expect(listed[0]?.modelId).toBe(MODEL);

      expect(
        fixture.store
          .searchCommunitySummaries(fixture.scopeId, "liquidity")
          .map((summary) => summary.communityId),
      ).toEqual(["community:treasury"]);
      expect(
        fixture.store
          .searchCommunitySummaries(fixture.scopeId, "frankfurt")
          .map((summary) => summary.communityId),
      ).toEqual(["community:treasury"]);
      expect(
        fixture.store
          .searchCommunitySummaries(fixture.scopeId, "platform team")
          .map((summary) => summary.communityId),
      ).toEqual(["community:hiring"]);
      expect(fixture.store.searchCommunitySummaries(fixture.scopeId, "no-such-term")).toEqual(
        [],
      );

      const updated = fixture.store.upsertCommunitySummary({
        scopeId: fixture.scopeId,
        communityId: "community:treasury",
        title: "Treasury liquidity risk",
        summary: "Reserves improved after the stablecoin top-up.",
        entityNames: ["Aurora"],
        evidenceIds: ["ev_1"],
        size: 6,
        cohesion: 0.5,
        modelId: MODEL,
        now: NOW + 100,
      });
      expect(updated.beliefId).toBeUndefined();
      const afterUpdate = fixture.store.listCommunitySummaries(fixture.scopeId);
      expect(afterUpdate[0]?.title).toBe("Treasury liquidity risk");
      expect(
        fixture.store
          .searchCommunitySummaries(fixture.scopeId, "treasury")
          .map((summary) => summary.communityId),
      ).toEqual(["community:treasury"]);

      const progress = fixture.store.enrichmentProgress(fixture.scopeId);
      expect(progress.communitySummaries).toBe(2);
    } finally {
      fixture.db.close();
    }
  });
});

describe("wave 27 schema", () => {
  test("creates every additive table and stays idempotent on a live database", () => {
    const fixture = setup();
    try {
      ensureEnrichmentSchema(fixture.db);
      ensureEnrichmentSchema(fixture.db);
      const names = new Set(
        fixture.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all<{ name: string }>()
          .map((row) => row.name),
      );
      for (const table of [
        "evidence_context",
        "evidence_context_fts",
        "entity_vectors",
        "triple_vectors",
        "synonym_edges",
        "community_summary_vectors",
        "community_summaries_fts",
        "community_summaries",
        "enrichment_state",
        "entity_aliases",
      ]) {
        expect(names.has(table)).toBe(true);
      }
    } finally {
      fixture.db.close();
    }
  });
});

describe("evidence_context", () => {
  test("round-trips the row and keeps the FTS mirror to exactly one row per evidence", () => {
    const fixture = setup();
    try {
      const blobs = vectorBlobs(3);
      const first = fixture.store.upsertEvidenceContext({
        evidenceId: "ev_ctx",
        scopeId: fixture.scopeId,
        contextText: "Museum of Crypto Art collection overview",
        modelId: MODEL,
        embedderId: EMBEDDER,
        dim: DIM,
        binary: blobs.binary,
        float: blobs.float,
        now: NOW + 5,
      });
      expect(first.evidenceId).toBe("ev_ctx");
      expect(first.scopeId).toBe(fixture.scopeId);
      expect(first.updatedAt).toBe(NOW + 5);

      const stored = fixture.store.getEvidenceContext("ev_ctx");
      expect(stored?.scopeId).toBe(fixture.scopeId);
      expect(stored?.contextText).toBe("Museum of Crypto Art collection overview");
      expect(stored?.modelId).toBe(MODEL);
      expect(stored?.embedderId).toBe(EMBEDDER);
      expect(stored?.dim).toBe(DIM);
      expect(Array.from(stored?.binary ?? new Uint8Array())).toEqual(Array.from(blobs.binary));
      expect((stored?.float ?? new Uint8Array()).length).toBe(DIM * 4);
      expect(stored?.updatedAt).toBe(NOW + 5);

      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM evidence_context_fts")).toBe(1);
      const mirrored = fixture.db
        .prepare("SELECT content FROM evidence_context_fts WHERE evidence_id = ?")
        .get<{ content: string }>("ev_ctx");
      expect(mirrored?.content).toBe("Museum of Crypto Art collection overview");
      expect(ftsMatches(fixture, "evidence_context_fts", "crypto")).toEqual(["ev_ctx"]);

      // A second write replaces the row *and* its lexical mirror; the stale
      // term must stop matching immediately.
      const second = fixture.store.upsertEvidenceContext({
        evidenceId: "ev_ctx",
        scopeId: fixture.scopeId,
        contextText: "Treasury liquidity reserves",
        modelId: MODEL,
        now: NOW + 10,
      });
      expect(second.contextText).toBe("Treasury liquidity reserves");
      expect(second.updatedAt).toBe(NOW + 10);
      expect(second.embedderId).toBeUndefined();
      expect(second.dim).toBeUndefined();
      expect(second.binary).toBeUndefined();
      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM evidence_context_fts")).toBe(1);
      expect(ftsMatches(fixture, "evidence_context_fts", "crypto")).toEqual([]);
      expect(ftsMatches(fixture, "evidence_context_fts", "treasury")).toEqual(["ev_ctx"]);
      expect(fixture.store.getEvidenceContext("ev_missing")).toBeUndefined();
    } finally {
      fixture.db.close();
    }
  });
});

describe("additive vector tables", () => {
  test("stores entity vectors with an auditable text summary", () => {
    const fixture = setup();
    try {
      const blobs = vectorBlobs(1);
      fixture.store.upsertEntityVector({
        entityId: "ent_v",
        scopeId: fixture.scopeId,
        embedderId: EMBEDDER,
        dim: DIM,
        textSummary: "Museum of Crypto Art",
        binary: blobs.binary,
        float: blobs.float,
        now: NOW + 1,
      });
      const row = fixture.db
        .prepare("SELECT * FROM entity_vectors WHERE entity_id = ?")
        .get<Record<string, unknown>>("ent_v");
      expect(Number(row?.dim)).toBe(DIM);
      expect(String(row?.embedder_id)).toBe(EMBEDDER);
      expect(String(row?.text_summary)).toBe("Museum of Crypto Art");
      expect(Array.from(row?.binary as Uint8Array)).toEqual(Array.from(blobs.binary));
      expect((row?.float as Uint8Array).length).toBe(DIM * 4);
      expect(Number(row?.updated_at)).toBe(NOW + 1);

      fixture.store.upsertEntityVector({
        entityId: "ent_v",
        scopeId: fixture.scopeId,
        embedderId: EMBEDDER,
        dim: DIM,
        textSummary: "Museum of Crypto Art (updated)",
        binary: vectorBlobs(2).binary,
        float: vectorBlobs(2).float,
        now: NOW + 2,
      });
      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM entity_vectors")).toBe(1);
      const updated = fixture.db
        .prepare("SELECT text_summary, updated_at FROM entity_vectors WHERE entity_id = ?")
        .get<{ text_summary: string; updated_at: number }>("ent_v");
      expect(updated?.text_summary).toBe("Museum of Crypto Art (updated)");
      expect(Number(updated?.updated_at)).toBe(NOW + 2);
    } finally {
      fixture.db.close();
    }
  });

  test("stores triple vectors with deduped provenance", () => {
    const fixture = setup();
    try {
      const blobs = vectorBlobs(4);
      fixture.store.upsertTripleVector({
        relationId: "rel_v",
        scopeId: fixture.scopeId,
        fromEntityId: "ent_a",
        toEntityId: "ent_b",
        predicate: "FOUNDED",
        tripleText: "Collectors Collective FOUNDED Museum of Crypto Art",
        sourceEvidenceIds: ["ev_1", "ev_1", "ev_2"],
        embedderId: EMBEDDER,
        dim: DIM,
        binary: blobs.binary,
        float: blobs.float,
        now: NOW + 3,
      });
      const row = fixture.db
        .prepare("SELECT * FROM triple_vectors WHERE relation_id = ?")
        .get<Record<string, unknown>>("rel_v");
      expect(String(row?.from_entity_id)).toBe("ent_a");
      expect(String(row?.to_entity_id)).toBe("ent_b");
      expect(String(row?.predicate)).toBe("FOUNDED");
      expect(String(row?.triple_text)).toContain("FOUNDED Museum");
      expect(jsonArray(String(row?.source_evidence_ids_json))).toEqual(["ev_1", "ev_2"]);
      expect(Number(row?.dim)).toBe(DIM);
      expect(Number(row?.updated_at)).toBe(NOW + 3);

      fixture.store.upsertTripleVector({
        relationId: "rel_v",
        scopeId: fixture.scopeId,
        fromEntityId: "ent_a",
        toEntityId: "ent_b",
        predicate: "FOUNDED",
        tripleText: "Collectors Collective FOUNDED Museum of Crypto Art",
        sourceEvidenceIds: ["ev_2"],
        embedderId: EMBEDDER,
        dim: DIM,
        binary: blobs.binary,
        float: blobs.float,
        now: NOW + 4,
      });
      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM triple_vectors")).toBe(1);
      const replaced = fixture.db
        .prepare("SELECT source_evidence_ids_json FROM triple_vectors WHERE relation_id = ?")
        .get<{ source_evidence_ids_json: string }>("rel_v");
      expect(jsonArray(replaced?.source_evidence_ids_json ?? null)).toEqual(["ev_2"]);
    } finally {
      fixture.db.close();
    }
  });

  test("canonicalizes synonym edges and skips self-edges", () => {
    const fixture = setup();
    try {
      fixture.store.upsertSynonymEdge({
        scopeId: fixture.scopeId,
        entityA: "ent_b",
        entityB: "ent_a",
        cosine: 0.91,
        embedderId: EMBEDDER,
        now: NOW + 6,
      });
      const row = fixture.db
        .prepare("SELECT * FROM synonym_edges WHERE scope_id = ?")
        .get<Record<string, unknown>>(fixture.scopeId);
      expect(String(row?.entity_a)).toBe("ent_a");
      expect(String(row?.entity_b)).toBe("ent_b");
      expect(Number(row?.cosine)).toBeCloseTo(0.91, 6);
      expect(Number(row?.updated_at)).toBe(NOW + 6);

      // The reversed pair lands on the same primary key and updates in place.
      fixture.store.upsertSynonymEdge({
        scopeId: fixture.scopeId,
        entityA: "ent_a",
        entityB: "ent_b",
        cosine: 0.95,
        embedderId: EMBEDDER,
        now: NOW + 7,
      });
      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM synonym_edges")).toBe(1);
      const bumped = fixture.db
        .prepare("SELECT cosine, updated_at FROM synonym_edges WHERE scope_id = ?")
        .get<{ cosine: number; updated_at: number }>(fixture.scopeId);
      expect(Number(bumped?.cosine)).toBeCloseTo(0.95, 6);
      expect(Number(bumped?.updated_at)).toBe(NOW + 7);

      fixture.store.upsertSynonymEdge({
        scopeId: fixture.scopeId,
        entityA: "ent_a",
        entityB: "ent_a",
        cosine: 1,
        embedderId: EMBEDDER,
      });
      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM synonym_edges")).toBe(1);
    } finally {
      fixture.db.close();
    }
  });

  test("stores one community summary vector per embedder", () => {
    const fixture = setup();
    try {
      const first = vectorBlobs(8);
      fixture.store.upsertCommunitySummaryVector({
        scopeId: fixture.scopeId,
        communityId: "community:treasury",
        embedderId: EMBEDDER,
        dim: DIM,
        binary: first.binary,
        float: first.float,
        now: NOW + 8,
      });
      fixture.store.upsertCommunitySummaryVector({
        scopeId: fixture.scopeId,
        communityId: "community:treasury",
        embedderId: "embedder:other",
        dim: DIM,
        binary: first.binary,
        float: first.float,
        now: NOW + 8,
      });
      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM community_summary_vectors")).toBe(2);
      const second = vectorBlobs(9);
      fixture.store.upsertCommunitySummaryVector({
        scopeId: fixture.scopeId,
        communityId: "community:treasury",
        embedderId: EMBEDDER,
        dim: DIM,
        binary: second.binary,
        float: second.float,
        now: NOW + 9,
      });
      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM community_summary_vectors")).toBe(2);
      const row = fixture.db
        .prepare(
          "SELECT binary, updated_at FROM community_summary_vectors WHERE scope_id = ? AND community_id = ? AND embedder_id = ?",
        )
        .get<{ binary: Uint8Array; updated_at: number }>(
          fixture.scopeId,
          "community:treasury",
          EMBEDDER,
        );
      expect(Array.from(row?.binary ?? new Uint8Array())).toEqual(Array.from(second.binary));
      expect(Number(row?.updated_at)).toBe(NOW + 9);
    } finally {
      fixture.db.close();
    }
  });
});

describe("community_summaries_fts", () => {
  test("indexes title, summary and entity names in one row per community", () => {
    const fixture = setup();
    try {
      fixture.store.upsertCommunitySummary({
        scopeId: fixture.scopeId,
        communityId: "community:treasury",
        title: "Liquidity risk",
        summary: "Short-term obligations outpace stablecoin reserves.",
        entityNames: ["Aurora", "Frankfurt"],
        evidenceIds: ["ev_1", "ev_2"],
        size: 5,
        cohesion: 0.4,
        modelId: MODEL,
      });
      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM community_summaries_fts")).toBe(1);
      const mirrored = fixture.db
        .prepare("SELECT content FROM community_summaries_fts WHERE community_id = ?")
        .get<{ content: string }>("community:treasury");
      expect(mirrored?.content).toBe(
        "Liquidity risk Short-term obligations outpace stablecoin reserves. Aurora Frankfurt",
      );
      expect(ftsMatches(fixture, "community_summaries_fts", "frankfurt")).toEqual([
        "community:treasury",
      ]);
      expect(ftsMatches(fixture, "community_summaries_fts", "stablecoin")).toEqual([
        "community:treasury",
      ]);

      fixture.store.upsertCommunitySummary({
        scopeId: fixture.scopeId,
        communityId: "community:treasury",
        title: "Hiring pipeline",
        summary: "Two staff engineers interviewing for the platform team.",
        entityNames: ["People Ops"],
        evidenceIds: ["ev_3"],
        size: 2,
        cohesion: 0.2,
        modelId: MODEL,
        now: NOW + 1,
      });
      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM community_summaries_fts")).toBe(1);
      expect(ftsMatches(fixture, "community_summaries_fts", "frankfurt")).toEqual([]);
      expect(ftsMatches(fixture, "community_summaries_fts", "stablecoin")).toEqual([]);
      expect(ftsMatches(fixture, "community_summaries_fts", "pipeline")).toEqual([
        "community:treasury",
      ]);
      expect(ftsMatches(fixture, "community_summaries_fts", "platform")).toEqual([
        "community:treasury",
      ]);
    } finally {
      fixture.db.close();
    }
  });
});

describe("clearAdditiveIndices", () => {
  test("clears every derived row for one scope and leaves the curated rows alone", () => {
    const fixture = setup();
    try {
      const blobs = vectorBlobs(5);
      for (const scopeId of [fixture.scopeId, SCOPE_OTHER]) {
        fixture.store.upsertEvidenceContext({
          evidenceId: `ev_ctx:${scopeId}`,
          scopeId,
          contextText: `context for ${scopeId}`,
          modelId: MODEL,
        });
        fixture.store.upsertEntityVector({
          entityId: `ent:${scopeId}`,
          scopeId,
          embedderId: EMBEDDER,
          dim: DIM,
          textSummary: "entity text",
          binary: blobs.binary,
          float: blobs.float,
        });
        fixture.store.upsertTripleVector({
          relationId: `rel:${scopeId}`,
          scopeId,
          fromEntityId: `ent_a:${scopeId}`,
          toEntityId: `ent_b:${scopeId}`,
          predicate: "FOUNDED",
          tripleText: "A FOUNDED B",
          sourceEvidenceIds: [`ev:${scopeId}`],
          embedderId: EMBEDDER,
          dim: DIM,
          binary: blobs.binary,
          float: blobs.float,
        });
        fixture.store.upsertSynonymEdge({
          scopeId,
          entityA: `ent_a:${scopeId}`,
          entityB: `ent_b:${scopeId}`,
          cosine: 0.8,
          embedderId: EMBEDDER,
        });
        fixture.store.upsertCommunitySummaryVector({
          scopeId,
          communityId: `community:${scopeId}`,
          embedderId: EMBEDDER,
          dim: DIM,
          binary: blobs.binary,
          float: blobs.float,
        });
        fixture.store.upsertCommunitySummary({
          scopeId,
          communityId: `community:${scopeId}`,
          title: "Liquidity risk",
          summary: "Reserves.",
          entityNames: ["Aurora"],
          evidenceIds: [`ev:${scopeId}`],
          size: 1,
          cohesion: 0.5,
          modelId: MODEL,
        });
      }
      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM community_summaries_fts")).toBe(2);

      fixture.store.clearAdditiveIndices(fixture.scopeId);

      for (const [table, column] of [
        ["evidence_context", "scope_id"],
        ["evidence_context_fts", "scope_id"],
        ["entity_vectors", "scope_id"],
        ["triple_vectors", "scope_id"],
        ["synonym_edges", "scope_id"],
        ["community_summary_vectors", "scope_id"],
        ["community_summaries_fts", "scope_id"],
      ] as const) {
        expect(
          countRows(fixture, `SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`, fixture.scopeId),
        ).toBe(0);
        expect(
          countRows(fixture, `SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`, SCOPE_OTHER),
        ).toBe(1);
      }

      // The human-readable summary is curated data, not a derived index.
      expect(fixture.store.listCommunitySummaries(fixture.scopeId).length).toBe(1);
      expect(fixture.store.listCommunitySummaries(SCOPE_OTHER).length).toBe(1);
    } finally {
      fixture.db.close();
    }
  });
});

describe("consolidateAliases — additive indices", () => {
  test("drops the merged-away entity's vectors and synonym edges, keeps the canonical ones", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, { id: "ev_1", content: "Museum and photography", seq: 1 });
      const canonical = fixture.store.upsertEnrichedEntity({
        scopeId: fixture.scopeId,
        name: "Museum of Crypto Art",
        kind: "Organization",
        aliases: ["MOCA"],
        evidenceIds: ["ev_1"],
        modelId: MODEL,
      });
      const mocaId = addAutoEntity(fixture, "ent_auto_moca_w27", "Moca");
      const blobs = vectorBlobs(12);
      for (const entityId of [canonical.id, mocaId]) {
        fixture.store.upsertEntityVector({
          entityId,
          scopeId: fixture.scopeId,
          embedderId: EMBEDDER,
          dim: DIM,
          textSummary: `text ${entityId}`,
          binary: blobs.binary,
          float: blobs.float,
        });
      }
      fixture.store.upsertSynonymEdge({
        scopeId: fixture.scopeId,
        entityA: canonical.id,
        entityB: mocaId,
        cosine: 0.97,
        embedderId: EMBEDDER,
      });
      fixture.store.upsertSynonymEdge({
        scopeId: fixture.scopeId,
        entityA: canonical.id,
        entityB: "ent_auto_witness_w27",
        cosine: 0.61,
        embedderId: EMBEDDER,
      });

      const result = fixture.store.consolidateAliases(fixture.scopeId);
      expect(result.mergedEntities).toBe(1);

      const remainingVectors = fixture.db
        .prepare("SELECT entity_id FROM entity_vectors WHERE scope_id = ? ORDER BY entity_id ASC")
        .all<{ entity_id: string }>(fixture.scopeId)
        .map((row) => row.entity_id);
      expect(remainingVectors).toEqual([canonical.id]);

      const remainingEdges = fixture.db
        .prepare(
          "SELECT entity_a, entity_b FROM synonym_edges WHERE scope_id = ? ORDER BY entity_a ASC, entity_b ASC",
        )
        .all<{ entity_a: string; entity_b: string }>(fixture.scopeId);
      expect(remainingEdges).toEqual([
        { entity_a: "ent_auto_witness_w27", entity_b: canonical.id },
      ]);
    } finally {
      fixture.db.close();
    }
  });
});

describe("scrubEvidenceProvenance — additive indices", () => {
  test("removes retracted context rows and keeps the surviving ones searchable", () => {
    const fixture = setup();
    try {
      const blobs = vectorBlobs(6);
      fixture.store.upsertEvidenceContext({
        evidenceId: "ev_1",
        scopeId: fixture.scopeId,
        contextText: "Museum founding history",
        modelId: MODEL,
        embedderId: EMBEDDER,
        dim: DIM,
        binary: blobs.binary,
        float: blobs.float,
      });
      fixture.store.upsertEvidenceContext({
        evidenceId: "ev_2",
        scopeId: fixture.scopeId,
        contextText: "Treasury reserves overview",
        modelId: MODEL,
      });

      const result = fixture.store.scrubEvidenceProvenance(fixture.scopeId, ["ev_1"]);
      expect(result.contextsRemoved).toBe(1);
      expect(fixture.store.getEvidenceContext("ev_1")).toBeUndefined();
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM evidence_context_fts WHERE evidence_id = ?",
          "ev_1",
        ),
      ).toBe(0);
      expect(ftsMatches(fixture, "evidence_context_fts", "founding")).toEqual([]);

      const survivor = fixture.store.getEvidenceContext("ev_2");
      expect(survivor?.contextText).toBe("Treasury reserves overview");
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM evidence_context_fts WHERE evidence_id = ?",
          "ev_2",
        ),
      ).toBe(1);
      expect(ftsMatches(fixture, "evidence_context_fts", "treasury")).toEqual(["ev_2"]);

      expect(fixture.store.scrubEvidenceProvenance(fixture.scopeId, []).contextsRemoved).toBe(0);
    } finally {
      fixture.db.close();
    }
  });

  test("trims triple-vector provenance while the claim survives, then cascades on the last evidence", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, { id: "ev_1", content: "Museum founded in 2018", seq: 1 });
      addEvidence(fixture, { id: "ev_2", content: "MOCA was founded by collectors", seq: 2 });
      const claim = seedSharedClaim(fixture);

      const museumBlobs = vectorBlobs(7);
      const founderBlobs = vectorBlobs(8);
      const tripleBlobs = vectorBlobs(9);
      fixture.store.upsertEntityVector({
        entityId: claim.museumId,
        scopeId: fixture.scopeId,
        embedderId: EMBEDDER,
        dim: DIM,
        textSummary: "Museum of Crypto Art",
        binary: museumBlobs.binary,
        float: museumBlobs.float,
      });
      fixture.store.upsertEntityVector({
        entityId: claim.founderId,
        scopeId: fixture.scopeId,
        embedderId: EMBEDDER,
        dim: DIM,
        textSummary: "Collectors Collective",
        binary: founderBlobs.binary,
        float: founderBlobs.float,
      });
      fixture.store.upsertTripleVector({
        relationId: claim.relationId,
        scopeId: fixture.scopeId,
        fromEntityId: claim.founderId,
        toEntityId: claim.museumId,
        predicate: "FOUNDED",
        tripleText: "Collectors Collective FOUNDED Museum of Crypto Art",
        sourceEvidenceIds: ["ev_1", "ev_2"],
        embedderId: EMBEDDER,
        dim: DIM,
        binary: tripleBlobs.binary,
        float: tripleBlobs.float,
      });
      fixture.store.upsertSynonymEdge({
        scopeId: fixture.scopeId,
        entityA: claim.museumId,
        entityB: claim.founderId,
        cosine: 0.93,
        embedderId: EMBEDDER,
      });

      const first = fixture.store.scrubEvidenceProvenance(fixture.scopeId, ["ev_1"]);
      expect(first.relationsRemoved).toBe(0);
      expect(first.entitiesRemoved).toBe(0);
      expect(first.tripleVectorsRemoved).toBe(0);
      expect(first.entityVectorsRemoved).toBe(0);
      expect(first.synonymEdgesRemoved).toBe(0);

      const tripleRow = fixture.db
        .prepare("SELECT * FROM triple_vectors WHERE relation_id = ?")
        .get<Record<string, unknown>>(claim.relationId);
      expect(tripleRow).toBeDefined();
      expect(jsonArray(String(tripleRow?.source_evidence_ids_json))).toEqual(["ev_2"]);
      // Positive controls: both entities survive, so their vectors and the
      // synonym edge between them survive untouched.
      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM entity_vectors WHERE scope_id = ?", fixture.scopeId)).toBe(2);
      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM synonym_edges WHERE scope_id = ?", fixture.scopeId)).toBe(1);

      const second = fixture.store.scrubEvidenceProvenance(fixture.scopeId, ["ev_2"]);
      expect(second.relationsRemoved).toBe(1);
      expect(second.tripleVectorsRemoved).toBe(1);
      expect(second.entitiesRemoved).toBe(2);
      expect(second.entityVectorsRemoved).toBe(2);
      expect(second.synonymEdgesRemoved).toBe(1);
      expect(
        fixture.db
          .prepare("SELECT relation_id FROM triple_vectors WHERE relation_id = ?")
          .get<{ relation_id: string }>(claim.relationId) ?? null,
      ).toBeNull();
      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM entity_vectors")).toBe(0);
      expect(countRows(fixture, "SELECT COUNT(*) AS n FROM synonym_edges")).toBe(0);
    } finally {
      fixture.db.close();
    }
  });

  test("trims or purges orphan triple vectors that no relation row owns any more", () => {
    const fixture = setup();
    try {
      const blobs = vectorBlobs(10);
      const orphanTriple = (relationId: string, sourceEvidenceIds: string[]): void => {
        fixture.store.upsertTripleVector({
          relationId,
          scopeId: fixture.scopeId,
          fromEntityId: "ent_x",
          toEntityId: "ent_y",
          predicate: "FOUNDED",
          tripleText: "X FOUNDED Y",
          sourceEvidenceIds,
          embedderId: EMBEDDER,
          dim: DIM,
          binary: blobs.binary,
          float: blobs.float,
        });
      };
      orphanTriple("rel_llm_orphan_keep", ["ev_1", "ev_2"]);
      orphanTriple("rel_llm_orphan_drop", ["ev_1"]);
      orphanTriple("rel_llm_orphan_untouched", ["ev_2"]);

      const result = fixture.store.scrubEvidenceProvenance(fixture.scopeId, ["ev_1"]);
      expect(result.tripleVectorsRemoved).toBe(1);

      const kept = fixture.db
        .prepare("SELECT source_evidence_ids_json FROM triple_vectors WHERE relation_id = ?")
        .get<{ source_evidence_ids_json: string }>("rel_llm_orphan_keep");
      expect(jsonArray(kept?.source_evidence_ids_json ?? null)).toEqual(["ev_2"]);
      expect(
        fixture.db
          .prepare("SELECT relation_id FROM triple_vectors WHERE relation_id = ?")
          .get<{ relation_id: string }>("rel_llm_orphan_drop") ?? null,
      ).toBeNull();
      // Positive control: an orphan with no retracted evidence is untouched.
      const untouched = fixture.db
        .prepare(
          "SELECT source_evidence_ids_json, updated_at FROM triple_vectors WHERE relation_id = ?",
        )
        .get<{ source_evidence_ids_json: string; updated_at: number }>(
          "rel_llm_orphan_untouched",
        );
      expect(jsonArray(untouched?.source_evidence_ids_json ?? null)).toEqual(["ev_2"]);
    } finally {
      fixture.db.close();
    }
  });

  test("drops communities whose evidence is fully retracted and trims the rest", () => {
    const fixture = setup();
    try {
      const blobs = vectorBlobs(11);
      fixture.store.upsertCommunitySummary({
        scopeId: fixture.scopeId,
        communityId: "community:keep",
        title: "Treasury liquidity",
        summary: "Reserves cover short-term obligations.",
        entityNames: ["Aurora"],
        evidenceIds: ["ev_1", "ev_2"],
        size: 4,
        cohesion: 0.4,
        modelId: MODEL,
      });
      fixture.store.upsertCommunitySummaryVector({
        scopeId: fixture.scopeId,
        communityId: "community:keep",
        embedderId: EMBEDDER,
        dim: DIM,
        binary: blobs.binary,
        float: blobs.float,
      });
      fixture.store.upsertCommunitySummary({
        scopeId: fixture.scopeId,
        communityId: "community:drop",
        title: "Hiring pipeline",
        summary: "Interviews for the platform team.",
        entityNames: ["People Ops"],
        evidenceIds: ["ev_1"],
        size: 2,
        cohesion: 0.2,
        modelId: MODEL,
      });
      fixture.store.upsertCommunitySummaryVector({
        scopeId: fixture.scopeId,
        communityId: "community:drop",
        embedderId: EMBEDDER,
        dim: DIM,
        binary: blobs.binary,
        float: blobs.float,
      });
      fixture.store.upsertCommunitySummary({
        scopeId: fixture.scopeId,
        communityId: "community:independent",
        title: "Market watch",
        summary: "Unrelated to the retracted evidence.",
        entityNames: ["Aurora"],
        evidenceIds: ["ev_3"],
        size: 1,
        cohesion: 0.3,
        modelId: MODEL,
      });

      const first = fixture.store.scrubEvidenceProvenance(fixture.scopeId, ["ev_1"]);
      expect(first.communitiesRemoved).toBe(1);
      expect(
        fixture.store.listCommunitySummaries(fixture.scopeId).map((summary) => summary.communityId),
      ).toEqual(["community:keep", "community:independent"]);
      const kept = fixture.store.listCommunitySummaries(fixture.scopeId)[0];
      expect(kept?.evidenceIds).toEqual(["ev_2"]);
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM community_summaries_fts WHERE community_id = ?",
          "community:drop",
        ),
      ).toBe(0);
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM community_summary_vectors WHERE community_id = ?",
          "community:drop",
        ),
      ).toBe(0);
      expect(ftsMatches(fixture, "community_summaries_fts", "interview")).toEqual([]);
      expect(ftsMatches(fixture, "community_summaries_fts", "treasury")).toEqual([
        "community:keep",
      ]);
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM community_summary_vectors WHERE community_id = ?",
          "community:keep",
        ),
      ).toBe(1);

      const second = fixture.store.scrubEvidenceProvenance(fixture.scopeId, ["ev_2"]);
      expect(second.communitiesRemoved).toBe(1);
      expect(
        fixture.store.listCommunitySummaries(fixture.scopeId).map((summary) => summary.communityId),
      ).toEqual(["community:independent"]);
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM community_summary_vectors WHERE community_id = ?",
          "community:keep",
        ),
      ).toBe(0);
      expect(ftsMatches(fixture, "community_summaries_fts", "treasury")).toEqual([]);
      expect(ftsMatches(fixture, "community_summaries_fts", "market")).toEqual([
        "community:independent",
      ]);
    } finally {
      fixture.db.close();
    }
  });
});
