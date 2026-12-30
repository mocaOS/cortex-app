/**
 * Wave 110 Lane 5 — strict service capacity and hardware-boundary verifier
 * (`cortex/p110-capacity@1`).
 *
 * Pure/offline: recomputes nearest-rank p95 from raw per-request samples,
 * enforces distinct service-process identity, rejects fixture/harness RSS or
 * disabled/idle load, requires same-size/same-fixture comparisons, and always
 * declares the unmeasured 30-minute / 60k-160k / dedicated 352k hardware
 * tracks explicitly.
 */
import {
  VectorSlabAccountant,
  type VectorSlabStats,
} from "../../../packages/core/src/vector-slab-accountant.ts";

export const P110_CAPACITY_SCHEMA = "cortex/p110-capacity@1" as const;
export const P110_SERVICE_SIZES = ["10k", "60k"] as const;
export type P110ServiceSize = (typeof P110_SERVICE_SIZES)[number];

export const P110_LIMITS = {
  minStartsPerSize: 5,
  minTimedSamplesPerRun: 100,
  minDistinctQueries: 100,
  maxWarmP95Ms: 500,
  maxParentRatio: 1.1,
  maxChurnRatio: 1.25,
  maxBriefP95Ms: 100,
  maxSizeStabilityRatio: 1.25,
} as const;

export const P110_UNMEASURED_TRACK_IDS = [
  "sustained_30min_worker_1eps",
  "scale_60k_160k_six_start_service",
  "dedicated_352k_2048_6gib_hardware",
] as const;

export interface P110UnmeasuredTrackDeclaration {
  id: string;
  status: "unmeasured";
  requirement: string;
  thresholds: Record<string, number | string>;
  note: string;
}

export const P110_UNMEASURED_TRACKS: readonly P110UnmeasuredTrackDeclaration[] = [
  {
    id: "sustained_30min_worker_1eps",
    status: "unmeasured",
    requirement:
      "Real wall-clock 30-minute paced learning soak at 1 event/s (1,800 events) with a 30-second worker pause, mixed reads and zero lost writes.",
    thresholds: {
      durationMinutes: 30,
      eventsPerSecond: 1,
      pauseSeconds: 30,
      maxCommitToUsableP95Ms: 5000,
      maxBacklogDrainMs: 60000,
      maxTimedOutReads: 0,
    },
    note: "No real-time 30-minute wall-clock soak receipt on qualified service processes exists; logical-clock and fast-mode traces do not qualify.",
  },
  {
    id: "scale_60k_160k_six_start_service",
    status: "unmeasured",
    requirement:
      "Full 60,000 evidence / 160,000 belief service-size trace with at least five independent fresh service starts and >=100 distinct queries per start across the 0.1/1/10/50/100% eligibility sweep.",
    thresholds: {
      evidenceCount: 60000,
      beliefCount: 160000,
      minIndependentStarts: 5,
      minDistinctQueries: 100,
      maxWarmP95Ms: 500,
      maxParentRatio: 1.1,
      maxChurnRatio: 1.25,
      maxBriefP95Ms: 100,
    },
    note: "The local 10k/60k fixture rows are verifier controls only; no production 60k/160k five-start service trace exists in this snapshot.",
  },
  {
    id: "dedicated_352k_2048_6gib_hardware",
    status: "unmeasured",
    requirement:
      "Dedicated stress hardware for the 352,342 x 2,048-dimensional / 6 GiB hardware track: cold <= 10 s, warm p95 <= 500 ms, max /health < 2 s, no OOM and no unverified swap.",
    thresholds: {
      records: 352342,
      dimensions: 2048,
      memoryGiB: 6,
      maxColdSeconds: 10,
      maxWarmP95Ms: 500,
      maxHealthSeconds: 2,
    },
    note: "Dedicated 352,342 x 2,048 / 6 GiB stress hardware is unmeasured; do not run on shared local capacity or promote fixtures.",
  },
] as const;

export interface P110ProcessIdentity {
  pid: number;
  startTimeTicks: number | string;
  bootId: string;
  executablePath?: string;
}

export type P110RssSource = "service-process" | "fixture-process";

export interface P110TimedSampleSet {
  phase: "warm" | "clean" | "churn" | "parent-warm" | "brief";
  size: P110ServiceSize;
  fixtureDigest: string;
  samplesMs: number[];
  claimedP95Ms?: number;
  reportedP95Ms?: number;
  inferenceCalls?: number;
}

export interface P110FitClaimFields {
  fitClaim?: boolean;
  fastPreviewOk?: boolean;
  fitReasons?: readonly string[];
  pacedWindowContractMet?: boolean;
  pacedWindowMs?: number;
  requiredPacedWindowMs?: number;
}

export interface P110PostChurnCheck {
  targetId?: string;
  expectedState?: string;
  observedState?: string;
  passed?: boolean;
}

export interface P110PostChurnAudit {
  staleHitCount?: number;
  checks?: readonly P110PostChurnCheck[];
  cleanP95Ms?: number;
  postChurnP95Ms?: number;
  p95RatioVsClean?: number;
  ok?: boolean;
  passed?: boolean;
  maintenancePaused?: boolean;
}

export interface P110SlabEvidence {
  reservedSlabBytes?: number;
  maxSlabBytes?: number;
  expectedSlabBytes?: number;
  rows?: number;
  dimensions?: number;
  bytesPerElement?: number;
  coldPeakRssBytes?: number;
  warmPeakRssBytes?: number;
  reportedPeakRssBytes?: number;
  measuredPeakRssBytes?: number;
  accountant?: VectorSlabAccountant | VectorSlabStats | { peakReservedBytes?: number; capBytes?: number | null };
  slabAccountant?: VectorSlabAccountant | VectorSlabStats | { peakReservedBytes?: number; capBytes?: number | null };
}

export interface P110OfferedLoad {
  enabled: boolean;
  requests: number;
  distinctQueries: number;
  concurrency: number;
}

export interface P110ServiceRun {
  runId: string;
  size: P110ServiceSize;
  fixtureDigest: string;
  serviceProcess: P110ProcessIdentity;
  fixtureProcess: boolean;
  rssSource: P110RssSource;
  peakRssMb: number | null;
  loadEnabled: boolean;
  offeredLoad: P110OfferedLoad;
  warm: P110TimedSampleSet;
  clean: P110TimedSampleSet;
  churn: P110TimedSampleSet;
  brief?: P110TimedSampleSet;
  parent?: P110TimedSampleSet;
  lostWrites: number;
  restoreParity: boolean;
  timedOutMissing: number;
  warmupDiscarded?: number;
  reservedSlabBytes?: number;
  maxSlabBytes?: number;
  expectedSlabBytes?: number;
  slab?: P110SlabEvidence;
  fitClaim?: boolean;
  fastPreviewOk?: boolean;
  fitReasons?: readonly string[];
  pacedWindowContractMet?: boolean;
  pacedWindowMs?: number;
  requiredPacedWindowMs?: number;
  staleHitCount?: number;
  postChurnAudit?: P110PostChurnAudit;
}

export interface P110CapacityInput {
  runs: readonly P110ServiceRun[];
  claimComplete?: boolean;
}

export interface P110RecomputedP95 {
  runId: string;
  size: P110ServiceSize;
  warmP95Ms: number;
  cleanP95Ms: number;
  churnP95Ms: number;
  parentWarmP95Ms: number | null;
  briefP95Ms: number | null;
  warmParentRatio: number | null;
  churnCleanRatio: number;
}

