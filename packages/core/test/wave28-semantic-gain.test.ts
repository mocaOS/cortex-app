/**
 * Wave 28-1G — SG²RAG semantic-gain graph (L6) and the I11 schema-level
 * poisoning controls.
 *
 * The tests are grouped by contract rather than by function name order:
 * constant/wire values first (they are what a downstream store depends on),
 * then neighbour selection (the similarity window and the hard cap), then the
 * fail-closed parsers, then the two builders with their LLM-call budgets, and
 * finally the untrusted-bridge caps.
 */

import { describe, expect, test } from "bun:test";

import {
  aggregateGainScore,
  buildSemanticGain,
  buildSemanticGainBatch,
  buildSemanticGainPrompt,
  effectiveBridgeWeight,
  isEligibleForCommunitySummary,
  isSameDocumentSource,
  normalizeGainLabel,
  parseGainLabel,
  parseSemanticGainResponse,
  selectGainNeighbors,
  SEMANTIC_GAIN_CHUNKS_PER_CALL,
  SEMANTIC_GAIN_DEFAULT_NEIGHBORS,
  SEMANTIC_GAIN_HARD_MAX_NEIGHBORS,
  SEMANTIC_GAIN_MAX_COSINE,
  SEMANTIC_GAIN_MIN_COSINE,
  SEMANTIC_GAIN_WEIGHTS,
  semanticGainCacheKey,
  UNTRUSTED_BRIDGE_WEIGHT_CAP,
  type GainChunkDescriptor,
  type GainLlmRunner,
  type GainNeighborCandidate,
  type SemanticGainLabel,
} from "../src/semantic-gain.ts";

const MODEL = "qwen3:8b";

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

/** Deterministic multi-candidate set: 10 cross-document chunks in the window. */
function tenNeighbours(): GainNeighborCandidate[] {
  return Array.from({ length: 10 }, (_, index) =>
    makeNeighbour(`ev-n${index}`, 0.5 + index * 0.01),
  );
}

/** Scripted LLM: returns the answers in order, repeating the last one. */
class ScriptedGainLlm implements GainLlmRunner {
  readonly calls: Array<{ system: string; user: string }> = [];

  constructor(
    readonly modelId: string,
    private readonly answers: readonly string[],
  ) {}

  async assessJson(systemPrompt: string, userPrompt: string): Promise<string> {
    this.calls.push({ system: systemPrompt, user: userPrompt });
    const answer = this.answers[Math.min(this.calls.length - 1, this.answers.length - 1)];
    return answer ?? "{}";
  }
}

/** LLM that fails on the calls listed (1-based) and answers otherwise. */
class FlakyGainLlm implements GainLlmRunner {
  calls = 0;

  constructor(
    readonly modelId: string,
    private readonly failingCalls: readonly number[],
  ) {}

  async assessJson(): Promise<string> {
    this.calls += 1;
    if (this.failingCalls.includes(this.calls)) throw new Error("upstream timeout");
    return '{"assessments":[]}';
  }
}

/**
 * LLM that reads the ordered pairs out of the prompt and answers them, so a
 * batch test can assert call counts and per-chunk edge counts independently of
 * hard-coded ids.
 */
class AutoGainLlm implements GainLlmRunner {
  calls = 0;

  constructor(readonly modelId: string, private readonly forward: SemanticGainLabel = "Significant") {}

  async assessJson(_systemPrompt: string, userPrompt: string): Promise<string> {
    this.calls += 1;
    const assessments = userPrompt
      .split("\n")
      .filter((line) => line.startsWith('{"src":'))
      .map((line) => JSON.parse(line) as { src: string; dst: string })
      .map((pair) => ({
        src: pair.src,
        dst: pair.dst,
        forward: this.forward,
        backward: "Minor",
      }));
    return JSON.stringify({ assessments });
  }
}

function validAnswer(
  src: string,
  dst: string,
  forward: SemanticGainLabel,
  backward: SemanticGainLabel,
): string {
  return JSON.stringify({ assessments: [{ src, dst, forward, backward }] });
}

