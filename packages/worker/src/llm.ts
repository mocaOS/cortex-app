/**
 * Vendor-neutral compiler LLM transport.
 *
 * Cortex never depends on one model vendor. A swarm worker only needs an
 * OpenAI-compatible `/chat/completions` endpoint (Ollama, vLLM, OpenRouter,
 * Venice, DeepSeek, …) that can return a JSON object. Everything in this file
 * is deliberately boring: zero hardcoded endpoints, zero hardcoded keys, no
 * worker retry loop — only the transport-level exception a polite HTTP 429
 * backoff needs, plus the one parameter-fallback retry each request shape
 * carries (the worker still owns retries, bisection and budgets).
 */

/** Structured failure from a compiler model endpoint. */
export class CompilerLlmError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.name = "CompilerLlmError";
    this.code = code;
    if (details) this.details = details;
  }
}

export interface CompilerLlmUsage {
  inputTokens: number;
  outputTokens: number;
  /**
   * Wave 36 (P0) — prompt tokens the provider served from its prefix/KV cache
   * (`usage.prompt_tokens_details.cached_tokens`, or Anthropic's
   * `cache_read_input_tokens`). Optional: an endpoint that reports no cache
   * telemetry simply omits it, and every reader treats `undefined` as "not
   * reported" rather than zero.
   */
  cachedInputTokens?: number;
}

/** Minimal fetch surface so tests and custom runtimes can inject a dispatcher. */
export type CompilerFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface CompilerLlmCompletion {
  json: unknown;
  usage: CompilerLlmUsage;
}

/**
 * The only capability a swarm worker needs from an agent model: answer a
 * prompt with one JSON value and report token usage honestly.
 */
export interface CompilerLlmClient {
  readonly model: string;
  /** Stable, non-secret endpoint identity recorded on every derived belief. */
  readonly endpointLabel: string;
  /**
   * One JSON completion. `signal` is optional and trailing so every existing
   * mock/transport keeps compiling; a transport that honours it must reject
   * with `CompilerLlmError("llm.aborted")` the moment the caller aborts.
   */
  completeJson(
    systemPrompt: string,
    userPrompt: string,
    maxTokens?: number,
    signal?: AbortSignal,
  ): Promise<CompilerLlmCompletion>;
}

export interface OpenAICompatibleCompilerClientOptions {
  /** Base URL, e.g. `http://localhost:11434/v1` or `https://openrouter.ai/api/v1`. */
  baseUrl: string;
  model: string;
  /** Bearer token. Omit for local endpoints that need no auth. */
  apiKey?: string;
  /** Override the endpoint identity stored on beliefs (never include secrets). */
  endpointLabel?: string;
  timeoutMs?: number;
  temperature?: number;
  /** Injectable fetch for tests and for runtimes with a custom dispatcher. */
  fetch?: CompilerFetch;
  headers?: Record<string, string>;
  /**
   * Ask a hybrid-reasoning model (Qwen3, DeepSeek-R1, GLM, …) to skip its
   * thinking phase for structured extraction. Sent as
   * `chat_template_kwargs: { enable_thinking: false }`; an endpoint that
   * rejects the parameter is retried once without it and the client remembers
   * the rejection. Venice has no `chat_template_kwargs` and answers HTTP 400
   * when it sees it, so a Venice endpoint gets `reasoning_effort: "none"`
   * instead (see {@link isVeniceEndpointUrl}). Default `true`.
   */
  disableThinking?: boolean;
  /**
   * Wave 38.1 (P2) — upper bound for one polite HTTP 429 backoff wait, in ms.
   * A provider hint is clamped to `[50, min(15_000, maxRateLimitWaitMs)]`; a
   * value below `50` (including `0`) lets a caller — tests, a batch shutdown —
   * cap the wait instead of blocking on a provider's long reset hint. Default
   * `15_000`.
   */
  maxRateLimitWaitMs?: number;
}

