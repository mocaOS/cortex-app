import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  FilesystemSyncTransport,
  ReplicaSyncCoordinator,
  S3ObjectSyncTransport,
  countBundleRecords,
  exporterDescriptor,
  verifyDeletionReceipt,
  type DeletionReceipt,
  type SyncTransport,
} from "../src/index.ts";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type TransportKind = "fs" | "s3";
type SabotageMode = "missing" | "corrupt";

const SCOPE_ID = DEFAULT_PRIVATE_SCOPE_ID;
const REGION = "eu-central-1";
const NOW = 1_700_000_000_000;

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Peer {
  replicaId: string;
  engine: CortexEngine;
  signer: PrincipalKeypair;
}

function makePeer(replicaId: string, label: string): Peer {
  const engine = new CortexEngine({ now: () => NOW });
  cleanups.push(() => engine.close());
  const signer = generateKeypair(`human:${label}`, "human");
  engine.registerPrincipal(signer);
  return { replicaId, engine, signer };
}

function makeMockS3() {
  const objects = new Map<string, string>();
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
    );
    const method = (init?.method ?? "GET").toUpperCase();
    const key = decodeURIComponent(url.pathname).replace(/^\/test-bucket\//, "");
    if (method === "PUT") {
      objects.set(key, String(init?.body ?? ""));
      return new Response("", { status: 200 });
    }
    if (method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const keys = [...objects.keys()].filter((candidate) => candidate.startsWith(prefix));
      const xml =
        `<ListBucketResult><IsTruncated>false</IsTruncated>` +
        keys.map((candidate) => `<Contents><Key>${candidate}</Key></Contents>`).join("") +
        `</ListBucketResult>`;
      return new Response(xml, { status: 200 });
    }
    if (method === "GET") {
      const body = objects.get(key);
      if (body === undefined) return new Response("", { status: 404 });
      return new Response(body, { status: 200 });
    }
    return new Response("", { status: 405 });
  };
  return { objects, fetchImpl };
}

function corruptBundleBody(body: string): string {
  const parsed = JSON.parse(body) as Record<string, unknown>;
  parsed["evidence"] = [];
  return JSON.stringify(parsed);
}

function makeTransport(
  kind: TransportKind,
  peer: Peer,
  state: { dir?: string; s3?: ReturnType<typeof makeMockS3> },
): SyncTransport {
  if (kind === "fs") {
    return new FilesystemSyncTransport({
      dir: state.dir as string,
      replicaId: peer.replicaId,
      scopeId: SCOPE_ID,
      region: REGION,
      now: () => NOW,
    });
  }
  return new S3ObjectSyncTransport({
    bucket: "test-bucket",
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "secretEXAMPLE",
    region: REGION,
    endpoint: "http://minio.test",
    scopeId: SCOPE_ID,
    replicaId: peer.replicaId,
    ...(state.s3 ? { fetch: state.s3.fetchImpl } : {}),
    sleep: async () => {},
    now: () => NOW,
  });
}

function beliefProjection(belief: NonNullable<ReturnType<CortexEngine["getBelief"]>>) {
  return {
    id: belief.id,
    scopeId: belief.scopeId,
    kind: belief.kind,
    claimKey: belief.claimKey,
    content: belief.content,
    standing: belief.standing,
    authorPrincipalId: belief.authorPrincipalId,
    payloadHash: belief.payloadHash,
    signature: belief.signature,
  };
}

