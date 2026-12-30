/**
 * Nextcloud Sync connector.
 *
 * Pure `fetch` against the Nextcloud WebDAV endpoint (`/remote.php/dav/files/`)
 * and the OCS user endpoint, zero extra npm dependencies, authenticated with an
 * app password (`Nextcloud Settings → Security → App passwords`) over HTTP
 * Basic:
 *
 * - `verify()` reads the OCS user record once and falls back to a
 *   `PROPFIND Depth: 0` on the user's files root when OCS is restricted
 *   (`403`), so instances with the OCS API disabled still connect cleanly.
 * - `fetchDelta()` walks the configured folders breadth-first with
 *   `PROPFIND Depth: 1`, parses the Multi-Status XML itself (no XML library),
 *   and skips files whose ETag / last-modified fingerprint is unchanged
 *   before any body is downloaded.
 * - Changed files are downloaded and converted with `parseDocument()` from
 *   `@mocaos/cortex-parsers`, so Markdown, HTML, CSV, JSON/YAML, DOCX, PPTX,
 *   EPUB and PDF all arrive as clean structured Markdown.
 * - `validAt` is the WebDAV `getlastmodified` timestamp, so recall keeps the
 *   upstream temporal position of every note.
 * - A reconciliation sweep compares the paths tracked in the cursor with the
 *   paths actually present upstream and emits `delete` events for files that
 *   disappeared or moved.
 *
 * `sourceUri` is `nextcloud://<host>/<username>/<relPath>` and `externalId` is
 * the folder-relative path, so a move is one retraction plus one re-ingest and
 * every `sourceUri` stays stable enough for exact-URI retraction.
 */

import { CortexError, sha256Hex } from "@mocaos/cortex-core";
import { parseDocument, type ParsedDocument } from "@mocaos/cortex-parsers";

import { assertNoConfigSecrets, scrubConnectorSecrets } from "./store.ts";
import type {
  ConnectorDeltaEvent,
  ConnectorDocument,
  ConnectorFieldSpec,
  ConnectorPlugin,
  ConnectorSyncCursor,
  ConnectorVerifyResult,
} from "./types.ts";

export interface NextcloudConfig {
  /** Instance base URL, e.g. `https://cloud.example.org` (no `/remote.php`). */
  baseUrl: string;
  /** Nextcloud login name (not the display name). */
  username: string;
  /** Folders relative to the user's files root. CSV string or array. */
  folders?: string[] | string;
  /** File extensions to sync (`pdf`, `md`, …). CSV string or array. */
  extensions?: string[] | string;
  /** Per-file byte ceiling (larger files are skipped before download). */
  maxFileBytes?: number;
  /** Per-run file ceiling (the walk stops there and skips the delete sweep). */
  maxFiles?: number;
}

/** Default per-file ceiling: 32 MiB. */
export const DEFAULT_NEXTCLOUD_MAX_FILE_BYTES = 32 * 1024 * 1024;

/** Absolute per-file ceiling accepted from configuration: 256 MiB. */
export const MAX_NEXTCLOUD_FILE_BYTES = 256 * 1024 * 1024;

/** Default per-run file ceiling. */
export const DEFAULT_NEXTCLOUD_MAX_FILES = 500;

/** Absolute per-run file ceiling accepted from configuration. */
export const MAX_NEXTCLOUD_MAX_FILES = 20_000;

/** Safety bound on folders visited in one walk. */
const MAX_WALK_FOLDERS = 1_000;

/** Safety bound on folder nesting depth. */
const MAX_WALK_DEPTH = 32;

const DEFAULT_TIMEOUT_MS = 30_000;

/** Version stamp for the opaque `cursor.cursor` payload. */
const CURSOR_VERSION = 1;

const CONFIG_SCHEMA: readonly ConnectorFieldSpec[] = [
  {
    key: "baseUrl",
    label: "Nextcloud URL",
    type: "url",
    required: true,
    placeholder: "https://cloud.example.org",
    description:
      "Base URL of your Nextcloud instance (http:// works for a LAN install). Do not append /remote.php/dav.",
  },
  {
    key: "username",
    label: "Username",
    type: "text",
    required: true,
    placeholder: "alice",
    description: "The Nextcloud login name (not the display name).",
  },
  {
    key: "appPassword",
    label: "App password",
    type: "secret",
    required: true,
    description: "Nextcloud Settings → Security → App passwords",
  },
  {
    key: "folders",
    label: "Folders",
    type: "csv",
    placeholder: "/Documents, /Notes",
    description:
      "Optional comma-separated folders to sync, relative to your files root. Empty means the whole account.",
  },
  {
    key: "extensions",
    label: "Only these file types",
    type: "csv",
    placeholder: "pdf, md, docx",
    description: "Optional comma-separated extensions (without the dot). Empty means every supported file.",
  },
];

