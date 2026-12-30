/**
 * Wave 109 Lane 8 — paired equivalence and next-change rehearsal harness.
 *
 * Pure evaluation over caller-supplied parent/candidate evidence: declaration
 * snapshots, behavioral/SQL transcripts, paired warm/cold/RSS cluster blocks
 * and a disposable-copy rehearsal receipt. The candidate is admitted only when
 * all four gates pass; any failure or inconclusive/missing evidence retains the
 * parent with `admit: false, decision: "retain_parent"`.
 */

import { createHash } from "node:crypto";

export const P109_EQUIVALENCE_SCHEMA = "cortex/p109-equivalence@1" as const;
export const P109_PARENT_SEAL = "seal108" as const;
export const P109_PARENT_COMMIT =
  "c69e6fc9e6f9ab1d8bfa79dd68be6d0bf9270980ce144e201b08d5f4afcd3ae5" as const;
export const P109_WARM_P95_MAX_RATIO = 1.02;
export const P109_COLD_RSS_MAX_RATIO = 1.05;
export const P109_MAX_SQL_DELTA = 0;
export const P109_BOOTSTRAP_SEED = 42;
export const P109_BOOTSTRAP_MIN_DRAWS = 10_000;
export const P109_MIN_PAIRED_CLUSTERS = 20;
export const P109_MIN_TIMED_REQUESTS = 100;

export type GateId = "declarations" | "parity" | "cost" | "rehearsal";
export type GateStatus = "pass" | "fail" | "inconclusive";

export interface DeclarationSnapshot {
  files: Record<string, string>;
  entryExports?: string[];
}

export interface PublicDeclarationDiffEntry {
  path: string;
  kind: "added" | "removed" | "changed";
  parentDigest?: string;
  candidateDigest?: string;
  symbol?: string;
}

export interface TranscriptRequest {
  surface?: string;
  requestId: string;
  payloadDigest?: string;
}

export interface TranscriptResult {
  requestId: string;
  ids: string[];
  reasons: string[];
  fences: string[];
  denials: string[];
  effects: Array<{ kind: string; id: string; order: number; digest: string }>;
  sqlStatements: number;
  clockCalls: string[];
  dbCompatible: boolean;
}

export interface PairBlock {
  clusterId: string;
  fixtureDigest: string;
  parentWarmP95Ms: number;
  candidateWarmP95Ms: number;
  parentColdMs: number;
  candidateColdMs: number;
  parentPeakRssBytes: number;
  candidatePeakRssBytes: number;
  requestsMeasured: number;
  timeouts: number;
}

export interface RehearsalInput {
  beforeSiteCount: number;
  afterSiteCount: number;
  editedFiles: string[];
  consumerEditedFiles: string[];
  ownerPredicateMatches: number;
  typecheckOk: boolean;
  consumerTestsOk: boolean;
  changedOutcomes: string[];
  expectedOutcomes: string[];
}

export interface BootstrapBounds {
  seed: number;
  draws: number;
  warmUpper95: number;
  coldUpper95: number;
  rssUpper95: number;
  warmPointRatio: number;
  coldPointRatio: number;
  rssPointRatio: number;
  valid: boolean;
  reasons: string[];
}

export interface GateVerdict {
  gate: GateId;
  status: GateStatus;
  reasons: string[];
  evidence: unknown;
}

export interface EquivalenceReceipt {
  schema: typeof P109_EQUIVALENCE_SCHEMA;
  parentSeal: typeof P109_PARENT_SEAL;
  parentCommit: string;
  candidateCommit?: string;
  admit: boolean;
  decision: "accept_candidate" | "retain_parent";
  gates: Record<GateId, GateVerdict>;
  bootstrap?: BootstrapBounds;
  declarationDiff: PublicDeclarationDiffEntry[];
  sqlDelta: number;
  evidenceDigests: Record<string, string>;
  reasons: string[];
}

type AnyRecord = Record<string, unknown>;

function isRecord(value: unknown): value is AnyRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value) ?? "undefined").digest("hex");
}

