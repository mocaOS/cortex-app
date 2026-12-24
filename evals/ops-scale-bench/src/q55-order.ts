/**
 * Wave 55 §7 — deterministic paired-query schedule (`cortex/q55-order@1`).
 *
 * The efficiency gate compares arms on the same paired warm, cold, easy and
 * hard queries, after warm-ups, with no carryover between arms. This module
 * builds that schedule as a pure function of the query set, arm names, seed
 * and options:
 *
 *   - deterministic: seeded pair order, canonical query ordering, no clock,
 *     randomness or environment input;
 *   - identical membership: every arm receives every measured query in every
 *     stratum and replicate (and the same warm-up queries);
 *   - order counterbalanced: arm order rotates/reverses across pair blocks
 *     (balanced positions and first-order AB/BA direction) and each arm sees
 *     rotated member order within a pair;
 *   - cache isolated: warm runs reuse one namespace per arm (shared with that
 *     arm's warm-ups), cold runs get a fresh namespace per query/replicate and
 *     force a reset; namespaces never overlap across arms.
 *
 * `runPairedQuerySchedule()` is the pure execution seam for callers: it hands
 * each run an isolated `Map` cache so a test double or harness cannot observe
 * another arm's cache. `validatePairedQuerySchedule()` checks every invariant
 * and fails loudly on tampered or incomplete schedules.
 */

import { createHash } from "node:crypto";

export const Q55_ORDER_SCHEMA = "cortex/q55-order@1" as const;
export const DEFAULT_ORDER_SEED = 42;
/** Spec §7: paired warm queries are measured after five warm-ups. */
export const DEFAULT_WARMUP_RUNS = 5;
/** Spec §7 efficiency gate: at least 200 paired warm queries per arm. */
export const MIN_PAIRED_WARM_QUERIES_PER_ARM = 200;

export const QUERY_TEMPERATURES = ["warm", "cold"] as const;
export type QueryTemperature = (typeof QUERY_TEMPERATURES)[number];

export const QUERY_DIFFICULTIES = ["easy", "hard"] as const;
export type QueryDifficulty = (typeof QUERY_DIFFICULTIES)[number];

export const QUERY_STRATA = [
  "warm-easy",
  "warm-hard",
  "cold-easy",
  "cold-hard",
] as const;
export type QueryStratum = (typeof QUERY_STRATA)[number];

export const DEFAULT_ORDER_ARMS = ["baseline", "candidate"] as const;

/**
 * Structural query input. Extra fixture fields (for example the W50/W55 task
 * metadata) are allowed and ignored by scheduling; callers keep the original
 * query objects for `runPairedQuerySchedule()`.
 */
export interface ScheduleQuery {
  id: string;
  pairId: string;
  temperature: QueryTemperature;
  difficulty: QueryDifficulty;
  [key: string]: unknown;
}

export interface PairedQueryScheduleOptions {
  /** Arm names in canonical order (default `["baseline", "candidate"]`). */
  arms?: readonly string[];
  /** Deterministic seed for pair-block order (default `42`). */
  seed?: number;
  /**
   * Warm-up runs per arm (default `5`). Warm-ups reuse the first N warm
   * queries cyclically; a schedule with no warm queries has zero warm-ups.
   */
  warmupRuns?: number;
  /**
   * Explicit warm-up query IDs (must reference warm queries). Defaults to all
   * warm queries in sorted ID order.
   */
  warmupQueryIds?: readonly string[];
  /** Repetitions per pair block (default `1`). */
  replicates?: number;
}

export interface ScheduledQueryRun {
  runId: string;
  /** Zero-based position in the global execution order. */
  runIndex: number;
  phase: "warmup" | "measure";
  /** Zero-based measured repetition; `0` for warm-up runs. */
  replicate: number;
  /**
   * Measured pair-block index (`replicate * pairCount + pairIndex`) or, for
   * warm-up runs, the warm-up round index.
   */
  blockIndex: number;
  arm: string;
  armIndex: number;
  /** Zero-based position of the arm within this block/warm-up round. */
  armPosition: number;
  pairId: string;
  queryId: string;
  temperature: QueryTemperature;
  difficulty: QueryDifficulty;
  stratum: QueryStratum;
  /** Isolation key for cache data; disjoint across arms and cold runs. */
  cacheNamespace: string;
  /** Warm runs reuse their arm namespace; cold runs reset it per run. */
  cacheMode: "reuse" | "reset";
}

