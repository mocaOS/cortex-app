/**
 * Vendor-neutral compiler LLM transport.
 *
 * Cortex never depends on one model vendor. A swarm worker only needs an
 * OpenAI-compatible `/chat/completions` endpoint (Ollama, vLLM, OpenRouter,
 * Venice, DeepSeek, …) that can return a JSON object. Everything in this file
 * is deliberately boring: zero hardcoded endpoints, zero hardcoded keys, no
 * retry policy (the worker owns retries and budgets).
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
   * the rejection. Default `true`.
   */
  disableThinking?: boolean;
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
  /**
   * `null` until the endpoint has answered once; `false` once it rejected
   * `chat_template_kwargs`, so later calls skip the doomed parameter.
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

    for (let attempt = 0; ; attempt += 1) {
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
            ...(includeThinkingFlag
              ? { chat_template_kwargs: { enable_thinking: false } }
              : {}),
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userPrompt },
            ],
          }),
        });
        status = response.status;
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

      if (status < 200 || status >= 300) {
        if (includeThinkingFlag && attempt === 0 && rejectsChatTemplateKwargs(status, text)) {
          this.thinkingFlagAccepted = false;
          includeThinkingFlag = false;
          continue;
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
