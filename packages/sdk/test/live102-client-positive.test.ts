/**
 * Spec 28 p102-22 positive consumer test — TS clients agree on an as-of plus
 * resolution read across the embedded and HTTP transports.
 *
 * One independently seeded fixture (a handbook default valid for a bounded
 * window and recorded at a fixed instant) is queried at three pinned clock
 * pairs:
 *   - before the recorded cutoff, so the default is not yet known;
 *   - inside both the valid and recorded windows, so the default resolves;
 *   - after valid-time expiry, so the default no longer applies.
 *
 * The embedded local client and the HTTP client (backed by the same fixture
 * through a current-daemon in-process responder treating camelCase and
 * snake_case wire spellings as aliases) must agree with each other and with
 * the independent expected outcome on status, items, proof and the pinned
 * resolution clocks. No CLI production code is imported.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  canonicalize,
  type ResolutionAuthorityPolicy,
  type ResolutionRegisterConfig,
} from "@mocaos/cortex-core";

import {
  CortexHttpClient,
  RESOLUTION_SCHEMA,
  createLocalCortex,
  sha256Hex,
  validateResolution,
  type HttpFetch,
  type LocalCortexClient,
  type RecallResolutionOutcome,
  type RecallResponse,
  type ResolutionRecallInput,
  type ResolutionRequest,
} from "../src/index.ts";

const SCOPE_ID = "scope:live102-clocks-positive";
const SUBJECT = "workshop";
const SETTING = "workshop-reservation";
const QUERY = "How long can I reserve the workshop?";
const DEFAULT_TEXT =
  "Workshop reservations last at most 2 hours unless an approved project grant states otherwise.";
const EVIDENCE_ID = "ev-live102-default";
const BELIEF_ID = "belief-live102-default";
const POLICY_REVISION = "policy:live102-clocks@1";
const REGISTER_REVISION = "register:live102-clocks@1";

const POLICY_FROM = Date.UTC(2026, 0, 1, 0, 0, 0);
const VALID_FROM = Date.UTC(2026, 5, 1, 0, 0, 0);
const RECORDED_AT = Date.UTC(2026, 6, 1, 12, 0, 0);
const VALID_UNTIL = Date.UTC(2026, 9, 1, 0, 0, 0);

const INSIDE_VALID = RECORDED_AT + 60_000;
const BEFORE_RECORDED = RECORDED_AT - 60_000;
const AFTER_VALID = VALID_UNTIL + 60_000;

const RESOLUTION_REQUEST: ResolutionRequest = { subject: SUBJECT, setting: SETTING };

const STATEMENT = {
  schema: DECISION_STATEMENT_SCHEMA,
  reference: "default:workshop-reservation:live102-positive",
  role: "default" as const,
  subject: "*",
  setting: SETTING,
  value: "2",
  unit: "hours",
  validAt: VALID_FROM,
  invalidAt: VALID_UNTIL,
};
const STATEMENT_CONTENT = canonicalize(STATEMENT);

const POLICY: ResolutionAuthorityPolicy = {
  schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  revision: POLICY_REVISION,
  effectiveFrom: POLICY_FROM,
  issuedAt: POLICY_FROM,
  settings: [
    {
      setting: SETTING,
      defaultSourceScopes: [SCOPE_ID],
      registerSourceScopes: [SCOPE_ID],
      decisionScopes: [SCOPE_ID],
      decisionMakerPrincipalIds: ["human:live102-approver"],
      generalDefaultSubjects: [SUBJECT],
    },
  ],
};

const REGISTER: ResolutionRegisterConfig = {
  sourceId: "register-live102-positive",
  settings: [SETTING],
  subjects: [SUBJECT],
  method: "register",
  revision: REGISTER_REVISION,
  authorized: true,
  configured: true,
  exhaustive: true,
  consistent: true,
};

const CASES = [
  {
    id: "before-recorded",
    asOfValid: INSIDE_VALID,
    asOfRecorded: BEFORE_RECORDED,
    expected: "unknown",
  },
  {
    id: "current",
    asOfValid: INSIDE_VALID,
    asOfRecorded: INSIDE_VALID,
    expected: "supported",
  },
  {
    id: "after-validity",
    asOfValid: AFTER_VALID,
    asOfRecorded: INSIDE_VALID,
    expected: "unknown",
  },
] as const;

const clients: LocalCortexClient[] = [];

afterEach(() => {
  while (clients.length > 0) {
    try {
      clients.pop()?.close();
    } catch {
      /* teardown must not hide the assertion */
    }
  }
});

