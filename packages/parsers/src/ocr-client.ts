/**
 * External OCR HTTP client for OpenAI-compatible vision-language endpoints.
 *
 * Zero external dependencies: requests use the standard `fetch`, `Buffer`,
 * `AbortController` and `AbortSignal`. The client sends one rendered page as an
 * OpenAI `image_url` data URI followed by the profile prompt, bounds the whole
 * exchange (headers **and** body) with a single timeout, retries only transient
 * failures, and normalizes the model's raw Markdown — including the tagged
 * Nemotron-3.5-Parse dialect with `<x_...>`, `<y_...>` and `<class_...>` tags.
 *
 * Secrets stay in the config: error messages name `endpointLabel` only, never
 * the API key or the full request URL.
 */

import {
  DEFAULT_OCR_REQUEST_TIMEOUT_MS,
  type OcrProfile,
  type OcrRoleConfig,
} from "./ocr-config.ts";

/** One rendered page sent to the OCR endpoint. */
export interface OcrPageRequest {
  imageBytes: Uint8Array;
  mimeType: "image/png" | "image/jpeg";
  /** 1-based page number, carried for callers that label results. */
  pageNumber?: number;
  /** Caller cancellation; rejects immediately with an `AbortError`. */
  signal?: AbortSignal;
  /** Per-request timeout override; defaults to `config.timeoutMs`. */
  timeoutMs?: number;
}

/** Normalized OCR result for one page. */
export interface OcrPageResult {
  markdown: string;
  rawText: string;
  inputTokens: number;
  outputTokens: number;
  elapsedMs: number;
  finishReason?: string;
  truncated: boolean;
  strippedTagCount: number;
  classesSeen: string[];
}

/** Result of normalizing raw OCR Markdown for a profile. */
export interface NormalizedOcrOutput {
  markdown: string;
  strippedTagCount: number;
  classesSeen: string[];
}

/** Minimal OCR client contract. */
export interface OcrClient {
  readonly config: OcrRoleConfig;
  readonly activeRequests?: number;
  ocrImage(request: OcrPageRequest): Promise<OcrPageResult>;
}

/** Construction options for {@link OpenAICompatibleOcrClient}. */
export interface OpenAICompatibleOcrClientOptions {
  config: OcrRoleConfig;
  fetchImpl?: typeof fetch;
  limiter?: OcrConcurrencyLimiter;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Error returned for OCR endpoint failures, with non-secret identity only. */
export class OcrEndpointError extends Error {
  readonly status?: number;
  readonly retryable: boolean;
  readonly endpointLabel: string;

  constructor(
    message: string,
    options: { status?: number; retryable: boolean; endpointLabel: string },
  ) {
    super(message);
    this.name = "OcrEndpointError";
    this.retryable = options.retryable;
    this.endpointLabel = options.endpointLabel;
    if (options.status !== undefined) this.status = options.status;
  }
}

function ocrAbortError(message = "OCR request aborted"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** Internal marker for a request whose timeout elapsed (headers or body). */
class OcrFetchTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`OCR request timed out after ${timeoutMs}ms`);
    this.name = "TimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

// ---------------------------------------------------------------------------
// Bounded concurrency
// ---------------------------------------------------------------------------

interface LimiterWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  settled: boolean;
  cleanup?: () => void;
}

/**
 * FIFO concurrency limiter for OCR page requests.
 *
 * A waiter holds no slot until it is woken. Aborting a queued waiter removes it
 * from the queue immediately, rejects with `AbortError`, and detaches its abort
 * listener so no listener or slot leaks.
 */
export class OcrConcurrencyLimiter {
  readonly limit: number;
  private activeCount = 0;
  private readonly queue: LimiterWaiter[] = [];

  constructor(limit: number) {
    const normalized = Number.isFinite(limit) ? Math.trunc(limit) : 1;
    this.limit = Math.max(1, normalized);
  }

  /** Number of tasks currently holding a slot. */
  get active(): number {
    return this.activeCount;
  }

  /** Number of tasks waiting for a slot. */
  get pending(): number {
    return this.queue.length;
  }

