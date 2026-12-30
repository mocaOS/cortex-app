/**
 * WebDAV Sync connector.
 *
 * One dependency-free plugin that syncs folders from *any* WebDAV server —
 * Nextcloud, ownCloud, Synology, QNAP, Koofr, pCloud, Hetzner Storage Box,
 * Seafile, Fastmail, MagentaCLOUD, rclone serve webdav, dufs, … — using plain
 * `fetch` and the shared `parseDocument()` router. No XML library, no vendor
 * SDK, no new SQLite tables.
 *
 * Sync semantics:
 *
 * - `verify()` sends `PROPFIND Depth: 0` at the base URL (falling back to
 *   `OPTIONS`/`HEAD` for servers that answer `405`), turns `401` into a
 *   plain-language credential diagnostic, and never echoes a secret.
 * - `fetchDelta()` walks the configured folders with recursive
 *   `PROPFIND Depth: 1`, parsing the `207 Multi-Status` body namespace-agnostically
 *   (`<D:response>`, `<d:response>`, `<response>`, …).
 * - Files are filtered by extension and size, and unchanged files are skipped
 *   **before the body is downloaded** by comparing the stored cursor entry with
 *   the upstream `getetag` (falling back to mtime + size when a server omits
 *   ETags).
 * - Changed files are `GET`-ed, converted to Markdown by `parseDocument()`, and
 *   emitted as one `upsert` with `webdav://<host>/<path>` provenance and
 *   `getlastmodified` as bi-temporal `validAt`.
 * - Files that disappeared from the server are emitted as `delete` events so
 *   their evidence is retracted.
 */

import { CortexError, sha256Hex } from "@mocaos/cortex-core";
import { parseDocument } from "@mocaos/cortex-parsers";

import { assertNoConfigSecrets, scrubConnectorSecrets } from "./store.ts";
import type {
  ConnectorDeltaEvent,
  ConnectorDocument,
  ConnectorFieldSpec,
  ConnectorPlugin,
  ConnectorSyncCursor,
  ConnectorVerifyResult,
} from "./types.ts";

export interface WebDavConfig {
  baseUrl: string;
  /**
   * Folders relative to `baseUrl` (`"/"` means the base URL itself). A CSV
   * string from a UI form is accepted and split at runtime.
   */
  folders?: string[] | string;
  username?: string;
  /** Lower-case extension allow-list without the dot; CSV strings accepted. */
  extensions?: string[] | string;
  maxFileBytes?: number;
  maxFiles?: number;
}

/** One `<response>` entry of a WebDAV `207 Multi-Status` body. */
export interface WebDavResource {
  /** `href` exactly as the server returned it (decoded XML text). */
  href: string;
  /** Percent-decoded server path without a trailing slash (root is `"/"`). */
  path: string;
  /** Last path segment (`""` for the collection root). */
  name: string;
  isCollection: boolean;
  etag?: string;
  /** `getlastmodified` as epoch milliseconds. */
  lastModified?: number;
  contentLength?: number;
}

/** Default extension allow-list (UI form default, mirrored at runtime). */
export const DEFAULT_WEBDAV_EXTENSIONS = [
  "md",
  "txt",
  "pdf",
  "docx",
  "pptx",
  "html",
  "csv",
  "json",
  "yaml",
] as const;

/** Default per-file ceiling: 10 MB. */
export const DEFAULT_WEBDAV_MAX_FILE_BYTES = 10 * 1024 * 1024;

/** Absolute per-file ceiling accepted from configuration (guards memory). */
export const MAX_WEBDAV_FILE_BYTES = 1024 * 1024 * 1024;

/** Default number of downloads per sync run. */
export const DEFAULT_WEBDAV_MAX_FILES = 2000;

/** Absolute download ceiling accepted from configuration. */
export const MAX_WEBDAV_FILES = 100_000;

/** Safety bound for recursive `PROPFIND Depth: 1` traversal. */
const MAX_TRAVERSAL_DIRECTORIES = 10_000;

const DEFAULT_TIMEOUT_MS = 20_000;

/** Property set requested on every PROPFIND (no vendor extensions). */
const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:">' +
  "<d:prop>" +
  "<d:getetag/>" +
  "<d:getlastmodified/>" +
  "<d:getcontentlength/>" +
  "<d:resourcetype/>" +
  "</d:prop>" +
  "</d:propfind>";

