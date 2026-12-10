/**
 * Opt-in, signed push webhooks for Watch deltas and Contested conflicts.
 *
 * A webhook endpoint is a small SQLite row (`webhook_endpoints`) pinned to one
 * scope. It carries a URL (validated through the shared SSRF guard), the event
 * types the receiver subscribes to, and an optional HMAC signing secret that is
 * encrypted at rest with AES-256-GCM. `WebhookRecord` never exposes the
 * plaintext secret or its ciphertext: only `hasSecret` leaves the building.
 *
 * Deliveries are `POST <url>` with a deterministic JSON body and these headers:
 *   `Content-Type: application/json`
 *   `X-Cortex-Event: <watch.delta|conflict.detected|sync.completed|sync.failed>`
 *   `X-Cortex-Delivery: <unique delivery id>`
 *   `X-Cortex-Signature-256: t=<unix seconds>,v1=<hmac-sha256 hex>` (secret only)
 *
 * The signature is `HMAC-SHA256(secret, "<t>.<rawBody>")`. Receivers verify it
 * with `verifyWebhookSignature`, which parses the header, enforces a freshness
 * window and compares the MAC with `timingSafeEqual`.
 *
 * Delivery is bounded: 5xx, 429/408 and network/timeout failures are retried up
 * to `maxRetries` times; any other 4xx is a permanent failure. Every completed
 * delivery updates `last_delivered_at`, `last_status`, `last_error` (scrubbed of
 * the secret) and `consecutive_failures`.
 *
 * Dependency-free: `node:crypto` plus `fetch`, no npm package, no new env var.
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { CortexError, type DatabaseHandle } from "@mocaos/cortex-core";

import { scrubGitToken, validateForgeBaseUrl } from "./git-providers/index.ts";
import { decryptRepoToken, encryptRepoToken, type EncryptedRepoToken } from "./github-sync.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The event families a Watch/Contested feed can push. */
export type WebhookEventType =
  | "watch.delta"
  | "conflict.detected"
  | "sync.completed"
  | "sync.failed";

/** Every supported event type, in a stable order. */
export const WEBHOOK_EVENT_TYPES: readonly WebhookEventType[] = [
  "watch.delta",
  "conflict.detected",
  "sync.completed",
  "sync.failed",
] as const;

/** Default freshness window for {@link verifyWebhookSignature}, in seconds. */
export const DEFAULT_WEBHOOK_TOLERANCE_SEC = 300;

/** Default per-attempt request deadline for a delivery. */
export const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;

/** Default retries *after* the first attempt (so up to 3 attempts). */
export const DEFAULT_WEBHOOK_MAX_RETRIES = 2;

/** Default pause between delivery attempts. */
export const DEFAULT_WEBHOOK_RETRY_DELAY_MS = 500;

/**
 * A configured endpoint as seen by callers. The plaintext secret and its
 * ciphertext columns are deliberately absent; only `hasSecret` leaks the fact
 * that a signing secret exists.
 */
export interface WebhookRecord {
  id: string;
  scopeId: string;
  name: string;
  url: string;
  events: WebhookEventType[];
  enabled: boolean;
  hasSecret: boolean;
  lastDeliveredAt?: number;
  lastStatus?: "ok" | "error";
  lastError?: string;
  consecutiveFailures: number;
  createdAt: number;
}

export interface CreateWebhookInput {
  scopeId: string;
  url: string;
  name?: string;
  /** Subscribed event types; defaults to every supported type. */
  events?: readonly WebhookEventType[];
  /** Optional HMAC signing secret (encrypted at rest). */
  secret?: string;
  /** Defaults to `true`; a disabled endpoint never receives a delivery. */
  enabled?: boolean;
  /**
   * When `true`, loopback/RFC1918/link-local URLs are accepted. Defaults to the
   * store option, which itself defaults to `false` (webhooks are SSRF-guarded
   * unless an operator explicitly opts into LAN testing).
   */
  allowPrivate?: boolean;
}

export interface UpdateWebhookInput {
  name?: string;
  url?: string;
  events?: readonly WebhookEventType[];
  /** `null` clears the stored secret; `undefined` leaves it untouched. */
  secret?: string | null;
  enabled?: boolean;
  allowPrivate?: boolean;
}

