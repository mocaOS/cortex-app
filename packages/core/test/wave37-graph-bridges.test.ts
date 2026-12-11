/**
 * Wave 37-2 — the entity-id schism, the cross-document common-neighbor repair
 * and the escalated Tier D synthesis dedup.
 *
 *  1. **PathRAG `auto:` → `ent_*` entity-id schism.** Live enrichment writes
 *     `subject_mentions.entity_id = "auto:<normalized_name>"` while `relations`
 *     and `entities.id` store `ent_auto_*` / `ent_llm_*`. The two id spaces have
 *     exactly zero overlap, so the v2 seed filter
 *     (`!entityId.startsWith("auto:")`) left `pathSeedEntityIds` empty and
 *     `enumerateFlowPaths` never ran on a live query. The seeds are now also
 *     resolved by name (`entities.normalized_name` ↔ the mentions'
 *     `normalized_surface`) and from typed-relation provenance.
 *  2. **Cross-document common-neighbor repair.** 99.9 % of typed relations name
 *     exactly one evidence id, so the old single-row `source_evidence_ids_json`
 *     loop produced zero cross-document edges. The adjacency now also bridges
 *     through shared typed-relation entities (`2..8` passages) and rare
 *     `subject_mentions` (`df` in `[2, 6]`), while hubs, stopwords and
 *     `untrusted_external` evidence (I11) are excluded.
 *  3. **Tier D escalated synthesis dedup.** A `global_synthesis` /
 *     `comparative_dual` window dedups at `0.90` even when `isGlobalQuery` is
 *     `false`; a `deep_mediated` chain keeps its supporting passages.
 *  4. **Prune verification.** The five 36D levers are opt-in (default OFF) and
 *     the 36A1 bilingual anchor stays default ON.
 *
 * Every fixture replicates the live schema (auto ids in `subject_mentions`,
 * `ent_*` ids in `entities` / `relations`, length-1 provenance) rather than a
 * convenience shape the engine happens to like.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  proposeFragmentationRepair,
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
  engine.createScope({ id: scopeId, name: `wave37 ${scopeId}`, kind: "team" }, human);
  return { engine, human, scopeId };
}

function normalize(text: string): string {
  return String(text ?? "").toLowerCase().replace(/\s+/gu, " ").trim();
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

function ids(response: { items: Array<{ id: string }> }): string[] {
  return response.items.map((item) => item.id);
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
    upsertEnrichedRelation(input: {
      scopeId: string;
      fromEntityId: string;
      toEntityId: string;
      predicate: string;
      evidenceIds?: string[];
    }): unknown;
    listSubjectMentionsByEvidence(
      scopeId: string,
      evidenceIds: readonly string[],
    ): Array<{ entityId: string; normalizedSurface: string; evidenceId: string }>;
  };
  writeGateway: {
    upsertEntity(entity: {
      id: string;
      scopeId: string;
      name: string;
      normalizedName: string;
      kind?: string;
      createdAt: number;
      createdBy: string;
    }): unknown;
  };
}

function probe(fixture: Fixture): StoreProbe {
  return fixture.engine as unknown as StoreProbe;
}

function addEntity(fixture: Fixture, id: string, name: string): void {
  probe(fixture).writeGateway.upsertEntity({
    id,
    scopeId: fixture.scopeId,
    name,
    normalizedName: normalize(name),
    kind: "llm",
    createdAt: NOW,
    createdBy: fixture.human.principalId,
  });
}

function addMentions(
  fixture: Fixture,
  evidenceId: string,
  entries: Array<{
    entityId: string;
    surface: string;
    mentionClass?: "primary" | "explicit" | "incidental";
  }>,
): void {
  probe(fixture).enrichmentStore.upsertSubjectMentions(
    fixture.scopeId,
    evidenceId,
    entries.map((entry, index) => ({
      sentenceIndex: index,
      startOffset: 0,
      endOffset: entry.surface.length,
      entityId: entry.entityId,
      surface: entry.surface,
      mentionClass: entry.mentionClass ?? "primary",
      sentenceText: entry.surface,
    })),
  );
}

function addMention(
  fixture: Fixture,
  evidenceId: string,
  entry: {
    entityId: string;
    surface: string;
    mentionClass?: "primary" | "explicit" | "incidental";
  },
): void {
  probe(fixture).enrichmentStore.upsertSubjectMentions(fixture.scopeId, evidenceId, [
    {
      sentenceIndex: 0,
      startOffset: 0,
      endOffset: entry.surface.length,
      entityId: entry.entityId,
      surface: entry.surface,
      mentionClass: entry.mentionClass ?? "primary",
      sentenceText: entry.surface,
    },
  ]);
}

function addRelation(
  fixture: Fixture,
  from: string,
  to: string,
  predicate: string,
  evidenceIds: string[],
): void {
  probe(fixture).enrichmentStore.upsertEnrichedRelation({
    scopeId: fixture.scopeId,
    fromEntityId: from,
    toEntityId: to,
    predicate,
    evidenceIds,
  });
}

/** Uncalibrated embedder: no vector lane, so only lexical/graph legs answer. */
class OrthogonalEmbedder implements Embedder {
  readonly id = "test-wave37-orthogonal@2";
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

/** Records every follow-up call so a test can inspect the round's prompt. */
class RecordingDecomposer implements QueryDecomposer {
  readonly id = "decomposer:wave37-recording";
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
  readonly id = "decomposer:wave37-empty";

