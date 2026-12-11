/**
 * Wave 31 slice D — live wiring of Wave 30 primitives into the enricher.
 *
 * Four proofs, each against a real `CortexEngine` and a scripted LLM (zero
 * network, zero model downloads, zero embedder):
 *
 *  1. Phase 2 runs the deterministic `entity-resolution.ts` blocking pass: an
 *     identity/MinHash-LSH duplicate pair at Jaccard >= 0.9 is folded into one
 *     node with **zero** adjudication calls, while the pre-existing SQL
 *     alias-join consolidation keeps running.
 *  2. The optional `decisionClient` only ever sees the ambiguous residue, and
 *     it triages it fail-open: a positive verdict merges, a negative verdict
 *     leaves both nodes, and a throwing endpoint changes nothing.
 *  3. An active `ScopeOntology` is compiled into the extraction system prompt
 *     (`GRAPH_EXTRACT_SYSTEM_PROMPT` stays byte-identical) and enforced on the
 *     write path: `edgeTypeMap` + subtype inheritance drop disallowed relations
 *     and store allowed ones under the ontology's canonical predicate.
 *  4. `detailPass: true` issues exactly one compact second call and only the
 *     quote-verified concrete value becomes a belief; the second, unquoted value
 *     is dropped. With `detailPass` off no second call is made at all.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  ONTOLOGY_SCHEMA_VERSION,
  float32ToBytes,
  generateKeypair,
  normalizeAutoEntityName,
  quantizeBinary,
  renderOntologyPromptSection,
  uint32ToBytes,
  validateScopeOntology,
  type PrincipalKeypair,
  type ScopeOntology,
  type SystemOneDecisionsClient,
} from "@mocaos/cortex-core";

import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GRAPH_EXTRACT_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  ensureGraphEnrichmentSchema,
  type CompilerLlmClient,
} from "../src/index.ts";
import { DETAIL_PASS_SYSTEM_PROMPT } from "../src/enricher.ts";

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
  const human = generateKeypair("human:wave31d", "human");
  const agent = generateKeypair("agent:wave31d", "agent", "machine-1", "human:wave31d");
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
    model: "mock-wave31d-v1",
    endpointLabel: "mock://wave31d",
    async completeJson(systemPrompt, userPrompt) {
      const call = { systemPrompt, userPrompt };
      calls.push(call);
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return {
          json: { title: "Wave 31 cluster", summary: "A cluster summary for the wiring test." },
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

/** Deterministic decision client stub over the `SystemOneDecisionsClient` shape. */
function mockDecisionClient(handler: (input: string) => number): {
  client: SystemOneDecisionsClient;
  calls: string[];
} {
  const calls: string[] = [];
  const client = {
    id: "decision:mock-wave31d",
    endpoint: "mock://systemone",
    async decide(request: {
      input: string;
      questions: ReadonlyArray<{ id?: string; kind: string }>;
    }) {
      calls.push(request.input);
      const probability = handler(request.input);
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

function entityCount(engine: CortexEngine, scopeId: string): number {
  const row = engine.db
    .prepare(`SELECT COUNT(*) AS n FROM entities WHERE scope_id = ?`)
    .get<{ n: number }>(scopeId);
  return row?.n ?? 0;
}

/* ------------------------------------------------------------------ 1. LSH */

const K8S_CONTENT = [
  "Kubernetes Cluster Controller deployment note.",
  "The Kubernetes Cluster Controllers run the container fleet for the platform.",
  "Operators treat both spellings as one control plane component.",
].join(" ");

describe("Wave 31D — phase 2 deterministic entity resolution", () => {
  test("auto-merges an LSH >= 0.9 duplicate pair with zero LLM calls", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      { scopeId, content: K8S_CONTENT, sourceUri: "https://docs.example.com/k8s.md" },
      human,
    );

    const llm = mockLlm(() => ({
      entities: [
        {
          name: "Kubernetes Cluster Controller",
          type: "Technology",
          description: "Control plane component.",
          chunks: [0],
        },
        {
          name: "Kubernetes Cluster Controllers",
          type: "Technology",
          description: "Plural spelling of the same controller.",
          chunks: [0],
        },
      ],
      relations: [],
      claims: [],
    }));

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    expect(result.failedChunks).toBe(0);
    // The deterministic channel (Jaccard exactly 0.9, one shared LSH band)
    // merged the pair; nothing was left for an adjudicator.
    expect(result.lshAutoMerged).toBe(1);
    expect(result.aliasesMerged).toBeGreaterThanOrEqual(1);
    expect(result.decisionTriaged).toBeUndefined();

    const rows = engine.db
      .prepare(`SELECT name FROM entities WHERE scope_id = ?`)
      .all<{ name: string }>(scopeId);
    expect(rows.length).toBe(1);
    expect(rows[0]?.name.toLowerCase()).toContain("kubernetes cluster controller");

    // One extraction call and no second pass: Phase 2 costs zero LLM calls.
    expect(llm.calls.length).toBe(1);
  }, 30_000);
});

/* ------------------------------------------------- 2. decision-client triage */

const HELIOS_CONTENT = [
  "Helios telemetry service operations note.",
  "The Helios Telemetry Service and the Helios Telemetry Services share one on-call rotation.",
  "Operators treat the two names as the same telemetry pipeline.",
].join(" ");

async function runHeliosPair(decisionClient: SystemOneDecisionsClient): Promise<{
  engine: CortexEngine;
  scopeId: string;
  result: Awaited<ReturnType<GraphEnrichmentWorker["run"]>>;
}> {
  const { engine, human, agent, scopeId } = setup();
  await engine.recordEvidence(
    { scopeId, content: HELIOS_CONTENT, sourceUri: "https://docs.example.com/helios.md" },
    human,
  );
  const llm = mockLlm(() => ({
    entities: [
      {
        name: "Helios Telemetry Service",
        type: "Technology",
        description: "Telemetry pipeline.",
        chunks: [0],
      },
      {
        name: "Helios Telemetry Services",
        type: "Technology",
        description: "Plural spelling of the pipeline.",
        chunks: [0],
      },
    ],
    relations: [],
    claims: [],
  }));
  const result = await new GraphEnrichmentWorker({
    engine,
    signer: agent,
    llm: llm.client,
    scopeId,
    concurrency: 1,
    decisionClient,
  }).run();
  return { engine, scopeId, result };
}

describe("Wave 31D — decision-client triage of the ambiguous residue", () => {
  test("a positive verdict merges the ambiguous pair", async () => {
    const decisions = mockDecisionClient(() => 0.92);
    const { engine, scopeId, result } = await runHeliosPair(decisions.client);

    expect(result.decisionTriaged).toBeGreaterThanOrEqual(1);
    expect(result.aliasesMerged).toBeGreaterThanOrEqual(1);
    expect(entityCount(engine, scopeId)).toBe(1);
    // One `decide()` per unordered pair, never one per direction.
    expect(decisions.calls.length).toBe(1);
    expect(decisions.calls[0]).toContain("Helios Telemetry Service");
    expect(decisions.calls[0]).toContain("Helios Telemetry Services");
  }, 30_000);

  test("a negative verdict keeps both entities distinct", async () => {
    const decisions = mockDecisionClient(() => 0.2);
    const { engine, scopeId, result } = await runHeliosPair(decisions.client);

    expect(result.decisionTriaged).toBeGreaterThanOrEqual(1);
    expect(result.lshAutoMerged).toBeUndefined();
    expect(entityCount(engine, scopeId)).toBe(2);
    expect(decisions.calls.length).toBe(1);
  }, 30_000);

  test("an endpoint error is fail-open: the run completes and merges nothing", async () => {
    const client = {
      id: "decision:mock-throwing",
      endpoint: "mock://systemone",
      async decide(): Promise<never> {
        throw new Error("SystemOneDecisionsClient: HTTP 503 unavailable");
      },
    } as unknown as SystemOneDecisionsClient;

    const { engine, scopeId, result } = await runHeliosPair(client);

    expect(result.failedChunks).toBe(0);
    expect(result.phase).toBe("completed");
    expect(result.decisionTriaged).toBeGreaterThanOrEqual(1);
    expect(entityCount(engine, scopeId)).toBe(2);
  }, 30_000);
});

/* ---------------------------------------------------------- 3. ScopeOntology */

const ENGINEERING_ONTOLOGY: ScopeOntology = {
  schemaVersion: ONTOLOGY_SCHEMA_VERSION,
  entityTypes: {
    Person: { description: "A human being acting as an individual." },
    Engineer: { description: "An engineer employed by an organization.", parent: "Person" },
    Organization: { description: "A company or institution." },
    Product: { description: "A product or platform." },
  },
  edgeTypes: {
    WORKS_FOR: { description: "Employed by an organization." },
    MAINTAINS: { description: "Maintains a product.", synonyms: ["maintains_repo"] },
    REGULATES: { description: "Regulates an entity." },
  },
  edgeTypeMap: [
    { sourceType: "Person", targetType: "Organization", allowedPredicates: ["WORKS_FOR"] },
    { sourceType: "Person", targetType: "Product", allowedPredicates: ["MAINTAINS"] },
  ],
  allowOtherPredicates: false,
};

const ONTOLOGY_CONTENT = [
  "Ada Lovelace is an engineer at Acme Corporation.",
  "She maintains the Cortex Engine and personally regulates its quarterly releases.",
].join(" ");

describe("Wave 31D — scope ontology prompt compilation and write enforcement", () => {
  test("compiles the ontology into the system prompt and enforces it on relations", async () => {
    expect(validateScopeOntology(ENGINEERING_ONTOLOGY).valid).toBe(true);
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      { scopeId, content: ONTOLOGY_CONTENT, sourceUri: "https://docs.example.com/ontology.md" },
      human,
    );

    const llm = mockLlm(() => ({
      entities: [
        { name: "Ada Lovelace", type: "Engineer", description: "Engineer at Acme.", chunks: [0] },
        { name: "Acme Corporation", type: "Organization", description: "Employer.", chunks: [0] },
        { name: "Cortex Engine", type: "Product", description: "The engine product.", chunks: [0] },
      ],
      relations: [
        {
          source: "Ada Lovelace",
          target: "Acme Corporation",
          predicate: "works_at",
          description: "Employed by Acme.",
          chunks: [0],
        },
        {
          source: "Ada Lovelace",
          target: "Cortex Engine",
          predicate: "maintains_repo",
          description: "Maintains the engine.",
          chunks: [0],
        },
        {
          // Person -> Product is restricted to MAINTAINS, so REGULATES is dropped.
          source: "Ada Lovelace",
          target: "Cortex Engine",
          predicate: "regulates",
          description: "Regulates the release train.",
          chunks: [0],
        },
        {
          // No edge rule names Organization -> Product: the write is rejected.
          source: "Acme Corporation",
          target: "Cortex Engine",
          predicate: "works_for",
          description: "Institution works for a product (nonsense).",
          chunks: [0],
        },
      ],
      claims: [],
    }));

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      ontology: ENGINEERING_ONTOLOGY,
    }).run();

    // 1. The compiled prompt: unchanged built-in constant + rendered section.
    const compiled = `${GRAPH_EXTRACT_SYSTEM_PROMPT}\n\n${renderOntologyPromptSection(
      ENGINEERING_ONTOLOGY,
    )}`;
    expect(llm.calls[0]?.systemPrompt).toBe(compiled);
    expect(llm.calls[0]?.systemPrompt).toContain("Engineer");
    expect(llm.calls[0]?.systemPrompt).toContain("extends Person");
    expect(llm.calls[0]?.systemPrompt).toContain("MAINTAINS");
    expect(llm.calls[0]?.systemPrompt).toContain("Edge rules");
    // The shared constant itself is never mutated.
    expect(GRAPH_EXTRACT_SYSTEM_PROMPT).not.toContain("Ontology (cortex/ontology@1)");

    // 2. Deterministic write enforcement: two writes dropped, two stored.
    const relations = engine.db
      .prepare(
        `SELECT predicate, schema_version FROM relations
         WHERE scope_id = ? ORDER BY predicate ASC`,
      )
      .all<{ predicate: string; schema_version: string | null }>(scopeId);
    expect(relations.map((row) => row.predicate)).toEqual(["MAINTAINS", "WORKS_FOR"]);
    for (const relation of relations) {
      expect(relation.schema_version).toBe("cortex/relation-schema@1");
    }
    expect(result.ontologyRejectedRelations).toBe(2);
    // `maintains_repo` is the ontology's declared synonym, not an OTHER:<verb>.
    expect(relations.some((row) => row.predicate.startsWith("OTHER:"))).toBe(false);
  }, 30_000);
});

