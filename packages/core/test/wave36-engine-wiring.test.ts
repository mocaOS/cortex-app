/**
 * Wave 36-4 — engine wiring.
 *
 *  1. **Wave 35 prune.** The live Wave 35 4-tier snapshot ablation proved five
 *     Wave 35 levers regress at the default mix, so default recall no longer
 *     runs `selectiveBm25`, `rm3Prf`, `timeBuckets`, `timelineChangePoints` or
 *     the `aspectCoverage` novelty/aspect selector — while the proven `0.93`
 *     `isGlobalQuery` cosine dedup keeps running. The PathRAG discovery still
 *     feeds `chainedHits` (the 4-hop lift) but its index-0 path-endpoint
 *     prepend is gone.
 *  2. **36A1** — the Tier A/B bilingual anchor leg (`minCosine === undefined`
 *     only, so the D/C ratio cannot move).
 *  3. **36D1** — the EviReform residual-hop instruction + one-step shared-entity
 *     sibling promotion inside Heavy rounds 2+.
 *  4. **36D2** — GroundRAG typed anchor binding and the zero-LLM drift repair.
 *  5. **36D3** — SetR coverage-aware hop-window completion (rank 0 pinned).
 *  6. **36D5** — per-arm max-min (leximin) comparative window.
 *  7. **36D4** — GlobalRAG on-topic facet/theme cluster coverage.
 *
 * Every lever is measured against its own `{ flag: false }` opt-out, so a lever
 * that is silently inert fails here.
 */

import { describe, expect, test } from "bun:test";

import {
  combineL1NormalizedSignals,
  coverageWindowScores,
  CortexEngine,
  generateKeypair,
  propagateOneStepSharedEntity,
  selectComparativeFairWindow,
  selectCoverageAwareHopWindow,
  selectPredicateClusterCoverage,
  type Embedder,
  type PrincipalKeypair,
  type QueryDecomposer,
} from "../src/index.ts";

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
  engine.createScope({ id: scopeId, name: `wave36 ${scopeId}`, kind: "team" }, human);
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

function ids(response: { items: Array<{ id: string }> }): string[] {
  return response.items.map((item) => item.id);
}

/** Uncalibrated embedder: every document is orthogonal to the query. */
class OrthogonalEmbedder implements Embedder {
  readonly id = "test-wave36-orthogonal@2";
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

/** Calibrated but orthogonal: the dense leg can never see the query. */
class CalibratedOrthogonalEmbedder implements Embedder {
  readonly id = "test-wave36-calibrated-orthogonal@2";
  readonly dim = 2;
  readonly minCosine = 0.5;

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

/** Keyed calibrated embedder: query = axis 0, fresh = 0.9, stale = 0.6. */
class RecencyEmbedder implements Embedder {
  readonly id = "test-wave36-recency@3";
  readonly dim = 3;
  readonly minCosine = 0.5;

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    if (key.includes("vendor support cap") && key.endsWith("?")) {
      vector[0] = 1;
      return vector;
    }
    if (key.includes("fresh")) {
      vector[0] = 0.9;
      vector[1] = Math.sqrt(1 - 0.9 * 0.9);
      return vector;
    }
    if (key.includes("stale")) {
      vector[0] = 0.6;
      vector[1] = Math.sqrt(1 - 0.6 * 0.6);
      return vector;
    }
    vector[2] = 1;
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

/** Records every follow-up call so a test can inspect the round's prompt. */
class RecordingDecomposer implements QueryDecomposer {
  readonly id = "decomposer:wave36-recording";
  readonly followUps: Array<{ query: string; snippets: string[] }> = [];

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

  async followUp(query: string, snippets: string[]): Promise<string[]> {
    const index = this.followUps.length;
    this.followUps.push({ query, snippets: [...snippets] });
    return this.perRound[index] ?? [];
  }
}

class EmptyDecomposer implements QueryDecomposer {
  readonly id = "decomposer:wave36-empty";

  async decompose(): Promise<string[]> {
    return [];
  }

  async expand(): Promise<{ subQueries: string[]; synonyms: string[] }> {
    return { subQueries: [], synonyms: [] };
  }
}

// ---------------------------------------------------------------------------
// 1. Wave 35 prune
// ---------------------------------------------------------------------------

describe("Wave 36 prune: the five regressing Wave 35 levers are opt-in", () => {
  test("default recall does not run RM3; { rm3Prf: true } does", async () => {
    const fixture = setup("scope:w36-prune-rm3", { embedder: new OrthogonalEmbedder() });
    try {
      await record(fixture, "ev-p-rm3-head-a", "vendor support escalation threshold note.");
      await record(fixture, "ev-p-rm3-head-b", "support policy threshold checklist.");
      await record(fixture, "ev-p-rm3-head-c", "vendor cap threshold review.");
      const expanded = await record(
        fixture,
        "ev-p-rm3-expanded",
        "threshold ruling applies to the disputed clause.",
      );
      for (let index = 0; index < 8; index += 1) {
        await record(fixture, `ev-p-rm3-filler${index}`, `unrelated archive entry ${index}.`);
      }
      const query = "vendor support cap escalation policy window?";
      const base = { scopeId: fixture.scopeId, query, k: 10, minRelevance: 0.004 };

      const byDefault = await fixture.engine.recall(base);
      expect(ids(byDefault)).not.toContain(expanded);
      const optIn = await fixture.engine.recall({
        ...base,
        ablation: { rm3Prf: true },
      });
      expect(ids(optIn)).toContain(expanded);
    } finally {
      fixture.engine.close();
    }
  });

  test("default recall passes no selective-BM25 configuration to the lexical leg", async () => {
    const fixture = setup("scope:w36-prune-selective", {
      embedder: new OrthogonalEmbedder(),
    });
    try {
      for (let index = 0; index < 52; index += 1) {
        await record(
          fixture,
          `ev-p-sel-noise${index}`,
          `xa xb xc xd framing note number ${index}.`,
        );
      }
      const gold = await record(fixture, "ev-p-sel-gold", "delta zebra marker passage.");
      await record(fixture, "ev-p-sel-other", "delta secondary marker passage.");
      const query = "xa xb xc xd delta zebra?";

      // Observe the exact argument the engine hands its lexical leg: the
      // selective configuration is only present when the caller opted in.
      const probe = fixture.engine as unknown as {
        ftsLeg: (...args: unknown[]) => Array<{ id: string; score: number }>;
      };
      const original = probe.ftsLeg.bind(fixture.engine);
      const observed: unknown[] = [];
      probe.ftsLeg = (...args: unknown[]) => {
        if (args[0] === "evidence_fts") observed.push(args[6]);
        return original(...args);
      };

      const byDefault = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
      });
      expect(ids(byDefault)).toContain(gold);
      expect(observed.length).toBeGreaterThan(0);
      expect(observed.every((value) => value === undefined)).toBe(true);

      observed.length = 0;
      const optIn = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
        ablation: { selectiveBm25: true },
      });
      expect(ids(optIn)).toContain(gold);
      // 54 visible rows >= the 50-document floor, so the opt-in pass configures
      // the IDF-selective broad-OR scan.
      expect(observed).toContainEqual({ totalDocs: 54 });
    } finally {
      fixture.engine.close();
    }
  });

