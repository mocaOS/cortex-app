import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  canonicalize,
  CortexEngine,
  CortexError,
  generateKeypair,
  signPayload,
  type PrincipalKeypair,
  type SyncBundle,
} from "@mocaos/cortex-core";

import {
  FilesystemSyncTransport,
  ReplicaSyncCoordinator,
  S3ObjectSyncTransport,
  SYNC_KEY_WRAP_SCHEMA,
  SYNC_SEGMENT_SCHEMA,
  SegmentEquivocationGuard,
  bundleContentHash,
  generateScopeSyncKey,
  generateSyncExchangeKeypair,
  openSyncSegment,
  sealSyncSegment,
  syncAuthorHash,
  syncScopeHash,
  syncSegmentHash,
  syncSegmentSigningPayload,
  unwrapScopeKeyForReplica,
  verifyDeletionReceipt,
  wrapScopeKeyForReplica,
  type DeletionReceipt,
  type ScopeSyncKey,
  type SyncSegmentEnvelope,
  type SyncTransport,
} from "../src/index.ts";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Kind = "fs" | "s3";

const SCOPE_NAME = "ZZQ-Encrypted-Scope-Name-7712";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Replica {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  replicaId: string;
}

function replica(label: string, scopeId: string, replicaId: string): Replica {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const signer = generateKeypair(`human:${label}`, "human");
  engine.registerPrincipal(signer);
  engine.createScope({ id: scopeId, name: SCOPE_NAME, kind: "private" });
  return { engine, signer, replicaId };
}

async function seed(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  content: string,
  metadata?: Record<string, unknown>,
): Promise<string> {
  const record = await engine.recordEvidence(
    { scopeId, content, sourceClass: "test", ...(metadata ? { metadata } : {}) },
    signer,
  );
  return record.id;
}

function emptyBundle(scopeId: string, sinceSeq = 0): SyncBundle {
  return {
    scopeId,
    sinceSeq,
    exportedAt: 1,
    evidence: [],
    beliefs: [],
    derivations: [],
    entities: [],
    entityLinks: [],
    relations: [],
    tombstones: [],
  };
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function contentsOf(engine: CortexEngine, scopeId: string): string[] {
  return engine
    .listEvidence(scopeId)
    .map((record) => record.content ?? "")
    .sort();
}

function expectCortexError(fn: () => unknown, code: string): CortexError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe(code);
    return error as CortexError;
  }
  throw new Error(`expected CortexError(${code}) but nothing was thrown`);
}

async function expectAsyncCortexError(
  fn: () => Promise<unknown>,
  code: string,
): Promise<CortexError> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe(code);
    return error as CortexError;
  }
  throw new Error(`expected CortexError(${code}) but nothing was thrown`);
}

function flipBase64(value: string): string {
  const bytes = Buffer.from(value, "base64");
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  return bytes.toString("base64");
}

/** Re-sign arbitrary envelope changes — simulates a relay that rewrites metadata. */
function resealWith(
  envelope: SyncSegmentEnvelope,
  signer: PrincipalKeypair,
  changes: Partial<SyncSegmentEnvelope>,
): SyncSegmentEnvelope {
  const draft: SyncSegmentEnvelope = { ...envelope, ...changes };
  const signed: SyncSegmentEnvelope = {
    ...draft,
    signature: signPayload(syncSegmentSigningPayload(draft), signer.privateKeyPem),
  };
  return { ...signed, segmentHash: syncSegmentHash(signed) };
}

interface MeshContext {
  scopeId: string;
  scope: ScopeSyncKey;
  dir?: string;
  bucket?: Map<string, string>;
  fetchImpl?: FetchLike;
}

interface S3Bucket {
  bucket: Map<string, string>;
  fetchImpl: FetchLike;
  authorizations: string[];
}

