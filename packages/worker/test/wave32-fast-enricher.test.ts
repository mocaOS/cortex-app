/**
 * Wave 32 slice 32W-3 — Tier D extraction packing, low-signal accounting and
 * Auto-KG retirement (updated by Wave 33B: Tier D is one unified pipeline).
 *
 * The proofs below are hermetic (in-memory SQLite, scripted model, zero network):
 *
 *  1. The one canonical Tier D packs twelve ~600-char chunks of one document
 *     into a **single** LLM call, and every verbatim quote still lands on the
 *     exact `evidence_id` chunk it came from. Passing the deprecated
 *     `profile: "full"` / `"fast"` compat field changes nothing.
 *  2. The extraction prompt is `GRAPH_EXTRACT_SYSTEM_PROMPT` (and
 *     `FAST_GRAPH_EXTRACT_SYSTEM_PROMPT` is the same string), and an active
 *     ontology is compiled into it.
 *  3. `skippedLowSignal` and `skippedAlreadyEnriched` report separate, exact
 *     counts that still sum into `skippedChunks`, and a skipped stub is stamped
 *     `enrichment_state.status = 'skipped_low_signal'` at zero LLM cost.
 *  4. `retireAutoScaffolding` defaults to `true` and prunes stale `ent_auto_*` /
 *     `co_occurs` scaffolding once Tier D typed entities and relations exist —
 *     leaving LLM typed knowledge (and a typed edge hung on an auto node)
 *     intact and `entity_degrees` exact. `retireAutoScaffolding: false` opts
 *     out explicitly.
 *  5. A batch-level model failure (truncated JSON) never poisons healthy
 *     neighbours: a >4-chunk batch asks for the wider 4096-token budget and,
 *     when it still throws, bisects until the failing chunk is isolated — one
 *     broken chunk counts as exactly one `failedChunks`, never a whole batch.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  ONTOLOGY_SCHEMA_VERSION,
  generateKeypair,
  normalizeAutoEntityName,
  renderOntologyPromptSection,
  type PrincipalKeypair,
  type ScopeOntology,
} from "@mocaos/cortex-core";

import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GRAPH_EXTRACT_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  ensureGraphEnrichmentSchema,
  type CompilerLlmClient,
} from "../src/index.ts";
import { FAST_GRAPH_EXTRACT_SYSTEM_PROMPT, extractionOutputTokenBudget } from "../src/enricher.ts";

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
  const human = generateKeypair("human:wave32w3", "human");
  const agent = generateKeypair("agent:wave32w3", "agent", "machine-1", "human:wave32w3");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  return { engine, human, agent, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

interface MockCall {
  systemPrompt: string;
  userPrompt: string;
}

/** Scripted extraction model: `handle` answers every non-community prompt. */
function mockLlm(handle: (call: MockCall) => unknown): {
  client: CompilerLlmClient;
  calls: MockCall[];
} {
  const calls: MockCall[] = [];
  const client: CompilerLlmClient = {
    model: "mock-wave32w3-v1",
    endpointLabel: "mock://wave32w3",
    async completeJson(systemPrompt, userPrompt) {
      const call = { systemPrompt, userPrompt };
      calls.push(call);
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return {
          json: { title: "Wave 32 cluster", summary: "A cluster summary for the fast-enricher test." },
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
      return {
        json: handle(call),
        usage: { inputTokens: 30, outputTokens: 10 },
      };
    },
  };
  return { client, calls };
}

const CHUNK_COUNT = 12;
const PACK_SOURCE = "https://docs.example.com/aurora-runbook.md";

/**
 * One ~600-char chunk of the same document. Every chunk carries a unique,
 * zero-padded reference token (`value V00` … `value V11`) so a quote can never
 * be a prefix of another chunk's quote and chunk-exactness is unambiguous.
 */
function chunkText(index: number): string {
  const pad = String(index).padStart(2, "0");
  const filler =
    "The platform team records each ledger entry with its version, owner and rollout status in the shared runbook. ";
  let text = `Chunk ${pad} of the Aurora Ledger runbook. `;
  while (text.length < 540) text += filler;
  text += `The recorded reference is value V${pad} for this entry.`;
  return text;
}

/** The fenced chunk blocks a prompt actually carries, with their batch index. */
function fencedChunks(userPrompt: string): Array<{ index: number; text: string }> {
  return [...userPrompt.matchAll(/<<<CORTEX_CHUNK_(\d+)>>>\n([\s\S]*?)\n<<<END_CHUNK_\d+>>>/g)].map(
    (match) => ({ index: Number(match[1]), text: match[2] ?? "" }),
  );
}

/** Answer the batch it was actually given: entities, a relation and one claim per chunk. */
function extractionPayloadFor(userPrompt: string): unknown {
  const chunks = fencedChunks(userPrompt);
  const indexes = chunks.map((chunk) => chunk.index);
  const entityIndexes = indexes.length > 0 ? indexes : [0];
  const claims: Array<Record<string, unknown>> = [];
  for (const chunk of chunks) {
    const match = /value V(\d+)/.exec(chunk.text);
    if (!match) continue;
    const quote = match[0];
    claims.push({
      claimKey: `aurora_ledger#reference_${String(match[1])}`,
      kind: "fact",
      content: `The Aurora Ledger records reference ${quote}.`,
      quote,
      chunk: chunk.index,
    });
  }
  return {
    entities: [
      {
        name: "Aurora Ledger",
        type: "Technology",
        aliases: ["Aurora"],
        chunks: entityIndexes,
      },
      { name: "Fleet Gateway", type: "Product", chunks: entityIndexes },
    ],
    relations: [
      {
        source: "Aurora Ledger",
        target: "Fleet Gateway",
        predicate: "PART_OF",
        chunks: [0],
      },
    ],
    claims,
  };
}

async function runPackingFixture(profile?: "full" | "fast"): Promise<{
  engine: CortexEngine;
  scopeId: string;
  result: Awaited<ReturnType<GraphEnrichmentWorker["run"]>>;
  llm: ReturnType<typeof mockLlm>;
  evidenceIds: string[];
}> {
  const { engine, human, agent, scopeId } = setup();
  const evidenceIds: string[] = [];
  for (let index = 0; index < CHUNK_COUNT; index += 1) {
    const evidence = await engine.recordEvidence(
      { scopeId, content: chunkText(index), sourceUri: PACK_SOURCE },
      human,
    );
    evidenceIds.push(evidence.id);
  }
  const llm = mockLlm(({ userPrompt }) => extractionPayloadFor(userPrompt));
  const result = await new GraphEnrichmentWorker({
    engine,
    signer: agent,
    llm: llm.client,
    scopeId,
    concurrency: 1,
    ...(profile ? { profile } : {}),
  }).run();
  return { engine, scopeId, result, llm, evidenceIds };
}

/* --------------------------------------- 1. unified Tier D single-call packing */

describe("Wave 32 — Tier D extraction packing (unified by Wave 33B)", () => {
  test("the one Tier D packs 12 same-document chunks into one call and keeps chunk-exact provenance", async () => {
    expect(chunkText(0).length).toBeGreaterThan(500);

    // No `profile` option at all: the compact pipeline is the only Tier D.
    const unified = await runPackingFixture();
    // The deprecated compat field is a pure no-op in both spellings.
    const legacyFull = await runPackingFixture("full");
    const legacyFast = await runPackingFixture("fast");

    const extractionCalls = (fixture: Awaited<ReturnType<typeof runPackingFixture>>) =>
      fixture.llm.calls.filter((call) => call.systemPrompt === GRAPH_EXTRACT_SYSTEM_PROMPT);

    const unifiedCalls = extractionCalls(unified);
    // One call covers all twelve chunks, whatever `profile` a client sent.
    expect(unifiedCalls.length).toBe(1);
    expect(extractionCalls(legacyFull).length).toBe(1);
    expect(extractionCalls(legacyFast).length).toBe(1);
    expect(unifiedCalls[0]?.userPrompt).toContain("<<<CORTEX_CHUNK_11>>>");
    expect(unifiedCalls[0]?.userPrompt).toContain("value V11");
    // The whole document is one batch, so every chunk rides in the same call.
    expect(unifiedCalls[0]?.userPrompt).toContain("<<<CORTEX_CHUNK_0>>>");
    expect(unifiedCalls[0]?.userPrompt).toContain("<<<CORTEX_CHUNK_5>>>");
    // Single-document batches keep the historical plain fence format.
    expect(unifiedCalls[0]?.userPrompt).not.toContain('source="');

    // The compact prompt is *the* prompt; the deprecated alias is the same
    // string and the verbose `contexts` rewrite is gone for good.
    expect(FAST_GRAPH_EXTRACT_SYSTEM_PROMPT).toBe(GRAPH_EXTRACT_SYSTEM_PROMPT);
    expect(GRAPH_EXTRACT_SYSTEM_PROMPT.startsWith("You are the Cortex graph extractor.")).toBe(true);
    expect(GRAPH_EXTRACT_SYSTEM_PROMPT).not.toContain('"contexts"');

    expect(unified.result.processedChunks).toBe(CHUNK_COUNT);
    expect(unified.result.failedChunks).toBe(0);
    expect(legacyFull.result.processedChunks).toBe(CHUNK_COUNT);
    expect(legacyFast.result.processedChunks).toBe(CHUNK_COUNT);

    // Every claim quote resolves to its own evidence chunk: the model cited a
    // batch index, and the worker maps that index back through the batch plan.
    const facts = unified.engine.listBeliefs(unified.scopeId).filter((belief) => belief.kind === "fact");
    expect(facts.length).toBe(CHUNK_COUNT);
    for (let index = 0; index < CHUNK_COUNT; index += 1) {
      const pad = String(index).padStart(2, "0");
      const quote = `value V${pad}`;
      const belief = facts.find((candidate) => {
        const quotes = candidate.metadata?.quotes;
        return Array.isArray(quotes) && quotes.length === 1 && quotes[0] === quote;
      });
      expect(belief).toBeDefined();
      if (belief === undefined) continue;
      const parents = unified.engine.db
        .prepare(`SELECT parent_id FROM derivations WHERE child_id = ?`)
        .all<{ parent_id: string }>(belief.id)
        .map((row) => row.parent_id);
      expect(parents).toEqual([unified.evidenceIds[index]!]);
      expect(belief.content).toBe(`The Aurora Ledger records reference ${quote}.`);
    }
  }, 30_000);

  test("compiles the active ontology into the unified prompt only", async () => {
    const ontology: ScopeOntology = {
      schemaVersion: ONTOLOGY_SCHEMA_VERSION,
      entityTypes: {
        Person: { description: "A human being acting as an individual." },
        Organization: { description: "A company or institution." },
      },
      edgeTypes: { WORKS_FOR: { description: "Employed by an organization." } },
      edgeTypeMap: [
        { sourceType: "Person", targetType: "Organization", allowedPredicates: ["WORKS_FOR"] },
      ],
      allowOtherPredicates: false,
    };

    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Ada Lovelace works for Acme Corporation on the engine team and reviews the quarterly release notes for the platform.",
        sourceUri: "https://docs.example.com/fast-ontology.md",
      },
      human,
    );
    const llm = mockLlm(() => ({ entities: [], relations: [], claims: [] }));
    await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      profile: "fast",
      ontology,
    }).run();

    const extraction = llm.calls.find(
      (call) => call.systemPrompt.startsWith(GRAPH_EXTRACT_SYSTEM_PROMPT),
    );
    expect(extraction).toBeDefined();
    expect(extraction?.systemPrompt).toBe(
      `${GRAPH_EXTRACT_SYSTEM_PROMPT}\n\n${renderOntologyPromptSection(ontology)}`,
    );
    expect(extraction?.systemPrompt).toContain("WORKS_FOR");
    // Neither exported constant is mutated.
    expect(FAST_GRAPH_EXTRACT_SYSTEM_PROMPT).not.toContain("Ontology (cortex/ontology@1)");
    expect(GRAPH_EXTRACT_SYSTEM_PROMPT).not.toContain("Ontology (cortex/ontology@1)");
  }, 30_000);
});