/* ------------------------------------------------------- 4. two-pass detail */

const DETAIL_QUOTE = "99.95% availability SLA";
const DETAIL_CONTENT = [
  "The Fleet Gateway contract carries a 99.95% availability SLA for the platform.",
  "The contract renews in 2027 and the quota is capped at 12 requests per second.",
].join(" ");

const DETAIL_BELIEF = "The Fleet Gateway carries a 99.95% availability SLA.";

function detailPayload(): unknown {
  return {
    entities: [
      { name: "Fleet Gateway", type: "Product", description: "Gateway product.", chunks: [0] },
    ],
    claims: [
      {
        claimKey: "fleet_gateway#availability_sla",
        kind: "fact",
        content: DETAIL_BELIEF,
        quote: DETAIL_QUOTE,
        chunk: 0,
      },
      {
        // `renews in 2028` is not in the evidence: the quote fails verbatim
        // verification, so this claim must never become a belief.
        claimKey: "fleet_gateway#renewal",
        kind: "fact",
        content: "The Fleet Gateway renews in 2028.",
        quote: "renews in 2028",
        chunk: 0,
      },
    ],
  };
}

function primaryPayload(): unknown {
  return {
    entities: [
      { name: "Fleet Gateway", type: "Product", description: "Gateway product.", chunks: [0] },
    ],
    relations: [],
    claims: [],
  };
}

