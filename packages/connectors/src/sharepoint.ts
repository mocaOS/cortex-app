/**
 * SharePoint Sync connector (Microsoft Graph, app-only).
 *
 * Matches Cortex v1's "SharePoint Sync" app: a tenant administrator grants the
 * application access to a handful of sites (`Sites.Selected`, or
 * `Sites.Read.All`), and Cortex syncs those document libraries with **zero
 * user sign-in**. Pure `fetch` against Microsoft Graph and the Azure AD
 * `client_credentials` endpoint, no extra npm dependencies.
 *
 * - `verify()` acquires an app-only token, resolves the site and its drives and
 *   reports the library count, turning `400/401/403/404` into plain-language
 *   diagnostics with the client secret scrubbed from every message.
 * - `fetchDelta()` polls each drive's `/root/delta` (or
 *   `/root:/<folder>:/delta` when folder prefixes are configured), follows
 *   `@odata.nextLink` pagination and resumes from the `@odata.deltaLink` saved
 *   in `cursor.cursor`, so a second run reads only upstream changes.
 * - Unchanged items are skipped **before** the bytes are downloaded: the
 *   upstream `cTag`/`eTag` is remembered per item and compared first.
 * - Deleted items become `delete` events keyed on the same stable external id
 *   and `sharepoint://` source URI used for upserts, so retraction is exact.
 * - File bytes are converted through `@mocaos/cortex-parsers`'s
 *   `parseDocument(bytes, name)` into clean Markdown; `lastModifiedDateTime`
 *   becomes `validAt` for bi-temporal recall.
 *
 * The cursor is opaque to the engine, so it carries a small JSON envelope:
 * `{"links": {<drive>|<drive>:/<folder>: <deltaLink>}, "etags": {<externalId>:
 * <cTag|eTag>}}`. A bare `https://…` cursor (a single delta link) is still
 * accepted, which keeps hand-written fixtures and older rows resumable.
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

export interface SharePointConfig {
  tenantId: string;
  clientId: string;
  siteUrl: string;
  driveNames?: string[];
  folders?: string[];
  extensions?: string[];
  maxFileBytes?: number;
  graphBaseUrl?: string;
  authBaseUrl?: string;
}

/** Microsoft Graph root used when `graphBaseUrl` is not configured. */
export const DEFAULT_GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0";

/** Azure AD (Entra) authority used when `authBaseUrl` is not configured. */
export const DEFAULT_AUTH_BASE_URL = "https://login.microsoftonline.com";

/** App-only scope for Microsoft Graph. */
export const SHAREPOINT_GRAPH_SCOPE = "https://graph.microsoft.com/.default";

/** Files above this size are skipped unless `maxFileBytes` raises the ceiling. */
export const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024;

/** Absolute per-file ceiling accepted from configuration. */
export const MAX_SHAREPOINT_FILE_BYTES = 250 * 1024 * 1024;

/** Safety bound for pagination loops against a misbehaving upstream. */
const MAX_PAGES = 1000;

const DEFAULT_TIMEOUT_MS = 30_000;

const CONFIG_SCHEMA: readonly ConnectorFieldSpec[] = [
  {
    key: "tenantId",
    label: "Entra tenant id",
    type: "text",
    required: true,
    description:
      "Directory (tenant) id of the Microsoft 365 tenant that owns the site, e.g. 72f988bf-86f1-41af-91ab-2d7cd011db47.",
  },
  {
    key: "clientId",
    label: "Entra application (client) id",
    type: "text",
    required: true,
    description:
      "App registration id with an app-only Sites.Selected (or Sites.Read.All) permission and admin consent. No user sign-in is used.",
  },
  {
    key: "clientSecret",
    label: "Client secret",
    type: "secret",
    required: true,
    description:
      "Client secret value of the app registration. Encrypted at rest (AES-256-GCM) and never echoed back.",
  },
  {
    key: "siteUrl",
    label: "SharePoint site URL",
    type: "url",
    required: true,
    placeholder: "https://contoso.sharepoint.com/sites/Engineering",
    description:
      "Root URL of the site to sync. A file path, query string or fragment is rejected.",
  },
  {
    key: "driveNames",
    label: "Only these libraries",
    type: "csv",
    placeholder: "Documents, Architecture",
    description: "Optional comma-separated document library names. Empty means every library.",
  },
  {
    key: "folders",
    label: "Only these folders",
    type: "csv",
    placeholder: "Documents/Contracts, Documents/Policies",
    description: "Optional comma-separated folder paths inside each library.",
  },
  {
    key: "extensions",
    label: "Only these file types",
    type: "csv",
    placeholder: "pdf, docx, md",
    description: "Optional comma-separated file extensions. Empty means every file.",
  },
];

