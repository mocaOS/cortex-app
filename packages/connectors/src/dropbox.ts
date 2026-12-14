/**
 * Dropbox Sync connector.
 *
 * Pure `fetch` against Dropbox's HTTP API, zero extra npm dependencies (the
 * only imports are `@mocaos/cortex-core`, `@mocaos/cortex-parsers` and the
 * connector contract itself).
 *
 * Design notes:
 *
 * - **OAuth PKCE, no client secret.** Dropbox scoped apps with PKCE have no
 *   app secret anywhere. An operator can paste a short-lived access token, or —
 *   the durable path — store a `refreshToken` and the app's `appKey`; the
 *   connector mints a fresh access token on every sync via
 *   `POST /oauth2/token` (`grant_type=refresh_token`), sending `client_id`
 *   only.
 * - **Native change feed, not mtime polling.** `fetchDelta()` uses
 *   `/2/files/list_folder` for the first run (recursive, `include_deleted`)
 *   and persists Dropbox's opaque cursor; every later run calls
 *   `/2/files/list_folder/continue` and therefore only sees what changed.
 *   One cursor per configured folder is kept so adding a folder does not
 *   re-download the others.
 * - **Unchanged files are not downloaded.** The change feed carries Dropbox's
 *   `content_hash` (and `rev`), which is compared against the persisted cursor
 *   before a `POST /2/files/download` is issued.
 * - **Deleted entries retract exactly.** Dropbox reports `".tag": "deleted"`
 *   with a `path_lower`; the connector emits a `delete` only for paths it
 *   previously tracked, with `sourceUri = "dropbox://" + path_lower`, which the
 *   engine retracts by exact URI (never a substring prefix).
 * - **Parsing is shared.** Downloaded bytes go through `parseDocument()`, so
 *   PDF/DOCX/HTML/Markdown/… all become clean Markdown with the same title and
 *   warning semantics as every other ingestion path.
 * - `server_modified` (falling back to `client_modified`) becomes `validAt`, so
 *   recalled evidence keeps its upstream temporal position.
 */

import { CortexError, sha256Hex } from "@mocaos/cortex-core";
import { parseDocument, SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS } from "@mocaos/cortex-parsers";

import { assertNoConfigSecrets, scrubConnectorSecrets } from "./store.ts";
import type {
  ConnectorDeltaEvent,
  ConnectorDocument,
  ConnectorFieldSpec,
  ConnectorPlugin,
  ConnectorSyncCursor,
  ConnectorVerifyResult,
} from "./types.ts";

export interface DropboxConfig {
  /** Dropbox folder paths (`"/Knowledge"`), normalized and deduplicated. */
  folders?: string[];
  /** Public app key of the scoped PKCE Dropbox app (refresh-token flows). */
  appKey?: string;
  /** Optional extension allowlist; empty means supported document formats. */
  extensions?: string[];
  /** Per-file download ceiling in bytes (default {@link DEFAULT_DROPBOX_MAX_FILE_BYTES}). */
  maxFileBytes?: number;
  /** API host override, for a self-hosted proxy or hermetic tests. */
  apiBaseUrl?: string;
  /** Content host override (file downloads), for a proxy or hermetic tests. */
  contentBaseUrl?: string;
}

/** Dropbox JSON API host (`list_folder`, `get_current_account`, …). */
export const DEFAULT_DROPBOX_API_BASE_URL = "https://api.dropboxapi.com";

/** Dropbox content host (`/2/files/download`). */
export const DEFAULT_DROPBOX_CONTENT_BASE_URL = "https://content.dropboxapi.com";

/** Default per-file ceiling: 25 MiB is far above any institutional document. */
export const DEFAULT_DROPBOX_MAX_FILE_BYTES = 25 * 1024 * 1024;

/**
 * Formats `parseDocument()` understands. Used when `extensions` is empty so a
 * folder full of images, videos and archives does not flood the graph with
 * binary noise. Derived from the parser's single authoritative extension list,
 * so `.xlsx` / `.xml` can never drift out of the connector; configuring
 * `extensions` overrides it.
 */
export const DEFAULT_DROPBOX_EXTENSIONS: readonly string[] = [...SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS];

const DEFAULT_TIMEOUT_MS = 30_000;