  /** Run `fn` when a slot is available; releases the slot in `finally`. */
  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      if (signal?.aborted) throw ocrAbortError();
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(ocrAbortError());
    if (this.activeCount < this.limit) {
      this.activeCount += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: LimiterWaiter = { resolve, reject, settled: false };
      if (signal) {
        const onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          signal.removeEventListener("abort", onAbort);
          reject(ocrAbortError());
        };
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.queue.push(waiter);
    });
  }

  private release(): void {
    const next = this.queue.shift();
    if (!next) {
      this.activeCount = Math.max(0, this.activeCount - 1);
      return;
    }
    next.settled = true;
    next.cleanup?.();
    // The slot transfers directly to the next waiter; `active` is unchanged.
    next.resolve();
  }
}

// ---------------------------------------------------------------------------
// Nemotron / generic Markdown normalization
// ---------------------------------------------------------------------------

const COORDINATE_TAG_PATTERN = /<\/?[xy]_[^<>]*>|<\/?[xy]_[^<>\s]*>?/gu;
const CLASS_TAG_PATTERN = /<\/?class_[^<>]*>|<\/?class_[^<>\s]*>?/gu;
const SPECIAL_TOKEN_PATTERN =
  /<\/s>|<s>|<predict_bbox>|<predict_classes>|<output_markdown>|<predict_no_text_in_pic>|<tbc>/gu;
const CLASS_EVENT_PATTERN = /<\/?class_([A-Za-z0-9_-]+)>/gu;
const MULTILINE_HEADING_MAX_CHARS = 160;

const SECTION_HEADER_CLASSES = new Set(["section-header", "section_header", "subtitle"]);
const LIST_ITEM_CLASSES = new Set(["list-item", "list_item"]);
const LIST_PREFIX_PATTERN = /^(?:[-*]\s|•|\d+[.)]\s)/u;

function countStrippedTags(text: string): number {
  // Fresh regex literal per call so `lastIndex` never leaks between calls.
  return (
    text.match(
      /<\/?[xy]_[^<>]*>|<\/?[xy]_[^<>\s]*>?|<\/?class_[^<>]*>|<\/?class_[^<>\s]*>?|<\/s>|<s>|<predict_bbox>|<predict_classes>|<output_markdown>|<predict_no_text_in_pic>|<tbc>/gu,
    ) ?? []
  ).length;
}

function stripAllTags(text: string): string {
  return text
    .replace(COORDINATE_TAG_PATTERN, "")
    .replace(CLASS_TAG_PATTERN, "")
    .replace(SPECIAL_TOKEN_PATTERN, "");
}

