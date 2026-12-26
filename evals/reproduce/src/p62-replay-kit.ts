/**
 * Clean-install replay kit and public-safe scorecard report generator.
 *
 * Spec 24 §2/§9 separates three evidence layers that must never be blended:
 *
 *   1. On-machine local repeatability — disposable clean HOME, built tarballs,
 *      zero-key offline CPU gates.
 *   2. Live model / external dataset qualification — pinned model roles,
 *      expected dataset digests, exact bounded commands, matched hardware.
 *   3. Independent external reproduction — a blank submission template and
 *      verification checklist. It is never pre-filled or simulated.
 *
 * Everything here is pure, deterministic and offline: no environment reads,
 * no filesystem I/O, no network and no clock reads. `renderPublicSafeScorecardMarkdown()`
 * scans its Markdown with `scanForPublicLeaks()` and throws `PublicLeakError`
 * if a private hostname, IPv4/IPv6 literal, API key, bearer token, `/home/`
 * path or internal wave/task marker appears.
 */

import {
  EXPANDED_CORPUS_CONTENT_SHA256,
  EXPANDED_CORPUS_STATS,
  LOCKED_EXPANDED_SPLIT_HASH,
} from "../../abstention-bench/src/expanded-corpus.ts";
import {
  canonicalJson,
  computeContentDigest,
  scanManifestLeaks,
} from "../../credibility/src/manifest.ts";
import { meanBootstrapCi95, wilsonCi95 } from "../../credibility/src/stats.ts";

/* ------------------------------------------------------------------ schema */

export const REPLAY_KIT_SCHEMA = "cortex/replay-kit@1" as const;
export const REPLAY_KIT_VERSION = "1.0.0" as const;
export const SCORECARD_SCHEMA = "cortex/public-safe-scorecard@1" as const;
export const REPRODUCTION_SUBMISSION_SCHEMA =
  "cortex/reproduction-submission@1" as const;
export const REPRODUCTION_SUBMISSION_TEMPLATE_PATH =
  "evals/reproduce/REPRODUCTION-SUBMISSION.md" as const;

export const BOOTSTRAP_SEED = 42 as const;
export const BOOTSTRAP_RESAMPLES = 2_000 as const;

/* ------------------------------------------------------------------- types */

export type ReplayLayerId =
  | "on_machine_local_repeatability"
  | "live_model_external_qualification"
  | "independent_external_reproduction";

export type Spec24Section =
  | "standard_ladder"
  | "beyond_ladder"
  | "integrity_gate";

export type ScorecardStatus = "pass" | "fail" | "unmeasured";
export const SCORECARD_STATUSES = [
  "pass",
  "fail",
  "unmeasured",
] as const;

export type CommandMode = "offline" | "live" | "template";
export type NetworkRequirement = "none" | "required";

export const SPEC24_ROW_IDS = [
  "ladder_a_cpu_zero_keys_all_seven",
  "ladder_b_dedicated_reranker_all_seven",
  "ladder_c_dense_reranker_all_seven",
  "ladder_d_enriched_graph_all_seven",
  "ladder_d_five_core",
  "ladder_d_hidden_bridges",
  "ladder_d_four_hop",
  "ladder_d_cross_language_ndcg10",
  "ladder_d_multihop_synthesis",
  "ladder_d_query_p95",
  "ladder_d_enrichment_calls",
  "beyond_default_recall",
  "beyond_document_ranking",
  "beyond_session_memory",
  "beyond_graph_generalization",
  "beyond_primary_agent_endpoint",
  "beyond_routine_performance",
  "integrity_gate",
] as const;

export type Spec24RowId = (typeof SPEC24_ROW_IDS)[number];

export interface Spec24RowDefinition {
  id: Spec24RowId;
  section: Spec24Section;
  order: number;
  title: string;
  requirement: string;
  historical: string | null;
  stretch: string | null;
  expectedDenominator: string | null;
  unit: string | null;
}

export interface ScorecardConfidence {
  kind: "wilson" | "bootstrap";
  /** Bootstrap seed; qualification uses 42. */
  seed?: number;
  /** Bootstrap resamples; qualification uses at least 2,000. */
  resamples?: number;
  paired?: boolean;
  /** Paired per-unit values; when present the renderer computes the CI. */
  values?: number[];
  /** Explicit 95% interval when raw values are not bundled. */
  ci95?: [number, number] | null;
  /** Paired lower bound (for example, a positive lower bound for a delta). */
  lowerBound?: number | null;
}

export interface ScorecardRow {
  id: string;
  status: ScorecardStatus;
  section?: Spec24Section;
  title?: string;
  requirement?: string;
  historical?: string | null;
  stretch?: string | null;
  expectedDenominator?: string | null;
  unit?: string | null;
  numerator?: number | null;
  denominator?: number | null;
  value?: number | null;
  baselineValue?: number | null;
  delta?: number | null;
  ci95?: [number, number] | null;
  confidence?: ScorecardConfidence | null;
  wins?: number | null;
  losses?: number | null;
  ties?: number | null;
  artifact?: string | null;
  reason?: string | null;
  limitations?: string[];
  /** Bounded replay command ids that can produce this row's receipt. */
  commandIds?: string[];
}

export interface IndependentChecklistItem {
  id: string;
  description: string;
  required: boolean;
  checked: boolean;
}

export interface IndependentReproductionState {
  status: ScorecardStatus;
  submitted: boolean;
  independent: boolean;
  verified: boolean;
  submitter: string | null;
  affiliation: string | null;
  verifierOk: boolean | null;
  manifestSha256: string | null;
  checklist: IndependentChecklistItem[];
  limitations: string[];
}

export interface PublicScorecard {
  schema?: typeof SCORECARD_SCHEMA;
  title?: string;
  cortexVersion?: string | null;
  gitCommit?: string | null;
  generatedAt?: string | null;
  allowedClaim?: string | null;
  rows: ScorecardRow[];
  limitations?: string[];
  independentReproduction?: IndependentReproductionState;
}

export interface ReplayKitCommand {
  id: string;
  layer: ReplayLayerId;
  description: string;
  mode: CommandMode;
  argv: string[];
  command: string;
  timeoutSec: number;
  network: NetworkRequirement;
  requiresKeys: boolean;
  requiresDatasets: string[];
  modelRoles: string[];
  prerequisiteIds: string[];
  expectedArtifacts: string[];
  rowIds: Spec24RowId[];
  notes: string[];
}

export type PrerequisiteKind =
  | "runtime"
  | "hardware"
  | "dataset"
  | "model_role"
  | "credential"
  | "clean_state"
  | "submission"
  | "integrity";

export interface ReplayKitPrerequisite {
  id: string;
  layer: ReplayLayerId;
  label: string;
  description: string;
  kind: PrerequisiteKind;
  required: boolean;
  /** Environment variable NAMES only; values are never copied into the kit. */
  envVars: string[];
  expectedPath: string | null;
  expectedDigest: string | null;
  checked: boolean;
  verification: string;
}

export type DatasetStatus = "bundled" | "pinned" | "requires_pin";
export type DigestSource = "bundled" | "options" | "requires_pin";

export interface ExpectedDataset {
  id: string;
  layer: ReplayLayerId;
  name: string;
  origin: "external" | "cortex_authored";
  status: DatasetStatus;
  expectedPath: string;
  expectedCounts: Record<string, number>;
  expectedContentSha256: string | null;
  expectedSplitHash: string | null;
  expectedArchiveMd5: string | null;
  digestSource: DigestSource;
  pinCommandFlag: string | null;
  sidecarNames: string[];
  splitRule: string;
  upstreamRef: string | null;
  license: string;
  notes: string[];
}

export interface BlankSubmissionTemplate {
  schema: typeof REPRODUCTION_SUBMISSION_SCHEMA;
  submitter: {
    name: string;
    affiliation: string;
    contact: string;
    independent: boolean;
  };
  gitCommit: string;
  cortexVersion: string;
  profile: string;
  command: string;
  manifestPath: string;
  manifestSha256: string;
  hardware: {
    os: string;
    arch: string;
    cpuCount: number | null;
    cpuModel: string;
    totalMemoryMb: number | null;
    disk: string;
    gpu: string;
  };
  runtime: {
    runtime: string;
    wallSeconds: number | null;
    executedAt: string;
    liveModels: boolean | null;
  };
  discrepancies: unknown[];
  discrepancyAccounting: {
    reviewed: boolean | null;
    matchingSuites: number | null;
    divergentSuites: number | null;
    failedSuites: number | null;
  };
  failureLog: string;
  notes: string;
}

export interface OnMachineLocalRepeatabilityLayer {
  id: "on_machine_local_repeatability";
  title: string;
  establishes: string;
  doesNotEstablish: string;
  replayRoot: string;
  cleanHome: string;
  commandIds: string[];
  prerequisiteIds: string[];
  gates: string[];
}

export interface LiveModelExternalQualificationLayer {
  id: "live_model_external_qualification";
  title: string;
  establishes: string;
  doesNotEstablish: string;
  commandIds: string[];
  prerequisiteIds: string[];
  datasetIds: string[];
  expectedMachine: {
    os: string;
    arch: string;
    cpuCount: number;
    totalMemoryMb: number;
    storage: string;
    runtimes: string[];
  };
  missingInputRule: string;
}

export interface IndependentExternalReproductionLayer {
  id: "independent_external_reproduction";
  title: string;
  establishes: string;
  doesNotEstablish: string;
  status: "unmeasured";
  submitted: false;
  independent: false;
  verified: false;
  submissionSchema: typeof REPRODUCTION_SUBMISSION_SCHEMA;
  templatePath: typeof REPRODUCTION_SUBMISSION_TEMPLATE_PATH;
  commandIds: string[];
  prerequisiteIds: string[];
  blankSubmission: BlankSubmissionTemplate;
  verificationChecklist: IndependentChecklistItem[];
  scorecard: PublicScorecard;
  boundaries: string[];
}

export interface ReplayKitManifest {
  schema: typeof REPLAY_KIT_SCHEMA;
  kitVersion: typeof REPLAY_KIT_VERSION;
  cortexVersion: string;
  gitCommit: string;
  generatedAt: string | null;
  separation: {
    localRepeatability: string;
    liveQualification: string;
    independentReproduction: string;
    combinationRule: string;
    localIsNotIndependent: true;
  };
  layers: {
    onMachineLocalRepeatability: OnMachineLocalRepeatabilityLayer;
    liveModelExternalQualification: LiveModelExternalQualificationLayer;
    independentExternalReproduction: IndependentExternalReproductionLayer;
  };
  commands: ReplayKitCommand[];
  prerequisites: ReplayKitPrerequisite[];
  datasets: ExpectedDataset[];
  ladderGate: {
    sameCandidateAllFloors: true;
    tierOrdering: string;
    maxSuiteDeclineAbsoluteVsB0: number;
    positiveLowerPairedBounds: string[];
    preserved: string[];
    noWeakeningC: true;
    zeroFailures: string[];
    graphCompleteRequired: true;
    separateCounts: string[];
    skipRuleAudit: string;
    accountingAlongsideCalls: string[];
    efficiencyRule: string;
  };
  promotionRules: string[];
  statistics: {
    bootstrapSeed: number;
    bootstrapResamples: number;
    pairedClusterUnit: string;
    stratifiedBy: string;
    repeatStochasticArmsMinimum: number;
    timeouts: string;
    missingRequiredIds: string;
    preserveFailedAttempts: true;
  };
  scorecard: PublicScorecard;
  limitations: string[];
  manifestSha256: string;
}

export type DatasetId =
  | "default_recall_expanded_64_96"
  | "beir_scifact_full"
  | "beir_nfcorpus_frozen"
  | "longmemeval_s_full"
  | "frozen_agent_tasks";

export interface BuildReplayKitManifestOptions {
  cortexVersion?: string;
  gitCommit?: string;
  generatedAt?: string | null;
  expectedDatasetDigests?: Partial<Record<DatasetId, string>>;
}

/* ------------------------------------------------------------ leaked text */

export type PublicLeakKind =
  | "private_url"
  | "private_hostname"
  | "ipv4"
  | "ipv6"
  | "bearer_token"
  | "api_key"
  | "private_path"
  | "forbidden_marker";

export interface PublicLeak {
  kind: PublicLeakKind;
  match: string;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export class PublicLeakError extends Error {
  readonly leaks: PublicLeak[];

  constructor(leaks: readonly PublicLeak[], context = "public text") {
    const sorted = [...leaks].sort(
      (left, right) =>
        compareStrings(left.kind, right.kind) ||
        compareStrings(left.match, right.match),
    );
    super(
      `public-safety leak detected in ${context}: ${sorted
        .map((leak) => `${leak.kind}=${JSON.stringify(leak.match)}`)
        .join(", ")}`,
    );
    this.name = "PublicLeakError";
    this.leaks = sorted;
  }
}

const PRIVATE_HOSTNAME_RE =
  /\b(?:localhost|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:local|internal|lan|corp|home|private|intranet))\b/gi;
const PRIVATE_IPV6_RE =
  /(?<![0-9A-Fa-f:])(?:\[(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}\]|::1|fe80:[0-9A-Fa-f:]+|f[cd][0-9A-Fa-f]{2}:[0-9A-Fa-f:]+)(?![0-9A-Fa-f:])/g;
