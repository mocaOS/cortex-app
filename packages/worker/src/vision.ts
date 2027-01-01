/**
 * Wave V1c — multimodal (vision) captioning + resumable backfill.
 *
 * A document's meaning often lives in its images: an architecture diagram, a
 * screenshot of a workflow, a chart, a table render. Text-only extraction can
 * never cite them, so recall silently loses exactly the evidence a reader
 * needs. This module turns a local verified raster image into *governed*
 * evidence:
 *
 *  1. **Strict caption contract** (`VisionCaptionPayload`). The model returns
 *     one JSON object: a title, the verbatim `visible_text`, a semantic
 *     `description`, grounded `entities`/`relations` and a `confidence`.
 *     `VISION_PROMPT_HASH` (SHA-256 of the system prompt) is a stable cache-key
 *     component: changing the prompt re-opens every image instead of silently
 *     reusing captions the new prompt would never produce.
 *  2. **SSRF-safe multimodal transport** (`OpenAICompatibleVisionClient`). The
 *     only URL the client ever builds is `data:<raster>;base64,<bytes>` from
 *     local verified raster MIME types (`image/png`, `image/jpeg`,
 *     `image/webp`, `image/gif`). An `image/svg+xml`, an `http://` reference or
 *     a caller-supplied `data:` URI is rejected *before* a socket is opened, so
 *     a poisoned image row can never make the worker fetch an attacker URL.
 *     Request shape, polite HTTP 429 backoff, abort semantics and JSON
 *     extraction are the same conventions `llm.ts` already established
 *     (`isVeniceEndpointUrl`, `resolveRateLimitWaitMs`,
 *     `MAX_RATE_LIMIT_RETRIES`, `CompilerLlmError`, fenced-JSON tolerance).
 *  3. **Citable Markdown** (`formatVisionEvidenceMarkdown`). The derived
 *     evidence is plain Markdown — `# title`, `> Source:`, `## Description`,
 *     `## Visible Text` verbatim, plus a structured entities/relations
 *     summary — so FTS5, dense embeddings, Auto-KG and verbatim quote-verified
 *     `assertBelief()` all work on image evidence exactly as on text evidence.
 *  4. **Resumable, idempotent backfill** (`VisionBackfillWorker`). Pending
 *     images are captioned under a bounded concurrency pool; a
 *     `(image_sha256, model_id, prompt_hash)` cache means a byte-identical
 *     image is never paid for twice, one poisoned image never drops its
 *     neighbours, `vision.unsupported` stops the run cleanly, and every
 *     derived record is linked `strict` to its parent document evidence so
 *     forgetting the parent atomically retracts and crypto-shreds the image
 *     evidence.
 *
 * The worker touches the graph only through the two ports declared here
 * (`VisionStorePort`, `VisionEnginePort`). Both mirror V1b's `VisionStore`
 * methods and `CortexEngine`'s `recordEvidence`/`linkEvidenceDerivation`
 * (`EdgeStrength`)/`assertBelief` signatures member-for-member, so wiring is an
 * identity assignment rather than an adapter.
 */

import {
  sha256Hex,
  type BeliefInput,
  type EvidenceInput,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  CompilerLlmError,
  MAX_RATE_LIMIT_RETRIES,
  estimateTokenCount,
  isVeniceEndpointUrl,
  resolveRateLimitWaitMs,
  stripThinkingBlocks,
  type CompilerFetch,
  type CompilerLlmUsage,
} from "./llm.ts";
import {
  JPEG_RESCUE_CODEC,
  JPEG_RESCUE_TRANSFORM,
  rescueJpegToPng,
  type JpegRescueResult,
} from "./jpeg-rescue.ts";

/* ------------------------------------------------------------------ contract */

/**
 * Bumping the caption contract re-opens every cached caption: the version is
 * exported so a store can persist it next to `prompt_hash` and migrators can
 * tell "old prompt" from "different model".
 */
export const VISION_CAPTION_PROMPT_VERSION = "cortex/vision-caption@1";

/** Raster types the transport is allowed to inline as a `data:` URL. */
export const VISION_RASTER_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type VisionRasterMimeType = (typeof VISION_RASTER_MIME_TYPES)[number];

/** One entity the image grounds. */
export interface VisionCaptionEntity {
  name: string;
  type: string;
}

/** One relation between two entities the image grounds. */
export interface VisionCaptionRelation {
  from: string;
  type: string;
  to: string;
}

/** The only shape the caption model is allowed to answer with. */
export interface VisionCaptionPayload {
  title: string;
  visible_text: string;
  description: string;
  entities: VisionCaptionEntity[];
  relations: VisionCaptionRelation[];
  confidence: number;
}

/**
 * The caption system prompt. Byte-stable: `VISION_PROMPT_HASH` is its SHA-256,
 * so any edit — even whitespace — opens a new cache generation.
 */
export const VISION_CAPTION_SYSTEM_PROMPT = [
  "You caption images extracted from documents. Your caption becomes verbatim-citable",
  "evidence in a governed knowledge graph, so every word must be defensible.",
  "",
  "Answer with ONE JSON object and nothing else:",
  '{ "title": string, "visible_text": string, "description": string, ' +
    '"entities": [{ "name": string, "type": string }], ' +
    '"relations": [{ "from": string, "type": string, "to": string }], "confidence": number }',
  "",
  "Rules:",
  "1. visible_text: transcribe ONLY text that is clearly legible, verbatim, line by line.",
  "   Never invent, correct, translate, expand or complete a label, number, code or name.",
  "2. description: describe the semantic content — the workflow, architecture, data series,",
  "   chart axes, table columns, legend meaning or UI state the image conveys, and what it",
  "   says about the parent document. Never describe decorative pixels, colours or layout.",
  "3. entities: the concrete entities the image grounds (systems, products, actors, metrics,",
  "   identifiers). `type` is a short lower-case category such as system, actor, metric.",
  "4. relations: only relations whose `from` and `to` are entities listed above and whose",
  "   evidence is visible. `type` is a short lower-case verb phrase such as calls, reads_from.",
  "5. confidence: a number between 0 and 1 for how much of the image you could actually read",
  "   and ground. Be conservative; never guess.",
  '6. Decorative, blank, logo-only, spacer, divider or unreadable noise: return ' +
    '{"title":"","visible_text":"","description":"","entities":[],"relations":[],"confidence":0}',
  "7. No markdown fences, no commentary, no explanation outside the JSON object.",
].join("\n");

/** SHA-256 of {@link VISION_CAPTION_SYSTEM_PROMPT}: the prompt half of the cache key. */
export const VISION_PROMPT_HASH = sha256Hex(VISION_CAPTION_SYSTEM_PROMPT);

/** Wave V2 — transform version recorded on rescued derived evidence. */
export const VISION_RESCUE_TRANSFORM = JPEG_RESCUE_TRANSFORM;

/** Wave V2.1.3 — distinct cache transform for a partial (truncated) rescue. */
export const VISION_RESCUE_PARTIAL_TRANSFORM = "jpeg_to_png_partial_v1" as const;

/** Wave V2 — codec version recorded on rescued derived evidence. */
export const VISION_RESCUE_CODEC = JPEG_RESCUE_CODEC;

/**
 * Deterministic cache namespace for a rescued JPEG caption: a distinct
 * `prompt_hash` so a rescued (PNG-retried) caption never collides with the
 * original JPEG caption attempt, while replaying it costs zero provider calls.
 * Partial rescues use {@link VISION_RESCUE_PARTIAL_TRANSFORM} so a partial
 * rescue is never confused with a full rescue.
 */
export function rescuePromptHash(
  basePromptHash: string,
  transform: string = VISION_RESCUE_TRANSFORM,
): string {
  return sha256Hex(`${basePromptHash}:rescue:${transform}:${VISION_RESCUE_CODEC}`);
}

/** Letting a decorative image into the graph is worse than skipping a caption. */
export const VISION_DEFAULT_LOW_SIGNAL_CONFIDENCE_THRESHOLD = 0.15;

/** Default per-image endpoint timeout. */
export const VISION_DEFAULT_TIMEOUT_MS = 60_000;

/** Default parallel caption calls per run. */
export const VISION_DEFAULT_CONCURRENCY = 4;

/** A run never fans out wider than this, whatever the caller passes. */
export const VISION_MAX_CONCURRENCY = 32;

/**
 * `sourceClass` for derived image evidence. `EvidenceInput.sourceClass` is a
 * plain `string` in `packages/core/src/types.ts` (there is no `SourceClass`
 * union — `SOURCE_CLASSES` in `packages/mcp` is an advisory Zod enum), so this
 * is a semantic choice: an agent wrote the caption, the parent document keeps
 * its own class and the strict derivation link is what carries provenance.
 */
export const VISION_EVIDENCE_SOURCE_CLASS = "agent_artifact";

/** Query-independent default output budget for one caption. */
export const VISION_DEFAULT_MAX_TOKENS = 2_048;

/** Relations asserted as grounded beliefs per image (a hub cannot flood a run). */
export const MAX_VISION_RELATION_BELIEFS = 8;

/** Entities/relations kept per caption; the model cannot bloat evidence. */
const MAX_VISION_ENTITIES = 64;
const MAX_VISION_RELATIONS = 64;

/* ---------------------------------------------------------------- image input */

/** One local, verified raster image about to be inlined. */
export interface VisionImageInput {
  /** Base64 bytes with NO `data:` prefix and no external URL. */
  dataBase64: string;
  /** Must be one of {@link VISION_RASTER_MIME_TYPES}; SVG is rejected. */
  mimeType: string;
  /** Content address of the bytes, when the store already verified it. */
  imageSha256?: string;
}

/** Deterministic, non-secret context used to build the caption user prompt. */
export interface VisionCaptionPromptMeta {
  parentSourceUri?: string;
  pageNumber?: number;
  mediaName?: string;
}

/** Alias used by the prose-salvage helper. */
export type VisionCaptionMeta = VisionCaptionPromptMeta;

/** Per-call options; every field is optional and trailing. */
export interface VisionCaptionRequestOptions {
  signal?: AbortSignal;
  maxTokens?: number;
  meta?: VisionCaptionPromptMeta;
  /** Override for one call; the cache key always uses {@link VisionLlmClient.promptHash}. */
  systemPrompt?: string;
}

export interface VisionCaptionCompletion {
  payload: VisionCaptionPayload;
  usage: CompilerLlmUsage;
  /** True when descriptive prose was salvaged after JSON attempts failed. */
  salvagedFromProse?: boolean;
  /** True when a truncated JSON object was salvaged after JSON attempts failed. */
  salvagedFromTruncatedJson?: boolean;
  /** Number of bounded strict-JSON retries used for this caption. */
  formatRetries?: number;
}

/**
 * The only vision capability the backfill worker needs: caption one local
 * raster image and report token usage honestly.
 */
export interface VisionLlmClient {
  readonly model: string;
  /** Stable, non-secret endpoint identity recorded on derived beliefs. */
  readonly endpointLabel?: string;
  /** SHA-256 of the exact system prompt; the prompt component of the cache key. */
  readonly promptHash?: string;
  captionImage(
    image: VisionImageInput,
    options?: VisionCaptionRequestOptions,
  ): Promise<VisionCaptionCompletion>;
}

/* ------------------------------------------------------------- SSRF guard */

/** Lower-cases a MIME type and drops parameters; `undefined` when not raster. */
export function normalizeVisionMimeType(mimeType: string): VisionRasterMimeType | undefined {
  if (typeof mimeType !== "string") return undefined;
  const base = (mimeType.split(";")[0] ?? "").trim().toLowerCase();
  return (VISION_RASTER_MIME_TYPES as readonly string[]).includes(base)
    ? (base as VisionRasterMimeType)
    : undefined;
}

/** True when `mimeType` is an allowed local raster type. */
export function isAllowedVisionRasterMime(mimeType: string): boolean {
  return normalizeVisionMimeType(mimeType) !== undefined;
}

/**
 * Base64 body of the inlined image: whitespace removed, no `data:` prefix, no
 * URL scheme. Returns `undefined` when the value is not local base64.
 */
export function normalizeVisionBase64(dataBase64: string): string | undefined {
  if (typeof dataBase64 !== "string") return undefined;
  const trimmed = dataBase64.trim();
  if (trimmed.length === 0) return undefined;
  // An external reference (`http://`, `https://`, `file://`, …) or a
  // caller-built `data:` URI must never reach the request.
  if (/^data:/i.test(trimmed) || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return undefined;
  const compact = trimmed.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return undefined;
  if (compact.length % 4 === 1) return undefined;
  return compact;
}

/**
 * SSRF guard: throws `CompilerLlmError("vision.invalid_image")` unless the
 * image is a local base64 raster. Runs before any request is built, so a bad
 * row costs zero sockets.
 */
export function assertLocalVisionImage(image: VisionImageInput): VisionRasterMimeType {
  if (!image || typeof image !== "object") {
    throw new CompilerLlmError("vision.invalid_image", "an image input is required");
  }
  const mimeType = normalizeVisionMimeType(image.mimeType);
  if (mimeType === undefined) {
    throw new CompilerLlmError(
      "vision.invalid_image",
      `mime type "${String(image.mimeType)}" is not a local raster image type`,
      { allowedMimeTypes: [...VISION_RASTER_MIME_TYPES] },
    );
  }
  const dataBase64 = normalizeVisionBase64(image.dataBase64);
  if (dataBase64 === undefined) {
    throw new CompilerLlmError(
      "vision.invalid_image",
      "image bytes must be local base64, never an external URL or data: URI",
      { reference: String(image.dataBase64 ?? "").slice(0, 96) },
    );
  }
  return mimeType;
}

/** The ONE URL shape the client may send: `data:<raster>;base64,<local bytes>`. */
export function buildVisionImageDataUrl(image: VisionImageInput): string {
  const mimeType = assertLocalVisionImage(image);
  const dataBase64 = normalizeVisionBase64(image.dataBase64) ?? "";
  return `data:${mimeType};base64,${dataBase64}`;
}

/* -------------------------------------------------------------- prompt build */

/** Deterministic caption user prompt; only non-secret document context. */
export function buildVisionCaptionUserPrompt(meta: VisionCaptionPromptMeta = {}): string {
  const lines = ["Caption the attached image for verbatim-citable document evidence."];
  const ready = typeof meta.mediaName === "string" ? meta.mediaName.trim() : "";
  if (ready.length > 0) lines.push(`Media name: ${ready}`);
  const source = typeof meta.parentSourceUri === "string" ? meta.parentSourceUri.trim() : "";
  if (source.length > 0) lines.push(`Parent document: ${source}`);
  if (typeof meta.pageNumber === "number" && Number.isFinite(meta.pageNumber)) {
    lines.push(`Page: ${Math.trunc(meta.pageNumber)}`);
  }
  lines.push("Return ONLY the JSON object described in the system prompt.");
  return lines.join("\n");
}

/* --------------------------------------------------------------- payload parse */

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Collapses newlines/whitespace and bounds one inline Markdown fragment. */
function cleanInline(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/gu, " ").trim().slice(0, maxLength);
}

