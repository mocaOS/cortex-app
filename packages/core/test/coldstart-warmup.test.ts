/**
 * Wave 46 D-14 — bounded cold-start warm-up (`engine.prewarmScope`).
 *
 * Four contracts are pinned through the public engine surface:
 *
 * 1. A file-backed multi-scope store reopened cold serves its first default
 *    live recall from the projection scan; after `prewarmScope()` the exact
 *    same first recall issues zero visibility-projection SQL and reports a
 *    warm-cache `phases.visibilityMs` (`scopeLiveEvidenceMap` identity reused).
 * 2. Warm-up is strictly read-only and offline: zero writes (`total_changes()`
 *    and every `scope_change_epochs` counter stay flat), zero fetch/embedder
 *    calls. A write after warm-up still bumps the epoch and the next recall
 *    returns the newly written record (invalidation intact).
 * 3. Row caps, `includeEntityIndex: false`, `maxScopes` and an `AbortSignal`
 *    skip cleanly with a `skippedReason` instead of materializing past budget.
 * 4. `prewarmScopes()` prioritizes the largest/newest scopes by default and
 *    yields between scopes.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
  type PrewarmScopeResult,
  type RecallResponse,
} from "../src/index.ts";

const NOW = 2_000_000;
const SCOPE_A = "scope:w46-prewarm-a";
const SCOPE_B = "scope:w46-prewarm-b";
const MARKER_A = "W46-AURORA-7";
const MARKER_B = "W46-BOREALIS-3";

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
  const dir = mkdtempSync(join(tmpdir(), "cortex-w46-prewarm-"));
  dirs.push(dir);
  return join(dir, "cortex.db");
}

function tracked(engine: CortexEngine): CortexEngine {
  engines.push(engine);
  return engine;
}

/**
 * Records every SQL statement prepared on the engine's database while `fn`
 * runs, exactly like the W5-A perf suite: enough to prove a warm first recall
 * issues zero visibility-projection reads.
 */
async function capturePrepare<T>(
  engine: CortexEngine,
  fn: () => Promise<T> | T,
): Promise<{ result: T; sqls: string[] }> {
  const db = engine.db as unknown as { prepare(sql: string): unknown };
  const original = db.prepare.bind(engine.db);
  const sqls: string[] = [];
  db.prepare = (sql: string) => {
    sqls.push(sql);
    return original(sql);
  };
  try {
    const result = await fn();
    return { result, sqls };
  } finally {
    delete (db as { prepare?: unknown }).prepare;
  }
}

function isEvidenceProjection(sql: string): boolean {
  return sql.includes("crypto_shred") && /FROM\s+evidence/iu.test(sql);
}

function isBeliefProjection(sql: string): boolean {
  return sql.includes("supersedes_belief_id") && /FROM\s+beliefs/iu.test(sql);
}

type PrewarmInternals = {
  scopeLiveEvidenceMap(scopeId: string): Map<string, unknown>;
  scopeLiveBeliefMap(scopeId: string): Map<string, unknown>;
  dbTotalChanges(): number;
  scopeTableEpoch(
    scopeId: string,
    tableName: "evidence" | "beliefs" | "entities" | "entity_aliases",
  ): number;
};

function internals(engine: CortexEngine): PrewarmInternals {
  return engine as unknown as PrewarmInternals;
}

async function seedStore(dbPath: string): Promise<PrincipalKeypair> {
  const engine = new CortexEngine({ dbPath, now: () => NOW });
  try {
    const human = generateKeypair("human:w46-coldstart", "human");
    engine.registerPrincipal(human);
    engine.createScope({ id: SCOPE_A, name: "Prewarm A", kind: "team" }, human);
    engine.createScope({ id: SCOPE_B, name: "Prewarm B", kind: "team" }, human);
    for (const [scopeId, marker] of [
      [SCOPE_A, MARKER_A],
      [SCOPE_B, MARKER_B],
    ] as const) {
      const inputs = Array.from({ length: 650 }, (_, index) => ({
        scopeId,
        content:
          index === 0
            ? `${marker} is the codename for the reconciliation ledger in ${scopeId}.`
            : `Filler passage ${index} about weather stations and calibration schedules in ${scopeId}.`,
        sourceClass: "test",
        assertedBy: human.principalId,
      }));
      const batch = await engine.recordEvidenceBatch(inputs, human);
      const parent = batch.records[0];
      if (!parent) throw new Error("seed evidence missing");
      await engine.assertBeliefBatch(
        [
          {
            scopeId,
            kind: "fact" as const,
            claimKey: `${marker.toLowerCase()}.ledger#window`,
            content: `${marker} closes on the fourteenth day of the reconciliation window.`,
            derivedFrom: [parent.id],
            entities: [
              { name: `${marker} Ledger` },
              { name: "Reconciliation Window" },
              { name: "Settlement Team", kind: "org" },
            ],
            relations: [
              { from: `${marker} Ledger`, predicate: "tracks", to: "Reconciliation Window" },
            ],
          },
          ...Array.from({ length: 12 }, (_, index) => ({
            scopeId,
            kind: "fact" as const,
            claimKey: `${marker.toLowerCase()}.policy#${index}`,
            content: `Policy note ${index} for ${marker} in ${scopeId}.`,
            derivedFrom: [parent.id],
            entities: [{ name: `${marker} Policy ${index}` }],
          })),
        ],
        human,
      );
    }
    return human;
  } finally {
    engine.close();
  }
}

