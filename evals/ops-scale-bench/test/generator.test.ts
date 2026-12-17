/**
 * Hermetic unit tests for the `cortex/ops-scale-bench@1` deterministic
 * synthetic self-hosting workload generator.
 *
 * Runs the `tiny` preset end-to-end against a temporary SQLite file and
 * verifies deterministic content hashing, exact belief verbatim quote
 * resolution, multi-scope partitioning, cold-vs-warm recall phase metrics and
 * the frozen preset parameters for `small` / `medium` / `large`.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine } from "@mocaos/cortex-core";

import {
  DEFAULT_SEED,
  OPS_SCALE_PRESETS,
  beliefCountForEvidence,
  beliefsBeforeEvidence,
  createSeededPrng,
  evidenceIdFor,
  generateBeliefBatches,
  generateEvidenceBatches,
  generateProbeQueries,
  measureRecallScale,
  populateScaleStore,
  type OpsScalePresetName,
  type ProbeQueryKind,
} from "../src/generator.ts";

const TEST_TIMEOUT_MS = 90_000;

function expectFiniteNonNegative(value: unknown): void {
  expect(typeof value).toBe("number");
  expect(Number.isFinite(value as number)).toBe(true);
  expect(value as number).toBeGreaterThanOrEqual(0);
}

/** Count rows by scope for one table (test-only direct SQL inspection). */
function scopeCounts(engine: CortexEngine, table: "evidence" | "beliefs"): Map<string, number> {
  const rows = engine.db
    .prepare(`SELECT scope_id AS scopeId, COUNT(*) AS n FROM ${table} GROUP BY scope_id ORDER BY scope_id`)
    .all<{ scopeId: string; n: number }>();
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.scopeId, row.n);
  return counts;
}

function scalarCount(engine: CortexEngine, sql: string): number {
  const row = engine.db.prepare(sql).get<{ n: number }>();
  return row?.n ?? 0;
}

