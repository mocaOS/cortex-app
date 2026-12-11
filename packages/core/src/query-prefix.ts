/**
 * Asymmetric, instruction-aware query formatting for retrieval embedders.
 *
 * Several public embedding families expect a *query-side* instruction or role
 * prefix while their *document side* stays raw. Mixing the two conventions
 * silently degrades recall, so this module owns exactly one job: turn a user
 * query into the string a given family wants, and leave documents alone.
 *
 *   qwen3  -> "Instruct: <instruction>\nQuery: <query>"
 *   e5     -> "query: <query>"
 *   bge    -> "Represent this sentence for searching relevant passages: <query>"
 *   nomic  -> "search_query: <query>"
 *   none   -> unchanged
 *
 * The formatting is idempotent: a query that already carries its family prefix
 * is returned untouched, so a caller may format defensively without stacking
 * instructions.
 *
 * Reranker formatting is separate and opt-in (`enabled` defaults to false).
 * Some `/v1/rerank` servers inject the qwen3 instruction template server-side;
 * applying our own prefix on top would double it. Callers enable the prefix only
 * after verifying a specific rerank server does not template on its own.
 */

/**
 * Public embedding families whose query conventions we know. `"none"` means
 * "no known convention": format functions return the query verbatim.
 */
export type EmbedderModelFamily = "qwen3" | "e5" | "bge" | "nomic" | "none";

/** Default instruction used for qwen3 query embedding. */
export const DEFAULT_QWEN3_EMBED_INSTRUCTION =
  "Given a web search query, retrieve relevant passages that answer the query";

/** Default instruction used for qwen3 reranking. */
export const DEFAULT_QWEN3_RERANK_INSTRUCTION =
  "Given a web search query, retrieve relevant passages that answer the query";

/**
 * Text-only Qwen3-Embedding models expect the plain-text `Instruct: ...\nQuery:`
 * prefix. Multimodal Qwen3-VL-Embedding models (`-vl-` / `_vl_`) are trained for
 * VL chat templates and empirically degrade (-2.3 pts on MuSiQue + CrossLingual)
 * when given plain-text `Instruct:` prefixes, so VL models stay unprefixed.
 */
const QWEN3_EMBED_PATTERNS: readonly RegExp[] = [
  /qwen3[-_a-z0-9/]*embed/i,
  // Provider catalogue ids put the modality first (`text-embedding-qwen3-8b`,
  // `text-embedding-qwen3-0-6b`): the family name still decides the query
  // convention even though `embed` precedes `qwen3`.
  /embed(?:ding)?[-_a-z0-9/]*qwen3/i,
];
const QWEN3_VL_PATTERN = /[-_/]vl([-_/]|$)/i;

const E5_PATTERNS: readonly RegExp[] = [
  /(^|[-_/:])e5([-_]|$)/i,
  /multilingual-e5/i,
];

const BGE_PATTERN = /(^|[-_/:])bge[-_]/i;
const NOMIC_PATTERN = /nomic[-_]embed/i;
const QWEN3_RERANK_PATTERN = /qwen3[-_a-z0-9/]*rerank/i;

function matchesAny(patterns: readonly RegExp[], value: string): boolean {
  return patterns.some((pattern) => pattern.test(value));
}

/**
 * Classifies an embedder model id into a known query convention.
 *
 * Accepts null/undefined (used for "no embedder configured") and never throws.
 */
export function detectEmbedderFamily(
  modelOrId: string | null | undefined,
): EmbedderModelFamily {
  const id = String(modelOrId ?? "").toLowerCase();
  if (id.length === 0) return "none";
  if (matchesAny(QWEN3_EMBED_PATTERNS, id) && !QWEN3_VL_PATTERN.test(id)) return "qwen3";
  if (matchesAny(E5_PATTERNS, id)) return "e5";
  if (BGE_PATTERN.test(id)) return "bge";
  if (NOMIC_PATTERN.test(id)) return "nomic";
  return "none";
}

/** True when the model id names a qwen3 cross-encoder reranker. */
export function isQwen3RerankerModel(
  modelOrId: string | null | undefined,
): boolean {
  const id = String(modelOrId ?? "").toLowerCase();
  return id.length > 0 && QWEN3_RERANK_PATTERN.test(id);
}

/** Options shared by query formatting helpers. */
export interface QueryPrefixOptions {
  /** Overrides the family default instruction (trimmed; blank falls back). */
  instruction?: string;
  /**
   * For embedders defaults to on (undefined means format). For rerankers
   * defaults to off and must be explicitly `true`.
   */
  enabled?: boolean;
  /**
   * Apply instruction formatting even when the model alias string does not
   * literally contain the family name (e.g., an internal router alias for a
   * Qwen3 reranker).
   */
  force?: boolean;
}

/** The literal prefix each family's formatted query begins with. */
function embedderPrefix(family: EmbedderModelFamily): string | null {
  switch (family) {
    case "qwen3":
      return "Instruct:";
    case "e5":
      return "query:";
    case "bge":
      return "Represent this sentence";
    case "nomic":
      return "search_query:";
    case "none":
      return null;
  }
}

/** Case-insensitive "already formatted" check against a leading prefix. */
function startsWithPrefix(value: string, prefix: string): boolean {
  return value.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase();
}

/**
 * Formats a query for the detected embedder family. Documents are never
 * formatted; only this query-side string is sent to the embedding endpoint.
 *
 * Returns `query` unchanged when formatting is disabled, the query is blank,
 * the family is unknown, or the query already carries its family prefix.
 */
export function formatQueryForEmbedder(
  query: string,
  modelOrId: string | null | undefined,
  options?: QueryPrefixOptions,
): string {
  if (options?.enabled === false) return query;
  if (query.trim().length === 0) return query;

  const family = detectEmbedderFamily(modelOrId);
  const prefix = embedderPrefix(family);
  if (prefix === null) return query;
  if (startsWithPrefix(query.trimStart(), prefix)) return query;

  switch (family) {
    case "qwen3": {
      const instruction =
        options?.instruction?.trim() || DEFAULT_QWEN3_EMBED_INSTRUCTION;
      return `Instruct: ${instruction}\nQuery: ${query}`;
    }
    case "e5":
      return `query: ${query}`;
    case "bge":
      return `Represent this sentence for searching relevant passages: ${query}`;
    case "nomic":
      return `search_query: ${query}`;
    case "none":
      return query;
  }
}

/**
 * Formats a query for a qwen3 cross-encoder reranker.
 *
 * Opt-in: unless `options.enabled === true` the query is returned unchanged.
 * The default-off stance guards against `/v1/rerank` servers that already
 * inject the qwen3 instruction template server-side.
 *
 * Returns `query` unchanged when the model is not a qwen3 reranker, the query
 * is blank, or the query is already instruction-prefixed.
 */
export function formatQueryForReranker(
  query: string,
  modelOrId: string | null | undefined,
  options?: QueryPrefixOptions,
): string {
  if (options?.enabled !== true) return query;
  if (query.trim().length === 0) return query;
  if (options.force !== true && !isQwen3RerankerModel(modelOrId)) return query;

  const lead = query.trimStart();
  if (startsWithPrefix(lead, "Instruct:") || startsWithPrefix(lead, "<Instruct>:")) {
    return query;
  }

  const instruction =
    options.instruction?.trim() || DEFAULT_QWEN3_RERANK_INSTRUCTION;
  return `Instruct: ${instruction}\nQuery: ${query}`;
}
