/**
 * Wave 12 — the visible knowledge graph built from the zero-LLM Auto-KG layer.
 *
 * `recordEvidenceBatch()` only fills the derived `auto_entity_links` PPR
 * layer, so `/v1/graph` reports `entities: 0`. `promoteAutoGraph()` lifts the
 * head of that distribution into the curated `entities` / `relations` tables.
 * Every assertion is black-box over the public engine API.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from "../src/index.ts";

const FTS_ONLY = { embedderId: "test:fts-only" };
const DOC_COUNT = 20;

/** Three recurring entities, each document mentions all of them. */
function docText(index: number): string {
  return [
    "# Aurora payment service",
    `Aurora payment service settles ledger batch ${index} in Frankfurt on PostgreSQL 17.`,
    `Frankfurt runs the Aurora payment service replica; PostgreSQL 17 keeps the ledger local.`,
  ].join("\n");
}

async function seed(): Promise<{
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
  evidenceIds: string[];
}> {
  const engine = new CortexEngine();
  const human = generateKeypair("human:wave12-curator", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "wave12", kind: "private" }, human);
  const batch = await engine.recordEvidenceBatch(
    Array.from({ length: DOC_COUNT }, (_, index) => ({
      scopeId: scope.id,
      content: docText(index),
      sourceClass: "test",
      assertedBy: human.principalId,
      cryptoShred: false,
    })),
    human,
  );
  expect(batch.records.length).toBe(DOC_COUNT);
  return {
    engine,
    human,
    scopeId: scope.id,
    evidenceIds: batch.records.map((record) => record.id),
  };
}