/* ------------------------------------------------ 2. skipped reason breakdown */

describe("Wave 32 — transparent skipped reason breakdown", () => {
  test("counts low-signal and already-enriched chunks separately", async () => {
    const { engine, human, agent, scopeId } = setup();
    const fresh = await engine.recordEvidence(
      { scopeId, content: chunkText(0), sourceUri: "https://docs.example.com/fresh.md" },
      human,
    );
    const already = await engine.recordEvidence(
      { scopeId, content: chunkText(1), sourceUri: "https://docs.example.com/already.md" },
      human,
    );
    const lowSignal = await engine.recordEvidence(
      { scopeId, content: "Ok.", sourceUri: "https://docs.example.com/low-signal.md" },
      human,
    );

    ensureGraphEnrichmentSchema(engine.db);
    engine.db
      .prepare(
        `INSERT INTO enrichment_state
         (evidence_id, scope_id, content_hash, model_id, entities_extracted,
          relations_extracted, beliefs_extracted, enriched_at)
         VALUES (?, ?, ?, ?, 0, 0, 0, ?)`,
      )
      .run(already.id, scopeId, already.contentHash, "mock-wave32w3-v1", Date.now());

    const llm = mockLlm(({ userPrompt }) => extractionPayloadFor(userPrompt));
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    expect(result.skippedLowSignal).toBe(1);
    expect(result.skippedAlreadyEnriched).toBe(1);
    expect(result.skippedChunks).toBe(2);
    expect(result.totalChunks).toBe(3);
    expect(result.processedChunks).toBe(1);

    const extractionCalls = llm.calls.filter(
      (call) => call.systemPrompt === GRAPH_EXTRACT_SYSTEM_PROMPT,
    );
    expect(extractionCalls.length).toBe(1);
    expect(extractionCalls[0]?.userPrompt).toContain("<<<CORTEX_CHUNK_0>>>");
    expect(extractionCalls[0]?.userPrompt).toContain("value V00");
    expect(extractionCalls[0]?.userPrompt).not.toContain("value V01");
    expect(extractionCalls[0]?.userPrompt).not.toContain("Ok.");
    // The low-signal row was never sent to the model, but it stays governed and
    // is now stamped `skipped_low_signal` (Wave 33B honest accounting).
    expect(lowSignal.status).toBe("active");
    const marked = engine.db
      .prepare(
        `SELECT status, model_id FROM enrichment_state WHERE evidence_id = ?`,
      )
      .get<{ status: string; model_id: string }>(fresh.id);
    expect(marked?.status).toBe("enriched");
    const lowSignalState = engine.db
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
      }>(lowSignal.id);
    expect(lowSignalState?.status).toBe("skipped_low_signal");
    expect(lowSignalState?.model_id).toBe("system:low-signal");
    expect(lowSignalState?.entities_extracted).toBe(0);
    expect(lowSignalState?.relations_extracted).toBe(0);
    expect(lowSignalState?.beliefs_extracted).toBe(0);
  }, 30_000);
});

