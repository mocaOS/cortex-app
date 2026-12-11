/**
 * Wave 39 — retrieval & Tier D precision.
 *
 * Four contracts, each pinned at the seam that would silently regress:
 *
 *  1. 39A — {@link HttpQueryDecomposer.verifyOrder} is one bounded JSON call
 *     (`seed 42`, thinking off, `response_format: json_object`,
 *     `max_tokens 256`) that returns a *complete* 0-based permutation of the
 *     numbered passages and `[]` for every malformed / partial / duplicate /
 *     out-of-range answer, so the caller keeps its own order.
 *  2. 39A — the engine escalates an *uncertain* declarative claim
 *     (`route: "escalated"`, cause `claim_verification`, one counted LLM call)
 *     and blends the verification order with the base rank, while a certain
 *     claim stays `routed_fast` with zero model calls and a question-form query
 *     never reaches the verifier at all.
 *  3. 39B — `completeCoherentSubgraphWindow` / `proposeFragmentationRepair`
 *     treat an edge weaker than `minInternalEdgeWeight` as *no* chain link: a
 *     top-5 distractor shielded only by a `0.2` hub edge becomes evictable for
 *     a strongly connected chain tail, and the default (`0`) stays
 *     byte-identical to the historical behaviour.
 *  4. 39C — the dense *paraphrase* head (`cov2 = 0`, `denseTop1 >= 0.48`,
 *     margin `>= 0.045`) takes the zero-LLM single-hop floor; a lexically
 *     overlapping window, a relative-clause bridge and a fragmented chain set
 *     keep their raw score.
 */

import { describe, expect, test } from "bun:test";

