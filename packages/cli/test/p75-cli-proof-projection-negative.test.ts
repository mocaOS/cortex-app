/**
 * Independent negative/failure controls for the Wave 75 CLI/REST recall
 * proof projection.
 *
 * Focus: a transport failure must never be flattened into an empty-scope
 * answer, and credential/scope-grant failures must surface as auth_denied
 * rather than a connected or empty view.
 *
 * Imports only the frozen contract symbols from the projection module.
 */

import { describe, expect, test } from "bun:test";

import {
  P75_CLI_PROOF_SCHEMA,
  classifyCliRecallOutcome,
  type CliReachabilityStatus,
  type CliRecallOutcomeView,
} from "../src/p75-cli-proof-projection.ts";

const ALL_REACHABILITY: readonly CliReachabilityStatus[] = [
  "connected",
  "daemon_unreachable",
  "auth_denied",
  "empty_scope",
];

const ALL_RECALL_STATUS: readonly CliRecallOutcomeView["recallStatus"][] = [
  "ok",
  "nothing_known",
  "partial",
  "error",
];

/** Shape emitted by the daemon for an authorized scope set with no data. */
function emptyScopeResponse(): Record<string, unknown> {
  return {
    success: true,
    scope: "*",
    status: "nothing_known",
    items: [],
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    abstentionReason: "scope_empty",
    scopesQueried: [],
    scopeFacets: [],
    stats: {
      scopeId: "*",
      query: "anything",
      k: 8,
      fts: { candidates: 0, bestScore: 0 },
      vector: { candidates: 0, bestScore: 0 },
      ppr: { candidates: 0, bestScore: 0 },
      fusedCandidates: 0,
      returned: 0,
      abstained: true,
      elapsedMs: 0,
      scopesQueried: [],
    },
  };
}

function assertViewShape(view: CliRecallOutcomeView): void {
  const schema: typeof P75_CLI_PROOF_SCHEMA = view.schema;
  expect(schema).toBe(P75_CLI_PROOF_SCHEMA);
  expect(view.schema).toBe("cortex/p75-cli-proof@1");
  expect(ALL_REACHABILITY).toContain(view.reachability);
  expect(ALL_RECALL_STATUS).toContain(view.recallStatus);
  expect(Number.isInteger(view.itemCount)).toBe(true);
  expect(view.itemCount).toBeGreaterThanOrEqual(0);
  expect(Number.isInteger(view.verifiedQuoteCount)).toBe(true);
  expect(view.verifiedQuoteCount).toBeGreaterThanOrEqual(0);
  const clarificationOk =
    view.clarificationNeeded === null ||
    (typeof view.clarificationNeeded === "object" &&
      !Array.isArray(view.clarificationNeeded));
  expect(clarificationOk).toBe(true);
  const livingBlocksOk =
    view.livingBlocks === null ||
    (typeof view.livingBlocks === "object" && !Array.isArray(view.livingBlocks));
  expect(livingBlocksOk).toBe(true);
}

function assertErrorRecovery(view: CliRecallOutcomeView): void {
  expect(view.itemCount).toBe(0);
  expect(view.verifiedQuoteCount).toBe(0);
  expect(view.clarificationNeeded).toBeNull();
  expect(view.livingBlocks).toBeNull();
  expect(typeof view.errorCode).toBe("string");
  expect((view.errorCode ?? "").length).toBeGreaterThan(0);
  expect(typeof view.recoveryHint).toBe("string");
  expect((view.recoveryHint ?? "").length).toBeGreaterThan(0);
}

function expectDaemonUnreachable(view: CliRecallOutcomeView): void {
  assertViewShape(view);
  expect(view.reachability).toBe("daemon_unreachable");
  expect(view.reachability).not.toBe("empty_scope");
  expect(view.reachability).not.toBe("connected");
  expect(view.reachability).not.toBe("auth_denied");
  expect(view.recallStatus).toBe("error");
  expect(view.recallStatus).not.toBe("nothing_known");
  expect(view.recallStatus).not.toBe("ok");
  expect(view.recallStatus).not.toBe("partial");
  assertErrorRecovery(view);
}

function expectAuthDenied(view: CliRecallOutcomeView): void {
  assertViewShape(view);
  expect(view.reachability).toBe("auth_denied");
  expect(view.reachability).not.toBe("empty_scope");
  expect(view.reachability).not.toBe("connected");
  expect(view.reachability).not.toBe("daemon_unreachable");
  expect(view.recallStatus).toBe("error");
  expect(view.recallStatus).not.toBe("nothing_known");
  expect(view.recallStatus).not.toBe("ok");
  expect(view.recallStatus).not.toBe("partial");
  assertErrorRecovery(view);
}

