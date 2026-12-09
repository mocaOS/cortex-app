/**
 * Wave 16A — graph queries and uncapped Auto-KG promotion.
 *
 * Black-box over a real `CortexEngine` (in-memory SQLite): seed evidence, let
 * the zero-LLM extractor fill `auto_entity_links`, promote the whole clean
 * layer, then read it back through the core / neighborhood / documents
 * projections used by interactive surfaces.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from "../src/index.ts";
import {
  listScopeDocuments,
  promoteAutoGraphUncapped,
  queryGraphCore,
  queryGraphNeighborhood,
} from "../src/graph-queries.ts";

const DOC_COUNT = 25;

/** Six recurring two-name pairs; every pair co-occurs in >= 2 documents. */
const NAMES = [
  "Aurora Alpha",
  "Bravo Ledger",
  "Cobalt Harbor",
  "Delta Foundry",
  "Ember Quarry",
  "Falcon Ridge",
  "Granite Union",
  "Harbor Lantern",
  "Iron Meadow",
  "Jade Compass",
  "Kestrel Bank",
  "Lumen Archive",
];

function docText(index: number): string {
  const pair = index % (NAMES.length / 2);
  const first = NAMES[pair * 2] as string;
  const second = NAMES[pair * 2 + 1] as string;
  return [
    `# ${first}`,
    `${first} coordinates with ${second} on ledger batch ${index} in Frankfurt.`,
    `${first} reports quarterly telemetry to ${second} from the Frankfurt replica.`,
  ].join("\n");
}

/** Reference copy of the promotion lexical gate (test-side oracle). */
function isCleanAutoName(name: string): boolean {
  if (name.length < 2 || name.length > 80) return false;
  if (/[\u0000-\u001f\u007f\ufffd]/u.test(name)) return false;
  const letters = (name.match(/\p{L}/gu) ?? []).length;
  if (letters < 2) return false;
  const alnum = (name.match(/[\p{L}\p{N}]/gu) ?? []).length;
  if (alnum / name.length < 0.5) return false;
  if (letters < 3 && /[^\p{L}\p{N}\s]/u.test(name)) return false;
  return true;
}

async function seedGraph(): Promise<{
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}> {
  const engine = new CortexEngine();
  const human = generateKeypair("human:wave16-graph", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "wave16-graph", kind: "private" }, human);
  const batch = await engine.recordEvidenceBatch(
    Array.from({ length: DOC_COUNT }, (_, index) => ({
      scopeId: scope.id,
      content: docText(index),
      sourceUri: `upload://wave16/doc-${index}.md`,
      sourceClass: "test",
      assertedBy: human.principalId,
      cryptoShred: false,
    })),
    human,
  );
  expect(batch.records.length).toBe(DOC_COUNT);
  return { engine, human, scopeId: scope.id };
}

describe("promoteAutoGraphUncapped", () => {
  test("promotes every clean auto entity and co-occurrence pair, idempotently", async () => {
    const { engine, scopeId } = await seedGraph();
    try {
      const result = promoteAutoGraphUncapped(engine.writeGateway, scopeId);
      expect(result.entities).toBeGreaterThan(10);
      expect(result.relations).toBeGreaterThan(0);
      expect(result.entitiesScanned).toBeGreaterThan(10);
      expect(result.elapsedMs).toBeGreaterThanOrEqual(0);

      const promoted = engine
        .graphInspect(scopeId)
        .entities.filter((entity) => entity.kind === "auto");
      expect(promoted.length).toBe(result.entities);
      const promotedNames = new Set(promoted.map((entity) => entity.normalizedName));

      // No arbitrary head: every clean stats name is on the visible graph.
      const stats = engine.db
        .prepare("SELECT normalized_name FROM auto_entity_stats WHERE scope_id = ? AND doc_freq > 0")
        .all<{ normalized_name: string }>(scopeId);
      const clean = stats.filter((row) => isCleanAutoName(row.normalized_name));
      expect(clean.length).toBeGreaterThan(10);
      for (const row of clean) {
        expect(promotedNames.has(row.normalized_name)).toBe(true);
      }
      expect(engine.graphInspect(scopeId).stats.relations).toBe(result.relations);

      // Idempotent: the second pass inserts nothing and scans the same names.
      const second = promoteAutoGraphUncapped(engine.writeGateway, scopeId);
      expect(second.entities).toBe(0);
      expect(second.relations).toBe(0);
      expect(second.entitiesScanned).toBe(result.entitiesScanned);
      expect(engine.graphInspect(scopeId).stats.entities).toBe(promoted.length);
    } finally {
      engine.close();
    }
  });
});