export interface P110ServiceCapacityAudit {
  schema: typeof P110_CAPACITY_SCHEMA;
  ok: boolean;
  qualifyingRunIds: string[];
  qualifyingStartsBySize: Record<P110ServiceSize, number>;
  recomputed: P110RecomputedP95[];
  unmeasuredTracks: readonly P110UnmeasuredTrackDeclaration[];
  measuredTracks: string[];
  capacityClaimComplete: false;
  completeCapacityClaimEligible: false;
  errors: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Strict multiplicative ratio predicate: observed <= maxRatio * baseline with zero additive slack. */
export function exceedsStrictRatio(observed: number, baseline: number, maxRatio: number): boolean {
  if (
    typeof observed !== "number" || !Number.isFinite(observed) || observed < 0 ||
    typeof baseline !== "number" || !Number.isFinite(baseline) || baseline <= 0 ||
    typeof maxRatio !== "number" || !Number.isFinite(maxRatio) || maxRatio <= 0
  ) {
    return true;
  }
  return observed > maxRatio * baseline;
}

/** Separate honest fast-preview results from full-contract fit claims. */
export function validateFitClaimSeparation(fields: P110FitClaimFields, label: string): string[] {
  const errors: string[] = [];
  if (!isRecord(fields)) return errors;
  const rec = fields as Record<string, unknown>;
  const hasFitClaim = rec["fitClaim"] !== undefined;
  const hasFastPreview = rec["fastPreviewOk"] !== undefined;
  const hasFitReasons = rec["fitReasons"] !== undefined;
  const hasPacedContract = rec["pacedWindowContractMet"] !== undefined;
  const hasPacedWindow = rec["pacedWindowMs"] !== undefined;
  const hasRequiredPaced = rec["requiredPacedWindowMs"] !== undefined;
  if (!hasFitClaim && !hasFastPreview && !hasFitReasons && !hasPacedContract && !hasPacedWindow && !hasRequiredPaced) {
    return errors;
  }
  let fitClaim: boolean | undefined;
  let fastPreviewOk: boolean | undefined;
  if (hasFitClaim) {
    if (typeof rec["fitClaim"] !== "boolean") errors.push(`${label}: fitClaim must be a boolean`);
    else fitClaim = rec["fitClaim"] as boolean;
  }
  if (hasFastPreview) {
    if (typeof rec["fastPreviewOk"] !== "boolean") errors.push(`${label}: fastPreviewOk must be a boolean`);
    else fastPreviewOk = rec["fastPreviewOk"] as boolean;
  }
  let fitReasons: string[] = [];
  if (hasFitReasons) {
    if (!Array.isArray(rec["fitReasons"])) {
      errors.push(`${label}: fitReasons must be an array of non-empty strings`);
    } else {
      for (const entry of rec["fitReasons"] as unknown[]) {
        if (typeof entry !== "string" || entry.trim().length === 0) {
          errors.push(`${label}: fitReasons entries must be non-empty strings`);
        } else if (!fitReasons.includes(entry)) {
          fitReasons.push(entry);
        }
      }
    }
  }
  let pacedBelowContract = fitReasons.includes("paced_window_below_contract");
  if (hasPacedContract) {
    if (typeof rec["pacedWindowContractMet"] !== "boolean") {
      errors.push(`${label}: pacedWindowContractMet must be a boolean`);
    } else if (rec["pacedWindowContractMet"] === false) {
      pacedBelowContract = true;
    }
  }
  let pacedWindowMs: number | undefined;
  let requiredPacedWindowMs: number | undefined;
  if (hasPacedWindow) {
    if (typeof rec["pacedWindowMs"] !== "number" || !Number.isFinite(rec["pacedWindowMs"]) || (rec["pacedWindowMs"] as number) < 0) {
      errors.push(`${label}: pacedWindowMs must be finite and >= 0`);
    } else {
      pacedWindowMs = rec["pacedWindowMs"] as number;
    }
  }
  if (hasRequiredPaced) {
    if (typeof rec["requiredPacedWindowMs"] !== "number" || !Number.isFinite(rec["requiredPacedWindowMs"]) || (rec["requiredPacedWindowMs"] as number) <= 0) {
      errors.push(`${label}: requiredPacedWindowMs must be finite and > 0`);
    } else {
      requiredPacedWindowMs = rec["requiredPacedWindowMs"] as number;
    }
  }
  if (pacedWindowMs !== undefined && requiredPacedWindowMs !== undefined && pacedWindowMs < requiredPacedWindowMs) {
    pacedBelowContract = true;
  }
  if (pacedBelowContract) {
    if (fitClaim === true) errors.push(`${label}: fitClaim must be false when paced_window_below_contract`);
    else if (fitClaim === undefined && (hasFastPreview || hasPacedContract || hasPacedWindow)) {
      errors.push(`${label}: fitClaim must be explicitly false when paced_window_below_contract`);
    }
  }
  if (fitClaim === true) {
    if (fitReasons.length > 0) {
      errors.push(`${label}: fitClaim must be false when fitReasons are non-empty`);
    }
    if (fastPreviewOk === true) {
      errors.push(`${label}: fastPreviewOk and fitClaim overlap (fast preview cannot be a full fitClaim)`);
    }
  }
  if (fastPreviewOk === true) {
    if (fitReasons.length !== 1 || fitReasons[0] !== "paced_window_below_contract") {
      errors.push(`${label}: fastPreviewOk requires fitReasons to contain only paced_window_below_contract`);
    }
    if (fitClaim !== false) {
      errors.push(`${label}: fastPreviewOk requires fitClaim === false`);
    }
  }
  return [...new Set(errors)];
}

/** Validate post-churn freshness audit: non-zero stale hits and tautological empty checks fail. */
export function validatePostChurnAudit(audit: P110PostChurnAudit, label: string): string[] {
  const errors: string[] = [];
  if (!isRecord(audit)) return [`${label}: post-churn audit must be an object`];
  const staleRaw = audit.staleHitCount;
  let declaredStale: number | undefined;
  if (staleRaw !== undefined) {
    if (typeof staleRaw !== "number" || !Number.isFinite(staleRaw) || !Number.isInteger(staleRaw) || staleRaw < 0) {
      errors.push(`${label}: staleHitCount must be a finite non-negative integer`);
    } else {
      declaredStale = staleRaw;
      if (staleRaw > 0) errors.push(`${label}: staleHitCount ${staleRaw} > 0 (stale hits after churn)`);
    }
  }
  let computedStale: number | undefined;
  const rawChecks = audit.checks;
  if (rawChecks !== undefined) {
    if (!Array.isArray(rawChecks) || rawChecks.length === 0) {
      errors.push(`${label}: tautological post-churn audit: checks is empty`);
    } else {
      computedStale = 0;
      for (let i = 0; i < rawChecks.length; i += 1) {
        const check = rawChecks[i];
        if (!isRecord(check)) {
          errors.push(`${label}: post-churn check[${i}] must be an object`);
          computedStale += 1;
          continue;
        }
        const expected = check["expectedState"];
        const observed = check["observedState"];
        if (typeof expected !== "string" || expected.trim().length === 0 || typeof observed !== "string" || observed.trim().length === 0) {
          errors.push(`${label}: post-churn check[${i}] requires non-empty expectedState and observedState`);
          computedStale += 1;
          continue;
        }
        if (observed !== expected || check["passed"] === false) {
          computedStale += 1;
        }
      }
      if (computedStale > 0) {
        errors.push(`${label}: staleHitCount ${computedStale} > 0 (stale hits after churn)`);
      }
      if (declaredStale !== undefined && declaredStale !== computedStale) {
        errors.push(`${label}: declared staleHitCount ${declaredStale} != computed ${computedStale}`);
      }
    }
  } else if (declaredStale === undefined) {
    errors.push(`${label}: tautological post-churn audit: missing checks and staleHitCount`);
  }
  const cleanPresent = audit.cleanP95Ms !== undefined;
  const churnPresent = audit.postChurnP95Ms !== undefined;
  if (cleanPresent || churnPresent) {
    const clean = audit.cleanP95Ms;
    const post = audit.postChurnP95Ms;
    if (typeof clean !== "number" || !Number.isFinite(clean) || clean <= 0) {
      errors.push(`${label}: cleanP95Ms must be finite and > 0`);
    }
    if (typeof post !== "number" || !Number.isFinite(post) || post < 0) {
      errors.push(`${label}: postChurnP95Ms must be finite and >= 0`);
    }
    if (typeof clean === "number" && typeof post === "number" && Number.isFinite(clean) && Number.isFinite(post)) {
      if (exceedsStrictRatio(post, clean, P110_LIMITS.maxChurnRatio)) {
        errors.push(`${label}: churn p95 ${String(post)} exceeds strict ${P110_LIMITS.maxChurnRatio}x clean p95 ${String(clean)} (no +10ms tolerance)`);
      }
      if (audit.p95RatioVsClean !== undefined) {
        if (typeof audit.p95RatioVsClean !== "number" || !Number.isFinite(audit.p95RatioVsClean) || audit.p95RatioVsClean < 0) {
          errors.push(`${label}: p95RatioVsClean must be finite and >= 0`);
        } else if (Math.abs(audit.p95RatioVsClean - post / clean) > 1e-6) {
          errors.push(`${label}: p95RatioVsClean ${String(audit.p95RatioVsClean)} != recomputed ${String(post / clean)}`);
        }
      }
    }
  } else if (audit.p95RatioVsClean !== undefined) {
    errors.push(`${label}: p95RatioVsClean requires cleanP95Ms and postChurnP95Ms`);
  }
  if ((audit.ok === true || audit.passed === true) && errors.length > 0) {
    errors.push(`${label}: ok true contradicts post-churn audit`);
  }
  if (audit.maintenancePaused === true && declaredStale !== undefined && declaredStale > 0) {
    errors.push(`${label}: stale hits recorded during paused maintenance`);
  }
  return [...new Set(errors)];
}

function positiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value > 0;
}

