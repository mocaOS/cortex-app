/**
 * Wave 33 slice 33B — the one canonical Tier D.
 *
 * Three things are proven here, hermetically (in-memory SQLite, scripted model,
 * zero network):
 *
 *  1. **Cross-document short-chunk packing.** Twelve 1-chunk documents share a
 *     *single* extraction call (they used to cost twelve), each fence carries
 *     its own `source` attribute, and every claim still lands on the exact
 *     `evidence_id` of its own document. A truncated cross-document batch
 *     bisects cleanly and isolates one poison document without dropping its
 *     eleven neighbours, and a long document still windows alone.
 *  2. **Unified Tier D.** There is no `full`/`fast` split any more: the default
 *     worker uses the compact `GRAPH_EXTRACT_SYSTEM_PROMPT`, packs 12 chunks,
 *     retires Auto-KG scaffolding, and the deprecated `profile` field is a
 *     no-op in both spellings (`retireAutoScaffolding: false` still opts out).
 *  3. **Honest `skipped_low_signal` completion.** Stubs are stamped in
 *     `enrichment_state` at 0 LLM calls and 0 tokens, they land in
 *     `skippedLowSignalEvidence` (never in `enrichedEvidence`), `graphComplete`
 *     reaches `true` only when every chunk is terminal, `?enrichment=` filters
 *     match exactly, re-running is free, and repairing a stub re-queues just
 *     that document and flips its status back to `enriched`.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  listScopeDocuments,
  normalizeAutoEntityName,
  queryGraphCore,
  sha256Hex,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  FAST_GRAPH_EXTRACT_SYSTEM_PROMPT,
  GRAPH_EXTRACT_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  ensureGraphEnrichmentSchema,
  type CompilerLlmClient,
} from "../src/index.ts";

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
  const human = generateKeypair("human:wave33b", "human");
  const agent = generateKeypair("agent:wave33b", "agent", "machine-1", "human:wave33b");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  return { engine, human, agent, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

interface MockCall {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
}

/**
 * Scripted model. `handle` answers every extraction/detail prompt; community
 * summaries get a fixed answer so a run can complete end to end.
 */
