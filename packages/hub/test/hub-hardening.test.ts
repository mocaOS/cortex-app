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

// ---------------------------------------------------------------------------
// security review regressions: replica identity binding + receipt provenance
// ---------------------------------------------------------------------------

describe("replica identity binding and receipt provenance", () => {
  let running: RunningHub;
  let curatorSigner: PrincipalKeypair;
  let goodSigner: PrincipalKeypair;
  let badSigner: PrincipalKeypair;
  let euSigner: PrincipalKeypair;
  let usSigner: PrincipalKeypair;
  let curatorKey: string;
  let goodKey: string;
  let badKey: string;
  let ghostKey: string;
  let usKey: string;
  let auditorKey: string;
  let badTombstone: string;
  let badValueHash: string;
  let badSeq: number;
  let badTombstoneA: string;
  let badValueHashA: string;
  let badSeqA: number;

  beforeAll(async () => {
    const started = await startHub({});
    running = started.running;
    curatorSigner = started.curatorSigner;
    goodSigner = generateKeypair("pr_replica_good", "agent", "replica_good", "pr_owner_hardening");
    badSigner = generateKeypair("pr_replica_bad", "agent", "replica_bad", "pr_owner_hardening");
    euSigner = generateKeypair("pr_replica_eu2", "agent", "replica_eu2", "pr_owner_hardening");
    usSigner = generateKeypair("pr_replica_us2", "agent", "replica_us2", "pr_owner_hardening");
    for (const principal of [goodSigner, badSigner, euSigner, usSigner]) {
      if (!running.engine.getPrincipal(principal.principalId)) running.engine.registerPrincipal(principal);
    }
    curatorKey = running.hub.auth.mintKey({
      name: "security-curator",
      role: "curator",
      allowedScopes: ["dept:finance", "org:finance"],
      principalId: curatorSigner.principalId,
    }).key;
    goodKey = running.hub.auth.mintKey({
      name: "rep-good-key",
      role: "writer",
      allowedScopes: ["dept:finance"],
      kind: "agent",
      principalId: goodSigner.principalId,
      replicaId: "rep-good",
    }).key;
    badKey = running.hub.auth.mintKey({
      name: "rep-bad-key",
      role: "writer",
      allowedScopes: ["dept:finance"],
      kind: "agent",
      principalId: badSigner.principalId,
      replicaId: "rep-bad",
    }).key;
    ghostKey = running.hub.auth.mintKey({
      name: "rep-ghost-key",
      role: "writer",
      allowedScopes: ["dept:finance"],
      kind: "agent",
      replicaId: "rep-ghost",
    }).key;
    usKey = running.hub.auth.mintKey({
      name: "rep-us-key",
      role: "writer",
      allowedScopes: ["org:finance"],
      kind: "agent",
      principalId: usSigner.principalId,
      replicaId: "rep-us",
    }).key;
    auditorKey = running.hub.auth.mintKey({
      name: "security-auditor",
      role: "auditor",
      allowedScopes: ["dept:finance", "org:finance"],
    }).key;

    for (const [replicaId, signer, scopeIds, region] of [
      ["rep-good", goodSigner, ["dept:finance"], "eu"],
      ["rep-bad", badSigner, ["dept:finance"], "eu"],
      ["rep-eu", euSigner, ["org:finance"], "eu-west-1"],
      ["rep-us", usSigner, ["org:finance"], "us-east-1"],
    ] as const) {
      const registered = await http(running.baseUrl, "POST", "/v1/hub/replicas", {
        replicaId,
        principalId: signer.principalId,
        scopeIds,
        region,
      }, auth(curatorKey));
      expect(registered.status).toBe(201);
    }
    const residency = await http(running.baseUrl, "POST", "/v1/hub/residency", {
      scope: "org:finance",
      regions: ["eu"],
    }, auth(curatorKey));
    expect(residency.status).toBe(200);
  });

  afterAll(async () => {
    await running?.close();
  });

  /** Record one subject and return the tombstone the hub will certify. */
  async function recordAndProbe(content: string, subject: string): Promise<{
    evidenceId: string;
    tombstoneId: string;
    valueHash: string;
    seq: number;
  }> {
    const recorded = await http(running.baseUrl, "POST", "/v1/record", {
      scope: "dept:finance",
      content,
      cryptoShred: true,
    }, auth(curatorKey));
    expect(recorded.status).toBe(201);
    const evidenceId = recorded.json?.["evidenceId"] as string;
    const probe = await http(running.baseUrl, "POST", "/v1/hub/erasure-certificate", {
      scope: "dept:finance",
      evidenceId,
      subject,
      reason: "gdpr.article17",
    }, auth(curatorKey));
    expect(probe.status).toBe(201);
    const certificate = probe.json?.["certificate"] as ErasureCertificate;
    return {
      evidenceId,
      tombstoneId: certificate.hubReceipt.tombstoneId,
      valueHash: certificate.hubReceipt.valueHash,
      seq: certificate.hubReceipt.seq,
    };
  }

  test("a header can never override a bound key; unregistered bindings fail closed", async () => {
    const target = await recordAndProbe("payload-secret-A salary band L5", "subject:A");
    badTombstoneA = target.tombstoneId;
    badValueHashA = target.valueHash;
    badSeqA = target.seq;
    const goodReceipt: DeletionReceipt = createDeletionReceipt(
      {
        tombstoneId: target.tombstoneId,
        scopeId: "dept:finance",
        valueHash: target.valueHash,
        replicaId: "rep-good",
        transport: "test-loopback",
        seq: target.seq,
        appliedAt: Date.now(),
      },
      goodSigner,
    );
    const sealed = await http(running.baseUrl, "POST", "/v1/hub/erasure-certificate", {
      scope: "dept:finance",
      evidenceId: target.evidenceId,
      subject: "subject:A",
      reason: "gdpr.article17",
      receiptDeadlineHours: 0,
      replicaReceipts: [goodReceipt],
    }, auth(curatorKey));
    expect(sealed.status).toBe(201);
    const certificate = sealed.json?.["certificate"] as ErasureCertificate;
    expect(certificate.replicas.verified).toBe(1);
    expect(certificate.replicas.nonCompliant).toContain("rep-bad");
    expect(certificate.replicas.nonCompliant).not.toContain("rep-good");

    // A key bound to non-compliant rep-bad cannot launder its identity through
    // the header, and no payload is emitted either way.
    const byBoundKey = await http(running.baseUrl, "POST", "/v1/recall", {
      scope: "dept:finance",
      query: "payload-secret-A",
    }, auth(badKey));
    expect(byBoundKey.status).toBe(403);
    expect(byBoundKey.json?.["code"]).toBe("replica_non_compliant");

    const headerOverride = await http(running.baseUrl, "POST", "/v1/recall", {
      scope: "dept:finance",
      query: "payload-secret-A",
    }, { ...auth(badKey), "x-cortex-replica-id": "rep-good" });
    expect(headerOverride.status).toBe(403);
    expect(headerOverride.json?.["code"]).toBe("replica_mismatch");
    expect(headerOverride.text).not.toContain("payload-secret-A");

    // A key bound to a replica that was never registered fails closed.
    const unregisteredBinding = await http(running.baseUrl, "POST", "/v1/recall", {
      scope: "dept:finance",
      query: "payload-secret-A",
    }, auth(ghostKey));
    expect(unregisteredBinding.status).toBe(403);
    expect(unregisteredBinding.json?.["code"]).toBe("replica_unknown");

    // A US-bound key claiming to be the EU replica cannot escape residency.
    const residencyClaim = await http(
      running.baseUrl,
      "GET",
      "/v1/sync/export?scope=org%3Afinance",
      undefined,
      { ...auth(usKey), "x-cortex-replica-id": "rep-eu" },
    );
    expect(residencyClaim.status).toBe(403);
    expect(residencyClaim.json?.["code"]).toBe("replica_mismatch");

    // Positive controls: the compliant replica reads, and an unbound key may
    // still present a registered replica header.
    const goodRecall = await http(running.baseUrl, "POST", "/v1/recall", {
      scope: "dept:finance",
      query: "payload-secret-A",
    }, auth(goodKey));
    expect(goodRecall.status).toBe(200);

    const euReplicaExport = await http(
      running.baseUrl,
      "GET",
      "/v1/sync/export?scope=org%3Afinance",
      undefined,
      { ...auth(curatorKey), "x-cortex-replica-id": "rep-eu" },
    );
    expect(euReplicaExport.status).toBe(200);
  });

  test("receipts must be signed by the replica's registered principal", async () => {
    const target = await recordAndProbe("payload-secret-B salary band L6", "subject:B");
    badTombstone = target.tombstoneId;
    badValueHash = target.valueHash;
    badSeq = target.seq;

    // A negative receipt for rep-bad signed by rep-good's principal is refused
    // and never satisfies the deadline.
    const wrongNegative = negativeReceipt({
      replicaId: "rep-bad",
      scopeId: "dept:finance",
      tombstoneId: target.tombstoneId,
      signer: goodSigner,
    });
    const rejectedNegative = await http(running.baseUrl, "POST", "/v1/hub/erasure-certificate", {
      scope: "dept:finance",
      evidenceId: target.evidenceId,
      subject: "subject:B",
      reason: "gdpr.article17",
      receiptDeadlineHours: 0,
      negativeReceipts: [wrongNegative],
    }, auth(curatorKey));
    expect(rejectedNegative.status).toBe(403);
    expect(rejectedNegative.json?.["code"]).toBe("sync.receipt_principal_mismatch");

    // The same forgery shape as a positive receipt on the sync endpoint.
    const wrongPositive: DeletionReceipt = createDeletionReceipt(
      {
        tombstoneId: target.tombstoneId,
        scopeId: "dept:finance",
        valueHash: target.valueHash,
        replicaId: "rep-bad",
        transport: "forged-positive",
        seq: target.seq,
        appliedAt: Date.now(),
      },
      goodSigner,
    );
    const rejectedPositive = await http(running.baseUrl, "POST", "/v1/sync/receipts", {
      receipt: wrongPositive,
    }, auth(curatorKey));
    expect(rejectedPositive.status).toBe(403);
    expect(rejectedPositive.json?.["code"]).toBe("sync.receipt_principal_mismatch");

    // Seal with an overdue deadline: the forged receipt did not unblock rep-bad.
    // rep-good files a valid receipt so it stays a compliant positive control.
    const goodReceiptB: DeletionReceipt = createDeletionReceipt(
      {
        tombstoneId: target.tombstoneId,
        scopeId: "dept:finance",
        valueHash: target.valueHash,
        replicaId: "rep-good",
        transport: "test-loopback",
        seq: target.seq,
        appliedAt: Date.now(),
      },
      goodSigner,
    );
    const sealed = await http(running.baseUrl, "POST", "/v1/hub/erasure-certificate", {
      scope: "dept:finance",
      evidenceId: target.evidenceId,
      subject: "subject:B",
      reason: "gdpr.article17",
      receiptDeadlineHours: 0,
      replicaReceipts: [goodReceiptB],
    }, auth(curatorKey));
    expect(sealed.status).toBe(201);
    const certificate = sealed.json?.["certificate"] as ErasureCertificate;
    expect(certificate.replicas.nonCompliant).toContain("rep-bad");

    const stillBlocked = await http(running.baseUrl, "POST", "/v1/recall", {
      scope: "dept:finance",
      query: "payload-secret-B",
    }, auth(badKey));
    expect(stillBlocked.status).toBe(403);
    expect(stillBlocked.json?.["code"]).toBe("replica_non_compliant");

    // An unregistered replica cannot submit a receipt at all.
    const ghostReceipt: DeletionReceipt = createDeletionReceipt(
      {
        tombstoneId: target.tombstoneId,
        scopeId: "dept:finance",
        valueHash: target.valueHash,
        replicaId: "rep-ghost",
        transport: "ghost",
        seq: target.seq,
        appliedAt: Date.now(),
      },
      badSigner,
    );
    const ghostRejected = await http(running.baseUrl, "POST", "/v1/sync/receipts", {
      receipt: ghostReceipt,
    }, auth(curatorKey));
    expect(ghostRejected.status).toBe(403);
    expect(ghostRejected.json?.["code"]).toBe("replica_unknown");

    const manifest = await http(
      running.baseUrl,
      "GET",
      "/v1/hub/erasure-requests?scope=dept%3Afinance",
      undefined,
      auth(auditorKey),
    );
    expect(manifest.status).toBe(200);
    expect(manifest.text).not.toContain("payload-secret-B");
    const manifests = manifest.json?.["requests"] as Array<{
      requestId: string;
      replicas: Array<{ replicaId: string; status: string }>;
    }>;
    expect(
      manifests.some((entry) =>
        entry.replicas.some((replica) => replica.replicaId === "rep-bad" && replica.status === "non_compliant"),
      ),
    ).toBe(true);
  });

  test("a non_compliant replica cannot read through /mcp, /v1/work or /v1/watch", async () => {
    const mcpRecall = {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "cortex_recall",
        arguments: { scope_id: "dept:finance", query: "payload-secret-B" },
      },
    };

    const mcpDenied = await http(running.baseUrl, "POST", "/mcp", mcpRecall, auth(badKey));
    expect(mcpDenied.status).toBe(403);
    expect(mcpDenied.json?.["code"]).toBe("replica_non_compliant");
    expect(mcpDenied.text).not.toContain("payload-secret-B");

    const workDenied = await http(
      running.baseUrl,
      "GET",
      "/v1/work?scope=dept%3Afinance",
      undefined,
      auth(badKey),
    );
    expect(workDenied.status).toBe(403);
    expect(workDenied.json?.["code"]).toBe("replica_non_compliant");

    const watchDenied = await http(
      running.baseUrl,
      "GET",
      "/v1/watch?scope=dept%3Afinance",
      undefined,
      auth(badKey),
    );
    expect(watchDenied.status).toBe(403);
    expect(watchDenied.json?.["code"]).toBe("replica_non_compliant");

    // Positive control: the compliant replica is unaffected.
    const mcpAllowed = await http(running.baseUrl, "POST", "/mcp", mcpRecall, auth(goodKey));
    expect(mcpAllowed.status).toBe(200);

    // The replica comes back with authentic receipts signed by its own
    // principal for every outstanding deadline; every read surface recovers.
    const authenticA: DeletionReceipt = createDeletionReceipt(
      {
        tombstoneId: badTombstoneA,
        scopeId: "dept:finance",
        valueHash: badValueHashA,
        replicaId: "rep-bad",
        transport: "test-loopback-late-a",
        seq: badSeqA,
        appliedAt: Date.now(),
      },
      badSigner,
    );
    const acceptedA = await http(running.baseUrl, "POST", "/v1/sync/receipts", {
      receipt: authenticA,
    }, auth(curatorKey));
    expect(acceptedA.status).toBe(201);

    const authentic: DeletionReceipt = createDeletionReceipt(
      {
        tombstoneId: badTombstone,
        scopeId: "dept:finance",
        valueHash: badValueHash,
        replicaId: "rep-bad",
        transport: "test-loopback-late",
        seq: badSeq,
        appliedAt: Date.now(),
      },
      badSigner,
    );
    const accepted = await http(running.baseUrl, "POST", "/v1/sync/receipts", {
      receipt: authentic,
    }, auth(curatorKey));
    expect(accepted.status).toBe(201);
    expect(Number(accepted.json?.["erasureRequestsSatisfied"])).toBeGreaterThanOrEqual(1);

    const openRecall = await http(running.baseUrl, "POST", "/v1/recall", {
      scope: "dept:finance",
      query: "payload-secret-B",
    }, auth(badKey));
    expect(openRecall.status).toBe(200);

    const openMcp = await http(running.baseUrl, "POST", "/mcp", mcpRecall, auth(badKey));
    expect(openMcp.status).toBe(200);

    const openWork = await http(
      running.baseUrl,
      "GET",
      "/v1/work?scope=dept%3Afinance",
      undefined,
      auth(badKey),
    );
    expect(openWork.status).toBe(200);

    const openWatch = await http(
      running.baseUrl,
      "GET",
      "/v1/watch?scope=dept%3Afinance",
      undefined,
      auth(badKey),
    );
    expect(openWatch.status).toBe(200);
  });

  test("duplicate or unregistered receipts never inflate the verified replica count", async () => {
    const target = await recordAndProbe("payload-secret-D salary band L7", "subject:D");
    const goodReceipt: DeletionReceipt = createDeletionReceipt(
      {
        tombstoneId: target.tombstoneId,
        scopeId: "dept:finance",
        valueHash: target.valueHash,
        replicaId: "rep-good",
        transport: "loopback-a",
        seq: target.seq,
        appliedAt: Date.now(),
      },
      goodSigner,
    );
    const duplicateGood: DeletionReceipt = createDeletionReceipt(
      {
        tombstoneId: target.tombstoneId,
        scopeId: "dept:finance",
        valueHash: target.valueHash,
        replicaId: "rep-good",
        transport: "loopback-b",
        seq: target.seq,
        appliedAt: Date.now(),
      },
      goodSigner,
    );
    const unregistered: DeletionReceipt = createDeletionReceipt(
      {
        tombstoneId: target.tombstoneId,
        scopeId: "dept:finance",
        valueHash: target.valueHash,
        replicaId: "rep-ghost",
        transport: "ghost",
        seq: target.seq,
        appliedAt: Date.now(),
      },
      badSigner,
    );
    const sealed = await http(running.baseUrl, "POST", "/v1/hub/erasure-certificate", {
      scope: "dept:finance",
      evidenceId: target.evidenceId,
      subject: "subject:D",
      reason: "gdpr.article17",
      receiptDeadlineHours: 0,
      replicaReceipts: [goodReceipt, duplicateGood, unregistered],
    }, auth(curatorKey));
    expect(sealed.status).toBe(201);
    const certificate = sealed.json?.["certificate"] as ErasureCertificate;
    expect(certificate.manifest).toHaveLength(3);
    expect(certificate.replicas.verified).toBe(1);
    expect(certificate.replicas.nonCompliant).toContain("rep-bad");
  });
});