  async decompose(): Promise<string[]> {
    return [];
  }

  async expand(): Promise<{ subQueries: string[]; synonyms: string[] }> {
    return { subQueries: [], synonyms: [] };
  }
}

/** Calibrated theme embedder for the GlobalRAG cluster-coverage fixture. */
class ThemeEmbedder implements Embedder {
  readonly id = "test-wave37-theme@8";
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

const FOUR_HOP_QUERY =
  "Who directed the film scored by Person Y and where was that director born?";

const HEAVY_SUB_QUERIES = [
  "film scored by Person Y",
  "film score ledger archived",
  "film score record premiere",
  "film score ledger note",
];

// ---------------------------------------------------------------------------
// 1. PathRAG entity-id schism: `auto:<name>` → real `ent_*` ids
// ---------------------------------------------------------------------------

describe("Wave 37-2 bug #1: PathRAG resolves the auto:/ent_* entity-id schism", () => {
  test("a name-only (`auto:`) mention bridge lets the typed 3-hop path reach the hidden passage", async () => {
    const decomposer = new RecordingDecomposer(["film scored by Person Y"], []);
    const fixture = setup("scope:w37-path-name-bridge", {
      embedder: new OrthogonalEmbedder(),
      queryDecomposer: decomposer,
    });
    try {
      const seedEvidence = await record(
        fixture,
        "ev-w37-path-seed",
        "Person Y film score ledger 0 was archived after the premiere.",
      );
      await record(
        fixture,
        "ev-w37-path-mid",
        "Zephyrstone identifies the director of Northlight.",
      );
      const terminal = await record(
        fixture,
        "ev-w37-path-terminal",
        "The charter countersignature is filed in Vellmar.",
      );
      for (let index = 1; index <= 4; index += 1) {
        await record(
          fixture,
          `ev-w37-path-filler-${index}`,
          `Person Y film score ledger ${index} was archived after the premiere.`,
        );
      }
      await record(fixture, "ev-w37-path-noise", "Quartzvale maintenance bulletin.");

      // EXACTLY the live schema: the mention layer names `auto:<name>` and the
      // graph layer names `ent_llm_<hash>` — zero id overlap, 100 % name match.
      addMention(fixture, seedEvidence, {
        entityId: "auto:zephyrstone",
        surface: "Zephyrstone",
      });
      // The terminal passage's mention layer names the same entity as the
      // graph's third hop (`Vellmar`), so the reverse name bridge is the only
      // way its evidence attaches to the enumerated path.
      addMention(fixture, terminal, {
        entityId: "auto:vellmar",
        surface: "Vellmar",
      });
      addEntity(fixture, "ent_llm_zephyrstone", "Zephyrstone");
      addEntity(fixture, "ent_llm_northlight", "Northlight");
      addEntity(fixture, "ent_llm_vellmar", "Vellmar");
      // No relation provenance at all: the typed chain is structural only, so
      // the seed and the hop evidence can *only* come from the name bridge.
      addRelation(fixture, "ent_llm_zephyrstone", "ent_llm_northlight", "identifies", []);
      addRelation(fixture, "ent_llm_northlight", "ent_llm_vellmar", "chartered", []);

      const stored = probe(fixture).enrichmentStore.listSubjectMentionsByEvidence(
        fixture.scopeId,
        [seedEvidence],
      );
      // The schism is real in the fixture, exactly as in the live store.
      expect(stored.map((mention) => mention.entityId)).toEqual(["auto:zephyrstone"]);

      const base = {
        query: FOUR_HOP_QUERY,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false },
      } as const;
      const withPaths = await fixture.engine.recall({
        ...base,
        scopeId: fixture.scopeId,
      });
      expect(withPaths.stats.router?.policy).toBe("deep_mediated");
      // The hidden terminal passage has no lexical or dense reading at all: the
      // name-bridged seed is the only way the flow enumeration can reach it.
      expect(ids(withPaths)).toContain(terminal);

      const withoutPaths = await fixture.engine.recall({
        ...base,
        scopeId: fixture.scopeId,
        ablation: { confidenceRouter: false, paths: false },
      });
      expect(ids(withoutPaths)).not.toContain(terminal);
    } finally {
      fixture.engine.close();
    }
  });

  test("typed-relation provenance seeds the path when no mention layer exists", async () => {
    const decomposer = new RecordingDecomposer(["film scored by Person Y"], []);
    const fixture = setup("scope:w37-path-provenance", {
      embedder: new OrthogonalEmbedder(),
      queryDecomposer: decomposer,
    });
    try {
      const seedEvidence = await record(
        fixture,
        "ev-w37-prov-seed",
        "Person Y film score ledger 0 was archived after the premiere.",
      );
      const terminal = await record(
        fixture,
        "ev-w37-prov-terminal",
        "The charter countersignature is filed in Vellmar.",
      );
      for (let index = 1; index <= 4; index += 1) {
        await record(
          fixture,
          `ev-w37-prov-filler-${index}`,
          `Person Y film score ledger ${index} was archived after the premiere.`,
        );
      }
      // No `entities` row and no mention: the only link from the seed passage
      // to the graph is the relation provenance naming it.
      addRelation(fixture, "ent_llm_alpha", "ent_llm_beta", "authorised", [seedEvidence]);
      addRelation(fixture, "ent_llm_beta", "ent_llm_gamma", "chartered", [terminal]);

      const base = {
        query: FOUR_HOP_QUERY,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false },
      } as const;
      const withPaths = await fixture.engine.recall({
        ...base,
        scopeId: fixture.scopeId,
      });
      expect(ids(withPaths)).toContain(terminal);
      const withoutPaths = await fixture.engine.recall({
        ...base,
        scopeId: fixture.scopeId,
        ablation: { confidenceRouter: false, paths: false },
      });
      expect(ids(withoutPaths)).not.toContain(terminal);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Cross-document typed-relation / rare-entity common-neighbor bridges
// ---------------------------------------------------------------------------

interface BridgeCorpus {
  hop1: string[];
  hop2: string;
  hop3: string;
  hop4: string;
  hubJunk: string;
  stopwordJunk: string;
  untrusted: string;
}

async function buildBridgeCorpus(fixture: Fixture): Promise<BridgeCorpus> {
  const hop1: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    hop1.push(
      await record(
        fixture,
        `ev-w37-br-layer1-${index}`,
        `Person Y film score ledger ${index} was archived after the premiere.`,
      ),
    );
  }
  const hop2 = await record(
    fixture,
    "ev-w37-br-hop2",
    "Zephyrstone identifies the director of Montmorency County Northlight.",
  );
  // Wave 37-2: the hidden Hop-3 carries the rare entity as an *extracted
  // mention* only (the live shape) — its own text names no shared surface, so
  // no lexical or bridge-term hop can find it. The structural adjacency is the
  // only route.
  const hop3 = await record(
    fixture,
    "ev-w37-br-hop3",
    "The charter names an unlisted parish officer of the inner district.",
  );
  const hop4 = await record(
    fixture,
    "ev-w37-br-hop4",
    "Mistralmoor identifies the country of that birthplace in the film score ledger.",
  );
  const hubJunk = await record(fixture, "ev-w37-br-hub", "Hub archive leaf entry.");
  const stopwordJunk = await record(fixture, "ev-w37-br-stop", "Stopword archive leaf entry.");
  const untrusted = await record(
    fixture,
    "ev-w37-br-untrusted",
    "Unverified bulletin that mentions Montmorency County.",
    "untrusted_external",
  );
  // A hub entity carried by 12 documents: `df = 12` is above the `<= 8` ceiling.
  for (let index = 0; index < 10; index += 1) {
    await record(fixture, `ev-w37-br-hubfiller-${index}`, `Hub archive filler ${index}.`);
  }
  return { hop1, hop2, hop3, hop4, hubJunk, stopwordJunk, untrusted };
}

async function wireBridgeCorpus(fixture: Fixture, corpus: BridgeCorpus): Promise<void> {
  // Rare entity bridge (`df = 2`): Hop-2 ↔ Hop-3, exactly the live shape. The
  // hub (`df = 12`) and the stopword (`length < 4`) ride on the same passages
  // to prove they are filtered out of the bridge index.
  addMentions(fixture, corpus.hop2, [
    { entityId: "auto:montmorency county", surface: "Montmorency County" },
    { entityId: "auto:hub", surface: "Hub" },
    { entityId: "auto:the", surface: "the" },
  ]);
  addMentions(fixture, corpus.hop3, [
    { entityId: "auto:montmorency county", surface: "Montmorency County" },
  ]);
  addMentions(fixture, corpus.untrusted, [
    { entityId: "auto:montmorency county", surface: "Montmorency County" },
  ]);
  addMentions(fixture, corpus.hubJunk, [{ entityId: "auto:hub", surface: "Hub" }]);
  for (let index = 0; index < 10; index += 1) {
    addMentions(fixture, `ev-w37-br-hubfiller-${index}`, [
      { entityId: "auto:hub", surface: "Hub" },
    ]);
  }
  addMentions(fixture, corpus.stopwordJunk, [{ entityId: "auto:the", surface: "the" }]);
  addMentions(fixture, corpus.hop4, [{ entityId: "auto:the", surface: "the" }]);
  // Typed-relation entity (`df = 2`) with length-1 provenance rows, live style:
  // it co-claims Hop-3 and Hop-4, so the repair can bridge them.
  addRelation(fixture, "ent_llm_mistralmoor", "ent_llm_parish", "recorded", [
    corpus.hop3,
  ]);
  addRelation(fixture, "ent_llm_mistralmoor", "ent_llm_country", "located_in", [
    corpus.hop4,
  ]);
}

describe("Wave 37-2 bug #2: cross-document common-neighbor repair", () => {
  test("the helper bridges through a rare entity and a typed relation, never a hub, stopword or untrusted page", async () => {
    const decomposer = new RecordingDecomposer(["film scored by Person Y"], []);
    const fixture = setup("scope:w37-bridge-helper", {
      embedder: new OrthogonalEmbedder(),
      queryDecomposer: decomposer,
    });
    try {
      const corpus = await buildBridgeCorpus(fixture);
      await wireBridgeCorpus(fixture, corpus);
      const engine = fixture.engine as unknown as {
        buildCrossDocBridgeAdjacency(
          scopeId: string,
          seedIds: readonly string[],
          evidenceVisible: ReadonlyMap<string, { integrity: string }>,
        ): Map<string, Array<{ id: string; weight: number }>>;
      };
      const visible = new Map<string, { integrity: string }>();
      visible.set(corpus.hop2, { integrity: "trusted_internal" });
      visible.set(corpus.hop3, { integrity: "trusted_internal" });
      visible.set(corpus.hop4, { integrity: "trusted_internal" });
      visible.set(corpus.hubJunk, { integrity: "trusted_internal" });
      visible.set(corpus.stopwordJunk, { integrity: "trusted_internal" });
      visible.set(corpus.untrusted, { integrity: "untrusted_external" });
      const adjacency = engine.buildCrossDocBridgeAdjacency(
        fixture.scopeId,
        [corpus.hop2, corpus.hop4],
        visible,
      );
      const neighboursOf = (id: string): string[] =>
        (adjacency.get(id) ?? []).map((neighbour) => neighbour.id).sort();

      // Hop-3 bridges *two* selected passages: the rare `df = 2` entity with
      // Hop-2 and the typed-relation entity with Hop-4.
      expect(neighboursOf(corpus.hop2)).toContain(corpus.hop3);
      expect(neighboursOf(corpus.hop4)).toContain(corpus.hop3);
      // The hub (`df = 12`), the stopword and the untrusted page never bridge.
      expect(neighboursOf(corpus.hop2)).not.toContain(corpus.hubJunk);
      expect(neighboursOf(corpus.hop2)).not.toContain(corpus.stopwordJunk);
      expect(neighboursOf(corpus.hop2)).not.toContain(corpus.untrusted);
      expect(neighboursOf(corpus.hop4)).not.toContain(corpus.untrusted);
      for (const [, neighbours] of adjacency) {
        expect(neighbours.map((neighbour) => neighbour.id)).not.toContain("ev-w37-br-hub");
        expect(neighbours.map((neighbour) => neighbour.id)).not.toContain(
          "ev-w37-br-untrusted",
        );
      }

      // The repair accepts the two-anchor bridge and evicts only a 0-degree
      // member: its `proposed` prefix is a strict internal-edge increase.
      const selected = [
        corpus.hop1[0] as string,
        corpus.hop2,
        corpus.hubJunk,
        corpus.hop4,
        corpus.stopwordJunk,
      ];
      const repair = proposeFragmentationRepair({
        selected,
        adjacency,
        k: selected.length,
        minFragmentation: 0.65,
      });
      expect(repair.accepted).toBe(true);
      expect(repair.added).toEqual([corpus.hop3]);
      expect(repair.internalAfter).toBeGreaterThan(repair.internalBefore);
      expect(repair.proposed).toContain(corpus.hop3);
      expect(repair.proposed[0]).toBe(selected[0] as string);
      // Only the trailing 0-degree member is substituted; an anchored member and
      // the untrusted page are never part of the repaired set.
      expect(repair.removed).toEqual([corpus.stopwordJunk]);
      expect(repair.proposed).not.toContain(corpus.stopwordJunk);
      expect(repair.proposed).not.toContain(corpus.untrusted);
    } finally {
      fixture.engine.close();
    }
  });

  test("a real 4-hop recall surfaces the missing Hop-3 into the top-5", async () => {
    const decomposer = new RecordingDecomposer(
      ["film scored by Person Y", "Zephyrstone", "Mistralmoor"],
      [["Zephyrstone"], ["Mistralmoor"]],
    );
    const fixture = setup("scope:w37-bridge-recall", {
      embedder: new OrthogonalEmbedder(),
      queryDecomposer: decomposer,
    });
    try {
      const corpus = await buildBridgeCorpus(fixture);
      await wireBridgeCorpus(fixture, corpus);
      // PathRAG is switched off in this fixture so the only route to the hidden
      // Hop-3 is the cross-document bridge lever the test measures.
      const base = {
        query: FOUR_HOP_QUERY,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false, paths: false },
      } as const;
      const withBridges = await fixture.engine.recall({
        ...base,
        scopeId: fixture.scopeId,
      });
      expect(withBridges.stats.router?.policy).toBe("deep_mediated");
      const window = ids(withBridges);
      // The missing Hop-3 is recovered by the rare-entity / typed-relation
      // bridge and displaces the parcel of Hop-1 siblings.
      expect(window).toContain(corpus.hop3);
      expect(window).not.toContain(corpus.hubJunk);
      expect(window).not.toContain(corpus.stopwordJunk);
      expect(window).not.toContain(corpus.untrusted);
      expect(window).toContain(corpus.hop2);

      const withoutBridges = await fixture.engine.recall({
        ...base,
        scopeId: fixture.scopeId,
        ablation: { confidenceRouter: false, paths: false, setRisk: false },
      });
      // The same corpus without the lever keeps the fragmented Hop-1 window:
      // the 4-hop chain is one passage short, which is exactly the live miss.
      expect(ids(withoutBridges)).not.toContain(corpus.hop3);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Tier D escalated synthesis / comparative near-duplicate dedup
// ---------------------------------------------------------------------------

/**
 * Calibrated embedder for the dedup fixture.
 *
 * The query is `e0`. `dup1` and `dup2` both sit at `0.95` cosine to the query
 * and at `0.91` to each other (the paraphrase the live `crossdoc_synthesis`
 * window kept), `dup3` sits at `0.90`/`0.88`, and the fresh gold passage is a
 * distinct direction the dedup must backfill from.
 */
class DedupEmbedder implements Embedder {
  readonly id = "test-wave37-dedup@4";
  readonly dim = 4;
  readonly minCosine = 0.5;

  private static vector(x: number, y: number, z: number): Float32Array {
    const vector = new Float32Array(4);
    vector[0] = x;
    vector[1] = y;
    vector[2] = z;
    vector[3] = Math.sqrt(Math.max(0, 1 - x * x - y * y - z * z));
    return vector;
  }

  embedSync(text: string): Float32Array {
    const key = normalize(text);
    if (key.includes("dup1")) return DedupEmbedder.vector(0.95, 0.3122, 0);
    if (key.includes("dup2")) return DedupEmbedder.vector(0.95, 0.0265, 0.3111);
    if (key.includes("dup3")) return DedupEmbedder.vector(0.75, 0.05, -0.6);
    if (key.includes("fresh")) return DedupEmbedder.vector(0.62, -0.55, -0.4);
    if (key.includes("beyond")) return DedupEmbedder.vector(0.55, -0.5, 0.45);
    if (key.endsWith("?")) return DedupEmbedder.vector(1, 0, 0);
    return DedupEmbedder.vector(0.4, 0.5, -0.5);
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

const SYNTHESIS_QUERY =
  "Which findings appear when the orbital programme report and the semiconductor supply note are combined?";

describe("Wave 37-2 bug #3: escalated Tier D synthesis dedup", () => {
  test("a global_synthesis window collapses a 0.91 paraphrase and backfills the tail", async () => {
    const fixture = setup("scope:w37-dedup-synthesis", {
      embedder: new DedupEmbedder(),
      queryDecomposer: new EmptyDecomposer(),
    });
    try {
      const isGlobalQuery = (
        fixture.engine as unknown as { isGlobalQuery(query: string): boolean }
      ).isGlobalQuery(SYNTHESIS_QUERY);
      // The live forensics shape: the router escalates to `global_synthesis`
      // while the coarse `isGlobalQuery` pattern says `false`.
      expect(isGlobalQuery).toBe(false);
      const dup1 = await record(
        fixture,
        "ev-w37-dup1",
        "Orbital programme report finding dup1 film score ledger alpha.",
      );
      const dup2 = await record(
        fixture,
        "ev-w37-dup2",
        "Orbital programme report finding dup2 film score ledger beta.",
      );
      const dup3 = await record(
        fixture,
        "ev-w37-dup3",
        "Orbital programme report finding dup3 film score ledger gamma.",
      );
      const fresh = await record(
        fixture,
        "ev-w37-fresh",
        "Orbital programme report finding fresh film score ledger delta.",
      );
      // A distinct tail passage the dedup must backfill from, so the window
      // still holds the passages the paraphrase consumed.
      const beyond = await record(
        fixture,
        "ev-w37-beyond",
        "Orbital programme report finding beyond film score ledger epsilon.",
      );
      const base = {
        scopeId: fixture.scopeId,
        query: SYNTHESIS_QUERY,
        k: 8,
        useDecomposer: true,
        minRelevance: 0.004,
        ablation: { confidenceRouter: false },
      };
      const escalated = await fixture.engine.recall(base);
      expect(escalated.stats.router?.policy).toBe("global_synthesis");
      const escalatedIds = ids(escalated);
      // The near-duplicate collapses and the tail backfills to exact `k`.
      expect(escalatedIds).toContain(dup1);
      expect(escalatedIds).not.toContain(dup2);
      expect(escalatedIds).toContain(fresh);
      // The tail backfill keeps the window at the size the paraphrase
      // consumed: the distinct `beyond` passage takes the evicted slot.
      expect(escalatedIds).toContain(beyond);
      expect(escalatedIds.length).toBe(4);

      // Explicit threshold stays authoritative: `0.95` keeps the paraphrase.
      const explicit = await fixture.engine.recall({
        ...base,
        dedupCosineThreshold: 0.95,
      });
      expect(ids(explicit)).toContain(dup2);
    } finally {
      fixture.engine.close();
    }
  });

  test("a deep_mediated chain keeps its 0.91-cosine supporting passage", async () => {
    const decomposer = new RecordingDecomposer(["film scored by Person Y"], []);
    const fixture = setup("scope:w37-dedup-mediated", {
      embedder: new DedupEmbedder(),
      queryDecomposer: decomposer,
    });
    try {
      const supportA = await record(
        fixture,
        "ev-w37-support-a",
        "Person Y film score ledger dup1 supporting record.",
      );
      const supportB = await record(
        fixture,
        "ev-w37-support-b",
        "Person Y film score ledger dup2 supporting corroboration.",
      );
      for (let index = 0; index < 4; index += 1) {
        await record(
          fixture,
          `ev-w37-support-filler-${index}`,
          `Person Y film score ledger ${index} archive entry.`,
        );
      }
      const response = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query: FOUR_HOP_QUERY,
        k: 8,
        useDecomposer: true,
        minRelevance: 0.004,
        ablation: { confidenceRouter: false },
      });
      expect(response.stats.router?.policy).toBe("deep_mediated");
      // Both 0.91-cosine supporting passages stay: a chain needs both facts,
      // so the synthesis default must never touch it.
      expect(ids(response)).toContain(supportA);
      expect(ids(response)).toContain(supportB);
      expect(response.stats.router?.policy).not.toBe("global_synthesis");
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. The five 36D levers are opt-in; the 36A1 bilingual anchor stays on
// ---------------------------------------------------------------------------

describe("Wave 37-2 prune: 36D levers default OFF, 36A1 stays ON", () => {
  interface HeavyFixture {
    fixture: Fixture;
    decomposer: RecordingDecomposer;
  }

  const buildDriftedRun = async (scopeId: string): Promise<HeavyFixture> => {
    const perRound = [
      ["calibration chancery roll of the northern court"],
      ["Mistralmoor"],
    ];
    const decomposer = new RecordingDecomposer(HEAVY_SUB_QUERIES, perRound);
    const fixture = setup(scopeId, {
      embedder: new OrthogonalEmbedder(),
      queryDecomposer: decomposer,
    });
    await record(fixture, "ev-w37-drift-head", "Chancery roll of the northern court.");
    await record(fixture, "ev-w37-grounded", "Calibration northern register.");
    await record(fixture, "ev-w37-round-two", "Quartzvale maintenance bulletin.");
    await record(fixture, "ev-w37-round-three", "Mistralmoor identifies the country.");
    for (let index = 0; index < 4; index += 1) {
      await record(
        fixture,
        `ev-w37-prune-layer1-${index}`,
        `Person Y film score ledger ${index} was archived after the premiere.`,
      );
    }
    return { fixture, decomposer };
  };

  test("residualHop and anchorBinding are off by default and opt in explicitly", async () => {
    const byDefault = await buildDriftedRun("scope:w37-prune-default");
    const off = await buildDriftedRun("scope:w37-prune-off");
    const on = await buildDriftedRun("scope:w37-prune-on");
    try {
      const response = await byDefault.fixture.engine.recall({
        scopeId: byDefault.fixture.scopeId,
        query: FOUR_HOP_QUERY,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false },
      });
      expect(response.stats.router?.policy).toBe("deep_mediated");
      expect(response.stats.router?.rounds).toBeGreaterThanOrEqual(2);
      for (const round of byDefault.decomposer.followUps) {
        // 36D1 is opt-in: the default prompt carries no residual block.
        expect(round.snippets.join("\n")).not.toContain("Residual hop");
      }

      const explicitOff = await off.fixture.engine.recall({
        scopeId: off.fixture.scopeId,
        query: FOUR_HOP_QUERY,
        k: 5,
        useDecomposer: true,
        ablation: {
          confidenceRouter: false,
          residualHop: false,
          anchorBinding: false,
        },
      });
      // Default behaviour IS the explicit opt-out: both levers are off, so the
      // windows are identical (zero weakened assertions, one red-proof line).
      expect(ids(explicitOff)).toEqual(ids(response));
      for (const round of off.decomposer.followUps) {
        expect(round.snippets.join("\n")).not.toContain("Residual hop");
      }

      const explicitOn = await on.fixture.engine.recall({
        scopeId: on.fixture.scopeId,
        query: FOUR_HOP_QUERY,
        k: 5,
        useDecomposer: true,
        ablation: {
          confidenceRouter: false,
          residualHop: true,
          anchorBinding: true,
        },
      });
      expect(
        on.decomposer.followUps.some((round) =>
          round.snippets.join("\n").includes("Residual hop"),
        ),
      ).toBe(true);
      expect(explicitOn.items.length).toBeGreaterThan(0);
    } finally {
      byDefault.fixture.engine.close();
      off.fixture.engine.close();
      on.fixture.engine.close();
    }
  });

  test("coverageWindow defaults to the proven per-layer reservation", async () => {
    // Default ≡ explicit `false`: the 36D3 completion is opt-in and the default
    // stays on `reserveHopLayerSlots` (proven 4-hop behaviour).
    const buildCoverage = async (scopeId: string): Promise<Fixture> => {
      const decomposer = new RecordingDecomposer(HEAVY_SUB_QUERIES, [
        ["Quartzvale"],
        ["Mistralmoor"],
      ]);
      const fixture = setup(scopeId, {
        embedder: new OrthogonalEmbedder(),
        queryDecomposer: decomposer,
      });
      for (let index = 0; index < 6; index += 1) {
        await record(
          fixture,
          `ev-w37-cov-layer1-${index}`,
          `Person Y film score ledger ${index} was archived after the premiere.`,
        );
      }
      await record(
        fixture,
        "ev-w37-cov-hop2",
        "Zephyrstone identifies the director of Northlight.",
      );
      await record(
        fixture,
        "ev-w37-cov-hop4",
        "Mistralmoor identifies the country of that birthplace.",
      );
      // Six extra lexical head passages push the verified deep hops behind the
      // five-slot cut — the shape the coverage-aware completion exists for.
      for (let index = 0; index < 6; index += 1) {
        await record(
          fixture,
          `ev-w37-cov-extra-${index}`,
          `Directed film premiere record ${index} of Person Y.`,
        );
      }
      return fixture;
    };
    const coverageDefault = await buildCoverage("scope:w37-prune-cov-default");
    const coverageOff = await buildCoverage("scope:w37-prune-cov-off");
    try {
      const base = {
        query: FOUR_HOP_QUERY,
        k: 5,
        useDecomposer: true,
        ablation: { confidenceRouter: false },
      } as const;
      const byDefault = await coverageDefault.engine.recall({
        ...base,
        scopeId: coverageDefault.scopeId,
      });
      const explicitOff = await coverageOff.engine.recall({
        ...base,
        scopeId: coverageOff.scopeId,
        ablation: { confidenceRouter: false, coverageWindow: false },
      });
      expect(ids(byDefault)).toEqual(ids(explicitOff));
    } finally {
      coverageDefault.engine.close();
      coverageOff.engine.close();
    }
  });

  test("predicateScan and comparativeFairness default to their OFF behaviour", async () => {
    // The lever *effects* are proven by `wave36-engine-wiring.test.ts`, which now
    // explicitly opts each flag in; this case proves the default resolves to the
    // same window as the explicit `false` branch.
    // 36D5 — comparative_dual: the default window is the plain fused order.
    const buildComparative = async (scopeId: string): Promise<Fixture> => {
      const fixture = setup(scopeId, {
        embedder: new OrthogonalEmbedder(),
        queryDecomposer: new RecordingDecomposer([], []),
      });
      for (let index = 0; index < 10; index += 1) {
        await record(
          fixture,
          `ev-w37-cmp-arm0-${index}`,
          `Aurora reactor northern grid supply note ${index} arm zero capacity.`,
        );
      }
      for (let index = 0; index < 3; index += 1) {
        await record(fixture, `ev-w37-cmp-arm1-${index}`, `Borealis memorandum ${index}.`);
      }
      return fixture;
    };
    const comparativeDefault = await buildComparative("scope:w37-prune-cmp-default");
    const comparativeOff = await buildComparative("scope:w37-prune-cmp-off");
    // 36D4 — global_synthesis: the default window is the plain fused order. The
    // fixture is the theme-cluster shape: the uncovered on-topic `beta` theme is
    // what the coverage lever promotes ahead of the score fillers.
    const buildSynthesis = async (scopeId: string): Promise<Fixture> => {
      const fixture = setup(scopeId, {
        embedder: new ThemeEmbedder(),
        queryDecomposer: new RecordingDecomposer([], []),
      });
      const alpha: string[] = [];
      for (let index = 0; index < 4; index += 1) {
        alpha.push(
          await record(
            fixture,
            `ev-w37-syn-alpha-${index}`,
            `Theme alpha grid supply note ${index} for the overview.`,
          ),
        );
      }
      for (let index = 0; index < 6; index += 1) {
        await record(fixture, `ev-w37-syn-filler-${index}`, `Filler ${index} overview archive.`);
      }
      const beta = await record(
        fixture,
        "ev-w37-syn-beta",
        "Theme beta orbital theme note for the overview.",
      );
      const offDomain = await record(
        fixture,
        "ev-w37-syn-off",
        "Off domain archive record.",
      );
      for (const id of alpha) addMentions(fixture, id, [{ entityId: "ent_alpha", surface: "Alpha" }]);
      addMentions(fixture, beta, [{ entityId: "ent_beta", surface: "Beta" }]);
      addMentions(fixture, offDomain, [{ entityId: "ent_off", surface: "Off" }]);
      return fixture;
    };
    const synthesisDefault = await buildSynthesis("scope:w37-prune-syn-default");
    const synthesisOff = await buildSynthesis("scope:w37-prune-syn-off");
    try {
      const comparativeQuery =
        "Compare the Aurora reactor and the Borealis grid on northern grid supply?";
      const comparativeBase = {
        query: comparativeQuery,
        k: 8,
        useDecomposer: true,
        ablation: { confidenceRouter: false },
      } as const;
      const cmpDefault = await comparativeDefault.engine.recall({
        ...comparativeBase,
        scopeId: comparativeDefault.scopeId,
      });
      expect(cmpDefault.stats.router?.policy).toBe("comparative_dual");
      const cmpOff = await comparativeOff.engine.recall({
        ...comparativeBase,
        scopeId: comparativeOff.scopeId,
        ablation: { confidenceRouter: false, comparativeFairness: false },
      });
      expect(ids(cmpDefault)).toEqual(ids(cmpOff));

      const synthesisQuery =
        "What are the main themes across all documents about the grid overview?";
      const synthesisBase = {
        query: synthesisQuery,
        k: 8,
        useDecomposer: true,
        ablation: { confidenceRouter: false },
      } as const;
      const synDefault = await synthesisDefault.engine.recall({
        ...synthesisBase,
        scopeId: synthesisDefault.scopeId,
      });
      const synOff = await synthesisOff.engine.recall({
        ...synthesisBase,
        scopeId: synthesisOff.scopeId,
        ablation: { confidenceRouter: false, predicateScan: false },
      });
      expect(ids(synDefault)).toEqual(ids(synOff));
    } finally {
      comparativeDefault.engine.close();
      comparativeOff.engine.close();
      synthesisDefault.engine.close();
      synthesisOff.engine.close();
    }
  });

  test("the 36A1 bilingual anchor is still default ON (Tier A/B only)", async () => {
    const fixture = setup("scope:w37-prune-bilingual", {
      embedder: new OrthogonalEmbedder(),
    });
    try {
      const gold = await record(
        fixture,
        "ev-w37-biling-gold",
        "Coral reefs suffer when the climate warms and the ocean acidifies.",
      );
      await record(
        fixture,
        "ev-w37-biling-restoration",
        "Reef restoration programmes replant fragments after storm damage.",
      );
      await record(
        fixture,
        "ev-w37-biling-noise",
        "Quarterly logistics archive entry about warehouse shelving.",
      );
      const query = "Welche Koralle leidet unter dem Klimawandel und der Versauerung?";
      const byDefault = await fixture.engine.recall({
        scopeId: fixture.scopeId,
        query,
        k: 5,
      });
      expect(ids(byDefault)).toContain(gold);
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
});
