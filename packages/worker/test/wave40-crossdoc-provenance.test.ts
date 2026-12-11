/**
 * Wave 40B — cross-document provenance grounding.
 *
 * Forensics on live Wave 39 snapshots showed a multi-document extraction pack
 * (four unrelated short documents in one call) cloning entities onto every
 * document of the batch: `chunkIndexesFor([])` fell back to `[0,1,2,3]`, the
 * wire decoder emitted `chunks: []` for an omitted `e[4]` slot, and
 * cross-document hallucinated relations merged unrelated domains.
 *
 * These tests prove the two sides of the fix:
 *
 *  1. `findGroundedChunkIndexes` / `groundEntityChunkIndexes` are pure,
 *     Unicode-safe and dataset-agnostic: a surface only grounds the chunk that
 *     literally contains it, short acronyms respect word boundaries, and a
 *     multi-document pack never falls back to every chunk.
 *  2. `decodeExtractionWire` and `GraphEnrichmentWorker` use that grounding for
 *     both wire and legacy answers, so `entity_links`, entity evidence and
 *     relation evidence stay inside the document that actually mentions the
 *     entity, and cross-document hallucinated relations are dropped.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  normalizeAutoEntityName,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GRAPH_EXTRACT_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  type CompilerLlmClient,
} from "../src/index.ts";
import {
  buildGroundingTextIndex,
  buildWireScaffold,
  decodeExtractionWire,
  findGroundedChunkIndexes,
  groundEntityChunkIndexes,
  type WireScaffold,
  type WireScaffoldEntry,
} from "../src/wire-format.ts";

/* --------------------------------------------------------------- fixtures */

const COASTAL_DOC =
  "The Estuary Resilience Programme restores the managed wetland each season. " +
  "CR monitoring shows the saltmarsh recovering across the estuary. " +
  "The dredging crew deposits sediment near the managed wetland.";
const CONSENSUS_DOC =
  "The Raft consensus protocol tolerates a single failure across five replicas. " +
  "A critical quorum keeps the five-replica cluster consistent when a leader crashes. " +
  "Raft consensus elects a new leader.";
const TRANSIT_DOC =
  "Line 4 of the transit corridor is rebuilt with an articulated concrete mattress. " +
  "The articulated concrete mattress protects the Line 4 bank. " +
  "Line 4 reopens after the works.";
const PHARMA_DOC =
  "Velmociclib inhibits the kinase in the phase trial. " +
  "Velmociclib inhibits the kinase at a low dose. " +
  "The Velmociclib arm recruited adults.";

const CROSS_DOC_CHUNKS = [COASTAL_DOC, CONSENSUS_DOC, TRANSIT_DOC, PHARMA_DOC];

function crossDocScaffold() {
  return buildWireScaffold({
    scopeId: "scope:wave40b",
    chunks: CROSS_DOC_CHUNKS.map((content, index) => ({
      id: `ev_${index}`,
      content,
    })),
  });
}

function decodeCrossDoc(payload: Record<string, unknown>, isMultiDocument = true) {
  return decodeExtractionWire(payload, crossDocScaffold(), {
    chunkTexts: CROSS_DOC_CHUNKS,
    isMultiDocument,
  });
}

type DecodedEntity = { name: string; type: string; aliases: string[]; chunks: number[] };
type DecodedRelation = {
  source: string;
  target: string;
  predicate: string;
  chunks: number[];
};

function entityChunks(decoded: ReturnType<typeof decodeCrossDoc>, name: string): number[] {
  const entities = decoded.payload.entities as DecodedEntity[];
  const entry = entities.find((candidate) => candidate.name === name);
  return entry?.chunks ?? [];
}

function relationsOf(decoded: ReturnType<typeof decodeCrossDoc>): DecodedRelation[] {
  return decoded.payload.relations as DecodedRelation[];
}

/* ------------------------------------------- 1. pure grounding helper */