const SECRET_LOOKING_KEY = /(secret|token|password|apikey|credential)$/;

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

function aborted(): CortexError {
  return new CortexError("aborted", "Sync aborted");
}

function syncFailed(message: string, statusCode?: number): CortexError {
  return statusCode === undefined
    ? new CortexError("connector_sync_failed", message)
    : new CortexError("connector_sync_failed", message, { statusCode });
}

function stripCode(message: string): string {
  return message.replace(/^[a-z_]+:\s*/i, "");
}

// ---------------------------------------------------------------------------
// Config parsing
// ---------------------------------------------------------------------------

/**
 * Parse a string list from a UI form (`"Documents, Architecture"`) or an API
 * payload (`["Documents", "Architecture"]`). Empty entries are ignored and
 * duplicates are dropped case-insensitively.
 */
export function parseStringList(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  const entries = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [value];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "string" && typeof entry !== "number") {
      throw invalid("list entries must be strings");
    }
    const text = String(entry).trim();
    if (text.length === 0) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function requireText(value: unknown, field: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length === 0) throw invalid(`${field} is required`);
  return text;
}

/** Normalize `scheme://host[:port][/path]` without a trailing slash. */
export function normalizeHttpBaseUrl(raw: unknown, field: string): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text.length === 0) throw invalid(`${field} is required`);
  if (!/^https?:\/\//i.test(text)) throw invalid(`${field} must start with http:// or https://`);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid(`${field} is not a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid(`${field} must start with http:// or https://`);
  }
  if (url.hostname.length === 0) throw invalid(`${field} must contain a host`);
  if (url.search.length > 0 || url.hash.length > 0) {
    throw invalid(`${field} must not contain a query string or fragment`);
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

export interface SharePointSiteAddress {
  /** `contoso.sharepoint.com` (host only, never a port form). */
  hostname: string;
  /** Site-relative path, always beginning with `/` (root site: `/`). */
  sitePath: string;
}

/**
 * Split a site URL into the two pieces Microsoft Graph needs.
 *
 * Graph addresses a site as `/sites/{hostname}:{site-relative-path}`, so
 * `https://contoso.sharepoint.com/sites/Engineering` becomes hostname
 * `contoso.sharepoint.com` and path `/sites/Engineering`.
 */
export function parseSharePointSiteUrl(raw: string): SharePointSiteAddress {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text.length === 0) throw invalid("siteUrl is required");
  if (!/^https?:\/\//i.test(text)) throw invalid("siteUrl must start with https://");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid("siteUrl is not a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw invalid("siteUrl must start with https://");
  }
  if (url.hostname.length === 0) throw invalid("siteUrl must contain a host");
  if (url.search.length > 0 || url.hash.length > 0) {
    throw invalid("siteUrl must not contain a query string or fragment");
  }
  const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
  return {
    hostname: url.hostname.toLowerCase(),
    sitePath: segments.length === 0 ? "/" : `/${segments.join("/")}`,
  };
}

function normalizeExtensions(value: unknown): string[] {
  const out: string[] = [];
  for (const entry of parseStringList(value)) {
    const ext = entry.replace(/^\.+/, "").toLowerCase();
    if (!/^[a-z0-9][a-z0-9.+-]*$/.test(ext)) throw invalid(`extension "${entry}" is not valid`);
    if (!out.includes(ext)) out.push(ext);
  }
  return out;
}

function normalizeFolders(value: unknown): string[] {
  const out: string[] = [];
  for (const entry of parseStringList(value)) {
    const folder = entry
      .split("/")
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0)
      .join("/");
    if (folder.length === 0) continue;
    if (!out.includes(folder)) out.push(folder);
  }
  return out;
}

function parseMaxFileBytes(value: unknown): number {
  if (value === undefined || value === null || value === "") return DEFAULT_MAX_FILE_BYTES;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw invalid("maxFileBytes must be a positive integer");
  }
  return Math.min(parsed, MAX_SHAREPOINT_FILE_BYTES);
}

