/**
 * OCR benchmark CLI: deterministic offline mock run (default) and opt-in live
 * paired arms against local Tesseract and configured external OCR endpoints.
 *
 * Reports never carry raw endpoints, private hosts or API keys — only a mode
 * label (`local_tesseract` | `direct` | `litellm` | `docling`) and
 * `origin: "redacted"`.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  createEmptyOcrStats,
  createOcrClient,
  mergeOcrStats,
  parseDocument,
  parseImageMedia,
  resolveOcrConfig,
  runImageOcr,
  type OcrClient,
  type OcrConfigOption,
  type OcrPageRequest,
  type OcrPageResult,
  type OcrRoleConfig,
  type OcrRunStats,
  type ParseOptions,
  type PdfPageRenderer,
  type PdfToTextRunner,
} from "@mocaos/cortex-parsers";

import {
  OCR_BENCHMARK_CATEGORIES,
  buildCorpusMetadata,
  materializeOcrCorpus,
  validateOcrCorpusMetadata,
  type OcrBenchmarkCategory,
  type OcrBenchmarkDoc,
  type OcrBenchmarkPage,
} from "./corpus.ts";
import {
  characterErrorRate,
  checkPageOrder,
  countLayoutTagContamination,
  criticalFieldAccuracy,
  evaluateDownstreamRetrieval,
  percentile,
  tableCellRecall,
  wordErrorRate,
  type DownstreamRetrievalSummary,
} from "./metrics.ts";

// ---------------------------------------------------------------------------
// Parser OCR option shape (until ParseOptions itself carries these fields)
// ---------------------------------------------------------------------------

export interface OcrParseOptions extends ParseOptions {
  ocrConfig?: OcrRoleConfig | false;
  ocrClient?: OcrClient;
  onOcrStats?: (stats: OcrRunStats) => void;
  pdfToTextRunner?: PdfToTextRunner;
  pdfPageRenderer?: PdfPageRenderer;
}

function offlinePdfToTextRunner(doc: OcrBenchmarkDoc): PdfToTextRunner {
  return async () =>
    `${doc.pages
      .map((page) => (page.kind === "native" ? page.groundTruthText : ""))
      .join("\f")}\f`;
}

function offlinePdfPageRenderer(doc: OcrBenchmarkDoc): PdfPageRenderer {
  const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return async (_pdfBytes, range) => {
    const pages: Array<{ pageNumber: number; bytes: Uint8Array; mimeType: "image/png" }> = [];
    const last = Math.min(range.endPage, doc.pages.length);
    for (let pageNumber = range.startPage; pageNumber <= last; pageNumber += 1) {
      pages.push({ pageNumber, bytes: fakePng, mimeType: "image/png" });
    }
    return {
      ok: true,
      pages,
      reachedEof: range.endPage >= doc.pages.length,
    };
  };
}


// ---------------------------------------------------------------------------
// Deterministic mock OCR client (zero network)
// ---------------------------------------------------------------------------

const MOCK_OCR_CONFIG: OcrRoleConfig = {
  model: "mock-ocr",
  baseUrl: "mock://local",
  endpointLabel: "mock://local",
  profile: "generic-markdown",
  prompt: "",
  concurrency: 1,
  dpi: 150,
  maxPages: 200,
  timeoutMs: 5_000,
};

class DeterministicMockOcrClient implements OcrClient {
  readonly config: OcrRoleConfig = MOCK_OCR_CONFIG;
  calls = 0;
  private texts: string[];
  private cursor = 0;

  constructor(pages: readonly OcrBenchmarkPage[]) {
    this.texts = pages.map((page) => page.groundTruthText);
  }

  reset(pages: readonly OcrBenchmarkPage[]): void {
    this.texts = pages.map((page) => page.groundTruthText);
    this.cursor = 0;
    this.calls = 0;
  }

  async recognize(
    _input: Uint8Array | string,
    options?: { pageNumber?: number; page?: number },
  ): Promise<string> {
    this.calls += 1;
    const explicit = options?.pageNumber ?? options?.page;
    if (
      explicit !== undefined &&
      Number.isInteger(explicit) &&
      explicit >= 1 &&
      explicit <= this.texts.length
    ) {
      return this.texts[explicit - 1] ?? "";
    }
    const index = Math.min(this.cursor, Math.max(0, this.texts.length - 1));
    const text = this.texts[index] ?? "";
    this.cursor = Math.min(this.cursor + 1, Math.max(0, this.texts.length - 1));
    return text;
  }

  async ocrImage(request: OcrPageRequest): Promise<OcrPageResult> {
    const text = await this.recognize(request.imageBytes, {
      ...(request.pageNumber !== undefined ? { pageNumber: request.pageNumber } : {}),
    });
    return {
      markdown: text,
      rawText: text,
      inputTokens: 0,
      outputTokens: 0,
      elapsedMs: 0,
      finishReason: "stop",
      truncated: false,
      strippedTagCount: 0,
      classesSeen: [],
    };
  }
}

// ---------------------------------------------------------------------------
// Environment config resolution + client instrumentation
// ---------------------------------------------------------------------------

type EnvRecord = Readonly<Record<string, string | undefined>>;

/** Resolve the optional external OCR role; returns `undefined` when unset/invalid. */
export function resolveOcrConfigFromEnv(
  env: EnvRecord = process.env,
  overrides: OcrConfigOption = {},
): OcrRoleConfig | undefined {
  try {
    return resolveOcrConfig(env, overrides);
  } catch {
    return undefined;
  }
}

