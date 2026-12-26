/**
 * Wave 56 (Spec 24 §§2, 3.4, 8) — exact serialized-context, freshness, latency
 * and resource/cost metering (`cortex/resource-meter@1`).
 *
 * Pure and deterministic: callers supply measured content, timestamps, token
 * usage, task outcomes, resources, a fixed amortization horizon and a rate
 * card. No clock, I/O, provider or network is read.
 *
 * Accounting rules:
 *  - Serialized context charges every injected byte/token: JSON envelopes,
 *    field names, fences, instructions, repeated recall calls and citations.
 *    Raw text tokens and reader output tokens are reported separately.
 *  - Tokenization is pluggable; byte, word and BPE-proxy counts are always
 *    calibrated and reported with exact ratios.
 *  - Freshness reports write accept, visibility, indexing and correction ->
 *    first fresh agent action timings.
 *  - Cold/warm p50/p95/p99 latency excludes warm-up runs explicitly; timeouts
 *    remain in every latency and attempted-task denominator.
 *  - Missing/null rate cards yield `costStatus: "missing_rates"` with
 *    `costUsd: null` and `costPerCorrectTaskUsd: null`; never `0`.
 *  - Zero correct tasks yield `costPerCorrectTaskUsd: null` with
 *    `costStatus: "zero_successes"`.
 */

export const RESOURCE_METER_SCHEMA = "cortex/resource-meter@1" as const;

/* ------------------------------------------------------------------ helpers */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/* --------------------------------------------------------------- tokenizers */

export type TokenizerKind = "bytes" | "word" | "bpe-proxy" | "custom";

export interface ContextTokenizer {
  id: string;
  kind: TokenizerKind;
  /** Human-readable exact algorithm description. */
  algorithm: string;
  /** True when the count is exact for this tokenizer definition. */
  exact: boolean;
  /** Built-in tokenizers are deterministic; custom tokenizers must declare it. */
  deterministic?: boolean;
  countTokens(text: string): number;
}

