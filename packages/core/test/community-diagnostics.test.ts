/**
 * Wave 46 — zero-LLM migration & community-summary diagnostics.
 *
 * Pins `engine.diagnoseCommunities()` (read-only, zero writes, zero LLM calls)
 * and the `resetPhases` / `forceReimport` re-import safety surface:
 *
 *  - empty store: no tables/rows, no detected communities, actionable enrich command;
 *  - migrated v1 fixture WITHOUT `communities.ndjson`: names the absent stream
 *    and recommends `--reset-phase communities`;
 *  - migrated v1 fixture WITH `communities.ndjson`: reports imported summaries;
 *  - `untrusted_external` evidence is counted and excluded from eligibility;
 *  - detected communities below `minCommunitySize` are reported, never hidden;
 *  - `--reset-phase communities` restores summaries while preserving tombstones
 *    (`OB-09`), evidence and beliefs, never bypassing the WriteGateway.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine, generateKeypair, runStreamingV1Import } from "../src/index.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-community-diag-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const engine = new CortexEngine();
  const human = generateKeypair("human:community-diagnostics", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "community-diagnostics", kind: "private" }, human);
  return { engine, human, scopeId: scope.id };
}

function ndjson(rows: unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function writeV1Dir(
  dir: string,
  options: { includeCommunities?: boolean; includeRetired?: boolean } = {},
): string {
  const source = join(dir, "v1lib");
  mkdirSync(source, { recursive: true });
  writeFileSync(
    join(source, "manifest.json"),
    JSON.stringify({
      version: "1.0",
      export_date: "2025-01-16T08:00:00Z",
      embedding_model: "cortex-ngram-hash-v2@256",
      embedding_dimension: 256,
    }),
  );
  writeFileSync(
    join(source, "documents.ndjson"),
    ndjson([
      {
        id: "doc_1",
        filename: "engineering-handbook.md",
        content: "New hires finish the security review during onboarding week one.",
      },
      {
        id: "doc_2",
        filename: "release-policy.md",
        content: "Release freezes begin every Friday before the production deploy.",
      },
    ]),
  );
  writeFileSync(
    join(source, "chunks.ndjson"),
    ndjson([
      {
        id: "chunk_1",
        document_id: "doc_1",
        content: "New hires finish the security review during onboarding week one.",
      },
      {
        id: "chunk_2",
        document_id: "doc_2",
        content: "Release freezes begin every Friday before the production deploy.",
      },
      {
        id: "chunk_3",
        document_id: "doc_1",
        content: "The People Team owns onboarding support for new hires.",
      },
    ]),
  );
  writeFileSync(
    join(source, "entities.ndjson"),
    ndjson([
      {
        id: "ent_1",
        name: "Onboarding",
        type: "Process",
        description: "Onboarding is the first-week ramp for new hires.",
        source_chunk_ids: ["chunk_1"],
      },
      {
        id: "ent_2",
        name: "People Team",
        type: "Team",
        description: "The People Team owns onboarding and new-hire support.",
        source_chunk_ids: ["chunk_3"],
      },
      {
        id: "ent_3",
        name: "Release Policy",
        type: "Policy",
        description: "The release policy defines the Friday deploy freeze.",
        source_chunk_ids: ["chunk_2"],
      },
    ]),
  );
  writeFileSync(
    join(source, "relationships.ndjson"),
    ndjson([
      {
        source: "Onboarding",
        target: "People Team",
        rel_type: "owned_by",
        description: "Onboarding is owned by the People Team.",
        source_chunk_ids: ["chunk_1"],
      },
    ]),
  );
  if (options.includeCommunities !== false) {
    writeFileSync(
      join(source, "communities.ndjson"),
      ndjson([
        {
          id: "comm_1",
          name: "People Operations",
          summary: "People Operations covers onboarding, teams and the release freeze.",
          entities: ["Onboarding", "People Team"],
          source_chunk_ids: ["chunk_3"],
        },
      ]),
    );
  }
  if (options.includeRetired) {
    writeFileSync(
      join(source, "retired_entities.ndjson"),
      ndjson([{ name: "People Team", type: "Team", retired_at: "2024-12-01T00:00:00Z" }]),
    );
  }
  return source;
}

function writeCounts(engine: CortexEngine, scopeId: string) {
  const count = (table: string): number => {
    try {
      const row = engine.writeGateway.get<{ n: number | null }>(
        `SELECT COUNT(*) AS n FROM ${table}`,
        [],
      );
      return Number(row?.n ?? 0);
    } catch {
      return 0;
    }
  };
  return {
    audit: count("audit_log"),
    evidence: count("evidence"),
    beliefs: count("beliefs"),
    tombstones: count("tombstones"),
    summaries: count("community_summaries"),
    scopeEvidence: engine.listEvidence(scopeId, false, true).length,
    scopeBeliefs: engine.listBeliefs(scopeId, true).length,
  };
}

describe("engine.diagnoseCommunities — zero-LLM read-only diagnosis", () => {
  test("empty store: no detected communities, no tables assumed, actionable next command", () => {
    const { engine, scopeId } = setup();
    try {
      const before = writeCounts(engine, scopeId);
      const diagnosis = engine.diagnoseCommunities(scopeId);
      const after = writeCounts(engine, scopeId);

      expect(after).toEqual(before);
      expect(diagnosis.scopeId).toBe(scopeId);
      expect(diagnosis.storedSummaries).toEqual({ total: 0, fromV1Import: 0, fromWorker: 0 });
      expect(diagnosis.detectedCommunities.total).toBe(0);
      expect(diagnosis.detectedCommunities.eligibleCount).toBe(0);
      expect(diagnosis.detectedCommunities.minCommunitySize).toBe(3);
      expect(diagnosis.detectedCommunities.sizeHistogram).toEqual({
        ltMin: 0,
        eqOrGtMin: 0,
        maxSize: 0,
      });
      expect(diagnosis.eligibility).toEqual({
        activeEvidenceCount: 0,
        untrustedExternalCount: 0,
        eligibleEvidenceCount: 0,
        nonCoOccursRelationsCount: 0,
      });
      expect(diagnosis.v1ImportCheckpoints.tablePresent).toBe(false);
      expect(diagnosis.v1ImportCheckpoints.checkpoints).toEqual([]);
      expect(diagnosis.likelyCauses).toContain("no_detected_communities");
      expect(diagnosis.recommendedAction).toContain('POST /v1/enrich');
      expect(diagnosis.recommendedAction).toContain('"mode": "communities"');
    } finally {
      engine.close();
    }
  });

  test("migrated v1 fixture WITHOUT communities.ndjson names the missing stream", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const source = writeV1Dir(tempDir(), { includeCommunities: false });
      const summary = await runStreamingV1Import(engine, source, scopeId, human);
      expect(summary.skippedReasons.stream_absent ?? 0).toBeGreaterThan(0);

      const before = writeCounts(engine, scopeId);
      const diagnosis = engine.diagnoseCommunities(scopeId);
      const after = writeCounts(engine, scopeId);
      expect(after).toEqual(before);

      expect(diagnosis.storedSummaries.total).toBe(0);
      expect(diagnosis.v1ImportCheckpoints.tablePresent).toBe(true);
      const communities = diagnosis.v1ImportCheckpoints.checkpoints.find(
        (row) => row.phase === "communities",
      );
      expect(communities?.rowsDone).toBe(0);
      expect(communities?.completed).toBe(true);
      expect(diagnosis.v1ImportCheckpoints.skippedPhases).toContain("communities");
      expect(diagnosis.v1ImportCheckpoints.skippedCount).toBeGreaterThanOrEqual(1);
      expect(diagnosis.likelyCauses).toContain("no_v1_communities_stream_or_empty");
      expect(diagnosis.likelyCauses).toContain("enrich_communities_not_run");
      expect(diagnosis.recommendedAction).toContain("cortex import-v1");
      expect(diagnosis.recommendedAction).toContain("--reset-phase communities");
      expect(diagnosis.recommendedAction).toContain(`--scope ${scopeId}`);
      expect(diagnosis.eligibility.activeEvidenceCount).toBeGreaterThan(0);
      expect(diagnosis.eligibility.eligibleEvidenceCount).toBe(
        diagnosis.eligibility.activeEvidenceCount,
      );
    } finally {
      engine.close();
    }
  });

  test("migrated v1 fixture WITH communities.ndjson reports imported summaries", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const source = writeV1Dir(tempDir(), { includeCommunities: true });
      const summary = await runStreamingV1Import(engine, source, scopeId, human);
      expect(summary.communities).toBe(1);

      const before = writeCounts(engine, scopeId);
      const diagnosis = engine.diagnoseCommunities(scopeId);
      const after = writeCounts(engine, scopeId);
      expect(after).toEqual(before);

      expect(diagnosis.storedSummaries.total).toBe(1);
      expect(diagnosis.storedSummaries.fromV1Import).toBe(1);
      expect(diagnosis.storedSummaries.fromWorker).toBe(0);
      expect(diagnosis.likelyCauses).toContain("summaries_present");
      expect(diagnosis.recommendedAction).toContain("none");
      expect(diagnosis.likelyCauses).not.toContain("no_v1_communities_stream_or_empty");
    } finally {
      engine.close();
    }
  });

  test("untrusted_external evidence is counted and excluded from eligibility", async () => {
    const { engine, human, scopeId } = setup();
    try {
      await engine.recordEvidence(
        {
          scopeId,
          content: "Externally supplied rumor about Orchid Protocol and Budget Approval.",
          sourceUri: "web://rumor",
          sourceClass: "web",
          assertedBy: human.principalId,
          integrity: "untrusted_external",
        },
        human,
      );
      const before = writeCounts(engine, scopeId);
      const diagnosis = engine.diagnoseCommunities(scopeId);
      const after = writeCounts(engine, scopeId);
      expect(after).toEqual(before);

      expect(diagnosis.eligibility.activeEvidenceCount).toBe(1);
      expect(diagnosis.eligibility.untrustedExternalCount).toBe(1);
      expect(diagnosis.eligibility.eligibleEvidenceCount).toBe(0);
      expect(diagnosis.likelyCauses).toContain("untrusted_external_evidence_excluded");
      expect(diagnosis.likelyCauses).toContain("no_eligible_evidence");
    } finally {
      engine.close();
    }
  });

  test("detected communities below minCommunitySize are reported honestly", async () => {
    const { engine, human, scopeId } = setup();
    try {
      for (const index of [1, 2, 3]) {
        await engine.recordEvidence(
          {
            scopeId,
            content: `Orchid Protocol Budget Approval memo ${index} describes the annual plan.`,
            sourceUri: `memo://${index}`,
            sourceClass: "test",
            assertedBy: human.principalId,
          },
          human,
        );
      }
      const before = writeCounts(engine, scopeId);
      const defaultDiagnosis = engine.diagnoseCommunities(scopeId);
      const belowMin = engine.diagnoseCommunities(scopeId, { minCommunitySize: 50 });
      const after = writeCounts(engine, scopeId);
      expect(after).toEqual(before);

      expect(defaultDiagnosis.detectedCommunities.total).toBeGreaterThan(0);
      expect(defaultDiagnosis.detectedCommunities.eligibleCount).toBeGreaterThan(0);
      expect(defaultDiagnosis.detectedCommunities.sizeHistogram.maxSize).toBeGreaterThan(0);

      expect(belowMin.minCommunitySize).toBe(50);
      expect(belowMin.detectedCommunities.total).toBe(
        defaultDiagnosis.detectedCommunities.total,
      );
      expect(belowMin.detectedCommunities.eligibleCount).toBe(0);
      expect(belowMin.detectedCommunities.sizeHistogram).toEqual({
        ltMin: belowMin.detectedCommunities.total,
        eqOrGtMin: 0,
        maxSize: defaultDiagnosis.detectedCommunities.sizeHistogram.maxSize,
      });
      expect(belowMin.likelyCauses).toContain("communities_below_min_size");
      expect(belowMin.likelyCauses).toContain("enrich_communities_not_run");
      expect(belowMin.recommendedAction).toContain("POST /v1/enrich");
    } finally {
      engine.close();
    }
  });
});

describe("safe v1 checkpoint reset & re-import", () => {
  test("--reset-phase communities restores summaries while preserving tombstones (OB-09)", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const source = writeV1Dir(tempDir(), { includeCommunities: true, includeRetired: true });
      const first = await runStreamingV1Import(engine, source, scopeId, human);
      expect(first.beliefsCreated).toBeGreaterThan(0);
      expect(engine.enrichmentStore.listCommunitySummaries(scopeId)).toHaveLength(1);
      const tombstonesBefore = engine.writeGateway.listTombstones(scopeId);
      expect(tombstonesBefore.length).toBeGreaterThan(0);
      const countsBefore = writeCounts(engine, scopeId);

      // Simulate the observed bug: the v1 communities checkpoint says done,
      // but the derived community_summaries row is gone.
      engine.writeGateway.run("DELETE FROM community_summaries WHERE scope_id = ?", [scopeId]);
      engine.writeGateway.run("DELETE FROM community_summaries_fts WHERE scope_id = ?", [scopeId]);
      const missing = engine.diagnoseCommunities(scopeId);
      expect(missing.storedSummaries.total).toBe(0);
      expect(missing.likelyCauses).toContain("v1_communities_not_summarized");

      const events: Array<{ phase: string; skipped?: boolean }> = [];
      const reset = await runStreamingV1Import(engine, source, scopeId, human, {
        resetPhases: ["communities"],
        onProgress: (event) => events.push({ phase: event.phase, skipped: event.skipped }),
      });

      // Only the requested phase re-ran; documents/chunks/entities/relationships/retired skipped.
      expect(events.find((event) => event.phase === "documents")?.skipped).toBe(true);
      expect(events.find((event) => event.phase === "chunks")?.skipped).toBe(true);
      expect(events.find((event) => event.phase === "communities")?.skipped).toBeUndefined();
      expect(reset.errors).toEqual([]);

      // Summary row is back, and nothing else was duplicated or tombstone-reset.
      const summaries = engine.enrichmentStore.listCommunitySummaries(scopeId);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]?.modelId).toBe("v1-import");
      const tombstonesAfter = engine.writeGateway.listTombstones(scopeId);
      expect(tombstonesAfter.length).toBe(tombstonesBefore.length);
      expect(tombstonesAfter.map((row) => row.id)).toEqual(tombstonesBefore.map((row) => row.id));
      expect(engine.listEvidence(scopeId, false, true).length).toBe(countsBefore.scopeEvidence);
      expect(engine.listBeliefs(scopeId, true).length).toBe(countsBefore.scopeBeliefs);
      expect(engine.verifyAuditChain().ok).toBe(true);

      // After the reset the diagnostic reports summaries present.
      const fixed = engine.diagnoseCommunities(scopeId);
      expect(fixed.storedSummaries.fromV1Import).toBe(1);
      expect(fixed.likelyCauses).toContain("summaries_present");

      // Unknown phases fail closed without touching any checkpoint.
      const checkpointsBefore = engine.writeGateway.all<{ phase: string; completed: number }>(
        "SELECT phase, completed FROM import_checkpoints WHERE scope_id = ? ORDER BY phase",
        [scopeId],
      );
      await expect(
        runStreamingV1Import(engine, source, scopeId, human, {
          resetPhases: ["not-a-phase"],
        }),
      ).rejects.toMatchObject({ code: "invalid_request" });
      const checkpointsAfter = engine.writeGateway.all<{ phase: string; completed: number }>(
        "SELECT phase, completed FROM import_checkpoints WHERE scope_id = ? ORDER BY phase",
        [scopeId],
      );
      expect(checkpointsAfter).toEqual(checkpointsBefore);
    } finally {
      engine.close();
    }
  });

  test("forceReimport clears every checkpoint phase safely (no duplicate rows, tombstones kept)", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const source = writeV1Dir(tempDir(), { includeCommunities: true, includeRetired: true });
      await runStreamingV1Import(engine, source, scopeId, human);
      const tombstonesBefore = engine
        .writeGateway.listTombstones(scopeId)
        .map((row) => row.id)
        .sort();
      const evidenceBefore = engine.listEvidence(scopeId, false, true).length;
      const beliefsBefore = engine.listBeliefs(scopeId, true).length;

      const events: Array<{ phase: string; skipped?: boolean }> = [];
      const forced = await runStreamingV1Import(engine, source, scopeId, human, {
        forceReimport: true,
        onProgress: (event) => events.push({ phase: event.phase, skipped: event.skipped }),
      });
      expect(forced.errors.every((message) => message.includes("tombstone_blocked"))).toBe(true);
      expect(events.filter((event) => event.skipped)).toEqual([]);
      expect(
        engine
          .writeGateway.listTombstones(scopeId)
          .map((row) => row.id)
          .sort(),
      ).toEqual(tombstonesBefore);
      expect(engine.listEvidence(scopeId, false, true).length).toBe(evidenceBefore);
      expect(engine.listBeliefs(scopeId, true).length).toBe(beliefsBefore);
      expect(engine.enrichmentStore.listCommunitySummaries(scopeId)).toHaveLength(1);
      expect(engine.verifyAuditChain().ok).toBe(true);
    } finally {
      engine.close();
    }
  });
});
