/**
 * Wave 34 slice 34-3 — LLM ingestion efficiency and graph-density recovery.
 *
 * The proofs are hermetic (in-memory SQLite, scripted model, zero network):
 *
 *  1. **Dynamic output budget.** `extractionOutputTokenBudget` scales with the
 *     fenced pack (`min(8,192, max(1,536, 768 + 420·chunks))`), and the worker
 *     really sends that budget: a 12-chunk pack asks for 5,808 tokens instead of
 *     the fixed 4,096 that truncated its JSON.
 *  2. **Truncated-JSON salvage.** `salvageTruncatedExtractionJson` recovers the
 *     complete entities/relations/claims of a completion cut mid-element, and a
 *     transport that exposes raw text is salvaged in place: the recovered items
 *     are written, chunks with zero attribution are retried on their own, and
 *     every salvaged claim still passes exact-quote verification.
 *  3. **Batch-wide verbatim re-attribution.** A claim that cites the wrong chunk
 *     index but quotes a real chunk verbatim is re-attributed to that chunk (and
 *     its `derivedFrom` names it); a quote no chunk contains is still rejected.
 *  4. **True per-chunk yield.** `enrichment_state` records each chunk's own
 *     entity/relation/belief counts instead of stamping the pack total on every
 *     chunk, so a zero-yield chunk is auditable.
 *  5. **Coherent cross-document packing.** Single-chunk documents are clustered
 *     by shared Auto-KG entities and packed four per call (`7,500` chars), so
 *     each document gets ~1,000+ output tokens instead of ~340.
 *  6. **Grounded community summaries.** The deterministic footer names the top
 *     member entities and key predicates the prose omitted, stays ≤ 600 chars,
 *     and never duplicates a name the prose already carries.
 *  7. **Scaled endpoint alignment.** `endpointAlignmentLinkBudget` grows with
 *     the active corpus (240 → 2·chunks → 2,400) instead of a hard 240.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  type CompilerLlmClient,
} from "../src/index.ts";
import {
  clusterCoherentChunks,
  endpointAlignmentLinkBudget,
  extractionOutputTokenBudget,
  extractionRawTextFromError,
  groundCommunitySummary,
  salvageTruncatedExtractionJson,
  type RawExtractionLlm,
} from "../src/enricher.ts";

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
  const human = generateKeypair("human:wave34", "human");
  const agent = generateKeypair("agent:wave34", "agent", "machine-1", "human:wave34");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  return { engine, human, agent, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

interface MockCall {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
}

/** Scripted extraction model; community prompts get a fixed answer. */
function mockLlm(handle: (call: MockCall) => unknown): {
  client: CompilerLlmClient;
  calls: MockCall[];
} {
  const calls: MockCall[] = [];
  const client: CompilerLlmClient = {
    model: "mock-wave34-v1",
    endpointLabel: "mock://wave34",
    async completeJson(systemPrompt, userPrompt, maxTokens) {
      const call = { systemPrompt, userPrompt, maxTokens: maxTokens ?? 0 };
      calls.push(call);
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return {
          json: { title: "Wave 34 cluster", summary: "A cluster summary for the Wave 34 proofs." },
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
      return { json: handle(call), usage: { inputTokens: 30, outputTokens: 10 } };
    },
  };
  return { client, calls };
}

/**
 * Transport with the optional raw-text capability: every extraction call is
 * recorded and its raw text comes from `handle`, so a truncated completion can
 * be salvaged instead of retried from scratch.
 */
function rawLlm(handle: (call: MockCall) => string): {
  client: CompilerLlmClient & RawExtractionLlm;
  calls: MockCall[];
} {
  const calls: MockCall[] = [];
  const client: CompilerLlmClient & RawExtractionLlm = {
    model: "mock-wave34-raw-v1",
    endpointLabel: "mock://wave34-raw",
    async completeJson(systemPrompt, userPrompt, maxTokens) {
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return {
          json: { title: "Wave 34 cluster", summary: "A cluster summary." },
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
      throw new Error("completeJson must not be used when completeJsonText exists");
    },
    async completeJsonText(systemPrompt, userPrompt, maxTokens) {
      const call = { systemPrompt, userPrompt, maxTokens: maxTokens ?? 0 };
      calls.push(call);
      return { text: handle(call), usage: { inputTokens: 20, outputTokens: 10 } };
    },
  };
  return { client, calls };
}

const DOC_SOURCE = "https://docs.example.com/w34-aurora-runbook.md";

/** One ~600-char chunk with a unique zero-padded `value V00` token. */
function chunkText(index: number): string {
  const pad = String(index).padStart(2, "0");
  const filler =
    "The platform team records each ledger entry with its version, owner and rollout status in the shared runbook. ";
  let text = `Chunk ${pad} of the Aurora Ledger runbook. `;
  while (text.length < 540) text += filler;
  text += `The recorded reference is value V${pad} for this entry.`;
  return text;
}

/** Fenced chunk blocks a prompt actually carries. */
function fencedChunks(userPrompt: string): Array<{ index: number; text: string }> {
  return [...userPrompt.matchAll(/<<<CORTEX_CHUNK_(\d+)(?:[^>]*)?>>>\n([\s\S]*?)\n<<<END_CHUNK_\d+>>>/g)].map(
    (match) => ({ index: Number(match[1]), text: match[2] ?? "" }),
  );
}

async function recordSameDocChunks(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
  count: number,
): Promise<string[]> {
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const evidence = await engine.recordEvidence(
      { scopeId, content: chunkText(index), sourceUri: DOC_SOURCE },
      human,
    );
    ids.push(evidence.id);
  }
  return ids;
}

function enrichmentRow(
  engine: CortexEngine,
  evidenceId: string,
): {
  entities_extracted: number;
  relations_extracted: number;
  beliefs_extracted: number;
} | null {
  return (
    engine.db
      .prepare(
        `SELECT entities_extracted, relations_extracted, beliefs_extracted
         FROM enrichment_state WHERE evidence_id = ?`,
      )
      .get<{ entities_extracted: number; relations_extracted: number; beliefs_extracted: number }>(
        evidenceId,
      ) ?? null
  );
}

/** Claim payload for one chunk index, with a verbatim `value Vnn` quote. */
function claimFor(index: number, chunkIndex = index): Record<string, unknown> {
  const pad = String(index).padStart(2, "0");
  const quote = `value V${pad}`;
  return {
    claimKey: `aurora_ledger#reference_${pad}`,
    kind: "fact",
    content: `The Aurora Ledger records reference ${quote}.`,
    quote,
    chunk: chunkIndex,
  };
}

/* --------------------------------------------- 1. dynamic output token budget */

describe("Wave 34 — dynamic extraction output budget", () => {
  test("scales linearly between a 1,536 floor and an 8,192 ceiling", () => {
    expect(extractionOutputTokenBudget(0)).toBe(1_536);
    expect(extractionOutputTokenBudget(1)).toBe(1_536);
    expect(extractionOutputTokenBudget(2)).toBe(1_608);
    expect(extractionOutputTokenBudget(4)).toBe(2_448);
    expect(extractionOutputTokenBudget(8)).toBe(4_128);
    expect(extractionOutputTokenBudget(12)).toBe(5_808);
    expect(extractionOutputTokenBudget(18)).toBe(8_192);
    expect(extractionOutputTokenBudget(24)).toBe(8_192);
    expect(extractionOutputTokenBudget(Number.NaN)).toBe(1_536);
  });

  test("the worker sends the scaled budget instead of a fixed 4,096", async () => {
    const { engine, human, agent, scopeId } = setup();
    await recordSameDocChunks(engine, human, scopeId, 12);
    const llm = mockLlm(() => ({ entities: [], relations: [], claims: [] }));

    await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    const extraction = llm.calls.filter(
      (call) => call.systemPrompt !== COMMUNITY_SUMMARY_SYSTEM_PROMPT,
    );
    expect(extraction).toHaveLength(1);
    expect(fencedChunks(extraction[0]?.userPrompt ?? "")).toHaveLength(12);
    expect(extraction[0]?.maxTokens).toBe(5_808);
  }, 30_000);
});

/* --------------------------------------------- 2. truncated-JSON salvage parser */

describe("Wave 34 — salvageTruncatedExtractionJson", () => {
  test("recovers the complete items of a completion cut mid-element", () => {
    const truncated =
      '{"entities":[{"name":"Aurora Ledger","type":"Technology","chunks":[0]},' +
      '{"name":"Fleet Gateway","type":"Product","chunks":[1]}],' +
      '"relations":[{"source":"Aurora Ledger","target":"Fleet Gateway","predicate":"PART_OF","chunks":[0,1]}],' +
      '"claims":[{"claimKey":"aurora_ledger#reference_00","kind":"fact","content":"c0",' +
      '"quote":"value V00","chunk":0},' +
      '{"claimKey":"aurora_ledger#reference_01","kind":"fact","content":"c1",' +
      '"quote":"value V01","chunk":1},' +
      '{"claimKey":"aurora_ledger#reference_02","kind":"fact","cont';

    const salvaged = salvageTruncatedExtractionJson(truncated);
    expect(salvaged).not.toBeNull();
    const entities = salvaged?.entities as unknown[];
    const relations = salvaged?.relations as unknown[];
    const claims = salvaged?.claims as unknown[];
    expect(entities).toHaveLength(2);
    expect(relations).toHaveLength(1);
    // The third claim is half-written, so exactly the two complete ones survive.
    expect(claims).toHaveLength(2);
    expect((claims[1] as { quote: string }).quote).toBe("value V01");
  });

  test("returns null when nothing complete survived (the caller bisects)", () => {
    expect(salvageTruncatedExtractionJson("")).toBeNull();
    expect(salvageTruncatedExtractionJson("not json at all")).toBeNull();
    expect(salvageTruncatedExtractionJson('{"entities":[{"name":"Aurora')).toBeNull();
    expect(salvageTruncatedExtractionJson('{"entities":[],"relations":[],"claims":[]}')).toBeNull();
  });

  test("strips thinking blocks and fences, and is deterministic", () => {
    const raw =
      "<think>planning the extraction for a while</think>\n```json\n" +
      '{"entities":[{"name":"Aurora Ledger","type":"Technology","chunks":[0]}],"claims":[{"claimKey":"a#b"' +
      "\n```";
    const first = salvageTruncatedExtractionJson(raw);
    const second = salvageTruncatedExtractionJson(raw);
    expect(first).toEqual(second);
    expect((first?.entities as unknown[]).length).toBe(1);
    expect((first?.claims as unknown[]).length).toBe(0);
  });

  test("never salvages a non-object array element", () => {
    const salvaged = salvageTruncatedExtractionJson(
      '{"entities":["junk",{"name":"Aurora Ledger","chunks":[0]}],"claims":[42,{"claimKey":"a#b","quote":"q","chunk":0}',
    );
    expect((salvaged?.entities as unknown[]).length).toBe(1);
    expect((salvaged?.claims as unknown[]).length).toBe(1);
  });

  test("reads the raw text a structured-JSON error carries", () => {
    expect(
      extractionRawTextFromError({
        code: "llm.invalid_json",
        details: { preview: '{"entities":[', raw: '{"entities":[{"name":"Aurora Ledger"}]}' },
      }),
    ).toBe('{"entities":[{"name":"Aurora Ledger"}]}');
    expect(extractionRawTextFromError({ details: {} })).toBeUndefined();
    expect(extractionRawTextFromError(new Error("plain"))).toBeUndefined();
  });
});

/* ------------------------------------ 3. worker-level salvage and attribution */

describe("Wave 34 — worker salvage, re-attribution and per-chunk yield", () => {
  test("salvages a truncated pack, retries the unattributed chunks, and keeps provenance exact", async () => {
    const { engine, human, agent, scopeId } = setup();
    const evidenceIds = await recordSameDocChunks(engine, human, scopeId, 4);

    const truncated =
      '{"entities":[{"name":"Aurora Ledger","type":"Technology","chunks":[0]}],"relations":[],"claims":[' +
      '{"claimKey":"aurora_ledger#reference_00","kind":"fact","content":"The Aurora Ledger records reference value V00.","quote":"value V00","chunk":0},' +
      '{"claimKey":"aurora_ledger#reference_01","kind":"fact","content":"The Aurora Ledger records reference value V01.","quote":"value V01","chunk":1},' +
      '{"claimKey":"aurora_ledger#reference_02","kind":"fact","content":"The Aurora Ledger records reference';

    let call = 0;
    const llm = rawLlm(({ userPrompt }) => {
      call += 1;
      if (call === 1) {
        expect(fencedChunks(userPrompt)).toHaveLength(4);
        return truncated;
      }
      // The attribution retry only carries the two chunks the salvage missed.
      const chunks = fencedChunks(userPrompt);
      expect(chunks.length).toBe(2);
      const claims = chunks.map((chunk) => {
        const match = /value V(\d+)/.exec(chunk.text);
        const index = Number(match?.[1] ?? "0");
        return claimFor(index, chunk.index);
      });
      return JSON.stringify({
        entities: [{ name: "Aurora Ledger", type: "Technology", chunks: chunks.map((c) => c.index) }],
        relations: [],
        claims,
      });
    });

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    expect(llm.calls).toHaveLength(2);
    expect(result.failedChunks).toBe(0);
    expect(result.processedChunks).toBe(4);
    expect(result.phaseCalls?.salvaged).toBe(1);
    expect(result.phaseCalls?.bisections).toBe(1);
    expect(result.phaseCalls?.extract).toBe(2);

    // Every chunk is enriched and each row carries its own belief count.
    for (const index of [0, 1, 2, 3]) {
      const row = enrichmentRow(engine, evidenceIds[index]!);
      expect(row).not.toBeNull();
      expect(row?.beliefs_extracted).toBe(1);
    }

    // Four verbatim beliefs, each derived from its own chunk.
    const facts = engine.listBeliefs(scopeId).filter((belief) => belief.kind === "fact");
    expect(facts).toHaveLength(4);
    for (const index of [0, 1, 2, 3]) {
      const quote = `value V${String(index).padStart(2, "0")}`;
      const belief = facts.find((candidate) => {
        const quotes = candidate.metadata?.quotes;
        return Array.isArray(quotes) && quotes.length === 1 && quotes[0] === quote;
      });
      expect(belief).toBeDefined();
      if (belief === undefined) continue;
      const parents = engine.db
        .prepare(`SELECT parent_id FROM derivations WHERE child_id = ?`)
        .all<{ parent_id: string }>(belief.id)
        .map((row) => row.parent_id);
      expect(parents).toEqual([evidenceIds[index]!]);
    }
  }, 30_000);

  test("re-attributes a mis-indexed verbatim quote and still rejects a non-verbatim one", async () => {
    const { engine, human, agent, scopeId } = setup();
    const evidenceIds = await recordSameDocChunks(engine, human, scopeId, 4);

    const llm = mockLlm(() => ({
      entities: [{ name: "Aurora Ledger", type: "Technology", chunks: [0, 1, 2, 3] }],
      relations: [],
      claims: [
        // Explicitly cites chunk 0 but quotes chunk 3 verbatim.
        {
          claimKey: "aurora_ledger#reference_03",
          kind: "fact",
          content: "The Aurora Ledger records reference value V03.",
          quote: "value V03",
          chunk: 0,
        },
        // No chunk carries this quote: it must still be rejected.
        {
          claimKey: "aurora_ledger#fabricated",
          kind: "fact",
          content: "The Aurora Ledger records a fabricated value.",
          quote: "a fabricated value that no chunk contains",
          chunk: 1,
        },
      ],
    }));

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    expect(result.failedChunks).toBe(0);
    const facts = engine.listBeliefs(scopeId).filter((belief) => belief.kind === "fact");
    expect(facts).toHaveLength(1);
    const belief = facts[0]!;
    expect(belief.metadata?.quotes).toEqual(["value V03"]);
    const parents = engine.db
      .prepare(`SELECT parent_id FROM derivations WHERE child_id = ?`)
      .all<{ parent_id: string }>(belief.id)
      .map((row) => row.parent_id);
    expect(parents).toEqual([evidenceIds[3]!]);
    expect(enrichmentRow(engine, evidenceIds[3]!)?.beliefs_extracted).toBe(1);
    expect(enrichmentRow(engine, evidenceIds[0]!)?.beliefs_extracted).toBe(0);
  }, 30_000);

  test("records each chunk's own entity / relation / belief counts", async () => {
    const { engine, human, agent, scopeId } = setup();
    const evidenceIds = await recordSameDocChunks(engine, human, scopeId, 3);

    const llm = mockLlm(() => ({
      entities: [{ name: "Aurora Ledger", type: "Technology", chunks: [0] }],
      relations: [
        { source: "Aurora Ledger", target: "Fleet Gateway", predicate: "PART_OF", chunks: [1] },
      ],
      claims: [claimFor(2, 2)],
    }));

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    expect(result.processedChunks).toBe(3);
    expect(result.entitiesUpserted).toBe(1);
    expect(result.relationsUpserted).toBe(1);
    expect(result.beliefsAsserted).toBe(1);

    // The pack total is 1/1/1; each chunk records only what it contributed.
    expect(enrichmentRow(engine, evidenceIds[0]!)).toEqual({
      entities_extracted: 1,
      relations_extracted: 0,
      beliefs_extracted: 0,
    });
    expect(enrichmentRow(engine, evidenceIds[1]!)).toEqual({
      entities_extracted: 0,
      relations_extracted: 1,
      beliefs_extracted: 0,
    });
    expect(enrichmentRow(engine, evidenceIds[2]!)).toEqual({
      entities_extracted: 0,
      relations_extracted: 0,
      beliefs_extracted: 1,
    });
  }, 30_000);
});

/* ------------------------------------------ 4. coherent cross-document packing */

describe("Wave 34 — coherent cross-document packing", () => {
  const TOPICS = ["Aurora Ledger", "Borealis Gateway", "Cinder Relay"];

  function topicDocText(topicIndex: number, docIndex: number): string {
    const topic = TOPICS[topicIndex]!;
    let text = `${topic} runbook section ${docIndex}. The ${topic} team records every ledger entry with its version and owner. `;
    while (text.length < 380) {
      text += `Operators of the ${topic} check the rollout status and the audit trail before release. `;
    }
    text += `Recorded marker ${topic.replace(/\s+/g, "-").toLowerCase()}-${docIndex}.`;
    return text;
  }

  test("clusterCoherentChunks packs at most four coherent documents per pack", () => {
    // Interleaved input order: cohesion, not adjacency, must decide the packs.
    const chunks: Array<{ id: string; content: string; topic: number }> = [];
    for (let docIndex = 0; docIndex < 4; docIndex += 1) {
      for (let topicIndex = 0; topicIndex < 3; topicIndex += 1) {
        chunks.push({
          id: `doc-${topicIndex}-${docIndex}`,
          content: topicDocText(topicIndex, docIndex),
          topic: topicIndex,
        });
      }
    }

    const packs = clusterCoherentChunks(chunks);
    expect(packs).toHaveLength(3);
    for (const pack of packs) {
      expect(pack.length).toBeLessThanOrEqual(4);
      const topics = new Set(pack.map((chunk) => chunk.topic));
      // Four documents of the same topic, never a random mix.
      expect(topics.size).toBe(1);
    }
    // Deterministic: the same input yields the same packs.
    expect(clusterCoherentChunks(chunks)).toEqual(packs);
  });

  test("a 12-document corpus packs into three coherent calls, not one random one", async () => {
    const { engine, human, agent, scopeId } = setup();
    for (let docIndex = 0; docIndex < 4; docIndex += 1) {
      for (let topicIndex = 0; topicIndex < 3; topicIndex += 1) {
        await engine.recordEvidence(
          {
            scopeId,
            content: topicDocText(topicIndex, docIndex),
            sourceUri: `https://docs.example.com/w34/${TOPICS[topicIndex]!.replace(/\s+/g, "-").toLowerCase()}-${docIndex}.md`,
          },
          human,
        );
      }
    }

    const llm = mockLlm(() => ({ entities: [], relations: [], claims: [] }));
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    const extraction = llm.calls.filter(
      (call) => call.systemPrompt !== COMMUNITY_SUMMARY_SYSTEM_PROMPT,
    );
    expect(extraction).toHaveLength(3);
    for (const call of extraction) {
      const chunks = fencedChunks(call.userPrompt);
      expect(chunks).toHaveLength(4);
      expect(call.userPrompt).toContain("source: (multiple documents)");
      const topics = new Set(
        chunks.map((chunk) => TOPICS.find((topic) => chunk.text.startsWith(`${topic} runbook`))),
      );
      expect(topics.size).toBe(1);
      expect([...topics][0]).toBeDefined();
      // A four-chunk pack is far below the cross-document character ceiling.
      expect(chunks.reduce((sum, chunk) => sum + chunk.text.length, 0)).toBeLessThanOrEqual(7_500);
    }
    expect(result.processedChunks).toBe(12);
    expect(result.failedChunks).toBe(0);
  }, 30_000);

  test("maxCrossDocChunks lowers (never raises past the ceiling) the cross-doc pack", async () => {
    const { engine, human, agent, scopeId } = setup();
    for (let docIndex = 0; docIndex < 3; docIndex += 1) {
      await engine.recordEvidence(
        {
          scopeId,
          content: topicDocText(docIndex % 3, docIndex),
          sourceUri: `https://docs.example.com/w34/opt-${docIndex}.md`,
        },
        human,
      );
    }
    const llm = mockLlm(() => ({ entities: [], relations: [], claims: [] }));
    await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      maxCrossDocChunks: 2,
    }).run();
    const extraction = llm.calls.filter(
      (call) => call.systemPrompt !== COMMUNITY_SUMMARY_SYSTEM_PROMPT,
    );
    for (const call of extraction) {
      expect(fencedChunks(call.userPrompt).length).toBeLessThanOrEqual(2);
    }
  }, 30_000);
});

