/**
 * Wave 35-4 — engine wiring for the Tier A/B/C lifts and the Tier D separation
 * levers, plus the two Wave 34 empirical cleanups the live ablation proved.
 *
 * Every test drives `engine.recall(...)` (or the exact private leg it wires) and
 * measures one lever against its own `ablation` opt-out, so a lever that is
 * silently inert fails here:
 *
 *  1. `35A-1` — selective BM25 drops high-DF noise from the broad OR pass while
 *     the strict AND pass is untouched; gated RM3 expands a low-coverage query
 *     and stays closed on an entity-anchored one.
 *  2. `35A-2` — eight-bucket temporal coverage spreads a multi-date window and
 *     the aspect-covered dedup / noisy-OR novelty terms stay calibrated-only.
 *  3. `35A-3` — the zero-call dense PRF centroid finds a paraphrased multi-hop
 *     gold the raw query misses, with zero embedder round-trips.
 *  4. `35A-4` — LinearRAG mention activation discovers the unseen hop-2 entity
 *     bridge.
 *  5. `35B-1` — Heavy Mode always runs the dense sub-query arms (a one-hit FTS
 *     distractor can no longer block Hop-3/Hop-4), carries the cumulative
 *     verified chain into the late-round snippets, and reserves hop layers only
 *     for verified hits.
 *  6. `35B-2` — the common-neighbor `R_G` repair fills the missing Hop 3 with
 *     zero extra LLM calls.
 *  7. `35B-1` (PathRAG) — a depth-3 flow path terminal is promoted into the
 *     chain leg.
 *  8. `35B-3` — GBR grounds a rare (`df = 2`) bridge entity into Heavy Mode.
 *  9. `35B-4` — the aspect×entity matrix and the change-point timeline are
 *     permutation-only over the head window.
 * 10. Wave 35 dedup — the default `0.93` threshold fires on `isGlobalQuery`
 *     only, so a multi-hop window keeps its supporting passages.
 */

import { describe, expect, test } from "bun:test";

import {
  computeSetFragmentation,
  CortexEngine,
  decomposeQuery,
  generateKeypair,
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
  engine.createScope({ id: scopeId, name: `wave35 ${scopeId}`, kind: "team" }, human);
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

// ---------------------------------------------------------------------------
// 35A-1 — selective BM25 (broad OR) and gated RM3
// ---------------------------------------------------------------------------

/**
 * Everything embeds away from the query: any text ending in `?` is the query
 * direction, every document is orthogonal to it. The lexical legs are then the
 * only retrieval arms in the fixture, so a test measures FTS wiring and nothing
 * else.
 */
class OrthogonalEmbedder implements Embedder {
  readonly id = "test-wave35-orthogonal@2";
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

interface FtsLegProbe {
  ftsLeg(
    table: "evidence_fts" | "belief_fts",
    scopeId: string,
    tokens: string[],
    contentFor: (id: string) => string | null,
    idfWeights?: Map<string, number>,
    multilingualExtras?: readonly string[],
    selective?: { totalDocs: number },
  ): Array<{ id: string; score: number }>;
}

describe("Wave 35A-1: selective BM25 + gated RM3", () => {
  test("selective BM25 drops high-DF tokens from the broad OR pass only", async () => {
    const fixture = setup("scope:w35-a1-selective", { embedder: new OrthogonalEmbedder() });
    try {
      // Fifty-two documents carry only the ubiquitous framing tokens (`xa`,
      // `xb`, `xc`, `xd` — df share 52/54 = 0.96, far above the 0.45 drop
      // threshold). Two documents carry the discriminative `delta`/`zebra`.
      for (let index = 0; index < 52; index += 1) {
        await record(
          fixture,
          `ev-a1-noise${index}`,
          `xa xb xc xd framing note number ${index}.`,
        );
      }
      const gold = await record(fixture, "ev-a1-gold", "delta zebra marker passage.");
      await record(fixture, "ev-a1-other", "delta secondary marker passage.");

      const probe = fixture.engine as unknown as FtsLegProbe;
      const tokens = ["xa", "xb", "xc", "xd", "delta", "zebra"];
      const contentFor = (id: string): string | null =>
        fixture.engine.db
          .prepare("SELECT content FROM evidence WHERE id = ?")
          .get<{ content: string | null }>(id)?.content ?? null;

      const selective = probe.ftsLeg(
        "evidence_fts",
        fixture.scopeId,
        tokens,
        contentFor,
        undefined,
        [],
        { totalDocs: 54 },
      );
      const broad = probe.ftsLeg(
        "evidence_fts",
        fixture.scopeId,
        tokens,
        contentFor,
        undefined,
        [],
      );

      // Selective: the broad OR pass is `delta OR zebra`, so a passage that
      // only carries the ubiquitous framing words is unreachable.
      expect(selective.map((hit) => hit.id)).toContain(gold);
      expect(selective.some((hit) => hit.id.startsWith("ev-a1-noise"))).toBe(false);
      // Unselective: the ubiquitous tokens are still OR-ed in, so the framing
      // passages join the leg and can crowd the head.
      expect(broad.some((hit) => hit.id.startsWith("ev-a1-noise"))).toBe(true);

      // The wired recall reaches the discriminative passage on Tier C too —
      // Wave 36 pruned the selective pass to opt-in, so the lever must be asked
      // for explicitly (`ablation: { selectiveBm25: true }`).
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "xa xb xc xd delta zebra?",
        k: 5,
        ablation: { selectiveBm25: true },
      });
      expect(response.status).toBe("ok");
      expect(ids(response)).toContain(gold);
    } finally {
      fixture.engine.close();
    }
  });

  test("gated RM3 expands a low-coverage query and stays closed on an entity anchor", async () => {
    const fixture = setup("scope:w35-a1-rm3", { embedder: new OrthogonalEmbedder() });
    try {
      // The query is six tokens. The lexical head covers three of them
      // (coverage1 = 0.5 < 0.55), so the RM3 gate opens; the shared term
      // `threshold` appears in exactly three documents (df share 0.3, inside the
      // relevance model's band) and is absent from the query, so it is a legal
      // expansion term. The gold passage shares only `threshold` with the head.
      await record(fixture, "ev-a1-head-a", "vendor support escalation threshold note.");
      await record(fixture, "ev-a1-head-b", "support policy threshold checklist.");
      await record(fixture, "ev-a1-head-c", "vendor cap threshold review.");
      const expanded = await record(
        fixture,
        "ev-a1-expanded",
        "threshold ruling applies to the disputed clause.",
      );
      for (let index = 0; index < 8; index += 1) {
        await record(fixture, `ev-a1-filler${index}`, `unrelated archive entry ${index}.`);
      }
      const query = "vendor support cap escalation policy window?";

      // `minRelevance` is lowered so the additive PRF leg (weight 0.35) is
      // observable on its own: at the 0.01 default it would sit just below the
      // abstention floor, which is the correct production behaviour.
      // Wave 36 pruned RM3 to opt-in: absent means the arm never runs.
      const withPrf = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 10,
        minRelevance: 0.004,
        ablation: { rm3Prf: true },
      });
      expect(ids(withPrf)).toContain(expanded);
      const withoutPrf = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 10,
        minRelevance: 0.004,
        ablation: { rm3Prf: false },
      });
      expect(ids(withoutPrf)).not.toContain(expanded);

      // Entity-anchored variant: the same corpus, but the query now names a
      // curated entity the scope holds, which closes the `matched_entity` gate.
      const bootstrap = await record(
        fixture,
        "ev-a1-entity-bootstrap",
        "Ontology bootstrap note recording the scope entity.",
      );
      await fixture.engine.assertBelief(
        {
          scopeId: fixture.scopeId,
          kind: "entity",
          claimKey: "entity#zephyrstone_labs",
          content: "Zephyrstone Labs is a known entity in this scope.",
          derivedFrom: [bootstrap],
          entities: [{ name: "Zephyrstone Labs", kind: "org" }],
        },
        fixture.human,
      );
      const anchorProbe = fixture.engine as unknown as {
        matchQueryEntities(
          scopeId: string,
          normalizedQuery: string,
          tokens: string[],
          fastEvidenceOnly: boolean,
        ): Array<{ id: string }>;
      };
      const anchoredQuery = "Zephyrstone Labs support cap escalation policy window?";
      expect(
        anchorProbe.matchQueryEntities(
          fixture.scopeId,
          normalize(anchoredQuery).replace(/[^\p{L}\p{N} ]+/gu, " ").trim(),
          ["zephyrstone", "labs", "support", "cap", "escalation", "policy", "window"],
          false,
        ).length,
      ).toBeGreaterThan(0);
      const anchored = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: anchoredQuery,
        k: 10,
        minRelevance: 0.004,
        ablation: { rm3Prf: true },
      });
      expect(ids(anchored)).not.toContain(expanded);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 35A-2 — temporal window coverage
