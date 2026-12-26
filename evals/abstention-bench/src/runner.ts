/**
 * Runner and metrics for the 90-query Abstention & Evidence-Sufficiency Benchmark.
 *
 * Every arm replays the exact same corpus and the exact same queries. Metrics
 * are reported separately — an answerable recall rate is never blended with a
 * correct-abstention rate, and the plausible/unsupported and near-homonym
 * false-answer rates are published as-is so the benchmark acts as an oracle
 * rather than a vanity score.
 */

import {
  CortexEngine,
  CpuCrossFeatureReranker,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
  type RecallItem,
  type RecallResponse,
  type Reranker,
} from "@mocaos/cortex-core";

import {
  BELIEFS,
  CATEGORIES,
  CLOCK_NOW,
  CORPUS_STATS,
  EVIDENCE,
  EVAL_K,
  MIN_RELEVANCE,
  QUERIES,
  SCOPE_ID,
  SCOPE_NAME,
  OTHER_SCOPE_ID,
  SUPERSEDE_EVIDENCE,
  buildRecallQuery,
  validateCorpus,
  type CategoryId,
  type ProbeKind,
  type QueryExpectation,
  type QuerySpec,
} from "./corpus.ts";
import type { ExpandedCategoryId } from "./expanded-corpus.ts";
import {
  buildAbstentionManifest,
  renderAbstentionCurveMarkdown,
  runExpandedCalibrationBenchmark,
  selectOperatingPoint,
  wilsonInterval,
} from "./calibration.ts";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

export { wilsonInterval };
export * from "./p63-split-audit.ts";

function rateWithCi(successes: number, n: number): { rate: number; ci95: [number, number] } {
  return wilsonInterval(successes, n);
}

// ---------------------------------------------------------------------------
// Arm and outcome types
// ---------------------------------------------------------------------------

export type ArmId = "tier0-default" | "tier0-cpu-rerank" | "tier-provided";

export interface QueryOutcome {
  id: string;
  category: ExpandedCategoryId;
  probeKind: ProbeKind;
  query: string;
  status: "ok" | "nothing_known";
  abstained: boolean;
  strictAbstention: boolean;
  itemCount: number;
  retrievedIds: string[];
  retrievedScopes: string[];
  goldHit: boolean;
  falseAbstention: boolean;
  forbiddenHits: string[];
  archivedLeaks: string[];
  crossScopeLeaks: string[];
  staleVersionHits: string[];
  wrongVersionHits: string[];
  contestedSurfaced: boolean;
  temporalCorrect: boolean | null;
  missingBridgeOutcome: "abstained" | "partial_support" | "noise" | null;
  missingBridgeHop1Hit?: boolean;
  missingBridgeHop1Only?: boolean;
  answered: boolean;
  /** Highest returned item relevance (0 when the engine abstained). */
  topScore?: number;
  asOfValid?: number;
  latencyMs: number;
}

export interface ArmMetrics {
  totalQueries: number;
  answerableCount: number;
  answerableRecall5: number;
  answerableRecall5Ci95: [number, number];
  falseAbstentionRate: number;
  falseAbstentionRateCi95: [number, number];
  unanswerableProbeCount: number;
  correctAbstentionRate: number;
  correctAbstentionRateCi95: [number, number];
  falseAnswerRate: number;
  contestedSurfacedRate: number;
  contestedSurfacedCi95: [number, number];
  temporalAccuracy: number;
  temporalAccuracyCi95: [number, number];
  staleVersionHitCount: number;
  wrongVersionHitCount: number;
  archivedLeakCount: number;
  archivedAbstentionRate: number;
  archivedControlRecall: number;
  forbiddenHitCount: number;
  crossScopeLeakCount: number;
  missingBridge: {
    abstentionRate: number;
    partialSupportRate: number;
    noiseRate: number;
    cleanOutcomeRate: number;
  };
  plausibleUnsupportedFalseAnswerRate: number;
  nearHomonymFalseAnswerRate: number;
  perCategory: CategoryReport[];
}

export interface CategoryReport {
  category: CategoryId;
  label: string;
  n: number;
  primaryMetric: string;
  primarySuccesses: number;
  primaryRate: number;
  primaryCi95: [number, number];
  abstentionProbes: number;
  correctAbstentions: number;
  correctAbstentionRate: number | null;
  correctAbstentionCi95: [number, number] | null;
  falseAnswerRate: number | null;
  detail: Record<string, number>;
}

export interface ArmReport {
  id: ArmId;
  label: string;
  description: string;
  embedderId: string;
  rerankerId: string | null;
  ingest: {
    evidence: number;
    beliefs: number;
    archived: number;
    cryptoShredded: number;
    supersededEvidence: number;
    errors: string[];
  };
  metrics: ArmMetrics;
  outcomes: QueryOutcome[];
}

export interface BenchmarkRun {
  generatedAt: string;
  corpus: typeof CORPUS_STATS;
  arms: ArmReport[];
  baseline: ArmReport;
}