/* ------------------------------------------------- 3. auto-KG scaffolding retire */

const RETIRE_SOURCE = "https://docs.example.com/tier-d.md";

interface ScaffoldingFixture {
  engine: CortexEngine;
  scopeId: string;
  agent: PrincipalKeypair;
}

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

function seedLlmEntity(
  engine: CortexEngine,
  scopeId: string,
  id: string,
  name: string,
  kind: string,
): void {
  engine.db
    .prepare(
      `INSERT OR REPLACE INTO entities
       (id, scope_id, name, normalized_name, kind, created_at, created_by,
        description, aliases_json, source_evidence_ids_json)
       VALUES (?, ?, ?, ?, ?, ?, 'llm:seed', NULL, '[]', '[]')`,
    )
    .run(id, scopeId, name, normalizeAutoEntityName(name), kind, Date.now());
}

/**
 * Seeds the Tier A scaffolding a legacy Auto-KG run leaves behind, next to the
 * Tier D knowledge a previous extraction wrote.
 */
async function scaffoldingFixture(options: { tierD?: boolean } = {}): Promise<ScaffoldingFixture> {
  const tierD = options.tierD !== false;
  const { engine, human, agent, scopeId } = setup();
  ensureGraphEnrichmentSchema(engine.db);
  const evidence = await engine.recordEvidence(
    { scopeId, content: chunkText(0), sourceUri: RETIRE_SOURCE },
    human,
  );

  // Two orphan scaffolding hubs, connected only by a stale co_occurs edge.
  seedAutoEntity(engine, scopeId, "ent_auto_zephyr_beacon", "Zephyr Beacon");
  seedAutoEntity(engine, scopeId, "ent_auto_quartz_lantern", "Quartz Lantern");
  // A scaffolding node that still carries a *typed* edge: it must survive.
  seedAutoEntity(engine, scopeId, "ent_auto_nimbus_anchor", "Nimbus Anchor");
  // A scaffolding node with no relation but a non-auto entity link: survives.
  seedAutoEntity(engine, scopeId, "ent_auto_onyx_marker", "Onyx Marker");
  // Tier D knowledge from an earlier run.
  if (tierD) seedLlmEntity(engine, scopeId, "ent_llm_seed_meridian", "Meridian Vault", "Technology");

  engine.writeGateway.insertRelation({
    id: "rel_auto_zephyr_quartz",
    scopeId,
    fromEntityId: "ent_auto_zephyr_beacon",
    toEntityId: "ent_auto_quartz_lantern",
    predicate: "co_occurs",
    weight: 7,
    createdAt: Date.now(),
  });
  if (tierD) {
    engine.writeGateway.insertRelation({
      id: "rel_typed_nimbus_meridian",
      scopeId,
      fromEntityId: "ent_auto_nimbus_anchor",
      toEntityId: "ent_llm_seed_meridian",
      predicate: "MEMBER_OF",
      weight: 1,
      createdAt: Date.now(),
    });
  }
  engine.writeGateway.insertEntityLink({
    id: "el_llm_onyx_marker_probe",
    scopeId,
    subjectType: "evidence",
    subjectId: evidence.id,
    entityId: "ent_auto_onyx_marker",
    relation: "mentions",
    createdAt: Date.now(),
  });

  return { engine, scopeId, agent };
}

