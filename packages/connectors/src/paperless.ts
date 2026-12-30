/**
 * Paperless-ngx reference connector.
 *
 * Pure `fetch` against the Paperless-ngx REST API (`/api/`), zero extra npm
 * dependencies, works with a read-only API token:
 *
 * - `verify()` performs one cheap authenticated read (`page_size=1`) and turns
 *   `401`/`403` into plain-language diagnostics instead of opaque failures.
 * - `fetchDelta()` resolves correspondents, document types and tags once,
 *   queries documents incrementally by `modified__gt`, follows pagination, and
 *   emits one contextual Markdown document per Paperless document.
 * - `validAt` is the Paperless creation date, so recalled evidence keeps its
 *   upstream temporal position (bi-temporal fidelity).
 * - A full-ID reconciliation sweep compares the *live* matching document ids
 *   with the ids tracked in the cursor and emits `delete` events for documents
 *   that disappeared or stopped matching the configured filters (untagged).
 *
 * Every id in a `sourceUri` (`paperless://<host>/documents/<id>`) is stable, so
 * retraction through `forgetBySourcePrefix()` is exact and idempotent.
 */

import { CortexError, sha256Hex } from "@mocaos/cortex-core";

import { assertNoConfigSecrets, scrubConnectorSecrets } from "./store.ts";
import type {
  ConnectorDeltaEvent,
  ConnectorDocument,
  ConnectorFieldSpec,
  ConnectorPlugin,
  ConnectorSyncCursor,
  ConnectorVerifyResult,
} from "./types.ts";

export interface PaperlessConfig {
  baseUrl: string;
  tagIds?: number[];
  correspondentIds?: number[];
  documentTypeIds?: number[];
  storagePathIds?: number[];
  pageSize?: number;
}

/** Default page size for document delta queries (Paperless max is large). */
export const DEFAULT_PAPERLESS_PAGE_SIZE = 100;

/** Absolute page-size ceiling accepted from configuration. */
export const MAX_PAPERLESS_PAGE_SIZE = 1000;

/** Page size used for id/tag/correspondent lookups. */
const LOOKUP_PAGE_SIZE = 500;

/** Safety bound for pagination loops against a misbehaving upstream. */
const MAX_PAGES = 1000;

const DEFAULT_TIMEOUT_MS = 20_000;

const CONFIG_SCHEMA: readonly ConnectorFieldSpec[] = [
  {
    key: "baseUrl",
    label: "Paperless-ngx URL",
    type: "url",
    required: true,
    placeholder: "https://paperless.example.org",
    description:
      "Base URL of your Paperless-ngx instance (http:// works for a LAN install). Do not append /api.",
  },
  {
    key: "token",
    label: "API token",
    type: "secret",
    required: true,
    description:
      "Read-only API token from Paperless-ngx → Settings → API tokens. Encrypted at rest (AES-256-GCM).",
  },
  {
    key: "tagIds",
    label: "Only these tags",
    type: "csv",
    placeholder: "12, 34",
    description: "Optional comma-separated tag ids. Empty means every document.",
  },
  {
    key: "correspondentIds",
    label: "Only these correspondents",
    type: "csv",
    placeholder: "7",
    description: "Optional comma-separated correspondent ids.",
  },
  {
    key: "documentTypeIds",
    label: "Only these document types",
    type: "csv",
    placeholder: "3, 9",
    description: "Optional comma-separated document type ids.",
  },
  {
    key: "storagePathIds",
    label: "Only these storage paths",
    type: "csv",
    placeholder: "2",
    description: "Optional comma-separated storage path ids.",
  },
];

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

function aborted(): CortexError {
  return new CortexError("aborted", "Sync aborted");
}

/**
 * Normalize a Paperless-ngx base URL to `scheme://host[:port][/path]` without a
 * trailing slash. Rejects non-HTTP schemes and URLs with a query/fragment.
 */
