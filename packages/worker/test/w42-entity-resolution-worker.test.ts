/**
 * Wave 42 slice C1 — worker entity resolution on the single-build
 * `EntityBlockingIndex`.
 *
 * The Wave 41 `evals/graph-quality` window stress proved the old
 * newest-first `MAX_RESOLUTION_ENTITIES = 5_000` selection dropped every older
 * canonical row once a scope crossed the cap: 200/200 cross-window duplicates
 * were missed. These proofs run the production `entityResolutionPhase()` on a
 * real `GraphEnrichmentWorker` over real in-memory SQLite:
 *
 *  1. **5,200-entity cross-window stress**: 200 older canonicals + 4,800
 *     fillers + 200 newer `llm:` duplicates merge all 200 duplicates into the
 *     older canonicals with zero false merges, inside 5 seconds.
 *  2. **Semantic channel above 1,000 entities**: 1,200 embedded entities with
 *     a planted semantic-only duplicate (different spelling, cosine >= 0.94)
 *     reach the decision client and merge — the old 1,000-embedding cap hid
 *     every vector at this size.
 *  3. **Canonical winner rules**: curated beats an older/higher-degree `llm:`
 *     duplicate, and higher relation degree beats a newer 0-degree duplicate.
 *  4. **AbortSignal**: an aborted run halts cleanly before any merge.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  cosineSimilarity,
  float32ToBytes,
  generateKeypair,
  normalizeAutoEntityName,
  quantizeBinary,
  uint32ToBytes,
  type PrincipalKeypair,
  type SystemOneDecisionsClient,
} from "@mocaos/cortex-core";

import {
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
  const human = generateKeypair("human:w42", "human");
  const agent = generateKeypair("agent:w42", "agent", "w42-1", "human:w42");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  ensureGraphEnrichmentSchema(engine.db);
  return { engine, human, agent, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

function emptyLlm(): CompilerLlmClient {
  return {
    model: "mock-w42-v1",
    endpointLabel: "mock://w42",
    async completeJson() {
      return {
        json: { entities: [], relations: [], claims: [] },
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
  };
}

function mockDecisionClient(): {
  client: SystemOneDecisionsClient;
  calls: string[];
} {
  const calls: string[] = [];
  const client = {
    id: "decision:mock-w42",
    endpoint: "mock://systemone-w42",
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
          probability: 0.97,
        })),
      };
    },
  } as unknown as SystemOneDecisionsClient;
  return { client, calls };
}

/** Calls the private production phase directly on a real worker. */
function runEntityResolution(worker: GraphEnrichmentWorker): Promise<number> {
  const probe = worker as unknown as {
    entityResolutionPhase(): Promise<number>;
  };
  return probe.entityResolutionPhase();
}

function seedEntity(
  engine: CortexEngine,
  scopeId: string,
  input: {
    id: string;
    name: string;
    kind: string;
    createdBy: string;
    createdAt: number;
    aliases?: string[];
  },
): void {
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
      input.createdAt,
      input.createdBy,
      `Seeded ${input.name}.`,
      JSON.stringify(input.aliases ?? []),
    );
}

function seedEntityVector(
  engine: CortexEngine,
  scopeId: string,
  entityId: string,
  vector: Float32Array,
): void {
  engine.enrichmentStore.upsertEntityVector({
    entityId,
    scopeId,
    embedderId: "mock-embedder-w42",
    dim: vector.length,
    textSummary: `summary for ${entityId}`,
    binary: uint32ToBytes(quantizeBinary(vector)),
    float: float32ToBytes(vector),
  });
}

function seedRelation(
  engine: CortexEngine,
  scopeId: string,
  fromId: string,
  toId: string,
  predicate = "PART_OF",
): void {
  engine.db
    .prepare(
      `INSERT OR REPLACE INTO relations
       (id, scope_id, from_entity_id, to_entity_id, predicate, belief_id, weight,
        created_at, description, source_evidence_ids_json, schema_version)
       VALUES (?, ?, ?, ?, ?, NULL, 1, ?, NULL, '[]', 'cortex/relation-schema@1')`,
    )
    .run(`rel_w42_${fromId}_${predicate}_${toId}`, scopeId, fromId, toId, predicate, 1);
}

