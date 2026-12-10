/**
 * Wave 33 (perf) — the Phase 2 live-corpus fix, pinned hermetically.
 *
 * The freeze this file exists for was observed on the 68,863-chunk /
 * 92,378-entity Coolify container: a connector sync replaced a handful of
 * documents, the daemon started a *scope-wide* enrichment run, and Phase 2
 * (`consolidatePhase` → `retireAutoScaffoldingPhase`) blocked the event loop
 * for tens of seconds — `/health`, `/ui` and `/v1/recall` all timed out.
 *
 * What is proven here, in memory, zero network:
 *
 *  1. **Non-blocking Phase 2.** A scope with 500 `ent_auto_*` scaffolding
 *     entities, 1,000 `co_occurs` relations, 200 typed `ent_llm_*` entities and
 *     200 alias duplicates runs Phase 2 while a 5 ms heartbeat is armed: the
 *     heartbeat fires *inside* the phase, the longest stall stays bounded, and
 *     the retirement pass deletes exactly the stale scaffolding (stale
 *     `co_occurs` + orphaned `ent_auto_*`) while typed knowledge and the
 *     `entity_degrees` cache stay exact.
 *  2. **The split orphan probe is indexed.** `EXPLAIN QUERY PLAN` on the
 *     shipped `RETIRED_ORPHAN_ENTITY_QUERY` seeks
 *     `idx_relations_scope_from`, `idx_relations_scope_to` and
 *     `idx_entity_links_scope_entity`, with zero `SCAN relations`.
 *  3. **One shared `SurfaceResolutionIndex` per run.** `corefPreamble` over
 *     2,000 curated entities × 12 chunks stays far below the 200 ms budget
 *     (it was 15,589 ms on the live corpus when the cascade was rebuilt per
 *     document).
 *  4. **`maybeAutoEnrich` is scoped to changed documents.** A no-op connector
 *     sync starts zero enrichment jobs; a one-document edit starts exactly one
 *     job carrying only the changed `sourceUri`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createServer as createHttpServer, type Server } from "node:http";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  normalizeAutoEntityName,
  openDatabase,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import { createCortexHttpServer, type CortexHttpServer } from "@mocaos/cortex";

import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  ensureGraphEnrichmentSchema,
} from "../src/index.ts";
import { RETIRED_ORPHAN_ENTITY_QUERY } from "../src/enricher.ts";

type Json = Record<string, any>;

const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];
const httpServers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.server.closeAllConnections?.();
    await server.close().catch(() => undefined);
  }
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const server of httpServers.splice(0)) {
    server.closeAllConnections?.();
    server.close();
  }
});

function setup(prefix: string): {
  engine: CortexEngine;
  human: PrincipalKeypair;
  agent: PrincipalKeypair;
  scopeId: string;
} {
  const engine = new CortexEngine();
  engines.push(engine);
  const human = generateKeypair(`human:${prefix}`, "human");
  const agent = generateKeypair(`agent:${prefix}`, "agent", `${prefix}-1`, `human:${prefix}`);
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  return { engine, human, agent, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

/** Scripted Tier D model: one scripted answer for every non-community prompt. */
function mockLlm(payload: unknown = { entities: [], relations: [], claims: [] }): {
  model: string;
  endpointLabel: string;
  completeJson: (systemPrompt: string, userPrompt: string) => Promise<{ json: unknown }>;
} {
  return {
    model: "mock-wave33-phase2",
    endpointLabel: "mock://wave33-phase2",
    async completeJson(systemPrompt: string) {
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return { json: { title: "Cluster", summary: "A cluster summary for the Phase 2 test." } };
      }
      return { json: payload };
    },
  };
}

/* ------------------------------------------------ 1. non-blocking Phase 2 */

interface Phase2Fixture {
  engine: CortexEngine;
  scopeId: string;
  agent: PrincipalKeypair;
  llm: ReturnType<typeof mockLlm>;
}

const PERF_SOURCE = "https://docs.example.com/phase2-perf.md";
const AUTO_HUB_COUNT = 500;
const CO_OCCURS_COUNT = 1_000;
const TYPED_COUNT = 200;
const ALIAS_DUPLICATE_COUNT = 200;

/**
 * Seeds exactly the live-corpus shape: a Tier A scaffolding layer (auto entities
 * + `co_occurs` edges), the Tier D typed layer that supersedes it, and one alias
 * duplicate per typed entity.
 */