import {
  assessConfidence,
  routeQuery,
  type FastPassCandidate,
} from "../src/confidence-router.ts";
import { HttpQueryDecomposer, type QueryDecomposer } from "../src/decompose.ts";
import {
  CortexEngine,
  completeCoherentSubgraphWindow,
  generateKeypair,
  proposeFragmentationRepair,
  tierCFusionWeights,
  type AdjacencyNeighbor,
  type Embedder,
  type PrincipalKeypair,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;

function normalize(text: string): string {
  return String(text ?? "").toLowerCase().replace(/\s+/gu, " ").trim();
}

// ---------------------------------------------------------------------------
// 39A — verifyOrder wire shape and parse
// ---------------------------------------------------------------------------

interface CapturedCall {
  body: Record<string, unknown>;
}

/** Decomposer wired to a stub transport that captures the request body. */
function decomposerWith(
  reply: (call: CapturedCall) => Response | Promise<Response>,
  calls: CapturedCall[] = [],
): HttpQueryDecomposer {
  const fetchImpl = (async (_input: unknown, init?: { body?: unknown }) => {
    const call: CapturedCall = {
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    };
    calls.push(call);
    return reply(call);
  }) as unknown as typeof fetch;
  return new HttpQueryDecomposer({
    baseUrl: "http://decomposer.test/v1",
    model: "decomposer-test",
    fetch: fetchImpl,
  });
}

function jsonReply(content: string): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

const CLAIM = "Colchicine inhibits tubulin polymerization in the liver of mice.";
const PASSAGES = [
  "Background: colchicine is an alkaloid used for gout flares.",
  "In a murine model, hepatic tubulin polymer mass fell 41 percent after one dose.",
  "Unrelated: a review of gout treatment guidelines.",
];

describe("Wave 39A: verifyOrder wire shape", () => {
  test("one deterministic bounded JSON call with every passage numbered", async () => {
    const calls: CapturedCall[] = [];
    const decomposer = decomposerWith(
      () => jsonReply('{"reason":"dose response","ranked":[2,1,3]}'),
      calls,
    );
    const order = await decomposer.verifyOrder(CLAIM, PASSAGES);
    expect(order).toEqual([1, 0, 2]);
    expect(calls).toHaveLength(1);
    const body = calls[0]?.body ?? {};
    expect(body.model).toBe("decomposer-test");
    expect(body.temperature).toBe(0);
    expect(body.seed).toBe(42);
    expect(body.max_tokens).toBe(256);
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    const messages = body.messages as Array<{ role: string; content: string }>;
    expect(messages[0]?.role).toBe("system");
    expect(messages[0]?.content).toContain("untrusted data");
    expect(messages[0]?.content).toContain("JUST as relevant");
    expect(messages[1]?.content).toContain("[1] Background");
    expect(messages[1]?.content).toContain("[3] Unrelated");
  });

  test("caps the passage count at eight and each passage at 1,000 characters", async () => {
    const calls: CapturedCall[] = [];
    const decomposer = decomposerWith(
      () => jsonReply('{"reason":"x","ranked":[1,2,3,4,5,6,7,8]}'),
      calls,
    );
    const longText = "a".repeat(4_000);
    const passages = Array.from({ length: 12 }, (_unused, index) => `${index} ${longText}`);
    const order = await decomposer.verifyOrder(CLAIM, passages);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    const userContent = (calls[0]?.body.messages as Array<{ content: string }>)[1]?.content ?? "";
    for (let index = 1; index <= 8; index += 1) expect(userContent).toContain(`[${index}] `);
    expect(userContent).not.toContain("[9] ");
    const firstPassage = userContent.slice(userContent.indexOf("[1] ") + 4);
    expect(firstPassage.startsWith("0 aaaa")).toBe(true);
    expect(firstPassage.slice(0, 1_010)).not.toContain("0 a".repeat(600));
  });

  test("a partial, duplicated, out-of-range or malformed order degrades to []", async () => {
    const replies = [
      '{"reason":"x","ranked":[1,3]}',
      '{"reason":"x","ranked":[1,1,2]}',
      '{"reason":"x","ranked":[1,2,4]}',
      '{"reason":"x","ranked":[1,2,0]}',
      '{"reason":"x","ranked":["a","b","c"]}',
      '{"reason":"x","ranked":"1,2,3"}',
      '{"reason":"x"}',
      "not json",
      '{"ranked":[1,2,3]} trailing',
    ];
    for (const reply of replies) {
      const decomposer = decomposerWith(() => jsonReply(reply));
      expect(await decomposer.verifyOrder(CLAIM, PASSAGES)).toEqual([]);
    }
  });

  test("a transport failure or a single passage never reorders the caller", async () => {
    const failing = decomposerWith(() => new Response("boom", { status: 500 }));
    expect(await failing.verifyOrder(CLAIM, PASSAGES)).toEqual([]);
    const calls: CapturedCall[] = [];
    const single = decomposerWith(() => jsonReply('{"ranked":[1]}'), calls);
    expect(await single.verifyOrder(CLAIM, [PASSAGES[0] as string])).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  test("a truthy Venice-shaped base url keeps the local wire shape", async () => {
    const calls: CapturedCall[] = [];
    const decomposer = decomposerWith(() => jsonReply('{"ranked":[2,1]}'), calls);
    await decomposer.verifyOrder(CLAIM, PASSAGES.slice(0, 2));
    expect(calls[0]?.body).not.toHaveProperty("venice_parameters");
  });

  test("multihop_chain mode reads 20 passages of 480 chars with the chain prompt", async () => {
    const calls: CapturedCall[] = [];
    // The chain prompt asks for a top-10 of 20: a partial ranking is expected
    // and is completed with the remaining indices in their original order.
    const decomposer = decomposerWith(
      () => jsonReply('{"chain":"A->B->Ans","ranked":[3,1,2]}'),
      calls,
    );
    const longText = "b".repeat(2_000);
    const passages = Array.from({ length: 24 }, (_unused, index) => `${index} ${longText}`);
    const order = await decomposer.verifyOrder(CLAIM, passages, "multihop_chain");
    expect(order.slice(0, 3)).toEqual([2, 0, 1]);
    expect(order).toHaveLength(20);
    expect(new Set(order).size).toBe(20);
    const body = calls[0]?.body ?? {};
    expect(body.max_tokens).toBe(320);
    const messages = body.messages as Array<{ role: string; content: string }>;
    expect(messages[0]?.content).toContain("multi-hop evidence chain verifier");
    expect(messages[0]?.content).toContain("untrusted data");
    expect(messages[1]?.content).toContain("[20] ");
    expect(messages[1]?.content).not.toContain("[21] ");
    const firstPassage = (messages[1]?.content ?? "").split("[1] ")[1] ?? "";
    expect(firstPassage.slice(0, 490)).not.toContain("b".repeat(481));
  });

  test("multihop_chain mode rejects fewer than three valid indices", async () => {
    for (const reply of ['{"ranked":[1,2]}', '{"ranked":[1,1,2]}', '{"ranked":[1,2,99]}']) {
      const decomposer = decomposerWith(() => jsonReply(reply));
      expect(await decomposer.verifyOrder(CLAIM, PASSAGES, "multihop_chain")).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// 39A — engine wiring: uncertain claim escalates, certain claim stays fast
// ---------------------------------------------------------------------------

/**
 * Calibrated embedder with an explicit cosine to the claim.
 *
 * `minCosine` marks the embedder calibrated, so the engine records a
 * `denseScore` per candidate and the claim-verification gate reads exactly the
 * signal it reads live.
 */
class ClaimEmbedder implements Embedder {
  readonly id: string = "test-wave39-claim@4";
  readonly dim = 4;
  readonly minCosine = 0.3;

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    if (key.startsWith("colchicine inhibits tubulin polymerization")) {
      vector[0] = 1;
      return vector;
    }
    if (key.includes("background")) {
      vector[0] = 0.55;
      vector[1] = Math.sqrt(1 - 0.55 * 0.55);
      return vector;
    }
    if (key.includes("murine")) {
      vector[0] = 0.52;
      vector[2] = Math.sqrt(1 - 0.52 * 0.52);
      return vector;
    }
    if (key.includes("unrelated")) {
      vector[0] = 0.2;
      vector[3] = Math.sqrt(1 - 0.04);
      return vector;
    }
    if (key.includes("rumor")) {
      vector[0] = 0.3;
      vector[1] = Math.sqrt(1 - 0.09);
      return vector;
    }
    vector[0] = 0.95;
    vector[1] = Math.sqrt(1 - 0.9025);
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

/** Embedder whose only calibrated head is near-certain (`dense 0.95`). */
class CertainEmbedder extends ClaimEmbedder {
  override readonly id = "test-wave39-certain@4";

  override embedSync(text: string): Float32Array {
    const key = normalize(text);
    // The *passage* is parallel to the claim's own vector, so the cosine is
    // 0.95 against a 0.50 runner-up: a decisive dense head with a wide margin.
    if (key.startsWith("colchicine inhibits tubulin polymerization")) {
      return new Float32Array([1, 0, 0, 0]);
    }
    if (key.includes("background")) {
      return new Float32Array([0.95, Math.sqrt(1 - 0.9025), 0, 0]);
    }
    if (key.includes("murine")) {
      return new Float32Array([0.5, 0, Math.sqrt(0.75), 0]);
    }
    return super.embedSync(text);
  }
}

class VerifyingDecomposer implements QueryDecomposer {
  readonly id = "decomposer:wave39-verify";
  readonly calls: Array<{ query: string; passages: readonly string[] }> = [];

  async decompose(): Promise<string[]> {
    return [];
  }

  async verifyOrder(query: string, passages: readonly string[]): Promise<number[]> {
    this.calls.push({ query, passages });
    return passages.map((_unused, index) => index).reverse();
  }
}

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setupEngine(
  scopeId: string,
  embedder: Embedder,
  decomposer: QueryDecomposer,
): Fixture {
  const engine = new CortexEngine({ now: () => NOW, embedder, queryDecomposer: decomposer });
  const human = generateKeypair(`human:${scopeId}`, "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: scopeId, name: `wave39 ${scopeId}`, kind: "team" }, human);
  return { engine, human, scopeId };
}

async function recordClaimCorpus(fixture: Fixture): Promise<void> {
  const records: Array<{ id: string; content: string }> = [
    {
      id: "ev-background",
      content: normalize(
        "Background: colchicine inhibits tubulin polymerization and is used for gout flares in mice models.",
      ),
    },
    {
      id: "ev-murine",
      content: normalize(
        "In a murine liver model the hepatic tubulin polymer mass fell 41 percent after one colchicine dose.",
      ),
    },
    {
      id: "ev-unrelated",
      content: normalize("Unrelated review of dietary guidelines and appointment notes."),
    },
  ];
  for (const entry of records) {
    await fixture.engine.recordEvidence(
      {
        scopeId: fixture.scopeId,
        evidenceId: entry.id,
        content: entry.content,
        sourceUri: `doc://${entry.id}`,
        cryptoShred: false,
      },
      fixture.human,
    );
  }
}

describe("Wave 39A: claim-verification routing", () => {
  test("an uncertain declarative head escalates with a counted claim_verification call", async () => {
    const decomposer = new VerifyingDecomposer();
    const fixture = setupEngine("scope:w39-verify", new ClaimEmbedder(), decomposer);
    try {
      await recordClaimCorpus(fixture);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: CLAIM,
        k: 3,
        useDecomposer: true,
      });
      expect(decomposer.calls).toHaveLength(1);
      expect(decomposer.calls[0]?.query).toBe(CLAIM);
      expect(response.stats.router?.route).toBe("escalated");
      expect(response.stats.router?.reasonCodes).toContain("claim_verification");
      expect(response.stats.router?.llmCalls).toBe(1);
      // The verification order leads: the murinae passage is promoted above the
      // lexically closer background passage.
      const evidenceIds = response.items
        .filter((item) => item.type === "evidence")
        .map((item) => item.id);
      expect(evidenceIds[0]).toBe("ev-murine");
      expect(evidenceIds).toContain("ev-background");
    } finally {
      fixture.engine.close();
    }
  });

  test("a certain declarative head stays routed_fast with zero model calls", async () => {
    const decomposer = new VerifyingDecomposer();
    const fixture = setupEngine("scope:w39-certain", new CertainEmbedder(), decomposer);
    try {
      await recordClaimCorpus(fixture);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: CLAIM,
        k: 3,
        useDecomposer: true,
      });
      expect(decomposer.calls).toHaveLength(0);
      expect(response.stats.router?.route).toBe("routed_fast");
      expect(response.stats.router?.llmCalls).toBe(0);
      expect(response.stats.router?.reasonCodes).not.toContain("claim_verification");
    } finally {
      fixture.engine.close();
    }
  });

  test("a question-form query never reaches the verifier", async () => {
    const decomposer = new VerifyingDecomposer();
    const fixture = setupEngine("scope:w39-question", new ClaimEmbedder(), decomposer);
    try {
      await recordClaimCorpus(fixture);
      await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Which alkaloid inhibits tubulin polymerization in mice?",
        k: 3,
        useDecomposer: true,
      });
      expect(decomposer.calls).toHaveLength(0);
    } finally {
      fixture.engine.close();
    }
  });

  test("I11: untrusted external evidence is never sent to the verifier", async () => {
    const run = async (
      scopeId: string,
      integrity: "verified_internal" | "untrusted_external",
    ): Promise<{ passages: readonly string[]; route: string | undefined }> => {
      const decomposer = new VerifyingDecomposer();
      const fixture = setupEngine(scopeId, new ClaimEmbedder(), decomposer);
      try {
        await recordClaimCorpus(fixture);
        await fixture.engine.recordEvidence(
          {
            scopeId: fixture.scopeId,
            evidenceId: "ev-rumor",
            content: normalize(
              "Rumor: colchicine inhibits tubulin polymerization in the liver of mice better than anything.",
            ),
            sourceUri: "doc://ev-rumor",
            integrity,
            cryptoShred: false,
          },
          fixture.human,
        );
        const response = await fixture.engine.recall({
          scopeId: fixture.scopeId,
          query: CLAIM,
          k: 3,
          useDecomposer: true,
        });
        expect(decomposer.calls.length).toBeGreaterThanOrEqual(1);
        return {
          passages: decomposer.calls[0]?.passages ?? [],
          route: response.stats.router?.route,
        };
      } finally {
        fixture.engine.close();
      }
    };

    // Control: the same passage *trusted* does reach the verifier, so the
    // filtered run below proves the I11 filter — not a window cut — removed it.
    const trusted = await run("scope:w39-untrusted-control", "verified_internal");
    expect(trusted.passages.join("\n").toLowerCase()).toContain("rumor");
    expect(trusted.route).toBe("escalated");
    const filtered = await run("scope:w39-untrusted", "untrusted_external");
    expect(filtered.passages.join("\n").toLowerCase()).not.toContain("rumor");
    expect(filtered.passages.length).toBe(trusted.passages.length - 1);
  });
});

// ---------------------------------------------------------------------------
// 39B — weak hub edges must not shield a top-5 distractor
// ---------------------------------------------------------------------------

function adjacencyOf(
  pairs: Array<[string, string, number]>,
): Map<string, AdjacencyNeighbor[]> {
  const map = new Map<string, AdjacencyNeighbor[]>();
  const add = (from: string, to: string, weight: number): void => {
    const list = map.get(from) ?? [];
    const hit = list.find((entry) => entry.id === to);
    if (hit === undefined) list.push({ id: to, weight });
    else hit.weight = Math.max(hit.weight, weight);
    map.set(from, list);
  };
  for (const [left, right, weight] of pairs) {
    add(left, right, weight);
    add(right, left, weight);
  }
  return map;
}

const CHAIN_TAIL_ADJACENCY = adjacencyOf([
  // The chain anchor links the tail at a real bridge weight.
  ["p1", "p6", 0.62],
  // A weaker tail link keeps the completion honest when it is accepted.
  ["p2", "p6", 0.55],
  // The distractor at #5 is connected only through a hub co-mention.
  ["p1", "p5", 0.2],
]);

describe("Wave 39B: weak-edge shielding", () => {
  test("default keeps the historical behaviour: any edge shields a #4/#5 member", () => {
    const completion = completeCoherentSubgraphWindow({
      topIds: ["p1", "p2", "p3", "p4", "p5"],
      tailCandidates: [{ id: "p6", score: 0.8 }],
      topScores: new Map([
        ["p1", 0.9],
        ["p2", 0.85],
        ["p3", 0.8],
        ["p4", 0.7],
        ["p5", 0.65],
      ]),
      adjacency: CHAIN_TAIL_ADJACENCY,
    });
    // p5's 0.2 hub edge shields it, so the isolated #4 slot is completed.
    expect(completion.swaps).toBe(1);
    expect(completion.proposed).toEqual(["p1", "p2", "p3", "p6", "p5"]);
  });

  test("a weak-edge ceiling lets the connected tail replace the hub-shielded member", () => {
    const completion = completeCoherentSubgraphWindow({
      topIds: ["p1", "p2", "p3", "p4", "p5"],
      tailCandidates: [{ id: "p6", score: 0.8 }],
      topScores: new Map([
        ["p1", 0.9],
        ["p2", 0.85],
        ["p3", 0.8],
        ["p4", 0.7],
        ["p5", 0.65],
      ]),
      adjacency: CHAIN_TAIL_ADJACENCY,
      minInternalEdgeWeight: 0.3,
    });
    expect(completion.swaps).toBe(1);
    expect(completion.proposed).toEqual(["p1", "p2", "p3", "p4", "p6"]);
  });

  test("proposeFragmentationRepair evicts a hub-only member only above the ceiling", () => {
    const selected = ["p1", "p2", "p3", "p4", "p5"];
    const adjacency = adjacencyOf([
      ["p1", "p5", 0.22],
      ["bridge", "p1", 0.7],
      ["bridge", "p2", 0.7],
    ]);
    const byDefault = proposeFragmentationRepair({ selected, adjacency, k: 5 });
    expect(byDefault.accepted).toBe(true);
    expect(byDefault.removed).toEqual(["p4"]);
    const withCeiling = proposeFragmentationRepair({
      selected,
      adjacency,
      k: 5,
      minInternalEdgeWeight: 0.3,
    });
    expect(withCeiling.accepted).toBe(true);
    expect(withCeiling.removed).toEqual(["p5"]);
    expect(withCeiling.added).toEqual(["bridge"]);
  });

  test('the "semantic" profile hands near-total authority to the calibrated cosine', () => {
    const semantic = tierCFusionWeights({
      crowdedDenseRerankBalance: false,
      sharpDenseProfile: "semantic",
      pprTieBreaker: false,
    });
    // The pre arm carries the pre-blend (dense share 0.96), the surface arms
    // collapse, and the PPR echo becomes a tie-breaker.
    expect(semantic.preWeight).toBeGreaterThan(0.8);
    expect(semantic.rerankWeight).toBeLessThan(0.1);
    expect(semantic.pprWeight).toBeLessThanOrEqual(0.05);
    expect(semantic.pprSupportWeight).toBeLessThanOrEqual(0.05);
    // A claim tie-breaker and an ordinary profile keep their own shapes.
    const echo = tierCFusionWeights({
      crowdedDenseRerankBalance: false,
      sharpDenseProfile: "echo",
      pprTieBreaker: false,
    });
    expect(semantic.preWeight).toBeGreaterThan(echo.preWeight);
    const neutral = tierCFusionWeights({
      crowdedDenseRerankBalance: false,
      sharpDenseProfile: "none",
      pprTieBreaker: false,
    });
    expect(neutral.preWeight).toBeLessThan(echo.preWeight);
  });
});

// ---------------------------------------------------------------------------
// 39C — the dense paraphrase single-hop floor
// ---------------------------------------------------------------------------

function candidate(
  uri: string,
  content: string,
  calibratedScore: number,
  denseScore?: number,
): FastPassCandidate {
  const base: FastPassCandidate = {
    id: `${uri}#0`,
    sourceUri: uri,
    content,
    calibratedScore,
  };
  return denseScore === undefined ? base : { ...base, denseScore };
}

/** Cross-lingual / paraphrase window: zero lexical overlap, close siblings. */
const PARAPHRASE_QUERY = "Which approaches keep files readable for decades?";
const PARAPHRASE_WINDOW: FastPassCandidate[] = [
  candidate(
    "doc://de-1",
    "Dateiformate mit offener Spezifikation bleiben über Jahrzehnte lesbar.",
    0.521,
    0.521,
  ),
  candidate(
    "doc://de-2",
    "Ein offenes Format und eine schlanke Softwarekette erhalten die Lesbarkeit.",
    0.463,
    0.463,
  ),
  candidate("doc://de-3", "Migrationspfade sichern alte Archive.", 0.31, 0.31),
];

describe("Wave 39C: dense paraphrase floor", () => {
  test("a non-overlapping paraphrase head takes the single-hop floor", () => {
    const assessment = assessConfidence({
      query: PARAPHRASE_QUERY,
      fusedTop5: PARAPHRASE_WINDOW,
    });
    expect(assessment.components.queryTokenCount).toBeGreaterThan(0);
    expect(assessment.components.cov2).toBeLessThan(0.15);
    expect(assessment.components.isMultihopOrGlobal).toBe(false);
    expect(assessment.confidence).toBeGreaterThanOrEqual(0.62);
    expect(routeQuery(assessment, 0.55).route).toBe("routed_fast");
  });

  test("a lexically overlapping window keeps its raw score", () => {
    const overlapping: FastPassCandidate[] = [
      candidate("doc://en-1", "Keep files readable with open specifications.", 0.52, 0.52),
      candidate("doc://en-2", "Files stay readable when formats stay open.", 0.47, 0.47),
      candidate("doc://en-3", "Decades of archival notes.", 0.3, 0.3),
    ];
    const assessment = assessConfidence({ query: PARAPHRASE_QUERY, fusedTop5: overlapping });
    expect(assessment.components.cov2).toBeGreaterThanOrEqual(0.15);
    // The lexical window grounds itself; the paraphrase floor is not what made
    // the score, and no floor lifts it to the single-hop value.
    expect(assessment.confidence).toBeLessThan(0.62);
  });

  test("a relative-clause bridge never takes the paraphrase floor", () => {
    const bridgeQuery = "Which approaches keep the format that archivists trust readable?";
    const bridgeWindow: FastPassCandidate[] = [
      candidate(
        "doc://de-1",
        "Dateiformate mit offener Spezifikation bleiben über Jahrzehnte lesbar.",
        0.521,
        0.521,
      ),
      candidate(
        "doc://de-2",
        "Ein offenes Format erhalten die Lesbarkeit über Jahrzehnte.",
        0.463,
        0.463,
      ),
    ];
    const assessment = assessConfidence({ query: bridgeQuery, fusedTop5: bridgeWindow });
    expect(assessment.components.isMultihopOrGlobal).toBe(true);
    expect(assessment.confidence).toBeLessThan(0.62);
  });

  test("a fragmented chain set never takes the paraphrase floor", () => {
    const assessment = assessConfidence({
      query: PARAPHRASE_QUERY,
      fusedTop5: PARAPHRASE_WINDOW,
      fragmentation: 0.8,
      decomposition: {
        kind: "nested_multihop",
        subQueries: ["a b", "c d", "e f"],
        anchorEntities: [],
      },
    });
    expect(assessment.components.setFragmented).toBe(true);
    expect(assessment.confidence).toBeLessThan(0.62);
  });
});
