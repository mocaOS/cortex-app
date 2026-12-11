/**
 * Wave 33 slice 33B — the one canonical Tier D.
 *
 * Three things are proven here, hermetically (in-memory SQLite, scripted model,
 * zero network):
 *
 *  1. **Cross-document short-chunk packing.** Twelve 1-chunk documents pack
 *     four coherent documents per extraction call (Wave 34 lowered the
 *     cross-document cap from 12 to 4 after 12-document packs truncated their
 *     JSON), each fence carries its own `source` attribute, and every claim
 *     still lands on the exact `evidence_id` of its own document. A truncated
 *     cross-document batch bisects cleanly and isolates one poison document
 *     without dropping its eleven neighbours, and a long document still
 *     windows alone.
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
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
import { extractionOutputTokenBudget } from "../src/enricher.ts";

const engines: CortexEngine[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** A throwaway directory the fixture owns (removed in `afterEach`). */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-w33b-"));
  tempDirs.push(dir);
  return dir;
}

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
      // Wave 36 raises the cross-document default to ten coherent documents;
      // this fixture pins the four-document pack shape (and its 4 -> 2 -> 1
      // bisection) it was written for, so it states the cap explicitly.
      maxCrossDocChunks: 4,
    }).run();

    const extraction = llm.extractionCalls();
    // Wave 34: four *coherent* documents per call (three calls for twelve
    // one-chunk documents) instead of one 12-document call whose ~340 output
    // tokens per document truncated its JSON and lost half the graph.
    expect(extraction.length).toBe(3);
    for (const call of extraction) {
      const prompt = call.userPrompt;
      expect(prompt).toContain("source: (multiple documents)");
      const chunks = fencedChunks(prompt);
      expect(chunks.length).toBeGreaterThanOrEqual(1);
      expect(chunks.length).toBeLessThanOrEqual(4);
    }
    // Every document appears in exactly one prompt, under its own source tag.
    for (let index = 0; index < 12; index += 1) {
      const pad = String(index).padStart(2, "0");
      const carrying = extraction.filter((call) =>
        call.userPrompt.includes(`source="${shortDocSource(index)}"`),
      );
      expect(carrying.length).toBe(1);
      expect(carrying[0]?.userPrompt).toContain(`entry K${pad}`);
    }
    // The output budget scales with the pack instead of a fixed 4 096.
    for (const call of extraction) {
      expect(call.maxTokens).toBe(extractionOutputTokenBudget(fencedChunks(call.userPrompt).length));
      expect(call.maxTokens).toBeGreaterThanOrEqual(1_536);
      expect(call.maxTokens).toBeLessThanOrEqual(8_192);
    }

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
      // Wave 36: this fixture pins the four-document bisection (4 -> 2 -> 1).
      maxCrossDocChunks: 4,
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

    // Bisection really walked down to the single poisoned document: Wave 34
    // packs at most four documents per call, so the sizes shrink 4 -> 2 -> 1 and
    // the isolated call falls back to the single-document header/plain fence.
    const sizes = llm.extractionCalls().map((call) => fencedChunks(call.userPrompt).length);
    expect(sizes).toContain(4);
    expect(sizes).toContain(2);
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
        // Wave 36: pinned four-document packs (three calls for twelve docs), so
        // the deprecated-profile no-op comparison stays about the flag.
        maxCrossDocChunks: 4,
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
    // Identical behaviour: the same coherent 4-document packs, the same prompt,
    // the same per-pack budget.
    expect(bare.calls).toBe(3);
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

/* ------------------------------------- 4. legacy database migration ordering */

/**
 * The exact pre-33B `enrichment_state` layout: no `status` column and no
 * status index. Every production database older than Wave 33 looks like this.
 */
