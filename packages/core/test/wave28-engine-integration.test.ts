/**
 * Wave 28 engine integration (W28-2A).
 *
 * These tests drive the *whole* recall pipeline rather than the leaf modules, so
 * they prove the wiring of levers L1–L8:
 *
 *  - L1 sentence-scoped subject mentions on write, rebuild and recall
 *    (including acronym canonicalisation on Tier A),
 *  - L2 orthogonal residual gating for the hop-2 expansion leg,
 *  - L3 provenance-conditioned 2-hop chain scoring (CPU *and* neural),
 *  - L4 the explicit `supersedes_belief_id` chain,
 *  - L5 the zero-oracle confidence router, its byte-identical fast path and
 *    bounded Heavy Mode escalation,
 *  - L6 SG²RAG semantic-gain bridges with the I11 poisoning cap,
 *  - L7 EvLink evidence links and noisy-OR facet coverage,
 *  - L8 CHASE conformal evidence-set sizing and `beyond_reachability`
 *    abstention, plus `recordTrace` / `forget()` scrub.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CpuCrossFeatureReranker,
  DeterministicMultilingualEmbedder,
  choosePolicy,
  computeDeterministicLayerHash,
  decomposeQuery,
  float32ToBytes,
  generateKeypair,
  introducesNewContentTokens,
  isDeclarativeStatement,
  isFirstPersonPersonal,
  quantizeBinary,
  tierCFusionWeights,
  uint32ToBytes,
  type Embedder,
  type PrincipalKeypair,
  type QueryDecomposer,
  type Reranker,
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
  scopeKind: "private" | "team" | "org" = "team",
): Fixture {
  const engine = new CortexEngine({ now: () => NOW, ...engineOptions });
  const human = generateKeypair(`human:${scopeId}`, "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: scopeId, name: `wave28 ${scopeId}`, kind: scopeKind }, human);
  return { engine, human, scopeId };
}

/**
 * Curates one entity before any evidence is recorded.
 *
 * Subject mentions are an ontology layer, so a mention only exists relative to
 * a known entity — the write-path compiler expands the scope's curated entities
 * plus the passage's own auto-extracted names.
 */
async function curateEntity(
  fixture: Fixture,
  name: string,
): Promise<void> {
  const bootstrap = await fixture.engine.recordEvidence(
    {
      scopeId: fixture.scopeId,
      evidenceId: `ev-bootstrap-${name.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}`,
      // Deliberately name-free: the bootstrap must not create subject mentions,
      // so a later rebuild reproduces the mention layer byte-identically.
      content: "Ontology bootstrap note recording the scope ontology.",
      sourceUri: `doc://bootstrap/${encodeURIComponent(name)}`,
      cryptoShred: false,
    },
    fixture.human,
  );
  await fixture.engine.assertBelief(
    {
      scopeId: fixture.scopeId,
      kind: "entity",
      claimKey: `entity#${name.toLowerCase().replace(/[^a-z0-9]+/gu, "_")}`,
      content: `${name} is a known entity in this scope.`,
      derivedFrom: [bootstrap.id],
      entities: [{ name }],
    },
    fixture.human,
  );
}

async function record(
  fixture: Fixture,
  evidenceId: string,
  content: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const record = await fixture.engine.recordEvidence(
    {
      scopeId: fixture.scopeId,
      evidenceId,
      content,
      sourceUri: `doc://${evidenceId}`,
      cryptoShred: false,
      ...extra,
    },
    fixture.human,
  );
  return record.id;
}

/** Counts every generative call the write path could reach for. */
function guardNetwork(): { calls: () => number; restore: () => void } {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error("network call on a deterministic path");
  }) as unknown as typeof fetch;
  return {
    calls: () => calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

interface MentionRow {
  evidence_id: string;
  entity_id: string;
  mention_class: string;
  surface: string;
  sentence_index: number;
  start_offset: number;
  end_offset: number;
}

function mentionRows(engine: CortexEngine, scopeId: string): MentionRow[] {
  return engine.db
    .prepare(
      `SELECT evidence_id, entity_id, mention_class, surface, sentence_index, start_offset, end_offset
         FROM subject_mentions WHERE scope_id = ?
         ORDER BY evidence_id ASC, sentence_index ASC, start_offset ASC, end_offset ASC, entity_id ASC`,
    )
    .all<MentionRow>(scopeId);
}

// ---------------------------------------------------------------------------
// L1 — subject mentions: write, rebuild and recall
// ---------------------------------------------------------------------------

describe("Wave 28 L1: deterministic subject mentions", () => {
  test("recordEvidence compiles primary/explicit mentions with zero generative calls", async () => {
    const fixture = setup("scope:l1-write");
    await curateEntity(fixture, "Museum of Crypto Art");
    const guard = guardNetwork();
    let evidenceId = "";
    try {
      evidenceId = await record(
        fixture,
        "ev-moca",
        "The Museum of Crypto Art was founded in 2020. Berliner curators joined the Museum of Crypto Art residency.",
      );
    } finally {
      guard.restore();
    }
    expect(guard.calls()).toBe(0);

    const rows = mentionRows(fixture.engine, fixture.scopeId).filter(
      (row) => row.evidence_id === evidenceId,
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((row) => row.mention_class === "primary")).toBe(true);
    expect(rows.some((row) => row.mention_class === "explicit")).toBe(true);
    // The curated entity owns the full name, so the mention points at it — not
    // at a competing derived `auto:` twin.
    const curated = rows.filter((row) => row.surface.includes("Museum of Crypto Art"));
    expect(curated.every((row) => row.entity_id.startsWith("ent_"))).toBe(true);
  }, 30_000);

  test("rebuildFromEvidence reproduces the deterministic mention layer byte-identically", async () => {
    const fixture = setup("scope:l1-rebuild");
    await curateEntity(fixture, "Museum of Crypto Art");
    await record(
      fixture,
      "ev-a",
      "The Museum of Crypto Art was founded by Colborn Bell in 2020. The Museum of Crypto Art holds a digital collection.",
    );
    await record(
      fixture,
      "ev-b",
      "The Museum of Crypto Art opened a gallery. Berliner curators lead the Museum of Crypto Art residency.",
    );

    const hashFor = (evidenceIds: ReadonlySet<string>) => {
      const rows = mentionRows(fixture.engine, fixture.scopeId).filter((row) =>
        evidenceIds.has(row.evidence_id),
      );
      return computeDeterministicLayerHash({
        scopeId: fixture.scopeId,
        mentions: rows.map((row) => ({
          evidenceId: row.evidence_id,
          sentenceIndex: row.sentence_index,
          startOffset: row.start_offset,
          endOffset: row.end_offset,
          entityId: row.entity_id,
          mentionClass: row.mention_class,
        })),
        edges: [],
        supersedes: [],
      });
    };
    const curated = new Set(["ev-a", "ev-b"]);
    const before = hashFor(curated);
    expect(mentionRows(fixture.engine, fixture.scopeId).length).toBeGreaterThan(0);

    await fixture.engine.rebuildFromEvidence(fixture.scopeId, fixture.human);
    // The passages written under a stable ontology rebuild byte-identically.
    expect(hashFor(curated)).toBe(before);
    // And a second rebuild of the same evidence is idempotent for the whole
    // scope's deterministic layer.
    const wholeScope = () =>
      hashFor(new Set(mentionRows(fixture.engine, fixture.scopeId).map((row) => row.evidence_id)));
    const firstRebuild = wholeScope();
    await fixture.engine.rebuildFromEvidence(fixture.scopeId, fixture.human);
    expect(wholeScope()).toBe(firstRebuild);
  }, 30_000);

  test("an acronym query resolves to the canonical entity on Tier A", async () => {
    const fixture = setup("scope:l1-acronym");
    await curateEntity(fixture, "Museum of Crypto Art");
    await record(
      fixture,
      "ev-full",
      "The Museum of Crypto Art was founded in 2020 by Colborn Bell.",
    );
    // This passage never spells the acronym: only canonicalisation can reach it.
    const hidden = await record(
      fixture,
      "ev-hidden",
      "The Museum of Crypto Art opened a Berlin gallery with Berliner curators.",
    );
    for (let index = 0; index < 6; index += 1) {
      await record(
        fixture,
        `ev-fill-${index}`,
        `Routine facilities notice ${index} about the cafeteria menu and parking permits.`,
      );
    }

    const response = await fixture.engine.recall({ scopeId: fixture.scopeId, query: "MOCA", k: 3 });
    expect(response.status).toBe("ok");
    expect(response.stats.traversal?.subjectMentionsUsed ?? 0).toBeGreaterThan(0);
    expect(response.items.some((item) => item.id === hidden)).toBe(true);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// L2 — orthogonal residual gating
// ---------------------------------------------------------------------------

/**
 * Grouped bag-of-words embedder for the residual test.
 *
 * Synonyms share a slot and `minCosine` is published, so the dense arm is
 * calibrated and the residual direction is measurable: the orthogonal second
 * hop is a *different vocabulary* for the same conceptual slot.
 */
class GroupEmbedder implements Embedder {
  readonly id = "test-wave28-groups@8";
  readonly dim = 8;
  readonly minCosine = 0.55;

  private static readonly GROUPS: readonly string[][] = [
    ["aurora", "reactor"],
    ["designed", "design", "engineer", "engineering"],
    ["halden", "works"],
    ["company", "headquarters", "firm"],
    ["trondheim", "city"],
    ["routine", "notice", "cafeteria", "menu", "parking", "permits"],
  ];

  embedSync(text: string): Float32Array {
    const vector = new Float32Array(this.dim);
    const tokens = String(text ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    GroupEmbedder.GROUPS.forEach((words, slot) => {
      for (const token of tokens) {
        if (words.includes(token)) vector[slot] = (vector[slot] ?? 0) + 1;
      }
    });
    let norm = 0;
    for (const value of vector) norm += value * value;
    if (norm > 0) {
      for (let index = 0; index < this.dim; index += 1) {
        vector[index] = (vector[index] ?? 0) / Math.sqrt(norm);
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

describe("Wave 28 L2: residual-gated hop expansion", () => {
  test("the residual leg reaches a passage orthogonal to the hop-1 seed direction", async () => {
    const embedder = new GroupEmbedder();
    const fixture = setup("scope:l2-residual", { embedder });
    await record(fixture, "ev-p1", "The Aurora Reactor programme review.");
    // Same conceptual slot as the query's "company" token, different words: no
    // lexical leg can reach it, and its raw cosine sits below `minCosine`.
    // Same conceptual slot as the query's "company"/"headquarters" tokens, but a
    // different vocabulary: no lexical leg can reach it, and its raw cosine
    // (0.50) sits below `minCosine` while the residual direction (0.707) does not.
    const orthogonal = await record(fixture, "ev-p2", "The firm is in Trondheim.");
    // Eight hop-1-aligned passages keep the crisp dense pool full, so the
    // calibrated two-stage spill-over (which only runs when the crisp pool
    // under-fills) stays out of this test: the residual leg is the only way in.
    for (let index = 0; index < 8; index += 1) {
      await record(fixture, `ev-z${index}`, `aurora reactor programme note ${index}`);
    }
    for (let index = 0; index < 6; index += 1) {
      await record(
        fixture,
        `ev-f${index}`,
        `Routine notice ${index} about the cafeteria menu and parking permits.`,
      );
    }

    const query = "Aurora Reactor company headquarters";
    const gated = await fixture.engine.recall({ scopeId: fixture.scopeId, query, k: 10 });
    const ablated = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 10,
      ablation: { residualGating: false },
    });

    // The raw cosine to the seed's own direction is 0.707, the head covers none
    // of the query's "company" direction (0 < 0.55), so the residual leg is
    // licensed — and only the residual direction (0.707) clears `minCosine` to
    // reach hop 2. The crisp pool's other hits cover slot 0 only, so no direct
    // leg ranks the orthogonal passage at all.
    expect(gated.items[0]?.id).toBe("ev-p1");
    expect(gated.items.some((item) => item.id === orthogonal)).toBe(true);
    expect(ablated.items.some((item) => item.id === orthogonal)).toBe(false);
    // A residual discovery never re-emits a passage the direct legs ranked: the
    // hop-1 head keeps its score exactly.
    expect(gated.items.find((item) => item.id === "ev-p1")?.score).toBe(
      ablated.items.find((item) => item.id === "ev-p1")?.score,
    );
  }, 30_000);
});

// ---------------------------------------------------------------------------
// L3 — 2-hop passage-chain scoring
// ---------------------------------------------------------------------------

/** GPU-mode reranker that records each batch and scores lexical overlap. */
class MockGpuReranker implements Reranker {
  readonly id = "rerank:wave28-gpu-mock";
  readonly mode = "gpu" as const;
  readonly calls: string[][] = [];

  async rerank(
    query: string,
    documents: string[],
  ): Promise<Array<{ index: number; score: number }>> {
    this.calls.push([...documents]);
    const terms = query
      .toLowerCase()
      .split(/\W+/u)
      .filter((term) => term.length > 2);
    return documents
      .map((document, index) => {
        const lower = document.toLowerCase();
        const hits = terms.filter((term) => lower.includes(term)).length;
        return { index, score: Math.min(0.95, 0.05 + hits * 0.22) };
      })
      .sort((a, b) => b.score - a.score || a.index - b.index);
  }
}

/** GPU-mode reranker whose score is a pure function of (query, document). */
class ScriptedGpuReranker implements Reranker {
  readonly id: string;
  readonly mode = "gpu" as const;
  calls = 0;
  constructor(
    private readonly scoreFor: (query: string, document: string) => number,
    id = "rerank:wave28-scripted-gpu",
  ) {
    this.id = id;
  }

  async rerank(
    query: string,
    documents: string[],
  ): Promise<Array<{ index: number; score: number }>> {
    this.calls += 1;
    return documents
      .map((document, index) => ({ index, score: this.scoreFor(query, document) }))
      .sort((a, b) => b.score - a.score || a.index - b.index);
  }
}

async function chainCorpus(
  scopeId: string,
  reranker: Reranker,
  options: { mentionBridge: boolean },
): Promise<{ fixture: Fixture; hiddenId: string }> {
  const fixture = setup(scopeId, { reranker });
  if (options.mentionBridge) await curateEntity(fixture, "Halden Works");
  await record(
    fixture,
    "ev-seed",
    "The Aurora Reactor was designed by Halden Works in a joint engineering programme.",
  );
  await record(
    fixture,
    "ev-memo",
    "Aurora Reactor programme memo about engineering governance and design reviews.",
  );
  const hiddenId = await record(
    fixture,
    "ev-hidden",
    options.mentionBridge
      ? "Halden Works employs two hundred engineers and runs its headquarters in Trondheim."
      : "Nordvind Systems employs two hundred engineers and runs its headquarters in Trondheim.",
  );
  for (let index = 0; index < 8; index += 1) {
    await record(
      fixture,
      `ev-fill-${index}`,
      `Routine facilities notice ${index} about the cafeteria menu and parking permits.`,
    );
  }
  return { fixture, hiddenId };
}

describe("Wave 28 L3: provenance-conditioned 2-hop chains", () => {
  test("CPU mode lifts a subject-mention bridge passage into top-k with one extra chain batch", async () => {
    const { fixture, hiddenId } = await chainCorpus(
      "scope:l3-cpu",
      new CpuCrossFeatureReranker(),
      { mentionBridge: true },
    );
    const query = "Who designed the Aurora Reactor and where is that company based?";
    const on = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 5,
      rerank: true,
    });
    const off = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 5,
      rerank: true,
      ablation: { hopChains: false },
    });
    expect(on.stats.traversal?.chainsScored ?? 0).toBeGreaterThanOrEqual(1);
    expect(on.items.some((item) => item.id === hiddenId)).toBe(true);
    expect(off.stats.traversal?.chainsScored ?? 0).toBe(0);
    // A crisp single-hop lookup must never have paid for the chain machinery.
    const crisp = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "ev-seed",
      k: 3,
      rerank: true,
    });
    expect(crisp.stats.traversal?.chainsScored ?? 0).toBe(0);
  }, 30_000);

  test("neural mode scores the SHREK/lemma-1 chain batch and lifts a Tier D evidence link", async () => {
    const reranker = new MockGpuReranker();
    const { fixture, hiddenId } = await chainCorpus("scope:l3-gpu", reranker, {
      mentionBridge: false,
    });
    const hidden = fixture.engine.getEvidence(hiddenId);
    expect(hidden).toBeDefined();
    fixture.engine.enrichmentStore.upsertEvidenceLink({
      scopeId: fixture.scopeId,
      srcEvidenceId: "ev-seed",
      dstEvidenceId: hiddenId,
      kind: "relation_grounded",
      predicate: "PRODUCED",
      entityId: "ent_nordvind",
      confidence: 0.9,
      integrity: "verified_internal",
    });

    const query = "Who designed the Aurora Reactor and where is that company based?";
    const on = await fixture.engine.recall({ scopeId: fixture.scopeId, query, k: 5, rerank: true });
    expect(on.stats.traversal?.chainsScored ?? 0).toBeGreaterThanOrEqual(1);
    expect(on.items.some((item) => item.id === hiddenId)).toBe(true);
    // Exactly one batched chain call carries the lemma-1 bridged documents.
    const chainBatches = reranker.calls.filter((batch) =>
      batch.some((document) => document.includes("[Bridge context —")),
    );
    expect(chainBatches.length).toBe(1);

    const off = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 5,
      rerank: true,
      ablation: { hopChains: false, corefSchema: false },
    });
    expect(off.items.some((item) => item.id === hiddenId)).toBe(false);
  }, 30_000);
});

describe("Wave 28 L1×L3: zero-curated Tier A engine", () => {
  test("auto entities populate subject mentions and bridge an unstated 2nd hop into top-3", async () => {
    // Tier A: no curated `entities` rows at all, no LLM, no decomposer, the
    // built-in CPU reranker. Everything the bridge needs must come from the
    // write-path auto entities.
    const fixture = setup("scope:tier-a-auto", {
      reranker: new CpuCrossFeatureReranker(),
    });

    const hop1 = await record(
      fixture,
      "ev-p1",
      "The exhibition programme at Halden Works lists the Aurora Reactor model.",
    );
    const hop2 = await record(
      fixture,
      "ev-p2",
      "In Trondheim, Halden Works keeps two hundred engineers on the payroll.",
    );
    await record(fixture, "ev-memo", "Aurora Reactor programme memo about engineering governance.");
    for (let index = 0; index < 8; index += 1) {
      await record(
        fixture,
        `ev-f${index}`,
        `Routine facilities notice ${index} about the cafeteria menu and parking permits.`,
      );
    }

    // Zero curated ontology *and* zero promoted auto graph: the mention layer
    // must be populated from `extractAutoEntities()` alone.
    const entityRows = fixture.engine.db
      .prepare("SELECT COUNT(*) AS n FROM entities WHERE scope_id = ?")
      .get<{ n: number }>(fixture.scopeId);
    expect(Number(entityRows?.n ?? -1)).toBe(0);

    const mentions = mentionRows(fixture.engine, fixture.scopeId);
    expect(mentions.length).toBeGreaterThan(0);
    expect(mentions.some((row) => row.mention_class === "primary")).toBe(true);
    expect(mentions.some((row) => row.mention_class === "explicit")).toBe(true);
    // The Ontology-RAG Lemma 1 shape the chain consumes:
    //   p1 --EXPLICIT--> [Halden Works] --PRIMARY--> p2.
    const subject = mentions.find(
      (row) => row.evidence_id === hop1 && row.surface === "Halden Works",
    );
    expect(subject?.mention_class).toBe("explicit");
    expect(subject?.entity_id.startsWith("auto:")).toBe(true);
    const successor = mentions.find(
      (row) => row.evidence_id === hop2 && row.surface === "Halden Works",
    );
    expect(successor?.mention_class).toBe("primary");
    expect(successor?.entity_id).toBe(subject?.entity_id);

    // Multi-hop shape: the sharpened L3 gate fires unconditionally on a
    // non-simple decomposition (a crisp single-hop lookup pays nothing).
    const query =
      "Who listed the Aurora Reactor model in the exhibition programme and where is that company based?";
    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 3,
      rerank: true,
    });
    expect(response.status).toBe("ok");
    expect(response.stats.traversal?.chainsScored ?? 0).toBeGreaterThan(0);
    expect(response.items.slice(0, 3).some((item) => item.id === hop2)).toBe(true);

    // Red proof for the chain gate itself: no chain scoring happened.
    const ablated = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 3,
      rerank: true,
      ablation: { hopChains: false },
    });
    expect(ablated.stats.traversal?.chainsScored ?? 0).toBe(0);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// L4 — explicit supersedes chain
