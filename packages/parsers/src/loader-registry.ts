/**
 * Pluggable document loader registry.
 *
 * `parseDocument()` stays the single router for Cortex's built-in formats; the
 * registry adds an ordered, pluggable layer on top so a deployment can register
 * its own loaders (code graphs, notebooks, site exports) without touching this
 * package. Resolution is deterministic: descending `priority`, then
 * registration order — never insertion into a hash map.
 */

import { createHash } from "node:crypto";

import { extractCodeGraph, renderCodeGraphMarkdown, detectCodeLanguage, CODE_EXTENSIONS } from "./code-graph.ts";
import { parseDocument } from "./index.ts";
import type { ParseOptions, ParsedDocument } from "./types.ts";

export interface LoaderParseRequest {
  /** Raw file bytes or already-decoded text. */
  input: Uint8Array | string;
  /** Filename used for extension / title detection. */
  filename: string;
  /** Optional MIME type, used when the extension is unknown or ambiguous. */
  mimeType?: string;
  options?: ParseOptions;
}

export interface DocumentLoader<T = ParsedDocument> {
  /** Unique loader name, surfaced in errors and `list()`. */
  name: string;
  /** Extensions handled, with or without a leading dot. */
  extensions: readonly string[];
  /** Optional MIME types, matched case-insensitively (parameters ignored). */
  mimeTypes?: readonly string[];
  /** Higher runs first. Defaults to 0. */
  priority?: number;
  /** Optional decline hook; returning false (or throwing) falls through. */
  canHandle?: (request: LoaderParseRequest) => boolean | Promise<boolean>;
  /** Produce the loader's output. Throwing falls through to the next loader. */
  parse: (request: LoaderParseRequest) => T | Promise<T>;
}

interface RegisteredLoader<T> {
  loader: DocumentLoader<T>;
  order: number;
  extensions: Set<string>;
  mimeTypes: Set<string>;
  priority: number;
}

export class LoaderError extends Error {
  readonly attempts: readonly string[];
  readonly failures: readonly string[];

  constructor(message: string, attempts: readonly string[], failures: readonly string[]) {
    super(message);
    this.name = "LoaderError";
    this.attempts = attempts;
    this.failures = failures;
  }
}

function normalizeExtension(extension: string): string {
  return extension.trim().toLowerCase().replace(/^\.+/, "");
}

function normalizeMimeType(mimeType: string | undefined): string | undefined {
  if (mimeType === undefined) return undefined;
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return normalized.length > 0 ? normalized : undefined;
}

function extensionOf(filename: string): string {
  const match = /\.([A-Za-z0-9]+)$/.exec(filename);
  return match ? (match[1] as string).toLowerCase() : "";
}

/**
 * Ordered loader registry with graceful fallback.
 *
 * `resolve()` returns candidates in priority order; `parse()` walks that list,
 * skipping loaders that decline via `canHandle` and loaders that throw. Only
 * when every candidate declines or throws does it surface a `LoaderError`
 * carrying the per-loader attempt trail.
 */
export class LoaderRegistry<T = ParsedDocument> {
  readonly #entries: RegisteredLoader<T>[] = [];

  /** Register a loader. Names are unique; re-registering the same name throws. */
  register(loader: DocumentLoader<T>): this {
    const name = loader.name.trim();
    if (name.length === 0) throw new Error("Loader name must be non-empty");
    if (this.#entries.some((entry) => entry.loader.name === name)) {
      throw new Error(`Loader "${name}" is already registered`);
    }
    const extensions = new Set(loader.extensions.map(normalizeExtension).filter((value) => value.length > 0));
    const mimeTypes = new Set(
      (loader.mimeTypes ?? []).map(normalizeMimeType).filter((value): value is string => value !== undefined),
    );
    if (extensions.size === 0 && mimeTypes.size === 0 && loader.canHandle === undefined) {
      throw new Error(`Loader "${name}" must declare extensions, mimeTypes or canHandle`);
    }
    const normalized: DocumentLoader<T> = { ...loader, name };
    this.#entries.push({
      loader: normalized,
      order: this.#entries.length,
      extensions,
      mimeTypes,
      priority: normalized.priority ?? 0,
    });
    return this;
  }

  /** All loaders in resolution order (descending priority, then registration). */
  list(): DocumentLoader<T>[] {
    return this.#sorted(this.#entries).map((entry) => entry.loader);
  }

  /**
   * Loaders that could handle `(filename, mimeType)`, in resolution order.
   *
   * A loader matches when its extension set contains the file extension, its
   * MIME set contains the MIME type, or it declares neither (catch-all).
   */
  resolve(filename: string, mimeType?: string): DocumentLoader<T>[] {
    const extension = extensionOf(filename);
    const normalizedMime = normalizeMimeType(mimeType);
    const matches = this.#entries.filter((entry) => {
      if (entry.extensions.size === 0 && entry.mimeTypes.size === 0) return true;
      if (extension.length > 0 && entry.extensions.has(extension)) return true;
      if (normalizedMime !== undefined && entry.mimeTypes.has(normalizedMime)) return true;
      return false;
    });
    return this.#sorted(matches).map((entry) => entry.loader);
  }

  /** Resolve then parse, falling through on decline or failure. */
  async parse(request: LoaderParseRequest): Promise<T> {
    const candidates = this.resolve(request.filename, request.mimeType);
    const attempts: string[] = [];
    const failures: string[] = [];
    for (const loader of candidates) {
      attempts.push(loader.name);
      try {
        if (loader.canHandle !== undefined) {
          const accepted = await loader.canHandle(request);
          if (!accepted) {
            failures.push(`${loader.name}: declined`);
            continue;
          }
        }
        const result = await loader.parse(request);
        if (result !== undefined && result !== null) return result;
        failures.push(`${loader.name}: returned no result`);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        failures.push(`${loader.name}: ${reason}`);
      }
    }
    throw new LoaderError(
      `No loader produced a result for "${request.filename}"`,
      attempts,
      failures,
    );
  }

  #sorted(entries: readonly RegisteredLoader<T>[]): RegisteredLoader<T>[] {
    return [...entries].sort((left, right) => right.priority - left.priority || left.order - right.order);
  }
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