const WORD_TOKEN_PATTERN = /[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;

export function countWordTokens(text: string): number {
  let count = 0;
  WORD_TOKEN_PATTERN.lastIndex = 0;
  while (WORD_TOKEN_PATTERN.exec(text) !== null) {
    count += 1;
  }
  return count;
}

/**
 * Deterministic BPE-proxy: letter/number/underscore runs of up to four
 * characters count as one token; longer runs split into `ceil(length / 4)`
 * pieces; each non-space punctuation/symbol character counts as one token;
 * whitespace is free.
 */
export function countBpeProxyTokens(text: string): number {
  let count = 0;
  WORD_TOKEN_PATTERN.lastIndex = 0;
  let match = WORD_TOKEN_PATTERN.exec(text);
  while (match !== null) {
    const piece = match[0];
    if (/^[\p{L}\p{N}_]+$/u.test(piece)) {
      count += Math.ceil(piece.length / 4);
    } else {
      count += 1;
    }
    match = WORD_TOKEN_PATTERN.exec(text);
  }
  return count;
}

export function createByteTokenizer(): ContextTokenizer {
  return {
    id: "utf8-bytes@1",
    kind: "bytes",
    algorithm: "one token per UTF-8 byte",
    exact: true,
    deterministic: true,
    countTokens: (text) => utf8ByteLength(text),
  };
}

export function createWordTokenizer(): ContextTokenizer {
  return {
    id: "word-regex@1",
    kind: "word",
    algorithm:
      "Unicode letter/number/underscore runs are one token each; each non-whitespace symbol is one token; whitespace is free",
    exact: true,
    deterministic: true,
    countTokens: countWordTokens,
  };
}

export function createBpeProxyTokenizer(): ContextTokenizer {
  return {
    id: "bpe-proxy@1",
    kind: "bpe-proxy",
    algorithm:
      "Unicode letter/number/underscore runs split into ceil(length/4) pieces; each non-whitespace symbol is one token; whitespace is free",
    exact: false,
    deterministic: true,
    countTokens: countBpeProxyTokens,
  };
}

export const BYTE_TOKENIZER = createByteTokenizer();
export const WORD_TOKENIZER = createWordTokenizer();
export const BPE_PROXY_TOKENIZER = createBpeProxyTokenizer();

const TOKENIZER_KINDS: readonly TokenizerKind[] = [
  "bytes",
  "word",
  "bpe-proxy",
  "custom",
];

function resolveTokenizer(
  tokenizer: unknown,
  reasons: string[] = [],
): ContextTokenizer | undefined {
  if (tokenizer === undefined || tokenizer === null) return BPE_PROXY_TOKENIZER;
  if (!isRecord(tokenizer)) {
    reasons.push("invalid_tokenizer");
    return undefined;
  }
  const id = tokenizer.id;
  const kind = tokenizer.kind;
  const algorithm = tokenizer.algorithm;
  const exact = tokenizer.exact;
  const deterministic = tokenizer.deterministic;
  const counter = tokenizer.countTokens;
  if (!isNonEmptyString(id)) {
    reasons.push("invalid_tokenizer:id");
    return undefined;
  }
  if (typeof kind !== "string" || !TOKENIZER_KINDS.includes(kind as TokenizerKind)) {
    reasons.push("invalid_tokenizer:kind");
    return undefined;
  }
  if (!isNonEmptyString(algorithm)) {
    reasons.push("invalid_tokenizer:algorithm");
    return undefined;
  }
  if (typeof exact !== "boolean") {
    reasons.push("invalid_tokenizer:exact");
    return undefined;
  }
  if (deterministic !== undefined && typeof deterministic !== "boolean") {
    reasons.push("invalid_tokenizer:deterministic");
    return undefined;
  }
  if (typeof counter !== "function") {
    reasons.push("invalid_tokenizer:countTokens");
    return undefined;
  }
  const resolved: ContextTokenizer = {
    id,
    kind: kind as TokenizerKind,
    algorithm,
    exact,
    deterministic: deterministic ?? true,
    countTokens: (text: string) => {
      const value = (counter as (value: string) => unknown).call(tokenizer, text);
      if (!isNonNegativeInteger(value)) {
        throw new TypeError(
          `tokenizer ${id} returned a non-integer or negative token count`,
        );
      }
      return value;
    },
  };
  // Determinism sanity check: two calls on the same input must agree.
  const probe = "cortex tokenizer probe";
  if (resolved.countTokens(probe) !== resolved.countTokens(probe)) {
    reasons.push("non_deterministic_tokenizer");
    return undefined;
  }
  return resolved;
}

export interface TokenizerCalibration {
  tokenizer: {
    id: string;
    kind: TokenizerKind;
    algorithm: string;
    exact: boolean;
    deterministic: boolean;
  };
  /** Exact injected byte count. */
  bytes: number;
  /** Exact word-token count by `word-regex@1`. */
  words: number;
  /** Deterministic BPE-proxy token count by `bpe-proxy@1`. */
  bpeProxyTokens: number;
  /** Count produced by the plugged-in tokenizer. */
  selectedTokens: number;
  ratios: {
    injectedBytesPerSelectedToken: number | null;
    injectedWordsPerSelectedToken: number | null;
    bytesPerWord: number | null;
    bytesPerBpeProxyToken: number | null;
    rawBytesPerSelectedToken: number | null;
  };
  /** Separate exact/proxy counts for raw text payloads. */
  raw: {
    bytes: number;
    words: number;
    bpeProxyTokens: number;
    selectedTokens: number;
  };
  variants: {
    utf8Bytes: { id: string; tokens: number; bytesPerToken: number | null; exact: boolean };
    word: { id: string; tokens: number; bytesPerToken: number | null; exact: boolean };
    bpeProxy: { id: string; tokens: number; bytesPerToken: number | null; exact: boolean };
  };
}

function ratio(numerator: number, denominator: number): number | null {
  if (denominator === 0) return null;
  return numerator / denominator;
}

function calibrate(
  injected: string,
  raw: string,
  tokenizer: ContextTokenizer,
): TokenizerCalibration {
  const bytes = utf8ByteLength(injected);
  const words = countWordTokens(injected);
  const bpeProxyTokens = countBpeProxyTokens(injected);
  const selectedTokens = tokenizer.countTokens(injected);
  const rawBytes = utf8ByteLength(raw);
  const rawWords = countWordTokens(raw);
  const rawBpeProxyTokens = countBpeProxyTokens(raw);
  const rawSelectedTokens = tokenizer.countTokens(raw);
  return {
    tokenizer: {
      id: tokenizer.id,
      kind: tokenizer.kind,
      algorithm: tokenizer.algorithm,
      exact: tokenizer.exact,
      deterministic: tokenizer.deterministic ?? true,
    },
    bytes,
    words,
    bpeProxyTokens,
    selectedTokens,
    ratios: {
      injectedBytesPerSelectedToken: ratio(bytes, selectedTokens),
      injectedWordsPerSelectedToken: ratio(words, selectedTokens),
      bytesPerWord: ratio(bytes, words),
      bytesPerBpeProxyToken: ratio(bytes, bpeProxyTokens),
      rawBytesPerSelectedToken: ratio(rawBytes, rawSelectedTokens),
    },
    raw: {
      bytes: rawBytes,
      words: rawWords,
      bpeProxyTokens: rawBpeProxyTokens,
      selectedTokens: rawSelectedTokens,
    },
    variants: {
      utf8Bytes: {
        id: BYTE_TOKENIZER.id,
        tokens: bytes,
        bytesPerToken: ratio(bytes, bytes),
        exact: true,
      },
      word: {
        id: WORD_TOKENIZER.id,
        tokens: words,
        bytesPerToken: ratio(bytes, words),
        exact: true,
      },
      bpeProxy: {
        id: BPE_PROXY_TOKENIZER.id,
        tokens: bpeProxyTokens,
        bytesPerToken: ratio(bytes, bpeProxyTokens),
        exact: false,
      },
    },
  };
}

/* --------------------------------------------------- serialized context API */

export type ContextItemKind =
  | "instructions"
  | "system"
  | "tool_call"
  | "tool_result"
  | "citation"
  | "message"
  | "fence"
  | "raw";

const CONTEXT_ITEM_KINDS: readonly ContextItemKind[] = [
  "instructions",
  "system",
  "tool_call",
  "tool_result",
  "citation",
  "message",
  "fence",
  "raw",
];

export interface SerializedContextItem {
  kind: ContextItemKind;
  /** Tool name, role or label serialized inside the envelope. */
  name?: string;
  /** Stable call identifier; repeated calls each get their own envelope. */
  id?: string;
  /** Raw text body counted separately as raw text tokens. */
  text?: string;
  /** Structured JSON payload (arguments, result object, citation, ...). */
  payload?: unknown;
  /** Citations attached to this item; each is serialized and charged. */
  citations?: readonly unknown[];
}

export interface SerializedContextInput {
  taskId?: string;
  /** Instruction strings injected before items (enveloped and charged). */
  instructions?: string | readonly string[];
  items?: readonly SerializedContextItem[];
  /** Reader model outputs; counted separately from injected context. */
  readerOutputs?: readonly string[];
  /** Pluggable deterministic tokenizer; defaults to `bpe-proxy@1`. */
  tokenizer?: ContextTokenizer;
}

export interface ContextCounts {
  items: number;
  instructions: number;
  toolCalls: number;
  recallCalls: number;
  toolCallsByName: Record<string, number>;
  citations: number;
  fences: number;
  readerOutputs: number;
}

export interface SerializedContextReport {
  schema: typeof RESOURCE_METER_SCHEMA;
  taskId?: string;
  tokenizer: TokenizerCalibration["tokenizer"];
  transcript: string;
  injected: {
    bytes: number;
    tokens: number;
    words: number;
    bpeProxyTokens: number;
    byteTokens: number;
  };
  rawText: {
    bytes: number;
    tokens: number;
    words: number;
    bpeProxyTokens: number;
  };
  envelopeOverhead: {
    bytes: number;
    tokens: number;
    words: number;
    bpeProxyTokens: number;
  };
  readerOutput: {
    outputs: number;
    bytes: number;
    tokens: number;
    words: number;
    bpeProxyTokens: number;
  };
  counts: ContextCounts;
  calibration: TokenizerCalibration;
}

interface NormalizedContextItem {
  kind: ContextItemKind;
  name?: string;
  id?: string;
  text?: string;
  payload?: unknown;
  citations?: readonly unknown[];
}

const FENCE_PREFIX = "<<<cortex:context-item";
const FENCE_SUFFIX = ">>>";

function normalizeInstructions(
  instructions: string | readonly string[] | undefined,
): NormalizedContextItem[] {
  if (instructions === undefined) return [];
  const list = typeof instructions === "string" ? [instructions] : instructions;
  return list
    .filter((text): text is string => typeof text === "string")
    .map((text, index) => ({
      kind: "instructions" as const,
      name: "instructions",
      id: `instructions:${index}`,
      text,
    }));
}

/**
 * Measures all injected serialized context for one task. Every item is wrapped
 * in its own fence and JSON envelope, so envelopes, field names, fences,
 * instructions, repeated calls and citations are all charged in full. Raw text
 * and reader output are reported separately.
 */
export function measureSerializedContext(
  input: SerializedContextInput,
): SerializedContextReport {
  const source: SerializedContextInput = isRecord(input) ? input : {};
  const tokenizer = resolveTokenizer(source.tokenizer ?? BPE_PROXY_TOKENIZER);
  if (tokenizer === undefined) {
    throw new TypeError("invalid tokenizer");
  }

  const items: NormalizedContextItem[] = [
    ...normalizeInstructions(source.instructions),
    ...(Array.isArray(source.items)
      ? source.items.map((raw) => {
          const item = isRecord(raw) ? raw : {};
          const kind = item.kind;
          if (
            typeof kind !== "string" ||
            !CONTEXT_ITEM_KINDS.includes(kind as ContextItemKind)
          ) {
            throw new TypeError("invalid serialized context item kind");
          }
          const normalized: NormalizedContextItem = {
            kind: kind as ContextItemKind,
          };
          if (typeof item.name === "string") normalized.name = item.name;
          if (typeof item.id === "string") normalized.id = item.id;
          if (typeof item.text === "string") normalized.text = item.text;
          if (item.payload !== undefined) normalized.payload = item.payload;
          if (Array.isArray(item.citations)) normalized.citations = item.citations;
          return normalized;
        })
      : []),
  ];

  const transcriptParts: string[] = [
    `<<<cortex:context-transcript items=${items.length}>>>\n`,
  ];
  const rawParts: string[] = [];
  const toolCallsByName: Record<string, number> = {};
  let instructions = 0;
  let toolCalls = 0;
  let recallCalls = 0;
  let citations = 0;

  items.forEach((item, index) => {
    const envelope: Record<string, unknown> = { kind: item.kind };
    if (item.id !== undefined) envelope.id = item.id;
    if (item.name !== undefined) envelope.name = item.name;
    if (item.text !== undefined) envelope.text = item.text;
    if (item.payload !== undefined) envelope.payload = item.payload;
    if (item.citations !== undefined) envelope.citations = item.citations;

    const label = item.name ?? item.kind;
    const fenceStart = `${FENCE_PREFIX} index=${index} kind=${item.kind} name=${label}${FENCE_SUFFIX}\n`;
    const body = JSON.stringify(envelope);
    const fenceEnd = `\n<<<cortex:end-context-item index=${index}${FENCE_SUFFIX}\n`;
    transcriptParts.push(fenceStart, body, fenceEnd);

    if (item.text !== undefined) rawParts.push(item.text);
    if (item.kind === "instructions") instructions += 1;
    if (item.kind === "tool_call" && item.name !== undefined) {
      toolCalls += 1;
      toolCallsByName[item.name] = (toolCallsByName[item.name] ?? 0) + 1;
      if (item.name.toLowerCase() === "recall") recallCalls += 1;
    }
    if (item.kind === "citation") citations += 1;
    if (item.citations !== undefined) citations += item.citations.length;
  });
  transcriptParts.push("<<<cortex:end-context-transcript>>>");
  const transcript = transcriptParts.join("");

  const readerList = Array.isArray(source.readerOutputs)
    ? source.readerOutputs.filter((value): value is string => typeof value === "string")
    : [];
  const rawText = rawParts.join("\n");
  const readerText = readerList.join("\n");

  const calibration = calibrate(transcript, rawText, tokenizer);
  const readerTokens = tokenizer.countTokens(readerText);

  return {
    schema: RESOURCE_METER_SCHEMA,
    ...(typeof source.taskId === "string" ? { taskId: source.taskId } : {}),
    tokenizer: calibration.tokenizer,
    transcript,
    injected: {
      bytes: calibration.bytes,
      tokens: calibration.selectedTokens,
      words: calibration.words,
      bpeProxyTokens: calibration.bpeProxyTokens,
      byteTokens: calibration.bytes,
    },
    rawText: {
      bytes: calibration.raw.bytes,
      tokens: calibration.raw.selectedTokens,
      words: calibration.raw.words,
      bpeProxyTokens: calibration.raw.bpeProxyTokens,
    },
    envelopeOverhead: {
      bytes: calibration.bytes - calibration.raw.bytes,
      tokens: calibration.selectedTokens - calibration.raw.selectedTokens,
      words: calibration.words - calibration.raw.words,
      bpeProxyTokens: calibration.bpeProxyTokens - calibration.raw.bpeProxyTokens,
    },
    readerOutput: {
      outputs: readerList.length,
      bytes: utf8ByteLength(readerText),
      tokens: readerTokens,
      words: countWordTokens(readerText),
      bpeProxyTokens: countBpeProxyTokens(readerText),
    },
    counts: {
      items: items.length,
      instructions,
      toolCalls,
      recallCalls,
      toolCallsByName,
      citations,
      fences: items.length * 2,
      readerOutputs: readerList.length,
    },
    calibration,
  };
}

export interface SerializedContextAggregate {
  schema: typeof RESOURCE_METER_SCHEMA;
  tasks: number;
  tokenizerIds: string[];
  injected: { bytes: number; tokens: number; words: number; bpeProxyTokens: number };
  rawText: { bytes: number; tokens: number; words: number; bpeProxyTokens: number };
  envelopeOverhead: {
    bytes: number;
    tokens: number;
    words: number;
    bpeProxyTokens: number;
  };
  readerOutput: { outputs: number; bytes: number; tokens: number; words: number };
  counts: ContextCounts;
}

/** Aggregates repeated-call context measurements across tasks or runs. */
export function aggregateSerializedContexts(
  reports: readonly SerializedContextReport[],
): SerializedContextAggregate {
  const aggregate: SerializedContextAggregate = {
    schema: RESOURCE_METER_SCHEMA,
    tasks: reports.length,
    tokenizerIds: [],
    injected: { bytes: 0, tokens: 0, words: 0, bpeProxyTokens: 0 },
    rawText: { bytes: 0, tokens: 0, words: 0, bpeProxyTokens: 0 },
    envelopeOverhead: { bytes: 0, tokens: 0, words: 0, bpeProxyTokens: 0 },
    readerOutput: { outputs: 0, bytes: 0, tokens: 0, words: 0 },
    counts: {
      items: 0,
      instructions: 0,
      toolCalls: 0,
      recallCalls: 0,
      toolCallsByName: {},
      citations: 0,
      fences: 0,
      readerOutputs: 0,
    },
  };
  const ids = new Set<string>();
  for (const report of reports) {
    if (!isRecord(report)) continue;
    ids.add(report.tokenizer.id);
    aggregate.injected.bytes += report.injected.bytes;
    aggregate.injected.tokens += report.injected.tokens;
    aggregate.injected.words += report.injected.words;
    aggregate.injected.bpeProxyTokens += report.injected.bpeProxyTokens;
    aggregate.rawText.bytes += report.rawText.bytes;
    aggregate.rawText.tokens += report.rawText.tokens;
    aggregate.rawText.words += report.rawText.words;
    aggregate.rawText.bpeProxyTokens += report.rawText.bpeProxyTokens;
    aggregate.envelopeOverhead.bytes += report.envelopeOverhead.bytes;
    aggregate.envelopeOverhead.tokens += report.envelopeOverhead.tokens;
    aggregate.envelopeOverhead.words += report.envelopeOverhead.words;
    aggregate.envelopeOverhead.bpeProxyTokens += report.envelopeOverhead.bpeProxyTokens;
    aggregate.readerOutput.outputs += report.readerOutput.outputs;
    aggregate.readerOutput.bytes += report.readerOutput.bytes;
    aggregate.readerOutput.tokens += report.readerOutput.tokens;
    aggregate.readerOutput.words += report.readerOutput.words;
    aggregate.counts.items += report.counts.items;
    aggregate.counts.instructions += report.counts.instructions;
    aggregate.counts.toolCalls += report.counts.toolCalls;
    aggregate.counts.recallCalls += report.counts.recallCalls;
    aggregate.counts.citations += report.counts.citations;
    aggregate.counts.fences += report.counts.fences;
    aggregate.counts.readerOutputs += report.counts.readerOutputs;
    for (const [name, count] of Object.entries(report.counts.toolCallsByName)) {
      aggregate.counts.toolCallsByName[name] =
        (aggregate.counts.toolCallsByName[name] ?? 0) + count;
    }
  }
  aggregate.tokenizerIds = [...ids];
  return aggregate;
}

/* -------------------------------------------------------- percentile stats */

export interface PercentileStats {
  count: number;
  minMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
  meanMs: number | null;
  timeouts: number;
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const rank = (sorted.length - 1) * fraction;
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const lowValue = sorted[lower]!;
  const highValue = sorted[upper]!;
  if (lower === upper) return lowValue;
  return lowValue + (highValue - lowValue) * (rank - lower);
}

function emptyStats(): PercentileStats {
  return {
    count: 0,
    minMs: null,
    p50Ms: null,
    p95Ms: null,
    p99Ms: null,
    maxMs: null,
    meanMs: null,
    timeouts: 0,
  };
}

function percentileStats(
  samples: readonly { latencyMs: number; timeout: boolean }[],
): PercentileStats {
  if (samples.length === 0) return emptyStats();
  const sorted = samples.map((sample) => sample.latencyMs).sort((a, b) => a - b);
  const count = sorted.length;
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count,
    minMs: sorted[0]!,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    maxMs: sorted[count - 1]!,
    meanMs: sum / count,
    timeouts: samples.filter((sample) => sample.timeout).length,
  };
}

