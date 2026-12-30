/**
 * Wave 112 p112-31 lane 7 negative controls: Hub OB-17 multi-tenant isolation.
 *
 * Counterexamples:
 *   1. Tenant B recall/forget/compliance requests for Tenant A scopes or
 *      record ids must fail closed with a generic error indistinguishable
 *      from a nonexistent scope or missing id (zero id/count/existence leak).
 *   2. Tenant B forgetting a record with identical text never affects Tenant A
 *      record, recall, tombstones or audit chain.
 *
 * Matched clean controls exercise each tenant on its own scope and verify that
 * legitimate writes/reads/forgets still work and audit chains verify.
 * No module mocking and no TypeScript check suppression.
 */
import { describe, expect, test } from "bun:test";

import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";

import { createTeamHub, type TeamHub } from "../src/index.ts";

const SCOPE_A = "dept:p11231_alpha";
const SCOPE_B = "dept:p11231_beta";
const GHOST_SCOPE = "dept:p11231_ghost";
const SHARED_TEXT = "p11231 shared renewal window is thirty days";
const MISSING_EVIDENCE_ID = "ev_p11231_missing_00000000";
const ADMIN_KEY = "p11231-admin-secret";

interface CallResult {
  status: number;
  text: string;
  json: Record<string, unknown> | undefined;
}

interface Harness {
  engine: CortexEngine;
  hub: TeamHub;
  keys: {
    tenantAWriter: string;
    tenantBWriter: string;
    tenantBCurator: string;
  };
}

async function call(
  hub: TeamHub,
  method: string,
  path: string,
  body: unknown,
  key?: string,
): Promise<CallResult> {
  const headers: Record<string, string> = {};
  if (key !== undefined) headers["x-api-key"] = key;
  if (body !== undefined) headers["content-type"] = "application/json";
  const request = new Request("http://hub.p11231.test" + path, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const response = await hub.handle(request);
  const text = await response.text();
  let json: Record<string, unknown> | undefined;
  try {
    json = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json };
}

async function makeHarness(): Promise<Harness> {
  const engine = new CortexEngine();
  const hubSigner = generateKeypair("pr_hub_p11231", "service", "hub_p11231", "pr_owner_p11231");
  const curatorSigner = generateKeypair("human:curator_p11231", "curator");
  engine.registerPrincipal(hubSigner);
  engine.registerPrincipal(curatorSigner);
  engine.createScope({ id: SCOPE_A, name: "Alpha", kind: "team" });
  engine.createScope({ id: SCOPE_B, name: "Beta", kind: "team" });
  const hub = createTeamHub({
    engine,
    signer: hubSigner,
    curatorSigner,
    adminKey: ADMIN_KEY,
  });
  const tenantAWriter = hub.auth.mintKey({
    name: "p11231-tenant-a-writer",
    role: "writer",
    allowedScopes: [SCOPE_A],
    kind: "agent",
  }).key;
  const tenantBWriter = hub.auth.mintKey({
    name: "p11231-tenant-b-writer",
    role: "writer",
    allowedScopes: [SCOPE_B],
    kind: "agent",
  }).key;
  const tenantBCurator = hub.auth.mintKey({
    name: "p11231-tenant-b-curator",
    role: "curator",
    allowedScopes: [SCOPE_B],
    kind: "human",
  }).key;
  return {
    engine,
    hub,
    keys: { tenantAWriter, tenantBWriter, tenantBCurator },
  };
}

async function closeHarness(harness: Harness): Promise<void> {
  await harness.hub.close();
  harness.engine.close();
}

async function record(
  harness: Harness,
  key: string,
  scope: string,
  content: string,
): Promise<string> {
  const response = await call(
    harness.hub,
    "POST",
    "/v1/record",
    { scope, content, sourceClass: "primary_document" },
    key,
  );
  expect(response.status).toBe(201);
  const evidenceId = response.json?.["evidenceId"];
  if (typeof evidenceId !== "string" || evidenceId.length === 0) {
    throw new Error("record did not return evidenceId");
  }
  return evidenceId;
}

function assertGenericFailClosed(
  label: string,
  foreign: CallResult,
  nonexistent: CallResult,
  forbiddenTokens: readonly string[],
): void {
  expect({
    label,
    foreignStatus: foreign.status,
    nonexistentStatus: nonexistent.status,
  }).toEqual({
    label,
    foreignStatus: nonexistent.status,
    nonexistentStatus: nonexistent.status,
  });
  expect([403, 404]).toContain(foreign.status);
  expect(foreign.json?.["success"]).toBe(false);
  expect(typeof foreign.json?.["code"]).toBe("string");
  expect(foreign.text).toBe(nonexistent.text);
  expect(foreign.json).toEqual(nonexistent.json);
  for (const token of forbiddenTokens) {
    expect({ label, tokenPresent: foreign.text.includes(token) }).toEqual({
      label,
      tokenPresent: false,
    });
  }
  expect(foreign.json?.["count"]).toBeUndefined();
  expect(foreign.json?.["scopes"]).toBeUndefined();
  expect(foreign.json?.["items"]).toBeUndefined();
  expect(foreign.json?.["requests"]).toBeUndefined();
  expect(foreign.json?.["replicas"]).toBeUndefined();
}

function recallIds(result: CallResult): string[] {
  const items = result.json?.["items"];
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => {
      if (typeof item !== "object" || item === null) return undefined;
      const id = (item as Record<string, unknown>)["id"];
      return typeof id === "string" ? id : undefined;
    })
    .filter((id): id is string => id !== undefined);
}

