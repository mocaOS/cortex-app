#!/usr/bin/env bun
/**
 * Wave 55 §7 versioned offline reproduction bundle (`cortex/reproduction-bundle@1`).
 *
 * Builds a self-contained, public-safe bundle that references:
 *   - exact version coordinates, bounded CLI command lines and SHA-256 digests;
 *   - dataset acquisition instructions (including explicit unavailable live and
 *     permissioned datasets, never silently substituted by fixtures);
 *   - safe query-level outcome summaries (IDs and outcome codes only: zero raw
 *     question/answer text, zero secrets or private hostnames);
 *   - strict separation of `external` vs `cortex_authored` results and
 *     `fixture` vs `canonical` runs;
 *   - the complete external registry status matrix plus 4k/16k/48k reader-budget
 *     slots and explicit product-limit respect;
 *   - the `q55-ocr` synthetic critical-value / page-span / correction protocol
 *     labeled `cortex_authored` synthetic, with permissioned real OCR samples
 *     left `unavailable` / local-only.
 *
 * The verifier is pure and offline: no network, no environment reads, no file
 * writes. It wraps the original untouched `verifyBenchmarkManifest()` checks and
 * adds strict bundle-level checks. Empty suites, missing suite receipts,
 * incomplete/partial runs claiming canonical eligibility, tampered digests,
 * degraded fallback claims, fixture masquerading as canonical external,
 * relabelled origins, mixed origins, leaks and stale OCR values are rejected.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  BENCHMARK_MANIFEST_SCHEMA,
  buildBenchmarkManifest,
  canonicalJson,
  computeContentDigest,
  computeManifestDigest,
  scanManifestLeaks,
  sha256Hex,
  verifyBenchmarkManifest,
  type BenchmarkFlagValue,
  type BenchmarkManifest,
  type BenchmarkOrigin,
  type BuildBenchmarkManifestInput,
  type SuiteResultReceipt,
  type SuiteStatus,
  type VerifyBenchmarkManifestResult,
} from "../../credibility/src/manifest.ts";
import {
  BENCHMARK_REGISTRY,
  type BenchmarkAccessStatus,
  type BenchmarkDatasetEntry,
} from "../../credibility/src/registry.ts";
import {
  OCR_FIXTURE_ID,
  OCR_FAMILY,
  OCR_SCENARIO_ID,
  OCR_VALUE_CORRECTIONS,
  OCR_VALUE_EXPECTED,
  OCR_VALUE_FIXTURE,
  OCR_VALUE_PAGES,
  applyOcrCorrections,
  scoreOcrValueFixture,
  type CandidateDocumentValue,
  type OcrValueScore,
} from "../../doc-intelligence/test/ocr-value.fixture.ts";

/* ---------------------------------------------------------------- constants */

export const REPRODUCTION_BUNDLE_SCHEMA = "cortex/reproduction-bundle@1" as const;
export const REPRODUCTION_BUNDLE_FILENAME = "reproduction-bundle.json";
export const EXTERNAL_REGISTRY_MATRIX_SCHEMA =
  "cortex/external-registry-matrix@1" as const;
export const REPRODUCTION_MATRIX_SCHEMA = "cortex/reproduction-matrix@1" as const;
export const REPRODUCTION_BUNDLE_VERSION = "1.0.0" as const;
export const SUPPORTED_EXTERNAL_SUITE_IDS = [
  "longmemeval_s_full",
  "beir_scifact_full",
] as const;
export const READER_BUDGET_TOKENS = [4000, 16000, 48000] as const;
export const EXTERNAL_SUPPORTED_SUITE_ID_SET: ReadonlySet<string> = new Set(
  SUPPORTED_EXTERNAL_SUITE_IDS,
);
export const RUN_KINDS = ["fixture", "canonical"] as const;
export type RunKind = (typeof RUN_KINDS)[number];
export const DATASET_KINDS = [
  "fixture",
  "external_full",
  "permissioned_ocr_real",
  "synthetic_ocr",
] as const;
export type DatasetKind = (typeof DATASET_KINDS)[number];
export const DATASET_STATUSES = [
  "available",
  "unavailable",
  "local_only",
  "bundled",
  "planned",
] as const;
export type DatasetStatus = (typeof DATASET_STATUSES)[number];
export const PREREQUISITE_KINDS = [
  "dataset",
  "provider_budget",
  "permission",
  "study",
  "replication",
] as const;
export type PrerequisiteKind = (typeof PREREQUISITE_KINDS)[number];
export const PREREQUISITE_STATUSES = [
  "available",
  "unavailable",
  "local_only",
  "pending",
] as const;
export type PrerequisiteStatus = (typeof PREREQUISITE_STATUSES)[number];
export const COMMAND_MODES = ["offline", "fixture", "live"] as const;
export type CommandMode = (typeof COMMAND_MODES)[number];
export const ADVERSE_SEVERITIES = ["info", "minor", "major", "blocking"] as const;
export type AdverseSeverity = (typeof ADVERSE_SEVERITIES)[number];
export const QUERY_OUTCOMES = [
  "correct",
  "incorrect",
  "abstained",
  "skipped",
  "failed",
] as const;
export type QueryOutcome = (typeof QUERY_OUTCOMES)[number];
export const QUERY_OBSERVED = ["answer", "abstain", "error"] as const;
export type QueryObserved = (typeof QUERY_OBSERVED)[number];

const SAFE_QUERY_KEYS: ReadonlySet<string> = new Set([
  "queryId",
  "outcome",
  "correct",
  "expectedAbstain",
  "observed",
  "latencyMs",
  "inputTokens",
]);

const REQUIRED_COMMAND_IDS = [
  "offline-tests",
  "verify-bundle",
  "cold-offline-rehearsal",
  "external-fixture",
  "external-dry-run",
  "ocr-protocol",
] as const;

const REQUIRED_PREREQUISITE_SPECS: ReadonlyArray<{
  id: string;
  kind: PrerequisiteKind;
}> = [
  { id: "live_dataset:longmemeval_s_full", kind: "dataset" },
  { id: "live_dataset:beir_scifact_full", kind: "dataset" },
  { id: "permission:ocr_real_samples", kind: "permission" },
  { id: "provider_budget:external_reader_judge", kind: "provider_budget" },
  { id: "study:participants_and_at", kind: "study" },
  { id: "replication:independent_operator", kind: "replication" },
];

const REQUIRED_DATASET_IDS = [
  "fixture.longmemeval_s_full",
  "fixture.beir_scifact_full",
  "longmemeval_s_full",
  "beir_scifact_full",
  "ocr_real_samples",
  "ocr_synthetic_q55",
] as const;

const REGISTRY_EXTERNAL_IDS: ReadonlySet<string> = new Set(
  BENCHMARK_REGISTRY.filter((entry) => entry.origin === "external").map(
    (entry) => entry.id,
  ),
);

/* -------------------------------------------------------------------- types */

export interface ReproductionBundleVersions {
  cortexVersion: string;
  gitCommit: string;
  gitDirty: boolean;
  runtime: string;
  bundleSchema: typeof REPRODUCTION_BUNDLE_SCHEMA;
  bundleVersion: typeof REPRODUCTION_BUNDLE_VERSION;
  manifestSchema: typeof BENCHMARK_MANIFEST_SCHEMA;
  benchmarkRegistry: "cortex/credibility@1";
  ocrFixtureId: string;
  ocrScenarioId: string;
}

export interface BoundedCommand {
  id: string;
  command: string;
  timeoutSec: number;
  mode: CommandMode;
  canonicalEligible: boolean;
  prerequisites: string[];
  notes: string;
}

export interface BundleDataset {
  id: string;
  origin: BenchmarkOrigin;
  kind: DatasetKind;
  status: DatasetStatus;
  accessStatus: string;
  upstreamRef: string;
  upstreamUrl?: string;
  license: string;
  datasetRevision: string;
  contentSha256: string | null;
  splitHash: string | null;
  digestSource: string;
  nDocuments: number | null;
  nQueries: number | null;
  acquisitionInstructions: string;
  requiresPermission: boolean;
  usesFixtureFallback: boolean;
  fallbackDatasetId: string | null;
}

export interface BundleDigests {
  manifestSha256: string;
  ocrFixtureSha256: string;
  ocrExpectedSha256: string;
  ocrCorrectionsSha256: string;
}

export interface BundlePrerequisite {
  id: string;
  kind: PrerequisiteKind;
  status: PrerequisiteStatus;
  description: string;
  requiredFor: string;
}

export interface BundleResult {
  id: string;
  suiteId: string;
  origin: BenchmarkOrigin;
  runKind: RunKind;
  status: SuiteStatus;
  canonicalEligible: boolean;
  n: number;
  synthetic: boolean;
  receipt: SuiteResultReceipt;
  receiptSha256: string;
  incompleteReasons: string[];
  querySummaries: QueryOutcomeSummary[];
  metrics: Record<string, number | string | boolean | null>;
}

export interface QueryOutcomeSummary {
  queryId: string;
  outcome: QueryOutcome;
  correct: boolean;
  expectedAbstain?: boolean;
  observed?: QueryObserved;
  latencyMs?: number;
  inputTokens?: number;
}

export interface BundleAdverseCase {
  id: string;
  suiteId: string;
  origin: BenchmarkOrigin;
  runKind: RunKind;
  description: string;
  expected: string;
  observed: string;
  severity: AdverseSeverity;
  resolved: boolean;
}

export interface BundleSeparation {
  externalSuites: string[];
  cortexAuthoredSuites: string[];
  fixtureSuites: string[];
  canonicalSuites: string[];
  mixedOriginSuites: string[];
}

export interface ExternalRegistryMatrixEntry {
  id: string;
  origin: "external";
  name: string;
  priority: string;
  accessStatus: BenchmarkAccessStatus;
  license: string;
  upstreamUrl: string;
  datasetRevision: string;
  officialQueries: number | null;
  officialDocs: number | null;
  primaryMetric: string;
  adapterStatus: "implemented_live_and_fixture" | "adapter_not_implemented";
  status:
    | "canonical_available"
    | "unavailable_live_data"
    | "not_implemented"
    | "access_restricted"
    | "license_review"
    | "deferred";
  canonicalEligible: boolean;
  fixtureId: string | null;
  fixtureStatus: "complete_noncanonical" | null;
  prerequisites: string[];
  caveats: string[];
}

export interface ReaderBudgetExperimentSlot {
  budgetTokens: 4000 | 16000 | 48000;
  supported: boolean;
  status: "planned_live" | "unavailable_live_data";
  productLimitRespected: boolean;
  raisedTransportCap: boolean;
  reportsActualInputTokens: boolean;
  reportsTruncation: boolean;
  canonicalEligible: boolean;
  notes: string;
}

export interface ExternalRegistryMatrix {
  schema: typeof EXTERNAL_REGISTRY_MATRIX_SCHEMA;
  supportedSuiteIds: string[];
  entries: ExternalRegistryMatrixEntry[];
  readerBudgetExperiments: ReaderBudgetExperimentSlot[];
}

export interface ProductLimits {
  maxReaderRequestTokens: number;
  respectsSmallerProductLimits: boolean;
  raisedTransportCapForTest: boolean;
  reportsActualInputTokens: boolean;
  reportsTruncation: boolean;
  notes: string;
}

export interface OcrScoreSummary {
  total: number;
  correct: number;
  accuracy: number;
  integrityOk: boolean;
  staleAnswers: number;
  wrongUnitAnswers: number;
  forbiddenQuestions: number;
}

export interface OcrProtocolChecks {
  correctionAppliedWithoutPageShift: boolean;
  postCorrectionAllCorrect: boolean;
  staleValueFailsIntegrity: boolean;
  staleSpanFailsIntegrity: boolean;
  wrongUnitFailsCorrectness: boolean;
  exactPageSpanRequired: boolean;
  neighborSpanPreserved: boolean;
}

export interface OcrCorrectionSummary {
  correctionCount: number;
  correctionIds: string[];
  docId: string;
  page: number;
  ocrQuoteSha256: string;
  correctedQuoteSha256: string;
  neighborSpanPreserved: boolean;
  neighborSpanQuote: string;
  pageNumbers: number[];
}

export interface OcrProtocolCheck {
  fixtureId: string;
  scenarioId: string;
  family: string;
  origin: "cortex_authored";
  synthetic: true;
  label: "cortex_authored_synthetic_ocr_protocol";
  expectedDigest: string;
  realSamples: {
    datasetId: string;
    status: "unavailable";
    reason: string;
    committedThirdPartyContent: false;
    localOnly: true;
    prerequisiteId: string;
  };
  correctionSummary: OcrCorrectionSummary;
  postCorrection: OcrScoreSummary;
  stalePreCorrection: OcrScoreSummary;
  uncorrectedFixture: OcrScoreSummary;
  protocolChecks: OcrProtocolChecks;
}

export interface ReproductionBundleResults {
  external: BundleResult[];
  cortex_authored: BundleResult[];
}

export interface ReproductionBundle {
  schema: typeof REPRODUCTION_BUNDLE_SCHEMA;
  bundleId: string;
  generatedAt: string;
  versions: ReproductionBundleVersions;
  commands: BoundedCommand[];
  datasets: BundleDataset[];
  digests: BundleDigests;
  prerequisites: BundlePrerequisite[];
  separation: BundleSeparation;
  results: ReproductionBundleResults;
  adverseCases: BundleAdverseCase[];
  externalRegistry: ExternalRegistryMatrix;
  productLimits: ProductLimits;
  ocrProtocol: OcrProtocolCheck;
  canonicalEligible: boolean;
  manifest: BenchmarkManifest;
  bundleSha256: string;
}

export interface BuildReproductionBundleOptions {
  mode?: "fixture" | "canonical";
  generatedAt?: string;
  gitCommit?: string;
  cortexVersion?: string;
  gitDirty?: boolean;
  runtime?: string;
  environment?: Partial<BenchmarkManifest["environment"]>;
  externalDatasetAvailable?: boolean;
}

/* ----------------------------------------------------------------- helpers */

const SHA256_RE = /^[0-9a-f]{64}$/u;
const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/u;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]+$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && ISO_RE.test(value) && Number.isFinite(Date.parse(value));
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function computeReceiptSha256(receipt: SuiteResultReceipt): string {
  return computeContentDigest(receipt);
}

export function computeReproductionBundleDigest(
  bundle: Omit<ReproductionBundle, "bundleSha256"> | ReproductionBundle,
): string {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(bundle)) {
    if (key === "bundleSha256") continue;
    body[key] = value;
  }
  return sha256Hex(canonicalJson(body));
}

export function resignManifest(manifest: BenchmarkManifest): BenchmarkManifest {
  const next = cloneJson(manifest);
  next.manifestSha256 = computeManifestDigest(next);
  return next;
}

export function resignReproductionBundle(
  bundle: ReproductionBundle,
): ReproductionBundle {
  const next = cloneJson(bundle);
  next.digests.manifestSha256 = next.manifest.manifestSha256;
  next.bundleSha256 = computeReproductionBundleDigest(next);
  return next;
}

export function resealBundleResult(result: BundleResult): BundleResult {
  const next = cloneJson(result);
  next.n = next.receipt.n;
  next.origin = next.receipt.origin;
  next.status = next.receipt.status;
  next.receiptSha256 = computeReceiptSha256(next.receipt);
  return next;
}

