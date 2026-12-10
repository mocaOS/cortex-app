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

import {
  EnrichmentStore,
  ensureEnrichmentSchema,
  type RecordTraversalTraceInput,
  type UpsertSubjectMentionInput,
} from "../src/enrichment-store.ts";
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

function addScope(fixture: Fixture, scopeId: string): void {
  fixture.gateway.insertScope({
    id: scopeId,
    name: scopeId,
    kind: "private",
    minDistinctPrincipals: 1,
    minDistinctEvidenceRoots: 1,
    requireHumanApproval: false,
    createdAt: 1_000,
    createdBy: "human:wave22",
  });
}

function addEvidenceIn(
  fixture: Fixture,
  scopeId: string,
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
      scopeId,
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

/** Default subject-mention extraction payload; override only what a test needs. */
function mentionInput(
  overrides: Partial<Omit<UpsertSubjectMentionInput, "scopeId" | "evidenceId">> = {},
): Omit<UpsertSubjectMentionInput, "scopeId" | "evidenceId"> {
  return {
    sentenceIndex: 0,
    startOffset: 0,
    endOffset: 6,
    entityId: "ent_a",
    surface: "Museum",
    normalizedSurface: "museum",
    mentionClass: "explicit",
    sentenceText: "The Museum opened.",
    ...overrides,
  };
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

// ---------------------------------------------------------------------------
// Wave 28 — additive proposition layer
// ---------------------------------------------------------------------------

const SCOPE_W28_B = "scope:wave28-other";

describe("wave 28 schema", () => {
  test("adds the five tables and two columns idempotently, even on a bare database", () => {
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
        "subject_mentions",
        "semantic_gain_edges",
        "evidence_links",
        "claim_facets",
        "traversal_traces",
      ]) {
        expect(names.has(table)).toBe(true);
      }

      const relationColumns = fixture.db
        .prepare("PRAGMA table_info(relations)")
        .all<{ name: string }>()
        .map((row) => row.name);
      expect(relationColumns).toContain("schema_version");
      expect(relationColumns).toContain("source_evidence_ids_json");

      const beliefColumns = fixture.db
        .prepare("PRAGMA table_info(beliefs)")
        .all<{ name: string }>()
        .map((row) => row.name);
      expect(beliefColumns).toContain("supersedes_belief_id");

      // The column guard must stay silent when the curated tables are absent.
      const bare = openDatabase(":memory:");
      try {
        ensureEnrichmentSchema(bare);
        ensureEnrichmentSchema(bare);
        expect(
          bare
            .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'subject_mentions'")
            .get<{ n: number }>()?.n,
        ).toBe(1);
      } finally {
        bare.close();
      }
    } finally {
      fixture.db.close();
    }
  });
});

