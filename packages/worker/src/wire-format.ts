/**
 * Wave 35 (W35-J1) — `cortex/extract-wire@1`: an indexed wire form for
 * extraction answers, plus the deterministic `E1..Ek` scaffold they index into.
 *
 * The Wave 34 pack already puts twelve chunks in one call, so the *output* is
 * what dominates cost: every answer re-spells entity names it has already been
 * given ("Museum of Crypto Art" three times, once per relation endpoint, once
 * per claim subject). The wire form replaces those names with the pack's
 * deterministic index:
 *
 * ```json
 * {"v":1,
 *  "e":[["N1","Exact Name","Type",["alias"],[0]]],
 *  "t":[["E1","E2","PREDICATE",0]],
 *  "c":[["E1","attribute","content","quote?",0]]}
 * ```
 *
 * Three properties make that safe:
 *
 *  - **The scaffold is deterministic.** {@link buildWireScaffold} derives
 *    `E1..Ek` from the pack itself — `primary`/`explicit` subject mentions, the
 *    curated scope entities and the Auto-KG names with `weight >= 2 || isTitle`
 *    — unions them by normalized name (mention > curated > auto-kg), ranks by
 *    `(chunkCount desc, sourceRank asc, normalizedName asc)` and caps at `24`.
 *    The same pack always yields the same refs.
 *  - **The preamble is a byte-constant prefix.** {@link EXTRACTION_WIRE_PREAMBLE}
 *    is placed *first* in the user prompt, before anything pack-specific. It is
 *    free of the two markers the prompt-fence tests scan for (`source="` and
 *    `<<<CORTEX_CHUNK`), so a wire prompt still reads as one plain block.
 *
 *    **Wave 38-2 shrank it; Wave 38.1 restores the Wave 37 wording.** The
 *    slimmer preamble dropped the explicit instruction ("answer in indexed wire
 *    form:") and the `Shape:` line and relied on the schema lines alone. Live
 *    Wave 38 + Venice A/B telemetry showed the models silently fell back to the
 *    legacy JSON answer instead: `local-agent` answered in wire form `523 → 14`
 *    times, `qwen-4-35b-a3b` `0/33`, and
 *    `deepseek-v4-1-flash-1017-uncensored` `0/33`. The legacy answers doubled
 *    output bloat and halved the beliefs written (`6,321 → 3,079`). The
 *    explicit wire-form instruction is therefore load-bearing, and the restored
 *    preamble is deliberately *not* re-shrunk.
 *  - **The decode is fail-closed and never throws.**
 *    {@link decodeExtractionWire} either returns the legacy payload untouched
 *    (`mode: "legacy"` — every pre-Wave-35 model and every mock transport keeps
 *    working byte-identically), or expands the wire into the standard
 *    `{entities, relations, claims}` shape the worker already writes, or
 *    demotes the whole answer (`mode: "wire-rejected"`) when bad refs or bad
 *    chunk indices exceed `max(3, 25% of the answer)`, so the existing
 *    bisect/retry path handles it instead of a half-mapped graph.
 *
 * The decode is a *translation*, never a writer: `WriteGateway`, the verbatim
 * quote check, `assertClaims` and Ed25519 signing stay exactly as they were.
 */

import {
  buildEntityScopedClaimKey,
  buildSurfaceResolutionIndex,
  compileSubjectMentions,
  extractAutoEntities,
  normalizeAutoEntityName,
  normalizeClaimSegment,
  type KnownEntity,
  type SurfaceResolutionIndex,
} from "@mocaos/cortex-core";

/** Ref cap of one pack's scaffold. */
export const MAX_WIRE_SCAFFOLD_ENTRIES = 24;
/** New entities one wire answer may define. */
export const MAX_WIRE_NEW_ENTITIES = 16;
/** Shortest normalized name the scaffold keeps. */
const MIN_WIRE_NAME_CHARS = 3;

/**
 * Byte-constant user-prompt prefix of every wire extraction call.
 *
 * Rules it obeys (both are asserted in `wave35-wire-format.test.ts`):
 *  - no `source="` — the same-document prompt must stay free of per-chunk
 *    `source` attributes (`wave32` asserts the single-document fence has none);
 *  - no `<<<CORTEX_CHUNK` — the fence markers belong to the evidence block only,
 *    so a regex that scans for them never sees a phantom chunk.
 */
export const EXTRACTION_WIRE_PREAMBLE = [
  "cortex/extract-wire@1 — answer in indexed wire form: exactly one JSON object, no prose.",
  'Shape: {"v":1,"e":[["N1","Exact Name","Type",["alias"],[0,2]]],"t":[["E1","E2","PREDICATE",0]],"c":[["E1","attribute","one-sentence content","exact verbatim quote from chunk",0]]}',
  'e: only entities this pack has not indexed yet — "N1", "N2", … counting up from 1, at most 16. Never redefine an E-ref.',
  "t: relations — the two endpoints are E-refs or N-refs, then a predicate from the closed Cortex relation schema, then the 0-based chunk index.",
  'c: claims — subject ref, then the attribute after "#", then the content, then the exact verbatim quote, then the 0-based chunk index.',
  'Always write the 5-slot claim ["E1","attribute","claim text","exact verbatim quote from chunk",chunk].',
  "The quote is copied character-for-character from that chunk, so the claim text may paraphrase while the quote stays exact; never drop the quote.",
  "A 4-slot claim without a quote is still accepted, but only when its content appears verbatim in the cited chunk — otherwise the claim is dropped.",
  'The chunk slot accepts the plain index: 0 or "0", never a name. In a one-chunk pack the index may be omitted.',
  "Use the lowest ref number that fits, never invent a ref, an index or a value, and omit what the evidence does not state.",
].join("\n");

/** One curated scope entity offered to the scaffold. */
export interface WireScaffoldEntity {
  id: string;
  name: string;
  kind?: string | null;
  aliases?: readonly string[];
}

/** One pre-computed mention of a chunk (the worker's coref pass shape). */
export interface WireScaffoldMention {
  surface: string;
  normalizedSurface: string;
  mentionClass: string;
  entityId?: string;
}

export interface BuildWireScaffoldInput {
  scopeId: string;
  /** The pack, in fence order: `chunks[i]` is `E`-ref chunk index `i`. */
  chunks: readonly { id: string; content: string }[];
  /** Curated scope entities (name + kind + aliases); may be empty. */
  curated?: readonly WireScaffoldEntity[];
  /** Normalized alias → entity id, exactly as the coref pass holds it. */
  aliases?: ReadonlyMap<string, string>;
  /** Optional pre-computed mentions per chunk index (skips the compile pass). */
  mentionIndex?: ReadonlyMap<number, readonly WireScaffoldMention[]>;
  /**
   * Wave D2 — pre-built surface index of `curated` + `aliases`, reused across
   * every call of one enrichment run instead of rebuilding the 2,000-entity /
   * 5,000-alias index per LLM call. {@link buildCuratedSurfaceIndex} produces
   * exactly the index this builder would have built internally.
   */
  surfaceIndex?: SurfaceResolutionIndex;
  maxEntries?: number;
}

