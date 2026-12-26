/**
 * Local CPU embedder backed by ONNX Runtime through `@huggingface/transformers`.
 *
 * The dependency is entirely optional: it is imported dynamically on first
 * embed, so `@mocaos/cortex-core` keeps zero mandatory runtime dependencies on
 * onnxruntime. Missing installs produce one actionable error message instead
 * of a stack trace.
 */

import type { EvidenceMedia } from "./types.ts";
import type { Embedder } from "./embedder.ts";

/** ONNX weight precision understood by `@huggingface/transformers`. */
export type OnnxQuantization = "fp32" | "fp16" | "q8" | "q4";

/** Pooling strategy applied to the token matrix before normalization. */
export type OnnxPooling = "mean" | "cls";

/**
 * Default character cap per embedded text. transformers.js `feature-extraction`
 * truncates only at the tokenizer's `model_max_length` (32,768 for Granite
 * ModernBERT), so one long session document would otherwise become a multi-
 * thousand-token forward pass. 1,200 characters (~300 tokens) keeps the dense
 * representation bounded and CPU ingestion predictable.
 */
const DEFAULT_ONNX_EMBED_MAX_CHARS = 1_200;

export interface OnnxEmbedderPreset {
  model: string;
  dim: number;
  /** Prefix prepended to *queries* only (document text stays unprefixed). */
  queryPrefix?: string;
  /** Prefix prepended to *documents* only (default: none). */
  documentPrefix?: string;
  /**
   * Weight precision for this preset. Presets that ship only `onnx/model.onnx`
   * (no `model_quantized.onnx`) must pin `fp32`; anything else 404s at load.
   * Default when omitted: `q8`, i.e. the historical behaviour.
   */
  dtype?: OnnxQuantization;
  /** Pooling strategy for this preset. Default when omitted: `mean`. */
  pooling?: OnnxPooling;
  /** Calibrated cosine floor for dense hits (default 0.5, like HTTP embedders). */
  minCosine?: number;
  license?: string;
  note?: string;
}

export const ONNX_EMBEDDER_PRESETS: Record<string, OnnxEmbedderPreset> = {
  "granite-97m": {
    model: "ibm-granite/granite-embedding-97m-multilingual-r2",
    dim: 384,
    // The HF repo ships `onnx/model.onnx` (and `model_quint8_avx2.onnx`), no
    // `onnx/model_quantized.onnx`; the default `q8` fetch would 404. Pin fp32.
    dtype: "fp32",
    license: "Apache-2.0",
    note: "Multilingual 97M-parameter embedding model.",
  },
  "mozilla-en-de": {
    model: "Mozilla/en-de-embedding-distilled",
    dim: 256,
    queryPrefix: "query:",
    license: "MIT",
    note: "Distilled English/German retrieval embedding model.",
  },
  "multilingual-e5-small": {
    model: "Xenova/multilingual-e5-small",
    dim: 384,
    queryPrefix: "query: ",
    documentPrefix: "passage: ",
    license: "MIT",
    note: "Zero-key multilingual E5-small retrieval embedder (384-d, query:/passage: prefixes).",
  },
  "hs-embed-1": {
    model: "hindsight-ai/hs-embed-1",
    dim: 384,
    // The HF repo ships `onnx/model.onnx` with an int8 vocabulary table and no
    // `model_quantized.onnx`, so the default `q8` fetch would 404: pin fp32.
    dtype: "fp32",
    pooling: "mean",
    // Hindsight is mean-pooled + L2-normalized with no instruction prefixes.
    queryPrefix: "",
    documentPrefix: "",
    license: "MIT",
    note: "Zero-key modern multilingual embedder: 112M ModernBERT, 384-d, 8,192 ctx, 8 languages (EN/ES/FR/DE/PT/JA/KO/ZH).",
  },
};

/** Minimal slice of the transformers.js feature-extraction pipeline. */
export type OnnxFeaturePipeline = (
  texts: string | string[],
  options?: Record<string, unknown>,
) => Promise<{ data: Float32Array | number[]; dims?: number[] }>;

export type OnnxPipelineFactory = (
  task: "feature-extraction",
  model: string,
  options: Record<string, unknown>,
) => Promise<OnnxFeaturePipeline>;

/** Minimal slice of the transformers.js `env` object used for cache config. */
export interface OnnxTransformersEnvironment {
  cacheDir?: string;
}

/** Minimal module shape returned by the dynamic `@huggingface/transformers` import. */
export interface OnnxTransformersModule<
  Factory extends (...args: never[]) => unknown = OnnxPipelineFactory,
> {
  pipeline?: Factory;
  env?: OnnxTransformersEnvironment;
}

/**
 * Honour the standard Hugging Face cache environment variables when the
 * optional transformers.js stack is loaded.
 *
 * transformers.js itself defaults `env.cacheDir` to a package-local
 * `node_modules/@huggingface/transformers/.cache` directory and ignores
 * `HF_HOME` / `TRANSFORMERS_CACHE`. Pointing it at the operator-selected cache
 * keeps downloaded weights out of `node_modules` and lets repeated runs reuse
 * the same weights without re-downloading.
 */
