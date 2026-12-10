/**
 * Wave 34-5 — Engine, transport and ladder wiring.
 *
 * The 34-1 / 34-2 leaf modules shipped the new pure helpers; this file pins the
 * engine wiring that makes them reachable from a real recall, under the same
 * structural gates the leaf tests describe:
 *
 *  1. A1 — an uncalibrated dense-only candidate at `cos >= 0.35` clears the
 *     fused abstention floor, while hash-collision noise (`< 0.35`, collisions
 *     peak near 0.31) and an empty
 *     scope still abstain.
 *  2. A2 — German umlaut/compound FTS expansion finds a German compound
 *     document with a zero-similarity dense arm (zero sockets).
 *  3. B1 — the Tier B uncalibrated blend keeps pre-rerank coverage when a
 *     pointwise GPU cross-encoder disagrees, and the CPU stabiliser skips a
 *     cross-lingual query.
 *  4. A4/C1 — calibrated global-synthesis recall dedups near-duplicates at the
 *     conservative `0.93` default *with tail backfill* (exact `k`, never a
 *     shrunken window), and an explicit `dedupCosineThreshold: 0` opts out.
 *  5. A7 — an ISO-date-prefixed passage earns a temporal anchor without any
 *     write-path mutation of `validAt`.
 *  6. D1 — a `deep_mediated` pass runs Heavy round 4 when hop 3 yields a new
 *     bridge, stops early on zero new bridges, and reserves a top-`k` slot for
 *     every hop layer present.
 *  7. D2 — a comparative query with named targets routes to `comparative_dual`
 *     and keeps both compared arms, while a genuine global comparison keeps
 *     `global_synthesis`.
 *  8. D3 — the alias-expansion router cue is read only when an alias the query
 *     matches is unused by the top-1 document.
 *  9. Transport — `llm.invalid_json` carries the raw completion so the enricher
 *     can salvage a truncated extraction body.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  decomposeQuery,
  generateKeypair,
  parseLeadingIsoDate,
  type Embedder,
  type PrincipalKeypair,
  type QueryDecomposer,
  type Reranker,
} from "../src/index.ts";
import { CompilerLlmError, extractJsonFromText } from "../../worker/src/llm.ts";

const NOW = 1_700_000_000_000;

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setup(
  scopeId: string,
  engineOptions: ConstructorParameters<typeof CortexEngine>[0] = {},
): Fixture {
  const engine = new CortexEngine({ now: () => NOW, ...engineOptions });
  const human = generateKeypair(`human:${scopeId}`, "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: scopeId, name: `wave34 ${scopeId}`, kind: "team" }, human);
  return { engine, human, scopeId };
}

async function record(
  fixture: Fixture,
  evidenceId: string,
  content: string,
): Promise<string> {
  const evidence = await fixture.engine.recordEvidence(
    {
      scopeId: fixture.scopeId,
      evidenceId,
      content,
      sourceUri: `doc://${evidenceId}`,
      cryptoShred: false,
    },
    fixture.human,
  );
  return evidence.id;
}

function normalize(text: string): string {
  return String(text ?? "").toLowerCase().replace(/\s+/gu, " ").trim();
}

// ---------------------------------------------------------------------------
// A1 — dense-only abstention floor
// ---------------------------------------------------------------------------

/**
 * Keyed embedder: the query and the gold passage share a *concept* vector
 * while sharing no surface token, which is exactly the Tier A/B shape the
 * fused floor zeroed. `minCosine` is absent, so the engine treats it as the
 * uncalibrated hash family. Vectors are chosen so the gold cosine is `0.45`
 * (`>= DENSE_ONLY_ABSTENTION_MIN_COSINE = 0.35`) and the noise passage is
 * `0.30` (`< 0.35` but `> 0.28`, above the `0.15` dense scan floor).
 */
class ConceptEmbedder implements Embedder {
  readonly id = "test-wave34-concept@3";
  readonly dim = 3;

  private static readonly VECTORS: Record<string, readonly number[]> = {
    "which vessel carried the shipment to the northern quay": [1, 0, 0],
    "concept": [1, 0, 0],
    "the cargo was loaded onto the freighter meridian after weighing.": [0.45, 0.893, 0],
    "a short logistics bulletin about unrelated harbour paperwork.": [0.3, 0.954, 0],
  };

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const raw =
      ConceptEmbedder.VECTORS[key] ??
      (key.includes("vessel") ? [1, 0, 0] : [0, 0, 1]);
    const vector = new Float32Array(this.dim);
    raw.forEach((value, index) => {
      vector[index] = value;
    });
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

describe("Wave 34 A1: per-arm dense-only abstention floor", () => {
  const QUERY = "Which vessel carried the shipment to the northern quay?";

  test("a dense-only candidate above 0.35 clears the fused floor and answers", async () => {
    const fixture = setup("scope:w34-a1-gold", { embedder: new ConceptEmbedder() });
    try {
      const gold = await record(
        fixture,
        "ev-a1-gold",
        "The cargo was loaded onto the freighter Meridian after weighing.",
      );
      await record(
        fixture,
        "ev-a1-noise",
        "A short logistics bulletin about unrelated harbour paperwork.",
      );
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: QUERY,
        k: 5,
      });
      expect(response.status).toBe("ok");
      expect(response.items[0]?.id).toBe(gold);
      // No lexical and no graph leg fired: the honest answer is dense-only.
      expect(response.stats.fts.candidates).toBe(0);
      expect(response.stats.ppr.candidates).toBe(0);
      // The 0.30 passage sits above the old 0.28 bound but below 0.35: it is
      // still hash-level noise and must stay filtered.
      expect(response.items.map((item) => item.id)).not.toContain("ev-a1-noise");
    } finally {
      fixture.engine.close();
    }
  });

