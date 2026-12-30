/**
 * Wave 114 p114-32 negative controls (lane 8: host/packaging E2E smoke).
 *
 * evals/reproduce/src/p114-host-packaging-smoke.ts must fail closed and never
 * admit when any of the six Wave 114 gates failed or was skipped, when Chromium
 * reports console/page errors, when the verified quote is missing after reopen,
 * or when a caller tampers with an ok:true rollup flag despite failing evidence.
 * The same evaluator must admit the matched clean PASS control with complete
 * evidence for all six gates. No module mocking and no type-suppression pragma are used.
 */
import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import * as smokeModule from '../src/p114-host-packaging-smoke.ts';

type AnyRecord = Record<string, any>;
type AnyFn = (...args: any[]) => any;
const mod = smokeModule as unknown as AnyRecord;
const SCHEMA = 'cortex/p114-host-packaging-smoke@1';
const PARENT =
  '5f8f997b60e10b84e86d4413fae75a1029e225bc33cdb5b7742b393db1b72704';
const GATE_IDS = [
  'claude_code_mixed_hook_preservation',
  'pi_hermes_require_grant',
  'doctor_uninstall_legacy_install',
  'chromium_ui_cdp_flow',
  'shared_daemon_interop',
  'pack_and_smoke_verified_quote',
];
const QUOTE =
  'Release trains leave on Friday at 14:00 UTC. Rollback requires a second approver.';
const h = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex');
const CAND = h('p114-32 candidate bytes');
const STORE = h('p114-32 shared daemon store bytes');
const CONTENT = 'p114-32 shared daemon memory';
const PROTECTED = {
  '/home/clippy/.local/state/agent-orchestration/cortex-w111-115-2912/.cortex/runs/w111-115-2912/seals/seal113/snapshot-ro':
    h('snapshot'),
  '/home/clippy/coding/cortex-app': h('app'),
  '/home/clippy/.local/state/agent-orchestration/cortex-w111-115-2912/candidates/114':
    h('candidates'),
};
const isRec = (value: unknown): value is AnyRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function flow(name: string): AnyRecord {
  return {
    name,
    flow: name,
    id: name,
    ok: true,
    passed: true,
    status: 'pass',
    domAssertion: true,
    domChanged: true,
    stateAssertion: true,
    stateChanged: true,
    serverAssertion: true,
    serverConfirmed: true,
    serverSideConfirmed: true,
    reloadConfirmed: true,
    assertions: true,
  };
}

function makeFlows(shape: 'array' | 'record'): any {
  const entries = ['conflict', 'forget', 'scope', 'health'].map(flow);
  if (shape === 'record') {
    return Object.fromEntries(entries.map((entry) => [entry.name, entry]));
  }
  const list: any = entries;
  for (const entry of entries) list[entry.name] = entry;
  return list;
}

