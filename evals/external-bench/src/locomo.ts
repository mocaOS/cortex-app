/**
 * LoCoMo public 10-conversation release adapter.
 *
 * Reference: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4.
 *
 * Hard invariants implemented here:
 *   - Evaluates the official public 10-conversation release
 *     `snap-research/locomo` (`data/locomo10.json`), carrying the explicit
 *     **CC BY-NC 4.0 non-commercial notice** and the **no official
 *     train/dev/test split** contamination warning.
 *   - All five categories (`single-hop`, `multi-hop`, `temporal`,
 *     `open-domain`, `adversarial`) are scored with deterministic stemmed-token
 *     F1 (micro overall + macro per category), keyword-based adversarial
 *     abstention scoring, and evidence-ID retrieval recall computed ONLY on
 *     annotated `evidence` dialog IDs (missing labels are never inferred).
 *   - Every QA metric uses **cluster-aware bootstrap 95% CIs** resampling whole
 *     conversations by `conversation_id` via `clusterBootstrapCi95`; per
 *     category counts and low-sample flags are always reported.
 *   - Emits a verified `cortex/benchmark-manifest@1`.
 */

import * as os from "node:os";

import { CortexEngine, generateKeypair, type RecallResponse } from "@mocaos/cortex-core";

import {
  buildBenchmarkManifest,
  canonicalJson,
  sha256Hex,
  verifyBenchmarkManifest,
  type BenchmarkManifest,
  type BenchmarkModelsInput,
  type DatasetReceipt,
  type RunAccountingReceipt,
  type RunEnvironmentReceipt,
  type SuiteResultReceipt,
  type VerifyBenchmarkManifestResult,
} from "../../credibility/src/manifest.ts";
import {
  clusterBootstrapCi95,
  lowSampleWarning as isLowSample,
  wilsonCi95,
  type ClusterBootstrapResult,
} from "../../credibility/src/stats.ts";

export const LOCOMO_UPSTREAM_REF = "https://github.com/snap-research/locomo";
export const LOCOMO_RELEASE_FILE = "data/locomo10.json";
export const LOCOMO_LICENSE = "CC BY-NC 4.0";
export const LOCOMO_NONCOMMERCIAL_NOTICE =
  "CC BY-NC 4.0 non-commercial license: LoCoMo data may not be used for commercial purposes.";
export const LOCOMO_SPLIT_WARNING =
  "LoCoMo has no official train/dev/test split (public 10-conversation release; potential pretraining contamination); do not compare absolute point estimates to published vendor numbers.";
export const LOCOMO_LOW_CLUSTER_NOTE =
  "Cluster-aware bootstrap resamples by conversation_id; the public release has only ~10 conversation clusters (low-sample warning).";

export const LOCOMO_CATEGORIES = [
  "single-hop",
  "multi-hop",
  "temporal",
  "open-domain",
  "adversarial",
] as const;
export type LocomoCategory = (typeof LOCOMO_CATEGORIES)[number];

export const LOCOMO_CATEGORY_BY_NUMBER: Record<number, LocomoCategory> = {
  1: "multi-hop",
  2: "temporal",
  3: "open-domain",
  4: "single-hop",
  5: "adversarial",
};

export function normalizeLocomoCategory(value: unknown): LocomoCategory {
  if (typeof value === "number" && Number.isInteger(value)) {
    const mapped = LOCOMO_CATEGORY_BY_NUMBER[value];
    if (mapped !== undefined) return mapped;
  }
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (/^\d+$/u.test(trimmed)) {
      const mapped = LOCOMO_CATEGORY_BY_NUMBER[Number(trimmed)];
      if (mapped !== undefined) return mapped;
    }
    const normalized = trimmed.replace(/[_\s]+/gu, "-");
    if ((LOCOMO_CATEGORIES as readonly string[]).includes(normalized)) {
      return normalized as LocomoCategory;
    }
    if (normalized === "singlehop" || normalized === "single") return "single-hop";
    if (normalized === "multihop" || normalized === "multi-hop-reasoning") return "multi-hop";
    if (normalized === "opendomain" || normalized === "open") return "open-domain";
    if (normalized === "adversarial-question" || normalized === "adv" || normalized === "adversarial-answer") {
      return "adversarial";
    }
    if (normalized === "temporal-reasoning" || normalized === "time") return "temporal";
  }
  throw new Error(
    `LoCoMo unsupported category ${JSON.stringify(value)}; expected one of ${LOCOMO_CATEGORIES.join(", ")} or numeric 1-5`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function meanOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const value of values) total += value;
  return round6(total / values.length);
}

/* ------------------------------------------------------------------ deterministic stemmer */

function isVowelLetter(ch: string): boolean {
  return ch === "a" || ch === "e" || ch === "i" || ch === "o" || ch === "u";
}

function isConsonant(word: string, index: number): boolean {
  const ch = word[index];
  if (ch === undefined) return false;
  if (isVowelLetter(ch)) return false;
  if (ch !== "y") return true;
  if (index === 0) return true;
  const previous = word[index - 1] ?? "";
  return isConsonant(word, index - 1) || previous.length === 0;
}

function measure(word: string): number {
  let count = 0;
  let previousVowel = false;
  let seenVowel = false;
  for (let i = 0; i < word.length; i += 1) {
    const consonant = isConsonant(word, i);
    if (!consonant) seenVowel = true;
    if (consonant && previousVowel && seenVowel) {
      count += 1;
      previousVowel = false;
    } else if (!consonant) {
      previousVowel = true;
    }
  }
  return count;
}

function containsVowel(word: string): boolean {
  for (let i = 0; i < word.length; i += 1) {
    if (!isConsonant(word, i)) return true;
  }
  return false;
}

function endsDoubleConsonant(word: string): boolean {
  if (word.length < 2) return false;
  const last = word[word.length - 1];
  const previous = word[word.length - 2];
  return last !== undefined && last === previous && isConsonant(word, word.length - 1);
}

