/**
 * OneDrive Sync connector.
 *
 * Pure `fetch` against Microsoft Graph (`/v1.0`) with zero extra npm
 * dependencies, using Microsoft Graph's native **delta** change feed as the
 * sync engine:
 *
 * - `verify()` performs one cheap authenticated read (`/me/drive`) and turns
 *   `401`/`403` into plain-language diagnostics instead of opaque failures.
 * - `fetchDelta()` walks each configured folder's `/delta` feed, following
 *   `@odata.nextLink` until the terminal `@odata.deltaLink`, and persists that
 *   delta link per folder so the next run resumes incrementally instead of
 *   re-enumerating the whole drive.
 * - Items carrying the `deleted` facet become `delete` events (exact-URI
 *   retraction on the engine side); file items are downloaded, parsed through
 *   `parseDocument()` and emitted as contextual Markdown.
 * - `validAt` is the file's `lastModifiedDateTime`, so recalled evidence keeps
 *   its upstream temporal position (bi-temporal fidelity).
 * - Unchanged files are skipped before any download by comparing the item's
 *   `cTag`/`eTag` against the cursor's stored change token.
 *
 * Authentication works without a client secret: either a pre-issued access
 * token (`secrets.accessToken`, or the legacy `secrets.token`) or a refresh
 * token exchanged at the tenant's OAuth2 v2.0 token endpoint as a public
 * client (`config.clientId` + `secrets.refreshToken`). No client secret is
 * ever needed for the device-code / public-client flow.
 */

import { CortexError } from "@mocaos/cortex-core";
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

// ---------------------------------------------------------------------------
// Public configuration
// ---------------------------------------------------------------------------

/** OneDrive connector configuration (everything except credentials). */
export interface OneDriveConfig {
  /** Drive folders to track, e.g. `["/Documents", "/Notes"]`; empty means the drive root. */
  folders?: string[];
  /** Azure AD application (client) id used for public-client refresh-token exchange. */
  clientId?: string;
  /** Azure AD tenant id/domain (`common` by default). */
  tenantId?: string;
  /** File extensions to ingest (empty means every file). */
  extensions?: string[];
  /** Per-file byte ceiling before parsing (default 64 MiB). */
  maxFileBytes?: number;
  /** Microsoft Graph base URL (`https://graph.microsoft.com/v1.0` by default). */
  graphBaseUrl?: string;
  /** Azure AD authority base URL (`https://login.microsoftonline.com` by default). */
  authBaseUrl?: string;
}

export const DEFAULT_GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0";
export const DEFAULT_AUTH_BASE_URL = "https://login.microsoftonline.com";
export const DEFAULT_ONEDRIVE_MAX_FILE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_ONEDRIVE_TENANT_ID = "common";

/** Scope requested for the public-client refresh exchange. */
const ONEDRIVE_REFRESH_SCOPE = "https://graph.microsoft.com/.default";

/** Safety bound for delta pagination loops against a misbehaving upstream. */
const MAX_PAGES = 1000;

const DEFAULT_TIMEOUT_MS = 20_000;

const CONFIG_SCHEMA: readonly ConnectorFieldSpec[] = [
  {
    key: "folders",
    label: "Folders",
    type: "csv",
    placeholder: "/Documents, /Notes",
    description:
      "Comma-separated drive folders to track (leading slash, e.g. /Documents). Empty means the whole drive root.",
  },
  {
    key: "clientId",
    label: "Application (client) ID",
    type: "text",
    description:
      "Azure AD application id. Optional: only needed to exchange a refresh token (public client, no client secret).",
  },
  {
    key: "tenantId",
    label: "Directory (tenant) ID",
    type: "text",
    defaultValue: DEFAULT_ONEDRIVE_TENANT_ID,
    description: "Azure AD tenant id or domain. Defaults to \"common\" for multi-tenant sign-in.",
  },
  {
    key: "accessToken",
    label: "Access token",
    type: "secret",
    description:
      "Pre-issued Microsoft Graph access token. Optional if a refresh token (and client id) is provided.",
  },
  {
    key: "refreshToken",
    label: "Refresh token",
    type: "secret",
    description:
      "OAuth2 refresh token. Optional; exchanged as a public client using the application id above.",
  },
  {
    key: "extensions",
    label: "Only these extensions",
    type: "csv",
    placeholder: "pdf, docx, md",
    description: "Optional comma-separated file extensions. Empty means every file in the tracked folders.",
  },
];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

