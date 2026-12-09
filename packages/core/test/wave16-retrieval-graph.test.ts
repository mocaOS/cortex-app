/**
 * Wave 16D — retrieval-quality and graph-lookup regressions.
 *
 * Four production failures are pinned here, all black-box over `CortexEngine`:
 *
 * 1. CID-encoded PDF symbol soup that happens to contain a real name must not
 *    outrank readable prose about that name.
 * 2. `lookupEntity()` must return the indexed entity first, its weighted
 *    neighborhood, and source-deduplicated evidence.
 * 3. `searchCommunities()` must resolve a query to the right thematic cluster
 *    and leave unrelated clusters out.
 * 4. On a large corpus, the rerank window and the returned top-k must cover
 *    distinct sources instead of ten chunks from one transcript.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
  type Reranker,
  type RerankResult,
} from "../src/index.ts";

const FTS_ONLY = { embedderId: "test:fts-only" };

function setup(options: { reranker?: Reranker } = {}) {
  const engine = new CortexEngine(options.reranker ? { reranker: options.reranker } : {});
  const human = generateKeypair("human:wave16-curator", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "wave16", kind: "private" }, human);
  return { engine, human, scopeId: scope.id };
}

/** Deterministic symbol soup standing in for a PDF page without a ToUnicode map. */
const GARBLED_PDF = "&#.$-+&.$#-+%' &/#$-+' ".repeat(15) + "Colborn Bell";

const CLEAN_MOCA_PROSE =
  "Colborn Bell founded the Museum of Crypto Art (MOCA) in 2020. He is a collector " +
  "and curator who built MOCA into a digital art institution supporting " +
  "crypto-native artists worldwide.";

describe("garbled PDF demotion", () => {
  test("readable prose about an entity outranks symbol soup that names it", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const garbled = await engine.recordEvidence(
        {
          scopeId,
          content: GARBLED_PDF,
          sourceClass: "upload",
          sourceUri: "upload://moca-garbled.pdf",
          assertedBy: human.principalId,
          cryptoShred: false,
        },
        human,
      );
      const clean = await engine.recordEvidence(
        {
          scopeId,
          content: CLEAN_MOCA_PROSE,
          sourceClass: "upload",
          sourceUri: "upload://moca-profile.md",
          assertedBy: human.principalId,
          cryptoShred: false,
        },
        human,
      );

      // Default relevance floor: the garbled chunk is fused but demoted below
      // the floor, so the readable passage is the only answer.
      const strict = await engine.recall({
        scopeId,
        query: "who is Colborn Bell?",
        k: 5,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(strict.status).toBe("ok");
      expect(strict.items[0]?.id).toBe(clean.id);
      expect(strict.items.some((item) => item.id === garbled.id)).toBe(false);

      // Open the floor to observe the ordering directly: the quality
      // multiplier keeps the symbol soup strictly behind the prose.
      const relaxed = await engine.recall({
        scopeId,
        query: "who is Colborn Bell?",
        k: 5,
        maxTokens: 100_000,
        minRelevance: 0,
        ...FTS_ONLY,
      });
      expect(relaxed.items[0]?.id).toBe(clean.id);
      const garbledIndex = relaxed.items.findIndex((item) => item.id === garbled.id);
      expect(garbledIndex).toBeGreaterThan(0);
      expect(relaxed.items[0]!.score).toBeGreaterThan(relaxed.items[garbledIndex]!.score);
    } finally {
      engine.close();
    }
  });
});

const AURORA_DOC_COUNT = 10;

function auroraDoc(index: number) {
  return [
    `Aurora Gateway deployment note ${index}.`,
    `Aurora Gateway serves the ledger batch ${index} in Frankfurt.`,
    "Aurora Gateway stores every settlement on PostgreSQL 17 in Frankfurt, and",
    "Frankfurt operators replay the Aurora Gateway ledger during drills.",
  ].join("\n\n");
}

async function seedAurora(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
): Promise<string[]> {
  const batch = await engine.recordEvidenceBatch(
    Array.from({ length: AURORA_DOC_COUNT }, (_, index) => ({
      scopeId,
      content: auroraDoc(index),
      sourceClass: "upload",
      sourceUri: `upload://aurora-${index}.md`,
      assertedBy: human.principalId,
      cryptoShred: false,
    })),
    human,
  );
  expect(batch.records.length).toBe(AURORA_DOC_COUNT);
  return batch.records.map((record) => record.id);
}