const BRACKETED_IPV6_URL_RE =
  /\b[a-z][a-z0-9+.-]*:\/\/\[(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}\](?::\d+)?(?:\/[^\s"'<>)\]]*)?/gi;
const EXTRA_API_KEY_RES = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
  /\b(?:[A-Z][A-Z0-9_]*_)?API_KEY\s*=\s*["']?[A-Za-z0-9._~+/=-]{6,}/g,
  /\bCORTEX_[A-Z0-9_]*KEY\s*=\s*["']?[A-Za-z0-9._~+/=-]{6,}/g,
  /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|token|secret)["']?\s*[:=]\s*["']?[A-Za-z0-9._-]{8,}/gi,
] as const;
const EXTRA_PRIVATE_PATH_RES = [
  /\/(?:home|Users)\/[A-Za-z0-9._-]*/g,
  /\bC:\\Users\\[A-Za-z0-9._-]+/g,
  /(?<![A-Za-z0-9._-])\/root\/[A-Za-z0-9._-]*/g,
] as const;
const FORBIDDEN_MARKER_RES = [
  /\bWave\s+\d+[A-Za-z]?\b/g,
  /\bW\d{1,3}[A-Z]?\b/g,
  /\bw\d{2}-\d{2}(?:-[A-Za-z0-9]+)*\b/g,
  /\b(?:p|q)\d{2}-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*\b/g,
  /\b(?:bind|check|seal|inputs|review|methods|integrity)\d{2}\b/g,
  /\b(?:TODO|TBD|FIXME)\b/g,
  /\b(?:DO NOT PUBLISH|INTERNAL ONLY|CONFIDENTIAL)\b/gi,
  /\b(?:competitor|competitors)\b/gi,
] as const;

function manifestLeakKind(kind: string): PublicLeakKind {
  switch (kind) {
    case "private_url":
      return "private_url";
    case "ipv4":
      return "ipv4";
    case "bearer_token":
      return "bearer_token";
    case "api_key":
      return "api_key";
    case "private_path":
      return "private_path";
    default:
      return "private_url";
  }
}

/**
 * Non-throwing public-safety scanner. Returns deduplicated leaks sorted by
 * kind then match, so reports and tests are deterministic.
 */
export function findPublicLeaks(text: string): PublicLeak[] {
  const leaks: PublicLeak[] = [];
  const seen = new Set<string>();
  const add = (kind: PublicLeakKind, rawMatch: string): void => {
    const match = rawMatch.trim();
    if (match.length === 0) return;
    const key = `${kind}\u0000${match}`;
    if (seen.has(key)) return;
    seen.add(key);
    leaks.push({ kind, match });
  };

  for (const leak of scanManifestLeaks(text)) {
    add(manifestLeakKind(leak.kind), leak.match);
  }
  for (const match of text.matchAll(PRIVATE_HOSTNAME_RE)) {
    add("private_hostname", match[0]);
  }
  for (const match of text.matchAll(PRIVATE_IPV6_RE)) {
    add("ipv6", match[0]);
  }
  for (const match of text.matchAll(BRACKETED_IPV6_URL_RE)) {
    const raw = match[0];
    const host = raw
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
      .replace(/^\[([^\]]+)\].*$/i, "$1");
    if (/^(?:::1$|fe80:|f[cd][0-9a-f]{2}:)/i.test(host)) {
      add("private_url", raw);
    }
  }
  for (const pattern of EXTRA_API_KEY_RES) {
    for (const match of text.matchAll(pattern)) {
      add("api_key", match[0]);
    }
  }
  for (const pattern of EXTRA_PRIVATE_PATH_RES) {
    for (const match of text.matchAll(pattern)) {
      add("private_path", match[0]);
    }
  }
  for (const pattern of FORBIDDEN_MARKER_RES) {
    for (const match of text.matchAll(pattern)) {
      add("forbidden_marker", match[0]);
    }
  }

  return leaks.sort(
    (left, right) =>
      compareStrings(left.kind, right.kind) ||
      compareStrings(left.match, right.match),
  );
}

/**
 * Throws `PublicLeakError` when any private hostname, IP literal, API key,
 * bearer token, `/home/` path or internal wave/task marker is present.
 * Returns an empty array for clean text.
 */
export function scanForPublicLeaks(
  text: string,
  context = "public text",
): PublicLeak[] {
  const leaks = findPublicLeaks(text);
  if (leaks.length > 0) throw new PublicLeakError(leaks, context);
  return leaks;
}

/* ------------------------------------------------------- Spec 24 §2 rows */

export const SPEC24_ROW_DEFINITIONS: readonly Spec24RowDefinition[] = [
  {
    id: "ladder_a_cpu_zero_keys_all_seven",
    section: "standard_ladder",
    order: 1,
    title: "A · CPU, zero keys · all seven /100",
    requirement: "≥74 and +5 points over B0",
    historical: "67.59",
    stretch: "78",
    expectedDenominator: "seven suites, equal-weight all-seven macro average",
    unit: "/100",
  },
  {
    id: "ladder_b_dedicated_reranker_all_seven",
    section: "standard_ladder",
    order: 2,
    title: "B · dedicated reranker · all seven /100",
    requirement: "≥76 and +4 points over B0",
    historical: "69.97",
    stretch: "81",
    expectedDenominator: "seven suites, equal-weight all-seven macro average",
    unit: "/100",
  },
  {
    id: "ladder_c_dense_reranker_all_seven",
    section: "standard_ladder",
    order: 3,
    title: "C · dense + reranker · all seven /100",
    requirement: "≥85 and +3 points over B0",
    historical: "80.54",
    stretch: "89",
    expectedDenominator: "seven suites, equal-weight all-seven macro average",
    unit: "/100",
  },
  {
    id: "ladder_d_enriched_graph_all_seven",
    section: "standard_ladder",
    order: 4,
    title: "D · enriched graph · all seven /100",
    requirement: "≥92 and +3 points over B0",
    historical: "88.63",
    stretch: "94",
    expectedDenominator: "seven suites, equal-weight all-seven macro average",
    unit: "/100",
  },
  {
    id: "ladder_d_five_core",
    section: "standard_ladder",
    order: 5,
    title: "D · five-core /100",
    requirement: "≥94 and no decline from B0",
    historical: "93.29",
    stretch: "96",
    expectedDenominator: "five-core subset, /100",
    unit: "/100",
  },
  {
    id: "ladder_d_hidden_bridges",
    section: "standard_ladder",
    order: 6,
    title: "D · hidden bridges, all sources in first five",
    requirement: "≥30/40",
    historical: "19/40",
    stretch: "34/40",
    expectedDenominator: "40 hidden-bridge queries",
    unit: null,
  },
  {
    id: "ladder_d_four_hop",
    section: "standard_ladder",
    order: 7,
    title: "D · four-hop subset, same metric",
    requirement: "≥11/16",
    historical: "5/16",
    stretch: "13/16",
    expectedDenominator: "16 four-hop queries",
    unit: null,
  },
  {
    id: "ladder_d_cross_language_ndcg10",
    section: "standard_ladder",
    order: 8,
    title: "D · cross-language nDCG@10",
    requirement: "≥.950, no worse than C",
    historical: ".926",
    stretch: ".975",
    expectedDenominator: "cross-language queries, nDCG@10",
    unit: "nDCG@10",
  },
  {
    id: "ladder_d_multihop_synthesis",
    section: "standard_ladder",
    order: 9,
    title: "D · multi-hop/synthesis block /100",
    requirement: "≥88 and positive paired gain over candidate C",
    historical: "82.62",
    stretch: "91",
    expectedDenominator: "multi-hop/synthesis block, /100",
    unit: "/100",
  },
  {
    id: "ladder_d_query_p95",
    section: "standard_ladder",
    order: 10,
    title: "D · end-to-end query p95, all routes",
    requirement: "≤4 s and ≥50% lower than B0",
    historical: "10.50 s",
    stretch: "≤2 s",
    expectedDenominator: "all routes, end-to-end query p95",
    unit: "s",
  },
  {
    id: "ladder_d_enrichment_calls",
    section: "standard_ladder",
    order: 11,
    title: "D · enrichment model calls",
    requirement: "≤1,100 and ≥25% fewer than B0",
    historical: "1,691",
    stretch: "≤850",
    expectedDenominator: "enrichment model calls alongside input/output tokens, retries, index build time and bytes",
    unit: "calls",
  },
  {
    id: "beyond_default_recall",
    section: "beyond_ladder",
    order: 12,
    title: "Default recall",
    requirement:
      "On the existing 64/96 split, both untouched product defaults and separately calibrated mode must accept ≥9/10 direct controls, handle ≥6/10 conflicts and ≥8/10 temporal controls, abstain correctly on ≥57/63, falsely abstain on ≤1/13 and falsely answer ≤1/19 hard negatives (subset of 63); report each surface, including installed packages.",
    historical: null,
    stretch: "Aim for 60/63 correct abstentions and 0/19 false answers.",
    expectedDenominator:
      "10 direct controls, 10 conflicts, 10 temporal controls, 63 abstention cases, 13 false-abstain cases, 19 hard negatives; 64/96 split",
    unit: null,
  },
  {
    id: "beyond_document_ranking",
    section: "beyond_ladder",
    order: 13,
    title: "Document ranking",
    requirement:
      "Full BEIR SciFact (5,183 abstracts, 300 queries): primary document endpoint Tier A nDCG@10 +.05 over B0 with positive paired lower bound; report Recall@10, BM25 and configured tiers separately; validate transfer on a second frozen BEIR corpus (for example NFCorpus) with lower bound ≥−.01.",
    historical: null,
    stretch: null,
    expectedDenominator:
      "SciFact 300 judged test queries / 5,183 documents; second frozen BEIR corpus transfer lower bound",
    unit: "nDCG@10",
  },
  {
    id: "beyond_session_memory",
    section: "beyond_ladder",
    order: 14,
    title: "Session memory",
    requirement:
      "Full LongMemEval-S: +.05 SessionRecall@5 over B0 on the 470 answerable cases and no regression in correct abstentions on the 30 _abs cases; report fixed-reader answer accuracy separately; never pool the short oracle slice, retrieval and QA.",
    historical: null,
    stretch: null,
    expectedDenominator:
      "470 answerable cases and 30 _abs cases in full LongMemEval-S",
    unit: "SessionRecall@5",
  },
  {
    id: "beyond_graph_generalization",
    section: "beyond_ladder",
    order: 15,
    title: "Graph generalization",
    requirement:
      "On unseen 3–4-hop cases, ≥15 percentage points higher AllSupport@5 over B0 and a positive lower bound for graph-on versus graph-off at the same budget; report complete cited support after packing; DEFINES/IMPORTS precision ≥.98 and resolved CALLS ≥.95 on independently annotated edges; report recall and unresolved rate; zero false merges on existing hard negatives.",
    historical: null,
    stretch: null,
    expectedDenominator:
      "unseen 3–4-hop cases; independently annotated DEFINES/IMPORTS/CALLS edges; existing hard negatives",
    unit: "pp / AllSupport@5",
  },
  {
    id: "beyond_primary_agent_endpoint",
    section: "beyond_ladder",
    order: 16,
    title: "Primary agent endpoint",
    requirement:
      "+10 pp correct first actions with current evidence over B0 ordinary recall at 4,096 serialized context tokens, same agent and tools, positive lower paired 95% bound; also beat the strongest control selected on development data; at 1,024 tokens require lower bound ≥−1 pp versus B0; report each harness, direction and refusal class.",
    historical: null,
    stretch: null,
    expectedDenominator:
      "paired tasks at 4,096 and 1,024 serialized context tokens, same agent and tools",
    unit: "pp",
  },
  {
    id: "beyond_routine_performance",
    section: "beyond_ladder",
    order: 17,
    title: "Routine performance",
    requirement:
      "At each budget, after five warm-ups on ≥200 paired requests per arm, local CPU routine p95 ≤500 ms and ≤1.10× B0; report cold and warm separately on the same hardware; aim for ≥25% lower total cost per correct task; qualification requires ≤1.10× B0 and no loss in first-action quality; missing prices mean cost is unknown.",
    historical: null,
    stretch: "Aim for ≥25% lower total cost per correct task.",
    expectedDenominator:
      "≥200 paired requests per arm at each budget after five warm-ups; same hardware",
    unit: "ms / ratio",
  },
  {
    id: "integrity_gate",
    section: "integrity_gate",
    order: 18,
    title: "Integrity gate, every stage",
    requirement:
      "Zero observed scope leaks, deleted content, unsupported grants, wrong-subject grants, stale actionable recommendations after committed correction, broken audit chains or invalid decisive citations; a refusal on an answerable question is a miss, not a way to pass; re-run positive controls after each withdrawal; keep existing decision, access and efficiency requirements; no pass by averaging a failure away.",
    historical: null,
    stretch: null,
    expectedDenominator:
      "every stage; each integrity count must be zero and no pass by averaging",
    unit: null,
  },
];

const SPEC24_ROW_BY_ID: ReadonlyMap<Spec24RowId, Spec24RowDefinition> = new Map(
  SPEC24_ROW_DEFINITIONS.map((row) => [row.id, row]),
);

export function getSpec24RowDefinition(
  id: Spec24RowId,
): Spec24RowDefinition {
  const row = SPEC24_ROW_BY_ID.get(id);
  if (!row) throw new Error(`unknown Spec 24 row id: ${id}`);
  return row;
}

const LADDER_ROW_IDS: Spec24RowId[] = SPEC24_ROW_DEFINITIONS.filter(
  (row) => row.section === "standard_ladder",
).map((row) => row.id);

/* ------------------------------------------------------------ limitations */

export const DEFAULT_SCORECARD_LIMITATIONS: readonly string[] = [
  "On-machine local repeatability uses a disposable clean home and built tarballs but runs on one machine; it does not establish independent external reproduction.",
  "Live model and external dataset qualification requires pinned model roles, exact dataset digests, matched budgets and the documented bounded commands; missing inputs stay `unmeasured`.",
  "A blank independent-reproduction template is never pre-filled or simulated; external-machine replication requires a third-party submission accepted by the verifier.",
  "Mock, fixture, dry-run, degraded, partial, skipped-query and silent-fallback runs never qualify a scorecard row.",
  "A refusal on an answerable question is a miss, not a pass; no pass may average a failure away.",
  "Report ladder, external retrieval, agent outcomes, cost and integrity independently; keep failed or unavailable tracks visible.",
  "Wilson intervals apply to binomial proportions; paired cluster bootstrap uses seed 42 with at least 2,000 resamples at the independent unit and repetitions do not increase independent n.",
  "Unmeasured rows remain open; missing required IDs and timeouts count as misses or incomplete, never passes.",
  "For a broad improvement claim, all applicable floors, a clean independent replay and the same tested bytes are required.",
] as const;

/* ----------------------------------------------------------- blank helpers */

export function createBlankScorecardRow(
  id: Spec24RowId,
  overrides: Partial<ScorecardRow> = {},
): ScorecardRow {
  const def = getSpec24RowDefinition(id);
  return {
    id,
    status: "unmeasured",
    section: def.section,
    title: def.title,
    requirement: def.requirement,
    historical: def.historical,
    stretch: def.stretch,
    expectedDenominator: def.expectedDenominator,
    unit: def.unit,
    numerator: null,
    denominator: null,
    value: null,
    baselineValue: null,
    delta: null,
    ci95: null,
    confidence: null,
    wins: null,
    losses: null,
    ties: null,
    artifact: null,
    reason: null,
    limitations: [],
    ...overrides,
  };
}

export function createScorecardRow(
  id: Spec24RowId,
  overrides: Partial<ScorecardRow> = {},
): ScorecardRow {
  return createBlankScorecardRow(id, overrides);
}

export function createIndependentVerificationChecklist(): IndependentChecklistItem[] {
  return [
    {
      id: "submission_dir_named",
      description:
        "Create evals/reproduce/submissions/<YYYY-MM-DD>-<submitter>-<profile>/ and copy REPRODUCTION-SUBMISSION.md into it.",
      required: true,
      checked: false,
    },
    {
      id: "blank_template_untouched",
      description:
        "Blank template was not pre-filled or simulated; every value came from the submitter's own run.",
      required: true,
      checked: false,
    },
    {
      id: "submission_json_present",
      description:
        "submission.json (cortex/reproduction-submission@1) is present beside manifest.json.",
      required: true,
      checked: false,
    },
    {
      id: "manifest_json_present",
      description:
        "manifest.json (cortex/benchmark-manifest@1) is present and is the submission's own run receipt.",
      required: true,
      checked: false,
    },
    {
      id: "independent_declared",
      description:
        "submitter.name and submitter.affiliation are non-empty, submitter.independent is true, and conflicts are disclosed.",
      required: true,
      checked: false,
    },
    {
      id: "identity_fields_match",
      description:
        "gitCommit, cortexVersion, profile, manifestSha256 and exact command agree with manifest.json.",
      required: true,
      checked: false,
    },
    {
      id: "hardware_runtime_match",
      description:
        "OS, arch, cpuCount, totalMemoryMb, runtime, seeds and executedAt are recorded and agree with manifest.environment.",
      required: true,
      checked: false,
    },
    {
      id: "model_ids_reported",
      description:
        "Every model id/revision is listed from manifest.models; no endpoint URL or API key appears.",
      required: true,
      checked: false,
    },
    {
      id: "all_suites_accounted",
      description:
        "matchingSuites + divergentSuites + failedSuites equals manifest.suites length; wins, losses, ties, skipped, failed and low-sample suites are all reported.",
      required: true,
      checked: false,
    },
    {
      id: "discrepancies_reviewed",
      description:
        "Every divergent or failed suite has a discrepancy entry and discrepancyAccounting.reviewed is true.",
      required: true,
      checked: false,
    },
    {
      id: "failure_log_complete",
      description:
        "failureLog lists every failure, timeout, degraded step and every attempted run, including earlier attempts.",
      required: true,
      checked: false,
    },
    {
      id: "public_safe_zero_leaks",
      description:
        "Zero private hostnames, URLs, IPv4 literals, bearer tokens, API keys, local home paths or internal markers appear in any file.",
      required: true,
      checked: false,
    },
    {
      id: "verifier_ok_true",
      description:
        "verify-submission.ts returns ok: true with zero errors for the submission directory.",
      required: true,
      checked: false,
    },
    {
      id: "published_bundle",
      description:
        "Bundle is published as a pull request with the exact command, hardware, OS, model IDs, runtime, discrepancies and failure log; failed runs stay visible.",
      required: true,
      checked: false,
    },
  ];
}

export function createBlankIndependentSubmission(): BlankSubmissionTemplate {
  return {
    schema: REPRODUCTION_SUBMISSION_SCHEMA,
    submitter: {
      name: "",
      affiliation: "",
      contact: "",
      independent: false,
    },
    gitCommit: "",
    cortexVersion: "",
    profile: "",
    command: "",
    manifestPath: "",
    manifestSha256: "",
    hardware: {
      os: "",
      arch: "",
      cpuCount: null,
      cpuModel: "",
      totalMemoryMb: null,
      disk: "",
      gpu: "",
    },
    runtime: {
      runtime: "",
      wallSeconds: null,
      executedAt: "",
      liveModels: null,
    },
    discrepancies: [],
    discrepancyAccounting: {
      reviewed: null,
      matchingSuites: null,
      divergentSuites: null,
      failedSuites: null,
    },
    failureLog: "",
    notes: "",
  };
}

function createBlankIndependentReproductionState(): IndependentReproductionState {
  return {
    status: "unmeasured",
    submitted: false,
    independent: false,
    verified: false,
    submitter: null,
    affiliation: null,
    verifierOk: null,
    manifestSha256: null,
    checklist: createIndependentVerificationChecklist(),
    limitations: [
      "This template is blank by construction; no result, submitter or independence claim is pre-filled or simulated.",
      "A second workspace on the same machine tests repeatability only; it does not establish outside replication.",
      "A row on the independent layer stays `unmeasured` until a third-party submission passes the verifier with zero errors.",
    ],
  };
}

export interface CreateBlankScorecardOptions {
  title?: string;
  cortexVersion?: string | null;
  gitCommit?: string | null;
  generatedAt?: string | null;
  limitations?: readonly string[];
  commandIdsByRow?: Readonly<Record<string, readonly string[]>>;
}

export function createBlankScorecard(
  options: CreateBlankScorecardOptions = {},
): PublicScorecard {
  const commandIdsByRow = options.commandIdsByRow ?? {};
  const rows = SPEC24_ROW_DEFINITIONS.map((def) =>
    createBlankScorecardRow(def.id, {
      commandIds: [...(commandIdsByRow[def.id] ?? [])],
    }),
  );
  return {
    schema: SCORECARD_SCHEMA,
    title: options.title ?? "Cortex Agent Retrieval Scorecard",
    cortexVersion: options.cortexVersion ?? null,
    gitCommit: options.gitCommit ?? null,
    generatedAt: options.generatedAt ?? null,
    allowedClaim: null,
    rows,
    limitations: [...(options.limitations ?? DEFAULT_SCORECARD_LIMITATIONS)],
    independentReproduction: createBlankIndependentReproductionState(),
  };
}

/* ------------------------------------------------------ command catalogue */

const LOCAL_ENV_PREFIX =
  'env -i PATH="$PATH" HOME="$R/home" TMPDIR="$R/tmp" LANG=C.UTF-8 TZ=UTC NO_COLOR=1';

function shellToken(token: string): string {
  if (/^[A-Za-z0-9_./:=,@%+-]+$/.test(token)) return token;
  return `"${token.replace(/"/g, '\\"')}"`;
}

interface CommandSpecInput {
  id: string;
  layer: ReplayLayerId;
  description: string;
  mode: CommandMode;
  timeoutSec: number;
  bunArgv?: string[];
  rawArgv?: string[];
  network: NetworkRequirement;
  requiresKeys: boolean;
  requiresDatasets?: string[];
  modelRoles?: string[];
  prerequisiteIds?: string[];
  expectedArtifacts: string[];
  rowIds?: Spec24RowId[];
  notes?: string[];
}

function makeCommand(input: CommandSpecInput): ReplayKitCommand {
  const timeout = `timeout -k 10 ${input.timeoutSec}`;
  let argv: string[];
  let command: string;
  if (input.bunArgv) {
    const args = input.bunArgv.map(shellToken).join(" ");
    if (input.layer === "on_machine_local_repeatability") {
      command = `${LOCAL_ENV_PREFIX} ${timeout} bun --no-env-file ${args}`;
      argv = [
        "env",
        "-i",
        "PATH=$PATH",
        "HOME=$R/home",
        "TMPDIR=$R/tmp",
        "LANG=C.UTF-8",
        "TZ=UTC",
        "NO_COLOR=1",
        "timeout",
        "-k",
        "10",
        String(input.timeoutSec),
        "bun",
        "--no-env-file",
        ...input.bunArgv,
      ];
    } else if (
      input.layer === "independent_external_reproduction" &&
      !input.requiresKeys
    ) {
      command = `${LOCAL_ENV_PREFIX} ${timeout} bun --no-env-file ${args}`;
      argv = [
        "env",
        "-i",
        "PATH=$PATH",
        "HOME=$R/home",
        "TMPDIR=$R/tmp",
        "LANG=C.UTF-8",
        "TZ=UTC",
        "NO_COLOR=1",
        "timeout",
        "-k",
        "10",
        String(input.timeoutSec),
        "bun",
        "--no-env-file",
        ...input.bunArgv,
      ];
    } else {
      command = `${timeout} bun --no-env-file ${args}`;
      argv = [
        "timeout",
        "-k",
        "10",
        String(input.timeoutSec),
        "bun",
        "--no-env-file",
        ...input.bunArgv,
      ];
    }
  } else if (input.rawArgv) {
    command = input.rawArgv.map(shellToken).join(" ");
    argv = [...input.rawArgv];
  } else {
    throw new Error(`command ${input.id} needs bunArgv or rawArgv`);
  }
  return {
    id: input.id,
    layer: input.layer,
    description: input.description,
    mode: input.mode,
    argv,
    command,
    timeoutSec: input.timeoutSec,
    network: input.network,
    requiresKeys: input.requiresKeys,
    requiresDatasets: input.requiresDatasets ?? [],
    modelRoles: input.modelRoles ?? [],
    prerequisiteIds: input.prerequisiteIds ?? [],
    expectedArtifacts: input.expectedArtifacts,
    rowIds: input.rowIds ?? [],
    notes: input.notes ?? [],
  };
}

function resolvedDigestArg(
  datasetId: string,
  digests: ReadonlyMap<string, string>,
): string {
  const digest = digests.get(datasetId);
  return `${datasetId}=${digest ?? "<64-hex-sha256>"}`;
}

function buildCommands(digests: ReadonlyMap<string, string>): ReplayKitCommand[] {
  const local = "on_machine_local_repeatability" as const;
  const live = "live_model_external_qualification" as const;
  const independent = "independent_external_reproduction" as const;
  const allRows = [...SPEC24_ROW_IDS];

  return [
    makeCommand({
      id: "local_setup_clean_home",
      layer: local,
      description:
        "Create disposable clean HOME, TMPDIR and output root under the replay root.",
      mode: "offline",
      timeoutSec: 30,
      rawArgv: [
        "timeout",
        "-k",
        "10",
        "30",
        "mkdir",
        "-p",
        "$R/home",
        "$R/tmp",
        "$R/out",
      ],
      network: "none",
      requiresKeys: false,
      expectedArtifacts: ["$R/home", "$R/tmp", "$R/out"],
    }),
    makeCommand({
      id: "local_typecheck",
      layer: local,
      description: "Whole-workspace TypeScript strict typecheck with a clean env.",
      mode: "offline",
      timeoutSec: 300,
      bunArgv: ["run", "typecheck"],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: ["local_runtime", "local_clean_home", "local_zero_keys"],
      expectedArtifacts: ["exit code 0"],
      rowIds: ["integrity_gate"],
    }),
    makeCommand({
      id: "local_reproduce_tests",
      layer: local,
      description:
        "Offline reproduction-kit tests (including clean-install replay kit tests).",
      mode: "offline",
      timeoutSec: 300,
      bunArgv: ["test", "evals/reproduce/test"],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: ["local_runtime", "local_clean_home", "local_zero_keys"],
      expectedArtifacts: ["exit code 0"],
      rowIds: ["integrity_gate"],
    }),
    makeCommand({
      id: "local_cold_offline_rehearsal",
      layer: local,
      description:
        "Cold isolated-temp-dir rehearsal with fetch guard and sanitized child environment.",
      mode: "offline",
      timeoutSec: 300,
      bunArgv: [
        "run",
        "evals/reproduce/rehearse-cold-offline.ts",
        "--json",
      ],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: ["local_runtime", "local_clean_home", "local_zero_keys"],
      expectedArtifacts: ["stdout JSON with networkCalls: 0 and ok: true"],
      rowIds: ["integrity_gate"],
    }),
    makeCommand({
      id: "local_repro_smoke_profile",
      layer: local,
      description:
        "Zero-key smoke profile: conformance, abstention benchmark and mock 4-tier ladder under bounded steps.",
      mode: "offline",
      timeoutSec: 600,
      bunArgv: [
        "run",
        "evals/credibility/src/repro-runner.ts",
        "run",
        "--profile",
        "smoke",
        "--out",
        "$R/out/smoke",
        "--json",
      ],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: ["local_runtime", "local_clean_home", "local_zero_keys"],
      expectedArtifacts: [
        "$R/out/smoke/manifest.json",
        "$R/out/smoke/summary.md",
      ],
      notes: [
        "Smoke is always noncanonical (canonicalEligible: false) and never qualifies a live scorecard row.",
      ],
      rowIds: ["integrity_gate"],
    }),
    makeCommand({
      id: "local_tier_ladder_mock",
      layer: local,
      description: "Hermetic mock quick 4-tier ladder diagnostic.",
      mode: "offline",
      timeoutSec: 300,
      bunArgv: [
        "run",
        "evals/tier-ladder/src/run.ts",
        "--mock",
        "--scale",
        "quick",
        "--out",
        "$R/out/ladder-mock",
      ],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: ["local_runtime", "local_clean_home", "local_zero_keys"],
      expectedArtifacts: ["$R/out/ladder-mock"],
      notes: ["Mock output is diagnostic only; it never qualifies a ladder row."],
    }),
    makeCommand({
      id: "local_abstention_expanded",
      layer: local,
      description:
        "Zero-key expanded abstention calibration corpus on the frozen test split (96 queries).",
      mode: "offline",
      timeoutSec: 300,
      bunArgv: [
        "run",
        "evals/abstention-bench/src/runner.ts",
        "--expanded",
        "--curve",
        "--split",
        "test",
        "--json",
      ],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: [
        "local_runtime",
        "local_clean_home",
        "local_zero_keys",
        "live_dataset_abstention_split",
      ],
      expectedArtifacts: ["stdout JSON report"],
      rowIds: ["beyond_default_recall"],
    }),
    makeCommand({
      id: "local_graph_quality",
      layer: local,
      description:
        "Zero-key graph-quality regression check on frozen gold pairs and hard negatives.",
      mode: "offline",
      timeoutSec: 300,
      bunArgv: ["run", "evals/graph-quality/src/runner.ts", "--json"],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: ["local_runtime", "local_clean_home", "local_zero_keys"],
      expectedArtifacts: ["stdout JSON report"],
      notes: [
        "Regression evidence only; unseen 3–4-hop qualification still requires the live qualification driver.",
      ],
      rowIds: ["beyond_graph_generalization"],
    }),
    makeCommand({
      id: "local_decision_support_dev",
      layer: local,
      description:
        "Deterministic development-split decision-support baseline, task harness and CI gate.",
      mode: "offline",
      timeoutSec: 900,
      bunArgv: [
        "run",
        "evals/decision-support/src/runner.ts",
        "--split",
        "dev",
        "--tasks",
        "--ci",
        "--out",
        "$R/out/tasks.json",
      ],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: ["local_runtime", "local_clean_home", "local_zero_keys"],
      expectedArtifacts: ["$R/out/tasks.json"],
      notes: [
        "Development split only; never reuse development cases as confirmation evidence.",
      ],
      rowIds: ["beyond_primary_agent_endpoint"],
    }),
    makeCommand({
      id: "local_ts_suite",
      layer: local,
      description: "Full TypeScript workspace test suite with a clean env.",
      mode: "offline",
      timeoutSec: 900,
      bunArgv: ["run", "test:ts"],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: ["local_runtime", "local_clean_home", "local_zero_keys"],
      expectedArtifacts: ["exit code 0"],
      rowIds: ["integrity_gate"],
    }),
    makeCommand({
      id: "local_py_suite",
      layer: local,
      description: "Full Python stdlib test suite with a clean env.",
      mode: "offline",
      timeoutSec: 900,
      bunArgv: ["run", "test:py"],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: ["local_runtime", "local_clean_home", "local_zero_keys"],
      expectedArtifacts: ["exit code 0"],
      rowIds: ["integrity_gate"],
    }),
    makeCommand({
      id: "local_pack_and_smoke_tarballs",
      layer: local,
      description:
        "Stage, npm-pack and offline-install the real tarballs into an empty consumer directory outside the monorepo, then drive CLI, MCP, client and adapter smoke checks on Bun and Node.",
      mode: "offline",
      timeoutSec: 900,
      bunArgv: ["run", "scripts/release/pack-and-smoke.ts", "--quiet"],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: [
        "local_runtime",
        "local_clean_home",
        "local_zero_keys",
        "local_tarballs",
      ],
      expectedArtifacts: [
        "packed tarballs with SHA-256 digests",
        "isolated offline npm install",
        "consumer smoke results on Bun and Node",
      ],
      rowIds: ["integrity_gate"],
    }),
    makeCommand({
      id: "local_quickstart_require",
      layer: local,
      description:
        "Installed-package quickstart journey in new homes and empty projects on Node and Bun; --require rejects incorrect refusal, missing citation, wrong scope, wrong path or non-isolated identity.",
      mode: "offline",
      timeoutSec: 900,
      bunArgv: ["run", "scripts/release/quickstart-smoke.ts", "--require"],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: [
        "local_runtime",
        "local_clean_home",
        "local_zero_keys",
        "local_tarballs",
      ],
      expectedArtifacts: ["quickstart report with passed: true"],
      rowIds: ["integrity_gate"],
    }),

    makeCommand({
      id: "live_preflight_reproduce",
      layer: live,
      description:
        "Preflight runtimes, hardware, git state, dataset cache and configured canonical model roles without printing values.",
      mode: "live",
      timeoutSec: 60,
      bunArgv: [
        "run",
        "evals/credibility/src/repro-runner.ts",
        "preflight",
        "--profile",
        "reproduce",
        "--cache-dir",
        "$CACHE",
        "--json",
      ],
      network: "none",
      requiresKeys: false,
      requiresDatasets: [
        "default_recall_expanded_64_96",
        "beir_scifact_full",
        "longmemeval_s_full",
        "frozen_agent_tasks",
      ],
      prerequisiteIds: [
        "live_clean_git_tree",
        "live_reference_machine",
        "live_model_roles",
        "live_dataset_cache",
        "live_dataset_scifact",
        "live_dataset_longmemeval",
        "live_dataset_abstention_split",
        "live_dataset_agent_tasks",
      ],
      expectedArtifacts: ["stdout JSON preflight report"],
    }),
    makeCommand({
      id: "live_external_dry_run",
      layer: live,
      description:
        "Validate external-bench selectors and cache paths for the two full protocols without fetching dataset content.",
      mode: "live",
      timeoutSec: 90,
      bunArgv: [
        "run",
        "evals/external-bench/src/runner.ts",
        "--suites",
        "beir_scifact_full,longmemeval_s_full",
        "--cache-dir",
        "$CACHE",
        "--dry-run",
      ],
      network: "none",
      requiresKeys: false,
      requiresDatasets: ["beir_scifact_full", "longmemeval_s_full"],
      prerequisiteIds: [
        "live_dataset_cache",
        "live_dataset_scifact",
        "live_dataset_longmemeval",
      ],
      expectedArtifacts: ["dry-run JSON with no files written"],
      rowIds: ["beyond_document_ranking", "beyond_session_memory"],
    }),
    makeCommand({
      id: "live_tier_ladder_standard",
      layer: live,
      description:
        "Canonical standard 1,776-document / 280-query 4-tier ladder with cache off and rerank prefix.",
      mode: "live",
      timeoutSec: 7200,
      bunArgv: [
        "run",
        "evals/tier-ladder/src/run.ts",
        "--scale",
        "standard",
        "--tiers",
        "a,b,c,d",
        "--cache-dir",
        "$CACHE",
        "--cache-off",
        "--out",
        "$OUT/ladder",
      ],
      network: "required",
      requiresKeys: true,
      modelRoles: ["embedder", "reranker", "ingestModel", "decomposerModel"],
      prerequisiteIds: [
        "live_clean_git_tree",
        "live_reference_machine",
        "live_model_roles",
        "live_dataset_cache",
        "live_same_conditions_b0_candidate",
        "live_sealed_evaluation_plan",
      ],
      expectedArtifacts: [
        "$OUT/ladder/tier-comparison.json",
        "$OUT/ladder/tier-comparison.md",
      ],
      rowIds: [...LADDER_ROW_IDS],
    }),
    makeCommand({
      id: "live_external_scifact_longmemeval",
      layer: live,
      description:
        "Full external protocols: official BEIR SciFact (5,183 documents, 300 queries) and full LongMemEval-S (500 questions: 470 answerable + 30 _abs), with pinned input digests.",
      mode: "live",
      timeoutSec: 14400,
      bunArgv: [
        "run",
        "evals/external-bench/src/runner.ts",
        "--suites",
        "beir_scifact_full,longmemeval_s_full",
        "--cache-dir",
        "$CACHE",
        "--expect-digest",
        resolvedDigestArg("beir_scifact_full", digests),
        "--expect-digest",
        resolvedDigestArg("longmemeval_s_full", digests),
        "--out",
        "$OUT/external",
        "--json",
      ],
      network: "required",
      requiresKeys: true,
      requiresDatasets: ["beir_scifact_full", "longmemeval_s_full"],
      modelRoles: ["embedder", "reranker", "readerModel", "judgeModel"],
      prerequisiteIds: [
        "live_clean_git_tree",
        "live_reference_machine",
        "live_model_roles",
        "live_dataset_cache",
        "live_dataset_scifact",
        "live_dataset_longmemeval",
        "live_same_conditions_b0_candidate",
        "live_sealed_evaluation_plan",
      ],
      expectedArtifacts: [
        "$OUT/external/manifest.json",
        "$OUT/external/suites/beir_scifact_full.json",
        "$OUT/external/suites/longmemeval_s_full.json",
      ],
      notes: [
        "Missing digest pin, model role or dataset marks the run degraded/partial; it never falls back to fixtures.",
      ],
      rowIds: ["beyond_document_ranking", "beyond_session_memory"],
    }),
    makeCommand({
      id: "live_external_transfer_nfcorpus",
      layer: live,
      description:
        "Second frozen BEIR corpus transfer evaluation on NFCorpus with BM25 and configured Cortex tiers.",
      mode: "live",
      timeoutSec: 3600,
      bunArgv: [
        "run",
        "evals/external-bench/src/beir.ts",
        "--dataset",
        "nfcorpus",
        "--cache-dir",
        "$CACHE",
        "--arms",
        "bm25,cortex_tier_a",
        "--out",
        "$OUT/nfcorpus.json",
      ],
      network: "required",
      requiresKeys: true,
      requiresDatasets: ["beir_nfcorpus_frozen"],
      modelRoles: ["embedder", "reranker"],
      prerequisiteIds: [
        "live_clean_git_tree",
        "live_reference_machine",
        "live_model_roles",
        "live_dataset_cache",
        "live_dataset_nfcorpus",
        "live_sealed_evaluation_plan",
      ],
      expectedArtifacts: ["$OUT/nfcorpus.json"],
      rowIds: ["beyond_document_ranking"],
    }),
    makeCommand({
      id: "live_agent_baseline",
      layer: live,
      description:
        "Raw B0 baseline controls through the frozen agent-retrieval driver before candidate tuning.",
      mode: "live",
      timeoutSec: 1800,
      bunArgv: [
        "run",
        "evals/decision-support/src/agent-retrieval.ts",
        "--phase",
        "baseline",
        "--base",
        "$BASE",
        "--out",
        "$OUT/baseline",
      ],
      network: "required",
      requiresKeys: true,
      requiresDatasets: ["frozen_agent_tasks", "default_recall_expanded_64_96"],
      modelRoles: ["readerModel", "judgeModel"],
      prerequisiteIds: [
        "live_clean_git_tree",
        "live_reference_machine",
        "live_model_roles",
        "live_dataset_cache",
        "live_dataset_agent_tasks",
        "live_dataset_abstention_split",
        "live_same_conditions_b0_candidate",
        "live_sealed_evaluation_plan",
      ],
      expectedArtifacts: ["$OUT/baseline/manifest.json"],
      notes: [
        "B0 must be captured before tuning and rerun beside the final candidate; a changed provider gets a new track.",
      ],
      rowIds: [...LADDER_ROW_IDS, "beyond_default_recall", "beyond_primary_agent_endpoint"],
    }),
    makeCommand({
      id: "live_agent_qualification",
      layer: live,
      description:
        "Agent-retrieval qualification readiness phase: checks installed-driver readiness, frozen inputs and route identity; the sealed qualify step owns the final run.",
      mode: "live",
      timeoutSec: 1800,
      bunArgv: [
        "run",
        "evals/decision-support/src/agent-retrieval.ts",
        "--phase",
        "qualification",
        "--base",
        "$BASE",
        "--out",
        "$OUT/qualification",
      ],
      network: "required",
      requiresKeys: true,
      requiresDatasets: ["frozen_agent_tasks", "default_recall_expanded_64_96"],
      modelRoles: ["readerModel", "judgeModel"],
      prerequisiteIds: [
        "live_clean_git_tree",
        "live_reference_machine",
        "live_model_roles",
        "live_dataset_cache",
        "live_dataset_agent_tasks",
        "live_dataset_abstention_split",
        "live_same_conditions_b0_candidate",
        "live_bounded_commands_same_harness",
        "live_sealed_evaluation_plan",
      ],
      expectedArtifacts: ["$OUT/qualification/manifest.json"],
      notes: [
        "Readiness only; the sealed qualify run produces the scorecard receipts. Additional drivers must be present, tested and pinned.",
      ],
      rowIds: [
        "beyond_default_recall",
        "beyond_graph_generalization",
        "beyond_primary_agent_endpoint",
        "integrity_gate",
      ],
    }),
    makeCommand({
      id: "live_agent_paths",
      layer: live,
      description:
        "Agent-retrieval paths phase: grounded graph paths, brief freshness, deletion/rebuild replay and invalidation checks.",
      mode: "live",
      timeoutSec: 3600,
      bunArgv: [
        "run",
        "evals/decision-support/src/agent-retrieval.ts",
        "--phase",
        "paths",
        "--base",
        "$BASE",
        "--out",
        "$OUT/paths",
      ],
      network: "required",
      requiresKeys: true,
      requiresDatasets: ["frozen_agent_tasks"],
      modelRoles: ["embedder", "reranker", "ingestModel", "readerModel"],
      prerequisiteIds: [
        "live_clean_git_tree",
        "live_reference_machine",
        "live_model_roles",
        "live_dataset_cache",
        "live_dataset_agent_tasks",
        "live_same_conditions_b0_candidate",
        "live_sealed_evaluation_plan",
      ],
      expectedArtifacts: ["$OUT/paths/manifest.json"],
      rowIds: ["beyond_graph_generalization", "integrity_gate"],
    }),
    makeCommand({
      id: "live_routine_cost",
      layer: live,
      description:
        "Local decision-cost meter under five warm-ups and paired request budgets; missing prices mean cost is unknown.",
      mode: "live",
      timeoutSec: 900,
      bunArgv: ["run", "evals/ops-scale-bench/src/decision-cost.ts", "--local", "--json"],
      network: "none",
      requiresKeys: false,
      modelRoles: [],
      prerequisiteIds: [
        "live_reference_machine",
        "live_same_conditions_b0_candidate",
        "live_sealed_evaluation_plan",
      ],
      expectedArtifacts: ["stdout JSON cost/latency report"],
      rowIds: ["beyond_routine_performance"],
    }),
    makeCommand({
      id: "live_scale_small",
      layer: live,
      description:
        "Scale-lab small preset with resilience checks (restart, contention, backup/restore, interrupted ingestion, incremental repair).",
      mode: "live",
      timeoutSec: 1800,
      bunArgv: [
        "run",
        "evals/ops-scale-bench/src/runner.ts",
        "--preset",
        "small",
        "--include-resilience",
        "--out",
        "$OUT/scale",
        "--json",
      ],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: [
        "live_reference_machine",
        "live_same_conditions_b0_candidate",
        "live_sealed_evaluation_plan",
      ],
      expectedArtifacts: ["$OUT/scale/manifest.json", "$OUT/scale/manifest.md"],
      rowIds: ["beyond_routine_performance", "integrity_gate"],
    }),
    makeCommand({
      id: "live_repro_reproduce_profile",
      layer: live,
      description:
        "Canonical reproduce profile: 4-tier ladder, conformance and live 60-query bilingual benchmark under bounded steps.",
      mode: "live",
      timeoutSec: 3600,
      bunArgv: [
        "run",
        "evals/credibility/src/repro-runner.ts",
        "run",
        "--profile",
        "reproduce",
        "--out",
        "$OUT/reproduce",
        "--cache-dir",
        "$CACHE",
      ],
      network: "required",
      requiresKeys: true,
      requiresDatasets: [
        "default_recall_expanded_64_96",
        "beir_scifact_full",
        "longmemeval_s_full",
        "frozen_agent_tasks",
      ],
      modelRoles: ["embedder", "reranker", "ingestModel", "readerModel", "judgeModel"],
      prerequisiteIds: [
        "live_clean_git_tree",
        "live_reference_machine",
        "live_model_roles",
        "live_dataset_cache",
        "live_dataset_scifact",
        "live_dataset_longmemeval",
        "live_same_conditions_b0_candidate",
        "live_sealed_evaluation_plan",
      ],
      expectedArtifacts: [
        "$OUT/reproduce/manifest.json",
        "$OUT/reproduce/summary.md",
      ],
      notes: [
        "canonicalEligible is true only for a complete run on a clean tree with zero provider errors and no degraded role or step.",
      ],
      rowIds: [...LADDER_ROW_IDS, "integrity_gate"],
    }),

    makeCommand({
      id: "independent_copy_template",
      layer: independent,
      description:
        "Copy the blank submission template into the submitter's dedicated submission directory.",
      mode: "template",
      timeoutSec: 30,
      rawArgv: [
        "timeout",
        "-k",
        "10",
        "30",
        "cp",
        "evals/reproduce/REPRODUCTION-SUBMISSION.md",
        "<submission-dir>/",
      ],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: ["independent_blank_template"],
      expectedArtifacts: ["<submission-dir>/REPRODUCTION-SUBMISSION.md"],
    }),
    makeCommand({
      id: "independent_preflight",
      layer: independent,
      description:
        "External operator preflight on their own machine before the clean reproduction run.",
      mode: "live",
      timeoutSec: 60,
      bunArgv: [
        "run",
        "evals/credibility/src/repro-runner.ts",
        "preflight",
        "--profile",
        "reproduce",
        "--cache-dir",
        "$CACHE",
        "--json",
      ],
      network: "none",
      requiresKeys: false,
      requiresDatasets: ["beir_scifact_full", "longmemeval_s_full"],
      prerequisiteIds: [
        "independent_external_submitter",
        "independent_own_machine",
        "independent_pinned_inputs",
      ],
      expectedArtifacts: ["stdout JSON preflight report"],
    }),
    makeCommand({
      id: "independent_reproduce",
      layer: independent,
      description:
        "Third-party clean-machine canonical reproduce run with the submitter's own model roles and pinned datasets.",
      mode: "live",
      timeoutSec: 3600,
      bunArgv: [
        "run",
        "evals/credibility/src/repro-runner.ts",
        "run",
        "--profile",
        "reproduce",
        "--out",
        "$OUT/reproduce",
        "--cache-dir",
        "$CACHE",
      ],
      network: "required",
      requiresKeys: true,
      requiresDatasets: ["beir_scifact_full", "longmemeval_s_full"],
      modelRoles: ["embedder", "reranker", "ingestModel", "readerModel", "judgeModel"],
      prerequisiteIds: [
        "independent_external_submitter",
        "independent_own_machine",
        "independent_pinned_inputs",
      ],
      expectedArtifacts: [
        "$OUT/reproduce/manifest.json",
        "$OUT/reproduce/summary.md",
      ],
      notes: [
        "Runs on the submitter's own machine; a second workspace on the maintainer machine is repeatability only.",
      ],
      rowIds: [...allRows],
    }),
    makeCommand({
      id: "independent_verify_manifest",
      layer: independent,
      description:
        "Verify the emitted benchmark manifest offline for schema, digest, eligibility and leaks.",
      mode: "offline",
      timeoutSec: 60,
      bunArgv: [
        "run",
        "evals/credibility/src/repro-runner.ts",
        "verify",
        "$OUT/reproduce/manifest.json",
        "--json",
      ],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: ["independent_bundle_files"],
      expectedArtifacts: ["stdout JSON verification result with ok: true"],
      rowIds: ["integrity_gate"],
    }),
    makeCommand({
      id: "independent_verify_submission",
      layer: independent,
      description:
        "Offline submission verifier over the complete third-party bundle (submission.json plus manifest.json).",
      mode: "offline",
      timeoutSec: 60,
      bunArgv: [
        "run",
        "evals/reproduce/verify-submission.ts",
        "<submission-dir>",
        "--json",
      ],
      network: "none",
      requiresKeys: false,
      prerequisiteIds: [
        "independent_bundle_files",
        "independent_verifier_ok",
        "independent_public_safe",
      ],
      expectedArtifacts: ["stdout JSON verification result with ok: true and zero errors"],
      rowIds: [...allRows],
    }),
  ];
}

/* -------------------------------------------------------------- datasets */

const DATASET_IDS: readonly DatasetId[] = [
  "default_recall_expanded_64_96",
  "beir_scifact_full",
  "beir_nfcorpus_frozen",
  "longmemeval_s_full",
  "frozen_agent_tasks",
];
const DATASET_ID_SET: ReadonlySet<string> = new Set(DATASET_IDS);

function buildDatasets(digests: ReadonlyMap<string, string>): ExpectedDataset[] {
  const layer = "live_model_external_qualification" as const;
  const externalDigest = (
    id: DatasetId,
  ): {
    expectedContentSha256: string | null;
    digestSource: DigestSource;
    status: DatasetStatus;
  } => {
    const digest = digests.get(id);
    if (digest) {
      return {
        expectedContentSha256: digest,
        digestSource: "options",
        status: "pinned",
      };
    }
    return {
      expectedContentSha256: null,
      digestSource: "requires_pin",
      status: "requires_pin",
    };
  };
  const scifactDigest = externalDigest("beir_scifact_full");
  const nfcorpusDigest = externalDigest("beir_nfcorpus_frozen");
  const longMemDigest = externalDigest("longmemeval_s_full");
  const tasksDigest = externalDigest("frozen_agent_tasks");

  return [
    {
      id: "default_recall_expanded_64_96",
      layer,
      name: "Expanded abstention calibration corpus (64/96 split)",
      origin: "cortex_authored",
      status: "bundled",
      expectedPath: "evals/abstention-bench/src/expanded-corpus.ts",
      expectedCounts: {
        documents: EXPANDED_CORPUS_STATS.documents,
        beliefs: EXPANDED_CORPUS_STATS.beliefs,
        queries: EXPANDED_CORPUS_STATS.queries,
        devQueries: EXPANDED_CORPUS_STATS.devQueries,
        testQueries: EXPANDED_CORPUS_STATS.testQueries,
      },
      expectedContentSha256: EXPANDED_CORPUS_CONTENT_SHA256,
      expectedSplitHash: LOCKED_EXPANDED_SPLIT_HASH,
      expectedArchiveMd5: null,
      digestSource: "bundled",
      pinCommandFlag: null,
      sidecarNames: [],
      splitRule:
        "stratified 40/60 sha256 split; 64 dev queries, 96 frozen test queries",
      upstreamRef: "evals/abstention-bench/src/expanded-corpus.ts",
      license: "Apache-2.0 (Cortex repository)",
      notes: [
        "Both untouched product defaults and separately calibrated mode must be reported on this test split; a threshold fit on dev must not see test.",
      ],
    },
    {
      id: "beir_scifact_full",
      layer,
      name: "BEIR SciFact full official test split",
      origin: "external",
      status: scifactDigest.status,
      expectedPath: "<cache-dir>/scifact/",
      expectedCounts: { documents: 5_183, queries: 300 },
      expectedContentSha256: scifactDigest.expectedContentSha256,
      expectedSplitHash: null,
      expectedArchiveMd5: "5f7d1de60b170fc8027bb7898e2efca1",
      digestSource: scifactDigest.digestSource,
      pinCommandFlag: "--expect-digest beir_scifact_full=<64-hex-sha256>",
      sidecarNames: [
        "beir_scifact_full.sha256",
        "scifact.sha256",
        "scifact.sha256.txt",
      ],
      splitRule:
        "official test split: all 300 judged queries over the entire 5,183-abstract corpus; zero hard-negative slicing",
      upstreamRef:
        "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip",
      license: "cc-by-sa-4.0",
      notes: [
        "Primary document endpoint uses Tier A nDCG@10 +.05 over B0 with a positive paired lower bound; report Recall@10, BM25 and configured tiers separately.",
        "Missing digest pin, wrong counts (must be 300 queries / 5,183 documents) or missing directory marks the run incomplete; never substitute a fixture.",
      ],
    },
    {
      id: "beir_nfcorpus_frozen",
      layer,
      name: "BEIR NFCorpus frozen transfer corpus",
      origin: "external",
      status: nfcorpusDigest.status,
      expectedPath: "<cache-dir>/nfcorpus/",
      expectedCounts: { documents: 3_633, queries: 323 },
      expectedContentSha256: nfcorpusDigest.expectedContentSha256,
      expectedSplitHash: null,
      expectedArchiveMd5: "a89dba18a62ef92f7d323ec890a0d38d",
      digestSource: nfcorpusDigest.digestSource,
      pinCommandFlag:
        "sidecar nfcorpus.sha256 or verify result contentSha256 against expected digest",
      sidecarNames: [
        "beir_nfcorpus_frozen.sha256",
        "nfcorpus.sha256",
        "nfcorpus.sha256.txt",
      ],
      splitRule:
        "second frozen BEIR corpus for transfer validation; report per-dataset metrics separately with lower bound ≥−.01 against B0",
      upstreamRef:
        "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/nfcorpus.zip",
      license: "cc-by-sa-4.0",
      notes: [
        "Pinned as the default transfer corpus; another frozen BEIR corpus is allowed only if pinned before inspection with the same transfer rule.",
        "The direct BEIR adapter CLI records contentSha256 in its JSON result; compare it with the pinned expected digest or place a sidecar beside the extracted corpus.",
      ],
    },
    {
      id: "longmemeval_s_full",
      layer,
      name: "LongMemEval-S full cleaned release",
      origin: "external",
      status: longMemDigest.status,
      expectedPath: "<cache-dir>/longmemeval_s_cleaned.json",
      expectedCounts: {
        totalQuestions: 500,
        answerable: 470,
        abstention: 30,
      },
      expectedContentSha256: longMemDigest.expectedContentSha256,
      expectedSplitHash: null,
      expectedArchiveMd5: null,
      digestSource: longMemDigest.digestSource,
      pinCommandFlag: "--expect-digest longmemeval_s_full=<64-hex-sha256>",
      sidecarNames: [
        "longmemeval_s_full.sha256",
        "longmemeval_s_cleaned.json.sha256",
        "longmemeval_s_cleaned.sha256",
      ],
      splitRule:
        "full cleaned release: 470 answerable cases and 30 _abs cases; never pool the short oracle slice, retrieval and QA",
      upstreamRef:
        "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned",
      license: "MIT",
      notes: [
        "SessionRecall@5 target is +.05 over B0 on the 470 answerable cases with no regression in correct abstentions on the 30 _abs cases; report fixed-reader answer accuracy separately.",
        "The oracle file is a diagnostic upper bound only and never substitutes for the full S release.",
      ],
    },
    {
      id: "frozen_agent_tasks",
      layer,
      name: "Frozen first-action agent task sets and decision-pair controls",
      origin: "cortex_authored",
      status: tasksDigest.status,
      expectedPath: "evals/decision-support/",
      expectedCounts: {
        developmentTasks: 48,
        unseenPilotTasksMinimum: 72,
        decisionPairsMinimum: 80,
        edgeCasesMinimum: 80,
        taskFamilies: 6,
      },
      expectedContentSha256: tasksDigest.expectedContentSha256,
      expectedSplitHash: null,
      expectedArchiveMd5: null,
      digestSource: tasksDigest.digestSource,
      pinCommandFlag: "--expect-digest frozen_agent_tasks=<64-hex-sha256>",
      sidecarNames: ["frozen_agent_tasks.sha256"],
      splitRule:
        "48 development tasks plus ≥72 unseen pilot tasks across six families; hold out whole repositories, templates and related scenarios; pre-register a fresh confirmation sample for 80% power at a 10 pp two-sided alpha .05 change accounting for clustering; flag classes below 30; keep separate ≥80 decision pairs and ≥80 edge cases",
      upstreamRef: "evals/decision-support/",
      license: "Apache-2.0 (Cortex repository)",
      notes: [
        "Pilot labels are for variance and power only; no reused pilot labels, no author-graded output and no repeated tuning against a confirmation split.",
        "Pair by task, counterbalance order and restore from identical snapshots; score the first proposed patch or tool action with no repair credit.",
        "Include default, no-memory, raw full-text log, BM25, fixed dense+lexical search, B0 and candidate arms; freeze the strongest development control before unblinding.",
      ],
    },
  ];
}

/* ---------------------------------------------------------- prerequisites */

function buildPrerequisites(
  datasets: readonly ExpectedDataset[],
): ReplayKitPrerequisite[] {
  const local = "on_machine_local_repeatability" as const;
  const live = "live_model_external_qualification" as const;
  const independent = "independent_external_reproduction" as const;
  const datasetById = new Map(datasets.map((dataset) => [dataset.id, dataset]));
  const digestOf = (id: DatasetId): string | null =>
    datasetById.get(id)?.expectedContentSha256 ?? null;

  return [
    {
      id: "local_runtime",
      layer: local,
      label: "Local runtimes present",
      description:
        "Bun 1.2.x, Node 22.x and Python 3.11+ are available on PATH; no package installation needs the registry during offline gates.",
      kind: "runtime",
      required: true,
      envVars: [],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "bun --version && node --version && python3 --version",
    },
    {
      id: "local_clean_home",
      layer: local,
      label: "Disposable clean home",
      description:
        "Create a fresh empty HOME and TMPDIR under the replay root; host user state and an existing ~/.cortex store must not be touched or read.",
      kind: "clean_state",
      required: true,
      envVars: ["HOME", "TMPDIR"],
      expectedPath: "$R/home",
      expectedDigest: null,
      checked: false,
      verification: "run local_setup_clean_home and confirm $R/home starts empty",
    },
    {
      id: "local_zero_keys",
      layer: local,
      label: "Zero keys and zero provider env",
      description:
        "No CORTEX_* model role, *_API_KEY, proxy credential or token is present for local repeatability; env -i supplies only PATH, HOME, TMPDIR, LANG, TZ and NO_COLOR.",
      kind: "credential",
      required: true,
      envVars: [],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "local commands use env -i and bun --no-env-file",
    },
    {
      id: "local_tarballs",
      layer: local,
      label: "Built tarballs install offline",
      description:
        "The release gate packs real tarballs and installs them with npm install --offline into an empty consumer directory outside the monorepo on Bun and Node.",
      kind: "runtime",
      required: true,
      envVars: [],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "local_pack_and_smoke_tarballs exits 0",
    },
    {
      id: "live_clean_git_tree",
      layer: live,
      label: "Exact commit on clean worktree",
      description:
        "Record the full git rev-parse HEAD and confirm gitDirty is false; run the same bytes for baseline and candidate.",
      kind: "clean_state",
      required: true,
      envVars: [],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "git rev-parse HEAD && git status --short",
    },
    {
      id: "live_reference_machine",
      layer: live,
      label: "Reference machine profile",
      description:
        "Reference box is Linux x86_64 with 16 vCPU, 64 GB RAM and an NVMe SSD; a smaller machine is allowed but preflight warns hardware_below_reference. Latency comparisons use the same hardware.",
      kind: "hardware",
      required: true,
      envVars: [],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "preflight --profile reproduce --json",
    },
    {
      id: "live_model_roles",
      layer: live,
      label: "Canonical live model roles",
      description:
        "Configure existing canonical role names only: shared endpoint CORTEX_LLM_BASE_URL or per-role CORTEX_EMBEDDING_BASE_URL, CORTEX_RERANK_BASE_URL, CORTEX_INGEST_BASE_URL; models CORTEX_EMBEDDING_MODEL (optional CORTEX_EMBEDDING_DIM), CORTEX_RERANK_MODEL, CORTEX_INGEST_MODEL; matching *_API_KEY values; live benchmark uses CORTEX_BENCH_BASE_URL and CORTEX_BENCH_API_KEY. Never print or write values.",
      kind: "model_role",
      required: true,
      envVars: [
        "CORTEX_LLM_BASE_URL",
        "CORTEX_EMBEDDING_BASE_URL",
        "CORTEX_RERANK_BASE_URL",
        "CORTEX_INGEST_BASE_URL",
        "CORTEX_EMBEDDING_MODEL",
        "CORTEX_EMBEDDING_DIM",
        "CORTEX_RERANK_MODEL",
        "CORTEX_INGEST_MODEL",
        "CORTEX_EMBEDDING_API_KEY",
        "CORTEX_RERANK_API_KEY",
        "CORTEX_INGEST_API_KEY",
        "CORTEX_BENCH_BASE_URL",
        "CORTEX_BENCH_API_KEY",
      ],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "preflight --profile reproduce --json reports role names only",
    },
    {
      id: "live_dataset_cache",
      layer: live,
      label: "Dataset cache precedence",
      description:
        "Cache directory precedence is --cache-dir then CORTEX_BENCH_CACHE_DIR then ~/.local/state/cortex-bench-cache. A missing role or cache entry marks the run degraded with canonicalEligible: false; never silently fall back.",
      kind: "dataset",
      required: true,
      envVars: ["CORTEX_BENCH_CACHE_DIR"],
      expectedPath: "$CACHE",
      expectedDigest: null,
      checked: false,
      verification: "preflight --profile reproduce --cache-dir $CACHE --json",
    },
    ...(
      [
        {
          id: "live_dataset_scifact",
          datasetId: "beir_scifact_full" as const,
          label: "BEIR SciFact expected files and digest",
          description:
            "Extract scifact.zip into $CACHE/scifact; expect 5,183 documents and 300 judged test queries; pin the computed content SHA-256 via --expect-digest or a sidecar.",
        },
        {
          id: "live_dataset_nfcorpus",
          datasetId: "beir_nfcorpus_frozen" as const,
          label: "NFCorpus transfer corpus expected files and digest",
          description:
            "Extract nfcorpus.zip into $CACHE/nfcorpus; expect 3,633 documents and 323 queries; pin the computed content SHA-256 before inspection.",
        },
        {
          id: "live_dataset_longmemeval",
          datasetId: "longmemeval_s_full" as const,
          label: "LongMemEval-S full expected file and digest",
          description:
            "Place longmemeval_s_cleaned.json in $CACHE; expect 500 total questions (470 answerable + 30 _abs); pin the computed content SHA-256. Never use the oracle file as full S.",
        },
        {
          id: "live_dataset_abstention_split",
          datasetId: "default_recall_expanded_64_96" as const,
          label: "Expanded abstention 64/96 split",
          description:
            "Bundled expanded corpus has 160 queries split 64 dev / 96 frozen test with a locked split hash; report untouched defaults and calibrated mode separately.",
        },
        {
          id: "live_dataset_agent_tasks",
          datasetId: "frozen_agent_tasks" as const,
          label: "Frozen agent tasks and decision pairs",
          description:
            "Pin 48 development tasks, ≥72 unseen pilot tasks, a fresh pre-registered confirmation sample and separate ≥80 decision pairs + ≥80 edge cases with their expected digest before unblinding.",
        },
      ] as const
    ).map((entry): ReplayKitPrerequisite => {
      const dataset = datasetById.get(entry.datasetId);
      return {
        id: entry.id,
        layer: live,
        label: entry.label,
        description: entry.description,
        kind: "dataset",
        required: true,
        envVars: [],
        expectedPath: dataset?.expectedPath ?? null,
        expectedDigest: digestOf(entry.datasetId),
        checked: false,
        verification: dataset?.pinCommandFlag ?? "pin expected digest in manifest",
      };
    }),
    {
      id: "live_same_conditions_b0_candidate",
      layer: live,
      label: "B0 and candidate on identical arms, corpus and scoring",
      description:
        "Use the same arm, corpus and scoring code on B0 and candidate; a changed provider gets a new track. Rerun B0 beside the final candidate; if inputs or baseline cannot be reproduced mark the delta unmeasured.",
      kind: "integrity",
      required: true,
      envVars: [],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "compare B0 and candidate manifest digests and environment receipts",
    },
    {
      id: "live_bounded_commands_same_harness",
      layer: live,
      label: "Bounded commands and same agent/tools",
      description:
        "Run documented bounded commands; additional drivers supplied by the assigned authors must be present, tested and pinned. Same agent, tools, tokenizer, prompt, write budget, rate card and serialized context counting.",
      kind: "integrity",
      required: true,
      envVars: [],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "verify exact argv, timeouts and harness identity in run receipt",
    },
    {
      id: "live_sealed_evaluation_plan",
      layer: live,
      label: "Sealed labels, manifests, budgets and scoring code",
      description:
        "Freeze labels, manifests, prompts, budgets, splits and scoring code before unblinding; keep timeouts as misses and missing required IDs as incomplete; preserve failed attempts.",
      kind: "integrity",
      required: true,
      envVars: [],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "record frozen digests and seed 42 with ≥2,000 bootstrap resamples",
    },
    {
      id: "independent_external_submitter",
      layer: independent,
      label: "External submitter and independence declaration",
      description:
        "Submitter is a person or team outside the Cortex maintainers; submitter.independent must be true and conflicts of interest disclosed. Never pre-fill or simulate independence.",
      kind: "submission",
      required: true,
      envVars: [],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "submission.json submitter block reviewed",
    },
    {
      id: "independent_own_machine",
      layer: independent,
      label: "Submitter's own machine and clean checkout",
      description:
        "Run on the submitter's machine from the exact commit with a clean worktree; record OS, arch, CPU count, memory, runtime and exact command.",
      kind: "submission",
      required: true,
      envVars: [],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "independent_preflight and manifest.environment agree",
    },
    {
      id: "independent_pinned_inputs",
      layer: independent,
      label: "Pinned inputs and live model roles",
      description:
        "Use the same pinned dataset digests and model roles; no fixture, mock, partial or degraded run qualifies as independent reproduction.",
      kind: "submission",
      required: true,
      envVars: [],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "manifest datasets, model roles and canonicalEligible reviewed",
    },
    {
      id: "independent_blank_template",
      layer: independent,
      label: "Blank submission template",
      description:
        "Copy REPRODUCTION-SUBMISSION.md into evals/reproduce/submissions/<YYYY-MM-DD>-<submitter>-<profile>/; the blank template stays empty until the submitter fills it from their own run.",
      kind: "submission",
      required: true,
      envVars: [],
      expectedPath: REPRODUCTION_SUBMISSION_TEMPLATE_PATH,
      expectedDigest: null,
      checked: false,
      verification: "independent_copy_template",
    },
    {
      id: "independent_bundle_files",
      layer: independent,
      label: "Submission bundle files",
      description:
        "Bundle contains submission.json (cortex/reproduction-submission@1), manifest.json (cortex/benchmark-manifest@1) and optional public-safe logs or notes.",
      kind: "submission",
      required: true,
      envVars: [],
      expectedPath: "evals/reproduce/submissions/<submission-dir>/",
      expectedDigest: null,
      checked: false,
      verification: "list the submission directory",
    },
    {
      id: "independent_verifier_ok",
      layer: independent,
      label: "Offline verifier accepts the bundle",
      description:
        "verify-submission.ts returns ok: true with zero errors; every suite is accounted, discrepancies reviewed and failureLog lists every attempt.",
      kind: "integrity",
      required: true,
      envVars: [],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "independent_verify_submission",
    },
    {
      id: "independent_public_safe",
      layer: independent,
      label: "Public-safe bundle with zero leaks",
      description:
        "Zero private hostnames, URLs, IPv4 literals, bearer tokens, API keys, local home-directory paths or internal markers appear in any submission file.",
      kind: "integrity",
      required: true,
      envVars: [],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "scanForPublicLeaks over all submission files",
    },
    {
      id: "independent_published_bundle",
      layer: independent,
      label: "Published pull-request bundle",
      description:
        "Publish the bundle with exact command, hardware, OS, model IDs, runtime, discrepancies and failure log; failed and divergent runs stay visible alongside matching runs.",
      kind: "submission",
      required: true,
      envVars: [],
      expectedPath: null,
      expectedDigest: null,
      checked: false,
      verification: "pull request includes the verified submission directory",
    },
  ];
}

/* --------------------------------------------------- scorecard validation */

type EffectiveCiKind = "wilson" | "bootstrap" | "reported";

interface ResolvedCi {
  kind: EffectiveCiKind;
  ci95: [number, number];
  seed: number | null;
  resamples: number | null;
  paired: boolean;
  lowerBound: number | null;
  lowSampleWarning: boolean;
  bootstrapMean: number | null;
}

interface ResolvedRow {
  id: string;
  section: Spec24Section;
  title: string;
  requirement: string;
  historical: string | null;
  stretch: string | null;
  expectedDenominator: string | null;
  unit: string | null;
  status: ScorecardStatus;
  numerator: number | null;
  denominator: number | null;
  value: number | null;
  baselineValue: number | null;
  delta: number | null;
  ci95: [number, number] | null;
  ci: ResolvedCi | null;
  wins: number | null;
  losses: number | null;
  ties: number | null;
  artifact: string | null;
  reason: string | null;
  limitations: string[];
  commandIds: string[];
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSpec24Section(value: unknown): value is Spec24Section {
  return (
    value === "standard_ladder" ||
    value === "beyond_ladder" ||
    value === "integrity_gate"
  );
}

function isScorecardStatus(value: unknown): value is ScorecardStatus {
  return value === "pass" || value === "fail" || value === "unmeasured";
}

function isSpec24RowId(value: string): value is Spec24RowId {
  return SPEC24_ROW_BY_ID.has(value as Spec24RowId);
}

function validateCiTuple(
  value: readonly [number, number],
  label: string,
): [number, number] {
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    !isFiniteNumber(value[0]) ||
    !isFiniteNumber(value[1])
  ) {
    throw new Error(`${label} must be a two-number 95% interval`);
  }
  if (value[0] > value[1]) {
    throw new Error(`${label} lower bound must not exceed upper bound`);
  }
  return [value[0], value[1]];
}

function resolveConfidence(
  row: ScorecardRow,
  id: string,
  numerator: number | null,
  denominator: number | null,
  rowCi95: [number, number] | null,
): ResolvedCi {
  const confidence = row.confidence ?? null;
  if (confidence !== null) {
    if (confidence.kind === "wilson") {
      if (numerator === null || denominator === null) {
        throw new Error(
          `row ${id}: Wilson confidence requires integer numerator and denominator`,
        );
      }
      const ci = wilsonCi95(numerator, denominator);
      return {
        kind: "wilson",
        ci95: ci,
        seed: null,
        resamples: null,
        paired: false,
        lowerBound: null,
        lowSampleWarning: denominator < 30,
        bootstrapMean: null,
      };
    }
    if (confidence.kind !== "bootstrap") {
      throw new Error(
        `row ${id}: confidence.kind must be "wilson" or "bootstrap"`,
      );
    }
    const seed = confidence.seed ?? BOOTSTRAP_SEED;
    if (!Number.isInteger(seed) || seed !== BOOTSTRAP_SEED) {
      throw new Error(
        `row ${id}: bootstrap seed must be ${BOOTSTRAP_SEED} for qualification`,
      );
    }
    const resamples = confidence.resamples ?? BOOTSTRAP_RESAMPLES;
    if (
      !Number.isInteger(resamples) ||
      resamples < BOOTSTRAP_RESAMPLES
    ) {
      throw new Error(
        `row ${id}: bootstrap resamples must be an integer >= ${BOOTSTRAP_RESAMPLES}`,
      );
    }
    if (confidence.values !== undefined) {
      if (
        !Array.isArray(confidence.values) ||
        confidence.values.length === 0 ||
        confidence.values.some((value) => !isFiniteNumber(value))
      ) {
        throw new Error(
          `row ${id}: bootstrap values must be a non-empty finite number array`,
        );
      }
      const boot = meanBootstrapCi95(confidence.values, { seed, resamples });
      const ci: [number, number] = [boot.ci95[0], boot.ci95[1]];
      if (confidence.ci95 !== undefined && confidence.ci95 !== null) {
        validateCiTuple(confidence.ci95, `row ${id}: confidence.ci95`);
      }
      const paired = confidence.paired === true;
      const lowerBound =
        confidence.lowerBound !== undefined && confidence.lowerBound !== null
          ? confidence.lowerBound
          : paired
            ? ci[0]
            : null;
      if (lowerBound !== null && !isFiniteNumber(lowerBound)) {
        throw new Error(`row ${id}: bootstrap lowerBound must be finite`);
      }
      return {
        kind: "bootstrap",
        ci95: ci,
        seed,
        resamples,
        paired,
        lowerBound,
        lowSampleWarning: confidence.values.length < 30,
        bootstrapMean: boot.mean,
      };
    }
    let ci: [number, number] | null = null;
    if (confidence.ci95 !== undefined && confidence.ci95 !== null) {
      ci = validateCiTuple(confidence.ci95, `row ${id}: confidence.ci95`);
    } else if (rowCi95 !== null) {
      ci = rowCi95;
    }
    if (ci === null) {
      throw new Error(
        `row ${id}: bootstrap confidence requires values or a 95% interval`,
      );
    }
    const paired = confidence.paired === true;
    const lowerBound =
      confidence.lowerBound !== undefined && confidence.lowerBound !== null
        ? confidence.lowerBound
        : paired
          ? ci[0]
          : null;
    if (lowerBound !== null && !isFiniteNumber(lowerBound)) {
      throw new Error(`row ${id}: bootstrap lowerBound must be finite`);
    }
    return {
      kind: "bootstrap",
      ci95: ci,
      seed,
      resamples,
      paired,
      lowerBound,
      lowSampleWarning: denominator !== null && denominator < 30,
      bootstrapMean: null,
    };
  }
  if (numerator !== null && denominator !== null) {
    const ci = wilsonCi95(numerator, denominator);
    return {
      kind: "wilson",
      ci95: ci,
      seed: null,
      resamples: null,
      paired: false,
      lowerBound: null,
      lowSampleWarning: denominator < 30,
      bootstrapMean: null,
    };
  }
  if (rowCi95 !== null) {
    return {
      kind: "reported",
      ci95: rowCi95,
      seed: null,
      resamples: null,
      paired: false,
      lowerBound: null,
      lowSampleWarning: false,
      bootstrapMean: null,
    };
  }
  throw new Error(
    `row ${id}: measured rows require a Wilson or bootstrap 95% confidence interval`,
  );
}

function resolveRow(row: ScorecardRow): ResolvedRow {
  if (!isNonEmptyString(row.id)) {
    throw new Error("scorecard row id must be a non-empty string");
  }
  const id = row.id;
  if (!isScorecardStatus(row.status)) {
    throw new Error(`row ${id}: status must be pass, fail or unmeasured`);
  }
  const known = isSpec24RowId(id) ? getSpec24RowDefinition(id) : null;
  const section = row.section ?? known?.section;
  if (!isSpec24Section(section)) {
    throw new Error(`row ${id}: section is required for unknown rows`);
  }
  const title = row.title ?? known?.title;
  if (!isNonEmptyString(title)) {
    throw new Error(`row ${id}: title is required`);
  }
  const requirement =
    row.requirement ?? known?.requirement ?? "";
  if (!isNonEmptyString(requirement)) {
    throw new Error(`row ${id}: requirement is required`);
  }
  if (known && row.section !== undefined && row.section !== known.section) {
    throw new Error(
      `row ${id}: section ${String(row.section)} does not match Spec 24`,
    );
  }

  const numeratorPresent = row.numerator !== undefined && row.numerator !== null;
  const denominatorPresent =
    row.denominator !== undefined && row.denominator !== null;
  if (numeratorPresent !== denominatorPresent) {
    throw new Error(
      `row ${id}: numerator and denominator must be supplied together`,
    );
  }
  let numerator: number | null = null;
  let denominator: number | null = null;
  if (numeratorPresent && denominatorPresent) {
    if (
      !Number.isInteger(row.numerator) ||
      !Number.isInteger(row.denominator)
    ) {
      throw new Error(`row ${id}: numerator and denominator must be integers`);
    }
    const num = row.numerator as number;
    const den = row.denominator as number;
    if (den < 1 || num < 0 || num > den) {
      throw new Error(
        `row ${id}: require 0 <= numerator <= denominator and denominator >= 1`,
      );
    }
    numerator = num;
    denominator = den;
  }

  const valuePresent = row.value !== undefined && row.value !== null;
  const baselinePresent =
    row.baselineValue !== undefined && row.baselineValue !== null;
  const deltaPresent = row.delta !== undefined && row.delta !== null;
  if (valuePresent && !isFiniteNumber(row.value)) {
    throw new Error(`row ${id}: value must be a finite number`);
  }
  if (baselinePresent && !isFiniteNumber(row.baselineValue)) {
    throw new Error(`row ${id}: baselineValue must be a finite number`);
  }
  if (deltaPresent && !isFiniteNumber(row.delta)) {
    throw new Error(`row ${id}: delta must be a finite number`);
  }
  const value = valuePresent ? (row.value as number) : null;
  const baselineValue = baselinePresent ? (row.baselineValue as number) : null;
  const delta = deltaPresent ? (row.delta as number) : null;

  const countFields: Array<[string, number | null]> = [
    ["wins", row.wins ?? null],
    ["losses", row.losses ?? null],
    ["ties", row.ties ?? null],
  ];
  for (const [label, count] of countFields) {
    if (count !== null) {
      if (!Number.isInteger(count) || count < 0) {
        throw new Error(`row ${id}: ${label} must be a non-negative integer`);
      }
    }
  }
  const wins = row.wins ?? null;
  const losses = row.losses ?? null;
  const ties = row.ties ?? null;

  let rowCi95: [number, number] | null = null;
  if (row.ci95 !== undefined && row.ci95 !== null) {
    rowCi95 = validateCiTuple(row.ci95, `row ${id}: ci95`);
  }
  const hasConfidence = row.confidence !== undefined && row.confidence !== null;

  const artifact = isNonEmptyString(row.artifact) ? row.artifact.trim() : null;
  const reason = isNonEmptyString(row.reason) ? row.reason.trim() : null;
  const limitations = (row.limitations ?? []).map((item) => String(item));
  const commandIds = (row.commandIds ?? []).map((item) => String(item));

  let ci: ResolvedCi | null = null;
  if (row.status === "unmeasured") {
    if (
      numerator !== null ||
      denominator !== null ||
      value !== null ||
      baselineValue !== null ||
      delta !== null ||
      rowCi95 !== null ||
      hasConfidence ||
      wins !== null ||
      losses !== null ||
      ties !== null
    ) {
      throw new Error(
        `row ${id}: unmeasured rows must not carry numbers or confidence intervals`,
      );
    }
  } else {
    if (artifact === null && reason === null) {
      throw new Error(
        `row ${id}: measured rows require an artifact or reason`,
      );
    }
    ci = resolveConfidence(row, id, numerator, denominator, rowCi95);
    if (
      value === null &&
      numerator === null &&
      ci.bootstrapMean === null
    ) {
      throw new Error(
        `row ${id}: measured rows require a value or numerator/denominator`,
      );
    }
  }

  return {
    id,
    section,
    title: title.trim(),
    requirement: requirement.trim(),
    historical: row.historical ?? known?.historical ?? null,
    stretch: row.stretch ?? known?.stretch ?? null,
    expectedDenominator:
      row.expectedDenominator ?? known?.expectedDenominator ?? null,
    unit: row.unit ?? known?.unit ?? null,
    status: row.status,
    numerator,
    denominator,
    value,
    baselineValue,
    delta,
    ci95: ci ? ci.ci95 : null,
    ci,
    wins,
    losses,
    ties,
    artifact,
    reason,
    limitations,
    commandIds,
  };
}

function validateAndResolveRows(
  rows: readonly ScorecardRow[],
): ResolvedRow[] {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("scorecard.rows must be a non-empty array");
  }
  const byId = new Map<string, ScorecardRow>();
  for (const row of rows) {
    if (!isNonEmptyString(row?.id)) {
      throw new Error("scorecard row id must be a non-empty string");
    }
    if (byId.has(row.id)) {
      throw new Error(`duplicate scorecard row id: ${row.id}`);
    }
    byId.set(row.id, row);
  }
  const missing = SPEC24_ROW_IDS.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    throw new Error(
      `scorecard is missing Spec 24 §2 rows: ${missing.join(", ")}`,
    );
  }
  const knownResolved: ResolvedRow[] = [];
  for (const id of SPEC24_ROW_IDS) {
    knownResolved.push(resolveRow(byId.get(id) as ScorecardRow));
  }
  const extras = [...byId.keys()]
    .filter((id) => !isSpec24RowId(id))
    .sort(compareStrings)
    .map((id) => resolveRow(byId.get(id) as ScorecardRow));
  const sectionOrder: Record<Spec24Section, number> = {
    standard_ladder: 0,
    beyond_ladder: 1,
    integrity_gate: 2,
  };
  return [...knownResolved, ...extras].sort((left, right) => {
    const leftKnown = isSpec24RowId(left.id);
    const rightKnown = isSpec24RowId(right.id);
    if (leftKnown && rightKnown) {
      const leftOrder = SPEC24_ROW_BY_ID.get(left.id as Spec24RowId)?.order ?? 0;
      const rightOrder =
        SPEC24_ROW_BY_ID.get(right.id as Spec24RowId)?.order ?? 0;
      return leftOrder - rightOrder;
    }
    if (leftKnown !== rightKnown) return leftKnown ? -1 : 1;
    return (
      sectionOrder[left.section] - sectionOrder[right.section] ||
      compareStrings(left.id, right.id)
    );
  });
}

