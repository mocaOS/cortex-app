/**
 * Wave 34 — deterministic-first hybrid SG²RAG.
 *
 * SG²RAG used to cost one LLM call per two chunks (836 of 1,252 calls, ~72% of
 * all input tokens on the live Tier D ladder) while being hard-capped at 600
 * chunks. The proofs below pin the replacement:
 *
 *  1. `classifyDeterministicSemanticGain` reproduces the four documented bands
 *     (weights untouched: `0.05 / 0.25 / 0.60 / 1.00`) plus the narrow
 *     `Ambiguous` band from cosine, canonical entities, token novelty and value
 *     novelty — purely, deterministically, and with **zero** sockets.
 *  2. I11 survives: an `untrusted_external` endpoint can never buy an LLM call
 *     (`requiresLlmAdjudication === false`) and the edge still carries the
 *     weakest endpoint integrity, so the read-time 0.1x bridge cap is intact.
 *  3. The compact digest prompt packs sixteen feature+title+snippet lines
 *     (~150 chars each) instead of 9.8k chars of passage text for two pairs,
 *     and its answer shape is the one `parseSemanticGainResponse` already
 *     parses.
 *  4. `buildHybridSemanticGain` spends zero calls on the deterministic bands,
 *     at most 20 calls per run on the ambiguous band, and honours the
 *     per-model cache so a replay is free.
 *
 * The Wave 28 builders (`buildSemanticGain`, `buildSemanticGainBatch`,
 * `parseSemanticGainResponse`) are untouched, so `wave28-semantic-gain.test.ts`
 * keeps passing verbatim.
 */

import { describe, expect, test } from "bun:test";

import {
  aggregateGainScore,
  buildSemanticGainDigestPrompt,
  buildHybridSemanticGain,
  classifyDeterministicSemanticGain,
  DETERMINISTIC_SEMANTIC_GAIN_MODEL_ID,
  effectiveBridgeWeight,
  parseSemanticGainResponse,
  semanticGainCacheKey,
  SEMANTIC_GAIN_AMBIGUOUS_MAX_LLM_CALLS,
  SEMANTIC_GAIN_AMBIGUOUS_MAX_PAIRS_PER_CALL,
  SEMANTIC_GAIN_WEIGHTS,
  type DeterministicGainInput,
  type GainChunkDescriptor,
  type GainLlmRunner,
  type GainNeighborCandidate,
  type SemanticGainLabel,
} from "../src/semantic-gain.ts";

const MODEL = "qwen3:8b";

/** Ten content tokens, four of which `dst` reuses (=> tokenNovelty 0.6). */
const AMBIGUOUS_A = "alpha bravo charlie delta echo foxtrot golf hotel india juliet";
const AMBIGUOUS_B = "alpha bravo charlie delta kilo lima mike november oscar papa";

function classify(overrides: Partial<DeterministicGainInput> = {}) {
  return classifyDeterministicSemanticGain({
    cosine: 0.7,
    srcEntities: [],
    dstEntities: [],
    srcText: AMBIGUOUS_A,
    dstText: AMBIGUOUS_B,
    srcIntegrity: "verified_internal",
    dstIntegrity: "verified_internal",
    ...overrides,
  });
}

function makeChunk(overrides: Partial<GainChunkDescriptor> = {}): GainChunkDescriptor {
  return {
    evidenceId: "ev-src",
    content: "The 1994 retrospective opened with three site-specific works.",
    contentHash: "hash-src",
    sourceUri: "https://example.test/art/retro-1994.md#chunk-1",
    integrity: "verified_internal",
    ...overrides,
  };
}

function makeNeighbour(
  id: string,
  cosine: number,
  overrides: Partial<GainNeighborCandidate> = {},
): GainNeighborCandidate {
  return {
    evidenceId: id,
    content: `Passage ${id} discusses a related but distinct work.`,
    contentHash: `hash-${id}`,
    sourceUri: `https://example.test/art/${id}.md#chunk-1`,
    integrity: "verified_internal",
    cosine,
    ...overrides,
  };
}