function cleanEvidence(
  id: string,
  flowsShape: 'array' | 'record',
): AnyRecord {
  switch (id) {
    case 'claude_code_mixed_hook_preservation': {
      const before = h('p114-32 claude settings before');
      const installed = h('p114-32 claude settings installed');
      const foreign = [h('foreign-hook-1'), h('foreign-hook-2'), h('foreign-hook-3')];
      return {
        foreignHooksBefore: 3,
        foreignHooksAfterInstall: 3,
        foreignHooksAfterUninstall: 3,
        foreignPreserved: true,
        cortexHooksAdded: 2,
        cortexHookCount: 2,
        idempotent: true,
        restoredExact: true,
        settingsDigestBefore: before,
        settingsDigestAfterInstall: installed,
        settingsDigestAfterUninstall: before,
        foreignHookDigestsBefore: foreign,
        foreignHookDigestsAfterInstall: [...foreign],
        foreignHookDigestsAfterUninstall: [...foreign],
        settingsDigestAfterSecondInstall: installed,
        cortexHookCountAfterSecondInstall: 2,
      };
    }
    case 'pi_hermes_require_grant': {
      const envelopes: any = [
        {
          surface: 'pi',
          code: 'insufficient_grant',
          status: 'denied',
          denied: true,
          structured: true,
          success: false,
        },
        {
          surface: 'hermes',
          code: 'insufficient_grant',
          status: 'denied',
          denied: true,
          structured: true,
          success: false,
        },
      ];
      envelopes.pi = envelopes[0];
      envelopes.hermes = envelopes[1];
      return {
        piDefaultEnabled: false,
        piBackwardCompatOk: true,
        piDeniedWithoutGrant: true,
        piSucceededWithGrant: true,
        hermesDefaultEnabled: false,
        hermesBackwardCompatOk: true,
        hermesDeniedWithoutGrant: true,
        hermesSucceededWithGrant: true,
        denialEnvelopes: envelopes,
        sideEffectsOnDenialZero: true,
      };
    }
    case 'doctor_uninstall_legacy_install': {
      const userDigests = {
        'user-notes.txt': h('p114-32 user notes'),
        'unrelated-settings.json': h('p114-32 unrelated settings'),
      };
      return {
        legacyDetectedByDoctor: true,
        legacyFindingIds: ['legacy-install-detected'],
        uninstallRemovedArtifacts: [
          'claude-hook:cortex',
          'mcp-server:cortex',
          'legacy-config:cortex',
        ],
        remainingCortexArtifacts: 0,
        userFilesUnchanged: true,
        userDigestsBefore: userDigests,
        userDigestsAfter: { ...userDigests },
        postUninstallDoctorClean: true,
        uninstallIdempotent: true,
      };
    }
    case 'chromium_ui_cdp_flow': {
      return {
        chromiumPath: '/usr/bin/chromium',
        cdpAttached: true,
        url: 'http://127.0.0.1:43125/ui',
        flows: makeFlows(flowsShape),
        pageErrorCount: 0,
        consoleErrorCount: 0,
        networkFailureCount: 0,
        unhandledRejectionCount: 0,
        pageErrors: [],
        consoleErrors: [],
        networkFailures: [],
        unhandledRejections: [],
        screenshotsOrDomDigests: [
          h('conflict-dom'),
          h('forget-dom'),
          h('scope-dom'),
          h('health-dom'),
        ],
        cleanupOk: true,
        realChromium: true,
        domShim: false,
      };
    }
    case 'shared_daemon_interop': {
      const daemon = {
        pid: 424242,
        port: 43125,
        endpoint: 'http://127.0.0.1:43125',
        address: 'http://127.0.0.1:43125',
        host: '127.0.0.1',
        storePath: '/tmp/opencode/p114-32-clean/store/cortex.sqlite',
        storeDigest: STORE,
        protocolVersion: '2026-07-28',
        daemonCount: 1,
      };
      const checks: AnyRecord[] = [];
      for (const from of ['cli', 'mcp', 'python']) {
        for (const to of ['cli', 'mcp', 'python']) {
          if (from === to) continue;
          checks.push({
            id: `${from}->${to}`,
            operation: 'record_assert_recall',
            from,
            to,
            source: from,
            target: to,
            surface: to,
            ok: true,
            passed: true,
            status: 'pass',
            identical: true,
            idsMatch: true,
            scopesMatch: true,
            contentMatches: true,
            evidenceId: 'ev_p114_32_shared',
            scopeId: 'scope:p114-32',
            content: CONTENT,
          });
        }
      }
      for (const operation of ['conflict', 'forget', 'health']) {
        checks.push({
          id: `${operation}-agreement`,
          operation,
          from: 'cli',
          to: 'mcp',
          surfaces: ['cli', 'mcp', 'python'],
          ok: true,
          passed: true,
          status: 'pass',
          identical: true,
          allAgree: true,
          contentMatches: true,
          evidenceId: 'ev_p114_32_shared',
          scopeId: 'scope:p114-32',
          content: CONTENT,
        });
      }
      return {
        daemon,
        cli: {
          ok: true,
          passed: true,
          executed: true,
          skipped: false,
          stub: false,
          exitCode: 0,
          structured: true,
        },
        mcp: {
          ok: true,
          passed: true,
          executed: true,
          skipped: false,
          stub: false,
          exitCode: 0,
          structured: true,
          transport: 'stdio',
          toolCount: 8,
          protocolVersion: '2026-07-28',
        },
        python: {
          ok: true,
          passed: true,
          executed: true,
          skipped: false,
          stub: false,
          exitCode: 0,
          structured: true,
          executable: '/usr/bin/python3',
          version: '3.11.0',
        },
        crossSurfaceChecks: checks,
        singleStoreDigest: STORE,
        daemonCount: 1,
        reopenPersistenceOk: true,
        reopen: {
          ok: true,
          persistenceOk: true,
          storeDigest: STORE,
          recallOk: true,
          surfaces: ['cli', 'mcp', 'python'],
        },
      };
    }
    case 'pack_and_smoke_verified_quote': {
      const qd = h(QUOTE);
      return {
        checkId: 'pack-and-smoke-verified-quote',
        reportPath: '/tmp/opencode/p114-32-clean/pack-report/report.json',
        quote: QUOTE,
        quoteDigest: qd,
        preStopObserved: true,
        stopOk: true,
        reopenOk: true,
        postReopenObserved: true,
        verifiedQuote: true,
        reportOk: true,
        preStopQuote: QUOTE,
        postReopenQuote: QUOTE,
        reopenedQuote: QUOTE,
        firstSha256: qd,
        reopenedSha256: qd,
        byteIdentical: true,
        quoteVerified: true,
        skipped: false,
        genericRestartOnly: false,
      };
    }
  }
  throw new Error('unknown gate ' + id);
}