/** Enforce slab reservation formula, peak reconciliation and VectorSlabAccountant peak <= cap. */
export function validateSlabPeakAccounting(
  input: {
    slab?: P110SlabEvidence;
    reservedSlabBytes?: number;
    measuredPeakBytes?: number;
    maxAllowedBytes?: number;
    peakRssMb?: number;
  },
  label: string,
): string[] {
  const errors: string[] = [];
  if (!isRecord(input)) return errors;
  const slab = isRecord(input.slab) ? input.slab : {};
  const accountKeys = [
    "reservedSlabBytes", "maxSlabBytes", "expectedSlabBytes", "rows", "dimensions",
    "bytesPerElement", "coldPeakRssBytes", "warmPeakRssBytes", "reportedPeakRssBytes",
    "measuredPeakRssBytes",
  ] as const;
  const anySlabField =
    accountKeys.some((key) => slab[key] !== undefined) ||
    input.reservedSlabBytes !== undefined ||
    slab.accountant !== undefined ||
    slab.slabAccountant !== undefined;
  if (!anySlabField) return errors;
  const declaredTop = input.reservedSlabBytes;
  const declaredSlab = slab.reservedSlabBytes;
  if (declaredTop !== undefined && declaredSlab !== undefined && declaredTop !== declaredSlab) {
    errors.push(`${label}: conflicting reservedSlabBytes declarations`);
  }
  const reserved = declaredTop ?? declaredSlab;
  if (!positiveInt(reserved)) {
    errors.push(`${label}: reservedSlabBytes must be a finite positive integer when slab accounting is present`);
    return [...new Set(errors)];
  }
  const maxSlab = slab.maxSlabBytes ?? input.maxAllowedBytes;
  if (slab.maxSlabBytes !== undefined && !positiveInt(slab.maxSlabBytes)) {
    errors.push(`${label}: maxSlabBytes must be a finite positive integer`);
  }
  if (maxSlab !== undefined && positiveInt(maxSlab) && reserved > maxSlab) {
    errors.push(`${label}: reservedSlabBytes ${reserved} exceeds maxSlabBytes/maxRss limit ${maxSlab}`);
  }
  if (slab.expectedSlabBytes !== undefined) {
    if (!positiveInt(slab.expectedSlabBytes)) errors.push(`${label}: expectedSlabBytes must be a finite positive integer`);
    else if (slab.expectedSlabBytes !== reserved) errors.push(`${label}: expectedSlabBytes ${slab.expectedSlabBytes} != reservedSlabBytes ${reserved}`);
  }
  const formulaParts = [slab.rows, slab.dimensions, slab.bytesPerElement];
  const anyFormula = formulaParts.some((part) => part !== undefined);
  if (anyFormula) {
    if (!positiveInt(slab.rows) || !positiveInt(slab.dimensions) || !positiveInt(slab.bytesPerElement)) {
      errors.push(`${label}: slab formula requires finite positive integer rows/dimensions/bytesPerElement`);
    } else {
      const product = slab.rows * slab.dimensions * slab.bytesPerElement;
      if (!Number.isSafeInteger(product)) errors.push(`${label}: slab formula product overflows safe integer`);
      else if (product !== reserved) errors.push(`${label}: slab formula ${slab.rows}*${slab.dimensions}*${slab.bytesPerElement}=${product} != reservedSlabBytes ${reserved}`);
      if (slab.expectedSlabBytes !== undefined && product !== slab.expectedSlabBytes) {
        errors.push(`${label}: slab formula product ${product} != expectedSlabBytes ${String(slab.expectedSlabBytes)}`);
      }
    }
  }
  const measuredPeak =
    input.measuredPeakBytes !== undefined
      ? input.measuredPeakBytes
      : typeof input.peakRssMb === "number" && Number.isFinite(input.peakRssMb) && input.peakRssMb > 0
        ? Math.floor(input.peakRssMb * 1024 * 1024)
        : undefined;
  if (measuredPeak !== undefined && (!Number.isFinite(measuredPeak) || measuredPeak <= 0)) {
    errors.push(`${label}: measured peak bytes must be finite and > 0`);
  }
  const cold = slab.coldPeakRssBytes;
  const warm = slab.warmPeakRssBytes;
  for (const [name, value] of [["coldPeakRssBytes", cold], ["warmPeakRssBytes", warm]] as const) {
    if (value !== undefined && !positiveInt(value)) errors.push(`${label}: ${name} must be a finite positive integer`);
  }
  const slabInclusivePeak = Math.max(
    typeof cold === "number" && Number.isFinite(cold) ? cold : 0,
    typeof warm === "number" && Number.isFinite(warm) ? warm : 0,
  );
  if (slabInclusivePeak > 0 && slabInclusivePeak < reserved) {
    errors.push(`${label}: slab-inclusive peak ${slabInclusivePeak} is below reservedSlabBytes ${reserved}`);
  }
  if (measuredPeak !== undefined && Number.isFinite(measuredPeak)) {
    if (measuredPeak < reserved) errors.push(`${label}: measured peak ${measuredPeak} below reservedSlabBytes ${reserved}`);
    if (slabInclusivePeak > 0 && measuredPeak < slabInclusivePeak) {
      errors.push(`${label}: measured peak ${measuredPeak} below slab-inclusive peak ${slabInclusivePeak}`);
    }
    for (const [name, value] of [
      ["reportedPeakRssBytes", slab.reportedPeakRssBytes],
      ["measuredPeakRssBytes", slab.measuredPeakRssBytes],
    ] as const) {
      if (value === undefined) continue;
      if (!positiveInt(value)) {
        errors.push(`${label}: ${name} must be a finite positive integer`);
      } else {
        if (Math.abs(value - measuredPeak) > 1) {
          errors.push(`${label}: ${name} ${value} does not match measured peak ${measuredPeak}`);
        }
        if (value < reserved) errors.push(`${label}: ${name} ${value} below reservedSlabBytes ${reserved}`);
      }
    }
  }
  for (const [name, candidate] of [
    ["accountant", slab.accountant],
    ["slabAccountant", slab.slabAccountant],
  ] as const) {
    if (candidate === undefined) continue;
    let stats: VectorSlabStats | null = null;
    if (candidate instanceof VectorSlabAccountant) {
      stats = candidate.snapshot();
    } else if (isRecord(candidate)) {
      stats = candidate as unknown as VectorSlabStats;
    }
    if (stats === null) {
      errors.push(`${label}: ${name} must be a VectorSlabAccountant or stats record`);
      continue;
    }
    const peak = stats.peakReservedBytes;
    const cap = stats.capBytes;
    if (typeof peak !== "number" || !Number.isFinite(peak) || peak < 0) {
      errors.push(`${label}: ${name} peakReservedBytes invalid`);
    } else if (cap !== null && cap !== undefined && typeof cap === "number" && Number.isFinite(cap)) {
      if (peak > cap) errors.push(`${label}: VectorSlabAccountant peak ${peak} exceeds cap ${cap}`);
    } else if (cap === null) {
      // Uncapped accountant is allowed only if peak is still within declared reservation cap.
      if (maxSlab !== undefined && positiveInt(maxSlab) && peak > maxSlab) {
        errors.push(`${label}: VectorSlabAccountant peak ${peak} exceeds maxSlabBytes ${maxSlab}`);
      }
    }
    if (typeof cap === "number" && Number.isFinite(cap) && cap >= 0 && peak <= cap && reserved > cap) {
      errors.push(`${label}: reservedSlabBytes ${reserved} exceeds accountant cap ${cap}`);
    }
  }
  return [...new Set(errors)];
}