async function closedRecall(engine: CortexEngine, scopeId: string, marker: string): Promise<RecallResponse> {
  return engine.recall({ scopeId, query: `${marker} reconciliation ledger window`, k: 5 });
}

function expectOpenSkipped(result: PrewarmScopeResult, reason: string): void {
  expect(result.warmed).toBe(false);
  expect(result.skippedReason).toBe(reason);
  expect(result.phases.visibilityMs).toBeGreaterThanOrEqual(0);
  expect(result.phases.entityIndexMs).toBeGreaterThanOrEqual(0);
}

describe("W46 cold-start warm-up — cold vs prewarmed first recall", () => {
  test("prewarmScope warms the live visibility maps so the first recall reuses them (visibilityMs drops)", async () => {
    const dbPath = tempDbPath();
    await seedStore(dbPath);

    // Reopen cold: no caches materialized yet.
    const engine = tracked(new CortexEngine({ dbPath, now: () => NOW }));

    // Cold first recall on scope B: it must materialize the projection scan.
    const coldCapture = await capturePrepare(engine, () =>
      closedRecall(engine, SCOPE_B, MARKER_B),
    );
    expect(coldCapture.result.items.length).toBeGreaterThan(0);
    expect(coldCapture.sqls.filter(isEvidenceProjection).length).toBeGreaterThan(0);
    expect(coldCapture.sqls.filter(isBeliefProjection).length).toBeGreaterThan(0);
    const coldVisibilityMs = coldCapture.result.stats.phases?.visibilityMs ?? 0;

    // Scope A is still cold; prewarm it before the first recall.
    const prewarmed = await engine.prewarmScope(SCOPE_A);
    expect(prewarmed.warmed).toBe(true);
    expect(prewarmed.skippedReason).toBeUndefined();
    expect(prewarmed.evidenceRows).toBeGreaterThanOrEqual(650);
    expect(prewarmed.beliefRows).toBeGreaterThanOrEqual(13);
    expect(prewarmed.entityCount).toBeGreaterThanOrEqual(3);
    expect(prewarmed.epoch).toBeGreaterThan(0);
    expect(prewarmed.elapsedMs).toBeGreaterThanOrEqual(0);

    const evidenceMapBefore = internals(engine).scopeLiveEvidenceMap(SCOPE_A);
    const beliefMapBefore = internals(engine).scopeLiveBeliefMap(SCOPE_A);

    const warmCapture = await capturePrepare(engine, () =>
      closedRecall(engine, SCOPE_A, MARKER_A),
    );
    expect(warmCapture.result.items.length).toBeGreaterThan(0);
    // Zero visibility projection scans on the prewarmed first recall.
    expect(warmCapture.sqls.filter(isEvidenceProjection)).toEqual([]);
    expect(warmCapture.sqls.filter(isBeliefProjection)).toEqual([]);
    // The exact materialized map instances are reused.
    expect(internals(engine).scopeLiveEvidenceMap(SCOPE_A)).toBe(evidenceMapBefore);
    expect(internals(engine).scopeLiveBeliefMap(SCOPE_A)).toBe(beliefMapBefore);

    const warmVisibilityMs = warmCapture.result.stats.phases?.visibilityMs ?? 0;
    expect(warmVisibilityMs).toBeLessThan(5);
    // Cold materialization is real work on this corpus; warm is the cached map.
    if (coldVisibilityMs > 0) {
      expect(warmVisibilityMs).toBeLessThanOrEqual(coldVisibilityMs);
    }
  });
});

