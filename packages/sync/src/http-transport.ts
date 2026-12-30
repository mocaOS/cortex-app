/**
 * `HttpPeerSyncTransport` — bidirectional sync against a running `cortex serve`
 * peer over `/v1/sync/export` and `/v1/sync/import`.
 *
 * Safety properties:
 * - **Pinned peer keys.** When `peerPublicKeyPem` is configured every pulled
 *   bundle must carry an Ed25519 signature that verifies against that key; an
 *   unsigned bundle or a different exporter key throws `sync.peer_key_mismatch`
 *   instead of importing unverified data.
 * - **Exponential backoff.** Network failures, `429` and `5xx` retry up to
 *   `maxRetries` times with `initialBackoffMs * 2^n`, capped at
 *   `maxBackoffMs`. `sleep` and `fetch` are injectable so tests stay hermetic
 *   and fast.
 * - **Auth.** `Bearer` and/or `X-API-Key` headers, matching `cortex serve`.
 */

import {
  canonicalize,
  CortexError,
  keyIdForPublicKey,
  sha256Hex,
  verifySignature,
  type SyncBundle,
} from "@mocaos/cortex-core";

import {
  bundleContentHash,
  bundleWatermark,
  coerceSyncBundle,
  type DeletionReceipt,
  type PeerBundle,
  type SyncExporterDescriptor,
  type SyncPushOptions,
  type SyncPushOutcome,
  type SyncPullAck,
  type SyncPullOptions,
  type SyncPullOutcome,
  type SyncTransport,
} from "./types.ts";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface HttpPeerSyncTransportOptions {
  /** Peer base URL, e.g. `http://127.0.0.1:8787` (no trailing slash required). */
  baseUrl: string;
  replicaId: string;
  scopeId: string;
  /** Data-residency region the peer lives in. Defaults to `"remote"`. */
  region?: string;
  name?: string;
  bearerToken?: string;
  apiKey?: string;
  /** Pin the peer's Ed25519 public key; every pulled bundle must verify. */
  peerPublicKeyPem?: string;
  /** Optional expected principal id for the pinned key. */
  peerPrincipalId?: string;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  timeoutMs?: number;
  /** Resume pulling after this sequence (defaults to 0 = full export). */
  sinceSeq?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

export class HttpPeerSyncTransport implements SyncTransport {
  readonly kind = "http" as const;
  readonly scopeId: string;
  readonly replicaId: string;
  readonly region: string;
  readonly name: string;
  readonly supportsReceipts = true;

  private readonly baseUrl: string;
  private readonly bearerToken?: string;
  private readonly apiKey?: string;
  private readonly peerPublicKeyPem?: string;
  private readonly peerPrincipalId?: string;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly timeoutMs: number;
  private sinceSeq: number;
  private lastBundleHash?: string;
  private readonly seenReceipts = new Set<string>();
  private readonly pendingAcks = new Map<string, () => void>();
  private ackCounter = 0;

  constructor(options: HttpPeerSyncTransportOptions) {
    if (!options.baseUrl) throw new Error("HttpPeerSyncTransport: baseUrl is required");
    if (!options.replicaId) throw new Error("HttpPeerSyncTransport: replicaId is required");
    if (!options.scopeId) throw new Error("HttpPeerSyncTransport: scopeId is required");
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.scopeId = options.scopeId;
    this.replicaId = options.replicaId;
    this.region = options.region ?? "remote";
    this.name = options.name ?? `http:${this.baseUrl}`;
    this.bearerToken = options.bearerToken;
    this.apiKey = options.apiKey;
    this.peerPublicKeyPem = options.peerPublicKeyPem;
    this.peerPrincipalId = options.peerPrincipalId;
    if (options.fetch) {
      this.fetchImpl = options.fetch;
    } else if (typeof globalThis.fetch === "function") {
      this.fetchImpl = globalThis.fetch.bind(globalThis) as FetchLike;
    } else {
      throw new Error("HttpPeerSyncTransport: no global fetch available; inject options.fetch");
    }
    this.sleep =
      options.sleep ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.maxRetries = Math.max(0, options.maxRetries ?? 3);
    this.initialBackoffMs = Math.max(1, options.initialBackoffMs ?? 50);
    this.maxBackoffMs = Math.max(this.initialBackoffMs, options.maxBackoffMs ?? 2_000);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.sinceSeq = Math.max(0, Math.trunc(options.sinceSeq ?? 0));
  }

  async push(bundle: SyncBundle, options?: SyncPushOptions): Promise<SyncPushOutcome> {
    if (bundle.scopeId !== this.scopeId) {
      throw new CortexError(
        "sync.scope_mismatch",
        `bundle scope ${bundle.scopeId} does not match transport scope ${this.scopeId}`,
      );
    }
    const payload: Record<string, unknown> = { ...bundle };
    if (options?.exporter) payload["exporter"] = options.exporter;
    const response = await this.request("/v1/sync/import", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      throw new CortexError(
        "sync.http_status",
        `peer rejected import: ${response.status} ${await safeText(response)}`,
        { status: response.status },
      );
    }
    await safeJson(response);
    return { seq: bundleWatermark(bundle), hash: sha256Hex(canonicalize(bundle)) };
  }

  async pull(options?: SyncPullOptions): Promise<SyncPullOutcome> {
    const staged = options?.staged === true;
    const query = new URLSearchParams({
      scope: this.scopeId,
      sinceSeq: String(this.sinceSeq),
    });
    const response = await this.request(`/v1/sync/export?${query.toString()}`, { method: "GET" });
    if (!response.ok) {
      throw new CortexError(
        "sync.http_status",
        `peer export failed: ${response.status} ${await safeText(response)}`,
        { status: response.status },
      );
    }
    const payload = (await safeJson(response)) as Record<string, unknown>;
    const exporter = payload["exporter"] as SyncExporterDescriptor | undefined;
    this.verifyPeerBundle(payload, exporter);
    const bundle = coerceSyncBundle(payload);
    if (bundle.scopeId !== this.scopeId) {
      throw new CortexError(
        "sync.scope_mismatch",
        `peer exported scope ${bundle.scopeId}, expected ${this.scopeId}`,
      );
    }
    const seq = bundleWatermark(bundle);
    const hash = bundleContentHash(bundle);
    const bundles: PeerBundle[] = [];
    // A tombstone can carry the same sequence as the row it deletes, so the
    // content hash — not only `seq` — decides whether this bundle is new.
    const nextBundleHash = hash !== this.lastBundleHash ? hash : this.lastBundleHash;
    if (hash !== this.lastBundleHash) {
      bundles.push({ peerReplicaId: this.peerReplicaId(exporter, bundle), seq, bundle });
    }
    const pendingReceiptIds = new Set<string>();
    const receipts = await this.pullReceipts(pendingReceiptIds);
    const commitReceipts = (): void => {
      for (const id of pendingReceiptIds) this.seenReceipts.add(id);
    };
    if (staged) {
      const bundleAcks: string[] = [];
      if (bundles.length > 0) {
        const token = `http:${++this.ackCounter}`;
        this.pendingAcks.set(token, () => {
          if (nextBundleHash !== undefined) this.lastBundleHash = nextBundleHash;
          this.sinceSeq = Math.max(this.sinceSeq, seq);
        });
        bundleAcks.push(token);
      }
      let receiptsAck: string | undefined;
      if (pendingReceiptIds.size > 0 || bundles.length === 0) {
        receiptsAck = `http:${++this.ackCounter}`;
        this.pendingAcks.set(receiptsAck, () => {
          commitReceipts();
          if (bundles.length === 0) this.sinceSeq = Math.max(this.sinceSeq, seq);
        });
      }
      return {
        bundles,
        receipts,
        watermark: seq,
        ...(bundleAcks.length > 0 ? { bundleAcks } : {}),
        ...(receiptsAck !== undefined ? { receiptsAck } : {}),
      };
    }
    if (bundles.length > 0) {
      if (nextBundleHash !== undefined) this.lastBundleHash = nextBundleHash;
      this.sinceSeq = Math.max(this.sinceSeq, seq);
    } else {
      this.sinceSeq = Math.max(this.sinceSeq, seq);
    }
    commitReceipts();
    return { bundles, receipts, watermark: seq };
  }

  acknowledgePull(ack: SyncPullAck | string): void {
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
    const response = await this.request("/v1/sync/receipts", {
      method: "POST",
      body: JSON.stringify({ receipt }),
    });
    if (response.status === 404 || response.status === 405) return false;
    if (!response.ok) {
      throw new CortexError(
        "sync.http_status",
        `peer rejected receipt: ${response.status} ${await safeText(response)}`,
        { status: response.status },
      );
    }
    await safeJson(response);
    return true;
  }

  private verifyPeerBundle(payload: Record<string, unknown>, exporter?: SyncExporterDescriptor): void {
    if (!this.peerPublicKeyPem) return;
    const signature = payload["signature"];
    const exportedBy = payload["exportedBy"];
    if (typeof signature !== "string" || signature.length === 0) {
      throw new CortexError(
        "sync.peer_key_mismatch",
        "peer bundle is unsigned but a peer public key is pinned",
        { peer: this.baseUrl },
      );
    }
    if (
      this.peerPrincipalId &&
      typeof exportedBy === "string" &&
      exportedBy !== this.peerPrincipalId
    ) {
      throw new CortexError(
        "sync.peer_key_mismatch",
        `peer signed as ${exportedBy}, expected ${this.peerPrincipalId}`,
        { peer: this.baseUrl },
      );
    }
    if (exporter?.publicKeyPem) {
      const pinnedKeyId = keyIdForPublicKey(this.peerPublicKeyPem);
      const advertisedKeyId = exporter.keyId ?? keyIdForPublicKey(exporter.publicKeyPem);
      if (advertisedKeyId !== pinnedKeyId) {
        throw new CortexError(
          "sync.peer_key_mismatch",
          `peer advertised key ${advertisedKeyId}, pinned ${pinnedKeyId}`,
          { peer: this.baseUrl },
        );
      }
    }
    const bundle = coerceSyncBundle(payload);
    const { signature: sig, ...body } = bundle;
    if (!verifySignature(canonicalize(body), sig ?? signature, this.peerPublicKeyPem)) {
      throw new CortexError(
        "sync.peer_key_mismatch",
        "peer bundle signature does not verify against the pinned key",
        { peer: this.baseUrl },
      );
    }
  }

  private peerReplicaId(exporter: SyncExporterDescriptor | undefined, bundle: SyncBundle): string {
    if (exporter?.principalId) return exporter.principalId;
    if (bundle.exportedBy) return bundle.exportedBy;
    return this.baseUrl;
  }

  private async pullReceipts(pendingReceiptIds: Set<string>): Promise<DeletionReceipt[]> {
    const query = new URLSearchParams({ scope: this.scopeId, since: String(this.sinceSeq) });
    const response = await this.request(`/v1/sync/receipts?${query.toString()}`, { method: "GET" });
    if (response.status === 404 || response.status === 405) return [];
    if (!response.ok) {
      throw new CortexError(
        "sync.http_status",
        `peer receipts failed: ${response.status} ${await safeText(response)}`,
        { status: response.status },
      );
    }
    const payload = (await safeJson(response)) as unknown;
    const list = Array.isArray(payload)
      ? payload
      : Array.isArray((payload as { receipts?: unknown })?.receipts)
        ? ((payload as { receipts: unknown[] }).receipts)
        : [];
    const out: DeletionReceipt[] = [];
    for (const item of list) {
      const receipt = item as DeletionReceipt;
      if (!receipt || typeof receipt.receiptId !== "string") continue;
      if (receipt.scopeId !== this.scopeId) continue;
      if (this.seenReceipts.has(receipt.receiptId) || pendingReceiptIds.has(receipt.receiptId)) continue;
      pendingReceiptIds.add(receipt.receiptId);
      out.push(receipt);
    }
    return out;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      accept: "application/json",
      "content-type": "application/json",
      ...extra,
    };
    if (this.bearerToken) headers["authorization"] = `Bearer ${this.bearerToken}`;
    if (this.apiKey) headers["x-api-key"] = this.apiKey;
    return headers;
  }

  private async request(path: string, init: { method: string; body?: string }): Promise<Response> {
    const url = `${this.baseUrl}${path}`;
    let attempt = 0;
    for (;;) {
      try {
        const response = await this.fetchImpl(url, {
          method: init.method,
          headers: this.headers(),
          ...(init.body !== undefined ? { body: init.body } : {}),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!isRetryableStatus(response.status) || attempt >= this.maxRetries) return response;
      } catch (error) {
        if (attempt >= this.maxRetries) {
          throw new CortexError(
            "sync.http_unreachable",
            `peer ${this.baseUrl} unreachable after ${attempt + 1} attempt(s): ${
              error instanceof Error ? error.message : String(error)
            }`,
            { peer: this.baseUrl },
          );
        }
      }
      await this.sleep(Math.min(this.initialBackoffMs * 2 ** attempt, this.maxBackoffMs));
      attempt += 1;
    }
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

async function safeJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CortexError("sync.invalid_response", "peer returned non-JSON body");
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 300);
  } catch {
    return "";
  }
}