export function normalizePaperlessBaseUrl(raw: string): string {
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
 * Parse a numeric id list from a UI form or API payload.
 *
 * Accepts `[12, 34]`, `["12", "34"]`, `"12, 34"` and a single number/string.
 * Empty entries are ignored; anything non-numeric throws.
 */
export function parseNumericIdList(value: unknown): number[] {
  if (value === undefined || value === null || value === "") return [];
  const entries = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [value];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const entry of entries) {
    if (typeof entry === "number") {
      if (!Number.isInteger(entry) || entry < 0) {
        throw invalid(`id ${entry} must be a non-negative integer`);
      }
      if (!seen.has(entry)) {
        seen.add(entry);
        out.push(entry);
      }
      continue;
    }
    if (typeof entry === "string") {
      const text = entry.trim();
      if (text.length === 0) continue;
      if (!/^\d+$/.test(text)) throw invalid(`id "${text}" is not numeric`);
      const parsed = Number(text);
      if (!seen.has(parsed)) {
        seen.add(parsed);
        out.push(parsed);
      }
      continue;
    }
    throw invalid("id list entries must be numbers or numeric strings");
  }
  return out;
}

function parsePageSize(value: unknown): number {
  if (value === undefined || value === null || value === "") return DEFAULT_PAPERLESS_PAGE_SIZE;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw invalid("pageSize must be a positive integer");
  }
  return Math.min(parsed, MAX_PAPERLESS_PAGE_SIZE);
}

