/**
 * Wave 32 Slice 32W-4B — TypeScript SDK surface for the Wave 32 primitives.
 *
 * The remote half asserts exact verbs, encoded paths, query strings, headers
 * and JSON bodies against a mocked `fetch` for: job aborts, signed deletion
 * certificates, conflict review/resolution, the entity timeline, the TTL prune
 * sweep and webhooks. The embedded half runs a real in-memory
 * `createLocalCortex()` so certificates, conflicts, timelines and pruning are
 * exercised against the engine, not stubbed.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexError,
  CortexHttpClient,
  createLocalCortex,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type EntityTimelineResult,
  type LocalCortexClient,
  type PrincipalKeypair,
  type PruneExpiredReport,
  type ScopeConflictGroup,
  type ScopeRecord,
  type SignedDeletionCertificate,
  type WebhookRecord,
} from "../src/index.ts";

const clients: LocalCortexClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()?.close();
});

function newLocal(now?: () => number): LocalCortexClient {
  const client = createLocalCortex({
    identityPath: false,
    dbPath: ":memory:",
    principalId: "agent:wave32-sdk",
    ...(now !== undefined ? { now } : {}),
  });
  clients.push(client);
  return client;
}

const API_KEY = "cortex_ad_wave32test";
const SCOPE = "scope:w32-sdk";
const NOW = 1_700_000_000_000;

// ---------------------------------------------------------------------------
// Remote fixtures
// ---------------------------------------------------------------------------

const CERTIFICATE: SignedDeletionCertificate = {
  schemaVersion: "cortex/deletion-certificate@1",
  certificateId: "dcert_0123456789abcdef",
  issuedAt: NOW,
  issuerPrincipalId: "human:w32-sdk",
  issuerPublicKeyPem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----\n",
  scopeId: SCOPE,
  tombstoneId: "ts_w32_1",
  valueHash: "a".repeat(64),
  targetId: "ev_w32_1",
  reason: "GDPR Art. 17 erasure request",
  tombstoneCreatedAt: NOW - 1_000,
  tombstoneSignature: "f".repeat(64),
  tombstoneSignedBy: "human:w32-sdk",
  cryptoShredded: true,
  auditEntrySeq: 12,
  auditEntryHash: "b".repeat(64),
  auditPrevHash: "c".repeat(64),
  auditChainVerified: true,
  payloadHash: "0123456789abcdef".repeat(4),
  signature: "e".repeat(128),
};

const CERTIFICATE_MARKDOWN = "# Deletion Certificate dcert_0123456789abcdef\n\nValid.\n";

const CONFLICT_GROUP: ScopeConflictGroup = {
  scopeId: SCOPE,
  claimKey: "acme#headcount",
  candidates: [
    {
      beliefId: "bl_side_a",
      claimKey: "acme#headcount",
      content: "Acme has 42 employees.",
      standing: "contested",
      kind: "fact",
      assertedBy: "agent:wave32-bob",
      recordedAt: NOW - 2_000,
      quotes: [{ evidenceId: "ev_january", quote: "42 employees" }],
      derivedFrom: ["ev_january"],
    },
    {
      beliefId: "bl_side_b",
      claimKey: "acme#headcount",
      content: "Acme has 57 employees.",
      standing: "contested",
      kind: "fact",
      assertedBy: "agent:wave32-dan",
      validAt: NOW - 1_000,
      recordedAt: NOW - 1_000,
      quotes: [{ evidenceId: "ev_february", quote: "57 employees" }],
      derivedFrom: ["ev_february"],
    },
  ],
  detectedAt: NOW,
};

const TIMELINE: EntityTimelineResult = {
  scopeId: SCOPE,
  entity: {
    id: "ent_acme",
    name: "Acme Corp",
    normalizedName: "acme corp",
    kind: "organization",
    aliases: ["Acme"],
  },
  events: [
    {
      kind: "belief",
      id: "bl_cto",
      timestamp: NOW - 1_000,
      validAt: NOW - 1_000,
      recordedAt: NOW,
      title: "Acme Corp's CTO is Dana.",
      summary: "Acme Corp's CTO is Dana.",
      standing: "proposed",
      quotes: [{ evidenceId: "ev_cto", quote: "new CTO" }],
    },
    {
      kind: "evidence",
      id: "ev_cto",
      timestamp: NOW - 3_000,
      recordedAt: NOW - 3_000,
      sourceUri: "https://wiki.example.com/acme-cto",
      title: "Acme Corp hired a new CTO in March.",
      summary: "Acme Corp hired a new CTO in March.",
    },
  ],
};

const PRUNE_REPORT: PruneExpiredReport = {
  scopeId: SCOPE,
  now: NOW + 10_000,
  dryRun: false,
  scannedEvidence: 3,
  scannedBeliefs: 1,
  expiredEvidenceIds: ["ev_stale"],
  expiredBeliefIds: [],
  pinnedSkipped: 1,
  prunedEvidenceCount: 1,
  prunedBeliefCount: 0,
};

const WEBHOOK: WebhookRecord = {
  id: "wh_w32",
  scopeId: SCOPE,
  name: "Sprint board mirror",
  url: "https://hooks.example.com/cortex",
  events: ["watch.delta", "conflict.detected"],
  enabled: true,
  hasSecret: true,
  lastDeliveredAt: NOW - 5_000,
  lastStatus: "ok",
  consecutiveFailures: 0,
  createdAt: NOW,
};

interface RecordedCall {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function defaultResponse(method: string, pathname: string): Response | undefined {
  switch (`${method} ${pathname}`) {
    case "POST /v1/enrich/abort":
      return json({
        success: true,
        aborted: true,
        job: { jobId: "enrich_1", scopeId: SCOPE, status: "cancelled" },
      });
    case "POST /v1/reembed/abort":
      return json({
        success: true,
        aborted: true,
        job: { jobId: "reembed_9", scopeId: SCOPE, status: "cancelled" },
      });
    case "POST /v1/enrich":
      return json({ success: true, jobId: "enrich_2", scopeId: SCOPE, status: "running" }, 202);
    case "GET /v1/audit/deletion-certificate/ts_w32_1":
      return json({ certificate: CERTIFICATE, markdown: CERTIFICATE_MARKDOWN });
    case "POST /v1/audit/deletion-certificate/verify":
      return json({ valid: true, issues: [] });
    case "GET /v1/conflicts":
      return json({ conflicts: [CONFLICT_GROUP] });
    case "POST /v1/conflicts/resolve":
      return json({
        conflict: {
          scopeId: SCOPE,
          claimKey: "acme#headcount",
          action: "accept_winner",
          winnerBeliefId: "bl_side_b",
          retractedBeliefIds: ["bl_side_a"],
          approvedBeliefId: "bl_side_b",
        },
      });
    case "GET /v1/graph/entity/Acme%20Corp%2Fholdings/timeline":
      return json({ timeline: TIMELINE });
    case "GET /v1/graph/entity/ent_acme/timeline":
      return json({ timeline: TIMELINE });
    case "POST /v1/prune":
      return json({ prune: PRUNE_REPORT });
    case "GET /v1/webhooks":
      return json({ webhooks: [WEBHOOK] });
    case "POST /v1/webhooks":
      return json({ webhook: WEBHOOK }, 201);
    case "PATCH /v1/webhooks/wh_w32":
      return json({ success: true, webhook: { ...WEBHOOK, enabled: false } });
    case "DELETE /v1/webhooks/wh_w32":
      return json({ success: true, deleted: true, id: "wh_w32" });
    case "POST /v1/webhooks/wh_w32/test":
      return json({
        success: true,
        delivered: true,
        delivery: { webhookId: "wh_w32", ok: true, status: 200, attempts: 1 },
      });
    default:
      return undefined;
  }
}

function remote(
  overrides: Record<string, Response> = {},
): { client: CortexHttpClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const rawBody = init?.body;
    calls.push({
      url,
      method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(typeof rawBody === "string" ? { body: JSON.parse(rawBody) as unknown } : {}),
    });

    const key = `${method} ${url.pathname}`;
    const override = overrides[key];
    if (override) return override;
    const response = defaultResponse(method, url.pathname);
    if (response) return response;
    return json({ error: "unexpected_route", key }, 404);
  };
  const client = new CortexHttpClient({
    baseUrl: "http://daemon.test",
    apiKey: API_KEY,
    scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    fetch: fetchImpl,
    maxRetries: 0,
    retryBaseDelayMs: 1,
  });
  return { client, calls };
}

// ---------------------------------------------------------------------------
// Remote: background job aborts + enrichment forwarding
// ---------------------------------------------------------------------------

describe("CortexHttpClient — Wave 32 job control", () => {
  test("abortEnrich posts the default scope and normalises the job envelope", async () => {
    const { client, calls } = remote();

    const result = await client.abortEnrich();
    expect(result).toEqual({
      aborted: true,
      jobId: "enrich_1",
      scopeId: SCOPE,
      status: "cancelled",
    });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/enrich/abort");
    expect(call.url.search).toBe("");
    expect(call.headers["X-API-Key"]).toBe(API_KEY);
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.body).toEqual({ scopeId: DEFAULT_PRIVATE_SCOPE_ID });
  });

  test("abortEnrich forwards an explicit scope and job id", async () => {
    const { client, calls } = remote();
    await client.abortEnrich({ scopeId: SCOPE, jobId: "enrich_1" });
    expect(calls[0]?.body).toEqual({ scopeId: SCOPE, jobId: "enrich_1" });
  });

  test("abortEnrich reports an idle daemon without claiming success", async () => {
    const { client } = remote({
      "POST /v1/enrich/abort": json({ success: true, aborted: false }),
    });
    const result = await client.abortEnrich({ scopeId: SCOPE });
    expect(result.aborted).toBe(false);
    expect(result.scopeId).toBe(SCOPE);
    expect(result.jobId).toBeUndefined();
    expect(result.message).toBeUndefined();
  });

  test("abortReembed posts /v1/reembed/abort and reads the nested job block", async () => {
    const { client, calls } = remote();

    const result = await client.abortReembed({ jobId: "reembed_9" });
    expect(result.aborted).toBe(true);
    expect(result.jobId).toBe("reembed_9");
    expect(result.scopeId).toBe(SCOPE);
    expect(result.status).toBe("cancelled");

    const call = calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/reembed/abort");
    expect(call.body).toEqual({ scopeId: DEFAULT_PRIVATE_SCOPE_ID, jobId: "reembed_9" });
  });

  test("enrichScope forwards profile, retireAutoScaffolding and detailPass", async () => {
    const { client, calls } = remote();

    const job = await client.enrichScope({
      scopeId: SCOPE,
      profile: "full",
      retireAutoScaffolding: true,
      detailPass: false,
      sourceUris: ["a.md", "b.md"],
    });
    expect(job.success).toBe(true);
    expect(job.jobId).toBe("enrich_2");

    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url.pathname).toBe("/v1/enrich");
    expect(calls[0]?.body).toEqual({
      scopeId: SCOPE,
      profile: "full",
      retireAutoScaffolding: true,
      detailPass: false,
      sourceUris: ["a.md", "b.md"],
    });
  });

  test("enrichScope omits the Wave 32 flags entirely when they are unset", async () => {
    const { client, calls } = remote();
    await client.enrichScope({ scopeId: SCOPE });
    expect(calls[0]?.body).toEqual({ scopeId: SCOPE });
  });
});

// ---------------------------------------------------------------------------
// Remote: signed deletion certificates
// ---------------------------------------------------------------------------

describe("CortexHttpClient — signed deletion certificates", () => {
  test("issueDeletionCertificate GETs the encoded tombstone receipt", async () => {
    const { client, calls } = remote();

    const result = await client.issueDeletionCertificate("ts_w32_1");
    expect(result.certificate).toEqual(CERTIFICATE);
    expect(result.markdown).toBe(CERTIFICATE_MARKDOWN);

    const call = calls[0]!;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/audit/deletion-certificate/ts_w32_1");
    expect(call.url.search).toBe("");
    expect(call.body).toBeUndefined();
    expect(call.headers["Content-Type"]).toBeUndefined();
  });

  test("issueDeletionCertificate encodes separators and accepts a legacy cert envelope", async () => {
    const { client, calls } = remote({
      "GET /v1/audit/deletion-certificate/ts%2F9": json({ cert: CERTIFICATE }),
    });

    const result = await client.issueDeletionCertificate("ts/9");
    expect(result.certificate).toEqual(CERTIFICATE);
    expect(result.markdown).toBe("");
    expect(calls[0]?.url.pathname).toBe("/v1/audit/deletion-certificate/ts%2F9");
  });

  test("verifyDeletionCertificate posts the certificate and the pinned key", async () => {
    const { client, calls } = remote();

    const result = await client.verifyDeletionCertificate(CERTIFICATE, "pinned-pem");
    expect(result).toEqual({ valid: true, issues: [] });

    const call = calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/audit/deletion-certificate/verify");
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.body).toEqual({ certificate: CERTIFICATE, expectedPublicKeyPem: "pinned-pem" });
  });

  test("verifyDeletionCertificate omits the pinned key and forwards every issue", async () => {
    const { client, calls } = remote({
      "POST /v1/audit/deletion-certificate/verify": json({
        valid: false,
        issues: ["signature mismatch", 42, "issuer key differs"],
      }),
    });

    const result = await client.verifyDeletionCertificate(CERTIFICATE);
    expect(result.valid).toBe(false);
    expect(result.issues).toEqual(["signature mismatch", "issuer key differs"]);
    expect(calls[0]?.body).toEqual({ certificate: CERTIFICATE });
  });
});

// ---------------------------------------------------------------------------
// Remote: conflicts & entity timeline
// ---------------------------------------------------------------------------

describe("CortexHttpClient — conflicts", () => {
  test("listConflicts GETs /v1/conflicts for the default scope", async () => {
    const { client, calls } = remote();

    const groups = await client.listConflicts();
    expect(groups).toEqual([CONFLICT_GROUP]);

    const call = calls[0]!;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/conflicts");
    expect(call.url.searchParams.get("scope")).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(call.body).toBeUndefined();
  });

  test("listConflicts scopes the query and tolerates an empty payload", async () => {
    const { client, calls } = remote({ "GET /v1/conflicts": json({ conflicts: [] }) });

    expect(await client.listConflicts(SCOPE)).toEqual([]);
    expect(calls[0]?.url.searchParams.get("scope")).toBe(SCOPE);
  });

  test("resolveConflict posts a signed curator act with X-Curator-Token", async () => {
    const { client, calls } = remote();

    const result = await client.resolveConflict(
      {
        claimKey: "acme#headcount",
        action: "accept_winner",
        winnerBeliefId: "bl_side_b",
        reason: "February payroll export is authoritative.",
      },
      "curator-token-1",
    );
    expect(result).toEqual({
      scopeId: SCOPE,
      claimKey: "acme#headcount",
      action: "accept_winner",
      winnerBeliefId: "bl_side_b",
      retractedBeliefIds: ["bl_side_a"],
      approvedBeliefId: "bl_side_b",
    });

    const call = calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/conflicts/resolve");
    expect(call.headers["X-Curator-Token"]).toBe("curator-token-1");
    expect(call.headers["X-API-Key"]).toBe(API_KEY);
    expect(call.body).toEqual({
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      claimKey: "acme#headcount",
      action: "accept_winner",
      winnerBeliefId: "bl_side_b",
      reason: "February payroll export is authoritative.",
    });
  });

  test("resolveConflict sends no curator header and no winner for retract_both", async () => {
    const { client, calls } = remote({
      "POST /v1/conflicts/resolve": json({
        result: {
          scopeId: SCOPE,
          claimKey: "acme#headcount",
          action: "retract_both",
          retractedBeliefIds: ["bl_side_a", "bl_side_b"],
        },
      }),
    });

    const result = await client.resolveConflict({
      scopeId: SCOPE,
      claimKey: "acme#headcount",
      action: "retract_both",
      reason: "Neither source is trustworthy.",
    });
    expect(result.action).toBe("retract_both");
    expect(result.retractedBeliefIds).toEqual(["bl_side_a", "bl_side_b"]);

    const call = calls[0]!;
    expect(call.headers["X-Curator-Token"]).toBeUndefined();
    expect(call.body).toEqual({
      scopeId: SCOPE,
      claimKey: "acme#headcount",
      action: "retract_both",
      reason: "Neither source is trustworthy.",
    });
  });
});

describe("CortexHttpClient — entity timeline", () => {
  test("entityTimeline encodes the entity segment and always scopes the query", async () => {
    const { client, calls } = remote();

    const result = await client.entityTimeline("Acme Corp/holdings");
    expect(result).toEqual(TIMELINE);

    const call = calls[0]!;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/graph/entity/Acme%20Corp%2Fholdings/timeline");
    expect(call.url.searchParams.get("scope")).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(call.url.searchParams.has("includeRetracted")).toBe(false);
    expect(call.url.searchParams.has("limit")).toBe(false);
    expect(call.body).toBeUndefined();
  });

  test("entityTimeline forwards includeRetracted and limit", async () => {
    const { client, calls } = remote();

    await client.entityTimeline("ent_acme", {
      scopeId: SCOPE,
      includeRetracted: true,
      limit: 25,
    });

    const search = calls[0]!.url.searchParams;
    expect(search.get("scope")).toBe(SCOPE);
    expect(search.get("includeRetracted")).toBe("true");
    expect(search.get("limit")).toBe("25");
  });
});

// ---------------------------------------------------------------------------
// Remote: TTL prune
// ---------------------------------------------------------------------------

describe("CortexHttpClient — pruneExpired", () => {
  test("pruneExpired posts the default scope and no other keys", async () => {
    const { client, calls } = remote();

    const report = await client.pruneExpired();
    expect(report).toEqual(PRUNE_REPORT);

    const call = calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/prune");
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.body).toEqual({ scopeId: DEFAULT_PRIVATE_SCOPE_ID });
  });

  test("pruneExpired forwards every sweep option verbatim", async () => {
    const { client, calls } = remote();

    await client.pruneExpired({
      scopeId: SCOPE,
      now: NOW + 10_000,
      dryRun: true,
      taskTtlMs: 604_800_000,
      hardForget: true,
      limit: 50,
    });

    expect(calls[0]?.body).toEqual({
      scopeId: SCOPE,
      now: NOW + 10_000,
      dryRun: true,
      taskTtlMs: 604_800_000,
      hardForget: true,
      limit: 50,
    });
  });
});

// ---------------------------------------------------------------------------
// Remote: webhooks
// ---------------------------------------------------------------------------

describe("CortexHttpClient — webhooks", () => {
  test("listWebhooks GETs /v1/webhooks with an explicit scope", async () => {
    const { client, calls } = remote();

    const webhooks = await client.listWebhooks(SCOPE);
    expect(webhooks).toEqual([WEBHOOK]);

    const call = calls[0]!;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/v1/webhooks");
    expect(call.url.searchParams.get("scope")).toBe(SCOPE);
    expect(call.body).toBeUndefined();
  });

  test("listWebhooks defaults to the client scope", async () => {
    const { client, calls } = remote();
    await client.listWebhooks();
    expect(calls[0]?.url.searchParams.get("scope")).toBe(DEFAULT_PRIVATE_SCOPE_ID);
  });

  test("createWebhook posts the subscription body", async () => {
    const { client, calls } = remote();

    const record = await client.createWebhook({
      url: "https://hooks.example.com/cortex",
      name: "Sprint board mirror",
      events: ["watch.delta", "conflict.detected"],
      secret: "whsec_123",
      enabled: true,
    });
    expect(record).toEqual(WEBHOOK);

    const call = calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/webhooks");
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.body).toEqual({
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      url: "https://hooks.example.com/cortex",
      name: "Sprint board mirror",
      events: ["watch.delta", "conflict.detected"],
      secret: "whsec_123",
      enabled: true,
    });
  });

  test("createWebhook omits optional fields that were not supplied", async () => {
    const { client, calls } = remote();
    await client.createWebhook({ scopeId: SCOPE, url: "https://hooks.example.com/cortex" });
    expect(calls[0]?.body).toEqual({
      scopeId: SCOPE,
      url: "https://hooks.example.com/cortex",
    });
  });

  test("updateWebhook PATCHes the encoded id and forwards secret: null", async () => {
    const { client, calls } = remote();

    const record = await client.updateWebhook("wh_w32", { enabled: false, secret: null });
    expect(record.enabled).toBe(false);

    const call = calls[0]!;
    expect(call.method).toBe("PATCH");
    expect(call.url.pathname).toBe("/v1/webhooks/wh_w32");
    expect(call.body).toEqual({ enabled: false, secret: null });
  });

  test("updateWebhook omits fields that were not supplied", async () => {
    const { client, calls } = remote();
    await client.updateWebhook("wh_w32", { events: ["sync.failed"] });
    expect(calls[0]?.body).toEqual({ events: ["sync.failed"] });
  });

  test("deleteWebhook DELETEs without a body and reports the real outcome", async () => {
    const { client, calls } = remote();

    expect(await client.deleteWebhook("wh_w32")).toEqual({ deleted: true, id: "wh_w32" });
    const call = calls[0]!;
    expect(call.method).toBe("DELETE");
    expect(call.url.pathname).toBe("/v1/webhooks/wh_w32");
    expect(call.body).toBeUndefined();
    expect(call.headers["Content-Type"]).toBeUndefined();
  });

  test("deleteWebhook reports deleted: false when the daemon says so", async () => {
    const { client } = remote({
      "DELETE /v1/webhooks/wh_w32": json({ deleted: false, id: "wh_w32" }),
    });
    expect(await client.deleteWebhook("wh_w32")).toEqual({ deleted: false, id: "wh_w32" });
  });

  test("testWebhook POSTs an empty object to the test route", async () => {
    const { client, calls } = remote();

    const result = await client.testWebhook("wh_w32");
    expect(result).toEqual({
      success: true,
      delivered: true,
      delivery: { webhookId: "wh_w32", ok: true, status: 200, attempts: 1 },
    });

    const call = calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/webhooks/wh_w32/test");
    expect(call.body).toEqual({});
    expect(call.headers["Content-Type"]).toBe("application/json");
  });

  test("deleteWebhook encodes ids containing separators", async () => {
    const { client, calls } = remote({
      "DELETE /v1/webhooks/wh%2F1": json({ deleted: true, id: "wh/1" }),
    });
    expect(await client.deleteWebhook("wh/1")).toEqual({ deleted: true, id: "wh/1" });
    expect(calls[0]?.url.pathname).toBe("/v1/webhooks/wh%2F1");
  });
});

// ---------------------------------------------------------------------------
// Local: signed deletion certificates
// ---------------------------------------------------------------------------

const SECRET = "SECRET-PLAINTEXT-7f5a1c: Renate Hütter prefers invoice address Hauptstraße 9";
const ERASURE_REASON = "GDPR Art. 17 erasure request";

/** Record a secret and forget it (crypto-shredding default), returning the ids. */
async function recordAndForget(
  client: LocalCortexClient,
  scopeId: string,
): Promise<{ evidenceId: string; tombstoneId: string }> {
  const evidence = await client.record({ scopeId, content: SECRET, sourceClass: "email" });
  const forgotten = await client.forget({ scopeId, evidenceId: evidence.id, reason: ERASURE_REASON });
  const tombstoneId = forgotten.tombstoneIds[0];
  if (!tombstoneId) throw new Error("forget did not write a tombstone");
  return { evidenceId: evidence.id, tombstoneId };
}

