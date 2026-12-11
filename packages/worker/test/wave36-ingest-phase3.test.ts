/**
 * Wave 36 slice 36-3 (L1/L2/L3/L6/L7 + P0 telemetry) — LLM ingestion phase 3.
 *
 * The proofs are hermetic (in-memory SQLite, scripted model, zero network):
 *
 *  1. **Wire-shape tolerance (red-proof of the Wave 35 live failures).** The
 *     chunk slot accepts `"0"` and `[0]`/`["0"]`, an omitted slot on a one-chunk
 *     pack defaults to `0`, a harmless `E`-scaffold echo is ignored (never
 *     counted as ref noise), a literal entity name resolves to its ref, and a
 *     duplicated `<subject>#` attribute prefix is stripped once.
 *  2. **No failed chunk from a wire rejection.** A single-chunk answer that
 *     cannot be bisected retries once in the legacy JSON form, so
 *     `failedChunks` stays `0` (`graphComplete` reaches 100%).
 *  3. **L1 coherent packs.** Ten coherent cross-document chunks per call when a
 *     caller opts in (`maxCrossDocChunks: 10`); the Wave 37 default is four.
 *  4. **L7 content-proportional output budget.** The 1-argument budget is
 *     unchanged; a long window asks for a budget that scales with its content.
 *  5. **Entity vectors before resolution.** A constant embedder makes two
 *     freshly extracted, disjointly named entities merge — only possible when
 *     their vectors exist *before* the resolution phase runs.
 *  6. **L3 deterministic value claims.** A verbatim date claim is asserted at
 *     zero LLM calls, carries the weaker I11 integrity of untrusted evidence
 *     and is scrubbed by `forget()`.
 *  7. **L6 template-first + batched community digests.** A tiny cluster with
 *     one grounded claim is templated at zero calls; larger clusters are
 *     summarized four per call with a per-community fallback.
 *  8. **P0 telemetry.** `cached_tokens` is parsed and aggregated, and
 *     `phaseWallMs` reports the observed phase wall clock.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
  type SystemOneDecisionsClient,
} from "@mocaos/cortex-core";

import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GRAPH_EXTRACT_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  OpenAICompatibleCompilerClient,
  type CompilerFetch,
  type CompilerLlmClient,
} from "../src/index.ts";
import { extractionOutputTokenBudget } from "../src/enricher.ts";
import {
  buildWireScaffold,
  decodeExtractionWire,
  EXTRACTION_WIRE_PREAMBLE,
  type WireScaffold,
} from "../src/wire-format.ts";
import { clusterCoherentChunks } from "../src/enricher.ts";

const engines: CortexEngine[] = [];

afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

function setup(embedder?: Embedder): {
  engine: CortexEngine;
  human: PrincipalKeypair;
  agent: PrincipalKeypair;
  scopeId: string;
} {
  const engine = new CortexEngine(embedder ? { embedder } : {});
  engines.push(engine);
  const human = generateKeypair("human:wave36-ingest", "human");
  const agent = generateKeypair("agent:wave36-ingest", "agent", "machine-1", "human:wave36-ingest");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  return { engine, human, agent, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

interface MockCall {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
}

function mockLlm(
  handle: (call: MockCall) => unknown,
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number } = {
    inputTokens: 30,
    outputTokens: 10,
  },
): { client: CompilerLlmClient; calls: MockCall[] } {
  const calls: MockCall[] = [];
  const client: CompilerLlmClient = {
    model: "mock-wave36-ingest-v1",
    endpointLabel: "mock://wave36-ingest",
    async completeJson(systemPrompt, userPrompt, maxTokens) {
      const call = { systemPrompt, userPrompt, maxTokens: maxTokens ?? 0 };
      calls.push(call);
      return { json: handle(call), usage: { ...usage } };
    },
  };
  return { client, calls };
}

/** Fenced chunks of one prompt: the fence index and the exact text sent. */
function fencedChunkEntries(prompt: string): Array<{ index: number; text: string }> {
  const out: Array<{ index: number; text: string }> = [];
  const regex = /<<<CORTEX_CHUNK_(\d+)(?:\s+source="[^"]*")?>>>\n([\s\S]*?)\n<<<END_CHUNK_\d+>>>/gu;
  for (const match of prompt.matchAll(regex)) {
    out.push({ index: Number(match[1]), text: match[2] ?? "" });
  }
  return out;
}