async function phase2Fixture(): Promise<Phase2Fixture> {
  const { engine, human, agent, scopeId } = setup("wave33-phase2");
  ensureGraphEnrichmentSchema(engine.db);
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content:
        "Nimbus Vault is a ledger product. It records every settlement in a tamper " +
        "evident log and exposes one idempotent write path for the fleet gateway.",
      sourceUri: PERF_SOURCE,
    },
    human,
  );
  const createdAt = Date.now();
  const insertEntity = engine.db.prepare(
    `INSERT OR REPLACE INTO entities
     (id, scope_id, name, normalized_name, kind, created_at, created_by,
      description, aliases_json, source_evidence_ids_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, '[]', '[]')`,
  );
  const insertAlias = engine.db.prepare(
    `INSERT OR REPLACE INTO entity_aliases
     (scope_id, normalized_alias, entity_id, alias_display)
     VALUES (?, ?, ?, ?)`,
  );
  /**
   * Distinct random suffixes keep the LSH resolver from merging typed nodes
   * whose *prefix* is shared: only the alias duplicate must fold into each
   * canonical node.
   */
  const typedName = (index: number): string =>
    `Typed Node ${(index * 2_654_435_761).toString(36)}`;
  engine.db.transaction(() => {
    for (let index = 0; index < AUTO_HUB_COUNT; index += 1) {
      insertEntity.run(
        `ent_auto_hub_${index}`,
        scopeId,
        `Auto Hub ${index}`,
        normalizeAutoEntityName(`Auto Hub ${index}`),
        "auto",
        createdAt,
        "system:auto-kg",
      );
    }
    for (let index = 0; index < TYPED_COUNT; index += 1) {
      insertEntity.run(
        `ent_llm_typed_${index}`,
        scopeId,
        typedName(index),
        normalizeAutoEntityName(typedName(index)),
        "Technology",
        createdAt,
        "llm:seed",
      );
    }
    for (let index = 0; index < ALIAS_DUPLICATE_COUNT; index += 1) {
      const duplicateName = `Alias Dup ${index}`;
      insertEntity.run(
        `ent_auto_dup_${index}`,
        scopeId,
        duplicateName,
        normalizeAutoEntityName(duplicateName),
        "auto",
        createdAt,
        "system:auto-kg",
      );
      insertAlias.run(
        scopeId,
        normalizeAutoEntityName(duplicateName),
        `ent_llm_typed_${index % TYPED_COUNT}`,
        duplicateName,
      );
    }
  });
  const insertRelation = engine.db.prepare(
    `INSERT OR REPLACE INTO relations
     (id, scope_id, from_entity_id, to_entity_id, predicate, weight, created_at,
      description, source_evidence_ids_json, schema_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
  );
  engine.db.transaction(() => {
    for (let index = 0; index < CO_OCCURS_COUNT; index += 1) {
      const from = index % AUTO_HUB_COUNT;
      const to = (index * 7 + 3) % AUTO_HUB_COUNT;
      insertRelation.run(
        `rel_co_${index}`,
        scopeId,
        `ent_auto_hub_${from}`,
        `ent_auto_hub_${to === from ? (to + 1) % AUTO_HUB_COUNT : to}`,
        "co_occurs",
        1,
        createdAt,
        JSON.stringify([evidence.id]),
      );
    }
    for (let index = 0; index < 50; index += 1) {
      insertRelation.run(
        `rel_typed_${index}`,
        scopeId,
        `ent_llm_typed_${index}`,
        `ent_llm_typed_${index + 1}`,
        "PART_OF",
        1,
        createdAt,
        JSON.stringify([evidence.id]),
      );
    }
  });
  return { engine, scopeId, agent, llm: mockLlm() };
}

function count(engine: CortexEngine, sql: string, ...args: unknown[]): number {
  const row = engine.db.prepare(sql).get<{ n: number }>(...(args as never[]));
  return Number(row?.n ?? 0);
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

describe("Wave 33 perf — Phase 2 never blocks the event loop", () => {
  test("consolidation + scaffolding retirement yield to a 5 ms heartbeat and retire only scaffolding", async () => {
    const fixture = await phase2Fixture();
    const { engine, scopeId, agent } = fixture;

    // Yield instrumentation: `yieldEventLoop()` goes through the global
    // `setImmediate`, so the count is exactly the number of cooperative
    // hand-offs the worker made (0 on the pre-fix synchronous pass).
    const globalSetImmediate = globalThis.setImmediate;
    let yields = 0;
    globalThis.setImmediate = ((callback: (...args: unknown[]) => void, ...args: unknown[]) => {
      yields += 1;
      return globalSetImmediate(callback as never, ...(args as never[]));
    }) as typeof globalThis.setImmediate;

    const beats: number[] = [];
    const heartbeat = setInterval(() => {
      beats.push(Date.now());
    }, 5);
    /** Phase 2 window: the `consolidating` emit … the retirement emit. */
    let phaseStart = 0;
    let phaseEnd = 0;
    let phase2Yields = 0;
    let lastYieldAt = 0;
    try {
      const result = await new GraphEnrichmentWorker({
        engine,
        signer: agent,
        llm: fixture.llm as never,
        scopeId,
        concurrency: 1,
        // Phase 2 in isolation: no extraction call, no synthetic typed writes.
        maxChunks: 0,
        onProgress: (progress) => {
          if (progress.phase === "consolidating" && phaseStart === 0) {
            phaseStart = Date.now();
            lastYieldAt = yields;
          }
          if (
            phaseStart !== 0 &&
            phaseEnd === 0 &&
            (progress.retiredAutoRelations !== undefined ||
              progress.retiredAutoEntities !== undefined)
          ) {
            phaseEnd = Date.now();
            phase2Yields = yields - lastYieldAt;
          }
        },
      }).run();
      clearInterval(heartbeat);
      globalThis.setImmediate = globalSetImmediate;

      expect(result.failedChunks).toBe(0);
      expect(phaseStart).toBeGreaterThan(0);
      expect(phaseEnd).toBeGreaterThan(phaseStart);

      // 1a. The heartbeat really fired *inside* Phase 2, and no single stretch
      //     of the phase held the loop longer than a quarter second.
      const inPhase = beats.filter((at) => at >= phaseStart && at <= phaseEnd);
      expect(inPhase.length).toBeGreaterThanOrEqual(2);
      const points = [phaseStart, ...inPhase, phaseEnd];
      let longestStall = 0;
      for (let index = 1; index < points.length; index += 1) {
        longestStall = Math.max(longestStall, (points[index] as number) - (points[index - 1] as number));
      }
      expect(longestStall).toBeLessThanOrEqual(250);
      // The same bound over the whole run: no phase starves the daemon.
      let longestRunStall = 0;
      for (let index = 1; index < beats.length; index += 1) {
        longestRunStall = Math.max(longestRunStall, (beats[index] as number) - (beats[index - 1] as number));
      }
      expect(longestRunStall).toBeLessThanOrEqual(250);

      // 1b. Phase 2 handed control back repeatedly (never one giant
      //     transaction): batching is observable.
      expect(phase2Yields).toBeGreaterThanOrEqual(4);

      // 1c. Retirement semantics unchanged: stale co_occurs edges and the
      //     orphaned scaffolding hubs are gone …
      expect(result.retiredAutoRelations).toBeGreaterThan(0);
      expect(result.retiredAutoEntities).toBe(AUTO_HUB_COUNT);
      expect(
        count(engine, `SELECT COUNT(*) AS n FROM relations WHERE scope_id = ? AND predicate = 'co_occurs'`, scopeId),
      ).toBe(0);
      expect(
        count(
          engine,
          `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id LIKE 'ent\\_auto\\_hub\\_%' ESCAPE '\\'`,
          scopeId,
        ),
      ).toBe(0);

      // … the 200 alias duplicates folded into their canonical typed node …
      expect(
        count(
          engine,
          `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id LIKE 'ent\\_auto\\_dup\\_%' ESCAPE '\\'`,
          scopeId,
        ),
      ).toBe(0);
      expect(result.aliasesMerged).toBe(ALIAS_DUPLICATE_COUNT);

      // … while every typed LLM entity and every typed relation survived.
      expect(
        count(
          engine,
          `SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND id LIKE 'ent\\_llm\\_%' ESCAPE '\\'`,
          scopeId,
        ),
      ).toBe(TYPED_COUNT);
      expect(
        count(
          engine,
          `SELECT COUNT(*) AS n FROM relations WHERE scope_id = ? AND predicate <> 'co_occurs'`,
          scopeId,
        ),
      ).toBe(50);
      expect(
        count(
          engine,
          `SELECT COUNT(*) AS n FROM relations
           WHERE scope_id = ? AND predicate = 'PART_OF'
             AND from_entity_id LIKE 'ent\\_llm\\_%' ESCAPE '\\'
             AND to_entity_id LIKE 'ent\\_llm\\_%' ESCAPE '\\'`,
          scopeId,
        ),
      ).toBe(50);

      // 1d. The degree cache is exactly the surviving relation graph.
      expect(degreeRows(engine, scopeId)).toEqual(expectedDegreeRows(engine, scopeId));
      expect(degreeRows(engine, scopeId).length).toBeGreaterThan(0);
      expect(degreeRows(engine, scopeId).some((row) => row.startsWith("ent_auto_"))).toBe(false);
    } finally {
      clearInterval(heartbeat);
      globalThis.setImmediate = globalSetImmediate;
    }
  }, 60_000);

  test("the shipped orphan probe is fully indexed on a standalone worker handle (EXPLAIN QUERY PLAN)", () => {
    // A standalone handle: `ensureGraphEnrichmentSchema` is the *only* migration
    // that ever runs against it, so the indexes must come from the worker's own
    // helper — not from a `CortexEngine` that a caller happened to open first.
    const db = openDatabase(":memory:");
    try {
      ensureGraphEnrichmentSchema(db);
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${RETIRED_ORPHAN_ENTITY_QUERY}`)
        .all<{ detail: string }>(DEFAULT_PRIVATE_SCOPE_ID, 5_000);
      const details = plan.map((row) => row.detail);
      const joined = details.join("\n");

      // Split forward/reverse probes: one covering index seek each.
      expect(joined).toContain("idx_relations_scope_from");
      expect(joined).toContain("idx_relations_scope_to");
      expect(joined).toContain("idx_entity_links_scope_entity");
      // The freeze: a full scan of `relations` per candidate entity.
      expect(details.some((detail) => /SCAN\s+relations/iu.test(detail))).toBe(false);
      expect(details.some((detail) => /SCAN\s+entity_links/iu.test(detail))).toBe(false);
      // The outer scan is the candidate (auto) entity walk, by scope.
      expect(
        details.some((detail) => /SEARCH e USING INDEX idx_entities_scope_name/u.test(detail)),
      ).toBe(true);
    } finally {
      db.close();
    }
  }, 30_000);
});

