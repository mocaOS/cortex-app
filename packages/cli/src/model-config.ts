/**
 * Env-driven model stack for the local daemon and the CLI.
 *
 * Every role is optional and strictly environment-driven: with no
 * `CORTEX_*_BASE_URL` variables set the builder returns an empty stack and the
 * engine stays in Tier 0 (deterministic local embedder, zero sockets, no API
 * key). Nothing here reads a config file, a database row or a vendor default.
 *
 * Roles:
 *   embedder      CORTEX_EMBEDDING_*        (or CORTEX_EMBEDDING_ONNX_PRESET)
 *   reranker      CORTEX_RERANK_*           (call opt-in: recall({ rerank: true }))
 *   decisionModel CORTEX_DECISION_*         (write-time injection/conflict screen)
 *   builderLlm    CORTEX_BUILDER_*          (agent-as-compiler swarm worker)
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
}

export interface ModelStack {
  embedder?: Embedder;
  reranker?: Reranker;
  decisionModel?: DecisionModel;
  builderLlm?: BuilderLlmConfig;
  summary: ModelStackSummary;
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);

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

function originOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return baseUrl.replace(/\/+$/u, "");
  }
}

function requirePair(
  baseUrl: string | undefined,
  model: string | undefined,
  role: string,
  envNames: [string, string],
): void {
  if (baseUrl && !model) {
    throw new Error(`${role}: ${envNames[1]} is required alongside ${envNames[0]}`);
  }
  if (model && !baseUrl) {
    throw new Error(`${role}: ${envNames[0]} is required alongside ${envNames[1]}`);
  }
}

function buildEmbedder(env: CliEnv, egress: Set<string>): Embedder | undefined {
  const baseUrl = text(env.CORTEX_EMBEDDING_BASE_URL);
  const model = text(env.CORTEX_EMBEDDING_MODEL);
  const preset = text(env.CORTEX_EMBEDDING_ONNX_PRESET);
  requirePair(baseUrl, model, "embedder", [
    "CORTEX_EMBEDDING_BASE_URL",
    "CORTEX_EMBEDDING_MODEL",
  ]);
  if (baseUrl && model) {
    const dim = integer(env.CORTEX_EMBEDDING_DIM, "CORTEX_EMBEDDING_DIM") ?? 0;
    const apiKey = text(env.CORTEX_EMBEDDING_API_KEY);
    egress.add(originOf(baseUrl));
    return new HttpOpenAIEmbedder({
      baseUrl,
      model,
      ...(dim > 0 ? { dim } : {}),
      ...(apiKey ? { apiKey } : {}),
      multimodal: flagValue(env.CORTEX_EMBEDDING_MULTIMODAL) ?? false,
    });
  }
  if (preset) {
    if (!(preset in ONNX_EMBEDDER_PRESETS)) {
      throw new Error(
        `embedder: unknown CORTEX_EMBEDDING_ONNX_PRESET "${preset}" (known: ${Object.keys(
          ONNX_EMBEDDER_PRESETS,
        ).join(", ")})`,
      );
    }
    return new OnnxLocalEmbedder({ preset });
  }
  return undefined;
}

function buildReranker(env: CliEnv, egress: Set<string>): Reranker | undefined {
  const baseUrl = text(env.CORTEX_RERANK_BASE_URL);
  const model = text(env.CORTEX_RERANK_MODEL);
  const enabled = flagValue(env.CORTEX_RERANK);
  requirePair(baseUrl, model, "reranker", ["CORTEX_RERANK_BASE_URL", "CORTEX_RERANK_MODEL"]);
  if (enabled === false) return undefined;
  if (enabled === true && (!baseUrl || !model)) {
    throw new Error(
      "reranker: CORTEX_RERANK=on requires CORTEX_RERANK_BASE_URL and CORTEX_RERANK_MODEL",
    );
  }
  if (!baseUrl || !model) return undefined;
  const apiKey = text(env.CORTEX_RERANK_API_KEY);
  egress.add(originOf(baseUrl));
  return new HttpReranker({ baseUrl, model, ...(apiKey ? { apiKey } : {}) });
}

function buildDecisionModel(env: CliEnv, egress: Set<string>): DecisionModel | undefined {
  const baseUrl = text(env.CORTEX_DECISION_BASE_URL);
  const model = text(env.CORTEX_DECISION_MODEL);
  requirePair(baseUrl, model, "decisionModel", [
    "CORTEX_DECISION_BASE_URL",
    "CORTEX_DECISION_MODEL",
  ]);
  if (!baseUrl || !model) return undefined;
  const apiKey = text(env.CORTEX_DECISION_API_KEY);
  egress.add(originOf(baseUrl));
  return new HttpDecisionsClient({ baseUrl, model, ...(apiKey ? { apiKey } : {}) });
}

function buildBuilderLlm(env: CliEnv, egress: Set<string>): BuilderLlmConfig | undefined {
  const baseUrl = text(env.CORTEX_BUILDER_BASE_URL);
  const model = text(env.CORTEX_BUILDER_MODEL);
  requirePair(baseUrl, model, "builderLlm", ["CORTEX_BUILDER_BASE_URL", "CORTEX_BUILDER_MODEL"]);
  if (!baseUrl || !model) return undefined;
  const apiKey = text(env.CORTEX_BUILDER_API_KEY);
  const origin = originOf(baseUrl);
  egress.add(origin);
  return {
    baseUrl,
    model,
    ...(apiKey ? { apiKey } : {}),
    endpointLabel: origin,
  };
}

/**
 * Build the complete optional model stack from environment variables.
 *
 * Unset means absent, never "default endpoint": an empty stack is a valid,
 * fully functional Tier 0 configuration.
 */
export function loadModelStackFromEnv(env: CliEnv = process.env): ModelStack {
  const egress = new Set<string>();
  const embedder = buildEmbedder(env, egress);
  const reranker = buildReranker(env, egress);
  const decisionModel = buildDecisionModel(env, egress);
  const builderLlm = buildBuilderLlm(env, egress);

  const roles: ModelStackSummary["roles"] = [];
  if (embedder) roles.push("embedder");
  if (reranker) roles.push("reranker");
  if (decisionModel) roles.push("decisionModel");
  if (builderLlm) roles.push("builderLlm");

  return {
    ...(embedder ? { embedder } : {}),
    ...(reranker ? { reranker } : {}),
    ...(decisionModel ? { decisionModel } : {}),
    ...(builderLlm ? { builderLlm } : {}),
    summary: {
      mode: roles.length === 0 ? "local-deterministic" : "configured",
      roles,
      egressHosts: [...egress].sort(),
      embedder: embedder?.id ?? null,
      reranker: reranker?.id ?? null,
      decisionModel: decisionModel?.id ?? null,
      builder: builderLlm ? `${builderLlm.model}@${builderLlm.endpointLabel}` : null,
    },
  };
}
