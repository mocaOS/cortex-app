import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  FilesystemSyncTransport,
  ReplicaSyncCoordinator,
  S3ObjectSyncTransport,
} from "../src/index.ts";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Kind = "fs" | "s3";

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

async function seed(engine: CortexEngine, signer: PrincipalKeypair, content: string): Promise<void> {
  await engine.recordEvidence(
    { scopeId: DEFAULT_PRIVATE_SCOPE_ID, content, sourceClass: "test" },
    signer,
  );
}

interface MeshContext {
  dir?: string;
  bucket?: Map<string, string>;
  fetchImpl?: FetchLike;
}

function makeMesh(kind: Kind): MeshContext {
  if (kind === "fs") return { dir: tempDir("cortex-sync-negative-fs-") };
  const bucket = new Map<string, string>();
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
    );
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
  return { bucket, fetchImpl };
}

function makeTransport(
  kind: Kind,
  ctx: MeshContext,
  replicaId: string,
): FilesystemSyncTransport | S3ObjectSyncTransport {
  if (kind === "fs") {
    return new FilesystemSyncTransport({
      dir: ctx.dir as string,
      replicaId,
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      region: "eu-central-1",
      now: () => 1_000,
    });
  }
  return new S3ObjectSyncTransport({
    bucket: "test-bucket",
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "secretEXAMPLE",
    region: "eu-central-1",
    endpoint: "http://minio.test",
    scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    replicaId,
    fetch: ctx.fetchImpl as FetchLike,
    sleep: async () => {},
    now: () => 1_000,
  });
}

describe("negative counterexample: failed import must not consume a peer bundle", () => {
  for (const kind of ["fs", "s3"] as const) {
    test(`${kind}: import failure leaves peer-b unconsumed; a later pull retries and succeeds once`, async () => {
      const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
      const ctx = makeMesh(kind);
      const a = replica("alice");
      const b = replica("bob");
      await seed(a.engine, a.signer, `${kind} peer-b bundle that must be retried`);

      const transportA = makeTransport(kind, ctx, "replica-a");
      const transportB = makeTransport(kind, ctx, "replica-b");
      const coordinatorA = new ReplicaSyncCoordinator({
        engine: a.engine,
        replicaId: "replica-a",
        scopeId,
        signer: a.signer,
        transports: [transportA],
        direction: "push",
      });
      const coordinatorB = new ReplicaSyncCoordinator({
        engine: b.engine,
        replicaId: "replica-b",
        scopeId,
        signer: b.signer,
        transports: [transportB],
        direction: "pull",
        peerPrincipals: [a.signer],
      });

      const pushed = await coordinatorA.run("push");
      expect(pushed[0]?.errors).toEqual([]);
      expect(pushed[0]?.pushed).toBeGreaterThan(0);

      // Inject a verification/import failure on peer-b's bundle during B's pull.
      const originalImport = b.engine.importSyncBundle.bind(b.engine);
      const enginePatch = b.engine as unknown as {
        importSyncBundle: typeof originalImport;
      };
      let failNextImport = true;
      enginePatch.importSyncBundle = async (bundle, signer) => {
        if (failNextImport) {
          failNextImport = false;
          throw new CortexError(
            "sync.invalid_signature",
            "simulated verification failure on peer-b bundle",
          );
        }
        return originalImport(bundle, signer);
      };

      const failed = await coordinatorB.run("pull");
      expect(failed[0]?.errors.join(" ")).toContain("simulated verification failure");
      expect(failed[0]?.pulled).toBe(0);
      expect(b.engine.listEvidence(scopeId)).toHaveLength(0);

      // Recovery control: restore import. The next pull MUST still see peer-b's
      // unconsumed bundle, import it, and apply the evidence.
      enginePatch.importSyncBundle = originalImport;
      const retried = await coordinatorB.run("pull");
      expect(retried[0]?.errors).toEqual([]);
      expect(retried[0]?.pulled).toBeGreaterThan(0);
      expect(b.engine.listEvidence(scopeId)).toHaveLength(1);

      // Matched positive control: a *successful* import consumes the cursor,
      // so the immediately following pull does not re-deliver the bundle.
      const settled = await coordinatorB.run("pull");
      expect(settled[0]?.errors).toEqual([]);
      expect(settled[0]?.pulled).toBe(0);
      expect(b.engine.listEvidence(scopeId)).toHaveLength(1);
      expect((await transportB.pull()).bundles).toEqual([]);
    });
  }
});