export function configureTransformersEnvironment(
  module: { env?: OnnxTransformersEnvironment } | undefined,
  env: Record<string, string | undefined> = process.env,
): void {
  const cacheDir = env.TRANSFORMERS_CACHE?.trim() || env.HF_HOME?.trim();
  if (cacheDir && module?.env) module.env.cacheDir = cacheDir;
}

export interface OnnxLocalEmbedderOptions {
  /** Named preset or a custom model id. Default: `granite-97m`. */
  preset?: string;
  /** Custom model id (overrides `preset`'s model but keeps its dim). */
  model?: string;
  /** Embedding dimensionality. Required for unknown custom model ids. */
  dim?: number;
  /** Override the query prefix (presets define their own). */
  queryPrefix?: string;
  /** Override the document prefix (presets define their own). */
  documentPrefix?: string;
  device?: string;
  /** Overrides the weight precision (presets may pin their own, e.g. `fp32`). */
  dtype?: string;
  /** Pooling strategy passed to the pipeline. Presets may pin their own. */
  pooling?: OnnxPooling;
  normalize?: boolean;
  /** Max characters per text before tokenization (default 1,200 for CPU predictability). */
  maxChars?: number;
  /** Optional ONNX Runtime session options (e.g. intraOpNumThreads). */
  sessionOptions?: Record<string, unknown>;
  /** Calibrated cosine floor for dense hits (default 0.5). */
  minCosine?: number;
  /** Injectable pipeline factory for hermetic tests. */
  pipelineFactory?: OnnxPipelineFactory;
  /** Injectable dynamic module loader for hermetic missing-dependency tests. */
  loadModule?: (specifier: string) => Promise<{ pipeline?: OnnxPipelineFactory; env?: OnnxTransformersEnvironment }>;
}

export const ONNX_MISSING_DEPENDENCY_MESSAGE =
  "OnnxLocalEmbedder requires the optional '@huggingface/transformers' package. " +
  "Install it with `npm install @huggingface/transformers` (or `bun add @huggingface/transformers`), " +
  "or inject a `pipelineFactory` if you already run an ONNX pipeline.";

function resolvePreset(options: OnnxLocalEmbedderOptions): OnnxEmbedderPreset {
  const name = options.preset;
  if (name && ONNX_EMBEDDER_PRESETS[name]) return ONNX_EMBEDDER_PRESETS[name] as OnnxEmbedderPreset;
  const customModel = options.model ?? name;
  if (!customModel) throw new Error("OnnxLocalEmbedder: a preset or model id is required");
  if (!options.dim) {
    throw new Error(
      `OnnxLocalEmbedder: unknown model '${customModel}' — pass an explicit 'dim' when using a custom model id`,
    );
  }
  return {
    model: customModel,
    dim: options.dim,
    ...(options.queryPrefix !== undefined ? { queryPrefix: options.queryPrefix } : {}),
    ...(options.documentPrefix !== undefined ? { documentPrefix: options.documentPrefix } : {}),
  };
}

/**
 * Local CPU ONNX embedder. Stamps `id = "onnx:<model>@<dim>"` so its vectors
 * are never mixed with any other embedder's vectors.
 */
export class OnnxLocalEmbedder implements Embedder {
  readonly id: string;
  readonly dim: number;
  readonly minCosine: number;
  readonly model: string;
  readonly preset?: string;
  readonly queryPrefix?: string;
  readonly documentPrefix?: string;
  private readonly device: string;
  private readonly dtype: string;
  private readonly pooling: "mean" | "cls";
  private readonly normalize: boolean;
  private readonly maxChars: number;
  private readonly sessionOptions?: Record<string, unknown>;
  private readonly pipelineFactory?: OnnxPipelineFactory;
  private readonly loadModule?: (specifier: string) => Promise<{ pipeline?: OnnxPipelineFactory; env?: OnnxTransformersEnvironment }>;
  private pipeline?: Promise<OnnxFeaturePipeline>;