function cleanMarkdownWhitespace(text: string): string {
  return text
    .replace(/[ \t]+$/gmu, "")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function normalizeGenericMarkdown(rawText: string): string {
  const normalized = rawText.replace(/\r\n?/gu, "\n");
  const trimmed = normalized.trim();
  const fenceMatch = /^```(?:markdown|md)?[ \t]*\n([\s\S]*?)\n?```$/u.exec(trimmed);
  const body = fenceMatch?.[1] ?? normalized;
  return cleanMarkdownWhitespace(body);
}

interface NemotronBlock {
  text: string;
  isListItem: boolean;
}

function formatNemotronBlock(
  className: string,
  rawSegment: string,
): NemotronBlock | undefined {
  let text = cleanMarkdownWhitespace(stripAllTags(rawSegment));
  if (text.length === 0) return undefined;

  const lower = className.toLowerCase();

  if (lower === "title" || SECTION_HEADER_CLASSES.has(lower)) {
    const level = lower === "title" ? "###" : "####";
    const withoutHashes = text.replace(/^#+\s*/u, "");
    const oneLine = withoutHashes.replace(/\s+/gu, " ").trim();
    if (!text.includes("\n") || oneLine.length <= MULTILINE_HEADING_MAX_CHARS) {
      if (oneLine.length > 0) text = `${level} ${oneLine}`;
    }
    return { text, isListItem: false };
  }

  if (LIST_ITEM_CLASSES.has(lower)) {
    if (!LIST_PREFIX_PATTERN.test(text)) text = `- ${text}`;
    return { text, isListItem: true };
  }

  return { text, isListItem: false };
}

interface ClassTagEvent {
  kind: "open" | "close";
  className: string;
  start: number;
  end: number;
}

function collectClassTagEvents(text: string): ClassTagEvent[] {
  const events: ClassTagEvent[] = [];
  const pattern = new RegExp(CLASS_EVENT_PATTERN.source, "gu");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const className = match[1];
    if (className === undefined) continue;
    events.push({
      kind: match[0].startsWith("</") ? "close" : "open",
      className,
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return events;
}

function normalizeNemotronMarkdown(rawText: string): NormalizedOcrOutput {
  const normalized = rawText.replace(/\r\n?/gu, "\n");
  const strippedTagCount = countStrippedTags(normalized);
  const events = collectClassTagEvents(normalized);

  // No `<class_...>` tags at all: untagged Markdown with optional stray tags.
  if (events.length === 0) {
    const markdown = cleanMarkdownWhitespace(stripAllTags(normalized));
    return { markdown, strippedTagCount, classesSeen: [] };
  }

  const hasClosingTag = events.some((event) => event.kind === "close");
  const firstEvent = events[0];
  const ignorableBeforeFirst =
    firstEvent === undefined
      ? ""
      : normalized
          .slice(0, firstEvent.start)
          .replace(COORDINATE_TAG_PATTERN, "")
          .replace(SPECIAL_TOKEN_PATTERN, "")
          .trim();
  // Paired (`<class_X>text</class_X>`) and prefix (`<class_X>text`) dialects
  // label the text that follows; the Nemotron postfix dialect (`text<class_X>`)
  // labels the text that precedes.
  const prefixMode =
    hasClosingTag || (firstEvent?.kind === "open" && ignorableBeforeFirst.length === 0);

  const segments: Array<{ className?: string; rawText: string }> = [];
  if (prefixMode) {
    let cursor = 0;
    let currentClass: string | undefined;
    for (const event of events) {
      if (event.start > cursor) {
        segments.push({
          ...(currentClass !== undefined ? { className: currentClass } : {}),
          rawText: normalized.slice(cursor, event.start),
        });
      }
      cursor = event.end;
      currentClass = event.kind === "open" ? event.className : undefined;
    }
    if (cursor < normalized.length) {
      segments.push({
        ...(currentClass !== undefined ? { className: currentClass } : {}),
        rawText: normalized.slice(cursor),
      });
    }
  } else {
    let cursor = 0;
    for (const event of events) {
      segments.push({ className: event.className, rawText: normalized.slice(cursor, event.start) });
      cursor = event.end;
    }
    const trailing = normalized.slice(cursor);
    if (trailing.trim().length > 0) {
      segments.push({ rawText: trailing });
    }
  }

  const classesSeen: string[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    if (event.kind !== "open" || seen.has(event.className)) continue;
    seen.add(event.className);
    classesSeen.push(event.className);
  }

  const blocks: NemotronBlock[] = [];
  for (const segment of segments) {
    if (segment.className !== undefined) {
      const block = formatNemotronBlock(segment.className, segment.rawText);
      if (block) blocks.push(block);
      continue;
    }
    const text = cleanMarkdownWhitespace(stripAllTags(segment.rawText));
    if (text.length > 0) blocks.push({ text, isListItem: false });
  }

  let markdown = "";
  let previousWasList = false;
  for (const block of blocks) {
    if (markdown.length === 0) {
      markdown = block.text;
    } else if (block.isListItem && previousWasList) {
      markdown += `\n${block.text}`;
    } else {
      markdown += `\n\n${block.text}`;
    }
    previousWasList = block.isListItem;
  }

  // Defensive sweep: no coordinate, class or special token may survive.
  markdown = cleanMarkdownWhitespace(stripAllTags(markdown));
  return { markdown, strippedTagCount, classesSeen };
}

/**
 * Normalize raw OCR model output into clean Markdown for the given profile.
 *
 * `generic-markdown` unwraps a single outer Markdown code fence and tidies
 * whitespace. `nemotron-parse` strips `<x_...>`/`<y_...>` coordinates, special
 * tokens and `<class_...>` classifiers, maps semantic classes to headings/lists,
 * preserves LaTeX tables verbatim, and keeps consecutive list items joined by a
 * single newline.
 */
export function normalizeOcrOutput(rawText: string, profile: OcrProfile): NormalizedOcrOutput {
  if (profile === "generic-markdown") {
    return {
      markdown: normalizeGenericMarkdown(rawText),
      strippedTagCount: 0,
      classesSeen: [],
    };
  }
  return normalizeNemotronMarkdown(rawText);
}

// ---------------------------------------------------------------------------
// Bounded HTTP exchange
// ---------------------------------------------------------------------------

const MAX_OCR_RESPONSE_BYTES = 4 * 1024 * 1024;

interface BoundedHttpResponse {
  status: number;
  ok: boolean;
  retryAfterHeader: string | null;
  bodyText: string;
}

/**
 * One request whose budget covers the whole exchange, body included.
 *
 * If the timer fires or the caller aborts, the response stream reader is
 * cancelled and the pending read is raced out, so a stalled body can never hang
 * the caller. Body reads are capped at {@link MAX_OCR_RESPONSE_BYTES}.
 */
async function withBoundedResponse(
  fetchImpl: typeof fetch,
  url: string,
  init: Omit<RequestInit, "signal">,
  timeoutMs: number,
  external: AbortSignal | undefined,
  endpointLabel: string,
): Promise<BoundedHttpResponse> {
  const controller = new AbortController();
  const forwardAbort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  const budgetMs = Math.max(1, timeoutMs);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (!controller.signal.aborted) controller.abort();
  }, budgetMs);
  if (external?.aborted) controller.abort();
  else external?.addEventListener("abort", forwardAbort, { once: true });

  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancelBody = () => {
    try {
      if (reader) {
        const cancellation = reader.cancel();
        void cancellation.catch(() => undefined);
      } else if (response?.body) {
        const cancellation = response.body.cancel();
        void cancellation.catch(() => undefined);
      }
    } catch {
      /* body already locked, errored or closed */
    }
  };

  const aborted = new Promise<never>((_resolve, reject) => {
    const fail = () => {
      cancelBody();
      if (external?.aborted) reject(ocrAbortError());
      else reject(new OcrFetchTimeoutError(budgetMs));
    };
    if (controller.signal.aborted) {
      fail();
      return;
    }
    controller.signal.addEventListener("abort", fail, { once: true });
  });

  const consume = async (resolved: Response): Promise<BoundedHttpResponse> => {
    let bodyText = "";
    if (resolved.body) {
      const streamReader = resolved.body.getReader() as unknown as ReadableStreamDefaultReader<Uint8Array>;
      reader = streamReader;
      const decoder = new TextDecoder();
      let totalBytes = 0;
      for (;;) {
        const chunk = await streamReader.read();
        if (chunk.done) break;
        if (chunk.value !== undefined) {
          totalBytes += chunk.value.byteLength;
          if (totalBytes > MAX_OCR_RESPONSE_BYTES) {
            try {
              await streamReader.cancel();
            } catch {
              /* body already errored or closed */
            }
            throw new OcrEndpointError(
              `OCR endpoint ${endpointLabel} response exceeded ${MAX_OCR_RESPONSE_BYTES} bytes`,
              { status: resolved.status, retryable: false, endpointLabel },
            );
          }
          bodyText += decoder.decode(chunk.value, { stream: true });
        }
      }
      bodyText += decoder.decode();
    } else {
      bodyText = await resolved.text();
      if (new TextEncoder().encode(bodyText).byteLength > MAX_OCR_RESPONSE_BYTES) {
        throw new OcrEndpointError(
          `OCR endpoint ${endpointLabel} response exceeded ${MAX_OCR_RESPONSE_BYTES} bytes`,
          { status: resolved.status, retryable: false, endpointLabel },
        );
      }
    }
    return {
      status: resolved.status,
      ok: resolved.ok,
      retryAfterHeader: resolved.headers.get("retry-after"),
      bodyText,
    };
  };

  const fetchPromise = fetchImpl(url, { ...init, signal: controller.signal });

  try {
    response = await Promise.race([fetchPromise, aborted]);
    const responseStatus = response.status;
    const nonRetryableClientError =
      responseStatus >= 400 && responseStatus < 500 && responseStatus !== 429;
    try {
      return await Promise.race([consume(response), aborted]);
    } catch (error) {
      if (
        nonRetryableClientError &&
        !external?.aborted &&
        (error instanceof OcrFetchTimeoutError || isAbortError(error) || timedOut)
      ) {
        throw new OcrEndpointError(
          `OCR endpoint ${endpointLabel} returned HTTP ${responseStatus}`,
          { status: responseStatus, retryable: false, endpointLabel },
        );
      }
      throw error;
    }
  } catch (error) {
    if (!response) {
      void fetchPromise
        .then((late) => late.body?.cancel().catch(() => undefined))
        .catch(() => undefined);
    }
    if (external?.aborted) throw ocrAbortError();
    if (error instanceof OcrEndpointError) throw error;
    if (error instanceof OcrFetchTimeoutError) throw error;
    if (timedOut || (controller.signal.aborted && isAbortError(error))) {
      throw new OcrFetchTimeoutError(budgetMs);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", forwardAbort);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(ocrAbortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(ocrAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(header: string | null, maxDelayMs: number): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(Math.round(seconds * 1000), maxDelayMs);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.min(Math.max(0, parsed - Date.now()), maxDelayMs);
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

interface ParsedCompletion {
  rawText: string;
  finishReason?: string;
  inputTokens: number;
  outputTokens: number;
}

function extractContent(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let joined = "";
    for (const part of content) {
      const record = asRecord(part);
      if (!record) continue;
      if (record.type !== undefined && record.type !== "text") continue;
      if (typeof record.text === "string") joined += record.text;
    }
    return joined;
  }
  return "";
}

function parseCompletion(payload: unknown): ParsedCompletion | undefined {
  const root = asRecord(payload);
  if (!root) return undefined;
  const choices = root.choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const firstChoice = asRecord(choices[0]);
  if (!firstChoice) return undefined;
  const message = asRecord(firstChoice.message);
  if (!message) return undefined;

  const finishReason =
    typeof firstChoice.finish_reason === "string" ? firstChoice.finish_reason : undefined;
  const usage = asRecord(root.usage);
  const inputTokens =
    typeof usage?.prompt_tokens === "number" && Number.isFinite(usage.prompt_tokens)
      ? usage.prompt_tokens
      : 0;
  const outputTokens =
    typeof usage?.completion_tokens === "number" && Number.isFinite(usage.completion_tokens)
      ? usage.completion_tokens
      : 0;

  return {
    rawText: extractContent(message),
    ...(finishReason !== undefined ? { finishReason } : {}),
    inputTokens,
    outputTokens,
  };
}

// ---------------------------------------------------------------------------
// OpenAI-compatible client
// ---------------------------------------------------------------------------

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_MAX_RETRY_DELAY_MS = 5_000;
const OCR_MAX_TOKENS = 4096;
const OCR_TEMPERATURE = 0.01;

/** OpenAI-compatible HTTP OCR client with bounded concurrency and retries. */
export class OpenAICompatibleOcrClient implements OcrClient {
  readonly config: OcrRoleConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly limiter: OcrConcurrencyLimiter;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly normalizedBaseUrl: string;

  constructor(options: OpenAICompatibleOcrClientOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.limiter = options.limiter ?? new OcrConcurrencyLimiter(options.config.concurrency);
    this.maxRetries = Math.max(0, Math.trunc(options.maxRetries ?? DEFAULT_MAX_RETRIES));
    this.retryBaseDelayMs = Math.max(
      0,
      options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
    );
    this.maxRetryDelayMs = Math.max(
      0,
      options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
    );
    this.normalizedBaseUrl = options.config.baseUrl.replace(/\/+$/u, "");
  }

  get activeRequests(): number {
    return this.limiter.active;
  }

  async ocrImage(request: OcrPageRequest): Promise<OcrPageResult> {
    const started = Date.now();
    const url = `${this.normalizedBaseUrl}/chat/completions`;
    const body = JSON.stringify(this.buildPayload(request));
    const headers = this.buildHeaders();
    const timeoutMs =
      request.timeoutMs ?? this.config.timeoutMs ?? DEFAULT_OCR_REQUEST_TIMEOUT_MS;
    let attempt = 0;

    for (;;) {
      if (request.signal?.aborted) throw ocrAbortError();
      let retryAfterMs: number | undefined;
      try {
        const exchange = await this.limiter.run(
          () =>
            withBoundedResponse(
              this.fetchImpl,
              url,
              { method: "POST", headers, body },
              timeoutMs,
              request.signal,
              this.config.endpointLabel,
            ),
          request.signal,
        );

        if (!exchange.ok) {
          const retryable =
            exchange.status === 429 || (exchange.status >= 500 && exchange.status <= 599);
          if (retryable) {
            retryAfterMs = parseRetryAfterMs(
              exchange.retryAfterHeader,
              this.maxRetryDelayMs,
            );
          }
          const snippet = this.sanitizeDetail(exchange.bodyText);
          const suffix = snippet.length > 0 ? `: ${snippet}` : "";
          throw new OcrEndpointError(
            `OCR endpoint ${this.config.endpointLabel} returned HTTP ${exchange.status}${suffix}`,
            {
              status: exchange.status,
              retryable,
              endpointLabel: this.config.endpointLabel,
            },
          );
        }

        let payload: unknown;
        try {
          payload = JSON.parse(exchange.bodyText) as unknown;
        } catch {
          throw new OcrEndpointError(
            `OCR endpoint ${this.config.endpointLabel} returned invalid JSON`,
            {
              status: exchange.status,
              retryable: false,
              endpointLabel: this.config.endpointLabel,
            },
          );
        }

        const completion = parseCompletion(payload);
        if (!completion) {
          throw new OcrEndpointError(
            `OCR endpoint ${this.config.endpointLabel} returned an unexpected response shape`,
            {
              status: exchange.status,
              retryable: false,
              endpointLabel: this.config.endpointLabel,
            },
          );
        }

        const normalized = normalizeOcrOutput(completion.rawText, this.config.profile);
        return {
          markdown: normalized.markdown,
          rawText: completion.rawText,
          inputTokens: completion.inputTokens,
          outputTokens: completion.outputTokens,
          elapsedMs: Math.max(0, Date.now() - started),
          ...(completion.finishReason !== undefined
            ? { finishReason: completion.finishReason }
            : {}),
          truncated: completion.finishReason === "length",
          strippedTagCount: normalized.strippedTagCount,
          classesSeen: normalized.classesSeen,
        };
      } catch (error) {
        if (request.signal?.aborted) {
          throw isAbortError(error) ? error : ocrAbortError();
        }
        let endpointError: OcrEndpointError;
        if (error instanceof OcrEndpointError) {
          endpointError = error;
        } else if (error instanceof OcrFetchTimeoutError) {
          endpointError = new OcrEndpointError(
            `OCR request to ${this.config.endpointLabel} timed out after ${error.timeoutMs}ms`,
            { retryable: true, endpointLabel: this.config.endpointLabel },
          );
        } else if (isAbortError(error)) {
          endpointError = new OcrEndpointError(
            `OCR request to ${this.config.endpointLabel} was aborted`,
            { retryable: true, endpointLabel: this.config.endpointLabel },
          );
        } else {
          const detail =
            error instanceof Error ? this.sanitizeDetail(error.message) : "network error";
          const suffix = detail.length > 0 ? `: ${detail}` : "";
          endpointError = new OcrEndpointError(
            `OCR request to ${this.config.endpointLabel} failed${suffix}`,
            { retryable: true, endpointLabel: this.config.endpointLabel },
          );
        }

        if (!endpointError.retryable || attempt >= this.maxRetries) {
          throw endpointError;
        }

        const backoffMs = Math.min(
          this.retryBaseDelayMs * 2 ** attempt,
          this.maxRetryDelayMs,
        );
        attempt += 1;
        await sleep(retryAfterMs ?? backoffMs, request.signal);
      }
    }
  }

  private buildPayload(request: OcrPageRequest): Record<string, unknown> {
    const base64 = Buffer.from(request.imageBytes).toString("base64");
    return {
      model: this.config.model,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: `data:${request.mimeType};base64,${base64}` },
            },
            { type: "text", text: this.config.prompt },
          ],
        },
      ],
      max_tokens: OCR_MAX_TOKENS,
      temperature: OCR_TEMPERATURE,
    };
  }

  private buildHeaders(): Record<string, string> {
    const apiKey = this.config.apiKey?.trim();
    return {
      "content-type": "application/json",
      accept: "application/json",
      ...(apiKey && apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}),
    };
  }

  /** Non-secret error detail: strips the key, the prompt and every full URL. */
  private sanitizeDetail(detail: string): string {
    const prompt = this.config.prompt;
    const scrubPrompt = (value: string): string =>
      prompt.length >= 12 ? value.split(prompt).join("[prompt]") : value;
    let clean = scrubPrompt(detail).replace(/\s+/gu, " ").trim();
    clean = scrubPrompt(clean);
    const apiKey = this.config.apiKey?.trim();
    if (apiKey) clean = clean.split(apiKey).join("[redacted]");
    if (this.normalizedBaseUrl) {
      clean = clean.split(this.normalizedBaseUrl).join(this.config.endpointLabel);
    }
    clean = clean.replace(
      /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>()]+/giu,
      this.config.endpointLabel,
    );
    clean = clean.replace(/[^/\s@]+@/gu, "");
    if (clean.length > 200) clean = `${clean.slice(0, 197)}...`;
    return clean;
  }
}

/** Convenience factory for {@link OpenAICompatibleOcrClient}. */
export function createOcrClient(
  options: OpenAICompatibleOcrClientOptions,
): OpenAICompatibleOcrClient {
  return new OpenAICompatibleOcrClient(options);
}