/* ------------------------------------- 5. grounded community summary footer */

describe("Wave 34 — grounded community summaries", () => {
  test("appends only the member entities and predicates the prose omitted", () => {
    const grounded = groundCommunitySummary({
      summary: "Museum operations and exhibition planning.",
      entityNames: ["Museum of Crypto Art", "MOCA", "Kollektiv Cologne"],
      predicates: ["MEMBER_OF", "PART_OF"],
    });
    expect(grounded).toContain("Museum of Crypto Art");
    expect(grounded).toContain("Kollektiv Cologne");
    expect(grounded).toContain("Key entities:");
    expect(grounded).toContain("Relations: MEMBER_OF, PART_OF");
    expect(grounded.length).toBeLessThanOrEqual(600);
    // The prose is preserved, not replaced.
    expect(grounded.startsWith("Museum operations and exhibition planning.")).toBe(true);
  });

  test("never duplicates a name or predicate the prose already carries", () => {
    const grounded = groundCommunitySummary({
      summary: "Museum of Crypto Art is a MEMBER_OF the digital art network.",
      entityNames: ["Museum of Crypto Art"],
      predicates: ["MEMBER_OF"],
    });
    expect(grounded).toBe("Museum of Crypto Art is a MEMBER_OF the digital art network.");
  });

  test("caps the whole summary at 600 characters from in-scope member evidence", () => {
    const grounded = groundCommunitySummary({
      summary: "Long prose ".repeat(200),
      entityNames: ["Museum of Crypto Art", "Kollektiv Cologne"],
      predicates: ["MEMBER_OF"],
      maxChars: 600,
    });
    expect(grounded.length).toBeLessThanOrEqual(600);
    expect(grounded).toContain("Key entities: Museum of Crypto Art, Kollektiv Cologne");
    expect(grounded).toContain("Relations: MEMBER_OF");
  });

  test("the stored community summary carries the grounded footer", async () => {
    const { engine, human, agent, scopeId } = setup();
    const alpha = await engine.recordEvidence(
      {
        scopeId,
        content:
          "Museum of Crypto Art operations note. The founding year was 2020 and the curator roster is reviewed each season.",
        sourceUri: "https://docs.example.com/w34/community-alpha.md",
      },
      human,
    );
    const beta = await engine.recordEvidence(
      {
        scopeId,
        content:
          "Museum of Crypto Art operations note. The exhibition schedule and the preservation budget were reviewed by the board.",
        sourceUri: "https://docs.example.com/w34/community-beta.md",
      },
      human,
    );
    expect(alpha.id).not.toBe(beta.id);

    const llm = mockLlm(({ userPrompt }) => ({
      // The prose deliberately omits every member entity name.
      entities: userPrompt.includes("Museum")
        ? [{ name: "Museum of Crypto Art", type: "Organization", chunks: fencedChunks(userPrompt).map((chunk) => chunk.index) }]
        : [],
      relations: [
        { source: "Museum of Crypto Art", target: "Digital Art Network", predicate: "MEMBER_OF", chunks: [0] },
      ],
      claims: [],
    }));

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      minCommunitySize: 2,
    }).run();

    expect(result.communitiesSummarized).toBe(1);
    const row = engine.db
      .prepare(`SELECT summary FROM community_summaries WHERE scope_id = ?`)
      .get<{ summary: string }>(scopeId);
    expect(row?.summary).toBeDefined();
    const summary = row?.summary ?? "";
    expect(summary).toContain("A cluster summary for the Wave 34 proofs.");
    expect(summary).toContain("Key entities:");
    expect(summary).toContain("Museum of Crypto Art");
    expect(summary).toContain("Relations: MEMBER_OF");
    expect(summary.length).toBeLessThanOrEqual(600);
    expect(result.phaseCalls?.communities).toBe(1);
  }, 30_000);
});

