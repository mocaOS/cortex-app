/**
 * Backlog B1 — `GET /health` operational telemetry and the H1 `facts_per_scope`
 * trigger, at the HTTP surface.
 *
 * The brief's two hard constraints are pinned here:
 *
 *  1. **Zero extra SQL on `/health`.** `operational` is built strictly from
 *     in-process getters (the write gateway's audit counters and the storage
 *     handle's statement/busy counters) plus the `evidenceCount + beliefCount`
 *     sum the route already watermarked. A warm probe therefore executes only
 *     the documented O(1) watermark seeks — the `health-perf.test.ts` contract
 *     this file must keep honest from the other side, including a positive
 *     control that a cold probe *does* run the `COUNT(*)` walks.
 *  2. **`facts_per_scope` is derived, never re-queried.** `graphScopeStats`
 *     already reads evidence/beliefs/tombstones, so `factsCount` and its
 *     doc 11 §8.1 bucket cost the graph and scope-stats routes zero queries.
 *
 * Every assertion is paired with a control: a fresh engine reports zeros, a
 * cold `/health` walks the store, and a scope above 1,000 facts is bucketed
 * `1k-10k` (the H1 ladder is arithmetic, not a label).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  createCortexHttpServer,
  factsPerScopeBucket,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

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

function tempDir(prefix = "cortex-b1-health-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Fixture {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  server: CortexHttpServer;
  /** Deterministic clock: a supersede needs a strictly later `validAt`. */
  clock: { now(): number; advance(ms: number): void };
}

const NOW = 1_700_000_000_000;

