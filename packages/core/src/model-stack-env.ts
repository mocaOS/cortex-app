/**
 * Inward-facing model-stack resolution shared by `cortex serve`, the CLI and
 * the standalone MCP server.
 *
 * The zero-key default is a 256-d deterministic multilingual embedder plus the
 * built-in CPU cross-feature reranker when `defaultCpuReranker` is enabled and
 * `CORTEX_RERANK` is not `off`. Optional HTTP and ONNX embedder/reranker roles
 * are configured through the existing `CORTEX_*` variables only — no new knob
 * is introduced.
 *
 * Every role reports truthful diagnostics (`configuredMode`, `effectiveMode`,
 * `degraded`, `reason`). A missing or invalid neural configuration falls back
 * explicitly and never advertises `gpu`/`onnx` as its effective mode.
 */

import { CpuCrossFeatureReranker, OnnxLocalReranker, ONNX_RERANKER_PRESETS } from "./cpu-reranker.ts";
import {
  DeterministicMultilingualEmbedder,
  HttpOpenAIEmbedder,
  type Embedder,
} from "./embedder.ts";
import { OnnxLocalEmbedder, ONNX_EMBEDDER_PRESETS } from "./onnx-embedder.ts";
import {
  HttpReranker,
  type RerankCallOptions,
  type RerankResult,
  type Reranker,
} from "./reranker.ts";

export type ModelStackEnv = Record<string, string | undefined>;

export type EmbedderMode = "hash" | "remote" | "onnx";
export type RerankerMode = "off" | "cpu" | "gpu" | "onnx";

export interface RoleResolutionDiagnostics<Mode extends string> {
  /** Mode selected from environment configuration before any runtime fallback. */
  configuredMode: Mode;
  /** Mode actually in effect now (live ONNX/HTTP fallback is reflected). */
  effectiveMode: Mode;
  /** True when a configured neural role degraded (invalid config or runtime failure). */
  degraded: boolean;
  /** Concise truthful reason for degradation or disablement, absent when healthy. */
  reason?: string;
  /** Operator-facing model label (never a URL or secret), or null for hash/off. */
  model: string | null;
}

export type EmbedderDiagnostics = RoleResolutionDiagnostics<EmbedderMode>;
export type RerankerDiagnostics = RoleResolutionDiagnostics<RerankerMode>;

export interface ModelStackDiagnostics {
  embedder: EmbedderDiagnostics;
  reranker: RerankerDiagnostics;
  /** True when either role degraded. */
  degraded: boolean;
  /** Combined concise reasons when any role degraded or reranking is disabled. */
  reason?: string;
  /** Compact combined effective mode, for example `hash+cpu` or `remote+gpu`. */
  effectiveMode: string;
}

export interface ModelStackEnvOptions {
  /**
   * Daemon/standalone-MCP mode: when no HTTP or ONNX reranker is configured and
   * `CORTEX_RERANK` is not `off`, construct the built-in CPU reranker. CLI
   * one-shot calls leave this false so Tier 0 stays explicit-opt-in.
   */
  defaultCpuReranker?: boolean;
}

export interface ResolvedModelStack {
  /** Always present: HTTP/ONNX when configured, otherwise the 256-d hash embedder. */
  embedder: Embedder;
  /** Present when a reranker is configured or the CPU default is active. */
  reranker?: Reranker;
  /** True when a reranker can execute (configured, defaulted or CPU fallback). */
  rerankActive: boolean;
  /** Egress origins the active remote roles may contact, sorted and deduplicated. */
  egressHosts: string[];
  /** Existing `CORTEX_EMBED_CONCURRENCY`, clamped to `1..64` (default 4). */
  embedConcurrency: number;
  /**
   * Live diagnostics. Re-read after a recall to observe runtime ONNX or HTTP
   * fallback without mutating the resolved stack.
   */
  readonly diagnostics: ModelStackDiagnostics;
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off", "none", "disabled"]);

const ONNX_RERANKER_PREFIX = "onnx:";
const ONNX_EMBEDDER_PREFIX = "onnx:";
const CPU_EMBEDDING_ALIASES = new Set(["cpu", ...Object.keys(ONNX_EMBEDDER_PRESETS)]);
const DEFAULT_EMBEDDER_DIM = 256;
const DEFAULT_EMBED_CONCURRENCY = 4;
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

/** First defined, non-empty value; role-specific values win over the shared base. */
function pick(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const candidate = text(value);
    if (candidate) return candidate;
  }
  return undefined;
}