function validatePaperlessConfig(config: PaperlessConfig): void {
  if (config === null || typeof config !== "object") throw invalid("config must be an object");
  assertNoConfigSecrets(config as unknown as Record<string, unknown>);
  normalizePaperlessBaseUrl(config.baseUrl);
  parseNumericIdList(config.tagIds);
  parseNumericIdList(config.correspondentIds);
  parseNumericIdList(config.documentTypeIds);
  parseNumericIdList(config.storagePathIds);
  parsePageSize(config.pageSize);
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

interface HttpResult {
  status: number;
  body: unknown;
  text: string;
}

type FetchImpl = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

interface RequestContext {
  fetchImpl: FetchImpl;
  timeoutMs: number;
}

/**
 * One authenticated JSON request.
 *
 * The caller's `signal` is linked to a request-local controller so a timeout
 * and an operator abort both terminate the socket. Network errors are scrubbed
 * of the token before they become a `CortexError`.
 */
async function requestJson(
  context: RequestContext,
  url: string,
  token: string,
  signal: AbortSignal | undefined,
): Promise<HttpResult> {
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), context.timeoutMs);
  try {
    const response = await context.fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Token ${token}`,
        Accept: "application/json",
      },
      signal: controller.signal,
      redirect: "follow",
    });
    const text = await response.text();
    let body: unknown;
    if (text.length > 0) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = undefined;
      }
    }
    return { status: response.status, body, text };
  } catch (error) {
    if (signal?.aborted) throw aborted();
    const raw = error instanceof Error ? error.message : String(error);
    throw new CortexError(
      "connector_sync_failed",
      `Paperless-ngx request failed: ${scrubConnectorSecrets(raw, { token })}`,
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
  }
}

function statusMessage(status: number): string {
  if (status === 401) return "Paperless-ngx rejected the API token (HTTP 401).";
  if (status === 403) {
    return "Paperless-ngx denied document access for this token (HTTP 403). Create a token with document read permission.";
  }
  if (status === 404) return "Paperless-ngx endpoint not found (HTTP 404). Check the base URL.";
  return `Paperless-ngx returned HTTP ${status}.`;
}

function pageResults(body: unknown): unknown[] {
  if (body === null || typeof body !== "object") return [];
  const results = (body as { results?: unknown }).results;
  return Array.isArray(results) ? results : [];
}

function pageNext(body: unknown): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const next = (body as { next?: unknown }).next;
  return typeof next === "string" && next.length > 0 ? next : undefined;
}

function pageCount(body: unknown): number | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const count = (body as { count?: unknown }).count;
  return typeof count === "number" && Number.isFinite(count) ? count : undefined;
}

function resolveNext(next: string, base: string): string {
  try {
    return new URL(next, `${base}/`).toString();
  } catch {
    return next;
  }
}

/**
 * Fetch every page of a lookup endpoint (correspondents, document types, tags).
 *
 * Fail-open on `403`/`404`: a fine-grained token may not expose the taxonomy
 * endpoints, and a sync must still ingest documents (names then fall back to
 * ids instead of failing the whole run).
 */
async function fetchLookup(
  context: RequestContext,
  base: string,
  resource: string,
  token: string,
  signal: AbortSignal | undefined,
): Promise<Map<number, string>> {
  const names = new Map<number, string>();
  let url: string | undefined = `${base}/api/${resource}/?page_size=${LOOKUP_PAGE_SIZE}`;
  for (let page = 0; page < MAX_PAGES && url; page += 1) {
    if (signal?.aborted) throw aborted();
    const response = await requestJson(context, url, token, signal);
    if (response.status === 403 || response.status === 404) return names;
    if (response.status >= 400) {
      throw new CortexError(
        "connector_sync_failed",
        `Paperless-ngx ${resource} lookup failed. ${statusMessage(response.status)}`,
      );
    }
    for (const entry of pageResults(response.body)) {
      if (entry === null || typeof entry !== "object") continue;
      const record = entry as { id?: unknown; name?: unknown; title?: unknown };
      const id = typeof record.id === "number" ? record.id : Number(record.id);
      if (!Number.isFinite(id)) continue;
      const name =
        typeof record.name === "string" && record.name.length > 0
          ? record.name
          : typeof record.title === "string" && record.title.length > 0
            ? record.title
            : String(id);
      names.set(id, name);
    }
    const next = pageNext(response.body);
    url = next ? resolveNext(next, base) : undefined;
  }
  return names;
}

function filterParams(config: PaperlessConfig): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  const tags = parseNumericIdList(config.tagIds);
  const correspondents = parseNumericIdList(config.correspondentIds);
  const documentTypes = parseNumericIdList(config.documentTypeIds);
  const storagePaths = parseNumericIdList(config.storagePathIds);
  if (tags.length > 0) pairs.push(["tags__id__in", tags.join(",")]);
  if (correspondents.length > 0) pairs.push(["correspondent__id__in", correspondents.join(",")]);
  if (documentTypes.length > 0) pairs.push(["document_type__id__in", documentTypes.join(",")]);
  if (storagePaths.length > 0) pairs.push(["storage_path__id__in", storagePaths.join(",")]);
  return pairs;
}

function numericId(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

/**
 * Parse a Paperless date into epoch milliseconds.
 *
 * Paperless stores `created` as an ISO timestamp and `created_date` as
 * `YYYY-MM-DD`; both are interpreted as UTC so recall ordering is stable across
 * deployments. Epoch seconds are accepted for fixtures that use them.
 */
export function parsePaperlessDate(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const text = value.trim();
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00Z` : text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function tagNames(rawTags: unknown, tags: Map<number, string>): { ids: number[]; names: string[] } {
  const ids: number[] = [];
  if (Array.isArray(rawTags)) {
    for (const entry of rawTags) {
      const id = numericId(entry);
      if (id !== undefined) ids.push(id);
    }
  }
  const names = ids.map((id) => tags.get(id) ?? String(id));
  return { ids, names };
}

function highestModified(current: string | undefined, candidate: unknown): string | undefined {
  if (typeof candidate !== "string" || candidate.length === 0) return current;
  if (current === undefined) return candidate;
  const currentTime = Date.parse(current);
  const candidateTime = Date.parse(candidate);
  if (Number.isFinite(currentTime) && Number.isFinite(candidateTime)) {
    return candidateTime > currentTime ? candidate : current;
  }
  return candidate > current ? candidate : current;
}

/**
 * Render one Paperless document as contextual Markdown.
 *
 * The header carries the taxonomy the operator configured (correspondent, type,
 * tags, date) so recall can answer "which invoice from Acme?" even when the OCR
 * body never mentions the correspondent.
 */
export function renderPaperlessDocument(input: {
  title: string;
  correspondent?: string;
  documentType?: string;
  tags: string[];
  createdDate?: string;
  content: string;
}): string {
  const header = [
    `# ${input.title}`,
    `Correspondent: ${input.correspondent ?? "—"} · Type: ${input.documentType ?? "—"} · ` +
      `Tags: ${input.tags.length > 0 ? input.tags.join(", ") : "—"} · Date: ${input.createdDate ?? "—"}`,
  ].join("\n");
  const body = input.content.trim().length > 0 ? input.content : "(no OCR text)";
  return `${header}\n\n${body}`;
}

function toConnectorDocument(
  raw: unknown,
  base: string,
  correspondents: Map<number, string>,
  documentTypes: Map<number, string>,
  tags: Map<number, string>,
): ConnectorDocument | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const id = numericId(record.id);
  if (id === undefined) return undefined;

  const title = stringValue(record.title).trim() || `Document ${id}`;
  const correspondentId = numericId(record.correspondent);
  const documentTypeId = numericId(record.document_type);
  const tagInfo = tagNames(record.tags, tags);
  const correspondent =
    correspondentId !== undefined ? (correspondents.get(correspondentId) ?? undefined) : undefined;
  const documentType =
    documentTypeId !== undefined ? (documentTypes.get(documentTypeId) ?? undefined) : undefined;
  const createdDate =
    stringValue(record.created_date).trim() || stringValue(record.created).trim() || "";
  const content = stringValue(record.content);
  const host = new URL(base).host;
  const sourceUri = `paperless://${host}/documents/${id}`;

  const markdown = renderPaperlessDocument({
    title,
    ...(correspondent !== undefined ? { correspondent } : {}),
    ...(documentType !== undefined ? { documentType } : {}),
    tags: tagInfo.names,
    ...(createdDate.length > 0 ? { createdDate } : {}),
    content,
  });

  // Canonical hash: title + taxonomy + dates + OCR body. Any of these changing
  // (including an upstream rename or retag) must retract the old chunks.
  const contentHash = sha256Hex(
    JSON.stringify([
      "paperless-ngx-v1",
      id,
      title,
      correspondent ?? null,
      documentType ?? null,
      tagInfo.ids.slice().sort((a, b) => a - b),
      createdDate,
      markdown,
    ]),
  );

  const validAt = parsePaperlessDate(record.created_date ?? record.created);
  const doc: ConnectorDocument = {
    externalId: String(id),
    sourceUri,
    title,
    content: markdown,
    contentHash,
    metadata: {
      paperlessId: id,
      correspondent: correspondent ?? null,
      correspondentId: correspondentId ?? null,
      documentType: documentType ?? null,
      documentTypeId: documentTypeId ?? null,
      tags: tagInfo.names,
      tagIds: tagInfo.ids,
      created: stringValue(record.created) || null,
      createdDate: createdDate || null,
      added: stringValue(record.added) || null,
      modified: stringValue(record.modified) || null,
      archiveSerialNumber: numericId(record.archive_serial_number) ?? null,
    },
  };
  if (validAt !== undefined) doc.validAt = validAt;
  return doc;
}