const LEGACY_ENRICHMENT_STATE_DDL = `
  CREATE TABLE enrichment_state (
    evidence_id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    model_id TEXT NOT NULL,
    entities_extracted INTEGER NOT NULL DEFAULT 0,
    relations_extracted INTEGER NOT NULL DEFAULT 0,
    beliefs_extracted INTEGER NOT NULL DEFAULT 0,
    enriched_at INTEGER NOT NULL
  );
  CREATE INDEX idx_enrichment_state_scope ON enrichment_state(scope_id, enriched_at);
`;

describe("Wave 33B — legacy database migration", () => {
  test("a pre-33B database opens, gains `status`, its index, and keeps its rows", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "legacy-33b.sqlite");
    const legacyScope = "scope:legacy-33b";

    // Build the old layout with one already-enriched chunk in it.
    const raw = new Database(dbPath);
    raw.exec(LEGACY_ENRICHMENT_STATE_DDL);
    raw
      .prepare(
        `INSERT INTO enrichment_state
         (evidence_id, scope_id, content_hash, model_id, entities_extracted,
          relations_extracted, beliefs_extracted, enriched_at)
         VALUES (?, ?, ?, ?, 3, 2, 1, ?)`,
      )
      .run("ev_legacy_33b", legacyScope, "legacy-hash", "legacy-model", 1_700_000_000_000);
    const beforeColumns = (
      raw.prepare(`PRAGMA table_info(enrichment_state)`).all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(beforeColumns).not.toContain("status");
    raw.close();

    // Opening the database must not throw `no such column: status` — the status
    // index is created strictly after the additive column migration.
    const engine = new CortexEngine({ dbPath });
    engines.push(engine);
    expect(() => ensureGraphEnrichmentSchema(engine.db)).not.toThrow();
    // Re-opening an already-migrated database is idempotent too.
    expect(() => ensureGraphEnrichmentSchema(engine.db)).not.toThrow();

    const columns = engine.db
      .prepare(`PRAGMA table_info(enrichment_state)`)
      .all<{ name: string }>()
      .map((row) => row.name);
    expect(columns).toContain("status");

    const index = engine.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`)
      .get<{ name: string }>("idx_enrichment_state_status");
    expect(index?.name).toBe("idx_enrichment_state_status");

    // Legacy rows default to the only honest value: `enriched`.
    const migrated = engine.db
      .prepare(`SELECT status, model_id, entities_extracted FROM enrichment_state WHERE evidence_id = ?`)
      .get<{ status: string; model_id: string; entities_extracted: number }>("ev_legacy_33b");
    expect(migrated?.status).toBe("enriched");
    expect(migrated?.model_id).toBe("legacy-model");
    expect(migrated?.entities_extracted).toBe(3);

    // Both read surfaces the daemon uses must answer on the migrated database.
    const progress = engine.enrichmentStore.enrichmentProgress(legacyScope);
    expect(progress.enrichedEvidence).toBe(0);
    expect(progress.skippedLowSignalEvidence).toBe(0);
    expect(progress.lastEnrichedAt).toBe(1_700_000_000_000);
    const docs = listScopeDocuments(engine.db, legacyScope);
    expect(docs.total).toBe(0);
    expect(docs.coverage.graphComplete).toBe(false);

    // And a full Tier D run on it still works.
    const human = generateKeypair("human:legacy-33b", "human");
    engine.registerPrincipal(human);
    const agent = generateKeypair("agent:legacy-33b", "agent", "machine-1", "human:legacy-33b");
    engine.registerPrincipal(agent);
    const scope = engine.createScope({ name: "Legacy 33B", kind: "private" }, human);
    await engine.recordEvidence(
      { scopeId: scope.id, content: proseText("LEGACY-09"), sourceUri: "https://docs.example.com/w33/legacy.md" },
      human,
    );
    await engine.recordEvidence(
      { scopeId: scope.id, content: "Ok.", sourceUri: "https://docs.example.com/w33/legacy-stub.md" },
      human,
    );
    const llm = mockLlm(({ userPrompt }) => markerPayload(userPrompt));
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId: scope.id,
      concurrency: 1,
    }).run();
    expect(result.processedChunks).toBe(1);
    expect(result.skippedLowSignal).toBe(1);
    expect(listScopeDocuments(engine.db, scope.id).coverage.graphComplete).toBe(true);
  }, 30_000);
});

/* ------------------------------------------ 5. low-signal rule is not anti-code */

describe("Wave 33B — low-signal rule keeps real code", () => {
  test("a fenced code chunk with docstrings is enriched, not skipped", async () => {
    const { engine, human, agent, scopeId } = setup();
    // 266-char Python/TS chunk: high letter ratio, and the natural language
    // lives *inside* the fence. Stripping the fence wholesale used to stamp
    // this as `skipped_low_signal` forever.
    const codeChunk = [
      "```python",
      "def resolve_ledger_entry(settlement_id):",
      '    """Resolve one settlement against the shared ledger.',
      "",
      "    The resolver returns the stored entry or None when the settlement",
      "    has not been recorded yet, and never raises for a missing row.",
      '    """',
      "    return LEDGER.get(settlement_id)",
      "```",
    ].join("\n");
    expect(codeChunk.length).toBeGreaterThan(200);
    const code = await engine.recordEvidence(
      { scopeId, content: codeChunk, sourceUri: "https://docs.example.com/w33/resolver.py" },
      human,
    );

    const llm = mockLlm(() => ({ entities: [], relations: [], claims: [] }));
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    // The code chunk went to the model…
    expect(llm.extractionCalls().length).toBe(1);
    expect(llm.extractionCalls()[0]?.userPrompt).toContain("resolve_ledger_entry");
    expect(result.processedChunks).toBe(1);
    expect(result.skippedLowSignal).toBeUndefined();
    expect(enrichmentStateRow(engine, code.id)?.status).toBe("enriched");
    // …and the scope is complete because it is really enriched.
    const docs = listScopeDocuments(engine.db, scopeId);
    expect(docs.documents[0]?.enrichmentStatus).toBe("tier_d");
    expect(docs.coverage.graphComplete).toBe(true);
  }, 30_000);

  test("pure separator tables, numeric tables and < 80-char stubs are still skipped", async () => {
    const { engine, human, agent, scopeId } = setup();
    const twice = "|---|---|---|";
    const separatorOnly = await engine.recordEvidence(
      { scopeId, content: `${twice}\n${twice}\n${twice}\n${twice}`, sourceUri: "https://docs.example.com/w33/sep.md" },
      human,
    );
    const numericTable = await engine.recordEvidence(
      {
        scopeId,
        content: [
          "| 12 | 34 | 56 |",
          "|---|---|---|",
          "| 78 | 90 | 12 |",
          "| 34 | 56 | 78 |",
        ].join("\n"),
        sourceUri: "https://docs.example.com/w33/numbers.md",
      },
      human,
    );
    const shortStub = await engine.recordEvidence(
      { scopeId, content: "Ok.", sourceUri: "https://docs.example.com/w33/short-stub.md" },
      human,
    );
    const symbolSoup = await engine.recordEvidence(
      {
        scopeId,
        content: "{|} => )); ;; ,,, ... {{{ }}} <<< >>> ### %%% +++ === --- ***".repeat(2),
        sourceUri: "https://docs.example.com/w33/symbols.md",
      },
      human,
    );

    const llm = mockLlm(() => ({ entities: [], relations: [], claims: [] }));
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    // Zero LLM calls: every one of these is a stub.
    expect(llm.extractionCalls().length).toBe(0);
    expect(result.processedChunks).toBe(0);
    expect(result.skippedLowSignal).toBe(4);
    for (const stub of [separatorOnly, numericTable, shortStub, symbolSoup]) {
      expect(enrichmentStateRow(engine, stub.id)?.status).toBe("skipped_low_signal");
      expect(enrichmentStateRow(engine, stub.id)?.model_id).toBe("system:low-signal");
    }
    const docs = listScopeDocuments(engine.db, scopeId);
    expect(docs.coverage.graphComplete).toBe(true);
    expect(docs.coverage.skippedLowSignalChunks).toBe(4);
    expect(docs.coverage.enrichedChunks).toBe(0);
    expect(docs.documents.every((doc) => doc.enrichmentStatus === "skipped_low_signal")).toBe(true);
  }, 30_000);
});

