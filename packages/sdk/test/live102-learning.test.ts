/**
 * Spec 28 SDK learning controls — HTTP wire contract and local Core parity.
 *
 * Exercises the public learning bindings on CortexHttpClient against a
 * deterministic fetch stub (preview/apply bodies, compare-and-set conflicts,
 * legacy unsupported mappings, append/promote canonical bodies and payload
 * parsing) and on createLocalCortex against real Core admission, continuity
 * grant, staging and idempotent promotion.
 */
import { describe, expect, test } from "bun:test";

import {
  CortexError,
  CortexHttpClient,
  CortexHttpError,
  createLocalCortex,
  type HttpFetch,
  type LearningBatch,
  type LearningProfile,
  type LearningPromotionInput,
  type LocalCortexClient,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12, 0, 0);
const SCOPE = "scope:live102-learning";
const SESSION = "session:live102-learning";
const PROFILE: LearningProfile = {
  purposes: ["stage", "promote"],
  ttlMs: 60_000,
  privacy: "minimize",
};
const BATCH: LearningBatch = {
  scopeId: SCOPE,
  sessionId: SESSION,
  consent: true,
  events: [
    {
      eventId: "evt-live102-1",
      sequence: 1,
      role: "user",
      content: "Route ordinary parcels through the Blue depot.",
      timestamp: T0,
      final: true,
    },
  ],
};
const PROMOTION: LearningPromotionInput = {
  scopeId: SCOPE,
  sessionId: SESSION,
  eventId: "evt-live102-1",
  revision: "rev-live102-event-1",
  consent: true,
};

