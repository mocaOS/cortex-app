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

export interface OnnxEmbedderPreset {
  model: string;
  dim: number;
  /** Prefix prepended to *queries* only (document text stays unprefixed). */
  queryPrefix?: string;
  license?: string;
  note?: string;
}

export const ONNX_EMBEDDER_PRESETS: Record<string, OnnxEmbedderPreset> = {
  "granite-97m": {
    model: "ibm-granite/granite-embedding-97m-multilingual-r2",
    dim: 384,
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

export interface OnnxLocalEmbedderOptions {
  /** Named preset or a custom model id. Default: `granite-97m`. */
  preset?: string;
  /** Custom model id (overrides `preset`'s model but keeps its dim). */
  model?: string;
  /** Embedding dimensionality. Required for unknown custom model ids. */
  dim?: number;
  /** Override the query prefix (presets define their own). */
  queryPrefix?: string;
  device?: string;
  dtype?: string;
  /** Pooling strategy passed to the pipeline. Default `mean`. */
  pooling?: "mean" | "cls";
  normalize?: boolean;
  /** Injectable pipeline factory for hermetic tests. */
  pipelineFactory?: OnnxPipelineFactory;
  /** Injectable dynamic module loader for hermetic missing-dependency tests. */
  loadModule?: (specifier: string) => Promise<{ pipeline?: OnnxPipelineFactory }>;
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
    ...(options.queryPrefix ? { queryPrefix: options.queryPrefix } : {}),
  };
}

/**
 * Local CPU ONNX embedder. Stamps `id = "onnx:<model>@<dim>"` so its vectors
 * are never mixed with any other embedder's vectors.
 */
export class OnnxLocalEmbedder implements Embedder {
  readonly id: string;
  readonly dim: number;
  readonly model: string;
  readonly preset?: string;
  readonly queryPrefix?: string;
  private readonly device: string;
  private readonly dtype: string;
  private readonly pooling: "mean" | "cls";
  private readonly normalize: boolean;
  private readonly pipelineFactory?: OnnxPipelineFactory;
  private readonly loadModule?: (specifier: string) => Promise<{ pipeline?: OnnxPipelineFactory }>;
  private pipeline?: Promise<OnnxFeaturePipeline>;

  constructor(options: OnnxLocalEmbedderOptions = {}) {
    const presetName = options.preset && ONNX_EMBEDDER_PRESETS[options.preset] ? options.preset : undefined;
    const preset = resolvePreset(options);
    this.model = preset.model;
    if (presetName) this.preset = presetName;
    this.dim = options.dim ?? preset.dim;
    if (options.queryPrefix !== undefined) this.queryPrefix = options.queryPrefix;
    else if (preset.queryPrefix !== undefined) this.queryPrefix = preset.queryPrefix;
    this.device = options.device ?? "cpu";
    this.dtype = options.dtype ?? "q8";
    this.pooling = options.pooling ?? "mean";
    this.normalize = options.normalize ?? true;
    this.pipelineFactory = options.pipelineFactory;
    this.loadModule = options.loadModule;
    this.id = `onnx:${this.model}@${this.dim}`;
  }

  private async loadPipeline(): Promise<OnnxFeaturePipeline> {
    if (!this.pipeline) {
      const factory = this.pipelineFactory ?? (await loadTransformersFactory(this.loadModule));
      this.pipeline = factory("feature-extraction", this.model, {
        device: this.device,
        dtype: this.dtype,
      });
    }
    return this.pipeline;
  }

  private withQueryPrefix(text: string): string {
    if (!this.queryPrefix) return text;
    return text.startsWith(this.queryPrefix) ? text : `${this.queryPrefix}${text}`;
  }

  private async embedTexts(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const pipeline = await this.loadPipeline();
    const output = await pipeline(texts, {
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

  /** Document embedding (no query prefix). */
  async embed(text: string): Promise<Float32Array> {
    const [vector] = await this.embedTexts([text]);
    if (!vector) throw new Error("OnnxLocalEmbedder: empty embedding");
    return vector;
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return this.embedTexts(texts);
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
  loader?: (specifier: string) => Promise<{ pipeline?: OnnxPipelineFactory }>,
): Promise<OnnxPipelineFactory> {
  const moduleName = "@huggingface/transformers";
  try {
    const dynamicImport =
      loader ??
      (new Function("specifier", "return import(specifier)") as (
        specifier: string,
      ) => Promise<{ pipeline?: OnnxPipelineFactory }>);
    const module = await dynamicImport(moduleName);
    if (!module.pipeline) throw new Error("module has no `pipeline` export");
    return module.pipeline;
  } catch {
    throw new Error(ONNX_MISSING_DEPENDENCY_MESSAGE);
  }
}