describe("Wave 31D — optional two-pass detail extraction", () => {
  test("detailPass: true runs one concrete-value pass and asserts only verified quotes", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      { scopeId, content: DETAIL_CONTENT, sourceUri: "https://docs.example.com/sla.md" },
      human,
    );

    const llm = mockLlm(({ systemPrompt }) =>
      systemPrompt === DETAIL_PASS_SYSTEM_PROMPT ? detailPayload() : primaryPayload(),
    );

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      detailPass: true,
      // Wave 36: this proof pins the *detail pass* belief count; the
      // independent zero-LLM L3 value-claim pass is covered by
      // `wave36-ingest-phase3.test.ts` and is opted out here.
      deterministicValueClaims: false,
    }).run();

    const detailCalls = llm.calls.filter(
      (call) => call.systemPrompt === DETAIL_PASS_SYSTEM_PROMPT,
    );
    expect(detailCalls.length).toBe(1);
    expect(detailCalls[0]?.userPrompt).toContain("<<<CORTEX_CHUNK_0>>>");
    expect(llm.calls[0]?.systemPrompt).toBe(GRAPH_EXTRACT_SYSTEM_PROMPT);

    expect(result.beliefsAsserted).toBe(1);
    const facts = engine.listBeliefs(scopeId).filter((belief) => belief.kind === "fact");
    expect(facts.length).toBe(1);
    expect(facts[0]?.claimKey).toBe("fleet_gateway#availability_sla");
    expect(facts[0]?.content).toBe(DETAIL_BELIEF);
    expect(facts[0]?.metadata?.quotes).toEqual([DETAIL_QUOTE]);
  }, 30_000);

  test("detailPass defaults to false: no second pass is issued", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      { scopeId, content: DETAIL_CONTENT, sourceUri: "https://docs.example.com/sla-default.md" },
      human,
    );

    const llm = mockLlm(() => primaryPayload());

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      // Wave 36: with the detail pass off this proof expects the primary pass
      // to assert nothing; the zero-LLM L3 value-claim pass has its own proof.
      deterministicValueClaims: false,
    }).run();

    expect(llm.calls.length).toBe(1);
    expect(llm.calls[0]?.systemPrompt).toBe(GRAPH_EXTRACT_SYSTEM_PROMPT);
    expect(result.beliefsAsserted).toBe(0);
    expect(result.failedChunks).toBe(0);
  }, 30_000);
});

