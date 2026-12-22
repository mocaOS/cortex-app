/**
 * External OCR role configuration.
 *
 * OCR is an optional, strictly dedicated role: it activates only when an
 * operator names `CORTEX_OCR_MODEL` (or passes `option.model`) and supplies the
 * matching endpoint through `CORTEX_OCR_BASE_URL` (or `option.baseUrl`). It
 * never falls back to the builder, LLM or vision roles, so a text-only stack
 * stays OCR-free unless it opts in.
 *
 * Secrets stay in the environment. `endpointLabel` is origin-only
 * (`scheme://host:port`), and {@link OcrCapabilityStatus} carries only model,
 * profile and numeric controls — never a URL, credential or prompt.
 */

/** OCR dialect expected by the configured model. */
export type OcrProfile = "nemotron-parse" | "generic-markdown";

/** Why OCR is not active; `null` when it is. */
export type OcrUnavailableReason = "ocr_unconfigured" | "ocr_config_error" | "ocr_unavailable";

/** Environment shape read by {@link resolveOcrConfig}. */
export type OcrEnv = Record<string, string | undefined>;

/** Resolved OCR transport. `endpointLabel` is non-secret (origin only). */
export interface OcrRoleConfig {
  model: string;
  baseUrl: string;
  apiKey?: string;
  /** Non-secret origin identity (`scheme://host:port`), safe for logs/health. */
  endpointLabel: string;
  profile: OcrProfile;
  prompt: string;
  concurrency: number;
  dpi: number;
  maxPages: number;
  timeoutMs: number;
}

/** Explicit caller overrides; each one wins over the matching env var. */
export interface OcrConfigOption {
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  profile?: OcrProfile;
  prompt?: string;
  concurrency?: number;
  dpi?: number;
  maxPages?: number;
  timeoutMs?: number;
}

/** Health-safe capability view. Never contains a URL, key or prompt. */
export interface OcrCapabilityStatus {
  configured: boolean;
  model: string | null;
  profile: OcrProfile | null;
  concurrency: number;
  dpi: number;
  maxPages: number;
  reason?: OcrUnavailableReason | null;
}

/** Default prompt for Nemotron Parse models (`predict_bbox`/`predict_classes`). */
export const NEMOTRON_PARSE_PROMPT =
  "</s><s><predict_bbox><predict_classes><output_markdown><predict_no_text_in_pic>";

/** Default prompt for generic vision-language OCR models. */
export const GENERIC_MARKDOWN_OCR_PROMPT =
  "Transcribe every visible word, heading, list and table from this page faithfully into clean Markdown. Preserve reading order, exact numbers, dates, currency amounts and identifiers. Do not summarize, translate or invent missing text. Output Markdown only.";

/** Default OCR page concurrency. */
export const DEFAULT_OCR_CONCURRENCY = 4;
/** Maximum OCR page concurrency. */
export const MAX_OCR_CONCURRENCY = 32;

/** Default render DPI when rasterizing pages for OCR. */
export const DEFAULT_OCR_DPI = 150;
/** Minimum render DPI. */
export const MIN_OCR_DPI = 72;
/** Maximum render DPI. */
export const MAX_OCR_DPI = 400;

/** Default per-endpoint page ceiling. */
export const DEFAULT_OCR_ENDPOINT_MAX_PAGES = 200;
/** Maximum per-endpoint page ceiling. */
export const MAX_OCR_ENDPOINT_PAGES = 1000;

/** Default per-request timeout in milliseconds. */
export const DEFAULT_OCR_REQUEST_TIMEOUT_MS = 60_000;
/** Minimum per-request timeout in milliseconds. */
export const MIN_OCR_REQUEST_TIMEOUT_MS = 1_000;
/** Maximum per-request timeout in milliseconds. */
export const MAX_OCR_REQUEST_TIMEOUT_MS = 600_000;

// ---------------------------------------------------------------------------
// Small parsing helpers (one env dialect: trimmed, blank = unset)
// ---------------------------------------------------------------------------