function fencedChunks(prompt: string): string[] {
  return fencedChunkEntries(prompt).map((chunk) => chunk.text);
}

function entityCount(engine: CortexEngine, scopeId: string): number {
  const row = engine.db
    .prepare(`SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND kind <> 'auto'`)
    .get<{ n: number }>(scopeId);
  return Number(row?.n ?? 0);
}

/** A deterministic System One client: one "same entity" probability per pair. */
function sameEntityDecisions(probability: number): {
  client: SystemOneDecisionsClient;
  calls: string[];
} {
  const calls: string[] = [];
  const client = {
    id: "decision:mock-wave36",
    endpoint: "mock://systemone",
    async decide(request: {
      input: string;
      questions: ReadonlyArray<{ id?: string; kind: string }>;
    }) {
      calls.push(request.input);
      return {
        model: "mock-decisions",
        answers: request.questions.map((question, index) => ({
          ...(question.id !== undefined ? { id: question.id } : {}),
          index,
          kind: question.kind,
          probability,
        })),
      };
    },
  } as unknown as SystemOneDecisionsClient;
  return { client, calls };
}

/* ------------------------------------------- 1. wire-shape tolerance (bugs) */

const WIRE_CHUNK =
  "Katherine Mansfield audits the Meridian Vault ledger for Halcyon Labs on 2024-03-01, and the auditors record every entry.";

function wireScaffold(): WireScaffold {
  return buildWireScaffold({
    scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    chunks: [{ id: "ev_1", content: WIRE_CHUNK }],
    curated: [
      { id: "ent_meridian", name: "Meridian Vault", kind: "Technology" },
      { id: "ent_halcyon", name: "Halcyon Labs", kind: "Organization" },
      { id: "ent_katherine", name: "Katherine Mansfield", kind: "Person" },
    ],
  });
}

function decodeOne(payload: Record<string, unknown>) {
  return decodeExtractionWire(payload, wireScaffold(), { chunkTexts: [WIRE_CHUNK] });
}

/** The scaffold ref of one curated name (ranking is deterministic, not E-order). */
function refFor(scaffold: WireScaffold, name: string): string {
  for (const entry of scaffold.entries) {
    if (entry.name === name) return entry.ref;
  }
  throw new Error(`scaffold has no entry for ${name}`);
}

