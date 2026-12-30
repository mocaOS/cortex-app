/**
 * Wave 113 Lane 8 — paired A/A + A/B equivalence, engine line-reduction and
 * multi-seam one-file rehearsal harness.
 *
 * Composes the Wave 109 equivalence primitives (declaration comparison,
 * bootstrap seed/draw policy, SQL/transcript parity, warm/cold/RSS thresholds)
 * and adds the Wave 113 requirements: A/A calibration gate, net engine.ts
 * line-reduction proof and per-seam one-file rehearsal receipts. Any failed or
 * inconclusive gate returns `{ admit: false, decision: "retain_parent" }`.
 */

import {
  comparePublicDeclarations,
  P109_BOOTSTRAP_MIN_DRAWS,
  P109_BOOTSTRAP_SEED,
  P109_COLD_RSS_MAX_RATIO,
  P109_MAX_SQL_DELTA,
  P109_MIN_TIMED_REQUESTS,
  P109_WARM_P95_MAX_RATIO,
  type BootstrapBounds,
  type GateStatus,
} from "./p109-equivalence.ts";

export const P113_EQUIVALENCE_SCHEMA = "cortex/p113-equivalence@1" as const;
export const EQUIVALENCE_SCHEMA = P113_EQUIVALENCE_SCHEMA;
export const P113_PARENT_SEAL = "seal112" as const;
export const P113_PARENT_COMMIT =
  "a4eeb05ff08dc2110d9239cb94a066479a00177691912bee7efcd6dbba63f012" as const;
export const P113_GATE_IDS = ["declarations", "parity", "cost", "rehearsal"] as const;
export const GATE_IDS = P113_GATE_IDS;
export const P113_MIN_PAIRED_CLUSTERS = 40;
export const P113_MIN_CLUSTERS = P113_MIN_PAIRED_CLUSTERS;
export const P113_MIN_TIMED_REQUESTS = P109_MIN_TIMED_REQUESTS;
export const P113_WARM_P95_MAX_RATIO = P109_WARM_P95_MAX_RATIO;
export const P113_WARM_MAX_RATIO = P113_WARM_P95_MAX_RATIO;
export const P113_COLD_RSS_MAX_RATIO = P109_COLD_RSS_MAX_RATIO;
export const P113_COLD_MAX_RATIO = P113_COLD_RSS_MAX_RATIO;
export const P113_MAX_SQL_DELTA = P109_MAX_SQL_DELTA;
export const P113_BOOTSTRAP_SEED = P109_BOOTSTRAP_SEED;
export const P113_BOOTSTRAP_MIN_DRAWS = P109_BOOTSTRAP_MIN_DRAWS;
export const P113_ENGINE_FILE = "packages/core/src/engine.ts";
export const P113_SEAM_FILES = [
  "packages/core/src/internal/vector-hydration-seam.ts",
  "packages/core/src/internal/sync-bundle-seam.ts",
  "packages/core/src/internal/alias-bridge-seam.ts",
  "packages/core/src/internal/belief-conflict-seam.ts",
  "packages/core/src/internal/subject-mention-seam.ts",
  "packages/core/src/internal/audit-integrity-seam.ts",
] as const;

type AnyRecord = Record<string, unknown>;
type P113GateId = (typeof P113_GATE_IDS)[number];

export interface P113GateVerdict {
  id: P113GateId;
  gate: P113GateId;
  status: GateStatus;
  ok: boolean;
  passed: boolean;
  reasons: string[];
  evidence: unknown;
}

export interface P113CalibrationResult {
  kind: "A/A";
  clusters: number;
  status: GateStatus;
  ok: boolean;
  passed: boolean;
  reasons: string[];
  bootstrap?: BootstrapBounds;
}

export interface P113EquivalenceReceipt {
  schema: typeof P113_EQUIVALENCE_SCHEMA;
  parentSeal: string;
  parentCommit: string;
  candidateCommit?: string;
  admit: boolean;
  decision: "accept_candidate" | "retain_parent";
  reasons: string[];
  gates: Record<P113GateId, P113GateVerdict>;
  bootstrap?: BootstrapBounds;
  calibration: P113CalibrationResult;
  aaCalibration: P113CalibrationResult;
  sqlDelta: number;
  rehearsals: AnyRecord[];
  multiSeamRehearsal: {
    seamCount: number;
    seams: AnyRecord[];
    passed: boolean;
    ok: boolean;
    status: GateStatus;
    reasons: string[];
  };
  lineReduction: AnyRecord;
}

export interface P113ReceiptVerification {
  ok: boolean;
  valid: boolean;
  reasons: string[];
}

