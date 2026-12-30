import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { PrincipalKeypair, SyncBundle } from "@mocaos/cortex-core";
import type { EncryptedScopeHead, ScopeSyncKey } from "../src/index.ts";
import type { CortexError as CortexErrorType } from "@mocaos/cortex-core";

const { CortexError, canonicalize, generateKeypair } = await import("@mocaos/cortex-core");
const {
  FilesystemSyncTransport,
  S3ObjectSyncTransport,
  bundleWatermark,
  generateScopeSyncKey,
  sealSyncSegment,
  syncAuthorHash,
  syncScopeHash,
} = await import("../src/index.ts");

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Kind = "fs" | "s3";

interface MeshContext {
  scopeId: string;
  scope: ScopeSyncKey;
  dir?: string;
  bucket?: Map<string, string>;
  fetchImpl?: FetchLike;
  requests?: Array<{ method: string; key: string; headers: Record<string, string> }>;
}

function headersOf(headers: RequestInit["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    for (const [key, value] of headers.entries()) out[key.toLowerCase()] = value;
    return out;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (typeof pair[0] === "string" && typeof pair[1] === "string") {
        out[pair[0].toLowerCase()] = pair[1];
      }
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") out[key.toLowerCase()] = value;
  }
  return out;
}

function makeMesh(kind: Kind): MeshContext {
  const scopeId = `scope:zzq-p103-28-${kind}-${Math.random().toString(36).slice(2, 8)}`;
  const scope = generateScopeSyncKey();
  if (kind === "fs") {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p103-28-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return { scopeId, scope, dir };
  }
  const bucket = new Map<string, string>();
  const requests: Array<{ method: string; key: string; headers: Record<string, string> }> = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
    );
    const headers = headersOf(init?.headers);
    const key = decodeURIComponent(url.pathname).replace(/^\/test-bucket\//, "");
    const method = (init?.method ?? "GET").toUpperCase();
    requests.push({ method, key, headers });
    if (method === "PUT") {
      if (headers["if-none-match"] === "*" && bucket.has(key)) {
        return new Response("", { status: 412 });
      }
      bucket.set(key, String(init?.body ?? ""));
      return new Response("", { status: 200 });
    }
    if (url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const keys = [...bucket.keys()].filter((candidate) => candidate.startsWith(prefix));
      const xml = `<ListBucketResult><IsTruncated>false</IsTruncated>${keys
        .map((candidate) => `<Contents><Key>${candidate}</Key></Contents>`)
        .join("")}</ListBucketResult>`;
      return new Response(xml, { status: 200 });
    }
    const body = bucket.get(key);
    if (body === undefined) return new Response("", { status: 404 });
    return new Response(body, { status: 200 });
  };
  return { scopeId, scope, bucket, fetchImpl, requests };
}

function makeTransport(
  kind: Kind,
  ctx: MeshContext,
  replicaId: string,
  signer: PrincipalKeypair,
): InstanceType<typeof FilesystemSyncTransport> | InstanceType<typeof S3ObjectSyncTransport> {
  const encryption = {
    scopeKey: ctx.scope.scopeKey,
    keyId: ctx.scope.keyId,
    signer,
    peerPublicKeys: {},
  };
  if (kind === "fs") {
    return new FilesystemSyncTransport({
      dir: ctx.dir as string,
      replicaId,
      scopeId: ctx.scopeId,
      encryption,
      now: () => 1_000,
    });
  }
  return new S3ObjectSyncTransport({
    bucket: "test-bucket",
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "secretEXAMPLE",
    region: "us-east-1",
    endpoint: "http://minio.test",
    scopeId: ctx.scopeId,
    replicaId,
    fetch: ctx.fetchImpl as FetchLike,
    sleep: async () => {},
    now: () => 1_000,
    encryption,
  });
}

function encryptedRootPath(ctx: MeshContext): string {
  return join(ctx.dir as string, "segments", syncScopeHash(ctx.scopeId));
}

function s3ScopePrefix(ctx: MeshContext): string {
  return `cortex-sync/v1/scopes/${syncScopeHash(ctx.scopeId)}`;
}

function headStorageKey(ctx: MeshContext, replicaId: string): string {
  const name = `heads/${syncAuthorHash(replicaId)}.json`;
  return ctx.dir ? join(encryptedRootPath(ctx), name) : `${s3ScopePrefix(ctx)}/${name}`;
}

function segmentStorageKey(
  ctx: MeshContext,
  stream: "tombstones" | "records",
  replicaId: string,
  seqTo: number,
): string {
  const dir = stream === "tombstones" ? "tombstones" : "authors";
  const name = `${dir}/${syncAuthorHash(replicaId)}/${String(seqTo).padStart(10, "0")}.seg`;
  return ctx.dir ? join(encryptedRootPath(ctx), name) : `${s3ScopePrefix(ctx)}/${name}`;
}

function readRawStorage(ctx: MeshContext, key: string): string | undefined {
  if (ctx.dir) return existsSync(key) ? readFileSync(key, "utf8") : undefined;
  return (ctx.bucket as Map<string, string>).get(key);
}

function writeRawStorage(ctx: MeshContext, key: string, body: string): void {
  if (ctx.dir) {
    mkdirSync(dirname(key), { recursive: true });
    writeFileSync(key, body);
    return;
  }
  (ctx.bucket as Map<string, string>).set(key, body);
}