// ---------------------------------------------------------------------------
// security re-review: MCP plural / wildcard / omitted scope fan-out
// ---------------------------------------------------------------------------

describe("MCP multi-scope, wildcard and omitted-scope enforcement", () => {
  const PROBE_SCOPE = "scope:probe";
  const PROBE_PAYLOAD = "mcp-probe-payload unique-token-xyz";
  let running: RunningHub;
  let curatorSigner: PrincipalKeypair;
  let goodSigner: PrincipalKeypair;
  let badSigner: PrincipalKeypair;
  let curatorKey: string;
  let goodKey: string;
  let badKey: string;
  let otherScopeKey: string;
  let probeEvidenceId: string;
  let probeBeliefId: string;
  let probeWorkOrderId: string;

  beforeAll(async () => {
    const started = await startHub({});
    running = started.running;
    curatorSigner = started.curatorSigner;
    goodSigner = generateKeypair("pr_mcp_good", "agent", "mcp_good", "pr_owner_hardening");
    badSigner = generateKeypair("pr_mcp_bad", "agent", "mcp_bad", "pr_owner_hardening");
    for (const principal of [goodSigner, badSigner]) {
      if (!running.engine.getPrincipal(principal.principalId)) running.engine.registerPrincipal(principal);
    }
    if (!running.engine.getScope(PROBE_SCOPE)) {
      running.engine.createScope({ id: PROBE_SCOPE, name: "Probe", kind: "team" }, started.hubSigner);
    }
    if (!running.engine.getScope("scope:other")) {
      running.engine.createScope({ id: "scope:other", name: "Other", kind: "team" }, started.hubSigner);
    }

    curatorKey = running.hub.auth.mintKey({
      name: "mcp-curator",
      role: "curator",
      allowedScopes: [PROBE_SCOPE],
      principalId: curatorSigner.principalId,
    }).key;
    goodKey = running.hub.auth.mintKey({
      name: "mcp-good",
      role: "writer",
      allowedScopes: [PROBE_SCOPE],
      kind: "agent",
      principalId: goodSigner.principalId,
      replicaId: "rep-mcp-good",
    }).key;
    badKey = running.hub.auth.mintKey({
      name: "mcp-bad",
      role: "writer",
      allowedScopes: [PROBE_SCOPE, "scope:other"],
      kind: "agent",
      principalId: badSigner.principalId,
      replicaId: "rep-mcp-bad",
    }).key;
    otherScopeKey = running.hub.auth.mintKey({
      name: "mcp-other-scope",
      role: "writer",
      allowedScopes: ["scope:other"],
      kind: "agent",
    }).key;

    for (const [replicaId, signer] of [
      ["rep-mcp-good", goodSigner],
      ["rep-mcp-bad", badSigner],
    ] as const) {
      const registered = await http(running.baseUrl, "POST", "/v1/hub/replicas", {
        replicaId,
        principalId: signer.principalId,
        scopeIds: [PROBE_SCOPE],
        region: "eu",
      }, auth(curatorKey));
      expect(registered.status).toBe(201);
    }

    // A real work order in scope:probe for the by-id decoy tests.
    const createdWork = await http(running.baseUrl, "POST", "/v1/work", {
      scope: PROBE_SCOPE,
      action: "create",
      kind: "compile",
      operation: { title: "probe work order payload" },
    }, auth(curatorKey));
    expect(createdWork.status).toBe(201);
    probeWorkOrderId = (createdWork.json?.["workOrder"] as { id: string }).id;

    // Record a payload and drive rep-mcp-bad past its receipt deadline while
    // rep-mcp-good files a valid receipt.
    const survivor = await http(running.baseUrl, "POST", "/v1/record", {
      scope: PROBE_SCOPE,
      content: PROBE_PAYLOAD,
    }, auth(curatorKey));
    expect(survivor.status).toBe(201);
    probeEvidenceId = survivor.json?.["evidenceId"] as string;

    const survivorBelief = await http(running.baseUrl, "POST", "/v1/assert", {
      scope: PROBE_SCOPE,
      claimKey: "probe.claim",
      content: "probe claim survives erasure of another subject",
      derivedFrom: [probeEvidenceId],
    }, auth(curatorKey));
    expect(survivorBelief.status).toBe(201);
    probeBeliefId = survivorBelief.json?.["beliefId"] as string;

    const recorded = await http(running.baseUrl, "POST", "/v1/record", {
      scope: PROBE_SCOPE,
      content: "mcp-erase-me subject:mcp-42",
      cryptoShred: true,
    }, auth(curatorKey));
    expect(recorded.status).toBe(201);
    const evidenceId = recorded.json?.["evidenceId"] as string;

    const probe = await http(running.baseUrl, "POST", "/v1/hub/erasure-certificate", {
      scope: PROBE_SCOPE,
      evidenceId,
      subject: "subject:mcp",
      reason: "gdpr.article17",
    }, auth(curatorKey));
    expect(probe.status).toBe(201);
    const probeCertificate = probe.json?.["certificate"] as ErasureCertificate;

    const goodReceipt: DeletionReceipt = createDeletionReceipt(
      {
        tombstoneId: probeCertificate.hubReceipt.tombstoneId,
        scopeId: PROBE_SCOPE,
        valueHash: probeCertificate.hubReceipt.valueHash,
        replicaId: "rep-mcp-good",
        transport: "test-loopback",
        seq: probeCertificate.hubReceipt.seq,
        appliedAt: Date.now(),
      },
      goodSigner,
    );
    const sealed = await http(running.baseUrl, "POST", "/v1/hub/erasure-certificate", {
      scope: PROBE_SCOPE,
      evidenceId,
      subject: "subject:mcp",
      reason: "gdpr.article17",
      receiptDeadlineHours: 0,
      replicaReceipts: [goodReceipt],
    }, auth(curatorKey));
    expect(sealed.status).toBe(201);
    const certificate = sealed.json?.["certificate"] as ErasureCertificate;
    expect(certificate.replicas.nonCompliant).toContain("rep-mcp-bad");
    expect(certificate.replicas.nonCompliant).not.toContain("rep-mcp-good");
  });

  afterAll(async () => {
    await running?.close();
  });

  function mcpCall(name: string, args: Record<string, unknown>): Record<string, unknown> {
    return {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name, arguments: args },
    };
  }

  test("compliant replica still reads payload through MCP", async () => {
    const allowed = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpCall("cortex_recall", { query: "mcp-probe-payload" }),
      auth(goodKey),
    );
    expect(allowed.status).toBe(200);
    expect(allowed.text).toContain("mcp-probe-payload");

    const singleScope = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpCall("cortex_recall", { query: "mcp-probe-payload", scope_id: PROBE_SCOPE }),
      auth(goodKey),
    );
    expect(singleScope.status).toBe(200);
    expect(singleScope.text).toContain("mcp-probe-payload");
  });

  test("non-compliant replica is refused on every MCP scope form", async () => {
    const singular = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpCall("cortex_recall", { query: "mcp-probe-payload", scope_id: PROBE_SCOPE }),
      auth(badKey),
    );
    expect(singular.status).toBe(403);
    expect(singular.json?.["code"]).toBe("replica_non_compliant");
    expect(singular.text).not.toContain("mcp-probe-payload");

    const plural = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpCall("cortex_recall", { query: "mcp-probe-payload", scope_ids: [PROBE_SCOPE] }),
      auth(badKey),
    );
    expect(plural.status).toBe(403);
    expect(plural.json?.["code"]).toBe("replica_non_compliant");
    expect(plural.text).not.toContain("mcp-probe-payload");

    const wildcard = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpCall("cortex_recall", { query: "mcp-probe-payload", scope_ids: "*" }),
      auth(badKey),
    );
    expect(wildcard.status).toBe(403);
    expect(wildcard.json?.["code"]).toBe("replica_non_compliant");
    expect(wildcard.text).not.toContain("mcp-probe-payload");

    const omitted = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpCall("cortex_recall", { query: "mcp-probe-payload" }),
      auth(badKey),
    );
    expect(omitted.status).toBe(403);
    expect(omitted.json?.["code"]).toBe("replica_non_compliant");
    expect(omitted.text).not.toContain("mcp-probe-payload");

    const graphPlural = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpCall("cortex_graph", { mode: "entity", scope_ids: [PROBE_SCOPE] }),
      auth(badKey),
    );
    expect(graphPlural.status).toBe(403);
    expect(graphPlural.json?.["code"]).toBe("replica_non_compliant");
    expect(graphPlural.text).not.toContain("mcp-probe-payload");
  });

  test("a scoped key cannot read another scope through plural or wildcard MCP args", async () => {
    const plural = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpCall("cortex_recall", { query: "mcp-probe-payload", scope_ids: [PROBE_SCOPE] }),
      auth(otherScopeKey),
    );
    expect(plural.status).toBe(403);
    expect(plural.json?.["code"]).toBe("scope_violation");
    expect(plural.text).not.toContain("mcp-probe-payload");

    const wildcard = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpCall("cortex_recall", { query: "mcp-probe-payload", scope_ids: "*" }),
      auth(otherScopeKey),
    );
    expect(wildcard.status).toBe(200);
    expect(wildcard.text).not.toContain("mcp-probe-payload");

    const omitted = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpCall("cortex_recall", { query: "mcp-probe-payload" }),
      auth(otherScopeKey),
    );
    expect(omitted.status).toBe(200);
    expect(omitted.text).not.toContain("mcp-probe-payload");
  });

  function mcpRead(uri: string): Record<string, unknown> {
    return {
      jsonrpc: "2.0",
      id: 31,
      method: "resources/read",
      params: { uri },
    };
  }

  test("resources/read is refused for a non_compliant replica and allowed for a compliant one", async () => {
    const evidenceUri = `cortex://scope/${PROBE_SCOPE}/evidence/${probeEvidenceId}`;
    const graphUri = `cortex://scope/${PROBE_SCOPE}/graph`;
    const beliefUri = `cortex://belief/${probeBeliefId}/why`;

    for (const uri of [evidenceUri, graphUri, beliefUri]) {
      const denied = await http(running.baseUrl, "POST", "/mcp", mcpRead(uri), auth(badKey));
      expect(denied.status).toBe(403);
      expect(denied.json?.["code"]).toBe("replica_non_compliant");
      expect(denied.text).not.toContain("mcp-probe-payload");
      expect(denied.text).not.toContain("probe claim survives");
    }

    // Positive controls: the compliant replica reads real content.
    const evidenceAllowed = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpRead(evidenceUri),
      auth(goodKey),
    );
    expect(evidenceAllowed.status).toBe(200);
    expect(evidenceAllowed.text).toContain("mcp-probe-payload");

    const graphAllowed = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpRead(graphUri),
      auth(goodKey),
    );
    expect(graphAllowed.status).toBe(200);

    const beliefAllowed = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpRead(beliefUri),
      auth(goodKey),
    );
    expect(beliefAllowed.status).toBe(200);
    expect(beliefAllowed.text).toContain(probeBeliefId);
  });

  test("a scoped key cannot resources/read another scope", async () => {
    const foreignUri = `cortex://scope/${PROBE_SCOPE}/evidence/${probeEvidenceId}`;
    const denied = await http(running.baseUrl, "POST", "/mcp", mcpRead(foreignUri), auth(otherScopeKey));
    expect(denied.status).toBe(403);
    expect(denied.json?.["code"]).toBe("scope_violation");
    expect(denied.text).not.toContain("mcp-probe-payload");

    // Unknown/malformed cortex URIs fail closed rather than falling through.
    for (const uri of [
      `cortex://scope/${PROBE_SCOPE}/not-a-resource`,
      `cortex://scope/..%2F${PROBE_SCOPE}/graph`,
      "cortex://unknown/thing",
    ]) {
      const refused = await http(running.baseUrl, "POST", "/mcp", mcpRead(uri), auth(goodKey));
      expect(refused.status).toBe(403);
      expect(refused.text).not.toContain("mcp-probe-payload");
    }

    // Payload-free static resources stay readable; the audit view is an
    // auditor/curator surface.
    const statsAllowed = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpRead("cortex://stats"),
      auth(goodKey),
    );
    expect(statsAllowed.status).toBe(200);

    const auditDenied = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpRead("cortex://audit/verify"),
      auth(goodKey),
    );
    expect(auditDenied.status).toBe(403);

    const auditAllowed = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpRead("cortex://audit/verify"),
      auth(curatorKey),
    );
    expect(auditAllowed.status).toBe(200);
  });

  test("cortex_work by-id targets cannot be read through a decoy scope_id", async () => {
    const decoyArgs = {
      action: "get",
      id: probeWorkOrderId,
      scope_id: "scope:other",
    };
    expect(probeWorkOrderId.startsWith("wo_")).toBe(true);

    // (a) Non-compliant replica allowed on the decoy scope: the real work-order
    // scope is enforced, not the declared one.
    const nonCompliant = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpCall("cortex_work", decoyArgs),
      auth(badKey),
    );
    expect(nonCompliant.status).toBe(403);
    expect(nonCompliant.json?.["code"]).toBe("replica_non_compliant");
    expect(nonCompliant.text).not.toContain(probeWorkOrderId);
    expect(nonCompliant.text).not.toContain("probe work order payload");

    // (b) Scoped key restricted to the decoy scope: the real scope is outside
    // its allowlist, and the conflicting scope_id fails closed.
    const scopedKey = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpCall("cortex_work", decoyArgs),
      auth(otherScopeKey),
    );
    expect(scopedKey.status).toBe(403);
    expect(scopedKey.json?.["code"]).toBe("scope_violation");
    expect(scopedKey.text).not.toContain(probeWorkOrderId);
    expect(scopedKey.text).not.toContain("probe work order payload");

    // Positive control: the compliant, probe-authorized key reads the order.
    const allowed = await http(
      running.baseUrl,
      "POST",
      "/mcp",
      mcpCall("cortex_work", {
        action: "get",
        id: probeWorkOrderId,
        scope_id: PROBE_SCOPE,
      }),
      auth(goodKey),
    );
    expect(allowed.status).toBe(200);
    expect(allowed.text).toContain(probeWorkOrderId);
  });
});
