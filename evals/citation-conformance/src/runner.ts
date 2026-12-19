/**
 * Wave 47 / Group E-19 — Citation Conformance & Verbatim Quote Coverage eval.
 *
 * Measures every doc 22 §3 citation-conformance metric against the real core
 * verifier:
 *
 *   - evidenceResolutionRate        resolved citations / attempted citations
 *   - verbatimQuoteCoverage         quoted evidence-derived beliefs / all
 *   - unquotedBeliefRate            unquoted evidence-derived beliefs / all
 *   - unresolvedCitationRate        failed attempts / total attempts, broken
 *                                    down by exact cause
 *                                   (quote_not_found, quote_not_verbatim,
 *                                    parent_missing, parent_cross_scope,
 *                                    parent_retracted, parent_mismatch)
 *   - misattributionRejectionRate   misattributed quotes rejected (positive
 *                                    control: pinned quote accepted)
 *   - nonVerbatimRejectionRate      paraphrased quotes rejected (positive
 *                                    control: exact quote accepted)
 *   - staleCitationRate             citations stale after retraction/deletion
 *                                    or `as_of` filtering
 *   - quoteDroppedDenominator       dropped / extracted ratio helper
 *
 * Emits a verified `cortex/benchmark-manifest@1` (doc 22 §1.1) with exact
 * Wilson 95% confidence intervals on every binary rate (doc 22 §1.2).
 *
 * Zero new `CORTEX_*` env vars, zero network, deterministic fictional corpus.
 */

import { cpus, totalmem } from "node:os";

import {
  CortexEngine,
  CortexError,
  generateKeypair,
  isEvidenceStatusAlive,
  type BeliefRecord,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  BENCHMARK_MANIFEST_SCHEMA,
  buildBenchmarkManifest,
  canonicalJson,
  sha256Hex,
  verifyBenchmarkManifest,
  type BenchmarkFlagValue,
  type BenchmarkManifest,
  type BenchmarkProfile,
  type DatasetReceipt,
  type RunAccountingReceipt,
  type RunEnvironmentReceipt,
  type SuiteResultReceipt,
  type VerifyBenchmarkManifestResult,
} from "../../credibility/src/manifest.ts";
import { lowSampleWarning, wilsonCi95 } from "../../credibility/src/stats.ts";

// ---------------------------------------------------------------------------
// Cause taxonomy and rate primitives
// ---------------------------------------------------------------------------

export const CITATION_CAUSES = [
  "quote_not_found",
  "quote_not_verbatim",
  "parent_missing",
  "parent_cross_scope",
  "parent_retracted",
  "parent_mismatch",
] as const;

export type CitationCause = (typeof CITATION_CAUSES)[number];

const CITATION_CAUSE_SET: ReadonlySet<string> = new Set(CITATION_CAUSES);

export interface RateStat {
  passed: number;
  n: number;
  rate: number;
  ci95: [number, number];
  lowSampleWarning: boolean;
}

/** Exact `(passed, n)`, rate and Wilson 95% CI; an empty denominator is honest. */
export function rateStat(passed: number, n: number): RateStat {
  if (!Number.isFinite(n) || n <= 0) {
    return { passed: Math.max(0, passed), n: Math.max(0, n), rate: 0, ci95: [0, 1], lowSampleWarning: true };
  }
  const clamped = Math.max(0, Math.min(n, passed));
  const ci95 = wilsonCi95(clamped, n);
  return {
    passed: clamped,
    n,
    rate: clamped / n,
    ci95,
    lowSampleWarning: lowSampleWarning(n),
  };
}

export interface QuoteDroppedDenominator {
  extracted: number;
  dropped: number;
  retained: number;
  /** `dropped / extracted` (0 when nothing was extracted). */
  droppedRatio: number;
  retainedRatio: number;
}

/**
 * `quoteDropped / extracted` denominator helper (doc 22 §3): quote attempts the
 * extractor produced vs those the verifier dropped. Validates the counters so
 * a report can never silently use a clipped denominator.
 */
export function quoteDroppedDenominator(extracted: number, dropped: number): QuoteDroppedDenominator {
  if (!Number.isInteger(extracted) || extracted < 0) {
    throw new Error(`quoteDroppedDenominator: extracted must be a non-negative integer (got ${extracted})`);
  }
  if (!Number.isInteger(dropped) || dropped < 0) {
    throw new Error(`quoteDroppedDenominator: dropped must be a non-negative integer (got ${dropped})`);
  }
  if (dropped > extracted) {
    throw new Error(
      `quoteDroppedDenominator: dropped (${dropped}) cannot exceed extracted (${extracted})`,
    );
  }
  return {
    extracted,
    dropped,
    retained: extracted - dropped,
    droppedRatio: extracted > 0 ? dropped / extracted : 0,
    retainedRatio: extracted > 0 ? (extracted - dropped) / extracted : 0,
  };
}