function aborted(): CortexError {
  return new CortexError("aborted", "Sync aborted");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function stripCode(message: string): string {
  return message.replace(/^[a-z_]+:\s*/i, "");
}

/**
 * Normalize an HTTP(S) base URL, dropping any trailing slash.
 *
 * Accepts the Microsoft defaults (which carry the `/v1.0` path) and any local
 * mock/sovereign-cloud host. Query strings and fragments are rejected.
 */
export function normalizeOneDriveBaseUrl(raw: unknown, label: string): string {
  const trimmed = String(raw ?? "").trim();
  if (trimmed.length === 0) throw invalid(`${label} is required`);
  if (!/^https?:\/\//i.test(trimmed)) {
    throw invalid(`${label} must start with http:// or https://`);
  }
  let url: URL;
  try {
    url = new URL(trimmed);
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

/**
 * Parse the `folders` form/API field into normalized folder paths.
 *
 * Accepts `"/Documents, /Notes"`, `["/Documents", "/Notes"]` and single values.
 * The drive root is represented by `"/"`; an empty result means "no folders
 * configured", which the connector interprets as the drive root.
 */
export function parseOneDriveFolders(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  const entries = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [value];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const text = stringValue(entry).trim();
    if (text.length === 0) continue;
    const path = `/${text.replace(/^\/+/, "").replace(/\/+$/, "")}`;
    if (path === "/") continue;
    if (seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

/** Parse the `extensions` field into lowercase, dot-less extensions. */
export function parseOneDriveExtensions(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  const entries = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [value];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const text = stringValue(entry).trim().toLowerCase().replace(/^\.+/, "");
    if (text.length === 0) continue;
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function parseMaxFileBytes(value: unknown): number {
  if (value === undefined || value === null || value === "") return DEFAULT_ONEDRIVE_MAX_FILE_BYTES;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw invalid("maxFileBytes must be a positive integer");
  }
  return parsed;
}

/** Reject credentials that leaked into `config` instead of `secrets`. */
function rejectConfigCredentials(config: Record<string, unknown>): void {
  for (const key of [
    "accessToken",
    "refreshToken",
    "access_token",
    "refresh_token",
    "clientSecret",
    "client_secret",
  ]) {
    const value = config[key];
    if (value === undefined || value === null || value === "") continue;
    throw invalid(`${key} must be supplied in secrets, not config`);
  }
}

function validateOneDriveConfig(config: OneDriveConfig): void {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw invalid("config must be an object");
  }
  const record = config as unknown as Record<string, unknown>;
  assertNoConfigSecrets(record);
  rejectConfigCredentials(record);
  normalizeOneDriveBaseUrl(config.graphBaseUrl ?? DEFAULT_GRAPH_BASE_URL, "graphBaseUrl");
  normalizeOneDriveBaseUrl(config.authBaseUrl ?? DEFAULT_AUTH_BASE_URL, "authBaseUrl");
  parseOneDriveFolders(config.folders);
  parseOneDriveExtensions(config.extensions);
  parseMaxFileBytes(config.maxFileBytes);
  if (config.clientId !== undefined && config.clientId !== null && typeof config.clientId !== "string") {
    throw invalid("clientId must be a string");
  }
  if (config.tenantId !== undefined && config.tenantId !== null && typeof config.tenantId !== "string") {
    throw invalid("tenantId must be a string");
  }
}

function parseGraphDate(value: unknown): number | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const parsed = Date.parse(value.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

interface HttpResponse {
  status: number;
  text: string;
  bytes: Uint8Array;
  json: unknown;
}

type FetchImpl = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

interface RequestContext {
  fetchImpl: FetchImpl;
  timeoutMs: number;
}

interface RequestInitLike {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/**
 * One request. The caller's `signal` is linked to a request-local controller so
 * a timeout and an operator abort both terminate the socket. Status handling is
 * left to the caller; only transport failures become `CortexError`s.
 */
async function request(
  context: RequestContext,
  url: string,
  init: RequestInitLike,
  signal: AbortSignal | undefined,
): Promise<HttpResponse> {
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), context.timeoutMs);
  try {
    const response = await context.fetchImpl(url, {
      method: init.method ?? "GET",
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal: controller.signal,
      redirect: "follow",
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    let json: unknown;
    if (text.length > 0) {
      try {
        json = JSON.parse(text) as unknown;
      } catch {
        json = undefined;
      }
    }
    return { status: response.status, text, bytes, json };
  } catch (error) {
    if (signal?.aborted) throw aborted();
    const raw = error instanceof Error ? error.message : String(error);
    throw new CortexError("connector_sync_failed", `OneDrive request failed: ${raw}`);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
  }
}

function statusMessage(status: number): string {
  if (status === 401) return "OneDrive rejected the access token (HTTP 401).";
  if (status === 403) {
    return "OneDrive denied access to the drive (HTTP 403). Grant the Files.Read.All scope.";
  }
  if (status === 404) return "OneDrive endpoint not found (HTTP 404). Check graphBaseUrl.";
  if (status === 410) return "OneDrive delta token expired (HTTP 410); a full resync is required.";
  if (status === 429) return "OneDrive throttled the request (HTTP 429). Try again shortly.";
  return `OneDrive returned HTTP ${status}.`;
}

function authHeaders(token: string, accept: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, Accept: accept };
}

function graphBaseFor(config: OneDriveConfig): string {
  return normalizeOneDriveBaseUrl(config.graphBaseUrl ?? DEFAULT_GRAPH_BASE_URL, "graphBaseUrl");
}

function authBaseFor(config: OneDriveConfig): string {
  return normalizeOneDriveBaseUrl(config.authBaseUrl ?? DEFAULT_AUTH_BASE_URL, "authBaseUrl");
}

function tenantFor(config: OneDriveConfig): string {
  const tenant = stringValue(config.tenantId).trim();
  return tenant.length > 0 ? tenant : DEFAULT_ONEDRIVE_TENANT_ID;
}

// ---------------------------------------------------------------------------
// Token resolution
// ---------------------------------------------------------------------------

/**
 * Exchange a refresh token for an access token at the tenant's OAuth2 v2.0
 * endpoint as a **public client** (no client secret).
 */
async function exchangeRefreshToken(
  context: RequestContext,
  config: OneDriveConfig,
  refreshToken: string,
  clientId: string,
  signal: AbortSignal | undefined,
  scrub: Record<string, string>,
): Promise<string> {
  const url = `${authBaseFor(config)}/${encodeURIComponent(tenantFor(config))}/oauth2/v2.0/token`;
  const body = new URLSearchParams({
    client_id: clientId,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    scope: ONEDRIVE_REFRESH_SCOPE,
  }).toString();
  const response = await request(
    context,
    url,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
    },
    signal,
  );
  if (response.status >= 400) {
    const payload = asRecord(response.json);
    const detail =
      stringValue(payload?.error_description).trim() ||
      stringValue(payload?.error).trim() ||
      statusMessage(response.status);
    throw new CortexError(
      "connector_sync_failed",
      scrubConnectorSecrets(`OneDrive token refresh failed: ${detail}`, scrub),
    );
  }
  const payload = asRecord(response.json);
  const accessToken = stringValue(payload?.access_token).trim();
  if (accessToken.length === 0) {
    throw new CortexError("connector_sync_failed", "OneDrive token refresh returned no access token.");
  }
  return accessToken;
}

/**
 * Resolve the bearer token for this run.
 *
 * Preferred path: refresh-token exchange with a configured `clientId`.
 * Fallback: a pre-issued `secrets.accessToken` (or the legacy `secrets.token`).
 */
async function resolveAccessToken(
  context: RequestContext,
  config: OneDriveConfig,
  secrets: Record<string, string>,
  signal: AbortSignal | undefined,
  scrub: Record<string, string>,
): Promise<string> {
  const refreshToken = stringValue(secrets.refreshToken).trim();
  const clientId = stringValue(config.clientId).trim();
  if (refreshToken.length > 0 && clientId.length > 0) {
    return exchangeRefreshToken(context, config, refreshToken, clientId, signal, scrub);
  }
  const direct =
    stringValue(secrets.accessToken).trim() || stringValue(secrets.token).trim();
  if (direct.length === 0) {
    throw invalid(
      "OneDrive access token is required (provide secrets.accessToken, or a refreshToken with a clientId)",
    );
  }
  return direct;
}

// ---------------------------------------------------------------------------
// Delta cursor
// ---------------------------------------------------------------------------

/**
 * The plugin's own watermark, serialized into `ConnectorSyncCursor.cursor`.
 *
 * `deltaLinks` stores the terminal `@odata.deltaLink` per folder so the next
 * run resumes incrementally. `trackedItems` records which external ids were
 * last seen under each folder, so a `410 Gone` resync can retract items that
 * were deleted upstream while the delta token had expired (the engine's
 * `itemHashes` is global and carries no folder membership).
 */
interface OneDriveCursorState {
  deltaLinks: Record<string, string>;
  trackedItems: Record<string, string[]>;
}

function emptyCursorState(): OneDriveCursorState {
  return { deltaLinks: {}, trackedItems: {} };
}

function parseCursorState(raw: string | undefined): OneDriveCursorState {
  const empty = emptyCursorState();
  if (typeof raw !== "string" || raw.length === 0) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    // A legacy/opaque cursor is simply treated as "start fresh".
    return empty;
  }
  const record = asRecord(parsed);
  if (!record) return empty;

  const deltaLinks = asRecord(record.deltaLinks);
  const trackedItems = asRecord(record.trackedItems);
  if (deltaLinks !== undefined || trackedItems !== undefined) {
    for (const [folder, link] of Object.entries(deltaLinks ?? {})) {
      if (typeof link === "string" && link.length > 0) empty.deltaLinks[folder] = link;
    }
    for (const [folder, ids] of Object.entries(trackedItems ?? {})) {
      if (!Array.isArray(ids)) continue;
      const cleaned = ids.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      );
      if (cleaned.length > 0) empty.trackedItems[folder] = [...new Set(cleaned)];
    }
    return empty;
  }

  // Backward compatibility: the earlier flat `{ "/folder": "<deltaLink>" }` shape.
  for (const [folder, link] of Object.entries(record)) {
    if (typeof link === "string" && link.length > 0) empty.deltaLinks[folder] = link;
  }
  return empty;
}

/**
 * Which external ids were previously tracked under one folder.
 *
 * Prefers the plugin's own folder membership. A legacy cursor (no membership)
 * falls back to the engine's global `itemHashes`, but only for a single-folder
 * configuration — with several folders, every tracked item would otherwise
 * look like it vanished from this one during a 410 resync.
 */
function resolveTrackedIds(
  state: OneDriveCursorState,
  folder: string,
  targetCount: number,
  cursor: ConnectorSyncCursor,
): string[] {
  const recorded = state.trackedItems[folder];
  if (recorded !== undefined) return recorded.slice();
  if (targetCount === 1) return Object.keys(cursor.itemHashes);
  return [];
}

function initialDeltaUrl(graphBase: string, folder: string): string {
  const path = folder.replace(/^\/+/, "").replace(/\/+$/, "");
  if (path.length === 0) return `${graphBase}/me/drive/root/delta`;
  const encoded = path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${graphBase}/me/drive/root:/${encoded}:/delta`;
}

function resolveLink(link: string, graphBase: string): string {
  try {
    return new URL(link, `${graphBase}/`).toString();
  } catch {
    return link;
  }
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

function matchesExtension(name: string, extensions: readonly string[]): boolean {
  if (extensions.length === 0) return true;
  return extensions.includes(extensionOf(name));
}

// ---------------------------------------------------------------------------
// Item → delta event
// ---------------------------------------------------------------------------

interface ItemContext {
  context: RequestContext;
  graphBase: string;
  token: string;
  extensions: readonly string[];
  maxFileBytes: number;
  cursor: ConnectorSyncCursor;
  signal: AbortSignal;
  scrub: Record<string, string>;
}

async function downloadItem(
  item: Record<string, unknown>,
  id: string,
  ctx: ItemContext,
): Promise<Uint8Array> {
  const downloadUrl = stringValue(item["@microsoft.graph.downloadUrl"]).trim();
  const url =
    downloadUrl.length > 0
      ? downloadUrl
      : `${ctx.graphBase}/me/drive/items/${encodeURIComponent(id)}/content`;
  const headers =
    downloadUrl.length > 0 ? { Accept: "*/*" } : authHeaders(ctx.token, "*/*");
  const response = await request(ctx.context, url, { headers }, ctx.signal);
  if (response.status >= 400) {
    throw new CortexError(
      "connector_sync_failed",
      scrubConnectorSecrets(
        `OneDrive download failed for item ${id}. ${statusMessage(response.status)}`,
        ctx.scrub,
      ),
    );
  }
  return response.bytes;
}

/**
 * Turn one Graph drive item into a delta event.
 *
 * Folders and packages are ignored; `deleted` items become retractions; file
 * items are downloaded (unless their change token already matches) and parsed.
 */
async function itemToEvent(
  item: Record<string, unknown>,
  ctx: ItemContext,
): Promise<ConnectorDeltaEvent | undefined> {
  const id = stringValue(item.id).trim();
  if (id.length === 0) return undefined;

  if (item.deleted !== undefined && item.deleted !== null) {
    return {
      kind: "delete",
      externalId: id,
      sourceUri: `onedrive://items/${id}`,
    };
  }

  // Only regular files carry content; folders / packages are skipped.
  if (!item.file) return undefined;

  const name = stringValue(item.name).trim() || `OneDrive item ${id}`;
  if (!matchesExtension(name, ctx.extensions)) return undefined;

  const cTag = stringValue(item.cTag).trim();
  const eTag = stringValue(item.eTag).trim();
  const changeToken = cTag.length > 0 ? cTag : eTag;
  if (changeToken.length > 0 && ctx.cursor.itemHashes[id] === changeToken) {
    return undefined;
  }

  const declaredSize = typeof item.size === "number" && Number.isFinite(item.size) ? item.size : undefined;
  if (declaredSize !== undefined && declaredSize > ctx.maxFileBytes) return undefined;

  const bytes = await downloadItem(item, id, ctx);
  const parsed = await parseDocument(bytes, name, { maxBytes: ctx.maxFileBytes });
  const contentHash = changeToken.length > 0 ? changeToken : parsed.sha256;

  const fileRecord = asRecord(item.file);
  const parentReference = asRecord(item.parentReference);
  const metadata: Record<string, unknown> = {
    onedriveItemId: id,
    name,
    mimeType: stringValue(fileRecord?.mimeType) || null,
    size: declaredSize !== undefined ? declaredSize : parsed.byteLength,
    webUrl: stringValue(item.webUrl) || null,
    cTag: cTag || null,
    eTag: eTag || null,
    createdDateTime: stringValue(item.createdDateTime) || null,
    lastModifiedDateTime: stringValue(item.lastModifiedDateTime) || null,
    parentId: parentReference !== undefined ? stringValue(parentReference.id) || null : null,
    format: parsed.format,
    warnings: parsed.warnings,
  };

  const doc: ConnectorDocument = {
    externalId: id,
    sourceUri: `onedrive://items/${id}`,
    title: parsed.title.trim() || name,
    content: parsed.markdown,
    contentHash,
    metadata,
  };
  const validAt = parseGraphDate(item.lastModifiedDateTime);
  if (validAt !== undefined) doc.validAt = validAt;
  return { kind: "upsert", doc };
}