describe("lookupEntity", () => {
  test("returns the exact entity first with weighted neighbors and de-duplicated evidence", async () => {
    const { engine, human, scopeId } = setup();
    try {
      await seedAurora(engine, human, scopeId);
      const promoted = engine.promoteAutoGraph(scopeId);
      expect(promoted.entities).toBeGreaterThanOrEqual(3);

      const result = engine.lookupEntity(scopeId, "Aurora Gateway");
      expect(result.scopeId).toBe(scopeId);
      expect(result.query).toBe("Aurora Gateway");
      expect(result.matches.length).toBeGreaterThan(0);

      const top = result.matches[0]!;
      expect(top.normalizedName).toBe("aurora gateway");
      expect(top.docFreq).toBeGreaterThanOrEqual(AURORA_DOC_COUNT);
      expect(top.relationCount).toBeGreaterThan(0);

      // Neighbors: every recurring co-entity is reachable and ordered by
      // weight (descending) so the strongest relation leads.
      const neighborNames = top.neighbors.map((neighbor) => neighbor.normalizedName);
      expect(neighborNames).toContain("frankfurt");
      expect(neighborNames).toContain("postgresql");
      for (let index = 1; index < top.neighbors.length; index += 1) {
        expect(top.neighbors[index - 1]!.weight).toBeGreaterThanOrEqual(
          top.neighbors[index]!.weight,
        );
      }

      // Evidence: active passages only, and at most one per source document.
      expect(top.evidence.length).toBeGreaterThan(0);
      const sourceUris = top.evidence.map((evidence) => evidence.sourceUri);
      expect(sourceUris.every((uri) => uri !== undefined)).toBe(true);
      expect(new Set(sourceUris).size).toBe(sourceUris.length);
      expect(new Set(sourceUris).size).toBeGreaterThanOrEqual(5);
      for (const evidence of top.evidence) {
        expect(evidence.content.toLowerCase()).toContain("aurora gateway");
      }
    } finally {
      engine.close();
    }
  });

  test("substring lookups resolve to the full entity name", async () => {
    const { engine, human, scopeId } = setup();
    try {
      await seedAurora(engine, human, scopeId);
      engine.promoteAutoGraph(scopeId);

      const result = engine.lookupEntity(scopeId, "Aurora");
      expect(result.matches.length).toBeGreaterThan(0);
      expect(result.matches[0]?.normalizedName).toBe("aurora gateway");
      expect(result.matches[0]?.docFreq).toBeGreaterThanOrEqual(AURORA_DOC_COUNT);
    } finally {
      engine.close();
    }
  });
});

function clusterDoc(topic: string, place: string, artifact: string, index: number) {
  return [
    `${topic} quarterly report ${index}.`,
    `${topic} operates its ${artifact} programme in ${place}.`,
    `${topic} engineers in ${place} ship ${artifact} batches every week.`,
    `The ${topic} board meets in ${place} to review ${artifact} quality.`,
  ].join("\n\n");
}

describe("searchCommunities", () => {
  test("resolves a query to its thematic cluster and excludes unrelated clusters", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const auroraUris: string[] = [];
      const balticUris: string[] = [];
      await engine.recordEvidenceBatch(
        [
          ...Array.from({ length: 5 }, (_, index) => {
            const uri = `upload://aurora-payment-gateway-${index}.md`;
            auroraUris.push(uri);
            return {
              scopeId,
              content: clusterDoc("Aurora Payment Gateway", "Frankfurt", "ledger", index),
              sourceClass: "upload",
              sourceUri: uri,
              assertedBy: human.principalId,
              cryptoShred: false,
            };
          }),
          ...Array.from({ length: 5 }, (_, index) => {
            const uri = `upload://baltic-steel-foundry-${index}.md`;
            balticUris.push(uri);
            return {
              scopeId,
              content: clusterDoc("Baltic Steel Foundry", "Gdansk", "steel", index),
              sourceClass: "upload",
              sourceUri: uri,
              assertedBy: human.principalId,
              cryptoShred: false,
            };
          }),
        ],
        human,
      );
      engine.promoteAutoGraph(scopeId);

      const result = engine.searchCommunities(scopeId, "Aurora");
      expect(result.totalCommunities).toBeGreaterThanOrEqual(2);
      expect(result.matches.length).toBeGreaterThan(0);

      const top = result.matches[0]!;
      expect(top.label.toLowerCase()).toContain("aurora");
      expect(top.entityNames.join(" ").toLowerCase()).toContain("aurora");
      expect(top.score).toBeGreaterThan(0);

      // Every hit points at Aurora, and the detected Aurora cluster owns the
      // Aurora evidence rather than the Baltic one.
      for (const match of result.matches) {
        expect(match.entityNames.join(" ").toLowerCase()).not.toContain("baltic");
      }
      const auroraEvidence = top.evidenceIds.filter((id) =>
        engine
          .getEvidence(id)
          ?.sourceUri?.startsWith("upload://aurora-payment-gateway-"),
      );
      expect(auroraEvidence.length).toBeGreaterThan(0);
      expect(balticUris.length).toBe(5);
      expect(auroraUris.length).toBe(5);
    } finally {
      engine.close();
    }
  });
});