describe("subject_mentions", () => {
  test("replaces the mention set per evidence with deterministic ids", () => {
    const fixture = setup();
    try {
      const extraction = [
        mentionInput({
          entityId: "ent_museum",
          surface: "Museum of Crypto Art",
          normalizedSurface: "museum of crypto art",
          mentionClass: "primary",
          startOffset: 4,
          endOffset: 30,
          sentenceText: "The Museum of Crypto Art opened in 2018.",
        }),
        mentionInput({
          entityId: "ent_moca",
          surface: "MOCA",
          normalizedSurface: "",
          mentionClass: "incidental",
          startOffset: 38,
          endOffset: 42,
          sentenceText: "The Museum of Crypto Art (MOCA) opened in 2018.",
        }),
      ];
      expect(fixture.store.upsertSubjectMentions(fixture.scopeId, "ev_1", extraction)).toBe(2);

      const stored = fixture.store.listSubjectMentionsByEvidence(fixture.scopeId, ["ev_1"]);
      expect(stored.length).toBe(2);
      expect(stored[0]?.id.startsWith("sm_")).toBe(true);
      expect(stored[0]?.scopeId).toBe(fixture.scopeId);
      expect(stored[0]?.evidenceId).toBe("ev_1");
      expect(stored[0]?.entityId).toBe("ent_museum");
      expect(stored[0]?.surface).toBe("Museum of Crypto Art");
      expect(stored[0]?.normalizedSurface).toBe("museum of crypto art");
      expect(stored[0]?.mentionClass).toBe("primary");
      expect(stored[0]?.startOffset).toBe(4);
      expect(stored[0]?.endOffset).toBe(30);
      expect(stored[0]?.sentenceText).toContain("opened in 2018");
      expect(stored[0]?.createdAt).toBe(NOW);
      // An empty normalized surface folds down to the alias-table normalization.
      expect(stored[1]?.normalizedSurface).toBe("moca");
      expect(stored[1]?.mentionClass).toBe("incidental");

      // Replaying the same extraction is a no-op: same ids, same row count.
      expect(fixture.store.upsertSubjectMentions(fixture.scopeId, "ev_1", extraction)).toBe(2);
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM subject_mentions WHERE scope_id = ?",
          fixture.scopeId,
        ),
      ).toBe(2);
      expect(
        fixture.store
          .listSubjectMentionsByEvidence(fixture.scopeId, ["ev_1"])
          .map((row) => row.id),
      ).toEqual(stored.map((row) => row.id));

      // A fresh extraction for the same evidence replaces the old set.
      expect(
        fixture.store.upsertSubjectMentions(fixture.scopeId, "ev_1", [
          mentionInput({ entityId: "ent_other", sentenceIndex: 2 }),
        ]),
      ).toBe(1);
      const replaced = fixture.store.listSubjectMentionsByEvidence(fixture.scopeId, ["ev_1"]);
      expect(replaced.length).toBe(1);
      expect(replaced[0]?.entityId).toBe("ent_other");
      expect(replaced[0]?.sentenceIndex).toBe(2);
    } finally {
      fixture.db.close();
    }
  });

  test("filters by entity and class and never crosses scope boundaries", () => {
    const fixture = setup();
    try {
      fixture.store.upsertSubjectMentions(fixture.scopeId, "ev_1", [
        mentionInput({ entityId: "ent_a", mentionClass: "primary", sentenceIndex: 0 }),
        mentionInput({
          entityId: "ent_a",
          mentionClass: "explicit",
          sentenceIndex: 1,
          startOffset: 10,
          endOffset: 16,
        }),
      ]);
      fixture.store.upsertSubjectMentions(fixture.scopeId, "ev_2", [
        mentionInput({ entityId: "ent_b", mentionClass: "primary" }),
      ]);
      fixture.store.upsertSubjectMentions(SCOPE_W28_B, "ev_1", [
        mentionInput({ entityId: "ent_a", mentionClass: "primary" }),
      ]);

      expect(fixture.store.listSubjectMentionsByEntity(fixture.scopeId, ["ent_a"]).length).toBe(2);
      expect(
        fixture.store.listSubjectMentionsByEntity(fixture.scopeId, ["ent_a"], ["primary"]).length,
      ).toBe(1);
      expect(
        fixture.store.listSubjectMentionsByEntity(fixture.scopeId, ["ent_a", "ent_b"]).length,
      ).toBe(3);
      expect(fixture.store.listSubjectMentionsByEntity(fixture.scopeId, []).length).toBe(0);
      expect(fixture.store.listSubjectMentionsByEntity(fixture.scopeId, ["ent_missing"]).length).toBe(
        0,
      );

      // Scope B writes the same evidence id under the same entity id.
      const otherScope = fixture.store.listSubjectMentionsByEntity(SCOPE_W28_B, ["ent_a"]);
      expect(otherScope.length).toBe(1);
      expect(otherScope[0]?.scopeId).toBe(SCOPE_W28_B);
      expect(fixture.store.listSubjectMentionsByEvidence(SCOPE_W28_B, ["ev_1"]).length).toBe(1);
      expect(fixture.store.listSubjectMentionsByEvidence(fixture.scopeId, ["ev_1"]).length).toBe(2);
      expect(fixture.store.listSubjectMentionsByEvidence(fixture.scopeId, ["ev_missing"]).length).toBe(
        0,
      );
    } finally {
      fixture.db.close();
    }
  });
});

