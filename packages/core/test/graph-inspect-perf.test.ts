/**
 * graphInspect() performance + off-thread worker hooks.
 *
 * Pins three contracts on the 13.76 GB production-corpus shape:
 *  1. `planFullGraphInspect` + `materializeFullGraphInspect` (and the pure
 *     `buildGraphInspectResponseFromRawRows` helper usable inside the
 *     cold-reader worker) reproduce `graphInspect(scopeId)` byte-for-byte,
 *     including communities, tombstones, derivations, retracted/superseded
 *     beliefs, and NULL/empty `source_uri` evidence;
 *  2. the contested projection only loads the contested belief rows (an
 *     indexed `idx_beliefs_scope_status` seek), never all live beliefs;
 *  3. `stats.documents` stays semantically identical to
 *     `countCanonicalScopeDocuments` on the NULL/empty/expired edge rows.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  buildGraphInspectResponseFromRawRows,
  generateKeypair,
  openDatabase,
  readScopeDocumentsCoverage,
  type DatabaseHandle,
  type SqlValue,
  type Statement,
} from "../src/index.ts";
import { countCanonicalScopeDocuments } from "../src/graph-queries.ts";

const NOW = Date.UTC(2025, 0, 1);

async function buildParityFixture(): Promise<{
  engine: CortexEngine;
  scopeId: string;
  contestedIds: string[];
  acceptedId: string;
  supersededId: string;
  retractedId: string;
}> {
  const engine = new CortexEngine();
  const human = generateKeypair("human:graph-inspect-perf", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "graph-inspect-perf", kind: "private" }, human);
  const scopeId = scope.id;

  const docs = [
    "Aurora Payment Service\nAurora Payment Service handles settlement batches in Frankfurt for Aurora Payment Service clients.",
    "Aurora Payment Service\nAurora Payment Service reports quarterly telemetry from the Frankfurt replica.",
    "Aurora Payment Service\nAurora Payment Service coordinates settlement reviews with auditors in Frankfurt.",
    "Baltic Steel Works\nBaltic Steel Works supplies furnace casings from Gdansk for Baltic Steel Works plants.",
    "Baltic Steel Works\nBaltic Steel Works ships castings every quarter from Gdansk.",
    "Baltic Steel Works\nBaltic Steel Works maintains foundry telemetry across Gdansk.",
  ];
  const evidence: string[] = [];
  for (let index = 0; index < docs.length; index += 1) {
    const record = await engine.recordEvidence(
      {
        scopeId,
        content: docs[index] as string,
        sourceUri: `upload://graph-inspect/doc-${index}.md`,
        sourceClass: "upload",
        assertedBy: human.principalId,
        cryptoShred: false,
      },
      human,
    );
    evidence.push(record.id);
  }
  // NULL and empty source_uri rows: `countCanonicalScopeDocuments` excludes
  // them, while document coverage folds them to `evidence://<id>`.
  const evNull = await engine.recordEvidence(
    {
      scopeId,
      content: "Loose note without a source URI about settlement annexes.",
      sourceClass: "note",
      assertedBy: human.principalId,
      cryptoShred: false,
    },
    human,
  );
  const evEmpty = await engine.recordEvidence(
    {
      scopeId,
      content: "Loose note with an empty source URI about foundry annexes.",
      sourceUri: "",
      sourceClass: "note",
      assertedBy: human.principalId,
      cryptoShred: false,
    },
    human,
  );
  // An active row with an expiry boundary: still counted by
  // countCanonicalScopeDocuments, excluded by the document coverage snapshot.
  const evExpiredActive = await engine.recordEvidence(
    {
      scopeId,
      content: "Active row carrying an expiry boundary about settlement reviews.",
      sourceUri: "upload://graph-inspect/expired-active.md",
      sourceClass: "upload",
      assertedBy: human.principalId,
      cryptoShred: false,
    },
    human,
  );
  engine.db
    .prepare("UPDATE evidence SET expired_at = ? WHERE id = ?")
    .run(NOW + 10_000, evExpiredActive.id);

  // Non-contested belief with curated entities, a relation and derivations.
  const accepted = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "aurora.settlement#location",
      content: "Aurora Payment Service handles settlement batches in Frankfurt.",
      derivedFrom: [evidence[0] as string],
      entities: [
        { name: "Aurora Payment Service", kind: "organization" },
        { name: "Frankfurt", kind: "place" },
      ],
      relations: [
        { from: "Aurora Payment Service", to: "Frankfurt", predicate: "operates_in", weight: 2 },
      ],
      metadata: { source: "graph-inspect-perf" },
      validAt: NOW,
    },
    human,
  );

  // Contested pair (both rows standing='contested').
  const contestA = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "baltic.furnace#supplier",
      content: "Baltic Steel Works supplies furnace casings from Gdansk.",
      derivedFrom: [evidence[3] as string],
      metadata: { side: "a" },
      validAt: NOW,
    },
    human,
  );
  const contestB = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "baltic.furnace#supplier",
      content: "Baltic Steel Works supplies furnace casings from Riga instead.",
      derivedFrom: [evidence[4] as string],
      metadata: { side: "b" },
      operation: "contest",
      validAt: NOW + 1_000,
    },
    human,
  );

  // Superseded chain: the first row ends standing='superseded'.
  const superseded = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "kestrel.bank#status",
      content: "Kestrel Bank reports settlement status yellow.",
      derivedFrom: [evidence[5] as string],
      validAt: NOW,
    },
    human,
  );
  await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "kestrel.bank#status",
      content: "Kestrel Bank reports settlement status green.",
      derivedFrom: [evidence[5] as string],
      operation: "supersede",
      validAt: NOW + 5_000,
    },
    human,
  );

  // Retracted belief + tombstone rows via forget().
  const retracted = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "lumen.archive#retired",
      content: "Lumen Archive retired its legacy catalog in 2024.",
      derivedFrom: [evidence[1] as string],
      validAt: NOW,
    },
    human,
  );
  engine.forget({ scopeId, beliefId: retracted.id, reason: "graph-inspect-perf retraction" }, human);

  return {
    engine,
    scopeId,
    contestedIds: [contestA.id, contestB.id],
    acceptedId: accepted.id,
    supersededId: superseded.id,
    retractedId: retracted.id,
  };
}

function executePlanQueries(
  db: DatabaseHandle,
  queries: ReadonlyArray<{ id: string; sql: string; params: SqlValue[] }>,
): Map<string, Record<string, unknown>[]> {
  const byId = new Map<string, Record<string, unknown>[]>();
  for (const query of queries) {
    byId.set(query.id, db.prepare(query.sql).all<Record<string, unknown>>(...query.params));
  }
  return byId;
}

function rawRowsFromQueries(byId: Map<string, Record<string, unknown>[]>) {
  const entities = (byId.get("entities") ?? []) as never[];
  const contestedRows = (byId.get("contested") ?? []) as never[];
  const counts = byId.get("stats_counts")?.[0] ?? {};
  const documents = Number(byId.get("stats_documents")?.[0]?.n ?? 0);
  const autoEntities = Number(byId.get("stats_auto_entities")?.[0]?.n ?? 0);
  return {
    entities,
    contested: contestedRows,
    stats: {
      counts: {
        evidence: Number(counts.evidence ?? 0),
        beliefs: Number(counts.beliefs ?? 0),
        entities: Number(counts.entities ?? 0),
        relations: Number(counts.relations ?? 0),
        auto_entity_links: Number(counts.auto_entity_links ?? 0),
        tombstones: Number(counts.tombstones ?? 0),
        derivations: Number(counts.derivations ?? 0),
      },
      documents,
      autoEntities,
    },
  } as Parameters<CortexEngine["materializeFullGraphInspect"]>[1];
}

describe("graphInspect optimization and worker hooks", () => {
  test("plan + materialize + pure worker helper match graphInspect byte-for-byte", async () => {
    const fixture = await buildParityFixture();
    const { engine, scopeId } = fixture;
    try {
      // `planFullGraphInspect` computes the community slice cold on this first
      // call; `graphInspect` then reuses the same memoized view.
      const plan = engine.planFullGraphInspect(scopeId);
      expect(plan.scopeId).toBe(scopeId);
      expect(plan.queries.map((query) => query.id)).toEqual([
        "entities",
        "contested",
        "stats_counts",
        "stats_documents",
        "stats_auto_entities",
      ]);
      for (const query of plan.queries) {
        expect(query.params.length).toBeGreaterThan(0);
        expect(query.params.every((param) => param === scopeId)).toBe(true);
      }

      const byId = executePlanQueries(engine.db, plan.queries);
      const rows = rawRowsFromQueries(byId);

      const communitiesInfo = {
        communitiesCount: plan.communitiesCount,
        ...(plan.communities ? { communities: plan.communities } : {}),
      };
      const materialized = engine.materializeFullGraphInspect(
        plan.scopeId,
        rows,
        communitiesInfo,
      );
      const direct = engine.graphInspect(scopeId);

      // Exact byte-for-byte JSON equality (key order included).
      expect(JSON.stringify(materialized)).toBe(JSON.stringify(direct));
      expect(materialized).toEqual(direct);

      // The pure helper is worker-usable: evaluate its own source in an
      // isolated scope (no module bindings) and compare the serialized payload.
      const response = buildGraphInspectResponseFromRawRows(plan.scopeId, rows, communitiesInfo);
      expect(JSON.stringify(response)).toBe(JSON.stringify({ success: true, ...direct }));
      const isolatedFactory = new Function(
        `return (${buildGraphInspectResponseFromRawRows.toString()});`,
      );
      const isolated = isolatedFactory() as typeof buildGraphInspectResponseFromRawRows;
      expect(JSON.stringify(isolated(plan.scopeId, rows, plan))).toBe(
        JSON.stringify({ success: true, ...direct }),
      );

      // Fixture coverage: contested only, retracted/superseded excluded,
      // communities + tombstones + derivations present.
      expect(direct.contested.map((belief) => belief.id).sort()).toEqual(
        [...fixture.contestedIds].sort(),
      );
      expect(direct.contested).toHaveLength(2);
      expect(direct.stats.entities).toBeGreaterThan(0);
      expect(direct.stats.relations).toBeGreaterThan(0);
      expect(direct.stats.autoEntityLinks).toBeGreaterThan(0);
      expect(direct.stats.autoEntities).toBeGreaterThan(0);
      expect(direct.stats.tombstones).toBeGreaterThan(0);
      expect(direct.stats.derivations).toBeGreaterThan(0);
      expect(direct.stats.communities).toBeGreaterThan(0);
      expect(direct.communities?.length).toBeGreaterThan(0);
      expect(direct.entities.some((entity) => entity.kind === "organization")).toBe(true);

      // Edge-case document count: canonical active non-empty source_uri rows
      // (including the expired-active row) — NOT coverage.totalDocuments.
      expect(direct.stats.documents).toBe(countCanonicalScopeDocuments(engine.db, scopeId));
      expect(direct.stats.documents).toBe(7);
      expect(readScopeDocumentsCoverage(engine.db, scopeId).totalDocuments).toBe(8);
      const uriCounts = engine.db
        .prepare(
          "SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ? AND (source_uri IS NULL OR source_uri = '')",
        )
        .get<{ n: number }>(scopeId);
      expect(Number(uriCounts?.n ?? 0)).toBe(2);

      // Overlay parity: stored community title/summary applies identically to
      // graphInspect and the plan/materialize path.
      const detected = direct.communities?.[0];
      expect(detected).toBeDefined();
      if (detected) {
        engine.enrichmentStore.upsertCommunitySummary({
          scopeId,
          communityId: detected.id,
          title: "Settlement & Foundry",
          summary: "Teams coordinating settlement telemetry and foundry supply.",
          entityNames: detected.entityNames,
          evidenceIds: detected.evidenceIds,
          size: detected.size,
          cohesion: detected.cohesion,
          modelId: "test:graph-inspect-perf",
        });
        const overlaidPlan = engine.planFullGraphInspect(scopeId);
        const overlaidRows = rawRowsFromQueries(executePlanQueries(engine.db, overlaidPlan.queries));
        const overlaidMaterialized = engine.materializeFullGraphInspect(
          overlaidPlan.scopeId,
          overlaidRows,
          overlaidPlan,
        );
        const overlaidDirect = engine.graphInspect(scopeId);
        expect(JSON.stringify(overlaidMaterialized)).toBe(JSON.stringify(overlaidDirect));
        expect(
          overlaidMaterialized.communities?.find((entry) => entry.id === detected.id)?.label,
        ).toBe("Settlement & Foundry");
      }
    } finally {
      engine.close();
    }
  });

  test("graphInspect materializes only the contested beliefs (5 of 10,005)", async () => {
    const inner = openDatabase();
    const loads: Array<{ sql: string; rows: number }> = [];
    let recording = false;
    const wrapped: DatabaseHandle = {
      driver: inner.driver,
      path: inner.path,
      exec: (sql) => inner.exec(sql),
      transaction: (fn) => inner.transaction(fn),
      close: () => inner.close(),
      prepare(sql: string): Statement {
        const stmt = inner.prepare(sql);
        const selectsBeliefs = /\bFROM\s+beliefs\b/iu.test(sql);
        return {
          run: (...params) => stmt.run(...params),
          get: <T = Record<string, unknown>>(...params: SqlValue[]) => stmt.get<T>(...params),
          all: <T = Record<string, unknown>>(...params: SqlValue[]) => {
            const rows = stmt.all<T>(...params);
            if (recording && selectsBeliefs) loads.push({ sql, rows: rows.length });
            return rows;
          },
          finalize: () => stmt.finalize(),
        };
      },
    };
    const engine = new CortexEngine({ db: wrapped });
    try {
      const human = generateKeypair("human:graph-inspect-scan", "human");
      engine.registerPrincipal(human);
      const scope = engine.createScope({ name: "graph-inspect-scan", kind: "private" }, human);
      const scopeId = scope.id;
      const insert = inner.prepare(
        `INSERT INTO beliefs
          (id, scope_id, kind, claim_key, content, content_hash, normalized_content,
           normalized_claim, integrity, standing, author_principal_id, owner_principal_id,
           recorded_at, payload_hash, signature, seq)
         VALUES (?, ?, 'fact', ?, ?, ?, ?, ?, 'verified_internal', ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertMany = (count: number, standing: "accepted" | "contested", offset: number) => {
        for (let index = 0; index < count; index += 1) {
          const n = offset + index;
          const id = standing === "contested" ? `bel_contested_${index}` : `bel_accepted_${n}`;
          const claimKey = standing === "contested" ? `contested.claim.${index}` : `accepted.claim.${n}`;
          const content = `${standing} belief content ${n}`;
          insert.run(
            id,
            scopeId,
            claimKey,
            content,
            `hash-${n}`,
            content.toLowerCase(),
            claimKey,
            standing,
            human.principalId,
            human.principalId,
            NOW,
            `payload-${n}`,
            `signature-${n}`,
            n + 1,
          );
        }
      };
      inner.transaction(() => {
        insertMany(10_000, "accepted", 0);
        insertMany(5, "contested", 10_000);
      });

      loads.length = 0;
      recording = true;
      const result = engine.graphInspect(scopeId);
      recording = false;

      expect(result.stats.beliefs).toBe(10_005);
      expect(result.contested).toHaveLength(5);
      expect(result.contested.map((belief) => belief.id)).toEqual([
        "bel_contested_0",
        "bel_contested_1",
        "bel_contested_2",
        "bel_contested_3",
        "bel_contested_4",
      ]);

      // `listBeliefs(...).filter(...)` loaded 10,005 belief rows; the targeted
      // query loads exactly the 5 contested rows and nothing else.
      expect(loads).toHaveLength(1);
      expect(loads[0]?.rows).toBe(5);
      expect(loads[0]?.sql).toContain("standing = 'contested'");
      expect(loads.reduce((sum, load) => sum + load.rows, 0)).toBe(5);

      // The contested query is an index seek on idx_beliefs_scope_status, not
      // a full scan of the scope's 10,005 beliefs.
      const planRows = inner
        .prepare(
          `EXPLAIN QUERY PLAN ${loads[0]?.sql ?? ""}`,
        )
        .all<{ detail: string }>(scopeId);
      const details = planRows.map((row) => row.detail).join(" | ");
      expect(details).toMatch(/USING INDEX idx_beliefs_scope_status/i);
      expect(details).not.toMatch(/SCAN beliefs/i);

      // plan/materialize parity also holds on the 10k-belief scope.
      const plan = engine.planFullGraphInspect(scopeId);
      const rows = rawRowsFromQueries(executePlanQueries(inner, plan.queries));
      const materialized = engine.materializeFullGraphInspect(plan.scopeId, rows, plan);
      expect(JSON.stringify(materialized)).toBe(JSON.stringify(result));
    } finally {
      engine.close();
    }
  });
});