export function validateScorecard(scorecard: PublicScorecard): void {
  validateAndResolveRows(scorecard.rows);
}

/* --------------------------------------------------------------- renderer */

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(round6(value));
}

function formatSignedNumber(value: number): string {
  if (value > 0) return `+${formatNumber(Math.abs(value))}`;
  if (value < 0) return `-${formatNumber(Math.abs(value))}`;
  return "0";
}

function formatWithCommas(value: number): string {
  const integer = Math.trunc(value);
  const negative = integer < 0;
  const digits = String(Math.abs(integer));
  let grouped = "";
  for (let index = 0; index < digits.length; index += 1) {
    if (index > 0 && (digits.length - index) % 3 === 0) grouped += ",";
    grouped += digits[index] ?? "";
  }
  return negative ? `-${grouped}` : grouped;
}

function markdownCell(value: string): string {
  return value
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

function formatEstimate(row: ResolvedRow): string {
  if (row.status === "unmeasured") return "—";
  let base: string;
  if (row.value !== null) {
    base = formatNumber(row.value);
  } else if (row.numerator !== null && row.denominator !== null) {
    base = `${row.numerator}/${row.denominator}`;
  } else {
    base = "—";
  }
  if (row.unit && row.value !== null) return `${base} ${row.unit}`;
  return base;
}

function formatCi(row: ResolvedRow): string {
  if (row.status === "unmeasured" || row.ci === null) return "—";
  const ci = row.ci;
  const bounds = `[${formatNumber(ci.ci95[0])}, ${formatNumber(ci.ci95[1])}]`;
  let label: string;
  if (ci.kind === "wilson") {
    label = `Wilson 95% CI ${bounds}`;
    if (ci.lowSampleWarning) label += " (low sample n<30)";
  } else if (ci.kind === "bootstrap") {
    const seed = ci.seed ?? BOOTSTRAP_SEED;
    const resamples = ci.resamples ?? BOOTSTRAP_RESAMPLES;
    const qualifiers = [
      `seed ${seed}`,
      `${formatWithCommas(resamples)} resamples`,
    ];
    if (ci.paired) qualifiers.push("paired");
    if (ci.lowerBound !== null) {
      qualifiers.push(`lower bound ${formatNumber(ci.lowerBound)}`);
    }
    label = `bootstrap 95% CI ${bounds} (${qualifiers.join(", ")})`;
  } else {
    label = `95% CI ${bounds}`;
  }
  return label;
}

function formatBaselineDelta(row: ResolvedRow): string {
  const parts: string[] = [];
  if (row.baselineValue !== null) {
    parts.push(`B0 ${formatNumber(row.baselineValue)}`);
  }
  if (row.delta !== null) {
    parts.push(`Δ ${formatSignedNumber(row.delta)}`);
  }
  if (row.wins !== null && row.losses !== null) {
    parts.push(`W/L/T ${row.wins}/${row.losses}/${row.ties ?? 0}`);
  }
  return parts.length > 0 ? parts.join("; ") : "—";
}

function formatRequirement(row: ResolvedRow): string {
  const parts = [row.requirement];
  if (row.historical !== null) parts.push(`historical ${row.historical}`);
  if (row.stretch !== null) parts.push(`stretch ${row.stretch}`);
  if (row.expectedDenominator !== null) {
    parts.push(`denominator basis: ${row.expectedDenominator}`);
  }
  return parts.join("; ");
}

function formatEvidence(row: ResolvedRow): string {
  if (row.artifact !== null && row.reason !== null) {
    return `${row.artifact} — ${row.reason}`;
  }
  if (row.artifact !== null) return row.artifact;
  if (row.reason !== null) return row.reason;
  return row.status === "unmeasured" ? "no sealed receipt" : "—";
}

function renderSectionTable(
  title: string,
  rows: readonly ResolvedRow[],
): string[] {
  const lines = [
    `## ${title}`,
    "",
    "| Row | Status | Numerator | Denominator | Estimate | 95% CI | B0 / delta | Qualification floor | Evidence |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const row of rows) {
    lines.push(
      `| ${markdownCell(row.title)} | \`${row.status}\` | ${
        row.numerator === null ? "—" : formatNumber(row.numerator)
      } | ${
        row.denominator === null ? "—" : formatNumber(row.denominator)
      } | ${markdownCell(formatEstimate(row))} | ${markdownCell(
        formatCi(row),
      )} | ${markdownCell(formatBaselineDelta(row))} | ${markdownCell(
        formatRequirement(row),
      )} | ${markdownCell(formatEvidence(row))} |`,
    );
  }
  lines.push("");
  return lines;
}

const EVIDENCE_LAYERS = [
  {
    layer: "On-machine local repeatability",
    establishes:
      "Disposable clean home, built tarballs, zero-key offline CPU gates.",
    boundary:
      "Runs on one machine; never establishes live model qualification or outside replication.",
  },
  {
    layer: "Live model / external dataset qualification",
    establishes:
      "Pinned model roles, expected dataset digests, exact bounded commands, matched B0/candidate conditions.",
    boundary:
      "Missing roles, digests, counts or budgets stay unmeasured; fixtures never substitute for live inputs.",
  },
  {
    layer: "Independent external reproduction",
    establishes:
      "A third-party submission on the submitter's own machine, accepted by the offline verifier with zero errors.",
    boundary:
      "Blank template is never pre-filled or simulated; a second workspace on the same machine is repeatability only.",
  },
] as const;

function renderIndependentReproduction(
  state: IndependentReproductionState | undefined,
): string[] {
  const current: IndependentReproductionState =
    state ?? createBlankIndependentReproductionState();
  const lines = [
    "## Independent external reproduction",
    "",
    `- Status: \`${current.status}\``,
    `- Submitted: ${current.submitted ? "yes" : "no"}`,
    `- Independent: ${
      current.independent ? "declared" : "not yet declared"
    }`,
    `- Verified: ${current.verified ? "yes" : "no"}`,
    `- Verifier ok: ${
      current.verifierOk === null
        ? "not run"
        : current.verifierOk
          ? "true"
          : "false"
    }`,
    `- Submitter: ${
      current.submitter === null || current.submitter.trim().length === 0
        ? "—"
        : current.submitter
    }`,
    `- Affiliation: ${
      current.affiliation === null || current.affiliation.trim().length === 0
        ? "—"
        : current.affiliation
    }`,
    `- Manifest SHA-256: ${
      current.manifestSha256 === null ||
      current.manifestSha256.trim().length === 0
        ? "—"
        : current.manifestSha256
    }`,
    "",
  ];
  for (const line of current.limitations) {
    lines.push(`- ${line}`);
  }
  if (current.limitations.length > 0) lines.push("");
  lines.push("### Verification checklist");
  lines.push("");
  for (const item of current.checklist) {
    lines.push(
      `- [${item.checked ? "x" : " "}] ${item.description} (\`${item.id}\`)`,
    );
  }
  lines.push("");
  return lines;
}

/**
 * Render a deterministic, public-facing Markdown scorecard and scan the final
 * text for leaks. Throws `PublicLeakError` if any private hostname, IP, key,
 * bearer token, `/home/` path or forbidden marker appears, and throws on
 * missing Spec 24 rows or inconsistent measured/unmeasured fields.
 */
export function renderPublicSafeScorecardMarkdown(
  scorecard: PublicScorecard,
): string {
  if (scorecard === null || typeof scorecard !== "object") {
    throw new Error("scorecard must be an object");
  }
  const rows = validateAndResolveRows(scorecard.rows);
  const passCount = rows.filter((row) => row.status === "pass").length;
  const failCount = rows.filter((row) => row.status === "fail").length;
  const unmeasuredCount = rows.filter(
    (row) => row.status === "unmeasured",
  ).length;
  const lines: string[] = [];
  lines.push(`# ${scorecard.title ?? "Cortex Agent Retrieval Scorecard"}`);
  lines.push("");
  lines.push(`- Schema: \`${scorecard.schema ?? SCORECARD_SCHEMA}\``);
  if (scorecard.cortexVersion) {
    lines.push(`- Cortex version: ${scorecard.cortexVersion}`);
  }
  if (scorecard.gitCommit) {
    lines.push(`- Git commit: ${scorecard.gitCommit}`);
  }
  if (scorecard.generatedAt) {
    lines.push(`- Generated at: ${scorecard.generatedAt}`);
  }
  lines.push("");
  lines.push("## Evidence layers");
  lines.push("");
  lines.push("| Layer | What it establishes | Boundary |");
  lines.push("| --- | --- | --- |");
  for (const entry of EVIDENCE_LAYERS) {
    lines.push(
      `| ${markdownCell(entry.layer)} | ${markdownCell(
        entry.establishes,
      )} | ${markdownCell(entry.boundary)} |`,
    );
  }
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(`- \`pass\`: ${passCount}`);
  lines.push(`- \`fail\`: ${failCount}`);
  lines.push(`- \`unmeasured\`: ${unmeasuredCount}`);
  lines.push("");
  lines.push(...renderSectionTable(
    "Standard ladder",
    rows.filter((row) => row.section === "standard_ladder"),
  ));
  lines.push(...renderSectionTable(
    "Beyond the ladder",
    rows.filter((row) => row.section === "beyond_ladder"),
  ));
  lines.push(...renderSectionTable(
    "Integrity gate",
    rows.filter((row) => row.section === "integrity_gate"),
  ));
  lines.push(...renderIndependentReproduction(scorecard.independentReproduction));

  lines.push("## Limitations");
  lines.push("");
  const limitations =
    scorecard.limitations && scorecard.limitations.length > 0
      ? scorecard.limitations
      : DEFAULT_SCORECARD_LIMITATIONS;
  for (const limitation of limitations) {
    lines.push(`- ${limitation}`);
  }
  lines.push("");
  const rowLimitations = rows.filter((row) => row.limitations.length > 0);
  if (rowLimitations.length > 0) {
    lines.push("### Row-specific limitations");
    lines.push("");
    for (const row of rowLimitations) {
      for (const limitation of row.limitations) {
        lines.push(`- \`${row.id}\`: ${limitation}`);
      }
    }
    lines.push("");
  }

  lines.push("## Allowed claim");
  lines.push("");
  lines.push(
    scorecard.allowedClaim && scorecard.allowedClaim.trim().length > 0
      ? scorecard.allowedClaim.trim()
      : "Local repeatability is not live qualification or independent reproduction. Only rows marked `pass` with sealed receipts support a claim; `unmeasured` rows support none.",
  );
  lines.push("");

  const markdown = lines.join("\n");
  scanForPublicLeaks(markdown, "scorecard markdown");
  return markdown;
}

/* ------------------------------------------------------- manifest builder */

export function computeReplayKitDigest(
  manifest: Omit<ReplayKitManifest, "manifestSha256"> | ReplayKitManifest,
): string {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(manifest)) {
    if (key === "manifestSha256") continue;
    body[key] = value;
  }
  return computeContentDigest(body);
}