/** Keeps verbatim line structure, trailing whitespace and control noise removed. */
function cleanVerbatim(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/u, ""))
    .join("\n")
    .trim()
    .slice(0, maxLength);
}

function normalizeVisionEntities(value: unknown): VisionCaptionEntity[] {
  if (!Array.isArray(value)) return [];
  const entities: VisionCaptionEntity[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const record = asRecord(entry);
    if (!record) continue;
    const name = cleanInline(record.name, 200);
    if (name.length === 0) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entities.push({ name, type: cleanInline(record.type, 64) });
    if (entities.length >= MAX_VISION_ENTITIES) break;
  }
  return entities;
}

function normalizeVisionRelations(value: unknown): VisionCaptionRelation[] {
  if (!Array.isArray(value)) return [];
  const relations: VisionCaptionRelation[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const record = asRecord(entry);
    if (!record) continue;
    const from = cleanInline(record.from, 200);
    const to = cleanInline(record.to, 200);
    const type = cleanInline(record.type, 96);
    if (from.length === 0 || type.length === 0 || to.length === 0) continue;
    const key = `${from.toLowerCase()}\u0000${type.toLowerCase()}\u0000${to.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    relations.push({ from, type, to });
    if (relations.length >= MAX_VISION_RELATIONS) break;
  }
  return relations;
}

function clampConfidence(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * Validates and normalizes one model answer onto {@link VisionCaptionPayload}.
 *
 * Tolerant by design: a missing array is empty, a junk members is dropped, a
 * `confidence` of `3.7` is clamped to `1`. A non-object answer is a transport
 * failure, not a valid "empty" caption.
 */
export function parseVisionCaptionPayload(value: unknown): VisionCaptionPayload {
  const record = asRecord(value);
  if (!record) {
    throw new CompilerLlmError(
      "vision.invalid_payload",
      "caption response was not a JSON object",
      { preview: JSON.stringify(value)?.slice(0, 240) ?? "" },
    );
  }
  return {
    title: cleanInline(record.title, 200),
    visible_text: cleanVerbatim(record.visible_text, 8_000),
    description: cleanVerbatim(record.description, 4_000),
    entities: normalizeVisionEntities(record.entities),
    relations: normalizeVisionRelations(record.relations),
    confidence: clampConfidence(record.confidence),
  };
}

/** Removes Markdown code fences, keeping their inner text. */
function stripMarkdownCodeFences(text: string): string {
  let out = text;
  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  let replaced = false;
  while ((match = fenced.exec(text)) !== null) {
    if (typeof match[1] === "string") {
      out = out.replace(match[0], match[1]);
      replaced = true;
      break;
    }
  }
  if (!replaced) {
    const trimmed = out.trim();
    // Also strip a leading UNCLOSED opening fence: a response truncated at
    // max_tokens never emits the closing ```.
    const withoutFence = trimmed.replace(/^```(?:json)?[^\S\r\n]*\r?\n?/iu, "");
    if (withoutFence !== trimmed) {
      out = withoutFence.replace(/```$/u, "");
    } else if (/^```/.test(trimmed)) {
      out = trimmed.replace(/^```(?:json|JSON)?\s*/u, "").replace(/```$/u, "");
    }
  }
  return out.trim();
}

function tryParseJsonText(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * Repairs raw unescaped newlines / carriage returns / tabs *inside* double-quoted
 * JSON string literals, leaving structural whitespace between tokens untouched.
 * A linear state machine: it never mutates commas, braces, or indentation
 * outside a string and never trips on `\"` escapes.
 */
export function escapeRawNewlinesInJsonStrings(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  let out = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index] as string;
    if (!inString) {
      out += char;
      if (char === '"') inString = true;
      continue;
    }
    if (escaped) {
      out += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      out += char;
      escaped = true;
      continue;
    }
    if (char === '"') {
      out += char;
      inString = false;
      continue;
    }
    if (char === "\n") {
      out += "\\n";
      continue;
    }
    if (char === "\r") {
      out += "\\r";
      continue;
    }
    if (char === "\t") {
      out += "\\t";
      continue;
    }
    out += char;
  }
  return out;
}

function tryParseVisionJsonCandidate(
  candidate: string,
): { ok: true; value: unknown } | { ok: false } {
  const direct = tryParseJsonText(candidate);
  if (direct.ok) return direct;
  const noTrailingCommas = stripTrailingCommasJson(candidate);
  const fixedCommas = tryParseJsonText(noTrailingCommas);
  if (fixedCommas.ok) return fixedCommas;
  const escaped = escapeRawNewlinesInJsonStrings(candidate);
  if (escaped !== candidate) {
    const parsedEscaped = tryParseJsonText(escaped);
    if (parsedEscaped.ok) return parsedEscaped;
    const parsedEscapedCommas = tryParseJsonText(stripTrailingCommasJson(escaped));
    if (parsedEscapedCommas.ok) return parsedEscapedCommas;
  }
  if (escaped !== noTrailingCommas) {
    const parsedNoCommasEscaped = tryParseJsonText(
      escapeRawNewlinesInJsonStrings(noTrailingCommas),
    );
    if (parsedNoCommasEscaped.ok) return parsedNoCommasEscaped;
  }
  return { ok: false };
}

/** Removes trailing commas before `}` / `]` outside JSON strings. */
function stripTrailingCommasJson(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (inString) {
      out += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === ",") {
      let next = index + 1;
      while (next < text.length && /\s/u.test(text[next] as string)) next += 1;
      const following = text[next];
      if (following === "}" || following === "]") continue;
    }
    out += char;
  }
  return out;
}

/**
 * Scans for balanced `{...}` / `[...]` spans while respecting JSON string
 * literals and `\"` escapes. Never trips on a `}` embedded in a string and
 * never naively slices from the first `{` to the last `}`.
 */
function extractBalancedJsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  for (let start = 0; start < text.length; start += 1) {
    const first = text[start];
    if (first !== "{" && first !== "[") continue;
    const stack: string[] = [];
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index] as string;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === '"') {
          inString = false;
        }
        continue;
      }
      if (char === '"') {
        inString = true;
        continue;
      }
      if (char === "{" || char === "[") {
        stack.push(char === "{" ? "}" : "]");
        continue;
      }
      if (char === "}" || char === "]") {
        const expected = stack[stack.length - 1];
        if (expected !== char) {
          stack.length = 0;
          break;
        }
        stack.pop();
        if (stack.length === 0) {
          candidates.push(text.slice(start, index + 1));
          break;
        }
      }
    }
  }
  return candidates;
}

/** Unwraps a 1-element array wrapping one plain object. */
function unwrapSingleObjectArray(value: unknown): unknown {
  if (Array.isArray(value) && value.length === 1) {
    const first = value[0];
    if (first !== null && typeof first === "object" && !Array.isArray(first)) return first;
  }
  return value;
}

/**
 * Robust JSON extraction for vision caption answers.
 *
 * Strips `<think>` blocks and markdown fences, tries a direct parse, then
 * balanced `{...}` / `[...]` scan (string- and escape-aware) with trailing
 * commas fixed. A 1-element array `[{...}]` is unwrapped to its object.
 * Throws `CompilerLlmError("vision.invalid_payload")` when nothing parses.
 */
export function extractJsonFromText(raw: string): unknown {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new CompilerLlmError("vision.invalid_payload", "caption response was empty", {
      preview: "",
    });
  }
  const base = stripThinkingBlocks(raw).trim();
  const strippedFences = stripMarkdownCodeFences(base);
  const seen = new Set<string>();
  const directCandidates: string[] = [];
  const addDirect = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      directCandidates.push(trimmed);
    }
  };
  addDirect(base);
  addDirect(strippedFences);
  const fencePattern = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fencePattern.exec(base)) !== null) {
    if (typeof fenceMatch[1] === "string") addDirect(fenceMatch[1]);
  }
  for (const candidate of directCandidates) {
    const parsed = tryParseVisionJsonCandidate(candidate);
    if (parsed.ok) return unwrapSingleObjectArray(parsed.value);
  }

  const balanced: string[] = [];
  const seenBalanced = new Set<string>();
  for (const source of [base, strippedFences]) {
    /**
     * A truncated top-level JSON object (cut off mid-string/mid-array) still
     * contains balanced fragments such as a complete `entities` array or one
     * `{name,type}` entity. Those nested fragments must not be mistaken for
     * the caption object; leave the response to truncated-JSON salvage. Find
     * the outermost container even when preceded by prose or a code fence.
     */
    const firstContainer = source.search(/[{\[]/u);
    if (
      firstContainer >= 0 &&
      hasUnclosedTopLevelContainer(source.slice(firstContainer))
    ) {
      continue;
    }
    for (const candidate of extractBalancedJsonCandidates(source)) {
      if (!seenBalanced.has(candidate)) {
        seenBalanced.add(candidate);
        balanced.push(candidate);
      }
    }
  }
  balanced.sort((left, right) => right.length - left.length);
  for (const candidate of balanced) {
    const parsed = tryParseVisionJsonCandidate(candidate);
    if (parsed.ok) return unwrapSingleObjectArray(parsed.value);
  }

  throw new CompilerLlmError("vision.invalid_payload", "caption response was not a JSON object", {
    preview: base.slice(0, 240),
  });
}

/* ------------------------------------------------ truncated-JSON salvage */

interface ScannedJsonStringToken {
  body: string;
  /** Index of the closing quote, or `text.length` when the string is truncated. */
  end: number;
  closed: boolean;
}

/**
 * True when `text` begins with `{` or `[` and that outermost container is not
 * closed before EOF (the response was truncated).
 */
function hasUnclosedTopLevelContainer(text: string): boolean {
  if (text.length === 0) return false;
  const first = text[0];
  if (first !== "{" && first !== "[") return false;
  return !scanJsonContainer(text, 0).closed;
}

/** Linear, escape-aware scan of one JSON string token starting at `start` (`"`). */
function scanJsonStringToken(text: string, start: number): ScannedJsonStringToken {
  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index] as string;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      return { body: text.slice(start + 1, index), end: index, closed: true };
    }
  }
  return { body: text.slice(start + 1), end: text.length, closed: false };
}

/** Decodes one JSON string body safely, tolerating truncated escapes. */
function decodeJsonStringSafely(body: string): string {
  let out = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] as string;
    if (char !== "\\") {
      out += char;
      continue;
    }
    if (index + 1 >= body.length) break;
    const next = body[index + 1] as string;
    switch (next) {
      case '"':
        out += '"';
        index += 1;
        break;
      case "\\":
        out += "\\";
        index += 1;
        break;
      case "/":
        out += "/";
        index += 1;
        break;
      case "b":
        out += "\b";
        index += 1;
        break;
      case "f":
        out += "\f";
        index += 1;
        break;
      case "n":
        out += "\n";
        index += 1;
        break;
      case "r":
        out += "\r";
        index += 1;
        break;
      case "t":
        out += "\t";
        index += 1;
        break;
      case "u": {
        const hex = body.slice(index + 2, index + 6);
        if (/^[0-9a-fA-F]{4}$/u.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          index += 5;
        } else {
          out += next;
          index += 1;
        }
        break;
      }
      default:
        out += next;
        index += 1;
        break;
    }
  }
  return out;
}

/** Finds the matching end of a `{...}` / `[...]` container, string-aware. */
function scanJsonContainer(
  text: string,
  start: number,
): { end: number; closed: boolean } {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index] as string;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{" || char === "[") {
      stack.push(char === "{" ? "}" : "]");
      continue;
    }
    if (char === "}" || char === "]") {
      const expected = stack[stack.length - 1];
      if (expected !== char) {
        return { end: text.length, closed: false };
      }
      stack.pop();
      if (stack.length === 0) return { end: index + 1, closed: true };
    }
  }
  return { end: text.length, closed: false };
}

interface ScannedVisionObjectFields {
  strings: Map<string, string>;
  numbers: Map<string, number>;
  arrays: Map<string, string>;
}

/**
 * Linear, string-aware field scanner for a (possibly truncated) JSON object.
 * Reads complete `"key": "value"` pairs and a final truncated
 * `"key": "partial...` value cut off at EOF without requiring a closing brace.
 */