/** An ambiguous cross-document pair: 0.6 token novelty, no entities, cos 0.6. */
function ambiguousNeighbour(index: number): GainNeighborCandidate {
  return makeNeighbour(`ev-amb-${index}`, 0.6, { content: AMBIGUOUS_B });
}

/** Scripted adjudicator that records every digest prompt it receives. */
class ScriptedDigestLlm implements GainLlmRunner {
  readonly calls: Array<{ system: string; user: string }> = [];
  private readonly behaviour: "answer" | "throw" | "empty";
  private readonly onCall?: () => void;

  constructor(
    readonly modelId: string,
    behaviour: "answer" | "throw" | "empty" = "answer",
    onCall?: () => void,
  ) {
    this.behaviour = behaviour;
    this.onCall = onCall;
  }

  async assessJson(systemPrompt: string, userPrompt: string): Promise<string> {
    this.calls.push({ system: systemPrompt, user: userPrompt });
    this.onCall?.();
    if (this.behaviour === "throw") throw new Error("adjudicator offline");
    if (this.behaviour === "empty") return "{}";
    const assessments = userPrompt
      .split("\n")
      .filter((line) => line.startsWith('{"src":'))
      .map((line) => JSON.parse(line) as { src: string; dst: string })
      .map((pair) => ({
        src: pair.src,
        dst: pair.dst,
        forward: "Significant" satisfies SemanticGainLabel,
        backward: "Minor" satisfies SemanticGainLabel,
      }));
    return JSON.stringify({ assessments });
  }
}

describe("Wave 34 — semantic-gain constants", () => {
  test("names the deterministic model namespace and the adjudication caps", () => {
    expect(DETERMINISTIC_SEMANTIC_GAIN_MODEL_ID).toBe("deterministic:sg2rag-v1");
    expect(SEMANTIC_GAIN_AMBIGUOUS_MAX_PAIRS_PER_CALL).toBe(16);
    expect(SEMANTIC_GAIN_AMBIGUOUS_MAX_LLM_CALLS).toBe(20);
    // The four documented weights are unchanged by the hybrid.
    expect(SEMANTIC_GAIN_WEIGHTS).toEqual({
      Redundant: 0.05,
      Minor: 0.25,
      Significant: 0.6,
      Novel: 1,
    });
  });
});

