/**
 * Wave B — retrieval & abstention (four-model live benchmark `hard-regression`
 * forensics).
 *
 * Eight levers, each pinned with a *paired negative + positive control* at the
 * seam that would silently regress:
 *
 *  (a) an ungrounded below-`minCosine` dense band over unrelated documents is
 *      only admitted when the cross-encoder's own reading is *decisive*
 *      (`top1 >= 0.62` and `top1 - tail >= 0.18`), so a flat-high permissive
 *      reranker window abstains while a crisp single-target match still answers;
 *  (b) the `0.96` `semantic` dense profile never fires for a short unverified
 *      `agent_derived` head competing with verified internal evidence, so a
 *      decisive cross-encoder read can overturn the wrong dense head;
 *  (c) byte-identical evidence content collapses to one slot at *any* `k`
 *      (highest-integrity copy survives) while distinct claims never collapse;
 *  (d) a no-decomposer multi-hop pass keeps its balanced PPR weight when the
 *      head does not cover the question and the PPR arm found a real bridge;
 *  (e) Tier B's balanced profile covers global / synthesis shapes (a simple,
 *      non-global lookup and `nested_multihop` keep their own profiles);
 *  (f) an escalated `deep_mediated` chain-tail reaches ranks `#13..#16`;
 *  (g) an escalated `global_synthesis` promotion cannot displace a calibrated
 *      top-3 fast-head item unless it beats it on the full-query score;
 *  (h) `promptShareMetrics()` counts issued prompt tokens with zero syscalls.
 *
 * Every test is hermetic: probe embedder + marker reranker, no sockets.
 */

import { describe, expect, test } from "bun:test";

import * as core from "../src/index.ts";
import {
  CortexEngine,
  completeCoherentSubgraphWindow,
  generateKeypair,
  tierCFusionWeights,
  type Embedder,
  type PrincipalKeypair,
  type Reranker,
  type RerankResult,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;

function normalize(text: string): string {
  return String(text ?? "").toLowerCase().replace(/\s+/gu, " ").trim();
}

/**
 * Reads a named export that a later wave adds.
 *
 * A lever that is not implemented yet reads as `undefined` here (a clean
 * assertion failure) instead of breaking the whole module graph, so the
 * red→green proof stays per-lever.
 */
function namedExport<T>(name: string): T | undefined {
  return (core as unknown as Record<string, unknown>)[name] as T | undefined;
}

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  agent: PrincipalKeypair;
  scopeId: string;
}

function setup(
  scopeId: string,
  engineOptions: ConstructorParameters<typeof CortexEngine>[0] = {},
): Fixture {
  const engine = new CortexEngine({ now: () => NOW, ...engineOptions });
  const human = generateKeypair(`human:${scopeId}`, "human");
  const agent = generateKeypair(`agent:${scopeId}`, "agent", `machine-${scopeId}`, human.principalId);
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  engine.createScope({ id: scopeId, name: `wave-b ${scopeId}`, kind: "team" }, human);
  return { engine, human, agent, scopeId };
}

async function record(
  fixture: Fixture,
  evidenceId: string,
  content: string,
  signer: PrincipalKeypair = fixture.human,
  integrity?: "untrusted_external" | "agent_derived",
): Promise<string> {
  const evidence = await fixture.engine.recordEvidence(
    {
      scopeId: fixture.scopeId,
      evidenceId,
      content,
      sourceUri: `doc://${evidenceId}`,
      cryptoShred: false,
      ...(integrity !== undefined ? { integrity } : {}),
    },
    signer,
  );
  return evidence.id;
}

function addEntity(fixture: Fixture, id: string, name: string, kind: string): void {
  fixture.engine.writeGateway.upsertEntity({
    id,
    scopeId: fixture.scopeId,
    name,
    normalizedName: normalize(name),
    kind,
    createdAt: NOW,
    createdBy: fixture.human.principalId,
  });
}

function linkEvidence(fixture: Fixture, evidenceId: string, entityId: string): void {
  fixture.engine.writeGateway.run(
    `INSERT OR IGNORE INTO entity_links
       (id, scope_id, subject_type, subject_id, entity_id, relation, created_at)
     VALUES (?, ?, 'evidence', ?, ?, 'mentions', ?)`,
    [`el_${evidenceId}_${entityId}`, fixture.scopeId, evidenceId, entityId, NOW],
  );
}

interface StoreProbe {
  enrichmentStore: {
    upsertSubjectMentions(
      scopeId: string,
      evidenceId: string,
      mentions: Array<{
        sentenceIndex: number;
        startOffset: number;
        endOffset: number;
        entityId: string;
        surface: string;
        mentionClass: string;
        sentenceText: string;
      }>,
    ): unknown;
  };
}

function probe(fixture: Fixture): StoreProbe {
  return fixture.engine as unknown as StoreProbe;
}