describe("promoteAutoGraph", () => {
  test("turns Auto-KG entities into a visible, queryable graph", async () => {
    const { engine, human, scopeId } = await seed();
    try {
      const before = engine.graphInspect(scopeId);
      expect(before.stats.entities).toBe(0);
      expect(before.stats.relations).toBe(0);
      expect(before.stats.autoEntities).toBeGreaterThan(0);

      const result = engine.promoteAutoGraph(scopeId);
      expect(result.entities).toBeGreaterThan(0);
      expect(result.relations).toBeGreaterThanOrEqual(0);
      expect(result.entitiesScanned).toBeGreaterThanOrEqual(3);
      expect(result.elapsedMs).toBeGreaterThanOrEqual(0);

      const after = engine.graphInspect(scopeId);
      expect(after.stats.entities).toBeGreaterThan(0);
      expect(after.stats.relations).toBeGreaterThan(0);

      const auto = after.entities.filter((entity) => entity.kind === "auto");
      expect(auto.length).toBeGreaterThanOrEqual(3);
      for (const entity of auto) {
        expect(entity.id.startsWith("ent_auto_")).toBe(true);
        expect(entity.createdBy).toBe("system:auto-kg");
      }
      expect(after.entities.map((entity) => entity.normalizedName)).toContain(
        "aurora payment service",
      );

      // Neighborhood expansion follows co_occurs edges and evidence mentions.
      const focus = engine.graphInspect(scopeId, { entity: "Aurora payment service", depth: 1 });
      expect(focus.neighborhood).toBeDefined();
      expect(focus.neighborhood?.relationIds.length ?? 0).toBeGreaterThan(0);

      // Recall still works with the promoted graph in place.
      const recalled = await engine.recall({
        scopeId,
        query: "Aurora payment service Frankfurt",
        k: 5,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(recalled.status).toBe("ok");
      expect(recalled.items.length).toBeGreaterThan(0);
      expect(human.principalId).toBe("human:wave12-curator");
    } finally {
      engine.close();
    }
  });

  test("is idempotent: a second build inserts nothing new", async () => {
    const { engine, scopeId } = await seed();
    try {
      const first = engine.promoteAutoGraph(scopeId);
      expect(first.entities).toBeGreaterThan(0);
      const afterFirst = engine.graphInspect(scopeId);
      const firstStats = afterFirst.stats;

      const second = engine.promoteAutoGraph(scopeId);
      expect(second.entities).toBe(0);
      expect(second.relations).toBe(0);
      expect(second.entitiesScanned).toBe(first.entitiesScanned);

      const afterSecond = engine.graphInspect(scopeId);
      expect(afterSecond.stats.entities).toBe(firstStats.entities);
      expect(afterSecond.stats.relations).toBe(firstStats.relations);
      expect(afterSecond.entities.filter((entity) => entity.kind === "auto").length).toBe(
        firstStats.entities,
      );
    } finally {
      engine.close();
    }
  });

  test("keeps parser debris out of the visible graph", async () => {
    const engine = new CortexEngine();
    const human = generateKeypair("human:wave12-quality", "human");
    engine.registerPrincipal(human);
    try {
      const scope = engine.createScope({ name: "wave12-quality", kind: "private" }, human);
      const debris = "0'0.)*-'- )/ -) 2*-&";
      await engine.recordEvidenceBatch(
        Array.from({ length: 5 }, (_, index) => ({
          scopeId: scope.id,
          content: `# ${debris}\nAurora payment service settles ledger batch ${index} in Frankfurt on PostgreSQL 17.\n${debris}`,
          sourceClass: "test",
          assertedBy: human.principalId,
          cryptoShred: false,
        })),
        human,
      );
      engine.promoteAutoGraph(scope.id);
      const names = engine.graphInspect(scope.id).entities.map((entity) => entity.normalizedName);
      expect(names).not.toContain(debris);
      expect(names.length).toBeGreaterThan(0);
    } finally {
      engine.close();
    }
  });

  test("a smaller head prunes stale auto entities and their relations", async () => {    const { engine, scopeId } = await seed();
    try {
      const full = engine.promoteAutoGraph(scopeId, { maxEntities: 10, maxRelations: 100 });
      expect(full.entities).toBeGreaterThanOrEqual(3);
      const before = engine.graphInspect(scopeId).stats;
      expect(before.entities).toBeGreaterThanOrEqual(3);

      const pruned = engine.promoteAutoGraph(scopeId, { maxEntities: 2, maxRelations: 100 });
      expect(pruned.entities).toBeLessThanOrEqual(0);
      const after = engine.graphInspect(scopeId).stats;
      expect(after.entities).toBe(2);
      expect(after.relations).toBeLessThanOrEqual(1);

      // The relation cap is a total, not a per-build insert budget.
      engine.promoteAutoGraph(scopeId, { maxEntities: 10, maxRelations: 2, minCooccurrence: 1 });
      const capped = engine.graphInspect(scopeId).stats;
      expect(capped.relations).toBe(2);
    } finally {
      engine.close();
    }
  });

  test("preserveHead keeps an explicitly grown head across a default promotion", async () => {
    const { engine, scopeId } = await seed();
    try {
      engine.promoteAutoGraph(scopeId, { maxEntities: 10, maxRelations: 100, minCooccurrence: 1 });
      const before = engine.graphInspect(scopeId).stats;
      expect(before.entities).toBeGreaterThan(0);

      engine.promoteAutoGraph(scopeId, { preserveHead: true });
      const after = engine.graphInspect(scopeId).stats;
      expect(after.entities).toBe(before.entities);
      expect(after.relations).toBe(before.relations);
    } finally {
      engine.close();
    }
  });

  test("communityStats reports the size distribution of one partition", async () => {
    const { engine, scopeId } = await seed();
    try {
      engine.promoteAutoGraph(scopeId);
      const stats = engine.communityStats(scopeId, [2, 3, 10]);
      expect(stats.total).toBeGreaterThan(0);
      expect(stats.thresholds.map((entry) => entry.minSize)).toEqual([2, 3, 10]);
      expect(stats.thresholds[0]?.communities).toBe(stats.total);
      expect(stats.thresholds[2]?.communities).toBeLessThanOrEqual(stats.total);
      expect(stats.largest.length).toBeGreaterThan(0);
      expect(stats.largest[0]?.size).toBeGreaterThan(0);
    } finally {
      engine.close();
    }
  });

  test("promotes the same entity names independently per scope", async () => {
    const { engine, human, scopeId } = await seed();
    try {
      const other = engine.createScope({ name: "wave12-other", kind: "private" }, human);
      await engine.recordEvidenceBatch(
        Array.from({ length: 4 }, (_, index) => ({
          scopeId: other.id,
          content: docText(index),
          sourceClass: "test",
          assertedBy: human.principalId,
          cryptoShred: false,
        })),
        human,
      );

      const firstScope = engine.promoteAutoGraph(scopeId);
      const secondScope = engine.promoteAutoGraph(other.id);
      expect(firstScope.entities).toBeGreaterThan(0);
      expect(secondScope.entities).toBeGreaterThan(0);

      const a = engine.graphInspect(scopeId);
      const b = engine.graphInspect(other.id);
      expect(a.stats.entities).toBeGreaterThan(0);
      expect(b.stats.entities).toBeGreaterThan(0);
      const idsA = new Set(a.entities.map((entity) => entity.id));
      const overlap = b.entities.filter((entity) => idsA.has(entity.id));
      expect(overlap.length).toBe(0);
    } finally {
      engine.close();
    }
  });

  test("promoted entities survive forget() and a full rebuild does not crash", async () => {
    const { engine, human, scopeId, evidenceIds } = await seed();
    try {
      engine.promoteAutoGraph(scopeId);
      const promoted = engine.graphInspect(scopeId);
      expect(promoted.stats.entities).toBeGreaterThan(0);

      const target = evidenceIds[0] as string;
      const forget = engine.forget(
        { scopeId, evidenceId: target, reason: "wave12 test", cryptoShred: false },
        human,
      );
      expect(forget.retractedEvidenceIds).toContain(target);

      const afterForget = engine.graphInspect(scopeId);
      expect(afterForget.stats.entities).toBe(promoted.stats.entities);
      expect(afterForget.stats.entities).toBeGreaterThan(0);

      const rebuilt = await engine.rebuildFromEvidence(scopeId, human);
      expect(rebuilt.scopeId).toBe(scopeId);
      expect(rebuilt.evidenceIndexed).toBe(DOC_COUNT - 1);

      const afterRebuild = engine.graphInspect(scopeId);
      expect(afterRebuild.stats.entities).toBeGreaterThan(0);

      // The derived layer was re-populated, so a rebuild of the visible graph
      // still reports the surviving entities as already promoted.
      const again = engine.promoteAutoGraph(scopeId);
      expect(again.entities).toBe(0);
    } finally {
      engine.close();
    }
  });
});
