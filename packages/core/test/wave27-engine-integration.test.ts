/**
 * Wave 27 engine integration (W27-2A).
 *
 * These tests drive the *whole* recall pipeline (query embedding, dense pools,
 * every RRF leg, rerank fusion, packing) rather than the individual modules, so
 * they prove the wiring — not just the units — delivers each Wave 27 lever:
 *
 *  1. Non-crowding dense pools + proposition-to-evidence lift,
 *  2. Anthropic contextual retrieval (context header legs, signed content
 *     untouched),
 *  3. HippoRAG-2 triple vectors, semantic synonymy edges and the online
 *     recognition filter,
 *  4. Neural (GPU) trust-calibrated fusion vs the CPU rank-only profile,
 *  5. LightRAG community index + contested-sibling protection,
 *  6. Fair per-item token packing,
 *  7. `assertBeliefBatch()` batched embeddings with per-item failure isolation.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DeterministicMultilingualEmbedder,
  HttpRecognitionFilter,
  float32ToBytes,
  generateKeypair,
  quantizeBinary,
  uint32ToBytes,
  type Embedder,
  type PrincipalKeypair,
  type Reranker,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setup(
  engineOptions: ConstructorParameters<typeof CortexEngine>[0] = {},
  scopeKind: "private" | "team" | "org" = "team",
): Fixture {
  const engine = new CortexEngine({ now: () => NOW, ...engineOptions });
  const human = generateKeypair("human:wave27-integration", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "wave27 integration", kind: scopeKind }, human);
  return { engine, human, scopeId: scope.id };
}

function evidenceVectors(
  embedder: DeterministicMultilingualEmbedder,
  text: string,
): { binary: Uint8Array; float: Uint8Array } {
  const vector = embedder.embedSync(text);
  return {
    binary: uint32ToBytes(quantizeBinary(vector)),
    float: float32ToBytes(vector),
  };
}

/**
 * Records the documents it was asked to score (newest call last) and returns
 * one confident score against a field of near-identical ones.
 */
class RecordingReranker implements Reranker {
  readonly id = "rerank:neural-recording";
  readonly mode = "gpu" as const;
  readonly calls: string[][] = [];
  async rerank(_query: string, documents: string[]): Promise<Array<{ index: number; score: number }>> {
    this.calls.push([...documents]);
    return documents
      .map((document, index) => ({ index, score: document.includes("SEVENTH") ? 0.95 : 0.51 }))
      .sort((a, b) => b.score - a.score || a.index - b.index);
  }
}

/**
 * Tiny deterministic bag-of-words embedder for the HippoRAG-2 triple test.
 *
 * The hashed n-gram embedder's cosines are far below the triple index's cosine
 * floor, so a concept-level test needs an embedder whose similarity is exactly
 * lexical share. `minCosine` is published, which makes the dense arm
 * calibrated (the recall paths Wave 27's calibrated legs rely on).
 */
class BagEmbedder implements Embedder {
  readonly id = "test-concept-bag@64";
  readonly dim = 64;
  readonly minCosine = 0.35;