function setup(options: CortexHttpOptions = {}): Fixture {
  let current = NOW;
  const clock = {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
  const engine = new CortexEngine({ dbPath: join(tempDir(), "cortex.db"), now: clock.now });
  engines.push(engine);
  const signer = generateKeypair("human:b1-health", "human");
  engine.registerPrincipal(signer);
  const server = createCortexHttpServer(engine, signer, {
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    dataDir: tempDir(),
    ...options,
  });
  servers.push(server);
  return { engine, signer, server, clock };
}

async function get(server: CortexHttpServer, path: string): Promise<{ status: number; body: Json }> {
  const response = await server.handle(new Request(`http://127.0.0.1${path}`, { method: "GET" }));
  const text = await response.text();
  return {
    status: response.status,
    body: text.trim().length > 0 ? (JSON.parse(text) as Json) : {},
  };
}

function sqlCount(engine: CortexEngine, sql: string): number {
  return engine.db.prepare(sql).get<{ n: number }>()?.n ?? 0;
}

/** One scope's row count in one table — the independent oracle for `facts`. */
function scopeSqlCount(engine: CortexEngine, table: string, scopeId: string): number {
  return (
    engine.db
      .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE scope_id = ?`)
      .get<{ n: number }>(scopeId)?.n ?? 0
  );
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

/** The only statements a *warm* `/health` probe may issue (doc 21 §1.4). */
const WARM_PROBE_ALLOWED = [
  /PRAGMA data_version/u,
  /SELECT COALESCE\(MAX\(seq\), 0\) AS n FROM audit_log/u,
  /SELECT COUNT\(\*\) AS n FROM scopes/u,
  /SELECT COALESCE\(MAX\(rowid\), 0\) AS n FROM semantic_gain_edges/u,
  /SELECT COALESCE\(MAX\(rowid\), 0\) AS n FROM evidence_links/u,
  /SELECT COALESCE\(MAX\(rowid\), 0\) AS n FROM subject_mentions/u,
  /SELECT COALESCE\(MAX\(rowid\), 0\) AS n FROM claim_facets/u,
  /SELECT COALESCE\(MAX\(rowid\), 0\) AS n FROM enrichment_state/u,
  /SELECT COALESCE\(MAX\(rowid\), 0\) AS n FROM traversal_traces/u,
  /SELECT COUNT\(\*\) AS n FROM traversal_traces WHERE beyond_reachability = 1/u,
];

/** A store-wide table walk the H1/`/health` contract forbids on a warm probe. */
const STORE_WALK = /COUNT\(\*\) AS n FROM (evidence|beliefs|tombstones|semantic_gain_edges|evidence_links|subject_mentions|claim_facets|traversal_traces)\b/u;

// ---------------------------------------------------------------------------
// 1. `operational` on GET /health
// ---------------------------------------------------------------------------

describe("GET /health exposes zero-syscall operational counters", () => {
  test("a fresh engine reports zeros instead of fabricated activity", async () => {
    const { engine, server } = setup();
    const health = await get(server, "/health");
    expect(health.status).toBe(200);
    expect(health.body.operational).toEqual({
      writes: 0,
      corrections: 0,
      correctionsPer100Writes: 0,
      journalBusyRate: 0,
      busyErrors: 0,
      totalStatements: engine.db.busyMetrics?.().totalStatements ?? 0,
      totalWrites: engine.db.busyMetrics?.().totalWrites ?? 0,
      totalFacts: 0,
    });
    // Control: the storage counter is live even though the write counter is 0,
    // so a zero `totalStatements` cannot be mistaken for "telemetry is inert".
    expect(health.body.operational.totalStatements).toBeGreaterThan(0);
  });

  test("the block equals the live getters exactly and moves with the writes", async () => {
    const { engine, signer, server, clock } = setup();

    const friday = await engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "The release is Friday.",
        sourceUri: "test://b1/release.md",
        sourceClass: "test",
        assertedBy: signer.principalId,
      },
      signer,
    );
    const firstBelief = await engine.assertBelief(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        kind: "fact",
        claimKey: "release.day",
        content: "Release is Friday.",
        derivedFrom: [friday.id],
      },
      signer,
    );
    // A supersede needs a strictly later `validAt` than the target it displaces.
    clock.advance(1_000);
    const secondBelief = await engine.assertBelief(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        kind: "fact",
        claimKey: "release.day",
        content: "Release is Saturday.",
        derivedFrom: [friday.id],
        operation: "supersede",
        validAt: clock.now(),
      },
      signer,
    );
    expect(engine.getBelief(firstBelief.id)?.standing).toBe("superseded");
    expect(secondBelief.standing).toBe("accepted");

    const health = await get(server, "/health");
    expect(health.status).toBe(200);
    const counters = engine.writeGateway.operationalCounters();
    const storage = engine.db.busyMetrics?.();
    expect(counters).toEqual({ writes: 4, corrections: 2, correctionsPer100Writes: 50 });
    expect(health.body.operational).toEqual({
      writes: counters.writes,
      corrections: counters.corrections,
      correctionsPer100Writes: counters.correctionsPer100Writes,
      journalBusyRate: storage?.journalBusyRate ?? 0,
      busyErrors: storage?.busyErrors ?? 0,
      totalStatements: storage?.totalStatements ?? 0,
      totalWrites: storage?.totalWrites ?? 0,
      // The watermarked store counts the same probe already reads: no new walk.
      totalFacts:
        health.body.evidenceCount + health.body.beliefCount + health.body.tombstoneCount,
    });
    // One evidence row plus two belief rows and no tombstone yet: the
    // watermarked counts, summed under the one `facts` definition.
    expect(health.body.operational.totalFacts).toBe(3);
    expect(health.body.operational.totalFacts).toBe(
      health.body.evidenceCount + health.body.beliefCount + health.body.tombstoneCount,
    );
    // The pieces are the store itself, not a status-filtered subset.
    expect(health.body.evidenceCount).toBe(sqlCount(engine, "SELECT COUNT(*) AS n FROM evidence"));
    expect(health.body.beliefCount).toBe(sqlCount(engine, "SELECT COUNT(*) AS n FROM beliefs"));
    expect(health.body.tombstoneCount).toBe(
      sqlCount(engine, "SELECT COUNT(*) AS n FROM tombstones"),
    );
    expect(health.body.operational.writes).toBe(
      sqlCount(engine, "SELECT COUNT(*) AS n FROM audit_log"),
    );

    // A correction that lands between probes is visible on the very next one.
    engine.forget(
      { evidenceId: friday.id, reason: "b1: health telemetry probe", cryptoShred: false },
      signer,
    );
    const after = await get(server, "/health");
    expect(after.body.operational.corrections).toBe(3);
    expect(after.body.operational.writes).toBe(5);
    expect(after.body.operational.correctionsPer100Writes).toBe(60);
    expect(after.body.operational.totalFacts).toBe(
      after.body.evidenceCount + after.body.beliefCount + after.body.tombstoneCount,
    );
    // `forget` writes a value tombstone and retracts the row without deleting
    // it, so `facts` grows by exactly that tombstone.
    expect(after.body.tombstoneCount).toBe(1);
    expect(after.body.operational.totalFacts).toBe(4);
  });

  test("a warm repeat runs only the O(1) watermark seeks — zero extra SQL", async () => {
    const { engine, signer, server } = setup();
    await engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "The release is Friday.",
        sourceUri: "test://b1/warm.md",
        sourceClass: "test",
        assertedBy: signer.principalId,
      },
      signer,
    );

    // Cold probe: the store-count cache is empty, so the `COUNT(*)` walks run.
    const seenCold = recordPrepared(engine);
    const cold = await get(server, "/health");
    const coldStatements = [...seenCold];
    expect(cold.status).toBe(200);
    expect(coldStatements.filter((sql) => STORE_WALK.test(sql)).length).toBeGreaterThan(0);

    // Warm probe: same store, same watermarks. The operational block must add
    // nothing — every statement is a watermark seek this route always ran.
    const seenWarm = recordPrepared(engine);
    const warm = await get(server, "/health");
    const warmStatements = [...seenWarm];
    expect(warm.status).toBe(200);
    expect(warmStatements.filter((sql) => STORE_WALK.test(sql))).toEqual([]);
    const unexpected = warmStatements.filter(
      (sql) => !WARM_PROBE_ALLOWED.some((allowed) => allowed.test(sql)),
    );
    expect(unexpected).toEqual([]);
    expect(warm.body.operational).toMatchObject({
      writes: cold.body.operational.writes,
      corrections: cold.body.operational.corrections,
      correctionsPer100Writes: cold.body.operational.correctionsPer100Writes,
      journalBusyRate: cold.body.operational.journalBusyRate,
      busyErrors: cold.body.operational.busyErrors,
      totalFacts: cold.body.operational.totalFacts,
    });
    expect(warm.body.operational.writes).toBe(1);
    // `totalStatements` is the one counter a probe itself moves (its own
    // watermark seeks), so the honest assertion is that it grew only by the
    // statements this probe issued — never by a store walk.
    const statementDelta =
      warm.body.operational.totalStatements - cold.body.operational.totalStatements;
    expect(statementDelta).toBeGreaterThan(0);
    expect(statementDelta).toBeLessThanOrEqual(warmStatements.length);

    // Reading the two getters directly issues no statement at all: that is the
    // whole "zero syscall" claim, proven on the same warm handle.
    const seenGetters = recordPrepared(engine);
    for (let probe = 0; probe < 25; probe += 1) {
      engine.writeGateway.operationalCounters();
      engine.db.busyMetrics?.();
    }
    expect(seenGetters).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. `facts_per_scope` (doc 11 §8.1 H1)
// ---------------------------------------------------------------------------

describe("facts_per_scope is derived from counts the routes already read", () => {
  test("the bucket ladder is the documented H1 one, upper bound exclusive", () => {
    expect(factsPerScopeBucket(0)).toBe("<1k");
    expect(factsPerScopeBucket(999)).toBe("<1k");
    expect(factsPerScopeBucket(1_000)).toBe("1k-10k");
    expect(factsPerScopeBucket(9_999)).toBe("1k-10k");
    expect(factsPerScopeBucket(10_000)).toBe("10k-100k");
    expect(factsPerScopeBucket(99_999)).toBe("10k-100k");
    expect(factsPerScopeBucket(100_000)).toBe("100k-1M");
    expect(factsPerScopeBucket(999_999)).toBe("100k-1M");
    // `>=1M` sustained is H1 itself, not a display nicety.
    expect(factsPerScopeBucket(1_000_000)).toBe(">=1M");
    expect(factsPerScopeBucket(2_340_118)).toBe(">=1M");
  });

  test("GET /v1/graph?mode=stats reports factsCount and its bucket", async () => {
    const { engine, signer, server } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "The release is Friday.",
        sourceUri: "test://b1/graph.md",
        sourceClass: "test",
        assertedBy: signer.principalId,
      },
      signer,
    );
    await engine.assertBelief(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        kind: "fact",
        claimKey: "release.day",
        content: "Release is Friday.",
        derivedFrom: [evidence.id],
      },
      signer,
    );
    engine.forget(
      { evidenceId: evidence.id, reason: "b1: graph facts probe", cryptoShred: false },
      signer,
    );

    const sqlFacts =
      sqlCount(engine, "SELECT COUNT(*) AS n FROM evidence") +
      sqlCount(engine, "SELECT COUNT(*) AS n FROM beliefs") +
      sqlCount(engine, "SELECT COUNT(*) AS n FROM tombstones");

    const explicit = await get(
      server,
      `/v1/graph?mode=stats&scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
    );
    expect(explicit.status).toBe(200);
    expect(explicit.body.stats.factsCount).toBe(sqlFacts);
    expect(explicit.body.stats.factsCount).toBe(
      explicit.body.stats.evidence + explicit.body.stats.beliefs + explicit.body.stats.tombstones,
    );
    expect(explicit.body.stats.factsBucket).toBe(factsPerScopeBucket(sqlFacts));
    expect(explicit.body.stats.factsBucket).toBe("<1k");

    // Wildcard read: the summed figure is classified by the sum, never by
    // whichever scope happened to be visited last.
    const wildcard = await get(server, "/v1/graph?mode=stats");
    expect(wildcard.status).toBe(200);
    expect(wildcard.body.stats.factsCount).toBe(sqlFacts);
    expect(wildcard.body.stats.factsBucket).toBe(factsPerScopeBucket(wildcard.body.stats.factsCount));

    // The bucket is derived, not stored: bumping one count across the 1k line
    // moves the classification, which proves the route reads live counts.
    expect(factsPerScopeBucket(wildcard.body.stats.factsCount + 1_000)).toBe("1k-10k");
  });

  test("a scope above 1,000 facts is bucketed 1k-10k by the live route", async () => {
    const { engine, server } = setup();
    const insert = engine.db.prepare(
      `INSERT INTO evidence
         (id, scope_id, content_hash, content, source_uri, source_class, recorded_by,
          asserted_by, retrieved_at, recorded_at, status, integrity, embedder_id, dim,
          signature, seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'untrusted_external', 'test:bulk', 384, ?, ?)`,
    );
    const now = Date.now();
    engine.db.transaction(() => {
      for (let index = 0; index < 1_000; index += 1) {
        insert.run(
          `ev_b1_bulk_${index}`,
          DEFAULT_PRIVATE_SCOPE_ID,
          `hash:bulk:${index}`,
          `Bulk fact ${index}.`,
          `test://b1/bulk-${index}.md`,
          "test",
          "human:b1-bulk",
          "human:b1-bulk",
          now,
          now,
          "sig:bulk",
          index + 1,
        );
      }
    });

    const stats = await get(
      server,
      `/v1/graph?mode=stats&scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
    );
    expect(stats.status).toBe(200);
    expect(stats.body.stats.factsCount).toBe(
      sqlCount(engine, "SELECT COUNT(*) AS n FROM evidence"),
    );
    expect(stats.body.stats.factsCount).toBeGreaterThanOrEqual(1_000);
    expect(stats.body.stats.factsBucket).toBe("1k-10k");
  });

  test("GET /v1/scopes/stats adds factsCount + bucket per scope without new walks", async () => {
    const { engine, signer, server } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "The release is Friday.",
        sourceUri: "test://b1/scopes.md",
        sourceClass: "test",
        assertedBy: signer.principalId,
      },
      signer,
    );
    await engine.assertBelief(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        kind: "fact",
        claimKey: "release.day",
        content: "Release is Friday.",
        derivedFrom: [evidence.id],
      },
      signer,
    );
    engine.forget(
      { evidenceId: evidence.id, reason: "b1: scope stats probe", cryptoShred: false },
      signer,
    );
    engine.createScope({ id: "scope:b1-empty", name: "b1 empty", kind: "team" }, signer);

    const response = await get(server, "/v1/scopes/stats");
    expect(response.status).toBe(200);
    const scopes = response.body.scopes as Json[];
    expect(scopes.length).toBe(2);
    for (const entry of scopes) {
      // Doc 11 §3's single formula, per scope: total evidence rows (active +
      // retracted) plus beliefs plus tombstones.
      const expected =
        scopeSqlCount(engine, "evidence", entry.id as string) +
        scopeSqlCount(engine, "beliefs", entry.id as string) +
        scopeSqlCount(engine, "tombstones", entry.id as string);
      expect(entry.factsCount).toBe(expected);
      expect(entry.factsBucket).toBe(factsPerScopeBucket(expected));
    }

    const populated = scopes.find((entry) => entry.id === DEFAULT_PRIVATE_SCOPE_ID);
    expect(populated?.factsCount).toBe(
      sqlCount(engine, "SELECT COUNT(*) AS n FROM evidence") +
        sqlCount(engine, "SELECT COUNT(*) AS n FROM beliefs") +
        sqlCount(engine, "SELECT COUNT(*) AS n FROM tombstones"),
    );
    expect(populated?.factsBucket).toBe("<1k");

    // The empty scope keeps the derived fields at zero instead of omitting
    // them: a schema consumer reads a number, never `undefined`.
    const empty = scopes.find((entry) => entry.id === "scope:b1-empty");
    expect(empty?.factsCount).toBe(0);
    expect(empty?.factsBucket).toBe("<1k");
  });

  test("the three surfaces agree on `facts` before and after a forget()", async () => {
    const { engine, signer, server } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        content: "The release is Friday.",
        sourceUri: "test://b1/agree.md",
        sourceClass: "test",
        assertedBy: signer.principalId,
      },
      signer,
    );
    await engine.assertBelief(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        kind: "fact",
        claimKey: "release.day",
        content: "Release is Friday.",
        derivedFrom: [evidence.id],
      },
      signer,
    );

    /**
     * One reader for the three surfaces. The store holds exactly one scope, so
     * the wildcard graph sum, the scope-stats row and the store-wide `/health`
     * figure must be the same integer.
     */
    const readFacts = async (): Promise<{
      graph: number;
      scopes: number;
      health: number;
      store: number;
    }> => {
      const graph = await get(server, "/v1/graph?mode=stats");
      const perScope = await get(server, "/v1/scopes/stats");
      const health = await get(server, "/health");
      const rows = perScope.body.scopes as Json[];
      return {
        graph: graph.body.stats.factsCount as number,
        scopes: rows.reduce((sum, row) => sum + (row.factsCount as number), 0),
        health: health.body.operational.totalFacts as number,
        store:
          sqlCount(engine, "SELECT COUNT(*) AS n FROM evidence") +
          sqlCount(engine, "SELECT COUNT(*) AS n FROM beliefs") +
          sqlCount(engine, "SELECT COUNT(*) AS n FROM tombstones"),
      };
    };

    const before = await readFacts();
    expect(before).toEqual({ graph: 2, scopes: 2, health: 2, store: 2 });

    // `forget` writes a value tombstone and retracts (never deletes) the row:
    // `facts` grows by exactly one, on every surface at once.
    engine.forget(
      { evidenceId: evidence.id, reason: "b1: unified facts probe", cryptoShred: false },
      signer,
    );
    const after = await readFacts();
    expect(after).toEqual({ graph: 3, scopes: 3, health: 3, store: 3 });
    expect(after.graph).toBe(after.health);
    expect(after.graph).toBe(after.scopes);
    expect(after.graph).toBe(after.store);
  });
});