describe("queryGraphCore", () => {
  test("returns only connected entities with real edges between them", async () => {
    const { engine, human, scopeId } = await seedGraph();
    try {
      promoteAutoGraphUncapped(engine.writeGateway, scopeId);
      const isolated = engine.writeGateway.upsertEntity({
        id: "ent_wave16_isolated",
        scopeId,
        name: "Isolated Widget",
        normalizedName: "isolated widget",
        kind: "manual",
        createdAt: engine.now(),
        createdBy: human.principalId,
      });

      const connected = queryGraphCore(engine.db, scopeId, { limit: 5 });
      expect(connected.connectedOnly).toBe(true);
      expect(connected.limit).toBe(5);
      expect(connected.nodes.length).toBe(5);
      expect(connected.nodes.some((node) => node.id === isolated.id)).toBe(false);
      for (const node of connected.nodes) {
        expect(node.degree).toBeGreaterThan(0);
      }
      expect(connected.edges.length).toBeGreaterThan(0);
      const ids = new Set(connected.nodes.map((node) => node.id));
      for (const edge of connected.edges) {
        expect(ids.has(edge.source)).toBe(true);
        expect(ids.has(edge.target)).toBe(true);
        expect(edge.weight).toBeGreaterThan(0);
      }
      expect(connected.stats.documents).toBe(DOC_COUNT);
      expect(connected.stats.evidence).toBe(DOC_COUNT);
      expect(connected.stats.entities).toBeGreaterThanOrEqual(connected.nodes.length);
      expect(connected.stats.connectedEntities).toBeGreaterThanOrEqual(connected.nodes.length);

      // One node when asked for one; the cap is respected, not rounded up.
      const single = queryGraphCore(engine.db, scopeId, { limit: 1 });
      expect(single.nodes.length).toBe(1);
      // Degrees are ordered descending in the core view.
      for (let index = 1; index < connected.nodes.length; index += 1) {
        const previous = connected.nodes[index - 1] as (typeof connected.nodes)[number];
        const current = connected.nodes[index] as (typeof connected.nodes)[number];
        expect(previous.degree).toBeGreaterThanOrEqual(current.degree);
      }

      // Isolated names are visible only when the caller opts out of the filter.
      const all = queryGraphCore(engine.db, scopeId, { connectedOnly: false, limit: 500 });
      const isolatedNode = all.nodes.find((node) => node.id === isolated.id);
      expect(isolatedNode).toBeDefined();
      expect(isolatedNode?.degree).toBe(0);
      expect(all.connectedOnly).toBe(false);
    } finally {
      engine.close();
    }
  });
});