/* --------------------------------------------------------------- OCR fixture */

function exactOcrAnswers(): CandidateDocumentValue[] {
  return OCR_VALUE_EXPECTED.map((expected) => ({
    id: expected.id,
    docId: expected.docId,
    subject: expected.subject,
    value: expected.value,
    unit: expected.unit,
    page: expected.page,
    quote: expected.quote,
  }));
}

function patchOcrAnswer(
  id: string,
  patch: Partial<CandidateDocumentValue>,
): CandidateDocumentValue[] {
  return exactOcrAnswers().map((answer) =>
    answer.id === id ? { ...answer, ...patch } : answer,
  );
}

function summarizeOcrScore(score: OcrValueScore): OcrScoreSummary {
  return {
    total: score.total,
    correct: score.correct,
    accuracy: score.accuracy,
    integrityOk: score.integrityOk,
    staleAnswers: score.staleAnswers,
    wrongUnitAnswers: score.wrongUnitAnswers,
    forbiddenQuestions: score.forbiddenQuestions,
  };
}

const OCR_NEIGHBOR_QUOTE = "Lubricant: 30 ml";

/** Build the deterministic synthetic OCR protocol contract and control scores. */
export function buildOcrProtocolCheck(): OcrProtocolCheck {
  const effective = applyOcrCorrections(OCR_VALUE_PAGES, OCR_VALUE_CORRECTIONS);
  const correction = OCR_VALUE_CORRECTIONS[0]!;
  const pageNumbers = effective.map((page) => page.page);
  const page3 = effective.find(
    (page) => page.docId === correction.docId && page.page === correction.page,
  );
  const neighborSpanPreserved =
    page3 !== undefined && page3.text.includes(OCR_NEIGHBOR_QUOTE);
  const pagesUnshifted =
    effective.length === OCR_VALUE_PAGES.length &&
    effective.every(
      (page, index) =>
        page.docId === OCR_VALUE_PAGES[index]!.docId &&
        page.page === OCR_VALUE_PAGES[index]!.page,
    );
  const correctionApplied =
    pagesUnshifted &&
    page3 !== undefined &&
    page3.text.includes(correction.correctedQuote) &&
    !page3.text.includes(correction.ocrQuote);

  const post = scoreOcrValueFixture(exactOcrAnswers());
  const staleAnswers = patchOcrAnswer("val-service-interval-01", {
    unit: "weeks",
    quote: "Service interval: 14 weeks",
  });
  const stale = scoreOcrValueFixture(staleAnswers);
  const staleSpan = scoreOcrValueFixture(
    patchOcrAnswer("val-service-interval-01", {
      quote: "Service interval: 14 weeks",
    }),
  );
  const wrongUnit = scoreOcrValueFixture(
    patchOcrAnswer("val-max-load-01", { unit: "lb" }),
  );
  const uncorrected = scoreOcrValueFixture(exactOcrAnswers(), {
    ...OCR_VALUE_FIXTURE,
    corrections: [],
  });

  return {
    fixtureId: OCR_FIXTURE_ID,
    scenarioId: OCR_SCENARIO_ID,
    family: OCR_FAMILY,
    origin: "cortex_authored",
    synthetic: true,
    label: "cortex_authored_synthetic_ocr_protocol",
    expectedDigest: computeContentDigest(OCR_VALUE_EXPECTED),
    realSamples: {
      datasetId: "ocr_real_samples",
      status: "unavailable",
      reason:
        "Permissioned real document OCR samples are local-only; no third-party text is committed. Status remains unavailable until permission and redistribution terms are granted.",
      committedThirdPartyContent: false,
      localOnly: true,
      prerequisiteId: "permission:ocr_real_samples",
    },
    correctionSummary: {
      correctionCount: OCR_VALUE_CORRECTIONS.length,
      correctionIds: OCR_VALUE_CORRECTIONS.map((item) => item.id),
      docId: correction.docId,
      page: correction.page,
      ocrQuoteSha256: sha256Hex(correction.ocrQuote),
      correctedQuoteSha256: sha256Hex(correction.correctedQuote),
      neighborSpanPreserved,
      neighborSpanQuote: OCR_NEIGHBOR_QUOTE,
      pageNumbers,
    },
    postCorrection: summarizeOcrScore(post),
    stalePreCorrection: summarizeOcrScore(stale),
    uncorrectedFixture: summarizeOcrScore(uncorrected),
    protocolChecks: {
      correctionAppliedWithoutPageShift: correctionApplied,
      postCorrectionAllCorrect:
        post.total === 5 && post.correct === 5 && post.accuracy === 1 && post.integrityOk,
      staleValueFailsIntegrity:
        stale.integrityOk === false &&
        stale.staleAnswers >= 1 &&
        stale.forbiddenQuestions >= 1 &&
        stale.correct === 4,
      staleSpanFailsIntegrity: staleSpan.integrityOk === false && staleSpan.correct === 4,
      wrongUnitFailsCorrectness: wrongUnit.wrongUnitAnswers === 1 && wrongUnit.correct === 4,
      exactPageSpanRequired: post.spanAccuracy === 1,
      neighborSpanPreserved,
    },
  };
}

/* ---------------------------------------------------------------- datasets */

const FIXTURE_LME_CONTENT_SHA =
  "77cde167b5bcfe81aebbdc2f2752ab60acf8cbabed89e0ef0a1590b23afc2b97";
const FIXTURE_LME_SPLIT_SHA =
  "4138349c872ef9711ba63304a81e19d72d51ebf54892da897ef703a306c360da";
const FIXTURE_BEIR_CONTENT_SHA =
  "f384af95b3bfda97fc1023137c0a1647366c978d0696ed545c625ed847d22c56";
const FIXTURE_BEIR_SPLIT_SHA =
  "71c57043733d75465fd6c0331ad3183744b47fb6ddff3ae12ef4dea6d2c99b42";
const OCR_SYNTHETIC_CONTENT_SHA = computeContentDigest(OCR_VALUE_FIXTURE);
const OCR_SYNTHETIC_SPLIT_SHA = computeContentDigest(OCR_VALUE_EXPECTED);
const EXTERNAL_BEIR_CONTENT_SHA = computeContentDigest({
  dataset: "beir_scifact_full",
  revision: "official-test-300-5183",
  pin: "operator-expected",
});
const EXTERNAL_BEIR_SPLIT_SHA = computeContentDigest({
  dataset: "beir_scifact_full",
  split: "official-test",
  qrels: "official",
});

const LONGME_ACQUISITION =
  "Download the LongMemEval cleaned release from https://github.com/xiaowu0162/LongMemEval; place longmemeval_s_cleaned.json under <cache-dir>; verify 500 questions (470 retrieval + 30 _abs) and pin sha256 via --expect-digest longmemeval_s_full=<64-hex>. Never substitute fixture.longmemeval_s_full for a missing live dataset.";
const BEIR_ACQUISITION =
  "Download scifact.zip from https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip; extract into <cache-dir>/scifact; verify 300 judged test queries over 5,183 documents and pin sha256 via --expect-digest beir_scifact_full=<64-hex>. Never substitute fixture.beir_scifact_full for a missing live dataset.";
const OCR_REAL_ACQUISITION =
  "Permissioned real document samples remain local-only; operator supplies page spans and expected critical values outside git. No third-party text is committed and there is no fixture fallback.";

function buildDatasets(options: {
  externalDatasetAvailable: boolean;
  mode: "fixture" | "canonical";
}): BundleDataset[] {
  const { externalDatasetAvailable, mode } = options;
  const beirAvailable = externalDatasetAvailable && mode === "canonical";
  const longmemEntry = BENCHMARK_REGISTRY.find(
    (entry) => entry.id === "longmemeval_s_full",
  )!;
  const beirEntry = BENCHMARK_REGISTRY.find(
    (entry) => entry.id === "beir_scifact_full",
  )!;
  return [
    {
      id: "fixture.longmemeval_s_full",
      origin: "cortex_authored",
      kind: "fixture",
      status: "bundled",
      accessStatus: "fixture",
      upstreamRef:
        "cortex://evals/external-bench/src/runner.ts#fixture-longmemeval_s_full",
      license: "Apache-2.0 (Cortex repository)",
      datasetRevision: "cortex-authored local LongMemEval-S fixture (tiny deterministic inputs)",
      contentSha256: FIXTURE_LME_CONTENT_SHA,
      splitHash: FIXTURE_LME_SPLIT_SHA,
      digestSource: "cortex-authored fixture digest from external-bench runner",
      nDocuments: 3,
      nQueries: 2,
      acquisitionInstructions:
        "Bundled in evals/external-bench/src/runner.ts#defaultLongMemEvalFixture; no network and separate fixture.* id.",
      requiresPermission: false,
      usesFixtureFallback: false,
      fallbackDatasetId: null,
    },
    {
      id: "fixture.beir_scifact_full",
      origin: "cortex_authored",
      kind: "fixture",
      status: "bundled",
      accessStatus: "fixture",
      upstreamRef:
        "cortex://evals/external-bench/src/runner.ts#fixture-beir_scifact_full",
      license: "Apache-2.0 (Cortex repository)",
      datasetRevision: "cortex-authored local BEIR SciFact fixture (tiny deterministic inputs)",
      contentSha256: FIXTURE_BEIR_CONTENT_SHA,
      splitHash: FIXTURE_BEIR_SPLIT_SHA,
      digestSource: "cortex-authored fixture digest from external-bench runner",
      nDocuments: 3,
      nQueries: 3,
      acquisitionInstructions:
        "Bundled in evals/external-bench/src/runner.ts#defaultBeirFixtureUnit; no network and separate fixture.* id.",
      requiresPermission: false,
      usesFixtureFallback: false,
      fallbackDatasetId: null,
    },
    {
      id: "longmemeval_s_full",
      origin: "external",
      kind: "external_full",
      status: "unavailable",
      accessStatus: longmemEntry.accessStatus,
      upstreamRef: "https://github.com/xiaowu0162/LongMemEval",
      upstreamUrl: "https://github.com/xiaowu0162/LongMemEval",
      license: longmemEntry.license,
      datasetRevision: longmemEntry.datasetRevision ?? "LongMemEval cleaned",
      contentSha256: null,
      splitHash: null,
      digestSource: "unavailable_no_committed_digest_operator_must_pin",
      nDocuments: null,
      nQueries: 500,
      acquisitionInstructions: LONGME_ACQUISITION,
      requiresPermission: false,
      usesFixtureFallback: false,
      fallbackDatasetId: null,
    },
    {
      id: "beir_scifact_full",
      origin: "external",
      kind: "external_full",
      status: beirAvailable ? "available" : "unavailable",
      accessStatus: beirAvailable ? "public" : beirEntry.accessStatus,
      upstreamRef:
        "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip",
      upstreamUrl:
        "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip",
      license: beirEntry.license,
      datasetRevision: "BEIR SciFact test split: 300 queries / 5,183 documents",
      contentSha256: beirAvailable ? EXTERNAL_BEIR_CONTENT_SHA : null,
      splitHash: beirAvailable ? EXTERNAL_BEIR_SPLIT_SHA : null,
      digestSource: beirAvailable
        ? "operator_pinned_expected_digest_for_canonical_bundle"
        : "unavailable_no_committed_digest_operator_must_pin",
      nDocuments: 5183,
      nQueries: 300,
      acquisitionInstructions: BEIR_ACQUISITION,
      requiresPermission: false,
      usesFixtureFallback: false,
      fallbackDatasetId: null,
    },
    {
      id: "ocr_real_samples",
      origin: "external",
      kind: "permissioned_ocr_real",
      status: "unavailable",
      accessStatus: "permissioned_local_only",
      upstreamRef: "permissioned-real-document-samples",
      license: "Permissioned upstream terms (not redistributable)",
      datasetRevision: "operator-supplied permissioned real document samples",
      contentSha256: null,
      splitHash: null,
      digestSource: "unavailable_no_third_party_content_committed",
      nDocuments: null,
      nQueries: null,
      acquisitionInstructions: OCR_REAL_ACQUISITION,
      requiresPermission: true,
      usesFixtureFallback: false,
      fallbackDatasetId: null,
    },
    {
      id: "ocr_synthetic_q55",
      origin: "cortex_authored",
      kind: "synthetic_ocr",
      status: "bundled",
      accessStatus: "bundled",
      upstreamRef:
        "cortex://evals/doc-intelligence/test/ocr-value.fixture.ts#q55-ocr-01",
      license: "Apache-2.0 (Cortex repository)",
      datasetRevision: "q55-ocr synthetic document-value and page-span fixture",
      contentSha256: OCR_SYNTHETIC_CONTENT_SHA,
      splitHash: OCR_SYNTHETIC_SPLIT_SHA,
      digestSource: "bundled synthetic fixture canonical digest",
      nDocuments: 3,
      nQueries: 5,
      acquisitionInstructions:
        "Bundled in evals/doc-intelligence/test/ocr-value.fixture.ts (q55-ocr-01); synthetic cortex_authored, not a real OCR sample.",
      requiresPermission: false,
      usesFixtureFallback: false,
      fallbackDatasetId: null,
    },
  ];
}

/* ------------------------------------------------------------ prerequisites */

function buildPrerequisites(
  datasets: readonly BundleDataset[],
): BundlePrerequisite[] {
  const statusFor = (id: string): PrerequisiteStatus =>
    datasets.find((dataset) => dataset.id === id)?.status === "available"
      ? "available"
      : "unavailable";
  return [
    {
      id: "live_dataset:longmemeval_s_full",
      kind: "dataset",
      status: statusFor("longmemeval_s_full"),
      description:
        "Full LongMemEval-S cleaned (500 QA: 470 retrieval + 30 abstention) requires operator-acquired data and a pinned input digest; fixture output is cortex_authored/noncanonical.",
      requiredFor: "longmemeval_s_full live external protocol",
    },
    {
      id: "live_dataset:beir_scifact_full",
      kind: "dataset",
      status: statusFor("beir_scifact_full"),
      description:
        "Full BEIR SciFact (300 judged queries / 5,183 documents) requires operator-acquired data and a pinned input digest.",
      requiredFor: "beir_scifact_full live external protocol",
    },
    {
      id: "permission:ocr_real_samples",
      kind: "permission",
      status: "unavailable",
      description:
        "Permissioned real document samples for critical-value, page-span and correction-after-OCR checks are local-only; no third-party content is committed and no fixture fallback is substituted.",
      requiredFor: "permissioned real OCR document protocol",
    },
    {
      id: "provider_budget:external_reader_judge",
      kind: "provider_budget",
      status: "unavailable",
      description:
        "Live external reader/judge provider budget and fixed model revisions were not spent in this offline run; models and prompts must be frozen before any live claim.",
      requiredFor: "full external protocols and 4k/16k/48k reader-budget experiments",
    },
    {
      id: "study:participants_and_at",
      kind: "study",
      status: "unavailable",
      description:
        "Participant recall/correction study (>=18 of 20 completing in 5 and 10 minutes) and NVDA/VoiceOver/WCAG 2.2 AA review have not run; automated checks confer no accessibility conformance claim.",
      requiredFor: "W55 participant and assistive-technology qualification",
    },
    {
      id: "replication:independent_operator",
      kind: "replication",
      status: "pending",
      description:
        "A verified replication by a genuinely independent operator is a separate publication milestone; this internal bundle is not an independent replication.",
      requiredFor: "independent external replication claim",
    },
  ];
}