function mockLlm(handle: (call: MockCall) => unknown): {
  client: CompilerLlmClient;
  calls: MockCall[];
  extractionCalls: () => MockCall[];
} {
  const calls: MockCall[] = [];
  const client: CompilerLlmClient = {
    model: "mock-wave33b-v1",
    endpointLabel: "mock://wave33b",
    async completeJson(systemPrompt, userPrompt, maxTokens) {
      const call = { systemPrompt, userPrompt, maxTokens: maxTokens ?? 0 };
      calls.push(call);
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return {
          json: { title: "Wave 33 cluster", summary: "A cluster summary for the 33B proofs." },
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
      return {
        json: handle(call),
        usage: { inputTokens: 40, outputTokens: 12 },
      };
    },
  };
  return {
    client,
    calls,
    extractionCalls: () => calls.filter((call) => call.systemPrompt !== COMMUNITY_SUMMARY_SYSTEM_PROMPT),
  };
}

/** Fenced chunks a prompt carries, with the per-chunk `source` attribute when present. */
function fencedChunks(userPrompt: string): Array<{ index: number; source?: string; text: string }> {
  return [
    ...userPrompt.matchAll(/<<<CORTEX_CHUNK_(\d+)(?:\s+source="([^"]*)")?>>>\n([\s\S]*?)\n<<<END_CHUNK_\d+>>>/g),
  ].map((match) => ({
    index: Number(match[1]),
    ...(match[2] !== undefined ? { source: match[2] } : {}),
    text: match[3] ?? "",
  }));
}

const TRUNCATION_ERROR = new Error(
  "LLM JSON truncated: Unexpected end of JSON input while parsing object",
);

/* ------------------------------------------------- 1. cross-document packing */

/**
 * One ~500-char document with a unique, zero-padded reference token
 * (`entry K00` … `entry K11`) so a quote can never be a prefix of another
 * document's quote.
 */
function shortDocText(index: number): string {
  const pad = String(index).padStart(2, "0");
  const filler =
    "The operations team records each settlement with its reference, owner and audit status in the shared ledger. ";
  let text = `Settlement note ${pad} for the Aurora programme. `;
  while (text.length < 400) text += filler;
  text += `The recorded ledger reference is entry K${pad} for this settlement.`;
  return text;
}

function shortDocSource(index: number): string {
  return `https://docs.example.com/w33/short-${String(index).padStart(2, "0")}.md`;
}

/**
 * Answers the batch it was actually given: one entity per batch plus one claim
 * per fenced chunk, quoting that chunk's own `entry K…` token and citing that
 * chunk's index.
 */
function crossDocPayload(userPrompt: string): unknown {
  const chunks = fencedChunks(userPrompt);
  const claims: Array<Record<string, unknown>> = [];
  for (const chunk of chunks) {
    const match = /entry K(\d+)/.exec(chunk.text);
    if (!match) continue;
    claims.push({
      claimKey: `aurora_settlement#reference_${match[1]}`,
      kind: "fact",
      content: `The Aurora settlement records reference ${match[0]}.`,
      quote: match[0],
      chunk: chunk.index,
    });
  }
  return {
    entities: [
      { name: "Aurora Programme", type: "Concept", chunks: chunks.map((chunk) => chunk.index) },
    ],
    relations: [],
    claims,
  };
}

describe("Wave 33B — cross-document short-chunk packing", () => {
  test("12 one-chunk documents share one call and keep document-exact provenance", async () => {
    const { engine, human, agent, scopeId } = setup();
    const evidenceIds: string[] = [];
    for (let index = 0; index < 12; index += 1) {
      const evidence = await engine.recordEvidence(
        { scopeId, content: shortDocText(index), sourceUri: shortDocSource(index) },
        human,
      );
      evidenceIds.push(evidence.id);
    }

    const llm = mockLlm(({ userPrompt }) => crossDocPayload(userPrompt));
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    const extraction = llm.extractionCalls();
    // One call covers all twelve documents (was twelve single-chunk calls).
    expect(extraction.length).toBe(1);
    const prompt = extraction[0]?.userPrompt ?? "";
    expect(prompt).toContain("source: (multiple documents)");
    // Every chunk is tagged with its own sanitized source.
    for (let index = 0; index < 12; index += 1) {
      expect(prompt).toContain(`<<<CORTEX_CHUNK_${index} source="${shortDocSource(index)}">>>`);
    }
    expect(prompt).toContain("entry K11");
    expect(fencedChunks(prompt).length).toBe(12);
    // A twelve-chunk batch asks for the wider output budget, never 2 048.
    expect(extraction[0]?.maxTokens).toBe(4_096);

    expect(result.failedChunks).toBe(0);
    expect(result.processedChunks).toBe(12);
    expect(result.beliefsAsserted).toBe(12);

    // Every claim quote resolves to its own document's evidence id.
    const facts = engine.listBeliefs(scopeId).filter((belief) => belief.kind === "fact");
    expect(facts.length).toBe(12);
    for (let index = 0; index < 12; index += 1) {
      const quote = `entry K${String(index).padStart(2, "0")}`;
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
      expect(belief.content).toBe(`The Aurora settlement records reference ${quote}.`);
    }

    // Exact per-document coverage: twelve documents, twelve enriched chunks.
    const progress = engine.enrichmentStore.enrichmentProgress(scopeId);
    expect(progress.enrichedEvidence).toBe(12);
    expect(progress.skippedLowSignalEvidence).toBe(0);
    const coverage = listScopeDocuments(engine.db, scopeId).coverage;
    expect(coverage.totalDocuments).toBe(12);
    expect(coverage.graphComplete).toBe(true);
  }, 30_000);

  test("a truncated cross-document batch bisects and isolates one poison document", async () => {
    const { engine, human, agent, scopeId } = setup();
    const brokenIndex = 5;
    const brokenMarker = "BROKEN-SENTINEL";
    const evidenceIds: string[] = [];
    for (let index = 0; index < 12; index += 1) {
      const content =
        index === brokenIndex ? `${shortDocText(index)} ${brokenMarker}` : shortDocText(index);
      const evidence = await engine.recordEvidence(
        { scopeId, content, sourceUri: shortDocSource(index) },
        human,
      );
      evidenceIds.push(evidence.id);
    }

    // The model chokes on any batch that carries the poisoned document; every
    // other batch answers normally.
    const llm = mockLlm(({ userPrompt }) => {
      const poisoned = fencedChunks(userPrompt).some((chunk) => chunk.text.includes(brokenMarker));
      if (poisoned) throw TRUNCATION_ERROR;
      return crossDocPayload(userPrompt);
    });

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    // Exactly one document fails; its eleven neighbours are enriched.
    expect(result.failedChunks).toBe(1);
    expect(result.processedChunks).toBe(11);

    const brokenId = evidenceIds[brokenIndex]!;
    const healthyIds = evidenceIds.filter((_, index) => index !== brokenIndex);
    const enrichedIds = engine.db
      .prepare(`SELECT evidence_id FROM enrichment_state WHERE scope_id = ? ORDER BY evidence_id ASC`)
      .all<{ evidence_id: string }>(scopeId)
      .map((row) => row.evidence_id);
    expect(enrichedIds.sort()).toEqual([...healthyIds].sort());
    expect(enrichedIds).not.toContain(brokenId);

    // Bisection really walked down to the single poisoned document: the batch
    // sizes shrink 12 -> 6 -> 3 -> 2 -> 1 and the isolated call falls back to
    // the single-document header/plain fence format.
    const sizes = llm.extractionCalls().map((call) => fencedChunks(call.userPrompt).length);
    expect(sizes).toContain(12);
    expect(sizes).toContain(6);
    expect(sizes).toContain(1);
    const isolated = llm
      .extractionCalls()
      .filter((call) => fencedChunks(call.userPrompt).length === 1)
      .find((call) => call.userPrompt.includes(`source: ${shortDocSource(brokenIndex)}`));
    expect(isolated).toBeDefined();
    expect(isolated?.userPrompt).toContain("<<<CORTEX_CHUNK_0>>>");
    expect(isolated?.userPrompt).not.toContain('source="');

    // Each of the eleven survivors still carries its own belief.
    const facts = engine.listBeliefs(scopeId).filter((belief) => belief.kind === "fact");
    for (const index of [0, 4, 6, 11]) {
      const quote = `entry K${String(index).padStart(2, "0")}`;
      const belief = facts.find((candidate) => {
        const quotes = candidate.metadata?.quotes;
        return Array.isArray(quotes) && quotes.length === 1 && quotes[0] === quote;
      });
      expect(belief).toBeDefined();
    }
  }, 30_000);

  test("a long document windows alone and never shares a call with short chunks", async () => {
    const { engine, human, agent, scopeId } = setup();
    const longMarker = "LONG-DOC-MARKER";
    let longContent = `${longMarker}. The long session transcript records every rollout decision in order. `;
    while (longContent.length < 9_000) {
      longContent +=
        "Each paragraph describes one release step, its owner, its date and the observed outcome in production. ";
    }
    await engine.recordEvidence(
      { scopeId, content: longContent, sourceUri: "https://docs.example.com/w33/long.md" },
      human,
    );
    await engine.recordEvidence(
      { scopeId, content: shortDocText(0), sourceUri: shortDocSource(0) },
      human,
    );

    const llm = mockLlm(({ userPrompt }) => crossDocPayload(userPrompt));
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    expect(result.processedChunks).toBe(2);
    expect(result.failedChunks).toBe(0);

    const calls = llm.extractionCalls();
    // More than one call: the long document never fits one window budget.
    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls) {
      const chunks = fencedChunks(call.userPrompt);
      // Never a mixed batch: a windowed long document is one window per call.
      expect(chunks.length).toBeLessThanOrEqual(1);
      const carriesLong = call.userPrompt.includes(longMarker);
      const carriesShort = call.userPrompt.includes("entry K00");
      expect(carriesLong && carriesShort).toBe(false);
    }
    // The long document's windows each keep the plain single-source header.
    const longCalls = calls.filter((call) => call.userPrompt.includes(longMarker));
    expect(longCalls.length).toBeGreaterThan(1);
    for (const call of longCalls) {
      expect(call.userPrompt).toContain("source: https://docs.example.com/w33/long.md");
      expect(call.userPrompt).not.toContain('source="');
    }
  }, 30_000);
});