function text(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function integerEnv(value: string | undefined, name: string): number | undefined {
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

function resolveBoundedInteger(
  optionValue: number | undefined,
  optionName: string,
  envValue: string | undefined,
  envName: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (optionValue !== undefined) {
    if (!Number.isInteger(optionValue) || optionValue <= 0) {
      throw new Error(`ocr: ${optionName} must be a positive integer (got "${optionValue}")`);
    }
    return Math.min(Math.max(optionValue, min), max);
  }
  const parsed = integerEnv(envValue, envName) ?? defaultValue;
  return Math.min(Math.max(parsed, min), max);
}

function normalizeBaseUrl(baseUrl: string): string {
  return text(baseUrl)?.replace(/\/+$/u, "") ?? "";
}

// ---------------------------------------------------------------------------
// Profile detection and prompts
// ---------------------------------------------------------------------------

/**
 * Infer the OCR profile from a model id.
 *
 * Only public naming signals are consulted: Nemotron Parse models take the
 * special prompt/flags, everything else gets the generic Markdown prompt.
 * Never hardcodes private hostnames or homelab aliases.
 */
export function detectOcrProfile(model: string): OcrProfile {
  return /nemotron.*parse/i.test(model) ? "nemotron-parse" : "generic-markdown";
}

/** Default transcription prompt for a profile. */
export function defaultPromptForOcrProfile(profile: OcrProfile): string {
  return profile === "nemotron-parse" ? NEMOTRON_PARSE_PROMPT : GENERIC_MARKDOWN_OCR_PROMPT;
}

function parseProfile(raw: string, name: string): OcrProfile {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "nemotron-parse" || normalized === "generic-markdown") {
    return normalized;
  }
  throw new Error(
    `ocr: ${name} must be "nemotron-parse" or "generic-markdown" (got "${raw.trim()}")`,
  );
}

/**
 * Origin identity only: no path, query, userinfo or key can leak through.
 *
 * Three cases matter and all three are handled:
 *   - a real URL → `new URL(...).origin` (credentials are dropped by `origin`);
 *   - a scheme-less `host:port` → `new URL` parses it with the bogus protocol
 *     `localhost:` and an origin of the string `"null"`, so retry with an
 *     implicit `http://`;
 *   - anything unparseable (spaces, stray schemes) → strip credentials,
 *     query, fragment and path; if nothing host-like remains, return
 *     `"[invalid-endpoint]"` so a broken base URL can never leak a credential
 *     or query token (`?token=...`) into logs/health/errors.
 */
export function ocrOriginOf(baseUrl: string): string {
  const candidate = text(baseUrl) ?? "";
  try {
    const url = new URL(candidate);
    if (url.origin !== "null" && (url.protocol === "http:" || url.protocol === "https:")) {
      return url.origin;
    }
  } catch {
    /* not a URL as written */
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(candidate)) {
    try {
      const withScheme = new URL(`http://${candidate.replace(/^\/+/u, "")}`);
      if (withScheme.origin !== "null" && withScheme.hostname) return withScheme.origin;
    } catch {
      /* still not a URL */
    }
  }
  const fallback = candidate
    .replace(/[?#].*$/su, "")
    .replace(/[^/@\s]+@/gu, "")
    .replace(/\/.*$/su, "")
    .trim();
  const hostLike =
    /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(?::\d+)?$/u;
  return hostLike.test(fallback) ? fallback : "[invalid-endpoint]";
}

// ---------------------------------------------------------------------------
// Configuration resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the optional OCR role.
 *
 * Off unless a model is set (`option.model` → `CORTEX_OCR_MODEL`). A model
 * requires a dedicated base URL (`option.baseUrl` → `CORTEX_OCR_BASE_URL`) and
 * never inherits `CORTEX_LLM_BASE_URL` / `CORTEX_LLM_API_KEY`.
 *
 * Pass `option: false` to force OCR off regardless of the environment.
 */
export function resolveOcrConfig(
  env: OcrEnv = process.env,
  option: OcrConfigOption | false = {},
): OcrRoleConfig | undefined {
  if (option === false) return undefined;
  const opts = option;

  const model = pick(opts.model, env.CORTEX_OCR_MODEL);
  if (!model) return undefined;

  const rawBaseUrl = pick(opts.baseUrl, env.CORTEX_OCR_BASE_URL);
  if (!rawBaseUrl) {
    throw new Error("ocr: CORTEX_OCR_BASE_URL is required alongside CORTEX_OCR_MODEL");
  }
  const baseUrl = normalizeBaseUrl(rawBaseUrl);

  const apiKey = pick(opts.apiKey, env.CORTEX_OCR_API_KEY);

  const rawProfile = pick(opts.profile, env.CORTEX_OCR_PROFILE);
  const profile = rawProfile
    ? parseProfile(rawProfile, opts.profile !== undefined ? "option.profile" : "CORTEX_OCR_PROFILE")
    : detectOcrProfile(model);

  const prompt =
    pick(opts.prompt, env.CORTEX_OCR_PROMPT) ?? defaultPromptForOcrProfile(profile);

  const concurrency = resolveBoundedInteger(
    opts.concurrency,
    "option.concurrency",
    env.CORTEX_OCR_CONCURRENCY,
    "CORTEX_OCR_CONCURRENCY",
    DEFAULT_OCR_CONCURRENCY,
    1,
    MAX_OCR_CONCURRENCY,
  );
  const dpi = resolveBoundedInteger(
    opts.dpi,
    "option.dpi",
    env.CORTEX_OCR_DPI,
    "CORTEX_OCR_DPI",
    DEFAULT_OCR_DPI,
    MIN_OCR_DPI,
    MAX_OCR_DPI,
  );
  const maxPages = resolveBoundedInteger(
    opts.maxPages,
    "option.maxPages",
    env.CORTEX_OCR_MAX_PAGES,
    "CORTEX_OCR_MAX_PAGES",
    DEFAULT_OCR_ENDPOINT_MAX_PAGES,
    1,
    MAX_OCR_ENDPOINT_PAGES,
  );
  const timeoutMs = resolveBoundedInteger(
    opts.timeoutMs,
    "option.timeoutMs",
    env.CORTEX_OCR_TIMEOUT_MS,
    "CORTEX_OCR_TIMEOUT_MS",
    DEFAULT_OCR_REQUEST_TIMEOUT_MS,
    MIN_OCR_REQUEST_TIMEOUT_MS,
    MAX_OCR_REQUEST_TIMEOUT_MS,
  );

  return {
    model,
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    endpointLabel: ocrOriginOf(baseUrl),
    profile,
    prompt,
    concurrency,
    dpi,
    maxPages,
    timeoutMs,
  };
}

// ---------------------------------------------------------------------------
// Health-safe capability view
// ---------------------------------------------------------------------------

/**
 * Pure mapping from a resolved (or absent) OCR role to a health-safe status.
 *
 * Never includes URL, `baseUrl`, `endpointLabel`, `apiKey` or `prompt`.
 */
export function ocrCapabilityStatus(
  config?: OcrRoleConfig,
  reason?: OcrUnavailableReason | null,
): OcrCapabilityStatus {
  if (!config) {
    return {
      configured: false,
      model: null,
      profile: null,
      concurrency: 0,
      dpi: DEFAULT_OCR_DPI,
      maxPages: DEFAULT_OCR_ENDPOINT_MAX_PAGES,
      ...(reason ? { reason } : {}),
    };
  }

  if (reason === "ocr_config_error" || reason === "ocr_unavailable") {
    return {
      configured: false,
      model: config.model,
      profile: config.profile,
      concurrency: config.concurrency,
      dpi: config.dpi,
      maxPages: config.maxPages,
      reason,
    };
  }

  return {
    configured: true,
    model: config.model,
    profile: config.profile,
    concurrency: config.concurrency,
    dpi: config.dpi,
    maxPages: config.maxPages,
  };
}
