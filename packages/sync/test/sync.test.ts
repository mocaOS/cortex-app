import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  canonicalize,
  generateKeypair,
  verifySignature,
  type PrincipalKeypair,
  type SyncBundle,
  type SyncImportResult,
} from "@mocaos/cortex-core";

import {
  FilesystemSyncTransport,
  HttpPeerSyncTransport,
  ReplicaSyncCoordinator,
  S3ObjectSyncTransport,
  coerceSyncBundle,
  createDeletionReceipt,
  exporterDescriptor,
  signAwsV4Request,
  verifyDeletionReceipt,
  type DeletionReceipt,
  type SyncPullOutcome,
  type SyncPushOutcome,
  type SyncTransport,
} from "../src/index.ts";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function replica(label: string): { engine: CortexEngine; signer: PrincipalKeypair } {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const signer = generateKeypair(`human:${label}`, "human");
  engine.registerPrincipal(signer);
  return { engine, signer };
}

async function seed(engine: CortexEngine, signer: PrincipalKeypair, content: string): Promise<string> {
  const record = await engine.recordEvidence(
    { scopeId: DEFAULT_PRIVATE_SCOPE_ID, content, sourceClass: "test" },
    signer,
  );
  return record.id;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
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

describe("FilesystemSyncTransport", () => {
  test("two replicas converge and a deletion follows with a signed receipt", async () => {
    const dir = tempDir("cortex-sync-fs-");
    const a = replica("alice");
    const b = replica("bob");
    const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
    const evidenceId = await seed(a.engine, a.signer, "deletable shared fact");

    const transportA = new FilesystemSyncTransport({
      dir,
      replicaId: "replica-a",
      scopeId,
      region: "eu-central-1",
      now: () => 1_000,
    });
    const transportB = new FilesystemSyncTransport({
      dir,
      replicaId: "replica-b",
      scopeId,
      region: "eu-central-1",
      now: () => 2_000,
    });
    const coordinatorA = new ReplicaSyncCoordinator({
      engine: a.engine,
      replicaId: "replica-a",
      scopeId,
      signer: a.signer,
      transports: [transportA],
      residency: { allowedRegions: ["eu-central-1"], requireSignedReceipts: true },
    });
    const coordinatorB = new ReplicaSyncCoordinator({
      engine: b.engine,
      replicaId: "replica-b",
      scopeId,
      signer: b.signer,
      transports: [transportB],
      residency: { allowedRegions: ["eu-central-1"], requireSignedReceipts: true },
      peerPrincipals: [a.signer],
    });

    const pushed = await coordinatorA.run("push");
    expect(pushed[0]?.errors).toEqual([]);
    expect(pushed[0]?.pushed).toBeGreaterThan(0);

    const pulled = await coordinatorB.run("pull");
    expect(pulled[0]?.errors).toEqual([]);
    expect(b.engine.listEvidence(scopeId)).toHaveLength(1);

    // Delete on A, replicate the tombstone.
    a.engine.forget({ evidenceId, reason: "gdpr-erasure" }, a.signer);
    await coordinatorA.run("push");
    const afterDelete = await coordinatorB.run("pull");
    expect(afterDelete[0]?.tombstonesApplied).toBeGreaterThan(0);
    expect(afterDelete[0]?.receiptsPublished).toBeGreaterThan(0);
    expect(b.engine.listEvidence(scopeId)).toHaveLength(0);

    // A observes B's signed receipt drop-in and can verify it.
    const receipts = (await transportA.pull()).receipts;
    const receipt = receipts.find((candidate) => candidate.replicaId === "replica-b");
    expect(receipt).toBeDefined();
    expect(verifyDeletionReceipt(receipt as DeletionReceipt, b.signer.publicKeyPem)).toBe(true);
    const tampered = { ...(receipt as DeletionReceipt), valueHash: "00".repeat(32) };
    expect(verifyDeletionReceipt(tampered, b.signer.publicKeyPem)).toBe(false);

    // Atomic writes only: no temp files survive a completed cycle.
    const leftovers = walk(dir).filter((path) => path.includes(".tmp-"));
    expect(leftovers).toEqual([]);
    const pointer = JSON.parse(
      readFileSync(join(dir, "peers", "replica-a.json"), "utf8"),
    ) as { seq: number };
    expect(pointer.seq).toBeGreaterThan(0);
  });
});

describe("HttpPeerSyncTransport", () => {
  function mockPeer(engine: CortexEngine, signer: PrincipalKeypair) {
    const received: DeletionReceipt[] = [];
    const requests: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      );
      const method = (init?.method ?? "GET").toUpperCase();
      requests.push({ method, url: url.toString(), headers: headersOf(init?.headers) });
      if (method === "GET" && url.pathname === "/v1/sync/export") {
        const since = Number(url.searchParams.get("sinceSeq") ?? 0);
        const bundle = engine.exportSyncBundle(
          url.searchParams.get("scope") ?? DEFAULT_PRIVATE_SCOPE_ID,
          Number.isFinite(since) ? since : 0,
          signer,
        );
        return json({ ...bundle, exporter: exporterDescriptor(signer) });
      }
      if (method === "POST" && url.pathname === "/v1/sync/import") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        engine.registerPrincipal(signer);
        const bundle = coerceSyncBundle(payload);
        const result: SyncImportResult = await engine.importSyncBundle(bundle);
        return json({ success: true, ...result });
      }
      if (method === "POST" && url.pathname === "/v1/sync/receipts") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { receipt: DeletionReceipt };
        received.push(payload.receipt);
        return json({ success: true });
      }
      return json({ success: false, error: "not found" }, 404);
    };
    return { fetchImpl, received, requests };
  }

  test("push/pull with a mock peer, auth headers and tombstone cascade receipt", async () => {
    const a = replica("alice");
    const b = replica("bob");
    const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
    const peer = mockPeer(b.engine, b.signer);
    const evidenceId = await seed(a.engine, a.signer, "peer replicated fact");

    const transport = new HttpPeerSyncTransport({
      baseUrl: "http://peer.test",
      replicaId: "replica-a",
      scopeId,
      region: "eu-central-1",
      bearerToken: "bearer-abc",
      apiKey: "key-xyz",
      peerPublicKeyPem: b.signer.publicKeyPem,
      peerPrincipalId: b.signer.principalId,
      fetch: peer.fetchImpl,
      sleep: async () => {},
    });
    const coordinator = new ReplicaSyncCoordinator({
      engine: a.engine,
      replicaId: "replica-a",
      scopeId,
      signer: a.signer,
      transports: [transport],
      peerPrincipals: [b.signer],
    });

    const pushed = await coordinator.run("push");
    expect(pushed[0]?.errors).toEqual([]);
    expect(b.engine.listEvidence(scopeId)).toHaveLength(1);
    expect(peer.requests[0]?.headers["authorization"]).toBe("Bearer bearer-abc");
    expect(peer.requests[0]?.headers["x-api-key"]).toBe("key-xyz");

    // Peer deletes locally: A must pull the tombstone without ever seeing content.
    b.engine.forget({ evidenceId, reason: "retention" }, b.signer);
    const pulled = await coordinator.run("pull");
    expect(pulled[0]?.errors).toEqual([]);
    expect(pulled[0]?.tombstonesApplied).toBeGreaterThan(0);
    expect(a.engine.listEvidence(scopeId)).toHaveLength(0);
    expect(peer.received).toHaveLength(1);
    const receipt = peer.received[0] as DeletionReceipt;
    expect(verifyDeletionReceipt(receipt, a.signer.publicKeyPem)).toBe(true);
  });

  test("rejects a bundle that does not match the pinned peer key", async () => {
    const a = replica("alice");
    const b = replica("bob");
    const attacker = generateKeypair("human:mallory", "human");
    const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
    await seed(b.engine, b.signer, "signed by bob");

    const peer = mockPeer(b.engine, b.signer);
    const transport = new HttpPeerSyncTransport({
      baseUrl: "http://peer.test",
      replicaId: "replica-a",
      scopeId,
      peerPublicKeyPem: attacker.publicKeyPem,
      fetch: peer.fetchImpl,
      sleep: async () => {},
    });

    let error: unknown;
    try {
      await transport.pull();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("sync.peer_key_mismatch");
    expect(a.engine.listEvidence(scopeId)).toHaveLength(0);
  });

  test("retries 5xx with exponential backoff", async () => {
    const b = replica("bob");
    const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
    await seed(b.engine, b.signer, "retry fact");
    const peer = mockPeer(b.engine, b.signer);
    const sleeps: number[] = [];
    let attempts = 0;
    const flaky: FetchLike = async (input, init) => {
      attempts += 1;
      if (attempts <= 2) return json({ error: "warming up" }, 503);
      return peer.fetchImpl(input, init);
    };
    const transport = new HttpPeerSyncTransport({
      baseUrl: "http://peer.test",
      replicaId: "replica-a",
      scopeId,
      peerPublicKeyPem: b.signer.publicKeyPem,
      fetch: flaky,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      initialBackoffMs: 5,
      maxRetries: 3,
    });

    const outcome = await transport.pull();
    // Two 503 retries on the export request, then one receipts request.
    expect(attempts).toBe(4);
    expect(sleeps).toEqual([5, 10]);
    expect(outcome.bundles).toHaveLength(1);
  });
});

