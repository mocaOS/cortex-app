/**
 * Google Drive Sync connector.
 *
 * Mirrors Cortex v1's "Google Drive Sync": share a folder with a Google
 * Service Account, paste its JSON key, and the connector syncs everything the
 * service account can see — no OAuth consent screen, no redirect URI, no
 * per-user refresh-token circus.
 *
 * - Zero extra npm dependencies: the RS256 service-account assertion is signed
 *   with `node:crypto` (`createSign("RSA-SHA256")`) and exchanged for a bearer
 *   token at Google's token endpoint. A ready-made `accessToken` secret is
 *   accepted too, so short-lived tests and gateways need no key at all.
 * - Initial sync takes a `startPageToken` BEFORE listing (so nothing changes in
 *   between is lost), then walks the configured folders recursively. With no
 *   folder ids it lists every non-trashed file shared with the service account.
 * - Subsequent syncs poll the Drive Changes API with that page token until
 *   Google returns `newStartPageToken`; the cursor only moves on a complete pass.
 * - Native Google Workspace files are exported: Docs → Markdown (falling back to
 *   plain text), Sheets → CSV (rendered as a GFM table), Slides → plain text.
 *   Regular files download as-is and go through `parseDocument`.
 * - `removed: true` (and a file that turned `trashed: true`) becomes a `delete`
 *   event with the stable `gdrive://files/<id>` provenance URI.
 */

import { createSign } from "node:crypto";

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

export interface GoogleDriveConfig {
  /** Folder ids to sync recursively; empty means every shared folder. */
  folderIds?: string[];
  /** Include Google Shared Drives the service account can see (default true). */
  includeSharedDrives?: boolean;
  /** Skip regular files above this size in bytes. */
  maxFileBytes?: number;
  /** Drive REST base URL (default `https://www.googleapis.com`). */
  apiBaseUrl?: string;
  /** OAuth token endpoint (default `https://oauth2.googleapis.com/token`). */
  tokenUrl?: string;
}

/** One Google service-account credential as parsed from the JSON key. */
export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

/** A bearer token minted from a service-account assertion. */
export interface MintedServiceAccountToken {
  accessToken: string;
  expiresAt?: number;
  tokenUri: string;
}

export const DEFAULT_GOOGLE_API_BASE_URL = "https://www.googleapis.com";
export const DEFAULT_GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_DRIVE_READONLY_SCOPE =
  "https://www.googleapis.com/auth/drive.readonly";
export const GOOGLE_JWT_BEARER_GRANT =
  "urn:ietf:params:oauth:grant-type:jwt-bearer";

/** Default ceiling for a single regular file (25 MiB). */
export const DEFAULT_GDRIVE_MAX_FILE_BYTES = 25 * 1024 * 1024;

/** Hard ceiling accepted from configuration (256 MiB). */
export const MAX_GDRIVE_MAX_FILE_BYTES = 256 * 1024 * 1024;

const CONFIG_SCHEMA: readonly ConnectorFieldSpec[] = [
  {
    key: "folderIds",
    label: "Folder IDs",
    type: "csv",
    placeholder: "1AbC..., 1XyZ...",
    description:
      "Optional folder IDs; leave blank to sync all folders shared with the service account",
  },
  {
    key: "serviceAccountJson",
    label: "Service account JSON",
    type: "secret",
    required: true,
    description:
      "Google Service Account JSON key. Share the folder with its client_email and enable the Drive API. An accessToken secret is accepted directly too.",
  },
  {
    key: "includeSharedDrives",
    label: "Include shared drives",
    type: "boolean",
    defaultValue: true,
    description:
      "Also sync Google Shared Drives the service account can access (default on).",
  },
];

const DEFAULT_TIMEOUT_MS = 20_000;

/** Safety bound for any pagination loop against a misbehaving upstream. */
const MAX_PAGES = 1000;

/** JWT assertions are valid for at most one hour (Google's ceiling). */
const MAX_JWT_TTL_SECONDS = 3600;
const MIN_JWT_TTL_SECONDS = 30;

const FOLDER_MIME = "application/vnd.google-apps.folder";
const DOC_MIME = "application/vnd.google-apps.document";
const SHEET_MIME = "application/vnd.google-apps.spreadsheet";
const SLIDES_MIME = "application/vnd.google-apps.presentation";
const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";
const GOOGLE_APPS_PREFIX = "application/vnd.google-apps.";

const FILE_FIELDS =
  "nextPageToken,files(id,name,mimeType,modifiedTime,md5Checksum,size,trashed,parents)";

const CHANGE_FIELDS =
  "nextPageToken,newStartPageToken," +
  "changes(fileId,removed,file(id,name,mimeType,modifiedTime,md5Checksum,size,trashed,parents))";

/** Config keys that would put a credential in `config_json` instead of secrets. */
const DRIVE_SECRET_CONFIG_KEYS = new Set([
  "serviceaccountjson",
  "accesstoken",
  "privatekey",
  "clientsecret",
]);

interface ExportTarget {
  /** Preferred export mime type. */
  primary: string;
  /** Optional fallback Google accepts when the preferred one is unsupported. */
  fallback?: string;
  /** Filename suffix used for parser detection (CSV tables, plain text). */
  suffix: string;
}

const EXPORT_TARGETS: Record<string, ExportTarget> = {
  [DOC_MIME]: { primary: "text/markdown", fallback: "text/plain", suffix: "" },
  [SHEET_MIME]: { primary: "text/csv", suffix: ".csv" },
  [SLIDES_MIME]: { primary: "text/plain", suffix: ".txt" },
};

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