  test("default recall does not bucket a multi-date timeline; { timeBuckets: true } does", async () => {
    const fixture = setup("scope:w36-prune-buckets", { embedder: new RecencyEmbedder() });
    try {
      const dates = [
        "2024-01-05",
        "2024-02-11",
        "2024-03-19",
        "2024-04-02",
        "2024-05-21",
        "2024-06-30",
      ];
      for (const [index, date] of dates.entries()) {
        await record(
          fixture,
          `ev-p-bucket-fresh${index}`,
          `${date} — fresh vendor support cap note ${index}.`,
        );
      }
      const oldest = await record(
        fixture,
        "ev-p-bucket-stale-oldest",
        "2017-03-04 — stale vendor support cap note from the first contract.",
      );
      const query = "What is the current vendor support cap?";
      const base = { scopeId: fixture.scopeId, query, k: 6 };

      const byDefault = await fixture.engine.recall(base);
      expect(ids(byDefault)).not.toContain(oldest);
      const optIn = await fixture.engine.recall({
        ...base,
        ablation: { timeBuckets: true },
      });
      expect(ids(optIn)).toContain(oldest);
      const ablated = await fixture.engine.recall({
        ...base,
        ablation: { timeBuckets: false },
      });
      expect(ids(ablated)).toEqual(ids(byDefault));
    } finally {
      fixture.engine.close();
    }
  });

  test("default recall does not cite a supersession pair older-first; { timelineChangePoints: true } does", async () => {
    const fixture = setup("scope:w36-prune-timeline", {
      embedder: new HeavyEmbedder(),
      queryDecomposer: new EmptyDecomposer(),
    });
    try {
      const evidence = await record(
        fixture,
        "ev-p-timeline-supersede",
        "The Argon reconciliation closed on 3 March 2026 and was later revised: the Argon reconciliation closed on 9 April 2026.",
      );
      const older = await fixture.engine.assertBelief(
        {
          scopeId: fixture.scopeId,
          kind: "fact",
          claimKey: "argon.reconciliation_date",
          content: "The Argon reconciliation closed on 3 March 2026.",
          derivedFrom: [evidence],
          quotes: ["closed on 3 March 2026"],
        },
        fixture.human,
      );
      const newer = await fixture.engine.assertBelief(
        {
          scopeId: fixture.scopeId,
          operation: "supersede",
          validAt: NOW + 86_400_000,
          kind: "fact",
          claimKey: "argon.reconciliation_date",
          content: "The Argon reconciliation closed on 9 April 2026.",
          derivedFrom: [evidence],
          quotes: ["closed on 9 April 2026"],
        },
        fixture.human,
      );
      const query = "What is the current Argon reconciliation date?";
      const base = {
        scopeId: fixture.scopeId,
        query,
        k: 5,
        includeHistory: true,
        useDecomposer: true,
        ablation: { confidenceRouter: false },
      };

      const byDefault = await fixture.engine.recall(base);
      expect(ids(byDefault)).toContain(newer.id);
      expect(ids(byDefault)).toContain(older.id);
      expect(ids(byDefault).indexOf(newer.id)).toBeLessThan(
        ids(byDefault).indexOf(older.id),
      );

      const optIn = await fixture.engine.recall({
        ...base,
        ablation: { confidenceRouter: false, timelineChangePoints: true },
      });
      expect(ids(optIn).indexOf(older.id)).toBeLessThan(ids(optIn).indexOf(newer.id));
    } finally {
      fixture.engine.close();
    }
  });

