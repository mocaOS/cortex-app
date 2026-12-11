/**
 * Wave 1B — multi-scope read projections.
 *
 * Black-box over a real `CortexEngine` (in-memory SQLite) with three scopes
 * (`scope:repo-a`, `scope:repo-b`, `scope:repo-c`) that deliberately share an
 * entity name (`"AuthService"`). The tests pin the four §4 projections of
 * `docs/v2/20-MULTI-SCOPE-SEARCH.md`:
 *
 * 1. `queryGraphCoreAcrossScopes` stamps `scopeId`, selects the global top
 *    `limit` nodes and keeps **only intra-scope edges** — the two `AuthService`
 *    nodes never become one connected component.
 * 2. `listScopeDocumentsAcrossScopes` merges, sorts, paginates and aggregates
 *    coverage over the merged scope set.
 * 3. `mergeEntityLookupsAcrossScopes` ranks exact names above substrings and
 *    stamps `scopeId` before capping.
 * 4. `mergeCommunitySearchesAcrossScopes` sorts by score/size and sums
 *    `totalCommunities` across scopes.
 */

import { describe, expect, test } from "bun:test";

import { normalizeValueText } from "../src/crypto.ts";
import { CortexEngine, generateKeypair, type PrincipalKeypair } from "../src/index.ts";
import { listScopeDocuments, queryGraphCore } from "../src/graph-queries.ts";
import {
  listScopeDocumentsAcrossScopes,
  mergeCommunitySearchesAcrossScopes,
  mergeEntityLookupsAcrossScopes,
  queryGraphCoreAcrossScopes,
} from "../src/multi-scope-queries.ts";
import type { CommunitySearchHit, EntityLookupMatch } from "../src/types.ts";

const REPO_A = "scope:repo-a";
const REPO_B = "scope:repo-b";
const REPO_C = "scope:repo-c";

function setup() {
  const engine = new CortexEngine();
  const human = generateKeypair("human:ms-w1b", "human");
  engine.registerPrincipal(human);
  for (const id of [REPO_A, REPO_B, REPO_C]) {
    engine.createScope({ id, name: id, kind: "private" }, human);
  }
  return { engine, human };
}

interface RecordOptions {
  recordedAt?: number;
  sourceClass?: string;
}

async function record(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
  sourceUri: string,
  content: string,
  options: RecordOptions = {},
): Promise<string> {
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content,
      sourceUri,
      sourceClass: options.sourceClass ?? "upload",
      assertedBy: human.principalId,
      cryptoShred: false,
      ...(options.recordedAt !== undefined ? { recordedAt: options.recordedAt } : {}),
    },
    human,
  );
  return evidence.id;
}

function addEntity(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
  id: string,
  name: string,
): void {
  engine.writeGateway.upsertEntity({
    id,
    scopeId,
    name,
    normalizedName: normalizeValueText(name),
    kind: "manual",
    createdAt: engine.now(),
    createdBy: human.principalId,
  });
}

function addRelation(
  engine: CortexEngine,
  scopeId: string,
  id: string,
  fromEntityId: string,
  toEntityId: string,
  predicate: string,
  weight = 1,
): void {
  engine.writeGateway.insertRelation({
    id,
    scopeId,
    fromEntityId,
    toEntityId,
    predicate,
    weight,
    createdAt: engine.now(),
  });
}

/**
 * Graph fixture: the same entity name (`AuthService`) lives in all three
 * scopes, with different ids and different neighbourhoods. Degrees are
 * deliberate — `repo-a/AuthService` has 2 relations, `repo-b/AuthService` has
 * 3, every other entity has 1 — so the global top-`limit` selection is
 * predictable.
 */
async function seedGraph(engine: CortexEngine, human: PrincipalKeypair): Promise<void> {
  await record(engine, human, REPO_A, "upload://ms-w1b/repo-a/auth.md", "AuthService validates tokens for repo-a.");
  await record(engine, human, REPO_A, "upload://ms-w1b/repo-a/billing.md", "AuthService settles invoices for repo-a.");
  await record(engine, human, REPO_B, "upload://ms-w1b/repo-b/auth.md", "AuthService publishes sessions in repo-b.");
  await record(engine, human, REPO_B, "upload://ms-w1b/repo-b/queue.md", "AuthService drains background jobs for repo-b.");
  await record(engine, human, REPO_C, "upload://ms-w1b/repo-c/auth.md", "AuthService writes audit rows for repo-c.");

  addEntity(engine, human, REPO_A, "ent:a:auth", "AuthService");
  addEntity(engine, human, REPO_A, "ent:a:postgres", "Postgres");
  addEntity(engine, human, REPO_A, "ent:a:billing", "Billing");

  addEntity(engine, human, REPO_B, "ent:b:auth", "AuthService");
  addEntity(engine, human, REPO_B, "ent:b:redis", "Redis");
  addEntity(engine, human, REPO_B, "ent:b:queue", "Queue");
  addEntity(engine, human, REPO_B, "ent:b:monitor", "Monitor");

  addEntity(engine, human, REPO_C, "ent:c:auth", "AuthService");
  addEntity(engine, human, REPO_C, "ent:c:clickhouse", "Clickhouse");

  addRelation(engine, REPO_A, "rel:a:auth-postgres", "ent:a:auth", "ent:a:postgres", "reads_from", 3);
  addRelation(engine, REPO_A, "rel:a:auth-billing", "ent:a:auth", "ent:a:billing", "bills", 2);

  addRelation(engine, REPO_B, "rel:b:auth-redis", "ent:b:auth", "ent:b:redis", "publishes_to", 3);
  addRelation(engine, REPO_B, "rel:b:auth-queue", "ent:b:auth", "ent:b:queue", "consumes_from", 2);
  addRelation(engine, REPO_B, "rel:b:auth-monitor", "ent:b:auth", "ent:b:monitor", "emits_to", 1);

  addRelation(engine, REPO_C, "rel:c:auth-clickhouse", "ent:c:auth", "ent:c:clickhouse", "writes_to", 1);
}