function createClientForConfig(config: OcrRoleConfig): OcrClient {
  return createOcrClient({ config });
}

function instrumentOcrClient(client: OcrClient): {
  client: OcrClient;
  callCount: () => number;
} {
  let calls = 0;
  const wrapped = new Proxy(client as unknown as Record<string, unknown>, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          calls += 1;
          return (value as (...inner: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
  }) as unknown as OcrClient;
  return { client: wrapped, callCount: () => calls };
}
// ---------------------------------------------------------------------------
// Evaluation data shapes
// ---------------------------------------------------------------------------

export interface PageOrderResult {
  ordered: boolean;
  foundPages: number[];
}

export interface OcrDocEvaluation {
  id: string;
  filename: string;
  category: OcrBenchmarkCategory;
  kind: "pdf" | "image";
  pages: number;
  expectedOcrPageCount: number;
  ocrCalls: number;
  parserOcrCalls: number;
  cer: number;
  wer: number;
  criticalFieldAccuracy: number;
  criticalFieldsMatched: number;
  criticalFieldsTotal: number;
  missedCriticalFields: string[];
  tableCellRecall: number;
  tableCellsMatched: number;
  tableCellsTotal: number;
  tagContamination: number;
  pageOrder: PageOrderResult;
  markdownChars: number;
  latencyMs?: number;
  error?: string;
}

export interface CategoryAggregate {
  docs: number;
  expectedOcrPageCount: number;
  ocrCalls: number;
  meanCer: number;
  meanWer: number;
  criticalFieldAccuracy: number;
  tableCellRecall: number;
  tagContamination: number;
  pageOrderRate: number;
  p50Cer: number;
  p95Cer: number;
}

export interface HardGates {
  totalDocuments: boolean;
  nativeControlZeroOcrCalls: boolean;
  scannedOcrCallCounts: boolean;
  zeroTagContamination: boolean;
  pageOrder: boolean;
  corpusValid: boolean;
  passed: boolean;
}

export interface OfflineBenchmarkReport {
  suite: "ocr-benchmark";
  mode: "offline";
  docCount: number;
  categoryCounts: Record<string, number>;
  docs: OcrDocEvaluation[];
  byCategory: Record<string, CategoryAggregate>;
  hardGates: HardGates;
  downstream: DownstreamRetrievalSummary;
}

export interface EndpointInfo {
  configured: boolean;
  mode: "local_tesseract" | "direct" | "litellm" | "docling";
  origin: "redacted";
  model?: string;
  profile?: string;
  dpi?: number;
  concurrency?: number;
}

export interface LiveArmReport {
  id: string;
  label: string;
  configured: boolean;
  endpoint: EndpointInfo;
  docs: OcrDocEvaluation[];
  byCategory: Record<string, CategoryAggregate>;
  aggregate: CategoryAggregate;
  downstream?: DownstreamRetrievalSummary;
  p50LatencyMs: number;
  p95LatencyMs: number;
  totalElapsedMs: number;
  totalPagesRequested: number;
  totalPagesCompleted: number;
  totalPagesFailed: number;
  totalPagesLocalFallback: number;
  totalModelCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  secPerPage: number;
  pagesPerMin: number;
  negativeControlOcrCalls: number;
}

export interface LiveBenchmarkReport {
  suite: "ocr-benchmark";
  mode: "live";
  docCount: number;
  categoryCounts: Record<string, number>;
  arms: LiveArmReport[];
  concurrencySweep: Array<{ concurrency: number; armId: string; p50LatencyMs: number; p95LatencyMs: number; meanCer: number }>;
  hardGates: {
    nativeControlZeroOcrCalls: boolean;
    zeroTagContamination: boolean;
    passed: boolean;
  };
}

export interface RunnerOptions {
  categories?: readonly OcrBenchmarkCategory[];
  limit?: number;
}

// ---------------------------------------------------------------------------
// Aggregation helpers
// ---------------------------------------------------------------------------

function aggregateEvaluations(docs: readonly OcrDocEvaluation[]): CategoryAggregate {
  const totalExpected = docs.reduce((sum, doc) => sum + doc.expectedOcrPageCount, 0);
  const totalCalls = docs.reduce((sum, doc) => sum + doc.ocrCalls, 0);
  const totalFields = docs.reduce((sum, doc) => sum + doc.criticalFieldsTotal, 0);
  const matchedFields = docs.reduce((sum, doc) => sum + doc.criticalFieldsMatched, 0);
  const totalCells = docs.reduce((sum, doc) => sum + doc.tableCellsTotal, 0);
  const matchedCells = docs.reduce((sum, doc) => sum + doc.tableCellsMatched, 0);
  const cers = docs.map((doc) => doc.cer);
  return {
    docs: docs.length,
    expectedOcrPageCount: totalExpected,
    ocrCalls: totalCalls,
    meanCer: mean(cers),
    meanWer: mean(docs.map((doc) => doc.wer)),
    criticalFieldAccuracy: totalFields === 0 ? 1 : matchedFields / totalFields,
    tableCellRecall: totalCells === 0 ? 1 : matchedCells / totalCells,
    tagContamination: docs.reduce((sum, doc) => sum + doc.tagContamination, 0),
    pageOrderRate: docs.length === 0 ? 1 : docs.filter((doc) => doc.pageOrder.ordered).length / docs.length,
    p50Cer: percentile(cers, 0.5),
    p95Cer: percentile(cers, 0.95),
  };
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runnerCount = Math.max(1, Math.min(Math.trunc(limit), items.length));
  const runners = Array.from({ length: runnerCount }, async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index] as T);
    }
  });
  await Promise.all(runners);
  return results;
}