export interface WebhookStoreOptions {
  now?: () => number;
  /** Store-wide default for `allowPrivate` (defaults to `false`). */
  allowPrivate?: boolean;
}

/** An event handed to {@link deliverWebhookEvent}. */
export interface WebhookEvent {
  type: WebhookEventType;
  scopeId: string;
  /** Optional stable event id, echoed into the payload. */
  id?: string;
  /** Payload timestamp (ms); defaults to delivery time. */
  createdAt?: number;
  /** Arbitrary event body (the Watch delta / Contested conflict detail). */
  data?: Record<string, unknown>;
}

export interface DeliverWebhookOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Retries after the first attempt. Defaults to 2 (up to 3 attempts). */
  maxRetries?: number;
  /** Pause between attempts, in milliseconds. Defaults to 500. */
  retryDelayMs?: number;
}

/** Outcome of delivering one event to one endpoint (after any retries). */
export interface WebhookDeliveryResult {
  webhookId: string;
  deliveryId: string;
  ok: boolean;
  attempts: number;
  statusCode?: number;
  error?: string;
  durationMs: number;
}

/** Outcome of {@link deliverWebhookEvent}. */
export interface WebhookDeliverySummary {
  eventType: WebhookEventType;
  scopeId: string;
  deliveries: WebhookDeliveryResult[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

function isWebhookEventType(value: unknown): value is WebhookEventType {
  return (
    value === "watch.delta" ||
    value === "conflict.detected" ||
    value === "sync.completed" ||
    value === "sync.failed"
  );
}

function validateEvents(events: readonly WebhookEventType[] | undefined): WebhookEventType[] {
  if (events === undefined) return [...WEBHOOK_EVENT_TYPES];
  if (!Array.isArray(events)) throw invalid("events must be an array of webhook event types");
  const out: WebhookEventType[] = [];
  for (const event of events) {
    if (!isWebhookEventType(event)) {
      throw invalid(`unsupported webhook event type: ${String(event)}`);
    }
    if (!out.includes(event)) out.push(event);
  }
  if (out.length === 0) throw invalid("events must contain at least one supported event type");
  return out;
}

function parseStoredEvents(json: string): WebhookEventType[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [...WEBHOOK_EVENT_TYPES];
    const out: WebhookEventType[] = [];
    for (const value of parsed) {
      if (isWebhookEventType(value) && !out.includes(value)) out.push(value);
    }
    return out;
  } catch {
    return [...WEBHOOK_EVENT_TYPES];
  }
}

/**
 * Validate a webhook URL through the shared SSRF guard.
 *
 * `allowPrivate` is opt-in: the default rejects loopback/RFC1918/link-local so a
 * stored endpoint cannot be pointed at an internal service unless an operator
 * explicitly enables LAN testing. Only `http(s)` survives the guard, and URLs
 * that embed `user:pass@` credentials are rejected outright.
 */
function validateWebhookUrl(raw: unknown, allowPrivate: boolean | undefined): string {
  const value = String(raw ?? "").trim();
  if (value.length === 0) throw invalid("url is required");
  if (value !== String(raw ?? "")) {
    throw invalid("url must not contain leading or trailing whitespace");
  }
  if (value.length > 2048) throw invalid("url is too long");

  let parsed: URL;
  try {
    parsed = validateForgeBaseUrl(value, allowPrivate === true);
  } catch (error) {
    throw invalid(error instanceof Error ? error.message : "url is invalid");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw invalid("url must not embed credentials");
  }
  if (allowPrivate !== true && isBlockedWebhookHost(parsed.hostname)) {
    throw invalid("url points at a private, CGNAT or cloud-metadata host");
  }
  return value;
}

function validateName(raw: unknown, fallbackUrl: string): string {
  if (raw === undefined || raw === null) {
    const host = new URL(fallbackUrl).host;
    return host.length > 0 ? host : "webhook";
  }
  if (typeof raw !== "string") throw invalid("name must be a string");
  const name = raw.trim();
  if (name.length === 0) throw invalid("name must not be empty");
  if (name.length > 120) throw invalid("name is too long");
  return name;
}

function truncate(value: string, max = 300): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** True for the RFC 6598 carrier-grade NAT block 100.64.0.0/10. */
function isCgnatIpv4(host: string): boolean {
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (octets.some((octet) => octet > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  return a === 100 && b >= 64 && b <= 127;
}

/**
 * Hosts the shared forge guard does not cover but a webhook receiver must never
 * be pointed at: cloud metadata endpoints and the CGNAT block. Only applied when
 * `allowPrivate` is off (the default); an operator who opts into LAN testing
 * takes responsibility for those hosts.
 */
function isBlockedWebhookHost(hostname: string): boolean {
  const host = hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  if (host === "metadata.google.internal" || host === "metadata") return true;
  return isCgnatIpv4(host);
}

function describeFetchFailure(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const causeMessage = cause instanceof Error ? `: ${cause.message}` : "";
    return `${error.message}${causeMessage}`;
  }
  return String(error);
}

/** Remove every representation of the signing secret from a log line. */
function scrubSecret(text: string, secret: string | undefined): string {
  if (typeof secret !== "string" || secret.length === 0) return String(text ?? "");
  return scrubGitToken(String(text ?? ""), secret);
}

function sleep(ms: number): Promise<void> {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const numeric = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, numeric));
}

