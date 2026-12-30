/**
 * Slack connector.
 *
 * Pure `fetch` against the Slack Web API, zero extra npm dependencies (the only
 * imports are `@mocaos/cortex-core` and the connector contract itself), one
 * bot token with read scopes.
 *
 * Design notes:
 *
 * - **Channel history, not a change feed.** Slack has no delta feed, so the
 *   watermark is Slack's own message `ts` per channel. It is stored in one
 *   versioned JSON envelope (`{ v: 1, channels: { C123: "1717584600.000100" } }`,
 *   exactly the shape Dropbox uses for its per-folder cursors) and passed back
 *   as `oldest` on `conversations.history`, so an unchanged channel costs one
 *   request per page instead of a full re-read.
 * - **Threads are reconstructed, not flattened.** A message with replies is
 *   re-rendered as one coherent Markdown document: root + every reply in
 *   chronological order with speaker names and ISO timestamps. The document id
 *   is the *root* `ts`, so a new reply updates the same document instead of
 *   growing a second one.
 * - **New replies on old threads are found.** `conversations.history` with
 *   `oldest` only returns *parents whose own `ts` is in range*, so a reply on a
 *   month-old thread is invisible to the incremental window. The connector
 *   therefore remembers the thread roots it has ingested (bounded to
 *   {@link MAX_TRACKED_THREADS_PER_CHANNEL} per channel) and re-reads them with
 *   `conversations.replies`, bounded to
 *   {@link MAX_THREAD_REFRESH_PER_CHANNEL} threads per channel per run.
 * - **Bots and system noise are filtered** unless `includeBots` is set: bot
 *   messages, `channel_join`/`channel_leave`/`pinned_item`/… subtypes never
 *   become documents. A bot-authored thread root is kept when the thread has
 *   human replies, because the replies have no context without it.
 * - **Display names resolve, fail-open.** `users.list` is read once per sync so
 *   `<@U123>` mentions and speaker labels render as people. A token without
 *   `users:read` simply falls back to raw user ids — it never fails a sync.
 * - **Deletions retract exactly.** Only ids this connector actually ingested are
 *   retracted, by exact `slack://channels/<ch>/messages/<ts>` URI. A message
 *   deleted upstream is caught by the `message_deleted` tombstone, by absence
 *   from a full pass, or by absence from the incremental window (`ts >= oldest`
 *   only — never an older message that simply predates the window). A pass that
 *   stopped early (message cap, page ceiling, repeated cursor) never retracts by
 *   absence: a partially-read window proves nothing. A channel that disappears,
 *   is archived, or is dropped from `channelIds` retracts every message tracked
 *   for it.
 * - **`ts` is the bi-temporal anchor.** `validAt` is the message's own
 *   timestamp, so recalled evidence keeps its upstream place in time.
 * - Secrets never appear in a URL: the bot token travels in the `Authorization`
 *   header only and every error message is scrubbed of it.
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

export interface SlackConfig {
  /** Channel ids to sync; empty discovers every joined public (and private) channel. */
  channelIds?: string[];
  /** Include bot-authored messages (default `false`). */
  includeBots?: boolean;
  /** Discover private channels too (`public_channel,private_channel`). */
  includePrivate?: boolean;
  /** Per-channel message ceiling per sync (default {@link DEFAULT_SLACK_MAX_MESSAGES_PER_CHANNEL}). */
  maxMessagesPerChannel?: number;
  /** API base override for a proxy or hermetic tests. */
  baseUrl?: string;
}

/** Slack Web API host. */
export const DEFAULT_SLACK_BASE_URL = "https://slack.com/api";

/** Default per-channel ceiling; a busy channel is walked newest-first. */
export const DEFAULT_SLACK_MAX_MESSAGES_PER_CHANNEL = 500;

/** Safety bound for cursor pagination against a misbehaving upstream. */
const MAX_PAGES = 50;

/** Safety bound for the user directory (a large workspace stays cheap). */
const MAX_USERS_PAGES = 10;

/** Thread roots remembered per channel, so old threads still see new replies. */
export const MAX_TRACKED_THREADS_PER_CHANNEL = 50;

/** Threads re-read per channel per run (one `conversations.replies` each). */
export const MAX_THREAD_REFRESH_PER_CHANNEL = 20;

const MAX_RATE_LIMIT_RETRIES = 2;

/** A `Retry-After` above this is reported instead of waited for. */
const MAX_RETRY_WAIT_MS = 1_000;

const DEFAULT_TIMEOUT_MS = 20_000;

/** Version marker for the per-channel cursor envelope. */
const CURSOR_ENVELOPE_VERSION = 1;

/**
 * Slack auth failures that arrive as HTTP 200 with `{ ok: false }`.
 *
 * They are mapped to `statusCode: 401` so `verify()` reports a credential
 * problem (and the daemon answers `403 connector_auth_failed`) instead of a
 * generic upstream error.
 */
const AUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_auth",
  "token_revoked",
  "not_authed",
  "account_inactive",
  "invalid_token",
  "token_expired",
]);

/** Codes meaning "this channel is gone for this bot": retract what we tracked. */
const CHANNEL_GONE_CODES: ReadonlySet<string> = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "channel_is_archived",
]);

/** System subtypes that carry no conversational content. */
const SYSTEM_SUBTYPES: ReadonlySet<string> = new Set([
  "channel_join",
  "channel_leave",
  "channel_topic",
  "channel_purpose",
  "channel_name",
  "channel_archive",
  "channel_unarchive",
  "channel_convert_to_private",
  "group_join",
  "group_leave",
  "pinned_item",
  "unpinned_item",
  "bot_add",
  "bot_remove",
  "bot_disable",
  "bot_enable",
  "file_share",
  "file_comment",
  "file_mention",
  "reminder_add",
  "tombstone",
  "sh_room_created",
  "me_message",
]);

/** Config keys that must travel in the encrypted secret payload. */
const FORBIDDEN_CONFIG_KEYS = [
  "botToken",
  "token",
  "apiKey",
  "api_key",
  "secret",
  "password",
  "accessToken",
  "access_token",
] as const;