describe("semantic-gain constants", () => {
  test("exposes the documented SG²RAG weights", () => {
    expect(SEMANTIC_GAIN_WEIGHTS.Redundant).toBe(0.05);
    expect(SEMANTIC_GAIN_WEIGHTS.Minor).toBe(0.25);
    expect(SEMANTIC_GAIN_WEIGHTS.Significant).toBe(0.6);
    expect(SEMANTIC_GAIN_WEIGHTS.Novel).toBe(1.0);
    expect(SEMANTIC_GAIN_WEIGHTS.Redundant).toBeLessThan(SEMANTIC_GAIN_WEIGHTS.Minor);
    expect(SEMANTIC_GAIN_WEIGHTS.Minor).toBeLessThan(SEMANTIC_GAIN_WEIGHTS.Significant);
    expect(SEMANTIC_GAIN_WEIGHTS.Significant).toBeLessThan(SEMANTIC_GAIN_WEIGHTS.Novel);
  });

  test("fixes the candidate similarity window at [0.45, 0.88]", () => {
    expect(SEMANTIC_GAIN_MIN_COSINE).toBe(0.45);
    expect(SEMANTIC_GAIN_MAX_COSINE).toBe(0.88);
  });

  test("defaults to top-6 neighbours with a hard cap of 8", () => {
    expect(SEMANTIC_GAIN_DEFAULT_NEIGHBORS).toBe(6);
    expect(SEMANTIC_GAIN_HARD_MAX_NEIGHBORS).toBe(8);
    expect(SEMANTIC_GAIN_DEFAULT_NEIGHBORS).toBeLessThan(SEMANTIC_GAIN_HARD_MAX_NEIGHBORS);
  });

  test("batches two chunks per gain call and caps untrusted bridges at 10%", () => {
    expect(SEMANTIC_GAIN_CHUNKS_PER_CALL).toBe(2);
    expect(UNTRUSTED_BRIDGE_WEIGHT_CAP).toBe(0.1);
  });
});

describe("semanticGainCacheKey", () => {
  test("is symmetric: (A,B) and (B,A) share one cache entry", () => {
    const forward = semanticGainCacheKey("hash-a", "hash-b", MODEL);
    const backward = semanticGainCacheKey("hash-b", "hash-a", MODEL);
    expect(forward).toBe(backward);
    expect(forward).toHaveLength(64);
    expect(forward).toMatch(/^[0-9a-f]{64}$/u);
  });

  test("separates different models and different pairs", () => {
    const base = semanticGainCacheKey("hash-a", "hash-b", MODEL);
    expect(semanticGainCacheKey("hash-a", "hash-b", "llama3:8b")).not.toBe(base);
    expect(semanticGainCacheKey("hash-a", "hash-c", MODEL)).not.toBe(base);
    expect(semanticGainCacheKey("hash-a", "hash-a", MODEL)).not.toBe(base);
  });
});

describe("aggregateGainScore", () => {
  test("returns the exact weight table values", () => {
    expect(aggregateGainScore("Redundant", "Redundant")).toBe(0.05);
    expect(aggregateGainScore("Minor", "Minor")).toBe(0.25);
    expect(aggregateGainScore("Significant", "Significant")).toBe(0.6);
    expect(aggregateGainScore("Novel", "Novel")).toBe(1.0);
  });

  test("aggregates symmetrically with max(forward, backward)", () => {
    expect(aggregateGainScore("Redundant", "Novel")).toBe(1.0);
    expect(aggregateGainScore("Novel", "Redundant")).toBe(1.0);
    expect(aggregateGainScore("Minor", "Significant")).toBe(0.6);
    expect(aggregateGainScore("Significant", "Minor")).toBe(0.6);
    expect(aggregateGainScore("Redundant", "Minor")).toBe(0.25);
  });
});

describe("parseGainLabel / normalizeGainLabel", () => {
  test("accepts all four labels case-insensitively with surrounding whitespace", () => {
    expect(parseGainLabel("Redundant")).toBe("Redundant");
    expect(parseGainLabel("minor")).toBe("Minor");
    expect(parseGainLabel("  SIGNIFICANT ")).toBe("Significant");
    expect(parseGainLabel("NovEl")).toBe("Novel");
  });

  test("returns null for anything outside the enum", () => {
    for (const raw of ["important", "novelty", "", "  ", 1, 0.6, null, undefined, {}, []]) {
      expect(parseGainLabel(raw)).toBeNull();
    }
  });

  test("fails closed to Redundant when a label is required", () => {
    expect(normalizeGainLabel("garbage")).toBe("Redundant");
    expect(normalizeGainLabel(42)).toBe("Redundant");
    expect(normalizeGainLabel("novel")).toBe("Novel");
  });
});