describe("semantic_gain_edges", () => {
  test("canonicalizes the pair, updates in place and skips self-edges", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, { id: "ev_1", content: "alpha text", contentHash: "hash-1", seq: 1 });
      addEvidence(fixture, { id: "ev_2", content: "beta text", contentHash: "hash-2", seq: 2 });

      fixture.store.upsertSemanticGainEdge({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_2",
        dstEvidenceId: "ev_1",
        gain: 0.7,
        labelForward: "Novel",
        labelBackward: "Redundant",
        modelId: MODEL,
        srcContentHash: "hash-2",
        dstContentHash: "hash-1",
        now: NOW + 1,
      });

      expect(fixture.store.countSemanticGainEdges(fixture.scopeId)).toBe(1);
      const stored = fixture.store.listSemanticGainNeighbors(fixture.scopeId, ["ev_1"]);
      expect(stored.length).toBe(1);
      expect(stored[0]?.srcEvidenceId).toBe("ev_1");
      expect(stored[0]?.dstEvidenceId).toBe("ev_2");
      // Canonical order swaps the directional labels with the endpoints.
      expect(stored[0]?.labelForward).toBe("Redundant");
      expect(stored[0]?.labelBackward).toBe("Novel");
      expect(stored[0]?.gain).toBeCloseTo(0.7, 6);
      expect(stored[0]?.integrity).toBe("verified_internal");
      expect(stored[0]?.srcContentHash).toBe("hash-1");
      expect(stored[0]?.dstContentHash).toBe("hash-2");
      expect(stored[0]?.createdAt).toBe(NOW + 1);
      // The reversed direction is not a second out-edge.
      expect(fixture.store.listSemanticGainNeighbors(fixture.scopeId, ["ev_2"]).length).toBe(0);

      fixture.store.upsertSemanticGainEdge({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_1",
        dstEvidenceId: "ev_1",
        gain: 1,
        labelForward: "Novel",
        labelBackward: "Novel",
        modelId: MODEL,
        srcContentHash: "hash-1",
        dstContentHash: "hash-1",
      });
      expect(fixture.store.countSemanticGainEdges(fixture.scopeId)).toBe(1);

      // Re-scoring the forward direction collides on the canonical pair.
      fixture.store.upsertSemanticGainEdge({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_1",
        dstEvidenceId: "ev_2",
        gain: 0.9,
        labelForward: "Significant",
        labelBackward: "Minor",
        modelId: MODEL,
        srcContentHash: "hash-1",
        dstContentHash: "hash-2",
        now: NOW + 2,
      });
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM semantic_gain_edges WHERE scope_id = ?",
          fixture.scopeId,
        ),
      ).toBe(1);
      const rerated = fixture.store.listSemanticGainNeighbors(fixture.scopeId, ["ev_1"])[0];
      expect(rerated?.gain).toBeCloseTo(0.9, 6);
      expect(rerated?.labelForward).toBe("Significant");
      expect(rerated?.labelBackward).toBe("Minor");
      expect(rerated?.createdAt).toBe(NOW + 2);
    } finally {
      fixture.db.close();
    }
  });

  test("drops stale hashes and inactive endpoints unless validation is disabled", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, { id: "ev_1", content: "alpha text", contentHash: "hash-1", seq: 1 });
      addEvidence(fixture, { id: "ev_2", content: "beta text", contentHash: "hash-2", seq: 2 });
      fixture.store.upsertSemanticGainEdge({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_1",
        dstEvidenceId: "ev_2",
        gain: 0.6,
        labelForward: "Significant",
        labelBackward: "Minor",
        modelId: MODEL,
        srcContentHash: "hash-1",
        dstContentHash: "hash-2",
      });
      const neighbors = (options?: {
        validateHashes?: boolean;
        excludeUntrusted?: boolean;
      }): number =>
        fixture.store.listSemanticGainNeighbors(fixture.scopeId, ["ev_1"], options).length;

      expect(neighbors()).toBe(1);

      // A changed source hash invalidates the stored edge immediately.
      fixture.db.prepare("UPDATE evidence SET content_hash = ? WHERE id = ?").run(
        "hash-1-bumped",
        "ev_1",
      );
      expect(neighbors()).toBe(0);
      expect(neighbors({ validateHashes: false })).toBe(1);
      fixture.db.prepare("UPDATE evidence SET content_hash = ? WHERE id = ?").run("hash-1", "ev_1");
      expect(neighbors()).toBe(1);

      // A changed destination hash does the same.
      fixture.db.prepare("UPDATE evidence SET content_hash = ? WHERE id = ?").run(
        "hash-2-bumped",
        "ev_2",
      );
      expect(neighbors()).toBe(0);
      fixture.db.prepare("UPDATE evidence SET content_hash = ? WHERE id = ?").run("hash-2", "ev_2");
      expect(neighbors()).toBe(1);

      // A retracted endpoint drops the edge even with matching hashes.
      fixture.db.prepare("UPDATE evidence SET status = 'retracted' WHERE id = ?").run("ev_2");
      expect(neighbors()).toBe(0);
      expect(neighbors({ validateHashes: false })).toBe(1);
      fixture.db.prepare("UPDATE evidence SET status = 'active' WHERE id = ?").run("ev_2");
      expect(neighbors()).toBe(1);

      // The raw counter is unaffected by validation.
      expect(fixture.store.countSemanticGainEdges(fixture.scopeId)).toBe(1);
    } finally {
      fixture.db.close();
    }
  });

  test("stamps integrity, filters untrusted edges and isolates scopes", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, { id: "ev_1", content: "alpha text", contentHash: "hash-1", seq: 1 });
      addEvidence(fixture, { id: "ev_2", content: "beta text", contentHash: "hash-2", seq: 2 });
      addEvidence(fixture, { id: "ev_3", content: "gamma text", contentHash: "hash-3", seq: 3 });
      fixture.store.upsertSemanticGainEdge({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_1",
        dstEvidenceId: "ev_2",
        gain: 0.4,
        labelForward: "Minor",
        labelBackward: "Minor",
        modelId: MODEL,
        srcContentHash: "hash-1",
        dstContentHash: "hash-2",
      });
      fixture.store.upsertSemanticGainEdge({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_1",
        dstEvidenceId: "ev_3",
        gain: 0.8,
        labelForward: "Novel",
        labelBackward: "Redundant",
        modelId: MODEL,
        srcContentHash: "hash-1",
        dstContentHash: "hash-3",
        integrity: "untrusted_external",
      });

      const all = fixture.store.listSemanticGainNeighbors(fixture.scopeId, ["ev_1"]);
      expect(all.length).toBe(2);
      expect(all.find((edge) => edge.dstEvidenceId === "ev_2")?.integrity).toBe(
        "verified_internal",
      );
      expect(all.find((edge) => edge.dstEvidenceId === "ev_3")?.integrity).toBe(
        "untrusted_external",
      );
      const trusted = fixture.store.listSemanticGainNeighbors(fixture.scopeId, ["ev_1"], {
        excludeUntrusted: true,
      });
      expect(trusted.length).toBe(1);
      expect(trusted[0]?.dstEvidenceId).toBe("ev_2");

      addScope(fixture, SCOPE_W28_B);
      addEvidenceIn(fixture, SCOPE_W28_B, {
        id: "ev_b1",
        content: "other alpha",
        contentHash: "hash-b1",
        seq: 1,
      });
      addEvidenceIn(fixture, SCOPE_W28_B, {
        id: "ev_b2",
        content: "other beta",
        contentHash: "hash-b2",
        seq: 2,
      });
      fixture.store.upsertSemanticGainEdge({
        scopeId: SCOPE_W28_B,
        srcEvidenceId: "ev_b1",
        dstEvidenceId: "ev_b2",
        gain: 0.5,
        labelForward: "Significant",
        labelBackward: "Significant",
        modelId: MODEL,
        srcContentHash: "hash-b1",
        dstContentHash: "hash-b2",
      });
      // Scope A only sees its own edges and vice versa.
      expect(fixture.store.listSemanticGainNeighbors(fixture.scopeId, ["ev_1"]).length).toBe(2);
      expect(fixture.store.listSemanticGainNeighbors(SCOPE_W28_B, ["ev_b1"]).length).toBe(1);
      expect(
        fixture.store.listSemanticGainNeighbors(SCOPE_W28_B, ["ev_b1"])[0]?.scopeId,
      ).toBe(SCOPE_W28_B);
      expect(fixture.store.countSemanticGainEdges(fixture.scopeId)).toBe(2);
      expect(fixture.store.countSemanticGainEdges(SCOPE_W28_B)).toBe(1);
    } finally {
      fixture.db.close();
    }
  });
});

