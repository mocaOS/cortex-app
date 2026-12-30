import { describe, expect, test } from 'bun:test';
import * as capacityModule from '../src/p110-capacity.ts';

type AnyRecord = { [key: string]: any };

const SERVICE_PID = 41001;
const FIXTURE_PID = 41002;
const MIB = 1024 * 1024;
const MAX_RSS_BYTES = 512 * MIB;
const SERVICE_PEAK_BYTES = 180 * MIB;
const FIXTURE_PEAK_BYTES = 300 * MIB;
const MAX_P95_MS = 500;
const RAW_TIMINGS_MS: number[] = Array.from({ length: 200 }, (_, index) => (index < 192 ? 30 : 35));
const EXPECTED_P95_MS = 30;

const EVALUATOR_NAMES = [
  'evaluateP110Capacity',
  'evaluateCapacity',
  'verifyP110Capacity',
  'verifyCapacity',
  'qualifyCapacityRun',
  'evaluateCapacityRun',
];

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function resolveEvaluator(): (input: AnyRecord) => AnyRecord {
  const mod = capacityModule as unknown as AnyRecord;
  for (const name of EVALUATOR_NAMES) {
    if (typeof mod[name] === 'function') {
      return (input: AnyRecord) => mod[name](input) as AnyRecord;
    }
  }
  throw new Error('p110-capacity.ts must export evaluateP110Capacity(input) or a documented capacity evaluator alias');
}

const RSS_SAMPLES = [
  { pid: SERVICE_PID, phase: 'warm', rssBytes: 120 * MIB, timestampMs: 1 },
  { pid: SERVICE_PID, phase: 'load', rssBytes: SERVICE_PEAK_BYTES, timestampMs: 2 },
  { pid: FIXTURE_PID, phase: 'fixture', rssBytes: 96 * MIB, timestampMs: 1 },
  { pid: FIXTURE_PID, phase: 'fixture', rssBytes: FIXTURE_PEAK_BYTES, timestampMs: 2 },
];

function makeCleanEvidence(): AnyRecord {
  return {
    schema: 'cortex/p110-capacity@1',
    claimedQualification: 'stress',
    qualificationClaim: 'stress',
    loadEnabled: true,
    idle: false,
    corpusSize: '60k',
    targetCorpusSize: '60k',
    observedCorpusSize: '60k',
    reportedPeakRss: { pid: SERVICE_PID, bytes: SERVICE_PEAK_BYTES },
    reportedP95Ms: EXPECTED_P95_MS,
    rawTimingsMs: [...RAW_TIMINGS_MS],
    workload: {
      mode: 'stress',
      loadEnabled: true,
      idle: false,
      requestsCompleted: 600,
      warmupRequests: 25,
      requestedCorpusSize: '60k',
      observedCorpusSize: '60k',
      recordsLoaded: 60000,
    },
    processes: {
      servicePid: SERVICE_PID,
      fixturePid: FIXTURE_PID,
      harnessPid: FIXTURE_PID,
    },
    rss: {
      servicePid: SERVICE_PID,
      fixturePid: FIXTURE_PID,
      limitBytes: MAX_RSS_BYTES,
      reportedPeak: { pid: SERVICE_PID, bytes: SERVICE_PEAK_BYTES },
      samples: clone(RSS_SAMPLES),
    },
    latency: {
      limitMs: MAX_P95_MS,
      rawTimingsMs: [...RAW_TIMINGS_MS],
      reportedP95Ms: EXPECTED_P95_MS,
      requestsTimed: RAW_TIMINGS_MS.length,
    },
    limits: {
      maxPeakRssBytes: MAX_RSS_BYTES,
      maxP95Ms: MAX_P95_MS,
      requiredCorpusSize: '60k',
      requiredRecords: 60000,
      requireLoadEnabled: true,
    },
  };
}

function withFixturePidRss(): AnyRecord {
  const evidence = makeCleanEvidence();
  const fixturePeak = { pid: FIXTURE_PID, bytes: FIXTURE_PEAK_BYTES };
  evidence.reportedPeakRss = { ...fixturePeak };
  evidence.rss.reportedPeak = { ...fixturePeak };
  evidence.rss.measuredPeak = { ...fixturePeak };
  return evidence;
}

function withDisabledIdleLoad(): AnyRecord {
  const evidence = makeCleanEvidence();
  evidence.loadEnabled = false;
  evidence.idle = true;
  evidence.workload.mode = 'idle';
  evidence.workload.loadEnabled = false;
  evidence.workload.idle = true;
  evidence.workload.requestsCompleted = 0;
  return evidence;
}

function withMismatchedCorpusSize(): AnyRecord {
  const evidence = makeCleanEvidence();
  evidence.corpusSize = '10k';
  evidence.observedCorpusSize = '10k';
  evidence.workload.observedCorpusSize = '10k';
  evidence.workload.recordsLoaded = 10000;
  return evidence;
}