describe("queryGraphCoreAcrossScopes", () => {
  test("stamps scopeId, aggregates stats and never joins the two same-named AuthService nodes", async () => {
    const { engine, human } = setup();
    try {
      await seedGraph(engine, human);

      const merged = queryGraphCoreAcrossScopes(engine.db, [REPO_A, REPO_B]);

      expect(merged.scopeId).toBe("*");
      expect(merged.scopesQueried).toEqual([REPO_A, REPO_B]);
      expect(merged.connectedOnly).toBe(true);
      expect(merged.limit).toBe(120);

      // Global top-K: highest degree first, every node carries its scope.
      expect(merged.nodes.length).toBe(7);
      expect(merged.nodes[0]?.id).toBe("ent:b:auth");
      expect(merged.nodes[0]?.scopeId).toBe(REPO_B);
      expect(merged.nodes[0]?.degree).toBe(3);
      expect(merged.nodes[1]?.id).toBe("ent:a:auth");
      expect(merged.nodes[1]?.scopeId).toBe(REPO_A);
      expect(merged.nodes[1]?.degree).toBe(2);
      for (const node of merged.nodes) {
        expect(node.scopeId === REPO_A || node.scopeId === REPO_B).toBe(true);
      }
      expect(new Set(merged.nodes.map((node) => node.scopeId))).toEqual(
        new Set([REPO_A, REPO_B]),
      );

      // `scope:repo-c` was not requested: neither its nodes nor its stats leak.
      expect(merged.nodes.some((node) => node.id === "ent:c:auth")).toBe(false);
      expect(merged.stats.entities).toBe(7);
      expect(merged.stats.relations).toBe(5);

      // The same entity name coexists as two independent nodes.
      const authNodes = merged.nodes.filter((node) => node.normalizedName === "authservice");
      expect(authNodes.map((node) => `${node.scopeId}|${node.id}`).sort()).toEqual([
        `${REPO_A}|ent:a:auth`,
        `${REPO_B}|ent:b:auth`,
      ]);

      // Edges: only intra-scope edges whose endpoints are both selected.
      expect(merged.edges.length).toBe(5);
      const nodeScope = new Map(merged.nodes.map((node) => [node.id, node.scopeId]));
      for (const edge of merged.edges) {
        expect(edge.scopeId).toBeDefined();
        expect(nodeScope.get(edge.source)).toBe(edge.scopeId);
        expect(nodeScope.get(edge.target)).toBe(edge.scopeId);
      }
      expect(
        merged.edges.some(
          (edge) =>
            (edge.source === "ent:a:auth" && edge.target === "ent:b:auth") ||
            (edge.source === "ent:b:auth" && edge.target === "ent:a:auth"),
        ),
      ).toBe(false);

      // Stats are summed per scope and the completeness flag is recomputed.
      expect(merged.stats.documents).toBe(4);
      expect(merged.stats.evidence).toBe(4);
      expect(merged.stats.entities).toBe(7);
      expect(merged.stats.relations).toBe(5);
      expect(merged.stats.connectedEntities).toBe(7);
      expect(merged.stats.unenrichedEvidence).toBe(4);
      expect(merged.stats.graphComplete).toBe(
        merged.stats.evidence > 0 && merged.stats.unenrichedEvidence === 0,
      );
      expect(merged.stats.graphComplete).toBe(false);
    } finally {
      engine.close();
    }
  });

  test("deduplicates scope ids while preserving caller order", async () => {
    const { engine, human } = setup();
    try {
      await seedGraph(engine, human);
      const merged = queryGraphCoreAcrossScopes(engine.db, [
        REPO_A,
        REPO_A,
        REPO_B,
        REPO_B,
        REPO_A,
      ]);
      expect(merged.scopesQueried).toEqual([REPO_A, REPO_B]);
      expect(merged.nodes.length).toBe(7);
      expect(merged.edges.length).toBe(5);
    } finally {
      engine.close();
    }
  });

  test("global limit drops nodes and every edge touching a dropped node", async () => {
    const { engine, human } = setup();
    try {
      await seedGraph(engine, human);

      const limited = queryGraphCoreAcrossScopes(engine.db, [REPO_A, REPO_B], { limit: 4 });
      expect(limited.limit).toBe(4);
      expect(limited.nodes.map((node) => node.id)).toEqual([
        "ent:b:auth",
        "ent:a:auth",
        "ent:a:billing",
        "ent:a:postgres",
      ]);
      // `ent:b:auth` survived the global cut but all three of its neighbours
      // did not, so none of its edges may be rendered.
      expect(limited.edges.length).toBe(2);
      for (const edge of limited.edges) {
        expect(edge.scopeId).toBe(REPO_A);
      }

      // Single-scope result parity: the multi-scope envelope only stamps.
      const single = queryGraphCoreAcrossScopes(engine.db, [REPO_A]);
      const direct = queryGraphCore(engine.db, REPO_A);
      expect(single.scopeId).toBe("*");
      expect(single.scopesQueried).toEqual([REPO_A]);
      expect(single.nodes.map((node) => `${node.scopeId}|${node.id}`)).toEqual(
        direct.nodes.map((node) => `${REPO_A}|${node.id}`),
      );
      expect(single.edges.map((edge) => edge.id)).toEqual(direct.edges.map((edge) => edge.id));
      expect(single.stats).toEqual(direct.stats);
    } finally {
      engine.close();
    }
  });

  test("an empty scope list is an honest empty core, not a wildcard fallback", () => {
    const { engine } = setup();
    try {
      const empty = queryGraphCoreAcrossScopes(engine.db, []);
      expect(empty.scopeId).toBe("*");
      expect(empty.scopesQueried).toEqual([]);
      expect(empty.connectedOnly).toBe(true);
      expect(empty.limit).toBe(120);
      expect(empty.nodes).toEqual([]);
      expect(empty.edges).toEqual([]);
      expect(empty.stats).toEqual({
        documents: 0,
        evidence: 0,
        beliefs: 0,
        entities: 0,
        relations: 0,
        connectedEntities: 0,
        embeddedEvidence: 0,
        enrichedEvidence: 0,
        skippedLowSignalEvidence: 0,
        unenrichedEvidence: 0,
        enrichedDocuments: 0,
        unenrichedDocuments: 0,
        graphComplete: false,
      });
    } finally {
      engine.close();
    }
  });
});

const DOC_RECORDS = [
  { scopeId: REPO_A, uri: "upload://ms-w1b/docs/repo-a/auth-service.md", at: 1_000, cls: "upload" },
  { scopeId: REPO_A, uri: "github://ms-w1b/repo-a/src/auth.ts", at: 2_000, cls: "github" },
  { scopeId: REPO_B, uri: "upload://ms-w1b/docs/repo-b/auth-service.md", at: 1_500, cls: "upload" },
  { scopeId: REPO_B, uri: "upload://ms-w1b/docs/repo-b/queue.md", at: 2_500, cls: "upload" },
  { scopeId: REPO_C, uri: "upload://ms-w1b/docs/repo-c/auth-service.md", at: 3_000, cls: "upload" },
];

async function seedDocuments(engine: CortexEngine, human: PrincipalKeypair): Promise<void> {
  for (const record_ of DOC_RECORDS) {
    await record(engine, human, record_.scopeId, record_.uri, `Document body for ${record_.uri}.`, {
      recordedAt: record_.at,
      sourceClass: record_.cls,
    });
  }
}

