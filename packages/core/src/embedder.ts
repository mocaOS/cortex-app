/**
 * Pluggable embeddings with a zero-download deterministic multilingual default.
 *
 * Every stored vector records `embedder_id` + `dim`; vectors from different
 * embedders are never compared (stamped-embedder rule).
 */

import { formatQueryForEmbedder } from "./query-prefix.ts";
import type { EvidenceMedia } from "./types.ts";
import {
  cognateLexicalVariants,
  isLikelyGermanText,
} from "./bilingual-anchor.ts";
import {
  isRetrievalStopword,
  splitGermanCompound,
  splitGermanCompoundGeneral,
} from "./stopwords.ts";

export interface Embedder {
  id: string;
  dim: number;
  /** Minimum cosine similarity for a standalone dense vector hit (higher for neural embedders). */
  minCosine?: number;
  /**
   * Embed one text. `signal` is optional and trailing so every existing
   * embedder (and every test double) keeps compiling; a network embedder that
   * honours it aborts the in-flight request instead of awaiting it.
   */
  embed(text: string, signal?: AbortSignal): Promise<Float32Array>;
  embedBatch(texts: string[], signal?: AbortSignal): Promise<Float32Array[]>;
  /**
   * Optional query-specific embedding hook for asymmetric retrieval models
   * (e.g. Qwen3-Embedding, E5, BGE, Nomic). Documents stay unprefixed via
   * `embed()` / `embedBatch()`; queries call `embedQuery()` when present.
   */
  embedQuery?(query: string): Promise<Float32Array>;
  /** Optional synchronous fast-path used by write-heavy callers. */
  embedSync?(text: string): Float32Array;
  /**
   * Optional multimodal embedding. Embedders that cannot see media should omit
   * it; the engine then falls back to `text + caption`.
   */
  embedMultimodal?(input: { text?: string; media?: EvidenceMedia }): Promise<Float32Array>;
}

/**
 * Feature weights for the deterministic embedder. Distinctive content words
 * dominate, adjacent content-word pairs carry phrase signal, and short char
 * grams stay deliberately light: in a hashed 256-dim space, shared ngrams
 * (`ing`, `ion`) are what made unrelated passages look similar, which is
 * exactly what broke honest abstention.
 */
const WORD_WEIGHT = 1.2;
const BIGRAM_WEIGHT = 0.8;
const GRAM_WEIGHT = 0.35;
const MIN_GRAM = 3;
const MAX_GRAM = 5;

/**
 * Wave 34: German diacritic folding for the *lexical* helper only.
 *
 * `DeterministicMultilingualEmbedder` keeps its original `v2` feature set and
 * vectors bit-identical: hashing folded companions under `v2@256` would mutate
 * a stamped vector space. FTS query expansion uses these pure string helpers
 * instead, so recall gains the cognate bridge with zero vector drift.
 */
const UMLAUT_TRANSLITERATION: Readonly<Record<string, string>> = {
  "ä": "ae",
  "ö": "oe",
  "ü": "ue",
  "ß": "ss",
};
const UMLAUT_STRIPPED: Readonly<Record<string, string>> = {
  "ä": "a",
  "ö": "o",
  "ü": "u",
  "ß": "ss",
};

/** German linking morphemes and frequent compound suffixes used by FTS expansion. */
const GERMAN_COMPOUND_SUFFIXES: ReadonlyArray<string> = [
  "forschung",
  "politik",
  "vertrag",
  "system",
  "schutz",
  "gesetz",
  "analyse",
  "prüfung",
  "kontrolle",
  "sicherheit",
  "speicher",
  "verwaltung",
];
const GERMAN_LINKING_MORPHEMES: ReadonlyArray<string> = ["es", "en", "s", "n"];
const MIN_COMPOUND_PART = 4;