describe("queryGraphNeighborhood", () => {
  test("expands by name and id with weighted edges, cross-edges and documents", async () => {
    const { engine, human, scopeId } = await seedGraph();
    try {
      promoteAutoGraphUncapped(engine.writeGateway, scopeId);

      const byName = queryGraphNeighborhood(engine.db, scopeId, {
        entity: "Aurora Alpha",
        limit: 12,
      });
      expect(byName.center).not.toBeNull();
      expect(byName.center?.normalizedName).toBe("aurora alpha");
      expect(byName.center?.degree).toBeGreaterThan(0);
      expect(byName.nodes.length).toBeGreaterThan(1);
      expect(byName.edges.length).toBeGreaterThan(0);
      const nodeIds = new Set(byName.nodes.map((node) => node.id));
      expect(nodeIds.has(byName.center?.id ?? "")).toBe(true);
      for (const edge of byName.edges) {
        expect(nodeIds.has(edge.source)).toBe(true);
        expect(nodeIds.has(edge.target)).toBe(true);
        expect(edge.weight).toBeGreaterThan(0);
      }
      // The neighborhood is exactly the center plus its top neighbors.
      expect(byName.nodes.length).toBeLessThanOrEqual(13);

      const byId = queryGraphNeighborhood(engine.db, scopeId, {
        entityId: byName.center?.id,
        limit: 12,
      });
      expect(byId.center?.id).toBe(byName.center?.id);

      // Substring resolution falls back to a LIKE match on the normalized name.
      const bySubstring = queryGraphNeighborhood(engine.db, scopeId, { entity: "aurora" });
      expect(bySubstring.center?.normalizedName).toBe("aurora alpha");

      // Documents: diverse sources, clean filename and a bounded snippet.
      expect(byName.documents.length).toBeGreaterThan(0);
      expect(byName.documents.length).toBeLessThanOrEqual(8);
      const sources = new Set<string>();
      for (const document of byName.documents) {
        expect(document.sourceUri.length).toBeGreaterThan(0);
        expect(document.filename).toMatch(/^doc-\d+\.md$/);
        expect(document.snippet.length).toBeGreaterThan(0);
        expect(document.snippet.length).toBeLessThanOrEqual(240);
        expect(document.recordedAt).toBeGreaterThan(0);
        sources.add(document.sourceUri);
      }
      expect(sources.size).toBe(byName.documents.length);

      // A curated cross-edge to an already rendered id is included only when the
      // caller passes that id in `existingIds`.
      const neighbor = byName.nodes.find((node) => node.id !== byName.center?.id);
      expect(neighbor).toBeDefined();
      const external = engine.writeGateway.upsertEntity({
        id: "ent_wave16_neighbor_extra",
        scopeId,
        name: "Neighbor Extra",
        normalizedName: "neighbor extra",
        kind: "manual",
        createdAt: engine.now(),
        createdBy: human.principalId,
      });
      engine.writeGateway.insertRelation({
        id: "rel_wave16_cross",
        scopeId,
        fromEntityId: neighbor?.id ?? "",
        toEntityId: external.id,
        predicate: "supports",
        weight: 7,
        createdAt: engine.now(),
      });

      const withoutExisting = queryGraphNeighborhood(engine.db, scopeId, {
        entity: "Aurora Alpha",
      });
      expect(
        withoutExisting.edges.some(
          (edge) => edge.source === external.id || edge.target === external.id,
        ),
      ).toBe(false);

      const withExisting = queryGraphNeighborhood(engine.db, scopeId, {
        entity: "Aurora Alpha",
        existingIds: [external.id],
      });
      const cross = withExisting.edges.find(
        (edge) => edge.source === external.id || edge.target === external.id,
      );
      expect(cross).toBeDefined();
      expect(cross?.predicate).toBe("supports");
      expect(cross?.weight).toBe(7);

      const missing = queryGraphNeighborhood(engine.db, scopeId, {
        entity: "zzz-not-a-real-entity",
      });
      expect(missing.center).toBeNull();
      expect(missing.nodes).toEqual([]);
      expect(missing.edges).toEqual([]);
      expect(missing.documents).toEqual([]);
    } finally {
      engine.close();
    }
  });
});