describe("evidence_links", () => {
  test("dedupes by deterministic id, filters by kind and skips self-links", () => {
    const fixture = setup();
    try {
      const grounded = fixture.store.upsertEvidenceLink({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_1",
        dstEvidenceId: "ev_2",
        kind: "relation_grounded",
        relationId: "rel_llm_x",
        predicate: "FOUNDED",
        sentenceOffset: 3,
        confidence: 0.8,
        now: NOW + 1,
      });
      expect(grounded.startsWith("el2_")).toBe(true);

      // Replay with the same identity returns the same id and one row.
      const replay = fixture.store.upsertEvidenceLink({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_1",
        dstEvidenceId: "ev_2",
        kind: "relation_grounded",
        relationId: "rel_llm_x",
        predicate: "FOUNDED",
        sentenceOffset: 3,
        confidence: 0.95,
        now: NOW + 2,
      });
      expect(replay).toBe(grounded);
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM evidence_links WHERE scope_id = ?",
          fixture.scopeId,
        ),
      ).toBe(1);

      const alignment = fixture.store.upsertEvidenceLink({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_1",
        dstEvidenceId: "ev_3",
        kind: "endpoint_alignment",
        entityId: "ent_a",
        confidence: 0.5,
      });
      expect(alignment).not.toBe(grounded);
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM evidence_links WHERE scope_id = ?",
          fixture.scopeId,
        ),
      ).toBe(2);

      const fromOne = fixture.store.listEvidenceLinksFrom(fixture.scopeId, ["ev_1"]);
      expect(fromOne.length).toBe(2);
      const groundedRow = fromOne.find((link) => link.kind === "relation_grounded");
      expect(groundedRow?.id).toBe(grounded);
      expect(groundedRow?.relationId).toBe("rel_llm_x");
      expect(groundedRow?.predicate).toBe("FOUNDED");
      expect(groundedRow?.sentenceOffset).toBe(3);
      expect(groundedRow?.confidence).toBeCloseTo(0.95, 6);
      expect(groundedRow?.integrity).toBe("verified_internal");
      expect(groundedRow?.createdAt).toBe(NOW + 2);
      expect(fromOne.find((link) => link.kind === "endpoint_alignment")?.entityId).toBe("ent_a");

      expect(
        fixture.store.listEvidenceLinksFrom(fixture.scopeId, ["ev_1"], { kind: "relation_grounded" })
          .length,
      ).toBe(1);
      expect(
        fixture.store.listEvidenceLinksFrom(fixture.scopeId, ["ev_1"], { limit: 1 }).length,
      ).toBe(1);

      // An update that omits the predicate clears it but keeps the same row.
      const cleared = fixture.store.upsertEvidenceLink({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_1",
        dstEvidenceId: "ev_2",
        kind: "relation_grounded",
        relationId: "rel_llm_x",
        confidence: 0.9,
        now: NOW + 3,
      });
      expect(cleared).toBe(grounded);
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM evidence_links WHERE scope_id = ?",
          fixture.scopeId,
        ),
      ).toBe(2);
      expect(
        fixture.store
          .listEvidenceLinksFrom(fixture.scopeId, ["ev_1"], { kind: "relation_grounded" })[0]
          ?.predicate,
      ).toBeUndefined();

      // Self-links are skipped without writing a row.
      expect(
        fixture.store.upsertEvidenceLink({
          scopeId: fixture.scopeId,
          srcEvidenceId: "ev_1",
          dstEvidenceId: "ev_1",
          kind: "endpoint_alignment",
          confidence: 1,
        }),
      ).toBe("");
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM evidence_links WHERE scope_id = ?",
          fixture.scopeId,
        ),
      ).toBe(2);
      expect(fixture.store.listEvidenceLinksFrom(fixture.scopeId, []).length).toBe(0);
      expect(fixture.store.listEvidenceLinksFrom(fixture.scopeId, ["ev_2"]).length).toBe(0);
    } finally {
      fixture.db.close();
    }
  });

  test("filters untrusted links and isolates scopes", () => {
    const fixture = setup();
    try {
      fixture.store.upsertEvidenceLink({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_1",
        dstEvidenceId: "ev_2",
        kind: "relation_grounded",
        confidence: 0.8,
      });
      fixture.store.upsertEvidenceLink({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_1",
        dstEvidenceId: "ev_3",
        kind: "endpoint_alignment",
        confidence: 0.6,
        integrity: "untrusted_external",
      });
      expect(fixture.store.listEvidenceLinksFrom(fixture.scopeId, ["ev_1"]).length).toBe(2);
      const trusted = fixture.store.listEvidenceLinksFrom(fixture.scopeId, ["ev_1"], {
        excludeUntrusted: true,
      });
      expect(trusted.length).toBe(1);
      expect(trusted[0]?.dstEvidenceId).toBe("ev_2");
      expect(trusted[0]?.integrity).toBe("verified_internal");

      fixture.store.upsertEvidenceLink({
        scopeId: SCOPE_W28_B,
        srcEvidenceId: "ev_1",
        dstEvidenceId: "ev_2",
        kind: "relation_grounded",
        confidence: 0.8,
      });
      expect(fixture.store.listEvidenceLinksFrom(fixture.scopeId, ["ev_1"]).length).toBe(2);
      const otherScope = fixture.store.listEvidenceLinksFrom(SCOPE_W28_B, ["ev_1"]);
      expect(otherScope.length).toBe(1);
      expect(otherScope[0]?.scopeId).toBe(SCOPE_W28_B);
    } finally {
      fixture.db.close();
    }
  });
});

