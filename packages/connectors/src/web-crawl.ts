/**
 * Web Import & Crawler connector.
 *
 * Harvests web pages, sitemaps and same-origin documents into clean Markdown —
 * the Cortex v2 counterpart of the v1 "Web Import" app. Zero extra npm
 * dependencies: pure `fetch`, the shared plugin contract, and the existing
 * `@mocaos/cortex-parsers` HTML/Markdown/Office/PDF parsers.
 *
 * - `seedUrls` may be configured as a CSV string (UI form) or a string array
 *   (API); the same holds for `includePrefixes` / `excludePrefixes`.
 * - `sitemapUrl` accepts a `<urlset>` or a `<sitemapindex>`; nested sitemap
 *   indexes are followed up to `MAX_SITEMAP_DEPTH` (5) levels, bounded.
 * - `fetchDelta()` crawls breadth-first from the seeds and the sitemap, staying
 *   on the configured seed origins plus `includePrefixes`, minus
 *   `excludePrefixes`, bounded by `maxDepth` and `maxPages`.
 * - The identity of a page is its normalized URL, so `externalId ===
 *   sourceUri` and the engine can retract one page with an exact-URI forget.
 * - Previously tracked pages that vanish upstream (`404`/`410`) or fall outside
 *   the active crawl set are emitted as `delete` events. A transient upstream
 *   failure (5xx / network / timeout) marks the crawl incomplete and suppresses
 *   the out-of-scope sweep, so unreachable children are never mistaken for
 *   vanished pages — explicit `404`/`410` retractions still go through.
 * - Conditional requests (`ETag` / `Last-Modified`) make a re-crawl cheap; the
 *   per-URL validators live in the opaque `cursor.cursor` payload.
 * - A strict SSRF guard rejects `file:`, `ftp:` and loopback/RFC1918/link-local
 *   /IPv4-mapped-IPv6 targets unless `allowPrivate` is explicitly enabled
 *   (needed for intranet wikis). Redirect hops are re-validated one by one.
 */

import { CortexError, sha256Hex } from "@mocaos/cortex-core";
import { htmlToMarkdown, parseDocument } from "@mocaos/cortex-parsers";

import { assertNoConfigSecrets, scrubConnectorSecrets } from "./store.ts";
import type {
  ConnectorDeltaEvent,
  ConnectorDocument,
  ConnectorFieldSpec,
  ConnectorPlugin,
  ConnectorSyncCursor,
  ConnectorVerifyResult,
} from "./types.ts";

/** Default crawl depth (seed pages + their direct links). */
export const DEFAULT_WEB_CRAWL_MAX_DEPTH = 1;

/** Absolute crawl-depth ceiling accepted from configuration. */
export const MAX_WEB_CRAWL_MAX_DEPTH = 3;

/** Default number of pages fetched per sync. */
export const DEFAULT_WEB_CRAWL_MAX_PAGES = 50;

/** Absolute page-budget ceiling accepted from configuration. */
export const MAX_WEB_CRAWL_MAX_PAGES = 500;

/** Hard ceiling on discovered URLs held in one crawl frontier. */
export const MAX_WEB_CRAWL_DISCOVERED_URLS = 5_000;

const DEFAULT_TIMEOUT_MS = 20_000;

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

const DEFAULT_USER_AGENT = "CortexWebCrawl/2.0 (+https://cortex.eco)";

const DEFAULT_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,text/markdown;q=0.8,text/plain;q=0.7,*/*;q=0.5";

const MAX_REDIRECTS = 5;

/** Hard ceiling on sitemap-index recursion (`<sitemapindex>` → sitemap → …). */
const MAX_SITEMAP_DOCUMENTS = 20;

/** Maximum nesting depth of `<sitemapindex>` documents followed per sync. */
const MAX_SITEMAP_DEPTH = 5;

/** Redirect statuses followed manually so every hop can be SSRF-checked. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface WebCrawlConfig {
  /** Seed pages; a CSV string from the UI form is accepted too. */
  seedUrls: string[];
  sitemapUrl?: string;
  /** Crawl depth from the seeds; 0 = seeds only. Default 1, max 3. */
  maxDepth?: number;
  /** Page budget per sync. Default 50, max 500. */
  maxPages?: number;
  /** URL prefixes allowed beyond the seed origins. */
  includePrefixes?: string[];
  /** URL prefixes never crawled; wins over `includePrefixes`. */
  excludePrefixes?: string[];
  /** Allow loopback / RFC1918 / link-local targets (intranet installs). */
  allowPrivate?: boolean;
  /** Override the crawler User-Agent. */
  userAgent?: string;
}

/** Normalized, fully validated crawl configuration. */
export interface ParsedWebCrawlConfig {
  seedUrls: string[];
  sitemapUrl?: string;
  maxDepth: number;
  maxPages: number;
  includePrefixes: string[];
  excludePrefixes: string[];
  allowPrivate: boolean;
  userAgent: string;
}

/** One `<loc>` (and optional `<lastmod>`) parsed from a sitemap. */
export interface WebCrawlSitemapEntry {
  url: string;
  lastmod?: number;
  /** True when the entry points at another sitemap (`<sitemapindex>`). */
  nested?: boolean;
}

/** Per-URL HTTP validators remembered between syncs. */
export interface WebCrawlPageState {
  etag?: string;
  lastModified?: string;
}