function withContradictoryP95(): AnyRecord {
  const evidence = makeCleanEvidence();
  evidence.reportedP95Ms = 12;
  evidence.latency.reportedP95Ms = 12;
  return evidence;
}

function readQualified(result: AnyRecord): boolean {
  for (const key of ['qualified', 'passed', 'qualifies', 'stressQualified']) {
    if (typeof result[key] === 'boolean') return result[key];
  }
  throw new Error('capacity verdict must expose a qualified or passed boolean');
}

function isRecord(value: unknown): value is AnyRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function gatherFailureStrings(value: unknown, depth = 0): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap((item) => gatherFailureStrings(item, depth + 1));
  if (!isRecord(value)) return [];
  const out: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    if (['evidence', 'input', 'fixture', 'samples', 'rawTimingsMs'].includes(key)) continue;
    if (/reason|failure|violation|diagnostic|error|message|code|decision/i.test(key) && typeof child === 'string') {
      out.push(child);
      continue;
    }
    if (/passed|ok|qualified|valid|admitted|accepted/i.test(key) && typeof child === 'boolean') {
      if (child === false) out.push(key + ':false');
      continue;
    }
    if (depth < 6 && (isRecord(child) || Array.isArray(child))) {
      out.push(...gatherFailureStrings(child, depth + 1));
    }
  }
  return out;
}

function expectRejected(result: AnyRecord, reasonPattern: RegExp): void {
  expect(result).toBeDefined();
  expect(readQualified(result)).toBe(false);
  for (const key of ['admitted', 'accepted']) {
    if (typeof result[key] === 'boolean') expect(result[key]).toBe(false);
  }
  const text = gatherFailureStrings(result).join(' | ');
  expect(text.length).toBeGreaterThan(0);
  expect(text).toMatch(reasonPattern);
}

describe('p110 capacity negative controls', () => {
  test('matched clean control: service PID RSS, 60k loaded stress trace and consistent p95 PASS', () => {
    const evaluate = resolveEvaluator();
    const result = evaluate(makeCleanEvidence());
    expect(result).toBeDefined();
    expect(readQualified(result)).toBe(true);
    for (const key of ['admitted', 'accepted']) {
      if (typeof result[key] === 'boolean') expect(result[key]).toBe(true);
    }
    const metrics = isRecord(result.metrics) ? result.metrics : result;
    if (typeof metrics.peakRssBytes === 'number') expect(metrics.peakRssBytes).toBe(SERVICE_PEAK_BYTES);
    if (typeof metrics.peakRssPid === 'number') expect(metrics.peakRssPid).toBe(SERVICE_PID);
    if (typeof metrics.p95Ms === 'number') expect(metrics.p95Ms).toBe(EXPECTED_P95_MS);
    if (typeof metrics.corpusSize === 'string') expect(metrics.corpusSize).toBe('60k');
  });

  test('counterexample 1: peak RSS attributed to fixture/harness PID STRICTLY FAILS', () => {
    const evaluate = resolveEvaluator();
    expect(readQualified(evaluate(makeCleanEvidence()))).toBe(true);
    const result = evaluate(withFixturePidRss());
    expectRejected(result, /rss[^|]*(pid|process|fixture|harness)|(pid|fixture|harness)[^|]*rss|peak[^|]*(pid|mismatch|source)/i);
  });

  test('counterexample 2a: disabled/idle load trace claiming stress qualification STRICTLY FAILS', () => {
    const evaluate = resolveEvaluator();
    const result = evaluate(withDisabledIdleLoad());
    expectRejected(result, /idle|load[^|]*(disabled|off|zero|missing|inactive)|disabled[^|]*load|not[^|]*loaded|no[^|]*load/i);
  });

  test('counterexample 2b: 10k observed corpus claiming 60k stress qualification STRICTLY FAILS', () => {
    const evaluate = resolveEvaluator();
    const result = evaluate(withMismatchedCorpusSize());
    expectRejected(result, /corpus[^|]*(size|mismatch|10k|60k|record)|(10k|60k)[^|]*(mismatch|corpus|record)|record[^|]*mismatch|size[^|]*mismatch/i);
  });

  test('counterexample 3: reported p95 contradicting raw timing recomputation STRICTLY FAILS', () => {
    const evaluate = resolveEvaluator();
    const result = evaluate(withContradictoryP95());
    expectRejected(result, /p95[^|]*(mismatch|contradict|recomput|raw|reported|diff)|(raw|recomput|timing)[^|]*p95|percentile[^|]*(mismatch|contradict)/i);
  });

  test('matched recovery control: reverting each single mutation restores PASS', () => {
    const evaluate = resolveEvaluator();
    const mutants = [withFixturePidRss, withDisabledIdleLoad, withMismatchedCorpusSize, withContradictoryP95];
    for (const mutant of mutants) {
      expect(readQualified(evaluate(mutant()))).toBe(false);
      expect(readQualified(evaluate(makeCleanEvidence()))).toBe(true);
    }
    expect(readQualified(evaluate(makeCleanEvidence()))).toBe(true);
  });
});