export interface PairedQuerySchedule {
  schema: typeof Q55_ORDER_SCHEMA;
  seed: number;
  arms: string[];
  replicates: number;
  /** Resolved warm-up runs per arm (zero when there are no warm queries). */
  warmupRunsPerArm: number;
  /** Deterministic digest of canonical inputs and options. */
  fingerprint: string;
  /** Number of distinct input queries. */
  queryCount: number;
  pairCount: number;
  /** Distinct input query counts per temperature/difficulty stratum. */
  stratumCounts: Record<QueryStratum, number>;
  runs: ScheduledQueryRun[];
}

export interface ScheduleValidation {
  ok: boolean;
  errors: string[];
}

export interface ScheduleRunContext<Q extends ScheduleQuery = ScheduleQuery> {
  run: ScheduledQueryRun;
  query: Q;
  /** Isolated cache for this run; warm runs share it within their arm. */
  cache: Map<string, unknown>;
}

export interface ScheduleExecutionResult<T> {
  results: Array<{
    runId: string;
    runIndex: number;
    arm: string;
    value: T;
  }>;
}

function fail(message: string): never {
  throw new Error(`q55-order: ${message}`);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function stratumFor(
  temperature: QueryTemperature,
  difficulty: QueryDifficulty,
): QueryStratum {
  return `${temperature}-${difficulty}` as QueryStratum;
}

function emptyStratumCounts(): Record<QueryStratum, number> {
  return {
    "warm-easy": 0,
    "warm-hard": 0,
    "cold-easy": 0,
    "cold-hard": 0,
  };
}

function validateQueries(queries: readonly ScheduleQuery[]): ScheduleQuery[] {
  if (!Array.isArray(queries) || queries.length === 0) {
    fail("at least one query is required");
  }
  const seen = new Set<string>();
  const normalized: ScheduleQuery[] = [];
  for (let index = 0; index < queries.length; index += 1) {
    const query = queries[index];
    if (query === null || typeof query !== "object") {
      fail(`query at index ${index} must be an object`);
    }
    const id = query.id;
    if (typeof id !== "string" || id.length === 0) {
      fail(`query at index ${index} has an empty or non-string id`);
    }
    if (seen.has(id)) fail(`duplicate query id "${id}"`);
    seen.add(id);
    if (typeof query.pairId !== "string" || query.pairId.length === 0) {
      fail(`query "${id}" has an empty or non-string pairId`);
    }
    if (
      !QUERY_TEMPERATURES.includes(query.temperature as QueryTemperature)
    ) {
      fail(`query "${id}" has invalid temperature "${String(query.temperature)}"`);
    }
    if (
      !QUERY_DIFFICULTIES.includes(query.difficulty as QueryDifficulty)
    ) {
      fail(`query "${id}" has invalid difficulty "${String(query.difficulty)}"`);
    }
    normalized.push(query);
  }
  return normalized;
}

function normalizeArms(armsInput: readonly string[] | undefined): string[] {
  const arms = [...(armsInput ?? DEFAULT_ORDER_ARMS)];
  if (arms.length === 0) fail("at least one arm is required");
  const seen = new Set<string>();
  for (const arm of arms) {
    if (typeof arm !== "string" || arm.trim().length === 0) {
      fail("arm names must be non-empty strings");
    }
    if (seen.has(arm)) fail(`duplicate arm "${arm}"`);
    seen.add(arm);
  }
  return arms;
}

function normalizeInteger(
  value: number | undefined,
  name: string,
  fallback: number,
  minimum: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < minimum) {
    fail(`${name} must be an integer >= ${minimum}`);
  }
  return resolved;
}

/**
 * Balanced arm order for one block. Rotates through the arms and reverses on
 * alternate full sweeps of the rotation (ABBA-style). For two arms this gives
 * AB, BA, BA, AB, ...; for three arms the first six blocks visit all six
 * permutations exactly once.
 */