function endsCvc(word: string): boolean {
  if (word.length < 3) return false;
  const last = word[word.length - 1] ?? "";
  if (isConsonant(word, word.length - 1)) return false;
  if (!isConsonant(word, word.length - 2)) return false;
  if (last === "w" || last === "x" || last === "y") return false;
  return true;
}

/**
 * Deterministic lightweight Porter-style English stemmer. The rules are
 * intentionally compact and side-effect free so every platform produces the
 * same stems.
 */
export function stemToken(input: string): string {
  let word = input.toLowerCase().replace(/[^a-z0-9]/gu, "");
  if (word.length <= 2) return word;

  // Step 1a
  if (word.endsWith("sses")) {
    word = word.slice(0, -2);
  } else if (word.endsWith("ies")) {
    word = word.slice(0, -2);
  } else if (word.endsWith("ss")) {
    // keep
  } else if (word.endsWith("s")) {
    word = word.slice(0, -1);
  }

  // Step 1b
  let step1bApplied = false;
  if (word.endsWith("eed")) {
    if (measure(word.slice(0, -3)) > 0) word = word.slice(0, -1);
  } else if (word.endsWith("ed")) {
    const stem = word.slice(0, -2);
    if (containsVowel(stem)) {
      word = stem;
      step1bApplied = true;
    }
  } else if (word.endsWith("ing")) {
    const stem = word.slice(0, -3);
    if (containsVowel(stem)) {
      word = stem;
      step1bApplied = true;
    }
  }
  if (step1bApplied) {
    if (word.endsWith("at") || word.endsWith("bl") || word.endsWith("iz")) {
      word = `${word}e`;
    } else if (endsDoubleConsonant(word) && !/[lsz]$/u.test(word)) {
      word = word.slice(0, -1);
    } else if (measure(word) === 1 && endsCvc(word)) {
      word = `${word}e`;
    }
  }

  // Step 1c
  if (word.endsWith("y") && containsVowel(word.slice(0, -1))) {
    word = `${word.slice(0, -1)}i`;
  }

  // Step 2
  const step2Rules: ReadonlyArray<[string, string]> = [
    ["ational", "ate"],
    ["tional", "tion"],
    ["enci", "ence"],
    ["anci", "ance"],
    ["izer", "ize"],
    ["abli", "able"],
    ["alli", "al"],
    ["entli", "ent"],
    ["eli", "e"],
    ["ousli", "ous"],
    ["ization", "ize"],
    ["ation", "ate"],
    ["ator", "ate"],
    ["alism", "al"],
    ["iveness", "ive"],
    ["fulness", "ful"],
    ["ousness", "ous"],
    ["aliti", "al"],
    ["iviti", "ive"],
    ["biliti", "ble"],
    ["logi", "log"],
  ];
  for (const [suffix, replacement] of step2Rules) {
    if (word.endsWith(suffix)) {
      const stem = word.slice(0, word.length - suffix.length);
      if (measure(stem) > 0) word = `${stem}${replacement}`;
      break;
    }
  }

  // Step 3
  const step3Rules: ReadonlyArray<[string, string]> = [
    ["icate", "ic"],
    ["ative", ""],
    ["alize", "al"],
    ["iciti", "ic"],
    ["ical", "ic"],
    ["ful", ""],
    ["ness", ""],
  ];
  for (const [suffix, replacement] of step3Rules) {
    if (word.endsWith(suffix)) {
      const stem = word.slice(0, word.length - suffix.length);
      if (measure(stem) > 0) word = `${stem}${replacement}`;
      break;
    }
  }

  // Step 4
  const step4Suffixes = [
    "al",
    "ance",
    "ence",
    "er",
    "ic",
    "able",
    "ible",
    "ant",
    "ement",
    "ment",
    "ent",
    "ou",
    "ism",
    "ate",
    "iti",
    "ous",
    "ive",
    "ize",
  ] as const;
  for (const suffix of step4Suffixes) {
    if (word.endsWith(suffix)) {
      const stem = word.slice(0, word.length - suffix.length);
      if (measure(stem) > 1) word = stem;
      break;
    }
  }
  if (word.endsWith("ion")) {
    const stem = word.slice(0, -3);
    const last = stem[stem.length - 1];
    if (measure(stem) > 1 && (last === "s" || last === "t")) word = stem;
  }

  // Step 5
  if (word.endsWith("e")) {
    const stem = word.slice(0, -1);
    if (measure(stem) > 1 || (measure(stem) === 1 && !endsCvc(stem))) word = stem;
  }
  if (measure(word) > 1 && endsDoubleConsonant(word) && word.endsWith("l")) {
    word = word.slice(0, -1);
  }
  return word;
}

/* ------------------------------------------------------------------ stemmed-token F1 */

const F1_ARTICLES = new Set(["a", "an", "the"]);

export function tokenizeForF1(text: string): string[] {
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/gu, " ")
    .split(/\s+/u)
    .filter((token) => token.length > 0 && !F1_ARTICLES.has(token));
  return normalized.map((token) => stemToken(token)).filter((token) => token.length > 0);
}