/**
 * Reject credential-shaped keys inside `config`.
 *
 * `assertNoConfigSecrets()` covers `token`/`apiKey`/`password`/`secret`; this
 * connector also owns `clientSecret`/`accessToken`-shaped fields, which must
 * travel in the encrypted secrets payload only.
 */
function assertNoConfigCredentials(config: Record<string, unknown>): void {
  assertNoConfigSecrets(config);
  for (const key of Object.keys(config)) {
    const normalized = key.toLowerCase().replace(/[_-]/g, "");
    if (!SECRET_LOOKING_KEY.test(normalized)) continue;
    const value = config[key];
    if (value === undefined || value === null || value === "") continue;
    throw invalid(`${key} must be supplied in secrets, not config`);
  }
}

interface ResolvedConfig {
  tenantId: string;
  clientId: string;
  site: SharePointSiteAddress;
  driveNames: string[];
  folders: string[];
  extensions: string[];
  maxFileBytes: number;
  graphBaseUrl: string;
  authBaseUrl: string;
}

function resolveConfig(config: SharePointConfig): ResolvedConfig {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw invalid("config must be an object");
  }
  const record = config as unknown as Record<string, unknown>;
  assertNoConfigCredentials(record);
  return {
    tenantId: requireText(record.tenantId, "tenantId"),
    clientId: requireText(record.clientId, "clientId"),
    site: parseSharePointSiteUrl(requireText(record.siteUrl, "siteUrl")),
    driveNames: parseStringList(record.driveNames),
    folders: normalizeFolders(record.folders),
    extensions: normalizeExtensions(record.extensions),
    maxFileBytes: parseMaxFileBytes(record.maxFileBytes),
    graphBaseUrl: normalizeHttpBaseUrl(record.graphBaseUrl ?? DEFAULT_GRAPH_BASE_URL, "graphBaseUrl"),
    authBaseUrl: normalizeHttpBaseUrl(record.authBaseUrl ?? DEFAULT_AUTH_BASE_URL, "authBaseUrl"),
  };
}

function validateSharePointConfig(config: SharePointConfig): void {
  resolveConfig(config);
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

interface HttpResult {
  status: number;
  body: unknown;
  text: string;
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

interface RequestOptions {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** Known credential values stripped from every error message. */
  secretValues?: Record<string, string>;
  /** Human label for diagnostics (`Graph drive delta`). */
  label: string;
}

/**
 * One HTTP call with the caller's abort signal linked to a request-local
 * controller (so a timeout and an operator abort both close the socket).
 * Network errors are scrubbed of known credentials before they become a
 * `CortexError`.
 */
async function httpRequest(context: RequestContext, options: RequestOptions): Promise<HttpResult> {
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort();
  const signal = options.signal;
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), context.timeoutMs);
  try {
    const response = await context.fetchImpl(options.url, {
      method: options.method ?? "GET",
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
      redirect: "follow",
    });
    const buffer = new Uint8Array(await response.arrayBuffer());
    const text = buffer.byteLength > 0 ? new TextDecoder("utf-8", { fatal: false }).decode(buffer) : "";
    let body: unknown;
    if (text.length > 0) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = undefined;
      }
    }
    return { status: response.status, body, text, bytes: buffer };
  } catch (error) {
    if (signal?.aborted) throw aborted();
    const raw = error instanceof Error ? error.message : String(error);
    const isAbort = error instanceof Error && error.name === "AbortError";
    const detail = scrubConnectorSecrets(raw, options.secretValues);
    throw syncFailed(
      isAbort
        ? `${options.label} timed out after ${context.timeoutMs}ms`
        : `${options.label} failed: ${detail}`,
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
  }
}

function bearerHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, accept: "application/json" };
}

/** Encode one Graph path segment, keeping the `:`/`,` that Graph ids contain. */
function encodeGraphSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ":").replace(/%2C/gi, ",");
}

/** Encode a `/`-separated path, segment by segment. */
function encodeGraphPath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeGraphSegment(segment))
    .join("/");
}

function stringField(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

function numberField(value: unknown, key: string): number | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function objectField(value: unknown, key: string): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = (value as Record<string, unknown>)[key];
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
}

function valueArray(body: unknown): unknown[] {
  if (body === null || typeof body !== "object") return [];
  const value = (body as { value?: unknown }).value;
  return Array.isArray(value) ? value : [];
}