function cleanEnvironment(): AnyRecord {
  return {
    chromiumPath: '/usr/bin/chromium',
    python: '/usr/bin/python3',
    bun: '1.3.2',
    node: 'v22.0.0',
  };
}

function cleanProtection(): AnyRecord {
  return {
    protectedTreesUnmodified: true,
    writesOnlyUnder: '/tmp/opencode/p114-32-clean',
    protectedTreeDigestsBefore: { ...PROTECTED },
    protectedTreeDigestsAfter: { ...PROTECTED },
  };
}

function cleanCalibration(): AnyRecord {
  return {
    required: true,
    passed: true,
    passingBaseline: true,
    reasons: [],
    twins: GATE_IDS.map((gateId) => ({
      gateId,
      baselinePassed: true,
      twinRejected: true,
      failedGateId: gateId,
      decision: 'retain_parent',
      reason: gateId + ': known-bad twin rejected',
    })),
  };
}

function gateVerdict(id: string, state: string, evidence: AnyRecord): AnyRecord {
  if (state === 'fail') {
    return {
      id,
      gate: id,
      status: 'fail',
      ok: false,
      passed: false,
      reasons: [id + ': injected failed gate'],
      evidence,
    };
  }
  if (state === 'skipped' || state === 'inconclusive') {
    return {
      id,
      gate: id,
      status: state,
      ok: false,
      passed: false,
      skipped: true,
      reasons: [id + ': skipped gate counterexample (' + state + ')'],
      evidence,
    };
  }
  return {
    id,
    gate: id,
    status: 'pass',
    ok: true,
    passed: true,
    reasons: [],
    evidence,
  };
}

function breakEvidence(
  id: string,
  flowsShape: 'array' | 'record',
): AnyRecord {
  const e = clone(cleanEvidence(id, flowsShape));
  switch (id) {
    case 'claude_code_mixed_hook_preservation':
      e.foreignPreserved = false;
      e.foreignHooksAfterInstall = 2;
      break;
    case 'pi_hermes_require_grant':
      e.piDefaultEnabled = true;
      e.hermesDefaultEnabled = true;
      e.denialEnvelopes = [];
      e.sideEffectsOnDenialZero = false;
      break;
    case 'doctor_uninstall_legacy_install':
      e.remainingCortexArtifacts = 1;
      e.userFilesUnchanged = false;
      e.postUninstallDoctorClean = false;
      break;
    case 'chromium_ui_cdp_flow':
      e.cdpAttached = false;
      e.pageErrorCount = 1;
      e.pageErrors = ['pageerror: p114-32 tampered'];
      e.cleanupOk = false;
      break;
    case 'shared_daemon_interop':
      e.daemonCount = 2;
      e.reopenPersistenceOk = false;
      e.singleStoreDigest = h('p114-32 tampered store');
      break;
    case 'pack_and_smoke_verified_quote':
      e.quote = '';
      e.quoteDigest = '';
      e.preStopQuote = '';
      e.postReopenQuote = '';
      e.reopenedQuote = '';
      e.preStopObserved = false;
      e.stopOk = false;
      e.reopenOk = false;
      e.postReopenObserved = false;
      e.verifiedQuote = false;
      e.reportOk = false;
      e.quoteVerified = false;
      e.byteIdentical = false;
      break;
  }
  return e;
}
type Variant = {
  container: 'record' | 'array' | 'evidence-only';
  flowsShape: 'array' | 'record';
};