/* --------------------------------------------------------------------------
 * Review regressions (7 independent production defects)
 * ------------------------------------------------------------------------ */

/** Minimal, snake-cased seed of one scope entity (optionally with aliases). */
function seedEntity(
  engine: CortexEngine,
  scopeId: string,
  input: {
    id: string;
    name: string;
    kind: string;
    createdBy?: string;
    createdAt?: number;
    aliases?: string[];
  },
): void {
  ensureGraphEnrichmentSchema(engine.db);
  engine.db
    .prepare(
      `INSERT OR REPLACE INTO entities
       (id, scope_id, name, normalized_name, kind, created_at, created_by,
        description, aliases_json, source_evidence_ids_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]')`,
    )
    .run(
      input.id,
      scopeId,
      input.name,
      normalizeAutoEntityName(input.name),
      input.kind,
      input.createdAt ?? Date.now(),
      input.createdBy ?? "llm:seed",
      `Seeded ${input.name}.`,
      JSON.stringify(input.aliases ?? []),
    );
  const registerAlias = engine.db.prepare(
    `INSERT OR REPLACE INTO entity_aliases (scope_id, normalized_alias, entity_id, alias_display)
     VALUES (?, ?, ?, ?)`,
  );
  for (const alias of [input.name, ...(input.aliases ?? [])]) {
    const normalized = normalizeAutoEntityName(alias);
    if (normalized.length === 0) continue;
    registerAlias.run(scopeId, normalized, input.id, alias);
  }
}