describe("claim_facets", () => {
  test("dedupes by content hash, preserves supersession and finds the standing facet", () => {
    const fixture = setup();
    try {
      const first = fixture.store.upsertClaimFacet({
        scopeId: fixture.scopeId,
        evidenceId: "ev_1",
        subjectEntityId: "ent_museum",
        claimKey: "founded_year",
        attribute: "year",
        valueSummary: "2018",
        contentHash: "ch-2018",
        now: NOW,
      });
      expect(first.id.startsWith("cf_")).toBe(true);
      expect(first.supersedesClaimId).toBeUndefined();
      expect(first.beliefId).toBeUndefined();
      expect(first.createdAt).toBe(NOW);

      const withSupersession = fixture.store.upsertClaimFacet({
        scopeId: fixture.scopeId,
        evidenceId: "ev_1",
        subjectEntityId: "ent_museum",
        claimKey: "founded_year",
        attribute: "year",
        valueSummary: "2018",
        contentHash: "ch-2018",
        supersedesClaimId: "cf_older",
        beliefId: "bel_wave28",
        now: NOW + 1,
      });
      expect(withSupersession.id).toBe(first.id);
      expect(withSupersession.supersedesClaimId).toBe("cf_older");
      expect(withSupersession.beliefId).toBe("bel_wave28");
      // The first observation time is preserved on a re-upsert.
      expect(withSupersession.createdAt).toBe(NOW);
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM claim_facets WHERE scope_id = ?",
          fixture.scopeId,
        ),
      ).toBe(1);

      // A replay that omits supersession/belief must not erase them.
      const replayed = fixture.store.upsertClaimFacet({
        scopeId: fixture.scopeId,
        evidenceId: "ev_2",
        subjectEntityId: "ent_museum",
        claimKey: "founded_year",
        attribute: "year",
        valueSummary: "2018",
        contentHash: "ch-2018",
        now: NOW + 2,
      });
      expect(replayed.id).toBe(first.id);
      expect(replayed.supersedesClaimId).toBe("cf_older");
      expect(replayed.beliefId).toBe("bel_wave28");
      expect(replayed.evidenceId).toBe("ev_2");
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM claim_facets WHERE scope_id = ?",
          fixture.scopeId,
        ),
      ).toBe(1);

      const newer = fixture.store.upsertClaimFacet({
        scopeId: fixture.scopeId,
        evidenceId: "ev_3",
        subjectEntityId: "ent_museum",
        claimKey: "founded_year",
        attribute: "year",
        valueSummary: "2019",
        contentHash: "ch-2019",
        supersedesClaimId: first.id,
        now: NOW + 3,
      });
      expect(newer.id).not.toBe(first.id);
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM claim_facets WHERE scope_id = ?",
          fixture.scopeId,
        ),
      ).toBe(2);
      expect(fixture.store.findStandingClaimFacet(fixture.scopeId, "ent_museum", "founded_year")?.id).toBe(
        newer.id,
      );
      expect(
        fixture.store.findStandingClaimFacet(fixture.scopeId, "ent_missing", "founded_year"),
      ).toBeUndefined();

      const otherSubject = fixture.store.upsertClaimFacet({
        scopeId: fixture.scopeId,
        evidenceId: "ev_1",
        subjectEntityId: "ent_founder",
        claimKey: "founded_year",
        attribute: "year",
        valueSummary: "2017",
        contentHash: "ch-founder",
      });
      expect(otherSubject.id).not.toBe(first.id);
      expect(fixture.store.listClaimFacets(fixture.scopeId).length).toBe(3);
      expect(
        fixture.store.listClaimFacets(fixture.scopeId, { subjectEntityId: "ent_museum" }).length,
      ).toBe(2);
      expect(
        fixture.store.listClaimFacets(fixture.scopeId, {
          subjectEntityId: "ent_museum",
          claimKey: "founded_year",
        }).length,
      ).toBe(2);
      expect(
        fixture.store.listClaimFacets(fixture.scopeId, { claimKey: "founded_year" }).length,
      ).toBe(3);
      const byEvidence = fixture.store.listClaimFacets(fixture.scopeId, { evidenceIds: ["ev_3"] });
      expect(byEvidence.length).toBe(1);
      expect(byEvidence[0]?.id).toBe(newer.id);
      expect(fixture.store.listClaimFacets(fixture.scopeId, { evidenceIds: [] }).length).toBe(0);

      // The same subject/key/hash in another scope is a separate facet.
      fixture.store.upsertClaimFacet({
        scopeId: SCOPE_W28_B,
        evidenceId: "ev_1",
        subjectEntityId: "ent_museum",
        claimKey: "founded_year",
        attribute: "year",
        valueSummary: "2018",
        contentHash: "ch-2018",
      });
      expect(fixture.store.listClaimFacets(SCOPE_W28_B).length).toBe(1);
      expect(fixture.store.listClaimFacets(fixture.scopeId).length).toBe(3);
      expect(
        fixture.store.findStandingClaimFacet(SCOPE_W28_B, "ent_museum", "founded_year")?.scopeId,
      ).toBe(SCOPE_W28_B);
    } finally {
      fixture.db.close();
    }
  });
});