async function teamScope(client: LocalCortexClient, name: string): Promise<ScopeRecord> {
  return client.createScope({ id: SCOPE, name, kind: "team" });
}

describe("LocalCortexClient — signed deletion certificates", () => {
  test("issues a content-free certificate plus Markdown after a shredding forget", async () => {
    const client = newLocal();
    const scope = await teamScope(client, "wave32 sdk certificates");
    const { evidenceId, tombstoneId } = await recordAndForget(client, scope.id);

    // The payload really is gone before the receipt is issued.
    expect(client.engine.getEvidence(evidenceId)?.content).toBeNull();
    expect(client.engine.getEvidence(evidenceId)?.status).toBe("retracted");

    const { certificate, markdown } = await client.issueDeletionCertificate(tombstoneId);

    expect(certificate.certificateId).toMatch(/^dcert_[0-9a-f]{16}$/);
    expect(certificate.scopeId).toBe(scope.id);
    expect(certificate.tombstoneId).toBe(tombstoneId);
    expect(certificate.targetId).toBe(evidenceId);
    expect(certificate.reason).toBe(ERASURE_REASON);
    expect(certificate.cryptoShredded).toBe(true);
    expect(certificate.auditChainVerified).toBe(true);
    expect(certificate.issuerPrincipalId).toBe(client.identity.principalId);
    expect(certificate.signature.length).toBeGreaterThan(0);
    expect(certificate.certificateId).toBe(`dcert_${certificate.payloadHash.slice(0, 16)}`);

    // Zero deleted plaintext, structurally and in the rendered receipt.
    expect(JSON.stringify(certificate)).not.toContain(SECRET);
    expect(markdown).not.toContain(SECRET);
    expect(markdown).toContain(certificate.certificateId);
    expect(markdown).toContain("Deletion Certificate");
  });

  test("verifies offline, rejects any tampering and pins the issuer key", async () => {
    const client = newLocal();
    const scope = await teamScope(client, "wave32 sdk certificate verify");
    const { tombstoneId } = await recordAndForget(client, scope.id);
    const { certificate } = await client.issueDeletionCertificate(tombstoneId);

    expect(await client.verifyDeletionCertificate(certificate)).toEqual({
      valid: true,
      issues: [],
    });
    expect(await client.verifyDeletionCertificate(certificate, certificate.issuerPublicKeyPem)).toEqual(
      { valid: true, issues: [] },
    );

    const tampered = await client.verifyDeletionCertificate({
      ...certificate,
      reason: "retracted by attacker",
    });
    expect(tampered.valid).toBe(false);
    expect(tampered.issues.length).toBeGreaterThan(0);

    const wrongIssuer = generateKeypair("human:wave32-other", "human");
    const wrongKey = await client.verifyDeletionCertificate(certificate, wrongIssuer.publicKeyPem);
    expect(wrongKey.valid).toBe(false);
    expect(wrongKey.issues.join(" ")).toMatch(/issuer|public key|signature/i);
  });

  test("an unknown tombstone throws not_found instead of inventing a certificate", async () => {
    const client = newLocal();
    await teamScope(client, "wave32 sdk certificate missing");
    await expect(client.issueDeletionCertificate("ts_missing")).rejects.toThrow(CortexError);
  });
});