/* ------------------------------------------------------ 2. unified Tier D */

describe("Wave 33B — unified Tier D", () => {
  test("the default worker is the compact, scaffolding-retiring pipeline", async () => {
    const { engine, human, agent, scopeId } = setup();
    ensureGraphEnrichmentSchema(engine.db);
    const evidence = await engine.recordEvidence(
      { scopeId, content: shortDocText(0), sourceUri: shortDocSource(0) },
      human,
    );
    // Legacy Tier A scaffolding a previous Auto-KG run leaves behind.
    seedAutoEntity(engine, scopeId, "ent_auto_zephyr_beacon", "Zephyr Beacon");
    seedAutoEntity(engine, scopeId, "ent_auto_quartz_lantern", "Quartz Lantern");
    engine.writeGateway.insertRelation({
      id: "rel_auto_zephyr_quartz",
      scopeId,
      fromEntityId: "ent_auto_zephyr_beacon",
      toEntityId: "ent_auto_quartz_lantern",
      predicate: "co_occurs",
      weight: 7,
      createdAt: Date.now(),
    });
    expect(evidence.id.length).toBeGreaterThan(0);

    const llm = mockLlm(({ userPrompt }) => crossDocPayload(userPrompt));
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    const extraction = llm.extractionCalls();
    expect(extraction.length).toBe(1);
    // The compact prompt *is* the prompt; the deprecated alias is identical.
    expect(extraction[0]?.systemPrompt).toBe(GRAPH_EXTRACT_SYSTEM_PROMPT);
    expect(FAST_GRAPH_EXTRACT_SYSTEM_PROMPT).toBe(GRAPH_EXTRACT_SYSTEM_PROMPT);
    expect(GRAPH_EXTRACT_SYSTEM_PROMPT.startsWith("You are the Cortex graph extractor.")).toBe(true);
    expect(GRAPH_EXTRACT_SYSTEM_PROMPT).not.toContain('"contexts"');
    // Scaffolding retired by default (no `retireAutoScaffolding` option).
    expect(result.retiredAutoRelations).toBe(1);
    expect(result.retiredAutoEntities).toBe(2);
    const ids = engine.db
      .prepare(`SELECT id FROM entities WHERE scope_id = ? ORDER BY id ASC`)
      .all<{ id: string }>(scopeId)
      .map((row) => row.id);
    expect(ids).not.toContain("ent_auto_zephyr_beacon");
    expect(ids).not.toContain("ent_auto_quartz_lantern");
  }, 30_000);

  test("retireAutoScaffolding: false opts out explicitly", async () => {
    const { engine, human, agent, scopeId } = setup();
    ensureGraphEnrichmentSchema(engine.db);
    await engine.recordEvidence(
      { scopeId, content: shortDocText(0), sourceUri: shortDocSource(0) },
      human,
    );
    seedAutoEntity(engine, scopeId, "ent_auto_zephyr_beacon", "Zephyr Beacon");
    seedAutoEntity(engine, scopeId, "ent_auto_quartz_lantern", "Quartz Lantern");
    engine.writeGateway.insertRelation({
      id: "rel_auto_zephyr_quartz",
      scopeId,
      fromEntityId: "ent_auto_zephyr_beacon",
      toEntityId: "ent_auto_quartz_lantern",
      predicate: "co_occurs",
      weight: 7,
      createdAt: Date.now(),
    });

    const llm = mockLlm(({ userPrompt }) => crossDocPayload(userPrompt));
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      retireAutoScaffolding: false,
    }).run();

    expect(result.retiredAutoEntities).toBeUndefined();
    expect(result.retiredAutoRelations).toBeUndefined();
    const ids = engine.db
      .prepare(`SELECT id FROM entities WHERE scope_id = ? ORDER BY id ASC`)
      .all<{ id: string }>(scopeId)
      .map((row) => row.id);
    expect(ids).toContain("ent_auto_zephyr_beacon");
    expect(ids).toContain("ent_auto_quartz_lantern");
  }, 30_000);

  test("the deprecated profile field is a tolerated no-op in both spellings", async () => {
    const run = async (profile?: "full" | "fast"): Promise<{
      calls: number;
      systemPrompt: string;
      maxTokens: number;
      processed: number;
    }> => {
      const { engine, human, agent, scopeId } = setup();
      for (let index = 0; index < 12; index += 1) {
        await engine.recordEvidence(
          { scopeId, content: shortDocText(index), sourceUri: shortDocSource(index) },
          human,
        );
      }
      const llm = mockLlm(({ userPrompt }) => crossDocPayload(userPrompt));
      const result = await new GraphEnrichmentWorker({
        engine,
        signer: agent,
        llm: llm.client,
        scopeId,
        concurrency: 1,
        ...(profile ? { profile } : {}),
      }).run();
      const extraction = llm.extractionCalls();
      return {
        calls: extraction.length,
        systemPrompt: extraction[0]?.systemPrompt ?? "",
        maxTokens: extraction[0]?.maxTokens ?? 0,
        processed: result.processedChunks,
      };
    };

    const bare = await run();
    const legacyFull = await run("full");
    const legacyFast = await run("fast");
    // Identical behaviour: one call, the same compact prompt, the same budget.
    expect(bare.calls).toBe(1);
    expect(legacyFull).toEqual(bare);
    expect(legacyFast).toEqual(bare);
    expect(bare.systemPrompt).toBe(GRAPH_EXTRACT_SYSTEM_PROMPT);
    expect(bare.processed).toBe(12);
  }, 30_000);
});