  embedSync(text: string): Float32Array {
    const vector = new Float32Array(this.dim);
    for (const token of String(text ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      if (["the", "a", "an", "is", "of", "to", "in", "for", "what", "which", "and"].includes(token)) {
        continue;
      }
      let hash = 2_166_136_261;
      for (let index = 0; index < token.length; index += 1) {
        hash = Math.imul(hash ^ token.charCodeAt(index), 16_777_619) >>> 0;
      }
      const slot = hash % this.dim;
      vector[slot] = (vector[slot] ?? 0) + 1;
    }
    let norm = 0;
    for (const value of vector) norm += value * value;
    if (norm > 0) {
      const inverse = 1 / Math.sqrt(norm);
      for (let index = 0; index < vector.length; index += 1) {
        vector[index] = (vector[index] ?? 0) * inverse;
      }
    }
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

/** Non-sync embedder that counts single vs batch calls (batch-path proof). */
class CountingEmbedder implements Embedder {
  readonly id = "test-remote-counting@32";
  readonly dim = 32;
  readonly minCosine = 0.3;
  private readonly inner = new DeterministicMultilingualEmbedder(32);
  embedCalls = 0;
  batchCalls = 0;
  batchSizes: number[] = [];

  async embed(text: string): Promise<Float32Array> {
    this.embedCalls += 1;
    return this.inner.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    this.batchCalls += 1;
    this.batchSizes.push(texts.length);
    return texts.map((text) => this.inner.embedSync(text));
  }
}

// ---------------------------------------------------------------------------
// 1. Non-crowding dense pools + proposition lift
// ---------------------------------------------------------------------------

describe("Wave 27 L1: non-crowding dense pools and proposition lift", () => {
  test("60 beliefs cannot crowd out evidence, and a matched belief lifts its parent evidence with quote-anchored excerpting", async () => {
    const reranker = new RecordingReranker();
    const { engine, human, scopeId } = setup({ reranker });

    const quote = "The Argon ledger reconciliation closed on 3 March 2026.";
    const filler = Array.from(
      { length: 120 },
      (_value, index) => `Routine operations desk note ${index} recorded a calendar change.`,
    ).join("\n");
    const parent = await engine.recordEvidence(
      { scopeId, content: `${filler}\n${quote}\n${filler}`, cryptoShred: false },
      human,
    );
    const noiseParent = await engine.recordEvidence(
      { scopeId, content: "Office logistics register entry for the desks.", cryptoShred: false },
      human,
    );

    // The proposition the query actually matches, with a verbatim quote.
    const proposition = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "argon.reconciliation",
        content: "The Argon ledger reconciliation closed on 3 March 2026.",
        derivedFrom: [parent.id],
        quotes: [quote],
      },
      human,
    );
    // 60 competing beliefs: enough to fill any shared dense shortlist.
    for (let index = 0; index < 60; index += 1) {
      await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: `logistics.note.${index}`,
          content: `Proposition ${index}: office logistics note ${index} about calendars and desks.`,
          derivedFrom: [noiseParent.id],
        },
        human,
      );
    }

    const response = await engine.recall({
      scopeId,
      query: "What did the Argon ledger reconciliation say?",
      k: 5,
      rerank: true,
    });

    expect(response.status).toBe("ok");
    // The lift ran and surfaced the parent evidence behind the belief.
    expect(response.stats.propositionsLifted ?? 0).toBeGreaterThanOrEqual(1);
    expect(response.items.some((item) => item.id === parent.id)).toBe(true);
    // Non-crowding: evidence exists in the result at all, despite 60 beliefs.
    expect(response.items.some((item) => item.type === "evidence")).toBe(true);
    // The matched belief is retrievable too.
    expect(response.items.some((item) => item.id === proposition.id)).toBe(true);

    // Quote-anchored excerpting: the reranker must have received the verbatim
    // quote even though the document is far longer than its excerpt budget.
    expect(reranker.calls.length).toBe(1);
    expect(reranker.calls[0]?.some((document) => document.includes(quote))).toBe(true);

    // Ablation: turning the lift off removes the dedicated leg but must not
    // break the recall contract.
    const ablated = await engine.recall({
      scopeId,
      query: "What did the Argon ledger reconciliation say?",
      k: 5,
      ablation: { propositionLift: false },
    });
    expect(ablated.status).toBe("ok");
    expect(ablated.stats.propositionsLifted ?? 0).toBe(0);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 2. Contextual retrieval
// ---------------------------------------------------------------------------

describe("Wave 27 L3: Anthropic contextual retrieval", () => {
  test("retrieves evidence through its context header while the signed content stays byte-identical", async () => {
    const { engine, human, scopeId } = setup();
    const embedder = new DeterministicMultilingualEmbedder(engine.embedder.dim);
    const original = "The reconciliation closed on 3 March 2026 in the Hamburg office.";
    const evidence = await engine.recordEvidence(
      { scopeId, content: original, cryptoShred: false },
      human,
    );
    const before = engine.getEvidence(evidence.id);
    expect(before?.content).toBe(original);

    const contextText =
      "Quarterly Argon ledger finance review: this chunk discusses the closed reconciliation.";
    engine.enrichmentStore.upsertEvidenceContext({
      evidenceId: evidence.id,
      scopeId,
      contextText,
      modelId: "test/context-builder",
      embedderId: engine.embedder.id,
      dim: engine.embedder.dim,
      ...evidenceVectors(embedder, contextText),
    });

    // The query shares no vocabulary with `evidence.content`; only the context
    // header can find this chunk.
    const response = await engine.recall({
      scopeId,
      query: "Argon ledger finance review",
      k: 3,
    });

    expect(response.status).toBe("ok");
    expect(response.stats.contextHits ?? 0).toBeGreaterThan(0);
    expect(response.items.some((item) => item.id === evidence.id)).toBe(true);

    // Strictly additive: enrichment never rewrites signed evidence.
    const after = engine.getEvidence(evidence.id);
    expect(after?.content).toBe(original);
    expect(after?.contentHash).toBe(before?.contentHash);
    expect(after?.signature).toBe(before?.signature);
    const returned = response.items.find((item) => item.id === evidence.id);
    expect(returned?.content).toBe(original);
    expect(returned?.content).not.toContain("Quarterly Argon ledger finance review");

    // Ablation: with the contextual legs off nothing changes about the
    // evidence itself, and the context-only match is gone.
    const ablated = await engine.recall({
      scopeId,
      query: "Argon ledger finance review",
      k: 3,
      ablation: { contextualRetrieval: false },
    });
    expect(ablated.stats.contextHits ?? 0).toBe(0);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 3. HippoRAG-2 triples, synonym edges, recognition filter
// ---------------------------------------------------------------------------

describe("Wave 27 L2: triples, synonymy edges and online recognition", () => {
  test("triple vectors and synonym edges lift multi-hop evidence, and the recognition filter screens facts fail-open", async () => {
    const embedder = new BagEmbedder();
    const { engine, human, scopeId } = setup({ embedder });

    // ---- triple vectors: evidence reachable only through the fact ----------
    const frankfurt = await engine.recordEvidence(
      { scopeId, content: "Frankfurt data residency filing.", cryptoShred: false },
      human,
    );
    const berlin = await engine.recordEvidence(
      { scopeId, content: "Berlin data residency filing.", cryptoShred: false },
      human,
    );
    const store = engine.enrichmentStore;
    const tripleTextFrankfurt = "Meridian replicas region Frankfurt cluster";
    const tripleTextBerlin = "Meridian replicas Berlin cluster";
    store.upsertTripleVector({
      relationId: "rel_triple_frankfurt",
      scopeId,
      fromEntityId: "ent_meridian",
      toEntityId: "ent_frankfurt",
      predicate: "replicates_to",
      tripleText: tripleTextFrankfurt,
      sourceEvidenceIds: [frankfurt.id],
      embedderId: engine.embedder.id,
      dim: engine.embedder.dim,
      binary: uint32ToBytes(quantizeBinary(embedder.embedSync(tripleTextFrankfurt))),
      float: float32ToBytes(embedder.embedSync(tripleTextFrankfurt)),
    });
    store.upsertTripleVector({
      relationId: "rel_triple_berlin",
      scopeId,
      fromEntityId: "ent_meridian",
      toEntityId: "ent_berlin",
      predicate: "replicates_to",
      tripleText: tripleTextBerlin,
      sourceEvidenceIds: [berlin.id],
      embedderId: engine.embedder.id,
      dim: engine.embedder.dim,
      binary: uint32ToBytes(quantizeBinary(embedder.embedSync(tripleTextBerlin))),
      float: float32ToBytes(embedder.embedSync(tripleTextBerlin)),
    });

    const tripleQuery = "Which region receives Meridian replicas?";
    const triples = await engine.recall({ scopeId, query: tripleQuery, k: 5 });
    expect(triples.stats.triplesMatched ?? 0).toBe(2);
    expect(triples.items.some((item) => item.id === frankfurt.id)).toBe(true);
    expect(triples.items.some((item) => item.id === berlin.id)).toBe(true);

    // ---- recognition filter (mocked HttpRecognitionFilter) ----------------
    const keptIndex = 0;
    const recognizing = new HttpRecognitionFilter({
      baseUrl: "http://recognition.invalid",
      model: "test/recognition",
      fetch: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ relevant_indices: [keptIndex] }) } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch,
    });
    const recognizingEngine = new CortexEngine({
      now: () => NOW,
      embedder,
      recognitionFilter: recognizing,
    });
    recognizingEngine.registerPrincipal(human);
    const recognizingScope = recognizingEngine.createScope(
      { name: "wave27 recognition", kind: "team" },
      human,
    );
    const recScopeId = recognizingScope.id;
    await recognizingEngine.recordEvidence(
      {
        scopeId: recScopeId,
        content: "Meridian replicas region overview for the query surface.",
        cryptoShred: false,
      },
      human,
    );
    const recFrankfurt = await recognizingEngine.recordEvidence(
      { scopeId: recScopeId, content: "Frankfurt data residency filing.", cryptoShred: false },
      human,
    );
    const recBerlin = await recognizingEngine.recordEvidence(
      { scopeId: recScopeId, content: "Berlin data residency filing.", cryptoShred: false },
      human,
    );
    for (const [relationId, evidenceId, text] of [
      ["rel_rec_frankfurt", recFrankfurt.id, tripleTextFrankfurt],
      ["rel_rec_berlin", recBerlin.id, tripleTextBerlin],
    ] as const) {
      recognizingEngine.enrichmentStore.upsertTripleVector({
        relationId,
        scopeId: recScopeId,
        fromEntityId: "ent_meridian",
        toEntityId: "ent_region",
        predicate: "replicates_to",
        tripleText: text,
        sourceEvidenceIds: [evidenceId],
        embedderId: embedder.id,
        dim: embedder.dim,
        binary: uint32ToBytes(quantizeBinary(embedder.embedSync(text))),
        float: float32ToBytes(embedder.embedSync(text)),
      });
    }
    const screened = await recognizingEngine.recall({
      scopeId: recScopeId,
      query: tripleQuery,
      k: 5,
      useRecognitionFilter: true,
    });
    expect(screened.stats.recognitionFilterKept).toBe(1);
    const screenedEvidence = screened.items.filter(
      (item) => item.id === recFrankfurt.id || item.id === recBerlin.id,
    );
    expect(screenedEvidence.length).toBe(1);

    // Fail-open control: a throwing recognition endpoint keeps every triple.
    const failing = new HttpRecognitionFilter({
      baseUrl: "http://recognition.invalid",
      model: "test/recognition",
      fetch: (async () => {
        throw new Error("recognition endpoint down");
      }) as unknown as typeof fetch,
    });
    const failingEngine = new CortexEngine({
      now: () => NOW,
      embedder,
      recognitionFilter: failing,
    });
    failingEngine.registerPrincipal(human);
    const failingScope = failingEngine.createScope({ name: "wave27 failopen", kind: "team" }, human);
    const failA = await failingEngine.recordEvidence(
      { scopeId: failingScope.id, content: "Frankfurt data residency filing.", cryptoShred: false },
      human,
    );
    const failB = await failingEngine.recordEvidence(
      { scopeId: failingScope.id, content: "Berlin data residency filing.", cryptoShred: false },
      human,
    );
    for (const [relationId, evidenceId, text] of [
      ["rel_fail_a", failA.id, tripleTextFrankfurt],
      ["rel_fail_b", failB.id, tripleTextBerlin],
    ] as const) {
      failingEngine.enrichmentStore.upsertTripleVector({
        relationId,
        scopeId: failingScope.id,
        fromEntityId: "ent_meridian",
        toEntityId: "ent_region",
        predicate: "replicates_to",
        tripleText: text,
        sourceEvidenceIds: [evidenceId],
        embedderId: embedder.id,
        dim: embedder.dim,
        binary: uint32ToBytes(quantizeBinary(embedder.embedSync(text))),
        float: float32ToBytes(embedder.embedSync(text)),
      });
    }
    const failOpen = await failingEngine.recall({
      scopeId: failingScope.id,
      query: tripleQuery,
      k: 5,
      useRecognitionFilter: true,
    });
    expect(failOpen.stats.triplesMatched ?? 0).toBe(2);
    expect(failOpen.stats.recognitionFilterKept).toBeUndefined();

    // ---- semantic synonymy edges ------------------------------------------
    const stationEvidence = await engine.recordEvidence(
      { scopeId, content: "Station incident report 77 was filed.", cryptoShred: false },
      human,
    );
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "station.report",
        content: "The report for the station was filed under reference 77.",
        derivedFrom: [stationEvidence.id],
        entities: ["Gamma station"],
      },
      human,
    );
    const depotEvidence = await engine.recordEvidence(
      { scopeId, content: "Depot ledger entry 14 is open.", cryptoShred: false },
      human,
    );
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "depot.entry",
        content: "The depot status is open.",
        derivedFrom: [depotEvidence.id],
        entities: ["Gamma depot"],
      },
      human,
    );
    const entityRows = engine.db
      .prepare("SELECT id, name FROM entities WHERE scope_id = ?")
      .all<{ id: string; name: string }>(scopeId);
    const stationEntity = entityRows.find((row) => row.name === "Gamma station");
    const depotEntity = entityRows.find((row) => row.name === "Gamma depot");
    expect(stationEntity).toBeDefined();
    expect(depotEntity).toBeDefined();
    engine.enrichmentStore.upsertSynonymEdge({
      scopeId,
      entityA: stationEntity!.id,
      entityB: depotEntity!.id,
      cosine: 0.9,
      embedderId: engine.embedder.id,
    });

    const synonymQuery = "What is the status of Gamma depot?";
    const withSynonyms = await engine.recall({ scopeId, query: synonymQuery, k: 5 });
    expect(withSynonyms.items.some((item) => item.id === depotEvidence.id)).toBe(true);
    expect(withSynonyms.items.some((item) => item.id === stationEvidence.id)).toBe(true);

    const withoutSynonyms = await engine.recall({
      scopeId,
      query: synonymQuery,
      k: 5,
      ablation: { synonymEdges: false },
    });
    expect(withoutSynonyms.items.some((item) => item.id === depotEvidence.id)).toBe(true);
    expect(withoutSynonyms.items.some((item) => item.id === stationEvidence.id)).toBe(false);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 4. Neural (GPU) trust calibration
// ---------------------------------------------------------------------------

describe("Wave 27 L5: calibrated neural fusion vs CPU rank-only fusion", () => {
  test("a GPU profile honours a confident cross-encoder over the pre-rerank head while abstention stays honest", async () => {
    const reranker = new RecordingReranker();
    const { engine, human, scopeId } = setup({ reranker });

    // Six near-identical lexical candidates: the fused head is a coin-flip and
    // only the cross-encoder's calibrated confidence distinguishes them.
    const ids: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const content =
        index === 5
          ? "SEVENTH regional review."
          : `Cobalt lattice rollout planning note ${index} for the rollout planning.`;
      const evidence = await engine.recordEvidence({ scopeId, content, cryptoShred: false }, human);
      ids.push(evidence.id);
    }
    const confident = ids[5] as string;

    const neural = await engine.recall({
      scopeId,
      query: "cobalt lattice rollout region",
      k: 5,
      rerank: true,
    });
    expect(neural.stats.reranked).toBe(true);
    expect(neural.items[0]?.id).toBe(confident);

    // Forcing the CPU rank-only profile keeps the pre-rerank head on top.
    const cpu = await engine.recall({
      scopeId,
      query: "cobalt lattice rollout region",
      k: 5,
      rerank: true,
      ablation: { convexFusion: false },
    });
    expect(cpu.stats.reranked).toBe(true);
    expect(cpu.items[0]?.id).not.toBe(confident);

    // Honest abstention survives the calibrated profile: no lexical, dense or
    // entity signal at all must still return `nothing_known`.
    const abstained = await engine.recall({
      scopeId,
      query: "zzz qqq xyzzy",
      k: 5,
      rerank: true,
    });
    expect(abstained.status).toBe("nothing_known");
    expect(abstained.items).toEqual([]);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 5. Community index + contested-sibling protection
// ---------------------------------------------------------------------------

describe("Wave 27 L6: community summaries and contested siblings", () => {
  test("the community index surfaces thematic evidence and both sides of a contested claim appear in top-5 while a forgotten sibling never does", async () => {
    // Wave 38-1: the community index is a `global_synthesis`-only leg (the live
    // Wave 37 ablation proved it bleeding off-domain communities into
    // `deep_mediated`, `crossdoc` and plain `isGlobalQuery` Tier C passes), so
    // this fixture drives the escalated pass explicitly: one decomposer +
    // unconditional escalation. The lever itself is unchanged.
    const { engine, human, scopeId } = setup({
      queryDecomposer: {
        id: "decomposer:wave27-community",
        decompose: async (query: string) => [query],
      },
    });

    // ---- community summary index ------------------------------------------
    const overview = await engine.recordEvidence(
      { scopeId, content: "Argon projects are tracked in the governance register.", cryptoShred: false },
      human,
    );
    const alpha = await engine.recordEvidence(
      { scopeId, content: "Alpha supply agreement is active.", cryptoShred: false },
      human,
    );
    const beta = await engine.recordEvidence(
      { scopeId, content: "Beta logistics agreement is active.", cryptoShred: false },
      human,
    );
    const summaryText =
      "Theme: the Argon projects share one governance cadence and quarterly reporting.";
    engine.enrichmentStore.upsertCommunitySummary({
      scopeId,
      communityId: "comm_argon",
      title: "Argon projects",
      summary: summaryText,
      entityNames: ["Argon"],
      evidenceIds: [alpha.id, beta.id],
      size: 2,
      cohesion: 0.9,
      modelId: "test/summary-builder",
    });
    const summaryVector = new DeterministicMultilingualEmbedder(engine.embedder.dim).embedSync(
      summaryText,
    );
    engine.enrichmentStore.upsertCommunitySummaryVector({
      scopeId,
      communityId: "comm_argon",
      embedderId: engine.embedder.id,
      dim: engine.embedder.dim,
      binary: uint32ToBytes(quantizeBinary(summaryVector)),
      float: float32ToBytes(summaryVector),
    });

    const global = await engine.recall({
      scopeId,
      query: "Summarize all themes across the Argon projects",
      k: 5,
      // Wave 38-1: escalate into `global_synthesis` so the community leg runs.
      useDecomposer: true,
      ablation: { confidenceRouter: false },
    });
    expect(global.status).toBe("ok");
    expect(global.stats.communitiesMatched ?? 0).toBeGreaterThanOrEqual(1);
    expect(global.items.some((item) => item.id === alpha.id)).toBe(true);
    expect(global.items.some((item) => item.id === beta.id)).toBe(true);

    // ---- contested sibling protection -------------------------------------
    const contestedScope = engine.createScope({ name: "wave27 contested", kind: "team" }, human);
    const contestedScopeId = contestedScope.id;
    const approved = await engine.recordEvidence(
      { scopeId: contestedScopeId, content: "The board approved the Argo merger on 12 May.", cryptoShred: false },
      human,
    );
    const rejected = await engine.recordEvidence(
      { scopeId: contestedScopeId, content: "The board rejected the Argo merger on 12 May.", cryptoShred: false },
      human,
    );
    const fillers: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const filler = await engine.recordEvidence(
        {
          scopeId: contestedScopeId,
          content: `Board merger Argo discussion note ${index} covers process only.`,
          cryptoShred: false,
        },
        human,
      );
      fillers.push(filler.id);
    }
    await engine.assertBelief(
      {
        scopeId: contestedScopeId,
        kind: "fact",
        claimKey: "argo.merger.decision",
        content: "The board approved the Argo merger.",
        derivedFrom: [approved.id],
      },
      human,
    );
    await engine.assertBelief(
      {
        scopeId: contestedScopeId,
        kind: "fact",
        claimKey: "argo.merger.decision",
        content: "The board rejected the Argo merger.",
        derivedFrom: [rejected.id],
      },
      human,
    );

    const contested = await engine.recall({
      scopeId: contestedScopeId,
      query: "board Argo merger decision",
      k: 5,
    });
    expect(contested.status).toBe("ok");
    const contestedIds = contested.items.map((item) => item.id);
    // Both sides of the live dispute are visible in the top window.
    expect(contestedIds).toContain(approved.id);
    expect(contestedIds).toContain(rejected.id);

    // Forgetting the opposing evidence must remove it from the surface: a
    // forgotten sibling is never resurrected by the protection pass.
    engine.forget({ scopeId: contestedScopeId, evidenceId: rejected.id, reason: "forgotten" }, human);
    const afterForget = await engine.recall({
      scopeId: contestedScopeId,
      query: "board Argo merger decision",
      k: 5,
    });
    expect(afterForget.items.some((item) => item.id === rejected.id)).toBe(false);
    expect(afterForget.items.some((item) => item.id === approved.id)).toBe(true);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 6. Fair per-item token packing
// ---------------------------------------------------------------------------

describe("Wave 27 L7: fair per-item token packing", () => {
  test("ten 15k-char sessions all survive k=10/maxTokens=2000, while short documents stay 100% verbatim", async () => {
    const { engine, human, scopeId } = setup();
    const sessions: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      const body = Array.from(
        { length: 300 },
        (_value, line) =>
          `Session ${index} line ${line}: cobalt lattice rollout planning detail number ${line}.`,
      ).join("\n");
      const content = `Session ${index} — cobalt lattice rollout.\n${body}`;
      expect(content.length).toBeGreaterThan(15_000);
      sessions.push(content);
      await engine.recordEvidence({ scopeId, content, cryptoShred: false }, human);
    }

    const packed = await engine.recall({
      scopeId,
      query: "cobalt lattice rollout planning",
      k: 10,
      maxTokens: 2000,
    });
    expect(packed.status).toBe("ok");
    expect(packed.items.length).toBe(10);
    expect(packed.stats.usedTokens ?? 0).toBeLessThanOrEqual(2000);
    expect(packed.stats.excerptedItems ?? 0).toBe(10);
    // Every item still identifies its own session (the header survives).
    for (const item of packed.items) {
      expect(item.content.length).toBeLessThan(15_000);
      expect(item.content.startsWith("Session ")).toBe(true);
    }

    // Positive control: short documents are returned verbatim, untouched.
    const shortScope = engine.createScope({ name: "wave27 short", kind: "team" }, human);
    const shortContents = [
      "Short note one about the cobalt lattice rollout.",
      "Short note two about the cobalt lattice rollout.",
    ];
    for (const content of shortContents) {
      await engine.recordEvidence(
        { scopeId: shortScope.id, content, cryptoShred: false },
        human,
      );
    }
    const verbatim = await engine.recall({
      scopeId: shortScope.id,
      query: "cobalt lattice rollout",
      k: 10,
      maxTokens: 2000,
    });
    expect(verbatim.items.length).toBe(2);
    expect(verbatim.stats.excerptedItems ?? 0).toBe(0);
    const returned = new Set(verbatim.items.map((item) => item.content));
    for (const content of shortContents) expect(returned.has(content)).toBe(true);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 7. assertBeliefBatch
// ---------------------------------------------------------------------------

describe("Wave 27 L9: assertBeliefBatch", () => {
  test("batches 12 belief embeddings into one call and isolates invalid quotes/tombstones per item", async () => {
    const embedder = new CountingEmbedder();
    const { engine, human, scopeId } = setup({ embedder });
    const parent = await engine.recordEvidence(
      {
        scopeId,
        content: "The Argon ledger reconciliation closed on 3 March 2026.",
        cryptoShred: false,
      },
      human,
    );

    // The parent evidence itself embedded once; batch assertion starts here.
    const embedCallsBefore = embedder.embedCalls;
    const inputs = Array.from({ length: 12 }, (_value, index) => ({
      scopeId,
      kind: "fact" as const,
      claimKey: `batch.claim.${index}`,
      content: `Batch proposition ${index}: extraction summary number ${index}.`,
      derivedFrom: [parent.id],
    }));
    const result = await engine.assertBeliefBatch(inputs, human);
    expect(result.failed).toEqual([]);
    expect(result.beliefs.length).toBe(12);
    // One embedBatch call for 12 beliefs — not 12 single embed() calls.
    expect(result.embedBatches).toBe(1);
    expect(embedder.batchCalls).toBe(1);
    expect(embedder.batchSizes).toEqual([12]);
    expect(embedder.embedCalls).toBe(embedCallsBefore);
    for (const belief of result.beliefs) {
      expect(engine.getBelief(belief.id)?.id).toBe(belief.id);
      expect(engine.getBelief(belief.id)?.seq).toBeGreaterThan(0);
    }

    // Per-item isolation: a bad quote and a tombstoned claim fail alone while
    // the valid items still commit.
    const tombstonedContent = "Batch proposition tombstoned: the ledger was closed.";
    engine.forget({ scopeId, value: tombstonedContent, reason: "forgotten" }, human);
    const mixed = await engine.assertBeliefBatch(
      [
        {
          scopeId,
          kind: "fact",
          claimKey: "batch.valid.one",
          content: "Batch proposition valid one: the ledger closed in March.",
          derivedFrom: [parent.id],
        },
        {
          scopeId,
          kind: "fact",
          claimKey: "batch.bad.quote",
          content: "Batch proposition with a fabricated quote.",
          derivedFrom: [parent.id],
          quotes: ["This sentence never appears in the evidence."],
        },
        {
          scopeId,
          kind: "fact",
          claimKey: "batch.tombstoned",
          content: tombstonedContent,
          derivedFrom: [parent.id],
        },
        {
          scopeId,
          kind: "fact",
          claimKey: "batch.valid.two",
          content: "Batch proposition valid two: the ledger closed in April.",
          derivedFrom: [parent.id],
        },
      ],
      human,
    );
    expect(mixed.beliefs.length).toBe(2);
    expect(mixed.beliefs.map((belief) => belief.claimKey).sort()).toEqual([
      "batch.valid.one",
      "batch.valid.two",
    ]);
    expect(mixed.failed.map((failure) => failure.index).sort()).toEqual([1, 2]);
    expect(mixed.failed.find((failure) => failure.index === 1)?.claimKey).toBe("batch.bad.quote");
    expect(mixed.failed.find((failure) => failure.index === 2)?.claimKey).toBe("batch.tombstoned");
    for (const failure of mixed.failed) expect(failure.error.length).toBeGreaterThan(0);
  }, 30_000);
});