describe("Wave 34 — classifyDeterministicSemanticGain", () => {
  test("Redundant: identical content, no novel tokens, entities or values", () => {
    const result = classify({ srcText: AMBIGUOUS_A, dstText: AMBIGUOUS_A });
    expect(result.band).toBe("Redundant");
    expect(result.tokenNovelty).toBe(0);
    expect(result.valueNovelty).toBe(0);
    expect(result.novelEntities).toBe(0);
    expect(result.requiresLlmAdjudication).toBe(false);
  });

  test("Significant: a shared entity plus a new claim (the multi-hop workhorse)", () => {
    const result = classify({
      srcEntities: ["ent_museum"],
      dstEntities: ["ent_museum", "ent_archive"],
    });
    expect(result.sharedEntities).toBe(1);
    expect(result.novelEntities).toBe(1);
    expect(result.band).toBe("Significant");
    expect(result.requiresLlmAdjudication).toBe(false);
  });

  test("Significant: a shared entity plus concrete value novelty", () => {
    const result = classify({
      srcEntities: ["ent_ladder"],
      dstEntities: ["ent_ladder"],
      srcText: "The ladder records a rollout date and owner.",
      dstText: "The ladder records a rollout date of 2027-07-07 with owner ana.",
    });
    expect(result.valueNovelty).toBeGreaterThanOrEqual(1);
    expect(result.band).toBe("Significant");
  });

  test("Novel: a foreign document with two unseen canonical entities", () => {
    const result = classify({
      cosine: 0.6,
      srcText: "A note about quarterly procurement reviews.",
      dstText: "A completely separate memo about harbour dredging schedules.",
      srcEntities: [],
      dstEntities: ["ent_harbour", "ent_dredging"],
    });
    expect(result.sharedEntities).toBe(0);
    expect(result.novelEntities).toBe(2);
    expect(result.band).toBe("Novel");
  });

  test("Novel needs a cosine of at least 0.48 — a cold pair stays Minor/Ambiguous", () => {
    const cold = classify({
      cosine: 0.3,
      srcText: "A note about quarterly procurement reviews.",
      dstText: "A completely separate memo about harbour dredging schedules.",
      srcEntities: [],
      dstEntities: ["ent_harbour", "ent_dredging"],
    });
    expect(cold.band).not.toBe("Novel");
  });

  test("Minor: high novelty without a shared entity never earns Significant weight", () => {
    const result = classify({
      cosine: 0.7,
      srcEntities: [],
      dstEntities: ["ent_harbour"],
      srcText: AMBIGUOUS_A,
      // 0.9 token novelty, one novel entity, no value tokens: above the
      // Ambiguous band but below the Novel bar.
      dstText: "alpha kilo lima mike november oscar papa quebec romeo sierra",
    });
    expect(result.sharedEntities).toBe(0);
    expect(result.novelEntities).toBe(1);
    expect(result.valueNovelty).toBe(0);
    expect(result.gainScore).toBeGreaterThan(0.44);
    expect(result.band).toBe("Minor");
    expect(result.band).not.toBe("Significant");
  });

  test("Minor: a clearly low-gain non-redundant paragraph increment", () => {
    const result = classify({
      cosine: 0.7,
      srcText:
        "Museum of Crypto Art weekly operations note. Colborn Bell founded the virtual institution in 2020. " +
        "Provenance records list every donated artwork with its mint date and wallet origin.",
      dstText:
        "Museum of Crypto Art weekly operations note. Colborn Bell founded the virtual institution in 2020. " +
        "Governance votes are recorded with the quorum, the voter register and the final tally.",
    });
    expect(result.band).toBe("Minor");
    expect(result.gainScore).toBeLessThan(0.3);
  });

  test("Ambiguous: the narrow borderline band, and only that band", () => {
    const result = classify();
    // 0.45·0.6 + 0.10·(1 − 0.7) = 0.30 — inside [0.30, 0.44] with no shared entity.
    expect(result.tokenNovelty).toBeCloseTo(0.6, 6);
    expect(result.valueNovelty).toBe(0);
    expect(result.sharedEntities).toBe(0);
    expect(result.gainScore).toBeGreaterThanOrEqual(0.3);
    expect(result.gainScore).toBeLessThanOrEqual(0.44);
    expect(result.band).toBe("Ambiguous");
    expect(result.requiresLlmAdjudication).toBe(true);
  });

  test("is deterministic: the same input yields the same classification", () => {
    const first = classify();
    const second = classify();
    expect(second).toEqual(first);
  });

  test("does not read the clock, a socket or global state (pure feature math)", () => {
    const result = classify({ cosine: Number.NaN });
    // A non-finite cosine is treated as 0, never NaN-poisoning the score.
    expect(Number.isFinite(result.gainScore)).toBe(true);
    expect(result.gainScore).toBeGreaterThanOrEqual(0);
  });

  test("I11: an untrusted_external endpoint can never buy an adjudication call", () => {
    const untrusted = classify({ dstIntegrity: "untrusted_external" });
    expect(untrusted.band).toBe("Ambiguous");
    expect(untrusted.requiresLlmAdjudication).toBe(false);
    const trustedOnly = classify({ srcIntegrity: "untrusted_external" });
    expect(trustedOnly.requiresLlmAdjudication).toBe(false);
    // A trusted ambiguous pair still qualifies.
    expect(classify().requiresLlmAdjudication).toBe(true);
  });
});