/** Opaque cursor payload owned by this plugin. */
export interface WebCrawlCursorState {
  v: 1;
  pages: Record<string, WebCrawlPageState>;
}

const CONFIG_SCHEMA: readonly ConnectorFieldSpec[] = [
  {
    key: "seedUrls",
    label: "Seed URLs",
    type: "csv",
    required: true,
    placeholder: "https://docs.example.org/, https://wiki.example.org/start",
    description:
      "Comma-separated start pages. The crawl stays on their origins (intranet / private targets need allowPrivate).",
  },
  {
    key: "sitemapUrl",
    label: "Sitemap URL",
    type: "url",
    placeholder: "https://docs.example.org/sitemap.xml",
    description:
      "Optional sitemap.xml (urlset or sitemapindex) whose pages are imported at depth 0.",
  },
  {
    key: "maxDepth",
    label: "Maximum crawl depth",
    type: "number",
    defaultValue: DEFAULT_WEB_CRAWL_MAX_DEPTH,
    placeholder: "1",
    description: "0 = seeds only, 1 = seeds plus their links, up to 3.",
  },
  {
    key: "maxPages",
    label: "Maximum pages per sync",
    type: "number",
    defaultValue: DEFAULT_WEB_CRAWL_MAX_PAGES,
    placeholder: "50",
    description: "Upper bound on pages fetched per sync (max 500).",
  },
  {
    key: "includePrefixes",
    label: "Include URL prefixes",
    type: "csv",
    placeholder: "https://docs.example.org/handbook/",
    description:
      "Optional comma-separated URL prefixes crawled outside the seed origins.",
  },
  {
    key: "excludePrefixes",
    label: "Exclude URL prefixes",
    type: "csv",
    placeholder: "https://docs.example.org/changelog/",
    description:
      "Optional comma-separated URL prefixes that are never crawled; wins over includes.",
  },
  {
    key: "bearerToken",
    label: "Bearer token",
    type: "secret",
    description:
      "Optional bearer token for a protected intranet. Encrypted at rest (AES-256-GCM).",
  },
];

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

function aborted(): CortexError {
  return new CortexError("aborted", "Sync aborted");
}

function stripCode(message: string): string {
  return message.replace(/^[a-z_]+:\s*/i, "");
}

// ---------------------------------------------------------------------------
// Config parsing
// ---------------------------------------------------------------------------

/**
 * Parse a CSV / textarea / array list from a UI form or API payload.
 *
 * Accepts `["a", "b"]`, `"a, b"`, newline-separated text and a single string.
 * Empty entries are dropped and duplicates removed (order preserved).
 */
export function parseWebCrawlList(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  const entries = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[,\n]/)
      : [value];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string" && typeof entry !== "number") {
      throw invalid(`${label} must be a list of strings`);
    }
    const text = String(entry).trim();
    if (text.length === 0 || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function parseBoolean(value: unknown, label: string, fallback: boolean): boolean {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(text)) return true;
    if (["false", "0", "no", "off"].includes(text)) return false;
  }
  throw invalid(`${label} must be true or false`);
}

function parseBoundedInteger(
  value: unknown,
  label: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw invalid(`${label} must be an integer`);
  }
  if (parsed < min) throw invalid(`${label} must be at least ${min}`);
  return Math.min(parsed, max);
}

// ---------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------

function unbracket(hostname: string): string {
  const text = String(hostname ?? "").trim();
  return text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text;
}

function parseIpv6Groups(host: string): number[] | undefined {
  let text = host;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const octets = (dotted[1] as string).split(".").map(Number);
    if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
      return undefined;
    }
    const high = (((octets[0] as number) << 8) | (octets[1] as number)).toString(16);
    const low = (((octets[2] as number) << 8) | (octets[3] as number)).toString(16);
    text = `${text.slice(0, dotted.index)}${high}:${low}`;
  }
  const parts = text.split("::");
  if (parts.length > 2) return undefined;
  const parsePart = (chunk: string): number[] | undefined => {
    if (chunk.length === 0) return [];
    const groups: number[] = [];
    for (const piece of chunk.split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(piece)) return undefined;
      groups.push(Number.parseInt(piece, 16));
    }
    return groups;
  };
  const head = parsePart(parts[0] ?? "");
  const tail = parts.length === 2 ? parsePart(parts[1] ?? "") : [];
  if (head === undefined || tail === undefined) return undefined;
  if (parts.length === 1) return head.length === 8 ? head : undefined;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return undefined;
  return [...head, ...Array.from({ length: fill }, () => 0), ...tail];
}