function seedAutoEntity(engine: CortexEngine, scopeId: string, id: string, name: string): void {
  engine.db
    .prepare(
      `INSERT OR REPLACE INTO entities
       (id, scope_id, name, normalized_name, kind, created_at, created_by,
        description, aliases_json, source_evidence_ids_json)
       VALUES (?, ?, ?, ?, 'auto', ?, 'system:auto-kg', NULL, '[]', '[]')`,
    )
    .run(id, scopeId, name, normalizeAutoEntityName(name), Date.now());
}

/* --------------------------------------- 3. skipped_low_signal accounting */

/** A markdown-table-only stub: passes the letter-ratio gate, carries no prose. */
const TABLE_STUB = [
  "| Metric | Value | Owner |",
  "|---|---|---|",
  "| Latency | 42 | Platform |",
  "| Throughput | 1200 | Platform |",
  "| Error rate | 0.4 | Platform |",
].join("\n");

const PROSE_SOURCE_A = "https://docs.example.com/w33/prose-a.md";
const PROSE_SOURCE_B = "https://docs.example.com/w33/prose-b.md";
const STUB_SOURCE_A = "https://docs.example.com/w33/stub-a.md";
const STUB_SOURCE_B = "https://docs.example.com/w33/stub-b.md";

function proseText(marker: string): string {
  const filler =
    "The platform team records each ledger entry with its version, owner and rollout status in the shared runbook. ";
  let text = `${marker} settlement note. `;
  while (text.length < 400) text += filler;
  text += `The recorded reference is ${marker} for this settlement.`;
  return text;
}

