import { afterEach, describe, expect, test } from "bun:test";

import {
  canonicalize,
  CortexEngine,
  CortexError,
  generateKeypair,
  verifySignature,
  type SyncBundle,
} from "@mocaos/cortex-core";

import {
  EncryptedSegmentExchange,
  SYNC_SEGMENT_HEAD_SCHEMA,
  bundleContentHash,
  bundleWatermark,
  generateScopeSyncKey,
  openSyncSegment,
  publicPrincipal,
  syncAuthorHash,
  syncHeadSigningPayload,
  syncScopeHash,
  type EncryptedScopeHead,
  type SegmentObjectStore,
  type SegmentWriteOptions,
  type SyncSegmentEnvelope,
} from "../src/index.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

class CrashInterrupted extends Error {}

interface WriteAttempt {
  key: string;
  committed: boolean;
  crashed: boolean;
  resumed: boolean;
}

/**
 * Positive-control fixture store: in-memory immutable segment store with a
 * crash injector and a resumable retry rule.
 *
 * - A crash can be armed on one object key (the head). When hit, the write
 *   fails before committing, while earlier segment writes remain durable.
 * - An existing segment at the same key whose bytes match is an idempotent
 *   retry. Different bytes are accepted only after `verifyMatching` proves both
 *   envelopes are valid, sealed by the pinned author, and carry the exact same
 *   logical payload/stream/range; otherwise it fails closed with equivocation.
 */
class CrashResumeStore implements SegmentObjectStore {
  readonly objects = new Map<string, string>();
  readonly attempts: WriteAttempt[] = [];
  crashKey?: string;
  crashDelivered = false;
  resumedMatching = 0;
  verifyMatching?: (key: string, existingBody: string, incomingBody: string) => void;

  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  async read(key: string): Promise<string | undefined> {
    return this.objects.get(key);
  }

  async write(key: string, body: string, options?: SegmentWriteOptions): Promise<void> {
    const attempt: WriteAttempt = { key, committed: false, crashed: false, resumed: false };
    this.attempts.push(attempt);
    if (this.crashKey === key && !this.crashDelivered) {
      this.crashDelivered = true;
      attempt.crashed = true;
      throw new CrashInterrupted(`simulated crash after segment write, before ${key}`);
    }
    const existing = this.objects.get(key);
    if (existing !== undefined && (options?.ifNoneMatch || key.endsWith(".seg"))) {
      if (existing === body) {
        attempt.committed = true;
        return;
      }
      if (!this.verifyMatching) {
        throw new CortexError("equivocation", `segment ${key} already exists with different content`);
      }
      this.verifyMatching(key, existing, body);
      this.resumedMatching += 1;
      attempt.resumed = true;
    }
    this.objects.set(key, body);
    attempt.committed = true;
  }
}