function statusMessage(status: number, resource: string): string {
  if (status === 401) {
    return (
      `Microsoft Graph rejected the app-only token while reading ${resource} (HTTP 401). ` +
      "Check that the client secret has not expired and that admin consent was granted."
    );
  }
  if (status === 403) {
    return (
      `SharePoint denied access to ${resource} (HTTP 403). Grant the app Sites.Selected for this ` +
      "site (or Sites.Read.All) and re-consent, then retry."
    );
  }
  if (status === 404) {
    return `${resource} was not found (HTTP 404). Check siteUrl, driveNames and folders.`;
  }
  if (status === 429) {
    return `SharePoint throttled the request for ${resource} (HTTP 429). Retry later.`;
  }
  return `SharePoint returned HTTP ${status} while reading ${resource}.`;
}

function tokenFailure(status: number, detail: string): CortexError {
  const suffix = detail.length > 0 ? ` (${detail})` : "";
  if (status === 400 || status === 401) {
    return syncFailed(
      `Azure AD rejected the app credentials (HTTP ${status}). Check tenantId, clientId and the ` +
        `client secret, and that admin consent was granted${suffix}.`,
      status,
    );
  }
  if (status === 403) {
    return syncFailed(
      `Azure AD denied the client-credentials grant (HTTP 403). Admin consent for ` +
        `Sites.Selected (or Sites.Read.All) is missing${suffix}.`,
      status,
    );
  }
  return syncFailed(`Azure AD token endpoint returned HTTP ${status}${suffix}.`, status);
}

/** Pull the upstream `error`/`error_description` out of a token response. */
function tokenErrorDetail(body: unknown): string {
  const description = stringField(body, "error_description") ?? stringField(body, "error");
  if (description === undefined) return "";
  return description.replace(/\r?\n/g, " ").slice(0, 300);
}

// ---------------------------------------------------------------------------
// App-only token
// ---------------------------------------------------------------------------

/**
 * Acquire a Microsoft Graph access token with the app-only
 * `client_credentials` grant.
 *
 * A directly supplied `secrets.accessToken` (an operator-pasted token or a
 * short-lived test token) short-circuits the Azure AD call entirely.
 */
async function acquireAccessToken(
  context: RequestContext,
  config: ResolvedConfig,
  secrets: Record<string, string>,
  signal: AbortSignal | undefined,
): Promise<string> {
  const direct = typeof secrets.accessToken === "string" ? secrets.accessToken.trim() : "";
  if (direct.length > 0) return direct;

  const clientSecret = typeof secrets.clientSecret === "string" ? secrets.clientSecret.trim() : "";
  if (clientSecret.length === 0) {
    throw invalid("A SharePoint client secret is required (or a pre-acquired accessToken)");
  }

  const url = `${config.authBaseUrl}/${encodeGraphSegment(config.tenantId)}/oauth2/v2.0/token`;
  const form = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: config.clientId,
    client_secret: clientSecret,
    scope: SHAREPOINT_GRAPH_SCOPE,
  });

  const response = await httpRequest(context, {
    url,
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: form.toString(),
    signal,
    secretValues: secrets,
    label: "Azure AD token request",
  });

  if (response.status < 200 || response.status >= 300) {
    throw tokenFailure(
      response.status,
      scrubConnectorSecrets(tokenErrorDetail(response.body), secrets),
    );
  }

  const token = stringField(response.body, "access_token");
  if (token === undefined) {
    throw syncFailed("Azure AD token response did not include an access_token");
  }
  return token;
}

// ---------------------------------------------------------------------------
// Site + drive resolution
// ---------------------------------------------------------------------------

export interface SharePointSite {
  id: string;
  displayName: string;
  webUrl: string;
}

export interface SharePointDrive {
  id: string;
  name: string;
  webUrl: string;
  driveType: string;
}

async function resolveSite(
  context: RequestContext,
  config: ResolvedConfig,
  token: string,
  signal: AbortSignal | undefined,
  secrets: Record<string, string>,
): Promise<SharePointSite> {
  const key = `${config.site.hostname}:${config.site.sitePath}`;
  const response = await httpRequest(context, {
    url: `${config.graphBaseUrl}/sites/${encodeGraphPath(key)}`,
    headers: bearerHeaders(token),
    signal,
    secretValues: secrets,
    label: "SharePoint site lookup",
  });

  if (response.status === 404) {
    throw syncFailed(
      `SharePoint site '${config.site.hostname}${config.site.sitePath}' was not found (HTTP 404). ` +
        "Check siteUrl and that Sites.Selected was granted for exactly this site.",
      404,
    );
  }
  if (response.status >= 400) {
    throw syncFailed(statusMessage(response.status, "the site"), response.status);
  }

  const id = stringField(response.body, "id");
  if (id === undefined) {
    throw syncFailed("SharePoint site lookup returned no site id");
  }
  return {
    id,
    displayName:
      stringField(response.body, "displayName") ??
      stringField(response.body, "name") ??
      config.site.hostname,
    webUrl: stringField(response.body, "webUrl") ?? `https://${config.site.hostname}`,
  };
}

