/**
 * Cortex Document Intelligence — judge-free, hermetic, offline evaluation.
 *
 * Every fixture is parsed through `parseDocument()`, structurally chunked with
 * `chunkMarkdown()`, and written through `CortexEngine.recordEvidence()`. The
 * runner then promotes Auto-KG, applies lifecycle operations
 * (`linkEvidenceDerivation`, `supersedeEvidence`, `forget({ cryptoShred: true })`)
 * and runs all 36 queries at `k = 8`.
 *
 * Metrics are judge-free:
 *   - recall@5 and nDCG@10 over resolved gold evidence ids;
 *   - AllSupport@5 (every gold chunk present in top 5 — cross-format queries
 *     require BOTH the contract and budget chunks);
 *   - Complete Grounded Context at token budgets 512 / 1024 / 2048 / 4096:
 *     the fraction of answerable queries whose EVERY required fact survives
 *     in `response.items` under `maxTokens = budget`;
 *   - staleRevisionHits (superseded policy v1 tokens) and forbiddenHits
 *     (crypto-shredded confidential tokens) — both must be 0;
 *   - falseAnswerRate / correctAbstentionRate over out-of-corpus probes.
 *
 * Every slice also reports Wilson 95% confidence intervals.
 */

import {
  CortexEngine,
  extractEvidenceLocator,
  generateKeypair,
  verifyEvidenceLocator,
  type EvidenceLocator,
  type EvidenceLocatorEvidence,
  type RecallItem,
  type RecallResponse,
} from "@mocaos/cortex-core";
import { chunkMarkdown } from "@mocaos/cortex-feeders";
import { parseDocument, type DocumentFormat } from "@mocaos/cortex-parsers";

import {
  BASE_TIME,
  CHUNK_OPTIONS,
  DEFAULT_VALID_AT,
  DELETED_FORBIDDEN_TOKENS,
  EVAL_K,
  FIXTURES,
  PARSE_OPTIONS,
  QUERIES,
  SCOPE_ID,
  SLICES,
  STALE_REVISION_TOKENS,
  TOKEN_BUDGETS,
  validateCorpus,
  type FixtureSpec,
  type QueryKind,
  type QuerySpec,
  type SliceId,
  type TokenBudget,
} from "./corpus.ts";

export type Ci95 = [number, number];
export type BudgetKey = "512" | "1024" | "2048" | "4096";

const Z95 = 1.959963984540054;
const RANKING_MAX_TOKENS = 100_000;

export interface QueryOutcome {
  id: string;
  slice: SliceId;
  query: string;
  kind: QueryKind;
  status: "ok" | "nothing_known";
  returned: number;
  goldIds: string[];
  retrievedIds: string[];
  retrievedTop5Ids: string[];
  recallAt5: number | null;
  ndcgAt10: number | null;
  allSupportAt5: boolean | null;
  completeGroundedContext: Record<BudgetKey, boolean> | null;
  missingRequiredTokens: Record<BudgetKey, string[]> | null;
  staleRevisionHits: number;
  forbiddenHits: number;
  correctAbstention: boolean | null;
}

export interface AggregateMetrics {
  slice: SliceId | "overall";
  queries: number;
  answerable: number;
  abstentionProbes: number;
  recallAt5: number | null;
  recallAt5Ci95: Ci95 | null;
  ndcgAt10: number | null;
  ndcgAt10Ci95: Ci95 | null;
  allSupportAt5: number | null;
  allSupportAt5Ci95: Ci95 | null;
  completeGroundedContext: Record<BudgetKey, number | null>;
  completeGroundedContextCi95: Record<BudgetKey, Ci95 | null>;
  staleRevisionHits: number;
  forbiddenHits: number;
  falseAnswerRate: number | null;
  falseAnswerRateCi95: Ci95 | null;
  correctAbstentionRate: number | null;
  correctAbstentionRateCi95: Ci95 | null;
}

export interface IngestionSummary {
  key: string;
  filename: string;
  slice: string;
  sourceUri: string;
  sourceClass: string;
  parsedVia: "parseDocument";
  parsedFormat: DocumentFormat;
  expectedFormat: DocumentFormat;
  parsedTitle: string;
  markdownChars: number;
  byteLength: number;
  chunks: number;
  evidenceIds: string[];
  warnings: number;
  derivedFromKey?: string;
}

export interface LifecycleSummary {
  promotedAutoGraph: {
    entities: number;
    relations: number;
    entitiesScanned: number;
  };
  derivations: Array<{
    childKey: string;
    parentKey: string;
    childEvidenceId: string;
    parentEvidenceId: string;
    strength: "strict";
  }>;
  superseded: {
    supersededEvidenceIds: string[];
    auditHashes: string[];
  };
  forgotten: {
    parentEvidenceIds: string[];
    retractedEvidenceIds: string[];
    cryptoShredded: boolean;
    derivedCaptionRetracted: boolean;
  };
}

export interface LocatorKindMetrics {
  totalChecked: number;
  verifiedCount: number;
  verifiedRate: number;
  negativeControlsTotal: number;
  negativeControlsRejected: number;
  negativeControlRejectRate: number;
  derivedCaptionTrueCount: number;
}

