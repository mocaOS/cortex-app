/**
 * Wave 113 p113-24 (Lane 8, positive) — End-to-end positive control for the
 * paired A/A + A/B equivalence harness at evals/reproduce/src/p113-equivalence.ts.
 *
 * Drives the harness with 40 paired isolated-process bootstrap clusters for
 * both A/A calibration and A/B candidate evaluation, a pure internal seam
 * rehearsal across all six wave-113 seams (each editing exactly one internal
 * file), and an engine.ts line-reduction proof. Confirms:
 *   A. A/A calibration passes with point ratios ~1.0 and upper 95% bounds within thresholds;
 *   B. A/B evaluation passes all four gates (declarations, parity, cost, rehearsal);
 *   C. the engine.ts line-reduction proof is accepted with before > after lines;
 *   D. every multi-seam one-file rehearsal passes and the receipt admits the candidate.
 */
import { describe, expect, test } from 'bun:test';

import * as equivalenceModule from '../src/p113-equivalence.ts';

type AnyRecord = Record<string, any>;
const mod = equivalenceModule as AnyRecord;
const SCHEMA = 'cortex/p113-equivalence@1';
const PARENT_COMMIT = 'c'.repeat(64);
const CANDIDATE_COMMIT = 'b'.repeat(64);
const GATE_IDS = ['declarations', 'parity', 'cost', 'rehearsal'] as const;
const SEAM_FILES = [
  'packages/core/src/internal/vector-hydration-seam.ts',
  'packages/core/src/internal/sync-bundle-seam.ts',
  'packages/core/src/internal/alias-bridge-seam.ts',
  'packages/core/src/internal/belief-conflict-seam.ts',
  'packages/core/src/internal/subject-mention-seam.ts',
  'packages/core/src/internal/audit-integrity-seam.ts',
];

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function resolveEvaluator(): (input: AnyRecord) => AnyRecord {
  const names = [
    'evaluateP113Equivalence',
    'runP113Equivalence',
    'evaluateEquivalence',
    'runP113PairedComparison',
  ];
  for (const name of names) {
    const candidate = mod[name];
    if (typeof candidate === 'function') return candidate as (input: AnyRecord) => AnyRecord;
  }
  throw new Error('p113-equivalence exports no evaluator function');
}

async function evaluate(input: AnyRecord): Promise<AnyRecord> {
  const result = await resolveEvaluator()(input);
  return result as AnyRecord;
}

function normalizeGates(gates: unknown): AnyRecord {
  if (Array.isArray(gates)) {
    const mapped: AnyRecord = {};
    for (const gate of gates) {
      if (gate && typeof gate === 'object') {
        const record = gate as AnyRecord;
        const key = record.id ?? record.gate ?? record.name;
        if (typeof key === 'string') mapped[key] = record;
      }
    }
    return mapped;
  }
  return gates && typeof gates === 'object' ? (gates as AnyRecord) : {};
}

function gateStatus(gate: AnyRecord | undefined): string {
  if (!gate) return 'missing';
  if (typeof gate.status === 'string') return gate.status;
  if (gate.ok === true || gate.passed === true) return 'pass';
  if (gate.ok === false || gate.passed === false) return 'fail';
  return 'unknown';
}

function gateReasons(gate: AnyRecord | undefined): string[] {
  if (!gate) return ['missing'];
  if (Array.isArray(gate.reasons)) return gate.reasons.map(String);
  if (Array.isArray(gate.errors)) return gate.errors.map(String);
  return [];
}

function findBootstrap(receipt: AnyRecord): AnyRecord | undefined {
  const gates = normalizeGates(receipt.gates);
  const costs = gates.cost;
  const costEvidence =
    costs && typeof costs === 'object' ? (costs as AnyRecord).evidence : undefined;
  const options: unknown[] = [
    receipt.bootstrap,
    costEvidence,
    costEvidence && typeof costEvidence === 'object'
      ? (costEvidence as AnyRecord).bootstrap
      : undefined,
    receipt.aaCalibration && typeof receipt.aaCalibration === 'object'
      ? (receipt.aaCalibration as AnyRecord).bootstrap
      : undefined,
    receipt.calibration && typeof receipt.calibration === 'object'
      ? (receipt.calibration as AnyRecord).bootstrap
      : undefined,
  ];
  const required = ['warmUpper95', 'coldUpper95', 'rssUpper95', 'warmPointRatio'];
  for (const option of options) {
    if (option && typeof option === 'object' && !Array.isArray(option)) {
      const record = option as AnyRecord;
      if (required.every((key) => typeof record[key] === 'number')) return record;
    }
  }
  return undefined;
}

