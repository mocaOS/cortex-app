/**
 * P70 scale fast-path — positive and adversarial coverage.
 *
 * Pins:
 *  - additive `IF NOT EXISTS` partial/covering indexes with query plans that
 *    seek instead of scanning all evidence/belief rows of a large scope;
 *  - bounded FTS5 shortlists with SQLite visibility filtering (live/history/all,
 *    allowlists, scope isolation, malformed syntax, hard limit caps);
 *  - batched `IN (...)` hydration with prepared-statement reuse and scope-epoch
 *    memoization that invalidates immediately on raw-SQL writes;
 *  - recall admission backpressure with bounded FIFO queue, <= 1,000 ms wait
 *    clamp and typed 429/503 Retry-After rejections;
 *  - streaming restore batches (WAL, batched inserts, single final FTS/index
 *    rebuild) with checksum and recall parity on real SQLite files;
 *  - a real 10,000-row SQLite fixture asserting warm bounded-shortlist p95
 *    `< 50 ms` over n = 100 queries.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WriteGateway } from "../src/gateway.ts";
import {
  DEFAULT_FAST_RESTORE_BATCH_SIZE,
  MAX_FTS_SHORTLIST_LIMIT,
  MAX_RECALL_ADMISSION_WAIT_MS,
  RecallAdmissionController,
  SCALE_FASTPATH_INDEX_NAMES,
  clearScaleHydrationMemo,
  ensureScaleFastpathIndexes,
  hydrateEvidenceBatchByIds,
  planFastRestoreBatches,
  queryBoundedFtsShortlist,
  scaleHydrationMemoStats,
} from "../src/p70-scale-fastpath.ts";
import { openDatabase, type DatabaseHandle } from "../src/sqlite.ts";

const NOW = 1_800_000_000_000;

interface Fixture {
  db: DatabaseHandle;
  gateway: WriteGateway;
}

function createFixture(): Fixture {
  const db = openDatabase(":memory:");
  const gateway = new WriteGateway({ db, now: () => NOW });
  gateway.initSchema();
  // Mirrors the additive enrichment column a CortexEngine open installs.
  db.exec("ALTER TABLE beliefs ADD COLUMN supersedes_belief_id TEXT");
  return { db, gateway };
}

function insertScope(gateway: WriteGateway, scopeId: string): void {
  gateway.insertScope({
    id: scopeId,
    name: scopeId,
    kind: "private",
    minDistinctPrincipals: 1,
    minDistinctEvidenceRoots: 1,
    requireHumanApproval: false,
    createdAt: NOW,
    createdBy: "human:p70",
  });
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function addEvidence(
  fixture: Fixture,
  options: {
    id: string;
    scopeId: string;
    content: string;
    seq: number;
    status?: "active" | "retracted" | "archived";
    expiredAt?: number | null;
    validAt?: number | null;
  },
): void {
  const content = options.content;
  const status = options.status ?? "active";
  fixture.gateway.insertEvidence(
    {
      id: options.id,
      scopeId: options.scopeId,
      content,
      contentHash: sha256Text(content),
      sourceClass: "test:p70",
      recordedBy: "human:p70",
      assertedBy: "human:p70",
      retrievedAt: NOW,
      recordedAt: NOW,
      ...(options.validAt !== undefined && options.validAt !== null
        ? { validAt: options.validAt }
        : {}),
      ...(options.expiredAt !== undefined && options.expiredAt !== null
        ? { expiredAt: options.expiredAt }
        : {}),
      status,
      integrity: "verified_internal",
      embedderId: "embedder:p70",
      dim: 8,
      cryptoShred: false,
      signature: "sig",
      seq: options.seq,
    } as never,
    content,
  );
}

function addBelief(
  fixture: Fixture,
  options: {
    id: string;
    scopeId: string;
    content: string;
    seq: number;
    standing?: "proposed" | "corroborated" | "accepted" | "contested" | "superseded" | "retracted";
    expiredAt?: number | null;
    validAt?: number | null;
  },
): void {
  const standing = options.standing ?? "accepted";
  const claimKey = `test.claim.${options.id}`;
  fixture.gateway.insertBelief({
    id: options.id,
    scopeId: options.scopeId,
    kind: "fact",
    claimKey,
    content: options.content,
    contentHash: sha256Text(options.content),
    normalizedContent: options.content.toLowerCase(),
    normalizedClaim: claimKey.toLowerCase(),
    integrity: "verified_internal",
    standing,
    authorPrincipalId: "human:p70",
    ownerPrincipalId: "human:p70",
    recordedAt: NOW,
    ...(options.validAt !== undefined && options.validAt !== null
      ? { validAt: options.validAt }
      : {}),
    ...(options.expiredAt !== undefined && options.expiredAt !== null
      ? { expiredAt: options.expiredAt }
      : {}),
    payloadHash: sha256Text(`payload:${options.id}`),
    signature: "sig",
    seq: options.seq,
  } as never);
}

function queryPlan(
  db: DatabaseHandle,
  sql: string,
  params: readonly (string | number)[] = [],
): string {
  return db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all<{ detail: string }>(...params)
    .map((row) => row.detail)
    .join("\n");
}

function sortedPercentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? 0;
}

const EVIDENCE_BATCH_COLUMNS =
  "id, scope_id, content_hash, content, source_uri, source_class, recorded_by, asserted_by, retrieved_at, valid_at, recorded_at, expired_at, status, integrity, embedder_id, dim, crypto_shred, key_id, signature, seq, metadata_json, media_json";

function insertEvidenceDirect(
  db: DatabaseHandle,
  row: {
    id: string;
    scopeId: string;
    content: string;
    seq: number;
    status?: "active" | "retracted" | "archived";
    expiredAt?: number | null;
  },
): void {
  db.prepare(
    `INSERT INTO evidence (${EVIDENCE_BATCH_COLUMNS})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.scopeId,
    sha256Text(row.content),
    row.content,
    null,
    "test:p70",
    "human:p70",
    "human:p70",
    NOW,
    null,
    NOW,
    row.expiredAt ?? null,
    row.status ?? "active",
    "verified_internal",
    "embedder:p70",
    8,
    0,
    null,
    "sig",
    row.seq,
    null,
    null,
  );
  db.prepare("INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)").run(
    row.id,
    row.scopeId,
    row.content,
  );
}

// ---------------------------------------------------------------------------
// 1. Additive scale indexes + query plans
// ---------------------------------------------------------------------------

describe("ensureScaleFastpathIndexes", () => {
  test("creates partial/covering indexes with plans that seek and cover", () => {
    const fixture = createFixture();
    try {
      insertScope(fixture.gateway, "scope:plan");
      addEvidence(fixture, {
        id: "ev:plan:1",
        scopeId: "scope:plan",
        content: "plan probe evidence",
        seq: 1,
      });
      addBelief(fixture, {
        id: "be:plan:1",
        scopeId: "scope:plan",
        content: "plan probe belief",
        seq: 1,
      });
      fixture.db
        .prepare(
          `INSERT INTO vectors (owner_id, owner_type, scope_id, embedder_id, dim, binary, int8, float)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "ev:plan:1",
          "evidence",
          "scope:plan",
          "embedder:p70",
          8,
          new Uint8Array(1),
          new Uint8Array(8),
          new Uint8Array(32),
        );

      const first = ensureScaleFastpathIndexes(fixture.db);
      expect(first.ok).toBe(true);
      expect(first.indexes).toEqual([...SCALE_FASTPATH_INDEX_NAMES]);
      expect([...first.created].sort()).toEqual([...SCALE_FASTPATH_INDEX_NAMES].sort());

      const second = ensureScaleFastpathIndexes(fixture.db);
      expect(second.ok).toBe(true);
      expect(second.created).toEqual([]);
      expect(second.indexes).toEqual([...SCALE_FASTPATH_INDEX_NAMES]);

      const evidencePlan = queryPlan(
        fixture.db,
        `SELECT id, scope_id, content_hash, source_uri, source_class, recorded_by, asserted_by,
                retrieved_at, valid_at, recorded_at, expired_at, status, integrity, embedder_id,
                dim, crypto_shred, key_id, seq
           FROM evidence
          WHERE scope_id = ? AND status = 'active' AND expired_at IS NULL
          ORDER BY seq LIMIT ?`,
        ["scope:plan", 50],
      );
      expect(evidencePlan).toContain("idx_evidence_scale_live_cover");
      expect(evidencePlan).toContain("COVERING INDEX");
      expect(evidencePlan).not.toContain("TEMP B-TREE");

      const beliefPlan = queryPlan(
        fixture.db,
        `SELECT id, scope_id, kind, claim_key, content_hash, normalized_content,
                normalized_claim, integrity, standing, author_principal_id, owner_principal_id,
                builder_model, builder_endpoint, valid_at, invalid_at, recorded_at, expired_at,
                superseded_by, supersedes_belief_id, payload_hash, seq
           FROM beliefs
          WHERE scope_id = ? AND standing NOT IN ('retracted', 'superseded') AND expired_at IS NULL
          ORDER BY seq LIMIT ?`,
        ["scope:plan", 50],
      );
      expect(beliefPlan).toContain("idx_beliefs_scale_live_cover");
      expect(beliefPlan).toContain("COVERING INDEX");
      expect(beliefPlan).not.toContain("TEMP B-TREE");

      const claimPlan = queryPlan(
        fixture.db,
        `SELECT id FROM beliefs
          WHERE scope_id = ? AND claim_key = ?
            AND standing NOT IN ('retracted', 'superseded') AND expired_at IS NULL
          ORDER BY seq LIMIT ?`,
        ["scope:plan", "test.claim.be:plan:1", 10],
      );
      expect(claimPlan).toContain("idx_beliefs_scale_live");
      expect(claimPlan).toContain("COVERING INDEX");
      expect(claimPlan).not.toContain("TEMP B-TREE");

      const vectorPlan = queryPlan(
        fixture.db,
        `SELECT owner_id, owner_type, embedder_id, dim, binary, float
           FROM vectors
          WHERE scope_id = ? AND embedder_id = ? AND dim = ? AND owner_type = ?
          LIMIT ?`,
        ["scope:plan", "embedder:p70", 8, "evidence", 64],
      );
      expect(vectorPlan).toContain("idx_vectors_scale_scope_lookup");

      // Rows stay intact after the additive index pass.
      const count = fixture.db
        .prepare("SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ?")
        .get<{ n: number }>("scope:plan");
      expect(Number(count?.n)).toBe(1);
    } finally {
      fixture.db.close();
    }
  });

  test("recreates dropped indexes on an existing database and tolerates bare handles", () => {
    const fixture = createFixture();
    try {
      ensureScaleFastpathIndexes(fixture.db);
      for (const name of SCALE_FASTPATH_INDEX_NAMES) {
        fixture.db.exec(`DROP INDEX ${name}`);
      }
      insertScope(fixture.gateway, "scope:reindex");
      addEvidence(fixture, {
        id: "ev:reindex:1",
        scopeId: "scope:reindex",
        content: "reindex preserved row",
        seq: 1,
      });
      const report = ensureScaleFastpathIndexes(fixture.db);
      expect(report.ok).toBe(true);
      expect([...report.created].sort()).toEqual([...SCALE_FASTPATH_INDEX_NAMES].sort());
      const row = fixture.db
        .prepare("SELECT content FROM evidence WHERE id = ?")
        .get<{ content: string }>("ev:reindex:1");
      expect(row?.content).toBe("reindex preserved row");
    } finally {
      fixture.db.close();
    }

    const bare = openDatabase(":memory:");
    try {
      const report = ensureScaleFastpathIndexes(bare);
      expect(report.ok).toBe(true);
      expect(report.indexes).toEqual([]);
      expect(report.skipped.length).toBe(SCALE_FASTPATH_INDEX_NAMES.length);
    } finally {
      bare.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Bounded FTS shortlist + visibility filtering
// ---------------------------------------------------------------------------

describe("queryBoundedFtsShortlist", () => {
  test("bounds LIMIT, filters live/history/all visibility and isolates scopes", () => {
    const fixture = createFixture();
    try {
      insertScope(fixture.gateway, "scope:a");
      insertScope(fixture.gateway, "scope:b");
      addEvidence(fixture, {
        id: "ev:a:live1",
        scopeId: "scope:a",
        content: "quantum lattice handbook alpha",
        seq: 1,
      });
      addEvidence(fixture, {
        id: "ev:a:live2",
        scopeId: "scope:a",
        content: "quantum lattice topology beta",
        seq: 2,
      });
      addEvidence(fixture, {
        id: "ev:a:retracted",
        scopeId: "scope:a",
        content: "quantum lattice retracted gamma",
        seq: 3,
        status: "retracted",
        expiredAt: NOW + 10,
      });
      addEvidence(fixture, {
        id: "ev:a:archived",
        scopeId: "scope:a",
        content: "quantum lattice archived delta",
        seq: 4,
        status: "archived",
      });
      addEvidence(fixture, {
        id: "ev:a:expired",
        scopeId: "scope:a",
        content: "quantum lattice expired epsilon",
        seq: 5,
        expiredAt: NOW + 5,
      });
      addEvidence(fixture, {
        id: "ev:b:other",
        scopeId: "scope:b",
        content: "quantum lattice other scope",
        seq: 1,
      });
      // Stale FTS row with no visible evidence parent must be rejected.
      fixture.db
        .prepare("INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)")
        .run("ev:a:orphan", "scope:a", "quantum lattice orphan");

      const live = queryBoundedFtsShortlist(fixture.db, {
        table: "evidence_fts",
        scopeId: "scope:a",
        expression: "quantum",
        limit: 10,
      });
      expect(live.map((hit) => hit.id).sort()).toEqual(["ev:a:live1", "ev:a:live2"]);
      expect(live.every((hit) => hit.type === "evidence" && hit.score >= 0)).toBe(true);
      expect(live.candidatesScanned).toBeGreaterThanOrEqual(6);
      expect(live.filteredOut).toBeGreaterThanOrEqual(3);

      const limited = queryBoundedFtsShortlist(fixture.db, {
        table: "evidence",
        scopeId: "scope:a",
        match: "quantum",
        limit: 1,
      });
      expect(limited.length).toBe(1);
      expect(limited.truncated).toBe(true);

      const history = queryBoundedFtsShortlist(fixture.db, {
        table: "evidence_fts",
        scopeId: "scope:a",
        query: "quantum",
        includeHistory: true,
        limit: 10,
      });
      expect(history.map((hit) => hit.id).sort()).toEqual([
        "ev:a:expired",
        "ev:a:live1",
        "ev:a:live2",
        "ev:a:retracted",
      ]);

      const all = queryBoundedFtsShortlist(fixture.db, {
        table: "evidence_fts",
        scopeId: "scope:a",
        expression: "quantum",
        visibility: "all",
        limit: 10,
      });
      expect(all.map((hit) => hit.id)).toContain("ev:a:archived");
      expect(all.map((hit) => hit.id)).toContain("ev:a:retracted");
      expect(all.map((hit) => hit.id)).not.toContain("ev:a:orphan");

      const allowlisted = queryBoundedFtsShortlist(fixture.db, {
        table: "evidence_fts",
        scopeId: "scope:a",
        expression: "quantum",
        allowedIds: new Set(["ev:a:live2", "ev:a:retracted"]),
        limit: 10,
      });
      expect(allowlisted.map((hit) => hit.id)).toEqual(["ev:a:live2"]);

      const singleObject = queryBoundedFtsShortlist({
        db: fixture.db,
        table: "evidence_fts",
        scopeId: "scope:a",
        expression: "quantum",
        limit: 2,
      });
      expect(singleObject.hits.length).toBe(2);
      expect(singleObject.items).toBe(singleObject);
    } finally {
      fixture.db.close();
    }
  });

  test("belief visibility, standing filter, malformed syntax and hard caps", () => {
    const fixture = createFixture();
    try {
      insertScope(fixture.gateway, "scope:a");
      insertScope(fixture.gateway, "scope:b");
      addBelief(fixture, {
        id: "be:accepted",
        scopeId: "scope:a",
        content: "quantum lattice accepted belief",
        seq: 1,
        standing: "accepted",
      });
      addBelief(fixture, {
        id: "be:proposed",
        scopeId: "scope:a",
        content: "quantum lattice proposed belief",
        seq: 2,
        standing: "proposed",
      });
      addBelief(fixture, {
        id: "be:retracted",
        scopeId: "scope:a",
        content: "quantum lattice retracted belief",
        seq: 3,
        standing: "retracted",
        expiredAt: NOW + 10,
      });
      addBelief(fixture, {
        id: "be:superseded",
        scopeId: "scope:a",
        content: "quantum lattice superseded belief",
        seq: 4,
        standing: "superseded",
      });
      addBelief(fixture, {
        id: "be:expired",
        scopeId: "scope:a",
        content: "quantum lattice expired belief",
        seq: 5,
        expiredAt: NOW + 5,
      });
      addBelief(fixture, {
        id: "be:other",
        scopeId: "scope:b",
        content: "quantum lattice other belief",
        seq: 1,
      });

      const live = queryBoundedFtsShortlist(fixture.db, {
        table: "belief_fts",
        scopeId: "scope:a",
        expression: "quantum",
        limit: 10,
      });
      expect(live.map((hit) => hit.id).sort()).toEqual(["be:accepted", "be:proposed"]);
      expect(live.every((hit) => hit.type === "belief")).toBe(true);

      const accepted = queryBoundedFtsShortlist(fixture.db, {
        table: "belief_fts",
        scopeId: "scope:a",
        expression: "quantum",
        minStanding: "accepted",
        limit: 10,
      });
      expect(accepted.map((hit) => hit.id)).toEqual(["be:accepted"]);

      const history = queryBoundedFtsShortlist(fixture.db, {
        table: "belief_fts",
        scopeId: "scope:a",
        expression: "quantum",
        includeHistory: true,
        limit: 10,
      });
      expect(history.map((hit) => hit.id).sort()).toEqual([
        "be:accepted",
        "be:expired",
        "be:proposed",
        "be:retracted",
        "be:superseded",
      ]);

      // Malformed FTS expression degrades to empty; invalid table throws.
      const malformed = queryBoundedFtsShortlist(fixture.db, {
        table: "evidence_fts",
        scopeId: "scope:a",
        expression: '"quantum (',
        limit: 5,
      });
      expect(malformed.length).toBe(0);
      expect(() =>
        queryBoundedFtsShortlist(fixture.db, {
          table: "bogus_fts" as never,
          scopeId: "scope:a",
          expression: "quantum",
        }),
      ).toThrow(TypeError);

      const capped = queryBoundedFtsShortlist(fixture.db, {
        table: "belief_fts",
        scopeId: "scope:a",
        expression: "quantum",
        limit: 1_000_000,
        candidateLimit: 1_000_000,
      });
      expect(capped.limit).toBe(MAX_FTS_SHORTLIST_LIMIT);
      expect(capped.candidateLimit).toBeLessThanOrEqual(2_000);
    } finally {
      fixture.db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Batched hydration + scope-epoch memoization
// ---------------------------------------------------------------------------

describe("hydrateEvidenceBatchByIds", () => {
  test("reuses one prepared statement across SQLite-safe chunks", () => {
    const fixture = createFixture();
    try {
      insertScope(fixture.gateway, "scope:hydrate");
      const ids: string[] = [];
      fixture.db.transaction(() => {
        for (let i = 0; i < 1_000; i += 1) {
          const id = `ev:hydrate:${String(i).padStart(4, "0")}`;
          ids.push(id);
          insertEvidenceDirect(fixture.db, {
            id,
            scopeId: "scope:hydrate",
            content: `hydrate payload ${i}`,
            seq: i + 1,
          });
        }
      });
      clearScaleHydrationMemo(fixture.db);
      const result = hydrateEvidenceBatchByIds(fixture.db, ids, {
        scopeId: "scope:hydrate",
        chunkSize: 250,
      });
      expect(result.size).toBe(1_000);
      expect(result.rows.length).toBe(1_000);
      expect(result.chunks).toBe(4);
      expect(result.statementsPrepared).toBe(1);
      expect(result.statementReuses).toBe(3);
      expect(result.memoized).toBe(true);
      expect(result.get("ev:hydrate:0500")?.content).toBe("hydrate payload 500");
      const absent = hydrateEvidenceBatchByIds(fixture.db, ["ev:missing"], {
        scopeId: "scope:hydrate",
      });
      expect(absent.size).toBe(0);

      // Duplicate ids are collapsed; empty inputs short-circuit.
      const dup = hydrateEvidenceBatchByIds(fixture.db, [ids[0] as string, ids[0] as string], {
        scopeId: "scope:hydrate",
      });
      expect(dup.requested).toBe(1);
      expect(dup.found).toBe(1);
      const empty = hydrateEvidenceBatchByIds(fixture.db, [], { scopeId: "scope:hydrate" });
      expect(empty.size).toBe(0);
      expect(empty.chunks).toBe(0);
    } finally {
      fixture.db.close();
    }
  });

  test("warm scope-epoch memo answers without SQL and invalidates on raw SQL", () => {
    const fixture = createFixture();
    try {
      insertScope(fixture.gateway, "scope:memo");
      addEvidence(fixture, {
        id: "ev:memo:1",
        scopeId: "scope:memo",
        content: "memo visible one",
        seq: 1,
      });
      addEvidence(fixture, {
        id: "ev:memo:2",
        scopeId: "scope:memo",
        content: "memo visible two",
        seq: 2,
      });
      const ids = ["ev:memo:1", "ev:memo:2"];
      const cold = hydrateEvidenceBatchByIds(fixture.db, ids, {
        scopeId: "scope:memo",
        liveOnly: true,
      });
      expect(cold.found).toBe(2);
      expect(cold.queries).toBe(1);
      expect(cold.cacheMisses).toBe(2);
      expect(cold.cacheHits).toBe(0);

      const warm = hydrateEvidenceBatchByIds(fixture.db, ids, {
        scopeId: "scope:memo",
        liveOnly: true,
      });
      expect(warm.found).toBe(2);
      expect(warm.queries).toBe(0);
      expect(warm.chunks).toBe(0);
      expect(warm.cacheHits).toBe(2);
      expect(scaleHydrationMemoStats(fixture.db).hits).toBeGreaterThanOrEqual(2);

      // Raw SQL on this connection moves the scope epoch trigger -> miss.
      fixture.db
        .prepare("UPDATE evidence SET status = 'retracted', expired_at = ? WHERE id = ?")
        .run(NOW + 1, "ev:memo:2");
      const afterWrite = hydrateEvidenceBatchByIds(fixture.db, ids, {
        scopeId: "scope:memo",
        liveOnly: true,
      });
      expect(afterWrite.found).toBe(1);
      expect(afterWrite.queries).toBe(1);
      expect(afterWrite.has("ev:memo:2")).toBe(false);
      expect(afterWrite.filteredOut).toBe(1);

      // A different scope never leaks into the cached scope's rows.
      insertScope(fixture.gateway, "scope:other");
      addEvidence(fixture, {
        id: "ev:other:1",
        scopeId: "scope:other",
        content: "other scope memo",
        seq: 1,
      });
      const crossScope = hydrateEvidenceBatchByIds(fixture.db, ["ev:memo:1", "ev:other:1"], {
        scopeId: "scope:memo",
      });
      expect([...crossScope.keys()]).toEqual(["ev:memo:1"]);
      expect(crossScope.filteredOut).toBe(1);

      // Light mode uses its own memo key and omits heavy content.
      const light = hydrateEvidenceBatchByIds(fixture.db, ["ev:memo:1"], {
        scopeId: "scope:memo",
        mode: "light",
      });
      expect(light.get("ev:memo:1")).toBeDefined();
      expect(light.get("ev:memo:1")?.content).toBeUndefined();
      expect(light.get("ev:memo:1")?.status).toBe("active");
    } finally {
      fixture.db.close();
    }
  });

  test("adversarial inputs: chunk clamp, non-string ids, non-live visibility", () => {
    const fixture = createFixture();
    try {
      insertScope(fixture.gateway, "scope:adv");
      addEvidence(fixture, {
        id: "ev:adv:active",
        scopeId: "scope:adv",
        content: "active row",
        seq: 1,
      });
      addEvidence(fixture, {
        id: "ev:adv:retracted",
        scopeId: "scope:adv",
        content: "retracted row",
        seq: 2,
        status: "retracted",
        expiredAt: NOW + 1,
      });
      addEvidence(fixture, {
        id: "ev:adv:archived",
        scopeId: "scope:adv",
        content: "archived row",
        seq: 3,
        status: "archived",
      });
      const all = hydrateEvidenceBatchByIds(
        fixture.db,
        ["ev:adv:active", "ev:adv:retracted", "ev:adv:archived", "ev:adv:missing"],
        { scopeId: "scope:adv" },
      );
      expect([...all.keys()].sort()).toEqual([
        "ev:adv:active",
        "ev:adv:archived",
        "ev:adv:retracted",
      ]);
      const history = hydrateEvidenceBatchByIds(
        fixture.db,
        ["ev:adv:active", "ev:adv:retracted", "ev:adv:archived"],
        { scopeId: "scope:adv", includeHistory: true },
      );
      expect([...history.keys()].sort()).toEqual(["ev:adv:active", "ev:adv:retracted"]);
      expect(() =>
        hydrateEvidenceBatchByIds(fixture.db, ["ev:adv:active"], {
          scopeId: "scope:adv",
          chunkSize: 0,
        }),
      ).toThrow(RangeError);
      expect(() =>
        hydrateEvidenceBatchByIds(fixture.db, [42 as unknown as string], {
          scopeId: "scope:adv",
        }),
      ).toThrow(TypeError);
      const clamped = hydrateEvidenceBatchByIds(fixture.db, ["ev:adv:active"], {
        scopeId: "scope:adv",
        chunkSize: 10_000,
      });
      expect(clamped.found).toBe(1);
    } finally {
      fixture.db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Admission controller and backpressure
// ---------------------------------------------------------------------------

describe("RecallAdmissionController", () => {
  test("caps concurrency, queues FIFO and rejects queue overflow with typed 429", async () => {
    const controller = new RecallAdmissionController({
      maxConcurrent: 1,
      maxQueue: 1,
      maxWaitMs: 200,
      retryAfterSec: 2,
    });
    const first = controller.tryAcquire();
    expect(first.admitted).toBe(true);
    if (!first.admitted) throw new Error("expected first admission");
    expect(controller.active).toBe(1);

    const saturated = controller.tryAcquire();
    expect(saturated.admitted).toBe(false);
    if (saturated.admitted) throw new Error("expected saturation");
    expect(saturated.statusCode).toBe(429);
    expect(saturated.retryAfterSec).toBe(2);

    const queuedPromise = controller.acquire({ waitMs: 200 });
    expect(controller.queued).toBe(1);
    const overflow = await controller.acquire({ waitMs: 200 });
    expect(overflow.admitted).toBe(false);
    if (overflow.admitted) throw new Error("expected overflow rejection");
    expect(overflow.statusCode).toBe(429);
    expect(overflow.reason).toBe("queue_full");
    expect(overflow.retryAfterSec).toBe(2);

    first.lease.release();
    const queued = await queuedPromise;
    expect(queued.admitted).toBe(true);
    if (!queued.admitted) throw new Error("expected queued admission");
    expect(controller.active).toBe(1);
    // Double release is idempotent and never underflows capacity.
    first.lease.release();
    expect(controller.active).toBe(1);
    queued.lease.release();
    expect(controller.active).toBe(0);
    expect(controller.stats().maxActiveObserved).toBe(1);
  });

  test("bounded wait timeout returns typed 503 and clamps waits to <= 1,000 ms", async () => {
    const clamped = new RecallAdmissionController({ maxWaitMs: 5_000 });
    expect(clamped.maxWaitMs).toBe(MAX_RECALL_ADMISSION_WAIT_MS);

    const controller = new RecallAdmissionController({
      maxConcurrent: 1,
      maxQueue: 4,
      maxWaitMs: 30,
      retryAfterSec: 1,
    });
    const held = controller.tryAcquire();
    expect(held.admitted).toBe(true);
    if (!held.admitted) throw new Error("expected held lease");
    const startedAt = performance.now();
    const timedOut = await controller.acquire({ waitMs: 20 });
    const elapsedMs = performance.now() - startedAt;
    expect(timedOut.admitted).toBe(false);
    if (timedOut.admitted) throw new Error("expected timeout rejection");
    expect(timedOut.statusCode).toBe(503);
    expect(timedOut.reason).toBe("queue_timeout");
    expect(timedOut.retryAfterSec).toBeGreaterThanOrEqual(1);
    expect(elapsedMs).toBeLessThan(500);
    expect(controller.stats().waitTimeouts).toBe(1);
    expect(controller.stats().rejected503).toBe(1);
    held.lease.release();
  });

  test("parallel burst never exceeds maxConcurrent and close rejects waiters with 503", async () => {
    const controller = new RecallAdmissionController({
      maxConcurrent: 2,
      maxQueue: 16,
      maxWaitMs: 500,
    });
    let activeNow = 0;
    let observed = 0;
    const tasks = Array.from({ length: 10 }, async () => {
      const result = await controller.acquire({ waitMs: 500 });
      expect(result.admitted).toBe(true);
      if (!result.admitted) return false;
      activeNow += 1;
      observed = Math.max(observed, activeNow);
      await new Promise((resolve) => setTimeout(resolve, 4));
      activeNow -= 1;
      result.lease.release();
      return true;
    });
    const outcomes = await Promise.all(tasks);
    expect(outcomes.every(Boolean)).toBe(true);
    expect(observed).toBeLessThanOrEqual(2);
    expect(controller.stats().maxActiveObserved).toBeLessThanOrEqual(2);
    expect(controller.active).toBe(0);
    expect(controller.queued).toBe(0);

    const closable = new RecallAdmissionController({
      maxConcurrent: 1,
      maxQueue: 4,
      maxWaitMs: 500,
    });
    const held = closable.tryAcquire();
    expect(held.admitted).toBe(true);
    if (!held.admitted) throw new Error("expected held lease");
    const waiting = closable.acquire({ waitMs: 500 });
    closable.close();
    const closed = await waiting;
    expect(closed.admitted).toBe(false);
    if (closed.admitted) throw new Error("expected closed rejection");
    expect(closed.statusCode).toBe(503);
    expect(closed.reason).toBe("controller_closed");
    held.lease.release();
    const afterClose = await closable.acquire();
    expect(afterClose.admitted).toBe(false);
    if (!afterClose.admitted) expect(afterClose.statusCode).toBe(503);

    const paused = new RecallAdmissionController({ maxConcurrent: 1 });
    paused.pause();
    const rejected = await paused.acquire();
    expect(rejected.admitted).toBe(false);
    if (!rejected.admitted) expect(rejected.statusCode).toBe(503);
    paused.resume();
    const resumed = paused.tryAcquire();
    expect(resumed.admitted).toBe(true);
    if (resumed.admitted) resumed.lease.release();
  });
});

// ---------------------------------------------------------------------------
// 5. Streaming restore planning + checksum/recall parity
// ---------------------------------------------------------------------------

describe("planFastRestoreBatches", () => {
  test("plans bounded WAL batches, single final rebuilds and streaming file chunks", () => {
    const manifest = {
      databaseFile: "cortex.db",
      auditHeadHash: "a".repeat(64),
      counts: { evidence: 10_000, beliefs: 25_000, vectors: 35_000 },
      files: [
        {
          path: "cortex.db",
          bytes: 10 * 1024 * 1024 + 5,
          sha256: "b".repeat(64),
          mode: 0o600,
        },
        { path: "backup-manifest.json", bytes: 200, sha256: "c".repeat(64), mode: 0o644 },
      ],
    };
    const plan = planFastRestoreBatches(manifest, {
      batchSize: 500,
      maxFileChunkBytes: 4 * 1024 * 1024,
    });
    expect(plan.schema).toBe("cortex/fast-restore-plan@1");
    expect(plan.totalRows).toBe(70_000);
    expect(plan.batchSize).toBe(500);
    expect(plan.batchCount).toBe(140);
    expect(plan.batches.reduce((sum, batch) => sum + batch.rowCount, 0)).toBe(70_000);
    expect(plan.batches[0]).toMatchObject({
      index: 0,
      startRow: 0,
      endRow: 500,
      rowCount: 500,
      transaction: "BEGIN IMMEDIATE",
      multiRowInsert: true,
      deferredFts: true,
      deferredIndexes: true,
    });
    expect(plan.batches[139]?.startRow).toBe(69_500);
    expect(plan.batches[139]?.endRow).toBe(70_000);
    expect(plan.columnsPerRow).toBeGreaterThanOrEqual(27);
    expect(plan.rowsPerStatement).toBeGreaterThanOrEqual(1);
    expect(plan.rowsPerStatement * plan.columnsPerRow).toBeLessThanOrEqual(plan.variableLimit);
    for (const batch of plan.batches) {
      expect(batch.statementCount).toBe(
        Math.ceil(batch.rowCount / plan.rowsPerStatement),
      );
      expect(batch.rowsPerStatement * plan.columnsPerRow).toBeLessThanOrEqual(
        plan.variableLimit,
      );
    }

    expect(plan.pragmas.join("\n")).toContain("PRAGMA journal_mode = WAL");
    expect(plan.pragmas.join("\n")).toContain("PRAGMA synchronous = NORMAL");
    expect(plan.pragmas.join("\n")).toContain("PRAGMA temp_store = MEMORY");
    expect(plan.phases.map((phase) => phase.id)).toEqual([
      "verify_checksums",
      "publish_files",
      "bulk_insert",
      "rebuild_fts",
      "rebuild_indexes",
      "verify_parity",
    ]);
    expect(plan.phases[0]?.beforeTargetWrites).toBe(true);
    expect(plan.singleFinalFtsRebuild.runCount).toBe(1);
    expect(plan.singleFinalFtsRebuild.tables).toEqual(["evidence_fts", "belief_fts"]);
    expect(plan.singleFinalIndexRebuild.runCount).toBe(1);
    expect(plan.singleFinalIndexRebuild.deferSecondaryIndexes).toBe(true);
    expect(plan.checksumParity).toMatchObject({
      algorithm: "sha256",
      verifyBeforePublish: true,
      streaming: true,
      parity: 1,
    });
    expect(plan.recallParity.parity).toBe(1);
    expect(plan.recallParity.verifyAuditChain).toBe(true);

    expect(plan.files.length).toBe(2);
    const dbFile = plan.files.find((file) => file.path === "cortex.db");
    expect(dbFile?.isDatabase).toBe(true);
    expect(dbFile?.chunks.map((chunk) => [chunk.offset, chunk.length])).toEqual([
      [0, 4 * 1024 * 1024],
      [4 * 1024 * 1024, 4 * 1024 * 1024],
      [8 * 1024 * 1024, 2 * 1024 * 1024 + 5],
    ]);
    expect(dbFile?.chunks.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(
      10 * 1024 * 1024 + 5,
    );
    expect(plan.totalFileBytes).toBe(10 * 1024 * 1024 + 205);

    // Input forms and adversarial validation.
    const fromNumber = planFastRestoreBatches(1_000, { batchSize: 300 });
    expect(fromNumber.batches.map((batch) => batch.rowCount)).toEqual([300, 300, 300, 100]);
    const defaults = planFastRestoreBatches(10_000);
    expect(defaults.batchSize).toBe(DEFAULT_FAST_RESTORE_BATCH_SIZE);
    expect(defaults.batchCount).toBe(Math.ceil(10_000 / DEFAULT_FAST_RESTORE_BATCH_SIZE));
    const zero = planFastRestoreBatches(0);
    expect(zero.batchCount).toBe(0);
    expect(zero.batches).toEqual([]);
    expect(() => planFastRestoreBatches(-1)).toThrow(RangeError);
    expect(() => planFastRestoreBatches(1_000, { batchSize: 0 })).toThrow(RangeError);
  });

  test("real SQLite restore preserves checksum and FTS recall parity", () => {
    const root = mkdtempSync(join(tmpdir(), "cortex-p70-restore-"));
    try {
      const sourcePath = join(root, "source.db");
      const targetPath = join(root, "restore.db");
      const logicalPath = join(root, "logical.db");
      const rows: Array<{ id: string; scopeId: string; content: string; seq: number }> = [];

      const source = openDatabase(sourcePath);
      try {
        const gateway = new WriteGateway({ db: source, now: () => NOW });
        gateway.initSchema();
        insertScope(gateway, "scope:restore");
        source.transaction(() => {
          for (let i = 0; i < 60; i += 1) {
            const id = `ev:restore:${String(i).padStart(3, "0")}`;
            const content = `restore needle${i % 3} payload ${i} alpha beta`;
            rows.push({ id, scopeId: "scope:restore", content, seq: i + 1 });
            insertEvidenceDirect(source, {
              id,
              scopeId: "scope:restore",
              content,
              seq: i + 1,
            });
          }
        });
      } finally {
        source.close();
      }

      const sourceBytes = readFileSync(sourcePath);
      const sourceSha = createHash("sha256").update(sourceBytes).digest("hex");
      const sourceStat = statSync(sourcePath);
      const manifest = {
        databaseFile: "cortex.db",
        auditHeadHash: "a".repeat(64),
        counts: { evidence: rows.length, beliefs: 0 },
        files: [
          {
            path: "cortex.db",
            bytes: sourceStat.size,
            sha256: sourceSha,
            mode: 0o600,
          },
        ],
      };
      const plan = planFastRestoreBatches(manifest, {
        batchSize: 24,
        maxFileChunkBytes: 512,
      });
      expect(plan.totalRows).toBe(60);
      expect(plan.batchCount).toBe(3);
      expect(plan.files[0]?.chunks.length).toBeGreaterThan(1);

      // Streaming chunk copy + checksum parity.
      const sourceFd = openSync(sourcePath, "r");
      const chunks: Buffer[] = [];
      try {
        for (const chunk of plan.files[0]?.chunks ?? []) {
          const buffer = Buffer.alloc(chunk.length);
          if (chunk.length > 0) {
            readSync(sourceFd, buffer, 0, chunk.length, chunk.offset);
          }
          chunks.push(buffer);
        }
      } finally {
        closeSync(sourceFd);
      }
      writeFileSync(targetPath, Buffer.concat(chunks));
      const restoredSha = createHash("sha256").update(readFileSync(targetPath)).digest("hex");
      expect(restoredSha).toBe(sourceSha);
      expect(plan.checksumParity.parity).toBe(1);

      const sourceDb = openDatabase(sourcePath);
      const restoredDb = openDatabase(targetPath);
      const sourceHits = queryBoundedFtsShortlist(sourceDb, {
        table: "evidence_fts",
        scopeId: "scope:restore",
        expression: "needle0",
        limit: 10,
      });
      const restoredHits = queryBoundedFtsShortlist(restoredDb, {
        table: "evidence_fts",
        scopeId: "scope:restore",
        expression: "needle0",
        limit: 10,
      });
      expect(restoredHits.map((hit) => hit.id)).toEqual(sourceHits.map((hit) => hit.id));
      expect(restoredHits.map((hit) => hit.score)).toEqual(sourceHits.map((hit) => hit.score));
      expect(restoredHits.length).toBe(10);
      sourceDb.close();
      restoredDb.close();

      // WAL + batched inserts + single final FTS rebuild reproduces recall.
      const logical = openDatabase(logicalPath);
      try {
        const gateway = new WriteGateway({ db: logical, now: () => NOW });
        gateway.initSchema();
        insertScope(gateway, "scope:restore");
        for (const pragma of plan.pragmas) logical.exec(pragma);
        for (const batch of plan.batches) {
          const slice = rows.slice(batch.startRow, batch.endRow);
          logical.transaction(() => {
            for (const row of slice) {
              // Defer evidence_fts to the single final rebuild pass.
              logical
                .prepare(
                  `INSERT INTO evidence (${EVIDENCE_BATCH_COLUMNS})
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                  row.id,
                  row.scopeId,
                  sha256Text(row.content),
                  row.content,
                  null,
                  "test:p70",
                  "human:p70",
                  "human:p70",
                  NOW,
                  null,
                  NOW,
                  null,
                  "active",
                  "verified_internal",
                  "embedder:p70",
                  8,
                  0,
                  null,
                  "sig",
                  row.seq,
                  null,
                  null,
                );
            }
          });
        }
        expect(plan.singleFinalFtsRebuild.runCount).toBe(1);
        logical.exec(
          `INSERT INTO evidence_fts (id, scope_id, content)
           SELECT id, scope_id, COALESCE(content, '') FROM evidence`,
        );
        const count = logical
          .prepare("SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ?")
          .get<{ n: number }>("scope:restore");
        expect(Number(count?.n)).toBe(60);
        const logicalHits = queryBoundedFtsShortlist(logical, {
          table: "evidence_fts",
          scopeId: "scope:restore",
          expression: "needle0",
          limit: 10,
        });
        expect(logicalHits.map((hit) => hit.id)).toEqual(sourceHits.map((hit) => hit.id));
        expect(logicalHits.map((hit) => hit.score)).toEqual(sourceHits.map((hit) => hit.score));
      } finally {
        logical.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Real 10,000-row SQLite scale assertion
// ---------------------------------------------------------------------------

describe("10,000-row bounded shortlist scale fixture", () => {
  test("warm shortlist recall p95 < 50 ms over n = 100 queries", () => {
    const root = mkdtempSync(join(tmpdir(), "cortex-p70-scale-"));
    const dbPath = join(root, "scale.db");
    const db = openDatabase(dbPath);
    try {
      const gateway = new WriteGateway({ db, now: () => NOW });
      gateway.initSchema();
      const scopes = ["scope:scale-0", "scope:scale-1", "scope:scale-2", "scope:scale-3"];
      for (const scopeId of scopes) insertScope(gateway, scopeId);

      const insertEvidence = db.prepare(
        `INSERT INTO evidence (${EVIDENCE_BATCH_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = db.prepare(
        "INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)",
      );
      db.transaction(() => {
        for (let i = 0; i < 10_000; i += 1) {
          const scopeIndex = i % 4;
          const scopeId = scopes[scopeIndex] as string;
          const seq = Math.floor(i / 4) + 1;
          const retracted = i < 400;
          const id = `ev:scale:${String(i).padStart(5, "0")}`;
          const content = `scale common term${i % 10} token${i} record ${scopeIndex}`;
          insertEvidence.run(
            id,
            scopeId,
            sha256Text(content),
            content,
            null,
            "test:p70",
            "human:p70",
            "human:p70",
            NOW,
            null,
            NOW,
            retracted ? NOW + 1 : null,
            retracted ? "retracted" : "active",
            "verified_internal",
            "embedder:p70",
            8,
            0,
            null,
            "sig",
            seq,
            null,
            null,
          );
          insertFts.run(id, scopeId, content);
        }
      });
      const report = ensureScaleFastpathIndexes(db);
      expect(report.ok).toBe(true);

      // Warm up the scope-epoch hydration memo and statement cache.
      for (let i = 0; i < 20; i += 1) {
        queryBoundedFtsShortlist(db, {
          table: "evidence_fts",
          scopeId: scopes[i % 4] as string,
          expression: `term${i % 10}`,
          limit: 10,
        });
      }

      const latencies: number[] = [];
      for (let q = 0; q < 100; q += 1) {
        const startedAt = performance.now();
        const hits = queryBoundedFtsShortlist(db, {
          table: "evidence_fts",
          scopeId: scopes[q % 4] as string,
          expression: `term${q % 10}`,
          limit: 10,
        });
        latencies.push(Math.max(0, performance.now() - startedAt));
        expect(hits.length).toBe(10);
        expect(hits.every((hit) => hit.type === "evidence")).toBe(true);
        // Every planted retracted row is i < 400 and stays invisible.
        expect(
          hits.every((hit) => Number(hit.id.slice("ev:scale:".length)) >= 400),
        ).toBe(true);
      }
      const p50 = sortedPercentile(latencies, 50);
      const p95 = sortedPercentile(latencies, 95);
      expect(p50).toBeGreaterThanOrEqual(0);
      expect(p95).toBeLessThan(50);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