/** Minimal relation seed between two existing entities. */
function seedRelation(
  engine: CortexEngine,
  scopeId: string,
  fromId: string,
  toId: string,
  predicate: string,
): void {
  engine.db
    .prepare(
      `INSERT OR REPLACE INTO relations
       (id, scope_id, from_entity_id, to_entity_id, predicate, belief_id, weight,
        created_at, description, source_evidence_ids_json, schema_version)
       VALUES (?, ?, ?, ?, ?, NULL, 1, ?, NULL, '[]', 'cortex/relation-schema@1')`,
    )
    .run(`rel_seed_${fromId}_${predicate}_${toId}`, scopeId, fromId, toId, predicate, Date.now());
}

/** Stores a real `entity_vectors` row so the resolver's semantic channel sees it. */
function seedEntityVector(
  engine: CortexEngine,
  scopeId: string,
  entityId: string,
  vector: readonly number[],
): void {
  ensureGraphEnrichmentSchema(engine.db);
  const floats = Float32Array.from(vector);
  engine.enrichmentStore.upsertEntityVector({
    entityId,
    scopeId,
    embedderId: "mock-embedder",
    dim: floats.length,
    textSummary: `summary for ${entityId}`,
    binary: uint32ToBytes(quantizeBinary(floats)),
    float: float32ToBytes(floats),
  });
}

function emptyExtractionLlm(): { client: CompilerLlmClient; calls: MockCall[] } {
  return mockLlm(() => ({ entities: [], relations: [], claims: [] }));
}