// ---------------------------------------------------------------------------
// Local: conflicts
// ---------------------------------------------------------------------------

interface ContestedClaim {
  evidenceId: string;
  beliefId: string;
}

/** Seed one side of a contested claim as `signer`. */
async function seedSide(
  client: LocalCortexClient,
  scopeId: string,
  side: {
    evidence: string;
    sourceUri: string;
    claimKey: string;
    content: string;
    quote: string;
  },
  signer?: PrincipalKeypair,
): Promise<ContestedClaim> {
  const evidence = await client.record(
    { scopeId, content: side.evidence, sourceUri: side.sourceUri },
    signer,
  );
  const belief = await client.assert(
    {
      scopeId,
      kind: "fact",
      claimKey: side.claimKey,
      content: side.content,
      derivedFrom: [evidence.id],
      quotes: [side.quote],
    },
    signer,
  );
  return { evidenceId: evidence.id, beliefId: belief.id };
}

async function seedContestedHeadcount(
  client: LocalCortexClient,
  scopeId: string,
  setClock?: (at: number) => void,
) {
  const bob = generateKeypair("agent:wave32-sdk-bob", "agent");
  const dan = generateKeypair("agent:wave32-sdk-dan", "agent");
  client.registerPrincipal(bob);
  client.registerPrincipal(dan);
  const sideA = await seedSide(
    client,
    scopeId,
    {
      evidence: "Acme's headcount reached 42 employees in January 2026.",
      sourceUri: "https://hr.example.com/january",
      claimKey: "acme#headcount",
      content: "Acme has 42 employees.",
      quote: "42 employees",
    },
    bob,
  );
  setClock?.(NOW + 1_000);
  const sideB = await seedSide(
    client,
    scopeId,
    {
      evidence: "Acme's headcount reached 57 employees by February 2026.",
      sourceUri: "https://hr.example.com/february",
      claimKey: "acme#headcount",
      content: "Acme has 57 employees.",
      quote: "57 employees",
    },
    dan,
  );
  return { bob, dan, sideA, sideB };
}