const CONFIG_SCHEMA: readonly ConnectorFieldSpec[] = [
  {
    key: "baseUrl",
    label: "WebDAV URL",
    type: "url",
    required: true,
    placeholder: "https://cloud.example.org/remote.php/dav/files/alice",
    description:
      "Base URL of the WebDAV collection to sync. Nextcloud: …/remote.php/dav/files/<user>, Synology: …:5006/<share>.",
  },
  {
    key: "folders",
    label: "Folders",
    type: "csv",
    placeholder: "/docs, /notes",
    description:
      "Comma-separated folders relative to the base URL. Empty or / means the whole base collection.",
  },
  {
    key: "username",
    label: "Username",
    type: "text",
    placeholder: "alice",
    description:
      "WebDAV user for HTTP Basic auth. Nextcloud/ownCloud recommend an app password instead of the login password.",
  },
  {
    key: "password",
    label: "Password / app password",
    type: "secret",
    description:
      "Stored encrypted at rest (AES-256-GCM) and sent only as an Authorization header. A Bearer token secret is used instead when present.",
  },
  {
    key: "extensions",
    label: "File types",
    type: "csv",
    defaultValue: ".md,.txt,.pdf,.docx,.pptx,.html,.csv,.json,.yaml",
    description: "Comma-separated extensions to ingest. Everything else is ignored.",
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
// Config parsing (UI csv strings and API arrays share one path)
// ---------------------------------------------------------------------------

function toStringList(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  const entries = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [value];
  const out: string[] = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      const text = entry.trim();
      if (text.length > 0) out.push(text);
      continue;
    }
    if (typeof entry === "number" && Number.isFinite(entry)) {
      out.push(String(entry));
      continue;
    }
    throw invalid("list entries must be strings");
  }
  return out;
}

/**
 * Normalize a WebDAV base URL to `scheme://host[:port][/path]` without a
 * trailing slash, dropping any embedded userinfo (credentials belong in
 * `secrets`). Rejects non-HTTP schemes and query strings/fragments.
 */