describe("Wave 36 — wire-shape tolerance", () => {
  test("accepts a quoted integer chunk index (the live `local-agent` failure)", () => {
    const scaffold = wireScaffold();
    const meridian = refFor(scaffold, "Meridian Vault");
    const halcyon = refFor(scaffold, "Halcyon Labs");
    const decoded = decodeExtractionWire(
      {
        v: 1,
        e: [["N1", "Endegagn", "Location", [], ["0"]]],
        t: [[meridian, halcyon, "PART_OF", "0"]],
        c: [[meridian, "stores", WIRE_CHUNK, "0"]],
      },
      scaffold,
      { chunkTexts: [WIRE_CHUNK] },
    );
    expect(decoded.mode).toBe("wire");
    expect(decoded.counters.wireBadChunk).toBe(0);
    expect(decoded.counters.newEntities).toBe(1);
    const entities = decoded.payload.entities as Array<{ name: string; chunks: number[] }>;
    expect(entities.find((entry) => entry.name === "Endegagn")?.chunks).toEqual([0]);
    const relations = decoded.payload.relations as Array<{ chunks: number[] }>;
    expect(relations[0]?.chunks).toEqual([0]);
    expect((decoded.payload.claims as unknown[]).length).toBe(1);
  });

  test("accepts a one-element array chunk index in t and c", () => {
    const scaffold = wireScaffold();
    const meridian = refFor(scaffold, "Meridian Vault");
    const halcyon = refFor(scaffold, "Halcyon Labs");
    const decoded = decodeExtractionWire(
      {
        v: 1,
        t: [[meridian, halcyon, "PART_OF", [0]]],
        c: [[meridian, "stores", WIRE_CHUNK, ["0"]]],
      },
      scaffold,
      { chunkTexts: [WIRE_CHUNK] },
    );
    expect(decoded.mode).toBe("wire");
    expect(decoded.counters.wireBadChunk).toBe(0);
    expect((decoded.payload.relations as unknown[]).length).toBe(1);
    expect((decoded.payload.claims as unknown[]).length).toBe(1);
  });

  test("defaults an omitted chunk slot to 0 on a one-chunk pack", () => {
    const empty = decodeOne({ v: 1, e: [["N1", "Endegagn", "Location", [], []]] });
    expect(empty.mode).toBe("wire");
    expect(empty.counters.wireBadChunk).toBe(0);
    expect((empty.payload.entities as Array<{ chunks: number[] }>)[0]?.chunks).toEqual([0]);

    const omitted = decodeOne({ v: 1, t: [["E1", "E2", "PART_OF"]] });
    expect(omitted.counters.wireBadChunk).toBe(0);
    expect((omitted.payload.relations as Array<{ chunks: number[] }>)[0]?.chunks).toEqual([0]);
  });

  test("still rejects an empty chunk slot when the pack has more than one chunk", () => {
    const scaffold = buildWireScaffold({
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      chunks: [
        { id: "ev_1", content: WIRE_CHUNK },
        { id: "ev_2", content: "A second chunk repeats the Meridian Vault audit note for the team." },
      ],
      curated: [
        { id: "ent_meridian", name: "Meridian Vault", kind: "Technology" },
        { id: "ent_halcyon", name: "Halcyon Labs", kind: "Organization" },
      ],
    });
    const decoded = decodeExtractionWire(
      { v: 1, e: [["N1", "Endegagn", "Location", [], []]], t: [["E1", "E2", "PART_OF", []]] },
      scaffold,
      { chunkTexts: [WIRE_CHUNK, "A second chunk repeats the Meridian Vault audit note for the team."] },
    );
    expect(decoded.counters.wireBadChunk).toBe(1);
  });

  test("ignores a harmless E-scaffold echo instead of counting ref noise", () => {
    const scaffold = wireScaffold();
    const meridian = refFor(scaffold, "Meridian Vault");
    const halcyon = refFor(scaffold, "Halcyon Labs");
    const decoded = decodeExtractionWire(
      {
        v: 1,
        // The model echoed the scaffold row it was given; the canonical entry
        // stays authoritative and this is not a redefinition.
        e: [[meridian, "Meridian Vault", "Technology", [], ["0"]]],
        t: [[meridian, halcyon, "PART_OF", 0]],
      },
      scaffold,
      { chunkTexts: [WIRE_CHUNK] },
    );
    expect(decoded.mode).toBe("wire");
    expect(decoded.counters.droppedRefs).toBe(0);
    expect((decoded.payload.relations as Array<{ source: string }>)[0]?.source).toBe(
      "Meridian Vault",
    );

    // A *different* name under an E ref is still a redefinition.
    const impostor = decodeOne({
      v: 1,
      e: [[meridian, "Impostor Inc", "Organization", [], [0]]],
    });
    expect(impostor.counters.droppedRefs).toBe(1);
  });

  test("resolves a literal entity name written where a ref was asked for", () => {
    const decoded = decodeOne({
      v: 1,
      t: [["Katherine Mansfield", "Halcyon Labs", "WORKS_FOR", 0]],
    });
    expect(decoded.mode).toBe("wire");
    expect(decoded.counters.droppedRefs).toBe(0);
    const relations = decoded.payload.relations as Array<{ source: string; target: string }>;
    expect(relations[0]?.source).toBe("Katherine Mansfield");
    expect(relations[0]?.target).toBe("Halcyon Labs");
  });

  test("strips a duplicated `<subject>#` attribute prefix", () => {
    const quote = "Gochujang is a fermented chili paste.";
    const decoded = decodeOne({
      v: 1,
      e: [["N1", "Gochujang", "Product", [], [0]]],
      c: [
        ["N1", "gochujang#scoville_range", quote, quote, 0],
        ["N1", "scoville_range", quote, quote, 0],
      ],
    });
    const claims = decoded.payload.claims as Array<{ claimKey: string }>;
    // Both entries decode to the same single-prefixed key; `assertClaims`
    // deduplicates them on the write path.
    expect(new Set(claims.map((claim) => claim.claimKey))).toEqual(
      new Set(["gochujang#scoville_range"]),
    );
    expect(claims).toHaveLength(2);
  });

  test("the preamble keeps its constants and defaults to the 5-slot claim", () => {
    expect(EXTRACTION_WIRE_PREAMBLE.startsWith("cortex/extract-wire@1")).toBe(true);
    expect(EXTRACTION_WIRE_PREAMBLE).not.toContain('source="');
    expect(EXTRACTION_WIRE_PREAMBLE).not.toContain("<<<CORTEX_CHUNK");
    // Wave 37 W37-1: the 5-slot tuple with the verbatim quote is the default
    // instruction again; the quote-omitting 4-slot form stays supported by the
    // decoder but is no longer preferred (it cost 424 dropped quotes live).
    expect(EXTRACTION_WIRE_PREAMBLE).toContain(
      '["E1","attribute","claim text","exact verbatim quote from chunk",chunk]',
    );
    expect(EXTRACTION_WIRE_PREAMBLE).not.toContain("Prefer the compact 4-slot claim");
  });
});

