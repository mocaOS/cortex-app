#!/usr/bin/env bun
/**
 * Cortex v2 — Knowledge Graph Quality Benchmark (Path C, Finding 3 + 6.1).
 *
 * Offline, judge-free measurement of the four quality promises a knowledge
 * graph has to keep:
 *
 * 1. `entityResolution` — merge precision, merge recall, false-merge rate and
 *    ambiguous escalation on a frozen gold set, plus the `MAX_RESOLUTION_ENTITIES
 *    = 5_000` newest-first window blindspot on a 5,200-entity scope.
 * 2. `relationGrounding` — `evidence_links` yield per multi-document typed
 *    relation, sentence-offset verification against subject/object names, and
 *    I11 poisoning isolation (no trusted bridge may touch `untrusted_external`).
 * 3. `communityPurity` — structural topic purity of detected communities over a
 *    four-domain corpus with a cross-domain bridge, plus post-`forget()` scrub
 *    of every reference to the forgotten evidence.
 * 4. `promptSurvival` — exact fact-survival rate of `packRecallItems()` across
 *    token budgets versus a 400-char head-truncation baseline (the Hermes
 *    `_render_items` shape).
 *
 * Zero network, zero secrets, zero new `CORTEX_*` environment variables and no
 * persisted fixtures: every engine is an in-memory SQLite instance with a
 * fixed clock and deterministic embedder. Runtime budget: < 10 s.
 *
 * Usage:
 *   bun run evals/graph-quality/src/runner.ts [--json]
 */

import {
  CortexEngine,
  generateKeypair,
  normalizeValueText,
  packRecallItems,
  resolveEntityCandidates,
  splitIntoSentences,
  type EntityCandidate,
  type IntegrityLevel,
} from "@mocaos/cortex-core";
import { GraphEnrichmentWorker, ensureGraphEnrichmentSchema } from "@mocaos/cortex-worker";

import {
  HARD_NON_DUPLICATE_PAIRS,
  TRUE_DUPLICATE_PAIRS,
  candidateFromSpec,
  type GoldPair,
} from "./gold-sets.ts";

// ---------------------------------------------------------------------------
// Shared constants
// ---------------------------------------------------------------------------

const FIXED_NOW = 1_800_000_000_000;
export const MAX_RESOLUTION_ENTITIES = 5_000;
export const WINDOW_STRESS_PAIR_COUNT = 200;
export const WINDOW_STRESS_FILLER_COUNT = 4_800;
export const WINDOW_STRESS_TOTAL_ENTITIES =
  WINDOW_STRESS_PAIR_COUNT * 2 + WINDOW_STRESS_FILLER_COUNT;
export const PROMPT_SURVIVAL_BUDGETS = [256, 512, 1024, 2048, 4096] as const;
export const HEAD_TRUNCATION_CHARS = 400;
const FORGOTTEN_TOKEN = "WITHDRAWN-TOKEN-7741";
const RELATION_SCHEMA_VERSION = "cortex/relation-schema@1";

// ---------------------------------------------------------------------------
// 1. Entity resolution precision / recall + window-overflow stress
// ---------------------------------------------------------------------------

export interface FalseMergeRecord {
  id: string;
  category: string;
  existingName: string;
  incomingName: string;
  channel: "exact_name" | "identity_property" | "lsh_auto_merge";
  matchedValue: string;
}

export interface MissedDuplicateRecord {
  id: string;
  category: string;
  outcome: "ambiguous" | "novel";
  reasons: string[];
}

export interface WindowStressResult {
  totalEntities: number;
  windowSize: number;
  windowExcludedEntities: number;
  pairsTotal: number;
  fullScopeMergedPairs: number;
  windowedMergedPairs: number;
  windowBlindspotMissedPairs: number;
  fullScopeRecall: number;
  windowedRecall: number;
  recallDrop: number;
  note: string;
}

export interface LiveWorkerWindowProbeResult {
  totalEntities: number;
  windowSize: number;
  windowExcludedEntities: number;
  pairsTotal: number;
  liveWorkerMergedPairs: number;
  liveWorkerMissedPairs: number;
  falseMerges: number;
  liveWorkerElapsedMs: number;
  note: string;
}

export interface EntityResolutionResult {
  goldSet: {
    trueDuplicates: number;
    hardNonDuplicates: number;
    totalPairs: number;
  };
  trueDuplicateMerged: number;
  trueDuplicateAmbiguous: number;
  trueDuplicateNovel: number;
  falseMergesCount: number;
  mergePrecision: number;
  mergeRecall: number;
  falseMergeRate: number;
  ambiguousEscalationRate: number;
  falseMerges: FalseMergeRecord[];
  missedDuplicates: MissedDuplicateRecord[];
  windowStress: WindowStressResult;
  liveWorkerWindowProbe: LiveWorkerWindowProbeResult;
}

type GoldOutcome =
  | {
      merged: true;
      channel: "exact_name" | "identity_property" | "lsh_auto_merge";
      matchedValue: string;
    }
  | { merged: false; escalated: boolean; reasons: string[] };

function evaluateGoldPair(pair: GoldPair): GoldOutcome {
  const existing = candidateFromSpec(pair.existing, `gold:${pair.id}:existing`);
  const incoming = candidateFromSpec(pair.incoming, `gold:${pair.id}:incoming`);
  const result = resolveEntityCandidates([incoming], [existing]);
  const exact = result.exactMatches[0];
  const lsh = result.lshAutoMerges[0];
  const alias = result.aliasMerges?.[0];
  if (exact) {
    return {
      merged: true,
      channel: exact.channel,
      matchedValue: exact.matchedValue,
    };
  }
  if (lsh) {
    return {
      merged: true,
      channel: "lsh_auto_merge",
      matchedValue: `jaccard=${lsh.jaccard.toFixed(6)}`,
    };
  }
  if (alias) {
    return {
      merged: true,
      channel: "lsh_auto_merge",
      matchedValue: `alias=${alias.channel}:${alias.score.toFixed(6)}`,
    };
  }
  const reasons = result.ambiguousPairs.flatMap((candidate) => [...candidate.reasons]);
  return {
    merged: false,
    escalated: result.ambiguousPairs.length > 0,
    reasons: [...new Set(reasons)].sort(),
  };
}

interface StressEntityRow {
  id: string;
  name: string;
  kind: string | null;
  aliases_json: string | null;
  created_at: number;
}

function parseAliasesJson(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string");
  } catch {
    return [];
  }
}