function imageMimeTypeOf(bytes: Uint8Array): "image/png" | "image/jpeg" {
  return bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
    ? "image/png"
    : "image/jpeg";
}

/**
 * L1.5: strip EXIF/text metadata before standalone image bytes leave the
 * process for OCR. The returned MIME type is sniffed from magic bytes.
 */
export function prepareImageForOcr(
  doc: Pick<OcrBenchmarkDoc, "bytes" | "filename">,
): { bytes: Uint8Array; mime: "image/png" | "image/jpeg" } {
  const mime = imageMimeTypeOf(doc.bytes);
  const parsed = parseImageMedia(doc.bytes, doc.filename, { mimeType: mime });
  return { bytes: parsed.cleanBytes, mime };
}

function groupByCategory(
  docs: readonly OcrDocEvaluation[],
): Record<string, CategoryAggregate> {
  const byCategory: Record<string, CategoryAggregate> = {};
  for (const category of OCR_BENCHMARK_CATEGORIES) {
    const subset = docs.filter((doc) => doc.category === category);
    if (subset.length > 0) byCategory[category] = aggregateEvaluations(subset);
  }
  return byCategory;
}

function categoryCounts(docs: readonly OcrBenchmarkDoc[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const doc of docs) counts[doc.category] = (counts[doc.category] ?? 0) + 1;
  return counts;
}

function groundTruthMarkdown(doc: OcrBenchmarkDoc): string {
  const blocks = doc.pages.map(
    (page) => `## Page ${page.pageNumber}\n\n${page.groundTruthText}`,
  );
  return `# ${doc.filename}\n\n${blocks.join("\n\n")}`;
}

function flattenFields(doc: OcrBenchmarkDoc): { criticalFields: string[]; tableCells: string[] } {
  const criticalFields = doc.pages.flatMap((page) => page.criticalFields);
  const tableCells = doc.pages.flatMap((page) => page.tableCells ?? []);
  return { criticalFields, tableCells };
}

function evaluateDocMarkdown(
  doc: OcrBenchmarkDoc,
  markdown: string,
  ocrCalls: number,
  extra: { parserOcrCalls?: number; latencyMs?: number; error?: string } = {},
): OcrDocEvaluation {
  const reference = doc.pages.map((page) => page.groundTruthText).join("\n");
  const { criticalFields, tableCells } = flattenFields(doc);
  const fieldResult = criticalFieldAccuracy(criticalFields, markdown);
  const cellResult = tableCellRecall(tableCells, markdown);
  const pageOrder = checkPageOrder(
    markdown,
    doc.pages.map((page) => page.pageNumber),
  );
  return {
    id: doc.id,
    filename: doc.filename,
    category: doc.category,
    kind: doc.kind,
    pages: doc.pages.length,
    expectedOcrPageCount: doc.expectedOcrPageCount,
    ocrCalls,
    parserOcrCalls: extra.parserOcrCalls ?? ocrCalls,
    cer: characterErrorRate(reference, markdown),
    wer: wordErrorRate(reference, markdown),
    criticalFieldAccuracy: fieldResult.rate,
    criticalFieldsMatched: fieldResult.matched,
    criticalFieldsTotal: fieldResult.total,
    missedCriticalFields: fieldResult.missed,
    tableCellRecall: cellResult.rate,
    tableCellsMatched: cellResult.matched,
    tableCellsTotal: cellResult.total,
    tagContamination: countLayoutTagContamination(markdown),
    pageOrder,
    markdownChars: markdown.length,
    ...(extra.latencyMs !== undefined ? { latencyMs: extra.latencyMs } : {}),
    ...(extra.error !== undefined ? { error: extra.error } : {}),
  };
}

// ---------------------------------------------------------------------------
// Offline runner (deterministic mock OCR, zero network)
// ---------------------------------------------------------------------------

function parseOptionsForOffline(
  doc: OcrBenchmarkDoc,
  client: OcrClient,
  onOcrStats: (stats: OcrRunStats) => void,
): OcrParseOptions {
  return {
    doclingUrl: "",
    allowLocalPdfToText: true,
    allowLocalOcr: true,
    ocrConfig: MOCK_OCR_CONFIG,
    ocrClient: client,
    onOcrStats,
    pdfToTextRunner: offlinePdfToTextRunner(doc),
    pdfPageRenderer: offlinePdfPageRenderer(doc),
  };
}