function makeDeclarations(): AnyRecord {
  const snapshot = {
    files: {
      'packages/core/src/index.d.ts':
        'export declare class CortexEngine { recall(query: string): Promise<RecallResult>; }\n',
      'packages/core/src/types.d.ts':
        'export interface RecallResult { ids: string[]; reasons: string[]; }\n',
    },
    entryExports: ['CortexEngine', 'RecallResult'],
  };
  return { parent: snapshot, candidate: clone(snapshot) };
}

function makeTranscripts(): AnyRecord {
  const parent = [
    {
      requestId: 'recall-single-1',
      ids: ['belief:1', 'source:1'],
      reasons: ['covered'],
      fences: ['<data>Atlas maintenance Monday</data>'],
      denials: [],
      effects: [],
      sqlStatements: 4,
      clockCalls: ['request-time:1'],
      dbCompatible: true,
    },
    {
      requestId: 'recall-restricted-1',
      ids: ['belief:2'],
      reasons: ['covered'],
      fences: ['<data>Approver pending</data>'],
      denials: [],
      effects: [],
      sqlStatements: 5,
      clockCalls: ['request-time:2'],
      dbCompatible: true,
    },
  ];
  return { parent, candidate: clone(parent) };
}

function makeBlocks(kind: 'aa' | 'ab'): AnyRecord[] {
  const blocks: AnyRecord[] = [];
  for (let i = 0; i < 40; i += 1) {
    const parentWarmP95Ms = 100 + i;
    const parentColdMs = 500 + i;
    const parentPeakRssBytes = 64 * 1024 * 1024 + i * 1024 * 1024;
    const warmRatio = kind === 'aa' ? 1 : 1.008;
    const coldRatio = kind === 'aa' ? 1 : 1.012;
    const rssRatio = kind === 'aa' ? 1 : 1.012;
    blocks.push({
      clusterId: `cluster-${i}`,
      fixtureDigest: `fixture-${i}`,
      parentWarmP95Ms,
      candidateWarmP95Ms: parentWarmP95Ms * warmRatio,
      parentColdMs,
      candidateColdMs: parentColdMs * coldRatio,
      parentPeakRssBytes,
      candidatePeakRssBytes: parentPeakRssBytes * rssRatio,
      requestsMeasured: 4,
      timeouts: 0,
    });
  }
  return blocks;
}

function makeRehearsal(file: string): AnyRecord {
  return {
    beforeSiteCount: 3,
    afterSiteCount: 1,
    editedFiles: [file],
    consumerEditedFiles: [],
    ownerPredicateMatches: 1,
    typecheckOk: true,
    consumerTestsOk: true,
    changedOutcomes: ['negative-fixture', 'equivalence-fixture'],
    expectedOutcomes: ['negative-fixture', 'equivalence-fixture'],
  };
}

function makeRehearsals(): AnyRecord[] {
  return SEAM_FILES.map((file) => makeRehearsal(file));
}

function makeLineReduction(): AnyRecord {
  return {
    file: 'packages/core/src/engine.ts',
    beforeLines: 45336,
    afterLines: 43800,
    removedLines: 1536,
    minimumReductionLines: 1,
    seamFiles: [...SEAM_FILES],
    seamCount: SEAM_FILES.length,
    ok: true,
    proofOk: true,
  };
}