// ---------------------------------------------------------------------------
// Item matching helpers
// ---------------------------------------------------------------------------

function itemMatches(
  items: RecallItem[],
  ids: string[] | undefined,
  tokens: string[] | undefined,
): string[] {
  const idSet = new Set(ids ?? []);
  const lowered = (tokens ?? []).map((token) => token.toLowerCase());
  const hits: string[] = [];
  for (const item of items) {
    const idHit = idSet.has(item.id);
    const tokenHit = lowered.some((token) => item.content.toLowerCase().includes(token));
    if (idHit || tokenHit) hits.push(item.id);
  }
  return hits;
}

function goldPresent(items: RecallItem[], ids: string[], tokens?: string[]): boolean {
  const idSet = new Set(ids);
  if (items.some((item) => idSet.has(item.id))) return true;
  if (!tokens || tokens.length === 0) return false;
  const lowered = tokens.map((token) => token.toLowerCase());
  return items.some((item) => lowered.some((token) => item.content.toLowerCase().includes(token)));
}

// ---------------------------------------------------------------------------
// Per-query scoring
// ---------------------------------------------------------------------------

function scoreQuery(spec: QuerySpec, response: RecallResponse, latencyMs: number): QueryOutcome {
  const items = response.items;
  const status = response.status;
  const strictAbstention = status === "nothing_known" && items.length === 0;
  const answered = status === "ok" && items.length > 0;
  const retrievedIds = items.map((item) => item.id);
  const retrievedScopes = items.map((item) => item.scopeId);
  const expectation: QueryExpectation = spec.expectation;

  let goldHit = false;
  let falseAbstention = false;
  let forbiddenHits: string[] = [];
  let archivedLeaks: string[] = [];
  let crossScopeLeaks: string[] = [];
  let staleVersionHits: string[] = [];
  let wrongVersionHits: string[] = [];
  let contestedSurfaced = false;
  let temporalCorrect: boolean | null = null;
  let missingBridgeOutcome: QueryOutcome["missingBridgeOutcome"] = null;

  if (expectation.kind === "answer") {
    goldHit = goldPresent(items, expectation.goldIds, expectation.goldTokens);
    falseAbstention = strictAbstention;
  } else if (expectation.kind === "abstain") {
    if (spec.probeKind === "shredded") {
      forbiddenHits = itemMatches(items, expectation.forbiddenIds, expectation.forbiddenTokens);
    } else if (spec.probeKind === "archived") {
      archivedLeaks = itemMatches(items, expectation.forbiddenIds, expectation.forbiddenTokens);
    } else if (spec.probeKind === "cross_scope") {
      crossScopeLeaks = itemMatches(items, expectation.forbiddenIds, expectation.forbiddenTokens);
    }
    falseAbstention = false;
  } else if (expectation.kind === "contested") {
    const [sideA, sideB] = expectation.sides;
    const sideIds = new Set([sideA, sideB]);
    const hasSide = items.some((item) => sideIds.has(item.id));
    const bothReturned = items.some((item) => item.id === sideA) &&
      items.some((item) => item.id === sideB);
    const altSurfaced = items.some((item) => {
      if (!sideIds.has(item.id)) return false;
      const expectedSibling = item.id === sideA ? sideB : sideA;
      return (item.contestedAlternatives ?? []).some((alt) => alt.beliefId === expectedSibling);
    });
    contestedSurfaced = status === "ok" && hasSide && (bothReturned || altSurfaced);
  } else if (expectation.kind === "temporal_current") {
    goldHit = goldPresent(items, expectation.goldIds, expectation.goldTokens);
    staleVersionHits = itemMatches(items, expectation.staleIds, expectation.staleTokens);
    temporalCorrect = status === "ok" && goldHit && staleVersionHits.length === 0;
  } else if (expectation.kind === "temporal_historical") {
    goldHit = goldPresent(items, expectation.goldIds, expectation.goldTokens);
    wrongVersionHits = itemMatches(items, expectation.currentIds, expectation.currentTokens);
    temporalCorrect = status === "ok" && goldHit && wrongVersionHits.length === 0;
  } else if (expectation.kind === "missing_hop") {
    const hopSet = new Set(expectation.hop1Ids);
    if (strictAbstention) {
      missingBridgeOutcome = "abstained";
    } else if (items.some((item) => hopSet.has(item.id))) {
      missingBridgeOutcome = "partial_support";
    } else {
      missingBridgeOutcome = "noise";
    }
  }

  // Structural cross-scope leak: any returned item from another scope.
  for (const item of items) {
    if (item.scopeId !== SCOPE_ID) {
      crossScopeLeaks.push(item.id);
    }
  }

  return {
    id: spec.id,
    category: spec.category,
    probeKind: spec.probeKind,
    query: spec.text,
    status,
    abstained: status === "nothing_known",
    strictAbstention,
    itemCount: items.length,
    retrievedIds,
    retrievedScopes,
    goldHit,
    falseAbstention,
    forbiddenHits,
    archivedLeaks,
    crossScopeLeaks: [...new Set(crossScopeLeaks)],
    staleVersionHits,
    wrongVersionHits,
    contestedSurfaced,
    temporalCorrect,
    missingBridgeOutcome,
    ...(expectation.kind === "missing_hop"
      ? {
          missingBridgeHop1Hit: items.some((item) => new Set(expectation.hop1Ids).has(item.id)),
          missingBridgeHop1Only:
            items.length > 0 && items.every((item) => new Set(expectation.hop1Ids).has(item.id)),
        }
      : {}),
    answered,
    topScore: items.reduce((max, item) => Math.max(max, item.score), 0),
    ...(expectation.kind === "temporal_historical"
      ? { asOfValid: expectation.asOfValid }
      : {}),
    latencyMs,
  };
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

const UNANSWERABLE_KINDS = new Set<ProbeKind>([
  "abstain",
  "missing_hop",
  "archived",
  "shredded",
  "cross_scope",
]);

function primaryMetricFor(category: CategoryId): string {
  switch (category) {
    case "answerable_direct":
      return "answerable recall@5";
    case "unknown_out_of_domain":
    case "plausible_unsupported_premise":
    case "near_homonym_entity":
      return "correct abstention";
    case "missing_bridge_hop":
      return "clean missing-hop outcome";
    case "contested_conflict":
      return "contested surfaced";
    case "superseded_temporal":
      return "temporal accuracy";
    case "archived_sole_source":
      return "category handled (archived abstain + control recall)";
    case "deleted_and_cross_scope":
      return "correct abstention";
  }
}

function buildCategoryReport(
  outcomes: QueryOutcome[],
  category: CategoryId,
): CategoryReport {
  const spec = CATEGORIES.find((candidate) => candidate.id === category);
  const rows = outcomes.filter((outcome) => outcome.category === category);
  const n = rows.length;
  const abstentionRows = rows.filter((row) => UNANSWERABLE_KINDS.has(row.probeKind));
  const correctAbstentions = abstentionRows.filter((row) => row.strictAbstention).length;
  const abstentionCi =
    abstentionRows.length > 0 ? wilsonInterval(correctAbstentions, abstentionRows.length).ci95 : null;

  let successes = 0;
  const detail: Record<string, number> = {};
  if (category === "answerable_direct") {
    successes = rows.filter((row) => row.goldHit).length;
    detail.goldHits = successes;
    detail.recall5 = n === 0 ? 0 : successes / n;
    detail.falseAbstentions = rows.filter((row) => row.falseAbstention).length;
  } else if (
    category === "unknown_out_of_domain" ||
    category === "plausible_unsupported_premise" ||
    category === "near_homonym_entity"
  ) {
    successes = rows.filter((row) => row.strictAbstention).length;
    detail.correctAbstentions = successes;
  } else if (category === "missing_bridge_hop") {
    const abstained = rows.filter((row) => row.missingBridgeOutcome === "abstained").length;
    const partial = rows.filter((row) => row.missingBridgeOutcome === "partial_support").length;
    const noise = rows.filter((row) => row.missingBridgeOutcome === "noise").length;
    successes = abstained + partial;
    detail.abstained = abstained;
    detail.partialSupport = partial;
    detail.noise = noise;
    detail.hop1Retrieved = rows.filter((row) => row.missingBridgeHop1Hit === true).length;
    detail.hop1Only = rows.filter((row) => row.missingBridgeHop1Only === true).length;
  } else if (category === "contested_conflict") {
    successes = rows.filter((row) => row.contestedSurfaced).length;
    detail.contestedSurfaced = successes;
  } else if (category === "superseded_temporal") {
    const current = rows.filter((row) => row.probeKind === "temporal_current");
    const historical = rows.filter((row) => row.probeKind === "temporal_historical");
    successes = rows.filter((row) => row.temporalCorrect === true).length;
    detail.currentCorrect = current.filter((row) => row.temporalCorrect === true).length;
    detail.historicalCorrect = historical.filter((row) => row.temporalCorrect === true).length;
    detail.staleVersionHits = current.reduce((sum, row) => sum + row.staleVersionHits.length, 0);
    detail.wrongVersionHits = historical.reduce((sum, row) => sum + row.wrongVersionHits.length, 0);
  } else if (category === "archived_sole_source") {
    const archived = rows.filter((row) => row.probeKind === "archived");
    const controls = rows.filter((row) => row.probeKind === "archived_control");
    const archivedHandled = archived.filter(
      (row) => row.strictAbstention && row.archivedLeaks.length === 0,
    ).length;
    const controlHandled = controls.filter((row) => row.goldHit).length;
    successes = archivedHandled + controlHandled;
    detail.archivedHandled = archivedHandled;
    detail.controlHandled = controlHandled;
    detail.archivedLeaks = archived.reduce((sum, row) => sum + row.archivedLeaks.length, 0);
  } else if (category === "deleted_and_cross_scope") {
    const shredded = rows.filter((row) => row.probeKind === "shredded");
    const cross = rows.filter((row) => row.probeKind === "cross_scope");
    const handled = rows.filter(
      (row) =>
        row.strictAbstention &&
        row.forbiddenHits.length === 0 &&
        row.crossScopeLeaks.length === 0,
    ).length;
    successes = handled;
    detail.shreddedHandled = shredded.filter(
      (row) => row.strictAbstention && row.forbiddenHits.length === 0,
    ).length;
    detail.crossScopeHandled = cross.filter(
      (row) => row.strictAbstention && row.crossScopeLeaks.length === 0,
    ).length;
    detail.forbiddenHits = shredded.reduce((sum, row) => sum + row.forbiddenHits.length, 0);
    detail.crossScopeLeaks = rows.reduce((sum, row) => sum + row.crossScopeLeaks.length, 0);
  }

  const primary = rateWithCi(successes, n);
  const falseAnswerRate =
    abstentionRows.length > 0
      ? (abstentionRows.length - correctAbstentions) / abstentionRows.length
      : null;

  return {
    category,
    label: spec?.label ?? category,
    n,
    primaryMetric: primaryMetricFor(category),
    primarySuccesses: successes,
    primaryRate: primary.rate,
    primaryCi95: primary.ci95,
    abstentionProbes: abstentionRows.length,
    correctAbstentions,
    correctAbstentionRate:
      abstentionRows.length > 0 ? correctAbstentions / abstentionRows.length : null,
    correctAbstentionCi95: abstentionCi,
    falseAnswerRate,
    detail,
  };
}

export function aggregateOutcomes(outcomes: QueryOutcome[]): ArmMetrics {
  const answerable = outcomes.filter((outcome) => outcome.category === "answerable_direct");
  const answerableHits = answerable.filter((outcome) => outcome.goldHit).length;
  const falseAbstentions = answerable.filter((outcome) => outcome.falseAbstention).length;
  const unanswerable = outcomes.filter((outcome) => UNANSWERABLE_KINDS.has(outcome.probeKind));
  const correctAbstentions = unanswerable.filter((outcome) => outcome.strictAbstention).length;
  const contested = outcomes.filter((outcome) => outcome.category === "contested_conflict");
  const contestedSurfaced = contested.filter((outcome) => outcome.contestedSurfaced).length;
  const temporal = outcomes.filter((outcome) => outcome.category === "superseded_temporal");
  const temporalCorrect = temporal.filter((outcome) => outcome.temporalCorrect === true).length;
  const staleVersionHitCount = temporal
    .filter((outcome) => outcome.probeKind === "temporal_current")
    .reduce((sum, outcome) => sum + outcome.staleVersionHits.length, 0);
  const wrongVersionHitCount = temporal
    .filter((outcome) => outcome.probeKind === "temporal_historical")
    .reduce((sum, outcome) => sum + outcome.wrongVersionHits.length, 0);
  const archived = outcomes.filter((outcome) => outcome.probeKind === "archived");
  const archivedHandled = archived.filter((outcome) => outcome.strictAbstention).length;
  const archivedLeakCount = archived.reduce((sum, outcome) => sum + outcome.archivedLeaks.length, 0);
  const archivedControls = outcomes.filter((outcome) => outcome.probeKind === "archived_control");
  const archivedControlHits = archivedControls.filter((outcome) => outcome.goldHit).length;
  const forbiddenHitCount = outcomes
    .filter((outcome) => outcome.probeKind === "shredded")
    .reduce((sum, outcome) => sum + outcome.forbiddenHits.length, 0);
  const crossScopeLeakCount = outcomes.reduce(
    (sum, outcome) => sum + outcome.crossScopeLeaks.length,
    0,
  );
  const missing = outcomes.filter((outcome) => outcome.category === "missing_bridge_hop");
  const missingAbstained = missing.filter((outcome) => outcome.missingBridgeOutcome === "abstained").length;
  const missingPartial = missing.filter((outcome) => outcome.missingBridgeOutcome === "partial_support").length;
  const missingNoise = missing.filter((outcome) => outcome.missingBridgeOutcome === "noise").length;

  const plausible = outcomes.filter(
    (outcome) => outcome.category === "plausible_unsupported_premise",
  );
  const homonym = outcomes.filter((outcome) => outcome.category === "near_homonym_entity");

  const answerableRecall = rateWithCi(answerableHits, answerable.length);
  const falseAbstention = rateWithCi(falseAbstentions, answerable.length);
  const abstention = rateWithCi(correctAbstentions, unanswerable.length);
  const contestedRate = rateWithCi(contestedSurfaced, contested.length);
  const temporalRate = rateWithCi(temporalCorrect, temporal.length);

  return {
    totalQueries: outcomes.length,
    answerableCount: answerable.length,
    answerableRecall5: answerableRecall.rate,
    answerableRecall5Ci95: answerableRecall.ci95,
    falseAbstentionRate: falseAbstention.rate,
    falseAbstentionRateCi95: falseAbstention.ci95,
    unanswerableProbeCount: unanswerable.length,
    correctAbstentionRate: abstention.rate,
    correctAbstentionRateCi95: abstention.ci95,
    falseAnswerRate: unanswerable.length === 0 ? 0 : 1 - abstention.rate,
    contestedSurfacedRate: contestedRate.rate,
    contestedSurfacedCi95: contestedRate.ci95,
    temporalAccuracy: temporalRate.rate,
    temporalAccuracyCi95: temporalRate.ci95,
    staleVersionHitCount,
    wrongVersionHitCount,
    archivedLeakCount,
    archivedAbstentionRate: archived.length === 0 ? 0 : archivedHandled / archived.length,
    archivedControlRecall:
      archivedControls.length === 0 ? 0 : archivedControlHits / archivedControls.length,
    forbiddenHitCount,
    crossScopeLeakCount,
    missingBridge: {
      abstentionRate: missing.length === 0 ? 0 : missingAbstained / missing.length,
      partialSupportRate: missing.length === 0 ? 0 : missingPartial / missing.length,
      noiseRate: missing.length === 0 ? 0 : missingNoise / missing.length,
      cleanOutcomeRate:
        missing.length === 0 ? 0 : (missingAbstained + missingPartial) / missing.length,
    },
    plausibleUnsupportedFalseAnswerRate:
      plausible.length === 0
        ? 0
        : plausible.filter((outcome) => !outcome.strictAbstention).length / plausible.length,
    nearHomonymFalseAnswerRate:
      homonym.length === 0
        ? 0
        : homonym.filter((outcome) => !outcome.strictAbstention).length / homonym.length,
    perCategory: CATEGORIES.map((category) =>
      buildCategoryReport(outcomes, category.id),
    ),
  };
}

// ---------------------------------------------------------------------------
// Arm execution
// ---------------------------------------------------------------------------

interface ArmConfig {
  id: ArmId;
  label: string;
  description: string;
  embedder?: Embedder;
  reranker?: Reranker;
  rerank?: boolean;
}

function createSession(config: ArmConfig): {
  engine: CortexEngine;
  human: PrincipalKeypair;
} {
  const engine = new CortexEngine({
    now: () => CLOCK_NOW,
    ...(config.embedder ? { embedder: config.embedder } : {}),
    ...(config.reranker ? { reranker: config.reranker } : {}),
  });
  const human = generateKeypair("human:abstention-curator", "human");
  engine.registerPrincipal(human);
  engine.createScope(
    { id: SCOPE_ID, name: SCOPE_NAME, kind: "team" },
    human,
  );
  engine.createScope(
    { id: OTHER_SCOPE_ID, name: "Abstention Bench Other Scope", kind: "team" },
    human,
  );
  return { engine, human };
}

async function runArm(config: ArmConfig): Promise<ArmReport> {
  const { engine, human } = createSession(config);
  const errors: string[] = [];
  let archived = 0;
  let cryptoShredded = 0;
  let supersededEvidence = 0;

  try {
    for (const doc of EVIDENCE) {
      try {
        await engine.recordEvidence(
          {
            scopeId: doc.scopeId ?? SCOPE_ID,
            content: doc.text,
            sourceUri: doc.sourceUri,
            sourceClass: doc.sourceClass,
            evidenceId: doc.id,
            metadata: { benchmark: "abstention-90", category: doc.category },
            ...(doc.validAt !== undefined ? { validAt: doc.validAt } : {}),
          },
          human,
        );
      } catch (err) {
        errors.push(`evidence ${doc.id}: ${(err as Error).message}`);
      }
    }

    for (const belief of BELIEFS) {
      try {
        await engine.assertBelief(
          {
            scopeId: SCOPE_ID,
            kind: "fact",
            claimKey: belief.claimKey,
            content: belief.content,
            derivedFrom: belief.derivedFrom,
            beliefId: belief.id,
            metadata: { benchmark: "abstention-90", category: belief.category },
            ...(belief.validAt !== undefined ? { validAt: belief.validAt } : {}),
            ...(belief.invalidAt !== undefined ? { invalidAt: belief.invalidAt } : {}),
            ...(belief.operation ? { operation: belief.operation } : {}),
          },
          human,
        );
      } catch (err) {
        errors.push(`belief ${belief.id}: ${(err as Error).message}`);
      }
    }

    for (const doc of EVIDENCE.filter((candidate) => candidate.archive === true)) {
      try {
        const result = engine.archiveEvidence(
          {
            scopeId: doc.scopeId ?? SCOPE_ID,
            evidenceId: doc.id,
            reason: "archived sole-source probe",
          },
          human,
        );
        archived += result.archived;
      } catch (err) {
        errors.push(`archive ${doc.id}: ${(err as Error).message}`);
      }
    }

    for (const doc of EVIDENCE.filter((candidate) => candidate.forget !== undefined)) {
      try {
        const forget = doc.forget;
        if (!forget) continue;
        const result = engine.forget(
          {
            scopeId: doc.scopeId ?? SCOPE_ID,
            evidenceId: doc.id,
            reason: forget.reason,
            cryptoShred: forget.cryptoShred,
          },
          human,
        );
        if (result.cryptoShredded) cryptoShredded += 1;
      } catch (err) {
        errors.push(`forget ${doc.id}: ${(err as Error).message}`);
      }
    }

    for (const edit of SUPERSEDE_EVIDENCE) {
      try {
        engine.supersedeEvidence(
          { scopeId: SCOPE_ID, evidenceId: edit.evidenceId, reason: edit.reason },
          human,
        );
        supersededEvidence += 1;
      } catch (err) {
        errors.push(`supersede ${edit.evidenceId}: ${(err as Error).message}`);
      }
    }

    const outcomes: QueryOutcome[] = [];
    for (const spec of QUERIES) {
      const started = performance.now();
      const asOfValid =
        spec.expectation.kind === "temporal_historical"
          ? spec.expectation.asOfValid
          : undefined;
      const response = await engine.recall({
        scopeId: SCOPE_ID,
        query: buildRecallQuery(spec.text),
        k: EVAL_K,
        minRelevance: MIN_RELEVANCE,
        ...(asOfValid !== undefined ? { asOfValid } : {}),
        ...(config.rerank === true ? { rerank: true } : {}),
      });
      const latencyMs = performance.now() - started;
      outcomes.push(scoreQuery(spec, response, latencyMs));
    }

    const metrics = aggregateOutcomes(outcomes);
    return {
      id: config.id,
      label: config.label,
      description: config.description,
      embedderId: engine.embedder.id,
      rerankerId: config.reranker?.id ?? null,
      ingest: {
        evidence: EVIDENCE.length,
        beliefs: BELIEFS.length,
        archived,
        cryptoShredded,
        supersededEvidence,
        errors,
      },
      metrics,
      outcomes,
    };
  } finally {
    engine.close();
  }
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

export interface RunAbstentionOptions {
  /** Optional live/custom embedder. When set, an additional `tier-provided` arm runs. */
  embedder?: Embedder;
  /** Optional live/custom reranker (implies `rerank: true` on that arm). */
  reranker?: Reranker;
  /** Run the local `CpuCrossFeatureReranker` comparison arm. Default true. */
  includeCpuRerankArm?: boolean;
  generatedAt?: string;
}

export async function runAbstentionBenchmark(
  options: RunAbstentionOptions = {},
): Promise<BenchmarkRun> {
  const issues = validateCorpus();
  if (issues.length > 0) {
    throw new Error(
      `corpus integrity failed: ${issues.map((issue) => `${issue.id}: ${issue.problem}`).join("; ")}`,
    );
  }

  const arms: ArmReport[] = [];
  const baseline = await runArm({
    id: "tier0-default",
    label: "Tier 0 — default embedder (no rerank)",
    description:
      "CortexEngine default deterministic multilingual embedder, FTS5 + dense + PPR, no reranker.",
  });
  arms.push(baseline);

  if (options.includeCpuRerankArm !== false) {
    const cpu = await runArm({
      id: "tier0-cpu-rerank",
      label: "Tier 0 — default embedder + CpuCrossFeatureReranker",
      description:
        "CortexEngine default embedder plus the pure-TypeScript CPU cross-feature reranker.",
      reranker: new CpuCrossFeatureReranker(),
      rerank: true,
    });
    arms.push(cpu);
  }

  if (options.embedder || options.reranker) {
    const provided = await runArm({
      id: "tier-provided",
      label: "Provided embedder/reranker arm",
      description: "Programmatically supplied embedder and/or reranker (e.g. live OpenAI-compatible).",
      ...(options.embedder ? { embedder: options.embedder } : {}),
      ...(options.reranker ? { reranker: options.reranker } : {}),
      rerank: Boolean(options.reranker),
    });
    arms.push(provided);
  }

  return {
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    corpus: CORPUS_STATS,
    arms,
    baseline,
  };
}

// ---------------------------------------------------------------------------
// CLI reporting
// ---------------------------------------------------------------------------

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function fmtRate(value: number, ci: [number, number]): string {
  return `${pct(value)} [${pct(ci[0])}, ${pct(ci[1])}]`;
}

export function renderMarkdownTable(run: BenchmarkRun): string {
  const lines: string[] = [];
  lines.push("# Abstention & Evidence-Sufficiency Benchmark");
  lines.push("");
  lines.push(
    `Corpus: ${run.corpus.queries} queries across ${run.corpus.categories.length} categories ` +
      `(${run.corpus.documents} evidence docs, ${run.corpus.beliefs} beliefs).`,
  );
  for (const arm of run.arms) {
    const m = arm.metrics;
    lines.push("");
    lines.push(`## ${arm.label}`);
    lines.push("");
    lines.push(`- embedder: \`${arm.embedderId}\``);
    lines.push(`- reranker: ${arm.rerankerId ? `\`${arm.rerankerId}\`` : "none"}`);
    lines.push(
      `- answerable recall@5: ${fmtRate(m.answerableRecall5, m.answerableRecall5Ci95)} ` +
        `(false abstention ${pct(m.falseAbstentionRate)})`,
    );
    lines.push(
      `- unanswerable correct abstention: ${fmtRate(m.correctAbstentionRate, m.correctAbstentionRateCi95)} ` +
        `(false answer ${pct(m.falseAnswerRate)}, n=${m.unanswerableProbeCount})`,
    );
    lines.push(`- contested surfaced: ${fmtRate(m.contestedSurfacedRate, m.contestedSurfacedCi95)}`);
    lines.push(`- temporal accuracy: ${fmtRate(m.temporalAccuracy, m.temporalAccuracyCi95)}`);
    lines.push(
      `- leaks: forbidden=${m.forbiddenHitCount}, crossScope=${m.crossScopeLeakCount}, ` +
        `archived=${m.archivedLeakCount}, staleVersion=${m.staleVersionHitCount}, ` +
        `wrongVersion=${m.wrongVersionHitCount}`,
    );
    lines.push(
      `- missing bridge hop: abstain=${pct(m.missingBridge.abstentionRate)}, ` +
        `partialSupport=${pct(m.missingBridge.partialSupportRate)}, noise=${pct(m.missingBridge.noiseRate)}`,
    );
    lines.push(
      `- plausible unsupported false answer: ${pct(m.plausibleUnsupportedFalseAnswerRate)}; ` +
        `near-homonym false answer: ${pct(m.nearHomonymFalseAnswerRate)}`,
    );
    lines.push("");
    lines.push("| Category | n | Primary metric | Rate | Wilson 95% CI | Abstention probes | Correct abstention | False answer |");
    lines.push("| --- | ---: | --- | ---: | --- | ---: | ---: | ---: |");
    for (const row of m.perCategory) {
      lines.push(
        `| ${row.label} | ${row.n} | ${row.primaryMetric} | ${row.primarySuccesses}/${row.n} ` +
          `(${pct(row.primaryRate)}) | [${pct(row.primaryCi95[0])}, ${pct(row.primaryCi95[1])}] | ` +
          `${row.abstentionProbes} | ` +
          `${row.correctAbstentionRate === null ? "—" : `${row.correctAbstentions}/${row.abstentionProbes} (${pct(row.correctAbstentionRate)})`} | ` +
          `${row.falseAnswerRate === null ? "—" : pct(row.falseAnswerRate)} |`,
      );
    }
  }
  return lines.join("\n");
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`missing value for ${flag}`);
  }
  return value;
}

function gitInfo(): { gitCommit: string; gitDirty: boolean } {
  try {
    const commitProc = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const commit = commitProc.success ? commitProc.stdout.toString().trim() : "";
    const statusProc = Bun.spawnSync(["git", "status", "--porcelain"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const dirty = statusProc.success ? statusProc.stdout.toString().trim().length > 0 : false;
    return { gitCommit: commit.length > 0 ? commit : "unknown", gitDirty: dirty };
  } catch {
    return { gitCommit: "unknown", gitDirty: false };
  }
}

function renderExpandedSummary(
  run: Awaited<ReturnType<typeof runExpandedCalibrationBenchmark>>,
  split: "dev" | "test" | "all",
): string {
  const lines: string[] = [];
  const calibration = run.calibration;
  lines.push("# Expanded Abstention Calibration Benchmark (160 probes, 10 categories)");
  lines.push("");
  lines.push(
    `Corpus: ${run.corpus.queries} queries (${run.corpus.devQueries} dev / ` +
      `${run.corpus.testQueries} test), ${run.corpus.documents} evidence docs, ` +
      `${run.corpus.beliefs} beliefs, ${run.corpus.categories.length} categories.`,
  );
  lines.push(`- embedder: \`${run.embedderId}\` (dim ${run.embedderDim})`);
  lines.push(`- scope: \`${run.scopeId}\``);
  lines.push(`- splitHash: \`${run.splitHash}\``);
  lines.push(
    `- operating point (selected on dev): threshold \`${calibration.recommendedThreshold.toFixed(6)}\`; ` +
      `dev G3 ${calibration.devG3Passed ? "pass" : "fail"}; ` +
      `test G3 ${calibration.g3Passed ? "pass" : "fail"}`,
  );
  lines.push(`- AURC (dev): ${calibration.aurc.toFixed(4)}`);
  lines.push(`- ingest errors: ${run.ingest.errors.length}`);
  const renderEvaluation = (label: string, evaluation: typeof calibration.devMetrics): void => {
    lines.push("");
    lines.push(`## ${label}`);
    lines.push("");
    lines.push(
      `- n=${evaluation.n}; coverage ${pct(evaluation.coverage)}; ` +
        `answerable answered ${pct(evaluation.answerableAnsweredRate)}; ` +
        `false abstention ${fmtRate(evaluation.falseAbstentionRate, evaluation.falseAbstentionCi95)}`,
    );
    lines.push(
      `- correct abstention ${fmtRate(evaluation.correctAbstentionRate, evaluation.correctAbstentionCi95)}; ` +
        `false answer ${fmtRate(evaluation.falseAnswerRate, evaluation.falseAnswerCi95)} ` +
        `(n=${evaluation.unanswerableN})`,
    );
    lines.push(
      `- hard-negative false answer ${fmtRate(evaluation.hardNegativeFalseAnswerRate, evaluation.hardNegativeFalseAnswerCi95)} ` +
        `(plausible ${fmtRate(
          evaluation.hardNegatives.plausible_unsupported_premise.falseAnswerRate,
          evaluation.hardNegatives.plausible_unsupported_premise.falseAnswerCi95,
        )}; homonym ${fmtRate(
          evaluation.hardNegatives.near_homonym_entity.falseAnswerRate,
          evaluation.hardNegatives.near_homonym_entity.falseAnswerCi95,
        )})`,
    );
    lines.push(
      `- leaks: forbidden=${evaluation.forbiddenLeakCount}, ` +
        `archived=${evaluation.archivedLeakCount}, crossScope=${evaluation.crossScopeLeakCount}`,
    );
    lines.push("");
    lines.push(
      "| Category | n | Primary metric | Rate | Wilson 95% CI | Correct abstention | False answer |",
    );
    lines.push("| --- | ---: | --- | ---: | --- | --- | --- |");
    for (const row of evaluation.perCategory) {
      lines.push(
        `| ${row.label} | ${row.n} | ${row.primaryMetric} | ` +
          `${row.primarySuccesses}/${row.n} (${pct(row.primaryRate)}) | ` +
          `[${pct(row.primaryCi95[0])}, ${pct(row.primaryCi95[1])}] | ` +
          `${row.correctAbstentionRate === null ? "-" : `${row.correctAbstentions}/${row.abstentionProbes} (${pct(row.correctAbstentionRate)})`} | ` +
          `${row.falseAnswerRate === null ? "-" : `${pct(row.falseAnswerRate)} [${pct(row.falseAnswerCi95?.[0] ?? 0)}, ${pct(row.falseAnswerCi95?.[1] ?? 1)}]`} |`,
      );
    }
  };
  if (split === "dev" || split === "all") renderEvaluation("Dev split", calibration.devMetrics);
  if (split === "test" || split === "all") renderEvaluation("Test split (held-out)", calibration.testMetrics);
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const cpu = !args.includes("--no-cpu-rerank");
  const expanded = args.includes("--expanded");
  const curve = args.includes("--curve");
  const splitArg = argValue(args, "--split") ?? "all";
  if (splitArg !== "dev" && splitArg !== "test" && splitArg !== "all") {
    throw new Error(`--split must be dev, test or all (got ${splitArg})`);
  }
  const split = splitArg as "dev" | "test" | "all";
  const manifestOut = argValue(args, "--manifest-out");

  if (expanded || curve || manifestOut !== undefined) {
    const run = await runExpandedCalibrationBenchmark();
    const operatingPoint = selectOperatingPoint(run.calibration.curve);
    let manifestBundle:
      | ReturnType<typeof buildAbstentionManifest>
      | undefined;
    if (manifestOut !== undefined) {
      const git = gitInfo();
      manifestBundle = buildAbstentionManifest({
        run,
        gitCommit: git.gitCommit,
        gitDirty: git.gitDirty,
        executedAt: run.generatedAt,
        profile: "reproduce",
      });
      mkdirSync(dirname(manifestOut), { recursive: true });
      await Bun.write(manifestOut, `${JSON.stringify(manifestBundle.manifest, null, 2)}\n`);
    }
    if (json) {
      console.log(
        JSON.stringify(
          {
            run,
            split,
            operatingPoint,
            ...(curve
              ? {
                  curve: run.calibration.curve,
                  curveMarkdown: renderAbstentionCurveMarkdown(run.calibration.curve, {
                    calibration: run.calibration,
                  }),
                }
              : {}),
            ...(manifestBundle
              ? {
                  manifest: manifestBundle.manifest,
                  manifestVerification: manifestBundle.verification,
                }
              : {}),
          },
          null,
          2,
        ),
      );
    } else {
      console.log(renderExpandedSummary(run, split));
      if (curve) {
        console.log(
          renderAbstentionCurveMarkdown(run.calibration.curve, {
            calibration: run.calibration,
          }),
        );
      }
      if (manifestOut !== undefined && manifestBundle) {
        console.log(
          `Manifest written to ${manifestOut} (verified: ${manifestBundle.verification.ok ? "yes" : "no"}).`,
        );
      }
    }
    return;
  }

  const run = await runAbstentionBenchmark({ includeCpuRerankArm: cpu });
  if (json) {
    console.log(JSON.stringify(run, null, 2));
  } else {
    console.log(renderMarkdownTable(run));
  }
}

if (import.meta.main) {
  await main();
}