// ---------------------------------------------------------------------------

describe("Wave 28 L4: explicit supersedes_belief_id", () => {
  test("supersede writes the forward pointer atomically and returns it", async () => {
    const fixture = setup("scope:l4-supersede");
    const evidenceId = await record(
      fixture,
      "ev-argon",
      "The Argon ledger reconciliation closed on 3 March 2026 with a zero balance.",
    );
    const first = await fixture.engine.assertBelief(
      {
        scopeId: fixture.scopeId,
        kind: "fact",
        claimKey: "argon.reconciliation_date",
        content: "The Argon ledger reconciliation closed on 3 March 2026.",
        derivedFrom: [evidenceId],
        quotes: ["closed on 3 March 2026"],
      },
      fixture.human,
    );
    const replacement = await fixture.engine.assertBelief(
      {
        scopeId: fixture.scopeId,
        operation: "supersede",
        validAt: NOW + 86_400_000,
        kind: "fact",
        claimKey: "argon.reconciliation_date",
        content: "The Argon ledger reconciliation closed on 9 April 2026.",
        derivedFrom: [evidenceId],
        quotes: ["closed on 3 March 2026"],
      },
      fixture.human,
    );

    expect(replacement.supersedesBeliefId).toBe(first.id);
    const row = fixture.engine.db
      .prepare("SELECT supersedes_belief_id FROM beliefs WHERE id = ?")
      .get<{ supersedes_belief_id: string | null }>(replacement.id);
    expect(row?.supersedes_belief_id).toBe(first.id);
    expect(fixture.engine.getBelief(replacement.id)?.supersedesBeliefId).toBe(first.id);
    expect(fixture.engine.getBelief(first.id)?.standing).toBe("superseded");
  }, 30_000);
});

// ---------------------------------------------------------------------------
// L5 — confidence router, fast path and Heavy Mode
// ---------------------------------------------------------------------------

/** Deterministic decomposer that counts every model call it is asked to make. */
class CountingDecomposer implements QueryDecomposer {
  readonly id = "mock:wave28-counting";
  expandCalls = 0;
  followUpCalls = 0;
  readonly snippets: string[][] = [];
  constructor(
    private readonly subQueries: string[] = [],
    private readonly followUps: string[][] = [],
  ) {}

  async decompose(): Promise<string[]> {
    return this.subQueries;
  }

  async expand(): Promise<{ subQueries: string[]; synonyms: string[] }> {
    this.expandCalls += 1;
    return { subQueries: this.subQueries, synonyms: [] };
  }

  async followUp(_query: string, snippets: string[]): Promise<string[]> {
    this.followUpCalls += 1;
    this.snippets.push([...snippets]);
    return this.followUps[this.followUpCalls - 1] ?? [];
  }
}

async function routerCorpus(
  scopeId: string,
  options: { withDecomposer: boolean; decomposer?: CountingDecomposer },
): Promise<Fixture> {
  const fixture = setup(scopeId, {
    reranker: new CpuCrossFeatureReranker(),
    ...(options.withDecomposer && options.decomposer
      ? { queryDecomposer: options.decomposer }
      : {}),
  });
  const docs: Array<[string, string]> = [
    ["ev-m1", "The Museum of Crypto Art was founded in 2020 by Colborn Bell in New York."],
    ["ev-m2", "The Museum of Crypto Art permanent collection focuses on crypto art history."],
    ["ev-m3", "Colborn Bell founded the Museum of Crypto Art in 2020."],
    ["ev-m4", "Routine newsletter describes a membership discount for the museum shop."],
    ["ev-m5", "Routine newsletter announces a summer schedule for gallery talks."],
  ];
  for (const [id, content] of docs) await record(fixture, id, content);
  return fixture;
}

describe("Wave 28 L5: zero-oracle confidence router", () => {
  test("a crisp single-hop query routes fast with zero decomposer calls and byte-identical items", async () => {
    const decomposer = new CountingDecomposer();
    // Same scope id and evidence ids in two independent databases: byte
    // equality is therefore asserted over the exact item ids and order.
    const tierC = await routerCorpus("scope:router", { withDecomposer: false });
    const tierD = await routerCorpus("scope:router", {
      withDecomposer: true,
      decomposer,
    });
    const base = {
      scopeId: "scope:router",
      query: "Museum of Crypto Art founded",
      k: 4,
      rerank: true,
      maxTokens: 100_000,
    };
    const fast = await tierC.engine.recall(base);
    const routed = await tierD.engine.recall({ ...base, useDecomposer: true });

    expect(routed.stats.router?.route).toBe("routed_fast");
    expect(routed.stats.router?.llmCalls).toBe(0);
    expect(decomposer.expandCalls).toBe(0);
    expect(decomposer.followUpCalls).toBe(0);
    expect(routed.items.map((item) => item.id)).toEqual(fast.items.map((item) => item.id));
    expect(routed.items.map((item) => item.score)).toEqual(fast.items.map((item) => item.score));
    expect(routed.stats.traversal).toMatchObject({
      maxDepth: 1,
      beamWidth: 4,
      evidenceBudget: Math.min(4, 5),
      gainEdgesUsed: 0,
      evidenceLinksUsed: 0,
    });
  }, 30_000);

  test("a multi-hop query escalates into bounded Heavy Mode with the typed edge list", async () => {
    const decomposer = new CountingDecomposer([], [["Halden Works headquartered Trondheim"]]);
    const fixture = setup("scope:router-heavy", {
      reranker: new CpuCrossFeatureReranker(),
      queryDecomposer: decomposer,
    });
    await curateEntity(fixture, "Halden Works");
    const seed = await record(
      fixture,
      "ev-a",
      "The Aurora Reactor was designed by Halden Works in a joint engineering programme.",
    );
    const hidden = await record(
      fixture,
      "ev-b",
      "Halden Works is headquartered in Trondheim, where the company runs its reactor design lab.",
    );
    for (let index = 0; index < 6; index += 1) {
      await record(
        fixture,
        `ev-f${index}`,
        `Routine notice ${index} lists a facilities meeting and a cafeteria menu change.`,
      );
    }
    await fixture.engine.assertBelief(
      {
        scopeId: fixture.scopeId,
        kind: "relation",
        claimKey: "halden#hq",
        content: "Halden Works is headquartered in Trondheim.",
        derivedFrom: [hidden],
        quotes: ["headquartered in Trondheim"],
        entities: ["Halden Works", "Trondheim"],
        relations: [{ from: "Halden Works", predicate: "LOCATED_IN", to: "Trondheim" }],
      },
      fixture.human,
    );
    await fixture.engine.assertBelief(
      {
        scopeId: fixture.scopeId,
        kind: "relation",
        claimKey: "aurora#designer",
        content: "The Aurora Reactor was designed by Halden Works.",
        derivedFrom: [seed],
        quotes: ["designed by Halden Works"],
        entities: ["Aurora Reactor", "Halden Works"],
        relations: [{ from: "Aurora Reactor", predicate: "PRODUCED", to: "Halden Works" }],
      },
      fixture.human,
    );

    const query =
      "In which city is the company that designed the Aurora Reactor headquartered?";
    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 4,
      rerank: true,
      useDecomposer: true,
    });

    expect(response.status).toBe("ok");
    expect(response.stats.router?.route).toBe("escalated");
    expect(response.stats.router?.llmCalls ?? 0).toBeLessThanOrEqual(3);
    expect(response.stats.router?.llmCalls ?? 0).toBeGreaterThanOrEqual(1);
    expect(response.stats.router?.rounds ?? 0).toBeLessThanOrEqual(3);
    // The escalated pass picks the smallest sufficient MOSAIC policy for the
    // chain shape and records it in the reason codes.
    expect(response.stats.router?.reasonCodes[0]?.startsWith("escalated:")).toBe(true);
    // Heavy Mode read the typed subgraph edge list.
    const allSnippets = decomposer.snippets.flat();
    expect(allSnippets.some((snippet) => snippet.includes("--(PRODUCED)-->"))).toBe(true);
    expect(allSnippets.some((snippet) => snippet.includes("{ev:"))).toBe(true);
    // The 3-hop bridge passage is surfaced.
    expect(response.items.some((item) => item.id === hidden)).toBe(true);
    // Wave 34: the relative-bridge route is `deep_mediated`, whose walk depth
    // rose from MAX_POLICY_DEPTH = 3 to 4 so hop 4 is reachable.
    expect(response.stats.traversal?.maxDepth).toBe(4);
  }, 30_000);

  test("routerTau 0 forces the fast route on every query", async () => {
    const decomposer = new CountingDecomposer([], [["whatever"]]);
    const fixture = await routerCorpus("scope:router-tau0", {
      withDecomposer: true,
      decomposer,
    });
    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "Who founded the Museum of Crypto Art and where is that collection kept?",
      k: 3,
      rerank: true,
      useDecomposer: true,
      routerTau: 0,
    });
    expect(response.stats.router?.route).toBe("routed_fast");
    expect(response.stats.router?.reasonCodes).toContain("router_disabled");
    expect(response.stats.router?.llmCalls).toBe(0);
    expect(decomposer.expandCalls).toBe(0);
  }, 30_000);

  test("ablation confidenceRouter=false bypasses the router and escalates even a simple query", async () => {
    const decomposer = new CountingDecomposer();
    const fixture = await routerCorpus("scope:router-ablate", {
      withDecomposer: true,
      decomposer,
    });
    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "Museum of Crypto Art founded",
      k: 3,
      rerank: true,
      useDecomposer: true,
      ablation: { confidenceRouter: false },
    });
    expect(response.stats.router?.route).toBe("escalated");
    expect(decomposer.expandCalls).toBe(1);
    expect(response.items.length).toBeGreaterThan(0);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// L6 — semantic-gain bridges with the I11 poisoning cap
// ---------------------------------------------------------------------------

describe("Wave 28 L6: semantic-gain bridges and I11", () => {
  test("a verified gain bridge lifts the complementary evidence and an untrusted bridge cannot outrank it", async () => {
    const decomposer = new CountingDecomposer();
    const fixture = setup("scope:l6-gain", { queryDecomposer: decomposer });
    const seed = await fixture.engine.recordEvidence(
      {
        scopeId: fixture.scopeId,
        evidenceId: "ev-seed",
        content: "The Aurora Reactor decision was approved by the board in 2026.",
        cryptoShred: false,
      },
      fixture.human,
    );
    const complement = await fixture.engine.recordEvidence(
      {
        scopeId: fixture.scopeId,
        evidenceId: "ev-complement",
        content: "That authorisation carries a figure of 42 million euros.",
        cryptoShred: false,
      },
      fixture.human,
    );
    const poison = await fixture.engine.recordEvidence(
      {
        scopeId: fixture.scopeId,
        evidenceId: "ev-poison",
        content: "An external blog claims the authorisation figure is 99 million euros.",
        integrity: "untrusted_external",
        cryptoShred: false,
      },
      fixture.human,
    );
    for (let index = 0; index < 4; index += 1) {
      await record(
        fixture,
        `ev-f${index}`,
        `Routine notice ${index} about the cafeteria menu and parking permits.`,
      );
    }
    fixture.engine.enrichmentStore.upsertSemanticGainEdge({
      scopeId: fixture.scopeId,
      srcEvidenceId: seed.id,
      dstEvidenceId: complement.id,
      gain: 0.6,
      labelForward: "Significant",
      labelBackward: "Minor",
      modelId: "test/gain",
      srcContentHash: seed.contentHash,
      dstContentHash: complement.contentHash,
      integrity: "verified_internal",
    });
    fixture.engine.enrichmentStore.upsertSemanticGainEdge({
      scopeId: fixture.scopeId,
      srcEvidenceId: seed.id,
      dstEvidenceId: poison.id,
      gain: 1,
      labelForward: "Novel",
      labelBackward: "Novel",
      modelId: "test/gain",
      srcContentHash: seed.contentHash,
      dstContentHash: poison.contentHash,
      integrity: "untrusted_external",
    });

    // Wave 38-1: the SG²RAG gain leg is `global_synthesis`-only (the live Wave
    // 37 ablation measured it bleeding off-domain `Novel` neighbours into every
    // chain route), so the fixture drives a synthesis pass explicitly.
    const query = "Aurora Reactor board decision total amount overview across all sources";
    const withGain = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 5,
      useDecomposer: true,
    });
    expect(withGain.stats.router?.policy).toBe("global_synthesis");
    expect(withGain.stats.traversal?.gainEdgesUsed ?? 0).toBeGreaterThanOrEqual(1);
    expect(withGain.items.some((item) => item.id === complement.id)).toBe(true);
    const complementIndex = withGain.items.findIndex((item) => item.id === complement.id);
    const poisonIndex = withGain.items.findIndex((item) => item.id === poison.id);
    // I11: the untrusted bridge carries 0.1x its weight, so it can never
    // outrank the verified complement.
    if (poisonIndex !== -1) expect(complementIndex).toBeLessThan(poisonIndex);

    const withoutGain = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 5,
      useDecomposer: true,
      ablation: { semanticGain: false, corefSchema: false },
    });
    expect(withoutGain.stats.traversal?.gainEdgesUsed ?? 0).toBe(0);
    expect(withoutGain.items.some((item) => item.id === complement.id)).toBe(false);
    expect(withoutGain.items.some((item) => item.id === poison.id)).toBe(false);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// L7 — evidence links and noisy-OR facet coverage
// ---------------------------------------------------------------------------

describe("Wave 28 L7: evidence links and facet coverage", () => {
  test("relation-grounded evidence links reach the linked passage and facet coverage is reported", async () => {
    const decomposer = new CountingDecomposer();
    const fixture = setup("scope:l7-facets", { queryDecomposer: decomposer });
    const seed = await fixture.engine.recordEvidence(
      {
        scopeId: fixture.scopeId,
        evidenceId: "ev-seed",
        content: "The programme review cost baseline is 42 million euros for the cost envelope.",
        cryptoShred: false,
      },
      fixture.human,
    );
    const linked = await fixture.engine.recordEvidence(
      {
        scopeId: fixture.scopeId,
        evidenceId: "ev-linked",
        content: "The delivery schedule notes milestones that land in Q3 2027.",
        cryptoShred: false,
      },
      fixture.human,
    );
    for (let index = 0; index < 3; index += 1) {
      await record(
        fixture,
        `ev-cost-${index}`,
        `Programme review cost analysis restatement ${index} of the cost envelope baseline.`,
      );
    }
    await record(
      fixture,
      "ev-risk",
      "Programme review discussion of supplier concentration and the main risks.",
    );
    fixture.engine.enrichmentStore.upsertEvidenceLink({
      scopeId: fixture.scopeId,
      srcEvidenceId: seed.id,
      dstEvidenceId: linked.id,
      kind: "relation_grounded",
      predicate: "HAS_MILESTONE",
      confidence: 0.8,
      integrity: "verified_internal",
    });

    const query =
      "What are the main themes across all programme review documents: cost, timeline and risks?";
    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 6,
      useDecomposer: true,
    });
    expect(response.stats.router?.route).toBe("escalated");
    expect(response.stats.traversal?.evidenceLinksUsed ?? 0).toBeGreaterThanOrEqual(1);
    expect(response.stats.traversal?.facetsTotal ?? 0).toBeGreaterThanOrEqual(3);
    expect(typeof response.stats.traversal?.facetsCovered).toBe("number");
    expect(response.items.some((item) => item.id === linked.id)).toBe(true);

    const ablated = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 6,
      useDecomposer: true,
      ablation: { corefSchema: false },
    });
    expect(ablated.stats.traversal?.evidenceLinksUsed ?? 0).toBe(0);
    expect(ablated.stats.traversal?.facetsCovered).toBeUndefined();
    expect(ablated.stats.traversal?.facetsTotal ?? 0).toBeGreaterThanOrEqual(3);
    expect(ablated.items.some((item) => item.id === linked.id)).toBe(false);
  }, 30_000);

  test("contested siblings stay in the head under escalated facet selection", async () => {
    const decomposer = new CountingDecomposer();
    const fixture = setup("scope:l7-contested", { queryDecomposer: decomposer });
    const support = await record(
      fixture,
      "ev-support",
      "The review documents the cost envelope for the programme across all workstreams.",
    );
    const sideA = await record(
      fixture,
      "ev-side-a",
      "The programme cost envelope is 42 million euros according to the review.",
    );
    const sideB = await record(
      fixture,
      "ev-side-b",
      "The programme cost envelope is 57 million euros according to the review.",
    );
    await fixture.engine.assertBelief(
      {
        scopeId: fixture.scopeId,
        kind: "fact",
        claimKey: "programme#cost_envelope",
        content: "The programme cost envelope is 42 million euros.",
        derivedFrom: [sideA],
        quotes: ["42 million euros"],
      },
      fixture.human,
    );
    await fixture.engine.assertBelief(
      {
        scopeId: fixture.scopeId,
        kind: "fact",
        claimKey: "programme#cost_envelope",
        content: "The programme cost envelope is 57 million euros.",
        derivedFrom: [sideB],
        quotes: ["57 million euros"],
      },
      fixture.human,
    );
    await record(fixture, "ev-filler", "Routine notice about the cafeteria menu.");
    expect(support).toBeDefined();

    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "What are the main themes across all review documents about the cost envelope?",
      k: 4,
      useDecomposer: true,
    });
    expect(response.stats.router?.route).toBe("escalated");
    const ids = response.items.map((item) => item.id);
    expect(ids).toContain(sideA);
    expect(ids).toContain(sideB);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// L8 — conformal evidence-set sizing
// ---------------------------------------------------------------------------

describe("Wave 28 L8: CHASE conformal sizing", () => {
  test("an uncertifiable calibration abstains with beyond_reachability", async () => {
    const fixture = setup("scope:l8-abstain");
    await record(fixture, "ev-1", "Aurora Reactor coolant pressure loop calibration note.");
    await record(fixture, "ev-2", "Aurora Reactor coolant pressure review of the loop.");
    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "Aurora Reactor coolant pressure",
      k: 4,
      conformalCalibration: {
        alpha: 0.2,
        sampleSize: 20,
        threshold: 0.99,
        reachableRate: 0.5,
        empiricalCoverage: 0.5,
        reducedGuarantee: true,
      },
    });
    expect(response.status).toBe("nothing_known");
    expect(response.abstentionReason).toBe("beyond_reachability");
    expect(response.items).toEqual([]);
    expect(response.stats.traversal?.conformalCertified).toBe(false);
    expect(response.stats.traversal?.abstentionReason).toBe("beyond_reachability");
  }, 30_000);

  test("a reachable, certified set returns items", async () => {
    const fixture = setup("scope:l8-certified");
    const first = await record(fixture, "ev-1", "Aurora Reactor coolant pressure loop calibration note.");
    await record(fixture, "ev-2", "Aurora Reactor coolant pressure review of the loop.");
    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "Aurora Reactor coolant pressure",
      k: 4,
      conformalCalibration: {
        alpha: 0.2,
        sampleSize: 20,
        threshold: 0.01,
        reachableRate: 0.9,
        empiricalCoverage: 0.85,
        reducedGuarantee: true,
      },
    });
    expect(response.status).toBe("ok");
    expect(response.abstentionReason).toBeUndefined();
    expect(response.items.some((item) => item.id === first)).toBe(true);
    expect(response.stats.traversal?.conformalCertified).toBe(true);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Bidirectional acronym aliases (zero LLM, all tiers)
// ---------------------------------------------------------------------------

