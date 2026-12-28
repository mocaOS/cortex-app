/**
 * Exact trial roster reconciliation and raw-row reduction (`p99-11`).
 *
 * The roster names the complete expected set of trial identities. Observations
 * must match it one-for-one with observed rows (never fixtures) bound to the
 * same tree and a valid evidence digest. Missing, extra, duplicate, fixture,
 * malformed or wrong-tree rows throw; timeouts count as failed.
 */

export interface TrialKey {
  track: string;
  cluster: string;
  world: string;
  revision: string;
  variant: string;
  budget: number;
  trial: number;
  stage: string;
  tree: string;
}

export interface TrialObservation extends TrialKey {
  kind: "observed" | "fixture";
  status: "pass" | "fail" | "timeout";
  evidenceSha256: string;
}

export interface ObservedTrialTotals {
  total: number;
  passed: number;
  failed: number;
}

export interface PairedWorldTotals {
  wins: number;
  losses: number;
  ties: number;
  worlds: number;
}

const STRING_KEY_FIELDS = [
  "track",
  "cluster",
  "world",
  "revision",
  "variant",
  "stage",
] as const;

const HEX64 = /^[0-9a-f]{64}$/;
const OBSERVED_STATUSES: readonly TrialObservation["status"][] = [
  "pass",
  "fail",
  "timeout",
];