describe("LocalCortexClient — conflicts", () => {
  test("listConflicts surfaces both contested sides with provenance", async () => {
    let clock = NOW;
    const client = newLocal(() => clock);
    const scope = await teamScope(client, "wave32 sdk conflicts");
    const { sideA, sideB } = await seedContestedHeadcount(client, scope.id, (at) => {
      clock = at;
    });

    const groups = await client.listConflicts();
    expect(groups).toHaveLength(0); // the default private scope holds no dispute

    const scoped = await client.listConflicts(scope.id);
    expect(scoped).toHaveLength(1);
    const group = scoped[0]!;
    expect(group.scopeId).toBe(scope.id);
    expect(group.claimKey).toBe("acme#headcount");
    expect(group.candidates.map((candidate) => candidate.beliefId)).toEqual([
      sideA.beliefId,
      sideB.beliefId,
    ]);
    expect(group.candidates[0]?.standing).toBe("contested");
    expect(group.candidates[0]?.derivedFrom).toEqual([sideA.evidenceId]);
    expect(group.candidates[0]?.quotes).toEqual([
      { evidenceId: sideA.evidenceId, quote: "42 employees" },
    ]);
    expect(group.detectedAt).toBe(NOW + 1_000);

    // Explicit scope argument, and an unknown scope fails loud.
    expect(await client.listConflicts(scope.id)).toEqual(scoped);
    await expect(client.listConflicts("scope:missing")).rejects.toThrow(CortexError);
  });

  test("resolveConflict accept_winner retracts the loser and promotes the winner", async () => {
    const client = newLocal(() => NOW);
    const scope = await teamScope(client, "wave32 sdk conflicts accept");
    const { sideA, sideB } = await seedContestedHeadcount(client, scope.id);
    const curator = generateKeypair("human:wave32-sdk-curator", "human");
    client.registerPrincipal(curator);

    const result = await client.resolveConflict(
      {
        scopeId: scope.id,
        claimKey: "acme#headcount",
        action: "accept_winner",
        winnerBeliefId: sideB.beliefId,
        reason: "February payroll export is authoritative.",
      },
      curator,
    );

    expect(result).toEqual({
      scopeId: scope.id,
      claimKey: "acme#headcount",
      action: "accept_winner",
      winnerBeliefId: sideB.beliefId,
      retractedBeliefIds: [sideA.beliefId],
      approvedBeliefId: sideB.beliefId,
    });
    expect(client.engine.getBelief(sideA.beliefId)?.standing).toBe("retracted");
    expect(client.engine.getBelief(sideB.beliefId)?.standing).toBe("accepted");
    expect(await client.listConflicts(scope.id)).toEqual([]);
    expect((await client.verifyAudit()).ok).toBe(true);
  });

  test("resolveConflict retract_both withdraws every side", async () => {
    const client = newLocal(() => NOW);
    const scope = await teamScope(client, "wave32 sdk conflicts retract");
    const { sideA, sideB } = await seedContestedHeadcount(client, scope.id);
    const curator = generateKeypair("human:wave32-sdk-curator-two", "human");
    client.registerPrincipal(curator);

    const result = await client.resolveConflict(
      {
        scopeId: scope.id,
        claimKey: "acme#headcount",
        action: "retract_both",
        reason: "Neither source can be verified.",
      },
      curator,
    );

    expect(result.action).toBe("retract_both");
    expect(result.retractedBeliefIds.sort()).toEqual([sideA.beliefId, sideB.beliefId].sort());
    expect(result.winnerBeliefId).toBeUndefined();
    expect(result.approvedBeliefId).toBeUndefined();
    expect(await client.listConflicts(scope.id)).toEqual([]);
  });

  test("resolveConflict refuses a bare token before any write", async () => {
    const client = newLocal(() => NOW);
    const scope = await teamScope(client, "wave32 sdk conflicts token");
    const { sideA, sideB } = await seedContestedHeadcount(client, scope.id);
    const curator = generateKeypair("human:wave32-sdk-curator-three", "human");
    client.registerPrincipal(curator);

    let thrown: unknown;
    try {
      await client.resolveConflict(
        {
          claimKey: "acme#headcount",
          action: "accept_winner",
          winnerBeliefId: sideA.beliefId,
          reason: "January export is authoritative.",
        },
        "curator-token",
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CortexError);
    expect((thrown as CortexError).code).toBe("approval.requires_curator_signer");

    // Nothing was mutated by the refused call.
    expect(client.engine.getBelief(sideA.beliefId)?.standing).toBe("contested");

    // Omitted scopeId falls back to `scope:private`, so resolve in the real scope.
    const result = await client.resolveConflict(
      {
        scopeId: scope.id,
        claimKey: "acme#headcount",
        action: "accept_winner",
        winnerBeliefId: sideA.beliefId,
        reason: "January export is authoritative.",
      },
      curator,
    );
    expect(result.scopeId).toBe(scope.id);
    expect(client.engine.getBelief(sideB.beliefId)?.standing).toBe("retracted");
  });
});

// ---------------------------------------------------------------------------
// Local: entity timeline
// ---------------------------------------------------------------------------

describe("LocalCortexClient — entityTimeline", () => {
  test("returns chronological evidence and belief events with bi-temporal fields", async () => {
    const client = newLocal(() => NOW);
    const scope = await teamScope(client, "wave32 sdk timeline");
    const evidence = await client.record({
      scopeId: scope.id,
      content: "Acme Corp hired a new CTO in March 2026.",
      sourceUri: "https://wiki.example.com/acme-cto",
    });
    const belief = await client.assert({
      scopeId: scope.id,
      kind: "fact",
      claimKey: "acme corp#cto",
      content: "Acme Corp's CTO is Dana.",
      derivedFrom: [evidence.id],
      entities: [{ name: "Acme Corp", kind: "organization" }],
      quotes: ["new CTO"],
      validAt: NOW - 1_000,
    });

    // The enrichment store is what links evidence *mentions* to an entity; a
    // belief's own `entities` only link the belief.
    client.engine.enrichmentStore.upsertEnrichedEntity({
      scopeId: scope.id,
      name: "Acme Corp",
      kind: "organization",
      evidenceIds: [evidence.id],
      modelId: "wave32-sdk-test",
    });

    const timeline = await client.entityTimeline("Acme Corp", { scopeId: scope.id });
    expect(timeline.scopeId).toBe(scope.id);
    expect(timeline.entity.name).toBe("Acme Corp");
    expect(timeline.entity.normalizedName).toBe("acme corp");
    expect(timeline.entity.kind).toBe("organization");
    expect(timeline.events.length).toBeGreaterThan(0);

    // Resolvable by entity id too.
    const byId = await client.entityTimeline(timeline.entity.id, { scopeId: scope.id });
    expect(byId.entity.id).toBe(timeline.entity.id);
    expect(byId.events).toEqual(timeline.events);

    const beliefEvent = timeline.events.find((event) => event.id === belief.id);
    expect(beliefEvent?.kind).toBe("belief");
    expect(beliefEvent?.validAt).toBe(NOW - 1_000);
    expect(beliefEvent?.recordedAt).toBe(NOW);
    expect(beliefEvent?.title).toBe("acme corp#cto");
    expect(beliefEvent?.standing).toBeString();

    const evidenceEvent = timeline.events.find((event) => event.id === evidence.id);
    expect(evidenceEvent?.kind).toBe("evidence");
    expect(evidenceEvent?.sourceUri).toBe("https://wiki.example.com/acme-cto");

    // Ascending timestamps, deterministically ordered.
    const timestamps = timeline.events.map((event) => event.timestamp);
    expect([...timestamps].sort((a, b) => a - b)).toEqual(timestamps);
    expect(await client.entityTimeline("Acme Corp", { scopeId: scope.id })).toEqual(timeline);
  });

  test("includeRetracted and limit are honoured", async () => {
    const client = newLocal(() => NOW);
    const scope = await teamScope(client, "wave32 sdk timeline flags");
    const evidence = await client.record({
      scopeId: scope.id,
      content: "Acme Corp hired a new CTO in March 2026.",
      sourceUri: "https://wiki.example.com/acme-cto",
    });
    const belief = await client.assert({
      scopeId: scope.id,
      kind: "fact",
      claimKey: "acme corp#cto",
      content: "Acme Corp's CTO is Dana.",
      derivedFrom: [evidence.id],
      entities: ["Acme Corp"],
      quotes: ["new CTO"],
    });
    await client.forget({ scopeId: scope.id, beliefId: belief.id, reason: "superseded by an update" });
    expect(client.engine.getBelief(belief.id)?.standing).toBe("retracted");

    const active = await client.entityTimeline("Acme Corp", { scopeId: scope.id });
    expect(active.events.some((event) => event.id === belief.id)).toBe(false);

    const history = await client.entityTimeline("Acme Corp", {
      scopeId: scope.id,
      includeRetracted: true,
    });
    const retracted = history.events.find((event) => event.id === belief.id);
    expect(retracted?.kind).toBe("belief");
    expect(retracted?.standing).toBe("retracted");
    expect(retracted?.expiredAt).toBe(NOW);

    const capped = await client.entityTimeline("Acme Corp", { scopeId: scope.id, limit: 0 });
    expect(capped.events).toEqual([]);
    expect(capped.entity.name).toBe("Acme Corp");
  });

  test("an unknown entity or scope fails loud", async () => {
    const client = newLocal();
    await teamScope(client, "wave32 sdk timeline missing");
    await expect(client.entityTimeline("Nobody Ltd")).rejects.toThrow(CortexError);
    await expect(
      client.entityTimeline("Acme Corp", { scopeId: "scope:missing" }),
    ).rejects.toThrow(CortexError);
  });
});

// ---------------------------------------------------------------------------
// Local: TTL prune
// ---------------------------------------------------------------------------

describe("LocalCortexClient — pruneExpired", () => {
  test("a dry run reports the expired set without mutating anything", async () => {
    const client = newLocal(() => NOW);
    const scope = await teamScope(client, "wave32 sdk prune dry");
    const expired = await client.record({
      scopeId: scope.id,
      content: "Temporary standup note that must not survive.",
      metadata: { ttlMs: 1_000 },
    });
    const pinned = await client.record({
      scopeId: scope.id,
      content: "Pinned office address.",
      metadata: { ttlMs: 1_000, pin: true },
    });
    const immortal = await client.record({
      scopeId: scope.id,
      content: "No declared lifetime at all.",
    });

    const report = await client.pruneExpired({ now: NOW + 10_000, dryRun: true });
    expect(report.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(report.dryRun).toBe(true);

    const scoped = await client.pruneExpired({ scopeId: scope.id, now: NOW + 10_000, dryRun: true });
    expect(scoped.scopeId).toBe(scope.id);
    expect(scoped.now).toBe(NOW + 10_000);
    expect(scoped.dryRun).toBe(true);
    expect(scoped.expiredEvidenceIds).toEqual([expired.id]);
    expect(scoped.pinnedSkipped).toBe(1);
    expect(scoped.prunedEvidenceCount).toBe(0);
    expect(scoped.prunedBeliefCount).toBe(0);

    // Nothing moved in a dry run.
    expect(client.engine.getEvidence(expired.id)?.status).toBe("active");
    expect(client.engine.getEvidence(pinned.id)?.status).toBe("active");
    expect(client.engine.getEvidence(immortal.id)?.status).toBe("active");
  });

  test("a real sweep expires only the declared-lifetime records", async () => {
    const client = newLocal(() => NOW);
    const scope = await teamScope(client, "wave32 sdk prune real");
    const expired = await client.record({
      scopeId: scope.id,
      content: "Temporary standup note that must not survive.",
      metadata: { ttlMs: 1_000 },
    });
    const survivor = await client.record({
      scopeId: scope.id,
      content: "Permanent onboarding runbook.",
    });

    const report = await client.pruneExpired({ scopeId: scope.id, now: NOW + 10_000, limit: 10 });
    expect(report.prunedEvidenceCount).toBe(1);
    expect(report.expiredEvidenceIds).toEqual([expired.id]);

    expect(client.engine.getEvidence(expired.id)?.status).toBe("retracted");
    expect(client.engine.getEvidence(survivor.id)?.status).toBe("active");
    expect(report.expiredBeliefIds).toEqual([]);
    // Audited expiry, not a tombstone: the value may be re-ingested.
    expect(
      client.engine.writeGateway
        .listTombstones(scope.id)
        .some((tombstone) => tombstone.targetId === expired.id),
    ).toBe(false);
  });

  test("hardForget retracts through forget() and writes a tombstone", async () => {
    const client = newLocal(() => NOW);
    const scope = await teamScope(client, "wave32 sdk prune hard");
    const expired = await client.record({
      scopeId: scope.id,
      content: "Ephemeral task payload.",
      metadata: { ttlMs: 1_000 },
    });

    const report = await client.pruneExpired({
      scopeId: scope.id,
      now: NOW + 10_000,
      hardForget: true,
    });
    expect(report.expiredEvidenceIds).toEqual([expired.id]);
    expect(report.prunedEvidenceCount).toBe(1);

    expect(client.engine.getEvidence(expired.id)?.status).toBe("retracted");
    const tombstones = client.engine.writeGateway.listTombstones(scope.id);
    expect(tombstones.some((tombstone) => tombstone.targetId === expired.id)).toBe(true);
  });

  test("an unknown scope throws instead of reporting an all-zero sweep", async () => {
    const client = newLocal(() => NOW);
    await expect(client.pruneExpired({ scopeId: "scope:missing" })).rejects.toThrow(CortexError);
  });
});