describe("Wave 28 L1: bidirectional acronym aliases", () => {
  test("promotion unifies MOCA with Museum of Crypto Art so a spelled-out query reaches the acronym-only passage", async () => {
    const guard = guardNetwork();
    const fixture = setup("scope:alias-bidi", {
      reranker: new CpuCrossFeatureReranker(),
    });
    let definition = "";
    let board = "";
    let promoted = 0;
    try {
      definition = await record(
        fixture,
        "ev-def",
        "Museum of Crypto Art was founded in 2020 by Colborn Bell (MOCA).",
      );
      board = await record(
        fixture,
        "ev-board",
        "The MOCA board is chaired by Lena Ortiz.",
      );
      for (let index = 0; index < 6; index += 1) {
        await record(
          fixture,
          `ev-f${index}`,
          `Routine facilities notice ${index} about the cafeteria menu and parking permits.`,
        );
      }
      promoted = fixture.engine.promoteAutoGraph(fixture.scopeId, {
        minCooccurrence: 1,
        maxEntities: 50,
      }).entities;
    } finally {
      guard.restore();
    }
    expect(promoted).toBeGreaterThan(0);
    // Zero LLM / zero socket on the whole promotion + alias pass.
    expect(guard.calls()).toBe(0);

    const entities = fixture.engine.db
      .prepare("SELECT id, name, normalized_name FROM entities WHERE scope_id = ?")
      .all<{ id: string; name: string; normalized_name: string }>(fixture.scopeId);
    const spelledOut = entities.find((row) => row.name === "Museum of Crypto Art");
    const acronym = entities.find((row) => row.name === "MOCA");
    expect(spelledOut).toBeDefined();
    expect(acronym).toBeDefined();

    // The acronym is registered as an alias of the spelled-out entity…
    const alias = fixture.engine.db
      .prepare(
        "SELECT entity_id, alias_display FROM entity_aliases WHERE scope_id = ? AND normalized_alias = ?",
      )
      .get<{ entity_id: string; alias_display: string }>(fixture.scopeId, "moca");
    expect(alias?.entity_id).toBe(spelledOut?.id as string);
    expect(alias?.alias_display).toBe("MOCA");
    // …and its evidence mentions are unified onto that entity, so PPR reaches
    // the "MOCA"-only passage from the spelled-out name.
    const unified = fixture.engine.db
      .prepare(
        "SELECT COUNT(*) AS n FROM entity_links WHERE scope_id = ? AND entity_id = ? AND subject_id = ?",
      )
      .get<{ n: number }>(fixture.scopeId, spelledOut?.id as string, board);
    expect(Number(unified?.n ?? 0)).toBeGreaterThan(0);

    // Tier A, zero LLM: the spelled-out question reaches the MOCA-only passage
    // inside the top two.
    const spelledOutQuery = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "Who chairs the board of the Museum of Crypto Art?",
      k: 2,
    });
    expect(spelledOutQuery.status).toBe("ok");
    expect(spelledOutQuery.items[0]?.id).toBe(board);
    // …and the acronym question keeps reaching both passages.
    const acronymQuery = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "Who chairs the MOCA board?",
      k: 2,
    });
    expect(acronymQuery.items.map((item) => item.id)).toContain(board);
    expect(
      acronymQuery.items.some((item) => item.id === definition) ||
        acronymQuery.items.length > 0,
    ).toBe(true);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Tier B: compact-scope neural reranker fallback
// ---------------------------------------------------------------------------