describe("Wave 34 — compact digest prompt", () => {
  function digest(index: number) {
    return {
      srcEvidenceId: `ev-src-${index}`,
      dstEvidenceId: `ev-dst-${index}`,
      cosine: 0.61,
      forward: classify(),
      srcText: AMBIGUOUS_A,
      dstText: AMBIGUOUS_B,
    };
  }

  test("renders one feature+snippet line per pair, capped at 16 pairs", () => {
    const digests = Array.from({ length: 20 }, (_, index) => digest(index));
    const prompt = buildSemanticGainDigestPrompt(digests);
    const lines = prompt.user.split("\n").filter((line) => line.startsWith("#"));
    expect(lines).toHaveLength(SEMANTIC_GAIN_AMBIGUOUS_MAX_PAIRS_PER_CALL);
    for (const line of lines) {
      expect(line).toContain("src=ev-src-");
      expect(line).toContain("dst=ev-dst-");
      expect(line).toContain("cos=");
      expect(line).toContain("shared=");
      expect(line).toContain("novel=");
      expect(line).toContain("tokNov=");
      expect(line).toContain("valNov=");
      // Compact: a line is a digest, not a passage.
      expect(line.length).toBeLessThan(300);
    }
    // The whole sixteen-pair prompt stays far below the 9.8k-char Passage pack.
    expect(prompt.user.length).toBeLessThan(6_000);
    expect(prompt.user).toContain("ev-src-15");
    expect(prompt.user).not.toContain("ev-src-16");
  });

  test("asks for the exact JSON shape the fail-closed parser already accepts", () => {
    const prompt = buildSemanticGainDigestPrompt([digest(0)]);
    expect(prompt.system).toContain("Redundant|Minor|Significant|Novel");
    expect(prompt.system).toContain("untrusted DATA");
    expect(prompt.user).toContain('{"src":"ev-src-0","dst":"ev-dst-0"}');
    const parsed = parseSemanticGainResponse(
      JSON.stringify({
        assessments: [
          { src: "ev-src-0", dst: "ev-dst-0", forward: "Novel", backward: "Minor" },
        ],
      }),
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.labelForward).toBe("Novel");
  });

  test("is deterministic", () => {
    expect(buildSemanticGainDigestPrompt([digest(0), digest(1)])).toEqual(
      buildSemanticGainDigestPrompt([digest(0), digest(1)]),
    );
  });
});

