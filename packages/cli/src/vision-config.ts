/**
 * Vision role configuration and capability detection.
 *
 * Vision (image input on the compilation role) is the one model capability that
 * cannot be inferred from a model name: an endpoint that accepts `text` may
 * still reject an `image_url` content part, and a provider's catalogue is the
 * only honest source of truth. This module therefore does two things and no
 * more:
 *
 *   1. resolve an *optional* vision role from the environment (or an explicit
 *      caller option), with the same precedence and error style as
 *      `model-config.ts`'s roles:
 *        dedicated   CORTEX_VISION_MODEL + CORTEX_VISION_BASE_URL/_API_KEY
 *        fallback    the already-configured builder role
 *                    (CORTEX_INGEST_MODEL / CORTEX_BUILDER_MODEL), which is
 *                    reused as-is so vision costs zero extra env vars
 *        off         nothing configured: the engine stays text-only, silently
 *                    and without a socket
 *   2. detect, once, whether that endpoint actually accepts an image, and cache
 *      the verdict so `GET /health` can report it without a network call.
 *
 * Secrets stay in `env`. `endpointLabel` is scheme://host:port only (never a
 * path, query or userinfo), and {@link VisionCapabilityStatus} carries a model
 * id and a concurrency, never a URL, key or key path — the same anonymity rule
 * as `model-config.ts`.
 *
 * Failure semantics are deliberate and visible:
 *   vision_unconfigured   no vision role and no builder role
 *   vision_unavailable    the provider says (or the first call proved) the
 *                         model has no image input
 *   vision_probe_failed   the probe could not decide (network, 5xx, timeout)
 *
 * `vision_unavailable` is a latch, not a guess: once a real vision call hits an
 * unsupported-image error, {@link VisionCapabilityRegistry.markUnavailable}
 * flips `/health` and the runtime stops issuing failing calls.
 */

import { isVeniceEndpointUrl } from "@mocaos/cortex-core";

import type { CliEnv } from "./model-config.ts";

/** How the vision role is wired: explicit config, inherited builder, or none. */
export type VisionMode = "dedicated" | "fallback" | "off";

/** Why vision is not active; `null` when it is. */
export type VisionUnavailableReason =
  | "vision_unconfigured"
  | "vision_unavailable"
  | "vision_probe_failed";

/** Resolved vision transport. `endpointLabel` is non-secret (origin only). */
export interface VisionRoleConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Non-secret origin identity (`scheme://host:port`), safe for logs/health. */
  endpointLabel: string;
  concurrency: number;
  mode: "dedicated" | "fallback";
}

/** Explicit caller overrides; each one wins over the matching env var. */
export interface VisionConfigOption {
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  concurrency?: number;
}

/** Health-safe capability view. Never contains a URL, key or key path. */
export interface VisionCapabilityStatus {
  active: boolean;
  mode: VisionMode;
  model: string | null;
  concurrency: number;
  reason: VisionUnavailableReason | null;
}

/**
 * Structural slice of the builder role used as the vision fallback.
 *
 * Deliberately looser than `BuilderLlmConfig` (`endpointLabel` optional) so a
 * caller can pass `stack.builderLlm` unchanged while the label is still
 * recomputed from the URL when absent.
 */
export interface VisionFallbackBuilder {
  baseUrl: string;
  model: string;
  apiKey?: string;
  endpointLabel?: string;
}

/** Bounded, injectable probe controls (hermetic tests pass `fetchImpl`). */
export interface VisionProbeOptions {
  /** Injected fetch; defaults to the global one. */
  fetchImpl?: typeof fetch;
  /**
   * Per-request budget for both probe steps, covering the body read too.
   * Default `10_000 ms`.
   */
  timeoutMs?: number;
  /** Caller cancellation; aborts both probe steps and never poisons the cache. */
  signal?: AbortSignal;
  /** Ignore a cached verdict and probe again. */
  force?: boolean;
  /**
   * How long a cached `probe_failed` verdict is trusted before the next
   * `probeCapability` call retries on its own. Overrides the registry default.
   */
  probeFailedTtlMs?: number;
}

