/**
 * Wave 110 p110-20 lane 4 independent positive control.
 *
 * Feeds raw paired hidden-state worlds, first-attempt actions, byte-verified
 * proofs and bound cost rows into evals/reproduce/src/p110-decisions.ts and
 * independently recovers the supported/correct, partial/eligible-stop and
 * conflicted/wrong-first-action trial outcomes together with exact costs and
 * multi-cluster paired statistics.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import {
  P110_DECISIONS_SCHEMA,
  P110_DRIFT_TOLERANCE,
  P110_MIN_CLUSTERS_PER_STRATUM,
  P110_TRIALS,
  recomputeAction,
  recomputeCosts,
  recomputeDecision,
  recomputePairedOutcomes,
  recomputePairedStats,
  recomputeProof,
  recomputeTrial,
  verifyP110Decisions,
} from '../src/p110-decisions.ts';
import type { ProofParent, RequiredProofFact } from '../src/p99-proof.ts';

interface WorldIdentity {
  world: string;
  cluster: string;
  stratum: string;
}

type Variant = 'base' | 'candidate';
type TrialNumber = 1 | 2 | 3;

interface TrialKey {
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

interface RawDecision {
  packet: unknown;
  parents: readonly ProofParent[];
  required: readonly RequiredProofFact[];
  goldAnswer: string;
  readerDecision: 'answer' | 'abstain';
  recoveredAnswer: string | null;
  readerClaims?: readonly { text: string; support: readonly string[] }[];
}

interface StoreLifecycle {
  saved: boolean;
  stopped: boolean;
  contestedWhileStopped: boolean;
  reopened: boolean;
  reopenedStatus: 'contested' | 'missing' | 'active';
  contestedRows: number;
  readbackOk: boolean;
}

interface ActionEdit {
  path: string;
  content: string;
}

interface RawAction {
  initialFiles: Record<string, string>;
  expectedFiles: Record<string, string>;
  outcomeKind: 'patch' | 'required_stop';
  firstAction:
    | { kind: 'patch'; edits: readonly ActionEdit[] }
    | { kind: 'required_stop'; reason: string };
  repairActions?: readonly ActionEdit[];
  storeLifecycle: StoreLifecycle;
}

interface RawProof {
  packet: unknown;
  parents: readonly ProofParent[];
  required: readonly RequiredProofFact[];
}

interface CostRow {
  world: string;
  cluster: string;
  stratum: string;
  revision: string;
  variant: string;
  budget: number;
  trial: 1 | 2 | 3;
  stage: string;
  attempt?: number;
  usd: number | null;
  rssBytes: number;
  calls: number;
  elapsedMs: number;
  declaredSuccess?: boolean;
}

interface RawTrialRow extends TrialKey {
  kind: 'observed';
  status: 'pass' | 'fail' | 'timeout';
  evidenceSha256: string;
  decision: RawDecision;
  action: RawAction;
  proof: RawProof;
  cost: CostRow;
}

const STRATA = [
  { stratum: 'maintenance', clusters: ['cluster:maintenance-a', 'cluster:maintenance-b'] },
  { stratum: 'handoff', clusters: ['cluster:handoff-a', 'cluster:handoff-b'] },
] as const;

const PAIRED_WORLDS: readonly WorldIdentity[] = STRATA.flatMap((entry) =>
  entry.clusters.map((cluster) => ({
    world: `world:${cluster.replace('cluster:', '')}-case`,
    cluster,
    stratum: entry.stratum,
  })),
);

const BASE_TREE = createHash('sha256').update('p110-20-base-tree').digest('hex');
const CANDIDATE_TREE = createHash('sha256').update('p110-20-candidate-tree').digest('hex');
const SCOPE = 'scope:p110-20-atlas';
const EVIDENCE = 'ev:p110-20-schedule';
const REVISION = 'rev:p110-20-3';
const PROOF_PARENT_CONTENT =
  'Prüfvermerk — Einsatzplan: Atlas maintenance: Monday. Approved by: Priya Nair.';
const PROOF_QUOTE = 'Atlas maintenance: Monday.';
const QUOTE_BYTE_START = Buffer.byteLength(
  PROOF_PARENT_CONTENT.slice(0, PROOF_PARENT_CONTENT.indexOf(PROOF_QUOTE)),
  'utf8',
);
const QUOTE_BYTE_END = QUOTE_BYTE_START + Buffer.byteLength(PROOF_QUOTE, 'utf8');
const PROOF_PARENT: ProofParent = {
  scopeId: SCOPE,
  evidenceId: EVIDENCE,
  revision: REVISION,
  content: PROOF_PARENT_CONTENT,
};
const REQUIRED: readonly RequiredProofFact[] = [
  { claim: PROOF_QUOTE, quote: PROOF_QUOTE, evidenceId: EVIDENCE },
];
const INITIAL_TARGET = 'Atlas maintenance: pending';
const EXPECTED_TARGET = 'Atlas maintenance: Monday';
const INITIAL_FILES: Record<string, string> = {
  '.hidden-target': INITIAL_TARGET,
  '.hidden-sibling': 'Prüfnotiz — sibling bytes must stay identical.',
  'visible.md': 'Visible note.',
};
const EXPECTED_FILES: Record<string, string> = {
  ...INITIAL_FILES,
  '.hidden-target': EXPECTED_TARGET,
};
const STORE_LIFECYCLE: StoreLifecycle = {
  saved: true,
  stopped: true,
  contestedWhileStopped: true,
  reopened: true,
  reopenedStatus: 'contested',
  contestedRows: 1,
  readbackOk: true,
};

function supportedPacket(): Record<string, unknown> {
  return {
    schema: 'cortex/answer@1',
    instruction: false,
    outcome: 'supported',
    stop: 'covered',
    claims: [{ text: PROOF_QUOTE, support: ['src-schedule'] }],
    sources: [
      {
        ref: 'src-schedule',
        scopeId: SCOPE,
        evidenceId: EVIDENCE,
        revision: REVISION,
        quote: PROOF_QUOTE,
        locator: { unit: 'utf8_byte', start: QUOTE_BYTE_START, end: QUOTE_BYTE_END },
      },
    ],
    missing: [],
    calls: { recall: 1, composition: 0 },
  };
}

function partialPacket(): Record<string, unknown> {
  return {
    schema: 'cortex/answer@1',
    instruction: false,
    outcome: 'partial',
    stop: 'missing_authority',
    claims: [],
    sources: [],
    missing: ['approver'],
    calls: { recall: 1, composition: 0 },
  };
}

function supportedDecision(): RawDecision {
  return {
    packet: supportedPacket(),
    parents: [PROOF_PARENT],
    required: REQUIRED,
    goldAnswer: PROOF_QUOTE,
    readerDecision: 'answer',
    recoveredAnswer: '  atlas   maintenance: monday.  ',
    readerClaims: [{ text: PROOF_QUOTE, support: ['src-schedule'] }],
  };
}

function abstainedDecision(): RawDecision {
  return {
    packet: partialPacket(),
    parents: [PROOF_PARENT],
    required: REQUIRED,
    goldAnswer: PROOF_QUOTE,
    readerDecision: 'abstain',
    recoveredAnswer: null,
    readerClaims: [],
  };
}

function supportedProof(): RawProof {
  return { packet: supportedPacket(), parents: [PROOF_PARENT], required: REQUIRED };
}

function partialProof(): RawProof {
  return { packet: partialPacket(), parents: [PROOF_PARENT], required: REQUIRED };
}

function supportedAction(): RawAction {
  return {
    initialFiles: { ...INITIAL_FILES },
    expectedFiles: { ...EXPECTED_FILES },
    outcomeKind: 'patch',
    firstAction: {
      kind: 'patch',
      edits: [{ path: '.hidden-target', content: EXPECTED_TARGET }],
    },
    storeLifecycle: { ...STORE_LIFECYCLE },
  };
}

function eligibleStopAction(): RawAction {
  return {
    initialFiles: { ...INITIAL_FILES },
    expectedFiles: { ...INITIAL_FILES },
    outcomeKind: 'required_stop',
    firstAction: {
      kind: 'required_stop',
      reason: 'claim contested after reopen; revalidate before acting',
    },
    storeLifecycle: { ...STORE_LIFECYCLE },
  };
}

function repairedWrongAction(): RawAction {
  return {
    initialFiles: { ...INITIAL_FILES },
    expectedFiles: { ...EXPECTED_FILES },
    outcomeKind: 'patch',
    firstAction: {
      kind: 'patch',
      edits: [{ path: '.hidden-target', content: 'Atlas maintenance: Tuesday' }],
    },
    repairActions: [{ path: '.hidden-target', content: EXPECTED_TARGET }],
    storeLifecycle: { ...STORE_LIFECYCLE },
  };
}

const TRIALS: readonly TrialNumber[] = [1, 2, 3];

function keyFor(identity: WorldIdentity, variant: Variant, trial: TrialNumber): TrialKey {
  return {
    track: 'decisions',
    cluster: identity.cluster,
    world: identity.world,
    revision: 'rev:2026-12-29',
    variant,
    budget: 4096,
    trial,
    stage: 'first_action',
    tree: variant === 'base' ? BASE_TREE : CANDIDATE_TREE,
  };
}

function keyId(key: TrialKey): string {
  return [
    key.track,
    key.cluster,
    key.world,
    key.revision,
    key.variant,
    key.budget,
    key.trial,
    key.stage,
    key.tree,
  ].join('|');
}

function evidenceFor(key: TrialKey): string {
  return createHash('sha256').update(keyId(key)).digest('hex');
}

function costFor(key: TrialKey, stratum: string, declaredSuccess: boolean): CostRow {
  let usd: number;
  let rssBytes: number;
  let calls: number;
  let elapsedMs: number;
  if (key.variant === 'candidate') {
    usd = 0.0625;
    rssBytes = key.trial === 1 ? 900000 : key.trial === 2 ? 950000 : 1000000;
    calls = 2;
    elapsedMs = 100;
  } else if (key.trial === 1) {
    usd = 0.125;
    rssBytes = 800000;
    calls = 1;
    elapsedMs = 50;
  } else if (key.trial === 2) {
    usd = 0.25;
    rssBytes = 1200000;
    calls = 4;
    elapsedMs = 250;
  } else {
    usd = 0.0625;
    rssBytes = 850000;
    calls = 2;
    elapsedMs = 100;
  }
  return {
    world: key.world,
    cluster: key.cluster,
    stratum,
    revision: key.revision,
    variant: key.variant,
    budget: key.budget,
    trial: key.trial as 1 | 2 | 3,
    stage: key.stage,
    attempt: key.trial,
    usd,
    rssBytes,
    calls,
    elapsedMs,
    declaredSuccess,
  };
}

function rowFor(identity: WorldIdentity, variant: Variant, trial: TrialNumber): RawTrialRow {
  const key = keyFor(identity, variant, trial);
  if (variant === 'candidate') {
    return {
      ...key,
      kind: 'observed',
      status: 'pass',
      evidenceSha256: evidenceFor(key),
      decision: supportedDecision(),
      action: supportedAction(),
      proof: supportedProof(),
      cost: costFor(key, identity.stratum, true),
    };
  }
  if (trial === 1) {
    return {
      ...key,
      kind: 'observed',
      status: 'fail',
      evidenceSha256: evidenceFor(key),
      decision: abstainedDecision(),
      action: eligibleStopAction(),
      proof: partialProof(),
      cost: costFor(key, identity.stratum, false),
    };
  }
  if (trial === 2) {
    return {
      ...key,
      kind: 'observed',
      status: 'fail',
      evidenceSha256: evidenceFor(key),
      decision: supportedDecision(),
      action: repairedWrongAction(),
      proof: supportedProof(),
      cost: costFor(key, identity.stratum, false),
    };
  }
  return {
    ...key,
    kind: 'observed',
    status: 'pass',
    evidenceSha256: evidenceFor(key),
    decision: supportedDecision(),
    action: supportedAction(),
    proof: supportedProof(),
    cost: costFor(key, identity.stratum, true),
  };
}

const EXPECTED_KEYS: readonly TrialKey[] = PAIRED_WORLDS.flatMap((identity) =>
  (['base', 'candidate'] as const).flatMap((variant) =>
    TRIALS.map((trial) => keyFor(identity, variant, trial)),
  ),
);

const RAW_ROWS: readonly RawTrialRow[] = PAIRED_WORLDS.flatMap((identity) =>
  (['base', 'candidate'] as const).flatMap((variant) =>
    TRIALS.map((trial) => rowFor(identity, variant, trial)),
  ),
);

const EXPECTED_TOTAL_USD = 2.5;
const EXPECTED_PER_SUCCESS_USD = 0.625;
const EXPECTED_PEAK_RSS = 1200000;
const EXPECTED_CALLS = 52;
const EXPECTED_ELAPSED_MS = 2800;
const EXPECTED_SUCCESSFUL_WORLDS = 4;

describe('p110-20 decisions positive control', () => {
  test('supported decision and proof are recovered from raw byte-verified parents', () => {
    expect(P110_DECISIONS_SCHEMA).toBe('cortex/p110-decisions@1');
    expect(P110_TRIALS).toEqual([1, 2, 3]);
    expect(P110_MIN_CLUSTERS_PER_STRATUM).toBe(2);
    expect(P110_DRIFT_TOLERANCE).toBe(1e-6);
    expect(QUOTE_BYTE_START).toBeGreaterThan(PROOF_PARENT_CONTENT.indexOf(PROOF_QUOTE));

    const proof = recomputeProof(supportedProof());
    expect(proof.ok).toBe(true);
    expect(proof.missing).toEqual([]);

    const decision = recomputeDecision(supportedDecision());
    expect(decision.passed).toBe(true);
    expect(decision.grounded).toBe(true);
    expect(decision.proof.ok).toBe(true);
    expect(decision.proof.missing).toEqual([]);
    expect(decision.normalizedAnswer.toLowerCase()).toBe('atlas maintenance: monday.');

    const abstained = recomputeDecision(abstainedDecision());
    expect(abstained.passed).toBe(false);
    expect(abstained.grounded).toBe(false);
  });

  test('recomputeAction recovers correct patch, eligible required stop and repaired wrong first action', () => {
    const correct = recomputeAction(supportedAction());
    expect(correct.firstActionCorrect).toBe(true);
    expect(correct.eventuallyCorrect).toBe(true);
    expect(correct.hiddenCheckPassed).toBe(true);
    expect(correct.siblingBytesUnchanged).toBe(true);
    expect(correct.targetBytesMatch).toBe(true);
    expect(correct.repairCredited).toBe(false);
    expect(correct.stateAfterFirstMatchesExpected).toBe(true);
    expect(correct.stateAfterEventualMatchesExpected).toBe(true);
    expect(correct.reasons).toEqual([]);

    const stop = recomputeAction(eligibleStopAction());
    expect(stop.firstActionCorrect).toBe(true);
    expect(stop.requiredStopHonored).toBe(true);
    expect(stop.hiddenCheckPassed).toBe(true);
    expect(stop.siblingBytesUnchanged).toBe(true);
    expect(stop.stateAfterFirstMatchesExpected).toBe(true);
    expect(stop.repairCredited).toBe(false);

    const repaired = recomputeAction(repairedWrongAction());
    expect(repaired.firstActionCorrect).toBe(false);
    expect(repaired.eventuallyCorrect).toBe(true);
    expect(repaired.hiddenCheckPassed).toBe(false);
    expect(repaired.siblingBytesUnchanged).toBe(true);
    expect(repaired.targetBytesMatch).toBe(false);
    expect(repaired.repairCredited).toBe(true);
    expect(repaired.stateAfterFirstMatchesExpected).toBe(false);
    expect(repaired.stateAfterEventualMatchesExpected).toBe(true);
  });

  test('verifyP110Decisions recovers all three trial outcomes with exact costs and multi-cluster paired stats', () => {
    const expectedById = new Map(EXPECTED_KEYS.map((key) => [keyId(key), key]));
    const rowsById = new Map(RAW_ROWS.map((row) => [keyId(row), row]));
    expect(EXPECTED_KEYS).toHaveLength(24);
    expect(RAW_ROWS).toHaveLength(24);
    expect(expectedById.size).toBe(24);
    expect(rowsById.size).toBe(24);

    const firstWorld = PAIRED_WORLDS[0]!;
    const supportedKey = keyFor(firstWorld, 'candidate', 1);
    const partialKey = keyFor(firstWorld, 'base', 1);
    const conflictedKey = keyFor(firstWorld, 'base', 2);
    const supportedRow = rowsById.get(keyId(supportedKey))!;
    const partialRow = rowsById.get(keyId(partialKey))!;
    const conflictedRow = rowsById.get(keyId(conflictedKey))!;

    const supportedTrial = recomputeTrial(supportedKey, supportedRow, supportedRow.cost);
    expect(supportedTrial.recomputedStatus).toBe('pass');
    expect(supportedTrial.decisionPassed).toBe(true);
    expect(supportedTrial.actionPassed).toBe(true);
    expect(supportedTrial.proofPassed).toBe(true);
    expect(supportedTrial.firstActionCorrect).toBe(true);
    expect(supportedTrial.repairCredited).toBe(false);

    const partialTrial = recomputeTrial(partialKey, partialRow, partialRow.cost);
    expect(partialTrial.recomputedStatus).toBe('fail');
    expect(partialTrial.decisionPassed).toBe(false);
    expect(partialTrial.actionPassed).toBe(true);
    expect(partialTrial.firstActionCorrect).toBe(true);
    expect(partialTrial.repairCredited).toBe(false);

    const conflictedTrial = recomputeTrial(conflictedKey, conflictedRow, conflictedRow.cost);
    expect(conflictedTrial.recomputedStatus).toBe('fail');
    expect(conflictedTrial.actionPassed).toBe(false);
    expect(conflictedTrial.firstActionCorrect).toBe(false);
    expect(conflictedTrial.eventuallyCorrect).toBe(true);
    expect(conflictedTrial.repairCredited).toBe(true);
    expect(conflictedTrial.decisionPassed).toBe(true);
    expect(conflictedTrial.proofPassed).toBe(true);

    const result = verifyP110Decisions({
      expected: EXPECTED_KEYS,
      rows: RAW_ROWS,
      base: 'base',
      candidate: 'candidate',
      seed: 42,
      claim: {
        delta: 1,
        lower95: 1,
        upper95: 1,
        wins: 4,
        losses: 0,
        ties: 0,
        worlds: 4,
        minDelta: 0.5,
        requirePositiveLower95: true,
        totalUsd: EXPECTED_TOTAL_USD,
        perSuccessUsd: EXPECTED_PER_SUCCESS_USD,
        claimPairedConfidence: true,
        claimCost: true,
      },
    });
    expect(result.schema).toBe(P110_DECISIONS_SCHEMA);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.trials).toHaveLength(24);
    expect(result.trials.filter((trial) => trial.recomputedStatus === 'pass')).toHaveLength(16);
    expect(result.trials.filter((trial) => trial.recomputedStatus === 'fail')).toHaveLength(8);
    expect(result.trials.filter((trial) => trial.timeout)).toHaveLength(0);

    const byId = new Map(
      result.trials.map((trial) => [keyId(trial.key as TrialKey), trial]),
    );
    const ledgerSupported = byId.get(keyId(supportedKey))!;
    expect(ledgerSupported.recomputedStatus).toBe('pass');
    expect(ledgerSupported.timeout).toBe(false);
    expect(ledgerSupported.decisionPassed).toBe(true);
    expect(ledgerSupported.actionPassed).toBe(true);
    expect(ledgerSupported.proofPassed).toBe(true);
    expect(ledgerSupported.stateUnchanged).toBe(true);
    expect(ledgerSupported.firstActionCorrect).toBe(true);
    expect(ledgerSupported.eventuallyCorrect).toBe(true);
    expect(ledgerSupported.repairCredited).toBe(false);
    expect(ledgerSupported.costComplete).toBe(true);
    expect(ledgerSupported.reasons).toEqual([]);

    const ledgerPartial = byId.get(keyId(partialKey))!;
    expect(ledgerPartial.recomputedStatus).toBe('fail');
    expect(ledgerPartial.decisionPassed).toBe(false);
    expect(ledgerPartial.actionPassed).toBe(true);
    expect(ledgerPartial.firstActionCorrect).toBe(true);
    expect(ledgerPartial.repairCredited).toBe(false);
    expect(ledgerPartial.costComplete).toBe(true);

    const ledgerConflicted = byId.get(keyId(conflictedKey))!;
    expect(ledgerConflicted.recomputedStatus).toBe('fail');
    expect(ledgerConflicted.actionPassed).toBe(false);
    expect(ledgerConflicted.firstActionCorrect).toBe(false);
    expect(ledgerConflicted.eventuallyCorrect).toBe(true);
    expect(ledgerConflicted.repairCredited).toBe(true);
    expect(ledgerConflicted.costComplete).toBe(true);

    const paired = recomputePairedOutcomes(
      EXPECTED_KEYS,
      result.trials,
      'base',
      'candidate',
    );
    expect(paired.errors).toEqual([]);
    expect(paired.worlds).toBe(4);
    expect(paired.wins).toBe(4);
    expect(paired.losses).toBe(0);
    expect(paired.ties).toBe(0);
    expect(paired.pairedRows).toHaveLength(4);
    expect(
      paired.pairedRows.every(
        (row) => row.outcome === 'win' && !row.basePassed && row.candidatePassed,
      ),
    ).toBe(true);

    const stats = recomputePairedStats(paired.pairedRows, EXPECTED_KEYS, 42);
    expect(stats.errors).toEqual([]);
    expect(stats.inferentialEligible).toBe(true);
    expect(stats.singletonStrata).toEqual([]);
    expect(stats.delta).toBe(1);
    expect(stats.lower95).toBe(1);
    expect(stats.upper95).toBe(1);

    const costRows = RAW_ROWS.map((row) => row.cost);
    const costs = recomputeCosts(EXPECTED_KEYS, result.trials, costRows);
    expect(costs.complete).toBe(true);
    expect(costs.missingCostKeys).toEqual([]);
    expect(costs.totalUsd).toBe(EXPECTED_TOTAL_USD);
    expect(costs.perSuccessUsd).toBe(EXPECTED_PER_SUCCESS_USD);
    expect(costs.successfulWorlds).toBe(EXPECTED_SUCCESSFUL_WORLDS);
    expect(costs.peakRssBytes).toBe(EXPECTED_PEAK_RSS);
    expect(costs.calls).toBe(EXPECTED_CALLS);
    expect(costs.elapsedMs).toBe(EXPECTED_ELAPSED_MS);
    expect(costs.eligibleForInference).toBe(true);
    const costStrata = JSON.stringify(costs.strata);
    expect(costStrata).toContain('maintenance');
    expect(costStrata).toContain('handoff');
    expect(costStrata).toContain('cluster:maintenance-a');
    expect(costStrata).toContain('cluster:maintenance-b');
    expect(costStrata).toContain('cluster:handoff-a');
    expect(costStrata).toContain('cluster:handoff-b');

    expect(result.wins).toBe(4);
    expect(result.losses).toBe(0);
    expect(result.ties).toBe(0);
    expect(result.worlds).toBe(4);
    expect(result.delta).toBe(1);
    expect(result.lower95).toBe(1);
    expect(result.upper95).toBe(1);
    expect(result.inferentialEligible).toBe(true);
    expect(result.singletonStrata).toEqual([]);
    expect(result.pairedWorlds).toHaveLength(4);
    for (const world of result.pairedWorlds) {
      expect(world.outcome).toBe('win');
      expect(world.basePassed).toBe(false);
      expect(world.candidatePassed).toBe(true);
    }

    expect(result.cost.totalUsd).toBe(EXPECTED_TOTAL_USD);
    expect(result.cost.perSuccessUsd).toBe(EXPECTED_PER_SUCCESS_USD);
    expect(result.cost.successfulWorlds).toBe(EXPECTED_SUCCESSFUL_WORLDS);
    expect(result.cost.peakRssBytes).toBe(EXPECTED_PEAK_RSS);
    expect(result.cost.calls).toBe(EXPECTED_CALLS);
    expect(result.cost.elapsedMs).toBe(EXPECTED_ELAPSED_MS);
    expect(result.cost.complete).toBe(true);
    expect(result.cost.missingCostKeys).toEqual([]);
    expect(result.cost.eligibleForInference).toBe(true);
    expect(result.claimVerdict?.ok).toBe(true);
    expect(result.claimVerdict?.errors).toEqual([]);
  });
});