async function listDrives(
  context: RequestContext,
  config: ResolvedConfig,
  token: string,
  site: SharePointSite,
  signal: AbortSignal | undefined,
  secrets: Record<string, string>,
): Promise<SharePointDrive[]> {
  const drives: SharePointDrive[] = [];
  let url: string | undefined = `${config.graphBaseUrl}/sites/${encodeGraphSegment(site.id)}/drives`;

  for (let page = 0; page < MAX_PAGES && url !== undefined; page += 1) {
    const requestUrl = url;
    const response = await httpRequest(context, {
      url: requestUrl,
      headers: bearerHeaders(token),
      signal,
      secretValues: secrets,
      label: "SharePoint library listing",
    });
    if (response.status >= 400) {
      throw syncFailed(statusMessage(response.status, "the document libraries"), response.status);
    }
    for (const entry of valueArray(response.body)) {
      const id = stringField(entry, "id");
      if (id === undefined) continue;
      drives.push({
        id,
        name: stringField(entry, "name") ?? id,
        webUrl: stringField(entry, "webUrl") ?? "",
        driveType: stringField(entry, "driveType") ?? "",
      });
    }
    url = stringField(response.body, "@odata.nextLink");
  }
  return drives;
}

/**
 * Apply the `driveNames` filter.
 *
 * A configured name that matches nothing is a hard error: silently syncing zero
 * libraries is the worst possible outcome for an unattended connector.
 */
function selectDrives(all: SharePointDrive[], names: string[]): SharePointDrive[] {
  if (names.length === 0) return all;
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const selected = all.filter((drive) => wanted.has(drive.name.toLowerCase()));
  if (selected.length === 0) {
    const available = all.map((drive) => drive.name).join(", ");
    throw syncFailed(
      `None of the configured libraries (${names.join(", ")}) exist on this site. ` +
        `Available libraries: ${available.length > 0 ? available : "(none)"}.`,
    );
  }
  return selected;
}

// ---------------------------------------------------------------------------
// Cursor state (delta links + upstream etags)
// ---------------------------------------------------------------------------

interface SharePointCursorState {
  /** target key (`driveId` or `driveId::folder`) → `@odata.deltaLink`. */
  links: Record<string, string>;
  /** externalId → last seen `cTag`/`eTag`, used to skip unchanged downloads. */
  etags: Record<string, string>;
}

function copyStringMap(source: unknown, target: Record<string, string>): void {
  if (source === null || typeof source !== "object") return;
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (typeof value === "string" && value.length > 0) target[key] = value;
  }
}

/**
 * Decode the plugin-owned cursor payload.
 *
 * Accepts the JSON envelope, and also a bare delta link (used by early rows and
 * by fixtures) which is bound to `fallbackLinkKey`.
 */
export function parseSharePointCursorState(
  raw: string | undefined,
  fallbackLinkKey?: string,
): SharePointCursorState {
  const state: SharePointCursorState = { links: {}, etags: {} };
  if (typeof raw !== "string" || raw.trim().length === 0) return state;
  const text = raw.trim();
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        copyStringMap(record.links, state.links);
        copyStringMap(record.etags, state.etags);
        return state;
      }
    } catch {
      // Not JSON: fall through to the bare-link interpretation.
    }
  }
  if (/^https?:\/\//i.test(text) && fallbackLinkKey !== undefined) {
    state.links[fallbackLinkKey] = text;
  }
  return state;
}

function serializeCursorState(state: SharePointCursorState): string {
  const links = Object.keys(state.links).length > 0 ? state.links : undefined;
  const etags = Object.keys(state.etags).length > 0 ? state.etags : undefined;
  if (links === undefined && etags === undefined) return "";
  return JSON.stringify(links === undefined ? { etags } : etags === undefined ? { links } : { links, etags });
}

// ---------------------------------------------------------------------------
// Delta polling
// ---------------------------------------------------------------------------