function openLocal(): LocalCortexClient {
  const client = createLocalCortex({
    dbPath: ":memory:",
    identityPath: false,
    principalId: "human:live102-author",
    principalKind: "human",
    now: () => RECORDED_AT,
  });
  clients.push(client);
  return client;
}

async function seedFixture(client: LocalCortexClient): Promise<void> {
  const scope = await client.createScope({
    id: SCOPE_ID,
    name: "live102 clock parity positive",
    kind: "private",
    resolutionPolicies: [POLICY],
    resolutionRegisters: [REGISTER],
  });
  expect(scope.id).toBe(SCOPE_ID);

  const evidence = await client.record({
    scopeId: SCOPE_ID,
    content: DEFAULT_TEXT,
    sourceUri: "cortex://handbook/workshop-reservations/live102",
    sourceClass: "handbook",
    evidenceId: EVIDENCE_ID,
    validAt: VALID_FROM,
    recordedAt: RECORDED_AT,
    retrievedAt: RECORDED_AT,
    cryptoShred: false,
    integrity: "trusted_human",
  });
  expect(evidence.id).toBe(EVIDENCE_ID);
  expect(evidence.recordedAt).toBe(RECORDED_AT);
  expect(evidence.contentHash).toBe(sha256Hex(DEFAULT_TEXT));

  const belief = await client.assert({
    scopeId: SCOPE_ID,
    kind: "procedure",
    claimKey: `${STATEMENT.subject}#${STATEMENT.setting}`,
    content: STATEMENT_CONTENT,
    derivedFrom: [EVIDENCE_ID],
    quotes: [DEFAULT_TEXT],
    validAt: VALID_FROM,
    invalidAt: VALID_UNTIL,
    beliefId: BELIEF_ID,
  });
  expect(belief.id).toBe(BELIEF_ID);
  expect(belief.standing).toBe("accepted");
  expect(belief.recordedAt).toBe(RECORDED_AT);
}

function recallRequest(
  asOfValid: number,
  asOfRecorded: number,
): ResolutionRecallInput {
  return {
    scopeId: SCOPE_ID,
    query: QUERY,
    k: 8,
    maxTokens: 2000,
    asOfValid,
    asOfRecorded,
    resolution: RESOLUTION_REQUEST,
  };
}

function expectNotUnsupported(
  outcome: RecallResolutionOutcome,
  label: string,
): RecallResponse {
  if (outcome.status === "unsupported") {
    throw new Error(`${label}: expected a resolution outcome, got typed unsupported`);
  }
  return outcome;
}

function expectSupportedOracle(
  outcome: RecallResolutionOutcome,
  asOf: number,
  label: string,
): void {
  const response = expectNotUnsupported(outcome, label);
  expect(response.status).toBe("ok");
  expect(response.instruction).toBe(false);
  expect(validateResolution(response.resolution)).toEqual([]);
  expect(response.resolution).toEqual({
    schema: RESOLUTION_SCHEMA,
    state: "supported",
    reason: "applicable_default",
    asOfValid: asOf,
    asOfRecorded: asOf,
    policyRevision: POLICY_REVISION,
    coverage: { method: "register", revision: REGISTER_REVISION },
    basis: [
      {
        scopeId: SCOPE_ID,
        evidenceId: EVIDENCE_ID,
        contentHash: sha256Hex(DEFAULT_TEXT),
        quote: DEFAULT_TEXT,
        beliefId: BELIEF_ID,
      },
    ],
    alternatives: [],
    missing: [],
    conclusion: {
      value: "2",
      unit: "hours",
      validAt: VALID_FROM,
      invalidAt: VALID_UNTIL,
    },
    instruction: false,
    authoritative: true,
    provenance: "authoritative",
    mode: "authoritative",
  });
  expect(response.items.length).toBeGreaterThan(0);
  const item = response.items.find((entry) => entry.id === EVIDENCE_ID);
  expect(item).toBeDefined();
  expect(item?.type).toBe("evidence");
  expect(item?.scopeId).toBe(SCOPE_ID);
  expect(item?.content).toContain(DEFAULT_TEXT);
  expect(item?.contentHash).toBe(sha256Hex(DEFAULT_TEXT));
  expect(item?.instruction).toBe(false);
}

