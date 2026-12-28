/**
 * Wave 94 — client-owned cited answer session (`cortex/answer@1`).
 *
 * One initial recall, at most two targeted follow-ups and one optional caller
 * reader composition share a deadline and AbortSignal. With no reader the
 * packet is deterministic extractive; invalid reader generation is discarded
 * for the verified extractive/unknown packet with stop `invalid_generation`.
 * Reads only: never writes evidence.
 */
import type { RecallResponse } from "@mocaos/cortex-core";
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
  type GroundingAnswer,
  type ParentContent,
} from "./answer-grounding.ts";
import {
  nextFollowUpStep as planNextFollowUpStep,
  type AnswerPlanDecision,
  type AnswerPlannerState,
} from "./answer-planner.ts";

export { ANSWER_SCHEMA, validateCortexAnswer, verifyAnswerGrounding };
export type { AnswerClaim, AnswerOutcome, AnswerSourceRef, AnswerStopReason, CortexAnswer };
export type AnswerStop = AnswerStopReason;
export type { AnswerPlanStep, AnswerPlannerState } from "./answer-planner.ts";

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
const UTF8 = new TextEncoder();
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
const utf8Length = (text: string): number => UTF8.encode(text).length;
const estimateTokens = (text: string): number => Math.max(1, Math.ceil(text.length / 4));
const cloneSource = (source: AnswerSourceRef): AnswerSourceRef => ({
  ...source,
  locator: { ...source.locator },
});
const cloneClaim = (claim: AnswerClaim): AnswerClaim => ({
  text: claim.text,
  support: [...claim.support],
});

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