/** Answers the batch: one claim per fenced chunk quoting that chunk's marker. */
function markerPayload(userPrompt: string): unknown {
  const chunks = fencedChunks(userPrompt);
  const claims: Array<Record<string, unknown>> = [];
  for (const chunk of chunks) {
    const match = /reference is ([A-Z]+-\d+)/.exec(chunk.text);
    if (!match) continue;
    claims.push({
      claimKey: `settlement#reference_${match[1]}`,
      kind: "fact",
      content: `The settlement records reference ${match[1]}.`,
      quote: match[1],
      chunk: chunk.index,
    });
  }
  return {
    entities: [{ name: "Settlement Runbook", type: "Work", chunks: chunks.map((c) => c.index) }],
    relations: [],
    claims,
  };
}

function enrichmentStateRow(
  engine: CortexEngine,
  evidenceId: string,
): { status: string; model_id: string; entities_extracted: number; relations_extracted: number; beliefs_extracted: number } | undefined {
  return engine.db
    .prepare(
      `SELECT status, model_id, entities_extracted, relations_extracted, beliefs_extracted
         FROM enrichment_state WHERE evidence_id = ?`,
    )
    .get<{
      status: string;
      model_id: string;
      entities_extracted: number;
      relations_extracted: number;
      beliefs_extracted: number;
    }>(evidenceId);
}