/** Fold every umlaut/eszett with the `ae/oe/ue/ss` transliteration. */
function transliterateGerman(word: string): string {
  return word.replace(/[äöüß]/gu, (character) => UMLAUT_TRANSLITERATION[character] ?? character);
}

/** Fold every umlaut to its base vowel (`ä→a`) and `ß→ss`. */
function stripGermanUmlauts(word: string): string {
  return word.replace(/[äöüß]/gu, (character) => UMLAUT_STRIPPED[character] ?? character);
}

/** Both deterministic ASCII foldings of a word, deduplicated (never the input twice). */
function foldGermanWordVariants(word: string): string[] {
  const variants: string[] = [];
  const push = (value: string): void => {
    if (value.length === 0 || value === word || variants.includes(value)) return;
    variants.push(value);
  };
  push(transliterateGerman(word));
  push(stripGermanUmlauts(word));
  return variants;
}

/**
 * Lexical expansions for German compound queries: umlaut/eszett-folded
 * variants plus compound constituents found on frequent suffix boundaries.
 *
 * This is deliberately *additive* for FTS query expansion — the original term
 * stays in the query, and this helper returns only the extra ASCII/constituent
 * terms. It never touches {@link DeterministicMultilingualEmbedder.id} or the
 * stored vectors, so existing byte-equality and cosine assertions stay valid.
 *
 * Example: `expandMultilingualLexicalTerms("Kündigungsfrist")` returns
 * `kuendigungsfrist`, `kundigungsfrist`, and the `kündigung`/`kuendigung`/
 * `kundigung`/`frist` constituents.
 */
export function expandMultilingualLexicalTerms(text: string, includeBilingualCognates = true): string[] {
  const normalized = String(text ?? "")
    .normalize("NFKC")
    .toLowerCase();
  const words = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const expansions: string[] = [];
  const seen = new Set<string>();
  const push = (term: string): void => {
    if (term.length < 2 || seen.has(term)) return;
    seen.add(term);
    expansions.push(term);
  };
  const germanText = isLikelyGermanText(text);

  // Algorithmic cross-lingual cognate variants (cognate fold, inflection stem
  // and compound constituents). Purely additive OR arms for the FTS5 relaxed
  // query; the raw query tokens stay unchanged and leading in the expression.
  try {
    if (includeBilingualCognates && germanText) {
      for (const word of words) {
        if (word.length < 4 || isRetrievalStopword(word)) continue;
        if (!/^\p{L}+$/u.test(word)) continue;
        for (const term of cognateLexicalVariants(word)) push(term);
      }
    }
  } catch {
    // Cognate expansion is additive: a failure leaves the fold/compound terms.
  }

  for (const word of words) {
    const foldedVariants = [word, ...foldGermanWordVariants(word)];
    for (const variant of foldedVariants) {
      if (variant !== word) push(variant);
    }

    // Compound constituents: reuse the shared conservative splitter (it folds
    // umlauts internally), then add their ASCII variants too.
    if (word.length >= 10 && /^\p{L}+$/u.test(word)) {
      for (const part of splitGermanCompound(word)) {
        push(part);
        for (const folded of foldGermanWordVariants(part)) push(folded);
      }
    }

    // Algorithmic German compound splitter: general stem endings, Fugen and
    // inflection stripping. Guarded to German-looking words so English query
    // expansions stay byte-identical to the pre-existing fold-only arms.
    if (
      word.length >= 8 &&
      /^\p{L}+$/u.test(word) &&
      (germanText || /[äöüß]/u.test(word))
    ) {
      for (const part of splitGermanCompoundGeneral(word)) {
        push(part);
        for (const folded of foldGermanWordVariants(part)) push(folded);
        if (includeBilingualCognates) {
          for (const term of cognateLexicalVariants(part)) push(term);
        }
      }
    }

    // Suffix-boundary split on frequent German compound heads. Works on both
    // foldings so `Prüfungsordnung` and `Pruefungsordnung` behave the same; a
    // short word is not a compound and is left alone.
    for (const folded of foldedVariants) {
      if (folded.length < 10) continue;
      for (const suffix of GERMAN_COMPOUND_SUFFIXES) {
        for (const suffixVariant of [suffix, ...foldGermanWordVariants(suffix)]) {
          if (!folded.endsWith(suffixVariant)) continue;
          const prefix = folded.slice(0, folded.length - suffixVariant.length);
          if (prefix.length < MIN_COMPOUND_PART) continue;
          push(prefix);
          push(suffixVariant);
          for (const linking of GERMAN_LINKING_MORPHEMES) {
            if (!prefix.endsWith(linking)) continue;
            const stripped = prefix.slice(0, prefix.length - linking.length);
            if (stripped.length >= MIN_COMPOUND_PART) push(stripped);
            break;
          }
        }
      }
    }
  }

  return expansions;
}