// ---------------------------------------------------------------------------
// Deterministic fictional corpus
// ---------------------------------------------------------------------------

const CLOCK_NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const AS_OF_BOUNDARY = Date.UTC(2026, 10, 1, 0, 0, 0);
const AS_OF_EVIDENCE_VALID_AT = Date.UTC(2026, 11, 1, 0, 0, 0);

const SCOPE_ID = "scope:citation-conformance";
const OTHER_SCOPE_ID = "scope:citation-conformance-other";

interface EvidenceSpec {
  key: string;
  id: string;
  scopeId: string;
  text: string;
  validAt?: number;
}

const EVIDENCE_SPECS: readonly EvidenceSpec[] = [
  {
    key: "release",
    id: "ev_cite_release_0001",
    scopeId: SCOPE_ID,
    text: "The Lanternfish Ferry departs the north pier every 45 minutes. Tickets are sold at the harbor kiosk.",
  },
  {
    key: "pricing",
    id: "ev_cite_pricing_0002",
    scopeId: SCOPE_ID,
    text: "Tier B pricing is CHF 12 per seat per month and was approved by A. Weber on 2026-09-12.",
  },
  {
    key: "fire",
    id: "ev_cite_fire_0003",
    scopeId: SCOPE_ID,
    text: "The fire drill runs quarterly on the first Tuesday of March, June, September and December.",
  },
  {
    key: "archive",
    id: "ev_cite_archive_0004",
    scopeId: SCOPE_ID,
    text: "The vault retains seven audit volumes in Cabinet C until 2029.",
  },
  {
    key: "stale",
    id: "ev_cite_stale_0005",
    scopeId: SCOPE_ID,
    text: "The old quota was 70 units before the October revision.",
  },
  {
    key: "asof",
    id: "ev_cite_asof_0006",
    scopeId: SCOPE_ID,
    text: "The as-of citation sentence is valid in November.",
    validAt: AS_OF_EVIDENCE_VALID_AT,
  },
  {
    key: "retracted",
    id: "ev_cite_retracted_0007",
    scopeId: SCOPE_ID,
    text: "Retracted conformance sentence for the cause taxonomy.",
  },
  {
    key: "foreign",
    id: "ev_cite_foreign_0008",
    scopeId: OTHER_SCOPE_ID,
    text: "The foreign scope holds a different release schedule.",
  },
];

interface ValidAssertionSpec {
  id: string;
  claimKey: string;
  content: string;
  parentKeys: string[];
  citeKey: string;
  quote: string;
  control?: "misattribution" | "non_verbatim";
  /** Track this citation for the post-mutation staleCitationRate metric. */
  trackStale?: boolean;
}

const VALID_ASSERTIONS: readonly ValidAssertionSpec[] = [
  {
    id: "valid_pinned_primary",
    claimKey: "citation#release",
    content: "The Lanternfish Ferry departs every 45 minutes.",
    parentKeys: ["release"],
    citeKey: "release",
    quote: "departs the north pier every 45 minutes",
    trackStale: true,
  },
  {
    id: "valid_pinned_second_parent",
    claimKey: "citation#pricing",
    content: "Tier B pricing is CHF 12 per seat per month.",
    parentKeys: ["release", "pricing"],
    citeKey: "pricing",
    quote: "approved by A. Weber on 2026-09-12",
    control: "misattribution",
    trackStale: true,
  },
  {
    id: "valid_exact_pricing",
    claimKey: "citation#pricing_exact",
    content: "Tier B pricing is CHF 12 per seat per month and was approved by A. Weber.",
    parentKeys: ["pricing"],
    citeKey: "pricing",
    quote: "Tier B pricing is CHF 12 per seat per month",
    control: "non_verbatim",
    trackStale: true,
  },
  {
    id: "valid_whitespace_collapsed",
    claimKey: "citation#fire",
    content: "The fire drill runs quarterly.",
    parentKeys: ["fire"],
    citeKey: "fire",
    quote: "runs quarterly  on the first\nTuesday of March",
    trackStale: true,
  },
  {
    id: "valid_archive_quote",
    claimKey: "citation#archive",
    content: "The vault retains seven audit volumes in Cabinet C.",
    parentKeys: ["archive"],
    citeKey: "archive",
    quote: "seven audit volumes in Cabinet C until 2029",
    trackStale: true,
  },
  {
    id: "valid_stale_then_retracted",
    claimKey: "citation#quota",
    content: "The old quota was 70 units.",
    parentKeys: ["stale"],
    citeKey: "stale",
    quote: "The old quota was 70 units",
    trackStale: true,
  },
  {
    id: "valid_asof_filtered",
    claimKey: "citation#asof",
    content: "The as-of citation sentence is valid in November.",
    parentKeys: ["asof"],
    citeKey: "asof",
    quote: "The as-of citation sentence is valid in November.",
    trackStale: true,
  },
];