function bundleAt(scopeId: string, seq: number, content: string): SyncBundle {
  return {
    scopeId,
    sinceSeq: 0,
    exportedAt: 1,
    evidence: [{ id: `ev_${seq}`, scopeId, content, seq }],
    beliefs: [],
    derivations: [],
    entities: [],
    entityLinks: [],
    relations: [],
    tombstones: [],
  } as unknown as SyncBundle;
}

async function expectAsyncCortexError(
  fn: () => Promise<unknown>,
  code: string,
): Promise<CortexErrorType> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexErrorType).code).toBe(code);
    return error as CortexErrorType;
  }
  throw new Error(`expected CortexError(${code}) but nothing was thrown`);
}

describe("p103-28 replica push immutable-segment counterexample", () => {
  for (const kind of ["fs", "s3"] as const) {
    test(`${kind}: rejects different bytes at N while head is N-1; matching bytes succeed on retry`, async () => {
      const ctx = makeMesh(kind);
      const signer = generateKeypair("human:p103-28-alice", "human");
      const transport = makeTransport(kind, ctx, "replica-a", signer);

      // Establish a signed head at N-1 with a records segment at N-1.
      const first = bundleAt(ctx.scopeId, 1, "zzq-p103-28-first");
      const firstPush = await transport.push(first);
      expect(firstPush.seq).toBe(1);

      const headPath = headStorageKey(ctx, "replica-a");
      const headBeforeRaw = readRawStorage(ctx, headPath);
      expect(headBeforeRaw).toBeDefined();
      const headBefore = JSON.parse(headBeforeRaw as string) as EncryptedScopeHead;
      const N = headBefore.seq + 1;
      expect(N).toBe(2);
      expect(headBefore.recordsSeqTo).toBe(N - 1);
      expect(headBefore.recordsSegmentHash).toBeTruthy();

      const second = bundleAt(ctx.scopeId, N, "zzq-p103-28-second");
      expect(bundleWatermark(second)).toBe(N);
      const segmentKey = segmentStorageKey(ctx, "records", "replica-a", N);
      const sealedAt = new Date(1_000).toISOString();

      // Negative: pre-populate position N with a valid but DIFFERENT segment
      // (different payload content hash and segmentHash) while head stays N-1.
      const forked = bundleAt(ctx.scopeId, N, "zzq-p103-28-conflict-fork");
      const conflicting = sealSyncSegment({
        scopeId: ctx.scopeId,
        authorId: "replica-a",
        stream: "records",
        seqFrom: second.sinceSeq,
        seqTo: N,
        prevSegmentHash: headBefore.recordsSegmentHash,
        payload: forked,
        scopeKey: ctx.scope.scopeKey,
        keyId: ctx.scope.keyId,
        signer,
        sealedAt,
      });
      const conflictingRaw = canonicalize(conflicting);
      writeRawStorage(ctx, segmentKey, conflictingRaw);

      const conflict = await expectAsyncCortexError(() => transport.push(second), "equivocation");
      expect(conflict.details?.["key"]).toBeDefined();

      // Strict immutability and no head advance on conflict.
      expect(readRawStorage(ctx, segmentKey)).toBe(conflictingRaw);
      const headAfterConflictRaw = readRawStorage(ctx, headPath);
      expect(headAfterConflictRaw).toBe(headBeforeRaw);
      const headAfterConflict = JSON.parse(headAfterConflictRaw as string) as EncryptedScopeHead;
      expect(headAfterConflict.seq).toBe(N - 1);
      expect(headAfterConflict.recordsSeqTo).toBe(N - 1);
      expect(headAfterConflict.recordsSegmentHash).toBe(headBefore.recordsSegmentHash);

      // Matched recovery control: retry with a pre-existing object at N that
      // decrypts/verifies to the same logical payload/range is adopted (fresh
      // random IVs will not match byte-for-byte), advances head, and preserves
      // the immutable original segment bytes without overwrite.
      const matching = sealSyncSegment({
        scopeId: ctx.scopeId,
        authorId: "replica-a",
        stream: "records",
        seqFrom: second.sinceSeq,
        seqTo: N,
        prevSegmentHash: headBefore.recordsSegmentHash,
        payload: second,
        scopeKey: ctx.scope.scopeKey,
        keyId: ctx.scope.keyId,
        signer,
        sealedAt,
      });
      const matchingRaw = canonicalize(matching);
      expect(matching.segmentHash).not.toBe(conflicting.segmentHash);
      expect(matchingRaw).not.toBe(conflictingRaw);
      writeRawStorage(ctx, segmentKey, matchingRaw);

      const recovered = await transport.push(second);
      expect(recovered.seq).toBe(N);
      expect(readRawStorage(ctx, segmentKey)).toBe(matchingRaw);

      const headAfterRecoveryRaw = readRawStorage(ctx, headPath);
      expect(headAfterRecoveryRaw).toBeDefined();
      expect(headAfterRecoveryRaw).not.toBe(headBeforeRaw);
      const headAfterRecovery = JSON.parse(headAfterRecoveryRaw as string) as EncryptedScopeHead;
      expect(headAfterRecovery.seq).toBe(N);
      expect(headAfterRecovery.recordsSeqTo).toBe(N);
      expect(headAfterRecovery.recordsSegmentHash).toBe(matching.segmentHash);
    });
  }
});
