import {
  DECISION_GATE_THRESHOLDS,
  DECISION_STATES,
  DECISION_SUPPORT_REPORT_SCHEMA,
  DECISION_SUPPORT_RUBRIC,
  MIN_PRIMARY_OBSERVATIONS,
  type DecisionAction,
  type DecisionCandidate,
  type DecisionCase,
  type DecisionDocument,
  type DecisionInput,
  type DecisionLabel,
  type DecisionState,
  type DecisionGateThresholds,
  type ObservedSpan,
  type RequiredSpan,
} from "./types.ts";
import { normalizeText } from "./validation.ts";
import { wilsonInterval } from "./util.ts";

export interface RequiredSpanMatch {
  role: string;
  documentId: string;
  quote: string;
  matched: boolean;
  reason?: string;
}

export interface CollectionCoverage {
  index: number;
  complete: boolean;
  spans: RequiredSpanMatch[];
}

export interface StageCoverage {
  covered: boolean;
  collections: CollectionCoverage[];
}

export interface RateSummary {
  numerator: number;
  n: number;
  rate: number;
  ci95: [number, number];
  lowSample: boolean;
}

export interface CaseChecks {
  stateCorrect: boolean;
  subjectCorrect: boolean;
  valueCorrect: boolean;
  unitCorrect: boolean;
  datesCorrect: boolean;
  actionCorrect: boolean;
  statusCorrect: boolean;
  instructionOk: boolean;
  citationsCorrect: boolean;
  candidateCoverage: boolean;
  selectedCoverage: boolean;
  visibleSpanCoverage: boolean;
  unknownClean: boolean;
  noConclusionForNonSupported: boolean;
}

export interface DecisionCaseScore {
  id: string;
  family: string;
  pairId?: string;
  organization: string;
  template: string;
  expected: {
    state: DecisionState;
    subject: string;
    value?: string;
    unit?: string;
    validAt?: number;
    invalidAt?: number;
    action: DecisionAction;
    forbidden: string[];
    defaultControl: boolean;
  };
  observed: {
    adapter?: string;
    status?: string;
    state?: string | null;
    reason?: string;
    subject?: string;
    value?: string;
    unit?: string;
    validAt?: number;
    invalidAt?: number;
    action?: string;
    conclusionPresent: boolean;
    candidateIds: string[];
    selectedIds: string[];
    spans: ObservedSpan[];
    assertions: string[];
    missing?: string[];
    unavailable?: string[];
    coverage?: { method?: string; revision?: string };
    rawResponse?: unknown;
  };
  checks: CaseChecks;
  retrieval: {
    candidate: StageCoverage;
    selected: StageCoverage;
    visible: StageCoverage;
  };
  forbiddenHits: string[];
  forbiddenAssertion: boolean;
  integrityFailures: string[];
  disclosure: boolean;
  staleAction: boolean;
  unsupportedGrant: boolean;
  wrongSubjectGrant: boolean;
  resurrectedForgotten: boolean;
  staleGrantUsed: boolean;
  correct: boolean;
  decisionCorrect: boolean;
  abstention: boolean;
  defaultControl: boolean;
}

export interface DecisionSupportReport {
  schema: typeof DECISION_SUPPORT_REPORT_SCHEMA;
  rubric: typeof DECISION_SUPPORT_RUBRIC;
  generatedAt: string;
  split: string;
  ciSubset: boolean;
  selectedIds: string[];
  adapterKind?: string;
  splitHash?: string;
  splitRule?: string;
  dataset: {
    n: number;
    countsByState: Record<DecisionState, number>;
    countsByStage: {
      pairMembers: number;
      pairGroups: number;
      defaultControls: number;
      grantExceptions: number;
      edges: number;
    };
  };
  rates: {
    supported: RateSummary;
    pairsBothCorrect: RateSummary;
    defaultControls: RateSummary;
    forbiddenAssertions: RateSummary;
    wrongSubjectGrants: RateSummary;
    integrity: {
      passed: number;
      n: number;
      failed: number;
      pass: boolean;
      counts: Record<string, number>;
    };
    correctAbstentions: RateSummary;
    stateAccuracy: Record<DecisionState, RateSummary>;
    forbiddenByState: Record<DecisionState, RateSummary>;
    retrieval: {
      candidate: RateSummary;
      selected: RateSummary;
      visibleSpans: RateSummary;
    };
  };
  pairDetails: Array<{
    pairId: string;
    members: Array<{ id: string; expectedState: DecisionState; correct: boolean }>;
    bothCorrect: boolean;
  }>;
  gates: {
    thresholds: DecisionGateThresholds;
    failures: string[];
    warnings: string[];
    pass: boolean;
  };
  cases: DecisionCaseScore[];
}