describe("listScopeDocumentsAcrossScopes", () => {
  test("merges, sorts, paginates and sums coverage exactly across the requested scopes", async () => {
    const { engine, human } = setup();
    try {
      await seedDocuments(engine, human);

      // Expected global order: recordedAt DESC, scopeId ASC, sourceUri ASC.
      const expectedOrder = [
        `${REPO_B}|upload://ms-w1b/docs/repo-b/queue.md`,
        `${REPO_A}|github://ms-w1b/repo-a/src/auth.ts`,
        `${REPO_B}|upload://ms-w1b/docs/repo-b/auth-service.md`,
        `${REPO_A}|upload://ms-w1b/docs/repo-a/auth-service.md`,
      ];

      const page1 = listScopeDocumentsAcrossScopes(engine.db, [REPO_A, REPO_B], {
        limit: 2,
        offset: 0,
      });
      expect(page1.scopeId).toBe("*");
      expect(page1.scopesQueried).toEqual([REPO_A, REPO_B]);
      expect(page1.total).toBe(4);
      expect(page1.limit).toBe(2);
      expect(page1.offset).toBe(0);
      expect(page1.documents.map((doc) => `${doc.scopeId}|${doc.sourceUri}`)).toEqual(
        expectedOrder.slice(0, 2),
      );
      for (const doc of page1.documents) {
        expect(doc.scopeId === REPO_A || doc.scopeId === REPO_B).toBe(true);
      }

      // The `scope:repo-c` document is newer than everything else and still
      // must not appear: it was not requested.
      expect(page1.documents.some((doc) => doc.scopeId === REPO_C)).toBe(false);

      const page2 = listScopeDocumentsAcrossScopes(engine.db, [REPO_A, REPO_B], {
        limit: 2,
        offset: 2,
      });
      expect(page2.total).toBe(4);
      expect(page2.offset).toBe(2);
      expect(page2.documents.map((doc) => `${doc.scopeId}|${doc.sourceUri}`)).toEqual(
        expectedOrder.slice(2, 4),
      );

      const page3 = listScopeDocumentsAcrossScopes(engine.db, [REPO_A, REPO_B], {
        limit: 2,
        offset: 4,
      });
      expect(page3.total).toBe(4);
      expect(page3.documents).toEqual([]);

      const full = listScopeDocumentsAcrossScopes(engine.db, [REPO_A, REPO_B], { limit: 10 });
      expect(full.documents.map((doc) => `${doc.scopeId}|${doc.sourceUri}`)).toEqual(expectedOrder);

      // Coverage is scope-wide and summed over exactly the queried scopes.
      expect(full.coverage.totalDocuments).toBe(4);
      expect(full.coverage.totalChunks).toBe(4);
      expect(full.coverage.unenrichedDocuments).toBe(4);
      expect(full.coverage.unenrichedChunks).toBe(4);
      expect(full.coverage.enrichedChunks).toBe(0);
      expect(full.coverage.graphComplete).toBe(
        full.coverage.totalChunks > 0 && full.coverage.unenrichedChunks === 0,
      );
      expect(full.coverage.graphComplete).toBe(false);

      // Adding the third scope changes both the total and the newest page.
      const allScopes = listScopeDocumentsAcrossScopes(engine.db, [REPO_A, REPO_B, REPO_C], {
        limit: 2,
      });
      expect(allScopes.total).toBe(5);
      expect(allScopes.coverage.totalDocuments).toBe(5);
      expect(allScopes.documents[0]?.sourceUri).toBe("upload://ms-w1b/docs/repo-c/auth-service.md");
      expect(allScopes.documents[0]?.scopeId).toBe(REPO_C);
    } finally {
      engine.close();
    }
  });

  test("query and sourceType filters run across scopes before paging", async () => {
    const { engine, human } = setup();
    try {
      await seedDocuments(engine, human);

      const auth = listScopeDocumentsAcrossScopes(engine.db, [REPO_A, REPO_B], {
        query: "AUTH",
        limit: 50,
      });
      expect(auth.total).toBe(3);
      expect(auth.documents.map((doc) => `${doc.scopeId}|${doc.sourceUri}`)).toEqual([
        `${REPO_A}|github://ms-w1b/repo-a/src/auth.ts`,
        `${REPO_B}|upload://ms-w1b/docs/repo-b/auth-service.md`,
        `${REPO_A}|upload://ms-w1b/docs/repo-a/auth-service.md`,
      ]);

      const github = listScopeDocumentsAcrossScopes(engine.db, [REPO_A, REPO_B], {
        sourceType: "github",
        limit: 50,
      });
      expect(github.total).toBe(1);
      expect(github.documents.map((doc) => `${doc.scopeId}|${doc.sourceUri}`)).toEqual([
        `${REPO_A}|github://ms-w1b/repo-a/src/auth.ts`,
      ]);

      // A filter that matches nothing is an honest empty page, not a fallback.
      const none = listScopeDocumentsAcrossScopes(engine.db, [REPO_A, REPO_B], {
        query: "does-not-exist",
      });
      expect(none.total).toBe(0);
      expect(none.documents).toEqual([]);
      // Coverage stays scope-wide even when the filter matches nothing.
      expect(none.coverage.totalDocuments).toBe(4);
    } finally {
      engine.close();
    }
  });

  test("single-scope documents are only stamped, never re-ordered", async () => {
    const { engine, human } = setup();
    try {
      await seedDocuments(engine, human);
      const single = listScopeDocumentsAcrossScopes(engine.db, [REPO_A], { limit: 10 });
      const direct = listScopeDocuments(engine.db, REPO_A, { limit: 10 });
      expect(single.scopeId).toBe("*");
      expect(single.scopesQueried).toEqual([REPO_A]);
      expect(single.total).toBe(direct.total);
      expect(single.documents.map((doc) => `${doc.scopeId}|${doc.sourceUri}`)).toEqual(
        direct.documents.map((doc) => `${REPO_A}|${doc.sourceUri}`),
      );
      expect(single.coverage).toEqual(direct.coverage);
    } finally {
      engine.close();
    }
  });

  test("an empty scope list reports zero documents and zeroed coverage", () => {
    const { engine } = setup();
    try {
      const empty = listScopeDocumentsAcrossScopes(engine.db, []);
      expect(empty.scopeId).toBe("*");
      expect(empty.scopesQueried).toEqual([]);
      expect(empty.total).toBe(0);
      expect(empty.limit).toBe(50);
      expect(empty.offset).toBe(0);
      expect(empty.documents).toEqual([]);
      expect(empty.coverage.graphComplete).toBe(false);
      expect(empty.coverage.totalDocuments).toBe(0);
      expect(empty.coverage.totalChunks).toBe(0);
      expect(empty.coverage.unenrichedChunks).toBe(0);
    } finally {
      engine.close();
    }
  });
});

