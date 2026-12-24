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
 *                                           `mozilla-en-de`, `hs-embed-1`,
 *                                           alias `cpu`)
 *   reranker      CORTEX_RERANK_*           (HTTP GPU endpoint, built-in CPU
 *                                           cross-feature reranker via `cpu`, or
 *                                           a local ONNX cross-encoder via
 *                                           `onnx:<preset>`, e.g.
 *                                           `onnx:hs-rerank-1`)
 *   decisionModel CORTEX_DECISION_*         (write-time injection/conflict screen;
 *                                           `/decisions` or System One
 *                                           `hs-decide-*`/`jev-*` models)
 *   builderLlm    CORTEX_INGEST_* / CORTEX_BUILDER_* (agent-as-compiler swarm worker)
 *                 also owns the recognition filter (`recognition:<model>`) and
 *                 the Wave 28 query decomposer (`decompose:<model>`), so
 *                 HippoRAG-2 online screening and heavy-mode escalation need
 *                 no extra env var.
 *
 * Secrets stay in `env`: the returned ids name the model space only, never a
 * URL, and `summary.egressHosts` records origins (scheme://host:port).
 */

import {
  CpuCrossFeatureReranker,
  HttpDecisionsClient,
  HttpOpenAIEmbedder,
  HttpQueryDecomposer,
  HttpRecognitionFilter,
  HttpReranker,
  ONNX_EMBEDDER_PRESETS,
  ONNX_RERANKER_PRESETS,
  OnnxLocalEmbedder,
  OnnxLocalReranker,
  SystemOneDecisionsClient,
  detectDecisionProtocol,
  type DecisionModel,
  type Embedder,
  type QueryDecomposer,
  type RecognitionFilter,
  type RerankResult,
  type Reranker,
  type ResolutionCapability,
  type ContinuityCapabilities,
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
    mode: "cpu" | "gpu" | "onnx" | "off";
    model: string | null;
    /** True when an ONNX reranker fell back to the CPU heuristic at runtime. */
    degraded?: boolean;
    /** Concise reason for the degraded fallback, when degraded. */
    degradedReason?: string;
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
  /**
   * Opt-in lazy Tier D: does the daemon enrich the unenriched documents of an
   * escalated recall in the background, and how deep is its queue?
   *
   * Additive and optional on purpose: the three lights above stay untouched, and
   * a caller that constructed its own `StackCapabilities` (or persisted one)
   * keeps compiling — the daemon only adds this object when lazy mode is on or
   * when the summary already carries it.
   */
  lazyEnrich?: {
    enabled: boolean;
    queued: number;
  };
  /** Additive `cortex/resolution@1` capability discovery. */
  resolution?: ResolutionCapability;
  /** Additive `cortex/continuity@1` capability discovery. */
  continuity?: ContinuityCapabilities;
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
  /**
   * Model-space id of the query decomposer (`decompose:<model>`), or `null`
   * when no ingest role is configured. Never a URL, key or key path.
   */
  queryDecomposer?: string | null;
}

export interface ModelStack {
  embedder?: Embedder;
  reranker?: Reranker;
  decisionModel?: DecisionModel;
  builderLlm?: BuilderLlmConfig;
  /**
   * HippoRAG-2 online recognition filter. Present exactly when `builderLlm` is
   * configured: it reuses the same endpoint, model and key, so it adds no env
   * var and no egress host beyond the ingest role.
   */
  recognitionFilter?: RecognitionFilter;
  /**
   * Wave 28 model-assisted query decomposer (Heavy Mode / Confidence Router
   * escalation). Present exactly when `builderLlm` is configured: it reuses the
   * same endpoint, model and key, so it adds no env var and no egress host
   * beyond the ingest role. Off the hot path until a request opts in.
   */
  queryDecomposer?: QueryDecomposer;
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
const ONNX_RERANKER_PREFIX = "onnx:";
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

/**
 * Deterministic cross-feature CPU reranker.
 *
 * Wave 27 makes this a thin, stable identity (`rerank:cpu-local`, `mode: "cpu"`)
 * over the core {@link CpuCrossFeatureReranker}: IDF-weighted query coverage,
 * phrase, window proximity and prose prior — plus L8 multi-window scoring, so a
 * tight answer late in a long multi-session transcript is not diluted by
 * unrelated turns. No network, no model download, ~microseconds per document.
 */
export class BuiltInCpuReranker implements Reranker {
  readonly id = CPU_RERANKER_ID;
  readonly mode = "cpu" as const;

  private readonly delegate = new CpuCrossFeatureReranker();

  async rerank(query: string, documents: string[], topN?: number): Promise<RerankResult[]> {
    return this.delegate.rerank(query, documents, topN);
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
        // An explicit `CORTEX_EMBEDDING_DIM` is an operator request for a
        // Matryoshka width (e.g. 2048 on Venice's 4096-d
        // `text-embedding-qwen3-8b`). The embedder remembers a fixed-width
        // server's 400/422 rejection and retries once without the field, so the
        // same env works on vLLM endpoints that do not truncate.
        ...(dim > 0 ? { dim, sendDimensions: true } : {}),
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
  mode: "cpu" | "gpu" | "onnx";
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
  // `onnx:<preset>` selects a local ONNX cross-encoder (zero key, zero egress):
  // the same preset table the embedder uses, addressed through the existing
  // CORTEX_RERANK_MODEL variable, so no new env knob is introduced.
  const onnxModel = model?.startsWith(ONNX_RERANKER_PREFIX) ? model : undefined;
  const onnxPreset = onnxModel
    ? onnxModel.slice(ONNX_RERANKER_PREFIX.length).trim()
    : undefined;

  if (enabled === false) return undefined;

  if (explicitBaseUrl && !model) {
    throw new Error(
      "reranker: CORTEX_RERANK_MODEL is required alongside CORTEX_RERANK_BASE_URL",
    );
  }
  if (model && !baseUrl && model !== "cpu" && !onnxModel) {
    throw new Error(
      "reranker: CORTEX_RERANK_BASE_URL (or CORTEX_LLM_BASE_URL) is required alongside CORTEX_RERANK_MODEL",
    );
  }
  if (enabled === true && (!baseUrl || !model) && selector !== "cpu" && !onnxModel) {
    throw new Error(
      "reranker: CORTEX_RERANK=on requires CORTEX_RERANK_BASE_URL (or CORTEX_LLM_BASE_URL) and CORTEX_RERANK_MODEL",
    );
  }

  if (model === "cpu" || selector === "cpu") {
    return { reranker: new BuiltInCpuReranker(), mode: "cpu", model: "cpu" };
  }
  if (onnxModel) {
    if (!onnxPreset) {
      throw new Error(
        `reranker: CORTEX_RERANK_MODEL "${ONNX_RERANKER_PREFIX}" requires a preset name (known: ${Object.keys(
          ONNX_RERANKER_PRESETS,
        ).join(", ")})`,
      );
    }
    if (!(onnxPreset in ONNX_RERANKER_PRESETS)) {
      throw new Error(
        `reranker: unknown ONNX preset "${onnxPreset}" (known: ${Object.keys(
          ONNX_RERANKER_PRESETS,
        ).join(", ")})`,
      );
    }
    return {
      reranker: new OnnxLocalReranker({ preset: onnxPreset }),
      mode: "onnx",
      model: `${ONNX_RERANKER_PREFIX}${onnxPreset}`,
    };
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
  const options = { baseUrl, model, ...(apiKey ? { apiKey } : {}) };
  // System One models (`hs-decide-*`, `jev-*`) and `/systemone` endpoints speak
  // the typed classifier protocol; everything else keeps `/decisions`. The
  // selector reads the same two env vars, so this adds zero new knobs.
  return detectDecisionProtocol(model, baseUrl) === "systemone"
    ? new SystemOneDecisionsClient(options)
    : new HttpDecisionsClient(options);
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
  const rerankerDegraded = reranker?.reranker.degraded === true;
  const rerankMode = rerankerDegraded ? "cpu" : (reranker?.mode ?? "off");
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
      ...(rerankerDegraded
        ? {
            degraded: true,
            ...(reranker?.reranker.degradedReason !== undefined
              ? { degradedReason: reranker.reranker.degradedReason }
              : {}),
          }
        : {}),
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

  // Recognition memory reuses the ingest endpoint/model/key: no extra env var
  // and no egress host beyond the role that already owns `builderLlm`.
  const recognitionFilter = builderLlm
    ? new HttpRecognitionFilter({
        baseUrl: builderLlm.baseUrl,
        model: builderLlm.model,
        ...(builderLlm.apiKey ? { apiKey: builderLlm.apiKey } : {}),
      })
    : undefined;

  // Wave 28 heavy-mode decomposition reuses the exact same ingest endpoint,
  // model and key as the recognition filter: zero new env vars, zero new
  // egress hosts. Tier 0 (no ingest role) keeps it undefined so recall stays
  // byte-for-byte deterministic.
  const queryDecomposer = builderLlm
    ? new HttpQueryDecomposer({
        baseUrl: builderLlm.baseUrl,
        model: builderLlm.model,
        ...(builderLlm.apiKey ? { apiKey: builderLlm.apiKey } : {}),
      })
    : undefined;

  return {
    ...(embedderBuild ? { embedder: embedderBuild.embedder } : {}),
    ...(rerankerBuild ? { reranker: rerankerBuild.reranker } : {}),
    ...(decisionModel ? { decisionModel } : {}),
    ...(builderLlm ? { builderLlm } : {}),
    ...(recognitionFilter ? { recognitionFilter } : {}),
    ...(queryDecomposer ? { queryDecomposer } : {}),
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
      queryDecomposer: queryDecomposer?.id ?? null,
    },
  };
}

/** Strict CLI variant: identical to `createModelsFromEnv(env)` without a reranker default. */
export function loadModelStackFromEnv(env: CliEnv = process.env): ModelStack {
  return createModelsFromEnv(env);
}
