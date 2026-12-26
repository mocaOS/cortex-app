import { describe, expect, test } from "bun:test";

import {
  P75_CLI_PROOF_SCHEMA,
  classifyCliRecallOutcome,
  type CliRecallOutcomeView,
  type CliReachabilityStatus,
} from "../src/p75-cli-proof-projection.ts";

describe("classifyCliRecallOutcome error handling", () => {
  test("classifies HTTP 401 and 403 as auth_denied", () => {
    for (const status of [401, 403]) {
      const view = classifyCliRecallOutcome({ error: { status } });
      expect(view.schema).toBe(P75_CLI_PROOF_SCHEMA);
      expect(view.reachability).toBe("auth_denied");
      expect(view.recallStatus).toBe("error");
      expect(view.errorCode).toBeDefined();
      expect(view.recoveryHint).toBeDefined();
      expect(view.itemCount).toBe(0);
      expect(view.verifiedQuoteCount).toBe(0);
      expect(view.clarificationNeeded).toBeNull();
      expect(view.livingBlocks).toBeNull();
    }
  });

  test("classifies auth error codes as auth_denied", () => {
    for (const code of ["scope_forbidden", "unauthorized", "insufficient_role"]) {
      const view = classifyCliRecallOutcome({ error: { code } });
      expect(view.reachability).toBe("auth_denied");
      expect(view.recallStatus).toBe("error");
      expect(view.errorCode).toBe(code);
    }
  });

  test("classifies network and connection errors as daemon_unreachable", () => {
    for (const code of [
      "ECONNREFUSED",
      "daemon.unreachable",
      "ENOTFOUND",
      "ETIMEDOUT",
    ]) {
      const view = classifyCliRecallOutcome({ error: { code } });
      expect(view.reachability).toBe("daemon_unreachable");
      expect(view.recallStatus).toBe("error");
      expect(view.reachability).not.toBe("empty_scope");
      expect(view.errorCode).toBeDefined();
      expect(view.recoveryHint).toBeDefined();
    }
  });

  test("never reports empty_scope when response is missing", () => {
    const cases = [
      classifyCliRecallOutcome({}),
      classifyCliRecallOutcome({ response: null }),
      classifyCliRecallOutcome({ response: null, error: null }),
      classifyCliRecallOutcome({ error: { code: "UNKNOWN_TRANSPORT" } }),
    ];
    for (const view of cases) {
      expect(view.reachability).toBe("daemon_unreachable");
      expect(view.recallStatus).toBe("error");
      expect(view.reachability).not.toBe("empty_scope");
    }
  });

  test("error takes precedence over a response payload", () => {
    const view = classifyCliRecallOutcome({
      response: { status: "ok", items: [{ id: "i1" }] },
      error: { code: "daemon.unreachable" },
    });
    expect(view.reachability).toBe("daemon_unreachable");
    expect(view.recallStatus).toBe("error");
    expect(view.itemCount).toBe(0);
  });
});