function buildDocumentQuery(
  base: string,
  pageSize: number,
  filters: Array<[string, string]>,
  cursor: string | undefined,
  extra: Array<[string, string]> = [],
): string {
  const params = new URLSearchParams();
  params.set("ordering", "modified");
  params.set("page_size", String(pageSize));
  if (cursor !== undefined) params.set("modified__gt", cursor);
  for (const [key, value] of filters) params.append(key, value);
  for (const [key, value] of extra) params.append(key, value);
  return `${base}/api/documents/?${params.toString()}`;
}

/**
 * Fetch every active matching document id (the reconciliation set).
 *
 * Uses `fields=id` so Paperless returns ids only. Fail-open on `403`/`404` so a
 * token that cannot use `fields` never blocks the incremental ingest — the
 * deletion sweep is simply skipped for that run.
 */
async function fetchActiveDocumentIds(
  context: RequestContext,
  base: string,
  token: string,
  filters: Array<[string, string]>,
  signal: AbortSignal | undefined,
): Promise<Set<string> | undefined> {
  const active = new Set<string>();
  const build = (page: number): string => {
    const params = new URLSearchParams();
    params.set("fields", "id");
    params.set("page_size", String(LOOKUP_PAGE_SIZE));
    if (page > 1) params.set("page", String(page));
    for (const [key, value] of filters) params.append(key, value);
    return `${base}/api/documents/?${params.toString()}`;
  };

  let page = 1;
  let url: string | undefined = build(page);
  for (let guard = 0; guard < MAX_PAGES && url; guard += 1) {
    if (signal?.aborted) throw aborted();
    const response = await requestJson(context, url, token, signal);
    if (response.status === 403 || response.status === 404) return undefined;
    if (response.status >= 400) {
      throw new CortexError(
        "connector_sync_failed",
        `Paperless-ngx document id sweep failed. ${statusMessage(response.status)}`,
      );
    }
    const results = pageResults(response.body);
    for (const entry of results) {
      const id = numericId(
        entry !== null && typeof entry === "object"
          ? (entry as { id?: unknown }).id
          : entry,
      );
      if (id !== undefined) active.add(String(id));
    }
    const next = pageNext(response.body);
    if (next) {
      url = resolveNext(next, base);
      continue;
    }
    if (results.length >= LOOKUP_PAGE_SIZE) {
      page += 1;
      url = build(page);
      continue;
    }
    url = undefined;
  }
  return active;
}