/* ------------------------------- 6. skipped rows are immune to model switches */

describe("Wave 33B — skipped rows are terminal across models", () => {
  test("a different modelId never re-queues a skipped_low_signal row", async () => {
    const { engine, human, agent, scopeId, ids } = await seedTwoProseTwoStubs();
    const llm = mockLlm(({ userPrompt }) => markerPayload(userPrompt));
    await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    // A model switch re-queues real enrichments only…
    const switched = engine.enrichmentStore.listUnenrichedEvidenceIds(scopeId, {
      modelId: "different-model",
    });
    expect(switched.map((entry) => entry.id).sort()).toEqual([ids.proseA, ids.proseB].sort());
    expect(switched.map((entry) => entry.id)).not.toContain(ids.stubA);
    expect(switched.map((entry) => entry.id)).not.toContain(ids.stubB);

    // …and the scope-wide queue (no modelId) is empty: nothing is pending.
    expect(engine.enrichmentStore.listUnenrichedEvidenceIds(scopeId)).toEqual([]);
    expect(ids.stubA.length).toBeGreaterThan(0);
    expect(human.principalId).toBeTruthy();
  }, 30_000);
});

/* -------------------------------- 7. the coverage memo watches skipped flips */

describe("Wave 33B — coverage watermark watches the skipped count", () => {
  test("flipping a row between skipped_low_signal and enriched invalidates immediately", async () => {
    const { engine, human, agent, scopeId, ids } = await seedTwoProseTwoStubs();
    const llm = mockLlm(({ userPrompt }) => markerPayload(userPrompt));
    await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    // Prime the memo with the settled answer.
    const first = listScopeDocuments(engine.db, scopeId).coverage;
    expect(first.enrichedChunks).toBe(2);
    expect(first.skippedLowSignalChunks).toBe(2);
    expect(first.graphComplete).toBe(true);

    // Flip ONE stub to `enriched` in place: same row, same `content_hash`, same
    // `enriched_at` — only `status` changes, so only the skipped component of
    // the watermark can catch it.
    engine.db
      .prepare(`UPDATE enrichment_state SET status = 'enriched' WHERE evidence_id = ?`)
      .run(ids.stubA);
    const flipped = listScopeDocuments(engine.db, scopeId).coverage;
    expect(flipped.enrichedChunks).toBe(3);
    expect(flipped.skippedLowSignalChunks).toBe(1);
    expect(flipped.graphComplete).toBe(true);
    const coreAfterFlip = queryGraphCore(engine.db, scopeId).stats;
    expect(coreAfterFlip.enrichedEvidence).toBe(3);
    expect(coreAfterFlip.skippedLowSignalEvidence).toBe(1);

    // Flip it back: the memo must move again, immediately.
    engine.db
      .prepare(`UPDATE enrichment_state SET status = 'skipped_low_signal' WHERE evidence_id = ?`)
      .run(ids.stubA);
    const restored = listScopeDocuments(engine.db, scopeId).coverage;
    expect(restored.enrichedChunks).toBe(2);
    expect(restored.skippedLowSignalChunks).toBe(2);
    expect(queryGraphCore(engine.db, scopeId).stats.skippedLowSignalEvidence).toBe(2);
    expect(enrichmentStateRow(engine, ids.stubA)?.status).toBe("skipped_low_signal");
    expect(ids.stubB.length).toBeGreaterThan(0);
    expect(human.principalId).toBeTruthy();
  }, 30_000);
});