function scanVisionObjectFields(raw: string): ScannedVisionObjectFields {
  const result: ScannedVisionObjectFields = {
    strings: new Map(),
    numbers: new Map(),
    arrays: new Map(),
  };
  const start = raw.indexOf("{");
  if (start < 0) return result;
  const numberPattern = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  let index = start + 1;
  while (index < raw.length) {
    while (index < raw.length && /[\s,]/u.test(raw[index] as string)) index += 1;
    if (index >= raw.length) break;
    const char = raw[index] as string;
    if (char === "}") break;
    if (char !== '"') {
      index += 1;
      continue;
    }
    const keyToken = scanJsonStringToken(raw, index);
    if (!keyToken.closed) break;
    const key = decodeJsonStringSafely(keyToken.body);
    index = keyToken.end + 1;
    while (index < raw.length && /\s/u.test(raw[index] as string)) index += 1;
    if (index >= raw.length) break;
    if (raw[index] !== ":") continue;
    index += 1;
    while (index < raw.length && /\s/u.test(raw[index] as string)) index += 1;
    if (index >= raw.length) break;
    const valueStart = raw[index] as string;
    if (valueStart === '"') {
      const token = scanJsonStringToken(raw, index);
      const value = decodeJsonStringSafely(token.body);
      if (!result.strings.has(key)) result.strings.set(key, value);
      index = token.end + 1;
      if (!token.closed) break;
      continue;
    }
    if (valueStart === "{" || valueStart === "[") {
      const container = scanJsonContainer(raw, index);
      if (valueStart === "[" && !result.arrays.has(key)) {
        result.arrays.set(key, raw.slice(index, container.end));
      }
      index = container.end;
      continue;
    }
    if (valueStart === "-" || (valueStart >= "0" && valueStart <= "9")) {
      numberPattern.lastIndex = index;
      const match = numberPattern.exec(raw);
      if (match !== null && match.index === index && match[0].length > 0) {
        const value = Number(match[0]);
        if (Number.isFinite(value) && !result.numbers.has(key)) {
          result.numbers.set(key, value);
        }
        index += match[0].length;
        continue;
      }
    }
    while (index < raw.length && !/[\s,}\]]/u.test(raw[index] as string)) index += 1;
  }
  return result;
}

/** Extracts only COMPLETE `{...}` objects from an array slice (stops at EOF). */
function extractCompleteVisionObjects(arrayRaw: string): string[] {
  const objects: string[] = [];
  let index = 0;
  while (index < arrayRaw.length) {
    const char = arrayRaw[index] as string;
    if (char === '"') {
      const token = scanJsonStringToken(arrayRaw, index);
      index = token.closed ? token.end + 1 : arrayRaw.length;
      continue;
    }
    if (char === "{") {
      const container = scanJsonContainer(arrayRaw, index);
      if (!container.closed) break;
      objects.push(arrayRaw.slice(index, container.end));
      index = container.end;
      continue;
    }
    index += 1;
  }
  return objects;
}

function extractVisionObjectsFromArray(arrayRaw: string | undefined): Array<Record<string, unknown>> {
  if (typeof arrayRaw !== "string") return [];
  const records: Array<Record<string, unknown>> = [];
  for (const objectText of extractCompleteVisionObjects(arrayRaw)) {
    let record: Record<string, unknown> | undefined;
    const repaired = escapeRawNewlinesInJsonStrings(objectText);
    for (const candidate of [objectText, repaired, stripTrailingCommasJson(repaired)]) {
      const parsed = tryParseJsonText(candidate);
      if (parsed.ok) {
        record = asRecord(parsed.value);
        if (record !== undefined) break;
      }
    }
    if (record === undefined) {
      const fields = scanVisionObjectFields(objectText);
      if (fields.strings.size > 0) {
        record = {};
        for (const [key, value] of fields.strings) record[key] = value;
      }
    }
    if (record !== undefined) records.push(record);
  }
  return records;
}

/**
 * Salvages a caption from a truncated or malformed JSON object (e.g. a dense
 * screenshot response cut off at `max_tokens` mid-string or mid-array).
 *
 * Recovers `title`, `visible_text`, `description`, any complete
 * `entities`/`relations` objects and `confidence` (clamped, default `0.5`),
 * returning `undefined` unless at least one of `description.length >= 10`,
 * `visible_text.length >= 10` or `title.length >= 4` was recovered.
 */
export function salvageTruncatedVisionJson(
  raw: string,
  meta?: VisionCaptionMeta,
): VisionCaptionPayload | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  const stripped = stripMarkdownCodeFences(stripThinkingBlocks(raw)).trim();
  if (!stripped.includes("{")) return undefined;
  const fields = scanVisionObjectFields(stripped);
  const title = cleanInline(fields.strings.get("title"), 200);
  const visibleText = cleanVerbatim(fields.strings.get("visible_text"), 8_000);
  const description = cleanVerbatim(fields.strings.get("description"), 4_000);
  if (!(description.length >= 10 || visibleText.length >= 10 || title.length >= 4)) {
    return undefined;
  }
  const entities = normalizeVisionEntities(
    extractVisionObjectsFromArray(fields.arrays.get("entities")),
  );
  const relations = normalizeVisionRelations(
    extractVisionObjectsFromArray(fields.arrays.get("relations")),
  );
  const confidenceRaw = fields.numbers.get("confidence");
  const confidence =
    typeof confidenceRaw === "number" && Number.isFinite(confidenceRaw)
      ? Math.min(1, Math.max(0, confidenceRaw))
      : 0.5;
  const resolvedTitle =
    title.length > 0
      ? title
      : deriveSalvageTitle(description.length > 0 ? description : visibleText, meta);
  return {
    title: resolvedTitle,
    visible_text: visibleText,
    description,
    entities,
    relations,
    confidence,
  };
}

/** Rough richness score used to pick the best truncated-JSON salvage across attempts. */
function visionPayloadRichness(payload: VisionCaptionPayload): number {
  return (
    payload.title.length +
    payload.visible_text.length +
    payload.description.length +
    25 * (payload.entities.length + payload.relations.length)
  );
}