function stressCandidateFromRow(row: StressEntityRow): EntityCandidate {
  const aliases = parseAliasesJson(row.aliases_json);
  return {
    id: row.id,
    name: row.name,
    ...(typeof row.kind === "string" && row.kind.length > 0 ? { kind: row.kind } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
  };
}

function mergedIncomingIds(result: ReturnType<typeof resolveEntityCandidates>): Set<string> {
  const merged = new Set<string>();
  for (const match of result.exactMatches) merged.add(match.incomingId);
  for (const merge of result.lshAutoMerges) merged.add(merge.incomingId);
  for (const merge of result.aliasMerges ?? []) merged.add(merge.incomingId);
  return merged;
}

function runWindowStressProbe(): WindowStressResult {
  const engine = new CortexEngine({ now: () => FIXED_NOW });
  try {
    const signer = generateKeypair("human:graph-quality-window-stress", "human");
    engine.registerPrincipal(signer);
    const scope = engine.createScope(
      { name: "graph-quality window stress", kind: "team" },
      signer,
    );
    const scopeId = scope.id;

    const insert = engine.db.prepare(
      `INSERT INTO entities
       (id, scope_id, name, normalized_name, kind, created_at, created_by, aliases_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    engine.writeGateway.transaction(() => {
      // Older canonical entities are created first.
      for (let index = 0; index < WINDOW_STRESS_PAIR_COUNT; index += 1) {
        const pad = String(index + 1).padStart(4, "0");
        const name = `Kestrel Freight ${pad}`;
        insert.run(
          `stress_old_${pad}`,
          scopeId,
          name,
          normalizeValueText(name),
          "organization",
          FIXED_NOW + index,
          "human:graph-quality-window-stress",
          null,
        );
      }
      // Filler bulk in the middle of the corpus.
      for (let index = 0; index < WINDOW_STRESS_FILLER_COUNT; index += 1) {
        const pad = String(index + 1).padStart(4, "0");
        const name = `Filler Ledger ${pad}`;
        insert.run(
          `stress_filler_${pad}`,
          scopeId,
          name,
          normalizeValueText(name),
          "organization",
          FIXED_NOW + 1_000 + index,
          "human:graph-quality-window-stress",
          null,
        );
      }
      // Newer duplicates are written at the tail (newest-first window keeps
      // these and drops the old canonical rows).
      for (let index = 0; index < WINDOW_STRESS_PAIR_COUNT; index += 1) {
        const pad = String(index + 1).padStart(4, "0");
        const canonical = `Kestrel Freight ${pad}`;
        const variant = `${canonical} Incorporated`;
        insert.run(
          `stress_new_${pad}`,
          scopeId,
          variant,
          normalizeValueText(variant),
          "organization",
          FIXED_NOW + 10_000 + index,
          "llm:graph-quality-window-stress",
          JSON.stringify([canonical]),
        );
      }
    });

    const allRows = engine.db
      .prepare(
        `SELECT id, name, kind, aliases_json, created_at FROM entities
         WHERE scope_id = ? ORDER BY created_at ASC, id ASC`,
      )
      .all<StressEntityRow>(scopeId);
    // This is the production selection in
    // `GraphEnrichmentWorker.entityResolutionPhase()`:
    //   ORDER BY created_at DESC, id DESC LIMIT MAX_RESOLUTION_ENTITIES
    const windowRows = engine.db
      .prepare(
        `SELECT id, name, kind, aliases_json, created_at FROM entities
         WHERE scope_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all<StressEntityRow>(scopeId, MAX_RESOLUTION_ENTITIES);

    const incomingDuplicates = allRows
      .filter((row) => row.id.startsWith("stress_new_"))
      .map(stressCandidateFromRow);
    const fullExisting = allRows
      .filter((row) => !row.id.startsWith("stress_new_"))
      .map(stressCandidateFromRow);
    const windowExisting = windowRows
      .filter((row) => !row.id.startsWith("stress_new_"))
      .map(stressCandidateFromRow);

    const fullResolution = resolveEntityCandidates(incomingDuplicates, fullExisting);
    const windowResolution = resolveEntityCandidates(incomingDuplicates, windowExisting);
    const fullMerged = mergedIncomingIds(fullResolution);
    const windowMerged = mergedIncomingIds(windowResolution);
    const blindspotMissed = [...fullMerged].filter((id) => !windowMerged.has(id)).length;
    const pairsTotal = WINDOW_STRESS_PAIR_COUNT;

    return {
      totalEntities: allRows.length,
      windowSize: windowRows.length,
      windowExcludedEntities: allRows.length - windowRows.length,
      pairsTotal,
      fullScopeMergedPairs: fullMerged.size,
      windowedMergedPairs: windowMerged.size,
      windowBlindspotMissedPairs: blindspotMissed,
      fullScopeRecall: pairsTotal > 0 ? fullMerged.size / pairsTotal : 0,
      windowedRecall: pairsTotal > 0 ? windowMerged.size / pairsTotal : 0,
      recallDrop:
        pairsTotal > 0 ? (fullMerged.size - windowMerged.size) / pairsTotal : 0,
      note:
        "Newest-first LIMIT 5_000 drops 200 older canonical entities when 200 newer duplicates sit at the tail; those 200 duplicate pairs become invisible to the resolver.",
    };
  } finally {
    engine.close();
  }
}

interface EntityResolutionWorkerInternals {
  entityResolutionPhase(): Promise<number>;
}

/**
 * Live cross-window probe of the production `GraphEnrichmentWorker`'s
 * `entityResolutionPhase()` over the same 5,200-entity stress scope the
 * simulated probe above models: 200 older curated canonicals, 4,800 fillers,
 * and 200 newer `llm:` duplicates at the tail.
 *
 * On `main` (Wave 41) the newest-first `LIMIT 5_000` window drops the 200 old
 * canonicals, so the worker honestly reports 0/200 merged pairs. Once the
 * cross-window resolution fix lands it flips to 200/200 without touching this
 * probe.
 */
export async function runLiveWorkerWindowProbe(): Promise<LiveWorkerWindowProbeResult> {
  const engine = new CortexEngine({ now: () => FIXED_NOW });
  try {
    const signer = generateKeypair("human:graph-quality-live-worker", "human");
    engine.registerPrincipal(signer);
    const scope = engine.createScope(
      { name: "graph-quality live worker window probe", kind: "team" },
      signer,
    );
    const scopeId = scope.id;
    ensureGraphEnrichmentSchema(engine.db);

    const insert = engine.db.prepare(
      `INSERT INTO entities
       (id, scope_id, name, normalized_name, kind, created_at, created_by, aliases_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    engine.writeGateway.transaction(() => {
      for (let index = 0; index < WINDOW_STRESS_PAIR_COUNT; index += 1) {
        const pad = String(index + 1).padStart(4, "0");
        const name = `Kestrel Freight ${pad}`;
        insert.run(
          `stress_old_${pad}`,
          scopeId,
          name,
          normalizeValueText(name),
          "organization",
          FIXED_NOW + index,
          "human:graph-quality-live-worker",
          null,
        );
      }
      for (let index = 0; index < WINDOW_STRESS_FILLER_COUNT; index += 1) {
        const pad = String(index + 1).padStart(4, "0");
        const name = `Filler Ledger ${pad}`;
        insert.run(
          `stress_filler_${pad}`,
          scopeId,
          name,
          normalizeValueText(name),
          "organization",
          FIXED_NOW + 1_000 + index,
          "human:graph-quality-live-worker",
          null,
        );
      }
      for (let index = 0; index < WINDOW_STRESS_PAIR_COUNT; index += 1) {
        const pad = String(index + 1).padStart(4, "0");
        const canonical = `Kestrel Freight ${pad}`;
        const variant = `${canonical} Incorporated`;
        insert.run(
          `stress_new_${pad}`,
          scopeId,
          variant,
          normalizeValueText(variant),
          "organization",
          FIXED_NOW + 10_000 + index,
          "llm:graph-quality-live-worker",
          JSON.stringify([canonical]),
        );
      }
    });

    const worker = new GraphEnrichmentWorker({
      engine,
      signer,
      scopeId,
      llm: stubLlmClient(),
    });
    const internals = worker as unknown as EntityResolutionWorkerInternals;

    const startedAt = performance.now();
    await internals.entityResolutionPhase();
    const liveWorkerElapsedMs = Math.round(performance.now() - startedAt);

    const remainingRows = engine.db
      .prepare(`SELECT id FROM entities WHERE scope_id = ?`)
      .all<{ id: string }>(scopeId);
    const remainingIds = new Set(remainingRows.map((row) => row.id));
    let missed = 0;
    let oldLost = 0;
    let fillerLost = 0;
    for (let index = 0; index < WINDOW_STRESS_PAIR_COUNT; index += 1) {
      const pad = String(index + 1).padStart(4, "0");
      if (remainingIds.has(`stress_new_${pad}`)) missed += 1;
      if (!remainingIds.has(`stress_old_${pad}`)) oldLost += 1;
    }
    for (let index = 0; index < WINDOW_STRESS_FILLER_COUNT; index += 1) {
      const pad = String(index + 1).padStart(4, "0");
      if (!remainingIds.has(`stress_filler_${pad}`)) fillerLost += 1;
    }
    const merged = WINDOW_STRESS_PAIR_COUNT - missed;
    const totalEntities = WINDOW_STRESS_TOTAL_ENTITIES;
    const windowSize = Math.min(MAX_RESOLUTION_ENTITIES, totalEntities);

    return {
      totalEntities,
      windowSize,
      windowExcludedEntities: totalEntities - windowSize,
      pairsTotal: WINDOW_STRESS_PAIR_COUNT,
      liveWorkerMergedPairs: merged,
      liveWorkerMissedPairs: missed,
      falseMerges: oldLost + fillerLost,
      liveWorkerElapsedMs,
      note:
        "Runs the real GraphEnrichmentWorker.entityResolutionPhase() on a fresh 5,200-entity SQLite scope; merged+missed must always equal 200 and curated canonicals/fillers must never be merged away.",
    };
  } finally {
    engine.close();
  }
}

export async function runEntityResolutionBenchmark(): Promise<EntityResolutionResult> {
  let trueMerged = 0;
  let trueAmbiguous = 0;
  let trueNovel = 0;
  let falseMerged = 0;
  let escalated = 0;
  const falseMerges: FalseMergeRecord[] = [];
  const missedDuplicates: MissedDuplicateRecord[] = [];

  for (const pair of TRUE_DUPLICATE_PAIRS) {
    const outcome = evaluateGoldPair(pair);
    if (outcome.merged) {
      trueMerged += 1;
    } else if (outcome.escalated) {
      trueAmbiguous += 1;
      escalated += 1;
      missedDuplicates.push({
        id: pair.id,
        category: pair.category,
        outcome: "ambiguous",
        reasons: [...outcome.reasons],
      });
    } else {
      trueNovel += 1;
      missedDuplicates.push({
        id: pair.id,
        category: pair.category,
        outcome: "novel",
        reasons: [],
      });
    }
  }

  for (const pair of HARD_NON_DUPLICATE_PAIRS) {
    const outcome = evaluateGoldPair(pair);
    if (outcome.merged) {
      falseMerged += 1;
      falseMerges.push({
        id: pair.id,
        category: pair.category,
        existingName: pair.existing.name,
        incomingName: pair.incoming.name,
        channel: outcome.channel,
        matchedValue: outcome.matchedValue,
      });
    } else if (outcome.escalated) {
      escalated += 1;
    }
  }

  const totalPairs = TRUE_DUPLICATE_PAIRS.length + HARD_NON_DUPLICATE_PAIRS.length;
  const mergedDecisions = trueMerged + falseMerged;

  return {
    goldSet: {
      trueDuplicates: TRUE_DUPLICATE_PAIRS.length,
      hardNonDuplicates: HARD_NON_DUPLICATE_PAIRS.length,
      totalPairs,
    },
    trueDuplicateMerged: trueMerged,
    trueDuplicateAmbiguous: trueAmbiguous,
    trueDuplicateNovel: trueNovel,
    falseMergesCount: falseMerged,
    mergePrecision: mergedDecisions > 0 ? trueMerged / mergedDecisions : 0,
    mergeRecall: TRUE_DUPLICATE_PAIRS.length > 0 ? trueMerged / TRUE_DUPLICATE_PAIRS.length : 0,
    falseMergeRate:
      HARD_NON_DUPLICATE_PAIRS.length > 0
        ? falseMerged / HARD_NON_DUPLICATE_PAIRS.length
        : 0,
    ambiguousEscalationRate: totalPairs > 0 ? escalated / totalPairs : 0,
    falseMerges,
    missedDuplicates,
    windowStress: runWindowStressProbe(),
    liveWorkerWindowProbe: await runLiveWorkerWindowProbe(),
  };
}

// ---------------------------------------------------------------------------
// 2. Relation grounding & poisoning isolation
// ---------------------------------------------------------------------------

export interface RelationGroundingResult {
  documents: {
    trusted: number;
    untrusted: number;
  };
  relations: {
    total: number;
    multiDocument: number;
    trustedMultiDocument: number;
    sameDocument: number;
  };
  linksTotal: number;
  trustedLinkCount: number;
  untrustedLinkCount: number;
  groundedLinkYield: number;
  trustedGroundedLinkYield: number;
  sentenceOffsetVerifiedCount: number;
  subjectObjectSentenceVerificationRate: number;
  untrustedBridgeLeakCount: number;
  trustedQueryLinkCount: number;
}

interface GroundingWorkerInternals {
  upsertRelation(input: {
    source: string;
    target: string;
    predicate: string;
    schemaVersion?: string;
    description?: string;
    evidenceIds: string[];
    entityIds: Map<string, string>;
  }): string | undefined;
  linkRelationEvidence(input: {
    relationId: string;
    predicate: string;
    isCanonical: boolean;
    source: string;
    target: string;
    evidenceIds: readonly string[];
  }): void;
}

interface GroundingDocFixture {
  key: string;
  content: string;
  integrity: IntegrityLevel;
  sourceUri: string;
}

interface GroundingRelationFixture {
  key: string;
  source: string;
  target: string;
  predicate: string;
  isCanonical: boolean;
  evidenceKeys: readonly string[];
  schemaVersion: string;
}

const GROUNDING_DOCS: readonly GroundingDocFixture[] = [
  {
    key: "a",
    content:
      "Quarterly governance note for the treasury function. Zephyr Treasury governs the Zephyr Ledger every quarter.",
    integrity: "verified_internal",
    sourceUri: "doc://graph-quality/trusted-a",
  },
  {
    key: "b",
    content:
      "Audit memo on ledger records. Zephyr Ledger records every Zephyr Treasury transfer in detail.",
    integrity: "verified_internal",
    sourceUri: "doc://graph-quality/trusted-b",
  },
  {
    key: "c",
    content:
      "Summary bulletin for the board. Zephyr Treasury publishes the Zephyr Ledger summary.",
    integrity: "verified_internal",
    sourceUri: "doc://graph-quality/trusted-c",
  },
  {
    key: "u",
    content:
      "External poison claim. Poison Shell claims Zephyr Treasury hides the Zephyr Ledger from regulators.",
    integrity: "untrusted_external",
    sourceUri: "doc://graph-quality/untrusted-u",
  },
  {
    key: "v",
    content:
      "Second external note. Poison Shell operates outside Zephyr Ledger oversight and threatens Zephyr Treasury.",
    integrity: "untrusted_external",
    sourceUri: "doc://graph-quality/untrusted-v",
  },
  {
    key: "s",
    content:
      "Single document note. Zephyr Treasury owns the Zephyr Ledger in one chunk.",
    integrity: "verified_internal",
    sourceUri: "doc://graph-quality/trusted-s",
  },
];

const GROUNDING_RELATIONS: readonly GroundingRelationFixture[] = [
  {
    key: "trusted-governs",
    source: "Zephyr Treasury",
    target: "Zephyr Ledger",
    predicate: "REGULATES",
    isCanonical: true,
    evidenceKeys: ["a", "b"],
    schemaVersion: RELATION_SCHEMA_VERSION,
  },
  {
    key: "trusted-ledger-part",
    source: "Zephyr Ledger",
    target: "Zephyr Treasury",
    predicate: "PART_OF",
    isCanonical: false,
    evidenceKeys: ["a", "b", "c"],
    schemaVersion: RELATION_SCHEMA_VERSION,
  },
  {
    key: "mixed-governs",
    source: "Zephyr Treasury",
    target: "Poison Shell",
    predicate: "REGULATES",
    isCanonical: true,
    evidenceKeys: ["a", "u"],
    schemaVersion: RELATION_SCHEMA_VERSION,
  },
  {
    key: "untrusted-part",
    source: "Poison Shell",
    target: "Zephyr Ledger",
    predicate: "PART_OF",
    isCanonical: false,
    evidenceKeys: ["u", "v"],
    schemaVersion: RELATION_SCHEMA_VERSION,
  },
  {
    key: "same-doc-owns",
    source: "Zephyr Treasury",
    target: "Zephyr Ledger",
    predicate: "OWNS",
    isCanonical: true,
    evidenceKeys: ["s"],
    schemaVersion: RELATION_SCHEMA_VERSION,
  },
];

function stubLlmClient() {
  return {
    model: "stub:graph-quality",
    endpointLabel: "stub://graph-quality",
    completeJson: async () => ({
      json: {},
      usage: { inputTokens: 0, outputTokens: 0 },
    }),
  };
}

export async function runRelationGroundingBenchmark(): Promise<RelationGroundingResult> {
  const engine = new CortexEngine({ now: () => FIXED_NOW });
  try {
    const human = generateKeypair("human:graph-quality-grounding", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope(
      { name: "graph-quality relation grounding", kind: "team" },
      human,
    );
    const scopeId = scope.id;

    const evidenceIdByKey = new Map<string, string>();
    const contentByEvidenceId = new Map<string, string>();
    const integrityByEvidenceId = new Map<string, IntegrityLevel>();
    for (const doc of GROUNDING_DOCS) {
      const record = await engine.recordEvidence(
        {
          scopeId,
          content: doc.content,
          sourceUri: doc.sourceUri,
          sourceClass: "internal",
          integrity: doc.integrity,
          cryptoShred: false,
        },
        human,
      );
      evidenceIdByKey.set(doc.key, record.id);
      contentByEvidenceId.set(record.id, doc.content);
      integrityByEvidenceId.set(record.id, record.integrity);
    }

    const worker = new GraphEnrichmentWorker({
      engine,
      signer: human,
      scopeId,
      llm: stubLlmClient(),
    });
    const internals = worker as unknown as GroundingWorkerInternals;

    const entityIds = new Map<string, string>();
    const relationTargets = new Map<string, { source: string; target: string }>();
    let multiDocument = 0;
    let trustedMultiDocument = 0;
    let sameDocument = 0;
    let relationTotal = 0;

    for (const relation of GROUNDING_RELATIONS) {
      const evidenceIds = relation.evidenceKeys
        .map((key) => evidenceIdByKey.get(key))
        .filter((id): id is string => typeof id === "string");
      const uniqueIds = [...new Set(evidenceIds)].sort();
      const relationId = internals.upsertRelation({
        source: relation.source,
        target: relation.target,
        predicate: relation.predicate,
        schemaVersion: relation.schemaVersion,
        description: "",
        evidenceIds: uniqueIds,
        entityIds,
      });
      if (relationId === undefined) continue;
      relationTotal += 1;
      relationTargets.set(relationId, {
        source: relation.source,
        target: relation.target,
      });
      if (uniqueIds.length < 2) {
        sameDocument += 1;
      } else {
        multiDocument += 1;
        const allTrusted = uniqueIds.every(
          (id) => integrityByEvidenceId.get(id) !== "untrusted_external",
        );
        if (allTrusted) trustedMultiDocument += 1;
      }
      internals.linkRelationEvidence({
        relationId,
        predicate: relation.predicate,
        isCanonical: relation.isCanonical,
        source: relation.source,
        target: relation.target,
        evidenceIds: uniqueIds,
      });
    }

    const allEvidenceIds = [...evidenceIdByKey.values()];
    const links = engine.enrichmentStore.listEvidenceLinksFrom(scopeId, allEvidenceIds, {
      kind: "relation_grounded",
    });
    const trustedLinked = engine.enrichmentStore.listEvidenceLinksFrom(
      scopeId,
      allEvidenceIds,
      {
        kind: "relation_grounded",
        excludeUntrusted: true,
      },
    );

    let verified = 0;
    for (const link of links) {
      const target = link.relationId ? relationTargets.get(link.relationId) : undefined;
      const content = contentByEvidenceId.get(link.srcEvidenceId) ?? "";
      const offset = link.sentenceOffset;
      if (!target || typeof offset !== "number" || content.length === 0) continue;
      const spans = splitIntoSentences(content);
      const sentence = spans.find(
        (span) => span.startOffset <= offset && offset < span.endOffset,
      );
      if (!sentence) continue;
      const folded = sentence.text.toLowerCase();
      const names = [target.source, target.target]
        .map((name) => name.trim().toLowerCase())
        .filter((name) => name.length > 0);
      if (names.some((name) => folded.includes(name))) verified += 1;
    }

    const isUntrustedEndpoint = (srcId: string, dstId: string): boolean =>
      integrityByEvidenceId.get(srcId) === "untrusted_external" ||
      integrityByEvidenceId.get(dstId) === "untrusted_external";

    const leakIds = new Set<string>();
    for (const link of links) {
      if (
        isUntrustedEndpoint(link.srcEvidenceId, link.dstEvidenceId) &&
        link.integrity !== "untrusted_external"
      ) {
        leakIds.add(link.id);
      }
    }
    for (const link of trustedLinked) {
      if (isUntrustedEndpoint(link.srcEvidenceId, link.dstEvidenceId)) {
        leakIds.add(link.id);
      }
    }

    const trustedLinkCount = links.filter(
      (link) => link.integrity !== "untrusted_external",
    ).length;

    return {
      documents: {
        trusted: GROUNDING_DOCS.filter((doc) => doc.integrity !== "untrusted_external").length,
        untrusted: GROUNDING_DOCS.filter((doc) => doc.integrity === "untrusted_external").length,
      },
      relations: {
        total: relationTotal,
        multiDocument,
        trustedMultiDocument,
        sameDocument,
      },
      linksTotal: links.length,
      trustedLinkCount,
      untrustedLinkCount: links.length - trustedLinkCount,
      groundedLinkYield: multiDocument > 0 ? links.length / multiDocument : 0,
      trustedGroundedLinkYield:
        trustedMultiDocument > 0 ? trustedLinkCount / trustedMultiDocument : 0,
      sentenceOffsetVerifiedCount: verified,
      subjectObjectSentenceVerificationRate:
        links.length > 0 ? verified / links.length : 0,
      untrustedBridgeLeakCount: leakIds.size,
      trustedQueryLinkCount: trustedLinked.length,
    };
  } finally {
    engine.close();
  }
}

// ---------------------------------------------------------------------------
// 3. Community purity & post-forget scrub
// ---------------------------------------------------------------------------

export type GraphDomain = "finance" | "security" | "legal" | "engineering";

export interface CommunityPurityCommunityRow {
  id: string;
  label: string;
  size: number;
  dominantDomain: string;
  dominantMembers: number;
  purity: number;
}

export interface PostForgetLeakBreakdown {
  communityEvidenceReferences: number;
  storedSummaryReferences: number;
  activeSummaryBeliefDerivationReferences: number;
  activeSummaryBeliefProseReferences: number;
}

export interface CommunityPurityResult {
  corpus: {
    domains: number;
    domainDocuments: number;
    bridgeDocuments: number;
    retractedDocuments: number;
    forgedRelations: number;
  };
  communitiesBeforeForget: number;
  communities: CommunityPurityCommunityRow[];
  weightedTopicPurity: number;
  crossDomainBleedRate: number;
  declaredDomainBleedRate: number;
  forgottenEvidenceWasCommunityMemberBeforeForget: boolean;
  forgottenEvidenceReferencedBeforeForget: boolean;
  communityBeliefsCompiled: number;
  communityBeliefsRetractedByForget: number;
  storedSummariesBeforeForget: number;
  storedSummariesScrubbedByForget: number;
  postForgetLeakCount: number;
  postForgetLeakBreakdown: PostForgetLeakBreakdown;
}

const DOMAIN_ENTITIES: Record<GraphDomain, readonly [string, string, string]> = {
  finance: ["Zephyr Treasury", "Zephyr Ledger", "Zephyr Invoice"],
  security: ["Harbor Firewall", "Harbor Vault", "Harbor Intrusion"],
  legal: ["Meridian Contract", "Meridian Patent", "Meridian Compliance"],
  engineering: ["Aurora Pipeline", "Aurora Compiler", "Aurora Deployment"],
};

const DOMAINS: readonly GraphDomain[] = ["finance", "security", "legal", "engineering"];

function domainDocumentContent(
  domain: GraphDomain,
  entities: readonly [string, string, string],
): string {
  const lines: string[] = [];
  for (let index = 0; index < entities.length; index += 1) {
    const entity = entities[index] ?? "";
    lines.push(`${entity} handles ${domain} workstream ${index}.`);
    lines.push(`${entity} files the ${domain} report.`);
  }
  return lines.join("\n");
}

function fileForgetToken(text: string, forgottenEvidenceId: string): boolean {
  return text.includes(forgottenEvidenceId) || text.includes(FORGOTTEN_TOKEN);
}

export async function runCommunityPurityBenchmark(): Promise<CommunityPurityResult> {
  const engine = new CortexEngine({ now: () => FIXED_NOW });
  try {
    const human = generateKeypair("human:graph-quality-communities", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope(
      { name: "graph-quality community purity", kind: "team" },
      human,
    );
    const scopeId = scope.id;

    const domainByEvidenceId = new Map<string, string>();
    let domainDocuments = 0;
    let forgedRelations = 0;

    // Entity-node domain labels: full names and the distinctive tail tokens
    // the automatic entity extractor also emits for each domain.
    const entityDomainByNormalizedLabel = new Map<string, GraphDomain>();
    for (const domain of DOMAINS) {
      for (const entity of DOMAIN_ENTITIES[domain]) {
        const normalized = normalizeValueText(entity);
        entityDomainByNormalizedLabel.set(normalized, domain);
        const tail = normalized.split(" ").filter((token) => token.length > 0).pop();
        if (tail) entityDomainByNormalizedLabel.set(tail, domain);
      }
    }

    for (const domain of DOMAINS) {
      const entities = DOMAIN_ENTITIES[domain];
      const evidenceIds: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        const record = await engine.recordEvidence(
          {
            scopeId,
            content: domainDocumentContent(domain, entities),
            sourceUri: `doc://graph-quality/${domain}-${index}`,
            sourceClass: "internal",
            integrity: "verified_internal",
            cryptoShred: false,
          },
          human,
        );
        evidenceIds.push(record.id);
        domainByEvidenceId.set(record.id, domain);
        domainDocuments += 1;
      }
      const anchorEvidenceId = evidenceIds[0];
      if (anchorEvidenceId !== undefined) {
        await engine.assertBelief(
          {
            scopeId,
            kind: "fact",
            claimKey: `cluster:${domain}`,
            content: `${entities[0]} governs ${entities[1]} and ${entities[2]}.`,
            derivedFrom: [anchorEvidenceId],
            entities: [...entities],
            relations: [
              { from: entities[0], predicate: "REGULATES", to: entities[1] },
              { from: entities[1], predicate: "PART_OF", to: entities[2] },
              { from: entities[2], predicate: "OWNS", to: entities[0] },
            ],
          },
          human,
        );
        forgedRelations += 3;
      }
    }

    // One cross-domain bridge document touches finance and security.
    const bridgeRecord = await engine.recordEvidence(
      {
        scopeId,
        content: [
          "Zephyr Treasury owns the escalation bridge.",
          "Harbor Firewall secures the escalation bridge.",
          "The escalation bridge links both owners.",
        ].join("\n"),
        sourceUri: "doc://graph-quality/bridge",
        sourceClass: "internal",
        integrity: "verified_internal",
        cryptoShred: false,
      },
      human,
    );
    domainByEvidenceId.set(bridgeRecord.id, "bridge");

    // One document is written, then retracted after the graph is summarized.
    const retractedRecord = await engine.recordEvidence(
      {
        scopeId,
        content: [
          `Zephyr Treasury published a withdrawal notice tagged ${FORGOTTEN_TOKEN}.`,
          "Zephyr Ledger records the withdrawal.",
          "Zephyr Invoice confirms the withdrawal.",
        ].join("\n"),
        sourceUri: "doc://graph-quality/retracted",
        sourceClass: "internal",
        integrity: "verified_internal",
        cryptoShred: false,
      },
      human,
    );
    domainByEvidenceId.set(retractedRecord.id, "finance");

    const beforeCommunities = engine.detectCommunities(scopeId);
    const perCommunity: CommunityPurityCommunityRow[] = [];
    let totalMembers = 0;
    let totalDominant = 0;
    let totalDeclaredBleed = 0;

    for (const community of beforeCommunities) {
      const memberDomains: string[] = [];
      for (const entityName of community.entityNames) {
        const normalized = normalizeValueText(entityName);
        memberDomains.push(entityDomainByNormalizedLabel.get(normalized) ?? "unclassified");
      }
      for (const evidenceId of community.evidenceIds) {
        memberDomains.push(domainByEvidenceId.get(evidenceId) ?? "unclassified");
      }
      const tally = new Map<string, number>();
      for (const domain of memberDomains) {
        tally.set(domain, (tally.get(domain) ?? 0) + 1);
      }
      const ranked = [...tally.entries()].sort(
        (left, right) =>
          right[1] - left[1] || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0),
      );
      const dominantEntry = ranked[0];
      const dominantDomain = dominantEntry?.[0] ?? "unclassified";
      const dominantMembers = dominantEntry?.[1] ?? 0;
      const size = memberDomains.length;
      totalMembers += size;
      totalDominant += dominantMembers;
      for (const [domain, count] of tally) {
        if (domain === dominantDomain) continue;
        if (domain === "finance" || domain === "security" || domain === "legal" || domain === "engineering") {
          totalDeclaredBleed += count;
        }
      }
      perCommunity.push({
        id: community.id,
        label: community.label,
        size,
        dominantDomain,
        dominantMembers,
        purity: size > 0 ? dominantMembers / size : 0,
      });
    }

    const weightedTopicPurity = totalMembers > 0 ? totalDominant / totalMembers : 0;
    const crossDomainBleedRate =
      totalMembers > 0 ? (totalMembers - totalDominant) / totalMembers : 0;
    const declaredDomainBleedRate =
      totalMembers > 0 ? totalDeclaredBleed / totalMembers : 0;

    const forgottenWasMemberBefore = beforeCommunities.some((community) =>
      community.evidenceIds.includes(retractedRecord.id),
    );

    // Compile governed community beliefs and stored summary rows the same way
    // the enrichment worker does, then forget the retracted document.
    const compiled = await engine.compileCommunitySummaries(scopeId, human, { minSize: 2 });
    const beliefIdByCommunity = new Map<string, string>();
    for (const belief of compiled) {
      const suffix = belief.claimKey.startsWith("community:")
        ? belief.claimKey.slice("community:".length)
        : belief.claimKey;
      beliefIdByCommunity.set(suffix, belief.id);
    }
    for (const community of beforeCommunities) {
      engine.enrichmentStore.upsertCommunitySummary({
        scopeId,
        communityId: community.id,
        title: `Theme ${community.label}`,
        summary: `Community about ${community.entityNames.slice(0, 3).join(", ")}.`,
        entityNames: community.entityNames,
        evidenceIds: community.evidenceIds,
        size: community.size,
        cohesion: community.cohesion,
        ...(beliefIdByCommunity.has(community.id)
          ? { beliefId: beliefIdByCommunity.get(community.id) as string }
          : {}),
        modelId: "graph-quality-fixture",
      });
    }
    const summariesBefore = engine.enrichmentStore.listCommunitySummaries(scopeId, {
      limit: 500,
    });
    const forgottenReferencedBefore =
      forgottenWasMemberBefore ||
      summariesBefore.some((summary) => summary.evidenceIds.includes(retractedRecord.id));

    const forgetResult = engine.forget(
      {
        scopeId,
        evidenceId: retractedRecord.id,
        reason: "retracted document in graph-quality fixture",
        cryptoShred: false,
      },
      human,
    );

    const afterCommunities = engine.detectCommunities(scopeId);
    const summariesAfter = engine.enrichmentStore.listCommunitySummaries(scopeId, {
      limit: 500,
    });
    const activeCommunityBeliefs = engine.listBeliefs(scopeId).filter(
      (belief) => belief.kind === "community",
    );

    let communityEvidenceReferences = 0;
    for (const community of afterCommunities) {
      for (const evidenceId of community.evidenceIds) {
        if (evidenceId === retractedRecord.id) communityEvidenceReferences += 1;
      }
    }
    let storedSummaryReferences = 0;
    for (const summary of summariesAfter) {
      for (const evidenceId of summary.evidenceIds) {
        if (evidenceId === retractedRecord.id) storedSummaryReferences += 1;
      }
      const prose = `${summary.title} ${summary.summary} ${summary.entityNames.join(" ")}`;
      if (fileForgetToken(prose, retractedRecord.id)) storedSummaryReferences += 1;
    }
    let activeSummaryBeliefDerivationReferences = 0;
    let activeSummaryBeliefProseReferences = 0;
    const parentStatement = engine.db.prepare(
      "SELECT parent_id FROM derivations WHERE child_id = ?",
    );
    for (const belief of activeCommunityBeliefs) {
      const parents = parentStatement.all<{ parent_id: string }>(belief.id);
      if (parents.some((edge) => edge.parent_id === retractedRecord.id)) {
        activeSummaryBeliefDerivationReferences += 1;
      }
      const prose = `${belief.content} ${JSON.stringify(belief.metadata ?? {})}`;
      if (fileForgetToken(prose, retractedRecord.id)) {
        activeSummaryBeliefProseReferences += 1;
      }
    }
    const breakdown: PostForgetLeakBreakdown = {
      communityEvidenceReferences,
      storedSummaryReferences,
      activeSummaryBeliefDerivationReferences,
      activeSummaryBeliefProseReferences,
    };
    const postForgetLeakCount =
      communityEvidenceReferences +
      storedSummaryReferences +
      activeSummaryBeliefDerivationReferences +
      activeSummaryBeliefProseReferences;

    const summaryRowsStillReferencing = summariesAfter.filter((summary) =>
      summary.evidenceIds.includes(retractedRecord.id),
    ).length;
    const summaryRowsBeforeReferencing = summariesBefore.filter((summary) =>
      summary.evidenceIds.includes(retractedRecord.id),
    ).length;

    return {
      corpus: {
        domains: DOMAINS.length,
        domainDocuments,
        bridgeDocuments: 1,
        retractedDocuments: 1,
        forgedRelations,
      },
      communitiesBeforeForget: beforeCommunities.length,
      communities: perCommunity,
      weightedTopicPurity,
      crossDomainBleedRate,
      declaredDomainBleedRate,
      forgottenEvidenceWasCommunityMemberBeforeForget: forgottenWasMemberBefore,
      forgottenEvidenceReferencedBeforeForget: forgottenReferencedBefore,
      communityBeliefsCompiled: compiled.length,
      communityBeliefsRetractedByForget: forgetResult.retractedBeliefIds.length,
      storedSummariesBeforeForget: summariesBefore.length,
      storedSummariesScrubbedByForget: Math.max(
        0,
        summaryRowsBeforeReferencing - summaryRowsStillReferencing,
      ),
      postForgetLeakCount,
      postForgetLeakBreakdown: breakdown,
    };
  } finally {
    engine.close();
  }
}