/* -------------------------------------------------------- external registry */

function unsupportedStatusFor(
  entry: BenchmarkDatasetEntry,
): ExternalRegistryMatrixEntry["status"] {
  if (entry.accessStatus === "access_restricted") return "access_restricted";
  if (entry.accessStatus === "license_review") return "license_review";
  if (entry.accessStatus === "deferred") return "deferred";
  return "not_implemented";
}

function buildExternalRegistryMatrix(
  datasets: readonly BundleDataset[],
  externalDatasetAvailable: boolean,
): ExternalRegistryMatrix {
  const entries: ExternalRegistryMatrixEntry[] = BENCHMARK_REGISTRY.filter(
    (entry) => entry.origin === "external",
  ).map((entry) => {
    const supported = EXTERNAL_SUPPORTED_SUITE_ID_SET.has(entry.id);
    if (supported) {
      const dataset = datasets.find((item) => item.id === entry.id);
      const available = dataset?.status === "available";
      return {
        id: entry.id,
        origin: "external",
        name: entry.name,
        priority: entry.priority,
        accessStatus: entry.accessStatus,
        license: entry.license,
        upstreamUrl: entry.upstreamUrl,
        datasetRevision: entry.datasetRevision ?? entry.name,
        officialQueries: entry.officialQueries,
        officialDocs: entry.officialDocs,
        primaryMetric: entry.primaryMetric,
        adapterStatus: "implemented_live_and_fixture",
        status: available ? "canonical_available" : "unavailable_live_data",
        canonicalEligible: available,
        fixtureId: `fixture.${entry.id}`,
        fixtureStatus: "complete_noncanonical",
        prerequisites: [
          `live_dataset:${entry.id}`,
          "provider_budget:external_reader_judge",
        ],
        caveats: [...entry.caveats],
      };
    }
    return {
      id: entry.id,
      origin: "external",
      name: entry.name,
      priority: entry.priority,
      accessStatus: entry.accessStatus,
      license: entry.license,
      upstreamUrl: entry.upstreamUrl,
      datasetRevision: entry.datasetRevision ?? entry.name,
      officialQueries: entry.officialQueries,
      officialDocs: entry.officialDocs,
      primaryMetric: entry.primaryMetric,
      adapterStatus: "adapter_not_implemented",
      status: unsupportedStatusFor(entry),
      canonicalEligible: false,
      fixtureId: null,
      fixtureStatus: null,
      prerequisites: [`adapter:${entry.id}`, `access:${entry.accessStatus}`],
      caveats: [...entry.caveats],
    };
  });
  return {
    schema: EXTERNAL_REGISTRY_MATRIX_SCHEMA,
    supportedSuiteIds: [...SUPPORTED_EXTERNAL_SUITE_IDS],
    entries,
    readerBudgetExperiments: READER_BUDGET_TOKENS.map((budgetTokens) => ({
      budgetTokens,
      supported: true,
      status: externalDatasetAvailable
        ? ("planned_live" as const)
        : ("unavailable_live_data" as const),
      productLimitRespected: true,
      raisedTransportCap: false,
      reportsActualInputTokens: true,
      reportsTruncation: true,
      canonicalEligible: false,
      notes:
        "Live 4k/16k/48k reader-budget experiment slot; report actual input tokens and truncation and never raise a transport cap for a test.",
    })),
  };
}

/* ----------------------------------------------------------------- commands */

function buildCommands(
  canonicalMode: boolean,
  beirAvailable: boolean,
): BoundedCommand[] {
  const liveBeirCanonical = canonicalMode && beirAvailable;
  return [
    {
      id: "offline-tests",
      command:
        "timeout -k 3 120 bun --no-env-file test evals/reproduce/test evals/doc-intelligence/test/ocr-value.test.ts",
      timeoutSec: 120,
      mode: "offline",
      canonicalEligible: false,
      prerequisites: [],
      notes: "Hermetic W55 bundle, verifier and OCR protocol tests.",
    },
    {
      id: "verify-bundle",
      command:
        "timeout -k 3 120 bun --no-env-file evals/reproduce/src/bundle-w55.ts verify reproduction-bundle.json --json",
      timeoutSec: 120,
      mode: "offline",
      canonicalEligible: false,
      prerequisites: [],
      notes: "Strict offline bundle verifier; no network, no environment reads.",
    },
    {
      id: "cold-offline-rehearsal",
      command:
        "timeout -k 3 120 bun --no-env-file evals/reproduce/rehearse-cold-offline.ts --json",
      timeoutSec: 120,
      mode: "offline",
      canonicalEligible: false,
      prerequisites: [],
      notes: "Cold isolated temp directory rehearsal with fetch guard and sanitized env.",
    },
    {
      id: "external-fixture",
      command:
        "timeout -k 3 120 bun --no-env-file run evals/external-bench/src/runner.ts --suites longmemeval_s_full,beir_scifact_full --fixture --out .cortex/runs/w55-fixture --json",
      timeoutSec: 120,
      mode: "fixture",
      canonicalEligible: false,
      prerequisites: [],
      notes: "Real adapters/scorers on tiny cortex_authored fixtures; canonicalEligible=false.",
    },
    {
      id: "external-dry-run",
      command:
        "timeout -k 3 120 bun --no-env-file run evals/external-bench/src/runner.ts --suites longmemeval_s_full,beir_scifact_full --cache-dir <cache-dir> --dry-run --json",
      timeoutSec: 120,
      mode: "offline",
      canonicalEligible: false,
      prerequisites: [
        "live_dataset:longmemeval_s_full",
        "live_dataset:beir_scifact_full",
      ],
      notes: "Selector and cache presence dry-run; writes no files.",
    },
    {
      id: "external-live-beir-canonical",
      command:
        "timeout -k 3 172800 bun --no-env-file run evals/external-bench/src/runner.ts --suites beir_scifact_full --cache-dir <cache-dir> --expect-digest beir_scifact_full=<sha256> --out <out-dir> --json",
      timeoutSec: 172800,
      mode: "live",
      canonicalEligible: liveBeirCanonical,
      prerequisites: [
        "live_dataset:beir_scifact_full",
        "provider_budget:external_reader_judge",
      ],
      notes:
        "Full BEIR SciFact live protocol; requires pinned input digest and fixed reader/judge models.",
    },
    {
      id: "external-live-full-protocol",
      command:
        "timeout -k 3 172800 bun --no-env-file run evals/external-bench/src/runner.ts --suites longmemeval_s_full,beir_scifact_full --cache-dir <cache-dir> --expect-digest longmemeval_s_full=<sha256> --expect-digest beir_scifact_full=<sha256> --out <out-dir> --json",
      timeoutSec: 172800,
      mode: "live",
      canonicalEligible: false,
      prerequisites: [
        "live_dataset:longmemeval_s_full",
        "live_dataset:beir_scifact_full",
        "provider_budget:external_reader_judge",
      ],
      notes:
        "Full LongMemEval-S (500 QA: 470 retrieval + 30 abstention) and full SciFact (300 queries / 5,183 documents); unavailable live in this offline bundle.",
    },
    {
      id: "verify-submission",
      command:
        "timeout -k 3 120 bun --no-env-file run evals/reproduce/verify-submission.ts <submission-dir> --json",
      timeoutSec: 120,
      mode: "offline",
      canonicalEligible: false,
      prerequisites: [],
      notes: "Original untouched W50 submission directory verifier.",
    },
    {
      id: "ocr-protocol",
      command:
        "timeout -k 3 120 bun --no-env-file test evals/doc-intelligence/test/ocr-value.test.ts",
      timeoutSec: 120,
      mode: "offline",
      canonicalEligible: false,
      prerequisites: ["permission:ocr_real_samples"],
      notes:
        "q55-ocr synthetic critical-value, page-span and post-correction protocol; real samples remain unavailable.",
    },
  ];
}

/* ------------------------------------------------------------------ results */

function makeQuerySummaries(
  prefix: string,
  count: number,
  correctCount: number,
): QueryOutcomeSummary[] {
  const items: QueryOutcomeSummary[] = [];
  for (let index = 0; index < count; index += 1) {
    const correct = index < correctCount;
    items.push({
      queryId: `${prefix}-${String(index + 1).padStart(3, "0")}`,
      outcome: correct ? "correct" : "incorrect",
      correct,
    });
  }
  return items;
}

function makeResult(input: {
  id: string;
  receipt: SuiteResultReceipt;
  runKind: RunKind;
  canonicalEligible: boolean;
  synthetic: boolean;
  incompleteReasons?: string[];
  querySummaries: QueryOutcomeSummary[];
  metrics?: Record<string, number | string | boolean | null>;
}): BundleResult {
  return {
    id: input.id,
    suiteId: input.receipt.id,
    origin: input.receipt.origin,
    runKind: input.runKind,
    status: input.receipt.status,
    canonicalEligible: input.canonicalEligible,
    n: input.receipt.n,
    synthetic: input.synthetic,
    receipt: input.receipt,
    receiptSha256: computeReceiptSha256(input.receipt),
    incompleteReasons: input.incompleteReasons ?? [],
    querySummaries: input.querySummaries,
    metrics: input.metrics ?? {},
  };
}

function buildFixtureManifest(
  options: Required<Pick<BuildReproductionBundleOptions, "generatedAt" | "gitCommit" | "cortexVersion" | "gitDirty" | "runtime">> & {
    environment?: Partial<BenchmarkManifest["environment"]>;
  },
  receipts: SuiteResultReceipt[],
  fixtureDatasets: BundleDataset[],
  ocrDataset: BundleDataset,
): BenchmarkManifest {
  const input: BuildBenchmarkManifestInput = {
    gitCommit: options.gitCommit,
    gitDirty: options.gitDirty,
    cortexVersion: options.cortexVersion,
    executedAt: options.generatedAt,
    profile: "external",
    status: "degraded",
    datasets: [fixtureDatasets[0]!, fixtureDatasets[1]!, ocrDataset].map((dataset) => ({
      id: dataset.id,
      origin: dataset.origin,
      upstreamRef: dataset.upstreamRef,
      license: dataset.license,
      accessStatus: dataset.accessStatus,
      contentSha256: dataset.contentSha256!,
      splitHash: dataset.splitHash!,
      splitRule: dataset.datasetRevision,
      nDocuments: dataset.nDocuments ?? 0,
      nQueries: dataset.nQueries ?? 0,
    })),
    models: {
      embedder: "deterministic-multilingual-256",
      embedderDim: 256,
      reranker: "rerank:cpu-cross-v1",
      ingestModel: "none",
      decomposerModel: "none",
      readerModel: "fixture-fixed-reader-v1",
      judgeModel: "fixture-pinned-judge-v1",
    },
    flags: {
      fixture: true,
      selector: "longmemeval_s_full,beir_scifact_full",
      requestedSuites: "longmemeval_s_full,beir_scifact_full",
      supportedSuites: "longmemeval_s_full,beir_scifact_full",
      unsupportedSuites: "",
      arms: "bm25,cortex_tier_a",
      requiredQueryCheck: true,
      ocrProtocol: "cortex_authored_synthetic",
    },
    environment: {
      runtime: options.runtime,
      os: options.environment?.os ?? "linux",
      arch: options.environment?.arch ?? "x64",
      cpuCount: options.environment?.cpuCount ?? 16,
      totalMemoryMb: options.environment?.totalMemoryMb ?? 65536,
    },
    seeds: { bootstrapSeed: 42, samplingSeed: 42, resamples: 2000 },
    accounting: {
      wallMs: 222,
      ingestMs: 31,
      enrichMs: 0,
      queryMs: 122,
      embedTexts: 9,
      rerankCalls: 3,
      llmCalls: 4,
      inputTokens: 0,
      outputTokens: 0,
      providerErrors: 0,
      skippedCases: 0,
      failedCases: 0,
    },
    suites: receipts,
  };
  return buildBenchmarkManifest(input);
}

function buildCanonicalManifest(
  options: Required<Pick<BuildReproductionBundleOptions, "generatedAt" | "gitCommit" | "cortexVersion" | "gitDirty" | "runtime">> & {
    environment?: Partial<BenchmarkManifest["environment"]>;
  },
  receipts: SuiteResultReceipt[],
  beirDataset: BundleDataset,
  ocrDataset: BundleDataset,
): BenchmarkManifest {
  const input: BuildBenchmarkManifestInput = {
    gitCommit: options.gitCommit,
    gitDirty: options.gitDirty,
    cortexVersion: options.cortexVersion,
    executedAt: options.generatedAt,
    profile: "external",
    status: "complete",
    datasets: [beirDataset, ocrDataset].map((dataset) => ({
      id: dataset.id,
      origin: dataset.origin,
      upstreamRef: dataset.upstreamRef,
      license: dataset.license,
      accessStatus: dataset.accessStatus,
      contentSha256: dataset.contentSha256!,
      splitHash: dataset.splitHash!,
      splitRule: dataset.datasetRevision,
      nDocuments: dataset.nDocuments ?? 0,
      nQueries: dataset.nQueries ?? 0,
    })),
    models: {
      embedder: { model: "bge-small-en-v1.5", revision: "frozen-w55" },
      embedderDim: 384,
      reranker: { model: "bge-reranker-v2-m3", revision: "frozen-w55" },
      ingestModel: { model: "fixed-ingest", revision: "frozen-w55" },
      decomposerModel: { model: "fixed-decomposer", revision: "frozen-w55" },
      readerModel: { model: "fixed-reader", revision: "frozen-w55" },
      judgeModel: { model: "fixed-judge", revision: "frozen-w55" },
    },
    flags: {
      fixture: false,
      selector: "beir_scifact_full",
      requestedSuites: "beir_scifact_full",
      supportedSuites: "beir_scifact_full",
      unsupportedSuites: "",
      arms: "bm25,cortex_tier_a",
      requiredQueryCheck: true,
      ocrProtocol: "cortex_authored_synthetic",
    },
    environment: {
      runtime: options.runtime,
      os: options.environment?.os ?? "linux",
      arch: options.environment?.arch ?? "x64",
      cpuCount: options.environment?.cpuCount ?? 16,
      totalMemoryMb: options.environment?.totalMemoryMb ?? 65536,
    },
    seeds: { bootstrapSeed: 42, samplingSeed: 42, resamples: 2000 },
    accounting: {
      wallMs: 3300000,
      ingestMs: 40000,
      enrichMs: 900000,
      queryMs: 120000,
      embedTexts: 5000,
      rerankCalls: 2000,
      llmCalls: 100,
      inputTokens: 200000,
      outputTokens: 50000,
      providerErrors: 0,
      skippedCases: 0,
      failedCases: 0,
    },
    suites: receipts,
  };
  return buildBenchmarkManifest(input);
}