const VISION_PROSE_REFUSAL_PATTERNS: readonly RegExp[] = [
  /\b(?:sorry|apologies)\b[^.!?\n]{0,80}\b(?:can(?:'t|not|\s+not)|unable|not\s+able)\b/i,
  /\b(?:i|we)\s+(?:can(?:'t|not|\s+not)|am\s+unable|are\s+unable|am\s+not\s+able|are\s+not\s+able)\b[^.!?\n]{0,80}\b(?:image|images|picture|photo|view|see|process|access|read)\b/i,
  /\b(?:unable|not\s+able)\s+to\s+(?:view|see|process|access|read)\s+(?:the\s+|this\s+)?(?:image|images|picture|photo)\b/i,
  /\bno\s+(?:image|picture|photo)\s+(?:was\s+|is\s+)?(?:provided|attached|found|included)\b/i,
  /\bas an ai\b/i,
  /\b(?:error|failed)\s*:\s*/i,
];

function looksLikeJsonFragment(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (/^[[\]{}]/u.test(trimmed)) return true;
  if (/^"[^"\n]{1,64}"\s*:/u.test(trimmed)) return true;
  return false;
}

function deriveSalvageTitle(text: string, meta?: VisionCaptionMeta): string {
  const firstLine =
    text
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? text;
  const cleaned = firstLine.replace(/^#+\s*/u, "").replace(/^[-*]\s+/u, "").trim();
  const firstSentence = cleaned.split(/(?<=[.!?])\s+/u)[0]?.trim() ?? cleaned;
  const title = cleanInline(firstSentence.replace(/[.!?]+$/u, ""), 200);
  if (title.length > 0) return title;
  const mediaName = typeof meta?.mediaName === "string" ? meta.mediaName.trim() : "";
  if (mediaName.length > 0) return `Image: ${mediaName}`;
  const source = typeof meta?.parentSourceUri === "string" ? meta.parentSourceUri.trim() : "";
  if (source.length > 0) return `Image from ${source}`;
  return "Captioned image";
}

/**
 * Salvages readable descriptive prose when a model refuses to answer with
 * JSON even after the strict retry. Returns `undefined` for empty text, short
 * stubs, refusals/error messages or JSON syntax fragments so the caller still
 * throws `vision.invalid_payload` for genuinely unusable answers.
 */
export function salvageVisionCaptionFromProse(
  content: string,
  meta?: VisionCaptionMeta,
): VisionCaptionPayload | undefined {
  if (typeof content !== "string") return undefined;
  const stripped = stripMarkdownCodeFences(stripThinkingBlocks(content)).trim();
  if (stripped.length < 30) return undefined;
  if (looksLikeJsonFragment(stripped)) return undefined;
  if (VISION_PROSE_REFUSAL_PATTERNS.some((pattern) => pattern.test(stripped))) return undefined;
  return {
    title: deriveSalvageTitle(stripped, meta),
    visible_text: "",
    description: stripped.slice(0, 4_000),
    entities: [],
    relations: [],
    confidence: 0.5,
  };
}

/**
 * True when a caption carries no usable signal: unreadable, decorative or
 * blank. Requires all three gates so a low-confidence but legible image still
 * becomes evidence.
 */
export function isLowSignalVisionPayload(
  payload: VisionCaptionPayload,
  lowSignalConfidenceThreshold = VISION_DEFAULT_LOW_SIGNAL_CONFIDENCE_THRESHOLD,
): boolean {
  const threshold =
    typeof lowSignalConfidenceThreshold === "number" &&
    Number.isFinite(lowSignalConfidenceThreshold)
      ? Math.min(1, Math.max(0, lowSignalConfidenceThreshold))
      : VISION_DEFAULT_LOW_SIGNAL_CONFIDENCE_THRESHOLD;
  return (
    payload.confidence < threshold &&
    payload.visible_text.trim().length === 0 &&
    payload.description.trim().length < 20
  );
}

/* --------------------------------------------------------------- transport */

export interface OpenAICompatibleVisionClientOptions {
  /** Base URL, e.g. `http://localhost:11434/v1` or `https://api.venice.ai/api/v1`. */
  baseUrl: string;
  model: string;
  /** Bearer token. Omit for local endpoints that need no auth. */
  apiKey?: string;
  /** Override the endpoint identity recorded on derived beliefs (never secrets). */
  endpointLabel?: string;
  /** Per-image timeout. Default {@link VISION_DEFAULT_TIMEOUT_MS}. */
  timeoutMs?: number;
  temperature?: number;
  /** Injectable fetch for tests and custom dispatchers. */
  fetch?: CompilerFetch;
  headers?: Record<string, string>;
  /**
   * Ask a hybrid-reasoning model to skip its thinking phase. Venice answers
   * HTTP 400 to `chat_template_kwargs` and gets `reasoning_effort: "none"`
   * instead (see {@link isVeniceEndpointUrl}); one fallback retry remembers a
   * rejection. Default `true`.
   */
  disableThinking?: boolean;
  /** Upper bound for one polite HTTP 429 wait. Default 15_000 ms. */
  maxRateLimitWaitMs?: number;
  /** Default `max_tokens` for one caption. Default {@link VISION_DEFAULT_MAX_TOKENS}. */
  maxTokens?: number;
  /** Override the caption system prompt (the cache key re-hashes it). */
  systemPrompt?: string;
  /**
   * Bounded strict-JSON retries when an HTTP 200 answer is not parseable as a
   * caption object. Default `1`; `0` disables the retry.
   */
  maxFormatRetries?: number;
}

/** Strict reminder appended to the user prompt on the one-shot JSON retry. */
export const VISION_STRICT_JSON_RETRY_REMINDER =
  "Your previous response was not a valid JSON object. Return ONLY a single valid JSON object with keys title, visible_text, description, entities, relations, confidence — no markdown fences, no commentary. Keep visible_text under 1500 characters and entities/relations under 12 items so the JSON object completes cleanly.";

/** Abort-aware sleep: `false` the moment `signal` aborts, timer always cleared. */
function waitForRetry(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const finish = (elapsed: boolean): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(elapsed);
    };
    const onAbort = (): void => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** True when a 400/422 body names the optional thinking parameter. */
function rejectsThinkingParameter(status: number, body: string, venice: boolean): boolean {
  if (status !== 400 && status !== 422) return false;
  const lower = body.toLowerCase();
  return venice
    ? lower.includes("reasoning_effort") || lower.includes("reasoning effort")
    : lower.includes("chat_template_kwargs") || lower.includes("enable_thinking");
}

/** True when a 400/422 body rejects the `response_format: json_object` field. */
function rejectsResponseFormatParameter(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  const lower = body.toLowerCase();
  return (
    lower.includes("response_format") ||
    lower.includes("response format") ||
    lower.includes("response-format") ||
    lower.includes("json_object")
  );
}

/**
 * Format, request-shape, auth, quota and throttling noise that must never be
 * mistaken for "this model cannot see images".
 *
 * A 400 `"unsupported image format: image/bmp"` is a *bad image*, not a
 * text-only model: stopping the whole backfill for it would strand every
 * remaining image. Same for `"invalid content for image_url: expected object"`,
 * an API-key complaint or a quota error.
 */
const VISION_UNSUPPORTED_NOISE = new RegExp(
  [
    "unsupported (?:image )?format",
    "image\\/[a-z0-9.+-]+",
    "invalid content",
    "expected object",
    "missing required field",
    "schema",
    "api[ _-]?key",
    "unauthorized",
    "forbidden",
    "quota",
    "rate limit",
    "too many requests",
    "billing",
    "credits",
    // Wave V1 — a corrupt/malformed image is a per-image failure, never a
    // text-only model: it must never stop the whole backfill as unavailable.
    "invalid_image",
    "turbojpeg",
    "corrupt jpeg",
    "unsupported marker",
    "premature end of data segment",
  ].join("|"),
);

/** Upper bound for safely ingesting one provider error body as JSON. */
const VISION_ERROR_BODY_MAX_BYTES = 64 * 1024;

/** Parses a bounded JSON provider error body; malformed/non-object -> undefined. */
function parseBoundedVisionErrorBody(text: string): Record<string, unknown> | undefined {
  if (typeof text !== "string" || text.trim().length === 0) return undefined;
  try {
    return asRecord(JSON.parse(text.slice(0, VISION_ERROR_BODY_MAX_BYTES)) as unknown);
  } catch {
    return undefined;
  }
}

/** Normalizes one provider error code candidate; exact comparison is done by caller. */
function normalizeVisionProviderCode(value: unknown): string | undefined {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized.length > 0 ? normalized : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

/** True when both lookup paths (`provider_specific_fields.code`, `error.code`) say invalid_image. */
function isVisionInvalidImageEnvelope(
  parsed: Record<string, unknown> | undefined,
): boolean {
  const error = asRecord(parsed?.error);
  if (error === undefined) return false;
  const providerFields = asRecord(error.provider_specific_fields);
  if (normalizeVisionProviderCode(providerFields?.code) === "invalid_image") return true;
  return normalizeVisionProviderCode(error.code) === "invalid_image";
}

/**
 * Extracts ONLY allowlisted diagnostic hints from a provider error message.
 * Never echoes raw body text, URLs, secrets, prompts or base64.
 */
function extractVisionInvalidImageHints(message: unknown): {
  diagnostic?: string;
  marker?: string;
} {
  if (typeof message !== "string" || message.length === 0) return {};
  const markerMatch = /unsupported\s+marker\s+type\s+0x([0-9a-f]{2})/i.exec(message);
  if (markerMatch !== null) {
    const hex = (markerMatch[1] ?? "").toUpperCase();
    if (hex.length === 2) {
      const marker = `0x${hex}`;
      return { diagnostic: `Unsupported marker type ${marker}`, marker };
    }
  }
  const lower = message.toLowerCase();
  const hints: string[] = [];
  const add = (needle: string, label: string): void => {
    if (lower.includes(needle) && !hints.includes(label)) hints.push(label);
  };
  add("premature end of data segment", "premature end of data segment");
  add("invalid jpeg", "invalid JPEG");
  add("invalid png", "invalid PNG");
  add("invalid webp", "invalid WebP");
  add("corrupt jpeg", "corrupt JPEG");
  add("image too large", "image too large");
  add("exceeds maximum dimensions", "exceeds maximum dimensions");
  if (hints.length === 0) return {};
  return { diagnostic: hints.slice(0, 3).join("; ") };
}

/** Controlled sanitized message for a provider `invalid_image` rejection. */
function buildVisionInvalidImageMessage(status: number, diagnostic?: string): string {
  const base = `provider rejected image (HTTP ${status}, invalid_image)`;
  return diagnostic !== undefined && diagnostic.length > 0 ? `${base} — ${diagnostic}` : base;
}

/** Optional safe alphanumeric provider code (never numeric, never raw prose). */
function safeVisionProviderCode(value: unknown): string | undefined {
  const normalized = normalizeVisionProviderCode(value);
  if (normalized === undefined) return undefined;
  if (/^[0-9]+$/.test(normalized)) return undefined;
  if (!/^[a-z][a-z0-9_.-]{0,47}$/i.test(normalized)) return undefined;
  return normalized;
}

/** Removes URLs, secrets, raw body field names and base64 blobs from persisted errors. */
function sanitizeVisionFailureMessage(error: unknown): string {
  let text = errorMessage(error);
  text = text.replace(/https?:\/\/[^\s"'<>]+/giu, "[url]");
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, "Bearer [redacted]");
  text = text.replace(/\bsk-[A-Za-z0-9_-]{3,}/giu, "[redacted]");
  text = text.replace(/provider_specific_fields/giu, "provider_fields");
  text = text.replace(/[A-Za-z0-9+/]{200,}={0,2}/gu, "[blob]");
  text = text.replace(/\s+/gu, " ").trim();
  return text.slice(0, 500);
}

/**
 * Model/modality-level statements only: the endpoint is alive, authorized and
 * understood the request, but its model cannot consume an image at all.
 */
const VISION_UNSUPPORTED_PATTERNS: readonly RegExp[] = [
  /does not support (?:image|images|vision|multimodal|multi-modal)/,
  /doesn't support (?:image|images|vision|multimodal|multi-modal)/,
  /(?:does not|doesn't) (?:accept|take) (?:image|images|vision)/,
  /not a vision model/,
  /vision (?:is )?not supported/,
  /(?:image|vision|multimodal|multi-modal)(?: input| support)? (?:is )?not supported/,
  /(?:no|without) (?:image|vision) support/,
  /unknown modality: ?image/,
  /text[ -]only model/,
];

/**
 * True when a 400/422 body says the *model* cannot take an image at all, so
 * the caller stops the run and reports `vision_unavailable` instead of marking
 * every remaining image failed.
 *
 * Deliberately precise: a format-specific rejection (`image/bmp`,
 * `unsupported image format`), a request-shape rejection (`expected object`,
 * `invalid content`, `schema`), or an auth/quota/throttling body is *not* a
 * vision-unsupported provider and keeps the ordinary per-image failure path.
 */
export function isVisionUnsupportedProviderError(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  if (typeof body !== "string" || body.length === 0) return false;
  const lower = body.toLowerCase();
  if (VISION_UNSUPPORTED_NOISE.test(lower)) return false;
  return VISION_UNSUPPORTED_PATTERNS.some((pattern) => pattern.test(lower));
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeVisionUsage(
  payload: unknown,
  promptText: string,
  completionText: string,
): CompilerLlmUsage {
  const record = asRecord(asRecord(payload)?.usage);
  const input =
    asFiniteNumber(record?.prompt_tokens) ??
    asFiniteNumber(record?.input_tokens) ??
    estimateTokenCount(promptText);
  const output =
    asFiniteNumber(record?.completion_tokens) ??
    asFiniteNumber(record?.output_tokens) ??
    estimateTokenCount(completionText);
  const details = asRecord(record?.prompt_tokens_details);
  const cachedRaw =
    asFiniteNumber(details?.cached_tokens) ?? asFiniteNumber(record?.cache_read_input_tokens);
  const roundedInput = Math.max(0, Math.round(input));
  const cached =
    cachedRaw === undefined
      ? undefined
      : Math.min(roundedInput, Math.max(0, Math.round(cachedRaw)));
  return {
    inputTokens: roundedInput,
    outputTokens: Math.max(0, Math.round(output)),
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
  };
}

function extractVisionMessageContent(payload: unknown): string {
  const choices = asRecord(payload)?.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new CompilerLlmError("llm.missing_content", "response did not contain any choices");
  }
  const first = asRecord(choices[0]);
  const message = asRecord(first?.message);
  const content = message?.content;
  if (Array.isArray(content)) {
    const joined = content
      .map((part) => {
        if (typeof part === "string") return part;
        const text = asRecord(part)?.text;
        return typeof text === "string" ? text : "";
      })
      .join("");
    if (joined.trim().length > 0) return joined;
  }
  // Pick the first non-empty candidate across content and reasoning fields:
  // reasoning models (e.g. some DeepSeek endpoints) sometimes leave `content`
  // empty and put the JSON answer in `reasoning_content` (or `reasoning`).
  for (const candidate of [content, message?.reasoning_content, message?.reasoning]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate;
  }
  if (typeof content === "string") return content;
  throw new CompilerLlmError("llm.missing_content", "response message did not contain content");
}

/**
 * OpenAI-compatible multimodal `/chat/completions` client.
 *
 * Contract:
 *   - one `image_url` part whose URL is a local `data:` raster (SSRF guard)
 *   - `temperature: 0`, `response_format: { type: "json_object" }`
 *   - Venice gets `venice_parameters.include_venice_system_prompt: false` and
 *     `reasoning_effort: "none"`; every other endpoint gets
 *     `chat_template_kwargs: { enable_thinking: false }` — each with exactly one
 *     remembered fallback retry
 *   - per-image timeout linked to the caller's `AbortSignal`; a caller abort
 *     is `CompilerLlmError("llm.aborted")` immediately, never a slow-endpoint
 *     `llm.timeout`
 *   - polite HTTP 429 backoff for at most {@link MAX_RATE_LIMIT_RETRIES} retries
 *   - `vision.unsupported` when the provider rejects images outright
 */
export class OpenAICompatibleVisionClient implements VisionLlmClient {
  readonly model: string;
  readonly endpointLabel: string;
  readonly systemPrompt: string;
  readonly promptHash: string;
  private readonly url: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly temperature: number;
  private readonly fetchImpl: CompilerFetch;
  private readonly extraHeaders: Record<string, string>;
  private readonly disableThinking: boolean;
  private readonly maxRateLimitWaitMs: number;
  private readonly maxTokens: number;
  private readonly maxFormatRetries: number;
  private readonly veniceEndpoint: boolean;
  /** `null` until the endpoint answered once; `false` after it rejected the flag. */
  private thinkingFlagAccepted: boolean | null = null;
  /** `null` until the endpoint answered once; `false` after it rejected `response_format`. */
  private responseFormatAccepted: boolean | null = null;

  constructor(options: OpenAICompatibleVisionClientOptions) {
    if (!options || typeof options.baseUrl !== "string" || options.baseUrl.trim().length === 0) {
      throw new CompilerLlmError("llm.invalid_base_url", "baseUrl is required");
    }
    if (typeof options.model !== "string" || options.model.trim().length === 0) {
      throw new CompilerLlmError("llm.invalid_model", "model is required");
    }

    let parsed: URL;
    try {
      parsed = new URL(options.baseUrl);
    } catch {
      throw new CompilerLlmError("llm.invalid_base_url", "baseUrl must be an absolute URL", {
        baseUrl: options.baseUrl,
      });
    }

    const trimmed = options.baseUrl.replace(/\/+$/, "");
    this.url = trimmed.endsWith("/chat/completions") ? trimmed : `${trimmed}/chat/completions`;
    this.model = options.model;
    const path = parsed.pathname.replace(/\/+$/, "");
    this.endpointLabel = options.endpointLabel ?? `${parsed.host}${path}`;
    this.systemPrompt = options.systemPrompt ?? VISION_CAPTION_SYSTEM_PROMPT;
    this.promptHash = sha256Hex(this.systemPrompt);
    this.apiKey = options.apiKey;
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? VISION_DEFAULT_TIMEOUT_MS);
    this.temperature = options.temperature ?? 0;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.extraHeaders = options.headers ?? {};
    this.disableThinking = options.disableThinking !== false;
    this.maxRateLimitWaitMs =
      typeof options.maxRateLimitWaitMs === "number" &&
      Number.isFinite(options.maxRateLimitWaitMs) &&
      options.maxRateLimitWaitMs >= 0
        ? options.maxRateLimitWaitMs
        : 15_000;
    this.maxTokens =
      typeof options.maxTokens === "number" && Number.isFinite(options.maxTokens)
        ? Math.max(1, Math.floor(options.maxTokens))
        : VISION_DEFAULT_MAX_TOKENS;
    this.maxFormatRetries =
      typeof options.maxFormatRetries === "number" && Number.isFinite(options.maxFormatRetries)
        ? Math.min(5, Math.max(0, Math.floor(options.maxFormatRetries)))
        : 1;
    this.veniceEndpoint = isVeniceEndpointUrl(this.url);

    if (typeof this.fetchImpl !== "function") {
      throw new CompilerLlmError(
        "llm.fetch_unavailable",
        "no fetch implementation is available; pass options.fetch",
      );
    }
  }

  async captionImage(
    image: VisionImageInput,
    options: VisionCaptionRequestOptions = {},
  ): Promise<VisionCaptionCompletion> {
    // SSRF guard first: a bad row never opens a socket and never reaches the body.
    const imageUrl = buildVisionImageDataUrl({ ...image });
    const signal = options.signal;
    const systemPrompt = options.systemPrompt ?? this.systemPrompt;
    const baseUserPrompt = buildVisionCaptionUserPrompt(options.meta ?? {});
    const maxTokens = Math.max(1, Math.floor(options.maxTokens ?? this.maxTokens));

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
      ...this.extraHeaders,
    };
    if (this.apiKey && this.apiKey.length > 0) headers.authorization = `Bearer ${this.apiKey}`;

    const abortedError = (): CompilerLlmError =>
      new CompilerLlmError("llm.aborted", "vision request aborted", {
        endpoint: this.endpointLabel,
        model: this.model,
      });
    if (signal?.aborted) throw abortedError();

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCachedTokens: number | undefined;
    const addUsage = (usage: CompilerLlmUsage): void => {
      totalInputTokens += Math.max(0, Math.round(usage.inputTokens));
      totalOutputTokens += Math.max(0, Math.round(usage.outputTokens));
      if (typeof usage.cachedInputTokens === "number" && Number.isFinite(usage.cachedInputTokens)) {
        totalCachedTokens =
          (totalCachedTokens ?? 0) + Math.max(0, Math.round(usage.cachedInputTokens));
      }
    };
    const aggregatedUsage = (): CompilerLlmUsage => ({
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      ...(totalCachedTokens !== undefined ? { cachedInputTokens: totalCachedTokens } : {}),
    });

    let formatRetries = 0;
    let lastContent = "";
    let lastInvalidError: CompilerLlmError | undefined;
    const truncatedSalvages: VisionCaptionPayload[] = [];

    for (let attempt = 0; attempt <= this.maxFormatRetries; attempt += 1) {
      if (attempt > 0) formatRetries += 1;
      if (signal?.aborted) throw abortedError();
      const userPrompt =
        attempt > 0
          ? `${baseUserPrompt}\n${VISION_STRICT_JSON_RETRY_REMINDER}`
          : baseUserPrompt;
      const attemptMaxTokens =
        attempt > 0 ? Math.min(4_096, maxTokens * 2) : maxTokens;

      let includeThinkingFlag = this.disableThinking && this.thinkingFlagAccepted !== false;
      let includeResponseFormat = this.responseFormatAccepted !== false;
      let thinkingFallbackUsed = false;
      let responseFormatFallbackUsed = false;
      let rateLimitRetries = 0;
      let content = "";

      for (;;) {
        if (signal?.aborted) throw abortedError();
        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, this.timeoutMs);
        const onCallerAbort = (): void => controller.abort();
        signal?.addEventListener("abort", onCallerAbort, { once: true });
        let text: string;
        let status: number;
        let rateLimitHeaders: Headers | undefined;
        try {
          const response = await this.fetchImpl(this.url, {
            method: "POST",
            headers,
            signal: controller.signal,
            body: JSON.stringify({
              model: this.model,
              temperature: this.temperature,
              max_tokens: attemptMaxTokens,
              ...(includeResponseFormat ? { response_format: { type: "json_object" } } : {}),
              ...(this.veniceEndpoint
                ? {
                    venice_parameters: { include_venice_system_prompt: false },
                    ...(includeThinkingFlag ? { reasoning_effort: "none" } : {}),
                  }
                : includeThinkingFlag
                  ? { chat_template_kwargs: { enable_thinking: false } }
                  : {}),
              messages: [
                { role: "system", content: systemPrompt },
                {
                  role: "user",
                  content: [
                    { type: "text", text: userPrompt },
                    { type: "image_url", image_url: { url: imageUrl } },
                  ],
                },
              ],
            }),
          });
          status = response.status;
          rateLimitHeaders = response.headers;
          text = await response.text();
        } catch (error) {
          // Caller cancellation wins over the local timeout.
          if (signal?.aborted) throw abortedError();
          if (error instanceof Error && error.name === "AbortError") {
            throw new CompilerLlmError(
              "llm.timeout",
              timedOut
                ? `vision endpoint timed out after ${this.timeoutMs}ms`
                : "vision request aborted",
              { endpoint: this.endpointLabel, model: this.model },
            );
          }
          throw new CompilerLlmError(
            "llm.transport_error",
            error instanceof Error ? error.message : String(error),
            { endpoint: this.endpointLabel, model: this.model },
          );
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onCallerAbort);
        }

        if (status === 429 && rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
          const waitMs = resolveRateLimitWaitMs(rateLimitHeaders, rateLimitRetries, {
            maxRateLimitWaitMs: this.maxRateLimitWaitMs,
          });
          rateLimitRetries += 1;
          const elapsed = await waitForRetry(waitMs, signal);
          if (!elapsed || signal?.aborted) throw abortedError();
          continue;
        }

        if (status < 200 || status >= 300) {
          /**
           * Wave V1 — a structured `invalid_image` envelope (checked before the
           * thinking/response_format fallbacks and never confused with a
           * text-only model) is a permanent per-image failure with a controlled,
           * leak-free diagnostic. The body is parsed safely and bounded.
           */
          const errorBody = parseBoundedVisionErrorBody(text);
          const errorRecord = asRecord(errorBody?.error);
          if (
            (status === 400 || status === 422) &&
            isVisionInvalidImageEnvelope(errorBody)
          ) {
            const hints = extractVisionInvalidImageHints(errorRecord?.message);
            throw new CompilerLlmError(
              "vision.invalid_image",
              buildVisionInvalidImageMessage(status, hints.diagnostic),
              {
                status,
                providerCode: "invalid_image",
                permanent: true,
                ...(hints.marker !== undefined ? { marker: hints.marker } : {}),
              },
            );
          }
          if (
            includeThinkingFlag &&
            !thinkingFallbackUsed &&
            rejectsThinkingParameter(status, text, this.veniceEndpoint)
          ) {
            this.thinkingFlagAccepted = false;
            includeThinkingFlag = false;
            thinkingFallbackUsed = true;
            continue;
          }
          if (
            includeResponseFormat &&
            !responseFormatFallbackUsed &&
            rejectsResponseFormatParameter(status, text)
          ) {
            this.responseFormatAccepted = false;
            includeResponseFormat = false;
            responseFormatFallbackUsed = true;
            continue;
          }
          /**
           * A provider that cannot see images at all stops the whole backfill:
           * the worker reports `vision_unavailable` instead of cooking every
           * remaining image into a `failed` row.
           */
          if (isVisionUnsupportedProviderError(status, text)) {
            throw new CompilerLlmError(
              "vision.unsupported",
              `vision endpoint rejected image input with HTTP ${status}`,
              { status, endpoint: this.endpointLabel, model: this.model },
            );
          }
          const providerSpecific = asRecord(errorRecord?.provider_specific_fields);
          const providerCode =
            safeVisionProviderCode(providerSpecific?.code) ??
            safeVisionProviderCode(errorRecord?.code);
          throw new CompilerLlmError(
            "llm.http_error",
            `vision endpoint answered HTTP ${status}`,
            { status, ...(providerCode !== undefined ? { providerCode } : {}) },
          );
        }
        if (includeThinkingFlag) this.thinkingFlagAccepted = true;
        if (includeResponseFormat) this.responseFormatAccepted = true;

        let parsed: unknown;
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          throw new CompilerLlmError("llm.invalid_response", "endpoint response was not JSON", {
            preview: text.slice(0, 240),
          });
        }

        content = stripThinkingBlocks(extractVisionMessageContent(parsed));
        const usage = normalizeVisionUsage(parsed, `${systemPrompt}\n${userPrompt}`, content);
        addUsage(usage);
        break;
      }

      lastContent = content;
      try {
        const json = extractJsonFromText(content);
        const payload = parseVisionCaptionPayload(json);
        return {
          payload,
          usage: aggregatedUsage(),
          ...(formatRetries > 0 ? { formatRetries } : {}),
        };
      } catch (error) {
        if (error instanceof CompilerLlmError && error.code === "vision.invalid_payload") {
          const truncated = salvageTruncatedVisionJson(content, options.meta);
          if (truncated !== undefined) truncatedSalvages.push(truncated);
          lastInvalidError = error;
          if (attempt < this.maxFormatRetries) continue;
        } else {
          throw error;
        }
      }
    }

    if (truncatedSalvages.length > 0) {
      let best = truncatedSalvages[0] as VisionCaptionPayload;
      for (const candidate of truncatedSalvages.slice(1)) {
        if (visionPayloadRichness(candidate) > visionPayloadRichness(best)) best = candidate;
      }
      return {
        payload: best,
        usage: aggregatedUsage(),
        salvagedFromTruncatedJson: true,
        ...(formatRetries > 0 ? { formatRetries } : {}),
      };
    }

    const salvaged = salvageVisionCaptionFromProse(lastContent, options.meta);
    if (salvaged !== undefined) {
      return {
        payload: salvaged,
        usage: aggregatedUsage(),
        salvagedFromProse: true,
        ...(formatRetries > 0 ? { formatRetries } : {}),
      };
    }
    if (lastInvalidError !== undefined) throw lastInvalidError;
    throw new CompilerLlmError("vision.invalid_payload", "caption response was not a JSON object", {
      preview: lastContent.slice(0, 240),
    });
  }
}

/* ------------------------------------------------------------- markdown evidence */

/** Provenance every derived image evidence record carries. */
export interface VisionEvidenceMeta {
  parentSourceUri: string;
  parentEvidenceId?: string;
  pageNumber?: number;
  imageSha256?: string;
  mediaName?: string;
  modelId?: string;
  promptHash?: string;
}

/** One relation rendered exactly as the evidence prints it (so quotes match). */
export function formatVisionRelationLine(
  relation: VisionCaptionRelation,
  separator = " → ",
): string {
  return `${relation.from}${separator}${relation.type}${separator}${relation.to}`;
}

function fallbackVisionTitle(meta: VisionEvidenceMeta): string {
  const name = typeof meta.mediaName === "string" ? meta.mediaName.trim() : "";
  if (name.length > 0) return `Image: ${name}`;
  return `Image from ${meta.parentSourceUri}`;
}

/**
 * Renders one caption as citable Markdown evidence.
 *
 * Shape (stable, so quotes and embeddings stay comparable across runs):
 *
 *   # <title>
 *   > Source: <parentSourceUri> [ (page N)]
 *   > Image: <name> · sha256:<16>
 *   > Captioned by: <model>
 *
 *   ## Description
 *   <semantic description>
 *
 *   ## Visible Text
 *   <verbatim transcription, or "_No clearly visible text._">
 *
 *   ## Entities
 *   - <name> (<type>)
 *
 *   ## Relations
 *   - <from> → <type> → <to>
 *
 * Every relation line is also the exact quote the worker verifies against this
 * text, so a captured relation is verbatim-groundable by `assertBelief()`.
 */
export function formatVisionEvidenceMarkdown(
  payload: VisionCaptionPayload,
  meta: VisionEvidenceMeta,
): string {
  const title = payload.title.trim().length > 0 ? payload.title.trim() : fallbackVisionTitle(meta);
  const lines: string[] = [`# ${title}`, ""];

  const page =
    typeof meta.pageNumber === "number" && Number.isFinite(meta.pageNumber)
      ? ` (page ${Math.trunc(meta.pageNumber)})`
      : "";
  lines.push(`> Source: ${meta.parentSourceUri}${page}`);
  const imageBits: string[] = [];
  const mediaName = typeof meta.mediaName === "string" ? meta.mediaName.trim() : "";
  if (mediaName.length > 0) imageBits.push(mediaName);
  if (typeof meta.imageSha256 === "string" && meta.imageSha256.length > 0) {
    imageBits.push(`sha256:${meta.imageSha256.slice(0, 16)}`);
  }
  if (imageBits.length > 0) lines.push(`> Image: ${imageBits.join(" · ")}`);
  if (typeof meta.modelId === "string" && meta.modelId.length > 0) {
    lines.push(`> Captioned by: ${meta.modelId}`);
  }

  lines.push("", "## Description", "");
  lines.push(
    payload.description.trim().length > 0
      ? payload.description.trim()
      : "_No semantic description available._",
  );

  lines.push("", "## Visible Text", "");
  lines.push(
    payload.visible_text.trim().length > 0
      ? payload.visible_text.trim()
      : "_No clearly visible text._",
  );

  if (payload.entities.length > 0) {
    lines.push("", "## Entities", "");
    for (const entity of payload.entities) {
      lines.push(entity.type.length > 0 ? `- ${entity.name} (${entity.type})` : `- ${entity.name}`);
    }
  }

  if (payload.relations.length > 0) {
    lines.push("", "## Relations", "");
    for (const relation of payload.relations) {
      lines.push(`- ${formatVisionRelationLine(relation)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

/* --------------------------------------------------------------- worker ports */

/**
 * One `vision_captions` row, exactly as V1b's `VisionStore.getCachedCaption`
 * returns it: the caption is stored as JSON text, plus the token spend that
 * produced it.
 */
export interface VisionCaptionCacheRecord {
  captionJson: string;
  inputTokens?: number;
  outputTokens?: number;
}

/** One `vision_captions` write, exactly as V1b's `VisionStore` accepts it. */
export interface VisionCaptionCacheWrite {
  scopeId: string;
  imageSha256: string;
  modelId: string;
  promptHash: string;
  captionJson: string;
  inputTokens?: number;
  outputTokens?: number;
  now?: number;
}

/**
 * Parses one cached `captionJson` column onto {@link VisionCaptionPayload}.
 *
 * A corrupt, empty, non-string or non-object value is `undefined` — a cache
 * miss. A broken cache row must cost one re-caption, never a crashed run, so
 * this never throws.
 */
export function parseCachedVisionCaptionJson(
  captionJson: unknown,
): VisionCaptionPayload | undefined {
  if (typeof captionJson !== "string" || captionJson.trim().length === 0) return undefined;
  try {
    return parseVisionCaptionPayload(JSON.parse(captionJson) as unknown);
  } catch {
    return undefined;
  }
}

export type VisionImageStatus = "pending" | "captioned" | "skipped_low_signal" | "failed";

/** Wave V3 — whether a failed image may be retried by a bulk retry pass. */
export type VisionFailureClass = "permanent" | "transient";

/** Options accepted by `VisionStorePort.markFailed` (also allows a legacy `now` number). */
export interface VisionMarkFailedOptions {
  failureCode?: string | null;
  failureClass?: VisionFailureClass | null;
  now?: number;
}

/** One pending image row, already scoped to its parent governed evidence. */
export interface VisionPendingImage {
  /** Row id in `vision_images`. */
  id: string;
  scopeId: string;
  /** Parent document evidence id; the strict derivation link points here. */
  parentEvidenceId: string;
  /** Parent document URI (`doc.md`, `report.pdf#page-3`, …). */
  parentSourceUri: string;
  /** Content address of the image bytes. */
  imageSha256: string;
  /** Raster MIME type as verified by the store. */
  mimeType: string;
  /** Row status when the store exposes it (`pending` / `failed` / terminal). */
  status?: VisionImageStatus;
  mediaName?: string;
  pageNumber?: number;
  /** Wave V3 — machine failure code from the last failed attempt. */
  failureCode?: string | null;
  /** Wave V3 — failure class; `null` legacy failures are retryable. */
  failureClass?: VisionFailureClass | null;
}

/** Local bytes of one pending image, as the store hands them back. */
export interface VisionImageBlob {
  mimeType: string;
  /** Base64 bytes, no `data:` prefix. */
  dataBase64: string;
  byteLength: number;
}

/**
 * Everything the backfill needs from the store: pending rows, local blobs, the
 * `(scope, image_sha256, model_id, prompt_hash)` caption cache and the status
 * writes. Every member is the exact V1b `VisionStore` signature (a deeper
 * implementation may return a promise; the worker always awaits).
 */
export interface VisionStorePort {
  listPendingImages(
    scopeId: string,
    options?: {
      sourceUri?: string;
      limit?: number;
      includeFailed?: boolean;
      retryImageId?: string;
      includePermanentFailed?: boolean;
      offset?: number;
      afterId?: string;
    },
  ): VisionPendingImage[] | Promise<VisionPendingImage[]>;
  /**
   * Fast `SELECT COUNT(*)` of pending images (no row materialization). Optional
   * so existing mocks stay backwards-compatible; when present the worker uses
   * it for exact scope-wide totals and `imagesRemaining`.
   */
  countPendingImages?(
    scopeId: string,
    options?: {
      sourceUri?: string;
      includeFailed?: boolean;
      retryImageId?: string;
      includePermanentFailed?: boolean;
    },
  ): number | Promise<number>;
  getImageBlob(
    scopeId: string,
    imageSha256: string,
  ):
    | { mimeType: string; dataBase64: string; byteLength: number }
    | undefined
    | Promise<{ mimeType: string; dataBase64: string; byteLength: number } | undefined>;
  getCachedCaption(
    scopeId: string,
    imageSha256: string,
    modelId: string,
    promptHash: string,
  ):
    | { captionJson: string; inputTokens?: number; outputTokens?: number }
    | undefined
    | Promise<{ captionJson: string; inputTokens?: number; outputTokens?: number } | undefined>;
  putCachedCaption(entry: {
    scopeId: string;
    imageSha256: string;
    modelId: string;
    promptHash: string;
    captionJson: string;
    inputTokens?: number;
    outputTokens?: number;
    now?: number;
  }): unknown;
  markCaptioned(id: string, derivedEvidenceId: string, now?: number): void | Promise<void>;
  markSkippedLowSignal(id: string, reason?: string, now?: number): void | Promise<void>;
  markFailed(
    id: string,
    error: string,
    nowOrOptions?: number | VisionMarkFailedOptions,
  ): void | Promise<void>;
}

/**
 * Evidence derivation strength, matching core's `EdgeStrength`: `"strict"`
 * cascades into the child (forget the parent and the derived image evidence is
 * retracted and crypto-shredded), `"weak"` only breaks the edge.
 */
export type VisionDerivationMode = "strict" | "weak";

/**
 * The governed write surface. A `CortexEngine` satisfies every member:
 * `recordEvidence(input, signer)` / `assertBelief(input, signer)` are the
 * engine's own signatures, and `linkEvidenceDerivation` is the `EdgeStrength`
 * cascade primitive (forgetting the parent retracts and crypto-shreds the
 * derived image evidence under `"strict"`).
 */
export interface VisionEnginePort {
  recordEvidence(input: EvidenceInput, signer?: PrincipalKeypair): Promise<{ id: string }>;
  linkEvidenceDerivation(
    scopeId: string,
    childEvidenceId: string,
    parentEvidenceId: string,
    strength?: VisionDerivationMode,
  ): void | Promise<void>;
  assertBelief(input: BeliefInput, signer?: PrincipalKeypair): Promise<{ id: string }>;
}

/* --------------------------------------------------------------- worker */

export interface VisionBackfillWorkerConfig {
  store: VisionStorePort;
  engine: VisionEnginePort;
  client: VisionLlmClient;
  /**
   * Principal recorded on every derived evidence record and belief. Required:
   * `CortexEngine.recordEvidence()` calls `requirePrincipal(signer)` and would
   * throw a `TypeError` on an omitted signer, so the worker refuses to start
   * without one.
   */
  signer: PrincipalKeypair;
}

export interface VisionBackfillOptions {
  scopeId: string;
  /** Restrict the run to one parent document URI (exact match). */
  sourceUri?: string;
  /** Plan only: counts pending images and cache hits, 0 model calls, 0 writes. */
  dryRun?: boolean;
  /** Also select previously `failed` images so they are retried. */
  retryFailed?: boolean;
  /** Alias for {@link retryFailed}; also selects previously `failed` images. */
  includeFailed?: boolean;
  /**
   * Wave V3 — retry exactly one failed image row, even a permanent failure.
   * Never falls back to other rows when the id is unknown or out of scope.
   */
  retryImageId?: string;
  /** Bounded `1..32`, default {@link VISION_DEFAULT_CONCURRENCY}. */
  concurrency?: number;
  /** Upper bound on images selected for this run. */
  maxImages?: number;
  /** Attach the image bytes as `evidence.media`. Default `true`. */
  storeMedia?: boolean;
  /** Below this confidence an empty caption is "low signal". Default `0.15`. */
  lowSignalConfidenceThreshold?: number;
  signal?: AbortSignal;
  onProgress?: (progress: VisionBackfillProgress) => void;
}

export interface VisionBackfillProgress {
  scopeId: string;
  processed: number;
  total: number;
  imageId: string;
  status: "captioned" | "skipped_low_signal" | "failed";
  /** True when no provider call was made for this image (cache or coalesced). */
  fromCache: boolean;
  modelCalls: number;
  cacheHits: number;
  /** Pending images still remaining after this event (best available count). */
  imagesRemaining: number;
  /** Captions salvaged from descriptive prose after JSON attempts failed. */
  salvagedFromProse?: number;
  /** Truncated JSON objects salvaged after JSON attempts failed. */
  salvagedFromTruncatedJson?: number;
  /** Bounded strict-JSON retries used so far. */
  formatRetries?: number;
}

export interface VisionBackfillError {
  imageId: string;
  message: string;
  code?: string;
}

export interface VisionBackfillReport {
  scopeId: string;
  model: string;
  dryRun: boolean;
  imagesTotal: number;
  imagesCaptioned: number;
  imagesSkippedLowSignal: number;
  imagesFailed: number;
  cacheHits: number;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  aborted: boolean;
  visionUnavailable: boolean;
  elapsedMs: number;
  /** Pending images not reached because the run aborted or vision was missing. */
  imagesUnprocessed: number;
  /** Pending images still left in the scope after this run. */
  imagesRemaining: number;
  /** Captions salvaged from descriptive prose after JSON attempts failed. */
  salvagedFromProse?: number;
  /** Truncated JSON objects salvaged after JSON attempts failed. */
  salvagedFromTruncatedJson?: number;
  /** Bounded strict-JSON retries used across this run. */
  formatRetries?: number;
  errors: VisionBackfillError[];
}

type VisionImageOutcome =
  | { kind: "captioned"; evidenceId: string }
  | { kind: "skipped_low_signal" }
  | { kind: "failed"; message: string }
  | { kind: "aborted" }
  | { kind: "vision_unavailable" };

/** Wave V2 — provenance for a caption obtained after a local JPEG→PNG rescue. */
interface VisionRescueProvenance {
  transform: string;
  codec: string;
  sentSha256: string;
  sentMimeType: "image/png";
  /** True when the rescue accepted a truncated scan under the partial policy. */
  partial?: boolean;
  /** Decoded MCU coverage recorded for a partial rescue. */
  mcuCoverage?: number;
}

interface VisionCaptionAttemptResult {
  completion: VisionCaptionCompletion;
  rescue?: VisionRescueProvenance;
}

/** Everything one image needs from the run it belongs to. */
interface VisionImageContext {
  scopeId: string;
  promptHash: string;
  threshold: number;
  storeMedia: boolean;
  signal?: AbortSignal;
  progress: (status: "captioned" | "skipped_low_signal" | "failed", fromCache: boolean) => void;
  report: VisionBackfillReport;
  /**
   * Per-run in-flight coalescing: two rows that share the same
   * `image_sha256` at `concurrency >= 2` await ONE provider promise instead of
   * paying twice.
   */
  inFlight: Map<string, Promise<VisionCaptionAttemptResult>>;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function errorCode(error: unknown): string | undefined {
  if (
    error &&
    typeof error === "object" &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

function resolveConcurrency(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return VISION_DEFAULT_CONCURRENCY;
  return Math.min(VISION_MAX_CONCURRENCY, Math.max(1, Math.floor(value)));
}

function resolveThreshold(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return VISION_DEFAULT_LOW_SIGNAL_CONFIDENCE_THRESHOLD;
  }
  return Math.min(1, Math.max(0, value));
}

/**
 * Resumable, idempotent image backfill over one scope.
 *
 * Guarantees:
 *  - **No double billing.** A byte-identical image under the same model and
 *    prompt is served from the caption cache; two rows of the *same* run that
 *    share an `image_sha256` coalesce onto one in-flight provider call.
 *  - **One poisoned image never drops its neighbours.** The whole per-image
 *    body is isolated: a bad payload, an unsupported MIME type, a throwing
 *    store write or a rejected evidence record is `markFailed`ed (or skipped)
 *    and the pool continues.
 *  - **Clean stops.** `AbortSignal` and `vision.unsupported` stop new work
 *    immediately and report it; they never mark pending images failed.
 *  - **Cascading provenance.** Every derived record is linked `"strict"` to
 *    `parentEvidenceId` and written with `cryptoShred: true`.
 */
export class VisionBackfillWorker {
  private readonly store: VisionStorePort;
  private readonly engine: VisionEnginePort;
  private readonly client: VisionLlmClient;
  private readonly signer: PrincipalKeypair;

  constructor(config: VisionBackfillWorkerConfig) {
    if (!config || config.signer === null || config.signer === undefined) {
      throw new CompilerLlmError(
        "vision.invalid_options",
        "a signer principal is required so derived evidence and beliefs are attributable",
      );
    }
    this.store = config.store;
    this.engine = config.engine;
    this.client = config.client;
    this.signer = config.signer;
  }

  async run(options: VisionBackfillOptions): Promise<VisionBackfillReport> {
    const startedAt = Date.now();
    const scopeId = typeof options?.scopeId === "string" ? options.scopeId.trim() : "";
    if (scopeId.length === 0) {
      throw new CompilerLlmError("vision.invalid_options", "scopeId is required");
    }

    const report: VisionBackfillReport = {
      scopeId,
      model: this.client.model,
      dryRun: options.dryRun === true,
      imagesTotal: 0,
      imagesCaptioned: 0,
      imagesSkippedLowSignal: 0,
      imagesFailed: 0,
      cacheHits: 0,
      modelCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      aborted: false,
      visionUnavailable: false,
      elapsedMs: 0,
      imagesUnprocessed: 0,
      imagesRemaining: 0,
      salvagedFromProse: 0,
      salvagedFromTruncatedJson: 0,
      formatRetries: 0,
      errors: [],
    };

    const PAGE_SIZE = 200;
    const promptHash = this.client.promptHash ?? VISION_PROMPT_HASH;
    const maxImages =
      typeof options.maxImages === "number" && Number.isFinite(options.maxImages)
        ? Math.max(0, Math.floor(options.maxImages))
        : undefined;
    const sourceUri =
      typeof options.sourceUri === "string" && options.sourceUri.trim().length > 0
        ? options.sourceUri.trim()
        : undefined;
    const includeFailed = options.retryFailed === true || options.includeFailed === true;
    const retryImageId =
      typeof options.retryImageId === "string" && options.retryImageId.trim().length > 0
        ? options.retryImageId.trim()
        : undefined;

    /** Filters the store's answer both by shape and by the caller's scope filter. */
    const normalizeRows = (raw: unknown): VisionPendingImage[] => {
      if (!Array.isArray(raw)) return [];
      return raw.filter((image): image is VisionPendingImage => {
        if (
          image === null ||
          typeof image !== "object" ||
          typeof (image as VisionPendingImage).id !== "string"
        ) {
          return false;
        }
        if (
          sourceUri !== undefined &&
          (image as VisionPendingImage).parentSourceUri !== sourceUri
        ) {
          return false;
        }
        const record = image as VisionPendingImage;
        if (retryImageId !== undefined) {
          // Explicit single-image repair: ONLY that failed row, never fall back.
          return record.id === retryImageId && record.status === "failed";
        }
        const status = record.status;
        if (includeFailed) {
          if (status === undefined || status === "pending") return true;
          return status === "failed" && record.failureClass !== "permanent";
        }
        // Missing status (legacy/test mocks) behaves like `pending`.
        return status === undefined || status === "pending";
      });
    };

    const listPage = async (
      limit: number,
      page: { offset?: number; afterId?: string } = {},
    ): Promise<VisionPendingImage[]> => {
      try {
        const raw = await this.store.listPendingImages(scopeId, {
          ...(sourceUri !== undefined ? { sourceUri } : {}),
          includeFailed,
          ...(retryImageId !== undefined ? { retryImageId } : {}),
          limit,
          ...(page.offset !== undefined ? { offset: page.offset } : {}),
          ...(page.afterId !== undefined ? { afterId: page.afterId } : {}),
        });
        return normalizeRows(raw);
      } catch {
        return [];
      }
    };

    const readTotalPending = async (): Promise<number | undefined> => {
      if (typeof this.store.countPendingImages !== "function") return undefined;
      try {
        const count = await this.store.countPendingImages(scopeId, {
          ...(sourceUri !== undefined ? { sourceUri } : {}),
          includeFailed,
          ...(retryImageId !== undefined ? { retryImageId } : {}),
        });
        if (typeof count === "number" && Number.isFinite(count)) {
          return Math.max(0, Math.floor(count));
        }
      } catch {
        // An unavailable counter falls back to paging.
      }
      return undefined;
    };

    const collectPending = async (stopAt?: number): Promise<VisionPendingImage[]> => {
      const seen = new Set<string>();
      const collected: VisionPendingImage[] = [];
      let offset = 0;
      for (;;) {
        if (stopAt !== undefined && collected.length >= stopAt) break;
        const pageLimit =
          stopAt !== undefined
            ? Math.min(PAGE_SIZE, Math.max(1, stopAt - collected.length))
            : PAGE_SIZE;
        const page = await listPage(pageLimit, { offset });
        if (page.length === 0) break;
        let added = 0;
        for (const image of page) {
          if (seen.has(image.id)) continue;
          seen.add(image.id);
          collected.push(image);
          added += 1;
          if (stopAt !== undefined && collected.length >= stopAt) break;
        }
        if (added === 0) break;
        offset += page.length;
      }
      return collected;
    };

    const scanPendingFallback = async (): Promise<number> => {
      const seen = new Set<string>();
      let offset = 0;
      for (;;) {
        const page = await listPage(PAGE_SIZE, { offset });
        if (page.length === 0) break;
        let added = 0;
        for (const image of page) {
          if (seen.has(image.id)) continue;
          seen.add(image.id);
          added += 1;
        }
        if (added === 0) break;
        offset += page.length;
      }
      return seen.size;
    };

    let totalPending = await readTotalPending();

    /* ------------------------------------------------------------- dry run */
    if (report.dryRun) {
      let collected: VisionPendingImage[];
      if (totalPending !== undefined && maxImages !== undefined) {
        // Count is exact; only the planned rows need a cache probe.
        collected = await collectPending(Math.min(totalPending, maxImages));
      } else {
        // No count or an unbounded plan: page through every pending row so
        // the plan is scope-wide instead of silently stopping at a page cap.
        collected = await collectPending(undefined);
        if (totalPending === undefined) totalPending = collected.length;
      }
      const planned =
        maxImages !== undefined ? collected.slice(0, maxImages) : collected;
      report.imagesTotal = planned.length;
      for (const image of planned) {
        // A cache read/parse failure is a miss, never a crashed plan.
        const cached = await this.readCachedCaption(image, { scopeId, promptHash });
        if (cached !== undefined) {
          report.cacheHits += 1;
          continue;
        }
        if (normalizeVisionMimeType(image.mimeType) === "image/jpeg") {
          const rescued = await this.readRescueCachedCaption(image, { scopeId, promptHash });
          if (rescued !== undefined) report.cacheHits += 1;
        }
      }
      report.modelCalls = Math.max(0, report.imagesTotal - report.cacheHits);
      report.imagesRemaining = Math.max(
        0,
        (totalPending ?? collected.length) - planned.length,
      );
      report.elapsedMs = Date.now() - startedAt;
      return report;
    }

    /* ------------------------------------------------------------- live run */
    const concurrency = resolveConcurrency(options.concurrency);
    const threshold = resolveThreshold(options.lowSignalConfidenceThreshold);
    const signal = options.signal;
    const stopped = { aborted: false, visionUnavailable: false };
    const inFlight = new Map<string, Promise<VisionCaptionAttemptResult>>();
    const attemptedIds = new Set<string>();
    let processed = 0;
    let cursorId: string | undefined;
    let firstFetch = true;
    let progressTotal =
      totalPending !== undefined
        ? maxImages !== undefined
          ? Math.min(totalPending, maxImages)
          : totalPending
        : 0;

    const poolPage = async (pageImages: VisionPendingImage[]): Promise<void> => {
      let cursor = 0;
      const pool = Array.from(
        { length: Math.min(concurrency, Math.max(pageImages.length, 0)) },
        async (): Promise<void> => {
          for (;;) {
            if (stopped.aborted || stopped.visionUnavailable) return;
            if (signal?.aborted) {
              stopped.aborted = true;
              return;
            }
            const index = cursor;
            cursor += 1;
            if (index >= pageImages.length) return;
            const image = pageImages[index];
            if (image === undefined) return;

            const outcome = await this.captionOne(image, {
              scopeId,
              promptHash,
              threshold,
              storeMedia: options.storeMedia !== false,
              ...(signal !== undefined ? { signal } : {}),
              progress: (status, fromCache) => {
                processed += 1;
                if (options.onProgress === undefined) return;
                const terminal =
                  report.imagesCaptioned +
                  report.imagesSkippedLowSignal +
                  report.imagesFailed;
                const scopeTotal = totalPending ?? progressTotal;
                try {
                  options.onProgress({
                    scopeId,
                    processed,
                    total: progressTotal,
                    imageId: image.id,
                    status,
                    fromCache,
                    modelCalls: report.modelCalls,
                    cacheHits: report.cacheHits,
                    imagesRemaining: Math.max(0, scopeTotal - terminal),
                    salvagedFromProse: report.salvagedFromProse ?? 0,
                    salvagedFromTruncatedJson: report.salvagedFromTruncatedJson ?? 0,
                    formatRetries: report.formatRetries ?? 0,
                  });
                } catch {
                  // An observer that throws never breaks a paid run.
                }
              },
              report,
              inFlight,
            });

            if (outcome.kind === "aborted") {
              stopped.aborted = true;
              return;
            }
            if (outcome.kind === "vision_unavailable") {
              stopped.visionUnavailable = true;
              return;
            }
          }
        },
      );
      await Promise.all(pool);
    };

    for (;;) {
      if (!firstFetch) {
        if (stopped.aborted || stopped.visionUnavailable) break;
        if (signal?.aborted) {
          stopped.aborted = true;
          break;
        }
      }
      const allowance =
        maxImages !== undefined ? maxImages - attemptedIds.size : undefined;
      if (allowance !== undefined && allowance <= 0) break;
      const pageLimit =
        allowance !== undefined ? Math.min(PAGE_SIZE, allowance) : PAGE_SIZE;
      let page =
        cursorId === undefined
          ? await listPage(pageLimit, { offset: 0 })
          : await listPage(pageLimit, { afterId: cursorId });
      if (page.length === 0 && cursorId !== undefined) {
        // A port that drops processed rows (or ignores `afterId`) can lose the
        // cursor anchor; fall back to the queue head, guarded by attemptedIds.
        page = await listPage(pageLimit, { offset: 0 });
      }
      firstFetch = false;
      if (page.length === 0) break;
      const lastId = page[page.length - 1]?.id;
      if (typeof lastId === "string") cursorId = lastId;
      const fresh = page.filter(
        (image) => typeof image.id === "string" && !attemptedIds.has(image.id),
      );
      if (fresh.length === 0) break;
      const allowedFresh =
        allowance !== undefined ? fresh.slice(0, Math.max(0, allowance)) : fresh;
      if (allowedFresh.length === 0) break;
      for (const image of allowedFresh) attemptedIds.add(image.id);
      if (totalPending === undefined) {
        progressTotal =
          maxImages !== undefined
            ? Math.min(maxImages, attemptedIds.size)
            : attemptedIds.size;
      }
      if (signal?.aborted) {
        stopped.aborted = true;
        break;
      }
      await poolPage(allowedFresh);
      if (maxImages !== undefined && attemptedIds.size >= maxImages) break;
    }

    report.imagesTotal =
      totalPending !== undefined
        ? maxImages !== undefined
          ? Math.min(totalPending, maxImages)
          : totalPending
        : maxImages !== undefined
          ? Math.min(maxImages, attemptedIds.size)
          : attemptedIds.size;
    report.aborted = stopped.aborted;
    report.visionUnavailable = stopped.visionUnavailable;
    const terminal =
      report.imagesCaptioned +
      report.imagesSkippedLowSignal +
      report.imagesFailed;
    report.imagesUnprocessed = Math.max(0, report.imagesTotal - terminal);

    if (typeof this.store.countPendingImages === "function") {
      try {
        const remaining = await this.store.countPendingImages(scopeId, {
          ...(sourceUri !== undefined ? { sourceUri } : {}),
          includeFailed,
          ...(retryImageId !== undefined ? { retryImageId } : {}),
        });
        if (typeof remaining === "number" && Number.isFinite(remaining)) {
          report.imagesRemaining = Math.max(0, Math.floor(remaining));
        } else if (totalPending !== undefined) {
          report.imagesRemaining = Math.max(0, totalPending - terminal);
        } else {
          report.imagesRemaining = await scanPendingFallback();
        }
      } catch {
        report.imagesRemaining =
          totalPending !== undefined
            ? Math.max(0, totalPending - terminal)
            : await scanPendingFallback();
      }
    } else if (totalPending !== undefined) {
      report.imagesRemaining = Math.max(0, totalPending - terminal);
    } else {
      report.imagesRemaining = await scanPendingFallback();
    }
    report.elapsedMs = Date.now() - startedAt;
    return report;
  }

  /**
   * Reads and validates one cached caption.
   *
   * Returns `undefined` on: no row, a throwing store, unparseable JSON, or a
   * JSON value that is not a caption payload. A corrupt cache costs one
   * re-caption; it never throws.
   */
  private async readCachedCaption(
    image: VisionPendingImage,
    context: { scopeId: string; promptHash: string },
  ): Promise<VisionCaptionPayload | undefined> {
    let record: VisionCaptionCacheRecord | undefined;
    try {
      record =
        (await this.store.getCachedCaption(
          context.scopeId,
          image.imageSha256,
          this.client.model,
          context.promptHash,
        )) ?? undefined;
    } catch {
      return undefined;
    }
    if (record === undefined) return undefined;
    return parseCachedVisionCaptionJson(record.captionJson);
  }

  /**
   * Reads one cached caption from the Wave V2 rescue namespace
   * (`rescuePromptHash(basePromptHash)`), recovering the rescue provenance the
   * worker stored alongside the caption. A malformed entry is a cache miss.
   */
  private async readRescueCachedCaption(
    image: VisionPendingImage,
    context: { scopeId: string; promptHash: string },
  ): Promise<{ payload: VisionCaptionPayload; provenance: VisionRescueProvenance } | undefined> {
    // Full rescues and partial rescues live in distinct cache namespaces; probe
    // both so a replay of either costs zero provider calls.
    const candidateHashes = [
      rescuePromptHash(context.promptHash),
      rescuePromptHash(context.promptHash, VISION_RESCUE_PARTIAL_TRANSFORM),
    ];
    for (const rescueHash of candidateHashes) {
      let record: VisionCaptionCacheRecord | undefined;
      try {
        record =
          (await this.store.getCachedCaption(
            context.scopeId,
            image.imageSha256,
            this.client.model,
            rescueHash,
          )) ?? undefined;
      } catch {
        continue;
      }
      if (record === undefined || typeof record.captionJson !== "string") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(record.captionJson) as unknown;
      } catch {
        continue;
      }
      const raw = asRecord(parsed);
      if (raw === undefined) continue;
      let payload: VisionCaptionPayload;
      try {
        payload = parseVisionCaptionPayload(parsed);
      } catch {
        continue;
      }
      const sentSha256 =
        typeof raw.visionRescueSentSha256 === "string" && raw.visionRescueSentSha256.length > 0
          ? raw.visionRescueSentSha256
          : undefined;
      if (sentSha256 === undefined) continue;
      const transform =
        typeof raw.visionRescueTransform === "string" && raw.visionRescueTransform.length > 0
          ? raw.visionRescueTransform
          : VISION_RESCUE_TRANSFORM;
      const codec =
        typeof raw.visionRescueCodec === "string" && raw.visionRescueCodec.length > 0
          ? raw.visionRescueCodec
          : VISION_RESCUE_CODEC;
      const partial = raw.visionRescuePartial === true;
      const mcuCoverageRaw = raw.visionRescueMcuCoverage;
      const mcuCoverage =
        typeof mcuCoverageRaw === "number" && Number.isFinite(mcuCoverageRaw)
          ? mcuCoverageRaw
          : undefined;
      return {
        payload,
        provenance: {
          transform,
          codec,
          sentSha256,
          sentMimeType: "image/png",
          ...(partial
            ? {
                partial: true,
                ...(mcuCoverage !== undefined ? { mcuCoverage } : {}),
              }
            : {}),
        },
      };
    }
    return undefined;
  }

  /**
   * Captions (or serves from cache) one image and records its derived
   * evidence. Never throws: the ENTIRE body — payload handling, low-signal
   * classification, Markdown rendering, media construction, `recordEvidence`,
   * `linkEvidenceDerivation`, belief assertions and `markCaptioned` — is
   * isolated, so no bad image can reject `Promise.all(pool)`.
   */
  private async captionOne(
    image: VisionPendingImage,
    context: VisionImageContext,
  ): Promise<VisionImageOutcome> {
    const { report } = context;
    try {
      if (context.signal?.aborted) return { kind: "aborted" };

      let blob: VisionImageBlob | undefined;
      let payload: VisionCaptionPayload;
      let fromCache: boolean;
      let rescueMeta: VisionRescueProvenance | undefined;

      const cachedPayload = await this.readCachedCaption(image, context);
      if (cachedPayload !== undefined) {
        report.cacheHits += 1;
        payload = cachedPayload;
        fromCache = true;
        // Media is best-effort on an already-paid caption: a blob read failure
        // costs the image bytes, never the evidence.
        try {
          blob = (await this.store.getImageBlob(context.scopeId, image.imageSha256)) ?? undefined;
        } catch {
          blob = undefined;
        }
      } else {
        const rescueCached =
          normalizeVisionMimeType(image.mimeType) === "image/jpeg"
            ? await this.readRescueCachedCaption(image, context)
            : undefined;
        if (rescueCached !== undefined) {
          report.cacheHits += 1;
          payload = rescueCached.payload;
          rescueMeta = rescueCached.provenance;
          fromCache = true;
          try {
            blob = (await this.store.getImageBlob(context.scopeId, image.imageSha256)) ?? undefined;
          } catch {
            blob = undefined;
          }
        } else {
          blob = (await this.store.getImageBlob(context.scopeId, image.imageSha256)) ?? undefined;
          if (blob === undefined) {
            throw new CompilerLlmError(
              "vision.missing_blob",
              "image bytes are not available in the local store",
            );
          }
          if (context.signal?.aborted) return { kind: "aborted" };
          // Coalesced rows count as cache hits: exactly one provider call is paid.
          const captioned = await this.captionWithDeduplication(image, blob, context);
          payload = captioned.payload;
          rescueMeta = captioned.rescue;
          fromCache = captioned.deduped;
        }
      }

      if (isLowSignalVisionPayload(payload, context.threshold)) {
        try {
          await this.store.markSkippedLowSignal(image.id, "low_signal");
        } catch (error) {
          // A status write that fails never aborts the batch.
          if (report.errors.length < 1000) {
            report.errors.push({ imageId: image.id, message: errorMessage(error).slice(0, 500) });
          }
        }
        report.imagesSkippedLowSignal += 1;
        context.progress("skipped_low_signal", fromCache);
        return { kind: "skipped_low_signal" };
      }

      const markdown = formatVisionEvidenceMarkdown(payload, {
        parentSourceUri: image.parentSourceUri,
        parentEvidenceId: image.parentEvidenceId,
        ...(image.pageNumber !== undefined ? { pageNumber: image.pageNumber } : {}),
        imageSha256: image.imageSha256,
        ...(image.mediaName !== undefined ? { mediaName: image.mediaName } : {}),
        modelId: this.client.model,
        promptHash: context.promptHash,
      });

      /**
       * A cache hit has no transport guard in front of it, so the media MIME
       * type is re-validated here: `image/svg+xml` (or any non-raster row)
       * can never enter `evidence.media`, paid now or served from the cache.
       */
      const mediaMimeType =
        normalizeVisionMimeType(image.mimeType) ??
        (blob !== undefined ? normalizeVisionMimeType(blob.mimeType) : undefined);
      const media =
        context.storeMedia && blob !== undefined && mediaMimeType !== undefined
          ? {
              mimeType: mediaMimeType,
              dataBase64: blob.dataBase64,
              caption: payload.title.length > 0 ? payload.title : payload.description.slice(0, 160),
              sha256: image.imageSha256,
            }
          : undefined;

      const derived = await this.engine.recordEvidence(
        {
          scopeId: context.scopeId,
          content: markdown,
          sourceUri: `vision://${image.parentSourceUri}#${image.imageSha256.slice(0, 16)}`,
          sourceClass: VISION_EVIDENCE_SOURCE_CLASS,
          cryptoShred: true,
          metadata: {
            parentSourceUri: image.parentSourceUri,
            parentEvidenceId: image.parentEvidenceId,
            ...(image.pageNumber !== undefined ? { pageNumber: image.pageNumber } : {}),
            imageSha256: image.imageSha256,
            ...(image.mediaName !== undefined ? { mediaName: image.mediaName } : {}),
            modelId: this.client.model,
            promptHash: context.promptHash,
            hasMedia: media !== undefined,
            visionConfidence: payload.confidence,
            visionTitle: payload.title,
            ...(rescueMeta !== undefined
              ? {
                  visionRescueTransform: rescueMeta.transform,
                  visionRescueCodec: rescueMeta.codec,
                  visionRescueSentSha256: rescueMeta.sentSha256,
                  visionRescueSentMimeType: rescueMeta.sentMimeType,
                  ...(rescueMeta.partial === true
                    ? {
                        visionRescuePartial: true,
                        ...(rescueMeta.mcuCoverage !== undefined
                          ? { visionRescueMcuCoverage: rescueMeta.mcuCoverage }
                          : {}),
                      }
                    : {}),
                }
              : {}),
          },
          ...(media !== undefined ? { media } : {}),
        },
        this.signer,
      );

      // Strict derivation: forgetting the parent document atomically retracts
      // and crypto-shreds this derived image evidence.
      await this.engine.linkEvidenceDerivation(
        context.scopeId,
        derived.id,
        image.parentEvidenceId,
        "strict",
      );

      await this.assertRelationBeliefs(payload, derived.id, markdown, image, context.scopeId);
      await this.store.markCaptioned(image.id, derived.id);
      report.imagesCaptioned += 1;
      context.progress("captioned", fromCache);
      return { kind: "captioned", evidenceId: derived.id };
    } catch (error) {
      return this.handleCaptionError(image, error, context);
    }
  }

  /**
   * One provider call per distinct `image_sha256` per run.
   *
   * The first row installs the promise in `inFlight` and pays; a later row in
   * the same run that shares the bytes awaits that promise, counts as a cache
   * hit and records its own derived evidence for its own parent. Token usage
   * is counted once, by the caller that paid.
   */
  private async captionWithDeduplication(
    image: VisionPendingImage,
    blob: VisionImageBlob,
    context: VisionImageContext,
  ): Promise<{
    payload: VisionCaptionPayload;
    deduped: boolean;
    rescue?: VisionRescueProvenance;
  }> {
    const key = image.imageSha256;
    const existing = context.inFlight.get(key);
    if (existing !== undefined) {
      context.report.cacheHits += 1;
      const result = await existing;
      return {
        payload: result.completion.payload,
        deduped: true,
        ...(result.rescue !== undefined ? { rescue: result.rescue } : {}),
      };
    }

    const mimeType =
      normalizeVisionMimeType(image.mimeType) ??
      normalizeVisionMimeType(blob.mimeType) ??
      image.mimeType;
    const requestOptions = {
      ...(context.signal !== undefined ? { signal: context.signal } : {}),
      meta: {
        parentSourceUri: image.parentSourceUri,
        ...(image.mediaName !== undefined ? { mediaName: image.mediaName } : {}),
        ...(image.pageNumber !== undefined ? { pageNumber: image.pageNumber } : {}),
      },
    };
    const rescueCacheHash = rescuePromptHash(context.promptHash);
    const partialRescueCacheHash = rescuePromptHash(
      context.promptHash,
      VISION_RESCUE_PARTIAL_TRANSFORM,
    );

    // Counted before the request so a provider that answers 500 still shows up
    // as a spent call in the report.
    context.report.modelCalls += 1;
    const pending = (async (): Promise<VisionCaptionAttemptResult> => {
      let completion: VisionCaptionCompletion;
      let rescue: VisionRescueProvenance | undefined;
      try {
        completion = await this.client.captionImage(
          { dataBase64: blob.dataBase64, mimeType, imageSha256: key },
          requestOptions,
        );
      } catch (error) {
        const invalidImage = errorCode(error) === "vision.invalid_image";
        if (!invalidImage || mimeType !== "image/jpeg" || context.signal?.aborted) {
          throw error;
        }
        let rescued: JpegRescueResult;
        try {
          const jpegBytes = Buffer.from(blob.dataBase64, "base64");
          rescued = await rescueJpegToPng(jpegBytes, {
            ...(context.signal !== undefined ? { signal: context.signal } : {}),
          });
        } catch (rescueError) {
          if (context.signal?.aborted || errorCode(rescueError) === "jpeg.aborted") {
            throw new CompilerLlmError("llm.aborted", "vision request aborted", {
              endpoint: this.client.endpointLabel,
              model: this.client.model,
            });
          }
          // Fail closed: rethrow the original sanitized vision.invalid_image.
          throw error;
        }
        if (context.signal?.aborted) {
          throw new CompilerLlmError("llm.aborted", "vision request aborted", {
            endpoint: this.client.endpointLabel,
            model: this.client.model,
          });
        }
        // Exactly one PNG retry; counted before sending so failures still bill.
        context.report.modelCalls += 1;
        completion = await this.client.captionImage(
          { dataBase64: rescued.pngBase64, mimeType: "image/png", imageSha256: key },
          requestOptions,
        );
        rescue = {
          transform: rescued.transform,
          codec: rescued.codec,
          sentSha256: rescued.pngSha256,
          sentMimeType: "image/png",
          ...(rescued.partial
            ? { partial: true, mcuCoverage: rescued.mcuCoverage }
            : {}),
        };
      }

      const inputTokens = Math.max(0, Math.round(completion.usage.inputTokens));
      const outputTokens = Math.max(0, Math.round(completion.usage.outputTokens));
      context.report.inputTokens += inputTokens;
      context.report.outputTokens += outputTokens;
      const formatRetries =
        typeof completion.formatRetries === "number" && Number.isFinite(completion.formatRetries)
          ? Math.max(0, Math.floor(completion.formatRetries))
          : 0;
      if (formatRetries > 0) {
        // The retry made a real provider call too: keep billing honest.
        context.report.modelCalls += formatRetries;
        context.report.formatRetries =
          (context.report.formatRetries ?? 0) + formatRetries;
      }
      if (completion.salvagedFromProse === true) {
        context.report.salvagedFromProse =
          (context.report.salvagedFromProse ?? 0) + 1;
      }
      if (completion.salvagedFromTruncatedJson === true) {
        context.report.salvagedFromTruncatedJson =
          (context.report.salvagedFromTruncatedJson ?? 0) + 1;
      }
      /**
       * A paid caption is never thrown away because the cache write failed:
       * the evidence still records and the next run simply re-captions.
       */
      try {
        await this.store.putCachedCaption({
          scopeId: context.scopeId,
          imageSha256: key,
          modelId: this.client.model,
          promptHash:
            rescue !== undefined
              ? rescue.partial === true
                ? partialRescueCacheHash
                : rescueCacheHash
              : context.promptHash,
          captionJson:
            rescue !== undefined
              ? JSON.stringify({
                  ...completion.payload,
                  visionRescueTransform: rescue.transform,
                  visionRescueCodec: rescue.codec,
                  visionRescueSentSha256: rescue.sentSha256,
                  visionRescueSentMimeType: rescue.sentMimeType,
                  ...(rescue.partial === true
                    ? {
                        visionRescuePartial: true,
                        ...(rescue.mcuCoverage !== undefined
                          ? { visionRescueMcuCoverage: rescue.mcuCoverage }
                          : {}),
                      }
                    : {}),
                })
              : JSON.stringify(completion.payload),
          inputTokens,
          outputTokens,
        });
      } catch {
        // Cache write failure is a cost, not an image failure.
      }
      return {
        completion,
        ...(rescue !== undefined ? { rescue } : {}),
      };
    })();
    context.inFlight.set(key, pending);
    try {
      const result = await pending;
      return {
        payload: result.completion.payload,
        deduped: false,
        ...(result.rescue !== undefined ? { rescue: result.rescue } : {}),
      };
    } finally {
      context.inFlight.delete(key);
    }
  }

  /**
   * Maps one image-scoped failure onto an outcome. Abort and
   * `vision.unsupported` stop the run without blaming the image; anything else
   * is `markFailed`ed and the batch continues.
   */
  private async handleCaptionError(
    image: VisionPendingImage,
    error: unknown,
    context: {
      signal?: AbortSignal;
      report: VisionBackfillReport;
      progress: (status: "captioned" | "skipped_low_signal" | "failed", fromCache: boolean) => void;
    },
  ): Promise<VisionImageOutcome> {
    const code = errorCode(error);
    if (context.signal?.aborted || code === "llm.aborted") {
      context.report.aborted = true;
      return { kind: "aborted" };
    }
    if (code === "vision.unsupported") {
      context.report.visionUnavailable = true;
      return { kind: "vision_unavailable" };
    }

    const rawMessage = errorMessage(error);
    const missingBlob =
      /image bytes are not available/i.test(rawMessage) ||
      /missing image blob/i.test(rawMessage);
    const failureClass: VisionFailureClass =
      code === "vision.invalid_image" ||
      code === "vision.missing_blob" ||
      missingBlob
        ? "permanent"
        : "transient";
    const failureCode = code ?? "vision.error";
    const message = sanitizeVisionFailureMessage(error);
    try {
      await this.store.markFailed(image.id, message, { failureCode, failureClass });
    } catch {
      // A store that cannot record the failure must not abort the batch.
    }
    context.report.imagesFailed += 1;
    if (context.report.errors.length < 1000) {
      context.report.errors.push({ imageId: image.id, message, ...(code ? { code } : {}) });
    }
    try {
      context.progress("failed", false);
    } catch {
      // An observer that throws never breaks a paid run.
    }
    return { kind: "failed", message };
  }

  /**
   * Asserts one grounded `relation` belief per extracted relation whose exact
   * rendered line appears in the derived evidence. A rejected belief (a bad
   * quote, a scope policy, a tombstone) never fails the image.
   */
  private async assertRelationBeliefs(
    payload: VisionCaptionPayload,
    derivedEvidenceId: string,
    markdown: string,
    image: VisionPendingImage,
    scopeId: string,
  ): Promise<void> {
    const relations = payload.relations.slice(0, MAX_VISION_RELATION_BELIEFS);
    for (const relation of relations) {
      const quote = formatVisionRelationLine(relation);
      if (!markdown.includes(quote)) continue;
      const triple = [
        relation.from.toLowerCase(),
        relation.type.toLowerCase(),
        relation.to.toLowerCase(),
      ].join("\u0000");
      const claimKey = `vision.relation.${sha256Hex(triple).slice(0, 16)}`;
      try {
        await this.engine.assertBelief(
          {
            scopeId,
            kind: "relation",
            claimKey,
            content: quote,
            derivedFrom: [derivedEvidenceId],
            quotes: [quote],
            builderModel: this.client.model,
            ...(typeof this.client.endpointLabel === "string" &&
            this.client.endpointLabel.length > 0
              ? { builderEndpoint: this.client.endpointLabel }
              : {}),
            metadata: {
              parentSourceUri: image.parentSourceUri,
              imageSha256: image.imageSha256,
              visionConfidence: payload.confidence,
            },
          },
          this.signer,
        );
      } catch {
        // A rejected belief is never an image failure.
      }
    }
  }
}
