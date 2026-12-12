/**
 * Hardening tests for the Team Hub: durable key registry, hub-authoritative
 * erasure enforcement (`hub.erasure_receipt`), residency (`hub.residency`) and
 * the content-free SIEM audit export.
 *
 * Every assertion goes through the real Web-Standard handler and, where the
 * behaviour is a durability claim, through a real SQLite file that is closed
 * and re-opened — the exact restart a deployment performs.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  canonicalize,
  generateKeypair,
  sha256Hex,
  signPayload,
  verifySignature,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import { createDeletionReceipt, type DeletionReceipt } from "@mocaos/cortex-sync";

import { createTeamHub, HubAuth, type ErasureCertificate, type TeamHub } from "../src/index.ts";

const ADMIN_KEY = "hub-hardening-admin-secret";

interface CallResult {
  status: number;
  headers: Headers;
  text: string;
  json: Record<string, unknown> | undefined;
}

interface RunningHub {
  engine: CortexEngine;
  hub: TeamHub;
  baseUrl: string;
  close(): Promise<void>;
}

const auth = (key: string): Record<string, string> => ({ "x-api-key": key });

async function http(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<CallResult> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json: Record<string, unknown> | undefined;
  try {
    json = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, text, json };
}

/** A negative erasure receipt (`targets: []`, `reason: "never_held"`), signed offline. */
function negativeReceipt(input: {
  replicaId: string;
  scopeId: string;
  tombstoneId: string;
  signer: PrincipalKeypair;
  signedAt?: number;
}): Record<string, unknown> {
  const body = {
    version: "cortex/negative-erasure-receipt@1",
    receiptId: sha256Hex(
      canonicalize({
        replicaId: input.replicaId,
        scopeId: input.scopeId,
        tombstoneId: input.tombstoneId,
        reason: "never_held",
      }),
    ),
    replicaId: input.replicaId,
    scopeId: input.scopeId,
    tombstoneId: input.tombstoneId,
    reason: "never_held",
    targets: [] as string[],
    signedBy: input.signer.principalId,
    signedAt: input.signedAt ?? Date.now(),
  };
  return { ...body, signature: signPayload(canonicalize(body), input.signer.privateKeyPem) };
}

async function startHub(options: {
  dbPath?: string;
  now?: () => number;
  hubSigner?: PrincipalKeypair;
  curatorSigner?: PrincipalKeypair;
}): Promise<{
  running: RunningHub;
  hubSigner: PrincipalKeypair;
  curatorSigner: PrincipalKeypair;
}> {
  const engine = new CortexEngine(options.dbPath ? { dbPath: options.dbPath } : {});
  const hubSigner =
    options.hubSigner ?? generateKeypair("pr_hub_hardening", "service", "hub_hardening", "pr_owner_hardening");
  const curatorSigner =
    options.curatorSigner ?? generateKeypair("human:hardening-curator", "curator");
  for (const principal of [hubSigner, curatorSigner]) {
    if (!engine.getPrincipal(principal.principalId)) engine.registerPrincipal(principal);
  }
  for (const [id, name] of [
    ["dept:finance", "Finance"],
    ["org:finance", "Org Finance"],
    ["dept:siem", "SIEM"],
  ] as const) {
    if (!engine.getScope(id)) engine.createScope({ id, name, kind: "team" }, hubSigner);
  }
  const hub = createTeamHub({
    engine,
    signer: hubSigner,
    curatorSigner,
    adminKey: ADMIN_KEY,
    ...(options.now ? { now: options.now } : {}),
  });
  const info = await hub.listen(0, "127.0.0.1");
  return {
    running: {
      engine,
      hub,
      baseUrl: info.url,
      async close() {
        await hub.close();
        engine.close();
      },
    },
    hubSigner,
    curatorSigner,
  };
}

// ---------------------------------------------------------------------------
// durable key registry
// ---------------------------------------------------------------------------