describe("traversal_traces", () => {
  test("records replayable traces and lists the newest first", () => {
    const fixture = setup();
    try {
      const trace: RecordTraversalTraceInput = {
        scopeId: fixture.scopeId,
        queryHash: "query:wave28",
        confidence: 0.72,
        tau: 0.35,
        policyJson: '{"maxRounds":3}',
        reasonCodes: ["tau_reached", "tau_reached"],
        rounds: 2,
        llmCalls: 1,
        evidenceIds: ["ev_1", "ev_2"],
        now: NOW,
      };
      const first = fixture.store.recordTraversalTrace(trace);
      expect(first.id.startsWith("tt_")).toBe(true);
      expect(first.scopeId).toBe(fixture.scopeId);
      expect(first.queryHash).toBe("query:wave28");
      expect(first.confidence).toBeCloseTo(0.72, 6);
      expect(first.tau).toBeCloseTo(0.35, 6);
      expect(first.policyJson).toBe('{"maxRounds":3}');
      expect(first.reasonCodes).toEqual(["tau_reached"]);
      expect(first.rounds).toBe(2);
      expect(first.llmCalls).toBe(1);
      expect(first.evidenceIds).toEqual(["ev_1", "ev_2"]);
      expect(first.createdAt).toBe(NOW);

      // Replaying the same measurement updates the row instead of duplicating.
      const replay = fixture.store.recordTraversalTrace(trace);
      expect(replay.id).toBe(first.id);
      expect(fixture.store.listTraversalTraces(fixture.scopeId).length).toBe(1);

      const second = fixture.store.recordTraversalTrace({
        ...trace,
        evidenceIds: ["ev_3"],
        now: NOW + 10,
      });
      expect(second.id).not.toBe(first.id);
      const listed = fixture.store.listTraversalTraces(fixture.scopeId);
      expect(listed.length).toBe(2);
      expect(listed[0]?.id).toBe(second.id);
      expect(listed[1]?.id).toBe(first.id);
      expect(listed[1]?.policyJson).toBe('{"maxRounds":3}');
      expect(listed[1]?.evidenceIds).toEqual(["ev_1", "ev_2"]);

      const limited = fixture.store.listTraversalTraces(fixture.scopeId, 1);
      expect(limited.length).toBe(1);
      expect(limited[0]?.id).toBe(second.id);

      fixture.store.recordTraversalTrace({ ...trace, scopeId: SCOPE_W28_B });
      expect(fixture.store.listTraversalTraces(fixture.scopeId).length).toBe(2);
      const otherScope = fixture.store.listTraversalTraces(SCOPE_W28_B);
      expect(otherScope.length).toBe(1);
      expect(otherScope[0]?.scopeId).toBe(SCOPE_W28_B);
    } finally {
      fixture.db.close();
    }
  });
});