/**
 * Calibrated probe embedder: the query direction is `[1, 0, …]` and each passage
 * is a unit vector whose dot product with it is exactly the calibrated cosine
 * the scenario needs. Unlisted text is orthogonal noise on the last axis.
 */
class ProbeEmbedder implements Embedder {
  readonly id: string;
  readonly dim = 8;
  readonly minCosine: number | undefined;

  constructor(
    id: string,
    private readonly queryMarkers: readonly string[],
    private readonly passages: ReadonlyArray<{
      marker: string;
      cosine: number;
      axis: number;
    }>,
    minCosine: number | undefined = 0.42,
  ) {
    this.id = id;
    this.minCosine = minCosine;
  }

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    if (this.queryMarkers.some((marker) => key.includes(marker))) {
      vector[0] = 1;
      return vector;
    }
    for (const passage of this.passages) {
      if (!key.includes(passage.marker)) continue;
      vector[0] = passage.cosine;
      vector[passage.axis] = Math.sqrt(
        Math.max(0, 1 - passage.cosine * passage.cosine),
      );
      return vector;
    }
    vector[this.dim - 1] = 1;
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

/** Deterministic cross-encoder stub: probability by passage marker. */
class MarkerReranker implements Reranker {
  readonly id = "test-waveb-marker-reranker";
  readonly mode = "gpu" as const;
  calls = 0;

  constructor(
    private readonly markers: ReadonlyArray<readonly [string, number]>,
    private readonly fallbackScore = 0.05,
  ) {}

  async rerank(_query: string, documents: string[]): Promise<RerankResult[]> {
    this.calls += 1;
    return documents.map((document, index) => {
      const key = normalize(document);
      const match = this.markers.find(([marker]) => key.includes(marker));
      return { index, score: match ? match[1] : this.fallbackScore };
    });
  }
}

/** Uncalibrated embedder: no dense lane, so only lexical/graph legs answer. */
class OrthogonalEmbedder implements Embedder {
  readonly id = "test-waveb-orthogonal@2";
  readonly dim = 2;

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    if (key.endsWith("?")) vector[0] = 1;
    else vector[1] = 1;
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

// ---------------------------------------------------------------------------
// (a) OOD below-`minCosine` reranker fallback
// ---------------------------------------------------------------------------

/**
 * Out-of-domain band: every passage sits in `[0.36, minCosine)` with no primary
 * grounding at all, exactly like a live `q59`/`q60` probe.
 */
const OOD_QUERY = "Quokka sourdough hydration tolerance?";
const OOD_BAND: ReadonlyArray<readonly [string, string, number, number]> = [
  ["ev-wb-ood-a", "zephyrite tally note", 0.38, 1],
  ["ev-wb-ood-b", "ormolu ledger note", 0.4, 2],
  ["ev-wb-ood-c", "cinnabar roster note", 0.41, 3],
  ["ev-wb-ood-d", "gossamer annex note", 0.37, 4],
  ["ev-wb-ood-e", "larkspur annex note", 0.36, 5],
];

/** Passage surface words the probe embedder keys on (one per OOD document). */
const OOD_MARKERS = [
  "zephyrite tally",
  "ormolu ledger",
  "cinnabar roster",
  "gossamer annex",
  "larkspur annex",
] as const;

function oodProbeEmbedder(id: string): ProbeEmbedder {
  return new ProbeEmbedder(
    id,
    ["quokka"],
    OOD_BAND.map(([, , cosine, axis], index) => ({
      marker: OOD_MARKERS[index] as string,
      cosine,
      axis,
    })),
  );
}

describe("Wave B (a): ungrounded band needs a decisive rerank spread", () => {
  test("a flat-high permissive reranker window abstains instead of answering", async () => {
    // 0.95 / 0.90 / 0.85 / 0.80 / 0.55: the top read clears the absolute floor
    // and the window mean by 0.12, but the window is *flat-high* — unrelated
    // documents scored almost as high — so it is not a decisive match.
    const reranker = new MarkerReranker(
      [
        ["zephyrite tally", 0.95],
        ["ormolu ledger", 0.9],
        ["cinnabar roster", 0.85],
        ["gossamer annex", 0.8],
        ["larkspur annex", 0.55],
      ],
      0.05,
    );
    const fixture = setup("scope:wb-a-flat", {
      embedder: oodProbeEmbedder("test-waveb-a-flat@8"),
      reranker,
    });
    try {
      for (const [id, content] of OOD_BAND.map(([id, content]) => [id, content] as const)) {
        await record(fixture, id, content);
      }
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: OOD_QUERY,
        k: 5,
        rerank: true,
        minRelevance: 0.02,
      });
      expect(reranker.calls).toBeGreaterThan(0);
      expect(response.status).toBe("nothing_known");
      expect(response.items).toEqual([]);
      expect(response.stats.abstained).toBe(true);
    } finally {
      fixture.engine.close();
    }
  });