function countRows(engine: CortexEngine, sql: string, ...args: unknown[]): number {
  const row = engine.db.prepare(sql).get<{ n: number }>(...(args as never[]));
  return Number(row?.n ?? 0);
}

function rademacherVector(seed: number, dim = 128): Float32Array {
  let state = seed >>> 0 || 1;
  const vector = new Float32Array(dim);
  for (let index = 0; index < dim; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    vector[index] = ((state >>> 16) & 1) === 0 ? 1 : -1;
  }
  return vector;
}

/** Near-identical vector: same sign bits, tiny magnitude variation. */
function nearVector(base: Float32Array, seed: number): Float32Array {
  let state = seed >>> 0 || 1;
  const vector = new Float32Array(base.length);
  for (let index = 0; index < base.length; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const magnitude = 1 + (((state >>> 16) & 0xff) / 255) * 0.08;
    vector[index] = Math.sign(base[index] ?? 1) * magnitude;
  }
  return vector;
}

/* ------------------------------------------ 1. 5,200-entity cross-window stress */

describe("Wave 42 C1 — 5,200-entity cross-window stress", () => {
  test("all 200 older canonicals absorb the newer llm duplicates in < 5s", async () => {
    const { engine, agent, scopeId } = setup();
    const pairCount = 200;
    const fillerCount = 4_800;
    const base = 1_700_000_000_000;

    const insert = engine.db.prepare(
      `INSERT OR REPLACE INTO entities
       (id, scope_id, name, normalized_name, kind, created_at, created_by,
        description, aliases_json, source_evidence_ids_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]')`,
    );
    engine.db.transaction(() => {
      for (let index = 0; index < pairCount; index += 1) {
        const pad = String(index + 1).padStart(4, "0");
        const name = `Kestrel Freight ${pad}`;
        insert.run(
          `stress_old_${pad}`,
          scopeId,
          name,
          normalizeAutoEntityName(name),
          "organization",
          base + index,
          "human:w42",
          `Seeded ${name}.`,
          null,
        );
      }
      for (let index = 0; index < fillerCount; index += 1) {
        const pad = String(index + 1).padStart(4, "0");
        const name = `Filler Ledger ${pad}`;
        insert.run(
          `stress_filler_${pad}`,
          scopeId,
          name,
          normalizeAutoEntityName(name),
          "organization",
          base + 1_000 + index,
          "human:w42",
          `Seeded ${name}.`,
          null,
        );
      }
      for (let index = 0; index < pairCount; index += 1) {
        const pad = String(index + 1).padStart(4, "0");
        const canonical = `Kestrel Freight ${pad}`;
        const variant = `${canonical} Incorporated`;
        insert.run(
          `stress_new_${pad}`,
          scopeId,
          variant,
          normalizeAutoEntityName(variant),
          "organization",
          base + 10_000 + index,
          "llm:w42",
          `Seeded ${variant}.`,
          JSON.stringify([canonical]),
        );
      }
    });

    expect(
      countRows(engine, `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ?`, scopeId),
    ).toBe(5_200);

    const worker = new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: emptyLlm(),
      scopeId,
      concurrency: 1,
    });
    const startedAt = performance.now();
    const merged = await runEntityResolution(worker);
    const elapsedMs = performance.now() - startedAt;

    expect(merged).toBeGreaterThanOrEqual(200);
    expect(elapsedMs).toBeLessThan(5_000);
    // All 200 newer duplicates were absorbed …
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id LIKE 'stress\\_new\\_%' ESCAPE '\\'`,
        scopeId,
      ),
    ).toBe(0);
    // … into the 200 older canonicals …
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id LIKE 'stress\\_old\\_%' ESCAPE '\\'`,
        scopeId,
      ),
    ).toBe(pairCount);
    // … with zero false merges on the 4,800 distinct fillers.
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id LIKE 'stress\\_filler\\_%' ESCAPE '\\'`,
        scopeId,
      ),
    ).toBe(fillerCount);
  }, 30_000);
});

/* ------------------------------- 2. semantic embedding channel above 1,000 */

describe("Wave 42 C1 — semantic channel above the old 1,000-entity cap", () => {
  test("1,200 embedded entities surface and merge a semantic-only duplicate", async () => {
    const { engine, agent, scopeId } = setup();
    const fillerCount = 1_198;
    const base = 1_700_000_000_000;
    const canonicalVector = rademacherVector(0x51d3_0001);
    const duplicateVector = nearVector(canonicalVector, 0x51d3_0002);
    expect(cosineSimilarity(canonicalVector, duplicateVector)).toBeGreaterThanOrEqual(0.94);

    const insert = engine.db.prepare(
      `INSERT OR REPLACE INTO entities
       (id, scope_id, name, normalized_name, kind, created_at, created_by,
        description, aliases_json, source_evidence_ids_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]')`,
    );
    engine.db.transaction(() => {
      for (let index = 0; index < fillerCount; index += 1) {
        const suffix = ((index + 1) * 2_654_435_761).toString(36).slice(0, 6);
        const name = `Particle ${String(index + 1).padStart(4, "0")} ${suffix}`;
        insert.run(
          `sem_filler_${index}`,
          scopeId,
          name,
          normalizeAutoEntityName(name),
          "project",
          base + index,
          "human:w42",
          `Seeded ${name}.`,
        );
        seedEntityVector(engine, scopeId, `sem_filler_${index}`, rademacherVector(0x1000_0000 + index));
      }
      // Canonical curated node.
      insert.run(
        "sem_canonical",
        scopeId,
        "Solaris Continuity Platform",
        normalizeAutoEntityName("Solaris Continuity Platform"),
        "project",
        base + 20_000,
        "human:w42",
        "Seeded canonical.",
      );
      seedEntityVector(engine, scopeId, "sem_canonical", canonicalVector);
      // Semantic-only duplicate: different spelling, no lexical overlap,
      // cosine >= 0.94 to the canonical embedding.
      insert.run(
        "sem_duplicate",
        scopeId,
        "Helios Failure Domain",
        normalizeAutoEntityName("Helios Failure Domain"),
        "project",
        base + 30_000,
        "llm:w42",
        "Seeded semantic duplicate.",
      );
      seedEntityVector(engine, scopeId, "sem_duplicate", duplicateVector);
    });

    expect(
      countRows(engine, `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ?`, scopeId),
    ).toBe(1_200);

    const decisions = mockDecisionClient();
    const worker = new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: emptyLlm(),
      scopeId,
      concurrency: 1,
      decisionClient: decisions.client,
    });
    const merged = await runEntityResolution(worker);

    expect(merged).toBe(1);
    expect(decisions.calls.length).toBe(1);
    expect(decisions.calls[0]).toContain("Solaris Continuity Platform");
    expect(decisions.calls[0]).toContain("Helios Failure Domain");
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id = 'sem_duplicate'`,
        scopeId,
      ),
    ).toBe(0);
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id = 'sem_canonical'`,
        scopeId,
      ),
    ).toBe(1);
    // No false merges among the 1,198 fillers.
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id LIKE 'sem\\_filler\\_%' ESCAPE '\\'`,
        scopeId,
      ),
    ).toBe(fillerCount);
  }, 30_000);
});

/* ------------------------------------------- 3. canonical winner ordering */

describe("Wave 42 C1 — canonical winner ordering", () => {
  test("a curated entity always wins over an older higher-degree llm duplicate", async () => {
    const { engine, agent, scopeId } = setup();
    seedEntity(engine, scopeId, {
      id: "ent_hub_target",
      name: "Harbor Operations Group",
      kind: "organization",
      createdBy: "human:w42",
      createdAt: 500,
    });
    // Curated: newer and 0-degree.
    seedEntity(engine, scopeId, {
      id: "ent_curated_aurora",
      name: "Aurora Ledger",
      kind: "organization",
      createdBy: "human:w42",
      createdAt: 5_000,
    });
    // Extractor duplicate: older and with a relation (degree 1 > 0).
    seedEntity(engine, scopeId, {
      id: "ent_llm_aurora_dup",
      name: "Aurora Ledger Incorporated",
      kind: "organization",
      createdBy: "llm:w42",
      createdAt: 1_000,
      aliases: ["Aurora Ledger"],
    });
    seedRelation(engine, scopeId, "ent_llm_aurora_dup", "ent_hub_target");

    const worker = new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: emptyLlm(),
      scopeId,
      concurrency: 1,
    });
    const merged = await runEntityResolution(worker);

    expect(merged).toBe(1);
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id = 'ent_curated_aurora'`,
        scopeId,
      ),
    ).toBe(1);
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id = 'ent_llm_aurora_dup'`,
        scopeId,
      ),
    ).toBe(0);
    // The duplicate's relation was rewired onto the curated survivor.
    const rewired = countRows(
      engine,
      `SELECT COUNT(*) AS n FROM relations
       WHERE scope_id = ? AND from_entity_id = 'ent_curated_aurora'
         AND to_entity_id = 'ent_hub_target'`,
      scopeId,
    );
    expect(rewired).toBe(1);
  }, 30_000);

  test("higher relation degree wins over a newer 0-degree duplicate", async () => {
    const { engine, agent, scopeId } = setup();
    seedEntity(engine, scopeId, {
      id: "ent_hub_target",
      name: "Harbor Operations Group",
      kind: "organization",
      createdBy: "human:w42",
      createdAt: 500,
    });
    // Older 0-degree duplicate.
    seedEntity(engine, scopeId, {
      id: "ent_llm_zephyr_old",
      name: "Zephyr Payments Incorporated",
      kind: "technology",
      createdBy: "llm:w42",
      createdAt: 1_000,
      aliases: ["Zephyr Payments"],
    });
    // Newer duplicate with relation degree 1.
    seedEntity(engine, scopeId, {
      id: "ent_llm_zephyr_hub",
      name: "Zephyr Payments Group",
      kind: "technology",
      createdBy: "llm:w42",
      createdAt: 2_000,
      aliases: ["Zephyr Payments"],
    });
    seedRelation(engine, scopeId, "ent_llm_zephyr_hub", "ent_hub_target");

    const worker = new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: emptyLlm(),
      scopeId,
      concurrency: 1,
    });
    const merged = await runEntityResolution(worker);

    expect(merged).toBe(1);
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id = 'ent_llm_zephyr_hub'`,
        scopeId,
      ),
    ).toBe(1);
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id = 'ent_llm_zephyr_old'`,
        scopeId,
      ),
    ).toBe(0);
  }, 30_000);
});

/* ------------------------- 3b. ambiguous-only candidates join the index */

describe("Wave 42 C1 — ambiguous-only candidates resolve intra-batch", () => {
  test("two same-kind llm duplicates merge while the curated org stays untouched", async () => {
    const { engine, agent, scopeId } = setup();
    seedEntity(engine, scopeId, {
      id: "ent_curated_acme_org",
      name: "Acme",
      kind: "organization",
      createdBy: "human:w42",
      createdAt: 500,
    });
    seedEntity(engine, scopeId, {
      id: "ent_llm_acme_tech",
      name: "Acme",
      kind: "technology",
      createdBy: "llm:w42",
      createdAt: 1_000,
    });
    seedEntity(engine, scopeId, {
      id: "ent_llm_beta_tech",
      name: "Beta",
      kind: "technology",
      createdBy: "llm:w42",
      createdAt: 2_000,
      aliases: ["Acme"],
    });

    const worker = new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: emptyLlm(),
      scopeId,
      concurrency: 1,
    });
    const merged = await runEntityResolution(worker);

    expect(merged).toBe(1);
    // The two same-kind tech duplicates fold into one another …
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND kind = 'technology'`,
        scopeId,
      ),
    ).toBe(1);
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id = 'ent_llm_beta_tech'`,
        scopeId,
      ),
    ).toBe(0);
    // … and the curated organization named "Acme" is untouched.
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id = 'ent_curated_acme_org' AND kind = 'organization'`,
        scopeId,
      ),
    ).toBe(1);
    expect(
      countRows(engine, `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ?`, scopeId),
    ).toBe(2);
  }, 30_000);
});