/** Tier D extraction output: the typed entities and relation for this run. */
function tierDPayload(): unknown {
  return {
    entities: [
      { name: "Aurora Ledger", type: "Technology", aliases: ["Aurora"], chunks: [0] },
      { name: "Fleet Gateway", type: "Product", chunks: [0] },
    ],
    relations: [
      { source: "Aurora Ledger", target: "Fleet Gateway", predicate: "PART_OF", chunks: [0] },
    ],
    claims: [],
  };
}

function entityIds(engine: CortexEngine, scopeId: string): string[] {
  return engine.db
    .prepare(`SELECT id FROM entities WHERE scope_id = ? ORDER BY id ASC`)
    .all<{ id: string }>(scopeId)
    .map((row) => row.id);
}

function predicates(engine: CortexEngine, scopeId: string): string[] {
  return engine.db
    .prepare(`SELECT predicate FROM relations WHERE scope_id = ? ORDER BY predicate ASC, id ASC`)
    .all<{ predicate: string }>(scopeId)
    .map((row) => row.predicate);
}

/** `entity_degrees` rows as `id:degree` strings, sorted for a stable compare. */
function degreeRows(engine: CortexEngine, scopeId: string): string[] {
  return engine.db
    .prepare(
      `SELECT entity_id, degree FROM entity_degrees WHERE scope_id = ? ORDER BY entity_id ASC`,
    )
    .all<{ entity_id: string; degree: number }>(scopeId)
    .map((row) => `${row.entity_id}:${row.degree}`);
}