/* -------------------------------------------------------- freshness timing */

export interface FreshnessSample {
  taskId?: string;
  /** Elapsed ms from write submission until write accepted. */
  tAcceptMs: number;
  /** Elapsed ms from write accepted until readable on query; null if missing. */
  tVisibleMs: number | null;
  /** Elapsed ms from write accepted until graph/enrichment settled; null if missing. */
  tIndexedMs: number | null;
  /** Elapsed ms from correction committed until first fresh agent read/action. */
  tFirstFreshActionMs?: number | null;
}

export interface FreshnessTimestampsInput {
  taskId?: string;
  submittedAtMs: number;
  acceptedAtMs: number;
  visibleAtMs?: number | null;
  indexedAtMs?: number | null;
  correctionCommittedAtMs?: number | null;
  firstFreshActionAtMs?: number | null;
}

function timestampDelta(
  later: number,
  earlier: number,
  label: string,
): number {
  if (!isFiniteNonNegative(later) || !isFiniteNonNegative(earlier)) {
    throw new TypeError(`freshness timestamps must be finite non-negative: ${label}`);
  }
  const delta = later - earlier;
  if (delta < 0) {
    throw new RangeError(`freshness timestamp ${label} precedes its origin`);
  }
  return delta;
}

export function freshnessSampleFromTimestamps(
  input: FreshnessTimestampsInput,
): FreshnessSample {
  const source = isRecord(input) ? input : ({} as FreshnessTimestampsInput);
  const sample: FreshnessSample = {
    ...(typeof source.taskId === "string" ? { taskId: source.taskId } : {}),
    tAcceptMs: timestampDelta(
      source.acceptedAtMs,
      source.submittedAtMs,
      "acceptedAtMs/submittedAtMs",
    ),
    tVisibleMs:
      source.visibleAtMs === undefined || source.visibleAtMs === null
        ? null
        : timestampDelta(source.visibleAtMs, source.acceptedAtMs, "visibleAtMs/acceptedAtMs"),
    tIndexedMs:
      source.indexedAtMs === undefined || source.indexedAtMs === null
        ? null
        : timestampDelta(source.indexedAtMs, source.acceptedAtMs, "indexedAtMs/acceptedAtMs"),
    tFirstFreshActionMs:
      source.correctionCommittedAtMs === undefined ||
      source.correctionCommittedAtMs === null ||
      source.firstFreshActionAtMs === undefined ||
      source.firstFreshActionAtMs === null
        ? null
        : timestampDelta(
            source.firstFreshActionAtMs,
            source.correctionCommittedAtMs,
            "firstFreshActionAtMs/correctionCommittedAtMs",
          ),
  };
  return sample;
}