/** One scaffold entry (`E1..Ek`). */
export interface WireScaffoldEntry {
  /** `E1`, `E2`, … — the wire ref. */
  ref: string;
  /** Canonical display name the wire ref expands to. */
  name: string;
  normalizedName: string;
  /** Cortex entity kind (`Person`, `Organization`, …). */
  kind: string;
  aliases: string[];
  /** Chunk indexes of this pack that mention the entry, ascending. */
  chunks: number[];
  /** 0 mention, 1 curated, 2 auto-kg — the union priority. */
  sourceRank: 0 | 1 | 2;
  chunkCount: number;
}

export interface WireScaffold {
  scopeId: string;
  version: 1;
  entries: WireScaffoldEntry[];
  /** Ref → entry, for the decoder. */
  byRef: ReadonlyMap<string, WireScaffoldEntry>;
}

const MAX_SCAFFOLD_KIND_CHARS = 40;
const MAX_SCAFFOLD_NAME_CHARS = 120;
const MAX_SCAFFOLD_ALIASES = 4;

/**
 * Names the scaffold never indexes: pronouns, labels, structural words and the
 * generic filler a markdown document repeats on every page. Duplicated from the
 * worker's own junk list on purpose — this module stays pure and importable
 * from tests without dragging the worker class in.
 */
const WIRE_JUNK_NAMES = new Set([
  "refined",
  "live",
  "untitled",
  "unknown",
  "none",
  "null",
  "undefined",
  "n a",
  "na",
  "the",
  "a",
  "an",
  "it",
  "they",
  "them",
  "he",
  "she",
  "we",
  "you",
  "i",
  "this",
  "that",
  "these",
  "those",
  "paragraph",
  "text",
  "document",
  "section",
  "chapter",
  "summary",
  "image",
  "figure",
  "table",
  "note",
  "example",
  "introduction",
  "overview",
  "and",
  "or",
  "of",
  "in",
  "on",
  "at",
  "to",
  "for",
  "with",
  "by",
  "from",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "also",
  "new",
  "some",
  "many",
  "very",
  "more",
  "most",
  "such",
]);

function isWireJunkName(normalized: string): boolean {
  if (normalized.length < MIN_WIRE_NAME_CHARS) return true;
  if (WIRE_JUNK_NAMES.has(normalized)) return true;
  // A pure number/date is never an entity ref: it belongs to the join-key index.
  if (/^[\d\s.,:/-]+$/u.test(normalized)) return true;
  return false;
}

function cleanName(raw: unknown, max = MAX_SCAFFOLD_NAME_CHARS): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/gu, " ").trim().slice(0, max);
}

interface ScaffoldCandidate {
  normalizedName: string;
  name: string;
  kind: string;
  aliases: Set<string>;
  chunks: Set<number>;
  sourceRank: 0 | 1 | 2;
}

/**
 * Compiles the curated scope entities into the `KnownEntity` universe the wire
 * scaffold grounds against, plus the id → entity map its mention path needs.
 * Pure and deterministic; exported (via {@link buildCuratedSurfaceIndex}) so the
 * worker can build the surface index **once per run** instead of per call.
 */
function compileCuratedUniverse(curated: readonly WireScaffoldEntity[]): {
  universe: KnownEntity[];
  curatedById: Map<string, WireScaffoldEntity>;
} {
  const universe: KnownEntity[] = [];
  const curatedById = new Map<string, WireScaffoldEntity>();
  for (const entity of curated) {
    const id = typeof entity.id === "string" && entity.id.length > 0 ? entity.id : "";
    const name = cleanName(entity.name);
    if (id.length === 0 || name.length === 0) continue;
    curatedById.set(id, entity);
    const known: KnownEntity = {
      id,
      name,
      normalizedName: normalizeAutoEntityName(name),
      ...(Array.isArray(entity.aliases) && entity.aliases.length > 0
        ? {
            aliases: entity.aliases
              .map((alias) => cleanName(alias))
              .filter((alias) => alias.length > 0),
          }
        : {}),
    };
    universe.push(known);
  }
  return { universe, curatedById };
}

function buildSurfaceIndexFor(
  universe: readonly KnownEntity[],
  aliases: ReadonlyMap<string, string>,
): SurfaceResolutionIndex | undefined {
  if (universe.length === 0) return undefined;
  try {
    return buildSurfaceResolutionIndex(universe, aliases);
  } catch {
    return undefined;
  }
}

/**
 * Wave D2 — the surface index of one curated universe, built exactly as
 * {@link buildWireScaffold} would build it internally.
 *
 * `GraphEnrichmentWorker` caches this per run: a 60k-chunk corpus used to rebuild
 * an index over up to 2,000 entities + 5,000 aliases on **every** extraction
 * call. The index is pure in `(curated, aliases)`, so one build per run (and one
 * rebuild after a merge/alias write) is byte-identical to 60k builds.
 */
export function buildCuratedSurfaceIndex(
  curated: readonly WireScaffoldEntity[],
  aliases?: ReadonlyMap<string, string>,
): SurfaceResolutionIndex | undefined {
  const { universe } = compileCuratedUniverse(
    curated.filter((entity) => typeof entity?.name === "string" && entity.name.trim().length > 0),
  );
  return buildSurfaceIndexFor(universe, aliases ?? new Map<string, string>());
}

/**
 * Builds the deterministic `E1..Ek` index of one pack.
 *
 * Pure: no I/O, no clock. The result depends only on the pack, the curated
 * universe and the optional mention index, so the same pack always produces the
 * same refs — which is exactly what lets the prompt and the decoder agree
 * without a second model call.
 */