/** The same degrees rebuilt straight from `relations` (the source of truth). */
function expectedDegreeRows(engine: CortexEngine, scopeId: string): string[] {
  return engine.db
    .prepare(
      `SELECT entity_id, COUNT(*) AS degree FROM (
         SELECT from_entity_id AS entity_id FROM relations WHERE scope_id = ?
         UNION ALL
         SELECT to_entity_id AS entity_id FROM relations WHERE scope_id = ?
       ) GROUP BY entity_id ORDER BY entity_id ASC`,
    )
    .all<{ entity_id: string; degree: number }>(scopeId, scopeId)
    .map((row) => `${row.entity_id}:${row.degree}`);
}

describe("Wave 32 — Auto-KG scaffolding retirement", () => {
  test("retires stale ent_auto_* / co_occurs rows once Tier D typed knowledge exists", async () => {
    const { engine, scopeId, agent } = await scaffoldingFixture();
    const llm = mockLlm(() => tierDPayload());

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      profile: "fast",
      retireAutoScaffolding: true,
    }).run();

    expect(result.failedChunks).toBe(0);
    // The stale co_occurs edge and its two now-orphaned hubs are gone.
    expect(result.retiredAutoRelations).toBe(1);
    expect(result.retiredAutoEntities).toBe(2);

    const ids = entityIds(engine, scopeId);
    expect(ids).not.toContain("ent_auto_zephyr_beacon");
    expect(ids).not.toContain("ent_auto_quartz_lantern");
    // A typed edge hung on an auto node keeps that node alive.
    expect(ids).toContain("ent_auto_nimbus_anchor");
    // A non-auto entity link keeps that node alive even without a relation.
    expect(ids).toContain("ent_auto_onyx_marker");
    // LLM typed entities are never touched.
    expect(ids).toContain("ent_llm_seed_meridian");
    expect(ids.some((id) => id.startsWith("ent_llm_") && id !== "ent_llm_seed_meridian")).toBe(true);

    // No co_occurs scaffolding left; the typed relations are intact.
    expect(predicates(engine, scopeId)).toEqual(["MEMBER_OF", "PART_OF"]);
    const typed = engine.db
      .prepare(
        `SELECT from_entity_id, to_entity_id, predicate FROM relations
         WHERE scope_id = ? ORDER BY predicate ASC`,
      )
      .all<{ from_entity_id: string; to_entity_id: string; predicate: string }>(scopeId);
    expect(typed).toContainEqual({
      from_entity_id: "ent_auto_nimbus_anchor",
      to_entity_id: "ent_llm_seed_meridian",
      predicate: "MEMBER_OF",
    });

    // The degree cache was refreshed from the surviving relations, exactly.
    expect(degreeRows(engine, scopeId)).toEqual(expectedDegreeRows(engine, scopeId));
    expect(degreeRows(engine, scopeId)).toHaveLength(4);
    expect(degreeRows(engine, scopeId).some((row) => row.startsWith("ent_auto_zephyr"))).toBe(false);
    expect(degreeRows(engine, scopeId).some((row) => row.startsWith("ent_auto_quartz"))).toBe(false);
    expect(degreeRows(engine, scopeId)).toContain("ent_auto_nimbus_anchor:1");
  }, 30_000);

  test("keeps scaffolding when no Tier D typed knowledge exists yet", async () => {
    const { engine, scopeId, agent } = await scaffoldingFixture({ tierD: false });
    const llm = mockLlm(() => ({ entities: [], relations: [], claims: [] }));

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      profile: "fast",
    }).run();

    expect(result.failedChunks).toBe(0);
    expect(result.retiredAutoEntities).toBeUndefined();
    expect(result.retiredAutoRelations).toBeUndefined();
    const ids = entityIds(engine, scopeId);
    expect(ids).toContain("ent_auto_zephyr_beacon");
    expect(ids).toContain("ent_auto_quartz_lantern");
    expect(predicates(engine, scopeId)).toEqual(["co_occurs"]);
  }, 30_000);

  test("every Tier D run retires scaffolding by default", async () => {
    const { engine, scopeId, agent } = await scaffoldingFixture();
    const llm = mockLlm(() => tierDPayload());

    // No `profile`, no explicit `retireAutoScaffolding`: the default is on.
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    expect(result.retiredAutoRelations).toBe(1);
    expect(result.retiredAutoEntities).toBe(2);
    const ids = entityIds(engine, scopeId);
    expect(ids).not.toContain("ent_auto_zephyr_beacon");
    expect(ids).not.toContain("ent_auto_quartz_lantern");
    expect(predicates(engine, scopeId)).toEqual(["MEMBER_OF", "PART_OF"]);
  }, 30_000);

  test("retireAutoScaffolding: false opts out explicitly", async () => {
    const { engine, scopeId, agent } = await scaffoldingFixture();
    const llm = mockLlm(() => tierDPayload());

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      retireAutoScaffolding: false,
    }).run();

    expect(result.failedChunks).toBe(0);
    expect(result.retiredAutoEntities).toBeUndefined();
    expect(result.retiredAutoRelations).toBeUndefined();
    const ids = entityIds(engine, scopeId);
    expect(ids).toContain("ent_auto_zephyr_beacon");
    expect(ids).toContain("ent_auto_quartz_lantern");
    expect(predicates(engine, scopeId)).toContain("co_occurs");
  }, 30_000);
});