export async function runOfflineBenchmark(
  options: RunnerOptions = {},
): Promise<OfflineBenchmarkReport> {
  const metadata = buildCorpusMetadata();
  const metadataErrors = validateOcrCorpusMetadata(metadata);
  const docs = await materializeOcrCorpus(options);

  const evaluations: OcrDocEvaluation[] = [];
  const downstreamInputs: Array<{ doc: OcrBenchmarkDoc; markdown: string }> = [];
  let nativeControlParserOcrCalls = 0;
  let nativeControlsParsedOk = true;

  for (const doc of docs) {
    const mock = new DeterministicMockOcrClient(doc.pages);
    const statsEvents: OcrRunStats[] = [];
    const parseOptions = parseOptionsForOffline(doc, mock, (stats) => statsEvents.push(stats));
    let parsedMarkdown = "";
    let parsedFormat = "";
    try {
      const parsed = await parseDocument(doc.bytes, doc.filename, parseOptions);
      parsedMarkdown = parsed.markdown;
      parsedFormat = parsed.format;
    } catch {
      parsedFormat = "";
    }
    if (doc.kind === "image") {
      try {
        const prepared = prepareImageForOcr(doc);
        const imageResult = await runImageOcr(prepared.bytes, prepared.mime, {
          client: mock,
          allowLocalFallback: false,
          timeoutMs: 5_000,
        });
        parsedMarkdown = imageResult.markdown;
        parsedFormat = "image";
        statsEvents.push(imageResult.stats);
      } catch {
        parsedFormat = "";
      }
    }
    const parserOcrCalls = mock.calls;
    if (doc.category === "native_control") {
      nativeControlParserOcrCalls += parserOcrCalls;
      const { criticalFields } = flattenFields(doc);
      const parsedFields = criticalFieldAccuracy(criticalFields, parsedMarkdown);
      if (parsedFields.rate < 1 || parsedFormat !== "pdf") {
        nativeControlsParsedOk = false;
      }
    }

    // Deterministic mock OCR lane: each scanned/image page invokes the mock
    // client once; native pages keep their clean native text.
    mock.reset(doc.pages);
    const pageTexts: string[] = [];
    for (const page of doc.pages) {
      if (page.kind === "native") {
        pageTexts.push(page.groundTruthText);
      } else {
        const text = await mock.recognize(new Uint8Array(), { pageNumber: page.pageNumber });
        pageTexts.push(text);
      }
    }
    const ocrCalls = mock.calls;
    const blocks = doc.pages.map(
      (page, index) => `## Page ${page.pageNumber}\n\n${pageTexts[index] ?? ""}`,
    );
    const markdown = `# ${doc.filename}\n\n${blocks.join("\n\n")}`;
    const evaluation = evaluateDocMarkdown(doc, markdown, ocrCalls, {
      parserOcrCalls,
    });
    evaluations.push(evaluation);
    downstreamInputs.push({ doc, markdown });
  }

  const downstream = await evaluateDownstreamRetrieval(downstreamInputs);
  const nativeControlDocs = evaluations.filter((doc) => doc.category === "native_control");
  const nativeControlZeroOcrCalls =
    nativeControlParserOcrCalls === 0 &&
    nativeControlDocs.every((doc) => doc.ocrCalls === 0);
  const scannedOcrCallCounts = evaluations.every((doc) => {
    if (doc.parserOcrCalls !== doc.expectedOcrPageCount) return false;
    if (doc.category === "native_control") return doc.ocrCalls === 0;
    return doc.ocrCalls === doc.expectedOcrPageCount && doc.ocrCalls > 0;
  });
  const zeroTagContamination = evaluations.every((doc) => doc.tagContamination === 0);
  const pageOrder = evaluations.every((doc) => doc.pageOrder.ordered);
  const corpusValid = metadataErrors.length === 0 && docs.length > 0;
  const hardGates: HardGates = {
    totalDocuments:
      options.categories === undefined && options.limit === undefined
        ? docs.length === 36
        : docs.length > 0,
    nativeControlZeroOcrCalls,
    scannedOcrCallCounts,
    zeroTagContamination,
    pageOrder,
    corpusValid,
    passed:
      corpusValid &&
      nativeControlZeroOcrCalls &&
      scannedOcrCallCounts &&
      zeroTagContamination &&
      pageOrder &&
      nativeControlsParsedOk,
  };

  return {
    suite: "ocr-benchmark",
    mode: "offline",
    docCount: docs.length,
    categoryCounts: categoryCounts(docs),
    docs: evaluations,
    byCategory: groupByCategory(evaluations),
    hardGates,
    downstream,
  };
}

// ---------------------------------------------------------------------------
// Live runner (real local Tesseract + configured external endpoints)
// ---------------------------------------------------------------------------

export function sanitizeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const secrets = [
    process.env.CORTEX_OCR_API_KEY,
    process.env.CORTEX_OCR_BENCH_LITELLM_API_KEY,
  ].filter((value): value is string => value !== undefined && value.trim().length > 0);
  const prompt = process.env.CORTEX_OCR_PROMPT;
  if (prompt !== undefined && prompt.length >= 12) secrets.push(prompt);
  let clean = raw;
  for (const secret of secrets) {
    clean = clean.split(secret).join("[key]");
  }
  clean = clean.replace(/https?:\/\/[^\s)"']+/gi, "[endpoint]");
  clean = clean.replace(/([^\s)"'?]*\/[^\s)"'?]*)\?[^\s)"']*/g, "$1");
  return clean.slice(0, 300);
}

function aggregateOcrStats(events: readonly OcrRunStats[]): OcrRunStats {
  const total = createEmptyOcrStats();
  for (const event of events) mergeOcrStats(total, event);
  return total;
}

function collectStatNumbers(events: readonly OcrRunStats[]): {
  calls: number;
  pages: number;
} {
  const stats = aggregateOcrStats(events);
  return {
    calls: Math.max(stats.modelCalls, stats.pagesCompleted, stats.pagesLocalFallback),
    pages: Math.max(stats.pagesCompleted, stats.pagesRequested, stats.pagesLocalFallback),
  };
}

export interface LiveArmDefinition {
  id: string;
  label: string;
  configured: boolean;
  endpoint: EndpointInfo;
  buildParseOptions: (
    onOcrStats: (stats: OcrRunStats) => void,
  ) => {
    options: OcrParseOptions;
    clientCallCount?: () => number;
  };
}