export function counterbalancedArmOrder(
  arms: readonly string[],
  blockIndex: number,
): string[] {
  const count = arms.length;
  if (count === 0) return [];
  if (!Number.isInteger(blockIndex) || blockIndex < 0) {
    fail("blockIndex must be a non-negative integer");
  }
  const shift = blockIndex % count;
  const rotated = [...arms.slice(shift), ...arms.slice(0, shift)];
  const round = Math.floor(blockIndex / count);
  if (round % 2 === 1) rotated.reverse();
  return rotated;
}

/** Rotate member order by arm position to counterbalance within-pair order. */
export function counterbalancedMemberOrder<T>(
  members: readonly T[],
  armPosition: number,
): T[] {
  const count = members.length;
  if (count === 0) return [];
  if (!Number.isInteger(armPosition) || armPosition < 0) {
    fail("armPosition must be a non-negative integer");
  }
  const shift = armPosition % count;
  return [...members.slice(shift), ...members.slice(0, shift)];
}

function comparePairBySeed(seed: number, left: string, right: string): number {
  const leftKey = sha256Hex(`${Q55_ORDER_SCHEMA}\u0000${seed}\u0000pair\u0000${left}`);
  const rightKey = sha256Hex(`${Q55_ORDER_SCHEMA}\u0000${seed}\u0000pair\u0000${right}`);
  const byKey = compareStrings(leftKey, rightKey);
  return byKey !== 0 ? byKey : compareStrings(left, right);
}

function resolveWarmupQueryIds(
  explicit: readonly string[] | undefined,
  queryById: ReadonlyMap<string, ScheduleQuery>,
  sortedWarmIds: readonly string[],
): string[] {
  if (explicit === undefined) return [...sortedWarmIds];
  if (!Array.isArray(explicit)) fail("warmupQueryIds must be an array");
  const resolved: string[] = [];
  for (const id of explicit) {
    if (typeof id !== "string" || id.length === 0) {
      fail("warmupQueryIds must contain non-empty strings");
    }
    const query = queryById.get(id);
    if (!query) fail(`warmup query id "${id}" is not in the query set`);
    if (query.temperature !== "warm") {
      fail(`warmup query "${id}" must have temperature "warm"`);
    }
    resolved.push(id);
  }
  return resolved;
}

/**
 * Build the deterministic paired-query schedule. Pure: identical query sets,
 * arms and options yield identical schedules regardless of input array order.
 */
