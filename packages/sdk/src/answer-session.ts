/**
 * Wave 94 — client-owned cited answer session (`cortex/answer@1`).
 *
 * One initial recall, at most two targeted follow-ups and one optional caller
 * reader composition share a deadline and AbortSignal. With no reader the
 * packet is deterministic extractive; invalid reader generation is discarded
 * for the verified extractive/unknown packet with stop `invalid_generation`.
 * Reads only: never writes evidence.
 */
import {
  buildQuantityClaim,
  compareQuantityClaims,
  findUtf8ByteSpans,
  parseDeclaredQuantities,
  sha256Hex,
  utf8ByteLength as utf8Length,
  verifyUtf8ByteSpan,
  type QuantityClaim,
  type QuantityRelation,
  type RecallResponse,
} from "@mocaos/cortex-core";
import {
  ANSWER_SCHEMA,
  validateCortexAnswer,
  type AnswerClaim,
  type AnswerOutcome,
  type AnswerSourceRef,
  type AnswerStopReason,
  type CortexAnswer,
} from "./answer-contract.ts";
import {
  verifyAnswerGrounding,
  verifyCompositionGrounding,
  type GroundingAnswer,
  type ParentContent,
} from "./answer-grounding.ts";
import {
  canonicalFacetLabel,
  decomposeQuestion,
  evaluateFacetObligations,
  nextFollowUpStep as planNextFollowUpStep,
  normalizeFollowUpQuery,
  type AnswerFacetSlot,
  type AnswerPlanDecision,
  type AnswerPlannerState,
  type FacetObligation,
} from "./answer-planner.ts";

export { ANSWER_SCHEMA, validateCortexAnswer, verifyAnswerGrounding, verifyCompositionGrounding };
export { normalizeFollowUpQuery };
export type { AnswerClaim, AnswerOutcome, AnswerSourceRef, AnswerStopReason, CortexAnswer };
export type AnswerStop = AnswerStopReason;
export type {
  AnswerFacetSlot,
  AnswerPlanStep,
  AnswerPlannerState,
  FacetObligation,
} from "./answer-planner.ts";

export interface FollowUpStep {
  query: string;
  missing: string[];
}

/** Planner-compatible entry point plus the session's legacy targeted step. */
export function nextFollowUpStep(state: AnswerPlannerState): AnswerPlanDecision;
export function nextFollowUpStep(input: {
  query: string;
  sources: readonly AnswerSourceRef[];
  missing: readonly string[];
  attempt: number;
}): FollowUpStep | null;
export function nextFollowUpStep(
  input: AnswerPlannerState | {
    query: string;
    sources: readonly AnswerSourceRef[];
    missing: readonly string[];
    attempt: number;
  },
): AnswerPlanDecision | FollowUpStep | null {
  if ("attempt" in input && "sources" in input) {
    if (input.attempt >= SESSION_MAX_RECALLS || input.missing.length === 0) return null;
    const missing = [...new Set(input.missing.map((item) => item.trim()).filter(Boolean))];
    if (missing.length === 0) return null;
    const query = input.query.trim();
    const target = missing.join(" ");
    const combined = query.toLowerCase().includes(target.toLowerCase())
      ? query
      : `${target} ${query}`.trim();
    return { query: combined.length > 0 ? combined : target, missing };
  }
  return planNextFollowUpStep(input);
}

const SESSION_MAX_RECALLS = 2; // targeted follow-ups after the initial recall

export interface AnswerReader {
  (input: {
    query: string;
    sources: readonly AnswerSourceRef[];
    missing: readonly string[];
    signal?: AbortSignal;
  }): Promise<{
    claims: AnswerClaim[];
    outcome?: AnswerOutcome;
    missing?: readonly string[];
    alternatives?: AnswerClaim[];
    clarification?: string;
    sources?: readonly AnswerSourceRef[];
  }>;
}

type BoundExpiry = "cancelled" | "deadline";
type Bounded<T> =
  | { kind: "value"; value: T }
  | { kind: "expired"; stop: BoundExpiry }
  | { kind: "error"; error: unknown };

const STOP_WORDS = new Set([
  "what", "when", "where", "who", "whom", "whose", "which", "why", "how",
  "does", "do", "did", "is", "are", "was", "were", "the", "and", "for",
  "with", "that", "this", "from", "into", "about", "tell", "show", "give",
  "list", "find", "name", "please", "can", "could", "should", "would",
  "has", "have", "had", "happen", "happens", "happened",
]);
const MAX_TIMER_MS = 2_147_483_647;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};
const hasOwn = (record: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);
const READER_OUTCOMES = new Set(["supported", "partial", "clarify", "contested", "unknown"]);
const READER_STOPS = new Set([
  "covered", "repeated_support", "missing_authority", "contested", "no_gain",
  "deadline", "cancelled", "budget_exhausted", "unsupported_capability", "invalid_generation",
]);
const READER_RESULT_KEYS = new Set([
  "claims", "outcome", "sources", "alternatives", "clarification", "missing",
  "schema", "instruction", "stop", "calls",
]);
const nonEmpty = (value: unknown): string =>
  typeof value === "string" && value.trim().length > 0 ? value : "";
const estimateTokens = (text: string): number => Math.max(1, Math.ceil(text.length / 4));
const cloneSource = (source: AnswerSourceRef): AnswerSourceRef => ({
  ...source,
  locator: { ...source.locator },
});
const cloneClaim = (claim: AnswerClaim): AnswerClaim => ({
  text: claim.text,
  support: [...claim.support],
});

function verifyUtf8Slice(
  content: string,
  quote: string,
  start: number,
  end: number,
): { ok: boolean; reason?: string } {
  const verification = verifyUtf8ByteSpan(
    content,
    { unit: "utf8_byte", start, end },
    quote,
  );
  return verification.ok
    ? { ok: true }
    : { ok: false, reason: verification.reason };
}
function readDeclaredByteRange(value: unknown): {
  present: boolean;
  valid: boolean;
  start?: number;
  end?: number;
} {
  if (!isRecord(value)) return { present: false, valid: false };
  const unit = value["unit"];
  if (unit !== undefined && unit !== "utf8_byte") return { present: true, valid: false };
  const rawStart =
    value["byteStart"] ?? value["utf8ByteStart"] ?? value["start"] ?? value["byte_start"];
  const rawEnd =
    value["byteEnd"] ?? value["utf8ByteEnd"] ?? value["end"] ?? value["byte_end"];
  if (rawStart === undefined && rawEnd === undefined) return { present: false, valid: false };
  if (
    typeof rawStart !== "number" ||
    typeof rawEnd !== "number" ||
    !Number.isSafeInteger(rawStart) ||
    !Number.isSafeInteger(rawEnd) ||
    rawStart < 0 ||
    rawEnd <= rawStart
  ) {
    return { present: true, valid: false };
  }
  return { present: true, valid: true, start: rawStart, end: rawEnd };
}
function normalizeClaimText(text: string): string {
  return text.trim().replace(/\s+/gu, " ").toLowerCase();
}
function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}
function revisionForItem(raw: Record<string, unknown>, evId: string, fallback: string): string {
  const locator = isRecord(raw["locator"]) ? raw["locator"] : undefined;
  return (
    nonEmpty(locator?.["revision"]) ||
    nonEmpty(raw["revision"]) ||
    nonEmpty(raw["contentHash"]) ||
    nonEmpty(raw["content_hash"]) ||
    fallback ||
    evId
  );
}
function effectiveContentHash(
  parentText: string,
  candidates: Array<unknown>,
): string | undefined {
  for (const candidate of candidates) {
    if (isSha256Hex(candidate)) {
      if (sha256Hex(parentText).toLowerCase() === candidate.toLowerCase()) return candidate;
      return undefined;
    }
  }
  return undefined;
}