describe("classifyCliRecallOutcome response projection", () => {
  test("empty items project as empty_scope/nothing_known", () => {
    const view: CliRecallOutcomeView = classifyCliRecallOutcome({
      response: { status: "ok", items: [] },
    });
    expect(view.reachability).toBe("empty_scope");
    expect(view.recallStatus).toBe("nothing_known");
    expect(view.itemCount).toBe(0);
    expect(view.verifiedQuoteCount).toBe(0);
    expect(view.clarificationNeeded).toBeNull();
    expect(view.livingBlocks).toBeNull();
  });

  test("status nothing_known keeps partial-support items on a connected target", () => {
    const view = classifyCliRecallOutcome({
      response: { status: "nothing_known", items: [{ id: "i1" }] },
    });
    expect(view.reachability).toBe("connected");
    expect(view.recallStatus).toBe("nothing_known");
    expect(view.itemCount).toBe(1);
  });

  test("connected response counts only evidence-backed verified citations", () => {
    const view = classifyCliRecallOutcome({
      response: {
        status: "ok",
        items: [
          {
            id: "a",
            citations: [
              { evidenceId: "ev1", quote: "verified snake", verified_at: "2026-01-01T00:00:00Z" },
              { evidence_id: "ev2", quote: "verified camel", verifiedAt: "2026-01-02T00:00:00Z" },
              { evidenceId: "ev3", quote: "unverified", verified_at: null },
              { evidenceId: "ev4", quote: "", verified_at: "2026-01-01T00:00:00Z" },
              { evidenceId: "ev5", quote: "   ", verified_at: "2026-01-01T00:00:00Z" },
              { evidenceId: "ev6", verified_at: "2026-01-01T00:00:00Z" },
              { evidence_id: "ev7", quote: "verified epoch", verified_at: 1_700_000_000 },
              {
                evidence_id: "ev8",
                quote: "withdrawn quote",
                verifiedAt: "2026-01-02T00:00:00Z",
                status: "withdrawn",
              },
              "bare-string-citation",
            ],
          },
          {
            id: "b",
            quotes: [{ quote: "not a citations array", verifiedAt: "2026-01-03T00:00:00Z" }],
          },
          { id: "c", quote: "no timestamp" },
        ],
      },
    });
    expect(view.reachability).toBe("connected");
    expect(view.recallStatus).toBe("ok");
    expect(view.itemCount).toBe(3);
    expect(view.verifiedQuoteCount).toBe(3);
  });

  test("preserves clarificationNeeded from all canonical locations", () => {
    const fromTop = { question: "Which scope?", options: ["a", "b"] };
    const fromSnake = { question: "snake", options: [] };
    const fromExplanation = { question: "explained", options: [] };

    expect(
      classifyCliRecallOutcome({
        response: { status: "ok", items: [{ id: "x" }], clarificationNeeded: fromTop },
      }).clarificationNeeded,
    ).toEqual(fromTop);

    expect(
      classifyCliRecallOutcome({
        response: { status: "ok", items: [{ id: "x" }], clarification_needed: fromSnake },
      }).clarificationNeeded,
    ).toEqual(fromSnake);

    expect(
      classifyCliRecallOutcome({
        response: {
          status: "ok",
          items: [{ id: "x" }],
          explanation: { clarificationNeeded: fromExplanation },
        },
      }).clarificationNeeded,
    ).toEqual(fromExplanation);
  });

  test("preserves livingBlocks from camel and snake keys", () => {
    const blocks = { blocks: [{ id: "lb1" }] };
    expect(
      classifyCliRecallOutcome({
        response: { status: "ok", items: [{ id: "x" }], livingBlocks: blocks },
      }).livingBlocks,
    ).toEqual(blocks);
    expect(
      classifyCliRecallOutcome({
        response: { status: "ok", items: [{ id: "x" }], living_blocks: blocks },
      }).livingBlocks,
    ).toEqual(blocks);
    expect(
      classifyCliRecallOutcome({
        response: { status: "ok", items: [{ id: "x" }] },
      }).livingBlocks,
    ).toBeNull();
  });

  test("projects partial responses as partial on a connected reachability", () => {
    const view = classifyCliRecallOutcome({
      response: { status: "partial", items: [{ id: "x" }] },
    });
    expect(view.reachability).toBe("connected");
    expect(view.recallStatus).toBe("partial");
  });

  test("classifies HTTP 400 request errors as connected/error and transport codes as unreachable", () => {
    const badRequest = classifyCliRecallOutcome({ error: { status: 400 } });
    expect(badRequest.reachability).toBe("connected");
    expect(badRequest.recallStatus).toBe("error");
    expect(badRequest.errorCode).toBe("connected_error");

    for (const status of [404, 409, 422, 500]) {
      const view = classifyCliRecallOutcome({ error: { status } });
      expect(view.recallStatus).toBe("error");
      expect(view.reachability).toBe("connected");
    }
    expect(classifyCliRecallOutcome({ error: { status: 503 } }).reachability).toBe(
      "daemon_unreachable",
    );

    for (const code of [
      "daemon.auth_required",
      "daemon_auth_required",
      "daemon.auth_failed",
      "invalid_api_key",
      "scope_violation",
      "csrf_forbidden",
      "approval.token_required",
    ]) {
      const view = classifyCliRecallOutcome({ error: { code } });
      expect(view.reachability).toBe("auth_denied");
      expect(view.recallStatus).toBe("error");
      expect(view.errorCode).toBe(code);
    }

    for (const code of ["ECONNRESET", "EPIPE", "fetch_failed", "daemon_unreachable"]) {
      const view = classifyCliRecallOutcome({ error: { code } });
      expect(view.reachability).toBe("daemon_unreachable");
      expect(view.recallStatus).toBe("error");
    }
  });

  test("reachability type covers all four contract statuses", () => {
    const statuses: CliReachabilityStatus[] = [
      "connected",
      "daemon_unreachable",
      "auth_denied",
      "empty_scope",
    ];
    expect(statuses).toHaveLength(4);
  });
});