function aborted(): CortexError {
  return new CortexError("aborted", "Sync aborted");
}

function stripCode(message: string): string {
  return message.replace(/^[a-z_]+:\s*/i, "");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stringField(record: unknown, key: string): string {
  if (record === null || typeof record !== "object") return "";
  const value = (record as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

function arrayField(record: unknown, key: string): unknown[] {
  if (record === null || typeof record !== "object") return [];
  const value = (record as Record<string, unknown>)[key];
  return Array.isArray(value) ? value : [];
}

// ---------------------------------------------------------------------------
// Config parsing
// ---------------------------------------------------------------------------

/**
 * Normalize an HTTP base URL (no trailing slash, no query/fragment).
 *
 * A blank input falls back to `fallback`, which is how `apiBaseUrl` and
 * `tokenUrl` keep Google's production defaults while tests point at a local mock.
 */
export function normalizeGoogleDriveUrl(
  raw: unknown,
  fallback: string,
  label = "apiBaseUrl",
): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const value = trimmed.length > 0 ? trimmed : fallback;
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
  if (!url.hostname) throw invalid(`${label} must contain a host`);
  if (url.search.length > 0 || url.hash.length > 0) {
    throw invalid(`${label} must not contain a query string or fragment`);
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

/** Normalize the Drive REST base URL. */
export function normalizeGoogleDriveBaseUrl(raw: unknown): string {
  return normalizeGoogleDriveUrl(raw, DEFAULT_GOOGLE_API_BASE_URL, "apiBaseUrl");
}

function configTokenUrl(config: GoogleDriveConfig): string | undefined {
  const raw = typeof config.tokenUrl === "string" ? config.tokenUrl.trim() : "";
  if (raw.length === 0) return undefined;
  return normalizeGoogleDriveUrl(raw, DEFAULT_GOOGLE_TOKEN_URL, "tokenUrl");
}

/**
 * Parse a folder-id list from a UI csv string, an API array or a single id.
 *
 * Blank entries are ignored and duplicates collapse; whitespace inside an id
 * means the operator pasted a URL instead of an id and is rejected loudly.
 */
export function parseGoogleDriveFolderIds(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  const entries = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [value];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") {
      throw invalid("folderIds entries must be strings");
    }
    const text = entry.trim();
    if (text.length === 0) continue;
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(text)) {
      throw invalid(`"${text}" is not a valid Google Drive folder id`);
    }
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

function parseIncludeSharedDrives(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (text === "true") return true;
    if (text === "false") return false;
  }
  throw invalid("includeSharedDrives must be a boolean");
}

function parseMaxFileBytes(value: unknown): number {
  if (value === undefined || value === null || value === "") return DEFAULT_GDRIVE_MAX_FILE_BYTES;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw invalid("maxFileBytes must be a positive integer");
  }
  return Math.min(parsed, MAX_GDRIVE_MAX_FILE_BYTES);
}

function assertNoDriveSecretKeys(config: Record<string, unknown>): void {
  for (const key of Object.keys(config)) {
    const normalized = key.toLowerCase().replace(/[_-]/g, "");
    if (!DRIVE_SECRET_CONFIG_KEYS.has(normalized)) continue;
    const value = config[key];
    if (value === undefined || value === null || value === "") continue;
    throw invalid(`${key} must be supplied in secrets, not config`);
  }
}

interface ResolvedDriveConfig {
  apiBaseUrl: string;
  tokenUrl?: string;
  folderIds: string[];
  includeSharedDrives: boolean;
  maxFileBytes: number;
}

function resolveDriveConfig(config: GoogleDriveConfig): ResolvedDriveConfig {
  const tokenUrl = configTokenUrl(config);
  const resolved: ResolvedDriveConfig = {
    apiBaseUrl: normalizeGoogleDriveBaseUrl(config.apiBaseUrl),
    folderIds: parseGoogleDriveFolderIds(config.folderIds),
    includeSharedDrives: parseIncludeSharedDrives(config.includeSharedDrives),
    maxFileBytes: parseMaxFileBytes(config.maxFileBytes),
  };
  if (tokenUrl !== undefined) resolved.tokenUrl = tokenUrl;
  return resolved;
}

function validateGoogleDriveConfig(config: GoogleDriveConfig): void {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw invalid("config must be an object");
  }
  const record = config as unknown as Record<string, unknown>;
  assertNoConfigSecrets(record);
  assertNoDriveSecretKeys(record);
  resolveDriveConfig(config);
}

// ---------------------------------------------------------------------------
// Service-account auth (zero dependencies)
// ---------------------------------------------------------------------------

function normalizePrivateKey(raw: string): string {
  const text = String(raw ?? "").trim();
  if (text.length === 0) return "";
  // A JSON key pasted through a form or double-encoded payload may carry
  // literal `\n` sequences instead of real newlines.
  if (!text.includes("\n") && text.includes("\\n")) return text.replace(/\\n/g, "\n");
  return text;
}

/**
 * Parse a Google Service Account JSON key.
 *
 * Accepts the raw JSON string (as typed into the secret field) or an already
 * parsed object. Only `client_email` and `private_key` are required;
 * `token_uri` is honored when present.
 */