function parseCodeDocument(request: LoaderParseRequest): ParsedDocument {
  const raw =
    typeof request.input === "string" ? new TextEncoder().encode(request.input) : request.input;
  const maxBytes = request.options?.maxBytes ?? DEFAULT_MAX_BYTES;
  const bytes = raw.byteLength > maxBytes ? raw.subarray(0, maxBytes) : raw;
  const source = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const extraction = extractCodeGraph(
    source,
    request.filename,
    detectCodeLanguage(request.filename, request.mimeType),
  );
  const rendered = renderCodeGraphMarkdown(extraction);
  const warnings = [...extraction.warnings];
  if (bytes.byteLength < raw.byteLength) {
    warnings.unshift(`Input truncated from ${raw.byteLength} to ${maxBytes} bytes`);
  }
  return {
    title: rendered.title,
    markdown: rendered.markdown,
    format: "markdown",
    metadata: { filename: request.filename, ...rendered.metadata, chunks: rendered.chunks.length },
    warnings,
    byteLength: raw.byteLength,
    sha256: createHash("sha256").update(raw).digest("hex"),
  };
}

/**
 * Build the registry Cortex ships with: one loader per built-in format family
 * plus the deterministic code-graph loader and a catch-all text fallback.
 */
export function createDefaultLoaderRegistry(): LoaderRegistry<ParsedDocument> {
  const registry = new LoaderRegistry<ParsedDocument>();
  const viaParser = (request: LoaderParseRequest): Promise<ParsedDocument> =>
    parseDocument(request.input, request.filename, request.options);

  registry.register({
    name: "pdf",
    extensions: ["pdf"],
    mimeTypes: ["application/pdf"],
    priority: 90,
    parse: viaParser,
  });
  registry.register({
    name: "office",
    extensions: ["docx", "pptx", "epub"],
    mimeTypes: [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/epub+zip",
    ],
    priority: 80,
    parse: viaParser,
  });
  registry.register({
    name: "html",
    extensions: ["html", "htm", "xhtml"],
    mimeTypes: ["text/html", "application/xhtml+xml"],
    priority: 70,
    parse: viaParser,
  });
  registry.register({
    name: "delimited",
    extensions: ["csv", "tsv", "tab"],
    mimeTypes: ["text/csv", "text/tab-separated-values"],
    priority: 70,
    parse: viaParser,
  });
  registry.register({
    name: "structured",
    extensions: ["json", "jsonl", "ndjson", "yaml", "yml"],
    mimeTypes: ["application/json", "application/x-ndjson", "application/yaml", "text/yaml"],
    priority: 70,
    parse: viaParser,
  });
  registry.register({
    name: "markdown",
    extensions: ["md", "markdown", "mdx", "txt", "text", "log"],
    mimeTypes: ["text/markdown", "text/plain"],
    priority: 60,
    parse: viaParser,
  });
  registry.register({
    name: "code",
    extensions: [...CODE_EXTENSIONS],
    mimeTypes: ["text/typescript", "application/typescript", "text/x-python", "text/x-go", "text/rust"],
    priority: 55,
    canHandle: (request) => detectCodeLanguage(request.filename, request.mimeType) !== "unknown",
    parse: parseCodeDocument,
  });
  registry.register({
    name: "fallback-text",
    extensions: [],
    priority: 0,
    canHandle: () => true,
    parse: viaParser,
  });
  return registry;
}
