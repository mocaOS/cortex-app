/**
 * p102-30 negative consumer test for TS client knowledge-clock proof.
 *
 * Known-bad counterexample: a legacy /v1/recall responder ignores the requested
 * valid/recorded/request clock and returns the current answer with no
 * knowledge-clock proof. The SDK must fail closed with `recall.unsupported`
 * instead of returning rows under an unproven cutoff. Matched controls return
 * the daemon-shaped timeInterpretation and/or recallRestrictions receipt (or a
 * validated cortex/resolution@1 envelope pinning the requested clocks) and
 * receive the filtered historical rows.
 *
 * Surfaces covered: embedded local recall, HTTP recall, HTTP profile recall,
 * and the resolution recall envelope. Public SDK types only; no CLI imports.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  CortexError,
  CortexHttpClient,
  createLocalCortex,
  type HttpFetch,
  type LocalCortexClient,
  type RecallRestrictionField,
  type RecallResponse,
  type Resolution,
  type ResolutionRequest,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12, 0, 0);
const T1 = T0 + 60_000;
const NOW = T1 + 60_000;
const SCOPE = "scope:live102-clock-negative";
const QUERY = "parcels route depot";
const EARLY = "Dispatch: ordinary parcels route to Blue depot.";
const LATE = "Dispatch: refrigerated parcels route to Green depot.";
const RECEIPT_SCHEMA = "cortex/recall-restrictions@1";

interface RecallRestrictionReceipt {
  schema: typeof RECEIPT_SCHEMA;
  fields: RecallRestrictionField[];
}

type WireRecallResponse = Omit<RecallResponse, "recallRestrictions"> & {
  recallRestrictions?: RecallRestrictionReceipt;
};

interface HttpCall {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()?.();
    } catch {
      /* teardown must not mask the assertion */
    }
  }
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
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

function expectRecallUnsupported(error: unknown): void {
  expect(error).toBeInstanceOf(CortexError);
  expect(error).not.toBeInstanceOf(TypeError);
  expect((error as CortexError).code).toBe("recall.unsupported");
}

function hasContent(
  response: { items: Array<{ content: string }> },
  text: string,
): boolean {
  return response.items.some((item) => item.content.includes(text));
}

function wireCopy(response: RecallResponse): WireRecallResponse {
  return JSON.parse(JSON.stringify(response)) as WireRecallResponse;
}

function withReceipt(
  response: RecallResponse,
  fields: readonly RecallRestrictionField[],
): WireRecallResponse {
  return {
    ...wireCopy(response),
    recallRestrictions: { schema: RECEIPT_SCHEMA, fields: [...fields] },
  };
}

/** Strip every clock-proof field while preserving the current answer rows. */
function withoutClockProof(response: RecallResponse): WireRecallResponse {
  const copy = wireCopy(response);
  delete copy.timeInterpretation;
  delete copy.recallRestrictions;
  delete copy.resolution;
  return copy;
}