interface HttpEndpoint {
  origin: string;
}

function httpEndpoint(baseUrl: string): HttpEndpoint | undefined {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return { origin: url.origin };
  } catch {
    return undefined;
  }
}

function parseEmbeddingDim(rawValue: string | undefined): { dim: number } | { error: string } {
  const raw = text(rawValue);
  if (!raw) return { dim: 0 };
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return { error: `CORTEX_EMBEDDING_DIM must be a positive integer (got "${raw}")` };
  }
  return { dim: parsed };
}

function parseEmbedConcurrency(env: ModelStackEnv): number {
  const raw = text(env.CORTEX_EMBED_CONCURRENCY);
  if (!raw) return DEFAULT_EMBED_CONCURRENCY;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) return DEFAULT_EMBED_CONCURRENCY;
  return Math.min(Math.max(parsed, 1), MAX_CONCURRENCY);
}

function conciseError(error: unknown, maxLength = 240): string {
  const raw =
    error instanceof Error
      ? `${error.name && error.name !== "Error" ? `${error.name}: ` : ""}${error.message}`
      : String(error);
  const detail = raw.replace(/\s+/gu, " ").trim();
  if (detail.length <= maxLength) return detail;
  return `${detail.slice(0, maxLength - 1)}…`;
}

// ---------------------------------------------------------------------------
// Embedder resolution
// ---------------------------------------------------------------------------

interface EmbedderResolution {
  embedder: Embedder;
  configuredMode: EmbedderMode;
  effectiveMode: EmbedderMode;
  degraded: boolean;
  reason?: string;
  model: string | null;
  egressHosts: string[];
}

function resolveEmbedder(env: ModelStackEnv): EmbedderResolution {
  const hashEmbedder = (): DeterministicMultilingualEmbedder =>
    new DeterministicMultilingualEmbedder(DEFAULT_EMBEDDER_DIM);

  const degrade = (configuredMode: EmbedderMode, reason: string): EmbedderResolution => ({
    embedder: hashEmbedder(),
    configuredMode,
    effectiveMode: "hash",
    degraded: true,
    reason,
    model: null,
    egressHosts: [],
  });

  const explicitBaseUrl = text(env.CORTEX_EMBEDDING_BASE_URL);
  const sharedBaseUrl = text(env.CORTEX_LLM_BASE_URL);
  const baseUrl = explicitBaseUrl ?? sharedBaseUrl;
  const model = text(env.CORTEX_EMBEDDING_MODEL);
  const preset = text(env.CORTEX_EMBEDDING_ONNX_PRESET);

  // Only an *explicit* embedding base URL without a model is an operator error;
  // a shared LLM base URL is legitimately set for other roles.
  if (explicitBaseUrl && !model && !preset) {
    return degrade(
      "remote",
      "CORTEX_EMBEDDING_MODEL is required alongside CORTEX_EMBEDDING_BASE_URL",
    );
  }

  const prefixedPreset = model?.startsWith(ONNX_EMBEDDER_PREFIX)
    ? model.slice(ONNX_EMBEDDER_PREFIX.length).trim()
    : undefined;
  const localPreset =
    preset ??
    prefixedPreset ??
    (model && CPU_EMBEDDING_ALIASES.has(model) ? model : undefined);

  if (localPreset !== undefined) {
    const effectivePreset = localPreset === "cpu" ? "granite-97m" : localPreset;
    if (!(effectivePreset in ONNX_EMBEDDER_PRESETS)) {
      return degrade(
        "onnx",
        `unknown ONNX embedder preset "${effectivePreset}" (known: ${Object.keys(
          ONNX_EMBEDDER_PRESETS,
        ).join(", ")})`,
      );
    }
    return {
      embedder: new OnnxLocalEmbedder({ preset: effectivePreset }),
      configuredMode: "onnx",
      effectiveMode: "onnx",
      degraded: false,
      model: effectivePreset,
      egressHosts: [],
    };
  }

  if (!localPreset && model && !baseUrl) {
    return degrade(
      "remote",
      "CORTEX_EMBEDDING_BASE_URL (or CORTEX_LLM_BASE_URL) is required alongside CORTEX_EMBEDDING_MODEL",
    );
  }

  if (baseUrl && model) {
    const endpoint = httpEndpoint(baseUrl);
    if (!endpoint) {
      return degrade("remote", "invalid CORTEX_EMBEDDING_BASE_URL (expected an http(s) URL)");
    }
    const dimResult = parseEmbeddingDim(env.CORTEX_EMBEDDING_DIM);
    if ("error" in dimResult) return degrade("remote", dimResult.error);
    const dim = dimResult.dim;
    const apiKey = pick(env.CORTEX_EMBEDDING_API_KEY, env.CORTEX_LLM_API_KEY);
    return {
      embedder: new HttpOpenAIEmbedder({
        baseUrl,
        model,
        // An explicit CORTEX_EMBEDDING_DIM requests a Matryoshka width; the
        // embedder retries once without the field on fixed-width servers.
        ...(dim > 0 ? { dim, sendDimensions: true } : {}),
        ...(apiKey ? { apiKey } : {}),
        multimodal: flagValue(env.CORTEX_EMBEDDING_MULTIMODAL) ?? false,
      }),
      configuredMode: "remote",
      effectiveMode: "remote",
      degraded: false,
      model,
      egressHosts: [endpoint.origin],
    };
  }

  // Zero-key default: deterministic 256-d multilingual hash embedder.
  return {
    embedder: hashEmbedder(),
    configuredMode: "hash",
    effectiveMode: "hash",
    degraded: false,
    model: null,
    egressHosts: [],
  };
}