/** Properties requested from every `PROPFIND`. */
const PROPFIND_BODY = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">',
  "  <d:prop>",
  "    <d:getetag/>",
  "    <d:getlastmodified/>",
  "    <d:getcontentlength/>",
  "    <d:resourcetype/>",
  "    <oc:id/>",
  "  </d:prop>",
  "</d:propfind>",
].join("\n");

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

function aborted(): CortexError {
  return new CortexError("aborted", "Sync aborted");
}

function failure(message: string): CortexError {
  return new CortexError("connector_sync_failed", message);
}

function stripCode(message: string): string {
  return message.replace(/^[a-z_]+:\s*/i, "");
}

// ---------------------------------------------------------------------------
// Configuration helpers
// ---------------------------------------------------------------------------

/**
 * Normalize a Nextcloud base URL to `scheme://host[:port][/path]` without a
 * trailing slash. Rejects non-HTTP schemes and URLs with a query/fragment.
 */
export function normalizeNextcloudBaseUrl(raw: string): string {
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

/** Normalize the Nextcloud login name used in DAV paths and Basic auth. */
export function normalizeNextcloudUsername(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (text.length === 0) throw invalid("username is required");
  if (text.includes("/")) throw invalid("username must not contain a slash");
  if (text.includes(":")) throw invalid("username must not contain a colon");
  return text;
}

/**
 * Parse a UI form / API list value into trimmed, de-duplicated entries.
 *
 * Accepts `["/Documents", "/Notes"]`, `"/Documents, /Notes"`, `"pdf"` and a
 * single number. Empty entries are ignored; non-string, non-number entries
 * throw.
 */
export function parseCsvList(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  const entries = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [value];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string" && typeof entry !== "number") {
      throw invalid("list entries must be strings");
    }
    const text = String(entry).trim();
    if (text.length === 0) continue;
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

/**
 * Normalize one folder to a DAV-relative path: no leading/trailing slash, no
 * doubled separators, `.`/`..` segments rejected (never escape the root).
 */
export function normalizeNextcloudFolder(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (text.length === 0) return "";
  const segments: string[] = [];
  for (const rawSegment of text.split("/")) {
    const segment = rawSegment.trim();
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") throw invalid("folders must not contain .. segments");
    segments.push(segment);
  }
  return segments.join("/");
}

function resolveNextcloudFolders(config: NextcloudConfig): string[] {
  const folders = parseCsvList(config.folders).map((entry) => normalizeNextcloudFolder(entry));
  const unique = [...new Set(folders)];
  return unique.length > 0 ? unique : [""];
}

function resolveNextcloudExtensions(config: NextcloudConfig): Set<string> {
  const extensions = new Set<string>();
  for (const entry of parseCsvList(config.extensions)) {
    const normalized = entry.trim().toLowerCase().replace(/^\.+/, "");
    if (normalized.length > 0) extensions.add(normalized);
  }
  return extensions;
}

function extensionOf(path: string): string {
  const filename = path.includes("/") ? path.slice(path.lastIndexOf("/") + 1) : path;
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return "";
  return filename.slice(dot + 1).toLowerCase();
}

function matchesExtensions(path: string, extensions: Set<string>): boolean {
  if (extensions.size === 0) return true;
  const extension = extensionOf(path);
  return extension.length > 0 && extensions.has(extension);
}

function parsePositiveInteger(
  value: unknown,
  fallback: number,
  ceiling: number,
  label: string,
): number {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw invalid(`${label} must be a positive integer`);
  }
  return Math.min(parsed, ceiling);
}

/**
 * Config keys that must never carry a plaintext credential.
 *
 * `appPassword` is connector-specific (the generic store rule cannot know it),
 * so the Nextcloud plugin checks it — plus the generic `password` / `token` /
 * `secret` shapes — before persistence.
 */
const NEXTCLOUD_SECRET_KEY_SHAPE = /^(apppassword|password|token|secret)$/;

function assertNoNextcloudConfigSecrets(config: Record<string, unknown>): void {
  for (const key of Object.keys(config)) {
    const normalized = key.toLowerCase().replace(/[_-]/g, "");
    if (!NEXTCLOUD_SECRET_KEY_SHAPE.test(normalized)) continue;
    const value = config[key];
    if (value === undefined || value === null || value === "") continue;
    throw invalid(`${key} must be supplied in secrets, not config`);
  }
}