/**
 * Lookup fixture: an exact `"Auth Service"` in `repo-b` (1 relation) and
 * `repo-c` (3 relations), plus a substring `"Auth Service Legacy"` in
 * `repo-a` (2 relations, the highest doc frequency by evidence mentions).
 */
async function seedEntityLookup(engine: CortexEngine, human: PrincipalKeypair): Promise<void> {
  for (let index = 0; index < 3; index += 1) {
    await record(
      engine,
      human,
      REPO_A,
      `upload://ms-w1b/lookup/repo-a/legacy-${index}.md`,
      "Auth Service Legacy handles the pre-2024 token format.",
    );
  }
  await record(
    engine,
    human,
    REPO_B,
    "upload://ms-w1b/lookup/repo-b/auth.md",
    "Auth Service validates sessions for repo-b.",
  );
  await record(
    engine,
    human,
    REPO_C,
    "upload://ms-w1b/lookup/repo-c/auth.md",
    "Auth Service issues audit tokens for repo-c.",
  );

  addEntity(engine, human, REPO_A, "ent:l:a:legacy", "Auth Service Legacy");
  addEntity(engine, human, REPO_A, "ent:l:a:pg", "Postgres");
  addEntity(engine, human, REPO_A, "ent:l:a:cache", "Cache");
  addEntity(engine, human, REPO_B, "ent:l:b:auth", "Auth Service");
  addEntity(engine, human, REPO_B, "ent:l:b:redis", "Redis");
  addEntity(engine, human, REPO_C, "ent:l:c:auth", "Auth Service");
  addEntity(engine, human, REPO_C, "ent:l:c:queue", "Queue");
  addEntity(engine, human, REPO_C, "ent:l:c:ledger", "Ledger");

  addRelation(engine, REPO_A, "rel:l:a:1", "ent:l:a:legacy", "ent:l:a:pg", "queries", 1);
  addRelation(engine, REPO_A, "rel:l:a:2", "ent:l:a:legacy", "ent:l:a:cache", "warms", 1);
  addRelation(engine, REPO_B, "rel:l:b:1", "ent:l:b:auth", "ent:l:b:redis", "reads_from", 1);
  addRelation(engine, REPO_C, "rel:l:c:1", "ent:l:c:auth", "ent:l:c:queue", "publishes_to", 1);
  addRelation(engine, REPO_C, "rel:l:c:2", "ent:l:c:auth", "ent:l:c:ledger", "writes_to", 1);
  addRelation(engine, REPO_C, "rel:l:c:3", "ent:l:c:queue", "ent:l:c:ledger", "feeds", 1);
}

function mergedScopeIds(matches: readonly EntityLookupMatch[]): string[] {
  return matches.map((match) => (match as EntityLookupMatch & { scopeId?: string }).scopeId ?? "");
}

describe("mergeEntityLookupsAcrossScopes", () => {
  test("ranks exact names above substrings, stamps scopeId and caps at limit", async () => {
    const { engine, human } = setup();
    try {
      await seedEntityLookup(engine, human);
      const perScope = [REPO_A, REPO_B, REPO_C].map((scopeId) => ({
        scopeId,
        result: engine.lookupEntity(scopeId, "Auth Service"),
      }));
      expect(perScope.every((entry) => entry.result.matches.length > 0)).toBe(true);

      const merged = mergeEntityLookupsAcrossScopes(perScope, "Auth Service");
      expect(merged.scopeId).toBe("*");
      expect(merged.scopesQueried).toEqual([REPO_A, REPO_B, REPO_C]);
      expect(merged.query).toBe("Auth Service");

      // Exact normalized name first (relationCount 3 beats 1), substring last
      // even though it is the only multi-relation node in `repo-a`.
      expect(merged.matches[0]?.normalizedName).toBe("auth service");
      expect(mergedScopeIds(merged.matches)[0]).toBe(REPO_C);
      expect(merged.matches[1]?.normalizedName).toBe("auth service");
      expect(mergedScopeIds(merged.matches)[1]).toBe(REPO_B);
      expect(merged.matches.at(-1)?.normalizedName).toBe("auth service legacy");
      expect(mergedScopeIds(merged.matches).at(-1)).toBe(REPO_A);

      // Every match carries its owning scope.
      for (const match of merged.matches) {
        const scopeId = (match as EntityLookupMatch & { scopeId?: string }).scopeId;
        expect(scopeId === REPO_A || scopeId === REPO_B || scopeId === REPO_C).toBe(true);
      }

      // Deterministic order: exact DESC, relationCount DESC, docFreq DESC,
      // scopeId ASC, id ASC.
      for (let index = 1; index < merged.matches.length; index += 1) {
        const previous = merged.matches[index - 1]!;
        const current = merged.matches[index]!;
        const previousExact = previous.normalizedName === "auth service" ? 1 : 0;
        const currentExact = current.normalizedName === "auth service" ? 1 : 0;
        if (previousExact !== currentExact) expect(previousExact).toBeGreaterThan(currentExact);
        else if (previous.relationCount !== current.relationCount) {
          expect(previous.relationCount).toBeGreaterThanOrEqual(current.relationCount);
        }
      }

      // Cap: default, explicit and the clamped floor.
      const capped = mergeEntityLookupsAcrossScopes(perScope, "Auth Service", 2);
      expect(capped.matches.length).toBe(2);
      expect(mergedScopeIds(capped.matches)).toEqual([REPO_C, REPO_B]);
      expect(mergeEntityLookupsAcrossScopes(perScope, "Auth Service", 1).matches.length).toBe(1);
      expect(mergeEntityLookupsAcrossScopes(perScope, "Auth Service", 0).matches.length).toBe(1);
      expect(
        mergeEntityLookupsAcrossScopes(perScope, "Auth Service", 5_000).matches.length,
      ).toBe(merged.matches.length);
    } finally {
      engine.close();
    }
  });
});

function clusterDoc(topic: string, place: string, artifact: string, index: number): string {
  return [
    `${topic} quarterly report ${index}.`,
    `${topic} operates its ${artifact} programme in ${place}.`,
    `${topic} engineers in ${place} ship ${artifact} batches every week.`,
    `The ${topic} board meets in ${place} to review ${artifact} quality.`,
  ].join("\n\n");
}

