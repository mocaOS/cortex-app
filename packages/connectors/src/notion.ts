/**
 * Notion connector.
 *
 * Pure `fetch` against the public Notion API (`https://api.notion.com`), zero
 * extra npm dependencies, authenticated with an internal integration token:
 *
 * - `verify()` performs one lightweight authenticated probe (`GET /v1/users/me`)
 *   and turns `401`/`403` into plain-language diagnostics instead of opaque
 *   failures.
 * - `fetchDelta()` runs an incremental `POST /v1/search` ordered by
 *   `last_edited_time`, follows `start_cursor` / `has_more`, and renders every
 *   visible page or database as clean Markdown from its recursive block tree.
 * - `last_edited_time` is the cursor. A page whose edit time has not advanced
 *   since the last sync is reported as skipped without re-reading its blocks.
 * - A full-ID reconciliation sweep compares the live search results with the
 *   ids tracked in the cursor and emits `delete` events for pages that were
 *   removed, trashed, archived or moved outside the configured root scope.
 * - `validAt` is the upstream edit time, so recalled evidence keeps its
 *   temporal position (bi-temporal fidelity).
 *
 * Every `sourceUri` is the stable `notion://pages/<normalizedPageId>` id, so
 * retraction through the exact-URI forget path is idempotent and never touches
 * a sibling page whose id shares a prefix.
 */

import { CortexError, sha256Hex } from "@mocaos/cortex-core";