function expectUnknownOracle(
  outcome: RecallResolutionOutcome,
  asOfValid: number,
  asOfRecorded: number,
  label: string,
): void {
  const response = expectNotUnsupported(outcome, label);
  expect(response.status).toBe("nothing_known");
  expect(response.items).toEqual([]);
  expect(response.abstentionReason).toBe("resolution_missing_support");
  expect(response.instruction).toBe(false);
  expect(validateResolution(response.resolution)).toEqual([]);
  expect(response.resolution).toEqual({
    schema: RESOLUTION_SCHEMA,
    state: "unknown",
    reason: "missing_support",
    asOfValid,
    asOfRecorded,
    policyRevision: POLICY_REVISION,
    basis: [],
    alternatives: [],
    missing: ["decision"],
    instruction: false,
    authoritative: true,
    provenance: "authoritative",
    mode: "authoritative",
  });
}

/** Transport-neutral projection compared between the two clients. */
function comparableOutcome(
  outcome: RecallResolutionOutcome,
  label: string,
): Record<string, unknown> {
  const response = expectNotUnsupported(outcome, label);
  return {
    status: response.status,
    abstentionReason: response.abstentionReason ?? null,
    instruction: response.instruction,
    resolution: response.resolution,
    items: response.items.map((item) => ({
      id: item.id,
      type: item.type,
      scopeId: item.scopeId,
      content: item.content,
      contentHash: item.contentHash,
      instruction: item.instruction,
    })),
  };
}