export function buildPairedQuerySchedule(
  queries: readonly ScheduleQuery[],
  options: PairedQueryScheduleOptions = {},
): PairedQuerySchedule {
  const normalized = validateQueries(queries);
  const arms = normalizeArms(options.arms);
  const seed = options.seed ?? DEFAULT_ORDER_SEED;
  if (typeof seed !== "number" || !Number.isFinite(seed)) {
    fail("seed must be a finite number");
  }
  const warmupRuns = normalizeInteger(
    options.warmupRuns,
    "warmupRuns",
    DEFAULT_WARMUP_RUNS,
    0,
  );
  const replicates = normalizeInteger(options.replicates, "replicates", 1, 1);

  const queryById = new Map(normalized.map((query) => [query.id, query]));
  const sortedQueries = [...normalized].sort((left, right) =>
    compareStrings(left.id, right.id),
  );
  const sortedWarmIds = sortedQueries
    .filter((query) => query.temperature === "warm")
    .map((query) => query.id);
  const warmupQueryIds = resolveWarmupQueryIds(
    options.warmupQueryIds,
    queryById,
    sortedWarmIds,
  );
  const warmupRunsPerArm = warmupQueryIds.length > 0 ? warmupRuns : 0;

  const canonicalQueries = sortedQueries.map((query) => [
    query.id,
    query.pairId,
    query.temperature,
    query.difficulty,
  ]);
  const fingerprint = sha256Hex(
    JSON.stringify({
      schema: Q55_ORDER_SCHEMA,
      seed,
      arms,
      replicates,
      warmupRuns,
      warmupQueryIds,
      queries: canonicalQueries,
    }),
  );
  const shortFingerprint = fingerprint.slice(0, 12);

  const stratumCounts = emptyStratumCounts();
  for (const query of normalized) {
    stratumCounts[stratumFor(query.temperature, query.difficulty)] += 1;
  }

  const warmNamespaces = arms.map(
    (_arm, armIndex) => `q55:${shortFingerprint}:arm-${armIndex}:warm`,
  );
  const warmNamespaceFor = (armIndex: number): string => {
    const namespace = warmNamespaces[armIndex];
    if (namespace === undefined) fail(`missing warm namespace for arm index ${armIndex}`);
    return namespace;
  };

  const pairIds = [...new Set(normalized.map((query) => query.pairId))].sort(
    (left, right) => comparePairBySeed(seed, left, right),
  );
  const membersByPair = new Map<string, ScheduleQuery[]>();
  for (const query of normalized) {
    const members = membersByPair.get(query.pairId) ?? [];
    members.push(query);
    membersByPair.set(query.pairId, members);
  }
  for (const members of membersByPair.values()) {
    members.sort((left, right) => compareStrings(left.id, right.id));
  }

  const runs: ScheduledQueryRun[] = [];
  let runIndex = 0;

  const pushRun = (input: {
    phase: ScheduledQueryRun["phase"];
    replicate: number;
    blockIndex: number;
    arm: string;
    armIndex: number;
    armPosition: number;
    query: ScheduleQuery;
    cacheNamespace: string;
    cacheMode: ScheduledQueryRun["cacheMode"];
  }): void => {
    const stratum = stratumFor(input.query.temperature, input.query.difficulty);
    runs.push({
      runId: `${shortFingerprint}-${String(runIndex).padStart(5, "0")}`,
      runIndex,
      phase: input.phase,
      replicate: input.replicate,
      blockIndex: input.blockIndex,
      arm: input.arm,
      armIndex: input.armIndex,
      armPosition: input.armPosition,
      pairId: input.query.pairId,
      queryId: input.query.id,
      temperature: input.query.temperature,
      difficulty: input.query.difficulty,
      stratum,
      cacheNamespace: input.cacheNamespace,
      cacheMode: input.cacheMode,
    });
    runIndex += 1;
  };

  // Warm-up prefix: every arm receives the same warm-up queries, with arm
  // order counterbalanced across warm-up rounds. The warm namespace is
  // retained into the arm's measured warm runs.
  for (let round = 0; round < warmupRunsPerArm; round += 1) {
    const queryId = warmupQueryIds[round % warmupQueryIds.length];
    if (queryId === undefined) fail("missing warm-up query");
    const query = queryById.get(queryId);
    if (!query) fail(`missing warm-up query "${queryId}"`);
    const armOrder = counterbalancedArmOrder(arms, round);
    for (let position = 0; position < armOrder.length; position += 1) {
      const arm = armOrder[position];
      if (arm === undefined) fail("missing arm in warm-up order");
      const armIndex = arms.indexOf(arm);
      pushRun({
        phase: "warmup",
        replicate: 0,
        blockIndex: round,
        arm,
        armIndex,
        armPosition: position,
        query,
        cacheNamespace: warmNamespaceFor(armIndex),
        cacheMode: "reuse",
      });
    }
  }

  // Measured blocks: pair blocks in seeded order, each arm once per block in
  // counterbalanced order, members rotated by the arm's position.
  for (let replicate = 0; replicate < replicates; replicate += 1) {
    for (let pairIndex = 0; pairIndex < pairIds.length; pairIndex += 1) {
      const pairId = pairIds[pairIndex];
      if (pairId === undefined) fail("missing pair id");
      const members = membersByPair.get(pairId);
      if (!members || members.length === 0) fail(`missing members for pair "${pairId}"`);
      const blockIndex = replicate * pairIds.length + pairIndex;
      const armOrder = counterbalancedArmOrder(arms, blockIndex);
      for (let armPosition = 0; armPosition < armOrder.length; armPosition += 1) {
        const arm = armOrder[armPosition];
        if (arm === undefined) fail("missing arm in block order");
        const armIndex = arms.indexOf(arm);
        const orderedMembers = counterbalancedMemberOrder(members, armPosition);
        for (const query of orderedMembers) {
          const warm = query.temperature === "warm";
          pushRun({
            phase: "measure",
            replicate,
            blockIndex,
            arm,
            armIndex,
            armPosition,
            query,
            cacheNamespace: warm
              ? warmNamespaceFor(armIndex)
              : `q55:${shortFingerprint}:arm-${armIndex}:cold:r${replicate}:${encodeURIComponent(query.id)}`,
            cacheMode: warm ? "reuse" : "reset",
          });
        }
      }
    }
  }

  return {
    schema: Q55_ORDER_SCHEMA,
    seed,
    arms: [...arms],
    replicates,
    warmupRunsPerArm,
    fingerprint,
    queryCount: normalized.length,
    pairCount: pairIds.length,
    stratumCounts,
    runs,
  };
}