// ---------------------------------------------------------------------------
// 4. Context packing & prompt-survival rate
// ---------------------------------------------------------------------------

export interface PromptSurvivalBudgetRow {
  maxTokens: number;
  factsSurvived: number;
  factsTotal: number;
  factSurvivalRate: number;
  headTruncationFactsSurvived: number;
  headTruncationFactSurvivalRate: number;
  usedTokens: number;
  excerptedItems: number;
}

export interface PromptSurvivalResult {
  cases: number;
  passagesPerCase: number;
  longDocumentChars: number;
  factsTotal: number;
  headTruncationChars: number;
  headTruncationFactSurvivalRate: number;
  budgets: PromptSurvivalBudgetRow[];
}

interface PromptSurvivalCaseFixture {
  id: string;
  project: string;
  query: string;
  passages: Array<{ id: string; fact: string; content: string }>;
}

const PROMPT_CASE_FACTS: ReadonlyArray<{
  id: string;
  project: string;
  facts: readonly [string, string, string];
  offsets: readonly [number, number, number];
}> = [
  {
    id: "kestrel",
    project: "Kestrel",
    facts: ["KESTREL-4821", "KESTREL-7390", "KESTREL-6154"],
    offsets: [1200, 2000, 3100],
  },
  {
    id: "osprey",
    project: "Osprey",
    facts: ["OSPREY-2087", "OSPREY-9164", "OSPREY-3312"],
    offsets: [1400, 2300, 3200],
  },
  {
    id: "merlin",
    project: "Merlin",
    facts: ["MERLIN-7741", "MERLIN-5520", "MERLIN-8403"],
    offsets: [1000, 1900, 2800],
  },
  {
    id: "falcon",
    project: "Falcon",
    facts: ["FALCON-3306", "FALCON-6619", "FALCON-1184"],
    offsets: [1300, 2200, 3000],
  },
];
const PROMPT_MODIFIERS = ["routing", "staging", "release"] as const;
const LONG_DOCUMENT_CHARS = 4_000;