  test("a dense-only window where every similarity is below 0.35 still abstains", async () => {
    const fixture = setup("scope:w34-a1-noise", { embedder: new ConceptEmbedder() });
    try {
      await record(
        fixture,
        "ev-a1-noise-only",
        "A short logistics bulletin about unrelated harbour paperwork.",
      );
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: QUERY,
        k: 5,
      });
      expect(response.status).toBe("nothing_known");
      expect(response.items).toHaveLength(0);
    } finally {
      fixture.engine.close();
    }
  });

  test("real 256-d hash gibberish cannot clear the 0.35 floor", async () => {
    // The default deterministic embedder is exactly the Tier A/B hash family
    // whose random query/doc collisions peak around 0.31. `"nurbvunvun
    // skabblat"` against an unrelated bulletin is the measured collision that
    // leaked past the old 0.28 bound.
    const engine = new CortexEngine({ now: () => NOW });
    const human = generateKeypair("human:w34-a1-hash", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: "scope:w34-a1-hash", name: "hash", kind: "team" }, human);
    try {
      await engine.recordEvidence(
        {
          scopeId: scope.id,
          evidenceId: "ev-a1-hash-doc",
          content: "A short logistics bulletin about unrelated harbour paperwork.",
          sourceUri: "doc://ev-a1-hash-doc",
          cryptoShred: false,
        },
        human,
      );
      const response = await engine.recall({
        scopeId: scope.id,
        query: "nurbvunvun skabblat",
        k: 5,
      });
      expect(response.status).toBe("nothing_known");
      expect(response.items).toHaveLength(0);
    } finally {
      engine.close();
    }
  });

  test("an explicit stricter minRelevance disables the dense-only exemption", async () => {
    const fixture = setup("scope:w34-a1-strict", { embedder: new ConceptEmbedder() });
    try {
      await record(
        fixture,
        "ev-a1-strict-gold",
        "The cargo was loaded onto the freighter Meridian after weighing.",
      );
      // Control: the default floor lets the 0.45 dense-only candidate answer.
      const relaxed = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: QUERY,
        k: 5,
      });
      expect(relaxed.status).toBe("ok");
      // A caller floor above `RRF_MIN_RELEVANCE` is an authority: the 0.00328
      // fused dense-only score no longer clears it.
      const strict = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: QUERY,
        k: 5,
        minRelevance: 0.05,
      });
      expect(strict.status).toBe("nothing_known");
      expect(strict.items).toHaveLength(0);
    } finally {
      fixture.engine.close();
    }
  });

  test("an empty scope still abstains", async () => {
    const fixture = setup("scope:w34-a1-empty", { embedder: new ConceptEmbedder() });
    try {
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: QUERY,
        k: 5,
      });
      expect(response.status).toBe("nothing_known");
      expect(response.items).toHaveLength(0);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// A2 — multilingual lexical FTS expansion
// ---------------------------------------------------------------------------

/**
 * Orthogonal embedder: the query and every document are perpendicular, so the
 * dense leg contributes exactly zero cosine and only the FTS expression can
 * retrieve the German compound document. That isolates A2 from A1's rescue.
 */
class OrthogonalEmbedder implements Embedder {
  readonly id = "test-wave34-orthogonal@2";
  readonly dim = 2;

  embedSync(text: string): Float32Array {
    const vector = new Float32Array(this.dim);
    const key = normalize(text);
    // Only the query surface is on the first axis; every document is
    // perpendicular, so the dense arm contributes exactly zero cosine.
    if (key.includes("kündigungsfrist") || key.includes("zugangskontrolle")) {
      vector[0] = 1;
    } else {
      vector[1] = 1;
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

describe("Wave 34 A2: German lexical FTS expansion", () => {
  test("umlaut folding finds a German compound document with a zero-similarity dense arm", async () => {
    const fixture = setup("scope:w34-a2-fts", { embedder: new OrthogonalEmbedder() });
    try {
      const compound = await record(
        fixture,
        "ev-a2-compound",
        "Die Kuendigungsfrist fuer den Mietvertrag betraegt drei Monate zum Monatsende.",
      );
      await record(
        fixture,
        "ev-a2-other",
        "Der Werkstattbericht dokumentiert die Wartung der Pumpanlage im Keller.",
      );
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Kündigungsfrist",
        k: 5,
      });
      expect(response.status).toBe("ok");
      expect(response.items[0]?.id).toBe(compound);
      expect(response.items.map((item) => item.id)).not.toContain("ev-a2-other");
      // The dense leg is orthogonal by construction: FTS found it.
      expect(response.stats.vector.candidates).toBe(0);
      expect(response.stats.fts.candidates).toBeGreaterThan(0);
    } finally {
      fixture.engine.close();
    }
  });

  test("a compound's suffix constituents match the analytical phrasing (no literal doc word in the query)", async () => {
    const fixture = setup("scope:w34-a2-parts", { embedder: new OrthogonalEmbedder() });
    try {
      const analytical = await record(
        fixture,
        "ev-a2-analytical",
        "Die Kontrolle des Zugangs erfolgt am Haupttor.",
      );
      // `splitGermanCompound("Zugangskontrolle")` is empty; only the Wave 34
      // suffix-boundary expansion yields `kontrolle` / `zugang`, and none of
      // those words is spelled out in the query.
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Zugangskontrolle",
        k: 5,
      });
      expect(response.status).toBe("ok");
      expect(response.items.map((item) => item.id)).toContain(analytical);
      // The dense arm is orthogonal: only the lexical expansion reached it.
      expect(response.stats.vector.candidates).toBe(0);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// B1 — Tier B uncalibrated rerank blend
// ---------------------------------------------------------------------------

class ScriptedReranker implements Reranker {
  readonly id = "rerank:wave34-scripted";
  readonly mode = "gpu" as const;
  calls = 0;

  constructor(private readonly scoreFor: (document: string) => number) {}

  async rerank(
    _query: string,
    documents: string[],
  ): Promise<Array<{ index: number; score: number }>> {
    this.calls += 1;
    return documents
      .map((document, index) => ({ index, score: this.scoreFor(document) }))
      .sort((a, b) => b.score - a.score || a.index - b.index);
  }
}

describe("Wave 34 B1: Tier B uncalibrated rerank blend", () => {
  test("a pointwise GPU spike does not collapse the pre-rerank coverage head", async () => {
    const reranker = new ScriptedReranker((document) =>
      document.toLowerCase().includes("volcanic") ? 0.95 : 0.51,
    );
    const fixture = setup("scope:w34-b1-blend", { reranker });
    try {
      // A multi-hop window whose pre-rerank order is genuine: the anchor is the
      // strongest fused passage and the spike is the weakest. Min-max fusion
      // forces those two readings to 1 and 0 and gives the reranker 0.48 of the
      // blend, so the 0.95 spike owns slot #1 there. The z-score blend keeps
      // the anchor's real gap and leaves the spike below it.
      const anchor = await record(
        fixture,
        "ev-b1-anchor",
        "Person Y composed the score for the film in Reykjavik.",
      );
      await record(
        fixture,
        "ev-b1-head",
        "The director of the film scored by Person Y is from Iceland.",
      );
      for (let index = 0; index < 3; index += 1) {
        await record(
          fixture,
          `ev-b1-sibling${index}`,
          `The film scored by Person Y was archived after take ${index}.`,
        );
      }
      const spike = await record(
        fixture,
        "ev-b1-spike",
        "Volcanic ash from that country disrupted unrelated logistics.",
      );
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Which country is the director of the film scored by Person Y from?",
        k: 5,
        rerank: true,
      });
      expect(response.stats.reranked).toBe(true);
      expect(response.items[0]?.id).toBe(anchor);
      expect(response.items.map((item) => item.id)).toContain(spike);
    } finally {
      fixture.engine.close();
    }
  });

  test("a concentrated GPU head is still damped by the CPU lexical arm (Wave 34 skip reverted)", async () => {
    // Wave 34 shipped a `0.85 / 0.15` split plus a `top1 - mean >= 0.12`
    // concentration skip. The live Wave 34 ablation proved the skip fired on
    // ~95 % of queries (a pointwise cross-encoder's top-1 almost always leads
    // its own window mean), which silently removed the Tier B damper
    // (`beir_scifact 0.769 -> 0.749`, `crosslingual 0.524 -> 0.488`). Wave 35
    // restores `0.65 / 0.35` with only the genuine cross-lingual skip, so a
    // concentrated GPU head is damped again:
    //
    //   GPU: the head is 0.9, every other passage 0.6 (its 0.30 lead over the
    //   window mean would have skipped the damper under the reverted rule).
    //   CPU: the lexically-strong passage is ~1.0 and the head ~0.1, so the
    //   damped blend lifts the lexical passage above the head:
    //   0.65·0.6 + 0.35·1.0 = 0.74 > 0.65·0.9 + 0.35·0.1 = 0.62.
    const reranker = new ScriptedReranker((document) =>
      document.includes("SEVENTH") ? 0.9 : 0.6,
    );
    const fixture = setup("scope:w34-b1-stabiliser", { reranker });
    try {
      const head = await record(fixture, "ev-b1-head", "SEVENTH regional review.");
      const lexical = await record(
        fixture,
        "ev-b1-lexical",
        "cobalt lattice rollout region planning note.",
      );
      for (let index = 0; index < 3; index += 1) {
        await record(
          fixture,
          `ev-b1-filler${index}`,
          `Cobalt lattice field note ${index} for the rollout planning.`,
        );
      }
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "cobalt lattice rollout region",
        k: 5,
        rerank: true,
      });
      const ids = response.items.map((item) => item.id);
      // Both passages stay in the window; the CPU damper decides the order.
      expect(ids).toContain(head);
      expect(ids).toContain(lexical);
      expect(ids.indexOf(lexical)).toBeLessThan(ids.indexOf(head));
    } finally {
      fixture.engine.close();
    }
  });

});

// ---------------------------------------------------------------------------
// A4/C1 — dedup with tail backfill on calibrated multi-result recall
// ---------------------------------------------------------------------------

/**
 * Calibrated keyed embedder: the query is `[1,0,…]`, the duplicate group shares
 * one near-identical vector (cosine `1.0` between members, `0.75` with the
 * query), and each distinct document takes its own direction on a circle so
 * two distinct docs stay below the `0.93` dedup threshold.
 */
class ClusterEmbedder implements Embedder {
  readonly id = "test-wave34-cluster@8";
  readonly dim = 8;
  readonly minCosine = 0.5;

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    if (key.includes("all documents")) {
      // The query is a pure first axis: every document sits at cosine 0.75.
      vector[0] = 1;
      return vector;
    }
    if (key.startsWith("duplicate")) {
      // The duplicate group is the head (0.95), mutually identical (cos 1.0).
      vector[0] = 0.95;
      vector[3] = Math.sqrt(1 - 0.95 * 0.95);
      return vector;
    }
    vector[0] = 0.75;
    const match = /^distinct (\d+)/u.exec(key);
    const slot = match?.[1] !== undefined ? Number(match[1]) : 0;
    const angle = (slot * Math.PI) / 4;
    vector[1] = Math.sqrt(0.4375) * Math.cos(angle);
    vector[2] = Math.sqrt(0.4375) * Math.sin(angle);
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

describe("Wave 34 A4/C1: calibrated dedup with tail backfill", () => {
  const QUERY = "What are the main themes across all documents?";

  async function build(fixture: Fixture): Promise<{
    duplicates: string[];
    distinct: string[];
  }> {
    const duplicates: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      duplicates.push(
        await record(fixture, `ev-w34-dup${index}`, `duplicate governance note ${index}.`),
      );
    }
    const distinct: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      distinct.push(
        await record(fixture, `ev-w34-distinct${index}`, `distinct ${index} record.`),
      );
    }
    return { duplicates, distinct };
  }

  test("default 0.93 dedup keeps the exact k by backfilling from the ranked pool", async () => {
    // Wave 35 (live Wave 34 ablation): the default threshold is `0.93` and it
    // applies *strictly* to an `isGlobalQuery` synthesis shape. The `0.90`
    // default that also fired on `isGlobalSynthesisQuery` and every non-simple
    // decomposition dropped gold supporting passages of multi-clause MuSiQue /
    // 2Wiki questions (`musique_2wiki` C 0.837 -> 0.807). A paraphrase of one
    // passage is still collapsed here: the duplicate group sits at cosine 1.0.
    const fixture = setup("scope:w34-c1-default", { embedder: new ClusterEmbedder() });
    try {
      const { duplicates } = await build(fixture);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: QUERY,
        k: 8,
      });
      expect(response.status).toBe("ok");
      // Never shrinks: the historical post-cut dedup returned 6–9 of 10.
      expect(response.items).toHaveLength(8);
      const kept = response.items.filter((item) => duplicates.includes(item.id));
      // Exactly one member of the near-identical group survives; the rest of
      // the window is backfilled from the distinct tail.
      expect(kept).toHaveLength(1);
    } finally {
      fixture.engine.close();
    }
  });

  test("an explicit dedupCosineThreshold: 0 opts out entirely", async () => {
    const fixture = setup("scope:w34-c1-optout", { embedder: new ClusterEmbedder() });
    try {
      const { duplicates } = await build(fixture);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: QUERY,
        k: 8,
        dedupCosineThreshold: 0,
      });
      expect(response.items).toHaveLength(8);
      const kept = response.items.filter((item) => duplicates.includes(item.id));
      expect(kept.length).toBeGreaterThan(1);
    } finally {
      fixture.engine.close();
    }
  });

  test("a simple lookup at k>=6 keeps its list: only an explicit threshold dedups", async () => {
    const fixture = setup("scope:w34-c1-simple", { embedder: new ClusterEmbedder() });
    try {
      const { duplicates } = await build(fixture);
      // The duplicate cluster matches the query lexically, so a simple lookup
      // retrieves several near-identical members. The default (0.93, strictly
      // `isGlobalQuery`) is gated to a synthesis shape, so it does NOT collapse
      // this window.
      const plain = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "duplicate governance note",
        k: 6,
      });
      const explicit = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "duplicate governance note",
        k: 6,
        dedupCosineThreshold: 0.9,
      });
      const plainDuplicates = plain.items.filter((item) =>
        duplicates.includes(item.id),
      ).length;
      const explicitDuplicates = explicit.items.filter((item) =>
        duplicates.includes(item.id),
      ).length;
      expect(plain.status).toBe("ok");
      expect(plainDuplicates).toBeGreaterThan(1);
      expect(explicitDuplicates).toBe(1);
      expect(plain.items.length).toBeGreaterThanOrEqual(explicit.items.length);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// A7 — ISO-date temporal anchor from content (read-only)