/* --------------------- 3c. transitive alias-chain convergence in one run */

describe("Wave 42 C1 — transitive alias-chain convergence", () => {
  test("curated Alpha One absorbs X Corp and Gamma Inc in a single run", async () => {
    const { engine, agent, scopeId } = setup();
    seedEntity(engine, scopeId, {
      id: "ent_curated_alpha_one",
      name: "Alpha One",
      kind: "organization",
      createdBy: "human:w42",
      createdAt: 500,
    });
    seedEntity(engine, scopeId, {
      id: "ent_llm_xcorp",
      name: "X Corp",
      kind: "organization",
      createdBy: "llm:w42",
      createdAt: 1_000,
      aliases: ["Alpha One"],
    });
    seedEntity(engine, scopeId, {
      id: "ent_llm_gamma",
      name: "Gamma Inc",
      kind: "organization",
      createdBy: "llm:w42",
      createdAt: 2_000,
      aliases: ["X Corp"],
    });

    const worker = new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: emptyLlm(),
      scopeId,
      concurrency: 1,
    });
    const merged = await runEntityResolution(worker);

    expect(merged).toBe(2);
    expect(
      countRows(engine, `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ?`, scopeId),
    ).toBe(1);
    const survivor = engine.db
      .prepare(`SELECT id, aliases_json FROM entities WHERE scope_id = ?`)
      .get<{ id: string; aliases_json: string | null }>(scopeId);
    expect(survivor?.id).toBe("ent_curated_alpha_one");
    const aliases = JSON.parse(survivor?.aliases_json ?? "[]") as string[];
    expect(aliases).toContain("X Corp");
    expect(aliases).toContain("Gamma Inc");
  }, 30_000);
});