export function parseServiceAccountJson(raw: unknown): ServiceAccountKey {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (text.length === 0) throw invalid("serviceAccountJson is required");
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw invalid("serviceAccountJson is not valid JSON");
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalid("serviceAccountJson must be a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  const clientEmail =
    typeof record.client_email === "string" ? record.client_email.trim() : "";
  const privateKey = normalizePrivateKey(
    typeof record.private_key === "string" ? record.private_key : "",
  );
  if (clientEmail.length === 0) {
    throw invalid("serviceAccountJson.client_email is required");
  }
  if (privateKey.length === 0) {
    throw invalid("serviceAccountJson.private_key is required");
  }
  const key: ServiceAccountKey = { client_email: clientEmail, private_key: privateKey };
  const tokenUri = typeof record.token_uri === "string" ? record.token_uri.trim() : "";
  if (tokenUri.length > 0) key.token_uri = tokenUri;
  return key;
}

function base64Url(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url");
}

function normalizeScopes(scopes: string | readonly string[] | undefined): string {
  const values = Array.isArray(scopes)
    ? scopes.map((scope) => String(scope).trim())
    : typeof scopes === "string"
      ? scopes.split(/\s+/)
      : [];
  const cleaned = values.filter((scope) => scope.length > 0);
  return cleaned.length > 0 ? cleaned.join(" ") : GOOGLE_DRIVE_READONLY_SCOPE;
}

export interface CreateServiceAccountJwtOptions {
  clientEmail: string;
  privateKey: string;
  /** Space-separated scope string or list (default Drive read-only). */
  scopes?: string | readonly string[];
  /** JWT `aud`: the token endpoint that will exchange the assertion. */
  audience?: string;
  /** Optional domain-wide delegation subject. */
  subject?: string;
  /** Timestamp for `iat` (defaults to now) so tests can pin time. */
  nowMs?: number;
  /** Assertion lifetime in seconds (clamped to 30…3600, default 3600). */
  expiresInSeconds?: number;
}

/**
 * Build and sign a Google service-account RS256 JWT assertion.
 *
 * Pure `node:crypto`; no `jose`, no `googleapis`. The returned token is the
 * `assertion` for the `urn:ietf:params:oauth:grant-type:jwt-bearer` grant.
 */
export function createServiceAccountJwt(options: CreateServiceAccountJwtOptions): string {
  const clientEmail = String(options.clientEmail ?? "").trim();
  const privateKey = normalizePrivateKey(String(options.privateKey ?? ""));
  if (clientEmail.length === 0) throw invalid("service account client_email is required");
  if (privateKey.length === 0) throw invalid("service account private_key is required");

  const nowMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const requestedTtl =
    typeof options.expiresInSeconds === "number" && Number.isFinite(options.expiresInSeconds)
      ? Math.round(options.expiresInSeconds)
      : MAX_JWT_TTL_SECONDS;
  const ttl = Math.min(Math.max(requestedTtl, MIN_JWT_TTL_SECONDS), MAX_JWT_TTL_SECONDS);
  const issuedAt = Math.floor(nowMs / 1000);
  const audience =
    typeof options.audience === "string" && options.audience.trim().length > 0
      ? options.audience.trim()
      : DEFAULT_GOOGLE_TOKEN_URL;

  const header = { alg: "RS256", typ: "JWT" };
  const payload: Record<string, unknown> = {
    iss: clientEmail,
    scope: normalizeScopes(options.scopes),
    aud: audience,
    iat: issuedAt,
    exp: issuedAt + ttl,
  };
  const subject = typeof options.subject === "string" ? options.subject.trim() : "";
  if (subject.length > 0) payload.sub = subject;

  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(
    JSON.stringify(payload),
  )}`;
  let signature: string;
  try {
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();
    signature = signer.sign(privateKey).toString("base64url");
  } catch (error) {
    throw invalid(
      `service account private_key could not sign the assertion: ${errorText(error)}`,
    );
  }
  return `${signingInput}.${signature}`;
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

interface HttpResult {
  status: number;
  contentType: string;
  text: string;
  body: unknown;
  bytes: Uint8Array;
}

type FetchImpl = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

interface RequestContext {
  fetchImpl: FetchImpl;
  timeoutMs: number;
}

interface HttpRequestInit {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

interface DriveAuth {
  accessToken: string;
  scrub: Record<string, string>;
}

/**
 * One HTTP request with timeout, abort linking and secret scrubbing.
 *
 * Credentials never appear in an error message: a network failure is scrubbed
 * against `scrub` before it becomes a `CortexError`.
 */
async function httpRequest(
  context: RequestContext,
  url: string,
  init: HttpRequestInit,
  signal: AbortSignal | undefined,
  scrub: Record<string, string>,
  label: string,
): Promise<HttpResult> {
  if (signal?.aborted) throw aborted();
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort();
  if (signal) signal.addEventListener("abort", forwardAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), context.timeoutMs);
  try {
    const response = await context.fetchImpl(url, {
      method: init.method ?? "GET",
      headers: init.headers,
      body: init.body,
      signal: controller.signal,
      redirect: "follow",
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    let body: unknown;
    if (text.length > 0) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = undefined;
      }
    }
    return {
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      text,
      body,
      bytes,
    };
  } catch (error) {
    if (signal?.aborted) throw aborted();
    throw new CortexError(
      "connector_sync_failed",
      `${label}: ${scrubConnectorSecrets(errorText(error), scrub)}`,
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
  }
}

async function authorizedGet(
  context: RequestContext,
  url: string,
  auth: DriveAuth,
  signal: AbortSignal | undefined,
  label: string,
  accept = "application/json",
): Promise<HttpResult> {
  return httpRequest(
    context,
    url,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${auth.accessToken}`, Accept: accept },
    },
    signal,
    auth.scrub,
    label,
  );
}