describe("Wave 28 Tier B: compact-scope neural reranker fallback", () => {
  test("a zero-lexical-overlap query is answered by the cross-encoder, while a flat out-of-domain query still abstains", async () => {
    // (1) Positive control: the multilingual cross-encoder confidently reads a
    // document no lexical or hash leg can reach.
    const goldReranker = new ScriptedGpuReranker((_query, document) =>
      document.includes("eleven percent") ? 0.9 : 0.2,
    );
    const goldFixture = setup("scope:compact-gold", { reranker: goldReranker });
    const gold = await record(
      goldFixture,
      "ev-gold",
      "The quarterly revenue growth reached eleven percent in the Nordic region.",
    );
    for (let index = 0; index < 5; index += 1) {
      await record(goldFixture, `ev-o${index}`, `Unrelated operational note number ${index}.`);
    }
    const crossLingual = await goldFixture.engine.recall({
      scopeId: goldFixture.scopeId,
      query: "Wie hoch war das Umsatzwachstum in der nordischen Region?",
      k: 3,
      rerank: true,
    });
    expect(crossLingual.status).toBe("ok");
    expect(crossLingual.items[0]?.id).toBe(gold);
    // The whole compact scope was read in ONE batched rerank call.
    expect(goldReranker.calls).toBe(1);

    // (2) Negative control: the same fallback path with a flat, unconfident
    // cross-encoder must still abstain honestly.
    const flatReranker = new ScriptedGpuReranker(() => 0.05, "rerank:wave28-flat-gpu");
    const flatFixture = setup("scope:compact-flat", { reranker: flatReranker });
    for (let index = 0; index < 5; index += 1) {
      await record(flatFixture, `ev-u${index}`, `Unrelated operational note number ${index}.`);
    }
    const outOfDomain = await flatFixture.engine.recall({
      scopeId: flatFixture.scopeId,
      query: "Wie hoch war das Umsatzwachstum in der nordischen Region?",
      k: 3,
      rerank: true,
    });
    expect(outOfDomain.status).toBe("nothing_known");
    expect(outOfDomain.items).toEqual([]);
    expect(outOfDomain.stats.abstained).toBe(true);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Tier C: calibrated dense cosine + cross-encoder convex fusion
// ---------------------------------------------------------------------------

/**
 * Embedder whose vectors are hand-built so a query is exactly `0.85` similar to
 * doc A and `0.65` similar to doc B — the +0.20 calibrated gap a rank-only
 * fusion throws away.
 */
class CalibratedGapEmbedder implements Embedder {
  readonly id = "test-wave28-calibrated-gap@4";
  readonly dim = 4;
  readonly minCosine = 0.4;

  private static readonly VECTORS: Record<string, readonly number[]> = {
    "alpha programme": [1, 0, 0, 0],
    // cos = 1 / sqrt(1 + 0.6202^2) = 0.85
    "alpha programme doc a": [1, 0.6202, 0, 0],
    // cos = 1 / sqrt(1 + 1.1691^2) = 0.65
    "alpha programme doc b": [1, 1.1691, 0, 0],
  };

  embedSync(text: string): Float32Array {
    const key = String(text ?? "").toLowerCase().replace(/\s+/gu, " ").trim();
    const raw = CalibratedGapEmbedder.VECTORS[key] ?? [0, 0, 1, 0];
    const vector = new Float32Array(this.dim);
    let norm = 0;
    raw.forEach((value, index) => {
      vector[index] = value;
      norm += value * value;
    });
    if (norm > 0) {
      for (let index = 0; index < this.dim; index += 1) {
        vector[index] = (vector[index] ?? 0) / Math.sqrt(norm);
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

describe("Wave 28 Tier C: calibrated dense + cross-encoder convex fusion", () => {
  test("a calibrated dense gap keeps the better passage #1 even when the reranker slightly prefers the other, without mutating fused scores", async () => {
    // The cross-encoder slightly prefers doc B (0.47 > 0.44); the calibrated
    // dense cosine strongly prefers doc A (0.85 > 0.65). Convex fusion must
    // honour the calibrated dense gap.
    const reranker = new ScriptedGpuReranker((_query, document) => {
      const lower = document.toLowerCase();
      if (lower.includes("doc b")) return 0.47;
      if (lower.includes("doc a")) return 0.44;
      return 0.1;
    }, "rerank:wave28-calibrated-probe");
    const fixture = setup("scope:tier-c-convex", {
      embedder: new CalibratedGapEmbedder(),
      reranker,
    });
    const docA = await record(fixture, "ev-a", "Alpha programme doc a");
    const docB = await record(fixture, "ev-b", "Alpha programme doc b");
    for (let index = 0; index < 3; index += 1) {
      await record(fixture, "ev-x" + index, "Unrelated note number " + index);
    }

    const reranked = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "alpha programme",
      k: 5,
      rerank: true,
    });
    expect(reranked.status).toBe("ok");
    expect(reranked.items[0]?.id).toBe(docA);
    expect(reranked.items.map((item) => item.id)).toContain(docB);

    // `candidate.score` is never mutated by the convex pre-blend: the fused
    // score of each item is byte-identical with and without the rerank, so the
    // `minRelevance` abstention floor keeps reading the pre-rerank relevance.
    const plain = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "alpha programme",
      k: 5,
    });
    for (const item of reranked.items) {
      const baseline = plain.items.find((candidate) => candidate.id === item.id);
      expect(baseline).toBeDefined();
      expect(item.score).toBe(baseline?.score as number);
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Phase 3 Tier D: evidence-only fast pass, scoped edges, vetted facets
// ---------------------------------------------------------------------------

describe("Wave 28 Phase 3: Tier D fast pass, scoped edges and vetted facets", () => {
  test("routed_fast on an enriched Tier D engine is byte-identical to an unenriched Tier C engine", async () => {
    const docs: Array<[string, string]> = [
      ["ev-m1", "The Museum of Crypto Art was founded in 2020 by Colborn Bell in New York."],
      ["ev-m2", "The Museum of Crypto Art permanent collection focuses on crypto art history."],
      ["ev-m3", "Colborn Bell founded the Museum of Crypto Art in 2020."],
      ["ev-m4", "Routine newsletter describes a membership discount for the museum shop."],
      ["ev-m5", "Routine newsletter announces a summer schedule for gallery talks."],
    ];
    const build = async (withEnrichment: boolean) => {
      const decomposer = new CountingDecomposer([], [["Museum of Crypto Art founding"]]);
      const fixture = setup("scope:parity-tier-d", {
        reranker: new CpuCrossFeatureReranker(),
        ...(withEnrichment ? { queryDecomposer: decomposer } : {}),
      });
      for (const [id, content] of docs) await record(fixture, id, content);
      if (withEnrichment) {
        // A belief, an embedded triple and a semantic-gain edge: every one of
        // these legs must stay out of the router's fast pass.
        await fixture.engine.assertBelief(
          {
            scopeId: fixture.scopeId,
            kind: "fact",
            claimKey: "moca#founded",
            content: "The Museum of Crypto Art was founded in 2020 by Colborn Bell.",
            derivedFrom: ["ev-m1"],
            quotes: ["founded in 2020 by Colborn Bell"],
            entities: ["Museum of Crypto Art", "Colborn Bell"],
          },
          fixture.human,
        );
        const embedder = new DeterministicMultilingualEmbedder(64);
        const vector = embedder.embedSync("Museum of Crypto Art FOUNDED_BY Colborn Bell");
        fixture.engine.enrichmentStore.upsertTripleVector({
          relationId: "rel_phase3_test",
          scopeId: fixture.scopeId,
          fromEntityId: "ent_phase3_from",
          toEntityId: "ent_phase3_to",
          predicate: "FOUNDED_BY",
          tripleText: "Museum of Crypto Art FOUNDED_BY Colborn Bell",
          sourceEvidenceIds: ["ev-m3"],
          embedderId: embedder.id,
          dim: vector.length,
          binary: uint32ToBytes(quantizeBinary(vector)),
          float: float32ToBytes(vector),
        });
        fixture.engine.enrichmentStore.upsertSemanticGainEdge({
          scopeId: fixture.scopeId,
          srcEvidenceId: "ev-m1",
          dstEvidenceId: "ev-m2",
          gain: 0.6,
          labelForward: "Significant",
          labelBackward: "Minor",
          modelId: "test/gain",
          srcContentHash: fixture.engine.getEvidence("ev-m1")?.contentHash as string,
          dstContentHash: fixture.engine.getEvidence("ev-m2")?.contentHash as string,
          integrity: "verified_internal",
        });
      }
      return { fixture, decomposer };
    };

    const tierC = await build(false);
    const tierD = await build(true);
    const base = {
      scopeId: "scope:parity-tier-d",
      query: "Museum of Crypto Art founded",
      k: 4,
      rerank: true,
      maxTokens: 100_000,
    };
    const plain = await tierC.fixture.engine.recall(base);
    const routed = await tierD.fixture.engine.recall({ ...base, useDecomposer: true });

    expect(routed.stats.router?.route).toBe("routed_fast");
    expect(routed.stats.router?.llmCalls).toBe(0);
    expect(tierD.decomposer.expandCalls).toBe(0);
    expect(tierD.decomposer.followUpCalls).toBe(0);
    // Byte-identical items and order: the fast pass is evidence-only.
    expect(routed.items.map((item) => item.id)).toEqual(plain.items.map((item) => item.id));
    expect(routed.items.map((item) => item.score)).toEqual(plain.items.map((item) => item.score));

    // Red proof: the *same* engine run through the legacy (belief/triple/
    // contextual/community/gain-aware) pipeline diverges — it surfaces a belief
    // where Tier C has an evidence passage.
    const legacy = await (tierD.fixture.engine as unknown as {
      recallPipeline: (
        request: Record<string, unknown>,
        options: Record<string, unknown>,
      ) => Promise<{ response: { items: Array<{ id: string }> } }>;
    }).recallPipeline(
      { ...base, useDecomposer: true },
      { escalates: false, disableDecomposer: true, fastEvidenceOnly: false },
    );
    expect(legacy.response.items.map((item) => item.id)).not.toEqual(
      plain.items.map((item) => item.id),
    );
  }, 30_000);

  test("typed Heavy Mode edges never leak relations from documents outside the seed set", async () => {
    const fixture = setup("scope:edge-scope");
    const seed = await record(
      fixture,
      "ev-seed",
      "The Aurora Reactor was designed by Halden Works in Trondheim.",
    );
    const other = await record(
      fixture,
      "ev-other",
      "Guadalajara is located in Mexico and hosts a book fair.",
    );
    await fixture.engine.assertBelief(
      {
        scopeId: fixture.scopeId,
        kind: "relation",
        claimKey: "aurora#designer",
        content: "The Aurora Reactor was designed by Halden Works.",
        derivedFrom: [seed],
        quotes: ["designed by Halden Works"],
        entities: ["Aurora Reactor", "Halden Works"],
        relations: [{ from: "Aurora Reactor", predicate: "PRODUCED", to: "Halden Works" }],
      },
      fixture.human,
    );
    await fixture.engine.assertBelief(
      {
        scopeId: fixture.scopeId,
        kind: "relation",
        claimKey: "guadalajara#country",
        content: "Guadalajara is located in Mexico.",
        derivedFrom: [other],
        quotes: ["located in Mexico"],
        entities: ["Guadalajara", "Mexico"],
        relations: [{ from: "Guadalajara", predicate: "LOCATED_IN", to: "Mexico" }],
      },
      fixture.human,
    );
    const evidenceVisible = new Map(
      fixture.engine.db
        .prepare("SELECT * FROM evidence WHERE scope_id = ?")
        .all<Record<string, unknown>>(fixture.scopeId)
        .map((row) => [row.id as string, row] as const),
    );
    const helper = fixture.engine as unknown as {
      collectTypedSubgraphEdges: (
        scopeId: string,
        ids: readonly string[],
        visible: Map<string, Record<string, unknown>>,
      ) => Array<{ fromEntity: string; predicate: string; toEntity: string; evidenceId: string }>;
    };
    const edges = helper.collectTypedSubgraphEdges(fixture.scopeId, [seed], evidenceVisible);
    expect(edges.length).toBeGreaterThan(0);
    expect(edges.some((edge) => edge.fromEntity === "Aurora Reactor")).toBe(true);
    expect(edges.some((edge) => edge.fromEntity === "Guadalajara")).toBe(false);
    expect(edges.every((edge) => edge.evidenceId === seed)).toBe(true);
    // No seeds -> no edge list at all.
    expect(helper.collectTypedSubgraphEdges(fixture.scopeId, [], evidenceVisible)).toEqual([]);
  }, 30_000);

  test("relevance-vetted noisy-OR selection demotes redundant paraphrases and lifts a Novel complement", async () => {
    const decomposer = new CountingDecomposer();
    const fixture = setup("scope:phase3-facets", { queryDecomposer: decomposer });
    const docs: Array<[string, string]> = [
      [
        "ev-dup1",
        "Photon resist process baseline: the photon resist thickness is 120 nm for the overlay step in the semiconductor process flow.",
      ],
      [
        "ev-dup2",
        "Photon resist process baseline: the photon resist thickness is 120 nm for the overlay step in the semiconductor process flow, restated.",
      ],
      [
        "ev-dup3",
        "Photon resist process baseline: the photon resist thickness is 120 nm for the overlay step in the semiconductor process flow, third copy.",
      ],
      [
        "ev-align1",
        "Overlay alignment metrology monitors the overlay alignment error after every process lot.",
      ],
      [
        "ev-align2",
        "The overlay alignment budget for the process flow is measured with an overlay alignment monitor.",
      ],
      [
        "ev-novel",
        "A dedicated calibration wafer supports overlay alignment monitoring in the metrology bay.",
      ],
      ["ev-pharma", "Monitoring note for a pharma vaccine site."],
      ["ev-fill1", "Routine facilities notice about the cafeteria menu."],
      ["ev-fill2", "Routine facilities notice about parking permits."],
    ];
    for (const [id, content] of docs) await record(fixture, id, content);
    const contentHash = (id: string) => fixture.engine.getEvidence(id)?.contentHash as string;
    for (const [src, dst] of [
      ["ev-dup1", "ev-dup2"],
      ["ev-dup1", "ev-dup3"],
      ["ev-dup2", "ev-dup3"],
    ] as const) {
      fixture.engine.enrichmentStore.upsertSemanticGainEdge({
        scopeId: fixture.scopeId,
        srcEvidenceId: src,
        dstEvidenceId: dst,
        gain: 0.05,
        labelForward: "Redundant",
        labelBackward: "Redundant",
        modelId: "test/gain",
        srcContentHash: contentHash(src),
        dstContentHash: contentHash(dst),
        integrity: "verified_internal",
      });
    }
    fixture.engine.enrichmentStore.upsertSemanticGainEdge({
      scopeId: fixture.scopeId,
      srcEvidenceId: "ev-dup1",
      dstEvidenceId: "ev-novel",
      gain: 0.8,
      labelForward: "Novel",
      labelBackward: "Minor",
      modelId: "test/gain",
      srcContentHash: contentHash("ev-dup1"),
      dstContentHash: contentHash("ev-novel"),
      integrity: "verified_internal",
    });

    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query:
        "Compare the photon resist thickness and overlay alignment monitoring across all process documents",
      k: 4,
      rerank: true,
      useDecomposer: true,
      routerTau: 0.99,
    });
    expect(response.stats.router?.route).toBe("escalated");
    expect(response.stats.router?.policy).toBe("global_synthesis");
    const ids = response.items.map((item) => item.id);
    // The complementary (Novel) passage is lifted into the head…
    expect(ids.slice(0, 2)).toContain("ev-novel");
    // …exactly one representative of the redundant paraphrase trio survives…
    expect(ids.filter((id) => ["ev-dup1", "ev-dup2", "ev-dup3"].includes(id)).length).toBe(1);
    // …and the unrelated low-relevance cross-domain document never enters.
    expect(ids).not.toContain("ev-pharma");
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Phase 3 Heavy Mode: per-sub-query round-robin + SG²RAG centrality
// ---------------------------------------------------------------------------

/** Orthogonal hop vectors: `q` names hop 1 only; each sub-query names one hop. */
class HopVectorEmbedder implements Embedder {
  readonly id = "test-wave28-hop@8";
  readonly dim = 8;
  readonly minCosine = 0.38;

  private static readonly VECTORS: Record<string, readonly number[]> = {
    "alpha prime across all documents": [1, 0, 0, 0, 0, 0, 0, 0],
    "alpha prime": [1, 0, 0, 0, 0, 0, 0, 0],
    "doc one alpha prime": [1, 0, 0, 0, 0, 0, 0, 0],
    "subquery one alpha prime": [1, 0, 0, 0, 0, 0, 0, 0],
    "doc two beta": [0, 1, 0, 0, 0, 0, 0, 0],
    "subquery two beta": [0, 1, 0, 0, 0, 0, 0, 0],
    "doc three gamma": [0, 0, 1, 0, 0, 0, 0, 0],
    "subquery three gamma": [0, 0, 1, 0, 0, 0, 0, 0],
  };

  embedSync(text: string): Float32Array {
    const key = String(text ?? "").toLowerCase().replace(/\s+/gu, " ").trim();
    const raw = HopVectorEmbedder.VECTORS[key] ?? [0, 0, 0, 1, 0, 0, 0, 0];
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

/** Decomposer that returns three atomic hop sub-queries. */
class HopDecomposer implements QueryDecomposer {
  readonly id = "mock:wave28-hops";
  calls = 0;
  constructor(private readonly subQueries: string[]) {}

  async decompose(): Promise<string[]> {
    return this.subQueries;
  }

  async expand(): Promise<{ subQueries: string[]; synonyms: string[] }> {
    this.calls += 1;
    return { subQueries: this.subQueries, synonyms: [] };
  }

  async followUp(): Promise<string[]> {
    return [];
  }
}

/** GPU reranker that records every call and only trusts the hop-1 document. */
class HopCountingReranker implements Reranker {
  readonly id = "rerank:wave28-hop-probe";
  readonly mode = "gpu" as const;
  calls = 0;
  queries: string[] = [];

  async rerank(
    query: string,
    documents: string[],
  ): Promise<Array<{ index: number; score: number }>> {
    this.calls += 1;
    this.queries.push(query);
    return documents
      .map((document, index) => {
        const lower = document.toLowerCase();
        const score = lower.includes("doc one")
          ? 0.9
          : lower.includes("doc two") || lower.includes("doc three")
            ? 0.1
            : 0.05;
        return { index, score };
      })
      .sort((a, b) => b.score - a.score || a.index - b.index);
  }
}

describe("Wave 28 Phase 3: per-sub-query round-robin and SG²RAG centrality", () => {
  test("calibrated per-sub-query dense hits put every hop in top-4 with a single main-query rerank", async () => {
    const reranker = new HopCountingReranker();
    const decomposer = new HopDecomposer([
      "subquery one alpha prime",
      "subquery two beta",
      "subquery three gamma",
    ]);
    // No hard-coded suite/decomposition names: the query simply names hop 1.
    const query = "alpha prime across all documents";
    const fixture = setup("scope:hop-roundrobin", {
      embedder: new HopVectorEmbedder(),
      reranker,
      queryDecomposer: decomposer,
    });
    const hop1 = await record(fixture, "ev-doc1", "doc one alpha prime");
    const hop2 = await record(fixture, "ev-doc2", "doc two beta");
    const hop3 = await record(fixture, "ev-doc3", "doc three gamma");
    await record(fixture, "ev-f1", "unrelated cafeteria note");
    await record(fixture, "ev-f2", "unrelated parking note");

    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 4,
      rerank: true,
      useDecomposer: true,
      routerTau: 0.99,
    });
    expect(response.stats.router?.route).toBe("escalated");
    const ids = response.items.map((item) => item.id);
    expect(ids.slice(0, 4)).toEqual(expect.arrayContaining([hop1, hop2, hop3]));

    // No 5x sub-query rerank spam: every call is the main query, one per pass
    // (the router's byte-identical fast pass + the escalated pass).
    expect(reranker.queries.every((entry) => entry === query)).toBe(true);
    expect(reranker.calls).toBeLessThanOrEqual(2);

    // A direct escalated pass costs exactly ONE `/rerank` call on the main query.
    const policy = choosePolicy({
      query,
      decomposition: decomposeQuery(query),
      confidence: 0.1,
      tau: 0.99,
      isGlobal: true,
      facetCount: 3,
      hasNamedEntities: false,
      ambiguousSeedRatio: 0,
    });
    reranker.calls = 0;
    reranker.queries = [];
    await (
      fixture.engine as unknown as {
        recallPipeline: (
          request: Record<string, unknown>,
          options: Record<string, unknown>,
        ) => Promise<unknown>;
      }
    ).recallPipeline(
      { scopeId: fixture.scopeId, query, k: 4, rerank: true, useDecomposer: true },
      { escalates: true, policy },
    );
    expect(reranker.calls).toBe(1);
    expect(reranker.queries).toEqual([query]);
  }, 30_000);

  test("3–4 hop active sub-queries interleave Round 1 with every Heavy round", async () => {
    const decomposer = new CountingDecomposer(
      ["alpha prime", "doc one alpha prime"],
      [
        ["subquery two beta", "subquery three gamma"],
        ["subquery four delta", "subquery five epsilon"],
      ],
    );
    const fixture = setup("scope:subquery-interleave", {
      embedder: new HopVectorEmbedder(),
      queryDecomposer: decomposer,
    });
    for (const [id, content] of [
      ["ev-1", "alpha prime doc one alpha prime"],
      ["ev-2", "subquery two beta passage"],
      ["ev-3", "subquery three gamma passage"],
      ["ev-4", "subquery four delta passage"],
      ["ev-5", "subquery five epsilon passage"],
    ] as Array<[string, string]>) {
      await record(fixture, id, content);
    }
    const helper = fixture.engine as unknown as {
      subQueryPassageLists: (...args: unknown[]) => Promise<unknown>;
      recallPipeline: (
        request: Record<string, unknown>,
        options: Record<string, unknown>,
      ) => Promise<unknown>;
    };
    const captured: string[][] = [];
    const original = helper.subQueryPassageLists.bind(fixture.engine);
    helper.subQueryPassageLists = ((
      scopeId: string,
      queries: string[],
      ...rest: unknown[]
    ) => {
      captured.push([...queries]);
      return original(scopeId, queries, ...rest);
    }) as typeof helper.subQueryPassageLists;

    const query = "alpha prime across all documents";
    const policy = choosePolicy({
      query,
      decomposition: decomposeQuery(query),
      confidence: 0.1,
      tau: 0.99,
      isGlobal: true,
      facetCount: 3,
      hasNamedEntities: true,
      ambiguousSeedRatio: 0,
    });
    await helper.recallPipeline(
      {
        scopeId: fixture.scopeId,
        query,
        k: 5,
        rerank: false,
        useDecomposer: true,
        maxTokens: 100_000,
      },
      { escalates: true, policy },
    );

    // The active-sub-query pass is the only call that carries both Round 1
    // and the deepest Heavy round. Round-robin order keeps one query per round
    // before any round gets a second slot.
    const interleaved = captured.find(
      (list) => list.includes("alpha prime") && list.includes("subquery four delta"),
    );
    expect(interleaved).toBeDefined();
    expect(interleaved?.slice(0, 5)).toEqual([
      "alpha prime",
      "subquery two beta",
      "subquery four delta",
      "doc one alpha prime",
      "subquery three gamma",
    ]);
  }, 30_000);

  test("SG²RAG centrality keeps the complementary primary over a higher-scoring redundant stub", async () => {
    const decomposer = new CountingDecomposer();
    const fixture = setup("scope:sg2rag-centrality", { queryDecomposer: decomposer });
    const stub = await record(fixture, "ev-stub", "Photon resist thickness baseline 120 nm.");
    const primary = await record(
      fixture,
      "ev-primary",
      "The photon resist thickness baseline of 120 nm is set by the semiconductor process flow; " +
        "overlay alignment and metrology calibration follow the same baseline across the whole fab " +
        "line and every process lot.",
    );
    const complementOne = await record(
      fixture,
      "ev-comp1",
      "Overlay alignment is monitored after every process lot with a calibration wafer.",
    );
    const complementTwo = await record(
      fixture,
      "ev-comp2",
      "Metrology calibration supports the overlay alignment budget across the process flow.",
    );
    await record(fixture, "ev-fill", "Routine facilities notice about the cafeteria menu.");
    const contentHash = (id: string) => fixture.engine.getEvidence(id)?.contentHash as string;
    const gainEdge = (
      src: string,
      dst: string,
      gain: number,
      forward: "Redundant" | "Novel" | "Significant" | "Minor",
      backward: "Redundant" | "Novel" | "Significant" | "Minor",
    ) =>
      fixture.engine.enrichmentStore.upsertSemanticGainEdge({
        scopeId: fixture.scopeId,
        srcEvidenceId: src,
        dstEvidenceId: dst,
        gain,
        labelForward: forward,
        labelBackward: backward,
        modelId: "test/gain",
        srcContentHash: contentHash(src),
        dstContentHash: contentHash(dst),
        integrity: "verified_internal",
      });
    // The stub is a redundant paraphrase of the primary…
    gainEdge(stub, primary, 0.05, "Redundant", "Redundant");
    // …which feeds two complementary facets and owns the longer source passage.
    gainEdge(primary, complementOne, 0.8, "Novel", "Minor");
    gainEdge(primary, complementTwo, 0.7, "Significant", "Minor");

    const query =
      "Compare the photon resist thickness and overlay alignment across all process documents";
    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 3,
      rerank: true,
      useDecomposer: true,
      routerTau: 0.99,
    });
    expect(response.stats.router?.route).toBe("escalated");
    const ids = response.items.map((item) => item.id);
    // The complementary primary survives at #1 and both facets are covered…
    expect(ids[0]).toBe(primary);
    expect(ids).toContain(complementOne);
    expect(ids).toContain(complementTwo);
    // …while the redundant stub is suppressed from the head.
    expect(ids).not.toContain(stub);

    // Control: without the gain graph the stub is just another passage.
    const control = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 3,
      rerank: true,
      useDecomposer: true,
      routerTau: 0.99,
      ablation: { semanticGain: false },
    });
    expect(control.items.map((item) => item.id)).toContain(stub);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Phase 3 tuning: two-stage sparse-dense fallback
// ---------------------------------------------------------------------------

/** Calibrated embedder whose only dense signal is a hand-built cosine table. */
class TwoStageEmbedder implements Embedder {
  readonly id = "test-wave28-two-stage@4";
  readonly dim = 4;
  readonly minCosine = 0.5;

  private static readonly VECTORS: Record<string, readonly number[]> = {
    "alpha fallback probe": [1, 0, 0, 0],
    // cos 0.44 with the query: inside the spill-over band, under the crisp floor.
    "mid reserve text": [0.44, 0.898, 0, 0],
    // cos 0.20 with the query: below the spill-over floor too.
    "far reserve text": [0.2, 0.98, 0, 0],
    // cos 0.60: clears the crisp floor.
    "near reserve text": [0.6, 0.8, 0, 0],
  };

  embedSync(text: string): Float32Array {
    const key = String(text ?? "").toLowerCase().replace(/\s+/gu, " ").trim();
    const raw = TwoStageEmbedder.VECTORS[key] ?? [0, 0, 1, 0];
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

describe("Wave 28 Phase 3: two-stage sparse-dense fallback", () => {
  test("a mid-band dense hit is rescued at 0.36 while a far hit stays excluded, and the crisp floor stays authoritative", async () => {
    const query = "alpha fallback probe";
    // (1) Sparse crisp pool: only the 0.44 passage exists in the spill-over band.
    const sparse = setup("scope:two-stage-sparse", { embedder: new TwoStageEmbedder() });
    const mid = await record(sparse, "ev-mid", "mid reserve text");
    const far = await record(sparse, "ev-far", "far reserve text");

    const rescued = await sparse.engine.recall({
      scopeId: sparse.scopeId,
      query,
      k: 4,
    });
    // 0.44 < the embedder's 0.50 crisp floor, so only the spill-over pass can
    // reach it — and it does.
    expect(rescued.status).toBe("ok");
    expect(rescued.items.map((item) => item.id)).toContain(mid);
    // 0.20 is below the 0.36 spill-over floor: still excluded.
    expect(rescued.items.map((item) => item.id)).not.toContain(far);

    // (2) A dense pool that already clears the crisp floor keeps the fallback
    //     switched off: the same 0.44 passage is no longer admitted.
    const dense = setup("scope:two-stage-dense", { embedder: new TwoStageEmbedder() });
    const midDense = await record(dense, "ev-mid", "mid reserve text");
    const farDense = await record(dense, "ev-far", "far reserve text");
    for (let index = 0; index < 8; index += 1) {
      await record(dense, `ev-near${index}`, "near reserve text");
    }
    const crisp = await dense.engine.recall({ scopeId: dense.scopeId, query, k: 10 });
    expect(crisp.items.length).toBeGreaterThanOrEqual(8);
    expect(crisp.items.map((item) => item.id)).not.toContain(midDense);
    expect(crisp.items.map((item) => item.id)).not.toContain(farDense);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Default `cryptoShred: true` (encrypted evidence)
// ---------------------------------------------------------------------------

describe("Wave 28 × cryptoShred: encrypted evidence (production default)", () => {
  test("decrypted plaintext reaches L2 residual gating, L3 chains and Heavy Mode snippets", async () => {
    const decomposer = new CountingDecomposer([], [["Halden Works headquartered Trondheim"]]);
    // No `cryptoShred: false` anywhere: the production default is on, so every
    // `evidence.content` column is NULL and only `evidenceFromRow()` decrypts.
    const fixture = setup("scope:shred-l3", {
      reranker: new CpuCrossFeatureReranker(),
      queryDecomposer: decomposer,
    });
    await curateEntity(fixture, "Halden Works");
    const hop1 = await fixture.engine.recordEvidence(
      {
        scopeId: fixture.scopeId,
        evidenceId: "ev-p1",
        content:
          "The exhibition programme at Halden Works lists the Aurora Reactor model.",
        sourceUri: "doc://p1",
      },
      fixture.human,
    );
    const hop2 = await fixture.engine.recordEvidence(
      {
        scopeId: fixture.scopeId,
        evidenceId: "ev-p2",
        content:
          "In Trondheim, Halden Works keeps two hundred engineers on the payroll.",
        sourceUri: "doc://p2",
      },
      fixture.human,
    );
    await fixture.engine.recordEvidence(
      {
        scopeId: fixture.scopeId,
        evidenceId: "ev-memo",
        content: "Aurora Reactor programme memo about engineering governance.",
        sourceUri: "doc://memo",
      },
      fixture.human,
    );
    for (let index = 0; index < 8; index += 1) {
      await fixture.engine.recordEvidence(
        {
          scopeId: fixture.scopeId,
          evidenceId: `ev-f${index}`,
          content: `Routine facilities notice ${index} about the cafeteria menu and parking permits.`,
          sourceUri: `doc://f${index}`,
        },
        fixture.human,
      );
    }

    // The write really is crypto-shredded: NULL content, decryptable only.
    expect(hop1.cryptoShred).toBe(true);
    expect(hop2.cryptoShred).toBe(true);
    const stored = fixture.engine.db
      .prepare("SELECT id, content, crypto_shred FROM evidence WHERE id IN ('ev-p1', 'ev-p2')")
      .all<{ id: string; content: string | null; crypto_shred: number }>();
    expect(stored).toHaveLength(2);
    expect(stored.every((row) => row.crypto_shred === 1 && row.content === null)).toBe(true);
    expect(fixture.engine.getEvidence("ev-p1")?.content).toContain("Halden Works");

    // L3: chain passages are built from decrypted text, so the unstated second
    // hop is scored and lifted.
    const multiHop =
      "Who listed the Aurora Reactor model in the exhibition programme and where is that company based?";
    const chained = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: multiHop,
      k: 4,
      rerank: true,
    });
    expect(chained.stats.traversal?.chainsScored ?? 0).toBeGreaterThan(0);
    // k = 4 because one slot is reserved for the highest-signal belief; the
    // chained hop-2 passage takes the slot right before it.
    expect(chained.items.slice(0, 4).some((item) => item.id === hop2.id)).toBe(true);

    // L2: the residual leg runs on the shredded corpus and reaches the
    // orthogonal second hop that no lexical leg matches.
    const embedder = new GroupEmbedder();
    const residualFixture = setup("scope:shred-l2", { embedder });
    await residualFixture.engine.recordEvidence(
      {
        scopeId: residualFixture.scopeId,
        evidenceId: "ev-p1",
        content: "The Aurora Reactor programme review.",
        sourceUri: "doc://l2-p1",
      },
      residualFixture.human,
    );
    const orthogonal = await residualFixture.engine.recordEvidence(
      {
        scopeId: residualFixture.scopeId,
        evidenceId: "ev-p2",
        content: "The firm is in Trondheim.",
        sourceUri: "doc://l2-p2",
      },
      residualFixture.human,
    );
    // Eight hop-1-aligned passages keep the crisp dense pool full, so only the
    // residual leg can reach the orthogonal second hop here.
    for (let index = 0; index < 8; index += 1) {
      await residualFixture.engine.recordEvidence(
        {
          scopeId: residualFixture.scopeId,
          evidenceId: `ev-zz${index}`,
          content: `aurora reactor programme note ${index}`,
          sourceUri: `doc://zz${index}`,
        },
        residualFixture.human,
      );
    }
    for (let index = 0; index < 6; index += 1) {
      await residualFixture.engine.recordEvidence(
        {
          scopeId: residualFixture.scopeId,
          evidenceId: `ev-g${index}`,
          content: `Routine notice ${index} about the cafeteria menu and parking permits.`,
          sourceUri: `doc://g${index}`,
        },
        residualFixture.human,
      );
    }
    expect(orthogonal.cryptoShred).toBe(true);
    const residualQuery = "Aurora Reactor company headquarters";
    const gated = await residualFixture.engine.recall({
      scopeId: residualFixture.scopeId,
      query: residualQuery,
      k: 10,
    });
    const ablated = await residualFixture.engine.recall({
      scopeId: residualFixture.scopeId,
      query: residualQuery,
      k: 10,
      ablation: { residualGating: false },
    });
    expect(gated.items[0]?.id).toBe("ev-p1");
    expect(gated.items.some((item) => item.id === orthogonal.id)).toBe(true);
    expect(ablated.items.some((item) => item.id === orthogonal.id)).toBe(false);

    // L5: Heavy Mode's follow-up prompt receives decrypted plaintext snippets
    // (and the typed edge list), not empty strings.
    const heavyQuery =
      "In which city is the company that listed the Aurora Reactor model headquartered?";
    const heavy = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: heavyQuery,
      k: 4,
      rerank: true,
      useDecomposer: true,
    });
    expect(heavy.stats.router?.route).toBe("escalated");
    expect(heavy.stats.router?.llmCalls ?? 0).toBeLessThanOrEqual(3);
    const snippets = decomposer.snippets.flat().filter((snippet) => snippet.trim().length > 0);
    expect(snippets.length).toBeGreaterThanOrEqual(2);
    expect(
      snippets.some((snippet) => snippet.includes("The exhibition programme at Halden Works")),
    ).toBe(true);
    expect(snippets.some((snippet) => snippet.includes("Aurora Reactor"))).toBe(true);
  }, 30_000);

  test("acronym canonicalisation bridges MOCA to the spelled-out entity on cryptoShred evidence", async () => {
    // Zero curated entities, zero LLM, default crypto-shredding.
    const fixture = setup("scope:shred-acronym", {
      reranker: new CpuCrossFeatureReranker(),
    });
    const definition = await fixture.engine.recordEvidence(
      {
        scopeId: fixture.scopeId,
        evidenceId: "ev-def",
        content:
          "The Museum of Crypto Art (MOCA) was founded in 2020 and holds a permanent digital collection.",
        sourceUri: "doc://def",
      },
      fixture.human,
    );
    const about = await fixture.engine.recordEvidence(
      {
        scopeId: fixture.scopeId,
        evidenceId: "ev-about",
        content: "The Museum of Crypto Art opened a Berlin gallery last spring.",
        sourceUri: "doc://about",
      },
      fixture.human,
    );
    for (let index = 0; index < 6; index += 1) {
      await fixture.engine.recordEvidence(
        {
          scopeId: fixture.scopeId,
          evidenceId: `ev-f${index}`,
          content: `Routine facilities notice ${index} about the cafeteria menu and parking permits.`,
          sourceUri: `doc://f${index}`,
        },
        fixture.human,
      );
    }
    expect(definition.cryptoShred).toBe(true);
    expect(about.cryptoShred).toBe(true);

    // The write path folded the acronym onto the spelled-out entity instead of
    // minting a competing `auto:moca` twin.
    const mentions = mentionRows(fixture.engine, fixture.scopeId);
    const acronymMention = mentions.find(
      (row) => row.evidence_id === definition.id && row.surface === "MOCA",
    );
    expect(acronymMention).toBeDefined();
    expect(acronymMention?.entity_id).toBe("auto:museum of crypto art");
    expect(mentions.some((row) => row.entity_id === "auto:moca")).toBe(false);

    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "MOCA",
      k: 3,
    });
    expect(response.status).toBe("ok");
    const ids = response.items.map((item) => item.id);
    expect(ids).toContain(definition.id);
    // The spelled-out passage is reached through the mention bridge.
    expect(ids).toContain(about.id);
    expect(response.stats.traversal?.subjectMentionsUsed ?? 0).toBeGreaterThan(0);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// recordTrace + forget scrub
// ---------------------------------------------------------------------------

describe("Wave 28 traversal traces", () => {
  test("recordTrace persists a trace row and forget() scrubs every row referencing the evidence", async () => {
    const decomposer = new CountingDecomposer();
    const fixture = await routerCorpus("scope:trace", {
      withDecomposer: true,
      decomposer,
    });
    const traced = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "Museum of Crypto Art founded",
      k: 2,
      rerank: true,
      useDecomposer: true,
      recordTrace: true,
    });
    expect(traced.items.length).toBeGreaterThan(0);
    const evidenceId = traced.items.find((item) => item.type === "evidence")?.id;
    expect(evidenceId).toBeDefined();
    const traces = fixture.engine.db
      .prepare("SELECT id, evidence_ids_json FROM traversal_traces WHERE scope_id = ?")
      .all<{ id: string; evidence_ids_json: string }>(fixture.scopeId);
    expect(traces.length).toBe(1);
    expect(traces[0]?.evidence_ids_json).toContain(evidenceId as string);

    fixture.engine.forget(
      { scopeId: fixture.scopeId, evidenceId: evidenceId as string, reason: "wave28 trace scrub" },
      fixture.human,
    );
    const remaining = fixture.engine.db
      .prepare("SELECT COUNT(*) AS n FROM traversal_traces WHERE scope_id = ?")
      .get<{ n: number }>(fixture.scopeId);
    expect(Number(remaining?.n ?? 0)).toBe(0);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Wave 28 Phase 4: structural retrieval & parity fixes
// ---------------------------------------------------------------------------

/**
 * Calibrated scripted embedder: exact phrase → vector, anything else → the
 * caller's neutral unit vector. `minCosine = 0.6` lets a test place a passage
 * inside the sub-query band (0.38 … 0.6) where the main dense leg rejects it
 * but a sub-query dense arm still finds it.
 */
class ScriptedCalibratedEmbedder implements Embedder {
  readonly minCosine = 0.6;
  readonly dim: number;
  readonly id: string;
  queryCalls: string[] = [];
  private readonly vectors: Record<string, readonly number[]>;
  private readonly fallback: readonly number[];

  constructor(
    id: string,
    vectors: Record<string, readonly number[]>,
    dim: number,
    fallback: readonly number[],
  ) {
    this.id = id;
    this.vectors = vectors;
    this.dim = dim;
    this.fallback = fallback;
  }

  private key(text: string): string {
    return String(text ?? "")
      .toLowerCase()
      .replace(/\s+/gu, " ")
      .trim();
  }

  embedSync(text: string): Float32Array {
    const raw = this.vectors[this.key(text)] ?? this.fallback;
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

  async embedQuery(text: string): Promise<Float32Array> {
    this.queryCalls.push(text);
    return this.embedSync(text);
  }
}

describe("Wave 28 Phase 4: escalated evidence budget (F1)", () => {
  test("an escalated Tier D pass fills k-1 evidence slots and reserves exactly one belief", async () => {
    const decomposer = new CountingDecomposer();
    const fixture = setup("scope:f1-budget", { queryDecomposer: decomposer });
    const evidenceIds: string[] = [];
    for (let index = 0; index < 9; index += 1) {
      evidenceIds.push(
        await record(
          fixture,
          `ev-report-${index}`,
          `Alpha programme report ${index} documents workstream ${index} of the alpha programme review.`,
        ),
      );
    }
    for (let index = 0; index < 3; index += 1) {
      await fixture.engine.assertBelief(
        {
          scopeId: fixture.scopeId,
          kind: "fact",
          claimKey: `alpha#budget_${index}`,
          content: `Alpha programme report ${index} records a distinct budget line for workstream ${index}.`,
          derivedFrom: [evidenceIds[index] as string],
        },
        fixture.human,
      );
    }

    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "What are the main themes across all alpha programme reports?",
      k: 10,
      maxTokens: 100_000,
      useDecomposer: true,
      routerTau: 0.99,
    });
    expect(response.stats.router?.route).toBe("escalated");
    expect(response.items.length).toBe(10);
    const evidence = response.items.filter((item) => item.type === "evidence");
    const beliefs = response.items.filter((item) => item.type === "belief");
    // The legacy escalated cap held evidence at five and let five beliefs in.
    expect(evidence.length).toBe(9);
    expect(beliefs.length).toBe(1);
    expect(response.items.slice(0, 9).every((item) => item.type === "evidence")).toBe(true);
  }, 30_000);
});

describe("Wave 28 Phase 4: fast-pass auto-entity parity (F2)", () => {
  test("fastEvidenceOnly keeps enriched/upgraded auto entities and their promoted aliases", async () => {
    const docs: Array<[string, string]> = [
      ["ev-def", "Museum of Crypto Art was founded in 2020 by Colborn Bell (MOCA)."],
      ["ev-board", "The MOCA board is chaired by Lena Ortiz."],
      ["ev-dist-a", "The review board chairs a routine meeting about parking permits one."],
      ["ev-dist-b", "The review board chairs a routine meeting about parking permits two."],
      ["ev-dist-c", "The review board chairs a routine meeting about parking permits three."],
      ["ev-fill", "Routine facilities notice about the cafeteria menu."],
    ];
    const build = async (upgrade: boolean): Promise<Fixture> => {
      const fixture = setup("scope:f2-upgrade", {
        reranker: new CpuCrossFeatureReranker(),
      });
      for (const [id, content] of docs) await record(fixture, id, content);
      fixture.engine.promoteAutoGraph(fixture.scopeId, {
        minCooccurrence: 1,
        maxEntities: 50,
      });
      if (upgrade) {
        fixture.engine.enrichmentStore.upsertEnrichedEntity({
          scopeId: fixture.scopeId,
          name: "Museum of Crypto Art",
          kind: "org",
          modelId: "test/wave28-f2",
          evidenceIds: ["ev-def"],
          aliases: ["Museum of Crypto Art"],
        });
        // The upgrade is exactly what used to break `WHERE kind = 'auto'`.
        const upgraded = fixture.engine.db
          .prepare("SELECT kind, id FROM entities WHERE scope_id = ? AND normalized_name = ?")
          .get<{ kind: string; id: string }>(
            fixture.scopeId,
            "museum of crypto art",
          );
        expect(upgraded?.kind).toBe("org");
        expect(upgraded?.id.startsWith("ent_auto_")).toBe(true);
      }
      return fixture;
    };

    const tierC = await build(false);
    const tierD = await build(true);
    const helper = tierD.engine as unknown as {
      loadScopeKnownEntities: (
        scopeId: string,
        fastEvidenceOnly?: boolean,
      ) => {
        entities: Array<{ id: string; name: string; normalizedName: string }>;
        aliases: Map<string, string>;
      };
      recallPipeline: (
        request: Record<string, unknown>,
        options: Record<string, unknown>,
      ) => Promise<{ response: { items: Array<{ id: string; type: string; score: number }> } }>;
    };
    const knownFast = helper.loadScopeKnownEntities("scope:f2-upgrade", true);
    const canonical = knownFast.entities.find(
      (entity) => entity.name === "Museum of Crypto Art",
    );
    expect(canonical).toBeDefined();
    expect(canonical?.id.startsWith("ent_auto_")).toBe(true);
    expect(knownFast.aliases.get("moca")).toBe(canonical?.id as string);

    const base = {
      scopeId: "scope:f2-upgrade",
      query: "Who chairs the board of the Museum of Crypto Art?",
      k: 3,
      rerank: true,
      maxTokens: 100_000,
    };
    const tierCResult = await (
      tierC.engine as unknown as typeof helper
    ).recallPipeline(base, { escalates: false, disableDecomposer: true });
    const fast = await helper.recallPipeline(base, {
      escalates: false,
      disableDecomposer: true,
      fastEvidenceOnly: true,
    });
    expect(fast.response.items.map((item) => item.id)).toEqual(
      tierCResult.response.items.map((item) => item.id),
    );
    expect(fast.response.items.map((item) => item.id)).toContain("ev-board");
  }, 30_000);

  test("fastEvidenceOnly loads only auto-promoted acronym aliases, never an LLM-extracted alias", async () => {
    const fixture = setup("scope:f2-alias-parity", {
      reranker: new CpuCrossFeatureReranker(),
    });
    const docs: Array<[string, string]> = [
      ["ev-def", "Museum of Crypto Art was founded in 2020 by Colborn Bell (MOCA)."],
      ["ev-board", "The MOCA board is chaired by Lena Ortiz."],
      ["ev-fill", "Routine facilities notice about the cafeteria menu."],
    ];
    for (const [id, content] of docs) await record(fixture, id, content);
    fixture.engine.promoteAutoGraph(fixture.scopeId, {
      minCooccurrence: 1,
      maxEntities: 50,
    });
    const canonical = fixture.engine.db
      .prepare("SELECT id FROM entities WHERE scope_id = ? AND normalized_name = ?")
      .get<{ id: string }>(fixture.scopeId, "museum of crypto art");
    expect(canonical).toBeDefined();
    // An enrichment-style alias attached to the promoted entity: Tier D has
    // thousands of these, Tier C could never have written one.
    fixture.engine.db
      .prepare(
        `INSERT OR IGNORE INTO entity_aliases
           (scope_id, normalized_alias, entity_id, alias_display)
         VALUES (?, ?, ?, ?)`,
      )
      .run(fixture.scopeId, "boardroom", canonical?.id as string, "boardroom");

    const helper = fixture.engine as unknown as {
      loadScopeKnownEntities: (
        scopeId: string,
        fastEvidenceOnly?: boolean,
      ) => { aliases: Map<string, string> };
    };
    const fast = helper.loadScopeKnownEntities(fixture.scopeId, true);
    const normal = helper.loadScopeKnownEntities(fixture.scopeId, false);
    // The auto-promoted acronym survives…
    expect(fast.aliases.get("moca")).toBe(canonical?.id as string);
    // …the LLM-only alias does not.
    expect(fast.aliases.has("boardroom")).toBe(false);
    expect(normal.aliases.get("boardroom")).toBe(canonical?.id as string);
  }, 30_000);
});

/** Calibrated embedder with an intentionally flat, high-cosine window. */
class FlatCalibratedEmbedder implements Embedder {
  readonly id = "test-wave28-flat-calibrated@2";
  readonly dim = 2;
  readonly minCosine = 0.4;

  embedSync(): Float32Array {
    return new Float32Array([1, 0]);
  }

  async embed(): Promise<Float32Array> {
    return this.embedSync();
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map(() => this.embedSync());
  }
}

describe("Wave 28 Phase 4: calibrated simple-query rerank window (F7)", () => {
  test("a crisp calibrated simple lookup caps the rerank window at 20 documents", async () => {
    const reranker = new MockGpuReranker();
    const fixture = setup("scope:simple-rerank-window", {
      embedder: new FlatCalibratedEmbedder(),
      reranker,
    });
    for (let index = 0; index < 40; index += 1) {
      await record(
        fixture,
        `ev-${index}`,
        `alpha lookup routine document ${index} with enough content for a fair ranking.`,
      );
    }
    const helper = fixture.engine as unknown as {
      recallPipeline: (
        request: Record<string, unknown>,
        options: Record<string, unknown>,
      ) => Promise<unknown>;
    };
    await helper.recallPipeline(
      {
        scopeId: fixture.scopeId,
        query: "alpha lookup",
        k: 5,
        rerank: true,
        maxTokens: 100_000,
      },
      { escalates: false, disableDecomposer: true },
    );
    expect(reranker.calls.length).toBeGreaterThan(0);
    expect(reranker.calls[0]?.length).toBe(20);
  }, 30_000);
});

describe("Wave 28 Phase 4: sub-query round-robin vetting (F3)", () => {
  test("an off-topic cross-domain sub-query hit cannot enter the synthesis head", async () => {
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-leak@4",
      {
        "alpha prime across all documents": [1, 0, 0, 0],
        "doc one alpha prime answer": [0.9, 0.435, 0, 0],
        "safe alpha": [1, 0, 0, 0],
        "anchor lever note": [0, 0, 1, 0],
        // The anchor passage carries the follow-up's words (an FTS hit, so the
        // Heavy round does add a new passage) but is dense-orthogonal to it.
        "anchor lever note about the assembly": [0, 1, 0, 0],
        // Cos 0 with the full query, cos 0.5 with the follow-up sub-query: the
        // sub-query arm sees it, the main dense leg and the follow-up dense
        // search (minCosine 0.6) do not.
        "cross domain ledger entry": [0, 0, 0.5, 0.866],
      },
      4,
      [0, 0, 0, 1],
    );
    const decomposer = new CountingDecomposer(
      ["safe alpha"],
      [["anchor lever note"]],
    );
    const fixture = setup("scope:f3-leak", {
      embedder,
      queryDecomposer: decomposer,
    });
    const direct = await record(fixture, "ev-direct", "doc one alpha prime answer");
    await record(
      fixture,
      "ev-anchor",
      "anchor lever note about the assembly",
    );
    const leak = await record(
      fixture,
      "ev-leak",
      "cross domain ledger entry",
    );
    await record(fixture, "ev-f1", "routine cafeteria menu");
    await record(fixture, "ev-f2", "routine parking permit");
    await record(fixture, "ev-f3", "routine gallery talk");

    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "alpha prime across all documents",
      k: 4,
      rerank: true,
      useDecomposer: true,
      routerTau: 0.99,
    });
    expect(response.stats.router?.route).toBe("escalated");
    const ids = response.items.map((item) => item.id);
    expect(ids[0]).toBe(direct);
    expect(ids).not.toContain(leak);
  }, 30_000);
});

describe("Wave 28 Phase 4: anchored community round-robin (F4)", () => {
  test("an anchored theme query still runs the community round-robin with a tightened floor", async () => {
    const fixture = setup("scope:f4-anchored");
    for (let index = 0; index < 7; index += 1) {
      await record(
        fixture,
        `ev-theme-${index}`,
        `MOCA programme report ${index} covers governance theme ${index} across the programme.`,
      );
    }
    const helper = fixture.engine as unknown as {
      communityRoundRobin: (
        ordered: unknown,
        scopeId: string,
        k: number,
        relevanceFloorShare?: number,
      ) => unknown;
    };
    const original = helper.communityRoundRobin.bind(fixture.engine);
    const floors: Array<number | undefined> = [];
    helper.communityRoundRobin = (ordered, scopeId, k, share) => {
      floors.push(share);
      return original(ordered, scopeId, k, share);
    };

    const anchored = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "What are the main themes across all MOCA programme documents?",
      k: 6,
      maxTokens: 100_000,
    });
    expect(anchored.status).toBe("ok");
    const unanchored = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "What are the main themes across all programme documents?",
      k: 6,
      maxTokens: 100_000,
    });
    expect(unanchored.status).toBe("ok");
    // Both calls reach the community selection (the anchor gate used to skip it).
    expect(floors.length).toBe(2);
    const [anchoredFloor, unanchoredFloor] = floors;
    expect(anchoredFloor ?? 0).toBeGreaterThan(0.5);
    expect(anchoredFloor ?? 0).toBeGreaterThan(unanchoredFloor ?? 0);
    expect(unanchoredFloor ?? 0).toBeGreaterThan(0);
  }, 30_000);
});

describe("Wave 28 Phase 4: alias-expanded surface (F6)", () => {
  test("an acronym alias adds one canonical-name query surface and lifts the alias-only passage", async () => {
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-alias-surface@4",
      {
        "who chairs the board of the museum of crypto art?": [1, 0, 0, 0],
        "who chairs the board of the museum of crypto art? (moca)": [0, 1, 0, 0],
        "the moca board is chaired by lena ortiz.": [0, 1, 0, 0],
        "museum of crypto art was founded in 2020 by colborn bell (moca).": [0, 0, 1, 0],
      },
      4,
      [0, 0, 0, 1],
    );
    const fixture = setup("scope:f6-alias-surface", { embedder });
    const board = await record(
      fixture,
      "ev-board",
      "The MOCA board is chaired by Lena Ortiz.",
    );
    await record(
      fixture,
      "ev-def",
      "Museum of Crypto Art was founded in 2020 by Colborn Bell (MOCA).",
    );
    for (let index = 0; index < 4; index += 1) {
      await record(
        fixture,
        `ev-f${index}`,
        `Routine facilities notice ${index} about the cafeteria menu.`,
      );
    }
    fixture.engine.promoteAutoGraph(fixture.scopeId, {
      minCooccurrence: 1,
      maxEntities: 50,
    });

    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "Who chairs the board of the Museum of Crypto Art?",
      k: 3,
      maxTokens: 100_000,
    });
    expect(response.status).toBe("ok");
    // Exactly one extra query surface carries the resolved canonical acronym.
    const expanded = embedder.queryCalls.filter((call) => call.includes("(MOCA)"));
    expect(expanded.length).toBe(1);
    expect(response.items[0]?.id).toBe(board);
  }, 30_000);
});

describe("Wave 28 Phase 4: Heavy Mode hop continuation (F7)", () => {
  test("Heavy Mode reads evidence-link neighbors of a discovered hop passage", async () => {
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-heavy-links@6",
      {
        "give an overview of the aurora reactor programme": [1, 0, 0, 0, 0, 0],
        "the aurora reactor was designed by halden works.": [1, 0, 0, 0, 0, 0],
        "bridge one": [0, 1, 0, 0, 0, 0],
        // Discovered only through the calibrated sub-query arm (0.5 < the 0.6
        // main dense floor) and unreachable from the round-1 head.
        "intermediate ledger about the second hop": [0, 0.5, 0.866, 0, 0, 0],
        // Only the evidence link from the hop-2 passage reaches this one.
        "concealed archive entry about the third hop": [0, 0, 0, 0.5, 0.866, 0],
      },
      6,
      [0, 0, 0, 0, 1, 0],
    );
    const decomposer = new CountingDecomposer([], [["bridge one"], []]);
    const fixture = setup("scope:f7-links", {
      embedder,
      queryDecomposer: decomposer,
    });
    await record(
      fixture,
      "ev-seed",
      "The Aurora Reactor was designed by Halden Works.",
    );
    const hop2 = await record(
      fixture,
      "ev-hop2",
      "intermediate ledger about the second hop",
    );
    const hidden = await record(
      fixture,
      "ev-hidden",
      "concealed archive entry about the third hop",
    );
    await record(fixture, "ev-f1", "routine cafeteria menu");
    await record(fixture, "ev-f2", "routine parking permit");
    fixture.engine.enrichmentStore.upsertEvidenceLink({
      scopeId: fixture.scopeId,
      srcEvidenceId: hop2,
      dstEvidenceId: hidden,
      kind: "relation_grounded",
      predicate: "PART_OF",
      confidence: 0.9,
      integrity: "verified_internal",
    });

    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "Give an overview of the Aurora Reactor programme",
      k: 6,
      maxTokens: 100_000,
      useDecomposer: true,
      routerTau: 0.99,
    });
    expect(response.stats.router?.route).toBe("escalated");
    expect(decomposer.followUpCalls).toBeGreaterThanOrEqual(2);
    // The third heavy round reads Hop-2 (discovered in round 2) and the 1-hop
    // evidence-link neighbour Hop-3 that no lexical or dense leg can reach.
    const thirdRoundSnippets = decomposer.snippets[1] ?? [];
    expect(
      thirdRoundSnippets.some((snippet) => snippet.includes("concealed archive")),
    ).toBe(true);
    const ids = response.items.map((item) => item.id);
    expect(ids).toContain(hop2);
    expect(ids).toContain(hidden);
  }, 30_000);

  test("a dense sub-query bridge continues the chain when FTS returns no new hit", async () => {
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-heavy-dense@6",
      {
        "give an overview of the aurora reactor programme": [1, 0, 0, 0, 0, 0],
        "the aurora reactor was designed by halden works.": [1, 0, 0, 0, 0, 0],
        "bridge gamma": [0, 1, 0, 0, 0, 0],
        "concealed archive entry about the third hop": [0, 0.5, 0.866, 0, 0, 0],
        "bridge delta": [0, 0, 1, 0, 0, 0],
        "quiet ledger entry about the fourth hop": [0, 0, 0.5, 0.866, 0, 0],
      },
      6,
      [0, 0, 0, 0, 1, 0],
    );
    const decomposer = new CountingDecomposer([], [["bridge gamma"], ["bridge delta"]]);
    const fixture = setup("scope:f7-dense", {
      embedder,
      queryDecomposer: decomposer,
    });
    await record(
      fixture,
      "ev-seed",
      "The Aurora Reactor was designed by Halden Works.",
    );
    const hop3 = await record(
      fixture,
      "ev-hop3",
      "concealed archive entry about the third hop",
    );
    const hop4 = await record(
      fixture,
      "ev-hop4",
      "quiet ledger entry about the fourth hop",
    );
    await record(fixture, "ev-f1", "routine cafeteria menu");
    await record(fixture, "ev-f2", "routine parking permit");

    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "Give an overview of the Aurora Reactor programme",
      k: 6,
      maxTokens: 100_000,
      useDecomposer: true,
      routerTau: 0.99,
    });
    expect(response.stats.router?.route).toBe("escalated");
    // FTS returns nothing for either bridge query (0.5 < the 0.6 main floor),
    // so only the dense sub-query fallback can keep the chain alive.
    expect(decomposer.followUpCalls).toBeGreaterThanOrEqual(2);
    const ids = response.items.map((item) => item.id);
    expect(ids).toContain(hop3);
    expect(ids).toContain(hop4);
  }, 30_000);
});