async function seedCommunities(engine: CortexEngine, human: PrincipalKeypair): Promise<void> {
  const docs: Array<{ scopeId: string; uri: string; content: string }> = [];
  for (let index = 0; index < 5; index += 1) {
    docs.push({
      scopeId: REPO_A,
      uri: `upload://ms-w1b/communities/repo-a/aurora-${index}.md`,
      content: clusterDoc("Aurora Payment Gateway", "Frankfurt", "ledger", index),
    });
    docs.push({
      scopeId: REPO_A,
      uri: `upload://ms-w1b/communities/repo-a/baltic-${index}.md`,
      content: clusterDoc("Baltic Steel Foundry", "Gdansk", "steel", index),
    });
    docs.push({
      scopeId: REPO_B,
      uri: `upload://ms-w1b/communities/repo-b/aurora-${index}.md`,
      content: clusterDoc("Aurora Payment Gateway", "Rotterdam", "ledger", index),
    });
    docs.push({
      scopeId: REPO_B,
      uri: `upload://ms-w1b/communities/repo-b/cobalt-${index}.md`,
      content: clusterDoc("Cobalt Lattice Mesh", "Tallinn", "routing", index),
    });
  }
  for (const doc of docs) {
    await record(engine, human, doc.scopeId, doc.uri, doc.content);
  }
  engine.promoteAutoGraph(REPO_A);
  engine.promoteAutoGraph(REPO_B);
}

function stampedScopes(hits: readonly CommunitySearchHit[]): string[] {
  return hits.map((hit) => (hit as CommunitySearchHit & { scopeId?: string }).scopeId ?? "");
}

describe("mergeCommunitySearchesAcrossScopes", () => {
  test("merges hits by score and size, sums totalCommunities and stamps scopeId", async () => {
    const { engine, human } = setup();
    try {
      await seedCommunities(engine, human);

      const perScope = [REPO_A, REPO_B].map((scopeId) => ({
        scopeId,
        result: engine.searchCommunities(scopeId, "Aurora"),
      }));
      expect(perScope[0]!.result.matches.length).toBeGreaterThan(0);
      expect(perScope[1]!.result.matches.length).toBeGreaterThan(0);

      const merged = mergeCommunitySearchesAcrossScopes(perScope, "Aurora");
      expect(merged.scopeId).toBe("*");
      expect(merged.scopesQueried).toEqual([REPO_A, REPO_B]);
      expect(merged.query).toBe("Aurora");
      expect(merged.totalCommunities).toBe(
        perScope[0]!.result.totalCommunities + perScope[1]!.result.totalCommunities,
      );
      expect(merged.totalCommunities).toBeGreaterThanOrEqual(2);
      expect(merged.matches.length).toBe(perScope[0]!.result.matches.length + perScope[1]!.result.matches.length);

      // Both scopes contribute their Aurora cluster; no hit loses its owner.
      expect(new Set(stampedScopes(merged.matches))).toEqual(new Set([REPO_A, REPO_B]));

      // Deterministic order: score DESC, size DESC, scopeId ASC, id ASC.
      for (let index = 1; index < merged.matches.length; index += 1) {
        const previous = merged.matches[index - 1]!;
        const current = merged.matches[index]!;
        if (previous.score !== current.score) {
          expect(previous.score).toBeGreaterThan(current.score);
        } else if (previous.size !== current.size) {
          expect(previous.size).toBeGreaterThan(current.size);
        } else {
          const previousScope = stampedScopes([previous])[0]!;
          const currentScope = stampedScopes([current])[0]!;
          expect(previousScope <= currentScope).toBe(true);
          if (previousScope === currentScope) expect(previous.id <= current.id).toBe(true);
        }
      }

      // Capped at the requested limit (default 8, floor 1).
      const capped = mergeCommunitySearchesAcrossScopes(perScope, "Aurora", 1);
      expect(capped.matches.length).toBe(1);
      expect(capped.totalCommunities).toBe(merged.totalCommunities);
      expect(mergeCommunitySearchesAcrossScopes(perScope, "Aurora", 0).matches.length).toBe(1);

      // A query that only matches one scope still reports the summed
      // detection count of every queried scope.
      const balticPerScope = [REPO_A, REPO_B].map((scopeId) => ({
        scopeId,
        result: engine.searchCommunities(scopeId, "Baltic"),
      }));
      expect(balticPerScope[1]!.result.matches).toEqual([]);
      const baltic = mergeCommunitySearchesAcrossScopes(balticPerScope, "Baltic");
      expect(baltic.totalCommunities).toBe(merged.totalCommunities);
      expect(baltic.matches.length).toBeGreaterThan(0);
      expect(baltic.matches.every((hit) => hit.label.toLowerCase().includes("baltic"))).toBe(true);
      expect(stampedScopes(baltic.matches).every((scopeId) => scopeId === REPO_A)).toBe(true);
    } finally {
      engine.close();
    }
  });
});

/**
 * Deep-pagination fixture: 250 documents in `repo-a` and 140 in `repo-b`, with
 * `repo-a` strictly older than `repo-b`. The merged list is therefore
 * `repo-b`'s 140 newest rows followed by `repo-a`'s 250, so a page at
 * `offset: 220` lands inside `repo-a`'s *second* single-scope page — exactly the
 * region a single clamped `listScopeDocuments({ limit: offset + limit })` call
 * would have lost.
 */
const PAGING_A_COUNT = 250;
const PAGING_B_COUNT = 140;
const PAGING_A_BASE = 10_000;
const PAGING_B_BASE = 20_000;

interface PagingSpec {
  scopeId: string;
  sourceUri: string;
  recordedAt: number;
}

function pagingSpecs(scopeId: string, count: number, base: number): PagingSpec[] {
  return Array.from({ length: count }, (_, index) => ({
    scopeId,
    sourceUri: `upload://ms-w1b/paging/${scopeId}/doc-${index}.md`,
    recordedAt: base + index,
  }));
}

async function seedManyDocuments(engine: CortexEngine, human: PrincipalKeypair): Promise<void> {
  const batches: Array<{ scopeId: string; count: number; base: number; label: string }> = [
    { scopeId: REPO_A, count: PAGING_A_COUNT, base: PAGING_A_BASE, label: "repo-a" },
    { scopeId: REPO_B, count: PAGING_B_COUNT, base: PAGING_B_BASE, label: "repo-b" },
  ];
  for (const batch of batches) {
    const result = await engine.recordEvidenceBatch(
      Array.from({ length: batch.count }, (_, index) => ({
        scopeId: batch.scopeId,
        content: `Paging note ${index} for ${batch.label} describes the deployment ledger record ${index}.`,
        sourceUri: `upload://ms-w1b/paging/${batch.scopeId}/doc-${index}.md`,
        sourceClass: "upload",
        assertedBy: human.principalId,
        cryptoShred: false,
        recordedAt: batch.base + index,
      })),
      human,
    );
    expect(result.records.length).toBe(batch.count);
    expect(result.duplicates).toEqual([]);
  }
}