export function recomputeP95Ms(samplesMs: readonly number[]): number {
  if (!Array.isArray(samplesMs) || samplesMs.length === 0) {
    throw new Error("p95 requires a non-empty raw sample array");
  }
  for (let index = 0; index < samplesMs.length; index += 1) {
    const value = samplesMs[index];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`p95 sample[${index}] must be finite and >= 0`);
    }
  }
  const sorted = [...samplesMs].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  const value = sorted[index];
  if (value === undefined) throw new Error("p95 sorted index out of range");
  return value;
}

export function processIdentityKey(identity: P110ProcessIdentity): string {
  if (!isRecord(identity)) throw new Error("process identity must be an object");
  const pid = identity.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    throw new Error("process identity pid must be a positive integer");
  }
  const startTimeTicks = identity.startTimeTicks;
  if (typeof startTimeTicks === "number") {
    if (!Number.isInteger(startTimeTicks) || startTimeTicks <= 0) {
      throw new Error("process identity startTimeTicks must be a positive integer");
    }
  } else if (typeof startTimeTicks === "string") {
    if (startTimeTicks.trim().length === 0) {
      throw new Error("process identity startTimeTicks must be non-empty");
    }
  } else {
    throw new Error("process identity startTimeTicks must be a positive integer or non-empty string");
  }
  const bootId = identity.bootId;
  if (!isNonEmptyString(bootId)) {
    throw new Error("process identity bootId must be a non-empty string");
  }
  return `${bootId.trim()}:${pid}:${String(startTimeTicks).trim()}`;
}

export function verifySameSizeComparison(
  candidate: P110TimedSampleSet,
  baseline: P110TimedSampleSet,
  label: string,
): string[] {
  const errors: string[] = [];
  if (!isRecord(candidate) || !isRecord(baseline)) {
    return [`${label}: timed sample sets must be objects`];
  }
  const prefix = label.length > 0 ? `${label}: ` : "";
  if (!isNonEmptyString(candidate.fixtureDigest) || !isNonEmptyString(baseline.fixtureDigest)) {
    errors.push(`${prefix}fixtureDigest missing for same-size comparison`);
  } else if (candidate.fixtureDigest !== baseline.fixtureDigest) {
    errors.push(
      `${prefix}fixtureDigest mismatch (${candidate.fixtureDigest} vs ${baseline.fixtureDigest})`,
    );
  }
  if (candidate.size !== baseline.size) {
    errors.push(
      `${prefix}cross-size comparison rejected: candidate ${String(candidate.size)} vs baseline ${String(baseline.size)} (mismatched corpus size)`,
    );
  }
  for (const [name, set] of [
    ["candidate", candidate],
    ["baseline", baseline],
  ] as const) {
    if (set.size !== "10k" && set.size !== "60k") {
      errors.push(`${prefix}${name} size ${String(set.size)} unsupported`);
    }
  }
  return errors;
}

function validateTimedSet(
  raw: unknown,
  label: string,
  expectedPhase: P110TimedSampleSet["phase"],
  runSize: P110ServiceSize,
  runFixtureDigest: string,
  errors: string[],
): { p95: number | null; samples: number[] } {
  if (!isRecord(raw)) {
    errors.push(`${label}: timed sample set missing`);
    return { p95: null, samples: [] };
  }
  if (raw["phase"] !== expectedPhase) {
    errors.push(`${label}: phase must be ${expectedPhase}, got ${String(raw["phase"])}`);
  }
  if (raw["size"] !== runSize) {
    errors.push(
      `${label}: cross-size comparison rejected (sample size ${String(raw["size"])} != run size ${runSize})`,
    );
  }
  if (raw["fixtureDigest"] !== runFixtureDigest) {
    errors.push(
      `${label}: fixtureDigest mismatch (${String(raw["fixtureDigest"])} != ${runFixtureDigest})`,
    );
  }
  const samplesRaw = raw["samplesMs"];
  if (!Array.isArray(samplesRaw) || samplesRaw.length < P110_LIMITS.minTimedSamplesPerRun) {
    errors.push(
      `${label}: requires >= ${P110_LIMITS.minTimedSamplesPerRun} raw timing samples, got ${Array.isArray(samplesRaw) ? samplesRaw.length : 0}`,
    );
    return { p95: null, samples: [] };
  }
  let p95: number | null = null;
  try {
    p95 = recomputeP95Ms(samplesRaw as number[]);
  } catch (error) {
    errors.push(`${label}: invalid raw samples (${error instanceof Error ? error.message : String(error)})`);
  }
  const claimed = raw["claimedP95Ms"];
  if (claimed !== undefined) {
    if (typeof claimed !== "number" || !Number.isFinite(claimed)) {
      errors.push(`${label}: claimedP95Ms is invalid`);
    } else if (p95 !== null && Math.abs(claimed - p95) > 1e-6) {
      errors.push(
        `${label}: claimed p95 ${String(claimed)} differs from recomputed raw-sample p95 ${String(p95)}`,
      );
    }
  }
  const reported = raw["reportedP95Ms"];
  if (reported !== undefined) {
    if (typeof reported !== "number" || !Number.isFinite(reported)) {
      errors.push(`${label}: reported p95 is invalid`);
    } else if (p95 !== null && Math.abs(reported - p95) > 1e-6) {
      errors.push(
        `${label}: reported p95 ${String(reported)} differs from recomputed raw-sample p95 ${String(p95)}`,
      );
    }
    if (typeof claimed === "number" && typeof reported === "number" && Math.abs(claimed - reported) > 1e-6) {
      errors.push(`${label}: claimedP95Ms ${String(claimed)} and reportedP95Ms ${String(reported)} disagree`);
    }
  }
  return { p95, samples: samplesRaw as number[] };
}