function normalizeText(text: string): string {
  const normalized = text.replace(/\r\n?/gu, "\n");
  const lines = normalized.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return `${lines.join("\n")}\n`;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function gateVerdict(
  gate: GateId,
  status: GateStatus,
  reasons: string[],
  evidence: unknown,
): GateVerdict {
  return { gate, status, reasons, evidence };
}

function normalizeSnapshot(raw: unknown): DeclarationSnapshot | undefined {
  if (!isRecord(raw)) return undefined;
  const files = raw["files"];
  if (!isRecord(files)) return undefined;
  const normalized: Record<string, string> = {};
  for (const [path, contents] of Object.entries(files)) {
    if (typeof contents !== "string") return undefined;
    normalized[path.replace(/\\/gu, "/")] = normalizeText(contents);
  }
  const entryExports = Array.isArray(raw["entryExports"])
    ? raw["entryExports"].filter((value): value is string => typeof value === "string")
    : [];
  return { files: normalized, entryExports };
}

function resolveDeclarationSnapshots(
  input: AnyRecord,
): { parent?: DeclarationSnapshot; candidate?: DeclarationSnapshot } {
  const containers = [
    input["declarations"],
    input["declarationSnapshots"],
  ];
  for (const container of containers) {
    if (isRecord(container)) {
      const parent = normalizeSnapshot(container["parent"]);
      const candidate = normalizeSnapshot(container["candidate"]);
      if (parent !== undefined || candidate !== undefined) return { parent, candidate };
    }
  }
  const parent = normalizeSnapshot(input["parentDeclarations"]);
  const candidate = normalizeSnapshot(input["candidateDeclarations"]);
  return { parent, candidate };
}

export function comparePublicDeclarations(
  parentRaw: unknown,
  candidateRaw: unknown,
): PublicDeclarationDiffEntry[] {
  const parent = normalizeSnapshot(parentRaw);
  const candidate = normalizeSnapshot(candidateRaw);
  if (parent === undefined || candidate === undefined) {
    return [{ path: "<missing>", kind: "changed", symbol: "declaration_snapshot" }];
  }
  const diff: PublicDeclarationDiffEntry[] = [];
  const parentPaths = Object.keys(parent.files).sort();
  const candidatePaths = Object.keys(candidate.files).sort();
  const parentSet = new Set(parentPaths);
  const candidateSet = new Set(candidatePaths);
  for (const path of candidatePaths) {
    if (!parentSet.has(path)) {
      diff.push({ path, kind: "added", candidateDigest: digest(candidate.files[path]) });
    }
  }
  for (const path of parentPaths) {
    if (!candidateSet.has(path)) {
      diff.push({ path, kind: "removed", parentDigest: digest(parent.files[path]) });
    }
  }
  for (const path of parentPaths) {
    if (!candidateSet.has(path)) continue;
    if (parent.files[path] !== candidate.files[path]) {
      diff.push({
        path,
        kind: "changed",
        parentDigest: digest(parent.files[path]),
        candidateDigest: digest(candidate.files[path]),
      });
    }
  }
  const parentExports = sortedUnique(parent.entryExports ?? []);
  const candidateExports = sortedUnique(candidate.entryExports ?? []);
  if (JSON.stringify(parentExports) !== JSON.stringify(candidateExports)) {
    diff.push({
      path: "entryExports",
      kind: "changed",
      symbol: parentExports.join(","),
    });
  }
  return diff.sort((a, b) => a.path.localeCompare(b.path) || a.kind.localeCompare(b.kind));
}

function evaluateDeclarations(input: AnyRecord): GateVerdict {
  const { parent, candidate } = resolveDeclarationSnapshots(input);
  if (parent === undefined || candidate === undefined) {
    return gateVerdict(
      "declarations",
      "inconclusive",
      ["declaration_snapshots_missing"],
      { parentPresent: parent !== undefined, candidatePresent: candidate !== undefined },
    );
  }
  const diff = comparePublicDeclarations(parent, candidate);
  if (diff.length === 0) {
    return gateVerdict("declarations", "pass", [], { diff: [] });
  }
  const reasons = diff.map(
    (entry) => `declaration_${entry.kind}:${entry.path}${entry.symbol ? `:${entry.symbol}` : ""}`,
  );
  return gateVerdict("declarations", "fail", reasons, { diff });
}

function resolveTranscripts(
  input: AnyRecord,
): { parent?: unknown[]; candidate?: unknown[] } {
  for (const key of ["transcripts", "parity", "transcriptResults"]) {
    const container = input[key];
    if (isRecord(container)) {
      const parent = container["parent"];
      const candidate = container["candidate"];
      if (Array.isArray(parent) || Array.isArray(candidate)) {
        return {
          parent: Array.isArray(parent) ? parent : undefined,
          candidate: Array.isArray(candidate) ? candidate : undefined,
        };
      }
    }
  }
  const parent = input["parentTranscripts"];
  const candidate = input["candidateTranscripts"];
  if (Array.isArray(parent) || Array.isArray(candidate)) {
    return {
      parent: Array.isArray(parent) ? parent : undefined,
      candidate: Array.isArray(candidate) ? candidate : undefined,
    };
  }
  return {};
}

function asTranscriptRow(raw: unknown): TranscriptResult | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw["requestId"] !== "string") return undefined;
  const strings = (value: unknown): string[] | undefined =>
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
      ? (value as string[])
      : undefined;
  const ids = strings(raw["ids"]);
  const reasons = strings(raw["reasons"]);
  const fences = strings(raw["fences"]);
  const denials = strings(raw["denials"]);
  const clockCalls = strings(raw["clockCalls"]);
  const effectsRaw = raw["effects"];
  if (
    ids === undefined ||
    reasons === undefined ||
    fences === undefined ||
    denials === undefined ||
    clockCalls === undefined ||
    !Array.isArray(effectsRaw)
  ) {
    return undefined;
  }
  const effects: TranscriptResult["effects"] = [];
  for (const effect of effectsRaw) {
    if (!isRecord(effect)) return undefined;
    if (
      typeof effect["kind"] !== "string" ||
      typeof effect["id"] !== "string" ||
      typeof effect["order"] !== "number" ||
      typeof effect["digest"] !== "string"
    ) {
      return undefined;
    }
    effects.push({
      kind: effect["kind"],
      id: effect["id"],
      order: effect["order"],
      digest: effect["digest"],
    });
  }
  if (typeof raw["sqlStatements"] !== "number" || !Number.isFinite(raw["sqlStatements"])) {
    return undefined;
  }
  if (typeof raw["dbCompatible"] !== "boolean") return undefined;
  return {
    requestId: raw["requestId"],
    ids,
    reasons,
    fences: fences.map((fence) => fence.replace(/\r\n?/gu, "\n")),
    denials,
    effects,
    sqlStatements: raw["sqlStatements"],
    clockCalls,
    dbCompatible: raw["dbCompatible"],
  };
}