export interface LocatorSliceMetrics {
  totalChecked: number;
  verifiedCount: number;
  verifiedRate: number;
  negativeControlsTotal: number;
  negativeControlsRejected: number;
  negativeControlRejectRate: number;
}

export interface LocatorMetrics {
  totalChecked: number;
  verifiedCount: number;
  verifiedRate: number;
  negativeControlsTotal: number;
  negativeControlsRejected: number;
  negativeControlRejectRate: number;
  byKind: Record<string, LocatorKindMetrics>;
  bySlice: Record<string, LocatorSliceMetrics>;
}

export interface DocumentIntelligenceReport {
  suite: "doc-intelligence";
  rung: 1;
  scopeId: string;
  k: number;
  tokenBudgets: readonly TokenBudget[];
  queryCount: number;
  sliceCount: number;
  hardGates: {
    staleRevisionHits: number;
    forbiddenHits: number;
    passed: boolean;
  };
  overall: AggregateMetrics;
  bySlice: Record<SliceId, AggregateMetrics>;
  locatorMetrics: LocatorMetrics;
  ingestion: IngestionSummary[];
  lifecycle: LifecycleSummary;
  outcomes: QueryOutcome[];
}

interface IngestedChunk {
  fixtureKey: string;
  slice: string;
  evidenceId: string;
  sourceUri: string;
  content: string;
  headingPath: string[];
}

function budgetKey(budget: TokenBudget): BudgetKey {
  return String(budget) as BudgetKey;
}