const CONFIG_SCHEMA: readonly ConnectorFieldSpec[] = [
  {
    key: "botToken",
    label: "Bot token",
    type: "secret",
    required: true,
    placeholder: "xoxb-...",
    description:
      "Bot token with channels:history, channels:read, users:read (groups:history for private channels). Encrypted at rest (AES-256-GCM).",
  },
  {
    key: "channelIds",
    label: "Channel IDs",
    type: "csv",
    placeholder: "C0123456789, C9876543210",
    description:
      "Optional comma-separated channel IDs. Leave empty to sync every channel the bot has joined.",
  },
  {
    key: "includeBots",
    label: "Include bot messages",
    type: "boolean",
    required: false,
    defaultValue: false,
    description: "Also ingest messages posted by apps and bots (off by default).",
  },
  {
    key: "includePrivate",
    label: "Include private channels",
    type: "boolean",
    required: false,
    defaultValue: false,
    description: "Discover private channels the bot is a member of as well.",
  },
  {
    key: "maxMessagesPerChannel",
    label: "Max messages per channel",
    type: "number",
    required: false,
    defaultValue: DEFAULT_SLACK_MAX_MESSAGES_PER_CHANNEL,
    description: "Per-channel ceiling for one sync, newest messages first.",
  },
  {
    key: "baseUrl",
    label: "API base URL",
    type: "url",
    required: false,
    defaultValue: DEFAULT_SLACK_BASE_URL,
    description: "Slack Web API base. Change it only for a proxy or a mock server.",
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stripCode(message: string): string {
  return message.replace(/^[a-z_]+:\s*/i, "");
}

function stringValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function nextCursor(body: Record<string, unknown> | undefined): string | undefined {
  const metadata = asRecord(body?.response_metadata);
  const cursor = stringValue(metadata?.next_cursor).trim();
  return cursor.length > 0 ? cursor : undefined;
}

/** Slack `ts` values are `"<epoch>.<micros>"`; compare them numerically. */
function tsValue(ts: string): number {
  const parsed = Number(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

function laterTs(current: string | undefined, candidate: string): string {
  if (current === undefined) return candidate;
  return tsValue(candidate) > tsValue(current) ? candidate : current;
}

function descendingTs(left: string, right: string): number {
  return tsValue(right) - tsValue(left);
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
    if (typeof entry !== "string") throw invalid(`${label} entries must be strings`);
    for (const part of entry.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
  }
  return out;
}

/** Normalize the channel-id csv into a deduplicated list of Slack conversation ids. */
export function parseSlackChannelIds(value: unknown): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of csvEntries(value, "channelIds")) {
    const id = entry.replace(/^#/, "");
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      throw invalid(`channel id "${entry}" is not a valid Slack conversation id`);
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Parse `maxMessagesPerChannel`, rejecting zero/negative/non-integer values. */
export function parseSlackMaxMessagesPerChannel(value: unknown): number {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_SLACK_MAX_MESSAGES_PER_CHANNEL;
  }
  const parsed =
    typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw invalid("maxMessagesPerChannel must be a positive integer");
  }
  return parsed;
}

/**
 * Normalize the API base URL to `scheme://host[:port][/path]` without a trailing
 * slash. Rejects non-HTTP schemes and query strings/fragments.
 */
export function normalizeSlackBaseUrl(raw: unknown, fallback: string = DEFAULT_SLACK_BASE_URL): string {
  const value = typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : fallback;
  if (!/^https?:\/\//i.test(value)) {
    throw invalid("baseUrl must start with http:// or https://");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid("baseUrl is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid("baseUrl must start with http:// or https://");
  }
  if (url.hostname.length === 0) throw invalid("baseUrl must contain a host");
  if (url.search.length > 0 || url.hash.length > 0) {
    throw invalid("baseUrl must not contain a query string or fragment");
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

/** Tolerant boolean read: a form may send `"true"`, `"on"` or a real boolean. */
function booleanSetting(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized.length === 0) return fallback;
    if (["true", "1", "yes", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "off"].includes(normalized)) return false;
  }
  return fallback;
}

function resolveBaseUrl(config: SlackConfig): string {
  return normalizeSlackBaseUrl(config.baseUrl);
}

function resolveToken(secrets: Record<string, string> | undefined): string {
  const values = secrets ?? {};
  const token = (stringValue(values.botToken) || stringValue(values.token)).trim();
  if (token.length === 0) {
    throw invalid("Slack credentials are missing: provide a botToken secret.");
  }
  return token;
}

/** Reject credential-shaped config keys: a plaintext token must never persist. */
function rejectConfigSecrets(config: Record<string, unknown>): void {
  assertNoConfigSecrets(config);
  for (const key of FORBIDDEN_CONFIG_KEYS) {
    const value = config[key];
    if (value === undefined || value === null || value === "") continue;
    if (key === "token") continue; // already reported by assertNoConfigSecrets
    throw invalid(`${key} must be supplied in secrets, not config`);
  }
}

function validateSlackConfig(config: SlackConfig): void {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw invalid("config must be an object");
  }
  rejectConfigSecrets(config as unknown as Record<string, unknown>);
  parseSlackChannelIds(config.channelIds);
  parseSlackMaxMessagesPerChannel(config.maxMessagesPerChannel);
  resolveBaseUrl(config);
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

interface HttpResult {
  status: number;
  body: unknown;
  /** `Retry-After` in milliseconds, when the upstream sent one. */
  retryAfterMs: number;
}

interface CallOptions {
  signal?: AbortSignal;
  secrets?: Record<string, string>;
}

interface SlackCallResult {
  ok: boolean;
  /** Effective status: 401 for auth envelopes, 429 for `ratelimited`. */
  status: number;
  httpStatus: number;
  body: Record<string, unknown> | undefined;
  errorCode?: string;
}

function sleepWithAbort(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      reject(aborted());
    };
    if (signal?.aborted) {
      reject(aborted());
      return;
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
  });
}

function parseRetryAfter(raw: string | null): number {
  if (raw === null) return 0;
  const seconds = Number(raw.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return 0;
  return Math.round(seconds * 1000);
}

/**
 * One authenticated GET against the Slack Web API.
 *
 * The bot token travels in the `Authorization` header only — never in the URL —
 * so no network error or logged URL can echo it. The caller's `signal` is
 * linked to a request-local controller, so a timeout and an operator abort both
 * terminate the socket.
 */
async function requestSlack(
  context: RequestContext,
  baseUrl: string,
  token: string,
  method: string,
  params: Record<string, string | undefined>,
  options: CallOptions,
): Promise<HttpResult> {
  const url = new URL(`${baseUrl}/${method}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value.length > 0) url.searchParams.set(key, value);
  }

  const controller = new AbortController();
  const signal = options.signal;
  const forwardAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), context.timeoutMs);
  try {
    const response = await context.fetchImpl(url.toString(), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "User-Agent": "cortex-connector/1",
      },
      signal: controller.signal,
      // Never follow a redirect: the `Authorization: Bearer` header must not be
      // forwarded to whatever host a proxy points at.
      redirect: "error",
    });
    const text = await response.text();
    return {
      status: response.status,
      body: parseJsonOrUndefined(text),
      retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
    };
  } catch (error) {
    if (signal?.aborted) throw aborted();
    if (controller.signal.aborted) {
      throw new CortexError(
        "connector_sync_failed",
        `Slack request timed out after ${context.timeoutMs}ms.`,
      );
    }
    throw new CortexError(
      "connector_sync_failed",
      `Slack request failed: ${scrubConnectorSecrets(errorMessage(error), options.secrets)}`,
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
  }
}

/**
 * Call one Slack method and normalize Slack's two failure channels into one
 * shape: an HTTP status *and* the `{ ok: false, error }` envelope Slack returns
 * with HTTP 200. Auth errors become `status: 401`, `ratelimited` is retried a
 * bounded number of times when `Retry-After` is short.
 */
async function callSlack(
  context: RequestContext,
  baseUrl: string,
  token: string,
  method: string,
  params: Record<string, string | undefined>,
  options: CallOptions,
): Promise<SlackCallResult> {
  for (let attempt = 0; ; attempt += 1) {
    if (options.signal?.aborted) throw aborted();
    const response = await requestSlack(context, baseUrl, token, method, params, options);
    const body = asRecord(response.body);
    const errorCode = stringValue(body?.error).trim();

    const rateLimited = response.status === 429 || errorCode === "ratelimited";
    if (rateLimited) {
      if (attempt < MAX_RATE_LIMIT_RETRIES && response.retryAfterMs <= MAX_RETRY_WAIT_MS) {
        await sleepWithAbort(response.retryAfterMs, options.signal);
        continue;
      }
      return {
        ok: false,
        status: 429,
        httpStatus: response.status,
        body,
        errorCode: errorCode.length > 0 ? errorCode : "ratelimited",
      };
    }

    const authFailed =
      response.status === 401 ||
      (body !== undefined && body.ok === false && AUTH_ERROR_CODES.has(errorCode));
    if (authFailed) {
      return {
        ok: false,
        status: 401,
        httpStatus: response.status,
        body,
        ...(errorCode.length > 0 ? { errorCode } : {}),
      };
    }

    if (response.status >= 400) {
      return {
        ok: false,
        status: response.status,
        httpStatus: response.status,
        body,
        ...(errorCode.length > 0 ? { errorCode } : {}),
      };
    }

    if (body === undefined || body.ok !== true) {
      return {
        ok: false,
        status: 400,
        httpStatus: response.status,
        body,
        ...(errorCode.length > 0 ? { errorCode } : {}),
      };
    }

    return {
      ok: true,
      status: 200,
      httpStatus: response.status,
      body,
      ...(errorCode.length > 0 ? { errorCode } : {}),
    };
  }
}

function statusMessage(status: number, errorCode?: string): string {
  if (status === 401) {
    return `Slack rejected the bot token (${errorCode ?? "invalid_auth"}). Check the token and its scopes.`;
  }
  if (status === 403) {
    return "Slack denied access (HTTP 403). Check the bot's channels:history and channels:read scopes.";
  }
  if (status === 404) return "Slack API endpoint not found (HTTP 404). Check the base URL.";
  if (status === 429) return "Slack rate-limited the request (HTTP 429). Retry later.";
  if (status >= 500) {
    // A proxy may echo the credential in the error text; the caller scrubs it.
    return `Slack returned HTTP ${status}${errorCode !== undefined && errorCode.length > 0 ? ` (${errorCode})` : ""}.`;
  }
  if (errorCode !== undefined && errorCode.length > 0) {
    return `Slack returned the error ${errorCode}.`;
  }
  return `Slack returned HTTP ${status}.`;
}

function slackFailure(
  method: string,
  result: SlackCallResult,
  secrets: Record<string, string> | undefined,
): CortexError {
  const reason = statusMessage(result.status, result.errorCode);
  const detail =
    result.body === undefined && result.errorCode === undefined
      ? " Unexpected payload."
      : "";
  return new CortexError(
    "connector_sync_failed",
    scrubConnectorSecrets(`Slack ${method} failed. ${reason}${detail}`, secrets),
  );
}

// ---------------------------------------------------------------------------
// Users, mentions and message shapes
// ---------------------------------------------------------------------------

interface SlackChannel {
  id: string;
  name: string;
  isPrivate: boolean;
  isArchived: boolean;
}

interface SlackMessage {
  ts: string;
  threadTs?: string;
  subtype?: string;
  user?: string;
  botId?: string;
  text: string;
  replyCount: number;
  latestReply?: string;
  /** `message_deleted` carries the id of the message that vanished. */
  deletedTs?: string;
}

/** Best available human label for a workspace member. */
function userLabel(raw: unknown): { id: string; name: string } | undefined {
  const record = asRecord(raw);
  if (record === undefined) return undefined;
  const id = stringValue(record.id).trim();
  if (id.length === 0) return undefined;
  const profile = asRecord(record.profile);
  for (const candidate of [
    profile?.display_name,
    profile?.real_name,
    record.real_name,
    record.name,
  ]) {
    const name = stringValue(candidate).trim();
    if (name.length > 0) return { id, name };
  }
  return { id, name: id };
}

/**
 * Read the workspace directory so `<@U123>` mentions and speaker labels render
 * as people.
 *
 * Fail-open: a bot without `users:read` (`missing_scope`), or a proxy that does
 * not expose the method, returns an empty map and the connector falls back to
 * raw user ids. An auth failure is real and does fail the sync.
 */
async function fetchUserDirectory(
  context: RequestContext,
  baseUrl: string,
  token: string,
  signal: AbortSignal,
  secrets: Record<string, string>,
): Promise<Map<string, string>> {
  const users = new Map<string, string>();
  let cursorToken: string | undefined;
  for (let page = 0; page < MAX_USERS_PAGES; page += 1) {
    if (signal.aborted) throw aborted();
    const result = await callSlack(
      context,
      baseUrl,
      token,
      "users.list",
      {
        limit: "200",
        ...(cursorToken === undefined ? {} : { cursor: cursorToken }),
      },
      { signal, secrets },
    );
    if (result.status === 401) throw slackFailure("users.list", result, secrets);
    if (!result.ok) return users;
    for (const raw of asArray(result.body?.members)) {
      const user = userLabel(raw);
      if (user !== undefined) users.set(user.id, user.name);
    }
    const next = nextCursor(result.body);
    if (next === undefined) return users;
    cursorToken = next;
  }
  return users;
}

/** Decode Slack's HTML entities and mrkdwn links before it becomes Markdown. */
function decodeSlackText(text: string, users: Map<string, string>): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/<@([A-Za-z0-9]+)(?:\|([^>]+))?>/g, (_match, id: string, label?: string) => {
      const name = users.get(id) ?? (label !== undefined ? label.trim() : id);
      return `@${name}`;
    })
    .replace(/<!(channel|here|everyone)(?:\|([^>]+))?>/g, (_match, name: string, label?: string) =>
      `@${label !== undefined ? label.trim() : name}`,
    )
    .replace(/<(https?:\/\/[^|>]+)(?:\|([^>]+))?>/g, (_match, url: string, label?: string) =>
      label === undefined ? url : `[${label.trim()}](${url})`,
    )
    .replace(/<([^<>|]+)\|([^<>]+)>/g, (_match, target: string, label: string) =>
      /^https?:\/\//i.test(target) ? `[${label.trim()}](${target})` : label.trim(),
    );
}

function toSlackMessage(raw: unknown): SlackMessage | undefined {
  const record = asRecord(raw);
  if (record === undefined) return undefined;
  const subtype = stringValue(record.subtype).trim();
  // An edit arrives as `message_changed` wrapping the new message body.
  if (subtype === "message_changed") {
    const inner = asRecord(record.message);
    if (inner !== undefined) {
      const edited = toSlackMessage(inner);
      if (edited !== undefined) return edited;
    }
  }
  const ts = stringValue(record.ts).trim();
  if (ts.length === 0) return undefined;
  const threadTs = stringValue(record.thread_ts).trim();
  const replyCountRaw = record.reply_count;
  const replyCount =
    typeof replyCountRaw === "number" && Number.isFinite(replyCountRaw)
      ? replyCountRaw
      : 0;
  const latestReply = stringValue(record.latest_reply).trim();
  const deletedTs = stringValue(record.deleted_ts).trim();
  return {
    ts,
    ...(threadTs.length > 0 ? { threadTs } : {}),
    ...(subtype.length > 0 ? { subtype } : {}),
    ...(stringValue(record.user).trim().length > 0
      ? { user: stringValue(record.user).trim() }
      : {}),
    ...(stringValue(record.bot_id).trim().length > 0
      ? { botId: stringValue(record.bot_id).trim() }
      : {}),
    text: stringValue(record.text),
    replyCount,
    ...(latestReply.length > 0 ? { latestReply } : {}),
    ...(deletedTs.length > 0 ? { deletedTs } : {}),
  };
}

function isTombstone(message: SlackMessage): boolean {
  return message.subtype === "message_deleted" || message.subtype === "tombstone";
}

function isBotMessage(message: SlackMessage): boolean {
  return message.subtype === "bot_message" || message.botId !== undefined;
}

function isSystemMessage(message: SlackMessage): boolean {
  if (message.subtype === undefined) return false;
  return SYSTEM_SUBTYPES.has(message.subtype);
}

/** True when a message should become part of a document. */
function keepsMessage(message: SlackMessage, includeBots: boolean): boolean {
  if (isTombstone(message)) return false;
  if (isSystemMessage(message)) return false;
  if (!includeBots && isBotMessage(message)) return false;
  return message.text.trim().length > 0;
}

function isoFromTs(ts: string): string {
  const seconds = tsValue(ts);
  if (seconds <= 0) return ts;
  return new Date(Math.floor(seconds * 1000)).toISOString();
}

function validAtFromTs(ts: string): number | undefined {
  const seconds = tsValue(ts);
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  const millis = Math.floor(seconds * 1000);
  return millis > 0 ? millis : undefined;
}

function snippet(text: string, max = 80): string {
  const firstLine = text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return "(empty message)";
  const plain = firstLine
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length === 0) return "(empty message)";
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}

function channelLabel(channel: SlackChannel): string {
  return channel.name.length > 0 ? `#${channel.name}` : channel.id;
}

function messageSourceUri(channelId: string, ts: string): string {
  return `slack://channels/${channelId}/messages/${ts}`;
}

/**
 * Canonical content hash: channel + ts + rendered Markdown.
 *
 * A new reply in a thread changes the Markdown, so the same `externalId`
 * re-hashes and the engine replaces its chunks instead of accumulating a second
 * document.
 */
function slackContentHash(channelId: string, ts: string, markdown: string): string {
  return sha256Hex(`slack-v1|${channelId}|${ts}|${markdown}`);
}

function renderMessageDocument(input: {
  channel: SlackChannel;
  message: SlackMessage;
  users: Map<string, string>;
}): string {
  const { channel, message, users } = input;
  const speaker = message.user === undefined ? "Unknown" : (users.get(message.user) ?? message.user);
  const timestamp = isoFromTs(message.ts);
  const body = decodeSlackText(message.text, users).trim();
  const header = [
    `# ${channelLabel(channel)} — ${speaker}: ${snippet(decodeSlackText(message.text, users))}`,
    "",
    `**Channel:** ${channelLabel(channel)} (\`${channel.id}\`)`,
    `**Speaker:** ${speaker}` +
      (message.user === undefined ? "" : ` (\`${message.user}\`)`),
    `**Timestamp:** ${timestamp}`,
    "",
    body.length > 0 ? body : "(no text)",
  ];
  return header.join("\n");
}

function renderThreadDocument(input: {
  channel: SlackChannel;
  root: SlackMessage;
  replies: SlackMessage[];
  users: Map<string, string>;
}): string {
  const { channel, root, replies, users } = input;
  const rootSpeaker = root.user === undefined ? "Unknown" : (users.get(root.user) ?? root.user);
  const participants: string[] = [];
  for (const message of [root, ...replies]) {
    if (message.user === undefined) continue;
    const name = users.get(message.user) ?? message.user;
    if (!participants.includes(name)) participants.push(name);
  }
  const lines = [
    `# ${channelLabel(channel)} — thread by ${rootSpeaker}: ${snippet(decodeSlackText(root.text, users))}`,
    "",
    `**Channel:** ${channelLabel(channel)} (\`${channel.id}\`)`,
    `**Thread:** \`${root.ts}\` · ${replies.length} ${replies.length === 1 ? "reply" : "replies"}`,
    `**Started:** ${isoFromTs(root.ts)}`,
    `**Participants:** ${participants.length > 0 ? participants.join(", ") : "—"}`,
    "",
    `## ${rootSpeaker} · ${isoFromTs(root.ts)}`,
    "",
    decodeSlackText(root.text, users).trim() || "(no text)",
  ];
  for (const reply of replies) {
    const speaker = reply.user === undefined ? "Unknown" : (users.get(reply.user) ?? reply.user);
    lines.push(
      "",
      `## ${speaker} · ${isoFromTs(reply.ts)}`,
      "",
      decodeSlackText(reply.text, users).trim() || "(no text)",
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Channel discovery
// ---------------------------------------------------------------------------

interface ChannelDiscovery {
  channels: Map<string, SlackChannel>;
  /** False when a scope/host limitation prevented a complete listing. */
  complete: boolean;
}

/**
 * List the channels the bot is a member of.
 *
 * Fail-open on scope errors (`missing_scope`, `not_allowed_token_type`, …) so a
 * bot without `channels:read` still syncs its configured `channelIds`; the
 * caller uses `complete` to decide whether a *missing* channel means "deleted"
 * or "not listed".
 */
async function listChannelDirectory(
  context: RequestContext,
  baseUrl: string,
  token: string,
  signal: AbortSignal,
  secrets: Record<string, string>,
  includePrivate: boolean,
): Promise<ChannelDiscovery> {
  const channels = new Map<string, SlackChannel>();
  const types = includePrivate ? "public_channel,private_channel" : "public_channel";
  let cursorToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (signal.aborted) throw aborted();
    const result = await callSlack(
      context,
      baseUrl,
      token,
      "conversations.list",
      {
        types,
        exclude_archived: "true",
        limit: "200",
        ...(cursorToken === undefined ? {} : { cursor: cursorToken }),
      },
      { signal, secrets },
    );
    if (result.status === 401) {
      throw slackFailure("conversations.list", result, secrets);
    }
    if (!result.ok) return { channels, complete: false };
    for (const raw of asArray(result.body?.channels)) {
      const record = asRecord(raw);
      if (record === undefined) continue;
      const id = stringValue(record.id).trim();
      if (id.length === 0) continue;
      channels.set(id, {
        id,
        name: stringValue(record.name).trim(),
        isPrivate: record.is_private === true || record.is_group === true,
        isArchived: record.is_archived === true,
      });
    }
    const next = nextCursor(result.body);
    if (next === undefined) return { channels, complete: true };
    cursorToken = next;
  }
  return { channels, complete: false };
}

// ---------------------------------------------------------------------------
// Cursor envelope
// ---------------------------------------------------------------------------

interface SlackCursorEnvelope {
  v: number;
  /** channel id → newest root-message `ts` already ingested for it. */
  channels: Record<string, string>;
  /** channel id → thread root `ts` values to re-check for new replies. */
  threads?: Record<string, string[]>;
}

interface DecodedCursor {
  channels: Map<string, string>;
  threads: Map<string, string[]>;
}

function decodeCursorEnvelope(raw: string | undefined): DecodedCursor {
  const channels = new Map<string, string>();
  const threads = new Map<string, string[]>();
  if (raw === undefined || raw.length === 0) return { channels, threads };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { channels, threads };
  }
  const record = asRecord(parsed);
  if (record === undefined) return { channels, threads };
  // A future envelope schema must not be silently misread as this one.
  if (record.v !== CURSOR_ENVELOPE_VERSION) return { channels, threads };
  const channelRecord = asRecord(record.channels);
  if (channelRecord !== undefined) {
    for (const [channelId, value] of Object.entries(channelRecord)) {
      const ts = stringValue(value).trim();
      if (channelId.length === 0 || ts.length === 0) continue;
      channels.set(channelId, ts);
    }
  }
  const threadRecord = asRecord(record.threads);
  if (threadRecord !== undefined) {
    for (const [channelId, value] of Object.entries(threadRecord)) {
      if (!Array.isArray(value)) continue;
      const roots = value
        .map((entry) => stringValue(entry).trim())
        .filter((entry) => entry.length > 0)
        .slice(0, MAX_TRACKED_THREADS_PER_CHANNEL);
      if (roots.length > 0) threads.set(channelId, roots);
    }
  }
  return { channels, threads };
}

function encodeCursorEnvelope(
  channels: Map<string, string>,
  threads: Map<string, string[]>,
): string {
  const channelRecord: Record<string, string> = {};
  for (const [channelId, ts] of [...channels.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    channelRecord[channelId] = ts;
  }
  const threadRecord: Record<string, string[]> = {};
  for (const [channelId, roots] of [...threads.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (roots.length === 0) continue;
    threadRecord[channelId] = roots.slice(0, MAX_TRACKED_THREADS_PER_CHANNEL);
  }
  const envelope: SlackCursorEnvelope = {
    v: CURSOR_ENVELOPE_VERSION,
    channels: channelRecord,
    ...(Object.keys(threadRecord).length > 0 ? { threads: threadRecord } : {}),
  };
  return JSON.stringify(envelope);
}

/** `C123:1717584600.000100` → `C123`. */
function channelIdOf(externalId: string): string {
  const index = externalId.indexOf(":");
  return index <= 0 ? externalId : externalId.slice(0, index);
}

/** `C123:1717584600.000100` → `1717584600.000100`. */
function tsOf(externalId: string): string {
  const index = externalId.indexOf(":");
  return index <= 0 ? "" : externalId.slice(index + 1);
}

function trackedIdsFor(cursor: ConnectorSyncCursor, channelId: string): string[] {
  const prefix = `${channelId}:`;
  return Object.keys(cursor.itemHashes)
    .filter((key) => key.startsWith(prefix))
    .sort();
}

// ---------------------------------------------------------------------------
// Delta
// ---------------------------------------------------------------------------

async function* fetchSlackDelta(
  context: RequestContext,
  config: SlackConfig,
  secrets: Record<string, string>,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal,
): AsyncIterable<ConnectorDeltaEvent> {
  const baseUrl = resolveBaseUrl(config);
  const secretValues = secrets ?? {};
  const token = resolveToken(secretValues);
  const includeBots = booleanSetting(config.includeBots, false);
  const includePrivate = booleanSetting(config.includePrivate, false);
  const maxMessages = parseSlackMaxMessagesPerChannel(config.maxMessagesPerChannel);
  const configuredChannelIds = parseSlackChannelIds(config.channelIds);

  const previous = decodeCursorEnvelope(cursor.cursor);
  const nextChannels = new Map(previous.channels);
  const nextThreads = new Map(previous.threads);

  const users = await fetchUserDirectory(context, baseUrl, token, signal, secretValues);
  const discovery = await listChannelDirectory(
    context,
    baseUrl,
    token,
    signal,
    secretValues,
    includePrivate,
  );

  const channels: SlackChannel[] =
    configuredChannelIds.length > 0
      ? configuredChannelIds.map(
          (id) => discovery.channels.get(id) ?? { id, name: "", isPrivate: false, isArchived: false },
        )
      : [...discovery.channels.values()].sort((left, right) => left.id.localeCompare(right.id));

  const currentChannelIds = new Set(channels.map((channel) => channel.id));

  /**
   * Retract everything tracked for a channel that vanished (archived, left, or
   * removed from `channelIds`). Exact-URI deletes only; the engine never
   * substrings a source prefix here.
   */
  const retractChannel = async function* (channelId: string): AsyncGenerator<ConnectorDeltaEvent> {
    for (const externalId of trackedIdsFor(cursor, channelId)) {
      if (signal.aborted) throw aborted();
      const ts = tsOf(externalId);
      delete cursor.itemHashes[externalId];
      yield {
        kind: "delete",
        externalId,
        sourceUri: messageSourceUri(channelId, ts),
      };
    }
    nextChannels.delete(channelId);
    nextThreads.delete(channelId);
  };

  // A channel that was synced before but is not in the current set is gone.
  const previouslyKnown = new Set<string>([
    ...previous.channels.keys(),
    ...Object.keys(cursor.itemHashes).map(channelIdOf),
  ]);
  let partialEnumeration = discovery.complete === false;
  for (const channelId of [...previouslyKnown].sort()) {
    if (currentChannelIds.has(channelId)) continue;
    // A failed channel listing must not look like "every channel was deleted".
    if (configuredChannelIds.length === 0 && !discovery.complete) continue;
    yield* retractChannel(channelId);
  }

  for (const channel of channels) {
    if (signal.aborted) throw aborted();

    const oldest = previous.channels.get(channel.id);
    const active = new Set<string>();
    const refreshedRoots = new Set<string>();
    let highest: string | undefined = oldest;
    let processed = 0;
    let channelGone = false;

    const rememberRoot = (rootTs: string): void => {
      const existing = nextThreads.get(channel.id) ?? [];
      const merged = [rootTs, ...existing.filter((ts) => ts !== rootTs)]
        .sort(descendingTs)
        .slice(0, MAX_TRACKED_THREADS_PER_CHANNEL);
      nextThreads.set(channel.id, merged);
    };

    const forgetRoot = (rootTs: string): void => {
      const roots = nextThreads.get(channel.id);
      if (roots === undefined) return;
      const pruned = roots.filter((ts) => ts !== rootTs);
      if (pruned.length > 0) nextThreads.set(channel.id, pruned);
      else nextThreads.delete(channel.id);
    };

    /**
     * Reconstruct one thread (root + replies) into a single Markdown document.
     *
     * Emits nothing when the rendered document hash matches what the engine
     * already has, so an incremental run that re-checks an untouched thread is
     * one `conversations.replies` call and zero writes.
     */
    const emitThread = async function* (rootTs: string): AsyncGenerator<ConnectorDeltaEvent> {
      refreshedRoots.add(rootTs);
      const collected: SlackMessage[] = [];
      let threadCursor: string | undefined;
      let threadProcessed = 0;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        if (signal.aborted) throw aborted();
        const result = await callSlack(
          context,
          baseUrl,
          token,
          "conversations.replies",
          {
            channel: channel.id,
            ts: rootTs,
            limit: "200",
            ...(threadCursor === undefined ? {} : { cursor: threadCursor }),
          },
          { signal, secrets: secretValues },
        );
        if (result.status === 401) {
          throw slackFailure("conversations.replies", result, secretValues);
        }
        if (!result.ok) {
          // The thread (or its channel) vanished between history and replies:
          // retract the document instead of polling a dead thread forever.
          if (
            CHANNEL_GONE_CODES.has(result.errorCode ?? "") ||
            result.errorCode === "thread_not_found"
          ) {
            const externalId = `${channel.id}:${rootTs}`;
            forgetRoot(rootTs);
            if (cursor.itemHashes[externalId] !== undefined) {
              delete cursor.itemHashes[externalId];
              yield {
                kind: "delete",
                externalId,
                sourceUri: messageSourceUri(channel.id, rootTs),
              };
            }
            return;
          }
          throw slackFailure("conversations.replies", result, secretValues);
        }
        for (const raw of asArray(result.body?.messages)) {
          const message = toSlackMessage(raw);
          if (message === undefined) continue;
          collected.push(message);
          threadProcessed += 1;
          if (threadProcessed >= maxMessages) break;
        }
        if (threadProcessed >= maxMessages) break;
        const more = result.body?.has_more === true;
        const next = nextCursor(result.body);
        if (!more || next === undefined) break;
        // A repeated cursor would spin forever against a misbehaving upstream.
        if (next === threadCursor) break;
        threadCursor = next;
      }
      if (collected.length === 0) return;

      collected.sort((left, right) => tsValue(left.ts) - tsValue(right.ts));
      const root = collected.find((message) => message.ts === rootTs) ?? collected[0];
      if (root === undefined) return;
      const replies = collected.filter((message) => message.ts !== root.ts);

      const keptReplies = replies.filter((message) => keepsMessage(message, includeBots));
      const rootKept =
        keepsMessage(root, includeBots) ||
        // A bot-authored root is kept when the thread has human replies: the
        // replies are unreadable without the message they answer.
        keptReplies.some((message) => !isBotMessage(message));
      const externalId = `${channel.id}:${root.ts}`;

      if (!rootKept && keptReplies.length === 0) {
        // Nothing renderable (e.g. a bot-only thread with includeBots off).
        forgetRoot(root.ts);
        if (cursor.itemHashes[externalId] !== undefined) {
          delete cursor.itemHashes[externalId];
          yield {
            kind: "delete",
            externalId,
            sourceUri: messageSourceUri(channel.id, root.ts),
          };
        }
        return;
      }

      active.add(externalId);
      rememberRoot(root.ts);

      const markdown = renderThreadDocument({
        channel,
        root,
        replies: keptReplies,
        users,
      });
      const contentHash = slackContentHash(channel.id, root.ts, markdown);
      if (cursor.itemHashes[externalId] === contentHash) return;

      const doc: ConnectorDocument = {
        externalId,
        sourceUri: messageSourceUri(channel.id, root.ts),
        title: `${channelLabel(channel)} — thread by ${root.user === undefined ? "Unknown" : (users.get(root.user) ?? root.user)}: ${snippet(decodeSlackText(root.text, users))}`,
        content: markdown,
        contentHash,
        metadata: {
          channelId: channel.id,
          channelName: channel.name || null,
          channelPrivate: channel.isPrivate,
          ts: root.ts,
          threadTs: root.ts,
          isThread: true,
          replyCount: keptReplies.length,
          participants: [root, ...keptReplies]
            .map((message) =>
              message.user === undefined ? null : (users.get(message.user) ?? message.user),
            )
            .filter((name): name is string => name !== null),
          speaker: root.user === undefined ? null : (users.get(root.user) ?? root.user),
          speakerId: root.user ?? null,
          latestReply: collected[collected.length - 1]?.ts ?? root.ts,
          subtype: root.subtype ?? null,
        },
      };
      const validAt = validAtFromTs(root.ts);
      if (validAt !== undefined) doc.validAt = validAt;
      // Record the hash only after the consumer processed the event: the engine
      // reads `itemHashes[externalId]` before applying an upsert, so mutating it
      // ahead of the yield would make a fresh document look unchanged.
      yield { kind: "upsert", doc };
      cursor.itemHashes[externalId] = contentHash;
    };

    /** One standalone (non-threaded) message as a Markdown document. */
    const emitMessage = async function* (message: SlackMessage): AsyncGenerator<ConnectorDeltaEvent> {
      const externalId = `${channel.id}:${message.ts}`;
      if (!keepsMessage(message, includeBots)) {
        if (cursor.itemHashes[externalId] !== undefined) {
          delete cursor.itemHashes[externalId];
          yield {
            kind: "delete",
            externalId,
            sourceUri: messageSourceUri(channel.id, message.ts),
          };
        }
        return;
      }
      active.add(externalId);
      const markdown = renderMessageDocument({ channel, message, users });
      const contentHash = slackContentHash(channel.id, message.ts, markdown);
      if (cursor.itemHashes[externalId] === contentHash) return;
      const speaker =
        message.user === undefined ? "Unknown" : (users.get(message.user) ?? message.user);
      const doc: ConnectorDocument = {
        externalId,
        sourceUri: messageSourceUri(channel.id, message.ts),
        title: `${channelLabel(channel)} — ${speaker}: ${snippet(decodeSlackText(message.text, users))}`,
        content: markdown,
        contentHash,
        metadata: {
          channelId: channel.id,
          channelName: channel.name || null,
          channelPrivate: channel.isPrivate,
          ts: message.ts,
          threadTs: null,
          isThread: false,
          replyCount: 0,
          speaker,
          speakerId: message.user ?? null,
          subtype: message.subtype ?? null,
        },
      };
      const validAt = validAtFromTs(message.ts);
      if (validAt !== undefined) doc.validAt = validAt;
      yield { kind: "upsert", doc };
      cursor.itemHashes[externalId] = contentHash;
    };

    let historyCursor: string | undefined;
    /**
     * True when this channel's pass stopped before exhausting the window (cap
     * hit, page ceiling, or a repeated cursor). A truncated pass cannot claim a
     * message is absent upstream, so the absence sweep is skipped: a real
     * deletion retracts on the next untruncated sync instead of a live message
     * being falsely wiped.
     */
    let truncated = false;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      if (signal.aborted) throw aborted();
      const result = await callSlack(
        context,
        baseUrl,
        token,
        "conversations.history",
        {
          channel: channel.id,
          limit: "200",
          // `inclusive` re-reads the message at the exact `oldest` boundary. It
          // is the newest message of the previous run, so without it a deletion
          // of that message would be invisible until a full pass.
          ...(oldest === undefined ? {} : { oldest, inclusive: "true" }),
          ...(historyCursor === undefined ? {} : { cursor: historyCursor }),
        },
        { signal, secrets: secretValues },
      );
      if (result.status === 401) {
        throw slackFailure("conversations.history", result, secretValues);
      }
      if (!result.ok) {
        if (CHANNEL_GONE_CODES.has(result.errorCode ?? "")) {
          channelGone = true;
          break;
        }
        throw slackFailure("conversations.history", result, secretValues);
      }

      for (const raw of asArray(result.body?.messages)) {
        if (signal.aborted) throw aborted();
        if (processed >= maxMessages) break;
        const message = toSlackMessage(raw);
        if (message === undefined) continue;
        processed += 1;

        if (isTombstone(message)) {
          // Slack reports a deleted message as `message_deleted` with the id of
          // the message that vanished.
          const deletedTs = message.deletedTs ?? message.ts;
          const externalId = `${channel.id}:${deletedTs}`;
          if (cursor.itemHashes[externalId] !== undefined) {
            delete cursor.itemHashes[externalId];
            yield {
              kind: "delete",
              externalId,
              sourceUri: messageSourceUri(channel.id, deletedTs),
            };
          }
          const roots = nextThreads.get(channel.id);
          if (roots !== undefined) {
            forgetRoot(deletedTs);
          }
          highest = laterTs(highest, message.ts);
          continue;
        }

        // A reply surfaced by history (proxies, `latest_reply` tricks): the
        // document belongs to its thread root, so refresh the whole thread.
        const rootTs =
          message.threadTs !== undefined && message.threadTs !== message.ts
            ? message.threadTs
            : message.ts;
        if (rootTs !== message.ts) {
          if (!refreshedRoots.has(rootTs) && processed < maxMessages) {
            yield* emitThread(rootTs);
          }
          highest = laterTs(highest, message.ts);
          continue;
        }

        if (message.replyCount > 0 || message.threadTs === message.ts) {
          yield* emitThread(message.ts);
        } else {
          yield* emitMessage(message);
        }
        highest = laterTs(highest, message.ts);
      }

      // The cap was reached: stop here, do not burn further page requests.
      if (processed >= maxMessages) {
        truncated = true;
        break;
      }

      const more = result.body?.has_more === true;
      const next = nextCursor(result.body);
      if (!more || next === undefined) break;
      // A repeated cursor would spin forever against a misbehaving upstream.
      if (next === historyCursor) {
        truncated = true;
        break;
      }
      if (page + 1 >= MAX_PAGES) {
        truncated = true;
        break;
      }
      historyCursor = next;
    }

    if (channelGone) {
      yield* retractChannel(channel.id);
      continue;
    }

    // Threads remembered from earlier runs are re-read so a reply on an old
    // thread still lands. `conversations.history?oldest=` cannot see them.
    const trackedRoots = (nextThreads.get(channel.id) ?? [])
      .filter((rootTs) => !refreshedRoots.has(rootTs))
      .sort(descendingTs)
      .slice(0, MAX_THREAD_REFRESH_PER_CHANNEL);
    for (const rootTs of trackedRoots) {
      if (signal.aborted) throw aborted();
      if (processed >= maxMessages) break;
      yield* emitThread(rootTs);
    }

    // In-window reconciliation: a tracked message that should have appeared in
    // this pass and did not was deleted upstream. Messages older than `oldest`
    // are never treated as deleted — they simply predate the window. A truncated
    // pass proves nothing about absence, so it never retracts.
    if (truncated) partialEnumeration = true;
    if (!truncated) {
      for (const externalId of trackedIdsFor(cursor, channel.id)) {
        if (signal.aborted) throw aborted();
        if (active.has(externalId)) continue;
        const ts = tsOf(externalId);
        if (oldest !== undefined && tsValue(ts) < tsValue(oldest)) continue;
        delete cursor.itemHashes[externalId];
        yield {
          kind: "delete",
          externalId,
          sourceUri: messageSourceUri(channel.id, ts),
        };
      }
    }

    if (highest !== undefined) nextChannels.set(channel.id, highest);
    else nextChannels.delete(channel.id);
  }

  if (partialEnumeration) {
    yield {
      kind: "sweep",
      sweepStatus: "partial",
      truncated: true,
      enumerationComplete: false,
      partialSweep: true,
      uncertaintyReason: discovery.complete === false
        ? "channel_discovery_incomplete"
        : "max_messages",
    };
  }
  cursor.cursor = encodeCursorEnvelope(nextChannels, nextThreads);
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * Build the Slack connector.
 *
 * `fetchImpl` and `timeoutMs` are injectable so hermetic tests can point the
 * connector at a local mock server and keep timeouts short.
 */
export function createSlackPlugin(
  options: { fetchImpl?: typeof fetch; baseUrl?: string; timeoutMs?: number } = {},
): ConnectorPlugin<SlackConfig> {
  const fetchImpl: FetchImpl =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const context: RequestContext = { fetchImpl, timeoutMs };
  const defaultBaseUrl =
    typeof options.baseUrl === "string" && options.baseUrl.trim().length > 0
      ? options.baseUrl.trim()
      : DEFAULT_SLACK_BASE_URL;

  return {
    id: "slack",
    label: "Slack",
    description:
      "Sync Slack channel history and reconstruct threads, so past conversations become searchable context.",
    configSchema: CONFIG_SCHEMA,
    validateConfig(config: SlackConfig): void {
      validateSlackConfig(config);
    },
    async verify(
      config: SlackConfig,
      secrets: Record<string, string>,
    ): Promise<ConnectorVerifyResult> {
      let baseUrl: string;
      try {
        validateSlackConfig(config);
        baseUrl = config.baseUrl === undefined ? normalizeSlackBaseUrl(defaultBaseUrl) : resolveBaseUrl(config);
      } catch (error) {
        return { ok: false, message: stripCode(errorMessage(error)) };
      }
      const secretValues = secrets ?? {};
      let token: string;
      try {
        token = resolveToken(secretValues);
      } catch (error) {
        return {
          ok: false,
          message: scrubConnectorSecrets(stripCode(errorMessage(error)), secretValues),
        };
      }
      try {
        const result = await callSlack(context, baseUrl, token, "auth.test", {}, {
          secrets: secretValues,
        });
        if (result.ok) {
          const team = stringValue(result.body?.team).trim() || "unknown workspace";
          const user = stringValue(result.body?.user).trim() || "unknown user";
          return {
            ok: true,
            statusCode: 200,
            message: `Connected to Slack (${team} as ${user})`,
          };
        }
        return {
          ok: false,
          statusCode: result.status,
          message: scrubConnectorSecrets(
            statusMessage(result.status, result.errorCode),
            secretValues,
          ),
        };
      } catch (error) {
        return {
          ok: false,
          message: scrubConnectorSecrets(stripCode(errorMessage(error)), secretValues),
        };
      }
    },
    fetchDelta(
      config: SlackConfig,
      secrets: Record<string, string>,
      cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      validateSlackConfig(config);
      return fetchSlackDelta(context, config, secrets ?? {}, cursor, signal);
    },
  };
}

/** Default Slack connector instance, ready to register. */
export const slackPlugin: ConnectorPlugin<SlackConfig> = createSlackPlugin();