function evaluateParity(input: AnyRecord): GateVerdict {
  const { parent, candidate } = resolveTranscripts(input);
  if (parent === undefined || candidate === undefined) {
    return gateVerdict("parity", "inconclusive", ["transcript_rows_missing"], {});
  }
  if (parent.length === 0 || candidate.length === 0) {
    return gateVerdict("parity", "inconclusive", ["transcript_rows_empty"], {
      parentCount: parent.length,
      candidateCount: candidate.length,
    });
  }
  const parentRows = new Map<string, TranscriptResult>();
  const candidateRows = new Map<string, TranscriptResult>();
  for (const raw of parent) {
    const row = asTranscriptRow(raw);
    if (row === undefined) {
      return gateVerdict("parity", "inconclusive", ["parent_transcript_malformed"], {});
    }
    if (parentRows.has(row.requestId)) {
      return gateVerdict("parity", "fail", [`duplicate_parent_request:${row.requestId}`], {});
    }
    parentRows.set(row.requestId, row);
  }
  for (const raw of candidate) {
    const row = asTranscriptRow(raw);
    if (row === undefined) {
      return gateVerdict("parity", "inconclusive", ["candidate_transcript_malformed"], {});
    }
    if (candidateRows.has(row.requestId)) {
      return gateVerdict("parity", "fail", [`duplicate_candidate_request:${row.requestId}`], {});
    }
    candidateRows.set(row.requestId, row);
  }
  const reasons: string[] = [];
  let sqlDelta = 0;
  for (const requestId of parentRows.keys()) {
    if (!candidateRows.has(requestId)) reasons.push(`missing_candidate_request:${requestId}`);
  }
  for (const requestId of candidateRows.keys()) {
    if (!parentRows.has(requestId)) reasons.push(`extra_candidate_request:${requestId}`);
  }
  const sqlDeltas: Record<string, number> = {};
  for (const [requestId, parentRow] of parentRows) {
    const candidateRow = candidateRows.get(requestId);
    if (candidateRow === undefined) continue;
    const fieldChecks: Array<[string, unknown, unknown]> = [
      ["ids", parentRow.ids, candidateRow.ids],
      ["reasons", parentRow.reasons, candidateRow.reasons],
      ["fences", parentRow.fences, candidateRow.fences],
      ["denials", parentRow.denials, candidateRow.denials],
      ["effects", parentRow.effects, candidateRow.effects],
      ["clockCalls", parentRow.clockCalls, candidateRow.clockCalls],
      ["dbCompatible", parentRow.dbCompatible, candidateRow.dbCompatible],
    ];
    for (const [field, parentValue, candidateValue] of fieldChecks) {
      if (JSON.stringify(parentValue) !== JSON.stringify(candidateValue)) {
        reasons.push(`${field}_mismatch:${requestId}`);
        if (field === "dbCompatible") reasons.push(`db_incompatible:${requestId}`);
      }
    }
    const delta = candidateRow.sqlStatements - parentRow.sqlStatements;
    sqlDeltas[requestId] = delta;
    sqlDelta += delta;
    if (delta > P109_MAX_SQL_DELTA) {
      reasons.push(`sql_statements_extra:${requestId}:+${delta}`);
    }
  }
  if (sqlDelta > P109_MAX_SQL_DELTA) {
    reasons.push(`sql_statements_extra:aggregate:+${sqlDelta}`);
  }
  const status: GateStatus = reasons.length === 0 ? "pass" : "fail";
  return gateVerdict("parity", status, reasons, { sqlDelta, sqlDeltas });
}