/** Official-style stemmed-token F1 (multiset overlap, articles removed). */
export function stemmedTokenF1(prediction: string, groundTruth: string): number {
  const predTokens = tokenizeForF1(prediction);
  const goldTokens = tokenizeForF1(groundTruth);
  if (goldTokens.length === 0 && predTokens.length === 0) return 1;
  if (goldTokens.length === 0 || predTokens.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const token of predTokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  let common = 0;
  for (const token of goldTokens) {
    const available = counts.get(token) ?? 0;
    if (available > 0) {
      common += 1;
      counts.set(token, available - 1);
    }
  }
  if (common === 0) return 0;
  const precision = common / predTokens.length;
  const recall = common / goldTokens.length;
  return round6((2 * precision * recall) / (precision + recall));
}

/* ------------------------------------------------------------------ adversarial scoring */

export const LOCOMO_ABSTENTION_KEYWORDS = [
  "not mentioned",
  "no information",
  "not available",
  "no evidence",
  "does not mention",
  "not specified",
  "unanswerable",
  "cannot be determined",
  "can't be determined",
  "never mentioned",
  "no record",
  "unknown",
];

export function containsLocomoAbstentionKeyword(text: string): boolean {
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z0-9\s']/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (normalized.length === 0) return false;
  return LOCOMO_ABSTENTION_KEYWORDS.some((keyword) => normalized.includes(keyword));
}

export interface LocomoAdversarialScore {
  score: number;
  abstained: boolean;
  fellForAdversarial: boolean;
}

function normalizePlain(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Keyword-based adversarial abstention scoring for LoCoMo category 5.
 * Abstaining with an explicit "not mentioned"-style phrase scores 1; taking
 * the adversarial distractor scores 0 even when it is phrased confidently.
 */
export function scoreLocomoAdversarial(
  prediction: string,
  item: { adversarialAnswer?: string; answer: string },
): LocomoAdversarialScore {
  const predictionNorm = normalizePlain(prediction);
  const abstained = containsLocomoAbstentionKeyword(prediction);
  const adversarial = item.adversarialAnswer?.trim() ?? "";
  const fellForAdversarial =
    adversarial.length > 0 &&
    predictionNorm.length > 0 &&
    (predictionNorm === normalizePlain(adversarial) || stemmedTokenF1(prediction, adversarial) >= 0.8);
  if (fellForAdversarial) {
    return { score: 0, abstained: false, fellForAdversarial: true };
  }
  if (abstained) {
    return { score: 1, abstained: true, fellForAdversarial: false };
  }
  const gold = item.answer.trim();
  if (gold.length > 0 && !containsLocomoAbstentionKeyword(gold) && stemmedTokenF1(prediction, gold) >= 0.5) {
    return { score: 1, abstained: false, fellForAdversarial: false };
  }
  return { score: 0, abstained: false, fellForAdversarial: false };
}

/* ------------------------------------------------------------------ dataset types + parse */

export interface LocomoTurn {
  diaId: string;
  speaker: string;
  text: string;
  sessionKey: string;
  sessionDateTime?: string;
  validAt?: number;
}

export interface LocomoQaItem {
  qaId: string;
  question: string;
  answer: string;
  evidence: string[];
  category: LocomoCategory;
  rawCategory: string | number;
  adversarialAnswer?: string;
}

export interface LocomoConversation {
  conversationId: string;
  sampleId?: string;
  turns: LocomoTurn[];
  qa: LocomoQaItem[];
}

export interface LocomoPreparedDataset {
  conversations: LocomoConversation[];
  contentSha256: string;
  splitHash: string;
  nConversations: number;
  nTurns: number;
  nQa: number;
  nAnnotatedEvidence: number;
  nUnannotatedEvidence: number;
}

/** Best-effort parser for `"1:56 pm on 8 May, 2023"` wall-clock dates. */
export function parseLocomoDateTime(input: string): number | undefined {
  const trimmed = input.trim();
  if (trimmed.length === 0) return undefined;
  const match =
    /^(\d{1,2}):(\d{2})(?:\s*([ap])m)?\s+on\s+(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})$/u.exec(trimmed);
  if (match) {
    let hour = Number(match[1]);
    const minute = Number(match[2]);
    const meridiem = match[3]?.toLowerCase();
    const day = Number(match[4]);
    const monthName = (match[5] ?? "").toLowerCase();
    const year = Number(match[6]);
    if (meridiem === "p" && hour < 12) hour += 12;
    if (meridiem === "a" && hour === 12) hour = 0;
    const months = [
      "january",
      "february",
      "march",
      "april",
      "may",
      "june",
      "july",
      "august",
      "september",
      "october",
      "november",
      "december",
    ];
    const monthIndex = months.findIndex(
      (name) => name === monthName || name.slice(0, 3) === monthName.slice(0, 3),
    );
    if (monthIndex >= 0 && hour <= 23 && minute <= 59 && day >= 1 && day <= 31) {
      return Date.UTC(year, monthIndex, day, hour, minute);
    }
    return undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseTurnsFromConversation(
  conversation: Record<string, unknown>,
): LocomoTurn[] {
  const sessionKeys = Object.keys(conversation)
    .map((key) => {
      const match = /^session_(\d+)$/u.exec(key);
      return match ? { key, index: Number(match[1]) } : undefined;
    })
    .filter((entry): entry is { key: string; index: number } => entry !== undefined)
    .sort((left, right) => left.index - right.index);
  const turns: LocomoTurn[] = [];
  for (const { key } of sessionKeys) {
    const rawTurns = conversation[key];
    if (!Array.isArray(rawTurns)) continue;
    const dateValue = conversation[`${key}_date_time`];
    const sessionDateTime = typeof dateValue === "string" ? dateValue.trim() : undefined;
    const validAt = sessionDateTime !== undefined ? parseLocomoDateTime(sessionDateTime) : undefined;
    rawTurns.forEach((rawTurn, index) => {
      if (!isRecord(rawTurn)) return;
      const diaId =
        asNonEmptyString(rawTurn.dia_id) ??
        asNonEmptyString(rawTurn.dialog_id) ??
        asNonEmptyString(rawTurn.id) ??
        `${key}:turn_${index + 1}`;
      const speaker = asNonEmptyString(rawTurn.speaker) ?? "unknown";
      const textRaw = typeof rawTurn.text === "string" ? rawTurn.text : typeof rawTurn.content === "string" ? rawTurn.content : "";
      const text = textRaw.replace(/\s+/gu, " ").trim();
      if (text.length === 0) return;
      turns.push({
        diaId,
        speaker,
        text,
        sessionKey: key,
        ...(sessionDateTime !== undefined ? { sessionDateTime } : {}),
        ...(validAt !== undefined ? { validAt } : {}),
      });
    });
  }
  return turns;
}

function parseQaItems(
  rawQa: unknown,
  conversationId: string,
): LocomoQaItem[] {
  if (!Array.isArray(rawQa)) return [];
  const items: LocomoQaItem[] = [];
  rawQa.forEach((rawItem, index) => {
    if (!isRecord(rawItem)) return;
    const question = asNonEmptyString(rawItem.question);
    if (question === undefined) return;
    const answerValue = rawItem.answer;
    const answer =
      typeof answerValue === "string"
        ? answerValue
        : answerValue === undefined || answerValue === null
          ? ""
          : String(answerValue);
    const rawEvidence = rawItem.evidence;
    const evidence = Array.isArray(rawEvidence)
      ? rawEvidence.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map((entry) => entry.trim())
      : [];
    const category = normalizeLocomoCategory(rawItem.category);
    const rawCategory =
      typeof rawItem.category === "number" || typeof rawItem.category === "string"
        ? rawItem.category
        : String(rawItem.category);
    const adversarialAnswer = asNonEmptyString(rawItem.adversarial_answer) ?? asNonEmptyString(rawItem.adversarialAnswer);
    const qaId = `${conversationId}:qa:${String(index).padStart(3, "0")}`;
    items.push({
      qaId,
      question,
      answer,
      evidence,
      category,
      rawCategory,
      ...(adversarialAnswer !== undefined ? { adversarialAnswer } : {}),
    });
  });
  return items;
}

/**
 * Parse `locomo10.json` (array of conversation objects) or a wrapper
 * `{ conversations: [...] }`. Missing `evidence` arrays are preserved as `[]`
 * (unannotated) and never inferred.
 */
export function parseLocomoDataset(raw: unknown): LocomoConversation[] {
  let rawConversations: unknown[] = [];
  if (Array.isArray(raw)) {
    rawConversations = raw;
  } else if (isRecord(raw) && Array.isArray(raw.conversations)) {
    rawConversations = raw.conversations;
  } else if (isRecord(raw) && Array.isArray(raw.samples)) {
    rawConversations = raw.samples;
  } else {
    throw new Error("LoCoMo dataset must be a JSON array of conversations");
  }
  if (rawConversations.length === 0) {
    throw new Error("LoCoMo dataset contains zero conversations");
  }
  const conversations: LocomoConversation[] = [];
  const seenIds = new Set<string>();
  rawConversations.forEach((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`LoCoMo conversation ${index} must be an object`);
    }
    const conversationObject = isRecord(entry.conversation) ? entry.conversation : entry;
    const conversationId =
      asNonEmptyString(entry.conversation_id) ??
      asNonEmptyString(entry.sample_id) ??
      asNonEmptyString(entry.id) ??
      asNonEmptyString(conversationObject.conversation_id) ??
      asNonEmptyString(conversationObject.id) ??
      `conv-${String(index)}`;
    if (seenIds.has(conversationId)) {
      throw new Error(`LoCoMo dataset contains duplicate conversation id ${conversationId}`);
    }
    seenIds.add(conversationId);
    const sampleId = asNonEmptyString(entry.sample_id);
    const turns = parseTurnsFromConversation(conversationObject);
    const qa = parseQaItems(entry.qa ?? entry.questions, conversationId);
    conversations.push({
      conversationId,
      ...(sampleId !== undefined ? { sampleId } : {}),
      turns,
      qa,
    });
  });
  return conversations;
}

export function prepareLocomoDataset(raw: unknown): LocomoPreparedDataset {
  const conversations = parseLocomoDataset(raw);
  let nTurns = 0;
  let nQa = 0;
  let nAnnotatedEvidence = 0;
  let nUnannotatedEvidence = 0;
  for (const conversation of conversations) {
    nTurns += conversation.turns.length;
    for (const qa of conversation.qa) {
      nQa += 1;
      if (qa.evidence.length > 0) nAnnotatedEvidence += 1;
      else nUnannotatedEvidence += 1;
    }
  }
  const digestPayload = conversations.map((conversation) => ({
    conversationId: conversation.conversationId,
    turns: conversation.turns.map((turn) => ({
      diaId: turn.diaId,
      speaker: turn.speaker,
      text: turn.text,
      sessionKey: turn.sessionKey,
      sessionDateTime: turn.sessionDateTime ?? null,
    })),
    qa: conversation.qa.map((qa) => ({
      qaId: qa.qaId,
      question: qa.question,
      answer: qa.answer,
      evidence: qa.evidence,
      category: qa.category,
      adversarialAnswer: qa.adversarialAnswer ?? null,
    })),
  }));
  const sortedConversationIds = conversations.map((conversation) => conversation.conversationId).sort();
  return {
    conversations,
    contentSha256: sha256Hex(canonicalJson(raw)),
    splitHash: sha256Hex(canonicalJson({ conversations: sortedConversationIds, digest: digestPayload })),
    nConversations: conversations.length,
    nTurns,
    nQa,
    nAnnotatedEvidence,
    nUnannotatedEvidence,
  };
}

/* ------------------------------------------------------------------ reader */

export interface LocomoRetrievedContext {
  diaId: string;
  speaker: string;
  text: string;
  sessionDateTime?: string;
}

export interface LocomoReaderRequest {
  conversationId: string;
  qaId: string;
  question: string;
  category: LocomoCategory;
  retrievedContext: LocomoRetrievedContext[];
}

export interface LocomoReader {
  id: string;
  read(request: LocomoReaderRequest): Promise<string> | string;
}

/* ------------------------------------------------------------------ run result types */

function recallCoverage(ranked: readonly string[], relevant: ReadonlySet<string>, k: number): number {
  if (relevant.size === 0 || k <= 0) return 0;
  let hits = 0;
  const seen = new Set<string>();
  for (const id of ranked.slice(0, k)) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (relevant.has(id)) hits += 1;
  }
  return hits / relevant.size;
}