function multisetKey(values: readonly string[]): string {
  return [...values].sort(compareStrings).join("\u0000");
}

/**
 * Validate every scheduling invariant. Returns `{ ok, errors }` rather than
 * throwing so callers can report all failures; `runPairedQuerySchedule()`
 * rejects invalid schedules loudly.
 */
export function validatePairedQuerySchedule(
  schedule: PairedQuerySchedule,
): ScheduleValidation {
  const errors: string[] = [];
  const record = (message: string): void => {
    errors.push(message);
  };

  if (!schedule || typeof schedule !== "object") {
    return { ok: false, errors: ["schedule must be an object"] };
  }
  if (schedule.schema !== Q55_ORDER_SCHEMA) {
    record(`schema must be "${Q55_ORDER_SCHEMA}"`);
  }
  if (!Array.isArray(schedule.arms) || schedule.arms.length === 0) {
    return { ok: false, errors: [...errors, "arms must be a non-empty array"] };
  }
  if (new Set(schedule.arms).size !== schedule.arms.length) {
    record("arms must be unique");
  }
  if (!Array.isArray(schedule.runs) || schedule.runs.length === 0) {
    return { ok: false, errors: [...errors, "runs must be a non-empty array"] };
  }

  const armSet = new Set(schedule.arms);
  const seenRunIds = new Set<string>();
  const warmNamespaceByArm = new Map<string, string>();
  const warmNamespaceOwner = new Map<string, string>();
  const coldNamespaceByRun = new Map<string, string>();

  const warmupRuns: ScheduledQueryRun[] = [];
  const measureRuns: ScheduledQueryRun[] = [];

  for (let index = 0; index < schedule.runs.length; index += 1) {
    const run = schedule.runs[index];
    if (!run || typeof run !== "object") {
      record(`run at index ${index} must be an object`);
      continue;
    }
    if (run.runIndex !== index) {
      record(`run at index ${index} has runIndex ${run.runIndex}`);
    }
    if (typeof run.runId !== "string" || run.runId.length === 0) {
      record(`run at index ${index} has an empty runId`);
    } else if (seenRunIds.has(run.runId)) {
      record(`duplicate runId "${run.runId}"`);
    } else {
      seenRunIds.add(run.runId);
    }
    if (!armSet.has(run.arm)) {
      record(`run ${run.runId} references unknown arm "${run.arm}"`);
      continue;
    }
    if (schedule.arms[run.armIndex] !== run.arm) {
      record(`run ${run.runId} armIndex does not match arm "${run.arm}"`);
    }
    if (
      !QUERY_TEMPERATURES.includes(run.temperature as QueryTemperature) ||
      !QUERY_DIFFICULTIES.includes(run.difficulty as QueryDifficulty) ||
      run.stratum !== stratumFor(run.temperature, run.difficulty)
    ) {
      record(`run ${run.runId} has an invalid stratum/classification`);
    }
    if (typeof run.cacheNamespace !== "string" || run.cacheNamespace.length === 0) {
      record(`run ${run.runId} has an empty cacheNamespace`);
    }

    if (run.temperature === "warm") {
      if (run.cacheMode !== "reuse") {
        record(`warm run ${run.runId} must use cacheMode "reuse"`);
      }
      const priorWarm = warmNamespaceByArm.get(run.arm);
      if (priorWarm === undefined) {
        warmNamespaceByArm.set(run.arm, run.cacheNamespace);
        const owner = warmNamespaceOwner.get(run.cacheNamespace);
        if (owner !== undefined && owner !== run.arm) {
          record(
            `cache namespace "${run.cacheNamespace}" is shared across arms "${owner}" and "${run.arm}"`,
          );
        } else {
          warmNamespaceOwner.set(run.cacheNamespace, run.arm);
        }
      } else if (priorWarm !== run.cacheNamespace) {
        record(
          `arm "${run.arm}" uses multiple warm cache namespaces ("${priorWarm}" and "${run.cacheNamespace}")`,
        );
      }
    } else if (run.temperature === "cold") {
      if (run.cacheMode !== "reset") {
        record(`cold run ${run.runId} must use cacheMode "reset"`);
      }
      const priorCold = coldNamespaceByRun.get(run.cacheNamespace);
      if (priorCold !== undefined) {
        record(
          `cold cache namespace "${run.cacheNamespace}" is reused by runs ${priorCold} and ${run.runId}`,
        );
      } else {
        coldNamespaceByRun.set(run.cacheNamespace, run.runId);
      }
    }

    if (run.phase === "warmup") {
      warmupRuns.push(run);
    } else if (run.phase === "measure") {
      measureRuns.push(run);
    } else {
      record(`run ${run.runId} has invalid phase "${String(run.phase)}"`);
    }
  }

  // No namespace may cross arms, and cold namespaces must be disjoint from
  // every warm namespace.
  const firstArmByNamespace = new Map<string, string>();
  for (const run of schedule.runs) {
    if (!run || typeof run !== "object") continue;
    const owner = firstArmByNamespace.get(run.cacheNamespace);
    if (owner === undefined) {
      firstArmByNamespace.set(run.cacheNamespace, run.arm);
    } else if (owner !== run.arm) {
      record(
        `cache namespace "${run.cacheNamespace}" is shared across arms "${owner}" and "${run.arm}"`,
      );
    }
  }
  for (const namespace of coldNamespaceByRun.keys()) {
    if (warmNamespaceOwner.has(namespace)) {
      record(
        `cold cache namespace "${namespace}" collides with a warm arm namespace`,
      );
    }
  }
  const warmNamespaces = schedule.arms
    .map((arm) => warmNamespaceByArm.get(arm))
    .filter((namespace): namespace is string => namespace !== undefined);
  if (new Set(warmNamespaces).size !== warmNamespaces.length) {
    record("warm cache namespaces are not unique across arms");
  }

  // Warm-up checks: same query multiset per arm, counterbalanced arm order
  // per round, and the same warm query for every arm in a round.
  const warmupByArm = new Map<string, string[]>();
  const warmupRounds = new Map<number, ScheduledQueryRun[]>();
  for (const run of warmupRuns) {
    if (run.temperature !== "warm") {
      record(`warmup run ${run.runId} must target a warm query`);
    }
    const list = warmupByArm.get(run.arm) ?? [];
    list.push(run.queryId);
    warmupByArm.set(run.arm, list);
    const roundRuns = warmupRounds.get(run.blockIndex) ?? [];
    roundRuns.push(run);
    warmupRounds.set(run.blockIndex, roundRuns);
  }
  if (warmupRuns.length > 0) {
    for (const arm of schedule.arms) {
      const count = warmupByArm.get(arm)?.length ?? 0;
      if (count !== schedule.warmupRunsPerArm) {
        record(
          `arm "${arm}" has ${count} warm-up runs; expected ${schedule.warmupRunsPerArm}`,
        );
      }
    }
    const armSets = schedule.arms.map((arm) =>
      multisetKey(warmupByArm.get(arm) ?? []),
    );
    if (new Set(armSets).size !== 1) {
      record("warm-up query membership differs across arms");
    }
    if (warmupRounds.size !== schedule.warmupRunsPerArm) {
      record(
        `warm-up round count ${warmupRounds.size} does not match warmupRunsPerArm ${schedule.warmupRunsPerArm}`,
      );
    }
    for (let round = 0; round < schedule.warmupRunsPerArm; round += 1) {
      const roundRuns = warmupRounds.get(round) ?? [];
      const expectedOrder = counterbalancedArmOrder(schedule.arms, round);
      const actualOrder = [...roundRuns]
        .sort((left, right) => left.armPosition - right.armPosition)
        .map((run) => run.arm);
      if (
        actualOrder.length !== expectedOrder.length ||
        actualOrder.some((arm, position) => arm !== expectedOrder[position])
      ) {
        record(`warm-up round ${round} arm order is not counterbalanced`);
      }
      const queryIds = new Set(roundRuns.map((run) => run.queryId));
      if (queryIds.size !== 1) {
        record(`warm-up round ${round} does not use one query for every arm`);
      }
    }
  } else if (schedule.warmupRunsPerArm !== 0) {
    record("warmupRunsPerArm is non-zero but there are no warm-up runs");
  }

  // Measured membership per arm and per stratum.
  const measuredByArm = new Map<string, string[]>();
  const stratumByArm = new Map<string, Record<QueryStratum, number>>();
  for (const run of measureRuns) {
    const list = measuredByArm.get(run.arm) ?? [];
    list.push(`${run.queryId}@${run.replicate}`);
    measuredByArm.set(run.arm, list);
    const counts = stratumByArm.get(run.arm) ?? emptyStratumCounts();
    if (
      QUERY_STRATA.includes(run.stratum as QueryStratum)
    ) {
      counts[run.stratum] += 1;
    }
    stratumByArm.set(run.arm, counts);
  }
  if (measureRuns.length > 0) {
    const membershipKeys = schedule.arms.map((arm) =>
      multisetKey(measuredByArm.get(arm) ?? []),
    );
    if (new Set(membershipKeys).size !== 1) {
      record("measured query membership differs across arms");
    }
    for (const arm of schedule.arms) {
      const actual = stratumByArm.get(arm) ?? emptyStratumCounts();
      for (const stratum of QUERY_STRATA) {
        if (actual[stratum] !== schedule.stratumCounts?.[stratum] * schedule.replicates) {
          record(
            `arm "${arm}" stratum "${stratum}" count ${actual[stratum]} does not match schedule`,
          );
        }
      }
    }
  }

  // Measured blocks: contiguous block indexes, identical pair/replicate per
  // block, counterbalanced arm order and rotated member order.
  const blocks = new Map<number, ScheduledQueryRun[]>();
  for (const run of measureRuns) {
    const blockRuns = blocks.get(run.blockIndex) ?? [];
    blockRuns.push(run);
    blocks.set(run.blockIndex, blockRuns);
  }
  const expectedBlockCount = schedule.pairCount * schedule.replicates;
  if (blocks.size !== expectedBlockCount) {
    record(
      `measured block count ${blocks.size} does not match pairCount * replicates (${expectedBlockCount})`,
    );
  }
  for (let blockIndex = 0; blockIndex < expectedBlockCount; blockIndex += 1) {
    const blockRuns = blocks.get(blockIndex);
    if (!blockRuns || blockRuns.length === 0) {
      record(`missing measured block ${blockIndex}`);
      continue;
    }
    const pairIds = new Set(blockRuns.map((run) => run.pairId));
    const replicates = new Set(blockRuns.map((run) => run.replicate));
    if (pairIds.size !== 1) {
      record(`measured block ${blockIndex} mixes pair IDs`);
    }
    if (replicates.size !== 1) {
      record(`measured block ${blockIndex} mixes replicates`);
    }
    const runsByArm = new Map<string, ScheduledQueryRun[]>();
    for (const run of blockRuns) {
      const list = runsByArm.get(run.arm) ?? [];
      list.push(run);
      runsByArm.set(run.arm, list);
    }
    const expectedOrder = counterbalancedArmOrder(schedule.arms, blockIndex);
    const orderedArms = [...runsByArm.entries()]
      .map(([arm, runs]) => ({ arm, position: runs[0]?.armPosition ?? -1 }))
      .sort((left, right) => left.position - right.position)
      .map((entry) => entry.arm);
    if (
      orderedArms.length !== expectedOrder.length ||
      orderedArms.some((arm, position) => arm !== expectedOrder[position])
    ) {
      record(`measured block ${blockIndex} arm order is not counterbalanced`);
    }
    if (runsByArm.size !== schedule.arms.length) {
      record(`measured block ${blockIndex} does not contain every arm exactly once`);
    }
    const canonicalMembers = [
      ...new Set(blockRuns.map((run) => run.queryId)),
    ].sort(compareStrings);
    const canonicalKey = multisetKey(canonicalMembers);
    for (const arm of expectedOrder) {
      const armRuns = runsByArm.get(arm) ?? [];
      armRuns.sort((left, right) => left.runIndex - right.runIndex);
      if (armRuns.some((run) => run.armPosition !== expectedOrder.indexOf(arm))) {
        record(`measured block ${blockIndex} arm "${arm}" has the wrong armPosition`);
      }
      const armMembers = armRuns.map((run) => run.queryId);
      if (multisetKey(armMembers) !== canonicalKey) {
        record(
          `measured block ${blockIndex} arm "${arm}" membership differs from the pair`,
        );
      }
      const expectedMembers = counterbalancedMemberOrder(
        canonicalMembers,
        expectedOrder.indexOf(arm),
      );
      if (
        armMembers.length !== expectedMembers.length ||
        armMembers.some((id, position) => id !== expectedMembers[position])
      ) {
        record(
          `measured block ${blockIndex} arm "${arm}" query order is not counterbalanced`,
        );
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function assertValidSchedule(schedule: PairedQuerySchedule): void {
  const validation = validatePairedQuerySchedule(schedule);
  if (!validation.ok) {
    fail(`invalid schedule: ${validation.errors.join("; ")}`);
  }
}

/**
 * Execute a schedule in order against a runner test double. Each warm arm gets
 * its own persistent cache `Map` (warmed by its warm-up runs); each cold run
 * gets a fresh `Map`. Caches are keyed by arm as well as namespace, so even a
 * malformed shared namespace cannot leak across arms.
 */
export async function runPairedQuerySchedule<
  Q extends ScheduleQuery,
  T = void,
>(
  schedule: PairedQuerySchedule,
  queries: readonly Q[],
  runner: (context: ScheduleRunContext<Q>) => T | Promise<T>,
): Promise<ScheduleExecutionResult<T>> {
  assertValidSchedule(schedule);
  if (typeof runner !== "function") fail("runner must be a function");
  const queryById = new Map<string, Q>();
  for (const query of queries) {
    if (!query || typeof query.id !== "string") {
      fail("every query passed to runPairedQuerySchedule must have an id");
    }
    if (queryById.has(query.id)) fail(`duplicate query id "${query.id}"`);
    queryById.set(query.id, query);
  }

  const warmCaches = new Map<string, Map<string, unknown>>();
  const results: ScheduleExecutionResult<T>["results"] = [];
  for (const run of schedule.runs) {
    const query = queryById.get(run.queryId);
    if (!query) {
      fail(`scheduled query "${run.queryId}" was not supplied to the runner`);
    }
    if (
      query.pairId !== run.pairId ||
      query.temperature !== run.temperature ||
      query.difficulty !== run.difficulty
    ) {
      fail(`supplied query "${run.queryId}" differs from the schedule`);
    }
    let cache: Map<string, unknown>;
    if (run.cacheMode === "reset") {
      cache = new Map<string, unknown>();
    } else {
      const cacheKey = `${run.arm}\u0000${run.cacheNamespace}`;
      const existing = warmCaches.get(cacheKey);
      if (existing) {
        cache = existing;
      } else {
        cache = new Map<string, unknown>();
        warmCaches.set(cacheKey, cache);
      }
    }
    const value = await runner({ run, query, cache });
    results.push({
      runId: run.runId,
      runIndex: run.runIndex,
      arm: run.arm,
      value,
    });
  }
  return { results };
}