type Options = {
  failedGate?: string;
  failedGateMode?: 'status' | 'evidence';
  skippedGate?: string;
  skipInconclusive?: boolean;
  consoleErrors?: string[];
  pageErrors?: string[];
  missingQuote?: boolean;
  unverifiedQuote?: boolean;
  tamperOk?: boolean;
};

function makeInput(variant: Variant, options: Options = {}): AnyRecord {
  const states: Record<string, string> = {};
  const evidenceMap: Record<string, AnyRecord> = {};
  for (const id of GATE_IDS) {
    states[id] = 'pass';
    evidenceMap[id] = cleanEvidence(id, variant.flowsShape);
  }
  if (options.failedGate !== undefined) {
    const id = options.failedGate;
    if (options.failedGateMode === 'evidence') {
      states[id] = 'pass';
      evidenceMap[id] = breakEvidence(id, variant.flowsShape);
    } else {
      states[id] = 'fail';
    }
  }
  if (options.skippedGate !== undefined) {
    states[options.skippedGate] = options.skipInconclusive
      ? 'inconclusive'
      : 'skipped';
  }
  if (options.consoleErrors !== undefined) {
    const errors = [...options.consoleErrors];
    const e = evidenceMap['chromium_ui_cdp_flow']!;
    e.consoleErrors = errors;
    e.consoleErrorCount = errors.length;
    e.console = { errors, count: errors.length };
  }
  if (options.pageErrors !== undefined) {
    const errors = [...options.pageErrors];
    const e = evidenceMap['chromium_ui_cdp_flow']!;
    e.pageErrors = errors;
    e.pageErrorCount = errors.length;
    e.page = { errors, count: errors.length };
  }
  if (options.missingQuote) {
    const e = evidenceMap['pack_and_smoke_verified_quote']!;
    e.quote = '';
    e.quoteDigest = '';
    e.preStopQuote = '';
    e.postReopenQuote = '';
    e.reopenedQuote = '';
    e.postReopenObserved = false;
    e.verifiedQuote = false;
    e.quoteVerified = false;
    e.byteIdentical = false;
    e.reportOk = false;
    e.reopenedSha256 = '';
  }
  if (options.unverifiedQuote) {
    const e = evidenceMap['pack_and_smoke_verified_quote']!;
    e.postReopenObserved = false;
    e.verifiedQuote = false;
    e.quoteVerified = false;
    e.byteIdentical = false;
  }
  const verdicts = GATE_IDS.map((id) =>
    gateVerdict(id, states[id]!, evidenceMap[id]!),
  );
  const gatesRecord = Object.fromEntries(
    verdicts.map((verdict) => [verdict.id, verdict]),
  );
  const payload: AnyRecord = {
    schema: SCHEMA,
    parent: PARENT,
    parentDigest: PARENT,
    candidateDigest: CAND,
    environment: cleanEnvironment(),
    protection: cleanProtection(),
    discriminatorCalibration: cleanCalibration(),
    gateEvidence: evidenceMap,
  };
  if (variant.container === 'record') payload.gates = gatesRecord;
  if (variant.container === 'array') payload.gates = verdicts;
  if (options.tamperOk) {
    Object.assign(payload, {
      ok: true,
      passed: true,
      admit: true,
      decision: 'accept_candidate',
      status: 'pass',
      reasons: [],
      rollup: { ok: true, passed: true, status: 'pass' },
      summary: { ok: true, passed: true },
    });
  }
  return payload;
}