function validateNextcloudConfig(config: NextcloudConfig): void {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw invalid("config must be an object");
  }
  const record = config as unknown as Record<string, unknown>;
  assertNoNextcloudConfigSecrets(record);
  assertNoConfigSecrets(record);
  normalizeNextcloudBaseUrl(config.baseUrl);
  normalizeNextcloudUsername(config.username);
  resolveNextcloudFolders(config);
  resolveNextcloudExtensions(config);
  parsePositiveInteger(
    config.maxFileBytes,
    DEFAULT_NEXTCLOUD_MAX_FILE_BYTES,
    MAX_NEXTCLOUD_FILE_BYTES,
    "maxFileBytes",
  );
  parsePositiveInteger(config.maxFiles, DEFAULT_NEXTCLOUD_MAX_FILES, MAX_NEXTCLOUD_MAX_FILES, "maxFiles");
}

/**
 * Resolve the credential: `secrets.appPassword` is canonical, with
 * `secrets.password` / `secrets.token` accepted so generic credential stores
 * keep working.
 */
function resolveAppPassword(secrets: Record<string, string> | undefined): string | undefined {
  for (const key of ["appPassword", "password", "token"] as const) {
    const value = secrets?.[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function basicAuthorization(username: string, appPassword: string): string {
  const token = Buffer.from(`${username}:${appPassword}`, "utf8").toString("base64");
  return `Basic ${token}`;
}

// ---------------------------------------------------------------------------
// WebDAV Multi-Status parsing (zero dependencies)
// ---------------------------------------------------------------------------

/** One `<d:response>` entry of a Multi-Status body. */
export interface DavResource {
  /** Raw `href` exactly as the server sent it. */
  href: string;
  /** Path relative to the user's files root, decoded, no leading slash. */
  relPath: string;
  isCollection: boolean;
  etag?: string;
  lastModified?: string;
  contentLength?: number;
  ocId?: string;
}

const DAV_PREFIX = "(?:[A-Za-z0-9_.-]+:)?";
const RESPONSE_RE = new RegExp(
  `<${DAV_PREFIX}response\\b[^>]*>([\\s\\S]*?)<\\/${DAV_PREFIX}response\\s*>`,
  "gi",
);

function innerContent(block: string, tagName: string): string | undefined {
  const pattern = new RegExp(
    `<${DAV_PREFIX}${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${DAV_PREFIX}${tagName}\\s*>`,
    "i",
  );
  const match = pattern.exec(block);
  return match ? (match[1] as string) : undefined;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _match;
    })
    .replace(/&#(\d+);/g, (_match, digits: string) => {
      const code = Number.parseInt(digits, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _match;
    })
    .replace(/&amp;/g, "&");
}

function textContent(block: string, tagName: string): string | undefined {
  const raw = innerContent(block, tagName);
  if (raw === undefined) return undefined;
  const text = decodeXmlEntities(raw).trim();
  return text.length > 0 ? text : undefined;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Convert a DAV `href` into a path relative to the user's files root.
 *
 * Handles absolute and origin-relative hrefs, percent-encoded names and
 * servers that answer with a different username (returns `undefined` then, so
 * a foreign response is never ingested under the wrong account).
 */
export function relPathFromDavHref(href: string, username: string): string | undefined {
  let path = String(href ?? "").trim();
  if (path.length === 0) return undefined;
  if (/^https?:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      return undefined;
    }
  }
  const marker = "/remote.php/dav/files/";
  const index = path.indexOf(marker);
  if (index < 0) return undefined;
  const segments = path
    .slice(index + marker.length)
    .split("/")
    .map((segment) => decodeSegment(segment));
  const owner = segments[0] ?? "";
  if (owner !== username) return undefined;
  const relPath = segments.slice(1).join("/").replace(/\/+$/, "");
  return relPath;
}

/**
 * Parse a WebDAV `207 Multi-Status` body into flat resources.
 *
 * Only the standard DAV properties this connector asks for are read, and any
 * namespace prefix (`d:`, `D:`, none) is accepted.
 */
export function parseMultiStatus(xml: string, username: string): DavResource[] {
  const body = String(xml ?? "");
  const resources: DavResource[] = [];
  RESPONSE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RESPONSE_RE.exec(body)) !== null) {
    const block = match[1] as string;
    const href = textContent(block, "href");
    if (href === undefined) continue;
    const relPath = relPathFromDavHref(href, username);
    if (relPath === undefined) continue;
    const resourceType = innerContent(block, "resourcetype") ?? "";
    const rawLength = textContent(block, "getcontentlength");
    const contentLength =
      rawLength !== undefined && /^\d+$/.test(rawLength) ? Number(rawLength) : undefined;
    const resource: DavResource = {
      href,
      relPath,
      isCollection: /collection/i.test(resourceType),
    };
    const etag = textContent(block, "getetag");
    if (etag !== undefined) resource.etag = etag;
    const lastModified = textContent(block, "getlastmodified");
    if (lastModified !== undefined) resource.lastModified = lastModified;
    if (contentLength !== undefined) resource.contentLength = contentLength;
    const ocId = textContent(block, "id");
    if (ocId !== undefined) resource.ocId = ocId;
    resources.push(resource);
  }
  return resources;
}