export interface NormalizedFreshnessSample {
  taskId?: string;
  tAcceptMs: number;
  tVisibleMs: number | null;
  tIndexedMs: number | null;
  tFirstFreshActionMs: number | null;
  acceptedToVisibleMs: number | null;
  visibleToFullyIndexedMs: number | null;
  correctionToFirstFreshActionMs: number | null;
}

export interface FreshnessReport {
  schema: typeof RESOURCE_METER_SCHEMA;
  count: number;
  complete: boolean;
  incompleteReasons: string[];
  tAcceptMs: PercentileStats;
  tVisibleMs: PercentileStats;
  tIndexedMs: PercentileStats;
  tFirstFreshActionMs: PercentileStats;
  derived: {
    acceptedToVisible: PercentileStats;
    visibleToFullyIndexed: PercentileStats;
    correctionToFirstFreshAction: PercentileStats;
  };
  samples: NormalizedFreshnessSample[];
}

function timedStats(values: readonly number[]): PercentileStats {
  return percentileStats(values.map((latencyMs) => ({ latencyMs, timeout: false })));
}

export function summarizeFreshness(
  samples: unknown,
): FreshnessReport {
  const reasons: string[] = [];
  const normalized: NormalizedFreshnessSample[] = [];
  const list = Array.isArray(samples) ? samples : [];
  if (samples !== undefined && !Array.isArray(samples)) {
    reasons.push("invalid_freshness_samples");
  }
  list.forEach((raw, index) => {
    if (!isRecord(raw)) {
      reasons.push(`invalid_freshness_sample:${index}`);
      return;
    }
    const tAcceptMs = raw.tAcceptMs;
    const tVisibleMs = raw.tVisibleMs;
    const tIndexedMs = raw.tIndexedMs;
    const tFirstFreshActionMs =
      raw.tFirstFreshActionMs === undefined ? null : raw.tFirstFreshActionMs;
    if (!isFiniteNonNegative(tAcceptMs)) {
      reasons.push(`invalid_freshness_sample:${index}:tAcceptMs`);
      return;
    }
    if (tVisibleMs !== null && !isFiniteNonNegative(tVisibleMs)) {
      reasons.push(`invalid_freshness_sample:${index}:tVisibleMs`);
      return;
    }
    if (tIndexedMs !== null && !isFiniteNonNegative(tIndexedMs)) {
      reasons.push(`invalid_freshness_sample:${index}:tIndexedMs`);
      return;
    }
    if (tFirstFreshActionMs !== null && !isFiniteNonNegative(tFirstFreshActionMs)) {
      reasons.push(`invalid_freshness_sample:${index}:tFirstFreshActionMs`);
      return;
    }
    const visible = tVisibleMs as number | null;
    const indexed = tIndexedMs as number | null;
    if (visible !== null && indexed !== null && visible > indexed) {
      reasons.push(`freshness_visible_after_indexed:${index}`);
      return;
    }
    normalized.push({
      ...(typeof raw.taskId === "string" ? { taskId: raw.taskId } : {}),
      tAcceptMs,
      tVisibleMs: visible,
      tIndexedMs: indexed,
      tFirstFreshActionMs: tFirstFreshActionMs as number | null,
      acceptedToVisibleMs: visible,
      visibleToFullyIndexedMs:
        visible !== null && indexed !== null ? indexed - visible : null,
      correctionToFirstFreshActionMs: tFirstFreshActionMs as number | null,
    });
  });

  const collect = (
    selector: (sample: NormalizedFreshnessSample) => number | null,
  ): PercentileStats =>
    timedStats(
      normalized
        .map(selector)
        .filter((value): value is number => value !== null),
    );

  return {
    schema: RESOURCE_METER_SCHEMA,
    count: normalized.length,
    complete: reasons.length === 0,
    incompleteReasons: reasons,
    tAcceptMs: collect((sample) => sample.tAcceptMs),
    tVisibleMs: collect((sample) => sample.tVisibleMs),
    tIndexedMs: collect((sample) => sample.tIndexedMs),
    tFirstFreshActionMs: collect((sample) => sample.tFirstFreshActionMs),
    derived: {
      acceptedToVisible: collect((sample) => sample.acceptedToVisibleMs),
      visibleToFullyIndexed: collect((sample) => sample.visibleToFullyIndexedMs),
      correctionToFirstFreshAction: collect(
        (sample) => sample.correctionToFirstFreshActionMs,
      ),
    },
    samples: normalized,
  };
}

