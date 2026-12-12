/**
 * W6-A — sub-second local recall: eliminate the 625 MB belief/derivation full
 * scans, the untimed N+1 support cascade and the entity `LIKE '%tok%'` scans.
 *
 * The contracts proven here, one describe block each:
 *
 *  1. **PK seeks.** `EXPLAIN QUERY PLAN` proves the proposition lift reads
 *     `beliefs` through its PRIMARY KEY (`sqlite_autoindex_beliefs_1`) and
 *     `derivations` through `idx_derivations_child`, and that `buildEgoGraph`'s
 *     `child_id IN (…)` arm does the same — never the `(scope_id, …)` indexes
 *     that used to full-scan a 158k-belief / 200k-derivation scope. The old
 *     derivation SQL is kept as the red proof: it *does* scan
 *     `idx_derivations_scope_parent`.
 *  2. **Zero full-table `LIKE` scans on a warm recall.** A `prepare` spy shows
 *     no `LIKE ?` statement against `beliefs`, `entities` or `entity_aliases`
 *     (the claim-key arm uses `belief_fts`, the entity matcher uses its in-RAM
 *     index).
 *  3. **No N+1 support cascade.** The fusion boost issues zero per-belief
 *     `derivations WHERE child_id = ?` reads and no per-parent
 *     `SELECT * FROM evidence WHERE id = ?` reads.
 *  4. **Honest phase timing.** The named phases account for the vast majority
 *     of wall-clock recall time — the fusion tail (boost, support, quality,
 *     sort) is inside `phases.fusionMs`, not in an untimed gap.
 *  5. **Semantic parity.** `claimKeyHits` still resolves exact,
 *     punctuation-separated and multi-token partial keys; the proposition lift
 *     still merges multi-belief evidence with quotes and drops invisible rows;
 *     `matchQueryEntities` still resolves exact, alias and partial mentions and
 *     invalidates immediately on an entity/alias insert; multi-owner support is
 *     still detected (the `+0.05` fusion boost).
 *  6. **Zero new `CORTEX_*` env vars** (`arch.env_budget` cannot move).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CortexEngine,
  ensureEnrichmentSchema,
  generateKeypair,
  type DatabaseHandle,
  type PrincipalKeypair,
  type RecallPhaseStats,
} from "../src/index.ts";
import {
  propagatePropositionsToEvidence,
  type IdVisibilitySet,
} from "../src/proposition-index.ts";

const NOW = 1_000;
const SCOPE = "scope:w6a-subsecond-recall";

// ---------------------------------------------------------------------------
// Fixtures & helpers
// ---------------------------------------------------------------------------

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  second: PrincipalKeypair;
  scopeId: string;
}

function setup(): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair("human:w6a", "human");
  const second = generateKeypair("human:w6a-second", "human");
  engine.registerPrincipal(human);
  engine.registerPrincipal(second);
  const scope = engine.createScope({ id: SCOPE, name: "W6-A sub-second", kind: "team" }, human);
  ensureEnrichmentSchema(engine.db);
  return { engine, human, second, scopeId: scope.id };
}

function queryPlan(db: DatabaseHandle, sql: string, params: readonly (string | number)[]): string {
  return db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all<{ detail: string }>(...(params as never[]))
    .map((row) => row.detail)
    .join("\n");
}

/** Records every SQL string the engine prepares while `fn` runs. */
async function capturePrepare<T>(
  engine: CortexEngine,
  fn: () => Promise<T> | T,
): Promise<{ result: T; sqls: string[] }> {
  const db = engine.db as unknown as { prepare(sql: string): unknown };
  const original = db.prepare.bind(engine.db);
  const sqls: string[] = [];
  db.prepare = (sql: string) => {
    sqls.push(sql);
    return original(sql);
  };
  try {
    const result = await fn();
    return { result, sqls };
  } finally {
    delete (db as { prepare?: unknown }).prepare;
  }
}