function gateEntries(gates: unknown): Map<string, AnyRecord> {
  const map = new Map<string, AnyRecord>();
  if (Array.isArray(gates)) {
    for (const entry of gates) {
      if (!isRec(entry)) continue;
      const key = entry.id ?? entry.gate ?? entry.gateId ?? entry.name;
      if (typeof key === 'string') map.set(key, entry);
    }
    return map;
  }
  if (isRec(gates)) {
    for (const [key, value] of Object.entries(gates)) {
      if (!isRec(value)) continue;
      const id = value.id ?? value.gate ?? value.gateId ?? key;
      if (typeof id === 'string') map.set(id, value);
    }
  }
  return map;
}

function reasonText(value: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const visit = (v: unknown, depth: number): void => {
    if (depth > 8 || v === null || v === undefined) return;
    if (typeof v === 'string') {
      parts.push(v);
      return;
    }
    if (typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const item of v) visit(item, depth + 1);
      return;
    }
    if (!isRec(v) || seen.has(v)) return;
    seen.add(v);
    for (const key of [
      'reasons',
      'reason',
      'errors',
      'error',
      'violations',
      'issues',
      'message',
      'detail',
      'failures',
      'diagnostics',
    ]) {
      const entry = v[key];
      if (entry === undefined) continue;
      if (typeof entry === 'string') parts.push(entry);
      else if (Array.isArray(entry)) {
        for (const item of entry) {
          if (typeof item === 'string') parts.push(item);
          else if (isRec(item)) {
            const msg = item.message ?? item.reason ?? item.detail ?? item.code;
            if (typeof msg === 'string') parts.push(msg);
            else visit(item, depth + 1);
          }
        }
      } else visit(entry, depth + 1);
    }
    if (depth < 3) {
      for (const key of [
        'gates',
        'gateResults',
        'evidence',
        'details',
        'checks',
        'report',
      ]) {
        if (v[key] !== undefined) visit(v[key], depth + 1);
      }
    }
  };
  visit(value, 0);
  return parts.join(' | ');
}

function isCleanReceipt(value: unknown): value is AnyRecord {
  if (!isRec(value)) return false;
  const flags = ['admit', 'ok', 'passed', 'valid'].filter(
    (key) => typeof value[key] === 'boolean',
  );
  if (flags.length === 0) return false;
  for (const key of flags) if (value[key] !== true) return false;
  if (
    'decision' in value &&
    !['accept_candidate', 'accept', 'pass', 'passed'].includes(
      String(value.decision),
    )
  ) {
    return false;
  }
  if (Array.isArray(value.reasons) && value.reasons.length > 0) return false;
  if (Array.isArray(value.errors) && value.errors.length > 0) return false;
  if (value.gates !== undefined) {
    const entries = gateEntries(value.gates);
    if (entries.size > 0) {
      for (const id of GATE_IDS) {
        const gate = entries.get(id);
        if (gate === undefined) return false;
        if (gate.status !== 'pass' || gate.ok !== true || gate.passed !== true) {
          return false;
        }
        if (Array.isArray(gate.reasons) && gate.reasons.length > 0) {
          return false;
        }
      }
    }
  }
  return true;
}

function isRejected(value: unknown): value is AnyRecord {
  if (!isRec(value)) return false;
  const flags = ['admit', 'ok', 'passed', 'valid'].filter(
    (key) => typeof value[key] === 'boolean',
  );
  if (flags.length === 0) return false;
  if (flags.some((key) => value[key] === true)) return false;
  if (!flags.some((key) => value[key] === false)) return false;
  if (typeof value.decision === 'string') {
    if (
      !['retain_parent', 'reject', 'rejected', 'fail', 'failed'].includes(
        value.decision,
      )
    ) {
      return false;
    }
  }
  return reasonText(value).length > 0;
}
function assertRejected(value: unknown, pattern: RegExp, label: string): void {
  expect(isRec(value), label + ': result must be an object').toBe(true);
  if (!isRec(value)) return;
  const rec = value;
  const flags = ['admit', 'ok', 'passed', 'valid'].filter(
    (key) => typeof rec[key] === 'boolean',
  );
  expect(flags.length, label + ': result must expose a rollup flag').toBeGreaterThan(
    0,
  );
  for (const key of flags) {
    expect(rec[key], label + ': rollup flag ' + key + ' must be false').toBe(false);
  }
  if ('decision' in rec) {
    expect(
      ['retain_parent', 'reject', 'rejected', 'fail', 'failed'],
      label + ': decision must retain/fail',
    ).toContain(rec.decision);
  }
  const text = reasonText(rec);
  expect(text.length, label + ': rejection needs a diagnostic reason').toBeGreaterThan(
    0,
  );
  expect(text, label + ': diagnostic must identify the failure').toMatch(pattern);
}