/** Registry-wide cache policy (tests shrink the retry window). */
export interface VisionCapabilityRegistryOptions {
  /**
   * Retry window for `probe_failed` verdicts. Default `30_000 ms`: a startup
   * blip or a provider 5xx must never disable vision forever.
   */
  probeFailedTtlMs?: number;
}

const DEFAULT_VISION_CONCURRENCY = 4;
const MAX_CONCURRENCY = 64;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_PROBE_FAILED_TTL_MS = 30_000;

/**
 * 1×1 PNG used as the chat-probe image.
 *
 * Tiny on purpose: the probe checks *acceptance* of an `image_url` content
 * part, not the model's eyesight, so one pixel keeps prefill cost at a handful
 * of tokens. `VISION_PROBE_IMAGE_DATA_URI` is exported so tests (and future
 * callers) can pin the exact bytes.
 */
export const VISION_PROBE_IMAGE_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4//8/AAX+Av4zEpUUAAAAAElFTkSuQmCC";

/** `data:` URI wrapping {@link VISION_PROBE_IMAGE_BASE64}. */
export const VISION_PROBE_IMAGE_DATA_URI = `data:image/png;base64,${VISION_PROBE_IMAGE_BASE64}`;

const VISION_PROBE_PROMPT = "Reply with the single word OK.";

type CachedVisionVerdict = "capable" | "unavailable" | "probe_failed";

interface CachedVisionEntry {
  verdict: CachedVisionVerdict;
  /** Epoch ms of the verdict; only `probe_failed` ages out (retry TTL). */
  at: number;
}

// ---------------------------------------------------------------------------
// Small parsing helpers (mirrors `model-config.ts` on purpose: one env dialect)
// ---------------------------------------------------------------------------

function text(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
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

/** First defined, non-empty value; caller-provided values win over env. */
function pick(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const candidate = text(value);
    if (candidate) return candidate;
  }
  return undefined;
}

/**
 * Origin identity only: no path, query, userinfo or key can leak through.
 *
 * Three cases matter and all three are handled:
 *   - a real URL → `new URL(...).origin` (credentials are dropped by `origin`);
 *   - a scheme-less `host:port` → `new URL` parses it with the bogus protocol
 *     `localhost:` and an origin of the string `"null"`, so retry with an
 *     implicit `http://`;
 *   - anything unparseable (spaces, stray schemes) → strip every `user:pass@`
 *     pair, so a broken base URL can never leak a credential into `/health`.
 */
function originOf(baseUrl: string): string {
  const candidate = text(baseUrl) ?? "";
  try {
    const url = new URL(candidate);
    if (url.origin !== "null" && (url.protocol === "http:" || url.protocol === "https:")) {
      return url.origin;
    }
  } catch {
    /* not a URL as written */
  }
  try {
    const withScheme = new URL(`http://${candidate.replace(/^\/+/u, "")}`);
    if (withScheme.origin !== "null" && withScheme.hostname) return withScheme.origin;
  } catch {
    /* still not a URL */
  }
  return candidate.replace(/[^/@\s]+@/gu, "").replace(/\/+$/u, "");
}

/** Cache/transport form of a base URL: trailing slashes removed. */
function normalizeBaseUrl(baseUrl: string): string {
  return text(baseUrl)?.replace(/\/+$/u, "") ?? "";
}

/** Bounded concurrency: `1..64`, default 4, invalid env is an operator error. */
function resolveConcurrency(env: CliEnv, option: VisionConfigOption): number {
  if (option.concurrency !== undefined) {
    if (!Number.isInteger(option.concurrency) || option.concurrency <= 0) {
      throw new Error(
        `vision: concurrency must be a positive integer (got "${option.concurrency}")`,
      );
    }
    return Math.min(option.concurrency, MAX_CONCURRENCY);
  }
  const parsed =
    integer(env.CORTEX_VISION_CONCURRENCY, "CORTEX_VISION_CONCURRENCY") ??
    DEFAULT_VISION_CONCURRENCY;
  return Math.min(Math.max(parsed, 1), MAX_CONCURRENCY);
}

