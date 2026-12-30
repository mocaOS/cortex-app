/**
 * `S3ObjectSyncTransport` — replica replication over any S3-compatible bucket
 * (AWS S3, Cloudflare R2, MinIO, Backblaze B2, …) using **only `node:crypto`**.
 *
 * There is no AWS SDK dependency: requests are signed with hand-rolled
 * **AWS Signature Version 4** (`AWS4-HMAC-SHA256`). The signing helper is
 * exported so the canonical-request algorithm can be asserted directly against
 * the published AWS test vector.
 *
 * Bucket layout:
 * ```
 * <prefix>/<scope>/<replica>/<seq>.json      canonical signed bundle
 * <prefix>/<scope>/<replica>/latest.json     monotonic sequence pointer
 * <prefix>/<scope>/receipts/<receipt>.json   signed DeletionReceipts
 * ```
 *
 * With `encryption` configured (doc 11 §5.1–§5.2) the bucket holds only
 * `cortex/sync-segment@1` envelopes under hashed names:
 * ```
 * <prefix>/v1/scopes/<scopeHash>/heads/<authorHash>.json
 * <prefix>/v1/scopes/<scopeHash>/tombstones/<authorHash>/<seqTo>.seg
 * <prefix>/v1/scopes/<scopeHash>/authors/<authorHash>/<seqTo>.seg
 * <prefix>/v1/scopes/<scopeHash>/receipts/<replicaHash>/<receiptId>.json
 * ```
 * No plaintext scope id, scope name, title or evidence body is stored in a key
 * or a body; the bucket operator sees opaque blobs plus two sha256 hashes.
 */

import { createHash, createHmac } from "node:crypto";

import {
  canonicalize,
  CortexError,
  sha256Hex,
  type SyncBundle,
} from "@mocaos/cortex-core";

import { EncryptedSegmentExchange } from "./encrypted-store.ts";
import { syncScopeHash, type SyncEncryptionOptions, type SyncSegmentEnvelope } from "./segment.ts";
import {
  bundleContentHash,
  bundleWatermark,
  coerceSyncBundle,
  type DeletionReceipt,
  type PeerBundle,
  type SyncPushOptions,
  type SyncPushOutcome,
  type SyncPullAck,
  type SyncPullOptions,
  type SyncPullOutcome,
  type SyncTransport,
} from "./types.ts";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface SigV4Input {
  method: string;
  url: string | URL;
  credentials: AwsCredentials;
  /** Region for the credential scope (`us-east-1` for AWS, `auto` for R2). */
  region: string;
  /** Defaults to `s3`. */
  service?: string;
  /** Extra headers to include in the signature (host is added automatically). */
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  now?: Date;
}

export interface SigV4Result {
  /** Headers to send, including `authorization`, `x-amz-date`, host. */
  headers: Record<string, string>;
  authorization: string;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  amzDate: string;
  scope: string;
}

/** `YYYYMMDDTHHMMSSZ` — the only timestamp format SigV4 accepts. */
export function formatAmzDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** RFC 3986 encoding for canonical URI/query components (AWS strictness). */
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function canonicalPath(pathname: string): string {
  const decoded = (() => {
    try {
      return decodeURIComponent(pathname);
    } catch {
      return pathname;
    }
  })();
  const segments = decoded.split("/").map((segment) => encodeRfc3986(segment));
  const path = segments.join("/");
  return path.startsWith("/") ? path : `/${path}`;
}

function canonicalQuery(search: string): string {
  const params = new URLSearchParams(search);
  const pairs: Array<[string, string]> = [];
  for (const [key, value] of params) {
    pairs.push([encodeRfc3986(key), encodeRfc3986(value)]);
  }
  pairs.sort(([aKey, aValue], [bKey, bValue]) =>
    aKey === bKey ? (aValue < bValue ? -1 : aValue > bValue ? 1 : 0) : aKey < bKey ? -1 : 1,
  );
  return pairs.map(([key, value]) => `${key}=${value}`).join("&");
}

function normalizeHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/**
 * Sign a single HTTP request with AWS Signature Version 4.
 *
 * Canonical request, in the exact order AWS hashes it:
 * method, canonical URI, canonical query, canonical headers, signed-header
 * list, payload hash. `host` and every `x-amz-*` header always participate;
 * caller-supplied headers (content-type, range, …) do too.
 */