function ipv4IsPrivate(octets: readonly number[]): boolean {
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0/24, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function ipv6IsPrivate(groups: readonly number[]): boolean {
  const g = groups as number[];
  if (g.every((value) => value === 0)) return true; // ::
  const first = g[0] as number;
  if ((first & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if ((first & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  const mapped =
    g.slice(0, 5).every((value) => value === 0) && g[5] === 0xffff;
  if (mapped) {
    return ipv4IsPrivate([
      (g[6] as number) >> 8,
      (g[6] as number) & 0xff,
      (g[7] as number) >> 8,
      (g[7] as number) & 0xff,
    ]);
  }
  // IPv4-compatible ::a.b.c.d (deprecated, but still routable on some stacks).
  if (g.slice(0, 6).every((value) => value === 0)) {
    return ipv4IsPrivate([
      (g[6] as number) >> 8,
      (g[6] as number) & 0xff,
      (g[7] as number) >> 8,
      (g[7] as number) & 0xff,
    ]);
  }
  return false;
}

/**
 * True for loopback, RFC1918, CGNAT, link-local, multicast, unique-local IPv6,
 * IPv4-mapped private IPv6 and single-label intranet hostnames.
 *
 * WHATWG `URL` already normalizes decimal / hex / octal IPv4 spellings
 * (`http://0x7f.1/` → `127.0.0.1`), so a normalized hostname is checked here.
 */
export function isPrivateCrawlHost(hostname: string): boolean {
  const host = unbracket(hostname).toLowerCase().replace(/\.$/, "");
  if (host.length === 0) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) {
    return true;
  }
  if (host.includes(":")) {
    const groups = parseIpv6Groups(host);
    if (groups === undefined) return true; // unparseable IPv6 literal: fail closed
    return ipv6IsPrivate(groups);
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return ipv4IsPrivate(host.split(".").map(Number));
  }
  if (/^\d+$/.test(host)) return true; // decimal IPv4 literal
  if (!host.includes(".")) return true; // single-label intranet host
  return false;
}

/**
 * Validate one crawl target: http(s) only, public host unless `allowPrivate`.
 *
 * Returns the parsed absolute URL string. Throws `invalid_request` with a
 * plain-language message (safe to show in the operator UI).
 */
export function assertCrawlUrlAllowed(raw: string, allowPrivate = false): string {
  const trimmed = String(raw ?? "").trim();
  if (trimmed.length === 0) throw invalid("a URL is required");
  const candidate = trimmed.startsWith("//")
    ? `https:${trimmed}`
    : /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw invalid(`"${trimmed}" is not a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid(`"${trimmed}" must use http:// or https://`);
  }
  if (!allowPrivate && isPrivateCrawlHost(url.hostname)) {
    throw invalid(
      `"${url.host}" is a loopback, private or link-local address ` +
        "(enable allowPrivate to crawl an intranet)",
    );
  }
  return url.toString();
}

/**
 * Canonical page identity: fragment removed, default port dropped (by `URL`),
 * host lowercased, trailing slash stripped from non-root paths.
 */
export function normalizeCrawlUrl(raw: string): string {
  const url = new URL(String(raw ?? "").trim());
  url.hash = "";
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString();
}

// ---------------------------------------------------------------------------
// Sitemap + link extraction
// ---------------------------------------------------------------------------

function decodeXmlEntities(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&");
}

function resolveAgainst(value: string, base: string | undefined): string | undefined {
  const text = decodeXmlEntities(value).trim();
  if (text.length === 0) return undefined;
  try {
    return base !== undefined ? new URL(text, base).toString() : new URL(text).toString();
  } catch {
    return undefined;
  }
}

/**
 * Parse a sitemap `<urlset>` or `<sitemapindex>` into entries.
 *
 * `nested: true` marks child sitemaps of an index, which the crawl fetches
 * (bounded) before treating their `<loc>`s as pages.
 */
export function parseCrawlSitemap(xml: string, baseUrl?: string): WebCrawlSitemapEntry[] {
  const text = String(xml ?? "");
  if (text.trim().length === 0) return [];
  const entries: WebCrawlSitemapEntry[] = [];

  if (/<sitemapindex\b/i.test(text)) {
    for (const match of text.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc\s*>/gi)) {
      const url = resolveAgainst(match[1] ?? "", baseUrl);
      if (url !== undefined) entries.push({ url, nested: true });
    }
    return entries;
  }

  const blocks = [...text.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url\s*>/gi)];
  if (blocks.length > 0) {
    for (const block of blocks) {
      const body = block[1] ?? "";
      const loc = /<loc\b[^>]*>([\s\S]*?)<\/loc\s*>/i.exec(body);
      if (!loc) continue;
      const url = resolveAgainst(loc[1] ?? "", baseUrl);
      if (url === undefined) continue;
      const entry: WebCrawlSitemapEntry = { url };
      const lastmod = /<lastmod\b[^>]*>([\s\S]*?)<\/lastmod\s*>/i.exec(body);
      if (lastmod) {
        const parsed = parseWebCrawlDate(decodeXmlEntities(lastmod[1] ?? ""));
        if (parsed !== undefined) entry.lastmod = parsed;
      }
      entries.push(entry);
    }
    return entries;
  }

  for (const match of text.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc\s*>/gi)) {
    const url = resolveAgainst(match[1] ?? "", baseUrl);
    if (url !== undefined) entries.push({ url });
  }
  return entries;
}

const HREF_RE = /<(?:a|area)\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+))/gi;

/**
 * Extract absolute, normalized http(s) links from an HTML page.
 *
 * Relative links resolve against `baseUrl`; `mailto:`, `tel:`, `javascript:`,
 * `data:`, fragments and non-HTTP schemes are dropped.
 */