function queryTokens(query: string): string[] {
  const out: string[] = [];
  for (const word of query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if ((word.length < 3 && !/\d/u.test(word)) || STOP_WORDS.has(word) || out.includes(word)) continue;
    out.push(word);
  }
  return out;
}

function extractSentence(content: string, tokens: readonly string[]): string {
  const text = content.trim();
  const sentences = text.split(/(?<=[.!?])\s+/u).map((s) => s.trim()).filter(Boolean);
  let best = sentences[0] ?? text;
  let bestScore = -1;
  for (const sentence of sentences) {
    const lower = sentence.toLowerCase();
    const score = tokens.reduce((sum, token) => sum + (lower.includes(token) ? 1 : 0), 0);
    if (score > bestScore) { best = sentence; bestScore = score; }
  }
  return best;
}

function createSessionClock(input: {
  deadlineMs?: number;
  signal?: AbortSignal;
  now?: () => number;
}) {
  const now = input.now ?? (() => Date.now());
  const hasDeadline =
    typeof input.deadlineMs === "number" && Number.isFinite(input.deadlineMs);
  const duration = hasDeadline ? Math.max(0, Math.floor(input.deadlineMs as number)) : undefined;
  const deadlineAt = duration !== undefined ? now() + duration : undefined;
  const realDeadlineAt = duration !== undefined ? Date.now() + duration : undefined;
  const signal = input.signal;

  const expiry = (): BoundExpiry | null => {
    if (signal?.aborted === true) return "cancelled";
    if (duration !== undefined && deadlineAt !== undefined && realDeadlineAt !== undefined) {
      if (now() >= deadlineAt || Date.now() >= realDeadlineAt) return "deadline";
    }
    return null;
  };

  const remaining = (): number | undefined => {
    if (duration === undefined || deadlineAt === undefined || realDeadlineAt === undefined) {
      return undefined;
    }
    return Math.max(0, Math.min(deadlineAt - now(), realDeadlineAt - Date.now()));
  };

  const wait = <T>(factory: () => Promise<T> | T): Promise<Bounded<T>> => {
    const pre = expiry();
    if (pre !== null) return Promise.resolve({ kind: "expired", stop: pre });
    return new Promise<Bounded<T>>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => finish({ kind: "expired", stop: "cancelled" });
      function cleanup(): void {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
      function finish(outcome: Bounded<T>): void {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outcome);
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      if (realDeadlineAt !== undefined) {
        const delay = Math.max(0, realDeadlineAt - Date.now());
        if (delay <= 0) {
          finish({ kind: "expired", stop: "deadline" });
          return;
        }
        timer = setTimeout(
          () => finish({ kind: "expired", stop: "deadline" }),
          Math.min(delay, MAX_TIMER_MS),
        );
      }
      let pending: Promise<T>;
      try {
        pending = Promise.resolve(factory());
      } catch (error) {
        finish({ kind: "error", error });
        return;
      }
      pending.then(
        (value) => finish({ kind: "value", value }),
        (error: unknown) => finish({ kind: "error", error }),
      );
    });
  };

  return {
    deadlineAt: deadlineAt ?? Number.MAX_SAFE_INTEGER,
    now,
    expiry,
    remaining,
    wait,
  };
}

function responseSignature(response: unknown): string {
  const items = isRecord(response) && Array.isArray(response["items"]) ? response["items"] : [];
  return items.filter(isRecord).map((item) =>
    [item["scopeId"], item["id"], item["contentHash"], item["content"]]
      .map((part) => (typeof part === "string" ? part : "")).join("\u0000"),
  ).sort().join("\n");
}

function rawClaimCost(value: unknown): number {
  if (!Array.isArray(value)) return 0;
  return value.reduce((sum, claim) => {
    if (!isRecord(claim) || typeof claim["text"] !== "string") return sum;
    return sum + estimateTokens(claim["text"]);
  }, 0);
}

interface FacetSignalOverlay {
  requiredFacets?: readonly string[];
  subjectBound?: boolean;
  factSatisfied?: boolean;
  countComplete?: boolean;
  bitemporalApplicable?: boolean;
  authorityStatus?:
    | "explicit_authority"
    | "conflicting_authority"
    | "missing_authority";
  clarification?: {
    question: string;
    options: Array<{ branchId: string; label: string }>;
  } | null;
}