// ---------------------------------------------------------------------------

/**
 * Keyed calibrated embedder: the query is the first axis, "fresh" passages sit
 * at cosine 0.9 and "stale" ones at 0.6 (both above the 0.5 floor). Score order
 * therefore prefers every fresh passage over every stale one, which is exactly
 * the window the eight-bucket temporal selector has to widen.
 */
class RecencyEmbedder implements Embedder {
  readonly id = "test-wave35-recency@3";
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

describe("Wave 35A-2: eight-bucket temporal window coverage", () => {
  test("a multi-date temporal window spreads across the timeline", async () => {
    const fixture = setup("scope:w35-a2-temporal", { embedder: new RecencyEmbedder() });
    try {
      const fresh: string[] = [];
      const dates = ["2024-01-05", "2024-02-11", "2024-03-19", "2024-04-02", "2024-05-21", "2024-06-30"];
      for (const [index, date] of dates.entries()) {
        fresh.push(
          await record(
            fixture,
            `ev-a2-fresh${index}`,
            `${date} — fresh vendor support cap note ${index}.`,
          ),
        );
      }
      // Two stale slices at the beginning of the timeline: without bucketing
      // the six fresh passages fill a k=6 window and neither is returned.
      const oldest = await record(
        fixture,
        "ev-a2-stale-oldest",
        "2017-03-04 — stale vendor support cap note from the first contract.",
      );
      const staleMid = await record(
        fixture,
        "ev-a2-stale-mid",
        "2019-08-09 — stale vendor support cap note from the renewal.",
      );
      const query = "What is the current vendor support cap?";

      // Wave 36 pruned the temporal buckets to opt-in.
      const windowed = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 6,
        ablation: { timeBuckets: true },
      });
      expect(windowed.status).toBe("ok");
      const windowedIds = ids(windowed);
      // The bucket-covered prefix pins one passage per date slice, so the
      // oldest slice is inside the window instead of eight fresh paraphrases.
      expect(windowedIds).toContain(oldest);
      expect(windowedIds.filter((id) => fresh.includes(id)).length).toBeGreaterThan(0);

      const plain = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 6,
        ablation: { timeBuckets: false },
      });
      expect(ids(plain)).not.toContain(oldest);
      expect(ids(plain)).not.toContain(staleMid);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 35A-3 — zero-call dense PRF centroid
// ---------------------------------------------------------------------------

/**
 * The query is the first axis. The three head documents sit at cosine 0.9; the
 * paraphrased multi-hop gold sits at raw cosine 0.45 — *below* the 0.5 pool
 * floor, so the raw dense leg never sees it. The centroid blend moves the query
 * toward the head's shared direction and lifts the gold to ~0.57, i.e. inside
 * the pool.
 */
class DensePrfEmbedder implements Embedder {
  readonly id = "test-wave35-denseprf@2";
  readonly dim = 2;
  readonly minCosine = 0.5;
  /** Query-side embedder calls: the centroid arm must add none. */
  embedCalls = 0;

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    if (key.endsWith("?")) {
      vector[0] = 1;
      return vector;
    }
    if (key.includes("head note")) {
      vector[0] = 0.9;
      vector[1] = Math.sqrt(1 - 0.9 * 0.9);
      return vector;
    }
    if (key.includes("paraphrased hop")) {
      vector[0] = 0.45;
      vector[1] = Math.sqrt(1 - 0.45 * 0.45);
      return vector;
    }
    vector[1] = 1;
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }

  async embedQuery(text: string): Promise<Float32Array> {
    this.embedCalls += 1;
    return this.embedSync(text);
  }
}

describe("Wave 35A-3: zero-call dense PRF centroid", () => {
  test("the blended centroid finds a paraphrased hop the raw query misses", async () => {
    const embedder = new DensePrfEmbedder();
    const fixture = setup("scope:w35-a3-denseprf", { embedder });
    try {
      // Five head documents keep the two-stage dense fallback (which re-scans
      // at 0.36 when fewer than four hits clear the floor) out of the fixture,
      // so the paraphrased hop really is outside the raw pool.
      for (let index = 0; index < 5; index += 1) {
        await record(fixture, `ev-a3-head${index}`, `head note ${index} for the ledger.`);
      }
      const gold = await record(
        fixture,
        "ev-a3-gold",
        "paraphrased hop passage with no shared surface.",
      );
      await record(fixture, "ev-a3-filler", "unrelated bureau filing.");

      // A non-simple decomposition is required for the dense PRF arm.
      const query =
        "Who directed the film scored by Person Y and where was that director born?";
      expect(decomposeQuery(query).kind).not.toBe("simple");

      const beforeLifted = embedder.embedCalls;
      const lifted = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 7,
        // The PRF arm is a supporting leg (0.30), so the floor is lowered to
        // make its recall contribution observable on its own.
        minRelevance: 0.004,
      });
      const liftedCalls = embedder.embedCalls - beforeLifted;
      expect(ids(lifted)).toContain(gold);

      const beforeRaw = embedder.embedCalls;
      const raw = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 7,
        minRelevance: 0.004,
        ablation: { densePrf: false },
      });
      const rawCalls = embedder.embedCalls - beforeRaw;
      expect(ids(raw)).not.toContain(gold);
      // Zero extra embedder round-trips: the centroid scan reuses the stored
      // vectors, so both runs pay exactly the same (one) query embedding.
      expect(liftedCalls).toBe(rawCalls);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 35A-4 — LinearRAG mention activation
// ---------------------------------------------------------------------------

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
        normalizedSurface?: string;
        mentionClass: "primary" | "explicit" | "incidental";
        sentenceText: string;
      }>,
    ): number;
  };
}