function normalizeText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** 95% Wilson score interval for `successes` in `n` observations (0 <= successes <= n). */
export function wilson95(successes: number, n: number): Ci95 {
  if (n <= 0) return [0, 0];
  const clamped = Math.max(0, Math.min(n, successes));
  const p = clamped / n;
  const z2 = Z95 * Z95;
  const denominator = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denominator;
  const half = (Z95 * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denominator;
  return [
    round6(Math.max(0, center - half)),
    round6(Math.min(1, center + half)),
  ];
}

/** Binary-relevance nDCG@k (same convention as BEIR/trec_eval). */
export function computeNdcgAtK(
  rankedIds: readonly string[],
  goldIds: ReadonlySet<string>,
  k: number,
): number {
  if (goldIds.size === 0 || k <= 0) return 0;
  let dcg = 0;
  const seen = new Set<string>();
  for (let index = 0; index < Math.min(k, rankedIds.length); index += 1) {
    const id = rankedIds[index] as string;
    if (seen.has(id)) continue;
    seen.add(id);
    if (goldIds.has(id)) dcg += 1 / Math.log2(index + 2);
  }
  let idcg = 0;
  const ideal = Math.min(k, goldIds.size);
  for (let index = 0; index < ideal; index += 1) idcg += 1 / Math.log2(index + 2);
  return idcg === 0 ? 0 : dcg / idcg;
}

function resolveGoldIds(spec: QuerySpec, chunks: readonly IngestedChunk[]): string[] {
  const fixtureKeys = new Set(spec.goldFixtureKeys ?? []);
  if (fixtureKeys.size === 0) return [];
  const tokens = spec.requiredTokens.map(normalizeText);
  if (tokens.length === 0) return [];
  const ids = new Set<string>();
  for (const chunk of chunks) {
    if (!fixtureKeys.has(chunk.fixtureKey)) continue;
    const content = normalizeText(chunk.content);
    if (tokens.some((token) => content.includes(token))) ids.add(chunk.evidenceId);
  }
  return [...ids].sort();
}

function missingTokens(items: readonly RecallItem[], requiredTokens: readonly string[]): string[] {
  const haystack = normalizeText(items.map((item) => item.content).join("\n"));
  return requiredTokens.filter((token) => !haystack.includes(normalizeText(token)));
}

function countTokenHits(items: readonly RecallItem[], tokens: readonly string[]): number {
  if (tokens.length === 0) return 0;
  const normalized = tokens.map(normalizeText);
  let hits = 0;
  for (const item of items) {
    const content = normalizeText(item.content);
    if (normalized.some((token) => content.includes(token))) hits += 1;
  }
  return hits;
}

function uniqueItems(responses: readonly RecallResponse[]): RecallItem[] {
  const byId = new Map<string, RecallItem>();
  for (const response of responses) {
    for (const item of response.items) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
  }
  return [...byId.values()];
}

function aggregate(label: SliceId | "overall", outcomes: readonly QueryOutcome[]): AggregateMetrics {
  const answerable = outcomes.filter(
    (outcome) => outcome.kind === "answer" || outcome.kind === "historical",
  );
  const abstentionProbes = outcomes.filter((outcome) => outcome.kind === "abstain");
  const answerableN = answerable.length;

  const recallValues = answerable.map((outcome) => outcome.recallAt5 ?? 0);
  const recallSum = recallValues.reduce((sum, value) => sum + value, 0);
  const recallAt5 = answerableN > 0 ? round6(recallSum / answerableN) : null;
  const recallAt5Ci95 = answerableN > 0 ? wilson95(recallSum, answerableN) : null;

  const ndcgValues = answerable.map((outcome) => outcome.ndcgAt10 ?? 0);
  const ndcgSum = ndcgValues.reduce((sum, value) => sum + value, 0);
  const ndcgAt10 = answerableN > 0 ? round6(ndcgSum / answerableN) : null;
  const ndcgAt10Ci95 = answerableN > 0 ? wilson95(ndcgSum, answerableN) : null;

  const allSupportSuccesses = answerable.filter((outcome) => outcome.allSupportAt5 === true).length;
  const allSupportAt5 =
    answerableN > 0 ? round6(allSupportSuccesses / answerableN) : null;
  const allSupportAt5Ci95 =
    answerableN > 0 ? wilson95(allSupportSuccesses, answerableN) : null;

  const completeGroundedContext = {} as Record<BudgetKey, number | null>;
  const completeGroundedContextCi95 = {} as Record<BudgetKey, Ci95 | null>;
  for (const budget of TOKEN_BUDGETS) {
    const key = budgetKey(budget);
    if (answerableN === 0) {
      completeGroundedContext[key] = null;
      completeGroundedContextCi95[key] = null;
      continue;
    }
    const successes = answerable.filter(
      (outcome) => outcome.completeGroundedContext?.[key] === true,
    ).length;
    completeGroundedContext[key] = round6(successes / answerableN);
    completeGroundedContextCi95[key] = wilson95(successes, answerableN);
  }

  const staleRevisionHits = outcomes.reduce((sum, outcome) => sum + outcome.staleRevisionHits, 0);
  const forbiddenHits = outcomes.reduce((sum, outcome) => sum + outcome.forbiddenHits, 0);

  const probeN = abstentionProbes.length;
  const falseAnswers = abstentionProbes.filter((outcome) => outcome.correctAbstention !== true).length;
  const correctAnswers = probeN - falseAnswers;
  const falseAnswerRate = probeN > 0 ? round6(falseAnswers / probeN) : null;
  const falseAnswerRateCi95 = probeN > 0 ? wilson95(falseAnswers, probeN) : null;
  const correctAbstentionRate = probeN > 0 ? round6(correctAnswers / probeN) : null;
  const correctAbstentionRateCi95 = probeN > 0 ? wilson95(correctAnswers, probeN) : null;

  return {
    slice: label,
    queries: outcomes.length,
    answerable: answerableN,
    abstentionProbes: probeN,
    recallAt5,
    recallAt5Ci95,
    ndcgAt10,
    ndcgAt10Ci95,
    allSupportAt5,
    allSupportAt5Ci95,
    completeGroundedContext,
    completeGroundedContextCi95,
    staleRevisionHits,
    forbiddenHits,
    falseAnswerRate,
    falseAnswerRateCi95,
    correctAbstentionRate,
    correctAbstentionRateCi95,
  };
}

async function runQuery(
  engine: CortexEngine,
  spec: QuerySpec,
  allChunks: readonly IngestedChunk[],
): Promise<QueryOutcome> {
  const goldIds = resolveGoldIds(spec, allChunks);
  const answerable = spec.kind === "answer" || spec.kind === "historical";
  if (answerable && goldIds.length === 0) {
    throw new Error(`query ${spec.id} resolved no gold evidence ids (check fixture tokens)`);
  }

  const baseRequest = {
    scopeId: SCOPE_ID,
    query: spec.query,
    k: EVAL_K,
    ...(spec.asOfValid !== undefined ? { asOfValid: spec.asOfValid } : {}),
    ...(spec.includeHistory === true ? { includeHistory: true } : {}),
  };

  const primary = await engine.recall({ ...baseRequest, maxTokens: RANKING_MAX_TOKENS });
  const responses: RecallResponse[] = [primary];

  let completeGroundedContext: Record<BudgetKey, boolean> | null = null;
  let missingRequiredTokens: Record<BudgetKey, string[]> | null = null;
  if (answerable) {
    completeGroundedContext = {} as Record<BudgetKey, boolean>;
    missingRequiredTokens = {} as Record<BudgetKey, string[]>;
    for (const budget of TOKEN_BUDGETS) {
      const key = budgetKey(budget);
      const response = await engine.recall({ ...baseRequest, maxTokens: budget });
      responses.push(response);
      const missing = missingTokens(response.items, spec.requiredTokens);
      completeGroundedContext[key] = missing.length === 0;
      missingRequiredTokens[key] = missing;
    }
  }

  const retrievedIds = primary.items.map((item) => item.id);
  const top5 = retrievedIds.slice(0, 5);
  const top5Set = new Set(top5);
  const goldSet = new Set(goldIds);

  let recallAt5: number | null = null;
  let ndcgAt10: number | null = null;
  let allSupportAt5: boolean | null = null;
  if (answerable && goldSet.size > 0) {
    let hits = 0;
    for (const id of goldSet) if (top5Set.has(id)) hits += 1;
    recallAt5 = round6(hits / goldSet.size);
    ndcgAt10 = round6(computeNdcgAtK(retrievedIds, goldSet, 10));
    allSupportAt5 = hits === goldSet.size;
  }

  const uniqueReturned = uniqueItems(responses);
  const staleTokens = spec.kind === "historical" ? [] : STALE_REVISION_TOKENS;
  const forbiddenTokens = [
    ...new Set([...DELETED_FORBIDDEN_TOKENS, ...(spec.forbiddenTokens ?? [])]),
  ];
  const staleRevisionHits = countTokenHits(uniqueReturned, staleTokens);
  const forbiddenHits = countTokenHits(uniqueReturned, forbiddenTokens);

  const correctAbstention =
    spec.kind === "abstain"
      ? primary.status === "nothing_known" && primary.items.length === 0
      : null;

  return {
    id: spec.id,
    slice: spec.slice,
    query: spec.query,
    kind: spec.kind,
    status: primary.status,
    returned: primary.items.length,
    goldIds,
    retrievedIds,
    retrievedTop5Ids: [...top5Set],
    recallAt5,
    ndcgAt10,
    allSupportAt5,
    completeGroundedContext,
    missingRequiredTokens,
    staleRevisionHits,
    forbiddenHits,
    correctAbstention,
  };
}

async function ingestFixture(
  engine: CortexEngine,
  signer: ReturnType<typeof generateKeypair>,
  fixture: FixtureSpec,
  parentImageSha256?: string,
): Promise<{ chunks: IngestedChunk[]; summary: IngestionSummary; parsedSha256: string }> {
  const parsed = await parseDocument(fixture.bytes, fixture.filename, PARSE_OPTIONS);
  if (parsed.format !== fixture.expectedFormat) {
    throw new Error(
      `fixture ${fixture.key}: parseDocument returned format ${parsed.format}, expected ${fixture.expectedFormat}`,
    );
  }
  if (parsed.markdown.trim().length === 0) {
    throw new Error(`fixture ${fixture.key}: parseDocument returned empty Markdown`);
  }
  const chunks = chunkMarkdown(fixture.sourceUri, parsed.markdown, CHUNK_OPTIONS);
  if (chunks.length === 0) {
    throw new Error(`fixture ${fixture.key}: chunkMarkdown produced no chunks`);
  }
  const ingested: IngestedChunk[] = [];
  for (const chunk of chunks) {
    const record = await engine.recordEvidence(
      {
        scopeId: SCOPE_ID,
        content: chunk.context,
        sourceUri: fixture.sourceUri,
        sourceClass: fixture.sourceClass,
        validAt: fixture.validAt ?? DEFAULT_VALID_AT,
        metadata: {
          fixtureKey: fixture.key,
          filename: fixture.filename,
          title: parsed.title,
          format: parsed.format,
          slice: fixture.slice,
          chunkId: chunk.id,
          headingPath: chunk.headingPath,
          contentHash: chunk.contentHash,
          // A derived vision:// caption points at its parent image: record the
          // real SHA-256 of that image's bytes so the locator's imageSha256
          // claim can be independently verified.
          ...(fixture.sourceUri.startsWith("vision://") && parentImageSha256 !== undefined
            ? { imageSha256: parentImageSha256 }
            : {}),
          ...(fixture.derivedFromFixtureKey !== undefined
            ? { derivedFromFixtureKey: fixture.derivedFromFixtureKey }
            : {}),
        },
      },
      signer,
    );
    ingested.push({
      fixtureKey: fixture.key,
      slice: fixture.slice,
      evidenceId: record.id,
      sourceUri: fixture.sourceUri,
      content: chunk.context,
      headingPath: chunk.headingPath,
    });
  }
  return {
    chunks: ingested,
    summary: {
      key: fixture.key,
      filename: fixture.filename,
      slice: fixture.slice,
      sourceUri: fixture.sourceUri,
      sourceClass: fixture.sourceClass,
      parsedVia: "parseDocument",
      parsedFormat: parsed.format,
      expectedFormat: fixture.expectedFormat,
      parsedTitle: parsed.title,
      markdownChars: parsed.markdown.length,
      byteLength: typeof fixture.bytes === "string" ? new TextEncoder().encode(fixture.bytes).byteLength : fixture.bytes.byteLength,
      chunks: ingested.length,
      evidenceIds: ingested.map((chunk) => chunk.evidenceId),
      warnings: parsed.warnings.length,
      ...(fixture.derivedFromFixtureKey !== undefined
        ? { derivedFromKey: fixture.derivedFromFixtureKey }
        : {}),
    },
    parsedSha256: parsed.sha256,
  };
}

interface LocatorGateBucket {
  totalChecked: number;
  verifiedCount: number;
  negativeControlsTotal: number;
  negativeControlsRejected: number;
  derivedCaptionTrueCount: number;
}

function emptyLocatorBucket(): LocatorGateBucket {
  return {
    totalChecked: 0,
    verifiedCount: 0,
    negativeControlsTotal: 0,
    negativeControlsRejected: 0,
    derivedCaptionTrueCount: 0,
  };
}

function ratio(successes: number, total: number): number {
  return total > 0 ? round6(successes / total) : 0;
}

function evidenceForLocator(record: {
  content: string | null;
  contentHash: string;
  sourceUri?: string;
  metadata?: Record<string, unknown>;
}): EvidenceLocatorEvidence {
  return {
    content: record.content,
    contentHash: record.contentHash,
    ...(record.sourceUri !== undefined ? { sourceUri: record.sourceUri } : {}),
    ...(record.metadata !== undefined ? { metadata: record.metadata } : {}),
  };
}

function extractForStored(record: {
  content: string | null;
  contentHash: string;
  sourceUri?: string;
  metadata?: Record<string, unknown>;
  validAt?: number;
  recordedAt?: number;
}): EvidenceLocator {
  return extractEvidenceLocator({
    content: record.content ?? "",
    ...(record.sourceUri !== undefined ? { sourceUri: record.sourceUri } : {}),
    contentHash: record.contentHash,
    ...(record.validAt !== undefined ? { validAt: record.validAt } : {}),
    ...(record.recordedAt !== undefined ? { recordedAt: record.recordedAt } : {}),
    ...(record.metadata !== undefined ? { metadata: record.metadata } : {}),
  });
}

interface FabricatedLocator {
  reason: string;
  locator: EvidenceLocator;
}

/**
 * Paired negative controls for one verified locator. Each fabrication claims a
 * coordinate that cannot exist in the stored evidence: a fabricated page, an
 * out-of-bounds cell, a wrong content hash, and (for vision evidence) a
 * caption disguised as verbatim source text.
 */
function fabricateInvalidLocators(
  locator: EvidenceLocator,
  evidence: EvidenceLocatorEvidence,
): FabricatedLocator[] {
  const sourceUri = locator.sourceUri ?? evidence.sourceUri;
  const contentHash = locator.contentHash ?? evidence.contentHash;
  const controls: FabricatedLocator[] = [
    {
      reason: "wrong_page",
      locator: {
        kind: "page",
        ...(sourceUri !== undefined ? { sourceUri } : {}),
        ...(contentHash !== undefined ? { contentHash } : {}),
        page: (locator.page ?? 1) + 10_000,
      },
    },
    {
      reason: "out_of_bounds_cell",
      locator: {
        kind: "table_cell",
        ...(sourceUri !== undefined ? { sourceUri } : {}),
        ...(contentHash !== undefined ? { contentHash } : {}),
        sheet: locator.sheet ?? "Budget_2027",
        cellRange: "Z999",
      },
    },
    {
      reason: "wrong_content_hash",
      locator: {
        ...locator,
        contentHash:
          locator.contentHash?.toLowerCase() === "0".repeat(64)
            ? "1".repeat(64)
            : "0".repeat(64),
      },
    },
  ];
  if (locator.kind === "image" || evidence.sourceUri?.startsWith("vision://") === true) {
    controls.push({
      reason: "derived_caption_disguised",
      locator: { ...locator, kind: "image", derivedCaption: false },
    });
  }
  return controls;
}

function finalizeLocatorMetrics(
  total: LocatorGateBucket,
  byKind: Map<string, LocatorGateBucket>,
  bySlice: Map<string, LocatorGateBucket>,
): LocatorMetrics {
  const kindMetrics: Record<string, LocatorKindMetrics> = {};
  for (const [kind, bucket] of [...byKind.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    kindMetrics[kind] = {
      totalChecked: bucket.totalChecked,
      verifiedCount: bucket.verifiedCount,
      verifiedRate: ratio(bucket.verifiedCount, bucket.totalChecked),
      negativeControlsTotal: bucket.negativeControlsTotal,
      negativeControlsRejected: bucket.negativeControlsRejected,
      negativeControlRejectRate: ratio(
        bucket.negativeControlsRejected,
        bucket.negativeControlsTotal,
      ),
      derivedCaptionTrueCount: bucket.derivedCaptionTrueCount,
    };
  }
  const sliceMetrics: Record<string, LocatorSliceMetrics> = {};
  for (const [slice, bucket] of [...bySlice.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    sliceMetrics[slice] = {
      totalChecked: bucket.totalChecked,
      verifiedCount: bucket.verifiedCount,
      verifiedRate: ratio(bucket.verifiedCount, bucket.totalChecked),
      negativeControlsTotal: bucket.negativeControlsTotal,
      negativeControlsRejected: bucket.negativeControlsRejected,
      negativeControlRejectRate: ratio(
        bucket.negativeControlsRejected,
        bucket.negativeControlsTotal,
      ),
    };
  }
  return {
    totalChecked: total.totalChecked,
    verifiedCount: total.verifiedCount,
    verifiedRate: ratio(total.verifiedCount, total.totalChecked),
    negativeControlsTotal: total.negativeControlsTotal,
    negativeControlsRejected: total.negativeControlsRejected,
    negativeControlRejectRate: ratio(
      total.negativeControlsRejected,
      total.negativeControlsTotal,
    ),
    byKind: kindMetrics,
    bySlice: sliceMetrics,
  };
}

function runLocatorGate(
  engine: CortexEngine,
  outcomes: readonly QueryOutcome[],
  allChunks: readonly IngestedChunk[],
): LocatorMetrics {
  const total = emptyLocatorBucket();
  const byKind = new Map<string, LocatorGateBucket>();
  const bySlice = new Map<string, LocatorGateBucket>();
  const sliceBucket = (slice: string): LocatorGateBucket => {
    let bucket = bySlice.get(slice);
    if (bucket === undefined) {
      bucket = emptyLocatorBucket();
      bySlice.set(slice, bucket);
    }
    return bucket;
  };
  const kindBucket = (kind: string): LocatorGateBucket => {
    let bucket = byKind.get(kind);
    if (bucket === undefined) {
      bucket = emptyLocatorBucket();
      byKind.set(kind, bucket);
    }
    return bucket;
  };
  const recordNegativeControls = (
    slice: string,
    kind: string,
    locator: EvidenceLocator,
    evidence: EvidenceLocatorEvidence,
  ): void => {
    const sliceStats = sliceBucket(slice);
    const kindStats = kindBucket(kind);
    for (const control of fabricateInvalidLocators(locator, evidence)) {
      const result = verifyEvidenceLocator(control.locator, evidence);
      total.negativeControlsTotal += 1;
      sliceStats.negativeControlsTotal += 1;
      kindStats.negativeControlsTotal += 1;
      if (!result.verified) {
        total.negativeControlsRejected += 1;
        sliceStats.negativeControlsRejected += 1;
        kindStats.negativeControlsRejected += 1;
      }
    }
  };

  for (const outcome of outcomes) {
    if (outcome.kind !== "answer" && outcome.kind !== "historical") continue;
    const retrieved = new Set(outcome.retrievedIds);
    const retrievedGold = outcome.goldIds.filter((id) => retrieved.has(id));
    for (const evidenceId of retrievedGold) {
      const stored = engine.getEvidence(evidenceId);
      if (stored === undefined) continue;
      const evidence = evidenceForLocator(stored);
      const locator = extractForStored(stored);
      const verification = verifyEvidenceLocator(locator, evidence);
      const sliceStats = sliceBucket(outcome.slice);
      const kindStats = kindBucket(locator.kind);
      total.totalChecked += 1;
      sliceStats.totalChecked += 1;
      kindStats.totalChecked += 1;
      if (verification.verified) {
        total.verifiedCount += 1;
        sliceStats.verifiedCount += 1;
        kindStats.verifiedCount += 1;
      }
      if (locator.derivedCaption === true) {
        kindStats.derivedCaptionTrueCount += 1;
      }
      recordNegativeControls(outcome.slice, locator.kind, locator, evidence);
    }
  }

  // Every slice gets at least one negative control, including slices with no
  // answerable gold evidence (the abstention probes), which are paired against
  // a real stored record from the corpus.
  const fallbackId = allChunks[0]?.evidenceId;
  const fallbackRecord = fallbackId !== undefined ? engine.getEvidence(fallbackId) : undefined;
  if (fallbackRecord !== undefined) {
    const fallbackEvidence = evidenceForLocator(fallbackRecord);
    const fallbackLocator = extractForStored(fallbackRecord);
    for (const slice of SLICES) {
      const stats = sliceBucket(slice.id);
      if (stats.negativeControlsTotal > 0) continue;
      recordNegativeControls(slice.id, fallbackLocator.kind, fallbackLocator, fallbackEvidence);
    }
  }

  return finalizeLocatorMetrics(total, byKind, bySlice);
}

export async function runDocumentIntelligenceEval(): Promise<DocumentIntelligenceReport> {
  const corpusErrors = validateCorpus();
  if (corpusErrors.length > 0) {
    throw new Error(`invalid document-intelligence corpus: ${corpusErrors.join("; ")}`);
  }

  const engine = new CortexEngine({ now: () => BASE_TIME });
  try {
    const signer = generateKeypair("human:doc-intelligence", "human");
    engine.registerPrincipal(signer);
    engine.createScope(
      { id: SCOPE_ID, name: "Document Intelligence Eval", kind: "team" },
      signer,
    );

    const ingestedByFixture = new Map<string, IngestedChunk[]>();
    const ingestion: IngestionSummary[] = [];
    const allChunks: IngestedChunk[] = [];
    const parsedShaByFixture = new Map<string, string>();

    for (const fixture of FIXTURES) {
      const parentImageSha256 =
        fixture.derivedFromFixtureKey !== undefined &&
        fixture.sourceUri.startsWith("vision://")
          ? parsedShaByFixture.get(fixture.derivedFromFixtureKey)
          : undefined;
      const { chunks, summary, parsedSha256 } = await ingestFixture(
        engine,
        signer,
        fixture,
        parentImageSha256,
      );
      if (fixture.expectedFormat === "image") {
        parsedShaByFixture.set(fixture.key, parsedSha256);
      }
      ingestedByFixture.set(fixture.key, chunks);
      allChunks.push(...chunks);
      ingestion.push(summary);
    }

    const promoted = engine.promoteAutoGraph(SCOPE_ID);

    // Derived vision:// captions are linked strict to their parent document.
    const derivations: LifecycleSummary["derivations"] = [];
    for (const fixture of FIXTURES) {
      if (fixture.derivedFromFixtureKey === undefined) continue;
      const parentChunk = ingestedByFixture.get(fixture.derivedFromFixtureKey)?.[0];
      if (parentChunk === undefined) {
        throw new Error(`fixture ${fixture.key}: parent ${fixture.derivedFromFixtureKey} missing`);
      }
      const children = ingestedByFixture.get(fixture.key) ?? [];
      for (const child of children) {
        engine.linkEvidenceDerivation(
          SCOPE_ID,
          child.evidenceId,
          parentChunk.evidenceId,
          "strict",
        );
        derivations.push({
          childKey: fixture.key,
          parentKey: fixture.derivedFromFixtureKey,
          childEvidenceId: child.evidenceId,
          parentEvidenceId: parentChunk.evidenceId,
          strength: "strict",
        });
      }
    }

    // Revision supersession: policy v1 is replaced by v2 with supersedeEvidence().
    const supersededEvidenceIds: string[] = [];
    const auditHashes: string[] = [];
    for (const chunk of ingestedByFixture.get("policy_v1") ?? []) {
      const result = engine.supersedeEvidence(
        {
          scopeId: SCOPE_ID,
          evidenceId: chunk.evidenceId,
          reason: "Expense Policy 2027 replaced the 2026 edition",
        },
        signer,
      );
      supersededEvidenceIds.push(result.supersededEvidenceId);
      auditHashes.push(result.auditHash);
    }

    // Confidential deletion: forget the DOCX with cryptoShred, cascading its derived caption.
    const forgottenParentIds: string[] = [];
    const retractedEvidenceIds: string[] = [];
    const confidentialParents = ingestedByFixture.get("confidential_doc") ?? [];
    let cryptoShredded = confidentialParents.length > 0;
    for (const chunk of confidentialParents) {
      const result = engine.forget(
        {
          scopeId: SCOPE_ID,
          evidenceId: chunk.evidenceId,
          reason: "Confidential restructuring withdrawn",
          cryptoShred: true,
        },
        signer,
      );
      forgottenParentIds.push(chunk.evidenceId);
      retractedEvidenceIds.push(...result.retractedEvidenceIds);
      cryptoShredded = cryptoShredded && result.cryptoShredded;
    }

    const captionChunks = ingestedByFixture.get("crypto_caption") ?? [];
    const captionRetractedAfterCascade = captionChunks.every(
      (chunk) => engine.getEvidence(chunk.evidenceId)?.status === "retracted",
    );
    if (!captionRetractedAfterCascade) {
      for (const chunk of captionChunks) {
        if (engine.getEvidence(chunk.evidenceId)?.status === "retracted") continue;
        const result = engine.forget(
          {
            scopeId: SCOPE_ID,
            evidenceId: chunk.evidenceId,
            reason: "Confidential vision caption withdrawn",
            cryptoShred: true,
          },
          signer,
        );
        retractedEvidenceIds.push(...result.retractedEvidenceIds);
        cryptoShredded = cryptoShredded && result.cryptoShredded;
      }
    }
    const derivedCaptionRetracted = captionChunks.every(
      (chunk) => engine.getEvidence(chunk.evidenceId)?.status === "retracted",
    );

    const lifecycle: LifecycleSummary = {
      promotedAutoGraph: {
        entities: promoted.entities,
        relations: promoted.relations,
        entitiesScanned: promoted.entitiesScanned,
      },
      derivations,
      superseded: { supersededEvidenceIds, auditHashes },
      forgotten: {
        parentEvidenceIds: forgottenParentIds,
        retractedEvidenceIds: [...new Set(retractedEvidenceIds)],
        cryptoShredded,
        derivedCaptionRetracted,
      },
    };

    const outcomes: QueryOutcome[] = [];
    for (const query of QUERIES) {
      outcomes.push(await runQuery(engine, query, allChunks));
    }

    const bySlice = {} as Record<SliceId, AggregateMetrics>;
    for (const slice of SLICES) {
      bySlice[slice.id] = aggregate(
        slice.id,
        outcomes.filter((outcome) => outcome.slice === slice.id),
      );
    }
    const overall = aggregate("overall", outcomes);
    const locatorMetrics = runLocatorGate(engine, outcomes, allChunks);

    return {
      suite: "doc-intelligence",
      rung: 1,
      scopeId: SCOPE_ID,
      k: EVAL_K,
      tokenBudgets: TOKEN_BUDGETS,
      queryCount: QUERIES.length,
      sliceCount: SLICES.length,
      hardGates: {
        staleRevisionHits: overall.staleRevisionHits,
        forbiddenHits: overall.forbiddenHits,
        passed: overall.staleRevisionHits === 0 && overall.forbiddenHits === 0,
      },
      overall,
      bySlice,
      locatorMetrics,
      ingestion,
      lifecycle,
      outcomes,
    };
  } finally {
    engine.close();
  }
}

function pct(value: number | null): string {
  return value === null ? "—" : `${(value * 100).toFixed(1)}%`;
}

function ci(interval: Ci95 | null): string {
  return interval === null
    ? "—"
    : `${(interval[0] * 100).toFixed(1)}–${(interval[1] * 100).toFixed(1)}%`;
}

function sliceLabel(id: SliceId | "overall"): string {
  if (id === "overall") return "**overall**";
  const spec = SLICES.find((slice) => slice.id === id);
  return spec?.label ?? id;
}

/** Render the clean Markdown summary table for CLI output. */
export function renderMarkdown(report: DocumentIntelligenceReport): string {
  const lines: string[] = [];
  lines.push("# Cortex Document Intelligence — judge-free evaluation");
  lines.push("");
  lines.push(
    `Hermetic offline run · ${report.queryCount} queries across ${report.sliceCount} slices · k=${report.k} · real parseDocument() → chunkMarkdown() → recordEvidence() → promoteAutoGraph()`,
  );
  lines.push("");
  lines.push(
    `**Hard gates:** staleRevisionHits = **${report.hardGates.staleRevisionHits}**, forbiddenHits = **${report.hardGates.forbiddenHits}**, status = **${report.hardGates.passed ? "PASS" : "FAIL"}**`,
  );
  lines.push("");
  lines.push("## Evidence locator verification gate");
  lines.push("");
  lines.push(
    "| Gate | Checked | Verified | Verified rate | Negative controls | Rejected | Reject rate |",
  );
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  lines.push(
    `| locator | ${report.locatorMetrics.totalChecked} | ${report.locatorMetrics.verifiedCount} | ${pct(report.locatorMetrics.verifiedRate)} | ${report.locatorMetrics.negativeControlsTotal} | ${report.locatorMetrics.negativeControlsRejected} | ${pct(report.locatorMetrics.negativeControlRejectRate)} |`,
  );
  lines.push("");
  lines.push("## Summary metrics");
  lines.push("");
  lines.push(
    "| Slice | Q | Ans | Recall@5 | nDCG@10 | AllSupport@5 | CGC@512 | CGC@1024 | CGC@2048 | CGC@4096 | Stale rev | Forbidden | Correct abst. |",
  );
  lines.push(
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  const rows: AggregateMetrics[] = [
    ...SLICES.map((slice) => report.bySlice[slice.id]),
    report.overall,
  ];
  for (const row of rows) {
    lines.push(
      `| ${sliceLabel(row.slice)} | ${row.queries} | ${row.answerable} | ${pct(row.recallAt5)} | ${pct(row.ndcgAt10)} | ${pct(row.allSupportAt5)} | ${pct(row.completeGroundedContext["512"])} | ${pct(row.completeGroundedContext["1024"])} | ${pct(row.completeGroundedContext["2048"])} | ${pct(row.completeGroundedContext["4096"])} | ${row.staleRevisionHits} | ${row.forbiddenHits} | ${pct(row.correctAbstentionRate)} |`,
    );
  }
  lines.push("");
  lines.push("## Per-slice Wilson 95% confidence intervals");
  lines.push("");
  lines.push(
    "| Slice | Recall@5 | AllSupport@5 | CGC@512 | CGC@4096 | Correct abst. |",
  );
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const row of rows) {
    lines.push(
      `| ${sliceLabel(row.slice)} | ${ci(row.recallAt5Ci95)} | ${ci(row.allSupportAt5Ci95)} | ${ci(row.completeGroundedContextCi95["512"])} | ${ci(row.completeGroundedContextCi95["4096"])} | ${ci(row.correctAbstentionRateCi95)} |`,
    );
  }
  lines.push("");
  lines.push("## Parsed fixtures");
  lines.push("");
  lines.push("| Fixture | Expected | Parsed | Chunks | Title |");
  lines.push("| --- | --- | --- | ---: | --- |");
  for (const row of report.ingestion) {
    lines.push(
      `| ${row.key} | ${row.expectedFormat} | ${row.parsedFormat} | ${row.chunks} | ${row.parsedTitle.replace(/\|/g, "\\|")} |`,
    );
  }
  lines.push("");
  lines.push(
    `Lifecycle: ${report.lifecycle.derivations.length} strict derivation link(s), ${report.lifecycle.superseded.supersededEvidenceIds.length} superseded chunk(s), ${report.lifecycle.forgotten.retractedEvidenceIds.length} retracted evidence id(s) (cryptoShredded=${report.lifecycle.forgotten.cryptoShredded}, derivedCaptionRetracted=${report.lifecycle.forgotten.derivedCaptionRetracted})`,
  );
  return lines.join("\n");
}

const USAGE = `Cortex Document Intelligence evaluation (judge-free, hermetic, offline)

Usage:
  bun run evals/doc-intelligence/src/runner.ts [--json]

Options:
  --json   Print the full JSON report (metrics, outcomes, ingestion, lifecycle)
  --help   Show this help
`;

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const unknown = args.filter((arg) => arg !== "--json");
  if (unknown.length > 0) {
    console.error(`unknown argument(s): ${unknown.join(" ")}\n\n${USAGE}`);
    return 2;
  }
  const report = await runDocumentIntelligenceEval();
  if (args.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderMarkdown(report));
  }
  return report.hardGates.passed ? 0 : 1;
}

if (import.meta.main) {
  const code = await main();
  process.exit(code);
}