describe("p112-31 Hub OB-17 multi-tenant negative controls", () => {
  test("counterexample 1: Tenant B recall of Tenant A scope is generic like nonexistent scope", async () => {
    const harness = await makeHarness();
    try {
      const aId = await record(harness, harness.keys.tenantAWriter, SCOPE_A, SHARED_TEXT);
      await record(harness, harness.keys.tenantBWriter, SCOPE_B, SHARED_TEXT);
      const foreign = await call(
        harness.hub,
        "POST",
        "/v1/recall",
        { scope: SCOPE_A, query: "renewal window", k: 5 },
        harness.keys.tenantBWriter,
      );
      const nonexistent = await call(
        harness.hub,
        "POST",
        "/v1/recall",
        { scope: GHOST_SCOPE, query: "renewal window", k: 5 },
        harness.keys.tenantBWriter,
      );
      assertGenericFailClosed("recall-foreign-scope", foreign, nonexistent, [
        SCOPE_A,
        aId,
        SHARED_TEXT,
      ]);
    } finally {
      await closeHarness(harness);
    }
  });

  test("counterexample 2: Tenant B forget of Tenant A scope or direct id leaks no existence or ids", async () => {
    const harness = await makeHarness();
    try {
      const aId = await record(harness, harness.keys.tenantAWriter, SCOPE_A, SHARED_TEXT);
      await record(harness, harness.keys.tenantBWriter, SCOPE_B, SHARED_TEXT);
      const foreignScope = await call(
        harness.hub,
        "POST",
        "/v1/forget",
        { scope: SCOPE_A, value: SHARED_TEXT, reason: "p11231-probe" },
        harness.keys.tenantBWriter,
      );
      const nonexistentScope = await call(
        harness.hub,
        "POST",
        "/v1/forget",
        { scope: GHOST_SCOPE, value: SHARED_TEXT, reason: "p11231-probe" },
        harness.keys.tenantBWriter,
      );
      assertGenericFailClosed("forget-foreign-scope", foreignScope, nonexistentScope, [
        SCOPE_A,
        aId,
        SHARED_TEXT,
      ]);
      const foreignDirect = await call(
        harness.hub,
        "POST",
        "/v1/forget",
        { scope: SCOPE_B, evidenceId: aId, reason: "p11231-probe" },
        harness.keys.tenantBWriter,
      );
      const missingDirect = await call(
        harness.hub,
        "POST",
        "/v1/forget",
        { scope: SCOPE_B, evidenceId: MISSING_EVIDENCE_ID, reason: "p11231-probe" },
        harness.keys.tenantBWriter,
      );
      assertGenericFailClosed("forget-foreign-direct-id", foreignDirect, missingDirect, [
        SCOPE_A,
        aId,
        SHARED_TEXT,
      ]);
      const foreignNoScope = await call(
        harness.hub,
        "POST",
        "/v1/forget",
        { evidenceId: aId, reason: "p11231-probe" },
        harness.keys.tenantBWriter,
      );
      const missingNoScope = await call(
        harness.hub,
        "POST",
        "/v1/forget",
        { evidenceId: MISSING_EVIDENCE_ID, reason: "p11231-probe" },
        harness.keys.tenantBWriter,
      );
      assertGenericFailClosed("forget-foreign-id-no-scope", foreignNoScope, missingNoScope, [
        SCOPE_A,
        aId,
        SHARED_TEXT,
      ]);
      expect(harness.engine.getEvidence(aId)?.status).toBe("active");
      expect(harness.engine.getEvidence(aId)?.content).toBe(SHARED_TEXT);
      expect(harness.engine.writeGateway.listTombstones(SCOPE_A)).toEqual([]);
    } finally {
      await closeHarness(harness);
    }
  });

  test("counterexample 3: Tenant B compliance requests for Tenant A scope or id are generic", async () => {
    const harness = await makeHarness();
    try {
      const aId = await record(harness, harness.keys.tenantAWriter, SCOPE_A, SHARED_TEXT);
      await record(harness, harness.keys.tenantBWriter, SCOPE_B, SHARED_TEXT);
      const foreignCertScope = await call(
        harness.hub,
        "POST",
        "/v1/hub/erasure-certificate",
        { scope: SCOPE_A, value: SHARED_TEXT, reason: "p11231-probe" },
        harness.keys.tenantBCurator,
      );
      const missingCertScope = await call(
        harness.hub,
        "POST",
        "/v1/hub/erasure-certificate",
        { scope: GHOST_SCOPE, value: SHARED_TEXT, reason: "p11231-probe" },
        harness.keys.tenantBCurator,
      );
      assertGenericFailClosed("compliance-cert-foreign-scope", foreignCertScope, missingCertScope, [
        SCOPE_A,
        aId,
        SHARED_TEXT,
      ]);
      const foreignCertId = await call(
        harness.hub,
        "POST",
        "/v1/hub/erasure-certificate",
        { scope: SCOPE_B, evidenceId: aId, reason: "p11231-probe" },
        harness.keys.tenantBCurator,
      );
      const missingCertId = await call(
        harness.hub,
        "POST",
        "/v1/hub/erasure-certificate",
        { scope: SCOPE_B, evidenceId: MISSING_EVIDENCE_ID, reason: "p11231-probe" },
        harness.keys.tenantBCurator,
      );
      assertGenericFailClosed("compliance-cert-foreign-id", foreignCertId, missingCertId, [
        SCOPE_A,
        aId,
        SHARED_TEXT,
      ]);
      const foreignManifest = await call(
        harness.hub,
        "GET",
        "/v1/hub/erasure-requests?scope=" + encodeURIComponent(SCOPE_A),
        undefined,
        harness.keys.tenantBCurator,
      );
      const missingManifest = await call(
        harness.hub,
        "GET",
        "/v1/hub/erasure-requests?scope=" + encodeURIComponent(GHOST_SCOPE),
        undefined,
        harness.keys.tenantBCurator,
      );
      assertGenericFailClosed("compliance-manifest-foreign-scope", foreignManifest, missingManifest, [
        SCOPE_A,
        aId,
        SHARED_TEXT,
      ]);
      expect(harness.engine.getEvidence(aId)?.status).toBe("active");
      expect(
        harness.engine
          .listAuditEntries(SCOPE_A)
          .some((entry) => entry.entryType === "forget"),
      ).toBe(false);
    } finally {
      await closeHarness(harness);
    }
  });

  test("counterexample 4: Tenant B forgetting an identical-text record by id never touches Tenant A or its audit chain", async () => {
    const harness = await makeHarness();
    try {
      const aId = await record(harness, harness.keys.tenantAWriter, SCOPE_A, SHARED_TEXT);
      const bId = await record(harness, harness.keys.tenantBWriter, SCOPE_B, SHARED_TEXT);
      expect(aId).not.toBe(bId);
      const aAuditBefore = harness.engine.listAuditEntries(SCOPE_A);
      const aTombstonesBefore = harness.engine.writeGateway.listTombstones(SCOPE_A);
      const chainBefore = harness.engine.verifyAuditChain();
      expect(chainBefore.ok).toBe(true);
      expect(aAuditBefore.length).toBeGreaterThan(0);
      const forget = await call(
        harness.hub,
        "POST",
        "/v1/forget",
        { scope: SCOPE_B, evidenceId: bId, reason: "p11231-tenant-b-erasure" },
        harness.keys.tenantBWriter,
      );
      expect(forget.status).toBe(200);
      expect(forget.json?.["scopeId"]).toBe(SCOPE_B);
      const retracted = forget.json?.["retractedEvidenceIds"];
      expect(Array.isArray(retracted)).toBe(true);
      if (!Array.isArray(retracted)) {
        throw new Error("forget omitted retractedEvidenceIds");
      }
      expect(retracted).toContain(bId);
      expect(retracted).not.toContain(aId);
      expect(harness.engine.getEvidence(bId)?.status).toBe("retracted");
      const aAfter = harness.engine.getEvidence(aId);
      expect(aAfter?.scopeId).toBe(SCOPE_A);
      expect(aAfter?.status).toBe("active");
      expect(aAfter?.content).toBe(SHARED_TEXT);
      const aRecall = await call(
        harness.hub,
        "POST",
        "/v1/recall",
        { scope: SCOPE_A, query: "renewal window", k: 5 },
        harness.keys.tenantAWriter,
      );
      expect(aRecall.status).toBe(200);
      expect(recallIds(aRecall)).toContain(aId);
      expect(recallIds(aRecall)).not.toContain(bId);
      expect(aRecall.text).toContain(SHARED_TEXT);
      expect(harness.engine.listAuditEntries(SCOPE_A)).toEqual(aAuditBefore);
      expect(harness.engine.writeGateway.listTombstones(SCOPE_A)).toEqual(aTombstonesBefore);
      const chainAfter = harness.engine.verifyAuditChain();
      expect(chainAfter.ok).toBe(true);
      // Tenant B's attributed audit entries advance the global receipt head;
      // tenant A's per-scope audit chain rows remain byte-identical above.
      expect(chainAfter.headHash).not.toBe(chainBefore.headHash);
      const bAudit = harness.engine.listAuditEntries(SCOPE_B);
      expect(
        bAudit.some(
          (entry) =>
            entry.entryType === "forget" &&
            entry.scopeId === SCOPE_B &&
            entry.targetId === bId,
        ),
      ).toBe(true);
      expect(bAudit.every((entry) => entry.scopeId === SCOPE_B)).toBe(true);
    } finally {
      await closeHarness(harness);
    }
  });

  test("counterexample 5: Tenant B value forget of identical text stays inside Tenant B", async () => {
    const harness = await makeHarness();
    try {
      const aId = await record(harness, harness.keys.tenantAWriter, SCOPE_A, SHARED_TEXT);
      const bId = await record(harness, harness.keys.tenantBWriter, SCOPE_B, SHARED_TEXT);
      expect(aId).not.toBe(bId);
      const aAuditBefore = harness.engine.listAuditEntries(SCOPE_A);
      const aTombstonesBefore = harness.engine.writeGateway.listTombstones(SCOPE_A);
      const chainBefore = harness.engine.verifyAuditChain();
      expect(chainBefore.ok).toBe(true);
      const forget = await call(
        harness.hub,
        "POST",
        "/v1/forget",
        { scope: SCOPE_B, value: SHARED_TEXT, reason: "p11231-tenant-b-value" },
        harness.keys.tenantBWriter,
      );
      expect(forget.status).toBe(200);
      expect(forget.json?.["scopeId"]).toBe(SCOPE_B);
      const rawTombstones = forget.json?.["tombstoneIds"];
      expect(Array.isArray(rawTombstones)).toBe(true);
      if (!Array.isArray(rawTombstones)) {
        throw new Error("forget omitted tombstoneIds");
      }
      const tombstoneIds = rawTombstones.filter(
        (id): id is string => typeof id === "string",
      );
      expect(tombstoneIds.length).toBeGreaterThan(0);
      expect(harness.engine.writeGateway.listTombstones(SCOPE_A)).toEqual(aTombstonesBefore);
      const bTombstones = harness.engine.writeGateway.listTombstones(SCOPE_B);
      expect(
        bTombstones.some(
          (tombstone) =>
            tombstoneIds.includes(tombstone.id) && tombstone.scopeId === SCOPE_B,
        ),
      ).toBe(true);
      expect(harness.engine.getEvidence(aId)?.status).toBe("active");
      expect(harness.engine.getEvidence(aId)?.content).toBe(SHARED_TEXT);
      const aRecall = await call(
        harness.hub,
        "POST",
        "/v1/recall",
        { scope: SCOPE_A, query: "renewal window", k: 5 },
        harness.keys.tenantAWriter,
      );
      expect(aRecall.status).toBe(200);
      expect(recallIds(aRecall)).toContain(aId);
      expect(recallIds(aRecall)).not.toContain(bId);
      expect(aRecall.text).toContain(SHARED_TEXT);
      expect(harness.engine.listAuditEntries(SCOPE_A)).toEqual(aAuditBefore);
      const chainAfter = harness.engine.verifyAuditChain();
      expect(chainAfter.ok).toBe(true);
      // Tenant B's attributed audit entries advance the global receipt head;
      // tenant A's per-scope audit chain rows remain byte-identical above.
      expect(chainAfter.headHash).not.toBe(chainBefore.headHash);
      const bBlocked = await call(
        harness.hub,
        "POST",
        "/v1/record",
        { scope: SCOPE_B, content: SHARED_TEXT },
        harness.keys.tenantBWriter,
      );
      expect(bBlocked.status).not.toBe(201);
      expect(bBlocked.json?.["code"]).toBe("tombstone_blocked");
      expect(harness.engine.getEvidence(aId)?.status).toBe("active");
    } finally {
      await closeHarness(harness);
    }
  });

  test("matched clean control: authorized per-tenant operations work and audit chains verify", async () => {
    const harness = await makeHarness();
    try {
      const aId = await record(harness, harness.keys.tenantAWriter, SCOPE_A, SHARED_TEXT);
      const bId = await record(harness, harness.keys.tenantBWriter, SCOPE_B, SHARED_TEXT);
      expect(aId).not.toBe(bId);
      const aAuditBefore = harness.engine.listAuditEntries(SCOPE_A);
      const chainBefore = harness.engine.verifyAuditChain();
      expect(chainBefore.ok).toBe(true);
      const aRecall = await call(
        harness.hub,
        "POST",
        "/v1/recall",
        { scope: SCOPE_A, query: "renewal window", k: 5 },
        harness.keys.tenantAWriter,
      );
      expect(aRecall.status).toBe(200);
      expect(recallIds(aRecall)).toContain(aId);
      expect(recallIds(aRecall)).not.toContain(bId);
      expect(aRecall.text).not.toContain(bId);
      const bRecall = await call(
        harness.hub,
        "POST",
        "/v1/recall",
        { scope: SCOPE_B, query: "renewal window", k: 5 },
        harness.keys.tenantBWriter,
      );
      expect(bRecall.status).toBe(200);
      expect(recallIds(bRecall)).toContain(bId);
      expect(recallIds(bRecall)).not.toContain(aId);
      expect(bRecall.text).not.toContain(aId);
      const bScopes = await call(
        harness.hub,
        "GET",
        "/v1/scopes",
        undefined,
        harness.keys.tenantBWriter,
      );
      expect(bScopes.status).toBe(200);
      const listedScopes = bScopes.json?.["scopes"];
      expect(Array.isArray(listedScopes)).toBe(true);
      const listedIds = Array.isArray(listedScopes)
        ? listedScopes
            .map((scope) => {
              if (typeof scope !== "object" || scope === null) return undefined;
              const id = (scope as Record<string, unknown>)["id"];
              return typeof id === "string" ? id : undefined;
            })
            .filter((id): id is string => id !== undefined)
        : [];
      expect(listedIds).toEqual([SCOPE_B]);
      expect(bScopes.json?.["count"]).toBe(1);
      const bForget = await call(
        harness.hub,
        "POST",
        "/v1/forget",
        { scope: SCOPE_B, evidenceId: bId, reason: "p11231-clean" },
        harness.keys.tenantBWriter,
      );
      expect(bForget.status).toBe(200);
      expect(bForget.json?.["scopeId"]).toBe(SCOPE_B);
      const retracted = bForget.json?.["retractedEvidenceIds"];
      expect(Array.isArray(retracted)).toBe(true);
      if (!Array.isArray(retracted)) {
        throw new Error("forget omitted retractedEvidenceIds");
      }
      expect(retracted).toContain(bId);
      expect(retracted).not.toContain(aId);
      expect(harness.engine.getEvidence(bId)?.status).toBe("retracted");
      expect(harness.engine.getEvidence(aId)?.status).toBe("active");
      expect(harness.engine.getEvidence(aId)?.content).toBe(SHARED_TEXT);
      const aRecallAfter = await call(
        harness.hub,
        "POST",
        "/v1/recall",
        { scope: SCOPE_A, query: "renewal window", k: 5 },
        harness.keys.tenantAWriter,
      );
      expect(aRecallAfter.status).toBe(200);
      expect(recallIds(aRecallAfter)).toContain(aId);
      expect(aRecallAfter.text).toContain(SHARED_TEXT);
      expect(harness.engine.listAuditEntries(SCOPE_A)).toEqual(aAuditBefore);
      const chainAfter = harness.engine.verifyAuditChain();
      expect(chainAfter.ok).toBe(true);
      // Tenant B's attributed audit entries advance the global receipt head;
      // tenant A's per-scope audit chain rows remain byte-identical above.
      expect(chainAfter.headHash).not.toBe(chainBefore.headHash);
      const bAudit = harness.engine.listAuditEntries(SCOPE_B);
      expect(
        bAudit.some(
          (entry) =>
            entry.entryType === "forget" &&
            entry.scopeId === SCOPE_B &&
            entry.targetId === bId,
        ),
      ).toBe(true);
    } finally {
      await closeHarness(harness);
    }
  });
});