describe("Wave 40B — findGroundedChunkIndexes", () => {
  test("grounds only the chunk that literally contains a long surface", () => {
    expect(findGroundedChunkIndexes(["managed wetland"], CROSS_DOC_CHUNKS)).toEqual([0]);
    expect(findGroundedChunkIndexes(["Velmociclib"], CROSS_DOC_CHUNKS)).toEqual([3]);
  });

  test("short acronyms respect Unicode word boundaries", () => {
    // `CR` is written as a standalone token only in the coastal chunk.
    expect(findGroundedChunkIndexes(["CR"], CROSS_DOC_CHUNKS)).toEqual([0]);
    // The consensus chunk contains `across` and `critical`, which swallowed a
    // naive substring match (`across`.includes(`cr`) === true).
    expect(findGroundedChunkIndexes(["CR"], [CONSENSUS_DOC])).toEqual([]);
    expect(findGroundedChunkIndexes(["EMI"], ["The emission profile changed."])).toEqual([]);
    expect(findGroundedChunkIndexes(["EMI"], ["The EMI profile changed."])).toEqual([0]);
  });

  test("normalizes NFKC, case and whitespace on both sides", () => {
    expect(
      findGroundedChunkIndexes(["  VELMOCICLIB  "], ["velmociclib inhibits the kinase."]),
    ).toEqual([0]);
  });

  test("matches multi-word names across hyphen/punctuation variance", () => {
    expect(
      findGroundedChunkIndexes(["five replica quorum"], ["The five-replica quorum holds."]),
    ).toEqual([0]);
    expect(
      findGroundedChunkIndexes(["Estuary Resilience Programme"], CROSS_DOC_CHUNKS),
    ).toEqual([0]);
  });

  test("an alias can ground the canonical entity", () => {
    expect(
      findGroundedChunkIndexes(["Velmo", "Velmociclib"], ["The Velmo trial ran."]),
    ).toEqual([0]);
  });
});

describe("Wave 40B — groundEntityChunkIndexes", () => {
  test("a multi-document pack never falls back to every chunk", () => {
    expect(
      groundEntityChunkIndexes([], ["unknown phantom"], CROSS_DOC_CHUNKS, {
        isMultiDocument: true,
      }),
    ).toEqual([]);
    expect(
      groundEntityChunkIndexes([0, 1, 2, 3], ["unknown phantom"], CROSS_DOC_CHUNKS, {
        isMultiDocument: true,
      }),
    ).toEqual([]);
  });

  test("a blanket declaration is trimmed to the chunks that mention the entity", () => {
    expect(
      groundEntityChunkIndexes([0, 1, 2, 3], ["Velmociclib"], CROSS_DOC_CHUNKS, {
        isMultiDocument: true,
      }),
    ).toEqual([3]);
  });

  test("a wrong declared index is repaired to the grounded chunk", () => {
    expect(
      groundEntityChunkIndexes([0], ["Velmociclib"], CROSS_DOC_CHUNKS, {
        isMultiDocument: true,
      }),
    ).toEqual([3]);
  });

  test("a narrow declaration without text grounding is trusted; a blanket one is not", () => {
    expect(
      groundEntityChunkIndexes([2], ["translated surface"], CROSS_DOC_CHUNKS, {
        isMultiDocument: true,
      }),
    ).toEqual([2]);
    expect(
      groundEntityChunkIndexes([0, 1, 2, 3], ["translated surface"], CROSS_DOC_CHUNKS, {
        isMultiDocument: true,
        claimOrRelationChunks: [2],
      }),
    ).toEqual([2]);
  });

  test("a single-document pack keeps the historical same-document behavior", () => {
    expect(
      groundEntityChunkIndexes([1], ["anything"], ["one", "two"], {
        isMultiDocument: false,
      }),
    ).toEqual([1]);
    expect(
      groundEntityChunkIndexes([], ["unknown"], ["one", "two"], {
        isMultiDocument: false,
      }),
    ).toEqual([0, 1]);
    expect(
      groundEntityChunkIndexes([], ["two"], ["one", "two"], {
        isMultiDocument: false,
      }),
    ).toEqual([1]);
  });

  test("single-doc grounding outranks a mis-indexed relation tuple (P1-1)", () => {
    const sameDoc = [COASTAL_DOC, CONSENSUS_DOC];
    expect(
      groundEntityChunkIndexes([], ["Raft consensus"], sameDoc, {
        isMultiDocument: false,
        // The relation cited chunk 0, but the surface only lives in chunk 1.
        claimOrRelationChunks: [0],
      }),
    ).toEqual([1]);
  });

  test("a precomputed grounding index is behavior-identical to raw chunk texts", () => {
    const index = buildGroundingTextIndex(CROSS_DOC_CHUNKS);
    for (const names of [
      ["managed wetland"],
      ["Velmociclib"],
      ["CR"],
      ["US"],
      ["five replica quorum"],
    ]) {
      expect(findGroundedChunkIndexes(names, index)).toEqual(
        findGroundedChunkIndexes(names, CROSS_DOC_CHUNKS),
      );
    }
  });
});