// ---------------------------------------------------------------------------
// Configuration resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the optional vision role.
 *
 * Order, highest first: explicit `option.model` → `CORTEX_VISION_MODEL` →
 * the builder role as a `fallback` → `undefined` (vision off, honest reason
 * `vision_unconfigured`).
 *
 * A dedicated model with no resolvable base URL is an operator error, not a
 * silent fallback: it names both variables it accepts, exactly like
 * `model-config.ts` does for its own roles.
 */
export function resolveVisionConfig(
  env: CliEnv = process.env,
  builderLlm?: VisionFallbackBuilder,
  option: VisionConfigOption = {},
): VisionRoleConfig | undefined {
  const dedicatedModel = pick(option.model, env.CORTEX_VISION_MODEL);

  if (dedicatedModel) {
    const baseUrl = pick(
      option.baseUrl,
      env.CORTEX_VISION_BASE_URL,
      env.CORTEX_LLM_BASE_URL,
      builderLlm?.baseUrl,
    );
    if (!baseUrl) {
      throw new Error(
        "vision: CORTEX_VISION_BASE_URL (or CORTEX_LLM_BASE_URL) is required alongside CORTEX_VISION_MODEL",
      );
    }
    const apiKey = pick(
      option.apiKey,
      env.CORTEX_VISION_API_KEY,
      env.CORTEX_LLM_API_KEY,
      builderLlm?.apiKey,
    );
    return {
      baseUrl,
      model: dedicatedModel,
      ...(apiKey ? { apiKey } : {}),
      endpointLabel: originOf(baseUrl),
      concurrency: resolveConcurrency(env, option),
      mode: "dedicated",
    };
  }

  // Fallback reuses the builder endpoint/model/key verbatim: a stack that
  // already compiles documents gains image input with zero new variables.
  const fallbackBaseUrl = text(builderLlm?.baseUrl);
  const fallbackModel = text(builderLlm?.model);
  if (fallbackBaseUrl && fallbackModel) {
    const apiKey = text(builderLlm?.apiKey);
    return {
      baseUrl: fallbackBaseUrl,
      model: fallbackModel,
      ...(apiKey ? { apiKey } : {}),
      endpointLabel: pick(builderLlm?.endpointLabel) ?? originOf(fallbackBaseUrl),
      concurrency: resolveConcurrency(env, option),
      mode: "fallback",
    };
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Operator-facing hints (the one place the env vocabulary is spelled out)
// ---------------------------------------------------------------------------

/**
 * The env pair an operator must set, in resolution order.
 *
 * Lives here, next to {@link resolveVisionConfig}, so the CLI never restates
 * (or drifts from) the contract.
 */
export const VISION_CONFIG_ENV_HINT =
  "CORTEX_VISION_MODEL (+ CORTEX_VISION_BASE_URL, CORTEX_VISION_API_KEY), " +
  "or the builder role's CORTEX_INGEST_MODEL (+ CORTEX_INGEST_BASE_URL)";

/** Actionable line for a stack where no vision role could be resolved. */
export function visionUnconfiguredMessage(): string {
  return `vision is not configured: set ${VISION_CONFIG_ENV_HINT} so vision can run.`;
}

/**
 * Why the resolved role is not usable, and the variable that fixes it.
 *
 * `probe_failed` is a transport problem, so it names the endpoint variables;
 * `vision_unavailable` is a model-capability problem, so it names the model.
 */
export function visionCapabilityHint(
  config: VisionRoleConfig,
  reason: VisionUnavailableReason,
): string {
  return reason === "vision_unavailable"
    ? `model ${config.model} rejected image input; point CORTEX_VISION_MODEL at a vision-capable model`
    : `the capability probe could not reach ${config.endpointLabel}; ` +
        "check CORTEX_VISION_BASE_URL / CORTEX_VISION_API_KEY";
}

// ---------------------------------------------------------------------------
// Provider metadata
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Explicit boolean-ish capability flag; `undefined` means "not stated". */
function booleanFlag(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return undefined;
}

/** `architecture.modality` / `input_modalities` string form. */
function modalityFlag(value: unknown): boolean | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  return (
    normalized.includes("image") ||
    normalized.includes("multimodal") ||
    normalized.includes("multi-modal")
  );
}

function modalityListFlag(value: unknown): boolean | undefined {
  if (!Array.isArray(value)) return undefined;
  const names = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  if (names.length === 0) return undefined;
  return names.some(
    (entry) =>
      entry.includes("image") ||
      entry.includes("multimodal") ||
      entry.includes("multi-modal"),
  );
}

/**
 * Read the provider's *explicit* vision statement for one `/models` entry.
 *
 * Recognized (first stated value wins, `undefined` = no statement):
 *   `model_spec.capabilities.supportsVision`   (Venice)
 *   `capabilities.supportsVision` / `capabilities.vision`   (OpenAI-compatible)
 *   `supports_vision`   (flat)
 *   `architecture.modality` containing `image` / `multimodal`
 *   `architecture.input_modalities` containing `image`
 *
 * A stated `false` (or an explicitly text-only modality list) is as valuable as
 * a stated `true`: it avoids a wasted chat probe and reports the truth.
 */
export function explicitVisionFlag(entry: Record<string, unknown>): boolean | undefined {
  const modelSpec = asRecord(entry.model_spec);
  const modelSpecCapabilities = asRecord(modelSpec?.capabilities);
  const capabilities = asRecord(entry.capabilities);

  const candidates: Array<unknown> = [
    modelSpecCapabilities?.supportsVision,
    capabilities?.supportsVision,
    capabilities?.vision,
    entry.supports_vision,
  ];
  for (const candidate of candidates) {
    const flag = booleanFlag(candidate);
    if (flag !== undefined) return flag;
  }

  const architecture = asRecord(entry.architecture);
  const modality = modalityFlag(architecture?.modality);
  if (modality !== undefined) return modality;
  const inputModalities = modalityListFlag(architecture?.input_modalities);
  if (inputModalities !== undefined) return inputModalities;
  return undefined;
}

function findModelEntry(payload: unknown, model: string): Record<string, unknown> | undefined {
  const root = asRecord(payload);
  const data = root?.data;
  if (!Array.isArray(data)) return undefined;
  for (const entry of data) {
    const record = asRecord(entry);
    if (record && record.id === model) return record;
  }
  return undefined;
}

/**
 * Endpoint failures that say nothing about modalities: a credential, billing or
 * back-pressure error can mention "image" (e.g. `invalid image api key`) without
 * implying anything about image *input* support.
 */
const AUTH_OR_BILLING_TERMS = [
  "api key",
  "api_key",
  "unauthorized",
  "forbidden",
  "quota",
  "rate limit",
  "rate_limit",
  "authentication",
  "billing",
  "insufficient",
] as const;

/**
 * A rejected *format* or an *audio* complaint is not a statement about vision
 * capability: the model may take images and merely dislike webp/gif, and an
 * audio-only model is a different question.
 */
const NON_VISION_MODALITY_TERMS = [
  "unsupported image format",
  "unsupported_image_format",
  "image/webp",
  "image/gif",
  "modality: audio",
  "modality:audio",
  "audio input",
  "audio_only",
  "audio-only",
  "audio modality",
] as const;

/** Words that name the capability under test. */
const VISION_MODALITY_TOKENS = ["image", "vision", "multimodal", "multi-modal"] as const;

/** Words that explicitly state "this input is not accepted". */
const UNSUPPORTED_TOKENS = [
  "does not support",
  "doesn't support",
  "do not support",
  "don't support",
  "not supported",
  "not support",
  "unsupported",
  "does not accept",
  "doesn't accept",
  "do not accept",
  "not accept",
  "not capable",
  "cannot accept",
  "can't accept",
  "text-only",
  "text only",
] as const;

/** Whole phrases that state the capability is absent without a modality token. */
const VISION_UNSUPPORTED_PHRASES = [
  "not a vision model",
  "vision is not supported",
  "vision not supported",
  "text-only model",
  "text only model",
  "no image support",
  // OpenAI answers a text-only model with a sentence that carries no
  // `not supported` token, only a restriction: "This model only supports text;
  // image input is only supported by certain models".
  "only supported by certain models",
  // OpenRouter routes by modality and answers 404 with this catalogue fact.
  "no endpoints found that support image",
] as const;

function containsAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((needle) => haystack.includes(needle));
}