interface DeltaTarget {
  drive: SharePointDrive;
  folder?: string;
}

function targetKey(target: DeltaTarget): string {
  return target.folder === undefined ? target.drive.id : `${target.drive.id}::${target.folder}`;
}

function buildDeltaUrl(
  graphBaseUrl: string,
  driveId: string,
  folder: string | undefined,
): string {
  const drive = `${graphBaseUrl}/drives/${encodeGraphSegment(driveId)}`;
  if (folder === undefined) return `${drive}/root/delta`;
  return `${drive}/root:/${encodeGraphPath(folder)}:/delta`;
}

function fileExtension(name: string): string {
  const index = name.lastIndexOf(".");
  if (index <= 0 || index === name.length - 1) return "";
  return name.slice(index + 1).toLowerCase();
}

/**
 * Render one SharePoint file as contextual Markdown.
 *
 * The header carries the library, folder and provenance URL so recall can
 * answer "where does this policy live?" even when the body never mentions it.
 */
export function renderSharePointDocument(input: {
  title: string;
  fileName: string;
  siteName: string;
  driveName: string;
  folderPath: string;
  lastModified?: string;
  webUrl?: string;
  content: string;
}): string {
  const location = [
    `Site: ${input.siteName}`,
    `Library: ${input.driveName}`,
    `Path: ${input.folderPath.length > 0 ? input.folderPath : "/"}`,
    `File: ${input.fileName}`,
  ];
  if (input.lastModified !== undefined) location.push(`Modified: ${input.lastModified}`);
  const header = [`# ${input.title}`, location.join(" · ")];
  if (input.webUrl !== undefined && input.webUrl.length > 0) {
    header.push(`Source: ${input.webUrl}`);
  }
  const body = input.content.trim().length > 0 ? input.content : "(no extractable text)";
  return `${header.join("\n")}\n\n${body}`;
}

/** Folder path (`/drives/<id>/root:/Contracts`) as a human path. */
function folderPathFromItem(item: unknown): string {
  const parent = objectField(item, "parentReference");
  const path = parent !== undefined ? stringField(parent, "path") : undefined;
  if (path === undefined) return "";
  const marker = "/root:";
  const index = path.indexOf(marker);
  if (index === -1) return "";
  return path
    .slice(index + marker.length)
    .split("/")
    .filter((segment) => segment.length > 0)
    .join("/");
}

function itemTag(item: unknown): string | undefined {
  return stringField(item, "cTag") ?? stringField(item, "eTag");
}

