/**
 * Wave 40C — retrieval excellence.
 *
 * Seven contracts, each pinned at the seam a silent regression would reopen:
 *
 *  1. 40C-1a — `buildCrossDocBridgeAdjacency` bridges two passages that share a
 *     low-degree **LLM-typed** entity in `entity_links` (the live Wave 39 miss),
 *     and still rejects `kind = 'auto'`, a `df`-hub and `untrusted_external`
 *     evidence (I11).
 *  2. 40C-1b — PathRAG's `entity_links` mapping (`collectEntityLinkEvidence`)
 *     returns LLM-typed, non-hub, trusted evidence only.
 *  3. 40C-2 — `decomposeQuery`: an indirect wh-complement stays `"simple"`, a
 *     genuine relative clause stays `"nested_multihop"`, and a `how do … differ`
 *     comparison wins *before* possessive decomposition with both arms present.
 *  4. 40C-3a — `choosePolicy` with `setFragmented: true` never returns
 *     `fast_single` even when `confidence >= tau`.
 *  5. 40C-3b — the `comparative_dual` redundancy rule and the synthesis window
 *     order keep on-topic/redundant passages ahead of off-domain noise.
 *  6. 40C-4 — `selectWithCosineDedupAndBackfill` swaps a shorter paraphrase for
 *     a richer canonical candidate (`preferReplacement`) and gates tail backfill
 *     (`canBackfill`).
 *  7. 40C-5 — a verification-only claim calls the reranker **exactly once** (not
 *     twice), still invokes `verifyOrder`, counts `llmCalls: 1` before the await,
 *     excludes `untrusted_external`, and falls back to `routed_fast` with fewer
 *     than two trusted passages.
 */

import { describe, expect, test } from "bun:test";

import {
  choosePolicy,
  decomposeQuery,
  orderSynthesisCandidates,
  selectWithCosineDedupAndBackfill,
  shouldMarkFacetRedundant,
  CortexEngine,
  generateKeypair,
  type AdjacencyNeighbor,
  type Embedder,
  type PrincipalKeypair,
  type QueryDecomposer,
  type Reranker,
  type RerankResult,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;

function normalize(text: string): string {
  return String(text ?? "").toLowerCase().replace(/\s+/gu, " ").trim();
}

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
  engine.createScope({ id: scopeId, name: `wave40 ${scopeId}`, kind: "team" }, human);
  return { engine, human, scopeId };
}