/**
 * Wave 38.1 (P2) — polite 429 retries per call. Two retries (three requests)
 * is the whole budget: a provider that is still throttling after that is a
 * caller-visible `llm.http_error`, never a worker-owned retry loop.
 */
export const MAX_RATE_LIMIT_RETRIES = 2;

/** Backoff floor: a retry is never an instant hot loop. */
const MIN_RATE_LIMIT_WAIT_MS = 50;
/** Backoff ceiling: one call never blocks the ingest pipeline for longer. */
const MAX_RATE_LIMIT_WAIT_MS = 15_000;

/**
 * True when `url` points at a Venice endpoint (`api.venice.ai` or any
 * `*.venice.ai` host). Never throws: a malformed URL is simply not Venice, so
 * the generic OpenAI-compatible request shape stays in charge.
 */
export function isVeniceEndpointUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "api.venice.ai" || host.endsWith(".venice.ai");
  } catch {
    return false;
  }
}

/**
 * Wave 38.1 (P2) — the wait before one polite 429 retry, in ms.
 *
 * Precedence, exactly as the live Venice/OpenAI-compatible probes showed it:
 *
 *  1. `x-ratelimit-reset-requests` as a Unix **millisecond timestamp**: only
 *     used when it lies in the future, so a stale or duration-shaped value
 *     cannot stretch the wait;
 *  2. `retry-after` in **seconds** (the HTTP standard form providers send);
 *  3. an exponential fallback, `1000 * (retryIndex + 1)` ms — 1 s, then 2 s.
 *
 * The result is clamped to `[50, 15_000]` ms, and further capped by
 * `maxRateLimitWaitMs` so tests and operator aborts never block on a long
 * provider hint.
 */
export function resolveRateLimitWaitMs(
  headers: { get(name: string): string | null } | undefined,
  retryIndex: number,
  options: { maxRateLimitWaitMs?: number; now?: number } = {},
): number {
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const rawMaxWait = options.maxRateLimitWaitMs;
  const maxWaitMs =
    typeof rawMaxWait === "number" && Number.isFinite(rawMaxWait) && rawMaxWait >= 0
      ? rawMaxWait
      : MAX_RATE_LIMIT_WAIT_MS;
  const ceiling = Math.max(0, Math.min(MAX_RATE_LIMIT_WAIT_MS, maxWaitMs));
  const floor = Math.min(MIN_RATE_LIMIT_WAIT_MS, ceiling);
  const clamp = (ms: number): number =>
    Math.min(ceiling, Math.max(floor, Math.round(ms)));

  const resetRaw = headers?.get("x-ratelimit-reset-requests")?.trim();
  if (resetRaw !== undefined && resetRaw.length > 0) {
    const resetAt = Number(resetRaw);
    if (Number.isFinite(resetAt) && resetAt > now) return clamp(resetAt - now);
  }
  const retryAfterRaw = headers?.get("retry-after")?.trim();
  if (retryAfterRaw !== undefined && retryAfterRaw.length > 0) {
    const retryAfterSeconds = Number(retryAfterRaw);
    if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
      return clamp(retryAfterSeconds * 1000);
    }
  }
  const index = Number.isFinite(retryIndex) ? Math.max(0, Math.trunc(retryIndex)) : 0;
  return clamp(1000 * (index + 1));
}

/**
 * Abort-aware sleep: resolves `true` when the wait elapsed and `false` the
 * moment `signal` aborts, so an operator abort during a 429 backoff is as
 * instant as one during the request and the timer is always cleared.
 */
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

/**
 * Drops `<think>…</think>` / `<thinking>…</thinking>` reasoning blocks that
 * hybrid models prepend to a JSON answer, so the structured parse sees only
 * the payload.
 */
export function stripThinkingBlocks(text: string): string {
  return text
    .replace(/<think(?:ing)?(?:\s[^>]*)?>[\s\S]*?<\/think(?:ing)?>/gi, "")
    .trim();
}