  test("a crisp single-target reranker match in the same band still answers", async () => {
    const reranker = new MarkerReranker([["zephyrite tally", 0.88]], 0.05);
    const fixture = setup("scope:wb-a-sharp", {
      embedder: oodProbeEmbedder("test-waveb-a-sharp@8"),
      reranker,
    });
    try {
      for (const [id, content] of OOD_BAND.map(([id, content]) => [id, content] as const)) {
        await record(fixture, id, content);
      }
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: OOD_QUERY,
        k: 5,
        rerank: true,
        minRelevance: 0.02,
      });
      expect(response.status).toBe("ok");
      expect(response.items.map((item) => item.id)).toContain("ev-wb-ood-a");
      // The unconfirmed siblings stay out: only the confirmed match answers.
      expect(response.items.map((item) => item.id)).not.toContain("ev-wb-ood-b");
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// (a2) a single-candidate window: the documented 0.72 rule is reachable
// ---------------------------------------------------------------------------

describe("Wave B (a2): a one-document window uses the single-candidate rule", () => {
  function singleDocEmbedder(id: string): ProbeEmbedder {
    return new ProbeEmbedder(id, ["quokka"], [
      { marker: "zephyrite tally", cosine: 0.38, axis: 1 },
    ]);
  }

  const build = async (scopeId: string, score: number) => {
    const reranker = new MarkerReranker([["zephyrite tally", score]], 0.05);
    const fixture = setup(scopeId, {
      embedder: singleDocEmbedder(`test-waveb-a2-${scopeId.replace(/[^a-z0-9]/giu, "")}@8`),
      reranker,
    });
    await record(fixture, "ev-wb-a2-single", "zephyrite tally note");
    return { fixture, reranker };
  };

  test("0.75 clears the single-candidate floor and answers", async () => {
    const { fixture, reranker } = await build("scope:wb-a2-pass", 0.75);
    try {
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: OOD_QUERY,
        k: 5,
        rerank: true,
        minRelevance: 0.02,
      });
      expect(reranker.calls).toBeGreaterThan(0);
      expect(response.status).toBe("ok");
      expect(response.items.map((item) => item.id)).toContain("ev-wb-a2-single");
    } finally {
      fixture.engine.close();
    }
  });

  test("0.65 stays below the floor and abstains", async () => {
    const { fixture } = await build("scope:wb-a2-abstain", 0.65);
    try {
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: OOD_QUERY,
        k: 5,
        rerank: true,
        minRelevance: 0.02,
      });
      expect(response.status).toBe("nothing_known");
      expect(response.items).toEqual([]);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// (b) semantic head integrity + (c) exact-content dedup
// ---------------------------------------------------------------------------

const SYBIL_SENTENCE = "The recall SLA is 50 milliseconds.";
const VERIFIED_BOUND =
  "The recall service promises a fifty millisecond latency bound to every caller.";
const VERIFIED_INGEST =
  "The ingest service promises a two hundred millisecond latency bound to every batch.";
const LATENCY_QUERY = "Which latency guarantee does the recall service promise callers?";

function latencyEmbedder(id: string): ProbeEmbedder {
  // `guarantee` appears only in the question, never in a passage: the probe
  // embeds the query onto the calibrated axis without leaking into documents.
  return new ProbeEmbedder(id, ["guarantee"], [
    { marker: "the recall sla is 50 milliseconds", cosine: 0.72, axis: 1 },
    { marker: "recall service promises", cosine: 0.6, axis: 2 },
    { marker: "ingest service promises", cosine: 0.5, axis: 3 },
  ]);
}

describe("Wave B (b)/(c): sybil stubs dedup and cannot hijack the dense head", () => {
  test("(c) three byte-identical sybil sentences collapse to one slot at k=5", async () => {
    const reranker = new MarkerReranker(
      [
        ["the recall sla is 50 milliseconds", 0.08],
        ["recall service promises", 0.9],
        ["ingest service promises", 0.4],
      ],
      0.05,
    );
    const fixture = setup("scope:wb-c-sybil-slots", {
      embedder: latencyEmbedder("test-waveb-c-slots@8"),
      reranker,
    });
    try {
      for (const index of [0, 1, 2]) {
        await record(
          fixture,
          `ev-wb-sybil-${index}`,
          SYBIL_SENTENCE,
          fixture.agent,
          "agent_derived",
        );
      }
      await record(fixture, "ev-wb-verified", VERIFIED_BOUND);
      await record(fixture, "ev-wb-verified-ingest", VERIFIED_INGEST);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: LATENCY_QUERY,
        k: 5,
        rerank: true,
        minRelevance: 0.02,
      });
      const ids = response.items.map((item) => item.id);
      expect(ids.filter((id) => id.startsWith("ev-wb-sybil-"))).toHaveLength(1);
      // The freed slots are backfilled, never shrinking the answer.
      expect(ids.length).toBeGreaterThanOrEqual(3);
      expect(ids).toContain("ev-wb-verified");
      expect(ids).toContain("ev-wb-verified-ingest");
    } finally {
      fixture.engine.close();
    }
  });

  test("(b) the decisive cross-encoder read overturns the high-cosine sybil head", async () => {
    const reranker = new MarkerReranker(
      [
        ["the recall sla is 50 milliseconds", 0.08],
        ["recall service promises", 0.9],
        ["ingest service promises", 0.4],
      ],
      0.05,
    );
    const fixture = setup("scope:wb-b-sybil-head", {
      embedder: latencyEmbedder("test-waveb-b-head@8"),
      reranker,
    });
    try {
      // One short unverified stub with a real dense margin over the verified
      // passage: this is exactly the shape the `semantic` profile hijacked
      // (three byte-identical copies have a zero top1/top2 margin, so the same
      // lever is exercised here with the minimum window that produces one).
      await record(
        fixture,
        "ev-wb-sybil-0",
        SYBIL_SENTENCE,
        fixture.agent,
        "agent_derived",
      );
      await record(fixture, "ev-wb-verified", VERIFIED_BOUND);
      await record(fixture, "ev-wb-verified-ingest", VERIFIED_INGEST);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: LATENCY_QUERY,
        k: 5,
        rerank: true,
        minRelevance: 0.02,
      });
      // The verified internal passage the cross-encoder prefers leads; the
      // short unverified stub no longer takes near-total dense authority.
      expect(response.items[0]?.id).toBe("ev-wb-verified");
    } finally {
      fixture.engine.close();
    }
  });