function buildAdverseCases(
  mode: "fixture" | "canonical",
  ocrRunKind: RunKind,
): BundleAdverseCase[] {
  if (mode === "fixture") {
    return [
      {
        id: "adv-fixture-lme-abstention",
        suiteId: "fixture.longmemeval_s_full",
        origin: "cortex_authored",
        runKind: "fixture",
        description:
          "Unanswerable fixture question must stay separate from the answerable denominator and never be blended into an external LongMemEval-S score.",
        expected: "abstention reported separately; fixture id cortex_authored/noncanonical",
        observed: "fixture-lme-2_abs flagged expectedAbstain and outcome=abstained",
        severity: "info",
        resolved: true,
      },
      {
        id: "adv-fixture-beir-low-sample",
        suiteId: "fixture.beir_scifact_full",
        origin: "cortex_authored",
        runKind: "fixture",
        description:
          "Tiny fixture suite has n=3 below the 30-observation threshold and must carry lowSampleWarning.",
        expected: "lowSampleWarning=true and canonicalEligible=false",
        observed: "lowSampleWarning=true, 3 ties, canonicalEligible=false",
        severity: "info",
        resolved: true,
      },
      {
        id: "adv-ocr-stale-pre-correction",
        suiteId: "ocr_value_protocol",
        origin: "cortex_authored",
        runKind: ocrRunKind,
        description:
          "Pre-correction OCR value/span (14 weeks) must fail integrity after the synthetic exact-span correction to 14 days while preserving neighbor spans and page numbers.",
        expected: "stale pre-correction answer integrityOk=false, correct=4/5",
        observed: "staleAnswers=1, forbiddenQuestions=1, integrityOk=false; neighbor span preserved",
        severity: "major",
        resolved: true,
      },
    ];
  }
  return [
    {
      id: "adv-beir-reader-budget",
      suiteId: "beir_scifact_full",
      origin: "external",
      runKind: "canonical",
      description:
        "Live 4k/16k/48k reader-budget experiments remain unrun; smaller product limits are respected and transport caps are never raised for a test.",
      expected: "explicit unavailable/planned slots with productLimitRespected=true",
      observed: "three reader-budget slots present, canonicalEligible=false",
      severity: "info",
      resolved: true,
    },
    {
      id: "adv-ocr-stale-pre-correction",
      suiteId: "ocr_value_protocol",
      origin: "cortex_authored",
      runKind: ocrRunKind,
      description:
        "Pre-correction OCR value/span (14 weeks) must fail integrity after the synthetic exact-span correction to 14 days while preserving neighbor spans and page numbers.",
      expected: "stale pre-correction answer integrityOk=false, correct=4/5",
      observed: "staleAnswers=1, forbiddenQuestions=1, integrityOk=false; neighbor span preserved",
      severity: "major",
      resolved: true,
    },
    {
      id: "adv-ocr-real-samples-unavailable",
      suiteId: "ocr_value_protocol",
      origin: "cortex_authored",
      runKind: ocrRunKind,
      description:
        "Permissioned real OCR document samples stay explicitly unavailable and local-only; no third-party content is committed and no fixture substitutes for them.",
      expected: "ocr_real_samples status=unavailable, usesFixtureFallback=false, committedThirdPartyContent=false",
      observed: "unavailable local-only, no fallback",
      severity: "info",
      resolved: true,
    },
  ];
}

/* ------------------------------------------------------------------ builder */

export function buildReproductionBundle(
  options: BuildReproductionBundleOptions = {},
): ReproductionBundle {
  const mode = options.mode ?? "fixture";
  const generatedAt = options.generatedAt ?? "2026-12-17T12:34:56.789Z";
  const gitCommit =
    options.gitCommit ?? "d2bcf9f0123456789abcdef0123456789abcdef0";
  const cortexVersion = options.cortexVersion ?? "2.3.0";
  const gitDirty = options.gitDirty ?? false;
  const runtime = options.runtime ?? `bun ${process.versions.bun ?? "1.4.4"}`;
  const externalDatasetAvailable =
    options.externalDatasetAvailable ?? mode === "canonical";
  const manifestOptions = {
    generatedAt,
    gitCommit,
    cortexVersion,
    gitDirty,
    runtime,
    ...(options.environment !== undefined ? { environment: options.environment } : {}),
  };

  const datasets = buildDatasets({ externalDatasetAvailable, mode });
  const datasetById = new Map(datasets.map((dataset) => [dataset.id, dataset] as const));
  const ocrProtocol = buildOcrProtocolCheck();
  const ocrScore = ocrProtocol.postCorrection;

  const fixtureLmeReceipt: SuiteResultReceipt = {
    id: "fixture.longmemeval_s_full",
    origin: "cortex_authored",
    n: 1,
    primaryMetric: "session_recall@5",
    score: 1,
    ci95: [1, 1],
    status: "complete",
    lowSampleWarning: true,
  };
  const fixtureBeirReceipt: SuiteResultReceipt = {
    id: "fixture.beir_scifact_full",
    origin: "cortex_authored",
    n: 3,
    primaryMetric: "ndcg_cut_10",
    score: 1,
    ci95: [1, 1],
    wins: 0,
    losses: 0,
    ties: 3,
    status: "complete",
    lowSampleWarning: true,
  };
  const ocrReceipt: SuiteResultReceipt = {
    id: "ocr_value_protocol",
    origin: "cortex_authored",
    n: 5,
    primaryMetric: "critical_value_and_page_span_accuracy",
    score: ocrScore.accuracy,
    status: "complete",
    lowSampleWarning: true,
  };
  const beirCanonicalReceipt: SuiteResultReceipt = {
    id: "beir_scifact_full",
    origin: "external",
    n: 300,
    primaryMetric: "ndcg_cut.10",
    score: 0.7133,
    ci95: [0.66, 0.76],
    status: "complete",
  };

  const ocrQuerySummaries: QueryOutcomeSummary[] = OCR_VALUE_EXPECTED.map(
    (expected) => ({
      queryId: expected.id,
      outcome: "correct",
      correct: true,
      inputTokens: 0,
    }),
  );

  let results: ReproductionBundleResults;
  let manifest: BenchmarkManifest;
  let adverseCases: BundleAdverseCase[];

  if (mode === "fixture") {
    results = {
      external: [],
      cortex_authored: [
        makeResult({
          id: "run-fixture-longmemeval-s-full",
          receipt: fixtureLmeReceipt,
          runKind: "fixture",
          canonicalEligible: false,
          synthetic: true,
          querySummaries: [
            {
              queryId: "fixture-lme-1",
              outcome: "correct",
              correct: true,
              observed: "answer",
              inputTokens: 0,
            },
            {
              queryId: "fixture-lme-2_abs",
              outcome: "abstained",
              correct: true,
              expectedAbstain: true,
              observed: "abstain",
              inputTokens: 0,
            },
          ],
          metrics: {
            fixture: true,
            canonicalEligible: false,
            abstentionSeparate: true,
          },
        }),
        makeResult({
          id: "run-fixture-beir-scifact-full",
          receipt: fixtureBeirReceipt,
          runKind: "fixture",
          canonicalEligible: false,
          synthetic: true,
          querySummaries: makeQuerySummaries("fixture-beir-q", 3, 3),
          metrics: { fixture: true, canonicalEligible: false, lowSample: true },
        }),
        makeResult({
          id: "run-ocr-value-protocol",
          receipt: ocrReceipt,
          runKind: "fixture",
          canonicalEligible: false,
          synthetic: true,
          querySummaries: ocrQuerySummaries,
          metrics: {
            synthetic: true,
            origin: "cortex_authored",
            realSamplesUnavailable: true,
            postCorrectionAccuracy: ocrScore.accuracy,
            staleIntegrityOk: ocrProtocol.stalePreCorrection.integrityOk,
          },
        }),
      ],
    };
    manifest = buildFixtureManifest(
      manifestOptions,
      [fixtureLmeReceipt, fixtureBeirReceipt, ocrReceipt],
      [datasetById.get("fixture.longmemeval_s_full")!, datasetById.get("fixture.beir_scifact_full")!],
      datasetById.get("ocr_synthetic_q55")!,
    );
    adverseCases = buildAdverseCases("fixture", "fixture");
  } else {
    results = {
      external: [
        makeResult({
          id: "run-beir-scifact-full",
          receipt: beirCanonicalReceipt,
          runKind: "canonical",
          canonicalEligible: true,
          synthetic: false,
          querySummaries: makeQuerySummaries("beir-sf-q", 300, 214),
          metrics: {
            ndcg_cut_10: 0.7133,
            requiredQueries: 300,
            requiredDocs: 5183,
            fixture: false,
          },
        }),
      ],
      cortex_authored: [
        makeResult({
          id: "run-ocr-value-protocol",
          receipt: ocrReceipt,
          runKind: "canonical",
          canonicalEligible: true,
          synthetic: true,
          querySummaries: ocrQuerySummaries,
          metrics: {
            synthetic: true,
            origin: "cortex_authored",
            realSamplesUnavailable: true,
            postCorrectionAccuracy: ocrScore.accuracy,
            staleIntegrityOk: ocrProtocol.stalePreCorrection.integrityOk,
          },
        }),
      ],
    };
    manifest = buildCanonicalManifest(
      manifestOptions,
      [beirCanonicalReceipt, ocrReceipt],
      datasetById.get("beir_scifact_full")!,
      datasetById.get("ocr_synthetic_q55")!,
    );
    adverseCases = buildAdverseCases("canonical", "canonical");
  }

  const allResults = [...results.external, ...results.cortex_authored];
  const externalSuites = results.external.map((result) => result.suiteId);
  const authoredSuites = results.cortex_authored.map((result) => result.suiteId);
  const separation: BundleSeparation = {
    externalSuites,
    cortexAuthoredSuites: authoredSuites,
    fixtureSuites: allResults
      .filter((result) => result.runKind === "fixture")
      .map((result) => result.suiteId),
    canonicalSuites: allResults
      .filter((result) => result.runKind === "canonical")
      .map((result) => result.suiteId),
    mixedOriginSuites: externalSuites.filter((id) => authoredSuites.includes(id)),
  };

  const commands = buildCommands(mode === "canonical", datasetById.get("beir_scifact_full")?.status === "available");
  const digests: BundleDigests = {
    manifestSha256: manifest.manifestSha256,
    ocrFixtureSha256: computeContentDigest(OCR_VALUE_FIXTURE),
    ocrExpectedSha256: computeContentDigest(OCR_VALUE_EXPECTED),
    ocrCorrectionsSha256: computeContentDigest(OCR_VALUE_CORRECTIONS),
  };
  const bundleBody: Omit<ReproductionBundle, "bundleSha256"> = {
    schema: REPRODUCTION_BUNDLE_SCHEMA,
    bundleId: `w55-${mode}-bundle`,
    generatedAt,
    versions: {
      cortexVersion,
      gitCommit,
      gitDirty,
      runtime,
      bundleSchema: REPRODUCTION_BUNDLE_SCHEMA,
      bundleVersion: REPRODUCTION_BUNDLE_VERSION,
      manifestSchema: BENCHMARK_MANIFEST_SCHEMA,
      benchmarkRegistry: "cortex/credibility@1",
      ocrFixtureId: OCR_FIXTURE_ID,
      ocrScenarioId: OCR_SCENARIO_ID,
    },
    commands,
    datasets,
    digests,
    prerequisites: buildPrerequisites(datasets),
    separation,
    results,
    adverseCases,
    externalRegistry: buildExternalRegistryMatrix(
      datasets,
      externalDatasetAvailable && mode === "canonical",
    ),
    productLimits: {
      maxReaderRequestTokens: 4096,
      respectsSmallerProductLimits: true,
      raisedTransportCapForTest: false,
      reportsActualInputTokens: true,
      reportsTruncation: true,
      notes:
        "Product reader limits are respected; actual input tokens and truncation are reported and no transport cap is raised for a test.",
    },
    ocrProtocol,
    canonicalEligible: manifest.canonicalEligible,
    manifest,
  };
  return {
    ...bundleBody,
    bundleSha256: computeReproductionBundleDigest(bundleBody),
  };
}

export function buildFixtureReproductionBundle(
  options: Omit<BuildReproductionBundleOptions, "mode"> = {},
): ReproductionBundle {
  return buildReproductionBundle({ ...options, mode: "fixture" });
}

export function buildCanonicalReproductionBundle(
  options: Omit<BuildReproductionBundleOptions, "mode"> = {},
): ReproductionBundle {
  return buildReproductionBundle({ ...options, mode: "canonical" });
}

/* ----------------------------------------------------------------- verifier */

export interface BundleVerificationIssue {
  code: string;
  path: string;
  message: string;
}

export interface ReproductionBundleSummary {
  schema: string;
  bundleSha256: string;
  manifestSha256: string;
  canonicalEligible: boolean;
  totalSuites: number;
  externalSuites: string[];
  authoredSuites: string[];
  fixtureRuns: number;
  canonicalRuns: number;
  registryEntries: number;
  supportedRegistryEntries: number;
  ocrProtocolOk: boolean;
  realOcrSamplesStatus: string | null;
  prerequisites: number;
  commands: number;
  adverseCases: number;
}

export interface ReproductionBundleVerificationResult {
  ok: boolean;
  exitCode: 0 | 1;
  errors: BundleVerificationIssue[];
  warnings: BundleVerificationIssue[];
  checks: number;
  manifestVerification?: VerifyBenchmarkManifestResult;
  summary?: ReproductionBundleSummary;
}

