/**
 * Wave 56 §3.3 — external benchmark protocol and validation helpers.
 *
 * Extends the external runner with additive, deterministic protocol checks:
 *
 *   1. Suite contracts for `beir_nfcorpus_full` (second pinned BEIR corpus)
 *      alongside `beir_scifact_full` and `longmemeval_s_full`, official
 *      document/query counts, cache-layout validation and a SHA-256 input
 *      manifest checker.
 *   2. Paired per-query export schema `cortex/external-per-query@1` with exact
 *      `(suiteId, armId, queryId, score, secondaryMetrics, latencyMs,
 *      tokensUsed)` rows and a strict comparator rejecting missing/duplicate
 *      query IDs, mismatched split hashes and fixture/mock promotion.
 *   3. `verifyArmRuntimeIdentity()` confirming that the requested arm actually
 *      executed with the declared embedder/reranker/reader/judge identities and
 *      flagging silent CPU fallback/degradation or unavailable prerequisites.
 *      Unavailable prerequisites are always `unmeasured`, never `pass`.
 *
 * The module performs no network calls, reads no environment variables unless
 * the caller supplies an `env` map, and has no timestamp/random ordering.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { canonicalJson, sha256Hex } from "../../credibility/src/manifest.ts";

/* ----------------------------------------------------------------- schemas */

export const EXTERNAL_PROTOCOL_SCHEMA = "cortex/external-protocol@1" as const;
export const EXTERNAL_INPUT_MANIFEST_SCHEMA =
  "cortex/external-input-manifest@1" as const;
export const EXTERNAL_PER_QUERY_SCHEMA =
  "cortex/external-per-query@1" as const;
export const EXTERNAL_PER_QUERY_COMPARISON_SCHEMA =
  "cortex/external-per-query-comparison@1" as const;
export const ARM_RUNTIME_IDENTITY_SCHEMA =
  "cortex/arm-runtime-identity@1" as const;

export const P56_SUPPORTED_SUITE_IDS = [
  "beir_nfcorpus_full",
  "beir_scifact_full",
  "longmemeval_s_full",
] as const;

export type P56ExternalSuiteId = (typeof P56_SUPPORTED_SUITE_IDS)[number];

const HEX64_RE = /^[0-9a-f]{64}$/u;
const FIXTURE_ID_RE = /^(?:fixture|mock)(?:[._-]|$)/iu;

export type ExternalProtocolErrorCode =
  | "unknown_suite"
  | "invalid_protocol"
  | "cache_layout_invalid"
  | "fixture_promotion"
  | "noncanonical_export"
  | "invalid_export"
  | "invalid_record"
  | "duplicate_query_id"
  | "missing_query_ids"
  | "split_hash_mismatch"
  | "suite_mismatch"
  | "arm_not_found"
  | "invalid_arm"
  | "record_suite_mismatch"
  | "export_sha256_mismatch"
  | "missing_required_file"
  | "unexpected_file"
  | "count_mismatch"
  | "manifest_sha256_mismatch"
  | "prerequisite_unavailable"
  | "unmeasured";

export class ExternalProtocolError extends Error {
  readonly code: ExternalProtocolErrorCode;