function isRecord(value: unknown): value is AnyRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readNumber(record: AnyRecord, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function gateVerdict(
  id: P113GateId,
  status: GateStatus,
  reasons: string[],
  evidence: unknown,
): P113GateVerdict {
  const ok = status === "pass";
  return { id, gate: id, status, ok, passed: ok, reasons, evidence };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface ParsedPairBlock {
  clusterId: string;
  parentWarm: number;
  candidateWarm: number;
  parentCold: number;
  candidateCold: number;
  parentRss: number;
  candidateRss: number;
  requestsMeasured: number;
  timeouts: number;
}

function parsePairBlock(raw: unknown, index: number): ParsedPairBlock | undefined {
  if (!isRecord(raw)) return undefined;
  const parent = isRecord(raw.parent) ? raw.parent : undefined;
  const candidate = isRecord(raw.candidate) ? raw.candidate : undefined;
  const pick = (
    keys: readonly string[],
    nestedKeys: readonly string[],
    nested?: AnyRecord,
  ): number | undefined => {
    const direct = readNumber(raw, keys);
    if (direct !== undefined) return direct;
    return nested ? readNumber(nested, nestedKeys) : undefined;
  };
  const parentWarm = pick(
    [
      "parentWarmP95Ms",
      "parentWarmP95",
      "warmParentP95Ms",
      "parentParentWarmP95Ms",
      "controlParentWarmP95Ms",
      "selfParentWarmP95Ms",
      "aWarmP95Ms",
      "aaParentWarmP95Ms",
    ],
    ["warmP95Ms", "warmP95"],
    parent,
  );
  const candidateWarm = pick(
    [
      "candidateWarmP95Ms",
      "candidateWarmP95",
      "warmCandidateP95Ms",
      "candidateParentWarmP95Ms",
      "controlCandidateWarmP95Ms",
      "selfCandidateWarmP95Ms",
      "bWarmP95Ms",
      "aaCandidateWarmP95Ms",
    ],
    ["warmP95Ms", "warmP95"],
    candidate,
  );
  const parentCold = pick(
    ["parentColdMs", "coldParentMs", "aColdMs", "aaParentColdMs"],
    ["coldMs", "cold"],
    parent,
  );
  const candidateCold = pick(
    ["candidateColdMs", "coldCandidateMs", "bColdMs", "aaCandidateColdMs"],
    ["coldMs", "cold"],
    candidate,
  );
  const parentRss = pick(
    ["parentPeakRssBytes", "parentRssBytes", "rssParentBytes", "aaParentPeakRssBytes"],
    ["peakRssBytes", "rssBytes"],
    parent,
  );
  const candidateRss = pick(
    ["candidatePeakRssBytes", "candidateRssBytes", "rssCandidateBytes", "aaCandidatePeakRssBytes"],
    ["peakRssBytes", "rssBytes"],
    candidate,
  );
  if (
    parentWarm === undefined ||
    candidateWarm === undefined ||
    parentCold === undefined ||
    candidateCold === undefined ||
    parentRss === undefined ||
    candidateRss === undefined
  ) {
    return undefined;
  }
  const clusterId =
    typeof raw.clusterId === "string" && raw.clusterId.length > 0
      ? raw.clusterId
      : `cluster-${index}`;
  const requestsMeasured =
    readNumber(raw, ["requestsMeasured", "requests", "timedRequests"]) ?? 0;
  const timeouts = readNumber(raw, ["timeouts", "timeoutCount"]) ?? 0;
  return {
    clusterId,
    parentWarm,
    candidateWarm,
    parentCold,
    candidateCold,
    parentRss,
    candidateRss,
    requestsMeasured,
    timeouts,
  };
}

function parseBlocks(rawBlocks: readonly unknown[], kind: "ab" | "aa"): {
  blocks: ParsedPairBlock[];
  reasons: string[];
} {
  const blocks: ParsedPairBlock[] = [];
  const reasons: string[] = [];
  for (let index = 0; index < rawBlocks.length; index += 1) {
    const raw = rawBlocks[index];
    if (kind === "ab" && isRecord(raw) && raw.kind === "aa") continue;
    if (kind === "aa" && isRecord(raw) && raw.kind === "ab") continue;
    const parsed = parsePairBlock(raw, index);
    if (parsed === undefined) {
      reasons.push(`${kind}: malformed_pair_block:${index}`);
      continue;
    }
    blocks.push(parsed);
  }
  return { blocks, reasons };
}

function resolveAbBlocks(input: AnyRecord): unknown[] | undefined {
  const cost = isRecord(input.cost) ? input.cost : undefined;
  const candidates: unknown[] = [
    input.blocks,
    input.abBlocks,
    cost?.blocks,
    input.costBlocks,
    input.pairBlocks,
    input.allBlocks,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) return candidate;
  }
  return undefined;
}

function resolveAaBlocks(input: AnyRecord): unknown[] | undefined {
  const cost = isRecord(input.cost) ? input.cost : undefined;
  const containers = [
    input.aaControl,
    input.aa,
    input.aAControl,
    input.pairedAA,
    input.control,
    input.selfControl,
    cost?.aaControl,
    input.calibration,
    input.aaCalibration,
  ];
  const candidates: unknown[] = [
    input.aaBlocks,
    cost?.aaBlocks,
    input.aaControlBlocks,
    input.aaPairBlocks,
    input.aaBlocks,
    input.controlBlocks,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) return candidate;
  }
  for (const container of containers) {
    if (isRecord(container) && Array.isArray(container.blocks) && container.blocks.length > 0) {
      return container.blocks;
    }
  }
  return undefined;
}

