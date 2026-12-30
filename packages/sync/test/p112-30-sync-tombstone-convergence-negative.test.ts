/**
 * Wave 112 p112-30 lane 6 negative controls: sync tombstone convergence.
 *
 * Independent Bun test for encrypted-segment peer pulls. No module mocking and
 * no TypeScript check suppression.
 *
 * Counterexamples:
 *   1. A mid-pull transport or import failure must not advance the pull cursor:
 *      the peer's tombstone segment must still be re-delivered (tombstones
 *      first) on retry, and the tombstone must be applied on retry.
 *   2. Replaying an older pre-tombstone immutable segment after a tombstone
 *      pull must never resurrect forgotten evidence or dependent beliefs
 *      (including transitive descendants).
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  CortexError,
  generateKeypair,
  type PrincipalKeypair,
  type SyncBundle,
} from "@mocaos/cortex-core";

import {
  FilesystemSyncTransport,
  ReplicaSyncCoordinator,
  S3ObjectSyncTransport,
  generateScopeSyncKey,
  syncAuthorHash,
  syncScopeHash,
  type EncryptedScopeHead,
  type ScopeSyncKey,
  type SyncTransport,
} from "../src/index.ts";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Kind = "fs" | "s3";

const SCOPE_NAME = "P112-30 Sync Tombstone Convergence";
const NOW = 1_700_000_000_000;
const S3_ROOT_PREFIX = "cortex-sync";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Replica {
  replicaId: string;
  engine: CortexEngine;
  signer: PrincipalKeypair;
}

function replica(label: string, scopeId: string, replicaId: string): Replica {
  const engine = new CortexEngine({ now: () => NOW });
  cleanups.push(() => engine.close());
  const signer = generateKeypair(`human:${label}`, "human");
  engine.registerPrincipal(signer);
  engine.createScope({ id: scopeId, name: SCOPE_NAME, kind: "private" });
  return { replicaId, engine, signer };
}

interface MeshContext {
  kind: Kind;
  scopeId: string;
  scope: ScopeSyncKey;
  dir?: string;
  bucket?: Map<string, string>;
  fetchImpl?: FetchLike;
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

function makeS3Mock(): { bucket: Map<string, string>; fetchImpl: FetchLike } {
  const bucket = new Map<string, string>();
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
    );
    const headers = headersOf(init?.headers);
    const key = decodeURIComponent(url.pathname).replace(/^\/test-bucket\//, "");
    const method = (init?.method ?? "GET").toUpperCase();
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
  return { bucket, fetchImpl };
}

function newMesh(kind: Kind): MeshContext {
  const scopeId = `scope:p112-30-${kind}-${Math.random().toString(36).slice(2, 10)}`;
  const scope = generateScopeSyncKey();
  if (kind === "fs") {
    return { kind, scopeId, scope, dir: tempDir(`p112-30-${kind}-`) };
  }
  const store = makeS3Mock();
  return {
    kind,
    scopeId,
    scope,
    bucket: store.bucket,
    fetchImpl: store.fetchImpl,
  };
}

function makeTransport(
  kind: Kind,
  ctx: MeshContext,
  self: Replica,
  peers: Replica[],
): FilesystemSyncTransport | S3ObjectSyncTransport {
  const peerPublicKeys = Object.fromEntries(
    peers.map((peer) => [peer.replicaId, peer.signer.publicKeyPem]),
  );
  const encryption = {
    scopeKey: ctx.scope.scopeKey,
    keyId: ctx.scope.keyId,
    signer: self.signer,
    peerPublicKeys,
  };
  if (kind === "fs") {
    return new FilesystemSyncTransport({
      dir: ctx.dir as string,
      replicaId: self.replicaId,
      scopeId: ctx.scopeId,
      encryption,
      now: () => NOW,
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
    now: () => NOW,
    encryption,
  });
}

function coordinator(
  self: Replica,
  peers: Replica[],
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
    peerPrincipals: peers.map((peer) => peer.signer),
    now: () => NOW,
  });
}

function encryptedRootPath(ctx: MeshContext): string {
  return join(ctx.dir as string, "segments", syncScopeHash(ctx.scopeId));
}

function s3ScopePrefix(ctx: MeshContext): string {
  return `${S3_ROOT_PREFIX}/v1/scopes/${syncScopeHash(ctx.scopeId)}`;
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
    writeFileSync(key, body);
    return;
  }
  (ctx.bucket as Map<string, string>).set(key, body);
}

function readHeadObject(ctx: MeshContext, replicaId: string): EncryptedScopeHead {
  const raw = readRawStorage(ctx, headStorageKey(ctx, replicaId));
  expect(raw).toBeDefined();
  return JSON.parse(raw as string) as EncryptedScopeHead;
}

function contentsOf(engine: CortexEngine, scopeId: string): string[] {
  return engine
    .listEvidence(scopeId)
    .map((record) => record.content ?? "")
    .sort();
}

function beliefContentsOf(engine: CortexEngine, scopeId: string): string[] {
  return engine
    .listBeliefs(scopeId)
    .map((belief) => belief.content ?? "")
    .sort();
}

interface ImportShape {
  evidence: number;
  beliefs: number;
  tombstones: number;
}

async function seedTombstoneFixture(ctx: MeshContext) {
  const a = replica("alice", ctx.scopeId, "replica-a");
  const b = replica("bob", ctx.scopeId, "replica-b");
  const keptContent = `p112-30-${ctx.kind}-kept-evidence`;
  const droppedContent = `p112-30-${ctx.kind}-dropped-evidence`;
  const kept = await a.engine.recordEvidence(
    { scopeId: ctx.scopeId, content: keptContent, sourceClass: "test" },
    a.signer,
  );
  const dropped = await a.engine.recordEvidence(
    { scopeId: ctx.scopeId, content: droppedContent, sourceClass: "test" },
    a.signer,
  );
  a.engine.forget(
    { evidenceId: dropped.id, reason: "p112-30 retention tombstone fixture" },
    a.signer,
  );
  const transportA = makeTransport(ctx.kind, ctx, a, [b]);
  const transportB = makeTransport(ctx.kind, ctx, b, [a]);
  const coordA = coordinator(a, [b], transportA, ctx.scopeId);
  const coordB = coordinator(b, [a], transportB, ctx.scopeId);
  const pushed = await coordA.run("push");
  expect(pushed[0]?.errors).toEqual([]);
  expect(pushed[0]?.pushed).toBeGreaterThan(0);
  return {
    a,
    b,
    kept,
    dropped,
    keptContent,
    droppedContent,
    transportA,
    transportB,
    coordA,
    coordB,
  };
}

for (const kind of ["fs", "s3"] as const) {
  describe(`p112-30 negative encrypted ${kind} tombstone convergence`, () => {
    test(
      `${kind}: N1a failure while importing the tombstone slice leaves the cursor unadvanced; retry consumes the tombstone`,
      async () => {
        const ctx = newMesh(kind);
        const { b, keptContent, droppedContent, coordB } = await seedTombstoneFixture(ctx);
        const originalImport = b.engine.importSyncBundle.bind(b.engine);
        const patch = b.engine as unknown as { importSyncBundle: typeof originalImport };
        const shapes: ImportShape[] = [];
        let failTombstone = true;
        patch.importSyncBundle = async (bundle, signer) => {
          shapes.push({
            evidence: bundle.evidence.length,
            beliefs: bundle.beliefs.length,
            tombstones: bundle.tombstones.length,
          });
          if (failTombstone && bundle.tombstones.length > 0 && bundle.evidence.length === 0) {
            failTombstone = false;
            throw new CortexError(
              "sync.invalid_record_signature",
              "p112-30 simulated import failure on tombstone slice",
            );
          }
          return originalImport(bundle, signer);
        };

        const failed = await coordB.run("pull");
        expect(failed[0]?.errors.join("\n")).toContain(
          "simulated import failure on tombstone slice",
        );
        expect(failed[0]?.tombstonesApplied).toBe(0);
        expect(failed[0]?.pulled).toBe(0);
        expect(b.engine.listEvidence(ctx.scopeId)).toHaveLength(0);

        shapes.length = 0;
        const retried = await coordB.run("pull");
        expect(retried[0]?.errors).toEqual([]);
        expect(shapes.length).toBeGreaterThanOrEqual(2);
        expect(shapes[0]).toEqual({ evidence: 0, beliefs: 0, tombstones: 1 });
        expect(retried[0]?.tombstonesApplied).toBeGreaterThan(0);
        expect(retried[0]?.receiptsPublished).toBeGreaterThan(0);
        expect(contentsOf(b.engine, ctx.scopeId)).toEqual([keptContent]);
        expect(contentsOf(b.engine, ctx.scopeId)).not.toContain(droppedContent);
        expect(b.engine.exportSyncBundle(ctx.scopeId, 0, b.signer).tombstones.length).toBeGreaterThan(0);
        patch.importSyncBundle = originalImport;
      },
      30_000,
    );

    test(
      `${kind}: N1b mid-pull import failure after the tombstone slice must not advance the cursor; retry re-delivers the tombstone first`,
      async () => {
        const ctx = newMesh(kind);
        const { b, keptContent, droppedContent, coordB } = await seedTombstoneFixture(ctx);
        const originalImport = b.engine.importSyncBundle.bind(b.engine);
        const patch = b.engine as unknown as { importSyncBundle: typeof originalImport };
        const shapes: ImportShape[] = [];
        let failRecord = true;
        patch.importSyncBundle = async (bundle, signer) => {
          shapes.push({
            evidence: bundle.evidence.length,
            beliefs: bundle.beliefs.length,
            tombstones: bundle.tombstones.length,
          });
          if (failRecord && bundle.evidence.length > 0) {
            failRecord = false;
            throw new CortexError(
              "sync.invalid_record_signature",
              "p112-30 simulated import failure on record bundle",
            );
          }
          return originalImport(bundle, signer);
        };

        const failed = await coordB.run("pull");
        expect(failed[0]?.errors.join("\n")).toContain(
          "simulated import failure on record bundle",
        );
        expect(failed[0]?.tombstonesApplied).toBeGreaterThan(0);
        expect(failed[0]?.pulled).toBe(1);
        expect(shapes[0]).toEqual({ evidence: 0, beliefs: 0, tombstones: 1 });
        expect(shapes[1]?.evidence).toBeGreaterThan(0);
        expect(contentsOf(b.engine, ctx.scopeId)).toHaveLength(0);

        // Recovery control paired with this counterexample: restore import and
        // retry on the same coordinator/transport instance. The failed pull must
        // NOT have consumed the tombstone stream.
        shapes.length = 0;
        failRecord = false;
        const retried = await coordB.run("pull");
        expect(retried[0]?.errors).toEqual([]);
        expect(shapes.length).toBeGreaterThanOrEqual(2);
        expect(shapes[0]).toEqual({ evidence: 0, beliefs: 0, tombstones: 1 });
        expect(shapes.slice(1).some((shape) => shape.evidence > 0)).toBe(true);
        expect(retried[0]?.pulled).toBeGreaterThan(0);
        expect(contentsOf(b.engine, ctx.scopeId)).toEqual([keptContent]);
        expect(contentsOf(b.engine, ctx.scopeId)).not.toContain(droppedContent);

        // After a *successful* retry the cursor commits exactly once: the next
        // pull is a clean no-op.
        shapes.length = 0;
        const settled = await coordB.run("pull");
        expect(settled[0]?.errors).toEqual([]);
        expect(settled[0]?.pulled).toBe(0);
        expect(shapes).toEqual([]);
        patch.importSyncBundle = originalImport;
      },
      30_000,
    );

    test(
      `${kind}: N1c mid-pull transport failure (corrupt record segment) does not consume the phase-1 tombstone`,
      async () => {
        const ctx = newMesh(kind);
        const { b, keptContent, droppedContent, coordB } = await seedTombstoneFixture(ctx);
        const head = readHeadObject(ctx, "replica-a");
        expect(head.recordsSeqTo).not.toBeNull();
        const recordsKey = segmentStorageKey(
          ctx,
          "records",
          "replica-a",
          head.recordsSeqTo as number,
        );
        const original = readRawStorage(ctx, recordsKey);
        expect(typeof original).toBe("string");
        expect((original as string).length).toBeGreaterThan(0);
        writeRawStorage(ctx, recordsKey, "p112-30 not-json mid-pull transport sabotage");

        const failed = await coordB.run("pull");
        expect(failed[0]?.errors.length).toBeGreaterThan(0);
        expect(failed[0]?.errors.join("\n")).toContain("is not JSON");
        expect(failed[0]?.pulled).toBe(0);
        expect(failed[0]?.tombstonesApplied).toBe(0);
        expect(b.engine.listEvidence(ctx.scopeId)).toHaveLength(0);

        writeRawStorage(ctx, recordsKey, original as string);
        const retried = await coordB.run("pull");
        expect(retried[0]?.errors).toEqual([]);
        expect(retried[0]?.tombstonesApplied).toBeGreaterThan(0);
        expect(retried[0]?.pulled).toBeGreaterThan(0);
        expect(contentsOf(b.engine, ctx.scopeId)).toEqual([keptContent]);
        expect(contentsOf(b.engine, ctx.scopeId)).not.toContain(droppedContent);
      },
      30_000,
    );

    test(
      `${kind}: N1 matched recovery control — clean pull imports tombstone-first then records and consumes the cursor only once`,
      async () => {
        const ctx = newMesh(kind);
        const { b, keptContent, droppedContent, coordB } = await seedTombstoneFixture(ctx);
        const originalImport = b.engine.importSyncBundle.bind(b.engine);
        const patch = b.engine as unknown as { importSyncBundle: typeof originalImport };
        const shapes: ImportShape[] = [];
        patch.importSyncBundle = async (bundle, signer) => {
          shapes.push({
            evidence: bundle.evidence.length,
            beliefs: bundle.beliefs.length,
            tombstones: bundle.tombstones.length,
          });
          return originalImport(bundle, signer);
        };

        const pulled = await coordB.run("pull");
        expect(pulled[0]?.errors).toEqual([]);
        expect(shapes[0]).toEqual({ evidence: 0, beliefs: 0, tombstones: 1 });
        expect(shapes[1]?.evidence).toBeGreaterThan(0);
        expect(pulled[0]?.tombstonesApplied).toBeGreaterThan(0);
        expect(pulled[0]?.receiptsPublished).toBeGreaterThan(0);
        expect(contentsOf(b.engine, ctx.scopeId)).toEqual([keptContent]);
        expect(contentsOf(b.engine, ctx.scopeId)).not.toContain(droppedContent);

        shapes.length = 0;
        const settled = await coordB.run("pull");
        expect(settled[0]?.errors).toEqual([]);
        expect(settled[0]?.pulled).toBe(0);
        expect(settled[0]?.tombstonesApplied).toBe(0);
        expect(shapes).toEqual([]);
      },
      30_000,
    );

    test(
      `${kind}: N2 replaying an older pre-tombstone segment after tombstone pull never resurrects forgotten evidence or dependent beliefs`,
      async () => {
        const ctx = newMesh(kind);
        const scopeId = ctx.scopeId;
        const a = replica("alice", scopeId, "replica-a");
        const b = replica("bob", scopeId, "replica-b");
        const transportA = makeTransport(kind, ctx, a, [b]);
        const transportB = makeTransport(kind, ctx, b, [a]);
        const coordA = coordinator(a, [b], transportA, scopeId);
        const coordB = coordinator(b, [a], transportB, scopeId);

        const secretContent = `p112-30-${kind}-forgotten-secret-evidence`;
        const keptContent = `p112-30-${kind}-kept-evidence`;
        const postContent = `p112-30-${kind}-post-tombstone-record`;
        const dependentContent = `p112-30-${kind}-dependent belief derived from forgotten evidence`;
        const transitiveContent = `p112-30-${kind}-transitive dependent belief`;

        const forgotten = await a.engine.recordEvidence(
          { scopeId, content: secretContent, sourceClass: "test" },
          a.signer,
        );
        await a.engine.recordEvidence(
          { scopeId, content: keptContent, sourceClass: "test" },
          a.signer,
        );
        const dependent = await a.engine.assertBelief(
          {
            scopeId,
            kind: "fact",
            claimKey: "p112-30.dependent",
            content: dependentContent,
            derivedFrom: [forgotten.id],
          },
          a.signer,
        );
        const transitive = await a.engine.assertBelief(
          {
            scopeId,
            kind: "fact",
            claimKey: "p112-30.transitive",
            content: transitiveContent,
            derivedFrom: [dependent.id],
          },
          a.signer,
        );

        // Push the pre-tombstone segment: it contains active forgotten evidence
        // and active dependent beliefs.
        const pushedPre = await coordA.run("push");
        expect(pushedPre[0]?.errors).toEqual([]);
        expect(pushedPre[0]?.pushed).toBeGreaterThan(0);
        const oldHeadRaw = readRawStorage(ctx, headStorageKey(ctx, "replica-a"));
        expect(typeof oldHeadRaw).toBe("string");
        const oldHead = JSON.parse(oldHeadRaw as string) as EncryptedScopeHead;
        expect(oldHead.tombstonesSeqTo).toBeNull();
        expect(oldHead.recordsSeqTo).not.toBeNull();
        const oldRecordKey = segmentStorageKey(
          ctx,
          "records",
          "replica-a",
          oldHead.recordsSeqTo as number,
        );
        expect(typeof readRawStorage(ctx, oldRecordKey)).toBe("string");

        // Forget the evidence, cascading through dependent beliefs, then append
        // a new record so the post-tombstone records segment has a new seqTo.
        const forgottenResult = a.engine.forget(
          { evidenceId: forgotten.id, reason: "p112-30 retention" },
          a.signer,
        );
        expect(forgottenResult.retractedBeliefIds).toEqual(
          expect.arrayContaining([dependent.id, transitive.id]),
        );
        await a.engine.recordEvidence(
          { scopeId, content: postContent, sourceClass: "test" },
          a.signer,
        );
        const pushedPost = await coordA.run("push");
        expect(pushedPost[0]?.errors).toEqual([]);
        const newHead = readHeadObject(ctx, "replica-a");
        expect(newHead.recordsSeqTo).not.toBe(oldHead.recordsSeqTo);
        expect(newHead.tombstonesSeqTo).not.toBeNull();

        // Consumer pulls the tombstone-bearing head first (tombstone phase),
        // before ever seeing the old pre-tombstone record segment.
        const tombstonePull = await coordB.run("pull");
        expect(tombstonePull[0]?.errors).toEqual([]);
        expect(tombstonePull[0]?.tombstonesApplied).toBeGreaterThan(0);
        expect(tombstonePull[0]?.receiptsPublished).toBeGreaterThan(0);
        expect(contentsOf(b.engine, scopeId)).toContain(postContent);
        expect(contentsOf(b.engine, scopeId)).not.toContain(secretContent);
        expect(beliefContentsOf(b.engine, scopeId)).toEqual([]);

        // Replay the older immutable pre-tombstone segment: restore the old
        // signed head while the old record segment still exists on the medium.
        writeRawStorage(ctx, headStorageKey(ctx, "replica-a"), oldHeadRaw as string);
        const replayTransport = makeTransport(kind, ctx, b, [a]);
        const replayPull = await replayTransport.pull();
        expect(replayPull.bundles).toHaveLength(1);
        const staleBundle: SyncBundle = replayPull.bundles[0]!.bundle;
        expect(staleBundle.evidence.some((record) => record.id === forgotten.id)).toBe(true);
        expect(staleBundle.evidence.some((record) => record.content === secretContent)).toBe(true);
        expect(staleBundle.beliefs.map((belief) => belief.id)).toEqual(
          expect.arrayContaining([dependent.id, transitive.id]),
        );
        expect(staleBundle.beliefs.find((belief) => belief.id === dependent.id)?.standing).toBe(
          "accepted",
        );

        const reimport = await b.engine.importSyncBundle(staleBundle, b.signer);
        expect(reimport.tombstoneBlocked).toBeGreaterThan(0);

        // The tombstone denylist must beat every resurrected row from the stale
        // segment: evidence stays forgotten and dependent beliefs stay inactive.
        expect(b.engine.getEvidence(forgotten.id)?.status).not.toBe("active");
        expect(b.engine.listEvidence(scopeId).map((record) => record.id)).not.toContain(
          forgotten.id,
        );
        expect(contentsOf(b.engine, scopeId)).not.toContain(secretContent);
        expect(b.engine.getBelief(dependent.id)?.standing).not.toBe("accepted");
        expect(b.engine.getBelief(transitive.id)?.standing).not.toBe("accepted");
        expect(beliefContentsOf(b.engine, scopeId)).not.toContain(dependentContent);
        expect(beliefContentsOf(b.engine, scopeId)).not.toContain(transitiveContent);
        expect(b.engine.listBeliefs(scopeId)).toHaveLength(0);

        const retainedTombstones = b.engine.exportSyncBundle(scopeId, 0, b.signer).tombstones;
        expect(retainedTombstones.some((stone) => stone.id === forgottenResult.tombstoneIds[0])).toBe(
          true,
        );
      },
      30_000,
    );

    test(
      `${kind}: N2 matched recovery control — post-tombstone sync keeps new records and tombstone denylist`,
      async () => {
        const ctx = newMesh(kind);
        const scopeId = ctx.scopeId;
        const a = replica("alice", scopeId, "replica-a");
        const b = replica("bob", scopeId, "replica-b");
        const transportA = makeTransport(kind, ctx, a, [b]);
        const transportB = makeTransport(kind, ctx, b, [a]);
        const coordA = coordinator(a, [b], transportA, scopeId);
        const coordB = coordinator(b, [a], transportB, scopeId);

        const secretContent = `p112-30-${kind}-recovery-forgotten`;
        const keptContent = `p112-30-${kind}-recovery-kept`;
        const postContent = `p112-30-${kind}-recovery-post-tombstone`;
        const laterContent = `p112-30-${kind}-recovery-later-record`;
        const dependentContent = `p112-30-${kind}-recovery-dependent-belief`;

        const forgotten = await a.engine.recordEvidence(
          { scopeId, content: secretContent, sourceClass: "test" },
          a.signer,
        );
        await a.engine.recordEvidence(
          { scopeId, content: keptContent, sourceClass: "test" },
          a.signer,
        );
        const dependent = await a.engine.assertBelief(
          {
            scopeId,
            kind: "fact",
            claimKey: "p112-30.recovery.dependent",
            content: dependentContent,
            derivedFrom: [forgotten.id],
          },
          a.signer,
        );
        expect((await coordA.run("push"))[0]?.errors).toEqual([]);
        const forgottenResult = a.engine.forget(
          { evidenceId: forgotten.id, reason: "p112-30 recovery retention" },
          a.signer,
        );
        expect(forgottenResult.retractedBeliefIds).toEqual(
          expect.arrayContaining([dependent.id]),
        );
        await a.engine.recordEvidence(
          { scopeId, content: postContent, sourceClass: "test" },
          a.signer,
        );
        expect((await coordA.run("push"))[0]?.errors).toEqual([]);

        const pulled = await coordB.run("pull");
        expect(pulled[0]?.errors).toEqual([]);
        expect(pulled[0]?.tombstonesApplied).toBeGreaterThan(0);
        expect(pulled[0]?.receiptsPublished).toBeGreaterThan(0);
        expect(contentsOf(b.engine, scopeId)).toContain(postContent);
        expect(contentsOf(b.engine, scopeId)).not.toContain(secretContent);
        expect(beliefContentsOf(b.engine, scopeId)).not.toContain(dependentContent);

        // Positive control after convergence: a later record still syncs while
        // the tombstone denylist stays intact.
        await a.engine.recordEvidence(
          { scopeId, content: laterContent, sourceClass: "test" },
          a.signer,
        );
        expect((await coordA.run("push"))[0]?.errors).toEqual([]);
        const laterPull = await coordB.run("pull");
        expect(laterPull[0]?.errors).toEqual([]);
        expect(contentsOf(b.engine, scopeId)).toContain(laterContent);
        expect(contentsOf(b.engine, scopeId)).not.toContain(secretContent);
        expect(beliefContentsOf(b.engine, scopeId)).not.toContain(dependentContent);
        expect(
          b.engine
            .exportSyncBundle(scopeId, 0, b.signer)
            .tombstones.some((stone) => stone.id === forgottenResult.tombstoneIds[0]),
        ).toBe(true);

        const settled = await coordB.run("pull");
        expect(settled[0]?.errors).toEqual([]);
        expect(settled[0]?.pulled).toBe(0);
      },
      30_000,
    );
  });
}