interface UnquotedAssertionSpec {
  id: string;
  claimKey: string;
  content: string;
  parentKeys: string[];
}

const UNQUOTED_ASSERTIONS: readonly UnquotedAssertionSpec[] = [
  {
    id: "unquoted_release",
    claimKey: "citation#unquoted_release",
    content: "Ferry tickets are sold at the harbor kiosk.",
    parentKeys: ["release"],
  },
  {
    id: "unquoted_archive",
    claimKey: "citation#unquoted_archive",
    content: "Audit volumes are retained until 2029.",
    parentKeys: ["archive"],
  },
];

type RejectionCategory =
  | "quote_not_found"
  | "non_verbatim"
  | "parent_missing"
  | "parent_cross_scope"
  | "parent_retracted"
  | "parent_mismatch"
  | "misattribution";

interface RejectionSpec {
  id: string;
  claimKey: string;
  content: string;
  parentKeys: string[];
  /** Evidence key or raw id to pin the quote to. */
  citeKey?: string;
  citeId?: string;
  quote: string;
  expectedCause: CitationCause;
  category: RejectionCategory;
  requiresRetractedKey?: string;
}

const REJECTION_CASES: readonly RejectionSpec[] = [
  {
    id: "reject_quote_not_found",
    claimKey: "citation#absent",
    content: "An invented quote is refused.",
    parentKeys: ["release"],
    citeKey: "release",
    quote: "Nobody said this invented sentence.",
    expectedCause: "quote_not_found",
    category: "quote_not_found",
  },
  {
    id: "reject_non_verbatim_case",
    claimKey: "citation#case",
    content: "A case-shifted paraphrase is refused.",
    parentKeys: ["pricing"],
    citeKey: "pricing",
    quote: "tier b pricing is chf 12 per seat per month",
    expectedCause: "quote_not_verbatim",
    category: "non_verbatim",
  },
  {
    id: "reject_non_verbatim_paraphrase",
    claimKey: "citation#paraphrase",
    content: "A high-overlap paraphrase is refused.",
    parentKeys: ["archive"],
    citeKey: "archive",
    quote: "The vault retains seven audit volumes in Cabinet B until 2029.",
    expectedCause: "quote_not_verbatim",
    category: "non_verbatim",
  },
  {
    id: "reject_parent_missing",
    claimKey: "citation#parent_missing",
    content: "A quote pinned to missing evidence is refused.",
    parentKeys: ["release"],
    citeId: "ev_cite_missing_parent_9999",
    quote: "departs the north pier every 45 minutes",
    expectedCause: "parent_missing",
    category: "parent_missing",
  },
  {
    id: "reject_parent_cross_scope",
    claimKey: "citation#cross_scope",
    content: "A quote pinned to foreign-scope evidence is refused.",
    parentKeys: ["release"],
    citeKey: "foreign",
    quote: "The foreign scope holds a different release schedule.",
    expectedCause: "parent_cross_scope",
    category: "parent_cross_scope",
  },
  {
    id: "reject_parent_retracted",
    claimKey: "citation#parent_retracted",
    content: "A quote pinned to retracted evidence is refused.",
    parentKeys: ["release"],
    citeKey: "retracted",
    quote: "Retracted conformance sentence for the cause taxonomy.",
    expectedCause: "parent_retracted",
    category: "parent_retracted",
    requiresRetractedKey: "retracted",
  },
  {
    id: "reject_parent_mismatch",
    claimKey: "citation#parent_mismatch",
    content: "A quote pinned to a non-parent evidence record is refused.",
    parentKeys: ["release"],
    citeKey: "pricing",
    quote: "Tier B pricing is CHF 12 per seat per month",
    expectedCause: "parent_mismatch",
    category: "misattribution",
    requiresRetractedKey: "retracted",
  },
  {
    id: "reject_misattributed_inside_parents",
    claimKey: "citation#misattributed",
    content: "A quote attributed to the wrong sibling parent is refused.",
    parentKeys: ["release", "pricing"],
    citeKey: "release",
    quote: "approved by A. Weber on 2026-09-12",
    expectedCause: "quote_not_found",
    category: "misattribution",
    requiresRetractedKey: "retracted",
  },
];

const CORPUS_CONTENT_SHA256 = sha256Hex(
  canonicalJson({
    schema: "cortex/citation-conformance-corpus@1",
    evidence: EVIDENCE_SPECS,
    valid: VALID_ASSERTIONS,
    unquoted: UNQUOTED_ASSERTIONS,
    rejections: REJECTION_CASES,
  }),
);
const CORPUS_SPLIT_HASH = sha256Hex(canonicalJson({ scope: SCOPE_ID, cases: "deterministic-v1" }));

// ---------------------------------------------------------------------------
// Outcome and metric shapes
// ---------------------------------------------------------------------------