// ---------------------------------------------------------------------------
// HMAC-SHA256 signature
// ---------------------------------------------------------------------------

function hmacHex(secret: string, message: string): string {
  return createHmac("sha256", secret).update(message, "utf8").digest("hex");
}

/**
 * Build the `X-Cortex-Signature-256` header value for `rawBody`.
 *
 * The MAC covers `"<timestampSec>.<rawBody>"` (Stripe-style), so a replayed
 * body from a different time cannot be passed off as fresh. The returned value
 * is `t=<unix seconds>,v1=<hex digest>`.
 */
export function signWebhookPayload(
  rawBody: string,
  secret: string,
  timestampSec: number,
): string {
  if (typeof secret !== "string" || secret.length === 0) {
    throw invalid("secret is required to sign a webhook payload");
  }
  const ts = Number.isFinite(timestampSec)
    ? Math.floor(timestampSec)
    : Math.floor(Date.now() / 1000);
  const hex = hmacHex(secret, `${ts}.${String(rawBody ?? "")}`);
  return `t=${ts},v1=${hex}`;
}

interface ParsedSignature {
  timestamp: number;
  hex: string;
}

function parseSignatureHeader(headerValue: string): ParsedSignature | null {
  let timestamp: number | null = null;
  let hex: string | null = null;
  for (const part of String(headerValue ?? "").split(",")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("t=")) {
      const raw = trimmed.slice(2).trim();
      if (!/^\d+$/.test(raw)) return null;
      timestamp = Number(raw);
    } else if (trimmed.startsWith("v1=")) {
      const raw = trimmed.slice(3).trim();
      if (!/^[0-9a-f]{64}$/i.test(raw)) return null;
      hex = raw.toLowerCase();
    }
  }
  if (timestamp === null || hex === null || !Number.isFinite(timestamp)) return null;
  return { timestamp, hex };
}

/**
 * Verify a `t=<ts>,v1=<hex>` header against `rawBody`.
 *
 * Fails closed on a malformed header, an empty secret, a timestamp outside the
 * freshness window (`toleranceSec`, default 300s) or a MAC mismatch. The final
 * comparison uses `timingSafeEqual` so a receiver cannot be timing-probed.
 */