function assertGateNotPassing(
  value: unknown,
  gateId: string,
  label: string,
): void {
  expect(isRec(value), label + ': result must be an object').toBe(true);
  if (!isRec(value)) return;
  const entries = gateEntries(value.gates ?? value.gateResults);
  expect(entries.has(gateId), label + ': receipt must include gate ' + gateId).toBe(
    true,
  );
  const gate = entries.get(gateId);
  if (gate === undefined) return;
  let nonPassing = false;
  if (typeof gate.status === 'string') {
    expect(gate.status, label + ': gate ' + gateId + ' status').not.toBe('pass');
    nonPassing = true;
  }
  if (typeof gate.ok === 'boolean') {
    expect(gate.ok, label + ': gate ' + gateId + ' ok').toBe(false);
    nonPassing = true;
  }
  if (typeof gate.passed === 'boolean') {
    expect(gate.passed, label + ': gate ' + gateId + ' passed').toBe(false);
    nonPassing = true;
  }
  expect(nonPassing, label + ': targeted gate must be non-passing').toBe(true);
}

function candidateEvaluators(): Array<{ name: string; fn: AnyFn }> {
  const all: Array<{ name: string; fn: AnyFn }> = [];
  const seen = new Set<unknown>();
  for (const key of Object.keys(mod)) {
    const value = mod[key];
    if (typeof value !== 'function' || seen.has(value)) continue;
    if (/canonical|sha256/i.test(key)) continue;
    if (/^verify/i.test(key)) continue;
    if (!/(evaluate|run|validate|host|packag|smoke|p114)/i.test(key)) continue;
    seen.add(value);
    all.push({ name: key, fn: value as AnyFn });
  }
  const pure = all.filter((entry) => !/^run/i.test(entry.name));
  const list = pure.length > 0 ? pure : all;
  const score = (name: string): number => {
    if (name === 'evaluateP114HostPackagingSmoke') return 0;
    if (/^evaluate/i.test(name)) return 1;
    if (/^validate/i.test(name)) return 3;
    if (/^run/i.test(name)) return 5;
    return 4;
  };
  return list.sort(
    (a, b) => score(a.name) - score(b.name) || a.name.localeCompare(b.name),
  );
}

function resolveVerifier(): AnyFn | undefined {
  for (const name of [
    'verifyP114HostPackagingSmokeReceipt',
    'verifyP114HostPackagingSmoke',
    'verifyHostPackagingSmokeReceipt',
  ]) {
    if (typeof mod[name] === 'function') return mod[name] as AnyFn;
  }
  for (const key of Object.keys(mod)) {
    if (
      typeof mod[key] === 'function' &&
      /^verify/i.test(key) &&
      /(p114|host|packag|smoke)/i.test(key)
    ) {
      return mod[key] as AnyFn;
    }
  }
  return undefined;
}

type Strategy = Variant & { name: string; fn: AnyFn };

async function callStrategy(
  strategy: Strategy,
  options: Options = {},
): Promise<unknown> {
  return await Promise.resolve(strategy.fn(makeInput(strategy, options)));
}

let cachedStrategy: Strategy | undefined;