function driveStatusMessage(status: number, operation: string): string {
  if (status === 401) {
    return `Google Drive rejected the credentials during ${operation} (HTTP 401). Check the service account key.`;
  }
  if (status === 403) {
    return `Google Drive denied access during ${operation} (HTTP 403). Share the folder with the service account's client_email.`;
  }
  if (status === 404) {
    return `Google Drive could not find the resource during ${operation} (HTTP 404). Check the folder IDs.`;
  }
  if (status === 410) {
    return `Google Drive change cursor expired during ${operation} (HTTP 410). The next sync starts a full listing.`;
  }
  if (status === 429) {
    return `Google Drive rate-limited the connector during ${operation} (HTTP 429). Retry later.`;
  }
  return `Google Drive returned HTTP ${status} during ${operation}.`;
}

interface MintServiceAccountTokenOptions {
  /** Token endpoint override (config `tokenUrl` or the key's `token_uri`). */
  tokenUrl?: string;
  fetchImpl?: FetchImpl;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Timestamp used for `iat` / `expiresAt` (tests pin it). */
  nowMs?: number;
  expiresInSeconds?: number;
  scopes?: string | readonly string[];
}

/**
 * Exchange a service-account JSON key for a Drive read-only bearer token.
 *
 * Signs the RS256 assertion locally and POSTs it to the token endpoint with the
 * `jwt-bearer` grant. Errors are scrubbed of the key material.
 */
export async function mintServiceAccountToken(
  serviceAccountJson: unknown,
  options: MintServiceAccountTokenOptions = {},
): Promise<MintedServiceAccountToken> {
  const key = parseServiceAccountJson(serviceAccountJson);
  const tokenUrl = normalizeGoogleDriveUrl(
    options.tokenUrl ?? key.token_uri,
    DEFAULT_GOOGLE_TOKEN_URL,
    "tokenUrl",
  );
  const nowMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const assertion = createServiceAccountJwt({
    clientEmail: key.client_email,
    privateKey: key.private_key,
    audience: tokenUrl,
    nowMs,
    ...(options.expiresInSeconds !== undefined
      ? { expiresInSeconds: options.expiresInSeconds }
      : {}),
    ...(options.scopes !== undefined ? { scopes: options.scopes } : {}),
  });

  const context: RequestContext = {
    fetchImpl: options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init)),
    timeoutMs:
      typeof options.timeoutMs === "number" && options.timeoutMs > 0
        ? Math.round(options.timeoutMs)
        : DEFAULT_TIMEOUT_MS,
  };
  const scrub: Record<string, string> = {
    serviceAccountJson:
      typeof serviceAccountJson === "string"
        ? serviceAccountJson
        : JSON.stringify(serviceAccountJson),
    privateKey: key.private_key,
    // The assertion is a signed credential: an upstream error that echoes it
    // must not persist it verbatim in `last_error`.
    assertion,
  };
  const body = new URLSearchParams({
    grant_type: GOOGLE_JWT_BEARER_GRANT,
    assertion,
  }).toString();

  const result = await httpRequest(
    context,
    tokenUrl,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
    },
    options.signal,
    scrub,
    "Google token exchange failed",
  );

  if (result.status !== 200) {
    // Scrub first, then cap: a long echoed credential is replaced by `***`
    // before truncation could leave a partial, unscrubbable prefix behind.
    const detail = scrubConnectorSecrets(oauthDetail(result.body), scrub).slice(0, 300);
    throw new CortexError(
      "connector_sync_failed",
      `Google token exchange failed (HTTP ${result.status}).${detail.length > 0 ? ` ${detail}` : ""}`,
    );
  }
  const accessToken = stringField(result.body, "access_token");
  if (accessToken.length === 0) {
    throw new CortexError(
      "connector_sync_failed",
      "Google token exchange returned no access_token.",
    );
  }
  const expiresInRaw = (result.body as { expires_in?: unknown }).expires_in;
  const expiresIn =
    typeof expiresInRaw === "number" && Number.isFinite(expiresInRaw)
      ? expiresInRaw
      : typeof expiresInRaw === "string" && /^\d+$/.test(expiresInRaw.trim())
        ? Number(expiresInRaw.trim())
        : undefined;
  const minted: MintedServiceAccountToken = { accessToken, tokenUri: tokenUrl };
  if (expiresIn !== undefined) minted.expiresAt = nowMs + expiresIn * 1000;
  return minted;
}

function oauthDetail(body: unknown): string {
  const description = stringField(body, "error_description");
  const error = stringField(body, "error");
  if (description.length > 0) return description;
  if (error.length > 0) return error;
  const nested = (body as { error?: unknown } | null)?.error;
  if (nested !== null && typeof nested === "object") {
    const message = stringField(nested, "message");
    if (message.length > 0) return message;
  }
  return "";
}

async function resolveDriveAuth(
  context: RequestContext,
  config: ResolvedDriveConfig,
  secrets: Record<string, string>,
  signal: AbortSignal | undefined,
): Promise<DriveAuth> {
  const bag = secrets ?? {};
  const direct = typeof bag.accessToken === "string" ? bag.accessToken.trim() : "";
  if (direct.length > 0) {
    return { accessToken: direct, scrub: { accessToken: direct } };
  }
  const raw =
    typeof bag.serviceAccountJson === "string" ? bag.serviceAccountJson.trim() : "";
  if (raw.length === 0) {
    throw invalid("a serviceAccountJson or accessToken secret is required");
  }
  const key = parseServiceAccountJson(raw);
  const tokenUrl = config.tokenUrl ?? key.token_uri;
  const minted = await mintServiceAccountToken(raw, {
    ...(tokenUrl !== undefined ? { tokenUrl } : {}),
    fetchImpl: context.fetchImpl,
    timeoutMs: context.timeoutMs,
    ...(signal !== undefined ? { signal } : {}),
  });
  return {
    accessToken: minted.accessToken,
    scrub: {
      serviceAccountJson: raw,
      privateKey: key.private_key,
      accessToken: minted.accessToken,
    },
  };
}