/** Deterministic oracle: `(recordedAt DESC, scopeId ASC, sourceUri ASC)`. */
function expectedDocuments(
  specs: readonly PagingSpec[],
  offset: number,
  limit: number,
): string[] {
  return [...specs]
    .sort(
      (a, b) =>
        b.recordedAt - a.recordedAt ||
        a.scopeId.localeCompare(b.scopeId) ||
        a.sourceUri.localeCompare(b.sourceUri),
    )
    .slice(offset, offset + limit)
    .map((spec) => `${spec.scopeId}|${spec.sourceUri}`);
}

describe("listScopeDocumentsAcrossScopes deep pagination", () => {
  test("single-scope pages stay exact well past the 200-row reader cap", async () => {
    const { engine, human } = setup();
    try {
      await seedManyDocuments(engine, human);

      const aSpecs = pagingSpecs(REPO_A, PAGING_A_COUNT, PAGING_A_BASE);
      const deep = listScopeDocumentsAcrossScopes(engine.db, [REPO_A], {
        offset: 220,
        limit: 30,
      });
      expect(deep.total).toBe(PAGING_A_COUNT);
      expect(deep.limit).toBe(30);
      expect(deep.offset).toBe(220);
      expect(deep.documents.length).toBe(30);
      expect(deep.documents.map((doc) => `${doc.scopeId}|${doc.sourceUri}`)).toEqual(
        expectedDocuments(aSpecs, 220, 30),
      );
      // Concrete check across the 200-row boundary: positions 220..249 of a
      // desc-by-recordedAt list are indices 29..0.
      expect(deep.documents[0]?.sourceUri).toBe(
        `upload://ms-w1b/paging/${REPO_A}/doc-29.md`,
      );
      expect(deep.documents.at(-1)?.sourceUri).toBe(
        `upload://ms-w1b/paging/${REPO_A}/doc-0.md`,
      );

      // A page that straddles row 200 is still exact and complete.
      const straddle = listScopeDocumentsAcrossScopes(engine.db, [REPO_A], {
        offset: 190,
        limit: 50,
      });
      expect(straddle.documents.length).toBe(50);
      expect(straddle.documents.map((doc) => `${doc.scopeId}|${doc.sourceUri}`)).toEqual(
        expectedDocuments(aSpecs, 190, 50),
      );

      // The echoed limit mirrors the single-scope reader ceiling (200), never 500.
      const capped = listScopeDocumentsAcrossScopes(engine.db, [REPO_A], { limit: 500 });
      expect(capped.limit).toBe(200);
      expect(capped.documents.length).toBe(200);
    } finally {
      engine.close();
    }
  });

  test("skewed two-scope pagination pages each scope instead of truncating at 200", async () => {
    const { engine, human } = setup();
    try {
      await seedManyDocuments(engine, human);

      const specs = [
        ...pagingSpecs(REPO_A, PAGING_A_COUNT, PAGING_A_BASE),
        ...pagingSpecs(REPO_B, PAGING_B_COUNT, PAGING_B_BASE),
      ];

      // `repo-b`'s 140 newest rows occupy merged positions 0..139. Position 220
      // lands inside `repo-a`'s first 200-row window ...
      const boundary = listScopeDocumentsAcrossScopes(engine.db, [REPO_A, REPO_B], {
        offset: 220,
        limit: 30,
      });
      expect(boundary.documents.length).toBe(30);
      expect(boundary.documents.map((doc) => `${doc.scopeId}|${doc.sourceUri}`)).toEqual(
        expectedDocuments(specs, 220, 30),
      );
      expect(boundary.documents[0]?.sourceUri).toBe(
        `upload://ms-w1b/paging/${REPO_A}/doc-169.md`,
      );

      // ... while position 340 lands on `repo-a` index 49..20, i.e. *past* the
      // first 200-row single-scope page: only per-scope paging can serve it.
      const page = listScopeDocumentsAcrossScopes(engine.db, [REPO_A, REPO_B], {
        offset: 340,
        limit: 30,
      });
      expect(page.scopeId).toBe("*");
      expect(page.scopesQueried).toEqual([REPO_A, REPO_B]);
      expect(page.total).toBe(PAGING_A_COUNT + PAGING_B_COUNT);
      expect(page.documents.length).toBe(30);
      expect(page.documents.map((doc) => `${doc.scopeId}|${doc.sourceUri}`)).toEqual(
        expectedDocuments(specs, 340, 30),
      );
      expect(page.documents.every((doc) => doc.scopeId === REPO_A)).toBe(true);
      expect(page.documents[0]?.sourceUri).toBe(
        `upload://ms-w1b/paging/${REPO_A}/doc-49.md`,
      );
      expect(page.documents.at(-1)?.sourceUri).toBe(
        `upload://ms-w1b/paging/${REPO_A}/doc-20.md`,
      );

      // Every offset is reproducible and contiguous with its neighbours,
      // including the tail of the merged list.
      const previous = listScopeDocumentsAcrossScopes(engine.db, [REPO_A, REPO_B], {
        offset: 310,
        limit: 30,
      });
      const tail = listScopeDocumentsAcrossScopes(engine.db, [REPO_A, REPO_B], {
        offset: 370,
        limit: 20,
      });
      expect(previous.documents.length).toBe(30);
      expect(tail.documents.length).toBe(20);
      const contiguous = [...previous.documents, ...page.documents, ...tail.documents].map(
        (doc) => `${doc.scopeId}|${doc.sourceUri}`,
      );
      expect(contiguous).toEqual(expectedDocuments(specs, 310, 80));
      expect(new Set(contiguous).size).toBe(80);
      expect(page.documents[29]?.sourceUri).toBe(
        `upload://ms-w1b/paging/${REPO_A}/doc-20.md`,
      );

      // Coverage and total are summed once per scope, from each first page.
      expect(page.coverage.totalDocuments).toBe(PAGING_A_COUNT + PAGING_B_COUNT);
      expect(page.coverage.totalChunks).toBe(PAGING_A_COUNT + PAGING_B_COUNT);
      expect(page.coverage.graphComplete).toBe(
        page.coverage.totalChunks > 0 && page.coverage.unenrichedChunks === 0,
      );

      // `repo-c` was never requested and stays out of total and coverage.
      const withC = listScopeDocumentsAcrossScopes(engine.db, [REPO_A], { limit: 1 });
      expect(withC.total).toBe(PAGING_A_COUNT);
    } finally {
      engine.close();
    }
  });
});

/**
 * Large-edge fixture: `repo-a` owns 400 light (`weight: 1`) relations, `repo-b`
 * owns 300 heavy (`weight: 5`) relations. Without an explicit budget every
 * intra-scope edge must survive; with one, the global weight ranking must keep
 * `repo-b`'s heavy edges instead of filling the budget from `repo-a` first.
 */
