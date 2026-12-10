/**
 * Wave 7 — cognitive retrieval and bulk ingest.
 *
 * 1. Iterative multi-hop expansion: a mock `QueryDecomposer` returns ordered
 *    sub-queries; the rare bridge entity exposed by hop 1 is injected into hop
 *    2's search string, and a synonym leg lifts a biomedical paraphrase.
 * 2. Active round-robin community selection: a global query covers every
 *    thematic cluster even when an adversarial cross-encoder prefers one.
 * 3. `compileCommunitySummaries()` provenance, and the `forget()` cascade that
 *    retracts a community summary and queues its rebuild.
 * 4. `recordEvidenceBatch()`: one batched embedding pass, one atomic
 *    transaction, clean tombstone blocking and an intact audit chain.
 *
 * Everything is black-box over the public engine API.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  HttpQueryDecomposer,
  type Embedder,
  type PrincipalKeypair,
  type QueryDecomposer,
  type QueryExpansion,
  type RerankResult,
  type Reranker,
} from "../src/index.ts";

const FTS_ONLY = { embedderId: "test:fts-only" };

function setup(options: ConstructorParameters<typeof CortexEngine>[0] = {}) {
  const engine = new CortexEngine(options);
  const human = generateKeypair("human:wave7-curator", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "wave7", kind: "private" }, human);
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

/** Mock decomposer with call counters so zero-regression is testable. */
class StubExpander implements QueryDecomposer {
  readonly id = "test:expander";
  expandCalls = 0;
  decomposeCalls = 0;
  constructor(private readonly expansion: QueryExpansion) {}

  async expand(): Promise<QueryExpansion> {
    this.expandCalls += 1;
    return this.expansion;
  }

  async decompose(): Promise<string[]> {
    this.decomposeCalls += 1;
    return this.expansion.subQueries;
  }
}

/**
 * Evidence-guided decomposer: Hop-1 decomposition is intentionally blind, and
 * only the follow-up call — which receives what Hop-1 actually retrieved — can
 * name the bridge entity. That is exactly the IRCoT shape under test.
 */
class EvidenceGuidedExpander implements QueryDecomposer {
  readonly id = "test:evidence-guided";
  followUpCalls = 0;
  seenSnippets: string[][] = [];
  constructor(private readonly hop1Query: string) {}

  async decompose(): Promise<string[]> {
    return [this.hop1Query];
  }

  async expand(): Promise<QueryExpansion> {
    return { subQueries: [this.hop1Query], synonyms: [] };
  }

  async followUp(_query: string, hop1Snippets: string[]): Promise<string[]> {
    this.followUpCalls += 1;
    this.seenSnippets.push(hop1Snippets);
    // The bridge name is grep-ed out of the snippet, never the question.
    return hop1Snippets.some((snippet) => snippet.includes("Ilya Marnov"))
      ? ["Ilya Marnov chancellor"]
      : [];
  }
}