// ---------------------------------------------------------------------------
// Reranker resolution
// ---------------------------------------------------------------------------

/**
 * HTTP reranker wrapper that records truthful runtime degradation.
 *
 * When `fallbackToCpu` is enabled (daemon / standalone MCP), a failed neural
 * call delegates to the built-in cross-feature CPU reranker instead of silently
 * pretending the GPU endpoint scored the batch. Without a fallback the error is
 * rethrown after recording the degraded state.
 */
class HttpFallbackReranker implements Reranker {
  readonly id: string;
  private readonly primary: Reranker;
  private readonly cpu?: CpuCrossFeatureReranker;
  private _degraded = false;
  private _degradedReason?: string;

  constructor(primary: Reranker, fallbackToCpu: boolean) {
    this.primary = primary;
    this.id = primary.id;
    if (fallbackToCpu) this.cpu = new CpuCrossFeatureReranker();
  }

  get degraded(): boolean {
    return this._degraded;
  }

  get degradedReason(): string | undefined {
    return this._degradedReason;
  }

  get hasCpuFallback(): boolean {
    return this.cpu !== undefined;
  }

  get effectiveMode(): "cpu" | "http" | "onnx" {
    if (this._degraded && this.cpu) return "cpu";
    return this.primary.mode === "onnx" ? "onnx" : "http";
  }

  get mode(): "cpu" | "gpu" | "onnx" {
    if (this._degraded && this.cpu) return "cpu";
    return this.primary.mode ?? "gpu";
  }

  async rerank(
    query: string,
    documents: string[],
    topN?: number,
    options?: RerankCallOptions,
  ): Promise<RerankResult[]> {
    try {
      const results = await this.primary.rerank(query, documents, topN, options);
      this._degraded = false;
      this._degradedReason = undefined;
      return results;
    } catch (error) {
      this._degraded = true;
      this._degradedReason = conciseError(error);
      if (this.cpu) return this.cpu.rerank(query, documents, topN);
      throw error;
    }
  }
}

interface RerankerResolution {
  reranker?: Reranker;
  configuredMode: RerankerMode;
  effectiveMode: RerankerMode;
  degraded: boolean;
  reason?: string;
  model: string | null;
  egressHosts: string[];
  onnx?: OnnxLocalReranker;
  http?: HttpFallbackReranker;
}

