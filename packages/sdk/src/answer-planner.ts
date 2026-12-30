/**
 * Deterministic follow-up planning for the client-owned cited answer session
 * (`cortex/answer@1`). The planner is facet-slot aware: compound questions
 * decompose into independent typed slots whose obligations are bounded and
 * non-shareable, follow-up queries target the highest-impact uncovered facet
 * with bound entity/change/bridge context, and normalized-query / proof-set
 * deduplication stops before a duplicate recall is dispatched.
 */

import type { QfsrDecision } from "@mocaos/cortex-core";
import type { AnswerStopReason } from "./answer-contract.ts";

export type { AnswerStopReason } from "./answer-contract.ts";

export type FacetSlotKind =
  | "date_time"
  | "approver"
  | "authority"
  | "entity"
  | "boolean"
  | "count"
  | "currency"
  | "property"
  | "string";

export interface AnswerFacetSlot {
  slotId: string;
  index: number;
  kind: FacetSlotKind;
  cue: string;
  text: string;
  subject: string;
  required: boolean;
}

export type FacetObligationStatus =
  | "resolved"
  | "missing"
  | "ambiguous"
  | "conflicted"
  | "inapplicable";

export interface FacetObligation {
  slotId: string;
  label: string;
  kind: FacetSlotKind;
  status: FacetObligationStatus;
  missingFacet: string | null;
  evidenceIds: string[];
  reason: string | null;
}

export interface FacetSignalInput {
  qfsr?: QfsrDecision | null;
  slots?: readonly AnswerFacetSlot[];
  evidence?: readonly {
    id: string;
    text: string;
    conflictGroupId?: string;
    conflictSide?: string;
    standing?: string;
  }[];
  missingFacets?: readonly string[];
  clarificationQuestion?: string | null;
  clarificationOptions?: readonly { branchId: string; label: string }[];
  subjectBound?: boolean;
  factSatisfied?: boolean;
  countComplete?: boolean;
  bitemporalApplicable?: boolean;
  authorityStatus?:
    | "explicit_authority"
    | "conflicting_authority"
    | "missing_authority";
}

export interface AnswerFacet {
  fact: string;
  impact?: number;
  entity?: string;
  changeId?: string;
  bridge?: string;
}

export interface AnswerPlanStep {
  query: string;
  missingFact: string;
}

export interface AnswerPlannerState {
  query: string;
  missing: readonly string[];
  seenSupportIds: ReadonlySet<string>;
  prevSupportDigest: string | null;
  currentSupportDigest: string;
  followUpsUsed: number;
  maxFollowUps?: number;
  deadlineMs: number;
  nowMs: number;
  aborted?: boolean;
  obligations?: readonly FacetObligation[];
  facets?: readonly AnswerFacet[];
  boundEntity?: string;
  boundChangeId?: string;
  boundBridge?: string;
  dispatchedQueries?: readonly string[];
  seenProofFingerprints?: readonly string[];
  conflict?: boolean;
  expiredAuthority?: boolean;
  budgetExhausted?: boolean;
}

export interface AnswerPlanDecision {
  step: AnswerPlanStep | null;
  stop: AnswerStopReason | null;
  obligation?: FacetObligation | null;
  obligations?: FacetObligation[];
  clarify?: {
    question: string;
    options: Array<{ branchId: string; label: string }>;
  };
}

const DEFAULT_MAX_FOLLOW_UPS = 2;
const CEILING_FOLLOW_UPS = 2;

function followUpCeiling(maxFollowUps: number | undefined): number {
  if (maxFollowUps === undefined) return DEFAULT_MAX_FOLLOW_UPS;
  if (!Number.isFinite(maxFollowUps)) return DEFAULT_MAX_FOLLOW_UPS;
  return Math.max(0, Math.min(CEILING_FOLLOW_UPS, Math.floor(maxFollowUps)));
}