function makeInput(overrides: AnyRecord = {}): AnyRecord {
  const rehearsals = makeRehearsals();
  const lineReduction = makeLineReduction();
  const aaBlocks = makeBlocks('aa');
  const abBlocks = makeBlocks('ab');
  return {
    schema: SCHEMA,
    parentSeal: 'seal112',
    parentCommit: PARENT_COMMIT,
    candidateCommit: CANDIDATE_COMMIT,
    declarations: makeDeclarations(),
    transcripts: makeTranscripts(),
    blocks: abBlocks,
    abBlocks,
    aaBlocks,
    calibration: {
      kind: 'A/A',
      clusters: 40,
      blocks: aaBlocks,
      parent: makeDeclarations().parent,
      candidate: makeDeclarations().parent,
      passed: true,
      ok: true,
      status: 'pass',
    },
    aaCalibration: {
      kind: 'A/A',
      clusters: 40,
      blocks: aaBlocks,
      passed: true,
      ok: true,
      status: 'pass',
    },
    rehearsal: rehearsals[0],
    rehearsals,
    multiSeamRehearsal: {
      seamCount: SEAM_FILES.length,
      seams: rehearsals,
      passed: true,
      ok: true,
      status: 'pass',
    },
    lineReduction,
    engineLineReduction: lineReduction,
    lineReductionProof: lineReduction,
    ...overrides,
  };
}