/* ------------------------------------------ 2. no failed chunk from the wire */

describe("Wave 36 — a single-chunk wire rejection falls back to legacy", () => {
  test("retries once in legacy JSON and never books the chunk failed", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Meridian Vault stores the ledger for the platform team and records every rollout with its owner and audit status before release.",
        sourceUri: "https://docs.example.com/w36/legacy-fallback.md",
      },
      human,
    );

    const llm = mockLlm((call) => {
      if (call.systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return { title: "Cluster", summary: "Cluster summary." };
      }
      if (call.userPrompt.startsWith(EXTRACTION_WIRE_PREAMBLE)) {
        // Four unknown refs: demoted by the fail-closed gate.
        return {
          v: 1,
          t: [
            ["E99", "E98", "PART_OF", 0],
            ["E97", "E96", "PART_OF", 0],
            ["E95", "E94", "PART_OF", 0],
            ["E93", "E92", "PART_OF", 0],
          ],
        };
      }
      return {
        entities: [{ name: "Meridian Vault", type: "Technology", chunks: [0] }],
        relations: [],
        claims: [],
      };
    });

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      minCommunitySize: 50,
    }).run();

    expect(result.failedChunks).toBe(0);
    expect(result.processedChunks).toBe(1);
    expect(result.entitiesUpserted).toBeGreaterThanOrEqual(1);
    expect(result.efficiency?.wireRejected).toBe(1);
    // Wire call + one legacy retry, no bisection of a one-chunk pack.
    expect(result.phaseCalls?.extract).toBe(2);
    expect(result.phaseCalls?.bisections).toBe(0);
  }, 30_000);
});

/* ------------------------------------------------------------ 3. L1 / L7 */

const TOPICS = ["aurora", "boreal", "cinder", "delta", "ember"];

function shortDoc(index: number): string {
  const topic = TOPICS[index % TOPICS.length] ?? "aurora";
  return `Settlement note ${index} for the ${topic} programme. The operations team records each settlement with its reference, owner and audit status in the shared ledger, and the reviewer signs every entry before the release decision.`;
}