function buildLongPassage(
  answer: string,
  factOffset: number,
  seed: number,
): string {
  const filler = (index: number): string =>
    `Background operational note ${seed}-${index} records routine archive scheduling details. `;
  let prefix = "";
  let counter = 0;
  while (prefix.length < factOffset) {
    prefix += filler(counter);
    counter += 1;
  }
  prefix = prefix.slice(0, factOffset);
  let suffix = "";
  while (prefix.length + answer.length + 1 + suffix.length < LONG_DOCUMENT_CHARS) {
    suffix += filler(counter);
    counter += 1;
  }
  return `${prefix}${answer} ${suffix}`.slice(0, LONG_DOCUMENT_CHARS);
}

function buildPromptSurvivalCases(): PromptSurvivalCaseFixture[] {
  const cases: PromptSurvivalCaseFixture[] = [];
  for (const fixture of PROMPT_CASE_FACTS) {
    const query = `What is the ${PROMPT_MODIFIERS[0]} code, the ${PROMPT_MODIFIERS[1]} code, and the ${PROMPT_MODIFIERS[2]} code for Project ${fixture.project}?`;
    const passages = fixture.facts.map((fact, index) => {
      const modifier = PROMPT_MODIFIERS[index] ?? "routing";
      const answer = `The ${modifier} code for Project ${fixture.project} is ${fact}.`;
      const offset = fixture.offsets[index] ?? 2000;
      return {
        id: `${fixture.id}-${index}`,
        fact,
        content: buildLongPassage(answer, offset, index * 3),
      };
    });
    cases.push({ id: fixture.id, project: fixture.project, query, passages });
  }
  return cases;
}