/** Safety bound for change-feed pagination against a misbehaving upstream. */
const MAX_PAGES = 1_000;

/** Version marker for the multi-folder cursor envelope. */
const CURSOR_ENVELOPE_VERSION = 1;

const CONFIG_SCHEMA: readonly ConnectorFieldSpec[] = [
  {
    key: "folders",
    label: "Folders",
    type: "csv",
    placeholder: "/Knowledge, /Specs",
    description:
      "Comma-separated Dropbox folder paths to sync recursively. Leave empty to sync the whole Dropbox.",
  },
  {
    key: "appKey",
    label: "Dropbox app key",
    type: "text",
    description:
      "Public app key of your scoped Dropbox app. Needed only for the refresh-token flow — there is no app secret (OAuth PKCE).",
  },
  {
    key: "accessToken",
    label: "Access token",
    type: "secret",
    description:
      "OAuth access token with files.content.read. Optional when a refresh token is provided. Encrypted at rest (AES-256-GCM).",
  },
  {
    key: "refreshToken",
    label: "Refresh token",
    type: "secret",
    description:
      "Long-lived refresh token from the PKCE consent flow. Combined with the app key, it mints a fresh access token on every sync.",
  },
  {
    key: "extensions",
    label: "Only these file types",
    type: "csv",
    placeholder: "md, pdf, docx",
    description:
      "Optional comma-separated extension allowlist (no dots). Empty syncs every parsed document format.",
  },
];

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

function aborted(): CortexError {
  return new CortexError("aborted", "Sync aborted");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stripCode(message: string): string {
  return message.replace(/^[a-z_]+:\s*/i, "");
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function numericValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseJsonOrUndefined(text: string): unknown {
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Config parsing (shared by the form, the API and `validateConfig`)
// ---------------------------------------------------------------------------

function csvEntries(value: unknown, label: string): string[] {
  if (value === undefined || value === null || value === "") return [];
  const source: unknown[] = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [value];
  const out: string[] = [];
  for (const entry of source) {
    if (typeof entry !== "string") {
      throw invalid(`${label} entries must be strings`);
    }
    for (const part of entry.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
  }
  return out;
}

/**
 * Normalize Dropbox folder paths.
 *
 * Accepts a UI csv string (`"/Knowledge, /Specs"`), an array, or neither.
 * Paths are forced to a leading slash, lose trailing slashes, deduplicate
 * case-insensitively (Dropbox paths are case-insensitive) and represent the
 * root as `""`.
 */
export function parseDropboxFolders(value: unknown): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of csvEntries(value, "folders")) {
    let path = entry.replace(/\/+$/, "");
    if (path === "/") path = "";
    if (path.length > 0 && !path.startsWith("/")) path = `/${path}`;
    const key = path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}

/**
 * Normalize the extension allowlist: lower-case, no leading dot or `*`.
 */
export function parseDropboxExtensions(value: unknown): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of csvEntries(value, "extensions")) {
    const extension = entry.replace(/^\*?\.?/, "").toLowerCase();
    if (extension.length === 0) continue;
    if (seen.has(extension)) continue;
    seen.add(extension);
    out.push(extension);
  }
  return out;
}

/** Parse `maxFileBytes`, rejecting zero/negative/non-integer values. */
export function parseDropboxMaxFileBytes(value: unknown): number {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_DROPBOX_MAX_FILE_BYTES;
  }
  const parsed = numericValue(value);
  if (parsed === undefined || !Number.isInteger(parsed) || parsed <= 0) {
    throw invalid("maxFileBytes must be a positive integer");
  }
  return parsed;
}

/**
 * Normalize an API/content base URL to `scheme://host[:port][/path]` without a
 * trailing slash. Rejects non-HTTP schemes and query strings/fragments.
 */
