/**
 * Wave 6 — three general-purpose KG upgrades.
 *
 * 1. Title-anchor entity boost: a document whose own canonical title *is* a
 *    query entity phrase outranks a passage that only mentions the name in
 *    passing.
 * 2. Community-aware global diversity: a broad query spans distinct thematic
 *    clusters even when one cluster owns four high-BM25 chunks with distinct
 *    `sourceUri`s (which the source pass cannot see).
 * 3. Recognition-memory hook: the opt-in, batched `DecisionModel` screen drops
 *    noisy distractors and keeps the genuinely relevant passage.
 *
 * Every assertion is black-box over the public engine API.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  type DecisionModel,
  type DecisionRequest,
  type DecisionResponse,
  type PrincipalKeypair,
} from "../src/index.ts";

const FTS_ONLY = { embedderId: "test:fts-only" };

function setup(options: { decisionModel?: DecisionModel } = {}) {
  const engine = new CortexEngine(
    options.decisionModel ? { decisionModel: options.decisionModel } : {},
  );
  const human = generateKeypair("human:wave6-curator", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "wave6", kind: "private" }, human);
  return { engine, human, scopeId: scope.id };
}

async function add(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  content: string,
  extra: Record<string, unknown> = {},
) {
  return engine.recordEvidence(
    {
      scopeId,
      content,
      sourceClass: "test",
      assertedBy: signer.principalId,
      cryptoShred: false,
      ...extra,
    },
    signer,
  );
}

describe("title-anchor entity boost", () => {
  test("canonical titled page outranks a passage that only mentions the name", async () => {
    const { engine, human, scopeId } = setup();
    try {
      // Canonical page: the phrase is the document's own title.
      const canonical = await add(
        engine,
        human,
        scopeId,
        "Aurora Payment Service\nAurora Payment Service is a settlement gateway.",
      );
      // Glancing mention: repeats the phrase and the query term so BM25 ranks
      // it first, but its own title is unrelated to the query.
      const glancing = await add(
        engine,
        human,
        scopeId,
        "Market Note\nAurora Payment Service settlement notes. " +
          "The Aurora Payment Service settlement clears funds for Aurora Payment Service.",
      );

      const response = await engine.recall({
        scopeId,
        query: "Aurora Payment Service settlement",
        k: 5,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      const canonicalRank = response.items.findIndex((item) => item.id === canonical.id);
      const glancingRank = response.items.findIndex((item) => item.id === glancing.id);
      expect(canonicalRank).toBeGreaterThanOrEqual(0);
      expect(canonicalRank).toBeLessThan(glancingRank);
    } finally {
      engine.close();
    }
  });
});

describe("community-aware global diversity", () => {
  test("a broad query spans three communities despite one dominant cluster", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const query = "What are the main risks across all plants?";
      const dominant: string[] = [];
      // Cluster A: four high-BM25 chunks with distinct sourceUris. The source
      // pass treats each as a unique source, so only community coverage can
      // stop them from filling top-k.
      for (let i = 0; i < 4; i += 1) {
        const record = await add(
          engine,
          human,
          scopeId,
          `Supply Chain Risk\n${query} Supply chain risk review ${i}: main risks across all plants. ` +
            `Supply chain risk, main risks, all plants.`,
          { sourceUri: `https://supply.example.org/chunk/${i}` },
        );
        dominant.push(record.id);
      }
      // Cluster B: two chunks sharing a distinct titled entity.
      for (let i = 0; i < 2; i += 1) {
        await add(
          engine,
          human,
          scopeId,
          `Workforce Safety\nMain risks across all plants include workforce safety ${i}.`,
          { sourceUri: `https://workforce.example.org/chunk/${i}` },
        );
      }
      // Cluster C: two chunks sharing another distinct titled entity.
      for (let i = 0; i < 2; i += 1) {
        await add(
          engine,
          human,
          scopeId,
          `Carbon Emissions\nMain risks across all plants include carbon emissions ${i}.`,
          { sourceUri: `https://carbon.example.org/chunk/${i}` },
        );
      }

      const communities = engine.detectCommunities(scopeId);
      const communityOf = new Map<string, string>();
      for (const community of communities) {
        for (const evidenceId of community.evidenceIds) {
          if (!communityOf.has(evidenceId)) communityOf.set(evidenceId, community.id);
        }
      }

      const response = await engine.recall({
        scopeId,
        query,
        k: 5,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      const topIds = response.items.map((item) => item.id);
      // The dominant cluster may fill at most two of the top five.
      const dominantInTop = topIds.filter((id) => dominant.includes(id)).length;
      expect(dominantInTop).toBeLessThanOrEqual(2);
      // And the top five must span at least three detected communities.
      const spans = new Set(
        topIds
          .map((id) => communityOf.get(id))
          .filter((communityId): communityId is string => communityId !== undefined),
      );
      expect(spans.size).toBeGreaterThanOrEqual(3);
    } finally {
      engine.close();
    }
  });
});

/**
 * Mock decision model: the recognition questions carry the passage in their
 * context, so a passage labelled "distractor" scores low and everything else
 * scores high. Non-recognition questions (the write-time injection screen) are
 * answered 0 so ingestion is unaffected.
 */
class RecognitionStub implements DecisionModel {
  readonly id = "test:recognition";
  calls = 0;

  async decide(request: DecisionRequest): Promise<DecisionResponse> {
    this.calls += 1;
    const answers = request.questions.map((question, index) => {
      const isRecognition = question.id?.startsWith("is_relevant_to_query:") ?? false;
      const probability = isRecognition
        ? (question.context ?? "").includes("distractor")
          ? 0.05
          : 0.95
        : 0;
      return { kind: question.kind, index, probability };
    });
    return { model: this.id, answers };
  }
}

describe("recognition-memory hook", () => {
  test("filters noisy distractors and keeps the relevant passage", async () => {
    const decisionModel = new RecognitionStub();
    const { engine, human, scopeId } = setup({ decisionModel });
    try {
      const relevant = await add(
        engine,
        human,
        scopeId,
        "Capital of France\nThe capital of France is Paris.",
      );
      const distractors: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const record = await add(
          engine,
          human,
          scopeId,
          `France capital distractor ${i}: a capital weather report, France capital traffic, ` +
            `capital France capital France. distractor.`,
        );
        distractors.push(record.id);
      }

      const response = await engine.recall({
        scopeId,
        query: "What is the capital of France?",
        k: 4,
        maxTokens: 100_000,
        recognitionMemory: true,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      expect(response.stats.recognitionMemory).toBe(true);
      expect(response.stats.recognitionFiltered ?? 0).toBeGreaterThanOrEqual(1);
      expect(response.items[0]?.id).toBe(relevant.id);
      const distractorInTop = response.items.filter((item) =>
        distractors.includes(item.id),
      );
      expect(distractorInTop.length).toBeLessThan(distractors.length);
    } finally {
      engine.close();
    }
  });

  test("default recall makes no recognition decision call", async () => {
    const decisionModel = new RecognitionStub();
    const { engine, human, scopeId } = setup({ decisionModel });
    try {
      await add(engine, human, scopeId, "Capital of France\nThe capital of France is Paris.");
      const writes = decisionModel.calls;
      const response = await engine.recall({
        scopeId,
        query: "capital of France",
        k: 3,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      expect(response.stats.recognitionMemory).toBe(false);
      expect(decisionModel.calls).toBe(writes);
    } finally {
      engine.close();
    }
  });
});