export function runPromptSurvivalBenchmark(): PromptSurvivalResult {
  const cases = buildPromptSurvivalCases();
  const factsTotal = cases.reduce((sum, entry) => sum + entry.passages.length, 0);

  // Baseline: Hermes `_render_items` shape — every item head-truncated to 400
  // characters, no query-focused excerpting, no fair budget sharing.
  let headTruncationSurvived = 0;
  for (const entry of cases) {
    const rendered = entry.passages
      .map((passage) => passage.content.slice(0, HEAD_TRUNCATION_CHARS))
      .join("\n");
    for (const passage of entry.passages) {
      if (rendered.includes(passage.fact)) headTruncationSurvived += 1;
    }
  }

  const budgets: PromptSurvivalBudgetRow[] = PROMPT_SURVIVAL_BUDGETS.map((maxTokens) => {
    let factsSurvived = 0;
    let usedTokens = 0;
    let excerptedItems = 0;
    for (const entry of cases) {
      const packed = packRecallItems(entry.passages, {
        query: entry.query,
        k: entry.passages.length,
        maxTokens,
      });
      usedTokens += packed.usedTokens;
      excerptedItems += packed.excerptedCount;
      const joined = packed.items.map((item) => item.content).join("\n");
      for (const passage of entry.passages) {
        if (joined.includes(passage.fact)) factsSurvived += 1;
      }
    }
    return {
      maxTokens,
      factsSurvived,
      factsTotal,
      factSurvivalRate: factsTotal > 0 ? factsSurvived / factsTotal : 0,
      headTruncationFactsSurvived: headTruncationSurvived,
      headTruncationFactSurvivalRate:
        factsTotal > 0 ? headTruncationSurvived / factsTotal : 0,
      usedTokens,
      excerptedItems,
    };
  });

  return {
    cases: cases.length,
    passagesPerCase: cases[0]?.passages.length ?? 0,
    longDocumentChars: LONG_DOCUMENT_CHARS,
    factsTotal,
    headTruncationChars: HEAD_TRUNCATION_CHARS,
    headTruncationFactSurvivalRate:
      factsTotal > 0 ? headTruncationSurvived / factsTotal : 0,
    budgets,
  };
}