describe("iterative multi-hop IRCoT expansion", () => {
  test("bridge injection lifts a hidden 2nd-hop answer the flat query cannot reach", async () => {
    const expander = new StubExpander({
      subQueries: ["Jolvane syndrome discoverer", "university employed professor"],
      synonyms: [],
    });
    const { engine, human, scopeId } = setup({ queryDecomposer: expander });
    try {
      // Hop 1 — states the discovery and names the hidden bridge.
      const discovery = await add(
        engine,
        human,
        scopeId,
        "Jolvane syndrome\nJolvane syndrome was discovered by Ilya Marnov in 1994.",
      );
      // Hop 2 — never repeats "Jolvane" or "discoverer"; reachable only
      // through the bridge name injected into sub-query 2.
      const employer = await add(
        engine,
        human,
        scopeId,
        "Brackenhill University\nIlya Marnov was employed as a professor of medicine at Brackenhill University.",
      );
      // Distractors repeat the flat query's words so they outrank hop 2.
      for (let i = 0; i < 4; i += 1) {
        await add(
          engine,
          human,
          scopeId,
          `University employer notes ${i}\nMany universities employ professors of medicine; an employer of discoverers.`,
        );
      }

      const query = "University employer of the Jolvane syndrome discoverer";
      const baseline = await engine.recall({
        scopeId,
        query,
        k: 3,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(baseline.items.map((item) => item.id)).not.toContain(employer.id);
      expect(expander.expandCalls).toBe(0);

      const expanded = await engine.recall({
        scopeId,
        query,
        k: 3,
        maxTokens: 100_000,
        useDecomposer: true,
        ...FTS_ONLY,
      });
      // One model call, and the deterministic `decompose()` fallback is unused.
      expect(expander.expandCalls).toBe(1);
      expect(expander.decomposeCalls).toBe(0);
      const ids = expanded.items.map((item) => item.id);
      expect(ids).toContain(discovery.id);
      expect(ids).toContain(employer.id);
      expect(ids.indexOf(employer.id)).toBeLessThanOrEqual(2);
    } finally {
      engine.close();
    }
  });

  test("synonym-augmented FTS lifts a paraphrase-only biomedical abstract", async () => {
    const expander = new StubExpander({
      // A short claim: the model returns only synonym equivalents, no atomic
      // sub-queries — exactly the SciFact shape.
      subQueries: [],
      synonyms: ["heart attack", "CRP"],
    });
    const { engine, human, scopeId } = setup({ queryDecomposer: expander });
    try {
      // Gold: contains none of the query's surface tokens, only synonyms.
      const gold = await add(
        engine,
        human,
        scopeId,
        "Cohort abstract\nHeart attack cases carried CRP in the cohort.",
      );
      for (let i = 0; i < 6; i += 1) {
        await add(
          engine,
          human,
          scopeId,
          `Review abstract ${i}\nMyocardial infarction was discussed in review ${i}; ` +
            `infarction and C-reactive protein were measured.`,
        );
      }

      const query = "Does myocardial infarction raise C-reactive protein?";
      const baseline = await engine.recall({
        scopeId,
        query,
        k: 3,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(baseline.items.map((item) => item.id)).not.toContain(gold.id);

      const expanded = await engine.recall({
        scopeId,
        query,
        k: 3,
        maxTokens: 100_000,
        useDecomposer: true,
        ...FTS_ONLY,
      });
      const ids = expanded.items.map((item) => item.id);
      expect(ids).toContain(gold.id);
      expect(ids.indexOf(gold.id)).toBeLessThanOrEqual(2);
    } finally {
      engine.close();
    }
  });

  test("evidence-guided follow-up lifts a hidden 3rd-hop answer named only in Hop-1", async () => {
    const expander = new EvidenceGuidedExpander("Jolvane syndrome discoverer");
    const { engine, human, scopeId } = setup({ queryDecomposer: expander });
    try {
      // Hop 1 — states the discovery and names the bridge, which the question
      // itself never mentions.
      const discovery = await add(
        engine,
        human,
        scopeId,
        "Jolvane syndrome\nJolvane syndrome was discovered by Ilya Marnov in 1994.",
      );
      // Final hop — shares no token with the question: only the bridge name
      // Hop-1 read can reach it.
      const chancellor = await add(
        engine,
        human,
        scopeId,
        "Brackenhill University\nIlya Marnov has served as chancellor of Brackenhill University since 2001.",
      );
      // Distractors repeat the question's own words so the flat query and the
      // blind Hop-1 decomposition both stay on the discovery passage.
      for (let i = 0; i < 8; i += 1) {
        await add(
          engine,
          human,
          scopeId,
          `Academy ${i}\nThe academy of faculty ${i} honours its discoverer each year with a prize.`,
        );
      }

      const query = "Which academy honours the Jolvane syndrome discoverer?";
      const baseline = await engine.recall({
        scopeId,
        query,
        k: 5,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(baseline.items.map((item) => item.id)).not.toContain(chancellor.id);
      expect(expander.followUpCalls).toBe(0);

      const guided = await engine.recall({
        scopeId,
        query,
        k: 5,
        maxTokens: 100_000,
        useDecomposer: true,
        ...FTS_ONLY,
      });
      // A targeted_bridge policy plans up to two evidence-conditioned rounds
      // (`heavyRounds: 3`): the first reads Hop-1 and names the bridge, the
      // second reads that hop's passage. The duplicate-follow-up early stop
      // keeps it to two, never a third call that only echoes a seen query.
      expect(expander.followUpCalls).toBeGreaterThanOrEqual(1);
      expect(expander.followUpCalls).toBeLessThanOrEqual(2);
      expect(expander.seenSnippets[0]!.join(" ")).toContain("Ilya Marnov");
      const ids = guided.items.map((item) => item.id);
      expect(ids).toContain(discovery.id);
      expect(ids).toContain(chancellor.id);
      expect(ids.indexOf(chancellor.id)).toBeLessThanOrEqual(4);
    } finally {
      engine.close();
    }
  });

  test("HttpQueryDecomposer sends seed 42 and turns Hop-1 snippets into follow-up queries", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(body);
      const messages = body.messages as Array<{ role: string; content: string }>;
      const system = messages[0]?.content ?? "";
      const content = system.includes("follow_up_queries")
        ? '{"follow_up_queries":["Ilya Marnov chancellor","Brackenhill University chancellor"]}'
        : '{"sub_queries":["jolvane syndrome"],"synonyms":[]}';
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const decomposer = new HttpQueryDecomposer({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
      fetch: fakeFetch,
    });

    await decomposer.expand("Who is the chancellor of the Jolvane syndrome discoverer?");
    const followUp = await decomposer.followUp(
      "Who is the chancellor of the Jolvane syndrome discoverer?",
      ["Jolvane syndrome was discovered by Ilya Marnov in 1994.", "Unrelated snippet."],
    );
    expect(followUp).toEqual(["Ilya Marnov chancellor", "Brackenhill University chancellor"]);
    expect(bodies.length).toBe(2);
    for (const body of bodies) {
      expect(body.seed).toBe(42);
      expect(body.temperature).toBe(0);
      expect(body.response_format).toEqual({ type: "json_object" });
    }
    const followUpMessages = bodies[1]!.messages as Array<{ role: string; content: string }>;
    expect(followUpMessages[0]!.content).toContain("follow_up_queries");
    expect(followUpMessages[1]!.content).toContain("Ilya Marnov");
    expect(followUpMessages[1]!.content).toContain("Question:");
  });
});

/**
 * Adversarial cross-encoder: every document of one cluster scores 1, all
 * others 0. Exactly the failure a single-passage reranker produces on a global
 * query — it re-clusters top-k onto the one document family it recognises.
 */
class SingleCommunityReranker implements Reranker {
  readonly id = "test:single-community-reranker";
  constructor(private readonly marker: string) {}

  async rerank(_query: string, documents: string[]): Promise<RerankResult[]> {
    return documents
      .map((document, index) => ({
        index,
        score: document.includes(this.marker) ? 1 : 0,
      }))
      .sort((a, b) => b.score - a.score || a.index - b.index);
  }
}

describe("active round-robin community selection", () => {
  test("a global query covers four communities despite an adversarial reranker", async () => {
    const reranker = new SingleCommunityReranker("Supply Chain Risk");
    const { engine, human, scopeId } = setup({ reranker });
    try {
      const query = "What are the main risks across all plants?";
      const clusters: Array<{ title: string; ids: string[] }> = [];
      const titles = ["Supply Chain Risk", "Workforce Safety", "Carbon Emissions", "Water Discharge"];
      for (const title of titles) {
        const ids: string[] = [];
        for (let i = 0; i < 3; i += 1) {
          const record = await add(
            engine,
            human,
            scopeId,
            `${title}\n${query} ${title} review ${i}: main risks across all plants. ` +
              `${title}, main risks, all plants.`,
            { sourceUri: `https://${title.toLowerCase().replace(/\s+/gu, "-")}.example.org/${i}` },
          );
          ids.push(record.id);
        }
        clusters.push({ title, ids });
      }

      const communityOf = new Map<string, string>();
      for (const community of engine.detectCommunities(scopeId)) {
        for (const evidenceId of community.evidenceIds) {
          if (!communityOf.has(evidenceId)) communityOf.set(evidenceId, community.id);
        }
      }

      const response = await engine.recall({
        scopeId,
        query,
        k: 5,
        maxTokens: 100_000,
        rerank: true,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      expect(response.stats.reranked).toBe(true);
      const topIds = response.items.map((item) => item.id);
      // The adversarial reranker still gets its cluster to rank #1 …
      expect(topIds[0]).toBeDefined();
      expect(clusters[0]!.ids).toContain(topIds[0] as string);
      // … but round-robin coverage still returns every thematic cluster.
      const covered = clusters.filter((cluster) =>
        cluster.ids.some((id) => topIds.includes(id)),
      );
      expect(covered.length).toBe(4);
      const spans = new Set(
        topIds
          .map((id) => communityOf.get(id))
          .filter((communityId): communityId is string => communityId !== undefined),
      );
      expect(spans.size).toBeGreaterThanOrEqual(4);
    } finally {
      engine.close();
    }
  });
});

describe("community summaries and the forget cascade", () => {
  test("compiles kind=community beliefs and retracts one when a member evidence is forgotten", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const clusters: Array<{ title: string; ids: string[] }> = [];
      for (const title of ["Atlas Grid", "Borealis Rig"]) {
        const ids: string[] = [];
        for (let i = 0; i < 3; i += 1) {
          const record = await add(
            engine,
            human,
            scopeId,
            `${title}\n${title} site ${i} reports operating notes for the ${title} programme.`,
          );
          ids.push(record.id);
        }
        clusters.push({ title, ids });
      }

      const summaries = await engine.compileCommunitySummaries(scopeId, human);
      expect(summaries.length).toBeGreaterThanOrEqual(2);
      const parentsOf = (beliefId: string): string[] =>
        (engine.graphInspect(scopeId, { beliefId }).why?.derivedFrom ?? [])
          .filter((edge) => edge.parentType === "evidence")
          .map((edge) => edge.parentId);
      for (const summary of summaries) {
        expect(summary.kind).toBe("community");
        const parentIds = parentsOf(summary.id);
        expect(parentIds.length).toBeGreaterThanOrEqual(3);
      }

      // Every community summary must cite exactly its cluster's evidence.
      for (const cluster of clusters) {
        const summary = summaries.find((candidate) => {
          const parents = parentsOf(candidate.id);
          return cluster.ids.every((id) => parents.includes(id));
        });
        expect(summary).toBeDefined();
      }

      const target = summaries.find((summary) =>
        parentsOf(summary.id).includes(clusters[0]!.ids[0] as string),
      );
      expect(target).toBeDefined();
      const memberEvidence = clusters[0]!.ids[0] as string;

      const forgetResult = engine.forget(
        { evidenceId: memberEvidence, reason: "member evidence withdrawn" },
        human,
      );
      expect(forgetResult.retractedBeliefIds).toContain(target!.id);
      expect(forgetResult.rebuildWorkOrderIds.length).toBeGreaterThanOrEqual(1);
      expect(engine.getBelief(target!.id)?.standing).toBe("retracted");
    } finally {
      engine.close();
    }
  });
});

/** Deterministic counting embedder: proves batch count and zero per-item calls. */
class CountingEmbedder implements Embedder {
  readonly id = "test:counting-embedder";
  readonly dim = 64;
  embedCalls = 0;
  embedBatchCalls = 0;

  private vector(text: string): Float32Array {
    const out = new Float32Array(this.dim);
    const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    for (const token of tokens) {
      let hash = 0x811c9dc5;
      for (let i = 0; i < token.length; i += 1) {
        hash ^= token.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      const index = hash % this.dim;
      out[index] = (out[index] ?? 0) + 1;
    }
    let norm = 0;
    for (const value of out) norm += value * value;
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < out.length; i += 1) out[i] = (out[i] as number) / norm;
    return out;
  }

  async embed(text: string): Promise<Float32Array> {
    this.embedCalls += 1;
    return this.vector(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    this.embedBatchCalls += 1;
    return texts.map((text) => this.vector(text));
  }
}

describe("bulk batch ingest", () => {
  test("50 inputs: one batched embed pass per 32, tombstone blocking, intact audit chain", async () => {
    const embedder = new CountingEmbedder();
    const { engine, human, scopeId } = setup({ embedder });
    try {
      const poisonContent = "Poisoned passage about the Atlas programme.";
      const poison = await add(engine, human, scopeId, poisonContent);
      engine.forget({ evidenceId: poison.id, reason: "poisoned source" }, human);
      const perItemEmbeddingsBefore = embedder.embedCalls;

      const inputs = Array.from({ length: 49 }, (_, i) => ({
        scopeId,
        content: `Batch passage ${i}\nBatch passage ${i} records operating notes for programme ${i}.`,
        assertedBy: human.principalId,
        cryptoShred: false,
        sourceUri: `https://batch.example.org/${i}`,
      }));
      inputs.push({
        scopeId,
        content: poisonContent,
        assertedBy: human.principalId,
        cryptoShred: false,
        sourceUri: "https://batch.example.org/poison",
      });

      const result = await engine.recordEvidenceBatch(inputs, human);
      expect(result.records.length).toBe(49);
      expect(result.blocked.length).toBe(1);
      expect(result.blocked[0]!.tombstoneId.length).toBeGreaterThan(0);
      // 49 texts chunk into 32 + 17: exactly two batched calls, zero per-item.
      expect(result.embedBatches).toBe(2);
      expect(embedder.embedBatchCalls).toBe(2);
      expect(embedder.embedCalls).toBe(perItemEmbeddingsBefore);
      const seqs = result.records.map((record) => record.seq);
      expect(new Set(seqs).size).toBe(49);
      expect(result.firstSeq).toBe(Math.min(...seqs));
      expect(result.lastSeq).toBe(Math.max(...seqs));

      // Idempotent re-ingest: no new records, no new embedding calls.
      const again = await engine.recordEvidenceBatch(inputs, human);
      expect(again.records.length).toBe(0);
      expect(again.duplicates.length).toBe(49);
      expect(again.blocked.length).toBe(1);
      expect(embedder.embedBatchCalls).toBe(2);

      // A batch small enough for one chunk costs exactly one embedBatch call.
      const small = await engine.recordEvidenceBatch(
        Array.from({ length: 20 }, (_, i) => ({
          scopeId,
          content: `Small batch ${i}\nSmall batch passage ${i} for the second ingest wave.`,
          assertedBy: human.principalId,
          cryptoShred: false,
        })),
        human,
      );
      expect(small.records.length).toBe(20);
      expect(small.embedBatches).toBe(1);
      expect(embedder.embedBatchCalls).toBe(3);

      const chain = engine.verifyAuditChain();
      expect(chain.ok).toBe(true);
      for (const record of [...result.records, ...small.records]) {
        expect(record.signature.length).toBeGreaterThan(0);
        expect(engine.getEvidence(record.id)?.contentHash).toBe(record.contentHash);
      }
    } finally {
      engine.close();
    }
  });

  test("recordEvidenceBatch runs concurrent embedBatch waves bounded by embedConcurrency", async () => {
    let active = 0;
    let peak = 0;
    const base = new CountingEmbedder();
    const embedder: Embedder = {
      id: "test:parallel-embedder",
      dim: base.dim,
      embed: (text) => base.embed(text),
      embedBatch: async (texts) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        const vectors = await base.embedBatch(texts);
        active -= 1;
        return vectors;
      },
    };
    const { engine, human, scopeId } = setup({ embedder, embedConcurrency: 3 });
    try {
      // 130 inputs → 5 slices of 32/32/32/32/2; concurrency=3 should peak at 3 (never 5).
      const inputs = Array.from({ length: 130 }, (_, i) => ({
        scopeId,
        content: `Parallel batch note ${i} covering subsystem alpha-${i}.`,
        assertedBy: human.principalId,
        cryptoShred: false,
      }));
      const res = await engine.recordEvidenceBatch(inputs, human);
      expect(res.records.length).toBe(130);
      expect(res.embedBatches).toBe(5);
      expect(peak).toBe(3);
    } finally {
      engine.close();
    }
  });
});

describe("queryDecomposer safety guards", () => {
  test("first-person episodic memory queries skip queryDecomposer even when useDecomposer is true", async () => {
    const expander = new StubExpander({
      subQueries: ["unrelated bridge A", "unrelated bridge B"],
      synonyms: ["mug"],
    });
    const { engine, human, scopeId } = setup({ queryDecomposer: expander });
    try {
      const gold = await add(
        engine,
        human,
        scopeId,
        "Session 1\nUser: I bought three ceramic coffee mugs for my coworkers at $15 each.",
      );
      await add(
        engine,
        human,
        scopeId,
        "Session 2\nUnrelated bridge A and unrelated bridge B discussion about quarterly shipping.",
      );
      const res = await engine.recall({
        scopeId,
        query: "How much did I spend on each coffee mug for my coworkers?",
        k: 5,
        useDecomposer: true,
        ...FTS_ONLY,
      });
      expect(expander.expandCalls).toBe(0);
      expect(expander.decomposeCalls).toBe(0);
      expect(res.items[0]?.id).toBe(gold.id);
    } finally {
      engine.close();
    }
  });

  test("HttpQueryDecomposer strips <think> blocks and returns empty sub_queries for single-hop prompts", async () => {
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '<think>single hop question</think>\n```json\n{"sub_queries":[],"synonyms":["acquisition budget","procurement cost"]}\n```',
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
    const decomposer = new HttpQueryDecomposer({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-think-model",
      fetch: fakeFetch,
    });
    const expansion = await decomposer.expand("What was the acquisition budget for the panel?");
    expect(expansion.subQueries).toEqual([]);
    expect(expansion.synonyms).toEqual(["acquisition budget", "procurement cost"]);
  });
});