function httpStub(
  respond: (call: HttpCall) => WireRecallResponse | RecallResponse,
): { fetch: HttpFetch; calls: HttpCall[] } {
  const calls: HttpCall[] = [];
  const fetchImpl: HttpFetch = async (input, init) => {
    const url = new URL(String(input));
    const method = String(init?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> = {};
    if (typeof init?.body === "string" && init.body.length > 0) {
      const parsed = JSON.parse(init.body) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    }
    const call: HttpCall = { method, path: url.pathname, body };
    calls.push(call);
    if (url.pathname === "/v1/scopes" && method === "POST") {
      const id =
        typeof body.id === "string" && body.id.length > 0
          ? body.id
          : SCOPE;
      return jsonResponse({
        success: true,
        scope: {
          id,
          name: typeof body.name === "string" ? body.name : "live102",
          kind: typeof body.kind === "string" ? body.kind : "private",
          createdAt: NOW,
          updatedAt: NOW,
        },
      });
    }
    if (url.pathname === "/v1/recall" && method === "POST") {
      return jsonResponse(respond(call));
    }
    return jsonResponse(
      { success: false, code: "not_found", error: `no route ${method} ${url.pathname}` },
      404,
    );
  };
  return { fetch: fetchImpl, calls };
}

function httpClient(fetchImpl: HttpFetch): CortexHttpClient {
  return new CortexHttpClient({
    baseUrl: "http://live102-clock.test",
    apiKey: "live102-key",
    fetch: fetchImpl,
    maxRetries: 2,
    timeoutMs: 2_000,
  });
}

async function setupLocal(): Promise<{
  local: LocalCortexClient;
  current: RecallResponse;
}> {
  const dir = mkdtempSync(join(tmpdir(), "cortex-live102-cneg-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const local = createLocalCortex({
    dbPath: join(dir, "clock.db"),
    markdownDir: join(dir, "export"),
    identityPath: false,
    principalId: "human:live102-clock",
    principalKind: "human",
    now: () => NOW,
  });
  cleanups.push(() => local.close());
  await local.createScope({ id: SCOPE, name: "live102 clock negative", kind: "private" });
  await local.record({
    scopeId: SCOPE,
    content: EARLY,
    sourceUri: "https://live102.example/early",
    validAt: T0,
    recordedAt: T0,
  });
  await local.record({
    scopeId: SCOPE,
    content: LATE,
    sourceUri: "https://live102.example/late",
    validAt: T1,
    recordedAt: T1,
  });
  const current = await local.recall({
    scopeId: SCOPE,
    query: QUERY,
    k: 5,
    maxTokens: 2048,
  });
  return { local, current };
}

describe("live102 TS client negative — missing knowledge-clock proof", () => {
  test("embedded recall emits clock proof and filters late evidence", async () => {
    const { local, current } = await setupLocal();
    expect(current.status).toBe("ok");
    expect(hasContent(current, EARLY)).toBe(true);
    expect(hasContent(current, LATE)).toBe(true);

    const atT0 = await local.recall({
      scopeId: SCOPE,
      query: QUERY,
      k: 5,
      maxTokens: 2048,
      asOfValid: T0,
    });
    expect(atT0.status).toBe("ok");
    expect(hasContent(atT0, EARLY)).toBe(true);
    expect(hasContent(atT0, LATE)).toBe(false);
    expect(atT0.timeInterpretation).toMatchObject({
      referenceTime: T0,
      timeZone: "UTC",
      anchorSource: "asOfValid",
    });
  });

  test("HTTP recall rejects an unproven asOfValid current answer and accepts matched proof", async () => {
    const { local, current } = await setupLocal();
    const badPayload = withReceipt(withoutClockProof(current), ["asOfRecorded"]);
    const badStub = httpStub(() => badPayload);
    const badHttp = httpClient(badStub.fetch);
    const badError = await caught(
      badHttp.recall({
        scopeId: SCOPE,
        query: QUERY,
        k: 5,
        maxTokens: 2048,
        asOfValid: T0,
        asOfRecorded: NOW,
      }),
    );
    expectRecallUnsupported(badError);
    expect(badStub.calls).toHaveLength(1);
    expect(badStub.calls[0]).toMatchObject({ method: "POST", path: "/v1/recall" });
    expect(badStub.calls[0]?.body).toMatchObject({
      scope: SCOPE,
      as_of_valid: T0,
      as_of_recorded: NOW,
    });

    const proof = await local.recall({
      scopeId: SCOPE,
      query: QUERY,
      k: 5,
      maxTokens: 2048,
      asOfValid: T0,
      asOfRecorded: NOW,
    });
    expect(proof.timeInterpretation).toMatchObject({
      referenceTime: T0,
      timeZone: "UTC",
      anchorSource: "asOfValid",
    });
    const goodStub = httpStub(() => withReceipt(proof, ["asOfRecorded"]));
    const goodHttp = httpClient(goodStub.fetch);
    const good = await goodHttp.recall({
      scopeId: SCOPE,
      query: QUERY,
      k: 5,
      maxTokens: 2048,
      asOfValid: T0,
      asOfRecorded: NOW,
    });
    expect(good.status).toBe("ok");
    expect(hasContent(good, EARLY)).toBe(true);
    expect(hasContent(good, LATE)).toBe(false);
    expect(good.timeInterpretation).toMatchObject({
      referenceTime: T0,
      timeZone: "UTC",
      anchorSource: "asOfValid",
    });
    expect(goodStub.calls).toHaveLength(1);
  });

  test("an asOfRecorded receipt alone cannot prove a missing asOfValid cutoff", async () => {
    const { local } = await setupLocal();
    const recordedOnly = await local.recall({
      scopeId: SCOPE,
      query: QUERY,
      k: 5,
      maxTokens: 2048,
      asOfRecorded: NOW,
    });
    expect(hasContent(recordedOnly, EARLY)).toBe(true);
    expect(hasContent(recordedOnly, LATE)).toBe(true);
    const partialProof = withReceipt(recordedOnly, ["asOfRecorded"]);
    // Receipt and timeInterpretation are both present, but the interpretation
    // is anchored at requestNow and never proves the requested asOfValid T0.
    expect(partialProof.timeInterpretation).toMatchObject({
      referenceTime: NOW,
      anchorSource: "requestNow",
    });

    const badStub = httpStub(() => partialProof);
    const badHttp = httpClient(badStub.fetch);
    const badError = await caught(
      badHttp.recall({
        scopeId: SCOPE,
        query: QUERY,
        k: 5,
        maxTokens: 2048,
        asOfValid: T0,
        asOfRecorded: NOW,
      }),
    );
    expectRecallUnsupported(badError);
    expect(badStub.calls).toHaveLength(1);
    expect(badStub.calls[0]?.body).toMatchObject({
      as_of_valid: T0,
      as_of_recorded: NOW,
    });

    const proof = await local.recall({
      scopeId: SCOPE,
      query: QUERY,
      k: 5,
      maxTokens: 2048,
      asOfValid: T0,
      asOfRecorded: NOW,
    });
    expect(proof.timeInterpretation).toMatchObject({
      referenceTime: T0,
      timeZone: "UTC",
      anchorSource: "asOfValid",
    });
    const goodStub = httpStub(() => withReceipt(proof, ["asOfRecorded"]));
    const goodHttp = httpClient(goodStub.fetch);
    const good = await goodHttp.recall({
      scopeId: SCOPE,
      query: QUERY,
      k: 5,
      maxTokens: 2048,
      asOfValid: T0,
      asOfRecorded: NOW,
    });
    expect(good.status).toBe("ok");
    expect(hasContent(good, EARLY)).toBe(true);
    expect(hasContent(good, LATE)).toBe(false);
    expect(good.timeInterpretation).toMatchObject({
      referenceTime: T0,
      timeZone: "UTC",
      anchorSource: "asOfValid",
    });
  });

  test("HTTP recall rejects missing reference-clock proof and accepts the echoed clock", async () => {
    const { local, current } = await setupLocal();
    const interval = { start: T0, end: T1 };
    const request = {
      scopeId: SCOPE,
      query: QUERY,
      k: 5,
      maxTokens: 2048,
      referenceTime: T0,
      timeZone: "UTC",
      eventInterval: interval,
    } as const;
    const badStub = httpStub(() => withoutClockProof(current));
    const badHttp = httpClient(badStub.fetch);
    const badError = await caught(badHttp.recall(request));
    expectRecallUnsupported(badError);
    expect(badStub.calls).toHaveLength(1);
    expect(badStub.calls[0]?.body).toMatchObject({
      reference_time: T0,
      time_zone: "UTC",
      event_interval: interval,
    });

    const proof = await local.recall(request);
    expect(hasContent(proof, EARLY)).toBe(true);
    expect(hasContent(proof, LATE)).toBe(false);
    expect(proof.timeInterpretation).toMatchObject({
      referenceTime: T0,
      timeZone: "UTC",
      anchorSource: "referenceTime",
      eventInterval: interval,
    });
    const goodStub = httpStub(() =>
      withReceipt(proof, ["referenceTime", "timeZone", "eventInterval"]),
    );
    const goodHttp = httpClient(goodStub.fetch);
    const good = await goodHttp.recall(request);
    expect(good.status).toBe("ok");
    expect(hasContent(good, EARLY)).toBe(true);
    expect(hasContent(good, LATE)).toBe(false);
    expect(good.timeInterpretation).toMatchObject({
      referenceTime: T0,
      timeZone: "UTC",
      anchorSource: "referenceTime",
      eventInterval: interval,
    });
  });

  test("HTTP profile rejects an unproven asOfValid answer and preserves matched proof", async () => {
    const { local, current } = await setupLocal();
    const profileScope = "scope:profile:live102-clock";
    const badStub = httpStub(() =>
      withReceipt(withoutClockProof(current), ["asOfRecorded"]),
    );
    const badHttp = httpClient(badStub.fetch);
    const badProfile = badHttp.profile("live102-clock");
    const badError = await caught(
      badProfile.recall(QUERY, {
        k: 5,
        maxTokens: 2048,
        asOfValid: T0,
        asOfRecorded: NOW,
      }),
    );
    expectRecallUnsupported(badError);
    expect(
      badStub.calls.some(
        (call) => call.path === "/v1/scopes" && call.method === "POST",
      ),
    ).toBe(true);
    const badRecallCalls = badStub.calls.filter((call) => call.path === "/v1/recall");
    expect(badRecallCalls).toHaveLength(1);
    expect(badRecallCalls[0]?.body).toMatchObject({
      scope: profileScope,
      as_of_valid: T0,
      as_of_recorded: NOW,
    });

    const proof = await local.recall({
      scopeId: SCOPE,
      query: QUERY,
      k: 5,
      maxTokens: 2048,
      asOfValid: T0,
      asOfRecorded: NOW,
    });
    const goodStub = httpStub(() => withReceipt(proof, ["asOfRecorded"]));
    const goodHttp = httpClient(goodStub.fetch);
    const goodProfile = goodHttp.profile("live102-clock");
    const good = await goodProfile.recall(QUERY, {
      k: 5,
      maxTokens: 2048,
      asOfValid: T0,
      asOfRecorded: NOW,
    });
    expect(good.status).toBe("ok");
    expect(good.texts.join("\n")).toContain("Blue depot");
    expect(good.texts.join("\n")).not.toContain("Green depot");
    expect(good.timeInterpretation).toMatchObject({
      referenceTime: T0,
      timeZone: "UTC",
      anchorSource: "asOfValid",
    });
  });

  test("resolution envelope must pin requested clocks; matching envelope is accepted proof", async () => {
    const { local, current } = await setupLocal();
    const resolutionRequest: ResolutionRequest = {
      subject: "project:atlas",
      setting: "deployment-day",
    };
    const atT0 = await local.recall({
      scopeId: SCOPE,
      query: QUERY,
      k: 5,
      maxTokens: 2048,
      asOfValid: T0,
      asOfRecorded: NOW,
    });
    expect(atT0.status).toBe("ok");
    expect(hasContent(atT0, EARLY)).toBe(true);
    expect(hasContent(atT0, LATE)).toBe(false);
    const earlyItem = atT0.items.find((item) => item.content.includes(EARLY));
    expect(earlyItem).toBeDefined();
    const quote = "ordinary parcels route to Blue depot";

    const resolutionFor = (asOfValid: number): Resolution => ({
      schema: "cortex/resolution@1",
      state: "supported",
      reason: "applicable_default",
      asOfValid,
      asOfRecorded: NOW,
      policyRevision: "policy-live102-r1",
      coverage: { method: "snapshot", revision: "snapshot-live102-r1" },
      basis: [
        {
          scopeId: SCOPE,
          evidenceId: earlyItem!.id,
          contentHash: earlyItem!.contentHash,
          quote,
        },
      ],
      alternatives: [],
      missing: [],
      conclusion: { value: quote },
      instruction: false,
    });
    const request = {
      scopeId: SCOPE,
      query: QUERY,
      k: 5,
      maxTokens: 2048,
      asOfValid: T0,
      asOfRecorded: NOW,
      resolution: resolutionRequest,
    };

    const badPayload: WireRecallResponse = {
      ...withoutClockProof(current),
      resolution: resolutionFor(T1),
    };
    const badStub = httpStub(() => badPayload);
    const badHttp = httpClient(badStub.fetch);
    const badOutcome = await badHttp.recall(request);
    expect(badOutcome.status).toBe("unsupported");
    expect((badOutcome as unknown as Record<string, unknown>).feature).toBe(
      "resolution",
    );
    expect(JSON.stringify(badOutcome)).not.toContain("Green depot");

    const goodPayload: WireRecallResponse = {
      ...withoutClockProof(atT0),
      resolution: resolutionFor(T0),
    };
    const goodStub = httpStub(() => goodPayload);
    const goodHttp = httpClient(goodStub.fetch);
    const goodOutcome = await goodHttp.recall(request);
    expect(goodOutcome.status).toBe("ok");
    const good = goodOutcome as RecallResponse;
    expect(good.resolution).toMatchObject({
      state: "supported",
      asOfValid: T0,
      asOfRecorded: NOW,
    });
    expect(hasContent(good, EARLY)).toBe(true);
    expect(hasContent(good, LATE)).toBe(false);
  });
});