/* ------------------------- 2. shared SurfaceResolutionIndex (coref speed) */

interface CorefProbe {
  loadCorefScope(): { entities: unknown[]; index?: unknown };
  corefScope: unknown;
  corefPreamble(prompts: readonly string[], batch: unknown): string;
}

describe("Wave 33 perf — one shared SurfaceResolutionIndex per run", () => {
  test("corefPreamble over 2,000 entities × 12 chunks stays under 200 ms", async () => {
    const { engine, scopeId, agent } = setup("wave33-coref");
    ensureGraphEnrichmentSchema(engine.db);
    const insertEntity = engine.db.prepare(
      `INSERT OR REPLACE INTO entities
       (id, scope_id, name, normalized_name, kind, created_at, created_by,
        description, aliases_json, source_evidence_ids_json)
       VALUES (?, ?, ?, ?, 'Organization', ?, 'llm:seed', NULL, '[]', '[]')`,
    );
    const insertAlias = engine.db.prepare(
      `INSERT OR REPLACE INTO entity_aliases
       (scope_id, normalized_alias, entity_id, alias_display)
       VALUES (?, ?, ?, ?)`,
    );
    const createdAt = Date.now();
    engine.db.transaction(() => {
      for (let index = 0; index < 2_000; index += 1) {
        const name = `Orion Division ${index}`;
        insertEntity.run(
          `ent_llm_org_${index}`,
          scopeId,
          name,
          normalizeAutoEntityName(name),
          createdAt,
        );
        insertAlias.run(
          scopeId,
          normalizeAutoEntityName(`OD${index} Subsidiary`),
          `ent_llm_org_${index}`,
          `OD${index} Subsidiary`,
        );
      }
    });

    const probe = new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: mockLlm() as never,
      scopeId,
      concurrency: 1,
    }) as unknown as CorefProbe;
    // The run's one bounded coref read, including the pre-built index.
    probe.corefScope = probe.loadCorefScope();
    const scope = probe.corefScope as { entities: unknown[]; index?: unknown };
    expect(scope.entities).toHaveLength(2_000);
    expect(scope.index).toBeDefined();

    const prompts: string[] = [];
    for (let chunk = 0; chunk < 12; chunk += 1) {
      let text = "";
      for (let sentence = 0; sentence < 8; sentence += 1) {
        const division = (chunk * 37 + sentence * 11) % 2_000;
        const subsidiary = (chunk * 13 + sentence) % 2_000;
        text +=
          `Orion Division ${division} reported that OD${subsidiary} Subsidiary grew. ` +
          "The division said its unit met the quarterly target. ";
      }
      prompts.push(text);
    }
    const batch = {
      key: "coref-batch",
      sourceUri: PERF_SOURCE,
      chunks: prompts.map((_, index) => ({ id: `ev_coref_${index}` })),
    };

    // Warm (JIT + first index use), then measure the batch twice.
    const first = probe.corefPreamble(prompts, batch);
    const startedAt = performance.now();
    const second = probe.corefPreamble(prompts, batch);
    const elapsedMs = performance.now() - startedAt;

    expect(first.length).toBeGreaterThan(0);
    // Byte-identical across calls: the shared index is the same resolver.
    expect(second).toBe(first);
    expect(elapsedMs).toBeLessThan(200);
  }, 60_000);
});