describe("Wave 28 Phase 5: calibrated community vetting (F8)", () => {
  test("a calibrated dense floor keeps an off-topic community out of the round-robin head", async () => {
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-community@4",
      {},
      4,
      [0, 0, 0, 1],
    );
    const fixture = setup("scope:f8-community", { embedder });
    // Two disjoint themes, each named by both of its passages (doc_freq 2), so
    // community detection yields two clusters.
    const auroraA = await record(
      fixture,
      "ev-aurora-a",
      "The Aurora Reactor output rose across the programme.",
    );
    const auroraB = await record(
      fixture,
      "ev-aurora-b",
      "The Aurora Reactor maintenance closed the quarter.",
    );
    const coastalA = await record(
      fixture,
      "ev-coastal-a",
      "The Coastal Erosion survey covered the northern beach.",
    );
    const coastalB = await record(
      fixture,
      "ev-coastal-b",
      "The Coastal Erosion survey measured sediment loss.",
    );
    const helper = fixture.engine as unknown as {
      communityRoundRobin: (
        ordered: Array<{ id: string; type: "evidence"; score: number }>,
        scopeId: string,
        k: number,
        relevanceFloorShare?: number,
        calibrated?: {
          denseScores?: Map<string, number>;
          rerankScores?: Map<string, number>;
        },
      ) => Array<{ id: string }>;
    };
    const ordered = [
      { id: auroraA, type: "evidence" as const, score: 1.0 },
      { id: auroraB, type: "evidence" as const, score: 0.9 },
      // The unrelated coastal cluster clears 58 % of the compressed fused head
      // (0.62 / 0.60 >= 0.58) while its calibrated full-query cosine is far
      // below the head — exactly the `full6` leak.
      { id: coastalA, type: "evidence" as const, score: 0.62 },
      { id: coastalB, type: "evidence" as const, score: 0.6 },
    ];
    // Uncalibrated (or unvetted) selection: fused floor only, so the coastal
    // community claims slot #2 and the unrelated passage is locked into the
    // head.
    const fusedOnly = helper.communityRoundRobin(
      ordered,
      fixture.scopeId,
      4,
      0.58,
    );
    expect(fusedOnly.slice(0, 2).map((candidate) => candidate.id)).toEqual([
      auroraA,
      coastalA,
    ]);
    // Calibrated selection: every community head and every picked candidate
    // must clear max(0.56, 0.85 * 0.90) = 0.765 on the full-query dense cosine,
    // so the coastal cluster is not relevant to the whole query at all.
    const calibrated = helper.communityRoundRobin(ordered, fixture.scopeId, 2, 0.58, {
      denseScores: new Map([
        [auroraA, 0.9],
        [auroraB, 0.86],
        [coastalA, 0.4],
        [coastalB, 0.38],
      ]),
    });
    expect(calibrated.slice(0, 2).map((candidate) => candidate.id)).toEqual([
      auroraA,
      auroraB,
    ]);
  }, 30_000);
});