  constructor(code: ExternalProtocolErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ExternalProtocolError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function resolveCachePath(cacheDir: string, relativePath: string): string {
  return join(cacheDir, ...relativePath.split("/"));
}

/* ------------------------------------------------------- suite contracts */

export interface P56SuiteExpectedCounts {
  documents: number | null;
  queries: number | null;
  answerableQueries?: number;
  abstentionQueries?: number;
}

export interface P56SuiteContract {
  suiteId: P56ExternalSuiteId;
  origin: "external";
  adapter: "beir" | "longmemeval";
  datasetId: string;
  cacheEntry: string;
  cacheKind: "directory" | "file";
  split: "test" | "s_full";
  expectedCounts: P56SuiteExpectedCounts;
  upstreamUrl: string;
  zipMd5?: string;
  license: string;
  datasetRevision: string;
  requiredCacheFiles: readonly string[];
  digestSidecarNames: readonly string[];
  primaryMetric: string;
  secondaryMetrics: readonly string[];
  arms: readonly string[];
  baselineArm: string | null;
  primaryArm: string | null;
  requiresReader: boolean;
  requiresJudge: boolean;
  zeroLlmEligible: boolean;
  canonicalRules: readonly string[];
}

export const P56_SUITE_CONTRACTS: Readonly<
  Record<P56ExternalSuiteId, P56SuiteContract>
> = {
  beir_nfcorpus_full: {
    suiteId: "beir_nfcorpus_full",
    origin: "external",
    adapter: "beir",
    datasetId: "nfcorpus",
    cacheEntry: "nfcorpus",
    cacheKind: "directory",
    split: "test",
    expectedCounts: { documents: 3_633, queries: 323 },
    upstreamUrl:
      "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/nfcorpus.zip",
    zipMd5: "a89dba18a62ef92f7d323ec890a0d38d",
    license: "CC BY-SA 4.0 (BEIR nfcorpus distribution)",
    datasetRevision: "BEIR NFCorpus test split: 323 judged queries / 3,633 documents",
    requiredCacheFiles: ["corpus.jsonl", "queries.jsonl", "qrels/test.tsv"],
    digestSidecarNames: [
      "beir_nfcorpus_full.sha256",
      "nfcorpus.sha256",
      "nfcorpus.sha256.txt",
    ],
    primaryMetric: "ndcg_cut_10",
    secondaryMetrics: ["recall_10", "recall_100", "mrr_10"],
    arms: ["bm25", "cortex_tier_a", "cortex_tier_b", "cortex_tier_c"],
    baselineArm: "bm25",
    primaryArm: "cortex_tier_a",
    requiresReader: false,
    requiresJudge: false,
    zeroLlmEligible: true,
    canonicalRules: [
      "all 323 official judged test queries over the complete 3,633-document corpus; no query or document slicing",
      "qrels/test.tsv present; SHA-256 input manifest must match the pinned cache files exactly",
      "fixture, mock, sliced or partially fetched caches are never canonical",
    ],
  },
  beir_scifact_full: {
    suiteId: "beir_scifact_full",
    origin: "external",
    adapter: "beir",
    datasetId: "scifact",
    cacheEntry: "scifact",
    cacheKind: "directory",
    split: "test",
    expectedCounts: { documents: 5_183, queries: 300 },
    upstreamUrl:
      "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip",
    zipMd5: "5f7d1de60b170fc8027bb7898e2efca1",
    license: "CC BY-SA 4.0 (BEIR scifact distribution)",
    datasetRevision: "BEIR SciFact test split: 300 judged queries / 5,183 documents",
    requiredCacheFiles: ["corpus.jsonl", "queries.jsonl", "qrels/test.tsv"],
    digestSidecarNames: [
      "beir_scifact_full.sha256",
      "scifact.sha256",
      "scifact.sha256.txt",
    ],
    primaryMetric: "ndcg_cut_10",
    secondaryMetrics: ["recall_10", "recall_100", "mrr_10"],
    arms: ["bm25", "cortex_tier_a", "cortex_tier_b", "cortex_tier_c"],
    baselineArm: "bm25",
    primaryArm: "cortex_tier_a",
    requiresReader: false,
    requiresJudge: false,
    zeroLlmEligible: true,
    canonicalRules: [
      "all 300 official judged test queries over the complete 5,183-document corpus; no query or document slicing",
      "qrels/test.tsv present; SHA-256 input manifest must match the pinned cache files exactly",
      "fixture, mock, sliced or partially fetched caches are never canonical",
    ],
  },
  longmemeval_s_full: {
    suiteId: "longmemeval_s_full",
    origin: "external",
    adapter: "longmemeval",
    datasetId: "longmemeval_s_cleaned",
    cacheEntry: "longmemeval_s_cleaned.json",
    cacheKind: "file",
    split: "s_full",
    expectedCounts: {
      documents: null,
      queries: 500,
      answerableQueries: 470,
      abstentionQueries: 30,
    },
    upstreamUrl: "https://github.com/xiaowu0162/LongMemEval",
    license: "MIT",
    datasetRevision:
      "LongMemEval cleaned (500 questions: 470 answerable + 30 '_abs' abstention)",
    requiredCacheFiles: ["longmemeval_s_cleaned.json"],
    digestSidecarNames: [
      "longmemeval_s_full.sha256",
      "longmemeval_s_cleaned.json.sha256",
      "longmemeval_s_cleaned.sha256",
    ],
    primaryMetric: "session_recall@5",
    secondaryMetrics: [
      "session_recall@10",
      "ndcg@10",
      "turn_hit@5",
      "qa_accuracy",
      "abstention_accuracy",
    ],
    arms: [],
    baselineArm: null,
    primaryArm: null,
    requiresReader: true,
    requiresJudge: true,
    zeroLlmEligible: true,
    canonicalRules: [
      "all 500 cleaned questions: 470 answerable + 30 '_abs' abstention reported separately",
      "full canonical QA requires distinct pinned reader and judge adapters; retrieval-only runs are incomplete",
      "source must be longmemeval_s_cleaned.json from xiaowu0162/longmemeval-cleaned; original/M/oracle files are refused",
      "SHA-256 input manifest must match longmemeval_s_cleaned.json and official question counts",
    ],
  },
};

export function isP56SupportedSuiteId(value: string): value is P56ExternalSuiteId {
  return (P56_SUPPORTED_SUITE_IDS as readonly string[]).includes(value);
}

export function getP56SuiteContract(suiteId: string): P56SuiteContract {
  if (!isP56SupportedSuiteId(suiteId)) {
    throw new ExternalProtocolError(
      "unknown_suite",
      `unsupported external protocol suite "${suiteId}"; supported: ${P56_SUPPORTED_SUITE_IDS.join(", ")}`,
    );
  }
  return P56_SUITE_CONTRACTS[suiteId];
}

export function expectedCacheFilePaths(
  contract: P56SuiteContract,
): string[] {
  if (contract.cacheKind === "file") return [contract.cacheEntry];
  return contract.requiredCacheFiles
    .map((file) => `${contract.cacheEntry}/${file}`)
    .sort(compareStrings);
}

/* ------------------------------------------------ cache layout validation */

export interface ExternalCacheLayoutCounts {
  documents: number | null;
  queries: number | null;
  queryRows: number;
  judgedQueries: number | null;
  qrels: number | null;
  answerableQueries: number | null;
  abstentionQueries: number | null;
  sessions: number | null;
}

export interface ExternalCacheLayoutResult {
  suiteId: P56ExternalSuiteId;
  cacheDir: string;
  cacheEntry: string;
  cacheEntryPath: string;
  cacheEntryPresent: boolean;
  ok: boolean;
  errors: string[];
  missingFiles: string[];
  presentFiles: string[];
  counts: ExternalCacheLayoutCounts | null;
}

export interface ValidateSuiteCacheLayoutOptions {
  /** Enforce official document/query counts from the suite contract (default true). */
  requireOfficialCounts?: boolean;
}

interface JsonlEntry {
  row: Record<string, unknown>;
  line: number;
}

function parseJsonlEntries(
  text: string,
  relativePath: string,
): { entries: JsonlEntry[]; errors: string[] } {
  const entries: JsonlEntry[] = [];
  const errors: string[] = [];
  const lines = text.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? "").trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isRecord(parsed)) {
        errors.push(
          `invalid_row:${relativePath}:${index + 1}: expected JSON object`,
        );
        continue;
      }
      entries.push({ row: parsed, line: index + 1 });
    } catch (error) {
      errors.push(
        `invalid_row:${relativePath}:${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { entries, errors };
}

function rowIdentifier(row: Record<string, unknown>): string | null {
  const raw = row._id ?? row.id;
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return null;
}

const LONG_MEM_EVAL_QUESTION_TYPES = new Set([
  "single-session-user",
  "single-session-assistant",
  "single-session-preference",
  "temporal-reasoning",
  "knowledge-update",
  "multi-session",
]);

function validateBeirCacheLayout(
  contract: P56SuiteContract,
  cacheDir: string,
  options: ValidateSuiteCacheLayoutOptions,
): ExternalCacheLayoutResult {
  const entryPath = join(cacheDir, contract.cacheEntry);
  const errors: string[] = [];
  const missingFiles: string[] = [];
  const presentFiles: string[] = [];
  const resultBase: ExternalCacheLayoutResult = {
    suiteId: contract.suiteId,
    cacheDir,
    cacheEntry: contract.cacheEntry,
    cacheEntryPath: entryPath,
    cacheEntryPresent: existsSync(entryPath),
    ok: false,
    errors,
    missingFiles,
    presentFiles,
    counts: null,
  };
  if (!existsSync(entryPath)) {
    errors.push(`missing_cache_entry:${contract.cacheEntry}`);
    missingFiles.push(...contract.requiredCacheFiles);
    return resultBase;
  }
  let isDirectory = false;
  try {
    isDirectory = statSync(entryPath).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    errors.push(`cache_entry_not_directory:${contract.cacheEntry}`);
    return resultBase;
  }
  for (const file of contract.requiredCacheFiles) {
    const relative = `${contract.cacheEntry}/${file}`;
    if (existsSync(resolveCachePath(cacheDir, relative))) {
      presentFiles.push(relative);
    } else {
      missingFiles.push(relative);
      errors.push(`missing_cache_file:${relative}`);
    }
  }
  if (missingFiles.length > 0) return resultBase;

  const corpusPath = resolveCachePath(cacheDir, `${contract.cacheEntry}/corpus.jsonl`);
  const queriesPath = resolveCachePath(cacheDir, `${contract.cacheEntry}/queries.jsonl`);
  const qrelsPath = resolveCachePath(cacheDir, `${contract.cacheEntry}/qrels/test.tsv`);
  const corpusParsed = parseJsonlEntries(
    readFileSync(corpusPath, "utf8"),
    `${contract.cacheEntry}/corpus.jsonl`,
  );
  const queriesParsed = parseJsonlEntries(
    readFileSync(queriesPath, "utf8"),
    `${contract.cacheEntry}/queries.jsonl`,
  );
  errors.push(...corpusParsed.errors, ...queriesParsed.errors);

  const documentIds = new Set<string>();
  for (const entry of corpusParsed.entries) {
    const id = rowIdentifier(entry.row);
    if (id === null) {
      errors.push(
        `missing_row_field:${contract.cacheEntry}/corpus.jsonl:${entry.line}:id`,
      );
      continue;
    }
    if (documentIds.has(id)) {
      errors.push(
        `duplicate_row_id:${contract.cacheEntry}/corpus.jsonl:${entry.line}:${id}`,
      );
      continue;
    }
    if (typeof entry.row.title !== "string") {
      errors.push(
        `missing_row_field:${contract.cacheEntry}/corpus.jsonl:${entry.line}:title`,
      );
    }
    if (
      typeof entry.row.text !== "string" ||
      entry.row.text.trim().length === 0
    ) {
      errors.push(
        `missing_row_field:${contract.cacheEntry}/corpus.jsonl:${entry.line}:text`,
      );
    }
    documentIds.add(id);
  }

  const queryIds = new Set<string>();
  for (const entry of queriesParsed.entries) {
    const id = rowIdentifier(entry.row);
    if (id === null) {
      errors.push(
        `missing_row_field:${contract.cacheEntry}/queries.jsonl:${entry.line}:id`,
      );
      continue;
    }
    if (queryIds.has(id)) {
      errors.push(
        `duplicate_row_id:${contract.cacheEntry}/queries.jsonl:${entry.line}:${id}`,
      );
      continue;
    }
    if (
      typeof entry.row.text !== "string" ||
      entry.row.text.trim().length === 0
    ) {
      errors.push(
        `missing_row_field:${contract.cacheEntry}/queries.jsonl:${entry.line}:text`,
      );
    }
    queryIds.add(id);
  }

  const qrelsLines = readFileSync(qrelsPath, "utf8").split(/\r?\n/u);
  const qrelQueryIds = new Set<string>();
  let qrelCount = 0;
  for (let index = 0; index < qrelsLines.length; index += 1) {
    const trimmed = (qrelsLines[index] ?? "").trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const lower = trimmed.toLowerCase();
    if (
      lower.startsWith("query-id") ||
      lower.startsWith("query_id") ||
      (lower.startsWith("qid") && lower.includes("doc"))
    ) {
      continue;
    }
    const parts = trimmed.includes("\t")
      ? trimmed.split("\t")
      : trimmed.split(/\s+/u);
    if (parts.length < 3) {
      errors.push(
        `invalid_qrels_row:${contract.cacheEntry}/qrels/test.tsv:${index + 1}: expected 3 columns`,
      );
      continue;
    }
    const queryId = (parts[0] ?? "").trim();
    const docId = (parts[1] ?? "").trim();
    const relevance = Number((parts[2] ?? "").trim());
    if (queryId.length === 0 || docId.length === 0) {
      errors.push(
        `missing_row_field:${contract.cacheEntry}/qrels/test.tsv:${index + 1}:${queryId.length === 0 ? "query-id" : "corpus-id"}`,
      );
      continue;
    }
    if (!Number.isFinite(relevance)) {
      errors.push(
        `invalid_qrels_score:${contract.cacheEntry}/qrels/test.tsv:${index + 1}`,
      );
      continue;
    }
    if (!queryIds.has(queryId)) {
      errors.push(
        `qrels_unknown_query:${contract.cacheEntry}/qrels/test.tsv:${index + 1}:${queryId}`,
      );
      continue;
    }
    if (!documentIds.has(docId)) {
      errors.push(
        `qrels_unknown_document:${contract.cacheEntry}/qrels/test.tsv:${index + 1}:${docId}`,
      );
      continue;
    }
    qrelCount += 1;
    qrelQueryIds.add(queryId);
  }

  const judgedQueries = [...qrelQueryIds].filter((id) => queryIds.has(id)).length;
  const counts: ExternalCacheLayoutCounts = {
    documents: documentIds.size,
    queries: judgedQueries,
    queryRows: queryIds.size,
    judgedQueries,
    qrels: qrelCount,
    answerableQueries: null,
    abstentionQueries: null,
    sessions: null,
  };
  resultBase.counts = counts;

  if (options.requireOfficialCounts !== false) {
    const expected = contract.expectedCounts;
    if (
      expected.documents !== null &&
      counts.documents !== expected.documents
    ) {
      errors.push(
        `count_mismatch:documents: expected ${expected.documents}, got ${counts.documents ?? "null"}`,
      );
    }
    if (expected.queries !== null && counts.queries !== expected.queries) {
      errors.push(
        `count_mismatch:queries: expected ${expected.queries}, got ${counts.queries ?? "null"}`,
      );
    }
  }
  resultBase.ok = errors.length === 0;
  return resultBase;
}

function validateLongMemEvalCacheLayout(
  contract: P56SuiteContract,
  cacheDir: string,
  options: ValidateSuiteCacheLayoutOptions,
): ExternalCacheLayoutResult {
  const entryPath = join(cacheDir, contract.cacheEntry);
  const errors: string[] = [];
  const missingFiles: string[] = [];
  const presentFiles: string[] = [];
  const resultBase: ExternalCacheLayoutResult = {
    suiteId: contract.suiteId,
    cacheDir,
    cacheEntry: contract.cacheEntry,
    cacheEntryPath: entryPath,
    cacheEntryPresent: existsSync(entryPath),
    ok: false,
    errors,
    missingFiles,
    presentFiles,
    counts: null,
  };
  if (!existsSync(entryPath)) {
    errors.push(`missing_cache_entry:${contract.cacheEntry}`);
    missingFiles.push(contract.cacheEntry);
    return resultBase;
  }
  let isFile = false;
  try {
    isFile = statSync(entryPath).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    errors.push(`cache_entry_not_file:${contract.cacheEntry}`);
    return resultBase;
  }
  presentFiles.push(contract.cacheEntry);

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(entryPath, "utf8")) as unknown;
  } catch (error) {
    errors.push(
      `invalid_json:${contract.cacheEntry}:${error instanceof Error ? error.message : String(error)}`,
    );
    return resultBase;
  }

  if (isRecord(raw)) {
    for (const key of [
      "dataset",
      "version",
      "source",
      "sourceFile",
      "source_file",
      "dataset_tag",
      "variant",
      "split",
    ] as const) {
      const value = raw[key];
      if (typeof value !== "string") continue;
      const normalized = value.trim().toLowerCase();
      if (
        normalized === "m" ||
        normalized === "longmemeval_m" ||
        normalized === "longmemeval_m_full" ||
        normalized.includes("oracle") ||
        normalized.includes("original") ||
        normalized.includes("uncleaned") ||
        /longmemeval[_/-]?m(?:[_/-]|$)/u.test(normalized)
      ) {
        errors.push(`wrong_variant:${key}=${value}`);
      }
    }
  }

  let rows: unknown[];
  if (Array.isArray(raw)) {
    rows = raw;
  } else if (isRecord(raw) && Array.isArray(raw.items)) {
    rows = raw.items;
  } else if (isRecord(raw) && Array.isArray(raw.data)) {
    rows = raw.data;
  } else {
    errors.push(`missing_rows:${contract.cacheEntry}: expected JSON array or wrapper.items`);
    rows = [];
  }
  if (rows.length === 0 && errors.length === 0) {
    errors.push(`empty_dataset:${contract.cacheEntry}`);
  }

  const questionIds = new Set<string>();
  let answerable = 0;
  let abstention = 0;
  let sessions = 0;
  rows.forEach((rawRow, index) => {
    if (!isRecord(rawRow)) {
      errors.push(`invalid_row:${contract.cacheEntry}:item[${index}]: expected object`);
      return;
    }
    const id = nonEmptyString(rawRow.question_id);
    if (id === null) {
      errors.push(
        `missing_row_field:${contract.cacheEntry}:item[${index}]:question_id`,
      );
      return;
    }
    if (questionIds.has(id)) {
      errors.push(`duplicate_row_id:${contract.cacheEntry}:item[${index}]:${id}`);
      return;
    }
    questionIds.add(id);
    if (nonEmptyString(rawRow.question) === null) {
      errors.push(
        `missing_row_field:${contract.cacheEntry}:item[${index}]:question`,
      );
    }
    const isAbstention = id.endsWith("_abs");
    if (isAbstention) {
      abstention += 1;
    } else {
      const typeRaw = rawRow.question_type;
      const type = typeof typeRaw === "string" ? typeRaw.trim().toLowerCase() : "";
      if (!LONG_MEM_EVAL_QUESTION_TYPES.has(type)) {
        errors.push(
          `unsupported_question_type:${contract.cacheEntry}:item[${index}]:${JSON.stringify(typeRaw)}`,
        );
      }
      answerable += 1;
    }
    if (Array.isArray(rawRow.haystack_sessions)) {
      sessions += rawRow.haystack_sessions.length;
    }
  });

  const total = questionIds.size;
  const counts: ExternalCacheLayoutCounts = {
    documents: null,
    queries: total,
    queryRows: rows.length,
    judgedQueries: null,
    qrels: null,
    answerableQueries: answerable,
    abstentionQueries: abstention,
    sessions,
  };
  resultBase.counts = counts;

  if (options.requireOfficialCounts !== false) {
    const expected = contract.expectedCounts;
    if (expected.queries !== null && total !== expected.queries) {
      errors.push(
        `count_mismatch:queries: expected ${expected.queries}, got ${total}`,
      );
    }
    if (
      expected.answerableQueries !== undefined &&
      answerable !== expected.answerableQueries
    ) {
      errors.push(
        `count_mismatch:answerableQueries: expected ${expected.answerableQueries}, got ${answerable}`,
      );
    }
    if (
      expected.abstentionQueries !== undefined &&
      abstention !== expected.abstentionQueries
    ) {
      errors.push(
        `count_mismatch:abstentionQueries: expected ${expected.abstentionQueries}, got ${abstention}`,
      );
    }
  }
  resultBase.ok = errors.length === 0;
  return resultBase;
}

export function validateSuiteCacheLayout(
  suiteId: P56ExternalSuiteId,
  cacheDir: string,
  options: ValidateSuiteCacheLayoutOptions = {},
): ExternalCacheLayoutResult {
  const contract = getP56SuiteContract(suiteId);
  return contract.adapter === "beir"
    ? validateBeirCacheLayout(contract, cacheDir, options)
    : validateLongMemEvalCacheLayout(contract, cacheDir, options);
}

/* --------------------------------------------- SHA-256 input manifest */

export interface ExternalInputManifestFile {
  path: string;
  sha256: string;
  bytes?: number;
}

export interface ExternalInputManifestCounts {
  documents: number | null;
  queries: number | null;
  answerableQueries?: number;
  abstentionQueries?: number;
  sessions?: number;
  queryRows?: number;
  qrels?: number;
}

export interface ExternalInputManifest {
  schema: typeof EXTERNAL_INPUT_MANIFEST_SCHEMA;
  suiteId: P56ExternalSuiteId;
  origin: "external";
  fixture: false;
  files: ExternalInputManifestFile[];
  counts: ExternalInputManifestCounts;
  manifestSha256: string;
}

export interface ExternalInputManifestVerification {
  ok: boolean;
  suiteId: P56ExternalSuiteId | null;
  errors: string[];
  manifestSha256: string | null;
  canonicalEligible: boolean;
}

function normalizeManifestCounts(
  counts: ExternalInputManifestCounts,
): ExternalInputManifestCounts {
  const normalized: ExternalInputManifestCounts = {
    documents: counts.documents,
    queries: counts.queries,
  };
  if (counts.answerableQueries !== undefined) {
    normalized.answerableQueries = counts.answerableQueries;
  }
  if (counts.abstentionQueries !== undefined) {
    normalized.abstentionQueries = counts.abstentionQueries;
  }
  if (counts.sessions !== undefined) normalized.sessions = counts.sessions;
  if (counts.queryRows !== undefined) normalized.queryRows = counts.queryRows;
  if (counts.qrels !== undefined) normalized.qrels = counts.qrels;
  return normalized;
}

function manifestDigestPayload(manifest: {
  suiteId: P56ExternalSuiteId;
  files: readonly ExternalInputManifestFile[];
  counts: ExternalInputManifestCounts;
}): Record<string, unknown> {
  return {
    schema: EXTERNAL_INPUT_MANIFEST_SCHEMA,
    suiteId: manifest.suiteId,
    origin: "external",
    fixture: false,
    files: [...manifest.files]
      .map((file) => ({
        path: file.path,
        sha256: file.sha256,
        ...(file.bytes !== undefined ? { bytes: file.bytes } : {}),
      }))
      .sort((left, right) => compareStrings(left.path, right.path)),
    counts: normalizeManifestCounts(manifest.counts),
  };
}

export function sealInputManifest(input: {
  suiteId: P56ExternalSuiteId;
  files: readonly ExternalInputManifestFile[];
  counts: ExternalInputManifestCounts;
}): ExternalInputManifest {
  const contract = getP56SuiteContract(input.suiteId);
  if (!Array.isArray(input.files) || input.files.length === 0) {
    throw new ExternalProtocolError(
      "invalid_protocol",
      `input manifest for ${contract.suiteId} needs at least one file`,
    );
  }
  const seenPaths = new Set<string>();
  const files: ExternalInputManifestFile[] = [];
  for (const raw of input.files) {
    const path = nonEmptyString(raw?.path);
    if (path === null) {
      throw new ExternalProtocolError("invalid_protocol", "input manifest file needs non-empty path");
    }
    if (seenPaths.has(path)) {
      throw new ExternalProtocolError(
        "invalid_protocol",
        `duplicate input manifest path ${path}`,
      );
    }
    seenPaths.add(path);
    const sha = nonEmptyString(raw.sha256)?.toLowerCase() ?? "";
    if (!HEX64_RE.test(sha)) {
      throw new ExternalProtocolError(
        "invalid_protocol",
        `input manifest sha256 for ${path} must be 64-char lowercase hex`,
      );
    }
    if (
      raw.bytes !== undefined &&
      (!Number.isInteger(raw.bytes) || raw.bytes < 0)
    ) {
      throw new ExternalProtocolError(
        "invalid_protocol",
        `input manifest bytes for ${path} must be a non-negative integer`,
      );
    }
    files.push({
      path,
      sha256: sha,
      ...(raw.bytes !== undefined ? { bytes: raw.bytes } : {}),
    });
  }
  files.sort((left, right) => compareStrings(left.path, right.path));
  const counts = normalizeManifestCounts(input.counts);
  const payload = manifestDigestPayload({ suiteId: input.suiteId, files, counts });
  const manifestSha256 = sha256Hex(canonicalJson(payload));
  return {
    schema: EXTERNAL_INPUT_MANIFEST_SCHEMA,
    suiteId: input.suiteId,
    origin: "external",
    fixture: false,
    files,
    counts,
    manifestSha256,
  };
}

function manifestCountsFromLayout(
  layout: ExternalCacheLayoutCounts,
): ExternalInputManifestCounts {
  const counts: ExternalInputManifestCounts = {
    documents: layout.documents,
    queries: layout.queries,
  };
  if (layout.answerableQueries !== null) {
    counts.answerableQueries = layout.answerableQueries;
  }
  if (layout.abstentionQueries !== null) {
    counts.abstentionQueries = layout.abstentionQueries;
  }
  if (layout.sessions !== null) counts.sessions = layout.sessions;
  if (layout.queryRows > 0) counts.queryRows = layout.queryRows;
  if (layout.qrels !== null) counts.qrels = layout.qrels;
  return counts;
}

export function computeInputManifest(
  suiteId: P56ExternalSuiteId,
  cacheDir: string,
): ExternalInputManifest {
  const contract = getP56SuiteContract(suiteId);
  const layout = validateSuiteCacheLayout(suiteId, cacheDir, {
    requireOfficialCounts: true,
  });
  if (!layout.ok || layout.counts === null) {
    throw new ExternalProtocolError(
      "cache_layout_invalid",
      `${suiteId} cache layout is invalid: ${layout.errors.join("; ")}`,
    );
  }
  const files: ExternalInputManifestFile[] = [];
  for (const relativePath of expectedCacheFilePaths(contract)) {
    const absolutePath = resolveCachePath(cacheDir, relativePath);
    const bytes = readFileSync(absolutePath);
    files.push({
      path: relativePath,
      sha256: sha256Hex(bytes),
      bytes: bytes.length,
    });
  }
  return sealInputManifest({
    suiteId,
    files,
    counts: manifestCountsFromLayout(layout.counts),
  });
}

function validateManifestPath(path: unknown): string | null {
  const value = nonEmptyString(path);
  if (value === null) return null;
  if (value.startsWith("/") || value.includes("\\")) return null;
  const segments = value.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === ".." || segment === ".")) {
    return null;
  }
  return value;
}

export function verifyInputManifest(
  manifest: unknown,
  options: { suiteId?: P56ExternalSuiteId; cacheDir?: string } = {},
): ExternalInputManifestVerification {
  const errors: string[] = [];
  const result: ExternalInputManifestVerification = {
    ok: false,
    suiteId: null,
    errors,
    manifestSha256: null,
    canonicalEligible: false,
  };
  if (!isRecord(manifest)) {
    errors.push("invalid_manifest: expected object");
    return result;
  }
  if (manifest.schema !== EXTERNAL_INPUT_MANIFEST_SCHEMA) {
    errors.push(
      `invalid_schema: expected ${EXTERNAL_INPUT_MANIFEST_SCHEMA}, got ${JSON.stringify(manifest.schema)}`,
    );
  }
  const suiteIdRaw = nonEmptyString(manifest.suiteId);
  if (suiteIdRaw === null || !isP56SupportedSuiteId(suiteIdRaw)) {
    errors.push(`unknown_suite:${String(manifest.suiteId)}`);
    if (FIXTURE_ID_RE.test(String(manifest.suiteId ?? ""))) {
      errors.push(`fixture_promotion:${String(manifest.suiteId)}`);
    }
    return result;
  }
  const suiteId = suiteIdRaw;
  result.suiteId = suiteId;
  if (options.suiteId !== undefined && options.suiteId !== suiteId) {
    errors.push(
      `suite_mismatch: expected ${options.suiteId}, got ${suiteId}`,
    );
  }
  const contract = P56_SUITE_CONTRACTS[suiteId];

  if (manifest.origin !== "external") {
    errors.push(`fixture_promotion:origin=${JSON.stringify(manifest.origin)}`);
  }
  if (manifest.fixture !== false) {
    errors.push(`fixture_promotion:fixture=${JSON.stringify(manifest.fixture)}`);
  }
  if (FIXTURE_ID_RE.test(suiteId)) {
    errors.push(`fixture_promotion:suiteId=${suiteId}`);
  }

  const files: ExternalInputManifestFile[] = [];
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    errors.push("missing_required_files: files must be a non-empty array");
  } else {
    const seen = new Set<string>();
    manifest.files.forEach((raw, index) => {
      if (!isRecord(raw)) {
        errors.push(`invalid_file_entry:files[${index}]`);
        return;
      }
      const path = validateManifestPath(raw.path);
      if (path === null) {
        errors.push(`invalid_file_path:files[${index}]:${JSON.stringify(raw.path)}`);
        return;
      }
      if (seen.has(path)) {
        errors.push(`duplicate_file_path:${path}`);
        return;
      }
      seen.add(path);
      const sha = nonEmptyString(raw.sha256) ?? "";
      if (!HEX64_RE.test(sha)) {
        errors.push(`invalid_file_sha256:${path}`);
      }
      if (
        raw.bytes !== undefined &&
        (typeof raw.bytes !== "number" ||
          !Number.isInteger(raw.bytes) ||
          raw.bytes < 0)
      ) {
        errors.push(`invalid_file_bytes:${path}`);
      }
      files.push({
        path,
        sha256: sha,
        ...(typeof raw.bytes === "number" ? { bytes: raw.bytes } : {}),
      });
    });

    const requiredPaths = expectedCacheFilePaths(contract);
    const requiredSet = new Set(requiredPaths);
    for (const required of requiredPaths) {
      if (!seen.has(required)) {
        errors.push(`missing_required_file:${required}`);
      }
    }
    for (const path of [...seen].sort(compareStrings)) {
      if (!requiredSet.has(path)) {
        errors.push(`unexpected_file:${path}`);
      }
    }
  }

  let counts: ExternalInputManifestCounts | null = null;
  if (!isRecord(manifest.counts)) {
    errors.push("missing_counts");
  } else {
    const rawCounts = manifest.counts;
    const documents =
      rawCounts.documents === null
        ? null
        : typeof rawCounts.documents === "number" &&
            Number.isInteger(rawCounts.documents) &&
            rawCounts.documents >= 0
          ? rawCounts.documents
          : Number.NaN;
    const queries =
      rawCounts.queries === null
        ? null
        : typeof rawCounts.queries === "number" &&
            Number.isInteger(rawCounts.queries) &&
            rawCounts.queries >= 0
          ? rawCounts.queries
          : Number.NaN;
    if (Number.isNaN(documents)) errors.push("invalid_counts:documents");
    if (Number.isNaN(queries)) errors.push("invalid_counts:queries");
    const optionalCount = (
      key: "answerableQueries" | "abstentionQueries" | "sessions" | "queryRows" | "qrels",
    ): number | undefined => {
      const value = rawCounts[key];
      if (value === undefined) return undefined;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        errors.push(`invalid_counts:${key}`);
        return undefined;
      }
      return value;
    };
    const answerableQueries = optionalCount("answerableQueries");
    const abstentionQueries = optionalCount("abstentionQueries");
    const sessions = optionalCount("sessions");
    const queryRows = optionalCount("queryRows");
    const qrels = optionalCount("qrels");
    counts = normalizeManifestCounts({
      documents: Number.isNaN(documents) ? null : documents,
      queries: Number.isNaN(queries) ? null : queries,
      ...(answerableQueries !== undefined ? { answerableQueries } : {}),
      ...(abstentionQueries !== undefined ? { abstentionQueries } : {}),
      ...(sessions !== undefined ? { sessions } : {}),
      ...(queryRows !== undefined ? { queryRows } : {}),
      ...(qrels !== undefined ? { qrels } : {}),
    });
    const expected = contract.expectedCounts;
    if (expected.documents !== null) {
      if (counts.documents !== expected.documents) {
        errors.push(
          `count_mismatch:documents: expected ${expected.documents}, got ${counts.documents ?? "null"}`,
        );
      }
    } else if (counts.documents !== null) {
      errors.push(
        `count_mismatch:documents: expected null, got ${counts.documents}`,
      );
    }
    if (expected.queries !== null && counts.queries !== expected.queries) {
      errors.push(
        `count_mismatch:queries: expected ${expected.queries}, got ${counts.queries ?? "null"}`,
      );
    }
    if (
      expected.answerableQueries !== undefined &&
      counts.answerableQueries !== expected.answerableQueries
    ) {
      errors.push(
        `count_mismatch:answerableQueries: expected ${expected.answerableQueries}, got ${counts.answerableQueries ?? "null"}`,
      );
    }
    if (
      expected.abstentionQueries !== undefined &&
      counts.abstentionQueries !== expected.abstentionQueries
    ) {
      errors.push(
        `count_mismatch:abstentionQueries: expected ${expected.abstentionQueries}, got ${counts.abstentionQueries ?? "null"}`,
      );
    }
  }

  const storedSha = nonEmptyString(manifest.manifestSha256) ?? "";
  result.manifestSha256 = HEX64_RE.test(storedSha) ? storedSha : null;
  if (!HEX64_RE.test(storedSha)) {
    errors.push("invalid_manifest_sha256");
  }
  if (counts !== null && Array.isArray(manifest.files)) {
    const expectedDigest = sha256Hex(
      canonicalJson(manifestDigestPayload({ suiteId, files, counts })),
    );
    if (HEX64_RE.test(storedSha) && storedSha !== expectedDigest) {
      errors.push(
        `manifest_sha256_mismatch: expected ${expectedDigest}, got ${storedSha}`,
      );
    }
    if (options.cacheDir !== undefined) {
      const layout = validateSuiteCacheLayout(suiteId, options.cacheDir, {
        requireOfficialCounts: true,
      });
      if (!layout.ok) {
        errors.push(
          `cache_layout_invalid:${layout.errors.join("; ")}`,
        );
      } else if (layout.counts !== null) {
        const actual = manifestCountsFromLayout(layout.counts);
        for (const key of [
          "documents",
          "queries",
          "answerableQueries",
          "abstentionQueries",
        ] as const) {
          if (counts[key] !== actual[key]) {
            errors.push(
              `count_mismatch:${key}: manifest ${counts[key] ?? "null"}, cache ${actual[key] ?? "null"}`,
            );
          }
        }
      }
      for (const file of files) {
        const absolute = resolveCachePath(options.cacheDir, file.path);
        if (!existsSync(absolute)) {
          errors.push(`file_missing:${file.path}`);
          continue;
        }
        const bytes = readFileSync(absolute);
        const actualSha = sha256Hex(bytes);
        if (HEX64_RE.test(file.sha256) && file.sha256 !== actualSha) {
          errors.push(
            `file_sha256_mismatch:${file.path}: expected ${file.sha256}, got ${actualSha}`,
          );
        }
        if (file.bytes !== undefined && file.bytes !== bytes.length) {
          errors.push(
            `file_size_mismatch:${file.path}: expected ${file.bytes}, got ${bytes.length}`,
          );
        }
      }
    }
  }

  result.ok = errors.length === 0;
  result.canonicalEligible = result.ok;
  return result;
}

/* -------------------------------------- paired per-query export schema */

export interface ExternalPerQueryRecord {
  suiteId: string;
  armId: string;
  queryId: string;
  score: number;
  secondaryMetrics: Record<string, number>;
  latencyMs: number;
  tokensUsed: number;
}

export interface ExternalPerQueryRecordInput {
  suiteId?: string;
  armId: string;
  queryId: string;
  score: number;
  secondaryMetrics?: Record<string, number>;
  latencyMs: number;
  tokensUsed: number;
}

export interface ExternalPerQueryExport {
  schema: typeof EXTERNAL_PER_QUERY_SCHEMA;
  suiteId: string;
  origin: "external" | "cortex_authored";
  fixture: boolean;
  mock: boolean;
  canonicalEligible: boolean;
  splitHash: string;
  records: ExternalPerQueryRecord[];
  exportSha256: string;
}

export interface CreatePerQueryExportInput {
  suiteId: string;
  origin?: "external" | "cortex_authored";
  fixture?: boolean;
  mock?: boolean;
  canonicalEligible?: boolean;
  splitHash: string;
  records: readonly ExternalPerQueryRecordInput[];
}

const PER_QUERY_EXPORT_KEYS = new Set([
  "schema",
  "suiteId",
  "origin",
  "fixture",
  "mock",
  "canonicalEligible",
  "splitHash",
  "records",
  "exportSha256",
]);

const PER_QUERY_RECORD_KEYS = new Set([
  "suiteId",
  "armId",
  "queryId",
  "score",
  "secondaryMetrics",
  "latencyMs",
  "tokensUsed",
]);

function normalizeSecondaryMetrics(
  raw: unknown,
  label: string,
): Record<string, number> {
  if (raw === undefined) return {};
  if (!isRecord(raw)) {
    throw new ExternalProtocolError(
      "invalid_record",
      `${label}.secondaryMetrics must be an object of finite numbers`,
    );
  }
  const sortedKeys = Object.keys(raw).sort(compareStrings);
  const normalized: Record<string, number> = {};
  for (const key of sortedKeys) {
    if (key.trim().length === 0) {
      throw new ExternalProtocolError(
        "invalid_record",
        `${label}.secondaryMetrics contains an empty metric name`,
      );
    }
    const value = raw[key];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new ExternalProtocolError(
        "invalid_record",
        `${label}.secondaryMetrics.${key} must be a finite number`,
      );
    }
    normalized[key] = value;
  }
  return normalized;
}

interface NormalizedPerQueryRecordFields {
  suiteId: string;
  armId: string;
  queryId: string;
  score: number;
  secondaryMetrics: Record<string, number>;
  latencyMs: number;
  tokensUsed: number;
}

function validatePerQueryRecordInput(
  raw: ExternalPerQueryRecordInput,
  exportSuiteId: string,
  canonical: boolean,
  index: number,
): NormalizedPerQueryRecordFields {
  if (!isRecord(raw)) {
    throw new ExternalProtocolError(
      "invalid_record",
      `records[${index}] must be an object`,
    );
  }
  const record = raw as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!PER_QUERY_RECORD_KEYS.has(key)) {
      throw new ExternalProtocolError(
        "invalid_record",
        `records[${index}] has unknown field ${key}`,
      );
    }
  }
  const suiteId =
    record.suiteId === undefined
      ? exportSuiteId
      : nonEmptyString(record.suiteId) ?? "";
  if (suiteId !== exportSuiteId) {
    throw new ExternalProtocolError(
      "record_suite_mismatch",
      `records[${index}].suiteId ${JSON.stringify(record.suiteId)} != export suiteId ${exportSuiteId}`,
    );
  }
  const armId = nonEmptyString(record.armId);
  if (armId === null) {
    throw new ExternalProtocolError(
      "invalid_record",
      `records[${index}].armId must be a non-empty string`,
    );
  }
  const queryId = nonEmptyString(record.queryId);
  if (queryId === null) {
    throw new ExternalProtocolError(
      "invalid_record",
      `records[${index}].queryId must be a non-empty string`,
    );
  }
  const score = record.score;
  if (typeof score !== "number" || !Number.isFinite(score)) {
    throw new ExternalProtocolError(
      "invalid_record",
      `records[${index}].score must be a finite number`,
    );
  }
  const latencyMs = record.latencyMs;
  if (
    typeof latencyMs !== "number" ||
    !Number.isFinite(latencyMs) ||
    latencyMs < 0
  ) {
    throw new ExternalProtocolError(
      "invalid_record",
      `records[${index}].latencyMs must be a finite non-negative number`,
    );
  }
  const tokensUsed = record.tokensUsed;
  if (
    typeof tokensUsed !== "number" ||
    !Number.isInteger(tokensUsed) ||
    tokensUsed < 0
  ) {
    throw new ExternalProtocolError(
      "invalid_record",
      `records[${index}].tokensUsed must be a non-negative integer`,
    );
  }
  if (canonical && (FIXTURE_ID_RE.test(queryId) || FIXTURE_ID_RE.test(armId))) {
    throw new ExternalProtocolError(
      "fixture_promotion",
      `canonical export contains fixture/mock identifier (armId=${JSON.stringify(armId)}, queryId=${JSON.stringify(queryId)})`,
    );
  }
  return {
    suiteId,
    armId,
    queryId,
    score,
    secondaryMetrics: normalizeSecondaryMetrics(
      record.secondaryMetrics,
      `records[${index}]`,
    ),
    latencyMs,
    tokensUsed,
  };
}

function perQueryPayload(exportData: {
  suiteId: string;
  origin: "external" | "cortex_authored";
  fixture: boolean;
  mock: boolean;
  canonicalEligible: boolean;
  splitHash: string;
  records: readonly ExternalPerQueryRecord[];
}): Record<string, unknown> {
  return {
    schema: EXTERNAL_PER_QUERY_SCHEMA,
    suiteId: exportData.suiteId,
    origin: exportData.origin,
    fixture: exportData.fixture,
    mock: exportData.mock,
    canonicalEligible: exportData.canonicalEligible,
    splitHash: exportData.splitHash,
    records: exportData.records,
  };
}

function sortPerQueryRecords(
  records: readonly ExternalPerQueryRecord[],
): ExternalPerQueryRecord[] {
  return [...records].sort(
    (left, right) =>
      compareStrings(left.armId, right.armId) ||
      compareStrings(left.queryId, right.queryId),
  );
}

export function createPerQueryExport(
  input: CreatePerQueryExportInput,
): ExternalPerQueryExport {
  if (!isRecord(input)) {
    throw new ExternalProtocolError("invalid_export", "export input must be an object");
  }
  const suiteId = nonEmptyString(input.suiteId);
  if (suiteId === null) {
    throw new ExternalProtocolError("invalid_export", "suiteId must be a non-empty string");
  }
  if (!HEX64_RE.test(input.splitHash ?? "")) {
    throw new ExternalProtocolError(
      "invalid_export",
      "splitHash must be a 64-char lowercase hex SHA-256",
    );
  }
  const fixtureLike = input.fixture === true || FIXTURE_ID_RE.test(suiteId);
  const mockLike =
    input.mock === true || /^mock(?:[._-]|$)/iu.test(suiteId);
  if (fixtureLike || mockLike) {
    if (input.origin === "external") {
      throw new ExternalProtocolError(
        "fixture_promotion",
        "fixture/mock export cannot declare external origin",
      );
    }
  }
  const origin =
    input.origin ?? (fixtureLike || mockLike ? "cortex_authored" : "external");
  if ((fixtureLike || mockLike) && origin !== "cortex_authored") {
    throw new ExternalProtocolError(
      "fixture_promotion",
      "fixture/mock export must use cortex_authored origin",
    );
  }
  const canonicalEligible =
    input.canonicalEligible ?? (!fixtureLike && !mockLike && origin === "external");
  if (
    canonicalEligible &&
    (fixtureLike || mockLike || origin !== "external")
  ) {
    throw new ExternalProtocolError(
      "fixture_promotion",
      "fixture/mock export cannot be promoted to canonicalEligible=true",
    );
  }
  if (!Array.isArray(input.records) || input.records.length === 0) {
    throw new ExternalProtocolError(
      "invalid_export",
      "records must be a non-empty array",
    );
  }
  const seen = new Set<string>();
  const records: ExternalPerQueryRecord[] = [];
  input.records.forEach((raw, index) => {
    const record = validatePerQueryRecordInput(
      raw,
      suiteId,
      canonicalEligible,
      index,
    );
    const key = `${record.armId}\u0000${record.queryId}`;
    if (seen.has(key)) {
      throw new ExternalProtocolError(
        "duplicate_query_id",
        `duplicate (armId, queryId) in export: (${record.armId}, ${record.queryId})`,
      );
    }
    seen.add(key);
    records.push({
      suiteId: record.suiteId,
      armId: record.armId,
      queryId: record.queryId,
      score: record.score,
      secondaryMetrics: record.secondaryMetrics,
      latencyMs: record.latencyMs,
      tokensUsed: record.tokensUsed,
    });
  });
  const sortedRecords = sortPerQueryRecords(records);
  const base = {
    suiteId,
    origin,
    fixture: fixtureLike,
    mock: mockLike,
    canonicalEligible,
    splitHash: input.splitHash,
    records: sortedRecords,
  };
  const exportSha256 = sha256Hex(canonicalJson(perQueryPayload(base)));
  return {
    schema: EXTERNAL_PER_QUERY_SCHEMA,
    suiteId,
    origin,
    fixture: fixtureLike,
    mock: mockLike,
    canonicalEligible,
    splitHash: input.splitHash,
    records: sortedRecords,
    exportSha256,
  };
}

export function parsePerQueryExport(raw: unknown): ExternalPerQueryExport {
  if (!isRecord(raw)) {
    throw new ExternalProtocolError("invalid_export", "export must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!PER_QUERY_EXPORT_KEYS.has(key)) {
      throw new ExternalProtocolError(
        "invalid_export",
        `unknown export field ${key}`,
      );
    }
  }
  if (raw.schema !== EXTERNAL_PER_QUERY_SCHEMA) {
    throw new ExternalProtocolError(
      "invalid_export",
      `expected schema ${EXTERNAL_PER_QUERY_SCHEMA}, got ${JSON.stringify(raw.schema)}`,
    );
  }
  const suiteId = nonEmptyString(raw.suiteId);
  if (suiteId === null) {
    throw new ExternalProtocolError("invalid_export", "suiteId must be a non-empty string");
  }
  if (raw.origin !== "external" && raw.origin !== "cortex_authored") {
    throw new ExternalProtocolError(
      "invalid_export",
      `origin must be external or cortex_authored, got ${JSON.stringify(raw.origin)}`,
    );
  }
  if (typeof raw.fixture !== "boolean" || typeof raw.mock !== "boolean") {
    throw new ExternalProtocolError(
      "invalid_export",
      "fixture and mock must be booleans",
    );
  }
  if (typeof raw.canonicalEligible !== "boolean") {
    throw new ExternalProtocolError(
      "invalid_export",
      "canonicalEligible must be a boolean",
    );
  }
  if (typeof raw.splitHash !== "string" || !HEX64_RE.test(raw.splitHash)) {
    throw new ExternalProtocolError(
      "invalid_export",
      "splitHash must be a 64-char lowercase hex SHA-256",
    );
  }
  const fixtureLike = raw.fixture || FIXTURE_ID_RE.test(suiteId);
  const mockLike = raw.mock || /^mock(?:[._-]|$)/iu.test(suiteId);
  if (raw.canonicalEligible) {
    if (raw.origin !== "external" || fixtureLike || mockLike) {
      throw new ExternalProtocolError(
        "fixture_promotion",
        "canonicalEligible export requires external origin and no fixture/mock provenance",
      );
    }
  }
  if ((fixtureLike || mockLike) && raw.origin !== "cortex_authored") {
    throw new ExternalProtocolError(
      "fixture_promotion",
      "fixture/mock export must declare cortex_authored origin",
    );
  }
  if (!Array.isArray(raw.records) || raw.records.length === 0) {
    throw new ExternalProtocolError(
      "invalid_export",
      "records must be a non-empty array",
    );
  }
  const seen = new Set<string>();
  const records: ExternalPerQueryRecord[] = [];
  raw.records.forEach((rawRecord, index) => {
    if (!isRecord(rawRecord)) {
      throw new ExternalProtocolError(
        "invalid_record",
        `records[${index}] must be an object`,
      );
    }
    for (const key of Object.keys(rawRecord)) {
      if (!PER_QUERY_RECORD_KEYS.has(key)) {
        throw new ExternalProtocolError(
          "invalid_record",
          `records[${index}] has unknown field ${key}`,
        );
      }
    }
    const recordSuiteId = nonEmptyString(rawRecord.suiteId);
    if (recordSuiteId === null || recordSuiteId !== suiteId) {
      throw new ExternalProtocolError(
        "record_suite_mismatch",
        `records[${index}].suiteId ${JSON.stringify(rawRecord.suiteId)} != export suiteId ${suiteId}`,
      );
    }
    const armId = nonEmptyString(rawRecord.armId);
    const queryId = nonEmptyString(rawRecord.queryId);
    if (armId === null || queryId === null) {
      throw new ExternalProtocolError(
        "invalid_record",
        `records[${index}] needs non-empty armId and queryId`,
      );
    }
    const score = rawRecord.score;
    if (typeof score !== "number" || !Number.isFinite(score)) {
      throw new ExternalProtocolError(
        "invalid_record",
        `records[${index}].score must be a finite number`,
      );
    }
    const latencyMs = rawRecord.latencyMs;
    if (
      typeof latencyMs !== "number" ||
      !Number.isFinite(latencyMs) ||
      latencyMs < 0
    ) {
      throw new ExternalProtocolError(
        "invalid_record",
        `records[${index}].latencyMs must be a finite non-negative number`,
      );
    }
    const tokensUsed = rawRecord.tokensUsed;
    if (
      typeof tokensUsed !== "number" ||
      !Number.isInteger(tokensUsed) ||
      tokensUsed < 0
    ) {
      throw new ExternalProtocolError(
        "invalid_record",
        `records[${index}].tokensUsed must be a non-negative integer`,
      );
    }
    if (
      raw.canonicalEligible &&
      (FIXTURE_ID_RE.test(queryId) || FIXTURE_ID_RE.test(armId))
    ) {
      throw new ExternalProtocolError(
        "fixture_promotion",
        `canonical export contains fixture/mock identifier (armId=${JSON.stringify(armId)}, queryId=${JSON.stringify(queryId)})`,
      );
    }
    const key = `${armId}\u0000${queryId}`;
    if (seen.has(key)) {
      throw new ExternalProtocolError(
        "duplicate_query_id",
        `duplicate (armId, queryId) in export: (${armId}, ${queryId})`,
      );
    }
    seen.add(key);
    records.push({
      suiteId,
      armId,
      queryId,
      score,
      secondaryMetrics: normalizeSecondaryMetrics(
        rawRecord.secondaryMetrics,
        `records[${index}]`,
      ),
      latencyMs,
      tokensUsed,
    });
  });
  const sortedRecords = sortPerQueryRecords(records);
  const parsedOrigin: "external" | "cortex_authored" =
    raw.origin === "cortex_authored" ? "cortex_authored" : "external";
  const base = {
    suiteId,
    origin: parsedOrigin,
    fixture: raw.fixture,
    mock: raw.mock,
    canonicalEligible: raw.canonicalEligible,
    splitHash: raw.splitHash,
    records: sortedRecords,
  };
  const calculated = sha256Hex(canonicalJson(perQueryPayload(base)));
  if (typeof raw.exportSha256 !== "string" || !HEX64_RE.test(raw.exportSha256)) {
    throw new ExternalProtocolError(
      "invalid_export",
      "exportSha256 must be a 64-char lowercase hex SHA-256",
    );
  }
  if (raw.exportSha256 !== calculated) {
    throw new ExternalProtocolError(
      "export_sha256_mismatch",
      `expected ${calculated}, got ${raw.exportSha256}`,
    );
  }
  return {
    schema: EXTERNAL_PER_QUERY_SCHEMA,
    suiteId,
    origin: parsedOrigin,
    fixture: raw.fixture,
    mock: raw.mock,
    canonicalEligible: raw.canonicalEligible,
    splitHash: raw.splitHash,
    records: sortedRecords,
    exportSha256: raw.exportSha256,
  };
}

export interface PerQueryPairedDelta {
  baselineArmId: string;
  candidateArmId: string;
  queryId: string;
  baselineScore: number;
  candidateScore: number;
  delta: number;
}

export interface PerQueryComparisonResult {
  schema: typeof EXTERNAL_PER_QUERY_COMPARISON_SCHEMA;
  suiteId: string;
  splitHash: string;
  baselineArmIds: string[];
  candidateArmIds: string[];
  n: number;
  queryIds: string[];
  wins: number;
  losses: number;
  ties: number;
  baselineMean: number;
  candidateMean: number;
  meanDelta: number;
  baselineLatencyMs: number;
  candidateLatencyMs: number;
  baselineTokensUsed: number;
  candidateTokensUsed: number;
  canonical: boolean;
  deltas: PerQueryPairedDelta[];
}

export interface ComparePerQueryExportsOptions {
  /** Select one arm from the baseline export; paired by queryId. */
  baselineArm?: string;
  /** Select one arm from the candidate export; paired by queryId. */
  candidateArm?: string;
  /** Reject fixture/mock/non-canonical exports (default true). */
  requireCanonical?: boolean;
  /** Absolute delta at or below which a pair is a tie (default 1e-12). */
  tieEpsilon?: number;
}

function selectExportRecords(
  exportData: ExternalPerQueryExport,
  armId: string | undefined,
  label: string,
): ExternalPerQueryRecord[] {
  if (armId === undefined) return exportData.records;
  const selected = exportData.records.filter((record) => record.armId === armId);
  if (selected.length === 0) {
    throw new ExternalProtocolError(
      "arm_not_found",
      `${label} export ${exportData.suiteId} has no records for arm ${armId}`,
    );
  }
  return selected;
}

function indexRecordsByKey(
  records: readonly ExternalPerQueryRecord[],
  selectArms: boolean,
  label: string,
): Map<string, ExternalPerQueryRecord> {
  const map = new Map<string, ExternalPerQueryRecord>();
  for (const record of records) {
    const key = selectArms
      ? record.queryId
      : `${record.armId}\u0000${record.queryId}`;
    if (map.has(key)) {
      throw new ExternalProtocolError(
        "duplicate_query_id",
        `${label} has duplicate paired key ${JSON.stringify(selectArms ? record.queryId : `(${record.armId}, ${record.queryId})`)}`,
      );
    }
    map.set(key, record);
  }
  return map;
}

export function comparePerQueryExports(
  baseline: unknown,
  candidate: unknown,
  options: ComparePerQueryExportsOptions = {},
): PerQueryComparisonResult {
  const left = parsePerQueryExport(baseline);
  const right = parsePerQueryExport(candidate);
  const requireCanonical = options.requireCanonical !== false;
  if (requireCanonical) {
    for (const [label, exportData] of [
      ["baseline", left],
      ["candidate", right],
    ] as const) {
      if (!exportData.canonicalEligible) {
        const fixtureLike =
          exportData.fixture ||
          exportData.mock ||
          exportData.origin !== "external" ||
          FIXTURE_ID_RE.test(exportData.suiteId);
        throw new ExternalProtocolError(
          fixtureLike ? "fixture_promotion" : "noncanonical_export",
          `${label} export ${exportData.suiteId} is not canonicalEligible`,
        );
      }
    }
  }
  if (left.suiteId !== right.suiteId) {
    throw new ExternalProtocolError(
      "suite_mismatch",
      `baseline suiteId ${left.suiteId} != candidate suiteId ${right.suiteId}`,
    );
  }
  if (left.splitHash !== right.splitHash) {
    throw new ExternalProtocolError(
      "split_hash_mismatch",
      `baseline splitHash ${left.splitHash} != candidate splitHash ${right.splitHash}`,
    );
  }
  const selectArms =
    options.baselineArm !== undefined || options.candidateArm !== undefined;
  const leftRecords = selectExportRecords(left, options.baselineArm, "baseline");
  const rightRecords = selectExportRecords(right, options.candidateArm, "candidate");
  const leftMap = indexRecordsByKey(leftRecords, selectArms, "baseline");
  const rightMap = indexRecordsByKey(rightRecords, selectArms, "candidate");
  const allKeys = [...new Set([...leftMap.keys(), ...rightMap.keys()])].sort(
    compareStrings,
  );
  const missingFromCandidate = allKeys.filter((key) => !rightMap.has(key));
  const missingFromBaseline = allKeys.filter((key) => !leftMap.has(key));
  if (missingFromCandidate.length > 0 || missingFromBaseline.length > 0) {
    const prettyKeys = (keys: readonly string[]): string =>
      keys
        .slice(0, 10)
        .map((key) =>
          selectArms ? key : key.replace("\u0000", "/"),
        )
        .join(", ");
    throw new ExternalProtocolError(
      "missing_query_ids",
      `paired query sets differ; missing from candidate: ${missingFromCandidate.length} [${prettyKeys(missingFromCandidate)}]; missing from baseline: ${missingFromBaseline.length} [${prettyKeys(missingFromBaseline)}]`,
    );
  }

  const epsilon = options.tieEpsilon ?? 1e-12;
  let wins = 0;
  let losses = 0;
  let ties = 0;
  let leftSum = 0;
  let rightSum = 0;
  let leftLatency = 0;
  let rightLatency = 0;
  let leftTokens = 0;
  let rightTokens = 0;
  const deltas: PerQueryPairedDelta[] = [];
  for (const key of allKeys) {
    const leftRecord = leftMap.get(key);
    const rightRecord = rightMap.get(key);
    if (leftRecord === undefined || rightRecord === undefined) continue;
    const delta = round6(rightRecord.score - leftRecord.score);
    if (delta > epsilon) wins += 1;
    else if (delta < -epsilon) losses += 1;
    else ties += 1;
    leftSum += leftRecord.score;
    rightSum += rightRecord.score;
    leftLatency += leftRecord.latencyMs;
    rightLatency += rightRecord.latencyMs;
    leftTokens += leftRecord.tokensUsed;
    rightTokens += rightRecord.tokensUsed;
    deltas.push({
      baselineArmId: leftRecord.armId,
      candidateArmId: rightRecord.armId,
      queryId: leftRecord.queryId,
      baselineScore: leftRecord.score,
      candidateScore: rightRecord.score,
      delta,
    });
  }
  const n = deltas.length;
  const baselineMean = n > 0 ? round6(leftSum / n) : 0;
  const candidateMean = n > 0 ? round6(rightSum / n) : 0;
  return {
    schema: EXTERNAL_PER_QUERY_COMPARISON_SCHEMA,
    suiteId: left.suiteId,
    splitHash: left.splitHash,
    baselineArmIds: [...new Set(leftRecords.map((record) => record.armId))].sort(
      compareStrings,
    ),
    candidateArmIds: [...new Set(rightRecords.map((record) => record.armId))].sort(
      compareStrings,
    ),
    n,
    queryIds: [...new Set(deltas.map((delta) => delta.queryId))].sort(
      compareStrings,
    ),
    wins,
    losses,
    ties,
    baselineMean,
    candidateMean,
    meanDelta: round6(candidateMean - baselineMean),
    baselineLatencyMs: round6(leftLatency),
    candidateLatencyMs: round6(rightLatency),
    baselineTokensUsed: leftTokens,
    candidateTokensUsed: rightTokens,
    canonical: left.canonicalEligible && right.canonicalEligible,
    deltas,
  };
}

/* ------------------------------------------- arm runtime identity checks */

export type ArmIdentityRole =
  | "embedder"
  | "reranker"
  | "enricher"
  | "decomposer"
  | "reader"
  | "judge";

export const ARM_IDENTITY_ROLES: readonly ArmIdentityRole[] = [
  "embedder",
  "reranker",
  "enricher",
  "decomposer",
  "reader",
  "judge",
];

export type ArmRuntimeIdentityStatus =
  | "pass"
  | "degraded"
  | "mismatch"
  | "unmeasured";

export type ArmRoleCheckStatus =
  | ArmRuntimeIdentityStatus
  | "not_required";

export interface ArmRoleIdentityCheck {
  role: ArmIdentityRole;
  required: boolean;
  declared: string | null;
  observed: string | null;
  matched: boolean | null;
  status: ArmRoleCheckStatus;
}

export interface ArmRuntimeReason {
  code: string;
  message: string;
  role?: ArmIdentityRole;
}

export interface ArmRuntimeDeclaration {
  armId: string;
  embedderId?: string;
  embedderDim?: number;
  rerankerId?: string;
  enricherId?: string;
  decomposerId?: string;
  readerId?: string;
  judgeId?: string;
  requiresReader?: boolean;
  requiresJudge?: boolean;
  /** Require writer/reader and judge adapters to have distinct identities (default true). */
  requireDistinctReaderJudge?: boolean;
}

export interface ArmRuntimeObservedModel {
  embedder?: string;
  embedderDim?: number;
  reranker?: string;
  enricher?: string;
  decomposer?: string;
  degradedRoles?: Record<string, string>;
}

export interface ArmRuntimeObserved {
  armId?: string;
  arm?: string;
  embedderId?: string | null;
  embedder?: string | null;
  embedderDim?: number;
  rerankerId?: string | null;
  reranker?: string | null;
  enricherId?: string | null;
  enricher?: string | null;
  decomposerId?: string | null;
  decomposer?: string | null;
  readerId?: string | null;
  readerModel?: string | null;
  judgeId?: string | null;
  judgeModel?: string | null;
  model?: ArmRuntimeObservedModel;
  degradedRoles?: Readonly<Record<string, string>>;
  retrievalOnly?: boolean;
  qa?: { n?: number; readerModel?: string; judgeModel?: string } | null;
  fixture?: boolean;
  mock?: boolean;
  executed?: boolean;
  failedCases?: number;
  providerErrors?: number;
}

export interface ArmRuntimePrerequisites {
  embeddingEndpoint?: boolean;
  rerankEndpoint?: boolean;
  ingestEndpoint?: boolean;
  reader?: boolean;
  judge?: boolean;
}

export interface VerifyArmRuntimeIdentityInput {
  requested: ArmRuntimeDeclaration;
  observed?: ArmRuntimeObserved | null;
  prerequisites?: ArmRuntimePrerequisites;
  /** Optional CORTEX_* env map used to infer prerequisites when not supplied. */
  env?: Record<string, string | undefined>;
  /** Reject fixture/mock observed runtime as non-canonical (default false). */
  requireCanonical?: boolean;
}

export interface ArmRuntimeIdentityResult {
  schema: typeof ARM_RUNTIME_IDENTITY_SCHEMA;
  status: ArmRuntimeIdentityStatus;
  ok: boolean;
  /** True only when status is `unmeasured`. */
  unmeasured: boolean;
  /** True when degradation/fallback reasons were recorded. */
  degraded: boolean;
  /** True when a silent CPU fallback or degraded role was observed. */
  fallbackDetected: boolean;
  canonicalEligible: boolean;
  requestedArmId: string;
  observedArmId: string | null;
  requiredRoles: ArmIdentityRole[];
  roles: Record<ArmIdentityRole, ArmRoleIdentityCheck>;
  degradedRoles: Record<string, string>;
  reasons: ArmRuntimeReason[];
}

type RoleExpectation = "none" | "cpu" | "external" | "any";

interface ArmRuntimeProfile {
  embedder: RoleExpectation;
  reranker: RoleExpectation;
  enricher: "none" | "optional" | "external" | "any";
  decomposer: "none" | "optional" | "external" | "any";
}

export const ARM_RUNTIME_PROFILES: Readonly<
  Record<string, ArmRuntimeProfile>
> = {
  bm25: {
    embedder: "none",
    reranker: "none",
    enricher: "none",
    decomposer: "none",
  },
  cortex_tier_a: {
    embedder: "cpu",
    reranker: "cpu",
    enricher: "none",
    decomposer: "none",
  },
  cortex_tier_b: {
    embedder: "cpu",
    reranker: "external",
    enricher: "none",
    decomposer: "none",
  },
  cortex_tier_c: {
    embedder: "external",
    reranker: "external",
    enricher: "none",
    decomposer: "none",
  },
  cortex_tier_d_graph_only: {
    embedder: "external",
    reranker: "external",
    enricher: "optional",
    decomposer: "none",
  },
  cortex_tier_d_full: {
    embedder: "external",
    reranker: "external",
    enricher: "external",
    decomposer: "external",
  },
};

const DEFAULT_ARM_PROFILE: ArmRuntimeProfile = {
  embedder: "any",
  reranker: "any",
  enricher: "any",
  decomposer: "any",
};

function isCpuEmbedderId(id: string | null | undefined): boolean {
  if (!id) return false;
  const normalized = id.trim().toLowerCase();
  return (
    normalized === "cortex-ngram-hash-v2@256" ||
    normalized === "deterministic-multilingual-256" ||
    normalized === "deterministic-multilingual-256@256" ||
    normalized === "deterministic-multilingual" ||
    normalized.startsWith("deterministic-") ||
    normalized.startsWith("cortex-ngram-hash") ||
    normalized.startsWith("hash-")
  );
}

function isCpuRerankerId(id: string | null | undefined): boolean {
  if (!id) return false;
  const normalized = id.trim().toLowerCase();
  return (
    normalized.startsWith("rerank:cpu-") ||
    normalized.startsWith("onnx-rerank:") ||
    normalized.startsWith("cpu-") ||
    normalized.startsWith("deterministic-")
  );
}

function isNoneModelId(id: string): boolean {
  return /^none(?:[._:-]|$)/iu.test(id.trim());
}

function modelIdsMatch(
  role: ArmIdentityRole,
  declared: string,
  observed: string,
): boolean {
  const left = declared.trim();
  const right = observed.trim();
  if (left === right) return true;
  if (role === "embedder" && isCpuEmbedderId(left) && isCpuEmbedderId(right)) {
    return true;
  }
  if (role === "reranker" && isCpuRerankerId(left) && isCpuRerankerId(right)) {
    return true;
  }
  if (right.endsWith(`:${left}`)) return true;
  return false;
}

interface NormalizedObservedRuntime {
  armId: string | null;
  embedder: string | null;
  embedderDim: number | null;
  reranker: string | null;
  enricher: string | null;
  decomposer: string | null;
  reader: string | null;
  judge: string | null;
  degradedRoles: Record<string, string>;
  retrievalOnly: boolean;
  qaExplicitNull: boolean;
  fixture: boolean;
  mock: boolean;
  executed: boolean;
}

function normalizeObservedRuntime(
  observed: ArmRuntimeObserved,
): NormalizedObservedRuntime {
  const nested = observed.model;
  const clean = (value: unknown): string | null =>
    typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
  const degradedRaw: Record<string, string> = {};
  for (const source of [nested?.degradedRoles, observed.degradedRoles]) {
    if (!isRecord(source)) continue;
    for (const [key, value] of Object.entries(source)) {
      if (typeof value === "string" && value.trim().length > 0) {
        degradedRaw[key] = value.trim();
      }
    }
  }
  const sortedDegraded: Record<string, string> = {};
  for (const key of Object.keys(degradedRaw).sort(compareStrings)) {
    sortedDegraded[key] = degradedRaw[key] ?? "";
  }
  const dimRaw = observed.embedderDim ?? nested?.embedderDim;
  const embedderDim =
    typeof dimRaw === "number" && Number.isFinite(dimRaw)
      ? Math.trunc(dimRaw)
      : null;
  return {
    armId: clean(observed.armId) ?? clean(observed.arm),
    embedder:
      clean(observed.embedderId) ??
      clean(observed.embedder) ??
      clean(nested?.embedder),
    embedderDim,
    reranker:
      clean(observed.rerankerId) ??
      clean(observed.reranker) ??
      clean(nested?.reranker),
    enricher:
      clean(observed.enricherId) ??
      clean(observed.enricher) ??
      clean(nested?.enricher),
    decomposer:
      clean(observed.decomposerId) ??
      clean(observed.decomposer) ??
      clean(nested?.decomposer),
    reader:
      clean(observed.readerId) ??
      clean(observed.readerModel) ??
      clean(observed.qa?.readerModel),
    judge:
      clean(observed.judgeId) ??
      clean(observed.judgeModel) ??
      clean(observed.qa?.judgeModel),
    degradedRoles: sortedDegraded,
    retrievalOnly: observed.retrievalOnly === true,
    qaExplicitNull: observed.qa === null,
    fixture: observed.fixture === true,
    mock: observed.mock === true,
    executed: observed.executed !== false,
  };
}

function envFlag(
  env: Record<string, string | undefined>,
  ...names: string[]
): boolean {
  return names.every((name) => Boolean(env[name]?.trim()));
}

function roleForDegradedKey(key: string): ArmIdentityRole | undefined {
  if (key === "embedder") return "embedder";
  if (key === "reranker") return "reranker";
  if (key === "ingestModel" || key === "enricher") return "enricher";
  if (key === "decomposerModel" || key === "decomposer") return "decomposer";
  if (key === "reader" || key === "readerModel") return "reader";
  if (key === "judge" || key === "judgeModel") return "judge";
  return undefined;
}

export function verifyArmRuntimeIdentity(
  input: VerifyArmRuntimeIdentityInput,
): ArmRuntimeIdentityResult {
  if (!isRecord(input) || !isRecord(input.requested)) {
    throw new ExternalProtocolError(
      "invalid_protocol",
      "verifyArmRuntimeIdentity requires { requested, observed? }",
    );
  }
  const requested = input.requested;
  const requestedArmId = nonEmptyString(requested.armId);
  if (requestedArmId === null) {
    throw new ExternalProtocolError(
      "invalid_arm",
      "requested.armId must be a non-empty string",
    );
  }
  const profile =
    ARM_RUNTIME_PROFILES[requestedArmId] ?? DEFAULT_ARM_PROFILE;
  const observed =
    input.observed === null || input.observed === undefined
      ? null
      : normalizeObservedRuntime(input.observed);

  const declared: Record<ArmIdentityRole, string | null> = {
    embedder: nonEmptyString(requested.embedderId),
    reranker: nonEmptyString(requested.rerankerId),
    enricher: nonEmptyString(requested.enricherId),
    decomposer: nonEmptyString(requested.decomposerId),
    reader: nonEmptyString(requested.readerId),
    judge: nonEmptyString(requested.judgeId),
  };
  const observedIds: Record<ArmIdentityRole, string | null> = {
    embedder: observed?.embedder ?? null,
    reranker: observed?.reranker ?? null,
    enricher: observed?.enricher ?? null,
    decomposer: observed?.decomposer ?? null,
    reader: observed?.reader ?? null,
    judge: observed?.judge ?? null,
  };
  const requiresReader = requested.requiresReader === true;
  const requiresJudge = requested.requiresJudge === true;
  const requiredRolesSet = new Set<ArmIdentityRole>();
  if (profile.embedder !== "none" && profile.embedder !== "any") {
    requiredRolesSet.add("embedder");
  }
  if (profile.reranker !== "none" && profile.reranker !== "any") {
    requiredRolesSet.add("reranker");
  }
  if (
    profile.enricher === "external" ||
    declared.enricher !== null ||
    observedIds.enricher !== null
  ) {
    if (
      profile.enricher === "external" ||
      declared.enricher !== null ||
      profile.enricher === "optional"
    ) {
      requiredRolesSet.add("enricher");
    }
  }
  if (
    profile.decomposer === "external" ||
    declared.decomposer !== null ||
    observedIds.decomposer !== null
  ) {
    if (
      profile.decomposer === "external" ||
      declared.decomposer !== null ||
      profile.decomposer === "optional"
    ) {
      requiredRolesSet.add("decomposer");
    }
  }
  for (const role of ARM_IDENTITY_ROLES) {
    if (declared[role] !== null) requiredRolesSet.add(role);
  }
  if (requiresReader) requiredRolesSet.add("reader");
  if (requiresJudge) requiredRolesSet.add("judge");
  const requiredRoles = ARM_IDENTITY_ROLES.filter((role) =>
    requiredRolesSet.has(role),
  );

  const unmeasuredReasons: ArmRuntimeReason[] = [];
  const mismatchReasons: ArmRuntimeReason[] = [];
  const degradedReasons: ArmRuntimeReason[] = [];
  const pushUnmeasured = (
    code: string,
    message: string,
    role?: ArmIdentityRole,
  ): void => {
    unmeasuredReasons.push({ code, message, ...(role ? { role } : {}) });
  };
  const pushMismatch = (
    code: string,
    message: string,
    role?: ArmIdentityRole,
  ): void => {
    mismatchReasons.push({ code, message, ...(role ? { role } : {}) });
  };
  const pushDegraded = (
    code: string,
    message: string,
    role?: ArmIdentityRole,
  ): void => {
    degradedReasons.push({ code, message, ...(role ? { role } : {}) });
  };

  const expectsExternalEmbedder =
    profile.embedder === "external" ||
    (declared.embedder !== null && !isCpuEmbedderId(declared.embedder));
  const expectsExternalReranker =
    profile.reranker === "external" ||
    (declared.reranker !== null && !isCpuRerankerId(declared.reranker));
  const needsIngest =
    requiredRolesSet.has("enricher") || requiredRolesSet.has("decomposer");
  const readerNeedsEndpoint =
    requiredRolesSet.has("reader") &&
    (declared.reader === null || declared.reader.toLowerCase().startsWith("http:"));
  const judgeNeedsEndpoint =
    requiredRolesSet.has("judge") &&
    (declared.judge === null || declared.judge.toLowerCase().startsWith("http:"));

  const prerequisites = input.prerequisites ?? {};
  const env = input.env;
  const prereq = (
    key: keyof ArmRuntimePrerequisites,
    needed: boolean,
  ): void => {
    if (!needed) return;
    const explicit = prerequisites[key];
    if (explicit === false) {
      pushUnmeasured(
        `prerequisite_unavailable:${key}`,
        `${key} prerequisite is unavailable for arm ${requestedArmId}`,
      );
      return;
    }
    if (explicit === true) return;
    if (env === undefined) return;
    const sharedBase = Boolean(env.CORTEX_LLM_BASE_URL?.trim());
    if (key === "embeddingEndpoint") {
      if (
        !(
          (sharedBase || Boolean(env.CORTEX_EMBEDDING_BASE_URL?.trim())) &&
          Boolean(env.CORTEX_EMBEDDING_MODEL?.trim())
        )
      ) {
        pushUnmeasured(
          "prerequisite_unavailable:embeddingEndpoint",
          "CORTEX_EMBEDDING_MODEL and an embedding base URL are required for external embedder",
          "embedder",
        );
      }
    } else if (key === "rerankEndpoint") {
      if (
        !(
          (sharedBase || Boolean(env.CORTEX_RERANK_BASE_URL?.trim())) &&
          Boolean(env.CORTEX_RERANK_MODEL?.trim())
        )
      ) {
        pushUnmeasured(
          "prerequisite_unavailable:rerankEndpoint",
          "CORTEX_RERANK_MODEL and a rerank base URL are required for external reranker",
          "reranker",
        );
      }
    } else if (key === "ingestEndpoint") {
      if (
        !(
          (sharedBase || Boolean(env.CORTEX_INGEST_BASE_URL?.trim())) &&
          Boolean(env.CORTEX_INGEST_MODEL?.trim())
        )
      ) {
        pushUnmeasured(
          "prerequisite_unavailable:ingestEndpoint",
          "CORTEX_INGEST_MODEL and an ingest base URL are required for enricher/decomposer",
          "enricher",
        );
      }
    } else if (key === "reader" || key === "judge") {
      if (!envFlag(env, "CORTEX_LLM_MODEL", "CORTEX_LLM_BASE_URL")) {
        pushUnmeasured(
          `prerequisite_unavailable:${key}`,
          "CORTEX_LLM_MODEL and CORTEX_LLM_BASE_URL are required for an HTTP reader/judge",
          key,
        );
      }
    }
  };
  prereq("embeddingEndpoint", expectsExternalEmbedder);
  prereq("rerankEndpoint", expectsExternalReranker);
  prereq("ingestEndpoint", needsIngest);
  prereq("reader", readerNeedsEndpoint);
  prereq("judge", judgeNeedsEndpoint);

  if (observed === null) {
    pushUnmeasured(
      "arm_not_executed",
      `arm ${requestedArmId} produced no observed runtime identity`,
    );
  } else {
    if (!observed.executed) {
      pushUnmeasured(
        "arm_not_executed",
        `arm ${requestedArmId} was not executed`,
      );
    }
    if (observed.armId === null) {
      pushMismatch(
        "missing_observed_arm",
        "observed runtime did not declare which arm actually executed",
      );
    } else if (observed.armId !== requestedArmId) {
      pushMismatch(
        "arm_mismatch",
        `requested arm ${requestedArmId} but observed arm ${observed.armId} executed`,
      );
    }
    if (
      typeof requested.embedderDim === "number" &&
      Number.isFinite(requested.embedderDim) &&
      observed.embedderDim !== null &&
      Math.trunc(requested.embedderDim) !== observed.embedderDim
    ) {
      pushMismatch(
        "embedder_dim_mismatch",
        `declared embedder dimension ${requested.embedderDim} != observed ${observed.embedderDim}`,
        "embedder",
      );
    }
    if (
      observed.retrievalOnly &&
      (requiresReader || requiresJudge)
    ) {
      pushUnmeasured(
        "retrieval_only",
        "observed run was retrieval-only while protocol requires QA reader/judge",
      );
    }
    if (
      observed.qaExplicitNull &&
      (requiresReader || requiresJudge)
    ) {
      pushUnmeasured(
        "qa_unavailable",
        "observed run has no QA results while protocol requires QA reader/judge",
      );
    }
    if (input.requireCanonical === true && (observed.fixture || observed.mock)) {
      pushMismatch(
        "noncanonical_runtime",
        "fixture/mock runtime observed on a canonical verification request",
      );
    }
  }

  const roleExpectationFallback = (
    role: "embedder" | "reranker",
    observedId: string | null,
  ): "degraded" | "mismatch" | null => {
    if (observedId === null) return null;
    if (role === "embedder") {
      if (profile.embedder === "external" && isCpuEmbedderId(observedId)) {
        return "degraded";
      }
      if (profile.embedder === "cpu" && !isCpuEmbedderId(observedId)) {
        return "mismatch";
      }
    } else {
      if (profile.reranker === "external" && isCpuRerankerId(observedId)) {
        return "degraded";
      }
      if (profile.reranker === "cpu" && !isCpuRerankerId(observedId)) {
        return "mismatch";
      }
    }
    return null;
  };

  const roleChecks = {} as Record<ArmIdentityRole, ArmRoleIdentityCheck>;
  for (const role of ARM_IDENTITY_ROLES) {
    const declaredId = declared[role];
    const observedId = observedIds[role];
    const required = requiredRolesSet.has(role);
    const check: ArmRoleIdentityCheck = {
      role,
      required,
      declared: declaredId,
      observed: observedId,
      matched: null,
      status: "not_required",
    };
    if (observed === null) {
      if (required || declaredId !== null) {
        check.status = "unmeasured";
      }
      roleChecks[role] = check;
      continue;
    }
    if (declaredId === null && observedId === null) {
      if (required) {
        pushMismatch(
          `missing_observed_identity:${role}`,
          `required role ${role} has no declared or observed identity`,
          role,
        );
        check.status = "mismatch";
      }
      roleChecks[role] = check;
      continue;
    }
    if (declaredId !== null && observedId !== null) {
      if (modelIdsMatch(role, declaredId, observedId)) {
        check.matched = true;
        check.status = "pass";
      } else if (
        role === "embedder" &&
        isCpuEmbedderId(observedId) &&
        (expectsExternalEmbedder || !isCpuEmbedderId(declaredId))
      ) {
        check.matched = false;
        check.status = "degraded";
        pushDegraded(
          "silent_cpu_fallback:embedder",
          `declared embedder ${declaredId} fell back to CPU embedder ${observedId}`,
          "embedder",
        );
      } else if (
        role === "reranker" &&
        isCpuRerankerId(observedId) &&
        (expectsExternalReranker || !isCpuRerankerId(declaredId))
      ) {
        check.matched = false;
        check.status = "degraded";
        pushDegraded(
          "silent_cpu_fallback:reranker",
          `declared reranker ${declaredId} fell back to CPU reranker ${observedId}`,
          "reranker",
        );
      } else {
        check.matched = false;
        check.status = "mismatch";
        pushMismatch(
          `identity_mismatch:${role}`,
          `declared ${role} ${declaredId} != observed ${observedId}`,
          role,
        );
      }
      roleChecks[role] = check;
      continue;
    }
    if (declaredId !== null && observedId === null) {
      check.matched = false;
      check.status = "mismatch";
      pushMismatch(
        `missing_observed_identity:${role}`,
        `declared ${role} ${declaredId} was not observed in the executed arm`,
        role,
      );
      roleChecks[role] = check;
      continue;
    }
    // observedId !== null, declaredId === null
    if (observedId === null) {
      check.status = required ? "unmeasured" : "not_required";
      roleChecks[role] = check;
      continue;
    }
    if (role === "embedder" || role === "reranker") {
      const fallback = roleExpectationFallback(role, observedId);
      if (fallback === "degraded") {
        check.matched = false;
        check.status = "degraded";
        pushDegraded(
          `silent_cpu_fallback:${role}`,
          `arm ${requestedArmId} expects an external ${role} but observed CPU ${observedId}`,
          role,
        );
      } else if (fallback === "mismatch") {
        check.matched = false;
        check.status = "mismatch";
        pushMismatch(
          `arm_profile_mismatch:${role}`,
          `arm ${requestedArmId} expects CPU ${role} but observed ${observedId}`,
          role,
        );
      } else {
        check.matched = true;
        check.status = "pass";
      }
    } else if (
      required &&
      (isNoneModelId(observedId) ||
        (role === "enricher" && profile.enricher === "external" && isNoneModelId(observedId)) ||
        (role === "decomposer" && profile.decomposer === "external" && isNoneModelId(observedId)))
    ) {
      check.matched = false;
      check.status = "mismatch";
      pushMismatch(
        `missing_observed_identity:${role}`,
        `required ${role} observed as ${observedId}`,
        role,
      );
    } else {
      check.matched = true;
      check.status = "pass";
    }
    roleChecks[role] = check;
  }

  if (observed !== null) {
    for (const [key, reason] of Object.entries(observed.degradedRoles)) {
      const role = roleForDegradedKey(key);
      pushDegraded(
        `degraded_role:${key}`,
        `observed degraded role ${key}=${reason}`,
        role,
      );
      if (role !== undefined && roleChecks[role].status === "pass") {
        roleChecks[role].status = "degraded";
      }
    }
  }

  const readerInvolved =
    requiredRolesSet.has("reader") || observedIds.reader !== null;
  const judgeInvolved =
    requiredRolesSet.has("judge") || observedIds.judge !== null;
  const distinctRequired =
    requested.requireDistinctReaderJudge !== false &&
    readerInvolved &&
    judgeInvolved;
  if (distinctRequired) {
    if (
      declared.reader !== null &&
      declared.judge !== null &&
      declared.reader === declared.judge
    ) {
      pushMismatch(
        "reader_judge_same_identity",
        `reader and judge share declared identity ${declared.reader}`,
        "reader",
      );
      if (roleChecks.reader.status === "pass") roleChecks.reader.status = "mismatch";
      if (roleChecks.judge.status === "pass") roleChecks.judge.status = "mismatch";
    }
    if (
      observed !== null &&
      observedIds.reader !== null &&
      observedIds.judge !== null &&
      observedIds.reader === observedIds.judge
    ) {
      pushMismatch(
        "reader_judge_same_identity",
        `reader and judge observed the same identity ${observedIds.reader}`,
        "judge",
      );
      if (roleChecks.reader.status === "pass") roleChecks.reader.status = "mismatch";
      if (roleChecks.judge.status === "pass") roleChecks.judge.status = "mismatch";
    }
  }

  const status: ArmRuntimeIdentityStatus =
    unmeasuredReasons.length > 0
      ? "unmeasured"
      : mismatchReasons.length > 0
        ? "mismatch"
        : degradedReasons.length > 0
          ? "degraded"
          : "pass";
  const reasons = [
    ...unmeasuredReasons,
    ...mismatchReasons,
    ...degradedReasons,
  ];
  const fallbackDetected = degradedReasons.some(
    (reason) =>
      reason.code.startsWith("silent_cpu_fallback") ||
      reason.code.startsWith("degraded_role"),
  );
  const ok = status === "pass";
  return {
    schema: ARM_RUNTIME_IDENTITY_SCHEMA,
    status,
    ok,
    unmeasured: status === "unmeasured",
    degraded: status === "degraded" || degradedReasons.length > 0,
    fallbackDetected,
    canonicalEligible:
      ok &&
      observed !== null &&
      !observed.fixture &&
      !observed.mock,
    requestedArmId,
    observedArmId: observed?.armId ?? null,
    requiredRoles,
    roles: roleChecks,
    degradedRoles: observed?.degradedRoles ?? {},
    reasons,
  };
}

/* ------------------------------------------ protocol description artifact */

export function describeExternalProtocol(): Record<string, unknown> {
  return {
    schema: EXTERNAL_PROTOCOL_SCHEMA,
    spec: "docs/v2/24-AGENT-RETRIEVAL-AND-EVIDENCE-PATHS.md §3.3",
    supportedSuites: [...P56_SUPPORTED_SUITE_IDS],
    suiteContracts: P56_SUPPORTED_SUITE_IDS.map((suiteId) => {
      const contract = P56_SUITE_CONTRACTS[suiteId];
      return {
        ...contract,
        expectedCachePaths: expectedCacheFilePaths(contract),
      };
    }),
    inputManifest: {
      schema: EXTERNAL_INPUT_MANIFEST_SCHEMA,
      hashAlgorithm: "sha256",
      aggregateDigest: "sha256(canonicalJson({schema,suiteId,origin,fixture,files,counts}))",
      rules: [
        "every required cache file is listed exactly once with a 64-char lowercase hex digest (and optional byte size)",
        "official document/query counts must match the suite contract; missing or partial rows fail count_mismatch",
        "fixture or mock origin/suiteId promotes are rejected",
        "when cacheDir is supplied every file digest, byte size and cache layout count is recomputed against the cache",
      ],
    },
    perQueryExport: {
      schema: EXTERNAL_PER_QUERY_SCHEMA,
      comparisonSchema: EXTERNAL_PER_QUERY_COMPARISON_SCHEMA,
      recordFields: [
        "suiteId",
        "armId",
        "queryId",
        "score",
        "secondaryMetrics",
        "latencyMs",
        "tokensUsed",
      ],
      exportFields: [
        "schema",
        "suiteId",
        "origin",
        "fixture",
        "mock",
        "canonicalEligible",
        "splitHash",
        "records",
        "exportSha256",
      ],
      comparatorRejections: [
        "missing_query_ids",
        "duplicate_query_id",
        "split_hash_mismatch",
        "suite_mismatch",
        "fixture_promotion",
        "noncanonical_export",
        "export_sha256_mismatch",
        "record_suite_mismatch",
      ],
      rules: [
        "records are canonical-sorted by (armId, queryId) and secondaryMetrics keys are sorted; exportSha256 is deterministic",
        "duplicate (armId, queryId) pairs fail; paired comparators require identical query-id sets on both sides",
        "fixture/mock or cortex_authored exports can never have canonicalEligible=true",
        "comparePerQueryExports requires canonical exports by default and rejects mismatched split hashes",
      ],
    },
    armRuntimeIdentity: {
      schema: ARM_RUNTIME_IDENTITY_SCHEMA,
      statuses: ["pass", "degraded", "mismatch", "unmeasured"],
      passRule:
        "pass only when the requested arm actually executed, every required declared identity matched the observed identity, no degradedRoles/silent CPU fallback occurred, and reader/judge identities are distinct when both are required",
      unmeasuredRule:
        "unavailable prerequisites, missing observed runtime, retrieval-only QA, or non-executed arms are explicitly unmeasured and never pass",
      profiles: ARM_RUNTIME_PROFILES,
      silentFallbackDetection: [
        "observed degradedRoles map is never ignored",
        "CPU embedder ids (cortex-ngram-hash-v2@256 / deterministic-multilingual-256) and CPU reranker ids (rerank:cpu-*, onnx-rerank:*) under an external expectation are flagged as silent_cpu_fallback",
        "declared model labels match observed ids such as openai-compatible:<model>, rerank:<model> or http:<model>; mismatches fail identity_mismatch",
        "reader and judge must have distinct declared and observed identities when QA judging is required",
      ],
    },
  };
}