function fnv1a(input: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function l2Normalize(vec: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i] ?? 0;
    sum += v * v;
  }
  if (sum === 0) return vec;
  const inv = 1 / Math.sqrt(sum);
  for (let i = 0; i < vec.length; i += 1) {
    vec[i] = (vec[i] ?? 0) * inv;
  }
  return vec;
}

/**
 * Deterministic content-word + bigram + char 3-5 gram feature hashing.
 * Works offline for English and German (umlauts folded by NFKC/casefold),
 * runs in well under 0.3ms for typical passages, dim=256 => 32-byte binary code.
 *
 * Function words are filtered before hashing (with a stopword-only fallback) so
 * that two unrelated passages do not look alike merely because both say "the of
 * and is". Content-word bigrams give phrase-level precision without a model.
 */
export class DeterministicMultilingualEmbedder implements Embedder {
  readonly id = "cortex-ngram-hash-v2@256";
  readonly dim: number = 256;

  constructor(dim = 256) {
    if (!Number.isInteger(dim) || dim <= 0 || dim % 32 !== 0) {
      throw new Error("DeterministicMultilingualEmbedder: dim must be a positive multiple of 32");
    }
    this.dim = dim;
  }

  embedSync(text: string): Float32Array {
    const vec = new Float32Array(this.dim);
    const normalized = String(text ?? "")
      .normalize("NFKC")
      .toLowerCase();
    const rawWords = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
    // Content words keep their original positions so bigrams never bridge a
    // dropped function word ("budget of finance" !== "budget finance").
    const contentIndexes: number[] = [];
    for (let i = 0; i < rawWords.length; i += 1) {
      const word = rawWords[i]!;
      if (!isRetrievalStopword(word)) contentIndexes.push(i);
    }
    const filtered = contentIndexes.length > 0;
    const featureWords = filtered ? contentIndexes.map((index) => rawWords[index]!) : rawWords;

    const add = (feature: string, weight: number, salt: string): void => {
      const h1 = fnv1a(`${salt}:${feature}`);
      const h2 = fnv1a(`${salt}:${feature}`, 0x9e3779b9);
      const index = h1 % this.dim;
      const signum = (h2 & 0x10000) === 0 ? 1 : -1;
      vec[index] = (vec[index] ?? 0) + signum * weight;
    };

    for (const word of featureWords) {
      add(`w:${word}`, WORD_WEIGHT, "word");
      const padded = `_${word}_`;
      const max = Math.min(MAX_GRAM, padded.length);
      for (let n = MIN_GRAM; n <= max; n += 1) {
        for (let i = 0; i + n <= padded.length; i += 1) {
          add(padded.slice(i, i + n), GRAM_WEIGHT / (n - 2), "gram");
        }
      }
    }

    // German compounds ("Kündigungsfrist") share a light word feature for each
    // constituent so the analytical phrasing ("Frist für die Kündigung") lands
    // near the closed compound instead of in an unrelated hash region.
    const compoundSeen = new Set<string>(featureWords);
    for (const word of featureWords) {
      for (const part of splitGermanCompound(word)) {
        if (compoundSeen.has(part)) continue;
        compoundSeen.add(part);
        add(`w:${part}`, WORD_WEIGHT * 0.6, "word");
      }
    }

    if (filtered) {
      for (let i = 1; i < contentIndexes.length; i += 1) {
        if (contentIndexes[i]! !== contentIndexes[i - 1]! + 1) continue;
        add(`b:${rawWords[contentIndexes[i - 1]!]}_${rawWords[contentIndexes[i]!]}`, BIGRAM_WEIGHT, "bigram");
      }
    }

    // Light global shape signal for very short inputs.
    if (featureWords.length > 0) {
      add(`len:${Math.min(featureWords.length, 64)}`, 0.1, "shape");
      add(`first:${featureWords[0]}`, 0.15, "shape");
    }

    return l2Normalize(vec);
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSync(text));
  }
}