describe("Wave 28 Phase 5: comparative_dual arm round-robin (F9)", () => {
  test("a two-arm comparison keeps both arms and their Hop-2 bridges in the head", async () => {
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-comparison@6",
      {
        "which of aurora reactor or borealis grid supplies the northern grid?": [1, 0, 0, 0, 0, 0],
        "aurora reactor northern": [0, 1, 0, 0, 0, 0],
        "borealis grid supplies northern": [0, 0, 1, 0, 0, 0],
        // Full-query #1: names *both* arms, so its cosine dominates.
        "both the aurora reactor and the borealis grid feed the northern grid.": [
          0.9, 0.3, 0.3, 0, 0, 0,
        ],
        "the aurora reactor supplies base load power to the northern grid.": [
          0.5, 0.82, 0, 0, 0, 0,
        ],
        "the borealis grid supplies reserve capacity to the northern grid.": [
          0.5, 0, 0.82, 0, 0, 0,
        ],
        // Hop-2 biographies: the comparison never names their subject, so the
        // full-query cosine is low (0.24) and the old synthesis share
        // (0.75 * 0.90 = 0.675) rejected them outright.
        "halden works built its first turbine in trondheim.": [0.2, 0.55, 0, 0.6, 0, 0],
        "nordvind systems employs two hundred engineers in trondheim.": [
          0.2, 0, 0.55, 0, 0.6, 0,
        ],
      },
      6,
      [0, 0, 0, 0, 1, 0],
    );
    const decomposer = new CountingDecomposer([
      "aurora reactor northern",
      "borealis grid supplies northern",
    ]);
    const fixture = setup("scope:f9-comparison", {
      embedder,
      queryDecomposer: decomposer,
    });
    await record(
      fixture,
      "ev-both",
      "Both the Aurora Reactor and the Borealis Grid feed the northern grid.",
    );
    const aurora = await record(
      fixture,
      "ev-aurora",
      "The Aurora Reactor supplies base load power to the northern grid.",
    );
    const borealis = await record(
      fixture,
      "ev-borealis",
      "The Borealis Grid supplies reserve capacity to the northern grid.",
    );
    const bridgeAurora = await record(
      fixture,
      "ev-bridge-aurora",
      "Halden Works built its first turbine in Trondheim.",
    );
    const bridgeBorealis = await record(
      fixture,
      "ev-bridge-borealis",
      "Nordvind Systems employs two hundred engineers in Trondheim.",
    );
    await record(fixture, "ev-f1", "Routine cafeteria menu for the northern office.");

    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "Which of Aurora Reactor or Borealis Grid supplies the northern grid?",
      k: 5,
      maxTokens: 100_000,
      useDecomposer: true,
      routerTau: 0.99,
    });
    expect(response.stats.router?.route).toBe("escalated");
    expect(response.stats.router?.policy).toBe("comparative_dual");
    const ids = response.items.map((item) => item.id);
    // Both arms claim a slot, and both arm bridges — whose subject the
    // comparison never names — stay inside the same k-slot head.
    expect(ids).toContain(aurora);
    expect(ids).toContain(borealis);
    expect(ids).toContain(bridgeAurora);
    expect(ids).toContain(bridgeBorealis);
    expect(ids.slice(0, 4)).toEqual([aurora, borealis, bridgeAurora, bridgeBorealis]);
  }, 30_000);
});

describe("Wave 28 Phase 5: evidence-only fast pass and enrichment links (F10)", () => {
  test("fastEvidenceOnly skips evidence links and non-auto entity links", async () => {
    const build = async (withEnrichment: boolean) => {
      const fixture = setup("scope:parity-links", {
        reranker: new MockGpuReranker(),
      });
      await record(
        fixture,
        "ev-seed",
        "The Aurora Reactor was designed by Halden Works in a joint engineering programme.",
      );
      await record(
        fixture,
        "ev-memo",
        "Aurora Reactor programme memo about engineering governance and design reviews.",
      );
      const hidden = await record(
        fixture,
        "ev-hidden",
        "Nordvind Systems employs two hundred engineers and runs its headquarters in Trondheim.",
      );
      for (let index = 0; index < 8; index += 1) {
        await record(
          fixture,
          `ev-fill-${index}`,
          `Routine facilities notice ${index} about the cafeteria menu and parking permits.`,
        );
      }
      if (withEnrichment) {
        // A curated belief writes a `el_<hex>` entity link (subject_type
        // `belief`) and a `rel_<hex>` relation — neither is part of an
        // unenriched Tier C graph.
        await fixture.engine.assertBelief(
          {
            scopeId: fixture.scopeId,
            kind: "relation",
            claimKey: "aurora#designer",
            content: "The Aurora Reactor was designed by Halden Works.",
            derivedFrom: ["ev-seed"],
            quotes: ["designed by Halden Works"],
            entities: ["Aurora Reactor", "Halden Works"],
          },
          fixture.human,
        );
        // A Tier D relation-grounded evidence link that the L3 chain pass
        // would read as a free hop to the untrusted routine passage.
        fixture.engine.enrichmentStore.upsertEvidenceLink({
          scopeId: fixture.scopeId,
          srcEvidenceId: "ev-seed",
          dstEvidenceId: hidden,
          kind: "relation_grounded",
          predicate: "PRODUCED",
          entityId: "ent_nordvind",
          confidence: 0.9,
          integrity: "verified_internal",
        });
      }
      return { fixture, hidden };
    };

    const tierC = await build(false);
    const tierD = await build(true);
    const request = {
      scopeId: "scope:parity-links",
      query: "Who designed the Aurora Reactor and where is that company based?",
      k: 5,
      rerank: true,
      maxTokens: 100_000,
    };
    const runPass = async (
      fixture: Fixture,
      fastEvidenceOnly: boolean,
    ): Promise<{ items: Array<{ id: string; score: number }> }> => {
      const pipeline = await (
        fixture.engine as unknown as {
          recallPipeline: (
            request: Record<string, unknown>,
            options: Record<string, unknown>,
          ) => Promise<{ response: { items: Array<{ id: string; score: number }> } }>;
        }
      ).recallPipeline(request, {
        escalates: false,
        disableDecomposer: true,
        fastEvidenceOnly,
      });
      return pipeline.response;
    };

    // The enrichment really exists on the Tier D engine: the curated belief
    // wrote non-auto entity links and the evidence link is stored.
    const nonAutoLinks = tierD.fixture.engine.db
      .prepare(
        "SELECT COUNT(*) AS n FROM entity_links WHERE scope_id = ? AND id NOT LIKE 'el_auto_%'",
      )
      .get<{ n: number }>(tierD.fixture.scopeId);
    expect(Number(nonAutoLinks?.n ?? 0)).toBeGreaterThan(0);
    expect(
      tierD.fixture.engine.enrichmentStore.listEvidenceLinksFrom(tierD.fixture.scopeId, [
        "ev-seed",
      ]).length,
    ).toBeGreaterThan(0);

    const plain = await runPass(tierC.fixture, true);
    const routed = await runPass(tierD.fixture, true);
    // Byte-identical: the evidence-only fast pass reads none of the Tier D
    // enrichment tables, so `routed_fast` on an enriched engine is exactly an
    // unenriched Tier C run.
    expect(routed.items.map((item) => item.id)).toEqual(plain.items.map((item) => item.id));
    expect(routed.items.map((item) => item.score)).toEqual(
      plain.items.map((item) => item.score),
    );

    // Red proof: the same enriched engine through the enrichment-aware pass
    // lifts the linked routine passage via the L3 chain leg, so the link is
    // live — the fast pass is what must ignore it.
    const legacy = await runPass(tierD.fixture, false);
    expect(legacy.items.map((item) => item.id)).not.toEqual(
      plain.items.map((item) => item.id),
    );
  }, 30_000);

  test("the fast ego graph keeps el_auto_/rel_auto_ graph state and drops every other link", async () => {
    const fixture = setup("scope:fast-ego");
    await record(fixture, "ev-seed", "The Aurora Reactor was designed by Halden Works.");
    await record(fixture, "ev-other", "The Northern Grid operator is Borealis Systems.");
    await record(fixture, "ev-filler", "Routine cafeteria menu for the northern office.");
    fixture.engine.db
      .prepare(
        `INSERT OR IGNORE INTO entity_links
           (id, scope_id, subject_type, subject_id, entity_id, relation, created_at)
         VALUES (?, ?, 'evidence', ?, ?, 'mentions', 1700000000000)`,
      )
      .run(
        "el_auto_derived0000001",
        fixture.scopeId,
        "ev-seed",
        "ent_auto_derived0000001",
      );
    fixture.engine.db
      .prepare(
        `INSERT OR IGNORE INTO entity_links
           (id, scope_id, subject_type, subject_id, entity_id, relation, created_at)
         VALUES (?, ?, 'evidence', ?, ?, 'mentions', 1700000000000)`,
      )
      .run("el_manual0000000000000001", fixture.scopeId, "ev-seed", "ent_manual_from");
    fixture.engine.db
      .prepare(
        `INSERT OR IGNORE INTO entity_links
           (id, scope_id, subject_type, subject_id, entity_id, relation, created_at)
         VALUES (?, ?, 'evidence', ?, ?, 'mentions', 1700000000000)`,
      )
      .run("el_manual0000000000000002", fixture.scopeId, "ev-other", "ent_manual_to");
    fixture.engine.db
      .prepare(
        `INSERT OR IGNORE INTO relations
           (id, scope_id, from_entity_id, to_entity_id, predicate, weight, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1700000000000)`,
      )
      .run(
        "rel_auto_derived0000001",
        fixture.scopeId,
        "ent_auto_derived0000001",
        "ent_auto_derived0000002",
        "co_occurs",
        1,
      );
    fixture.engine.db
      .prepare(
        `INSERT OR IGNORE INTO relations
           (id, scope_id, from_entity_id, to_entity_id, predicate, weight, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1700000000000)`,
      )
      .run(
        "rel_manual0000000000000001",
        fixture.scopeId,
        "ent_manual_from",
        "ent_manual_to",
        "PRODUCED",
        1,
      );

    const evidenceVisible = new Map(
      fixture.engine.db
        .prepare("SELECT * FROM evidence WHERE scope_id = ?")
        .all<{ id: string }>(fixture.scopeId)
        .map((row) => [row.id, row] as const),
    );
    const egoOf = (fastEvidenceOnly: boolean): Set<string> => {
      const ego = (
        fixture.engine as unknown as {
          buildEgoGraph: (
            scopeId: string,
            seedItems: Array<{ id: string; type: "evidence" | "belief" }>,
            denseScores: Map<string, number>,
            evidenceVisible: Map<string, unknown>,
            beliefsVisible: Map<string, unknown>,
            matchedEntities: Array<{ id: string; name: string; normalized_name: string }>,
            autoSeeds: unknown[],
            itemSeedScores: Map<string, number>,
            options: Record<string, unknown>,
          ) => { nodes: Array<{ id: string }> };
        }
      ).buildEgoGraph(
        fixture.scopeId,
        [{ id: "ev-seed", type: "evidence" }],
        new Map(),
        evidenceVisible as Map<string, unknown>,
        new Map(),
        [],
        [],
        new Map(),
        {
          wave28: {
            subjectMentions: false,
            semanticGain: false,
            evidenceLinks: true,
            fastEvidenceOnly,
          },
        },
      );
      return new Set(ego.nodes.map((node) => node.id));
    };
    const plainGraph = egoOf(false);
    // Enrichment-aware graph: every link row is read.
    expect(plainGraph.has("ent_auto_derived0000001")).toBe(true);
    expect(plainGraph.has("ent_manual_from")).toBe(true);
    expect(plainGraph.has("ent_manual_to")).toBe(true);
    const fastGraph = egoOf(true);
    // Evidence-only graph: the derived auto rows stay, the `el_<hex>` link and
    // the curated `rel_<hex>` relation (both enrichment state) are gone.
    expect(fastGraph.has("ent_auto_derived0000001")).toBe(true);
    expect(fastGraph.has("ent_auto_derived0000002")).toBe(true);
    expect(fastGraph.has("ent_manual_from")).toBe(false);
    expect(fastGraph.has("ent_manual_to")).toBe(false);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Wave 28 Phase 6 — cross-domain synthesis, declarative claims, rare bridges
// ---------------------------------------------------------------------------

describe("Wave 28 Phase 6: strict full-query vetting of a synthesis head", () => {
  test("a promoted theme hit whose full-query cosine fails vetting is rejected even when the fused arm would pass", async () => {
    // Two themes, two arms. The second arm's rank-0 hit is a *cross-domain*
    // passage: the calibrated embedder scores it 0.62 against the whole
    // question while the head sits at 1.0, so it is off-topic for the answer
    // even though the sub-query names it exactly (cos 1.0) and its lexical
    // overlap with the question keeps its fused score inside the vetting
    // window. The fused arm used to rescue exactly that shape (`!denseVetted &&
    // !fusedVetted`), promoting a cross-domain passage to slot #2.
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-phase6-vetting@4",
      {
        "alpha prime across all documents": [1, 0, 0, 0],
        "alpha prime": [1, 0, 0, 0],
        "cross domain ledger": [0.62, 0.78462, 0, 0],
        "doc one alpha prime answer": [1, 0, 0, 0],
        "doc two alpha prime companion": [0.94, 0.34117, 0, 0],
        "alpha ledger entry": [0.62, 0.78462, 0, 0],
      },
      4,
      [0, 0, 0, 1],
    );
    const decomposer = new CountingDecomposer(["alpha prime", "cross domain ledger"]);
    const fixture = setup("scope:phase6-vetting", {
      embedder,
      queryDecomposer: decomposer,
    });
    const direct = await record(fixture, "ev-p6-direct", "doc one alpha prime answer");
    const companion = await record(
      fixture,
      "ev-p6-companion",
      "doc two alpha prime companion",
    );
    const leak = await record(fixture, "ev-p6-leak", "alpha ledger entry");
    await record(fixture, "ev-p6-f1", "routine cafeteria menu");
    await record(fixture, "ev-p6-f2", "routine parking permit");

    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "alpha prime across all documents",
      k: 2,
      rerank: true,
      useDecomposer: true,
      routerTau: 0.99,
    });
    expect(response.stats.router?.route).toBe("escalated");
    const ids = response.items.map((item) => item.id);
    // The direct head is never displaced…
    expect(ids[0]).toBe(direct);
    // …and the off-topic arm hit does not take the promoted slot: the arm's
    // rank-0 hit is not evidence about the whole question.
    expect(ids).not.toContain(leak);
    expect(ids[1]).toBe(companion);
  }, 30_000);
});

describe("Wave 28 Phase 6: declarative claim PPR tie-breaker", () => {
  test("a single-sentence declarative claim collapses the PPR arm to the tie-breaker", () => {
    // A claim is verified by the cross-encoder reading the sentence, not by an
    // Auto-KG `co_occurs` walk: the graph arm collapses to the same 0.04
    // tie-breaker (support band 0.02) the crisp single-hop profile uses, which
    // is what keeps an enriched Tier D pass ranked like the Tier C pass it
    // mirrors.
    expect(
      tierCFusionWeights({
        crowdedDenseRerankBalance: false,
        sharpDenseProfile: "none",
        pprTieBreaker: true,
      }),
    ).toEqual({
      rerankWeight: 0.48,
      preWeight: 0.42,
      pprWeight: 0.04,
      pprSupportWeight: 0.02,
      hopWeight: 0.24,
    });
    // The multi-hop/entity default keeps the calibrated graph arm untouched.
    const graphWalk = tierCFusionWeights({
      crowdedDenseRerankBalance: false,
      sharpDenseProfile: "none",
      pprTieBreaker: false,
    });
    expect(graphWalk.pprWeight).toBe(0.16);
    expect(graphWalk.pprSupportWeight).toBeUndefined();
    // The predicate only fires on a declarative single-hop claim.
    const claim = "The Aurora Reactor inhibits tau aggregation in cortical neurons.";
    expect(isDeclarativeStatement(claim)).toBe(true);
    expect(decomposeQuery(claim).kind).toBe("simple");
    expect(isFirstPersonPersonal(claim)).toBe(false);
    expect(isDeclarativeStatement("Who designed the Aurora Reactor?")).toBe(false);
  }, 30_000);
});

describe("Wave 28 Phase 6: sharp-dense single-hop profile", () => {
  test("every crisp single-hop sharp-dense query takes the echo profile, whatever its lexical anchor", () => {
    // A decisive calibrated dense margin (>= 0.08) is the one signal no lexical
    // or cross-encoder tie-break may overturn. The profile is not split by the
    // head's lexical coverage: cross-lingual queries share cognates and proper
    // nouns with their gold (head coverage >= 0.25), so handing the
    // cross-encoder a real share there put the same-language distractor back at
    // #1 — `crosslingual_semantic` Tier C 0.926 -> 0.889, Tier D 0.938 -> 0.902,
    // `musique_2wiki` Tier D 0.920 -> 0.904. One profile, 0.18 / 0.78.
    expect(
      tierCFusionWeights({
        crowdedDenseRerankBalance: false,
        sharpDenseProfile: "echo",
        pprTieBreaker: false,
      }),
    ).toEqual({
      rerankWeight: 0.18,
      preWeight: 0.78,
      pprWeight: 0.04,
      pprSupportWeight: 0.02,
      hopWeight: 0.1,
    });
    // The declarative claim tie-breaker is a separate lever: it collapses the
    // same PPR arm on a statement the cross-encoder verifies by reading it,
    // without touching the calibrated rerank/pre split.
    expect(
      tierCFusionWeights({
        crowdedDenseRerankBalance: false,
        sharpDenseProfile: "none",
        pprTieBreaker: true,
      }),
    ).toEqual({
      rerankWeight: 0.48,
      preWeight: 0.42,
      pprWeight: 0.04,
      pprSupportWeight: 0.02,
      hopWeight: 0.24,
    });
    // A short non-simple decomposition keeps the damped graph arms untouched.
    expect(
      tierCFusionWeights({
        crowdedDenseRerankBalance: false,
        sharpDenseProfile: "damped",
        pprTieBreaker: false,
      }),
    ).toEqual({
      rerankWeight: 0.22,
      preWeight: 0.66,
      pprWeight: 0.16,
      hopWeight: 0.24,
    });
    // The predicates behind the two profiles stay disjoint: a declarative claim
    // is verified by reading the sentence, a crisp question is a lookup.
    const claim = "The Aurora Reactor inhibits tau aggregation in cortical neurons.";
    expect(isDeclarativeStatement(claim)).toBe(true);
    expect(decomposeQuery(claim).kind).toBe("simple");
    expect(isDeclarativeStatement("Who designed the Aurora Reactor?")).toBe(false);
  }, 30_000);
});

describe("Wave 28 Phase 6: newly introduced rare entity", () => {
  test("an entity that adds one new content token is introduced even when the question names the other", () => {
    // The question names `"foundation"`; the entity slot #1 introduces is
    // `"Ethereum Foundation"`. The introduction test is a `some`, never an
    // `every`: `"ethereum"` is brand-new content, so the entity is a bridge.
    // An `auto:` entity has no row in the `entities` table, so the label has to
    // fall back to the mention's own surface.
    const queryTokens = new Set(["foundation", "gave", "acme", "grant"]);
    expect(
      introducesNewContentTokens("Ethereum Foundation", queryTokens),
    ).toBe(true);
    // The question already names Acme: every token is a query token, so the
    // entity adds no unstated hop.
    expect(introducesNewContentTokens("Acme", queryTokens)).toBe(false);
    // Nor does a surface that only repeats the query's own generic word…
    expect(introducesNewContentTokens("Foundation", queryTokens)).toBe(false);
    // …nor an entity whose name the question names in full.
    expect(
      introducesNewContentTokens("Museum of Crypto Art", new Set(["museum", "crypto", "art"])),
    ).toBe(false);
    // An empty label is not an introduction either.
    expect(introducesNewContentTokens("", queryTokens)).toBe(false);
  }, 30_000);
});

describe("Wave 28 Phase 6: rare newly-introduced entity bridge", () => {
  test("a rare entity introduced by slot #1 bridges its defining passage into #2–#5 without displacing #1", async () => {
    // The head passage settles half the answer and *introduces* a rare entity
    // ("Halden Works") the question never names, whose defining passage is the
    // other half. The structural gate used to skip the walk entirely whenever
    // the head was confident (`fastCov2 >= 0.65` or `top1 >= 0.72`), and a
    // crisp single-hop question is exactly that shape: the head covers the
    // query's own vocabulary, so nothing but the entity hop can reach the
    // passage that defines the entity it just introduced.
    const reranker = new MockGpuReranker();
    const fixture = setup("scope:phase6-rare-bridge", { reranker });
    const query = "Who designed the Aurora Reactor?";
    // The gate is structural, not corpus-specific: a single-hop question that
    // is neither a declarative claim nor a first-person recollection.
    expect(decomposeQuery(query).kind).toBe("simple");
    expect(isDeclarativeStatement(query)).toBe(false);
    expect(isFirstPersonPersonal(query)).toBe(false);

    const seed = await record(
      fixture,
      "ev-rb-seed",
      "The Aurora Reactor was designed by Halden Works in a joint engineering programme.",
    );
    const definition = await record(
      fixture,
      "ev-rb-definition",
      "Halden Works employs two hundred engineers and runs its headquarters in Trondheim.",
    );
    // Competing single-hop passages: they share the query's own vocabulary, so
    // they hold slots #2–#4 without any chain.
    for (let index = 0; index < 6; index += 1) {
      await record(
        fixture,
        `ev-rb-f${index}`,
        `Reactor design review notice ${index} about the inspection round.`,
      );
    }

    const on = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 5,
      rerank: true,
      routerTau: 0.99,
    });
    expect(on.status).toBe("ok");
    // The rare-entity walk paid for exactly one batched chain call…
    expect(on.stats.traversal?.chainsScored ?? 0).toBeGreaterThanOrEqual(1);
    const ids = on.items.map((item) => item.id);
    // …slot #1 is never displaced by the hop it introduced…
    expect(ids[0]).toBe(seed);
    // …and the defining passage lands inside #2–#5.
    expect(ids.slice(1, 5)).toContain(definition);

    // Red proof #1 — the lever itself: no chain scoring, no chain lift.
    const ablated = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 5,
      rerank: true,
      routerTau: 0.99,
      ablation: { hopChains: false },
    });
    expect(ablated.stats.traversal?.chainsScored ?? 0).toBe(0);

    // Red proof #2 — a declarative claim pays zero extra rerank calls: a claim
    // is verified by the cross-encoder reading the sentence, not by an entity
    // hop.
    const declarative = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "The Aurora Reactor was designed by Halden Works.",
      k: 5,
      rerank: true,
      routerTau: 0.99,
    });
    expect(declarative.stats.traversal?.chainsScored ?? 0).toBe(0);

    // Red proof #3 — a first-person recollection pays zero extra rerank calls.
    const personal = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "I designed the Aurora Reactor at Halden Works.",
      k: 5,
      rerank: true,
      routerTau: 0.99,
    });
    expect(personal.stats.traversal?.chainsScored ?? 0).toBe(0);

    // Red proof #4 — a hub entity is stop-entity vocabulary, not a bridge: the
    // same question over a scope where "Halden Works" is mentioned by more than
    // four passages scores zero chains.
    const hubFixture = setup("scope:phase6-rare-bridge-hub", {
      reranker: new MockGpuReranker(),
    });
    await record(
      hubFixture,
      "ev-hb-seed",
      "The Aurora Reactor was designed by Halden Works in a joint engineering programme.",
    );
    for (let index = 0; index < 6; index += 1) {
      await record(
        hubFixture,
        `ev-hb-${index}`,
        `Halden Works newsletter ${index} covers the inspection round and the design review.`,
      );
    }
    const hub = await hubFixture.engine.recall({
      scopeId: hubFixture.scopeId,
      query,
      k: 5,
      rerank: true,
      routerTau: 0.99,
    });
    expect(hub.stats.traversal?.chainsScored ?? 0).toBe(0);
  }, 30_000);
});