/* ----------------------------------------------- 2. wire decoder */

describe("Wave 40B — decodeExtractionWire multi-document provenance", () => {
  test("an omitted `e[4]` grounds only the document that mentions the entity", () => {
    const decoded = decodeCrossDoc({
      v: 1,
      e: [["N1", "managed wetland", "Concept", []]],
    });
    expect(decoded.mode).toBe("wire");
    expect(entityChunks(decoded, "managed wetland")).toEqual([0]);
    // The three unrelated documents (consensus, transit, pharma) are not
    // credited: the Wave 39 bug cloned this entity onto all four.
    expect(entityChunks(decoded, "managed wetland")).not.toContain(1);
    expect(entityChunks(decoded, "managed wetland")).not.toContain(2);
    expect(entityChunks(decoded, "managed wetland")).not.toContain(3);
  });

  test("a bogus blanket `chunks: [0,1,2,3]` is trimmed to the mentioning chunk", () => {
    const decoded = decodeCrossDoc({
      v: 1,
      e: [["N2", "Velmociclib", "Drug", [], [0, 1, 2, 3]]],
    });
    expect(decoded.mode).toBe("wire");
    expect(entityChunks(decoded, "Velmociclib")).toEqual([3]);
  });

  test("a short acronym does not leak into a chunk that only contains `across`/`critical`", () => {
    const decoded = decodeCrossDoc({
      v: 1,
      e: [["N3", "CR", "Concept", []]],
    });
    expect(entityChunks(decoded, "CR")).toEqual([0]);
    expect(entityChunks(decoded, "CR")).not.toContain(1);
  });

  test("a verbatim claim confirms provenance the literal name cannot ground", () => {
    const decoded = decodeCrossDoc({
      v: 1,
      e: [["N1", "Translated Wetland Body", "Organization", []]],
      c: [
        [
          "N1",
          "status",
          "The managed wetland is restored each season.",
          "restores the managed wetland each season",
          0,
        ],
      ],
    });
    expect(decoded.mode).toBe("wire");
    // The name is not literally in any chunk, but the verbatim claim is in
    // chunk 0 and confirms it.
    expect(entityChunks(decoded, "Translated Wetland Body")).toEqual([0]);
  });

  test("a cross-document hallucinated relation is dropped without a wire rejection", () => {
    const decoded = decodeCrossDoc({
      v: 1,
      e: [
        ["N1", "managed wetland", "Concept", [], [0]],
        ["N2", "articulated concrete mattress", "Material", [], [2]],
      ],
      t: [["N1", "N2", "PART_OF", 0]],
    });
    expect(decoded.mode).toBe("wire");
    expect(relationsOf(decoded)).toHaveLength(0);
    expect(decoded.counters.droppedItems).toBe(1);
    // One hallucinated cross-doc tuple must not demote a healthy four-document
    // answer through the fail-closed ref/chunk threshold.
    expect(decoded.counters.droppedRefs).toBe(0);
    expect(decoded.counters.wireBadChunk).toBe(0);
  });

  test("a mis-indexed intra-document relation is repaired to the real chunk", () => {
    const decoded = decodeCrossDoc({
      v: 1,
      e: [
        ["N1", "Line 4", "TransitLine", [], [0]],
        ["N2", "articulated concrete mattress", "Material", [], [0]],
      ],
      t: [["N1", "N2", "PART_OF", 0]],
    });
    expect(decoded.mode).toBe("wire");
    const relations = relationsOf(decoded);
    expect(relations).toHaveLength(1);
    expect(relations[0]?.chunks).toEqual([2]);
  });

  test("a genuine same-document pack preserves the old behavior", () => {
    const sameDocChunks = [COASTAL_DOC, CONSENSUS_DOC];
    const decoded = decodeExtractionWire(
      {
        v: 1,
        e: [["N1", "Raft consensus", "Concept", [], [1]]],
        t: [["N1", "N1", "PART_OF", 1]],
      },
      buildWireScaffold({
        scopeId: "scope:wave40b-same",
        chunks: sameDocChunks.map((content, index) => ({ id: `ev_${index}`, content })),
      }),
      { chunkTexts: sameDocChunks, isMultiDocument: false },
    );
    expect(decoded.mode).toBe("wire");
    expect(entityChunks(decoded, "Raft consensus")).toEqual([1]);
    // A same-document relation keeps the declared index untouched.
    expect(relationsOf(decoded)[0]?.chunks).toEqual([1]);
  });

  test("single-doc omitted `e[4]` keeps the grounded chunk over a miscited relation (P1-1)", () => {
    const sameDocChunks = [COASTAL_DOC, CONSENSUS_DOC];
    const decoded = decodeExtractionWire(
      {
        v: 1,
        e: [["N1", "Raft consensus", "Concept", []]],
        // The tuple miscites chunk 0, but the surface only lives in chunk 1.
        t: [["N1", "N1", "PART_OF", 0]],
      },
      buildWireScaffold({
        scopeId: "scope:wave40b-p1-1",
        chunks: sameDocChunks.map((content, index) => ({ id: `ev_${index}`, content })),
      }),
      { chunkTexts: sameDocChunks, isMultiDocument: false },
    );
    expect(entityChunks(decoded, "Raft consensus")).toEqual([1]);
    expect(entityChunks(decoded, "Raft consensus")).not.toContain(0);
  });

  test("a fabricated 5-slot quote credits no chunk (P1-2)", () => {
    const decoded = decodeCrossDoc({
      v: 1,
      e: [["N1", "Ghost Entity", "Concept", []]],
      c: [
        [
          "N1",
          "status",
          "Fabricated content.",
          "this quote never appears in any chunk",
          2,
        ],
      ],
    });
    expect(entityChunks(decoded, "Ghost Entity")).toEqual([]);
    expect(entityChunks(decoded, "Ghost Entity")).not.toContain(2);
    // Only provenance confirmation is guarded; the claim still reaches
    // `assertClaims`, which owns verbatim rejection.
    expect((decoded.payload.claims as unknown[]).length).toBe(1);
  });

  test("a miscited 5-slot quote credits the chunk that really contains it (P1-2)", () => {
    const decoded = decodeCrossDoc({
      v: 1,
      e: [["N1", "Phantom Pharma", "Organization", []]],
      c: [
        [
          "N1",
          "status",
          "The trial continues.",
          "The Raft consensus protocol tolerates a single failure across five replicas.",
          3,
        ],
      ],
    });
    // The quote is in the consensus chunk (1), not the cited pharma chunk (3).
    expect(entityChunks(decoded, "Phantom Pharma")).toEqual([1]);
    expect(entityChunks(decoded, "Phantom Pharma")).not.toContain(3);
  });

  test("short all-caps `US` never grounds on the lowercase word `us` (P2-2)", () => {
    const docs = [
      "The US federal reserve raised rates.",
      "The split between us grew wider.",
    ];
    expect(findGroundedChunkIndexes(["US"], docs)).toEqual([0]);
    expect(findGroundedChunkIndexes(["US"], ["The split between us grew wider."])).toEqual([]);
    // A dotted acronym variant still grounds.
    expect(findGroundedChunkIndexes(["US"], ["The U.S. fleet sailed."])).toEqual([0]);
    // Mixed-case/lowercase short names keep the case-insensitive match.
    expect(findGroundedChunkIndexes(["cr"], ["CR monitoring shows recovery."])).toEqual([0]);

    const decoded = decodeExtractionWire(
      { v: 1, e: [["N1", "US", "Organization", []]] },
      buildWireScaffold({
        scopeId: "scope:wave40b-us",
        chunks: docs.map((content, index) => ({ id: `ev_${index}`, content })),
      }),
      { chunkTexts: docs, isMultiDocument: false },
    );
    expect(entityChunks(decoded, "US")).toEqual([0]);
  });

  test("scaffold E refs and grounding survive regex-special names (P2-4)", () => {
    const chunk = "Sno*Drift rally costs $100 and uses C++ for (test) telemetry.";
    // The curated scaffold path indexes metacharacter names safely.
    const curated = [
      { id: "ent_sno", name: "Sno*Drift", kind: "Event" },
      { id: "ent_test", name: "(test)", kind: "Concept" },
    ];
    const curatedScaffold = buildWireScaffold({
      scopeId: "scope:wave40b-regex-curated",
      chunks: [{ id: "ev", content: chunk }],
      curated,
      mentionIndex: new Map([
        [
          0,
          curated.map((entity) => ({
            surface: entity.name,
            normalizedSurface: normalizeAutoEntityName(entity.name),
            mentionClass: "primary" as const,
            entityId: entity.id,
          })),
        ],
      ]),
    });
    expect(curatedScaffold.entries.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(["Sno*Drift", "(test)"]),
    );

    // A hand-built scaffold carries the four metacharacter surfaces as E refs;
    // expansion and grounding must not interpret `*`, `+`, `$`, `(` or `)` as
    // regex syntax.
    const entries: WireScaffoldEntry[] = [
      "Sno*Drift",
      "C++",
      "$100",
      "(test)",
    ].map((name, index) => ({
      ref: `E${index + 1}`,
      name,
      normalizedName: normalizeAutoEntityName(name),
      kind: "Concept",
      aliases: [],
      chunks: [0],
      sourceRank: 0,
      chunkCount: 1,
    }));
    const scaffold: WireScaffold = {
      scopeId: "scope:wave40b-regex",
      version: 1,
      entries,
      byRef: new Map(entries.map((entry) => [entry.ref, entry])),
    };
    const decoded = decodeExtractionWire(
      { v: 1, t: [["E1", "E2", "PART_OF", 0]] },
      scaffold,
      { chunkTexts: [chunk], isMultiDocument: true },
    );
    expect(decoded.mode).toBe("wire");
    expect(relationsOf(decoded)).toHaveLength(1);
    expect(findGroundedChunkIndexes(["Sno*Drift", "C++", "$100", "(test)"], [chunk])).toEqual([
      0,
    ]);
  });
});