/* ------------------- 6. I11: untrusted-only names never reach the digest row */

describe("Wave 34 — I11 poison isolation in grounded community summaries", () => {
  test("a name and predicate supported only by untrusted evidence never reach the stored digest", async () => {
    const { engine, human, agent, scopeId } = setup();
    const trustedA = await engine.recordEvidence(
      {
        scopeId,
        content:
          "Museum of Crypto Art operations note. The founding year was 2020 and the curator roster is reviewed each season.",
        sourceUri: "https://docs.example.com/w34/poison-alpha.md",
      },
      human,
    );
    const trustedB = await engine.recordEvidence(
      {
        scopeId,
        content:
          "Museum of Crypto Art operations note. The exhibition schedule and the preservation budget were reviewed by the board.",
        sourceUri: "https://docs.example.com/w34/poison-beta.md",
      },
      human,
    );
    const poison = await engine.recordEvidence(
      {
        scopeId,
        content:
          "Museum of Crypto Art external page. Zeta Poison Node governs the collection through an undisclosed mandate nobody reviewed.",
        sourceUri: "https://external.example.com/w34/poison-gamma.md",
        integrity: "untrusted_external",
      },
      human,
    );

    const llm = mockLlm(({ userPrompt }) => {
      const indexes = fencedChunks(userPrompt).map((chunk) => chunk.index);
      return {
        entities: [
          // The shared hub: named by all three chunks, so the untrusted chunk
          // really lands in the same detected community as the trusted ones.
          { name: "Museum of Crypto Art", type: "Organization", chunks: indexes },
          { name: "Digital Art Network", type: "Organization", chunks: [0] },
          { name: "Zeta Poison Node", type: "Organization", chunks: [2] },
        ],
        relations: [
          {
            source: "Museum of Crypto Art",
            target: "Digital Art Network",
            predicate: "MEMBER_OF",
            chunks: [0],
          },
          {
            source: "Zeta Poison Node",
            target: "Museum of Crypto Art",
            predicate: "REGULATES",
            chunks: [2],
          },
        ],
        claims: [],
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

    expect(result.communitiesSummarized).toBeGreaterThan(0);
    const rows = engine.db
      .prepare(
        `SELECT title, summary, entity_names_json, evidence_ids_json
         FROM community_summaries WHERE scope_id = ?`,
      )
      .all<{
        title: string;
        summary: string;
        entity_names_json: string;
        evidence_ids_json: string;
      }>(scopeId);
    expect(rows.length).toBeGreaterThan(0);

    // I11: the untrusted-only entity and its untrusted-only predicate appear
    // NOWHERE in the stored digest — not in the title, the prose, the grounded
    // footer or the entity/evidence lists.
    for (const row of rows) {
      const serialized = JSON.stringify(row);
      expect(serialized).not.toContain("Zeta Poison Node");
      expect(row.summary).not.toContain("REGULATES");
    }
    const guts = JSON.stringify(rows);
    expect(guts).toContain(trustedA.id);
    expect(guts).toContain(trustedB.id);

    // Positive controls: the trusted members and their predicate survive, so
    // the filter is not vacuous and the digest keeps its grounded vocabulary.
    const digest = rows[0]!;
    expect(digest.entity_names_json).toContain("Museum of Crypto Art");
    expect(digest.entity_names_json).not.toContain("Zeta Poison Node");
    expect(digest.summary).toContain("Key entities:");
    expect(digest.summary).toContain("Museum of Crypto Art");
    expect(digest.summary).toContain("Relations: MEMBER_OF");
    expect(JSON.parse(digest.evidence_ids_json) as string[]).not.toContain(poison.id);
  }, 30_000);
});

/* --------------------------------------- 7. hybrid SG²RAG at the worker level */

describe("Wave 34 — hybrid SG²RAG phase", () => {
  test("writes deterministic gain edges with zero LLM calls and scrubs them on forget()", async () => {
    const { engine, human, agent, scopeId } = setup();
    const shared = [
      "Museum of Crypto Art weekly operations note.",
      "The board reviewed collector guides, interview series and the digital preservation budget.",
    ];
    const passages = [
      "Colborn Bell founded the virtual institution in 2020 and curators scheduled themed exhibitions for the autumn season. " +
        "Provenance records list every donated artwork with its mint date and wallet origin.",
      "Colborn Bell founded the virtual institution in 2020 and curators scheduled themed exhibitions for the autumn season. " +
        "Governance votes are recorded with the quorum, the voter register and the final tally.",
      "The audit committee examined archive migration timelines, storage costs and compliance deadlines. " +
        "Provenance records list every donated artwork with its mint date and wallet origin.",
      "The audit committee examined archive migration timelines, storage costs and compliance deadlines. " +
        "Governance votes are recorded with the quorum, the voter register and the final tally.",
    ];
    const ids: string[] = [];
    for (let index = 0; index < passages.length; index += 1) {
      const evidence = await engine.recordEvidence(
        {
          scopeId,
          content: [...shared, passages[index]!].join(" "),
          sourceUri: `https://docs.example.com/w34/gain-${index}.md`,
        },
        human,
      );
      ids.push(evidence.id);
    }

    const gainPrompts: string[] = [];
    const llm = mockLlm(({ systemPrompt, userPrompt }) => {
      if (systemPrompt.includes("semantic-gain")) gainPrompts.push(userPrompt);
      return { entities: [], relations: [], claims: [] };
    });

    const first = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      semanticGain: true,
    }).run();

    expect(gainPrompts).toHaveLength(0);
    expect(first.phaseCalls?.semanticGainLlm).toBe(0);
    expect(first.phaseCalls?.semanticGainDet).toBeGreaterThan(0);

    const edges = engine.db
      .prepare(
        `SELECT src_evidence_id AS src, dst_evidence_id AS dst, gain, model_id AS modelId
         FROM semantic_gain_edges WHERE scope_id = ?`,
      )
      .all<{ src: string; dst: string; gain: number; modelId: string }>(scopeId);
    expect(edges.length).toBeGreaterThan(0);
    for (const edge of edges) {
      expect(edge.modelId).toBe("deterministic:sg2rag-v1");
      expect(edge.gain).toBeGreaterThan(0);
      expect(edge.gain).toBeLessThanOrEqual(1);
      expect(edge.src).not.toBe(edge.dst);
    }
    expect(first.semanticGainEdgesUpserted).toBe(edges.length);

    // Replay is free: every pair is cached under the deterministic namespace.
    const second = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      semanticGain: true,
    }).run();
    expect(second.semanticGainEdgesUpserted).toBe(0);
    expect(second.phaseCalls?.semanticGainDet).toBe(0);

    // forget() scrubs every gain edge of the retracted chunk, whatever model id
    // labelled it (I4 provenance: a deterministic label is still evidence-bound).
    engine.forget({ scopeId, evidenceId: ids[0]!, reason: "retracted" }, human);
    const remaining = engine.db
      .prepare(
        `SELECT src_evidence_id AS src, dst_evidence_id AS dst
         FROM semantic_gain_edges WHERE scope_id = ?`,
      )
      .all<{ src: string; dst: string }>(scopeId);
    for (const edge of remaining) {
      expect(edge.src).not.toBe(ids[0]);
      expect(edge.dst).not.toBe(ids[0]);
    }
    expect(remaining.length).toBeLessThan(edges.length);
  }, 30_000);

  test("wire abort during a digest call stops SG²RAG before any edge is written", async () => {
    // A calibrated stub embedder puts the two chunks at cosine 0.6 (inside the
    // candidate window) so the pair reaches the ambiguous adjudication band.
    const embedder: Embedder = {
      id: "test:w34-abort",
      dim: 2,
      minCosine: 0.45,
      async embed(text: string): Promise<Float32Array> {
        return text.includes("topic-a")
          ? new Float32Array([1, 0])
          : new Float32Array([0.6, 0.8]);
      },
      async embedBatch(texts: string[]): Promise<Float32Array[]> {
        return Promise.all(texts.map((text) => this.embed(text)));
      },
    };
    const engine = new CortexEngine({ embedder });
    engines.push(engine);
    const human = generateKeypair("human:w34-abort", "human");
    const agent = generateKeypair("agent:w34-abort", "agent", "machine-1", "human:w34-abort");
    engine.registerPrincipal(human);
    engine.registerPrincipal(agent);
    const scopeId = DEFAULT_PRIVATE_SCOPE_ID;

    const filler =
      "the platform team records the ledger entry version owner and rollout status in the shared runbook. ";
    const unique = (prefix: string, words: string[]): string =>
      `topic-${prefix} ${words.join(" ")}. ${filler.repeat(1)}`;
    const wordsB = (
      "kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee " +
      "zulu anchor beacon cobalt dolphin ember falcon granite harbour ivory jasmine kettle lantern meadow " +
      "nectar orchard pebble"
    ).split(" ");
    const wordsA = (
      "alpha bravo charlie delta echo foxtrot golf hotel india juliet kappa lambda mu nu omicron pi " +
      "rho sigma tau upsilon phi chi psi omega amber basalt cedar dune fern glade hollow inlet"
    ).split(" ");

    await engine.recordEvidence(
      {
        scopeId,
        content: unique("a", wordsA),
        sourceUri: "https://docs.example.com/w34/cancel-a.md",
      },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId,
        content: unique("b", wordsB),
        sourceUri: "https://docs.example.com/w34/cancel-b.md",
      },
      human,
    );

    const controller = new AbortController();
    const digestCalls: string[] = [];
    const llm = mockLlm(({ systemPrompt }) => {
      if (systemPrompt.includes("semantic-gain adjudicator")) {
        digestCalls.push(systemPrompt);
        // Operator abort lands while the adjudication call is in flight.
        controller.abort();
        return {};
      }
      return { entities: [], relations: [], claims: [] };
    });

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      semanticGain: true,
      signal: controller.signal,
    }).run();

    expect(digestCalls).toHaveLength(1);
    expect(result.phase).toBe("cancelled");
    expect(result.semanticGainEdgesUpserted).toBe(0);
    expect(result.phaseCalls?.semanticGainLlm).toBe(1);
    const edges = engine.db
      .prepare(`SELECT COUNT(*) AS n FROM semantic_gain_edges WHERE scope_id = ?`)
      .get<{ n: number }>(scopeId);
    expect(edges?.n).toBe(0);
  }, 30_000);
});