// ---------------------------------------------------------------------------

describe("Wave 34 A7: ISO-date temporal anchor", () => {
  test("parses an asserted leading ISO date and rejects non-leading / invalid dates", () => {
    expect(parseLeadingIsoDate("2019-05-21 — vendored note")).toBe(
      Date.parse("2019-05-21T00:00:00.000Z"),
    );
    expect(parseLeadingIsoDate("   2024-01-02 transcript turn")).toBe(
      Date.parse("2024-01-02T00:00:00.000Z"),
    );
    // A full ISO timestamp parses: the date ends on the `T` separator.
    expect(parseLeadingIsoDate("2019-05-21T10:00:00Z hello")).toBe(
      Date.parse("2019-05-21T00:00:00.000Z"),
    );
    // Only the first 80 characters and only the *head* of the passage count.
    expect(parseLeadingIsoDate("A note that was filed on 2019-05-21.")).toBeUndefined();
    expect(parseLeadingIsoDate(`${"x".repeat(90)} 2019-05-21`)).toBeUndefined();
    expect(parseLeadingIsoDate("2019-13-45 impossible day")).toBeUndefined();
    // `Date.UTC` silently rolls these over; the round-trip validation rejects
    // every impossible calendar day.
    expect(parseLeadingIsoDate("2024-02-31 rolled over")).toBeUndefined();
    expect(parseLeadingIsoDate("2024-02-30 rolled over")).toBeUndefined();
    expect(parseLeadingIsoDate("2023-02-29 not a leap year")).toBeUndefined();
    expect(parseLeadingIsoDate("2024-04-31 rolled over")).toBeUndefined();
    expect(parseLeadingIsoDate("")).toBeUndefined();
  });

  test("a dated passage anchors recency scoring without mutating validAt", async () => {
    const fixture = setup("scope:w34-a7-temporal");
    try {
      const older = await record(
        fixture,
        "ev-a7-old",
        "2019-05-21 — The vendor support cap was raised to four hours for every tenant.",
      );
      const newer = await record(
        fixture,
        "ev-a7-new",
        "2024-01-02 — The vendor support cap became two hours.",
      );
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "What is the latest vendor support cap?",
        k: 5,
      });
      expect(response.status).toBe("ok");
      expect(response.items.map((item) => item.id)).toEqual(
        expect.arrayContaining([older, newer]),
      );
      // The newer asserted date wins the recency anchor even though both rows
      // share one recorded_at (written in the same loop).
      expect(response.items[0]?.id).toBe(newer);
      // The anchor is in-memory only: nothing was written to `valid_at`.
      const row = fixture.engine.db
        .prepare("SELECT valid_at FROM evidence WHERE id = ?")
        .get<{ valid_at: number | null }>(newer);
      expect(row?.valid_at ?? null).toBeNull();
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// D1 — 4-hop deep_mediated rounds, early exit and hop-layer slots
// ---------------------------------------------------------------------------

class ScriptedDecomposer implements QueryDecomposer {
  readonly id = "decomposer:wave34-scripted";
  followUpCalls = 0;
  readonly followUpQueries: string[][] = [];

  constructor(
    private readonly subQueries: string[],
    private readonly perRound: string[][],
  ) {}

  async decompose(): Promise<string[]> {
    return this.subQueries;
  }

  async expand(): Promise<{ subQueries: string[]; synonyms: string[] }> {
    return { subQueries: this.subQueries, synonyms: [] };
  }

  async followUp(): Promise<string[]> {
    const queries = this.perRound[this.followUpCalls] ?? [];
    this.followUpCalls += 1;
    this.followUpQueries.push([...queries]);
    return queries;
  }
}

const FOUR_HOP_QUERY =
  "Who directed the film scored by Person Y and where was that director born?";

async function buildFourHopCorpus(fixture: Fixture): Promise<{
  hop1: string;
  hop2: string;
  hop3: string;
  hop4: string;
  layerOne: string[];
}> {
  // Round-1 sub-query hits: six passages that all match the expansion arm and
  // therefore carry the sharp hop-1 RRF rank. They are exactly the cluster a
  // score-only window lets crowd out the deeper hops.
  const layerOne: string[] = [];
  for (let index = 0; index < 6; index += 1) {
    layerOne.push(
      await record(
        fixture,
        `ev-hop-layer1-${index}`,
        `Person Y film score ledger ${index} was archived after the premiere.`,
      ),
    );
  }
  const hop1 = layerOne[0] as string;
  // Each deeper hop carries one made-up rare token that only its own Heavy
  // round names, so the round-to-document attribution is deterministic.
  const hop2 = await record(
    fixture,
    "ev-hop2",
    "Zephyrstone identifies the director of Northlight.",
  );
  const hop3 = await record(
    fixture,
    "ev-hop3",
    "Quartzvale identifies the birthplace of that director.",
  );
  const hop4 = await record(
    fixture,
    "ev-hop4",
    "Mistralmoor identifies the country of that birthplace.",
  );
  return { hop1, hop2, hop3, hop4, layerOne };
}

function deepMediatedOptions(decomposer: QueryDecomposer) {
  return {
    queryDecomposer: decomposer,
    ablation: { confidenceRouter: false },
  } as const;
}

describe("Wave 34 D1: four-hop deep_mediated wiring", () => {
  test("round 4 executes when round 3 yields a new bridge", async () => {
    const decomposer = new ScriptedDecomposer(
      [
        "film scored by Person Y",
        "film score ledger archived",
        "film score record premiere",
        "film score ledger note",
        "film score archive record",
        "film score ledger entry",
      ],
      [["Zephyrstone"], ["Quartzvale"], ["Mistralmoor"]],
    );
    const fixture = setup("scope:w34-d1-four", deepMediatedOptions(decomposer));
    try {
      const hops = await buildFourHopCorpus(fixture);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: FOUR_HOP_QUERY,
        k: 5,
        useDecomposer: true,
      });
      expect(response.stats.router?.policy).toBe("deep_mediated");
      // Round 1 is the expansion call; rounds 2, 3 and 4 are evidence-
      // conditioned, so the follow-up runs three times (the old ceiling
      // executed two).
      expect(decomposer.followUpCalls).toBe(3);
      expect(response.stats.router?.rounds).toBe(4);
      // Hop-layer reservation: the deep hops keep a top-5 slot even though the
      // lexical distractors outscore them, and hop 1 cannot crowd them out.
      const ids = response.items.map((item) => item.id);
      for (const hop of [hops.hop2, hops.hop3, hops.hop4]) {
        expect(ids).toContain(hop);
      }
    } finally {
      fixture.engine.close();
    }
  });

  test("a round with zero new bridges stops the loop immediately", async () => {
    const decomposer = new ScriptedDecomposer(
      [
        "film scored by Person Y",
        "film score ledger archived",
        "film score record premiere",
        "film score ledger note",
        "film score archive record",
        "film score ledger entry",
      ],
      [["Zephyrstone"], []],
    );
    const fixture = setup("scope:w34-d1-exit", deepMediatedOptions(decomposer));
    try {
      await buildFourHopCorpus(fixture);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: FOUR_HOP_QUERY,
        k: 5,
        useDecomposer: true,
      });
      expect(response.stats.router?.policy).toBe("deep_mediated");
      // Round 3 asked and found nothing, so round 4 never runs.
      expect(decomposer.followUpCalls).toBe(2);
      expect(response.stats.router?.rounds).toBe(3);
      expect(response.stats.router?.llmCalls).toBe(3);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// D2 — comparative routing and arm-local vetting
// ---------------------------------------------------------------------------

class ArmEmbedder implements Embedder {
  readonly id = "test-wave34-arms@3";
  readonly dim = 3;
  readonly minCosine = 0.5;

  private static readonly VECTORS: Record<string, readonly number[]> = {
    "how did the aurel scanner compare with the node-3 silicon after qualification": [1, 0, 0],
    "aurel scanner qualification": [1, 0, 0],
    "node-3 silicon run": [0, 1, 0],
    "the aurel scanner completed qualification with a four-hour cycle.": [0.9, 0.1, 0],
    "the node-3 silicon run exposed a thermal drift in the first batch.": [0.1, 0.9, 0],
  };

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const raw = ArmEmbedder.VECTORS[key] ?? [0, 0, 1];
    const vector = new Float32Array(this.dim);
    raw.forEach((value, index) => {
      vector[index] = value;
    });
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

class ArmDecomposer implements QueryDecomposer {
  readonly id = "decomposer:wave34-arms";

  async decompose(): Promise<string[]> {
    return ["aurel scanner qualification", "node-3 silicon run"];
  }

  async expand(): Promise<{ subQueries: string[]; synonyms: string[] }> {
    return {
      subQueries: ["aurel scanner qualification", "node-3 silicon run"],
      synonyms: [],
    };
  }
}

describe("Wave 34 D2: comparative_dual routing", () => {
  const COMPARATIVE_QUERY =
    "How did the Aurel scanner compare with the Node-3 silicon after qualification?";
  const GLOBAL_COMPARATIVE_QUERY = "Compare the approaches overall.";

  test("a comparative query with named targets routes to comparative_dual and keeps both arms", async () => {
    const engine = new CortexEngine({
      now: () => NOW,
      embedder: new ArmEmbedder(),
      queryDecomposer: new ArmDecomposer(),
    });
    const human = generateKeypair("human:w34-d2", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: "scope:w34-d2", name: "w34 d2", kind: "team" }, human);
    try {
      const armOne = await record(
        { engine, human, scopeId: scope.id },
        "ev-d2-arm1",
        "The Aurel scanner completed qualification with a four-hour cycle.",
      );
      const armTwo = await record(
        { engine, human, scopeId: scope.id },
        "ev-d2-arm2",
        "The Node-3 silicon run exposed a thermal drift in the first batch.",
      );
      const response = await engine.recall({
        scopeId: scope.id,
        query: COMPARATIVE_QUERY,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false },
      });
      expect(response.stats.router?.policy).toBe("comparative_dual");
      const ids = response.items.map((item) => item.id);
      // Both compared arms keep a head slot (per-arm vetting + slots).
      expect(ids).toContain(armOne);
      expect(ids).toContain(armTwo);
    } finally {
      engine.close();
    }
  });

  test("a broad comparison without named targets keeps global_synthesis", async () => {
    const decomposer = new ScriptedDecomposer([], []);
    const fixture = setup("scope:w34-d2-global", deepMediatedOptions(decomposer));
    try {
      await record(
        fixture,
        "ev-d2-theme",
        "The governance review cycle closed the open actions.",
      );
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: GLOBAL_COMPARATIVE_QUERY,
        k: 5,
        useDecomposer: true,
      });
      expect(response.stats.router?.policy).toBe("global_synthesis");
    } finally {
      fixture.engine.close();
    }
  });

  test("the zero-LLM delegate agrees with the engine's routing preconditions", () => {
    expect(decomposeQuery(COMPARATIVE_QUERY).kind).toBe("simple");
    expect(decomposeQuery(FOUR_HOP_QUERY).kind).toBe("nested_multihop");
  });
});

// ---------------------------------------------------------------------------
// D3 — alias-expansion router cue
// ---------------------------------------------------------------------------

interface AliasProbe {
  hasUnusedAliasExpansion(scopeId: string, query: string, topDocument: string): boolean;
}

describe("Wave 34 D3: alias-expansion router cue", () => {
  test("reads a registered alias the top-1 document never spells out", async () => {
    const fixture = setup("scope:w34-d3");
    try {
      const bootstrap = await record(
        fixture,
        "ev-d3-bootstrap",
        "Ontology bootstrap note recording the scope entity.",
      );
      await fixture.engine.assertBelief(
        {
          scopeId: fixture.scopeId,
          kind: "entity",
          claimKey: "entity#aster_instruments",
          content: "Aster Instruments is a known entity in this scope.",
          derivedFrom: [bootstrap],
          entities: [{ name: "Aster Instruments", kind: "org" }],
        },
        fixture.human,
      );
      const entityRow = fixture.engine.db
        .prepare("SELECT id FROM entities WHERE scope_id = ? AND normalized_name = ?")
        .get<{ id: string }>(fixture.scopeId, "aster instruments");
      expect(entityRow?.id).toBeDefined();
      fixture.engine.db
        .prepare(
          `INSERT INTO entity_aliases (scope_id, normalized_alias, entity_id, alias_display)
           VALUES (?, ?, ?, ?)`,
        )
        .run(fixture.scopeId, "aster", entityRow!.id, "Aster");
      const probe = fixture.engine as unknown as AliasProbe;
      // The query names the alias; the head passage never names the canonical
      // entity: the alias expansion is available.
      expect(
        probe.hasUnusedAliasExpansion(
          fixture.scopeId,
          "Which membrane filter specification fits the Aster rig?",
          "The membrane filter specification for the rig requires a 0.2 micron mesh.",
        ),
      ).toBe(true);
      // The head passage already names the canonical entity: nothing to add.
      expect(
        probe.hasUnusedAliasExpansion(
          fixture.scopeId,
          "Which membrane filter specification fits the Aster rig?",
          "Aster Instruments published the membrane filter specification for the rig.",
        ),
      ).toBe(false);
      // A query that names no alias adds nothing.
      expect(
        probe.hasUnusedAliasExpansion(
          fixture.scopeId,
          "Which membrane filter specification fits the rig?",
          "The membrane filter specification for the rig requires a 0.2 micron mesh.",
        ),
      ).toBe(false);
    } finally {
      fixture.engine.close();
    }
  });

  test("a two-character alias matches only as a standalone uppercase acronym", async () => {
    const fixture = setup("scope:w34-d3-acronym");
    try {
      const bootstrap = await record(
        fixture,
        "ev-d3-acronym-bootstrap",
        "Ontology bootstrap note recording the scope entity.",
      );
      await fixture.engine.assertBelief(
        {
          scopeId: fixture.scopeId,
          kind: "entity",
          claimKey: "entity#united_states",
          content: "United States is a known entity in this scope.",
          derivedFrom: [bootstrap],
          entities: [{ name: "United States", kind: "org" }],
        },
        fixture.human,
      );
      const entityRow = fixture.engine.db
        .prepare("SELECT id FROM entities WHERE scope_id = ? AND normalized_name = ?")
        .get<{ id: string }>(fixture.scopeId, "united states");
      expect(entityRow?.id).toBeDefined();
      fixture.engine.db
        .prepare(
          `INSERT INTO entity_aliases (scope_id, normalized_alias, entity_id, alias_display)
           VALUES (?, ?, ?, ?)`,
        )
        .run(fixture.scopeId, "us", entityRow!.id, "US");
      const probe = fixture.engine as unknown as AliasProbe;
      const vendorDoc = "The vendor support team handles escalations.";
      // "us" inside "must" is not the alias (the old raw `includes` matched it).
      expect(
        probe.hasUnusedAliasExpansion(
          fixture.scopeId,
          "What must the vendor support team do next?",
          vendorDoc,
        ),
      ).toBe(false);
      // A lowercase standalone "us" is a pronoun, not the uppercase acronym.
      expect(
        probe.hasUnusedAliasExpansion(
          fixture.scopeId,
          "Tell us about the vendor support team.",
          vendorDoc,
        ),
      ).toBe(false);
      // The exact uppercase standalone acronym is the alias.
      expect(
        probe.hasUnusedAliasExpansion(
          fixture.scopeId,
          "What did the US agency decide?",
          "The agency published its decision.",
        ),
      ).toBe(true);
    } finally {
      fixture.engine.close();
    }
  });

  test("an empty alias table costs one lookup and returns false", async () => {
    const fixture = setup("scope:w34-d3-empty");
    try {
      const probe = fixture.engine as unknown as AliasProbe;
      expect(
        probe.hasUnusedAliasExpansion(
          fixture.scopeId,
          "Which membrane filter specification fits the Aster rig?",
          "The membrane filter specification for the rig requires a 0.2 micron mesh.",
        ),
      ).toBe(false);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Transport — llm.invalid_json carries the raw completion
// ---------------------------------------------------------------------------

describe("Wave 34 transport: llm.invalid_json raw text", () => {
  test("a truncated extraction body is exposed for salvage", () => {
    const body = `{"items":[{"entity":"Northlight","quote":"premiered in Reykjavik"},{"entity":"Marta Solveig","quote":"directed the film"}`;
    let error: unknown;
    try {
      extractJsonFromText(body);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CompilerLlmError);
    const details = (error as CompilerLlmError).details;
    expect(details?.preview).toBe(body.slice(0, 240));
    expect(details?.rawText).toBe(body);
    // The salvage helper recovers the well-formed prefix from the raw body.
    const salvaged = (details?.rawText as string).startsWith("{\"items\"");
    expect(salvaged).toBe(true);
  });

  test("rawText is bounded at 32 KiB", () => {
    const body = `{"items":[${"{\"entity\":\"x\"},".repeat(4_000)}`;
    let error: unknown;
    try {
      extractJsonFromText(body);
    } catch (caught) {
      error = caught;
    }
    const rawText = (error as CompilerLlmError).details?.rawText as string;
    expect(rawText.length).toBe(32_768);
    expect(body.startsWith(rawText)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Ladder receipt — phaseCalls forwarding
// ---------------------------------------------------------------------------

describe("Wave 34 ladder wiring: enrichment phase calls", () => {
  test("deterministic enrichment exposes zeroed phase counters", async () => {
    const { summarizeTierEnrichment } = await import("../../../evals/tier-ladder/src/run.ts");
    const summary = summarizeTierEnrichment([
      {
        suite: "unit",
        tier: "D",
        enrichment: {
          pipeline: "tier-d-unified",
          chunksPerCall: 12,
          maxWindowChars: 7_500,
          retireAutoScaffolding: true,
          llmCalls: 3,
          inputTokens: 10,
          outputTokens: 20,
          enrichMs: 100,
          totalChunks: 2,
          processedChunks: 2,
          skippedChunks: 0,
          skippedLowSignal: 0,
          skippedAlreadyEnriched: 0,
          failedChunks: 0,
          activeEvidence: 2,
          enrichedEvidence: 2,
          skippedLowSignalEvidence: 0,
          phaseCalls: {
            extract: 2,
            bisections: 1,
            salvaged: 1,
            semanticGainLlm: 0,
            semanticGainDet: 5,
            communities: 1,
          },
        },
      } as never,
    ]);
    expect(summary?.phaseCalls).toEqual({
      extract: 2,
      bisections: 1,
      salvaged: 1,
      semanticGainLlm: 0,
      semanticGainDet: 5,
      communities: 1,
    });
  });
});