export async function runAnswerSession(input: {
  recall: (q: string, opts?: Record<string, unknown>) => Promise<RecallResponse>;
  query: string;
  maxTokens?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
  reader?: AnswerReader;
  now?: () => number;
  qfsr?: unknown;
  facetSignals?: FacetSignalOverlay;
}): Promise<CortexAnswer> {
  const clock = createSessionClock({
    ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  const maxTokens = typeof input.maxTokens === "number" && Number.isFinite(input.maxTokens)
    ? Math.max(0, Math.floor(input.maxTokens)) : 1024;
  const query = input.query.trim();
  const tokens = queryTokens(input.query);
  const sources: AnswerSourceRef[] = [];
  const claims: AnswerClaim[] = [];
  const parentContents = new Map<string, ParentContent>();
  const seen = new Set<string>();
  let recallCalls = 0;
  let compositionCalls = 0;
  let usedTokens = 0;
  let contested = false;
  let contestedClaims: AnswerClaim[] = [];
  let missing: string[] = [];
  let stop: AnswerStopReason | null = null;
  let outcome: AnswerOutcome = "unknown";
  let alternatives: AnswerClaim[] | undefined;
  let clarification: string | undefined;
  let clarifyQuestion: string | undefined;
  let obligations: FacetObligation[] = [];
  let targetScope: string | null = null;
  let boundEntity = "";
  let boundChangeId = "";
  let boundBridge = "";
  let lastProofFingerprint: string | null = null;
  let expiredAuthority = false;
  const dispatchedQueries: string[] = [normalizeFollowUpQuery(query)];
  const proofFingerprints: string[] = [];
  const signalAborted = (): boolean => input.signal?.aborted === true;
  const slots: AnswerFacetSlot[] = decomposeQuestion(input.query);
  const compoundFacetPath = slots.length > 1 || input.qfsr != null || input.facetSignals !== undefined;
  const approverSingleSlot = slots.length === 1 && slots[0]?.kind === "approver";
  const facetPlannerPath = compoundFacetPath || approverSingleSlot;
  interface QuantitySideRecord {
    ref: string;
    source: AnswerSourceRef;
    quote: string;
    claim: AnswerClaim;
    quantityClaim: QuantityClaim;
    meta: {
      validAt?: number;
      invalidAt?: number;
      claimKey?: string;
    };
  }
  const quantitySideByRef = new Map<string, QuantitySideRecord>();
  const sourceMetaByRef = new Map<
    string,
    { validAt?: number; invalidAt?: number; claimKey?: string; scopeId: string; quote: string }
  >();

  const packet = (finalStop: AnswerStopReason): CortexAnswer => {
    const answer: CortexAnswer = {
      schema: ANSWER_SCHEMA,
      instruction: false,
      outcome,
      stop: finalStop,
      claims: claims.map(cloneClaim),
      sources: sources.map(cloneSource),
      missing: [...missing],
      calls: { recall: recallCalls, composition: compositionCalls },
    };
    if (alternatives !== undefined) answer.alternatives = alternatives.map(cloneClaim);
    if (clarification !== undefined) answer.clarification = clarification;
    return answer;
  };
  const stopped = (finalStop: BoundExpiry): CortexAnswer => {
    outcome = "unknown";
    missing = tokens.length > 0 ? [...tokens] : query.length > 0 ? [query] : [];
    claims.length = 0;
    sources.length = 0;
    parentContents.clear();
    alternatives = undefined;
    clarification = undefined;
    contested = false;
    contestedClaims = [];
    return packet(finalStop);
  };
  interface ContestedSideRecord {
    claim: AnswerClaim;
    source: AnswerSourceRef;
    quote: string;
  }
  const contestedSides: ContestedSideRecord[] = [];
  const emittedSourceRefs = new Map<string, AnswerSourceRef>();

  const ingest = (response: RecallResponse): void => {
    if (!isRecord(response) || !Array.isArray(response["items"])) return;
    const rawItemsAll = (response["items"] as unknown[]).filter(isRecord);
    if (targetScope === null) {
      const stats = isRecord(response["stats"]) ? response["stats"] : undefined;
      const statsScope = stats && typeof stats["scopeId"] === "string" ? stats["scopeId"].trim() : "";
      const scopesQueried = Array.isArray(response["scopesQueried"])
        ? (response["scopesQueried"] as unknown[]).filter(
            (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
          )
        : [];
      const itemScopes = new Set(
        rawItemsAll
          .map((raw) => (typeof raw["scopeId"] === "string" ? raw["scopeId"].trim() : ""))
          .filter((scope) => scope.length > 0),
      );
      const firstItem = rawItemsAll[0];
      const firstItemScope =
        firstItem && typeof firstItem["scopeId"] === "string" ? firstItem["scopeId"].trim() : "";
      if (statsScope.length > 0 && statsScope !== "*" && (itemScopes.size === 0 || itemScopes.has(statsScope))) {
        targetScope = statsScope;
      } else if (
        scopesQueried.length === 1 &&
        (itemScopes.size === 0 || itemScopes.has(scopesQueried[0]!.trim()))
      ) {
        targetScope = scopesQueried[0]!.trim();
      } else if (firstItemScope.length > 0) {
        targetScope = firstItemScope;
      } else if (statsScope.length > 0 && statsScope !== "*") {
        targetScope = statsScope;
      }
    }
    const rawItems = targetScope === null
      ? rawItemsAll
      : rawItemsAll.filter((raw) => {
          const scope = typeof raw["scopeId"] === "string" ? raw["scopeId"].trim() : "";
          return scope.length === 0 || scope === targetScope;
        });
    for (const raw of rawItemsAll) {
      if (boundEntity.length === 0) {
        for (const key of ["entityId", "entity_id", "entity", "subject"]) {
          const value = raw[key];
          if (typeof value === "string" && value.trim().length > 0) {
            boundEntity = value.trim();
            break;
          }
        }
      }
      if (boundChangeId.length === 0) {
        for (const key of ["changeId", "change_id", "txnId", "txn_id"]) {
          const value = raw[key];
          if (typeof value === "string" && value.trim().length > 0) {
            boundChangeId = value.trim();
            break;
          }
        }
        if (boundChangeId.length === 0) {
          const haystack = [
            typeof raw["content"] === "string" ? raw["content"] : "",
            typeof raw["sourceUri"] === "string" ? raw["sourceUri"] : "",
          ].join(" ");
          const match = haystack.match(/\b[A-Z]{2,}[-\s]?\d{2,}\b/u);
          if (match) boundChangeId = match[0].replace(/\s+/gu, "-");
        }
      }
      if (boundBridge.length === 0) {
        for (const key of ["bridge", "bridgeId", "bridge_id", "relation", "predicate"]) {
          const value = raw[key];
          if (typeof value === "string" && value.trim().length > 0) {
            boundBridge = value.trim();
            break;
          }
        }
      }
      if (typeof raw["authorityExpired"] === "boolean" && raw["authorityExpired"]) {
        expiredAuthority = true;
      }
    }

    // Pre-scan authorized parent evidence content for evidence items so a
    // suffix excerpt item never becomes its own offset-0 parent when the full
    // parent is present in the same response.
    const evidenceParents = new Map<
      string,
      { scopeId: string; evidenceId: string; revision: string; content: string }
    >();
    for (const raw of rawItems) {
      const preRole = raw["type"] ?? raw["kind"];
      if (preRole !== "evidence") continue;
      const scopeId = typeof raw["scopeId"] === "string" ? raw["scopeId"] : "";
      const rawId = typeof raw["id"] === "string" ? raw["id"] : "";
      if (!scopeId || !rawId) continue;
      const citations = Array.isArray(raw["citations"])
        ? (raw["citations"] as unknown[]).filter(isRecord)
        : [];
      let candidate: string | undefined;
      if (typeof raw["sourceContent"] === "string") candidate = raw["sourceContent"];
      else if (typeof raw["parentContent"] === "string") candidate = raw["parentContent"];
      else if (citations.length === 0) {
        if (typeof raw["content"] === "string") candidate = raw["content"];
      } else {
        const citationQuote = citations
          .map((citation) => (typeof citation["quote"] === "string" ? citation["quote"] : ""))
          .find((quote) => nonEmpty(quote).length > 0);
        if (
          typeof raw["content"] === "string" &&
          citationQuote !== undefined &&
          findUtf8ByteSpans(raw["content"], citationQuote).length > 0
        ) {
          candidate = raw["content"];
        }
      }
      if (candidate === undefined || candidate.trim().length === 0) continue;
      const key = `${scopeId}::${rawId}`;
      const existing = evidenceParents.get(key);
      if (
        existing === undefined ||
        (candidate.length > existing.content.length && candidate.includes(existing.content))
      ) {
        const revision = revisionForItem(raw, rawId, rawId);
        evidenceParents.set(key, {
          scopeId,
          evidenceId: rawId,
          revision,
          content: candidate,
        });
      }
    }

    const registerParent = (
      scopeId: string,
      evidenceId: string,
      revision: string,
      content: string,
      contentHash: string | undefined,
    ): ParentContent => {
      const parent: ParentContent = {
        scopeId,
        revision,
        content,
        evidenceId,
        ...(contentHash !== undefined ? { contentHash } : {}),
      };
      parentContents.set(`${scopeId}::${evidenceId}`, parent);
      parentContents.set(`${scopeId}::${evidenceId}::${revision}`, parent);
      return parent;
    };

    const addVerifiedSource = (args: {
      scopeId: string;
      evidenceId: string;
      revision: string;
      contentHash?: string;
      parentText: string;
      quote: string;
      start: number;
      end: number;
      raw: Record<string, unknown>;
    }): { source: AnswerSourceRef; claimText: string } | undefined => {
      const claimText = extractSentence(args.quote, tokens);
      const cost = estimateTokens(args.quote) + estimateTokens(claimText);
      if (usedTokens + cost > maxTokens) return undefined;
      const tupleKey = [
        args.scopeId,
        args.evidenceId,
        args.revision,
        args.quote,
        String(args.start),
        String(args.end),
      ].join("\u0000");
      const existing = emittedSourceRefs.get(tupleKey);
      if (existing !== undefined) return { source: existing, claimText };
      usedTokens += cost;
      const ref = `s${sources.length + 1}`;
      const digest = effectiveContentHash(args.parentText, [args.contentHash]);
      const source: AnswerSourceRef = {
        ref,
        scopeId: args.scopeId,
        evidenceId: args.evidenceId,
        revision: args.revision,
        quote: args.quote,
        locator: { unit: "utf8_byte", start: args.start, end: args.end },
      };
      if (digest !== undefined) source.contentHash = digest;
      if (typeof args.raw["validAt"] === "number" && Number.isFinite(args.raw["validAt"])) {
        source.validAt = args.raw["validAt"];
      }
      if (typeof args.raw["recordedAt"] === "number" && Number.isFinite(args.raw["recordedAt"])) {
        source.recordedAt = args.raw["recordedAt"];
      }
      sources.push(source);
      emittedSourceRefs.set(tupleKey, source);
      registerParent(args.scopeId, args.evidenceId, args.revision, args.parentText, digest);
      sourceMetaByRef.set(ref, {
        ...(typeof args.raw["validAt"] === "number" && Number.isFinite(args.raw["validAt"])
          ? { validAt: args.raw["validAt"] }
          : {}),
        ...(typeof args.raw["invalidAt"] === "number" && Number.isFinite(args.raw["invalidAt"])
          ? { invalidAt: args.raw["invalidAt"] }
          : typeof args.raw["validUntil"] === "number" && Number.isFinite(args.raw["validUntil"])
            ? { invalidAt: args.raw["validUntil"] }
            : {}),
        ...(typeof args.raw["claimKey"] === "string" && args.raw["claimKey"].trim().length > 0
          ? { claimKey: args.raw["claimKey"].trim() }
          : {}),
        scopeId: args.scopeId,
        quote: args.quote,
      });
      return { source, claimText };
    };

    for (const raw of rawItems) {
      const content = typeof raw["content"] === "string" ? raw["content"] : "";
      if (content.trim().length === 0) continue;
      const rawAlternatives = raw["contestedAlternatives"];
      const itemContested =
        raw["standing"] === "contested" ||
        (Array.isArray(rawAlternatives) && rawAlternatives.length > 0);
      if (itemContested) contested = true;
      const scopeId = typeof raw["scopeId"] === "string" ? raw["scopeId"] : "";
      const rawId = typeof raw["id"] === "string" ? raw["id"] : "";
      if (scopeId.length === 0 || rawId.length === 0) continue;
      const roleValue = raw["type"] ?? raw["kind"];
      const rawType =
        roleValue === "belief" || roleValue === "evidence"
          ? roleValue
          : roleValue === "document" || roleValue === "note"
            ? "evidence"
            : roleValue;
      const rawLocator = isRecord(raw["locator"]) ? raw["locator"] : undefined;
      const rawHash =
        nonEmpty(raw["contentHash"]) || nonEmpty(raw["content_hash"]) || undefined;
      const rawRevision = revisionForItem(raw, rawId, rawId);
      const citations = Array.isArray(raw["citations"])
        ? (raw["citations"] as unknown[]).filter(isRecord)
        : [];
      const itemKey = [
        scopeId,
        rawId,
        rawRevision,
        content,
        citations
          .map((citation) => `${String(citation["evidenceId"] ?? "")}:${String(citation["quote"] ?? "")}`)
          .join("|"),
      ].join("\u0000");
      if (seen.has(itemKey)) continue;
      seen.add(itemKey);

      const addClaimForEntries = (
        entries: Array<{ source: AnswerSourceRef; claimText: string; quote: string }>,
        contestedItem: boolean,
      ): void => {
        if (entries.length === 0) return;
        if (contestedItem) {
          for (const entry of entries) {
            const claim: AnswerClaim = { text: entry.claimText, support: [entry.source.ref] };
            claims.push(claim);
            contestedSides.push({ claim, source: entry.source, quote: entry.quote });
          }
          return;
        }
        const claim: AnswerClaim = {
          text: entries[0]!.claimText,
          support: entries.map((entry) => entry.source.ref),
        };
        claims.push(claim);
      };

      if (rawType === "belief" && citations.length === 0) {
        // Uncited beliefs are never parent quotes when they declare a parent
        // locator (or when non-contested); a bare legacy belief / contested
        // standalone side may still contribute from its own content.
        if (content.trim().length === 0) continue;
        if (!itemContested && rawLocator !== undefined) continue;
        const span = findUtf8ByteSpans(content, content)[0] ?? { start: 0, end: utf8Length(content) };
        const parent = registerParent(scopeId, rawId, rawRevision, content, undefined);
        const added = addVerifiedSource({
          scopeId,
          evidenceId: rawId,
          revision: rawRevision,
          contentHash: rawHash,
          parentText: parent.content,
          quote: content,
          start: span.start,
          end: span.end,
          raw,
        });
        if (added !== undefined) {
          addClaimForEntries(
            [{ source: added.source, claimText: added.claimText, quote: content }],
            true,
          );
        }
      } else if (citations.length === 0) {
        if (rawType !== "evidence") continue;
        const parentRecord = evidenceParents.get(`${scopeId}::${rawId}`);
        const parentText = parentRecord?.content ?? content;
        const revision = parentRecord?.revision ?? rawRevision;
        const spans = findUtf8ByteSpans(parentText, content);
        let chosen: { start: number; end: number } | undefined;
        if (spans.length === 1) chosen = spans[0];
        else if (spans.length > 1 && content === parentText) {
          chosen = spans.find((span) => span.start === 0);
        } else if (spans.length > 0 && parentText === content) chosen = spans[0];
        if (chosen === undefined) continue;
        const added = addVerifiedSource({
          scopeId,
          evidenceId: rawId,
          revision,
          contentHash: rawHash,
          parentText,
          quote: content,
          start: chosen.start,
          end: chosen.end,
          raw,
        });
        if (added !== undefined) {
          addClaimForEntries(
            [{ source: added.source, claimText: added.claimText, quote: content }],
            itemContested,
          );
        }
      } else {
        const entries: Array<{ source: AnswerSourceRef; claimText: string; quote: string }> = [];
        for (const citation of citations) {
          const evId =
            nonEmpty(citation["evidenceId"]) || nonEmpty(citation["evidence_id"]);
          if (!evId) continue;
          if (rawType === "evidence" && evId !== rawId) continue;
          const citeScope =
            nonEmpty(citation["scopeId"]) || nonEmpty(citation["scope_id"]) || scopeId;
          if (!nonEmpty(citeScope)) continue;
          const quote = nonEmpty(citation["quote"]);
          if (!quote) continue;
          const quoteStatus = citation["quoteStatus"] ?? citation["quote_status"];
          if (quoteStatus !== undefined && quoteStatus !== "verified") continue;
          if (citation["verified"] === false) continue;
          const verifiedAt = citation["verifiedAt"] ?? citation["verified_at"];
          if (verifiedAt !== undefined && verifiedAt !== null && !nonEmpty(verifiedAt)) continue;
          const citLocator = isRecord(citation["locator"]) ? citation["locator"] : undefined;
          const citeHash =
            nonEmpty(citation["contentHash"]) ||
            nonEmpty(citation["content_hash"]) ||
            nonEmpty(citLocator?.["contentHash"]) ||
            nonEmpty(rawLocator?.["contentHash"]) ||
            undefined;
          if (
            nonEmpty(citation["contentHash"]) &&
            nonEmpty(raw["contentHash"]) &&
            citation["contentHash"] !== raw["contentHash"]
          ) {
            continue;
          }
          const revision =
            nonEmpty(citLocator?.["revision"]) ||
            nonEmpty(rawLocator?.["revision"]) ||
            nonEmpty(citation["revision"]) ||
            citeHash ||
            rawHash ||
            rawRevision;
          const explicitParent =
            typeof citation["sourceContent"] === "string"
              ? citation["sourceContent"]
              : typeof citation["parentContent"] === "string"
                ? citation["parentContent"]
                : typeof raw["sourceContent"] === "string"
                  ? raw["sourceContent"]
                  : typeof raw["parentContent"] === "string"
                    ? raw["parentContent"]
                    : undefined;
          let parentText = explicitParent;
          if (parentText === undefined) {
            if (rawType === "evidence") {
              const parentRecord =
                evidenceParents.get(`${scopeId}::${evId}`) ??
                evidenceParents.get(`${scopeId}::${rawId}`);
              if (parentRecord !== undefined) {
                parentText = parentRecord.content;
              } else if (
                typeof raw["content"] === "string" &&
                findUtf8ByteSpans(raw["content"], quote).length > 0
              ) {
                parentText = raw["content"];
              } else {
                continue;
              }
            } else {
              // Belief citation quote is the authorized verbatim quote when no
              // wider parent window is supplied.
              parentText = quote;
            }
          }
          const citationRange =
            readDeclaredByteRange(citation) ??
            readDeclaredByteRange(citLocator) ??
            readDeclaredByteRange(rawLocator);
          let start: number;
          let end: number;
          if (citationRange.present) {
            if (!citationRange.valid || citationRange.start === undefined || citationRange.end === undefined) {
              continue;
            }
            const verified = verifyUtf8Slice(
              parentText,
              quote,
              citationRange.start,
              citationRange.end,
            );
            if (!verified.ok) continue;
            start = citationRange.start;
            end = citationRange.end;
          } else {
            const spans = findUtf8ByteSpans(parentText, quote);
            if (spans.length === 1) {
              start = spans[0]!.start;
              end = spans[0]!.end;
            } else if (spans.length > 1) {
              if (typeof raw["content"] === "string" && raw["content"] === quote) {
                const zero = spans.find(
                  (span) => span.start === 0 && span.end === utf8Length(quote),
                );
                if (zero === undefined) continue;
                start = zero.start;
                end = zero.end;
              } else {
                continue;
              }
            } else {
              continue;
            }
          }
          const added = addVerifiedSource({
            scopeId: citeScope,
            evidenceId: evId,
            revision,
            contentHash: citeHash ?? rawHash,
            parentText,
            quote,
            start,
            end,
            raw,
          });
          if (added !== undefined) {
            entries.push({ source: added.source, claimText: added.claimText, quote });
          }
        }
        addClaimForEntries(entries, itemContested);
      }

      // Contested alternatives contribute independently attributable opposing
      // sides; blank or malformed alternatives never become a side.
      if (Array.isArray(rawAlternatives)) {
        for (let altIndex = 0; altIndex < rawAlternatives.length; altIndex += 1) {
          const alt = rawAlternatives[altIndex];
          if (!isRecord(alt)) continue;
          const altContent = typeof alt["content"] === "string" ? alt["content"] : "";
          if (altContent.trim().length === 0) continue;
          const altId =
            nonEmpty(alt["beliefId"]) ||
            nonEmpty(alt["belief_id"]) ||
            nonEmpty(alt["evidenceId"]) ||
            nonEmpty(alt["evidence_id"]) ||
            `${rawId}:alt:${altIndex + 1}`;
          const altRevision =
            nonEmpty(alt["revision"]) ||
            nonEmpty(alt["contentHash"]) ||
            nonEmpty(alt["content_hash"]) ||
            rawRevision;
          const altExplicitParent =
            typeof alt["sourceContent"] === "string"
              ? alt["sourceContent"]
              : typeof alt["parentContent"] === "string"
                ? alt["parentContent"]
                : undefined;
          const altParent = altExplicitParent ?? altContent;
          const altSpans = findUtf8ByteSpans(altParent, altContent);
          if (altSpans.length === 0) continue;
          const altRange = altSpans.find((span) => span.start === 0 && span.end === utf8Length(altContent)) ?? altSpans[0]!;
          const altHash =
            nonEmpty(alt["contentHash"]) || nonEmpty(alt["content_hash"]) || undefined;
          const added = addVerifiedSource({
            scopeId,
            evidenceId: altId,
            revision: altRevision,
            contentHash: altHash,
            parentText: altParent,
            quote: altContent,
            start: altRange.start,
            end: altRange.end,
            raw,
          });
          if (added !== undefined) {
            const altClaim: AnswerClaim = {
              text: added.claimText,
              support: [added.source.ref],
            };
            contestedSides.push({
              claim: altClaim,
              source: added.source,
              quote: altContent,
            });
          }
        }
      }
    }
  };

  const proofFingerprint = (): string =>
    sources
      .map(
        (source) =>
          `${source.scopeId}::${source.evidenceId}::${source.revision}::${source.quote}::${source.locator.start}::${source.locator.end}`,
      )
      .sort()
      .join("\n");

  const ensureQuantitySides = (): void => {
    for (const claim of claims) {
      for (const ref of claim.support) {
        if (quantitySideByRef.has(ref)) continue;
        const source = sources.find((entry) => entry.ref === ref);
        if (source === undefined) continue;
        const meta = sourceMetaByRef.get(ref);
        const quote = meta?.quote ?? source.quote;
        const quantityClaim = buildQuantityClaim({
          text: quote,
          scopeId: source.scopeId,
          ...(meta?.validAt !== undefined
            ? { validAt: meta.validAt }
            : source.validAt !== undefined
              ? { validAt: source.validAt }
              : {}),
          ...(meta?.invalidAt !== undefined ? { invalidAt: meta.invalidAt } : {}),
          ...(meta?.claimKey !== undefined ? { claimKey: meta.claimKey } : {}),
        });
        quantitySideByRef.set(ref, {
          ref,
          source,
          quote,
          claim,
          quantityClaim,
          meta: {
            ...(meta?.validAt !== undefined
              ? { validAt: meta.validAt }
              : source.validAt !== undefined
                ? { validAt: source.validAt }
                : {}),
            ...(meta?.invalidAt !== undefined ? { invalidAt: meta.invalidAt } : {}),
            ...(meta?.claimKey !== undefined ? { claimKey: meta.claimKey } : {}),
          },
        });
      }
    }
  };

  const ensureContestedSide = (side: QuantitySideRecord): void => {
    if (
      contestedSides.some(
        (entry) => entry.source.ref === side.ref || entry.source.evidenceId === side.source.evidenceId,
      )
    ) {
      return;
    }
    contestedSides.push({
      claim: side.claim,
      source: side.source,
      quote: side.quote,
    });
  };

  const reconcileQuantityConflict = (): void => {
    ensureQuantitySides();
    const sides = [...quantitySideByRef.values()].filter(
      (side) => side.quantityClaim.quantities.length > 0,
    );
    let foundContest = false;
    for (let leftIndex = 0; leftIndex < sides.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < sides.length; rightIndex += 1) {
        const left = sides[leftIndex]!;
        const right = sides[rightIndex]!;
        if (left.source.ref === right.source.ref) continue;
        const relation = compareQuantityClaims(left.quantityClaim, right.quantityClaim);
        if (relation === "contested") {
          foundContest = true;
          ensureContestedSide(left);
          ensureContestedSide(right);
        }
      }
    }
    if (foundContest) {
      contested = true;
      return;
    }
    // Suppress a standing-contested / alternative contest when every side
    // declares a comparable quantity and no pair is actually contested
    // (4 hours == 240 minutes, 1024 MiB == 1 GiB, non-overlapping windows).
    if (contested && contestedSides.length >= 2) {
      const sideRecords: QuantitySideRecord[] = [];
      for (const side of contestedSides) {
        const existing = quantitySideByRef.get(side.source.ref);
        if (existing !== undefined) {
          if (existing.quantityClaim.quantities.length > 0) sideRecords.push(existing);
          continue;
        }
        const source = side.source;
        const meta = sourceMetaByRef.get(source.ref);
        const quote = meta?.quote ?? source.quote ?? side.quote;
        const quantityClaim = buildQuantityClaim({
          text: quote,
          scopeId: source.scopeId,
          ...(meta?.validAt !== undefined
            ? { validAt: meta.validAt }
            : source.validAt !== undefined
              ? { validAt: source.validAt }
              : {}),
          ...(meta?.invalidAt !== undefined ? { invalidAt: meta.invalidAt } : {}),
          ...(meta?.claimKey !== undefined ? { claimKey: meta.claimKey } : {}),
        });
        if (quantityClaim.quantities.length > 0) {
          const record: QuantitySideRecord = {
            ref: source.ref,
            source,
            quote,
            claim: side.claim,
            quantityClaim,
            meta: {},
          };
          quantitySideByRef.set(source.ref, record);
          sideRecords.push(record);
        }
      }
      if (sideRecords.length >= 2 && sideRecords.length === contestedSides.length) {
        let anyContested = false;
        for (let i = 0; i < sideRecords.length; i += 1) {
          for (let j = i + 1; j < sideRecords.length; j += 1) {
            const relation = compareQuantityClaims(
              sideRecords[i]!.quantityClaim,
              sideRecords[j]!.quantityClaim,
            );
            if (relation === "contested") anyContested = true;
          }
        }
        if (!anyContested) {
          for (const side of contestedSides) {
            const alreadyPresent = claims.some(
              (claim) =>
                claim.text === side.claim.text &&
                claim.support.length === side.claim.support.length &&
                claim.support.every((ref, index) => ref === side.claim.support[index]),
            );
            if (!alreadyPresent) claims.push(cloneClaim(side.claim));
          }
          contested = false;
          contestedSides.length = 0;
          contestedClaims = [];
          alternatives = undefined;
        }
      }
    }
  };

  const computeObligations = (): FacetObligation[] => {
    const evidenceSpans = sources.map((source) => ({
      id: source.ref,
      text: source.quote,
    }));
    const signals = input.facetSignals;
    return evaluateFacetObligations({
      slots,
      evidence: evidenceSpans,
      ...(input.qfsr != null ? { qfsr: input.qfsr as any } : {}),
      ...(signals?.requiredFacets !== undefined ? { missingFacets: signals.requiredFacets } : {}),
      ...(signals?.clarification?.question !== undefined
        ? { clarificationQuestion: signals.clarification.question }
        : {}),
      ...(signals?.clarification?.options !== undefined
        ? { clarificationOptions: signals.clarification.options }
        : {}),
      ...(signals?.authorityStatus !== undefined ? { authorityStatus: signals.authorityStatus } : {}),
      ...(signals?.subjectBound !== undefined ? { subjectBound: signals.subjectBound } : {}),
      ...(signals?.factSatisfied !== undefined ? { factSatisfied: signals.factSatisfied } : {}),
      ...(signals?.countComplete !== undefined ? { countComplete: signals.countComplete } : {}),
      ...(signals?.bitemporalApplicable !== undefined
        ? { bitemporalApplicable: signals.bitemporalApplicable }
        : {}),
    });
  };

  let previousDigest: string | null = null;
  let lastDigest: string | null = null;
  for (let attempt = 0; attempt <= SESSION_MAX_RECALLS; attempt += 1) {
    const before = clock.expiry();
    if (before !== null) return stopped(before);
    let recallQuery = query;
    if (attempt > 0) {
      if (signalAborted()) return stopped("cancelled");
      if (usedTokens >= maxTokens) { stop = "budget_exhausted"; break; }
      if (expiredAuthority) { stop = "missing_authority"; break; }
      const plannerMissing = facetPlannerPath
        ? [
            ...new Set(
              obligations
                .filter((obligation) => obligation.status === "missing" && obligation.missingFacet !== null)
                .map((obligation) => obligation.missingFacet as string),
            ),
          ]
        : missing;
      if (plannerMissing.length === 0) {
        if (facetPlannerPath && obligations.some((obligation) => obligation.status === "ambiguous")) {
          // handled below through clarify decision
        } else if (!facetPlannerPath) {
          stop = "covered";
          break;
        }
      }
      const decision = planNextFollowUpStep({
        query,
        missing: plannerMissing,
        seenSupportIds: new Set(
          sources.map((source) => `${source.scopeId}::${source.evidenceId}::${source.revision}`),
        ),
        prevSupportDigest: previousDigest,
        currentSupportDigest: lastDigest ?? "",
        followUpsUsed: attempt - 1,
        maxFollowUps: SESSION_MAX_RECALLS,
        deadlineMs: clock.deadlineAt,
        nowMs: clock.now(),
        aborted: signalAborted(),
        ...(facetPlannerPath ? { obligations } : {}),
        ...(boundEntity.length > 0 ? { boundEntity } : {}),
        ...(boundChangeId.length > 0 ? { boundChangeId } : {}),
        ...(boundBridge.length > 0 ? { boundBridge } : {}),
        dispatchedQueries,
        seenProofFingerprints: proofFingerprints,
        conflict: false,
        expiredAuthority,
        budgetExhausted: usedTokens >= maxTokens,
      });
      if (decision.clarify !== undefined) {
        clarifyQuestion = decision.clarify.question;
        stop = "missing_authority";
        break;
      }
      if (decision.step === null) {
        if (decision.stop === "cancelled" || decision.stop === "deadline") {
          return stopped(decision.stop);
        }
        stop = decision.stop ?? "no_gain";
        break;
      }
      recallQuery = decision.step.query;
      const normalizedPlanned = normalizeFollowUpQuery(recallQuery);
      if (dispatchedQueries.includes(normalizedPlanned)) {
        stop = sources.length === 0 ? "repeated_support" : "no_gain";
        break;
      }
    }
    const opts: Record<string, unknown> = {};
    if (input.maxTokens !== undefined) opts["maxTokens"] = input.maxTokens;
    const remaining = clock.remaining();
    if (remaining !== undefined) opts["deadlineMs"] = remaining;
    else if (input.deadlineMs !== undefined) opts["deadlineMs"] = input.deadlineMs;
    if (input.signal !== undefined) opts["signal"] = input.signal;
    const normalizedDispatch = normalizeFollowUpQuery(recallQuery);
    if (!dispatchedQueries.includes(normalizedDispatch)) dispatchedQueries.push(normalizedDispatch);
    recallCalls += 1;
    const recalled = await clock.wait(() => input.recall(recallQuery, opts));
    if (recalled.kind === "expired") return stopped(recalled.stop);
    if (recalled.kind === "error") {
      const expired = clock.expiry();
      if (expired !== null) return stopped(expired);
      stop = "no_gain";
      break;
    }
    const after = clock.expiry();
    if (after !== null) return stopped(after);
    if (isRecord(recalled.value)) {
      const clarificationNeeded = recalled.value["clarificationNeeded"];
      if (isRecord(clarificationNeeded)) {
        const question =
          typeof clarificationNeeded["question"] === "string"
            ? clarificationNeeded["question"].trim()
            : "";
        if (question.length > 0) {
          clarifyQuestion = question;
          stop = "missing_authority";
          break;
        }
      }
    }
    const signature = responseSignature(recalled.value);
    if (attempt > 0 && lastDigest !== null && signature === lastDigest) {
      stop = sources.length === 0 ? "missing_authority" : "repeated_support";
      break;
    }
    previousDigest = lastDigest;
    lastDigest = signature;
    ingest(recalled.value);
    reconcileQuantityConflict();
    const supportFingerprint = proofFingerprint();
    if (attempt > 0 && lastProofFingerprint !== null && supportFingerprint === lastProofFingerprint) {
      stop = sources.length === 0 ? "missing_authority" : "repeated_support";
      break;
    }
    lastProofFingerprint = supportFingerprint;
    if (!proofFingerprints.includes(supportFingerprint)) proofFingerprints.push(supportFingerprint);
    obligations = computeObligations();
    const ambiguousObligation = obligations.find(
      (obligation) => obligation.status === "ambiguous",
    );
    if (ambiguousObligation !== undefined) {
      clarifyQuestion =
        ambiguousObligation.reason ?? `Which ${ambiguousObligation.label} do you mean?`;
      stop = "missing_authority";
      break;
    }
    if (contested) { stop = "contested"; break; }
    if (facetPlannerPath) {
      const missingFacets = [
        ...new Set(
          obligations
            .filter((obligation) => obligation.status === "missing" && obligation.missingFacet !== null)
            .map((obligation) => obligation.missingFacet as string),
        ),
      ];
      if (missingFacets.length > 0) {
        missing = missingFacets;
      } else if (compoundFacetPath) {
        missing = [];
      } else {
        // Single approver slot keeps the legacy token-coverage missing list
        // once every approver token is covered; otherwise name the facet.
        const corpus = sources.map((source) => source.quote.toLowerCase()).join("\n");
        missing = tokens.some((token) => corpus.includes(token)) ? [] : [...tokens];
        if (missing.length === 0 && obligations.some((obligation) => obligation.status === "missing")) {
          missing = obligations
            .filter((obligation) => obligation.status === "missing")
            .map((obligation) => obligation.missingFacet ?? obligation.label);
        }
      }
    } else if (tokens.length === 0) {
      missing = sources.length === 0 ? (query.length > 0 ? [query] : []) : [];
    } else {
      const corpus = sources.map((source) => source.quote.toLowerCase()).join("\n");
      missing = tokens.some((token) => corpus.includes(token)) ? [] : [...tokens];
    }
    if (missing.length === 0) { stop = "covered"; break; }
    if (attempt === SESSION_MAX_RECALLS) stop = "budget_exhausted";
  }

  if (clarifyQuestion !== undefined) {
    outcome = "clarify";
    stop = "missing_authority";
    claims.length = 0;
    sources.length = 0;
    parentContents.clear();
    alternatives = undefined;
    contested = false;
    contestedSides.length = 0;
    missing = [];
    clarification = clarifyQuestion;
  } else if (stop === null) stop = missing.length > 0 ? "missing_authority" : "covered";
  if (clarifyQuestion !== undefined) {
    // Clarification outcome already finalized above; no claims/sources.
  } else if (contested) {
    const uniqueSides: ContestedSideRecord[] = [];
    const seenSideTexts = new Set<string>();
    for (const side of contestedSides) {
      const normalized = normalizeClaimText(side.claim.text);
      if (normalized.length === 0 || seenSideTexts.has(normalized)) continue;
      seenSideTexts.add(normalized);
      uniqueSides.push(side);
    }
    const distinctSupportRefs = new Set(
      uniqueSides.flatMap((side) => side.claim.support),
    );
    if (uniqueSides.length >= 2 && distinctSupportRefs.size >= 2) {
      alternatives = uniqueSides.map((side) => cloneClaim(side.claim));
      outcome = "contested";
      stop = "contested";
    } else {
      // Fewer than two independently attributable opposing sides: stop
      // incomplete rather than cloning a singleton into two alternatives.
      outcome = "unknown";
      stop = "missing_authority";
      claims.length = 0;
      sources.length = 0;
      parentContents.clear();
      alternatives = undefined;
      clarification = undefined;
      contested = false;
      contestedSides.length = 0;
      missing = tokens.length > 0 ? [...tokens] : query.length > 0 ? [query] : [];
    }
  } else if (claims.length === 0) {
    outcome = "unknown";
    if (stop === "covered") stop = "missing_authority";
  } else if (missing.length > 0) {
    outcome = "partial";
    if (stop === "covered") stop = "missing_authority";
  } else {
    outcome = "supported";
    if (stop === "missing_authority") stop = "covered";
  }
  const baseStop = stop;
  let finalStop: AnswerStopReason = stop;

  if (input.reader !== undefined) {
    const beforeReader = clock.expiry();
    if (beforeReader !== null) return stopped(beforeReader);
    compositionCalls += 1;
    const generatedResult = await clock.wait(() =>
      input.reader!({
        query,
        sources: sources.map(cloneSource),
        missing: [...missing],
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      }),
    );
    if (generatedResult.kind === "expired") {
      finalStop = generatedResult.stop;
    } else if (generatedResult.kind === "error") {
      finalStop = "invalid_generation";
    } else if (clock.expiry() !== null) {
      finalStop = clock.expiry() as BoundExpiry;
    } else {
      const generated: unknown = generatedResult.value;
      let accepted = false;
      let readerInvalid = false;
      if (!isPlainRecord(generated)) {
        readerInvalid = true;
      } else {
        for (const key of Object.keys(generated)) {
          if (!READER_RESULT_KEYS.has(key)) readerInvalid = true;
        }
        for (const key of ["schema", "instruction", "stop", "outcome", "calls"]) {
          if (!hasOwn(generated, key) && generated[key] !== undefined) readerInvalid = true;
        }
        if (hasOwn(generated, "schema") && generated["schema"] !== ANSWER_SCHEMA) {
          readerInvalid = true;
        }
        if (hasOwn(generated, "instruction") && generated["instruction"] !== false) {
          readerInvalid = true;
        }
        if (hasOwn(generated, "stop")) {
          const stop = generated["stop"];
          if (typeof stop !== "string" || !READER_STOPS.has(stop)) readerInvalid = true;
        }
        const outcomeValue = hasOwn(generated, "outcome") ? generated["outcome"] : undefined;
        if (outcomeValue !== undefined) {
          if (typeof outcomeValue !== "string" || !READER_OUTCOMES.has(outcomeValue)) {
            readerInvalid = true;
          }
        }
        const outcomeForCandidate =
          outcomeValue === undefined ? outcome : outcomeValue as AnswerOutcome;
        if (hasOwn(generated, "clarification")) {
          const clarificationValue = generated["clarification"];
          if (
            !nonEmpty(clarificationValue) ||
            outcomeForCandidate !== "clarify"
          ) {
            readerInvalid = true;
          }
        } else if (generated["clarification"] !== undefined) {
          readerInvalid = true;
        }
        if (hasOwn(generated, "missing")) {
          const readerMissing = generated["missing"];
          if (
            !Array.isArray(readerMissing) ||
            readerMissing.some((entry) => !nonEmpty(entry))
          ) {
            readerInvalid = true;
          } else {
            const normalizeMissing = (entries: readonly string[]): string[] =>
              entries.map((entry) => entry.trim().replace(/\s+/gu, " ").toLowerCase());
            const readerNorm = normalizeMissing(readerMissing as string[]);
            const baseNorm = normalizeMissing(missing);
            if (
              readerNorm.length !== baseNorm.length ||
              readerNorm.some((entry, index) => entry !== baseNorm[index])
            ) {
              readerInvalid = true;
            }
          }
        } else if (generated["missing"] !== undefined) {
          readerInvalid = true;
        }
        if (!hasOwn(generated, "claims") || !Array.isArray(generated["claims"])) {
          readerInvalid = true;
        } else {
          for (const rawClaim of generated["claims"]) {
            if (!isPlainRecord(rawClaim)) {
              readerInvalid = true;
              break;
            }
            if (hasOwn(rawClaim, "support")) {
              const support = rawClaim["support"];
              if (
                !Array.isArray(support) ||
                support.some((ref) => !nonEmpty(ref))
              ) {
                readerInvalid = true;
                break;
              }
            }
          }
        }
        const visibleByRef = new Map(sources.map((source) => [source.ref, source] as const));
        if (hasOwn(generated, "sources")) {
          const rawSources = generated["sources"];
          if (!Array.isArray(rawSources)) {
            readerInvalid = true;
          } else {
            const allowedSourceKeys = new Set([
              "ref", "scopeId", "evidenceId", "revision", "quote", "locator",
              "validAt", "recordedAt", "sourceUri", "contentHash",
            ]);
            for (const entry of rawSources) {
              if (
                !isPlainRecord(entry) ||
                !nonEmpty(entry["ref"]) ||
                !visibleByRef.has(entry["ref"] as string)
              ) {
                readerInvalid = true;
                break;
              }
              const visible = visibleByRef.get(entry["ref"] as string)!;
              for (const key of Object.keys(entry)) {
                if (!allowedSourceKeys.has(key)) {
                  readerInvalid = true;
                  break;
                }
              }
              if (readerInvalid) break;
              for (const field of ["ref", "scopeId", "evidenceId", "revision"] as const) {
                if (entry[field] !== visible[field]) {
                  readerInvalid = true;
                  break;
                }
              }
              if (readerInvalid) break;
              const entryLocator = entry["locator"];
              if (
                !isPlainRecord(entryLocator) ||
                entryLocator["unit"] !== "utf8_byte" ||
                typeof entryLocator["start"] !== "number" ||
                typeof entryLocator["end"] !== "number"
              ) {
                readerInvalid = true;
                break;
              }
              const quoteChanged =
                typeof entry["quote"] !== "string" || entry["quote"] !== visible.quote;
              const locatorChanged =
                entryLocator["start"] !== visible.locator.start ||
                entryLocator["end"] !== visible.locator.end;
              if (quoteChanged || locatorChanged) {
                const scopedKey = `${visible.scopeId}::${visible.evidenceId}`;
                const parent =
                  parentContents.get(`${scopedKey}::${visible.revision}`) ??
                  parentContents.get(scopedKey);
                const quoteValue = typeof entry["quote"] === "string" ? entry["quote"] : "";
                if (
                  parent === undefined ||
                  typeof parent.content !== "string" ||
                  quoteValue.length === 0 ||
                  !verifyUtf8Slice(
                    parent.content,
                    quoteValue,
                    entryLocator["start"] as number,
                    entryLocator["end"] as number,
                  ).ok
                ) {
                  readerInvalid = true;
                  break;
                }
              }
              for (const field of ["validAt", "recordedAt", "sourceUri", "contentHash"] as const) {
                const hasVisible = hasOwn(visible, field);
                const hasEntry = hasOwn(entry, field);
                if (hasVisible !== hasEntry || (hasVisible && entry[field] !== (visible as unknown as Record<string, unknown>)[field])) {
                  readerInvalid = true;
                  break;
                }
              }
              if (readerInvalid) break;
            }
          }
        } else if (generated["sources"] !== undefined) {
          readerInvalid = true;
        }
        if (hasOwn(generated, "alternatives")) {
          const rawAlternatives = generated["alternatives"];
          if (
            !Array.isArray(rawAlternatives) ||
            rawAlternatives.some((entry) => !isPlainRecord(entry))
          ) {
            readerInvalid = true;
          }
        } else if (generated["alternatives"] !== undefined) {
          readerInvalid = true;
        }
        if (hasOwn(generated, "calls")) {
          const rawCalls = generated["calls"];
          if (
            !isPlainRecord(rawCalls) ||
            typeof rawCalls["recall"] !== "number" ||
            !Number.isSafeInteger(rawCalls["recall"]) ||
            rawCalls["recall"] < 0 ||
            typeof rawCalls["composition"] !== "number" ||
            !Number.isSafeInteger(rawCalls["composition"]) ||
            rawCalls["composition"] < 0
          ) {
            readerInvalid = true;
          }
        } else if (generated["calls"] !== undefined) {
          readerInvalid = true;
        }
      }
      if (!readerInvalid && isPlainRecord(generated) && Array.isArray(generated["claims"])) {
        const rawClaims = generated["claims"];
        const candidateOutcome: AnswerOutcome = generated["outcome"] === undefined
          ? outcome : generated["outcome"] as AnswerOutcome;
        const usedRefs = new Set<string>();
        for (const rawClaim of rawClaims) {
          if (!isRecord(rawClaim) || !Array.isArray(rawClaim["support"])) continue;
          for (const ref of rawClaim["support"]) if (typeof ref === "string") usedRefs.add(ref);
        }
        const candidateSources = hasOwn(generated, "sources")
          ? generated["sources"]
          : sources.filter((source) => usedRefs.has(source.ref)).map(cloneSource);
        const candidate = {
          schema: ANSWER_SCHEMA,
          instruction: false,
          outcome: candidateOutcome,
          stop: baseStop,
          claims: rawClaims,
          sources: candidateSources,
          missing: [...missing],
          calls: { recall: recallCalls, composition: compositionCalls },
          ...(hasOwn(generated, "clarification")
            ? { clarification: generated["clarification"] } : {}),
          ...(hasOwn(generated, "alternatives")
            ? { alternatives: generated["alternatives"] } : {}),
        };
        const validation = validateCortexAnswer(candidate);
        const grounding = validation.ok
          ? verifyAnswerGrounding(candidate as unknown as GroundingAnswer, parentContents)
          : { ok: false, errors: [] };
        const registerClosed =
          missing.length === 0 && outcome === "supported" && baseStop === "covered";
        const composition =
          validation.ok && grounding.ok
            ? verifyCompositionGrounding(
                candidate as unknown as GroundingAnswer,
                parentContents,
                { registerClosed, baseMissing: missing },
              )
            : { ok: false, errors: [] };
        const claimCost = rawClaimCost(rawClaims) + rawClaimCost(generated["alternatives"]);
        const emptySupported =
          candidateOutcome === "supported" && rawClaims.length === 0;
        if (
          validation.ok &&
          grounding.ok &&
          composition.ok &&
          claimCost <= maxTokens &&
          !emptySupported
        ) {
          const nextClaims = (rawClaims as AnswerClaim[]).map(cloneClaim);
          const nextSources = (candidateSources as AnswerSourceRef[]).map(cloneSource);
          const nextAlternatives = hasOwn(generated, "alternatives")
            ? (generated["alternatives"] as AnswerClaim[]).map(cloneClaim)
            : undefined;
          const nextClarification = hasOwn(generated, "clarification")
            ? generated["clarification"] as string
            : undefined;
          claims.length = 0;
          for (const claim of nextClaims) claims.push(claim);
          sources.length = 0;
          for (const source of nextSources) sources.push(source);
          alternatives = nextAlternatives;
          clarification = nextClarification;
          outcome = candidateOutcome;
          finalStop = outcome === "supported" ? "covered"
            : outcome === "contested" ? "contested"
              : baseStop;
          accepted = true;
        }
      }
      if (!accepted) finalStop = "invalid_generation";
    }
  }
  return packet(finalStop);
}