/** True when a 400/422 body names the optional thinking parameter. */
function rejectsChatTemplateKwargs(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  const lower = body.toLowerCase();
  return lower.includes("chat_template_kwargs") || lower.includes("enable_thinking");
}

/**
 * Wave 38.1 (P2) — true when a 400/422 body names `reasoning_effort`, the
 * Venice thinking-off parameter. Venice never accepts `chat_template_kwargs`
 * (HTTP 400 `Unrecognized key(s)`), and an older gateway may not know
 * `reasoning_effort` either; one fallback retry keeps
 * `venice_parameters: { include_venice_system_prompt: false }` in place.
 */
function rejectsReasoningEffort(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  const lower = body.toLowerCase();
  return lower.includes("reasoning_effort") || lower.includes("reasoning effort");
}

/** Rough, deliberately conservative token estimate used for budget reservations. */
export function estimateTokenCount(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * Extract one JSON value from a model answer.
 *
 * Small models regularly wrap JSON in ```json fences or add one sentence of
 * prose before it. We try the strict parse first, then fenced blocks, then the
 * outermost object/array span. A response that still cannot be parsed is a
 * transport problem, not a valid "empty" answer.
 */
export function extractJsonFromText(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new CompilerLlmError("llm.empty_response", "model returned an empty response");
  }

  const direct = tryParseJson(trimmed);
  if (direct.ok) return direct.value;

  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(trimmed);
  if (fenced && typeof fenced[1] === "string") {
    const parsed = tryParseJson(fenced[1].trim());
    if (parsed.ok) return parsed.value;
  }

  for (const [open, close] of [
    ["{", "}"],
    ["[", "]"],
  ] as const) {
    const start = trimmed.indexOf(open);
    const end = trimmed.lastIndexOf(close);
    if (start === -1 || end <= start) continue;
    const parsed = tryParseJson(trimmed.slice(start, end + 1));
    if (parsed.ok) return parsed.value;
  }

  throw new CompilerLlmError("llm.invalid_json", "model did not return parseable JSON", {
    preview: trimmed.slice(0, 240),
    // Wave 34 E-2: the enricher's `salvageTruncatedExtractionJson` re-reads the
    // well-formed records of a truncated body from the raw completion, so the
    // transport must carry it (bounded to 32 KiB — one extraction call's output
    // ceiling) instead of only a 240-char preview.
    rawText: trimmed.slice(0, 32_768),
  });
}

function extractMessageContent(payload: unknown): string {
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new CompilerLlmError("llm.missing_content", "response did not contain any choices");
  }
  const first = choices[0] as { message?: { content?: unknown } } | undefined;
  const content = first?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const joined = content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("");
    if (joined.length > 0) return joined;
  }
  throw new CompilerLlmError("llm.missing_content", "response message did not contain content");
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeUsage(
  payload: unknown,
  promptText: string,
  completionText: string,
): CompilerLlmUsage {
  const usage = (payload as { usage?: unknown }).usage;
  const record = usage && typeof usage === "object" ? (usage as Record<string, unknown>) : undefined;
  const input =
    asFiniteNumber(record?.prompt_tokens) ??
    asFiniteNumber(record?.input_tokens) ??
    estimateTokenCount(promptText);
  const output =
    asFiniteNumber(record?.completion_tokens) ??
    asFiniteNumber(record?.output_tokens) ??
    estimateTokenCount(completionText);
  /**
   * Wave 36 (P0): prefix-cache telemetry. OpenAI-compatible endpoints report
   * `prompt_tokens_details.cached_tokens`; Anthropic-shaped ones report
   * `cache_read_input_tokens`. A cached token is *part of* the prompt token
   * count, so this is an overlap, not an addition, and it is clamped to the
   * observed input so a broken provider cannot report more cache than prompt.
   */
  const details =
    record?.prompt_tokens_details && typeof record.prompt_tokens_details === "object"
      ? (record.prompt_tokens_details as Record<string, unknown>)
      : undefined;
  const cachedRaw =
    asFiniteNumber(details?.cached_tokens) ?? asFiniteNumber(record?.cache_read_input_tokens);
  const roundedInput = Math.max(0, Math.round(input));
  const cached =
    cachedRaw === undefined ? undefined : Math.min(roundedInput, Math.max(0, Math.round(cachedRaw)));
  return {
    inputTokens: roundedInput,
    outputTokens: Math.max(0, Math.round(output)),
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
  };
}

/**
 * Minimal client for any OpenAI-compatible chat completions endpoint.
 *
 * Contract:
 *   - `temperature: 0`, `response_format: { type: "json_object" }`
 *   - bounded by an AbortController timeout
 *   - Bearer auth only when an API key is supplied
 *   - Venice hosts get `venice_parameters.include_venice_system_prompt: false`
 *     and `reasoning_effort: "none"` instead of `chat_template_kwargs`
 *   - polite HTTP 429 backoff for at most {@link MAX_RATE_LIMIT_RETRIES} retries
 *   - JSON extraction tolerates markdown fences and small-model chatter
 */
export class OpenAICompatibleCompilerClient implements CompilerLlmClient {
  readonly model: string;
  readonly endpointLabel: string;
  private readonly url: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly temperature: number;
  private readonly fetchImpl: CompilerFetch;
  private readonly extraHeaders: Record<string, string>;
  private readonly disableThinking: boolean;
  private readonly maxRateLimitWaitMs: number;
  /**
   * Wave 38.1 (P2) — true when the endpoint host is Venice. Venice rejects
   * `chat_template_kwargs` outright and prepends ~1,103 tokens of default
   * persona system prompt unless `venice_parameters.include_venice_system_prompt`
   * is `false`, so it gets its own request shape.
   */
  private readonly veniceEndpoint: boolean;
  /**
   * `null` until the endpoint has answered once; `false` once it rejected
   * `chat_template_kwargs` (generic endpoints) or `reasoning_effort` (Venice),
   * so later calls skip the doomed parameter.
   */
  private thinkingFlagAccepted: boolean | null = null;

  constructor(options: OpenAICompatibleCompilerClientOptions) {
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
    this.url = trimmed.endsWith("/chat/completions")
      ? trimmed
      : `${trimmed}/chat/completions`;
    this.model = options.model;
    const path = parsed.pathname.replace(/\/+$/, "");
    this.endpointLabel = options.endpointLabel ?? `${parsed.host}${path}`;
    this.apiKey = options.apiKey;
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? 60_000);
    this.temperature = options.temperature ?? 0;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.extraHeaders = options.headers ?? {};
    this.disableThinking = options.disableThinking !== false;
    this.maxRateLimitWaitMs =
      typeof options.maxRateLimitWaitMs === "number" &&
      Number.isFinite(options.maxRateLimitWaitMs) &&
      options.maxRateLimitWaitMs >= 0
        ? options.maxRateLimitWaitMs
        : MAX_RATE_LIMIT_WAIT_MS;
    this.veniceEndpoint = isVeniceEndpointUrl(this.url);

    if (typeof this.fetchImpl !== "function") {
      throw new CompilerLlmError(
        "llm.fetch_unavailable",
        "no fetch implementation is available; pass options.fetch",
      );
    }
  }

  async completeJson(
    systemPrompt: string,
    userPrompt: string,
    maxTokens = 1_024,
    signal?: AbortSignal,
  ): Promise<CompilerLlmCompletion> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
      ...this.extraHeaders,
    };
    if (this.apiKey && this.apiKey.length > 0) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }

    /** Caller cancellation is a distinct outcome from this client's own timeout. */
    const abortedError = (): CompilerLlmError =>
      new CompilerLlmError("llm.aborted", "compiler request aborted", {
        endpoint: this.endpointLabel,
        model: this.model,
      });
    if (signal?.aborted) throw abortedError();

    // First attempt carries the thinking-off flag unless this endpoint already
    // rejected it; the fallback retry runs exactly once.
    let includeThinkingFlag = this.disableThinking && this.thinkingFlagAccepted !== false;
    let thinkingFallbackUsed = false;
    let rateLimitRetries = 0;

    for (;;) {
      if (signal?.aborted) throw abortedError();
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeoutMs);
      /**
       * The caller's signal is *linked* to this request's controller, so an
       * operator abort tears the socket down immediately instead of waiting
       * for the response body. The listener is removed (and the timer cleared)
       * in `finally`: zero leaked listeners, zero leaked timers.
       */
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
            max_tokens: Math.max(1, Math.floor(maxTokens)),
            response_format: { type: "json_object" },
            ...(this.veniceEndpoint
              ? {
                  // Venice answers HTTP 400 to `chat_template_kwargs` and, left
                  // alone, prepends ~1,103 tokens of default persona system
                  // prompt to every extraction call. `reasoning_effort: "none"`
                  // is the documented thinking-off switch there (live probes:
                  // HTTP 200, reasoning_tokens 0 on DeepSeek and Qwen).
                  venice_parameters: { include_venice_system_prompt: false },
                  ...(includeThinkingFlag ? { reasoning_effort: "none" } : {}),
                }
              : includeThinkingFlag
                ? { chat_template_kwargs: { enable_thinking: false } }
                : {}),
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userPrompt },
            ],
          }),
        });
        status = response.status;
        rateLimitHeaders = response.headers;
        // Aborting `controller.signal` while the body streams is what makes
        // this line throw instead of waiting out a slow endpoint.
        text = await response.text();
      } catch (error) {
        // Caller cancellation wins over the local timeout: an operator abort
        // must never be reported as a slow endpoint.
        if (signal?.aborted) throw abortedError();
        if (error instanceof Error && error.name === "AbortError") {
          throw new CompilerLlmError(
            "llm.timeout",
            timedOut
              ? `compiler endpoint timed out after ${this.timeoutMs}ms`
              : "compiler request aborted",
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

      /**
       * Wave 38.1 (P2) — polite 429 backoff. A provider that answers
       * `Retry-After` / `x-ratelimit-reset-requests` is telling us exactly how
       * long it needs; the wait honours that hint (clamped), and the caller's
       * abort signal cuts it short so an operator abort is still instant.
       */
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
        if (includeThinkingFlag && !thinkingFallbackUsed) {
          /**
           * One fallback retry per call. Venice is only ever asked to drop
           * `reasoning_effort` (its `venice_parameters` stay); a generic
           * endpoint keeps its original `chat_template_kwargs` fallback.
           */
          const rejected = this.veniceEndpoint
            ? rejectsReasoningEffort(status, text)
            : rejectsChatTemplateKwargs(status, text);
          if (rejected) {
            this.thinkingFlagAccepted = false;
            includeThinkingFlag = false;
            thinkingFallbackUsed = true;
            continue;
          }
        }
        throw new CompilerLlmError(
          "llm.http_error",
          `compiler endpoint answered HTTP ${status}`,
          { status, body: text.slice(0, 500) },
        );
      }
      if (includeThinkingFlag) this.thinkingFlagAccepted = true;

      const payload = tryParseJson(text);
      if (!payload.ok) {
        throw new CompilerLlmError("llm.invalid_response", "endpoint response was not JSON", {
          preview: text.slice(0, 240),
        });
      }

      const content = stripThinkingBlocks(extractMessageContent(payload.value));
      const json = extractJsonFromText(content);
      const usage = normalizeUsage(payload.value, `${systemPrompt}\n${userPrompt}`, content);
      return { json, usage };
    }
  }
}