export function verifyWebhookSignature(
  rawBody: string,
  secret: string,
  headerValue: string,
  toleranceSec: number = DEFAULT_WEBHOOK_TOLERANCE_SEC,
): boolean {
  if (typeof secret !== "string" || secret.length === 0) return false;
  const parsed = parseSignatureHeader(headerValue);
  if (!parsed) return false;

  const tolerance = Number.isFinite(toleranceSec) && toleranceSec >= 0
    ? toleranceSec
    : DEFAULT_WEBHOOK_TOLERANCE_SEC;
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - parsed.timestamp) > tolerance) return false;

  const expected = Buffer.from(hmacHex(secret, `${parsed.timestamp}.${String(rawBody ?? "")}`), "hex");
  const provided = Buffer.from(parsed.hex, "hex");
  if (expected.length === 0 || expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

interface WebhookRow {
  id: string;
  scope_id: string;
  name: string;
  url: string;
  events_json: string;
  secret_ciphertext: string | null;
  secret_iv: string | null;
  secret_tag: string | null;
  enabled: number | null;
  last_delivered_at: number | null;
  last_status: string | null;
  last_error: string | null;
  consecutive_failures: number | null;
  created_at: number;
}

const WEBHOOKS_SCHEMA = `
CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  events_json TEXT NOT NULL,
  secret_ciphertext TEXT,
  secret_iv TEXT,
  secret_tag TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_delivered_at INTEGER,
  last_status TEXT,
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_scope ON webhook_endpoints(scope_id, created_at);
`;

function statusOf(value: string | null): "ok" | "error" | undefined {
  return value === "ok" || value === "error" ? value : undefined;
}

function toRecord(row: WebhookRow): WebhookRecord {
  const record: WebhookRecord = {
    id: row.id,
    scopeId: row.scope_id,
    name: row.name,
    url: row.url,
    events: parseStoredEvents(row.events_json),
    enabled: Number(row.enabled ?? 0) === 1,
    hasSecret:
      typeof row.secret_ciphertext === "string" && row.secret_ciphertext.length > 0,
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    createdAt: row.created_at,
  };
  if (typeof row.last_delivered_at === "number") record.lastDeliveredAt = row.last_delivered_at;
  const status = statusOf(row.last_status);
  if (status !== undefined) record.lastStatus = status;
  if (typeof row.last_error === "string" && row.last_error.length > 0) record.lastError = row.last_error;
  return record;
}

/**
 * CRUD + credential handling for `webhook_endpoints`.
 *
 * The store never returns the plaintext secret or its ciphertext. Delivery code
 * asks for a secret explicitly through `decryptSecretFor()` so the plaintext's
 * lifetime stays inside one call.
 */
export class WebhookStore {
  private readonly db: DatabaseHandle;
  private readonly masterKey: Buffer;
  private readonly nowFn: () => number;
  private readonly defaultAllowPrivate: boolean;

  constructor(
    db: DatabaseHandle,
    masterKey: Buffer,
    options: WebhookStoreOptions = {},
  ) {
    this.db = db;
    this.masterKey = masterKey;
    this.nowFn = options.now ?? (() => Date.now());
    this.defaultAllowPrivate = options.allowPrivate === true;
    this.db.exec(WEBHOOKS_SCHEMA);
  }

  list(scopeId?: string): WebhookRecord[] {
    if (typeof scopeId === "string" && scopeId.length > 0) {
      return this.db
        .prepare(
          "SELECT * FROM webhook_endpoints WHERE scope_id = ? ORDER BY created_at, id",
        )
        .all<WebhookRow>(scopeId)
        .map(toRecord);
    }
    return this.db
      .prepare("SELECT * FROM webhook_endpoints ORDER BY created_at, id")
      .all<WebhookRow>()
      .map(toRecord);
  }

  get(id: string): WebhookRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM webhook_endpoints WHERE id = ?")
      .get<WebhookRow>(id);
    return row ? toRecord(row) : undefined;
  }

  create(input: CreateWebhookInput): WebhookRecord {
    if (typeof input.scopeId !== "string" || input.scopeId.length === 0) {
      throw invalid("scopeId is required");
    }
    const allowPrivate = input.allowPrivate ?? this.defaultAllowPrivate;
    const url = validateWebhookUrl(input.url, allowPrivate);
    const events = validateEvents(input.events);
    const name = validateName(input.name, url);
    const enabled = input.enabled !== false;
    const id = `whk_${randomUUID().replace(/-/g, "")}`;
    const createdAt = this.nowFn();

    let encrypted: EncryptedRepoToken | undefined;
    if (typeof input.secret === "string" && input.secret.length > 0) {
      encrypted = encryptRepoToken(input.secret, this.masterKey);
    }

    this.db
      .prepare(
        `INSERT INTO webhook_endpoints
         (id, scope_id, name, url, events_json,
          secret_ciphertext, secret_iv, secret_tag,
          enabled, last_delivered_at, last_status, last_error,
          consecutive_failures, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?)`,
      )
      .run(
        id,
        input.scopeId,
        name,
        url,
        JSON.stringify(events),
        encrypted?.ciphertext ?? null,
        encrypted?.iv ?? null,
        encrypted?.tag ?? null,
        enabled ? 1 : 0,
        createdAt,
      );

    return this.get(id) as WebhookRecord;
  }

  update(id: string, patch: UpdateWebhookInput): WebhookRecord | undefined {
    const existing = this.get(id);
    if (!existing) return undefined;

    const allowPrivate = patch.allowPrivate ?? this.defaultAllowPrivate;
    const sets: string[] = [];
    const params: Array<string | number | null> = [];

    if (patch.name !== undefined) {
      sets.push("name = ?");
      params.push(validateName(patch.name, existing.url));
    }
    if (patch.url !== undefined) {
      const url = validateWebhookUrl(patch.url, allowPrivate);
      sets.push("url = ?");
      params.push(url);
    }
    if (patch.events !== undefined) {
      sets.push("events_json = ?");
      params.push(JSON.stringify(validateEvents(patch.events)));
    }
    if (patch.enabled !== undefined) {
      sets.push("enabled = ?");
      params.push(patch.enabled ? 1 : 0);
    }
    if (patch.secret !== undefined) {
      if (patch.secret === null || patch.secret.length === 0) {
        sets.push("secret_ciphertext = NULL", "secret_iv = NULL", "secret_tag = NULL");
      } else {
        const encrypted = encryptRepoToken(patch.secret, this.masterKey);
        sets.push("secret_ciphertext = ?", "secret_iv = ?", "secret_tag = ?");
        params.push(encrypted.ciphertext, encrypted.iv, encrypted.tag);
      }
    }

    if (sets.length === 0) return existing;
    params.push(id);
    this.db
      .prepare(`UPDATE webhook_endpoints SET ${sets.join(", ")} WHERE id = ?`)
      .run(...params);
    return this.get(id);
  }

  delete(id: string): boolean {
    const result = this.db.prepare("DELETE FROM webhook_endpoints WHERE id = ?").run(id);
    return Number(result.changes) > 0;
  }

  /** Internal helper for delivery: decrypt the signing secret, if any. */
  decryptSecretFor(id: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT secret_ciphertext, secret_iv, secret_tag FROM webhook_endpoints WHERE id = ?",
      )
      .get<Pick<WebhookRow, "secret_ciphertext" | "secret_iv" | "secret_tag">>(id);
    if (!row) return undefined;
    if (
      typeof row.secret_ciphertext !== "string" ||
      typeof row.secret_iv !== "string" ||
      typeof row.secret_tag !== "string"
    ) {
      return undefined;
    }
    return decryptRepoToken(row.secret_ciphertext, row.secret_iv, row.secret_tag, this.masterKey);
  }

  /**
   * Record the outcome of one delivery (after any retries). A success resets the
   * failure streak; a failure increments it. `last_delivered_at` marks the last
   * completed attempt, success or failure.
   */
  markDelivery(
    id: string,
    outcome: { ok: boolean; error?: string | null; deliveredAt?: number },
  ): void {
    const deliveredAt = outcome.deliveredAt ?? this.nowFn();
    if (outcome.ok) {
      this.db
        .prepare(
          `UPDATE webhook_endpoints
           SET last_delivered_at = ?, last_status = 'ok', last_error = NULL, consecutive_failures = 0
           WHERE id = ?`,
        )
        .run(deliveredAt, id);
      return;
    }
    const message = outcome.error ?? "delivery failed";
    this.db
      .prepare(
        `UPDATE webhook_endpoints
         SET last_delivered_at = ?, last_status = 'error', last_error = ?,
             consecutive_failures = consecutive_failures + 1
         WHERE id = ?`,
      )
      .run(deliveredAt, message, id);
  }
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