/** Parse a WebDAV (RFC 1123) date into epoch milliseconds. */
export function parseHttpDate(value: unknown): number | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const parsed = Date.parse(value.trim());
  return Number.isFinite(parsed) ? Math.round(parsed) : undefined;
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

interface HttpSpec {
  method: string;
  url: string;
  authorization: string;
  headers?: Record<string, string>;
  body?: string;
  responseKind: "text" | "bytes";
}

interface HttpOutcome {
  status: number;
  text: string;
  bytes: Uint8Array;
}

/**
 * One authenticated request.
 *
 * The caller's `signal` is linked to a request-local controller so a timeout
 * and an operator abort both terminate the socket, and network errors are
 * scrubbed of every secret before they become a `CortexError`.
 */
async function httpRequest(
  context: RequestContext,
  spec: HttpSpec,
  signal: AbortSignal | undefined,
  secrets: Record<string, string>,
): Promise<HttpOutcome> {
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), context.timeoutMs);
  try {
    const headers: Record<string, string> = {
      Authorization: spec.authorization,
      ...spec.headers,
    };
    const response = await context.fetchImpl(spec.url, {
      method: spec.method,
      headers,
      signal: controller.signal,
      redirect: "follow",
      ...(spec.body !== undefined ? { body: spec.body } : {}),
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
      status: response.status,
      bytes,
      text: spec.responseKind === "bytes" ? "" : new TextDecoder("utf-8").decode(bytes),
    };
  } catch (error) {
    if (signal?.aborted) throw aborted();
    const raw = error instanceof Error ? error.message : String(error);
    throw failure(`Nextcloud request failed: ${scrubConnectorSecrets(raw, secrets)}`);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
  }
}

function statusMessage(status: number): string {
  if (status === 401) {
    return "Nextcloud rejected the credentials (HTTP 401). Check the username and regenerate the app password.";
  }
  if (status === 403) {
    return "Nextcloud denied access (HTTP 403). The app password may lack filesystem access.";
  }
  if (status === 404) {
    return "Nextcloud WebDAV endpoint not found (HTTP 404). Check the base URL and the username.";
  }
  if (status === 405) {
    return "Nextcloud does not allow this WebDAV method here (HTTP 405). Files access may be disabled.";
  }
  return `Nextcloud returned HTTP ${status}.`;
}

function davFilesRoot(base: string, username: string): string {
  return `${base}/remote.php/dav/files/${encodeURIComponent(username)}`;
}