interface CapturedCall {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubFetch(
  respond: (call: CapturedCall) => Response | Promise<Response>,
): { fetch: HttpFetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const fetchImpl: HttpFetch = async (input, init) => {
    const method = String(init?.method ?? "GET").toUpperCase();
    const path = new URL(String(input)).pathname;
    let body: Record<string, unknown> = {};
    if (typeof init?.body === "string" && init.body.length > 0) {
      body = JSON.parse(init.body) as Record<string, unknown>;
    }
    const call = { method, path, body };
    calls.push(call);
    return respond(call);
  };
  return { fetch: fetchImpl, calls };
}

function httpClient(fetchImpl: HttpFetch): CortexHttpClient {
  return new CortexHttpClient({
    baseUrl: "http://cortex-learning.test",
    apiKey: "learning-key",
    fetch: fetchImpl,
    maxRetries: 0,
    timeoutMs: 1_000,
  });
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

function expectLearningCode(error: unknown, code: string): CortexError {
  expect(error).toBeInstanceOf(CortexError);
  const learningError = error as CortexError;
  expect(learningError.code).toBe(code);
  return learningError;
}

describe("live102 TS SDK learning HTTP bindings", () => {
  test("configureLearning sends canonical preview/apply bodies, parses results and preserves 409 conflict", async () => {
    let mode: "preview" | "apply" | "conflict" = "preview";
    const stub = stubFetch((call) => {
      expect(call.method).toBe("PATCH");
      expect(call.path).toBe(`/v1/scopes/${encodeURIComponent(SCOPE)}`);
      if (mode === "conflict") {
        return jsonResponse(409, {
          success: false,
          code: "scope.revision_conflict",
          error: "scope.revision_conflict",
        });
      }
      const revision = mode === "preview" ? "rev-live102-preview" : "rev-live102-applied";
      const dryRun = mode === "preview";
      return jsonResponse(200, {
        success: true,
        scope: { id: SCOPE, name: "live102 learning", kind: "private" },
        learning: { profile: PROFILE, revision, changed: true, dryRun },
        profile: PROFILE,
        revision,
        changed: true,
        dry_run: dryRun,
      });
    });
    const client = httpClient(stub.fetch);

    const preview = await client.configureLearning(SCOPE, PROFILE, { dryRun: true });
    expect(preview).toMatchObject({
      profile: PROFILE,
      revision: "rev-live102-preview",
      changed: true,
      dryRun: true,
      scope: { id: SCOPE, name: "live102 learning", kind: "private" },
    });
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]?.body).toEqual({
      learning_profile: PROFILE,
      dry_run: true,
    });
    expect("expected_revision" in (stub.calls[0]?.body ?? {})).toBe(false);

    mode = "apply";
    const applied = await client.configureLearning(SCOPE, PROFILE, {
      expectedRevision: "rev-live102-preview",
    });
    expect(applied).toMatchObject({
      profile: PROFILE,
      revision: "rev-live102-applied",
      changed: true,
      dryRun: false,
      scope: { id: SCOPE },
    });
    expect(stub.calls[1]?.body).toEqual({
      learning_profile: PROFILE,
      expected_revision: "rev-live102-preview",
    });

    mode = "conflict";
    const conflict = await caught(
      client.configureLearning(
        SCOPE,
        { ...PROFILE, ttlMs: 120_000 },
        { expectedRevision: "rev-stale-conflict" },
      ),
    );
    expect(conflict).toBeInstanceOf(CortexHttpError);
    expect((conflict as CortexHttpError).status).toBe(409);
    expect((conflict as CortexHttpError).code).toBe("scope.revision_conflict");
    expect(stub.calls[2]?.body).toEqual({
      learning_profile: { ...PROFILE, ttlMs: 120_000 },
      expected_revision: "rev-stale-conflict",
    });
  });

  test("configureLearning maps legacy statuses and malformed payloads to typed learning errors", async () => {
    const legacyCases: Array<[number, Record<string, unknown>]> = [
      [404, { success: false, code: "not_found" }],
      [405, { success: false, code: "method_not_allowed" }],
      [501, { success: false, code: "not_implemented" }],
      [400, { success: false, code: "invalid_request", error: "learning_profile is unknown" }],
    ];
    for (const [status, body] of legacyCases) {
      const stub = stubFetch(() => jsonResponse(status, body));
      const client = httpClient(stub.fetch);
      const error = await caught(client.configureLearning(SCOPE, PROFILE, { dryRun: true }));
      expectLearningCode(error, "learning.unsupported");
    }

    const malformedStub = stubFetch(() =>
      jsonResponse(200, { success: true, scope: { id: SCOPE } }),
    );
    const malformed = await caught(
      httpClient(malformedStub.fetch).configureLearning(SCOPE, PROFILE, { dryRun: true }),
    );
    const malformedError = malformed as CortexError;
    expect(malformedError).toBeInstanceOf(CortexError);
    expect(["learning.unsupported", "learning.invalid_response"]).toContain(
      malformedError.code,
    );
  });

  test("appendLearningEvents and promoteLearningEvent send canonical bodies and parse top-level or nested payloads", async () => {
    const expectedBatchBody = {
      scopeId: SCOPE,
      sessionId: SESSION,
      consent: true,
      purpose: "stage",
      events: BATCH.events,
    };
    const nestedBatch: LearningBatch = {
      ...BATCH,
      events: [{ ...BATCH.events[0]!, eventId: "evt-live102-2", sequence: 2 }],
    };
    const expectedNestedBatchBody = {
      ...expectedBatchBody,
      events: nestedBatch.events,
    };
    const expectedPromoteBody = {
      scopeId: SCOPE,
      sessionId: SESSION,
      eventId: PROMOTION.eventId,
      revision: PROMOTION.revision,
      consent: true,
    };
    let appendTopLevel = true;
    let promoteTopLevel = true;
    const stub = stubFetch((call) => {
      if (call.method === "POST" && call.path === "/v1/continuity/events") {
        expect(call.body).toEqual(
          appendTopLevel ? expectedBatchBody : expectedNestedBatchBody,
        );
        if (appendTopLevel) {
          return jsonResponse(200, {
            success: true,
            cursor: 1,
            receipts: [{ eventId: "evt-live102-1", status: "staged", revision: "rev-1" }],
          });
        }
        return jsonResponse(200, {
          success: true,
          result: {
            cursor: 2,
            receipts: [{ eventId: "evt-live102-2", status: "duplicate", revision: "rev-2" }],
          },
        });
      }
      if (call.method === "POST" && call.path === "/v1/continuity/promote") {
        expect(call.body).toEqual(expectedPromoteBody);
        if (promoteTopLevel) {
          return jsonResponse(200, {
            success: true,
            evidenceId: "ev_live102_promoted",
            workOrderId: "wo_live102_promoted",
            duplicate: false,
          });
        }
        return jsonResponse(200, {
          success: true,
          result: {
            evidenceId: "ev_live102_promoted_nested",
            workOrderId: "wo_live102_promoted_nested",
            duplicate: true,
          },
        });
      }
      return jsonResponse(404, { success: false, code: "not_found" });
    });
    const client = httpClient(stub.fetch);

    const appended = await client.appendLearningEvents(BATCH);
    expect(appended).toEqual({
      cursor: 1,
      receipts: [{ eventId: "evt-live102-1", status: "staged", revision: "rev-1" }],
    });
    expect(stub.calls[0]?.method).toBe("POST");
    expect(stub.calls[0]?.path).toBe("/v1/continuity/events");

    appendTopLevel = false;
    const nestedAppend = await client.appendLearningEvents(nestedBatch);
    expect(nestedAppend).toEqual({
      cursor: 2,
      receipts: [{ eventId: "evt-live102-2", status: "duplicate", revision: "rev-2" }],
    });

    const promoted = await client.promoteLearningEvent(PROMOTION);
    expect(promoted).toEqual({
      evidenceId: "ev_live102_promoted",
      workOrderId: "wo_live102_promoted",
      duplicate: false,
    });
    expect(stub.calls[2]?.method).toBe("POST");
    expect(stub.calls[2]?.path).toBe("/v1/continuity/promote");

    promoteTopLevel = false;
    const nestedPromoted = await client.promoteLearningEvent(PROMOTION);
    expect(nestedPromoted).toEqual({
      evidenceId: "ev_live102_promoted_nested",
      workOrderId: "wo_live102_promoted_nested",
      duplicate: true,
    });
  });

  test("append/promote map legacy 404s and malformed payloads to typed learning errors", async () => {
    const notFoundStub = stubFetch(() =>
      jsonResponse(404, { success: false, code: "not_found" }),
    );
    const notFoundClient = httpClient(notFoundStub.fetch);
    expectLearningCode(
      await caught(notFoundClient.appendLearningEvents(BATCH)),
      "learning.unsupported",
    );
    expectLearningCode(
      await caught(notFoundClient.promoteLearningEvent(PROMOTION)),
      "learning.unsupported",
    );

    const malformedReceiptsStub = stubFetch(() =>
      jsonResponse(200, {
        success: true,
        cursor: 1,
        receipts: [{ eventId: "evt-live102-1" }],
      }),
    );
    expectLearningCode(
      await caught(httpClient(malformedReceiptsStub.fetch).appendLearningEvents(BATCH)),
      "learning.invalid_response",
    );

    const malformedPromoteStub = stubFetch(() =>
      jsonResponse(200, { success: true, evidenceId: "ev_1" }),
    );
    expectLearningCode(
      await caught(
        httpClient(malformedPromoteStub.fetch).promoteLearningEvent(PROMOTION),
      ),
      "learning.unsupported",
    );
  });
});