describe("listScopeDocuments", () => {
  test("groups chunks per document, infers source types, filters and paginates", async () => {
    const engine = new CortexEngine();
    const human = generateKeypair("human:wave16-docs", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ name: "wave16-docs", kind: "private" }, human);
    try {
      const quarterly = [
        "# Quarterly report\nRevenue grew twelve percent across the quarter.",
        "# Quarterly report\nGross margin improved by two points this quarter.",
        "# Quarterly report\nHiring stayed flat while retention improved.",
      ];
      const batch = await engine.recordEvidenceBatch(
        [
          ...quarterly.map((content) => ({
            scopeId: scope.id,
            content,
            sourceUri: "upload://reports/quarterly.md",
            sourceClass: "bulk_upload",
            metadata: { title: "Quarterly report", format: "md", byteLength: 1_024 },
            assertedBy: human.principalId,
            cryptoShred: false,
          })),
          {
            scopeId: scope.id,
            content: "# Install\nRun the installer and restart the daemon.",
            sourceUri: "github://acme/repo/docs/setup.md",
            sourceClass: "github",
            metadata: { title: "Install guide" },
            assertedBy: human.principalId,
            cryptoShred: false,
          },
          {
            scopeId: scope.id,
            content: "# Install\nVerify the daemon status after restart.",
            sourceUri: "github://acme/repo/docs/setup.md",
            sourceClass: "github",
            assertedBy: human.principalId,
            cryptoShred: false,
          },
          {
            scopeId: scope.id,
            content: "# Leave policy\nEmployees receive twenty-five days of leave.",
            sourceUri: "file://handbook/leave.md",
            sourceClass: "local_file",
            assertedBy: human.principalId,
            cryptoShred: false,
          },
          {
            scopeId: scope.id,
            content: "# Incident 42\nAPI latency exceeded the p99 budget for six minutes.",
            sourceUri: "https://api.example.org/incidents/42",
            sourceClass: "api",
            metadata: { title: "Incident 42", format: "json" },
            assertedBy: human.principalId,
            cryptoShred: false,
          },
        ],
        human,
      );
      expect(batch.records.length).toBe(7);

      const all = listScopeDocuments(engine.db, scope.id);
      expect(all.total).toBe(4);
      expect(all.limit).toBe(50);
      expect(all.offset).toBe(0);
      expect(all.documents.length).toBe(4);

      const report = all.documents.find((doc) => doc.sourceUri === "upload://reports/quarterly.md");
      expect(report).toBeDefined();
      expect(report?.chunkCount).toBe(3);
      expect(report?.sourceType).toBe("upload");
      expect(report?.filename).toBe("quarterly.md");
      expect(report?.title).toBe("Quarterly report");
      expect(report?.format).toBe("md");
      expect(report?.totalBytes).toBe(1_024);

      const github = all.documents.find((doc) =>
        doc.sourceUri.startsWith("github://acme/repo/"),
      );
      expect(github?.chunkCount).toBe(2);
      expect(github?.sourceType).toBe("github");
      expect(github?.filename).toBe("setup.md");
      expect(github?.title).toBe("Install guide");
      expect(github?.format).toBe("md");

      const handbook = all.documents.find((doc) => doc.sourceUri === "file://handbook/leave.md");
      expect(handbook?.sourceType).toBe("upload");
      expect(handbook?.filename).toBe("leave.md");

      const incident = all.documents.find((doc) =>
        doc.sourceUri.startsWith("https://api.example.org/"),
      );
      expect(incident?.sourceType).toBe("api");
      expect(incident?.title).toBe("Incident 42");
      expect(incident?.format).toBe("json");

      // Case-insensitive substring search over URI / filename / title.
      const found = listScopeDocuments(engine.db, scope.id, { query: "QUARTERLY" });
      expect(found.total).toBe(1);
      expect(found.documents[0]?.filename).toBe("quarterly.md");
      const byFilename = listScopeDocuments(engine.db, scope.id, { query: "leave" });
      expect(byFilename.total).toBe(1);
      expect(byFilename.documents[0]?.sourceType).toBe("upload");

      // Source-type filters match the inferred classification.
      const onlyGithub = listScopeDocuments(engine.db, scope.id, { sourceType: "github" });
      expect(onlyGithub.total).toBe(1);
      expect(onlyGithub.documents[0]?.sourceType).toBe("github");
      const onlyUpload = listScopeDocuments(engine.db, scope.id, { sourceType: "upload" });
      expect(onlyUpload.total).toBe(2);
      const onlyApi = listScopeDocuments(engine.db, scope.id, { sourceType: "api" });
      expect(onlyApi.total).toBe(1);

      // Pagination: stable pages, no overlap, and a clamped page size.
      const pageOne = listScopeDocuments(engine.db, scope.id, { limit: 2, offset: 0 });
      const pageTwo = listScopeDocuments(engine.db, scope.id, { limit: 2, offset: 2 });
      expect(pageOne.documents.length).toBe(2);
      expect(pageTwo.documents.length).toBe(2);
      const overlap = pageOne.documents.filter((doc) =>
        pageTwo.documents.some((other) => other.sourceUri === doc.sourceUri),
      );
      expect(overlap.length).toBe(0);
      expect(listScopeDocuments(engine.db, scope.id, { limit: 1_000 }).limit).toBe(200);
      expect(listScopeDocuments(engine.db, scope.id, { limit: 0 }).limit).toBe(1);
    } finally {
      engine.close();
    }
  });
});