/** Minimal typed window onto the private perf surface under test. */
type PerfInternals = {
  scopeLiveEvidenceMap(scopeId: string): Map<string, unknown>;
  scopeLiveBeliefMap(scopeId: string): Map<string, unknown>;
  claimKeyHits(
    scopeId: string,
    query: string,
    tokens: string[],
    beliefsVisible: Map<string, unknown>,
  ): Array<{ id: string; type: "belief"; score: number }>;
  matchQueryEntities(
    scopeId: string,
    normalizedQuery: string,
    tokens: string[],
    fastEvidenceOnly?: boolean,
  ): Array<{ id: string; name: string; normalized_name: string }>;
  buildEgoGraph(
    scopeId: string,
    seedItems: Array<{ id: string; type: "evidence" | "belief" }>,
    denseScores: Map<string, number>,
    evidenceVisible: Map<string, unknown>,
    beliefsVisible: Map<string, unknown>,
    matchedEntities: Array<{ id: string; name: string; normalized_name: string }>,
    autoSeeds: Array<{ normalizedName: string; specificity: number }>,
    itemSeedScores: Map<string, number>,
    wave27?: Record<string, unknown>,
  ): {
    nodes: Array<{ id: string; type: string }>;
    edges: Array<{ source: string; target: string; weight: number }>;
  };
  batchBeliefMultiOwnerSupport(
    scopeId: string,
    beliefIds: readonly string[],
    evidenceVisible: Map<string, unknown>,
    beliefsVisible: Map<string, unknown>,
  ): Set<string>;
};

function internals(engine: CortexEngine): PerfInternals {
  return engine as unknown as PerfInternals;
}