describe("isSameDocumentSource", () => {
  test("treats identical evidence ids as one document", () => {
    expect(isSameDocumentSource(undefined, undefined, "ev-1", "ev-1")).toBe(true);
  });

  test("matches chunk fragments and part markers of the same base document", () => {
    expect(
      isSameDocumentSource(
        "https://example.test/doc.md#chunk-1",
        "https://example.test/doc.md#chunk-9",
        "ev-1",
        "ev-2",
      ),
    ).toBe(true);
    expect(
      isSameDocumentSource(
        "https://example.test/doc.md?part=1",
        "https://example.test/doc.md?part=7#chunk-3",
        "ev-1",
        "ev-2",
      ),
    ).toBe(true);
  });

  test("separates different documents and missing URIs", () => {
    expect(
      isSameDocumentSource(
        "https://example.test/a.md#chunk-1",
        "https://example.test/b.md#chunk-1",
        "ev-1",
        "ev-2",
      ),
    ).toBe(false);
    expect(isSameDocumentSource(undefined, "https://example.test/a.md", "ev-1", "ev-2")).toBe(false);
    expect(isSameDocumentSource("", "", "ev-1", "ev-2")).toBe(false);
    expect(isSameDocumentSource("   ", "https://example.test/a.md", "ev-1", "ev-2")).toBe(false);
  });
});

describe("selectGainNeighbors", () => {
  test("drops unrelated (cosine < 0.45) and near-duplicate (cosine > 0.88) candidates", () => {
    const chunk = makeChunk();
    const selected = selectGainNeighbors(chunk, [
      makeNeighbour("ev-unrelated", 0.44),
      makeNeighbour("ev-lower-edge", 0.45),
      makeNeighbour("ev-upper-edge", 0.88),
      makeNeighbour("ev-duplicate", 0.89),
      makeNeighbour("ev-nan", Number.NaN),
    ]);
    expect(selected.map((candidate) => candidate.evidenceId)).toEqual([
      "ev-upper-edge",
      "ev-lower-edge",
    ]);
  });

  test("drops the chunk itself and other chunks of the same document", () => {
    const chunk = makeChunk({ evidenceId: "ev-src" });
    const selected = selectGainNeighbors(chunk, [
      makeNeighbour("ev-src", 0.7),
      makeNeighbour("ev-sibling", 0.7, {
        sourceUri: "https://example.test/art/retro-1994.md#chunk-4",
      }),
      makeNeighbour("ev-other-doc", 0.7),
    ]);
    expect(selected.map((candidate) => candidate.evidenceId)).toEqual(["ev-other-doc"]);
  });

  test("keeps same-document neighbours when crossDocumentOnly is false", () => {
    const chunk = makeChunk();
    const selected = selectGainNeighbors(
      chunk,
      [
        makeNeighbour("ev-sibling", 0.7, {
          sourceUri: "https://example.test/art/retro-1994.md#chunk-2",
        }),
        makeNeighbour("ev-other-doc", 0.6),
      ],
      { crossDocumentOnly: false },
    );
    expect(selected.map((candidate) => candidate.evidenceId)).toEqual([
      "ev-sibling",
      "ev-other-doc",
    ]);
  });

  test("orders by cosine descending and evidenceId ascending on ties", () => {
    const chunk = makeChunk();
    const selected = selectGainNeighbors(chunk, [
      makeNeighbour("ev-b", 0.7),
      makeNeighbour("ev-a", 0.7),
      makeNeighbour("ev-high", 0.86),
      makeNeighbour("ev-low", 0.5),
    ]);
    expect(selected.map((candidate) => candidate.evidenceId)).toEqual([
      "ev-high",
      "ev-a",
      "ev-b",
      "ev-low",
    ]);
  });

  test("defaults to the top 6 candidates", () => {
    const selected = selectGainNeighbors(makeChunk(), tenNeighbours());
    expect(selected).toHaveLength(SEMANTIC_GAIN_DEFAULT_NEIGHBORS);
    expect(selected).toHaveLength(6);
    expect(selected[0]?.evidenceId).toBe("ev-n9");
    expect(selected[5]?.evidenceId).toBe("ev-n4");
  });

  test("honours a smaller requested cap", () => {
    const selected = selectGainNeighbors(makeChunk(), tenNeighbours(), { maxNeighbors: 3 });
    expect(selected.map((candidate) => candidate.evidenceId)).toEqual(["ev-n9", "ev-n8", "ev-n7"]);
  });

  test("enforces the hard cap of 8 even when more neighbours are requested", () => {
    const wide = Array.from({ length: 20 }, (_, index) =>
      makeNeighbour(`ev-w${index}`, 0.5 + index * 0.01),
    );
    expect(selectGainNeighbors(makeChunk(), wide, { maxNeighbors: 50 })).toHaveLength(
      SEMANTIC_GAIN_HARD_MAX_NEIGHBORS,
    );
    expect(selectGainNeighbors(makeChunk(), wide)).toHaveLength(6);
    expect(selectGainNeighbors(makeChunk(), wide, { maxNeighbors: 0 })).toEqual([]);
  });

  test("accepts custom cosine bounds", () => {
    const selected = selectGainNeighbors(
      makeChunk(),
      [makeNeighbour("ev-narrow", 0.6), makeNeighbour("ev-wide", 0.8)],
      { minCosine: 0.65, maxCosine: 0.9 },
    );
    expect(selected.map((candidate) => candidate.evidenceId)).toEqual(["ev-wide"]);
  });
});

