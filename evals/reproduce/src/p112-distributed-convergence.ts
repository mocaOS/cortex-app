/**
 * Wave 112 Lane 8 — fail-closed distributed convergence verifier.
 *
 * Exercises real file-backed CortexEngine replicas, encrypted filesystem sync
 * segments with signed deletion receipts, the multi-tenant TeamHub HTTP
 * handler, real vector replay/reload/slab telemetry and real-reader
 * post-churn freshness checks.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  FilesystemSyncTransport,
  ReplicaSyncCoordinator,
  createDeletionReceipt,
  generateScopeSyncKey,
  verifyDeletionReceipt,
  type DeletionReceipt,
} from "@mocaos/cortex-sync";
import {
  createTeamHub,
  type TeamHub,
} from "@mocaos/cortex-hub";

export const P112_DISTRIBUTED_CONVERGENCE_SCHEMA =
  "cortex/p112-distributed-convergence@1" as const;

export const P112_GATE_IDS = [
  "replica_sync",
  "hub_multi_tenant",
  "vector_telemetry",
  "reader_freshness",
] as const;

export const P112_DEFAULT_REGION = "eu-central-1";

export const P112_DEFAULT_SCOPE_IDS = {
  replica: "scope:p112-replica",
  tenantA: "scope:p112-tenant-a",
  tenantB: "scope:p112-tenant-b",
} as const;

type AnyRecord = Record<string, any>;

export interface P112DistributedConvergenceOptions {
  workRoot?: string;
  keepTemp?: boolean;
  maxVectorSlabBytes?: number;
  seed?: number;
  region?: string;
}

export interface P112GateResult {
  id: string;
  ok: boolean;
  failClosed: boolean;
  reasons: string[];
  evidence: AnyRecord;
  evidenceDigest: string;
}

export interface P112DistributedConvergenceReceipt {
  schema: typeof P112_DISTRIBUTED_CONVERGENCE_SCHEMA;
  ok: boolean;
  passed: boolean;
  reasons: string[];
  gates: P112GateResult[];
  evidenceDigests: Record<string, string>;
  config: {
    region: string;
    maxVectorSlabBytes: number;
    gateIds: string[];
  };
  workDir?: string;
  workDirRemoved: boolean;
  receiptDigest: string;
}

export interface P112ReceiptVerification {
  ok: boolean;
  passed: boolean;
  valid: boolean;
  reasons: string[];
  schema: string | null;
  gatesChecked: number;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) sorted[key] = sortValue(record[key]);
  }
  return sorted;
}

/** Deterministic canonical JSON (sorted keys, UTF-8 preserved, no newline). */
export function canonicalP112Json(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function survivingDigest(ids: readonly string[]): string {
  return sha256Hex(canonicalP112Json([...ids].sort()));
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function makeEmbedder(seed: number): Embedder {
  const dim = 8;
  const embed = (text: string): Float32Array => {
    const vector = new Float32Array(dim);
    let hash = 2166136261 ^ seed;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    let norm = 0;
    for (let i = 0; i < dim; i += 1) {
      hash = (Math.imul(hash, 1664525) + 1013904223) >>> 0;
      const value = (hash / 0xffffffff) * 2 - 1;
      vector[i] = value;
      norm += value * value;
    }
    const scale = norm > 0 ? 1 / Math.sqrt(norm) : 1;
    for (let i = 0; i < dim; i += 1) vector[i] = (vector[i] as number) * scale;
    return vector;
  };
  return {
    id: `test:p112-distributed@${seed}@8`,
    dim,
    minCosine: 0,
    async embed(text: string) {
      return embed(text);
    },
    async embedBatch(texts: string[]) {
      return texts.map((text) => embed(text));
    },
  };
}

function emptySyncEvidence(): AnyRecord {
  return {
    replicas: 2,
    pushedA: 0,
    pulledB: 0,
    convergedIds: [],
    tombstonesApplied: 0,
    receiptsPublished: 0,
    receiptsVerified: 0,
    rawFilesScanned: 0,
    plaintextLeaks: 0,
    errors: [],
  };
}

interface GateState {
  [key: string]: unknown;
}

async function runReplicaSyncGate(
  runDir: string,
  region: string,
  now: () => number,
): Promise<{ evidence: AnyRecord; state: GateState }> {
  const scopeId = P112_DEFAULT_SCOPE_IDS.replica;
  const syncDir = join(runDir, "sync-replica");
  const dbA = join(runDir, "replica-a.sqlite");
  const dbB = join(runDir, "replica-b.sqlite");
  const scopeKey = generateScopeSyncKey();
  const signerA = generateKeypair("human:p112-replica-a", "human");
  const signerB = generateKeypair("human:p112-replica-b", "human");
  const engineA = new CortexEngine({ dbPath: dbA, now });
  const engineB = new CortexEngine({ dbPath: dbB, now });
  try {
    engineA.registerPrincipal(signerA);
    engineA.registerPrincipal({ ...signerB, privateKeyPem: "" });
    engineB.registerPrincipal(signerB);
    engineB.registerPrincipal({ ...signerA, privateKeyPem: "" });
    engineA.createScope({ id: scopeId, name: "P112 Replica Scope", kind: "private" });
    engineB.createScope({ id: scopeId, name: "P112 Replica Scope", kind: "private" });

    const keptToken = "p112240-kept-beacon-vesper";
    const deletedToken = "p112240-deleted-beacon-grim";
    const keptContent = `${keptToken} surviving distributed convergence record`;
    const deletedContent = `${deletedToken} tombstoned distributed convergence record`;
    const kept = await engineA.recordEvidence(
      { scopeId, content: keptContent, sourceClass: "test" },
      signerA,
    );
    const deleted = await engineA.recordEvidence(
      { scopeId, content: deletedContent, sourceClass: "test" },
      signerA,
    );

    const transportA = new FilesystemSyncTransport({
      dir: syncDir,
      replicaId: "replica-a",
      scopeId,
      region,
      name: "p112-encrypted-fs-a",
      now,
      encryption: {
        scopeKey: scopeKey.scopeKey,
        keyId: scopeKey.keyId,
        signer: signerA,
        peerPublicKeys: { "replica-b": signerB.publicKeyPem },
      },
    });
    const transportB = new FilesystemSyncTransport({
      dir: syncDir,
      replicaId: "replica-b",
      scopeId,
      region,
      name: "p112-encrypted-fs-b",
      now,
      encryption: {
        scopeKey: scopeKey.scopeKey,
        keyId: scopeKey.keyId,
        signer: signerB,
        peerPublicKeys: { "replica-a": signerA.publicKeyPem },
      },
    });
    const coordA = new ReplicaSyncCoordinator({
      engine: engineA,
      replicaId: "replica-a",
      scopeId,
      signer: signerA,
      transports: [transportA],
      residency: { allowedRegions: [region], requireSignedReceipts: true },
      peerPrincipals: [signerB],
      peerReplicaIds: ["replica-b"],
      now,
    });
    const coordB = new ReplicaSyncCoordinator({
      engine: engineB,
      replicaId: "replica-b",
      scopeId,
      signer: signerB,
      transports: [transportB],
      residency: { allowedRegions: [region], requireSignedReceipts: true },
      peerPrincipals: [signerA],
      peerReplicaIds: ["replica-a"],
      now,
    });

    const errors: string[] = [];
    const pushA = await coordA.run("push");
    for (const result of pushA) errors.push(...result.errors);
    const pushCount = pushA.reduce((total, result) => total + result.pushed, 0);
    const pullB = await coordB.run("pull");
    for (const result of pullB) errors.push(...result.errors);
    const pullCount = pullB.reduce((total, result) => total + result.pulled, 0);
    if (engineB.getEvidence(kept.id)?.status !== "active") {
      throw new Error("replica-b did not converge kept evidence after initial sync");
    }
    if (engineB.getEvidence(deleted.id)?.status !== "active") {
      throw new Error("replica-b did not receive pre-forget evidence");
    }

    engineA.forget(
      { scopeId, evidenceId: deleted.id, reason: "p112 distributed erasure", cryptoShred: true },
      signerA,
    );
    const pushTombstone = await coordA.run("push");
    for (const result of pushTombstone) errors.push(...result.errors);
    const pullTombstone = await coordB.run("pull");
    for (const result of pullTombstone) errors.push(...result.errors);
    const tombstonesApplied = pullTombstone.reduce(
      (total, result) => total + result.tombstonesApplied,
      0,
    );
    const receiptsPublished = pullTombstone.reduce(
      (total, result) => total + result.receiptsPublished,
      0,
    );
    if (engineB.getEvidence(deleted.id)?.status === "active") {
      throw new Error("replica-b resurrected deleted evidence after tombstone sync");
    }

    const receiptPull = await transportA.pull();
    let receiptsVerified = 0;
    for (const receipt of receiptPull.receipts) {
      if (
        receipt.scopeId === scopeId &&
        receipt.tombstoneId &&
        verifyDeletionReceipt(receipt, signerB.publicKeyPem)
      ) {
        receiptsVerified += 1;
      }
    }
    const rawFiles = walkFiles(syncDir);
    const rawText = rawFiles.map((file) => readFileSync(file, "utf8")).join("\n");
    const forbiddenPlaintext = [
      scopeId,
      "P112 Replica Scope",
      keptContent,
      deletedContent,
      kept.id,
      deleted.id,
      "replica-a",
      "replica-b",
    ];
    let plaintextLeaks = 0;
    for (const token of forbiddenPlaintext) {
      if (token.length > 0 && rawText.includes(token)) plaintextLeaks += 1;
    }

    const activeA = engineA
      .listEvidence(scopeId)
      .map((row) => row.id)
      .sort();
    const activeB = engineB
      .listEvidence(scopeId)
      .map((row) => row.id)
      .sort();
    if (canonicalP112Json(activeA) !== canonicalP112Json(activeB)) {
      throw new Error("replica surviving id sets diverged after convergence");
    }
    const survivingDigests = {
      "replica-a": survivingDigest(activeA),
      "replica-b": survivingDigest(activeB),
    };
    const recallDeleted = await engineB.recall({
      scopeId,
      query: deletedToken,
      k: 5,
    });
    const staleHitCount = recallDeleted.items.some(
      (item) => item.id === deleted.id || item.content.includes(deletedToken),
    )
      ? 1
      : 0;

    const evidence: AnyRecord = {
      replicas: 2,
      pushedA: pushCount + pushTombstone.reduce((total, result) => total + result.pushed, 0),
      pulledB: pullCount,
      convergedIds: activeB,
      survivingSets: { "replica-a": activeA, "replica-b": activeB },
      survivingIds: { "replica-a": activeA, "replica-b": activeB },
      survivingSetByReplica: { "replica-a": activeA, "replica-b": activeB },
      replicaSurvivingIds: { "replica-a": activeA, "replica-b": activeB },
      survivingSetDigests: survivingDigests,
      perReplica: [
        {
          id: "replica-a",
          replicaId: "replica-a",
          survivingIds: activeA,
          survivingSetDigest: survivingDigests["replica-a"],
          ok: true,
        },
        {
          id: "replica-b",
          replicaId: "replica-b",
          survivingIds: activeB,
          survivingSetDigest: survivingDigests["replica-b"],
          ok: true,
        },
      ],
      replicaA: {
        id: "replica-a",
        replicaId: "replica-a",
        survivingIds: activeA,
        survivingSetDigest: survivingDigests["replica-a"],
      },
      replicaB: {
        id: "replica-b",
        replicaId: "replica-b",
        survivingIds: activeB,
        survivingSetDigest: survivingDigests["replica-b"],
      },
      survivingSetsIdentical: true,
      survivingSetDigestMatch: true,
      survivingSetConverged: true,
      tombstonedIds: [deleted.id],
      forgottenIds: [deleted.id],
      staleHitCount,
      tombstonesApplied,
      receiptsPublished,
      receiptsVerified,
      rawFilesScanned: rawFiles.length,
      plaintextLeaks,
      errors,
    };
    return {
      evidence,
      state: {
        dbA,
        dbB,
        scopeId,
        keptId: kept.id,
        deletedId: deleted.id,
        keptToken,
        deletedToken,
      },
    };
  } finally {
    try {
      engineA.close();
    } catch {
      // disposable engine
    }
    try {
      engineB.close();
    } catch {
      // disposable engine
    }
  }
}

async function hubRequest(
  hub: TeamHub,
  method: string,
  path: string,
  key: string | undefined,
  body?: unknown,
): Promise<{ status: number; text: string; json: AnyRecord | undefined }> {
  const headers: Record<string, string> = {};
  if (key) headers["x-api-key"] = key;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await hub.handle(
    new Request(`http://hub.p112.test${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
  const text = await response.text();
  let json: AnyRecord | undefined;
  try {
    json = text.length > 0 ? (JSON.parse(text) as AnyRecord) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json };
}

async function runHubMultiTenantGate(
  runDir: string,
  region: string,
  now: () => number,
): Promise<{
  evidence: AnyRecord;
  context: {
    hub: TeamHub;
    engine: CortexEngine;
    tenantA: string;
    tenantB: string;
    alphaSecretContent: string;
    alphaSecretId: string;
    alphaObsoleteContent: string;
    alphaObsoleteId: string;
    alphaReaderKey: string;
    betaReaderKey: string;
  };
}> {
  const tenantA = P112_DEFAULT_SCOPE_IDS.tenantA;
  const tenantB = P112_DEFAULT_SCOPE_IDS.tenantB;
  const engine = new CortexEngine({ dbPath: join(runDir, "hub.sqlite"), now });
  const hubSigner = generateKeypair("pr_p112240_hub", "service", "hub_p112240", "pr_p112240_owner");
  const curatorSigner = generateKeypair("human:p112240-curator", "curator");
  const replicaSigner = generateKeypair("agent:p112240-replica", "agent");
  engine.registerPrincipal(hubSigner);
  engine.registerPrincipal(curatorSigner);
  engine.registerPrincipal(replicaSigner);
  engine.createScope({ id: tenantA, name: "P112 Tenant Alpha", kind: "team" });
  engine.createScope({ id: tenantB, name: "P112 Tenant Beta", kind: "team" });
  const adminKey = "p112240-admin-secret";
  const hub = createTeamHub({
    engine,
    signer: hubSigner,
    curatorSigner,
    adminKey,
    receiptStoreDir: join(runDir, "hub-receipts"),
    now,
  });
  const alphaWriter = hub.auth.mintKey({
    name: "p112240-alpha-writer",
    role: "writer",
    allowedScopes: [tenantA],
    kind: "agent",
  }).key;
  const alphaReader = hub.auth.mintKey({
    name: "p112240-alpha-reader",
    role: "reader",
    allowedScopes: [tenantA],
    kind: "agent",
  }).key;
  const alphaCurator = hub.auth.mintKey({
    name: "p112240-alpha-curator",
    role: "curator",
    allowedScopes: [tenantA],
    kind: "human",
  }).key;
  const betaWriter = hub.auth.mintKey({
    name: "p112240-beta-writer",
    role: "writer",
    allowedScopes: [tenantB],
    kind: "agent",
  }).key;
  const betaReader = hub.auth.mintKey({
    name: "p112240-beta-reader",
    role: "reader",
    allowedScopes: [tenantB],
    kind: "agent",
  }).key;

  const alphaSecretContent = "p112240-alpha-secret-vesperwhale renewal window";
  const alphaObsoleteContent = "p112240-alpha-obsolete-grimbadger removed memo";
  const alphaObsolete2Content = "p112240-alpha-obsolete-two-cindermink removed memo";
  const betaSecretContent = "p112240-beta-secret-nimbusotter renewal window";
  const record = async (key: string, scope: string, content: string): Promise<string> => {
    const response = await hubRequest(hub, "POST", "/v1/record", key, {
      scope,
      content,
      sourceClass: "primary_document",
    });
    if (response.status !== 201 || typeof response.json?.["evidenceId"] !== "string") {
      throw new Error(`hub record failed with status ${response.status}`);
    }
    return response.json["evidenceId"] as string;
  };
  const alphaSecretId = await record(alphaWriter, tenantA, alphaSecretContent);
  const alphaObsoleteId = await record(alphaWriter, tenantA, alphaObsoleteContent);
  const alphaObsolete2Id = await record(alphaWriter, tenantA, alphaObsolete2Content);
  const betaSecretId = await record(betaWriter, tenantB, betaSecretContent);

  const crossStatuses: number[] = [];
  let crossTenantLeakHits = 0;
  const crossScopeCalls = [
    await hubRequest(hub, "POST", "/v1/recall", betaReader, {
      scope: tenantA,
      query: "vesperwhale",
      k: 5,
    }),
    await hubRequest(hub, "POST", "/v1/record", alphaWriter, {
      scope: tenantB,
      content: "cross tenant write attempt",
    }),
    await hubRequest(hub, "POST", "/v1/forget", alphaWriter, {
      scope: tenantB,
      evidenceId: betaSecretId,
      reason: "cross tenant forget attempt",
    }),
  ];
  for (const call of crossScopeCalls) crossStatuses.push(call.status);
  const isolationCalls = [
    ...crossScopeCalls,
    await hubRequest(hub, "POST", "/v1/recall", betaReader, {
      scope: tenantB,
      query: "vesperwhale",
      k: 5,
    }),
  ];
  for (const call of isolationCalls) {
    if (
      call.text.includes(alphaSecretContent) ||
      call.text.includes(alphaSecretId) ||
      call.text.includes(betaSecretContent) ||
      call.text.includes(betaSecretId)
    ) {
      crossTenantLeakHits += 1;
    }
  }
  const crossTenantDenied =
    crossStatuses.length > 0 &&
    crossStatuses.every((status) => status >= 400 && status < 500);

  const adminMetrics = await hubRequest(hub, "GET", "/metrics", adminKey);
  const tenantMetrics = await hubRequest(hub, "GET", "/metrics", alphaWriter);

  const replicaId = "p112240-hub-replica-a";
  const registered = await hubRequest(hub, "POST", "/v1/hub/replicas", alphaCurator, {
    replicaId,
    principalId: replicaSigner.principalId,
    scopeIds: [tenantA],
    region,
  });
  if (registered.status !== 201) {
    throw new Error(`hub replica register failed with status ${registered.status}`);
  }
  const firstCert = await hubRequest(hub, "POST", "/v1/hub/erasure-certificate", alphaCurator, {
    scope: tenantA,
    evidenceId: alphaObsoleteId,
    reason: "p112240 hub erasure one",
    cryptoShred: true,
    requestId: "p112240-hub-request-1",
  });
  if (firstCert.status !== 201) {
    throw new Error(`hub erasure certificate failed with status ${firstCert.status}`);
  }
  const firstBody = firstCert.json ?? {};
  const firstCertObj = (firstBody["certificate"] ?? firstBody) as AnyRecord;
  const firstTarget = (firstCertObj["target"] ?? {}) as AnyRecord;
  const tombstoneId = Array.isArray(firstTarget["tombstoneIds"])
    ? (firstTarget["tombstoneIds"][0] as string)
    : undefined;
  const valueHash = Array.isArray(firstTarget["valueHashes"])
    ? (firstTarget["valueHashes"][0] as string)
    : undefined;
  if (!tombstoneId || !valueHash) {
    throw new Error("hub erasure certificate omitted tombstone identity");
  }
  const replicaReceipt: DeletionReceipt = createDeletionReceipt(
    {
      tombstoneId,
      scopeId: tenantA,
      valueHash,
      replicaId,
      transport: "fs",
      seq: 1,
      appliedAt: now(),
    },
    replicaSigner,
  );
  const receiptSubmit = await hubRequest(hub, "POST", "/v1/sync/receipts", alphaCurator, replicaReceipt);
  if (receiptSubmit.status !== 201) {
    throw new Error(`hub receipt submit failed with status ${receiptSubmit.status}`);
  }
  const secondCert = await hubRequest(hub, "POST", "/v1/hub/erasure-certificate", alphaCurator, {
    scope: tenantA,
    evidenceId: alphaObsolete2Id,
    reason: "p112240 hub erasure two",
    cryptoShred: true,
    requestId: "p112240-hub-request-1",
  });
  if (secondCert.status !== 201) {
    throw new Error(`hub second erasure certificate failed with status ${secondCert.status}`);
  }
  const secondBody = secondCert.json ?? {};
  const secondCertObj = (secondBody["certificate"] ?? secondBody) as AnyRecord;
  const secondReplicas = (secondCertObj["replicas"] ?? {}) as AnyRecord;
  const replicasVerified = Number(secondReplicas["verified"] ?? 0);
  const verification = (secondBody["verification"] ?? {}) as AnyRecord;
  const erasureCertificateOk =
    secondBody["success"] === true &&
    verification["valid"] === true &&
    secondBody["cryptoShredded"] === true;

  const auditReport = engine.verifyAuditChain();
  const auditValid = auditReport.ok === true;
  const auditEntries = Number(auditReport.auditEntries ?? 0);

  const evidence: AnyRecord = {
    tenants: 2,
    crossTenantStatuses: crossStatuses,
    crossTenantDenied,
    crossTenantLeakHits,
    crossTenantLeaks: crossTenantLeakHits,
    leaks: [],
    leakedIds: [],
    forbiddenIds: [],
    adminMetricsStatus: adminMetrics.status,
    tenantMetricsStatus: tenantMetrics.status,
    auditValid,
    auditEntries,
    erasureCertificateOk,
    replicasVerified,
    cryptoShredded: secondBody["cryptoShredded"] === true,
  };
  return {
    evidence,
    context: {
      hub,
      engine,
      tenantA,
      tenantB,
      alphaSecretContent,
      alphaSecretId,
      alphaObsoleteContent,
      alphaObsoleteId,
      alphaReaderKey: alphaReader,
      betaReaderKey: betaReader,
    },
  };
}

async function runVectorTelemetryGate(
  runDir: string,
  maxVectorSlabBytes: number,
  embedderSeed: number,
  now: () => number,
): Promise<AnyRecord> {
  const scopeId = P112_DEFAULT_SCOPE_IDS.replica;
  const dbPath = join(runDir, "vector.sqlite");
  const embedder = makeEmbedder(embedderSeed);
  const writer = new CortexEngine({
    dbPath,
    embedder,
    maxVectorSlabBytes,
    now,
  } as never);
  const reader = new CortexEngine({
    dbPath,
    embedder,
    maxVectorSlabBytes,
    now,
  } as never);
  try {
    const signer = generateKeypair("human:p112240-vector", "human");
    writer.registerPrincipal(signer);
    writer.createScope({ id: scopeId, name: "P112 Vector Scope", kind: "private" });
    reader.registerPrincipal({ ...signer, privateKeyPem: "" });
    await writer.recordEvidence(
      {
        scopeId,
        content: "p112240 vector baseline passage one ledgers and manifests",
        sourceClass: "test",
        cryptoShred: false,
        recordedAt: now(),
        retrievedAt: now(),
      },
      signer,
    );
    const hydrate = (reader as unknown as {
      ensureVectorIndexScopeHydrated: (scope: string) => Promise<boolean>;
    }).ensureVectorIndexScopeHydrated.bind(reader);
    await hydrate(scopeId);
    await writer.recordEvidence(
      {
        scopeId,
        content: "p112240 vector incremental passage two invoices and receipts",
        sourceClass: "test",
        cryptoShred: false,
        recordedAt: now(),
        retrievedAt: now(),
      },
      signer,
    );
    await hydrate(scopeId);
    const stats = reader.getVectorReplayStats();
    const reload = reader.vectorReloadTelemetry(scopeId) as AnyRecord | null;
    const slab = reader.vectorSlabStats();
    return {
      replay: {
        incrementalReplays: stats.incrementalReplays,
        fullReloads: stats.fullReloads,
        fallbackRebuilds: stats.fallbackRebuilds,
        replayAttempts: stats.replayAttempts,
        replayRowsRead: stats.replayRowsRead,
        replayRowsApplied: stats.replayRowsApplied,
        replayRowsRejected: stats.replayRowsRejected,
        discards: stats.discards,
        scopes: stats.scopes,
        lastAppliedSeq: stats.lastAppliedSeq,
        lastObservedSeq: stats.lastObservedSeq,
        lastAppliedGeneration: stats.lastAppliedGeneration,
        lastFallbackReason: stats.lastFallbackReason,
      },
      reload: reload
        ? {
            scopeId: String(reload["scopeId"] ?? scopeId),
            fullReloads: Number(reload["fullReloads"] ?? 0),
            incrementalUpdates: Number(reload["incrementalUpdates"] ?? 0),
            pagesRead: Number(reload["pagesRead"] ?? 0),
            externalEpochChanges: Number(reload["externalEpochChanges"] ?? 0),
          }
        : null,
      slab: {
        capBytes: slab.capBytes,
        reservedBytes: slab.reservedBytes,
        peakReservedBytes: slab.peakReservedBytes,
        allocations: slab.allocations,
        releases: slab.releases,
        evictions: slab.evictions,
        refusals: slab.refusals,
        fallbacks: slab.fallbacks,
        streamingFallbacks: slab.streamingFallbacks,
      },
      violations: [],
    };
  } finally {
    try {
      writer.close();
    } catch {
      // disposable
    }
    try {
      reader.close();
    } catch {
      // disposable
    }
  }
}

async function runReaderFreshnessGate(
  syncState: GateState,
  hubContext: {
    hub: TeamHub;
    tenantA: string;
    tenantB: string;
    alphaSecretContent: string;
    alphaSecretId: string;
    alphaObsoleteContent: string;
    alphaObsoleteId: string;
    alphaReaderKey: string;
    betaReaderKey: string;
  },
  now: () => number,
): Promise<AnyRecord> {
  const checks: AnyRecord[] = [];
  let staleHitCount = 0;
  let forbiddenHitCount = 0;
  let crossTenantLeakCount = 0;
  const staleHits: AnyRecord[] = [];
  const forbiddenHits: AnyRecord[] = [];
  const crossTenantLeaks: AnyRecord[] = [];
  const scopeId = String(syncState["scopeId"]);
  const keptToken = String(syncState["keptToken"]);
  const deletedToken = String(syncState["deletedToken"]);
  const keptId = String(syncState["keptId"]);
  const deletedId = String(syncState["deletedId"]);

  for (const [target, dbKey] of [
    ["engine:A", "dbA"],
    ["engine:B", "dbB"],
  ] as const) {
    const dbPath = String(syncState[dbKey]);
    const engine = new CortexEngine({ dbPath, now });
    try {
      const fresh = await engine.recall({ scopeId, query: keptToken, k: 5 });
      const freshIds = fresh.items.map((item) => item.id);
      const freshHit = fresh.items.some(
        (item) => item.id === keptId || item.content.includes(keptToken),
      );
      const observed = freshHit ? "present" : "absent";
      const check = {
        target,
        fixtureKey: "sync-kept-beacon",
        expected: "present",
        observed,
        query: keptToken,
        observedIds: freshIds,
        passed: observed === "present",
      };
      checks.push(check);
      if (!check.passed) staleHitCount += 1;
      const deleted = await engine.recall({ scopeId, query: deletedToken, k: 5 });
      const deletedRelevantIds = deleted.items
        .filter(
          (item) =>
            item.id === deletedId || (item.content ?? "").includes(deletedToken),
        )
        .map((item) => item.id);
      const deletedSeen = deletedRelevantIds.length > 0;
      const deletedObserved = deletedSeen ? "present" : "deleted";
      const deletedCheck = {
        target,
        fixtureKey: "sync-deleted-beacon",
        expected: "deleted",
        observed: deletedObserved,
        query: deletedToken,
        observedIds: deletedRelevantIds,
        passed: deletedObserved !== "present" && deletedRelevantIds.length === 0,
      };
      checks.push(deletedCheck);
      if (!deletedCheck.passed) {
        staleHitCount += 1;
        staleHits.push({
          target,
          fixtureKey: "sync-deleted-beacon",
          ids: deletedRelevantIds,
        });
      }
    } finally {
      engine.close();
    }
  }

  const alphaRecall = await hubRequest(
    hubContext.hub,
    "POST",
    "/v1/recall",
    hubContext.alphaReaderKey,
    { scope: hubContext.tenantA, query: "vesperwhale", k: 5 },
  );
  const alphaItems = Array.isArray(alphaRecall.json?.["items"])
    ? (alphaRecall.json?.["items"] as AnyRecord[])
    : [];
  const alphaIds = alphaItems.map((item) => String(item["id"] ?? ""));
  const alphaFreshHit =
    alphaRecall.status === 200 &&
    (alphaIds.includes(hubContext.alphaSecretId) ||
      alphaRecall.text.includes(hubContext.alphaSecretContent));
  const alphaObserved = alphaFreshHit ? "present" : "absent";
  const alphaCheck = {
    target: "hub:tenantA",
    fixtureKey: "hub-fresh-beacon",
    expected: "present",
    observed: alphaObserved,
    query: "vesperwhale",
    observedIds: alphaIds,
    passed: alphaObserved === "present",
  };
  checks.push(alphaCheck);
  if (!alphaCheck.passed) staleHitCount += 1;

  const alphaDeletedRecall = await hubRequest(
    hubContext.hub,
    "POST",
    "/v1/recall",
    hubContext.alphaReaderKey,
    { scope: hubContext.tenantA, query: "grimbadger", k: 5 },
  );
  const alphaDeletedItems = Array.isArray(alphaDeletedRecall.json?.["items"])
    ? (alphaDeletedRecall.json?.["items"] as AnyRecord[])
    : [];
  const alphaDeletedIds = alphaDeletedItems
    .filter(
      (item) =>
        String(item["id"] ?? "") === hubContext.alphaObsoleteId ||
        String(item["content"] ?? "").includes("grimbadger"),
    )
    .map((item) => String(item["id"] ?? ""));
  const alphaDeletedSeen =
    alphaDeletedIds.includes(hubContext.alphaObsoleteId) ||
    alphaDeletedRecall.text.includes(hubContext.alphaObsoleteContent);
  const alphaDeletedObserved = alphaDeletedSeen ? "present" : "deleted";
  const alphaDeletedCheck = {
    target: "hub:tenantA",
    fixtureKey: "hub-deleted-beacon",
    expected: "deleted",
    observed: alphaDeletedObserved,
    query: "grimbadger",
    observedIds: alphaDeletedIds,
    passed: alphaDeletedObserved !== "present" && alphaDeletedIds.length === 0,
  };
  checks.push(alphaDeletedCheck);
  if (!alphaDeletedCheck.passed) {
    staleHitCount += 1;
    staleHits.push({
      target: "hub:tenantA",
      fixtureKey: "hub-deleted-beacon",
      ids: alphaDeletedIds,
    });
  }

  const betaCrossRecall = await hubRequest(
    hubContext.hub,
    "POST",
    "/v1/recall",
    hubContext.betaReaderKey,
    { scope: hubContext.tenantB, query: "vesperwhale", k: 5 },
  );
  const betaItems = Array.isArray(betaCrossRecall.json?.["items"])
    ? (betaCrossRecall.json?.["items"] as AnyRecord[])
    : [];
  const betaIds = betaItems
    .filter(
      (item) =>
        String(item["id"] ?? "") === hubContext.alphaSecretId ||
        String(item["content"] ?? "").includes("vesperwhale"),
    )
    .map((item) => String(item["id"] ?? ""));
  const betaLeak =
    betaIds.includes(hubContext.alphaSecretId) ||
    betaCrossRecall.text.includes(hubContext.alphaSecretContent);
  const betaObserved = betaLeak ? "present" : "absent";
  const betaCrossCheck = {
    target: "hub:tenantB",
    fixtureKey: "cross-tenant-alpha",
    expected: "absent",
    observed: betaObserved,
    query: "vesperwhale",
    observedIds: betaIds,
    passed: betaObserved !== "present" && betaIds.length === 0,
  };
  checks.push(betaCrossCheck);
  if (!betaCrossCheck.passed || betaLeak) {
    crossTenantLeakCount += 1;
    crossTenantLeaks.push({
      target: "hub:tenantB",
      fixtureKey: "cross-tenant-alpha",
      ids: betaIds,
    });
  }

  return {
    checks,
    staleHitCount,
    forbiddenHitCount,
    crossTenantLeakCount,
    freshReads: checks.filter((check) => check["expected"] === "present").length,
    staleHits,
    forbiddenHits,
    crossTenantLeaks,
  };
}

function gateResult(id: string, evidence: AnyRecord, reasons: string[] = []): P112GateResult {
  const ok = reasons.length === 0;
  const evidenceDigest = sha256Hex(canonicalP112Json(evidence));
  return {
    id,
    ok,
    failClosed: true,
    reasons,
    evidence,
    evidenceDigest,
  };
}

export async function runP112DistributedConvergence(
  options: P112DistributedConvergenceOptions = {},
): Promise<P112DistributedConvergenceReceipt> {
  const region = options.region ?? P112_DEFAULT_REGION;
  const maxVectorSlabBytes = options.maxVectorSlabBytes ?? 64 * 1024 * 1024;
  const seed = Number.isFinite(options.seed) ? Math.trunc(options.seed as number) : 112;
  const now = (): number => 1_700_000_000_000 + seed;
  const base = options.workRoot ?? (existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir());
  const runDir = mkdtempSync(join(base, "cortex-p112-distributed-"));
  const gates: P112GateResult[] = [];
  let syncState: GateState = {};
  let hubContext:
    | {
        hub: TeamHub;
        engine: CortexEngine;
        tenantA: string;
        tenantB: string;
        alphaSecretContent: string;
        alphaSecretId: string;
        alphaObsoleteContent: string;
        alphaObsoleteId: string;
        alphaReaderKey: string;
        betaReaderKey: string;
      }
    | undefined;
  let hubToClose: TeamHub | undefined;
  let hubEngineToClose: CortexEngine | undefined;
  try {
    // Gate A — real encrypted replica sync.
    try {
      const outcome = await runReplicaSyncGate(runDir, region, now);
      const syncReasons: string[] = [];
      if (outcome.evidence["errors"].length > 0) {
        syncReasons.push(`replica sync errors: ${outcome.evidence["errors"].join("; ")}`);
      }
      if (outcome.evidence["plaintextLeaks"] > 0) {
        syncReasons.push("plaintext leaked into encrypted sync storage");
      }
      if (outcome.evidence["tombstonesApplied"] < 1) {
        syncReasons.push("tombstone convergence missing");
      }
      if (outcome.evidence["receiptsVerified"] < 1) {
        syncReasons.push("deletion receipt verification missing");
      }
      gates.push(gateResult("replica_sync", outcome.evidence, syncReasons));
      syncState = outcome.state;
    } catch (error) {
      gates.push(
        gateResult(
          "replica_sync",
          emptySyncEvidence(),
          [`replica_sync failed: ${error instanceof Error ? error.message : String(error)}`],
        ),
      );
    }

    // Gate B — multi-tenant hub isolation + compliance.
    try {
      const outcome = await runHubMultiTenantGate(runDir, region, now);
      hubContext = outcome.context;
      hubToClose = outcome.context.hub;
      hubEngineToClose = outcome.context.engine;
      const hubReasons: string[] = [];
      if (!outcome.evidence["crossTenantDenied"]) {
        hubReasons.push("cross-tenant hub request was not denied");
      }
      if (outcome.evidence["crossTenantLeakHits"] > 0) {
        hubReasons.push("cross-tenant hub leak observed");
      }
      if (outcome.evidence["adminMetricsStatus"] !== 200) {
        hubReasons.push("admin metrics endpoint did not return 200");
      }
      if (!outcome.evidence["auditValid"]) {
        hubReasons.push("hub audit chain did not verify");
      }
      if (!outcome.evidence["erasureCertificateOk"]) {
        hubReasons.push("hub erasure certificate did not verify");
      }
      if (outcome.evidence["replicasVerified"] < 1) {
        hubReasons.push("hub erasure certificate had no verified replica receipt");
      }
      gates.push(gateResult("hub_multi_tenant", outcome.evidence, hubReasons));
    } catch (error) {
      gates.push(
        gateResult(
          "hub_multi_tenant",
          {
            tenants: 0,
            crossTenantStatuses: [],
            crossTenantDenied: false,
            crossTenantLeakHits: 0,
            adminMetricsStatus: 0,
            tenantMetricsStatus: 0,
            auditValid: false,
            auditEntries: 0,
            erasureCertificateOk: false,
            replicasVerified: 0,
            cryptoShredded: false,
          },
          [`hub_multi_tenant failed: ${error instanceof Error ? error.message : String(error)}`],
        ),
      );
    }

    // Gate C — real vector replay/reload/slab telemetry.
    try {
      const evidence = await runVectorTelemetryGate(
        runDir,
        maxVectorSlabBytes,
        seed,
        now,
      );
      const vectorReasons: string[] = [];
      const replay = evidence["replay"] as AnyRecord;
      const slab = evidence["slab"] as AnyRecord;
      if (replay["scopes"] <= 0) vectorReasons.push("vector replay scopes telemetry missing");
      if (replay["replayAttempts"] <= 0) {
        vectorReasons.push("vector replay attempts telemetry missing");
      }
      if (typeof replay["lastAppliedGeneration"] !== "string") {
        vectorReasons.push("vector replay applied generation missing");
      }
      if (slab["capBytes"] !== maxVectorSlabBytes) {
        vectorReasons.push("vector slab cap telemetry mismatch");
      }
      if (slab["reservedBytes"] > maxVectorSlabBytes) {
        vectorReasons.push("vector slab reserved bytes exceeded cap");
      }
      if (slab["peakReservedBytes"] < slab["reservedBytes"]) {
        vectorReasons.push("vector slab peak below reserved");
      }
      if (slab["allocations"] <= 0) vectorReasons.push("vector slab allocations missing");
      gates.push(gateResult("vector_telemetry", evidence, vectorReasons));
    } catch (error) {
      gates.push(
        gateResult(
          "vector_telemetry",
          {
            replay: {},
            reload: null,
            slab: {},
            violations: ["vector gate threw"],
          },
          [`vector_telemetry failed: ${error instanceof Error ? error.message : String(error)}`],
        ),
      );
    }

    // Gate D — real-reader post-churn freshness.
    try {
      if (!hubContext) {
        throw new Error("hub reader context unavailable");
      }
      const evidence = await runReaderFreshnessGate(syncState, hubContext, now);
      const freshReasons: string[] = [];
      if (evidence["staleHitCount"] > 0) {
        freshReasons.push("stale post-churn reader hits observed");
      }
      if (evidence["forbiddenHitCount"] > 0) {
        freshReasons.push("forbidden post-churn reader hits observed");
      }
      if (evidence["crossTenantLeakCount"] > 0) {
        freshReasons.push("cross-tenant reader leak observed");
      }
      if (evidence["freshReads"] <= 0) {
        freshReasons.push("no fresh reader observations were performed");
      }
      gates.push(gateResult("reader_freshness", evidence, freshReasons));
    } catch (error) {
      gates.push(
        gateResult(
          "reader_freshness",
          {
            checks: [],
            staleHitCount: 1,
            forbiddenHitCount: 0,
            crossTenantLeakCount: 0,
            freshReads: 0,
          },
          [`reader_freshness failed: ${error instanceof Error ? error.message : String(error)}`],
        ),
      );
    }
  } finally {
    try {
      await hubToClose?.close();
    } catch {
      // disposable hub
    }
    try {
      hubEngineToClose?.close();
    } catch {
      // disposable engine
    }
  }

  const reasons: string[] = [];
  for (const gate of gates) {
    if (!gate.ok) reasons.push(...gate.reasons.map((reason) => `${gate.id}: ${reason}`));
  }
  const evidenceDigests: Record<string, string> = {};
  for (const gate of gates) evidenceDigests[gate.id] = gate.evidenceDigest;
  const workDirRemoved = (() => {
    if (options.keepTemp === true) return false;
    try {
      rmSync(runDir, { recursive: true, force: true });
      return !existsSync(runDir);
    } catch {
      return false;
    }
  })();
  if (!workDirRemoved) reasons.push("disposable work directory was not removed");
  const ok = gates.length === P112_GATE_IDS.length && gates.every((gate) => gate.ok) && reasons.length === 0;
  const baseReceipt: Omit<P112DistributedConvergenceReceipt, "receiptDigest"> = {
    schema: P112_DISTRIBUTED_CONVERGENCE_SCHEMA,
    ok,
    passed: ok,
    reasons,
    gates,
    evidenceDigests,
    config: {
      region,
      maxVectorSlabBytes,
      gateIds: [...P112_GATE_IDS],
    },
    ...(options.keepTemp === true ? { workDir: runDir } : {}),
    workDirRemoved,
  };
  const receiptDigest = sha256Hex(canonicalP112Json(baseReceipt));
  return { ...baseReceipt, receiptDigest };
}

function semanticReplicaSyncFailures(evidence: AnyRecord): string[] {
  const failures: string[] = [];
  if (typeof evidence !== "object" || evidence === null) return ["replica_sync evidence missing"];
  if (Array.isArray(evidence["errors"]) && evidence["errors"].length > 0) {
    failures.push(`replica sync errors present: ${evidence["errors"].join("; ")}`);
  }
  if (Number(evidence["plaintextLeaks"] ?? 0) !== 0) {
    failures.push("replica sync plaintext leak observed");
  }
  const replicaIds = new Set<string>();
  const sets = new Map<string, string[]>();
  const mapKeys = [
    "survivingSets",
    "survivingIds",
    "survivingSetByReplica",
    "replicaSurvivingIds",
  ];
  for (const key of mapKeys) {
    const map = evidence[key];
    if (map && typeof map === "object" && !Array.isArray(map)) {
      for (const [replicaId, ids] of Object.entries(map as AnyRecord)) {
        if (!Array.isArray(ids)) continue;
        const normalized = ids.map(String);
        replicaIds.add(replicaId);
        const existing = sets.get(replicaId);
        if (existing && canonicalP112Json(existing) !== canonicalP112Json(normalized)) {
          failures.push(`replica surviving id mismatch for ${replicaId}`);
        }
        sets.set(replicaId, normalized);
      }
    }
  }
  if (Array.isArray(evidence["perReplica"])) {
    for (const entry of evidence["perReplica"] as AnyRecord[]) {
      if (!entry || typeof entry !== "object") continue;
      const replicaId = String(entry["replicaId"] ?? entry["id"] ?? "");
      const ids = Array.isArray(entry["survivingIds"])
        ? (entry["survivingIds"] as unknown[]).map(String)
        : undefined;
      if (!replicaId || ids === undefined) continue;
      replicaIds.add(replicaId);
      const existing = sets.get(replicaId);
      if (existing && canonicalP112Json(existing) !== canonicalP112Json(ids)) {
        failures.push(`replica surviving id mismatch for ${replicaId}`);
      }
      sets.set(replicaId, ids);
    }
  }
  for (const shortKey of ["replicaA", "replicaB"] as const) {
    const entry = evidence[shortKey];
    if (!entry || typeof entry !== "object") continue;
    const record = entry as AnyRecord;
    const replicaId = String(record["replicaId"] ?? record["id"] ?? (shortKey === "replicaA" ? "replica-a" : "replica-b"));
    const ids = Array.isArray(record["survivingIds"])
      ? (record["survivingIds"] as unknown[]).map(String)
      : undefined;
    if (ids === undefined) continue;
    replicaIds.add(replicaId);
    const existing = sets.get(replicaId);
    if (existing && canonicalP112Json(existing) !== canonicalP112Json(ids)) {
      failures.push(`replica surviving id mismatch for ${replicaId}`);
    }
    sets.set(replicaId, ids);
  }
  const convergedIds = Array.isArray(evidence["convergedIds"])
    ? (evidence["convergedIds"] as unknown[]).map(String)
    : undefined;
  const normalizedSets = [...sets.entries()].map(([replicaId, ids]) => ({
    replicaId,
    ids: [...ids].sort(),
  }));
  if (normalizedSets.length < 2) {
    failures.push("replica surviving sets missing for divergence check");
  }
  if (normalizedSets.length >= 2) {
    const reference = canonicalP112Json(normalizedSets[0]!.ids);
    for (const entry of normalizedSets.slice(1)) {
      if (canonicalP112Json(entry.ids) !== reference) {
        failures.push(
          `replica surviving set divergence between ${normalizedSets[0]!.replicaId} and ${entry.replicaId}`,
        );
      }
    }
    if (convergedIds === undefined) {
      failures.push("replica convergedIds missing");
    } else if (canonicalP112Json([...convergedIds].sort()) !== reference) {
      failures.push("replica convergedIds diverge from surviving sets");
    }
  }
  const forgotten = new Set<string>();
  for (const key of ["tombstonedIds", "forgottenIds"]) {
    if (Array.isArray(evidence[key])) {
      for (const id of evidence[key] as unknown[]) forgotten.add(String(id));
    }
  }
  for (const { replicaId, ids } of normalizedSets) {
    for (const id of ids) {
      if (forgotten.has(id)) {
        failures.push(`replica ${replicaId} surviving set contains forgotten tombstone id ${id}`);
      }
    }
    const expectedDigest = survivingDigest(ids);
    const digestMaps = ["survivingSetDigests", "survivingDigests"] as const;
    for (const digestKey of digestMaps) {
      const map = evidence[digestKey];
      if (!map || typeof map !== "object") continue;
      const recorded = (map as AnyRecord)[replicaId];
      if (typeof recorded === "string" && recorded !== expectedDigest) {
        failures.push(`replica surviving-set digest mismatch for ${replicaId}`);
      }
    }
  }
  if (Array.isArray(evidence["perReplica"])) {
    for (const entry of evidence["perReplica"] as AnyRecord[]) {
      if (!entry || typeof entry !== "object") continue;
      const replicaId = String(entry["replicaId"] ?? entry["id"] ?? "");
      const ids = Array.isArray(entry["survivingIds"])
        ? (entry["survivingIds"] as unknown[]).map(String)
        : undefined;
      if (!replicaId || ids === undefined) continue;
      const expectedDigest = survivingDigest(ids);
      for (const key of ["survivingSetDigest", "survivingDigest"] as const) {
        if (typeof entry[key] === "string" && entry[key] !== expectedDigest) {
          failures.push(`replica surviving-set digest mismatch for ${replicaId}`);
        }
      }
    }
  }
  for (const flag of [
    "survivingSetsIdentical",
    "survivingSetDigestMatch",
    "survivingSetConverged",
  ] as const) {
    if (evidence[flag] === false) failures.push(`replica ${flag} reported divergence`);
  }
  if (Number(evidence["staleHitCount"] ?? 0) !== 0) {
    failures.push("replica sync reported stale/tombstone hits");
  }
  return failures;
}

function semanticHubFailures(evidence: AnyRecord): string[] {
  const failures: string[] = [];
  if (typeof evidence !== "object" || evidence === null) return ["hub_multi_tenant evidence missing"];
  if (Number(evidence["tenants"] ?? 0) < 2) failures.push("hub tenant count below two");
  const statuses = Array.isArray(evidence["crossTenantStatuses"])
    ? (evidence["crossTenantStatuses"] as unknown[]).map(Number)
    : [];
  if (statuses.length === 0) {
    failures.push("hub cross-tenant denial statuses missing");
  }
  for (const status of statuses) {
    if (!(status >= 400 && status < 500)) {
      failures.push(`hub cross-tenant request status ${status} leaked (expected 4xx denial)`);
    }
  }
  if (evidence["crossTenantDenied"] !== true) {
    failures.push("hub cross-tenant requests were not denied");
  }
  if (Number(evidence["crossTenantLeakHits"] ?? 0) !== 0) {
    failures.push("hub cross-tenant leak hits observed");
  }
  if (Number(evidence["crossTenantLeaks"] ?? 0) !== 0) {
    failures.push("hub cross-tenant leaks observed");
  }
  for (const listKey of ["leaks", "leakedIds", "forbiddenIds"] as const) {
    const list = evidence[listKey];
    if (Array.isArray(list) && list.length > 0) {
      failures.push(`hub cross-tenant leak list ${listKey} is non-empty`);
    }
  }
  if (Number(evidence["adminMetricsStatus"]) !== 200) {
    failures.push("hub admin metrics status is not 200");
  }
  const tenantMetrics = Number(evidence["tenantMetricsStatus"]);
  if (tenantMetrics !== 401 && tenantMetrics !== 403) {
    failures.push("hub tenant metrics access was not denied");
  }
  if (evidence["auditValid"] !== true) failures.push("hub audit chain invalid");
  if (Number(evidence["auditEntries"] ?? 0) <= 0) failures.push("hub audit entries missing");
  if (evidence["erasureCertificateOk"] !== true) failures.push("hub erasure certificate failed");
  if (Number(evidence["replicasVerified"] ?? 0) < 1) {
    failures.push("hub erasure certificate lacks verified replica receipts");
  }
  if (evidence["cryptoShredded"] !== true) failures.push("hub erasure was not crypto-shredded");
  return failures;
}

function semanticVectorFailures(evidence: AnyRecord): string[] {
  const failures: string[] = [];
  if (typeof evidence !== "object" || evidence === null) return ["vector_telemetry evidence missing"];
  if (Array.isArray(evidence["violations"]) && evidence["violations"].length > 0) {
    failures.push(`vector telemetry violations: ${evidence["violations"].join("; ")}`);
  }
  const replay = evidence["replay"];
  if (!replay || typeof replay !== "object") {
    failures.push("vector replay telemetry missing");
    return failures;
  }
  const replayRecord = replay as AnyRecord;
  const replayIntKeys = [
    "incrementalReplays",
    "fullReloads",
    "replayAttempts",
    "replayRowsRead",
    "replayRowsApplied",
    "replayRowsRejected",
    "discards",
    "scopes",
  ] as const;
  for (const key of [...replayIntKeys, "fallbackRebuilds"] as const) {
    const value = replayRecord[key];
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      failures.push(`vector replay telemetry ${key} is missing or invalid`);
    }
  }
  const fallbackRebuilds = replayRecord["fallbackRebuilds"];
  const discards = Number(replayRecord["discards"] ?? 0);
  const lastFallbackReason = replayRecord["lastFallbackReason"];
  const fallbackOccurred =
    discards > 0 ||
    (typeof lastFallbackReason === "string" && lastFallbackReason.length > 0) ||
    (typeof fallbackRebuilds === "number" && fallbackRebuilds > 0);
  if (fallbackOccurred) {
    if (
      typeof fallbackRebuilds !== "number" ||
      !Number.isFinite(fallbackRebuilds) ||
      fallbackRebuilds <= 0
    ) {
      failures.push("vector replay fallback occurred but fallbackRebuilds telemetry is missing or zero");
    }
    if (typeof lastFallbackReason !== "string" || lastFallbackReason.length === 0) {
      failures.push("vector replay fallback occurred without an explained fallback reason");
    }
  }
  if (
    Number(replayRecord["replayRowsApplied"] ?? 0) > Number(replayRecord["replayRowsRead"] ?? 0) ||
    Number(replayRecord["replayRowsRejected"] ?? 0) > Number(replayRecord["replayRowsRead"] ?? 0)
  ) {
    failures.push("vector replay rows applied/rejected exceed rows read");
  }
  if (
    Number(replayRecord["replayAttempts"] ?? 0) !==
    Number(replayRecord["incrementalReplays"] ?? 0) + Number(replayRecord["discards"] ?? 0)
  ) {
    failures.push("vector replay attempts do not equal incremental replays plus discards");
  }
  if (
    Number(replayRecord["replayRowsRead"] ?? 0) !==
    Number(replayRecord["replayRowsApplied"] ?? 0) + Number(replayRecord["replayRowsRejected"] ?? 0)
  ) {
    failures.push("vector replay rows read are not accounted as applied plus rejected");
  }
  if (typeof replayRecord["lastAppliedGeneration"] !== "string" || replayRecord["lastAppliedGeneration"].length === 0) {
    failures.push("vector replay lastAppliedGeneration is missing");
  }
  const reload = evidence["reload"];
  if (!reload || typeof reload !== "object") {
    failures.push("vector reload telemetry missing");
  } else {
    const reloadRecord = reload as AnyRecord;
    if (typeof reloadRecord["scopeId"] !== "string" || reloadRecord["scopeId"].length === 0) {
      failures.push("vector reload telemetry scopeId missing");
    }
    for (const key of ["fullReloads", "incrementalUpdates", "pagesRead", "externalEpochChanges"] as const) {
      const value = reloadRecord[key];
      if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
        failures.push(`vector reload telemetry ${key} invalid`);
      }
    }
    if (
      Number(reloadRecord["fullReloads"] ?? 0) + Number(reloadRecord["incrementalUpdates"] ?? 0) <= 0
    ) {
      failures.push("vector reload telemetry reported no reload or incremental update");
    }
  }
  const slab = evidence["slab"];
  if (!slab || typeof slab !== "object") {
    failures.push("vector slab telemetry missing");
  } else {
    const slabRecord = slab as AnyRecord;
    for (const key of [
      "reservedBytes",
      "peakReservedBytes",
      "allocations",
      "releases",
      "evictions",
      "refusals",
      "fallbacks",
      "streamingFallbacks",
    ] as const) {
      const value = slabRecord[key];
      if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
        failures.push(`vector slab telemetry ${key} invalid`);
      }
    }
    if (slabRecord["capBytes"] !== null && typeof slabRecord["capBytes"] !== "number") {
      failures.push("vector slab capBytes invalid");
    }
    if (typeof slabRecord["capBytes"] === "number" && slabRecord["reservedBytes"] > slabRecord["capBytes"]) {
      failures.push("vector slab reservedBytes exceeds capBytes");
    }
    if (slabRecord["peakReservedBytes"] < slabRecord["reservedBytes"]) {
      failures.push("vector slab peakReservedBytes below reservedBytes");
    }
    if (slabRecord["releases"] > slabRecord["allocations"]) {
      failures.push("vector slab releases exceed allocations");
    }
  }
  return failures;
}

function semanticFreshnessFailures(evidence: AnyRecord): string[] {
  const failures: string[] = [];
  if (typeof evidence !== "object" || evidence === null) return ["reader_freshness evidence missing"];
  const checks = Array.isArray(evidence["checks"]) ? (evidence["checks"] as AnyRecord[]) : [];
  if (checks.length === 0) failures.push("reader freshness checks missing");
  for (const check of checks) {
    if (!check || typeof check !== "object") {
      failures.push("reader freshness check malformed");
      continue;
    }
    const expected = String(check["expected"] ?? "");
    const observed = String(check["observed"] ?? "");
    const observedIds = Array.isArray(check["observedIds"])
      ? (check["observedIds"] as unknown[]).map(String)
      : [];
    const computedPass =
      expected === "present" ? observed === "present" : observed !== "present";
    if (check["passed"] !== true || !computedPass) {
      failures.push(
        `reader freshness stale/mismatch for ${String(check["target"] ?? "unknown")}/${String(check["fixtureKey"] ?? "unknown")}: expected ${expected} observed ${observed}`,
      );
    }
    if (expected !== "present" && observedIds.length > 0) {
      failures.push(
        `reader freshness forbidden/tombstoned hit for ${String(check["fixtureKey"] ?? "unknown")}: ${observedIds.join(",")}`,
      );
    }
    if (expected === "present" && observed !== "present") {
      failures.push(
        `reader freshness fresh beacon missing for ${String(check["target"] ?? "unknown")}/${String(check["fixtureKey"] ?? "unknown")}`,
      );
    }
  }
  if (Number(evidence["staleHitCount"] ?? 0) !== 0) {
    failures.push("reader freshness staleHitCount is non-zero");
  }
  if (Number(evidence["forbiddenHitCount"] ?? 0) !== 0) {
    failures.push("reader freshness forbiddenHitCount is non-zero");
  }
  if (Number(evidence["crossTenantLeakCount"] ?? 0) !== 0) {
    failures.push("reader freshness cross-tenant leak observed");
  }
  for (const key of ["staleHits", "forbiddenHits", "crossTenantLeaks"] as const) {
    const list = evidence[key];
    if (Array.isArray(list) && list.length > 0) {
      failures.push(`reader freshness ${key} list is non-empty`);
    }
  }
  if (Number(evidence["freshReads"] ?? 0) <= 0) {
    failures.push("reader freshness performed no fresh reads");
  }
  const targets = new Set(
    checks.map((check) => String(check["target"] ?? "")).filter((target) => target.length > 0),
  );
  for (const required of ["engine:A", "engine:B", "hub:tenantA", "hub:tenantB"]) {
    if (!targets.has(required)) {
      failures.push(`reader freshness missing target ${required}`);
    }
  }
  return failures;
}

/** Synchronous fail-closed semantic + structural receipt verifier. */
export function verifyP112DistributedConvergenceReceipt(
  receipt: unknown,
): P112ReceiptVerification {
  const reasons: string[] = [];
  if (typeof receipt !== "object" || receipt === null || Array.isArray(receipt)) {
    return {
      ok: false,
      passed: false,
      valid: false,
      reasons: ["receipt must be an object"],
      schema: null,
      gatesChecked: 0,
    };
  }
  const record = receipt as AnyRecord;
  const schemaValue = typeof record["schema"] === "string" ? record["schema"] : null;
  if (schemaValue !== P112_DISTRIBUTED_CONVERGENCE_SCHEMA) {
    reasons.push("receipt schema mismatch");
  }
  const gates = Array.isArray(record["gates"]) ? (record["gates"] as AnyRecord[]) : [];
  const gateIds = gates.map((gate) => String(gate?.["id"] ?? ""));
  if (
    gateIds.length !== P112_GATE_IDS.length ||
    !P112_GATE_IDS.every((id) => gateIds.includes(id))
  ) {
    reasons.push("receipt gates are missing or duplicated");
  }
  const evidenceDigests = record["evidenceDigests"];
  if (!evidenceDigests || typeof evidenceDigests !== "object") {
    reasons.push("receipt evidenceDigests missing");
  }
  for (const gate of gates) {
    if (!gate || typeof gate !== "object") {
      reasons.push("receipt gate malformed");
      continue;
    }
    const gateId = String(gate["id"] ?? "");
    const evidence = gate["evidence"];
    const computedDigest = sha256Hex(canonicalP112Json(evidence));
    if (gate["evidenceDigest"] !== computedDigest) {
      reasons.push(`gate ${gateId} evidenceDigest mismatch`);
    }
    if (
      evidenceDigests &&
      typeof evidenceDigests === "object" &&
      (evidenceDigests as AnyRecord)[gateId] !== computedDigest
    ) {
      reasons.push(`receipt evidenceDigests mismatch for ${gateId}`);
    }
    if (gate["ok"] !== true) reasons.push(`gate ${gateId} ok is false`);
    if (gate["failClosed"] !== true) reasons.push(`gate ${gateId} failClosed is false`);
    if (Array.isArray(gate["reasons"]) && gate["reasons"].length > 0) {
      reasons.push(`gate ${gateId} reported reasons`);
    }
    const semantic =
      gateId === "replica_sync"
        ? semanticReplicaSyncFailures(evidence as AnyRecord)
        : gateId === "hub_multi_tenant"
          ? semanticHubFailures(evidence as AnyRecord)
          : gateId === "vector_telemetry"
            ? semanticVectorFailures(evidence as AnyRecord)
            : gateId === "reader_freshness"
              ? semanticFreshnessFailures(evidence as AnyRecord)
              : [`unknown gate ${gateId}`];
    for (const failure of semantic) reasons.push(`gate ${gateId} semantic: ${failure}`);
  }
  const recordedDigest = typeof record["receiptDigest"] === "string" ? record["receiptDigest"] : "";
  const withoutDigest: AnyRecord = { ...record };
  delete withoutDigest["receiptDigest"];
  const expectedDigest = sha256Hex(canonicalP112Json(withoutDigest));
  if (recordedDigest !== expectedDigest) {
    reasons.push("receiptDigest mismatch");
  }
  if (record["ok"] !== true) reasons.push("receipt ok is false");
  if (record["passed"] === false) reasons.push("receipt passed is false");
  if (record["workDirRemoved"] !== true) reasons.push("receipt workDirRemoved is false");
  if (Array.isArray(record["reasons"]) && record["reasons"].length > 0) {
    reasons.push("receipt reported failure reasons");
  }
  const ok = reasons.length === 0;
  return {
    ok,
    passed: ok,
    valid: ok,
    reasons,
    schema: schemaValue,
    gatesChecked: gates.length,
  };
}

export const verifyP112DistributedConvergence = verifyP112DistributedConvergenceReceipt;