describe("Wave 35A-4: LinearRAG sentence↔entity bridging", () => {
  test("activation discovers the unseen hop-2 entity bridge", async () => {
    const fixture = setup("scope:w35-a4-trigraph", { embedder: new OrthogonalEmbedder() });
    try {
      const seed = await record(
        fixture,
        "ev-a4-seed",
        "The Northlight vessel delivered the polymer shipment to the depot.",
      );
      const bridge = await record(
        fixture,
        "ev-a4-bridge",
        "Harbour records list the depot clearance under a separate registration.",
      );
      const probe = fixture.engine as unknown as MentionProbe;
      // The seed passage's sentence names the depot entity only incidentally,
      // so it is NOT a seed subject; the bridge passage names it as its
      // primary subject. LinearRAG propagation through the shared sentence is
      // what surfaces the second passage.
      probe.enrichmentStore.upsertSubjectMentions(fixture.scopeId, seed, [
        {
          sentenceIndex: 0,
          startOffset: 0,
          endOffset: 20,
          entityId: "ent_northlight",
          surface: "Northlight",
          mentionClass: "primary",
          sentenceText: "The Northlight vessel delivered the polymer shipment.",
        },
        {
          sentenceIndex: 0,
          startOffset: 21,
          endOffset: 27,
          entityId: "ent_depot",
          surface: "depot",
          mentionClass: "incidental",
          sentenceText: "The Northlight vessel delivered the polymer shipment.",
        },
      ]);
      probe.enrichmentStore.upsertSubjectMentions(fixture.scopeId, bridge, [
        {
          sentenceIndex: 0,
          startOffset: 0,
          endOffset: 6,
          entityId: "ent_depot",
          surface: "Harbour records",
          mentionClass: "primary",
          sentenceText: "Harbour records list the depot clearance.",
        },
      ]);

      const query = "Where did the Northlight vessel deliver the polymer shipment?";
      const activated = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
      });
      expect(ids(activated)).toContain(seed);
      expect(ids(activated)).toContain(bridge);

      const plain = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
        ablation: { trigraph: false },
      });
      expect(ids(plain)).toContain(seed);
      expect(ids(plain)).not.toContain(bridge);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Heavy Mode fixtures (35B-1 / 35B-2 / 35B-3)
// ---------------------------------------------------------------------------

/** Records every follow-up call so a test can inspect the snippets per round. */
class RecordingDecomposer implements QueryDecomposer {
  readonly id = "decomposer:wave35-recording";
  readonly followUps: Array<{ snippets: string[] }> = [];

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

  async followUp(_query: string, snippets: string[]): Promise<string[]> {
    const index = this.followUps.length;
    this.followUps.push({ snippets: [...snippets] });
    return this.perRound[index] ?? [];
  }
}

/**
 * Keyed calibrated embedder for the Heavy Mode fixtures.
 *
 * Queries and documents are separated by the `Embedder.embedQuery` hook, so a
 * *query* and the passage it names can share an axis while an unrelated
 * passage stays orthogonal. Axes: `0` the main question and the round-1 hop
 * arms, `1` `Quartzvale`, `2` `Mistralmoor`, `3` `Zephyrstone`, `4` the
 * background direction, `5` the lexical distractor's own direction.
 *
 * `minCosine = 0.7` is what separates the two dense arms: the follow-up leg of
 * `followUpExpansionHits` filters at the embedder floor (`0.7`) while the Heavy
 * sub-query arm filters at `min(0.7, SUB_QUERY_MIN_COSINE = 0.38)` and promotes
 * at `SUB_QUERY_HEAD_MIN_COSINE = 0.48`. The dark Hop-3 passage therefore sits
 * at cosine `0.6` to the `Quartzvale` arm: invisible to the follow-up leg, in
 * range for the Heavy dense promotion.
 */
class HeavyEmbedder implements Embedder {
  readonly id = "test-wave35-heavy@8";
  readonly dim = 8;
  readonly minCosine = 0.7;

  private static readonly AXIS: Record<string, number> = {
    quartzvale: 1,
    mistralmoor: 2,
    zephyrstone: 3,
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
      // cos 0.9 with the `Quartzvale` arm (rank 0 of that arm) and 0 with the
      // main query: it is the one-hit lexical distractor the round adds.
      vector[1] = 0.9;
      vector[5] = Math.sqrt(1 - 0.9 * 0.9);
      return vector;
    }
    if (key.includes("vellmar")) {
      // Hop-3: cos 0.6 with the `Quartzvale` arm (rank 2, behind the distractor
      // and the known round-1 note) and 0 with the main query.
      vector[1] = 0.6;
      vector[5] = Math.sqrt(1 - 0.6 * 0.6);
      return vector;
    }
    if (key.includes("contingency note")) {
      // A round-1 passage that also ranks above Hop-3 in the `Quartzvale` arm
      // (cos 0.65). It is already in the round-1 `known` set, so it can push
      // Hop-3 past the round-robin head's rank-0/1 depth without ever being
      // promoted again.
      vector[1] = 0.65;
      vector[4] = Math.sqrt(1 - 0.65 * 0.65);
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
    // Every other query (the main question and the round-1 hop arms) reads the
    // round-1 layer direction.
    vector[0] = 1;
    return vector;
  }
}

const FOUR_HOP_QUERY =
  "Who directed the film scored by Person Y and where was that director born?";

async function buildHeavyCorpus(fixture: Fixture): Promise<{
  anchor: string;
  hop2: string;
  hop3: string;
  hop4: string;
  contingency: string;
  distractor: string;
}> {
  // Round-1 layer: six passages the main query and the expansion arm reach.
  const layerOne: string[] = [];
  for (let index = 0; index < 6; index += 1) {
    layerOne.push(
      await record(
        fixture,
        `ev-w35-layer1-${index}`,
        `Person Y film score ledger ${index} was archived after the premiere.`,
      ),
    );
  }
  // Hop-2 gold: what the round-2 sub-query `Zephyrstone` names.
  const hop2 = await record(
    fixture,
    "ev-w35-hop2",
    "Zephyrstone identifies the director of Northlight.",
  );
  // Hop-3 gold: no shared surface with the question or any round's query text
  // (not even `director`/`born`) — only its stored vector is aligned with the
  // `Quartzvale` sub-query, so the Heavy dense arm is the only route to it.
  const hop3 = await record(
    fixture,
    "ev-w35-hop3",
    "The birthplace parish is the coastal settlement of Vellmar.",
  );
  // Hop-4 gold: reached by the sub-query `Mistralmoor`.
  const hop4 = await record(
    fixture,
    "ev-w35-hop4",
    "Mistralmoor identifies the country of that birthplace.",
  );
  // A known round-1 passage that also ranks above Hop-3 in the `Quartzvale`
  // arm: it keeps Hop-3 at arm rank 2, past the round-robin head's depth.
  const contingency = await record(
    fixture,
    "ev-w35-contingency",
    "Person Y film score ledger contingency note.",
  );
  // The round-3 lexical distractor: its text matches **only** the round's
  // follow-up token `Quartzvale`, never the original question or any round-1
  // arm, so it is genuinely unseen when round 3 names `Quartzvale`.
  const distractor = await record(
    fixture,
    "ev-w35-distractor",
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

/** Cosine of two same-length vectors (`0` when a side is unusable). */
function cosine(a: Float32Array | undefined, b: Float32Array | undefined): number {
  if (a === undefined || b === undefined || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += (a[index] ?? 0) * (b[index] ?? 0);
    normA += (a[index] ?? 0) ** 2;
    normB += (b[index] ?? 0) ** 2;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

describe("Wave 35B-1: Heavy Mode dense rounds and cumulative chain", () => {
  test("a one-hit FTS distractor cannot block the dense Hop-3 search", async () => {
    const decomposer = new RecordingDecomposer(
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
    const embedder = new HeavyEmbedder();
    const fixture = setup("scope:w35-b1-dense", {
      embedder,
      queryDecomposer: decomposer,
    });
    try {
      const corpus = await buildHeavyCorpus(fixture);
      // Precondition of the regression: the round's lexical arm really is a
      // **one-hit** distractor. The FTS scan for `Quartzvale` returns the
      // distractor and never Hop-3, so a dense arm that skipped itself on a
      // non-empty `newHits` (the reverted rule) could not reach Hop-3 at all.
      const internals = fixture.engine as unknown as {
        targetedFtsHits(
          scopeId: string,
          required: string[],
          optional: string[],
          limit: number,
          evidenceVisible: Map<string, unknown>,
        ): Array<{ id: string; type: "evidence"; score: number }>;
        loadExactVectors(
          candidates: Array<{ itemType: "evidence"; itemId: string }>,
        ): Map<string, Float32Array>;
      };
      const visible = new Map<string, unknown>();
      for (const row of fixture.engine.db
        .prepare("SELECT id FROM evidence WHERE scope_id = ?")
        .all(fixture.scopeId) as Array<{ id: string }>) {
        visible.set(row.id, row);
      }
      const lexical = internals
        .targetedFtsHits(fixture.scopeId, [], ["quartzvale"], 8, visible)
        .map((hit) => hit.id);
      expect(lexical).toContain(corpus.distractor);
      expect(lexical).not.toContain(corpus.hop3);
      expect(lexical).toHaveLength(1);
      // …and Hop-3 *is* reachable through the stored vector — but only in the
      // band the Heavy sub-query arm reads: at or above its promotion floor
      // (0.48) and below the embedder floor the follow-up leg filters at
      // (0.7). The follow-up leg therefore returns the distractor alone, so a
      // `newHits.length === 0` gate would never run a dense scan here.
      expect(embedder.minCosine).toBe(0.7);
      const subQueryVector = await embedder.embedQuery("Quartzvale");
      const stored = internals.loadExactVectors([
        { itemType: "evidence", itemId: corpus.hop3 },
        { itemType: "evidence", itemId: corpus.distractor },
        { itemType: "evidence", itemId: corpus.contingency },
      ]);
      const hop3Cosine = cosine(subQueryVector, stored.get(`evidence:${corpus.hop3}`));
      expect(hop3Cosine).toBeGreaterThanOrEqual(0.48);
      expect(hop3Cosine).toBeLessThan(embedder.minCosine ?? 1);
      // The known round-1 note sits above Hop-3 in the same arm, which is what
      // keeps Hop-3 past the round-robin head's rank-0/1 depth.
      expect(
        cosine(subQueryVector, stored.get(`evidence:${corpus.contingency}`)),
      ).toBeGreaterThan(hop3Cosine);
      expect(
        cosine(subQueryVector, stored.get(`evidence:${corpus.distractor}`)),
      ).toBeGreaterThanOrEqual(embedder.minCosine ?? 1);
      // The exact `newHits` computation of round 3 (the round's query against
      // the round-1 `known` set): it returns the single unseen distractor, so a
      // `newHits.length === 0` gate skips the dense scan on exactly this round.
      const roundThreeNewHits = await (
        fixture.engine as unknown as {
          followUpExpansionHits(
            scopeId: string,
            queries: readonly string[],
            evidenceVisible: Map<string, unknown>,
            alreadySeen: ReadonlySet<string>,
          ): Promise<Array<{ id: string; type: "evidence"; score: number }>>;
        }
      ).followUpExpansionHits(
        fixture.scopeId,
        ["Quartzvale"],
        visible,
        new Set([corpus.anchor, corpus.hop2, corpus.contingency]),
      );
      expect(roundThreeNewHits.map((hit) => hit.id)).toEqual([corpus.distractor]);

      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: FOUR_HOP_QUERY,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false },
      });
      expect(response.stats.router?.policy).toBe("deep_mediated");
      const reached = ids(response);
      // The round named `Quartzvale`; its FTS arm returned only the distractor,
      // yet Hop-3 (dense-only, lexically unreachable) sits in the top-5 with
      // it. Only the always-dense branch can produce that pair.
      expect(reached).toContain(corpus.distractor);
      expect(reached).toContain(corpus.hop2);
      expect(reached).toContain(corpus.hop3);
      expect(reached).toContain(corpus.hop4);
      // Hop-3 holds a real top-5 slot next to the distractor it had to beat:
      // the distractor is the round's only lexical hit and the round-robin head
      // ranks it (arm rank 0), so Hop-3's slot can only come from the Heavy
      // dense promotion.
      expect(reached.indexOf(corpus.hop3)).toBeLessThan(5);
      // Rounds 2, 3 and 4 each executed one evidence-conditioned follow-up.
      expect(response.stats.router?.rounds).toBe(4);
      expect(decomposer.followUps.length).toBe(3);
      // Cumulative verified chain: round 3 (second follow-up) reads the round-2
      // verified hop and the round-1 anchor; round 4 (third follow-up) leads
      // with the latest verified hop (Quartzvale) and still carries Zephyrstone
      // plus the anchor, so it can ask for Hop 4 instead of re-reading Hop 2.
      const roundThree = decomposer.followUps[1]?.snippets.join("\n") ?? "";
      expect(roundThree).toContain("Zephyrstone identifies the director");
      expect(roundThree).toContain("film score ledger 0");
      // Round 4's prompt is the *cumulative verified chain*: the round-3 dense
      // Hop-3 passage, the round-2 verified Hop-2 passage and the Round-1
      // anchor all reach the model together, so it can ask for Hop 4 instead of
      // re-reading Hop 2.
      const roundFour = decomposer.followUps[2]?.snippets.join("\n") ?? "";
      expect(roundFour).toContain("coastal settlement of Vellmar"); // Hop 3
      expect(roundFour).toContain("Zephyrstone identifies the director"); // Hop 2
      expect(roundFour).toContain("film score ledger 0"); // Hop 1 anchor
      expect(roundFour.indexOf("coastal settlement of Vellmar")).toBeLessThan(
        roundFour.indexOf("film score ledger 0"),
      );
      expect(roundFour.indexOf("Zephyrstone identifies the director")).toBeLessThan(
        roundFour.indexOf("film score ledger 0"),
      );
    } finally {
      fixture.engine.close();
    }
  });
});

describe("Wave 35B-2: common-neighbor R_G repair", () => {
  test("the missing Hop 3 is promoted without an extra LLM call", async () => {
    const decomposer = new RecordingDecomposer(
      ["amber relay qualification", "birch relay qualification", "cedar relay qualification"],
      [],
    );
    const fixture = setup("scope:w35-b2-gap", {
      embedder: new HeavyEmbedder(),
      queryDecomposer: decomposer,
    });
    try {
      const hop1 = await record(
        fixture,
        "ev-w35-gap-hop1",
        "Amber relay qualification closed the brackish loop.",
      );
      const hop2 = await record(
        fixture,
        "ev-w35-gap-hop2",
        "Birch relay qualification recorded the brackish loop tolerance.",
      );
      const hop4 = await record(
        fixture,
        "ev-w35-gap-hop4",
        "Cedar relay qualification published the finding after a long brackish loop investigation covering the annex notes, the parcel schedule and the winter roster.",
      );
      // Two 0-degree distractors that the flat pass ranks inside the top-5:
      // they are what the repair may evict, never a connected hop.
      const padA = await record(
        fixture,
        "ev-w35-gap-pad-a",
        "Relay qualification bulletin: relay qualification status, relay qualification loop.",
      );
      const padB = await record(
        fixture,
        "ev-w35-gap-pad-b",
        "Relay qualification summary: relay qualification notes, relay qualification loop.",
      );
      // The only passage that links Hop 1, Hop 2 and Hop 4: a lexical no-match
      // and dense-orthogonal document, visible solely as their common neighbor.
      const hop3 = await record(
        fixture,
        "ev-w35-gap-hop3",
        "Joint calibration memorandum covering both programmes.",
      );
      const store = (fixture.engine as unknown as {
        enrichmentStore: {
          upsertEvidenceLink(input: {
            scopeId: string;
            srcEvidenceId: string;
            dstEvidenceId: string;
            kind: "relation_grounded" | "endpoint_alignment" | "claim_algebra" | "join_key";
            confidence?: number;
          }): string;
        };
      }).enrichmentStore;
      for (const other of [hop1, hop2, hop4]) {
        store.upsertEvidenceLink({
          scopeId: fixture.scopeId,
          srcEvidenceId: other,
          dstEvidenceId: hop3,
          kind: "relation_grounded",
          confidence: 0.9,
        });
      }

      const query =
        "Who ran the amber relay qualification and where was that qualification recorded?";
      const repaired = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false, corefSchema: false },
      });
      expect(repaired.stats.router?.policy).toBe("deep_mediated");
      const repairedIds = ids(repaired);
      // Zero extra model calls: the repair costs exactly the same round plan
      // as the ablated pass (the R_G gap closer is pure graph arithmetic).
      const ablated = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false, corefSchema: false, setRisk: false },
      });
      expect(repaired.stats.router?.llmCalls).toBe(ablated.stats.router?.llmCalls);
      const flatIds = ids(ablated);
      expect(flatIds).not.toContain(hop3);
      // Precondition: the flat window really is the five-slot set the repair
      // works on, with the two 0-degree pads inside it.
      expect(flatIds).toContain(padA);
      expect(flatIds).toContain(padB);

      // Every connected hop survives the repair (no rank-4 hop is pushed out
      // of the top-5), the bridge takes the *evicted 0-degree member's* slot
      // instead of being front-inserted, and the connected members keep their
      // relative order:
      expect(repairedIds).toContain(hop1);
      expect(repairedIds).toContain(hop2);
      expect(repairedIds).toContain(hop4);
      expect(repairedIds).toContain(hop3);
      expect(repairedIds.slice(0, 3)).toEqual(flatIds.slice(0, 3));
      const connected = [hop1, hop2, hop4];
      expect(repairedIds.filter((id) => connected.includes(id))).toEqual(
        flatIds.filter((id) => connected.includes(id)),
      );
      // The bridge sits after the connected prefix, at the slot the evicted
      // 0-degree member held; the other pad keeps its slot.
      expect(repairedIds.indexOf(hop3)).toBeGreaterThan(
        Math.max(...connected.map((id) => repairedIds.indexOf(id))),
      );
      expect(repairedIds).toContain(padA);
      // The evicted pad moves below the repaired top-5 prefix, so it is not one
      // of the returned `k` items while a connected hop is.
      expect(repairedIds).not.toContain(padB);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 35B-1 (PathRAG) — flow-path promotion
// ---------------------------------------------------------------------------

describe("Wave 35B-1: PathRAG flow paths", () => {
  test("a depth-3 path terminal is promoted into the chain leg", async () => {
    const decomposer = new RecordingDecomposer(["lumen array calibration"], []);
    const fixture = setup("scope:w35-b1-paths", {
      embedder: new HeavyEmbedder(),
      queryDecomposer: decomposer,
    });
    try {
      const seed = await record(
        fixture,
        "ev-w35-path-seed",
        "Lumen array calibration report from the northern facility.",
      );
      const middle = await record(
        fixture,
        "ev-w35-path-mid",
        "Procurement approval for the northern facility modulation rig.",
      );
      const terminal = await record(
        fixture,
        "ev-w35-path-end",
        "Countersigned depot receipt from the outside vendor.",
      );
      const probe = fixture.engine as unknown as MentionProbe & {
        enrichmentStore: {
          upsertEnrichedRelation(input: {
            scopeId: string;
            fromEntityId: string;
            toEntityId: string;
            predicate: string;
            evidenceIds?: string[];
          }): unknown;
          upsertSubjectMentions: MentionProbe["enrichmentStore"]["upsertSubjectMentions"];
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
      const withPaths = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false },
      });
      expect(ids(withPaths)).toContain(seed);
      expect(ids(withPaths)).toContain(terminal);

      const withoutPaths = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false, paths: false },
      });
      expect(ids(withoutPaths)).not.toContain(terminal);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 35B-3 — GBR bridge grounding
// ---------------------------------------------------------------------------

describe("Wave 35B-3: GBR grounded bridge recovery", () => {
  test("a rare (df = 2) bridge entity is grounded into Heavy Mode", async () => {
    const decomposer = new RecordingDecomposer(
      ["film scored by Person Y", "film score ledger archived", "film score record premiere"],
      [["Zephyrstone Labs"]],
    );
    const fixture = setup("scope:w35-b3-gbr", {
      embedder: new HeavyEmbedder(),
      queryDecomposer: decomposer,
    });
    try {
      const seed = await record(
        fixture,
        "ev-w35-gbr-seed",
        "Person Y film score ledger was archived after the premiere.",
      );
      // The bridge passages never spell the surface out: only the mention index
      // knows the entity, which is exactly the prose-only grounding GBR fixes.
      const bridgeA = await record(
        fixture,
        "ev-w35-gbr-a",
        "Lab bench note covering the winter qualification run.",
      );
      const bridgeB = await record(
        fixture,
        "ev-w35-gbr-b",
        "Bench schedule amendment for the winter qualification run.",
      );
      await record(fixture, "ev-w35-gbr-noise", "unrelated archive entry.");
      const store = (fixture.engine as unknown as MentionProbe).enrichmentStore;
      store.upsertSubjectMentions(fixture.scopeId, bridgeA, [
        {
          sentenceIndex: 0,
          startOffset: 0,
          endOffset: 16,
          entityId: "ent_zephyrstone",
          surface: "Zephyrstone Labs",
          mentionClass: "primary",
          sentenceText: "Zephyrstone Labs bench note.",
        },
      ]);
      store.upsertSubjectMentions(fixture.scopeId, bridgeB, [
        {
          sentenceIndex: 0,
          startOffset: 0,
          endOffset: 16,
          entityId: "ent_zephyrstone",
          surface: "Zephyrstone Labs",
          mentionClass: "primary",
          sentenceText: "Zephyrstone Labs bench schedule.",
        },
      ]);

      // Spy: the bridge index must be read once per recall call, inside GBR's
      // `1..5` document-frequency band.
      const spyStore = store as unknown as {
        listBridgeEntityIndex(
          scopeId: string,
          options?: { minDf?: number; maxDf?: number; limit?: number },
        ): Array<{ entityId: string }>;
      };
      const original = spyStore.listBridgeEntityIndex.bind(store);
      const calls: Array<{ minDf?: number; maxDf?: number; limit?: number }> = [];
      spyStore.listBridgeEntityIndex = (scopeId, options) => {
        calls.push({ ...options });
        return original(scopeId, options);
      };

      const grounded = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: FOUR_HOP_QUERY,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false },
      });
      expect(calls.length).toBe(1);
      expect(calls[0]?.minDf).toBe(1);
      expect(calls[0]?.maxDf).toBe(5);
      const groundedIds = ids(grounded);
      expect(groundedIds).toContain(seed);
      expect(groundedIds).toContain(bridgeA);
      expect(groundedIds).toContain(bridgeB);

      const plain = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: FOUR_HOP_QUERY,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false, gbr: false },
      });
      expect(ids(plain)).not.toContain(bridgeA);
      expect(ids(plain)).not.toContain(bridgeB);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 35B-2 (router) — fast-pass set fragmentation feeds the confidence assessment
// ---------------------------------------------------------------------------

/**
 * Calibrated fixture for the router gate: the query is the first axis and the
 * five passages sit at cosine 0.80–0.90 with no `evidence_links` among them, so
 * the fast pass's top-5 is a set of five disconnected fragments
 * (`fragmentation = 1.0`).
 */
class FragmentedEmbedder implements Embedder {
  readonly id = "test-wave35-fragmented@3";
  readonly dim = 3;
  readonly minCosine = 0.5;

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    if (key.endsWith("?")) {
      vector[0] = 1;
      return vector;
    }
    const match = /^fragment (\d+)/u.exec(key);
    if (match?.[1] !== undefined) {
      const slot = Number(match[1]);
      const cosine = 0.9 - slot * 0.02;
      vector[0] = cosine;
      vector[1 + (slot % 2)] = Math.sqrt(1 - cosine * cosine);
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

describe("Wave 35B-2: router R_G fragmentation gate", () => {
  test("a fragmented multi-hop top-5 escalates only while setRisk is enabled", async () => {
    const fixture = setup("scope:w35-b2-router", {
      embedder: new FragmentedEmbedder(),
      queryDecomposer: new EmptyDecomposer(),
    });
    try {
      for (let index = 0; index < 5; index += 1) {
        await record(
          fixture,
          `ev-w35-rg-${index}`,
          `fragment ${index} about the northern depot ledger.`,
        );
      }
      const query =
        "Who directed the film scored by Person Y and where was that director born?";
      // A non-`simple` decomposition is a precondition of the gate: only a
      // chain needs internal edges to span its support set.
      expect(decomposeQuery(query).kind).not.toBe("simple");

      // A tau below this window's own confidence makes the score arm pass, so
      // without the structural signal the fast path would serve it.
      const gated = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
        useDecomposer: true,
        routerTau: 0.05,
      });
      expect(gated.stats.router?.route).toBe("escalated");

      // With the lever off the same window is confident enough to route fast:
      // the fragmentation reading is what the router was missing. The pair of
      // runs therefore isolates the structural signal from the score.
      const fast = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
        useDecomposer: true,
        routerTau: 0.05,
        ablation: { setRisk: false },
      });
      expect(fast.stats.router?.route).toBe("routed_fast");
      expect(fast.stats.router?.llmCalls).toBe(0);
      expect(fast.stats.router?.confidence ?? 0).toBeGreaterThanOrEqual(0.05);

      // The window really is fragmented (`R_G = 1.0`: five passages, zero
      // internal edges), i.e. above the router's 0.75 veto.
      const returnedEvidence = fast.items
        .filter((item) => item.type === "evidence")
        .map((item) => item.id);
      expect(returnedEvidence.length).toBeGreaterThanOrEqual(3);
      expect(computeSetFragmentation(returnedEvidence, []).fragmentation).toBeGreaterThanOrEqual(
        0.75,
      );
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 35B-4 — aspect×entity matrix and change-point timeline
// ---------------------------------------------------------------------------

/**
 * Comparative fixture: both compared subjects share the query axis, the
 * "lead time" passages carry the second aspect the head window lacks.
 */
class ComparativeEmbedder implements Embedder {
  readonly id = "test-wave35-compare@3";
  readonly dim = 3;
  readonly minCosine = 0.5;

  private static readonly VECTORS: Record<string, readonly number[]> = {
    "how did the aurel scanner compare with the node-3 silicon after qualification": [1, 0, 0],
    "aurel scanner qualification": [1, 0, 0],
    "node-3 silicon run": [0, 1, 0],
    "the aurel scanner completed qualification with a four-hour cycle.": [0.9, 0.1, 0],
    "the aurel scanner price list was published with the qualification pack.": [0.88, 0.12, 0],
    "the aurel scanner lead time is described in the qualification annex.": [0.86, 0.14, 0],
    "the node-3 silicon run exposed a thermal drift in the first batch.": [0.1, 0.9, 0],
    "the node-3 silicon lead time is described in the run annex.": [0.12, 0.86, 0],
  };

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const raw = ComparativeEmbedder.VECTORS[key] ?? [0, 0, 1];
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

class ComparativeDecomposer implements QueryDecomposer {
  readonly id = "decomposer:wave35-compare";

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

describe("Wave 35B-4: aspect×entity organizer", () => {
  test("the comparison window fills an uncovered (entity, aspect) cell", async () => {
    const engine = new CortexEngine({
      now: () => NOW,
      embedder: new ComparativeEmbedder(),
      queryDecomposer: new ComparativeDecomposer(),
    });
    const human = generateKeypair("human:w35-b4", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope(
      { id: "scope:w35-b4-aspect", name: "w35 b4", kind: "team" },
      human,
    );
    const fixture: Fixture = { engine, human, scopeId: scope.id };
    try {
      const aurelPrice = await record(
        fixture,
        "ev-w35-b4-price",
        "The Aurel scanner price list was published with the qualification pack.",
      );
      await record(
        fixture,
        "ev-w35-b4-cycle",
        "The Aurel scanner completed qualification with a four-hour cycle.",
      );
      const aurelLead = await record(
        fixture,
        "ev-w35-b4-aurel-lead",
        "The Aurel scanner lead time is described in the qualification annex.",
      );
      await record(
        fixture,
        "ev-w35-b4-node",
        "The Node-3 silicon run exposed a thermal drift in the first batch.",
      );
      const nodeLead = await record(
        fixture,
        "ev-w35-b4-node-lead",
        "The Node-3 silicon lead time is described in the run annex.",
      );
      const query =
        "How did the Aurel scanner compare with the Node-3 silicon after qualification?";
      const organized = await engine.recall({
        scopeId: scope.id,
        query,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false, corefSchema: false },
      });
      expect(organized.stats.router?.policy).toBe("comparative_dual");
      const organizedIds = ids(organized);
      // Permutation-only: every cell candidate the pass retrieved stays in the
      // window, and both compared arms plus their lead-time aspect lead it.
      expect(organizedIds).toContain(aurelPrice);
      expect(organizedIds).toContain(aurelLead);
      expect(organizedIds).toContain(nodeLead);

      const plain = await engine.recall({
        scopeId: scope.id,
        query,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false, corefSchema: false, aspectMatrix: false },
      });
      const plainIds = ids(plain);
      // Without the organizer the same candidates are present (the organizer is
      // permutation-only) but the matrix ordering is gone.
      expect([...plainIds].sort()).toEqual([...organizedIds].sort());

      // The organizer's actual effect is the top-slot order: the uncovered
      // `(Aurel scanner, lead time)` cell is pulled into the top-4 ahead of the
      // *duplicate* Aurel cell (price / completed-qualification), and the
      // organized head differs from the plain one.
      expect(organizedIds.slice(0, 4)).toContain(aurelLead);
      expect(organizedIds.slice(0, 4)).toContain(nodeLead);
      expect(organizedIds.indexOf(aurelLead)).toBeLessThan(
        organizedIds.indexOf(aurelPrice),
      );
      expect(plainIds.slice(0, 4)).not.toContain(aurelLead);
      expect(organizedIds.slice(0, 4)).not.toEqual(plainIds.slice(0, 4));
    } finally {
      engine.close();
    }
  });
});

/** A minimal decomposer so the recall reaches the escalated Tier D pass. */
class EmptyDecomposer implements QueryDecomposer {
  readonly id = "decomposer:wave35-empty";

  async decompose(): Promise<string[]> {
    return [];
  }

  async expand(): Promise<{ subQueries: string[]; synonyms: string[] }> {
    return { subQueries: [], synonyms: [] };
  }
}

describe("Wave 35B-4: change-point timeline", () => {
  test("an explicit supersession pair is cited older-before-newer", async () => {
    const fixture = setup("scope:w35-b4-timeline", {
      embedder: new HeavyEmbedder(),
      queryDecomposer: new EmptyDecomposer(),
    });
    try {
      const evidence = await record(
        fixture,
        "ev-w35-b4-supersede",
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
      // Wave 36 pruned the change-point timeline to opt-in.
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
        includeHistory: true,
        useDecomposer: true,
        ablation: { confidenceRouter: false, timelineChangePoints: true },
      });
      const order = ids(response);
      expect(order).toContain(newer.id);
      expect(order).toContain(older.id);
      // The superseded value is cited before the value that replaced it.
      expect(order.indexOf(older.id)).toBeLessThan(order.indexOf(newer.id));
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 35A-2 — aspect-covered dedup on a calibrated synthesis window
// ---------------------------------------------------------------------------

/**
 * Topic embedder for the aspect-coverage fixture. The query is the first axis;
 * the governance head sits at cosine 0.95, a **true paraphrase** of it at 0.96
 * (rotated away from the query), a **close-but-distinct** governance passage at
 * 0.91 (also rotated away, so it ranks below the head), the second facet's
 * passage on its own axis at 0.7, and the fillers spread at 0.65.
 */
class FacetEmbedder implements Embedder {
  readonly id = "test-wave35-facet@8";
  readonly dim = 8;
  readonly minCosine = 0.5;
  private static readonly BASE = 0.95;
  private static readonly SIN = Math.sqrt(1 - FacetEmbedder.BASE * FacetEmbedder.BASE);

  private static rotated(cosTheta: number): [number, number] {
    const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
    // Rotate away from the query axis so the derived passage always ranks
    // below the head and the head is the selection seed.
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

describe("Wave 35A-2: aspect-covered synthesis dedup", () => {
  test("a paraphrase is replaced by a fresh facet while a 0.91 neighbour is kept", async () => {
    const fixture = setup("scope:w35-a2-aspect", { embedder: new FacetEmbedder() });
    try {
      const head = await record(
        fixture,
        "ev-w35-facet-head",
        "theme governance head review closed the open actions.",
      );
      const paraphrase = await record(
        fixture,
        "ev-w35-facet-paraphrase",
        "theme governance paraphrase review closed all open actions.",
      );
      const close = await record(
        fixture,
        "ev-w35-facet-detail",
        "theme governance detail review closed the open actions in the annex.",
      );
      const onboarding = await record(
        fixture,
        "ev-w35-facet-onboarding",
        "theme onboarding guidance covers the new joiner path.",
      );
      for (let index = 0; index < 6; index += 1) {
        await record(fixture, `ev-w35-facet-filler${index}`, `filler ${index} archive entry.`);
      }
      const query = "What are the main themes across all documents?";

      // Wave 36 pruned the aspect-covered selector to opt-in: the two ON calls
      // ask for it explicitly, the plain arm below does not.
      const organized = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 8,
        // The EvLink facet selector is a different rung; switching it off keeps
        // this test on the aspect-covered *dedup* path.
        ablation: { corefSchema: false, aspectCoverage: true },
      });
      expect(organized.status).toBe("ok");
      expect(organized.items).toHaveLength(8);
      const organizedIds = ids(organized);
      // The head seeds the selection, its 0.96 paraphrase is a duplicate (no
      // second slot for it), and the 0.91 close-but-distinct passage survives.
      expect(organizedIds).toContain(head);
      expect(organizedIds).not.toContain(paraphrase);
      expect(organizedIds).toContain(close);
      // The slot the paraphrase would have taken goes to the fresh facet, and
      // the window is still backfilled to the full `k`.
      expect(organizedIds).toContain(onboarding);
      expect(new Set(organizedIds).size).toBe(organizedIds.length);

      // The boundary really is 0.93: at an explicit 0.90 the 0.91 neighbour is
      // a duplicate too (the reverted Wave 34 shape), so it loses its slot.
      const lowered = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 8,
        ablation: { corefSchema: false, aspectCoverage: true },
        dedupCosineThreshold: 0.9,
      });
      const loweredIds = ids(lowered);
      expect(lowered.items).toHaveLength(8);
      expect(loweredIds).toContain(head);
      expect(loweredIds).not.toContain(paraphrase);
      expect(loweredIds).not.toContain(close);

      // The plain cosine arm at the same 0.93 threshold keeps the same set;
      // the aspect-covered selector is what orders the fresh facet forward.
      const plain = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 8,
        ablation: { corefSchema: false, aspectCoverage: false },
      });
      const plainIds = ids(plain);
      expect(plainIds).toContain(onboarding);
      expect(plainIds).not.toContain(paraphrase);
      expect(plainIds).toContain(close);
      expect(organizedIds.indexOf(onboarding)).toBeLessThanOrEqual(
        plainIds.indexOf(onboarding),
      );
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Wave 35 dedup — 0.93 on isGlobalQuery only
// ---------------------------------------------------------------------------

class ClusterEmbedder implements Embedder {
  readonly id = "test-wave35-cluster@8";
  readonly dim = 8;
  readonly minCosine = 0.5;

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    if (key.endsWith("?")) {
      vector[0] = 1;
      return vector;
    }
    if (key.startsWith("duplicate")) {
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

/**
 * Threshold-boundary embedder: the query is the first axis, the head sits at
 * cosine 0.9, and the two derived passages are rotated *toward* the query so
 * they lead the window: a **close-but-distinct** passage at cosine 0.91 to the
 * head (which is what the 0.93 default must keep) and a **true paraphrase** at
 * 0.96 (which must collapse). The fillers spread at 0.72.
 */
class ThresholdEmbedder implements Embedder {
  readonly id = "test-wave35-threshold@3";
  readonly dim = 3;
  readonly minCosine = 0.5;
  private static readonly BASE = 0.9;
  private static readonly SIN = Math.sqrt(1 - ThresholdEmbedder.BASE * ThresholdEmbedder.BASE);

  private static rotated(cosTheta: number): [number, number] {
    const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
    return [
      cosTheta * ThresholdEmbedder.BASE + sinTheta * ThresholdEmbedder.SIN,
      cosTheta * ThresholdEmbedder.SIN - sinTheta * ThresholdEmbedder.BASE,
    ];
  }

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    if (key.endsWith("?")) {
      vector[0] = 1;
      return vector;
    }
    if (key.startsWith("head passage")) {
      vector[0] = ThresholdEmbedder.BASE;
      vector[1] = ThresholdEmbedder.SIN;
      return vector;
    }
    if (key.startsWith("paraphrase passage")) {
      const [x, y] = ThresholdEmbedder.rotated(0.96);
      vector[0] = x;
      vector[1] = y;
      return vector;
    }
    if (key.startsWith("close passage")) {
      const [x, y] = ThresholdEmbedder.rotated(0.91);
      vector[0] = x;
      vector[1] = y;
      return vector;
    }
    vector[0] = 0.72;
    const match = /^filler (\d+)/u.exec(key);
    const slot = match?.[1] !== undefined ? Number(match[1]) : 0;
    const angle = (slot * Math.PI) / 4;
    vector[1] = Math.sqrt(1 - 0.72 * 0.72) * Math.cos(angle);
    vector[2] = Math.sqrt(1 - 0.72 * 0.72) * Math.sin(angle);
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

describe("Wave 35: default dedup is 0.93 on isGlobalQuery only", () => {
  async function build(fixture: Fixture): Promise<{ duplicates: string[]; distinct: string[] }> {
    const duplicates: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      duplicates.push(
        await record(fixture, `ev-w35-dup${index}`, `duplicate governance note ${index}.`),
      );
    }
    const distinct: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      distinct.push(await record(fixture, `ev-w35-distinct${index}`, `distinct ${index} record.`));
    }
    return { duplicates, distinct };
  }

  test("a global synthesis window drops a 0.96 paraphrase and keeps a 0.91 neighbour", async () => {
    const fixture = setup("scope:w35-dedup-global", { embedder: new ThresholdEmbedder() });
    try {
      const head = await record(fixture, "ev-w35-thresh-head", "head passage about governance.");
      const paraphrase = await record(
        fixture,
        "ev-w35-thresh-paraphrase",
        "paraphrase passage about governance.",
      );
      const close = await record(
        fixture,
        "ev-w35-thresh-close",
        "close passage about governance.",
      );
      for (let index = 0; index < 8; index += 1) {
        await record(fixture, `ev-w35-thresh-filler${index}`, `filler ${index} record.`);
      }
      const query = "What are the main themes across all documents?";

      // `aspectCoverage: false` keeps this on the plain cosine dedup arm.
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 8,
        ablation: { aspectCoverage: false },
      });
      expect(response.items).toHaveLength(8);
      const responseIds = ids(response);
      // The close-but-distinct passage leads; the head sits at 0.91 from it and
      // is *retained* at 0.93.
      expect(responseIds).toContain(close);
      expect(responseIds).toContain(head);
      // 0.96 from the selected passage is a paraphrase: collapsed at 0.93.
      expect(responseIds).not.toContain(paraphrase);

      const reverted = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 8,
        ablation: { aspectCoverage: false },
        dedupCosineThreshold: 0.9,
      });
      const revertedIds = ids(reverted);
      expect(reverted.items).toHaveLength(8);
      // At the reverted 0.90 default the 0.91 neighbour is a duplicate too, so
      // it loses its slot (the window backs up from the tail instead).
      expect(revertedIds).toContain(close);
      expect(revertedIds).not.toContain(head);
      expect(revertedIds).not.toContain(paraphrase);
    } finally {
      fixture.engine.close();
    }
  });

  test("a multi-hop window keeps its near-identical supporting passages", async () => {
    const fixture = setup("scope:w35-dedup-multihop", { embedder: new ClusterEmbedder() });
    try {
      const { duplicates } = await build(fixture);
      // A multi-clause MuSiQue/2Wiki-shaped question: `isGlobalQuery` is false,
      // so the conservative default no longer applies even though the window
      // holds near-identical supporting passages (the live Wave 34 ablation:
      // `musique_2wiki` C 0.837 -> 0.807 when it did).
      const query =
        "Who directed the film scored by Person Y and where was that director born?";
      const plain = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 8,
        minRelevance: 0.004,
      });
      const plainDuplicates = plain.items.filter((item) => duplicates.includes(item.id)).length;
      expect(plainDuplicates).toBeGreaterThan(1);

      // An explicit caller threshold is still authoritative.
      const explicit = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 8,
        minRelevance: 0.004,
        dedupCosineThreshold: 0.93,
      });
      const explicitDuplicates = explicit.items.filter((item) =>
        duplicates.includes(item.id),
      ).length;
      expect(explicitDuplicates).toBe(1);
    } finally {
      fixture.engine.close();
    }
  });
});