export function normalizeFollowUpQuery(query: string): string {
  return String(query ?? "")
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

function targetedQuery(query: string, missingFact: string): string {
  const base = query.trim();
  if (base.length === 0) return missingFact;
  return base.toLowerCase().includes(missingFact.toLowerCase())
    ? base
    : `${base} ${missingFact}`;
}

function targetedFacetQuery(
  query: string,
  missingFact: string,
  state: Pick<AnswerPlannerState, "boundEntity" | "boundChangeId" | "boundBridge"> & {
    forceAppend?: boolean;
  },
): string {
  const base = query.trim();
  const parts: string[] = [];
  if (base.length > 0) parts.push(base);
  const lower = base.toLowerCase();
  const fact = missingFact.trim();
  if (fact.length > 0) {
    if (state.forceAppend === true || !lower.includes(fact.toLowerCase())) {
      parts.push(fact);
    }
  }
  for (const binding of [state.boundChangeId, state.boundEntity, state.boundBridge]) {
    const value = typeof binding === "string" ? binding.trim() : "";
    if (value.length === 0) continue;
    if (lower.includes(value.toLowerCase()) || parts.join(" ").toLowerCase().includes(value.toLowerCase())) {
      continue;
    }
    parts.push(value);
  }
  return parts.join(" ").trim();
}

// ---------------------------------------------------------------------------
// Deterministic facet decomposition
// ---------------------------------------------------------------------------

const STOP = new Set([
  "what", "when", "where", "who", "whom", "whose", "which", "why", "how",
  "does", "do", "did", "is", "are", "was", "were", "am", "be", "been",
  "the", "a", "an", "and", "or", "for", "with", "that", "this", "these",
  "those", "from", "into", "about", "tell", "show", "give", "list", "find",
  "name", "please", "can", "could", "should", "would", "will", "shall",
  "has", "have", "had", "it", "its", "they", "them", "their", "to", "of",
  "in", "on", "at", "by", "as", "we", "you", "i", "me", "my", "our",
  "please", "happen", "happens", "happened",
]);

function stemWord(token: string): string {
  let value = token.normalize("NFKC").toLowerCase();
  if (value.length <= 3) return value;
  if (value.endsWith("ies") && value.length > 4) return `${value.slice(0, -3)}y`;
  for (const suffix of [
    "ing", "ers", "er", "ed", "es", "s", "ion", "ive", "ity", "ness", "ment", "al",
  ]) {
    if (value.endsWith(suffix) && value.length - suffix.length >= 3) {
      value = value.slice(0, -suffix.length);
      break;
    }
  }
  return value;
}

function wordTokens(text: string): string[] {
  return (
    String(text ?? "")
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

function stemSet(text: string, dropStop = true): Set<string> {
  const out = new Set<string>();
  for (const word of wordTokens(text)) {
    if (dropStop && (STOP.has(word) || word.length < 2)) continue;
    out.add(stemWord(word));
  }
  return out;
}

const DATE_VALUE_RE =
  /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}|(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?|january|february|march|april|may|june|july|august|september|october|november|december|tomorrow|today|tonight|next\s+week|this\s+week|q[1-4])\b|(?<![\p{L}\p{N}-])20\d{2}(?![\p{L}\p{N}-])/iu;

const APPROVER_VALUE_RE =
  /\b(?:approved\s+by|approver|approval|approved|authori[sz]ed(?:\s+by)?|authori[sz]er|sign(?:ed)?\s+off|signed\s+by|owner|head\s+of|director|manager|lead|chief|officer|vp|vice\s+president|chair)\b/iu;

const AUTHORITY_VALUE_RE =
  /\b(?:standing|authority|trusted|accepted|authoritative|admissible|verified)\b/iu;

const NUMBER_VALUE_RE = /\b(?:\d+(?:[.,]\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/iu;
const CURRENCY_VALUE_RE = /(?:[$€£¥]|\b(?:usd|eur|gbp|jpy|cny|chf|cad|aud|cost|fee|price|amount)\b)/iu;
const BOOLEAN_VALUE_RE = /\b(?:yes|no|true|false|not|never|always|enabled|disabled|allowed|forbidden|required|optional)\b/iu;

function classifyClause(clause: string): { kind: FacetSlotKind; cue: string } {
  const lower = clause.toLowerCase();
  if (/\b(?:when|date|deadline|expires?|effective|scheduled|day|time|until)\b/u.test(lower) || DATE_VALUE_RE.test(clause)) {
    const cue = lower.match(/\b(?:when|date|deadline|expires?|effective|scheduled|until)\b/u)?.[0] ?? "when";
    return { kind: "date_time", cue };
  }
  const approverCue = lower.match(
    /\b(?:who|whom|approved|approver|approval|authori[sz]ed|authori[sz]er|owner|signed\s+off)\b/u,
  );
  if (approverCue) return { kind: "approver", cue: approverCue[0] };
  if (/\b(?:standing|authority|trusted|accepted)\b/u.test(lower)) {
    return { kind: "authority", cue: "authority" };
  }
  if (/\b(?:how\s+many|count|total|number)\b/u.test(lower)) {
    return { kind: "count", cue: "count" };
  }
  if (/\b(?:how\s+much|cost|fee|price|amount|budget|currency)\b/u.test(lower)) {
    return { kind: "currency", cue: "currency" };
  }
  if (/\b(?:is|are|does|can|could|was|were|will|should)\b/u.test(lower) && BOOLEAN_VALUE_RE.test(lower)) {
    return { kind: "boolean", cue: "boolean" };
  }
  if (/\b(?:which|who\s+else|name|entity|vendor|partner|organization)\b/u.test(lower)) {
    return { kind: "entity", cue: "which" };
  }
  const lead = lower.match(/^[a-z]+/u)?.[0] ?? "";
  return { kind: "property", cue: lead };
}

function clauseStartsInterrogativeOrCue(clause: string): boolean {
  const trimmed = clause.trim();
  if (trimmed.length === 0) return false;
  if (
    /^(?:when|who|whom|whose|which|what|where|why|how|is|are|was|were|does|do|did|can|could|should|would|will|has|have|had)\b/iu.test(
      trimmed,
    )
  ) {
    return true;
  }
  return classifyClause(trimmed).kind !== "property";
}

function splitClauses(query: string): string[] {
  const normalized = String(query ?? "").normalize("NFKC").trim();
  if (normalized.length === 0) return [];
  const raw: string[] = [];
  const separator = /(?:\s+and\s+|\s*;\s*|\s*,\s*then\s+|\s+also\s+|\s+plus\s+)/giu;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = separator.exec(normalized)) !== null) {
    const left = normalized.slice(last, match.index).trim();
    const remainder = normalized.slice(match.index + match[0].length).trim();
    if (left.length === 0 || remainder.length === 0) continue;
    // Split only when the right clause looks like its own question / cue.
    if (!clauseStartsInterrogativeOrCue(remainder)) continue;
    raw.push(left);
    last = match.index + match[0].length;
  }
  raw.push(normalized.slice(last).trim());
  const cleaned = raw.map((part) => part.replace(/^[,\s]+|[,\s]+$/gu, "")).filter((part) => part.length > 0);
  return cleaned.length > 0 ? cleaned : [normalized];
}

function extractSharedSubject(firstClause: string): string {
  const words = firstClause
    .replace(/[?!.,;:]+$/gu, "")
    .split(/\s+/u)
    .filter((word) => word.length > 0);
  const subjectWords: string[] = [];
  for (const word of words) {
    const lower = word.toLowerCase();
    if (subjectWords.length === 0 && (STOP.has(lower) || lower === "approver" || lower === "approved")) {
      continue;
    }
    if (lower === "it" || lower === "they" || lower === "that" || lower === "this") continue;
    subjectWords.push(word);
  }
  if (subjectWords.length === 0) return "";
  // Trim trailing interrogative framing words such as "take"/"do".
  while (subjectWords.length > 1 && STOP.has(subjectWords[subjectWords.length - 1]!.toLowerCase())) {
    subjectWords.pop();
  }
  return subjectWords.join(" ");
}

export function canonicalFacetLabel(kind: FacetSlotKind): string {
  switch (kind) {
    case "date_time": return "date_time";
    case "approver": return "approver";
    case "authority": return "authority_standing";
    case "count": return "count_completeness";
    case "currency": return "requested_property";
    case "boolean": return "requested_property";
    case "entity": return "requested_property";
    case "string": return "requested_property";
    case "property": return "requested_property";
  }
}

export function decomposeQuestion(query: string): AnswerFacetSlot[] {
  const clauses = splitClauses(query);
  if (clauses.length === 0) {
    return [];
  }
  const subject = extractSharedSubject(clauses[0]!);
  const slots: AnswerFacetSlot[] = [];
  for (let index = 0; index < clauses.length; index += 1) {
    const text = clauses[index]!.trim();
    const { kind, cue } = classifyClause(text);
    const clauseSubject = index === 0 ? subject : subject;
    const resolvedText = /\b(?:it|that|this|they)\b/iu.test(text)
      ? text.replace(/\b(?:it|that|this|they)\b/giu, subject || "subject")
      : text;
    slots.push({
      slotId: `slot-${index}`,
      index,
      kind,
      cue,
      text: resolvedText,
      subject: clauseSubject,
      required: true,
    });
  }
  return slots;
}

// ---------------------------------------------------------------------------
// Type-gated, non-shareable slot satisfaction
// ---------------------------------------------------------------------------

export function slotEvidenceMatches(
  slot: Pick<AnswerFacetSlot, "kind" | "text" | "subject" | "cue">,
  span: string,
  _claimedSubject?: string,
): boolean {
  const text = String(span ?? "");
  if (text.trim().length === 0) return false;
  const evidenceStems = stemSet(text);
  const clauseStems = stemSet(slot.text);
  const subjectStems = stemSet(slot.subject);
  let lexicalOverlap = false;
  for (const token of clauseStems) {
    if (evidenceStems.has(token)) {
      lexicalOverlap = true;
      break;
    }
  }
  if (!lexicalOverlap) {
    for (const token of subjectStems) {
      if (evidenceStems.has(token)) {
        lexicalOverlap = true;
        break;
      }
    }
  }
  if (!lexicalOverlap) return false;

  switch (slot.kind) {
    case "date_time":
      return DATE_VALUE_RE.test(text);
    case "approver":
      return APPROVER_VALUE_RE.test(text);
    case "authority":
      return AUTHORITY_VALUE_RE.test(text);
    case "count":
      return NUMBER_VALUE_RE.test(text);
    case "currency":
      return CURRENCY_VALUE_RE.test(text);
    case "boolean":
      return BOOLEAN_VALUE_RE.test(text);
    case "entity": {
      // Named entity / org / vendor cue: two adjacent capitalized words or a
      // recognized entity/role term.
      if (/\b[A-Z][\p{L}]+(?:\s+[A-Z][\p{L}]+)+\b/u.test(text)) return true;
      return /\b(?:entity|vendor|partner|organization|company|project)\b/iu.test(text);
    }
    case "property":
    case "string": {
      // Must match a non-framing clause term beyond the shared subject noun
      // when one exists; subject-only matches never satisfy a property slot.
      const nonSubject = new Set<string>();
      for (const token of clauseStems) {
        if (!subjectStems.has(token)) nonSubject.add(token);
      }
      if (nonSubject.size === 0) return lexicalOverlap;
      for (const token of nonSubject) {
        if (evidenceStems.has(token)) return true;
      }
      // A value type predicate can still ground a subject-overlapping span.
      return DATE_VALUE_RE.test(text) || NUMBER_VALUE_RE.test(text) || CURRENCY_VALUE_RE.test(text);
    }
  }
}

function facetTokensForMissingFacet(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes("authority")) return "authority_standing";
  if (lower.includes("approv")) return "approver";
  if (lower.includes("date") || lower.includes("bitemporal") || lower.includes("time")) return "date_time";
  if (lower.includes("count")) return "count_completeness";
  return "requested_property";
}

export function evaluateFacetObligations(
  input: FacetSignalInput & { slots: readonly AnswerFacetSlot[] },
): FacetObligation[] {
  const slots = input.slots ?? [];
  const evidence = input.evidence ?? [];
  const consumed = new Set<string>();
  const obligations: FacetObligation[] = slots.map((slot) => {
    const label = canonicalFacetLabel(slot.kind);
    return {
      slotId: slot.slotId,
      label,
      kind: slot.kind,
      status: slot.required ? "missing" : "inapplicable",
      missingFacet: slot.required ? label : null,
      evidenceIds: [],
      reason: null,
    };
  });

  for (const obligation of obligations) {
    if (obligation.status === "inapplicable") continue;
    const slot = slots.find((entry) => entry.slotId === obligation.slotId);
    if (!slot) continue;
    for (const span of evidence) {
      if (consumed.has(span.id)) continue;
      if (span.standing === "withdrawn" || span.standing === "retracted" || span.standing === "expired") {
        continue;
      }
      if (slotEvidenceMatches(slot, span.text)) {
        consumed.add(span.id);
        obligation.status = "resolved";
        obligation.missingFacet = null;
        obligation.evidenceIds = [span.id];
        break;
      }
    }
  }

  const qfsr = input.qfsr ?? null;
  const authorityStatus = input.authorityStatus ?? qfsr?.facetDiagnostics?.flags?.authorityStatus;
  const missingFacets = [
    ...(input.missingFacets ?? []),
    ...(qfsr?.missingFacets ?? []),
  ].map(facetTokensForMissingFacet);

  if (qfsr !== null) {
    if (qfsr.route === "clarify") {
      for (const obligation of obligations) {
        if (obligation.status !== "inapplicable" && obligation.status !== "resolved") {
          obligation.status = "ambiguous";
          obligation.reason = qfsr.clarificationQuestion ?? "clarification_required";
          obligation.missingFacet = obligation.label;
        }
      }
    } else if (qfsr.route === "conflict" || authorityStatus === "conflicting_authority") {
      for (const obligation of obligations) {
        if (obligation.status === "resolved") {
          obligation.status = "conflicted";
          obligation.reason = qfsr.abstentionReason ?? "conflicting_authority";
        }
      }
    } else if (qfsr.route === "abstain") {
      for (const facet of missingFacets) {
        const target = obligations.find(
          (obligation) =>
            obligation.status !== "inapplicable" &&
            (obligation.kind === facet ||
              obligation.label === facet ||
              (facet === "approver" && obligation.kind === "approver")),
        );
        if (target !== undefined && target.status === "missing") {
          target.missingFacet = facet;
          target.reason = qfsr.abstentionReason ?? "insufficient_evidence";
        }
      }
      // An abstain with no mapped facet leaves unmapped required slots missing.
    }
  } else if (authorityStatus === "conflicting_authority") {
    for (const obligation of obligations) {
      if (obligation.status === "resolved") {
        obligation.status = "conflicted";
        obligation.reason = "conflicting_authority";
      }
    }
  } else if (input.clarificationQuestion !== undefined && input.clarificationQuestion !== null) {
    for (const obligation of obligations) {
      if (obligation.status === "missing") {
        obligation.status = "ambiguous";
        obligation.reason = input.clarificationQuestion;
        obligation.missingFacet = obligation.label;
      }
    }
  }

  if (authorityStatus === "missing_authority") {
    for (const obligation of obligations) {
      if (obligation.kind === "approver" || obligation.kind === "authority") {
        if (obligation.status === "missing") {
          obligation.missingFacet = obligation.kind === "approver" ? "approver" : "authority_standing";
        }
      }
    }
  }

  return obligations;
}

// ---------------------------------------------------------------------------
// Follow-up planning
// ---------------------------------------------------------------------------

export function planFacetFollowUp(
  obligationsInput: readonly FacetObligation[],
  state: AnswerPlannerState,
): AnswerPlanDecision & {
  obligation: FacetObligation | null;
  obligations: FacetObligation[];
} {
  const obligations = obligationsInput.map((obligation) => ({
    ...obligation,
    evidenceIds: [...obligation.evidenceIds],
  }));
  const ambiguous = obligations.find((obligation) => obligation.status === "ambiguous");
  if (ambiguous !== undefined) {
    if (state.followUpsUsed >= followUpCeiling(state.maxFollowUps)) {
      return { step: null, stop: "no_gain", obligation: ambiguous, obligations };
    }
    return {
      step: null,
      stop: null,
      obligation: ambiguous,
      obligations,
      clarify: {
        question: `Which ${ambiguous.label} do you mean?`,
        options: [],
      },
    };
  }
  const conflicted = obligations.find((obligation) => obligation.status === "conflicted");
  if (conflicted !== undefined) {
    return { step: null, stop: "contested", obligation: conflicted, obligations };
  }
  const required = obligations.filter((obligation) => obligation.status !== "inapplicable");
  const firstMissing = required.find((obligation) => obligation.status === "missing");
  if (firstMissing === undefined) {
    return { step: null, stop: "covered", obligation: null, obligations };
  }
  if (state.aborted === true) {
    return { step: null, stop: "cancelled", obligation: firstMissing, obligations };
  }
  if (
    !Number.isFinite(state.nowMs) ||
    !Number.isFinite(state.deadlineMs) ||
    state.nowMs >= state.deadlineMs
  ) {
    return { step: null, stop: "deadline", obligation: firstMissing, obligations };
  }
  if (state.expiredAuthority === true) {
    return { step: null, stop: "missing_authority", obligation: firstMissing, obligations };
  }
  if (state.conflict === true) {
    return { step: null, stop: "contested", obligation: firstMissing, obligations };
  }
  if (state.budgetExhausted === true) {
    return { step: null, stop: "budget_exhausted", obligation: firstMissing, obligations };
  }
  if (state.prevSupportDigest === state.currentSupportDigest) {
    return { step: null, stop: "repeated_support", obligation: firstMissing, obligations };
  }
  if (
    state.seenProofFingerprints !== undefined &&
    state.seenProofFingerprints.includes(state.currentSupportDigest)
  ) {
    return { step: null, stop: "no_gain", obligation: firstMissing, obligations };
  }
  if (state.followUpsUsed >= followUpCeiling(state.maxFollowUps)) {
    return { step: null, stop: "no_gain", obligation: firstMissing, obligations };
  }
  const missingFact = firstMissing.missingFacet ?? firstMissing.label;
  const planned = targetedFacetQuery(state.query, missingFact, {
    ...(state.boundEntity !== undefined ? { boundEntity: state.boundEntity } : {}),
    ...(state.boundChangeId !== undefined ? { boundChangeId: state.boundChangeId } : {}),
    ...(state.boundBridge !== undefined ? { boundBridge: state.boundBridge } : {}),
    forceAppend: firstMissing.kind === "approver",
  });
  const normalized = normalizeFollowUpQuery(planned);
  if (
    state.dispatchedQueries !== undefined &&
    state.dispatchedQueries.some((entry) => normalizeFollowUpQuery(entry) === normalized)
  ) {
    return {
      step: null,
      stop: state.prevSupportDigest === state.currentSupportDigest ? "repeated_support" : "no_gain",
      obligation: firstMissing,
      obligations,
    };
  }
  return {
    step: { query: planned, missingFact },
    stop: null,
    obligation: firstMissing,
    obligations,
  };
}

/**
 * Decide the next targeted follow-up or stop. Precedence: cancellation,
 * deadline, expired authority, conflict, budget, full coverage, repeated
 * support set, no-gain proof fingerprint, follow-up budget, then the
 * highest-impact uncovered facet / first missing fact.
 */
export function nextFollowUpStep(state: AnswerPlannerState): AnswerPlanDecision {
  if (state.aborted === true) return { step: null, stop: "cancelled" };
  if (
    !Number.isFinite(state.nowMs) ||
    !Number.isFinite(state.deadlineMs) ||
    state.nowMs >= state.deadlineMs
  ) {
    return { step: null, stop: "deadline" };
  }
  if (state.expiredAuthority === true) return { step: null, stop: "missing_authority" };
  if (state.conflict === true) return { step: null, stop: "contested" };
  if (state.budgetExhausted === true) return { step: null, stop: "budget_exhausted" };

  if (state.obligations !== undefined && state.obligations.length > 0) {
    const decision = planFacetFollowUp(state.obligations, state);
    if (decision.clarify !== undefined) {
      return {
        step: null,
        stop: decision.stop,
        obligation: decision.obligation ?? null,
        obligations: decision.obligations ?? [],
        clarify: decision.clarify,
      };
    }
    return {
      step: decision.step,
      stop: decision.stop,
      obligation: decision.obligation ?? null,
      obligations: decision.obligations ?? [],
    };
  }

  const facetList = state.facets;
  let missingFact: string | undefined;
  if (Array.isArray(facetList) && facetList.length > 0) {
    const candidates = facetList
      .map((facet, index) => ({ facet, index }))
      .filter(
        ({ facet }) =>
          typeof facet.fact === "string" &&
          facet.fact.trim().length > 0 &&
          (state.missing.length === 0 ||
            state.missing.some(
              (missing) => missing.trim().toLowerCase() === facet.fact.trim().toLowerCase(),
            )),
      );
    if (candidates.length > 0) {
      candidates.sort((left, right) => {
        const leftImpact =
          typeof left.facet.impact === "number" && Number.isFinite(left.facet.impact)
            ? left.facet.impact
            : Number.NEGATIVE_INFINITY;
        const rightImpact =
          typeof right.facet.impact === "number" && Number.isFinite(right.facet.impact)
            ? right.facet.impact
            : Number.NEGATIVE_INFINITY;
        if (rightImpact !== leftImpact) return rightImpact - leftImpact;
        return left.index - right.index;
      });
      missingFact = candidates[0]!.facet.fact.trim();
    }
  }
  if (missingFact === undefined) {
    missingFact = Array.isArray(state.missing)
      ? state.missing.find((fact) => typeof fact === "string" && fact.trim().length > 0)?.trim()
      : undefined;
  }
  if (missingFact === undefined) return { step: null, stop: "covered" };

  if (state.prevSupportDigest === state.currentSupportDigest) {
    return { step: null, stop: "repeated_support" };
  }
  if (
    state.seenProofFingerprints !== undefined &&
    state.seenProofFingerprints.includes(state.currentSupportDigest)
  ) {
    return { step: null, stop: "no_gain" };
  }
  if (state.followUpsUsed >= followUpCeiling(state.maxFollowUps)) {
    return { step: null, stop: "no_gain" };
  }

  const facets = Array.isArray(state.facets) ? state.facets : [];
  const selected = facets.find(
    (facet) =>
      typeof facet.fact === "string" &&
      facet.fact.trim().toLowerCase() === missingFact!.toLowerCase(),
  );
  const planned = selected !== undefined
    ? targetedFacetQuery(state.query, missingFact, {
        ...(state.boundEntity !== undefined ? { boundEntity: state.boundEntity } : {}),
        ...(state.boundChangeId !== undefined ? { boundChangeId: state.boundChangeId } : {}),
        ...(state.boundBridge !== undefined ? { boundBridge: state.boundBridge } : {}),
        ...(selected.entity !== undefined ? { boundEntity: selected.entity } : {}),
        ...(selected.changeId !== undefined ? { boundChangeId: selected.changeId } : {}),
        ...(selected.bridge !== undefined ? { boundBridge: selected.bridge } : {}),
        forceAppend: false,
      })
    : targetedQuery(state.query, missingFact);
  const normalized = normalizeFollowUpQuery(planned);
  if (
    state.dispatchedQueries !== undefined &&
    state.dispatchedQueries.some((entry) => normalizeFollowUpQuery(entry) === normalized)
  ) {
    return {
      step: null,
      stop: state.prevSupportDigest === state.currentSupportDigest ? "repeated_support" : "no_gain",
    };
  }

  return {
    step: {
      query: planned,
      missingFact,
    },
    stop: null,
  };
}