// ---------------------------------------------------------------------------
// Delta stream
// ---------------------------------------------------------------------------

async function* fetchOneDriveDelta(
  context: RequestContext,
  config: OneDriveConfig,
  secrets: Record<string, string>,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal,
): AsyncIterable<ConnectorDeltaEvent> {
  if (signal.aborted) throw aborted();

  validateOneDriveConfig(config);
  const graphBase = graphBaseFor(config);
  const folders = parseOneDriveFolders(config.folders);
  const targets = folders.length > 0 ? folders : ["/"];
  const extensions = parseOneDriveExtensions(config.extensions);
  const maxFileBytes = parseMaxFileBytes(config.maxFileBytes);

  const scrub: Record<string, string> = { ...(secrets ?? {}) };
  const token = await resolveAccessToken(context, config, secrets ?? {}, signal, scrub);
  scrub.accessToken = token;
  scrub.token = token;

  const itemCtx: ItemContext = {
    context,
    graphBase,
    token,
    extensions,
    maxFileBytes,
    cursor,
    signal,
    scrub,
  };

  const state = parseCursorState(cursor.cursor);

  for (const folder of targets) {
    const key = folder;
    const saved = state.deltaLinks[key];
    const previousIds = resolveTrackedIds(state, key, targets.length, cursor);
    const tracked = new Set<string>(previousIds);
    const liveIds = new Set<string>();
    let url: string | undefined =
      saved !== undefined ? resolveLink(saved, graphBase) : initialDeltaUrl(graphBase, folder);
    let deltaLink: string | undefined;
    let resynced = false;
    let resync = false;

    for (let page = 0; url !== undefined && page < MAX_PAGES; page += 1) {
      if (signal.aborted) throw aborted();
      const response = await request(
        context,
        url,
        { headers: authHeaders(token, "application/json") },
        signal,
      );

      // A stale delta token (410 Gone) means the feed was reset upstream: the
      // next request restarts this folder from a fresh initial snapshot, which
      // is also the only chance to notice deletions that happened while the
      // token was expired (no delta event will ever arrive for those).
      if (response.status === 410 && saved !== undefined && !resynced) {
        resynced = true;
        resync = true;
        deltaLink = undefined;
        liveIds.clear();
        url = initialDeltaUrl(graphBase, folder);
        continue;
      }
      if (response.status >= 400) {
        throw new CortexError(
          "connector_sync_failed",
          scrubConnectorSecrets(
            `OneDrive delta listing failed. ${statusMessage(response.status)}`,
            scrub,
          ),
        );
      }

      const body = asRecord(response.json);
      const value = body !== undefined && Array.isArray(body.value) ? body.value : [];
      for (const rawItem of value) {
        if (signal.aborted) throw aborted();
        const item = asRecord(rawItem);
        if (!item) continue;

        // During a resync snapshot every live file is enumerated, including
        // ones we skip because their change token matches or their extension is
        // filtered — liveness must be recorded before either decision is made.
        const liveId = stringValue(item.id).trim();
        if (
          resync &&
          liveId.length > 0 &&
          item.file !== undefined &&
          item.file !== null &&
          (item.deleted === undefined || item.deleted === null)
        ) {
          liveIds.add(liveId);
        }

        const event = await itemToEvent(item, itemCtx);
        if (event === undefined) continue;
        if (event.kind === "upsert") tracked.add(event.doc.externalId);
        else if (event.kind === "delete") tracked.delete(event.externalId);
        yield event;
      }

      const next = body !== undefined && typeof body["@odata.nextLink"] === "string"
        ? body["@odata.nextLink"]
        : undefined;
      const delta = body !== undefined && typeof body["@odata.deltaLink"] === "string"
        ? body["@odata.deltaLink"]
        : undefined;
      if (delta !== undefined) {
        deltaLink = delta;
        url = undefined;
      } else if (next !== undefined) {
        url = resolveLink(next, graphBase);
      } else {
        url = undefined;
      }
    }

    // Retract items that were tracked under this folder but absent from the
    // fresh 410 snapshot. Only ids the engine still tracks (`itemHashes`) count,
    // so an item already deleted by a delta event is never double-counted.
    if (resync) {
      for (const externalId of previousIds) {
        if (liveIds.has(externalId)) continue;
        tracked.delete(externalId);
        if (!Object.prototype.hasOwnProperty.call(cursor.itemHashes, externalId)) continue;
        yield {
          kind: "delete",
          externalId,
          sourceUri: `onedrive://items/${externalId}`,
        };
      }
    }

    if (deltaLink !== undefined) state.deltaLinks[key] = deltaLink;
    state.trackedItems[key] = [...tracked];
    cursor.cursor = JSON.stringify(state);
  }
}