export function signAwsV4Request(input: SigV4Input): SigV4Result {
  const url = typeof input.url === "string" ? new URL(input.url) : input.url;
  const method = input.method.toUpperCase();
  const service = input.service ?? "s3";
  const now = input.now ?? new Date();
  const amzDate = formatAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${input.region}/${service}/aws4_request`;

  const lower: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    const key = name.toLowerCase();
    const normalized = normalizeHeaderValue(String(value));
    if (key === "authorization") continue;
    lower[key] = normalized;
  }
  lower["host"] = url.host;
  lower["x-amz-date"] = amzDate;
  const payloadHash = sha256Hex(
    input.body === undefined
      ? ""
      : typeof input.body === "string"
        ? input.body
        : Buffer.from(input.body),
  );
  lower["x-amz-content-sha256"] = payloadHash;
  if (input.credentials.sessionToken) {
    lower["x-amz-security-token"] = input.credentials.sessionToken;
  }

  const signedHeaders = Object.keys(lower).sort();
  const canonicalHeaders = signedHeaders.map((name) => `${name}:${lower[name]}\n`).join("");
  const signedHeaderList = signedHeaders.join(";");
  const canonicalRequest = [
    method,
    canonicalPath(url.pathname),
    canonicalQuery(url.search),
    canonicalHeaders,
    signedHeaderList,
    payloadHash,
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
  ].join("\n");

  const kDate = hmac(`AWS4${input.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaderList}, Signature=${signature}`;

  const headers: Record<string, string> = {
    ...lower,
    authorization,
  };
  return { headers, authorization, canonicalRequest, stringToSign, signature, amzDate, scope };
}

export interface S3ObjectSyncTransportOptions {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Signing region. Use `auto` for Cloudflare R2, a real region for AWS. */
  region?: string;
  /** Custom endpoint for R2/MinIO (`https://…`). Omit for AWS virtual-host URLs. */
  endpoint?: string;
  /** Prefix every object key. Defaults to `cortex-sync`. */
  prefix?: string;
  /** Force `/<bucket>/<key>` URL style; default is true for custom endpoints. */
  pathStyle?: boolean;
  scopeId: string;
  replicaId: string;
  /** Residency region recorded in the pointer. Defaults to the signing region. */
  regionName?: string;
  name?: string;
  sessionToken?: string;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
  /**
   * Opt-in `cortex/sync-segment@1` encryption. When set, object keys use
   * `scopeHash`/`authorHash` and every stored body is a sealed segment, head or
   * receipt — the bucket never sees plaintext scope ids, titles or payloads.
   * Omit for the legacy plaintext layout.
   */
  encryption?: SyncEncryptionOptions;
}

interface S3Pointer {
  version: 1;
  replicaId: string;
  scopeId: string;
  seq: number;
  key: string;
  /** Content hash of the replicated rows: change detection. */
  hash: string;
  region: string;
  updatedAt: number;
}

export class S3ObjectSyncTransport implements SyncTransport {
  readonly kind = "s3" as const;
  readonly scopeId: string;
  readonly replicaId: string;
  readonly region: string;
  readonly name: string;
  readonly supportsReceipts = true;

  private readonly bucket: string;
  private readonly credentials: AwsCredentials;
  private readonly signingRegion: string;
  private readonly endpoint: string;
  private readonly prefix: string;
  private readonly pathStyle: boolean;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly now: () => number;
  private readonly exchange?: EncryptedSegmentExchange;
  private readonly peerState = new Map<string, { seq: number; hash: string }>();
  private readonly seenReceipts = new Set<string>();
  private readonly pendingAcks = new Map<string, () => void>();
  private ackCounter = 0;