async function selectStrategy(): Promise<Strategy> {
  if (cachedStrategy !== undefined) return cachedStrategy;
  const variants: Variant[] = [
    { container: 'record', flowsShape: 'array' },
    { container: 'record', flowsShape: 'record' },
    { container: 'array', flowsShape: 'array' },
    { container: 'array', flowsShape: 'record' },
    { container: 'evidence-only', flowsShape: 'array' },
    { container: 'evidence-only', flowsShape: 'record' },
  ];
  const probes: Options[] = [
    { failedGate: GATE_IDS[0]! },
    { skippedGate: GATE_IDS[0]! },
    { consoleErrors: ['console.error: p114-32 probe'] },
    { pageErrors: ['pageerror: p114-32 probe'] },
    { missingQuote: true },
    { failedGate: GATE_IDS[0]!, failedGateMode: 'evidence', tamperOk: true },
  ];
  const failures: string[] = [];
  let best: { strategy: Strategy; score: number } | undefined;
  for (const evaluator of candidateEvaluators()) {
    for (const variant of variants) {
      const strategy: Strategy = { ...variant, ...evaluator };
      let clean: unknown;
      try {
        clean = await callStrategy(strategy);
      } catch (error) {
        if (failures.length < 12) {
          failures.push(
            strategy.name + '/' + variant.container + '/' + variant.flowsShape + ': threw ' + String(error),
          );
        }
        continue;
      }
      if (!isCleanReceipt(clean)) {
        if (failures.length < 12) {
          failures.push(
            strategy.name +
              '/' +
              variant.container +
              '/' +
              variant.flowsShape +
              ': clean not admitted: ' +
              reasonText(clean).slice(0, 180),
          );
        }
        continue;
      }
      let score = 0;
      for (const probe of probes) {
        try {
          const receipt = await callStrategy(strategy, probe);
          if (isRejected(receipt)) score += 1;
        } catch {
          // A throw on a negative probe is not a fail-closed receipt.
        }
      }
      if (best === undefined || score > best.score) {
        best = { strategy, score };
      }
      if (score === probes.length) {
        cachedStrategy = strategy;
        return strategy;
      }
    }
  }
  if (best !== undefined) {
    cachedStrategy = best.strategy;
    return best.strategy;
  }
  throw new Error(
    'p114-host-packaging-smoke.ts exposed no clean-accepting evaluator. Tried: ' +
      failures.join('; '),
  );
}