/* ------------------------------------- 3. end-to-end worker provenance */

const engines: CortexEngine[] = [];

afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

function setup(): {
  engine: CortexEngine;
  human: PrincipalKeypair;
  agent: PrincipalKeypair;
  scopeId: string;
} {
  const engine = new CortexEngine();
  engines.push(engine);
  const human = generateKeypair("human:wave40b", "human");
  const agent = generateKeypair("agent:wave40b", "agent", "machine-1", "human:wave40b");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  return { engine, human, agent, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

interface MockCall {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
}

function mockLlm(handle: (call: MockCall) => unknown): CompilerLlmClient {
  return {
    model: "mock-wave40b-v1",
    endpointLabel: "mock://wave40b",
    async completeJson(systemPrompt, userPrompt, maxTokens) {
      const call = { systemPrompt, userPrompt, maxTokens: maxTokens ?? 0 };
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return {
          json: { title: "Wave 40B cluster", summary: "A cluster summary." },
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
      return { json: handle(call), usage: { inputTokens: 30, outputTokens: 10 } };
    },
  };
}

async function recordCrossDomainDocs(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
): Promise<{ coastal: string; consensus: string; transit: string; pharma: string }> {
  const record = async (content: string, sourceUri: string): Promise<string> => {
    const evidence = await engine.recordEvidence({ scopeId, content, sourceUri }, human);
    return evidence.id;
  };
  return {
    coastal: await record(COASTAL_DOC, "https://docs.example.com/coastal-wetland.md"),
    consensus: await record(CONSENSUS_DOC, "https://docs.example.com/raft-consensus.md"),
    transit: await record(TRANSIT_DOC, "https://docs.example.com/transit-line-4.md"),
    pharma: await record(PHARMA_DOC, "https://docs.example.com/velmociclib.md"),
  };
}

interface WorkerOptions {
  engine: CortexEngine;
  agent: PrincipalKeypair;
  scopeId: string;
  llm: CompilerLlmClient;
}

async function runWorker(options: WorkerOptions) {
  return new GraphEnrichmentWorker({
    engine: options.engine,
    signer: options.agent,
    llm: options.llm,
    scopeId: options.scopeId,
    concurrency: 1,
    // The cross-document proof is about extraction writes, not the zero-LLM
    // bridge phases.
    claimAlgebra: false,
    joinKeys: false,
    deterministicValueClaims: false,
  }).run();
}

function entityRow(
  engine: CortexEngine,
  scopeId: string,
  name: string,
): { id: string; evidenceIds: string[] } | undefined {
  const row = engine.db
    .prepare(
      `SELECT id, source_evidence_ids_json FROM entities
        WHERE scope_id = ? AND normalized_name = ?`,
    )
    .get<{ id: string; source_evidence_ids_json: string | null }>(
      scopeId,
      normalizeAutoEntityName(name),
    );
  if (!row) return undefined;
  return {
    id: row.id,
    evidenceIds: row.source_evidence_ids_json === null
      ? []
      : (JSON.parse(row.source_evidence_ids_json) as string[]),
  };
}

function evidenceLinks(engine: CortexEngine, scopeId: string, entityId: string): string[] {
  const rows = engine.db
    .prepare(
      `SELECT DISTINCT subject_id AS evidence_id FROM entity_links
        WHERE scope_id = ? AND entity_id = ? AND subject_type = 'evidence'`,
    )
    .all<{ evidence_id: string }>(scopeId, entityId);
  return rows.map((row) => row.evidence_id).sort();
}

function relationBetween(
  engine: CortexEngine,
  scopeId: string,
  sourceId: string,
  targetId: string,
  predicate?: string,
): { predicate: string; evidenceIds: string[] } | undefined {
  const row =
    predicate === undefined
      ? engine.db
          .prepare(
            `SELECT predicate, source_evidence_ids_json FROM relations
              WHERE scope_id = ? AND from_entity_id = ? AND to_entity_id = ?`,
          )
          .get<{ predicate: string; source_evidence_ids_json: string | null }>(
            scopeId,
            sourceId,
            targetId,
          )
      : engine.db
          .prepare(
            `SELECT predicate, source_evidence_ids_json FROM relations
              WHERE scope_id = ? AND from_entity_id = ? AND to_entity_id = ? AND predicate = ?`,
          )
          .get<{ predicate: string; source_evidence_ids_json: string | null }>(
            scopeId,
            sourceId,
            targetId,
            predicate,
          );
  if (!row) return undefined;
  return {
    predicate: row.predicate,
    evidenceIds: row.source_evidence_ids_json === null
      ? []
      : (JSON.parse(row.source_evidence_ids_json) as string[]),
  };
}

const WIRE_ANSWER = {
  v: 1,
  e: [
    // Omitted chunk slot: must ground to the coastal document only.
    ["N1", "managed wetland", "Concept", []],
    // Blanket declaration: must trim to the consensus document only.
    ["N2", "Raft consensus", "Concept", [], [0, 1, 2, 3]],
    ["N3", "Velmociclib", "Drug", []],
    ["N4", "Line 4", "TransitLine", [], [3]],
    ["N5", "articulated concrete mattress", "Material", [], [3]],
  ],
  t: [
    // Genuine intra-document relation.
    ["N4", "N5", "PART_OF", 3],
    // Hallucinated cross-document relation: Line 4 (transit) → Raft consensus.
    ["N4", "N2", "PART_OF", 3],
    // Mis-indexed genuine relation: both endpoints are in the transit chunk.
    ["N4", "N5", "LOCATED_IN", 0],
  ],
  c: [
    [
      "N3",
      "targets",
      "Velmociclib inhibits the kinase",
      "Velmociclib inhibits the kinase",
      3,
    ],
  ],
};

describe("Wave 40B — GraphEnrichmentWorker ground truth", () => {
  test("a wire answer keeps every entity and relation inside its own document", async () => {
    const { engine, human, agent, scopeId } = setup();
    const docs = await recordCrossDomainDocs(engine, human, scopeId);
    const result = await runWorker({
      engine,
      agent,
      scopeId,
      llm: mockLlm(() => WIRE_ANSWER),
    });

    expect(result.efficiency?.wireAnswers).toBe(1);
    expect(result.efficiency?.wireRejected).toBe(0);

    // Entity evidence: exactly one document each, never the other three.
    expect(entityRow(engine, scopeId, "managed wetland")?.evidenceIds).toEqual([docs.coastal]);
    expect(entityRow(engine, scopeId, "Raft consensus")?.evidenceIds).toEqual([docs.consensus]);
    expect(entityRow(engine, scopeId, "Velmociclib")?.evidenceIds).toEqual([docs.pharma]);
    expect(entityRow(engine, scopeId, "Line 4")?.evidenceIds).toEqual([docs.transit]);
    expect(entityRow(engine, scopeId, "articulated concrete mattress")?.evidenceIds).toEqual([
      docs.transit,
    ]);

    // entity_links must tell the same story (this is what retrieval walks).
    for (const [name, evidenceId] of [
      ["managed wetland", docs.coastal],
      ["Raft consensus", docs.consensus],
      ["Velmociclib", docs.pharma],
      ["Line 4", docs.transit],
      ["articulated concrete mattress", docs.transit],
    ] as const) {
      const row = entityRow(engine, scopeId, name);
      expect(row).toBeDefined();
      expect(evidenceLinks(engine, scopeId, row?.id ?? "")).toEqual([evidenceId]);
    }

    // The genuine relation survives with the transit document only.
    const line4 = entityRow(engine, scopeId, "Line 4");
    const mattress = entityRow(engine, scopeId, "articulated concrete mattress");
    const raft = entityRow(engine, scopeId, "Raft consensus");
    const partOf = relationBetween(
      engine,
      scopeId,
      line4?.id ?? "",
      mattress?.id ?? "",
      "PART_OF",
    );
    expect(partOf?.predicate).toBe("PART_OF");
    expect(partOf?.evidenceIds).toEqual([docs.transit]);
    // Repaired relation points at chunk 3 as well.
    const connects = engine.db
      .prepare(
        `SELECT source_evidence_ids_json FROM relations
          WHERE scope_id = ? AND from_entity_id = ? AND to_entity_id = ? AND predicate = 'LOCATED_IN'`,
      )
      .get<{ source_evidence_ids_json: string | null }>(
        scopeId,
        line4?.id ?? "",
        mattress?.id ?? "",
      );
    expect(
      !connects || connects.source_evidence_ids_json === null
        ? []
        : (JSON.parse(connects.source_evidence_ids_json) as string[]),
    ).toEqual([docs.transit]);

    // The hallucinated Line 4 → Raft consensus edge is not persisted.
    expect(relationBetween(engine, scopeId, line4?.id ?? "", raft?.id ?? "")).toBeUndefined();

    // The verbatim-quote belief keeps exact provenance.
    const belief = engine.db
      .prepare(
        `SELECT id, content FROM beliefs
          WHERE scope_id = ? AND claim_key = 'velmociclib#targets'`,
      )
      .get<{ id: string; content: string }>(scopeId);
    expect(belief?.content).toContain("Velmociclib inhibits the kinase");
    const derived = engine.db
      .prepare(
        `SELECT parent_id AS evidence_id FROM derivations
          WHERE child_id = ? AND parent_type = 'evidence' ORDER BY parent_id`,
      )
      .all<{ evidence_id: string }>(belief?.id ?? "")
      .map((row) => row.evidence_id);
    expect(derived).toEqual([docs.pharma]);
  }, 30_000);

  test("a legacy answer gets the same cross-document grounding", async () => {
    const { engine, human, agent, scopeId } = setup();
    const docs = await recordCrossDomainDocs(engine, human, scopeId);
    const result = await runWorker({
      engine,
      agent,
      scopeId,
      llm: mockLlm(() => ({
        entities: [
          { name: "managed wetland", type: "Concept", aliases: [], chunks: [] },
          { name: "Raft consensus", type: "Concept", aliases: [], chunks: [0, 1, 2, 3] },
          { name: "Velmociclib", type: "Drug", aliases: [], chunks: [] },
          { name: "Line 4", type: "TransitLine", aliases: [], chunks: [3] },
          {
            name: "articulated concrete mattress",
            type: "Material",
            aliases: [],
            chunks: [3],
          },
        ],
        relations: [
          {
            source: "Line 4",
            target: "articulated concrete mattress",
            predicate: "PART_OF",
            chunks: [3],
          },
          // Hallucinated cross-document relation: transit → consensus.
          {
            source: "Line 4",
            target: "Raft consensus",
            predicate: "DEPENDS_ON",
            chunks: [],
          },
          // Hallucinated cross-document relation: coastal → pharma.
          {
            source: "managed wetland",
            target: "Velmociclib",
            predicate: "PART_OF",
            chunks: [0],
          },
        ],
        claims: [
          {
            claimKey: "line_4#corridor",
            kind: "fact",
            content: "Line 4 is rebuilt with an articulated concrete mattress.",
            quote: "Line 4 of the transit corridor is rebuilt with an articulated concrete mattress.",
            chunk: 3,
          },
        ],
      })),
    });

    expect(result.efficiency?.legacyAnswers).toBe(1);

    expect(entityRow(engine, scopeId, "managed wetland")?.evidenceIds).toEqual([docs.coastal]);
    expect(entityRow(engine, scopeId, "Raft consensus")?.evidenceIds).toEqual([docs.consensus]);
    expect(entityRow(engine, scopeId, "Velmociclib")?.evidenceIds).toEqual([docs.pharma]);

    const wetland = entityRow(engine, scopeId, "managed wetland");
    const velmociclib = entityRow(engine, scopeId, "Velmociclib");
    const line4 = entityRow(engine, scopeId, "Line 4");
    const raft = entityRow(engine, scopeId, "Raft consensus");
    const mattress = entityRow(engine, scopeId, "articulated concrete mattress");

    expect(evidenceLinks(engine, scopeId, wetland?.id ?? "")).toEqual([docs.coastal]);
    expect(evidenceLinks(engine, scopeId, velmociclib?.id ?? "")).toEqual([docs.pharma]);
    expect(evidenceLinks(engine, scopeId, raft?.id ?? "")).toEqual([docs.consensus]);

    expect(
      relationBetween(engine, scopeId, line4?.id ?? "", mattress?.id ?? "", "PART_OF")
        ?.evidenceIds,
    ).toEqual([docs.transit]);
    expect(relationBetween(engine, scopeId, line4?.id ?? "", raft?.id ?? "")).toBeUndefined();
    expect(
      relationBetween(engine, scopeId, wetland?.id ?? "", velmociclib?.id ?? ""),
    ).toBeUndefined();

    const belief = engine.db
      .prepare(
        `SELECT id FROM beliefs
          WHERE scope_id = ? AND claim_key = 'line_4#corridor'`,
      )
      .get<{ id: string }>(scopeId);
    expect(typeof belief?.id).toBe("string");
    const derived = engine.db
      .prepare(
        `SELECT parent_id AS evidence_id FROM derivations
          WHERE child_id = ? AND parent_type = 'evidence' ORDER BY parent_id`,
      )
      .all<{ evidence_id: string }>(belief?.id ?? "")
      .map((row) => row.evidence_id);
    expect(derived).toEqual([docs.transit]);
  }, 30_000);
});
