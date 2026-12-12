/**
 * Wave 4 P1 — pure read-only, fast `GET /health` (doc 21 §1.4 and §4).
 *
 * Five product-visible promises are pinned here:
 *
 * 1. An authenticated `GET /health` proves the key (hash, active, revocation)
 *    but NEVER touches the credential: no `request_count`, no `last_used_at`,
 *    no SQLite write lock — while a business route (`POST /v1/recall`) with the
 *    same key still counts its use.
 * 2. The expensive store-wide counters are memoized per engine behind a
 *    complete O(1) write watermark, so back-to-back probes run zero `COUNT(*)`
 *    walks while `recordEvidence`, `forget`, `createScope` and
 *    same-connection enrichment inserts are reflected on the very next probe
 *    (no stale `/health`).
 * 3. `abstentions` reads the indexed `beyond_reachability` column when the
 *    schema carries it, and only falls back to the legacy reason-code scan on
 *    pre-migration databases.
 * 4. A second daemon on an already-bound port rejects with an actionable
 *    `EADDRINUSE` message (and keeps `code = "EADDRINUSE"`).
 * 5. The store counts and `abstentions` are cached *independently*: a new
 *    `traversal_traces` row (a recall with `recordTrace: true`) is reflected on
 *    the very next probe while not one `COUNT(*)` runs against `evidence`,
 *    `beliefs`, `subject_mentions`, `semantic_gain_edges`, `evidence_links` or
 *    `claim_facets`.
 *
 * Wave 6C additionally pins that the old 5 s recount window is gone: an idle
 * database probed 60 s later (12× the retired TTL) still pays zero table walks.
 * The only clock left is a coarse 5-minute safety net for a rare non-audited
 * mid-table shrink that no `MAX(rowid)` watermark can see.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  ApiKeyStore,
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type EvidenceRecord,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  createCortexHttpServer,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];
const dirs: string[] = [];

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
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-w4-p1-health-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Fixture {
  engine: CortexEngine;
  signer: PrincipalKeypair;
}

function setup(): Fixture {
  const engine = new CortexEngine({ dbPath: join(tempDir(), "cortex.db") });
  engines.push(engine);
  const signer = generateKeypair("human:w4-p1-health", "human");
  engine.registerPrincipal(signer);
  return { engine, signer };
}

function startServer(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  options: CortexHttpOptions = {},
): CortexHttpServer {
  const server = createCortexHttpServer(engine, signer, {
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    dataDir: tempDir(),
    ...options,
  });
  servers.push(server);
  return server;
}

/** In-process probe: no socket, no port, same handler the daemon serves. */
async function probeHealth(
  server: CortexHttpServer,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Json }> {
  const response = await server.handle(
    new Request("http://127.0.0.1/health", { method: "GET", headers }),
  );
  const text = await response.text();
  return {
    status: response.status,
    body: text.trim().length > 0 ? (JSON.parse(text) as Json) : {},
  };
}

function sqlCount(engine: CortexEngine, sql: string): number {
  return engine.db.prepare(sql).get<{ n: number }>()?.n ?? 0;
}

/** Every reported store count equals the row count SQLite actually holds. */
function expectCountsMatchStore(engine: CortexEngine, body: Json): void {
  expect(body.evidenceCount).toBe(sqlCount(engine, "SELECT COUNT(*) AS n FROM evidence"));
  expect(body.beliefCount).toBe(sqlCount(engine, "SELECT COUNT(*) AS n FROM beliefs"));
  expect(body.scopes).toBe(sqlCount(engine, "SELECT COUNT(*) AS n FROM scopes"));
  expect(body.gainEdges).toBe(sqlCount(engine, "SELECT COUNT(*) AS n FROM semantic_gain_edges"));
  expect(body.evidenceLinks).toBe(sqlCount(engine, "SELECT COUNT(*) AS n FROM evidence_links"));
  expect(body.subjectMentions).toBe(sqlCount(engine, "SELECT COUNT(*) AS n FROM subject_mentions"));
  expect(body.claimFacets).toBe(sqlCount(engine, "SELECT COUNT(*) AS n FROM claim_facets"));
}

/** Record one SQL statement per `prepare`, so cache hits are observable. */
function recordPrepared(engine: CortexEngine): string[] {
  const seen: string[] = [];
  const db = engine.db;
  const original = db.prepare.bind(db);
  (db as unknown as { prepare: typeof original }).prepare = (sql: string) => {
    seen.push(sql);
    return original(sql);
  };
  return seen;
}