/* --------------------- 3. maybeAutoEnrich scoped to changed sourceUris */

const PAPERLESS_TOKEN = "paperless-wave33-phase2-token";

interface PaperlessDoc {
  id: number;
  title: string;
  content: string;
  tags: number[];
  correspondent: number;
  modified: string;
}

/**
 * A real loopback Paperless-ngx impersonation. `documents` is mutable so a test
 * can edit exactly one document between two syncs.
 */
async function startPaperlessMock(documents: PaperlessDoc[]): Promise<{ baseUrl: string }> {
  const respond = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const server = createHttpServer((request, response) => {
    const authorization = request.headers.authorization;
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    let result: Response;
    if (authorization !== `Token ${PAPERLESS_TOKEN}`) {
      result = respond(401, { detail: "Invalid token" });
    } else if (url.pathname.startsWith("/api/correspondents")) {
      result = respond(200, { count: 1, next: null, results: [{ id: 7, name: "Acme GmbH" }] });
    } else if (url.pathname.startsWith("/api/document_types")) {
      result = respond(200, { count: 0, next: null, results: [] });
    } else if (url.pathname.startsWith("/api/tags")) {
      result = respond(200, {
        count: 1,
        next: null,
        results: [{ id: 1, name: "invoices" }],
      });
    } else if (url.pathname === "/api/documents/" || url.pathname === "/api/documents") {
      const fields = url.searchParams.get("fields");
      const results = fields === "id" ? documents.map((doc) => ({ id: doc.id })) : documents;
      result = respond(200, { count: results.length, next: null, results });
    } else {
      result = respond(404, { detail: "not found" });
    }
    response.writeHead(result.status, { "content-type": "application/json" });
    void result.text().then((text) => response.end(text));
  });
  httpServers.push(server);
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}` };
}

interface HttpRuntime {
  engine: CortexEngine;
  url: string;
  scopeId: string;
}

async function startHttpServer(): Promise<HttpRuntime> {
  const { engine, human, scopeId } = setup("wave33-phase2-http");
  const server = createCortexHttpServer(engine, human, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: scopeId,
    capabilities: {
      tier: "full",
      tierLabel: "Full Stack",
      reranker: { active: false, mode: "off", model: null },
      embeddings: { active: false, mode: "hash", model: null, concurrency: 1 },
      llmIngestion: { active: true, model: "mock-wave33-phase2", concurrency: 1, autoEnrich: true },
    },
    compilerLlm: mockLlm() as never,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, url: info.url, scopeId };
}

async function call(
  url: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Json }> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${url}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    json: text.trim().length > 0 ? (JSON.parse(text) as Json) : {},
  };
}

/** Polls the scope's latest enrichment job until it is terminal. */
async function waitForSettledEnrichJob(
  url: string,
  scopeId: string,
  jobId: string,
): Promise<Json> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const status = await call(
      url,
      "GET",
      `/v1/enrich/status?jobId=${encodeURIComponent(jobId)}`,
    );
    const job = (status.json.job ?? {}) as Json;
    if (job.status !== "running" || Date.now() > deadline) return job;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

describe("Wave 33 perf — maybeAutoEnrich targets only changed documents", () => {
  test("a no-op connector sync starts zero enrich jobs and a one-document edit targets only that document", async () => {
    const runtime = await startHttpServer();
    const documents: PaperlessDoc[] = [
      {
        id: 42,
        title: "Invoice 42 from Acme GmbH",
        content: "Invoice 42 from Acme GmbH. Unique note: wave33-phase2-doc-42.",
        tags: [1],
        correspondent: 7,
        modified: "2026-01-03T00:00:00Z",
      },
    ];
    const paperless = await startPaperlessMock(documents);

    const connected = await call(runtime.url, "POST", "/v1/sources/connectors", {
      pluginId: "paperless-ngx",
      scopeId: runtime.scopeId,
      name: "Paperless invoices",
      config: { baseUrl: paperless.baseUrl, tagIds: [1] },
      secrets: { token: PAPERLESS_TOKEN },
      autoSyncMinutes: 0,
    });
    expect(connected.status).toBe(201);
    const sourceId = connected.json.source.id as string;

    // 1. First sync records the only document: one changed URI, one job.
    const firstSync = await call(runtime.url, "POST", `/v1/sources/connectors/${sourceId}/sync`);
    expect(firstSync.status).toBe(200);
    expect(firstSync.json.result.changedSourceUris).toHaveLength(1);
    const changedUri = firstSync.json.result.changedSourceUris[0] as string;
    expect(changedUri).toContain("/documents/42");

    const startedStatus = await call(
      runtime.url,
      "GET",
      `/v1/enrich/status?scope=${encodeURIComponent(runtime.scopeId)}`,
    );
    expect(startedStatus.status).toBe(200);
    const firstJob = startedStatus.json.job as Json;
    expect(firstJob).toBeDefined();
    expect(firstJob.scopeId).toBe(runtime.scopeId);
    // Only the changed document — never the whole scope.
    expect(firstJob.sourceUris).toEqual([changedUri]);
    const firstJobId = firstJob.jobId as string;

    // Let the background run settle so the next assertion is about *new* work.
    const settled = await waitForSettledEnrichJob(runtime.url, runtime.scopeId, firstJobId);
    expect(settled.status === "completed" || settled.status === "failed").toBe(true);

    // 2. A second sync of unchanged documents changes nothing: zero work.
    const secondSync = await call(runtime.url, "POST", `/v1/sources/connectors/${sourceId}/sync`);
    expect(secondSync.status).toBe(200);
    expect(secondSync.json.result.changedSourceUris).toEqual([]);
    expect(secondSync.json.result.itemsSkipped).toBeGreaterThan(0);
    const afterNoop = await call(
      runtime.url,
      "GET",
      `/v1/enrich/status?scope=${encodeURIComponent(runtime.scopeId)}`,
    );
    expect(afterNoop.status).toBe(200);
    // Still the first job: a no-op sync started no enrichment at all.
    expect((afterNoop.json.job as Json).jobId).toBe(firstJobId);

    // 3. Edit exactly one document: one job, scoped to that document only.
    documents[0] = {
      ...(documents[0] as PaperlessDoc),
      content:
        "Invoice 42 from Acme GmbH. Unique note: wave33-phase2-doc-42 revised " +
        "with a corrected settlement amount of 1,240 EUR.",
      modified: "2026-01-04T00:00:00Z",
    };
    const thirdSync = await call(runtime.url, "POST", `/v1/sources/connectors/${sourceId}/sync`);
    expect(thirdSync.status).toBe(200);
    const changed = thirdSync.json.result.changedSourceUris as string[];
    expect(changed).toEqual([changedUri]);

    const afterEdit = await call(
      runtime.url,
      "GET",
      `/v1/enrich/status?scope=${encodeURIComponent(runtime.scopeId)}`,
    );
    const secondJob = afterEdit.json.job as Json;
    expect(secondJob.jobId).not.toBe(firstJobId);
    expect(secondJob.sourceUris).toEqual([changedUri]);
    await waitForSettledEnrichJob(runtime.url, runtime.scopeId, secondJob.jobId as string);
  }, 60_000);
});
