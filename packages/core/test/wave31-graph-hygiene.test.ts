/**
 * Wave 31K-2 — graph hygiene at 10^5 scale.
 *
 * A live production corpus (1,615 meeting transcripts / 68,863 chunks) promoted
 * 85,499 `ent_auto_*` entities, including `"Yeah"` (1,359 relations across
 * 1,116 documents), `"I've"` and `"I'll"`, and hit the 500,000 `co_occurs`
 * hairball cap. The read side then measured 85–124 ms per `/v1/graph/core`
 * call at 100,000 entities / 500,000 relations.
 *
 * Four contracts are pinned here, all hermetic (in-memory SQLite, zero network):
 *
 *  1. `promoteAutoGraphUncapped()` never promotes a noise name and prunes the
 *     stale junk rows an earlier build persisted — while leaving LLM-extracted
 *     and curated entities untouched.
 *  2. Large corpora damp ultra-generic hubs and default to
 *     `minCooccurrence: 2`; small corpora keep `1`. No quadratic hairball.
 *  3. `queryGraphCore()` hides stale noise `auto` nodes and prefers typed
 *     (LLM-extracted / curated) entities, but still answers on a pure Tier A
 *     (`auto`-only) scope.
 *  4. `listScopeDocuments()` classifies and filters multi-forge (`gitlab`,
 *     `gitea`), connector (`paperless-ngx`, plugin ids) and legacy
 *     (`github`, `upload`, `api`) sources consistently, and reads the
 *     `all` / `*` sentinels `/ui` sends as "no source-type filter".
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  type AutoEntityMention,
  type DatabaseHandle,
  type PrincipalKeypair,
} from "../src/index.ts";
import { listScopeDocuments, promoteAutoGraphUncapped, queryGraphCore } from "../src/graph-queries.ts";

const NOW = 1_000;
const HUMAN = "human:w31-hygiene";

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setup(scopeKey = "hygiene"): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair(HUMAN, "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope(
    { id: `scope:w31-${scopeKey}`, name: `w31 ${scopeKey}`, kind: "team" },
    human,
  );
  return { engine, human, scopeId: scope.id };
}

/**
 * One active source document, written straight through the gateway so the
 * fixture carries *exactly* the auto mentions a test inserts (no extractor, no
 * embedder).
 */
function insertDocument(
  engine: CortexEngine,
  scopeId: string,
  index: number,
  sourceUri: string,
  sourceClass = "api",
): string {
  const gateway = engine.writeGateway;
  const id = `ev_w31_hygiene_${String(index).padStart(3, "0")}`;
  const content = `Document ${index} of the Wave 31 hygiene corpus.`;
  gateway.insertEvidence(
    {
      id,
      scopeId,
      content,
      contentHash: `sha256:w31-hygiene-${index}`,
      sourceUri,
      sourceClass,
      recordedBy: HUMAN,
      assertedBy: HUMAN,
      retrievedAt: NOW,
      recordedAt: NOW,
      status: "active",
      integrity: "trusted_human",
      embedderId: "test:fts-only",
      dim: 8,
      cryptoShred: false,
      signature: "sig",
      seq: gateway.nextSeq("evidence", scopeId),
    },
    content,
  );
  return id;
}

function mention(normalizedName: string, displayName: string): AutoEntityMention {
  return { normalizedName, displayName, weight: 1, isTitle: false };
}

function entityNames(db: DatabaseHandle, scopeId: string): string[] {
  return db
    .prepare("SELECT normalized_name FROM entities WHERE scope_id = ? ORDER BY normalized_name")
    .all<{ normalized_name: string }>(scopeId)
    .map((row) => row.normalized_name);
}

function entityIdByNormalizedName(
  db: DatabaseHandle,
  scopeId: string,
  normalizedName: string,
): string | undefined {
  return db
    .prepare(
      "SELECT id FROM entities WHERE scope_id = ? AND normalized_name = ? ORDER BY id ASC LIMIT 1",
    )
    .get<{ id: string }>(scopeId, normalizedName)?.id;
}

