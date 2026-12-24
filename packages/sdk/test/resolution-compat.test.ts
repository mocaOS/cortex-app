/**
 * W52 §4.3 TypeScript SDK compatibility with a legacy daemon.
 *
 * The old daemon ignores the optional `resolution` extension and returns frozen
 * ordinary-recall payloads. Ordinary SDK calls must keep sending unchanged
 * unextended requests and preserve those payloads verbatim; an absent
 * extension marker is detectable and can never imply a verified answer.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexHttpClient,
  CortexHttpError,
  type CortexHealth,
  type RecallResponse,
} from "../src/index.ts";
import {
  createLegacyDaemonDouble,
  hasResolutionExtension,
  LEGACY_FIXTURE,
  LEGACY_UNEXPECTED_QUERY_ERROR,
  LEGACY_UNKNOWN_ROUTE_ERROR,
  sha256Canonical,
  type LegacyDaemonDouble,
} from "./w52-legacy-daemon.ts";

const SCOPE = LEGACY_FIXTURE.scope;
const OK_QUERY = LEGACY_FIXTURE.queries.ok;
const MISSING_QUERY = LEGACY_FIXTURE.queries.nothingKnown;
const API_KEY = "cortex_w52_compat_key";
const AS_OF_VALID = 1_766_400_000_000;
const OPEN_EXTENSION = {
  subject: "deploy cadence",
  setting: "deploy day",
};

function newClient(double: LegacyDaemonDouble): CortexHttpClient {
  return new CortexHttpClient({
    baseUrl: "http://legacy-daemon.test",
    apiKey: API_KEY,
    scopeId: SCOPE,
    fetch: double.fetch,
    maxRetries: 0,
    timeoutMs: 1_000,
  });
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

async function postRecall(
  double: LegacyDaemonDouble,
  body: Record<string, unknown>,
): Promise<{ status: number; payload: unknown }> {
  const response = await double.fetch("http://legacy-daemon.test/v1/recall", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, payload: await response.json() };
}

describe("W52 legacy daemon test double", () => {
  test("freezes ordinary health and recall payloads with exact hashes", () => {
    expect(sha256Canonical(LEGACY_FIXTURE.health)).toBe(LEGACY_FIXTURE.frozenSha256.health);
    expect(sha256Canonical(LEGACY_FIXTURE.responses.ok)).toBe(LEGACY_FIXTURE.frozenSha256.ok);
    expect(sha256Canonical(LEGACY_FIXTURE.responses.nothingKnown)).toBe(
      LEGACY_FIXTURE.frozenSha256.nothingKnown,
    );
    expect(hasResolutionExtension(LEGACY_FIXTURE.health)).toBe(false);
    expect(hasResolutionExtension(LEGACY_FIXTURE.responses.ok)).toBe(false);
    expect(hasResolutionExtension(LEGACY_FIXTURE.responses.nothingKnown)).toBe(false);
    // Discriminating positive controls: a real extension marker is detected.
    expect(
      hasResolutionExtension({
        capabilities: { resolution: { schema: "cortex/resolution@1" } },
      }),
    ).toBe(true);
    expect(hasResolutionExtension({ extensions: ["resolution"] })).toBe(true);
  });

  test("serves frozen ordinary recall, detects extension requests, and rejects other routes", async () => {
    const double = createLegacyDaemonDouble();

    const ordinary = await postRecall(double, { scope: SCOPE, query: OK_QUERY });
    expect(ordinary).toEqual({ status: 200, payload: LEGACY_FIXTURE.responses.ok });
    expect(double.requests).toHaveLength(1);
    expect(double.requests[0]).toMatchObject({
      method: "POST",
      path: "/v1/recall",
      extensionPresent: false,
      body: { scope: SCOPE, query: OK_QUERY },
    });

    const extendedBody = { scope: SCOPE, query: OK_QUERY, resolution: OPEN_EXTENSION };
    const extended = await postRecall(double, extendedBody);
    // The old daemon ignores the unknown extension field: the payload stays
    // byte-for-byte the ordinary recall and carries no resolution marker.
    expect(extended).toEqual({ status: 200, payload: LEGACY_FIXTURE.responses.ok });
    expect(hasResolutionExtension(extended.payload)).toBe(false);
    expect(double.requests[1]).toMatchObject({
      extensionPresent: true,
      body: extendedBody,
    });

    const missing = await postRecall(double, { scope: SCOPE, query: MISSING_QUERY });
    expect(missing).toEqual({ status: 200, payload: LEGACY_FIXTURE.responses.nothingKnown });

    const unexpected = await postRecall(double, { scope: SCOPE, query: "unexpected query" });
    expect(unexpected).toEqual({ status: 400, payload: LEGACY_UNEXPECTED_QUERY_ERROR });

    const health = await double.fetch("http://legacy-daemon.test/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual(LEGACY_FIXTURE.health);

    const unknownRoute = await double.fetch("http://legacy-daemon.test/v1/resolution");
    expect(unknownRoute.status).toBe(404);
    expect(await unknownRoute.json()).toEqual(LEGACY_UNKNOWN_ROUTE_ERROR);
  });
});

describe("W52 TypeScript SDK against a legacy daemon", () => {
  test("health discovers a legacy daemon with no resolution extension marker", async () => {
    const double = createLegacyDaemonDouble();
    const client = newClient(double);

    const health: CortexHealth = await client.health();
    expect(health).toEqual(LEGACY_FIXTURE.health);
    expect(hasResolutionExtension(health)).toBe(false);
    expect(double.requests).toHaveLength(1);
    expect(double.requests[0]?.method).toBe("GET");
    expect(double.requests[0]?.path).toBe("/health");
  });

  test("unextended recall sends unchanged bodies and preserves frozen responses", async () => {
    const double = createLegacyDaemonDouble();
    const client = newClient(double);

    const recalled: RecallResponse = await client.recall({ query: OK_QUERY });
    expect(recalled).toEqual(LEGACY_FIXTURE.responses.ok);
    expect(hasResolutionExtension(recalled)).toBe(false);
    expect((recalled as unknown as Record<string, unknown>).resolution).toBeUndefined();

    const missing = await client.recall({ query: MISSING_QUERY });
    expect(missing).toEqual(LEGACY_FIXTURE.responses.nothingKnown);
    expect(missing.status).toBe("nothing_known");
    expect(missing.items).toEqual([]);
    expect(missing.abstentionReason).toBe("below_min_relevance");

    const withOptions = await client.recall({
      query: OK_QUERY,
      k: 3,
      maxTokens: 280,
      includeHistory: true,
      asOfValid: AS_OF_VALID,
      rerank: false,
    });
    expect(withOptions).toEqual(LEGACY_FIXTURE.responses.ok);

    const recallRequests = double.requests.filter((request) => request.path === "/v1/recall");
    expect(recallRequests).toHaveLength(3);
    expect(recallRequests.map((request) => request.body)).toEqual([
      { scope: SCOPE, query: OK_QUERY },
      { scope: SCOPE, query: MISSING_QUERY },
      {
        scope: SCOPE,
        query: OK_QUERY,
        k: 3,
        max_tokens: 280,
        include_history: true,
        as_of_valid: AS_OF_VALID,
        rerank: false,
      },
    ]);
    for (const request of recallRequests) {
      expect(request.extensionPresent).toBe(false);
      expect(request.body).not.toHaveProperty("resolution");
      expect(request.headers["x-api-key"]).toBe(API_KEY);
    }
  });

  test("an unrecognised query is an error, never a frozen ordinary answer", async () => {
    const double = createLegacyDaemonDouble();
    const client = newClient(double);

    const error = await caught(client.recall({ query: "unexpected query" }));
    expect(error).toBeInstanceOf(CortexHttpError);
    const httpError = error as CortexHttpError;
    expect(httpError.status).toBe(400);
    expect(httpError.path).toBe("/v1/recall");
    expect(double.requests).toHaveLength(1);
    expect(double.requests[0]?.extensionPresent).toBe(false);
  });
});