export interface LocomoCategoryMetrics {
  n: number;
  mean: number;
  ci95: [number, number];
  cluster: ClusterBootstrapResult | null;
  nClusters: number;
  lowSampleWarning: boolean;
  lowClusterWarning: boolean;
}

export interface LocomoCategoryEvidenceRecall {
  n: number;
  recallAt5: number;
  recallAt10: number;
  ci95At5: [number, number] | null;
  ci95At10: [number, number] | null;
  lowSampleWarning: boolean;
}

export interface LocomoEvidenceRecallMetrics {
  annotatedCount: number;
  unannotatedCount: number;
  recallAt5: number;
  recallAt10: number;
  ci95At5: [number, number] | null;
  ci95At10: [number, number] | null;
  clusterAt5: ClusterBootstrapResult | null;
  clusterAt10: ClusterBootstrapResult | null;
  nClustersAt5: number;
  nClustersAt10: number;
  lowSampleWarning: boolean;
  lowClusterWarning: boolean;
  perCategory: Record<LocomoCategory, LocomoCategoryEvidenceRecall>;
  note: string;
}

export interface LocomoAdversarialMetrics {
  n: number;
  correct: number;
  accuracy: number;
  ci95: [number, number] | null;
  fellForAdversarial: number;
  lowSampleWarning: boolean;
}