describe("Wave 31D review — ontology subtype preservation across runs", () => {
  test("a stored scope ontology keeps canonical subtype kinds and never falsely rejects", async () => {
    const { engine, human, agent } = setup();
    const scope = engine.createScope({
      name: "Acme engineering",
      kind: "team",
      ontology: ENGINEERING_ONTOLOGY,
    });
    const scopeId = scope.id;
    // The scope row (not the options) must be the ontology source here.
    expect(scope.ontology?.schemaVersion).toBe(ONTOLOGY_SCHEMA_VERSION);

    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Ada Lovelace is an engineer at Acme Corporation today, and she documents the engine team's roadmap each quarter.",
        sourceUri: "https://docs.example.com/steady-1.md",
      },
      human,
    );

    const run1Llm = mockLlm(() => ({
      entities: [
        // Lowercase ontology names: matching is case-insensitive.
        { name: "Ada Lovelace", type: "engineer", description: "Engineer at Acme.", chunks: [0] },
        { name: "Acme Corporation", type: "organization", description: "Employer.", chunks: [0] },
      ],
      relations: [
        {
          source: "Ada Lovelace",
          target: "Acme Corporation",
          predicate: "works_at",
          description: "Employed by Acme.",
          chunks: [0],
        },
      ],
      claims: [],
    }));

    const run1 = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: run1Llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    expect(run1.failedChunks).toBe(0);
    expect(run1.ontologyRejectedRelations ?? 0).toBe(0);
    const kindRows = engine.db
      .prepare(`SELECT normalized_name, kind FROM entities WHERE scope_id = ? ORDER BY normalized_name`)
      .all<{ normalized_name: string; kind: string }>(scopeId);
    expect(kindRows).toEqual([
      { normalized_name: "acme corporation", kind: "Organization" },
      { normalized_name: "ada lovelace", kind: "Engineer" },
    ]);

    // Run 2: a *new* document references both entities without re-declaring
    // their types. The stored ontology subtype must carry the inheritance, so
    // the WORKS_FOR write is allowed and nothing is falsely rejected.
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Ada Lovelace works for Acme Corporation on the engine team and reviews the quarterly release notes for the platform.",
        sourceUri: "https://docs.example.com/steady-2.md",
      },
      human,
    );

    const run2Llm = mockLlm(() => ({
      entities: [],
      relations: [
        {
          source: "Ada Lovelace",
          target: "Acme Corporation",
          predicate: "WORKS_FOR",
          description: "Employed by Acme.",
          chunks: [0],
        },
      ],
      claims: [],
    }));

    const run2 = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: run2Llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    expect(run2.failedChunks).toBe(0);
    expect(run2.relationsUpserted).toBe(1);
    expect(run2.ontologyRejectedRelations ?? 0).toBe(0);
    expect(entityCount(engine, scopeId)).toBe(2);
    const ada = engine.db
      .prepare(`SELECT kind FROM entities WHERE scope_id = ? AND normalized_name = 'ada lovelace'`)
      .get<{ kind: string }>(scopeId);
    expect(ada?.kind).toBe("Engineer");
  }, 30_000);
});

describe("Wave 31D review — malformed ontology fails open", () => {
  test("an invalid ontology is ignored and the batch still enriches with the built-in schema", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Cortex Engine is maintained by Ada Lovelace for the platform, and the team documents every release in the runbook today.",
        sourceUri: "https://docs.example.com/malformed.md",
      },
      human,
    );
    const malformed = {
      schemaVersion: "cortex/ontology@0",
      entityTypes: { engineer: { description: "" } },
      edgeTypes: { maintains: { description: "" } },
      allowOtherPredicates: "yes",
    } as unknown as ScopeOntology;
    expect(validateScopeOntology(malformed).valid).toBe(false);

    const llm = mockLlm(() => ({
      entities: [
        { name: "Cortex Engine", type: "Product", description: "Engine.", chunks: [0] },
        { name: "Ada Lovelace", type: "Person", description: "Engineer.", chunks: [0] },
      ],
      relations: [
        {
          source: "Ada Lovelace",
          target: "Cortex Engine",
          predicate: "works_at",
          description: "Built-in synonym.",
          chunks: [0],
        },
      ],
      claims: [],
    }));

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      ontology: malformed,
    }).run();

    expect(result.failedChunks).toBe(0);
    expect(result.phase).toBe("completed");
    // The malformed ontology never reached the prompt or the write path.
    expect(llm.calls[0]?.systemPrompt).toBe(GRAPH_EXTRACT_SYSTEM_PROMPT);
    expect(result.ontologyRejectedRelations).toBeUndefined();
    const relations = engine.db
      .prepare(`SELECT predicate FROM relations WHERE scope_id = ?`)
      .all<{ predicate: string }>(scopeId);
    expect(relations.map((row) => row.predicate)).toEqual(["WORKS_FOR"]);
  }, 30_000);
});

