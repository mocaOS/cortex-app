/**
 * Independent positive test for Hub OB-17 multi-tenant isolation (p112-23).
 *
 * One real CortexHub (`createTeamHub`) over one in-memory `CortexEngine`,
 * served on 127.0.0.1:0 via real `Bun.serve` and exercised through real HTTP.
 * Two tenant scopes (tenant:alpha, tenant:beta) each get their own distinct
 * scoped writer/reader/curator/auditor API keys and must recall, forget,
 * verify audit chains and export compliance strictly inside their own scope.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  canonicalize,
  generateKeypair,
  verifySignature,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { createTeamHub, type TeamHub } from "../src/index.ts";

const SCOPE_ALPHA = "tenant:alpha";
const SCOPE_BETA = "tenant:beta";

const ALPHA_KEPT = "vesperwhale tenant alpha retained policy";
const ALPHA_OBSOLETE = "grimbadger tenant alpha obsolete memo";
const BETA_KEPT = "nimbusotter tenant beta retained policy";
const BETA_OBSOLETE = "cindermink tenant beta obsolete memo";

const ALPHA_KEPT_QUERY = "vesperwhale";
const ALPHA_OBSOLETE_QUERY = "grimbadger";
const BETA_KEPT_QUERY = "nimbusotter";
const BETA_OBSOLETE_QUERY = "cindermink";

interface CallResult {
  status: number;
  headers: Headers;
  text: string;
  json: Record<string, unknown> | undefined;
}

interface SiemEntry {
  seq: number;
  scopeId: string;
  entryType: string;
  targetId?: string;
  payloadHash: string;
  prevHash: string;
  entryHash: string;
  signedBy: string;
  signature: string;
  createdAt: number;
}

interface SiemCheckpoint {
  version: string;
  scopeId: string;
  entries: number;
  afterSeq: number;
  lastSeq: number;
  headHash: string;
  issuedAt: string;
  signedBy: string;
}

interface TenantFixture {
  label: string;
  scope: string;
  otherScope: string;
  writerKey: string;
  readerKey: string;
  curatorKey: string;
  auditorKey: string;
  keptContent: string;
  obsoleteContent: string;
  keptQuery: string;
  obsoleteQuery: string;
  keptId: string;
  obsoleteId: string;
  tombstoneId: string;
}

let engine: CortexEngine;
let hub: TeamHub;
let hubSigner: PrincipalKeypair;
let curatorSigner: PrincipalKeypair;
let baseUrl = "";
const tenants: TenantFixture[] = [];

const auth = (key: string): Record<string, string> => ({ "x-api-key": key });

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

function parseSiem(text: string): {
  entries: SiemEntry[];
  checkpoint: SiemCheckpoint;
  signature: string;
} {
  const lines = text.trim().split("\n").filter((line) => line.length > 0);
  const tail = JSON.parse(lines[lines.length - 1] as string) as Record<string, unknown>;
  expect(tail["type"]).toBe("checkpoint");
  return {
    entries: lines.slice(0, -1).map((line) => JSON.parse(line) as SiemEntry),
    checkpoint: tail["checkpoint"] as SiemCheckpoint,
    signature: tail["signature"] as string,
  };
}

function pair(): [TenantFixture, TenantFixture] {
  const [alpha, beta] = tenants;
  if (!alpha || !beta) throw new Error("expected two tenant fixtures");
  return [alpha, beta];
}

async function recordEvidence(scope: string, content: string, key: string): Promise<string> {
  const recorded = await http(
    "POST",
    "/v1/record",
    { scope, content, sourceClass: "primary_document" },
    auth(key),
  );
  expect(recorded.status).toBe(201);
  const id = recorded.json?.["evidenceId"] as string;
  expect(id.startsWith("ev_")).toBe(true);
  return id;
}

beforeAll(async () => {
  engine = new CortexEngine();
  hubSigner = generateKeypair("pr_p112_23_hub", "service", "p112_23_hub", "pr_p112_23_owner");
  curatorSigner = generateKeypair("human:p112-23-curator", "curator");
  engine.registerPrincipal(hubSigner);
  engine.registerPrincipal(curatorSigner);
  engine.createScope({ id: SCOPE_ALPHA, name: "Tenant Alpha", kind: "team" });
  engine.createScope({ id: SCOPE_BETA, name: "Tenant Beta", kind: "team" });

  hub = createTeamHub({ engine, signer: hubSigner, curatorSigner });
  const info = await hub.listen(0, "127.0.0.1");
  baseUrl = info.url;

  const definitions = [
    {
      label: "alpha",
      scope: SCOPE_ALPHA,
      otherScope: SCOPE_BETA,
      keptContent: ALPHA_KEPT,
      obsoleteContent: ALPHA_OBSOLETE,
      keptQuery: ALPHA_KEPT_QUERY,
      obsoleteQuery: ALPHA_OBSOLETE_QUERY,
    },
    {
      label: "beta",
      scope: SCOPE_BETA,
      otherScope: SCOPE_ALPHA,
      keptContent: BETA_KEPT,
      obsoleteContent: BETA_OBSOLETE,
      keptQuery: BETA_KEPT_QUERY,
      obsoleteQuery: BETA_OBSOLETE_QUERY,
    },
  ];

  for (const definition of definitions) {
    const writerKey = hub.auth.mintKey({
      name: `${definition.label}-writer`,
      role: "writer",
      allowedScopes: [definition.scope],
      kind: "agent",
    }).key;
    const readerKey = hub.auth.mintKey({
      name: `${definition.label}-reader`,
      role: "reader",
      allowedScopes: [definition.scope],
      kind: "agent",
    }).key;
    const curatorKey = hub.auth.mintKey({
      name: `${definition.label}-curator`,
      role: "curator",
      allowedScopes: [definition.scope],
      principalId: curatorSigner.principalId,
    }).key;
    const auditorKey = hub.auth.mintKey({
      name: `${definition.label}-auditor`,
      role: "auditor",
      allowedScopes: [definition.scope],
      kind: "agent",
    }).key;

    const keptId = await recordEvidence(definition.scope, definition.keptContent, writerKey);
    const obsoleteId = await recordEvidence(definition.scope, definition.obsoleteContent, writerKey);
    tenants.push({
      ...definition,
      writerKey,
      readerKey,
      curatorKey,
      auditorKey,
      keptId,
      obsoleteId,
      tombstoneId: "",
    });
  }
});

afterAll(async () => {
  await hub.close();
  engine.close();
});

describe("Hub OB-17 multi-tenant positive isolation", () => {
  test("each tenant recalls only its own evidence and cross-scope reads are denied", async () => {
    for (const tenant of tenants) {
      const keptRecall = await http(
        "POST",
        "/v1/recall",
        { scope: tenant.scope, query: tenant.keptQuery },
        auth(tenant.readerKey),
      );
      expect(keptRecall.status).toBe(200);
      expect(keptRecall.json?.["scope"]).toBe(tenant.scope);
      const keptItems = keptRecall.json?.["items"] as Array<{
        id: string;
        scopeId: string;
        content: string;
      }>;
      expect(Array.isArray(keptItems)).toBe(true);
      expect(keptItems.some((item) => item.id === tenant.keptId)).toBe(true);
      expect(keptItems.every((item) => item.scopeId === tenant.scope)).toBe(true);
      expect(keptRecall.text).toContain(tenant.keptContent);

      const beforeForget = await http(
        "POST",
        "/v1/recall",
        { scope: tenant.scope, query: tenant.obsoleteQuery },
        auth(tenant.readerKey),
      );
      expect(beforeForget.status).toBe(200);
      const obsoleteItems = beforeForget.json?.["items"] as Array<{
        id: string;
        scopeId: string;
      }>;
      expect(obsoleteItems.some((item) => item.id === tenant.obsoleteId)).toBe(true);
      expect(obsoleteItems.every((item) => item.scopeId === tenant.scope)).toBe(true);

      const crossRecall = await http(
        "POST",
        "/v1/recall",
        { scope: tenant.otherScope, query: tenant.keptQuery },
        auth(tenant.readerKey),
      );
      expect(crossRecall.status).toBe(403);
      expect(crossRecall.json?.["code"]).toBe("scope_violation");

      const scopes = await http("GET", "/v1/scopes", undefined, auth(tenant.readerKey));
      expect(scopes.status).toBe(200);
      const listed = (scopes.json?.["scopes"] as Array<{ id: string }>).map((scope) => scope.id);
      expect(listed).toContain(tenant.scope);
      expect(listed).not.toContain(tenant.otherScope);
    }

    const [alpha] = pair();
    const probeOther = await http(
      "POST",
      "/v1/recall",
      { scope: alpha.scope, query: BETA_KEPT_QUERY },
      auth(alpha.readerKey),
    );
    expect(probeOther.status).toBe(200);
    expect(probeOther.text).not.toContain(BETA_KEPT);
  });

  test("each tenant forgets its own evidence with crypto-shred and cross-tenant forget is denied", async () => {
    for (const tenant of tenants) {
      const forgotten = await http(
        "POST",
        "/v1/forget",
        {
          scope: tenant.scope,
          evidenceId: tenant.obsoleteId,
          reason: `tenant-erasure-${tenant.label}`,
          cryptoShred: true,
        },
        auth(tenant.writerKey),
      );
      expect(forgotten.status).toBe(200);
      expect(forgotten.json?.["scopeId"]).toBe(tenant.scope);
      expect(forgotten.json?.["cryptoShredded"]).toBe(true);
      const retracted = forgotten.json?.["retractedEvidenceIds"] as string[];
      expect(retracted).toContain(tenant.obsoleteId);
      const tombstones = forgotten.json?.["tombstoneIds"] as string[];
      expect(tombstones.length).toBeGreaterThan(0);
      tenant.tombstoneId = tombstones[0] as string;

      expect(engine.getEvidence(tenant.obsoleteId)?.content).toBeNull();
      expect(engine.getEvidence(tenant.keptId)?.content).toBe(tenant.keptContent);

      const afterForget = await http(
        "POST",
        "/v1/recall",
        { scope: tenant.scope, query: tenant.obsoleteQuery },
        auth(tenant.readerKey),
      );
      expect(afterForget.status).toBe(200);
      const items = afterForget.json?.["items"] as Array<{ id: string }>;
      expect(items.some((item) => item.id === tenant.obsoleteId)).toBe(false);
      expect(afterForget.text).not.toContain(tenant.obsoleteContent);

      const keptStillThere = await http(
        "POST",
        "/v1/recall",
        { scope: tenant.scope, query: tenant.keptQuery },
        auth(tenant.readerKey),
      );
      expect(keptStillThere.status).toBe(200);
      expect(keptStillThere.text).toContain(tenant.keptContent);
    }

    const [alpha, beta] = pair();
    const crossForget = await http(
      "POST",
      "/v1/forget",
      { scope: beta.scope, evidenceId: beta.keptId, reason: "alpha cross-tenant forget" },
      auth(alpha.writerKey),
    );
    expect(crossForget.status).toBe(403);
    expect(crossForget.json?.["code"]).toBe("scope_violation");

    const mismatchedForget = await http(
      "POST",
      "/v1/forget",
      { scope: alpha.scope, evidenceId: beta.keptId, reason: "alpha wrong-scope forget" },
      auth(alpha.writerKey),
    );
    expect(mismatchedForget.status).toBe(403);
    expect(engine.getEvidence(beta.keptId)?.content).toBe(beta.keptContent);
  });

  test("each tenant verifies the signed audit chain through its own scoped credentials", async () => {
    const heads: string[] = [];
    for (const tenant of tenants) {
      const verified = await http("POST", "/v1/verify", undefined, auth(tenant.curatorKey));
      expect(verified.status).toBe(200);
      expect(verified.json?.["success"]).toBe(true);
      expect(verified.json?.["ok"]).toBe(true);
      expect(verified.json?.["failures"]).toEqual([]);
      const auditEntries = verified.json?.["auditEntries"] as number;
      expect(auditEntries).toBeGreaterThan(0);
      heads.push(verified.json?.["headHash"] as string);
    }
    expect(heads[0]).toBe(heads[1]);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("each tenant exports SIEM and sync compliance scoped with exact audit attribution", async () => {
    const hashesByTenant = new Map<string, Set<string>>();
    const evidenceIdsByTenant = new Map<string, Set<string>>();

    for (const tenant of tenants) {
      const other = tenants.find((candidate) => candidate.scope === tenant.otherScope);
      if (!other) throw new Error("missing other tenant fixture");

      const siem = await http(
        "GET",
        `/v1/audit/siem?scope=${encodeURIComponent(tenant.scope)}&limit=1000`,
        undefined,
        auth(tenant.auditorKey),
      );
      expect(siem.status).toBe(200);
      expect(siem.headers.get("content-type")).toContain("application/x-ndjson");
      const { entries, checkpoint, signature } = parseSiem(siem.text);
      expect(entries.length).toBeGreaterThan(0);
      expect(entries.every((entry) => entry.scopeId === tenant.scope)).toBe(true);
      expect(
        entries.some(
          (entry) => entry.entryType === "evidence.record" && entry.targetId === tenant.keptId,
        ),
      ).toBe(true);
      expect(
        entries.some((entry) => entry.entryType === "forget" && entry.targetId === tenant.obsoleteId),
      ).toBe(true);
      for (const entry of entries) {
        expect(entry.scopeId).toBe(tenant.scope);
        for (const forbidden of ["content", "metadata", "claim", "belief", "quotes"]) {
          expect((entry as unknown as Record<string, unknown>)[forbidden]).toBeUndefined();
        }
        expect(typeof entry.payloadHash).toBe("string");
        expect(typeof entry.prevHash).toBe("string");
        expect(typeof entry.entryHash).toBe("string");
        expect(typeof entry.signature).toBe("string");
      }
      const targetIds = entries
        .map((entry) => entry.targetId)
        .filter((value): value is string => typeof value === "string");
      expect(targetIds).toContain(tenant.keptId);
      expect(targetIds).toContain(tenant.obsoleteId);
      expect(targetIds).not.toContain(other.keptId);
      expect(targetIds).not.toContain(other.obsoleteId);

      expect(checkpoint.scopeId).toBe(tenant.scope);
      expect(checkpoint.entries).toBe(entries.length);
      expect(checkpoint.headHash).toBe(String(entries[entries.length - 1]?.entryHash));
      expect(checkpoint.signedBy).toBe(hubSigner.principalId);
      expect(verifySignature(canonicalize(checkpoint), signature, hubSigner.publicKeyPem)).toBe(true);
      expect(siem.text).not.toContain(tenant.keptContent);
      expect(siem.text).not.toContain(tenant.obsoleteContent);
      expect(siem.text).not.toContain(other.keptContent);
      expect(siem.text).not.toContain(other.obsoleteContent);
      hashesByTenant.set(tenant.scope, new Set(entries.map((entry) => entry.entryHash)));

      const exported = await http(
        "GET",
        `/v1/sync/export?scope=${encodeURIComponent(tenant.scope)}`,
        undefined,
        auth(tenant.readerKey),
      );
      expect(exported.status).toBe(200);
      expect(exported.json?.["success"]).toBe(true);
      expect(exported.json?.["scopeId"]).toBe(tenant.scope);
      const evidence = exported.json?.["evidence"] as Array<Record<string, unknown>>;
      expect(Array.isArray(evidence)).toBe(true);
      expect(evidence.every((record) => record["scopeId"] === tenant.scope)).toBe(true);
      const evidenceIds = evidence.map((record) => record["id"] as string);
      expect(evidenceIds).toContain(tenant.keptId);
      expect(evidenceIds).toContain(tenant.obsoleteId);
      expect(evidenceIds).not.toContain(other.keptId);
      expect(evidenceIds).not.toContain(other.obsoleteId);
      evidenceIdsByTenant.set(tenant.scope, new Set(evidenceIds));

      const tombstoneRecords = exported.json?.["tombstones"] as Array<Record<string, unknown>>;
      expect(tombstoneRecords.every((record) => record["scopeId"] === tenant.scope)).toBe(true);
      expect(tombstoneRecords.some((record) => record["id"] === tenant.tombstoneId)).toBe(true);
      const beliefs = exported.json?.["beliefs"] as Array<Record<string, unknown>>;
      expect(beliefs.every((record) => record["scopeId"] === tenant.scope)).toBe(true);
      const keptRecord = evidence.find((record) => record["id"] === tenant.keptId);
      expect(keptRecord?.["content"]).toBe(tenant.keptContent);
      const obsoleteRecord = evidence.find((record) => record["id"] === tenant.obsoleteId);
      expect(obsoleteRecord?.["content"]).toBeNull();
      expect(exported.text).not.toContain(tenant.obsoleteContent);
      expect(exported.text).not.toContain(other.keptContent);
      expect(exported.text).not.toContain(other.obsoleteContent);
    }

    const [alpha, beta] = pair();
    for (const tenant of tenants) {
      const other = tenant.scope === alpha.scope ? beta : alpha;
      const crossSiem = await http(
        "GET",
        `/v1/audit/siem?scope=${encodeURIComponent(other.scope)}`,
        undefined,
        auth(tenant.auditorKey),
      );
      expect(crossSiem.status).toBe(403);
      expect(crossSiem.json?.["code"]).toBe("scope_violation");
      const crossExport = await http(
        "GET",
        `/v1/sync/export?scope=${encodeURIComponent(other.scope)}`,
        undefined,
        auth(tenant.readerKey),
      );
      expect(crossExport.status).toBe(403);
      expect(crossExport.json?.["code"]).toBe("scope_violation");
    }

    const alphaHashes = hashesByTenant.get(alpha.scope) as Set<string>;
    const betaHashes = hashesByTenant.get(beta.scope) as Set<string>;
    expect([...alphaHashes].some((hash) => betaHashes.has(hash))).toBe(false);
    const alphaEvidence = evidenceIdsByTenant.get(alpha.scope) as Set<string>;
    const betaEvidence = evidenceIdsByTenant.get(beta.scope) as Set<string>;
    expect([...alphaEvidence].some((id) => betaEvidence.has(id))).toBe(false);
  });
});