describe("S3ObjectSyncTransport", () => {
  test("matches the published AWS SigV4 GET test vector", () => {
    const signed = signAwsV4Request({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      credentials: {
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      },
      region: "us-east-1",
      headers: { range: "bytes=0-9" },
      now: new Date("2013-05-24T00:00:00Z"),
    });
    expect(signed.amzDate).toBe("20130524T000000Z");
    expect(signed.scope).toBe("20130524/us-east-1/s3/aws4_request");
    expect(signed.signature).toBe(
      "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
    expect(signed.authorization).toContain(
      "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date",
    );
    expect(signed.canonicalRequest).toContain(
      "x-amz-content-sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  test("round-trips bundles between replicas against a mock bucket", async () => {
    const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
    const a = replica("alice");
    const b = replica("bob");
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

    const transportA = new S3ObjectSyncTransport({
      bucket: "test-bucket",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "secretEXAMPLE",
      region: "us-east-1",
      endpoint: "http://minio.test",
      scopeId,
      replicaId: "replica-a",
      fetch: fetchImpl,
      sleep: async () => {},
      now: () => 1_000,
    });
    const transportB = new S3ObjectSyncTransport({
      bucket: "test-bucket",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "secretEXAMPLE",
      region: "us-east-1",
      endpoint: "http://minio.test",
      scopeId,
      replicaId: "replica-b",
      fetch: fetchImpl,
      sleep: async () => {},
      now: () => 2_000,
    });

    await seed(a.engine, a.signer, "s3 replicated fact");
    const pushed: SyncPushOutcome = await transportA.push(
      a.engine.exportSyncBundle(scopeId, 0, a.signer),
      { exporter: exporterDescriptor(a.signer) },
    );
    expect(pushed.seq).toBeGreaterThan(0);
    expect(
      authorizations.every((header) =>
        /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=.*x-amz-content-sha256.*, Signature=[0-9a-f]{64}$/.test(
          header,
        ),
      ),
    ).toBe(true);

    const pulled: SyncPullOutcome = await transportB.pull();
    expect(pulled.bundles).toHaveLength(1);
    b.engine.registerPrincipal({ ...a.signer, privateKeyPem: "" });
    const result = await b.engine.importSyncBundle(pulled.bundles[0]!.bundle, b.signer);
    expect(result.signatureValid).toBe(true);
    expect(b.engine.listEvidence(scopeId)).toHaveLength(1);

    // B applies a deletion, publishes a receipt; A can read it back.
    b.engine.forget({ evidenceId: b.engine.listEvidence(scopeId)[0]!.id, reason: "s3 erase" }, b.signer);
    const tombstone = (b.engine.exportSyncBundle(scopeId, 0, b.signer) as SyncBundle).tombstones[0]!;
    const receipt = createDeletionReceipt(
      {
        tombstoneId: tombstone.id,
        scopeId,
        valueHash: tombstone.valueHash,
        replicaId: "replica-b",
        transport: "s3",
        seq: tombstone.seq,
        appliedAt: 2_000,
      },
      b.signer,
    );
    expect(await transportB.publishReceipt(receipt)).toBe(true);
    const received = (await transportA.pull()).receipts;
    expect(received).toHaveLength(1);
    expect(verifyDeletionReceipt(received[0]!, b.signer.publicKeyPem)).toBe(true);
  });
});

describe("ReplicaSyncCoordinator", () => {
  test("refuses cross-region sync when residency forbids the target", async () => {
    const a = replica("alice");
    const dir = tempDir("cortex-sync-residency-");
    const transport = new FilesystemSyncTransport({
      dir,
      replicaId: "replica-a",
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      region: "us-east-1",
    });
    const coordinator = new ReplicaSyncCoordinator({
      engine: a.engine,
      replicaId: "replica-a",
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      signer: a.signer,
      transports: [transport],
      residency: { allowedRegions: ["eu-central-1"], requireSignedReceipts: true },
    });

    let error: unknown;
    try {
      await coordinator.run();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("sync.residency_violation");
    expect((await transport.pull()).bundles).toEqual([]);
  });

  test("start() runs cycles on an interval and stop() halts them", async () => {
    const a = replica("alice");
    const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
    let pushes = 0;
    const transport: SyncTransport = {
      kind: "memory",
      name: "memory",
      region: "eu-central-1",
      scopeId,
      replicaId: "replica-a",
      supportsReceipts: true,
      async push(): Promise<SyncPushOutcome> {
        pushes += 1;
        return { seq: 0, hash: "00" };
      },
      async pull(): Promise<SyncPullOutcome> {
        return { bundles: [], receipts: [], watermark: 0 };
      },
      async publishReceipt(): Promise<boolean> {
        return true;
      },
    };
    const coordinator = new ReplicaSyncCoordinator({
      engine: a.engine,
      replicaId: "replica-a",
      scopeId,
      signer: a.signer,
      transports: [transport],
      direction: "push",
      intervalMs: 10,
    });

    coordinator.start();
    await sleep(40);
    coordinator.stop();
    const seen = pushes;
    expect(seen).toBeGreaterThanOrEqual(2);
    await sleep(40);
    expect(pushes).toBe(seen);
  });
});

describe("coerceSyncBundle", () => {
  test("keeps D1 signed temporal boundaries so the exporter signature verifies", async () => {
    const { engine, signer } = replica("coerce");
    const evidenceId = await seed(engine, signer, "coercion keeps the signed boundary");
    const belief = await engine.assertBelief(
      {
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        kind: "fact",
        claimKey: "coerce.claim",
        content: "coercion keeps the signed boundary",
        derivedFrom: [evidenceId],
      },
      signer,
    );
    // A superseded row carries a numeric signed boundary: exactly the value a
    // transport must not drop, because the exporter's signature covers it.
    const boundary = 1_700_000_000_000;
    engine.db
      .prepare("UPDATE beliefs SET signed_invalid_at = ?, signed_invalid_at_set = 1 WHERE id = ?")
      .run(boundary, belief.id);

    const bundle = engine.exportSyncBundle(DEFAULT_PRIVATE_SCOPE_ID, 0, signer);
    expect(bundle.signedTemporalBoundaries).toEqual([{ beliefId: belief.id, invalidAt: boundary }]);

    // Coercion runs on the wire JSON, never on the in-memory object.
    const coerced = coerceSyncBundle(JSON.parse(JSON.stringify(bundle)) as unknown);
    expect(coerced.signedTemporalBoundaries).toEqual(bundle.signedTemporalBoundaries);
    const { signature, ...body } = coerced;
    expect(typeof signature).toBe("string");
    expect(verifySignature(canonicalize(body), signature as string, signer.publicKeyPem)).toBe(
      true,
    );

    // The import path agrees, and the boundary lands on the replica.
    const peer = new CortexEngine();
    cleanups.push(() => peer.close());
    const peerSigner = generateKeypair("human:coerce-peer", "human");
    peer.registerPrincipal(peerSigner);
    peer.registerPrincipal({ ...signer, privateKeyPem: "" });
    const imported = await peer.importSyncBundle(coerced, peerSigner);
    expect(imported.signatureValid).toBe(true);
    expect(imported.beliefsImported).toBe(1);
    const row = peer.db
      .prepare("SELECT signed_invalid_at, signed_invalid_at_set FROM beliefs WHERE id = ?")
      .get(belief.id) as { signed_invalid_at: number | null; signed_invalid_at_set: number };
    expect(row.signed_invalid_at).toBe(boundary);
    expect(row.signed_invalid_at_set).toBe(1);
  }, 30_000);
});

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