/* ------------------------- 3d. multi-batch incremental indexing (>250) */

describe("Wave 42 C1 — multi-batch incremental indexing", () => {
  test("300 llm pending entities converge across 250-entity batches", async () => {
    const { engine, agent, scopeId } = setup();
    const pairCount = 150;
    const base = 1_700_000_000_000;
    engine.db.transaction(() => {
      for (let index = 0; index < pairCount; index += 1) {
        const pad = String(index + 1).padStart(4, "0");
        const canonical = `Orbit Node ${pad}`;
        seedEntity(engine, scopeId, {
          id: `batch_llm_old_${pad}`,
          name: canonical,
          kind: "technology",
          createdBy: "llm:w42",
          createdAt: base + index,
        });
      }
      for (let index = 0; index < pairCount; index += 1) {
        const pad = String(index + 1).padStart(4, "0");
        const canonical = `Orbit Node ${pad}`;
        seedEntity(engine, scopeId, {
          id: `batch_llm_new_${pad}`,
          name: `${canonical} Incorporated`,
          kind: "technology",
          createdBy: "llm:w42",
          createdAt: base + 500 + index,
          aliases: [canonical],
        });
      }
    });

    expect(
      countRows(engine, `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ?`, scopeId),
    ).toBe(300);

    const worker = new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: emptyLlm(),
      scopeId,
      concurrency: 1,
    });
    const merged = await runEntityResolution(worker);

    expect(merged).toBe(pairCount);
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id LIKE 'batch\\_llm\\_old\\_%' ESCAPE '\\'`,
        scopeId,
      ),
    ).toBe(pairCount);
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id LIKE 'batch\\_llm\\_new\\_%' ESCAPE '\\'`,
        scopeId,
      ),
    ).toBe(0);
  }, 30_000);
});