function validateOptions(
  options: BuildReplayKitManifestOptions,
): {
  cortexVersion: string;
  gitCommit: string;
  generatedAt: string | null;
  digests: Map<string, string>;
} {
  const cortexVersion = (options.cortexVersion ?? "2.2.0").trim();
  if (cortexVersion.length === 0) {
    throw new Error("cortexVersion must be a non-empty string");
  }
  const gitCommit = (options.gitCommit ?? "unpinned").trim();
  if (!/^(?:unpinned|[0-9a-f]{7,40})$/.test(gitCommit)) {
    throw new Error(
      "gitCommit must be 7-40 lowercase hex characters or \"unpinned\"",
    );
  }
  const generatedAt =
    options.generatedAt === undefined || options.generatedAt === null
      ? null
      : options.generatedAt.trim();
  if (
    generatedAt !== null &&
    (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(generatedAt) ||
      !Number.isFinite(Date.parse(generatedAt)))
  ) {
    throw new Error(
      "generatedAt must be a UTC ISO-8601 timestamp ending in Z when provided",
    );
  }
  const digests = new Map<string, string>();
  digests.set(
    "default_recall_expanded_64_96",
    EXPANDED_CORPUS_CONTENT_SHA256,
  );
  for (const [key, value] of Object.entries(
    options.expectedDatasetDigests ?? {},
  )) {
    if (!DATASET_ID_SET.has(key)) {
      throw new Error(`unknown expected dataset id: ${key}`);
    }
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
      throw new Error(
        `expectedDatasetDigests.${key} must be 64 lowercase hex characters`,
      );
    }
    if (key === "default_recall_expanded_64_96") {
      if (value !== EXPANDED_CORPUS_CONTENT_SHA256) {
        throw new Error(
          "default_recall_expanded_64_96 digest is bundled and cannot be overridden",
        );
      }
    }
    digests.set(key, value);
  }
  return { cortexVersion, gitCommit, generatedAt, digests };
}