function computePairedBootstrap(
  blocks: readonly ParsedPairBlock[],
  label: string,
): { bounds: BootstrapBounds; reasons: string[] } {
  const reasons: string[] = [];
  const draws = P113_BOOTSTRAP_MIN_DRAWS;
  const seed = P113_BOOTSTRAP_SEED;
  let parentWarmSum = 0;
  let candidateWarmSum = 0;
  let parentColdSum = 0;
  let candidateColdSum = 0;
  let parentRssSum = 0;
  let candidateRssSum = 0;
  let timeouts = 0;
  let totalRequests = 0;
  for (const block of blocks) {
    if (
      block.parentWarm <= 0 ||
      block.candidateWarm <= 0 ||
      block.parentCold <= 0 ||
      block.candidateCold <= 0 ||
      block.parentRss <= 0 ||
      block.candidateRss <= 0
    ) {
      reasons.push(`${label}: degenerate_or_nonpositive_block:${block.clusterId}`);
      continue;
    }
    parentWarmSum += block.parentWarm;
    candidateWarmSum += block.candidateWarm;
    parentColdSum += block.parentCold;
    candidateColdSum += block.candidateCold;
    parentRssSum += block.parentRss;
    candidateRssSum += block.candidateRss;
    timeouts += block.timeouts;
    totalRequests += block.requestsMeasured;
  }
  if (blocks.length < P113_MIN_PAIRED_CLUSTERS) {
    reasons.push(
      `${label}: insufficient_paired_clusters:${blocks.length}<${P113_MIN_PAIRED_CLUSTERS}`,
    );
  }
  if (totalRequests < P113_MIN_TIMED_REQUESTS) {
    reasons.push(
      `${label}: insufficient_timed_requests:${totalRequests}<${P113_MIN_TIMED_REQUESTS}`,
    );
  }
  if (timeouts > 0) {
    reasons.push(`${label}: timeouts:${timeouts}`);
  }
  if (parentWarmSum <= 0 || parentColdSum <= 0 || parentRssSum <= 0) {
    reasons.push(`${label}: nonpositive_aggregate_parent`);
  }
  if (reasons.length > 0) {
    const invalid: BootstrapBounds = {
      seed,
      draws,
      warmUpper95: Number.POSITIVE_INFINITY,
      coldUpper95: Number.POSITIVE_INFINITY,
      rssUpper95: Number.POSITIVE_INFINITY,
      warmPointRatio: Number.POSITIVE_INFINITY,
      coldPointRatio: Number.POSITIVE_INFINITY,
      rssPointRatio: Number.POSITIVE_INFINITY,
      valid: false,
      reasons,
    };
    return { bounds: invalid, reasons };
  }
  const random = mulberry32(seed);
  const warmRatios: number[] = [];
  const coldRatios: number[] = [];
  const rssRatios: number[] = [];
  const n = blocks.length;
  for (let draw = 0; draw < draws; draw += 1) {
    let wParent = 0;
    let wCandidate = 0;
    let cParent = 0;
    let cCandidate = 0;
    let rParent = 0;
    let rCandidate = 0;
    for (let pick = 0; pick < n; pick += 1) {
      const index = Math.floor(random() * n);
      const block = blocks[index]!;
      wParent += block.parentWarm;
      wCandidate += block.candidateWarm;
      cParent += block.parentCold;
      cCandidate += block.candidateCold;
      rParent += block.parentRss;
      rCandidate += block.candidateRss;
    }
    warmRatios.push(wCandidate / wParent);
    coldRatios.push(cCandidate / cParent);
    rssRatios.push(rCandidate / rParent);
  }
  warmRatios.sort((a, b) => a - b);
  coldRatios.sort((a, b) => a - b);
  rssRatios.sort((a, b) => a - b);
  const upperIndex = Math.min(draws - 1, Math.floor(0.95 * draws));
  const bounds: BootstrapBounds = {
    seed,
    draws,
    clusters: n,
    warmUpper95: warmRatios[upperIndex]!,
    coldUpper95: coldRatios[upperIndex]!,
    rssUpper95: rssRatios[upperIndex]!,
    warmPointRatio: candidateWarmSum / parentWarmSum,
    coldPointRatio: candidateColdSum / parentColdSum,
    rssPointRatio: candidateRssSum / parentRssSum,
    valid: true,
    reasons: [],
  } as BootstrapBounds & { clusters: number };
  return { bounds, reasons };
}

function evaluateDeclarationsGate(input: AnyRecord): P113GateVerdict {
  let parent: unknown;
  let candidate: unknown;
  for (const key of ["declarations", "declarationSnapshots"]) {
    const container = input[key];
    if (isRecord(container) && (container.parent !== undefined || container.candidate !== undefined)) {
      parent = container.parent;
      candidate = container.candidate;
      break;
    }
  }
  if (parent === undefined && candidate === undefined) {
    parent = input.parentDeclarations;
    candidate = input.candidateDeclarations;
  }
  if (parent === undefined || candidate === undefined) {
    const reasons = ["declaration_snapshots_missing"];
    return gateVerdict("declarations", "fail", reasons, {
      parentPresent: parent !== undefined,
      candidatePresent: candidate !== undefined,
    });
  }
  const diff = comparePublicDeclarations(parent, candidate);
  if (diff.length === 0) {
    return gateVerdict("declarations", "pass", [], { diff: [] });
  }
  const reasons = diff.map(
    (entry) =>
      `declaration_${entry.kind}:${entry.path}${entry.symbol ? `:${entry.symbol}` : ""}`,
  );
  return gateVerdict("declarations", "fail", reasons, { diff });
}

