import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const MODULE_CANDIDATES = [
  'scripts/release/lib.ts',
  'scripts/release/reopen-quote.ts',
  'scripts/release/service-reopen-quote.ts',
  'scripts/release/verified-quote.ts',
  'scripts/release/reopen-verified-quote.ts',
];
const PREFERRED_VERIFIER_NAMES = [
  'verifyReopenVerifiedQuote',
  'verifyVerifiedQuoteReopen',
  'verifyStopReopenVerifiedQuote',
  'verifyPackSmokeReopenQuote',
  'verifyPackAndSmokeReopenQuote',
  'verifyServiceReopenQuote',
  'verifyReopenQuoteEvidence',
  'verifyReleaseReopenQuote',
  'verifyReopenQuote',
];

const QUOTE = 'P114-30 release policy: release trains leave Friday at 14:00 UTC.';
const OTHER_QUOTE = 'P114-30 release policy: release trains leave Saturday at 09:30 UTC.';
const EVIDENCE_ID = 'ev_p114_30_reopen_quote';
const SOURCE_URI = 'note://p114-30-release-policy';

function sha256(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

interface ObservedQuote {
  observed: boolean;
  verified: boolean;
  verifiedQuote: boolean;
  quote: string;
  quoteDigest: string;
  evidenceId: string;
  sourceUri: string;
  items: Array<Record<string, unknown>>;
  citations: Array<Record<string, unknown>>;
}

interface ReopenQuoteEvidence {
  checkId: string;
  reportPath: string;
  quote: string;
  quoteDigest: string;
  evidenceId: string;
  evidence: { evidenceId: string; sourceUri: string; quote: string; content: string; quoteDigest: string };
  provenance: { evidenceId: string; sourceUri: string; quote: string; quoteDigest: string };
  preStop: ObservedQuote;
  stop: { ok: boolean };
  reopen: { ok: boolean };
  postReopen: ObservedQuote;
  forget: {
    requested: boolean;
    forgotten: boolean;
    evidenceId: string;
    quote: string;
    afterReopen: { items: Array<Record<string, unknown>>; staleHit?: boolean };
  };
  preStopObserved: boolean;
  stopOk: boolean;
  reopenOk: boolean;
  postReopenObserved: boolean;
  verifiedQuote: boolean;
  reportOk: boolean;
}

function observedClean(): ObservedQuote {
  const quoteDigest = sha256(QUOTE);
  return {
    observed: true,
    verified: true,
    verifiedQuote: true,
    quote: QUOTE,
    quoteDigest,
    evidenceId: EVIDENCE_ID,
    sourceUri: SOURCE_URI,
    items: [
      {
        id: EVIDENCE_ID,
        type: 'evidence',
        content: QUOTE,
        quote: QUOTE,
        quoteDigest,
        evidenceId: EVIDENCE_ID,
        sourceUri: SOURCE_URI,
        forgotten: false,
        verifiedQuote: true,
      },
    ],
    citations: [{ evidenceId: EVIDENCE_ID, quote: QUOTE, quoteDigest, verified: true }],
  };
}

function cleanEvidence(): ReopenQuoteEvidence {
  const quoteDigest = sha256(QUOTE);
  return {
    checkId: 'service_reopen_verified_quote',
    reportPath: '/tmp/opencode/cortex-pack-p114-30/report/report.json',
    quote: QUOTE,
    quoteDigest,
    evidenceId: EVIDENCE_ID,
    evidence: {
      evidenceId: EVIDENCE_ID,
      sourceUri: SOURCE_URI,
      quote: QUOTE,
      content: QUOTE,
      quoteDigest,
    },
    provenance: {
      evidenceId: EVIDENCE_ID,
      sourceUri: SOURCE_URI,
      quote: QUOTE,
      quoteDigest,
    },
    preStop: observedClean(),
    stop: { ok: true },
    reopen: { ok: true },
    postReopen: observedClean(),
    forget: {
      requested: true,
      forgotten: true,
      evidenceId: EVIDENCE_ID,
      quote: QUOTE,
      afterReopen: { items: [], staleHit: false },
    },
    preStopObserved: true,
    stopOk: true,
    reopenOk: true,
    postReopenObserved: true,
    verifiedQuote: true,
    reportOk: true,
  };
}

function cloneEvidence(value: ReopenQuoteEvidence): ReopenQuoteEvidence {
  return JSON.parse(JSON.stringify(value)) as ReopenQuoteEvidence;
}

type Verifier = (evidence: unknown) => unknown;

interface ResolvedVerifier {
  name: string;
  modulePath: string;
  fn: Verifier;
}

interface Verdict {
  ok: boolean;
  reasons: string[];
  threw?: string;
}

function exportNames(source: string): string[] {
  const names = new Set<string>();
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim();
    let prefix = '';
    if (line.startsWith('export async function ')) prefix = 'export async function ';
    else if (line.startsWith('export function ')) prefix = 'export function ';
    else if (line.startsWith('export const ')) prefix = 'export const ';
    else continue;
    let rest = line.slice(prefix.length).trim();
    const stops = [rest.indexOf('('), rest.indexOf('='), rest.indexOf(':')].filter((index) => index >= 0);
    if (stops.length > 0) rest = rest.slice(0, Math.min(...stops));
    const name = rest.trim();
    if (name.length > 0) names.add(name);
  }
  return [...names];
}