export interface HttpEmbedderOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  id?: string;
  /**
   * Expected output width. When `sendDimensions` is on this is the Matryoshka
   * truncation target; otherwise it is only a hint and the actual width of the
   * first returned vector wins (some models have a fixed output width).
   */
  dim?: number;
  /**
   * Send `dimensions: dim` in the request body (default `false`). Fixed-width
   * servers such as `qwen3-vl-embedding-2b` (2048-d on vLLM/LiteLLM) answer
   * HTTP 400 when `dimensions` is present, so this is opt-in and only for
   * Matryoshka-capable endpoints.
   */
  sendDimensions?: boolean;
  /**
   * Hard character clamp per input (default `20_000`). Provider tokenizers can
   * count 1.3-1.4x higher on punctuation/URL-heavy Markdown and reject inputs
   * above their token ceiling, so each string is sliced before posting.
   */
  maxInputChars?: number;
  /**
   * Minimum cosine similarity floor for dense hits (default `0.38` for neural
   * embedders). Live probes against 2048-d `Qwen/Qwen3-VL-Embedding-2B` show
   * genuine thematic/abstract matches at `0.40-0.49` cosine while irrelevant
   * documents sit at `0.15-0.28`, so a `0.50` floor discarded every dense hit
   * on thematic and multi-hop queries. Pass an explicit value to override.
   */
  minCosine?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
  /**
   * Send OpenAI/vLLM multimodal embedding content parts when evidence carries
   * media. Text-only inputs and falsey values use the plain text path.
   */
  multimodal?: boolean;
  /**
   * Custom query instruction for instruction-aware families (only qwen3 uses
   * one today). Ignored for families without an instruction slot.
   */
  queryInstruction?: string;
  /**
   * Toggle asymmetric query prefixing in `embedQuery()` (default `true`). Only
   * recognized families (`qwen3`, `e5`, `bge`, `nomic`) are formatted;
   * `embed()` / `embedBatch()` always stay unprefixed.
   */
  queryPrefixEnabled?: boolean;
  /** Injectable fetch for hermetic tests (defaults to `globalThis.fetch`). */
  fetch?: typeof fetch;
}

const DEFAULT_MAX_INPUT_CHARS = 20_000;

/** Error carrying the upstream status and body for a narrow, typed retry decision. */
interface HttpErrorWithBody extends Error {
  status?: number;
  bodyText?: string;
}

/**
 * True when an endpoint rejected the optional `dimensions` field.
 *
 * Fixed-width embedders (vLLM/LiteLLM serving `qwen3-vl-embedding-2b`) answer
 * HTTP 400/422 and blame `dimensions` in the body; a batch then retries once
 * without the field and the model's own width wins.
 */
function rejectsDimensionsField(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { status, bodyText } = error as HttpErrorWithBody;
  if (status !== 400 && status !== 422) return false;
  return typeof bodyText === "string" && /dimensions/iu.test(bodyText);
}