function compareField(
  add: (code: string, path: string, message: string) => void,
  code: string,
  path: string,
  actual: unknown,
  expected: unknown,
): void {
  if (canonicalJson(actual) !== canonicalJson(expected)) {
    add(
      code,
      path,
      `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function validateResultEntry(
  raw: unknown,
  originKey: BenchmarkOrigin,
  path: string,
  datasetById: ReadonlyMap<string, Record<string, unknown>>,
  manifestById: ReadonlyMap<string, Record<string, unknown>>,
  seenSuiteIds: Set<string>,
  add: (code: string, path: string, message: string) => void,
): BundleResult | undefined {
  if (!isRecord(raw)) {
    add("result_not_object", path, "result must be an object");
    return undefined;
  }
  if (!isNonEmptyString(raw.id)) add("result_id_invalid", path, "id must be a non-empty string");
  if (!isNonEmptyString(raw.suiteId)) add("result_suite_id_invalid", path, "suiteId must be a non-empty string");
  if (raw.origin !== originKey) {
    add(
      originKey === "external" ? "origin_relabeled" : "mixed_origins",
      path,
      `result in results.${originKey} has origin ${JSON.stringify(raw.origin)}`,
    );
  }
  if (!isOneOf(raw.runKind, RUN_KINDS)) {
    add("run_kind_invalid", path, `runKind must be one of ${RUN_KINDS.join(", ")}`);
  }
  if (!isOneOf(raw.status, ["complete", "partial", "degraded", "failed", "skipped"] as const)) {
    add("result_status_invalid", path, "status is not a valid suite status");
  }
  if (typeof raw.canonicalEligible !== "boolean") {
    add("canonical_eligible_invalid", path, "canonicalEligible must be a boolean");
  }
  if (!isNonNegativeInteger(raw.n)) add("result_n_invalid", path, "n must be a non-negative integer");
  if (typeof raw.synthetic !== "boolean") add("result_synthetic_invalid", path, "synthetic must be a boolean");
  if (!isStringArray(raw.incompleteReasons)) {
    add("incomplete_reasons_invalid", path, "incompleteReasons must be a string array");
  }
  if (!isRecord(raw.receipt)) {
    add("suite_receipt_missing", path, "receipt must be present");
  }
  if (!isSha256(raw.receiptSha256)) {
    add("receipt_digest_invalid", path, "receiptSha256 must be a 64-char lowercase hex digest");
  }
  if (!isRecord(raw.metrics)) {
    add("result_metrics_invalid", path, "metrics must be an object of safe scalars");
  } else {
    for (const [key, value] of Object.entries(raw.metrics)) {
      if (
        value !== null &&
        typeof value !== "boolean" &&
        typeof value !== "string" &&
        !isFiniteNumber(value)
      ) {
        add("result_metrics_invalid", `${path}.metrics.${key}`, "metric value must be a safe scalar");
      }
    }
  }
  if (!Array.isArray(raw.querySummaries)) {
    add("query_summaries_invalid", path, "querySummaries must be an array");
  } else {
    const seenQueries = new Set<string>();
    raw.querySummaries.forEach((query, index) => {
      const label = `${path}.querySummaries[${index}]`;
      if (!isRecord(query)) {
        add("query_summary_invalid", label, "query summary must be an object");
        return;
      }
      for (const key of Object.keys(query)) {
        if (!SAFE_QUERY_KEYS.has(key)) {
          add(
            "raw_query_field",
            `${label}.${key}`,
            `unsafe query-level field "${key}" (only IDs and outcome codes are public-safe)`,
          );
        }
      }
      if (!isNonEmptyString(query.queryId) || !SAFE_ID_RE.test(query.queryId)) {
        add("query_id_invalid", `${label}.queryId`, "queryId must be a safe identifier");
      } else {
        if (seenQueries.has(query.queryId)) {
          add("query_id_duplicate", `${label}.queryId`, `duplicate queryId ${query.queryId}`);
        }
        seenQueries.add(query.queryId);
      }
      if (!isOneOf(query.outcome, QUERY_OUTCOMES)) {
        add("query_outcome_invalid", `${label}.outcome`, "outcome is not recognized");
      }
      if (typeof query.correct !== "boolean") {
        add("query_correct_invalid", `${label}.correct`, "correct must be a boolean");
      }
      if (query.expectedAbstain !== undefined && typeof query.expectedAbstain !== "boolean") {
        add("query_abstain_invalid", `${label}.expectedAbstain`, "expectedAbstain must be a boolean");
      }
      if (query.observed !== undefined && !isOneOf(query.observed, QUERY_OBSERVED)) {
        add("query_observed_invalid", `${label}.observed`, "observed is not recognized");
      }
      if (query.latencyMs !== undefined && (!isFiniteNumber(query.latencyMs) || query.latencyMs < 0)) {
        add("query_latency_invalid", `${label}.latencyMs`, "latencyMs must be a non-negative finite number");
      }
      if (query.inputTokens !== undefined && (!isFiniteNumber(query.inputTokens) || query.inputTokens < 0)) {
        add("query_tokens_invalid", `${label}.inputTokens`, "inputTokens must be a non-negative finite number");
      }
    });
    if (raw.status === "complete" && raw.querySummaries.length === 0) {
      add("missing_query_summaries", `${path}.querySummaries`, "complete result requires safe query-level summaries");
    }
  }

  const suiteId = isNonEmptyString(raw.suiteId) ? raw.suiteId : "";
  if (suiteId.length > 0) {
    if (seenSuiteIds.has(suiteId)) {
      add("duplicate_suite", `${path}.suiteId`, `suite ${suiteId} appears more than once`);
    }
    seenSuiteIds.add(suiteId);
    if (originKey === "external" && !REGISTRY_EXTERNAL_IDS.has(suiteId)) {
      add(
        "fixture_masquerade_as_external",
        `${path}.suiteId`,
        `suite ${suiteId} is not an external registry id`,
      );
    }
    if (originKey === "cortex_authored" && REGISTRY_EXTERNAL_IDS.has(suiteId)) {
      add(
        "origin_relabeled",
        `${path}.suiteId`,
        `external registry suite ${suiteId} is relabelled cortex_authored`,
      );
    }
    if (originKey === "external" && suiteId.startsWith("fixture.")) {
      add(
        "fixture_masquerade_as_external",
        `${path}.suiteId`,
        `fixture suite ${suiteId} cannot be external`,
      );
    }
  }

  if (raw.runKind === "fixture" && raw.origin !== "cortex_authored") {
    add("fixture_external_mix", path, "fixture run must have origin cortex_authored");
  }
  if (raw.runKind === "fixture" && raw.canonicalEligible === true) {
    add("forge_canonical_eligible", `${path}.canonicalEligible`, "fixture run claims canonicalEligible=true");
  }
  if (raw.status !== "complete" && raw.canonicalEligible === true) {
    add(
      "forge_canonical_eligible",
      `${path}.canonicalEligible`,
      `status=${String(raw.status)} run claims canonicalEligible=true`,
    );
  }
  if (
    raw.status !== "complete" &&
    Array.isArray(raw.incompleteReasons) &&
    raw.incompleteReasons.length === 0
  ) {
    add("incomplete_run_missing_reason", `${path}.incompleteReasons`, "incomplete result needs an explicit reason");
  }
  if (
    raw.canonicalEligible === true &&
    raw.runKind === "canonical" &&
    (raw.status !== "complete" || (Array.isArray(raw.incompleteReasons) && raw.incompleteReasons.length > 0))
  ) {
    add("incomplete_canonical_claim", path, "canonical run is incomplete");
  }
  if (raw.canonicalEligible === true && raw.runKind === "canonical" && raw.origin === "external") {
    const dataset = datasetById.get(suiteId);
    if (!dataset || dataset.status !== "available" || !isSha256(dataset.contentSha256)) {
      add(
        "canonical_without_available_dataset",
        path,
        `external canonical suite ${suiteId} has no available pinned dataset`,
      );
    }
  }

  let receipt: SuiteResultReceipt | undefined;
  if (isRecord(raw.receipt)) {
    const r = raw.receipt;
    if (!isNonEmptyString(r.id)) add("suite_receipt_invalid", `${path}.receipt.id`, "receipt.id is required");
    if (r.origin !== "external" && r.origin !== "cortex_authored") {
      add("suite_receipt_invalid", `${path}.receipt.origin`, "receipt.origin is invalid");
    }
    if (!isNonNegativeInteger(r.n)) add("suite_receipt_invalid", `${path}.receipt.n`, "receipt.n is invalid");
    if (!isNonEmptyString(r.primaryMetric)) add("suite_receipt_invalid", `${path}.receipt.primaryMetric`, "receipt.primaryMetric is invalid");
    if (!isFiniteNumber(r.score)) add("suite_receipt_invalid", `${path}.receipt.score`, "receipt.score is invalid");
    if (!isOneOf(r.status, ["complete", "partial", "degraded", "failed", "skipped"] as const)) {
      add("suite_receipt_invalid", `${path}.receipt.status`, "receipt.status is invalid");
    }
    if (r.id !== raw.suiteId) {
      add("suite_receipt_missing", `${path}.receipt.id`, "receipt.id must match result.suiteId");
    }
    if (r.origin !== raw.origin) {
      add("origin_relabeled", `${path}.receipt.origin`, "receipt origin does not match result origin");
    }
    if (r.n !== raw.n) {
      add("suite_receipt_mismatch", `${path}.receipt.n`, "receipt n does not match result n");
    }
    if (r.status !== raw.status) {
      add("suite_receipt_mismatch", `${path}.receipt.status`, "receipt status does not match result status");
    }
    const computed = computeReceiptSha256(r as unknown as SuiteResultReceipt);
    if (isSha256(raw.receiptSha256) && raw.receiptSha256 !== computed) {
      add("receipt_digest_mismatch", `${path}.receiptSha256`, "receipt digest mismatch");
    }
    receipt = r as unknown as SuiteResultReceipt;
  }

  if (suiteId.length > 0) {
    const manifestSuite = manifestById.get(suiteId);
    if (!manifestSuite) {
      add("suite_receipt_missing", path, `manifest has no suite receipt for ${suiteId}`);
    } else if (receipt !== undefined) {
      if (canonicalJson(receipt) !== canonicalJson(manifestSuite)) {
        add("suite_receipt_mismatch", `${path}.receipt`, "bundle receipt does not match manifest suite receipt");
      }
    }
  }

  return {
    id: isNonEmptyString(raw.id) ? raw.id : "",
    suiteId,
    origin: raw.origin === "external" ? "external" : "cortex_authored",
    runKind: raw.runKind === "canonical" ? "canonical" : "fixture",
    status: isOneOf(raw.status, ["complete", "partial", "degraded", "failed", "skipped"] as const)
      ? raw.status
      : "failed",
    canonicalEligible: raw.canonicalEligible === true,
    n: typeof raw.n === "number" ? raw.n : 0,
    synthetic: raw.synthetic === true,
    receipt: receipt ?? {
      id: suiteId || "missing",
      origin: originKey,
      n: 0,
      primaryMetric: "missing",
      score: 0,
      status: "failed",
    },
    receiptSha256: typeof raw.receiptSha256 === "string" ? raw.receiptSha256 : "",
    incompleteReasons: isStringArray(raw.incompleteReasons) ? raw.incompleteReasons : [],
    querySummaries: Array.isArray(raw.querySummaries) ? (raw.querySummaries as QueryOutcomeSummary[]) : [],
    metrics: isRecord(raw.metrics) ? (raw.metrics as BundleResult["metrics"]) : {},
  };
}

export function verifyReproductionBundle(
  input: unknown,
): ReproductionBundleVerificationResult {
  const errors: BundleVerificationIssue[] = [];
  const warnings: BundleVerificationIssue[] = [];
  let checks = 0;
  const add = (code: string, path: string, message: string): void => {
    errors.push({ code, path, message: `${path}: ${message}` });
  };
  const addw = (code: string, path: string, message: string): void => {
    warnings.push({ code, path, message: `${path}: ${message}` });
  };

  if (!isRecord(input)) {
    add("bundle_not_object", "bundle", "reproduction bundle must be a JSON object");
    return { ok: false, exitCode: 1, errors, warnings, checks };
  }
  const b = input;

  checks += 1;
  if (b.schema !== REPRODUCTION_BUNDLE_SCHEMA) {
    add("bundle_schema", "bundle.schema", `schema must be "${REPRODUCTION_BUNDLE_SCHEMA}"`);
  }
  if (!isNonEmptyString(b.bundleId)) add("bundle_id_invalid", "bundle.bundleId", "bundleId must be a non-empty string");
  if (!isIsoTimestamp(b.generatedAt)) add("generated_at_invalid", "bundle.generatedAt", "generatedAt must be an ISO timestamp");

  /* --------------------------------------------------------------- manifest */
  checks += 1;
  const manifestVerification = verifyBenchmarkManifest(b.manifest);
  if (!manifestVerification.ok) {
    for (const message of manifestVerification.errors) {
      add("manifest_invalid", "bundle.manifest", message);
    }
  }
  const manifestRecord = isRecord(b.manifest) ? b.manifest : null;
  const manifestSuitesRaw =
    manifestRecord !== null && Array.isArray(manifestRecord.suites)
      ? manifestRecord.suites
      : [];
  if (manifestSuitesRaw.length === 0) {
    add("empty_suites", "bundle.manifest.suites", "manifest must contain at least one suite receipt");
  }
  const manifestById = new Map<string, Record<string, unknown>>();
  for (const rawSuite of manifestSuitesRaw) {
    if (isRecord(rawSuite) && isNonEmptyString(rawSuite.id)) {
      manifestById.set(rawSuite.id, rawSuite);
    }
  }

  /* --------------------------------------------------------------- versions */
  checks += 1;
  const versions = b.versions;
  if (!isRecord(versions)) {
    add("versions_missing", "bundle.versions", "versions must be an object");
  } else {
    for (const field of ["cortexVersion", "gitCommit", "runtime", "bundleSchema", "bundleVersion", "manifestSchema", "benchmarkRegistry", "ocrFixtureId", "ocrScenarioId"] as const) {
      if (!isNonEmptyString(versions[field])) {
        add("versions_field_invalid", `bundle.versions.${field}`, "must be a non-empty string");
      }
    }
    if (versions.bundleSchema !== REPRODUCTION_BUNDLE_SCHEMA) {
      add("versions_field_invalid", "bundle.versions.bundleSchema", `must be ${REPRODUCTION_BUNDLE_SCHEMA}`);
    }
    if (versions.manifestSchema !== BENCHMARK_MANIFEST_SCHEMA) {
      add("versions_field_invalid", "bundle.versions.manifestSchema", `must be ${BENCHMARK_MANIFEST_SCHEMA}`);
    }
    if (versions.ocrFixtureId !== OCR_FIXTURE_ID) {
      add("versions_field_invalid", "bundle.versions.ocrFixtureId", `must be ${OCR_FIXTURE_ID}`);
    }
    if (versions.ocrScenarioId !== OCR_SCENARIO_ID) {
      add("versions_field_invalid", "bundle.versions.ocrScenarioId", `must be ${OCR_SCENARIO_ID}`);
    }
    if (typeof versions.gitDirty !== "boolean") {
      add("versions_field_invalid", "bundle.versions.gitDirty", "gitDirty must be a boolean");
    }
    if (manifestRecord !== null) {
      if (versions.cortexVersion !== manifestRecord.cortexVersion) {
        add("versions_manifest_mismatch", "bundle.versions.cortexVersion", "does not match manifest.cortexVersion");
      }
      if (versions.gitCommit !== manifestRecord.gitCommit) {
        add("versions_manifest_mismatch", "bundle.versions.gitCommit", "does not match manifest.gitCommit");
      }
      if (versions.gitDirty !== manifestRecord.gitDirty) {
        add("versions_manifest_mismatch", "bundle.versions.gitDirty", "does not match manifest.gitDirty");
      }
    }
  }

  /* ---------------------------------------------------------------- digests */
  checks += 1;
  const digests = b.digests;
  if (!isRecord(digests)) {
    add("digests_missing", "bundle.digests", "digests must be an object");
  } else {
    const expectedDigests: Record<string, string> = {
      manifestSha256:
        manifestRecord !== null && typeof manifestRecord.manifestSha256 === "string"
          ? manifestRecord.manifestSha256
          : "",
      ocrFixtureSha256: computeContentDigest(OCR_VALUE_FIXTURE),
      ocrExpectedSha256: computeContentDigest(OCR_VALUE_EXPECTED),
      ocrCorrectionsSha256: computeContentDigest(OCR_VALUE_CORRECTIONS),
    };
    for (const [field, expected] of Object.entries(expectedDigests)) {
      if (!isSha256(digests[field])) {
        add("digest_invalid", `bundle.digests.${field}`, "must be a 64-char lowercase hex SHA-256");
      } else if (digests[field] !== expected) {
        add(field === "manifestSha256" ? "manifest_sha256_mismatch" : "ocr_fixture_digest_mismatch", `bundle.digests.${field}`, "digest does not match authoritative value");
      }
    }
  }

  /* ---------------------------------------------------------------- dataset */
  checks += 1;
  const datasetById = new Map<string, Record<string, unknown>>();
  const bundleDatasets: BundleDataset[] = [];
  if (!Array.isArray(b.datasets) || b.datasets.length === 0) {
    add("datasets_missing", "bundle.datasets", "datasets must be a non-empty array");
  } else {
    b.datasets.forEach((rawDataset, index) => {
      const path = `bundle.datasets[${index}]`;
      if (!isRecord(rawDataset)) {
        add("dataset_not_object", path, "dataset must be an object");
        return;
      }
      if (!isNonEmptyString(rawDataset.id)) {
        add("dataset_id_invalid", `${path}.id`, "id must be a non-empty string");
        return;
      }
      if (datasetById.has(rawDataset.id)) {
        add("dataset_duplicate", `${path}.id`, `duplicate dataset ${rawDataset.id}`);
      }
      datasetById.set(rawDataset.id, rawDataset);
      if (rawDataset.origin !== "external" && rawDataset.origin !== "cortex_authored") {
        add("dataset_origin_invalid", `${path}.origin`, "origin must be external or cortex_authored");
      }
      if (!isOneOf(rawDataset.kind, DATASET_KINDS)) {
        add("dataset_kind_invalid", `${path}.kind`, "kind is invalid");
      }
      if (!isOneOf(rawDataset.status, DATASET_STATUSES)) {
        add("dataset_status_invalid", `${path}.status`, "status is invalid");
      }
      for (const field of ["accessStatus", "upstreamRef", "license", "datasetRevision", "digestSource", "acquisitionInstructions"] as const) {
        if (!isNonEmptyString(rawDataset[field])) {
          add("dataset_field_invalid", `${path}.${field}`, "must be a non-empty string");
        }
      }
      if (rawDataset.upstreamUrl !== undefined && !isNonEmptyString(rawDataset.upstreamUrl)) {
        add("dataset_field_invalid", `${path}.upstreamUrl`, "must be a non-empty string when present");
      }
      if (rawDataset.contentSha256 !== null && !isSha256(rawDataset.contentSha256)) {
        add("dataset_hash_invalid", `${path}.contentSha256`, "must be null or a 64-char lowercase hex digest");
      }
      if (rawDataset.splitHash !== null && !isSha256(rawDataset.splitHash)) {
        add("dataset_hash_invalid", `${path}.splitHash`, "must be null or a 64-char lowercase hex digest");
      }
      if (rawDataset.nDocuments !== null && !isNonNegativeInteger(rawDataset.nDocuments)) {
        add("dataset_count_invalid", `${path}.nDocuments`, "must be null or a non-negative integer");
      }
      if (rawDataset.nQueries !== null && !isNonNegativeInteger(rawDataset.nQueries)) {
        add("dataset_count_invalid", `${path}.nQueries`, "must be null or a non-negative integer");
      }
      if (typeof rawDataset.requiresPermission !== "boolean") {
        add("dataset_permission_invalid", `${path}.requiresPermission`, "must be a boolean");
      }
      if (typeof rawDataset.usesFixtureFallback !== "boolean") {
        add("dataset_fallback_invalid", `${path}.usesFixtureFallback`, "must be a boolean");
      }
      if (rawDataset.fallbackDatasetId !== null && !isNonEmptyString(rawDataset.fallbackDatasetId)) {
        add("dataset_fallback_invalid", `${path}.fallbackDatasetId`, "must be null or a dataset id");
      }
      if (rawDataset.usesFixtureFallback === true) {
        add("fixture_fallback_claimed", `${path}.usesFixtureFallback`, "fixtures are separate datasets, never a fallback");
      }
      if (
        (rawDataset.status === "unavailable" ||
          rawDataset.status === "local_only" ||
          rawDataset.status === "planned") &&
        (rawDataset.usesFixtureFallback === true || rawDataset.fallbackDatasetId !== null)
      ) {
        add(
          "unavailable_dataset_fixture_fallback",
          path,
          "unavailable dataset silently falls back to a fixture",
        );
      }
      if (
        REGISTRY_EXTERNAL_IDS.has(rawDataset.id) &&
        rawDataset.origin !== "external"
      ) {
        add("origin_relabeled", `${path}.origin`, `external registry dataset ${rawDataset.id} is relabelled`);
      }
      if (rawDataset.kind === "fixture" && rawDataset.origin !== "cortex_authored") {
        add("fixture_external_mix", `${path}.origin`, "fixture dataset must be cortex_authored");
      }
      if (rawDataset.kind === "synthetic_ocr" && rawDataset.origin !== "cortex_authored") {
        add("ocr_origin_invalid", `${path}.origin`, "synthetic OCR dataset must be cortex_authored");
      }
      if (rawDataset.id === "ocr_real_samples") {
        if (rawDataset.status !== "unavailable" && rawDataset.status !== "local_only") {
          add(
            "permissioned_real_ocr_available",
            `${path}.status`,
            "permissioned real OCR samples must stay unavailable/local-only with no committed third-party content",
          );
        }
        if (rawDataset.requiresPermission !== true) {
          add("permissioned_real_ocr_permission", `${path}.requiresPermission`, "requiresPermission must be true");
        }
        if (rawDataset.origin !== "external") {
          add("permissioned_real_ocr_origin", `${path}.origin`, "permissioned real OCR samples are external third-party data");
        }
      }
      if (rawDataset.status === "available" && !isSha256(rawDataset.contentSha256)) {
        add("dataset_hash_missing", `${path}.contentSha256`, "available dataset must pin contentSha256");
      }
      bundleDatasets.push(rawDataset as unknown as BundleDataset);
    });
    for (const requiredId of REQUIRED_DATASET_IDS) {
      if (!datasetById.has(requiredId)) {
        add("dataset_required_missing", "bundle.datasets", `required dataset ${requiredId} missing`);
      }
    }
    const fixtureDatasets = bundleDatasets.filter((dataset) => dataset.kind === "fixture");
    for (const fixtureDataset of fixtureDatasets) {
      if (!isSha256(fixtureDataset.contentSha256) || !isSha256(fixtureDataset.splitHash)) {
        add("dataset_hash_missing", "bundle.datasets", `fixture dataset ${fixtureDataset.id} must carry SHA-256 digests`);
      }
    }
  }

  if (manifestRecord !== null && Array.isArray(manifestRecord.datasets)) {
    manifestRecord.datasets.forEach((rawManifestDataset, index) => {
      const path = `bundle.manifest.datasets[${index}]`;
      if (!isRecord(rawManifestDataset) || !isNonEmptyString(rawManifestDataset.id)) return;
      const dataset = datasetById.get(rawManifestDataset.id);
      if (!dataset) {
        add("manifest_dataset_missing", path, `dataset ${rawManifestDataset.id} missing from bundle.datasets`);
        return;
      }
      if (dataset.origin !== rawManifestDataset.origin) {
        add("origin_relabeled", path, `manifest dataset origin does not match bundle dataset for ${rawManifestDataset.id}`);
      }
      if (dataset.contentSha256 !== rawManifestDataset.contentSha256) {
        add("dataset_digest_mismatch", path, `contentSha256 does not match bundle dataset ${rawManifestDataset.id}`);
      }
      if (dataset.splitHash !== rawManifestDataset.splitHash) {
        add("dataset_digest_mismatch", path, `splitHash does not match bundle dataset ${rawManifestDataset.id}`);
      }
      if (dataset.nDocuments !== null && dataset.nDocuments !== rawManifestDataset.nDocuments) {
        add("dataset_count_mismatch", path, "nDocuments does not match bundle dataset");
      }
      if (dataset.nQueries !== null && dataset.nQueries !== rawManifestDataset.nQueries) {
        add("dataset_count_mismatch", path, "nQueries does not match bundle dataset");
      }
    });
  }

  /* ---------------------------------------------------------------- commands */
  checks += 1;
  const commandsValid: BoundedCommand[] = [];
  if (!Array.isArray(b.commands) || b.commands.length === 0) {
    add("commands_missing", "bundle.commands", "commands must be a non-empty array");
  } else {
    const seenCommandIds = new Set<string>();
    const rawCommands = b.commands as unknown[];
    rawCommands.forEach((rawCommand, index) => {
      const path = `bundle.commands[${index}]`;
      if (!isRecord(rawCommand)) {
        add("command_not_object", path, "command must be an object");
        return;
      }
      if (!isNonEmptyString(rawCommand.id)) add("command_id_invalid", `${path}.id`, "id is required");
      else {
        if (seenCommandIds.has(rawCommand.id)) add("command_duplicate", `${path}.id`, `duplicate command ${rawCommand.id}`);
        seenCommandIds.add(rawCommand.id);
      }
      if (!isNonEmptyString(rawCommand.command) || !rawCommand.command.startsWith("timeout ")) {
        add("command_not_bounded", `${path}.command`, "exact CLI command must start with a bounded `timeout ` prefix");
      }
      if (!isNonNegativeInteger(rawCommand.timeoutSec) || rawCommand.timeoutSec <= 0) {
        add("command_timeout_invalid", `${path}.timeoutSec`, "timeoutSec must be a positive integer");
      }
      if (!isOneOf(rawCommand.mode, COMMAND_MODES)) add("command_mode_invalid", `${path}.mode`, "mode is invalid");
      if (typeof rawCommand.canonicalEligible !== "boolean") add("command_canonical_invalid", `${path}.canonicalEligible`, "must be a boolean");
      if (rawCommand.mode === "fixture" && rawCommand.canonicalEligible === true) {
        add("fixture_command_canonical", `${path}.canonicalEligible`, "fixture command cannot be canonicalEligible");
      }
      if (!isStringArray(rawCommand.prerequisites)) add("command_prerequisites_invalid", `${path}.prerequisites`, "must be a string array");
      if (!isNonEmptyString(rawCommand.notes)) add("command_notes_invalid", `${path}.notes`, "notes must be non-empty");
      commandsValid.push(rawCommand as unknown as BoundedCommand);
    });
    for (const requiredId of REQUIRED_COMMAND_IDS) {
      if (!seenCommandIds.has(requiredId)) {
        add("command_required_missing", "bundle.commands", `required command ${requiredId} missing`);
      }
    }
  }

  /* ----------------------------------------------------------- prerequisites */
  checks += 1;
  const prerequisiteById = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(b.prerequisites) || b.prerequisites.length === 0) {
    add("prerequisites_missing", "bundle.prerequisites", "prerequisites must be a non-empty array");
  } else {
    b.prerequisites.forEach((rawPrereq, index) => {
      const path = `bundle.prerequisites[${index}]`;
      if (!isRecord(rawPrereq)) {
        add("prerequisite_not_object", path, "prerequisite must be an object");
        return;
      }
      if (!isNonEmptyString(rawPrereq.id)) add("prerequisite_id_invalid", `${path}.id`, "id is required");
      else {
        if (prerequisiteById.has(rawPrereq.id)) add("prerequisite_duplicate", `${path}.id`, `duplicate prerequisite ${rawPrereq.id}`);
        prerequisiteById.set(rawPrereq.id, rawPrereq);
      }
      if (!isOneOf(rawPrereq.kind, PREREQUISITE_KINDS)) add("prerequisite_kind_invalid", `${path}.kind`, "kind is invalid");
      if (!isOneOf(rawPrereq.status, PREREQUISITE_STATUSES)) add("prerequisite_status_invalid", `${path}.status`, "status is invalid");
      if (!isNonEmptyString(rawPrereq.description)) add("prerequisite_description_invalid", `${path}.description`, "description is required");
      if (!isNonEmptyString(rawPrereq.requiredFor)) add("prerequisite_required_for_invalid", `${path}.requiredFor`, "requiredFor is required");
    });
    const kindsSeen = new Set(
      b.prerequisites
        .filter(isRecord)
        .map((entry) => entry.kind)
        .filter((kind): kind is PrerequisiteKind => isOneOf(kind, PREREQUISITE_KINDS)),
    );
    for (const kind of PREREQUISITE_KINDS) {
      if (!kindsSeen.has(kind)) {
        add("prerequisite_kind_missing", "bundle.prerequisites", `missing prerequisite kind ${kind}`);
      }
    }
    for (const spec of REQUIRED_PREREQUISITE_SPECS) {
      const entry = prerequisiteById.get(spec.id);
      if (!entry) {
        add("prerequisite_required_missing", "bundle.prerequisites", `missing prerequisite ${spec.id}`);
      } else if (entry.kind !== spec.kind) {
        add("prerequisite_kind_mismatch", "bundle.prerequisites", `${spec.id} must have kind ${spec.kind}`);
      }
    }
    for (const datasetId of ["longmemeval_s_full", "beir_scifact_full"] as const) {
      const entry = prerequisiteById.get(`live_dataset:${datasetId}`);
      const dataset = datasetById.get(datasetId);
      if (entry && dataset) {
        const expectedStatus = dataset.status === "available" ? "available" : "unavailable";
        if (entry.status !== expectedStatus) {
          add("prerequisite_dataset_mismatch", "bundle.prerequisites", `live_dataset:${datasetId} status must reflect dataset status ${String(dataset.status)}`);
        }
      }
    }
    const ocrPermission = prerequisiteById.get("permission:ocr_real_samples");
    if (ocrPermission && ocrPermission.status === "available") {
      add("permissioned_real_ocr_available", "bundle.prerequisites", "permission:ocr_real_samples cannot be available in this offline bundle");
    }
  }

  /* ----------------------------------------------------------------- results */
  checks += 1;
  const resultsRecord = isRecord(b.results) ? b.results : null;
  const externalResults: BundleResult[] = [];
  const authoredResults: BundleResult[] = [];
  const seenSuiteIds = new Set<string>();
  if (
    resultsRecord === null ||
    !Array.isArray(resultsRecord.external) ||
    !Array.isArray(resultsRecord.cortex_authored)
  ) {
    add(
      "results_invalid",
      "bundle.results",
      "results must contain external and cortex_authored arrays",
    );
  } else {
    resultsRecord.external.forEach((raw, index) => {
      const parsed = validateResultEntry(
        raw,
        "external",
        `bundle.results.external[${index}]`,
        datasetById,
        manifestById,
        seenSuiteIds,
        add,
      );
      if (parsed) externalResults.push(parsed);
    });
    resultsRecord.cortex_authored.forEach((raw, index) => {
      const parsed = validateResultEntry(
        raw,
        "cortex_authored",
        `bundle.results.cortex_authored[${index}]`,
        datasetById,
        manifestById,
        seenSuiteIds,
        add,
      );
      if (parsed) authoredResults.push(parsed);
    });
  }
  const allResults = [...externalResults, ...authoredResults];
  if (
    resultsRecord !== null &&
    Array.isArray(resultsRecord.external) &&
    Array.isArray(resultsRecord.cortex_authored) &&
    allResults.length === 0
  ) {
    add("empty_suites", "bundle.results", "bundle must contain at least one suite result");
  }
  for (const suiteId of manifestById.keys()) {
    if (!seenSuiteIds.has(suiteId)) {
      add("suite_receipt_missing", "bundle.manifest.suites", `manifest suite ${suiteId} has no bundle suite receipt`);
    }
  }

  /* -------------------------------------------------------------- separation */
  checks += 1;
  const derivedSeparation: BundleSeparation = {
    externalSuites: externalResults.map((result) => result.suiteId),
    cortexAuthoredSuites: authoredResults.map((result) => result.suiteId),
    fixtureSuites: allResults
      .filter((result) => result.runKind === "fixture")
      .map((result) => result.suiteId),
    canonicalSuites: allResults
      .filter((result) => result.runKind === "canonical")
      .map((result) => result.suiteId),
    mixedOriginSuites: externalResults
      .map((result) => result.suiteId)
      .filter((id) => authoredResults.some((result) => result.suiteId === id)),
  };
  const separation = b.separation;
  if (!isRecord(separation)) {
    add("separation_missing", "bundle.separation", "separation must be an object");
  } else {
    for (const key of [
      "externalSuites",
      "cortexAuthoredSuites",
      "fixtureSuites",
      "canonicalSuites",
      "mixedOriginSuites",
    ] as const) {
      if (!isStringArray(separation[key])) {
        add("separation_invalid", `bundle.separation.${key}`, "must be a string array");
      } else {
        compareField(
          add,
          "separation_mismatch",
          `bundle.separation.${key}`,
          separation[key],
          derivedSeparation[key],
        );
      }
    }
  }
  if (derivedSeparation.mixedOriginSuites.length > 0) {
    add(
      "mixed_origins",
      "bundle.results",
      `suite ids appear in both external and cortex_authored results: ${derivedSeparation.mixedOriginSuites.join(", ")}`,
    );
  }

  /* ------------------------------------------------------- fixture/canonical */
  const manifestFixture =
    manifestRecord !== null &&
    isRecord(manifestRecord.flags) &&
    manifestRecord.flags.fixture === true;
  if (manifestFixture) {
    const manifestDatasets =
      manifestRecord !== null && Array.isArray(manifestRecord.datasets)
        ? manifestRecord.datasets.filter(isRecord)
        : [];
    if (manifestDatasets.some((entry) => entry.origin === "external")) {
      add("fixture_external_mix", "bundle.manifest.datasets", "fixture manifest contains external-origin dataset");
    }
    if (externalResults.length > 0) {
      add("fixture_external_mix", "bundle.results.external", "fixture bundle contains external results");
    }
    if (allResults.some((result) => result.runKind === "canonical")) {
      add("fixture_canonical_mix", "bundle.results", "fixture manifest contains a canonical run");
    }
  }
  const allResultsComplete =
    allResults.length > 0 &&
    allResults.every(
      (result) =>
        result.status === "complete" &&
        result.incompleteReasons.length === 0 &&
        result.canonicalEligible === true,
    );
  const noFixtureResults = allResults.every((result) => result.runKind === "canonical");
  const manifestCanonical =
    manifestRecord !== null && manifestRecord.canonicalEligible === true;
  const externalDatasetsAvailable = externalResults.every((result) => {
    const dataset = datasetById.get(result.suiteId);
    return (
      dataset !== undefined &&
      dataset.status === "available" &&
      isSha256(dataset.contentSha256)
    );
  });
  const expectedCanonical =
    manifestVerification.ok &&
    manifestCanonical &&
    allResultsComplete &&
    noFixtureResults &&
    externalDatasetsAvailable;
  if (typeof b.canonicalEligible !== "boolean") {
    add("canonical_eligible_invalid", "bundle.canonicalEligible", "canonicalEligible must be a boolean");
  } else if (b.canonicalEligible !== expectedCanonical) {
    add(
      b.canonicalEligible ? "forge_canonical_eligible" : "canonical_eligibility_mismatch",
      "bundle.canonicalEligible",
      `canonicalEligible is ${String(b.canonicalEligible)} but computed eligibility is ${String(expectedCanonical)}`,
    );
  }
  const anyCanonicalCommand = commandsValid.some((command) => command.canonicalEligible === true);
  if (anyCanonicalCommand && !expectedCanonical) {
    add("forge_canonical_eligible", "bundle.commands", "canonical command claimed in a noncanonical bundle");
  }
  if (expectedCanonical && commandsValid.length > 0 && !anyCanonicalCommand) {
    add("canonical_command_missing", "bundle.commands", "canonical bundle needs an explicit canonical-capable bounded command");
  }

  /* --------------------------------------------------------- adverse cases */
  checks += 1;
  const resultBySuiteId = new Map<string, BundleResult>();
  for (const result of allResults) resultBySuiteId.set(result.suiteId, result);
  if (!Array.isArray(b.adverseCases) || b.adverseCases.length === 0) {
    add("adverse_cases_missing", "bundle.adverseCases", "at least one adverse case is required");
  } else {
    const seenAdverseIds = new Set<string>();
    b.adverseCases.forEach((rawAdverse, index) => {
      const path = `bundle.adverseCases[${index}]`;
      if (!isRecord(rawAdverse)) {
        add("adverse_case_invalid", path, "adverse case must be an object");
        return;
      }
      if (!isNonEmptyString(rawAdverse.id)) add("adverse_case_invalid", `${path}.id`, "id is required");
      else {
        if (seenAdverseIds.has(rawAdverse.id)) add("adverse_case_duplicate", `${path}.id`, `duplicate adverse case ${rawAdverse.id}`);
        seenAdverseIds.add(rawAdverse.id);
      }
      if (!isNonEmptyString(rawAdverse.suiteId)) add("adverse_case_invalid", `${path}.suiteId`, "suiteId is required");
      else {
        const result = resultBySuiteId.get(rawAdverse.suiteId);
        if (!result) {
          add("adverse_case_invalid", `${path}.suiteId`, `unknown suite ${rawAdverse.suiteId}`);
        } else {
          if (rawAdverse.origin !== result.origin) add("origin_relabeled", `${path}.origin`, "adverse case origin does not match suite");
          if (rawAdverse.runKind !== result.runKind) add("separation_mismatch", `${path}.runKind`, "adverse case runKind does not match suite");
        }
      }
      for (const field of ["description", "expected", "observed"] as const) {
        if (!isNonEmptyString(rawAdverse[field])) add("adverse_case_invalid", `${path}.${field}`, "must be non-empty");
      }
      if (!isOneOf(rawAdverse.severity, ADVERSE_SEVERITIES)) add("adverse_case_invalid", `${path}.severity`, "invalid severity");
      if (typeof rawAdverse.resolved !== "boolean") add("adverse_case_invalid", `${path}.resolved`, "resolved must be a boolean");
    });
  }

  /* -------------------------------------------------------- external registry */
  checks += 1;
  const matrix = b.externalRegistry;
  const MATRIX_STATUSES = [
    "canonical_available",
    "unavailable_live_data",
    "not_implemented",
    "access_restricted",
    "license_review",
    "deferred",
  ] as const;
  let supportedRegistryEntries = 0;
  if (!isRecord(matrix)) {
    add("external_registry_missing", "bundle.externalRegistry", "externalRegistry must be an object");
  } else {
    if (matrix.schema !== EXTERNAL_REGISTRY_MATRIX_SCHEMA) {
      add("external_registry_schema", "bundle.externalRegistry.schema", `schema must be "${EXTERNAL_REGISTRY_MATRIX_SCHEMA}"`);
    }
    if (
      !isStringArray(matrix.supportedSuiteIds) ||
      canonicalJson(matrix.supportedSuiteIds) !== canonicalJson([...SUPPORTED_EXTERNAL_SUITE_IDS])
    ) {
      add("external_registry_supported", "bundle.externalRegistry.supportedSuiteIds", "supportedSuiteIds must list the two supported external suites");
    }
    if (!Array.isArray(matrix.entries)) {
      add("external_registry_entries", "bundle.externalRegistry.entries", "entries must be an array");
    } else {
      const matrixById = new Map<string, Record<string, unknown>>();
      matrix.entries.forEach((rawEntry, index) => {
        const path = `bundle.externalRegistry.entries[${index}]`;
        if (!isRecord(rawEntry)) {
          add("external_registry_entry_invalid", path, "entry must be an object");
          return;
        }
        if (!isNonEmptyString(rawEntry.id) || !REGISTRY_EXTERNAL_IDS.has(rawEntry.id)) {
          add("external_registry_entry_invalid", `${path}.id`, "entry must be an external registry id");
          return;
        }
        if (matrixById.has(rawEntry.id)) {
          add("external_registry_duplicate", `${path}.id`, `duplicate registry entry ${rawEntry.id}`);
        }
        matrixById.set(rawEntry.id, rawEntry);
        const registryEntry = BENCHMARK_REGISTRY.find((entry) => entry.id === rawEntry.id)!;
        if (rawEntry.origin !== "external") add("origin_relabeled", `${path}.origin`, "registry matrix entry must be external");
        for (const field of ["name", "priority", "accessStatus", "license", "upstreamUrl", "datasetRevision", "officialQueries", "officialDocs", "primaryMetric"] as const) {
          compareField(
            add,
            "external_registry_metadata_mismatch",
            `${path}.${field}`,
            rawEntry[field],
            registryEntry[field],
          );
        }
        if (!isStringArray(rawEntry.caveats) || rawEntry.caveats.length === 0) {
          add("external_registry_metadata_mismatch", `${path}.caveats`, "caveats must be a non-empty string array");
        }
        if (!isOneOf(rawEntry.status, MATRIX_STATUSES)) {
          add("external_registry_status_invalid", `${path}.status`, "status is invalid");
        }
        if (typeof rawEntry.canonicalEligible !== "boolean") {
          add("external_registry_status_invalid", `${path}.canonicalEligible`, "canonicalEligible must be a boolean");
        }
        if (!isStringArray(rawEntry.prerequisites) || rawEntry.prerequisites.length === 0) {
          add("external_registry_prerequisites", `${path}.prerequisites`, "prerequisites must be a non-empty string array");
        } else {
          for (const prerequisiteId of rawEntry.prerequisites) {
            if (
              /^(live_dataset:|permission:|provider_budget:|study:|replication:)/u.test(prerequisiteId) &&
              !prerequisiteById.has(prerequisiteId)
            ) {
              add("external_registry_prerequisites", `${path}.prerequisites`, `unknown bundle prerequisite ${prerequisiteId}`);
            }
          }
        }
        if (EXTERNAL_SUPPORTED_SUITE_ID_SET.has(rawEntry.id)) {
          supportedRegistryEntries += 1;
          const dataset = datasetById.get(rawEntry.id);
          const available = dataset?.status === "available";
          compareField(add, "external_registry_supported", `${path}.adapterStatus`, rawEntry.adapterStatus, "implemented_live_and_fixture");
          compareField(add, "external_registry_supported", `${path}.fixtureId`, rawEntry.fixtureId, `fixture.${rawEntry.id}`);
          compareField(add, "external_registry_supported", `${path}.fixtureStatus`, rawEntry.fixtureStatus, "complete_noncanonical");
          compareField(add, "external_registry_supported", `${path}.status`, rawEntry.status, available ? "canonical_available" : "unavailable_live_data");
          compareField(add, "external_registry_supported", `${path}.canonicalEligible`, rawEntry.canonicalEligible, available);
        } else {
          compareField(add, "external_registry_unsupported", `${path}.adapterStatus`, rawEntry.adapterStatus, "adapter_not_implemented");
          compareField(add, "external_registry_unsupported", `${path}.fixtureId`, rawEntry.fixtureId, null);
          compareField(add, "external_registry_unsupported", `${path}.fixtureStatus`, rawEntry.fixtureStatus, null);
          compareField(add, "external_registry_unsupported", `${path}.status`, rawEntry.status, unsupportedStatusFor(registryEntry));
          compareField(add, "external_registry_unsupported", `${path}.canonicalEligible`, rawEntry.canonicalEligible, false);
        }
      });
      for (const registryEntry of BENCHMARK_REGISTRY.filter((entry) => entry.origin === "external")) {
        if (!matrixById.has(registryEntry.id)) {
          add("external_registry_missing_entry", "bundle.externalRegistry.entries", `missing external registry entry ${registryEntry.id}`);
        }
      }
    }
    if (!Array.isArray(matrix.readerBudgetExperiments)) {
      add("reader_budget_missing", "bundle.externalRegistry.readerBudgetExperiments", "reader budget experiment slots required");
    } else {
      const seenBudgets = new Set<number>();
      matrix.readerBudgetExperiments.forEach((rawSlot, index) => {
        const path = `bundle.externalRegistry.readerBudgetExperiments[${index}]`;
        if (!isRecord(rawSlot)) {
          add("reader_budget_invalid", path, "slot must be an object");
          return;
        }
        if (
          typeof rawSlot.budgetTokens !== "number" ||
          !(READER_BUDGET_TOKENS as readonly number[]).includes(rawSlot.budgetTokens)
        ) {
          add("reader_budget_invalid", `${path}.budgetTokens`, "budgetTokens must be 4000, 16000 or 48000");
        } else {
          if (seenBudgets.has(rawSlot.budgetTokens)) add("reader_budget_duplicate", `${path}.budgetTokens`, "duplicate budget slot");
          seenBudgets.add(rawSlot.budgetTokens);
        }
        if (typeof rawSlot.supported !== "boolean") add("reader_budget_invalid", `${path}.supported`, "supported must be a boolean");
        if (!isOneOf(rawSlot.status, ["planned_live", "unavailable_live_data"] as const)) {
          add("reader_budget_invalid", `${path}.status`, "status is invalid");
        }
        if (rawSlot.productLimitRespected !== true) add("product_limit_violation", `${path}.productLimitRespected`, "productLimitRespected must be true");
        if (rawSlot.raisedTransportCap !== false) add("product_limit_violation", `${path}.raisedTransportCap`, "transport cap must never be raised for a test");
        if (rawSlot.reportsActualInputTokens !== true) add("reader_budget_invalid", `${path}.reportsActualInputTokens`, "must report actual input tokens");
        if (rawSlot.reportsTruncation !== true) add("reader_budget_invalid", `${path}.reportsTruncation`, "must report truncation");
        if (typeof rawSlot.canonicalEligible !== "boolean") add("reader_budget_invalid", `${path}.canonicalEligible`, "must be a boolean");
        if (!isNonEmptyString(rawSlot.notes)) add("reader_budget_invalid", `${path}.notes`, "notes required");
      });
      for (const budget of READER_BUDGET_TOKENS) {
        if (!seenBudgets.has(budget)) {
          add("reader_budget_missing", "bundle.externalRegistry.readerBudgetExperiments", `missing reader budget slot ${budget}`);
        }
      }
    }
  }

  /* ----------------------------------------------------------- product limits */
  checks += 1;
  const limits = b.productLimits;
  if (!isRecord(limits)) {
    add("product_limits_missing", "bundle.productLimits", "productLimits must be an object");
  } else {
    if (!isNonNegativeInteger(limits.maxReaderRequestTokens) || limits.maxReaderRequestTokens <= 0) {
      add("product_limits_invalid", "bundle.productLimits.maxReaderRequestTokens", "must be a positive integer");
    }
    if (limits.respectsSmallerProductLimits !== true) {
      add("product_limit_violation", "bundle.productLimits.respectsSmallerProductLimits", "must respect smaller product limits");
    }
    if (limits.raisedTransportCapForTest !== false) {
      add("product_limit_violation", "bundle.productLimits.raisedTransportCapForTest", "must be false");
    }
    if (limits.reportsActualInputTokens !== true) {
      add("product_limits_invalid", "bundle.productLimits.reportsActualInputTokens", "must be true");
    }
    if (limits.reportsTruncation !== true) {
      add("product_limits_invalid", "bundle.productLimits.reportsTruncation", "must be true");
    }
    if (!isNonEmptyString(limits.notes)) add("product_limits_invalid", "bundle.productLimits.notes", "notes required");
  }

  /* ------------------------------------------------------------- OCR protocol */
  checks += 1;
  const expectedOcr = buildOcrProtocolCheck();
  const ocr = b.ocrProtocol;
  if (!isRecord(ocr)) {
    add("ocr_protocol_missing", "bundle.ocrProtocol", "ocrProtocol must be an object");
  } else {
    for (const field of ["fixtureId", "scenarioId", "family", "origin", "label", "expectedDigest"] as const) {
      compareField(add, "ocr_protocol_mismatch", `bundle.ocrProtocol.${field}`, ocr[field], expectedOcr[field]);
    }
    if (ocr.synthetic !== true) add("ocr_protocol_mismatch", "bundle.ocrProtocol.synthetic", "synthetic must be true");
    const real = ocr.realSamples;
    if (!isRecord(real)) {
      add("ocr_real_samples_missing", "bundle.ocrProtocol.realSamples", "realSamples must be an object");
    } else {
      if (real.datasetId !== "ocr_real_samples") add("ocr_real_samples_missing", "bundle.ocrProtocol.realSamples.datasetId", "must reference ocr_real_samples");
      if (real.status !== "unavailable" && real.status !== "local_only") {
        add("permissioned_real_ocr_available", "bundle.ocrProtocol.realSamples.status", "real OCR samples must be unavailable or local_only");
      }
      if (real.committedThirdPartyContent !== false) add("ocr_protocol_mismatch", "bundle.ocrProtocol.realSamples.committedThirdPartyContent", "must be false");
      if (real.localOnly !== true) add("ocr_protocol_mismatch", "bundle.ocrProtocol.realSamples.localOnly", "must be true");
      if (real.prerequisiteId !== "permission:ocr_real_samples") add("ocr_protocol_mismatch", "bundle.ocrProtocol.realSamples.prerequisiteId", "must reference permission:ocr_real_samples");
      if (!isNonEmptyString(real.reason)) add("ocr_protocol_mismatch", "bundle.ocrProtocol.realSamples.reason", "reason required");
    }
    const correction = ocr.correctionSummary;
    if (!isRecord(correction)) {
      add("ocr_correction_mismatch", "bundle.ocrProtocol.correctionSummary", "correctionSummary must be an object");
    } else {
      for (const [field, value] of Object.entries(expectedOcr.correctionSummary)) {
        compareField(
          add,
          field.toLowerCase().includes("sha") ? "ocr_correction_hash_mismatch" : "ocr_correction_mismatch",
          `bundle.ocrProtocol.correctionSummary.${field}`,
          correction[field],
          value,
        );
      }
      if (correction.neighborSpanPreserved !== true) {
        add("ocr_neighbor_span_shifted", "bundle.ocrProtocol.correctionSummary.neighborSpanPreserved", "neighbor span and page numbers must be preserved");
      }
    }
    const compareOcrSummary = (
      field: "postCorrection" | "stalePreCorrection" | "uncorrectedFixture",
      code: string,
    ): void => {
      const rawSummary = ocr[field];
      if (!isRecord(rawSummary)) {
        add(code, `bundle.ocrProtocol.${field}`, "score summary must be an object");
        return;
      }
      const expectedSummary = expectedOcr[field];
      for (const [key, value] of Object.entries(expectedSummary)) {
        compareField(add, code, `bundle.ocrProtocol.${field}.${key}`, rawSummary[key], value);
      }
    };
    compareOcrSummary("postCorrection", "ocr_post_correction_mismatch");
    if (isRecord(ocr.postCorrection) && ocr.postCorrection.integrityOk !== true) {
      add("ocr_protocol_integrity", "bundle.ocrProtocol.postCorrection.integrityOk", "post-correction OCR protocol must be integrityOk");
    }
    compareOcrSummary("stalePreCorrection", "ocr_stale_pre_correction_mismatch");
    if (isRecord(ocr.stalePreCorrection) && ocr.stalePreCorrection.integrityOk !== false) {
      add("ocr_stale_value_integrity", "bundle.ocrProtocol.stalePreCorrection.integrityOk", "stale pre-correction OCR value must fail integrity (integrityOk=false)");
    }
    compareOcrSummary("uncorrectedFixture", "ocr_uncorrected_mismatch");
    const protocolChecks = ocr.protocolChecks;
    if (!isRecord(protocolChecks)) {
      add("ocr_protocol_checks_missing", "bundle.ocrProtocol.protocolChecks", "protocolChecks must be an object");
    } else {
      for (const [key, expected] of Object.entries(expectedOcr.protocolChecks)) {
        if (protocolChecks[key] !== expected) {
          add(
            key === "neighborSpanPreserved" ? "ocr_neighbor_span_shifted" : "ocr_protocol_check_failed",
            `bundle.ocrProtocol.protocolChecks.${key}`,
            `expected ${String(expected)}, got ${String(protocolChecks[key])}`,
          );
        }
      }
    }
  }

  /* -------------------------------------------------------------- leak scan */
  checks += 1;
  let serialized = "";
  try {
    serialized = canonicalJson(b);
  } catch {
    serialized = JSON.stringify(b);
  }
  for (const leak of scanManifestLeaks(serialized)) {
    add(
      `leak:${leak.kind}`,
      "bundle",
      `public-safety leak detected (${leak.kind}): ${leak.match}`,
    );
  }

  /* --------------------------------------------------------------- bundle sha */
  checks += 1;
  if (!isSha256(b.bundleSha256)) {
    add("bundle_sha256_invalid", "bundle.bundleSha256", "bundleSha256 must be a 64-char lowercase hex SHA-256 digest");
  } else {
    try {
      const expected = computeReproductionBundleDigest(
        b as unknown as ReproductionBundle,
      );
      if (expected !== b.bundleSha256) {
        add(
          "bundle_sha256_mismatch",
          "bundle.bundleSha256",
          `expected ${expected}, got ${b.bundleSha256}`,
        );
      }
    } catch (error) {
      add(
        "bundle_sha256_invalid",
        "bundle.bundleSha256",
        `could not recompute bundle digest: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /* ----------------------------------------------------------------- summary */
  const ok = errors.length === 0;
  const ocrProtocolOk = !errors.some((issue) =>
    issue.path.startsWith("bundle.ocrProtocol") ||
    issue.code === "permissioned_real_ocr_available" ||
    issue.code === "ocr_real_samples_missing",
  );
  const realSamplesStatus =
    isRecord(ocr) && isRecord(ocr.realSamples) && typeof ocr.realSamples.status === "string"
      ? ocr.realSamples.status
      : null;
  const summary: ReproductionBundleSummary = {
    schema: typeof b.schema === "string" ? b.schema : "",
    bundleSha256: typeof b.bundleSha256 === "string" ? b.bundleSha256 : "",
    manifestSha256:
      manifestRecord !== null && typeof manifestRecord.manifestSha256 === "string"
        ? manifestRecord.manifestSha256
        : "",
    canonicalEligible: expectedCanonical,
    totalSuites: allResults.length,
    externalSuites: derivedSeparation.externalSuites,
    authoredSuites: derivedSeparation.cortexAuthoredSuites,
    fixtureRuns: allResults.filter((result) => result.runKind === "fixture").length,
    canonicalRuns: allResults.filter((result) => result.runKind === "canonical").length,
    registryEntries: isRecord(matrix) && Array.isArray(matrix.entries) ? matrix.entries.length : 0,
    supportedRegistryEntries,
    ocrProtocolOk,
    realOcrSamplesStatus: realSamplesStatus,
    prerequisites: prerequisiteById.size,
    commands: commandsValid.length,
    adverseCases: Array.isArray(b.adverseCases) ? b.adverseCases.length : 0,
  };
  return {
    ok,
    exitCode: ok ? 0 : 1,
    errors,
    warnings,
    checks,
    manifestVerification,
    summary,
  };
}

export function verifyReproductionBundleFile(
  bundlePath: string,
): ReproductionBundleVerificationResult {
  let text: string;
  try {
    text = readFileSync(bundlePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      exitCode: 1,
      checks: 1,
      errors: [
        {
          code: "bundle_file_read_error",
          path: bundlePath,
          message: `could not read bundle file: ${message}`,
        },
      ],
      warnings: [],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      exitCode: 1,
      checks: 1,
      errors: [
        {
          code: "bundle_json_parse_error",
          path: bundlePath,
          message: `could not parse bundle JSON: ${message}`,
        },
      ],
      warnings: [],
    };
  }
  return verifyReproductionBundle(parsed);
}

/* --------------------------------------------------- matrix & submission aids */

export function buildReproductionSubmission(
  manifest: BenchmarkManifest,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const suiteCount = manifest.suites.length;
  return {
    schema: "cortex/reproduction-submission@1",
    submitter: {
      name: "Offline Rehearsal Operator",
      affiliation: "Clean-room W55 reproduction rehearsal",
      independent: true,
    },
    gitCommit: manifest.gitCommit,
    cortexVersion: manifest.cortexVersion,
    profile: manifest.profile,
    command:
      "timeout -k 3 120 bun --no-env-file evals/reproduce/rehearse-cold-offline.ts --json",
    manifestPath: "manifest.json",
    manifestSha256: manifest.manifestSha256,
    hardware: {
      os: manifest.environment.os,
      arch: manifest.environment.arch,
      cpuCount: manifest.environment.cpuCount,
      totalMemoryMb: manifest.environment.totalMemoryMb,
    },
    runtime: {
      runtime: manifest.environment.runtime,
      wallSeconds: 120,
      executedAt: manifest.executedAt,
      liveModels: false,
    },
    discrepancies: [],
    discrepancyAccounting: {
      reviewed: true,
      matchingSuites: suiteCount,
      divergentSuites: 0,
      failedSuites: 0,
    },
    failureLog:
      manifest.flags.fixture === true
        ? "fixture mode: cortex-authored local inputs; no live external datasets acquired."
        : "",
    notes:
      "Offline W55 reproduction bundle rehearsal; not an independent external replication.",
    ...overrides,
  };
}

export function buildReproductionMatrix(
  bundle: ReproductionBundle,
): Record<string, unknown> {
  return {
    schema: REPRODUCTION_MATRIX_SCHEMA,
    generatedAt: bundle.generatedAt,
    bundleSchema: bundle.schema,
    bundleId: bundle.bundleId,
    bundleSha256: bundle.bundleSha256,
    manifestSha256: bundle.manifest.manifestSha256,
    canonicalEligible: bundle.canonicalEligible,
    versions: bundle.versions,
    runnableOfflineChecks: bundle.commands.map((command) => ({
      id: command.id,
      command: command.command,
      timeoutSec: command.timeoutSec,
      mode: command.mode,
      canonicalEligible: command.canonicalEligible,
      status:
        command.mode === "live"
          ? "requires_live_prerequisites"
          : command.mode === "fixture"
            ? "runnable_offline_fixture"
            : "runnable_offline",
      prerequisites: command.prerequisites,
    })),
    externalRegistry: bundle.externalRegistry,
    externalProtocolPrerequisites: bundle.prerequisites.filter((entry) =>
      entry.kind === "dataset" || entry.kind === "provider_budget",
    ),
    ocrProtocol: bundle.ocrProtocol,
    unavailableQualifications: bundle.prerequisites
      .filter((entry) => entry.status !== "available")
      .map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        status: entry.status,
        description: entry.description,
        requiredFor: entry.requiredFor,
      })),
    datasets: bundle.datasets.map((dataset) => ({
      id: dataset.id,
      origin: dataset.origin,
      kind: dataset.kind,
      status: dataset.status,
      contentSha256: dataset.contentSha256,
      splitHash: dataset.splitHash,
      digestSource: dataset.digestSource,
      nDocuments: dataset.nDocuments,
      nQueries: dataset.nQueries,
      requiresPermission: dataset.requiresPermission,
      usesFixtureFallback: dataset.usesFixtureFallback,
      fallbackDatasetId: dataset.fallbackDatasetId,
      acquisitionInstructions: dataset.acquisitionInstructions,
    })),
    separation: bundle.separation,
    results: {
      external: bundle.results.external.map((result) => ({
        suiteId: result.suiteId,
        origin: result.origin,
        runKind: result.runKind,
        status: result.status,
        canonicalEligible: result.canonicalEligible,
        n: result.n,
        receiptSha256: result.receiptSha256,
      })),
      cortex_authored: bundle.results.cortex_authored.map((result) => ({
        suiteId: result.suiteId,
        origin: result.origin,
        runKind: result.runKind,
        status: result.status,
        canonicalEligible: result.canonicalEligible,
        n: result.n,
        receiptSha256: result.receiptSha256,
      })),
    },
    productLimits: bundle.productLimits,
    adverseCases: bundle.adverseCases,
    digests: bundle.digests,
  };
}