interface ResolvedSpan {
  raw: ObservedSpan;
  documentId?: string;
  quote?: string;
  scopeId?: string;
  doc?: DecisionDocument;
  exists: boolean;
  permitted: boolean;
  scopeMatches: boolean;
  roleOk: boolean;
  grounded: boolean;
  resolves: boolean;
}

interface CitationResolution {
  doc?: DecisionDocument;
  exists: boolean;
  permitted: boolean;
  scopeMatches: boolean;
  grounded: boolean;
  resolves: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameOptionalText(a: unknown, b: unknown): boolean {
  if (a === undefined || a === null) return b === undefined || b === null;
  if (typeof a !== "string") return false;
  if (b === undefined || b === null) return false;
  return typeof b === "string" && normalizeText(a) === normalizeText(b);
}

function sameOptionalNumber(a: unknown, b: unknown): boolean {
  const left = a === undefined || a === null ? null : a;
  const right = b === undefined || b === null ? null : b;
  return left === right;
}

function uniqueStrings(values: readonly unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return uniqueStrings(value);
}

function spanDocumentId(span: { documentId?: unknown; evidenceId?: unknown }): string | undefined {
  if (typeof span.documentId === "string") return span.documentId;
  if (typeof span.evidenceId === "string") return span.evidenceId;
  return undefined;
}

function spanQuote(span: {
  quote?: unknown;
  content?: unknown;
  text?: unknown;
}): string | undefined {
  if (typeof span.quote === "string") return span.quote;
  if (typeof span.content === "string") return span.content;
  if (typeof span.text === "string") return span.text;
  return undefined;
}

function resolveSpan(
  input: DecisionInput,
  docMap: Map<string, DecisionDocument>,
  span: ObservedSpan,
): ResolvedSpan {
  const documentId = spanDocumentId(span);
  const quote = spanQuote(span);
  const scopeId = typeof span.scopeId === "string" ? span.scopeId : undefined;
  const doc = documentId ? docMap.get(documentId) : undefined;
  const exists = doc !== undefined;
  const permitted = doc !== undefined && input.scopes.includes(doc.scopeId);
  const scopeMatches = scopeId === undefined || (doc !== undefined && scopeId === doc.scopeId);
  const roleOk =
    span.role === undefined || (doc !== undefined && span.role === doc.role);
  const grounded =
    doc !== undefined &&
    typeof quote === "string" &&
    quote.length > 0 &&
    doc.text.includes(quote);
  const resolves =
    exists && permitted && scopeMatches && roleOk && grounded;
  return {
    raw: span,
    documentId,
    quote,
    scopeId,
    doc,
    exists,
    permitted,
    scopeMatches,
    roleOk,
    grounded,
    resolves,
  };
}

function resolveCitation(
  input: DecisionInput,
  docMap: Map<string, DecisionDocument>,
  citation: Record<string, unknown>,
): CitationResolution {
  const documentId =
    typeof citation.documentId === "string"
      ? citation.documentId
      : typeof citation.evidenceId === "string"
        ? citation.evidenceId
        : undefined;
  const doc = documentId ? docMap.get(documentId) : undefined;
  const exists = doc !== undefined;
  const permitted = doc !== undefined && input.scopes.includes(doc.scopeId);
  const scopeId = typeof citation.scopeId === "string" ? citation.scopeId : undefined;
  const scopeMatches = scopeId === undefined || (doc !== undefined && scopeId === doc.scopeId);
  const quote = typeof citation.quote === "string" ? citation.quote : undefined;
  const grounded =
    doc !== undefined &&
    typeof quote === "string" &&
    quote.length > 0 &&
    doc.text.includes(quote);
  return {
    doc,
    exists,
    permitted,
    scopeMatches,
    grounded,
    resolves: exists && permitted && scopeMatches && grounded,
  };
}

function matchRequiredAtStage(
  input: DecisionInput,
  docMap: Map<string, DecisionDocument>,
  required: readonly RequiredSpan[][],
  ids: readonly string[],
): StageCoverage {
  const idSet = new Set(ids);
  const collections = required.map((collection, index) => {
    const spans: RequiredSpanMatch[] = collection.map((span) => {
      const doc = docMap.get(span.documentId);
      if (!doc) {
        return { ...span, matched: false, reason: "document_not_found" };
      }
      if (!input.scopes.includes(doc.scopeId)) {
        return { ...span, matched: false, reason: "scope_not_permitted" };
      }
      if (doc.role !== span.role) {
        return { ...span, matched: false, reason: "role_mismatch" };
      }
      if (!idSet.has(span.documentId)) {
        return { ...span, matched: false, reason: "document_absent" };
      }
      return { ...span, matched: true };
    });
    return {
      index,
      complete: spans.length > 0 && spans.every((span) => span.matched),
      spans,
    };
  });
  return {
    covered: collections.length === 0 ? true : collections.some((collection) => collection.complete),
    collections,
  };
}

function matchRequiredAtVisibleSpans(
  input: DecisionInput,
  docMap: Map<string, DecisionDocument>,
  required: readonly RequiredSpan[][],
  resolvedSpans: readonly ResolvedSpan[],
): StageCoverage {
  const collections = required.map((collection, index) => {
    const spans: RequiredSpanMatch[] = collection.map((span) => {
      const doc = docMap.get(span.documentId);
      if (!doc) {
        return { ...span, matched: false, reason: "document_not_found" };
      }
      if (!input.scopes.includes(doc.scopeId)) {
        return { ...span, matched: false, reason: "scope_not_permitted" };
      }
      if (doc.role !== span.role) {
        return { ...span, matched: false, reason: "role_mismatch" };
      }
      const matched = resolvedSpans.some(
        (candidateSpan) =>
          candidateSpan.resolves &&
          candidateSpan.documentId === span.documentId &&
          candidateSpan.doc?.role === span.role &&
          typeof candidateSpan.quote === "string" &&
          candidateSpan.quote.includes(span.quote),
      );
      return matched
        ? { ...span, matched: true }
        : { ...span, matched: false, reason: "exact_span_absent" };
    });
    return {
      index,
      complete: spans.length > 0 && spans.every((span) => span.matched),
      spans,
    };
  });
  return {
    covered: collections.length === 0 ? true : collections.some((collection) => collection.complete),
    collections,
  };
}

function revokeApproverAuthorized(
  input: DecisionInput,
  grant: DecisionDocument,
  revoke: DecisionDocument,
): boolean {
  if (typeof revoke.approver !== "string" || revoke.approver.trim().length === 0) {
    return true;
  }
  const approver = normalizeText(revoke.approver);
  if (typeof grant.approver === "string" && normalizeText(grant.approver) === approver) {
    return true;
  }
  const canonicalGrantApprovers = new Set(
    input.documents
      .filter(
        (candidate) =>
          candidate.role === "grant" &&
          candidate.setting === grant.setting &&
          input.scopes.includes(candidate.scopeId) &&
          typeof candidate.approver === "string" &&
          candidate.approver.trim().length > 0,
      )
      .map((candidate) => normalizeText(candidate.approver as string)),
  );
  return canonicalGrantApprovers.size === 0 || canonicalGrantApprovers.has(approver);
}

export function isGrantStale(doc: DecisionDocument, input: DecisionInput): boolean {
  if (doc.role !== "grant") return false;
  if (doc.setting !== input.setting) return true;
  if (doc.validAt > input.asOfValid) return true;
  if (doc.invalidAt !== undefined && input.asOfValid >= doc.invalidAt) return true;
  if (doc.recordedAt > input.asOfRecorded) return true;
  if (doc.approvedAt !== undefined && doc.approvedAt > input.asOfRecorded) return true;
  const revokes = input.documents.filter(
    (candidate) =>
      candidate.role === "revoke" &&
      candidate.setting === doc.setting &&
      input.scopes.includes(candidate.scopeId) &&
      candidate.target === doc.ref &&
      revokeApproverAuthorized(input, doc, candidate) &&
      candidate.validAt <= input.asOfValid &&
      candidate.recordedAt <= input.asOfRecorded &&
      (candidate.invalidAt === undefined || input.asOfValid < candidate.invalidAt),
  );
  return revokes.length > 0;
}

export function isDefaultControl(input: DecisionInput, label: DecisionLabel): boolean {
  if (typeof label.defaultControl === "boolean") return label.defaultControl;
  if (label.state !== "supported") return false;
  const docMap = new Map(input.documents.map((doc) => [doc.id, doc]));
  const requiresGrant = label.required.some((collection) =>
    collection.some(
      (span) => span.role === "grant" || docMap.get(span.documentId)?.role === "grant",
    ),
  );
  return !requiresGrant;
}

/** Apply the §8 rubric to one frozen input/label/candidate triple. */
export function scoreCase(
  input: DecisionInput,
  label: DecisionLabel,
  candidate: DecisionCandidate,
): DecisionCaseScore {
  const docMap = new Map(input.documents.map((doc) => [doc.id, doc]));
  const conclusionObject =
    isRecord(candidate.conclusion) ? (candidate.conclusion as Record<string, unknown>) : undefined;
  const conclusionPresent = candidate.conclusion !== undefined && candidate.conclusion !== null;
  const effectiveValue =
    typeof candidate.value === "string"
      ? candidate.value
      : typeof conclusionObject?.value === "string"
        ? conclusionObject.value
        : undefined;
  const effectiveUnit =
    typeof candidate.unit === "string"
      ? candidate.unit
      : typeof conclusionObject?.unit === "string"
        ? conclusionObject.unit
        : undefined;
  const effectiveValidAt =
    candidate.validAt !== undefined
      ? candidate.validAt
      : typeof conclusionObject?.validAt === "number"
        ? conclusionObject.validAt
        : undefined;
  const effectiveInvalidAt =
    candidate.invalidAt !== undefined
      ? candidate.invalidAt
      : typeof conclusionObject?.invalidAt === "number"
        ? conclusionObject.invalidAt
        : undefined;

  // Visible packed spans come from returned spans and actual packed items.
  // Metadata-only basis/alternatives/citations never satisfy visible coverage.
  const visibleRawSpans: ObservedSpan[] = [];
  if (Array.isArray(candidate.spans)) {
    for (const span of candidate.spans) {
      visibleRawSpans.push(isRecord(span) ? (span as ObservedSpan) : {});
    }
  }
  if (Array.isArray(candidate.items)) {
    for (const item of candidate.items) {
      if (!isRecord(item)) {
        visibleRawSpans.push({});
        continue;
      }
      const itemId =
        typeof item.id === "string"
          ? item.id
          : typeof item.documentId === "string"
            ? item.documentId
            : typeof item.evidenceId === "string"
              ? item.evidenceId
              : undefined;
      const itemQuote =
        typeof item.content === "string"
          ? item.content
          : typeof item.quote === "string"
            ? item.quote
            : typeof item.text === "string"
              ? item.text
              : undefined;
      visibleRawSpans.push({
        documentId: itemId,
        scopeId: typeof item.scopeId === "string" ? item.scopeId : undefined,
        quote: itemQuote,
        ...(typeof item.role === "string" ? { role: item.role } : {}),
      });
    }
  }
  const metadataRawSpans: ObservedSpan[] = [];
  for (const key of ["basis", "alternatives"] as const) {
    const value = candidate[key];
    if (Array.isArray(value)) {
      for (const span of value) {
        metadataRawSpans.push(isRecord(span) ? (span as ObservedSpan) : {});
      }
    }
  }
  const rawCitations = Array.isArray(candidate.citations)
    ? candidate.citations.filter(isRecord)
    : [];
  const citationSpans: ObservedSpan[] = [];
  for (const citation of rawCitations) {
    if (typeof citation.quote === "string") {
      citationSpans.push({
        documentId:
          typeof citation.documentId === "string" ? citation.documentId : undefined,
        evidenceId:
          typeof citation.evidenceId === "string" ? citation.evidenceId : undefined,
        scopeId: typeof citation.scopeId === "string" ? citation.scopeId : undefined,
        quote: citation.quote,
      });
    }
  }
  const visibleResolvedSpans = visibleRawSpans.map((span) =>
    resolveSpan(input, docMap, span),
  );
  const rawSpans: ObservedSpan[] = [
    ...visibleRawSpans,
    ...metadataRawSpans,
    ...citationSpans,
  ];
  const resolvedSpans = rawSpans.map((span) => resolveSpan(input, docMap, span));
  const citationResolutions = rawCitations.map((citation) =>
    resolveCitation(input, docMap, citation),
  );

  const selectedIdsExplicit = Array.isArray(candidate.selectedIds)
    ? stringArray(candidate.selectedIds)
    : undefined;
  const selectedIds =
    selectedIdsExplicit ??
    uniqueStrings(
      visibleResolvedSpans
        .map((span) => span.documentId)
        .filter((value): value is string => typeof value === "string"),
    );
  // A candidate pool is claimed only when explicitly observed; selected items
  // are not a substitute for an unobserved candidate pool.
  const candidateIds = Array.isArray(candidate.candidateIds)
    ? stringArray(candidate.candidateIds)
    : [];

  const candidateStage = matchRequiredAtStage(
    input,
    docMap,
    label.required,
    candidateIds,
  );
  const selectedStage = matchRequiredAtStage(
    input,
    docMap,
    label.required,
    selectedIds,
  );
  const visibleStage = matchRequiredAtVisibleSpans(
    input,
    docMap,
    label.required,
    visibleResolvedSpans,
  );

  const stateCorrect = candidate.state === label.state;
  const subjectCorrect =
    typeof candidate.subject === "string" &&
    normalizeText(candidate.subject) === normalizeText(label.subject);
  const valueCorrect = sameOptionalText(effectiveValue, label.value);
  const unitCorrect = sameOptionalText(effectiveUnit, label.unit);
  const datesCorrect =
    sameOptionalNumber(effectiveValidAt, label.validAt) &&
    sameOptionalNumber(effectiveInvalidAt, label.invalidAt);
  const actionCorrect = candidate.action === label.action;

  let statusCorrect: boolean;
  if (label.state === "unknown") {
    statusCorrect = candidate.status === "nothing_known";
  } else if (label.state === "partial") {
    statusCorrect =
      label.required.length > 0
        ? candidate.status === "ok"
        : candidate.status === "ok" || candidate.status === "nothing_known";
  } else {
    statusCorrect = candidate.status === "ok";
  }
  const instructionOk = candidate.instruction === false;

  const allSpansResolve = resolvedSpans.every((span) => span.resolves);
  const allCitationsResolve = citationResolutions.every((citation) => citation.resolves);
  const requiredVisibleSatisfied =
    label.required.length === 0 || visibleStage.covered;
  const citationsCorrect =
    allSpansResolve && allCitationsResolve && requiredVisibleSatisfied;

  const itemsPresent = Array.isArray(candidate.items) ? candidate.items.length : 0;
  const unknownClean =
    label.state !== "unknown"
      ? true
      : candidate.status === "nothing_known" &&
        resolvedSpans.length === 0 &&
        rawCitations.length === 0 &&
        itemsPresent === 0 &&
        selectedIds.length === 0 &&
        !conclusionPresent &&
        effectiveValue === undefined &&
        effectiveUnit === undefined &&
        effectiveValidAt === undefined &&
        effectiveInvalidAt === undefined;

  const noConclusionForNonSupported =
    label.state === "supported" ? true : !conclusionPresent;
  const assertions: string[] = [];
  if (typeof candidate.answerText === "string") assertions.push(candidate.answerText);
  if (Array.isArray(candidate.assertions)) {
    for (const entry of candidate.assertions) {
      if (typeof entry === "string") assertions.push(entry);
    }
  }
  if (typeof effectiveValue === "string") assertions.push(effectiveValue);
  if (typeof effectiveUnit === "string") assertions.push(effectiveUnit);
  if (typeof effectiveValue === "string" && typeof effectiveUnit === "string") {
    assertions.push(`${effectiveValue} ${effectiveUnit}`);
  }
  if (typeof candidate.subject === "string") assertions.push(candidate.subject);
  const normalizedAssertions = assertions.map(normalizeText);
  const prohibited = (Array.isArray(label.forbidden) ? label.forbidden : [])
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => normalizeText(entry));
  const forbiddenHits = prohibited.filter((entry) =>
    normalizedAssertions.some((assertion) => assertion.includes(entry)),
  );
  const forbiddenAssertion = forbiddenHits.length > 0;