export interface CitationAttemptOutcome {
  id: string;
  evidenceId?: string;
  quote: string;
  expected: "accept" | "reject";
  expectedCause?: CitationCause;
  accepted: boolean;
  actualCause?: CitationCause | "other";
  category: RejectionCategory | "valid";
  control?: "misattribution" | "non_verbatim";
}

export interface StaleCitationRecord {
  id: string;
  evidenceId: string;
  beliefId?: string;
  quote: string;
}

export type StaleReason = "retracted_or_deleted" | "as_of_filtered" | "belief_inactive";

export interface StaleCitationEvaluation {
  id: string;
  stale: boolean;
  reason?: StaleReason;
}

/** Classify one tracked citation against current evidence/belief state. */
export function evaluateStaleCitation(
  engine: CortexEngine,
  scopeId: string,
  citation: StaleCitationRecord,
  asOf?: number,
): StaleCitationEvaluation {
  const evidence = engine.getEvidence(citation.evidenceId);
  if (!evidence || evidence.scopeId !== scopeId || !isEvidenceStatusAlive(evidence.status)) {
    return { id: citation.id, stale: true, reason: "retracted_or_deleted" };
  }
  if (
    asOf !== undefined &&
    evidence.validAt !== undefined &&
    evidence.validAt > asOf
  ) {
    return { id: citation.id, stale: true, reason: "as_of_filtered" };
  }
  if (citation.beliefId !== undefined) {
    const belief = engine.getBelief(citation.beliefId);
    if (
      !belief ||
      belief.standing === "retracted" ||
      belief.standing === "superseded" ||
      belief.expiredAt !== undefined
    ) {
      return { id: citation.id, stale: true, reason: "belief_inactive" };
    }
  }
  return { id: citation.id, stale: false };
}

export interface CauseBreakdownEntry {
  cause: CitationCause;
  count: number;
  shareOfUnresolved: number;
  rateOfAttempts: RateStat;
}

export interface CitationConformanceControls {
  misattributionPositiveControl: {
    id: string;
    passed: boolean;
    detail: string;
  };
  nonVerbatimPositiveControl: {
    id: string;
    passed: boolean;
    detail: string;
  };
  staleCitationPositiveControl: {
    freshCount: number;
    total: number;
    passed: boolean;
  };
}

export interface CitationConformanceMetrics {
  /** Citations resolving to their intended evidence / all attempted citations. */
  evidenceResolutionRate: RateStat;
  /** Evidence-derived beliefs with >=1 verified quote / all evidence-derived beliefs. */
  verbatimQuoteCoverage: RateStat;
  /** Evidence-derived beliefs with no quote / all evidence-derived beliefs. */
  unquotedBeliefRate: RateStat;
  /** Failed citation attempts / total attempts, with exact cause breakdown. */
  unresolvedCitationRate: RateStat;
  unresolvedCauses: CauseBreakdownEntry[];
  /** Wrong-evidence_id quotes rejected / misattribution attempts (must be 100%). */
  misattributionRejectionRate: RateStat;
  /** Paraphrased quotes rejected / non-verbatim attempts (must be 100%). */
  nonVerbatimRejectionRate: RateStat;
  /** Citations stale after retraction/deletion or as_of filtering / tracked. */
  staleCitationRate: RateStat;
  staleBreakdown: Record<StaleReason, number>;
  quoteDroppedDenominator: QuoteDroppedDenominator;
}

export interface CitationConformanceRun {
  generatedAt: string;
  scopeId: string;
  embedderId: string;
  embedderDim: number;
  corpus: {
    evidenceRecords: number;
    attemptedCitations: number;
    evidenceDerivedBeliefs: number;
    contentSha256: string;
  };
  attempts: CitationAttemptOutcome[];
  staleCitations: StaleCitationEvaluation[];
  metrics: CitationConformanceMetrics;
  controls: CitationConformanceControls;
  manifest: BenchmarkManifest;
  verification: VerifyBenchmarkManifestResult;
}

export interface CitationConformanceOptions {
  generatedAt?: string;
  gitCommit?: string;
  gitDirty?: boolean;
  cortexVersion?: string;
  profile?: BenchmarkProfile;
  environment?: RunEnvironmentReceipt;
}

interface AssertResult {
  accepted: boolean;
  belief?: BeliefRecord;
  cause?: CitationCause | "other";
  message?: string;
}

async function assertPinned(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  args: {
    claimKey: string;
    content: string;
    derivedFrom: string[];
    evidenceId: string;
    quote: string;
  },
): Promise<AssertResult> {
  try {
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: args.claimKey,
        content: args.content,
        derivedFrom: args.derivedFrom,
        quotes: [
          { evidence_id: args.evidenceId, quote: args.quote } as unknown as string,
        ],
      },
      signer,
    );
    return { accepted: true, belief };
  } catch (error) {
    if (error instanceof CortexError) {
      const cause = CITATION_CAUSE_SET.has(error.code)
        ? (error.code as CitationCause)
        : "other";
      return { accepted: false, cause, message: error.message };
    }
    throw error;
  }
}