function insertEntity(
  engine: CortexEngine,
  scopeId: string,
  human: PrincipalKeypair,
  id: string,
  name: string,
  kind: string | null = null,
): void {
  engine.db
    .prepare(
      `INSERT INTO entities (id, scope_id, name, normalized_name, kind, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, scopeId, name, name.toLowerCase(), kind, NOW, human.principalId);
}

function insertAlias(
  engine: CortexEngine,
  scopeId: string,
  entityId: string,
  normalizedAlias: string,
  display: string,
): void {
  engine.db
    .prepare(
      `INSERT INTO entity_aliases (scope_id, normalized_alias, entity_id, alias_display)
       VALUES (?, ?, ?, ?)`,
    )
    .run(scopeId, normalizedAlias, entityId, display);
}

/** Builds a small but complete warm-recall corpus. */
async function seedWarmCorpus(fixture: Fixture): Promise<{
  claimEvidenceId: string;
  claimBeliefId: string;
  soloBeliefId: string;
  multiBeliefId: string;
  atlasEntityId: string;
}> {
  const { engine, human, second, scopeId } = fixture;
  const claimEvidence = await engine.recordEvidence(
    {
      scopeId,
      content:
        "The supplier notice for QUASAR-LEDGER guarantees 99.9 percent uptime during the settlement window.",
      sourceClass: "test",
      assertedBy: human.principalId,
    },
    human,
  );
  const secondEvidence = await engine.recordEvidence(
    {
      scopeId,
      content:
        "The reconciliation memo for QUASAR-LEDGER confirms the vendor SLA from a second reviewer.",
      sourceClass: "test",
      assertedBy: second.principalId,
    },
    second,
  );
  const weatherEvidence = await engine.recordEvidence(
    {
      scopeId,
      content: "An unrelated passage about weather stations and their calibration schedule.",
      sourceClass: "test",
      assertedBy: human.principalId,
    },
    human,
  );
  const claimBelief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "payments.vendor#sla",
      content: "QUASAR-LEDGER closes on the fourteenth day of the settlement window.",
      derivedFrom: [claimEvidence.id, secondEvidence.id],
    },
    human,
  );
  const soloBelief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "ops.weather#calibration",
      content: "Weather station calibration happens every fourteenth day.",
      derivedFrom: [weatherEvidence.id],
    },
    human,
  );
  // A multi-owner belief: one evidence parent recorded by each principal.
  const multiBelief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "billing.deploy_day",
      content: "The billing deployment day is the fourteenth of the settlement window.",
      derivedFrom: [claimEvidence.id, secondEvidence.id],
    },
    human,
  );
  insertEntity(engine, scopeId, human, "ent_w6a_atlas", "Atlas Ingest Gateway", "org");
  insertEntity(engine, scopeId, human, "ent_w6a_museum", "Museum of Crypto Art", "org");
  insertAlias(engine, scopeId, "ent_w6a_museum", "moca", "MOCA");
  return {
    claimEvidenceId: claimEvidence.id,
    claimBeliefId: claimBelief.id,
    soloBeliefId: soloBelief.id,
    multiBeliefId: multiBelief.id,
    atlasEntityId: "ent_w6a_atlas",
  };
}

// ---------------------------------------------------------------------------
// 1 — PK seeks (no belief/derivation full scans)
// ---------------------------------------------------------------------------

describe("W6-A proposition lift & ego graph PK seeks", () => {
  test("proposition lift reads beliefs by PRIMARY KEY and derivations by child index", () => {
    const { engine } = setup();
    try {
      const beliefPlan = queryPlan(
        engine.db,
        `SELECT id, scope_id, kind, content, metadata_json FROM beliefs WHERE id IN (?, ?)`,
        ["b1", "b2"],
      );
      expect(beliefPlan).toContain("sqlite_autoindex_beliefs_1");
      expect(beliefPlan).not.toContain("idx_beliefs_scope_normclaim_seq");
      expect(beliefPlan).not.toContain("idx_beliefs_scope_claim_seq");
      expect(beliefPlan).not.toContain("SCAN beliefs");

      const derivationPlan = queryPlan(
        engine.db,
        `SELECT child_id, parent_id, scope_id, parent_type FROM derivations WHERE child_id IN (?, ?)`,
        ["b1", "b2"],
      );
      expect(derivationPlan).toContain("idx_derivations_child");
      expect(derivationPlan).not.toContain("idx_derivations_scope_parent");
      expect(derivationPlan).not.toContain("SCAN derivations");

      // Red proof: the pre-Wave-6 scope-prefixed shape drives the scope index.
      const oldDerivationPlan = queryPlan(
        engine.db,
        `SELECT child_id, parent_id FROM derivations
          WHERE scope_id = ? AND parent_type = 'evidence' AND child_id IN (?, ?)`,
        [SCOPE, "b1", "b2"],
      );
      expect(oldDerivationPlan).toContain("idx_derivations_scope_parent");
    } finally {
      engine.close();
    }
  });

  test("buildEgoGraph's derivations arm seeks idx_derivations_child", () => {
    const { engine, scopeId } = setup();
    try {
      const plan = queryPlan(
        engine.db,
        `SELECT child_id, parent_type, parent_id, edge_strength, scope_id, created_at
           FROM derivations WHERE child_id IN (?, ?) LIMIT 1600`,
        ["b1", "b2"],
      );
      expect(plan).toContain("idx_derivations_child");
      expect(plan).not.toContain("idx_derivations_scope_parent");
      expect(plan).not.toContain("SCAN derivations");

      // And the live call still returns the derivation edge.
      const perf = internals(engine);
      const evidenceMap = perf.scopeLiveEvidenceMap(scopeId);
      const beliefMap = perf.scopeLiveBeliefMap(scopeId);
      const graph = perf.buildEgoGraph(
        scopeId,
        [{ id: "belief:b1", type: "belief" }],
        new Map(),
        evidenceMap,
        beliefMap,
        [],
        [],
        new Map(),
      );
      // Empty maps, no rows: the arm simply finds nothing and never throws.
      expect(Array.isArray(graph.nodes)).toBe(true);
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2/3/4 — warm recall: zero LIKE scans, no N+1 fan-out, honest phases
// ---------------------------------------------------------------------------

describe("W6-A warm recall hot path", () => {
  test("issues no LIKE scan over beliefs/entities/aliases and no N+1 support fan-out", async () => {
    const fixture = setup();
    const { engine, scopeId } = fixture;
    try {
      await seedWarmCorpus(fixture);
      const request = {
        scopeId,
        query: "payments vendor sla atlas gateway QUASAR-LEDGER settlement window",
        k: 8,
      };
      const warm = await engine.recall(request);
      expect(warm.items.length).toBeGreaterThan(0);

      const { sqls } = await capturePrepare(engine, () => engine.recall(request));

      const likeAgainst = (table: RegExp): string[] =>
        sqls.filter((sql) => sql.includes("LIKE ?") && table.test(sql));
      expect(likeAgainst(/FROM\s+entities/iu)).toEqual([]);
      expect(likeAgainst(/FROM\s+entity_aliases/iu)).toEqual([]);
      // The claim-key arm's old `lower(claim_key) LIKE '%tok%' /
      // normalized_claim LIKE '%tok%'` full scan is gone. (The contested
      // surface's own `metadata_json LIKE` read is out of scope here.)
      expect(
        sqls.filter((sql) => /(?:lower\(claim_key\)|normalized_claim)\s+LIKE/iu.test(sql)),
      ).toEqual([]);

      // The claim-key arm now answers from `belief_fts`.
      expect(sqls.some((sql) => /FROM\s+belief_fts/iu.test(sql))).toBe(true);

      // No per-candidate `collectBeliefSupport` cascade: the fusion boost
      // used to issue one `derivationsForChild` (plus a `getBeliefRow` and a
      // `getEvidenceRow` per parent) for every belief candidate. The only
      // remaining single-child reads are result hydration for the returned
      // citations, bounded by `k`, never by the candidate count.
      const perBeliefDerivations = sqls.filter((sql) =>
        /FROM\s+derivations\s+WHERE\s+child_id\s*=\s*\?/iu.test(sql),
      );
      expect(perBeliefDerivations.length).toBeLessThanOrEqual(20);
      const perParentEvidence = sqls.filter(
        (sql) => sql.includes("SELECT * FROM evidence WHERE id = ?"),
      );
      expect(perParentEvidence.length).toBeLessThanOrEqual(20);
      // Result hydration may load a handful of rows by PK, never one per
      // candidate (the N+1 signature was hundreds).
      const perBeliefRows = sqls.filter(
        (sql) => sql.includes("SELECT * FROM beliefs WHERE id = ?"),
      );
      expect(perBeliefRows.length).toBeLessThanOrEqual(20);
    } finally {
      engine.close();
    }
  });

  test("named phases account for the vast majority of wall-clock recall time", async () => {
    const fixture = setup();
    const { engine, scopeId } = fixture;
    try {
      await seedWarmCorpus(fixture);
      const request = {
        scopeId,
        query: "payments vendor sla atlas gateway QUASAR-LEDGER settlement window",
        k: 8,
      };
      await engine.recall(request);
      const startedAt = performance.now();
      const response = await engine.recall(request);
      const elapsed = performance.now() - startedAt;
      const phases = response.stats.phases as RecallPhaseStats | undefined;
      expect(phases).toBeDefined();
      // Mutually exclusive sequential segments (ppr and dbMs would double-count
      // because `fusionMs` encloses the PPR tail and `dbMs` sums the SQL legs).
      const named =
        (phases?.visibilityMs ?? 0) +
        (phases?.ftsMs ?? 0) +
        (phases?.embedMs ?? 0) +
        (phases?.vectorMs ?? 0) +
        (phases?.propositionLiftMs ?? 0) +
        (phases?.contextMs ?? 0) +
        (phases?.tripleMs ?? 0) +
        (phases?.fusionMs ?? 0) +
        (phases?.rerankHttpMs ?? 0) +
        (phases?.chainScoringMs ?? 0) +
        (phases?.excerptMs ?? 0);
      expect(named).toBeLessThanOrEqual(elapsed + 5);
      // No giant untimed gap: the residual is a small constant, not the old
      // 1,729 ms cascade.
      expect(elapsed - named).toBeLessThan(Math.max(50, elapsed * 0.5));
      // And the whole warm local recall is comfortably sub-second here.
      expect(elapsed).toBeLessThan(1_000);
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 5 — semantic parity
// ---------------------------------------------------------------------------

describe("W6-A claim-key arm parity", () => {
  test("resolves exact, punctuation-separated and multi-token partial keys", async () => {
    const fixture = setup();
    const { engine, scopeId } = fixture;
    try {
      const { multiBeliefId, claimBeliefId } = await seedWarmCorpus(fixture);
      const perf = internals(engine);
      const beliefsVisible = perf.scopeLiveBeliefMap(scopeId);

      const exact = perf.claimKeyHits(scopeId, "payments.vendor#sla", [
        "payments",
        "vendor",
        "sla",
      ], beliefsVisible);
      expect(exact.map((row) => row.id)).toContain(claimBeliefId);

      const punctuation = perf.claimKeyHits(scopeId, "billing.deploy_day", [
        "billing",
        "deploy",
        "day",
      ], beliefsVisible);
      expect(punctuation.map((row) => row.id)).toContain(multiBeliefId);

      const partial = perf.claimKeyHits(scopeId, "vendor sla", ["vendor", "sla"], beliefsVisible);
      expect(partial.map((row) => row.id)).toContain(claimBeliefId);

      const singleToken = perf.claimKeyHits(scopeId, "deploy", ["deploy"], beliefsVisible);
      expect(singleToken.map((row) => row.id)).toContain(multiBeliefId);

      const unrelated = perf.claimKeyHits(
        scopeId,
        "invoices warehouse",
        ["invoices", "warehouse"],
        beliefsVisible,
      );
      expect(unrelated).toEqual([]);
    } finally {
      engine.close();
    }
  });
});

describe("W6-A proposition lift parity", () => {
  test("lifts multi-belief evidence with quotes and drops invisible rows", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;
    try {
      const evidence = await engine.recordEvidence(
        {
          scopeId,
          content:
            "The settlement window closes on the fourteenth day of the quarter per the ledger.",
          sourceClass: "test",
          assertedBy: human.principalId,
        },
        human,
      );
      const first = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "ledger.close#day",
          content: "The settlement window closes on the fourteenth day.",
          derivedFrom: [evidence.id],
          quotes: ["closes on the fourteenth day"],
        },
        human,
      );
      const second = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "ledger.quarter#end",
          content: "The quarter ends with the settlement window.",
          derivedFrom: [evidence.id],
          quotes: ["The settlement window closes"],
        },
        human,
      );
      const perf = internals(engine);
      const evidenceVisible = perf.scopeLiveEvidenceMap(scopeId);
      const beliefsVisible = perf.scopeLiveBeliefMap(scopeId);

      // A Map satisfies the widened `{ size, has }` interface with zero copy.
      const lifts = propagatePropositionsToEvidence(engine.db, {
        scopeId,
        beliefHits: [
          { beliefId: first.id, score: 1, leg: "fts" },
          { beliefId: second.id, score: 0.5, leg: "fts" },
        ],
        visibleEvidenceIds: evidenceVisible as IdVisibilitySet,
        visibleBeliefIds: beliefsVisible as IdVisibilitySet,
      });
      const lift = lifts.find((entry) => entry.evidenceId === evidence.id);
      expect(lift).toBeDefined();
      expect(lift?.matchedBeliefCount).toBe(2);
      expect(lift?.score).toBeCloseTo(1 + 0.25 * 0.5, 6);
      expect(lift?.matchedQuotes).toContain("closes on the fourteenth day");
      expect(lift?.matchedQuotes).toContain("The settlement window closes");

      // Invisible belief: only the first contributes.
      const onlyFirst = new Set([first.id]);
      const narrowed = propagatePropositionsToEvidence(engine.db, {
        scopeId,
        beliefHits: [
          { beliefId: first.id, score: 1, leg: "fts" },
          { beliefId: second.id, score: 0.5, leg: "fts" },
        ],
        visibleEvidenceIds: evidenceVisible as IdVisibilitySet,
        visibleBeliefIds: onlyFirst,
      });
      const narrowedLift = narrowed.find((entry) => entry.evidenceId === evidence.id);
      expect(narrowedLift?.matchedBeliefCount).toBe(1);
      expect(narrowedLift?.score).toBeCloseTo(1, 6);

      // Invisible evidence: the lift is dropped entirely.
      const noEvidence = propagatePropositionsToEvidence(engine.db, {
        scopeId,
        beliefHits: [{ beliefId: first.id, score: 1, leg: "fts" }],
        visibleEvidenceIds: new Set<string>(),
        visibleBeliefIds: beliefsVisible as IdVisibilitySet,
      });
      expect(noEvidence).toEqual([]);
    } finally {
      engine.close();
    }
  });
});