describe("Wave 31D review — embedding alignment on the selected entities", () => {
  test("embeddings stored for the selected ids drive the semantic channel", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content: "Aurora Ledger and Zephyr Payments are described in this operations note.",
        sourceUri: "https://docs.example.com/vectors.md",
      },
      human,
    );
    seedEntity(engine, scopeId, { id: "ent_seed_aurora", name: "Aurora Ledger", kind: "Technology" });
    seedEntity(engine, scopeId, {
      id: "ent_seed_zephyr",
      name: "Zephyr Payments",
      kind: "Technology",
    });
    // Disjoint names, identical vectors: only the embedding channel can pair them.
    seedEntityVector(engine, scopeId, "ent_seed_aurora", [0.5, 0.5, 0.5, 0.5]);
    seedEntityVector(engine, scopeId, "ent_seed_zephyr", [0.5, 0.5, 0.5, 0.5]);

    const decisions = mockDecisionClient(() => 0.97);
    const llm = emptyExtractionLlm();
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      decisionClient: decisions.client,
    }).run();

    expect(result.failedChunks).toBe(0);
    expect(result.decisionTriaged).toBe(1);
    expect(decisions.calls.length).toBe(1);
    expect(entityCount(engine, scopeId)).toBe(1);
  }, 30_000);
});

describe("Wave 31D review — cancellation and transaction hygiene", () => {
  test("an abort during consolidating stops resolution before any merge", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      { scopeId, content: K8S_CONTENT, sourceUri: "https://docs.example.com/abort.md" },
      human,
    );
    const llm = mockLlm(() => ({
      entities: [
        { name: "Kubernetes Cluster Controller", type: "Technology", chunks: [0] },
        { name: "Kubernetes Cluster Controllers", type: "Technology", chunks: [0] },
      ],
      relations: [],
      claims: [],
    }));

    const controller = new AbortController();
    let aborted = false;
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      signal: controller.signal,
      onProgress: (progress) => {
        if (!aborted && progress.phase === "consolidating") {
          aborted = true;
          controller.abort();
        }
      },
    }).run();

    expect(aborted).toBe(true);
    expect(result.phase).toBe("cancelled");
    expect(result.lshAutoMerged).toBeUndefined();
    expect(entityCount(engine, scopeId)).toBe(2);
  }, 30_000);
});

describe("Wave 31D review — derived rows of a merged loser", () => {
  test("an LSH auto-merge leaves zero orphan entity_vectors", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content: "Kubernetes Cluster Controller notes for the derived vector cleanup case.",
        sourceUri: "https://docs.example.com/orphans.md",
      },
      human,
    );
    seedEntity(engine, scopeId, {
      id: "ent_seed_controller_old",
      name: "Kubernetes Cluster Controller",
      kind: "Technology",
      createdAt: 1_000,
    });
    seedEntity(engine, scopeId, {
      id: "ent_seed_controller_new",
      name: "Kubernetes Cluster Controllers",
      kind: "Technology",
      createdAt: 2_000,
    });
    seedEntityVector(engine, scopeId, "ent_seed_controller_old", [1, 0, 0, 0]);
    seedEntityVector(engine, scopeId, "ent_seed_controller_new", [0, 1, 0, 0]);

    const llm = emptyExtractionLlm();
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    expect(result.lshAutoMerged).toBe(1);
    expect(entityCount(engine, scopeId)).toBe(1);
    // Equal degree, so the older node is the canonical survivor.
    const survivor = engine.db
      .prepare(`SELECT id FROM entities WHERE scope_id = ?`)
      .get<{ id: string }>(scopeId);
    expect(survivor?.id).toBe("ent_seed_controller_old");

    const orphans = engine.db
      .prepare(
        `SELECT COUNT(*) AS n FROM entity_vectors v
         WHERE NOT EXISTS (SELECT 1 FROM entities e WHERE e.id = v.entity_id)`,
      )
      .get<{ n: number }>();
    expect(orphans?.n).toBe(0);
  }, 30_000);
});