export function extractCrawlLinks(html: string, baseUrl?: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of String(html ?? "").matchAll(HREF_RE)) {
    const href = decodeXmlEntities(match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (href.length === 0 || href.startsWith("#")) continue;
    if (/^(?:mailto|tel|javascript|data|blob):/i.test(href)) continue;
    let resolved: URL;
    try {
      resolved = baseUrl !== undefined ? new URL(href, baseUrl) : new URL(href);
    } catch {
      continue;
    }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") continue;
    let normalized: string;
    try {
      normalized = normalizeCrawlUrl(resolved.toString());
    } catch {
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Date + cursor state helpers
// ---------------------------------------------------------------------------

/** Parse an HTTP/ISO date into epoch milliseconds (UTC-stable). */
export function parseWebCrawlDate(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const parsed = Date.parse(value.trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Tolerant parse of the opaque crawl state (`cursor.cursor`). */
export function parseWebCrawlCursorState(raw: string | undefined): WebCrawlCursorState {
  const empty: WebCrawlCursorState = { v: 1, pages: {} };
  if (typeof raw !== "string" || raw.trim().length === 0) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return empty;
  }
  if (parsed === null || typeof parsed !== "object") return empty;
  const pages = (parsed as { pages?: unknown }).pages;
  if (pages === null || typeof pages !== "object" || Array.isArray(pages)) return empty;
  const state: WebCrawlCursorState = { v: 1, pages: {} };
  for (const [url, info] of Object.entries(pages as Record<string, unknown>)) {
    if (info === null || typeof info !== "object") continue;
    const record = info as { etag?: unknown; lastModified?: unknown };
    const page: WebCrawlPageState = {};
    if (typeof record.etag === "string" && record.etag.length > 0) page.etag = record.etag;
    if (typeof record.lastModified === "string" && record.lastModified.length > 0) {
      page.lastModified = record.lastModified;
    }
    if (page.etag !== undefined || page.lastModified !== undefined) state.pages[url] = page;
  }
  return state;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * Parse + validate a `WebCrawlConfig` (CSV strings accepted) into the shape the
 * crawler uses. Throws `invalid_request` for anything unusable.
 */
export function parseWebCrawlConfig(config: WebCrawlConfig): ParsedWebCrawlConfig {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw invalid("config must be an object");
  }
  const record = config as unknown as Record<string, unknown>;
  assertNoConfigSecrets(record);
  const embeddedToken = record.bearerToken;
  if (typeof embeddedToken === "string" && embeddedToken.trim().length > 0) {
    throw invalid("bearerToken must be supplied in secrets, not config");
  }

  const allowPrivate = parseBoolean(record.allowPrivate, "allowPrivate", false);
  const rawSeeds = parseWebCrawlList(record.seedUrls, "seedUrls");
  const rawSitemap =
    typeof record.sitemapUrl === "string" && record.sitemapUrl.trim().length > 0
      ? record.sitemapUrl.trim()
      : undefined;
  if (rawSeeds.length === 0 && rawSitemap === undefined) {
    throw invalid("seedUrls is required (or provide a sitemapUrl)");
  }

  const seeds: string[] = [];
  for (const seed of rawSeeds) {
    const normalized = normalizeCrawlUrl(assertCrawlUrlAllowed(seed, allowPrivate));
    if (!seeds.includes(normalized)) seeds.push(normalized);
  }

  let sitemapUrl: string | undefined;
  if (rawSitemap !== undefined) {
    sitemapUrl = normalizeCrawlUrl(assertCrawlUrlAllowed(rawSitemap, allowPrivate));
  }

  const userAgentRaw = typeof record.userAgent === "string" ? record.userAgent.trim() : "";
  const userAgent = userAgentRaw.length > 0 ? userAgentRaw.slice(0, 300) : DEFAULT_USER_AGENT;

  return {
    seedUrls: seeds,
    ...(sitemapUrl !== undefined ? { sitemapUrl } : {}),
    maxDepth: parseBoundedInteger(
      record.maxDepth,
      "maxDepth",
      DEFAULT_WEB_CRAWL_MAX_DEPTH,
      0,
      MAX_WEB_CRAWL_MAX_DEPTH,
    ),
    maxPages: parseBoundedInteger(
      record.maxPages,
      "maxPages",
      DEFAULT_WEB_CRAWL_MAX_PAGES,
      1,
      MAX_WEB_CRAWL_MAX_PAGES,
    ),
    includePrefixes: parseWebCrawlList(record.includePrefixes, "includePrefixes"),
    excludePrefixes: parseWebCrawlList(record.excludePrefixes, "excludePrefixes"),
    allowPrivate,
    userAgent,
  };
}

function validateWebCrawlConfig(config: WebCrawlConfig): void {
  parseWebCrawlConfig(config);
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

type FetchImpl = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

interface CrawlContext {
  fetchImpl: FetchImpl;
  timeoutMs: number;
  maxBytes: number;
}

interface CrawlRequestOptions {
  allowPrivate: boolean;
  headers: Record<string, string>;
  signal?: AbortSignal;
  method?: "GET" | "HEAD";
  secrets?: Record<string, string>;
}

interface CrawlResponse {
  status: number;
  /** Final URL after the (manually followed) redirect chain. */
  url: string;
  contentType: string;
  etag?: string;
  lastModified?: string;
  bytes: Uint8Array;
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

/**
 * One request with a per-request timeout, abort linking and manual redirects.
 *
 * Redirects are followed by hand so every hop passes `assertCrawlUrlAllowed`,
 * which closes the "public URL redirects to 127.0.0.1" SSRF hole.
 */
async function requestPage(
  context: CrawlContext,
  url: string,
  options: CrawlRequestOptions,
): Promise<CrawlResponse> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (options.signal?.aborted) throw aborted();
    const controller = new AbortController();
    const forwardAbort = (): void => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener("abort", forwardAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), context.timeoutMs);
    try {
      const response = await context.fetchImpl(current, {
        method: options.method ?? "GET",
        headers: { ...options.headers },
        redirect: "manual",
        signal: controller.signal,
      });

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        if (response.body) await response.body.cancel().catch(() => {});
        if (location === null || location.trim().length === 0) {
          return {
            status: response.status,
            url: current,
            contentType: response.headers.get("content-type") ?? "",
            bytes: new Uint8Array(0),
          };
        }
        let next: string;
        try {
          next = new URL(location, current).toString();
        } catch {
          throw invalid(`Web import: invalid redirect from ${current}`);
        }
        current = assertCrawlUrlAllowed(next, options.allowPrivate);
        continue;
      }

      const raw = new Uint8Array(await response.arrayBuffer());
      const bytes = raw.byteLength > context.maxBytes ? raw.subarray(0, context.maxBytes) : raw;
      const result: CrawlResponse = {
        status: response.status,
        url: current,
        contentType: response.headers.get("content-type") ?? "",
        bytes,
      };
      const etag = response.headers.get("etag");
      const lastModified = response.headers.get("last-modified");
      if (etag !== null && etag.length > 0) result.etag = etag;
      if (lastModified !== null && lastModified.length > 0) result.lastModified = lastModified;
      return result;
    } catch (error) {
      if (options.signal?.aborted) throw aborted();
      if (error instanceof CortexError) throw error;
      const raw = error instanceof Error ? error.message : String(error);
      throw new CortexError(
        "connector_sync_failed",
        `Web import request to ${current} failed: ${scrubConnectorSecrets(raw, options.secrets)}`,
      );
    } finally {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener("abort", forwardAbort);
    }
  }
  throw new CortexError(
    "connector_sync_failed",
    `Web import: ${url} redirected more than ${MAX_REDIRECTS} times`,
  );
}

function requestHeaders(
  parsed: ParsedWebCrawlConfig,
  state: WebCrawlCursorState,
  url: string,
  token: string,
  conditional: boolean,
  accept = DEFAULT_ACCEPT,
): Record<string, string> {
  const headers: Record<string, string> = {
    "user-agent": parsed.userAgent,
    accept,
  };
  if (token.length > 0) headers.authorization = `Bearer ${token}`;
  if (!conditional) return headers;
  const prior = state.pages[url];
  if (prior?.etag !== undefined) headers["if-none-match"] = prior.etag;
  if (prior?.lastModified !== undefined) headers["if-modified-since"] = prior.lastModified;
  return headers;
}

// ---------------------------------------------------------------------------
// Page extraction
// ---------------------------------------------------------------------------

type CrawlPageKind = "html" | "markdown" | "text" | "document" | "unsupported";

function looksLikeHtml(bytes: Uint8Array): boolean {
  const head = decodeUtf8(bytes.subarray(0, 512)).trim().toLowerCase();
  return /^(?:<!doctype\s+html|<html|<head|<body)/.test(head);
}

function extensionOf(pathname: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(pathname);
  return match ? (match[1] as string).toLowerCase() : "";
}

function classifyPage(contentType: string, pathname: string, bytes: Uint8Array): CrawlPageKind {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (mime === "text/markdown" || mime === "text/x-markdown") return "markdown";
  if (
    mime === "application/pdf" ||
    mime === "application/epub+zip" ||
    mime === "text/csv" ||
    mime === "text/tab-separated-values" ||
    mime === "application/xml" ||
    mime === "text/xml" ||
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  ) {
    return "document";
  }
  if (
    mime.startsWith("image/") ||
    mime.startsWith("audio/") ||
    mime.startsWith("video/") ||
    mime === "text/css" ||
    mime.includes("javascript") ||
    mime === "application/json" ||
    mime === "application/zip" ||
    mime === "application/octet-stream"
  ) {
    if (mime === "application/octet-stream") {
      const ext = extensionOf(pathname);
      if (["pdf", "docx", "pptx", "xlsx", "epub", "csv", "tsv", "xml"].includes(ext)) return "document";
    }
    return "unsupported";
  }
  if (mime.startsWith("text/")) return "text";

  const ext = extensionOf(pathname);
  switch (ext) {
    case "html":
    case "htm":
    case "xhtml":
      return "html";
    case "md":
    case "markdown":
    case "mdx":
      return "markdown";
    case "txt":
    case "text":
    case "log":
      return "text";
    case "pdf":
    case "docx":
    case "pptx":
    case "xlsx":
    case "epub":
    case "csv":
    case "tsv":
    case "xml":
      return "document";
    default:
      break;
  }
  if (looksLikeHtml(bytes)) return "html";
  return "unsupported";
}

function titleFromText(text: string, fallbackUrl: string): string {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const heading = /^#{1,6}\s+(.+)$/.exec(trimmed);
    const candidate = heading ? (heading[1] as string).trim() : trimmed;
    return candidate.length > 120 ? `${candidate.slice(0, 117)}…` : candidate;
  }
  try {
    const url = new URL(fallbackUrl);
    const base = url.pathname.split("/").filter((part) => part.length > 0).pop();
    return base ?? url.host;
  } catch {
    return fallbackUrl;
  }
}

/**
 * Compose the stored Markdown: title heading (when the page has none),
 * a `Source:` provenance line, then the converted body.
 */
export function composeWebCrawlMarkdown(title: string, markdown: string, url: string): string {
  const body = markdown.trim();
  const blocks: string[] = [];
  if (!/^#{1,6}\s/.test(body)) blocks.push(`# ${title}`);
  blocks.push(`Source: ${url}`);
  if (body.length > 0) blocks.push(body);
  return blocks.join("\n\n");
}

interface ExtractedPage {
  title: string;
  markdown: string;
  kind: CrawlPageKind;
}

async function extractPage(
  kind: CrawlPageKind,
  response: CrawlResponse,
  url: string,
): Promise<ExtractedPage | undefined> {
  if (kind === "unsupported") return undefined;
  const text = decodeUtf8(response.bytes);
  if (kind === "html") {
    const parsed = htmlToMarkdown(text);
    const markdown = parsed.markdown.trim();
    if (markdown.length === 0 || markdown === "# Untitled HTML document") return undefined;
    return { title: parsed.title, markdown, kind };
  }
  if (kind === "markdown" || kind === "text") {
    const body = text.replace(/^\uFEFF/, "").trim();
    if (body.length === 0) return undefined;
    return { title: titleFromText(body, url), markdown: body, kind };
  }
  const pathname = new URL(url).pathname;
  const filename = pathname.split("/").filter((part) => part.length > 0).pop() ?? "index";
  let parsed: Awaited<ReturnType<typeof parseDocument>>;
  try {
    parsed = await parseDocument(response.bytes, filename);
  } catch {
    return undefined;
  }
  const markdown = parsed.markdown.trim();
  if (markdown.length === 0) return undefined;
  return { title: parsed.title, markdown, kind };
}

// ---------------------------------------------------------------------------
// Sitemap fetching
// ---------------------------------------------------------------------------

async function collectSitemapEntries(
  context: CrawlContext,
  parsed: ParsedWebCrawlConfig,
  url: string,
  signal: AbortSignal,
  secrets: Record<string, string>,
  depth: number,
): Promise<WebCrawlSitemapEntry[]> {
  if (depth > MAX_SITEMAP_DEPTH) return [];
  const response = await requestPage(context, url, {
    allowPrivate: parsed.allowPrivate,
    headers: {
      "user-agent": parsed.userAgent,
      accept: "application/xml,text/xml,*/*;q=0.5",
      ...(typeof secrets.bearerToken === "string" && secrets.bearerToken.length > 0
        ? { authorization: `Bearer ${secrets.bearerToken}` }
        : {}),
    },
    signal,
    secrets,
  });
  if (response.status >= 400) {
    throw new CortexError(
      "connector_sync_failed",
      `Web import: sitemap ${url} returned HTTP ${response.status}`,
    );
  }
  const children = parseCrawlSitemap(decodeUtf8(response.bytes), response.url);
  const out: WebCrawlSitemapEntry[] = [];
  let nested = 0;
  for (const entry of children) {
    if (signal.aborted) throw aborted();
    if (entry.nested === true) {
      if (nested >= MAX_SITEMAP_DOCUMENTS) continue;
      nested += 1;
      let childUrl: string;
      try {
        childUrl = assertCrawlUrlAllowed(entry.url, parsed.allowPrivate);
      } catch {
        continue;
      }
      out.push(...(await collectSitemapEntries(context, parsed, childUrl, signal, secrets, depth + 1)));
      continue;
    }
    out.push(entry);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Crawl
// ---------------------------------------------------------------------------

interface CrawlQueueItem {
  url: string;
  depth: number;
  critical: boolean;
}

function matchesAnyPrefix(url: string, prefixes: readonly string[]): boolean {
  if (prefixes.length === 0) return false;
  const withoutScheme = url.replace(/^https?:\/\//, "");
  return prefixes.some(
    (prefix) =>
      url.startsWith(prefix) || withoutScheme.startsWith(prefix) || withoutScheme.startsWith(prefix.replace(/^https?:\/\//, "")),
  );
}

function originOf(url: string): string {
  return new URL(url).origin;
}

async function* fetchWebCrawlDelta(
  context: CrawlContext,
  config: WebCrawlConfig,
  secrets: Record<string, string>,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal,
): AsyncIterable<ConnectorDeltaEvent> {
  const parsed = parseWebCrawlConfig(config);
  const token = typeof secrets.bearerToken === "string" ? secrets.bearerToken.trim() : "";
  const state = parseWebCrawlCursorState(cursor.cursor);
  const tracked = Object.keys(cursor.itemHashes);

  const seedOrigins = new Set<string>();
  for (const seed of parsed.seedUrls) seedOrigins.add(originOf(seed));
  if (parsed.sitemapUrl !== undefined) seedOrigins.add(originOf(parsed.sitemapUrl));

  const queue: CrawlQueueItem[] = [];
  /** Every URL in this run's active crawl set (deletion sweep reference). */
  const seen = new Set<string>();
  /** URLs confirmed gone upstream (404/410). */
  const gone = new Set<string>();
  const lastmods = new Map<string, number>();
  let truncated = false;
  /**
   * A page (and therefore its unvisited children) could not be read this run
   * because of a transient error (5xx, network, timeout). The active crawl set
   * is then unknowable, so the out-of-scope deletion sweep must be suppressed.
   */
  let incomplete = false;
  let fetches = 0;

  const enqueue = (
    raw: string,
    depth: number,
    discovery: "seed" | "sitemap" | "link",
  ): string | undefined => {
    let normalized: string;
    try {
      normalized = normalizeCrawlUrl(assertCrawlUrlAllowed(raw, parsed.allowPrivate));
    } catch (error) {
      if (discovery === "seed") throw error;
      return undefined;
    }
    if (seen.has(normalized)) return undefined;
    if (discovery !== "seed") {
      if (matchesAnyPrefix(normalized, parsed.excludePrefixes)) return undefined;
      if (
        discovery === "link" &&
        !matchesAnyPrefix(normalized, parsed.includePrefixes) &&
        !seedOrigins.has(originOf(normalized))
      ) {
        return undefined;
      }
    }
    if (seen.size >= MAX_WEB_CRAWL_DISCOVERED_URLS) return undefined;
    seen.add(normalized);
    queue.push({ url: normalized, depth, critical: discovery === "seed" });
    return normalized;
  };

  if (parsed.sitemapUrl !== undefined) {
    const entries = await collectSitemapEntries(
      context,
      parsed,
      parsed.sitemapUrl,
      signal,
      secrets,
      0,
    );
    for (const entry of entries) {
      const normalized = enqueue(entry.url, 0, "sitemap");
      if (normalized !== undefined && entry.lastmod !== undefined) {
        lastmods.set(normalized, entry.lastmod);
      }
    }
  }
  for (const seed of parsed.seedUrls) enqueue(seed, 0, "seed");

  let head = 0;
  while (head < queue.length) {
    if (signal.aborted) throw aborted();
    if (fetches >= parsed.maxPages) {
      truncated = true;
      break;
    }
    const item = queue[head] as CrawlQueueItem;
    head += 1;
    if (gone.has(item.url)) continue;
    fetches += 1;

    let response: CrawlResponse;
    try {
      // A page that can yield links needs its body: conditional validators are
      // only sent for leaves, otherwise a 304 would hide newly added links.
      const conditional = item.depth >= parsed.maxDepth;
      response = await requestPage(context, item.url, {
        allowPrivate: parsed.allowPrivate,
        headers: requestHeaders(parsed, state, item.url, token, conditional),
        signal,
        secrets,
      });
    } catch (error) {
      if (signal.aborted || (error instanceof CortexError && error.code === "aborted")) {
        throw aborted();
      }
      if (item.critical) throw error;
      // Transient network/timeout failure: its child links were never
      // discovered, so the crawl cannot claim those pages are out of scope.
      incomplete = true;
      continue;
    }

    if (response.status === 304) {
      // Not modified: keep the tracked hash and the evidence untouched.
      continue;
    }
    if (response.status === 404 || response.status === 410) {
      gone.add(item.url);
      continue;
    }
    if (response.status >= 400) {
      // Upstream hiccup (5xx / rate limit / auth blip): keep whatever is
      // already tracked for this page AND stop trusting the crawl's shape —
      // the unreachable children of this page are not "out of scope".
      incomplete = true;
      continue;
    }

    const canonicalUrl = item.url;
    const pathname = new URL(canonicalUrl).pathname;
    const kind = classifyPage(response.contentType, pathname, response.bytes);

    let extracted: ExtractedPage | undefined;
    try {
      extracted = await extractPage(kind, response, canonicalUrl);
    } catch {
      extracted = undefined;
    }

    if (extracted !== undefined) {
      const markdown = composeWebCrawlMarkdown(extracted.title, extracted.markdown, canonicalUrl);
      const contentHash = sha256Hex(
        JSON.stringify(["web-crawl-v1", canonicalUrl, extracted.title, extracted.markdown]),
      );
      const doc: ConnectorDocument = {
        externalId: canonicalUrl,
        sourceUri: canonicalUrl,
        title: extracted.title,
        content: markdown,
        contentHash,
        metadata: {
          url: canonicalUrl,
          finalUrl: response.url,
          siteHost: new URL(canonicalUrl).host,
          contentType: response.contentType.split(";")[0]?.trim().toLowerCase() || null,
          pageKind: extracted.kind,
          statusCode: response.status,
          depth: item.depth,
          etag: response.etag ?? null,
          lastModified: response.lastModified ?? null,
        },
      };
      const validAt =
        parseWebCrawlDate(response.lastModified) ?? lastmods.get(canonicalUrl);
      if (validAt !== undefined) doc.validAt = validAt;
      state.pages[canonicalUrl] = {
        ...(response.etag !== undefined ? { etag: response.etag } : {}),
        ...(response.lastModified !== undefined ? { lastModified: response.lastModified } : {}),
      };
      yield { kind: "upsert", doc };
    } else if (response.etag !== undefined || response.lastModified !== undefined) {
      // Unsupported but reachable: remember validators without indexing it.
      state.pages[canonicalUrl] = {
        ...(response.etag !== undefined ? { etag: response.etag } : {}),
        ...(response.lastModified !== undefined ? { lastModified: response.lastModified } : {}),
      };
    }

    if (kind === "html" && item.depth < parsed.maxDepth) {
      for (const link of extractCrawlLinks(decodeUtf8(response.bytes), canonicalUrl)) {
        enqueue(link, item.depth + 1, "link");
      }
    }
  }

  if (truncated || incomplete) {
    yield {
      kind: "sweep",
      sweepStatus: "partial",
      truncated: true,
      enumerationComplete: false,
      partialSweep: true,
      uncertaintyReason: truncated ? "max_pages" : "incomplete_crawl",
    };
  }

  // Reconciliation: retract pages that vanished (404/410) or — only after a
  // COMPLETE crawl — pages that are no longer part of the active crawl set.
  // A crawl cut short by `maxPages` or by a transient upstream failure never
  // deletes merely unreached pages; explicit 404/410 retractions always apply.
  for (const externalId of tracked) {
    if (signal.aborted) throw aborted();
    const vanished = gone.has(externalId);
    if (!vanished && (truncated || incomplete || seen.has(externalId))) continue;
    delete state.pages[externalId];
    yield { kind: "delete", externalId, sourceUri: externalId };
  }

  const pages: Record<string, WebCrawlPageState> = {};
  for (const [url, info] of Object.entries(state.pages)) {
    if (seen.has(url) && !gone.has(url)) pages[url] = info;
  }
  cursor.cursor = JSON.stringify({ v: 1, pages } satisfies WebCrawlCursorState);
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

function statusMessage(status: number, target: string, hasToken: boolean): string {
  if (status === 401) {
    return `Web import: ${target} rejected the request (HTTP 401).${
      hasToken ? " Check the bearer token." : " A bearer token may be required."
    }`;
  }
  if (status === 403) {
    return `Web import: ${target} denied access (HTTP 403).${
      hasToken ? " The bearer token lacks permission." : " A bearer token may be required."
    }`;
  }
  if (status === 404) return `Web import: ${target} was not found (HTTP 404).`;
  return `Web import: ${target} returned HTTP ${status}.`;
}

/**
 * Build the Web Import & Crawler plugin.
 *
 * `fetchImpl`, `timeoutMs` and `maxBytes` are injectable so hermetic tests can
 * point the crawler at local mock sites and keep timeouts short.
 */
export function createWebCrawlPlugin(
  options: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    maxBytes?: number;
  } = {},
): ConnectorPlugin<WebCrawlConfig> {
  const fetchImpl: FetchImpl =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const context: CrawlContext = {
    fetchImpl,
    timeoutMs:
      typeof options.timeoutMs === "number" && options.timeoutMs > 0
        ? Math.round(options.timeoutMs)
        : DEFAULT_TIMEOUT_MS,
    maxBytes:
      typeof options.maxBytes === "number" && options.maxBytes > 0
        ? Math.round(options.maxBytes)
        : DEFAULT_MAX_BYTES,
  };

  return {
    id: "web-crawl",
    label: "Web Import & Crawler",
    description:
      "Harvest web pages, sitemaps and same-origin documents into clean Markdown with SSRF protection, incremental re-crawls and exact retraction.",
    configSchema: CONFIG_SCHEMA,
    validateConfig(config: WebCrawlConfig): void {
      validateWebCrawlConfig(config);
    },
    async verify(
      config: WebCrawlConfig,
      secrets: Record<string, string>,
    ): Promise<ConnectorVerifyResult> {
      let parsed: ParsedWebCrawlConfig;
      try {
        parsed = parseWebCrawlConfig(config);
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? stripCode(error.message) : "Invalid configuration.",
        };
      }
      const target = parsed.seedUrls[0] ?? parsed.sitemapUrl;
      if (target === undefined) {
        return { ok: false, message: "Provide at least one seed URL or a sitemap URL." };
      }
      const token = typeof secrets?.bearerToken === "string" ? secrets.bearerToken.trim() : "";
      const headers = requestHeaders(
        parsed,
        { v: 1, pages: {} },
        target,
        token,
        false,
        "application/xml,text/xml,text/html,*/*;q=0.5",
      );
      try {
        let response = await requestPage(context, target, {
          allowPrivate: parsed.allowPrivate,
          headers,
          method: "HEAD",
          secrets,
        });
        if (response.status === 405 || response.status === 501) {
          response = await requestPage(context, target, {
            allowPrivate: parsed.allowPrivate,
            headers,
            method: "GET",
            secrets,
          });
        }
        if (response.status >= 200 && response.status < 400) {
          return {
            ok: true,
            statusCode: response.status,
            message: `Web import can reach ${new URL(target).host} (HTTP ${response.status})`,
          };
        }
        return {
          ok: false,
          statusCode: response.status,
          message: scrubConnectorSecrets(
            statusMessage(response.status, target, token.length > 0),
            { ...secrets, bearerToken: token },
          ),
        };
      } catch (error) {
        return {
          ok: false,
          message: scrubConnectorSecrets(
            error instanceof Error ? stripCode(error.message) : String(error),
            { ...secrets, bearerToken: token },
          ),
        };
      }
    },
    fetchDelta(
      config: WebCrawlConfig,
      secrets: Record<string, string>,
      cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      return fetchWebCrawlDelta(context, config, secrets, cursor, signal);
    },
  };
}

/** Default Web Import & Crawler instance registered by the default registry. */
export const webCrawlPlugin: ConnectorPlugin<WebCrawlConfig> = createWebCrawlPlugin();