describe("live102 TS SDK learning local bindings", () => {
  test("preview/apply/idempotent reapply/stale conflict, then stage and promote idempotently", async () => {
    const local: LocalCortexClient = createLocalCortex({
      dbPath: ":memory:",
      identityPath: false,
      principalId: "human:live102-learning",
      principalKind: "human",
      now: () => T0,
    });
    try {
      await local.createScope({ id: SCOPE, name: "live102 learning", kind: "private" });
      const baselineAudit = local.engine.listAuditEntries(SCOPE).length;
      const baselineScope = JSON.stringify(local.engine.getScope(SCOPE));

      const preview = await local.configureLearning(SCOPE, PROFILE, { dryRun: true });
      expect(preview).toMatchObject({
        profile: PROFILE,
        changed: true,
        dryRun: true,
      });
      expect(typeof preview.revision).toBe("string");
      expect(JSON.stringify(local.engine.getScope(SCOPE))).toBe(baselineScope);
      expect(local.engine.listAuditEntries(SCOPE).length).toBe(baselineAudit);

      const applied = await local.configureLearning(SCOPE, PROFILE);
      expect(applied).toMatchObject({
        profile: PROFILE,
        changed: true,
        dryRun: false,
      });
      expect(local.engine.getScope(SCOPE)?.learningProfile).toEqual(PROFILE);
      const appliedAudit = local.engine.listAuditEntries(SCOPE).length;
      expect(appliedAudit).toBeGreaterThan(baselineAudit);
      const appliedScope = JSON.stringify(local.engine.getScope(SCOPE));

      const reapplied = await local.configureLearning(SCOPE, PROFILE);
      expect(reapplied).toEqual({
        profile: PROFILE,
        revision: applied.revision,
        changed: false,
        dryRun: false,
        scope: local.engine.getScope(SCOPE),
      });
      expect(local.engine.listAuditEntries(SCOPE).length).toBe(appliedAudit);
      expect(JSON.stringify(local.engine.getScope(SCOPE))).toBe(appliedScope);

      const stale = await caught(
        local.configureLearning(
          SCOPE,
          { ...PROFILE, ttlMs: 120_000 },
          { expectedRevision: "rev-stale-conflict" },
        ),
      );
      expectLearningCode(stale, "scope.revision_conflict");
      expect(local.engine.listAuditEntries(SCOPE).length).toBe(appliedAudit);
      expect(JSON.stringify(local.engine.getScope(SCOPE))).toBe(appliedScope);

      local.grantContinuity(SCOPE, local.identity.principalId);
      const staged = await local.appendLearningEvents(BATCH);
      expect(staged.cursor).toBe(1);
      expect(staged.receipts).toHaveLength(1);
      expect(staged.receipts[0]).toMatchObject({
        eventId: BATCH.events[0]!.eventId,
        status: "staged",
      });
      const revision = staged.receipts[0]?.revision;
      expect(typeof revision).toBe("string");
      expect(revision).not.toBe("");

      const promotion: LearningPromotionInput = {
        ...PROMOTION,
        revision: revision as string,
      };
      const promoted = await local.promoteLearningEvent(promotion);
      expect(promoted.duplicate).toBe(false);
      expect(typeof promoted.evidenceId).toBe("string");
      expect(promoted.evidenceId.length).toBeGreaterThan(0);
      expect(typeof promoted.workOrderId).toBe("string");
      expect(promoted.workOrderId.length).toBeGreaterThan(0);

      const replay = await local.promoteLearningEvent(promotion);
      expect(replay).toEqual({
        evidenceId: promoted.evidenceId,
        workOrderId: promoted.workOrderId,
        duplicate: true,
      });
    } finally {
      local.close();
    }
  });
});