/**
 * True when an HTTP error body explicitly blames image/vision input.
 *
 * Providers disagree on wording but agree on status: `400`, `404` and `422` are
 * the "this model cannot take that content part" family. Precision matters more
 * than recall here, because a false positive latches `vision_unavailable` and
 * silently disables a working model, so:
 *
 *   1. an auth/billing/rate-limit body is never a vision verdict;
 *   2. a format-only (`unsupported image format`, `image/webp`) or audio-only
 *      (`modality: audio`) complaint is never a vision verdict;
 *   3. otherwise the same sentence must name a vision modality *and* an
 *      unsupported token (or an explicit whole phrase such as
 *      `not a vision model` / `text-only model`).
 *
 * Used by the probe *and* by runtime callers: the first such error latches
 * `vision_unavailable` through {@link VisionCapabilityRegistry.markUnavailable}.
 */
export function isVisionUnsupportedError(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 404 && status !== 422) return false;
  const lower = bodyText.toLowerCase();
  if (containsAny(lower, AUTH_OR_BILLING_TERMS)) return false;
  if (containsAny(lower, NON_VISION_MODALITY_TERMS)) return false;
  if (containsAny(lower, VISION_UNSUPPORTED_PHRASES)) return true;

  // Sentence-scoped: "image is fine; audio unsupported" must not match.
  for (const sentence of lower.split(/[.!?;\n]+/u)) {
    if (!containsAny(sentence, VISION_MODALITY_TOKENS)) continue;
    if (containsAny(sentence, UNSUPPORTED_TOKENS)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Bounded request (headers *and* body)
// ---------------------------------------------------------------------------

function abortError(): Error {
  const error = new Error("vision probe aborted");
  error.name = "AbortError";
  return error;
}

/**
 * One request whose budget covers the **whole exchange**, body included.
 *
 * The bug this prevents: headers can arrive in milliseconds while the body
 * stalls for minutes (a proxy holding the stream, a half-dead GPU box). Clearing
 * the timer when `fetch()` resolves would leave `await response.text()` plugged
 * into that stall forever, so the controller, the timer and the caller's signal
 * stay armed until `consume` has finished. On abort the body is cancelled and
 * the pending read is raced out, so a runtime whose body ignores the signal
 * still settles.
 */
async function withBoundedResponse<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: Omit<RequestInit, "signal">,
  timeoutMs: number,
  external: AbortSignal | undefined,
  consume: (response: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  if (external?.aborted) controller.abort();
  external?.addEventListener("abort", forwardAbort, { once: true });

  let response: Response | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const fail = () => {
      try {
        const cancellation = response?.body?.cancel();
        void cancellation?.catch(() => undefined);
      } catch {
        /* body already locked, errored or closed */
      }
      reject(abortError());
    };
    if (controller.signal.aborted) {
      fail();
      return;
    }
    controller.signal.addEventListener("abort", fail, { once: true });
  });

  try {
    response = await Promise.race([
      fetchImpl(url, { ...init, signal: controller.signal }),
      aborted,
    ]);
    return await Promise.race([consume(response), aborted]);
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", forwardAbort);
  }
}