describe("Wave 31D review — canonical merge direction", () => {
  test("a newer one-edge duplicate never absorbs an older hub; one decide per pair", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content: "Helios telemetry operations note covering hub and duplicate spellings.",
        sourceUri: "https://docs.example.com/canonical.md",
      },
      human,
    );
    // A: the older hub with 2 relations; B: a newer 3-relation node.
    seedEntity(engine, scopeId, {
      id: "ent_seed_helios_old",
      name: "Helios Telemetry Service",
      kind: "Technology",
      createdAt: 1_000,
    });
    seedEntity(engine, scopeId, {
      id: "ent_seed_helios_new",
      name: "Helios Telemetry Services",
      kind: "Technology",
      createdAt: 2_000,
    });
    for (const [index, suffix] of ["alpha", "beta", "gamma", "delta"].entries()) {
      seedEntity(engine, scopeId, {
        id: `ent_seed_team_${suffix}`,
        name: `Telemetry Team ${suffix.toUpperCase()}`,
        kind: "Organization",
        createdBy: "human:seed",
        createdAt: 500 + index,
      });
    }
    seedRelation(engine, scopeId, "ent_seed_helios_old", "ent_seed_team_alpha", "PART_OF");
    seedRelation(engine, scopeId, "ent_seed_helios_new", "ent_seed_team_beta", "PART_OF");
    seedRelation(engine, scopeId, "ent_seed_helios_new", "ent_seed_team_gamma", "PART_OF");
    seedRelation(engine, scopeId, "ent_seed_helios_new", "ent_seed_team_delta", "PART_OF");

    const decisions = mockDecisionClient(() => 0.95);
    const llm = emptyExtractionLlm();
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      decisionClient: decisions.client,
    }).run();

    expect(result.decisionTriaged).toBe(1);
    expect(decisions.calls.length).toBe(1);
    // Higher relation degree wins the canonical direction (3 > 2), regardless
    // of which entity happened to be the resolver's "incoming" side.
    const survivor = engine.db
      .prepare(`SELECT id FROM entities WHERE scope_id = ? AND normalized_name LIKE 'helios%'`)
      .all<{ id: string }>(scopeId);
    expect(survivor.map((row) => row.id)).toEqual(["ent_seed_helios_new"]);
    const rewired = engine.db
      .prepare(`SELECT COUNT(*) AS n FROM relations WHERE scope_id = ? AND from_entity_id = ?`)
      .get<{ n: number }>(scopeId, "ent_seed_helios_new");
    expect(rewired?.n).toBe(4);
    const loserRelations = engine.db
      .prepare(`SELECT COUNT(*) AS n FROM relations WHERE scope_id = ? AND from_entity_id = ?`)
      .get<{ n: number }>(scopeId, "ent_seed_helios_old");
    expect(loserRelations?.n).toBe(0);
  }, 30_000);
});

describe("Wave 31D review — entity_degrees refresh", () => {
  test("extraction refreshes the derived degree cache", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Colborn Bell founded the Museum of Crypto Art in 2020, and the degree probe documents the founders of the virtual museum.",
        sourceUri: "https://docs.example.com/degrees.md",
      },
      human,
    );
    const llm = mockLlm(() => ({
      entities: [
        { name: "Colborn Bell", type: "Person", chunks: [0] },
        { name: "Museum of Crypto Art", type: "Organization", chunks: [0] },
      ],
      relations: [
        {
          source: "Colborn Bell",
          target: "Museum of Crypto Art",
          predicate: "founded",
          chunks: [0],
        },
      ],
      claims: [],
    }));

    const gatewaySpy = spyOn(engine.writeGateway, "recomputeScopeDegrees");
    const engineHook = engine as unknown as {
      recomputeScopeDegrees?: (scopeId: string) => number;
    };
    const engineSpy =
      typeof engineHook.recomputeScopeDegrees === "function"
        ? spyOn(engineHook, "recomputeScopeDegrees")
        : undefined;

    try {
      const result = await new GraphEnrichmentWorker({
        engine,
        signer: agent,
        llm: llm.client,
        scopeId,
        concurrency: 1,
      }).run();

      expect(result.relationsUpserted).toBe(1);
      const calls = gatewaySpy.mock.calls.length + (engineSpy?.mock.calls.length ?? 0);
      expect(calls).toBeGreaterThanOrEqual(1);
    } finally {
      engineSpy?.mockRestore();
      gatewaySpy.mockRestore();
    }
  }, 30_000);
});