/* ------------------------------------------------------- tasks and latency */

export const TASK_OUTCOMES = [
  "correct",
  "incorrect",
  "abstained",
  "timeout",
  "error",
] as const;

export type MeterTaskOutcome = (typeof TASK_OUTCOMES)[number];
export type TaskMode = "cold" | "warm";

export interface MeterTask {
  taskId: string;
  family?: string;
  arm?: string;
  mode: TaskMode;
  latencyMs: number;
  outcome: MeterTaskOutcome;
  /** Explicit warm-up marker; excluded from measured latency/outcomes. */
  warmup?: boolean;
}

export interface TaskOutcomeStats {
  attempted: number;
  correct: number;
  incorrect: number;
  abstained: number;
  timeouts: number;
  errors: number;
  successRate: number | null;
  timeoutRate: number | null;
}

export interface TaskReport extends TaskOutcomeStats {
  totalSamples: number;
  warmupExcluded: number;
  byMode: {
    cold: TaskOutcomeStats;
    warm: TaskOutcomeStats;
  };
}

export interface LatencyReport {
  schema: typeof RESOURCE_METER_SCHEMA;
  cold: PercentileStats;
  warm: PercentileStats;
  all: PercentileStats;
  warmup: {
    warmupRuns: number;
    excluded: number;
    excludedTaskIds: string[];
  };
  denominators: {
    cold: number;
    warm: number;
    all: number;
    timeouts: number;
  };
}

function validateTask(raw: unknown): MeterTask | undefined {
  if (!isRecord(raw)) return undefined;
  const taskId = raw.taskId;
  const mode = raw.mode;
  const latencyMs = raw.latencyMs;
  const outcome = raw.outcome;
  if (!isNonEmptyString(taskId)) return undefined;
  if (mode !== "cold" && mode !== "warm") return undefined;
  if (!isFiniteNonNegative(latencyMs)) return undefined;
  if (
    typeof outcome !== "string" ||
    !TASK_OUTCOMES.includes(outcome as MeterTaskOutcome)
  ) {
    return undefined;
  }
  if (raw.warmup !== undefined && typeof raw.warmup !== "boolean") return undefined;
  return {
    taskId,
    ...(typeof raw.family === "string" ? { family: raw.family } : {}),
    ...(typeof raw.arm === "string" ? { arm: raw.arm } : {}),
    mode,
    latencyMs,
    outcome: outcome as MeterTaskOutcome,
    ...(typeof raw.warmup === "boolean" ? { warmup: raw.warmup } : {}),
  };
}

function emptyOutcomeStats(): TaskOutcomeStats {
  return {
    attempted: 0,
    correct: 0,
    incorrect: 0,
    abstained: 0,
    timeouts: 0,
    errors: 0,
    successRate: null,
    timeoutRate: null,
  };
}

function summarizeOutcomes(tasks: readonly MeterTask[]): TaskOutcomeStats {
  const stats = emptyOutcomeStats();
  for (const task of tasks) {
    stats.attempted += 1;
    switch (task.outcome) {
      case "correct":
        stats.correct += 1;
        break;
      case "incorrect":
        stats.incorrect += 1;
        break;
      case "abstained":
        stats.abstained += 1;
        break;
      case "timeout":
        stats.timeouts += 1;
        break;
      case "error":
        stats.errors += 1;
        break;
    }
  }
  if (stats.attempted > 0) {
    stats.successRate = stats.correct / stats.attempted;
    stats.timeoutRate = stats.timeouts / stats.attempted;
  }
  return stats;
}

function identifyWarmups(
  tasks: readonly MeterTask[],
  warmupRuns: number,
): Set<number> {
  const excluded = new Set<number>();
  let warmSeen = 0;
  tasks.forEach((task, index) => {
    let warmup = task.warmup === true;
    if (task.mode === "warm") {
      if (warmSeen < warmupRuns) warmup = true;
      warmSeen += 1;
    }
    if (warmup) excluded.add(index);
  });
  return excluded;
}

interface LatencyAndTasks {
  latency: LatencyReport;
  tasks: TaskReport;
  measuredTasks: MeterTask[];
}

function summarizeLatencyAndTasks(
  allTasks: readonly MeterTask[],
  warmupRuns: number,
): LatencyAndTasks {
  const warmupIndices = identifyWarmups(allTasks, warmupRuns);
  const measuredTasks: MeterTask[] = [];
  const excludedTaskIds: string[] = [];
  allTasks.forEach((task, index) => {
    if (warmupIndices.has(index)) excludedTaskIds.push(task.taskId);
    else measuredTasks.push(task);
  });

  const toSamples = (tasks: readonly MeterTask[]) =>
    tasks.map((task) => ({
      latencyMs: task.latencyMs,
      timeout: task.outcome === "timeout",
    }));
  const coldTasks = measuredTasks.filter((task) => task.mode === "cold");
  const warmTasks = measuredTasks.filter((task) => task.mode === "warm");
  const latency: LatencyReport = {
    schema: RESOURCE_METER_SCHEMA,
    cold: percentileStats(toSamples(coldTasks)),
    warm: percentileStats(toSamples(warmTasks)),
    all: percentileStats(toSamples(measuredTasks)),
    warmup: {
      warmupRuns,
      excluded: excludedTaskIds.length,
      excludedTaskIds,
    },
    denominators: {
      cold: coldTasks.length,
      warm: warmTasks.length,
      all: measuredTasks.length,
      timeouts: measuredTasks.filter((task) => task.outcome === "timeout").length,
    },
  };

  const tasks: TaskReport = {
    ...summarizeOutcomes(measuredTasks),
    totalSamples: allTasks.length,
    warmupExcluded: excludedTaskIds.length,
    byMode: {
      cold: summarizeOutcomes(coldTasks),
      warm: summarizeOutcomes(warmTasks),
    },
  };
  return { latency, tasks, measuredTasks };
}

/* ------------------------------------------------------------ phases & cost */

export const METER_PHASES = [
  "indexing",
  "enrichment",
  "retrieval",
  "rerank",
  "context",
  "reader",
  "retries",
] as const;

export type MeterPhase = (typeof METER_PHASES)[number];

export const SETUP_PHASES: readonly MeterPhase[] = ["indexing", "enrichment"];
export const WORKLOAD_PHASES: readonly MeterPhase[] = [
  "retrieval",
  "rerank",
  "context",
  "reader",
  "retries",
];

export interface MeterPhaseMeasurement {
  elapsedMs: number;
  inputTokens: number;
  outputTokens: number;
  calls: number;
  computeMs: number;
}

export interface PhaseSummary {
  phase: MeterPhase;
  kind: "setup" | "workload";
  elapsedMs: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  computeMs: number;
}