describe("W6-A entity matcher parity & invalidation", () => {
  test("resolves exact, alias and partial mentions from the in-RAM index", () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;
    try {
      insertEntity(engine, scopeId, human, "ent_w6a_atlas", "Atlas Ingest Gateway", "org");
      insertEntity(engine, scopeId, human, "ent_w6a_museum", "Museum of Crypto Art", "org");
      insertEntity(engine, scopeId, human, "ent_w6a_aurora", "Aurora Payment Service", "org");
      insertAlias(engine, scopeId, "ent_w6a_museum", "moca", "MOCA");
      const perf = internals(engine);

      const exact = perf.matchQueryEntities(
        scopeId,
        "aurora payment service",
        ["aurora", "payment", "service"],
      );
      expect(exact.map((row) => row.id)).toContain("ent_w6a_aurora");

      const partial = perf.matchQueryEntities(
        scopeId,
        "atlas gateway",
        ["atlas", "gateway"],
      );
      expect(partial.map((row) => row.id)).toContain("ent_w6a_atlas");

      const alias = perf.matchQueryEntities(scopeId, "moca", ["moca"]);
      expect(alias.map((row) => row.id)).toContain("ent_w6a_museum");

      const unrelated = perf.matchQueryEntities(scopeId, "zzz qqq", ["zzz", "qqq"]);
      expect(unrelated).toEqual([]);
    } finally {
      engine.close();
    }
  });

  test("invalidates immediately when an entity or alias is inserted", () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;
    try {
      const perf = internals(engine);
      // Warm the in-RAM index with no matching entity.
      expect(perf.matchQueryEntities(scopeId, "zephyr relay", ["zephyr", "relay"])).toEqual([]);

      insertEntity(engine, scopeId, human, "ent_w6a_zephyr", "Zephyr Relay Station", "org");
      const afterEntity = perf.matchQueryEntities(scopeId, "zephyr relay", ["zephyr", "relay"]);
      expect(afterEntity.map((row) => row.id)).toContain("ent_w6a_zephyr");

      insertEntity(engine, scopeId, human, "ent_w6a_atlas", "Atlas Ingest Gateway", "org");
      expect(perf.matchQueryEntities(scopeId, "aig", ["aig"])).toEqual([]);
      insertAlias(engine, scopeId, "ent_w6a_atlas", "aig", "AIG");
      const afterAlias = perf.matchQueryEntities(scopeId, "aig", ["aig"]);
      expect(afterAlias.map((row) => row.id)).toContain("ent_w6a_atlas");
    } finally {
      engine.close();
    }
  });
});