function resolveReranker(
  env: ModelStackEnv,
  options: ModelStackEnvOptions,
): RerankerResolution {
  const defaultCpu = options.defaultCpuReranker === true;
  const explicitBaseUrl = text(env.CORTEX_RERANK_BASE_URL);
  const sharedBaseUrl = text(env.CORTEX_LLM_BASE_URL);
  const baseUrl = explicitBaseUrl ?? sharedBaseUrl;
  const model = text(env.CORTEX_RERANK_MODEL);
  const selector = text(env.CORTEX_RERANK)?.toLowerCase();
  const enabled = flagValue(env.CORTEX_RERANK);

  const cpuFallback = (configuredMode: RerankerMode, reason: string): RerankerResolution => {
    if (defaultCpu) {
      return {
        reranker: new CpuCrossFeatureReranker(),
        configuredMode,
        effectiveMode: "cpu",
        degraded: true,
        reason,
        model: "cpu",
        egressHosts: [],
      };
    }
    return {
      configuredMode,
      effectiveMode: "off",
      degraded: true,
      reason,
      model: null,
      egressHosts: [],
    };
  };

  if (enabled === false) {
    return {
      configuredMode: "off",
      effectiveMode: "off",
      degraded: false,
      reason: `CORTEX_RERANK=${selector ?? "off"}`,
      model: null,
      egressHosts: [],
    };
  }

  // `onnx:<preset>` selects a local ONNX cross-encoder through the existing
  // CORTEX_RERANK_MODEL variable, so no new env knob is introduced.
  const onnxModel = model?.startsWith(ONNX_RERANKER_PREFIX) ? model : undefined;
  const onnxPreset = onnxModel
    ? onnxModel.slice(ONNX_RERANKER_PREFIX.length).trim()
    : undefined;

  if (model === "cpu" || selector === "cpu") {
    return {
      reranker: new CpuCrossFeatureReranker(),
      configuredMode: "cpu",
      effectiveMode: "cpu",
      degraded: false,
      model: "cpu",
      egressHosts: [],
    };
  }

  if (onnxModel) {
    const known = Object.keys(ONNX_RERANKER_PRESETS);
    if (!onnxPreset) {
      return cpuFallback(
        "onnx",
        `CORTEX_RERANK_MODEL "${onnxModel}" requires a preset name (known: ${known.join(", ")})`,
      );
    }
    if (!(onnxPreset in ONNX_RERANKER_PRESETS)) {
      return cpuFallback(
        "onnx",
        `unknown ONNX reranker preset "${onnxPreset}" (known: ${known.join(", ")})`,
      );
    }
    const onnx = new OnnxLocalReranker({ preset: onnxPreset });
    return {
      reranker: onnx,
      onnx,
      configuredMode: "onnx",
      effectiveMode: "onnx",
      degraded: false,
      model: `${ONNX_RERANKER_PREFIX}${onnxPreset}`,
      egressHosts: [],
    };
  }

  if (explicitBaseUrl && !model) {
    return cpuFallback(
      "gpu",
      "CORTEX_RERANK_MODEL is required alongside CORTEX_RERANK_BASE_URL",
    );
  }
  if (model && !baseUrl) {
    return cpuFallback(
      "gpu",
      "CORTEX_RERANK_BASE_URL (or CORTEX_LLM_BASE_URL) is required alongside CORTEX_RERANK_MODEL",
    );
  }
  if (enabled === true && (!baseUrl || !model)) {
    return cpuFallback(
      "gpu",
      "CORTEX_RERANK=on requires CORTEX_RERANK_BASE_URL (or CORTEX_LLM_BASE_URL) and CORTEX_RERANK_MODEL",
    );
  }

  if (baseUrl && model) {
    const endpoint = httpEndpoint(baseUrl);
    if (!endpoint) {
      return cpuFallback("gpu", "invalid CORTEX_RERANK_BASE_URL (expected an http(s) URL)");
    }
    const apiKey = pick(env.CORTEX_RERANK_API_KEY, env.CORTEX_LLM_API_KEY);
    const primary = new HttpReranker({
      baseUrl,
      model,
      ...(apiKey ? { apiKey } : {}),
    });
    const http = new HttpFallbackReranker(primary, defaultCpu);
    return {
      reranker: http,
      http,
      configuredMode: "gpu",
      effectiveMode: "gpu",
      degraded: false,
      model,
      egressHosts: [endpoint.origin],
    };
  }

  if (defaultCpu) {
    return {
      reranker: new CpuCrossFeatureReranker(),
      configuredMode: "cpu",
      effectiveMode: "cpu",
      degraded: false,
      model: "cpu",
      egressHosts: [],
    };
  }

  return {
    configuredMode: "off",
    effectiveMode: "off",
    degraded: false,
    model: null,
    egressHosts: [],
  };
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

function embedderDiagnostics(state: EmbedderResolution): EmbedderDiagnostics {
  return {
    configuredMode: state.configuredMode,
    effectiveMode: state.effectiveMode,
    degraded: state.degraded,
    ...(state.reason !== undefined ? { reason: state.reason } : {}),
    model: state.model,
  };
}

function rerankerDiagnostics(state: RerankerResolution): RerankerDiagnostics {
  if (state.http?.degraded) {
    const cpuActive = state.http.hasCpuFallback;
    return {
      configuredMode: state.configuredMode,
      effectiveMode: cpuActive ? "cpu" : "off",
      degraded: true,
      reason: state.http.degradedReason ?? "neural reranker failed; falling back to CPU",
      model: cpuActive ? "cpu" : null,
    };
  }
  if (state.onnx?.degraded) {
    return {
      configuredMode: state.configuredMode,
      effectiveMode: "cpu",
      degraded: true,
      reason: state.onnx.degradedReason ?? "ONNX reranker fell back to CPU",
      model: state.model,
    };
  }
  return {
    configuredMode: state.configuredMode,
    effectiveMode: state.effectiveMode,
    degraded: state.degraded,
    ...(state.reason !== undefined ? { reason: state.reason } : {}),
    model: state.model,
  };
}

function stackDiagnostics(
  embedder: EmbedderResolution,
  reranker: RerankerResolution,
): ModelStackDiagnostics {
  const embedderView = embedderDiagnostics(embedder);
  const rerankerView = rerankerDiagnostics(reranker);
  const reasons: string[] = [];
  if (embedderView.degraded && embedderView.reason !== undefined) {
    reasons.push(`embedder: ${embedderView.reason}`);
  }
  if (
    rerankerView.reason !== undefined &&
    (rerankerView.degraded || rerankerView.effectiveMode === "off")
  ) {
    reasons.push(`reranker: ${rerankerView.reason}`);
  }
  return {
    embedder: embedderView,
    reranker: rerankerView,
    degraded: embedderView.degraded || rerankerView.degraded,
    ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
    effectiveMode: `${embedderView.effectiveMode}+${rerankerView.effectiveMode}`,
  };
}

/**
 * Resolve the embedder/reranker stack from the existing environment variables.
 *
 * Unset means the zero-key default: `DeterministicMultilingualEmbedder(256)`.
 * With `defaultCpuReranker: true` the built-in `CpuCrossFeatureReranker` is
 * also active unless `CORTEX_RERANK=off`. Invalid or incomplete neural config
 * degrades explicitly (CPU reranker fallback / hash embedder) and records a
 * truthful reason instead of throwing or claiming neural mode.
 */
export function resolveModelStackFromEnv(
  env: ModelStackEnv = process.env,
  options: ModelStackEnvOptions = {},
): ResolvedModelStack {
  const embedderResolution = resolveEmbedder(env);
  const rerankerResolution = resolveReranker(env, options);
  const egressHosts = [
    ...new Set([...embedderResolution.egressHosts, ...rerankerResolution.egressHosts]),
  ].sort();
  const stack: ResolvedModelStack = {
    embedder: embedderResolution.embedder,
    ...(rerankerResolution.reranker
      ? { reranker: rerankerResolution.reranker }
      : {}),
    rerankActive: rerankerResolution.reranker !== undefined,
    egressHosts,
    embedConcurrency: parseEmbedConcurrency(env),
    get diagnostics(): ModelStackDiagnostics {
      return stackDiagnostics(embedderResolution, rerankerResolution);
    },
  };
  return stack;
}