export interface UsageSummary {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  computeMs: number;
  computeSeconds: number;
  indexingInputTokens: number;
  indexingOutputTokens: number;
  enrichmentInputTokens: number;
  enrichmentOutputTokens: number;
  retrievalCalls: number;
  rerankCalls: number;
  retryCalls: number;
  contextInputTokens: number;
  readerOutputTokens: number;
  timeouts: number;
}

export interface RateCard {
  /** Only USD is supported for `costUsd` outputs. */
  currency: "USD";
  inputPerMillionTokens: number;
  outputPerMillionTokens: number;
  retrievalPerCall: number;
  rerankPerCall: number;
  retryPerCall: number;
  computePerSecond: number;
}

export interface RateCardInput {
  currency?: string | null;
  inputPerMillionTokens?: number | null;
  outputPerMillionTokens?: number | null;
  retrievalPerCall?: number | null;
  rerankPerCall?: number | null;
  retryPerCall?: number | null;
  computePerSecond?: number | null;
}

export type CostStatus =
  | "ok"
  | "missing_rates"
  | "zero_successes"
  | "invalid_horizon"
  | "missing_measurements";

export interface PhaseCost {
  phase: MeterPhase;
  inputTokenUsd: number;
  outputTokenUsd: number;
  callUsd: number;
  computeUsd: number;
  totalUsd: number;
}

export interface CostBreakdown {
  currency: "USD";
  inputTokenUsd: number;
  outputTokenUsd: number;
  callUsd: number;
  computeUsd: number;
  setupUsd: number;
  workloadUsd: number;
  totalUsd: number;
  byPhase: Record<MeterPhase, PhaseCost>;
}

export interface AmortizationReport {
  horizonTasks: number;
  attemptedTasks: number;
  correctTasks: number;
  amortizedSetupFactor: number;
  setupCostUsd: number;
  amortizedSetupCostUsd: number;
  workloadCostUsd: number;
  totalCostUsd: number;
  unamortizedTotalCostUsd: number;
  costPerTaskUsd: number | null;
  costPerCorrectTaskUsd: number | null;
  unamortizedCostPerCorrectTaskUsd: number | null;
}

export interface CostReport {
  schema: typeof RESOURCE_METER_SCHEMA;
  currency: "USD" | null;
  costStatus: CostStatus;
  costUsd: number | null;
  costPerTaskUsd: number | null;
  costPerCorrectTaskUsd: number | null;
  unamortizedCostUsd: number | null;
  unamortizedCostPerCorrectTaskUsd: number | null;
  setupCostUsd: number | null;
  amortizedSetupCostUsd: number | null;
  workloadCostUsd: number | null;
  rates: RateCard | null;
  missingRateFields: string[];
  horizonTasks: number | null;
  attemptedTasks: number;
  correctTasks: number;
  breakdown: CostBreakdown | null;
  amortization: AmortizationReport | null;
}

export interface ResourceUsage {
  peakRssBytes: number;
  sqliteBytes: number;
}

/** Fixed-price workload tariff plus measured usage and outcomes. */
export interface ResourceMeterInput {
  rates?: RateCardInput | null;
  horizonTasks?: number | null;
  phases?: Partial<Record<MeterPhase, MeterPhaseMeasurement>>;
  tasks?: readonly MeterTask[];
  resources?: ResourceUsage | null;
  freshness?: readonly FreshnessSample[];
  warmupRuns?: number;
  serializedContext?: SerializedContextAggregate;
}

export interface ResourceMeterReport {
  schema: typeof RESOURCE_METER_SCHEMA;
  complete: boolean;
  incompleteReasons: string[];
  rates: RateCard | null;
  missingRateFields: string[];
  horizonTasks: number | null;
  phases: Partial<Record<MeterPhase, PhaseSummary>>;
  usage: UsageSummary;
  tasks: TaskReport;
  latency: LatencyReport;
  freshness: FreshnessReport;
  resources: ResourceUsage | null;
  serializedContext?: SerializedContextAggregate;
  costs: CostReport;
  /** Top-level mirrors of `costs` so missing tariffs are unmistakable. */
  costStatus: CostStatus;
  costUsd: number | null;
  costPerTaskUsd: number | null;
  costPerCorrectTaskUsd: number | null;
  unamortizedCostUsd: number | null;
  unamortizedCostPerCorrectTaskUsd: number | null;
}

const RATE_FIELDS = [
  "currency",
  "inputPerMillionTokens",
  "outputPerMillionTokens",
  "retrievalPerCall",
  "rerankPerCall",
  "retryPerCall",
  "computePerSecond",
] as const;

function validateRates(
  raw: unknown,
  missingFields: string[],
  reasons: string[],
): RateCard | undefined {
  if (raw === undefined || raw === null) {
    missingFields.push(...RATE_FIELDS);
    reasons.push("missing_rates");
    return undefined;
  }
  if (!isRecord(raw)) {
    missingFields.push(...RATE_FIELDS);
    reasons.push("invalid_rates");
    return undefined;
  }
  let valid = true;
  if (raw.currency !== "USD") {
    missingFields.push("currency");
    valid = false;
  }
  for (const field of RATE_FIELDS) {
    if (field === "currency") continue;
    const value = raw[field];
    if (value === undefined || value === null) {
      missingFields.push(field);
      valid = false;
    } else if (!isFiniteNonNegative(value)) {
      missingFields.push(field);
      reasons.push(`invalid_rate:${field}`);
      valid = false;
    }
  }
  if (!valid) {
    if (!reasons.some((reason) => reason.startsWith("invalid_rate"))) {
      reasons.push("missing_rates");
    }
    return undefined;
  }
  return {
    currency: "USD",
    inputPerMillionTokens: raw.inputPerMillionTokens as number,
    outputPerMillionTokens: raw.outputPerMillionTokens as number,
    retrievalPerCall: raw.retrievalPerCall as number,
    rerankPerCall: raw.rerankPerCall as number,
    retryPerCall: raw.retryPerCall as number,
    computePerSecond: raw.computePerSecond as number,
  };
}

function validatePhaseMeasurement(
  raw: unknown,
  phase: MeterPhase,
  reasons: string[],
): MeterPhaseMeasurement | undefined {
  if (raw === undefined) {
    reasons.push(`missing_phase:${phase}`);
    return undefined;
  }
  if (!isRecord(raw)) {
    reasons.push(`invalid_phase:${phase}`);
    return undefined;
  }
  const elapsedMs = raw.elapsedMs;
  const inputTokens = raw.inputTokens;
  const outputTokens = raw.outputTokens;
  const calls = raw.calls;
  const computeMs = raw.computeMs;
  if (!isFiniteNonNegative(elapsedMs)) {
    reasons.push(`invalid_phase:${phase}:elapsedMs`);
    return undefined;
  }
  if (!isFiniteNonNegative(inputTokens)) {
    reasons.push(`invalid_phase:${phase}:inputTokens`);
    return undefined;
  }
  if (!isFiniteNonNegative(outputTokens)) {
    reasons.push(`invalid_phase:${phase}:outputTokens`);
    return undefined;
  }
  if (!isNonNegativeInteger(calls)) {
    reasons.push(`invalid_phase:${phase}:calls`);
    return undefined;
  }
  if (!isFiniteNonNegative(computeMs)) {
    reasons.push(`invalid_phase:${phase}:computeMs`);
    return undefined;
  }
  return { elapsedMs, inputTokens, outputTokens, calls, computeMs };
}