let cachedVerifier: ResolvedVerifier | undefined;

async function resolveVerifier(): Promise<ResolvedVerifier> {
  if (cachedVerifier !== undefined) return cachedVerifier;
  for (const relativePath of MODULE_CANDIDATES) {
    const modulePath = join(REPO_ROOT, relativePath);
    if (!existsSync(modulePath)) continue;
    const source = readFileSync(modulePath, 'utf8');
    const discovered = exportNames(source).filter((name) => {
      const lower = name.toLowerCase();
      return lower.includes('reopen') && (lower.includes('quote') || lower.includes('verif'));
    });
    const ordered = [
      ...PREFERRED_VERIFIER_NAMES,
      ...discovered.filter((name) => !PREFERRED_VERIFIER_NAMES.includes(name)),
    ];
    const mod = (await import(pathToFileURL(modulePath).href)) as Record<string, unknown>;
    for (const name of ordered) {
      const fn = mod[name];
      if (typeof fn === 'function') {
        cachedVerifier = { name, modulePath, fn: fn as Verifier };
        return cachedVerifier;
      }
    }
  }
  throw new Error(
    'No stop/reopen verified-quote verifier export found in scripts/release modules; expected a function such as verifyServiceReopenQuote in scripts/release/lib.ts',
  );
}

function readVerdict(raw: unknown): { ok: boolean; reasons: string[] } {
  if (typeof raw === 'boolean') return { ok: raw, reasons: raw ? [] : ['boolean_false'] };
  if (raw !== null && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const okCandidate = rec['ok'] ?? rec['passed'] ?? rec['valid'];
    const ok = okCandidate === true;
    const reasons: string[] = [];
    for (const key of ['reasonCodes', 'errors', 'reasons', 'failures', 'problems', 'diagnostics']) {
      const value = rec[key];
      if (Array.isArray(value)) {
        for (const item of value) reasons.push(typeof item === 'string' ? item : JSON.stringify(item));
      } else if (typeof value === 'string' && value.trim().length > 0) {
        reasons.push(value);
      }
    }
    if (typeof rec['reason'] === 'string' && (rec['reason'] as string).trim().length > 0) {
      reasons.push(rec['reason'] as string);
    }
    if (!ok && reasons.length === 0) {
      for (const [key, value] of Object.entries(rec)) {
        if (value === false) reasons.push(key);
      }
    }
    return { ok, reasons };
  }
  return { ok: false, reasons: ['missing_boolean_verdict'] };
}

function evaluate(fn: Verifier, evidence: unknown): Verdict {
  try {
    return readVerdict(fn(evidence));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reasons: [message], threw: message };
  }
}

function expectFailClosed(verdict: Verdict, label: string, keywords: string[]): void {
  expect(verdict.ok, `${label}: verifier must fail closed`).toBe(false);
  expect(verdict.reasons.length, `${label}: verifier must report a diagnostic reason`).toBeGreaterThan(0);
  const diagnostic = verdict.reasons.join(' | ').toLowerCase();
  const matched = keywords.some((keyword) => diagnostic.includes(keyword.toLowerCase()));
  expect(
    matched,
    `${label}: diagnostic should mention one of ${keywords.join(', ')} but was ${diagnostic}`,
  ).toBe(true);
}