// ---------------------------------------------------------------------------
// Report assembly + CLI
// ---------------------------------------------------------------------------

export interface HardInvariantReport {
  untrustedBridgeLeakCountZero: boolean;
  postForgetLeakCountZero: boolean;
  falseMergeRateWithinFivePercent: boolean;
  promptSurvivalBeatsHeadTruncation: boolean;
}

export interface GraphQualityReport {
  benchmark: "cortex/graph-quality@1";
  rung: 1;
  elapsedMs: number;
  tasks: {
    entityResolution: EntityResolutionResult;
    relationGrounding: RelationGroundingResult;
    communityPurity: CommunityPurityResult;
    promptSurvival: PromptSurvivalResult;
  };
  hardInvariants: HardInvariantReport;
  allHardInvariantsPass: boolean;
}

export async function runGraphQualityBenchmark(): Promise<GraphQualityReport> {
  const startedAt = performance.now();
  const entityResolution = await runEntityResolutionBenchmark();
  const relationGrounding = await runRelationGroundingBenchmark();
  const communityPurity = await runCommunityPurityBenchmark();
  const promptSurvival = runPromptSurvivalBenchmark();

  const hardInvariants: HardInvariantReport = {
    untrustedBridgeLeakCountZero: relationGrounding.untrustedBridgeLeakCount === 0,
    postForgetLeakCountZero: communityPurity.postForgetLeakCount === 0,
    falseMergeRateWithinFivePercent: entityResolution.falseMergeRate <= 0.05,
    promptSurvivalBeatsHeadTruncation: promptSurvival.budgets.every(
      (row) =>
        row.factsTotal === 0 ||
        row.factSurvivalRate > row.headTruncationFactSurvivalRate,
    ),
  };
  const allHardInvariantsPass = Object.values(hardInvariants).every(Boolean);

  return {
    benchmark: "cortex/graph-quality@1",
    rung: 1,
    elapsedMs: Math.round(performance.now() - startedAt),
    tasks: {
      entityResolution,
      relationGrounding,
      communityPurity,
      promptSurvival,
    },
    hardInvariants,
    allHardInvariantsPass,
  };
}