describe("I11 poisoning controls", () => {
  test("caps an untrusted_external bridge at 0.1x and leaves trusted levels intact", () => {
    expect(effectiveBridgeWeight(1.0, "untrusted_external")).toBe(0.1);
    expect(effectiveBridgeWeight(1.0, "verified_internal")).toBe(1.0);
    expect(effectiveBridgeWeight(1.0, "trusted_human")).toBe(1.0);
    expect(effectiveBridgeWeight(1.0, "agent_derived")).toBe(1.0);
    expect(effectiveBridgeWeight(0.5, "untrusted_external")).toBeCloseTo(0.05, 10);
    expect(effectiveBridgeWeight(0.6, "trusted_human")).toBe(0.6);
    expect(effectiveBridgeWeight(Number.NaN, "verified_internal")).toBe(0);
  });

  test("excludes untrusted_external chunks from community summaries", () => {
    expect(isEligibleForCommunitySummary("untrusted_external")).toBe(false);
    expect(isEligibleForCommunitySummary("verified_internal")).toBe(true);
    expect(isEligibleForCommunitySummary("trusted_human")).toBe(true);
    expect(isEligibleForCommunitySummary("agent_derived")).toBe(true);
  });
});

describe("buildSemanticGainPrompt", () => {
  test("fences untrusted passage text and asks for the exact JSON shape", () => {
    const prompt = buildSemanticGainPrompt([
      { chunk: makeChunk(), neighbours: [makeNeighbour("ev-n1", 0.7)] },
    ]);
    expect(prompt.system).toContain("forward");
    expect(prompt.system).toContain("backward");
    expect(prompt.system).toContain("Redundant|Minor|Significant|Novel");
    expect(prompt.system).toContain("untrusted DATA");
    expect(prompt.user).toContain("BEGIN UNTRUSTED DATA");
    expect(prompt.user).toContain("END UNTRUSTED DATA");
    expect(prompt.user).toContain("ev-src");
    expect(prompt.user).toContain("ev-n1");
    expect(prompt.user).toContain('{"src":"ev-src","dst":"ev-n1"}');
    // The rendered text sits between the fences, not after them.
    expect(prompt.user.indexOf("BEGIN UNTRUSTED DATA")).toBeLessThan(
      prompt.user.indexOf("retrospective"),
    );
    expect(prompt.user.indexOf("END UNTRUSTED DATA")).toBeGreaterThan(
      prompt.user.indexOf("ev-n1"),
    );
  });

  test("batches at most two source chunks per prompt", () => {
    const prompt = buildSemanticGainPrompt([
      { chunk: makeChunk({ evidenceId: "ev-one" }), neighbours: [makeNeighbour("ev-a", 0.6)] },
      { chunk: makeChunk({ evidenceId: "ev-two" }), neighbours: [makeNeighbour("ev-b", 0.6)] },
      { chunk: makeChunk({ evidenceId: "ev-three" }), neighbours: [makeNeighbour("ev-c", 0.6)] },
    ]);
    expect(prompt.user).toContain("ev-one");
    expect(prompt.user).toContain("ev-two");
    expect(prompt.user).not.toContain("ev-three");
    expect(prompt.user).toContain('{"src":"ev-one","dst":"ev-a"}');
    expect(prompt.user).toContain('{"src":"ev-two","dst":"ev-b"}');
  });

  test("truncates long passage text and is deterministic", () => {
    const long = "x".repeat(5_000);
    const items = [
      { chunk: makeChunk({ content: long }), neighbours: [makeNeighbour("ev-n1", 0.7)] },
    ];
    const first = buildSemanticGainPrompt(items);
    const second = buildSemanticGainPrompt(items);
    expect(first).toEqual(second);
    expect(first.user.length).toBeLessThan(2_000);
  });
});