/* ------------------------------- 5. batch-level failure bisection */

interface BisectCall {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
}

/**
 * Scripted extraction model that also records the `maxTokens` budget of every
 * call, so a test can prove the output cap a batch was given. `handle` answers
 * every non-community prompt; throwing from it models a truncated completion.
 */
function mockBisectLlm(handle: (call: { userPrompt: string; maxTokens: number }) => unknown): {
  client: CompilerLlmClient;
  calls: BisectCall[];
} {
  const calls: BisectCall[] = [];
  const client: CompilerLlmClient = {
    model: "mock-wave32w3-bisect-v1",
    endpointLabel: "mock://wave32w3-bisect",
    async completeJson(systemPrompt, userPrompt, maxTokens) {
      calls.push({ systemPrompt, userPrompt, maxTokens: maxTokens ?? 0 });
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return {
          json: {
            title: "Wave 32 cluster",
            summary: "A cluster summary for the bisection test.",
          },
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
      return {
        json: handle({ userPrompt, maxTokens: maxTokens ?? 0 }),
        usage: { inputTokens: 30, outputTokens: 10 },
      };
    },
  };
  return { client, calls };
}

/** Records one evidence row per content string, in order, and returns their ids. */
async function recordChunks(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
  contents: readonly string[],
  sourceUri: string,
): Promise<string[]> {
  const ids: string[] = [];
  for (const content of contents) {
    const evidence = await engine.recordEvidence({ scopeId, content, sourceUri }, human);
    ids.push(evidence.id);
  }
  return ids;
}

function enrichedEvidenceIds(engine: CortexEngine, scopeId: string): string[] {
  return engine.db
    .prepare(`SELECT evidence_id FROM enrichment_state WHERE scope_id = ? ORDER BY evidence_id ASC`)
    .all<{ evidence_id: string }>(scopeId)
    .map((row) => row.evidence_id);
}

/** The number of fenced chunks a prompt carries. */
function fencedChunkCount(userPrompt: string): number {
  return fencedChunks(userPrompt).length;
}

const TRUNCATION_ERROR = new Error(
  "LLM JSON truncated: Unexpected end of JSON input while parsing object",
);

describe("Wave 32 — batch-level failure bisection", () => {
  test("a truncated 8-chunk fast batch is bisected into 4 + 4 and enriches every chunk", async () => {
    const { engine, human, agent, scopeId } = setup();
    const contents = Array.from({ length: 8 }, (_, index) => chunkText(index));
    const evidenceIds = await recordChunks(engine, human, scopeId, contents, PACK_SOURCE);

    // A >4-chunk call always "truncates" — exactly the production failure.
    const llm = mockBisectLlm(({ userPrompt }) => {
      if (fencedChunkCount(userPrompt) > 4) throw TRUNCATION_ERROR;
      return extractionPayloadFor(userPrompt);
    });

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      profile: "fast",
    }).run();

    // Nobody is booked as failed: the parent 8-chunk batch was never counted.
    expect(result.failedChunks).toBe(0);
    expect(result.processedChunks).toBe(8);

    const wide = llm.calls.filter((call) => fencedChunkCount(call.userPrompt) === 8);
    expect(wide.length).toBe(1);
    // Wave 34: the output budget scales with the pack — an 8-chunk call asks
    // for 768 + 8·420 = 4,128 tokens, well above the old fixed 4,096 ceiling.
    expect(wide[0]?.maxTokens).toBe(extractionOutputTokenBudget(8));
    expect(wide[0]?.maxTokens).toBeGreaterThan(4_096);

    // The bisecting retry shows up as two independent 4-chunk calls, and every
    // extraction call keeps the scaled budget (a dense post-bisection batch can
    // need it just as much as the parent).
    const halves = llm.calls.filter((call) => fencedChunkCount(call.userPrompt) === 4);
    expect(halves.length).toBeGreaterThanOrEqual(2);
    expect(halves.every((call) => call.maxTokens === extractionOutputTokenBudget(4))).toBe(true);
    expect(
      llm.calls
        .filter((call) => call.systemPrompt === GRAPH_EXTRACT_SYSTEM_PROMPT)
        .every(
          (call) =>
            call.maxTokens === extractionOutputTokenBudget(fencedChunkCount(call.userPrompt)),
        ),
    ).toBe(true);
    // The two halves together carry all eight chunks exactly once.
    const covered = halves
      .flatMap((call) => fencedChunks(call.userPrompt))
      .map((chunk) => /value V(\d\d)/.exec(chunk.text)?.[1])
      .filter((token): token is string => token !== undefined)
      .sort();
    expect(covered).toEqual(["00", "01", "02", "03", "04", "05", "06", "07"]);

    // All eight chunks are marked enriched, and each one carries its belief.
    expect(enrichedEvidenceIds(engine, scopeId).sort()).toEqual([...evidenceIds].sort());
    const facts = engine.listBeliefs(scopeId).filter((belief) => belief.kind === "fact");
    for (let index = 0; index < 8; index += 1) {
      const quote = `value V${String(index).padStart(2, "0")}`;
      const belief = facts.find((candidate) => {
        const quotes = candidate.metadata?.quotes;
        return Array.isArray(quotes) && quotes.length === 1 && quotes[0] === quote;
      });
      expect(belief).toBeDefined();
    }
  }, 30_000);

  test("bisection isolates one permanently broken chunk instead of failing its neighbours", async () => {
    const { engine, human, agent, scopeId } = setup();
    const brokenIndex = 2;
    const brokenMarker = "BROKEN-SENTINEL";
    const contents = Array.from({ length: 4 }, (_, index) =>
      index === brokenIndex
        ? `${chunkText(index)} ${brokenMarker}`
        : chunkText(index),
    );
    const evidenceIds = await recordChunks(
      engine,
      human,
      scopeId,
      contents,
      "https://docs.example.com/bisect-broken.md",
    );

    // The model chokes on the one poisoned chunk in any multi-chunk call; every
    // batch without it answers normally.
    const llm = mockBisectLlm(({ userPrompt }) => {
      const poisoned = fencedChunks(userPrompt).some((chunk) =>
        chunk.text.includes(brokenMarker),
      );
      if (poisoned) throw TRUNCATION_ERROR;
      return extractionPayloadFor(userPrompt);
    });

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      profile: "fast",
    }).run();

    // Exactly one chunk failed — never the whole 4-chunk batch.
    expect(result.failedChunks).toBe(1);
    expect(result.processedChunks).toBe(3);

    const brokenId = evidenceIds[brokenIndex]!;
    const healthyIds = evidenceIds.filter((_, index) => index !== brokenIndex);
    expect(enrichedEvidenceIds(engine, scopeId).sort()).toEqual([...healthyIds].sort());
    expect(enrichedEvidenceIds(engine, scopeId)).not.toContain(brokenId);

    // Bisection actually walked down to the single poisoned chunk.
    const sizes = llm.calls
      .filter((call) => call.systemPrompt === FAST_GRAPH_EXTRACT_SYSTEM_PROMPT)
      .map((call) => fencedChunkCount(call.userPrompt));
    expect(sizes).toContain(4);
    expect(sizes).toContain(2);
    expect(sizes).toContain(1);

    // The three healthy chunks still carry their own beliefs.
    const facts = engine.listBeliefs(scopeId).filter((belief) => belief.kind === "fact");
    for (const index of [0, 1, 3]) {
      const quote = `value V${String(index).padStart(2, "0")}`;
      const belief = facts.find((candidate) => {
        const quotes = candidate.metadata?.quotes;
        return Array.isArray(quotes) && quotes.length === 1 && quotes[0] === quote;
      });
      expect(belief).toBeDefined();
    }
  }, 30_000);
});