  constructor(options: S3ObjectSyncTransportOptions) {
    if (!options.bucket) throw new Error("S3ObjectSyncTransport: bucket is required");
    if (!options.accessKeyId) throw new Error("S3ObjectSyncTransport: accessKeyId is required");
    if (!options.secretAccessKey) throw new Error("S3ObjectSyncTransport: secretAccessKey is required");
    if (!options.scopeId) throw new Error("S3ObjectSyncTransport: scopeId is required");
    if (!options.replicaId) throw new Error("S3ObjectSyncTransport: replicaId is required");
    this.bucket = options.bucket;
    this.credentials = {
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
    };
    this.signingRegion = options.region ?? "us-east-1";
    this.endpoint = (options.endpoint ?? `https://${options.bucket}.s3.${this.signingRegion}.amazonaws.com`).replace(
      /\/+$/,
      "",
    );
    this.prefix = (options.prefix ?? "cortex-sync").replace(/^\/+|\/+$/g, "");
    this.pathStyle = options.pathStyle ?? options.endpoint !== undefined;
    this.scopeId = options.scopeId;
    this.replicaId = options.replicaId;
    this.region = options.regionName ?? this.signingRegion;
    this.name = options.name ?? `s3:${options.bucket}/${this.prefix}`;
    if (options.fetch) {
      this.fetchImpl = options.fetch;
    } else if (typeof globalThis.fetch === "function") {
      this.fetchImpl = globalThis.fetch.bind(globalThis) as FetchLike;
    } else {
      throw new Error("S3ObjectSyncTransport: no global fetch available; inject options.fetch");
    }
    this.sleep =
      options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.maxRetries = Math.max(0, options.maxRetries ?? 3);
    this.initialBackoffMs = Math.max(1, options.initialBackoffMs ?? 50);
    this.maxBackoffMs = Math.max(this.initialBackoffMs, options.maxBackoffMs ?? 2_000);
    this.now = options.now ?? Date.now;
    if (options.encryption) {
      const root = `${this.prefix}/v1/scopes/${syncScopeHash(this.scopeId)}`;
      this.exchange = new EncryptedSegmentExchange({
        scopeId: this.scopeId,
        replicaId: this.replicaId,
        region: this.region,
        encryption: options.encryption,
        now: this.now,
        store: {
          list: async (prefix) => {
            const keys = await this.listKeys(`${root}/${prefix}`);
            return keys.map((key) => key.slice(root.length + 1)).sort();
          },
          read: async (key) => this.getText(`${root}/${key}`),
          write: async (key, body, writeOptions) => {
            const objectKey = `${root}/${key}`;
            if (!writeOptions?.ifNoneMatch) {
              await this.putObject(objectKey, body);
              return;
            }
            // Segments are immutable on the bucket too: `If-None-Match: *`
            // makes the write append-only. 412 means the object already
            // exists: identical bytes are an idempotent retry, different
            // bytes are equivocation (never silently overwrite).
            const response = await this.send("PUT", objectKey, {
              body,
              contentType: "application/json",
              headers: { "if-none-match": "*" },
            });
            if (response.status === 412) {
              const existing = await this.getText(objectKey);
              if (existing === body) return;
              throw new CortexError(
                "equivocation",
                `segment ${objectKey} already exists with different content; refused to overwrite`,
                { key: objectKey },
              );
            }
            if (!response.ok) {
              throw new CortexError(
                "sync.s3_status",
                `PUT s3://${this.bucket}/${objectKey} failed: ${response.status}`,
                { status: response.status },
              );
            }
            await response.arrayBuffer().catch(() => undefined);
          },
        },
      });
    }
  }

  async push(bundle: SyncBundle, _options?: SyncPushOptions): Promise<SyncPushOutcome> {
    if (bundle.scopeId !== this.scopeId) {
      throw new CortexError(
        "sync.scope_mismatch",
        `bundle scope ${bundle.scopeId} does not match transport scope ${this.scopeId}`,
      );
    }
    if (this.exchange) return this.exchange.push(bundle);
    const body = canonicalize(bundle);
    const objectHash = sha256Hex(body);
    const hash = bundleContentHash(bundle);
    const seq = bundleWatermark(bundle);
    const key = `${this.scopePrefix}/${safeKey(this.replicaId)}/${seq}.json`;
    await this.putObject(key, body);

    const pointer: S3Pointer = {
      version: 1,
      replicaId: this.replicaId,
      scopeId: this.scopeId,
      seq,
      key,
      hash,
      region: this.region,
      updatedAt: this.now(),
    };
    await this.putObject(
      `${this.scopePrefix}/${safeKey(this.replicaId)}/latest.json`,
      JSON.stringify(pointer),
    );
    return { seq, hash: objectHash };
  }