export interface LocomoQaMetrics {
  n: number;
  micro: number;
  macro: number;
  ci95: [number, number];
  clusterUnit: "conversation_id";
  cluster: ClusterBootstrapResult | null;
  nClusters: number;
  lowSampleWarning: boolean;
  lowClusterWarning: boolean;
  perCategory: Record<LocomoCategory, LocomoCategoryMetrics>;
  adversarial: LocomoAdversarialMetrics;
  evidenceRecall: LocomoEvidenceRecallMetrics;
}

export interface LocomoItemResult {
  qaId: string;
  conversationId: string;
  category: LocomoCategory;
  question: string;
  prediction: string;
  f1: number;
  score: number;
  scored: "f1" | "adversarial_keyword";
  abstained?: boolean;
  fellForAdversarial?: boolean;
  evidenceAnnotated: boolean;
  evidenceRecallAt5: number | null;
  evidenceRecallAt10: number | null;
  retrievedDiaIds: string[];
}

export interface LocomoRunResult {
  dataset: {
    id: "locomo_public";
    upstreamRef: string;
    releaseFile: string;
    license: string;
    nonCommercial: true;
    contentSha256: string;
    splitHash: string;
    nConversations: number;
    nTurns: number;
    nQa: number;
    nAnnotatedEvidence: number;
    nUnannotatedEvidence: number;
  };
  license: string;
  nonCommercial: true;
  caveats: string[];
  readerModel: string;
  qa: LocomoQaMetrics;
  items: LocomoItemResult[];
  diagnostics: {
    conversations: number;
    turnsIngested: number;
    annotatedEvidenceRows: number;
    unannotatedEvidenceRows: number;
  };
  accounting: RunAccountingReceipt;
  seed: number;
  resamples: number;
  executedAt: string;
}

export interface LocomoRunOptions {
  seed?: number;
  resamples?: number;
  retrieveK?: number;
  maxTokens?: number;
  reader?: LocomoReader;
  predictions?: Record<string, string>;
  engineFactory?: () => CortexEngine;
  executedAt?: string;
}