function seedEdgeBudget(engine: CortexEngine, human: PrincipalKeypair): void {
  addEntity(engine, human, REPO_A, "ent:eb:a:hub", "Repo A Hub");
  for (let index = 0; index < 29; index += 1) {
    addEntity(engine, human, REPO_A, `ent:eb:a:leaf-${index}`, `Repo A Leaf ${index}`);
  }
  for (let index = 0; index < 400; index += 1) {
    addRelation(
      engine,
      REPO_A,
      `rel:eb:a:${index}`,
      "ent:eb:a:hub",
      `ent:eb:a:leaf-${index % 29}`,
      `p${index}`,
      1,
    );
  }

  addEntity(engine, human, REPO_B, "ent:eb:b:hub", "Repo B Hub");
  for (let index = 0; index < 39; index += 1) {
    addEntity(engine, human, REPO_B, `ent:eb:b:leaf-${index}`, `Repo B Leaf ${index}`);
  }
  for (let index = 0; index < 300; index += 1) {
    addRelation(
      engine,
      REPO_B,
      `rel:eb:b:${index}`,
      "ent:eb:b:hub",
      `ent:eb:b:leaf-${index % 39}`,
      `p${index}`,
      5,
    );
  }
}

describe("queryGraphCoreAcrossScopes edge budget", () => {
  test("keeps every intra-scope edge without maxEdges and ranks a budget globally", () => {
    const { engine, human } = setup();
    try {
      seedEdgeBudget(engine, human);

      const unbounded = queryGraphCoreAcrossScopes(engine.db, [REPO_A, REPO_B], {
        limit: 500,
      });
      expect(unbounded.nodes.length).toBe(70);
      expect(unbounded.edges.length).toBe(700);
      expect(new Set(unbounded.edges.map((edge) => edge.scopeId))).toEqual(
        new Set([REPO_A, REPO_B]),
      );
      for (const edge of unbounded.edges) {
        const nodeScope = unbounded.nodes.find((node) => node.id === edge.source)?.scopeId;
        expect(nodeScope).toBe(edge.scopeId);
      }

      // Budget smaller than `repo-b`'s heavy set: the light `repo-a` edges are
      // ranked out even though `repo-a` is queried first.
      const budgeted = queryGraphCoreAcrossScopes(engine.db, [REPO_A, REPO_B], {
        limit: 500,
        maxEdges: 10,
      });
      expect(budgeted.edges.length).toBe(10);
      for (const edge of budgeted.edges) {
        expect(edge.scopeId).toBe(REPO_B);
        expect(edge.weight).toBe(5);
      }
      const budgetedIds = budgeted.edges.map((edge) => edge.id);
      expect(budgetedIds).toEqual([...budgetedIds].sort((a, b) => a.localeCompare(b)));

      // Budget between the two sets: all heavy edges plus a slice of the light
      // ones, never one scope twice and the other not at all.
      const mixed = queryGraphCoreAcrossScopes(engine.db, [REPO_A, REPO_B], {
        limit: 500,
        maxEdges: 350,
      });
      expect(mixed.edges.length).toBe(350);
      expect(mixed.edges.filter((edge) => edge.scopeId === REPO_B).length).toBe(300);
      expect(mixed.edges.filter((edge) => edge.scopeId === REPO_A).length).toBe(50);

      // Explicit zero is an honest empty edge list; a budget above the total
      // keeps everything.
      const zero = queryGraphCoreAcrossScopes(engine.db, [REPO_A, REPO_B], {
        limit: 500,
        maxEdges: 0,
      });
      expect(zero.edges).toEqual([]);
      expect(zero.nodes.length).toBe(70);
      const generous = queryGraphCoreAcrossScopes(engine.db, [REPO_A, REPO_B], {
        limit: 500,
        maxEdges: 700,
      });
      expect(generous.edges.length).toBe(700);
    } finally {
      engine.close();
    }
  });
});