function validateResources(
  raw: unknown,
  reasons: string[],
): ResourceUsage | undefined {
  if (raw === undefined || raw === null) {
    reasons.push("missing_resources");
    return undefined;
  }
  if (!isRecord(raw)) {
    reasons.push("invalid_resources");
    return undefined;
  }
  const peakRssBytes = raw.peakRssBytes;
  const sqliteBytes = raw.sqliteBytes;
  if (!isFiniteNonNegative(peakRssBytes)) {
    reasons.push("invalid_resources:peakRssBytes");
    return undefined;
  }
  if (!isFiniteNonNegative(sqliteBytes)) {
    reasons.push("invalid_resources:sqliteBytes");
    return undefined;
  }
  return { peakRssBytes, sqliteBytes };
}

function buildUsage(
  phases: Partial<Record<MeterPhase, PhaseSummary>>,
  timeouts: number,
): UsageSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let computeMs = 0;
  for (const phase of METER_PHASES) {
    const summary = phases[phase];
    if (summary === undefined) continue;
    inputTokens += summary.inputTokens;
    outputTokens += summary.outputTokens;
    computeMs += summary.computeMs;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    computeMs,
    computeSeconds: computeMs / 1000,
    indexingInputTokens: phases.indexing?.inputTokens ?? 0,
    indexingOutputTokens: phases.indexing?.outputTokens ?? 0,
    enrichmentInputTokens: phases.enrichment?.inputTokens ?? 0,
    enrichmentOutputTokens: phases.enrichment?.outputTokens ?? 0,
    retrievalCalls: phases.retrieval?.calls ?? 0,
    rerankCalls: phases.rerank?.calls ?? 0,
    retryCalls: phases.retries?.calls ?? 0,
    contextInputTokens: phases.context?.inputTokens ?? 0,
    readerOutputTokens: phases.reader?.outputTokens ?? 0,
    timeouts,
  };
}

function pricePhases(
  phases: Partial<Record<MeterPhase, PhaseSummary>>,
  rates: RateCard,
): CostBreakdown {
  const byPhase = {} as Record<MeterPhase, PhaseCost>;
  let inputTokenUsd = 0;
  let outputTokenUsd = 0;
  let callUsd = 0;
  let computeUsd = 0;
  let setupUsd = 0;
  let workloadUsd = 0;

  for (const phase of METER_PHASES) {
    const summary = phases[phase]!;
    const input = (summary.inputTokens / 1_000_000) * rates.inputPerMillionTokens;
    const output =
      (summary.outputTokens / 1_000_000) * rates.outputPerMillionTokens;
    let call = 0;
    if (phase === "retrieval") call = summary.calls * rates.retrievalPerCall;
    else if (phase === "rerank") call = summary.calls * rates.rerankPerCall;
    else if (phase === "retries") call = summary.calls * rates.retryPerCall;
    const compute = (summary.computeMs / 1000) * rates.computePerSecond;
    const total = input + output + call + compute;
    byPhase[phase] = {
      phase,
      inputTokenUsd: input,
      outputTokenUsd: output,
      callUsd: call,
      computeUsd: compute,
      totalUsd: total,
    };
    inputTokenUsd += input;
    outputTokenUsd += output;
    callUsd += call;
    computeUsd += compute;
    if (SETUP_PHASES.includes(phase)) setupUsd += total;
    else workloadUsd += total;
  }

  return {
    currency: "USD",
    inputTokenUsd,
    outputTokenUsd,
    callUsd,
    computeUsd,
    setupUsd,
    workloadUsd,
    totalUsd: setupUsd + workloadUsd,
    byPhase,
  };
}

function nullCostReport(args: {
  status: CostStatus;
  rates: RateCard | null;
  missingRateFields: string[];
  horizonTasks: number | null;
  attemptedTasks: number;
  correctTasks: number;
}): CostReport {
  return {
    schema: RESOURCE_METER_SCHEMA,
    currency: args.rates?.currency ?? null,
    costStatus: args.status,
    costUsd: null,
    costPerTaskUsd: null,
    costPerCorrectTaskUsd: null,
    unamortizedCostUsd: null,
    unamortizedCostPerCorrectTaskUsd: null,
    setupCostUsd: null,
    amortizedSetupCostUsd: null,
    workloadCostUsd: null,
    rates: args.rates,
    missingRateFields: args.missingRateFields,
    horizonTasks: args.horizonTasks,
    attemptedTasks: args.attemptedTasks,
    correctTasks: args.correctTasks,
    breakdown: null,
    amortization: null,
  };
}

/* --------------------------------------------------------- meter summary */