function s3Bucket(): S3Bucket {
  const bucket = new Map<string, string>();
  const authorizations: string[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
    );
    const auth = headersOf(init?.headers)["authorization"];
    if (auth) authorizations.push(auth);
    const key = decodeURIComponent(url.pathname).replace(/^\/test-bucket\//, "");
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "PUT") {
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
  return { bucket, fetchImpl, authorizations };
}

function newMesh(kind: Kind): MeshContext {
  const scopeId = `scope:zzq-encrypted-${kind}-${Math.random().toString(36).slice(2, 8)}`;
  const scope = generateScopeSyncKey();
  if (kind === "fs") return { scopeId, scope, dir: tempDir("cortex-sync-encrypted-fs-") };
  const store = s3Bucket();
  return { scopeId, scope, bucket: store.bucket, fetchImpl: store.fetchImpl };
}

function makeTransport(
  kind: Kind,
  ctx: MeshContext,
  self: Replica,
  peer: Replica,
): FilesystemSyncTransport | S3ObjectSyncTransport {
  const encryption = {
    scopeKey: ctx.scope.scopeKey,
    keyId: ctx.scope.keyId,
    signer: self.signer,
    peerPublicKeys: { [peer.replicaId]: peer.signer.publicKeyPem },
  };
  if (kind === "fs") {
    return new FilesystemSyncTransport({
      dir: ctx.dir as string,
      replicaId: self.replicaId,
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
    replicaId: self.replicaId,
    fetch: ctx.fetchImpl as FetchLike,
    sleep: async () => {},
    now: () => 1_000,
    encryption,
  });
}

function coordinator(
  self: Replica,
  peer: Replica,
  transport: SyncTransport,
  scopeId: string,
): ReplicaSyncCoordinator {
  return new ReplicaSyncCoordinator({
    engine: self.engine,
    replicaId: self.replicaId,
    scopeId,
    signer: self.signer,
    transports: [transport],
    residency: { allowedRegions: [transport.region], requireSignedReceipts: true },
    peerPrincipals: [peer.signer],
  });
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
      const key = pair[0];
      const value = pair[1];
      if (typeof key === "string" && typeof value === "string") {
        out[key.toLowerCase()] = value;
      }
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") out[key.toLowerCase()] = value;
  }
  return out;
}

/** Assert no secret appears in any raw FS path or file body. */
function assertOpaqueFiles(dir: string, secrets: string[]): string[] {
  const paths = walk(dir);
  expect(paths.length).toBeGreaterThan(0);
  for (const path of paths) {
    for (const secret of secrets) {
      expect(path.includes(secret)).toBe(false);
    }
    const body = readFileSync(path, "utf8");
    for (const secret of secrets) {
      expect(body.includes(secret)).toBe(false);
    }
  }
  return paths;
}

/** Assert no secret appears in any raw S3 object key or body. */
function assertOpaqueBucket(bucket: Map<string, string>, secrets: string[]): void {
  expect(bucket.size).toBeGreaterThan(0);
  for (const [key, body] of bucket) {
    for (const secret of secrets) {
      expect(key.includes(secret)).toBe(false);
      expect(body.includes(secret)).toBe(false);
    }
  }
}

function opaqueSecrets(ctx: MeshContext, extra: string[]): string[] {
  return [ctx.scopeId, SCOPE_NAME, ...extra];
}

// ---------------------------------------------------------------------------
// `cortex/sync-segment@1` unit surface
// ---------------------------------------------------------------------------

describe("cortex/sync-segment@1", () => {
  const scopeId = "scope:zzq-segment-unit";
  const scope = generateScopeSyncKey();
  const signer = generateKeypair("machine:segment-sealer", "service");
  const payload = {
    ...emptyBundle(scopeId),
    evidence: [
      {
        id: "ev_unit",
        scopeId,
        content: "zzq-unit-secret-body",
        contentHash: "00".repeat(32),
        sourceClass: "test",
        recordedBy: signer.principalId,
        assertedBy: signer.principalId,
        retrievedAt: 1,
        recordedAt: 1,
        status: "active",
        integrity: "trusted_human",
        embedderId: "none",
        dim: 0,
        cryptoShred: false,
        signature: "00",
        seq: 3,
      },
    ],
    sinceSeq: 0,
    tombstones: [],
  } as unknown as SyncBundle;

  function envelope(overrides: Partial<Parameters<typeof sealSyncSegment>[0]> = {}) {
    return sealSyncSegment({
      scopeId,
      authorId: "replica-a",
      stream: "records",
      seqFrom: 0,
      seqTo: 3,
      payload,
      scopeKey: scope.scopeKey,
      keyId: scope.keyId,
      signer,
      sealedAt: "2026-12-12T00:00:00.000Z",
      ...overrides,
    });
  }

  test("seals and opens a segment with hashed metadata only", () => {
    const sealed = envelope();
    expect(sealed.schema).toBe(SYNC_SEGMENT_SCHEMA);
    expect(sealed.stream).toBe("records");
    expect(sealed.scopeHash).toBe(syncScopeHash(scopeId));
    expect(sealed.authorHash).toBe(syncAuthorHash("replica-a"));
    expect(sealed.prevSegmentHash).toBeNull();
    expect(sealed.cipher.alg).toBe("A256GCM");
    expect(sealed.cipher.keyId).toBe(scope.keyId);
    // The wire envelope itself carries no plaintext scope id or payload.
    const wire = canonicalize(sealed);
    expect(wire.includes(scopeId)).toBe(false);
    expect(wire.includes("zzq-unit-secret-body")).toBe(false);

    const opened = openSyncSegment<SyncBundle>(sealed, scope.scopeKey, signer.publicKeyPem, {
      scopeId,
      authorId: "replica-a",
      stream: "records",
    });
    expect(canonicalize(opened.payload)).toBe(canonicalize(payload));
    expect(opened.scopeHash).toBe(syncScopeHash(scopeId));
    expect(opened.authorHash).toBe(syncAuthorHash("replica-a"));
  });

  test("rejects tampered ciphertext, metadata, signature and keys", () => {
    const sealed = envelope();

    // A flipped ciphertext byte no longer matches the public segmentHash.
    const flipped = { ...sealed, ciphertextB64: flipBase64(sealed.ciphertextB64) };
    expectCortexError(
      () => openSyncSegment(flipped, scope.scopeKey, signer.publicKeyPem),
      "sync.segment_corrupt",
    );

    // A forged segmentHash is caught before any decryption.
    expectCortexError(
      () => openSyncSegment({ ...sealed, segmentHash: "0".repeat(64) }, scope.scopeKey, signer.publicKeyPem),
      "sync.segment_corrupt",
    );

    // A wrong signer breaks the Ed25519 transport seal.
    const attacker = generateKeypair("human:mallory", "human");
    expectCortexError(
      () => openSyncSegment(sealed, scope.scopeKey, attacker.publicKeyPem),
      "sync.invalid_segment_signature",
    );

    // AAD binds seqTo: even a correctly re-signed envelope fails GCM when the
    // header contradicts the sealed range (a relay without the scope key).
    const movedRange = resealWith(sealed, attacker, { seqTo: sealed.seqTo + 1 });
    expectCortexError(
      () => openSyncSegment(movedRange, scope.scopeKey, attacker.publicKeyPem),
      "sync.segment_decrypt_failed",
    );

    // Authentic header but flipped ciphertext: signature checked first.
    const flippedAndHashed = { ...flipped, segmentHash: syncSegmentHash(flipped) };
    expectCortexError(
      () => openSyncSegment(flippedAndHashed, scope.scopeKey, signer.publicKeyPem),
      "sync.invalid_segment_signature",
    );
    // Re-signed ciphertext still fails the GCM auth tag (signer != key holder).
    const flippedResigned = resealWith(sealed, signer, {
      ciphertextB64: flipped.ciphertextB64,
    });
    expectCortexError(
      () => openSyncSegment(flippedResigned, scope.scopeKey, signer.publicKeyPem),
      "sync.segment_decrypt_failed",
    );

    // A replica without the scope key cannot open it.
    const otherScope = generateScopeSyncKey();
    expectCortexError(
      () => openSyncSegment(sealed, otherScope.scopeKey, signer.publicKeyPem),
      "sync.segment_key_mismatch",
    );

    // And a segment for another scope cannot be replayed into this one.
    expectCortexError(
      () =>
        openSyncSegment(sealed, scope.scopeKey, signer.publicKeyPem, {
          scopeId: "scope:zzq-someone-else",
        }),
      "sync.scope_mismatch",
    );
  });

  test("X25519 + HKDF-SHA256 wraps per replica and rejects the wrong key", () => {
    const replicaKey = generateSyncExchangeKeypair();
    const otherReplica = generateSyncExchangeKeypair();
    const wrapped = wrapScopeKeyForReplica(scope.scopeKey, scope.keyId, replicaKey.publicKeyPem);

    expect(wrapped.schema).toBe(SYNC_KEY_WRAP_SCHEMA);
    expect(wrapped.keyId).toBe(scope.keyId);
    // The wrapping envelope never carries the scope key, in hex or base64.
    expect(canonicalize(wrapped).includes(Buffer.from(scope.scopeKey).toString("hex"))).toBe(false);
    expect(canonicalize(wrapped).includes(Buffer.from(scope.scopeKey).toString("base64"))).toBe(false);

    const unwrapped = unwrapScopeKeyForReplica(wrapped, replicaKey.privateKeyPem);
    expect(unwrapped.keyId).toBe(scope.keyId);
    expect(Buffer.from(unwrapped.scopeKey).toString("hex")).toBe(
      Buffer.from(scope.scopeKey).toString("hex"),
    );

    // Wrong replica private key: the wrapping key differs, GCM fails closed.
    expectCortexError(
      () => unwrapScopeKeyForReplica(wrapped, otherReplica.privateKeyPem),
      "sync.segment_decrypt_failed",
    );
    // Swapped keyId breaks HKDF info + AAD.
    expectCortexError(
      () =>
        unwrapScopeKeyForReplica(
          { ...wrapped, keyId: "sk_0000000000000000" },
          replicaKey.privateKeyPem,
        ),
      "sync.segment_decrypt_failed",
    );
    // Wrapping for a keyId that does not name the key is rejected up front.
    expectCortexError(
      () => wrapScopeKeyForReplica(scope.scopeKey, "sk_0000000000000000", replicaKey.publicKeyPem),
      "sync.segment_key_mismatch",
    );
  });

  test("segment equivocation is raised and quarantined, never applied", () => {
    const guard = new SegmentEquivocationGuard();
    const first = envelope({ payload: { ...payload, sinceSeq: 0 } });
    const second = envelope({ payload: { ...payload, sinceSeq: 1 } });
    expect(second.segmentHash).not.toBe(first.segmentHash);

    guard.observe(first);
    guard.observe(first); // replay of the same immutable segment is fine
    expect(guard.quarantined()).toHaveLength(0);

    const error = expectCortexError(() => guard.observe(second), "equivocation");
    expect(guard.quarantined()).toHaveLength(1);
    expect(guard.quarantined()[0]?.segmentHash).toBe(second.segmentHash);
    expect(error.details?.["expectedSegmentHash"]).toBe(first.segmentHash);
    expect(error.details?.["receivedSegmentHash"]).toBe(second.segmentHash);
  });
});

// ---------------------------------------------------------------------------
// tombstones-first segment ordering
// ---------------------------------------------------------------------------

for (const kind of ["fs", "s3"] as const) {
  describe(`encrypted ${kind} segment ordering`, () => {
    test("pull returns every tombstone segment before any record segment", async () => {
      const ctx = newMesh(kind);
      const a = replica("alice", ctx.scopeId, "replica-a");
      const b = replica("bob", ctx.scopeId, "replica-b");
      const transportA = makeTransport(kind, ctx, a, b);
      const transportB = makeTransport(kind, ctx, b, a);

      const keptId = await seed(a.engine, a.signer, ctx.scopeId, `zzq-${kind}-kept-ordering`);
      const droppedId = await seed(a.engine, a.signer, ctx.scopeId, `zzq-${kind}-dropped-ordering`);
      a.engine.forget({ evidenceId: droppedId, reason: "retention" }, a.signer);
      expect(keptId).not.toBe(droppedId);

      const outcome = await transportA.push(a.engine.exportSyncBundle(ctx.scopeId, 0, a.signer));
      expect(outcome.seq).toBeGreaterThan(0);

      const pulled = await transportB.pull();
      expect(pulled.bundles).toHaveLength(2);
      const [first, second] = pulled.bundles;
      expect(first?.bundle.tombstones).toHaveLength(1);
      expect(first?.bundle.evidence).toHaveLength(0);
      expect(second?.bundle.evidence.length).toBeGreaterThan(0);
      expect(second?.bundle.tombstones).toHaveLength(1);
      expect(first?.bundle.scopeId).toBe(ctx.scopeId);
      expect(second?.bundle.scopeId).toBe(ctx.scopeId);
    });
  });
}

// ---------------------------------------------------------------------------
// `sync.segment_encrypted` gate
// ---------------------------------------------------------------------------

for (const kind of ["fs", "s3"] as const) {
  describe(`sync.segment_encrypted (${kind})`, () => {
    test("stored bytes and paths contain no plaintext; replica B decrypts and recalls", async () => {
      const ctx = newMesh(kind);
      const scopeId = ctx.scopeId;
      const a = replica("alice", scopeId, "replica-a");
      const b = replica("bob", scopeId, "replica-b");
      const transportA = makeTransport(kind, ctx, a, b);
      const transportB = makeTransport(kind, ctx, b, a);
      const coordA = coordinator(a, b, transportA, scopeId);
      const coordB = coordinator(b, a, transportB, scopeId);

      const secret = `zzq-${kind}-payload-alpha-9137`;
      const title = `zzq-${kind}-title-4711`;
      const tombstoned = `zzq-${kind}-payload-beta-9138`;
      await seed(a.engine, a.signer, scopeId, secret, { title });
      const tombstonedId = await seed(a.engine, a.signer, scopeId, tombstoned);

      const pushed = await coordA.run("push");
      expect(pushed[0]?.errors).toEqual([]);
      expect(pushed[0]?.pushed).toBeGreaterThan(0);

      const pulled = await coordB.run("pull");
      expect(pulled[0]?.errors).toEqual([]);

      // Positive control: the replica decrypts the sealed segment and recalls
      // the record; the sync path is not simply dropping payloads.
      expect(contentsOf(b.engine, scopeId)).toContain(secret);
      const recall = await b.engine.recall({ scopeId, query: secret, k: 5 });
      expect(recall.status).toBe("ok");
      expect(recall.fencedContext).toContain(secret);

      // A tombstone round trip also produces an encrypted receipt on disk.
      a.engine.forget({ evidenceId: tombstonedId, reason: "retention" }, a.signer);
      await coordA.run("push");
      const afterDelete = await coordB.run("pull");
      expect(afterDelete[0]?.tombstonesApplied).toBeGreaterThan(0);
      expect(afterDelete[0]?.receiptsPublished).toBeGreaterThan(0);
      expect(contentsOf(b.engine, scopeId)).not.toContain(tombstoned);

      const secrets = opaqueSecrets(ctx, [secret, title, tombstoned]);
      if (kind === "fs") {
        const paths = assertOpaqueFiles(ctx.dir as string, secrets);
        expect(paths.some((path) => path.endsWith(".seg"))).toBe(true);
        // Encrypted mode never creates the legacy plaintext mirrors.
        expect(existsSync(join(ctx.dir as string, "objects"))).toBe(false);
        expect(existsSync(join(ctx.dir as string, "peers"))).toBe(false);
        // Every stored path is rooted at the hashed scope prefix.
        const root = join(ctx.dir as string, "segments", syncScopeHash(scopeId));
        expect(paths.every((path) => path.startsWith(root))).toBe(true);
      } else {
        assertOpaqueBucket(ctx.bucket as Map<string, string>, secrets);
        const keys = [...(ctx.bucket as Map<string, string>).keys()];
        expect(keys.every((key) => key.includes(`v1/scopes/${syncScopeHash(scopeId)}/`))).toBe(true);
        expect(keys.some((key) => key.includes("tombstones/"))).toBe(true);
        expect(keys.some((key) => key.includes("authors/"))).toBe(true);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// `sync.s3_convergence` over the encrypted exchange
// ---------------------------------------------------------------------------

for (const kind of ["fs", "s3"] as const) {
  describe(`sync.s3_convergence (encrypted ${kind})`, () => {
    test("offline divergence converges with tombstones first, then re-offer is blocked", async () => {
      const ctx = newMesh(kind);
      const scopeId = ctx.scopeId;
      const a = replica("alice", scopeId, "replica-a");
      const b = replica("bob", scopeId, "replica-b");
      const transportA = makeTransport(kind, ctx, a, b);
      const transportB = makeTransport(kind, ctx, b, a);
      const coordA = coordinator(a, b, transportA, scopeId);
      const coordB = coordinator(b, a, transportB, scopeId);

      const alpha = `zzq-${kind}-alpha-901`;
      const beta = `zzq-${kind}-beta-902`;
      const gamma = `zzq-${kind}-gamma-903`;
      const delta = `zzq-${kind}-delta-904`;
      const epsilon = `zzq-${kind}-epsilon-905`;
      await seed(a.engine, a.signer, scopeId, alpha);
      await seed(a.engine, a.signer, scopeId, beta);
      await seed(a.engine, a.signer, scopeId, gamma);
      await seed(b.engine, b.signer, scopeId, delta);
      await seed(b.engine, b.signer, scopeId, epsilon);
      // B learned out of band that "beta" must be erased.
      b.engine.forget({ scopeId, value: beta, reason: "gdpr-erasure" }, b.signer);

      expect((await coordA.run("push"))[0]?.errors).toEqual([]);
      expect((await coordB.run("push"))[0]?.errors).toEqual([]);

      const pullA = await coordA.run("pull");
      const pullB = await coordB.run("pull");
      expect(pullA[0]?.errors).toEqual([]);
      expect(pullB[0]?.errors).toEqual([]);
      expect(pullA[0]?.tombstonesApplied).toBeGreaterThan(0);
      expect(pullA[0]?.receiptsPublished).toBeGreaterThan(0);

      // One converged view: identical id/content set on both replicas, with
      // the tombstoned value absent everywhere.
      const contentsA = contentsOf(a.engine, scopeId);
      const contentsB = contentsOf(b.engine, scopeId);
      expect(contentsA).toEqual(contentsB);
      expect(contentsA).toEqual([alpha, delta, epsilon, gamma].sort());
      expect(contentsA).not.toContain(beta);

      const tombstonesA = a.engine.exportSyncBundle(scopeId, 0, a.signer).tombstones;
      const tombstonesB = b.engine.exportSyncBundle(scopeId, 0, b.signer).tombstones;
      expect(tombstonesA).toHaveLength(1);
      expect(tombstonesB.map((tombstone) => tombstone.id)).toEqual(
        tombstonesA.map((tombstone) => tombstone.id),
      );

      // Re-offering A's pre-tombstone segment is blocked by the denylist.
      const replayTransport = makeTransport(kind, ctx, b, a);
      const replay = await replayTransport.pull();
      const reoffer = replay.bundles.find((peer) =>
        peer.bundle.evidence.some((record) => record.content === beta),
      );
      expect(reoffer).toBeDefined();
      const reimport = await b.engine.importSyncBundle(reoffer!.bundle, b.signer);
      expect(reimport.tombstoneBlocked).toBeGreaterThan(0);
      expect(contentsOf(b.engine, scopeId)).not.toContain(beta);

      // Receipts verify against the replica that applied the tombstone, and a
      // tampered receipt does not.
      const receiptTransport = makeTransport(kind, ctx, b, a);
      const receipts = (await receiptTransport.pull()).receipts;
      const receipt = receipts.find((candidate) => candidate.replicaId === "replica-a");
      expect(receipt).toBeDefined();
      expect(verifyDeletionReceipt(receipt as DeletionReceipt, a.signer.publicKeyPem)).toBe(true);
      const tampered: DeletionReceipt = {
        ...(receipt as DeletionReceipt),
        valueHash: "00".repeat(32),
      };
      expect(verifyDeletionReceipt(tampered, a.signer.publicKeyPem)).toBe(false);

      // Second sync is a no-op: heads are unchanged, zero payload moves.
      const secondA = await coordA.run("pull");
      const secondB = await coordB.run("pull");
      expect(secondA[0]?.pulled).toBe(0);
      expect(secondB[0]?.pulled).toBe(0);
      expect((await transportA.pull()).bundles).toHaveLength(0);
      expect((await transportB.pull()).bundles).toHaveLength(0);

      // Positive control: a new record synced after convergence survives and
      // the tombstoned value stays gone.
      const post = `zzq-${kind}-post-sync-906`;
      await seed(a.engine, a.signer, scopeId, post);
      expect((await coordA.run("push"))[0]?.errors).toEqual([]);
      const postPull = await coordB.run("pull");
      expect(postPull[0]?.errors).toEqual([]);
      expect(contentsOf(b.engine, scopeId)).toContain(post);
      expect(contentsOf(a.engine, scopeId)).toContain(post);
      expect(contentsOf(b.engine, scopeId)).not.toContain(beta);
      expect(contentsOf(a.engine, scopeId)).not.toContain(beta);
    });
  });
}

// ---------------------------------------------------------------------------
// segment-layer equivocation at the transport boundary
// ---------------------------------------------------------------------------

describe("segment equivocation quarantine", () => {
  test("a re-sealed segment at the same (authorHash, seqTo) is quarantined, not applied", async () => {
    const ctx = newMesh("fs");
    const scopeId = ctx.scopeId;
    const a = replica("alice", scopeId, "replica-a");
    const b = replica("bob", scopeId, "replica-b");
    const transportA = makeTransport("fs", ctx, a, b) as FilesystemSyncTransport;
    const transportB = makeTransport("fs", ctx, b, a) as FilesystemSyncTransport;

    await seed(a.engine, a.signer, scopeId, "zzq-equivocation-original");
    const pushed = await transportA.push(a.engine.exportSyncBundle(scopeId, 0, a.signer));
    expect(pushed.seq).toBeGreaterThan(0);

    const firstPull = await transportB.pull();
    expect(firstPull.bundles.length).toBeGreaterThan(0);

    // A fork re-seals the same records range with different content and
    // rewrites the head --- exactly what the immutable-segment rule forbids.
    const root = join(ctx.dir as string, "segments", syncScopeHash(scopeId));
    const authorHash = syncAuthorHash("replica-a");
    const headPath = join(root, "heads", `${authorHash}.json`);
    const head = JSON.parse(readFileSync(headPath, "utf8")) as {
      recordsSeqTo: number;
      recordsSegmentHash: string;
      seq: number;
    };
    const bundle = a.engine.exportSyncBundle(scopeId, 0, a.signer);
    const forked: SyncBundle = {
      ...bundle,
      evidence: bundle.evidence.map((record) => ({ ...record, content: "zzq-equivocation-fork" })),
    };
    const forged = sealSyncSegment({
      scopeId,
      authorId: "replica-a",
      stream: "records",
      seqFrom: 0,
      seqTo: head.recordsSeqTo,
      prevSegmentHash: null,
      payload: forked,
      scopeKey: ctx.scope.scopeKey,
      keyId: ctx.scope.keyId,
      signer: a.signer,
      sealedAt: "2026-12-12T01:00:00.000Z",
    });
    expect(forged.segmentHash).not.toBe(head.recordsSegmentHash);
    const segmentPath = join(
      root,
      "authors",
      authorHash,
      `${String(head.recordsSeqTo).padStart(10, "0")}.seg`,
    );
    writeFileSync(segmentPath, canonicalize(forged));
    writeFileSync(
      headPath,
      JSON.stringify({
        ...head,
        recordsSegmentHash: forged.segmentHash,
        recordsHash: bundleContentHash(forked),
        updatedAt: 2_000,
      }),
    );

    await expectAsyncCortexError(() => transportB.pull(), "equivocation");
    expect(transportB.quarantinedSegments()).toHaveLength(1);
    expect(transportB.quarantinedSegments()[0]?.segmentHash).toBe(forged.segmentHash);
    // Nothing from the fork was applied.
    expect(contentsOf(b.engine, scopeId)).toEqual([]);
  });
});