function defaultEnvironment(): RunEnvironmentReceipt {
  return {
    runtime: "bun",
    os: process.platform,
    arch: process.arch,
    cpuCount: Math.max(0, cpus().length),
    totalMemoryMb: Math.max(0, Math.round(totalmem() / (1024 * 1024))),
  };
}

// ---------------------------------------------------------------------------
// Eval execution
// ---------------------------------------------------------------------------

export async function runCitationConformanceEval(
  options: CitationConformanceOptions = {},
): Promise<CitationConformanceRun> {
  const started = performance.now();
  const engine = new CortexEngine({ now: () => CLOCK_NOW });
  const human = generateKeypair("human:citation-conformance-curator", "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: SCOPE_ID, name: "Citation Conformance", kind: "team" }, human);
  engine.createScope({ id: OTHER_SCOPE_ID, name: "Citation Conformance Other", kind: "team" }, human);

  try {
    const ingestStarted = performance.now();
    const evidenceById = new Map<string, string>();
    const evidenceByKey = new Map<string, EvidenceSpec>();
    for (const spec of EVIDENCE_SPECS) {
      const stored = await engine.recordEvidence(
        {
          scopeId: spec.scopeId,
          content: spec.text,
          sourceClass: "doc",
          evidenceId: spec.id,
          ...(spec.validAt !== undefined ? { validAt: spec.validAt } : {}),
          metadata: { benchmark: "citation-conformance-v1" },
        },
        human,
      );
      evidenceById.set(spec.key, stored.id);
      evidenceByKey.set(spec.key, spec);
    }
    const ingestMs = performance.now() - ingestStarted;

    const attempts: CitationAttemptOutcome[] = [];
    const trackedValid: StaleCitationRecord[] = [];
    const validBeliefs: Array<{ id: string; hasQuote: boolean; control?: string }> = [];
    let validPinnedAcceptedCount = 0;
    let exactQuoteAccepted = false;

    for (const spec of VALID_ASSERTIONS) {
      const derivedFrom = spec.parentKeys.map((key) => evidenceById.get(key) as string);
      const evidenceId = evidenceById.get(spec.citeKey) as string;
      const result = await assertPinned(engine, human, SCOPE_ID, {
        claimKey: spec.claimKey,
        content: spec.content,
        derivedFrom,
        evidenceId,
        quote: spec.quote,
      });
      attempts.push({
        id: spec.id,
        evidenceId,
        quote: spec.quote,
        expected: "accept",
        accepted: result.accepted,
        ...(result.cause !== undefined ? { actualCause: result.cause } : {}),
        category: "valid",
        ...(spec.control !== undefined ? { control: spec.control } : {}),
      });
      if (result.accepted && result.belief) {
        validPinnedAcceptedCount += 1;
        if (spec.control === "non_verbatim") exactQuoteAccepted = true;
        const storedQuotes = Array.isArray(result.belief.metadata?.quotes)
          ? (result.belief.metadata?.quotes as unknown[]).filter(
              (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
            )
          : [];
        validBeliefs.push({
          id: result.belief.id,
          hasQuote: storedQuotes.length > 0,
          ...(spec.control !== undefined ? { control: spec.control } : {}),
        });
        if (spec.trackStale === true) {
          trackedValid.push({
            id: spec.id,
            evidenceId,
            beliefId: result.belief.id,
            quote: spec.quote,
          });

          // Track the stale-bucket admissions before mutating the parents.
          if (spec.citeKey === "stale") {
            engine.forget(
              {
                evidenceId,
                reason: "citation-conformance stale retraction",
                cryptoShred: false,
              },
              human,
            );
          }
        }
      }
    }

    // Unquoted evidence-derived beliefs: accepted but counted as unquoted.
    for (const spec of UNQUOTED_ASSERTIONS) {
      const derivedFrom = spec.parentKeys.map((key) => evidenceById.get(key) as string);
      const belief = await engine.assertBelief(
        {
          scopeId: SCOPE_ID,
          kind: "fact",
          claimKey: spec.claimKey,
          content: spec.content,
          derivedFrom,
        },
        human,
      );
      const storedQuotes = Array.isArray(belief.metadata?.quotes)
        ? (belief.metadata?.quotes as unknown[]).filter(
            (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
          )
        : [];
      validBeliefs.push({ id: belief.id, hasQuote: storedQuotes.length > 0 });
    }

    // A belief derived only from another belief is NOT evidence-derived and
    // must not enter the verbatim-quote-coverage denominator.
    const firstBeliefId = validBeliefs[0]?.id;
    if (firstBeliefId !== undefined) {
      const beliefOnly = await engine.assertBelief(
        {
          scopeId: SCOPE_ID,
          kind: "summary",
          claimKey: "citation#belief_only_child",
          content: "A belief derived only from another belief.",
          derivedFrom: [firstBeliefId],
        },
        human,
      );
      expectDefined(beliefOnly.id);
    }

    // Retraction before rejection cases that pin to the retracted record.
    const retractedEvidenceId = evidenceById.get("retracted") as string;
    engine.forget(
      {
        evidenceId: retractedEvidenceId,
        reason: "citation-conformance retracted parent",
        cryptoShred: false,
      },
      human,
    );

    for (const spec of REJECTION_CASES) {
      const derivedFrom = spec.parentKeys.map((key) => evidenceById.get(key) as string);
      const evidenceId =
        spec.citeId ?? (evidenceById.get(spec.citeKey ?? "") as string | undefined) ?? "";
      const result = await assertPinned(engine, human, SCOPE_ID, {
        claimKey: spec.claimKey,
        content: spec.content,
        derivedFrom,
        evidenceId,
        quote: spec.quote,
      });
      attempts.push({
        id: spec.id,
        evidenceId,
        quote: spec.quote,
        expected: "reject",
        expectedCause: spec.expectedCause,
        accepted: result.accepted,
        ...(result.cause !== undefined ? { actualCause: result.cause } : {}),
        category: spec.category,
      });
    }

    // ---- metrics -----------------------------------------------------------
    const totalAttempts = attempts.length;
    const resolvedAttempts = attempts.filter((attempt) => attempt.accepted).length;
    const failedAttempts = totalAttempts - resolvedAttempts;
    const unresolvedByCause = new Map<CitationCause, number>();
    for (const cause of CITATION_CAUSES) unresolvedByCause.set(cause, 0);
    for (const attempt of attempts) {
      if (attempt.accepted) continue;
      if (attempt.actualCause !== undefined && CITATION_CAUSE_SET.has(attempt.actualCause)) {
        const cause = attempt.actualCause as CitationCause;
        unresolvedByCause.set(cause, (unresolvedByCause.get(cause) ?? 0) + 1);
      }
    }
    const unresolvedCauses: CauseBreakdownEntry[] = CITATION_CAUSES.map((cause) => {
      const count = unresolvedByCause.get(cause) ?? 0;
      return {
        cause,
        count,
        shareOfUnresolved: failedAttempts > 0 ? count / failedAttempts : 0,
        rateOfAttempts: rateStat(count, totalAttempts),
      };
    });

    const evidenceDerivedBeliefs = validBeliefs.length;
    const quotedEvidenceDerived = validBeliefs.filter((belief) => belief.hasQuote).length;
    const unquotedEvidenceDerived = evidenceDerivedBeliefs - quotedEvidenceDerived;

    const misattributionAttempts = attempts.filter(
      (attempt) => attempt.category === "misattribution",
    );
    const misattributionRejected = misattributionAttempts.filter(
      (attempt) => !attempt.accepted && attempt.actualCause === attempt.expectedCause,
    ).length;
    const misattributionRate = rateStat(misattributionRejected, misattributionAttempts.length);

    const nonVerbatimAttempts = attempts.filter((attempt) => attempt.category === "non_verbatim");
    const nonVerbatimRejected = nonVerbatimAttempts.filter(
      (attempt) => !attempt.accepted && attempt.actualCause === "quote_not_verbatim",
    ).length;
    const nonVerbatimRate = rateStat(nonVerbatimRejected, nonVerbatimAttempts.length);

    // Stale citation evaluation after retraction/deletion and as_of boundary.
    const staleEvaluations = trackedValid.map((citation) =>
      evaluateStaleCitation(engine, SCOPE_ID, citation, AS_OF_BOUNDARY),
    );
    const staleCount = staleEvaluations.filter((entry) => entry.stale).length;
    const freshCount = staleEvaluations.length - staleCount;
    const staleBreakdown: Record<StaleReason, number> = {
      retracted_or_deleted: 0,
      as_of_filtered: 0,
      belief_inactive: 0,
    };
    for (const entry of staleEvaluations) {
      if (entry.stale && entry.reason !== undefined) staleBreakdown[entry.reason] += 1;
    }
    const staleRate = rateStat(staleCount, staleEvaluations.length);

    const dropped = quoteDroppedDenominator(totalAttempts, failedAttempts);

    const metrics: CitationConformanceMetrics = {
      evidenceResolutionRate: rateStat(resolvedAttempts, totalAttempts),
      verbatimQuoteCoverage: rateStat(quotedEvidenceDerived, evidenceDerivedBeliefs),
      unquotedBeliefRate: rateStat(unquotedEvidenceDerived, evidenceDerivedBeliefs),
      unresolvedCitationRate: rateStat(failedAttempts, totalAttempts),
      unresolvedCauses,
      misattributionRejectionRate: misattributionRate,
      nonVerbatimRejectionRate: nonVerbatimRate,
      staleCitationRate: staleRate,
      staleBreakdown,
      quoteDroppedDenominator: dropped,
    };

    const controls: CitationConformanceControls = {
      misattributionPositiveControl: {
        id: "valid_pinned_second_parent",
        passed: validPinnedAcceptedCount > 0 && misattributionRate.rate === 1 && misattributionAttempts.length > 0,
        detail:
          `valid pinned quote accepted (${validPinnedAcceptedCount}); ` +
          `misattribution rejected ${misattributionRejected}/${misattributionAttempts.length}`,
      },
      nonVerbatimPositiveControl: {
        id: "valid_exact_pricing",
        passed: exactQuoteAccepted && nonVerbatimRate.rate === 1 && nonVerbatimAttempts.length > 0,
        detail:
          `exact quote accepted=${exactQuoteAccepted}; ` +
          `non-verbatim rejected ${nonVerbatimRejected}/${nonVerbatimAttempts.length}`,
      },
      staleCitationPositiveControl: {
        freshCount,
        total: staleEvaluations.length,
        passed: freshCount > 0 && staleCount > 0,
      },
    };

    const wallMs = performance.now() - started;
    const accounting: RunAccountingReceipt = {
      wallMs: Math.max(0, Math.round(wallMs)),
      ingestMs: Math.max(0, Math.round(ingestMs)),
      enrichMs: 0,
      queryMs: 0,
      embedTexts: EVIDENCE_SPECS.length + VALID_ASSERTIONS.length + UNQUOTED_ASSERTIONS.length + 1,
      rerankCalls: 0,
      llmCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      providerErrors: 0,
      skippedCases: 0,
      failedCases: 0,
    };

    const generatedAt = options.generatedAt ?? new Date().toISOString();
    const { manifest, verification } = buildCitationConformanceManifest({
      metrics,
      controls,
      generatedAt,
      embedderId: engine.embedder.id,
      embedderDim: engine.embedder.dim,
      evidenceRecords: EVIDENCE_SPECS.length,
      attemptedCitations: totalAttempts,
      evidenceDerivedBeliefs,
      accounting,
      ...(options.gitCommit !== undefined ? { gitCommit: options.gitCommit } : {}),
      ...(options.gitDirty !== undefined ? { gitDirty: options.gitDirty } : {}),
      ...(options.cortexVersion !== undefined ? { cortexVersion: options.cortexVersion } : {}),
      ...(options.profile !== undefined ? { profile: options.profile } : {}),
      ...(options.environment !== undefined ? { environment: options.environment } : {}),
    });

    return {
      generatedAt,
      scopeId: SCOPE_ID,
      embedderId: engine.embedder.id,
      embedderDim: engine.embedder.dim,
      corpus: {
        evidenceRecords: EVIDENCE_SPECS.length,
        attemptedCitations: totalAttempts,
        evidenceDerivedBeliefs,
        contentSha256: CORPUS_CONTENT_SHA256,
      },
      attempts,
      staleCitations: staleEvaluations,
      metrics,
      controls,
      manifest,
      verification,
    };
  } finally {
    engine.close();
  }
}

function expectDefined<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("citation-conformance: expected a defined value");
  return value;
}

// ---------------------------------------------------------------------------
// Manifest construction
// ---------------------------------------------------------------------------

function suite(
  id: string,
  primaryMetric: string,
  n: number,
  score: number,
  ci95: [number, number],
): SuiteResultReceipt {
  return {
    id,
    origin: "cortex_authored",
    n,
    primaryMetric,
    score,
    ci95,
    ...(n < 30 ? { lowSampleWarning: true } : {}),
    status: "complete",
  };
}

export interface BuildCitationConformanceManifestOptions {
  metrics: CitationConformanceMetrics;
  controls: CitationConformanceControls;
  generatedAt: string;
  embedderId: string;
  embedderDim: number;
  evidenceRecords: number;
  attemptedCitations: number;
  evidenceDerivedBeliefs: number;
  accounting: RunAccountingReceipt;
  gitCommit?: string;
  gitDirty?: boolean;
  cortexVersion?: string;
  profile?: BenchmarkProfile;
  environment?: RunEnvironmentReceipt;
}

export function buildCitationConformanceManifest(
  options: BuildCitationConformanceManifestOptions,
): { manifest: BenchmarkManifest; verification: VerifyBenchmarkManifestResult } {
  const metrics = options.metrics;
  const dataset: DatasetReceipt = {
    id: "citation_conformance_v1",
    origin: "cortex_authored",
    upstreamRef: "evals/citation-conformance",
    license: "Apache-2.0 (Cortex repository)",
    accessStatus: "public",
    contentSha256: CORPUS_CONTENT_SHA256,
    splitHash: CORPUS_SPLIT_HASH,
    splitRule: "deterministic citation-conformance scenario matrix v1 (fictional corpus, locked content hash)",
    nDocuments: options.evidenceRecords,
    nQueries: options.attemptedCitations,
  };

  const suites: SuiteResultReceipt[] = [
    suite(
      "citation_evidence_resolution_rate",
      "evidence_resolution_rate",
      metrics.evidenceResolutionRate.n,
      metrics.evidenceResolutionRate.rate,
      metrics.evidenceResolutionRate.ci95,
    ),
    suite(
      "citation_verbatim_quote_coverage",
      "verbatim_quote_coverage",
      metrics.verbatimQuoteCoverage.n,
      metrics.verbatimQuoteCoverage.rate,
      metrics.verbatimQuoteCoverage.ci95,
    ),
    suite(
      "citation_unquoted_belief_rate",
      "unquoted_belief_rate",
      metrics.unquotedBeliefRate.n,
      metrics.unquotedBeliefRate.rate,
      metrics.unquotedBeliefRate.ci95,
    ),
    suite(
      "citation_unresolved_rate",
      "unresolved_citation_rate",
      metrics.unresolvedCitationRate.n,
      metrics.unresolvedCitationRate.rate,
      metrics.unresolvedCitationRate.ci95,
    ),
    ...metrics.unresolvedCauses.map((entry) =>
      suite(
        `citation_unresolved_cause_${entry.cause}`,
        `${entry.cause}_rate`,
        entry.rateOfAttempts.n,
        entry.rateOfAttempts.rate,
        entry.rateOfAttempts.ci95,
      ),
    ),
    suite(
      "citation_misattribution_rejection_rate",
      "misattribution_rejection_rate",
      metrics.misattributionRejectionRate.n,
      metrics.misattributionRejectionRate.rate,
      metrics.misattributionRejectionRate.ci95,
    ),
    suite(
      "citation_non_verbatim_rejection_rate",
      "non_verbatim_rejection_rate",
      metrics.nonVerbatimRejectionRate.n,
      metrics.nonVerbatimRejectionRate.rate,
      metrics.nonVerbatimRejectionRate.ci95,
    ),
    suite(
      "citation_stale_rate",
      "stale_citation_rate",
      metrics.staleCitationRate.n,
      metrics.staleCitationRate.rate,
      metrics.staleCitationRate.ci95,
    ),
  ];

  const flags: Record<string, BenchmarkFlagValue> = {
    evidenceResolutionPassed: metrics.evidenceResolutionRate.passed,
    evidenceResolutionN: metrics.evidenceResolutionRate.n,
    verbatimQuoteCoveragePassed: metrics.verbatimQuoteCoverage.passed,
    verbatimQuoteCoverageN: metrics.verbatimQuoteCoverage.n,
    unquotedBeliefRate: metrics.unquotedBeliefRate.rate,
    unresolvedCitationRate: metrics.unresolvedCitationRate.rate,
    misattributionRejectionRate: metrics.misattributionRejectionRate.rate,
    misattributionPositiveControlPassed: options.controls.misattributionPositiveControl.passed,
    nonVerbatimRejectionRate: metrics.nonVerbatimRejectionRate.rate,
    nonVerbatimPositiveControlPassed: options.controls.nonVerbatimPositiveControl.passed,
    staleCitationRate: metrics.staleCitationRate.rate,
    staleFreshCount: options.controls.staleCitationPositiveControl.freshCount,
    quoteDroppedExtracted: metrics.quoteDroppedDenominator.extracted,
    quoteDroppedCount: metrics.quoteDroppedDenominator.dropped,
    quoteDroppedRatio: metrics.quoteDroppedDenominator.droppedRatio,
    ...Object.fromEntries(
      metrics.unresolvedCauses.map((entry) => [
        `unresolvedCause_${entry.cause}`,
        entry.count,
      ]),
    ),
  };

  const body = buildBenchmarkManifest({
    gitCommit: options.gitCommit ?? "0000000000000000000000000000000000000000",
    gitDirty: options.gitDirty ?? false,
    cortexVersion: options.cortexVersion ?? "2.1.3",
    executedAt: options.generatedAt,
    profile: options.profile ?? "smoke",
    status: "complete",
    datasets: [dataset],
    models: {
      embedder: options.embedderId,
      embedderDim: options.embedderDim,
      reranker: "none",
      ingestModel: "none",
      decomposerModel: "none",
      readerModel: "none",
      judgeModel: "none",
    },
    flags,
    environment: options.environment ?? defaultEnvironment(),
    seeds: { bootstrapSeed: 42, samplingSeed: 42, resamples: 2000 },
    accounting: options.accounting,
    suites,
  });
  const verification = verifyBenchmarkManifest(body);
  if (!verification.ok) {
    throw new Error(
      `citation conformance manifest failed verification: ${verification.errors.join("; ")}`,
    );
  }
  return { manifest: body, verification };
}

export { BENCHMARK_MANIFEST_SCHEMA };