describe('p114-30 pack-and-smoke stop/reopen verified-quote negative', () => {
  test('matched clean control: complete stop/reopen verified quote PASSES', async () => {
    const { fn, name } = await resolveVerifier();
    const clean = evaluate(fn, cleanEvidence());
    expect(clean.threw, `${name} threw on clean evidence: ${clean.threw ?? ''}`).toBeUndefined();
    expect(clean.ok, `${name} rejected matched clean evidence: ${clean.reasons.join(', ')}`).toBe(true);
    expect(clean.reasons).toEqual([]);
  });

  test('release script/lib wiring guard: stop/reopen verified quote digest check is present', () => {
    const script = readFileSync(join(REPO_ROOT, 'scripts/release/pack-and-smoke.ts'), 'utf8');
    const modules = MODULE_CANDIDATES.filter((relativePath) => existsSync(join(REPO_ROOT, relativePath)))
      .map((relativePath) => readFileSync(join(REPO_ROOT, relativePath), 'utf8'))
      .join('\n');
    const normalized = `${script}\n${modules}`.toLowerCase().replaceAll('_', '');
    expect(normalized).toContain('reopen');
    expect(normalized).toContain('stop');
    expect(normalized).toContain('verifiedquote');
    expect(normalized).toContain('quotedigest');
  });

  test('C1a: missing quote after reopen FAILS closed', async () => {
    const { fn } = await resolveVerifier();
    const mutant = cloneEvidence(cleanEvidence());
    mutant.postReopenObserved = false;
    mutant.verifiedQuote = false;
    mutant.postReopen = {
      observed: false,
      verified: false,
      verifiedQuote: false,
      quote: '',
      quoteDigest: '',
      evidenceId: EVIDENCE_ID,
      sourceUri: SOURCE_URI,
      items: [],
      citations: [],
    };
    expectFailClosed(evaluate(fn, mutant), 'C1a', ['missing', 'reopen', 'quote', 'verified', 'observed']);
    expect(evaluate(fn, cleanEvidence()).ok).toBe(true);
  });

  test('C1b: unverified quote after reopen FAILS closed', async () => {
    const { fn } = await resolveVerifier();
    const mutant = cloneEvidence(cleanEvidence());
    mutant.verifiedQuote = false;
    mutant.postReopen.verified = false;
    mutant.postReopen.verifiedQuote = false;
    mutant.postReopen.citations = [
      { evidenceId: EVIDENCE_ID, quote: QUOTE, quoteDigest: sha256(QUOTE), verified: false },
    ];
    mutant.postReopen.items[0] = {
      ...(mutant.postReopen.items[0] ?? {}),
      verified: false,
      verifiedQuote: false,
    };
    expectFailClosed(evaluate(fn, mutant), 'C1b', ['unverified', 'verified', 'reopen', 'quote']);
    expect(evaluate(fn, cleanEvidence()).ok).toBe(true);
  });

  test('C2a: mismatched provenance quote text FAILS closed', async () => {
    const { fn } = await resolveVerifier();
    const mutant = cloneEvidence(cleanEvidence());
    mutant.provenance.quote = OTHER_QUOTE;
    mutant.provenance.quoteDigest = sha256(OTHER_QUOTE);
    expectFailClosed(evaluate(fn, mutant), 'C2a', ['provenance', 'mismatch', 'quote', 'evidence']);
    expect(evaluate(fn, cleanEvidence()).ok).toBe(true);
  });

  test('C2b: mismatched evidence quote text FAILS closed', async () => {
    const { fn } = await resolveVerifier();
    const mutant = cloneEvidence(cleanEvidence());
    const otherDigest = sha256(OTHER_QUOTE);
    mutant.evidence.quote = OTHER_QUOTE;
    mutant.evidence.content = `Policy fact: ${OTHER_QUOTE}`;
    mutant.evidence.quoteDigest = otherDigest;
    mutant.postReopen.items[0] = {
      ...(mutant.postReopen.items[0] ?? {}),
      content: `Policy fact: ${OTHER_QUOTE}`,
      quote: OTHER_QUOTE,
      quoteDigest: otherDigest,
    };
    expectFailClosed(evaluate(fn, mutant), 'C2b', ['evidence', 'mismatch', 'quote']);
    expect(evaluate(fn, cleanEvidence()).ok).toBe(true);
  });

  test('C3: stale hit surviving after forget and reopen FAILS closed', async () => {
    const { fn } = await resolveVerifier();
    const mutant = cloneEvidence(cleanEvidence());
    mutant.forget.afterReopen.items = [
      {
        id: EVIDENCE_ID,
        type: 'evidence',
        content: QUOTE,
        quote: QUOTE,
        quoteDigest: sha256(QUOTE),
        evidenceId: EVIDENCE_ID,
        sourceUri: SOURCE_URI,
        forgotten: true,
        staleHit: true,
      },
    ];
    mutant.forget.afterReopen.staleHit = false;
    expectFailClosed(evaluate(fn, mutant), 'C3', ['stale', 'forget', 'hit', 'reopen', 'quote']);
    expect(evaluate(fn, cleanEvidence()).ok).toBe(true);
  });
});