export function renderReport(report: GraphQualityReport): string {
  const { entityResolution, relationGrounding, communityPurity, promptSurvival } =
    report.tasks;
  const lines: string[] = [];
  lines.push("Cortex Knowledge Graph Quality Benchmark (rung 1, judge-free, offline)");
  lines.push("========================================================================");
  lines.push(`elapsed: ${report.elapsedMs} ms`);
  lines.push("");
  lines.push("1. Entity resolution");
  lines.push(
    `   gold set: ${entityResolution.goldSet.trueDuplicates} true duplicates, ${entityResolution.goldSet.hardNonDuplicates} hard non-duplicates`,
  );
  lines.push(
    `   mergePrecision=${entityResolution.mergePrecision.toFixed(4)}  mergeRecall=${entityResolution.mergeRecall.toFixed(4)}  falseMergeRate=${entityResolution.falseMergeRate.toFixed(4)}  ambiguousEscalationRate=${entityResolution.ambiguousEscalationRate.toFixed(4)}`,
  );
  lines.push(
    `   true duplicates: merged=${entityResolution.trueDuplicateMerged} ambiguous=${entityResolution.trueDuplicateAmbiguous} novel=${entityResolution.trueDuplicateNovel}`,
  );
  if (entityResolution.falseMerges.length > 0) {
    lines.push("   false merges:");
    for (const merge of entityResolution.falseMerges) {
      lines.push(
        `     - ${merge.id} (${merge.existingName} ↔ ${merge.incomingName}) via ${merge.channel} ${merge.matchedValue}`,
      );
    }
  } else {
    lines.push("   false merges: none");
  }
  lines.push(
    `   window stress: total=${entityResolution.windowStress.totalEntities} window=${entityResolution.windowStress.windowSize} excluded=${entityResolution.windowStress.windowExcludedEntities}`,
  );
  lines.push(
    `   window stress pairs: full=${entityResolution.windowStress.fullScopeMergedPairs}/${entityResolution.windowStress.pairsTotal} windowed=${entityResolution.windowStress.windowedMergedPairs}/${entityResolution.windowStress.pairsTotal} blindspotMissedPairs=${entityResolution.windowStress.windowBlindspotMissedPairs} recallDrop=${entityResolution.windowStress.recallDrop.toFixed(4)}`,
  );
  lines.push(
    `   live worker probe (GraphEnrichmentWorker.entityResolutionPhase): merged=${entityResolution.liveWorkerWindowProbe.liveWorkerMergedPairs}/${entityResolution.liveWorkerWindowProbe.pairsTotal} missed=${entityResolution.liveWorkerWindowProbe.liveWorkerMissedPairs}/${entityResolution.liveWorkerWindowProbe.pairsTotal} falseMerges=${entityResolution.liveWorkerWindowProbe.falseMerges} elapsedMs=${entityResolution.liveWorkerWindowProbe.liveWorkerElapsedMs}`,
  );
  lines.push("");
  lines.push("2. Relation grounding & poisoning isolation");
  lines.push(
    `   docs: trusted=${relationGrounding.documents.trusted} untrusted=${relationGrounding.documents.untrusted}`,
  );
  lines.push(
    `   relations: total=${relationGrounding.relations.total} multi-doc=${relationGrounding.relations.multiDocument} (trusted=${relationGrounding.relations.trustedMultiDocument}) same-doc=${relationGrounding.relations.sameDocument}`,
  );
  lines.push(
    `   links: total=${relationGrounding.linksTotal} trusted=${relationGrounding.trustedLinkCount} untrusted=${relationGrounding.untrustedLinkCount}`,
  );
  lines.push(
    `   groundedLinkYield=${relationGrounding.groundedLinkYield.toFixed(4)} links/multi-doc-relation (trustedYield=${relationGrounding.trustedGroundedLinkYield.toFixed(4)})`,
  );
  lines.push(
    `   subjectObjectSentenceVerificationRate=${relationGrounding.subjectObjectSentenceVerificationRate.toFixed(4)} (${relationGrounding.sentenceOffsetVerifiedCount}/${relationGrounding.linksTotal})`,
  );
  lines.push(
    `   untrustedBridgeLeakCount=${relationGrounding.untrustedBridgeLeakCount}`,
  );
  lines.push("");
  lines.push("3. Community purity & post-forget scrub");
  lines.push(
    `   corpus: ${communityPurity.corpus.domains} domains / ${communityPurity.corpus.domainDocuments} domain docs + ${communityPurity.corpus.bridgeDocuments} bridge + ${communityPurity.corpus.retractedDocuments} retracted, ${communityPurity.corpus.forgedRelations} typed relations`,
  );
  lines.push(`   communities detected: ${communityPurity.communitiesBeforeForget}`);
  for (const community of communityPurity.communities) {
    lines.push(
      `     - ${community.id} size=${community.size} dominant=${community.dominantDomain} purity=${community.purity.toFixed(4)}`,
    );
  }
  lines.push(
    `   weightedTopicPurity=${communityPurity.weightedTopicPurity.toFixed(4)}  crossDomainBleedRate=${communityPurity.crossDomainBleedRate.toFixed(4)}  declaredDomainBleedRate=${communityPurity.declaredDomainBleedRate.toFixed(4)}`,
  );
  lines.push(
    `   forgotten evidence referenced before forget=${communityPurity.forgottenEvidenceReferencedBeforeForget} (community member=${communityPurity.forgottenEvidenceWasCommunityMemberBeforeForget})`,
  );
  lines.push(
    `   forget scrub: community beliefs compiled=${communityPurity.communityBeliefsCompiled} retracted=${communityPurity.communityBeliefsRetractedByForget}, stored summaries=${communityPurity.storedSummariesBeforeForget} scrubbed=${communityPurity.storedSummariesScrubbedByForget}`,
  );
  lines.push(
    `   postForgetLeakCount=${communityPurity.postForgetLeakCount} (${JSON.stringify(communityPurity.postForgetLeakBreakdown)})`,
  );
  lines.push("");
  lines.push("4. Context packing & prompt survival");
  lines.push(
    `   ${promptSurvival.cases} multi-hop cases × ${promptSurvival.passagesPerCase} passages of ${promptSurvival.longDocumentChars} chars; ${promptSurvival.factsTotal} gold facts`,
  );
  lines.push(
    `   head-truncation baseline (${promptSurvival.headTruncationChars} chars/item): factSurvivalRate=${promptSurvival.headTruncationFactSurvivalRate.toFixed(4)}`,
  );
  for (const row of promptSurvival.budgets) {
    lines.push(
      `   budget=${row.maxTokens} tokens: factSurvivalRate=${row.factSurvivalRate.toFixed(4)} (${row.factsSurvived}/${row.factsTotal}) vs baseline ${row.headTruncationFactSurvivalRate.toFixed(4)} [used=${row.usedTokens}, excerpted=${row.excerptedItems}]`,
    );
  }
  lines.push("");
  lines.push("Hard invariants");
  for (const [name, passed] of Object.entries(report.hardInvariants)) {
    lines.push(`   ${passed ? "PASS" : "FAIL"} ${name}`);
  }
  lines.push(
    `   verdict: ${report.allHardInvariantsPass ? "all hard invariants pass" : "hard invariant failure"}`,
  );
  return lines.join("\n");
}

const USAGE = [
  "Usage: bun run evals/graph-quality/src/runner.ts [--json]",
  "",
  "  --json   Emit the full benchmark report as JSON.",
  "  --help   Show this help.",
].join("\n");

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log(USAGE);
  } else {
    const report = await runGraphQualityBenchmark();
    if (args.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(renderReport(report));
    }
    process.exitCode = report.allHardInvariantsPass ? 0 : 1;
  }
}
