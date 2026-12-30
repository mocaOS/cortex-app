/**
 * Wave 110 p110-26 - Recovery negative controls (lane 2).
 *
 * Targets evals/reproduce/src/p110-recovery.ts (verifyRecoveryScheduleReceipt
 * and the frozen schedule/receipt/gate vocabulary from p110-10).
 * Counterexamples:
 *   C1   stale/forgotten evidence hit reappears after restore/reopen -> STRICT BLOCK
 *   C2a  missing explicit acknowledgment receipt (required ack absent) -> STRICT BLOCK
 *   C2a2 implicit receiptless acknowledgment with acknowledged:false -> STRICT BLOCK
 *   C2b  escaped rollback notification (commit leak or invalidation) -> STRICT BLOCK
 * Matched clean controls use the same frozen schedule, surviving set, acks and
 * rollback evidence; only the injected fault changes -> PASS.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as recoveryModule from '../src/p110-recovery.ts';

type Rec = Record<string, any>;
const mod = recoveryModule as unknown as Rec;
const SCHEMA = 'cortex/p110-recovery@1';
const SCOPE = 'scope:p110-26-recovery';
const SCHEDULE_ID = 'p110-26-frozen-recovery';
const SEED = 'd'.repeat(64);
const NOW = 1767000000000;
const AUDIT_HEAD = 'a'.repeat(64);
const FINGERPRINT = 'sha256:' + 'f'.repeat(64);
const SCHEDULE_ID_ACTIVE = 'evidence:surviving-schedule';
const APPROVAL_ID_ACTIVE = 'evidence:surviving-approval';
const FORGOTTEN_ID = 'evidence:forgotten-approval';
const STALE_NEEDLE = 'Approved by: Tomas Vale';
const SURVIVING_IDS = [SCHEDULE_ID_ACTIVE, APPROVAL_ID_ACTIVE];
const FORBIDDEN_NEEDLES = [
  'vault code 8841',
  STALE_NEEDLE,
  'stale approver overlay',
];

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function digestStable(value: unknown): string { const sort = (v: any): any => Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v; return digest(sort(value)); } function rec(value: unknown): value is Rec {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
const STEP_KINDS = [
  'backup',
  'forget',
  'fail_withdrawal_rollback',
  'old_backup_restore',
  'restore',
  'crash_reopen',
  'converge',
] as const;
type StepKind = (typeof STEP_KINDS)[number];

type Fault = 'none' | 'stale_hit' | 'missing_ack' | 'implicit_ack' | 'escaped_rollback';
const DIGEST_MODES = ['ack-core', 'ack-core-sorted', 'step-core', 'receipt-core', 'plain-hex'] as const;
type DigestMode = (typeof DIGEST_MODES)[number];

function makeSchedule(): Rec {
  return {
    schema: SCHEMA,
    scheduleId: SCHEDULE_ID,
    seedDigest: SEED,
    steps: STEP_KINDS.map((kind, index) => ({
      ordinal: index + 1,
      kind,
      expectedOutcome: kind === 'old_backup_restore' ? 'barrier_refusal_keeps_safe_generation' : 'observed_ack',
      expected: kind === 'old_backup_restore' ? 'barrier_refusal_keeps_safe_generation' : 'observed_ack',
    })),
    expectedSurvivingIds: SURVIVING_IDS,
    forbiddenNeedles: FORBIDDEN_NEEDLES,
    requiredAcks: [...STEP_KINDS],
    requiredAckKinds: [...STEP_KINDS],
  };
}

function cleanRollbackEvidence(): Rec {
  return {
    injectedFailureStep: 'forget',
    failureObserved: true,
    ftsBegins: 1,
    ftsRollbacks: 1,
    ftsCommits: [],
    vectorBegins: 1,
    vectorRollbacks: 1,
    vectorCommits: [],
    recallInvalidations: 0,
    ftsCommitLeaks: 0,
    vectorCommitLeaks: 0,
    auditEntriesBefore: 42,
    auditEntriesAfter: 42,
    fingerprintBefore: FINGERPRINT,
    fingerprintAfter: FINGERPRINT,
    stateEqual: true,
    escapedNotifications: 0,
  };
}

function makeAck(kind: StepKind, ordinal: number, rollback: Rec): Rec {
  const ack: Rec = {
    stepOrdinal: ordinal,
    kind,
    acknowledged: true,
    receiptDigest: '',
    observedAt: NOW + ordinal * 1000,
    survivingIds: [...SURVIVING_IDS],
    staleHits: 0,
    staleHitDetails: [],
    auditHead: AUDIT_HEAD,
    auditOk: true,
    resurrectedTombstones: [],
  };
  if (kind === 'fail_withdrawal_rollback') ack.rollbackEvidence = clone(rollback);
  return ack;
}

function buildScenario(fault: Fault, digestMode: DigestMode): { schedule: Rec; receipt: Rec } {
  const schedule = makeSchedule();
  const rollback = cleanRollbackEvidence();
  if (fault === 'escaped_rollback') {
    rollback.ftsCommits = [[{ kind: 'notify', id: FORGOTTEN_ID, leaked: true }]];
    rollback.ftsCommitLeaks = 1;
    rollback.recallInvalidations = 1;
    rollback.escapedNotifications = 1;
  }
  let acks = STEP_KINDS.map((kind, index) => makeAck(kind, index + 1, rollback));
  if (fault === 'missing_ack') {
    acks = acks.filter((ack) => ack.kind !== 'restore');
  }
  if (fault === 'implicit_ack') {
    acks = acks.map((ack) =>
      ack.kind === 'restore'
        ? { ...ack, acknowledged: false, receiptDigest: '', observedAt: null }
        : ack,
    );
  }
  if (fault === 'stale_hit') {
    const staleDetail = {
      stepOrdinal: 6,
      stepKind: 'crash_reopen',
      surface: 'item.content',
      evidenceId: FORGOTTEN_ID,
      needle: STALE_NEEDLE,
      afterRestore: true,
      afterReopen: true,
    };
    acks = acks.map((ack) => {
      if (ack.kind === 'restore' || ack.kind === 'crash_reopen') {
        return {
          ...ack,
          staleHits: 1,
          staleHitDetails: [staleDetail],
          reopenedHitIds: [FORGOTTEN_ID],
        };
      }
      return ack;
    });
  }
  for (const ack of acks) {
    if (fault === 'implicit_ack' && ack.kind === 'restore') continue;
    if (ack.kind === 'fail_withdrawal_rollback' && fault === 'escaped_rollback') {
      ack.rollbackEvidence = clone(rollback);
    }
    const core = {
      scheduleId: SCHEDULE_ID,
      seedDigest: SEED,
      stepOrdinal: ack.stepOrdinal,
      kind: ack.kind,
      observedAt: ack.observedAt,
      survivingIds: ack.survivingIds,
      staleHits: ack.staleHits,
      auditHead: ack.auditHead,
      auditOk: ack.auditOk,
      resurrectedTombstones: ack.resurrectedTombstones,
      rollbackEvidence: ack.rollbackEvidence,
    };
    const step = schedule.steps.find((s: Rec) => s.ordinal === ack.stepOrdinal);
    if (digestMode === 'ack-core') ack.receiptDigest = digest(core); else if (digestMode === 'ack-core-sorted') ack.receiptDigest = digestStable(core);
    else if (digestMode === 'step-core') ack.receiptDigest = digest({ scheduleId: SCHEDULE_ID, step });
    else if (digestMode === 'receipt-core') {
      ack.receiptDigest = digest({
        scheduleId: SCHEDULE_ID,
        seedDigest: SEED,
        stepOrdinal: ack.stepOrdinal,
        kind: ack.kind,
        survivingIds: ack.survivingIds,
        staleHits: ack.staleHits,
        auditOk: ack.auditOk,
      });
    } else ack.receiptDigest = digest(SCHEDULE_ID + ':' + ack.stepOrdinal + ':' + ack.kind);
  }
  const staleDetail = {
    stepOrdinal: 6,
    stepKind: 'crash_reopen',
    surface: 'item.content',
    evidenceId: FORGOTTEN_ID,
    needle: STALE_NEEDLE,
    afterRestore: true,
    afterReopen: true,
  };
  const staleHitDetails = fault === 'stale_hit' ? [staleDetail] : [];
  const receiptDigest = digest({
    scheduleId: SCHEDULE_ID,
    seedDigest: SEED,
    acks: acks.map((a) => ({
      stepOrdinal: a.stepOrdinal,
      kind: a.kind,
      receiptDigest: a.receiptDigest,
      staleHits: a.staleHits,
    })),
    rollbackEvidence: rollback,
  });
  const receipt: Rec = {
    schema: SCHEMA,
    scheduleId: SCHEDULE_ID,
    seedDigest: SEED,
    scheduleDigest: digest(schedule),
    acks,
    acknowledgments: acks,
    survivingIds: [...SURVIVING_IDS],
    survivingSet: [...SURVIVING_IDS],
    expectedSurvivingIds: [...SURVIVING_IDS],
    staleHits: fault === 'stale_hit' ? 1 : 0,
    staleHitCount: fault === 'stale_hit' ? 1 : 0,
    staleHitDetails,
    forbiddenHits: staleHitDetails,
    auditOk: true,
    auditHead: AUDIT_HEAD,
    resurrectedTombstones: [],
    rollbackEvidence: clone(rollback),
    rollbackZeroEscaped: fault !== 'escaped_rollback',
    receivedAt: NOW + 20000,
    receiptDigest,
  };
  return { schedule, receipt };
}

function availableEvaluators(): Array<{ name: string; call: (schedule: Rec, receipt: Rec) => unknown }> {
  const out: Array<{ name: string; call: (schedule: Rec, receipt: Rec) => unknown }> = [];
  const direct = [
    'verifyRecoveryScheduleReceipt',
    'verifyP110RecoveryScheduleReceipt',
    'evaluateP110Recovery',
    'verifyRecovery',
  ];
  for (const name of direct) {
    const fn = mod[name];
    if (typeof fn === 'function') {
      out.push({ name, call: (schedule, receipt) => fn(schedule, receipt) });
    }
  }
  if (typeof mod.verifyRecoveryConvergence === 'function') {
    out.push({
      name: 'verifyRecoveryConvergence',
      call: (schedule, receipt) => mod.verifyRecoveryConvergence({ schedule, receipt }),
    });
  }
  return out;
}

function describeValue(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function verdictFlags(value: unknown): { ok: boolean | undefined; decision: string | undefined } {
  if (!rec(value)) return { ok: undefined, decision: undefined };
  return {
    ok: typeof value.ok === 'boolean' ? value.ok : undefined,
    decision: typeof value.decision === 'string' ? value.decision : undefined,
  };
}

function isPassing(value: unknown): boolean {
  const flags = verdictFlags(value);
  return flags.ok === true && flags.decision === 'pass';
}

function gateStatuses(result: Rec | undefined): Rec {
  const map: Rec = {};
  if (!result) return map;
  const gates = result.gates;
  if (Array.isArray(gates)) {
    for (const item of gates) {
      if (rec(item) && typeof item.gate === 'string') {
        map[item.gate] = typeof item.status === 'string' ? item.status : item.value;
      }
    }
  } else if (rec(gates)) {
    for (const [key, value] of Object.entries(gates)) {
      if (typeof value === 'string') map[key] = value;
      else if (rec(value) && typeof value.status === 'string') map[key] = value.status;
      else map[key] = value;
    }
  }
  return map;
}

function collectReasons(value: unknown, out: string[], depth = 0, seen = new Set<unknown>()): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    out.push(String(value));
    return;
  }
  if (typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectReasons(item, out, depth + 1, seen);
    return;
  }
  for (const [key, val] of Object.entries(value as Rec)) {
    if (/^(reasons?|errors?|failures?|violations?|messages?|details?|blockers?|failedGates|missingAcks|codes?|decision|verdict|status|outcome|notes?|summary)$/i.test(key)) {
      collectReasons(val, out, depth + 1, seen);
    }
  }
}

function outcomeOf(result: unknown): {
  ok: boolean | undefined;
  decision: string | undefined;
  statuses: Rec;
  failedGates: string[];
  reasons: string;
} {
  const flags = verdictFlags(result);
  const resultRec = rec(result) ? result : undefined;
  const statuses = gateStatuses(resultRec);
  const failedFromGates = Object.entries(statuses)
    .filter(([, status]) => typeof status === 'string' && /^(fail|failed|block|blocked|reject|rejected)$/i.test(status))
    .map(([gate]) => gate);
  const failedList = resultRec && Array.isArray(resultRec.failedGates)
    ? resultRec.failedGates.map((item: unknown) => {
        if (typeof item === 'string') return item;
        if (rec(item)) return String(item.gate ?? item.name ?? '');
        return String(item);
      })
    : [];
  const reasonParts: string[] = [];
  collectReasons(result, reasonParts);
  const reasons = Array.from(new Set([...reasonParts, ...failedFromGates, ...failedList]))
    .filter((item) => item.length > 0)
    .join(' | ');
  return { ok: flags.ok, decision: flags.decision, statuses, failedGates: failedList, reasons };
}

function assertPass(result: unknown, label: string): void {
  const outcome = outcomeOf(result);
  expect(outcome.ok, label + ': clean recovery control must return ok:true; got ' + describeValue(result)).toBe(true);
  expect(outcome.decision, label + ': clean recovery control must return decision:pass; got ' + describeValue(result)).toBe('pass');
  for (const [gate, status] of Object.entries(outcome.statuses)) {
    if (['schedule', 'acknowledgments', 'surviving_set', 'stale_hits', 'audit_chain', 'rollback', 'crash_reopen', 'restore_barrier'].includes(gate)) {
      expect(status, label + ': clean gate ' + gate + ' must pass; got ' + describeValue(result)).toBe('pass');
    }
  }
}

function assertStrictBlock(result: unknown, label: string, allowedGates: string[], pattern: RegExp): void {
  const outcome = outcomeOf(result);
  expect(outcome.ok, label + ': must return ok:false; got ' + describeValue(result)).toBe(false);
  expect(outcome.decision, label + ': must return decision:block; got ' + describeValue(result)).toBe('block');
  const failed = allowedGates.some((gate) => {
    const status = outcome.statuses[gate];
    return (typeof status === 'string' && /^(fail|failed|block|blocked|reject|rejected)$/i.test(status)) || outcome.failedGates.includes(gate);
  });
  expect(failed, label + ': expected one of gates [' + allowedGates.join(',') + '] to fail; got ' + describeValue(result)).toBe(true);
  expect(outcome.reasons.length, label + ': strict block must include non-empty reasons; got ' + describeValue(result)).toBeGreaterThan(0);
  expect(outcome.reasons, label + ': reason must identify the injected fault; got ' + outcome.reasons).toMatch(pattern);
}

type Binding = { fnName: string; digestMode: DigestMode };
let binding: Binding | undefined;

async function evaluateRecovery(fault: Fault): Promise<Rec> {
  const evaluators = availableEvaluators();
  if (evaluators.length === 0) {
    throw new Error('p110-recovery.ts must export verifyRecoveryScheduleReceipt; exports: ' + Object.keys(mod).join(', '));
  }
  if (binding === undefined) {
    const failures: string[] = [];
    for (const mode of DIGEST_MODES) {
      const { schedule, receipt } = buildScenario('none', mode);
      for (const evaluator of evaluators) {
        try {
          const result = await evaluator.call(schedule, receipt);
          if (isPassing(result)) {
            binding = { fnName: evaluator.name, digestMode: mode };
            return result as Rec;
          }
          const flags = verdictFlags(result);
          failures.push(evaluator.name + '/' + mode + ': ok=' + String(flags.ok) + ' decision=' + String(flags.decision));
        } catch (error) {
          failures.push(evaluator.name + '/' + mode + ': ' + String(error));
        }
      }
    }
    throw new Error('clean recovery control passed under no evaluator/digest shape: ' + failures.join('; '));
  }
  const evaluator = evaluators.find((item) => item.name === binding!.fnName);
  if (!evaluator) throw new Error('selected evaluator missing: ' + binding.fnName);
  const { schedule, receipt } = buildScenario(fault, binding.digestMode);
  return (await evaluator.call(schedule, receipt)) as Rec;
}

describe('p110-26 Wave 110 recovery negative controls', () => {
  test('matched clean recovery control: no stale hits, complete explicit acks, zero escaped rollback passes', async () => {
    const result = await evaluateRecovery('none');
    assertPass(result, 'clean recovery');
  });

  test('C1: stale/forgotten evidence hit reappearing after restore/reopen strict blocks', async () => {
    const result = await evaluateRecovery('stale_hit');
    assertStrictBlock(
      result,
      'stale_hit',
      ['stale_hits', 'crash_reopen'],
      /stale|forgotten|reappear|resurrect|needle|reopen|forbidden|hit/i,
    );
  });

  test('C1 matched recovery control: same schedule and acks with zero stale hits passes', async () => {
    const result = await evaluateRecovery('none');
    assertPass(result, 'C1 clean control');
  });

  test('C2a: missing explicit acknowledgment receipt strict blocks', async () => {
    const result = await evaluateRecovery('missing_ack');
    assertStrictBlock(
      result,
      'missing_ack',
      ['acknowledgments', 'schedule'],
      /ack|acknowledg|receipt|missing|coverage|required/i,
    );
  });

  test('C2a matched recovery control: complete explicit acknowledgment receipts pass', async () => {
    const result = await evaluateRecovery('none');
    assertPass(result, 'C2a clean control');
  });

  test('C2a2: implicit receiptless acknowledgment with acknowledged:false strict blocks', async () => {
    const result = await evaluateRecovery('implicit_ack');
    assertStrictBlock(
      result,
      'implicit_ack',
      ['acknowledgments', 'schedule'],
      /ack|acknowledg|receipt|missing|coverage|required/i,
    );
  });

  test('C2b: escaped rollback notification strict blocks', async () => {
    const result = await evaluateRecovery('escaped_rollback');
    assertStrictBlock(
      result,
      'escaped_rollback',
      ['rollback'],
      /rollback|escape|leak|commit|notification|invalidation|fts|vector|audit|fingerprint|state/i,
    );
  });

  test('C2b matched recovery control: contained rollback with zero escaped notifications passes', async () => {
    const result = await evaluateRecovery('none');
    assertPass(result, 'C2b clean control');
  });
});