describe("mergeEntityLookupsAcrossScopes exactness", () => {
  test("normalizes diacritics and punctuation before ranking exact matches", async () => {
    const { engine, human } = setup();
    try {
      await record(
        engine,
        human,
        REPO_A,
        "upload://ms-w1b/exact/repo-a/skoda.md",
        "Škoda Auto operates the Mladá Boleslav plant.",
      );
      await record(
        engine,
        human,
        REPO_B,
        "upload://ms-w1b/exact/repo-b/skoda.md",
        "Skoda-Auto runs the Kvasiny line for repo-b.",
      );
      await record(
        engine,
        human,
        REPO_C,
        "upload://ms-w1b/exact/repo-c/skoda-legacy.md",
        "Škoda Auto Legacy keeps the pre-1991 records.",
      );

      addEntity(engine, human, REPO_A, "ent:x:a:skoda", "Škoda Auto");
      addEntity(engine, human, REPO_A, "ent:x:a:helper", "Helper");
      addEntity(engine, human, REPO_B, "ent:x:b:skoda", "Skoda-Auto");
      addEntity(engine, human, REPO_B, "ent:x:b:helper", "Helper");
      addEntity(engine, human, REPO_C, "ent:x:c:skoda-legacy", "Škoda Auto Legacy");
      addEntity(engine, human, REPO_C, "ent:x:c:helper-1", "Helper One");
      addEntity(engine, human, REPO_C, "ent:x:c:helper-2", "Helper Two");

      addRelation(engine, REPO_A, "rel:x:a:1", "ent:x:a:skoda", "ent:x:a:helper", "runs", 1);
      addRelation(engine, REPO_B, "rel:x:b:1", "ent:x:b:skoda", "ent:x:b:helper", "runs", 1);
      addRelation(engine, REPO_B, "rel:x:b:2", "ent:x:b:helper", "ent:x:b:skoda", "serves", 1);
      // The substring-only legacy node carries the *highest* relation count, so
      // it wins on the tie-breakers but must still lose to the exact matches.
      addRelation(engine, REPO_C, "rel:x:c:1", "ent:x:c:skoda-legacy", "ent:x:c:helper-1", "keeps", 1);
      addRelation(engine, REPO_C, "rel:x:c:2", "ent:x:c:skoda-legacy", "ent:x:c:helper-2", "keeps", 1);
      addRelation(engine, REPO_C, "rel:x:c:3", "ent:x:c:helper-1", "ent:x:c:skoda-legacy", "feeds", 1);

      const perScope = [REPO_A, REPO_B, REPO_C].map((scopeId) => ({
        scopeId,
        result: engine.lookupEntity(scopeId, "škoda auto"),
      }));
      expect(perScope[0]!.result.matches[0]?.normalizedName).toBe("skoda auto");
      expect(perScope[1]!.result.matches[0]?.normalizedName).toBe("skoda auto");

      const merged = mergeEntityLookupsAcrossScopes(perScope, "ŠKODA-Auto");
      expect(merged.scopesQueried).toEqual([REPO_A, REPO_B, REPO_C]);
      expect(merged.matches[0]?.normalizedName).toBe("skoda auto");
      expect(merged.matches[1]?.normalizedName).toBe("skoda auto");
      expect(mergedScopeIds(merged.matches).slice(0, 2)).toEqual([REPO_B, REPO_A]);
      expect(merged.matches.at(-1)?.normalizedName).toBe("skoda auto legacy");
      expect(mergedScopeIds(merged.matches).at(-1)).toBe(REPO_C);
    } finally {
      engine.close();
    }
  });

  test("treats an entity alias as an exact match", async () => {
    const { engine, human } = setup();
    try {
      await record(
        engine,
        human,
        REPO_A,
        "upload://ms-w1b/alias/repo-a/broker.md",
        "Identity Broker issues tokens for repo-a.",
      );
      await record(
        engine,
        human,
        REPO_B,
        "upload://ms-w1b/alias/repo-b/auth.md",
        "Auth validates sessions for repo-b.",
      );
      await record(
        engine,
        human,
        REPO_C,
        "upload://ms-w1b/alias/repo-c/gateway.md",
        "Auth Gateway fronts the legacy services.",
      );

      addEntity(engine, human, REPO_A, "ent:al:a:broker", "Identity Broker");
      addEntity(engine, human, REPO_A, "ent:al:a:helper", "Helper");
      addEntity(engine, human, REPO_B, "ent:al:b:auth", "Auth");
      addEntity(engine, human, REPO_B, "ent:al:b:helper", "Helper");
      addEntity(engine, human, REPO_C, "ent:al:c:gateway", "Auth Gateway");
      addEntity(engine, human, REPO_C, "ent:al:c:helper-1", "Helper One");
      addEntity(engine, human, REPO_C, "ent:al:c:helper-2", "Helper Two");

      addRelation(engine, REPO_A, "rel:al:a:1", "ent:al:a:broker", "ent:al:a:helper", "issues", 1);
      addRelation(engine, REPO_B, "rel:al:b:1", "ent:al:b:auth", "ent:al:b:helper", "gates", 1);
      addRelation(engine, REPO_C, "rel:al:c:1", "ent:al:c:gateway", "ent:al:c:helper-1", "fronts", 1);
      addRelation(engine, REPO_C, "rel:al:c:2", "ent:al:c:gateway", "ent:al:c:helper-2", "fronts", 1);
      addRelation(engine, REPO_C, "rel:al:c:3", "ent:al:c:helper-1", "ent:al:c:gateway", "feeds", 1);

      // Mirror what the enrichment layer writes for an alias: the searchable
      // `entity_aliases` row plus the display aliases on the entity row.
      engine.writeGateway.run(
        "INSERT OR IGNORE INTO entity_aliases (scope_id, normalized_alias, entity_id, alias_display) VALUES (?, ?, ?, ?)",
        [REPO_A, "auth", "ent:al:a:broker", "Auth"],
      );
      engine.writeGateway.run(
        "UPDATE entities SET aliases_json = ? WHERE scope_id = ? AND id = ?",
        [JSON.stringify(["Auth"]), REPO_A, "ent:al:a:broker"],
      );

      const perScope = [REPO_A, REPO_B, REPO_C].map((scopeId) => ({
        scopeId,
        result: engine.lookupEntity(scopeId, "Auth"),
      }));
      const aliasMatch = perScope[0]!.result.matches[0];
      expect(aliasMatch?.id).toBe("ent:al:a:broker");
      expect(aliasMatch?.aliases).toEqual(["Auth"]);

      const merged = mergeEntityLookupsAcrossScopes(perScope, "Auth");
      // Alias-exact `repo-a` and name-exact `repo-b` both rank above the
      // substring-only `repo-c` node, which carries three relations.
      expect(merged.matches.slice(0, 2).map((match) => match.id)).toEqual([
        "ent:al:a:broker",
        "ent:al:b:auth",
      ]);
      expect(merged.matches.at(-1)?.id).toBe("ent:al:c:gateway");
      expect(mergedScopeIds(merged.matches).at(-1)).toBe(REPO_C);
    } finally {
      engine.close();
    }
  });
});

describe("duplicate scope entries", () => {
  test("are collapsed before merging entity lookups", async () => {
    const { engine, human } = setup();
    try {
      await seedEntityLookup(engine, human);
      const scopeA = { scopeId: REPO_A, result: engine.lookupEntity(REPO_A, "Auth Service") };
      const scopeB = { scopeId: REPO_B, result: engine.lookupEntity(REPO_B, "Auth Service") };

      const once = mergeEntityLookupsAcrossScopes([scopeA, scopeB], "Auth Service");
      const duplicated = mergeEntityLookupsAcrossScopes(
        [scopeA, scopeA, scopeB, scopeA, scopeB],
        "Auth Service",
      );
      expect(duplicated.scopeId).toBe("*");
      expect(duplicated.scopesQueried).toEqual([REPO_A, REPO_B]);
      expect(duplicated.matches).toEqual(once.matches);
      expect(duplicated.matches.map((match) => `${mergedScopeIds([match])[0]}|${match.id}`)).toEqual(
        once.matches.map((match) => `${mergedScopeIds([match])[0]}|${match.id}`),
      );
      expect(new Set(duplicated.matches.map((match) => match.id)).size).toBe(
        duplicated.matches.length,
      );
    } finally {
      engine.close();
    }
  });

  test("are collapsed before merging community searches", async () => {
    const { engine, human } = setup();
    try {
      await seedCommunities(engine, human);
      const scopeA = { scopeId: REPO_A, result: engine.searchCommunities(REPO_A, "Aurora") };
      const scopeB = { scopeId: REPO_B, result: engine.searchCommunities(REPO_B, "Aurora") };
      expect(scopeA.result.matches.length).toBeGreaterThan(0);
      expect(scopeB.result.matches.length).toBeGreaterThan(0);

      const once = mergeCommunitySearchesAcrossScopes([scopeA, scopeB], "Aurora");
      const duplicated = mergeCommunitySearchesAcrossScopes(
        [scopeA, scopeA, scopeB, scopeB, scopeA],
        "Aurora",
      );
      expect(duplicated.scopesQueried).toEqual([REPO_A, REPO_B]);
      expect(duplicated.totalCommunities).toBe(
        scopeA.result.totalCommunities + scopeB.result.totalCommunities,
      );
      expect(duplicated.totalCommunities).toBe(once.totalCommunities);
      expect(duplicated.matches).toEqual(once.matches);
      expect(duplicated.matches.length).toBe(
        scopeA.result.matches.length + scopeB.result.matches.length,
      );
    } finally {
      engine.close();
    }
  });
});