describe("wave 28 scrub", () => {
  test("scrubs all five proposition tables atomically and keeps unrelated siblings", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, { id: "ev_1", content: "alpha text", contentHash: "hash-1", seq: 1 });
      addEvidence(fixture, { id: "ev_2", content: "beta text", contentHash: "hash-2", seq: 2 });
      addEvidence(fixture, { id: "ev_3", content: "gamma text", contentHash: "hash-3", seq: 3 });

      fixture.store.upsertSubjectMentions(fixture.scopeId, "ev_1", [
        mentionInput({ entityId: "ent_a" }),
      ]);
      fixture.store.upsertSubjectMentions(fixture.scopeId, "ev_2", [
        mentionInput({ entityId: "ent_a" }),
      ]);

      fixture.store.upsertSemanticGainEdge({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_1",
        dstEvidenceId: "ev_2",
        gain: 0.6,
        labelForward: "Significant",
        labelBackward: "Minor",
        modelId: MODEL,
        srcContentHash: "hash-1",
        dstContentHash: "hash-2",
      });
      fixture.store.upsertSemanticGainEdge({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_2",
        dstEvidenceId: "ev_3",
        gain: 0.5,
        labelForward: "Minor",
        labelBackward: "Minor",
        modelId: MODEL,
        srcContentHash: "hash-2",
        dstContentHash: "hash-3",
      });

      fixture.store.upsertEvidenceLink({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_1",
        dstEvidenceId: "ev_2",
        kind: "relation_grounded",
        confidence: 0.8,
      });
      fixture.store.upsertEvidenceLink({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_2",
        dstEvidenceId: "ev_3",
        kind: "endpoint_alignment",
        confidence: 0.7,
      });

      fixture.store.upsertClaimFacet({
        scopeId: fixture.scopeId,
        evidenceId: "ev_1",
        subjectEntityId: "ent_museum",
        claimKey: "founded_year",
        attribute: "year",
        valueSummary: "2018",
        contentHash: "ch-2018",
      });
      fixture.store.upsertClaimFacet({
        scopeId: fixture.scopeId,
        evidenceId: "ev_2",
        subjectEntityId: "ent_museum",
        claimKey: "founded_year",
        attribute: "year",
        valueSummary: "2019",
        contentHash: "ch-2019",
      });

      const shared = { confidence: 0.6, tau: 0.3, policyJson: '{"maxRounds":2}' };
      const droppedTrace = fixture.store.recordTraversalTrace({
        scopeId: fixture.scopeId,
        queryHash: "q-drop",
        reasonCodes: ["tau_reached"],
        evidenceIds: ["ev_1", "ev_2"],
        ...shared,
      });
      const keptTrace = fixture.store.recordTraversalTrace({
        scopeId: fixture.scopeId,
        queryHash: "q-keep",
        reasonCodes: [],
        evidenceIds: ["ev_2", "ev_3"],
        ...shared,
        now: NOW + 1,
      });

      const result = fixture.store.scrubEvidenceProvenance(fixture.scopeId, ["ev_1"]);
      expect(result.subjectMentionsRemoved).toBe(1);
      expect(result.semanticGainEdgesRemoved).toBe(1);
      expect(result.evidenceLinksRemoved).toBe(1);
      expect(result.claimFacetsRemoved).toBe(1);
      expect(result.traversalTracesRemoved).toBe(1);

      // Positive controls: every sibling row that never touched ev_1 survives.
      const mentionsKept = fixture.store.listSubjectMentionsByEvidence(fixture.scopeId, ["ev_2"]);
      expect(mentionsKept.length).toBe(1);
      expect(mentionsKept[0]?.evidenceId).toBe("ev_2");

      const gainKept = fixture.store.listSemanticGainNeighbors(fixture.scopeId, ["ev_2"]);
      expect(gainKept.length).toBe(1);
      expect(gainKept[0]?.dstEvidenceId).toBe("ev_3");

      const linksKept = fixture.store.listEvidenceLinksFrom(fixture.scopeId, ["ev_2"]);
      expect(linksKept.length).toBe(1);
      expect(linksKept[0]?.dstEvidenceId).toBe("ev_3");

      const facetsKept = fixture.store.listClaimFacets(fixture.scopeId);
      expect(facetsKept.length).toBe(1);
      expect(facetsKept[0]?.evidenceId).toBe("ev_2");
      expect(facetsKept[0]?.valueSummary).toBe("2019");

      const tracesKept = fixture.store.listTraversalTraces(fixture.scopeId);
      expect(tracesKept.length).toBe(1);
      expect(tracesKept[0]?.id).toBe(keptTrace.id);
      expect(tracesKept[0]?.evidenceIds).toEqual(["ev_2", "ev_3"]);

      // Raw table counts confirm the deletes actually happened.
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM subject_mentions WHERE evidence_id = ?",
          "ev_1",
        ),
      ).toBe(0);
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM semantic_gain_edges WHERE src_evidence_id = ? OR dst_evidence_id = ?",
          "ev_1",
          "ev_1",
        ),
      ).toBe(0);
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM evidence_links WHERE src_evidence_id = ? OR dst_evidence_id = ?",
          "ev_1",
          "ev_1",
        ),
      ).toBe(0);
      expect(
        countRows(fixture, "SELECT COUNT(*) AS n FROM claim_facets WHERE evidence_id = ?", "ev_1"),
      ).toBe(0);
      expect(
        countRows(fixture, "SELECT COUNT(*) AS n FROM traversal_traces WHERE id = ?", droppedTrace.id),
      ).toBe(0);

      // A second scrub of the same evidence finds nothing left to remove.
      const again = fixture.store.scrubEvidenceProvenance(fixture.scopeId, ["ev_1"]);
      expect(again.subjectMentionsRemoved).toBe(0);
      expect(again.semanticGainEdgesRemoved).toBe(0);
      expect(again.evidenceLinksRemoved).toBe(0);
      expect(again.claimFacetsRemoved).toBe(0);
      expect(again.traversalTracesRemoved).toBe(0);
    } finally {
      fixture.db.close();
    }
  });

  test("cascades proposition rows that name a deleted entity", () => {
    const fixture = setup();
    try {
      addEvidence(fixture, { id: "ev_1", content: "alpha text", contentHash: "hash-1", seq: 1 });
      addEvidence(fixture, { id: "ev_3", content: "gamma text", contentHash: "hash-3", seq: 3 });
      const entity = fixture.store.upsertEnrichedEntity({
        scopeId: fixture.scopeId,
        name: "Museum of Crypto Art",
        kind: "Organization",
        evidenceIds: ["ev_1"],
        modelId: MODEL,
      });

      // These rows are supported by ev_3 (which is *not* retracted), so only
      // the entity cascade can remove them.
      fixture.store.upsertSubjectMentions(fixture.scopeId, "ev_3", [
        mentionInput({ entityId: entity.id }),
        mentionInput({ entityId: "ent_bystander", sentenceIndex: 3 }),
      ]);
      fixture.store.upsertEvidenceLink({
        scopeId: fixture.scopeId,
        srcEvidenceId: "ev_3",
        dstEvidenceId: "ev_2",
        kind: "relation_grounded",
        entityId: entity.id,
        confidence: 0.8,
      });
      fixture.store.upsertClaimFacet({
        scopeId: fixture.scopeId,
        evidenceId: "ev_3",
        subjectEntityId: entity.id,
        claimKey: "founded_year",
        attribute: "year",
        valueSummary: "2018",
        contentHash: "ch-2018",
      });

      const result = fixture.store.scrubEvidenceProvenance(fixture.scopeId, ["ev_1"]);
      expect(result.entitiesRemoved).toBe(1);
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM subject_mentions WHERE entity_id = ?",
          entity.id,
        ),
      ).toBe(0);
      expect(
        countRows(fixture, "SELECT COUNT(*) AS n FROM evidence_links WHERE entity_id = ?", entity.id),
      ).toBe(0);
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM claim_facets WHERE subject_entity_id = ?",
          entity.id,
        ),
      ).toBe(0);
      // The bystander mention for the surviving evidence is untouched.
      expect(
        countRows(
          fixture,
          "SELECT COUNT(*) AS n FROM subject_mentions WHERE entity_id = ?",
          "ent_bystander",
        ),
      ).toBe(1);
    } finally {
      fixture.db.close();
    }
  });

  test("clearAdditiveIndices clears all five wave 28 tables for one scope only", () => {
    const fixture = setup();
    try {
      const seed = (scopeId: string): void => {
        fixture.store.upsertSubjectMentions(scopeId, "ev_x", [mentionInput({ entityId: "ent_x" })]);
        fixture.store.upsertSemanticGainEdge({
          scopeId,
          srcEvidenceId: "ev_x",
          dstEvidenceId: "ev_y",
          gain: 0.5,
          labelForward: "Minor",
          labelBackward: "Minor",
          modelId: MODEL,
          srcContentHash: "hash-x",
          dstContentHash: "hash-y",
        });
        fixture.store.upsertEvidenceLink({
          scopeId,
          srcEvidenceId: "ev_x",
          dstEvidenceId: "ev_y",
          kind: "relation_grounded",
          confidence: 0.5,
        });
        fixture.store.upsertClaimFacet({
          scopeId,
          evidenceId: "ev_x",
          subjectEntityId: "ent_x",
          claimKey: "founded_year",
          attribute: "year",
          contentHash: "ch-x",
        });
        fixture.store.recordTraversalTrace({
          scopeId,
          queryHash: "query:x",
          confidence: 0.5,
          tau: 0.3,
          policyJson: "{}",
          reasonCodes: [],
          evidenceIds: ["ev_x"],
        });
      };
      seed(fixture.scopeId);
      seed(SCOPE_W28_B);

      fixture.store.clearAdditiveIndices(fixture.scopeId);

      for (const table of [
        "subject_mentions",
        "semantic_gain_edges",
        "evidence_links",
        "claim_facets",
        "traversal_traces",
      ]) {
        expect(
          countRows(
            fixture,
            `SELECT COUNT(*) AS n FROM ${table} WHERE scope_id = ?`,
            fixture.scopeId,
          ),
        ).toBe(0);
        expect(
          countRows(fixture, `SELECT COUNT(*) AS n FROM ${table} WHERE scope_id = ?`, SCOPE_W28_B),
        ).toBe(1);
      }
    } finally {
      fixture.db.close();
    }
  });
});