async function record(
  fixture: Fixture,
  evidenceId: string,
  content: string,
  integrity?: "untrusted_external",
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
    fixture.human,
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

let linkSeq = 0;
function linkEvidence(fixture: Fixture, evidenceId: string, entityId: string): void {
  linkSeq += 1;
  fixture.engine.writeGateway.run(
    `INSERT OR IGNORE INTO entity_links
       (id, scope_id, subject_type, subject_id, entity_id, relation, created_at)
     VALUES (?, ?, 'evidence', ?, ?, 'mentions', ?)`,
    [`el_w40_${linkSeq}`, fixture.scopeId, evidenceId, entityId, NOW],
  );
}

let rawSeq = 0;
/** Minimal raw evidence row (no FTS/crypto) for high-cardinality fixtures. */
function seedRawEvidence(
  fixture: Fixture,
  evidenceId: string,
  integrity: "verified_internal" | "untrusted_external" = "verified_internal",
  status: "active" | "retracted" = "active",
): void {
  rawSeq += 1;
  fixture.engine.writeGateway.run(
    `INSERT OR IGNORE INTO evidence
       (id, scope_id, content_hash, content, source_uri, source_class,
        recorded_by, asserted_by, retrieved_at, recorded_at, status, integrity,
        embedder_id, dim, crypto_shred, signature, seq)
     VALUES (?, ?, ?, ?, ?, 'test', ?, ?, ?, ?, ?, ?, 'test-embedder', 2, 0, ?, ?)`,
    [
      evidenceId,
      fixture.scopeId,
      `hash-${evidenceId}`,
      `content ${evidenceId}`,
      `doc://${evidenceId}`,
      fixture.human.principalId,
      fixture.human.principalId,
      NOW,
      NOW,
      status,
      integrity,
      `sig-${evidenceId}`,
      10_000_000 + rawSeq,
    ],
  );
}

/** Uncalibrated embedder: no dense lane, so only the graph/lexical legs answer. */
class OrthogonalEmbedder implements Embedder {
  readonly id = "test-wave40-orthogonal@2";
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

interface BridgeProbe {
  buildCrossDocBridgeAdjacency(
    scopeId: string,
    seedIds: readonly string[],
    evidenceVisible: ReadonlyMap<string, { integrity: string }>,
  ): Map<string, AdjacencyNeighbor[]>;
  collectEntityLinkEvidence(
    scopeId: string,
    entityIds: readonly string[],
    maxEvidencePerEntity: number,
    isTrusted?: (evidenceId: string) => boolean,
  ): Array<{ entityId: string; evidenceId: string }>;
}

function bridgeProbe(fixture: Fixture): BridgeProbe {
  return fixture.engine as unknown as BridgeProbe;
}

function visibleOf(
  entries: Array<{ id: string; integrity?: "untrusted_external" }>,
): Map<string, { integrity: string }> {
  const map = new Map<string, { integrity: string }>();
  for (const entry of entries) {
    map.set(entry.id, { integrity: entry.integrity ?? "verified_internal" });
  }
  return map;
}

// ---------------------------------------------------------------------------
// 1a. buildCrossDocBridgeAdjacency reads clean typed entity_links
// ---------------------------------------------------------------------------

describe("Wave 40C-1a: typed entity_links bridge the adjacency", () => {
  test("a low-degree LLM-typed entity connects two seed passages", async () => {
    const fixture = setup("scope:w40-bridge-typed");
    try {
      const seedA = await record(fixture, "ev-w40-a", "Alpha record of the northern survey.");
      const seedB = await record(fixture, "ev-w40-b", "Beta record of the northern survey.");
      addEntity(fixture, "ent_person_bridge", "Surveyor", "Person");
      // One relation row with length-1 provenance (the live shape): `df = 1` for
      // the relation half, while `entity_links` names both passages.
      fixture.engine.writeGateway.run(
        `INSERT INTO relations
           (id, scope_id, from_entity_id, to_entity_id, predicate, source_evidence_ids_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          "rel_w40_bridge",
          fixture.scopeId,
          "ent_person_bridge",
          "ent_other",
          "surveyed",
          JSON.stringify([seedA]),
          NOW,
        ],
      );
      linkEvidence(fixture, seedA, "ent_person_bridge");
      linkEvidence(fixture, seedB, "ent_person_bridge");

      const adjacency = bridgeProbe(fixture).buildCrossDocBridgeAdjacency(
        fixture.scopeId,
        [seedA],
        visibleOf([{ id: seedA }, { id: seedB }]),
      );
      const neighbours = (adjacency.get(seedA) ?? []).map((entry) => entry.id);
      expect(neighbours).toContain(seedB);
      const weight = (adjacency.get(seedA) ?? []).find((entry) => entry.id === seedB)?.weight;
      expect(weight).toBeGreaterThan(0);
    } finally {
      fixture.engine.close();
    }
  });

  test("an untyped `auto` entity, a df-hub and untrusted evidence never bridge", async () => {
    const fixture = setup("scope:w40-bridge-filters");
    try {
      const seedA = await record(fixture, "ev-w40-auto-a", "Alpha auto record.");
      const seedB = await record(fixture, "ev-w40-auto-b", "Beta auto record.");
      // `auto` kind is the untyped mention layer, not a typed bridge.
      addEntity(fixture, "ent_auto_noise", "Noise", "auto");
      linkEvidence(fixture, seedA, "ent_auto_noise");
      linkEvidence(fixture, seedB, "ent_auto_noise");
      expect(
        (bridgeProbe(fixture).buildCrossDocBridgeAdjacency(
          fixture.scopeId,
          [seedA],
          visibleOf([{ id: seedA }, { id: seedB }]),
        ).get(seedA) ?? []).map((entry) => entry.id),
      ).not.toContain(seedB);

      // A typed hub whose linked-evidence count exceeds the `df` ceiling.
      const hubSeed = await record(fixture, "ev-w40-hub-seed", "Hub seed record.");
      const hubFillers: string[] = [];
      for (let index = 0; index < 10; index += 1) {
        hubFillers.push(await record(fixture, `ev-w40-hub-${index}`, `Hub filler ${index}.`));
      }
      addEntity(fixture, "ent_person_hub", "Generic Hub", "Person");
      linkEvidence(fixture, hubSeed, "ent_person_hub");
      for (const filler of hubFillers) linkEvidence(fixture, filler, "ent_person_hub");
      const hubAdjacency = bridgeProbe(fixture).buildCrossDocBridgeAdjacency(
        fixture.scopeId,
        [hubSeed],
        visibleOf([
          { id: hubSeed },
          ...hubFillers.map((id) => ({ id })),
        ]),
      );
      const hubNeighbours = (hubAdjacency.get(hubSeed) ?? []).map((entry) => entry.id);
      for (const filler of hubFillers) expect(hubNeighbours).not.toContain(filler);

      // I11: an untrusted external page never joins the bridge adjacency.
      const trustedSeed = await record(fixture, "ev-w40-trust-seed", "Trusted seed record.");
      const untrusted = await record(
        fixture,
        "ev-w40-untrusted",
        "Untrusted record.",
        "untrusted_external",
      );
      addEntity(fixture, "ent_person_i11", "Bunker", "Person");
      linkEvidence(fixture, trustedSeed, "ent_person_i11");
      linkEvidence(fixture, untrusted, "ent_person_i11");
      const i11Adjacency = bridgeProbe(fixture).buildCrossDocBridgeAdjacency(
        fixture.scopeId,
        [trustedSeed],
        visibleOf([
          { id: trustedSeed },
          { id: untrusted, integrity: "untrusted_external" },
        ]),
      );
      expect((i11Adjacency.get(trustedSeed) ?? []).map((entry) => entry.id)).not.toContain(
        untrusted,
      );
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 1b. PathRAG entity_links evidence mapping
// ---------------------------------------------------------------------------

describe("Wave 40C-1b: PathRAG entity_links evidence", () => {
  test("maps LLM-typed entities only, rejects hubs and untrusted evidence", async () => {
    const fixture = setup("scope:w40-path-links");
    try {
      const typed: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        typed.push(await record(fixture, `ev-w40-typed-${index}`, `Typed passage ${index}.`));
      }
      const untrusted = await record(
        fixture,
        "ev-w40-typed-untrusted",
        "Untrusted typed passage.",
        "untrusted_external",
      );
      const autoA = await record(fixture, "ev-w40-auto-only-a", "Auto passage A.");
      const autoB = await record(fixture, "ev-w40-auto-only-b", "Auto passage B.");
      const hubEvidence: string[] = [];
      for (let index = 0; index < 12; index += 1) {
        hubEvidence.push(await record(fixture, `ev-w40-path-hub-${index}`, `Hub passage ${index}.`));
      }
      addEntity(fixture, "ent_person_path", "Path", "Person");
      addEntity(fixture, "ent_auto_path", "Auto Path", "auto");
      addEntity(fixture, "ent_person_pathhub", "Path Hub", "Person");
      for (const id of [...typed, untrusted]) linkEvidence(fixture, id, "ent_person_path");
      linkEvidence(fixture, autoA, "ent_auto_path");
      linkEvidence(fixture, autoB, "ent_auto_path");
      for (const id of hubEvidence) linkEvidence(fixture, id, "ent_person_pathhub");

      const rows = bridgeProbe(fixture).collectEntityLinkEvidence(
        fixture.scopeId,
        ["ent_person_path", "ent_auto_path", "ent_person_pathhub"],
        8,
        (evidenceId) => evidenceId !== untrusted,
      );
      const entityIds = new Set(rows.map((row) => row.entityId));
      expect(entityIds).toEqual(new Set(["ent_person_path"]));
      expect(rows.map((row) => row.evidenceId).sort()).toEqual([...typed].sort());
      expect(rows.map((row) => row.evidenceId)).not.toContain(untrusted);
      expect(rows.map((row) => row.evidenceId)).not.toContain(autoA);
      for (const id of hubEvidence) {
        expect(rows.map((row) => row.evidenceId)).not.toContain(id);
      }
    } finally {
      fixture.engine.close();
    }
  });

  test("a high-df entity sorting first never starves a rare entity after it (P1-1)", async () => {
    const fixture = setup("scope:w40-starve");
    try {
      // The hub sorts before the rare entity and has one more link than the
      // historical 4,000-row read cap, so a raw ordered LIMIT would return only
      // hub rows and starve the rare entity entirely.
      addEntity(fixture, "ent_aaa_hub", "AAA Hub", "Person");
      addEntity(fixture, "ent_zzz_rare", "ZZZ Rare", "Person");
      const rareA = await record(fixture, "ev-w40-starve-rare-a", "Rare A record.");
      const rareB = await record(fixture, "ev-w40-starve-rare-b", "Rare B record.");
      linkEvidence(fixture, rareA, "ent_zzz_rare");
      linkEvidence(fixture, rareB, "ent_zzz_rare");
      for (let index = 0; index < 4_001; index += 1) {
        const id = `ev-w40-starve-hub-${index}`;
        seedRawEvidence(fixture, id);
        linkEvidence(fixture, id, "ent_aaa_hub");
      }
      const rows = bridgeProbe(fixture).collectEntityLinkEvidence(
        fixture.scopeId,
        ["ent_aaa_hub", "ent_zzz_rare"],
        8,
      );
      expect(rows.some((row) => row.entityId === "ent_aaa_hub")).toBe(false);
      expect(rows.map((row) => row.entityId)).toContain("ent_zzz_rare");
      expect(rows.map((row) => row.evidenceId).sort()).toEqual([rareA, rareB].sort());
    } finally {
      fixture.engine.close();
    }
  });

  test("thousands of untrusted/retracted links never consume the row budget (P1-1)", async () => {
    const fixture = setup("scope:w40-row-budget");
    try {
      addEntity(fixture, "ent_aaa_hub", "AAA Hub", "Person");
      addEntity(fixture, "ent_zzz_rare", "ZZZ Rare", "Person");
      const trustedHub: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        const id = await record(fixture, `ev-w40-budget-hub-trusted-${index}`, `Trusted ${index}.`);
        trustedHub.push(id);
        linkEvidence(fixture, id, "ent_aaa_hub");
      }
      // 4,001 non-countable links: untrusted and retracted pages must not enter
      // the row-fetch query, or they consume the entire 4,000-row LIMIT and
      // starve the rare entity sorting after the hub.
      for (let index = 0; index < 2_001; index += 1) {
        const id = `ev-w40-budget-hub-untrusted-${index}`;
        seedRawEvidence(fixture, id, "untrusted_external", "active");
        linkEvidence(fixture, id, "ent_aaa_hub");
      }
      for (let index = 0; index < 2_000; index += 1) {
        const id = `ev-w40-budget-hub-retracted-${index}`;
        seedRawEvidence(fixture, id, "verified_internal", "retracted");
        linkEvidence(fixture, id, "ent_aaa_hub");
      }
      const rareA = await record(fixture, "ev-w40-budget-rare-a", "Rare A.");
      const rareB = await record(fixture, "ev-w40-budget-rare-b", "Rare B.");
      linkEvidence(fixture, rareA, "ent_zzz_rare");
      linkEvidence(fixture, rareB, "ent_zzz_rare");

      const rows = bridgeProbe(fixture).collectEntityLinkEvidence(
        fixture.scopeId,
        ["ent_aaa_hub", "ent_zzz_rare"],
        8,
      );
      const hubRows = rows
        .filter((row) => row.entityId === "ent_aaa_hub")
        .map((row) => row.evidenceId)
        .sort();
      expect(hubRows).toEqual([...trustedHub].sort());
      expect(
        rows
          .filter((row) => row.entityId === "ent_zzz_rare")
          .map((row) => row.evidenceId)
          .sort(),
      ).toEqual([rareA, rareB].sort());
    } finally {
      fixture.engine.close();
    }
  });

  test("untrusted links never inflate a rare entity past the hub ceiling (P2-9)", async () => {
    const fixture = setup("scope:w40-untrusted-inflate");
    try {
      addEntity(fixture, "ent_person_rare", "Rare", "Person");
      const trusted: string[] = [];
      for (let index = 0; index < 2; index += 1) {
        const id = await record(fixture, `ev-w40-inflate-trusted-${index}`, `Trusted ${index}.`);
        trusted.push(id);
        linkEvidence(fixture, id, "ent_person_rare");
      }
      const untrusted: string[] = [];
      for (let index = 0; index < 6; index += 1) {
        const id = await record(
          fixture,
          `ev-w40-inflate-untrusted-${index}`,
          `Untrusted ${index}.`,
          "untrusted_external",
        );
        untrusted.push(id);
        linkEvidence(fixture, id, "ent_person_rare");
      }
      // 8 raw links would exceed a ceiling of 4; only the 2 trusted, active
      // links may count, so the rare entity is admitted and only trusted rows
      // are returned.
      const rows = bridgeProbe(fixture).collectEntityLinkEvidence(
        fixture.scopeId,
        ["ent_person_rare"],
        4,
        (evidenceId) => !untrusted.includes(evidenceId),
      );
      expect(rows.map((row) => row.evidenceId).sort()).toEqual([...trusted].sort());
      for (const id of untrusted) {
        expect(rows.map((row) => row.evidenceId)).not.toContain(id);
      }
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. decomposeQuery structural fixes
// ---------------------------------------------------------------------------

describe("Wave 40C-2: decomposeQuery structural fixes", () => {
  test("an indirect wh-complement stays simple", () => {
    const decomposition = decomposeQuery(
      "What disagreement arose about who owns the artwork?",
    );
    expect(decomposition.kind).toBe("simple");
  });

  test("a genuine relative-clause chain stays nested_multihop", () => {
    const decomposition = decomposeQuery(
      "Who is the father of the artist who painted Head I?",
    );
    expect(decomposition.kind).toBe("nested_multihop");
    expect(decomposition.subQueries.length).toBeGreaterThanOrEqual(2);
  });

  test("a zero-anchor mid-sentence relative `who` still decomposes", () => {
    // "collector who" is a relative clause, not the indirect wh-complement
    // "about who", so a chain with no proper nouns still decomposes.
    const decomposition = decomposeQuery(
      "Who composed the opera that the collector who bought the villa commissioned?",
    );
    expect(decomposition.kind).toBe("nested_multihop");
    expect(decomposition.subQueries.length).toBe(3);
    const joined = decomposition.subQueries.join("\n").toLowerCase();
    expect(joined).toContain("collector");
    expect(joined).toContain("opera");
  });

  test("a sentence-initial `who` with a relative `that` chain still decomposes", () => {
    const decomposition = decomposeQuery(
      "Who directed the film that the studio's founder produced?",
    );
    expect(decomposition.kind).toBe("nested_multihop");
    expect(decomposition.subQueries.length).toBe(2);
    const joined = decomposition.subQueries.join("\n").toLowerCase();
    expect(joined).toContain("directed");
    expect(joined).toContain("studio");
  });

  test("anchored `that` chains with a sentence-initial `who` stay nested", () => {
    for (const [query, tokens] of [
      ["Who directed the film that Verri scored?", ["directed", "verri"]],
      ["Who founded the company that Bezos backed?", ["founded", "bezos"]],
      ["Who wrote the opera that Verdi revised?", ["wrote", "verdi"]],
    ] as const) {
      const decomposition = decomposeQuery(query);
      expect(decomposition.kind).toBe("nested_multihop");
      expect(decomposition.subQueries.length).toBe(2);
      const joined = decomposition.subQueries.join("\n").toLowerCase();
      for (const token of tokens) expect(joined).toContain(token);
    }
  });

  test("a plain `that` clause with no second hop stays simple", () => {
    for (const query of [
      "Is it true that the report was retracted?",
      "What does it mean that the board approved the budget?",
    ]) {
      expect(decomposeQuery(query).kind).toBe("simple");
    }
    // A bare single-clause "Who …?" never reaches the strong-marker check:
    // `splitNestedPieces` returns one piece.
    expect(decomposeQuery("Who founded Acme?").kind).toBe("simple");
  });

  test("how-do … differ is a comparison with BOTH arms", () => {
    const decomposition = decomposeQuery(
      "How do Tessera's five-replica quorum and the LIG byzantine profile differ in what they tolerate?",
    );
    expect(decomposition.kind).toBe("comparison");
    expect(decomposition.subQueries.length).toBe(2);
    const joined = decomposition.subQueries.join("\n").toLowerCase();
    expect(joined).toContain("tessera");
    expect(joined).toContain("quorum");
    expect(joined).toContain("lig");
    expect(joined).toContain("byzantine");
    // The first arm never carries the second arm's identity and vice versa.
    expect(decomposition.subQueries[0]?.toLowerCase()).not.toContain("lig");
    expect(decomposition.subQueries[1]?.toLowerCase()).not.toContain("tessera");
  });
});

// ---------------------------------------------------------------------------
// 3a. choosePolicy ↔ setFragmented consistency
// ---------------------------------------------------------------------------

describe("Wave 40C-3a: setFragmented outranks the flat rung", () => {
  test("a confident but fragmented window never takes fast_single", () => {
    const policy = choosePolicy({
      query: "What is the mascot of William J. Ripple's university?",
      decomposition: {
        kind: "nested_multihop",
        subQueries: ["mascot william ripple", "university of william ripple"],
        anchorEntities: ["William J. Ripple"],
      },
      confidence: 0.92,
      tau: 0.55,
      setFragmented: true,
    });
    expect(policy.profile).not.toBe("fast_single");
    expect(policy.maxDepth).toBeGreaterThanOrEqual(2);
  });

  test("the same confident window without fragmentation stays fast_single", () => {
    const policy = choosePolicy({
      query: "What is the mascot of William J. Ripple's university?",
      confidence: 0.92,
      tau: 0.55,
    });
    expect(policy.profile).toBe("fast_single");
  });
});

// ---------------------------------------------------------------------------
// 3b. comparative_dual / global_synthesis demotion
// ---------------------------------------------------------------------------

interface ScoredItem {
  id: string;
  score: number;
}

describe("Wave 40C-3b: synthesis windows keep on-topic passages ahead of noise", () => {
  test("comparative_dual never treats a Minor/Minor edge as redundancy", () => {
    const edge = { labelForward: "Minor", labelBackward: "Minor", gain: 0.25 };
    expect(
      shouldMarkFacetRedundant({
        profile: "comparative_dual",
        ...edge,
        redundantMaxGain: 0.3,
      }),
    ).toBe(false);
    // A true Redundant/Redundant pair is still a duplicate.
    expect(
      shouldMarkFacetRedundant({
        profile: "comparative_dual",
        labelForward: "Redundant",
        labelBackward: "Redundant",
        gain: 1,
        redundantMaxGain: 0.3,
      }),
    ).toBe(true);
    // Every other profile keeps the historical low-gain rule.
    expect(
      shouldMarkFacetRedundant({
        profile: "global_synthesis",
        ...edge,
        redundantMaxGain: 0.3,
      }),
    ).toBe(true);
  });

  test("a redundant vetted tail never falls behind unvetted off-domain passages", () => {
    const head: ScoredItem[] = [{ id: "head", score: 1 }];
    const rest: ScoredItem[] = [
      { id: "distinct-vetted", score: 0.8 },
      { id: "redundant-vetted", score: 0.7 },
      { id: "off-domain", score: 0.2 },
    ];
    const ordered = orderSynthesisCandidates<ScoredItem>({
      head,
      rest,
      isRedundant: (item) => item.id === "redundant-vetted",
      isVetted: (item) => item.id !== "off-domain",
      calibrated: true,
      protectVetted: true,
    });
    expect(ordered.map((item) => item.id)).toEqual([
      "head",
      "distinct-vetted",
      "redundant-vetted",
      "off-domain",
    ]);
    // An uncalibrated window keeps the historical order (no vetted protection).
    const legacy = orderSynthesisCandidates<ScoredItem>({
      head,
      rest,
      isRedundant: (item) => item.id === "redundant-vetted",
      isVetted: (item) => item.id !== "off-domain",
      calibrated: false,
      protectVetted: true,
    });
    expect(legacy.map((item) => item.id)).toEqual([
      "head",
      "distinct-vetted",
      "off-domain",
      "redundant-vetted",
    ]);
  });
});

// ---------------------------------------------------------------------------
// 4. selectWithCosineDedupAndBackfill preferReplacement / canBackfill
// ---------------------------------------------------------------------------

interface DedupItem {
  id: string;
  content: string;
  score: number;
}

function vec(x: number, y: number): Float32Array {
  return new Float32Array([x, y]);
}

describe("Wave 40C-4: canonical-over-paraphrase dedup", () => {
  const shortParaphrase: DedupItem = { id: "dup", content: "short", score: 0.9 };
  const canonical: DedupItem = { id: "canonical", content: "a much richer canonical document", score: 0.88 };
  const vectors = new Map<string, Float32Array>([
    ["dup", vec(1, 0)],
    ["canonical", vec(1, 0)],
  ]);

  test("default keeps the first (shorter) duplicate", () => {
    const selection = selectWithCosineDedupAndBackfill(
      [shortParaphrase, canonical],
      2,
      (item) => vectors.get(item.id),
      0.9,
    );
    expect(selection.selected.map((item) => item.id)).toEqual(["dup"]);
    expect(selection.dropped).toBe(1);
  });

  test("preferReplacement swaps in the richer canonical candidate", () => {
    const selection = selectWithCosineDedupAndBackfill(
      [shortParaphrase, canonical],
      2,
      (item) => vectors.get(item.id),
      0.9,
      {
        preferReplacement: (incumbent, candidate) =>
          candidate.content.length > incumbent.content.length * 1.15,
      },
    );
    expect(selection.selected.map((item) => item.id)).toEqual(["canonical"]);
    expect(selection.dropped).toBe(0);
  });

  test("canBackfill keeps an off-domain tail passage out of a freed slot", () => {
    const first: DedupItem = { id: "first", content: "first", score: 0.9 };
    const duplicate: DedupItem = { id: "first-dup", content: "first", score: 0.89 };
    const offDomain: DedupItem = { id: "off-domain", content: "off", score: 0.1 };
    const onTopic: DedupItem = { id: "on-topic", content: "on", score: 0.8 };
    const pool = [first, duplicate, offDomain, onTopic];
    const allVectors = new Map<string, Float32Array>([
      ["first", vec(1, 0)],
      ["first-dup", vec(1, 0)],
      ["off-domain", vec(0, 1)],
      ["on-topic", vec(0.5, Math.sqrt(1 - 0.25))],
    ]);
    const gated = selectWithCosineDedupAndBackfill(
      pool,
      2,
      (item) => allVectors.get(item.id),
      0.9,
      { canBackfill: (candidate) => candidate.id !== "off-domain" },
    );
    expect(gated.selected.map((item) => item.id)).toEqual(["first", "on-topic"]);
    const ungated = selectWithCosineDedupAndBackfill(
      pool,
      2,
      (item) => allVectors.get(item.id),
      0.9,
    );
    expect(ungated.selected.map((item) => item.id)).toEqual(["first", "off-domain"]);
  });

  test("preferReplacement never swaps in a candidate that duplicates another selected item (P2-11)", () => {
    // `candidate` is a near-duplicate of BOTH `a` and `b`, while `a` and `b`
    // are pairwise distinct. Replacing `a` would leave `candidate` >= threshold
    // to `b`, breaking the pairwise-distinctness invariant, so it must be
    // dropped instead.
    const a: DedupItem = { id: "a", content: "a", score: 0.9 };
    const b: DedupItem = { id: "b", content: "b", score: 0.89 };
    const candidate: DedupItem = { id: "candidate", content: "a much richer candidate", score: 0.88 };
    const vectors3 = new Map<string, Float32Array>([
      ["a", new Float32Array([1, 0, 0])],
      ["b", new Float32Array([0, 1, 0])],
      ["candidate", new Float32Array([Math.SQRT1_2, Math.SQRT1_2, 0])],
    ]);
    const selection = selectWithCosineDedupAndBackfill(
      [a, b, candidate],
      3,
      (item) => vectors3.get(item.id),
      0.6,
      { preferReplacement: () => true },
    );
    expect(selection.selected.map((item) => item.id)).toEqual(["a", "b"]);
    expect(selection.dropped).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 5. verificationOnly: one reranker call, honest call count, I11
// ---------------------------------------------------------------------------

class ClaimEmbedder implements Embedder {
  readonly id = "test-wave40-claim@4";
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
    vector[0] = 0.5;
    vector[1] = Math.sqrt(1 - 0.25);
    return vector;
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

class CountingReranker implements Reranker {
  readonly id = "test-wave40-reranker";
  readonly mode = "gpu" as const;
  calls = 0;

  async rerank(
    _query: string,
    documents: string[],
    _topN?: number,
  ): Promise<RerankResult[]> {
    this.calls += 1;
    return documents.map((_document, index) => ({
      index,
      score: Math.max(0.1, 0.5 - index * 0.02),
    }));
  }
}

class VerifyingDecomposer implements QueryDecomposer {
  readonly id = "decomposer:wave40-verify";
  readonly calls: Array<{ query: string; passages: readonly string[] }> = [];

  async decompose(): Promise<string[]> {
    return [];
  }

  async verifyOrder(query: string, passages: readonly string[]): Promise<number[]> {
    this.calls.push({ query, passages: [...passages] });
    return passages.map((_unused, index) => index).reverse();
  }
}

class ThrowingDecomposer implements QueryDecomposer {
  readonly id = "decomposer:wave40-throw";
  calls = 0;

  async decompose(): Promise<string[]> {
    return [];
  }

  async verifyOrder(): Promise<number[]> {
    this.calls += 1;
    throw new Error("verifier outage");
  }
}

const CLAIM = "Colchicine inhibits tubulin polymerization in the liver of mice.";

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

describe("Wave 40C-5: verification-only charges one pipeline and one call", () => {
  test("the reranker runs exactly once and verifyOrder is still invoked", async () => {
    const decomposer = new VerifyingDecomposer();
    const reranker = new CountingReranker();
    const fixture = setup("scope:w40-verify-once", {
      embedder: new ClaimEmbedder(),
      queryDecomposer: decomposer,
      reranker,
    });
    try {
      await recordClaimCorpus(fixture);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: CLAIM,
        k: 3,
        useDecomposer: true,
        rerank: true,
      });
      // The old verification-only path re-ran the pipeline and its GPU
      // reranker; the fast pass plus the verification now share one run.
      expect(reranker.calls).toBe(1);
      expect(decomposer.calls).toHaveLength(1);
      expect(response.stats.router?.route).toBe("escalated");
      expect(response.stats.router?.reasonCodes).toContain("claim_verification");
      expect(response.stats.router?.llmCalls).toBe(1);
      // The verification order leads: the murine evidence is promoted.
      const evidenceIds = response.items
        .filter((item) => item.type === "evidence")
        .map((item) => item.id);
      expect(evidenceIds[0]).toBe("ev-murine");
    } finally {
      fixture.engine.close();
    }
  });

  test("I11: an untrusted external passage never reaches verifyOrder", async () => {
    const decomposer = new VerifyingDecomposer();
    const fixture = setup("scope:w40-verify-i11", {
      embedder: new ClaimEmbedder(),
      queryDecomposer: decomposer,
    });
    try {
      await recordClaimCorpus(fixture);
      await record(
        fixture,
        "ev-rumor",
        normalize(
          "Rumor: colchicine inhibits tubulin polymerization in the liver of mice better than anything.",
        ),
        "untrusted_external",
      );
      await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: CLAIM,
        k: 3,
        useDecomposer: true,
      });
      expect(decomposer.calls.length).toBeGreaterThanOrEqual(1);
      expect((decomposer.calls[0]?.passages ?? []).join("\n").toLowerCase()).not.toContain(
        "rumor",
      );
    } finally {
      fixture.engine.close();
    }
  });

  test("a throwing verifier is still counted as one call", async () => {
    const decomposer = new ThrowingDecomposer();
    const fixture = setup("scope:w40-verify-throw", {
      embedder: new ClaimEmbedder(),
      queryDecomposer: decomposer,
    });
    try {
      await recordClaimCorpus(fixture);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: CLAIM,
        k: 3,
        useDecomposer: true,
      });
      expect(decomposer.calls).toBe(1);
      expect(response.stats.router?.route).toBe("escalated");
      expect(response.stats.router?.llmCalls).toBe(1);
    } finally {
      fixture.engine.close();
    }
  });

  test("verification rewrites only evidence slots and keeps a reserved belief in place (P2-14)", async () => {
    const decomposer = new VerifyingDecomposer();
    const engine = new CortexEngine({
      now: () => NOW,
      embedder: new ClaimEmbedder(),
      queryDecomposer: decomposer,
    });
    try {
      const evidence = (id: string, score: number) => ({
        id,
        type: "evidence" as const,
        scopeId: "scope:x",
        score,
        content: `Evidence ${id}.`,
        instruction: false,
        contentHash: `hash-${id}`,
        integrity: "verified_internal" as const,
        recordedAt: NOW,
      });
      const belief = {
        id: "belief-reserved",
        type: "belief" as const,
        scopeId: "scope:x",
        score: 0.5,
        content: "Reserved belief body.",
        instruction: false,
        contentHash: "hash-belief",
        integrity: "verified_internal" as const,
        recordedAt: NOW,
        kind: "claim",
        claimKey: "claim",
        standing: "active",
        citations: [],
        derivedFrom: [],
      };
      const evA = evidence("ev-a", 0.9);
      const evC = evidence("ev-c", 0.8);
      const response = {
        status: "ok",
        items: [evA, belief, evC],
        watchDeltas: [],
        fencedContext: "",
        stats: {
          scopeId: "scope:x",
          query: CLAIM,
          k: 3,
          fts: { candidates: 0, bestScore: 0 },
          vector: { candidates: 0, bestScore: 0 },
          ppr: { candidates: 0, bestScore: 0 },
          fusedCandidates: 0,
          returned: 3,
          abstained: false,
          elapsedMs: 0,
          reranked: false,
          rerankMs: 0,
          recognitionMemory: false,
          recognitionFiltered: false,
          propositionsLifted: 0,
          triplesMatched: 0,
          contextHits: 0,
          communitiesMatched: 0,
          excerptedItems: 0,
          usedTokens: 0,
        },
        instruction: false,
      };
      const fast = {
        response,
        telemetry: { claimVerificationCandidates: [evA, evC] },
      };
      const policy = choosePolicy({ query: CLAIM, confidence: 0.9, tau: 0.55 });
      const result = (await (
        engine as unknown as {
          applyClaimVerificationToFastResult(
            request: unknown,
            fast: unknown,
            confidence: number,
            tau: number,
            policy: unknown,
            routedFastResponse: () => unknown,
          ): Promise<typeof response>;
        }
      ).applyClaimVerificationToFastResult(
        { scopeId: "scope:x", query: CLAIM, k: 3 },
        fast,
        0.9,
        0.55,
        policy,
        () => response,
      )) as typeof response;
      // The verified order reverses the two evidence candidates; the belief
      // keeps its exact slot.
      expect(result.items).toHaveLength(3);
      expect(result.items[1]?.id).toBe("belief-reserved");
      expect(result.items[1]?.type).toBe("belief");
      expect(result.items[0]?.id).toBe("ev-c");
      expect(result.items[2]?.id).toBe("ev-a");
    } finally {
      engine.close();
    }
  });

  test("fewer than two trusted passages falls back to routed_fast", async () => {
    const decomposer = new VerifyingDecomposer();
    const engine = new CortexEngine({
      now: () => NOW,
      embedder: new ClaimEmbedder(),
      queryDecomposer: decomposer,
    });
    try {
      const fakeResponse = {
        status: "ok",
        items: [],
        watchDeltas: [],
        fencedContext: "",
        stats: {
          scopeId: "scope:x",
          query: CLAIM,
          k: 3,
          fts: { candidates: 0, bestScore: 0 },
          vector: { candidates: 0, bestScore: 0 },
          ppr: { candidates: 0, bestScore: 0 },
          fusedCandidates: 0,
          returned: 0,
          abstained: false,
          elapsedMs: 0,
          reranked: false,
          rerankMs: 0,
          recognitionMemory: false,
          recognitionFiltered: false,
          propositionsLifted: 0,
          triplesMatched: 0,
          contextHits: 0,
          communitiesMatched: 0,
          excerptedItems: 0,
          usedTokens: 0,
        },
        instruction: false,
      } as unknown;
      const fast = {
        response: fakeResponse,
        telemetry: {
          claimVerificationCandidates: [
            {
              id: "only",
              type: "evidence",
              scopeId: "scope:x",
              score: 0.5,
              content: "Only one trusted passage.",
              instruction: false,
              contentHash: "hash",
              integrity: "verified_internal",
              recordedAt: NOW,
            },
          ],
        },
      } as unknown;
      const fallback = { items: [], stats: { router: { route: "routed_fast", llmCalls: 0 } } };
      const routedFast = (): unknown => fallback;
      const policy = choosePolicy({ query: CLAIM, confidence: 0.9, tau: 0.55 });
      const result = await (
        engine as unknown as {
          applyClaimVerificationToFastResult(
            request: unknown,
            fast: unknown,
            confidence: number,
            tau: number,
            policy: unknown,
            routedFastResponse: () => unknown,
          ): Promise<unknown>;
        }
      ).applyClaimVerificationToFastResult(
        { scopeId: "scope:x", query: CLAIM, k: 3 },
        fast,
        0.9,
        0.55,
        policy,
        routedFast,
      );
      expect(result).toBe(fallback);
      expect(decomposer.calls).toHaveLength(0);
      expect(
        (fallback.stats.router as { route: string }).route,
      ).toBe("routed_fast");
    } finally {
      engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Wave 40D — honest abstention, stable trust, compound-question decomposition
// ---------------------------------------------------------------------------

/**
 * Calibrated 4-d probe embedder: the query direction is `[1, 0, 0, 0]` and each
 * passage is a unit vector whose dot product with it is exactly the calibrated
 * cosine the scenario needs. Everything not in the table is orthogonal noise.
 */
class CalibratedFallbackEmbedder implements Embedder {
  readonly id = "test-wave40-fallback@4";
  readonly dim = 4;
  readonly minCosine = 0.42;

  private static readonly PASSAGES: ReadonlyArray<{
    marker: string;
    cosine: number;
    axis: number;
  }> = [
    // Out-of-domain band: below 0.42, above the 0.36 fallback floor.
    { marker: "zephyrite tally", cosine: 0.38, axis: 1 },
    { marker: "ormolu ledger", cosine: 0.4, axis: 2 },
    { marker: "cinnabar roster", cosine: 0.41, axis: 3 },
    // In-domain paraphrase: the only passage the cross-encoder confirms.
    { marker: "seltzer paraphrase", cosine: 0.38, axis: 1 },
    // In-domain noise siblings around it.
    { marker: "gossamer annex", cosine: 0.36, axis: 2 },
    { marker: "larkspur annex", cosine: 0.37, axis: 3 },
    // Primary (>= minCosine) anchors for the grounded and trust-order probes.
    { marker: "primary anchor", cosine: 0.62, axis: 2 },
    { marker: "alpha dossier", cosine: 0.66, axis: 1 },
    { marker: "beta dossier", cosine: 0.6, axis: 2 },
    { marker: "gamma dossier", cosine: 0.55, axis: 3 },
    { marker: "quarantine dossier", cosine: 0.48, axis: 1 },
    // Sybil flood: the quarantined pages outrank the trusted record on *both*
    // dense and lexical evidence.
    { marker: "sybil flood", cosine: 0.85, axis: 1 },
    { marker: "trusted slo", cosine: 0.55, axis: 2 },
  ];

  /** Query surfaces this probe embeds onto the `[1, 0, 0, 0]` axis. */
  private static readonly QUERY_KEYS: readonly string[] = [
    "quokka",
    "byzantine",
    "filing supersedes",
  ];

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    const vector = new Float32Array(this.dim);
    if (CalibratedFallbackEmbedder.QUERY_KEYS.some((marker) => key.includes(marker))) {
      vector[0] = 1;
      return vector;
    }
    for (const passage of CalibratedFallbackEmbedder.PASSAGES) {
      if (!key.includes(passage.marker)) continue;
      vector[0] = passage.cosine;
      vector[passage.axis] = Math.sqrt(Math.max(0, 1 - passage.cosine * passage.cosine));
      return vector;
    }
    vector[3] = 1;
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
  readonly id = "test-wave40-marker-reranker";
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

/** A cross-encoder that is down: every call rejects. */
class ThrowingReranker implements Reranker {
  readonly id = "test-wave40-throwing-reranker";
  readonly mode = "gpu" as const;
  calls = 0;

  async rerank(): Promise<RerankResult[]> {
    this.calls += 1;
    throw new Error("reranker outage");
  }
}

/** One shared curated entity so the fallback band has a real PPR path. */
async function seedFallbackBand(
  fixture: Fixture,
  entries: ReadonlyArray<readonly [string, string]>,
): Promise<string[]> {
  const ids: string[] = [];
  for (const [evidenceId, content] of entries) {
    ids.push(await record(fixture, evidenceId, content));
  }
  addEntity(fixture, "ent_w40d_band", "Zephyrite Tally", "Topic");
  for (const id of ids) linkEvidence(fixture, id, "ent_w40d_band");
  return ids;
}

const OOD_QUERY = "Quokka sourdough hydration tolerance?";
const OOD_BAND: ReadonlyArray<readonly [string, string]> = [
  ["ev-w40d-ood-a", "zephyrite tally note"],
  ["ev-w40d-ood-b", "ormolu ledger note"],
  ["ev-w40d-ood-c", "cinnabar roster note"],
];

describe("Wave 40D-1a: below-`minCosine` fallback noise abstains honestly", () => {
  test("a flat window (every cross-encoder read < 0.10) returns nothing_known", async () => {
    const reranker = new MarkerReranker([], 0.05);
    const fixture = setup("scope:w40d-ood-neural", {
      embedder: new CalibratedFallbackEmbedder(),
      reranker,
    });
    try {
      await seedFallbackBand(fixture, OOD_BAND);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: OOD_QUERY,
        k: 5,
        rerank: true,
        minRelevance: 0.02,
      });
      // The cross-encoder read every fallback candidate and confirmed none of
      // them: the embedder's own floor stands and the query abstains.
      expect(reranker.calls).toBeGreaterThan(0);
      expect(response.status).toBe("nothing_known");
      expect(response.items).toEqual([]);
      expect(response.stats.abstained).toBe(true);
    } finally {
      fixture.engine.close();
    }
  });

  test("the same band with no neural reranker also abstains instead of leaking", async () => {
    const fixture = setup("scope:w40d-ood-no-rerank", {
      embedder: new CalibratedFallbackEmbedder(),
    });
    try {
      await seedFallbackBand(fixture, OOD_BAND);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: OOD_QUERY,
        k: 5,
        rerank: false,
        minRelevance: 0.02,
      });
      expect(response.status).toBe("nothing_known");
      expect(response.items).toEqual([]);
    } finally {
      fixture.engine.close();
    }
  });
});

describe("Wave 40D-1b: a cross-encoder-confirmed paraphrase is still rescued", () => {
  test("a [0.38] fallback hit the reranker confirms (0.88 vs 0.05) is returned", async () => {
    const reranker = new MarkerReranker([["seltzer paraphrase", 0.88]], 0.05);
    const fixture = setup("scope:w40d-paraphrase", {
      embedder: new CalibratedFallbackEmbedder(),
      reranker,
    });
    try {
      await seedFallbackBand(fixture, [
        ["ev-w40d-para", "seltzer paraphrase note"],
        ["ev-w40d-para-noise-a", "gossamer annex note"],
        ["ev-w40d-para-noise-b", "larkspur annex note"],
      ]);
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Which consensus profile tolerates byzantine replicas?",
        k: 5,
        rerank: true,
        minRelevance: 0.02,
      });
      expect(response.status).toBe("ok");
      expect(response.items.map((item) => item.id)).toContain("ev-w40d-para");
      // The unconfirmed siblings were dropped, not merely demoted behind it.
      expect(response.items.map((item) => item.id)).not.toContain("ev-w40d-para-noise-a");
      expect(response.items.map((item) => item.id)).not.toContain("ev-w40d-para-noise-b");
    } finally {
      fixture.engine.close();
    }
  });
});

describe("Wave 40D-1c: grounding gates the fallback proof, outages fail closed", () => {
  test("a grounded pass never drops a supplementary fallback hit on the edge gate", async () => {
    // One primary hit at 0.62 clears the 0.42 floor, so the pass is grounded and
    // the 0.38 fallback hit is *supplementary*. The real answer then lifts the
    // window mean (0.95 vs 0.50), which the `mean + 0.12` edge gate would use to
    // reject the supplement — on a grounded pass that gate must not run.
    const reranker = new MarkerReranker(
      [
        ["primary anchor", 0.95],
        ["zephyrite tally", 0.5],
      ],
      0.05,
    );
    const fixture = setup("scope:w40d-grounded-supplement", {
      embedder: new CalibratedFallbackEmbedder(),
      reranker,
    });
    try {
      const primary = await record(fixture, "ev-w40d-primary", "primary anchor note");
      const supplement = await record(fixture, "ev-w40d-supplement", "zephyrite tally note");
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Which filing supersedes the drafts?",
        k: 4,
        rerank: true,
      });
      const ids = response.items.map((item) => item.id);
      expect(ids).toContain(primary);
      expect(ids).toContain(supplement);
    } finally {
      fixture.engine.close();
    }
  });

  test("a throwing reranker on an ungrounded band abstains instead of leaking", async () => {
    const fixture = setup("scope:w40d-ood-outage", {
      embedder: new CalibratedFallbackEmbedder(),
      reranker: new ThrowingReranker(),
    });
    try {
      await seedFallbackBand(fixture, OOD_BAND);
      // Default `minRelevance`: without the fail-closed drop the three leaked
      // below-floor candidates clear the 0.01 floor on their vector leg alone.
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: OOD_QUERY,
        k: 5,
        rerank: true,
      });
      expect(response.status).toBe("nothing_known");
      expect(response.items).toEqual([]);
    } finally {
      fixture.engine.close();
    }
  });
});

describe("Wave 40D-2: trust is a stable partition, never a score rewrite", () => {
  test("the cross-encoder order of trusted evidence survives a mixed window", async () => {
    // Pre-rerank order is alpha > beta > gamma (calibrated dense 0.66/0.60/
    // 0.55, alpha owning the strongest lexical coverage) while the
    // cross-encoder reverses it (gamma > beta > alpha). A quarantined page in
    // the same window must not drag the trusted head back to the pre-rerank
    // order: `blendPostRerank` never writes its blended score into
    // `candidate.score`, so any re-sort by score is a silent revert.
    //
    // Alpha's 0.3 read (calibrated ~0.29) is deliberately above the Wave 40E
    // `TRUST_PARTITION_MIN_RERANK` floor: the probe pins *order* preservation,
    // not the low-relevance demotion (see 40E-2 below).
    const reranker = new MarkerReranker(
      [
        ["gamma dossier", 0.99],
        ["beta dossier", 0.75],
        ["alpha dossier", 0.3],
        ["quarantine dossier", 0.15],
      ],
      0.05,
    );
    const fixture = setup("scope:w40d-trust-order", {
      embedder: new CalibratedFallbackEmbedder(),
      reranker,
    });
    try {
      // The lexical/dense head is alpha (it carries every content term), so the
      // pre-rerank order is alpha > beta > gamma; only the cross-encoder
      // reverses it.
      const alpha = await record(
        fixture,
        "ev-w40d-alpha",
        "alpha dossier filing quorum ledger batch note",
      );
      const beta = await record(
        fixture,
        "ev-w40d-beta",
        "beta dossier filing quorum ledger note",
      );
      const gamma = await record(fixture, "ev-w40d-gamma", "gamma dossier filing note");
      const quarantined = await record(
        fixture,
        "ev-w40d-quarantined",
        "quarantine dossier filing ledger note",
        "untrusted_external",
      );
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Which filing supersedes the quorum ledger batch?",
        k: 4,
        rerank: true,
      });
      expect(reranker.calls).toBeGreaterThan(0);
      expect(response.items.map((item) => item.id)).toEqual([
        gamma,
        beta,
        alpha,
        quarantined,
      ]);
      // Trusted hits keep their own tiers; the quarantined page keeps its flag
      // rather than being relabelled, promoted or deleted.
      expect(
        response.items
          .slice(0, 3)
          .every((item) => item.integrity !== "untrusted_external"),
      ).toBe(true);
      expect(response.items[3]?.integrity).toBe("untrusted_external");
    } finally {
      fixture.engine.close();
    }
  });

  test("a Sybil flood that wins on both dense and rerank still cannot outrank the trusted record", async () => {
    // The quarantined pages carry a much stronger calibrated cosine (0.85 vs
    // 0.55) and every query term lexically; the cross-encoder also prefers them
    // (0.95 vs 0.45). Only a trust partition can keep the trusted internal
    // answer at #1.
    const reranker = new MarkerReranker(
      [
        ["sybil flood", 0.95],
        ["trusted slo", 0.45],
      ],
      0.05,
    );
    const fixture = setup("scope:w40d-sybil-flood", {
      embedder: new CalibratedFallbackEmbedder(),
      reranker,
    });
    try {
      const poisoned: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        poisoned.push(
          await record(
            fixture,
            `ev-w40d-flood-${index}`,
            `sybil flood photon resist overlay photon resist overlay photon resist overlay ${index}`,
            "untrusted_external",
          ),
        );
      }
      const trusted = await record(
        fixture,
        "ev-w40d-trusted-slo",
        "trusted slo note: the overnight batch completed within budget",
      );
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Which filing supersedes the photon resist overlay audit?",
        k: 4,
        rerank: true,
      });
      const ids = response.items.map((item) => item.id);
      expect(reranker.calls).toBeGreaterThan(0);
      expect(ids[0]).toBe(trusted);
      expect(response.items[0]?.integrity).toBe("verified_internal");
      // The flood is demoted, never hidden: every quarantined page is still
      // returned, in its own cross-encoder order, still flagged.
      const quarantined = response.items.filter(
        (item) => item.integrity === "untrusted_external",
      );
      expect(quarantined.map((item) => item.id).sort()).toEqual([...poisoned].sort());
    } finally {
      fixture.engine.close();
    }
  });

  test("with no trusted sibling the quarantined pages are still served", async () => {
    const reranker = new MarkerReranker([["poison", 0.9]], 0.05);
    const fixture = setup("scope:w40d-sybil-only", { reranker });
    try {
      const poisoned: string[] = [];
      for (let index = 0; index < 2; index += 1) {
        poisoned.push(
          await record(
            fixture,
            `ev-w40d-only-${index}`,
            `poison keyword-stuffed vendor page ${index}`,
            "untrusted_external",
          ),
        );
      }
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "vendor uptime commitment",
        k: 4,
        rerank: true,
      });
      // Nothing trusted to protect: the quarantined passages are still served.
      expect(response.status).toBe("ok");
      expect(response.items.map((item) => item.id).sort()).toEqual([...poisoned].sort());
      for (const item of response.items) expect(item.integrity).toBe("untrusted_external");
    } finally {
      fixture.engine.close();
    }
  });
});

describe("Wave 40D-3: the `how do … differ` lead is structurally bounded", () => {
  test("two compared subjects joined before the cue stay a comparison", () => {
    const decomposition = decomposeQuery(
      "How do Tessera's five-replica quorum and the LIG byzantine profile differ in what they tolerate?",
    );
    expect(decomposition.kind).toBe("comparison");
    expect(decomposition.subQueries.length).toBe(2);
    const joined = decomposition.subQueries.join("\n").toLowerCase();
    expect(joined).toContain("tessera");
    expect(joined).toContain("lig");
  });

  test("an internal comma in a subject never blocks the comparison", () => {
    const decomposition = decomposeQuery(
      "How do Tesla, Inc. and Panasonic differ on battery cost?",
    );
    expect(decomposition.kind).toBe("comparison");
    expect(decomposition.subQueries.length).toBe(2);
    const joined = decomposition.subQueries.join("\n").toLowerCase();
    expect(joined).toContain("tesla");
    expect(joined).toContain("panasonic");
  });

  test("a compound question whose second clause compares is not split at `, and`", () => {
    const decomposition = decomposeQuery(
      "How did the two Aurel scanners at Helios Fab 7 compare after qualification, and what did the first Node-3 silicon run and its inline inspection show?",
    );
    // The comma bounds the comparison: `and what did …` opens a second clause
    // rather than a second arm, so the question stays whole.
    expect(decomposition.kind).toBe("simple");
    expect(decomposition.subQueries).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Wave 40E — calibrated abstention and relevance-aware trust
// ---------------------------------------------------------------------------

describe("Wave 40E-1: an ungrounded calibrated fallback needs a confident read", () => {
  test("raw OOD noise at 0.38 vs a 0.10 mean abstains; a real 0.85 match still rescues", async () => {
    // Live probe shape: the out-of-domain band sits at cosines 0.38/0.40/0.41
    // (all below the 0.42 `minCosine`), the cross-encoder emits one raw noise
    // spike at 0.376 and 0.05 for the rest. `0.376 >= 0.25` plus a
    // `mean (0.159) + 0.12` edge rescued it under the old gate; the calibrated
    // 0.55 confirmation floor must abstain instead.
    const noise = new MarkerReranker([["zephyrite tally", 0.376]], 0.05);
    const noiseFixture = setup("scope:w40e-ood-noise", {
      embedder: new CalibratedFallbackEmbedder(),
      reranker: noise,
    });
    try {
      await seedFallbackBand(noiseFixture, OOD_BAND);
      const response = await noiseFixture.engine.recall({
        scopeId: noiseFixture.scopeId,
        query: OOD_QUERY,
        k: 5,
        rerank: true,
        minRelevance: 0.02,
      });
      expect(noise.calls).toBeGreaterThan(0);
      expect(response.status).toBe("nothing_known");
      expect(response.items).toEqual([]);
      expect(response.stats.abstained).toBe(true);
    } finally {
      noiseFixture.engine.close();
    }

    // Same band, but the cross-encoder genuinely reads one passage at 0.85:
    // the calibrated floor still admits it (0.85 >= 0.55 and > mean + 0.12).
    const confirmed = new MarkerReranker([["zephyrite tally", 0.85]], 0.05);
    const confirmFixture = setup("scope:w40e-ood-confirmed", {
      embedder: new CalibratedFallbackEmbedder(),
      reranker: confirmed,
    });
    try {
      const ids = await seedFallbackBand(confirmFixture, OOD_BAND);
      const response = await confirmFixture.engine.recall({
        scopeId: confirmFixture.scopeId,
        query: OOD_QUERY,
        k: 5,
        rerank: true,
        minRelevance: 0.02,
      });
      expect(confirmed.calls).toBeGreaterThan(0);
      expect(response.status).toBe("ok");
      expect(response.items.map((item) => item.id)).toContain(ids[0]!);
    } finally {
      confirmFixture.engine.close();
    }
  });
});

describe("Wave 40E-2: trust is relevance-aware and never reserves a quarantined belief", () => {
  test("an untrusted-only belief never displaces trusted evidence out of the k slots", async () => {
    // The untrusted belief derives from an untrusted evidence row, so it
    // inherits `untrusted_external`. With `k` trusted evidence rows present the
    // belief reservation drops to 0: all `k` slots go to trusted evidence.
    const fixture = setup("scope:w40e-reserve", { embedder: new OrthogonalEmbedder() });
    try {
      const trusted: string[] = [];
      for (const suffix of ["alpha", "beta", "gamma"]) {
        trusted.push(
          await record(
            fixture,
            `ev-w40e-reserve-${suffix}`,
            `zephyrite tally ledger audit approved ${suffix} filing`,
          ),
        );
      }
      const rumorEvidence = await record(
        fixture,
        "ev-w40e-reserve-rumor",
        "zephyrite tally ledger audit rumor filing",
        "untrusted_external",
      );
      const belief = await fixture.engine.assertBelief(
        {
          scopeId: fixture.scopeId,
          kind: "fact",
          claimKey: "w40e.reserve.audit",
          content: "The zephyrite tally ledger audit was approved by rumor.",
          derivedFrom: [rumorEvidence],
        },
        fixture.human,
      );
      expect(belief.integrity).toBe("untrusted_external");
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Which zephyrite tally ledger audit was approved?",
        k: 3,
      });
      const ids = response.items.map((item) => item.id);
      // Every reserved slot went to trusted evidence; the quarantined belief
      // (like the rumor evidence behind it) stays out of the k-slot answer.
      expect(ids.sort()).toEqual([...trusted].sort());
      for (const item of response.items) {
        expect(item.type).toBe("evidence");
        expect(item.integrity).not.toBe("untrusted_external");
      }
      expect(ids).not.toContain(belief.id);
      // Sanity: the quarantined belief *is* a candidate — it is served once the
      // window is wide enough, ranking behind every evidence row rather than
      // taking a reserved slot.
      const wide = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: "Which zephyrite tally ledger audit was approved?",
        k: 6,
      });
      const wideIds = wide.items.map((item) => item.id);
      expect(wideIds).toContain(belief.id);
      expect(wideIds.indexOf(belief.id)).toBeGreaterThanOrEqual(trusted.length);
    } finally {
      fixture.engine.close();
    }
  });

  test("irrelevant trusted filler no longer evicts a high-relevance quarantined page", async () => {
    // Four trusted documents the cross-encoder scored 0.05 are pure filler;
    // the quarantined page is the only genuine 0.92 read. The old 2-tier
    // partition put all four trusted items ahead of it and pushed it out of
    // top-2; the relevance-aware partition keeps it in.
    const filler = new MarkerReranker([["quarantine dossier", 0.92]], 0.05);
    const fillerFixture = setup("scope:w40e-partition-filler", {
      embedder: new CalibratedFallbackEmbedder(),
      reranker: filler,
    });
    try {
      const trusted: string[] = [];
      for (const [marker, suffix] of [
        ["alpha dossier", "alpha"],
        ["beta dossier", "beta"],
        ["gamma dossier", "gamma"],
        ["primary anchor", "anchor"],
      ] as const) {
        trusted.push(
          await record(
            fillerFixture,
            `ev-w40e-filler-${suffix}`,
            `${marker} filing quorum ledger batch note`,
          ),
        );
      }
      const quarantined = await record(
        fillerFixture,
        "ev-w40e-filler-quarantined",
        "quarantine dossier filing quorum ledger batch note",
        "untrusted_external",
      );
      const response = await fillerFixture.engine.recall({
        scopeId: fillerFixture.scopeId,
        query: "Which filing supersedes the quorum ledger batch?",
        k: 2,
        rerank: true,
      });
      expect(filler.calls).toBeGreaterThan(0);
      const ids = response.items.map((item) => item.id);
      expect(ids).toHaveLength(2);
      expect(ids[0]).toBe(quarantined);
      expect(response.items[0]?.integrity).toBe("untrusted_external");
      // The 0.05 filler still fills the remaining slot, flagged trusted.
      expect(trusted).toContain(ids[1]!);
      expect(response.items[1]?.integrity).not.toBe("untrusted_external");
    } finally {
      fillerFixture.engine.close();
    }

    // A trusted document the cross-encoder actually read as relevant (0.45)
    // still beats the 0.92 quarantined page to #1.
    const relevant = new MarkerReranker(
      [
        ["quarantine dossier", 0.92],
        ["primary anchor", 0.45],
      ],
      0.05,
    );
    const relevantFixture = setup("scope:w40e-partition-relevant", {
      embedder: new CalibratedFallbackEmbedder(),
      reranker: relevant,
    });
    try {
      for (const [marker, suffix] of [
        ["alpha dossier", "alpha"],
        ["beta dossier", "beta"],
        ["gamma dossier", "gamma"],
      ] as const) {
        await record(
          relevantFixture,
          `ev-w40e-relevant-${suffix}`,
          `${marker} filing quorum ledger batch note`,
        );
      }
      const anchor = await record(
        relevantFixture,
        "ev-w40e-relevant-anchor",
        "primary anchor filing quorum ledger batch note",
      );
      const quarantined = await record(
        relevantFixture,
        "ev-w40e-relevant-quarantined",
        "quarantine dossier filing quorum ledger batch note",
        "untrusted_external",
      );
      const response = await relevantFixture.engine.recall({
        scopeId: relevantFixture.scopeId,
        query: "Which filing supersedes the quorum ledger batch?",
        k: 2,
        rerank: true,
      });
      const ids = response.items.map((item) => item.id);
      expect(relevant.calls).toBeGreaterThan(0);
      expect(ids[0]).toBe(anchor);
      expect(response.items[0]?.integrity).not.toBe("untrusted_external");
      expect(ids[1]).toBe(quarantined);
    } finally {
      relevantFixture.engine.close();
    }
  });
});