function externalArm(
  id: string,
  label: string,
  mode: "direct" | "litellm",
  config: OcrRoleConfig,
): LiveArmDefinition {
  // One shared client per arm: its OcrConcurrencyLimiter is shared across
  // every document processed in the arm.
  const sharedClient = createClientForConfig(config);
  return {
    id,
    label,
    configured: true,
    endpoint: {
      configured: true,
      mode,
      origin: "redacted",
      model: config.model,
      profile: config.profile,
      dpi: config.dpi,
      concurrency: config.concurrency,
    },
    buildParseOptions(onOcrStats) {
      const instrumented = instrumentOcrClient(sharedClient);
      const options: OcrParseOptions = {
        doclingUrl: "",
        allowLocalPdfToText: true,
        allowLocalOcr: true,
        ocrConfig: config,
        ocrClient: instrumented.client,
        onOcrStats,
      };
      return { options, clientCallCount: instrumented.callCount };
    },
  };
}

export function localArm(): LiveArmDefinition {
  return {
    id: "A_local_tesseract",
    label: "Arm A — local Tesseract (pdftoppm + tesseract)",
    configured: true,
    endpoint: {
      configured: true,
      mode: "local_tesseract",
      origin: "redacted",
    },
    buildParseOptions(onOcrStats) {
      return {
        options: {
          doclingUrl: "",
          allowLocalPdfToText: true,
          allowLocalOcr: true,
          // Never inherit CORTEX_OCR_MODEL from the environment during --live.
          ocrConfig: false,
          onOcrStats,
        },
      };
    },
  };
}

function doclingArm(url: string): LiveArmDefinition {
  return {
    id: "E_docling",
    label: "Arm E — Docling sidecar",
    configured: true,
    endpoint: {
      configured: true,
      mode: "docling",
      origin: "redacted",
    },
    buildParseOptions(onOcrStats) {
      return {
        options: {
          doclingUrl: url,
          allowLocalPdfToText: false,
          allowLocalOcr: false,
          onOcrStats,
        },
      };
    },
  };
}

async function evaluateLiveArm(
  arm: LiveArmDefinition,
  docs: readonly OcrBenchmarkDoc[],
): Promise<LiveArmReport> {
  if (!arm.configured) {
    return {
      id: arm.id,
      label: arm.label,
      configured: false,
      endpoint: arm.endpoint,
      docs: [],
      byCategory: {},
      aggregate: aggregateEvaluations([]),
      p50LatencyMs: 0,
      p95LatencyMs: 0,
      totalElapsedMs: 0,
      totalPagesRequested: 0,
      totalPagesCompleted: 0,
      totalPagesFailed: 0,
      totalPagesLocalFallback: 0,
      totalModelCalls: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      secPerPage: 0,
      pagesPerMin: 0,
      negativeControlOcrCalls: 0,
    };
  }
  interface ProcessedDoc {
    evaluation: OcrDocEvaluation;
    downstreamInput: { doc: OcrBenchmarkDoc; markdown: string };
    stats: OcrRunStats;
  }
  const processDoc = async (doc: OcrBenchmarkDoc): Promise<ProcessedDoc> => {
    const statsEvents: OcrRunStats[] = [];
    const built = arm.buildParseOptions((stats) => statsEvents.push(stats));
    let markdown = "";
    let latencyMs = 0;
    let error: string | undefined;
    const started = performance.now();
    try {
      const parsed = await parseDocument(doc.bytes, doc.filename, built.options);
      markdown = parsed.markdown;
      if (doc.kind === "image") {
        const prepared = prepareImageForOcr(doc);
        if (arm.endpoint.mode === "local_tesseract" || arm.endpoint.mode === "docling") {
          const imageResult = await runImageOcr(prepared.bytes, prepared.mime, {
            allowLocalFallback: true,
            timeoutMs: 60_000,
          });
          markdown = imageResult.markdown;
          statsEvents.push(imageResult.stats);
        } else {
          const client = built.options.ocrClient;
          if (client !== undefined) {
            const ocrConfig = built.options.ocrConfig;
            const timeoutMs =
              ocrConfig !== undefined && ocrConfig !== false
                ? ocrConfig.timeoutMs
                : 60_000;
            const imageResult = await runImageOcr(prepared.bytes, prepared.mime, {
              client,
              allowLocalFallback: false,
              timeoutMs,
            });
            markdown = imageResult.markdown;
            statsEvents.push(imageResult.stats);
          }
        }
      }
    } catch (caught) {
      error = sanitizeError(caught);
    }
    latencyMs = performance.now() - started;
    const stats = aggregateOcrStats(statsEvents);
    const statNumbers = collectStatNumbers(statsEvents);
    const clientCalls = built.clientCallCount?.() ?? 0;
    const ocrCalls = Math.max(statNumbers.calls, statNumbers.pages, clientCalls);
    return {
      evaluation: evaluateDocMarkdown(doc, markdown, ocrCalls, {
        parserOcrCalls: ocrCalls,
        latencyMs,
        ...(error !== undefined ? { error } : {}),
      }),
      downstreamInput: { doc, markdown },
      stats,
    };
  };

  const armStarted = performance.now();
  let processed: ProcessedDoc[];
  if (/^B_150dpi_c\d+$/.test(arm.id)) {
    const concurrency = Math.min(4, Math.max(1, arm.endpoint.concurrency ?? 1));
    processed = await mapLimit(docs, concurrency, (doc) => processDoc(doc));
  } else {
    processed = [];
    for (const doc of docs) processed.push(await processDoc(doc));
  }
  const totalElapsedMs = performance.now() - armStarted;
  const evaluations = processed.map((entry) => entry.evaluation);
  const downstreamInputs = processed.map((entry) => entry.downstreamInput);
  const totalStats = createEmptyOcrStats();
  for (const entry of processed) mergeOcrStats(totalStats, entry.stats);
  const downstream = await evaluateDownstreamRetrieval(downstreamInputs);
  const latencies = evaluations
    .map((doc) => doc.latencyMs)
    .filter((value): value is number => value !== undefined);
  const secPerPage =
    totalStats.pagesCompleted > 0
      ? (totalElapsedMs / 1000) / totalStats.pagesCompleted
      : 0;
  const pagesPerMin =
    totalElapsedMs > 0
      ? (totalStats.pagesCompleted * 60_000) / totalElapsedMs
      : 0;
  return {
    id: arm.id,
    label: arm.label,
    configured: true,
    endpoint: arm.endpoint,
    docs: evaluations,
    byCategory: groupByCategory(evaluations),
    aggregate: aggregateEvaluations(evaluations),
    downstream,
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    totalElapsedMs,
    totalPagesRequested: totalStats.pagesRequested,
    totalPagesCompleted: totalStats.pagesCompleted,
    totalPagesFailed: totalStats.pagesFailed,
    totalPagesLocalFallback: totalStats.pagesLocalFallback,
    totalModelCalls: totalStats.modelCalls,
    totalInputTokens: totalStats.inputTokens,
    totalOutputTokens: totalStats.outputTokens,
    secPerPage,
    pagesPerMin,
    negativeControlOcrCalls: evaluations
      .filter((doc) => doc.category === "native_control")
      .reduce((sum, doc) => sum + doc.ocrCalls, 0),
  };
}