import { scrubConnectorSecrets } from "./store.ts";
import type {
  ConnectorDeltaEvent,
  ConnectorDocument,
  ConnectorFieldSpec,
  ConnectorPlugin,
  ConnectorSyncCursor,
  ConnectorVerifyResult,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface NotionConfig {
  /** Notion API base URL. Defaults to `https://api.notion.com`. */
  baseUrl?: string;
  /** Optional comma-separated page/database ids limiting the sync scope. */
  rootPageIds?: string[] | string;
  /** Include database objects (title + child blocks). Defaults to true. */
  includeDatabases?: boolean;
  /** Upper bound on search-result pages read in one sync. Defaults to 500. */
  maxPages?: number;
}

export const DEFAULT_NOTION_BASE_URL = "https://api.notion.com";
export const DEFAULT_NOTION_MAX_PAGES = 500;
/** Absolute ceiling accepted from configuration for one sync run. */
export const MAX_NOTION_SEARCH_PAGES = 5_000;
/** Notion API version this connector is written against. */
export const NOTION_API_VERSION = "2022-06-28";

const DEFAULT_TIMEOUT_MS = 20_000;
const SEARCH_PAGE_SIZE = 100;
const BLOCK_PAGE_SIZE = 100;
const MAX_BLOCK_PAGES = 200;
/** Maximum nesting depth for `has_children` blocks (toggles, lists, …). */
const MAX_BLOCK_DEPTH = 4;

/** Config keys that must never carry a plaintext credential. */
const FORBIDDEN_CONFIG_SECRET_KEYS = new Set([
  "token",
  "apikey",
  "integrationtoken",
  "secret",
  "password",
]);

const CONFIG_SCHEMA: readonly ConnectorFieldSpec[] = [
  {
    key: "token",
    label: "Integration token",
    type: "secret",
    required: true,
    placeholder: "ntn_... or secret_...",
    description:
      "Internal integration token from notion.so/my-integrations. Share the pages or databases you want ingested with that integration.",
  },
  {
    key: "baseUrl",
    label: "API base URL",
    type: "url",
    required: false,
    defaultValue: DEFAULT_NOTION_BASE_URL,
    placeholder: DEFAULT_NOTION_BASE_URL,
    description:
      "Notion API base URL. Change only for a self-hosted proxy or a test server.",
  },
  {
    key: "rootPageIds",
    label: "Only these pages",
    type: "csv",
    required: false,
    placeholder: "1f2e3d..., 9a8b7c...",
    description:
      "Optional comma-separated page or database ids. Empty means every page the integration can see.",
  },
  {
    key: "includeDatabases",
    label: "Include databases",
    type: "boolean",
    required: false,
    defaultValue: true,
    description:
      "Also ingest database objects (their title and child blocks), not just standalone pages.",
  },
  {
    key: "maxPages",
    label: "Maximum search pages",
    type: "number",
    required: false,
    defaultValue: DEFAULT_NOTION_MAX_PAGES,
    description: "Upper bound on search-result pages read per sync.",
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
 * Normalize a Notion API base URL to `scheme://host[:port][/path]` without a
 * trailing slash. Rejects non-HTTP schemes and URLs with a query/fragment.
 */
export function normalizeNotionBaseUrl(raw: string | undefined): string {
  const trimmed = String(raw ?? "").trim() || DEFAULT_NOTION_BASE_URL;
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
 * Normalize a Notion page id.
 *
 * Notion exposes ids both as canonical hyphenated UUIDs and as compact 32-char
 * strings; the connector standardizes on the compact lowercase form so a
 * `sourceUri` and cursor key are identical across API responses.
 */
export function normalizeNotionPageId(value: unknown): string {
  if (typeof value !== "string") throw invalid("Notion page id must be a string");
  const normalized = value.trim().toLowerCase().replace(/-/g, "");
  if (!/^[0-9a-z]{1,64}$/.test(normalized)) {
    throw invalid(`"${value}" is not a valid Notion page id`);
  }
  return normalized;
}

/**
 * Parse a root-page id list from a UI form or API payload.
 *
 * Accepts `["1f2e-…"]`, `"1f2e..., 9a8b..."` and single ids. Entries are
 * normalized, de-duplicated and validated.
 */
export function parseNotionIdList(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  const entries = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [value];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of entries) {
    if (entry === undefined || entry === null) continue;
    const text = String(entry).trim();
    if (text.length === 0) continue;
    const id = normalizeNotionPageId(text);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Parse and bound the search-pagination ceiling. */
export function parseNotionMaxPages(value: unknown): number {
  if (value === undefined || value === null || value === "") return DEFAULT_NOTION_MAX_PAGES;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw invalid("maxPages must be a positive integer");
  }
  return Math.min(parsed, MAX_NOTION_SEARCH_PAGES);
}

function parseIncludeDatabases(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(text)) return true;
    if (["false", "0", "no", "off"].includes(text)) return false;
  }
  throw invalid("includeDatabases must be a boolean");
}

function assertNoNotionConfigSecrets(config: Record<string, unknown>): void {
  for (const key of Object.keys(config)) {
    const normalized = key.toLowerCase().replace(/[_-]/g, "");
    if (!FORBIDDEN_CONFIG_SECRET_KEYS.has(normalized)) continue;
    const value = config[key];
    if (value === undefined || value === null || value === "") continue;
    throw invalid(`${key} must be supplied in secrets, not config`);
  }
}

function validateNotionConfig(config: NotionConfig): void {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw invalid("config must be an object");
  }
  assertNoNotionConfigSecrets(config as unknown as Record<string, unknown>);
  normalizeNotionBaseUrl(config.baseUrl);
  parseNotionIdList(config.rootPageIds);
  parseNotionMaxPages(config.maxPages);
  parseIncludeDatabases(config.includeDatabases);
}

// ---------------------------------------------------------------------------
// Rich text + block rendering (pure helpers)
// ---------------------------------------------------------------------------

/** Plain text of a Notion rich-text array, without formatting markers. */
function richTextPlain(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((item) => {
      const record = asRecord(item);
      if (!record) return "";
      if (typeof record.plain_text === "string") return record.plain_text;
      const text = asRecord(record.text);
      if (text && typeof text.content === "string") return text.content;
      const equation = asRecord(record.equation);
      if (equation && typeof equation.expression === "string") return equation.expression;
      return "";
    })
    .join("");
}

function renderRichTextItem(value: unknown): string {
  const record = asRecord(value);
  if (!record) return "";
  let text =
    typeof record.plain_text === "string"
      ? record.plain_text
      : richTextPlain([record]);
  if (text.length === 0) return "";

  const annotations = asRecord(record.annotations) ?? {};
  if (annotations.code === true) text = `\`${text}\``;
  if (annotations.bold === true) text = `**${text}**`;
  if (annotations.italic === true) text = `*${text}*`;
  if (annotations.strikethrough === true) text = `~~${text}~~`;
  if (annotations.underline === true) text = `<u>${text}</u>`;

  const href =
    typeof record.href === "string" && record.href.length > 0 ? record.href : undefined;
  if (href) text = `[${text}](${href})`;
  return text;
}

/**
 * Render a Notion rich-text array to Markdown.
 *
 * Supports bold, italic, inline code, strikethrough, underline and links. The
 * connector uses this for every block, heading, callout and table cell.
 */
export function renderNotionRichText(value: unknown): string {
  if (!Array.isArray(value)) return richTextPlain(value);
  return value.map(renderRichTextItem).join("");
}

/** One fetched block plus its already-hydrated children. */
export interface NotionBlockNode {
  block: Record<string, unknown>;
  children: NotionBlockNode[];
}

function escapeTableCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function appendChildren(base: string, children: string, prefix = "  "): string {
  if (children.trim().length === 0) return base;
  if (base.trim().length === 0) return children;
  const indented = children
    .split("\n")
    .map((line) => (line.length > 0 ? `${prefix}${line}` : line))
    .join("\n");
  return `${base}\n${indented}`;
}

function blockquote(text: string): string {
  if (text.trim().length === 0) return "";
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function payloadUrl(payload: Record<string, unknown>): string {
  const external = asRecord(payload.external);
  if (external && typeof external.url === "string") return external.url;
  const file = asRecord(payload.file);
  if (file && typeof file.url === "string") return file.url;
  return "";
}

function renderTableRow(payload: Record<string, unknown>): string {
  const cells = Array.isArray(payload.cells) ? payload.cells : [];
  if (cells.length === 0) return "";
  return `| ${cells.map((cell) => escapeTableCell(renderNotionRichText(cell))).join(" | ")} |`;
}

function renderTable(node: NotionBlockNode): string {
  const rows = node.children
    .map((child) => renderTableRow(asRecord(child.block.table_row) ?? {}))
    .filter((row) => row.length > 0);
  if (rows.length === 0) return "";
  const firstRow = node.children[0]?.block.table_row;
  const firstCells = asRecord(firstRow)?.cells;
  const columnCount = Math.max(1, Array.isArray(firstCells) ? firstCells.length : 1);
  const separator = `| ${Array.from({ length: columnCount }, () => "---").join(" | ")} |`;
  return [rows[0] as string, separator, ...rows.slice(1)].join("\n");
}

function renderBlockNode(node: NotionBlockNode): string {
  const block = node.block;
  const type = stringValue(block.type);
  const payload = asRecord(block[type]) ?? {};
  const rich = renderNotionRichText(payload.rich_text);
  const children = renderNotionBlockNodes(node.children);

  switch (type) {
    case "paragraph":
      return appendChildren(rich, children);
    case "heading_1":
      return `# ${rich}`;
    case "heading_2":
      return `## ${rich}`;
    case "heading_3":
      return `### ${rich}`;
    case "bulleted_list_item":
      return appendChildren(`- ${rich}`, children);
    case "numbered_list_item":
      return appendChildren(`1. ${rich}`, children);
    case "to_do": {
      const checked = payload.checked === true;
      return appendChildren(`- [${checked ? "x" : " "}] ${rich}`, children);
    }
    case "quote":
      return appendChildren(blockquote(rich), children, "> ");
    case "callout": {
      const icon = asRecord(payload.icon);
      const emoji = icon && typeof icon.emoji === "string" ? icon.emoji.trim() : "";
      const head = emoji.length > 0 ? `${emoji} ${rich}` : rich;
      return appendChildren(blockquote(head), children, "> ");
    }
    case "code": {
      const language = stringValue(payload.language).trim() || "text";
      const code = richTextPlain(payload.rich_text);
      return `\`\`\`${language}\n${code}\n\`\`\``;
    }
    case "divider":
      return "---";
    case "table":
      return renderTable(node);
    case "table_row":
      return renderTableRow(payload);
    case "bookmark":
    case "link_preview": {
      const url = stringValue(payload.url);
      const caption = richTextPlain(payload.caption).trim();
      if (url.length === 0) return caption;
      return `[${caption.length > 0 ? caption : url}](${url})`;
    }
    case "child_page":
    case "child_database": {
      const title = stringValue(payload.title).trim() || "Untitled";
      const childId = normalizeNotionPageId(stringValue(block.id));
      return `[${title}](notion://pages/${childId})`;
    }
    case "toggle": {
      const summary = rich.length > 0 ? rich : "Toggle";
      if (children.trim().length === 0) return `**${summary}**`;
      return `<details>\n<summary>${summary}</summary>\n\n${children}\n\n</details>`;
    }
    case "synced_block":
      return children.trim().length > 0 ? children : rich;
    case "image": {
      const url = payloadUrl(payload);
      if (url.length === 0) return richTextPlain(payload.caption);
      const caption = richTextPlain(payload.caption).trim() || "image";
      return `![${caption}](${url})`;
    }
    case "video":
    case "audio":
    case "file":
    case "pdf": {
      const url = payloadUrl(payload);
      if (url.length === 0) return "";
      const caption = richTextPlain(payload.caption).trim() || type;
      return `[${caption}](${url})`;
    }
    case "equation": {
      const expression = stringValue(payload.expression).trim();
      return expression.length > 0 ? `$${expression}$` : "";
    }
    case "link_to_page": {
      const target =
        stringValue(payload.page_id) ||
        stringValue(payload.database_id) ||
        stringValue(payload.block_id);
      return target.length > 0 ? `[Page](notion://pages/${normalizeNotionPageId(target)})` : "";
    }
    case "breadcrumb":
    case "table_of_contents":
      return "";
    default:
      return rich.trim().length > 0 ? appendChildren(rich, children) : children;
  }
}

/** Render a hydrated block tree to Markdown. */
export function renderNotionBlockNodes(nodes: readonly NotionBlockNode[]): string {
  const parts: string[] = [];
  for (const node of nodes) {
    const text = renderBlockNode(node);
    if (text.trim().length > 0) parts.push(text);
  }
  return parts.join("\n\n");
}

/**
 * Render a flat list of Notion block objects to Markdown.
 *
 * Useful for tests and callers that already have the blocks in memory; nested
 * children are only rendered when supplied through {@link NotionBlockNode}s.
 */
export function renderNotionBlocks(blocks: readonly unknown[]): string {
  const nodes: NotionBlockNode[] = [];
  for (const block of blocks) {
    const record = asRecord(block);
    if (record) nodes.push({ block: record, children: [] });
  }
  return renderNotionBlockNodes(nodes);
}

/** Extract the human title from a Notion page or database object. */
export function extractNotionTitle(record: Record<string, unknown>): string {
  if (record.object === "database") {
    const databaseTitle = richTextPlain(record.title).trim();
    if (databaseTitle.length > 0) return databaseTitle;
  }
  const properties = asRecord(record.properties);
  if (properties) {
    for (const value of Object.values(properties)) {
      const property = asRecord(value);
      if (!property || property.type !== "title") continue;
      const title = richTextPlain(property.title).trim();
      if (title.length > 0) return title;
    }
  }
  const direct = richTextPlain(record.title).trim();
  if (direct.length > 0) return direct;
  return "Untitled";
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

interface NotionRequestOptions {
  url: string;
  method?: "GET" | "POST";
  token: string;
  secrets: Record<string, string>;
  signal?: AbortSignal;
  body?: unknown;
}

/**
 * One authenticated Notion request.
 *
 * The caller's `signal` is linked to a request-local controller so a timeout
 * and an operator abort both terminate the socket. Network errors are scrubbed
 * of every known secret before they become a `CortexError`.
 */
async function notionRequest(
  context: RequestContext,
  options: NotionRequestOptions,
): Promise<HttpResult> {
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort();
  const signal = options.signal;
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), context.timeoutMs);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.token}`,
    "Notion-Version": NOTION_API_VERSION,
    Accept: "application/json",
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  try {
    const response = await context.fetchImpl(options.url, {
      method: options.method ?? "GET",
      headers,
      signal: controller.signal,
      redirect: "follow",
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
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
      `Notion request failed: ${scrubConnectorSecrets(raw, { ...options.secrets, token: options.token })}`,
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
  }
}

function statusMessage(status: number): string {
  if (status === 401) return "Notion rejected the integration token (HTTP 401).";
  if (status === 403) {
    return "Notion denied access for this integration (HTTP 403). Share the page with the integration in Notion.";
  }
  if (status === 404) return "Notion endpoint not found (HTTP 404). Check the base URL.";
  if (status === 429) return "Notion rate limited the request (HTTP 429). Retry later.";
  if (status >= 500) return `Notion is unavailable (HTTP ${status}).`;
  return `Notion returned HTTP ${status}.`;
}

function resolveToken(secrets: Record<string, string> | undefined): string {
  if (typeof secrets?.token === "string" && secrets.token.length > 0) return secrets.token;
  if (typeof secrets?.apiKey === "string" && secrets.apiKey.length > 0) return secrets.apiKey;
  return "";
}

function resolveBaseUrl(config: NotionConfig, fallback: string): string {
  return normalizeNotionBaseUrl(config.baseUrl ?? fallback);
}

function searchBody(
  includeDatabases: boolean,
  startCursor: string | undefined,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    sort: { direction: "descending", timestamp: "last_edited_time" },
    page_size: SEARCH_PAGE_SIZE,
  };
  if (!includeDatabases) {
    body.filter = { property: "object", value: "page" };
  }
  if (startCursor !== undefined) body.start_cursor = startCursor;
  return body;
}

function highestTimestamp(current: string | undefined, candidate: string): string | undefined {
  if (candidate.length === 0) return current;
  if (current === undefined || current.length === 0) return candidate;
  const currentTime = Date.parse(current);
  const candidateTime = Date.parse(candidate);
  if (Number.isFinite(currentTime) && Number.isFinite(candidateTime)) {
    return candidateTime > currentTime ? candidate : current;
  }
  return candidate > current ? candidate : current;
}

function parentMatchesRoot(
  record: Record<string, unknown>,
  rootPageIds: readonly string[],
): boolean {
  if (rootPageIds.length === 0) return true;
  let pageId: string;
  try {
    pageId = normalizeNotionPageId(stringValue(record.id));
  } catch {
    return false;
  }
  if (rootPageIds.includes(pageId)) return true;
  const parent = asRecord(record.parent);
  if (!parent) return false;
  for (const key of ["page_id", "database_id", "block_id"]) {
    const value = stringValue(parent[key]);
    if (value.length === 0) continue;
    try {
      if (rootPageIds.includes(normalizeNotionPageId(value))) return true;
    } catch {
      // Ignore malformed parent ids rather than failing the whole sweep.
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Block tree
// ---------------------------------------------------------------------------

async function fetchBlockChildren(
  context: RequestContext,
  base: string,
  token: string,
  secrets: Record<string, string>,
  blockId: string,
  signal: AbortSignal,
): Promise<unknown[]> {
  if (signal.aborted) throw aborted();
  const blocks: unknown[] = [];
  let startCursor: string | undefined;
  for (let page = 0; page < MAX_BLOCK_PAGES; page += 1) {
    if (signal.aborted) throw aborted();
    const params = new URLSearchParams({ page_size: String(BLOCK_PAGE_SIZE) });
    if (startCursor !== undefined) params.set("start_cursor", startCursor);
    const response = await notionRequest(context, {
      url: `${base}/v1/blocks/${encodeURIComponent(blockId)}/children?${params.toString()}`,
      token,
      secrets,
      signal,
    });
    // A page deleted between search and block traversal is an empty body, not a
    // failed sync; the reconciliation sweep retracts it on the next pass.
    if (response.status === 404) return blocks;
    if (response.status >= 400) {
      throw new CortexError(
        "connector_sync_failed",
        `Notion block listing for ${blockId} failed. ${statusMessage(response.status)}`,
      );
    }
    const body = asRecord(response.body);
    const results = body && Array.isArray(body.results) ? (body.results as unknown[]) : [];
    blocks.push(...results);
    const hasMore = body?.has_more === true;
    const nextCursor =
      body && typeof body.next_cursor === "string" && body.next_cursor.length > 0
        ? body.next_cursor
        : undefined;
    if (!hasMore || nextCursor === undefined) return blocks;
    startCursor = nextCursor;
  }
  return blocks;
}

async function hydrateBlocks(
  context: RequestContext,
  base: string,
  token: string,
  secrets: Record<string, string>,
  rawBlocks: readonly unknown[],
  depth: number,
  signal: AbortSignal,
): Promise<NotionBlockNode[]> {
  const nodes: NotionBlockNode[] = [];
  for (const raw of rawBlocks) {
    if (signal.aborted) throw aborted();
    const block = asRecord(raw);
    if (!block) continue;
    let children: NotionBlockNode[] = [];
    if (block.has_children === true && depth < MAX_BLOCK_DEPTH) {
      const blockId = stringValue(block.id);
      if (blockId.length > 0) {
        const childBlocks = await fetchBlockChildren(
          context,
          base,
          token,
          secrets,
          blockId,
          signal,
        );
        children = await hydrateBlocks(
          context,
          base,
          token,
          secrets,
          childBlocks,
          depth + 1,
          signal,
        );
      }
    }
    nodes.push({ block, children });
  }
  return nodes;
}

// ---------------------------------------------------------------------------
// Document building
// ---------------------------------------------------------------------------

async function buildNotionDocument(
  context: RequestContext,
  base: string,
  token: string,
  secrets: Record<string, string>,
  record: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ConnectorDocument | undefined> {
  const rawId = stringValue(record.id);
  if (rawId.length === 0) return undefined;
  let externalId: string;
  try {
    externalId = normalizeNotionPageId(rawId);
  } catch {
    return undefined;
  }

  const objectType = stringValue(record.object) || "page";
  const title = extractNotionTitle(record);
  const lastEditedTime = stringValue(record.last_edited_time);
  const createdTime = stringValue(record.created_time);
  const url = stringValue(record.url);

  const pageBlocks = await fetchBlockChildren(context, base, token, secrets, rawId, signal);
  const nodes = await hydrateBlocks(context, base, token, secrets, pageBlocks, 0, signal);
  const body = renderNotionBlockNodes(nodes).trim();
  const markdown = body.length > 0 ? `# ${title}\n\n${body}` : `# ${title}`;

  // Canonical hash: page id + title + edit time + rendered body. Any upstream
  // change (rename, body edit, new child block) must retract the old chunks.
  const contentHash = sha256Hex(
    `notion-v1|${externalId}|${title}|${lastEditedTime}|${markdown}`,
  );

  const metadata: Record<string, unknown> = {
    notionObject: objectType,
    pageId: externalId,
    lastEditedTime: lastEditedTime || null,
    createdTime: createdTime || null,
    url: url || null,
    archived: record.archived === true,
    inTrash: record.in_trash === true,
  };
  const parent = asRecord(record.parent);
  if (parent) metadata.parent = parent;

  const doc: ConnectorDocument = {
    externalId,
    sourceUri: `notion://pages/${externalId}`,
    title,
    content: markdown,
    contentHash,
    metadata,
  };
  const validAt = Date.parse(lastEditedTime);
  if (lastEditedTime.length > 0 && Number.isFinite(validAt)) doc.validAt = validAt;
  return doc;
}