  test("default recall uses the proven 0.93 dedup without the aspect novelty selector", async () => {
    const fixture = setup("scope:w36-prune-aspect", { embedder: new FacetEmbedder() });
    try {
      const head = await record(
        fixture,
        "ev-p-aspect-head",
        "theme governance head review closed the open actions.",
      );
      const paraphrase = await record(
        fixture,
        "ev-p-aspect-paraphrase",
        "theme governance paraphrase review closed all open actions.",
      );
      const close = await record(
        fixture,
        "ev-p-aspect-detail",
        "theme governance detail review closed the open actions in the annex.",
      );
      await record(
        fixture,
        "ev-p-aspect-onboarding",
        "theme onboarding guidance covers the new joiner path.",
      );
      for (let index = 0; index < 6; index += 1) {
        await record(fixture, `ev-p-aspect-filler${index}`, `filler ${index} archive entry.`);
      }
      const query = "What are the main themes across all documents?";
      const base = { scopeId: fixture.scopeId, query, k: 8 };

      const byDefault = await fixture.engine.recall(base);
      expect(byDefault.items).toHaveLength(8);
      const defaultIds = ids(byDefault);
      // The 0.93 `isGlobalQuery` dedup is *not* gated by the pruned flag: the
      // 0.96 paraphrase collapses, the 0.91 close-but-distinct passage stays.
      expect(defaultIds).toContain(head);
      expect(defaultIds).not.toContain(paraphrase);
      expect(defaultIds).toContain(close);

      const noveltyOff = await fixture.engine.recall({
        ...base,
        ablation: { aspectCoverage: false },
      });
      // Default === explicitly disabled: the novelty term and the
      // aspect-covered selector are off unless a variant opts in.
      expect(ids(noveltyOff)).toEqual(defaultIds);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Wave 36 prune — PathRAG discovery keeps feeding the chain leg
// ---------------------------------------------------------------------------

describe("Wave 36 prune: PathRAG discovery stays, the index-0 prepend is gone", () => {
  test("the path terminal is promoted into chainedHits and rank 0 is not overwritten", async () => {
    const decomposer = new RecordingDecomposer(["lumen array calibration"], []);
    const fixture = setup("scope:w36-prune-paths", {
      embedder: new HeavyEmbedder(),
      queryDecomposer: decomposer,
    });
    try {
      const seed = await record(
        fixture,
        "ev-p-path-seed",
        "Lumen array calibration report from the northern facility.",
      );
      const middle = await record(
        fixture,
        "ev-p-path-mid",
        "Procurement approval for the northern facility modulation rig.",
      );
      const terminal = await record(
        fixture,
        "ev-p-path-end",
        "Countersigned depot receipt from the outside vendor.",
      );
      const probe = fixture.engine as unknown as {
        enrichmentStore: {
          upsertEnrichedRelation(input: {
            scopeId: string;
            fromEntityId: string;
            toEntityId: string;
            predicate: string;
            evidenceIds?: string[];
          }): unknown;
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
      };
      const store = probe.enrichmentStore;
      store.upsertEnrichedRelation({
        scopeId: fixture.scopeId,
        fromEntityId: "ent_lumen",
        toEntityId: "ent_facility",
        predicate: "operated_by",
        evidenceIds: [seed],
      });
      store.upsertEnrichedRelation({
        scopeId: fixture.scopeId,
        fromEntityId: "ent_facility",
        toEntityId: "ent_rig",
        predicate: "commissioned",
        evidenceIds: [middle],
      });
      store.upsertSubjectMentions(fixture.scopeId, seed, [
        {
          sentenceIndex: 0,
          startOffset: 0,
          endOffset: 5,
          entityId: "ent_lumen",
          surface: "Lumen",
          mentionClass: "primary",
          sentenceText: "Lumen array calibration report.",
        },
      ]);
      store.upsertSubjectMentions(fixture.scopeId, middle, [
        {
          sentenceIndex: 0,
          startOffset: 0,
          endOffset: 10,
          entityId: "ent_facility",
          surface: "Procurement",
          mentionClass: "primary",
          sentenceText: "Procurement approval for the modulation rig.",
        },
      ]);
      store.upsertSubjectMentions(fixture.scopeId, terminal, [
        {
          sentenceIndex: 0,
          startOffset: 0,
          endOffset: 5,
          entityId: "ent_rig",
          surface: "Depot",
          mentionClass: "primary",
          sentenceText: "Depot receipt signed by the supplier.",
        },
      ]);

      const query =
        "Who ran the lumen array calibration for the northern facility and where was that calibration recorded?";
      const base = {
        scopeId: fixture.scopeId,
        query,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false },
      };
      const withPaths = await fixture.engine.recall(base);
      // Discovery is kept: the depth-3 terminal joins `chainedHits`.
      expect(ids(withPaths)).toContain(seed);
      expect(ids(withPaths)).toContain(terminal);
      // …and the removed path-endpoint prepend no longer re-anchors the window.
      expect(ids(withPaths)[0]).toBe(seed);

      const withoutPaths = await fixture.engine.recall({
        ...base,
        ablation: { confidenceRouter: false, paths: false },
      });
      expect(ids(withoutPaths)).not.toContain(terminal);
      expect(ids(withoutPaths)[0]).toBe(seed);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 36A1 — Tier A/B bilingual anchor leg
// ---------------------------------------------------------------------------

describe("Wave 36A1: Tier A/B bilingual anchor leg", () => {
  const ENGLISH_CORPUS = [
    "Coral reefs suffer when the climate warms and the ocean acidifies.",
    "Reef restoration programmes replant fragments after storm damage.",
    "Coral bleaching events were recorded across the northern reef tract.",
    "Quarterly logistics archive entry about warehouse shelving.",
  ];

  test("a German query reaches the English coral/climate passage — only while the leg is on", async () => {
    const fixture = setup("scope:w36-a1-bilingual", {
      embedder: new OrthogonalEmbedder(),
    });
    try {
      const gold = await record(fixture, "ev-a1-gold", ENGLISH_CORPUS[0] as string);
      await record(fixture, "ev-a1-second", ENGLISH_CORPUS[2] as string);
      await record(fixture, "ev-a1-restoration", ENGLISH_CORPUS[1] as string);
      await record(fixture, "ev-a1-noise", ENGLISH_CORPUS[3] as string);
      // No English surface of the query exists in the corpus, so the primary
      // lexical pass is starved and the bilingual scan is the only arm.
      const query = "Welche Koralle leidet unter dem Klimawandel und der Versauerung?";

      const withLeg = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
      });
      expect(withLeg.status).toBe("ok");
      const reached = ids(withLeg);
      expect(reached).toContain(gold);
      // The annotator-visible surface is the English passage.
      expect(withLeg.items[0]?.content.toLowerCase()).toContain("coral");

      const withoutLeg = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
        ablation: { bilingualAnchor: false },
      });
      expect(ids(withoutLeg)).not.toContain(gold);
    } finally {
      fixture.engine.close();
    }
  });

  test("the leg never fires on a calibrated (Tier C/D) embedder", async () => {
    const fixture = setup("scope:w36-a1-calibrated", {
      embedder: new CalibratedOrthogonalEmbedder(),
    });
    try {
      const gold = await record(fixture, "ev-a1c-gold", ENGLISH_CORPUS[0] as string);
      const query = "Welche Koralle leidet unter dem Klimawandel und der Versauerung?";
      // RecencyEmbedder publishes `minCosine`, so Tier C/D: every document sits
      // on the background axis and the bilingual scan is structurally absent.
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
      });
      expect(ids(response)).not.toContain(gold);
      // Even an explicit opt-in cannot make the leg run on Tier C/D: the gate
      // is the embedder's own calibration, so the D/C ratio is untouched.
      const optedIn = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
        ablation: { bilingualAnchor: true },
      });
      expect(ids(optedIn)).not.toContain(gold);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Shared Heavy Mode embedder (36D1 / 36D2 / 36D3)
// ---------------------------------------------------------------------------

/**
 * Keyed calibrated embedder for the Heavy Mode separation fixtures.
 *
 * Axes: `0` the main question, `1` `Zephyrstone`, `2` `Quartzvale`, `3`
 * `Mistralmoor`, `4` the background direction, `5` the lexical distractor's own
 * direction, `6` an orthogonal "no dense reading" direction.
 */
class HeavyEmbedder implements Embedder {
  readonly id = "test-wave36-heavy@8";
  readonly dim = 8;
  readonly minCosine = 0.7;

  private static readonly AXIS: Record<string, number> = {
    zephyrstone: 1,
    quartzvale: 2,
    mistralmoor: 3,
    northlight: 6,
  };

  private static axisFor(key: string): number | undefined {
    for (const [needle, axis] of Object.entries(HeavyEmbedder.AXIS)) {
      if (key.includes(needle)) return axis;
    }
    return undefined;
  }

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    if (key.includes("maintenance bulletin")) {
      vector[2] = 0.9;
      vector[5] = Math.sqrt(1 - 0.9 * 0.9);
      return vector;
    }
    if (key.includes("vellmar")) {
      vector[2] = 0.6;
      vector[5] = Math.sqrt(1 - 0.6 * 0.6);
      return vector;
    }
    if (key.includes("contingency note")) {
      vector[2] = 0.65;
      vector[4] = Math.sqrt(1 - 0.65 * 0.65);
      return vector;
    }
    if (key.includes("calibration arm")) {
      // The round's dense head: cos 0.9 to the `northlight` arm, no anchor.
      vector[6] = 0.9;
      vector[7] = Math.sqrt(1 - 0.81);
      return vector;
    }
    if (key.includes("folio")) {
      // The anchor-grounded passage: cos 0.6 to the same arm.
      vector[6] = 0.6;
      vector[7] = Math.sqrt(1 - 0.36);
      return vector;
    }
    const axis = HeavyEmbedder.axisFor(key);
    if (axis !== undefined) {
      vector[axis] = 1;
      return vector;
    }
    if (key.includes("film score ledger")) {
      vector[0] = 0.9;
      vector[4] = Math.sqrt(1 - 0.9 * 0.9);
      return vector;
    }
    vector[4] = 1;
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }

  async embedQuery(text: string): Promise<Float32Array> {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    const axis = HeavyEmbedder.axisFor(key);
    if (axis !== undefined) {
      vector[axis] = 1;
      return vector;
    }
    vector[0] = 1;
    return vector;
  }
}

/** Facet embedder for the pruned aspect-coverage / GlobalRAG fixture. */
class FacetEmbedder implements Embedder {
  readonly id = "test-wave36-facet@8";
  readonly dim = 8;
  readonly minCosine = 0.5;
  private static readonly BASE = 0.95;
  private static readonly SIN = Math.sqrt(1 - FacetEmbedder.BASE * FacetEmbedder.BASE);

  private static rotated(cosTheta: number): [number, number] {
    const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
    return [
      cosTheta * FacetEmbedder.BASE - sinTheta * FacetEmbedder.SIN,
      cosTheta * FacetEmbedder.SIN + sinTheta * FacetEmbedder.BASE,
    ];
  }

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    if (key.endsWith("?")) {
      vector[0] = 1;
      return vector;
    }
    if (key.startsWith("theme governance head")) {
      vector[0] = FacetEmbedder.BASE;
      vector[1] = FacetEmbedder.SIN;
      return vector;
    }
    if (key.startsWith("theme governance paraphrase")) {
      const [x, y] = FacetEmbedder.rotated(0.96);
      vector[0] = x;
      vector[1] = y;
      return vector;
    }
    if (key.startsWith("theme governance detail")) {
      const [x, y] = FacetEmbedder.rotated(0.91);
      vector[0] = x;
      vector[1] = y;
      return vector;
    }
    if (key.startsWith("theme onboarding")) {
      vector[0] = 0.7;
      vector[2] = Math.sqrt(1 - 0.7 * 0.7);
      return vector;
    }
    vector[0] = 0.65;
    const match = /^filler (\d+)/u.exec(key);
    const slot = match?.[1] !== undefined ? Number(match[1]) : 0;
    const angle = (slot * Math.PI) / 4;
    vector[3] = Math.sqrt(1 - 0.65 * 0.65) * Math.cos(angle);
    vector[4] = Math.sqrt(1 - 0.65 * 0.65) * Math.sin(angle);
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

const FOUR_HOP_QUERY =
  "Who directed the film scored by Person Y and where was that director born?";

interface HeavyCorpus {
  anchor: string;
  hop2: string;
  hop3: string;
  hop4: string;
  contingency: string;
  distractor: string;
}

async function buildHeavyCorpus(fixture: Fixture): Promise<HeavyCorpus> {
  const layerOne: string[] = [];
  for (let index = 0; index < 6; index += 1) {
    layerOne.push(
      await record(
        fixture,
        `ev-w36-layer1-${index}`,
        `Person Y film score ledger ${index} was archived after the premiere.`,
      ),
    );
  }
  const hop2 = await record(
    fixture,
    "ev-w36-hop2",
    "Zephyrstone identifies the director of Northlight.",
  );
  const hop3 = await record(
    fixture,
    "ev-w36-hop3",
    "The birthplace parish is the coastal settlement of Vellmar.",
  );
  const hop4 = await record(
    fixture,
    "ev-w36-hop4",
    "Mistralmoor identifies the country of that birthplace.",
  );
  const contingency = await record(
    fixture,
    "ev-w36-contingency",
    "Person Y film score ledger contingency note.",
  );
  const distractor = await record(
    fixture,
    "ev-w36-distractor",
    "Quartzvale maintenance bulletin.",
  );
  return {
    anchor: layerOne[0] as string,
    hop2,
    hop3,
    hop4,
    contingency,
    distractor,
  };
}

interface MentionProbe {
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

function mentionProbe(fixture: Fixture): MentionProbe {
  return fixture.engine as unknown as MentionProbe;
}

function addMention(
  fixture: Fixture,
  evidenceId: string,
  entityId: string,
  surface: string,
  sentenceText: string,
): void {
  mentionProbe(fixture).enrichmentStore.upsertSubjectMentions(fixture.scopeId, evidenceId, [
    {
      sentenceIndex: 0,
      startOffset: 0,
      endOffset: surface.length,
      entityId,
      surface,
      mentionClass: "primary",
      sentenceText,
    },
  ]);
}

const HEAVY_ROUND_QUERIES: string[][] = [
  ["Zephyrstone"],
  ["Quartzvale"],
  ["Mistralmoor"],
];

/**
 * Rounds that keep the deep chain alive: `Quartzvale` is dense-only for Hop 3
 * (its lexically visible passage is a distractor), `Mistralmoor` reaches Hop 4
 * and `Zephyrstone` re-reads Hop 2, so every round adds a verified passage.
 */
const HEAVY_DEEP_ROUNDS: string[][] = [
  ["Quartzvale"],
  ["Mistralmoor"],
  ["Zephyrstone"],
];

/** Theme embedder for the GlobalRAG cluster fixture. */
class ThemeEmbedder implements Embedder {
  readonly id = "test-wave36-theme@8";
  readonly dim = 8;
  readonly minCosine = 0.5;

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    if (key.endsWith("?")) {
      vector[0] = 1;
      return vector;
    }
    if (key.includes("theme alpha")) {
      vector[0] = 0.92;
      vector[1] = Math.sqrt(1 - 0.8464);
      return vector;
    }
    if (key.includes("theme beta")) {
      vector[0] = 0.55;
      vector[2] = Math.sqrt(1 - 0.3025);
      return vector;
    }
    if (key.includes("off domain")) {
      vector[0] = 0.45;
      vector[3] = Math.sqrt(1 - 0.2025);
      return vector;
    }
    if (key.includes("filler")) {
      vector[0] = 0.85;
      const match = /filler (\d+)/u.exec(key);
      const slot = match?.[1] !== undefined ? Number(match[1]) : 0;
      const angle = (slot * Math.PI) / 5;
      vector[4] = Math.sqrt(1 - 0.7225) * Math.cos(angle);
      vector[5] = Math.sqrt(1 - 0.7225) * Math.sin(angle);
      return vector;
    }
    vector[6] = 1;
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

interface HeavyRun {
  fixture: Fixture;
  decomposer: RecordingDecomposer;
  corpus: HeavyCorpus;
}

/**
 * Builds one independent Heavy Mode fixture: its own engine, scope and
 * recording decomposer, so a lever ON/OFF comparison never shares decomposer
 * round state (each recall must start at planner round 2).
 */
async function buildHeavyRun(
  scopeId: string,
  perRound: string[][],
  options: { sibling?: boolean; drifted?: boolean; grounded?: boolean } = {},
): Promise<HeavyRun> {
  const decomposer = new RecordingDecomposer(HEAVY_SUB_QUERIES, perRound);
  const fixture = setup(scopeId, {
    embedder: new HeavyEmbedder(),
    queryDecomposer: decomposer,
  });
  const corpus = await buildHeavyCorpus(fixture);
  addMention(
    fixture,
    corpus.hop2,
    "ent_zephyrstone",
    "Zephyrstone",
    "Zephyrstone identifies the director.",
  );
  addMention(
    fixture,
    corpus.hop3,
    "ent_vellmar",
    "Vellmar",
    "The coastal settlement of Vellmar.",
  );
  if (options.sibling === true) {
    const sibling = await record(
      fixture,
      "ev-w36-sibling",
      "Dossier QX-41 records a chancery filing.",
    );
    addMention(fixture, sibling, "ent_vellmar", "Vellmar", "Dossier QX-41.");
  }
  if (options.drifted === true) {
    // Sibling-entity passages that match the round's generic relation words but
    // never the anchor surface, so the round's lexical head genuinely drifts.
    await record(
      fixture,
      "ev-w36-drift",
      "Registry succession record of the Anselm estate filed with the chancery.",
    );
    await record(
      fixture,
      "ev-w36-drift-other",
      "Registry succession record of the Bertram estate filed with the chancery.",
    );
    // A *new* drifted head for the round: it matches the round's relation words
    // in full but never names the anchor.
    await record(
      fixture,
      "ev-w36-drift-head",
      "Chancery roll of the northern court.",
    );
    // The anchor-grounded passage: it names the anchor but only matches one of
    // the round's tokens, so the lexical head sits well above it and it carries
    // no hop layer of its own — only the gate can hand it the round's verified
    // hop slot.
    if (options.grounded !== false) {
      await record(
        fixture,
        "ev-w36-grounded",
        "Calibration northern register.",
      );
    }
  }
  return { fixture, decomposer, corpus };
}

const HEAVY_BASE = {
  query: FOUR_HOP_QUERY,
  k: 5,
  useDecomposer: true,
  ablation: { confidenceRouter: false },
} as const;

const HEAVY_SUB_QUERIES = [
  "film scored by Person Y",
  "film score ledger archived",
  "film score record premiere",
  "film score ledger note",
  "film score archive record",
  "film score ledger entry",
];

// ---------------------------------------------------------------------------
// 36D1 — EviReform residual hop + one-step shared-entity propagation
// ---------------------------------------------------------------------------

describe("Wave 36D1: residual hop and one-step shared-entity propagation", () => {
  test("every Heavy round 2+ carries the residual-only instruction", async () => {
    const on = await buildHeavyRun("scope:w36-d1-on", HEAVY_DEEP_ROUNDS, {
      sibling: true,
    });
    const off = await buildHeavyRun("scope:w36-d1-off", HEAVY_DEEP_ROUNDS, {
      sibling: true,
    });
    try {
      const withResidual = await on.fixture.engine.recall({
        ...HEAVY_BASE,
        scopeId: on.fixture.scopeId,
        // Wave 37-2: the 36D1 residual hop is opt-in (it regressed the live
        // Wave 36 mixed snapshot), so the lever itself is switched on here.
        ablation: { residualHop: true },
      });
      expect(withResidual.stats.router?.policy).toBe("deep_mediated");
      expect(withResidual.stats.router?.rounds).toBeGreaterThanOrEqual(2);
      // Every evidence-conditioned round from the second on is handed the
      // residual block: established facts, covered entities, a ban on
      // re-querying them and a two-query budget.
      expect(on.decomposer.followUps.length).toBeGreaterThanOrEqual(1);
      for (const [index, round] of on.decomposer.followUps.entries()) {
        const prompt = round.snippets.join("\n");
        expect(prompt).toContain("Residual hop");
        expect(prompt).toContain(`planner round ${index + 2}`);
        expect(prompt).toContain("Never re-query an established fact");
        expect(prompt).toContain("already verified");
        expect(prompt).toContain("at most 2 queries");
      }

      const withoutResidual = await off.fixture.engine.recall({
        ...HEAVY_BASE,
        scopeId: off.fixture.scopeId,
        ablation: { confidenceRouter: false, residualHop: false },
      });
      // No extra model call: the residual planning is prompt shaping.
      expect(withoutResidual.stats.router?.llmCalls).toBe(
        withResidual.stats.router?.llmCalls,
      );
      for (const round of off.decomposer.followUps) {
        expect(round.snippets.join("\n")).not.toContain("Residual hop");
      }
      expect(ids(withoutResidual)).toContain(off.corpus.hop2);
      // The shared-entity sibling is inside the window the residual leg lifted.
      expect(ids(withResidual)).toContain("ev-w36-sibling");
    } finally {
      on.fixture.engine.close();
      off.fixture.engine.close();
    }
  });

  test("the wired L1 fusion + one-step propagation lift a hidden shared-entity sibling", () => {
    // Exactly the engine's parameters: each residual list is L1-normalised
    // separately and fused at `beta = 0.5`; one propagation step at
    // `damping = 0.25` with a `200`-neighbour hub ceiling.
    const baseScores = new Map<string, number>([
      ["hop1", 0.9],
      ["hop2", 0.8],
      ["sibling", 0],
    ]);
    const residualList = new Map<string, number>([
      ["hidden", 0.6],
      ["hop1", 0.2],
    ]);
    const residualRanks = combineL1NormalizedSignals({
      baseScores,
      residualScoreLists: [residualList],
      beta: 0.5,
    }).rankedIds;
    const baseOnlyRanks = combineL1NormalizedSignals({
      baseScores,
      residualScoreLists: [],
      beta: 0.5,
    }).rankedIds;
    // The residual list lifts `hidden` (which the base ranking never read)
    // above a base candidate; with no residual it is simply absent.
    expect(baseOnlyRanks).not.toContain("hidden");
    expect(residualRanks).toContain("hidden");
    expect(residualRanks.indexOf("hidden")).toBeLessThan(residualRanks.indexOf("hop2"));

    const entityToEvidence = new Map<string, string[]>([
      ["ent_verified_anchor", ["hop2", "sibling"]],
    ]);
    const propagated = propagateOneStepSharedEntity({
      scores: baseScores,
      entityToEvidence,
      damping: 0.25,
      maxNeighborsPerEntity: 200,
    });
    // The sibling shares the *verified* anchor entity, so one step lifts it
    // (rank 0 of the promoted list) even though it had no reading of its own.
    expect(propagated.promotedIds).toContain("sibling");
    expect(propagated.scores.get("sibling") ?? 0).toBeGreaterThan(0);

    const noSharing = propagateOneStepSharedEntity({
      scores: baseScores,
      entityToEvidence: new Map([["ent_unrelated", ["hop1", "hop2"]]]),
      damping: 0.25,
      maxNeighborsPerEntity: 200,
    });
    expect(noSharing.promotedIds).not.toContain("sibling");
    // No damping, no lift.
    const noDamping = propagateOneStepSharedEntity({
      scores: baseScores,
      entityToEvidence,
      damping: 0,
      maxNeighborsPerEntity: 200,
    });
    expect(noDamping.promotedIds).not.toContain("sibling");
    // A hub entity above the ceiling is topical co-occurrence, not evidence.
    const hub = propagateOneStepSharedEntity({
      scores: baseScores,
      entityToEvidence: new Map([
        ["ent_hub", ["hop1", "sibling", "a", "b", "c", "d"]],
      ]),
      damping: 0.25,
      maxNeighborsPerEntity: 5,
    });
    expect(hub.promotedIds).not.toContain("sibling");
    expect(hub.skippedHubEntities).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 36D2 — GroundRAG typed anchor binding
// ---------------------------------------------------------------------------

describe("Wave 36D2: GroundRAG typed anchor binding", () => {
  test("a drifted head is demoted behind the anchor-grounded passage without an extra LLM call", async () => {
    // Round 2 names the anchor `calibration` plus relation words that a *new*
    // sibling passage matches in full ("chancery roll of the northern court").
    // The anchor-grounded passage matches only two of the round's tokens, so it
    // ranks behind the drifted head and carries no hop layer of its own: only
    // the gate can hand it the round's verified-hop slot.
    const perRound = [
      ["calibration chancery roll of the northern court"],
      ["Mistralmoor"],
    ];
    const on = await buildHeavyRun("scope:w36-d2-on", perRound, { drifted: true });
    const off = await buildHeavyRun("scope:w36-d2-off", perRound, { drifted: true });
    try {
      const bound = await on.fixture.engine.recall({
        ...HEAVY_BASE,
        scopeId: on.fixture.scopeId,
        // Wave 37-2: the 36D2 anchor binding is opt-in, so the lever is
        // switched on for the bound run (the 36D1 residual prompt is opt-in as
        // well and is exercised here independently of the binding gate).
        ablation: { anchorBinding: true, residualHop: true },
      });
      expect(bound.stats.router?.policy).toBe("deep_mediated");
      expect(bound.stats.router?.rounds).toBeGreaterThanOrEqual(2);
      // The anchor-grounded passage is the round's verified hop, so the next
      // round reads it as an established fact and it claims a deep-window slot.
      expect(on.decomposer.followUps.length).toBeGreaterThanOrEqual(2);
      const boundRoundThree = on.decomposer.followUps[1]?.snippets.join("\n") ?? "";
      expect(boundRoundThree).toContain("Residual hop");
      expect(boundRoundThree).toContain("already verified");
      expect(boundRoundThree).toContain("Calibration northern register");
      expect(ids(bound)).toContain("ev-w36-grounded");

      const unbound = await off.fixture.engine.recall({
        ...HEAVY_BASE,
        scopeId: off.fixture.scopeId,
        ablation: { confidenceRouter: false, anchorBinding: false, residualHop: true },
      });
      // Zero-LLM repair: the gate spends no extra model call and no extra round.
      expect(unbound.stats.router?.llmCalls).toBe(bound.stats.router?.llmCalls);
      expect(unbound.stats.router?.rounds).toBe(bound.stats.router?.rounds);
      // Without the gate the drifted head stays the round's head: the anchored
      // passage is never an established fact and never claims a window slot.
      const plainRoundThree = off.decomposer.followUps[1]?.snippets.join("\n") ?? "";
      expect(plainRoundThree).toContain("Residual hop");
      expect(plainRoundThree).not.toContain("Calibration northern register");
      expect(ids(unbound)).not.toContain("ev-w36-grounded");
      expect(ids(unbound)).not.toEqual(ids(bound));
    } finally {
      on.fixture.engine.close();
      off.fixture.engine.close();
    }
  });

  test("an all-drifted round stamps no passage as the verified hop", async () => {
    // The round's head drifts AND no candidate grounds the anchor: the gate must
    // stamp nothing. `reordered[0]` is then a *drifted* FTS passage, and
    // promoting it would be exactly the sibling-entity drift the gate exists to
    // stop (it would enter `cumulativeVerifiedHopIds` / `hopLayerById` and be
    // read as an established fact by the next round).
    const on = await buildHeavyRun(
      "scope:w36-d2-all-drift",
      [["calibration chancery roll of the northern court"], ["Mistralmoor"]],
      { drifted: true, grounded: false },
    );
    try {
      const response = await on.fixture.engine.recall({
        ...HEAVY_BASE,
        scopeId: on.fixture.scopeId,
        // Wave 37-2: 36D2 (binding) and 36D1 (residual prompt) are opt-in.
        ablation: { anchorBinding: true, residualHop: true },
      });
      expect(response.stats.router?.policy).toBe("deep_mediated");
      // Rounds 2 and 3 ran, so the binding had a drifted head to test and the
      // next round's established facts really exist.
      expect(on.decomposer.followUps.length).toBeGreaterThanOrEqual(2);
      const roundThree = on.decomposer.followUps[1]?.snippets.join("\n") ?? "";
      expect(roundThree).toContain("Residual hop");
      expect(roundThree).toContain("Established facts");
      // The drifted head never becomes a verified hop, so it is never carried as
      // an established fact into the next round.
      expect(roundThree).not.toContain("Chancery roll of the northern court");
      expect(response.items.length).toBeGreaterThan(0);
    } finally {
      on.fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 36D3 — SetR coverage-aware hop-window completion
// ---------------------------------------------------------------------------

describe("Wave 36D3: coverage-aware hop window", () => {
  test("rank 0 stays pinned and a verified Hop 4 at rank 6 moves into the top 5", () => {
    interface Slot {
      id: string;
      layer?: number;
    }
    // The engine's eight-candidate narrow deep window: the anchor at rank 0,
    // hop-1 siblings and a hop-2 filler, the verified Hop-3 and the verified
    // Hop-4 at rank 6, and a tail candidate.
    const pool: Slot[] = [
      { id: "anchor", layer: 1 },
      { id: "hop1-a", layer: 1 },
      { id: "hop1-b", layer: 1 },
      { id: "hop2", layer: 2 },
      { id: "hop1-c", layer: 1 },
      { id: "hop3", layer: 3 },
      { id: "hop4", layer: 4 },
      { id: "tail" },
    ];
    // The engine's EXACT score scale (see `coverageWindowScores`).
    const windowScoreById = coverageWindowScores(pool);
    const result = selectCoverageAwareHopWindow({
      candidates: pool,
      scoreOf: (candidate) => windowScoreById.get(candidate.id) ?? 0,
      verifiedLayersOf: (candidate) => (candidate.layer !== undefined ? [candidate.layer] : []),
      requiredLayers: new Set([1, 2, 3, 4]),
      slots: 5,
      coverageWeight: 1.5,
      pinRankZero: true,
    });
    // Rank 0 is strictly pinned.
    expect(result.selectedIds[0]).toBe("anchor");
    // The verified Hop-4 passage behind five higher-ranked candidates is
    // promoted into the five-slot window, and it clears the coverage boost at
    // four required layers.
    expect(windowScoreById.get("hop4")).toBeCloseTo(0.4, 12);
    expect(result.selectedIds).toContain("hop4");
    expect(result.selectedIds.indexOf("hop4")).toBeGreaterThan(0);
    expect(result.selectedIds.indexOf("hop4")).toBeLessThan(5);
    expect(result.coveredLayers).toEqual([1, 2, 3, 4]);
    expect(result.missingLayers).toEqual([]);
    expect(result.promotedIds).not.toContain("anchor");
    // Strictly a permutation of the input.
    expect([...result.order.map((slot) => slot.id)].sort()).toEqual(
      [...pool.map((slot) => slot.id)].sort(),
    );
    // The scale is rank-shaped: strictly decreasing, in (0, 1], tail at 0.
    const ranked = pool.map((slot) => windowScoreById.get(slot.id) ?? Number.NaN);
    for (let index = 1; index < ranked.length; index += 1) {
      expect(ranked[index] as number).toBeLessThanOrEqual(ranked[index - 1] as number);
    }
    expect(ranked[0]).toBe(1);
    expect(ranked[ranked.length - 1]).toBe(0);
  });

  test("the engine's deep window reorders under the lever while keeping rank 0", async () => {
    const on = await buildHeavyRun("scope:w36-d3-on", HEAVY_DEEP_ROUNDS);
    const off = await buildHeavyRun("scope:w36-d3-off", HEAVY_DEEP_ROUNDS);
    try {
      // Six extra lexical head passages push the verified deep hops behind the
      // five-slot cut, which is the shape the completion exists for.
      for (const run of [on, off]) {
        for (let index = 0; index < 6; index += 1) {
          await record(
            run.fixture,
            `ev-w36-extra-${index}`,
            `Directed film premiere record ${index} of Person Y.`,
          );
        }
      }
      const withWindow = await on.fixture.engine.recall({
        ...HEAVY_BASE,
        scopeId: on.fixture.scopeId,
        // Wave 37-2: the 36D3 coverage-aware window is opt-in; the default is
        // the proven `reserveHopLayerSlots` per-layer reservation.
        ablation: { coverageWindow: true },
      });
      const withoutWindow = await off.fixture.engine.recall({
        ...HEAVY_BASE,
        scopeId: off.fixture.scopeId,
        ablation: { confidenceRouter: false, coverageWindow: false },
      });
      expect(ids(withWindow)).toHaveLength(5);
      expect(ids(withoutWindow)).toHaveLength(5);
      // Both windows keep the anchor at rank 0 …
      expect(ids(withWindow)[0]).toBe(on.corpus.anchor);
      expect(ids(withoutWindow)[0]).toBe(off.corpus.anchor);
      // … and both keep the verified deep hops (the completion must not be
      // weaker than the per-layer reservation it replaces) …
      expect(ids(withWindow)).toContain(on.corpus.hop4);
      expect(ids(withWindow)).toContain(on.corpus.hop2);
      expect(ids(withoutWindow)).toContain(off.corpus.hop4);
      // … but the completion places them differently (the lever is live).
      expect(ids(withWindow)).not.toEqual(ids(withoutWindow));
    } finally {
      on.fixture.engine.close();
      off.fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 36D5 — per-arm max-min (leximin) comparative window
// ---------------------------------------------------------------------------

describe("Wave 36D5: per-arm max-min comparative fairness", () => {
  test("an arm-starved comparative pool is balanced in the top 8", () => {
    interface PoolDoc {
      id: string;
      arm: number;
    }
    // The Wave 35 comparative dump: six Arm-0 passages ahead of every Arm-1
    // passage, then the Arm-1 evidence the answer needs.
    const pool: PoolDoc[] = [
      { id: "arm0-0", arm: 0 },
      { id: "arm0-1", arm: 0 },
      { id: "arm0-2", arm: 0 },
      { id: "arm0-3", arm: 0 },
      { id: "arm0-4", arm: 0 },
      { id: "arm0-5", arm: 0 },
      { id: "arm0-6", arm: 0 },
      { id: "arm0-7", arm: 0 },
      { id: "arm1-0", arm: 1 },
      { id: "arm1-1", arm: 1 },
      { id: "arm0-8", arm: 0 },
      { id: "arm0-9", arm: 0 },
    ];
    const fair = selectComparativeFairWindow({
      candidates: pool,
      armsOf: (candidate) => [candidate.arm],
      slots: 8,
      maxFairPerArm: Math.floor(8 / 2),
    });
    const windowIds = fair.order.slice(0, 8).map((candidate) => candidate.id);
    const arm1InWindow = windowIds.filter((id) => id.startsWith("arm1")).length;
    // Leximin spends its floor on the starved arm …
    expect(arm1InWindow).toBe(2);
    expect(fair.balanced).toBe(true);
    expect(fair.starvedArms).toEqual([]);
    expect(fair.armCounts[0]).toBeGreaterThan(0);
    expect(fair.armCounts[1]).toBe(2);
    // … the plain prefix keeps every Arm-1 passage out of the window.
    const plainPrefix = pool.slice(0, 8).map((candidate) => candidate.id);
    expect(plainPrefix.filter((id) => id.startsWith("arm1"))).toHaveLength(0);
    // Strictly a permutation: no id invented, dropped or duplicated.
    expect([...fair.order.map((candidate) => candidate.id)].sort()).toEqual(
      [...pool.map((candidate) => candidate.id)].sort(),
    );
    expect(fair.order).toHaveLength(pool.length);
  });

  test("the engine keeps both arms of a comparative dual run and stays permutation-only", async () => {
    const query =
      "Compare the arm zero Aurora reactor and the arm one Borealis grid on northern grid supply?";
    const fixture = setup("scope:w36-d5-engine", {
      queryDecomposer: new EmptyDecomposer(),
    });
    try {
      const armZero: string[] = [];
      for (let index = 0; index < 10; index += 1) {
        armZero.push(
          await record(
            fixture,
            `ev-a5-arm0-${index}`,
            `Aurora reactor northern grid supply note ${index} arm zero capacity.`,
          ),
        );
      }
      const armOne: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        armOne.push(
          await record(fixture, `ev-a5-arm1-${index}`, `Borealis grid note ${index}.`),
        );
      }
      for (let index = 0; index < 4; index += 1) {
        await record(fixture, `ev-a5-filler-${index}`, `filler ${index} archive entry.`);
      }
      const base = {
        scopeId: fixture.scopeId,
        query,
        k: 8,
        maxTokens: 100_000,
        useDecomposer: true,
        // Wave 37-2: the 36D5 leximin window is opt-in.
        ablation: { confidenceRouter: false, comparativeFairness: true },
      };
      const fair = await fixture.engine.recall(base);
      expect(fair.stats.router?.policy).toBe("comparative_dual");
      const fairIds = ids(fair);
      // Both arms hold a slot in the window the caller reads.
      expect(fairIds.some((id) => armZero.includes(id))).toBe(true);
      expect(fairIds.some((id) => armOne.includes(id))).toBe(true);

      const plain = await fixture.engine.recall({
        ...base,
        ablation: { confidenceRouter: false, comparativeFairness: false },
      });
      // Permutation-only: the lever never invents, drops or duplicates an id.
      expect([...ids(plain)].sort()).toEqual([...fairIds].sort());
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 36D4 — GlobalRAG on-topic facet / theme cluster coverage
// ---------------------------------------------------------------------------

describe("Wave 36D4: on-topic cluster coverage", () => {
  test("an uncovered on-topic theme is promoted while an off-domain cluster is rejected", () => {
    interface ThemeDoc {
      id: string;
      clusters: string[];
      onTopic: number;
    }
    const pool: ThemeDoc[] = [
      { id: "head", clusters: ["grid"], onTopic: 1 },
      { id: "grid-a", clusters: ["grid"], onTopic: 0.95 },
      { id: "grid-b", clusters: ["grid"], onTopic: 0.9 },
      { id: "archive-filler", clusters: ["archive"], onTopic: 0.8 },
      { id: "orbital-filler", clusters: ["orbital"], onTopic: 0.7 },
      { id: "theme-b", clusters: ["substation"], onTopic: 0.6 },
      // Off-domain but *unique* theme: novelty alone would promote it.
      { id: "off-domain", clusters: ["glacier"], onTopic: 0.2 },
      { id: "tail", clusters: ["grid"], onTopic: 0.5 },
    ];
    const coverage = selectPredicateClusterCoverage({
      candidates: pool,
      clustersOf: (candidate) => candidate.clusters,
      onTopicScoreOf: (candidate) => candidate.onTopic,
      minOnTopicScore: 0.35,
      slots: 8,
      pinTop: 1,
    });
    // Rank 0 is pinned, the uncovered on-topic theme earns a slot …
    expect(coverage.pinnedIds).toEqual(["head"]);
    expect(coverage.selectedIds.slice(0, 8)).toContain("theme-b");
    expect(coverage.coveredClusters).toContain("substation");
    // … and the low-relevance off-domain document is hard-gated: it can fill a
    // spare slot but never promote by its unique cluster.
    expect(coverage.offTopicRejectedIds).toContain("off-domain");
    expect(coverage.selectedIds.indexOf("theme-b")).toBeLessThan(
      pool.findIndex((candidate) => candidate.id === "theme-b"),
    );
    expect([...coverage.order.map((candidate) => candidate.id)].sort()).toEqual(
      [...pool.map((candidate) => candidate.id)].sort(),
    );
  });

  test("the engine's global_synthesis window promotes an on-topic theme under the lever", async () => {
    const fixture = setup("scope:w36-d4-engine", {
      embedder: new ThemeEmbedder(),
      queryDecomposer: new EmptyDecomposer(),
    });
    try {
      const alpha: string[] = [];
      for (let index = 0; index < 4; index += 1) {
        alpha.push(
          await record(
            fixture,
            `ev-a6-alpha-${index}`,
            `Theme alpha grid supply note ${index} for the overview.`,
          ),
        );
      }
      for (let index = 0; index < 6; index += 1) {
        await record(fixture, `ev-a6-filler-${index}`, `filler ${index} overview archive.`);
      }
      const beta = await record(
        fixture,
        "ev-a6-beta",
        "Theme beta orbital theme note for the overview.",
      );
      const offDomain = await record(fixture, "ev-a6-off", "Off domain archive record.");
      const probe = fixture.engine as unknown as {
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
      };
      const addClusterMention = (evidenceId: string, entityId: string, surface: string): void => {
        probe.enrichmentStore.upsertSubjectMentions(fixture.scopeId, evidenceId, [
          {
            sentenceIndex: 0,
            startOffset: 0,
            endOffset: surface.length,
            entityId,
            surface,
            mentionClass: "primary",
            sentenceText: surface,
          },
        ]);
      };
      for (const id of alpha) addClusterMention(id, "ent_alpha", "Alpha");
      addClusterMention(beta, "ent_beta", "Beta");
      addClusterMention(offDomain, "ent_off", "Off");

      const query = "What are the main themes across all documents about the grid overview?";
      const base = {
        scopeId: fixture.scopeId,
        query,
        k: 8,
        maxTokens: 100_000,
        useDecomposer: true,
        // Wave 37-2: the 36D4 on-topic cluster coverage is opt-in.
        ablation: { confidenceRouter: false, predicateScan: true },
      };
      const withScan = await fixture.engine.recall(base);
      expect(withScan.stats.router?.policy).toBe("global_synthesis");
      const withoutScan = await fixture.engine.recall({
        ...base,
        ablation: { confidenceRouter: false, predicateScan: false },
      });
      const withIds = ids(withScan);
      const withoutIds = ids(withoutScan);
      expect(withIds).toContain(beta);
      expect(withoutIds).toContain(beta);
      // The uncovered on-topic theme is promoted ahead of the score fillers …
      expect(withIds.indexOf(beta)).toBeLessThan(withoutIds.indexOf(beta));
      // … while the low-relevance off-domain document never enters the window.
      expect(withIds).not.toContain(offDomain);
      expect(withoutIds).not.toContain(offDomain);
      // Permutation-only over the same candidate set.
      expect([...withIds].sort()).toEqual([...withoutIds].sort());
    } finally {
      fixture.engine.close();
    }
  });
});