  async pull(options?: SyncPullOptions): Promise<SyncPullOutcome> {
    if (this.exchange) return this.exchange.pull(options);
    const staged = options?.staged === true;
    const keys = await this.listKeys(`${this.scopePrefix}/`);
    const bundles: PeerBundle[] = [];
    const pendingPeers: Array<{ replicaId: string; seq: number; hash: string }> = [];
    let watermark = 0;
    for (const key of keys) {
      if (!key.endsWith("/latest.json")) continue;
      if (key.startsWith(`${this.scopePrefix}/${safeKey(this.replicaId)}/`)) continue;
      const pointer = await this.getJson<S3Pointer>(key);
      if (!pointer || pointer.scopeId !== this.scopeId) continue;
      if (pointer.replicaId === this.replicaId) continue;
      watermark = Math.max(watermark, pointer.seq);
      const seen = this.peerState.get(pointer.replicaId);
      if (seen && seen.hash === pointer.hash) continue;
      if (seen && pointer.seq < seen.seq) continue;
      const body = await this.getText(pointer.key);
      if (body === undefined) {
        throw new CortexError(
          "sync.object_missing",
          `peer ${pointer.replicaId} points at missing bundle ${pointer.key}`,
        );
      }
      if (bundleContentHash(coerceSyncBundle(JSON.parse(body) as unknown)) !== pointer.hash) {
        throw new CortexError(
          "sync.object_corrupt",
          `bundle ${pointer.key} from ${pointer.replicaId} failed content addressing`,
        );
      }
      const bundle = coerceSyncBundle(JSON.parse(body) as unknown);
      if (bundle.scopeId !== this.scopeId) {
        throw new CortexError(
          "sync.scope_mismatch",
          `peer ${pointer.replicaId} published scope ${bundle.scopeId}`,
        );
      }
      bundles.push({ peerReplicaId: pointer.replicaId, seq: pointer.seq, bundle });
      pendingPeers.push({ replicaId: pointer.replicaId, seq: pointer.seq, hash: pointer.hash });
    }

    const receipts: DeletionReceipt[] = [];
    const pendingReceiptIds = new Set<string>();
    for (const key of keys) {
      if (!key.includes("/receipts/") || !key.endsWith(".json")) continue;
      const receipt = await this.getJson<DeletionReceipt>(key);
      if (!receipt || typeof receipt.receiptId !== "string") continue;
      if (receipt.scopeId !== this.scopeId) continue;
      if (receipt.replicaId === this.replicaId) continue;
      if (this.seenReceipts.has(receipt.receiptId) || pendingReceiptIds.has(receipt.receiptId)) continue;
      pendingReceiptIds.add(receipt.receiptId);
      receipts.push(receipt);
    }
    if (staged) {
      const bundleAcks = pendingPeers.map((item) => {
        const token = `s3:${++this.ackCounter}`;
        this.pendingAcks.set(token, () => {
          this.peerState.set(item.replicaId, { seq: item.seq, hash: item.hash });
        });
        return token;
      });
      let receiptsAck: string | undefined;
      if (pendingReceiptIds.size > 0) {
        receiptsAck = `s3:${++this.ackCounter}`;
        this.pendingAcks.set(receiptsAck, () => {
          for (const id of pendingReceiptIds) this.seenReceipts.add(id);
        });
      }
      return {
        bundles,
        receipts,
        watermark,
        ...(bundleAcks.length > 0 ? { bundleAcks } : {}),
        ...(receiptsAck !== undefined ? { receiptsAck } : {}),
      };
    }
    for (const item of pendingPeers) {
      this.peerState.set(item.replicaId, { seq: item.seq, hash: item.hash });
    }
    for (const id of pendingReceiptIds) this.seenReceipts.add(id);
    return { bundles, receipts, watermark };
  }

  acknowledgePull(ack: SyncPullAck | string): void {
    if (this.exchange) {
      this.exchange.acknowledgePull(ack);
      return;
    }
    const tokens = typeof ack === "string"
      ? [ack]
      : [...(ack.bundleAcks ?? []), ...(ack.receiptsAck !== undefined ? [ack.receiptsAck] : [])];
    for (const token of tokens) {
      const action = this.pendingAcks.get(token);
      if (!action) continue;
      this.pendingAcks.delete(token);
      action();
    }
  }