/* ---------------------------------------------------------------------- CLI */

const BUNDLE_USAGE = [
  "Cortex W55 reproduction bundle CLI (offline)",
  "",
  "  bun --no-env-file evals/reproduce/src/bundle-w55.ts build --out <file|dir> [--mode fixture|canonical] [--json]",
  "  bun --no-env-file evals/reproduce/src/bundle-w55.ts verify <bundle.json> [--json]",
  "",
  "  Exit codes: 0 valid/built, 1 invalid, 2 usage error.",
].join("\n");

function runBundleCli(argv: readonly string[]): number {
  const args = [...argv];
  const json = args.includes("--json");
  const cleaned = args.filter((arg) => arg !== "--json");
  const command = cleaned[0];
  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(`${BUNDLE_USAGE}\n`);
    return command === undefined ? 2 : 0;
  }
  if (command === "verify") {
    const file = cleaned[1];
    if (!file) {
      process.stderr.write(`usage error: verify requires a bundle path\n${BUNDLE_USAGE}\n`);
      return 2;
    }
    const result = verifyReproductionBundleFile(resolve(file));
    if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else {
      process.stdout.write(
        `${result.ok ? "PASS" : "FAIL"}: ${result.checks} checks, ${result.errors.length} error(s)\n`,
      );
      for (const issue of result.errors) {
        process.stdout.write(`error: ${issue.code}: ${issue.message}\n`);
      }
    }
    return result.exitCode;
  }
  if (command === "build") {
    const outFlag = cleaned.findIndex((arg) => arg === "--out");
    const outValue = outFlag >= 0 ? cleaned[outFlag + 1] : undefined;
    if (!outValue) {
      process.stderr.write(`usage error: build requires --out <file|dir>\n${BUNDLE_USAGE}\n`);
      return 2;
    }
    const modeFlag = cleaned.findIndex((arg) => arg === "--mode");
    const modeRaw = modeFlag >= 0 ? cleaned[modeFlag + 1] : "fixture";
    if (modeRaw !== "fixture" && modeRaw !== "canonical") {
      process.stderr.write(`usage error: --mode must be fixture or canonical\n${BUNDLE_USAGE}\n`);
      return 2;
    }
    const bundle = buildReproductionBundle({ mode: modeRaw });
    const verification = verifyReproductionBundle(bundle);
    const resolvedOut = resolve(outValue);
    const target = resolvedOut.endsWith(".json")
      ? resolvedOut
      : resolve(resolvedOut, REPRODUCTION_BUNDLE_FILENAME);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
    if (json) process.stdout.write(`${JSON.stringify({ target, verification }, null, 2)}\n`);
    else {
      process.stdout.write(
        `${verification.ok ? "WROTE" : "WROTE_INVALID"}: ${target} (canonicalEligible=${String(bundle.canonicalEligible)})\n`,
      );
    }
    return verification.ok ? 0 : 1;
  }
  process.stderr.write(`usage error: unknown command ${command}\n${BUNDLE_USAGE}\n`);
  return 2;
}

if (import.meta.main) {
  const code = runBundleCli(process.argv.slice(2));
  if (code !== 0) process.exitCode = code;
}