function headersFor(
  config: VisionRoleConfig,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    accept: "application/json",
    ...extra,
    ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
  };
}

// ---------------------------------------------------------------------------
// Capability registry
// ---------------------------------------------------------------------------

function unconfiguredVisionStatus(): VisionCapabilityStatus {
  return {
    active: false,
    mode: "off",
    model: null,
    concurrency: 0,
    reason: "vision_unconfigured",
  };
}

/** Pure mapping: a configured role plus an optional verdict → health status. */
function deriveVisionStatus(
  config: VisionRoleConfig,
  verdict: CachedVisionVerdict | undefined,
): VisionCapabilityStatus {
  if (verdict === "unavailable" || verdict === "probe_failed") {
    return {
      active: false,
      mode: "off",
      model: config.model,
      concurrency: config.concurrency,
      reason: verdict === "unavailable" ? "vision_unavailable" : "vision_probe_failed",
    };
  }
  // `capable`, or not yet probed: the configured role is what we report.
  return {
    active: true,
    mode: config.mode,
    model: config.model,
    concurrency: config.concurrency,
    reason: null,
  };
}

/**
 * Verdict cache for one or more vision endpoints.
 *
 * The contract that makes this usable on `GET /health`:
 *
 *   - {@link getCachedStatus} is synchronous, allocation-only, zero syscalls,
 *     zero network. It never probes.
 *   - {@link probeCapability} does the only I/O, at most twice (catalogue, then
 *     one chat call), and caches the verdict per `normalizedBaseUrl::model`.
 *   - {@link markUnavailable} / {@link markCapable} let the runtime latch the
 *     truth from a real vision call, so a text-only model fails once instead of
 *     on every document.
 *   - `probe_failed` is the *only* verdict with a retry window
 *     (`probeFailedTtlMs`, default 30 s): a transient startup blip must never
 *     disable vision permanently. A caller abort never caches anything.
 *
 * An unprobed role is reported `active: true` (the operator configured it; the
 * first real call is the proof), while a probe that *proved* no vision flips it
 * to `active: false, mode: "off", reason: "vision_unavailable"` immediately.
 */