function resolveTranscriptSnapshots(input: AnyRecord): {
  parent?: unknown[];
  candidate?: unknown[];
} {
  for (const key of ["transcripts", "parity", "transcriptResults"]) {
    const container = input[key];
    if (isRecord(container)) {
      const parent = container.parent;
      const candidate = container.candidate;
      if (Array.isArray(parent) || Array.isArray(candidate)) {
        return {
          parent: Array.isArray(parent) ? parent : undefined,
          candidate: Array.isArray(candidate) ? candidate : undefined,
        };
      }
    }
  }
  const parent = input.parentTranscripts;
  const candidate = input.candidateTranscripts;
  if (Array.isArray(parent) || Array.isArray(candidate)) {
    return {
      parent: Array.isArray(parent) ? parent : undefined,
      candidate: Array.isArray(candidate) ? candidate : undefined,
    };
  }
  return {};
}

function canonicalRow(raw: unknown): AnyRecord | undefined {
  if (!isRecord(raw) || typeof raw.requestId !== "string") return undefined;
  const stringArray = (value: unknown): string[] | undefined =>
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
      ? (value as string[]).map((entry) => entry.replace(/\r\n?/gu, "\n"))
      : undefined;
  const ids = stringArray(raw.ids);
  const reasons = stringArray(raw.reasons);
  const fences = stringArray(raw.fences);
  const denials = stringArray(raw.denials);
  const clockCalls = stringArray(raw.clockCalls);
  if (
    ids === undefined ||
    reasons === undefined ||
    fences === undefined ||
    denials === undefined ||
    clockCalls === undefined ||
    !Array.isArray(raw.effects) ||
    typeof raw.sqlStatements !== "number" ||
    !Number.isFinite(raw.sqlStatements) ||
    typeof raw.dbCompatible !== "boolean"
  ) {
    return undefined;
  }
  return {
    requestId: raw.requestId,
    ids,
    reasons,
    fences,
    denials,
    effects: raw.effects,
    sqlStatements: raw.sqlStatements,
    clockCalls,
    dbCompatible: raw.dbCompatible,
  };
}

function evaluateParityGate(input: AnyRecord): {
  verdict: P113GateVerdict;
  sqlDelta: number;
} {
  const { parent, candidate } = resolveTranscriptSnapshots(input);
  if (parent === undefined || candidate === undefined || parent.length === 0 || candidate.length === 0) {
    return {
      verdict: gateVerdict("parity", "fail", ["transcript_rows_missing_or_empty"], {}),
      sqlDelta: 0,
    };
  }
  const parentRows = new Map<string, AnyRecord>();
  const candidateRows = new Map<string, AnyRecord>();
  const reasons: string[] = [];
  for (const raw of parent) {
    const row = canonicalRow(raw);
    if (row === undefined) {
      reasons.push("parent_transcript_malformed");
      continue;
    }
    if (parentRows.has(row.requestId as string)) {
      reasons.push(`duplicate_parent_request:${String(row.requestId)}`);
    }
    parentRows.set(row.requestId as string, row);
  }
  for (const raw of candidate) {
    const row = canonicalRow(raw);
    if (row === undefined) {
      reasons.push("candidate_transcript_malformed");
      continue;
    }
    if (candidateRows.has(row.requestId as string)) {
      reasons.push(`duplicate_candidate_request:${String(row.requestId)}`);
    }
    candidateRows.set(row.requestId as string, row);
  }
  for (const requestId of parentRows.keys()) {
    if (!candidateRows.has(requestId)) reasons.push(`missing_candidate_request:${requestId}`);
  }
  for (const requestId of candidateRows.keys()) {
    if (!parentRows.has(requestId)) reasons.push(`extra_candidate_request:${requestId}`);
  }
  let sqlDelta = 0;
  const fields = [
    "ids",
    "reasons",
    "fences",
    "denials",
    "effects",
    "clockCalls",
    "dbCompatible",
  ] as const;
  for (const [requestId, parentRow] of parentRows) {
    const candidateRow = candidateRows.get(requestId);
    if (candidateRow === undefined) continue;
    for (const field of fields) {
      if (JSON.stringify(parentRow[field]) !== JSON.stringify(candidateRow[field])) {
        reasons.push(`${field}_mismatch:${requestId}`);
      }
    }
    const delta =
      (candidateRow.sqlStatements as number) - (parentRow.sqlStatements as number);
    sqlDelta += delta;
    if (delta > P113_MAX_SQL_DELTA) {
      reasons.push(`sql_statements_extra:${requestId}:+${delta}`);
    }
  }
  if (sqlDelta > P113_MAX_SQL_DELTA) {
    reasons.push(`sql_statements_extra:aggregate:+${sqlDelta}`);
  }
  const status: GateStatus = reasons.length === 0 ? "pass" : "fail";
  return {
    verdict: gateVerdict("parity", status, reasons, { sqlDelta }),
    sqlDelta,
  };
}