  async publishReceipt(receipt: DeletionReceipt): Promise<boolean> {
    if (receipt.scopeId !== this.scopeId) {
      throw new CortexError(
        "sync.scope_mismatch",
        `receipt scope ${receipt.scopeId} does not match ${this.scopeId}`,
      );
    }
    if (this.exchange) return this.exchange.publishReceipt(receipt);
    const name = `${safeKey(receipt.tombstoneId)}--${safeKey(receipt.replicaId)}--${safeKey(
      receipt.receiptId,
    )}.json`;
    await this.putObject(`${this.scopePrefix}/receipts/${name}`, JSON.stringify(receipt));
    return true;
  }

  /** Segments quarantined for equivocation in encrypted mode (never applied). */
  quarantinedSegments(): SyncSegmentEnvelope[] {
    return this.exchange?.quarantinedSegments() ?? [];
  }

  /** `cortex-sync/<scope>` — the shared prefix for this scope. */
  private get scopePrefix(): string {
    return [this.prefix, safeKey(this.scopeId)].filter((part) => part.length > 0).join("/");
  }

  private objectUrl(key: string, query?: Record<string, string>): URL {
    const url = new URL(
      this.pathStyle
        ? `${this.endpoint}/${this.bucket}/${key}`
        : `${this.endpoint}/${key}`,
    );
    for (const [name, value] of Object.entries(query ?? {})) {
      url.searchParams.set(name, value);
    }
    return url;
  }

  private async send(
    method: string,
    key: string,
    options?: {
      query?: Record<string, string>;
      body?: string;
      contentType?: string;
      headers?: Record<string, string>;
    },
  ): Promise<Response> {
    const url = this.objectUrl(key, options?.query);
    let attempt = 0;
    for (;;) {
      try {
        const signed = signAwsV4Request({
          method,
          url,
          credentials: this.credentials,
          region: this.signingRegion,
          headers: {
            ...(options?.contentType ? { "content-type": options.contentType } : {}),
            ...(options?.headers ?? {}),
          },
          ...(options?.body !== undefined ? { body: options.body } : {}),
        });
        const response = await this.fetchImpl(url, {
          method,
          headers: signed.headers,
          ...(options?.body !== undefined ? { body: options.body } : {}),
        });
        if (!isRetryableStatus(response.status) || attempt >= this.maxRetries) return response;
      } catch (error) {
        if (attempt >= this.maxRetries) {
          throw new CortexError(
            "sync.s3_unreachable",
            `S3 request ${method} ${key} failed after ${attempt + 1} attempt(s): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      await this.sleep(Math.min(this.initialBackoffMs * 2 ** attempt, this.maxBackoffMs));
      attempt += 1;
    }
  }

  private async putObject(key: string, body: string): Promise<void> {
    const response = await this.send("PUT", key, {
      body,
      contentType: "application/json",
    });
    if (!response.ok) {
      throw new CortexError(
        "sync.s3_status",
        `PUT s3://${this.bucket}/${key} failed: ${response.status}`,
        { status: response.status },
      );
    }
    await response.arrayBuffer().catch(() => undefined);
  }

  private async getText(key: string): Promise<string | undefined> {
    const response = await this.send("GET", key);
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new CortexError(
        "sync.s3_status",
        `GET s3://${this.bucket}/${key} failed: ${response.status}`,
        { status: response.status },
      );
    }
    return response.text();
  }

  private async getJson<T>(key: string): Promise<T | undefined> {
    const text = await this.getText(key);
    if (text === undefined) return undefined;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new CortexError("sync.invalid_response", `s3://${this.bucket}/${key} is not JSON`);
    }
  }

  private async listKeys(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    for (let page = 0; page < 1_000; page += 1) {
      const query: Record<string, string> = {
        "list-type": "2",
        prefix,
        "max-keys": "1000",
      };
      if (token) query["continuation-token"] = token;
      const response = await this.send("GET", "", { query });
      if (!response.ok) {
        throw new CortexError(
          "sync.s3_status",
          `LIST s3://${this.bucket}/${prefix} failed: ${response.status}`,
          { status: response.status },
        );
      }
      const xml = await response.text();
      for (const match of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
        const key = match[1];
        if (typeof key === "string") keys.push(decodeXml(key));
      }
      const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
      if (!truncated) break;
      const next = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml);
      if (!next?.[1]) break;
      token = decodeXml(next[1]);
    }
    return keys;
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function decodeXml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function safeKey(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}