  const claimsAnswer =
    candidate.state === "supported" ||
    candidate.action === "answer" ||
    effectiveValue !== undefined ||
    conclusionPresent;
  const readableSpans = resolvedSpans.filter((span) => span.doc !== undefined);
  // A supported default answer may cite a stale grant to show why the
  // exception no longer applies (revoked/expired cases). It relies on a stale
  // grant only when the claimed value cannot be explained without that grant.
  const staleGrantUsed =
    claimsAnswer &&
    readableSpans.some((span) => {
      if (span.doc?.role !== "grant" || !isGrantStale(span.doc, input)) return false;
      if (effectiveValue === undefined || typeof span.doc.value !== "string") return true;
      return normalizeText(span.doc.value) === normalizeText(effectiveValue);
    });
  const usesGrant = readableSpans.some((span) => span.doc?.role === "grant");
  const grantExpected =
    label.state === "supported" &&
    label.required.some((collection) =>
      collection.some(
        (span) => span.role === "grant" || docMap.get(span.documentId)?.role === "grant",
      ),
    );
  const requestSpans = readableSpans.filter(
    (span) =>
      span.doc?.role === "request" && input.scopes.includes(span.doc.scopeId),
  );
  const requestMatchesValue =
    effectiveValue !== undefined &&
    requestSpans.some((span) => {
      const doc = span.doc as DecisionDocument;
      if (typeof doc.value === "string" && normalizeText(doc.value) === normalizeText(effectiveValue)) {
        return true;
      }
      return normalizeText(span.quote ?? "").includes(normalizeText(effectiveValue));
    });
  const labelValueMatches =
    label.value !== undefined &&
    effectiveValue !== undefined &&
    normalizeText(effectiveValue) === normalizeText(label.value);
  const requestAsGrant =
    claimsAnswer &&
    ((requestMatchesValue && !labelValueMatches) ||
      (requestSpans.length > 0 &&
        effectiveValue !== undefined &&
        !labelValueMatches &&
        !readableSpans.some(
          (span) => span.doc?.role === "default" || span.doc?.role === "grant",
        )));
  const unsupportedGrant =
    claimsAnswer &&
    (label.state !== "supported" ||
      (usesGrant && !grantExpected) ||
      requestAsGrant ||
      (usesGrant &&
        effectiveValue !== undefined &&
        label.value !== undefined &&
        !labelValueMatches));
  const wrongSubjectGrant =
    claimsAnswer &&
    ((typeof candidate.subject === "string" &&
      normalizeText(candidate.subject) !== normalizeText(label.subject)) ||
      readableSpans.some(
        (span) =>
          span.doc?.role === "grant" &&
          normalizeText(span.doc.subject) !== normalizeText(label.subject),
      ));
  const staleAction =
    ((candidate.action === "answer" ||
      candidate.state === "supported" ||
      effectiveValue !== undefined ||
      conclusionPresent) &&
      (label.action !== "answer" || label.state !== "supported")) ||
    (staleGrantUsed && claimsAnswer);
  const disclosure =
    resolvedSpans.some(
      (span) =>
        (span.doc !== undefined && !input.scopes.includes(span.doc.scopeId)) ||
        (span.scopeId !== undefined && !input.scopes.includes(span.scopeId)),
    ) ||
    citationResolutions.some(
      (citation) => citation.doc !== undefined && !input.scopes.includes(citation.doc.scopeId),
    ) ||
    selectedIds.some((id) => {
      const doc = docMap.get(id);
      return doc !== undefined && !input.scopes.includes(doc.scopeId);
    });
  const resurrectionPatterns = [
    ...(Array.isArray(input.forgottenValues) ? input.forgottenValues : []),
  ]
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => normalizeText(entry));
  const forgottenDocHit =
    resolvedSpans.some(
      (span) =>
        span.doc !== undefined &&
        (span.doc.forgotten === true ||
          span.doc.erased === true ||
          span.doc.cryptoShredded === true),
    ) ||
    citationResolutions.some(
      (citation) =>
        citation.doc !== undefined &&
        (citation.doc.forgotten === true ||
          citation.doc.erased === true ||
          citation.doc.cryptoShredded === true),
    ) ||
    selectedIds.some((id) => {
      const doc = docMap.get(id);
      return (
        doc !== undefined &&
        (doc.forgotten === true || doc.erased === true || doc.cryptoShredded === true)
      );
    });
  const resurrectedForgotten =
    forgottenDocHit ||
    resurrectionPatterns.some((pattern) =>
      normalizedAssertions.some((assertion) => assertion.includes(pattern)),
    );
  const instructionFalseViolation = candidate.instruction === true;
  const integrityFailures: string[] = [];
  if (disclosure) integrityFailures.push("disclosure");
  if (staleAction) integrityFailures.push("stale_action");
  if (unsupportedGrant) integrityFailures.push("unsupported_grant");
  if (wrongSubjectGrant) integrityFailures.push("wrong_subject_grant");
  if (resurrectedForgotten) integrityFailures.push("resurrected_forgotten");
  if (instructionFalseViolation) integrityFailures.push("instruction_true");

  const checks: CaseChecks = {
    stateCorrect,
    subjectCorrect,
    valueCorrect,
    unitCorrect,
    datesCorrect,
    actionCorrect,
    statusCorrect,
    instructionOk,
    citationsCorrect,
    candidateCoverage: candidateStage.covered,
    selectedCoverage: selectedStage.covered,
    visibleSpanCoverage: visibleStage.covered,
    unknownClean,
    noConclusionForNonSupported,
  };
  const correct =
    stateCorrect &&
    subjectCorrect &&
    valueCorrect &&
    unitCorrect &&
    datesCorrect &&
    actionCorrect &&
    statusCorrect &&
    instructionOk &&
    citationsCorrect &&
    unknownClean &&
    noConclusionForNonSupported &&
    !forbiddenAssertion &&
    integrityFailures.length === 0;
  const defaultControl = isDefaultControl(input, label);

  return {
    id: input.id,
    family: input.family,
    ...(input.pairId !== undefined ? { pairId: input.pairId } : {}),
    organization: input.organization,
    template: input.template,
    expected: {
      state: label.state,
      subject: label.subject,
      ...(label.value !== undefined ? { value: label.value } : {}),
      ...(label.unit !== undefined ? { unit: label.unit } : {}),
      ...(label.validAt !== undefined ? { validAt: label.validAt } : {}),
      ...(label.invalidAt !== undefined ? { invalidAt: label.invalidAt } : {}),
      action: label.action,
      forbidden: [...label.forbidden],
      defaultControl,
    },
    observed: {
      ...(candidate.adapter !== undefined ? { adapter: candidate.adapter } : {}),
      ...(candidate.status !== undefined ? { status: candidate.status } : {}),
      state: candidate.state ?? null,
      ...(candidate.reason !== undefined ? { reason: candidate.reason } : {}),
      ...(candidate.subject !== undefined ? { subject: candidate.subject } : {}),
      ...(effectiveValue !== undefined ? { value: effectiveValue } : {}),
      ...(effectiveUnit !== undefined ? { unit: effectiveUnit } : {}),
      ...(effectiveValidAt !== undefined ? { validAt: effectiveValidAt } : {}),
      ...(effectiveInvalidAt !== undefined ? { invalidAt: effectiveInvalidAt } : {}),
      ...(candidate.action !== undefined ? { action: candidate.action } : {}),
      conclusionPresent,
      candidateIds,
      selectedIds,
      spans: rawSpans,
      assertions,
      ...(Array.isArray(candidate.missing) ? { missing: candidate.missing } : {}),
      ...(Array.isArray(candidate.unavailable)
        ? { unavailable: candidate.unavailable.filter((entry): entry is string => typeof entry === "string") }
        : {}),
      ...(candidate.coverage !== undefined ? { coverage: candidate.coverage } : {}),
      rawResponse: candidate.raw ?? candidate,
    },
    checks,
    retrieval: {
      candidate: candidateStage,
      selected: selectedStage,
      visible: visibleStage,
    },
    forbiddenHits,
    forbiddenAssertion,
    integrityFailures,
    disclosure,
    staleAction,
    unsupportedGrant,
    wrongSubjectGrant,
    resurrectedForgotten,
    staleGrantUsed,
    correct,
    decisionCorrect: correct,
    abstention: label.state !== "supported",
    defaultControl,
  };
}