async function seedTwoProseTwoStubs(): Promise<{
  engine: CortexEngine;
  human: PrincipalKeypair;
  agent: PrincipalKeypair;
  scopeId: string;
  ids: { proseA: string; proseB: string; stubA: string; stubB: string };
}> {
  const { engine, human, agent, scopeId } = setup();
  const proseA = await engine.recordEvidence(
    { scopeId, content: proseText("ALPHA-01"), sourceUri: PROSE_SOURCE_A },
    human,
  );
  const proseB = await engine.recordEvidence(
    { scopeId, content: proseText("BETA-02"), sourceUri: PROSE_SOURCE_B },
    human,
  );
  const stubA = await engine.recordEvidence(
    { scopeId, content: "Ok.", sourceUri: STUB_SOURCE_A },
    human,
  );
  const stubB = await engine.recordEvidence(
    { scopeId, content: TABLE_STUB, sourceUri: STUB_SOURCE_B },
    human,
  );
  return {
    engine,
    human,
    agent,
    scopeId,
    ids: { proseA: proseA.id, proseB: proseB.id, stubA: stubA.id, stubB: stubB.id },
  };
}

describe("Wave 33B — skipped_low_signal honest completion", () => {
  test("stubs are stamped at 0 LLM calls and graphComplete reaches true honestly", async () => {
    const { engine, human, agent, scopeId, ids } = await seedTwoProseTwoStubs();
    const llm = mockLlm(({ userPrompt }) => markerPayload(userPrompt));

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    // Stubs never reach the model: the two prose documents pack into one call.
    const extraction = llm.extractionCalls();
    expect(extraction.length).toBe(1);
    for (const call of extraction) {
      expect(call.userPrompt).not.toContain("Ok.");
      expect(call.userPrompt).not.toContain("| Metric |");
    }
    expect(result.processedChunks).toBe(2);
    expect(result.skippedLowSignal).toBe(2);

    // Stamped, terminally, with the sentinel model and zero extraction counts.
    for (const stubId of [ids.stubA, ids.stubB]) {
      const row = enrichmentStateRow(engine, stubId);
      expect(row?.status).toBe("skipped_low_signal");
      expect(row?.model_id).toBe("system:low-signal");
      expect(row?.entities_extracted).toBe(0);
      expect(row?.relations_extracted).toBe(0);
      expect(row?.beliefs_extracted).toBe(0);
    }
    const proseRow = enrichmentStateRow(engine, ids.proseA);
    expect(proseRow?.status).toBe("enriched");
    expect(proseRow?.model_id).toBe("mock-wave33b-v1");

    // Progress: a skipped chunk is NEVER reported as enriched.
    const progress = engine.enrichmentStore.enrichmentProgress(scopeId);
    expect(progress.activeEvidence).toBe(4);
    expect(progress.enrichedEvidence).toBe(2);
    expect(progress.skippedLowSignalEvidence).toBe(2);

    // The enrichment queue treats a skipped stub as terminal.
    const queue = engine.enrichmentStore.listUnenrichedEvidenceIds(scopeId);
    expect(queue).toEqual([]);

    // Document + graph surfaces agree, with the skipped chunks reported.
    const docs = listScopeDocuments(engine.db, scopeId);
    expect(docs.coverage.graphComplete).toBe(true);
    expect(docs.coverage.totalChunks).toBe(4);
    expect(docs.coverage.enrichedChunks).toBe(2);
    expect(docs.coverage.skippedLowSignalChunks).toBe(2);
    expect(docs.coverage.unenrichedChunks).toBe(0);
    expect(docs.coverage.unenrichedDocuments).toBe(0);
    expect(docs.coverage.skippedLowSignalDocuments).toBe(2);
    expect(docs.coverage.tierDDocuments).toBe(2);
    const statusByDoc = new Map(docs.documents.map((doc) => [doc.sourceUri, doc]));
    expect(statusByDoc.get(STUB_SOURCE_A)?.enrichmentStatus).toBe("skipped_low_signal");
    expect(statusByDoc.get(STUB_SOURCE_B)?.enrichmentStatus).toBe("skipped_low_signal");
    expect(statusByDoc.get(STUB_SOURCE_A)?.skippedLowSignalChunks).toBe(1);
    expect(statusByDoc.get(STUB_SOURCE_A)?.enrichedChunks).toBe(0);
    expect(statusByDoc.get(PROSE_SOURCE_A)?.enrichmentStatus).toBe("tier_d");
    expect(statusByDoc.get(PROSE_SOURCE_A)?.skippedLowSignalChunks).toBe(0);
    // `system:low-signal` never becomes a document's enrichment model.
    expect(statusByDoc.get(STUB_SOURCE_A)?.enrichmentModel).toBeUndefined();

    const core = queryGraphCore(engine.db, scopeId);
    expect(core.stats.graphComplete).toBe(true);
    expect(core.stats.evidence).toBe(4);
    expect(core.stats.enrichedEvidence).toBe(2);
    expect(core.stats.skippedLowSignalEvidence).toBe(2);
    expect(core.stats.unenrichedEvidence).toBe(0);
    expect(core.stats.enrichedDocuments).toBe(2);

    // Filters match `enrichmentStatusOf` exactly.
    const skippedDocs = listScopeDocuments(engine.db, scopeId, { enrichment: "skipped_low_signal" });
    expect(skippedDocs.total).toBe(2);
    expect(skippedDocs.documents.map((doc) => doc.sourceUri).sort()).toEqual(
      [STUB_SOURCE_A, STUB_SOURCE_B].sort(),
    );
    const tierDDocs = listScopeDocuments(engine.db, scopeId, { enrichment: "tier_d" });
    expect(tierDDocs.total).toBe(2);
    expect(tierDDocs.documents.map((doc) => doc.sourceUri).sort()).toEqual(
      [PROSE_SOURCE_A, PROSE_SOURCE_B].sort(),
    );
    expect(listScopeDocuments(engine.db, scopeId, { enrichment: "unenriched" }).total).toBe(0);

    // Re-running is idempotent at zero LLM cost and zero tokens.
    const callsAfterFirst = llm.extractionCalls().length;
    const second = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();
    expect(llm.extractionCalls().length).toBe(callsAfterFirst);
    expect(second.processedChunks).toBe(0);
    expect(second.skippedLowSignal).toBe(2);
    expect(second.skippedAlreadyEnriched).toBe(2);
    expect(second.outputTokens).toBe(0);
    expect(listScopeDocuments(engine.db, scopeId).coverage.graphComplete).toBe(true);
  }, 30_000);

  test("repairing a stub re-queues only that document and flips it to enriched", async () => {
    const { engine, human, agent, scopeId, ids } = await seedTwoProseTwoStubs();
    const llm = mockLlm(({ userPrompt }) => markerPayload(userPrompt));
    await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();
    expect(listScopeDocuments(engine.db, scopeId).coverage.graphComplete).toBe(true);
    const callsAfterFirst = llm.extractionCalls().length;

    // Repair: the stub is retracted and the document re-ingested as real prose,
    // exactly how the ingest path replaces a chunk (new evidence row, new
    // `content_hash`). A raw in-place content edit never happens in production.
    const repaired = proseText("REPAIR-07");
    engine.forget(
      { scopeId, evidenceId: ids.stubA, reason: "stub repaired", cryptoShred: false },
      human,
    );
    const repairedEvidence = await engine.recordEvidence(
      { scopeId, content: repaired, sourceUri: STUB_SOURCE_A },
      human,
    );
    expect(repairedEvidence.contentHash).toBe(sha256Hex(repaired));
    expect(repairedEvidence.contentHash).not.toBe(ids.stubA);

    // The repaired document is the only document a Tier D pass would pick up.
    const queue = engine.enrichmentStore.listUnenrichedEvidenceIds(scopeId);
    expect(queue.map((entry) => entry.id)).toEqual([repairedEvidence.id]);
    const stale = listScopeDocuments(engine.db, scopeId);
    expect(stale.coverage.graphComplete).toBe(false);
    expect(stale.coverage.unenrichedChunks).toBe(1);
    expect(stale.coverage.unenrichedDocuments).toBe(1);
    expect(queryGraphCore(engine.db, scopeId).stats.graphComplete).toBe(false);

    const again = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();
    // One new call, for the repaired chunk only.
    expect(llm.extractionCalls().length).toBe(callsAfterFirst + 1);
    expect(again.processedChunks).toBe(1);

    const row = enrichmentStateRow(engine, repairedEvidence.id);
    expect(row?.status).toBe("enriched");
    expect(row?.model_id).toBe("mock-wave33b-v1");
    const repairedDoc = listScopeDocuments(engine.db, scopeId).documents.find(
      (doc) => doc.sourceUri === STUB_SOURCE_A,
    );
    expect(repairedDoc?.enrichmentStatus).toBe("tier_d");
    expect(repairedDoc?.enrichedChunks).toBe(1);
    expect(repairedDoc?.skippedLowSignalChunks).toBe(0);
    expect(listScopeDocuments(engine.db, scopeId).coverage.graphComplete).toBe(true);
    // The still-stubbed document kept its terminal status.
    expect(enrichmentStateRow(engine, ids.stubB)?.status).toBe("skipped_low_signal");
    expect(ids.proseA.length).toBeGreaterThan(0);
    expect(ids.proseB.length).toBeGreaterThan(0);
  }, 30_000);

  test("a mixed document (one prose chunk + one stub chunk) reads tier_d and completes", async () => {
    const { engine, human, agent, scopeId } = setup();
    const mixedSource = "https://docs.example.com/w33/mixed.md";
    const prose = await engine.recordEvidence(
      { scopeId, content: proseText("GAMMA-03"), sourceUri: mixedSource },
      human,
    );
    const stub = await engine.recordEvidence(
      { scopeId, content: "Ok.", sourceUri: mixedSource },
      human,
    );

    const llm = mockLlm(({ userPrompt }) => markerPayload(userPrompt));
    await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    const doc = listScopeDocuments(engine.db, scopeId).documents.find(
      (candidate) => candidate.sourceUri === mixedSource,
    );
    expect(doc?.chunkCount).toBe(2);
    expect(doc?.enrichmentStatus).toBe("tier_d");
    expect(doc?.enrichedChunks).toBe(1);
    expect(doc?.skippedLowSignalChunks).toBe(1);

    const coverage = listScopeDocuments(engine.db, scopeId).coverage;
    expect(coverage.totalDocuments).toBe(1);
    expect(coverage.tierDDocuments).toBe(1);
    expect(coverage.skippedLowSignalDocuments).toBe(0);
    expect(coverage.enrichedChunks).toBe(1);
    expect(coverage.skippedLowSignalChunks).toBe(1);
    expect(coverage.unenrichedChunks).toBe(0);
    expect(coverage.graphComplete).toBe(true);
    expect(queryGraphCore(engine.db, scopeId).stats.graphComplete).toBe(true);

    const progress = engine.enrichmentStore.enrichmentProgress(scopeId);
    expect(progress.enrichedEvidence).toBe(1);
    expect(progress.skippedLowSignalEvidence).toBe(1);
    expect(enrichmentStateRow(engine, prose.id)?.status).toBe("enriched");
    expect(enrichmentStateRow(engine, stub.id)?.status).toBe("skipped_low_signal");
  }, 30_000);
});