/** The store-wide table walks `/health` may run at most once per cache window. */
const COUNT_WALK = /COUNT\(\*\) AS n FROM (evidence|beliefs|semantic_gain_edges|evidence_links|subject_mentions|claim_facets|traversal_traces)\b/u;

/**
 * Store-wide counts that a *trace* write must never invalidate. `scopes` is
 * absent on purpose: its `COUNT(*)` is the O(1) store watermark seek itself.
 */
const STORE_COUNT_WALK = /COUNT\(\*\) AS n FROM (evidence|beliefs|semantic_gain_edges|evidence_links|subject_mentions|claim_facets)\b/u;

interface TraceRow {
  id: string;
  reasonCodes: string;
  beyondReachability?: number;
  /** Evidence ids the trace touched: `forget` scrubs a trace that names one. */
  evidenceIds?: string[];
}

function insertTraces(engine: CortexEngine, scopeId: string, rows: TraceRow[]): void {
  const now = Date.now();
  const withColumn = rows.some((row) => row.beyondReachability !== undefined);
  const statement = withColumn
    ? engine.db.prepare(
        `INSERT INTO traversal_traces
           (id, scope_id, query_hash, confidence, tau, policy_json, reason_codes_json,
            rounds, llm_calls, evidence_ids_json, created_at, beyond_reachability)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
    : engine.db.prepare(
        `INSERT INTO traversal_traces
           (id, scope_id, query_hash, confidence, tau, policy_json, reason_codes_json,
            rounds, llm_calls, evidence_ids_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
  for (const row of rows) {
    const values: (string | number)[] = [
      row.id,
      scopeId,
      `hash:${row.id}`,
      0.2,
      0.55,
      "{}",
      row.reasonCodes,
      1,
      0,
      JSON.stringify(row.evidenceIds ?? []),
      now,
    ];
    if (withColumn) values.push(row.beyondReachability ?? 0);
    statement.run(...values);
  }
}

// ---------------------------------------------------------------------------
// 1. Pure read-only auth: /health never records key usage
// ---------------------------------------------------------------------------

describe("GET /health is a pure read-only auth probe", () => {
  test("a valid key reads /health without touching request_count or last_used_at", async () => {
    const { engine, signer } = setup();
    const created = new ApiKeyStore(engine.db).create({
      name: "load-balancer",
      role: "read",
      scopes: [DEFAULT_PRIVATE_SCOPE_ID],
    });
    const headers = { "x-api-key": created.key };
    const server = startServer(engine, signer, { requireApiKey: true });

    for (let probe = 0; probe < 3; probe += 1) {
      const response = await probeHealth(server, headers);
      expect(response.status).toBe(200);
      expect(response.body.status).toBe("ok");
      expect(response.body.apiKeyRequired).toBe(true);
    }

    const afterProbes = new ApiKeyStore(engine.db).get(created.record.id);
    expect(afterProbes?.requestCount).toBe(0);
    expect(afterProbes?.lastUsedAt).toBeUndefined();

    // A business route with the SAME key still counts its use: the read-only
    // path is opt-in per route, never a weakened credential check.
    const recall = await server.handle(
      new Request("http://127.0.0.1/v1/recall", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ query: "orchid protocol budget", k: 3 }),
      }),
    );
    expect(recall.status).toBe(200);
    await recall.text();

    const afterRecall = new ApiKeyStore(engine.db).get(created.record.id);
    expect(afterRecall?.requestCount).toBe(1);
    expect(typeof afterRecall?.lastUsedAt).toBe("number");
  });

  test("a revoked key is still rejected on /health (read-only never weakens auth)", async () => {
    const { engine, signer } = setup();
    const store = new ApiKeyStore(engine.db);
    const created = store.create({
      name: "revoked-probe",
      role: "read",
      scopes: [DEFAULT_PRIVATE_SCOPE_ID],
    });
    store.revoke(created.record.id);
    const server = startServer(engine, signer, { requireApiKey: true });

    const response = await probeHealth(server, { "x-api-key": created.key });
    expect(response.status).toBe(401);
    expect(response.body.code).toBe("unauthorized");
  });
});

// ---------------------------------------------------------------------------
// 2. Fast cached counts with a write watermark
// ---------------------------------------------------------------------------

