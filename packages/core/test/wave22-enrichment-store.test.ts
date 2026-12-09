/**
 * Wave 22C — enriched graph store.
 *
 * Pins the four behaviours the enrichment layer must never regress:
 * in-place type upgrades + alias resolution, alias consolidation without
 * self-loops, claim-set provenance conservation on forget, incremental chunk
 * tracking, and human-readable community summaries.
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