function evaluateCalibrationGate(
  input: AnyRecord,
): {
  calibration: P113CalibrationResult;
  aaBounds?: BootstrapBounds;
  reasons: string[];
} {
  const rawBlocks = resolveAaBlocks(input);
  if (rawBlocks === undefined) {
    const calibration: P113CalibrationResult = {
      kind: "A/A",
      clusters: 0,
      status: "fail",
      ok: false,
      passed: false,
      reasons: ["a/a calibration blocks missing"],
    };
    return { calibration, reasons: calibration.reasons };
  }
  const { blocks, reasons: parseReasons } = parseBlocks(rawBlocks, "aa");
  const { bounds, reasons: bootstrapReasons } = computePairedBootstrap(
    blocks,
    "a/a calibration",
  );
  const reasons = [...parseReasons, ...bootstrapReasons];
  if (bounds.valid) {
    if (bounds.warmUpper95 > P113_WARM_P95_MAX_RATIO + 1e-9) {
      reasons.push(
        `a/a calibration warm_p95_upper95 ${bounds.warmUpper95.toFixed(4)} exceeds ${P113_WARM_P95_MAX_RATIO} (bootstrap ratio)`,
      );
    }
    if (bounds.coldUpper95 > P113_COLD_RSS_MAX_RATIO + 1e-9) {
      reasons.push(
        `a/a calibration cold_upper95 ${bounds.coldUpper95.toFixed(4)} exceeds ${P113_COLD_RSS_MAX_RATIO}`,
      );
    }
    if (bounds.rssUpper95 > P113_COLD_RSS_MAX_RATIO + 1e-9) {
      reasons.push(
        `a/a calibration rss_upper95 ${bounds.rssUpper95.toFixed(4)} exceeds ${P113_COLD_RSS_MAX_RATIO}`,
      );
    }
  }
  const status: GateStatus = reasons.length === 0 ? "pass" : "fail";
  const calibration: P113CalibrationResult = {
    kind: "A/A",
    clusters: blocks.length,
    status,
    ok: status === "pass",
    passed: status === "pass",
    reasons,
    bootstrap: bounds,
  };
  return { calibration, aaBounds: bounds, reasons };
}

function evaluateCostGate(input: AnyRecord): {
  verdict: P113GateVerdict;
  bootstrap?: BootstrapBounds;
  calibration: P113CalibrationResult;
} {
  const { calibration, aaBounds, reasons: aaReasons } = evaluateCalibrationGate(input);
  const rawBlocks = resolveAbBlocks(input);
  const reasons = [...aaReasons];
  let bootstrap: BootstrapBounds | undefined;
  if (rawBlocks === undefined) {
    reasons.push("cost paired blocks missing");
  } else {
    const { blocks, reasons: parseReasons } = parseBlocks(rawBlocks, "ab");
    reasons.push(...parseReasons);
    const computed = computePairedBootstrap(blocks, "a/b");
    bootstrap = computed.bounds;
    reasons.push(...computed.reasons);
    if (bootstrap.valid) {
      if (bootstrap.warmUpper95 > P113_WARM_P95_MAX_RATIO + 1e-9) {
        reasons.push(
          `a/b warm_p95_upper95 ${bootstrap.warmUpper95.toFixed(4)} exceeds ${P113_WARM_P95_MAX_RATIO} (bootstrap ratio)`,
        );
      }
      if (bootstrap.coldUpper95 > P113_COLD_RSS_MAX_RATIO + 1e-9) {
        reasons.push(
          `a/b cold_upper95 ${bootstrap.coldUpper95.toFixed(4)} exceeds ${P113_COLD_RSS_MAX_RATIO}`,
        );
      }
      if (bootstrap.rssUpper95 > P113_COLD_RSS_MAX_RATIO + 1e-9) {
        reasons.push(
          `a/b rss_upper95 ${bootstrap.rssUpper95.toFixed(4)} exceeds ${P113_COLD_RSS_MAX_RATIO}`,
        );
      }
    }
  }
  const status: GateStatus = reasons.length === 0 ? "pass" : "fail";
  return {
    verdict: gateVerdict("cost", status, reasons, {
      bootstrap,
      calibration: { status: calibration.status, bootstrap: aaBounds },
    }),
    bootstrap,
    calibration,
  };
}

function rehearsalEntriesFromInput(input: AnyRecord): AnyRecord[] | undefined {
  const multi = isRecord(input.multiSeamRehearsal)
    ? input.multiSeamRehearsal
    : undefined;
  if (Array.isArray(input.rehearsals)) {
    return input.rehearsals.filter(isRecord);
  }
  if (Array.isArray(multi?.seams)) {
    return multi.seams.filter(isRecord);
  }
  for (const key of ["rehearsal", "nextChangeRehearsal", "rehearsalInput"]) {
    const value = input[key];
    if (isRecord(value)) return [value];
  }
  return undefined;
}