export function buildReplayKitManifest(
  options: BuildReplayKitManifestOptions = {},
): ReplayKitManifest {
  const resolved = validateOptions(options);
  const commands = buildCommands(resolved.digests);
  const datasets = buildDatasets(resolved.digests);
  const prerequisites = buildPrerequisites(datasets);
  const commandIdsByRow: Record<string, string[]> = {};
  for (const rowId of SPEC24_ROW_IDS) {
    commandIdsByRow[rowId] = commands
      .filter((command) => command.rowIds.includes(rowId))
      .map((command) => command.id);
  }
  const scorecardOptions: CreateBlankScorecardOptions = {
    title: "Cortex Agent Retrieval Scorecard",
    cortexVersion: resolved.cortexVersion,
    gitCommit: resolved.gitCommit,
    generatedAt: resolved.generatedAt,
    limitations: DEFAULT_SCORECARD_LIMITATIONS,
    commandIdsByRow,
  };
  const scorecard = createBlankScorecard(scorecardOptions);
  const independentScorecard = createBlankScorecard(scorecardOptions);
  const checklist = createIndependentVerificationChecklist();
  const blankSubmission = createBlankIndependentSubmission();

  const localCommandIds = commands
    .filter((command) => command.layer === "on_machine_local_repeatability")
    .map((command) => command.id);
  const liveCommandIds = commands
    .filter((command) => command.layer === "live_model_external_qualification")
    .map((command) => command.id);
  const independentCommandIds = commands
    .filter((command) => command.layer === "independent_external_reproduction")
    .map((command) => command.id);

  const localPrerequisiteIds = prerequisites
    .filter((item) => item.layer === "on_machine_local_repeatability")
    .map((item) => item.id);
  const livePrerequisiteIds = prerequisites
    .filter((item) => item.layer === "live_model_external_qualification")
    .map((item) => item.id);
  const independentPrerequisiteIds = prerequisites
    .filter((item) => item.layer === "independent_external_reproduction")
    .map((item) => item.id);

  const body: Omit<ReplayKitManifest, "manifestSha256"> = {
    schema: REPLAY_KIT_SCHEMA,
    kitVersion: REPLAY_KIT_VERSION,
    cortexVersion: resolved.cortexVersion,
    gitCommit: resolved.gitCommit,
    generatedAt: resolved.generatedAt,
    separation: {
      localRepeatability:
        "On-machine local repeatability: disposable clean home, built tarballs and zero-key offline CPU gates on one machine.",
      liveQualification:
        "Live model / external dataset qualification: pinned model roles, expected dataset digests, exact bounded commands and matched B0/candidate conditions.",
      independentReproduction:
        "Independent external reproduction: third-party blank submission template and offline verification checklist; never pre-filled or simulated.",
      combinationRule:
        "Report local repeatability, live qualification and independent reproduction separately; a failure or unavailable track stays visible and no pass averages a failure away.",
      localIsNotIndependent: true,
    },
    layers: {
      onMachineLocalRepeatability: {
        id: "on_machine_local_repeatability",
        title: "On-machine local repeatability",
        establishes:
          "Clean-install repeatability in a disposable HOME with built tarballs and zero-key offline CPU gates, including deterministic unit, conformance, abstention and mock-ladder checks.",
        doesNotEstablish:
          "Live model quality, external dataset qualification, latency on another machine or independent external reproduction.",
        replayRoot: "$R",
        cleanHome: "$R/home",
        commandIds: localCommandIds,
        prerequisiteIds: localPrerequisiteIds,
        gates: [
          "typecheck, reproduce tests, cold offline rehearsal, full TypeScript and Python suites",
          "pack-and-smoke tarball build plus offline isolated npm install on Bun and Node",
          "quickstart-smoke --require in new homes and empty projects",
          "zero-key smoke profile and hermetic mock ladder (diagnostic only, noncanonical)",
        ],
      },
      liveModelExternalQualification: {
        id: "live_model_external_qualification",
        title: "Live model / external dataset qualification",
        establishes:
          "Qualification evidence only when existing canonical model roles, exact pinned datasets, matched budgets, same hardware for latency and the bounded commands run without fallback.",
        doesNotEstablish:
          "Independent external reproduction, zero-key CPU default performance or claims for tracks whose inputs or receipts are missing.",
        commandIds: liveCommandIds,
        prerequisiteIds: livePrerequisiteIds,
        datasetIds: datasets.map((dataset) => dataset.id),
        expectedMachine: {
          os: "linux",
          arch: "x86_64",
          cpuCount: 16,
          totalMemoryMb: 65_536,
          storage: "NVMe SSD",
          runtimes: ["Bun 1.2.x", "Node 22.x", "Python 3.11"],
        },
        missingInputRule:
          "A missing role, cache entry, dataset count, digest pin or degraded step marks the run degraded/partial (canonicalEligible: false) and keeps the affected rows unmeasured; fixtures never substitute for live inputs.",
      },
      independentExternalReproduction: {
        id: "independent_external_reproduction",
        title: "Independent external reproduction",
        establishes:
          "Outside replication on the submitter's own machine only after a third-party submission bundle passes verify-submission.ts with ok: true and zero leaks.",
        doesNotEstablish:
          "A second workspace on the same maintainer machine, a pre-filled template, a simulated independence claim or a fixture/mock run.",
        status: "unmeasured",
        submitted: false,
        independent: false,
        verified: false,
        submissionSchema: REPRODUCTION_SUBMISSION_SCHEMA,
        templatePath: REPRODUCTION_SUBMISSION_TEMPLATE_PATH,
        commandIds: independentCommandIds,
        prerequisiteIds: independentPrerequisiteIds,
        blankSubmission,
        verificationChecklist: checklist,
        scorecard: independentScorecard,
        boundaries: [
          "The blank template stays empty and unmeasured until an external submitter runs it and fills every field from their own receipts.",
          "Never pre-fill submitter identity, independence, results, discrepancies or failure log.",
          "A failed, divergent or partial run is published with its discrepancies and failure log rather than hidden.",
          "Submission files must contain zero private hostnames, URLs, IPv4 literals, bearer tokens, API keys, local home-directory paths or internal markers.",
        ],
      },
    },
    commands,
    prerequisites,
    datasets,
    ladderGate: {
      sameCandidateAllFloors: true,
      tierOrdering: "A < B < C < D on all-seven",
      maxSuiteDeclineAbsoluteVsB0: 0.01,
      positiveLowerPairedBounds: [
        "A all-seven delta versus B0",
        "D all-seven delta versus B0",
      ],
      preserved: [
        "published formulas",
        "k",
        "source sets",
        "denominators",
      ],
      noWeakeningC: true,
      zeroFailures: [
        "failed chunks",
        "dropped verified quotes",
        "provider errors",
        "silent fallbacks",
      ],
      graphCompleteRequired: true,
      separateCounts: ["skipped", "enriched", "failed"],
      skipRuleAudit:
        "audit every newly skipped item against the frozen skip rule; a bypassed hard document is a failure",
      accountingAlongsideCalls: [
        "input tokens",
        "output tokens",
        "retries",
        "index build time",
        "bytes",
      ],
      efficiencyRule:
        "a larger prompt that raises total ingestion cost cannot earn an efficiency win",
    },
    promotionRules: [
      "Require all applicable floors, a clean independent replay and the same tested bytes for a broad improvement claim.",
      "Report ladder, external retrieval, agent outcomes, cost and integrity independently.",
      "A failed or unavailable track stays visible.",
      "Keep unqualified changes experimental or out of the default path.",
      "Never trade scope, attribution, recall coverage or fresh evidence for a higher score.",
    ],
    statistics: {
      bootstrapSeed: BOOTSTRAP_SEED,
      bootstrapResamples: BOOTSTRAP_RESAMPLES,
      pairedClusterUnit: "independent repository/scenario",
      stratifiedBy: "task family",
      repeatStochasticArmsMinimum: 3,
      timeouts: "misses",
      missingRequiredIds: "incomplete",
      preserveFailedAttempts: true,
    },
    scorecard,
    limitations: [...DEFAULT_SCORECARD_LIMITATIONS],
  };
  const manifest: ReplayKitManifest = {
    ...body,
    manifestSha256: computeReplayKitDigest(body),
  };
  scanForPublicLeaks(canonicalJson(manifest), "replay kit manifest");
  return manifest;
}