export function normalizeWebDavBaseUrl(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (trimmed.length === 0) throw invalid("baseUrl is required");
  if (!/^https?:\/\//i.test(trimmed)) {
    throw invalid("baseUrl must start with http:// or https://");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalid("baseUrl is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid("baseUrl must start with http:// or https://");
  }
  if (!url.hostname) throw invalid("baseUrl must contain a host");
  if (url.search.length > 0 || url.hash.length > 0) {
    throw invalid("baseUrl must not contain a query string or fragment");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

/**
 * Parse a folder list from a UI form (`"/docs, /notes"`), a URL path or an
 * array. Folders are normalized to decoded absolute server paths without a
 * trailing slash; `.`/`..` segments are rejected. An empty list means `["/"]`.
 */
export function parseWebDavFolders(value: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of toStringList(value)) {
    let path = entry;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
      try {
        // Decode once here: the URL pathname is percent-encoded, while every
        // later request re-encodes exactly once via `encodePath()`.
        path = decodeHrefPath(new URL(path).pathname);
      } catch {
        throw invalid(`folder "${entry}" is not a valid URL`);
      }
    }
    if (/[?#]/.test(path)) throw invalid(`folder "${entry}" must not contain a query or fragment`);
    if (!path.startsWith("/")) path = `/${path}`;
    path = path.replace(/\/{2,}/g, "/");
    if (path.length > 1) path = path.replace(/\/+$/, "");
    const segments = path.split("/").filter((segment) => segment.length > 0);
    if (segments.some((segment) => segment === "." || segment === "..")) {
      throw invalid(`folder "${entry}" must not contain "." or ".." segments`);
    }
    const normalized = path.length === 0 ? "/" : path;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out.length > 0 ? out : ["/"];
}

/**
 * Parse and normalize the extension allow-list (`".md, MD, .pdf"`).
 *
 * Entries are lower-cased and stripped of leading dots; an empty list falls
 * back to `DEFAULT_WEBDAV_EXTENSIONS` so an untouched form field never means
 * "ingest every file".
 */
export function parseWebDavExtensions(value: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of toStringList(value)) {
    const extension = entry.replace(/^\.+/, "").toLowerCase();
    if (!/^[a-z0-9][a-z0-9._+-]*$/.test(extension)) {
      throw invalid(`extension "${entry}" is not valid`);
    }
    if (!seen.has(extension)) {
      seen.add(extension);
      out.push(extension);
    }
  }
  return out.length > 0 ? out : [...DEFAULT_WEBDAV_EXTENSIONS];
}

function parseBoundedInteger(
  value: unknown,
  key: string,
  fallback: number,
  maximum: number,
): number {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw invalid(`${key} must be a positive integer`);
  }
  return Math.min(parsed, maximum);
}

function validateWebDavConfig(config: WebDavConfig): void {
  if (config === null || typeof config !== "object") throw invalid("config must be an object");
  assertNoConfigSecrets(config as unknown as Record<string, unknown>);
  normalizeWebDavBaseUrl(config.baseUrl);
  parseWebDavFolders(config.folders);
  parseWebDavExtensions(config.extensions);
  parseBoundedInteger(
    config.maxFileBytes,
    "maxFileBytes",
    DEFAULT_WEBDAV_MAX_FILE_BYTES,
    MAX_WEBDAV_FILE_BYTES,
  );
  parseBoundedInteger(config.maxFiles, "maxFiles", DEFAULT_WEBDAV_MAX_FILES, MAX_WEBDAV_FILES);
  if (config.username !== undefined && typeof config.username !== "string") {
    throw invalid("username must be a string");
  }
}

// ---------------------------------------------------------------------------
// XML (namespace-agnostic, no external parser)
// ---------------------------------------------------------------------------

/** Any XML namespace prefix, optional: `<D:response>`, `<d:response>`, `<response>`. */
const XML_PREFIX = "(?:[A-Za-z_][A-Za-z0-9_.-]*:)?";

function safeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, decimal: string) => safeCodePoint(Number(decimal)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripTags(value: string): string {
  return value.replace(/<[^>]*>/g, "");
}

/** Every direct XML element with `local` name, regardless of prefix. */
function elementBlocks(xml: string, local: string): string[] {
  const pattern = new RegExp(
    `<${XML_PREFIX}${local}\\b(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${XML_PREFIX}${local}\\s*>`,
    "gi",
  );
  const out: string[] = [];
  for (const match of xml.matchAll(pattern)) out.push(match[1] ?? "");
  return out;
}

/** Text of the first `local` element (self-closing elements yield `""`). */
function elementText(xml: string, local: string): string | undefined {
  const paired = new RegExp(
    `<${XML_PREFIX}${local}\\b(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${XML_PREFIX}${local}\\s*>`,
    "i",
  ).exec(xml);
  if (paired) return decodeXmlText(stripTags(paired[1] ?? "")).trim();
  const selfClosing = new RegExp(`<${XML_PREFIX}${local}\\b(?:\\s[^>]*)?/\\s*>`, "i").exec(xml);
  return selfClosing ? "" : undefined;
}

function decodeHrefPath(pathname: string): string {
  return pathname
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
}

/**
 * Resolve one `href` to a stable, decoded server path.
 *
 * Absolute URLs, absolute paths and relative hrefs are all accepted; query
 * strings, fragments and `..` traversal are dropped/rejected. The returned
 * path has no trailing slash except for the root (`"/"`).
 */
function resolveHrefPath(href: string, baseUrl: string): string | undefined {
  const raw = href.trim();
  if (raw.length === 0) return undefined;
  let pathname: string;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      pathname = new URL(raw).pathname;
    } else if (raw.startsWith("/")) {
      pathname = new URL(raw, "http://webdav.invalid").pathname;
    } else {
      pathname = new URL(raw, `${baseUrl.replace(/\/+$/, "")}/`).pathname;
    }
  } catch {
    return undefined;
  }
  let decoded = decodeHrefPath(pathname).replace(/\/{2,}/g, "/");
  if (decoded.length === 0) decoded = "/";
  if (decoded.length > 1) decoded = decoded.replace(/\/+$/, "");
  if (decoded.split("/").includes("..")) return undefined;
  return decoded.length === 0 ? "/" : decoded;
}

/**
 * Collect the `<prop>` bodies that belong to a successful propstat.
 *
 * A `404 Not Found` propstat (common for absent properties) is ignored so a
 * server that splits live and dead properties cannot hide the ETag.
 */
function responsePropBlocks(responseXml: string): string[] {
  const propstats = elementBlocks(responseXml, "propstat");
  if (propstats.length === 0) return [responseXml];
  const live: string[] = [];
  for (const block of propstats) {
    const status = elementText(block, "status");
    const code = status !== undefined ? /(\d{3})/.exec(status) : null;
    if (code !== null && code !== undefined) {
      const value = Number(code[1]);
      if (Number.isFinite(value) && (value < 200 || value >= 300)) continue;
    }
    const props = elementBlocks(block, "prop");
    live.push(props.length > 0 ? props.join("\n") : block);
  }
  return live.length > 0 ? live : [responseXml];
}