function cooccurrenceBetween(
  db: DatabaseHandle,
  scopeId: string,
  leftId: string,
  rightId: string,
): { weight: number } | undefined {
  const row = db
    .prepare(
      `SELECT COALESCE(weight, 1) AS weight FROM relations
        WHERE scope_id = ? AND predicate = 'co_occurs'
          AND ((from_entity_id = ? AND to_entity_id = ?) OR (from_entity_id = ? AND to_entity_id = ?))
        LIMIT 1`,
    )
    .get<{ weight: number }>(scopeId, leftId, rightId, rightId, leftId);
  return row ?? undefined;
}

/** Rows of an `ent_auto_*` entity that still exist for one scope. */
function staleRows(db: DatabaseHandle, scopeId: string, ids: readonly string[]): number {
  const list = ids.map(() => "?").join(", ");
  const relations = db
    .prepare(
      `SELECT COUNT(*) AS n FROM relations
        WHERE scope_id = ? AND (from_entity_id IN (${list}) OR to_entity_id IN (${list}))`,
    )
    .get<{ n: number }>(scopeId, ...ids, ...ids)?.n ?? 0;
  const links = db
    .prepare(`SELECT COUNT(*) AS n FROM entity_links WHERE scope_id = ? AND entity_id IN (${list})`)
    .get<{ n: number }>(scopeId, ...ids)?.n ?? 0;
  const entities = db
    .prepare(`SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id IN (${list})`)
    .get<{ n: number }>(scopeId, ...ids)?.n ?? 0;
  return Number(relations) + Number(links) + Number(entities);
}

// ---------------------------------------------------------------------------
// 1. Noise skip + stale prune
// ---------------------------------------------------------------------------