export async function runLiveBenchmark(
  options: RunnerOptions & { concurrency?: readonly number[] } = {},
): Promise<LiveBenchmarkReport> {
  const docs = await materializeOcrCorpus(options);
  const env = process.env;
  const envRecord: EnvRecord = env;
  const baseConfig = resolveOcrConfigFromEnv(envRecord);
  const concurrencyValues =
    options.concurrency !== undefined && options.concurrency.length > 0
      ? [...options.concurrency]
      : [1, 2, 4];

  const arms: LiveArmDefinition[] = [localArm()];
  if (baseConfig !== undefined) {
    const direct = { ...baseConfig, concurrency: baseConfig.concurrency };
    arms.push(externalArm("B_external_150dpi", "Arm B — external OCR @ 150 DPI", "direct", { ...direct, dpi: 150 }));
    arms.push(externalArm("C_external_200dpi", "Arm C — external OCR @ 200 DPI", "direct", { ...direct, dpi: 200 }));
    for (const concurrency of concurrencyValues) {
      arms.push(
        externalArm(
          `B_150dpi_c${concurrency}`,
          `Arm B sweep — external OCR @ 150 DPI, concurrency ${concurrency}`,
          "direct",
          { ...direct, dpi: 150, concurrency },
        ),
      );
    }
  } else {
    const unconfiguredEndpoint: EndpointInfo = {
      configured: false,
      mode: "direct",
      origin: "redacted",
    };
    arms.push({
      id: "B_external_150dpi",
      label: "Arm B — external OCR @ 150 DPI",
      configured: false,
      endpoint: { ...unconfiguredEndpoint, dpi: 150 },
      buildParseOptions: () => ({ options: {} }),
    });
    arms.push({
      id: "C_external_200dpi",
      label: "Arm C — external OCR @ 200 DPI",
      configured: false,
      endpoint: { ...unconfiguredEndpoint, dpi: 200 },
      buildParseOptions: () => ({ options: {} }),
    });
  }

  const liteLlmBase = env.CORTEX_OCR_BENCH_LITELLM_BASE_URL?.trim();
  const liteLlmModel = env.CORTEX_OCR_BENCH_LITELLM_MODEL?.trim();
  const liteLlmKey = env.CORTEX_OCR_BENCH_LITELLM_API_KEY?.trim();
  if (
    liteLlmBase !== undefined &&
    liteLlmBase.length > 0 &&
    liteLlmModel !== undefined &&
    liteLlmModel.length > 0
  ) {
    const litellmEnv: EnvRecord = {
      ...env,
      CORTEX_OCR_MODEL: liteLlmModel,
      CORTEX_OCR_BASE_URL: liteLlmBase,
      CORTEX_OCR_API_KEY: liteLlmKey ?? "",
      CORTEX_OCR_PROFILE: env.CORTEX_OCR_BENCH_LITELLM_PROFILE ?? "generic-markdown",
    };
    const config = resolveOcrConfigFromEnv(litellmEnv, {
      model: liteLlmModel,
      baseUrl: liteLlmBase,
      ...(liteLlmKey !== undefined && liteLlmKey.length > 0 ? { apiKey: liteLlmKey } : {}),
      profile: env.CORTEX_OCR_BENCH_LITELLM_PROFILE === "nemotron-parse"
        ? "nemotron-parse"
        : "generic-markdown",
    });
    if (config !== undefined) {
      arms.push(externalArm("D_litellm", "Arm D — LiteLLM route", "litellm", config));
    }
  } else {
    arms.push({
      id: "D_litellm",
      label: "Arm D — LiteLLM route",
      configured: false,
      endpoint: { configured: false, mode: "litellm", origin: "redacted" },
      buildParseOptions: () => ({ options: {} }),
    });
  }

  const doclingUrl = env.DOCLING_SERVICE_URL?.trim();
  if (doclingUrl !== undefined && doclingUrl.length > 0) {
    arms.push(doclingArm(doclingUrl));
  } else {
    arms.push({
      id: "E_docling",
      label: "Arm E — Docling sidecar",
      configured: false,
      endpoint: { configured: false, mode: "docling", origin: "redacted" },
      buildParseOptions: () => ({ options: {} }),
    });
  }

  const armReports: LiveArmReport[] = [];
  for (const arm of arms) {
    armReports.push(await evaluateLiveArm(arm, docs));
  }

  const concurrencySweep = armReports
    .filter((arm) => /^B_150dpi_c\d+$/.test(arm.id) && arm.configured)
    .map((arm) => ({
      concurrency: arm.endpoint.concurrency ?? 0,
      armId: arm.id,
      p50LatencyMs: arm.p50LatencyMs,
      p95LatencyMs: arm.p95LatencyMs,
      meanCer: arm.aggregate.meanCer,
    }));

  const configuredArms = armReports.filter((arm) => arm.configured);
  const nativeControlZeroOcrCalls = configuredArms.every(
    (arm) => arm.negativeControlOcrCalls === 0,
  );
  const zeroTagContamination = configuredArms.every(
    (arm) => arm.aggregate.tagContamination === 0,
  );

  return {
    suite: "ocr-benchmark",
    mode: "live",
    docCount: docs.length,
    categoryCounts: categoryCounts(docs),
    arms: armReports,
    concurrencySweep,
    hardGates: {
      nativeControlZeroOcrCalls,
      zeroTagContamination,
      passed: nativeControlZeroOcrCalls && zeroTagContamination,
    },
  };
}

