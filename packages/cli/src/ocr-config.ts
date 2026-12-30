/**
 * CLI OCR configuration and the consolidated ingest OCR runner.
 *
 * The CLI owns two OCR paths and they share one contract here:
 *
 *   - external OCR (an OpenAI-compatible endpoint configured through
 *     `CORTEX_OCR_MODEL` + `CORTEX_OCR_BASE_URL`): renders pages with
 *     `pdftoppm` and sends them to the endpoint, so local `tesseract` is
 *     optional;
 *   - local OCR (nothing configured): renders with `pdftoppm` and reads every
 *     page with `tesseract`, so both binaries are required.
 *
 * Public OCR configuration, client, and render primitives are re-exported from
 * `@mocaos/cortex-parsers` so the CLI never keeps a second copy of the
 * endpoint dialect. Secrets stay in `env`; {@link pickSafePdfOcrMetadata} is
 * the one authoritative provenance allowlist for signed Evidence metadata.
 */

import {
  assessPdfTextQuality,
  createOcrClient,
  isBinaryOnPath,
  resolveOcrConfig,
  runExternalPdfOcr,
  runLocalPdfOcrPages,
  type OcrClient,
  type OcrConfigOption,
  type OcrEnv,
  type PdfPageRenderer,
} from "@mocaos/cortex-parsers";

export {
  DEFAULT_OCR_CONCURRENCY,
  DEFAULT_OCR_DPI,
  DEFAULT_OCR_ENDPOINT_MAX_PAGES,
  DEFAULT_OCR_REQUEST_TIMEOUT_MS,
  GENERIC_MARKDOWN_OCR_PROMPT,
  NEMOTRON_PARSE_PROMPT,
  OcrConcurrencyLimiter,
  OcrEndpointError,
  OpenAICompatibleOcrClient,
  createEmptyOcrStats,
  createOcrClient,
  defaultPromptForOcrProfile,
  detectOcrProfile,
  isBinaryOnPath,
  mergeOcrStats,
  normalizeOcrOutput,
  ocrCapabilityStatus,
  ocrOriginOf,
  resolveOcrConfig,
  runExternalPdfOcr,
  runImageOcr,
  runLocalPdfOcrPages,
  type ImageOcrResult,
  type OcrCapabilityStatus,
  type OcrClient,
  type OcrConfigOption,
  type OcrEnv,
  type OcrPageRequest,
  type OcrPageResult,
  type OcrProfile,
  type OcrRoleConfig,
  type OcrRunStats,
  type OcrUnavailableReason,
  type PdfPageRenderer,
  type RenderedPdfPage,
} from "@mocaos/cortex-parsers";

/** Local runner seam for `ingest-dir --ocr` (mirrors the historical shape). */
export interface CliIngestOcrRunner {
  available(): boolean;
  run(pdfBytes: Uint8Array): string | Promise<string>;
  /** True when backed by a configured external OCR endpoint. */
  readonly external?: boolean;
  /** Actionable hint when `available()` is false. */
  readonly unavailableHint?: string;
}

/** Injectable seams so CLI OCR tests stay hermetic. */
export interface CliIngestOcrOptions {
  env?: OcrEnv;
  ocrOption?: OcrConfigOption | false;
  client?: OcrClient;
  fetchImpl?: typeof fetch;
  pageRenderer?: PdfPageRenderer;
  /** Override local PDF page cap (defaults to 500 for CLI ingest-dir parity). */
  localMaxPages?: number;
  /** Override local PDF pass timeout in ms (defaults to 15 min for CLI ingest-dir parity). */
  localTimeoutMs?: number;
}

const CLI_LOCAL_OCR_MAX_PAGES = 500;
const CLI_LOCAL_OCR_PASS_TIMEOUT_MS = 15 * 60_000;
const CLI_LOCAL_OCR_DPI = 200;

/**
 * Build the consolidated ingest OCR runner.
 *
 * When an external OCR role is configured, availability requires only
 * `pdftoppm` (pages are rasterized locally and sent to the endpoint) and page
 * failures may fall back to local `tesseract` when it is present. Otherwise
 * the runner is local-only and requires both `pdftoppm` and `tesseract`.
 */
export function createCliIngestOcrRunner(
  options: CliIngestOcrOptions = {},
): CliIngestOcrRunner {
  const config = options.client
    ? options.client.config
    : resolveOcrConfig(options.env ?? process.env, options.ocrOption);

  if (config !== undefined) {
    const client =
      options.client ??
      createOcrClient({
        config,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    return {
      external: true,
      unavailableHint:
        "OCR requested (external OCR configured) but pdftoppm is not on PATH; scanned PDFs will be uploaded as parsed text",
      available: () =>
        options.pageRenderer !== undefined || isBinaryOnPath("pdftoppm", options.env),
      run: async (pdfBytes: Uint8Array): Promise<string> => {
        const result = await runExternalPdfOcr(pdfBytes, client, {
          dpi: config.dpi,
          maxPages: config.maxPages,
          pageRenderer: options.pageRenderer,
          allowLocalFallback: true,
          qualityCheck: assessPdfTextQuality,
        });
        return result.markdown;
      },
    };
  }

  return {
    external: false,
    unavailableHint:
      "OCR requested but pdftoppm/tesseract are not both on PATH; scanned PDFs will be uploaded as parsed text",
    available: () =>
      isBinaryOnPath("pdftoppm", options.env) && isBinaryOnPath("tesseract", options.env),
    run: async (pdfBytes: Uint8Array): Promise<string> => {
      const result = await runLocalPdfOcrPages(pdfBytes, {
        dpi: CLI_LOCAL_OCR_DPI,
        maxPages: options.localMaxPages ?? CLI_LOCAL_OCR_MAX_PAGES,
        timeoutMs: options.localTimeoutMs ?? CLI_LOCAL_OCR_PASS_TIMEOUT_MS,
        pageRenderer: options.pageRenderer,
      });
      return result.markdown ?? "";
    },
  };
}

/** Provenance fields safe to copy into signed Evidence metadata. */
const SAFE_PDF_OCR_METADATA_KEYS = [
  "pages",
  "scanned",
  "mixed",
  "docling",
  "pdftotext",
  "ocr",
  "ocrSource",
  "ocrModel",
  "ocrProfile",
  "ocrEndpointModel",
  "ocrEndpointProfile",
  "ocrDpi",
  "ocrPages",
  "ocrPageSources",
  "ocrEngine",
  "ocrEndpointPages",
  "ocrLocalPages",
  "ocrLocalEngine",
  "ocrLocalModel",
  "ocrFallbackReason",
  "ocrProvenance",
  "nativeTextPages",
] as const;

/**
 * Copy only the non-secret PDF/OCR provenance fields from parser metadata.
 *
 * One authoritative allowlist shared by `server.ts` and `commands.ts` so URLs,
 * prompts and API keys can never leak into signed Evidence metadata.
 */
export function pickSafePdfOcrMetadata(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const key of SAFE_PDF_OCR_METADATA_KEYS) {
    if (Object.prototype.hasOwnProperty.call(metadata, key) && metadata[key] !== undefined) {
      safe[key] = metadata[key];
    }
  }
  return safe;
}