export async function runLocomo(raw: unknown, options: LocomoRunOptions = {}): Promise<LocomoRunResult> {
  const seed = options.seed ?? 42;
  const resamples = options.resamples ?? 2000;
  const retrieveK = options.retrieveK ?? 10;
  const maxTokens = options.maxTokens ?? 20_000;
  const prepared = prepareLocomoDataset(raw);
  const readerModel =
    options.reader?.id ?? (options.predictions !== undefined ? "prediction-table" : "empty-baseline");
  const wallStart = performance.now();
  const counters = {
    ingestMs: 0,
    queryMs: 0,
    embedTexts: 0,
    llmCalls: 0,
    providerErrors: 0,
    failedCases: 0,
  };
  const itemResults: LocomoItemResult[] = [];
  let turnsIngested = 0;

  for (const conversation of prepared.conversations) {
    const engine = options.engineFactory ? options.engineFactory() : new CortexEngine({ dbPath: ":memory:" });
    const human = generateKeypair(`human:locomo:${conversation.conversationId}`, "human");
    engine.registerPrincipal(human);
    const scopeId = engine.createScope(
      { id: `scope:locomo:${conversation.conversationId}`, name: `LoCoMo ${conversation.conversationId}`, kind: "team" },
      human,
    ).id;

    try {
      const ingestStart = performance.now();
      const evidenceToDiaId = new Map<string, string>();
      const turnByDiaId = new Map<string, LocomoTurn>();
      for (const turn of conversation.turns) {
        const contentParts: string[] = [];
        contentParts.push(turn.sessionDateTime ?? turn.sessionKey);
        contentParts.push(`${turn.speaker} (${turn.diaId}): ${turn.text}`);
        const record = await engine.recordEvidence(
          {
            scopeId,
            content: contentParts.join(" | "),
            sourceClass: "locomo.turn",
            ...(turn.validAt !== undefined ? { validAt: turn.validAt } : {}),
            metadata: {
              conversationId: conversation.conversationId,
              diaId: turn.diaId,
              sessionKey: turn.sessionKey,
              speaker: turn.speaker,
              ...(turn.sessionDateTime !== undefined ? { sessionDateTime: turn.sessionDateTime } : {}),
            },
          },
          human,
        );
        evidenceToDiaId.set(record.id, turn.diaId);
        turnByDiaId.set(turn.diaId, turn);
        counters.embedTexts += 1;
        turnsIngested += 1;
      }
      counters.ingestMs += Math.max(0, performance.now() - ingestStart);

      for (const qa of conversation.qa) {
        const queryStart = performance.now();
        const response: RecallResponse = await engine.recall({
          scopeId,
          query: qa.question,
          k: retrieveK,
          maxTokens,
          fullContent: true,
        });
        counters.queryMs += Math.max(0, performance.now() - queryStart);

        const rankedDiaIds: string[] = [];
        const seen = new Set<string>();
        for (const recalled of response.items) {
          if (recalled.type !== "evidence") continue;
          const diaId = evidenceToDiaId.get(recalled.id);
          if (diaId === undefined || seen.has(diaId)) continue;
          seen.add(diaId);
          rankedDiaIds.push(diaId);
        }
        const annotated = qa.evidence.length > 0;
        const recall5 = annotated ? recallCoverage(rankedDiaIds, new Set(qa.evidence), 5) : null;
        const recall10 = annotated ? recallCoverage(rankedDiaIds, new Set(qa.evidence), 10) : null;

        let prediction = "";
        if (options.reader !== undefined) {
          try {
            const retrievedContext: LocomoRetrievedContext[] = rankedDiaIds.slice(0, retrieveK).map((diaId) => {
              const turn = turnByDiaId.get(diaId);
              return {
                diaId,
                speaker: turn?.speaker ?? "unknown",
                text: turn?.text ?? "",
                ...(turn?.sessionDateTime !== undefined ? { sessionDateTime: turn.sessionDateTime } : {}),
              };
            });
            const result = await options.reader.read({
              conversationId: conversation.conversationId,
              qaId: qa.qaId,
              question: qa.question,
              category: qa.category,
              retrievedContext,
            });
            prediction = typeof result === "string" ? result : String(result ?? "");
            counters.llmCalls += 1;
          } catch {
            counters.providerErrors += 1;
            counters.failedCases += 1;
            prediction = "";
          }
        } else {
          prediction = options.predictions?.[qa.qaId] ?? "";
        }

        const f1 = stemmedTokenF1(prediction, qa.answer);
        let score = f1;
        let scored: "f1" | "adversarial_keyword" = "f1";
        let abstained: boolean | undefined;
        let fellForAdversarial: boolean | undefined;
        if (qa.category === "adversarial") {
          const adv = scoreLocomoAdversarial(prediction, {
            answer: qa.answer,
            ...(qa.adversarialAnswer !== undefined ? { adversarialAnswer: qa.adversarialAnswer } : {}),
          });
          score = adv.score;
          scored = "adversarial_keyword";
          abstained = adv.abstained;
          fellForAdversarial = adv.fellForAdversarial;
        }
        itemResults.push({
          qaId: qa.qaId,
          conversationId: conversation.conversationId,
          category: qa.category,
          question: qa.question,
          prediction,
          f1: round6(f1),
          score: round6(score),
          scored,
          ...(abstained !== undefined ? { abstained } : {}),
          ...(fellForAdversarial !== undefined ? { fellForAdversarial } : {}),
          evidenceAnnotated: annotated,
          evidenceRecallAt5: recall5 !== null ? round6(recall5) : null,
          evidenceRecallAt10: recall10 !== null ? round6(recall10) : null,
          retrievedDiaIds: rankedDiaIds,
        });
      }
    } finally {
      engine.close();
    }
  }

  const clusterMetric = (
    rows: Array<{ cluster: string; value: number }>,
  ): {
    cluster: ClusterBootstrapResult | null;
    mean: number;
    ci95: [number, number];
    n: number;
    nClusters: number;
    lowSampleWarning: boolean;
    lowClusterWarning: boolean;
  } => {
    if (rows.length === 0) {
      return {
        cluster: null,
        mean: 0,
        ci95: [0, 0],
        n: 0,
        nClusters: 0,
        lowSampleWarning: true,
        lowClusterWarning: true,
      };
    }
    const result = clusterBootstrapCi95(rows, { seed, resamples });
    return {
      cluster: result,
      mean: result.mean,
      ci95: result.ci95,
      n: result.n,
      nClusters: result.nClusters,
      lowSampleWarning: result.lowSampleWarning,
      lowClusterWarning: result.nClusters < 30,
    };
  };

  const perCategory = {} as Record<LocomoCategory, LocomoCategoryMetrics>;
  const categoryMeans: number[] = [];
  for (const category of LOCOMO_CATEGORIES) {
    const rows = itemResults
      .filter((item) => item.category === category)
      .map((item) => ({ cluster: item.conversationId, value: item.score }));
    const summary = clusterMetric(rows);
    perCategory[category] = {
      n: summary.n,
      mean: summary.mean,
      ci95: summary.ci95,
      cluster: summary.cluster,
      nClusters: summary.nClusters,
      lowSampleWarning: summary.lowSampleWarning,
      lowClusterWarning: summary.lowClusterWarning,
    };
    if (summary.n > 0) categoryMeans.push(summary.mean);
  }

  const allRows = itemResults.map((item) => ({ cluster: item.conversationId, value: item.score }));
  const overallCluster = clusterMetric(allRows);
  const micro = meanOf(itemResults.map((item) => item.score));
  const macro = meanOf(categoryMeans);

  const adversarialItems = itemResults.filter((item) => item.category === "adversarial");
  const adversarialCorrect = adversarialItems.filter((item) => item.score === 1).length;
  const fellForAdversarialCount = adversarialItems.filter((item) => item.fellForAdversarial === true).length;
  const adversarial: LocomoAdversarialMetrics = {
    n: adversarialItems.length,
    correct: adversarialCorrect,
    accuracy: adversarialItems.length > 0 ? round6(adversarialCorrect / adversarialItems.length) : 0,
    ci95:
      adversarialItems.length > 0
        ? wilsonCi95(adversarialCorrect, adversarialItems.length)
        : null,
    fellForAdversarial: fellForAdversarialCount,
    lowSampleWarning: isLowSample(adversarialItems.length),
  };

  const annotatedItems = itemResults.filter((item) => item.evidenceAnnotated);
  const unannotatedCount = itemResults.length - annotatedItems.length;
  const evidenceRowsAt5 = annotatedItems.map((item) => ({
    cluster: item.conversationId,
    value: item.evidenceRecallAt5 ?? 0,
  }));
  const evidenceRowsAt10 = annotatedItems.map((item) => ({
    cluster: item.conversationId,
    value: item.evidenceRecallAt10 ?? 0,
  }));
  const evidenceClusterAt5 = clusterMetric(evidenceRowsAt5);
  const evidenceClusterAt10 = clusterMetric(evidenceRowsAt10);
  const evidencePerCategory = {} as Record<LocomoCategory, LocomoCategoryEvidenceRecall>;
  for (const category of LOCOMO_CATEGORIES) {
    const rows = annotatedItems.filter((item) => item.category === category);
    const at5 = rows.length > 0
      ? clusterMetric(rows.map((item) => ({ cluster: item.conversationId, value: item.evidenceRecallAt5 ?? 0 })))
      : null;
    const at10 = rows.length > 0
      ? clusterMetric(rows.map((item) => ({ cluster: item.conversationId, value: item.evidenceRecallAt10 ?? 0 })))
      : null;
    evidencePerCategory[category] = {
      n: rows.length,
      recallAt5: rows.length > 0 ? meanOf(rows.map((item) => item.evidenceRecallAt5 ?? 0)) : 0,
      recallAt10: rows.length > 0 ? meanOf(rows.map((item) => item.evidenceRecallAt10 ?? 0)) : 0,
      ci95At5: at5 !== null ? at5.ci95 : null,
      ci95At10: at10 !== null ? at10.ci95 : null,
      lowSampleWarning: isLowSample(rows.length),
    };
  }
  const evidenceRecall: LocomoEvidenceRecallMetrics = {
    annotatedCount: annotatedItems.length,
    unannotatedCount,
    recallAt5: annotatedItems.length > 0 ? meanOf(annotatedItems.map((item) => item.evidenceRecallAt5 ?? 0)) : 0,
    recallAt10: annotatedItems.length > 0 ? meanOf(annotatedItems.map((item) => item.evidenceRecallAt10 ?? 0)) : 0,
    ci95At5: evidenceClusterAt5.cluster !== null ? evidenceClusterAt5.ci95 : null,
    ci95At10: evidenceClusterAt10.cluster !== null ? evidenceClusterAt10.ci95 : null,
    clusterAt5: evidenceClusterAt5.cluster,
    clusterAt10: evidenceClusterAt10.cluster,
    nClustersAt5: evidenceClusterAt5.nClusters,
    nClustersAt10: evidenceClusterAt10.nClusters,
    lowSampleWarning: isLowSample(annotatedItems.length),
    lowClusterWarning:
      annotatedItems.length > 0 &&
      (evidenceClusterAt5.nClusters < 30 || evidenceClusterAt10.nClusters < 30),
    perCategory: evidencePerCategory,
    note: "Evidence-ID retrieval recall is computed ONLY on rows with non-empty annotated `evidence` dialog IDs; missing/empty evidence rows are excluded from the denominator (never inferred).",
  };

  const qa: LocomoQaMetrics = {
    n: itemResults.length,
    micro,
    macro,
    ci95: overallCluster.ci95,
    clusterUnit: "conversation_id",
    cluster: overallCluster.cluster,
    nClusters: overallCluster.nClusters,
    lowSampleWarning: isLowSample(itemResults.length),
    lowClusterWarning: overallCluster.lowClusterWarning,
    perCategory,
    adversarial,
    evidenceRecall,
  };

  const wallMs = Math.max(0, performance.now() - wallStart);
  const accounting: RunAccountingReceipt = {
    wallMs: round6(wallMs),
    ingestMs: round6(counters.ingestMs),
    enrichMs: 0,
    queryMs: round6(counters.queryMs),
    embedTexts: counters.embedTexts,
    rerankCalls: 0,
    llmCalls: counters.llmCalls,
    inputTokens: 0,
    outputTokens: 0,
    providerErrors: counters.providerErrors,
    skippedCases: 0,
    failedCases: counters.failedCases,
  };

  return {
    dataset: {
      id: "locomo_public",
      upstreamRef: LOCOMO_UPSTREAM_REF,
      releaseFile: LOCOMO_RELEASE_FILE,
      license: LOCOMO_LICENSE,
      nonCommercial: true,
      contentSha256: prepared.contentSha256,
      splitHash: prepared.splitHash,
      nConversations: prepared.nConversations,
      nTurns: prepared.nTurns,
      nQa: prepared.nQa,
      nAnnotatedEvidence: prepared.nAnnotatedEvidence,
      nUnannotatedEvidence: prepared.nUnannotatedEvidence,
    },
    license: LOCOMO_LICENSE,
    nonCommercial: true,
    caveats: [
      LOCOMO_NONCOMMERCIAL_NOTICE,
      LOCOMO_SPLIT_WARNING,
      LOCOMO_LOW_CLUSTER_NOTE,
      "Evidence-ID retrieval recall is computed ONLY on annotated `evidence` dialog IDs; missing labels are never inferred.",
      "Scores are reported as micro overall AND macro per category; all five categories are always present with counts and low-sample flags.",
    ],
    readerModel,
    qa,
    items: itemResults,
    diagnostics: {
      conversations: prepared.nConversations,
      turnsIngested,
      annotatedEvidenceRows: annotatedItems.length,
      unannotatedEvidenceRows: unannotatedCount,
    },
    accounting,
    seed,
    resamples,
    executedAt: options.executedAt ?? new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------ manifest */

export interface LocomoManifestOptions {
  gitCommit: string;
  gitDirty?: boolean;
  cortexVersion?: string;
  executedAt?: string;
  environment?: Partial<RunEnvironmentReceipt>;
  models?: Partial<BenchmarkModelsInput>;
  accessStatus?: string;
  suitePrefix?: string;
}

export interface LocomoManifestResult {
  manifest: BenchmarkManifest;
  verification: VerifyBenchmarkManifestResult;
}

function defaultEnvironment(): RunEnvironmentReceipt {
  const bunVersion = (globalThis as { Bun?: { version?: string } }).Bun?.version;
  return {
    runtime: bunVersion !== undefined ? `bun ${bunVersion}` : `node ${process.version}`,
    os: os.platform(),
    arch: os.arch(),
    cpuCount: os.cpus().length,
    totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
  };
}

/**
 * Build and verify a `cortex/benchmark-manifest@1` for a LoCoMo run.
 * Throws when offline verification reports any error.
 */
export function buildLocomoManifest(
  run: LocomoRunResult,
  options: LocomoManifestOptions,
): LocomoManifestResult {
  const prefix = options.suitePrefix ?? "locomo_public";
  const suites: SuiteResultReceipt[] = [];
  const pushSuite = (
    id: string,
    n: number,
    primaryMetric: string,
    score: number,
    ci95: [number, number] | null | undefined,
    lowSample: boolean,
  ): void => {
    if (n <= 0) return;
    suites.push({
      id: `${prefix}.${id}`,
      origin: "external",
      n,
      primaryMetric,
      score: round6(score),
      ...(ci95 !== null && ci95 !== undefined ? { ci95: [ci95[0], ci95[1]] as [number, number] } : {}),
      ...(lowSample || isLowSample(n) ? { lowSampleWarning: true } : {}),
      status: "complete",
    });
  };

  pushSuite(
    "qa_f1_micro",
    run.qa.n,
    "stemmed_token_f1_micro_cluster_bootstrap",
    run.qa.micro,
    run.qa.ci95,
    run.qa.lowSampleWarning || run.qa.lowClusterWarning,
  );
  pushSuite(
    "qa_f1_macro",
    run.qa.n,
    "stemmed_token_f1_macro_per_category",
    run.qa.macro,
    run.qa.ci95,
    run.qa.lowSampleWarning || run.qa.lowClusterWarning,
  );
  for (const category of LOCOMO_CATEGORIES) {
    const metrics = run.qa.perCategory[category];
    if (metrics.n <= 0) continue;
    pushSuite(
      `f1.${category}`,
      metrics.n,
      `stemmed_token_f1_${category}`,
      metrics.mean,
      metrics.ci95,
      metrics.lowSampleWarning || metrics.lowClusterWarning,
    );
  }
  const adversarial = run.qa.adversarial;
  if (adversarial.n > 0) {
    pushSuite(
      "adversarial_abstention",
      adversarial.n,
      "keyword_adversarial_abstention_accuracy",
      adversarial.accuracy,
      adversarial.ci95,
      adversarial.lowSampleWarning,
    );
  }
  const evidence = run.qa.evidenceRecall;
  if (evidence.annotatedCount > 0) {
    pushSuite(
      "evidence_recall@5",
      evidence.annotatedCount,
      "annotated_evidence_id_recall@5",
      evidence.recallAt5,
      evidence.ci95At5,
      evidence.lowSampleWarning || evidence.lowClusterWarning,
    );
    pushSuite(
      "evidence_recall@10",
      evidence.annotatedCount,
      "annotated_evidence_id_recall@10",
      evidence.recallAt10,
      evidence.ci95At10,
      evidence.lowSampleWarning || evidence.lowClusterWarning,
    );
  }

  const dataset: DatasetReceipt = {
    id: "locomo_public",
    origin: "external",
    upstreamRef: LOCOMO_UPSTREAM_REF,
    license: "CC BY-NC 4.0 (non-commercial)",
    accessStatus: options.accessStatus ?? "public",
    contentSha256: run.dataset.contentSha256,
    splitHash: run.dataset.splitHash,
    splitRule:
      "LoCoMo public 10-conversation release (data/locomo10.json); no official train/dev/test split (contamination warning); all conversations evaluated with cluster-aware bootstrap by conversation_id",
    nDocuments: run.dataset.nConversations,
    nQueries: run.dataset.nQa,
  };

  const defaultModels: BenchmarkModelsInput = {
    embedder: "deterministic-multilingual-256",
    embedderDim: 256,
    reranker: "none",
    ingestModel: "none",
    decomposerModel: "none",
    readerModel: run.readerModel,
    judgeModel: "stemmed-token-f1 (no judge LLM)",
  };
  const models: BenchmarkModelsInput = { ...defaultModels, ...(options.models ?? {}) };

  const flags: Record<string, boolean | number | string | null> = {
    datasetRelease: LOCOMO_RELEASE_FILE,
    license: LOCOMO_LICENSE,
    nonCommercial: true,
    nonCommercialNotice: LOCOMO_NONCOMMERCIAL_NOTICE,
    noTrainDevTestSplit: true,
    splitContaminationWarning: LOCOMO_SPLIT_WARNING,
    clusterBootstrap: true,
    clusterUnit: "conversation_id",
    lowClusterWarning: run.qa.lowClusterWarning,
    annotatedEvidenceOnly: true,
    readerModel: run.readerModel,
    judgeModel: "stemmed-token-f1",
    bootstrapSeed: run.seed,
    resamples: run.resamples,
    adversarialKeywordScoring: true,
    microMacroSeparated: true,
  };

  const status = run.accounting.providerErrors > 0 ? "partial" : "complete";
  const environment: RunEnvironmentReceipt = {
    ...defaultEnvironment(),
    ...(options.environment ?? {}),
  };
  const manifest = buildBenchmarkManifest({
    gitCommit: options.gitCommit,
    gitDirty: options.gitDirty ?? false,
    cortexVersion: options.cortexVersion ?? "2.1.4",
    executedAt: options.executedAt ?? run.executedAt,
    profile: "external",
    status,
    datasets: [dataset],
    models,
    flags,
    environment,
    seeds: { bootstrapSeed: run.seed, samplingSeed: run.seed, resamples: run.resamples },
    accounting: run.accounting,
    suites,
  });
  const verification = verifyBenchmarkManifest(manifest);
  if (!verification.ok) {
    throw new Error(`LoCoMo manifest failed verification: ${verification.errors.join("; ")}`);
  }
  return { manifest, verification };
}