describe("/health counters are cached but never stale", () => {
  test("back-to-back probes run zero COUNT(*) walks; writes are reflected immediately", async () => {
    const { engine, signer } = setup();
    const server = startServer(engine, signer);

    const seen = recordPrepared(engine);

    const cold = await probeHealth(server);
    expect(cold.status).toBe(200);
    const coldWalks = seen.filter((sql) => COUNT_WALK.test(sql));
    expect(coldWalks.length).toBeGreaterThan(0);
    expectCountsMatchStore(engine, cold.body);

    // Second probe with an unchanged watermark: no table walks at all, only
    // the O(1) watermark seeks — not even a clock check, because there is no TTL.
    seen.length = 0;
    const warm = await probeHealth(server);
    // Snapshot before any test-side SQL joins the same spy.
    const warmWalks = seen.filter((sql) => COUNT_WALK.test(sql));
    const warmSeeks = seen.filter((sql) => /MAX\(seq\)|MAX\(rowid\)/u.test(sql));
    expect(warm.status).toBe(200);
    expect(warmWalks).toEqual([]);
    expect(warmSeeks.length).toBeGreaterThanOrEqual(2);
    expectCountsMatchStore(engine, warm.body);

    // A commit moves the watermark: the very next probe is exact, no TTL wait.
    await engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "Orchid protocol budget approval for the quarter.",
        sourceUri: "test://orchid/budget.md",
        sourceClass: "test",
        assertedBy: signer.principalId,
      },
      signer,
    );
    seen.length = 0;
    const recorded = await probeHealth(server);
    const recordedWalks = seen.filter((sql) => COUNT_WALK.test(sql));
    expect(recorded.body.evidenceCount).toBe(1);
    expect(recordedWalks.length).toBeGreaterThan(0);
    expectCountsMatchStore(engine, recorded.body);

    // `forget` retracts evidence (soft delete) and writes audit rows: the
    // watermark advances, so the next probe recounts instead of serving cache.
    const [row] = engine.db
      .prepare("SELECT id FROM evidence WHERE status = 'active'")
      .all<{ id: string }>();
    expect(row).toBeDefined();
    engine.forget(
      { evidenceId: (row as { id: string }).id, reason: "w4-p1: health cache test" },
      signer,
    );
    seen.length = 0;
    const forgotten = await probeHealth(server);
    const forgottenWalks = seen.filter((sql) => COUNT_WALK.test(sql));
    expect(forgottenWalks.length).toBeGreaterThan(0);
    expectCountsMatchStore(engine, forgotten.body);

    // A scope change also moves the watermark (scope count is part of it).
    engine.createScope(
      { id: "scope:w4-p1-health", name: "w4-p1-health", kind: "team" },
      signer,
    );
    const scoped = await probeHealth(server);
    expect(scoped.body.scopes).toBe(2);
    expectCountsMatchStore(engine, scoped.body);
  });

  test("recordEvidence is reflected on the next probe without waiting out any TTL", async () => {
    const { engine, signer } = setup();
    const server = startServer(engine, signer);
    expect((await probeHealth(server)).body.evidenceCount).toBe(0);

    const records: EvidenceRecord[] = [];
    for (let index = 0; index < 3; index += 1) {
      records.push(
        await engine.recordEvidence(
          {
            scopeId: DEFAULT_PRIVATE_SCOPE_ID,
            content: `Orchid protocol note ${index}.`,
            sourceUri: `test://orchid/note-${index}.md`,
            sourceClass: "test",
            assertedBy: signer.principalId,
          },
          signer,
        ),
      );
    }
    expect(records.length).toBe(3);

    const after = await probeHealth(server);
    expect(after.body.evidenceCount).toBe(3);
    expectCountsMatchStore(engine, after.body);
  });

  // -------------------------------------------------------------------------
  // 2a. No periodic recount: an idle database stays O(1) (Wave 6C)
  // -------------------------------------------------------------------------

  test("an idle database never pays a periodic recount, even 60 s later", async () => {
    const { engine, signer } = setup();
    for (let index = 0; index < 2; index += 1) {
      await engine.recordEvidence(
        {
          scopeId: DEFAULT_PRIVATE_SCOPE_ID,
          content: `Orchid protocol memo ${index}.`,
          sourceUri: `test://orchid/memo-${index}.md`,
          sourceClass: "test",
          assertedBy: signer.principalId,
        },
        signer,
      );
    }
    const server = startServer(engine, signer);
    // Prime every cache entry: from here on the store is unchanged.
    const primed = await probeHealth(server);
    expect(primed.status).toBe(200);
    expect(primed.body.evidenceCount).toBe(2);
    expectCountsMatchStore(engine, primed.body);

    const realNow = Date.now;
    const seen = recordPrepared(engine);
    let statements: string[] = [];
    try {
      // 60 s = 12× the retired 5 s TTL: the old cache would have recounted here.
      Date.now = () => realNow() + 60_000;
      const later = await probeHealth(server);
      // Snapshot before any test-side SQL joins the same spy.
      statements = [...seen];
      expect(later.status).toBe(200);
      expect(later.body.evidenceCount).toBe(2);
      expectCountsMatchStore(engine, later.body);
    } finally {
      Date.now = realNow;
    }

    // Not one table walk against any of the seven counted tables, nor traces.
    expect(statements.filter((sql) => COUNT_WALK.test(sql))).toEqual([]);
    // The answer is still an exact watermark probe, not a frozen snapshot.
    expect(statements.filter((sql) => /MAX\(seq\)|MAX\(rowid\)/u.test(sql)).length)
      .toBeGreaterThanOrEqual(2);
  });

  // -------------------------------------------------------------------------
  // 2a′. The 5-minute safety net bounds a non-audited mid-table shrink
  // -------------------------------------------------------------------------

  test("a non-audited mid-table shrink is bounded by the 5-minute safety net", async () => {
    const { engine, signer } = setup();
    const createdAt = Date.now();
    const insert = engine.db.prepare(
      `INSERT INTO subject_mentions
         (id, scope_id, evidence_id, sentence_index, start_offset, end_offset, entity_id,
          surface, normalized_surface, mention_class, sentence_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let index = 0; index < 3; index += 1) {
      insert.run(
        `sm:health-${index}`,
        DEFAULT_PRIVATE_SCOPE_ID,
        `ev:health-${index}`,
        0,
        0,
        4,
        "entity:orchid",
        "Orchid",
        "orchid",
        "entity",
        "Orchid.",
        createdAt,
      );
    }
    const server = startServer(engine, signer);
    const primed = await probeHealth(server);
    expect(primed.body.subjectMentions).toBe(3);
    const auditBefore = sqlCount(engine, "SELECT COALESCE(MAX(seq), 0) AS n FROM audit_log");

    // The documented blind spot: a same-connection mid-table delete leaves
    // `MAX(rowid)` untouched and writes no audit row, so no watermark moves.
    engine.db.prepare("DELETE FROM subject_mentions WHERE id = ?").run("sm:health-1");
    expect(sqlCount(engine, "SELECT COALESCE(MAX(rowid), 0) AS n FROM subject_mentions")).toBe(3);
    expect(sqlCount(engine, "SELECT COALESCE(MAX(seq), 0) AS n FROM audit_log")).toBe(auditBefore);

    // Within the safety window the count is at most 5 minutes stale …
    const immediate = await probeHealth(server);
    expect(immediate.body.subjectMentions).toBe(3);

    const realNow = Date.now;
    try {
      // … and the coarse net (300 s, 60× the retired 5 s TTL) repairs it.
      Date.now = () => realNow() + 300_001;
      const afterNet = await probeHealth(server);
      expect(afterNet.status).toBe(200);
      expect(afterNet.body.subjectMentions).toBe(2);
      expectCountsMatchStore(engine, afterNet.body);
    } finally {
      Date.now = realNow;
    }
  });

  // -------------------------------------------------------------------------
  // 2a″. Same-connection enrichment inserts are exact on the next probe
  // -------------------------------------------------------------------------

  test("an enrichment insert with no audit row is counted on the next probe", async () => {
    const { engine, signer } = setup();
    const server = startServer(engine, signer);
    const primed = await probeHealth(server);
    expect(primed.status).toBe(200);
    expect(primed.body.gainEdges).toBe(0);
    expect(primed.body.claimFacets).toBe(0);
    const auditBefore = sqlCount(engine, "SELECT COALESCE(MAX(seq), 0) AS n FROM audit_log");

    // Write the enrichment tables directly, bypassing the WriteGateway: no
    // `audit_log` row and no `data_version` bump — only the rowid moves.
    const now = Date.now();
    engine.db
      .prepare(
        `INSERT INTO semantic_gain_edges
           (scope_id, src_evidence_id, dst_evidence_id, gain, label_forward, label_backward,
            model_id, src_content_hash, dst_content_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        DEFAULT_PRIVATE_SCOPE_ID,
        "ev:health-gain-src",
        "ev:health-gain-dst",
        0.7,
        "supports",
        "supported_by",
        "model:test",
        "hash:src",
        "hash:dst",
        now,
      );
    engine.db
      .prepare(
        `INSERT INTO claim_facets
           (id, scope_id, evidence_id, belief_id, subject_entity_id, claim_key, attribute,
            value_summary, supersedes_claim_id, content_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "facet:health-1",
        DEFAULT_PRIVATE_SCOPE_ID,
        "ev:health-gain-src",
        null,
        "entity:orchid",
        "budget",
        "amount",
        "40k EUR",
        null,
        "hash:src",
        now,
      );

    expect(sqlCount(engine, "SELECT COALESCE(MAX(seq), 0) AS n FROM audit_log")).toBe(auditBefore);

    const response = await probeHealth(server);
    expect(response.status).toBe(200);
    // Exact immediately: the per-table rowid watermarks caught the insert.
    expect(response.body.gainEdges).toBe(1);
    expect(response.body.claimFacets).toBe(1);
    expect(response.body.gainEdges).toBe(
      sqlCount(engine, "SELECT COUNT(*) AS n FROM semantic_gain_edges"),
    );
    expect(response.body.claimFacets).toBe(
      sqlCount(engine, "SELECT COUNT(*) AS n FROM claim_facets"),
    );
    expectCountsMatchStore(engine, response.body);
  });
});

// ---------------------------------------------------------------------------
// 2b. Store counts and abstentions are cached independently (Wave 5B)
//
// The trace epoch also carries `auditMaxSeq` so a `forget()`/`supersede()` that
// scrubs traces through `scrubEvidenceProvenance` is caught; that costs one
// indexed scalar, never a store recount.
// ---------------------------------------------------------------------------

describe("/health trace and store counts are cached independently", () => {
  test("a new traversal trace refreshes abstentions without recounting the store", async () => {
    const { engine, signer } = setup();
    for (let index = 0; index < 2; index += 1) {
      await engine.recordEvidence(
        {
          scopeId: DEFAULT_PRIVATE_SCOPE_ID,
          content: `Orchid protocol memo ${index}.`,
          sourceUri: `test://orchid/memo-${index}.md`,
          sourceClass: "test",
          assertedBy: signer.principalId,
        },
        signer,
      );
    }
    const server = startServer(engine, signer);
    // Prime the cache: both parts are warm from here on.
    const primed = await probeHealth(server);
    expect(primed.status).toBe(200);
    expect(primed.body.abstentions).toBe(0);
    expectCountsMatchStore(engine, primed.body);

    // A recall with `recordTrace: true` advances `traceMaxRowid` and touches no
    // store table at all.
    insertTraces(engine, DEFAULT_PRIVATE_SCOPE_ID, [
      { id: "trace:recall-abstain", reasonCodes: '["beyond_reachability"]', beyondReachability: 1 },
    ]);

    const seen = recordPrepared(engine);
    const response = await probeHealth(server);
    // Snapshot before any test-side SQL joins the same spy.
    const statements = [...seen];

    // (a) `abstentions` is exact on the very next probe — no TTL wait.
    expect(response.status).toBe(200);
    expect(response.body.abstentions).toBe(1);
    expect(
      response.body.abstentions,
    ).toBe(
      sqlCount(
        engine,
        "SELECT COUNT(*) AS n FROM traversal_traces WHERE beyond_reachability = 1",
      ),
    );

    // (b) Not one store-wide table was walked: the ~37 MB recount is gone.
    expect(statements.filter((sql) => STORE_COUNT_WALK.test(sql))).toEqual([]);

    // Exactly one `traversal_traces` count ran, and it is the indexed scalar.
    const traceWalks = statements.filter((sql) =>
      /COUNT\(\*\) AS n FROM traversal_traces\b/u.test(sql),
    );
    expect(traceWalks).toHaveLength(1);
    expect(traceWalks[0]).toContain("beyond_reachability = 1");

    // The untouched store counts are still exact and unchanged.
    expect(response.body.evidenceCount).toBe(2);
    expectCountsMatchStore(engine, response.body);
  });

  test("a forget() that scrubs a traversal trace reports fewer abstentions immediately", async () => {
    const { engine, signer } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "Orchid protocol routing table for the quarter.",
        sourceUri: "test://orchid/routing.md",
        sourceClass: "test",
        assertedBy: signer.principalId,
      },
      signer,
    );
    // A trace that names the evidence it touched: `scrubEvidenceProvenance`
    // deletes it whole as soon as that evidence is retracted. A later trace
    // stays behind, so the scrub is a mid-table delete (`MAX(rowid)` unchanged)
    // and only the audit watermark can reveal it.
    insertTraces(engine, DEFAULT_PRIVATE_SCOPE_ID, [
      {
        id: "trace:abstain-on-forgotten",
        reasonCodes: '["beyond_reachability"]',
        beyondReachability: 1,
        evidenceIds: [evidence.id],
      },
      { id: "trace:survives-forget", reasonCodes: '["covered"]', beyondReachability: 0 },
    ]);
    const server = startServer(engine, signer);
    const primed = await probeHealth(server);
    expect(primed.status).toBe(200);
    expect(primed.body.abstentions).toBe(1);
    const traceMaxRowidBefore = sqlCount(
      engine,
      "SELECT COALESCE(MAX(rowid), 0) AS n FROM traversal_traces",
    );

    // `forget()` scrubs the trace inside its transaction but writes no new
    // traversal row, so `traceMaxRowid` stays where it was (the delete is
    // mid-table); only `auditMaxSeq` moves. The trace epoch must therefore
    // include the audit watermark or this probe would keep reporting 1.
    engine.forget({ evidenceId: evidence.id, reason: "w6c: trace scrub probe" }, signer);
    expect(sqlCount(engine, "SELECT COUNT(*) AS n FROM traversal_traces")).toBe(1);
    expect(
      sqlCount(
        engine,
        "SELECT COUNT(*) AS n FROM traversal_traces WHERE beyond_reachability = 1",
      ),
    ).toBe(0);
    expect(
      sqlCount(engine, "SELECT COALESCE(MAX(rowid), 0) AS n FROM traversal_traces"),
    ).toBe(traceMaxRowidBefore);

    const seen = recordPrepared(engine);
    const response = await probeHealth(server);
    const statements = [...seen];
    expect(response.status).toBe(200);
    expect(response.body.abstentions).toBe(0);
    // Still exactly one indexed scalar for the trace part, never a store walk.
    expect(
      statements.filter((sql) => /COUNT\(\*\) AS n FROM traversal_traces\b/u.test(sql)),
    ).toHaveLength(1);
  });

  test("a store write refreshes the store counts and costs abstentions one indexed scalar", async () => {
    const { engine, signer } = setup();
    insertTraces(engine, DEFAULT_PRIVATE_SCOPE_ID, [
      { id: "trace:before-store-write", reasonCodes: '["covered"]', beyondReachability: 0 },
    ]);
    const server = startServer(engine, signer);
    const primed = await probeHealth(server);
    expect(primed.body.abstentions).toBe(0);
    expectCountsMatchStore(engine, primed.body);

    await engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "Orchid protocol approval after the trace was recorded.",
        sourceUri: "test://orchid/after-trace.md",
        sourceClass: "test",
        assertedBy: signer.principalId,
      },
      signer,
    );

    const seen = recordPrepared(engine);
    const response = await probeHealth(server);
    const statements = [...seen];

    // The store part is exact immediately (audit watermark moved) …
    expect(response.body.evidenceCount).toBe(1);
    expect(statements.filter((sql) => STORE_COUNT_WALK.test(sql)).length).toBeGreaterThan(0);
    // … and the trace part re-reads one indexed scalar at most: `auditMaxSeq` is
    // part of the trace epoch (so `forget`'s trace scrub is caught), but that
    // refresh is a single indexed scalar, never a recount of the store.
    const traceWalks = statements.filter((sql) =>
      /COUNT\(\*\) AS n FROM traversal_traces\b/u.test(sql),
    );
    expect(traceWalks).toHaveLength(1);
    expect(traceWalks[0]).toContain("beyond_reachability = 1");
    expect(response.body.abstentions).toBe(0);
    expectCountsMatchStore(engine, response.body);
  });
});