describe("W46 cold-start warm-up — read-only, offline and invalidation intact", () => {
  test("warm-up performs zero writes and zero network/LLM calls, and a later write still invalidates", async () => {
    const dbPath = tempDbPath();
    await seedStore(dbPath);
    const engine = tracked(new CortexEngine({ dbPath, now: () => NOW }));

    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("prewarm must not call fetch");
    }) as unknown as typeof fetch;
    try {
      const changesBefore = internals(engine).dbTotalChanges();
      const epochsBefore = {
        evidence: internals(engine).scopeTableEpoch(SCOPE_A, "evidence"),
        beliefs: internals(engine).scopeTableEpoch(SCOPE_A, "beliefs"),
        entities: internals(engine).scopeTableEpoch(SCOPE_A, "entities"),
        aliases: internals(engine).scopeTableEpoch(SCOPE_A, "entity_aliases"),
      };
      const first = await engine.prewarmScope(SCOPE_A);
      expect(first.warmed).toBe(true);
      expect(fetchCalls).toBe(0);
      // Strictly read-only: no connection writes, no epoch movement.
      expect(internals(engine).dbTotalChanges()).toBe(changesBefore);
      expect(internals(engine).scopeTableEpoch(SCOPE_A, "evidence")).toBe(epochsBefore.evidence);
      expect(internals(engine).scopeTableEpoch(SCOPE_A, "beliefs")).toBe(epochsBefore.beliefs);
      expect(internals(engine).scopeTableEpoch(SCOPE_A, "entities")).toBe(epochsBefore.entities);
      expect(internals(engine).scopeTableEpoch(SCOPE_A, "entity_aliases")).toBe(epochsBefore.aliases);
    } finally {
      globalThis.fetch = originalFetch;
    }

    // A write after prewarm must bump the epoch and invalidate the warmed cache.
    const human = generateKeypair("human:w46-writer", "human");
    engine.registerPrincipal(human);
    const beforeWrite = await engine.prewarmScope(SCOPE_A);
    const added = await engine.recordEvidence(
      {
        scopeId: SCOPE_A,
        content: "W46-INVALIDATE-99 is the fresh post-warmup ledger entry.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    const afterWrite = await engine.prewarmScope(SCOPE_A);
    expect(afterWrite.epoch).toBeGreaterThan(beforeWrite.epoch);
    expect(afterWrite.warmed).toBe(true);

    const recall = await engine.recall({
      scopeId: SCOPE_A,
      query: "W46-INVALIDATE-99 fresh post-warmup ledger",
      k: 5,
    });
    expect(recall.items.map((item) => item.id)).toContain(added.id);
  });

  test("includeEntityIndex: false warms visibility only", async () => {
    const dbPath = tempDbPath();
    await seedStore(dbPath);
    const engine = tracked(new CortexEngine({ dbPath, now: () => NOW }));
    const result = await engine.prewarmScope(SCOPE_A, { includeEntityIndex: false });
    expect(result.warmed).toBe(true);
    expect(result.entityCount).toBe(0);
    expect(result.phases.entityIndexMs).toBe(0);
  });
});

describe("W46 cold-start warm-up — bounded budgets and abort", () => {
  test("row caps and maxScopes skip cleanly with skippedReason", async () => {
    const dbPath = tempDbPath();
    await seedStore(dbPath);
    const engine = tracked(new CortexEngine({ dbPath, now: () => NOW }));

    const evidenceCap = await engine.prewarmScope(SCOPE_A, { maxEvidenceRows: 5 });
    expectOpenSkipped(evidenceCap, "max_evidence_rows");
    expect(evidenceCap.evidenceRows).toBeGreaterThan(5);

    const beliefCap = await engine.prewarmScope(SCOPE_A, { maxBeliefRows: 1 });
    expectOpenSkipped(beliefCap, "max_belief_rows");

    const mixed = await engine.prewarmScopes([SCOPE_A, SCOPE_B], { maxScopes: 1 });
    expect(mixed).toHaveLength(2);
    expect(mixed[0]?.warmed).toBe(true);
    expect(mixed[1]?.warmed).toBe(false);
    expect(mixed[1]?.skippedReason).toBe("max_scopes");

    const unknown = await engine.prewarmScope("scope:does-not-exist");
    expectOpenSkipped(unknown, "scope_not_found");
  });

  test("prewarmScopes prioritizes the largest scopes and honors AbortSignal", async () => {
    const dbPath = tempDbPath();
    await seedStore(dbPath);
    const engine = tracked(new CortexEngine({ dbPath, now: () => NOW }));

    // Auto discovery ranks by evidence + belief rows; empty scope:private is last.
    const ranked = await engine.prewarmScopes(undefined, { maxScopes: 2 });
    const warmed = ranked.filter((result) => result.warmed).map((result) => result.scopeId);
    expect(new Set(warmed)).toEqual(new Set([SCOPE_A, SCOPE_B]));
    const skipped = ranked.filter((result) => !result.warmed);
    expect(skipped.every((result) => result.skippedReason === "max_scopes")).toBe(true);

    // Pre-aborted signal returns skipped "aborted" without materializing.
    const aborted = new AbortController();
    aborted.abort();
    const single = await engine.prewarmScope(SCOPE_A, { signal: aborted.signal });
    expectOpenSkipped(single, "aborted");

    // Aborting after the first scope stops the run before the next scope.
    const mid = new AbortController();
    const seen: PrewarmScopeResult[] = [];
    const stopped = await engine.prewarmScopes([SCOPE_A, SCOPE_B], {
      signal: mid.signal,
      onScopeResult: (result) => {
        seen.push(result);
        if (result.warmed) mid.abort();
      },
    });
    expect(stopped.length).toBeLessThanOrEqual(2);
    expect(stopped.some((result) => result.skippedReason === "aborted")).toBe(true);
    expect(seen.length).toBe(stopped.length);
  });
});
