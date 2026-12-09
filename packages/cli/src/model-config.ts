/**
 * Env-driven model stack for the local daemon and the CLI.
 *
 * Every role is optional and strictly environment-driven: with no
 * `CORTEX_*_BASE_URL` variables set the builder returns an empty stack and the
 * engine stays in Tier 0 (deterministic local embedder, zero sockets, no API
 * key). Nothing here reads a config file, a database row or a vendor default.
 *
 * Operators can either configure one shared provider endpoint
 * (`CORTEX_LLM_BASE_URL` + `CORTEX_LLM_API_KEY`) and override per role, or keep
 * every role fully independent. Role-specific values always win over the
 * shared base.
 *
 * Roles:
 *   embedder      CORTEX_EMBEDDING_*        (HTTP or ONNX presets `granite-97m`,
 *                                           `mozilla-en-de`, alias `cpu`)
 *   reranker      CORTEX_RERANK_*           (HTTP GPU endpoint, or built-in CPU
 *                                           cross-feature reranker via `cpu`)
 *   decisionModel CORTEX_DECISION_*         (write-time injection/conflict screen)
 *   builderLlm    CORTEX_INGEST_* / CORTEX_BUILDER_* (agent-as-compiler swarm worker)
 *
 * Secrets stay in `env`: the returned ids name the model space only, never a
 * URL, and `summary.egressHosts` records origins (scheme://host:port).
 */

import {
  HttpDecisionsClient,
  HttpOpenAIEmbedder,
  HttpReranker,
  ONNX_EMBEDDER_PRESETS,
  OnnxLocalEmbedder,
  type DecisionModel,
  type Embedder,
  type RerankResult,
  type Reranker,
} from "@mocaos/cortex-core";

export type CliEnv = Record<string, string | undefined>;

/** Plain builder transport config; the worker command constructs the client. */
export interface BuilderLlmConfig {
  /** OpenAI-compatible base URL, e.g. `http://localhost:11434/v1`. */
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Non-secret origin identity recorded on every derived belief. */
  endpointLabel: string;
}

/** Coarse product tier derived from which capability lights are green. */
export type CortexTierId = "basic" | "improved" | "embeddings" | "full";

/**
 * Three-light capability summary for the inspector / `cortex serve` banner.
 *
 * Each light is `active: true` only when its role is actually configured; the
 * default deterministic hash embedder is explicitly *not* a green embeddings
 * light because it downloads nothing and is always-on.
 */
export interface StackCapabilities {
  tier: CortexTierId;
  tierLabel: string;
  reranker: {
    active: boolean;
    mode: "cpu" | "gpu" | "off";
    model: string | null;
  };
  embeddings: {
    active: boolean;
    mode: "remote" | "onnx" | "hash";
    model: string | null;
    concurrency: number;
  };
  llmIngestion: {
    active: boolean;
    model: string | null;
    concurrency: number;
    autoEnrich: boolean;
  };
}

export interface ModelStackSummary {
  /** `local-deterministic` when no role is configured, else `configured`. */
  mode: "local-deterministic" | "configured";
  roles: Array<"embedder" | "reranker" | "decisionModel" | "builderLlm">;
  /** Origins contacted when the configured roles are actually used. */
  egressHosts: string[];
  embedder: string | null;
  reranker: string | null;
  decisionModel: string | null;
  builder: string | null;
  /** 3-light capability view plus derived tier. */
  capabilities: StackCapabilities;
}

export interface ModelStack {
  embedder?: Embedder;
  reranker?: Reranker;
  decisionModel?: DecisionModel;
  builderLlm?: BuilderLlmConfig;
  summary: ModelStackSummary;
}