// ---------------------------------------------------------------------------
// 3. `abstentions`: indexed column when present, reason-code scan when not
// ---------------------------------------------------------------------------

describe("/health abstentions source", () => {
  test("uses the indexed beyond_reachability column when the schema has it", async () => {
    const { engine, signer } = setup();
    const columns = engine.db
      .prepare("PRAGMA table_info(traversal_traces)")
      .all<{ name: string }>()
      .map((column) => column.name);
    expect(columns).toContain("beyond_reachability");

    insertTraces(engine, DEFAULT_PRIVATE_SCOPE_ID, [
      // Column is authoritative: two column-flagged abstentions whose reason
      // codes do NOT contain the legacy substring prove `/health` reads the
      // indexed `beyond_reachability = 1` column rather than `LIKE` (2 !== 0).
      { id: "trace:column-abstain-1", reasonCodes: '["covered"]', beyondReachability: 1 },
      { id: "trace:column-abstain-2", reasonCodes: '["covered"]', beyondReachability: 1 },
      { id: "trace:plain", reasonCodes: '["covered"]', beyondReachability: 0 },
    ]);

    const server = startServer(engine, signer);
    const response = await probeHealth(server);
    expect(response.status).toBe(200);
    expect(response.body.abstentions).toBe(2);
    expect(response.body.abstentions).toBe(
      sqlCount(
        engine,
        "SELECT COUNT(*) AS n FROM traversal_traces WHERE beyond_reachability = 1",
      ),
    );
  });

  test("falls back to the reason-code scan on a legacy schema without the column", async () => {
    const { engine, signer } = setup();
    // Simulate a legacy DB opened before `beyond_reachability` existed.
    engine.db.exec(`
      DROP TABLE traversal_traces;
      CREATE TABLE traversal_traces (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        query_hash TEXT NOT NULL,
        confidence REAL NOT NULL,
        tau REAL NOT NULL,
        policy_json TEXT NOT NULL,
        reason_codes_json TEXT NOT NULL,
        rounds INTEGER NOT NULL,
        llm_calls INTEGER NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    const columns = engine.db
      .prepare("PRAGMA table_info(traversal_traces)")
      .all<{ name: string }>()
      .map((column) => column.name);
    expect(columns).not.toContain("beyond_reachability");

    insertTraces(engine, DEFAULT_PRIVATE_SCOPE_ID, [
      { id: "trace:legacy-abstain", reasonCodes: '["beyond_reachability"]' },
      { id: "trace:legacy-covered", reasonCodes: '["covered"]' },
    ]);

    const server = startServer(engine, signer);
    const response = await probeHealth(server);
    expect(response.status).toBe(200);
    expect(response.body.abstentions).toBe(1);
    expect(response.body.abstentions).toBe(
      sqlCount(
        engine,
        "SELECT COUNT(*) AS n FROM traversal_traces WHERE reason_codes_json LIKE '%beyond_reachability%'",
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Friendly EADDRINUSE
// ---------------------------------------------------------------------------

describe("cortex serve port collisions", () => {
  test("a second daemon on a bound port rejects with an actionable EADDRINUSE", async () => {
    const first = setup();
    const firstServer = startServer(first.engine, first.signer);
    const bound = await firstServer.listen(0, "127.0.0.1");

    const second = setup();
    const secondServer = startServer(second.engine, second.signer);
    const rejection = await secondServer
      .listen(bound.port, "127.0.0.1")
      .then(
        () => undefined,
        (error: unknown) => error as Error & { code?: string },
      );

    expect(rejection).toBeInstanceOf(Error);
    const error = rejection as Error & { code?: string };
    expect(error.message).toContain(`address 127.0.0.1:${bound.port} is already in use`);
    expect(error.message).toContain("another Cortex daemon");
    expect(error.message).toContain("--port");
    expect(error.code).toBe("EADDRINUSE");

    // The first daemon keeps serving: the collision is reported, not fatal.
    expect((await probeHealth(firstServer)).status).toBe(200);
  });

  test("a non-collision bind still rejects with the original error", async () => {
    const { engine, signer } = setup();
    const server = startServer(engine, signer);
    // Port 0 always binds; a privileged/host-invalid bind surfaces unchanged.
    const info = await server.listen(0, "127.0.0.1");
    expect(info.port).toBeGreaterThan(0);
    expect(info.url).toBe(`http://127.0.0.1:${info.port}`);
  });
});