async function runPositiveControl(kind: TransportKind, sabotage: SabotageMode): Promise<void> {
  const dir = kind === "fs" ? tempDir("cortex-positive-retry-") : undefined;
  const s3 = kind === "s3" ? makeMockS3() : undefined;
  const store = { dir, s3 };

  const a = makePeer("replica-a", "alice");
  const b = makePeer("replica-b", "bob");
  const c = makePeer("replica-c", "carol");

  // Peer A: one kept evidence+belief pair and one deleted record (tombstone).
  const evidenceA = await a.engine.recordEvidence(
    { scopeId: SCOPE_ID, content: "peer-a durable fact", sourceClass: "test" },
    a.signer,
  );
  const beliefA = await a.engine.assertBelief(
    {
      scopeId: SCOPE_ID,
      kind: "fact",
      claimKey: "positive.peer-a",
      content: "Peer A's signed belief must survive the retry.",
      derivedFrom: [evidenceA.id],
    },
    a.signer,
  );
  const deletedA = await a.engine.recordEvidence(
    { scopeId: SCOPE_ID, content: "peer-a deletion payload", sourceClass: "test" },
    a.signer,
  );
  a.engine.forget(
    { evidenceId: deletedA.id, reason: "positive-control retry fixture", cryptoShred: true },
    a.signer,
  );

  // Peer B: same shape, independent author and deletion.
  const evidenceB = await b.engine.recordEvidence(
    { scopeId: SCOPE_ID, content: "peer-b durable fact", sourceClass: "test" },
    b.signer,
  );
  const beliefB = await b.engine.assertBelief(
    {
      scopeId: SCOPE_ID,
      kind: "fact",
      claimKey: "positive.peer-b",
      content: "Peer B's signed belief must survive the retry.",
      derivedFrom: [evidenceB.id],
    },
    b.signer,
  );
  const deletedB = await b.engine.recordEvidence(
    { scopeId: SCOPE_ID, content: "peer-b deletion payload", sourceClass: "test" },
    b.signer,
  );
  b.engine.forget(
    { evidenceId: deletedB.id, reason: "positive-control retry fixture", cryptoShred: true },
    b.signer,
  );

  const bundleA = a.engine.exportSyncBundle(SCOPE_ID, 0, a.signer);
  const bundleB = b.engine.exportSyncBundle(SCOPE_ID, 0, b.signer);
  expect(bundleA.tombstones.length).toBeGreaterThan(0);
  expect(bundleB.tombstones.length).toBeGreaterThan(0);
  expect(bundleA.signature).toBeDefined();
  expect(bundleB.signature).toBeDefined();

  const transportA = makeTransport(kind, a, store);
  const transportB = makeTransport(kind, b, store);
  const transportC = makeTransport(kind, c, store);

  await transportA.push(bundleA, { exporter: exporterDescriptor(a.signer) });
  await transportB.push(bundleB, { exporter: exporterDescriptor(b.signer) });

  // Locate the object the consumer's pull will visit *second* and sabotage it.
  let restore: () => void;
  let sabotageObject: () => void;
  if (kind === "fs") {
    const pointerFiles = readdirSync(join(dir as string, "peers")).filter((file) =>
      file.endsWith(".json"),
    );
    expect(pointerFiles).toHaveLength(2);
    const orderedPointers = pointerFiles.map(
      (file) =>
        JSON.parse(readFileSync(join(dir as string, "peers", file), "utf8")) as {
          replicaId: string;
          object: string;
        },
    );
    const second = orderedPointers[1]!;
    const objectPath = join(dir as string, "objects", `${second.object}.json`);
    const originalBody = readFileSync(objectPath, "utf8");
    restore = () => writeFileSync(objectPath, originalBody, "utf8");
    sabotageObject = () => {
      if (sabotage === "missing") rmSync(objectPath);
      else writeFileSync(objectPath, corruptBundleBody(originalBody), "utf8");
    };
  } else {
    const latestKeys = [...(s3 as ReturnType<typeof makeMockS3>).objects.keys()].filter((key) =>
      key.endsWith("/latest.json"),
    );
    expect(latestKeys).toHaveLength(2);
    const secondPointer = JSON.parse(
      (s3 as ReturnType<typeof makeMockS3>).objects.get(latestKeys[1]!) as string,
    ) as { replicaId: string; key: string };
    const objectKey = secondPointer.key;
    const originalBody = (s3 as ReturnType<typeof makeMockS3>).objects.get(objectKey) as string;
    restore = () => {
      (s3 as ReturnType<typeof makeMockS3>).objects.set(objectKey, originalBody);
    };
    sabotageObject = () => {
      if (sabotage === "missing") (s3 as ReturnType<typeof makeMockS3>).objects.delete(objectKey);
      else
        (s3 as ReturnType<typeof makeMockS3>).objects.set(
          objectKey,
          corruptBundleBody(originalBody),
        );
    };
  }

  const coordinatorC = new ReplicaSyncCoordinator({
    engine: c.engine,
    replicaId: c.replicaId,
    scopeId: SCOPE_ID,
    signer: c.signer,
    transports: [transportC],
    residency: { allowedRegions: [REGION], requireSignedReceipts: true },
    peerPrincipals: [a.signer, b.signer],
    now: () => NOW,
  });

  sabotageObject();

  // First pull: fails on the second peer object before returning any bundles.
  const failed = await coordinatorC.run("pull");
  expect(failed).toHaveLength(1);
  expect(failed[0]!.errors.length).toBeGreaterThan(0);
  expect(failed[0]!.errors.join("\n")).toContain(
    sabotage === "missing" ? "missing bundle" : "failed content addressing",
  );
  expect(failed[0]!.pulled).toBe(0);
  expect(c.engine.listBeliefs(SCOPE_ID)).toHaveLength(0);
  expect(c.engine.listEvidence(SCOPE_ID)).toHaveLength(0);

  // Restore the object; no peer commits, pushes, or bundle changes occur here.
  restore();

  // Retry on the exact same consumer transport + coordinator instance.
  const retried = await coordinatorC.run("pull");
  expect(retried).toHaveLength(1);
  expect(retried[0]!.errors).toEqual([]);
  expect(retried[0]!.pulled).toBe(countBundleRecords(bundleA) + countBundleRecords(bundleB));

  // Both peers' kept evidence and signed beliefs are durably present and match.
  expect(
    c.engine
      .listEvidence(SCOPE_ID)
      .map((record) => record.id)
      .sort(),
  ).toEqual([evidenceA.id, evidenceB.id].sort());
  expect(c.engine.getEvidence(evidenceA.id)?.content).toBe("peer-a durable fact");
  expect(c.engine.getEvidence(evidenceB.id)?.content).toBe("peer-b durable fact");

  for (const [peer, beliefId] of [
    [a, beliefA.id],
    [b, beliefB.id],
  ] as const) {
    const remote = peer.engine.getBelief(beliefId);
    const local = c.engine.getBelief(beliefId);
    expect(remote).toBeDefined();
    expect(local).toBeDefined();
    expect(beliefProjection(local!)).toEqual(beliefProjection(remote!));
  }
  expect(
    c.engine
      .listBeliefs(SCOPE_ID)
      .map((belief) => belief.id)
      .sort(),
  ).toEqual([beliefA.id, beliefB.id].sort());

  // Both tombstones are durable in the consumer's store and covered by signed receipts.
  const tombstones = [...bundleA.tombstones, ...bundleB.tombstones];
  const consumerTombstoneIds = new Set(
    c.engine
      .exportSyncBundle(SCOPE_ID, 0, c.signer)
      .tombstones.map((tombstone) => tombstone.id),
  );
  for (const tombstone of tombstones) {
    expect(consumerTombstoneIds.has(tombstone.id)).toBe(true);
  }
  expect(retried[0]!.receiptsPublished).toBe(tombstones.length);

  // A peer transport observes the consumer's signed receipts and they bind exactly.
  const observed = await transportA.pull();
  const receiptsByTombstone = new Map<string, DeletionReceipt>();
  for (const receipt of observed.receipts) {
    if (receipt.replicaId === c.replicaId) receiptsByTombstone.set(receipt.tombstoneId, receipt);
  }
  for (const tombstone of tombstones) {
    const receipt = receiptsByTombstone.get(tombstone.id);
    expect(receipt).toBeDefined();
    expect(receipt!.scopeId).toBe(SCOPE_ID);
    expect(receipt!.valueHash).toBe(tombstone.valueHash);
    expect(receipt!.replicaId).toBe(c.replicaId);
    expect(receipt!.transport).toBe(kind);
    expect(receipt!.signedBy).toBe(c.signer.principalId);
    expect(verifyDeletionReceipt(receipt!, c.signer.publicKeyPem)).toBe(true);
  }
}

describe("positive control: retry after a peer object is restored", () => {
  for (const kind of ["fs", "s3"] as const) {
    for (const sabotage of ["missing", "corrupt"] as const) {
      test(`${kind} transport imports both peers after ${sabotage} object is restored`, async () => {
        await runPositiveControl(kind, sabotage);
      }, 30_000);
    }
  }
});