export function summarizeResourceMeter(
  input: ResourceMeterInput,
): ResourceMeterReport {
  const source: ResourceMeterInput = isRecord(input) ? input : {};
  const reasons: string[] = [];
  const missingRateFields: string[] = [];

  const rates = validateRates(source.rates, missingRateFields, reasons);

  let horizonTasks: number | null = null;
  if (isPositiveInteger(source.horizonTasks)) {
    horizonTasks = source.horizonTasks;
  } else {
    reasons.push(
      source.horizonTasks === undefined || source.horizonTasks === null
        ? "missing_horizon"
        : "invalid_horizon",
    );
  }

  const phases: Partial<Record<MeterPhase, PhaseSummary>> = {};
  if (source.phases === undefined || source.phases === null) {
    reasons.push("missing_phases");
  } else if (!isRecord(source.phases)) {
    reasons.push("invalid_phases");
  } else {
    for (const phase of METER_PHASES) {
      const measurement = validatePhaseMeasurement(
        source.phases[phase],
        phase,
        reasons,
      );
      if (measurement === undefined) continue;
      phases[phase] = {
        phase,
        kind: SETUP_PHASES.includes(phase) ? "setup" : "workload",
        elapsedMs: measurement.elapsedMs,
        calls: measurement.calls,
        inputTokens: measurement.inputTokens,
        outputTokens: measurement.outputTokens,
        totalTokens: measurement.inputTokens + measurement.outputTokens,
        computeMs: measurement.computeMs,
      };
    }
  }

  let warmupRuns = 0;
  if (source.warmupRuns !== undefined) {
    if (isNonNegativeInteger(source.warmupRuns)) warmupRuns = source.warmupRuns;
    else reasons.push("invalid_warmup_runs");
  }

  const tasksInput = source.tasks;
  let allTasks: MeterTask[] = [];
  if (tasksInput === undefined || tasksInput === null) {
    reasons.push("missing_tasks");
  } else if (!Array.isArray(tasksInput)) {
    reasons.push("invalid_tasks");
  } else {
    tasksInput.forEach((raw, index) => {
      const task = validateTask(raw);
      if (task === undefined) reasons.push(`invalid_task:${index}`);
      else allTasks.push(task);
    });
  }

  const resources = validateResources(source.resources, reasons);
  const freshness = summarizeFreshness(source.freshness);
  if (!freshness.complete) {
    reasons.push(...freshness.incompleteReasons);
  }

  const { latency, tasks } = summarizeLatencyAndTasks(allTasks, warmupRuns);
  const usage = buildUsage(phases, tasks.timeouts);

  const complete = reasons.length === 0;
  const phasesComplete =
    source.phases !== undefined &&
    source.phases !== null &&
    isRecord(source.phases) &&
    METER_PHASES.every((phase) => phases[phase] !== undefined);
  const attemptsValid =
    Array.isArray(tasksInput) && allTasks.length === tasksInput.length;

  let costs: CostReport;
  if (rates === undefined) {
    costs = nullCostReport({
      status: "missing_rates",
      rates: null,
      missingRateFields,
      horizonTasks,
      attemptedTasks: tasks.attempted,
      correctTasks: tasks.correct,
    });
  } else if (!phasesComplete || !attemptsValid || resources === undefined) {
    costs = nullCostReport({
      status: "missing_measurements",
      rates,
      missingRateFields,
      horizonTasks,
      attemptedTasks: tasks.attempted,
      correctTasks: tasks.correct,
    });
  } else if (horizonTasks === null) {
    costs = nullCostReport({
      status: "invalid_horizon",
      rates,
      missingRateFields,
      horizonTasks,
      attemptedTasks: tasks.attempted,
      correctTasks: tasks.correct,
    });
  } else {
    const breakdown = pricePhases(phases, rates);
    const attempted = tasks.attempted;
    const correct = tasks.correct;
    const amortizedSetupCostUsd =
      breakdown.setupUsd * (attempted / horizonTasks);
    const totalCostUsd = breakdown.workloadUsd + amortizedSetupCostUsd;
    const status: CostStatus = correct > 0 ? "ok" : "zero_successes";
    const costPerTaskUsd = attempted > 0 ? totalCostUsd / attempted : null;
    const costPerCorrectTaskUsd =
      correct > 0 ? totalCostUsd / correct : null;
    const unamortizedCostUsd = breakdown.totalUsd;
    const unamortizedCostPerCorrectTaskUsd =
      correct > 0 ? unamortizedCostUsd / correct : null;
    const amortization: AmortizationReport = {
      horizonTasks,
      attemptedTasks: attempted,
      correctTasks: correct,
      amortizedSetupFactor: attempted / horizonTasks,
      setupCostUsd: breakdown.setupUsd,
      amortizedSetupCostUsd,
      workloadCostUsd: breakdown.workloadUsd,
      totalCostUsd,
      unamortizedTotalCostUsd: unamortizedCostUsd,
      costPerTaskUsd,
      costPerCorrectTaskUsd,
      unamortizedCostPerCorrectTaskUsd,
    };
    costs = {
      schema: RESOURCE_METER_SCHEMA,
      currency: "USD",
      costStatus: status,
      costUsd: totalCostUsd,
      costPerTaskUsd,
      costPerCorrectTaskUsd,
      unamortizedCostUsd,
      unamortizedCostPerCorrectTaskUsd,
      setupCostUsd: breakdown.setupUsd,
      amortizedSetupCostUsd,
      workloadCostUsd: breakdown.workloadUsd,
      rates,
      missingRateFields,
      horizonTasks,
      attemptedTasks: attempted,
      correctTasks: correct,
      breakdown,
      amortization,
    };
  }

  return {
    schema: RESOURCE_METER_SCHEMA,
    complete,
    incompleteReasons: reasons,
    rates: rates ?? null,
    missingRateFields,
    horizonTasks,
    phases,
    usage,
    tasks,
    latency,
    freshness,
    resources: resources ?? null,
    ...(source.serializedContext !== undefined
      ? { serializedContext: source.serializedContext }
      : {}),
    costs,
    costStatus: costs.costStatus,
    costUsd: costs.costUsd,
    costPerTaskUsd: costs.costPerTaskUsd,
    costPerCorrectTaskUsd: costs.costPerCorrectTaskUsd,
    unamortizedCostUsd: costs.unamortizedCostUsd,
    unamortizedCostPerCorrectTaskUsd: costs.unamortizedCostPerCorrectTaskUsd,
  };
}

/* ------------------------------------------------------- accumulator class */

export interface SerializedResourceMeterOptions {
  rates?: RateCardInput | null;
  horizonTasks?: number;
  tokenizer?: ContextTokenizer;
  warmupRuns?: number;
}

/**
 * Deterministic accumulator; it performs no timing or I/O itself. Callers
 * supply every measurement.
 */
export class SerializedResourceMeter {
  private rates: RateCardInput | null | undefined;
  private horizonTasks: number | undefined;
  private readonly tokenizer: ContextTokenizer;
  private warmupRuns: number;
  private readonly phases: Partial<
    Record<MeterPhase, MeterPhaseMeasurement>
  > = {};
  private readonly tasks: MeterTask[] = [];
  private resources?: ResourceUsage;
  private readonly freshness: FreshnessSample[] = [];
  private readonly contextReports: SerializedContextReport[] = [];

  constructor(options: SerializedResourceMeterOptions = {}) {
    this.rates =
      options.rates === undefined || options.rates === null
        ? options.rates ?? null
        : { ...options.rates };
    this.horizonTasks = options.horizonTasks;
    this.tokenizer = options.tokenizer ?? BPE_PROXY_TOKENIZER;
    this.warmupRuns = options.warmupRuns ?? 0;
  }

  setRates(rates: RateCardInput | null | undefined): this {
    this.rates = rates === null || rates === undefined ? rates : { ...rates };
    return this;
  }

  setHorizonTasks(horizonTasks: number): this {
    this.horizonTasks = horizonTasks;
    return this;
  }

  setWarmupRuns(warmupRuns: number): this {
    this.warmupRuns = warmupRuns;
    return this;
  }

  recordPhase(phase: MeterPhase, measurement: MeterPhaseMeasurement): this {
    const existing = this.phases[phase];
    if (existing === undefined) {
      this.phases[phase] = { ...measurement };
    } else {
      this.phases[phase] = {
        elapsedMs: existing.elapsedMs + measurement.elapsedMs,
        inputTokens: existing.inputTokens + measurement.inputTokens,
        outputTokens: existing.outputTokens + measurement.outputTokens,
        calls: existing.calls + measurement.calls,
        computeMs: existing.computeMs + measurement.computeMs,
      };
    }
    return this;
  }

  recordTask(task: MeterTask): this {
    this.tasks.push({ ...task });
    return this;
  }

  recordResources(resources: ResourceUsage): this {
    this.resources = { ...resources };
    return this;
  }

  recordFreshness(sample: FreshnessSample): this {
    this.freshness.push({ ...sample });
    return this;
  }

  /** Measures serialized context with this meter's tokenizer and accumulates it. */
  recordSerializedContext(input: SerializedContextInput): SerializedContextReport {
    const report = measureSerializedContext({
      ...input,
      tokenizer: input.tokenizer ?? this.tokenizer,
    });
    this.contextReports.push(report);
    return report;
  }

  addSerializedContextReport(report: SerializedContextReport): this {
    this.contextReports.push(report);
    return this;
  }

  summarize(): ResourceMeterReport {
    const serializedContext =
      this.contextReports.length > 0
        ? aggregateSerializedContexts(this.contextReports)
        : undefined;
    return summarizeResourceMeter({
      rates: this.rates,
      horizonTasks: this.horizonTasks,
      phases: { ...this.phases },
      tasks: this.tasks.map((task) => ({ ...task })),
      resources: this.resources,
      freshness: this.freshness.map((sample) => ({ ...sample })),
      warmupRuns: this.warmupRuns,
      ...(serializedContext !== undefined ? { serializedContext } : {}),
    });
  }
}

export { SerializedResourceMeter as ResourceMeter };