async function* fetchPaperlessDelta(
  context: RequestContext,
  config: PaperlessConfig,
  secrets: Record<string, string>,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal,
): AsyncIterable<ConnectorDeltaEvent> {
  const base = normalizePaperlessBaseUrl(config.baseUrl);
  const token = typeof secrets.token === "string" ? secrets.token : "";
  if (token.length === 0) throw invalid("Paperless-ngx API token is required");
  const pageSize = parsePageSize(config.pageSize);
  const filters = filterParams(config);

  const correspondents = await fetchLookup(
    context,
    base,
    "correspondents",
    token,
    signal,
  );
  const documentTypes = await fetchLookup(context, base, "document_types", token, signal);
  const tags = await fetchLookup(context, base, "tags", token, signal);

  let highest: string | undefined = cursor.cursor;
  let url: string | undefined = buildDocumentQuery(base, pageSize, filters, cursor.cursor);
  let page = 1;
  let listingTruncated = false;

  for (let guard = 0; guard < MAX_PAGES && url; guard += 1) {
    if (signal.aborted) throw aborted();
    const response = await requestJson(context, url, token, signal);
    if (response.status >= 400) {
      throw new CortexError(
        "connector_sync_failed",
        `Paperless-ngx document listing failed. ${statusMessage(response.status)}`,
      );
    }
    const results = pageResults(response.body);
    for (const entry of results) {
      if (signal.aborted) throw aborted();
      const doc = toConnectorDocument(entry, base, correspondents, documentTypes, tags);
      if (!doc) continue;
      highest = highestModified(
        highest,
        entry !== null && typeof entry === "object"
          ? (entry as { modified?: unknown }).modified
          : undefined,
      );
      yield { kind: "upsert", doc };
    }
    const next = pageNext(response.body);
    if (next) {
      url = resolveNext(next, base);
      continue;
    }
    if (results.length >= pageSize) {
      page += 1;
      url = buildDocumentQuery(base, pageSize, filters, cursor.cursor, [
        ["page", String(page)],
      ]);
      continue;
    }
    url = undefined;
  }
  if (url !== undefined) listingTruncated = true;

  // Only a completed listing may advance the persisted modified cursor.
  if (!listingTruncated && highest !== undefined && highest !== cursor.cursor) {
    cursor.cursor = highest;
  }

  // Full-ID reconciliation: anything tracked but no longer matching upstream is
  // deleted (removed document) or untagged (no longer matches the filters).
  const active = listingTruncated
    ? undefined
    : await fetchActiveDocumentIds(context, base, token, filters, signal);
  if (!active) {
    yield {
      kind: "sweep",
      sweepStatus: "partial",
      truncated: true,
      enumerationComplete: false,
      partialSweep: true,
      uncertaintyReason: listingTruncated ? "max_pages" : "sweep_failed",
    };
  }
  if (active) {
    const host = new URL(base).host;
    for (const externalId of Object.keys(cursor.itemHashes)) {
      if (signal.aborted) throw aborted();
      if (active.has(externalId)) continue;
      yield { kind: "delete", externalId, sourceUri: `paperless://${host}/documents/${externalId}` };
    }
  }
}