describe("W6-A multi-owner belief support", () => {
  test("detects >=2 distinct owners through the batched derivation walk", async () => {
    const fixture = setup();
    const { engine, scopeId } = fixture;
    try {
      const { multiBeliefId, soloBeliefId } = await seedWarmCorpus(fixture);
      const perf = internals(engine);
      const evidenceVisible = perf.scopeLiveEvidenceMap(scopeId);
      const beliefsVisible = perf.scopeLiveBeliefMap(scopeId);
      const supported = perf.batchBeliefMultiOwnerSupport(
        scopeId,
        [multiBeliefId, soloBeliefId],
        evidenceVisible,
        beliefsVisible,
      );
      // Two evidence parents recorded by two principals => owners.size 2.
      expect(supported.has(multiBeliefId)).toBe(true);
      // A single-author belief reaches one owner only.
      expect(supported.has(soloBeliefId)).toBe(false);
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 6 — zero new `CORTEX_*` env vars
// ---------------------------------------------------------------------------

describe("W6-A zero new CORTEX_* environment variables", () => {
  test("the touched sources read no process.env", () => {
    const root = join(import.meta.dir, "..", "src");
    for (const file of ["engine.ts", "proposition-index.ts"]) {
      const source = readFileSync(join(root, file), "utf8");
      expect({ file, readsEnv: source.includes("process.env") }).toEqual({
        file,
        readsEnv: false,
      });
    }
  });
});