/** Clamps one input string to the provider char budget without splitting a surrogate pair. */
function clampInputChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const clamped = text.slice(0, maxChars);
  const last = clamped.charCodeAt(clamped.length - 1);
  // A lone high surrogate at the cut point becomes U+FFFD upstream; drop it.
  return last >= 0xd800 && last <= 0xdbff ? clamped.slice(0, -1) : clamped;
}

/**
 * Adapter for any OpenAI-compatible embedding server (local or remote),
 * including ONNX/candle sidecars. Records a distinct `id` so its vectors are
 * never mixed with the built-in deterministic embedder.
 *
 * `minCosine` defaults to the calibrated `0.5`: high enough to keep
 * high-contrast single-hop queries precise, while sparse thematic queries are
 * served by the two-stage sparse-dense fallback in `engine.ts`, which retries
 * at a lower floor only when a primary pass returns fewer than 8 dense hits.
 */
export class HttpOpenAIEmbedder implements Embedder {
  readonly id: string;
  dim: number;
  readonly minCosine: number;
  private readonly endpoint: string;
  private readonly model: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly extraHeaders: Record<string, string>;
  private readonly multimodal: boolean;
  private readonly sendDimensions: boolean;
  private readonly maxInputChars: number;
  private readonly queryInstruction?: string;
  private readonly queryPrefixEnabled: boolean;
  private readonly fetchImpl?: typeof fetch;
  /**
   * Whether this endpoint honours `dimensions` (Matryoshka truncation).
   *
   * `null` = not yet observed. A fixed-width server such as a vLLM
   * `qwen3-vl-embedding-2b` (2048-d) answers HTTP 400/422 when the field is
   * present; that rejection is remembered so every later batch skips the field
   * instead of paying a failed round-trip. Venice's Matryoshka models accept it
   * and keep their requested width.
   */
  private dimensionsAccepted: boolean | null = null;

  constructor(options: HttpEmbedderOptions) {
    if (!options.baseUrl) throw new Error("HttpOpenAIEmbedder: baseUrl required");
    if (!options.model) throw new Error("HttpOpenAIEmbedder: model required");
    this.endpoint = options.baseUrl.replace(/\/+$/u, "") + "/embeddings";
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.dim = options.dim ?? 0;
    this.minCosine = options.minCosine ?? 0.5;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.extraHeaders = options.headers ?? {};
    this.multimodal = options.multimodal ?? false;
    this.sendDimensions = options.sendDimensions ?? false;
    this.queryInstruction = options.queryInstruction;
    this.queryPrefixEnabled = options.queryPrefixEnabled ?? true;
    this.fetchImpl = options.fetch;
    this.maxInputChars =
      typeof options.maxInputChars === "number" && options.maxInputChars > 0
        ? Math.floor(options.maxInputChars)
        : DEFAULT_MAX_INPUT_CHARS;
    this.id = options.id ?? `openai-compatible:${options.model}`;
  }

  async embed(text: string, signal?: AbortSignal): Promise<Float32Array> {
    const [vector] = await this.embedBatch([text], signal);
    if (!vector) throw new Error("HttpOpenAIEmbedder: empty response");
    return vector;
  }

  async embedBatch(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    return this.requestEmbeddings(texts, texts.length, signal);
  }

  /**
   * Query embedding for asymmetric retrieval models. The query is formatted
   * with its family's instruction/prefix (qwen3, e5, bge, nomic) and then
   * embedded; documents never pass through here.
   */
  async embedQuery(query: string): Promise<Float32Array> {
    const formatted = formatQueryForEmbedder(query, this.model, {
      instruction: this.queryInstruction,
      enabled: this.queryPrefixEnabled,
    });
    return this.embed(formatted);
  }

  /**
   * Resolves the fetch implementation at call time so a test that patches
   * `globalThis.fetch` after construction still intercepts requests.
   */
  private resolveFetch(): typeof fetch {
    return this.fetchImpl ?? globalThis.fetch;
  }