export function verifyServiceCapacity(input: P110CapacityInput): P110ServiceCapacityAudit {
  const errors: string[] = [];
  const qualifyingRunIds: string[] = [];
  const qualifyingStartsBySize: Record<P110ServiceSize, number> = { "10k": 0, "60k": 0 };
  const recomputed: P110RecomputedP95[] = [];
  if (input === null || typeof input !== "object" || Array.isArray(input) || !Array.isArray((input as P110CapacityInput).runs)) {
    return {
      schema: P110_CAPACITY_SCHEMA,
      ok: false,
      qualifyingRunIds,
      qualifyingStartsBySize,
      recomputed,
      unmeasuredTracks: P110_UNMEASURED_TRACKS,
      measuredTracks: [],
      capacityClaimComplete: false,
      completeCapacityClaimEligible: false,
      errors: ["capacity input runs must be an array"],
    };
  }
  if (input.claimComplete === true) {
    errors.push(
      "claimComplete rejected: capacity claim cannot be complete while 30min/60k/352k hardware tracks are unmeasured",
    );
  }
  const seenRunIds = new Set<string>();
  const seenIdentityKeys = new Set<string>();
  const qualifyingBySize = new Map<P110ServiceSize, P110RecomputedP95[]>();
  qualifyingBySize.set("10k", []);
  qualifyingBySize.set("60k", []);

  const inputRuns = (input as P110CapacityInput).runs;
  for (let index = 0; index < inputRuns.length; index += 1) {
    const rawRun: unknown = inputRuns[index];
    const runErrors: string[] = [];
    if (rawRun === null || typeof rawRun !== "object" || Array.isArray(rawRun)) {
      errors.push(`run[${index}]: missing run record`);
      continue;
    }
    const run = rawRun as P110ServiceRun;
    const runId = isNonEmptyString(run.runId) ? run.runId.trim() : "";
    const label = runId.length > 0 ? runId : `run[${index}]`;
    if (runId.length === 0) runErrors.push("missing runId");
    else if (seenRunIds.has(runId)) runErrors.push("duplicate runId (starts not independent)");
    else seenRunIds.add(runId);
    const size = run.size;
    if (size !== "10k" && size !== "60k") {
      runErrors.push(`unsupported size ${String(size)}`);
    }
    const fixtureDigest = isNonEmptyString(run.fixtureDigest) ? run.fixtureDigest : "";
    if (fixtureDigest.length === 0) runErrors.push("fixtureDigest missing");
    let identityKey: string | null = null;
    try {
      identityKey = processIdentityKey(run.serviceProcess);
      if (seenIdentityKeys.has(identityKey)) {
        runErrors.push(`duplicate service process identity ${identityKey} (non-independent start)`);
      } else {
        seenIdentityKeys.add(identityKey);
      }
    } catch (error) {
      runErrors.push(error instanceof Error ? error.message : String(error));
    }
    if (run.fixtureProcess !== false) {
      runErrors.push("fixtureProcess run rejected");
    }
    if (run.rssSource !== "service-process") {
      runErrors.push(`fixture-process RSS rejected (rssSource=${String(run.rssSource)})`);
    }
    if (typeof run.peakRssMb !== "number" || !Number.isFinite(run.peakRssMb) || run.peakRssMb <= 0) {
      runErrors.push("peakRssMb must be finite and > 0");
    } else if (
      typeof run.reservedSlabBytes === "number" &&
      Number.isFinite(run.reservedSlabBytes) &&
      run.reservedSlabBytes > 0 &&
      run.peakRssMb * 1024 * 1024 < run.reservedSlabBytes
    ) {
      runErrors.push("peakRssMb below reserved slab reservation");
    }
    if (run.loadEnabled !== true) {
      runErrors.push("disabled-load run rejected: loadEnabled is not true");
    }
    const offered = run.offeredLoad;
    if (offered === null || typeof offered !== "object" || Array.isArray(offered)) {
      runErrors.push("offeredLoad missing");
    } else {
      if (offered.enabled !== true) runErrors.push("disabled-load run rejected: offeredLoad.enabled is false");
      if (
        !Number.isInteger(offered.requests) ||
        offered.requests < P110_LIMITS.minTimedSamplesPerRun
      ) {
        runErrors.push("offeredLoad.requests must be >= 100");
      }
      if (
        !Number.isInteger(offered.distinctQueries) ||
        offered.distinctQueries < P110_LIMITS.minDistinctQueries
      ) {
        runErrors.push("offeredLoad.distinctQueries must be >= 100");
      }
      if (!Number.isInteger(offered.concurrency) || offered.concurrency < 1) {
        runErrors.push("offeredLoad.concurrency must be >= 1");
      }
    }
    if (
      !Number.isInteger(run.timedOutMissing) ||
      run.timedOutMissing < 0
    ) {
      runErrors.push("timedOutMissing must be a non-negative integer");
    } else if (run.timedOutMissing > 0) {
      runErrors.push(`timedOutMissing ${run.timedOutMissing} blocks fit claim (timeouts counted, not fabricated)`);
    }
    if (run.lostWrites !== 0) {
      runErrors.push(`lostWrites must be 0, got ${String(run.lostWrites)}`);
    }
    if (run.restoreParity !== true) {
      runErrors.push("restoreParity must be true (100% surviving-set parity)");
    }

    const warm = validateTimedSet(run.warm, `${label}.warm`, "warm", size as P110ServiceSize, fixtureDigest, runErrors);
    const clean = validateTimedSet(run.clean, `${label}.clean`, "clean", size as P110ServiceSize, fixtureDigest, runErrors);
    const churn = validateTimedSet(run.churn, `${label}.churn`, "churn", size as P110ServiceSize, fixtureDigest, runErrors);
    const brief = validateTimedSet(run.brief, `${label}.brief`, "brief", size as P110ServiceSize, fixtureDigest, runErrors);
    const parent = validateTimedSet(run.parent, `${label}.parent`, "parent-warm", size as P110ServiceSize, fixtureDigest, runErrors);
    if (isRecord(run.brief) && run.brief.inferenceCalls !== undefined && run.brief.inferenceCalls !== 0) {
      runErrors.push(`${label}.brief: inferenceCalls must be 0 (zero inference)`);
    }
    if (offered !== null && typeof offered === "object" && Number.isInteger(offered.requests)) {
      if (warm.samples.length + run.timedOutMissing !== offered.requests) {
        runErrors.push(
          `${label}: attempted accounting mismatch (warm samples ${warm.samples.length} + timedOutMissing ${String(run.timedOutMissing)} != offered requests ${String(offered.requests)})`,
        );
      }
    }
    if (isRecord(run.warm) && isRecord(run.clean)) {
      for (const cmpErr of verifySameSizeComparison(
        run.churn,
        run.clean,
        `${label}.churn-vs-clean`,
      )) {
        runErrors.push(cmpErr);
      }
      for (const cmpErr of verifySameSizeComparison(
        run.warm,
        run.parent ?? run.warm,
        `${label}.candidate-vs-parent`,
      )) {
        runErrors.push(cmpErr);
      }
    }

    const warmP95 = warm.p95;
    const cleanP95 = clean.p95;
    const churnP95 = churn.p95;
    const briefP95 = brief.p95;
    const parentP95 = parent.p95;
    let warmParentRatio: number | null = null;
    let churnCleanRatio: number | null = null;
    if (warmP95 !== null && parentP95 !== null) {
      if (parentP95 <= 0) {
        runErrors.push(`${label}: frozen parent warm p95 must be > 0 (zero parent p95 rejected)`);
      } else {
        warmParentRatio = warmP95 / parentP95;
        if (!Number.isFinite(warmParentRatio) || exceedsStrictRatio(warmP95, parentP95, P110_LIMITS.maxParentRatio)) {
          runErrors.push(
            `${label}: warm p95 / frozen-parent p95 ratio ${String(warmParentRatio)} exceeds ${P110_LIMITS.maxParentRatio}`,
          );
        }
      }
    } else if (warmP95 !== null && parentP95 === null) {
      runErrors.push(`${label}: frozen parent warm p95 baseline missing`);
    }
    if (warmP95 !== null && warmP95 > P110_LIMITS.maxWarmP95Ms) {
      runErrors.push(`${label}: warm p95 ${String(warmP95)}ms exceeds ${P110_LIMITS.maxWarmP95Ms}ms`);
    }
    if (warmP95 !== null && warmP95 <= 0) {
      runErrors.push(`${label}: warm p95 must be > 0`);
    }
    if (cleanP95 !== null && cleanP95 <= 0) {
      runErrors.push(`${label}: clean p95 must be > 0 for churn ratio`);
    } else if (cleanP95 !== null && churnP95 !== null) {
      churnCleanRatio = churnP95 / cleanP95;
      if (!Number.isFinite(churnCleanRatio) || exceedsStrictRatio(churnP95, cleanP95, P110_LIMITS.maxChurnRatio)) {
        runErrors.push(
          `${label}: churn p95 ${String(churnP95)} exceeds ${P110_LIMITS.maxChurnRatio}x clean p95 ${String(cleanP95)}`,
        );
      }
    }
    if (briefP95 !== null && briefP95 > P110_LIMITS.maxBriefP95Ms) {
      runErrors.push(`${label}: brief p95 ${String(briefP95)}ms exceeds ${P110_LIMITS.maxBriefP95Ms}ms`);
    }
    // Fit-claim separation: fast preview may never be presented as a full-contract fit claim.
    for (const fitError of validateFitClaimSeparation(run as P110FitClaimFields, label)) {
      runErrors.push(fitError);
    }
    if (run.fitClaim === true && run.fastPreviewOk === true) {
      runErrors.push(`${label}: fitClaim and fastPreviewOk overlap`);
    }
    // Post-churn audit (stale hits / empty tautological checks).
    if (run.postChurnAudit !== undefined) {
      for (const auditError of validatePostChurnAudit(run.postChurnAudit, `${label}.postChurnAudit`)) {
        runErrors.push(auditError);
      }
    }
    if (run.staleHitCount !== undefined) {
      if (!Number.isInteger(run.staleHitCount) || run.staleHitCount < 0) {
        runErrors.push(`${label}: staleHitCount must be a finite non-negative integer`);
      } else if (run.staleHitCount > 0) {
        runErrors.push(`${label}: staleHitCount ${run.staleHitCount} > 0 (stale hits after churn)`);
      }
    }
    // Slab peak accounting (VectorSlabAccountant peak <= cap, formula/peak reconciliation).
    const runSlab: P110SlabEvidence = {
      ...(isRecord(run.slab) ? run.slab : {}),
      ...(run.maxSlabBytes !== undefined && !isRecord(run.slab) || (isRecord(run.slab) && run.slab.maxSlabBytes === undefined)
        ? (run.maxSlabBytes !== undefined ? { maxSlabBytes: run.maxSlabBytes } : {})
        : {}),
      ...(run.expectedSlabBytes !== undefined && (!isRecord(run.slab) || run.slab.expectedSlabBytes === undefined)
        ? { expectedSlabBytes: run.expectedSlabBytes }
        : {}),
    };
    if (
      typeof run.peakRssMb === "number" && Number.isFinite(run.peakRssMb) && run.peakRssMb > 0 &&
      run.reservedSlabBytes !== undefined && run.reservedSlabBytes > 0 &&
      run.peakRssMb * 1024 * 1024 < run.reservedSlabBytes
    ) {
      // Preserve exact legacy message already pushed above.
    }
    for (const slabError of validateSlabPeakAccounting(
      {
        slab: runSlab,
        reservedSlabBytes: run.reservedSlabBytes,
        peakRssMb: typeof run.peakRssMb === "number" ? run.peakRssMb : undefined,
        measuredPeakBytes:
          typeof run.peakRssMb === "number" && Number.isFinite(run.peakRssMb) && run.peakRssMb > 0
            ? Math.floor(run.peakRssMb * 1024 * 1024)
            : undefined,
      },
      label,
    )) {
      if (!runErrors.includes(slabError)) runErrors.push(slabError);
    }

    for (const message of runErrors) errors.push(`${label}: ${message}`);
    if (runErrors.length === 0 && warmP95 !== null && cleanP95 !== null && churnP95 !== null && churnCleanRatio !== null) {
      const entry: P110RecomputedP95 = {
        runId,
        size: size as P110ServiceSize,
        warmP95Ms: warmP95,
        cleanP95Ms: cleanP95,
        churnP95Ms: churnP95,
        parentWarmP95Ms: parentP95,
        briefP95Ms: briefP95,
        warmParentRatio,
        churnCleanRatio,
      };
      recomputed.push(entry);
      qualifyingRunIds.push(runId);
      const bucket = qualifyingBySize.get(size as P110ServiceSize);
      if (bucket) bucket.push(entry);
      if (size === "10k" || size === "60k") qualifyingStartsBySize[size] += 1;
    } else if (identityKey === null) {
      // identity error already recorded
    }
  }

  for (const size of P110_SERVICE_SIZES) {
    const bucket = qualifyingBySize.get(size) ?? [];
    if (bucket.length < P110_LIMITS.minStartsPerSize) {
      errors.push(
        `size ${size}: requires >= ${P110_LIMITS.minStartsPerSize} qualifying independent service-process starts, got ${bucket.length}`,
      );
    }
    if (bucket.length > 0) {
      const warmValues = bucket.map((entry) => entry.warmP95Ms);
      const minWarm = Math.min(...warmValues);
      const maxWarm = Math.max(...warmValues);
      if (exceedsStrictRatio(maxWarm, minWarm, P110_LIMITS.maxSizeStabilityRatio)) {
        errors.push(
          `size ${size}: warm p95 max/min ratio ${String(minWarm <= 0 ? Infinity : maxWarm / minWarm)} exceeds ${P110_LIMITS.maxSizeStabilityRatio}`,
        );
      }
    }
  }

  const ok = errors.length === 0;
  return {
    schema: P110_CAPACITY_SCHEMA,
    ok,
    qualifyingRunIds,
    qualifyingStartsBySize,
    recomputed,
    unmeasuredTracks: P110_UNMEASURED_TRACKS,
    measuredTracks: ["local_service_10k", "local_service_60k"],
    capacityClaimComplete: false,
    completeCapacityClaimEligible: false,
    errors: [...new Set(errors)],
  };
}