describe("Wave 36 — coherent packs and content-proportional budget", () => {
  test("clusterCoherentChunks defaults to four coherent documents; ten is explicit", () => {
    const docs = Array.from({ length: 25 }, (_, index) => ({
      id: `doc-${index}`,
      content: shortDoc(index),
    }));
    // Wave 37 W37-1: ten documents per pack diluted extraction attention
    // (-44% typed relations, -40% beliefs), so the default is the four-document
    // Wave 34 width again: 25 short documents form seven packs of four.
    const packs = clusterCoherentChunks(docs);
    expect(packs.map((pack) => pack.length)).toEqual([4, 4, 4, 4, 4, 4, 1]);
    expect(packs.flat()).toHaveLength(25);
    for (const pack of packs) {
      expect(pack.length).toBeLessThanOrEqual(4);
      expect(pack.reduce((sum, doc) => sum + doc.content.length, 0)).toBeLessThanOrEqual(7_500);
    }
    // An explicit ten-document pack stays supported (the ceiling is 12).
    const widePacks = clusterCoherentChunks(docs, { maxPerPack: 10 });
    expect(widePacks.map((pack) => pack.length)).toEqual([10, 10, 5]);
    expect(widePacks.flat()).toHaveLength(25);
    for (const pack of widePacks) {
      expect(pack.length).toBeLessThanOrEqual(10);
      expect(pack.reduce((sum, doc) => sum + doc.content.length, 0)).toBeLessThanOrEqual(7_500);
    }
  });

  test("ten one-chunk documents share one extraction call when the caller opts in", async () => {
    const { engine, human, agent, scopeId } = setup();
    for (let index = 0; index < 10; index += 1) {
      await engine.recordEvidence(
        {
          scopeId,
          content: shortDoc(index),
          sourceUri: `https://docs.example.com/w36/pack-${String(index).padStart(2, "0")}.md`,
        },
        human,
      );
    }
    const llm = mockLlm(() => ({ entities: [], relations: [], claims: [] }));
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      minCommunitySize: 50,
      // The default is four documents since Wave 37; a ten-document pack is an
      // explicit opt-in.
      maxCrossDocChunks: 10,
    }).run();

    const extraction = llm.calls.filter(
      (call) => call.systemPrompt !== COMMUNITY_SUMMARY_SYSTEM_PROMPT,
    );
    expect(extraction).toHaveLength(1);
    expect(fencedChunks(extraction[0]?.userPrompt ?? "")).toHaveLength(10);
    expect(result.processedChunks).toBe(10);
    expect(result.failedChunks).toBe(0);
  }, 30_000);

  test("the 1-argument output budget is unchanged; content scales it", () => {
    expect(extractionOutputTokenBudget(0)).toBe(1_536);
    expect(extractionOutputTokenBudget(1)).toBe(1_536);
    expect(extractionOutputTokenBudget(2)).toBe(1_608);
    expect(extractionOutputTokenBudget(4)).toBe(2_448);
    expect(extractionOutputTokenBudget(12)).toBe(5_808);
    expect(extractionOutputTokenBudget(24)).toBe(8_192);
    expect(extractionOutputTokenBudget(Number.NaN)).toBe(1_536);

    // A 14,000-char LongMemEval window: 768 + (14,000 / 4) · 1.1 = 4,618.
    expect(extractionOutputTokenBudget(1, 14_000)).toBe(4_618);
    // The chunk-based budget still wins when it is larger.
    expect(extractionOutputTokenBudget(12, 14_000)).toBe(5_808);
    // Small/absent content and the ceiling behave.
    expect(extractionOutputTokenBudget(4, 100)).toBe(2_448);
    expect(extractionOutputTokenBudget(24, 100_000)).toBe(8_192);
    expect(extractionOutputTokenBudget(1, 0)).toBe(1_536);
    expect(extractionOutputTokenBudget(1, Number.NaN)).toBe(1_536);
  });

  test("a long window asks for more than the 1-chunk floor", async () => {
    const { engine, human, agent, scopeId } = setup();
    let content = "The long session transcript records every rollout decision in order. ";
    while (content.length < 4_000) {
      content +=
        "Each paragraph describes one release step, its owner, its date and the observed outcome in production. ";
    }
    await engine.recordEvidence(
      { scopeId, content, sourceUri: "https://docs.example.com/w36/long-window.md" },
      human,
    );
    const llm = mockLlm(() => ({ entities: [], relations: [], claims: [] }));
    await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      minCommunitySize: 50,
    }).run();

    const extraction = llm.calls.filter(
      (call) => call.systemPrompt !== COMMUNITY_SUMMARY_SYSTEM_PROMPT,
    );
    expect(extraction).toHaveLength(1);
    expect(extraction[0]?.maxTokens).toBeGreaterThan(extractionOutputTokenBudget(1));
    expect(extraction[0]?.maxTokens).toBeLessThanOrEqual(8_192);
  }, 30_000);
});

/* ------------------------------------- 4. entity vectors before resolution */