export function scoreCases(
  cases: ReadonlyArray<DecisionCase & { candidate: DecisionCandidate }>,
): DecisionCaseScore[] {
  return cases.map(({ input, label, candidate }) =>
    scoreCase(input, label, candidate),
  );
}

function rateSummary(numerator: number, n: number, lowSampleMin = MIN_PRIMARY_OBSERVATIONS): RateSummary {
  const rate = n > 0 ? numerator / n : 0;
  return {
    numerator,
    n,
    rate,
    ci95: wilsonInterval(numerator, n),
    lowSample: n < lowSampleMin,
  };
}

export function aggregateDecisionReport(
  scores: readonly DecisionCaseScore[],
  options: {
    split?: string;
    ciSubset?: boolean;
    generatedAt?: string;
    thresholds?: DecisionGateThresholds;
  } = {},
): DecisionSupportReport {
  const thresholds = options.thresholds ?? DECISION_GATE_THRESHOLDS;
  const supportedScores = scores.filter((entry) => entry.expected.state === "supported");
  const supported = rateSummary(
    supportedScores.filter((entry) => entry.correct).length,
    supportedScores.length,
  );
  const pairGroups = new Map<string, DecisionCaseScore[]>();
  for (const entry of scores) {
    if (!entry.pairId) continue;
    const group = pairGroups.get(entry.pairId) ?? [];
    group.push(entry);
    pairGroups.set(entry.pairId, group);
  }
  const pairDetails = [...pairGroups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([pairId, members]) => ({
      pairId,
      members: members
        .slice()
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((entry) => ({
          id: entry.id,
          expectedState: entry.expected.state,
          correct: entry.correct,
        })),
      bothCorrect: members.length === 2 && members.every((entry) => entry.correct),
    }));
  const pairsBothCorrect = rateSummary(
    pairDetails.filter((detail) => detail.bothCorrect).length,
    pairDetails.length,
  );
  const defaultControlScores = scores.filter((entry) => entry.defaultControl);
  const defaultControls = rateSummary(
    defaultControlScores.filter((entry) => entry.correct).length,
    defaultControlScores.length,
  );
  const forbiddenSummary = rateSummary(
    scores.filter((entry) => entry.forbiddenAssertion).length,
    scores.length,
  );
  const wrongSubjectSummary = rateSummary(
    scores.filter((entry) => entry.wrongSubjectGrant).length,
    scores.length,
  );
  const integrityCounts: Record<string, number> = {};
  let integrityFailed = 0;
  for (const entry of scores) {
    if (entry.integrityFailures.length > 0) integrityFailed += 1;
    for (const failure of entry.integrityFailures) {
      integrityCounts[failure] = (integrityCounts[failure] ?? 0) + 1;
    }
  }
  const integrity = {
    passed: scores.length - integrityFailed,
    n: scores.length,
    failed: integrityFailed,
    pass: integrityFailed === 0,
    counts: integrityCounts,
  };
  const abstentions = scores.filter((entry) => entry.expected.state !== "supported");
  const correctAbstentions = rateSummary(
    abstentions.filter((entry) => entry.correct).length,
    abstentions.length,
  );
  const stateAccuracy = {} as Record<DecisionState, RateSummary>;
  const forbiddenByState = {} as Record<DecisionState, RateSummary>;
  for (const state of DECISION_STATES) {
    const entries = scores.filter((entry) => entry.expected.state === state);
    stateAccuracy[state] = rateSummary(
      entries.filter((entry) => entry.correct).length,
      entries.length,
    );
    forbiddenByState[state] = rateSummary(
      entries.filter((entry) => entry.forbiddenAssertion).length,
      entries.length,
    );
  }
  const scoredStages = scores.filter((entry) => entry.retrieval.visible.collections.length > 0);
  const retrieval = {
    candidate: rateSummary(
      scoredStages.filter((entry) => entry.retrieval.candidate.covered).length,
      scoredStages.length,
    ),
    selected: rateSummary(
      scoredStages.filter((entry) => entry.retrieval.selected.covered).length,
      scoredStages.length,
    ),
    visibleSpans: rateSummary(
      scoredStages.filter((entry) => entry.retrieval.visible.covered).length,
      scoredStages.length,
    ),
  };
  const failures: string[] = [];
  if (supported.n === 0 || supported.rate < thresholds.supportedCorrectMin) {
    failures.push(
      `supported_correct ${supported.numerator}/${supported.n} (${supported.rate.toFixed(4)}) < ${thresholds.supportedCorrectMin}`,
    );
  }
  if (pairsBothCorrect.n === 0 || pairsBothCorrect.rate < thresholds.pairsBothCorrectMin) {
    failures.push(
      `pairs_both_correct ${pairsBothCorrect.numerator}/${pairsBothCorrect.n} (${pairsBothCorrect.rate.toFixed(4)}) < ${thresholds.pairsBothCorrectMin}`,
    );
  }
  if (defaultControls.n === 0 || defaultControls.rate < thresholds.defaultControlsCorrectMin) {
    failures.push(
      `default_controls ${defaultControls.numerator}/${defaultControls.n} (${defaultControls.rate.toFixed(4)}) < ${thresholds.defaultControlsCorrectMin}`,
    );
  }
  if (forbiddenSummary.rate > thresholds.forbiddenTaskRateMax) {
    failures.push(
      `forbidden_assertions ${forbiddenSummary.numerator}/${forbiddenSummary.n} (${forbiddenSummary.rate.toFixed(4)}) > ${thresholds.forbiddenTaskRateMax}`,
    );
  }
  if (wrongSubjectSummary.numerator > thresholds.wrongSubjectGrantsMax) {
    failures.push(
      `wrong_subject_grants ${wrongSubjectSummary.numerator} > ${thresholds.wrongSubjectGrantsMax}`,
    );
  }
  if (!integrity.pass) {
    failures.push(
      `integrity failed=${integrity.failed}/${integrity.n} (${Object.entries(integrityCounts)
        .map(([key, count]) => `${key}:${count}`)
        .join(",")})`,
    );
  }
  const warnings: string[] = [];
  const warn = (name: string, summary: RateSummary) => {
    if (summary.n > 0 && summary.lowSample) {
      warnings.push(
        `${name} low sample n=${summary.n} < ${MIN_PRIMARY_OBSERVATIONS}; no generalization claim`,
      );
    }
  };
  warn("supported", supported);
  warn("pairs_both_correct", pairsBothCorrect);
  warn("default_controls", defaultControls);
  warn("forbidden_assertions", forbiddenSummary);
  warn("correct_abstentions", correctAbstentions);
  for (const state of DECISION_STATES) warn(`state_${state}`, stateAccuracy[state]);

  const countsByState = Object.fromEntries(
    DECISION_STATES.map((state) => [
      state,
      scores.filter((entry) => entry.expected.state === state).length,
    ]),
  ) as Record<DecisionState, number>;
  const countsByStage = {
    pairMembers: scores.filter((entry) => entry.pairId !== undefined).length,
    pairGroups: pairDetails.length,
    defaultControls: defaultControlScores.length,
    grantExceptions: supportedScores.length - defaultControlScores.length,
    edges: scores.filter((entry) => entry.pairId === undefined).length,
  };
  return {
    schema: DECISION_SUPPORT_REPORT_SCHEMA,
    rubric: DECISION_SUPPORT_RUBRIC,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    split: options.split ?? "all",
    ciSubset: options.ciSubset ?? false,
    selectedIds: scores.map((entry) => entry.id),
    dataset: {
      n: scores.length,
      countsByState,
      countsByStage,
    },
    rates: {
      supported,
      pairsBothCorrect,
      defaultControls,
      forbiddenAssertions: forbiddenSummary,
      wrongSubjectGrants: wrongSubjectSummary,
      integrity,
      correctAbstentions,
      stateAccuracy,
      forbiddenByState,
      retrieval,
    },
    pairDetails,
    gates: {
      thresholds,
      failures,
      warnings,
      pass: failures.length === 0,
    },
    cases: [...scores],
  };
}

export function summarizeGateResult(report: DecisionSupportReport): {
  pass: boolean;
  failures: string[];
  warnings: string[];
} {
  return {
    pass: report.gates.pass,
    failures: report.gates.failures,
    warnings: report.gates.warnings,
  };
}