export function normalizeDropboxBaseUrl(
  raw: unknown,
  fallback: string,
  label: string,
): string {
  const value = typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : fallback;
  if (!/^https?:\/\//i.test(value)) {
    throw invalid(`${label} must start with http:// or https://`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid(`${label} is not a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid(`${label} must start with http:// or https://`);
  }
  if (url.hostname.length === 0) throw invalid(`${label} must contain a host`);
  if (url.search.length > 0 || url.hash.length > 0) {
    throw invalid(`${label} must not contain a query string or fragment`);
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

function resolveApiBase(config: DropboxConfig): string {
  return normalizeDropboxBaseUrl(
    config.apiBaseUrl,
    DEFAULT_DROPBOX_API_BASE_URL,
    "apiBaseUrl",
  );
}

function resolveContentBase(config: DropboxConfig): string {
  return normalizeDropboxBaseUrl(
    config.contentBaseUrl,
    DEFAULT_DROPBOX_CONTENT_BASE_URL,
    "contentBaseUrl",
  );
}

function resolveFolders(config: DropboxConfig): string[] {
  const folders = parseDropboxFolders(config.folders);
  // No selection means "everything": Dropbox's root folder is the empty path.
  return folders.length > 0 ? folders : [""];
}

function resolveExtensions(config: DropboxConfig): Set<string> {
  const configured = parseDropboxExtensions(config.extensions);
  return new Set(configured.length > 0 ? configured : DEFAULT_DROPBOX_EXTENSIONS);
}

function resolveAppKey(config: DropboxConfig): string {
  if (config.appKey === undefined || config.appKey === null) return "";
  if (typeof config.appKey !== "string") throw invalid("appKey must be a string");
  return config.appKey.trim();
}

function validateDropboxConfig(config: DropboxConfig): void {
  if (config === null || typeof config !== "object") throw invalid("config must be an object");
  const record = config as unknown as Record<string, unknown>;
  assertNoConfigSecrets(record);
  // `accessToken`/`refreshToken` do not match the store's generic secret-key
  // shape, so reject them explicitly: a plaintext token in `config_json`
  // would otherwise be echoed back by the source listing.
  for (const key of ["accessToken", "refreshToken"] as const) {
    const value = record[key];
    if (value !== undefined && value !== null && String(value).length > 0) {
      throw invalid(`${key} must be supplied in secrets, not config`);
    }
  }
  parseDropboxFolders(config.folders);
  parseDropboxExtensions(config.extensions);
  parseDropboxMaxFileBytes(config.maxFileBytes);
  resolveAppKey(config);
  resolveApiBase(config);
  resolveContentBase(config);
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

interface HttpResult {
  status: number;
  body: unknown;
  text: string;
  bytes?: Uint8Array;
}

type FetchImpl = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

interface RequestContext {
  fetchImpl: FetchImpl;
  timeoutMs: number;
}

interface RequestOptions {
  method?: "GET" | "POST";
  token?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  binary?: boolean;
  scrub?: Record<string, string>;
}

function abortedError(): CortexError {
  return aborted();
}

/**
 * One HTTP request with the caller's abort signal linked to a request-local
 * timeout controller, so a timeout and an operator abort both terminate the
 * socket. Network errors are scrubbed of credentials before becoming a
 * `CortexError`.
 */
async function performRequest(
  context: RequestContext,
  url: string,
  options: RequestOptions,
): Promise<HttpResult> {
  const controller = new AbortController();
  const signal = options.signal;
  const forwardAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), context.timeoutMs);
  try {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.token !== undefined && options.token.length > 0) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    const response = await context.fetchImpl(url, {
      method: options.method ?? "GET",
      headers,
      ...(options.body !== undefined ? { body: options.body } : {}),
      signal: controller.signal,
      redirect: "follow",
    });
    if (options.binary === true) {
      const buffer = await response.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const text = bytes.byteLength > 0 ? new TextDecoder("utf-8").decode(bytes) : "";
      return {
        status: response.status,
        body: parseJsonOrUndefined(text),
        text,
        bytes,
      };
    }
    const text = await response.text();
    return { status: response.status, body: parseJsonOrUndefined(text), text };
  } catch (error) {
    if (signal?.aborted) throw abortedError();
    if (controller.signal.aborted) {
      throw new CortexError(
        "connector_sync_failed",
        `Dropbox request timed out after ${context.timeoutMs}ms.`,
      );
    }
    throw new CortexError(
      "connector_sync_failed",
      `Dropbox request failed: ${scrubConnectorSecrets(errorMessage(error), options.scrub)}`,
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
  }
}

function statusMessage(status: number): string {
  if (status === 401) return "Dropbox rejected the access token (HTTP 401).";
  if (status === 403) {
    return "Dropbox denied access (HTTP 403). Check the app's files.content.read scope.";
  }
  if (status === 409) return "Dropbox could not satisfy the request (HTTP 409).";
  if (status === 429) return "Dropbox rate-limited the request (HTTP 429). Retry later.";
  return `Dropbox returned HTTP ${status}.`;
}

function errorDetail(body: unknown): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  for (const key of ["error_summary", "error_description"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  const error = record.error;
  if (typeof error === "string" && error.trim().length > 0) return error.trim();
  return undefined;
}

function failureDetail(body: unknown, scrub: Record<string, string> | undefined): string {
  const detail = errorDetail(body);
  return detail === undefined ? "" : ` (${scrubConnectorSecrets(detail, scrub)})`;
}

function bodyContains(body: unknown, needles: readonly string[]): boolean {
  if (body === null || typeof body !== "object") return false;
  let text: string;
  try {
    text = JSON.stringify(body);
  } catch {
    return false;
  }
  return needles.some((needle) => text.includes(needle));
}

/** Dropbox reports a vanished file mid-sync with 409 `path/not_found`. */
function isMissingFile(body: unknown): boolean {
  const detail = errorDetail(body) ?? "";
  if (/not_found|not_file|path_lookup/i.test(detail)) return true;
  return bodyContains(body, ['"not_found"', '"not_file"']);
}

/** Dropbox invalidates a cursor with 409 `reset`; restart from scratch. */
function isCursorReset(body: unknown): boolean {
  const detail = errorDetail(body) ?? "";
  if (/\breset\b/i.test(detail)) return true;
  return bodyContains(body, ['"reset"']);
}

// ---------------------------------------------------------------------------
// Token resolution (access token or PKCE refresh-token exchange)
// ---------------------------------------------------------------------------

async function exchangeRefreshToken(
  context: RequestContext,
  apiBase: string,
  appKey: string,
  refreshToken: string,
  signal: AbortSignal | undefined,
  secretValues: Record<string, string>,
): Promise<string> {
  // Public PKCE app: `client_id` only. A client secret does not exist, so none
  // is ever sent.
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: appKey,
  }).toString();
  const response = await performRequest(context, `${apiBase}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    ...(signal !== undefined ? { signal } : {}),
    scrub: secretValues,
  });
  if (response.status >= 400) {
    throw new CortexError(
      "connector_sync_failed",
      `Dropbox token refresh failed (HTTP ${response.status})` +
        `${failureDetail(response.body, secretValues)}. ` +
        "Re-run the Dropbox consent flow or paste a fresh access token.",
    );
  }
  const token =
    response.body !== null && typeof response.body === "object"
      ? stringValue((response.body as { access_token?: unknown }).access_token).trim()
      : "";
  if (token.length === 0) {
    throw new CortexError(
      "connector_sync_failed",
      "Dropbox token refresh returned no access token.",
    );
  }
  return token;
}

async function resolveAccessToken(
  context: RequestContext,
  config: DropboxConfig,
  secrets: Record<string, string> | undefined,
  signal: AbortSignal | undefined,
): Promise<string> {
  const values = secrets ?? {};
  const refreshToken = stringValue(values.refreshToken).trim();
  const accessToken = (stringValue(values.accessToken) || stringValue(values.token)).trim();
  const appKey = resolveAppKey(config);

  // The durable path wins: a refresh token + app key mints a fresh token.
  if (refreshToken.length > 0 && appKey.length > 0) {
    return exchangeRefreshToken(
      context,
      resolveApiBase(config),
      appKey,
      refreshToken,
      signal,
      values,
    );
  }
  if (accessToken.length > 0) return accessToken;
  throw invalid(
    "Dropbox credentials are missing: provide an accessToken, or a refreshToken together with the app key.",
  );
}

// ---------------------------------------------------------------------------
// Change feed
// ---------------------------------------------------------------------------

interface DropboxListPage {
  entries: unknown[];
  cursor: string;
  hasMore: boolean;
}

function toListPage(body: unknown): DropboxListPage | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  const cursor = stringValue(record.cursor).trim();
  if (cursor.length === 0) return undefined;
  return {
    entries: Array.isArray(record.entries) ? record.entries : [],
    cursor,
    hasMore: record.has_more === true,
  };
}

interface FolderFeedPage {
  page: DropboxListPage;
  /** True while walking a folder's initial snapshot (not its event stream). */
  snapshot: boolean;
  /** True on the first page of a snapshot restarted after a 409 `reset`. */
  reset: boolean;
}

/**
 * Walk one folder's change feed, one page at a time.
 *
 * `startCursor === undefined` begins with `/2/files/list_folder`; otherwise the
 * saved cursor is resumed with `/2/files/list_folder/continue`. Both paths
 * follow `has_more`. A 409 `reset` (Dropbox invalidated the cursor) restarts
 * the folder from a fresh initial listing instead of failing the sync; the
 * restarted snapshot is flagged so the caller can reconcile tracked paths that
 * no longer exist upstream.
 */
async function* listFolderPages(
  context: RequestContext,
  apiBase: string,
  token: string,
  folder: string,
  startCursor: string | undefined,
  signal: AbortSignal,
  secretValues: Record<string, string>,
): AsyncGenerator<FolderFeedPage> {
  const display = folder.length > 0 ? folder : "/";
  let cursor = startCursor;
  let snapshot = cursor === undefined;
  let reset = false;
  for (let guard = 0; guard < MAX_PAGES; guard += 1) {
    if (signal.aborted) throw abortedError();
    const response =
      cursor === undefined
        ? await performRequest(context, `${apiBase}/2/files/list_folder`, {
            method: "POST",
            token,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: folder, recursive: true, include_deleted: true }),
            signal,
            scrub: secretValues,
          })
        : await performRequest(context, `${apiBase}/2/files/list_folder/continue`, {
            method: "POST",
            token,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cursor }),
            signal,
            scrub: secretValues,
          });

    if (cursor !== undefined && response.status === 409 && isCursorReset(response.body)) {
      cursor = undefined;
      snapshot = true;
      reset = true;
      continue;
    }
    if (response.status >= 400) {
      throw new CortexError(
        "connector_sync_failed",
        `Dropbox change feed failed for ${display}. ${statusMessage(response.status)}` +
          failureDetail(response.body, secretValues),
      );
    }
    const page = toListPage(response.body);
    if (page === undefined) {
      throw new CortexError(
        "connector_sync_failed",
        `Dropbox change feed returned an unexpected payload for ${display}.`,
      );
    }
    yield { page, snapshot, reset };
    reset = false;
    if (!page.hasMore) return;
    cursor = page.cursor;
  }
  throw new CortexError(
    "connector_sync_failed",
    `Dropbox change feed exceeded ${MAX_PAGES} pages for ${display}.`,
  );
}

// ---------------------------------------------------------------------------
// Cursor envelope
// ---------------------------------------------------------------------------

interface CursorEnvelope {
  v: number;
  cursors: Record<string, string>;
}

/**
 * Decode the persisted watermark into per-folder Dropbox cursors.
 *
 * The engine stores one opaque string. With one folder (the common case) that
 * string is the Dropbox cursor itself; with several it is a small JSON
 * envelope. A bare string is accepted for a multi-folder config too (it is
 * attributed to the first folder) so a config change never loses progress.
 */
function decodeCursors(
  raw: string | undefined,
  folders: readonly string[],
): Map<string, string> {
  const cursors = new Map<string, string>();
  if (raw === undefined || raw.length === 0) return cursors;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const envelope = parsed as Partial<CursorEnvelope>;
      const record = envelope.cursors;
      if (record !== null && typeof record === "object" && !Array.isArray(record)) {
        for (const [folder, value] of Object.entries(record as Record<string, unknown>)) {
          if (typeof value !== "string" || value.length === 0) continue;
          const normalized = parseDropboxFolders(folder)[0] ?? "";
          cursors.set(normalized, value);
        }
        return cursors;
      }
    }
  } catch {
    // Not our envelope: a plain Dropbox cursor.
  }
  if (folders.length > 0) cursors.set(folders[0] as string, raw);
  return cursors;
}

/**
 * Encode per-folder cursors for the engine's single `cursor` slot: a clean
 * Dropbox cursor string for one folder, a versioned JSON envelope otherwise.
 */
function encodeCursors(cursors: Map<string, string>): string {
  const entries = [...cursors.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const first = entries[0];
  if (entries.length === 1 && first !== undefined) return first[1];
  const record: Record<string, string> = {};
  for (const [folder, cursor] of entries) record[folder] = cursor;
  return JSON.stringify({ v: CURSOR_ENVELOPE_VERSION, cursors: record } satisfies CursorEnvelope);
}

// ---------------------------------------------------------------------------
// Entries → documents
// ---------------------------------------------------------------------------

interface EntryPath {
  pathLower: string;
  pathDisplay: string;
  name: string;
}

function entryPath(entry: Record<string, unknown>): EntryPath | undefined {
  const pathDisplay = stringValue(entry.path_display).trim();
  const pathLower = (stringValue(entry.path_lower).trim() || pathDisplay.toLowerCase()).trim();
  if (pathLower.length === 0) return undefined;
  const name =
    stringValue(entry.name).trim() ||
    pathLower.split("/").filter((part) => part.length > 0).pop() ||
    pathLower;
  return { pathLower, pathDisplay: pathDisplay.length > 0 ? pathDisplay : pathLower, name };
}

function entryTag(entry: Record<string, unknown>): string {
  return stringValue(entry[".tag"]).trim().toLowerCase();
}

/** File metadata (newer API always tags it; older fixtures carry `rev`). */
function isFileEntry(entry: Record<string, unknown>): boolean {
  const tag = entryTag(entry);
  return tag === "file" || (tag.length === 0 && typeof entry.rev === "string");
}

/** True when a tracked file key lives inside a folder (recursively). */
function keyInFolder(key: string, folder: string): boolean {
  if (folder.length === 0) return true;
  const prefix = folder.toLowerCase();
  return key === prefix || key.startsWith(`${prefix}/`);
}

/**
 * The change-feed fingerprint used to skip a download.
 *
 * Dropbox's `content_hash` is stable across metadata-only revisions; `rev` is
 * the fallback. Prefixing keeps it visibly distinct from a parsed-content
 * hash and makes the persisted cursor self-describing.
 */
function entryFingerprint(entry: Record<string, unknown>): string | undefined {
  const contentHash = stringValue(entry.content_hash).trim();
  if (contentHash.length > 0) return `dropbox:${contentHash}`;
  const rev = stringValue(entry.rev).trim();
  if (rev.length > 0) return `dropbox:rev:${rev}`;
  return undefined;
}

function extensionOf(name: string): string {
  const index = name.lastIndexOf(".");
  if (index <= 0 || index === name.length - 1) return "";
  return name.slice(index + 1).toLowerCase();
}

/**
 * Parse an ISO-8601 Dropbox timestamp (epoch ms). Epoch seconds/ms numbers are
 * accepted for fixtures. Unparseable values yield `undefined` rather than a
 * bogus `1970` validity.
 */
export function parseDropboxDate(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const parsed = Date.parse(value.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

function targetFolders(entry: EntryPath, folders: readonly string[]): string {
  for (const folder of folders) {
    if (folder.length === 0) return "";
    if (
      entry.pathLower === folder.toLowerCase() ||
      entry.pathLower.startsWith(`${folder.toLowerCase()}/`)
    ) {
      return folder;
    }
  }
  return folders[0] ?? "";
}

function accountName(body: unknown): string {
  if (body === null || typeof body !== "object") return "unknown account";
  const record = body as Record<string, unknown>;
  const name = record.name;
  if (name !== null && typeof name === "object" && !Array.isArray(name)) {
    const display = stringValue((name as Record<string, unknown>).display_name).trim();
    if (display.length > 0) return display;
  }
  const email = stringValue(record.email).trim();
  if (email.length > 0) return email;
  const accountId = stringValue(record.account_id).trim();
  if (accountId.length > 0) return accountId;
  return "unknown account";
}

async function* fetchDropboxDelta(
  context: RequestContext,
  config: DropboxConfig,
  secrets: Record<string, string>,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal,
): AsyncIterable<ConnectorDeltaEvent> {
  const apiBase = resolveApiBase(config);
  const contentBase = resolveContentBase(config);
  const folders = resolveFolders(config);
  const extensions = resolveExtensions(config);
  const maxFileBytes = parseDropboxMaxFileBytes(config.maxFileBytes);
  const secretValues = secrets ?? {};
  const token = await resolveAccessToken(context, config, secretValues, signal);

  // Never mutate the persisted cursor until every folder completed. The engine
  // only saves on a clean pass, but keeping this local makes direct callers
  // (tests, CLI) equally safe.
  const previous = decodeCursors(cursor.cursor, folders);
  const next = new Map(previous);

  for (const folder of folders) {
    const startCursor = previous.get(folder);
    // Paths seen in a snapshot restarted after a 409 `reset`. Once the snapshot
    // is exhausted, anything still tracked under the folder but absent from it
    // was permanently deleted upstream (or compacted out of the change feed).
    let resetLivePaths: Set<string> | undefined;
    for await (const feed of listFolderPages(
      context,
      apiBase,
      token,
      folder,
      startCursor,
      signal,
      secretValues,
    )) {
      if (feed.reset) resetLivePaths = new Set<string>();
      if (resetLivePaths !== undefined && feed.snapshot) {
        for (const raw of feed.page.entries) {
          if (raw === null || typeof raw !== "object") continue;
          const entry = raw as Record<string, unknown>;
          if (!isFileEntry(entry)) continue;
          const live = entryPath(entry);
          if (live !== undefined) resetLivePaths.add(live.pathLower);
        }
      }

      for (const raw of feed.page.entries) {
        if (signal.aborted) throw abortedError();
        if (raw === null || typeof raw !== "object") continue;
        const entry = raw as Record<string, unknown>;
        const tag = entryTag(entry);

        if (tag === "deleted") {
          const path = entryPath(entry);
          if (path === undefined) continue;
          // Dropbox reports a deleted *folder* as one entry: retract every
          // tracked descendant too (`/k/old` covers `/k/old/a.md` and
          // `/k/old/sub/b.md`). Only paths we actually ingested are eligible;
          // Dropbox also reports deletions of files that never matched.
          const prefix = `${path.pathLower}/`;
          const removed = Object.keys(cursor.itemHashes)
            .filter((key) => key === path.pathLower || key.startsWith(prefix))
            .sort();
          for (const key of removed) {
            delete cursor.itemHashes[key];
            yield { kind: "delete", externalId: key, sourceUri: `dropbox://${key}` };
          }
          continue;
        }

        // Folders (and any other non-file metadata) carry no content.
        if (tag === "folder") continue;
        if (!isFileEntry(entry)) continue;

        const path = entryPath(entry);
        if (path === undefined) continue;
        if (entry.is_downloadable === false) continue;
        if (!extensions.has(extensionOf(path.name))) continue;

        const fingerprint = entryFingerprint(entry);
        const prior = cursor.itemHashes[path.pathLower];
        if (fingerprint !== undefined && prior === fingerprint) continue;

        const size = numericValue(entry.size);
        if (size !== undefined && size > maxFileBytes) continue;

        const response = await performRequest(context, `${contentBase}/2/files/download`, {
          method: "POST",
          token,
          headers: { "Dropbox-API-Arg": JSON.stringify({ path: path.pathLower }) },
          signal,
          binary: true,
          scrub: secretValues,
        });
        if (response.status === 401) {
          throw new CortexError("connector_sync_failed", statusMessage(401));
        }
        // The file changed or vanished between the feed and the download: the
        // next feed page will carry the authoritative revision.
        if (response.status === 409 && isMissingFile(response.body)) continue;
        if (response.status >= 400) {
          throw new CortexError(
            "connector_sync_failed",
            `Dropbox download failed for ${path.pathDisplay}. ${statusMessage(response.status)}` +
              failureDetail(response.body, secretValues),
          );
        }

        const bytes = response.bytes ?? new Uint8Array();
        if (bytes.byteLength > maxFileBytes) continue;

        let title = path.name;
        let markdown = "";
        let format: string = "text";
        let warnings: string[] = [];
        let parserMetadata: Record<string, unknown> = {};
        try {
          const parsed = await parseDocument(bytes, path.name);
          title = parsed.title.trim().length > 0 ? parsed.title.trim() : path.name;
          markdown = parsed.markdown;
          format = parsed.format;
          warnings = parsed.warnings;
          parserMetadata = parsed.metadata;
        } catch {
          // A corrupt PDF/Office file must not fail the whole folder sync.
          continue;
        }

        const contentHash = fingerprint ?? sha256Hex(markdown);
        const doc: ConnectorDocument = {
          externalId: path.pathLower,
          sourceUri: `dropbox://${path.pathLower}`,
          title,
          content: markdown,
          contentHash,
          metadata: {
            dropboxId: stringValue(entry.id) || null,
            path: path.pathDisplay,
            pathLower: path.pathLower,
            folder: targetFolders(path, folders),
            rev: stringValue(entry.rev) || null,
            contentHash: stringValue(entry.content_hash) || null,
            size: size ?? bytes.byteLength,
            serverModified: stringValue(entry.server_modified) || null,
            clientModified: stringValue(entry.client_modified) || null,
            format,
            warnings,
            ...parserMetadata,
          },
        };
        const validAt = parseDropboxDate(
          entry.server_modified ?? entry.client_modified,
        );
        if (validAt !== undefined) doc.validAt = validAt;

        // Record the fingerprint only after the consumer processed the event:
        // the engine reads `itemHashes[externalId]` before applying an upsert,
        // so mutating it ahead of the yield would make every fresh document
        // look unchanged and skip the ingest.
        yield { kind: "upsert", doc };
        cursor.itemHashes[path.pathLower] = contentHash;
      }
      next.set(folder, feed.page.cursor);
    }

    if (resetLivePaths !== undefined) {
      // The restarted snapshot is authoritative for this folder: every tracked
      // path that is not in it disappeared while the cursor was invalid.
      for (const key of Object.keys(cursor.itemHashes).sort()) {
        if (!keyInFolder(key, folder)) continue;
        if (resetLivePaths.has(key)) continue;
        delete cursor.itemHashes[key];
        yield { kind: "delete", externalId: key, sourceUri: `dropbox://${key}` };
      }
    }
  }

  cursor.cursor = encodeCursors(next);
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * Build the Dropbox Sync plugin.
 *
 * `fetchImpl` and `timeoutMs` are injectable so hermetic tests can point the
 * connector at a local mock server and keep timeouts short.
 */