// ---------------------------------------------------------------------------
// Delta stream
// ---------------------------------------------------------------------------

interface SearchPage {
  results: unknown[];
  hasMore: boolean;
  nextCursor?: string;
}

async function searchNotion(
  context: RequestContext,
  base: string,
  token: string,
  secrets: Record<string, string>,
  includeDatabases: boolean,
  startCursor: string | undefined,
  signal: AbortSignal,
): Promise<SearchPage> {
  const response = await notionRequest(context, {
    url: `${base}/v1/search`,
    method: "POST",
    token,
    secrets,
    signal,
    body: searchBody(includeDatabases, startCursor),
  });
  if (response.status >= 400) {
    throw new CortexError(
      "connector_sync_failed",
      `Notion search failed. ${statusMessage(response.status)}`,
    );
  }
  const body = asRecord(response.body);
  const results = body && Array.isArray(body.results) ? (body.results as unknown[]) : [];
  const nextCursor =
    body && typeof body.next_cursor === "string" && body.next_cursor.length > 0
      ? body.next_cursor
      : undefined;
  const page: SearchPage = { results, hasMore: body?.has_more === true };
  if (nextCursor !== undefined) page.nextCursor = nextCursor;
  return page;
}

async function* fetchNotionDelta(
  context: RequestContext,
  defaultBaseUrl: string,
  config: NotionConfig,
  secrets: Record<string, string>,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal,
): AsyncIterable<ConnectorDeltaEvent> {
  const base = resolveBaseUrl(config, defaultBaseUrl);
  const token = resolveToken(secrets);
  if (token.length === 0) throw invalid("A Notion integration token is required");
  const rootPageIds = parseNotionIdList(config.rootPageIds);
  const includeDatabases = parseIncludeDatabases(config.includeDatabases);
  const maxPages = parseNotionMaxPages(config.maxPages);

  let highest: string | undefined = cursor.cursor;
  const activeIds = new Set<string>();
  let sweepComplete = true;
  let startCursor: string | undefined;
  let pageCount = 0;

  for (;;) {
    if (signal.aborted) throw aborted();
    if (pageCount >= maxPages) {
      // The search sweep did not reach its natural end: a tracked id that is
      // merely beyond the cap must not be mistaken for a deletion.
      sweepComplete = false;
      break;
    }
    const page = await searchNotion(
      context,
      base,
      token,
      secrets,
      includeDatabases,
      startCursor,
      signal,
    );
    pageCount += 1;

    for (const raw of page.results) {
      if (signal.aborted) throw aborted();
      const record = asRecord(raw);
      if (!record) continue;
      const rawId = stringValue(record.id);
      if (rawId.length === 0) continue;
      let externalId: string;
      try {
        externalId = normalizeNotionPageId(rawId);
      } catch {
        continue;
      }
      if (!parentMatchesRoot(record, rootPageIds)) continue;

      const lastEditedTime = stringValue(record.last_edited_time);
      const inactive = record.archived === true || record.in_trash === true;
      if (inactive) {
        // Explicitly archived/trashed: leave it out of the active set so the
        // reconciliation sweep retracts any chunks still tracked for it.
        continue;
      }
      activeIds.add(externalId);
      highest = highestTimestamp(highest, lastEditedTime);

      const priorHash = cursor.itemHashes[externalId];
      if (
        priorHash !== undefined &&
        lastEditedTime.length > 0 &&
        cursor.cursor !== undefined &&
        lastEditedTime <= cursor.cursor
      ) {
        // Unchanged page: report it as skipped with its stored hash so the
        // engine counts `itemsSkipped`, but never re-read its block tree.
        yield {
          kind: "upsert",
          doc: {
            externalId,
            sourceUri: `notion://pages/${externalId}`,
            title: extractNotionTitle(record),
            content: "",
            contentHash: priorHash,
            metadata: {
              notionObject: stringValue(record.object) || "page",
              pageId: externalId,
              lastEditedTime: lastEditedTime || null,
              skipped: true,
            },
          },
        };
        continue;
      }

      const doc = await buildNotionDocument(
        context,
        base,
        token,
        secrets,
        record,
        signal,
      );
      if (!doc) continue;
      yield { kind: "upsert", doc };
    }

    if (!page.hasMore || page.nextCursor === undefined) break;
    startCursor = page.nextCursor;
  }

  // A truncated max-pages walk must not advance the persisted watermark:
  // the next sync must retry from the previous cursor.
  if (sweepComplete && highest !== undefined && highest !== cursor.cursor) {
    cursor.cursor = highest;
  }

  if (!sweepComplete) {
    yield {
      kind: "sweep",
      sweepStatus: "partial",
      truncated: true,
      enumerationComplete: false,
      partialSweep: true,
      uncertaintyReason: "max_pages",
    };
  }
  // Full-ID reconciliation: anything tracked but not seen as an active page in
  // a complete, non-aborted sweep was deleted, trashed, archived or moved out
  // of the configured root scope.
  if (sweepComplete) {
    for (const externalId of Object.keys(cursor.itemHashes)) {
      if (signal.aborted) throw aborted();
      if (activeIds.has(externalId)) continue;
      yield {
        kind: "delete",
        externalId,
        sourceUri: `notion://pages/${externalId}`,
      };
    }
    yield {
      kind: "sweep",
      sweepStatus: "complete",
      truncated: false,
      enumerationComplete: true,
      partialSweep: false,
    };
  }
}