// ---------------------------------------------------------------------------
// Drive resources
// ---------------------------------------------------------------------------

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  md5Checksum?: string;
  size?: number;
  trashed: boolean;
  parents: string[];
}

function toDriveFile(raw: unknown): DriveFile | undefined {
  const id = stringField(raw, "id");
  if (id.length === 0) return undefined;
  const file: DriveFile = {
    id,
    name: stringField(raw, "name"),
    mimeType: stringField(raw, "mimeType"),
    trashed:
      (raw as { trashed?: unknown } | null)?.trashed === true,
    parents: arrayField(raw, "parents").filter(
      (parent): parent is string => typeof parent === "string",
    ),
  };
  const modifiedTime = stringField(raw, "modifiedTime");
  if (modifiedTime.length > 0) file.modifiedTime = modifiedTime;
  const md5Checksum = stringField(raw, "md5Checksum");
  if (md5Checksum.length > 0) file.md5Checksum = md5Checksum;
  const sizeRaw = (raw as { size?: unknown } | null)?.size;
  const size =
    typeof sizeRaw === "number"
      ? sizeRaw
      : typeof sizeRaw === "string" && /^\d+$/.test(sizeRaw.trim())
        ? Number(sizeRaw.trim())
        : undefined;
  if (size !== undefined && Number.isFinite(size)) file.size = size;
  return file;
}

function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function parseDriveTimestamp(value: string | undefined): number | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function fileEventsUrl(file: DriveFile, config: ResolvedDriveConfig): string {
  return `${config.apiBaseUrl}/drive/v3/files/${encodeURIComponent(file.id)}`;
}

interface ListParamsOptions {
  pageToken?: string;
}

function listParams(
  q: string,
  config: ResolvedDriveConfig,
  options: ListParamsOptions = {},
): URLSearchParams {
  const params = new URLSearchParams();
  params.set("q", q);
  params.set("fields", FILE_FIELDS);
  params.set("pageSize", "1000");
  params.set("supportsAllDrives", "true");
  if (config.includeSharedDrives) {
    params.set("includeItemsFromAllDrives", "true");
    params.set("corpora", "allDrives");
  }
  if (options.pageToken !== undefined) params.set("pageToken", options.pageToken);
  return params;
}

async function* listFilesByQuery(
  context: RequestContext,
  auth: DriveAuth,
  config: ResolvedDriveConfig,
  q: string,
  signal: AbortSignal,
): AsyncGenerator<DriveFile> {
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (signal.aborted) throw aborted();
    const url = `${config.apiBaseUrl}/drive/v3/files?${listParams(q, config, {
      ...(pageToken !== undefined ? { pageToken } : {}),
    }).toString()}`;
    const result = await authorizedGet(
      context,
      url,
      auth,
      signal,
      "Google Drive file listing failed",
    );
    if (result.status >= 400) {
      throw new CortexError(
        "connector_sync_failed",
        driveStatusMessage(result.status, "file listing"),
      );
    }
    for (const raw of arrayField(result.body, "files")) {
      if (signal.aborted) throw aborted();
      const file = toDriveFile(raw);
      if (file) yield file;
    }
    const next = stringField(result.body, "nextPageToken");
    if (next.length === 0) return;
    pageToken = next;
  }
  throw new CortexError(
    "connector_sync_failed",
    "Google Drive file listing exceeded the pagination safety bound.",
  );
}

/**
 * Walk every configured folder recursively (or all visible files when no
 * folder ids are set). Folders themselves are never emitted as documents.
 */
async function* listInitialDriveFiles(
  context: RequestContext,
  auth: DriveAuth,
  config: ResolvedDriveConfig,
  signal: AbortSignal,
): AsyncGenerator<DriveFile> {
  if (config.folderIds.length === 0) {
    yield* listFilesByQuery(context, auth, config, "trashed = false", signal);
    return;
  }
  const queue = config.folderIds.slice();
  const visitedFolders = new Set<string>();
  const seenFiles = new Set<string>();
  while (queue.length > 0) {
    if (signal.aborted) throw aborted();
    const folder = queue.shift() as string;
    if (visitedFolders.has(folder)) continue;
    visitedFolders.add(folder);
    const q = `'${escapeDriveQueryLiteral(folder)}' in parents and trashed = false`;
    for await (const file of listFilesByQuery(context, auth, config, q, signal)) {
      if (file.mimeType === FOLDER_MIME) {
        queue.push(file.id);
        continue;
      }
      if (seenFiles.has(file.id)) continue;
      seenFiles.add(file.id);
      yield file;
    }
  }
}

/**
 * Resolve the effective folder scope for an incremental pass: the configured
 * folder ids plus every subfolder discovered beneath them.
 *
 * Incremental changes are not folder-scoped by the Drive API, so a configured
 * connector must filter them locally. Discovering subfolders keeps files that
 * live in nested folders (and files moved into them) in scope.
 */