export function createDropboxPlugin(
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): ConnectorPlugin<DropboxConfig> {
  const fetchImpl: FetchImpl =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const context: RequestContext = { fetchImpl, timeoutMs };

  return {
    id: "dropbox",
    label: "Dropbox Sync",
    description:
      "Sync selected Dropbox folders via Dropbox's incremental change feed.",
    configSchema: CONFIG_SCHEMA,
    validateConfig(config: DropboxConfig): void {
      validateDropboxConfig(config);
    },
    async verify(
      config: DropboxConfig,
      secrets: Record<string, string>,
    ): Promise<ConnectorVerifyResult> {
      let apiBase: string;
      try {
        validateDropboxConfig(config);
        apiBase = resolveApiBase(config);
      } catch (error) {
        return { ok: false, message: stripCode(errorMessage(error)) };
      }
      const secretValues = secrets ?? {};
      let token: string;
      try {
        token = await resolveAccessToken(context, config, secretValues, undefined);
      } catch (error) {
        return {
          ok: false,
          message: scrubConnectorSecrets(stripCode(errorMessage(error)), secretValues),
        };
      }
      try {
        const response = await performRequest(
          context,
          `${apiBase}/2/users/get_current_account`,
          {
            method: "POST",
            token,
            headers: { "Content-Type": "application/json" },
            body: "null",
            scrub: secretValues,
          },
        );
        if (response.status === 200) {
          return {
            ok: true,
            statusCode: 200,
            message: `Connected to Dropbox (${accountName(response.body)})`,
          };
        }
        return {
          ok: false,
          statusCode: response.status,
          message: scrubConnectorSecrets(statusMessage(response.status), secretValues),
        };
      } catch (error) {
        return {
          ok: false,
          message: scrubConnectorSecrets(stripCode(errorMessage(error)), secretValues),
        };
      }
    },
    fetchDelta(
      config: DropboxConfig,
      secrets: Record<string, string>,
      cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      validateDropboxConfig(config);
      return fetchDropboxDelta(context, config, secrets ?? {}, cursor, signal);
    },
  };
}

/** Default Dropbox connector instance, ready to register. */
export const dropboxPlugin: ConnectorPlugin<DropboxConfig> = createDropboxPlugin();