function buildEventPayload(event: WebhookEvent): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    type: event.type,
    scopeId: event.scopeId,
  };
  if (event.id !== undefined) payload.id = event.id;
  payload.createdAt = event.createdAt ?? Date.now();
  if (event.data !== undefined) payload.data = event.data;
  return payload;
}

function isRetryableStatus(status: number | undefined): boolean {
  if (status === undefined) return true; // network/timeout failure
  return status >= 500 || status === 429 || status === 408;
}

interface AttemptOutcome {
  ok: boolean;
  status?: number;
  error?: string;
}

async function sendOnce(
  fetchImpl: typeof fetch,
  url: string,
  body: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<AttemptOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
      // A receiver must not be able to 302 us onto an internal metadata host.
      redirect: "error",
    });
    if (response.ok) return { ok: true, status: response.status };
    let detail = "";
    try {
      detail = truncate(await response.text());
    } catch {
      detail = "";
    }
    return {
      ok: false,
      status: response.status,
      error: `HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
    };
  } catch (error) {
    const message = controller.signal.aborted
      ? `request timed out after ${timeoutMs} ms`
      : describeFetchFailure(error);
    return { ok: false, error: message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Deliver one event to every enabled endpoint in `event.scopeId` that
 * subscribes to `event.type`.
 *
 * Each endpoint gets `maxRetries` bounded retries on 5xx / 429 / 408 / network
 * failures; any other 4xx is permanent. Endpoints that match are always marked
 * with the final outcome, and secrets are scrubbed from stored errors.
 */
export async function deliverWebhookEvent(
  store: WebhookStore,
  event: WebhookEvent,
  options: DeliverWebhookOptions = {},
): Promise<WebhookDeliverySummary> {
  if (!isWebhookEventType(event.type)) {
    throw invalid(`unsupported webhook event type: ${String(event.type)}`);
  }
  if (typeof event.scopeId !== "string" || event.scopeId.length === 0) {
    throw invalid("scopeId is required");
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw invalid("no fetch implementation available for webhook delivery");
  }
  const timeoutMs = clampNumber(options.timeoutMs, DEFAULT_WEBHOOK_TIMEOUT_MS, 100, 60_000);
  const maxRetries = Math.floor(clampNumber(options.maxRetries, DEFAULT_WEBHOOK_MAX_RETRIES, 0, 5));
  const retryDelayMs = clampNumber(options.retryDelayMs, DEFAULT_WEBHOOK_RETRY_DELAY_MS, 0, 30_000);
  const maxAttempts = maxRetries + 1;

  const rawBody = JSON.stringify(buildEventPayload(event));
  const endpoints = store
    .list(event.scopeId)
    .filter((endpoint) => endpoint.enabled && endpoint.events.includes(event.type));

  const deliveries: WebhookDeliveryResult[] = [];
  for (const endpoint of endpoints) {
    const deliveryId = `whd_${randomUUID().replace(/-/g, "")}`;
    let secret: string | undefined;

    // Fail closed: an endpoint that claims a secret MUST deliver signed. If the
    // key is wrong or the ciphertext is corrupt, never downgrade to an unsigned
    // request — record the failure and move on.
    if (endpoint.hasSecret) {
      try {
        secret = store.decryptSecretFor(endpoint.id);
      } catch {
        secret = undefined;
      }
      if (typeof secret !== "string" || secret.length === 0) {
        const error = "signing secret could not be decrypted; delivery skipped";
        store.markDelivery(endpoint.id, {
          ok: false,
          error,
          deliveredAt: Date.now(),
        });
        deliveries.push({
          webhookId: endpoint.id,
          deliveryId,
          ok: false,
          attempts: 0,
          error,
          durationMs: 0,
        });
        continue;
      }
    }

    const startedAt = Date.now();
    let attempts = 0;
    let outcome: AttemptOutcome = { ok: false, error: "not attempted" };

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attempts = attempt;
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-cortex-event": event.type,
        "x-cortex-delivery": deliveryId,
      };
      if (secret) {
        headers["x-cortex-signature-256"] = signWebhookPayload(
          rawBody,
          secret,
          Math.floor(Date.now() / 1000),
        );
      }
      outcome = await sendOnce(fetchImpl, endpoint.url, rawBody, headers, timeoutMs);
      if (outcome.ok) break;
      const canRetry = attempt < maxAttempts && isRetryableStatus(outcome.status);
      if (!canRetry) break;
      await sleep(retryDelayMs);
    }

    const scrubbedError = outcome.error
      ? scrubSecret(outcome.error, secret)
      : undefined;
    store.markDelivery(endpoint.id, {
      ok: outcome.ok,
      ...(scrubbedError !== undefined ? { error: scrubbedError } : {}),
      deliveredAt: Date.now(),
    });

    const result: WebhookDeliveryResult = {
      webhookId: endpoint.id,
      deliveryId,
      ok: outcome.ok,
      attempts,
      durationMs: Date.now() - startedAt,
    };
    if (outcome.status !== undefined) result.statusCode = outcome.status;
    if (scrubbedError !== undefined) result.error = scrubbedError;
    deliveries.push(result);
  }

  return {
    eventType: event.type,
    scopeId: event.scopeId,
    deliveries,
  };
}