/**
 * Build the Paperless-ngx plugin.
 *
 * `fetchImpl` and `timeoutMs` are injectable so hermetic tests can point the
 * connector at a local mock server and keep timeouts short.
 */
export function createPaperlessNgxPlugin(
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): ConnectorPlugin<PaperlessConfig> {
  const fetchImpl: FetchImpl =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const context: RequestContext = { fetchImpl, timeoutMs };

  return {
    id: "paperless-ngx",
    label: "Paperless-ngx",
    description:
      "Ingest documents from a Paperless-ngx instance with correspondents, document types, tags and the upstream creation date as bi-temporal validity.",
    configSchema: CONFIG_SCHEMA,
    validateConfig(config: PaperlessConfig): void {
      validatePaperlessConfig(config);
    },
    async verify(config: PaperlessConfig, secrets: Record<string, string>): Promise<ConnectorVerifyResult> {
      let base: string;
      try {
        validatePaperlessConfig(config);
        base = normalizePaperlessBaseUrl(config.baseUrl);
      } catch (error) {
        return { ok: false, message: error instanceof Error ? stripCode(error.message) : "Invalid configuration." };
      }
      const token = typeof secrets?.token === "string" ? secrets.token : "";
      if (token.length === 0) {
        return { ok: false, message: "A Paperless-ngx API token is required." };
      }
      try {
        const response = await requestJson(
          context,
          `${base}/api/documents/?page_size=1`,
          token,
          undefined,
        );
        if (response.status === 200) {
          const count = pageCount(response.body) ?? pageResults(response.body).length;
          return {
            ok: true,
            statusCode: 200,
            message: `Connected to Paperless-ngx (${count} document${count === 1 ? "" : "s"} visible)`,
          };
        }
        return {
          ok: false,
          statusCode: response.status,
          message: statusMessage(response.status),
        };
      } catch (error) {
        return {
          ok: false,
          message: scrubConnectorSecrets(
            error instanceof Error ? stripCode(error.message) : String(error),
            { token },
          ),
        };
      }
    },
    fetchDelta(
      config: PaperlessConfig,
      secrets: Record<string, string>,
      cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      return fetchPaperlessDelta(context, config, secrets, cursor, signal);
    },
  };
}

function stripCode(message: string): string {
  return message.replace(/^[a-z_]+:\s*/i, "");
}

/** Default Paperless-ngx connector instance registered by the default registry. */
export const paperlessNgxPlugin: ConnectorPlugin<PaperlessConfig> = createPaperlessNgxPlugin();