// ---------------------------------------------------------------------------
// Plugin factory
// ---------------------------------------------------------------------------

/**
 * Build the OneDrive Sync plugin.
 *
 * `fetchImpl` and `timeoutMs` are injectable so hermetic tests can point the
 * connector at a local mock Graph + OAuth server and keep timeouts short.
 */
export function createOneDrivePlugin(
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): ConnectorPlugin<OneDriveConfig> {
  const fetchImpl: FetchImpl =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const context: RequestContext = { fetchImpl, timeoutMs };

  return {
    id: "onedrive",
    label: "OneDrive Sync",
    description:
      "Sync OneDrive folders tracked by Microsoft Graph's native delta change feed.",
    configSchema: CONFIG_SCHEMA,
    validateConfig(config: OneDriveConfig): void {
      validateOneDriveConfig(config);
    },
    async verify(
      config: OneDriveConfig,
      secrets: Record<string, string>,
    ): Promise<ConnectorVerifyResult> {
      const scrub: Record<string, string> = { ...(secrets ?? {}) };
      try {
        validateOneDriveConfig(config);
        const graphBase = graphBaseFor(config);
        const token = await resolveAccessToken(context, config, secrets ?? {}, undefined, scrub);
        scrub.accessToken = token;
        scrub.token = token;
        const response = await request(
          context,
          `${graphBase}/me/drive`,
          { headers: authHeaders(token, "application/json") },
          undefined,
        );
        if (response.status === 200) {
          const drive = asRecord(response.json);
          const owner = asRecord(asRecord(drive?.owner)?.user);
          const name =
            stringValue(owner?.displayName).trim() ||
            stringValue(owner?.email).trim() ||
            "OneDrive";
          const driveType = stringValue(drive?.driveType).trim() || "drive";
          return {
            ok: true,
            statusCode: 200,
            message: `Connected to OneDrive (${name}/${driveType})`,
          };
        }
        return {
          ok: false,
          statusCode: response.status,
          message: scrubConnectorSecrets(statusMessage(response.status), scrub),
        };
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
      config: OneDriveConfig,
      secrets: Record<string, string>,
      cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      return fetchOneDriveDelta(context, config, secrets, cursor, signal);
    },
  };
}

/** Default OneDrive Sync connector instance (opt-in; not auto-registered). */
export const oneDrivePlugin: ConnectorPlugin<OneDriveConfig> = createOneDrivePlugin();