function validateRehearsalEntry(entry: AnyRecord, index: number): string[] {
  const reasons: string[] = [];
  const edited = Array.isArray(entry.editedFiles)
    ? entry.editedFiles
    : Array.isArray(entry.files)
      ? entry.files
      : typeof entry.file === "string"
        ? [entry.file]
        : [];
  if (edited.length !== 1 || typeof edited[0] !== "string") {
    reasons.push(`rehearsal[${index}]: must_edit_exactly_one_file`);
  } else {
    const file = edited[0];
    if (
      !file.startsWith("packages/core/src/internal/") ||
      !file.endsWith(".ts") ||
      file.endsWith(".d.ts")
    ) {
      reasons.push(`rehearsal[${index}]: not_internal_seam_owner:${file}`);
    }
  }
  const consumerEdits = Array.isArray(entry.consumerEditedFiles)
    ? entry.consumerEditedFiles
    : [];
  if (consumerEdits.length !== 0) {
    reasons.push(`rehearsal[${index}]: consumer_file_edited`);
  }
  if (entry.ownerPredicateMatches !== 1) {
    reasons.push(`rehearsal[${index}]: owner_predicate_matches_not_one`);
  }
  const before = readNumber(entry, ["beforeSiteCount"]);
  const after = readNumber(entry, ["afterSiteCount"]);
  if (before === undefined || after === undefined || after >= before) {
    reasons.push(
      `rehearsal[${index}]: site_count_not_reduced:before=${String(before)} after=${String(after)}`,
    );
  }
  if (entry.typecheckOk !== true) {
    reasons.push(`rehearsal[${index}]: typecheck_failed`);
  }
  if (entry.consumerTestsOk !== true) {
    reasons.push(`rehearsal[${index}]: consumer_tests_failed`);
  }
  const changed = Array.isArray(entry.changedOutcomes)
    ? entry.changedOutcomes.map(String).sort()
    : [];
  const expected = Array.isArray(entry.expectedOutcomes)
    ? entry.expectedOutcomes.map(String).sort()
    : [];
  if (
    !Array.isArray(entry.changedOutcomes) ||
    !Array.isArray(entry.expectedOutcomes) ||
    JSON.stringify(changed) !== JSON.stringify(expected)
  ) {
    reasons.push(`rehearsal[${index}]: changed_outcomes_mismatch`);
  }
  if (reasons.length === 0 && expected.length === 0 && before === after) {
    reasons.push(`rehearsal[${index}]: noop_rehearsal`);
  }
  return reasons;
}

function lineCandidateRecords(
  input: AnyRecord,
  rehearsals: readonly AnyRecord[],
): AnyRecord[] {
  const records: AnyRecord[] = [];
  for (const key of [
    "lineReduction",
    "engineLineReduction",
    "lineReductionProof",
    "engineLines",
    "engineLineEvidence",
    "engineTsLines",
    "engineLineCounts",
    "engineSource",
    "sourceLines",
    "sourceLineCounts",
    "fileLineCounts",
    "lineCounts",
  ]) {
    const value = input[key];
    if (isRecord(value)) {
      records.push(value);
      for (const nestedKey of ["engine.ts", "packages/core/src/engine.ts"]) {
        const nested = value[nestedKey];
        if (isRecord(nested)) records.push(nested);
      }
    }
  }
  records.push(input);
  for (const rehearsal of rehearsals) {
    for (const key of [
      "engineLines",
      "engineLineCounts",
      "lineCounts",
      "fileDeltas",
      "lineDeltas",
    ]) {
      const value = rehearsal[key];
      if (isRecord(value)) records.push(value);
    }
    records.push(rehearsal);
  }
  return records;
}