/* -------------------------------------------------------- 4. abort signal */

describe("Wave 42 C1 — AbortSignal halts cleanly", () => {
  test("an already-aborted signal performs zero merges", async () => {
    const { engine, agent, scopeId } = setup();
    seedEntity(engine, scopeId, {
      id: "ent_llm_abort_a",
      name: "Lyra Telemetry Service",
      kind: "technology",
      createdBy: "llm:w42",
      createdAt: 1_000,
    });
    seedEntity(engine, scopeId, {
      id: "ent_llm_abort_b",
      name: "Lyra Telemetry Service Incorporated",
      kind: "technology",
      createdBy: "llm:w42",
      createdAt: 2_000,
      aliases: ["Lyra Telemetry Service"],
    });

    const controller = new AbortController();
    controller.abort();
    const worker = new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: emptyLlm(),
      scopeId,
      concurrency: 1,
      signal: controller.signal,
    });
    const merged = await runEntityResolution(worker);

    expect(merged).toBe(0);
    expect(
      countRows(engine, `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ?`, scopeId),
    ).toBe(2);
    expect(
      countRows(
        engine,
        `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id IN ('ent_llm_abort_a', 'ent_llm_abort_b')`,
        scopeId,
      ),
    ).toBe(2);
  }, 30_000);
});