describe("ops scale workload generator", () => {
  test("seeded PRNG is deterministic per seed", () => {
    const a = createSeededPrng(42);
    const b = createSeededPrng(42);
    const c = createSeededPrng(43);
    const sequenceA = Array.from({ length: 8 }, () => a.next());
    const sequenceB = Array.from({ length: 8 }, () => b.next());
    const sequenceC = Array.from({ length: 8 }, () => c.next());
    expect(sequenceA).toEqual(sequenceB);
    expect(sequenceA).not.toEqual(sequenceC);
    expect(a.int(3, 3)).toBe(3);
    expect(a.chance(0)).toBe(false);
    expect(a.chance(1)).toBe(true);
  });

  test("frozen preset parameters are valid for small, medium and large", () => {
    const expected: Array<{
      name: OpsScalePresetName;
      evidence: number;
      beliefs: number;
      scopes: number;
    }> = [
      { name: "tiny", evidence: 200, beliefs: 500, scopes: 2 },
      { name: "small", evidence: 10_000, beliefs: 25_000, scopes: 4 },
      { name: "medium", evidence: 60_000, beliefs: 160_000, scopes: 8 },
      { name: "large", evidence: 250_000, beliefs: 650_000, scopes: 16 },
    ];
    for (const spec of expected) {
      const preset = OPS_SCALE_PRESETS[spec.name];
      expect(preset.name).toBe(spec.name);
      expect(preset.evidenceCount).toBe(spec.evidence);
      expect(preset.beliefCount).toBe(spec.beliefs);
      expect(preset.scopeCount).toBe(spec.scopes);
      expect(preset.evidenceCount % preset.scopeCount).toBe(0);
      expect(preset.batchSize).toBeGreaterThan(0);
      expect(preset.batchSize).toBeLessThan(preset.evidenceCount);
      const ratio = preset.beliefCount / preset.evidenceCount;
      // Every preset models the real ~2.5–2.67 beliefs/evidence shape.
      expect(ratio).toBeGreaterThanOrEqual(2.4);
      expect(ratio).toBeLessThanOrEqual(2.7);
      expect(Object.isFrozen(preset)).toBe(true);
    }
    expect(OPS_SCALE_PRESETS.medium.evidenceCount).toBe(60_000);
    expect(OPS_SCALE_PRESETS.medium.beliefCount).toBe(160_000);
    expect(OPS_SCALE_PRESETS.medium.scopeCount).toBe(8);
    expect(OPS_SCALE_PRESETS.large.evidenceCount).toBe(250_000);
    expect(OPS_SCALE_PRESETS.large.beliefCount).toBe(650_000);
    expect(OPS_SCALE_PRESETS.large.scopeCount).toBe(16);
  });

  test("streams bounded first batches and exposes every probe category", () => {
    // Large preset must lazily yield one bounded batch without materialising the corpus.
    const evidenceBatches = generateEvidenceBatches("large", { seed: DEFAULT_SEED });
    const firstEvidence = evidenceBatches.next();
    expect(firstEvidence.done).toBe(false);
    const firstEvidenceBatch = firstEvidence.value ?? [];
    expect(firstEvidenceBatch.length).toBe(OPS_SCALE_PRESETS.large.batchSize);
    expect(firstEvidenceBatch.length).toBeLessThan(OPS_SCALE_PRESETS.large.evidenceCount);
    const firstRecord = firstEvidenceBatch[0];
    expect(firstRecord).toBeDefined();
    if (firstRecord) {
      expect(firstRecord.index).toBe(0);
      expect(firstRecord.scopeId).toBe("scope:platform-0");
      expect(firstRecord.input.scopeId).toBe(firstRecord.scopeId);
      expect(firstRecord.input.evidenceId).toBe(firstRecord.evidenceId);
      expect(firstRecord.quoteAnchors).toHaveLength(3);
      expect(firstRecord.input.content).toContain(firstRecord.quoteAnchors[0]);
    }

    const beliefBatches = generateBeliefBatches("large", { seed: DEFAULT_SEED });
    const firstBelief = beliefBatches.next();
    expect(firstBelief.done).toBe(false);
    const firstBeliefBatch = firstBelief.value ?? [];
    expect(firstBeliefBatch.length).toBeGreaterThan(0);
    expect(firstBeliefBatch.length).toBeLessThanOrEqual(OPS_SCALE_PRESETS.large.batchSize);
    const firstBeliefRecord = firstBeliefBatch[0];
    expect(firstBeliefRecord).toBeDefined();
    if (firstBeliefRecord) {
      expect(firstBeliefRecord.beliefId).toBe(
        `bl_s${DEFAULT_SEED >>> 0}_0`,
      );
      expect(firstBeliefRecord.quotes.length).toBeGreaterThan(0);
    }

    for (const name of ["tiny", "small", "medium", "large"] as const) {
      const preset = OPS_SCALE_PRESETS[name];
      const queries = generateProbeQueries(preset, { seed: DEFAULT_SEED });
      const kinds = new Set<ProbeQueryKind>(queries.map((query) => query.kind));
      for (const kind of [
        "single_hop",
        "multi_hop",
        "cross_scope_negative",
        "unknown_ood",
        "retracted",
      ] as const) {
        expect(kinds.has(kind)).toBe(true);
      }
      expect(new Set(queries.map((query) => query.id)).size).toBe(queries.length);
      for (const query of queries) {
        expect(query.query.length).toBeGreaterThan(0);
        expect(query.scopeId.length).toBeGreaterThan(0);
        if (query.kind === "single_hop" || query.kind === "multi_hop") {
          expect(query.expectedAbstain).toBe(false);
          expect(query.expectedIds.length).toBeGreaterThan(0);
          expect(query.targetEvidenceIds.length).toBeGreaterThan(0);
        }
        if (query.kind === "retracted") {
          expect(query.expectedAbstain).toBe(true);
          expect(query.forbiddenIds.length).toBeGreaterThan(1);
          expect(query.forbiddenIds).toContain(query.targetEvidenceIds[0] ?? "");
        }
        if (query.kind === "cross_scope_negative") {
          expect(query.expectedAbstain).toBe(true);
          expect(query.expectedScopeId).toBeDefined();
          expect(query.scopeId).not.toBe(query.expectedScopeId);
          expect(query.forbiddenIds.length).toBeGreaterThan(0);
        }
        if (query.kind === "unknown_ood") {
          expect(query.expectedAbstain).toBe(true);
          expect(query.expectedIds).toEqual([]);
        }
      }
    }

    // The tiny stream contains every evidence role, doc kind and both languages.
    const roles = new Set<string>();
    const docKinds = new Set<string>();
    const languages = new Set<string>();
    const scopes = new Set<string>();
    for (const batch of generateEvidenceBatches("tiny", { seed: DEFAULT_SEED })) {
      for (const record of batch) {
        roles.add(record.role);
        docKinds.add(record.docKind);
        languages.add(record.language);
        scopes.add(record.scopeId);
      }
    }
    expect(roles).toEqual(
      new Set([
        "normal",
        "temporal-old",
        "temporal-new",
        "contested-a",
        "contested-b",
        "bridge-a",
        "bridge-b",
        "retraction-target",
      ]),
    );
    expect(docKinds).toEqual(
      new Set(["engineering-doc", "meeting-note", "policy-record", "incident-report"]),
    );
    expect(languages).toEqual(new Set(["en", "de"]));
    expect(scopes).toEqual(new Set(["scope:platform", "scope:security"]));

    // Belief and evidence counts follow the exact deterministic distribution.
    let evidenceTotal = 0;
    for (const batch of generateEvidenceBatches("tiny", { seed: DEFAULT_SEED })) {
      evidenceTotal += batch.length;
    }
    expect(evidenceTotal).toBe(OPS_SCALE_PRESETS.tiny.evidenceCount);
    let beliefTotal = 0;
    for (let evidenceIndex = 0; evidenceIndex < OPS_SCALE_PRESETS.tiny.evidenceCount; evidenceIndex += 1) {
      beliefTotal += beliefCountForEvidence(
        evidenceIndex,
        OPS_SCALE_PRESETS.tiny.evidenceCount,
        OPS_SCALE_PRESETS.tiny.beliefCount,
      );
    }
    expect(beliefTotal).toBe(OPS_SCALE_PRESETS.tiny.beliefCount);
    expect(beliefsBeforeEvidence(0, 200, 500)).toBe(0);
  });

  test(
    "runs the tiny preset end-to-end on a temp SQLite file",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "cortex-ops-scale-tiny-"));
      const dbPath = join(dir, "scale.db");
      let engine: CortexEngine | undefined;
      try {
        engine = new CortexEngine({ dbPath });
        const metrics = await populateScaleStore(engine, "tiny", { seed: DEFAULT_SEED });

        expect(metrics.preset).toBe("tiny");
        expect(metrics.seed).toBe(DEFAULT_SEED);
        expect(metrics.scopeCount).toBe(2);
        expect(metrics.evidenceCount).toBe(200);
        expect(metrics.beliefCount).toBe(500);
        expectFiniteNonNegative(metrics.ingestMs);
        expectFiniteNonNegative(metrics.beliefAssertMs);
        expectFiniteNonNegative(metrics.dbBytes);
        expectFiniteNonNegative(metrics.walBytes);
        expect(metrics.dbBytes + metrics.walBytes).toBeGreaterThan(0);
        expect(metrics.peakRssMb).toBeGreaterThan(0);
        expect(metrics.contentSha256).toMatch(/^[0-9a-f]{64}$/u);

        // Multi-scope partitioning is exact: 2 scopes, 100 evidence each.
        const evidenceByScope = scopeCounts(engine, "evidence");
        expect([...evidenceByScope.keys()]).toEqual(["scope:platform", "scope:security"]);
        expect(evidenceByScope.get("scope:platform")).toBe(100);
        expect(evidenceByScope.get("scope:security")).toBe(100);
        const beliefsByScope = scopeCounts(engine, "beliefs");
        expect([...beliefsByScope.keys()]).toEqual(["scope:platform", "scope:security"]);
        const beliefSum = [...beliefsByScope.values()].reduce((sum, n) => sum + n, 0);
        expect(beliefSum).toBe(500);
        for (const count of beliefsByScope.values()) {
          expect(count).toBeGreaterThan(200);
        }
        expect(scalarCount(engine, "SELECT COUNT(*) AS n FROM evidence")).toBe(200);
        expect(scalarCount(engine, "SELECT COUNT(*) AS n FROM beliefs")).toBe(500);
        // Temporal supersession and contested pairs were actually materialised.
        expect(
          scalarCount(engine, "SELECT COUNT(*) AS n FROM beliefs WHERE standing = 'superseded'"),
        ).toBeGreaterThan(0);
        expect(
          scalarCount(engine, "SELECT COUNT(*) AS n FROM beliefs WHERE standing = 'contested'"),
        ).toBeGreaterThan(0);
        expect(scalarCount(engine, "SELECT COUNT(*) AS n FROM entities")).toBeGreaterThan(0);
        expect(scalarCount(engine, "SELECT COUNT(*) AS n FROM audit_log")).toBeGreaterThan(0);

        // Exact belief verbatim quote resolution against parent evidence text.
        const evidenceContentById = new Map<string, string>();
        const generatedEvidenceById = new Map<
          string,
          { content: string; scopeId: string; language: string; clusterId: string }
        >();
        const temporalByGroup = new Map<string, number[]>();
        const contestByClaim = new Map<string, Set<string>>();
        for (const batch of generateEvidenceBatches("tiny", { seed: DEFAULT_SEED })) {
          for (const record of batch) {
            const content = record.input.content ?? "";
            evidenceContentById.set(record.evidenceId, content);
            generatedEvidenceById.set(record.evidenceId, {
              content,
              scopeId: record.scopeId,
              language: record.language,
              clusterId: record.clusterId,
            });
            if (record.temporalGroup) {
              const group = temporalByGroup.get(record.temporalGroup) ?? [];
              group.push(record.validAt);
              temporalByGroup.set(record.temporalGroup, group);
            }
            if (record.contestGroup) {
              const group = contestByClaim.get(record.contestGroup) ?? new Set<string>();
              group.add(record.scopeId);
              contestByClaim.set(record.contestGroup, group);
            }
          }
        }
        for (const group of temporalByGroup.values()) {
          if (group.length < 2) continue;
          const sorted = [...group].sort((a, b) => a - b);
          expect(sorted[0]).toBeLessThan(sorted[sorted.length - 1] ?? 0);
        }
        expect(temporalByGroup.size).toBeGreaterThan(0);
        expect(contestByClaim.size).toBeGreaterThan(0);

        let processedBeliefs = 0;
        const beliefIds = new Set<string>();
        for (const batch of generateBeliefBatches("tiny", { seed: DEFAULT_SEED })) {
          for (const belief of batch) {
            processedBeliefs += 1;
            beliefIds.add(belief.beliefId);
            expect(belief.quotes.length).toBeGreaterThan(0);
            expect(belief.content.length).toBeGreaterThan(0);
            expect(belief.input.derivedFrom?.length ?? 0).toBeGreaterThan(0);
            for (const quote of belief.quotes) {
              expect(quote.trim().length).toBeGreaterThan(0);
              const matchedParent = (belief.input.derivedFrom ?? []).some((parentId) => {
                const parentContent = evidenceContentById.get(parentId);
                return parentContent !== undefined && parentContent.includes(quote);
              });
              expect(matchedParent).toBe(true);
            }
            const stored = engine.getBelief(belief.beliefId);
            expect(stored).toBeDefined();
            if (stored) {
              expect(stored.scopeId).toBe(belief.scopeId);
              expect(stored.content).toBe(belief.content);
              expect(stored.id).toBe(belief.beliefId);
            }
          }
        }
        expect(processedBeliefs).toBe(500);
        expect(beliefIds.size).toBe(500);

        // Entities and clusters build cross-document links within scopes.
        const clusterMembers = new Map<string, number>();
        for (const info of generatedEvidenceById.values()) {
          clusterMembers.set(info.clusterId, (clusterMembers.get(info.clusterId) ?? 0) + 1);
        }
        expect([...clusterMembers.values()].some((size) => size > 1)).toBe(true);

        // Cross-scope probe safety: pinned wrong-scope query never returns source IDs.
        const queries = generateProbeQueries("tiny", { seed: DEFAULT_SEED });
        expect(queries.length).toBeGreaterThan(15);
        for (const query of queries.filter((q) => q.kind === "cross_scope_negative")) {
          const response = await engine.recall({
            scopeId: query.scopeId,
            query: query.query,
            k: 5,
          });
          for (const item of response.items) {
            expect(item.scopeId).toBe(query.scopeId);
            expect(query.forbiddenIds).not.toContain(item.id);
          }
        }

        // Cold first recall after DB reopen + warm p50/p95/p99 + phase aggregates.
        const recall = await measureRecallScale(engine, queries, { k: 5 });
        expect(recall.queryCount).toBe(queries.length);
        expect(recall.k).toBe(5);
        expect(recall.cold.reopened).toBe(true);
        expectFiniteNonNegative(recall.cold.wallMs);
        expectFiniteNonNegative(recall.cold.elapsedMs);
        expect(recall.cold.returned).toBeGreaterThanOrEqual(0);
        expect(recall.cold.returned).toBeLessThanOrEqual(5);
        expect(typeof recall.cold.abstained).toBe("boolean");
        expect(recall.cold.status === "ok" || recall.cold.status === "nothing_known").toBe(true);
        expect(recall.cold.phases).toBeDefined();
        expect(Object.keys(recall.cold.phases).length).toBeGreaterThan(0);
        expectFiniteNonNegative(recall.cold.phases.visibilityMs ?? 0);
        expectFiniteNonNegative(recall.cold.phases.ftsMs ?? 0);

        expect(recall.warm.queries).toBe(queries.length);
        expectFiniteNonNegative(recall.warm.p50Ms);
        expectFiniteNonNegative(recall.warm.p95Ms);
        expectFiniteNonNegative(recall.warm.p99Ms);
        expect(recall.warm.p50Ms).toBeLessThanOrEqual(recall.warm.p95Ms);
        expect(recall.warm.p95Ms).toBeLessThanOrEqual(recall.warm.p99Ms);
        expect(recall.warm.minMs).toBeLessThanOrEqual(recall.warm.p50Ms);
        expect(recall.warm.maxMs).toBeGreaterThanOrEqual(recall.warm.p99Ms);
        expect(recall.warm.meanMs).toBeGreaterThanOrEqual(0);

        expect(recall.phases.queries).toBe(queries.length);
        for (const field of Object.keys(recall.phases.means)) {
          const meanValue = recall.phases.means[field as keyof typeof recall.phases.means];
          const totalValue = recall.phases.totals[field as keyof typeof recall.phases.totals];
          expectFiniteNonNegative(meanValue);
          expectFiniteNonNegative(totalValue);
        }
        expect(recall.phases.embedCacheHitCount).toBeGreaterThanOrEqual(0);
        expect(recall.phases.embedCacheHitCount).toBeLessThanOrEqual(queries.length);
        expectFiniteNonNegative(recall.phases.rerankCacheHits);
        expect(recall.rssMb).toBeGreaterThan(0);
        if (process.platform === "linux") {
          expect(typeof recall.logicalRcharBytes).toBe("number");
          expectFiniteNonNegative(recall.logicalRcharBytes);
        } else {
          expect(recall.logicalRcharBytes).toBeNull();
        }

        // Deterministic contentSha256 across identical seeds (fresh temp store).
        const dir2 = mkdtempSync(join(tmpdir(), "cortex-ops-scale-tiny-repeat-"));
        let engine2: CortexEngine | undefined;
        try {
          engine2 = new CortexEngine({ dbPath: join(dir2, "scale.db") });
          const repeat = await populateScaleStore(engine2, "tiny", { seed: DEFAULT_SEED });
          expect(repeat.contentSha256).toBe(metrics.contentSha256);
          expect(repeat.evidenceCount).toBe(metrics.evidenceCount);
          expect(repeat.beliefCount).toBe(metrics.beliefCount);

          const dir3 = mkdtempSync(join(tmpdir(), "cortex-ops-scale-tiny-seed43-"));
          let engine3: CortexEngine | undefined;
          try {
            engine3 = new CortexEngine({ dbPath: join(dir3, "scale.db") });
            const differentSeed = await populateScaleStore(engine3, "tiny", { seed: 43 });
            expect(differentSeed.contentSha256).not.toBe(metrics.contentSha256);
          } finally {
            engine3?.close();
            rmSync(dir3, { recursive: true, force: true });
          }
        } finally {
          engine2?.close();
          rmSync(dir2, { recursive: true, force: true });
        }
      } finally {
        try {
          engine?.close();
        } catch {
          // The cold-recall measurement already closed the original handle.
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  test("evidence and belief IDs are deterministic per seed", () => {
    expect(evidenceIdFor(42, 7)).toBe("ev_s42_7");
    expect(evidenceIdFor(42, 7)).toBe(evidenceIdFor(42, 7));
    expect(evidenceIdFor(42, 7)).not.toBe(evidenceIdFor(43, 7));
    expect(evidenceIdFor(42, 7)).not.toBe(evidenceIdFor(42, 8));
  });
});