function evaluateLineReduction(
  input: AnyRecord,
  rehearsals: readonly AnyRecord[],
): AnyRecord {
  const beforeKeys = [
    "beforeLines",
    "parentLines",
    "parentEngineLines",
    "engineBeforeLines",
    "linesBefore",
    "before",
    "engineLinesParent",
    "parentEngineLineCount",
    "engineLinesBefore",
    "engineLineCountBefore",
    "parentLineCount",
    "parent",
  ] as const;
  const afterKeys = [
    "afterLines",
    "candidateLines",
    "candidateEngineLines",
    "engineAfterLines",
    "linesAfter",
    "after",
    "engineLinesCandidate",
    "candidateEngineLineCount",
    "engineLinesAfter",
    "engineLineCountAfter",
    "candidateLineCount",
    "candidate",
  ] as const;
  let beforeLines: number | undefined;
  let afterLines: number | undefined;
  let file = P113_ENGINE_FILE;
  let seamFiles: string[] | undefined;
  for (const record of lineCandidateRecords(input, rehearsals)) {
    if (beforeLines === undefined || afterLines === undefined) {
      const before = readNumber(record, beforeKeys);
      const after = readNumber(record, afterKeys);
      if (before !== undefined && after !== undefined) {
        beforeLines = before;
        afterLines = after;
      }
    }
    if (typeof record.file === "string" && record.file.includes("engine.ts")) {
      file = record.file;
    } else if (
      typeof record.fileName === "string" &&
      record.fileName.includes("engine.ts")
    ) {
      file = record.fileName;
    }
    if (Array.isArray(record.seamFiles)) {
      seamFiles = record.seamFiles.filter(
        (entry): entry is string => typeof entry === "string",
      );
    }
  }
  const rehearsalFiles = new Set<string>();
  for (const rehearsal of rehearsals) {
    const edited = Array.isArray(rehearsal.editedFiles)
      ? rehearsal.editedFiles
      : Array.isArray(rehearsal.files)
        ? rehearsal.files
        : typeof rehearsal.file === "string"
          ? [rehearsal.file]
          : [];
    for (const entry of edited) if (typeof entry === "string") rehearsalFiles.add(entry);
  }
  const reasons: string[] = [];
  const resolvedBefore = beforeLines ?? 0;
  const resolvedAfter = afterLines ?? 0;
  if (beforeLines === undefined || afterLines === undefined) {
    reasons.push("engine line reduction proof missing before/after line counts");
  }
  if (resolvedBefore <= 0 || resolvedAfter < 0) {
    reasons.push(
      `engine line counts invalid: beforeLines=${resolvedBefore} afterLines=${resolvedAfter}`,
    );
  }
  const removedLines = resolvedBefore - resolvedAfter;
  const netDelta = resolvedAfter - resolvedBefore;
  const minimumReductionLines =
    readNumber(input, ["minimumReductionLines"]) ?? 1;
  if (
    beforeLines !== undefined &&
    afterLines !== undefined &&
    (resolvedAfter >= resolvedBefore || removedLines < minimumReductionLines)
  ) {
    reasons.push(
      `engine line reduction not proven: beforeLines=${resolvedBefore} afterLines=${resolvedAfter} net_delta=${netDelta} removed=${removedLines} (candidate must shrink)`,
    );
  }
  if (!file.includes("engine.ts")) {
    reasons.push(`engine line reduction targets wrong file:${file}`);
  }
  if (seamFiles !== undefined) {
    if (seamFiles.length !== P113_SEAM_FILES.length) {
      reasons.push(
        `engine line reduction seam count ${seamFiles.length} != ${P113_SEAM_FILES.length}`,
      );
    }
    for (const expected of P113_SEAM_FILES) {
      if (!seamFiles.includes(expected)) {
        reasons.push(`engine line reduction missing seam:${expected}`);
      }
    }
  }
  if (Array.isArray(input.rehearsals)) {
    for (const expected of P113_SEAM_FILES) {
      if (!rehearsalFiles.has(expected)) {
        reasons.push(`multi-seam rehearsal missing seam:${expected}`);
      }
    }
  }
  const ok = reasons.length === 0;
  return {
    file,
    path: file,
    beforeLines: resolvedBefore,
    afterLines: resolvedAfter,
    parentLines: resolvedBefore,
    candidateLines: resolvedAfter,
    removedLines,
    reductionLines: removedLines,
    delta: netDelta,
    lineDelta: netDelta,
    netLineDelta: netDelta,
    minimumReductionLines,
    seamFiles: seamFiles ?? [...rehearsalFiles],
    seamCount: (seamFiles ?? [...rehearsalFiles]).length,
    ok,
    passed: ok,
    proofOk: ok,
    reasons,
  };
}

function evaluateRehearsalGate(input: AnyRecord): {
  verdict: P113GateVerdict;
  rehearsals: AnyRecord[];
  lineReduction: AnyRecord;
  multiSeamRehearsal: P113EquivalenceReceipt["multiSeamRehearsal"];
} {
  const entries = rehearsalEntriesFromInput(input);
  const reasons: string[] = [];
  const rehearsals = entries ?? [];
  if (entries === undefined || entries.length === 0) {
    reasons.push("rehearsal evidence missing");
  } else {
    for (let index = 0; index < entries.length; index += 1) {
      reasons.push(...validateRehearsalEntry(entries[index]!, index));
    }
    const expectedSeamCount = Array.isArray(input.rehearsals)
      ? P113_SEAM_FILES.length
      : 1;
    if (entries.length < expectedSeamCount) {
      reasons.push(
        `multi-seam rehearsal has ${entries.length} entries, expected at least ${expectedSeamCount}`,
      );
    }
  }
  const lineReduction = evaluateLineReduction(input, rehearsals);
  if (lineReduction.ok !== true) {
    for (const reason of lineReduction.reasons as string[]) {
      reasons.push(`engine line reduction: ${reason}`);
    }
  }
  const status: GateStatus = reasons.length === 0 ? "pass" : "fail";
  const verdict = gateVerdict("rehearsal", status, reasons, {
    rehearsals,
    lineReduction,
  });
  const multiSeamRehearsal = {
    seamCount: rehearsals.length,
    seams: rehearsals,
    passed: status === "pass",
    ok: status === "pass",
    status,
    reasons: reasons.length > 0 ? reasons : [],
  };
  return { verdict, rehearsals, lineReduction, multiSeamRehearsal };
}

