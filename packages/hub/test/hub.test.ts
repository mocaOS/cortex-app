/**
 * Hermetic loopback tests for the Team Hub.
 *
 * One `CortexEngine` on `:memory:`, one real `Bun.serve` on 127.0.0.1:0, and
 * real HTTP `fetch` for every assertion — isolation, rate limits, curator
 * authority, GDPR erasure certificates and Prometheus metrics all run through
 * the exact surface a team would deploy.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { CortexEngine, generateKeypair, type PrincipalKeypair } from "@mocaos/cortex-core";
import { createDeletionReceipt, type DeletionReceipt } from "@mocaos/cortex-sync";

import {
  createTeamHub,
  parsePrometheus,
  verifyErasureCertificate,
  type ErasureCertificate,
  type TeamHub,
} from "../src/index.ts";

const ADMIN_KEY = "hub-test-admin-secret";
const JWT_SECRET = "hub-test-jwt-secret";
const JWT_ISSUER = "https://idp.test.example";

interface CallResult {
  status: number;
  headers: Headers;
  text: string;
  json: Record<string, unknown> | undefined;
}

let engine: CortexEngine;
let hub: TeamHub;
let hubSigner: PrincipalKeypair;
let curatorSigner: PrincipalKeypair;
let replicaSigner: PrincipalKeypair;
let financeKey: string;
let hrKey: string;
let readerKey: string;
let curatorKey: string;

function makeKey(
  name: string,
  role: "reader" | "writer" | "curator" | "admin",
  allowedScopes: string[],
  options: { qpm?: number; kind?: "human" | "agent" | "service"; principalId?: string } = {},
): string {
  return hub.auth.mintKey({
    name,
    role,
    allowedScopes,
    ...(options.qpm !== undefined ? { qpm: options.qpm } : {}),
    ...(options.kind ? { kind: options.kind } : {}),
    ...(options.principalId ? { principalId: options.principalId } : {}),
  }).key;
}

function encodeJwt(claims: Record<string, unknown>, secret = JWT_SECRET): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode(claims);
  const data = `${header}.${payload}`;
  const signature = createHmac("sha256", secret).update(data).digest("base64url");
  return `${data}.${signature}`;
}

let baseUrl = "";

async function http(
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

const auth = (key: string): Record<string, string> => ({ "x-api-key": key });

beforeAll(async () => {
  engine = new CortexEngine();
  hubSigner = generateKeypair("pr_hub_test", "service", "hub_test", "pr_owner_test");
  curatorSigner = generateKeypair("human:curator", "curator");
  replicaSigner = generateKeypair("pr_replica_eu", "agent", "replica_eu", "pr_owner_test");
  engine.registerPrincipal(hubSigner);
  engine.registerPrincipal(curatorSigner);
  engine.registerPrincipal(replicaSigner);
  engine.createScope({ id: "dept:finance", name: "Finance", kind: "team" });
  engine.createScope({ id: "dept:hr", name: "People", kind: "team" });

  hub = createTeamHub({
    engine,
    signer: hubSigner,
    curatorSigner,
    adminKey: ADMIN_KEY,
    jwt: {
      issuer: JWT_ISSUER,
      hs256Secret: JWT_SECRET,
      groupRoles: {
        "cortex-finance-writers": "writer",
        "cortex-curators": "curator",
      },
      groupScopes: {
        "cortex-finance-writers": ["dept:finance"],
        "cortex-curators": ["dept:finance", "dept:hr"],
      },
    },
  });
  const info = await hub.listen(0, "127.0.0.1");
  baseUrl = info.url;

  financeKey = makeKey("finance-writer", "writer", ["dept:finance"], {
    kind: "agent",
    principalId: "pr_agent_finance",
  });
  hrKey = makeKey("hr-writer", "writer", ["dept:hr"], {
    kind: "agent",
    principalId: "pr_agent_hr",
  });
  readerKey = makeKey("finance-reader", "reader", ["dept:finance"], { kind: "agent" });
  curatorKey = makeKey("human-curator-key", "curator", ["dept:finance", "dept:hr"], {
    principalId: curatorSigner.principalId,
  });
});

afterAll(async () => {
  await hub.close();
  engine.close();
});

// ---------------------------------------------------------------------------
// multi-tenant isolation
// ---------------------------------------------------------------------------

describe("multi-tenant scope enforcement", () => {
  test("cross-tenant write, read and direct-id access are all 403", async () => {
    const financeRecord = await http("POST", "/v1/record", {
      scope: "dept:finance",
      content: "Q3 finance close checklist",
      sourceClass: "primary_document",
    }, auth(financeKey));
    expect(financeRecord.status).toBe(201);
    const financeEvidenceId = financeRecord.json?.["evidenceId"] as string;

    const hrRecord = await http("POST", "/v1/record", {
      scope: "dept:hr",
      content: "HR parental leave policy",
    }, auth(hrKey));
    expect(hrRecord.status).toBe(201);
    const hrEvidenceId = hrRecord.json?.["evidenceId"] as string;

    // Write across tenants.
    const crossWrite = await http("POST", "/v1/record", {
      scope: "dept:hr",
      content: "finance tries to write into HR",
    }, auth(financeKey));
    expect(crossWrite.status).toBe(403);
    expect(crossWrite.json?.["code"]).toBe("scope_violation");

    // Read across tenants.
    const crossRead = await http("POST", "/v1/recall", {
      scope: "dept:hr",
      query: "parental leave",
    }, auth(financeKey));
    expect(crossRead.status).toBe(403);
    expect(crossRead.json?.["code"]).toBe("scope_violation");

    const reverseRead = await http("POST", "/v1/recall", {
      scope: "dept:finance",
      query: "close checklist",
    }, auth(hrKey));
    expect(reverseRead.status).toBe(403);

    // Direct-id access to another tenant's record.
    const crossForget = await http("POST", "/v1/forget", {
      scope: "dept:hr",
      evidenceId: hrEvidenceId,
      reason: "cross-tenant attempt",
    }, auth(financeKey));
    expect(crossForget.status).toBe(403);
    expect(crossForget.json?.["code"]).toBe("scope_violation");

    // Scope inventory is filtered to the caller's allowlist.
    const scopes = await http("GET", "/v1/scopes", undefined, auth(financeKey));
    expect(scopes.status).toBe(200);
    const listed = (scopes.json?.["scopes"] as Array<{ id: string }>).map((scope) => scope.id);
    expect(listed).toContain("dept:finance");
    expect(listed).not.toContain("dept:hr");

    // Same-tenant reads still work.
    const ownRecall = await http("POST", "/v1/recall", {
      scope: "dept:finance",
      query: "close checklist",
    }, auth(readerKey));
    expect(ownRecall.status).toBe(200);
    expect(financeEvidenceId.startsWith("ev_")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// rate limiting
// ---------------------------------------------------------------------------

describe("per-key rate limiting", () => {
  test("QPM exhaustion returns 429 with Retry-After", async () => {
    const limited = makeKey("burst-key", "reader", ["dept:finance"], { qpm: 2, kind: "agent" });
    const first = await http("POST", "/v1/recall", { scope: "dept:finance", query: "finance" }, auth(limited));
    const second = await http("POST", "/v1/recall", { scope: "dept:finance", query: "finance" }, auth(limited));
    const third = await http("POST", "/v1/recall", { scope: "dept:finance", query: "finance" }, auth(limited));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(429);
    expect(third.json?.["code"]).toBe("rate_limited");
    expect(Number(third.headers.get("retry-after") ?? "0")).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// curator authority
// ---------------------------------------------------------------------------

describe("curator-only approval", () => {
  test("agent key gets 403 on /v1/approve; curator promotes the belief to accepted", async () => {
    const agentSigner = generateKeypair("pr_agent_producer", "agent", "agent_producer", "pr_owner_test");
    if (!engine.getPrincipal(agentSigner.principalId)) engine.registerPrincipal(agentSigner);
    const existingEvidence = engine.listEvidence("dept:finance")[0];
    if (!existingEvidence) throw new Error("expected finance evidence from the isolation test");
    const belief = await engine.assertBelief(
      {
        scopeId: "dept:finance",
        kind: "fact",
        claimKey: "close.runway_months",
        content: "Runway is 18 months",
        derivedFrom: [existingEvidence.id],
      },
      agentSigner,
    );
    expect(belief.standing).not.toBe("accepted");

    const agentApprove = await http("POST", "/v1/approve", {
      beliefId: belief.id,
      payloadHash: belief.payloadHash,
    }, auth(financeKey));
    expect(agentApprove.status).toBe(403);
    expect(agentApprove.json?.["code"]).toBe("curator_required");

    const pending = await http("GET", "/v1/curator/pending?scope=dept%3Afinance", undefined, auth(curatorKey));
    expect(pending.status).toBe(200);
    expect((pending.json?.["pending"] as Array<{ id: string }>).some((item) => item.id === belief.id)).toBe(true);

    const curatorApprove = await http("POST", "/v1/approve", {
      beliefId: belief.id,
      payloadHash: belief.payloadHash,
    }, auth(curatorKey));
    expect(curatorApprove.status).toBe(200);
    expect(curatorApprove.json?.["approvedBy"]).toBe(curatorSigner.principalId);
    expect((curatorApprove.json?.["belief"] as { standing: string }).standing).toBe("accepted");
    expect(engine.getBelief(belief.id)?.standing).toBe("accepted");
  });

  test("an agent-kind key can never be minted with curator authority", () => {
    expect(() =>
      hub.auth.mintKey({
        name: "sneaky-agent",
        role: "curator",
        allowedScopes: ["dept:finance"],
        kind: "agent",
      }),
    ).toThrow(/model_cannot_claim_human_authority/u);
  });
});

// ---------------------------------------------------------------------------
// GDPR erasure certificate
// ---------------------------------------------------------------------------

describe("hub GDPR erasure", () => {
  test("certificate proves crypto-shred, a signed replica receipt and a valid audit chain", async () => {
    const recorded = await http("POST", "/v1/record", {
      scope: "dept:finance",
      content: "data-subject:42 salary band L5",
      cryptoShred: true,
    }, auth(financeKey));
    expect(recorded.status).toBe(201);
    const evidenceId = recorded.json?.["evidenceId"] as string;

    const first = await http("POST", "/v1/hub/erasure-certificate", {
      scope: "dept:finance",
      evidenceId,
      subject: "data-subject:42",
      reason: "gdpr.article17",
    }, auth(curatorKey));
    expect(first.status).toBe(201);
    const firstCertificate = first.json?.["certificate"] as ErasureCertificate;
    expect(firstCertificate.cryptoShredded).toBe(true);
    expect(firstCertificate.audit.valid).toBe(true);
    expect(firstCertificate.erasure.retractedEvidenceIds).toContain(evidenceId);
    expect(engine.getEvidence(evidenceId)?.content).toBeNull();

    const tombstoneId = firstCertificate.hubReceipt.tombstoneId;
    const valueHash = firstCertificate.hubReceipt.valueHash;
    const replicaReceipt: DeletionReceipt = createDeletionReceipt(
      {
        tombstoneId,
        scopeId: "dept:finance",
        valueHash,
        replicaId: "replica_eu",
        transport: "test-loopback",
        seq: firstCertificate.hubReceipt.seq,
        appliedAt: Date.now(),
      },
      replicaSigner,
    );

    // Compliance mode counts receipts per *registered* replica, so register the
    // EU replica before sealing — provenance binds it to replicaSigner.
    const registeredReplica = await http("POST", "/v1/hub/replicas", {
      replicaId: "replica_eu",
      principalId: replicaSigner.principalId,
      scopeIds: ["dept:finance"],
      region: "eu",
    }, auth(curatorKey));
    expect(registeredReplica.status).toBe(201);

    const sealed = await http("POST", "/v1/hub/erasure-certificate", {
      scope: "dept:finance",
      evidenceId,
      subject: "data-subject:42",
      reason: "gdpr.article17",
      replicaReceipts: [replicaReceipt],
    }, auth(curatorKey));
    expect(sealed.status).toBe(201);
    const certificate = sealed.json?.["certificate"] as ErasureCertificate;
    expect(certificate.replicaReceipts).toHaveLength(1);
    expect(certificate.manifest[0]?.verified).toBe(true);
    expect(certificate.replicas.verified).toBe(1);

    const offline = verifyErasureCertificate(
      certificate,
      hubSigner.publicKeyPem,
      { [replicaSigner.principalId]: replicaSigner.publicKeyPem },
    );
    expect(offline.valid).toBe(true);
    expect(offline.receiptsVerified).toBe(1);
    expect(engine.verifyAuditChain().ok).toBe(true);

    // Tampering with a receipt breaks the offline verification.
    const tampered: ErasureCertificate = {
      ...certificate,
      replicaReceipts: [{ ...certificate.replicaReceipts[0]!, transport: "tampered" }],
    };
    const bad = verifyErasureCertificate(
      tampered,
      hubSigner.publicKeyPem,
      { [replicaSigner.principalId]: replicaSigner.publicKeyPem },
    );
    expect(bad.valid).toBe(false);

    const receiptList = await http("GET", "/v1/sync/receipts?scope=dept%3Afinance", undefined, auth(curatorKey));
    expect(receiptList.status).toBe(200);
    expect(Number(receiptList.json?.["count"])).toBeGreaterThanOrEqual(1);
  });

  test("a non-curator cannot trigger erasure", async () => {
    const denied = await http("POST", "/v1/hub/erasure-certificate", {
      scope: "dept:finance",
      value: "anything",
    }, auth(financeKey));
    expect(denied.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Prometheus metrics
// ---------------------------------------------------------------------------

describe("Prometheus /metrics", () => {
  test("admin gets valid text exposition; non-admin gets 403", async () => {
    await http("POST", "/v1/recall", { scope: "dept:finance", query: "finance" }, auth(readerKey));

    const admin = await http("GET", "/metrics", undefined, auth(ADMIN_KEY));
    expect(admin.status).toBe(200);
    expect(admin.headers.get("content-type")).toContain("text/plain");
    for (const metric of [
      "cortex_hub_requests_total",
      "cortex_hub_recall_latency_ms",
      "cortex_hub_evidence_total",
      "cortex_hub_beliefs_total",
      "cortex_hub_tombstones_total",
      "cortex_hub_audit_valid",
      "cortex_hub_sync_receipts_total",
    ]) {
      expect(admin.text).toContain(metric);
    }
    const samples = parsePrometheus(admin.text);
    expect(samples.get("cortex_hub_audit_valid")).toBe(1);
    expect(samples.get("cortex_hub_evidence_total{scope=\"dept:finance\"}")).toBeGreaterThanOrEqual(0);
    expect(admin.text).toContain("# TYPE cortex_hub_requests_total counter");

    const denied = await http("GET", "/metrics", undefined, auth(financeKey));
    expect(denied.status).toBe(403);
    expect(denied.json?.["code"]).toBe("insufficient_role");
  });
});

// ---------------------------------------------------------------------------
// OIDC / JWT principal binding
// ---------------------------------------------------------------------------

describe("OIDC bearer binding", () => {
  test("a mapped group writes its scope and is denied another tenant", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = encodeJwt({
      iss: JWT_ISSUER,
      sub: "user-1234",
      aud: "cortex",
      exp: now + 300,
      iat: now,
      groups: ["cortex-finance-writers"],
      principal_id: "pr_oidc_finance_user",
    });
    const allowed = await http("POST", "/v1/record", {
      scope: "dept:finance",
      content: "OIDC-bound writer records here",
    }, { authorization: `Bearer ${token}` });
    expect(allowed.status).toBe(201);

    const denied = await http("POST", "/v1/record", {
      scope: "dept:hr",
      content: "OIDC writer tries HR",
    }, { authorization: `Bearer ${token}` });
    expect(denied.status).toBe(403);
    expect(denied.json?.["code"]).toBe("scope_violation");
  });

  test("an agent-kind token claiming a curator group is refused", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = encodeJwt({
      iss: JWT_ISSUER,
      sub: "agent-9999",
      aud: "cortex",
      exp: now + 300,
      groups: ["cortex-curators"],
      principal_kind: "agent",
      owner_principal_id: "pr_oidc_finance_user",
    });
    const response = await http("POST", "/v1/record", {
      scope: "dept:finance",
      content: "agent claims curator",
    }, { authorization: `Bearer ${token}` });
    expect(response.status).toBe(403);
    expect(response.json?.["code"]).toBe("model_cannot_claim_human_authority");
  });
});

// ---------------------------------------------------------------------------
// admin key CRUD
// ---------------------------------------------------------------------------

describe("admin key CRUD", () => {
  test("mint, use, revoke and reject", async () => {
    const minted = await http("POST", "/v1/admin/keys", {
      name: "temp-writer",
      role: "writer",
      allowedScopes: ["dept:finance"],
      qpm: 30,
      kind: "agent",
    }, auth(ADMIN_KEY));
    expect(minted.status).toBe(201);
    const secret = minted.json?.["key"] as string;
    const keyId = minted.json?.["keyId"] as string;
    expect(secret.startsWith("cxk_")).toBe(true);
    expect((minted.json?.["record"] as Record<string, unknown>)["keyHash"]).toBeUndefined();

    const used = await http("POST", "/v1/record", {
      scope: "dept:finance",
      content: "temp key records",
    }, auth(secret));
    expect(used.status).toBe(201);

    const revoked = await http("DELETE", `/v1/admin/keys/${encodeURIComponent(keyId)}`, undefined, auth(ADMIN_KEY));
    expect(revoked.status).toBe(200);

    const rejected = await http("POST", "/v1/record", {
      scope: "dept:finance",
      content: "revoked key rejected",
    }, auth(secret));
    expect(rejected.status).toBe(401);

    const agentCurator = await http("POST", "/v1/admin/keys", {
      name: "agent-curator",
      role: "curator",
      allowedScopes: ["dept:finance"],
      kind: "agent",
    }, auth(ADMIN_KEY));
    expect(agentCurator.status).toBe(403);
    expect(agentCurator.json?.["code"]).toBe("model_cannot_claim_human_authority");
  });
});

// ---------------------------------------------------------------------------
// MCP + Inspector mounting
// ---------------------------------------------------------------------------

describe("mounted MCP and Inspector surfaces", () => {
  test("GET /ui serves the Inspector workbench", async () => {
    const ui = await http("GET", "/ui");
    expect(ui.status).toBe(200);
    expect(ui.headers.get("content-type")).toContain("text/html");
    expect(ui.text).toContain("Cortex Inspector");
  });

  test("POST /mcp answers initialize and tools/list", async () => {
    const init = await http("POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2026-07-28",
        capabilities: {},
        clientInfo: { name: "hub-test", version: "1.0.0" },
      },
    }, auth(ADMIN_KEY));
    expect(init.status).toBe(200);
    expect(init.json?.["jsonrpc"]).toBe("2.0");
    expect((init.json?.["result"] as Record<string, unknown>)["serverInfo"]).toBeTruthy();

    const list = await http("POST", "/mcp", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    }, auth(ADMIN_KEY));
    const tools = ((list.json?.["result"] as Record<string, unknown>)?.["tools"] ?? []) as unknown[];
    expect(tools.length).toBeGreaterThan(0);
  });

  test("MCP tool calls enforce the caller's scope allowlist", async () => {
    const denied = await http("POST", "/mcp", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "cortex_recall",
        arguments: { scope_id: "dept:hr", query: "leave" },
      },
    }, auth(financeKey));
    expect(denied.status).toBe(403);
    expect(denied.json?.["code"]).toBe("scope_violation");
  });
});