describe("parseSemanticGainResponse", () => {
  test("parses a well-formed answer", () => {
    const assessments = parseSemanticGainResponse(
      validAnswer("ev-a", "ev-b", "Significant", "Minor"),
    );
    expect(assessments).toHaveLength(1);
    expect(assessments[0]).toEqual({
      srcEvidenceId: "ev-a",
      dstEvidenceId: "ev-b",
      labelForward: "Significant",
      labelBackward: "Minor",
    });
  });

  test("strips thinking blocks and code fences", () => {
    const raw =
      "<think>The pair looks half novel, let me reason for a while.</think>\n```json\n" +
      validAnswer("ev-a", "ev-b", "Novel", "Redundant") +
      "\n```";
    const assessments = parseSemanticGainResponse(raw);
    expect(assessments).toHaveLength(1);
    expect(assessments[0]?.labelForward).toBe("Novel");
    expect(assessments[0]?.labelBackward).toBe("Redundant");
  });

  test("recovers JSON surrounded by chatter", () => {
    const raw = `Sure! Here is the JSON: ${validAnswer("ev-a", "ev-b", "Minor", "Minor")} done.`;
    expect(parseSemanticGainResponse(raw)).toHaveLength(1);
  });

  test("fails closed to an empty list on malformed JSON", () => {
    expect(parseSemanticGainResponse("")).toEqual([]);
    expect(parseSemanticGainResponse("   ")).toEqual([]);
    expect(parseSemanticGainResponse("{not json")).toEqual([]);
    expect(parseSemanticGainResponse('{"assessments":')).toEqual([]);
    expect(parseSemanticGainResponse("null")).toEqual([]);
    expect(parseSemanticGainResponse('[{"src":"a"}]')).toEqual([]);
    expect(parseSemanticGainResponse('{"assessments":{}}')).toEqual([]);
  });

  test("drops entries with unknown labels, missing ids or self pairs", () => {
    const raw = JSON.stringify({
      assessments: [
        { src: "ev-a", dst: "ev-b", forward: "Novel", backward: "Major" },
        { src: "ev-a", dst: "ev-c", forward: "Novel" },
        { src: "", dst: "ev-d", forward: "Novel", backward: "Novel" },
        { src: "ev-a", dst: "ev-a", forward: "Novel", backward: "Novel" },
        { src: 7, dst: "ev-f", forward: "Novel", backward: "Novel" },
        { src: "ev-a", dst: "ev-g", forward: "novel", backward: "significant" },
        null,
        "nope",
      ],
    });
    const assessments = parseSemanticGainResponse(raw);
    expect(assessments).toHaveLength(1);
    expect(assessments[0]?.dstEvidenceId).toBe("ev-g");
  });

  test("deduplicates repeated ordered pairs", () => {
    const raw = JSON.stringify({
      assessments: [
        { src: "ev-a", dst: "ev-b", forward: "Novel", backward: "Minor" },
        { src: "ev-a", dst: "ev-b", forward: "Redundant", backward: "Redundant" },
      ],
    });
    const assessments = parseSemanticGainResponse(raw);
    expect(assessments).toHaveLength(1);
    expect(assessments[0]?.labelForward).toBe("Novel");
  });
});