async function resolveFolderScope(
  context: RequestContext,
  auth: DriveAuth,
  config: ResolvedDriveConfig,
  signal: AbortSignal,
): Promise<Set<string>> {
  const scope = new Set<string>(config.folderIds);
  const queue = config.folderIds.slice();
  const visited = new Set<string>();
  while (queue.length > 0) {
    if (signal.aborted) throw aborted();
    const folder = queue.shift() as string;
    if (visited.has(folder)) continue;
    visited.add(folder);
    const q =
      `'${escapeDriveQueryLiteral(folder)}' in parents and ` +
      `mimeType = '${FOLDER_MIME}' and trashed = false`;
    for await (const file of listFilesByQuery(context, auth, config, q, signal)) {
      if (file.mimeType !== FOLDER_MIME) continue;
      if (scope.has(file.id)) continue;
      scope.add(file.id);
      queue.push(file.id);
    }
  }
  return scope;
}

function isInsideFolderScope(file: DriveFile, scope: ReadonlySet<string>): boolean {
  return file.parents.some((parent) => scope.has(parent));
}

async function fetchStartPageToken(
  context: RequestContext,
  auth: DriveAuth,
  config: ResolvedDriveConfig,
  signal: AbortSignal,
): Promise<string> {
  const params = new URLSearchParams();
  params.set("supportsAllDrives", "true");
  const result = await authorizedGet(
    context,
    `${config.apiBaseUrl}/drive/v3/changes/startPageToken?${params.toString()}`,
    auth,
    signal,
    "Google Drive startPageToken request failed",
  );
  if (result.status >= 400) {
    throw new CortexError(
      "connector_sync_failed",
      driveStatusMessage(result.status, "startPageToken request"),
    );
  }
  const token = stringField(result.body, "startPageToken");
  if (token.length === 0) {
    throw new CortexError(
      "connector_sync_failed",
      "Google Drive did not return a startPageToken.",
    );
  }
  return token;
}

// ---------------------------------------------------------------------------
// File content: Workspace exports and regular downloads
// ---------------------------------------------------------------------------

interface FileContent {
  markdown: string;
  format: string;
  exportedMimeType: string | null;
}

function exportFilename(file: DriveFile, target: ExportTarget): string {
  const base = file.name.trim().length > 0 ? file.name.trim() : file.id;
  if (target.suffix.length === 0) return base;
  return base.toLowerCase().endsWith(target.suffix) ? base : `${base}${target.suffix}`;
}

function isRetryableExportStatus(status: number): boolean {
  return status === 400 || status === 404 || status === 415;
}

async function fetchFileContent(
  context: RequestContext,
  auth: DriveAuth,
  config: ResolvedDriveConfig,
  file: DriveFile,
  signal: AbortSignal,
): Promise<FileContent | undefined> {
  const target = EXPORT_TARGETS[file.mimeType];
  if (target !== undefined) {
    const url = `${fileEventsUrl(file, config)}/export`;
    const params = new URLSearchParams({ mimeType: target.primary });
    let result = await authorizedGet(
      context,
      `${url}?${params.toString()}`,
      auth,
      signal,
      "Google Drive export failed",
      target.primary,
    );
    if (result.status >= 400 && target.fallback !== undefined && isRetryableExportStatus(result.status)) {
      params.set("mimeType", target.fallback);
      result = await authorizedGet(
        context,
        `${url}?${params.toString()}`,
        auth,
        signal,
        "Google Drive export failed",
        target.fallback,
      );
    }
    if (result.status >= 400) {
      throw new CortexError(
        "connector_sync_failed",
        driveStatusMessage(result.status, `export of ${file.name || file.id}`),
      );
    }
    const text = new TextDecoder("utf-8", { fatal: false }).decode(result.bytes);
    if (Buffer.byteLength(text, "utf8") > config.maxFileBytes) return undefined;
    const parsed = await parseDocument(text, exportFilename(file, target));
    return {
      markdown: parsed.markdown,
      format: parsed.format,
      exportedMimeType: target.primary,
    };
  }

  // Any other native Google Workspace type (Form, Drawing, Script, …) has no
  // media download and no defined export; skip it instead of failing the sync.
  if (file.mimeType.startsWith(GOOGLE_APPS_PREFIX)) return undefined;

  const params = new URLSearchParams({ alt: "media", supportsAllDrives: "true" });
  const result = await authorizedGet(
    context,
    `${fileEventsUrl(file, config)}?${params.toString()}`,
    auth,
    signal,
    "Google Drive download failed",
    "application/octet-stream",
  );
  if (result.status >= 400) {
    throw new CortexError(
      "connector_sync_failed",
      driveStatusMessage(result.status, `download of ${file.name || file.id}`),
    );
  }
  if (result.bytes.byteLength > config.maxFileBytes) return undefined;
  try {
    const parsed = await parseDocument(
      result.bytes,
      file.name.trim().length > 0 ? file.name : `${file.id}.bin`,
    );
    return { markdown: parsed.markdown, format: parsed.format, exportedMimeType: null };
  } catch {
    // A single corrupt/unparseable file must not abort the whole folder.
    return undefined;
  }
}