// ---------------------------------------------------------------------------
// Rendering + CLI
// ---------------------------------------------------------------------------

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

export function renderOfflineMarkdown(report: OfflineBenchmarkReport): string {
  const lines: string[] = [];
  lines.push("# Cortex OCR Benchmark — offline deterministic run");
  lines.push("");
  lines.push(
    `${report.docCount} documents · real PDF/PNG fixtures · deterministic mock OCR client (zero network)`,
  );
  lines.push("");
  lines.push(
    `**Hard gates:** ${report.hardGates.passed ? "PASS" : "FAIL"} · nativeControlZeroOcrCalls=${String(report.hardGates.nativeControlZeroOcrCalls)} · scannedOcrCallCounts=${String(report.hardGates.scannedOcrCallCounts)} · tagContamination=${String(report.hardGates.zeroTagContamination)} · pageOrder=${String(report.hardGates.pageOrder)}`,
  );
  lines.push("");
  lines.push("| Category | Docs | OCR calls / expected | Mean CER | Mean WER | Critical fields | Table cells | Tag contamination | Page order |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const [category, aggregate] of Object.entries(report.byCategory)) {
    lines.push(
      `| ${category} | ${aggregate.docs} | ${aggregate.ocrCalls} / ${aggregate.expectedOcrPageCount} | ${aggregate.meanCer.toFixed(4)} | ${aggregate.meanWer.toFixed(4)} | ${pct(aggregate.criticalFieldAccuracy)} | ${pct(aggregate.tableCellRecall)} | ${aggregate.tagContamination} | ${pct(aggregate.pageOrderRate)} |`,
    );
  }
  lines.push("");
  lines.push("## Downstream Cortex retrieval");
  lines.push("");
  lines.push(
    `queries=${report.downstream.queries} · recall@5=${pct(report.downstream.recallAt5)} · nDCG@10=${report.downstream.ndcgAt10.toFixed(4)} · pageCitationAccuracy=${pct(report.downstream.pageCitationAccuracy)} · completeGroundedContext=${pct(report.downstream.completeGroundedContext)}`,
  );
  lines.push("");
  lines.push("## Per-document metrics");
  lines.push("");
  lines.push("| Doc | Category | Pages | OCR calls | CER | WER | Fields | Tags | Page order |");
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
  for (const doc of report.docs) {
    lines.push(
      `| ${doc.id} | ${doc.category} | ${doc.pages} | ${doc.ocrCalls}/${doc.expectedOcrPageCount} | ${doc.cer.toFixed(4)} | ${doc.wer.toFixed(4)} | ${pct(doc.criticalFieldAccuracy)} | ${doc.tagContamination} | ${doc.pageOrder.ordered ? "ok" : "FAIL"} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function renderLiveMarkdown(report: LiveBenchmarkReport): string {
  const lines: string[] = [];
  lines.push("# Cortex OCR Benchmark — live paired run");
  lines.push("");
  lines.push(
    `${report.docCount} documents · endpoints anonymized (origin=redacted, mode only)`,
  );
  lines.push("");
  lines.push(
    `**Hard gates:** ${report.hardGates.passed ? "PASS" : "FAIL"} · nativeControlZeroOcrCalls=${String(report.hardGates.nativeControlZeroOcrCalls)} · zeroTagContamination=${String(report.hardGates.zeroTagContamination)}`,
  );
  lines.push("");
  lines.push("| Arm | Mode | Model | DPI | Conc. | Docs | Mean CER | Mean WER | Critical fields | Table cells | Tags | p50 ms | p95 ms | Pages/min | s/page | In tokens | Out tokens | Local fallback |");
  lines.push("| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const arm of report.arms) {
    if (!arm.configured) {
      lines.push(
        `| ${arm.id} | ${arm.endpoint.mode} | — | ${arm.endpoint.dpi ?? "—"} | ${arm.endpoint.concurrency ?? "—"} | 0 | — | — | — | — | — | — | — | — | — | — | — | — |`,
      );
      continue;
    }
    lines.push(
      `| ${arm.id} | ${arm.endpoint.mode} | ${arm.endpoint.model ?? "local"} | ${arm.endpoint.dpi ?? "—"} | ${arm.endpoint.concurrency ?? "—"} | ${arm.aggregate.docs} | ${arm.aggregate.meanCer.toFixed(4)} | ${arm.aggregate.meanWer.toFixed(4)} | ${pct(arm.aggregate.criticalFieldAccuracy)} | ${pct(arm.aggregate.tableCellRecall)} | ${arm.aggregate.tagContamination} | ${arm.p50LatencyMs.toFixed(1)} | ${arm.p95LatencyMs.toFixed(1)} | ${arm.pagesPerMin.toFixed(1)} | ${arm.secPerPage.toFixed(2)} | ${arm.totalInputTokens} | ${arm.totalOutputTokens} | ${arm.totalPagesLocalFallback} |`,
    );
  }
  if (report.concurrencySweep.length > 0) {
    lines.push("");
    lines.push("## Concurrency sweep");
    lines.push("");
    lines.push("| Concurrency | Arm | Mean CER | p50 ms | p95 ms |");
    lines.push("| ---: | --- | ---: | ---: | ---: |");
    for (const row of report.concurrencySweep) {
      lines.push(
        `| ${row.concurrency} | ${row.armId} | ${row.meanCer.toFixed(4)} | ${row.p50LatencyMs.toFixed(1)} | ${row.p95LatencyMs.toFixed(1)} |`,
      );
    }
  }
  const downstreamArms = report.arms.filter((arm) => arm.configured && arm.downstream !== undefined);
  if (downstreamArms.length > 0) {
    lines.push("");
    lines.push("## Downstream Cortex retrieval");
    lines.push("");
    lines.push("| Arm | Recall@5 | nDCG@10 | Page citation | Complete grounded context |");
    lines.push("| --- | ---: | ---: | ---: | ---: |");
    for (const arm of downstreamArms) {
      const ds = arm.downstream;
      if (ds === undefined) continue;
      lines.push(
        `| ${arm.id} | ${pct(ds.recallAt5)} | ${ds.ndcgAt10.toFixed(4)} | ${pct(ds.pageCitationAccuracy)} | ${pct(ds.completeGroundedContext)} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export interface CliArgs {
  mode: "offline" | "live";
  json: boolean;
  outDir?: string;
  categories?: OcrBenchmarkCategory[];
  concurrency?: number[];
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = { mode: "offline", json: false };
  let index = 0;
  while (index < argv.length) {
    const token = argv[index] ?? "";
    if (token === "--offline") {
      args.mode = "offline";
    } else if (token === "--live") {
      args.mode = "live";
    } else if (token === "--json") {
      args.json = true;
    } else if (token === "--out") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error("--out requires a directory");
      args.outDir = value;
      index += 1;
    } else if (token === "--categories") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error("--categories requires a comma-separated list");
      const parsed = value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      for (const category of parsed) {
        if (!OCR_BENCHMARK_CATEGORIES.includes(category as OcrBenchmarkCategory)) {
          throw new Error(`unknown category: ${category}`);
        }
      }
      args.categories = parsed as OcrBenchmarkCategory[];
      index += 1;
    } else if (token === "--concurrency") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error("--concurrency requires a comma-separated list");
      const parsed = value
        .split(",")
        .map((entry) => Number.parseInt(entry.trim(), 10))
        .filter((entry) => Number.isFinite(entry) && entry > 0);
      if (parsed.length === 0) throw new Error("--concurrency needs positive integers");
      args.concurrency = parsed;
      index += 1;
    } else if (token === "--help" || token === "-h") {
      // Handled by main().
    }
    index += 1;
  }
  return args;
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const args = parseCliArgs(argv);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(
      [
        "Usage: bun run src/runner.ts [--offline|--live] [--json] [--out <dir>]",
        "       [--categories <csv>] [--concurrency <csv>]",
        "",
        "Default: --offline (deterministic mock OCR, zero network).",
        "Live env: CORTEX_OCR_MODEL, CORTEX_OCR_BASE_URL, CORTEX_OCR_API_KEY, CORTEX_OCR_PROFILE,",
        "  CORTEX_OCR_BENCH_LITELLM_BASE_URL/MODEL/API_KEY, DOCLING_SERVICE_URL.",
        "",
      ].join("\n"),
    );
    return 0;
  }
  const runnerOptions: RunnerOptions = {
    ...(args.categories !== undefined ? { categories: args.categories } : {}),
  };
  if (args.mode === "offline") {
    const report = await runOfflineBenchmark(runnerOptions);
    const markdown = renderOfflineMarkdown(report);
    if (args.outDir !== undefined) {
      await mkdir(args.outDir, { recursive: true });
      await writeFile(join(args.outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
      await writeFile(join(args.outDir, "report.md"), markdown, "utf8");
    }
    if (args.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else process.stdout.write(markdown);
    return report.hardGates.passed ? 0 : 1;
  }
  const report = await runLiveBenchmark({
    ...runnerOptions,
    ...(args.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
  });
  const markdown = renderLiveMarkdown(report);
  if (args.outDir !== undefined) {
    await mkdir(args.outDir, { recursive: true });
    await writeFile(join(args.outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    await writeFile(join(args.outDir, "report.md"), markdown, "utf8");
  }
  if (args.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(markdown);
  return report.hardGates.passed ? 0 : 1;
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