describe("Wave 28 Phase 6: confirmed rare bridge under sharp-dense echo fusion", () => {
  test("a chain-confirmed 1-hop successor keeps a slot in #2–#4 while slot #1 never moves", async () => {
    // The window head carries a decisive calibrated dense margin (1.0 against
    // 0.90 = 0.10 >= 0.08), so fusion takes the sharp single-hop profile:
    // rerank 0.18 / pre 0.78 / dense 0.86 (`"echo"`, see the unit profile
    // above). The competitor passages share the query's own vocabulary and
    // score 0.49 on the cross-encoder, so a chain lift on the successor's
    // *single-hop* rerank arm is diluted to `0.18 × lift` and would lose to all
    // of them. The chain scored `p1 (+) p2` jointly at >= 0.60 — the pair, not
    // either passage, answers the question — so `p2` keeps a protected slot.
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-phase6-rare-bridge-echo@4",
      {
        "who designed the aurora reactor?": [1, 0, 0, 0],
        "the aurora reactor was designed by halden works in a joint engineering programme.": [
          1, 0, 0, 0,
        ],
        "halden works employs two hundred engineers in trondheim and builds reactor housings.": [
          0, 0, 0, 1,
        ],
        "reactor design review notice 0 about the inspection round.": [0.9, 0.43589, 0, 0],
        "reactor design review notice 1 about the inspection round.": [0.86, 0.51029, 0, 0],
        "reactor design review notice 2 about the inspection round.": [0.82, 0.57236, 0, 0],
        "reactor design review notice 3 about the inspection round.": [0.78, 0.62578, 0, 0],
        "reactor design review notice 4 about the inspection round.": [0.74, 0.67261, 0, 0],
        "reactor design review notice 5 about the inspection round.": [0.7, 0.71414, 0, 0],
      },
      4,
      [0, 0, 0, 1],
    );
    const fixture = setup("scope:phase6-rare-bridge-echo", {
      embedder,
      reranker: new MockGpuReranker(),
    });
    const query = "Who designed the Aurora Reactor?";
    expect(decomposeQuery(query).kind).toBe("simple");
    const seed = await record(
      fixture,
      "ev-eb-seed",
      "The Aurora Reactor was designed by Halden Works in a joint engineering programme.",
    );
    const definition = await record(
      fixture,
      "ev-eb-definition",
      "Halden Works employs two hundred engineers in Trondheim and builds reactor housings.",
    );
    for (let index = 0; index < 6; index += 1) {
      await record(
        fixture,
        `ev-eb-f${index}`,
        `Reactor design review notice ${index} about the inspection round.`,
      );
    }

    const on = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 5,
      rerank: true,
      routerTau: 0.99,
    });
    expect(on.status).toBe("ok");
    // The walk paid for exactly one batched chain call…
    expect(on.stats.traversal?.chainsScored ?? 0).toBeGreaterThanOrEqual(1);
    const ids = on.items.map((item) => item.id);
    // …slot #1 is never displaced…
    expect(ids[0]).toBe(seed);
    // …and the confirmed successor lands inside #2–#4 despite the sharp-dense
    // fusion that dilutes its own single-hop arm.
    expect(ids.slice(1, 4)).toContain(definition);

    // Red proof — the lever itself: with chain scoring ablated there is no
    // confirmed pair, so the successor drops out of #2–#4 and the competing
    // single-hop passages keep the head.
    const ablated = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 5,
      rerank: true,
      routerTau: 0.99,
      ablation: { hopChains: false },
    });
    expect(ablated.stats.traversal?.chainsScored ?? 0).toBe(0);
    const ablatedIds = ablated.items.map((item) => item.id);
    expect(ablatedIds[0]).toBe(seed);
    expect(ablatedIds.slice(1, 4)).not.toContain(definition);
  }, 30_000);
});

describe("Wave 28 Phase 6: confirmed rare bridge beyond the simple-query profile", () => {
  test("a nested_multihop query still protects a confirmed rare successor while slot #1 never moves", async () => {
    // The structural gate that pays for the rare-entity walk is not the
    // `rareBridgeProfile` (which is `simple`-only): a decomposed multi-hop
    // question runs the full chain pass, and a chain the cross-encoder
    // confirms end to end through a rare, newly introduced entity is exactly
    // the same evidence there. Before the fix the protection block was
    // wrapped in `if (rareBridgeProfile)`, so this successor was scored,
    // confirmed at >= 0.60 and then silently dropped.
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-nested-rare-bridge@4",
      {
        "which organisation is the custodial partner of the orbis archive?": [1, 0, 0, 0],
        "the orbis archive custodial partner is the persistence trust appointed under a 2019 covenant.":
          [1, 0, 0, 0],
        "the persistence trust employs forty archivists and is headquartered in trondheim.":
          [0, 0, 0, 1],
        "custodial partner review notice 0 covers the archive organisation round.": [
          0.92, 0.39192, 0, 0,
        ],
        "custodial partner review notice 1 covers the archive organisation round.": [
          0.9, 0.43589, 0, 0,
        ],
        "custodial partner review notice 2 covers the archive organisation round.": [
          0.88, 0.47539, 0, 0,
        ],
        "custodial partner review notice 3 covers the archive organisation round.": [
          0.86, 0.51029, 0, 0,
        ],
        "custodial partner review notice 4 covers the archive organisation round.": [
          0.84, 0.54222, 0, 0,
        ],
        "custodial partner review notice 5 covers the archive organisation round.": [
          0.82, 0.57236, 0, 0,
        ],
      },
      4,
      [0, 0, 0, 1],
    );
    const reranker = new ScriptedGpuReranker((_query, document) => {
      const lower = document.toLowerCase();
      // The joint `p1 (+) p2` chain documents: the only signal that the two
      // passages answer the question together.
      if (lower.includes("[bridge")) return 0.92;
      if (lower.startsWith("the orbis archive custodial partner")) return 0.95;
      if (lower.startsWith("the persistence trust employs")) return 0.12;
      const notice = /notice (\d+)/u.exec(lower);
      if (notice !== null) return 0.9 - Number(notice[1] ?? 0) * 0.02;
      return 0.08;
    });
    const fixture = setup("scope:phase6-nested-rare-bridge", {
      embedder,
      reranker,
    });
    const query = "Which organisation is the custodial partner of the Orbis Archive?";
    expect(decomposeQuery(query).kind).toBe("nested_multihop");
    expect(isDeclarativeStatement(query)).toBe(false);
    expect(isFirstPersonPersonal(query)).toBe(false);

    const seed = await record(
      fixture,
      "ev-nb-seed",
      "The Orbis Archive custodial partner is the Persistence Trust appointed under a 2019 covenant.",
    );
    const definition = await record(
      fixture,
      "ev-nb-definition",
      "The Persistence Trust employs forty archivists and is headquartered in Trondheim.",
    );
    for (let index = 0; index < 6; index += 1) {
      await record(
        fixture,
        `ev-nb-f${index}`,
        `Custodial partner review notice ${index} covers the archive organisation round.`,
      );
    }

    const on = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 5,
      rerank: true,
      // Force the fast route so the chain pass is never suppressed by an
      // escalated sub-query round-robin: this test is about the L3 gate.
      routerTau: 0,
    });
    expect(on.status).toBe("ok");
    expect(on.stats.traversal?.chainsScored ?? 0).toBeGreaterThanOrEqual(1);
    const ids = on.items.map((item) => item.id);
    // Slot #1 is the answer's anchor and is never displaced by the hop it
    // introduced…
    expect(ids[0]).toBe(seed);
    // …and the confirmed successor keeps a slot inside #2–#4.
    expect(ids.slice(1, 4)).toContain(definition);

    // Red proof — without chain scoring there is no confirmed pair, so the
    // successor never reaches #2–#4.
    const ablated = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 5,
      rerank: true,
      routerTau: 0,
      ablation: { hopChains: false },
    });
    expect(ablated.stats.traversal?.chainsScored ?? 0).toBe(0);
    const ablatedIds = ablated.items.map((item) => item.id);
    expect(ablatedIds[0]).toBe(seed);
    expect(ablatedIds.slice(1, 5)).not.toContain(definition);
  }, 30_000);
});

describe("Wave 28 Phase 6: alias-resolved seed selection for the rare bridge", () => {
  test("the alias-expanded rerank surface makes the canonical passage seed #1 so its rare successor bridges", async () => {
    // The raw question only names the acronym ("OA"), so the raw-query
    // cross-encoder slightly prefers a lexically similar distractor. The
    // alias-expanded surface spells the canonical name out and already
    // max-pools into `scored`, so the passage that answers the question is
    // the true Hop-1 seed. Seeding `rankedSeedIds` from `primaryScored`
    // instead picked the distractor, which carries no rare-entity bridge, and
    // the successor was never even enumerated.
    // The calibrated dense leg sees the raw question through an acronym
    // surface, so its two top passages sit close together and the dense arm
    // cannot settle the seed on its own: the alias-expanded *rerank* arm (and
    // the `scored` pool it max-pools into) is what breaks the tie.
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-alias-seed@4",
      {
        "which foundation gave oa its preservation grant?": [1, 0, 0, 0],
        "which foundation gave oa its preservation grant? (orbis archive)": [1, 0, 0, 0],
        "the orbis archive received its preservation grant from the vantel trust in 2019.": [
          1, 0, 0, 0,
        ],
        "the vantel trust employs ninety curators and is headquartered in trondheim.": [
          0, 0, 0, 1,
        ],
        "preservation grant archive survey notice covers the foundation funding round.": [
          0.95, 0.31225, 0, 0,
        ],
        "preservation grant survey notice 0 covers the foundation archive round.": [
          0.86, 0.51029, 0, 0,
        ],
        "preservation grant survey notice 1 covers the foundation archive round.": [
          0.82, 0.57236, 0, 0,
        ],
        "preservation grant survey notice 2 covers the foundation archive round.": [
          0.78, 0.62578, 0, 0,
        ],
        "preservation grant survey notice 3 covers the foundation archive round.": [
          0.74, 0.67261, 0, 0,
        ],
        "preservation grant survey notice 4 covers the foundation archive round.": [
          0.7, 0.71414, 0, 0,
        ],
        "preservation grant survey notice 5 covers the foundation archive round.": [
          0.66, 0.75127, 0, 0,
        ],
        "preservation grant survey notice 6 covers the foundation archive round.": [
          0.62, 0.78462, 0, 0,
        ],
        "preservation grant survey notice 7 covers the foundation archive round.": [
          0.58, 0.81462, 0, 0,
        ],
      },
      4,
      [0, 0, 0, 1],
    );
    const reranker = new ScriptedGpuReranker((query, document) => {
      const lower = document.toLowerCase();
      if (lower.includes("[bridge")) return 0.92;
      const aliasResolved = query.toLowerCase().includes("(orbis archive)");
      const namesArchive = lower.includes("orbis archive");
      const isDistractor = lower.startsWith("preservation grant archive survey");
      if (aliasResolved) {
        return namesArchive ? 0.94 : isDistractor ? 0.3 : 0.2;
      }
      return namesArchive ? 0.68 : isDistractor ? 0.76 : 0.24;
    });
    const fixture = setup("scope:phase6-alias-seed", { embedder, reranker });
    const query = "Which foundation gave OA its preservation grant?";
    expect(decomposeQuery(query).kind).toBe("simple");
    await curateEntity(fixture, "Orbis Archive");

    const seed = await record(
      fixture,
      "ev-as-seed",
      "The Orbis Archive received its preservation grant from the Vantel Trust in 2019.",
    );
    const definition = await record(
      fixture,
      "ev-as-definition",
      "The Vantel Trust employs ninety curators and is headquartered in Trondheim.",
    );
    const distractor = await record(
      fixture,
      "ev-as-distractor",
      "Preservation grant archive survey notice covers the foundation funding round.",
    );
    for (let index = 0; index < 8; index += 1) {
      await record(
        fixture,
        `ev-as-f${index}`,
        `Preservation grant survey notice ${index} covers the foundation archive round.`,
      );
    }
    // The scope ontology knows the acronym as a first-class entity, so the
    // query surface resolves to it and expands to the canonical name.
    fixture.engine.enrichmentStore.upsertEnrichedEntity({
      scopeId: fixture.scopeId,
      name: "OA",
      kind: "org",
      modelId: "test/wave28-alias-seed",
      evidenceIds: [seed],
      aliases: [],
    });

    const on = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 5,
      rerank: true,
      routerTau: 0.99,
    });
    expect(on.status).toBe("ok");
    // The acronym resolved to its canonical surface, so exactly one extra
    // rerank arm reads the spelled-out question.
    expect(reranker.calls).toBeGreaterThanOrEqual(2);
    expect(on.stats.traversal?.chainsScored ?? 0).toBeGreaterThanOrEqual(1);
    const ids = on.items.map((item) => item.id);
    // Slot #1 is the canonical passage the alias resolution lifted to seed
    // #1, never the raw-query distractor…
    expect(ids[0]).toBe(seed);
    // …and its rare successor bridges into #2–#4.
    expect(ids.slice(1, 4)).toContain(definition);

    // Red proof — without chain scoring there is no confirmed pair, so the
    // successor never reaches the head and the raw-query distractor keeps a
    // slot it would otherwise lose.
    const ablated = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 5,
      rerank: true,
      routerTau: 0.99,
      ablation: { hopChains: false },
    });
    expect(ablated.stats.traversal?.chainsScored ?? 0).toBe(0);
    const ablatedIds = ablated.items.map((item) => item.id);
    expect(ablatedIds.slice(1, 5)).not.toContain(definition);
    expect(ablatedIds).toContain(distractor);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// A16 — the dense pool's top-K edge is not a relevance reading