export function buildWireScaffold(input: BuildWireScaffoldInput): WireScaffold {
  const maxEntries =
    typeof input.maxEntries === "number" && Number.isFinite(input.maxEntries)
      ? Math.max(0, Math.trunc(input.maxEntries))
      : MAX_WIRE_SCAFFOLD_ENTRIES;
  const chunks = Array.isArray(input.chunks) ? input.chunks : [];
  const curated = (input.curated ?? []).filter(
    (entity) => typeof entity?.name === "string" && entity.name.trim().length > 0,
  );
  const aliases = input.aliases ?? new Map<string, string>();

  const candidates = new Map<string, ScaffoldCandidate>();
  const consider = (
    display: string,
    chunkIndex: number,
    sourceRank: 0 | 1 | 2,
    kind?: string | null,
    alias?: string,
  ): void => {
    const name = cleanName(display);
    if (name.length === 0) return;
    const normalizedName = normalizeAutoEntityName(name);
    if (isWireJunkName(normalizedName)) return;
    const existing = candidates.get(normalizedName);
    if (existing === undefined) {
      const entry: ScaffoldCandidate = {
        normalizedName,
        name,
        kind: cleanName(kind, MAX_SCAFFOLD_KIND_CHARS) || "Concept",
        aliases: new Set<string>(),
        chunks: new Set<number>([chunkIndex]),
        sourceRank,
      };
      if (alias !== undefined) {
        const aliasName = cleanName(alias);
        if (aliasName.length >= 2 && normalizeAutoEntityName(aliasName) !== normalizedName) {
          entry.aliases.add(aliasName);
        }
      }
      candidates.set(normalizedName, entry);
      return;
    }
    existing.chunks.add(chunkIndex);
    // A stronger source wins the display name, the kind and the rank; the
    // union keeps every chunk index either source contributed.
    if (sourceRank < existing.sourceRank) {
      existing.sourceRank = sourceRank;
      existing.name = name;
      if (kind !== undefined && cleanName(kind).length > 0) {
        existing.kind = cleanName(kind, MAX_SCAFFOLD_KIND_CHARS);
      }
    }
    if (alias !== undefined) {
      const aliasName = cleanName(alias);
      if (aliasName.length >= 2 && normalizeAutoEntityName(aliasName) !== normalizedName) {
        existing.aliases.add(aliasName);
      }
    }
  };

  // ---- 1. curated universe (one index for the whole pack) --------------
  const { universe, curatedById } = compileCuratedUniverse(curated);

  const index: SurfaceResolutionIndex | undefined =
    input.surfaceIndex ?? buildSurfaceIndexFor(universe, aliases);

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    const chunk = chunks[chunkIndex];
    if (chunk === undefined) continue;
    const text = typeof chunk.content === "string" ? chunk.content : "";

    // ---- 1a. subject mentions: primary/explicit → mention, incidental → curated
    if (universe.length > 0) {
      const provided = input.mentionIndex?.get(chunkIndex);
      try {
        const mentions =
          provided !== undefined
            ? provided.map((mention) => ({ ...mention, entityId: mention.entityId ?? "" }))
            : compileSubjectMentions({
                text,
                entities: universe,
                aliases,
                ...(index !== undefined ? { index } : {}),
                ...(typeof chunk.id === "string" ? { evidenceId: chunk.id } : {}),
              });
        for (const mention of mentions) {
          const mentionClass = typeof mention.mentionClass === "string" ? mention.mentionClass : "";
          const entityId = typeof mention.entityId === "string" ? mention.entityId : "";
          const known = entityId.length > 0 ? curatedById.get(entityId) : undefined;
          if (known === undefined) continue;
          const rank: 0 | 1 = mentionClass === "primary" || mentionClass === "explicit" ? 0 : 1;
          if (mentionClass !== "primary" && mentionClass !== "explicit" && mentionClass !== "incidental") {
            continue;
          }
          consider(known.name, chunkIndex, rank, known.kind, mention.surface);
        }
      } catch {
        // A mention-compile failure only costs refs; the wire still works.
      }
    }

    // ---- 2. auto-kg names: strong or title only ------------------------
    try {
      for (const mention of extractAutoEntities(text)) {
        if (!(mention.weight >= 2 || mention.isTitle)) continue;
        consider(mention.displayName, chunkIndex, 2, "Concept");
      }
    } catch {
      // The Auto-KG extractor is an optimisation for the scaffold.
    }
  }

  const ranked = [...candidates.values()].sort((left, right) => {
    const leftCount = left.chunks.size;
    const rightCount = right.chunks.size;
    if (leftCount !== rightCount) return rightCount - leftCount;
    if (left.sourceRank !== right.sourceRank) return left.sourceRank - right.sourceRank;
    return left.normalizedName < right.normalizedName
      ? -1
      : left.normalizedName > right.normalizedName
        ? 1
        : 0;
  });

  const entries: WireScaffoldEntry[] = [];
  const byRef = new Map<string, WireScaffoldEntry>();
  for (const candidate of ranked.slice(0, maxEntries)) {
    const entry: WireScaffoldEntry = {
      ref: `E${entries.length + 1}`,
      name: candidate.name,
      normalizedName: candidate.normalizedName,
      kind: candidate.kind,
      aliases: [...candidate.aliases].sort().slice(0, MAX_SCAFFOLD_ALIASES),
      chunks: [...candidate.chunks].sort((left, right) => left - right),
      sourceRank: candidate.sourceRank,
      chunkCount: candidate.chunks.size,
    };
    entries.push(entry);
    byRef.set(entry.ref, entry);
  }

  return {
    scopeId: input.scopeId,
    version: 1,
    entries,
    byRef,
  };
}

/**
 * Renders the scaffold as the second prompt block (after
 * {@link EXTRACTION_WIRE_PREAMBLE}, before the pack-specific header).
 *
 * Entity names and aliases come from *untrusted document text*, so they are
 * sanitized before they reach the prompt: `"`, `<` and `>` are removed, which
 * makes it impossible for a document to inject a `source="` attribute or a
 * `<<<CORTEX_CHUNK_` fence marker into the scaffold. Together with the
 * preamble this keeps the block free of both markers the prompt-fence scanners
 * of the existing worker tests look for.
 */