export interface CreateModelStackOptions {
  /**
   * Daemon mode: when no HTTP (GPU) reranker is configured and
   * `CORTEX_RERANK` is not `off`, fall back to the built-in CPU reranker so
   * `cortex serve` boots green in Basic mode. CLI one-shot calls leave this
   * unset and stay Tier 0.
   */
  defaultCpuReranker?: boolean;
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off", "none", "disabled"]);

const CPU_RERANKER_ID = "rerank:cpu-local";
const CPU_EMBEDDING_ALIASES = new Set(["cpu", ...Object.keys(ONNX_EMBEDDER_PRESETS)]);
const DEFAULT_EMBED_CONCURRENCY = 4;
const DEFAULT_INGEST_CONCURRENCY = 2;
const MAX_CONCURRENCY = 64;

function text(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function flagValue(value: string | undefined): boolean | undefined {
  const normalized = text(value)?.toLowerCase();
  if (!normalized) return undefined;
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  return undefined;
}

function integer(value: string | undefined, name: string): number | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer (got "${raw}")`);
  }
  return parsed;
}

function concurrency(
  value: string | undefined,
  name: string,
  fallback: number,
): number {
  const parsed = integer(value, name) ?? fallback;
  return Math.min(Math.max(parsed, 1), MAX_CONCURRENCY);
}

/** First defined, non-empty value; role-specific values win over the shared base. */
function pick(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const candidate = text(value);
    if (candidate) return candidate;
  }
  return undefined;
}

function originOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return baseUrl.replace(/\/+$/u, "");
  }
}

// ---------------------------------------------------------------------------
// Built-in CPU reranker (zero download, zero sockets)
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "der", "die", "das", "ein",
  "eine", "for", "from", "in", "is", "it", "of", "on", "or", "that", "the",
  "this", "to", "was", "were", "with", "und", "oder", "ist", "im", "zu",
]);

function tokens(input: string): string[] {
  return input
    .toLowerCase()
    .normalize("NFKD")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 1 && !STOPWORDS.has(token));
}

/**
 * Deterministic cross-feature CPU reranker.
 *
 * Scores IDF-weighted query token coverage, exact phrase bigrams, window
 * proximity between matched query tokens, and a light prose-quality prior so
 * keyword soup does not outrank readable evidence. No network, no model
 * download, ~microseconds per document.
 */
export class BuiltInCpuReranker implements Reranker {
  readonly id = CPU_RERANKER_ID;

  async rerank(query: string, documents: string[], topN?: number): Promise<RerankResult[]> {
    if (documents.length === 0) return [];
    const queryTokens = [...new Set(tokens(query))];
    if (queryTokens.length === 0) {
      return documents.map((_, index) => ({ index, score: 0 }));
    }

    // Document frequency across the candidate set -> IDF.
    const docTokens = documents.map((document) => tokens(document));
    const df = new Map<string, number>();
    for (const doc of docTokens) {
      for (const token of new Set(doc)) df.set(token, (df.get(token) ?? 0) + 1);
    }
    const idf = (token: string): number =>
      Math.log((documents.length + 1) / ((df.get(token) ?? 0) + 1)) + 1;
    const queryWeight = queryTokens.reduce((sum, token) => sum + idf(token), 0);
    const bigrams = new Set<string>();
    for (let i = 0; i + 1 < queryTokens.length; i += 1) {
      bigrams.add(`${queryTokens[i]} ${queryTokens[i + 1]}`);
    }

    const scored = documents.map((document, index) => {
      const doc = docTokens[index] ?? [];
      const docSet = new Set(doc);

      const covered = queryTokens.filter((token) => docSet.has(token));
      const coverage =
        queryWeight === 0
          ? 0
          : covered.reduce((sum, token) => sum + idf(token), 0) / queryWeight;

      // Exact phrase bigrams from the original query text, lowercased.
      const lowered = document.toLowerCase();
      let phraseHits = 0;
      for (const bigram of bigrams) {
        if (lowered.includes(bigram)) phraseHits += 1;
      }
      const phrase = bigrams.size === 0 ? 0 : phraseHits / bigrams.size;

      // Window proximity: smallest span covering >= 2 distinct query tokens.
      let proximity = 0;
      if (covered.length >= 2) {
        const positions: number[] = [];
        doc.forEach((token, position) => {
          if (docSet.has(token) && queryTokens.includes(token)) positions.push(position);
        });
        let best = Number.POSITIVE_INFINITY;
        for (let i = 0; i < positions.length; i += 1) {
          const seen = new Set<string>();
          for (let j = i; j < positions.length; j += 1) {
            seen.add(doc[positions[j] as number] as string);
            if (seen.size >= 2) {
              best = Math.min(best, (positions[j] as number) - (positions[i] as number) + 1);
              break;
            }
          }
        }
        if (Number.isFinite(best)) proximity = Math.min(1, covered.length / best);
      }

      // Prose prior: letters/digits/whitespace/punctuation only, bounded length.
      const printable =
        document.length === 0
          ? 0
          : (document.match(/[\p{L}\p{N}\s.,;:!?'"()\-]/gu)?.length ?? 0) / document.length;
      const prose = Math.max(0, Math.min(1, printable)) * (document.length < 20 ? 0.5 : 1);

      const score =
        0.55 * coverage + 0.2 * phrase + 0.15 * proximity + 0.1 * prose;
      return { index, score: Number.isFinite(score) ? score : 0 };
    });

    scored.sort((a, b) => b.score - a.score || a.index - b.index);
    return typeof topN === "number" && topN > 0 ? scored.slice(0, topN) : scored;
  }
}

// ---------------------------------------------------------------------------
// Role builders
// ---------------------------------------------------------------------------

interface EmbedderBuild {
  embedder: Embedder;
  mode: "remote" | "onnx";
  model: string;
}

function buildEmbedder(env: CliEnv, egress: Set<string>): EmbedderBuild | undefined {
  const explicitBaseUrl = text(env.CORTEX_EMBEDDING_BASE_URL);
  const sharedBaseUrl = text(env.CORTEX_LLM_BASE_URL);
  const baseUrl = explicitBaseUrl ?? sharedBaseUrl;
  const model = text(env.CORTEX_EMBEDDING_MODEL);
  const preset = text(env.CORTEX_EMBEDDING_ONNX_PRESET);

  // Only an *explicit* embedding base URL without a model is an operator error;
  // a shared LLM base URL is legitimately set for other roles.
  if (explicitBaseUrl && !model && !preset) {
    throw new Error(
      "embedder: CORTEX_EMBEDDING_MODEL is required alongside CORTEX_EMBEDDING_BASE_URL",
    );
  }

  const localPreset = preset ?? (model && CPU_EMBEDDING_ALIASES.has(model) ? model : undefined);
  if (!localPreset && model && !baseUrl) {
    throw new Error(
      "embedder: CORTEX_EMBEDDING_BASE_URL (or CORTEX_LLM_BASE_URL) is required alongside CORTEX_EMBEDDING_MODEL",
    );
  }

  if (localPreset) {
    const effectivePreset = localPreset === "cpu" ? "granite-97m" : localPreset;
    if (!(effectivePreset in ONNX_EMBEDDER_PRESETS)) {
      throw new Error(
        `embedder: unknown CORTEX_EMBEDDING_ONNX_PRESET "${effectivePreset}" (known: ${Object.keys(
          ONNX_EMBEDDER_PRESETS,
        ).join(", ")})`,
      );
    }
    return {
      embedder: new OnnxLocalEmbedder({ preset: effectivePreset }),
      mode: "onnx",
      model: effectivePreset,
    };
  }

  if (baseUrl && model) {
    const dim = integer(env.CORTEX_EMBEDDING_DIM, "CORTEX_EMBEDDING_DIM") ?? 0;
    const apiKey = pick(env.CORTEX_EMBEDDING_API_KEY, env.CORTEX_LLM_API_KEY);
    egress.add(originOf(baseUrl));
    return {
      embedder: new HttpOpenAIEmbedder({
        baseUrl,
        model,
        ...(dim > 0 ? { dim } : {}),
        ...(apiKey ? { apiKey } : {}),
        multimodal: flagValue(env.CORTEX_EMBEDDING_MULTIMODAL) ?? false,
      }),
      mode: "remote",
      model,
    };
  }

  return undefined;
}

interface RerankerBuild {
  reranker: Reranker;
  mode: "cpu" | "gpu";
  model: string;
}

function buildReranker(
  env: CliEnv,
  egress: Set<string>,
  options: CreateModelStackOptions,
): RerankerBuild | undefined {
  const explicitBaseUrl = text(env.CORTEX_RERANK_BASE_URL);
  const sharedBaseUrl = text(env.CORTEX_LLM_BASE_URL);
  const baseUrl = explicitBaseUrl ?? sharedBaseUrl;
  const model = text(env.CORTEX_RERANK_MODEL);
  const selector = text(env.CORTEX_RERANK)?.toLowerCase();
  const enabled = flagValue(env.CORTEX_RERANK);

  if (enabled === false) return undefined;

  if (explicitBaseUrl && !model) {
    throw new Error(
      "reranker: CORTEX_RERANK_MODEL is required alongside CORTEX_RERANK_BASE_URL",
    );
  }
  if (model && !baseUrl && model !== "cpu") {
    throw new Error(
      "reranker: CORTEX_RERANK_BASE_URL (or CORTEX_LLM_BASE_URL) is required alongside CORTEX_RERANK_MODEL",
    );
  }
  if (enabled === true && (!baseUrl || !model) && selector !== "cpu") {
    throw new Error(
      "reranker: CORTEX_RERANK=on requires CORTEX_RERANK_BASE_URL (or CORTEX_LLM_BASE_URL) and CORTEX_RERANK_MODEL",
    );
  }

  if (model === "cpu" || selector === "cpu") {
    return { reranker: new BuiltInCpuReranker(), mode: "cpu", model: "cpu" };
  }
  if (baseUrl && model) {
    const apiKey = pick(env.CORTEX_RERANK_API_KEY, env.CORTEX_LLM_API_KEY);
    egress.add(originOf(baseUrl));
    return {
      reranker: new HttpReranker({ baseUrl, model, ...(apiKey ? { apiKey } : {}) }),
      mode: "gpu",
      model,
    };
  }
  if (options.defaultCpuReranker === true) {
    return { reranker: new BuiltInCpuReranker(), mode: "cpu", model: "cpu" };
  }
  return undefined;
}

function buildDecisionModel(env: CliEnv, egress: Set<string>): DecisionModel | undefined {
  const explicitBaseUrl = text(env.CORTEX_DECISION_BASE_URL);
  const baseUrl = explicitBaseUrl ?? text(env.CORTEX_LLM_BASE_URL);
  const model = text(env.CORTEX_DECISION_MODEL);
  if (explicitBaseUrl && !model) {
    throw new Error(
      "decisionModel: CORTEX_DECISION_MODEL is required alongside CORTEX_DECISION_BASE_URL",
    );
  }
  if (model && !baseUrl) {
    throw new Error(
      "decisionModel: CORTEX_DECISION_BASE_URL (or CORTEX_LLM_BASE_URL) is required alongside CORTEX_DECISION_MODEL",
    );
  }
  if (!baseUrl || !model) return undefined;
  const apiKey = pick(env.CORTEX_DECISION_API_KEY, env.CORTEX_LLM_API_KEY);
  egress.add(originOf(baseUrl));
  return new HttpDecisionsClient({ baseUrl, model, ...(apiKey ? { apiKey } : {}) });
}

function buildBuilderLlm(env: CliEnv, egress: Set<string>): BuilderLlmConfig | undefined {
  const explicitBaseUrl = pick(env.CORTEX_INGEST_BASE_URL, env.CORTEX_BUILDER_BASE_URL);
  const baseUrl = explicitBaseUrl ?? text(env.CORTEX_LLM_BASE_URL);
  const model = pick(env.CORTEX_INGEST_MODEL, env.CORTEX_BUILDER_MODEL);
  if (explicitBaseUrl && !model) {
    throw new Error(
      "builderLlm: CORTEX_INGEST_MODEL (or CORTEX_BUILDER_MODEL) is required alongside CORTEX_INGEST_BASE_URL/CORTEX_BUILDER_BASE_URL",
    );
  }
  if (model && !baseUrl) {
    throw new Error(
      "builderLlm: CORTEX_INGEST_BASE_URL (or CORTEX_BUILDER_BASE_URL/CORTEX_LLM_BASE_URL) is required alongside CORTEX_INGEST_MODEL",
    );
  }
  if (!baseUrl || !model) return undefined;
  const apiKey = pick(
    env.CORTEX_INGEST_API_KEY,
    env.CORTEX_BUILDER_API_KEY,
    env.CORTEX_LLM_API_KEY,
  );
  const origin = originOf(baseUrl);
  egress.add(origin);
  return {
    baseUrl,
    model,
    ...(apiKey ? { apiKey } : {}),
    endpointLabel: origin,
  };
}

// ---------------------------------------------------------------------------
// Capability summary
// ---------------------------------------------------------------------------

const TIER_LABELS: Record<CortexTierId, string> = {
  basic: "Basic (CPU)",
  improved: "Improved (GPU Rerank)",
  embeddings: "Embeddings",
  full: "Full Stack",
};

function buildCapabilities(
  embedder: EmbedderBuild | undefined,
  reranker: RerankerBuild | undefined,
  builderLlm: BuilderLlmConfig | undefined,
  embedConcurrency: number,
  ingestConcurrency: number,
  autoEnrich: boolean,
): StackCapabilities {
  const rerankMode = reranker?.mode ?? "off";
  const embeddingsMode = embedder?.mode ?? "hash";

  const embeddingsActive = embeddingsMode !== "hash";
  const rerankerActive = rerankMode !== "off";
  const llmActive = Boolean(builderLlm);

  const tier: CortexTierId = llmActive
    ? "full"
    : embeddingsActive
      ? "embeddings"
      : rerankMode === "gpu"
        ? "improved"
        : "basic";

  return {
    tier,
    tierLabel: TIER_LABELS[tier],
    reranker: {
      active: rerankerActive,
      mode: rerankMode,
      model: reranker ? reranker.model : null,
    },
    embeddings: {
      active: embeddingsActive,
      mode: embeddingsMode,
      model: embedder ? embedder.model : null,
      concurrency: embedConcurrency,
    },
    llmIngestion: {
      active: llmActive,
      model: builderLlm ? builderLlm.model : null,
      concurrency: ingestConcurrency,
      autoEnrich,
    },
  };
}

/**
 * Build the complete optional model stack from environment variables.
 *
 * Unset means absent, never "default endpoint": an empty stack is a valid,
 * fully functional Tier 0 configuration.
 *
 * `loadModelStackFromEnv(env)` is the strict CLI variant (no implicit CPU
 * reranker); `createModelsFromEnv(env, { defaultCpuReranker: true })` is the
 * daemon variant used by `cortex serve`.
 */
export function createModelsFromEnv(
  env: CliEnv = process.env,
  options: CreateModelStackOptions = {},
): ModelStack {
  const egress = new Set<string>();

  const embedderBuild = buildEmbedder(env, egress);
  const rerankerBuild = buildReranker(env, egress, options);
  const decisionModel = buildDecisionModel(env, egress);
  const builderLlm = buildBuilderLlm(env, egress);

  const embedConcurrency = concurrency(
    env.CORTEX_EMBED_CONCURRENCY,
    "CORTEX_EMBED_CONCURRENCY",
    DEFAULT_EMBED_CONCURRENCY,
  );
  const ingestConcurrency = concurrency(
    pick(env.CORTEX_INGEST_CONCURRENCY, env.CORTEX_ENRICH_CONCURRENCY),
    "CORTEX_INGEST_CONCURRENCY",
    DEFAULT_INGEST_CONCURRENCY,
  );
  const autoEnrich = flagValue(env.CORTEX_AUTO_ENRICH) ?? false;

  const roles: ModelStackSummary["roles"] = [];
  if (embedderBuild) roles.push("embedder");
  if (rerankerBuild) roles.push("reranker");
  if (decisionModel) roles.push("decisionModel");
  if (builderLlm) roles.push("builderLlm");

  return {
    ...(embedderBuild ? { embedder: embedderBuild.embedder } : {}),
    ...(rerankerBuild ? { reranker: rerankerBuild.reranker } : {}),
    ...(decisionModel ? { decisionModel } : {}),
    ...(builderLlm ? { builderLlm } : {}),
    summary: {
      mode: roles.length === 0 ? "local-deterministic" : "configured",
      roles,
      egressHosts: [...egress].sort(),
      embedder: embedderBuild?.embedder.id ?? null,
      reranker: rerankerBuild?.reranker.id ?? null,
      decisionModel: decisionModel?.id ?? null,
      builder: builderLlm ? `${builderLlm.model}@${builderLlm.endpointLabel}` : null,
      capabilities: buildCapabilities(
        embedderBuild,
        rerankerBuild,
        builderLlm,
        embedConcurrency,
        ingestConcurrency,
        autoEnrich,
      ),
    },
  };
}

/** Strict CLI variant: identical to `createModelsFromEnv(env)` without a reranker default. */
export function loadModelStackFromEnv(env: CliEnv = process.env): ModelStack {
  return createModelsFromEnv(env);
}