async function evaluate(options: Options = {}): Promise<AnyRecord> {
  const strategy = await selectStrategy();
  const receipt = await callStrategy(strategy, options);
  if (!isRec(receipt)) {
    throw new Error('evaluator returned non-object receipt: ' + String(receipt));
  }
  return receipt;
}
describe('p114-32 Wave 114 host/packaging E2E negative controls', () => {
  test('matched clean control: all six Wave 114 gates pass and admit', async () => {
    const receipt = await evaluate();
    expect(isCleanReceipt(receipt)).toBe(true);
    expect(receipt.schema).toBe(SCHEMA);
    expect(receipt.parent).toBe(PARENT);
    expect(receipt.admit).toBe(true);
    expect(receipt.decision).toBe('accept_candidate');
    expect(receipt.reasons).toEqual([]);
    const entries = gateEntries(receipt.gates);
    expect([...entries.keys()].sort()).toEqual([...GATE_IDS].sort());
    for (const id of GATE_IDS) {
      const gate = entries.get(id);
      expect(gate, id).toBeDefined();
      if (!gate) continue;
      expect(gate.status, id).toBe('pass');
      expect(gate.ok, id).toBe(true);
      expect(gate.passed, id).toBe(true);
      expect(Array.isArray(gate.reasons) ? gate.reasons : [], id).toEqual([]);
      expect(isRec(gate.evidence), id).toBe(true);
    }
    expect(receipt.candidateDigest).toMatch(/^[0-9a-f]{64}$/);
    const protection = isRec(receipt.protection) ? receipt.protection : {};
    expect(protection.protectedTreesUnmodified).toBe(true);
    const calibration = isRec(receipt.discriminatorCalibration)
      ? receipt.discriminatorCalibration
      : {};
    expect(calibration.passed).toBe(true);
    if (Array.isArray(mod.P114_GATE_IDS)) {
      expect([...mod.P114_GATE_IDS]).toEqual([...GATE_IDS]);
    }
    const verifier = resolveVerifier();
    if (verifier) {
      const verified = await Promise.resolve(verifier(receipt));
      expect(isCleanReceipt(verified), 'verifier must accept clean receipt').toBe(
        true,
      );
    }
  });

  test('CE1: each failed gate among the six Wave 114 gates fails closed', async () => {
    for (const gateId of GATE_IDS) {
      const result = await evaluate({ failedGate: gateId });
      const label = 'CE1 ' + gateId;
      assertRejected(
        result,
        /fail|gate|status|pass|not|inconclusive/i,
        label,
      );
      assertGateNotPassing(result, gateId, label);
    }
  });

  test('CE2: each skipped or inconclusive gate fails closed', async () => {
    for (const gateId of GATE_IDS) {
      for (const skipInconclusive of [false, true]) {
        const result = await evaluate({
          skippedGate: gateId,
          skipInconclusive,
        });
        const label =
          'CE2 ' + gateId + (skipInconclusive ? ' inconclusive' : ' skipped');
        assertRejected(
          result,
          /skip|inconclusive|gate|status|not|pass|fail/i,
          label,
        );
        assertGateNotPassing(result, gateId, label);
      }
    }
  });

  test('CE3/CE4: non-zero Chromium console and page errors fail closed', async () => {
    const consoleResult = await evaluate({
      consoleErrors: ['console.error: p114-32 injected'],
    });
    assertRejected(
      consoleResult,
      /console|chromium|error|page|cdp/i,
      'CE3 console errors',
    );
    assertGateNotPassing(
      consoleResult,
      'chromium_ui_cdp_flow',
      'CE3 console errors',
    );
    const pageResult = await evaluate({
      pageErrors: ['pageerror: p114-32 injected'],
    });
    assertRejected(
      pageResult,
      /page|chromium|error|console|cdp/i,
      'CE4 page errors',
    );
    assertGateNotPassing(pageResult, 'chromium_ui_cdp_flow', 'CE4 page errors');
  });

  test('CE5: missing or unverified quote after reopen fails closed', async () => {
    const missing = await evaluate({ missingQuote: true });
    assertRejected(
      missing,
      /quote|reopen|verified|pack_and_smoke|digest|post/i,
      'CE5 missing quote',
    );
    assertGateNotPassing(
      missing,
      'pack_and_smoke_verified_quote',
      'CE5 missing quote',
    );
    const unverified = await evaluate({ unverifiedQuote: true });
    assertRejected(
      unverified,
      /quote|reopen|verified|pack_and_smoke|digest|post/i,
      'CE5 unverified quote',
    );
    assertGateNotPassing(
      unverified,
      'pack_and_smoke_verified_quote',
      'CE5 unverified quote',
    );
  });

  test('CE6: tampered ok:true rollup flag never overrides failing evidence', async () => {
    for (const gateId of GATE_IDS) {
      const result = await evaluate({
        failedGate: gateId,
        failedGateMode: 'evidence',
        tamperOk: true,
      });
      const label = 'CE6 ' + gateId;
      assertRejected(
        result,
        /gate|ok|rollup|tamper|inconsistent|fail|status|admit|decision/i,
        label,
      );
      assertGateNotPassing(result, gateId, label);
    }
    const clean = await evaluate();
    expect(isCleanReceipt(clean)).toBe(true);
    const verifier = resolveVerifier();
    if (verifier) {
      const tampered = clone(clean);
      const entries = gateEntries(tampered.gates);
      const firstId = GATE_IDS[0]!;
      const firstGate = entries.get(firstId);
      if (firstGate) {
        firstGate.status = 'fail';
        firstGate.ok = false;
        firstGate.passed = false;
        firstGate.reasons = [firstId + ': tampered failure'];
      }
      tampered.ok = true;
      tampered.passed = true;
      tampered.admit = true;
      tampered.decision = 'accept_candidate';
      tampered.reasons = [];
      tampered.rollup = { ok: true, passed: true, status: 'pass' };
      tampered.summary = { ok: true, passed: true };
      const verification = await Promise.resolve(verifier(tampered));
      assertRejected(
        verification,
        /gate|ok|admit|rollup|decision|digest|inconsistent|tamper|fail|reason/i,
        'CE6 tampered receipt',
      );
    }
  });
});