  constructor(options: OnnxLocalEmbedderOptions = {}) {
    const presetName = options.preset && ONNX_EMBEDDER_PRESETS[options.preset] ? options.preset : undefined;
    const preset = resolvePreset(options);
    this.model = preset.model;
    if (presetName) this.preset = presetName;
    this.dim = options.dim ?? preset.dim;
    // Publishing a calibrated floor makes the engine treat an ONNX embedder as
    // Tier C/D calibrated dense (not the uncalibrated Tier A/B default), the
    // same contract `HttpOpenAIEmbedder` exposes with its 0.5 default.
    this.minCosine = options.minCosine ?? preset.minCosine ?? 0.5;
    if (options.queryPrefix !== undefined) this.queryPrefix = options.queryPrefix;
    else if (preset.queryPrefix !== undefined) this.queryPrefix = preset.queryPrefix;
    this.documentPrefix =
      options.documentPrefix !== undefined ? options.documentPrefix : preset.documentPrefix;
    this.device = options.device ?? "cpu";
    // A preset that ships only `onnx/model.onnx` pins fp32; every preset
    // without an explicit dtype keeps the historical `q8` default.
    this.dtype = preset.dtype ?? options.dtype ?? "q8";
    this.pooling = preset.pooling ?? options.pooling ?? "mean";
    this.normalize = options.normalize ?? true;
    this.maxChars =
      typeof options.maxChars === "number" &&
      Number.isFinite(options.maxChars) &&
      options.maxChars >= 1
        ? Math.floor(options.maxChars)
        : DEFAULT_ONNX_EMBED_MAX_CHARS;
    this.sessionOptions = options.sessionOptions;
    this.pipelineFactory = options.pipelineFactory;
    this.loadModule = options.loadModule;
    this.id = `onnx:${this.model}@${this.dim}`;
  }

  /** The embedder has no silent fallback: a load/scoring failure throws. */
  get effectiveMode(): "onnx" {
    return "onnx";
  }

  private async loadPipeline(): Promise<OnnxFeaturePipeline> {
    if (!this.pipeline) {
      const factory = this.pipelineFactory ?? (await loadTransformersFactory(this.loadModule));
      this.pipeline = factory("feature-extraction", this.model, {
        device: this.device,
        dtype: this.dtype,
        ...(this.sessionOptions ? { session_options: this.sessionOptions } : {}),
      });
    }
    return this.pipeline;
  }

  private withQueryPrefix(text: string): string {
    if (!this.queryPrefix) return text;
    return text.startsWith(this.queryPrefix) ? text : `${this.queryPrefix}${text}`;
  }

  private withDocumentPrefix(text: string): string {
    if (!this.documentPrefix) return text;
    return text.startsWith(this.documentPrefix) ? text : `${this.documentPrefix}${text}`;
  }

  private boundText(text: string): string {
    return text.length > this.maxChars ? text.slice(0, this.maxChars) : text;
  }

  private async embedTexts(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const pipeline = await this.loadPipeline();
    const bounded = texts.map((text) => this.boundText(text));
    const output = await pipeline(bounded, {
      pooling: this.pooling,
      normalize: this.normalize,
    });
    const data = output.data instanceof Float32Array ? output.data : Float32Array.from(output.data);
    const rows = texts.length;
    if (data.length % rows !== 0) {
      throw new Error(
        `OnnxLocalEmbedder: pipeline returned ${data.length} values for ${rows} inputs`,
      );
    }
    const width = data.length / rows;
    if (width !== this.dim) {
      throw new Error(
        `OnnxLocalEmbedder: model ${this.model} returned ${width} dims, expected ${this.dim}`,
      );
    }
    const vectors: Float32Array[] = [];
    for (let row = 0; row < rows; row += 1) {
      vectors.push(data.slice(row * width, (row + 1) * width));
    }
    return vectors;
  }

  /** Document embedding (document prefix only; no query prefix). */
  async embed(text: string): Promise<Float32Array> {
    const [vector] = await this.embedTexts([this.withDocumentPrefix(text)]);
    if (!vector) throw new Error("OnnxLocalEmbedder: empty embedding");
    return vector;
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return this.embedTexts(texts.map((text) => this.withDocumentPrefix(text)));
  }

  /** Query embedding (applies the preset's query prefix, e.g. `query:`). */
  async embedQuery(text: string): Promise<Float32Array> {
    const [vector] = await this.embedTexts([this.withQueryPrefix(text)]);
    if (!vector) throw new Error("OnnxLocalEmbedder: empty embedding");
    return vector;
  }

  async embedMultimodal(input: { text?: string; media?: EvidenceMedia }): Promise<Float32Array> {
    const caption = input.media?.caption ? `${input.media.caption}\n` : "";
    return this.embed(`${caption}${input.text ?? ""}`.trim());
  }
}

async function loadTransformersFactory(
  loader?: (specifier: string) => Promise<{
    pipeline?: OnnxPipelineFactory;
    env?: OnnxTransformersEnvironment;
  }>,
): Promise<OnnxPipelineFactory> {
  const moduleName = "@huggingface/transformers";
  try {
    const dynamicImport =
      loader ??
      (new Function("specifier", "return import(specifier)") as (
        specifier: string,
      ) => Promise<{
        pipeline?: OnnxPipelineFactory;
        env?: OnnxTransformersEnvironment;
      }>);
    const module = await dynamicImport(moduleName);
    if (!module.pipeline) throw new Error("module has no `pipeline` export");
    configureTransformersEnvironment(module);
    return module.pipeline;
  } catch {
    throw new Error(ONNX_MISSING_DEPENDENCY_MESSAGE);
  }
}