async function* processDriveFile(
  context: RequestContext,
  auth: DriveAuth,
  config: ResolvedDriveConfig,
  file: DriveFile,
  signal: AbortSignal,
): AsyncGenerator<ConnectorDeltaEvent> {
  if (file.trashed) {
    yield {
      kind: "delete",
      externalId: file.id,
      sourceUri: `gdrive://files/${file.id}`,
    };
    return;
  }
  if (file.mimeType === FOLDER_MIME || file.mimeType === SHORTCUT_MIME) return;
  const isGoogleApp = file.mimeType.startsWith(GOOGLE_APPS_PREFIX);
  if (isGoogleApp && EXPORT_TARGETS[file.mimeType] === undefined) return;
  if (!isGoogleApp && file.size !== undefined && file.size > config.maxFileBytes) return;
  if (signal.aborted) throw aborted();

  const exported = await fetchFileContent(context, auth, config, file, signal);
  if (exported === undefined) return;

  const title = file.name.trim().length > 0 ? file.name : `Google Drive file ${file.id}`;
  const content = exported.markdown;
  const contentHash = sha256Hex(
    JSON.stringify([
      "gdrive-v1",
      file.id,
      title,
      file.mimeType,
      file.modifiedTime ?? "",
      file.md5Checksum ?? "",
      content,
    ]),
  );

  const doc: ConnectorDocument = {
    externalId: file.id,
    sourceUri: `gdrive://files/${file.id}`,
    title,
    content,
    contentHash,
    metadata: {
      driveFileId: file.id,
      mimeType: file.mimeType,
      modifiedTime: file.modifiedTime ?? null,
      md5Checksum: file.md5Checksum ?? null,
      size: file.size ?? null,
      parents: file.parents.slice(),
      exportedMimeType: exported.exportedMimeType,
      format: exported.format,
    },
  };
  const validAt = parseDriveTimestamp(file.modifiedTime);
  if (validAt !== undefined) doc.validAt = validAt;
  yield { kind: "upsert", doc };
}

// ---------------------------------------------------------------------------
// Delta
// ---------------------------------------------------------------------------

function changeParams(
  pageToken: string,
  config: ResolvedDriveConfig,
): URLSearchParams {
  const params = new URLSearchParams();
  params.set("pageToken", pageToken);
  params.set("fields", CHANGE_FIELDS);
  params.set("pageSize", "1000");
  params.set("supportsAllDrives", "true");
  if (config.includeSharedDrives) params.set("includeItemsFromAllDrives", "true");
  return params;
}

interface ChangePollState {
  /** True when Drive reported the persisted page token expired (HTTP 410). */
  expired: boolean;
}

async function* pollDriveChanges(
  context: RequestContext,
  auth: DriveAuth,
  config: ResolvedDriveConfig,
  cursor: ConnectorSyncCursor,
  startPageToken: string,
  scope: ReadonlySet<string> | undefined,
  state: ChangePollState,
  signal: AbortSignal,
): AsyncGenerator<ConnectorDeltaEvent> {
  let pageToken = startPageToken;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (signal.aborted) throw aborted();
    const result = await authorizedGet(
      context,
      `${config.apiBaseUrl}/drive/v3/changes?${changeParams(pageToken, config).toString()}`,
      auth,
      signal,
      "Google Drive changes listing failed",
    );
    if (result.status === 410) {
      // Drive retains change logs for a limited window. The persisted cursor
      // is older than that window, so the caller must rebuild it from a fresh
      // startPageToken and reconcile the full listing against tracked ids.
      state.expired = true;
      return;
    }
    if (result.status >= 400) {
      throw new CortexError(
        "connector_sync_failed",
        driveStatusMessage(result.status, "changes listing"),
      );
    }

    for (const raw of arrayField(result.body, "changes")) {
      if (signal.aborted) throw aborted();
      if (raw === null || typeof raw !== "object") continue;
      const change = raw as Record<string, unknown>;
      const file = toDriveFile(change.file);
      const fileId =
        stringField(change, "fileId").length > 0
          ? stringField(change, "fileId")
          : (file?.id ?? "");
      if (fileId.length === 0) continue;
      if (change.removed === true || file?.trashed === true) {
        yield {
          kind: "delete",
          externalId: fileId,
          sourceUri: `gdrive://files/${fileId}`,
        };
        continue;
      }
      if (file === undefined) continue;
      if (scope !== undefined && !isInsideFolderScope(file, scope)) {
        // Out of the configured folder scope: never ingest it, and retract a
        // previously synced file that was moved out of the folders.
        if (cursor.itemHashes[fileId] !== undefined) {
          yield {
            kind: "delete",
            externalId: fileId,
            sourceUri: `gdrive://files/${fileId}`,
          };
        }
        continue;
      }
      yield* processDriveFile(context, auth, config, file, signal);
    }

    const newStartPageToken = stringField(result.body, "newStartPageToken");
    if (newStartPageToken.length > 0) {
      cursor.cursor = newStartPageToken;
      return;
    }
    const next = stringField(result.body, "nextPageToken");
    if (next.length === 0) return;
    pageToken = next;
  }
  throw new CortexError(
    "connector_sync_failed",
    "Google Drive changes listing exceeded the pagination safety bound.",
  );
}

/**
 * Fresh watermark + full listing + reconciliation against the tracked ids.
 *
 * Used by the first sync and by 410 recovery. The token is taken before the
 * listing so no change between the two is lost. Every listed file is tracked as
 * active before parsing, so a merely unparseable/oversized file is reconciled
 * as present instead of being retracted. Tracked ids that no longer appear
 * (deleted, trashed, or moved out of scope) are emitted as deletes.
 */