  /**
   * Multimodal embedding via OpenAI/vLLM multimodal `messages` embeddings API.
   * Falls back to `text + caption` when no image data/URL is present or if a
   * text-only endpoint rejects multimodal payloads.
   */
  async embedMultimodal(input: { text?: string; media?: EvidenceMedia }): Promise<Float32Array> {
    const text = input.text ?? "";
    const media = input.media;
    const fallbackText = media?.caption ? `${text}\n${media.caption}`.trim() : text;
    const validUri =
      media?.uri && /^(https?:|data:)/i.test(media.uri) ? media.uri : undefined;
    const url = media?.dataBase64
      ? `data:${media.mimeType};base64,${media.dataBase64}`
      : validUri;
    if (!this.multimodal || !media || !url) {
      const [vector] = await this.embedBatch([fallbackText]);
      if (!vector) throw new Error("HttpOpenAIEmbedder: empty response");
      return vector;
    }
    const parts: Array<Record<string, unknown>> = [];
    const visibleText = clampInputChars(
      [text, media.caption].filter((part): part is string => Boolean(part)).join("\n"),
      this.maxInputChars,
    );
    if (visibleText.length > 0) parts.push({ type: "text", text: visibleText });
    parts.push({ type: "image_url", image_url: { url } });
    try {
      const [vector] = await this.requestPayload(
        { model: this.model, messages: [{ role: "user", content: parts }] },
        1,
      );
      if (vector) return vector;
    } catch {
      // Fallback to text + caption when an upstream endpoint only serves text embeddings.
    }
    const [vector] = await this.embedBatch([fallbackText]);
    if (!vector) throw new Error("HttpOpenAIEmbedder: empty response");
    return vector;
  }

  private async requestEmbeddings(
    texts: string[],
    expected: number,
    signal?: AbortSignal,
  ): Promise<Float32Array[]> {
    const input = texts.map((text) => clampInputChars(String(text ?? ""), this.maxInputChars));
    const body: Record<string, unknown> = { model: this.model, input };
    const sendDimensions =
      this.sendDimensions && this.dim > 0 && this.dimensionsAccepted !== false;
    if (sendDimensions) body.dimensions = this.dim;
    try {
      return await this.requestPayload(body, expected, signal);
    } catch (error) {
      if (sendDimensions && rejectsDimensionsField(error)) {
        // Fixed-width server (vLLM `qwen3-vl-embedding-2b`, older LiteLLM
        // builds): remember the rejection and retry exactly once without the
        // field. The model owns its width from here on, so a later batch never
        // repeats the failed request.
        this.dimensionsAccepted = false;
        return this.requestPayload({ model: this.model, input }, expected, signal);
      }
      throw error;
    }
  }