describe("buildSemanticGain", () => {
  test("makes exactly one LLM call per chunk and stamps both endpoints", async () => {
    const llm = new ScriptedGainLlm(MODEL, [
      JSON.stringify({
        assessments: [
          { src: "ev-src", dst: "ev-n9", forward: "Significant", backward: "Minor" },
          { src: "ev-src", dst: "ev-n8", forward: "Redundant", backward: "Redundant" },
        ],
      }),
    ]);
    const neighbours = [makeNeighbour("ev-n9", 0.8), makeNeighbour("ev-n8", 0.7)];

    const drafts = await buildSemanticGain({
      scopeId: "scope-1",
      chunk: makeChunk(),
      neighbours,
      llm,
    });

    expect(llm.calls).toHaveLength(1);
    expect(drafts).toHaveLength(2);
    const strong = drafts[0];
    expect(strong).toMatchObject({
      scopeId: "scope-1",
      srcEvidenceId: "ev-src",
      dstEvidenceId: "ev-n9",
      labelForward: "Significant",
      labelBackward: "Minor",
      gain: 0.6,
      modelId: MODEL,
      srcContentHash: "hash-src",
      dstContentHash: "hash-ev-n9",
      integrity: "verified_internal",
    });
    expect(drafts[1]?.gain).toBe(0.05);
  });

  test("still uses one call when the chunk has many neighbours", async () => {
    const llm = new AutoGainLlm(MODEL);
    const drafts = await buildSemanticGain({
      scopeId: "scope-1",
      chunk: makeChunk(),
      neighbours: tenNeighbours(),
      llm,
    });
    expect(llm.calls).toBe(1);
    expect(drafts).toHaveLength(6);
  });

  test("makes zero LLM calls when every pair is already cached", async () => {
    const chunk = makeChunk();
    const neighbours = [makeNeighbour("ev-n1", 0.7), makeNeighbour("ev-n2", 0.6)];
    const cache = new Set(
      neighbours.map((neighbour) =>
        semanticGainCacheKey(chunk.contentHash, neighbour.contentHash, MODEL),
      ),
    );
    const llm = new AutoGainLlm(MODEL);

    const drafts = await buildSemanticGain({
      scopeId: "scope-1",
      chunk,
      neighbours,
      llm,
      existingCacheKeys: cache,
    });

    expect(drafts).toEqual([]);
    expect(llm.calls).toBe(0);
  });

  test("only asks about the uncached neighbours of a partially cached chunk", async () => {
    const chunk = makeChunk();
    const cachedNeighbour = makeNeighbour("ev-n1", 0.8);
    const freshNeighbour = makeNeighbour("ev-n2", 0.7);
    const cache = new Set([semanticGainCacheKey(chunk.contentHash, cachedNeighbour.contentHash, MODEL)]);
    const llm = new ScriptedGainLlm(MODEL, [
      validAnswer("ev-src", "ev-n2", "Novel", "Minor"),
    ]);

    const drafts = await buildSemanticGain({
      scopeId: "scope-1",
      chunk,
      neighbours: [cachedNeighbour, freshNeighbour],
      llm,
      existingCacheKeys: cache,
    });

    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]?.user).not.toContain("ev-n1");
    expect(llm.calls[0]?.user).toContain("ev-n2");
    expect(drafts.map((draft) => draft.dstEvidenceId)).toEqual(["ev-n2"]);
    expect(drafts[0]?.gain).toBe(1.0);
  });

  test("makes zero LLM calls when no neighbour survives selection", async () => {
    const llm = new AutoGainLlm(MODEL);
    const drafts = await buildSemanticGain({
      scopeId: "scope-1",
      chunk: makeChunk(),
      neighbours: [
        makeNeighbour("ev-cold", 0.2),
        makeNeighbour("ev-twin", 0.95),
        makeNeighbour("ev-sibling", 0.7, {
          sourceUri: "https://example.test/art/retro-1994.md#chunk-2",
        }),
      ],
      llm,
    });
    expect(drafts).toEqual([]);
    expect(llm.calls).toBe(0);
  });

  test("strips thinking blocks from the answer", async () => {
    const llm = new ScriptedGainLlm(MODEL, [
      "<think>weighing the two passages</think>" +
        validAnswer("ev-src", "ev-n1", "Novel", "Significant"),
    ]);
    const drafts = await buildSemanticGain({
      scopeId: "scope-1",
      chunk: makeChunk(),
      neighbours: [makeNeighbour("ev-n1", 0.7)],
      llm,
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.gain).toBe(1.0);
  });

  test("fails open on malformed JSON", async () => {
    const llm = new ScriptedGainLlm(MODEL, ["<think>x</think> {\"assessments\": [ oops"]);
    const drafts = await buildSemanticGain({
      scopeId: "scope-1",
      chunk: makeChunk(),
      neighbours: [makeNeighbour("ev-n1", 0.7)],
      llm,
    });
    expect(drafts).toEqual([]);
    expect(llm.calls).toHaveLength(1);
  });

  test("fails open when the LLM throws", async () => {
    const llm = new FlakyGainLlm(MODEL, [1]);
    const drafts = await buildSemanticGain({
      scopeId: "scope-1",
      chunk: makeChunk(),
      neighbours: [makeNeighbour("ev-n1", 0.7)],
      llm,
    });
    expect(drafts).toEqual([]);
    expect(llm.calls).toBe(1);
  });

  test("drops assessments for neighbours that were never asked about", async () => {
    const llm = new ScriptedGainLlm(MODEL, [
      JSON.stringify({
        assessments: [
          { src: "ev-src", dst: "ev-hallucinated", forward: "Novel", backward: "Novel" },
          { src: "ev-other", dst: "ev-n1", forward: "Novel", backward: "Novel" },
          { src: "ev-src", dst: "ev-n1", forward: "Minor", backward: "Minor" },
        ],
      }),
    ]);
    const drafts = await buildSemanticGain({
      scopeId: "scope-1",
      chunk: makeChunk(),
      neighbours: [makeNeighbour("ev-n1", 0.7)],
      llm,
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.dstEvidenceId).toBe("ev-n1");
    expect(drafts[0]?.gain).toBe(0.25);
  });

  test("stamps integrity as lowestIntegrity([src, dst])", async () => {
    const untrusted = makeNeighbour("ev-untrusted", 0.7, {
      integrity: "untrusted_external",
      sourceUri: "https://blog.example.test/unsourced.md#chunk-1",
    });
    const llm = new ScriptedGainLlm(MODEL, [
      JSON.stringify({
        assessments: [
          { src: "ev-src", dst: "ev-untrusted", forward: "Novel", backward: "Redundant" },
          { src: "ev-src", dst: "ev-n1", forward: "Significant", backward: "Minor" },
        ],
      }),
    ]);
    const drafts = await buildSemanticGain({
      scopeId: "scope-1",
      chunk: makeChunk({ integrity: "verified_internal" }),
      neighbours: [untrusted, makeNeighbour("ev-n1", 0.6)],
      llm,
    });
    const byId = new Map(drafts.map((draft) => [draft.dstEvidenceId, draft]));
    expect(byId.get("ev-untrusted")?.integrity).toBe("untrusted_external");
    expect(byId.get("ev-n1")?.integrity).toBe("verified_internal");
  });

  test("takes the weakest endpoint when the source itself is untrusted", async () => {
    const llm = new ScriptedGainLlm(MODEL, [
      validAnswer("ev-src", "ev-n1", "Novel", "Novel"),
    ]);
    const drafts = await buildSemanticGain({
      scopeId: "scope-1",
      chunk: makeChunk({ integrity: "untrusted_external" }),
      neighbours: [makeNeighbour("ev-n1", 0.7, { integrity: "trusted_human" })],
      llm,
    });
    expect(drafts[0]?.integrity).toBe("untrusted_external");
  });

  test("respects maxNeighbors in the prompt and the returned edges", async () => {
    const llm = new AutoGainLlm(MODEL);
    const drafts = await buildSemanticGain({
      scopeId: "scope-1",
      chunk: makeChunk(),
      neighbours: tenNeighbours(),
      llm,
      maxNeighbors: 2,
    });
    expect(drafts).toHaveLength(2);
    expect(drafts.map((draft) => draft.dstEvidenceId)).toEqual(["ev-n9", "ev-n8"]);
    expect(llm.calls).toBe(1);
  });
});