// ---------------------------------------------------------------------------
// Plugin factory
// ---------------------------------------------------------------------------

/**
 * Build the Notion connector.
 *
 * `fetchImpl`, `baseUrl` and `timeoutMs` are injectable so hermetic tests can
 * point the connector at a local mock server and keep timeouts short.
 */
export function createNotionPlugin(
  options: { fetchImpl?: typeof fetch; baseUrl?: string; timeoutMs?: number } = {},
): ConnectorPlugin<NotionConfig> {
  const fetchImpl: FetchImpl =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const defaultBaseUrl = options.baseUrl
    ? normalizeNotionBaseUrl(options.baseUrl)
    : DEFAULT_NOTION_BASE_URL;
  const context: RequestContext = { fetchImpl, timeoutMs };

  return {
    id: "notion",
    label: "Notion",
    description:
      "Ingest Notion pages and databases as clean Markdown with incremental edit-time sync and automatic retraction.",
    configSchema: CONFIG_SCHEMA,
    validateConfig(config: NotionConfig): void {
      validateNotionConfig(config);
    },
    async verify(
      config: NotionConfig,
      secrets: Record<string, string>,
    ): Promise<ConnectorVerifyResult> {
      let base: string;
      try {
        validateNotionConfig(config);
        base = resolveBaseUrl(config, defaultBaseUrl);
      } catch (error) {
        return {
          ok: false,
          message:
            error instanceof Error ? stripCode(error.message) : "Invalid configuration.",
        };
      }
      const token = resolveToken(secrets);
      if (token.length === 0) {
        return { ok: false, message: "A Notion integration token is required." };
      }
      try {
        const response = await notionRequest(context, {
          url: `${base}/v1/users/me`,
          token,
          secrets: { ...secrets, token },
        });
        if (response.status === 200) {
          const body = asRecord(response.body) ?? {};
          const bot = asRecord(body.bot);
          const owner = asRecord(bot?.owner);
          const ownerUser = asRecord(owner?.user);
          const name =
            [body.name, ownerUser?.name, bot?.workspace_name]
              .map((value) => stringValue(value).trim())
              .find((value) => value.length > 0) ?? "workspace";
          return {
            ok: true,
            statusCode: 200,
            message: `Connected to Notion (${name})`,
          };
        }
        return {
          ok: false,
          statusCode: response.status,
          message: scrubbedStatus(response.status, { ...secrets, token }),
        };
      } catch (error) {
        return {
          ok: false,
          message: scrubConnectorSecrets(
            error instanceof Error ? stripCode(error.message) : String(error),
            { ...secrets, token },
          ),
        };
      }
    },
    fetchDelta(
      config: NotionConfig,
      secrets: Record<string, string>,
      cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      return fetchNotionDelta(context, defaultBaseUrl, config, secrets, cursor, signal);
    },
  };
}

function scrubbedStatus(status: number, secrets: Record<string, string>): string {
  return scrubConnectorSecrets(statusMessage(status), secrets);
}

/** Default Notion connector instance registered by the default registry. */
export const notionPlugin: ConnectorPlugin<NotionConfig> = createNotionPlugin();