function firstProp(blocks: readonly string[], local: string): string | undefined {
  for (const block of blocks) {
    const value = elementText(block, local);
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * Parse a WebDAV `207 Multi-Status` body into resources.
 *
 * Namespace prefixes (`D:`, `d:`, none, any vendor prefix) and attribute
 * order are irrelevant; XML entities and percent-encoded hrefs are decoded.
 * Entries without a usable `href` are skipped rather than failing the sync.
 *
 * Exported so a Nextcloud/QNAP-specific caller (or a test) can inspect a
 * listing without duplicating XML handling.
 */
export function parseWebDavMultistatus(xml: string, baseUrl: string): WebDavResource[] {
  const source = typeof xml === "string" ? xml : "";
  if (source.length === 0) return [];
  const resources: WebDavResource[] = [];
  for (const responseXml of elementBlocks(source, "response")) {
    const href = elementText(responseXml, "href");
    if (href === undefined || href.length === 0) continue;
    const path = resolveHrefPath(href, baseUrl);
    if (path === undefined) continue;

    const props = responsePropBlocks(responseXml);
    const resourcetype = elementBlocks(responseXml, "resourcetype")[0];
    const isCollection =
      resourcetype !== undefined &&
      new RegExp(`<${XML_PREFIX}collection\\b`, "i").test(resourcetype);

    const resource: WebDavResource = {
      href,
      path,
      name: path === "/" ? "" : path.slice(path.lastIndexOf("/") + 1),
      isCollection,
    };

    const etag = firstProp(props, "getetag");
    if (etag !== undefined && etag.length > 0) resource.etag = etag;

    const lastModified = firstProp(props, "getlastmodified");
    if (lastModified !== undefined && lastModified.length > 0) {
      const parsed = Date.parse(lastModified);
      if (Number.isFinite(parsed)) resource.lastModified = parsed;
    }

    const contentLength = firstProp(props, "getcontentlength");
    if (contentLength !== undefined && /^\d+$/.test(contentLength)) {
      const parsed = Number(contentLength);
      if (Number.isFinite(parsed)) resource.contentLength = parsed;
    }

    resources.push(resource);
  }
  return resources;
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

type FetchImpl = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

interface RequestContext {
  fetchImpl: FetchImpl;
  timeoutMs: number;
}

interface WebDavResponse {
  status: number;
  text: string;
  bytes?: Uint8Array;
}

interface WebDavRequestInput {
  url: string;
  method: "PROPFIND" | "GET" | "OPTIONS" | "HEAD";
  auth: string | undefined;
  signal: AbortSignal | undefined;
  secrets: Record<string, string>;
  depth?: "0" | "1";
  body?: string;
  as: "text" | "bytes" | "none";
}

/**
 * One authenticated WebDAV request.
 *
 * The caller's `signal` is linked to a request-local controller so an operator
 * abort and a timeout both terminate the socket; network errors are scrubbed of
 * every secret value before they become a `CortexError`.
 */
async function webDavRequest(
  context: RequestContext,
  input: WebDavRequestInput,
): Promise<WebDavResponse> {
  const controller = new AbortController();
  let timedOut = false;
  const forwardAbort = (): void => controller.abort();
  if (input.signal) {
    if (input.signal.aborted) controller.abort();
    else input.signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, context.timeoutMs);
  try {
    const headers: Record<string, string> = {
      Accept: "application/xml, text/xml;q=0.9, */*;q=0.8",
    };
    if (input.auth !== undefined) headers.Authorization = input.auth;
    if (input.depth !== undefined) headers.Depth = input.depth;
    if (input.body !== undefined) headers["Content-Type"] = "application/xml; charset=utf-8";
    const response = await context.fetchImpl(input.url, {
      method: input.method,
      headers,
      ...(input.body !== undefined ? { body: input.body } : {}),
      signal: controller.signal,
      redirect: "follow",
    });
    if (input.as === "bytes") {
      const buffer = await response.arrayBuffer();
      return { status: response.status, text: "", bytes: new Uint8Array(buffer) };
    }
    const text = input.as === "none" ? "" : await response.text();
    return { status: response.status, text };
  } catch (error) {
    if (input.signal?.aborted) throw aborted();
    const raw = error instanceof Error ? error.message : String(error);
    const reason = timedOut
      ? `WebDAV request timed out after ${context.timeoutMs} ms`
      : `WebDAV request failed: ${raw}`;
    throw new CortexError(
      "connector_sync_failed",
      scrubConnectorSecrets(reason, input.secrets),
    );
  } finally {
    clearTimeout(timer);
    if (input.signal) input.signal.removeEventListener("abort", forwardAbort);
  }
}

/**
 * Build the Authorization header.
 *
 * A `token` secret wins over Basic auth (Bearer), matching servers that expose
 * app tokens; otherwise `username` (config) + `password` (secret) become
 * `Basic base64(username:password)`. No credentials means no header, which is
 * valid for rclone/dufs and anonymous shares.
 */
export function buildWebDavAuthHeader(
  config: WebDavConfig,
  secrets: Record<string, string> | undefined,
): string | undefined {
  const token = typeof secrets?.token === "string" ? secrets.token.trim() : "";
  if (token.length > 0) return `Bearer ${token}`;
  const username = (
    typeof secrets?.username === "string" && secrets.username.length > 0
      ? secrets.username
      : typeof config?.username === "string"
        ? config.username
        : ""
  ).trim();
  const password = typeof secrets?.password === "string" ? secrets.password : "";
  if (username.length === 0 && password.length === 0) return undefined;
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

function statusMessage(status: number): string {
  if (status === 401) {
    return "WebDAV server rejected the credentials (HTTP 401). Check the username and password/app password.";
  }
  if (status === 403) {
    return "WebDAV server denied access to the collection (HTTP 403). Check the share permissions.";
  }
  if (status === 404) {
    return "WebDAV collection not found (HTTP 404). Check the base URL and the folder path.";
  }
  if (status === 405) {
    return "WebDAV server does not allow PROPFIND on this URL (HTTP 405).";
  }
  if (status === 507) {
    return "WebDAV server reported insufficient storage (HTTP 507).";
  }
  return `WebDAV server returned HTTP ${status}.`;
}

function authError(): CortexError {
  return new CortexError("connector_sync_failed", statusMessage(401));
}

function encodePath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function fileUrl(origin: string, path: string): string {
  return `${origin}${encodePath(path)}`;
}

/**
 * Split a normalized base URL into its origin and its DECODED collection path.
 *
 * `URL.pathname` keeps percent-encoding (`/dav/Meine%20Dokumente`), while every
 * request is built by encoding a decoded path once. Decoding here prevents the
 * double encoding that would turn `%20` into `%2520`.
 */
function webDavBaseParts(base: string): { origin: string; basePath: string } {
  const url = new URL(base);
  const basePath = decodeHrefPath(url.pathname).replace(/\/+$/, "") || "/";
  return { origin: url.origin, basePath };
}

function directoryUrl(origin: string, path: string): string {
  const base = fileUrl(origin, path);
  return base.endsWith("/") ? base : `${base}/`;
}

/**
 * Combine the base collection path with one configured folder.
 *
 * Relative folders (`"/docs"`) are appended to the base path. A folder that
 * already carries the base prefix (typical when the operator pastes a full URL
 * for a subfolder of the configured base) is used as-is so `/dav` + `/dav/docs`
 * never becomes `/dav/dav/docs`.
 */
function combinePath(basePath: string, folder: string): string {
  const base = basePath.replace(/\/+$/, "");
  if (base.length > 0 && (folder === base || folder.startsWith(`${base}/`))) {
    return folder.replace(/\/{2,}/g, "/");
  }
  const relative = folder === "/" ? "" : folder;
  const combined = `${base}${relative}`.replace(/\/{2,}/g, "/");
  return combined.length === 0 ? "/" : combined;
}

/** `webdav://<host>/<path>` provenance URI, identical for upsert and delete. */
export function webDavSourceUri(host: string, path: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `webdav://${host}${normalized}`;
}

// ---------------------------------------------------------------------------
// Change detection
// ---------------------------------------------------------------------------

function normalizeEtag(etag: string | undefined): string | undefined {
  if (typeof etag !== "string") return undefined;
  let value = etag.trim();
  if (/^W\//i.test(value)) value = value.slice(2);
  const quoted = /^"(.*)"$/s.exec(value);
  if (quoted) value = quoted[1] ?? "";
  value = value.trim();
  return value.length > 0 ? value : undefined;
}

/**
 * Stable per-file fingerprint for the cursor.
 *
 * Prefers the upstream ETag (the WebDAV contract for "content unchanged"),
 * falling back to `mtime:size` for servers that omit ETags. The value is what
 * `cursor.itemHashes[path]` stores, so the next run can skip the download.
 */
export function webDavFileFingerprint(
  resource: Pick<WebDavResource, "etag" | "lastModified" | "contentLength">,
): string | undefined {
  const etag = normalizeEtag(resource.etag);
  if (etag !== undefined) return etag;
  if (resource.lastModified !== undefined) {
    return `stat:${resource.lastModified}:${resource.contentLength ?? ""}`;
  }
  return undefined;
}

function hasAllowedExtension(name: string, extensions: readonly string[]): boolean {
  const lower = name.toLowerCase();
  return extensions.some((extension) => lower.endsWith(`.${extension}`));
}

// ---------------------------------------------------------------------------
// Connector
// ---------------------------------------------------------------------------

interface TraversalResult {
  files: Map<string, WebDavResource>;
  complete: boolean;
}

/**
 * Recursive `PROPFIND Depth: 1` walk over the configured folders.
 *
 * Breadth-first with a visited set (servers may return absolute hrefs that
 * normalize to the same path) and a directory ceiling. `complete` is `false`
 * when the ceiling was hit, in which case the caller must not reconcile
 * deletions — a partial listing is not evidence of absence.
 */
async function listWebDavFiles(
  context: RequestContext,
  base: string,
  folders: readonly string[],
  auth: string | undefined,
  secrets: Record<string, string>,
  signal: AbortSignal,
): Promise<TraversalResult> {
  const { origin, basePath } = webDavBaseParts(base);

  const initial = new Set<string>();
  const queue: string[] = [];
  for (const folder of folders) {
    const path = combinePath(basePath, folder);
    initial.add(path);
    queue.push(path);
  }

  const visited = new Set<string>();
  const files = new Map<string, WebDavResource>();
  let complete = true;

  while (queue.length > 0) {
    if (signal.aborted) throw aborted();
    if (visited.size >= MAX_TRAVERSAL_DIRECTORIES) {
      complete = false;
      break;
    }
    const directory = queue.shift() as string;
    if (visited.has(directory)) continue;
    visited.add(directory);

    const response = await webDavRequest(context, {
      url: directoryUrl(origin, directory),
      method: "PROPFIND",
      depth: "1",
      body: PROPFIND_BODY,
      auth,
      signal,
      secrets,
      as: "text",
    });

    if (response.status === 401) throw authError();
    if (response.status === 404) {
      if (initial.has(directory)) {
        throw new CortexError(
          "connector_sync_failed",
          `WebDAV folder ${directory} not found (HTTP 404).`,
        );
      }
      continue;
    }
    if (response.status !== 207 && response.status !== 200) {
      throw new CortexError(
        "connector_sync_failed",
        `WebDAV PROPFIND ${directory} failed. ${statusMessage(response.status)}`,
      );
    }

    for (const resource of parseWebDavMultistatus(response.text, directoryUrl(origin, directory))) {
      if (resource.path === directory) continue;
      if (resource.isCollection) {
        if (!visited.has(resource.path)) queue.push(resource.path);
        continue;
      }
      if (resource.path === "/") continue;
      if (!files.has(resource.path)) files.set(resource.path, resource);
    }
  }

  return { files, complete };
}

async function readWebDavDocument(
  resource: WebDavResource,
  bytes: Uint8Array,
  host: string,
): Promise<ConnectorDocument | undefined> {
  const filename =
    resource.path === "/" ? "document" : resource.path.slice(resource.path.lastIndexOf("/") + 1);
  if (filename.length === 0) return undefined;
  let parsed;
  try {
    parsed = await parseDocument(bytes, filename);
  } catch {
    // One unparsable file must not fail the whole sync; it stays untracked and
    // is retried on the next run.
    return undefined;
  }
  const content = parsed.markdown;
  if (typeof content !== "string" || content.trim().length === 0) return undefined;

  const doc: ConnectorDocument = {
    externalId: resource.path,
    sourceUri: webDavSourceUri(host, resource.path),
    title: parsed.title.trim().length > 0 ? parsed.title.trim() : filename,
    content,
    contentHash: parsed.sha256.length > 0 ? parsed.sha256 : sha256Hex(content),
    metadata: {
      provider: "webdav",
      path: resource.path,
      filename,
      etag: resource.etag ?? null,
      lastModified: resource.lastModified ?? null,
      byteLength: bytes.byteLength,
      format: parsed.format,
      warnings: parsed.warnings,
    },
  };
  if (resource.lastModified !== undefined) doc.validAt = resource.lastModified;
  return doc;
}

async function* fetchWebDavDelta(
  context: RequestContext,
  config: WebDavConfig,
  secrets: Record<string, string>,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal,
): AsyncIterable<ConnectorDeltaEvent> {
  const base = normalizeWebDavBaseUrl(config.baseUrl);
  const host = new URL(base).host;
  const origin = new URL(base).origin;
  // Defensive: direct generator callers may omit the secrets map entirely
  // (anonymous rclone/dufs shares); the sync engine always passes an object.
  const safeSecrets: Record<string, string> = secrets ?? {};
  const folders = parseWebDavFolders(config.folders);
  const extensions = parseWebDavExtensions(config.extensions);
  const maxFileBytes = parseBoundedInteger(
    config.maxFileBytes,
    "maxFileBytes",
    DEFAULT_WEBDAV_MAX_FILE_BYTES,
    MAX_WEBDAV_FILE_BYTES,
  );
  const maxFiles = parseBoundedInteger(
    config.maxFiles,
    "maxFiles",
    DEFAULT_WEBDAV_MAX_FILES,
    MAX_WEBDAV_FILES,
  );
  const auth = buildWebDavAuthHeader(config, safeSecrets);
  const scrubSecrets: Record<string, string> = {};
  if (typeof safeSecrets.password === "string" && safeSecrets.password.length > 0) {
    scrubSecrets.password = safeSecrets.password;
  }
  if (typeof safeSecrets.token === "string" && safeSecrets.token.length > 0) {
    scrubSecrets.token = safeSecrets.token;
  }

  const listing = await listWebDavFiles(context, base, folders, auth, scrubSecrets, signal);

  let downloads = 0;
  let downloadsTruncated = false;
  for (const [path, resource] of listing.files) {
    if (signal.aborted) throw aborted();
    if (!hasAllowedExtension(resource.name, extensions)) continue;

    const fingerprint = webDavFileFingerprint(resource);
    if (fingerprint !== undefined && cursor.itemHashes[path] === fingerprint) {
      // Unchanged upstream: skip before the GET. This is the whole point of
      // persisting the ETag in the cursor.
      continue;
    }

    if (resource.contentLength !== undefined && resource.contentLength > maxFileBytes) {
      // Too large: leave the previous fingerprint alone so raising the limit
      // later re-evaluates the file instead of skipping it forever.
      continue;
    }
    if (downloads >= maxFiles) {
      downloadsTruncated = true;
      break;
    }
    downloads += 1;

    const response = await webDavRequest(context, {
      url: fileUrl(origin, path),
      method: "GET",
      auth,
      signal,
      secrets: scrubSecrets,
      as: "bytes",
    });
    if (response.status === 401) throw authError();
    if (response.status === 403) {
      throw new CortexError(
        "connector_sync_failed",
        `WebDAV GET ${path} was denied (HTTP 403). ${statusMessage(403)}`,
      );
    }
    // Vanished between listing and GET: reconciled on the next run.
    if (response.status === 404 || response.status === 410) continue;
    if (response.status !== 200 && response.status !== 206) {
      throw new CortexError(
        "connector_sync_failed",
        `WebDAV GET ${path} failed. ${statusMessage(response.status)}`,
      );
    }
    const bytes = response.bytes ?? new Uint8Array();
    if (bytes.byteLength === 0 || bytes.byteLength > maxFileBytes) continue;

    const doc = await readWebDavDocument(resource, bytes, host);
    if (!doc) continue;

    // Record the fingerprint before yielding (direct generator consumers see
    // it immediately)…
    if (fingerprint !== undefined) cursor.itemHashes[path] = fingerprint;
    yield { kind: "upsert", doc };
    // …and restore it after the yield: the sync engine rewrites
    // `itemHashes[externalId]` with `doc.contentHash` after each upsert, which
    // would defeat the ETag skip on the next run.
    if (fingerprint !== undefined) cursor.itemHashes[path] = fingerprint;
  }

  // Reconciliation: tracked files that are no longer on the server are
  // retracted. A partial directory listing is never treated as absence.
  if (!listing.complete || downloadsTruncated) {
    yield {
      kind: "sweep",
      sweepStatus: "partial",
      truncated: true,
      enumerationComplete: false,
      partialSweep: true,
      uncertaintyReason: downloadsTruncated ? "max_files" : "max_traversal_directories",
    };
    return;
  }
  for (const path of Object.keys(cursor.itemHashes)) {
    if (signal.aborted) throw aborted();
    if (listing.files.has(path)) continue;
    // Drop the entry before yielding so a direct generator consumer (like the
    // engine) never sees the same delete twice.
    delete cursor.itemHashes[path];
    yield { kind: "delete", externalId: path, sourceUri: webDavSourceUri(host, path) };
  }
}

/**
 * Build the WebDAV plugin.
 *
 * `fetchImpl` and `timeoutMs` are injectable so hermetic tests can point the
 * connector at a local mock server and keep timeouts short.
 */
export function createWebDavPlugin(
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): ConnectorPlugin<WebDavConfig> {
  const fetchImpl: FetchImpl =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const context: RequestContext = { fetchImpl, timeoutMs };

  return {
    id: "webdav",
    label: "WebDAV Sync",
    description:
      "Sync folders from any WebDAV server (Nextcloud, ownCloud, Synology, QNAP, Koofr, pCloud, Hetzner, Seafile, Fastmail, MagentaCLOUD, rclone, dufs). Markdown/Office/PDF files become searchable evidence; unchanged files are skipped by ETag and removed files are retracted.",
    configSchema: CONFIG_SCHEMA,
    validateConfig(config: WebDavConfig): void {
      validateWebDavConfig(config);
    },
    async verify(
      config: WebDavConfig,
      secrets: Record<string, string>,
    ): Promise<ConnectorVerifyResult> {
      let base: string;
      try {
        validateWebDavConfig(config);
        base = normalizeWebDavBaseUrl(config.baseUrl);
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? stripCode(error.message) : "Invalid configuration.",
        };
      }

      const safeSecrets: Record<string, string> = secrets ?? {};
      const auth = buildWebDavAuthHeader(config, safeSecrets);
      const scrubSecrets: Record<string, string> = {};
      if (typeof safeSecrets.password === "string" && safeSecrets.password.length > 0) {
        scrubSecrets.password = safeSecrets.password;
      }
      if (typeof safeSecrets.token === "string" && safeSecrets.token.length > 0) {
        scrubSecrets.token = safeSecrets.token;
      }
      const host = new URL(base).host;
      // Decode the collection path once; `directoryUrl()` re-encodes it once.
      const { origin, basePath } = webDavBaseParts(base);
      const target = directoryUrl(origin, basePath);

      try {
        const propfind = await webDavRequest(context, {
          url: target,
          method: "PROPFIND",
          depth: "0",
          body: PROPFIND_BODY,
          auth,
          signal: undefined,
          secrets: scrubSecrets,
          as: "text",
        });
        if (propfind.status === 207 || propfind.status === 200) {
          return {
            ok: true,
            statusCode: propfind.status,
            message: `Connected to the WebDAV server at ${host}`,
          };
        }
        if (propfind.status === 401) {
          return { ok: false, statusCode: 401, message: statusMessage(401) };
        }

        // Only a server/proxy that rejects the *method* (405/501) warrants an
        // OPTIONS/HEAD probe. A 403/404 is a real answer about the collection:
        // reporting "connected" there would be a lie.
        if (propfind.status === 405 || propfind.status === 501) {
          for (const method of ["OPTIONS", "HEAD"] as const) {
            const fallback = await webDavRequest(context, {
              url: target,
              method,
              auth,
              signal: undefined,
              secrets: scrubSecrets,
              as: "none",
            });
            if (fallback.status === 401) {
              return { ok: false, statusCode: 401, message: statusMessage(401) };
            }
            if (fallback.status === 200 || fallback.status === 204) {
              return {
                ok: true,
                statusCode: fallback.status,
                message: `Connected to the WebDAV server at ${host} (${method} probe; PROPFIND answered HTTP ${propfind.status})`,
              };
            }
          }
        }

        return {
          ok: false,
          statusCode: propfind.status,
          message: statusMessage(propfind.status),
        };
      } catch (error) {
        return {
          ok: false,
          message: scrubConnectorSecrets(
            error instanceof Error ? stripCode(error.message) : String(error),
            scrubSecrets,
          ),
        };
      }
    },
    fetchDelta(
      config: WebDavConfig,
      secrets: Record<string, string>,
      cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      return fetchWebDavDelta(context, config, secrets, cursor, signal);
    },
  };
}

/** Default WebDAV connector instance (registered by the default registry). */
export const webDavPlugin: ConnectorPlugin<WebDavConfig> = createWebDavPlugin();
