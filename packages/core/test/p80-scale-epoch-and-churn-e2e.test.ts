/**
 * Wave 80 — end-to-end scale, per-scope epoch invalidation, honest startup
 * clocks and restore parity on a real CortexEngine + SQLite store.
 *
 * Proves:
 *  - writing/forgetting in `scope:b` purges only `scope:b`'s hot
 *    `ftsShortlistCache` entries, keeping `scope:a` entries intact, while
 *    fresh writes and deletions surface immediately with zero stale hits;
 *  - `buildScopedMemoryFtsIndex`, `CortexEngine.recall` and
 *    `getStartupPhaseTimings()` perform strictly zero SQLite writes alongside
 *    a positive write control;
 *  - constructor + first-read phase clocks reconcile honestly through
 *    `auditColdStartHonesty`, including through `measureRecallScale`;
 *  - close + reopen on a real file store passes `verifyBackupRestoreParity`
 *    after a `forget()` tombstone.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  buildScopedMemoryFtsIndex,
  createScopedEpochLruCache,
  generateKeypair,
  mergeCrossScopeComparableResults,
  selectAuthorizedScopedShortlist,
  type PrincipalKeypair,
} from "../src/index.ts";
import { auditColdStartHonesty } from "../../../evals/ops-scale-bench/src/p80-lifecycle-clocks.ts";
import {
  verifyBackupRestoreParity,
  type StoreVisibilitySnapshot,
} from "../../../evals/ops-scale-bench/src/p80-restore-parity.ts";
import { measureRecallScale } from "../../../evals/ops-scale-bench/src/generator.ts";

const NOW = 1_700_200_000_000;
const SCOPE_A = "scope:p80-e2e-a";
const SCOPE_B = "scope:p80-e2e-b";

const engines: CortexEngine[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p80-e2e-"));
  dirs.push(dir);
  return join(dir, "cortex.db");
}

function tracked(engine: CortexEngine): CortexEngine {
  engines.push(engine);
  return engine;
}

function totalChanges(engine: CortexEngine): number {
  const row = engine.db
    .prepare("SELECT total_changes() AS n")
    .get<{ n: number }>();
  return Number(row?.n ?? 0);
}

function ftsShortlistKeys(engine: CortexEngine): string[] {
  const internals = engine as unknown as {
    ftsShortlistCache?: Map<string, unknown>;
  };
  return internals.ftsShortlistCache
    ? [...internals.ftsShortlistCache.keys()]
    : [];
}

function shortlistEntriesForScope(engine: CortexEngine, scopeId: string): number {
  return ftsShortlistKeys(engine).filter(
    (key) => key.split("\u0000")[1] === scopeId,
  ).length;
}

function seedScopes(engine: CortexEngine): PrincipalKeypair {
  const human = generateKeypair("human:p80-e2e", "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: SCOPE_A, name: "P80 A", kind: "team" }, human);
  engine.createScope({ id: SCOPE_B, name: "P80 B", kind: "team" }, human);
  return human;
}

describe("Wave 80 — scale epoch, per-scope invalidation and churn parity", () => {
  test("writing scope:b preserves hot scope:a shortlist entries and surfaces fresh writes plus deletions", async () => {
    const engine = tracked(new CortexEngine({ dbPath: tempDbPath(), now: () => NOW }));
    const human = seedScopes(engine);

    const aDoc = await engine.recordEvidence(
      {
        scopeId: SCOPE_A,
        content: "P80-ALPHA ledger reconciliation beacon for hot scope cache retention.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    const bOld = await engine.recordEvidence(
      {
        scopeId: SCOPE_B,
        content: "P80-BRAVO archive marker slated for churn deletion in scope b.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );

    // Warm FTS shortlist entries for both scopes.
    await engine.recall({
      scopeId: SCOPE_A,
      query: "P80-ALPHA ledger reconciliation beacon",
      k: 5,
    });
    await engine.recall({
      scopeId: SCOPE_A,
      query: "P80-ALPHA beacon reconciliation scope",
      k: 5,
    });
    await engine.recall({
      scopeId: SCOPE_B,
      query: "P80-BRAVO archive marker churn deletion",
      k: 5,
    });

    const hotA = shortlistEntriesForScope(engine, SCOPE_A);
    const hotB = shortlistEntriesForScope(engine, SCOPE_B);
    expect(hotA).toBeGreaterThan(0);
    expect(hotB).toBeGreaterThan(0);

    // Scoped write to scope:b purges only scope:b keys; scope:a stays hot.
    const bFresh = await engine.recordEvidence(
      {
        scopeId: SCOPE_B,
        content: "P80-FRESH-B fresh write marker surfaced immediately after invalidating scope b.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    const afterWriteA = shortlistEntriesForScope(engine, SCOPE_A);
    expect(afterWriteA).toBe(hotA);
    expect(afterWriteA).toBeGreaterThan(0);
    expect(shortlistEntriesForScope(engine, SCOPE_B)).toBe(0);

    const freshRecall = await engine.recall({
      scopeId: SCOPE_B,
      query: "P80-FRESH-B fresh write marker invalidating scope",
      k: 5,
    });
    expect(freshRecall.items.map((item) => item.id)).toContain(bFresh.id);

    // Scoped forget tombstone also purges only scope:b and surfaces deletion.
    const forgetResult = engine.forget(
      {
        scopeId: SCOPE_B,
        evidenceId: bOld.id,
        reason: "p80 e2e churn deletion",
      },
      human,
    );
    expect(forgetResult.retractedEvidenceIds).toContain(bOld.id);
    expect(forgetResult.tombstoneIds.length).toBeGreaterThan(0);
    expect(shortlistEntriesForScope(engine, SCOPE_A)).toBe(afterWriteA);
    expect(shortlistEntriesForScope(engine, SCOPE_A)).toBeGreaterThan(0);
    expect(shortlistEntriesForScope(engine, SCOPE_B)).toBe(0);

    const staleQuery = await engine.recall({
      scopeId: SCOPE_B,
      query: "P80-BRAVO archive marker churn deletion",
      k: 5,
    });
    const freshAfterDeleteRecall = await engine.recall({
      scopeId: SCOPE_B,
      query: "P80-FRESH-B fresh write marker invalidating scope",
      k: 5,
    });
    const staleHits = [...staleQuery.items, ...freshAfterDeleteRecall.items].filter(
      (item) => item.id === bOld.id,
    ).length;
    expect(staleHits).toBe(0);
    expect(staleQuery.items.map((item) => item.id)).not.toContain(bOld.id);
    expect(freshAfterDeleteRecall.items.map((item) => item.id)).toContain(
      bFresh.id,
    );

    // Confirm the hot scope-a document is still reachable with unchanged results.
    const recallA = await engine.recall({
      scopeId: SCOPE_A,
      query: "P80-ALPHA ledger reconciliation beacon",
      k: 5,
    });
    expect(recallA.items.map((item) => item.id)).toContain(aDoc.id);
  });

  test("buildScopedMemoryFtsIndex + recall + getStartupPhaseTimings perform zero SQLite writes", async () => {
    expect(typeof selectAuthorizedScopedShortlist).toBe("function");
    expect(typeof mergeCrossScopeComparableResults).toBe("function");
    expect(typeof createScopedEpochLruCache).toBe("function");

    const engine = tracked(new CortexEngine({ dbPath: ":memory:", now: () => NOW }));
    const human = seedScopes(engine);
    await engine.recordEvidence(
      {
        scopeId: SCOPE_A,
        content: "P80-ZERO-WRITE quorum replica ledger entry for read-only gates.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );

    // Positive write control: a real write advances total_changes().
    const controlBefore = totalChanges(engine);
    await engine.recordEvidence(
      {
        scopeId: SCOPE_A,
        content: "P80-ZERO-WRITE positive control write advances the counter.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    expect(totalChanges(engine) - controlBefore).toBeGreaterThan(0);

    // Read-only window: scoped index + recall + startup phase getter.
    const readBefore = totalChanges(engine);
    const scopedIndex = buildScopedMemoryFtsIndex(
      engine.db,
      "evidence_fts",
      SCOPE_A,
    );
    expect(scopedIndex).toBeDefined();
    expect(scopedIndex?.size).toBeGreaterThan(0);
    const directHits = scopedIndex?.query(
      SCOPE_A,
      "P80-ZERO-WRITE positive control",
      undefined,
      5,
    );
    expect(directHits).not.toBeNull();
    expect((directHits ?? []).length).toBeGreaterThan(0);

    const response = await engine.recall({
      scopeId: SCOPE_A,
      query: "P80-ZERO-WRITE quorum replica ledger",
      k: 5,
    });
    expect(response.items.length).toBeGreaterThan(0);

    const timings = engine.getStartupPhaseTimings();
    expect(Number.isFinite(timings.storeOpenMs)).toBe(true);
    expect(Number.isFinite(timings.constructorPrewarmMs)).toBe(true);
    expect(timings.storeOpenMs).toBeGreaterThanOrEqual(0);
    expect(timings.constructorPrewarmMs).toBeGreaterThanOrEqual(0);

    expect(totalChanges(engine) - readBefore).toBe(0);
  });

  test("getStartupPhaseTimings + firstReadMs reconcile honestly through auditColdStartHonesty", async () => {
    const dbPath = tempDbPath();
    const seed = new CortexEngine({ dbPath, now: () => NOW });
    const human = seedScopes(seed);
    await seed.recordEvidence(
      {
        scopeId: SCOPE_A,
        content: "P80-CLOCK alpha beacon for honest startup phase reconciliation.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    seed.close();

    const coldStartedAt = performance.now();
    const engine = tracked(
      new CortexEngine({ dbPath, now: () => NOW, warmScaleFastpath: true }),
    );
    const timings = engine.getStartupPhaseTimings();
    const firstReadStartedAt = performance.now();
    await engine.recall({
      scopeId: SCOPE_A,
      query: "P80-CLOCK alpha beacon startup phase",
      k: 5,
    });
    const firstReadMs = Math.max(0, performance.now() - firstReadStartedAt);
    const endToEndColdMs = Math.max(0, performance.now() - coldStartedAt);

    expect(Number.isFinite(timings.storeOpenMs)).toBe(true);
    expect(Number.isFinite(timings.constructorPrewarmMs)).toBe(true);
    expect(timings.storeOpenMs).toBeGreaterThanOrEqual(0);
    expect(timings.constructorPrewarmMs).toBeGreaterThanOrEqual(0);

    const audit = auditColdStartHonesty({
      processStartMs: 0,
      storeOpenMs: timings.storeOpenMs,
      constructorPrewarmMs: timings.constructorPrewarmMs,
      explicitPrewarmMs: 0,
      firstReadMs,
      endToEndColdMs,
    });
    expect(audit.honest).toBe(true);
    expect(audit.prewarmExcludedFromColdClaim).toBe(false);
    expect(audit.reasons).toEqual([]);
  });

  test("measureRecallScale records honest outside-constructor cold phase clocks", async () => {
    const dbPath = tempDbPath();
    const engine = tracked(new CortexEngine({ dbPath, now: () => NOW }));
    const human = seedScopes(engine);
    await engine.recordEvidence(
      {
        scopeId: SCOPE_A,
        content: "P80-MEASURE alpha beacon for cold clock measurement honesty.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId: SCOPE_B,
        content: "P80-MEASURE bravo beacon for cold clock measurement honesty.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );

    const recall = await measureRecallScale(
      engine,
      [
        {
          id: "p80-cold-a",
          scopeId: SCOPE_A,
          query: "P80-MEASURE alpha beacon cold clock",
          k: 5,
        },
        {
          id: "p80-cold-b",
          scopeId: SCOPE_B,
          query: "P80-MEASURE bravo beacon cold clock",
          k: 5,
        },
      ],
      { k: 5 },
    );

    expect(recall.cold.reopened).toBe(true);
    expect(Number.isFinite(recall.cold.storeOpenMs)).toBe(true);
    expect(Number.isFinite(recall.cold.constructorPrewarmMs)).toBe(true);
    expect(Number.isFinite(recall.cold.firstReadMs)).toBe(true);
    expect(Number.isFinite(recall.cold.endToEndColdMs)).toBe(true);
    expect(recall.cold.storeOpenMs).toBeGreaterThanOrEqual(0);
    expect(recall.cold.constructorPrewarmMs).toBeGreaterThanOrEqual(0);
    expect(recall.cold.firstReadMs).toBeGreaterThanOrEqual(0);
    expect(recall.cold.endToEndColdMs).toBeGreaterThanOrEqual(
      recall.cold.firstReadMs,
    );
    expect(recall.cold.wallMs).toBe(recall.cold.endToEndColdMs);

    const audit = auditColdStartHonesty(recall.cold.startupPhaseTimings);
    expect(audit.honest).toBe(true);
    expect(audit.prewarmExcludedFromColdClaim).toBe(false);
    expect(audit.reasons).toEqual([]);
  });

  test("close + reopen passes backup/restore parity after a forget() tombstone", async () => {
    const dbPath = tempDbPath();
    const engine = tracked(new CortexEngine({ dbPath, now: () => NOW }));
    const human = seedScopes(engine);

    const aKeep = await engine.recordEvidence(
      {
        scopeId: SCOPE_A,
        content: "P80-RESTORE ALPHA keep marker surviving close and reopen.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    const aForget = await engine.recordEvidence(
      {
        scopeId: SCOPE_A,
        content: "P80-RESTORE OMEGA forgotten marker tombstoned before reopen.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    const bKeep = await engine.recordEvidence(
      {
        scopeId: SCOPE_B,
        content: "P80-RESTORE BRAVO keep marker surviving close and reopen.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );

    const forgetResult = engine.forget(
      {
        scopeId: SCOPE_A,
        evidenceId: aForget.id,
        reason: "p80 restore parity tombstone",
      },
      human,
    );
    expect(forgetResult.retractedEvidenceIds).toContain(aForget.id);
    expect(forgetResult.tombstoneIds.length).toBeGreaterThan(0);

    const scopes = [SCOPE_A, SCOPE_B] as const;
    const queries = [
      { scopeId: SCOPE_A, query: "P80-RESTORE ALPHA keep marker" },
      { scopeId: SCOPE_B, query: "P80-RESTORE BRAVO keep marker" },
    ] as const;

    const snapshotStore = async (
      store: CortexEngine,
    ): Promise<StoreVisibilitySnapshot> => {
      const auditEntries = store.listAuditEntries();
      const auditChainHead =
        auditEntries.length > 0
          ? (auditEntries[auditEntries.length - 1]?.entryHash ?? "")
          : "";
      const visibleIdsByScope: Record<string, string[]> = {};
      for (const scopeId of scopes) {
        visibleIdsByScope[scopeId] = store
          .listEvidence(scopeId)
          .map((evidence) => evidence.id)
          .sort();
      }
      const recallTopIdsByQuery: Record<string, string[]> = {};
      for (const query of queries) {
        const response = await store.recall({
          scopeId: query.scopeId,
          query: query.query,
          k: 5,
        });
        recallTopIdsByQuery[`${query.scopeId}::${query.query}`] = response.items.map(
          (item) => item.id,
        );
      }
      return { auditChainHead, visibleIdsByScope, recallTopIdsByQuery };
    };

    const before = await snapshotStore(engine);
    expect(before.auditChainHead.length).toBeGreaterThan(0);
    expect(before.visibleIdsByScope[SCOPE_A]).not.toContain(aForget.id);
    expect(before.visibleIdsByScope[SCOPE_A]).toContain(aKeep.id);
    expect(before.visibleIdsByScope[SCOPE_B]).toContain(bKeep.id);

    engine.close();

    const reopened = tracked(new CortexEngine({ dbPath, now: () => NOW }));
    const readChangesBefore = totalChanges(reopened);
    const after = await snapshotStore(reopened);
    const readTotalChangesDelta = totalChanges(reopened) - readChangesBefore;

    const resurrected = new Set<string>();
    const afterVisible = new Set(
      Object.values(after.visibleIdsByScope).flatMap((ids) => [...ids]),
    );
    if (afterVisible.has(aForget.id)) resurrected.add(aForget.id);
    for (const ids of Object.values(after.recallTopIdsByQuery)) {
      if (ids.includes(aForget.id)) resurrected.add(aForget.id);
    }
    for (const scopeId of scopes) {
      for (const evidence of reopened.listEvidence(scopeId)) {
        if ((evidence.content ?? "").includes("P80-RESTORE OMEGA")) {
          resurrected.add("P80-RESTORE OMEGA");
        }
      }
    }
    const tombstoneRow = reopened.db
      .prepare(
        "SELECT COUNT(*) AS n FROM tombstones WHERE scope_id = ? AND target_id = ?",
      )
      .get<{ n: number }>(SCOPE_A, aForget.id);
    expect(Number(tombstoneRow?.n ?? 0)).toBeGreaterThan(0);

    const report = verifyBackupRestoreParity({
      before,
      after,
      readTotalChangesDelta,
      orphanProcessesCount: 0,
      forgottenValuesPresent: [...resurrected],
    });

    expect(report.schema).toBe("cortex/p80-restore-parity@1");
    expect(report.valid).toBe(true);
    expect(report.auditChainMatch).toBe(true);
    expect(report.visibilityParityRate).toBe(1);
    expect(report.recallParityRate).toBe(1);
    expect(report.readWritesDetected).toBe(false);
    expect(report.orphanProcessesDetected).toBe(false);
    expect(report.forgottenResurrectionDetected).toBe(false);
    expect(report.reasons).toEqual([]);
  });
});