describe("Wave 36 — entity vectors exist before entity resolution", () => {
  test("two freshly extracted, disjointly named entities merge through their vectors", async () => {
    // A constant embedder: every entity vector is identical, so only the
    // resolver's dense channel can pair two disjoint names — and only when the
    // vectors were written *before* the resolution phase.
    const embedder: Embedder = {
      id: "constant-w36",
      dim: 4,
      async embed() {
        return Float32Array.from([1, 0, 0, 0]);
      },
      async embedBatch(texts: string[]) {
        return texts.map(() => Float32Array.from([1, 0, 0, 0]));
      },
    };
    const { engine, human, agent, scopeId } = setup(embedder);
    const decisions = sameEntityDecisions(0.97);
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Aurora Ledger and Zephyr Payments are described in this operations note for the platform team and the auditors.",
        sourceUri: "https://docs.example.com/w36/vectors.md",
      },
      human,
    );

    const llm = mockLlm((call) => {
      if (call.systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return { title: "Cluster", summary: "Cluster summary." };
      }
      return {
        entities: [
          { name: "Aurora Ledger", type: "Technology", description: "Ledger product.", chunks: [0] },
          { name: "Zephyr Payments", type: "Technology", description: "Payments product.", chunks: [0] },
        ],
        relations: [],
        claims: [],
      };
    });

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      minCommunitySize: 50,
      // The dense channel surfaces the pair as ambiguous (both entities look
      // identical in vector space); the adjudicator settles it.
      decisionClient: decisions.client,
    }).run();

    expect(result.decisionTriaged).toBeGreaterThanOrEqual(1);
    expect(decisions.calls.length).toBeGreaterThanOrEqual(1);
    expect(result.aliasesMerged).toBeGreaterThanOrEqual(1);
    expect(entityCount(engine, scopeId)).toBe(1);
    const vector = engine.db
      .prepare(`SELECT COUNT(*) AS n FROM entity_vectors WHERE scope_id = ?`)
      .get<{ n: number }>(scopeId);
    expect(Number(vector?.n ?? 0)).toBeGreaterThanOrEqual(1);
  }, 30_000);
});

/* ------------------------------------- 5. L3 deterministic value claims */

describe("Wave 36 — deterministic value claims", () => {
  test("asserts a verbatim date claim at zero LLM calls and forget() scrubs it", async () => {
    const { engine, human, agent, scopeId } = setup();
    const content =
      "Meridian Vault was certified on 2024-03-01 by the independent auditors, and the platform team records every rollout with its owner and audit status.";
    const evidence = await engine.recordEvidence(
      { scopeId, content, sourceUri: "https://docs.example.com/w36/value-claim.md" },
      human,
    );

    const llm = mockLlm((call) => {
      if (call.systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return { title: "Cluster", summary: "Cluster summary." };
      }
      return {
        entities: [{ name: "Meridian Vault", type: "Technology", chunks: [0] }],
        relations: [],
        claims: [],
      };
    });

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      minCommunitySize: 50,
    }).run();

    expect(result.efficiency?.valueClaimsAdded).toBeGreaterThanOrEqual(1);
    const belief = engine
      .listBeliefs(scopeId)
      .find((candidate) => candidate.claimKey === "meridian_vault#date_2024_03_01");
    expect(belief).toBeDefined();
    expect(belief?.content).toBe(
      "Meridian Vault was certified on 2024-03-01 by the independent auditors, and the platform team records every rollout with its owner and audit status.",
    );
    const quotes = belief?.metadata?.quotes;
    expect(Array.isArray(quotes) ? quotes[0] : undefined).toBe(belief?.content);

    engine.forget(
      { scopeId, evidenceId: evidence.id, reason: "wave36 deterministic scrub", cryptoShred: false },
      human,
    );
    const live = engine
      .listBeliefs(scopeId)
      .filter(
        (candidate) =>
          candidate.claimKey === "meridian_vault#date_2024_03_01" &&
          candidate.standing !== "retracted" &&
          candidate.standing !== "superseded",
      );
    expect(live).toHaveLength(0);
  }, 30_000);

  test("carries the weaker I11 integrity of untrusted evidence", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Kollektiv Cologne confirmed a capacity of 240 GB per node on 2024-04-02, as the external page claims without any sourcing.",
        sourceUri: "https://external.example.com/w36/untrusted-value.md",
        integrity: "untrusted_external",
      },
      human,
    );

    const llm = mockLlm((call) => {
      if (call.systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return { title: "Cluster", summary: "Cluster summary." };
      }
      return {
        entities: [{ name: "Kollektiv Cologne", type: "Organization", chunks: [0] }],
        relations: [],
        claims: [],
      };
    });

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      minCommunitySize: 50,
    }).run();

    expect(result.efficiency?.valueClaimsAdded).toBeGreaterThanOrEqual(1);
    const belief = engine
      .listBeliefs(scopeId)
      .find((candidate) => candidate.claimKey === "kollektiv_cologne#quantity_240_gb");
    expect(belief).toBeDefined();
    // The deterministic claim still writes through the governed gateway, so an
    // untrusted-only source can never launder itself into a trusted belief.
    expect(belief?.integrity).toBe("untrusted_external");
  }, 30_000);
});