describe("Auto-KG noise pruning", () => {
  test("skips noise names and prunes stale ent_auto_* junk without touching real knowledge", () => {
    const { engine, human, scopeId } = setup();
    const gateway = engine.writeGateway;
    try {
      // One owner document mentions two real names and three filler hubs.
      gateway.insertAutoEntityLinks(scopeId, "ev_w31_hygiene_noise", [
        mention("aurora alpha", "Aurora Alpha"),
        mention("borealis beta", "Borealis Beta"),
        mention("yeah", "Yeah"),
        mention("i ve", "I've"),
        mention("i ll", "I'll"),
      ]);

      // The junk a pre-hygiene promotion already wrote into `entities` — one
      // row with the promotion's own creator, one written by a legacy worker,
      // to prove the prune is keyed on `kind`/id, not on `created_by`.
      const stale = [
        { id: "ent_auto_00000000000000yeah", name: "Yeah", normalized: "yeah", by: "system:auto-kg" },
        { id: "ent_auto_000000000000000ive", name: "I've", normalized: "i ve", by: "system:auto-kg" },
        { id: "ent_auto_0000000000000ll11", name: "I'll", normalized: "i ll", by: "worker:legacy" },
      ];
      for (const row of stale) {
        gateway.run(
          `INSERT INTO entities (id, scope_id, name, normalized_name, kind, created_at, created_by)
           VALUES (?, ?, ?, ?, 'auto', ?, ?)`,
          [row.id, scopeId, row.name, row.normalized, NOW, row.by],
        );
      }
      gateway.insertRelation({
        id: "rel_stale_yeah_ive",
        scopeId,
        fromEntityId: stale[0]!.id,
        toEntityId: stale[1]!.id,
        predicate: "co_occurs",
        weight: 9,
        createdAt: NOW,
      });
      gateway.insertEntityLink({
        id: "el_stale_yeah",
        scopeId,
        subjectType: "evidence",
        subjectId: "ev_w31_hygiene_noise",
        entityId: stale[0]!.id,
        relation: "mentions",
        createdAt: NOW,
      });

      // A typed (non-`co_occurs`) edge that an earlier build hung on a junk
      // node: pruning the entity alone would leave an orphan relation and an
      // orphan `entity_degrees` row that no read path could resolve.
      gateway.insertRelation({
        id: "rel_stale_typed",
        scopeId,
        fromEntityId: stale[2]!.id,
        toEntityId: "ent_llm_frankfurt",
        predicate: "supports",
        weight: 4,
        createdAt: NOW,
      });

      // Real knowledge that must survive the rebuild: an LLM-extracted entity
      // and a curated one.
      gateway.upsertEntity({
        id: "ent_llm_frankfurt",
        scopeId,
        name: "Frankfurt",
        normalizedName: "frankfurt",
        kind: "Place",
        createdAt: NOW,
        createdBy: "llm:test-model",
      });
      gateway.upsertEntity({
        id: "ent_curated_ledger",
        scopeId,
        name: "Ledger",
        normalizedName: "ledger",
        kind: "manual",
        createdAt: NOW,
        createdBy: human.principalId,      });

      const promoted = promoteAutoGraphUncapped(gateway, scopeId);
      expect(promoted.entities).toBeGreaterThanOrEqual(2);

      const names = entityNames(engine.db, scopeId);
      expect(names).toContain("aurora alpha");
      expect(names).toContain("borealis beta");
      expect(names).not.toContain("yeah");
      expect(names).not.toContain("i ve");
      expect(names).not.toContain("i ll");

      // Not one row of the stale junk survives, whatever created it.
      const staleIds = stale.map((row) => row.id);
      expect(staleRows(engine.db, scopeId, staleIds)).toBe(0);

      // Only the *visible* graph is pruned: the derived PPR statistics stay
      // (they are the source of truth a later, cleaner promotion reads).
      const junkStats = engine.db
        .prepare(
          "SELECT doc_freq FROM auto_entity_stats WHERE scope_id = ? AND normalized_name = 'yeah'",
        )
        .get<{ doc_freq: number }>(scopeId);
      expect(Number(junkStats?.doc_freq ?? 0)).toBe(1);

      // LLM-extracted and curated entities are untouched.
      expect(entityIdByNormalizedName(engine.db, scopeId, "frankfurt")).toBe("ent_llm_frankfurt");
      expect(entityIdByNormalizedName(engine.db, scopeId, "ledger")).toBe("ent_curated_ledger");

      // The clean pair keeps its promoted co-occurrence edge.
      const aurora = entityIdByNormalizedName(engine.db, scopeId, "aurora alpha");
      const borealis = entityIdByNormalizedName(engine.db, scopeId, "borealis beta");
      expect(aurora).toBeDefined();
      expect(borealis).toBeDefined();
      expect(cooccurrenceBetween(engine.db, scopeId, aurora!, borealis!)).toBeDefined();

      // The degree cache was rebuilt from the clean relation set.
      const degrees = engine.db
        .prepare("SELECT COUNT(*) AS n FROM entity_degrees WHERE scope_id = ?")
        .get<{ n: number }>(scopeId);
      expect(Number(degrees?.n ?? 0)).toBe(2);

      // Finding #4: the prune is *total*. The typed edge hung on a junk node
      // is deleted with it, so no relation references a missing entity…
      const orphanRelations = engine.db
        .prepare(
          `SELECT COUNT(*) AS n FROM relations r
            WHERE r.scope_id = ?
              AND (NOT EXISTS (SELECT 1 FROM entities e WHERE e.id = r.from_entity_id)
                OR NOT EXISTS (SELECT 1 FROM entities e WHERE e.id = r.to_entity_id))`,
        )
        .get<{ n: number }>(scopeId);
      expect(Number(orphanRelations?.n ?? 0)).toBe(0);
      const typedEdge = engine.db
        .prepare("SELECT COUNT(*) AS n FROM relations WHERE scope_id = ? AND id = 'rel_stale_typed'")
        .get<{ n: number }>(scopeId);
      expect(Number(typedEdge?.n ?? 0)).toBe(0);
      // …and no degree row survives for a pruned id.
      const staleDegreeRows = engine.db
        .prepare(
          `SELECT COUNT(*) AS n FROM entity_degrees
            WHERE scope_id = ? AND entity_id IN (${staleIds.map(() => "?").join(", ")})`,
        )
        .get<{ n: number }>(scopeId, ...staleIds);
      expect(Number(staleDegreeRows?.n ?? 0)).toBe(0);
      // The surviving typed entity loses its edge but keeps its row.
      expect(entityIdByNormalizedName(engine.db, scopeId, "frankfurt")).toBe("ent_llm_frankfurt");
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. High-DF hub damping + adaptive minCooccurrence
// ---------------------------------------------------------------------------

describe("large-corpus hub damping and minCooccurrence scaling", () => {
  function seedLargeCorpus(engine: CortexEngine, scopeId: string, docs: number): void {
    const gateway = engine.writeGateway;
    for (let index = 0; index < docs; index += 1) {
      const evidenceId = insertDocument(engine, scopeId, index, `evidence://w31-hub-${index}`);
      const mentions: AutoEntityMention[] = [mention("frankfurt", "Frankfurt")];
      if (index < 3) {
        mentions.push(mention("aurora alpha", "Aurora Alpha"), mention("borealis beta", "Borealis Beta"));
      }
      if (index === 3) {
        mentions.push(mention("cobalt harbor", "Cobalt Harbor"), mention("delta foundry", "Delta Foundry"));
      }
      gateway.insertAutoEntityLinks(scopeId, evidenceId, mentions);
    }
  }

  test("a >40-document corpus damps hubs and defaults to minCooccurrence 2", () => {
    const { engine, scopeId } = setup("hub-large");
    const gateway = engine.writeGateway;
    try {
      seedLargeCorpus(engine, scopeId, 60);
      const promoted = promoteAutoGraphUncapped(gateway, scopeId);
      expect(promoted.entities).toBeGreaterThanOrEqual(5);

      const names = entityNames(engine.db, scopeId);
      expect(names).toContain("frankfurt");
      expect(names).toContain("aurora alpha");
      expect(names).toContain("borealis beta");

      // `frankfurt` is in 60/60 documents: kept as an entity, damped as an edge.
      const hubId = entityIdByNormalizedName(engine.db, scopeId, "frankfurt");
      expect(hubId).toBeDefined();
      const hubEdges = engine.db
        .prepare(
          `SELECT COUNT(*) AS n FROM relations
            WHERE scope_id = ? AND predicate = 'co_occurs'
              AND (from_entity_id = ? OR to_entity_id = ?)`,
        )
        .get<{ n: number }>(scopeId, hubId!, hubId!);
      expect(Number(hubEdges?.n ?? 0)).toBe(0);

      // The real pair co-occurs in 3 documents; the threshold-2 default keeps
      // it with weight 3.
      const aurora = entityIdByNormalizedName(engine.db, scopeId, "aurora alpha");
      const borealis = entityIdByNormalizedName(engine.db, scopeId, "borealis beta");
      expect(cooccurrenceBetween(engine.db, scopeId, aurora!, borealis!)?.weight).toBe(3);

      // A once-only pair is below the large-corpus threshold.
      const cobalt = entityIdByNormalizedName(engine.db, scopeId, "cobalt harbor");
      const delta = entityIdByNormalizedName(engine.db, scopeId, "delta foundry");
      expect(cobalt).toBeDefined();
      expect(delta).toBeDefined();
      expect(cooccurrenceBetween(engine.db, scopeId, cobalt!, delta!)).toBeUndefined();

      // The total stays a small fraction of the 60-document corpus (no
      // quadratic hairball: 60 docs * 5 names would be 1,770 pair slots).
      const relations = engine.db
        .prepare("SELECT COUNT(*) AS n FROM relations WHERE scope_id = ? AND predicate = 'co_occurs'")
        .get<{ n: number }>(scopeId);
      expect(Number(relations?.n ?? 0)).toBeLessThan(10);

      // An explicit threshold of 1 wins over the large-corpus default…
      promoteAutoGraphUncapped(gateway, scopeId, { minCooccurrence: 1 });
      expect(cooccurrenceBetween(engine.db, scopeId, cobalt!, delta!)?.weight).toBe(1);
      // …and hub damping still applies.
      const hubEdgesAfter = engine.db
        .prepare(
          `SELECT COUNT(*) AS n FROM relations
            WHERE scope_id = ? AND predicate = 'co_occurs'
              AND (from_entity_id = ? OR to_entity_id = ?)`,
        )
        .get<{ n: number }>(scopeId, hubId!, hubId!);
      expect(Number(hubEdgesAfter?.n ?? 0)).toBe(0);
    } finally {
      engine.close();
    }
  });

  test("a small corpus keeps minCooccurrence 1 and never damps a name", () => {
    const { engine, scopeId } = setup("hub-small");
    const gateway = engine.writeGateway;
    try {
      seedLargeCorpus(engine, scopeId, 20);
      promoteAutoGraphUncapped(gateway, scopeId);

      // 20 documents never trigger hub damping: `frankfurt` co-occurs with the
      // names it shares documents with.
      const hubId = entityIdByNormalizedName(engine.db, scopeId, "frankfurt");
      const hubEdges = engine.db
        .prepare(
          `SELECT COUNT(*) AS n FROM relations
            WHERE scope_id = ? AND predicate = 'co_occurs'
              AND (from_entity_id = ? OR to_entity_id = ?)`,
        )
        .get<{ n: number }>(scopeId, hubId!, hubId!);
      expect(Number(hubEdges?.n ?? 0)).toBeGreaterThan(0);

      // The once-only pair is promoted at the small-corpus default of 1.
      const cobalt = entityIdByNormalizedName(engine.db, scopeId, "cobalt harbor");
      const delta = entityIdByNormalizedName(engine.db, scopeId, "delta foundry");
      expect(cooccurrenceBetween(engine.db, scopeId, cobalt!, delta!)?.weight).toBe(1);
    } finally {
      engine.close();
    }
  });

  /**
   * The damping threshold is `doc_freq > max(25, floor(totalDocs * 0.25))` and
   * only applies above 40 documents. The three cases below pin each clause:
   * the 40-document gate, the `25`-document floor, and the `>` boundary of the
   * fraction once `floor(totalDocs * 0.25)` overtakes it.
   */
  function seedBoundaryCorpus(
    engine: CortexEngine,
    scopeId: string,
    input: {
      docs: number;
      /** normalized name -> the documents (indexes) that mention it */
      mentions: Record<string, readonly number[]>;
    },
  ): void {
    const gateway = engine.writeGateway;
    for (let index = 0; index < input.docs; index += 1) {
      const evidenceId = insertDocument(engine, scopeId, index, `evidence://w31-boundary-${index}`);
      const mentions: AutoEntityMention[] = [];
      for (const [normalizedName, documents] of Object.entries(input.mentions)) {
        if (documents.includes(index)) {
          mentions.push(mention(normalizedName, normalizedName.replace(/\b\p{Ll}/gu, (c) => c.toUpperCase())));
        }
      }
      gateway.insertAutoEntityLinks(scopeId, evidenceId, mentions);
    }
  }

  function cooccurrenceEdgeCount(
    db: DatabaseHandle,
    scopeId: string,
    normalizedName: string,
  ): number {
    const id = entityIdByNormalizedName(db, scopeId, normalizedName);
    expect(id).toBeDefined();
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM relations
          WHERE scope_id = ? AND predicate = 'co_occurs'
            AND (from_entity_id = ? OR to_entity_id = ?)`,
      )
      .get<{ n: number }>(scopeId, id!, id!);
    return Number(row?.n ?? 0);
  }

  test("hub damping starts only above 40 documents, even for a 100% name", () => {
    const { engine, scopeId } = setup("hub-boundary-40");
    const gateway = engine.writeGateway;
    try {
      // Exactly 40 documents: `40 > 40` is false, so no name is damped — not
      // even one that appears in every single document.
      seedBoundaryCorpus(engine, scopeId, {
        docs: 40,
        mentions: {
          frankfurt: Array.from({ length: 40 }, (_, index) => index),
          "aurora alpha": Array.from({ length: 10 }, (_, index) => index),
        },
      });
      promoteAutoGraphUncapped(gateway, scopeId);
      expect(entityNames(engine.db, scopeId)).toContain("frankfurt");
      expect(cooccurrenceEdgeCount(engine.db, scopeId, "frankfurt")).toBeGreaterThan(0);
    } finally {
      engine.close();
    }
  });

  test("the 25-document floor, not the quarter, sets the boundary below 100 docs", () => {
    const { engine, scopeId } = setup("hub-boundary-floor");
    const gateway = engine.writeGateway;
    try {
      // 60 documents: `max(25, floor(60 * 0.25) = 15)` is 25, so damping starts
      // at 26. `boundary hub` (26 docs) is damped, `borderline entity` (25
      // docs) is not — even though both co-occur with `partner entity`.
      seedBoundaryCorpus(engine, scopeId, {
        docs: 60,
        mentions: {
          // 26 documents → strictly above the floor of 25.
          "boundary hub": Array.from({ length: 26 }, (_, index) => index),
          // 25 documents → exactly the floor, never damped.
          "borderline entity": Array.from({ length: 25 }, (_, index) => index),
          // Shared partner in the first 10 documents.
          "partner entity": Array.from({ length: 10 }, (_, index) => index),
        },
      });
      promoteAutoGraphUncapped(gateway, scopeId);

      const names = entityNames(engine.db, scopeId);
      expect(names).toContain("boundary hub");
      expect(names).toContain("borderline entity");
      expect(names).toContain("partner entity");

      // 26 > 25 → damped as an edge source, kept as an entity.
      expect(cooccurrenceEdgeCount(engine.db, scopeId, "boundary hub")).toBe(0);

      // 25 is *not* > 25 → the real name keeps its 10-document edge.
      const borderline = entityIdByNormalizedName(engine.db, scopeId, "borderline entity");
      const partner = entityIdByNormalizedName(engine.db, scopeId, "partner entity");
      expect(cooccurrenceBetween(engine.db, scopeId, borderline!, partner!)?.weight).toBe(10);
    } finally {
      engine.close();
    }
  });

  test("once the quarter overtakes the floor, the boundary moves with it", () => {
    const { engine, scopeId } = setup("hub-boundary-fraction");
    const gateway = engine.writeGateway;
    try {
      // 200 documents: `max(25, floor(200 * 0.25) = 50)` is 50, so damping
      // starts at 51 — the fraction, not the floor, is in charge here.
      seedBoundaryCorpus(engine, scopeId, {
        docs: 200,
        mentions: {
          "fraction hub": Array.from({ length: 51 }, (_, index) => index),
          "fraction edge": Array.from({ length: 50 }, (_, index) => index),
          "fraction partner": Array.from({ length: 50 }, (_, index) => index),
        },
      });
      promoteAutoGraphUncapped(gateway, scopeId);

      // 51 > 50 → damped.
      expect(cooccurrenceEdgeCount(engine.db, scopeId, "fraction hub")).toBe(0);
      // 50 is *not* > 50 → the pair keeps its 50-document edge.
      const edgeEntity = entityIdByNormalizedName(engine.db, scopeId, "fraction edge");
      const partner = entityIdByNormalizedName(engine.db, scopeId, "fraction partner");
      expect(cooccurrenceBetween(engine.db, scopeId, edgeEntity!, partner!)?.weight).toBe(50);
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Core-graph node selection
// ---------------------------------------------------------------------------

describe("queryGraphCore node selection", () => {
  test("hides stale noise auto nodes and prefers typed entities", () => {
    const { engine, scopeId } = setup("typed");
    const gateway = engine.writeGateway;
    try {
      const addEntity = (id: string, name: string, kind: string, by: string): void => {
        gateway.upsertEntity({
          id,
          scopeId,
          name,
          normalizedName: name.toLowerCase(),
          kind,
          createdAt: NOW,
          createdBy: by,
        });
      };
      addEntity("ent_auto_hub_yeah", "Yeah", "auto", "system:auto-kg");
      addEntity("ent_auto_aurora", "Aurora Alpha", "auto", "system:auto-kg");
      addEntity("ent_llm_borealis", "Borealis Beta", "System", "llm:test-model");
      const relate = (id: string, from: string, to: string, weight: number): void => {
        gateway.insertRelation({
          id,
          scopeId,
          fromEntityId: from,
          toEntityId: to,
          predicate: "co_occurs",
          weight,
          createdAt: NOW,
        });
      };
      // The noise hub carries the *highest* degree; the typed entity the lowest.
      relate("rel_typed_1", "ent_auto_hub_yeah", "ent_auto_aurora", 3);
      relate("rel_typed_2", "ent_auto_hub_yeah", "ent_llm_borealis", 2);
      relate("rel_typed_3", "ent_auto_aurora", "ent_llm_borealis", 1);

      const core = queryGraphCore(engine.db, scopeId, { limit: 10 });
      expect(core.nodes.map((node) => node.id)).not.toContain("ent_auto_hub_yeah");
      expect(core.nodes.map((node) => node.normalizedName)).not.toContain("yeah");
      // Typed-entity preference wins over the raw degree ranking.
      expect(core.nodes[0]?.id).toBe("ent_llm_borealis");
      expect(core.nodes[0]?.kind).toBe("System");
      expect(core.nodes.map((node) => node.id)).toEqual(["ent_llm_borealis", "ent_auto_aurora"]);
      // Edges keep the semantic-first ordering and never reference a hidden node.
      for (const edge of core.edges) {
        expect(edge.source).not.toBe("ent_auto_hub_yeah");
        expect(edge.target).not.toBe("ent_auto_hub_yeah");
      }
      // The noise row still counts in the scope totals; only the *view* hides it.
      expect(core.stats.entities).toBe(3);
      expect(core.stats.connectedEntities).toBe(3);
    } finally {
      engine.close();
    }
  });

  test("a pure Tier A (auto-only) scope still answers with the degree ranking", () => {
    const { engine, scopeId } = setup("tier-a");
    const gateway = engine.writeGateway;
    try {
      for (const [id, name] of [
        ["ent_auto_alpha", "Alpha Ridge"],
        ["ent_auto_beta", "Beta Ridge"],
        ["ent_auto_gamma", "Gamma Ridge"],
      ] as const) {
        gateway.upsertEntity({
          id,
          scopeId,
          name,
          normalizedName: name.toLowerCase(),
          kind: "auto",
          createdAt: NOW,
          createdBy: "system:auto-kg",
        });
      }
      gateway.insertRelation({
        id: "rel_tier_a_1",
        scopeId,
        fromEntityId: "ent_auto_alpha",
        toEntityId: "ent_auto_beta",
        predicate: "co_occurs",
        weight: 2,
        createdAt: NOW,
      });
      gateway.insertRelation({
        id: "rel_tier_a_2",
        scopeId,
        fromEntityId: "ent_auto_alpha",
        toEntityId: "ent_auto_gamma",
        predicate: "co_occurs",
        weight: 1,
        createdAt: NOW,
      });

      const core = queryGraphCore(engine.db, scopeId, { limit: 10 });
      expect(core.nodes.map((node) => node.id)).toEqual([
        "ent_auto_alpha",
        "ent_auto_beta",
        "ent_auto_gamma",
      ]);
      // Degree-descending order is preserved on an auto-only scope.
      expect(core.nodes[0]?.degree).toBe(2);
      expect(core.nodes[1]?.degree).toBe(1);
      expect(core.edges.length).toBe(2);
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Multi-forge / connector source-type classification
// ---------------------------------------------------------------------------

describe("listScopeDocuments source classification", () => {
  const DOCUMENTS: ReadonlyArray<{ uri: string; sourceClass: string; expected: string }> = [
    { uri: "github://acme/repo/docs/setup.md", sourceClass: "github", expected: "github" },
    { uri: "gitlab://acme/repo/docs/guide.md", sourceClass: "gitlab", expected: "gitlab" },
    { uri: "gitea://acme/repo/docs/notes.md", sourceClass: "gitea", expected: "gitea" },
    { uri: "paperless://inbox/scan-0001.pdf", sourceClass: "paperless-ngx", expected: "paperless-ngx" },
    { uri: "upload://reports/quarterly.md", sourceClass: "bulk_upload", expected: "upload" },
    { uri: "dir://handbook/leave.md", sourceClass: "local_file", expected: "upload" },
    { uri: "https://api.example.org/incidents/42", sourceClass: "api", expected: "api" },
    { uri: "https://photos.example.org/p/7", sourceClass: "immich", expected: "immich" },
  ];

  test("classifies every forge and connector, and filters by any requested type", () => {
    const { engine, scopeId } = setup("documents");
    try {
      DOCUMENTS.forEach((document, index) => {
        insertDocument(engine, scopeId, index, document.uri, document.sourceClass);
      });

      const all = listScopeDocuments(engine.db, scopeId);
      expect(all.total).toBe(DOCUMENTS.length);
      for (const document of DOCUMENTS) {
        const row = all.documents.find((entry) => entry.sourceUri === document.uri);
        expect(row).toBeDefined();
        expect(row?.sourceType).toBe(document.expected);
      }

      // Every requested type filters its own documents, in both the historic
      // three and the widened connector set.
      const expectedCounts: Record<string, number> = {
        github: 1,
        gitlab: 1,
        gitea: 1,
        "paperless-ngx": 1,
        upload: 2,
        api: 1,
        immich: 1,
      };
      for (const [sourceType, count] of Object.entries(expectedCounts)) {
        const filtered = listScopeDocuments(engine.db, scopeId, { sourceType });
        expect(filtered.total).toBe(count);
        for (const row of filtered.documents) {
          expect(row.sourceType).toBe(sourceType);
        }
      }

      // Case-insensitive request, and an unknown type yields an honest empty
      // page instead of silently ignoring the filter.
      expect(listScopeDocuments(engine.db, scopeId, { sourceType: "GitLab" }).total).toBe(1);
      expect(listScopeDocuments(engine.db, scopeId, { sourceType: "forgejo" }).total).toBe(0);
      // The filter composes with search and paging.
      const searched = listScopeDocuments(engine.db, scopeId, { sourceType: "upload", query: "leave" });
      expect(searched.total).toBe(1);
      expect(searched.documents[0]?.filename).toBe("leave.md");
    } finally {
      engine.close();
    }
  });

  // Live regression: `/ui` sends `?sourceType=all` for its unfiltered Documents
  // tab. Binding that literal produced `WHERE sourceType = 'all'` and an empty
  // page; `all` / `*` / empty must mean "no filter", like `enrichment: "all"`.
  test("treats `all`, `*` and empty sourceType as unfiltered", () => {
    const { engine, scopeId } = setup("documents-sentinel");
    try {
      DOCUMENTS.forEach((document, index) => {
        insertDocument(engine, scopeId, index, document.uri, document.sourceClass);
      });

      for (const sourceType of ["all", "ALL", "*", "", "  "]) {
        const listed = listScopeDocuments(engine.db, scopeId, { sourceType });
        expect(listed.total).toBe(DOCUMENTS.length);
        expect(listed.documents).toHaveLength(DOCUMENTS.length);
        for (const document of DOCUMENTS) {
          expect(listed.documents.some((entry) => entry.sourceUri === document.uri)).toBe(true);
        }
      }

      // Still composes with the other filters.
      const withQuery = listScopeDocuments(engine.db, scopeId, { sourceType: "all", query: "leave" });
      expect(withQuery.total).toBe(1);
      expect(withQuery.documents[0]?.filename).toBe("leave.md");
    } finally {
      engine.close();
    }
  });
});