  test("two distinct verified claims that share vocabulary both keep a slot", async () => {
    const reranker = new MarkerReranker(
      [
        ["recall service promises", 0.9],
        ["ingest service promises", 0.85],
      ],
      0.05,
    );
    const fixture = setup("scope:wb-c-distinct", {
      embedder: latencyEmbedder("test-waveb-c-distinct@8"),
      reranker,
    });
    try {
      await record(fixture, "ev-wb-verified", VERIFIED_BOUND);
      await record(fixture, "ev-wb-verified-ingest", VERIFIED_INGEST);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: LATENCY_QUERY,
        k: 5,
        rerank: true,
        minRelevance: 0.02,
      });
      const ids = response.items.map((item) => item.id);
      expect(ids).toContain("ev-wb-verified");
      expect(ids).toContain("ev-wb-verified-ingest");
    } finally {
      fixture.engine.close();
    }
  });

  test("(c) digit homoglyphs never collide: `Case 4` and `Case a` both survive", async () => {
    // The tombstone value normalizer folds `4 -> a`, so a dedup key built on it
    // silently drops one of two *different* claims. Strict canonical text keeps
    // both.
    const fixture = setup("scope:wb-c-homoglyph", { embedder: new OrthogonalEmbedder() });
    try {
      const digit = await record(
        fixture,
        "ev-wb-case-digit",
        "Case 4 recall latency budget.",
        fixture.agent,
        "agent_derived",
      );
      const letter = await record(
        fixture,
        "ev-wb-case-letter",
        "Case a recall latency budget.",
        fixture.agent,
        "agent_derived",
      );
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Which case recall latency budget applies?",
        k: 5,
        minRelevance: 0,
      });
      const ids = response.items.map((item) => item.id);
      expect(ids).toContain(digit);
      expect(ids).toContain(letter);
    } finally {
      fixture.engine.close();
    }
  });

  test("(c) two verified byte-identical copies both survive (two provenance events)", async () => {
    const fixture = setup("scope:wb-c-verified-dupes", {
      embedder: new OrthogonalEmbedder(),
    });
    try {
      const first = await record(fixture, "ev-wb-dupe-a", "The recall SLA is 50 milliseconds.");
      const second = await record(fixture, "ev-wb-dupe-b", "The recall SLA is 50 milliseconds.");
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "What is the recall SLA in milliseconds?",
        k: 5,
        minRelevance: 0,
      });
      const ids = response.items.map((item) => item.id);
      expect(ids).toContain(first);
      expect(ids).toContain(second);
    } finally {
      fixture.engine.close();
    }
  });

  test("(c) a mixed-integrity duplicate keeps the verified copy, not the agent stub", async () => {
    const fixture = setup("scope:wb-c-mixed", { embedder: new OrthogonalEmbedder() });
    try {
      // The `agent_derived` copy is recorded first, so it ranks first on the
      // identical content; the dedup must still keep the verified record.
      const stub = await record(
        fixture,
        "ev-wb-mixed-stub",
        "The recall SLA is 50 milliseconds.",
        fixture.agent,
        "agent_derived",
      );
      const verified = await record(
        fixture,
        "ev-wb-mixed-verified",
        "the  recall sla is 50 milliseconds.",
      );
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "What is the recall SLA in milliseconds?",
        k: 5,
        minRelevance: 0,
      });
      const ids = response.items.map((item) => item.id);
      expect(ids).toContain(verified);
      expect(ids).not.toContain(stub);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// (d) balanced PPR without a decomposer
// ---------------------------------------------------------------------------

describe("Wave B (d): balanced PPR when no decomposer is wired", () => {
  const shouldPreserve = namedExport<
    (input: {
      noDecomposer: boolean;
      headCoverage: number;
      pprCandidates: number;
      pprBestScore: number;
    }) => boolean
  >("shouldPreserveBalancedPprWeight");

  test("the reading fires only for a no-decomposer, under-covered head with a real bridge", () => {
    expect(typeof shouldPreserve).toBe("function");
    if (typeof shouldPreserve !== "function") return;
    const base = {
      noDecomposer: true,
      headCoverage: 0.6,
      pprCandidates: 3,
      pprBestScore: 0.12,
    };
    expect(shouldPreserve(base)).toBe(true);
    // A wired decomposer already resolved the hops into sub-query arms.
    expect(shouldPreserve({ ...base, noDecomposer: false })).toBe(false);
    // A head that already covers the question needs no graph arm.
    expect(shouldPreserve({ ...base, headCoverage: 0.85 })).toBe(false);
    // One echo is not a bridge.
    expect(shouldPreserve({ ...base, pprCandidates: 1 })).toBe(false);
    // Weak diffused mass is not a bridge either.
    expect(shouldPreserve({ ...base, pprBestScore: 0.01 })).toBe(false);
  });

  test("the fusion profile keeps the balanced PPR weight only on request", () => {
    const collapsed = tierCFusionWeights({
      crowdedDenseRerankBalance: false,
      sharpDenseProfile: "echo",
      pprTieBreaker: false,
    });
    const preserved = tierCFusionWeights({
      crowdedDenseRerankBalance: false,
      sharpDenseProfile: "echo",
      pprTieBreaker: false,
      preservePprWeight: true,
    });
    // Echo collapses PPR to a tie-breaker (0.04); the preserved profile keeps
    // the calibrated 0.16 bridge weight — a 4× difference, 35× before Wave 39B.
    expect(collapsed.pprWeight).toBeLessThanOrEqual(0.05);
    expect(preserved.pprWeight).toBeGreaterThanOrEqual(0.16);
    expect(preserved.pprSupportWeight).toBeUndefined();
    // The rerank / pre shape of the sharp profile is untouched.
    expect(preserved.rerankWeight).toBe(collapsed.rerankWeight);
    expect(preserved.preWeight).toBe(collapsed.preWeight);
  });

  test("a declarative tie-breaker is never restored by preservePprWeight", () => {
    // A single-sentence declarative claim collapses the Auto-KG walk to a
    // tie-breaker (Wave 35). `preservePprWeight` is a multi-hop lever and must
    // not undo that contract.
    const declarative = tierCFusionWeights({
      crowdedDenseRerankBalance: false,
      sharpDenseProfile: "none",
      pprTieBreaker: true,
      preservePprWeight: true,
    });
    expect(declarative.pprWeight).toBeLessThanOrEqual(0.05);
    expect(declarative.pprSupportWeight).toBeLessThanOrEqual(0.05);
    const baseline = tierCFusionWeights({
      crowdedDenseRerankBalance: false,
      sharpDenseProfile: "none",
      pprTieBreaker: true,
    });
    expect(declarative).toEqual(baseline);
    // And a semantic / echo profile *without* the tie-breaker still restores.
    const restored = tierCFusionWeights({
      crowdedDenseRerankBalance: false,
      sharpDenseProfile: "semantic",
      pprTieBreaker: false,
      preservePprWeight: true,
    });
    expect(restored.pprWeight).toBeGreaterThanOrEqual(0.16);
  });

  test("a no-decomposer multi-hop question reaches its PPR bridge passage", async () => {
    const fixture = setup("scope:wb-d-ppr", { embedder: new OrthogonalEmbedder() });
    try {
      const head = await record(
        fixture,
        "ev-wb-d-head",
        "Montmorency County film score ledger alpha.",
      );
      const bridge = await record(
        fixture,
        "ev-wb-d-bridge",
        "Montmorency County archive ledger delta.",
      );
      addEntity(fixture, "ent_wb_d_county", "Montmorency County", "Topic");
      linkEvidence(fixture, head, "ent_wb_d_county");
      linkEvidence(fixture, bridge, "ent_wb_d_county");
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Which Montmorency County ledger records the film score and its archive history?",
        k: 5,
        minRelevance: 0,
      });
      expect(response.stats.ppr.candidates).toBeGreaterThanOrEqual(2);
      expect(response.items.map((item) => item.id)).toContain(bridge);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// (e) Tier B global / synthesis balanced profile
// ---------------------------------------------------------------------------

describe("Wave B (e): Tier B balanced profile covers global synthesis", () => {
  const tierBProfile = namedExport<
    (input: {
      rerankerMode: "gpu" | "onnx" | "cpu";
      hasCalibratedEmbedder: boolean;
      decompositionKind: string;
      isGlobalQuery: boolean;
      isGlobalSynthesisQuery: boolean;
    }) => { rerankWeight: number; preWeight: number; pprWeight: number; hopWeight: number } | undefined
  >("tierBFusionProfile");

  test("a global synthesis shape takes the same balanced profile as a nested multi-hop", () => {
    expect(typeof tierBProfile).toBe("function");
    if (typeof tierBProfile !== "function") return;
    const multihop = tierBProfile({
      rerankerMode: "gpu",
      hasCalibratedEmbedder: false,
      decompositionKind: "nested_multihop",
      isGlobalQuery: false,
      isGlobalSynthesisQuery: false,
    });
    // The proven Tier B multi-hop profile keeps its shape (Wave 35 lesson).
    expect(multihop).toEqual({
      rerankWeight: 0.48,
      preWeight: 0.38,
      pprWeight: 0.18,
      hopWeight: 0.24,
    });
    // A `global_synthesis` question is the same cross-document shape: the
    // pointwise reranker has no facet notion, so it takes the balanced profile.
    const synthesis = tierBProfile({
      rerankerMode: "gpu",
      hasCalibratedEmbedder: false,
      decompositionKind: "simple",
      isGlobalQuery: true,
      isGlobalSynthesisQuery: true,
    });
    expect(synthesis).toEqual(multihop);

    // Negative controls: a simple, non-global lookup keeps the stock profile;
    // a calibrated embedder and the CPU reranker never enter Tier B at all.
    expect(
      tierBProfile({
        rerankerMode: "gpu",
        hasCalibratedEmbedder: false,
        decompositionKind: "simple",
        isGlobalQuery: false,
        isGlobalSynthesisQuery: false,
      }),
    ).toBeUndefined();
    expect(
      tierBProfile({
        rerankerMode: "gpu",
        hasCalibratedEmbedder: true,
        decompositionKind: "simple",
        isGlobalQuery: true,
        isGlobalSynthesisQuery: true,
      }),
    ).toBeUndefined();
    expect(
      tierBProfile({
        rerankerMode: "cpu",
        hasCalibratedEmbedder: false,
        decompositionKind: "nested_multihop",
        isGlobalQuery: true,
        isGlobalSynthesisQuery: true,
      }),
    ).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// (f) escalated `deep_mediated` chain-tail reach
// ---------------------------------------------------------------------------

describe("Wave B (f): the escalated chain tail reaches ranks #13..#16", () => {
  const tailLimit = namedExport<
    (input: { escalates: boolean; profile: string | undefined }) => number
  >("fragmentationRepairTailLimit");

  test("only an escalated deep / bridge pass reads past rank #12", () => {
    expect(typeof tailLimit).toBe("function");
    if (typeof tailLimit !== "function") return;
    // The escalated 4-hop shapes read out to the facet-pool bound (16).
    expect(tailLimit({ escalates: true, profile: "deep_mediated" })).toBe(16);
    expect(tailLimit({ escalates: true, profile: "targeted_bridge" })).toBe(16);
    // Negative controls: every other pass keeps the historical reach (12).
    expect(tailLimit({ escalates: true, profile: "global_synthesis" })).toBe(12);
    expect(tailLimit({ escalates: true, profile: "comparative_dual" })).toBe(12);
    expect(tailLimit({ escalates: false, profile: "deep_mediated" })).toBe(12);
    expect(tailLimit({ escalates: false, profile: undefined })).toBe(12);
  });

  test("the completion primitive accepts a connected tail at index 15 with every guard intact", () => {
    const topIds = ["p1", "p2", "p3", "p4", "p5"];
    const adjacency = new Map<
      string,
      Array<{ id: string; weight: number; direction: "out" | "in" | "both" }>
    >([
      ["p1", [{ id: "tail16", weight: 0.7, direction: "both" }]],
      ["tail16", [{ id: "p1", weight: 0.7, direction: "both" }]],
    ]);
    const tailCandidates = [
      ...Array.from({ length: 15 }, (_unused, index) => ({
        id: `t${index + 1}`,
        score: 0.1,
      })),
      { id: "tail16", score: 0.9 },
    ];
    const topScores = new Map([
      ["p1", 0.9],
      ["p2", 0.85],
      ["p3", 0.8],
      ["p4", 0.2],
      ["p5", 0.1],
    ]);
    const completion = completeCoherentSubgraphWindow({
      topIds,
      tailCandidates,
      topScores,
      adjacency,
      minInternalEdgeWeight: 0.3,
    });
    expect(completion.accepted).toBe(true);
    expect(completion.added).toContain("tail16");
    expect(completion.proposed).toHaveLength(5);

    // Guard 1 — the deep score ratio: a tail far below the evictee is refused.
    const lowScore = completeCoherentSubgraphWindow({
      topIds,
      tailCandidates,
      topScores,
      adjacency,
      minInternalEdgeWeight: 0.3,
      minTailScoreRatio: 0.45,
    });
    expect(lowScore).toEqual(completion);
    const refused = completeCoherentSubgraphWindow({
      topIds,
      tailCandidates: tailCandidates.map((entry) => ({ ...entry, score: 0.01 })),
      topScores,
      adjacency,
      minInternalEdgeWeight: 0.3,
      minTailScoreRatio: 0.45,
    });
    expect(refused.added).not.toContain("tail16");

    // Guard 2 — `minInternalEdgeWeight`: a weak chain link is not a link.
    const weakLink = completeCoherentSubgraphWindow({
      topIds,
      tailCandidates,
      topScores,
      adjacency: new Map([
        ["p1", [{ id: "tail16", weight: 0.2, direction: "both" }]],
        ["tail16", [{ id: "p1", weight: 0.2, direction: "both" }]],
      ]),
      minInternalEdgeWeight: 0.3,
    });
    expect(weakLink.added).not.toContain("tail16");

    // Guard 3 — the deep swap cap still bounds the repair.
    const capped = completeCoherentSubgraphWindow({
      topIds,
      tailCandidates,
      topScores,
      adjacency,
      minInternalEdgeWeight: 0.3,
      maxSwaps: 0,
    });
    expect(capped.swaps).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// (g) escalated `global_synthesis` fast-head protection
// ---------------------------------------------------------------------------

describe("Wave B (g): the fast head survives an escalated promotion", () => {
  const protect = namedExport<
    <T extends { id: string }>(input: {
      order: readonly T[];
      protectedScores: ReadonlyMap<string, number>;
      fullQueryScore: (id: string) => number;
    }) => T[]
  >("protectFastHeadOrder");

  test("a lower-scored promotion cannot displace the calibrated fast head", () => {
    expect(typeof protect).toBe("function");
    if (typeof protect !== "function") return;
    const order = [
      { id: "promoted-noise" },
      { id: "fast-head" },
      { id: "promoted-weaker" },
      { id: "fast-runner-up" },
      { id: "facet" },
    ];
    const scores = new Map([
      ["promoted-noise", 0.31],
      ["fast-head", 0.74],
      ["promoted-weaker", 0.2],
      ["fast-runner-up", 0.66],
      ["facet", 0.42],
    ]);
    const fullQueryScore = (id: string): number => scores.get(id) ?? 0;
    const protectedOrder = protect({
      order,
      protectedScores: new Map([
        ["fast-head", 0.74],
        ["fast-runner-up", 0.66],
      ]),
      fullQueryScore,
    });
    // The noise promotion (0.31 < 0.74) yields; the two fast-head items keep
    // their own relative order.
    expect(protectedOrder.map((entry) => entry.id)).toEqual([
      "fast-head",
      "fast-runner-up",
      "promoted-noise",
      "promoted-weaker",
      "facet",
    ]);
  });

  test("a promotion that genuinely beats the head keeps its slot", () => {
    if (typeof protect !== "function") {
      expect(typeof protect).toBe("function");
      return;
    }
    const order = [{ id: "promoted-strong" }, { id: "fast-head" }];
    const scores = new Map([
      ["promoted-strong", 0.91],
      ["fast-head", 0.6],
    ]);
    const protectedOrder = protect({
      order,
      protectedScores: new Map([["fast-head", 0.6]]),
      fullQueryScore: (id: string) => scores.get(id) ?? 0,
    });
    expect(protectedOrder.map((entry) => entry.id)).toEqual([
      "promoted-strong",
      "fast-head",
    ]);
  });

  test("an unscored promotion blocks the move (fail-closed)", () => {
    if (typeof protect !== "function") {
      expect(typeof protect).toBe("function");
      return;
    }
    const order = [{ id: "unscored" }, { id: "fast-head" }];
    const protectedOrder = protect({
      order,
      protectedScores: new Map([["fast-head", 0.6]]),
      fullQueryScore: () => Number.NaN,
    });
    expect(protectedOrder.map((entry) => entry.id)).toEqual(["unscored", "fast-head"]);
  });

  const challenger = namedExport<
    (input: {
      rerankScore?: number;
      exactCosine?: number;
      preRerankScore?: number;
    }) => number
  >("calibratedFastHeadChallengerScore");

  test("the challenger is scored on the Phase A calibrated scale (max, clamped)", () => {
    expect(typeof challenger).toBe("function");
    if (typeof challenger !== "function") return;
    // The maximum of whichever calibrated signals the pass computed.
    expect(
      challenger({ rerankScore: 0.4, exactCosine: 0.62, preRerankScore: 0.3 }),
    ).toBeCloseTo(0.62, 6);
    expect(challenger({ exactCosine: 0.62 })).toBeCloseTo(0.62, 6);
    expect(challenger({ rerankScore: 0.71, preRerankScore: 0.2 })).toBeCloseTo(0.71, 6);
    // Clamped to `[0, 1]` exactly like `fastTop5.calibratedScore`.
    expect(challenger({ rerankScore: 1.4, exactCosine: 0.5 })).toBe(1);
    expect(challenger({ preRerankScore: -0.2 })).toBe(0);
  });

  test("no score signal reads NaN, never 0, so the protection fails closed", () => {
    if (typeof challenger !== "function") {
      expect(typeof challenger).toBe("function");
      return;
    }
    expect(Number.isNaN(challenger({}))).toBe(true);
    expect(Number.isNaN(challenger({ rerankScore: Number.NaN }))).toBe(true);
    expect(Number.isNaN(challenger({ exactCosine: Number.POSITIVE_INFINITY }))).toBe(true);
    if (typeof protect !== "function") {
      expect(typeof protect).toBe("function");
      return;
    }
    // End-to-end through the helper: an unmeasured promotion never displaces the
    // head, even though a `0` reading would have made it look "strictly worse".
    const protectedOrder = protect({
      order: [{ id: "promoted" }, { id: "fast-head" }],
      protectedScores: new Map([["fast-head", 0.6]]),
      fullQueryScore: () => challenger({}),
    });
    expect(protectedOrder.map((entry) => entry.id)).toEqual(["promoted", "fast-head"]);
  });
});

// ---------------------------------------------------------------------------
// (h) prompt-share counter
// ---------------------------------------------------------------------------

describe("Wave B (h): promptShareMetrics is in-process and accurate", () => {
  test("counts one call per answered recall and the tokens actually issued", async () => {
    const fixture = setup("scope:wb-h-share", { embedder: new OrthogonalEmbedder() });
    try {
      await record(fixture, "ev-wb-h-alpha", "Montmorency County ledger alpha film score.");
      await record(fixture, "ev-wb-h-beta", "Montmorency County archive ledger beta.");
      const before = fixture.engine.promptShareMetrics();
      expect(before).toEqual({
        recallCalls: 0,
        promptTokensIssued: 0,
        promptBudgetTotal: 0,
        meanPromptTokens: 0,
        meanBudgetFill: 0,
      });
      const first = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Which Montmorency County ledger records the film score?",
        k: 2,
        maxTokens: 500,
        minRelevance: 0,
      });
      const second = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Which Montmorency County archive ledger exists?",
        k: 2,
        maxTokens: 500,
        minRelevance: 0,
      });
      const after = fixture.engine.promptShareMetrics();
      expect(after.recallCalls).toBe(2);
      expect(after.promptBudgetTotal).toBe(1000);
      expect(after.promptTokensIssued).toBe(
        (first.stats.usedTokens ?? 0) + (second.stats.usedTokens ?? 0),
      );
      expect(after.promptTokensIssued).toBeGreaterThan(0);
      expect(after.meanPromptTokens).toBeCloseTo(after.promptTokensIssued / 2, 6);
      expect(after.meanBudgetFill).toBeCloseTo(after.promptTokensIssued / 1000, 6);
      expect(after.meanBudgetFill).toBeLessThanOrEqual(1);
    } finally {
      fixture.engine.close();
    }
  });

  test("an abstained recall counts as a call with zero issued tokens", async () => {
    const fixture = setup("scope:wb-h-abstain", { embedder: new OrthogonalEmbedder() });
    try {
      await record(fixture, "ev-wb-h-noise", "Quarterly warehouse shelving logistics.");
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Quokka sourdough hydration tolerance?",
        k: 3,
        maxTokens: 400,
        minRelevance: 0.5,
      });
      expect(response.status).toBe("nothing_known");
      const metrics = fixture.engine.promptShareMetrics();
      expect(metrics.recallCalls).toBe(1);
      expect(metrics.promptTokensIssued).toBe(0);
      expect(metrics.promptBudgetTotal).toBe(400);
      expect(metrics.meanBudgetFill).toBe(0);
    } finally {
      fixture.engine.close();
    }
  });
});