describe("durable HubAuth key registry", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-hub-keys-"));
  const dbPath = join(dir, "hub.db");
  let running: RunningHub | undefined;
  // One hub identity across every restart, exactly like the persisted 0600
  // identity file a deployment uses.
  const persistedHubSigner = generateKeypair(
    "pr_hub_hardening",
    "service",
    "hub_hardening",
    "pr_owner_hardening",
  );
  const persistedCuratorSigner = generateKeypair("human:hardening-curator", "curator");

  afterAll(async () => {
    await running?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("minted keys survive a restart, revocations survive too, and no plaintext is stored", async () => {
    // --- first boot -------------------------------------------------------
    const first = await startHub({
      dbPath,
      hubSigner: persistedHubSigner,
      curatorSigner: persistedCuratorSigner,
    });
    running = first.running;

    const minted = await http(first.running.baseUrl, "POST", "/v1/admin/keys", {
      name: "durable-writer",
      role: "writer",
      allowedScopes: ["dept:finance"],
      qpm: 120,
      kind: "agent",
    }, auth(ADMIN_KEY));
    expect(minted.status).toBe(201);
    const secret = minted.json?.["key"] as string;
    const keyId = minted.json?.["keyId"] as string;
    expect(secret.startsWith("cxk_")).toBe(true);

    const used = await http(first.running.baseUrl, "POST", "/v1/record", {
      scope: "dept:finance",
      content: "durable key writes before restart",
    }, auth(secret));
    expect(used.status).toBe(201);

    // Only the hash is on disk, never the secret.
    const row = first.running.engine.db
      .prepare("SELECT * FROM hub_api_keys WHERE key_id = ?")
      .get<Record<string, unknown>>(keyId);
    expect(row).toBeTruthy();
    expect(row?.["key_hash"]).toBe(sha256Hex(secret));
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("cxk_");
    expect(serialized).toContain("dept:finance");
    expect(typeof row?.["last_used_at"]).toBe("string");

    await first.running.close();
    running = undefined;

    // --- second boot: same file, fresh process ----------------------------
    const second = await startHub({
      dbPath,
      hubSigner: persistedHubSigner,
      curatorSigner: persistedCuratorSigner,
    });
    running = second.running;

    const stillValid = await http(second.running.baseUrl, "POST", "/v1/record", {
      scope: "dept:finance",
      content: "durable key writes after restart",
    }, auth(secret));
    expect(stillValid.status).toBe(201);

    // The bootstrap admin key was re-minted from the same env secret and did
    // not duplicate or invalidate the stored record.
    const listed = await http(second.running.baseUrl, "GET", "/v1/admin/keys", undefined, auth(ADMIN_KEY));
    expect(listed.status).toBe(200);
    const keys = listed.json?.["keys"] as Array<{ keyId: string }>;
    expect(keys.filter((key) => key.keyId === keyId)).toHaveLength(1);

    const revoked = await http(
      second.running.baseUrl,
      "DELETE",
      `/v1/admin/keys/${encodeURIComponent(keyId)}`,
      undefined,
      auth(ADMIN_KEY),
    );
    expect(revoked.status).toBe(200);

    const rejected = await http(second.running.baseUrl, "POST", "/v1/record", {
      scope: "dept:finance",
      content: "revoked key must fail",
    }, auth(secret));
    expect(rejected.status).toBe(401);
    expect(rejected.json?.["code"]).toBe("invalid_api_key");

    await second.running.close();
    running = undefined;

    // --- third boot: revocation is durable --------------------------------
    const third = await startHub({
      dbPath,
      hubSigner: persistedHubSigner,
      curatorSigner: persistedCuratorSigner,
    });
    running = third.running;

    const stillRevoked = await http(third.running.baseUrl, "POST", "/v1/record", {
      scope: "dept:finance",
      content: "revoked key must still fail after restart",
    }, auth(secret));
    expect(stillRevoked.status).toBe(401);

    const revokedRow = third.running.engine.db
      .prepare("SELECT revoked_at FROM hub_api_keys WHERE key_id = ?")
      .get<{ revoked_at: string | null }>(keyId);
    expect(revokedRow?.revoked_at).toBeTruthy();
  });

  test("a standalone HubAuth without a db stays in-memory", () => {
    const standalone = new HubAuth();
    const minted = standalone.mintKey({
      name: "memory-only",
      role: "reader",
      allowedScopes: ["dept:finance"],
    });
    const accepted = standalone.authenticate(
      new Request("http://hub.test/v1/recall", { headers: { "x-api-key": minted.key } }),
    );
    expect(accepted.principalId).toBe(minted.record.principalId);
    expect(standalone.revokeKey(minted.keyId)).toBe(true);
    expect(() =>
      standalone.authenticate(
        new Request("http://hub.test/v1/recall", { headers: { "x-api-key": minted.key } }),
      ),
    ).toThrow(/invalid or revoked/u);
  });
});

// ---------------------------------------------------------------------------
// hub.erasure_receipt
// ---------------------------------------------------------------------------

describe("hub.erasure_receipt enforcement", () => {
  let running: RunningHub;
  let hubSigner: PrincipalKeypair;
  let curatorSigner: PrincipalKeypair;
  let positiveSigner: PrincipalKeypair;
  let negativeSigner: PrincipalKeypair;
  let offlineSigner: PrincipalKeypair;
  let curatorKey: string;
  let offlineKey: string;

  beforeAll(async () => {
    const started = await startHub({});
    running = started.running;
    hubSigner = started.hubSigner;
    curatorSigner = started.curatorSigner;
    positiveSigner = generateKeypair("pr_replica_positive", "agent", "replica_positive", "pr_owner_hardening");
    negativeSigner = generateKeypair("pr_replica_negative", "agent", "replica_negative", "pr_owner_hardening");
    offlineSigner = generateKeypair("pr_replica_offline", "agent", "replica_offline", "pr_owner_hardening");
    for (const principal of [positiveSigner, negativeSigner, offlineSigner]) {
      if (!running.engine.getPrincipal(principal.principalId)) {
        running.engine.registerPrincipal(principal);
      }
    }
    curatorKey = running.hub.auth.mintKey({
      name: "hardening-curator-key",
      role: "curator",
      allowedScopes: ["dept:finance", "org:finance"],
      principalId: curatorSigner.principalId,
    }).key;
    offlineKey = running.hub.auth.mintKey({
      name: "offline-replica",
      role: "writer",
      allowedScopes: ["dept:finance"],
      kind: "agent",
      principalId: offlineSigner.principalId,
      replicaId: "rep-offline",
    }).key;
  });

  afterAll(async () => {
    await running?.close();
  });

  test("verified positive + negative receipts, one offline replica marked non_compliant, reads refused, then restored", async () => {
    // Three registered replicas all hold dept:finance.
    for (const [replicaId, signer] of [
      ["rep-positive", positiveSigner],
      ["rep-negative", negativeSigner],
      ["rep-offline", offlineSigner],
    ] as const) {
      const registered = await http(running.baseUrl, "POST", "/v1/hub/replicas", {
        replicaId,
        principalId: signer.principalId,
        scopeIds: ["dept:finance"],
        region: "eu",
      }, auth(curatorKey));
      expect(registered.status).toBe(201);
    }

    const registeredList = await http(running.baseUrl, "GET", "/v1/hub/replicas", undefined, auth(curatorKey));
    expect(registeredList.status).toBe(200);
    expect((registeredList.json?.["replicas"] as unknown[]).length).toBeGreaterThanOrEqual(3);

    // Positive control: a different subject's data must survive everything below.
    const survivor = await http(running.baseUrl, "POST", "/v1/record", {
      scope: "dept:finance",
      content: "data-subject:77 salary band L4",
      cryptoShred: true,
    }, auth(curatorKey));
    expect(survivor.status).toBe(201);
    const survivorId = survivor.json?.["evidenceId"] as string;

    const recorded = await http(running.baseUrl, "POST", "/v1/record", {
      scope: "dept:finance",
      content: "data-subject:42 salary band L5",
      cryptoShred: true,
    }, auth(curatorKey));
    expect(recorded.status).toBe(201);
    const evidenceId = recorded.json?.["evidenceId"] as string;

    // First pass discovers the tombstone the hub will certify.
    const probe = await http(running.baseUrl, "POST", "/v1/hub/erasure-certificate", {
      scope: "dept:finance",
      evidenceId,
      subject: "data-subject:42",
      reason: "gdpr.article17",
    }, auth(curatorKey));
    expect(probe.status).toBe(201);
    const probeCertificate = probe.json?.["certificate"] as ErasureCertificate;
    const tombstoneId = probeCertificate.hubReceipt.tombstoneId;
    const valueHash = probeCertificate.hubReceipt.valueHash;

    const positive: DeletionReceipt = createDeletionReceipt(
      {
        tombstoneId,
        scopeId: "dept:finance",
        valueHash,
        replicaId: "rep-positive",
        transport: "test-loopback",
        seq: probeCertificate.hubReceipt.seq,
        appliedAt: Date.now(),
      },
      positiveSigner,
    );
    const negative = negativeReceipt({
      replicaId: "rep-negative",
      scopeId: "dept:finance",
      tombstoneId,
      signer: negativeSigner,
    });

    const sealed = await http(running.baseUrl, "POST", "/v1/hub/erasure-certificate", {
      scope: "dept:finance",
      evidenceId,
      subject: "data-subject:42",
      reason: "gdpr.article17",
      receiptDeadlineHours: 0,
      replicaReceipts: [positive, negative],
    }, auth(curatorKey));
    expect(sealed.status).toBe(201);
    const certificate = sealed.json?.["certificate"] as ErasureCertificate;

    expect(certificate.replicas.verified).toBe(2);
    expect(certificate.replicas.nonCompliant).toContain("rep-offline");
    expect(certificate.replicas.nonCompliant).not.toContain("rep-positive");
    expect(certificate.replicas.nonCompliant).not.toContain("rep-negative");
    expect(certificate.manifest.map((entry) => entry.replicaId)).toEqual(
      expect.arrayContaining(["rep-positive", "rep-negative"]),
    );
    expect(certificate.manifest.every((entry) => entry.verified)).toBe(true);
    expect(certificate.replicas.pending ?? []).not.toContain("rep-positive");

    // The manifest endpoint agrees with the sealed certificate.
    const manifest = await http(
      running.baseUrl,
      "GET",
      "/v1/hub/erasure-requests?scope=dept%3Afinance",
      undefined,
      auth(curatorKey),
    );
    expect(manifest.status).toBe(200);
    const requests = manifest.json?.["requests"] as Array<{
      requestId: string;
      replicas: Array<{ replicaId: string; status: string; receiptKind?: string }>;
    }>;
    const sealedRequest = requests.find((entry) => entry.replicas.some((replica) => replica.replicaId === "rep-offline"));
    expect(sealedRequest).toBeTruthy();
    const offline = sealedRequest?.replicas.find((replica) => replica.replicaId === "rep-offline");
    expect(offline?.status).toBe("non_compliant");
    const negativeStatus = sealedRequest?.replicas.find((replica) => replica.replicaId === "rep-negative");
    expect(negativeStatus?.status).toBe("verified");
    expect(negativeStatus?.receiptKind).toBe("negative");

    // Enforcement: the offline replica's reads are refused on that scope,
    // attributed by header and by key-bound replica id.
    const refusedRecall = await http(running.baseUrl, "POST", "/v1/recall", {
      scope: "dept:finance",
      query: "salary band",
    }, { ...auth(curatorKey), "x-cortex-replica-id": "rep-offline" });
    expect(refusedRecall.status).toBe(403);
    expect(refusedRecall.json?.["code"]).toBe("replica_non_compliant");

    const refusedByKey = await http(running.baseUrl, "POST", "/v1/recall", {
      scope: "dept:finance",
      query: "salary band",
    }, auth(offlineKey));
    expect(refusedByKey.status).toBe(403);
    expect(refusedByKey.json?.["code"]).toBe("replica_non_compliant");

    const refusedGraph = await http(
      running.baseUrl,
      "GET",
      "/v1/graph?scope=dept%3Afinance",
      undefined,
      { ...auth(curatorKey), "x-cortex-replica-id": "rep-offline" },
    );
    expect(refusedGraph.status).toBe(403);
    expect(refusedGraph.json?.["code"]).toBe("replica_non_compliant");

    const refusedExport = await http(
      running.baseUrl,
      "GET",
      "/v1/sync/export?scope=dept%3Afinance",
      undefined,
      { ...auth(curatorKey), "x-cortex-replica-id": "rep-offline" },
    );
    expect(refusedExport.status).toBe(403);
    expect(refusedExport.json?.["code"]).toBe("replica_non_compliant");

    // Positive controls: compliant replicas and the hub itself keep reading.
    const compliantRecall = await http(running.baseUrl, "POST", "/v1/recall", {
      scope: "dept:finance",
      query: "salary band",
    }, { ...auth(curatorKey), "x-cortex-replica-id": "rep-positive" });
    expect(compliantRecall.status).toBe(200);

    const hubRecall = await http(running.baseUrl, "POST", "/v1/recall", {
      scope: "dept:finance",
      query: "salary band",
    }, auth(curatorKey));
    expect(hubRecall.status).toBe(200);

    const compliantExport = await http(
      running.baseUrl,
      "GET",
      "/v1/sync/export?scope=dept%3Afinance",
      undefined,
      { ...auth(curatorKey), "x-cortex-replica-id": "rep-positive" },
    );
    expect(compliantExport.status).toBe(200);

    // The other subject's data survived the erasure on the hub.
    expect(running.engine.getEvidence(survivorId)?.status).toBe("active");
    const survivorRecall = await http(running.baseUrl, "POST", "/v1/recall", {
      scope: "dept:finance",
      query: "data-subject:77",
    }, auth(curatorKey));
    expect(survivorRecall.status).toBe(200);
    expect(survivorRecall.text).toContain("data-subject:77");

    // The offline replica comes back and submits a valid signed receipt.
    const lateReceipt: DeletionReceipt = createDeletionReceipt(
      {
        tombstoneId,
        scopeId: "dept:finance",
        valueHash,
        replicaId: "rep-offline",
        transport: "test-loopback-late",
        seq: probeCertificate.hubReceipt.seq,
        appliedAt: Date.now(),
      },
      offlineSigner,
    );
    const submitted = await http(running.baseUrl, "POST", "/v1/sync/receipts", {
      receipt: lateReceipt,
    }, auth(curatorKey));
    expect(submitted.status).toBe(201);
    expect(Number(submitted.json?.["erasureRequestsSatisfied"])).toBeGreaterThanOrEqual(1);

    const restoredRecall = await http(running.baseUrl, "POST", "/v1/recall", {
      scope: "dept:finance",
      query: "salary band",
    }, { ...auth(curatorKey), "x-cortex-replica-id": "rep-offline" });
    expect(restoredRecall.status).toBe(200);

    const restoredByKey = await http(running.baseUrl, "POST", "/v1/recall", {
      scope: "dept:finance",
      query: "salary band",
    }, auth(offlineKey));
    expect(restoredByKey.status).toBe(200);

    const restoredManifest = await http(
      running.baseUrl,
      "GET",
      "/v1/hub/erasure-requests?scope=dept%3Afinance",
      undefined,
      auth(curatorKey),
    );
    const restoredRequests = restoredManifest.json?.["requests"] as Array<{
      requestId: string;
      replicas: Array<{ replicaId: string; status: string }>;
      nonCompliant: string[];
    }>;
    const updated = restoredRequests.find((entry) => entry.requestId === sealedRequest?.requestId);
    expect(updated?.nonCompliant ?? []).toEqual([]);
    expect(updated?.replicas.every((replica) => replica.status === "verified")).toBe(true);
    expect(hubSigner.principalId).toBe(running.hub.signer.principalId);
  });

  test("an unsigned or tampered negative receipt is refused", async () => {
    const recorded = await http(running.baseUrl, "POST", "/v1/record", {
      scope: "dept:finance",
      content: "data-subject:88 signed receipt probe",
      cryptoShred: true,
    }, auth(curatorKey));
    expect(recorded.status).toBe(201);
    const evidenceId = recorded.json?.["evidenceId"] as string;

    const probe = await http(running.baseUrl, "POST", "/v1/hub/erasure-certificate", {
      scope: "dept:finance",
      evidenceId,
      subject: "data-subject:88",
      reason: "gdpr.article17",
    }, auth(curatorKey));
    expect(probe.status).toBe(201);
    const tombstoneId = (probe.json?.["certificate"] as ErasureCertificate).hubReceipt.tombstoneId;

    const forged = negativeReceipt({
      replicaId: "rep-negative",
      scopeId: "dept:finance",
      tombstoneId,
      signer: negativeSigner,
    });
    forged["signedAt"] = ((forged["signedAt"] as number) ?? 0) + 1;

    const rejected = await http(running.baseUrl, "POST", "/v1/hub/erasure-certificate", {
      scope: "dept:finance",
      evidenceId,
      subject: "data-subject:88",
      reason: "gdpr.article17",
      receiptDeadlineHours: 0,
      replicaReceipts: [forged],
    }, auth(curatorKey));
    expect(rejected.status).toBe(400);
    expect(String(rejected.json?.["code"])).toContain("erasure");
  });
});

// ---------------------------------------------------------------------------
// hub.residency
// ---------------------------------------------------------------------------

describe("hub.residency", () => {
  let running: RunningHub;
  let curatorSigner: PrincipalKeypair;
  let euSigner: PrincipalKeypair;
  let usSigner: PrincipalKeypair;
  let curatorKey: string;

  beforeAll(async () => {
    const started = await startHub({});
    running = started.running;
    curatorSigner = started.curatorSigner;
    euSigner = generateKeypair("pr_replica_eu_only", "agent", "replica_eu_only", "pr_owner_hardening");
    usSigner = generateKeypair("pr_replica_us_only", "agent", "replica_us_only", "pr_owner_hardening");
    for (const principal of [euSigner, usSigner]) {
      if (!running.engine.getPrincipal(principal.principalId)) running.engine.registerPrincipal(principal);
    }
    curatorKey = running.hub.auth.mintKey({
      name: "residency-curator",
      role: "curator",
      allowedScopes: ["org:finance"],
      principalId: curatorSigner.principalId,
    }).key;
  });

  afterAll(async () => {
    await running?.close();
  });

  test("a non-EU replica is refused an EU-only scope; an EU replica and the hub are accepted", async () => {
    const declared = await http(running.baseUrl, "POST", "/v1/hub/residency", {
      scope: "org:finance",
      regions: ["eu"],
    }, auth(curatorKey));
    expect(declared.status).toBe(200);

    for (const [replicaId, signer, region] of [
      ["rep-eu", euSigner, "eu-west-1"],
      ["rep-us", usSigner, "us-east-1"],
    ] as const) {
      const registered = await http(running.baseUrl, "POST", "/v1/hub/replicas", {
        replicaId,
        principalId: signer.principalId,
        scopeIds: ["org:finance"],
        region,
      }, auth(curatorKey));
      expect(registered.status).toBe(201);
    }

    const exported = await http(running.baseUrl, "POST", "/v1/record", {
      scope: "org:finance",
      content: "EU-only finance record",
    }, auth(curatorKey));
    expect(exported.status).toBe(201);

    const refused = await http(
      running.baseUrl,
      "GET",
      "/v1/sync/export?scope=org%3Afinance",
      undefined,
      { ...auth(curatorKey), "x-cortex-replica-id": "rep-us" },
    );
    expect(refused.status).toBe(403);
    expect(refused.json?.["code"]).toBe("residency_violation");

    const allowed = await http(
      running.baseUrl,
      "GET",
      "/v1/sync/export?scope=org%3Afinance",
      undefined,
      { ...auth(curatorKey), "x-cortex-replica-id": "rep-eu" },
    );
    expect(allowed.status).toBe(200);
    expect((allowed.json?.["scopeId"] as string) === "org:finance").toBe(true);

    const anonymous = await http(
      running.baseUrl,
      "GET",
      "/v1/sync/export?scope=org%3Afinance",
      undefined,
      auth(curatorKey),
    );
    expect(anonymous.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// content-free SIEM export
// ---------------------------------------------------------------------------

describe("GET /v1/audit/siem", () => {
  let running: RunningHub;
  let hubSigner: PrincipalKeypair;
  let curatorKey: string;
  let writerKey: string;
  let auditorKey: string;
  let readerKey: string;
  const plaintext = "SIEM secret payload never leaves the hub";

  beforeAll(async () => {
    const started = await startHub({});
    running = started.running;
    hubSigner = started.hubSigner;
    writerKey = running.hub.auth.mintKey({
      name: "siem-writer",
      role: "writer",
      allowedScopes: ["dept:siem"],
      kind: "agent",
    }).key;
    readerKey = running.hub.auth.mintKey({
      name: "siem-reader",
      role: "reader",
      allowedScopes: ["dept:siem"],
      kind: "agent",
    }).key;
    curatorKey = running.hub.auth.mintKey({
      name: "siem-curator",
      role: "curator",
      allowedScopes: ["dept:siem"],
      principalId: started.curatorSigner.principalId,
    }).key;
    auditorKey = running.hub.auth.mintKey({
      name: "siem-auditor",
      role: "auditor",
      allowedScopes: ["dept:siem"],
    }).key;

    const recorded = await http(running.baseUrl, "POST", "/v1/record", {
      scope: "dept:siem",
      content: plaintext,
      metadata: { secretNote: plaintext },
    }, auth(writerKey));
    expect(recorded.status).toBe(201);
    const evidenceId = recorded.json?.["evidenceId"] as string;
    const asserted = await http(running.baseUrl, "POST", "/v1/assert", {
      scope: "dept:siem",
      claimKey: "siem.claim",
      content: plaintext,
      derivedFrom: [evidenceId],
    }, auth(writerKey));
    expect(asserted.status).toBe(201);
  });

  afterAll(async () => {
    await running?.close();
  });

  test("emits NDJSON with a signed checkpoint, paginates, and leaks no plaintext", async () => {
    const first = await http(
      running.baseUrl,
      "GET",
      "/v1/audit/siem?scope=dept%3Asiem&limit=2",
      undefined,
      auth(curatorKey),
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toContain("application/x-ndjson");
    const lines = first.text.trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(3);
    const entries = lines.slice(0, -1).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      for (const key of [
        "seq",
        "scopeId",
        "entryType",
        "targetId",
        "payloadHash",
        "prevHash",
        "entryHash",
        "signature",
        "signedBy",
        "createdAt",
      ]) {
        expect(entry[key]).toBeDefined();
      }
      for (const forbidden of ["content", "metadata", "claim", "belief", "quotes"]) {
        expect(entry[forbidden]).toBeUndefined();
      }
      expect(entry["scopeId"]).toBe("dept:siem");
      expect(typeof entry["payloadHash"]).toBe("string");
    }
    const checkpointLine = JSON.parse(lines[lines.length - 1] as string) as Record<string, unknown>;
    expect(checkpointLine["type"]).toBe("checkpoint");
    const checkpoint = checkpointLine["checkpoint"] as Record<string, unknown>;
    expect(checkpoint["scopeId"]).toBe("dept:siem");
    expect(checkpoint["entries"]).toBe(2);
    expect(checkpoint["headHash"]).toBe(entries[1]?.["entryHash"]);
    expect(
      verifySignature(
        canonicalize(checkpoint),
        checkpointLine["signature"] as string,
        hubSigner.publicKeyPem,
      ),
    ).toBe(true);
    expect(checkpoint["signedBy"]).toBe(hubSigner.principalId);

    // Cursor pagination never repeats a seq.
    const cursor = checkpoint["lastSeq"] as number;
    const second = await http(
      running.baseUrl,
      "GET",
      `/v1/audit/siem?scope=dept%3Asiem&afterSeq=${cursor}&limit=1000`,
      undefined,
      auth(curatorKey),
    );
    expect(second.status).toBe(200);
    const secondLines = second.text.trim().split("\n");
    const secondEntries = secondLines.slice(0, -1).map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const entry of secondEntries) {
      expect(Number(entry["seq"])).toBeGreaterThan(cursor);
    }
    const tailCheckpoint = JSON.parse(secondLines[secondLines.length - 1] as string) as Record<string, unknown>;
    const tailBody = tailCheckpoint["checkpoint"] as Record<string, unknown>;
    if (secondEntries.length === 0) {
      expect(tailBody["entries"]).toBe(0);
    } else {
      expect(tailBody["headHash"]).toBe(secondEntries[secondEntries.length - 1]?.["entryHash"]);
    }

    // No evidence/belief plaintext in the entire export.
    expect(first.text).not.toContain(plaintext);
    expect(second.text).not.toContain(plaintext);
    expect(first.text).not.toContain("secretNote");
    expect(first.text).not.toContain("metadata");

    // Scope isolation: an unknown/forbidden scope is a scope violation.
    const crossScope = await http(
      running.baseUrl,
      "GET",
      "/v1/audit/siem?scope=dept%3Aother",
      undefined,
      auth(curatorKey),
    );
    expect(crossScope.status).toBe(403);
    expect(crossScope.json?.["code"]).toBe("scope_violation");
  });

  test("auditor is accepted; writer and reader are refused", async () => {
    const auditor = await http(
      running.baseUrl,
      "GET",
      "/v1/audit/siem?scope=dept%3Asiem",
      undefined,
      auth(auditorKey),
    );
    expect(auditor.status).toBe(200);
    expect(auditor.text).toContain("\"scopeId\":\"dept:siem\"");

    for (const key of [writerKey, readerKey]) {
      const denied = await http(
        running.baseUrl,
        "GET",
        "/v1/audit/siem?scope=dept%3Asiem",
        undefined,
        auth(key),
      );
      expect(denied.status).toBe(403);
      expect(denied.json?.["code"]).toBe("siem_required");
    }

    // An auditor can read receipts/metrics-adjacent hashes but not payloads.
    const recall = await http(running.baseUrl, "POST", "/v1/recall", {
      scope: "dept:siem",
      query: "SIEM",
    }, auth(auditorKey));
    expect(recall.status).toBe(403);
    expect(recall.json?.["code"]).toBe("insufficient_role");
  });
});