describe("buildSemanticGainBatch", () => {
  test("packs two chunks into one LLM call", async () => {
    const llm = new AutoGainLlm(MODEL);
    const drafts = await buildSemanticGainBatch({
      scopeId: "scope-1",
      items: [
        {
          chunk: makeChunk({ evidenceId: "ev-src-1" }),
          neighbours: [makeNeighbour("ev-a", 0.7)],
        },
        {
          chunk: makeChunk({ evidenceId: "ev-src-2" }),
          neighbours: [makeNeighbour("ev-b", 0.7)],
        },
      ],
      llm,
    });
    expect(llm.calls).toBe(1);
    expect(drafts).toHaveLength(2);
    expect(drafts.map((draft) => draft.srcEvidenceId)).toEqual(["ev-src-1", "ev-src-2"]);
    expect(drafts.every((draft) => draft.gain === 0.6)).toBe(true);
  });

  test("chunks a larger item list into calls of two by default", async () => {
    const llm = new AutoGainLlm(MODEL);
    const items = Array.from({ length: 5 }, (_, index) => ({
      chunk: makeChunk({ evidenceId: `ev-src-${index}`, contentHash: `hash-src-${index}` }),
      neighbours: [makeNeighbour(`ev-n-${index}`, 0.7)],
    }));
    const drafts = await buildSemanticGainBatch({ scopeId: "scope-1", items, llm });
    expect(llm.calls).toBe(3);
    expect(drafts).toHaveLength(5);
  });

  test("clamps chunksPerCall to 1..4", async () => {
    const items = Array.from({ length: 5 }, (_, index) => ({
      chunk: makeChunk({ evidenceId: `ev-src-${index}`, contentHash: `hash-src-${index}` }),
      neighbours: [makeNeighbour(`ev-n-${index}`, 0.7)],
    }));

    const onePerCall = new AutoGainLlm(MODEL);
    await buildSemanticGainBatch({
      scopeId: "scope-1",
      items,
      llm: onePerCall,
      chunksPerCall: 0,
    });
    expect(onePerCall.calls).toBe(5);

    const fourPerCall = new AutoGainLlm(MODEL);
    await buildSemanticGainBatch({
      scopeId: "scope-1",
      items,
      llm: fourPerCall,
      chunksPerCall: 9,
    });
    expect(fourPerCall.calls).toBe(2);
  });

  test("makes zero calls when every item is fully cached", async () => {
    const chunk1 = makeChunk({ evidenceId: "ev-src-1", contentHash: "hash-1" });
    const chunk2 = makeChunk({ evidenceId: "ev-src-2", contentHash: "hash-2" });
    const n1 = makeNeighbour("ev-a", 0.7);
    const n2 = makeNeighbour("ev-b", 0.7);
    const cache = new Set([
      semanticGainCacheKey(chunk1.contentHash, n1.contentHash, MODEL),
      semanticGainCacheKey(chunk2.contentHash, n2.contentHash, MODEL),
    ]);
    const llm = new AutoGainLlm(MODEL);

    const drafts = await buildSemanticGainBatch({
      scopeId: "scope-1",
      items: [
        { chunk: chunk1, neighbours: [n1] },
        { chunk: chunk2, neighbours: [n2] },
      ],
      llm,
      existingCacheKeys: cache,
    });

    expect(drafts).toEqual([]);
    expect(llm.calls).toBe(0);
  });

  test("skips an item with no selectable neighbours instead of spending a call", async () => {
    const llm = new AutoGainLlm(MODEL);
    const drafts = await buildSemanticGainBatch({
      scopeId: "scope-1",
      items: [
        { chunk: makeChunk({ evidenceId: "ev-empty" }), neighbours: [] },
        {
          chunk: makeChunk({ evidenceId: "ev-src", contentHash: "hash-src" }),
          neighbours: [makeNeighbour("ev-a", 0.7)],
        },
      ],
      llm,
    });
    expect(llm.calls).toBe(1);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.srcEvidenceId).toBe("ev-src");
  });

  test("makes no call at all for an empty item list", async () => {
    const llm = new AutoGainLlm(MODEL);
    const drafts = await buildSemanticGainBatch({ scopeId: "scope-1", items: [], llm });
    expect(drafts).toEqual([]);
    expect(llm.calls).toBe(0);
  });

  test("fails open per group: a thrown call skips only its own chunks", async () => {
    const llm = new FlakyGainLlm(MODEL, [1]);
    const drafts = await buildSemanticGainBatch({
      scopeId: "scope-1",
      items: [
        {
          chunk: makeChunk({ evidenceId: "ev-src-1", contentHash: "hash-1" }),
          neighbours: [makeNeighbour("ev-a", 0.7)],
        },
        {
          chunk: makeChunk({ evidenceId: "ev-src-2", contentHash: "hash-2" }),
          neighbours: [makeNeighbour("ev-b", 0.7)],
        },
      ],
      llm,
      chunksPerCall: 1,
    });
    // Call 1 throws (first chunk dropped), call 2 answers with no assessments.
    expect(llm.calls).toBe(2);
    expect(drafts).toEqual([]);
  });

  test("fails open when the answer is unparseable", async () => {
    const llm = new ScriptedGainLlm(MODEL, ["not json at all"]);
    const drafts = await buildSemanticGainBatch({
      scopeId: "scope-1",
      items: [
        {
          chunk: makeChunk({ evidenceId: "ev-src", contentHash: "hash-src" }),
          neighbours: [makeNeighbour("ev-a", 0.7)],
        },
      ],
      llm,
    });
    expect(llm.calls).toHaveLength(1);
    expect(drafts).toEqual([]);
  });
});