  private async requestPayload(
    body: Record<string, unknown>,
    expected: number,
    signal?: AbortSignal,
  ): Promise<Float32Array[]> {
    /** Caller cancellation is never swallowed into an "empty response" path. */
    const abortedError = (): Error => {
      const error = new Error("HttpOpenAIEmbedder: request aborted");
      error.name = "AbortError";
      return error;
    };
    if (signal?.aborted) throw abortedError();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    /**
     * Link the caller's signal to this request's controller so an operator
     * abort tears the socket down immediately. Listener + timer are always
     * removed in `finally`: no leaked listener survives a request.
     */
    const onCallerAbort = (): void => controller.abort();
    signal?.addEventListener("abort", onCallerAbort, { once: true });
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...this.extraHeaders,
      };
      if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
      const response = await this.resolveFetch()(this.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const bodyText = await response.text();
        const error = new Error(
          `HttpOpenAIEmbedder: HTTP ${response.status} ${bodyText}`,
        ) as HttpErrorWithBody;
        error.status = response.status;
        error.bodyText = bodyText;
        throw error;
      }
      const payload = (await response.json()) as {
        data?: Array<{ index?: number; embedding?: number[] }>;
      };
      const rows = payload.data ?? [];
      if (rows.length !== expected) {
        throw new Error(
          `HttpOpenAIEmbedder: expected ${expected} embeddings, received ${rows.length}`,
        );
      }
      const sorted = [...rows].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const vectors = sorted.map((row) => Float32Array.from(row.embedding ?? []));
      if (body.dimensions !== undefined && this.dim > 0) {
        // Matryoshka endpoint: validate the server honoured the requested width
        // and truncate defensively if it returned a wider vector.
        for (let i = 0; i < vectors.length; i += 1) {
          const vector = vectors[i] as Float32Array;
          if (vector.length < this.dim) {
            throw new Error(
              `HttpOpenAIEmbedder: requested ${this.dim}-d, received ${vector.length}-d`,
            );
          }
          if (vector.length > this.dim) vectors[i] = vector.slice(0, this.dim);
        }
      }
      for (const vector of vectors) l2Normalize(vector);
      // Without an explicit `dimensions` request the model owns its width:
      // always stamp the actual returned length so a fixed-dim server such as
      // qwen3-vl-embedding-2b (2048-d) is recorded correctly.
      const first = vectors[0];
      if (first && first.length > 0) this.dim = first.length;
      return vectors;
    } catch (error) {
      // An abort must never be turned into a "0 embeddings" retry decision by a
      // caller: rethrow it as an abort, immediately.
      if (signal?.aborted) throw abortedError();
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCallerAbort);
    }
  }
}

/** Binary quantization: 256 dims => 8 uint32s => 32 bytes. */
export function quantizeBinary(vec: Float32Array): Uint32Array {
  const words = Math.ceil(vec.length / 32);
  const out = new Uint32Array(words);
  for (let i = 0; i < vec.length; i += 1) {
    if ((vec[i] ?? 0) > 0) {
      const word = i >>> 5;
      out[word] = ((out[word] ?? 0) | (1 << (i & 31))) >>> 0;
    }
  }
  return out;
}

export function popcount32(value: number): number {
  let x = value >>> 0;
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  x = (x + (x >>> 4)) & 0x0f0f0f0f;
  return Math.imul(x, 0x01010101) >>> 24;
}

export function hammingDistance(a: Uint32Array, b: Uint32Array): number {
  const len = Math.min(a.length, b.length);
  let distance = 0;
  for (let i = 0; i < len; i += 1) {
    distance += popcount32((a[i] ?? 0) ^ (b[i] ?? 0));
  }
  return distance;
}

export function quantizeInt8(vec: Float32Array): Int8Array {
  const out = new Int8Array(vec.length);
  let maxAbs = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const abs = Math.abs(vec[i] ?? 0);
    if (abs > maxAbs) maxAbs = abs;
  }
  if (maxAbs === 0) return out;
  const scale = 127 / maxAbs;
  for (let i = 0; i < vec.length; i += 1) {
    const scaled = Math.round((vec[i] ?? 0) * scale);
    out[i] = Math.max(-127, Math.min(127, scaled));
  }
  return out;
}

export function cosineInt8(a: Int8Array, b: Int8Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

export function cosineFloat32(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

export function float32ToBytes(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength));
}

export function bytesToFloat32(bytes: Uint8Array): Float32Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

export function uint32ToBytes(words: Uint32Array): Uint8Array {
  return new Uint8Array(words.buffer.slice(words.byteOffset, words.byteOffset + words.byteLength));
}

export function bytesToUint32(bytes: Uint8Array): Uint32Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Uint32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

export function int8ToBytes(vec: Int8Array): Uint8Array {
  return new Uint8Array(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength));
}

export function bytesToInt8(bytes: Uint8Array): Int8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Int8Array(copy.buffer, 0, copy.byteLength);
}