export function evaluateP113Equivalence(rawInput: unknown): P113EquivalenceReceipt {
  const input = isRecord(rawInput) ? rawInput : {};
  const declarationsGate = evaluateDeclarationsGate(input);
  const { verdict: parityGate, sqlDelta } = evaluateParityGate(input);
  const { verdict: costGate, bootstrap, calibration } = evaluateCostGate(input);
  const {
    verdict: rehearsalGate,
    rehearsals,
    lineReduction,
    multiSeamRehearsal,
  } = evaluateRehearsalGate(input);
  const gates: Record<P113GateId, P113GateVerdict> = {
    declarations: declarationsGate,
    parity: parityGate,
    cost: costGate,
    rehearsal: rehearsalGate,
  };
  const reasons: string[] = [];
  for (const gateId of P113_GATE_IDS) {
    const gate = gates[gateId];
    for (const reason of gate.reasons) {
      reasons.push(`${gateId}: ${reason}`);
    }
  }
  if (calibration.status !== "pass") {
    for (const reason of calibration.reasons) {
      const text = `calibration: ${reason}`;
      if (!reasons.includes(text)) reasons.push(text);
    }
  }
  const allPass = P113_GATE_IDS.every((id) => gates[id].status === "pass");
  const admit = allPass && calibration.status === "pass" && reasons.length === 0;
  const parentSeal =
    typeof input.parentSeal === "string" && input.parentSeal.length > 0
      ? input.parentSeal
      : P113_PARENT_SEAL;
  const parentCommit =
    typeof input.parentCommit === "string" && input.parentCommit.length > 0
      ? input.parentCommit
      : P113_PARENT_COMMIT;
  const candidateCommit =
    typeof input.candidateCommit === "string" ? input.candidateCommit : undefined;
  return {
    schema: P113_EQUIVALENCE_SCHEMA,
    parentSeal,
    parentCommit,
    ...(candidateCommit !== undefined ? { candidateCommit } : {}),
    admit,
    decision: admit ? "accept_candidate" : "retain_parent",
    reasons,
    gates,
    ...(bootstrap !== undefined ? { bootstrap } : {}),
    calibration,
    aaCalibration: calibration,
    sqlDelta,
    rehearsals,
    multiSeamRehearsal,
    lineReduction,
  };
}

export const runP113Equivalence = evaluateP113Equivalence;

function normalizeGateMap(gates: unknown): Record<string, AnyRecord> {
  const map: Record<string, AnyRecord> = {};
  if (Array.isArray(gates)) {
    for (const gate of gates) {
      if (!isRecord(gate)) continue;
      const key = gate.id ?? gate.gate ?? gate.name;
      if (typeof key === "string") map[key] = gate;
    }
  } else if (isRecord(gates)) {
    for (const [key, value] of Object.entries(gates)) {
      if (isRecord(value)) map[key] = value;
    }
  }
  return map;
}

export function verifyP113EquivalenceReceipt(
  receipt: unknown,
): P113ReceiptVerification {
  const reasons: string[] = [];
  if (!isRecord(receipt)) {
    return { ok: false, valid: false, reasons: ["receipt_missing"] };
  }
  if (receipt.schema !== P113_EQUIVALENCE_SCHEMA) {
    reasons.push("schema_mismatch");
  }
  const gates = normalizeGateMap(receipt.gates);
  let allGatesPass = true;
  for (const gateId of P113_GATE_IDS) {
    const gate = gates[gateId];
    if (gate === undefined) {
      reasons.push(`gate_missing:${gateId}`);
      allGatesPass = false;
      continue;
    }
    let status: GateStatus = "inconclusive";
    if (
      gate.status === "pass" ||
      gate.status === "fail" ||
      gate.status === "inconclusive"
    ) {
      status = gate.status;
    } else if (gate.ok === true || gate.passed === true) {
      status = "pass";
    } else if (gate.ok === false || gate.passed === false) {
      status = "fail";
    }
    if (status !== "pass") {
      allGatesPass = false;
      reasons.push(`gate_not_passing:${gateId}`);
    }
    const gateReasons = Array.isArray(gate.reasons) ? gate.reasons : [];
    if (status === "pass" && gateReasons.length > 0) {
      reasons.push(`passing_gate_has_reasons:${gateId}`);
    }
    if (gate.ok === false || gate.passed === false) {
      if (status === "pass") reasons.push(`gate_flags_inconsistent:${gateId}`);
    }
  }
  const calibration = isRecord(receipt.calibration) ? receipt.calibration : undefined;
  let calibrationPass = true;
  if (calibration !== undefined) {
    if (calibration.status !== "pass" || calibration.ok === false || calibration.passed === false) {
      calibrationPass = false;
      reasons.push("calibration_not_passing");
    }
  } else {
    calibrationPass = false;
    reasons.push("calibration_missing");
  }
  const topReasons = Array.isArray(receipt.reasons)
    ? receipt.reasons.filter((entry) => typeof entry === "string")
    : [];
  const expectedAdmit = allGatesPass && calibrationPass && topReasons.length === 0;
  const admit = receipt.admit === true;
  if (admit !== expectedAdmit) {
    reasons.push(
      `admission_inconsistent:admit=${String(receipt.admit)} expected=${String(expectedAdmit)}`,
    );
  }
  if (admit) {
    if (receipt.decision !== "accept_candidate") {
      reasons.push(`decision_inconsistent:${String(receipt.decision)}`);
    }
  } else if (receipt.decision !== "retain_parent") {
    reasons.push(`decision_inconsistent:${String(receipt.decision)}`);
  }
  if (!admit && Array.isArray(receipt.reasons) && topReasons.length === 0) {
    reasons.push("retain_parent_without_reasons");
  }
  const ok = reasons.length === 0;
  return { ok, valid: ok, reasons };
}

export const verifyP113Equivalence = verifyP113EquivalenceReceipt;
export const verifyEquivalenceReceipt = verifyP113EquivalenceReceipt;

if (import.meta.main) {
  const inputPath = process.argv[2] ?? "";
  const input = inputPath
    ? (JSON.parse(await Bun.file(inputPath).text()) as unknown)
    : {};
  const receipt = evaluateP113Equivalence(input);
  console.log(JSON.stringify(receipt, null, 2));
  if (!receipt.admit) process.exit(1);
}