export function renderWireScaffoldBlock(scaffold: WireScaffold): string {
  const lines: string[] = ["E-index of this pack (reuse these refs, never redefine one):"];
  if (scaffold.entries.length === 0) {
    lines.push("(nothing indexed yet — define every entity you need as N1, N2, …)");
    return lines.join("\n");
  }
  const safe = (value: string): string =>
    value.replace(/["<>]/gu, "").replace(/\s+/gu, " ").trim();
  for (const entry of scaffold.entries) {
    const aliasList = entry.aliases
      .map((alias) => safe(alias))
      .filter((alias) => alias.length > 0);
    const aliases = aliasList.length > 0 ? ` aliases=${aliasList.join("|")}` : "";
    const chunks = entry.chunks.length > 0 ? ` chunks=${entry.chunks.join(",")}` : "";
    lines.push(`${entry.ref} ${safe(entry.name)} (${safe(entry.kind)})${chunks}${aliases}`);
  }
  return lines.join("\n");
}

/** Decode modes. `legacy` is the untouched pre-Wave-35 answer. */
export type WireDecodeMode = "legacy" | "wire" | "wire-rejected";

export interface WireDecodeCounters {
  /** Entities emitted from refs (scaffold refs used + new `N` entities). */
  entities: number;
  relations: number;
  claims: number;
  /** New `N` entities the answer defined (`0` in legacy mode). */
  newEntities: number;
  /** Scaffold `E` refs the answer actually used. */
  scaffoldRefsUsed: number;
  /** Unknown refs, malformed entries and redefined `E` refs. */
  droppedRefs: number;
  /** Chunk indexes outside the pack. */
  wireBadChunk: number;
  /** 4-slot claims whose content was not verbatim in the cited chunk. */
  quoteDropped: number;
  /** Entries dropped for an empty name/content/attribute. */
  droppedItems: number;
}

export interface WireDecodedExtraction {
  mode: WireDecodeMode;
  /**
   * The standard `{entities, relations, claims}` payload. In `legacy` mode this
   * is the caller's own object (identity); in `wire-rejected` mode it is empty.
   */
  payload: Record<string, unknown>;
  counters: WireDecodeCounters;
  /** Why the answer was demoted (`null` unless `mode === "wire-rejected"`). */
  rejection: { droppedRefs: number; wireBadChunk: number; threshold: number } | null;
}

export interface DecodeExtractionWireOptions {
  /** The pack's chunk texts in fence order; `chunkTexts[i]` is chunk `i`. */
  chunkTexts: readonly string[];
  maxNewEntities?: number;
  /**
   * Wave 40B — true when the pack carries chunks from more than one document.
   *
   * A multi-document pack has no same-document implication: an empty or
   * blanket chunk list must be resolved from the text itself, otherwise one
   * entity is linked to every unrelated document of the call.
   */
  isMultiDocument?: boolean;
  /**
   * Optional precomputed grounding index of `chunkTexts`. The worker builds it
   * once per batch; without it the decoder normalizes the pack once itself, so
   * the plain `chunkTexts` signature stays valid.
   */
  chunkTextIndex?: GroundingTextIndex;
}

/** Names shorter than or equal to this need Unicode word boundaries. */
const SHORT_GROUNDING_NAME_CHARS = 4;

/** NFKC + lowercase + whitespace collapse; the case-insensitive normalization. */
function normalizeGroundingText(text: unknown): string {
  if (typeof text !== "string") return "";
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

/** NFKC + whitespace collapse with case preserved (short acronym grounding). */
function normalizeCaseSensitiveGroundingText(text: unknown): string {
  if (typeof text !== "string") return "";
  return text.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

/** Punctuation/hyphen variation fallback: every non-alphanumeric run → one space. */
function foldedGroundingText(text: string): string {
  return text.replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/gu, " ").trim();
}

function escapeGroundingRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function wordBoundaryPattern(surface: string): RegExp {
  return new RegExp(
    `(?<![\\p{L}\\p{N}])${escapeGroundingRegExp(surface)}(?![\\p{L}\\p{N}])`,
    "u",
  );
}

/**
 * Pre-normalized chunk texts of one pack.
 *
 * Wave 40B (perf): a single batch grounds dozens of entity/relation/claim
 * surfaces against the same chunks. Building this once avoids re-running NFKC
 * and lowercasing the same twelve chunks forty-plus times per call.
 */
export interface GroundingTextIndex {
  readonly chunkCount: number;
  /** NFKC + lowercase + whitespace collapsed. */
  readonly normalized: readonly string[];
  /** NFKC + whitespace collapsed, case preserved. */
  readonly caseSensitive: readonly string[];
  /** `normalized` with every punctuation/hyphen run folded to one space. */
  readonly punctuationFolded: readonly string[];
  /** `caseSensitive` with periods removed (`U.S.` → `US`). */
  readonly noDotsCaseSensitive: readonly string[];
}

export function buildGroundingTextIndex(
  chunkTexts: readonly string[],
): GroundingTextIndex {
  const texts = Array.isArray(chunkTexts) ? chunkTexts : [];
  return {
    chunkCount: texts.length,
    normalized: texts.map((text) => normalizeGroundingText(text)),
    caseSensitive: texts.map((text) => normalizeCaseSensitiveGroundingText(text)),
    punctuationFolded: texts.map((text) => foldedGroundingText(normalizeGroundingText(text))),
    noDotsCaseSensitive: texts.map((text) =>
      normalizeCaseSensitiveGroundingText(text).replace(/\./gu, ""),
    ),
  };
}

function isGroundingTextIndex(value: unknown): value is GroundingTextIndex {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Partial<GroundingTextIndex>;
  return (
    typeof candidate.chunkCount === "number" &&
    Array.isArray(candidate.normalized) &&
    Array.isArray(candidate.caseSensitive) &&
    Array.isArray(candidate.punctuationFolded) &&
    Array.isArray(candidate.noDotsCaseSensitive)
  );
}

interface GroundingSurface {
  /** NFKC + lowercase + whitespace collapsed. */
  normalized: string;
  /** NFKC + whitespace collapsed, case preserved. */
  caseSensitive: string;
  /**
   * A 2–4 letter all-caps surface (`US`, `UK`, `EU`, `CR`, `AI`, `EMI`).
   *
   * Those are far more often acronyms than lowercase words, so they are
   * matched case-sensitively: `US` must not ground on `between us`.
   */
  shortAllCaps: boolean;
}

function isShortAllCapsSurface(caseSensitive: string): boolean {
  const letters = caseSensitive.replace(/[^\p{L}]/gu, "");
  if (letters.length < 2 || letters.length > SHORT_GROUNDING_NAME_CHARS) return false;
  return /^\p{Lu}+$/u.test(letters);
}

function buildGroundingSurfaces(names: readonly string[]): GroundingSurface[] {
  const surfaces: GroundingSurface[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(names) ? names : []) {
    const normalized = normalizeGroundingText(raw);
    // A single character is never a trustworthy surface: it would ground on a
    // pronoun or an initial in almost every chunk.
    if (normalized.length < 2) continue;
    const caseSensitive = normalizeCaseSensitiveGroundingText(raw);
    const key = `${normalized}\u0000${caseSensitive}`;
    if (seen.has(key)) continue;
    seen.add(key);
    surfaces.push({
      normalized,
      caseSensitive,
      shortAllCaps: isShortAllCapsSurface(caseSensitive),
    });
  }
  return surfaces;
}

/**
 * True when one normalized surface appears in one indexed chunk.
 *
 * Short all-caps acronyms are matched case-sensitively against the
 * NFKC-normalized (not lowercased) text and its dot-stripped variant, so `US`
 * matches `US` and `U.S.` but never `between us`. Every other short name
 * (`<= 4` characters) keeps the case-insensitive Unicode word-boundary match,
 * so `CR` never matches `across` and `EMI` never matches `emission`. Longer
 * names keep the case-folded substring match; a multi-word name that fails the
 * literal match (hyphen/punctuation variance, `five-replica` vs
 * `five replica`) is matched on punctuation-folded text with word boundaries.
 */
function isGroundedSurfaceAt(
  surface: GroundingSurface,
  index: GroundingTextIndex,
  chunkIndex: number,
): boolean {
  const normalizedText = index.normalized[chunkIndex] ?? "";
  if (normalizedText.length === 0) return false;
  if (surface.shortAllCaps) {
    const caseText = index.caseSensitive[chunkIndex] ?? "";
    if (wordBoundaryPattern(surface.caseSensitive).test(caseText)) return true;
    const noDotsSurface = surface.caseSensitive.replace(/\./gu, "");
    const noDotsText = index.noDotsCaseSensitive[chunkIndex] ?? "";
    if (
      noDotsSurface.length > 0 &&
      noDotsText !== caseText &&
      wordBoundaryPattern(noDotsSurface).test(noDotsText)
    ) {
      return true;
    }
    return false;
  }
  const name = surface.normalized;
  if (name.length <= SHORT_GROUNDING_NAME_CHARS) {
    return wordBoundaryPattern(name).test(normalizedText);
  }
  if (normalizedText.includes(name)) return true;
  if (!name.includes(" ")) return false;
  const foldedName = foldedGroundingText(name);
  if (foldedName.length === 0) return false;
  return wordBoundaryPattern(foldedName).test(index.punctuationFolded[chunkIndex] ?? "");
}

/**
 * Wave 40B — deterministic text grounding of one entity's surfaces.
 *
 * Returns the ascending chunk indexes of `chunkTexts` whose text contains the
 * canonical `name` or one of its `aliases`, normalized (NFKC/lowercase/
 * whitespace) and, for short names, matched on Unicode word boundaries. Short
 * all-caps acronyms are case-sensitive (`US` ≠ `us`). Pure, synchronous and
 * Unicode-safe: no dataset name, corpus heuristic or clock is involved.
 *
 * `chunkTexts` accepts either the raw pack or a precomputed
 * {@link GroundingTextIndex}; passing the index is the batched fast path and
 * the raw `string[]` signature stays backwards-compatible.
 */
export function findGroundedChunkIndexes(
  names: readonly string[],
  chunkTexts: readonly string[] | GroundingTextIndex,
): number[] {
  const index = isGroundingTextIndex(chunkTexts)
    ? chunkTexts
    : buildGroundingTextIndex(chunkTexts);
  const surfaces = buildGroundingSurfaces(names);
  if (surfaces.length === 0 || index.chunkCount === 0) return [];
  const grounded: number[] = [];
  for (let chunkIndex = 0; chunkIndex < index.chunkCount; chunkIndex += 1) {
    for (const surface of surfaces) {
      if (isGroundedSurfaceAt(surface, index, chunkIndex)) {
        grounded.push(chunkIndex);
        break;
      }
    }
  }
  return grounded;
}

export interface GroundEntityProvenanceOptions {
  /** True when the batch carries more than one document. */
  isMultiDocument: boolean;
  /**
   * Chunk indexes of verbatim claims (or relation tuples) that referenced the
   * entity. They are already verified by the caller, so they may confirm
   * provenance the text itself cannot (a translated/canonicalized name).
   */
  claimOrRelationChunks?: readonly number[];
}

/**
 * Wave 40B — the one provenance rule for entities and relations.
 *
 * Single-document packs are faithful to pre-Wave-40: declared indexes win; an
 * omitted/empty slot narrows to the chunks the surface actually grounds; when
 * no surface grounds it falls back to verbatim claim/relation chunks; and only
 * a pack with no signal at all credits every chunk (all chunks are the same
 * document, so the credit is honest). Grounding deliberately outranks a
 * mis-indexed relation tuple: literal text presence in chunk 1 beats a tuple
 * that cited chunk 0.
 *
 * Multi-document packs never fall back to every chunk. Declared indexes are
 * intersected with the chunks the text actually grounds (or a verbatim claim
 * confirms); a model that printed the wrong index falls back to the grounded
 * chunk instead of poisoning another document, and an entity the text cannot
 * ground *and* no verbatim claim confirms is left with no provenance rather
 * than linking it to every unrelated document of the call.
 */
export function groundEntityChunkIndexes(
  declaredChunks: readonly number[],
  names: readonly string[],
  chunkTexts: readonly string[] | GroundingTextIndex,
  options: GroundEntityProvenanceOptions,
): number[] {
  const index = isGroundingTextIndex(chunkTexts)
    ? chunkTexts
    : buildGroundingTextIndex(chunkTexts);
  const chunkCount = index.chunkCount;
  const validIndexes = (value: readonly number[] | undefined): number[] => {
    const unique = new Set<number>();
    for (const raw of Array.isArray(value) ? value : []) {
      if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
      const indexValue = Math.trunc(raw);
      if (indexValue < 0 || indexValue >= chunkCount) continue;
      unique.add(indexValue);
    }
    return [...unique].sort((left, right) => left - right);
  };
  const declared = validIndexes(declaredChunks);
  const verified = validIndexes(options.claimOrRelationChunks);
  const allChunks = Array.from({ length: chunkCount }, (_, chunkIndex) => chunkIndex);

  if (options.isMultiDocument !== true) {
    if (declared.length > 0) return declared;
    const groundedSameDoc = findGroundedChunkIndexes(names, index);
    if (groundedSameDoc.length > 0) return groundedSameDoc;
    if (verified.length > 0) return verified;
    return allChunks;
  }

  const grounded = findGroundedChunkIndexes(names, index);
  const verifiedSupport = [...new Set([...grounded, ...verified])].sort(
    (left, right) => left - right,
  );

  if (declared.length > 0) {
    if (grounded.length > 0) {
      const confirmed = declared.filter(
        (index) => grounded.includes(index) || verified.includes(index),
      );
      // A wrong declared index (e.g. `[0]` for an entity that only appears in
      // chunk 2) is repaired onto the grounded chunk; it never keeps the wrong
      // document.
      return confirmed.length > 0 ? confirmed : grounded;
    }
    // A translated/canonicalized surface is not literally in the text. A
    // narrow declaration is trusted; a blanket `[0..n-1]` needs a verbatim
    // claim/relation to confirm it, otherwise it is phantom provenance.
    if (declared.length < chunkCount) return declared;
    if (verifiedSupport.length > 0) return verifiedSupport;
    return [];
  }

  if (grounded.length > 0) return grounded;
  if (verified.length > 0) return verified;
  // Never `chunkTexts.map((_, index) => index)` on a multi-document pack.
  return [];
}

function emptyCounters(): WireDecodeCounters {
  return {
    entities: 0,
    relations: 0,
    claims: 0,
    newEntities: 0,
    scaffoldRefsUsed: 0,
    droppedRefs: 0,
    wireBadChunk: 0,
    quoteDropped: 0,
    droppedItems: 0,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function chunkIndexOf(value: unknown, chunkCount: number): number | undefined {
  /**
   * Wave 36 — the chunk slot is *tolerant of the shapes a small model writes*,
   * because a rejected index demoted the whole answer and cost a bisection:
   *
   *  - a finite number (`0`),
   *  - an integer string (`"0"`),
   *  - a one-element array (`[0]` / `["0"]`) — the model copied the `e[4]`
   *    shape it was shown into `t[3]` / `c[3|4]`.
   *
   * Every accepted value still has to land inside `[0, chunkCount)`.
   */
  const coerce = (raw: unknown, depth: number): number | undefined => {
    if (typeof raw === "number" && Number.isFinite(raw)) {
      const index = Math.trunc(raw);
      return index >= 0 && index < chunkCount ? index : undefined;
    }
    if (typeof raw === "string" && /^\s*\d+\s*$/u.test(raw)) {
      const index = Number.parseInt(raw.trim(), 10);
      return Number.isFinite(index) && index >= 0 && index < chunkCount ? index : undefined;
    }
    if (Array.isArray(raw) && depth < 2) {
      for (const item of raw) {
        const index = coerce(item, depth + 1);
        if (index !== undefined) return index;
      }
    }
    return undefined;
  };
  const index = coerce(value, 0);
  if (index !== undefined) return index;
  /**
   * A one-chunk pack has exactly one possible provenance, so an omitted slot
   * (`undefined`, `null`, `[]`) is unambiguous: the only observable failure of
   * a 1-chunk window was this empty slot, and rejecting it booked the chunk
   * failed for no information gain.
   */
  if (chunkCount === 1 && (value === undefined || value === null)) return 0;
  if (chunkCount === 1 && Array.isArray(value) && value.length === 0) return 0;
  return undefined;
}

/**
 * True when the payload is a legacy extraction answer (or nothing usable).
 *
 * Precedence, in order:
 *
 *  1. `v === 1` — the model asked for the wire form even if it also emitted an
 *     `entities` array.
 *  2. **Any** non-empty legacy array — a real `{entities, relations, claims}`
 *     answer.
 *  3. **Any** non-empty `e`/`t`/`c` array — the wire form. This outranks the
 *     *presence* of empty legacy arrays, because a salvaged wire completion is
 *     exactly `{entities: [], relations: [], claims: [], t: [...]}`; treating it
 *     as legacy would silently discard the recovered tuples.
 *  4. Nothing usable — legacy, so the caller's existing empty-payload handling
 *     applies.
 */
function isLegacyPayload(payload: Record<string, unknown>): boolean {
  if (payload.v === 1) return false;
  const legacyNonEmpty =
    (Array.isArray(payload.entities) && payload.entities.length > 0) ||
    (Array.isArray(payload.relations) && payload.relations.length > 0) ||
    (Array.isArray(payload.claims) && payload.claims.length > 0);
  if (legacyNonEmpty) return true;
  const wireNonEmpty =
    (Array.isArray(payload.e) && payload.e.length > 0) ||
    (Array.isArray(payload.t) && payload.t.length > 0) ||
    (Array.isArray(payload.c) && payload.c.length > 0);
  if (wireNonEmpty) return false;
  return true;
}

/**
 * Translates one extraction answer into the standard payload.
 *
 * Never throws: a non-object payload is `legacy` (the caller's existing
 * empty-payload handling applies), a truncated mess is either decoded as far as
 * it goes or demoted, and every counter is exact.
 */
export function decodeExtractionWire(
  payload: Record<string, unknown> | undefined,
  scaffold: WireScaffold,
  options: DecodeExtractionWireOptions,
): WireDecodedExtraction {
  const counters = emptyCounters();
  const record = asRecord(payload);
  if (record === undefined) {
    return {
      mode: "legacy",
      payload: payload ?? {},
      counters,
      rejection: null,
    };
  }
  if (isLegacyPayload(record)) {
    return { mode: "legacy", payload: record, counters, rejection: null };
  }

  const chunkTexts = Array.isArray(options.chunkTexts) ? options.chunkTexts : [];
  const chunkCount = chunkTexts.length;
  // Wave 40B (perf): normalize the pack once per answer, not once per tuple.
  const groundingIndex =
    options.chunkTextIndex !== undefined
      ? options.chunkTextIndex
      : buildGroundingTextIndex(chunkTexts);
  const maxNewEntities =
    typeof options.maxNewEntities === "number" && Number.isFinite(options.maxNewEntities)
      ? Math.max(0, Math.trunc(options.maxNewEntities))
      : MAX_WIRE_NEW_ENTITIES;
  const isMultiDocument = options.isMultiDocument === true;

  /**
   * Ref → chunk indexes a verbatim claim or an accepted relation attributed to
   * it. Used as confirmed provenance when the entity's own surface form is a
   * translation/alias the literal text cannot ground.
   */
  const referencedChunksByRef = new Map<string, Set<number>>();
  const addReferencedChunk = (ref: string, chunk: number): void => {
    const existing = referencedChunksByRef.get(ref);
    if (existing === undefined) referencedChunksByRef.set(ref, new Set<number>([chunk]));
    else existing.add(chunk);
  };

  const eEntries = asArray(record.e);
  const tEntries = asArray(record.t);
  const cEntries = asArray(record.c);

  /** Ref → resolved entity (scaffold entry or a newly defined `N` ref). */
  const refs = new Map<
    string,
    { name: string; kind: string; aliases: string[]; chunks: number[]; fromScaffold: boolean; key: string }
  >();
  /**
   * Normalized display name → canonical ref, used only as a *fallback* when the
   * model wrote a literal entity name instead of its ref. The scaffold is
   * seeded first, so a canonical name always outranks a new `N` definition.
   */
  const refsByName = new Map<string, string>();
  for (const [ref, entry] of scaffold.byRef) {
    refs.set(ref, {
      name: entry.name,
      kind: entry.kind,
      aliases: [...entry.aliases],
      chunks: [...entry.chunks],
      fromScaffold: true,
      key: entry.ref,
    });
    const normalized = normalizeAutoEntityName(entry.name);
    if (normalized.length >= 2 && !refsByName.has(normalized)) refsByName.set(normalized, ref);
  }

  // ---- e: new entities -------------------------------------------------
  let newEntities = 0;
  for (const raw of eEntries) {
    const entry = asArray(raw);
    if (entry.length === 0) {
      counters.droppedRefs += 1;
      continue;
    }
    const refRaw = asString(entry[0])?.trim() ?? "";
    const name = cleanName(entry[1]);
    if (refRaw.length === 0 || name.length === 0) {
      counters.droppedItems += 1;
      continue;
    }
    // A scaffold ref is canonical: an answer may use E1, never redefine it.
    // A *harmless echo* (`["E1","Meridian Vault",…]` re-declaring the exact
    // scaffold name) carries no information: the canonical entry stays
    // authoritative and it is not ref noise, so it is ignored silently. A
    // different name under an `E` ref is still a redefinition (droppedRefs).
    if (/^e\d+$/iu.test(refRaw)) {
      const ref = refRaw.toUpperCase();
      const canonical = refs.get(ref);
      if (
        canonical !== undefined &&
        canonical.fromScaffold === true &&
        normalizeAutoEntityName(name) === normalizeAutoEntityName(canonical.name)
      ) {
        continue;
      }
      counters.droppedRefs += 1;
      continue;
    }
    if (!/^n\d+$/iu.test(refRaw)) {
      counters.droppedRefs += 1;
      continue;
    }
    const ref = refRaw.toUpperCase();
    if (refs.has(ref) && refs.get(ref)?.fromScaffold !== true) {
      counters.droppedRefs += 1;
      continue;
    }
    if (newEntities >= maxNewEntities) {
      // An over-cap definition is waste, not ref noise: counting it as
      // `droppedRefs` would demote an otherwise clean answer for exceeding a
      // soft cap, which the fail-closed gate is not for.
      counters.droppedItems += 1;
      continue;
    }
    const chunks: number[] = [];
    let badChunk = false;
    const chunkValues = asArray(entry[4]);
    if (chunkValues.length === 0) {
      // Wave 36: an omitted chunk slot (`[]`/`null`/`undefined`) is unambiguous
      // when the pack carries exactly one chunk, so it defaults to `0` instead
      // of leaving the new entity with no provenance at all.
      const index = chunkIndexOf(entry[4], chunkCount);
      if (index !== undefined) chunks.push(index);
    }
    for (const value of chunkValues) {
      const index = chunkIndexOf(value, chunkCount);
      if (index === undefined) {
        badChunk = true;
        continue;
      }
      if (!chunks.includes(index)) chunks.push(index);
    }
    if (badChunk && chunks.length === 0) counters.wireBadChunk += 1;
    const kind = cleanName(entry[2], MAX_SCAFFOLD_KIND_CHARS) || "Concept";
    const aliases = asArray(entry[3])
      .map((alias) => cleanName(alias))
      .filter((alias) => alias.length >= 2)
      .slice(0, MAX_SCAFFOLD_ALIASES);
    refs.set(ref, {
      name,
      kind,
      aliases,
      chunks: chunks.sort((left, right) => left - right),
      fromScaffold: false,
      key: ref,
    });
    const normalizedNewName = normalizeAutoEntityName(name);
    if (normalizedNewName.length >= 2 && !refsByName.has(normalizedNewName)) {
      refsByName.set(normalizedNewName, ref);
    }
    newEntities += 1;
    counters.newEntities += 1;
  }

  /**
   * Resolves one endpoint/subject to a ref entry.
   *
   * Order: the canonical ref (case-insensitive) first; then, only when the
   * value is **not** ref-shaped, a literal entity name normalised onto the
   * scaffold/`N` name index. Small models routinely write `"Katherine
   * Mansfield"` where the answer shape asked for `"N1"`; dropping those tuples
   * lost valid graph edges, while the name is unambiguous inside one answer.
   */
  const resolveRef = (
    value: unknown,
  ): { entry: { name: string; kind: string; aliases: string[]; chunks: number[]; fromScaffold: boolean; key: string }; key: string } | undefined => {
    const refRaw = asString(value)?.trim() ?? "";
    if (refRaw.length === 0) return undefined;
    const ref = refRaw.toUpperCase();
    const direct = refs.get(ref);
    if (direct !== undefined) return { entry: direct, key: direct.key };
    if (/^[en]\d+$/iu.test(refRaw)) return undefined;
    const normalized = normalizeAutoEntityName(refRaw);
    if (normalized.length < 2) return undefined;
    const named = refsByName.get(normalized);
    if (named === undefined) return undefined;
    const entry = refs.get(named);
    return entry === undefined ? undefined : { entry, key: entry.key };
  };

  const usedScaffoldRefs = new Set<string>();

  // ---- t: relations ----------------------------------------------------
  const relations: Array<{ source: string; target: string; predicate: string; chunks: number[] }> = [];
  for (const raw of tEntries) {
    const entry = asArray(raw);
    if (entry.length === 0) {
      counters.droppedRefs += 1;
      continue;
    }
    const source = resolveRef(entry[0]);
    const target = resolveRef(entry[1]);
    const predicate = asString(entry[2])?.trim() ?? "";
    if (source === undefined || target === undefined || predicate.length === 0) {
      counters.droppedRefs += 1;
      continue;
    }
    const chunk = chunkIndexOf(entry[3], chunkCount);
    if (entry.length > 3 && chunk === undefined) {
      // Exact provenance: a relation with an out-of-range chunk is dropped
      // instead of being credited to the whole pack.
      counters.wireBadChunk += 1;
      continue;
    }
    let relationChunks: number[] = chunk !== undefined ? [chunk] : [];
    if (isMultiDocument) {
      /**
       * Wave 40B — verify a multi-document relation against the text before it
       * is credited. A relation whose two endpoints never co-occur in one
       * chunk is a batch-boundary hallucination (an entity from document A
       * joined to one from document B), so it is dropped cleanly as a
       * `droppedItem` — not `wireBadChunk`, which would demote a healthy
       * four-document answer.
       */
      const unionScaffold = (grounded: number[], ref: { fromScaffold: boolean; chunks: number[] }): number[] => {
        if (!ref.fromScaffold) return grounded;
        return [...new Set([...grounded, ...ref.chunks])].sort((left, right) => left - right);
      };
      const srcGrounded = unionScaffold(
        findGroundedChunkIndexes(
          [source.entry.name, ...source.entry.aliases],
          groundingIndex,
        ),
        source.entry,
      );
      const dstGrounded = unionScaffold(
        findGroundedChunkIndexes(
          [target.entry.name, ...target.entry.aliases],
          groundingIndex,
        ),
        target.entry,
      );
      if (srcGrounded.length > 0 && dstGrounded.length > 0) {
        const shared = srcGrounded.filter((index) => dstGrounded.includes(index));
        if (shared.length === 0) {
          counters.droppedItems += 1;
          continue;
        }
        if (chunk !== undefined && !shared.includes(chunk)) {
          // The model typed the wrong index: point at the chunk both endpoints
          // actually appear in.
          relationChunks = [shared[0] as number];
        } else if (chunk === undefined) {
          relationChunks = [...shared];
        }
      } else if (chunk === undefined) {
        const groundedSide = srcGrounded.length > 0 ? srcGrounded : dstGrounded;
        if (groundedSide.length === 0) {
          counters.droppedItems += 1;
          continue;
        }
        relationChunks = [...groundedSide];
      }
    }
    if (source.entry.fromScaffold) usedScaffoldRefs.add(source.key);
    if (target.entry.fromScaffold) usedScaffoldRefs.add(target.key);
    for (const index of relationChunks) {
      addReferencedChunk(source.key, index);
      addReferencedChunk(target.key, index);
    }
    relations.push({
      source: source.entry.name,
      target: target.entry.name,
      predicate: predicate.toUpperCase().replace(/[^A-Z0-9]+/gu, "_").replace(/^_+|_+$/gu, ""),
      chunks: relationChunks,
    });
  }

  // ---- c: claims -------------------------------------------------------
  const claims: Array<{
    claimKey: string;
    kind: string;
    content: string;
    quote: string;
    chunk: number;
  }> = [];
  for (const raw of cEntries) {
    const entry = asArray(raw);
    if (entry.length === 0) {
      counters.droppedRefs += 1;
      continue;
    }
    const subject = resolveRef(entry[0]);
    let attribute = cleanName(entry[1], 120);
    const content = cleanName(entry[2], 600);
    if (subject === undefined) {
      counters.droppedRefs += 1;
      continue;
    }
    /**
     * Wave 36 — the model sometimes copies the claim key into the attribute
     * slot (`["N2","gochujang#scoville_range",…]`). The subject is already the
     * claim's subject, so one leading `<subject>#` is stripped and the stored
     * key becomes `gochujang#scoville_range` instead of a double-prefixed key.
     */
    const subjectSegment = normalizeClaimSegment(subject.entry.name);
    const attributeHash = attribute.indexOf("#");
    if (
      subjectSegment.length > 0 &&
      attributeHash > 0 &&
      normalizeClaimSegment(attribute.slice(0, attributeHash)) === subjectSegment
    ) {
      attribute = cleanName(attribute.slice(attributeHash + 1), 120);
    }
    if (attribute.length === 0 || content.length === 0) {
      counters.droppedItems += 1;
      continue;
    }
    const fiveSlot = entry.length >= 5;
    const chunkRaw = fiveSlot ? entry[4] : entry[3];
    const chunk = chunkIndexOf(chunkRaw, chunkCount);
    if (chunk === undefined) {
      counters.wireBadChunk += 1;
      continue;
    }
    if (subject.entry.fromScaffold) usedScaffoldRefs.add(subject.key);

    let quote: string;
    if (fiveSlot) {
      // The verbatim check stays where it always was (assertClaims); the wire
      // only validates the chunk index it was handed.
      quote = asString(entry[3])?.trim() ?? "";
      if (quote.length === 0) {
        counters.quoteDropped += 1;
        continue;
      }
    } else {
      const text = typeof chunkTexts[chunk] === "string" ? (chunkTexts[chunk] as string) : "";
      if (!text.includes(content)) {
        counters.quoteDropped += 1;
        continue;
      }
      quote = content;
    }
    // Provenance confirmation is stricter than claim acceptance: only a chunk
    // that verbatim contains the quote may credit the subject. A fabricated
    // quote credits nothing; a mis-indexed quote credits the chunk that
    // actually contains it (never the document the model miscited). The claim
    // itself still flows to `assertClaims`, which owns verbatim
    // rejection/re-attribution exactly as before.
    if (fiveSlot) {
      const citedText =
        typeof chunkTexts[chunk] === "string" ? (chunkTexts[chunk] as string) : "";
      if (citedText.includes(quote)) {
        addReferencedChunk(subject.key, chunk);
      } else {
        for (let matched = 0; matched < chunkTexts.length; matched += 1) {
          if (matched === chunk) continue;
          const text =
            typeof chunkTexts[matched] === "string" ? (chunkTexts[matched] as string) : "";
          if (!text.includes(quote)) continue;
          addReferencedChunk(subject.key, matched);
          break;
        }
      }
    } else {
      addReferencedChunk(subject.key, chunk);
    }

    const claimKey =
      buildEntityScopedClaimKey(subject.entry.name, attribute) ??
      `${normalizeAutoEntityName(subject.entry.name).replace(/\s+/gu, "_")}#${attribute
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, "_")
        .replace(/^_+|_+$/gu, "")}`;
    if (typeof claimKey !== "string" || !claimKey.includes("#")) {
      counters.droppedItems += 1;
      continue;
    }
    claims.push({
      claimKey,
      kind: "fact",
      content,
      quote,
      chunk,
    });
  }

  const threshold = Math.max(3, Math.ceil(0.25 * (tEntries.length + cEntries.length)));
  if (counters.droppedRefs + counters.wireBadChunk > threshold) {
    return {
      mode: "wire-rejected",
      payload: { entities: [], relations: [], claims: [] },
      counters,
      rejection: {
        droppedRefs: counters.droppedRefs,
        wireBadChunk: counters.wireBadChunk,
        threshold,
      },
    };
  }

  // ---- emit the standard shape ----------------------------------------
  // A new `N` entity is the answer's own content, so it is always emitted (it
  // carries the aliases/kind the model chose); a scaffold `E` ref is only
  // emitted when the answer actually used it, so an untouched ref costs no
  // entity write and no phantom per-chunk yield.
  const entities: Array<{ name: string; type: string; aliases: string[]; chunks: number[] }> = [];
  const emitted = new Set<string>();
  const emit = (ref: string): void => {
    if (emitted.has(ref)) return;
    const entry = refs.get(ref);
    if (entry === undefined) return;
    emitted.add(ref);
    /**
     * Wave 40B — a scaffold `E` entry already carries per-chunk provenance
     * computed by `buildWireScaffold` scanning each individual chunk, so it is
     * exact as-is. A new `N` entry's chunk slot is model-authored and may be
     * omitted, wrong, or a blanket `[0..n-1]`; ground it against the text on a
     * multi-document pack instead of trusting it.
     */
    const chunks = entry.fromScaffold
      ? [...entry.chunks]
      : groundEntityChunkIndexes(
          entry.chunks,
          [entry.name, ...entry.aliases],
          groundingIndex,
          {
            isMultiDocument,
            claimOrRelationChunks: [...(referencedChunksByRef.get(ref) ?? [])],
          },
        );
    entities.push({
      name: entry.name,
      type: entry.kind,
      aliases: [...entry.aliases],
      chunks,
    });
  };
  const newRefs = [...refs.entries()]
    .filter(([, entry]) => !entry.fromScaffold)
    .map(([ref]) => ref)
    .sort();
  for (const ref of [...usedScaffoldRefs, ...newRefs].sort()) emit(ref);

  counters.entities = entities.length;
  counters.relations = relations.length;
  counters.claims = claims.length;
  counters.scaffoldRefsUsed = usedScaffoldRefs.size;

  return {
    mode: "wire",
    payload: {
      v: 1,
      entities,
      relations,
      claims,
    },
    counters,
    rejection: null,
  };
}