const hasOwn = (target: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(target, key);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  Number.isSafeInteger(value) &&
  value >= 0;

function readKey(raw: unknown, label: string): TrialKey {
  if (!isRecord(raw)) {
    throw new Error(`${label}: trial row must be an object`);
  }
  const values: Partial<Record<string, unknown>> = {};
  for (const field of STRING_KEY_FIELDS) {
    if (!hasOwn(raw, field) || !isNonEmptyString(raw[field])) {
      throw new Error(`${label}: ${field} must be a non-empty string`);
    }
    values[field] = raw[field];
  }
  for (const field of ["budget", "trial"] as const) {
    if (!hasOwn(raw, field) || !isNonNegativeSafeInteger(raw[field])) {
      throw new Error(
        `${label}: ${field} must be a non-negative safe integer`,
      );
    }
    values[field] = raw[field];
  }
  if (
    !hasOwn(raw, "tree") ||
    typeof raw["tree"] !== "string" ||
    !HEX64.test(raw["tree"])
  ) {
    throw new Error(`${label}: tree must be 64 lowercase hex characters`);
  }
  values["tree"] = raw["tree"];
  return values as unknown as TrialKey;
}

function identityWithoutTree(key: TrialKey): string {
  return JSON.stringify([
    key.track,
    key.cluster,
    key.world,
    key.revision,
    key.variant,
    key.budget,
    key.trial,
    key.stage,
  ]);
}

function rosterKey(key: TrialKey): string {
  return JSON.stringify([identityWithoutTree(key), key.tree]);
}

function readObservation(raw: unknown, index: number): TrialObservation {
  const label = `observation[${index}]`;
  const key = readKey(raw, label);
  const record = raw as Record<string, unknown>;

  if (!hasOwn(record, "kind") || record["kind"] !== "observed") {
    if (record["kind"] === "fixture") {
      throw new Error(`${label}: fixture rows are not observed trials`);
    }
    throw new Error(`${label}: kind must be "observed"`);
  }
  if (
    !hasOwn(record, "status") ||
    typeof record["status"] !== "string" ||
    !OBSERVED_STATUSES.includes(record["status"] as TrialObservation["status"])
  ) {
    throw new Error(`${label}: status must be pass, fail or timeout`);
  }
  if (
    !hasOwn(record, "evidenceSha256") ||
    typeof record["evidenceSha256"] !== "string" ||
    !HEX64.test(record["evidenceSha256"])
  ) {
    throw new Error(
      `${label}: evidenceSha256 must be 64 lowercase hex characters`,
    );
  }
  return {
    ...key,
    kind: "observed",
    status: record["status"] as TrialObservation["status"],
    evidenceSha256: record["evidenceSha256"],
  };
}

export function reduceObservedTrials(
  expected: readonly TrialKey[],
  rows: readonly TrialObservation[],
): ObservedTrialTotals {
  if (!Array.isArray(expected)) {
    throw new Error("roster: expected trials must be an array");
  }
  if (expected.length === 0) {
    throw new Error("roster: expected trial roster must not be empty");
  }
  if (!Array.isArray(rows)) {
    throw new Error("observations: raw rows must be an array");
  }

  const rosterByKey = new Map<string, TrialKey>();
  const rosterByIdentity = new Map<string, TrialKey>();
  for (let index = 0; index < expected.length; index += 1) {
    const key = readKey(expected[index], `roster[${index}]`);
    const canonical = rosterKey(key);
    if (rosterByKey.has(canonical)) {
      throw new Error(`roster[${index}]: duplicate expected trial`);
    }
    const identity = identityWithoutTree(key);
    if (rosterByIdentity.has(identity)) {
      throw new Error(`roster[${index}]: duplicate expected trial identity`);
    }
    rosterByKey.set(canonical, key);
    rosterByIdentity.set(identity, key);
  }

  const seen = new Map<string, number>();
  let passed = 0;
  let failed = 0;

  for (let index = 0; index < rows.length; index += 1) {
    const observation = readObservation(rows[index], index);
    const canonical = rosterKey(observation);
    if (seen.has(canonical)) {
      throw new Error(
        `observation[${index}]: duplicate observation for trial (first at observation[${seen.get(canonical) ?? -1}])`,
      );
    }
    seen.set(canonical, index);

    const expectedKey = rosterByKey.get(canonical);
    if (expectedKey === undefined) {
      const sameIdentity = rosterByIdentity.get(identityWithoutTree(observation));
      if (sameIdentity !== undefined && sameIdentity.tree !== observation.tree) {
        throw new Error(
          `observation[${index}]: wrong tree ${observation.tree}, expected ${sameIdentity.tree}`,
        );
      }
      throw new Error(`observation[${index}]: extra trial not in roster`);
    }

    if (observation.status === "pass") {
      passed += 1;
    } else {
      failed += 1;
    }
  }

  for (let index = 0; index < expected.length; index += 1) {
    const key = readKey(expected[index], `roster[${index}]`);
    if (!seen.has(rosterKey(key))) {
      throw new Error(`roster[${index}]: missing observation for expected trial`);
    }
  }

  const total = expected.length;
  if (passed + failed !== total) {
    throw new Error("observations: reduced counts do not cover the roster");
  }
  return { total, passed, failed };
}

function pairedWorldKey(key: TrialKey): string {
  return JSON.stringify([
    key.track,
    key.cluster,
    key.world,
    key.revision,
    key.budget,
    key.stage,
  ]);
}

interface PairedWorldArms {
  base: Map<number, TrialKey>;
  candidate: Map<number, TrialKey>;
}

/**
 * Recompute matched paired-world outcomes from the complete observed roster.
 *
 * Each paired world must contain both named arms with exactly trials 1, 2 and
 * 3, identical non-arm dimensions, and one stable build tree per arm. An arm
 * succeeds only when all three observed trials pass (timeout/fail fail).
 * Wins, losses and ties are returned from the candidate arm's perspective.
 */
export function reducePairedWorlds(
  expected: readonly TrialKey[],
  rows: readonly TrialObservation[],
  base: string,
  candidate: string,
): PairedWorldTotals {
  if (!isNonEmptyString(base) || !isNonEmptyString(candidate)) {
    throw new Error("paired roster: base and candidate arm names are required");
  }
  if (base === candidate) {
    throw new Error("paired roster: base and candidate arm names must differ");
  }
  if (!Array.isArray(expected)) {
    throw new Error("roster: expected trials must be an array");
  }
  reduceObservedTrials(expected, rows);

  const armTrees = new Map<string, Set<string>>();
  armTrees.set(base, new Set<string>());
  armTrees.set(candidate, new Set<string>());
  const worlds = new Map<string, PairedWorldArms>();
  for (let index = 0; index < expected.length; index += 1) {
    const key = readKey(expected[index], `roster[${index}]`);
    if (key.variant !== base && key.variant !== candidate) {
      throw new Error(
        `roster[${index}]: variant ${JSON.stringify(key.variant)} is not paired arm ${JSON.stringify(base)} or ${JSON.stringify(candidate)}`,
      );
    }
    if (key.trial < 1 || key.trial > 3) {
      throw new Error(
        `roster[${index}]: paired rosters require trials 1, 2 and 3; got ${key.trial}`,
      );
    }
    armTrees.get(key.variant)?.add(key.tree);
    const worldKey = pairedWorldKey(key);
    let arms = worlds.get(worldKey);
    if (arms === undefined) {
      arms = { base: new Map<number, TrialKey>(), candidate: new Map<number, TrialKey>() };
      worlds.set(worldKey, arms);
    }
    const armMap = key.variant === base ? arms.base : arms.candidate;
    if (armMap.has(key.trial)) {
      throw new Error(
        `roster[${index}]: duplicate paired trial ${key.trial} for arm ${key.variant}`,
      );
    }
    armMap.set(key.trial, key);
  }

  for (const arm of [base, candidate]) {
    const trees = armTrees.get(arm);
    if (trees === undefined || trees.size !== 1) {
      throw new Error(
        `paired roster: arm ${JSON.stringify(arm)} must use one stable build tree`,
      );
    }
  }

  const statusByTrial = new Map<string, TrialObservation["status"]>();
  for (let index = 0; index < rows.length; index += 1) {
    const observation = readObservation(rows[index], index);
    statusByTrial.set(rosterKey(observation), observation.status);
  }

  let wins = 0;
  let losses = 0;
  let ties = 0;
  for (const [worldKey, arms] of worlds) {
    for (const [armName, armMap] of [
      [base, arms.base],
      [candidate, arms.candidate],
    ] as const) {
      const trials = [...armMap.keys()].sort((left, right) => left - right);
      if (
        trials.length !== 3 ||
        trials[0] !== 1 ||
        trials[1] !== 2 ||
        trials[2] !== 3
      ) {
        throw new Error(
          `paired roster: world ${worldKey} arm ${JSON.stringify(armName)} must have exactly trials 1, 2 and 3`,
        );
      }
    }
    const armPassed = (armMap: Map<number, TrialKey>): boolean => {
      for (const trial of [1, 2, 3] as const) {
        const key = armMap.get(trial);
        if (key === undefined) {
          throw new Error(
            `paired roster: world ${worldKey} is missing paired trial ${trial}`,
          );
        }
        const status = statusByTrial.get(rosterKey(key));
        if (status === undefined) {
          throw new Error(
            `paired roster: world ${worldKey} trial ${trial} has no observation`,
          );
        }
        if (status !== "pass") return false;
      }
      return true;
    };
    const basePassed = armPassed(arms.base);
    const candidatePassed = armPassed(arms.candidate);
    if (candidatePassed && !basePassed) wins += 1;
    else if (!candidatePassed && basePassed) losses += 1;
    else ties += 1;
  }

  const worldCount = worlds.size;
  if (worldCount === 0 || wins + losses + ties !== worldCount) {
    throw new Error("paired roster: outcomes do not cover every paired world");
  }
  return { wins, losses, ties, worlds: worldCount };
}