export async function runAnswerSession(input: {
  recall: (q: string, opts?: Record<string, unknown>) => Promise<RecallResponse>;
  query: string;
  maxTokens?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
  reader?: AnswerReader;
  now?: () => number;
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
  const ingest = (response: RecallResponse): void => {
    if (!isRecord(response) || !Array.isArray(response["items"])) return;
    for (const raw of response["items"]) {
      if (!isRecord(raw)) continue;
      const content = typeof raw["content"] === "string" ? raw["content"] : "";
      if (content.trim().length === 0) continue;
      const rawAlternatives = raw["contestedAlternatives"];
      if (raw["standing"] === "contested" ||
        (Array.isArray(rawAlternatives) && rawAlternatives.length > 0)) {
        contested = true;
      }
      const scopeId = typeof raw["scopeId"] === "string" ? raw["scopeId"] : "";
      const id = typeof raw["id"] === "string" ? raw["id"] : "";
      const contentHash = nonEmpty(raw["contentHash"]) || id;
      const citations = Array.isArray(raw["citations"]) ? raw["citations"] : [];
      const citation = citations.find(isRecord);
      const evidenceId = raw["type"] === "belief" && citation && nonEmpty(citation["evidenceId"])
        ? (citation["evidenceId"] as string) : id;
      if (scopeId.length === 0 || evidenceId.length === 0) continue;
      const locatorRecord = isRecord(raw["locator"]) ? raw["locator"] : undefined;
      const citationLocator = citation && isRecord(citation["locator"]) ? citation["locator"] : undefined;
      const revision = nonEmpty(locatorRecord?.["revision"]) ||
        nonEmpty(citationLocator?.["revision"]) || contentHash;
      const key = `${scopeId}\u0000${evidenceId}\u0000${revision}\u0000${content}`;
      if (seen.has(key)) continue;
      const claimText = extractSentence(content, tokens);
      const cost = estimateTokens(content) + estimateTokens(claimText);
      if (usedTokens + cost > maxTokens) continue;
      seen.add(key);
      usedTokens += cost;
      const ref = `s${sources.length + 1}`;
      const source: AnswerSourceRef = {
        ref, scopeId, evidenceId, revision, quote: content,
        locator: { unit: "utf8_byte", start: 0, end: utf8Length(content) },
      };
      if (typeof raw["validAt"] === "number" && Number.isFinite(raw["validAt"])) {
        source.validAt = raw["validAt"];
      }
      if (typeof raw["recordedAt"] === "number" && Number.isFinite(raw["recordedAt"])) {
        source.recordedAt = raw["recordedAt"];
      }
      sources.push(source);
      claims.push({ text: claimText, support: [ref] });
      parentContents.set(`${scopeId}::${evidenceId}`, {
        scopeId, revision, content, evidenceId,
      });
      if (Array.isArray(rawAlternatives)) {
        for (let altIndex = 0; altIndex < rawAlternatives.length; altIndex += 1) {
          const alt = rawAlternatives[altIndex];
          if (!isRecord(alt)) continue;
          const altContent = typeof alt["content"] === "string" ? alt["content"] : "";
          if (altContent.trim().length === 0) continue;
          const altId = nonEmpty(alt["beliefId"]) || nonEmpty(alt["evidenceId"]) ||
            `${evidenceId}:alt:${altIndex + 1}`;
          const altKey = `${scopeId}::${altId}`;
          if (!parentContents.has(altKey)) {
            const altRef = `s${sources.length + 1}`;
            const altRevision = nonEmpty(alt["revision"]) || revision;
            const altSource: AnswerSourceRef = {
              ref: altRef, scopeId, evidenceId: altId, revision: altRevision, quote: altContent,
              locator: { unit: "utf8_byte", start: 0, end: utf8Length(altContent) },
            };
            sources.push(altSource);
            parentContents.set(altKey, {
              scopeId, revision: altRevision, content: altContent, evidenceId: altId,
            });
            contestedClaims.push({
              text: extractSentence(altContent, tokens),
              support: [altRef],
            });
          }
        }
      }
    }
  };

  let previousDigest: string | null = null;
  let lastDigest: string | null = null;
  for (let attempt = 0; attempt <= SESSION_MAX_RECALLS; attempt += 1) {
    const before = clock.expiry();
    if (before !== null) return stopped(before);
    let recallQuery = query;
    if (attempt > 0) {
      if (missing.length === 0) { stop = "covered"; break; }
      const decision = planNextFollowUpStep({
        query,
        missing,
        seenSupportIds: new Set(
          sources.map((source) => `${source.scopeId}::${source.evidenceId}::${source.revision}`),
        ),
        prevSupportDigest: previousDigest,
        currentSupportDigest: lastDigest ?? "",
        followUpsUsed: attempt - 1,
        maxFollowUps: SESSION_MAX_RECALLS,
        deadlineMs: clock.deadlineAt,
        nowMs: clock.now(),
        aborted: input.signal?.aborted === true,
      });
      if (decision.step === null) {
        if (decision.stop === "cancelled" || decision.stop === "deadline") {
          return stopped(decision.stop);
        }
        stop = decision.stop ?? "no_gain";
        break;
      }
      recallQuery = decision.step.query;
    }
    const opts: Record<string, unknown> = {};
    if (input.maxTokens !== undefined) opts["maxTokens"] = input.maxTokens;
    const remaining = clock.remaining();
    if (remaining !== undefined) opts["deadlineMs"] = remaining;
    else if (input.deadlineMs !== undefined) opts["deadlineMs"] = input.deadlineMs;
    if (input.signal !== undefined) opts["signal"] = input.signal;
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
    const signature = responseSignature(recalled.value);
    if (attempt > 0 && lastDigest !== null && signature === lastDigest) {
      stop = sources.length === 0 ? "missing_authority" : "repeated_support";
      break;
    }
    previousDigest = lastDigest;
    lastDigest = signature;
    ingest(recalled.value);
    if (contested) { stop = "contested"; break; }
    if (tokens.length === 0) {
      missing = sources.length === 0 ? (query.length > 0 ? [query] : []) : [];
    } else {
      const corpus = sources.map((source) => source.quote.toLowerCase()).join("\n");
      missing = tokens.some((token) => corpus.includes(token)) ? [] : [...tokens];
    }
    if (missing.length === 0) { stop = "covered"; break; }
    if (attempt === SESSION_MAX_RECALLS) stop = "budget_exhausted";
  }

  if (stop === null) stop = missing.length > 0 ? "missing_authority" : "covered";
  if (contested) {
    const alternativePool = [...claims.map(cloneClaim), ...contestedClaims.map(cloneClaim)];
    if (contestedClaims.length >= 2) {
      alternatives = contestedClaims.map(cloneClaim);
    } else if (alternativePool.length >= 2) {
      alternatives = alternativePool;
    } else if (alternativePool.length === 1) {
      const only = alternativePool[0]!;
      alternatives = [cloneClaim(only), cloneClaim(only)];
    }
    if (alternatives !== undefined) {
      outcome = "contested";
      stop = "contested";
    } else {
      outcome = "unknown";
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
            for (const entry of rawSources) {
              if (
                !isPlainRecord(entry) ||
                !nonEmpty(entry["ref"]) ||
                !visibleByRef.has(entry["ref"] as string)
              ) {
                readerInvalid = true;
                break;
              }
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
        const claimCost = rawClaimCost(rawClaims) + rawClaimCost(generated["alternatives"]);
        const emptySupported =
          candidateOutcome === "supported" && rawClaims.length === 0;
        if (
          validation.ok &&
          grounding.ok &&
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