describe("p75-cli-proof-projection negative: unreachable daemon vs empty scope", () => {
  test("baseline empty_scope response classifies as empty_scope, not error", () => {
    const view: CliRecallOutcomeView = classifyCliRecallOutcome({
      response: emptyScopeResponse(),
    });

    assertViewShape(view);
    expect(view.reachability).toBe("empty_scope");
    expect(view.reachability).not.toBe("daemon_unreachable");
    expect(view.reachability).not.toBe("auth_denied");
    expect(view.recallStatus).toBe("nothing_known");
    expect(view.recallStatus).not.toBe("error");
    expect(view.itemCount).toBe(0);
    expect(view.verifiedQuoteCount).toBe(0);
    expect(view.clarificationNeeded).toBeNull();
    expect(view.livingBlocks).toBeNull();
  });

  test("ECONNREFUSED error code classifies as daemon_unreachable/error", () => {
    const view = classifyCliRecallOutcome({
      error: {
        code: "ECONNREFUSED",
        message: "connect ECONNREFUSED 127.0.0.1:4310",
      },
    });

    expectDaemonUnreachable(view);
  });

  test("ECONNREFUSED appearing only in the error message is never empty_scope", () => {
    const view = classifyCliRecallOutcome({
      error: {
        message: "connect ECONNREFUSED 127.0.0.1:4310",
      },
    });

    expectDaemonUnreachable(view);
  });

  test("daemon.unreachable error code classifies as daemon_unreachable/error", () => {
    const view = classifyCliRecallOutcome({
      error: {
        code: "daemon.unreachable",
        message: "daemon at http://127.0.0.1:4310 did not answer /v1/recall",
      },
    });

    expectDaemonUnreachable(view);
  });

  test("every transport outage spelling is daemon_unreachable and never empty_scope", () => {
    const errors: Array<{ code?: string; status?: number; message?: string }> = [
      { code: "ECONNREFUSED" },
      { code: "econnrefused" },
      { code: "daemon.unreachable" },
      { code: "ECONNREFUSED", status: 503, message: "socket refused" },
      { message: "ECONNREFUSED" },
    ];

    for (const error of errors) {
      const view = classifyCliRecallOutcome({ error });
      expectDaemonUnreachable(view);
      expect(view.reachability).not.toBe("empty_scope");
      expect(view.recallStatus).not.toBe("nothing_known");
    }
  });

  test("ECONNREFUSED overrides an empty-scope-looking response", () => {
    const view = classifyCliRecallOutcome({
      response: emptyScopeResponse(),
      error: { code: "ECONNREFUSED", message: "connect ECONNREFUSED" },
    });

    expectDaemonUnreachable(view);
  });

  test("daemon.unreachable overrides a populated response without leaking counts", () => {
    const view = classifyCliRecallOutcome({
      response: {
        status: "ok",
        items: [
          {
            id: "ev-1",
            citations: [
              { quote: "verified text", verified_at: "2026-01-01T00:00:00Z" },
            ],
          },
        ],
      },
      error: { code: "daemon.unreachable", message: "daemon did not answer" },
    });

    expectDaemonUnreachable(view);
    expect(view.itemCount).toBe(0);
    expect(view.verifiedQuoteCount).toBe(0);
  });

  test("missing response or error never collapses into empty_scope", () => {
    const inputs: Array<{
      response?: Record<string, unknown> | null;
      error?: { code?: string; status?: number; message?: string } | null;
    }> = [{}, { response: null }, { response: null, error: null }];

    for (const input of inputs) {
      const view = classifyCliRecallOutcome(input);
      expectDaemonUnreachable(view);
    }
  });

  test("explicit null error keeps a genuine empty-scope response as empty_scope", () => {
    const view = classifyCliRecallOutcome({
      response: emptyScopeResponse(),
      error: null,
    });

    assertViewShape(view);
    expect(view.reachability).toBe("empty_scope");
    expect(view.reachability).not.toBe("daemon_unreachable");
    expect(view.recallStatus).toBe("nothing_known");
    expect(view.recallStatus).not.toBe("error");
  });
});

describe("p75-cli-proof-projection negative: auth denial classification", () => {
  test("HTTP 403 scope_forbidden classifies as auth_denied/error", () => {
    const view = classifyCliRecallOutcome({
      error: {
        status: 403,
        code: "scope_forbidden",
        message: "key scopes do not include scope-restricted",
      },
    });

    expectAuthDenied(view);
  });

  test("HTTP 401 unauthorized classifies as auth_denied/error", () => {
    const view = classifyCliRecallOutcome({
      error: {
        status: 401,
        code: "unauthorized",
        message: "missing X-API-Key",
      },
    });

    expectAuthDenied(view);
  });

  test("auth error codes classify as auth_denied even without an HTTP status", () => {
    for (const code of ["scope_forbidden", "unauthorized"]) {
      const view = classifyCliRecallOutcome({ error: { code } });
      expectAuthDenied(view);
      expect(view.reachability).not.toBe("daemon_unreachable");
    }
  });

  test("HTTP 401 and 403 statuses classify as auth_denied even without a code", () => {
    for (const status of [401, 403]) {
      const view = classifyCliRecallOutcome({ error: { status } });
      expectAuthDenied(view);
      expect(view.reachability).not.toBe("daemon_unreachable");
    }
  });

  test("scope_forbidden overrides an empty-scope response and never becomes empty_scope", () => {
    const view = classifyCliRecallOutcome({
      response: emptyScopeResponse(),
      error: {
        status: 403,
        code: "scope_forbidden",
        message: "scope is forbidden",
      },
    });

    expectAuthDenied(view);
    expect(view.reachability).not.toBe("empty_scope");
    expect(view.recallStatus).not.toBe("nothing_known");
  });

  test("unauthorized overrides a populated response without leaking counts", () => {
    const view = classifyCliRecallOutcome({
      response: {
        status: "ok",
        items: [
          {
            id: "ev-1",
            citations: [
              { quote: "verified text", verifiedAt: "2026-01-02T00:00:00Z" },
            ],
          },
          { id: "ev-2" },
        ],
      },
      error: { status: 401, code: "unauthorized", message: "invalid API key" },
    });

    expectAuthDenied(view);
    expect(view.itemCount).toBe(0);
    expect(view.verifiedQuoteCount).toBe(0);
  });
});