function normalBlocks(input: AnyRecord): unknown[] | undefined {
  const cost = input["cost"];
  if (isRecord(cost) && Array.isArray(cost["blocks"])) return cost["blocks"];
  for (const key of ["blocks", "costBlocks", "pairBlocks"]) {
    const value = input[key];
    if (Array.isArray(value)) return value;
  }
  return undefined;
}

function parseBlock(raw: unknown): PairBlock | undefined {
  if (!isRecord(raw)) return undefined;
  const numberFields = [
    "parentWarmP95Ms",
    "candidateWarmP95Ms",
    "parentColdMs",
    "candidateColdMs",
    "parentPeakRssBytes",
    "candidatePeakRssBytes",
    "requestsMeasured",
    "timeouts",
  ] as const;
  const numbers: Record<string, number> = {};
  for (const field of numberFields) {
    const value = raw[field];
    if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
    numbers[field] = value;
  }
  if (
    typeof raw["clusterId"] !== "string" ||
    typeof raw["fixtureDigest"] !== "string"
  ) {
    return undefined;
  }
  return {
    clusterId: raw["clusterId"],
    fixtureDigest: raw["fixtureDigest"],
    parentWarmP95Ms: numbers["parentWarmP95Ms"]!,
    candidateWarmP95Ms: numbers["candidateWarmP95Ms"]!,
    parentColdMs: numbers["parentColdMs"]!,
    candidateColdMs: numbers["candidateColdMs"]!,
    parentPeakRssBytes: numbers["parentPeakRssBytes"]!,
    candidatePeakRssBytes: numbers["candidatePeakRssBytes"]!,
    requestsMeasured: numbers["requestsMeasured"]!,
    timeouts: numbers["timeouts"]!,
  };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function pairedUpperRatio(
  blocks: readonly PairBlock[],
  parentKey: keyof PairBlock,
  candidateKey: keyof PairBlock,
): { upper: number; point: number; finite: boolean } {
  const blockRatios = blocks.map((block) => {
    const parentValue = block[parentKey] as number;
    const candidateValue = block[candidateKey] as number;
    const ratio = parentValue > 0 ? candidateValue / parentValue : Number.NaN;
    return Number.isFinite(ratio) ? ratio : Number.POSITIVE_INFINITY;
  });
  const point = median(blockRatios);
  let state = P109_BOOTSTRAP_SEED;
  const rand = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const ratios: number[] = [];
  for (let draw = 0; draw < P109_BOOTSTRAP_MIN_DRAWS; draw += 1) {
    const resampled: number[] = [];
    for (let index = 0; index < blocks.length; index += 1) {
      const pick = Math.floor(rand() * blocks.length);
      resampled.push(blockRatios[pick]!);
    }
    const ratio = median(resampled);
    ratios.push(Number.isFinite(ratio) ? ratio : Number.POSITIVE_INFINITY);
  }
  ratios.sort((a, b) => a - b);
  const upperIndex = Math.min(ratios.length - 1, Math.ceil(ratios.length * 0.95) - 1);
  const upper = ratios[Math.max(0, upperIndex)]!;
  const finite =
    Number.isFinite(upper) &&
    Number.isFinite(point) &&
    blockRatios.every((value) => Number.isFinite(value)) &&
    ratios.every((value) => Number.isFinite(value));
  return { upper, point, finite };
}

function evaluateCost(input: AnyRecord): { verdict: GateVerdict; bounds?: BootstrapBounds } {
  const rawBlocks = normalBlocks(input);
  if (rawBlocks === undefined || rawBlocks.length === 0) {
    return {
      verdict: gateVerdict("cost", "inconclusive", ["paired_blocks_missing"], {}),
    };
  }
  const blocks: PairBlock[] = [];
  for (const raw of rawBlocks) {
    const block = parseBlock(raw);
    if (block === undefined) {
      return {
        verdict: gateVerdict("cost", "inconclusive", ["paired_block_malformed"], {}),
      };
    }
    blocks.push(block);
  }
  const totalRequests = blocks.reduce((sum, block) => sum + block.requestsMeasured, 0);
  const totalTimeouts = blocks.reduce((sum, block) => sum + block.timeouts, 0);
  const validationReasons: string[] = [];
  if (blocks.length < P109_MIN_PAIRED_CLUSTERS) {
    validationReasons.push(
      `insufficient_paired_clusters:${blocks.length}<${P109_MIN_PAIRED_CLUSTERS}`,
    );
  }
  if (totalRequests < P109_MIN_TIMED_REQUESTS) {
    validationReasons.push(
      `insufficient_timed_requests:${totalRequests}<${P109_MIN_TIMED_REQUESTS}`,
    );
  }
  if (totalTimeouts > 0) {
    validationReasons.push(`paired_timeouts:${totalTimeouts}`);
  }
  for (const block of blocks) {
    const positiveFields = [
      block.parentWarmP95Ms,
      block.candidateWarmP95Ms,
      block.parentColdMs,
      block.candidateColdMs,
      block.parentPeakRssBytes,
      block.candidatePeakRssBytes,
      block.requestsMeasured,
    ];
    if (positiveFields.some((value) => !(value > 0))) {
      validationReasons.push(`degenerate_block:${block.clusterId}`);
    }
  }
  if (validationReasons.length > 0) {
    return {
      verdict: gateVerdict("cost", "inconclusive", validationReasons, {
        clusters: blocks.length,
        totalRequests,
        totalTimeouts,
      }),
    };
  }
  const warm = pairedUpperRatio(blocks, "parentWarmP95Ms", "candidateWarmP95Ms");
  const cold = pairedUpperRatio(blocks, "parentColdMs", "candidateColdMs");
  const rss = pairedUpperRatio(blocks, "parentPeakRssBytes", "candidatePeakRssBytes");
  const bounds: BootstrapBounds = {
    seed: P109_BOOTSTRAP_SEED,
    draws: P109_BOOTSTRAP_MIN_DRAWS,
    warmUpper95: warm.upper,
    coldUpper95: cold.upper,
    rssUpper95: rss.upper,
    warmPointRatio: warm.point,
    coldPointRatio: cold.point,
    rssPointRatio: rss.point,
    valid: warm.finite && cold.finite && rss.finite,
    reasons: [],
  };
  if (!bounds.valid) {
    return {
      verdict: gateVerdict("cost", "inconclusive", ["bootstrap_nonfinite_ratio"], bounds),
      bounds,
    };
  }
  const epsilon = 1e-9;
  const reasons: string[] = [];
  if (warm.upper > P109_WARM_P95_MAX_RATIO + epsilon) {
    reasons.push(
      `warm_p95_upper_ratio_exceeds_1.02:${warm.upper.toFixed(6)}`,
    );
  }
  if (cold.upper > P109_COLD_RSS_MAX_RATIO + epsilon) {
    reasons.push(
      `cold_upper_ratio_exceeds_1.05:${cold.upper.toFixed(6)}`,
    );
  }
  if (rss.upper > P109_COLD_RSS_MAX_RATIO + epsilon) {
    reasons.push(
      `peak_rss_upper_ratio_exceeds_1.05:${rss.upper.toFixed(6)}`,
    );
  }
  return {
    verdict: gateVerdict("cost", reasons.length === 0 ? "pass" : "fail", reasons, bounds),
    bounds,
  };
}

function resolveRehearsal(input: AnyRecord): RehearsalInput | undefined {
  const raw =
    input["rehearsal"] ??
    input["nextChangeRehearsal"] ??
    input["rehearsalInput"];
  if (!isRecord(raw)) return undefined;
  const stringArray = (value: unknown): string[] | undefined =>
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
      ? (value as string[])
      : undefined;
  const editedFiles = stringArray(raw["editedFiles"]);
  const consumerEditedFiles = stringArray(raw["consumerEditedFiles"]);
  const changedOutcomes = stringArray(raw["changedOutcomes"]);
  const expectedOutcomes = stringArray(raw["expectedOutcomes"]);
  if (
    typeof raw["beforeSiteCount"] !== "number" ||
    typeof raw["afterSiteCount"] !== "number" ||
    typeof raw["ownerPredicateMatches"] !== "number" ||
    typeof raw["typecheckOk"] !== "boolean" ||
    typeof raw["consumerTestsOk"] !== "boolean" ||
    editedFiles === undefined ||
    consumerEditedFiles === undefined ||
    changedOutcomes === undefined ||
    expectedOutcomes === undefined
  ) {
    return undefined;
  }
  return {
    beforeSiteCount: raw["beforeSiteCount"],
    afterSiteCount: raw["afterSiteCount"],
    editedFiles,
    consumerEditedFiles,
    ownerPredicateMatches: raw["ownerPredicateMatches"],
    typecheckOk: raw["typecheckOk"],
    consumerTestsOk: raw["consumerTestsOk"],
    changedOutcomes,
    expectedOutcomes,
  };
}

function isInternalOwnerFile(path: string): boolean {
  const normalized = path.replace(/\\/gu, "/");
  if (normalized.endsWith(".d.ts")) return false;
  if (!normalized.startsWith("packages/core/src/")) return false;
  const base = normalized.slice("packages/core/src/".length);
  if (base === "index.ts" || base.includes("/test/")) return false;
  return normalized.includes("packages/core/src/internal/");
}

function evaluateRehearsal(input: AnyRecord): GateVerdict {
  const rehearsal = resolveRehearsal(input);
  if (rehearsal === undefined) {
    return gateVerdict("rehearsal", "inconclusive", ["rehearsal_input_missing"], {});
  }
  const reasons: string[] = [];
  if (rehearsal.ownerPredicateMatches !== 1) {
    reasons.push(`owner_predicate_matches:${rehearsal.ownerPredicateMatches}`);
  }
  if (rehearsal.editedFiles.length !== 1) {
    reasons.push(`edited_files_count:${rehearsal.editedFiles.length}`);
  } else if (!isInternalOwnerFile(rehearsal.editedFiles[0]!)) {
    reasons.push(`edited_file_not_internal_owner:${rehearsal.editedFiles[0]}`);
  }
  if (rehearsal.consumerEditedFiles.length !== 0) {
    reasons.push(
      `consumer_edited_files:${rehearsal.consumerEditedFiles.join(",")}`,
    );
  }
  if (
    rehearsal.afterSiteCount !== 1 ||
    !(rehearsal.afterSiteCount < rehearsal.beforeSiteCount)
  ) {
    reasons.push(
      `change_sites_not_reduced:${rehearsal.beforeSiteCount}->${rehearsal.afterSiteCount}`,
    );
  }
  if (rehearsal.typecheckOk !== true) reasons.push("rehearsal_typecheck_failed");
  if (rehearsal.consumerTestsOk !== true) reasons.push("rehearsal_consumer_tests_failed");
  const changed = sortedUnique(rehearsal.changedOutcomes);
  const expected = sortedUnique(rehearsal.expectedOutcomes);
  if (JSON.stringify(changed) !== JSON.stringify(expected)) {
    reasons.push(
      `rehearsal_outcomes_mismatch:changed=[${changed.join(",")}] expected=[${expected.join(",")}]`,
    );
  }
  return gateVerdict(
    "rehearsal",
    reasons.length === 0 ? "pass" : "fail",
    reasons,
    rehearsal,
  );
}

export function evaluateP109Equivalence(rawInput: unknown): EquivalenceReceipt {
  const input: AnyRecord = isRecord(rawInput) ? rawInput : {};
  const declarations = evaluateDeclarations(input);
  const parity = evaluateParity(input);
  const cost = evaluateCost(input);
  const rehearsal = evaluateRehearsal(input);
  const gates: Record<GateId, GateVerdict> = {
    declarations,
    parity,
    cost: cost.verdict,
    rehearsal,
  };
  const gateIds: GateId[] = ["declarations", "parity", "cost", "rehearsal"];
  const allPass = gateIds.every((gateId) => gates[gateId].status === "pass");
  const transitionReasons: string[] = [];
  for (const gateId of gateIds) {
    for (const reason of gates[gateId].reasons) {
      transitionReasons.push(`${gateId}:${reason}`);
    }
    if (gates[gateId].status !== "pass" && gates[gateId].reasons.length === 0) {
      transitionReasons.push(`${gateId}:${gates[gateId].status}`);
    }
  }
  const parentCommit =
    typeof input["parentCommit"] === "string" && input["parentCommit"].length > 0
      ? input["parentCommit"]
      : P109_PARENT_COMMIT;
  const candidateCommit =
    typeof input["candidateCommit"] === "string" && input["candidateCommit"].length > 0
      ? input["candidateCommit"]
      : undefined;
  const decision = allPass ? "accept_candidate" : "retain_parent";
  const sqlDelta =
    isRecord(parity.evidence) && typeof parity.evidence["sqlDelta"] === "number"
      ? parity.evidence["sqlDelta"]
      : 0;
  const declarationDiff =
    isRecord(declarations.evidence) && Array.isArray(declarations.evidence["diff"])
      ? (declarations.evidence["diff"] as PublicDeclarationDiffEntry[])
      : [];
  return {
    schema: P109_EQUIVALENCE_SCHEMA,
    parentSeal: P109_PARENT_SEAL,
    parentCommit,
    ...(candidateCommit !== undefined ? { candidateCommit } : {}),
    admit: allPass,
    decision,
    gates,
    ...(cost.bounds !== undefined ? { bootstrap: cost.bounds } : {}),
    declarationDiff,
    sqlDelta,
    evidenceDigests: {
      declarations: digest(declarations.evidence),
      parity: digest(parity.evidence),
      cost: digest(cost.verdict.evidence),
      rehearsal: digest(rehearsal.evidence),
    },
    reasons: allPass ? [] : transitionReasons.length > 0
      ? transitionReasons
      : ["gate_not_pass"],
  };
}

export async function runP109PairedComparison(
  parentDriver: (request: TranscriptRequest) => Promise<TranscriptResult>,
  candidateDriver: (request: TranscriptRequest) => Promise<TranscriptResult>,
  requests: readonly TranscriptRequest[],
  options: {
    declarations?: { parent: DeclarationSnapshot; candidate: DeclarationSnapshot };
    blocks?: readonly PairBlock[];
    rehearsal?: RehearsalInput;
    candidateCommit?: string;
  } = {},
): Promise<EquivalenceReceipt> {
  const parent: TranscriptResult[] = [];
  const candidate: TranscriptResult[] = [];
  for (const request of requests) {
    parent.push(await parentDriver(request));
    candidate.push(await candidateDriver(request));
  }
  return evaluateP109Equivalence({
    schema: P109_EQUIVALENCE_SCHEMA,
    parentCommit: P109_PARENT_COMMIT,
    ...(options.candidateCommit !== undefined
      ? { candidateCommit: options.candidateCommit }
      : {}),
    declarations: options.declarations,
    transcripts: { parent, candidate },
    blocks: options.blocks,
    rehearsal: options.rehearsal,
  });
}