/* --------------------------------------- 6. L6 community digest batching */

function clusterDoc(cluster: number): string {
  const names = CLUSTERS[cluster] ?? CLUSTERS[0]!;
  const [alpha, beta, gamma, delta] = names;
  return `Cluster ${cluster} operations note. ${alpha} founded ${beta} for the programme. ${beta} works for ${gamma} across every regional rollout. ${gamma} owns ${delta} in the shared ledger, and the team records each entry with its owner and audit status.`;
}

const CLUSTERS: string[][] = [
  ["Aurora Ledger", "Borealis Trust", "Cinder Works", "Delta Systems"],
  ["Ember Analytics", "Fathom Group", "Granite Labs", "Harbor Union"],
  ["Ion Metrics", "Jasper Guild", "Kestrel Bank", "Lumen Trust"],
  ["Maple Partners", "Nimbus Studio", "Orchid Works", "Pine Systems"],
  ["Quartz Analytics", "Rivera Group", "Sable Labs", "Tundra Union"],
];

function clusterPayload(userPrompt: string): unknown {
  const entities: Array<Record<string, unknown>> = [];
  const relations: Array<Record<string, unknown>> = [];
  const chunks = fencedChunkEntries(userPrompt);
  for (const cluster of CLUSTERS) {
    // Attribute every member to the *chunk that names it*, so the community
    // graph really has one component per cluster.
    const hosting = chunks.find((chunk) => chunk.text.includes(cluster[0]!));
    if (hosting === undefined) continue;
    const found = cluster.filter((name) => hosting.text.includes(name));
    for (const name of found) {
      entities.push({ name, type: "Organization", chunks: [hosting.index] });
    }
    for (let index = 0; index + 1 < found.length; index += 1) {
      relations.push({
        source: found[index],
        target: found[index + 1],
        predicate: "PART_OF",
        chunks: [hosting.index],
      });
    }
  }
  return { entities, relations, claims: [] };
}