function davPathUrl(base: string, username: string, relPath: string): string {
  const root = davFilesRoot(base, username);
  if (relPath.length === 0) return `${root}/`;
  const encoded = relPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${root}/${encoded}`;
}

// ---------------------------------------------------------------------------
// Cursor state (ETag / fingerprint map)
// ---------------------------------------------------------------------------

interface NextcloudCursorState {
  version: number;
  fingerprints: Record<string, string>;
}

function decodeCursorState(raw: string | undefined): NextcloudCursorState {
  const empty: NextcloudCursorState = { version: CURSOR_VERSION, fingerprints: {} };
  if (typeof raw !== "string" || raw.length === 0) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return empty;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
  const rawFingerprints = (parsed as { fingerprints?: unknown }).fingerprints;
  if (rawFingerprints === null || typeof rawFingerprints !== "object" || Array.isArray(rawFingerprints)) {
    return empty;
  }
  const fingerprints: Record<string, string> = {};
  for (const [path, fingerprint] of Object.entries(rawFingerprints as Record<string, unknown>)) {
    if (typeof fingerprint === "string" && fingerprint.length > 0) fingerprints[path] = fingerprint;
  }
  return { version: CURSOR_VERSION, fingerprints };
}

function encodeCursorState(state: NextcloudCursorState): string {
  const fingerprints: Record<string, string> = {};
  for (const path of Object.keys(state.fingerprints).sort()) {
    const fingerprint = state.fingerprints[path];
    if (typeof fingerprint === "string" && fingerprint.length > 0) fingerprints[path] = fingerprint;
  }
  return JSON.stringify({ v: state.version, fingerprints });
}

function normalizeEtag(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim().replace(/^W\//i, "").replace(/^"|"$/g, "");
  return text.length > 0 ? text : undefined;
}

/**
 * Fingerprint a file from its metadata alone.
 *
 * The ETag is authoritative when present; otherwise last-modified + size is
 * enough to detect an unchanged file without downloading it.
 */
function fingerprintFor(resource: {
  etag?: string;
  lastModified?: string;
  contentLength?: number;
}): string | undefined {
  const etag = normalizeEtag(resource.etag);
  if (etag !== undefined) return `etag:${etag}`;
  if (resource.lastModified !== undefined) {
    return `lm:${resource.lastModified}|size:${resource.contentLength ?? 0}`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Folder walk
// ---------------------------------------------------------------------------

interface WalkedFile {
  relPath: string;
  folder: string;
  etag?: string;
  lastModified?: string;
  contentLength?: number;
  ocId?: string;
}

interface WalkOptions {
  base: string;
  username: string;
  authorization: string;
  folders: string[];
  extensions: Set<string>;
  maxFiles: number;
  signal: AbortSignal;
  scrub: Record<string, string>;
}

function folderOf(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  return slash < 0 ? "/" : `/${relPath.slice(0, slash)}`;
}

function basenameOf(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  return slash < 0 ? relPath : relPath.slice(slash + 1);
}

async function propfindFolder(
  context: RequestContext,
  options: WalkOptions,
  relPath: string,
  depth: "0" | "1",
): Promise<HttpOutcome> {
  return httpRequest(
    context,
    {
      method: "PROPFIND",
      url: davPathUrl(options.base, options.username, relPath),
      authorization: options.authorization,
      headers: {
        Depth: depth,
        "Content-Type": "application/xml; charset=utf-8",
        Accept: "application/xml, text/xml",
      },
      body: PROPFIND_BODY,
      responseKind: "text",
    },
    options.signal,
    options.scrub,
  );
}

/**
 * Breadth-first walk of the configured folders with `PROPFIND Depth: 1`.
 *
 * `truncated` is set when a safety bound stopped the walk; the caller then
 * skips the deletion sweep, because an incomplete listing must never look
 * like "everything else was deleted upstream".
 */
async function walkFolders(
  context: RequestContext,
  options: WalkOptions,
): Promise<{
  files: WalkedFile[];
  truncated: boolean;
  uncertaintyReason?: "max_files" | "max_folders" | "max_depth" | "folder_failure" | "request_timeout";
}> {
  const files: WalkedFile[] = [];
  const queue: Array<{ path: string; depth: number }> = options.folders.map((path) => ({
    path,
    depth: 0,
  }));
  const visited = new Set<string>();
  let truncated = false;
  let uncertaintyReason:
    | "max_files"
    | "max_folders"
    | "max_depth"
    | "folder_failure"
    | "request_timeout"
    | undefined;

  while (queue.length > 0) {
    if (options.signal.aborted) throw aborted();
    const next = queue.shift();
    if (next === undefined) break;
    if (visited.has(next.path)) continue;
    if (visited.size >= MAX_WALK_FOLDERS) {
      truncated = true;
      uncertaintyReason = "max_folders";
      break;
    }
    visited.add(next.path);
    if (next.depth > MAX_WALK_DEPTH) {
      truncated = true;
      uncertaintyReason = uncertaintyReason ?? "max_depth";
      continue;
    }

    let outcome: HttpOutcome;
    try {
      outcome = await propfindFolder(context, options, next.path, "1");
    } catch (error) {
      if (options.signal.aborted) throw aborted();
      const message = error instanceof Error ? error.message : String(error);
      truncated = true;
      uncertaintyReason =
        uncertaintyReason ??
        (/timeout|timed out|abort/i.test(message) ? "request_timeout" : "folder_failure");
      continue;
    }
    // A folder that vanished (or was never shared) simply contributes nothing;
    // any files tracked under it are then retracted by the sweep.
    if (outcome.status === 404) continue;
    if (outcome.status >= 400) {
      // A partial folder failure degrades to an explicit partial enumeration
      // instead of aborting the whole sync (except credential rejection).
      if (outcome.status === 401 || outcome.status === 403) {
        throw failure(`Nextcloud WebDAV listing failed. ${statusMessage(outcome.status)}`);
      }
      truncated = true;
      uncertaintyReason = uncertaintyReason ?? "folder_failure";
      continue;
    }

    for (const resource of parseMultiStatus(outcome.text, options.username)) {
      if (resource.relPath === next.path) continue;
      if (resource.isCollection) {
        queue.push({ path: resource.relPath, depth: next.depth + 1 });
        continue;
      }
      // Out-of-scope file types are treated like a filter: a file that stops
      // matching is retracted by the sweep instead of lingering as evidence.
      if (!matchesExtensions(resource.relPath, options.extensions)) continue;
      if (files.length >= options.maxFiles) {
        truncated = true;
        uncertaintyReason = uncertaintyReason ?? "max_files";
        break;
      }
      const file: WalkedFile = { relPath: resource.relPath, folder: folderOf(resource.relPath) };
      if (resource.etag !== undefined) file.etag = resource.etag;
      if (resource.lastModified !== undefined) file.lastModified = resource.lastModified;
      if (resource.contentLength !== undefined) file.contentLength = resource.contentLength;
      if (resource.ocId !== undefined) file.ocId = resource.ocId;
      files.push(file);
    }
    if (truncated) break;
  }

  files.sort((left, right) => left.relPath.localeCompare(right.relPath));
  return {
    files,
    truncated,
    ...(uncertaintyReason !== undefined ? { uncertaintyReason } : {}),
  };
}

async function downloadFile(
  context: RequestContext,
  options: WalkOptions,
  relPath: string,
): Promise<Uint8Array | undefined> {
  const outcome = await httpRequest(
    context,
    {
      method: "GET",
      url: davPathUrl(options.base, options.username, relPath),
      authorization: options.authorization,
      headers: { Accept: "*/*" },
      responseKind: "bytes",
    },
    options.signal,
    options.scrub,
  );
  if (outcome.status === 404) return undefined;
  if (outcome.status >= 400) {
    throw failure(`Nextcloud download of /${relPath} failed. ${statusMessage(outcome.status)}`);
  }
  return outcome.bytes;
}

// ---------------------------------------------------------------------------
// Document rendering
// ---------------------------------------------------------------------------

/**
 * Render one Nextcloud file as contextual Markdown.
 *
 * The header carries the folder, the file name and the upstream modification
 * time so recall can answer "which note in /Projects?" even when the body never
 * mentions its own path. A file whose Markdown already opens with its own
 * `# Title` heading keeps it (no duplicated heading).
 */
export function renderNextcloudDocument(input: {
  title: string;
  folder: string;
  filename: string;
  modified?: string;
  markdown: string;
}): string {
  const meta = [
    `Folder: ${input.folder}`,
    `File: ${input.filename}`,
    input.modified !== undefined ? `Modified: ${input.modified}` : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join(" · ");
  let body = input.markdown.trim();
  const lines = body.split("\n");
  if (lines[0]?.trim() === `# ${input.title}`) {
    body = lines.slice(1).join("\n").trim();
  }
  const header = `# ${input.title}\n${meta}`;
  return body.length > 0 ? `${header}\n\n${body}` : `${header}\n\n(empty file)`;
}

// ---------------------------------------------------------------------------
// Delta sync
// ---------------------------------------------------------------------------

async function* fetchNextcloudDelta(
  context: RequestContext,
  config: NextcloudConfig,
  secrets: Record<string, string>,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal,
): AsyncIterable<ConnectorDeltaEvent> {
  validateNextcloudConfig(config);
  const base = normalizeNextcloudBaseUrl(config.baseUrl);
  const username = normalizeNextcloudUsername(config.username);
  const appPassword = resolveAppPassword(secrets);
  if (appPassword === undefined) {
    throw invalid("A Nextcloud app password is required");
  }
  const authorization = basicAuthorization(username, appPassword);
  const scrub: Record<string, string> = { ...secrets, appPassword };
  const host = new URL(base).host;
  const maxFileBytes = parsePositiveInteger(
    config.maxFileBytes,
    DEFAULT_NEXTCLOUD_MAX_FILE_BYTES,
    MAX_NEXTCLOUD_FILE_BYTES,
    "maxFileBytes",
  );
  const maxFiles = parsePositiveInteger(
    config.maxFiles,
    DEFAULT_NEXTCLOUD_MAX_FILES,
    MAX_NEXTCLOUD_MAX_FILES,
    "maxFiles",
  );

  const walkOptions: WalkOptions = {
    base,
    username,
    authorization,
    folders: resolveNextcloudFolders(config),
    extensions: resolveNextcloudExtensions(config),
    maxFiles,
    signal,
    scrub,
  };

  const prior = decodeCursorState(cursor.cursor);
  const nextState: NextcloudCursorState = { version: CURSOR_VERSION, fingerprints: {} };
  let walk: Awaited<ReturnType<typeof walkFolders>>;
  try {
    walk = await walkFolders(context, walkOptions);
  } catch (error) {
    if (signal.aborted) throw aborted();
    const message = error instanceof Error ? error.message : String(error);
    if (/\b40[13]\b|unauthorized|denied|invalid (?:api )?token|app password/i.test(message)) {
      throw error;
    }
    walk = {
      files: [],
      truncated: true,
      uncertaintyReason: /timeout|timed out|abort/i.test(message)
        ? "request_timeout"
        : "folder_failure",
    };
  }
  const { files, truncated, uncertaintyReason } = walk;
  const seen = new Set<string>();
  const emittedPaths = new Set<string>();

  for (const file of files) {
    if (signal.aborted) throw aborted();
    // Every file present upstream is "still there" even when its body is
    // skipped, so a skip must never look like a deletion.
    seen.add(file.relPath);

    const fingerprint = fingerprintFor(file);
    const storedHash = cursor.itemHashes[file.relPath];
    if (
      fingerprint !== undefined &&
      prior.fingerprints[file.relPath] === fingerprint &&
      typeof storedHash === "string"
    ) {
      // Unchanged ETag / fingerprint: skip before downloading the body.
      nextState.fingerprints[file.relPath] = fingerprint;
      continue;
    }

    if (file.contentLength !== undefined && file.contentLength > maxFileBytes) {
      // Too large for this configuration; leave the fingerprint unstored so a
      // raised limit picks the file up on the next run.
      continue;
    }

    const bytes = await downloadFile(context, walkOptions, file.relPath);
    if (bytes === undefined) {
      // Deleted between the listing and the download: let the sweep retract it.
      seen.delete(file.relPath);
      continue;
    }
    const bounded = bytes.byteLength > maxFileBytes ? bytes.subarray(0, maxFileBytes) : bytes;
    const filename = basenameOf(file.relPath);

    let parsed: ParsedDocument;
    try {
      parsed = await parseDocument(bounded, filename, { maxBytes: maxFileBytes });
    } catch {
      // A corrupt upstream file must not fail the whole run; it is retried on
      // the next sync because no fingerprint was stored.
      continue;
    }

    const title = parsed.title.trim().length > 0 ? parsed.title.trim() : filename;
    const content = renderNextcloudDocument({
      title,
      folder: file.folder,
      filename,
      ...(file.lastModified !== undefined ? { modified: file.lastModified } : {}),
      markdown: parsed.markdown,
    });
    const contentHash = sha256Hex(JSON.stringify(["nextcloud-v1", file.relPath, parsed.sha256]));

    const doc: ConnectorDocument = {
      externalId: file.relPath,
      sourceUri: `nextcloud://${host}/${username}/${file.relPath}`,
      title,
      content,
      contentHash,
      metadata: {
        ocId: file.ocId ?? null,
        etag: file.etag ?? null,
        folder: file.folder,
        filename,
        path: file.relPath,
        lastModified: file.lastModified ?? null,
        byteLength: parsed.byteLength,
        format: parsed.format,
        warnings: parsed.warnings.slice(0, 5),
      },
    };
    const validAt = parseHttpDate(file.lastModified);
    if (validAt !== undefined) doc.validAt = validAt;

    nextState.fingerprints[file.relPath] = fingerprint ?? `sha:${contentHash}`;
    emittedPaths.add(file.relPath);
    yield { kind: "upsert", doc };
  }

  if (!truncated) {
    // Reconciliation: anything the engine tracks but upstream no longer lists
    // was deleted or moved. `Object.keys` snapshots before the engine mutates
    // the shared cursor while consuming these events.
    for (const externalId of Object.keys(cursor.itemHashes)) {
      if (signal.aborted) throw aborted();
      if (seen.has(externalId)) continue;
      yield {
        kind: "delete",
        externalId,
        sourceUri: `nextcloud://${host}/${username}/${externalId}`,
      };
    }
    const observedItems = [...seen]
      .filter((relPath) => !emittedPaths.has(relPath))
      .map((relPath) => ({
        externalId: relPath,
        sourceUri: `nextcloud://${host}/${username}/${relPath}`,
        contentHash: cursor.itemHashes[relPath],
      }))
      .filter((item): item is { externalId: string; sourceUri: string; contentHash: string } =>
        typeof item.contentHash === "string" && item.contentHash.length > 0,
      );
    yield {
      kind: "sweep",
      sweepStatus: "complete",
      truncated: false,
      enumerationComplete: true,
      partialSweep: false,
      ...(observedItems.length > 0 ? { observedItems } : {}),
    };
  } else {
    // Incomplete walk: keep every known fingerprint so nothing is forgotten.
    for (const [relPath, fingerprint] of Object.entries(prior.fingerprints)) {
      if (nextState.fingerprints[relPath] === undefined) nextState.fingerprints[relPath] = fingerprint;
    }
    // Explicitly signal partial enumeration so unseen prior items are never
    // withdrawn and downstream freshness metadata says partial_sweep.
    yield {
      kind: "sweep",
      sweepStatus: "partial",
      truncated: true,
      enumerationComplete: false,
      partialSweep: true,
      uncertaintyReason: uncertaintyReason ?? "truncated_walk",
    };
  }

  cursor.cursor = encodeCursorState(nextState);
}

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

interface OcsUser {
  id?: string;
  displayName?: string;
}

function parseOcsUser(text: string): OcsUser | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const ocs = (parsed as { ocs?: unknown }).ocs;
  if (ocs === null || typeof ocs !== "object") return undefined;
  const data = (ocs as { data?: unknown }).data;
  if (data === null || typeof data !== "object") return undefined;
  const record = data as Record<string, unknown>;
  const user: OcsUser = {};
  if (typeof record.id === "string" && record.id.length > 0) user.id = record.id;
  const display =
    typeof record["display-name"] === "string"
      ? record["display-name"]
      : typeof record.displayname === "string"
        ? record.displayname
        : undefined;
  if (display !== undefined && display.length > 0) user.displayName = display;
  return user;
}

function connectedMessage(user: OcsUser | undefined, username: string): string {
  if (user?.displayName !== undefined && user.id !== undefined && user.displayName !== user.id) {
    return `Connected to Nextcloud as ${user.displayName} (${user.id})`;
  }
  if (user?.displayName !== undefined) return `Connected to Nextcloud as ${user.displayName}`;
  if (user?.id !== undefined) return `Connected to Nextcloud as ${user.id}`;
  return `Connected to Nextcloud WebDAV as ${username}`;
}

/**
 * Build the Nextcloud Sync plugin.
 *
 * `fetchImpl` and `timeoutMs` are injectable so hermetic tests can point the
 * connector at a local mock server and keep timeouts short.
 */
export function createNextcloudPlugin(
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): ConnectorPlugin<NextcloudConfig> {
  const fetchImpl: FetchImpl =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const context: RequestContext = { fetchImpl, timeoutMs };

  return {
    id: "nextcloud",
    label: "Nextcloud Sync",
    description:
      "Sync selected Nextcloud folders on a schedule using an app password: WebDAV listings drive an incremental, ETag-aware ingest with deletion detection.",
    configSchema: CONFIG_SCHEMA,
    validateConfig(config: NextcloudConfig): void {
      validateNextcloudConfig(config);
    },
    async verify(
      config: NextcloudConfig,
      secrets: Record<string, string>,
    ): Promise<ConnectorVerifyResult> {
      let base: string;
      let username: string;
      let appPassword: string | undefined;
      try {
        validateNextcloudConfig(config);
        base = normalizeNextcloudBaseUrl(config.baseUrl);
        username = normalizeNextcloudUsername(config.username);
        appPassword = resolveAppPassword(secrets);
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? stripCode(error.message) : "Invalid configuration.",
        };
      }
      if (appPassword === undefined) {
        return { ok: false, message: "A Nextcloud app password is required." };
      }
      const authorization = basicAuthorization(username, appPassword);
      const scrub: Record<string, string> = { ...secrets, appPassword };

      try {
        const ocs = await httpRequest(
          context,
          {
            method: "GET",
            url: `${base}/ocs/v2.php/cloud/user?format=json`,
            authorization,
            headers: { "OCS-APIRequest": "true", Accept: "application/json" },
            responseKind: "text",
          },
          undefined,
          scrub,
        );
        if (ocs.status === 200) {
          return {
            ok: true,
            statusCode: 200,
            message: connectedMessage(parseOcsUser(ocs.text), username),
          };
        }
        if (ocs.status === 401) {
          return { ok: false, statusCode: 401, message: statusMessage(401) };
        }
        if (ocs.status !== 403 && ocs.status !== 404) {
          return { ok: false, statusCode: ocs.status, message: statusMessage(ocs.status) };
        }

        // OCS disabled or restricted: prove the credential against WebDAV
        // itself with a `Depth: 0` PROPFIND on the user's files root.
        const dav = await httpRequest(
          context,
          {
            method: "PROPFIND",
            url: `${davFilesRoot(base, username)}/`,
            authorization,
            headers: {
              Depth: "0",
              "Content-Type": "application/xml; charset=utf-8",
              Accept: "application/xml, text/xml",
            },
            body: PROPFIND_BODY,
            responseKind: "text",
          },
          undefined,
          scrub,
        );
        if (dav.status === 207 || dav.status === 200) {
          return {
            ok: true,
            statusCode: dav.status,
            message: `Connected to Nextcloud WebDAV as ${username}`,
          };
        }
        return { ok: false, statusCode: dav.status, message: statusMessage(dav.status) };
      } catch (error) {
        return {
          ok: false,
          message: scrubConnectorSecrets(
            error instanceof Error ? stripCode(error.message) : String(error),
            scrub,
          ),
        };
      }
    },
    fetchDelta(
      config: NextcloudConfig,
      secrets: Record<string, string>,
      cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      return fetchNextcloudDelta(context, config, secrets, cursor, signal);
    },
  };
}

/** Default Nextcloud Sync connector instance registered by the default registry. */
export const nextcloudPlugin: ConnectorPlugin<NextcloudConfig> = createNextcloudPlugin();