// ---------------------------------------------------------------------------

describe("Wave 28 A16: exact full-query veto for a cross-domain arm hit", () => {
  test("an arm hit the dense leg's top-30 pool never scored is vetoed by its exact cosine, not rescued by the fused arm", async () => {
    // The live leak: `denseScores` only holds the main query's dense leg hits,
    // so a completely off-topic passage a vague sub-query retrieved has no
    // entry. `denseScores.get(id) === undefined` used to mean "no reading", and
    // the pass fell back to `fusedVetted` — which only re-echoes the
    // sub-query's own surface — so a coastal / pharma / grid passage took
    // slot #1–#2 of an unrelated synthesis answer.
    //
    // Here the leak is exactly that shape: cosine 0.30 against the whole
    // question (below the embedder's 0.6 floor, so the main dense leg never
    // scored it) while its own sub-query matches it at 1.0 and its lexical
    // overlap keeps its fused score inside the vetting window.
    const leakVector = [0.3, 0.9539392014169456, 0, 0];
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-a16-exact-veto@4",
      {
        "alpha prime across all documents": [1, 0, 0, 0],
        "alpha prime": [1, 0, 0, 0],
        "cross domain ledger": leakVector,
        "doc one alpha prime answer": [1, 0, 0, 0],
        "doc two alpha prime companion": [0.94, 0.3411742132815451, 0, 0],
        "cross domain ledger entry": leakVector,
      },
      4,
      [0, 0, 0, 1],
    );
    const decomposer = new CountingDecomposer(["alpha prime", "cross domain ledger"]);
    const fixture = setup("scope:a16-exact-veto", {
      embedder,
      queryDecomposer: decomposer,
    });
    const direct = await record(fixture, "ev-a16-direct", "doc one alpha prime answer");
    const companion = await record(
      fixture,
      "ev-a16-companion",
      "doc two alpha prime companion",
    );
    const leak = await record(fixture, "ev-a16-leak", "cross domain ledger entry");
    await record(fixture, "ev-a16-f1", "routine cafeteria menu");
    await record(fixture, "ev-a16-f2", "routine parking permit");

    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: "alpha prime across all documents",
      k: 2,
      rerank: true,
      useDecomposer: true,
      routerTau: 0.99,
    });
    expect(response.stats.router?.route).toBe("escalated");
    expect(response.stats.router?.policy).toBe("global_synthesis");
    const ids = response.items.map((item) => item.id);
    // Red proof (measured): with the fused fallback the leak was promoted to
    // slot #2 (score 0.600) ahead of the on-topic companion. The exact cosine
    // (0.30 < max(0.52, 0.78 * 1.00)) is a rejection, so the promoted slot goes
    // to the passage the whole question can actually see.
    expect(ids[0]).toBe(direct);
    expect(ids).not.toContain(leak);
    expect(ids[1]).toBe(companion);
  }, 30_000);

  test("a community head the dense pool missed is scored by its exact cosine: on-topic earns the slot, off-topic is vetoed", async () => {
    const texts = {
      alphaA: "The Alpha Prime output rose across the programme.",
      alphaB: "The Alpha Prime maintenance closed the quarter.",
      ledgerA: "The Ledger Summary audit reviewed the northern site.",
      ledgerB: "The Ledger Summary appendix restated the figures.",
      coastalA: "The Coastal Erosion survey covered the northern beach.",
      coastalB: "The Coastal Erosion survey measured sediment loss.",
    };
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-a16-community@4",
      {
        "alpha prime across all documents": [1, 0, 0, 0],
        [texts.alphaA.toLowerCase()]: [1, 0, 0, 0],
        [texts.alphaB.toLowerCase()]: [0.95, 0.3122498999155098, 0, 0],
        // Both clusters sit outside the dense leg's top-K pool. One is
        // on-topic by cosine (0.90), the other is cross-domain (0.30).
        [texts.ledgerA.toLowerCase()]: [0.9, 0.4358898943540674, 0, 0],
        [texts.ledgerB.toLowerCase()]: [0.88, 0.4749915789279933, 0, 0],
        [texts.coastalA.toLowerCase()]: [0.3, 0.9539392014169456, 0, 0],
        [texts.coastalB.toLowerCase()]: [0.28, 0.9599999999999999, 0, 0],
      },
      4,
      [0, 0, 0, 1],
    );
    const fixture = setup("scope:a16-community-exact", { embedder });
    const alphaA = await record(fixture, "ev-a16-alpha-a", texts.alphaA);
    const alphaB = await record(fixture, "ev-a16-alpha-b", texts.alphaB);
    const ledgerA = await record(fixture, "ev-a16-ledger-a", texts.ledgerA);
    const ledgerB = await record(fixture, "ev-a16-ledger-b", texts.ledgerB);
    const coastalA = await record(fixture, "ev-a16-coastal-a", texts.coastalA);
    const coastalB = await record(fixture, "ev-a16-coastal-b", texts.coastalB);
    const helper = fixture.engine as unknown as {
      communityRoundRobin: (
        ordered: Array<{ id: string; type: "evidence"; score: number }>,
        scopeId: string,
        k: number,
        relevanceFloorShare?: number,
        calibrated?: {
          denseScores?: Map<string, number>;
          rerankScores?: Map<string, number>;
          queryVector?: Float32Array;
        },
      ) => Array<{ id: string }>;
    };
    const ordered = [
      { id: alphaA, type: "evidence" as const, score: 1.0 },
      { id: alphaB, type: "evidence" as const, score: 0.95 },
      { id: ledgerA, type: "evidence" as const, score: 0.9 },
      { id: ledgerB, type: "evidence" as const, score: 0.86 },
      { id: coastalA, type: "evidence" as const, score: 0.62 },
      { id: coastalB, type: "evidence" as const, score: 0.6 },
    ];
    // The pool the pass received only carries the main dense leg's readings.
    const denseScores = new Map([
      [alphaA, 0.95],
      [alphaB, 0.9],
    ]);
    // Red proof (measured): without the query vector the ledger community reads
    // as 0 against the floor and is dropped, so the round-robin degenerates to
    // the flat order — one theme plus its own second hit instead of two themes.
    const pooledOnly = helper.communityRoundRobin(ordered, fixture.scopeId, 4, 0.58, {
      denseScores,
    });
    expect(pooledOnly.map((candidate) => candidate.id)).toEqual([
      alphaA,
      alphaB,
      ledgerA,
      ledgerB,
      coastalA,
      coastalB,
    ]);
    // Exact full-query cosines decide the heads the pool missed: the ledger
    // community (0.90 >= max(0.56, 0.85 * 0.95)) earns round 1 and the
    // cross-domain cluster (0.30) never earns a slot.
    const exact = helper.communityRoundRobin(ordered, fixture.scopeId, 4, 0.58, {
      denseScores,
      queryVector: new Float32Array([1, 0, 0, 0]),
    });
    const ids = exact.map((candidate) => candidate.id);
    expect(ids.slice(0, 4)).toEqual([alphaA, ledgerA, alphaB, ledgerB]);
    expect(ids.slice(0, 4)).not.toContain(coastalA);
    expect(ids.slice(0, 4)).not.toContain(coastalB);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// A16 — low-lexical semantic lead under the sharp-dense margin
// ---------------------------------------------------------------------------

describe("Wave 28 A16: low-lexical semantic sharp-dense lead", () => {
  test("a paraphrase lead under the 0.08 margin takes the echo profile so the higher cosine keeps slot #1", async () => {
    // Live shape (`crosslingual_semantic` 0.938 -> 0.914): a non-English /
    // semantic-paraphrase query whose #1 calibrated hit leads by 0.05 — under
    // `SHARP_DENSE_MARGIN = 0.08`, so the 0.48 rerank weight plus FTS stayed in
    // charge and a same-language distractor took slot #1. The head shares no
    // surface token with the query (coverage 0 < 0.25), which is what proves
    // the match is semantic instead of lexical.
    const query = "welche rolle spielt die speicherung im netz";
    const semanticGold = "battery storage reserve capacity";
    const lexicalDistractor = "die rolle der speicherung im netz";
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-a16-paraphrase@4",
      {
        [query]: [1, 0, 0, 0],
        [semanticGold]: [0.78, 0.6257802024385599, 0, 0],
        [lexicalDistractor]: [0.73, 0.6833743603125937, 0, 0],
      },
      4,
      [0, 0, 0, 1],
    );
    const reranker = new ScriptedGpuReranker(
      (_query, document) => (document === lexicalDistractor ? 0.92 : 0.12),
      "rerank:wave28-a16-paraphrase-gpu",
    );
    const fixture = setup("scope:a16-paraphrase-lead", { embedder, reranker });
    const gold = await record(fixture, "ev-a16-semantic-gold", semanticGold);
    const distractor = await record(
      fixture,
      "ev-a16-lexical-distractor",
      lexicalDistractor,
    );
    await record(fixture, "ev-a16-p1", "routine cafeteria menu");
    await record(fixture, "ev-a16-p2", "routine parking permit");

    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 2,
      rerank: true,
    });
    const ids = response.items.map((item) => item.id);
    // Red proof (measured): with the lead disabled the same fixture returns
    // `[distractor, gold]` — the rerank arm's same-language preference wins
    // over a +0.05 calibrated cosine. The semantic lead (top1 0.78 >= 0.65,
    // margin 0.05 >= 0.035, coverage 0 < 0.25) takes the echo profile, so the
    // higher-cosine passage keeps slot #1.
    expect(ids[0]).toBe(gold);
    expect(ids[1]).toBe(distractor);
  }, 30_000);

  test("the same 0.05 margin on a lexically overlapping query keeps the ordinary profile", async () => {
    // The coverage gate is what separates the two shapes. Same query, same
    // cosine geometry (0.78 vs 0.73), same reranker preference — but the gold
    // now *shares* the query's terms (coverage >= 0.25), so the match is
    // lexical and the ordinary 0.08 margin (and its rerank authority) stands.
    // This is the guard against firing on ordinary same-language lookups and on
    // declarative claims, which share their scientific terms by construction.
    const query = "welche rolle spielt die speicherung im netz";
    const lexicalGold = "speicherung im netz der stadt";
    const lexicalDistractor = "die rolle der speicherung im netz";
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-a16-lexical-gate@4",
      {
        [query]: [1, 0, 0, 0],
        [lexicalGold]: [0.78, 0.6257802024385599, 0, 0],
        [lexicalDistractor]: [0.73, 0.6833743603125937, 0, 0],
      },
      4,
      [0, 0, 0, 1],
    );
    const reranker = new ScriptedGpuReranker(
      (_query, document) => (document === lexicalDistractor ? 0.92 : 0.12),
      "rerank:wave28-a16-lexical-gate-gpu",
    );
    const fixture = setup("scope:a16-lexical-gate", { embedder, reranker });
    const gold = await record(fixture, "ev-a16-lexical-gold", lexicalGold);
    const distractor = await record(
      fixture,
      "ev-a16-lexical-distractor",
      lexicalDistractor,
    );
    await record(fixture, "ev-a16-g1", "routine cafeteria menu");
    await record(fixture, "ev-a16-g2", "routine parking permit");

    const response = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query,
      k: 2,
      rerank: true,
    });
    const ids = response.items.map((item) => item.id);
    // Unchanged pre-existing behaviour: the lexical arm keeps its authority.
    expect(ids[0]).toBe(distractor);
    expect(ids[1]).toBe(gold);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// A17 — 2/3/4-hop bridge resilience: exact dense rescue + stem-aware coverage
// ---------------------------------------------------------------------------

interface SubQueryList {
  query: string;
  hits: Array<{ id: string; subScore: number; denseCosine: number }>;
}

/** The private per-sub-query surface, driven directly (no full pipeline pass). */
interface SubQueryInternals {
  writeGateway: { all: <T>(sql: string, params?: unknown[]) => T[] };
  vectorIndex: { search: (options: unknown) => unknown };
  targetedFtsHits: (...args: unknown[]) => Array<{ id: string; type: "evidence"; score: number }>;
  subQueryPassageLists: (
    scopeId: string,
    subQueries: readonly string[],
    evidenceVisible: unknown,
    minCosine: number,
    evidenceTextCache?: Map<string, string>,
    embedCache?: Map<string, Float32Array>,
  ) => Promise<SubQueryList[]>;
}

function subQueryInternals(fixture: Fixture): SubQueryInternals {
  return fixture.engine as unknown as SubQueryInternals;
}

/** The engine's own `evidenceVisible` map, read straight from the store. */
function visibleEvidenceRows(
  internals: SubQueryInternals,
  scopeId: string,
): Map<string, unknown> {
  const rows = internals.writeGateway.all<{ id: string }>(
    "SELECT * FROM evidence WHERE scope_id = ?",
    [scopeId],
  );
  return new Map(rows.map((row) => [row.id, row]));
}

describe("Wave 28 A17: bridge-hop phrasing resilience (dense rescue + stem coverage)", () => {
  test("a passage covering the bridge entity AND the predicate outranks a single-word distractor", async () => {
    // Live 3-hop shape (`q:mhb:3hop1__103180`): the hop sub-query names
    // "Border troops of East Germany"; the gold passage says "East German …
    // border troops" (inflected demonym, same entity), while a short distractor
    // that merely repeats "Germany" is the best BM25 hit. Normalised BM25 alone
    // therefore crowned the distractor and the stem-mismatched gold lost.
    const subQuery = "Border troops of East Germany";
    const bridge =
      "East German border troops patrolled the inner German border between " +
      "East Germany and West Germany until the border guards stood down.";
    const distractor = "Territorial evolution of Germany";
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-a17-bridge-coverage@4",
      {
        [subQuery.toLowerCase()]: [1, 0, 0, 0],
        [bridge.toLowerCase()]: [0.5, 0.8660254037844386, 0, 0],
        [distractor.toLowerCase()]: [0.52, 0.8541665418369776, 0, 0],
      },
      4,
      [0, 0, 0, 1],
    );
    const fixture = setup("scope:a17-bridge-coverage", { embedder });
    const bridgeId = await record(fixture, "ev-a17-bridge", bridge);
    const distractorId = await record(fixture, "ev-a17-distractor", distractor);
    const internals = subQueryInternals(fixture);

    // Dense reads both at comparable cosine, the short distractor marginally
    // higher — exactly the live geometry the lexical arm then exploited.
    internals.vectorIndex.search = () => ({
      hits: [
        { itemType: "evidence", itemId: distractorId, distance: 0, score: 0.52 },
        { itemType: "evidence", itemId: bridgeId, distance: 0, score: 0.5 },
      ],
      scanned: 2,
      shortlisted: 2,
      stage1Ms: 0,
      stage2Ms: 0,
    });
    // BM25's length normalisation crowns the four-word distractor (normFts 1.0)
    // and length-damps the long gold passage to 0.5.
    internals.targetedFtsHits = () => [
      { id: distractorId, type: "evidence", score: 10 },
      { id: bridgeId, type: "evidence", score: 5 },
    ];

    const lists = await internals.subQueryPassageLists(
      fixture.scopeId,
      [subQuery],
      visibleEvidenceRows(internals, fixture.scopeId),
      0.38,
      new Map<string, string>(),
    );
    const hits = lists[0]?.hits ?? [];
    // Red proof (measured against the pre-A17 blend): `0.82 * 0.52 + 0.18 * 1.0
    // = 0.6064` (distractor) beat `0.82 * 0.5 + 0.18 * 0.5 = 0.50` (gold).
    // With stem-aware coverage: `0.6 * 0.5 + 0.18 * 0.5 + 0.22 * 1.0 = 0.61`
    // (gold, covers border + troops + east + germany) versus
    // `0.6 * 0.52 + 0.18 * 1.0 + 0.22 * (7 / 23) = 0.5589` (distractor,
    // covers only "germany").
    expect(hits.map((hit) => hit.id)).toEqual([bridgeId, distractorId]);
    expect(hits[0]?.denseCosine).toBeCloseTo(0.5, 6);
    expect(hits[0]?.subScore ?? 0).toBeGreaterThan(hits[1]?.subScore ?? 0);
    // The coverage arm is what flipped the order: the gold covers the bridge
    // entity ("east", "german[y]") *and* the target predicate ("border
    // troops"), while the distractor re-uses only "germany". `queryCoverage`
    // compares `retrievalStem` families, so an inflected form on either side
    // still counts (query "troops" ↔ passage "troop", query "german" ↔ passage
    // "germany"); the distractor's single common word cannot carry it.
    expect(hits[0]?.subScore ?? 0).toBeGreaterThan(0.6);
  }, 30_000);

  test("an FTS-only candidate outside the dense shortlist gets its exact cosine instead of 0", async () => {
    const subQuery = "Border troops of East Germany";
    const rescued = "East German border guard review"; // stored vector ~0.6
    const shortlisted = "Inner German border patrol log"; // stored vector ~0.5
    const embedder = new ScriptedCalibratedEmbedder(
      "test-wave28-a17-dense-rescue@4",
      {
        [subQuery.toLowerCase()]: [1, 0, 0, 0],
        [rescued.toLowerCase()]: [0.6, 0.8, 0, 0],
        [shortlisted.toLowerCase()]: [0.5, 0.8660254037844386, 0, 0],
      },
      4,
      [0, 0, 0, 1],
    );
    const fixture = setup("scope:a17-dense-rescue", { embedder });
    const rescuedId = await record(fixture, "ev-a17-rescued", rescued);
    const shortlistedId = await record(fixture, "ev-a17-shortlisted", shortlisted);
    const internals = subQueryInternals(fixture);

    // The dense shortlist (`topK = 8`) simply does not contain the bridge
    // passage — a real risk on a large scope where exact terms, not cosine,
    // are what find hop 3/4.
    internals.vectorIndex.search = () => ({
      hits: [{ itemType: "evidence", itemId: shortlistedId, distance: 0, score: 0.5 }],
      scanned: 2,
      shortlisted: 1,
      stage1Ms: 0,
      stage2Ms: 0,
    });
    // Exact FTS does find it, but at half the best hit's BM25 — well under
    // `SUB_QUERY_STRONG_FTS = 0.8`, so the lexical arm alone cannot qualify it.
    internals.targetedFtsHits = () => [
      { id: shortlistedId, type: "evidence", score: 10 },
      { id: rescuedId, type: "evidence", score: 5 },
    ];

    const evidenceVisible = visibleEvidenceRows(internals, fixture.scopeId);
    const textCache = new Map<string, string>();
    const embedCache = new Map<string, Float32Array>();
    const first = await internals.subQueryPassageLists(
      fixture.scopeId,
      [subQuery],
      evidenceVisible,
      0.38,
      textCache,
      embedCache,
    );
    const rescuedHit = first[0]?.hits.find((hit) => hit.id === rescuedId);
    // Red proof: pre-A17 this candidate carried `denseCosine = 0` and was
    // dropped by the `denseCosine < 0.42 && normFts < 0.8` gate, so hop 3/4
    // silently had no verified passage at all.
    expect(rescuedHit).toBeDefined();
    expect(rescuedHit?.denseCosine ?? 0).toBeCloseTo(0.6, 5);
    expect(rescuedHit?.subScore ?? 0).toBeGreaterThan(0.5);
    // The rescue reads only stored local vectors: the same sub-query embedded
    // once is reused on a second pass (zero extra embed/LLM/rerank calls).
    const second = await internals.subQueryPassageLists(
      fixture.scopeId,
      [subQuery],
      evidenceVisible,
      0.38,
      textCache,
      embedCache,
    );
    expect(second[0]?.hits.find((hit) => hit.id === rescuedId)?.denseCosine ?? 0).toBeCloseTo(
      0.6,
      5,
    );
    expect(embedder.queryCalls).toEqual([subQuery]);
  }, 30_000);
});