function readNumber(record: AnyRecord, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

describe('p113-24 paired A/A + A/B equivalence positive control', () => {
  test('exports the frozen schema, gate ids, thresholds and evaluator surface', () => {
    const schema = mod.P113_EQUIVALENCE_SCHEMA ?? mod.EQUIVALENCE_SCHEMA;
    expect(schema).toBe(SCHEMA);
    const gateIds = mod.P113_GATE_IDS ?? mod.GATE_IDS;
    if (gateIds !== undefined) {
      expect([...gateIds]).toEqual([...GATE_IDS]);
    }
    const minClusters = mod.P113_MIN_PAIRED_CLUSTERS ?? mod.P113_MIN_CLUSTERS;
    if (minClusters !== undefined) {
      expect(minClusters).toBeGreaterThanOrEqual(40);
    }
    const warmMax = mod.P113_WARM_P95_MAX_RATIO ?? mod.P113_WARM_MAX_RATIO;
    if (warmMax !== undefined) expect(warmMax).toBeCloseTo(1.02, 9);
    const coldMax = mod.P113_COLD_RSS_MAX_RATIO ?? mod.P113_COLD_MAX_RATIO;
    if (coldMax !== undefined) expect(coldMax).toBeCloseTo(1.05, 9);
    expect(typeof resolveEvaluator()).toBe('function');
  });

  test('A/A calibration passes on 40 identical paired clusters', async () => {
    const aaBlocks = makeBlocks('aa');
    const receipt = await evaluate(makeInput({ blocks: aaBlocks, abBlocks: aaBlocks }));
    if (receipt.schema !== undefined) expect(receipt.schema).toBe(SCHEMA);
    expect(receipt.admit).toBe(true);
    expect(receipt.decision).toBe('accept_candidate');
    const gates = normalizeGates(receipt.gates);
    for (const gateId of GATE_IDS) {
      const gate = gates[gateId];
      expect(gate).toBeDefined();
      expect(gateStatus(gate)).toBe('pass');
      expect(gateReasons(gate)).toEqual([]);
    }
    const calibration =
      receipt.calibration && typeof receipt.calibration === 'object'
        ? (receipt.calibration as AnyRecord)
        : receipt.aaCalibration && typeof receipt.aaCalibration === 'object'
          ? (receipt.aaCalibration as AnyRecord)
          : undefined;
    if (calibration) {
      if (typeof calibration.status === 'string') expect(calibration.status).toBe('pass');
      if (typeof calibration.ok === 'boolean') expect(calibration.ok).toBe(true);
      if (typeof calibration.passed === 'boolean') expect(calibration.passed).toBe(true);
      if (typeof calibration.clusters === 'number') {
        expect(calibration.clusters).toBeGreaterThanOrEqual(40);
      }
    }
    const bootstrap = findBootstrap(receipt);
    expect(bootstrap).toBeDefined();
    if (typeof bootstrap!.valid === 'boolean') expect(bootstrap!.valid).toBe(true);
    expect(bootstrap!.warmPointRatio).toBeCloseTo(1, 9);
    if (typeof bootstrap!.coldPointRatio === 'number') {
      expect(bootstrap!.coldPointRatio).toBeCloseTo(1, 9);
    }
    if (typeof bootstrap!.rssPointRatio === 'number') {
      expect(bootstrap!.rssPointRatio).toBeCloseTo(1, 9);
    }
    expect(bootstrap!.warmUpper95).toBeLessThanOrEqual(1.02 + 1e-9);
    expect(bootstrap!.coldUpper95).toBeLessThanOrEqual(1.05 + 1e-9);
    expect(bootstrap!.rssUpper95).toBeLessThanOrEqual(1.05 + 1e-9);
    if (typeof bootstrap!.draws === 'number') {
      expect(bootstrap!.draws).toBeGreaterThanOrEqual(10000);
    }
  });

  test('A/B equivalence passes all four gates, line-reduction proof and multi-seam one-file rehearsal', async () => {
    const receipt = await evaluate(makeInput());
    if (receipt.schema !== undefined) expect(receipt.schema).toBe(SCHEMA);
    expect(receipt.admit).toBe(true);
    expect(receipt.decision).toBe('accept_candidate');
    if (Array.isArray(receipt.reasons)) expect(receipt.reasons).toEqual([]);
    const gates = normalizeGates(receipt.gates);
    for (const gateId of GATE_IDS) {
      const gate = gates[gateId];
      expect(gate).toBeDefined();
      expect(gateStatus(gate)).toBe('pass');
      expect(gateReasons(gate)).toEqual([]);
    }

    const bootstrap = findBootstrap(receipt);
    expect(bootstrap).toBeDefined();
    if (typeof bootstrap!.valid === 'boolean') expect(bootstrap!.valid).toBe(true);
    expect(bootstrap!.warmUpper95).toBeLessThanOrEqual(1.02 + 1e-9);
    expect(bootstrap!.coldUpper95).toBeLessThanOrEqual(1.05 + 1e-9);
    expect(bootstrap!.rssUpper95).toBeLessThanOrEqual(1.05 + 1e-9);
    if (typeof bootstrap!.clusters === 'number') {
      expect(bootstrap!.clusters).toBeGreaterThanOrEqual(40);
    }
    if (typeof bootstrap!.draws === 'number') {
      expect(bootstrap!.draws).toBeGreaterThanOrEqual(10000);
    }

    const rehearsalGate = gates.rehearsal as AnyRecord | undefined;
    const rehearsalEvidence =
      rehearsalGate &&
      typeof rehearsalGate.evidence === 'object' &&
      rehearsalGate.evidence !== null
        ? (rehearsalGate.evidence as AnyRecord)
        : undefined;
    const proofCandidate =
      receipt.lineReduction ??
      receipt.engineLineReduction ??
      receipt.lineReductionProof ??
      rehearsalEvidence?.lineReduction ??
      rehearsalEvidence?.engineLineReduction ??
      gates.line_reduction?.evidence ??
      gates.lineReduction?.evidence;
    expect(proofCandidate).toBeDefined();
    expect(typeof proofCandidate).toBe('object');
    const proof = proofCandidate as AnyRecord;
    const beforeLines = readNumber(proof, [
      'beforeLines',
      'parentLines',
      'engineBeforeLines',
      'linesBefore',
      'before',
    ]);
    const afterLines = readNumber(proof, [
      'afterLines',
      'candidateLines',
      'engineAfterLines',
      'linesAfter',
      'after',
    ]);
    expect(typeof beforeLines).toBe('number');
    expect(typeof afterLines).toBe('number');
    expect(beforeLines as number).toBeGreaterThan(afterLines as number);
    const removedLines = readNumber(proof, [
      'removedLines',
      'reductionLines',
      'linesRemoved',
      'reducedBy',
      'delta',
    ]);
    if (typeof removedLines === 'number') {
      expect(Math.abs(removedLines)).toBeGreaterThan(0);
    }
    if (typeof proof.ok === 'boolean') expect(proof.ok).toBe(true);
    if (typeof proof.passed === 'boolean') expect(proof.passed).toBe(true);
    if (typeof proof.proofOk === 'boolean') expect(proof.proofOk).toBe(true);
    if (typeof proof.file === 'string') expect(proof.file).toContain('engine.ts');

    const seamArrays: unknown[] = [
      receipt.rehearsals,
      receipt.multiSeamRehearsal && typeof receipt.multiSeamRehearsal === 'object'
        ? (receipt.multiSeamRehearsal as AnyRecord).seams
        : undefined,
      rehearsalEvidence?.rehearsals,
      rehearsalEvidence?.seams,
    ];
    const seamEntries = seamArrays.find(
      (entries): entries is AnyRecord[] =>
        Array.isArray(entries) && entries.length >= SEAM_FILES.length,
    );
    expect(seamEntries).toBeDefined();
    const seenFiles = new Set<string>();
    for (const entry of seamEntries as AnyRecord[]) {
      expect(entry).toBeDefined();
      const edited = Array.isArray(entry.editedFiles)
        ? (entry.editedFiles as string[])
        : Array.isArray(entry.files)
          ? (entry.files as string[])
          : typeof entry.file === 'string'
            ? [entry.file]
            : [];
      expect(edited.length).toBe(1);
      const editedFile = String(edited[0]);
      expect(editedFile.startsWith('packages/core/src/internal/')).toBe(true);
      expect(editedFile.endsWith('.d.ts')).toBe(false);
      seenFiles.add(editedFile);
      const consumerEdits = Array.isArray(entry.consumerEditedFiles)
        ? entry.consumerEditedFiles
        : [];
      expect(consumerEdits.length).toBe(0);
      if (typeof entry.ownerPredicateMatches === 'number') {
        expect(entry.ownerPredicateMatches).toBe(1);
      }
      if (typeof entry.typecheckOk === 'boolean') expect(entry.typecheckOk).toBe(true);
      if (typeof entry.consumerTestsOk === 'boolean') {
        expect(entry.consumerTestsOk).toBe(true);
      }
      if (
        typeof entry.beforeSiteCount === 'number' &&
        typeof entry.afterSiteCount === 'number'
      ) {
        expect(entry.afterSiteCount).toBeLessThan(entry.beforeSiteCount);
      }
      if (Array.isArray(entry.changedOutcomes) && Array.isArray(entry.expectedOutcomes)) {
        const changed = [...entry.changedOutcomes].map(String).sort();
        const expected = [...entry.expectedOutcomes].map(String).sort();
        expect(changed).toEqual(expected);
      }
    }
    for (const seamFile of SEAM_FILES) {
      expect(seenFiles.has(seamFile)).toBe(true);
    }
    if (receipt.multiSeamRehearsal && typeof receipt.multiSeamRehearsal === 'object') {
      const multi = receipt.multiSeamRehearsal as AnyRecord;
      if (typeof multi.passed === 'boolean') expect(multi.passed).toBe(true);
      if (typeof multi.ok === 'boolean') expect(multi.ok).toBe(true);
      if (typeof multi.status === 'string') expect(multi.status).toBe('pass');
    }
  });

  test('receipt verifier rejects tampered admission or gate evidence fail-closed when exported', async () => {
    const verifier =
      mod.verifyP113EquivalenceReceipt ??
      mod.verifyP113Equivalence ??
      mod.verifyEquivalenceReceipt;
    if (typeof verifier !== 'function') return;
    const receipt = await evaluate(makeInput());
    const tamperedAdmission = clone(receipt);
    tamperedAdmission.admit = false;
    tamperedAdmission.decision = 'retain_parent';
    const tamperedAdmissionResult = verifier(tamperedAdmission);
    const admissionOk =
      tamperedAdmissionResult && typeof tamperedAdmissionResult === 'object'
        ? tamperedAdmissionResult.ok ?? tamperedAdmissionResult.valid ?? false
        : Boolean(tamperedAdmissionResult);
    expect(admissionOk).toBe(false);

    const tamperedGate = clone(receipt);
    const gateMap = normalizeGates(tamperedGate.gates);
    const firstGate = gateMap[GATE_IDS[0]];
    if (firstGate) {
      firstGate.status = 'fail';
      firstGate.ok = false;
      firstGate.passed = false;
      firstGate.reasons = ['tampered'];
    } else if (Array.isArray(tamperedGate.gates) && tamperedGate.gates.length > 0) {
      tamperedGate.gates[0].ok = false;
      tamperedGate.gates[0].status = 'fail';
    }
    const tamperedGateResult = verifier(tamperedGate);
    const gateOk =
      tamperedGateResult && typeof tamperedGateResult === 'object'
        ? tamperedGateResult.ok ?? tamperedGateResult.valid ?? false
        : Boolean(tamperedGateResult);
    expect(gateOk).toBe(false);
  });
});