async function runCases(
  label: string,
  recall: (request: ResolutionRecallInput) => Promise<RecallResolutionOutcome>,
): Promise<Array<Record<string, unknown>>> {
  const projections: Array<Record<string, unknown>> = [];
  for (const clockCase of CASES) {
    const outcome = await recall(
      recallRequest(clockCase.asOfValid, clockCase.asOfRecorded),
    );
    const caseLabel = `${label} ${clockCase.id}`;
    if (clockCase.expected === "supported") {
      expectSupportedOracle(outcome, clockCase.asOfValid, caseLabel);
    } else {
      expectUnknownOracle(
        outcome,
        clockCase.asOfValid,
        clockCase.asOfRecorded,
        caseLabel,
      );
    }
    projections.push(comparableOutcome(outcome, caseLabel));
  }
  return projections;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function firstDefined(
  body: Record<string, unknown>,
  keys: readonly string[],
): unknown {
  for (const key of keys) {
    if (body[key] !== undefined) return body[key];
  }
  return undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

interface StubCall {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

/**
 * In-process responder mirroring the current daemon's POST /v1/recall:
 * accepts the REST snake_case fields (plus camelCase aliases), forwards
 * as-of clocks and the opt-in resolution request to the real embedded engine,
 * wraps the result and stamps the applied recall-restrictions receipt.
 */
function createCurrentRecallStub(backend: LocalCortexClient): {
  fetch: HttpFetch;
  calls: StubCall[];
} {
  const calls: StubCall[] = [];
  const fetchImpl = (async (
    input: string,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(String(input));
    const method = String(init?.method ?? "GET").toUpperCase();
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      body =
        parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
    } catch {
      return jsonResponse(
        { success: false, code: "invalid_request", error: "malformed json" },
        400,
      );
    }
    calls.push({ method, path: url.pathname, body });
    if (method !== "POST" || url.pathname !== "/v1/recall") {
      return jsonResponse(
        { success: false, code: "not_found", error: "no route" },
        404,
      );
    }

    const scopeRaw = firstDefined(body, ["scope", "scopeId", "scope_id"]);
    const scope = typeof scopeRaw === "string" ? scopeRaw : undefined;
    const queryRaw = firstDefined(body, ["query", "q"]);
    const query = typeof queryRaw === "string" ? queryRaw : "";
    const asOfValid = numberField(
      firstDefined(body, ["as_of_valid", "asOfValid", "as_of", "asOf"]),
    );
    const asOfRecorded = numberField(
      firstDefined(body, ["as_of_recorded", "asOfRecorded"]),
    );
    const resolutionRaw = firstDefined(body, ["resolution"]);
    let resolution: ResolutionRequest | undefined;
    if (resolutionRaw !== undefined) {
      if (
        resolutionRaw === null ||
        typeof resolutionRaw !== "object" ||
        Array.isArray(resolutionRaw)
      ) {
        return jsonResponse(
          { success: false, code: "invalid_request", error: "resolution must be an object" },
          400,
        );
      }
      resolution = resolutionRaw as ResolutionRequest;
    }

    const k = numberField(body["k"]);
    const maxTokens = numberField(firstDefined(body, ["max_tokens", "maxTokens"]));
    const base = {
      ...(scope !== undefined ? { scopeId: scope } : {}),
      query,
      ...(k !== undefined ? { k } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(asOfValid !== undefined ? { asOfValid } : {}),
      ...(asOfRecorded !== undefined ? { asOfRecorded } : {}),
    };

    const response: RecallResolutionOutcome =
      resolution !== undefined
        ? await backend.recall({ ...base, resolution })
        : await backend.recall(base);
    if (response.status === "unsupported") {
      return jsonResponse({
        success: true,
        scope: scope ?? "*",
        ...response,
      });
    }
    const appliedReceiptFields: string[] = [];
    if (asOfRecorded !== undefined) appliedReceiptFields.push("asOfRecorded");
    return jsonResponse({
      success: true,
      scope: scope ?? "*",
      ...response,
      ...(appliedReceiptFields.length > 0
        ? {
            recallRestrictions: {
              schema: "cortex/recall-restrictions@1",
              fields: appliedReceiptFields,
            },
          }
        : {}),
    });
  }) as HttpFetch;
  return { fetch: fetchImpl, calls };
}

describe("live102 client positive — as-of plus resolution agrees across both clients", () => {
  test("embedded client resolves the same pinned clocks and zero-value proof as the oracle", async () => {
    const local = openLocal();
    await seedFixture(local);

    const projections = await runCases("embedded", (request) => local.recall(request));
    expect(projections).toHaveLength(CASES.length);
  });

  test("HTTP client carrying as-of and resolution agrees with embedded and oracle", async () => {
    const embedded = openLocal();
    await seedFixture(embedded);
    const backend = openLocal();
    await seedFixture(backend);
    const stub = createCurrentRecallStub(backend);

    const http = new CortexHttpClient({
      baseUrl: "http://cortex.live102.test",
      fetch: stub.fetch,
      maxRetries: 0,
      timeoutMs: 5_000,
    });

    const embeddedProjections = await runCases("embedded", (request) =>
      embedded.recall(request),
    );
    const httpProjections = await runCases("http", (request) =>
      http.recall(request),
    );

    expect(httpProjections).toEqual(embeddedProjections);
    expect(stub.calls).toHaveLength(CASES.length);
    stub.calls.forEach((call, index) => {
      const clockCase = CASES[index]!;
      expect(call.method).toBe("POST");
      expect(call.path).toBe("/v1/recall");
      expect(call.body).toMatchObject({
        scope: SCOPE_ID,
        query: QUERY,
        k: 8,
        max_tokens: 2000,
        as_of_valid: clockCase.asOfValid,
        as_of_recorded: clockCase.asOfRecorded,
        resolution: { subject: SUBJECT, setting: SETTING },
      });
    });
  });
});