// ---------------------------------------------------------------------------
// Single-evidence stress/hardware boundary evaluator (p110-29 counterexamples).
// ---------------------------------------------------------------------------

export interface P110CapacityEvidence {
  schema?: string;
  claimedQualification?: string;
  qualificationClaim?: string;
  loadEnabled?: boolean;
  idle?: boolean;
  corpusSize?: string;
  targetCorpusSize?: string;
  observedCorpusSize?: string;
  reportedPeakRss?: { pid?: number; bytes?: number };
  reportedP95Ms?: number;
  rawTimingsMs?: number[];
  fitClaim?: boolean;
  fastPreviewOk?: boolean;
  fitReasons?: readonly string[];
  pacedWindowContractMet?: boolean;
  pacedWindowMs?: number;
  requiredPacedWindowMs?: number;
  paced?: P110FitClaimFields;
  pacedMetrics?: P110FitClaimFields;
  staleHitCount?: number;
  postChurnAudit?: P110PostChurnAudit;
  churnAudit?: P110PostChurnAudit;
  reservedSlabBytes?: number;
  maxSlabBytes?: number;
  expectedSlabBytes?: number;
  slab?: P110SlabEvidence;
  workload?: {
    mode?: string;
    loadEnabled?: boolean;
    idle?: boolean;
    requestsCompleted?: number;
    warmupRequests?: number;
    requestedCorpusSize?: string;
    observedCorpusSize?: string;
    recordsLoaded?: number;
  };
  processes?: { servicePid?: number; fixturePid?: number; harnessPid?: number };
  rss?: {
    servicePid?: number;
    fixturePid?: number;
    limitBytes?: number;
    reportedPeak?: { pid?: number; bytes?: number };
    measuredPeak?: { pid?: number; bytes?: number };
    samples?: Array<{ pid?: number; phase?: string; rssBytes?: number; timestampMs?: number }>;
    reservedSlabBytes?: number;
    slab?: P110SlabEvidence;
  };
  latency?: {
    limitMs?: number;
    rawTimingsMs?: number[];
    reportedP95Ms?: number;
    requestsTimed?: number;
  };
  limits?: {
    maxPeakRssBytes?: number;
    maxP95Ms?: number;
    requiredCorpusSize?: string;
    requiredRecords?: number;
    requireLoadEnabled?: boolean;
    maxSlabBytes?: number;
  };
}

export interface P110CapacityVerdict {
  schema: typeof P110_CAPACITY_SCHEMA;
  qualified: boolean;
  passed: boolean;
  admitted: boolean;
  accepted: boolean;
  reasons: string[];
  errors: string[];
  metrics: {
    peakRssBytes: number | null;
    peakRssPid: number | null;
    p95Ms: number | null;
    corpusSize: string | null;
    recordsLoaded: number | null;
  };
}