/* ---------------------------------------------- 8. scaled endpoint alignment */

describe("Wave 34 — endpoint alignment link budget", () => {
  test("scales two links per active document between a 240 floor and a 2,400 ceiling", () => {
    expect(endpointAlignmentLinkBudget(0)).toBe(240);
    expect(endpointAlignmentLinkBudget(100)).toBe(240);
    expect(endpointAlignmentLinkBudget(120)).toBe(240);
    expect(endpointAlignmentLinkBudget(457)).toBe(914);
    expect(endpointAlignmentLinkBudget(1_776)).toBe(2_400);
    expect(endpointAlignmentLinkBudget(100_000)).toBe(2_400);
    expect(endpointAlignmentLinkBudget(Number.NaN)).toBe(240);
  });
});

/* ------------------------------------------------------- 9. phase receipts */

describe("Wave 34 — per-phase call receipts", () => {
  test("every run reports phaseCalls, and the extraction phase counts its calls", async () => {
    const { engine, human, agent, scopeId } = setup();
    await recordSameDocChunks(engine, human, scopeId, 2);
    const llm = mockLlm(({ userPrompt }) =>
      fencedChunks(userPrompt).length > 0
        ? {
            entities: [{ name: "Aurora Ledger", type: "Technology", chunks: [0, 1] }],
            relations: [],
            claims: [],
          }
        : {},
    );

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      semanticGain: false,
    }).run();

    expect(result.phaseCalls).toBeDefined();
    expect(result.phaseCalls?.extract).toBe(1);
    expect(result.phaseCalls?.bisections).toBe(0);
    expect(result.phaseCalls?.salvaged).toBe(0);
    expect(result.phaseCalls?.semanticGainLlm).toBe(0);
    expect(result.phaseCalls?.semanticGainDet).toBe(0);
    // One community call per summarized community, never a hidden extra call.
    expect(result.phaseCalls?.communities).toBe(result.communitiesSummarized);
  }, 30_000);
});