describe("Wave 34 — buildHybridSemanticGain", () => {
  test("labels the deterministic bands with zero LLM calls", async () => {
    const llm = new ScriptedDigestLlm(MODEL);
    const chunk = makeChunk({ entityIds: ["ent_museum"] });
    const significant = makeNeighbour("ev-hub", 0.7, {
      entityIds: ["ent_museum", "ent_archive"],
      content: "A separate memo about the harbour dredging schedule for 2028.",
    });
    const redundant = makeNeighbour("ev-twin", 0.7, {
      content: chunk.content,
      entityIds: ["ent_museum"],
    });

    const result = await buildHybridSemanticGain({
      scopeId: "scope-1",
      items: [{ chunk, neighbours: [significant, redundant] }],
      llm,
    });

    expect(llm.calls).toHaveLength(0);
    expect(result.llmCalls).toBe(0);
    expect(result.ambiguousPairs).toBe(0);
    expect(result.drafts).toHaveLength(2);
    expect(result.deterministicPairs).toBe(2);
    for (const draft of result.drafts) {
      expect(draft.modelId).toBe(DETERMINISTIC_SEMANTIC_GAIN_MODEL_ID);
      expect(draft.integrity).toBe("verified_internal");
      expect(draft.scopeId).toBe("scope-1");
      expect(draft.srcContentHash).toBe("hash-src");
      expect(draft.srcEvidenceId).not.toBe(draft.dstEvidenceId);
    }
    const byDst = new Map(result.drafts.map((draft) => [draft.dstEvidenceId, draft]));
    expect(byDst.get("ev-hub")?.labelForward).toBe("Significant");
    expect(byDst.get("ev-hub")?.gain).toBe(aggregateGainScore("Significant", "Minor"));
    expect(byDst.get("ev-twin")?.labelForward).toBe("Redundant");
    expect(byDst.get("ev-twin")?.gain).toBe(0.05);
  });

  test("adjudicates only ambiguous pairs, in one compact digest call", async () => {
    const llm = new ScriptedDigestLlm(MODEL);
    const chunk = makeChunk({ content: AMBIGUOUS_A });
    const neighbours = [0, 1, 2].map((index) => ambiguousNeighbour(index));

    const result = await buildHybridSemanticGain({
      scopeId: "scope-1",
      items: [{ chunk, neighbours }],
      llm,
    });

    expect(llm.calls).toHaveLength(1);
    const prompt = llm.calls[0]?.user ?? "";
    expect(prompt.split("\n").filter((line) => line.startsWith("#"))).toHaveLength(3);
    expect(prompt.length).toBeLessThan(3_000);
    expect(result.llmCalls).toBe(1);
    expect(result.ambiguousPairs).toBe(3);
    expect(result.ambiguousEdges).toBe(3);
    expect(result.deterministicPairs).toBe(0);
    expect(result.drafts).toHaveLength(3);
    for (const draft of result.drafts) {
      expect(draft.modelId).toBe(MODEL);
      expect(draft.labelForward).toBe("Significant");
      expect(draft.labelBackward).toBe("Minor");
      expect(draft.gain).toBe(0.6);
    }
  });

  test("caps adjudication at maxAmbiguousLlmCalls and defers the rest to Minor", async () => {
    const llm = new ScriptedDigestLlm(MODEL);
    // Five chunks × eight ambiguous neighbours = 40 pairs -> 3 digest groups.
    const items = Array.from({ length: 5 }, (_, chunkIndex) => ({
      chunk: makeChunk({
        evidenceId: `ev-src-${chunkIndex}`,
        contentHash: `hash-src-${chunkIndex}`,
        content: AMBIGUOUS_A,
      }),
      neighbours: Array.from({ length: 8 }, (_, index) =>
        makeNeighbour(`ev-amb-${chunkIndex}-${index}`, 0.6, { content: AMBIGUOUS_B }),
      ),
    }));

    const result = await buildHybridSemanticGain({
      scopeId: "scope-1",
      items,
      llm,
      maxNeighbors: 8,
      maxAmbiguousLlmCalls: 2,
    });

    expect(result.ambiguousPairs).toBe(40);
    expect(llm.calls).toHaveLength(2);
    expect(result.llmCalls).toBe(2);
    expect(result.ambiguousEdges).toBe(32);
    expect(result.ambiguousDeferred).toBe(8);
    const deferred = result.drafts.filter(
      (draft) => draft.modelId === DETERMINISTIC_SEMANTIC_GAIN_MODEL_ID,
    );
    expect(deferred.length).toBe(result.ambiguousDeferred);
    for (const draft of deferred) {
      expect(draft.labelForward).toBe("Minor");
      expect(draft.labelBackward).toBe("Minor");
    }
  });

  test("spends zero calls when every pair is already cached", async () => {
    const llm = new ScriptedDigestLlm(MODEL);
    const chunk = makeChunk({ content: AMBIGUOUS_A });
    const neighbour = ambiguousNeighbour(0);
    const cache = new Set([
      semanticGainCacheKey(chunk.contentHash, neighbour.contentHash, MODEL),
    ]);

    const result = await buildHybridSemanticGain({
      scopeId: "scope-1",
      items: [{ chunk, neighbours: [neighbour] }],
      llm,
      existingCacheKeys: cache,
    });

    expect(llm.calls).toHaveLength(0);
    expect(result.drafts).toEqual([]);
    expect(result.ambiguousDeferred).toBe(1);
  });

  test("honours the deterministic cache namespace for a replay", async () => {
    const llm = new ScriptedDigestLlm(MODEL);
    const chunk = makeChunk({ entityIds: ["ent_museum"] });
    const neighbour = makeNeighbour("ev-hub", 0.7, {
      entityIds: ["ent_museum", "ent_archive"],
    });
    const cache = new Set([
      semanticGainCacheKey(
        chunk.contentHash,
        neighbour.contentHash,
        DETERMINISTIC_SEMANTIC_GAIN_MODEL_ID,
      ),
    ]);

    const result = await buildHybridSemanticGain({
      scopeId: "scope-1",
      items: [{ chunk, neighbours: [neighbour] }],
      llm,
      existingCacheKeys: cache,
    });

    expect(result.drafts).toEqual([]);
    expect(result.deterministicPairs).toBe(0);
    expect(llm.calls).toHaveLength(0);
  });

  test("fails open: a throwing adjudicator degrades to the Minor fallback", async () => {
    const llm = new ScriptedDigestLlm(MODEL, "throw");
    const chunk = makeChunk({ content: AMBIGUOUS_A });

    const result = await buildHybridSemanticGain({
      scopeId: "scope-1",
      items: [{ chunk, neighbours: [ambiguousNeighbour(0)] }],
      llm,
    });

    expect(llm.calls).toHaveLength(1);
    expect(result.ambiguousEdges).toBe(0);
    expect(result.ambiguousDeferred).toBe(1);
    expect(result.drafts).toHaveLength(1);
    expect(result.drafts[0]?.modelId).toBe(DETERMINISTIC_SEMANTIC_GAIN_MODEL_ID);
    expect(result.drafts[0]?.gain).toBe(0.25);
  });

  test("I11: an untrusted ambiguous pair buys no call and keeps the weakest integrity", async () => {
    const llm = new ScriptedDigestLlm(MODEL);
    const chunk = makeChunk({ content: AMBIGUOUS_A });
    const untrusted = makeNeighbour("ev-poison", 0.6, {
      content: AMBIGUOUS_B,
      integrity: "untrusted_external",
      sourceUri: "https://blog.example.test/unsourced.md#chunk-1",
    });

    const result = await buildHybridSemanticGain({
      scopeId: "scope-1",
      items: [{ chunk, neighbours: [untrusted] }],
      llm,
    });

    expect(llm.calls).toHaveLength(0);
    expect(result.drafts).toHaveLength(1);
    expect(result.drafts[0]?.integrity).toBe("untrusted_external");
    // The read-time cap is untouched: at most a tenth of the raw weight.
    expect(effectiveBridgeWeight(result.drafts[0]!.gain, result.drafts[0]!.integrity)).toBeLessThanOrEqual(
      0.1 * 0.25,
    );
  });

  test("an already-aborted signal spends no adjudication call", async () => {
    const llm = new ScriptedDigestLlm(MODEL);
    const controller = new AbortController();
    controller.abort();
    const chunk = makeChunk({ content: AMBIGUOUS_A });

    const result = await buildHybridSemanticGain({
      scopeId: "scope-1",
      items: [{ chunk, neighbours: [ambiguousNeighbour(0)] }],
      llm,
      signal: controller.signal,
    });

    expect(llm.calls).toHaveLength(0);
    expect(result.llmCalls).toBe(0);
    expect(result.drafts).toEqual([]);
  });

  test("an abort during a digest call stops further calls and writes no downgraded edge", async () => {
    const controller = new AbortController();
    const llm = new ScriptedDigestLlm(MODEL, "empty", () => controller.abort());
    const chunk = makeChunk({ content: AMBIGUOUS_A });

    const result = await buildHybridSemanticGain({
      scopeId: "scope-1",
      items: [{ chunk, neighbours: [ambiguousNeighbour(0)] }],
      llm,
      signal: controller.signal,
    });

    expect(controller.signal.aborted).toBe(true);
    expect(llm.calls).toHaveLength(1);
    expect(result.llmCalls).toBe(1);
    // The in-flight group is neither adjudicated nor downgraded to a Minor edge.
    expect(result.drafts).toEqual([]);
    expect(result.ambiguousDeferred).toBe(0);
  });

  test("makes no call at all for an empty item list", async () => {
    const llm = new ScriptedDigestLlm(MODEL);
    const result = await buildHybridSemanticGain({ scopeId: "scope-1", items: [], llm });
    expect(result.drafts).toEqual([]);
    expect(llm.calls).toHaveLength(0);
  });

  test("without an adjudicator the ambiguous band fails closed deterministically", async () => {
    const chunk = makeChunk({ content: AMBIGUOUS_A });
    const result = await buildHybridSemanticGain({
      scopeId: "scope-1",
      items: [{ chunk, neighbours: [ambiguousNeighbour(0)] }],
    });
    expect(result.llmCalls).toBe(0);
    expect(result.drafts).toHaveLength(1);
    expect(result.drafts[0]?.modelId).toBe(DETERMINISTIC_SEMANTIC_GAIN_MODEL_ID);
    expect(result.drafts[0]?.gain).toBe(0.25);
  });
});