/** Records every document list it is asked to score. */
class RecordingReranker implements Reranker {
  readonly id = "test:recording-reranker";
  readonly calls: string[][] = [];

  async rerank(_query: string, documents: string[]): Promise<RerankResult[]> {
    this.calls.push([...documents]);
    return documents
      .map((document, index) => ({
        index,
        score: document.includes("profile-marker")
          ? 1
          : document.includes("Transcript turn")
            ? 0.5
            : 0.2,
      }))
      .sort((a, b) => b.score - a.score || a.index - b.index);
  }
}

const TRANSCRIPT_URI = "upload://transcript.md";
const PROFILE_URIS = ["upload://profile-1.md", "upload://profile-2.md", "upload://profile-3.md"];

/** 400-char substantive paragraph that repeats the query entity. */
function cobaltProfile(index: number): string {
  return [
    `Profile ${index}. profile-marker-${index} Cobalt Lattice is a distributed coordination protocol.`,
    "Cobalt Lattice routes work across nodes and Cobalt Lattice keeps a verifiable",
    "log of every transaction so operators can audit the mesh, compare replica",
    "state, and reconcile divergent batches. Cobalt Lattice rollout notes follow.",
  ].join(" ");
}

describe("large-scope rerank window diversity", () => {
  test("the reranker sees every distinct article and top-k spans multiple sources", async () => {
    const reranker = new RecordingReranker();
    const { engine, human, scopeId } = setup({ reranker });
    try {
      const fillers = Array.from({ length: 520 }, (_, index) => ({
        scopeId,
        content:
          `Filler note ${index} mentions Cobalt Lattice in passing during routine ` +
          "office logistics and calendar housekeeping.",
        sourceClass: "test",
        sourceUri: `upload://filler-${index}.md`,
        assertedBy: human.principalId,
        cryptoShred: false,
      }));
      const transcript = Array.from({ length: 10 }, (_, index) => ({
        scopeId,
        content:
          `Transcript turn ${index}. Cobalt Lattice came up again in the weekly standup. ` +
          "Cobalt Lattice rollout timeline and open questions were discussed, and " +
          "Cobalt Lattice owners promised an update next week.",
        sourceClass: "test",
        sourceUri: TRANSCRIPT_URI,
        assertedBy: human.principalId,
        cryptoShred: false,
      }));
      const profiles = PROFILE_URIS.map((sourceUri, index) => ({
        scopeId,
        content: cobaltProfile(index + 1),
        sourceClass: "test",
        sourceUri,
        assertedBy: human.principalId,
        cryptoShred: false,
      }));

      const batch = await engine.recordEvidenceBatch(
        [...fillers, ...transcript, ...profiles],
        human,
      );
      expect(batch.records.length).toBe(533);

      const response = await engine.recall({
        scopeId,
        query: "Cobalt Lattice",
        k: 6,
        maxTokens: 100_000,
        rerank: true,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      expect(response.stats.reranked).toBe(true);
      expect(reranker.calls.length).toBe(1);

      const window = reranker.calls[0]!;
      // The rerank window is bounded and source-diverse: one transcript can
      // never fill it with ten near-identical chunks.
      expect(window.length).toBeLessThanOrEqual(40);
      const transcriptChunks = window.filter((document) => document.includes("Transcript turn"));
      expect(transcriptChunks.length).toBeLessThanOrEqual(2);
      expect(transcriptChunks.length).toBeLessThan(transcript.length);
      // Every distinct article made it into the window.
      for (let index = 1; index <= PROFILE_URIS.length; index += 1) {
        expect(window.some((document) => document.includes(`profile-marker-${index}`))).toBe(true);
      }

      // The returned top-k is theme-diverse across sources, not copies of the
      // transcript.
      expect(response.items.length).toBe(6);
      const returnedUris = response.items.map((item) => item.sourceUri ?? "");
      expect(new Set(returnedUris).size).toBeGreaterThanOrEqual(3);
      expect(returnedUris.filter((uri) => uri === TRANSCRIPT_URI).length).toBeLessThanOrEqual(2);
    } finally {
      engine.close();
    }
  });
});