function itemTimestamp(item: unknown): number | undefined {
  const raw = stringField(item, "lastModifiedDateTime");
  if (raw === undefined) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

interface ItemContext {
  config: ResolvedConfig;
  site: SharePointSite;
  drive: SharePointDrive;
  state: SharePointCursorState;
}

function toConnectorDocument(
  itemContext: ItemContext,
  item: unknown,
  parsed: ParsedDocument,
): ConnectorDocument {
  const { config, site, drive } = itemContext;
  const driveId = drive.id;
  const itemId = stringField(item, "id") ?? "";
  const fileName = stringField(item, "name") ?? itemId;
  const tag = itemTag(item) ?? "";
  const webUrl = stringField(item, "webUrl") ?? "";
  const lastModified = stringField(item, "lastModifiedDateTime");
  const folderPath = folderPathFromItem(item);
  const title = parsed.title.trim().length > 0 ? parsed.title.trim() : fileName;

  const content = renderSharePointDocument({
    title,
    fileName,
    siteName: site.displayName,
    driveName: drive.name,
    folderPath,
    ...(lastModified !== undefined ? { lastModified } : {}),
    ...(webUrl.length > 0 ? { webUrl } : {}),
    content: parsed.markdown,
  });

  const externalId = `${driveId}:${itemId}`;
  const contentHash = sha256Hex(
    JSON.stringify(["sharepoint-v1", driveId, itemId, tag, title, fileName, parsed.markdown]),
  );

  const fileFacet = objectField(item, "file");
  const metadata: Record<string, unknown> = {
    siteId: site.id,
    driveId,
    driveName: drive.name,
    webUrl,
    folderPath,
    fileName,
    etag: tag || null,
    lastModified: lastModified ?? null,
    format: parsed.format,
    size: numberField(item, "size") ?? null,
    mimeType: fileFacet !== undefined ? (stringField(fileFacet, "mimeType") ?? null) : null,
  };
  if (parsed.warnings.length > 0) metadata.warnings = parsed.warnings;

  const doc: ConnectorDocument = {
    externalId,
    sourceUri: `sharepoint://${config.site.hostname}/drives/${driveId}/items/${itemId}`,
    title,
    content,
    contentHash,
    metadata,
  };
  const validAt = itemTimestamp(item);
  if (validAt !== undefined) doc.validAt = validAt;
  return doc;
}

async function loadItemBytes(
  context: RequestContext,
  config: ResolvedConfig,
  token: string,
  drive: SharePointDrive,
  item: unknown,
  signal: AbortSignal | undefined,
  secrets: Record<string, string>,
): Promise<Uint8Array> {
  const itemId = stringField(item, "id") ?? "";
  const resource = `'${stringField(item, "name") ?? itemId}' in library '${drive.name}'`;
  const downloadUrl = stringField(item, "@microsoft.graph.downloadUrl");

  if (downloadUrl !== undefined) {
    // `@microsoft.graph.downloadUrl` is pre-authenticated and short-lived; the
    // bearer token must not leak to it, so no Authorization header is sent.
    const response = await httpRequest(context, {
      url: downloadUrl,
      signal,
      secretValues: secrets,
      label: `SharePoint download of ${resource}`,
    });
    if (response.status >= 400) {
      throw syncFailed(
        `SharePoint download of ${resource} failed (HTTP ${response.status}).`,
        response.status,
      );
    }
    return response.bytes;
  }

  const url =
    `${config.graphBaseUrl}/drives/${encodeGraphSegment(drive.id)}/items/` +
    `${encodeGraphSegment(itemId)}/content`;
  const response = await httpRequest(context, {
    url,
    headers: { authorization: `Bearer ${token}` },
    signal,
    secretValues: secrets,
    label: `SharePoint download of ${resource}`,
  });
  if (response.status >= 400) {
    throw syncFailed(statusMessage(response.status, resource), response.status);
  }
  return response.bytes;
}

/**
 * Turn one delta item into zero or one events.
 *
 * Folders are containers, unchanged items are skipped by their upstream
 * `cTag`/`eTag` (no download), oversized/extensions-filtered files are skipped,
 * `deleted` items become retractions and every remaining file is downloaded,
 * parsed and emitted as an upsert.
 */
async function* handleDeltaItem(
  context: RequestContext,
  itemContext: ItemContext,
  token: string,
  item: unknown,
  signal: AbortSignal | undefined,
  secrets: Record<string, string>,
): AsyncGenerator<ConnectorDeltaEvent> {
  const { config, drive, state } = itemContext;
  const itemId = stringField(item, "id");
  if (itemId === undefined) return;
  const externalId = `${drive.id}:${itemId}`;
  const sourceUri = `sharepoint://${config.site.hostname}/drives/${drive.id}/items/${itemId}`;

  if (item !== null && typeof item === "object" && "deleted" in (item as Record<string, unknown>)) {
    delete state.etags[externalId];
    yield { kind: "delete", externalId, sourceUri };
    return;
  }

  // A folder facet without a file facet is a container, not a document.
  if (objectField(item, "folder") !== undefined && objectField(item, "file") === undefined) {
    return;
  }

  const fileName = stringField(item, "name") ?? "";
  if (config.extensions.length > 0 && !config.extensions.includes(fileExtension(fileName))) {
    return;
  }

  const size = numberField(item, "size");
  if (size !== undefined && size > config.maxFileBytes) return;

  const tag = itemTag(item);
  if (tag !== undefined && state.etags[externalId] === tag) return;

  const bytes = await loadItemBytes(context, config, token, drive, item, signal, secrets);
  const parsed = await parseDocument(bytes, fileName);
  yield { kind: "upsert", doc: toConnectorDocument(itemContext, item, parsed) };
  if (tag !== undefined) state.etags[externalId] = tag;
}

async function* pollTarget(
  context: RequestContext,
  itemContext: ItemContext,
  token: string,
  target: DeltaTarget,
  signal: AbortSignal | undefined,
  secrets: Record<string, string>,
): AsyncGenerator<ConnectorDeltaEvent> {
  const key = targetKey(target);
  let url: string | undefined =
    itemContext.state.links[key] ?? buildDeltaUrl(itemContext.config.graphBaseUrl, target.drive.id, target.folder);
  const resource = `the delta feed of library '${target.drive.name}'`;

  for (let page = 0; page < MAX_PAGES && url !== undefined; page += 1) {
    if (signal?.aborted) throw aborted();
    const requestUrl = url;
    const response = await httpRequest(context, {
      url: requestUrl,
      headers: bearerHeaders(token),
      signal,
      secretValues: secrets,
      label: `SharePoint delta of library '${target.drive.name}'`,
    });
    if (response.status >= 400) {
      throw syncFailed(statusMessage(response.status, resource), response.status);
    }

    for (const item of valueArray(response.body)) {
      if (signal?.aborted) throw aborted();
      yield* handleDeltaItem(context, itemContext, token, item, signal, secrets);
    }

    const next = stringField(response.body, "@odata.nextLink");
    if (next !== undefined) {
      url = next;
      continue;
    }
    const delta = stringField(response.body, "@odata.deltaLink");
    if (delta !== undefined) itemContext.state.links[key] = delta;
    url = undefined;
  }
}

async function* fetchSharePointDelta(
  context: RequestContext,
  config: SharePointConfig,
  secrets: Record<string, string>,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal,
): AsyncIterable<ConnectorDeltaEvent> {
  const resolved = resolveConfig(config);
  const token = await acquireAccessToken(context, resolved, secrets, signal);
  const site = await resolveSite(context, resolved, token, signal, secrets);
  const drives = selectDrives(await listDrives(context, resolved, token, site, signal, secrets), resolved.driveNames);

  const targets: DeltaTarget[] = [];
  for (const drive of drives) {
    if (resolved.folders.length === 0) targets.push({ drive });
    else for (const folder of resolved.folders) targets.push({ drive, folder });
  }

  const state = parseSharePointCursorState(
    cursor.cursor,
    targets.length > 0 ? targetKey(targets[0] as DeltaTarget) : undefined,
  );

  for (const target of targets) {
    if (signal.aborted) throw aborted();
    const itemContext: ItemContext = { config: resolved, site, drive: target.drive, state };
    yield* pollTarget(context, itemContext, token, target, signal, secrets);
  }

  const serialized = serializeCursorState(state);
  if (serialized.length > 0) cursor.cursor = serialized;
  else delete cursor.cursor;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * Build the SharePoint Sync plugin.
 *
 * `fetchImpl` and `timeoutMs` are injectable so hermetic tests can point the
 * connector at a local mock Graph + Azure AD server.
 */
export function createSharePointPlugin(
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): ConnectorPlugin<SharePointConfig> {
  const fetchImpl: FetchImpl =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const context: RequestContext = { fetchImpl, timeoutMs };

  return {
    id: "sharepoint",
    label: "SharePoint Sync",
    description:
      "Sync SharePoint document libraries with app-only access and Microsoft Graph change feeds — admin-granted sites, zero user sign-in.",
    configSchema: CONFIG_SCHEMA,
    validateConfig(config: SharePointConfig): void {
      validateSharePointConfig(config);
    },
    async verify(
      config: SharePointConfig,
      secrets: Record<string, string>,
    ): Promise<ConnectorVerifyResult> {
      const credentials = secrets ?? {};
      try {
        const resolved = resolveConfig(config);
        const token = await acquireAccessToken(context, resolved, credentials, undefined);
        const site = await resolveSite(context, resolved, token, undefined, credentials);
        const drives = selectDrives(
          await listDrives(context, resolved, token, site, undefined, credentials),
          resolved.driveNames,
        );
        return {
          ok: true,
          statusCode: 200,
          message: `Connected to SharePoint site '${site.displayName}' (${drives.length} libraries)`,
        };
      } catch (error) {
        const message = error instanceof Error ? stripCode(error.message) : String(error);
        const statusCode =
          error instanceof CortexError && typeof error.details?.statusCode === "number"
            ? (error.details.statusCode as number)
            : undefined;
        const result: ConnectorVerifyResult = {
          ok: false,
          message: scrubConnectorSecrets(message, credentials),
        };
        if (statusCode !== undefined) result.statusCode = statusCode;
        return result;
      }
    },
    fetchDelta(
      config: SharePointConfig,
      secrets: Record<string, string>,
      cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      return fetchSharePointDelta(context, config, secrets ?? {}, cursor, signal);
    },
  };
}

/** Default SharePoint Sync connector instance (registered by opt-in wiring). */
export const sharePointPlugin: ConnectorPlugin<SharePointConfig> = createSharePointPlugin();