async function* runInitialListing(
  context: RequestContext,
  auth: DriveAuth,
  config: ResolvedDriveConfig,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal,
): AsyncGenerator<ConnectorDeltaEvent> {
  const previousCursor = cursor.cursor;
  const startPageToken = await fetchStartPageToken(context, auth, config, signal);
  const restoreCursor = (): void => {
    if (previousCursor === undefined) delete cursor.cursor;
    else cursor.cursor = previousCursor;
  };
  const active = new Set<string>();
  try {
    for await (const file of listInitialDriveFiles(context, auth, config, signal)) {
      if (signal.aborted) throw aborted();
      active.add(file.id);
      yield* processDriveFile(context, auth, config, file, signal);
    }
  } catch (error) {
    // A failed/partial full listing must never advance the persisted cursor:
    // otherwise the next sync would poll changes from `startPageToken` and
    // permanently skip every pre-existing file that the walk never reached.
    restoreCursor();
    if (signal.aborted) throw aborted();
    const message = error instanceof Error ? error.message : String(error);
    if (/pagination safety bound|listing failed/i.test(message)) {
      yield {
        kind: "sweep",
        sweepStatus: "partial",
        truncated: true,
        enumerationComplete: false,
        partialSweep: true,
        uncertaintyReason: "listing_failure",
      };
      return;
    }
    throw error;
  }
  for (const externalId of Object.keys(cursor.itemHashes)) {
    if (signal.aborted) throw aborted();
    if (active.has(externalId)) continue;
    yield { kind: "delete", externalId, sourceUri: `gdrive://files/${externalId}` };
  }
  yield {
    kind: "sweep",
    sweepStatus: "complete",
    truncated: false,
    enumerationComplete: true,
    partialSweep: false,
  };
  // Only a completed full listing may advance the watermark. The token was
  // taken before the walk, so changes made during the walk surface next pass.
  cursor.cursor = startPageToken;
}

async function* fetchGoogleDriveDelta(
  context: RequestContext,
  config: GoogleDriveConfig,
  secrets: Record<string, string>,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal,
): AsyncGenerator<ConnectorDeltaEvent> {
  const resolved = resolveDriveConfig(config);
  const auth = await resolveDriveAuth(context, resolved, secrets, signal);

  const existing = typeof cursor.cursor === "string" ? cursor.cursor.trim() : "";
  if (existing.length === 0) {
    // Token first, listing second: anything that changes during the walk is
    // guaranteed to surface on the next incremental pass.
    yield* runInitialListing(context, auth, resolved, cursor, signal);
    return;
  }

  // Changes are not folder-scoped upstream: resolve the configured folders
  // (plus their subfolders) so deltas from elsewhere are filtered locally.
  const scope =
    resolved.folderIds.length > 0
      ? await resolveFolderScope(context, auth, resolved, signal)
      : undefined;
  const pollState: ChangePollState = { expired: false };
  yield* pollDriveChanges(
    context,
    auth,
    resolved,
    cursor,
    existing,
    scope,
    pollState,
    signal,
  );
  if (!pollState.expired) return;

  // The token aged out of Drive's change-log window: clear it, take a fresh
  // startPageToken and rebuild via a full listing. The reconciliation sweep
  // retracts files deleted/moved during the expired-token gap.
  delete cursor.cursor;
  yield* runInitialListing(context, auth, resolved, cursor, signal);
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * Build the Google Drive Sync plugin.
 *
 * `fetchImpl` and `timeoutMs` are injectable so hermetic tests can point the
 * connector at a local mock Google API and keep timeouts short.
 */
export function createGoogleDrivePlugin(
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): ConnectorPlugin<GoogleDriveConfig> {
  const fetchImpl: FetchImpl =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const context: RequestContext = { fetchImpl, timeoutMs };

  return {
    id: "gdrive",
    label: "Google Drive Sync",
    description:
      "Sync shared Google Drive folders via a service account — regular files sync as-is; Docs, Sheets & Slides export cleanly to Markdown, CSV and text.",
    configSchema: CONFIG_SCHEMA,
    validateConfig(config: GoogleDriveConfig): void {
      validateGoogleDriveConfig(config);
    },
    async verify(
      config: GoogleDriveConfig,
      secrets: Record<string, string>,
    ): Promise<ConnectorVerifyResult> {
      let resolved: ResolvedDriveConfig;
      try {
        validateGoogleDriveConfig(config);
        resolved = resolveDriveConfig(config);
      } catch (error) {
        return { ok: false, message: stripCode(errorText(error)) };
      }

      let auth: DriveAuth;
      try {
        auth = await resolveDriveAuth(context, resolved, secrets ?? {}, undefined);
      } catch (error) {
        return {
          ok: false,
          message: scrubConnectorSecrets(stripCode(errorText(error)), secrets ?? {}),
        };
      }

      const params = new URLSearchParams();
      params.set("fields", "user(emailAddress,displayName)");
      try {
        const result = await authorizedGet(
          context,
          `${resolved.apiBaseUrl}/drive/v3/about?${params.toString()}`,
          auth,
          undefined,
          "Google Drive about request failed",
        );
        if (result.status === 200) {
          const user = (result.body as { user?: unknown } | null)?.user;
          const email = stringField(user, "emailAddress");
          const displayName = stringField(user, "displayName");
          const account = email.length > 0 ? email : displayName.length > 0 ? displayName : "unknown account";
          return {
            ok: true,
            statusCode: 200,
            message: `Connected to Google Drive (${account})`,
          };
        }
        return {
          ok: false,
          statusCode: result.status,
          message: scrubConnectorSecrets(
            driveStatusMessage(result.status, "about request"),
            auth.scrub,
          ),
        };
      } catch (error) {
        const bag = error instanceof CortexError ? auth.scrub : secrets ?? {};
        return {
          ok: false,
          message: scrubConnectorSecrets(stripCode(errorText(error)), bag),
        };
      }
    },
    fetchDelta(
      config: GoogleDriveConfig,
      secrets: Record<string, string>,
      cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      return fetchGoogleDriveDelta(context, config, secrets, cursor, signal);
    },
  };
}

/** Default Google Drive Sync instance registered by the default registry. */
export const googleDrivePlugin: ConnectorPlugin<GoogleDriveConfig> = createGoogleDrivePlugin();