export class VisionCapabilityRegistry {
  private readonly verdicts = new Map<string, CachedVisionEntry>();
  private readonly probeFailedTtlMs: number;

  constructor(options: VisionCapabilityRegistryOptions = {}) {
    this.probeFailedTtlMs = options.probeFailedTtlMs ?? DEFAULT_PROBE_FAILED_TTL_MS;
  }

  /** Cache identity: one verdict per endpoint+model pair. */
  cacheKey(config: VisionRoleConfig): string {
    return `${normalizeBaseUrl(config.baseUrl)}::${config.model}`;
  }

  /** Cached verdict, if any. Synchronous, no I/O. */
  cachedVerdict(config: VisionRoleConfig): CachedVisionVerdict | undefined {
    return this.verdicts.get(this.cacheKey(config))?.verdict;
  }

  /**
   * Health-safe status. **O(1), zero-syscall, zero-network** — safe to call on
   * every `GET /health`.
   */
  getCachedStatus(config?: VisionRoleConfig): VisionCapabilityStatus {
    if (!config) return unconfiguredVisionStatus();
    return deriveVisionStatus(config, this.verdicts.get(this.cacheKey(config))?.verdict);
  }

  /** Latch `vision_unavailable` (e.g. the first call rejected an image part). */
  markUnavailable(config?: VisionRoleConfig): VisionCapabilityStatus {
    if (config) {
      this.verdicts.set(this.cacheKey(config), { verdict: "unavailable", at: Date.now() });
    }
    return this.getCachedStatus(config);
  }

  /** Latch `capable` (e.g. a real vision call succeeded). */
  markCapable(config?: VisionRoleConfig): VisionCapabilityStatus {
    if (config) {
      this.verdicts.set(this.cacheKey(config), { verdict: "capable", at: Date.now() });
    }
    return this.getCachedStatus(config);
  }