describe("p103-20 positive control: crash after segment write before head publication", () => {
  test("verified matching segment resumes cleanly, head publishes once, replica imports all records", async () => {
    const scopeId = `scope:p103-20-positive-${Math.random().toString(36).slice(2, 10)}`;
    const scope = generateScopeSyncKey();

    const aEngine = new CortexEngine();
    const bEngine = new CortexEngine();
    cleanups.push(() => aEngine.close());
    cleanups.push(() => bEngine.close());

    const aSigner = generateKeypair("human:p103-20-alice", "human");
    const bSigner = generateKeypair("human:p103-20-bob", "human");
    aEngine.registerPrincipal(aSigner);
    bEngine.registerPrincipal(bSigner);
    bEngine.registerPrincipal(publicPrincipal(aSigner));
    aEngine.createScope({ id: scopeId, name: "P103-20 Positive Scope", kind: "private" });
    bEngine.createScope({ id: scopeId, name: "P103-20 Positive Scope", kind: "private" });

    const aContents = ["p103-20-alpha", "p103-20-beta"];
    for (const content of aContents) {
      await aEngine.recordEvidence({ scopeId, content, sourceClass: "test" }, aSigner);
    }
    const bundle = aEngine.exportSyncBundle(scopeId, 0, aSigner);
    expect(bundle.evidence).toHaveLength(2);

    const authorHash = syncAuthorHash("replica-a");
    const headKey = `heads/${authorHash}.json`;
    const seqTo = bundleWatermark(bundle);
    const segmentKey = `authors/${authorHash}/${String(seqTo).padStart(10, "0")}.seg`;

    const store = new CrashResumeStore();

    const verifySegmentBody = (body: string) => {
      const envelope = JSON.parse(body) as SyncSegmentEnvelope;
      const opened = openSyncSegment<SyncBundle>(
        envelope,
        scope.scopeKey,
        aSigner.publicKeyPem,
        {
          scopeId,
          authorId: "replica-a",
          authorHash,
          stream: "records",
        },
      );
      return { envelope, payload: opened.payload };
    };

    store.verifyMatching = (key, existingBody, incomingBody) => {
      const existing = verifySegmentBody(existingBody);
      const incoming = verifySegmentBody(incomingBody);
      const sameLogicalSegment =
        existing.envelope.stream === incoming.envelope.stream &&
        existing.envelope.seqFrom === incoming.envelope.seqFrom &&
        existing.envelope.seqTo === incoming.envelope.seqTo &&
        canonicalize(existing.payload) === canonicalize(incoming.payload);
      if (!sameLogicalSegment) {
        throw new CortexError(
          "equivocation",
          `segment ${key} re-seal is valid but not the identical logical segment`,
        );
      }
    };

    const makeExchange = (replicaId: string, signer: typeof aSigner, peers: Record<string, string>) =>
      new EncryptedSegmentExchange({
        scopeId,
        replicaId,
        region: "local",
        encryption: {
          scopeKey: scope.scopeKey,
          keyId: scope.keyId,
          signer,
          peerPublicKeys: peers,
        },
        store,
        now: () => 1_000,
      });

    // First push: write the immutable record segment, then crash on head write.
    store.crashKey = headKey;
    const firstProcess = makeExchange("replica-a", aSigner, {});
    let crashed: unknown;
    try {
      await firstProcess.push(bundle);
    } catch (error) {
      crashed = error;
    }
    expect(crashed).toBeInstanceOf(CrashInterrupted);
    expect(store.objects.has(headKey)).toBe(false);
    expect(store.attempts.filter((attempt) => attempt.key === headKey && attempt.crashed)).toHaveLength(1);

    const persistedRaw = store.objects.get(segmentKey);
    expect(typeof persistedRaw).toBe("string");
    const persisted = verifySegmentBody(persistedRaw as string);
    expect(bundleContentHash(persisted.payload)).toBe(bundleContentHash(bundle));
    expect(persisted.payload.evidence).toHaveLength(2);
    expect(persisted.envelope.segmentHash).toBe(persisted.envelope.segmentHash.toLowerCase());

    // Restart: a fresh exchange (new process) pushes the identical logical segment.
    const restartedProcess = makeExchange("replica-a", aSigner, {});
    const outcome = await restartedProcess.push(bundle);
    expect(outcome.seq).toBe(seqTo);

    // The existing verified matching object was resumed, never quarantined.
    expect(store.resumedMatching).toBe(1);
    expect(store.attempts.filter((attempt) => attempt.key === headKey && attempt.committed)).toHaveLength(1);

    const headRaw = store.objects.get(headKey);
    expect(typeof headRaw).toBe("string");
    const head = JSON.parse(headRaw as string) as EncryptedScopeHead;
    expect(head.schema).toBe(SYNC_SEGMENT_HEAD_SCHEMA);
    expect(head.scopeHash).toBe(syncScopeHash(scopeId));
    expect(head.authorHash).toBe(authorHash);
    expect(head.recordsSeqTo).toBe(seqTo);
    expect(head.recordsHash).toBe(bundleContentHash(bundle));
    expect(verifySignature(syncHeadSigningPayload(head), head.signature, aSigner.publicKeyPem)).toBe(true);

    const finalSegment = verifySegmentBody(store.objects.get(segmentKey) as string);
    expect(head.recordsSegmentHash).toBe(finalSegment.envelope.segmentHash);
    expect(bundleContentHash(finalSegment.payload)).toBe(bundleContentHash(bundle));
    expect([...store.objects.keys()].sort()).toEqual([segmentKey, headKey].sort());

    // Pulling replica B decrypts/verifies and imports every record cleanly.
    const pullingProcess = makeExchange("replica-b", bSigner, {
      "replica-a": aSigner.publicKeyPem,
    });
    const pulled = await pullingProcess.pull();
    expect(pulled.bundles).toHaveLength(1);
    const peer = pulled.bundles[0]!;
    expect(peer.peerReplicaId).toBe(authorHash);
    expect(peer.seq).toBe(seqTo);
    expect(peer.bundle.evidence).toHaveLength(2);

    const imported = await bEngine.importSyncBundle(peer.bundle, bSigner);
    expect(imported.tombstonesImported).toBe(0);

    const contentsOf = (engine: CortexEngine): string[] =>
      engine
        .listEvidence(scopeId)
        .map((record) => record.content ?? "")
        .sort();
    expect(contentsOf(bEngine)).toEqual(contentsOf(aEngine));
    expect(contentsOf(bEngine)).toEqual([...aContents].sort());

    const recall = await bEngine.recall({ scopeId, query: "p103-20-alpha", k: 5 });
    expect(recall.status).toBe("ok");
    expect(recall.fencedContext).toContain("p103-20-alpha");

    // Second pull on the same transport is a clean no-op (state committed once).
    const secondPull = await pullingProcess.pull();
    expect(secondPull.bundles).toHaveLength(0);
  });
});