export function evaluateP110Capacity(evidence: P110CapacityEvidence): P110CapacityVerdict {
  const reasons: string[] = [];
  if (!isRecord(evidence)) {
    return {
      schema: P110_CAPACITY_SCHEMA,
      qualified: false,
      passed: false,
      admitted: false,
      accepted: false,
      reasons: ["capacitance evidence missing or malformed"],
      errors: ["capacitance evidence missing or malformed"],
      metrics: { peakRssBytes: null, peakRssPid: null, p95Ms: null, corpusSize: null, recordsLoaded: null },
    };
  }
  if (evidence.schema !== undefined && evidence.schema !== P110_CAPACITY_SCHEMA) {
    reasons.push(`capacity evidence schema mismatch: ${String(evidence.schema)}`);
  }
  const workload = isRecord(evidence.workload) ? evidence.workload : {};
  const limits = isRecord(evidence.limits) ? evidence.limits : {};
  const processes = isRecord(evidence.processes) ? evidence.processes : {};
  const rss = isRecord(evidence.rss) ? evidence.rss : {};
  const latency = isRecord(evidence.latency) ? evidence.latency : {};

  const servicePid = processes.servicePid;
  const fixturePid = processes.fixturePid;
  const harnessPid = processes.harnessPid;
  if (
    typeof servicePid !== "number" ||
    !Number.isInteger(servicePid) ||
    servicePid <= 0
  ) {
    reasons.push("service process pid is missing/invalid");
  }
  if (servicePid !== undefined && (servicePid === fixturePid || servicePid === harnessPid)) {
    reasons.push("rss/process identity failure: service pid equals fixture/harness pid");
  }
  if (rss.servicePid !== undefined && rss.servicePid !== servicePid) {
    reasons.push("rss service pid does not match measured service pid");
  }

  // Load validity.
  if (
    evidence.loadEnabled !== true ||
    evidence.idle === true ||
    workload.loadEnabled !== true ||
    workload.idle === true ||
    workload.mode === "idle" ||
    (typeof workload.requestsCompleted === "number" && workload.requestsCompleted <= 0)
  ) {
    reasons.push("disabled/idle load trace rejected: workload is idle or load is not enabled");
  }
  if (limits.requireLoadEnabled === true && workload.loadEnabled !== true) {
    reasons.push("load disabled: requireLoadEnabled constraint failed");
  }

  // Corpus size / records consistency.
  const requiredCorpus =
    typeof limits.requiredCorpusSize === "string" ? limits.requiredCorpusSize : "60k";
  const requiredRecords =
    typeof limits.requiredRecords === "number" ? limits.requiredRecords : 60000;
  const corpusCandidates = [
    evidence.corpusSize,
    evidence.targetCorpusSize,
    evidence.observedCorpusSize,
    workload.requestedCorpusSize,
    workload.observedCorpusSize,
  ];
  const observedCorpus =
    typeof evidence.observedCorpusSize === "string"
      ? evidence.observedCorpusSize
      : typeof workload.observedCorpusSize === "string"
        ? workload.observedCorpusSize
        : typeof evidence.corpusSize === "string"
          ? evidence.corpusSize
          : null;
  if (typeof evidence.corpusSize === "string" && evidence.corpusSize !== requiredCorpus) {
    reasons.push(
      `corpus size mismatch: observed ${evidence.corpusSize} != required ${requiredCorpus} (mismatched corpus size)`,
    );
  }
  for (const candidate of corpusCandidates) {
    if (candidate !== undefined && candidate !== requiredCorpus) {
      reasons.push(
        `corpus size mismatch: ${String(candidate)} != required ${requiredCorpus} for stress qualification`,
      );
    }
  }
  if (typeof workload.observedCorpusSize === "string" && workload.observedCorpusSize !== evidence.corpusSize) {
    reasons.push(
      `corpus size mismatch: observed corpus ${workload.observedCorpusSize} vs declared ${String(evidence.corpusSize)}`,
    );
  }
  if (typeof evidence.targetCorpusSize === "string" && typeof evidence.observedCorpusSize === "string" &&
      evidence.targetCorpusSize !== evidence.observedCorpusSize) {
    reasons.push(
      `corpus size mismatch: target ${evidence.targetCorpusSize} vs observed ${evidence.observedCorpusSize}`,
    );
  }
  const recordsLoaded = typeof workload.recordsLoaded === "number" ? workload.recordsLoaded : null;
  if (recordsLoaded === null || !Number.isInteger(recordsLoaded) || recordsLoaded !== requiredRecords) {
    reasons.push(
      `corpus record mismatch: recordsLoaded ${String(recordsLoaded)} != required ${requiredRecords}`,
    );
  }

  // p95 recomputation from raw timings.
  const rawTimings =
    Array.isArray(evidence.rawTimingsMs)
      ? evidence.rawTimingsMs
      : Array.isArray(latency.rawTimingsMs)
        ? latency.rawTimingsMs
        : null;
  let p95: number | null = null;
  if (rawTimings === null || rawTimings.length === 0) {
    reasons.push("raw timing array missing; reported p95 cannot be recomputed");
  } else {
    try {
      p95 = recomputeP95Ms(rawTimings);
    } catch (error) {
      reasons.push(`raw timing invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (p95 !== null) {
    const reportedValues = [evidence.reportedP95Ms, latency.reportedP95Ms].filter(
      (value): value is number => value !== undefined,
    );
    for (const reported of reportedValues) {
      if (typeof reported !== "number" || !Number.isFinite(reported)) {
        reasons.push("reported p95 invalid");
      } else if (Math.abs(reported - p95) > 1e-6) {
        reasons.push(
          `p95 mismatch: reported ${String(reported)} contradicts recomputed raw timing p95 ${String(p95)}`,
        );
      }
    }
    if (
      typeof evidence.reportedP95Ms === "number" &&
      typeof latency.reportedP95Ms === "number" &&
      Math.abs(evidence.reportedP95Ms - latency.reportedP95Ms) > 1e-6
    ) {
      reasons.push("reported p95 mismatch between evidence and latency blocks");
    }
    const maxP95 =
      typeof limits.maxP95Ms === "number"
        ? limits.maxP95Ms
        : typeof latency.limitMs === "number"
          ? latency.limitMs
          : 500;
    if (p95 > maxP95) reasons.push(`p95 ${p95}ms exceeds limit ${maxP95}ms`);
  }
  if (rawTimings !== null && latency.requestsTimed !== undefined) {
    if (
      typeof latency.requestsTimed !== "number" ||
      !Number.isInteger(latency.requestsTimed) ||
      latency.requestsTimed !== rawTimings.length
    ) {
      reasons.push(`latency.requestsTimed ${String(latency.requestsTimed)} != raw timing count ${rawTimings.length}`);
    }
  }

  // Fit-claim separation (fastPreviewOk vs fitClaim, paced_window_below_contract).
  const fitBlocks: Array<{ name: string; fields: P110FitClaimFields }> = [
    { name: "evidence", fields: evidence as P110FitClaimFields },
  ];
  if (isRecord(evidence.paced)) fitBlocks.push({ name: "paced", fields: evidence.paced });
  if (isRecord(evidence.pacedMetrics)) fitBlocks.push({ name: "pacedMetrics", fields: evidence.pacedMetrics });
  let fitBlocksWithFields = 0;
  let fitClaimValue: boolean | undefined;
  let fastPreviewValue: boolean | undefined;
  for (const block of fitBlocks) {
    const rec = block.fields as Record<string, unknown>;
    if (
      rec["fitClaim"] === undefined && rec["fastPreviewOk"] === undefined &&
      rec["fitReasons"] === undefined && rec["pacedWindowContractMet"] === undefined &&
      rec["pacedWindowMs"] === undefined && rec["requiredPacedWindowMs"] === undefined
    ) {
      continue;
    }
    fitBlocksWithFields += 1;
    for (const fitError of validateFitClaimSeparation(block.fields, block.name)) {
      reasons.push(fitError);
    }
    if (typeof rec["fitClaim"] === "boolean") {
      if (fitClaimValue !== undefined && fitClaimValue !== rec["fitClaim"]) {
        reasons.push(`fitClaim mismatch between evidence blocks (${block.name})`);
      }
      fitClaimValue = rec["fitClaim"] as boolean;
    }
    if (typeof rec["fastPreviewOk"] === "boolean") {
      if (fastPreviewValue !== undefined && fastPreviewValue !== rec["fastPreviewOk"]) {
        reasons.push(`fastPreviewOk mismatch between evidence blocks (${block.name})`);
      }
      fastPreviewValue = rec["fastPreviewOk"] as boolean;
    }
    const fitReasons = Array.isArray(rec["fitReasons"]) ? (rec["fitReasons"] as unknown[]).map(String) : [];
    const pacedBelow =
      fitReasons.includes("paced_window_below_contract") ||
      rec["pacedWindowContractMet"] === false ||
      (typeof rec["pacedWindowMs"] === "number" &&
        typeof rec["requiredPacedWindowMs"] === "number" &&
        rec["pacedWindowMs"] < rec["requiredPacedWindowMs"]);
    if (pacedBelow || rec["fastPreviewOk"] === true) {
      reasons.push("paced_window_below_contract: fast preview is not a full-contract fitClaim");
    }
  }
  void fitBlocksWithFields;
  // Post-churn audit (staleHitCount > 0 / empty tautological checks fail).
  if (evidence.postChurnAudit !== undefined) {
    reasons.push(...validatePostChurnAudit(evidence.postChurnAudit as P110PostChurnAudit, "evidence.postChurnAudit"));
  }
  if (evidence.churnAudit !== undefined) {
    reasons.push(...validatePostChurnAudit(evidence.churnAudit as P110PostChurnAudit, "evidence.churnAudit"));
  }
  if (evidence.staleHitCount !== undefined) {
    if (
      typeof evidence.staleHitCount !== "number" ||
      !Number.isFinite(evidence.staleHitCount) ||
      !Number.isInteger(evidence.staleHitCount) ||
      evidence.staleHitCount < 0
    ) {
      reasons.push("staleHitCount must be a finite non-negative integer");
    } else if (evidence.staleHitCount > 0) {
      reasons.push(`staleHitCount ${evidence.staleHitCount} > 0 (stale hits after churn)`);
    }
  }


  // RSS ownership by service PID.
  const maxRssBytes =
    typeof limits.maxPeakRssBytes === "number"
      ? limits.maxPeakRssBytes
      : typeof rss.limitBytes === "number"
        ? rss.limitBytes
        : 512 * 1024 * 1024;
  const samples = Array.isArray(rss.samples) ? rss.samples : [];
  let servicePeak: number | null = null;
  let fixturePeak: number | null = null;
  for (const sample of samples) {
    if (!isRecord(sample)) continue;
    const pid = sample.pid;
    const bytes = sample.rssBytes;
    if (typeof pid !== "number" || typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) continue;
    if (pid === servicePid) {
      servicePeak = Math.max(servicePeak ?? 0, bytes);
    } else {
      fixturePeak = Math.max(fixturePeak ?? 0, bytes);
    }
  }
  void fixturePeak;
  if (servicePeak === null) {
    reasons.push("service process peak RSS samples missing (rss pid/source unverified)");
  }
  if (servicePeak !== null && servicePeak <= 0) {
    reasons.push("service process peak RSS must be > 0");
  }
  const reportedPeaks = [
    evidence.reportedPeakRss,
    rss.reportedPeak,
    rss.measuredPeak,
  ].filter((value): value is { pid?: number; bytes?: number } => isRecord(value));
  if (reportedPeaks.length === 0) {
    reasons.push("reported peak RSS missing (service pid/source unverified)");
  }
  for (const peak of reportedPeaks) {
    const pid = peak.pid;
    const bytes = peak.bytes;
    if (typeof pid !== "number" || !Number.isInteger(pid)) {
      reasons.push("peak RSS pid missing (rss source unverified)");
      continue;
    }
    if (pid !== servicePid) {
      if (pid === fixturePid || pid === harnessPid) {
        reasons.push(
          `peak RSS attributed to fixture/harness pid ${pid} instead of service pid ${String(servicePid)} (rss pid mismatch)`,
        );
      } else {
        reasons.push(`peak RSS pid ${pid} does not match measured service pid ${String(servicePid)}`);
      }
    }
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
      reasons.push("peak RSS bytes invalid/non-positive");
      continue;
    }
    if (servicePeak !== null && bytes !== servicePeak) {
      reasons.push(
        `peak RSS mismatch: reported ${bytes} bytes != service-pid measured peak ${servicePeak} (rss source mismatch)`,
      );
    }
    if (bytes > maxRssBytes) reasons.push(`peak RSS ${bytes} exceeds limit ${maxRssBytes}`);
  }
  if (servicePeak !== null && servicePeak > maxRssBytes) {
    reasons.push(`service peak RSS ${servicePeak} exceeds limit ${maxRssBytes}`);
  }

  // Slab peak accounting across evidence/rss aliases.
  const rssSlab = isRecord(rss) ? (rss as Record<string, unknown>) : {};
  const evidenceRec = evidence as unknown as Record<string, unknown>;
  const evidenceSlab = isRecord(evidenceRec["slab"]) ? (evidenceRec["slab"] as P110SlabEvidence) : undefined;
  const declaredReservedValues = [
    typeof evidenceRec["reservedSlabBytes"] === "number" ? (evidenceRec["reservedSlabBytes"] as number) : undefined,
    evidenceSlab?.reservedSlabBytes,
    typeof rssSlab["reservedSlabBytes"] === "number" ? (rssSlab["reservedSlabBytes"] as number) : undefined,
    isRecord(rssSlab["slab"]) && typeof (rssSlab["slab"] as Record<string, unknown>)["reservedSlabBytes"] === "number"
      ? ((rssSlab["slab"] as Record<string, unknown>)["reservedSlabBytes"] as number)
      : undefined,
  ].filter((value): value is number => value !== undefined);
  if (new Set(declaredReservedValues).size > 1) {
    reasons.push("conflicting reservedSlabBytes declarations across evidence/rss aliases");
  }
  const limitsRec = isRecord(limits) ? (limits as Record<string, unknown>) : {};
  const evidenceMaxSlab = typeof evidenceRec["maxSlabBytes"] === "number" ? (evidenceRec["maxSlabBytes"] as number) : undefined;
  const limitsMaxSlab = typeof limitsRec["maxSlabBytes"] === "number" ? (limitsRec["maxSlabBytes"] as number) : undefined;
  const mergedSlab: P110SlabEvidence = {
    ...(evidenceSlab ?? {}),
    ...(isRecord(rssSlab["slab"]) ? (rssSlab["slab"] as P110SlabEvidence) : {}),
    ...(evidenceMaxSlab !== undefined
      ? { maxSlabBytes: limitsMaxSlab !== undefined ? Math.min(evidenceMaxSlab, limitsMaxSlab) : evidenceMaxSlab }
      : limitsMaxSlab !== undefined ? { maxSlabBytes: limitsMaxSlab } : {}),
    ...(typeof evidenceRec["expectedSlabBytes"] === "number" ? { expectedSlabBytes: evidenceRec["expectedSlabBytes"] as number } : {}),
    ...(evidenceSlab?.accountant !== undefined ? { accountant: evidenceSlab.accountant } : {}),
    ...(evidenceSlab?.slabAccountant !== undefined ? { slabAccountant: evidenceSlab.slabAccountant } : {}),
  };
  for (const slabError of validateSlabPeakAccounting(
    {
      slab: mergedSlab,
      reservedSlabBytes: declaredReservedValues[0],
      measuredPeakBytes: servicePeak !== null ? servicePeak : undefined,
      maxAllowedBytes: maxRssBytes,
    },
    "evidence.slab",
  )) {
    if (!reasons.includes(slabError)) reasons.push(slabError);
  }

  const uniqueReasons = [...new Set(reasons)];
  const qualified = uniqueReasons.length === 0;
  return {
    schema: P110_CAPACITY_SCHEMA,
    qualified,
    passed: qualified,
    admitted: qualified,
    accepted: qualified,
    reasons: uniqueReasons,
    errors: uniqueReasons,
    metrics: {
      peakRssBytes: servicePeak,
      peakRssPid: typeof servicePid === "number" ? servicePid : null,
      p95Ms: p95,
      corpusSize: observedCorpus ?? null,
      recordsLoaded,
    },
  };
}

export const evaluateCapacity = evaluateP110Capacity;
export const verifyCapacity = evaluateP110Capacity;
export const verifyP110Capacity = evaluateP110Capacity;
export const evaluateCapacityRun = evaluateP110Capacity;
export const qualifyCapacityRun = evaluateP110Capacity;