  /**
   * Detect whether this endpoint accepts an image, once, and cache it.
   *
   * Step 1 asks the catalogue (`GET /models`) for an explicit statement about
   * `config.model`; a stated `true`/`false` is final and costs no chat call.
   * Step 2 is the fallback: one bounded `POST /chat/completions` with a 1×1
   * PNG. `200` proves vision; an image/vision-unsupported `400/404/422` proves
   * the absence of it; anything else (network, 5xx, timeout, auth) is cached as
   * `probe_failed` so `/health` stays honest instead of guessing.
   *
   * Cached verdicts are returned as-is unless `force: true`. A `probe_failed`
   * verdict older than `probeFailedTtlMs` re-probes automatically, and a probe
   * cut short by the caller's `signal` is never cached.
   */
  async probeCapability(
    config: VisionRoleConfig,
    options: VisionProbeOptions = {},
  ): Promise<VisionCapabilityStatus> {
    const ttl = options.probeFailedTtlMs ?? this.probeFailedTtlMs;
    const cached = this.verdicts.get(this.cacheKey(config));
    if (options.force !== true && cached) {
      const staleProbeFailure =
        cached.verdict === "probe_failed" && Date.now() - cached.at >= ttl;
      if (!staleProbeFailure) return deriveVisionStatus(config, cached.verdict);
    }

    const fetchImpl: typeof fetch = options.fetchImpl ?? globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const base = normalizeBaseUrl(config.baseUrl);

    const catalogueVerdict = await this.probeModelMetadata(
      base,
      config,
      fetchImpl,
      timeoutMs,
      options.signal,
    );
    if (catalogueVerdict) return this.commit(config, catalogueVerdict, options);

    const chatVerdict = await this.probeChatCompletion(
      base,
      config,
      fetchImpl,
      timeoutMs,
      options.signal,
    );
    return this.commit(config, chatVerdict, options);
  }

  /**
   * Cache the verdict — except when the *caller* aborted: a cancellation is not
   * a fact about the endpoint, so the next call must be free to probe again.
   */
  private commit(
    config: VisionRoleConfig,
    verdict: CachedVisionVerdict,
    options: VisionProbeOptions,
  ): VisionCapabilityStatus {
    if (options.signal?.aborted !== true) {
      this.verdicts.set(this.cacheKey(config), { verdict, at: Date.now() });
    }
    return deriveVisionStatus(config, verdict);
  }

  /** Step 1: catalogue metadata, `undefined` when it cannot decide. */
  private async probeModelMetadata(
    base: string,
    config: VisionRoleConfig,
    fetchImpl: typeof fetch,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<"capable" | "unavailable" | undefined> {
    const payload = await withBoundedResponse<unknown>(
      fetchImpl,
      `${base}/models`,
      { method: "GET", headers: headersFor(config) },
      timeoutMs,
      signal,
      async (response) => {
        if (!response.ok) {
          await response.text().catch(() => "");
          return undefined;
        }
        try {
          return (await response.json()) as unknown;
        } catch {
          return undefined;
        }
      },
    ).catch(() => undefined);

    if (payload === undefined) return undefined;
    const entry = findModelEntry(payload, config.model);
    if (!entry) return undefined;
    const flag = explicitVisionFlag(entry);
    if (flag === true) return "capable";
    if (flag === false) return "unavailable";
    return undefined;
  }

  /** Step 2: one 1×1 PNG chat completion; the only call that can be indecisive. */
  private async probeChatCompletion(
    base: string,
    config: VisionRoleConfig,
    fetchImpl: typeof fetch,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<"capable" | "unavailable" | "probe_failed"> {
    const venice = isVeniceEndpointUrl(config.baseUrl);
    const payload: Record<string, unknown> = {
      model: config.model,
      max_tokens: 16,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: VISION_PROBE_PROMPT },
            { type: "image_url", image_url: { url: VISION_PROBE_IMAGE_DATA_URI } },
          ],
        },
      ],
      ...(venice
        ? // Venice rejects the vLLM/SGLang knob and spends its budget on a
          // persona prompt unless thinking is explicitly off.
          { reasoning_effort: "none" }
        : { chat_template_kwargs: { enable_thinking: false } }),
    };

    return await withBoundedResponse<"capable" | "unavailable" | "probe_failed">(
      fetchImpl,
      `${base}/chat/completions`,
      {
        method: "POST",
        headers: headersFor(config, { "content-type": "application/json" }),
        body: JSON.stringify(payload),
      },
      timeoutMs,
      signal,
      async (response) => {
        if (response.ok) {
          // The content does not matter; acceptance of the image part does.
          await response.text().catch(() => "");
          return "capable";
        }
        let bodyText = "";
        try {
          bodyText = await response.text();
        } catch {
          bodyText = "";
        }
        return isVisionUnsupportedError(response.status, bodyText)
          ? "unavailable"
          : "probe_failed";
      },
    ).catch(() => "probe_failed" as const);
  }
}