describe("Wave 36 — template-first and batched community digests", () => {
  test("a tiny cluster with one grounded claim is templated at zero LLM calls", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Museum of Crypto Art was founded in 2020 by Colborn Bell. The Digital Art Network lists the museum as a member, and the platform records every exhibition for the auditors.",
        sourceUri: "https://docs.example.com/w36/template-community.md",
      },
      human,
    );
    const llm = mockLlm((call) => {
      if (call.systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return { title: "Unexpected", summary: "The template path should have answered." };
      }
      return {
        entities: [{ name: "Museum of Crypto Art", type: "Organization", chunks: [0] }],
        relations: [
          {
            source: "Museum of Crypto Art",
            target: "Digital Art Network",
            predicate: "MEMBER_OF",
            chunks: [0],
          },
        ],
        claims: [
          {
            claimKey: "museum_of_crypto_art#founded_year",
            kind: "fact",
            content: "Museum of Crypto Art was founded in 2020 by Colborn Bell.",
            quote: "Museum of Crypto Art was founded in 2020 by Colborn Bell.",
            chunk: 0,
          },
        ],
      };
    });

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      minCommunitySize: 2,
    }).run();

    expect(result.communitiesSummarized).toBe(1);
    expect(result.phaseCalls?.communities).toBe(0);
    expect(
      llm.calls.filter((call) => call.systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT),
    ).toHaveLength(0);
    const row = engine.db
      .prepare(`SELECT summary FROM community_summaries WHERE scope_id = ?`)
      .get<{ summary: string }>(scopeId);
    const summary = row?.summary ?? "";
    expect(summary).toContain("Museum of Crypto Art");
    expect(summary).toContain("MEMBER_OF");
    expect(summary).toContain("was founded in 2020");
  }, 30_000);

  test("larger clusters are summarized four per call", async () => {
    const { engine, human, agent, scopeId } = setup();
    for (let cluster = 0; cluster < 5; cluster += 1) {
      await engine.recordEvidence(
        {
          scopeId,
          content: clusterDoc(cluster),
          sourceUri: `https://docs.example.com/w36/cluster-${cluster}.md`,
        },
        human,
      );
    }
    const llm = mockLlm((call) => {
      if (call.systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        const ids = [...call.userPrompt.matchAll(/^community: (\S+)$/gm)].map((match) => match[1]!);
        if (call.userPrompt.includes("Batched mode")) {
          return {
            summaries: ids.map((id) => ({
              id,
              title: `Theme ${id}`,
              summary: `Theme ${id} covers the cluster entities and their relations.`,
            })),
          };
        }
        return { title: "Theme", summary: "Theme covers the cluster entities." };
      }
      return clusterPayload(call.userPrompt);
    });

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      minCommunitySize: 2,
    }).run();

    expect(result.communitiesSummarized).toBe(5);
    // Five communities of four members: one 4-community call + one single call.
    expect(result.phaseCalls?.communities).toBe(2);
    const rows = engine.db
      .prepare(`SELECT COUNT(*) AS n FROM community_summaries WHERE scope_id = ?`)
      .get<{ n: number }>(scopeId);
    expect(Number(rows?.n ?? 0)).toBe(5);
  }, 30_000);

  test("a community missing from the batch answer gets its own fallback call", async () => {
    const { engine, human, agent, scopeId } = setup();
    for (let cluster = 0; cluster < 4; cluster += 1) {
      await engine.recordEvidence(
        {
          scopeId,
          content: clusterDoc(cluster),
          sourceUri: `https://docs.example.com/w36/fallback-${cluster}.md`,
        },
        human,
      );
    }
    let batched = false;
    const llm = mockLlm((call) => {
      if (call.systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        const ids = [...call.userPrompt.matchAll(/^community: (\S+)$/gm)].map((match) => match[1]!);
        if (call.userPrompt.includes("Batched mode")) {
          batched = true;
          // Deliberately drop the last id: the fail-safe must call it alone.
          return {
            summaries: ids.slice(0, -1).map((id) => ({
              id,
              title: `Theme ${id}`,
              summary: `Theme ${id} covers the cluster entities and their relations.`,
            })),
          };
        }
        return { title: "Fallback theme", summary: "Fallback covers the cluster entities." };
      }
      return clusterPayload(call.userPrompt);
    });

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      minCommunitySize: 2,
    }).run();

    expect(batched).toBe(true);
    expect(result.communitiesSummarized).toBe(4);
    // One batched call plus exactly one fallback for the omitted community.
    expect(result.phaseCalls?.communities).toBe(2);
    const rows = engine.db
      .prepare(`SELECT COUNT(*) AS n FROM community_summaries WHERE scope_id = ?`)
      .get<{ n: number }>(scopeId);
    expect(Number(rows?.n ?? 0)).toBe(4);
  }, 30_000);
});

/* ------------------------------------------------------- 7. P0 telemetry */

describe("Wave 36 — prefix-cache and phase wall-clock telemetry", () => {
  test("parses prompt_tokens_details.cached_tokens", async () => {
    const fetchImpl: CompilerFetch = async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 10,
            prompt_tokens_details: { cached_tokens: 64 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const client = new OpenAICompatibleCompilerClient({
      baseUrl: "https://mock.example.com/v1",
      model: "mock-cache",
      fetch: fetchImpl,
    });
    const completion = await client.completeJson("system", "user", 64);
    expect(completion.usage.inputTokens).toBe(100);
    expect(completion.usage.cachedInputTokens).toBe(64);
  });

  test("aggregates cachedInputTokens and reports phaseWallMs", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Meridian Vault stores the ledger for the platform team and records every rollout with its owner and audit status before release.",
        sourceUri: "https://docs.example.com/w36/telemetry.md",
      },
      human,
    );
    const llm = mockLlm(
      (call) => {
        if (call.systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
          return { title: "Cluster", summary: "Cluster summary." };
        }
        return { entities: [], relations: [], claims: [] };
      },
      { inputTokens: 40, outputTokens: 8, cachedInputTokens: 7 },
    );

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      minCommunitySize: 50,
    }).run();

    expect(result.cachedInputTokens).toBe(7 * llm.calls.length);
    expect(typeof result.phaseWallMs?.extract).toBe("number");
    expect(result.phaseWallMs?.extract ?? -1).toBeGreaterThanOrEqual(0);
    expect(typeof result.phaseWallMs?.consolidate).toBe("number");
    expect(typeof result.phaseWallMs?.communities).toBe("number");
  }, 30_000);
});
